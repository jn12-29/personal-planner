import { recordHeading } from "../shared/model.ts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { agentActionSchema } from "../shared/commands.ts";
import { labels, type Item, type CommandResult } from "../shared/model.ts";
import type { PlannerRecord } from "../shared/records.ts";
import {
  changeDraftSchema,
  changeLoadSchema,
  changeSelectionSchema,
  editableKeys,
  riskyChange,
  type AgentAction,
  type ChangeEdit,
  type ChangeField,
  type ChangeFile,
  type ChangeGroup,
  type ChangeSelection,
  type ChangeSet,
  type ChangeDifference,
  type EditValue,
} from "../shared/change-sets.ts";
import { head, getItem, transaction } from "./db.ts";
import { runAgentCommand, semantic } from "./commands.ts";
import { conflict, PlannerError, reject } from "./errors.ts";
import type { MutationLog } from "./mutation.ts";
import { getRecord, recordSemantic } from "./records.ts";

export function writeChangeSet(db: DatabaseSync, entry: ChangeSet) {
  db.prepare(
    "INSERT INTO change_sets(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
  ).run(entry.file.id, JSON.stringify(entry));
}
export function allChangeSets(db: DatabaseSync): ChangeSet[] {
  return db
    .prepare("SELECT data FROM change_sets ORDER BY id")
    .all()
    .map((row) => JSON.parse(String(row.data)));
}
export function activeChangeSet(db: DatabaseSync): ChangeSet | null {
  const row = db
    .prepare("SELECT data FROM change_sets WHERE state='open'")
    .get();
  return row ? JSON.parse(String(row.data)) : null;
}
export function getChangeSet(db: DatabaseSync, id: string): ChangeSet {
  const row = db.prepare("SELECT data FROM change_sets WHERE id=?").get(id);
  if (!row) throw new PlannerError(404, "NOT_FOUND", "找不到这份变更文件。");
  return JSON.parse(String(row.data));
}

function requireOpen(db: DatabaseSync, id: string) {
  const set = getChangeSet(db, id);
  if (set.state !== "open") conflict("CHANGE_CLOSED", "这份变更文件已处理。");
  return set;
}

export function dependencies(file: ChangeFile, selected: string[]) {
  const map = new Map(file.groups.map((group) => [group.id, group]));
  if (map.size !== file.groups.length)
    reject("CHANGE_GROUP", "变更组 ID 重复。");
  for (const id of selected)
    if (!map.has(id)) reject("CHANGE_SELECTION", "找不到选中的变更组。");
  const visiting = new Set<string>(),
    added = new Set<string>();
  const groups: ChangeGroup[] = [];
  function visit(id: string) {
    if (added.has(id)) return;
    const group = map.get(id);
    if (!group) reject("CHANGE_DEPENDENCY", "缺少依赖的变更组。");
    if (visiting.has(id)) reject("CHANGE_DEPENDENCY", "变更组的依赖不能成环。");
    visiting.add(id);
    for (const dep of group.dependsOn) visit(dep);
    visiting.delete(id);
    added.add(id);
    groups.push(group);
  }
  for (const group of file.groups)
    if (selected.includes(group.id)) visit(group.id);
  return groups;
}

function checkSources(db: DatabaseSync, file: ChangeFile) {
  for (const ref of file.refs) {
    const source =
      ref.type === "item" ? getItem(db, ref.id) : getRecord(db, ref.id);
    if (!source || source.deletedAt || source.revision !== ref.revision)
      conflict("SOURCE_CHANGED", "引用的来源已变动，请重新读取后生成。");
  }
}

function inspect(db: DatabaseSync, command: unknown) {
  let log: MutationLog | undefined;
  const result = runAgentCommand(db, "preview", command, (_result, changes) => {
    log = changes;
  });
  return { result, log: log! };
}

function toEnvelope(
  file: ChangeFile,
  identity: Omit<ChangeSelection, "selected" | "draftRevision">,
  actions: AgentAction[],
) {
  return {
    ...identity,
    payload: { kind: "agentBatch", summary: file.title, actions },
  };
}

function logBefore(log: MutationLog): ChangeSet["before"][string] {
  return [
    ...log.items.map(([id, { before }]) => ({
      type: "item" as const,
      id,
      value: semantic(before),
    })),
    ...(log.records ?? []).map(([id, { before }]) => ({
      type: "record" as const,
      id,
      value: recordSemantic(before),
    })),
  ].filter((entry) => entry.value !== null);
}

