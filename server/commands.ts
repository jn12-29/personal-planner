import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import type { z } from "zod";
import {
  agentBatchSchema,
  agentUndoSchema,
  envelopeSchema,
  type Envelope,
  type ParsedPayload,
  type SingleCommand,
} from "../shared/commands.ts";
import {
  active,
  editableFields,
  type CommandResult,
  type Item,
} from "../shared/model.ts";
import { getItem, getSeries, head, settings, transaction } from "./db.ts";
import { PlannerError, conflict, reject } from "./errors.ts";
import { deterministicId } from "./identity.ts";
import { applyItem, sortTree } from "./item-commands.ts";
import { Mutation, type MutationLog } from "./mutation.ts";
import {
  applyRecord,
  getRecord,
  linkedRecords,
  recordSemantic,
} from "./records.ts";
import type { RecordCommand } from "../shared/records.ts";

export const undoLifetime = 30 * 86_400_000;
type CommandEnvelope = Envelope | z.output<typeof agentBatchSchema>;
type BatchAction = z.output<
  typeof agentBatchSchema
>["payload"]["actions"][number];
type ResolveBatchAction = (
  mutation: Mutation,
  action: BatchAction,
) => BatchAction | null;

function undo(
  m: Mutation,
  envelope: CommandEnvelope,
  payload: Extract<ParsedPayload, { targetId: string }>,
  expiration: string,
) {
  const row = m.db
    .prepare("SELECT * FROM operations WHERE id = ?")
    .get(payload.targetId);
  const agentUndo = payload.kind === "agentUndo";
  if (
    !row?.undoable ||
    !row.changes ||
    String(row.created_at) <= expiration ||
    (agentUndo
      ? row.kind !== "agentBatch"
      : row.client_id !== envelope.clientId ||
        row.kind === "agentBatch" ||
        (payload.kind === "redo") !== (row.kind === "undo"))
  ) {
    conflict("UNDO_EXPIRED", "这项操作已无法撤回。可以在历史中恢复事项。");
  }
  const from = JSON.parse(String(row.changes)) as MutationLog;
  const editOnly =
    row.kind === "update" ||
    ((row.kind === "undo" || row.kind === "redo") &&
      !from.settings &&
      !from.series.length &&
      from.items.every(
        ([, delta]) =>
          delta.before &&
          delta.after &&
          equal(structuralFields(delta.before), structuralFields(delta.after)),
      ));
  const removals = new Set(
    from.items.filter(([, delta]) => !delta.before).map(([id]) => id),
  );
  const changes: Item[] = [];
  const recordChanges = new Map(from.records ?? []);

  for (const [id, delta] of recordChanges) {
    const current = getRecord(m.db, id);
    if (!equal(recordSemantic(current), recordSemantic(delta.after)))
      conflict("UNDO_CONFLICT", "记录或关联已被修改。");
  }

  for (const [id, delta] of from.items) {
    const current = getItem(m.db, id);
    if (
      delta.before &&
      delta.after &&
      current &&
      (editOnly ||
        (agentUndo &&
          active(delta.after) &&
          equal(structuralFields(delta.before), structuralFields(delta.after))))
    ) {
      const before = delta.before;
      const after = delta.after;
      const keys = editableFields.filter(
        (field) => !equal(before[field], after[field]),
      );
      if (
        !active(current) ||
        keys.some((field) => !equal(current[field], after[field]))
      ) {
        conflict("UNDO_CONFLICT", "事项已被修改，无法直接撤回这项操作。");
      }
      if (keys.length)
        changes.push(
          Object.assign(
            { ...current },
            ...keys.map((key) => ({ [key]: before[key] })),
          ),
        );
      continue;
    }
    if (
      !equal(semantic(current), semantic(delta.after)) ||
      (!delta.before && current?.revision !== delta.after?.revision)
    ) {
      conflict("UNDO_CONFLICT", "分支或下次重复事项已被修改，请在详情中调整。");
    }
    if (delta.before) {
      changes.push(delta.before);
    } else if (m.children(id, true).some((child) => !removals.has(child.id))) {
      conflict("UNDO_CONFLICT", "此事项已有其他子事项，请先查看分支。");
    } else if (
      linkedRecords(m.db, id).some(
        (record) =>
          !recordChanges.has(record.id) ||
          recordChanges
            .get(record.id)
            ?.before?.links.some(({ itemId }) => itemId === id),
      )
    ) {
      conflict("UNDO_CONFLICT", "这项事项后来关联了其他记录。");
    }
  }

  for (const [id, delta] of from.series) {
    if (!equal(getSeries(m.db, id), delta.after))
      conflict("UNDO_CONFLICT", "重复规则已被修改。");
  }
  if (from.settings && !equal(settings(m.db), from.settings.after)) {
    conflict("UNDO_CONFLICT", "设置已被修改。");
  }

  for (const id of removals) m.remove(id);
  for (const [id, delta] of from.series) m.putSeries(id, delta.before);
  // Release any current series occurrence before restoring an active one.
  for (const item of changes.sort(
    (left, right) => Number(active(left)) - Number(active(right)),
  ))
    m.put(item);
  for (const [id, { before }] of recordChanges) m.putRecord(id, before);
  if (from.settings) m.setPreferences(from.settings.before);
  m.db
    .prepare("UPDATE operations SET undoable = 0 WHERE id = ?")
    .run(payload.targetId);
  if (agentUndo)
    m.db
      .prepare(
        "UPDATE change_sets SET data = json_set(data, '$.state', 'undone') WHERE command_id = ? AND state = 'applied'",
      )
      .run(payload.targetId);
  return payload.kind === "redo" ? "已重做" : "已撤销";
}