export function loadChangeSet(db: DatabaseSync, input: unknown) {
  const parsed = changeLoadSchema.safeParse(input);
  if (!parsed.success)
    reject(
      "INVALID_CHANGE_FILE",
      "文件格式或命令无效。 " + (parsed.error.issues[0]?.path.join(".") ?? ""),
    );
  const { name, file, replace } = parsed.data;
  const existing = db
    .prepare("SELECT data FROM change_sets WHERE id=?")
    .get(file.id);
  if (existing) {
    const set = JSON.parse(String(existing.data)) as ChangeSet;
    if (!equal(set.file, file))
      conflict("COMMAND_ID_REUSED", "相同文件 ID 已用于不同内容。");
    return set;
  }
  const now = head(db);
  if (file.epoch !== now.epoch)
    conflict("WORKSPACE_RESET", "文件属于另一个工作区版本。");
  if (file.baseRevision !== now.revision)
    conflict("REVISION_CHANGED", "文件依据的工作区已更新。请重新读取后生成。", {
      revision: now.revision,
    });
  const open = activeChangeSet(db);
  if (open && !replace)
    conflict("CHANGE_ALREADY_OPEN", "已有一份待审阅文件，可先处理或显式替换。");
  if (file.groups.reduce((sum, group) => sum + group.actions.length, 0) > 100)
    reject("INVALID_CHANGE_FILE", "一份文件最多有 100 个操作。");
  checkSources(db, file);
  const before: ChangeSet["before"] = {};
  for (const group of file.groups) {
    const resolved = dependencies(file, [group.id]);
    const { log } = inspect(
      db,
      toEnvelope(
        file,
        {
          clientId: file.id,
          commandId: randomUUID(),
          epoch: now.epoch,
          baseRevision: now.revision,
        },
        resolved.flatMap((value) => value.actions),
      ),
    );
    before[group.id] = logBefore(log);
  }
  const retimes = file.groups
    .flatMap((group) => group.actions)
    .filter(
      (action) =>
        action.kind === "update" &&
        ["plannedDate", "dueDate", "followupDate"].some(
          (key) => key in action.fields,
        ),
    ).length;
  const risky = (group: ChangeGroup) =>
    riskyChange(group) ||
    (retimes > 5 &&
      group.actions.some(
        (action) =>
          action.kind === "update" &&
          ["plannedDate", "dueDate", "followupDate"].some(
            (key) => key in action.fields,
          ),
      ));
  const selected = file.groups
    .filter((group) => !dependencies(file, [group.id]).some(risky))
    .map((group) => group.id);
  const set: ChangeSet = {
    name,
    file,
    before,
    loadedAt: new Date().toISOString(),
    state: "open",
    draft: { revision: 0, selected, edits: [] },
    execution: null,
  };
  transaction(db, () => {
    if (open) writeChangeSet(db, { ...open, state: "discarded" });
    writeChangeSet(db, set);
  });
  return set;
}

export function saveChangeDraft(db: DatabaseSync, id: string, input: unknown) {
  const parse = changeDraftSchema.safeParse(input);
  if (!parse.success) reject("INVALID_DRAFT", "审阅草稿格式无效。");
  const next = parse.data;
  const set = requireOpen(db, id);
  if (next.revision !== set.draft.revision)
    conflict("DRAFT_CHANGED", "另一台设备刚修改了审阅草稿，请重新读取。");
  if (set.file.epoch !== head(db).epoch)
    conflict("WORKSPACE_RESET", "工作区已恢复。");
  dependencies(set.file, next.selected);
  const groups = new Map(set.file.groups.map((group) => [group.id, group]));
  const edits = new Set<string>();
  for (const edit of next.edits) {
    const action = groups.get(edit.groupId)?.actions[edit.action];
    if (!action || !editableKeys(action).includes(edit.key))
      reject("INVALID_DRAFT", "此命令字段不能在审阅中修改。");
    const key = edit.groupId + ":" + edit.action + ":" + edit.key;
    if (edits.has(key)) reject("INVALID_DRAFT", "草稿里有重复的字段。");
    edits.add(key);
  }
  if (equal(next, set.draft)) return set.draft;
  const draft = { ...next, revision: next.revision + 1 };
  writeChangeSet(db, { ...set, draft });
  return draft;
}

function entity(db: DatabaseSync, action: AgentAction) {
  const id = action.id;
  return action.kind.startsWith("record") ? getRecord(db, id) : getItem(db, id);
}
function props(value: unknown): Record<string, unknown> {
  return (value ?? {}) as Record<string, unknown>;
}
function plain(value: unknown): EditValue {
  return typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
    ? value
    : null;
}
function originalValue(action: AgentAction, key: ChangeEdit["key"]): EditValue {
  if (action.kind === "update" || action.kind === "recordUpdate")
    return plain(props(action.fields)[key]);
  if (action.kind === "repeat") return plain(props(action.rule)[key]);
  if (action.kind === "create" && key === "attention")
    return action.attention ?? (action.parentId ? "none" : "inbox");
  return plain(props(action)[key]);
}

function currentValue(
  db: DatabaseSync,
  action: AgentAction,
  key: ChangeEdit["key"],
): EditValue {
  const current = entity(db, action);
  if (
    action.kind === "create" ||
    action.kind === "recordCreate" ||
    action.kind === "copy"
  )
    return null;
  if (action.kind === "repeat")
    return current && "recurrence" in current
      ? plain(props(current.recurrence)[key])
      : null;
  if (action.kind === "recordLink")
    return current && "links" in current
      ? (current.links.find((link) => link.itemId === action.itemId)?.role ??
          null)
      : null;
  return plain(props(current)[key]);
}

function compile(db: DatabaseSync, group: ChangeGroup, edits: ChangeEdit[]) {
  const actions: AgentAction[] = [];
  group.actions.forEach((original, index) => {
    const relevant = edits.filter(
      (edit) => edit.groupId === group.id && edit.action === index,
    );
    const draft = structuredClone(original);
    const raw = props(draft);
    const newDates: Record<string, EditValue> = {};
    let skip = false;
    for (const edit of relevant) {
      const { key, value, keep } = edit;
      if (draft.kind === "update" || draft.kind === "recordUpdate") {
        if (keep) {
          delete props(draft.fields)[key];
          delete props(draft.base)[key];
        } else props(draft.fields)[key] = value;
      } else if (
        draft.kind === "create" &&
        (key === "plannedDate" || key === "dueDate")
      ) {
        if (!keep && value !== null) newDates[key] = value!;
      } else if (draft.kind === "repeat") {
        if (key === "period" && value === null && !keep) {
          draft.rule = null;
          continue;
        }
        const rule = props(
          draft.rule ?? { period: "week", interval: 1, endDate: null },
        );
        rule[key] = keep ? currentValue(db, original, key) : value;
        raw.rule = rule;
      } else if (keep) {
        if (draft.kind === "recordLink") skip = true;
        else delete raw[key];
      } else if (
        value === null &&
        [
          "attention",
          "beforeId",
          "order",
          "restorePolicy",
          "repeatPolicy",
        ].includes(key)
      ) {
        delete raw[key];
      } else raw[key] = value;
    }
    if (
      skip ||
      ((draft.kind === "update" || draft.kind === "recordUpdate") &&
        !Object.keys(draft.fields).length) ||
      (draft.kind === "move" &&
        draft.attention === undefined &&
        draft.parentId === undefined &&
        draft.order === undefined &&
        draft.beforeId === undefined)
    )
      return;
    const valid = agentActionSchema.safeParse(draft);
    if (!valid.success)
      reject("INVALID_CHANGE_VALUE", "「" + group.title + "」中的字段无效。", {
        groupId: group.id,
        actionIndex: index,
        field: relevant.at(-1)?.key,
      });
    actions.push(valid.data);
    if (Object.keys(newDates).length) {
      const update = agentActionSchema.safeParse({
        kind: "update",
        id: draft.id,
        fields: newDates,
        base: Object.fromEntries(
          Object.keys(newDates).map((key) => [key, null]),
        ),
      });
      if (!update.success)
        reject(
          "INVALID_CHANGE_VALUE",
          "「" + group.title + "」中的日期无效。",
          {
            groupId: group.id,
            actionIndex: index,
            field: Object.keys(newDates)[0],
          },
        );
      actions.push(update.data);
    }
  });
  return actions;
}