export function semantic(item: Item | null) {
  if (!item) return null;
  const { revision: _revision, updatedAt: _updatedAt, ...rest } = item;
  return rest;
}

function structuralFields(item: Item) {
  const {
    title: _title,
    notes: _notes,
    plannedDate: _planned,
    dueDate: _due,
    followupDate: _follow,
    ...fields
  } = semantic(item)!;
  return fields;
}

function bulk(m: Mutation, payload: Extract<ParsedPayload, { kind: "bulk" }>) {
  const selected = new Set(payload.confirmedIds ?? payload.ids);
  if ([...selected].some((id) => !payload.ids.includes(id)))
    reject("BATCH_SELECTION", "批量选择已变动。");
  const seenBatches = new Set<string>();
  const list = [...selected]
    .map((id) => {
      const item = getItem(m.db, id);
      return { id, item, ancestors: item ? m.ancestors(item) : [] };
    })
    .filter(({ item, ancestors }) => {
      if (
        (payload.action.kind === "trash" || payload.action.kind === "cancel") &&
        ancestors.some(
          (ancestor) => selected.has(ancestor.id) && !ancestor.deletedAt,
        )
      )
        return false;
      if (payload.action.kind === "restore" && item?.deleteBatchId) {
        if (seenBatches.has(item.deleteBatchId)) return false;
        seenBatches.add(item.deleteBatchId);
      }
      return true;
    })
    .sort((left, right) => right.ancestors.length - left.ancestors.length);

  const invalid: NonNullable<PlannerError["details"]["invalid"]> = [];
  const accepted: string[] = [];
  for (const { id, item } of list) {
    const part = new Mutation(m.db, m.revision, m.time, m.newId);
    m.db.exec("SAVEPOINT bulk_item");
    try {
      applyItem(part, { ...payload.action, id } as SingleCommand);
      part.assertInvariants();
      m.db.exec("RELEASE bulk_item");
      m.merge(part);
      accepted.push(id);
    } catch (error) {
      m.db.exec("ROLLBACK TO bulk_item; RELEASE bulk_item");
      if (!(error instanceof PlannerError)) throw error;
      invalid.push({
        id,
        title: item?.title ?? "事项",
        message: error.message,
      });
    }
  }

  if (invalid.length)
    reject("BATCH_INVALID", "部分事项无法执行，请确认后处理可执行的事项。", {
      invalid,
      count: accepted.length,
    });
  return "已处理 " + accepted.length + " 个所选事项";
}

function apply(
  m: Mutation,
  envelope: CommandEnvelope,
  expiration: string,
  onChangedAction?: (index: number) => void,
  resolveAction?: ResolveBatchAction,
) {
  const payload = envelope.payload;
  if (
    payload.kind === "undo" ||
    payload.kind === "redo" ||
    payload.kind === "agentUndo"
  )
    return undo(m, envelope, payload, expiration);
  if (payload.kind === "agentBatch") {
    payload.actions.forEach((original, actionIndex) => {
      const before = m.changesMade;
      try {
        const action = resolveAction ? resolveAction(m, original) : original;
        if (!action) return;
        if (action.kind.startsWith("record"))
          applyRecord(m, action as RecordCommand, "agent");
        else applyItem(m, action as SingleCommand);
        if (m.changesMade !== before) onChangedAction?.(actionIndex);
      } catch (error) {
        if (error instanceof PlannerError)
          error.details.actionIndex = actionIndex;
        throw error;
      }
    });
    return "已应用 Agent 变更";
  }
  if (payload.kind === "bulk") return bulk(m, payload);
  if (payload.kind === "sortTree")
    return sortTree(m, payload.parentId, payload.rule);
  if (payload.kind === "recordOrganize") {
    const record = getRecord(m.db, payload.id);
    if (!record || record.deletedAt) reject("NOT_FOUND", "无法整理这条记录。");
    for (const action of payload.create) {
      applyItem(m, action);
      applyRecord(
        m,
        {
          kind: "recordLink",
          id: record.id,
          itemId: action.id,
          role: "source",
        },
        "user",
      );
    }
    for (const link of payload.links)
      applyRecord(m, { kind: "recordLink", id: record.id, ...link }, "user");
    return applyRecord(
      m,
      {
        kind: "recordUpdate",
        id: record.id,
        fields: { triaged: true },
        base: { triaged: record.triaged },
      },
      "user",
    );
  }
  if (payload.kind.startsWith("record"))
    return applyRecord(m, payload as RecordCommand, "user");
  if (payload.kind === "settings") {
    const existing = settings(m.db);
    const timezone =
      payload.initialize && existing.timezone
        ? existing.timezone
        : (payload.timezone ?? existing.timezone);
    const next = { timezone, theme: payload.theme ?? existing.theme };
    if (!equal(existing, next)) m.setPreferences(next);
    return "已保存设置";
  }
  return applyItem(m, payload as SingleCommand);
}

export function runCommand(
  db: DatabaseSync,
  request: unknown,
  now = new Date(),
): CommandResult {
  return executeCommand(db, parseCommand(envelopeSchema, request), now);
}

export function runAgentCommand(
  db: DatabaseSync,
  route: "preview" | "apply" | "undo",
  request: unknown,
  observe?: (result: CommandResult, changes: MutationLog) => void,
  onChangedAction?: (index: number) => void,
  resolveAction?: ResolveBatchAction,
) {
  const envelope =
    route === "undo"
      ? parseCommand(agentUndoSchema, request)
      : parseCommand(agentBatchSchema, request);
  return executeCommand(
    db,
    envelope,
    new Date(),
    route === "preview",
    observe,
    onChangedAction,
    resolveAction,
  );
}

function parseCommand<T>(schema: z.ZodType<T>, request: unknown): T {
  const parsed = schema.safeParse(request);
  if (!parsed.success)
    reject(
      "INVALID_COMMAND",
      parsed.error.issues[0]?.message ?? "请求内容无效。",
    );
  return parsed.data;
}

function executeCommand(
  db: DatabaseSync,
  envelope: CommandEnvelope,
  now: Date,
  preview = false,
  observe?: (result: CommandResult, changes: MutationLog) => void,
  onChangedAction?: (index: number) => void,
  resolveAction?: ResolveBatchAction,
): CommandResult {
  const payload = envelope.payload;
  const hash = createHash("sha256")
    .update(JSON.stringify(envelope))
    .digest("hex");
  const time = now.toISOString();
  const expiration = new Date(+now - undoLifetime).toISOString();

  return transaction(
    db,
    () => {
      const snapshot = head(db);
      if (envelope.epoch !== snapshot.epoch) {
        conflict("WORKSPACE_RESET", "工作区已恢复。请先检查本机保留的修改。", {
          revision: snapshot.revision,
        });
      }
      const old = db
        .prepare("SELECT request_hash, result FROM operations WHERE id = ?")
        .get(envelope.commandId);
      if (old) {
        if (old.request_hash !== hash)
          conflict("COMMAND_ID_REUSED", "操作标识已被其他请求使用。");
        if (preview) conflict("COMMAND_ALREADY_APPLIED", "这批操作已经提交。");
        if (!old.result)
          conflict(
            "COMMAND_EXPIRED",
            "这项操作的同步确认已过期，请检查当前记录。",
          );
        return JSON.parse(String(old.result));
      }

      const mergeable =
        [
          "create",
          "update",
          "recordCreate",
          "recordUpdate",
          "undo",
          "redo",
          "agentUndo",
        ].includes(payload.kind) ||
        (payload.kind === "settings" && payload.initialize);
      if (
        envelope.baseRevision > snapshot.revision ||
        (!mergeable && envelope.baseRevision !== snapshot.revision)
      ) {
        conflict("REVISION_CHANGED", "其他设备刚修改了工作区，请检查后重试。", {
          revision: snapshot.revision,
        });
      }

      const revision = snapshot.revision + 1;
      let sequence = 0;
      const m = new Mutation(db, revision, time, () =>
        deterministicId(envelope.commandId + ":" + sequence++),
      );
      const message = apply(
        m,
        envelope,
        expiration,
        onChangedAction,
        resolveAction,
      );
      m.assertInvariants();
      const hasChange =
        m.itemChanges.size ||
        m.seriesChanges.size ||
        m.recordChanges.size ||
        m.settingsChange;
      const undoable =
        !!hasChange &&
        payload.kind !== "permanent" &&
        payload.kind !== "recordPermanent" &&
        payload.kind !== "agentUndo" &&
        !(payload.kind === "settings" && payload.initialize);
      const result: CommandResult = {
        revision,
        epoch: snapshot.epoch,
        patch: m.patch(),
        message,
        undoId: undoable ? envelope.commandId : null,
        ...(payload.kind === "agentBatch" && {
          agent: {
            summary: payload.summary,
            actionCount: payload.actions.length,
          },
        }),
      };
      const logged = observe || undoable ? m.log() : undefined;
      observe?.(result, logged!);
      if (preview) return { ...result, undoId: null };
      db.prepare(
        `
      INSERT INTO operations(id, client_id, kind, request_hash, revision, created_at, result, changes, undoable)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      ).run(
        envelope.commandId,
        envelope.clientId,
        payload.kind,
        hash,
        revision,
        time,
        JSON.stringify(result),
        undoable ? JSON.stringify(logged) : null,
        Number(undoable),
      );
      db.prepare("UPDATE meta SET revision = ? WHERE id = 1").run(revision);
      db.prepare(
        "UPDATE operations SET result = NULL, changes = NULL, undoable = 0 WHERE created_at < ? AND result IS NOT NULL",
      ).run(expiration);
      return result;
    },
    preview,
  );
}