export function changeView(db: DatabaseSync, set: ChangeSet) {
  const { before: _before, ...visible } = set;
  const groups = set.file.groups.map((group) => {
    const members = group.actions.map((action, index) => {
      const current = entity(db, action);
      const fields: ChangeField[] = editableKeys(action)
        .filter(
          (key) =>
            !(
              action.kind === "create" &&
              ["plannedDate", "dueDate"].includes(key) &&
              group.actions.some(
                (next) =>
                  next.kind === "update" &&
                  next.id === action.id &&
                  key in next.fields,
              )
            ),
        )
        .map((key) => ({
          key,
          original: originalValue(action, key),
          current: currentValue(db, action, key),
          canKeep:
            action.kind === "update" ||
            action.kind === "recordUpdate" ||
            action.kind === "move" ||
            action.kind === "recordLink",
        }));
      return {
        index,
        kind: action.kind,
        id: action.id,
        title: current
          ? "title" in current
            ? current.title
            : recordHeading(current.body)
          : action.kind === "create"
            ? action.title
            : action.kind === "recordCreate"
              ? recordHeading(action.body)
              : group.title,
        fields,
      };
    });
    let final: AgentAction[] = [];
    let error: string | undefined;
    try {
      final = compile(db, group, set.draft.edits);
    } catch (caught) {
      error = (caught as Error).message;
    }
    return {
      id: group.id,
      title: group.title,
      reason: group.reason,
      dependsOn: group.dependsOn,
      required: dependencies(set.file, [group.id]).map((value) => value.id),
      risky: riskyChange(group),
      members,
      final,
      error,
    };
  });
  const now = head(db);
  return {
    ...visible,
    groups,
    workspace: now,
    stale: set.file.epoch !== now.epoch,
    url: "/?changes=" + set.file.id,
  };
}

export function reviewChanges(
  db: DatabaseSync,
  id: string,
  input: unknown,
  apply: boolean,
) {
  const parsed = changeSelectionSchema.safeParse(input);
  if (!parsed.success) reject("CHANGE_SELECTION", "需明确选择要处理的变更组。");
  const selection = parsed.data;
  const set = getChangeSet(db, id);
  const now = head(db);
  if (selection.epoch !== now.epoch || set.file.epoch !== now.epoch)
    conflict("WORKSPACE_RESET", "工作区已恢复，请重新生成文件。");
  const { selected, draftRevision, ...identity } = selection;
  if (set.state !== "open") {
    if (apply && set.execution && equal(set.execution.identity, selection))
      return runAgentCommand(
        db,
        "apply",
        toEnvelope(set.file, identity, set.execution.actions),
      );
    conflict("CHANGE_CLOSED", "这份变更文件已处理。");
  }
  if (draftRevision !== set.draft.revision)
    conflict("DRAFT_CHANGED", "审阅草稿已更改，请重新读取当前内容。");
  if (identity.baseRevision !== now.revision)
    conflict("REVISION_CHANGED", "工作区刚更新，请重新核对差异。", {
      revision: now.revision,
    });
  const resolved = dependencies(set.file, selected);
  checkSources(db, set.file);
  if (now.revision !== set.file.baseRevision)
    for (const group of resolved)
      for (const prior of set.before[group.id]) {
        const current =
          prior.type === "item"
            ? semantic(getItem(db, prior.id))
            : recordSemantic(getRecord(db, prior.id));
        if (!equal(prior.value, current))
          conflict(
            "CHANGE_STALE",
            "选中组涉及的内容已修改，请核对后重新生成。",
            {
              revision: now.revision,
              groupId: group.id,
            },
          );
      }
  const compiled = resolved.map((group) => ({
    group,
    actions: compile(db, group, set.draft.edits),
  }));
  const effective = compiled.filter(({ actions }) => actions.length);
  const groups = effective.map(({ group }) => group.id);
  const actions = effective.flatMap(({ actions }) => actions);
  if (!actions.length) reject("CHANGE_EMPTY", "所选组没有待应用的变更。");
  if (actions.length > 100)
    reject("INVALID_CHANGE_VALUE", "合成后最多可应用 100 个操作。");
  const command = toEnvelope(set.file, identity, actions);
  const { result, log } = inspect(db, command);
  const changes = difference(db, log);
  if (!apply)
    return {
      ...result,
      id,
      selected: groups,
      required: groups.filter((group) => !selected.includes(group)),
      changes,
      baseRevision: now.revision,
      draftRevision,
    };
  if (!changes.length) reject("CHANGE_EMPTY", "所选命令没有改变任何内容。");
  return runAgentCommand(db, "apply", command, (applied: CommandResult) => {
    if (!applied.undoId) reject("CHANGE_EMPTY", "所选命令没有改变任何内容。");
    writeChangeSet(db, {
      ...set,
      state: "applied",
      execution: {
        identity: selection,
        groups,
        actions,
        undoId: applied.undoId,
        skipped: set.file.groups
          .map((group) => group.id)
          .filter((id) => !groups.includes(id)),
        editedGroups: groups.filter((id) =>
          set.draft.edits.some((edit) => edit.groupId === id),
        ),
      },
    });
  });
}

export function discardChanges(
  db: DatabaseSync,
  id: string,
  draftRevision: number,
) {
  const set = requireOpen(db, id);
  if (set.draft.revision !== draftRevision)
    conflict("DRAFT_CHANGED", "审阅草稿已更改，请重新读取。");
  const discarded: ChangeSet = { ...set, state: "discarded" };
  writeChangeSet(db, discarded);
  return discarded;
}
function difference(db: DatabaseSync, log: MutationLog): ChangeDifference[] {
  const itemName = (id: string | null | undefined) => {
    if (!id) return "根层";
    return (
      log.items.find(([key]) => key === id)?.[1].after?.title ??
      getItem(db, id)?.title ??
      id
    );
  };
  const value = (value: unknown) =>
    value == null || value === "" ? "无" : String(value);
  const output: ChangeDifference[] = [];
  for (const [id, { before, after }] of log.items) {
    const fields: ChangeDifference["fields"] = [];
    const add = (field: string, a: unknown, b: unknown) => {
      if (!equal(a, b))
        fields.push({ field, before: value(a), after: value(b) });
    };
    add("标题", before?.title, after?.title);
    add(
      "安排",
      before && labels.attention[before.attention],
      after && labels.attention[after.attention],
    );
    add(
      "归属",
      before && itemName(before.parentId),
      after && itemName(after.parentId),
    );
    const state = (item: Item | null) =>
      item
        ? item.deletedAt
          ? "回收站"
          : labels.lifecycle[item.lifecycle]
        : null;
    add("状态", state(before), state(after));
    for (const field of ["plannedDate", "dueDate", "followupDate"] as const)
      add(labels.date[field], before?.[field], after?.[field]);
    add("备注", before?.notes, after?.notes);
    const repeat = (i: Item | null) =>
      i?.recurrence
        ? `每 ${i.recurrence.interval} ${labels.period[i.recurrence.period]}${i.recurrence.endDate ? "，至 " + i.recurrence.endDate : ""}`
        : null;
    add("重复", repeat(before), repeat(after));
    if (
      before &&
      after &&
      before.parentId === after.parentId &&
      before.attention === after.attention &&
      (before.siblingRank !== after.siblingRank ||
        before.attentionRank !== after.attentionRank)
    )
      fields.push({ field: "顺序", before: "原位置", after: "重新排序" });
    if (fields.length)
      output.push({
        type: "item",
        id,
        title: (after ?? before)!.title,
        fields,
      });
  }
  for (const [id, { before, after }] of log.records ?? []) {
    const fields: ChangeDifference["fields"] = [];
    const add = (field: string, a: unknown, b: unknown) => {
      if (!equal(a, b))
        fields.push({ field, before: value(a), after: value(b) });
    };
    add("正文", before?.body, after?.body);
    const status = (record: PlannerRecord | null) =>
      record
        ? record.deletedAt
          ? "回收站"
          : record.triaged
            ? "已整理"
            : "待整理"
        : null;
    add("状态", status(before), status(after));
    add("发生日期", before?.occurredOn, after?.occurredOn);
    const links = (record: PlannerRecord | null) =>
      record?.links
        .map(
          (link) =>
            itemName(link.itemId) + (link.role === "source" ? "（派生）" : ""),
        )
        .join("、");
    add("关联", links(before), links(after));
    if (fields.length)
      output.push({
        type: "record",
        id,
        title: recordHeading((after ?? before)!.body),
        fields,
      });
  }
  return output;
}
