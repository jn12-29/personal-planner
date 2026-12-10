import { recordHeading } from "../shared/model.ts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { agentActionSchema } from "../shared/commands.ts";
import {
  dateFields,
  labels,
  type Item,
  type CommandResult,
} from "../shared/model.ts";
import type { PlannerRecord } from "../shared/records.ts";
import {
  changeDraftSchema,
  changeLoadSchema,
  changeSelectionSchema,
  changeReviewSchema,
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
  type ChangeReviewResponse,
  type EditValue,
} from "../shared/change-sets.ts";
import { head, getItem, transaction } from "./db.ts";
import { runAgentCommand, semantic } from "./commands.ts";
import { conflict, PlannerError, reject } from "./errors.ts";
import type { MutationLog } from "./mutation.ts";
import { getRecord, recordSemantic } from "./records.ts";
import { captureStructure, checkStructure } from "./change-conflicts.ts";

import {
  actionTargets,
  creatorId,
  contentId,
  checkEpoch,
  checkRevision,
  findChangeSet,
  finishGroups,
  getChangeSet,
  groupDraft,
  openBatches,
  overlay,
  pendingGroups,
  writeChangeSet,
} from "./change-overlay.ts";
export function changeGroupOrder<
  Group extends Pick<ChangeGroup, "id" | "dependsOn">,
>(file: { groups: Group[] }) {
  const map = new Map(
    file.groups.map((group, position) => [group.id, { group, position }]),
  );
  if (map.size !== file.groups.length)
    reject("CHANGE_GROUP", "变更组 ID 重复。");
  return (selected: string[]) => {
    const roots = Array.from(new Set(selected), (id) => {
      const entry = map.get(id);
      if (!entry) reject("CHANGE_SELECTION", "找不到选中的变更组。");
      return entry;
    }).sort((a, b) => a.position - b.position);
    const visiting = new Set<string>();
    const added = new Set<string>();
    const groups: Group[] = [];
    for (const { group } of roots) {
      if (added.has(group.id)) continue;
      const stack = [{ group, dependencyIndex: 0 }];
      visiting.add(group.id);
      while (stack.length) {
        const frame = stack.at(-1)!;
        const dependency = frame.group.dependsOn[frame.dependencyIndex++];
        if (dependency === undefined) {
          stack.pop();
          visiting.delete(frame.group.id);
          added.add(frame.group.id);
          groups.push(frame.group);
          continue;
        }
        if (added.has(dependency)) continue;
        if (visiting.has(dependency))
          reject("CHANGE_DEPENDENCY", "变更组的依赖不能成环。");
        const entry = map.get(dependency);
        if (!entry) reject("CHANGE_DEPENDENCY", "缺少依赖的变更组。");
        visiting.add(dependency);
        stack.push({ group: entry.group, dependencyIndex: 0 });
      }
    }
    return groups;
  };
}

function checkSources(
  db: DatabaseSync,
  file: ChangeFile,
  groups: ChangeGroup[],
) {
  const creates = new Set(groups.flatMap((g) => g.actions.map(creatorId)));
  for (const { ref, groupId } of [
    ...file.refs.map((ref) => ({ ref, groupId: undefined })),
    ...groups.flatMap((group) =>
      (group.refs ?? []).map((ref) => ({ ref, groupId: group.id })),
    ),
  ]) {
    const source =
      ref.type === "item" ? getItem(db, ref.id) : getRecord(db, ref.id);
    if (!source && ref.revision === 0 && creates.has(ref.id)) continue;
    if (!source || source.deletedAt || source.revision !== ref.revision)
      conflict("SOURCE_CHANGED", "引用的来源已变动，请重新读取后生成。", {
        groupId,
      });
  }
}

function alreadySatisfied(db: DatabaseSync, action: AgentAction) {
  switch (action.kind) {
    case "recordTrash":
    case "recordRestore": {
      const record = getRecord(db, action.id);
      return (
        !!record &&
        Boolean(record.deletedAt) === (action.kind === "recordTrash")
      );
    }
    case "wait":
    case "resume":
    case "complete":
    case "cancel":
    case "trash":
    case "restore":
    case "repeat":
    case "move": {
      const item = getItem(db, action.id);
      if (!item) return false;
      if (action.kind === "trash")
        return !!item.deletedAt && !action.repeatPolicy;
      if (item.deletedAt) return false;
      switch (action.kind) {
        case "wait":
          return item.lifecycle === "waiting";
        case "resume":
          return item.lifecycle === "open";
        case "complete":
          return (
            item.lifecycle === "done" &&
            !item.recurrence &&
            !action.repeatPolicy
          );
        case "cancel":
          return (
            item.lifecycle === "cancelled" &&
            !item.recurrence &&
            !action.repeatPolicy
          );
        case "restore":
          return item.lifecycle === "open" || item.lifecycle === "waiting";
        case "repeat":
          return equal(item.recurrence, action.rule);
        case "move":
          return (
            !action.order &&
            action.beforeId === undefined &&
            (action.parentId === undefined ||
              action.parentId === item.parentId) &&
            (action.attention ??
              (action.parentId && item.attention === "inbox"
                ? "none"
                : item.attention)) === item.attention
          );
      }
    }
    default:
      return false;
  }
}

function inspect(
  db: DatabaseSync,
  command: unknown,
  changed?: (index: number) => void,
) {
  let log: MutationLog | undefined;
  const actions: AgentAction[] = [];
  const checkedFields = new Map<string, Set<string>>();
  const result = runAgentCommand(
    db,
    "preview",
    command,
    (_result, changes) => {
      log = changes;
    },
    changed,
    (mutation, original) => {
      if (alreadySatisfied(db, original)) return null;
      let action = original;
      if (original.kind === "recordCreate") {
        action = {
          ...original,
          refs: original.refs.map((ref) => {
            const delta =
              ref.type === "item"
                ? mutation.itemChanges.get(ref.id)
                : mutation.recordChanges.get(ref.id);
            return ref.revision === 0 && delta?.before === null && delta.after
              ? { ...ref, revision: delta.after.revision }
              : ref;
          }),
        };
      }
      if (original.kind === "update" || original.kind === "recordUpdate") {
        const change =
          original.kind === "update"
            ? mutation.itemChanges.get(original.id)
            : mutation.recordChanges.get(original.id);
        const key = original.kind + ":" + original.id;
        const fields = checkedFields.get(key) ?? new Set<string>();
        const updated = { ...original };
        updated.base = { ...updated.base };
        const base = props(updated.base);
        const current = change
          ? change.after
          : fields.size
            ? entity(db, original)
            : null;
        for (const field of Object.keys(original.fields)) {
          if (
            current &&
            (fields.has(field) ||
              (change &&
                (change.before === null ||
                  equal(props(change.before)[field], base[field]))))
          )
            base[field] = props(current)[field];
          fields.add(field);
        }
        checkedFields.set(key, fields);
        action = updated;
      }
      actions.push(action);
      return action;
    },
  );
  return { result, log: log!, actions };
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

function riskyGroups(file: ChangeFile, before: ChangeSet["before"]) {
  const retimes = new Map(
    file.groups.map((group) => {
      const existing = new Set(
        before[group.id]
          .filter((entry) => entry.type === "item")
          .map(({ id }) => id),
      );
      const actions = group.actions.filter(
        (action) =>
          action.kind === "update" &&
          existing.has(action.id) &&
          dateFields.some((field) => field in action.fields),
      );
      return [group.id, actions.length];
    }),
  );
  const bulk = [...retimes.values()].reduce((sum, count) => sum + count, 0) > 5;
  return new Set(
    file.groups
      .filter(
        (group) => riskyChange(group) || (bulk && retimes.get(group.id)! > 0),
      )
      .map(({ id }) => id),
  );
}

export function loadChangeSet(
  db: DatabaseSync,
  input: unknown,
  loadHash?: string,
) {
  const parsed = changeLoadSchema.safeParse(input);
  if (!parsed.success)
    reject(
      "INVALID_CHANGE_FILE",
      "文件格式或命令无效。 " + (parsed.error.issues[0]?.path.join(".") ?? ""),
    );
  const { name, file, replace } = parsed.data;
  const existing = findChangeSet(db, file.id);
  if (existing) {
    if (!equal(existing.file, file))
      conflict("COMMAND_ID_REUSED", "相同文件 ID 已用于不同内容。");
    return existing;
  }
  const now = head(db);
  if (file.epoch !== now.epoch)
    conflict("WORKSPACE_RESET", "文件属于另一个工作区版本。");
  if (file.baseRevision !== now.revision)
    conflict("REVISION_CHANGED", "工作区已变动，请重新读取后再送审。", {
      revision: now.revision,
    });
  const batches = openBatches(db);
  const old = replace && getChangeSet(db, replace.id);
  if (old && replace) {
    checkEpoch(db, replace.epoch);
    checkRevision(old.draft.revision, replace.revision);
    validateRemoval(
      db,
      pendingGroups(old).map((g) => g.id),
      [],
    );
    if (old.state !== "open") conflict("CHANGE_CLOSED", "该批次已经处理。");
  }
  const prior = overlay(
    db,
    batches.filter((b) => b.file.id !== old?.file.id),
  );
  const order = changeGroupOrder({
    groups: [...prior.file.groups, ...file.groups],
  });
  const before = inspectChangeFile(db, file, order, prior.draft.edits);
  const excluded = riskyGroups(file, before);
  for (const group of order(file.groups.map(({ id }) => id))) {
    if (
      group.dependsOn.some(
        (id) =>
          excluded.has(id) ||
          (prior.file.groups.some((g) => g.id === id) &&
            !prior.draft.selected.includes(id)),
      )
    )
      excluded.add(group.id);
  }
  const selected = file.groups
    .filter(({ id }) => !excluded.has(id))
    .map((group) => group.id);
  const set: ChangeSet = {
    name,
    loadHash,
    file,
    before,
    loadedAt: new Date().toISOString(),
    state: "open",
    draft: { revision: 0, selected, edits: [] },
    execution: null,
  };
  transaction(db, () => {
    if (old)
      finishGroups(
        db,
        new Set(pendingGroups(old).map((g) => g.id)),
        "discarded",
      );
    writeChangeSet(db, set);
  });
  return set;
}

export function inspectChangeFile(
  db: DatabaseSync,
  file: ChangeFile,
  order: (selected: string[]) => ChangeGroup[],
  edits: ChangeEdit[],
) {
  const now = head(db);

  const before: ChangeSet["before"] = {};
  for (const group of file.groups) {
    const resolved = order([group.id]);
    checkSources(db, file, resolved);
    const originalActions = resolved.flatMap((group) =>
      compile(db, group, edits).map((v) => v.action),
    );
    try {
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
          originalActions,
        ),
      );
      before[group.id] = [
        ...logBefore(log),
        ...captureStructure(db, originalActions),
      ];
    } catch (error) {
      if (error instanceof PlannerError) error.details.groupTitle = group.title;
      throw error;
    }
  }
  return before;
}

export function saveChangeDraft(db: DatabaseSync, input: unknown) {
  const parse = changeDraftSchema.safeParse(input);
  if (!parse.success) reject("INVALID_DRAFT", "审阅草稿格式无效。");
  const next = parse.data;
  const set = overlay(db);
  if (next.revision !== set.draft.revision)
    conflict("DRAFT_CHANGED", "另一台设备刚修改了审阅草稿，请重新读取。");
  if (set.file.epoch !== head(db).epoch)
    conflict("WORKSPACE_RESET", "工作区已恢复。");
  if (new Set(next.selected).size !== next.selected.length)
    reject("INVALID_DRAFT", "选择包含重复变更。");
  changeGroupOrder(set.file)(next.selected);
  const groups = new Map(set.file.groups.map((group) => [group.id, group]));
  const edits = new Set<string>();
  for (const edit of next.edits) {
    const action = groups.get(edit.groupId)?.actions[edit.action];
    if (
      !action ||
      (edit.contentId && edit.contentId !== contentId(action)) ||
      !editableKeys(action).includes(edit.key)
    )
      reject("INVALID_DRAFT", "此命令字段不能在审阅中修改。");
    const key = edit.groupId + ":" + edit.action + ":" + edit.key;
    if (edits.has(key)) reject("INVALID_DRAFT", "草稿里有重复的字段。");
    edits.add(key);
  }
  if (equal(next, set.draft)) return set.draft;
  const draft = { ...next, revision: next.revision + 1 };
  transaction(db, () => {
    for (const batch of openBatches(db)) {
      const part = groupDraft(draft, pendingGroups(batch));
      if (
        !equal(part, {
          selected: batch.draft.selected,
          edits: batch.draft.edits,
        })
      )
        writeChangeSet(db, {
          ...batch,
          draft: { ...part, revision: batch.draft.revision + 1 },
        });
    }
  });
  return overlay(db).draft;
}

function entity(db: DatabaseSync, action: AgentAction) {
  const id = action.id;
  return action.kind.startsWith("record") ? getRecord(db, id) : getItem(db, id);
}
function props(value: unknown): Record<string, unknown> {
  return (value ?? {}) as Record<string, unknown>;
}
function plain(value: unknown): EditValue {
  if (Array.isArray(value)) return value;
  return typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
    ? value
    : null;
}
function originalValue(action: AgentAction, key: ChangeEdit["key"]): EditValue {
  if (action.kind === "update" || action.kind === "recordUpdate")
    return plain(props(action.fields)[key]);
  if (action.kind === "recordCreate" && key === "links") return action.links;
  if (action.kind === "recordCreate" && key === "remindOnHome")
    return action.remindOnHome ?? false;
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
  if (action.kind === "recordLink" && key === "itemId") return null;
  if (action.kind === "recordLink")
    return current && "links" in current
      ? (current.links.find((link) => link.itemId === action.itemId)?.role ??
          null)
      : null;
  return plain(props(current)[key]);
}

export function compile(
  db: DatabaseSync,
  group: ChangeGroup,
  edits: ChangeEdit[],
) {
  const actions: { action: AgentAction; index: number }[] = [];
  group.actions.forEach((original, index) => {
    const relevant = edits.filter(
      (edit) => edit.groupId === group.id && edit.action === index,
    );
    const draft = structuredClone(original);
    const raw = props(draft);
    let skip = false;
    for (const edit of relevant) {
      const { key, value, keep, confirmedBase } = edit;
      if (draft.kind === "update" || draft.kind === "recordUpdate") {
        if (keep) {
          delete props(draft.fields)[key];
          delete props(draft.base)[key];
        } else {
          props(draft.fields)[key] = value;
          if (confirmedBase !== undefined)
            props(draft.base)[key] = confirmedBase;
        }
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
        field:
          valid.error.issues[0]?.path.at(-1)?.toString() ??
          relevant.at(-1)?.key,
      });
    actions.push({ action: valid.data, index });
  });
  return actions;
}

export function changeView(db: DatabaseSync, set: ChangeSet) {
  const { before, loadHash: _loadHash, ...visible } = set;
  const risky = riskyGroups(set.file, before);
  const workspace = overlay(db);
  const order = changeGroupOrder(workspace.file);
  const groups = (
    set.state === "open" ? pendingGroups(set) : set.file.groups
  ).map((group) => {
    const members = group.actions.map((action, index) => {
      const current = entity(db, action);
      const fields: ChangeField[] = editableKeys(action).map((key) => ({
        key,
        original: originalValue(action, key),
        current: currentValue(db, action, key),
        base:
          action.kind === "update" || action.kind === "recordUpdate"
            ? plain(props(action.base)[key])
            : undefined,
        canKeep:
          key !== "itemId" &&
          (action.kind === "update" ||
            action.kind === "recordUpdate" ||
            action.kind === "move" ||
            action.kind === "recordLink"),
      }));
      return {
        index,
        kind: action.kind,
        id: contentId(action),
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
      final = compile(db, group, set.draft.edits).map(({ action }) => action);
    } catch (caught) {
      error = (caught as Error).message;
    }
    return {
      id: group.id,
      title: group.title,
      reason: [group.batchReason, group.reason].filter(Boolean).join("\n"),
      dependsOn:
        set.state === "open"
          ? workspace.file.groups.find((g) => g.id === group.id)!.dependsOn
          : group.dependsOn,
      required:
        set.state === "open" ? order([group.id]).map(({ id }) => id) : [],
      refs: [
        ...new Map(
          [
            ...set.file.refs,
            ...(group.refs ?? []),
            ...group.actions.flatMap((a) =>
              a.kind === "recordCreate" ? a.refs : [],
            ),
          ].map((ref) => [ref.type + ref.id, ref]),
        ).values(),
      ],
      risky: risky.has(group.id),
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
    reviewRevision: workspace.draft.revision,
    stale: set.file.epoch !== now.epoch,
    url: "/?changes=" + (set.approval ? set.file.id : "pending"),
  };
}

function reviewPlan(db: DatabaseSync, set: ChangeSet, selected: string[]) {
  const resolved = changeGroupOrder(set.file)(selected);
  const compiled = new Map(
    resolved.map((group) => [group.id, compile(db, group, set.draft.edits)]),
  );
  const newItems = new Map<string, string>();
  for (const group of set.file.groups)
    for (const action of group.actions) {
      if (action.kind === "create" || action.kind === "recordCreate")
        newItems.set(action.id, group.id);
      if (action.kind === "copy") newItems.set(action.newId, group.id);
    }
  const edges = new Map(
    resolved.map((group) => [group.id, new Set(group.dependsOn)]),
  );
  for (const group of resolved)
    for (const { action, index } of compiled.get(group.id)!)
      for (const id of actionTargets(action)) {
        const owner = newItems.get(id);
        if (!owner || owner === group.id) continue;
        if (!compiled.has(owner)) {
          const name = set.file.groups.find(
            (candidate) => candidate.id === owner,
          )!.title;
          reject(
            "CHANGE_DEPENDENCY",
            `先选中「${name}」，或在此组改选其他事项。`,
            { groupId: group.id, actionIndex: index },
          );
        }
        edges.get(group.id)!.add(owner);
      }
  const plan = changeGroupOrder({
    groups: set.file.groups.map((group) => ({
      ...group,
      dependsOn: [...(edges.get(group.id) ?? group.dependsOn)],
    })),
  })(selected);
  return plan.map((group) => ({ group, actions: compiled.get(group.id)! }));
}

function reportActionError(
  error: unknown,
  actions: { action: AgentAction; index: number; group: ChangeGroup }[],
): never {
  if (
    error instanceof PlannerError &&
    error.details.actionIndex !== undefined
  ) {
    const operation = actions[error.details.actionIndex];
    if (operation) {
      const { action, index, group } = operation;
      error.details.groupId = group.id;
      error.details.actionIndex = index;
      const conflicts = error.details.conflicts ?? error.details.recordConflict;
      if (
        conflicts &&
        (action.kind === "update" || action.kind === "recordUpdate")
      ) {
        const field = Object.keys(conflicts.fields)[0];
        const original = group.actions[index];
        error.details.field = field;
        error.details.fieldValues = {
          base: props("base" in original ? original.base : action.base)[
            field
          ] as string | number | boolean | null,
          current: props(conflicts.fields)[field] as
            string | number | boolean | null,
          proposed: props(action.fields)[field] as
            string | number | boolean | null,
        };
      }
    }
  }
  throw error;
}

export function reviewChanges(
  db: DatabaseSync,
  input: unknown,
  apply: boolean,
  submittedDraftRevision?: number,
) {
  const parsed = changeSelectionSchema.safeParse(input);
  if (!parsed.success) reject("CHANGE_SELECTION", "需明确选择要处理的变更组。");
  const selection = parsed.data;
  const previous = findChangeSet(db, selection.commandId);
  if (previous && !previous.approval)
    conflict("COMMAND_ID_REUSED", "审批 ID 已使用。");
  const set = previous?.approval ? previous : overlay(db);
  const now = head(db);
  if (selection.epoch !== now.epoch || set.file.epoch !== now.epoch)
    conflict("WORKSPACE_RESET", "工作区已恢复，请重新生成文件。");
  const { selected, draftRevision, ...identity } = selection;
  if (set.state !== "open") {
    if (apply && set.execution && equal(set.execution.identity, selection))
      return runAgentCommand(
        db,
        "apply",
        toEnvelope(
          set.file,
          {
            ...identity,
            baseRevision:
              set.execution.commandBaseRevision ?? identity.baseRevision,
          },
          set.execution.actions,
        ),
      );
    conflict("CHANGE_CLOSED", "这次审批已处理。");
  }
  if (draftRevision !== set.draft.revision)
    conflict("DRAFT_CHANGED", "审阅草稿已更改，请重新读取当前内容。");
  if (identity.baseRevision > now.revision)
    conflict("REVISION_CHANGED", "工作区修订已失效，请重新读取。", {
      revision: now.revision,
    });
  const plan = reviewPlan(db, set, selected);
  const approved = new Set(selected);
  const required = plan
    .map(({ group }) => group.id)
    .filter((id) => !approved.has(id));
  if (apply && required.length)
    reject("CHANGE_DEPENDENCY", "请一并确认前置组后再应用变更。", {
      groupId: required[0],
    });
  const batches = openBatches(db);
  const owners = new Map(
    batches.flatMap((batch) =>
      pendingGroups(batch).map((g) => [g.id, batch] as const),
    ),
  );
  for (const { group } of plan) {
    const batch = owners.get(group.id)!;
    const original = batch.file.groups.find((g) => g.id === group.id)!;
    for (const dep of original.dependsOn) {
      const approval = batch.resolvedBy?.[dep];
      if (approval && getChangeSet(db, approval).state === "undone")
        conflict("CHANGE_DEPENDENCY", "前置变更已撤销，请重新核对此建议。", {
          groupId: group.id,
        });
    }
  }
  const writes = new Map<string, { group: string; value: unknown }>();
  const order = changeGroupOrder(set.file);
  for (const { group, actions } of plan) {
    const dependencies = new Set(order([group.id]).map((g) => g.id));
    for (const { action } of actions) {
      const fields =
        action.kind === "recordLink"
          ? { ["link:" + action.itemId]: action.role }
          : action.kind === "copy"
            ? {}
            : [
                  "complete",
                  "cancel",
                  "restore",
                  "wait",
                  "resume",
                  "trash",
                  "recordTrash",
                  "recordRestore",
                ].includes(action.kind)
              ? { status: action.kind }
              : "fields" in action
                ? action.fields
                : action;
      for (const [field, value] of Object.entries(fields)) {
        if (["kind", "id", "base"].includes(field)) continue;
        const key = action.id + ":" + field;
        const earlier = writes.get(key);
        const humanField =
          earlier &&
          owners.get(earlier.group) !== owners.get(group.id) &&
          set.draft.edits.some(
            (e) =>
              e.groupId === earlier.group &&
              e.key === field &&
              set.file.groups.find((g) => g.id === e.groupId)?.actions[e.action]
                .id === action.id,
          );
        if (
          earlier &&
          (!dependencies.has(earlier.group) || humanField) &&
          !equal(earlier.value, value)
        )
          conflict(
            "PROPOSAL_CONFLICT",
            "所选变更对同一字段提出不同值，请编辑或分别审阅。",
            { groupId: group.id, field },
          );
        writes.set(key, { group: group.id, value });
      }
    }
  }
  checkSources(
    db,
    set.file,
    plan.map(({ group }) => group),
  );
  const actions = plan.flatMap(({ group, actions }) =>
    actions.map((operation) => ({ ...operation, group })),
  );
  if (!actions.length) reject("CHANGE_EMPTY", "所选组没有待应用的变更。");
  if (now.revision !== set.file.baseRevision)
    for (const { action, group } of actions) {
      if (alreadySatisfied(db, action)) continue;
      checkStructure(
        db,
        action,
        set.before[group.id],
        identity.baseRevision,
        owners.get(group.id)!.file.baseRevision,
        group.id,
      );
    }

  const executionIdentity = { ...identity, baseRevision: now.revision };
  const command = toEnvelope(
    set.file,
    executionIdentity,
    actions.map(({ action }) => action),
  );
  const effective = new Set<string>();
  let checked: ReturnType<typeof inspect>;
  try {
    checked = inspect(db, command, (index) =>
      effective.add(actions[index].group.id),
    );
  } catch (error) {
    reportActionError(error, actions);
  }
  const changes = difference(db, checked.log);
  if (!changes.length) reject("CHANGE_EMPTY", "所选命令没有改变任何内容。");
  const groups = plan
    .map(({ group }) => group.id)
    .filter((id) => effective.has(id));
  if (!apply)
    return {
      ...checked.result,
      undoId: null,
      selected: groups,
      required,
      identity: {
        ...selection,
        baseRevision: now.revision,
        selected: plan.map(({ group }) => group.id),
      },
      dependencies: plan
        .filter(({ group }) => group.dependsOn.length)
        .map(({ group }) => ({
          groupId: group.id,
          requires: group.dependsOn,
        })),
      changes,
      baseRevision: now.revision,
      draftRevision,
    };
  const final = checked.actions;
  return runAgentCommand(
    db,
    "apply",
    toEnvelope(set.file, executionIdentity, final),
    (applied: CommandResult) => {
      if (!applied.undoId) reject("CHANGE_EMPTY", "所选命令没有改变任何内容。");
      finishGroups(
        db,
        new Set(plan.map(({ group }) => group.id)),
        "applied",
        selection.commandId,
        applied.revision,
      );
      writeChangeSet(db, {
        ...set,
        approval: true,
        loadedAt: new Date().toISOString(),
        file: {
          ...set.file,
          id: selection.commandId,
          groups: plan.map(({ group }) => group),
        },
        before: Object.fromEntries(
          plan.map(({ group }) => [group.id, set.before[group.id]]),
        ),
        state: "applied",
        execution: {
          identity: selection,
          groups,
          actions: final,
          undoId: applied.undoId,
          commandBaseRevision: now.revision,
          submittedDraftRevision,
          skipped: plan
            .map(({ group }) => group)
            .map(({ id }) => id)
            .filter((id) => !effective.has(id)),
          editedGroups: groups.filter((id) =>
            set.draft.edits.some((edit) => edit.groupId === id),
          ),
        },
      });
    },
  );
}

function compareEdits(a: ChangeEdit, b: ChangeEdit) {
  return (
    a.groupId.localeCompare(b.groupId) ||
    a.action - b.action ||
    a.key.localeCompare(b.key)
  );
}

export function syncChangeReview(
  db: DatabaseSync,
  input: unknown,
): ChangeReviewResponse {
  const parsed = changeReviewSchema.safeParse(input);
  if (!parsed.success) reject("INVALID_DRAFT", "审阅草稿或提交身份无效。");
  const { submit, edits, ...request } = parsed.data;
  const prior = findChangeSet(db, request.commandId);
  const set = prior?.approval ? prior : overlay(db);
  if (request.epoch !== head(db).epoch || request.epoch !== set.file.epoch)
    conflict("WORKSPACE_RESET", "工作区已恢复。");
  if (set.state !== "open") {
    const execution = set.execution;
    if (
      submit &&
      execution &&
      request.draftRevision === execution.submittedDraftRevision &&
      equal(
        [...edits].sort(compareEdits),
        [...set.draft.edits].sort(compareEdits),
      ) &&
      equal(
        { ...request, draftRevision: set.draft.revision },
        execution.identity,
      )
    ) {
      return {
        draft: set.draft,
        applied: reviewChanges(db, execution.identity, true),
        appliedGroups: execution.groups.length,
      };
    }
    conflict("CHANGE_CLOSED", "这次审批已处理。");
  }
  const draft = saveChangeDraft(db, {
    revision: request.draftRevision,
    edits,
    selected: request.selected,
  });
  if (!request.selected.length) return { draft };
  const identity = { ...request, draftRevision: draft.revision };
  try {
    if (submit) {
      const applied = reviewChanges(db, identity, true, request.draftRevision);
      return {
        draft,
        applied,
        appliedGroups: getChangeSet(db, identity.commandId).execution!.groups
          .length,
      };
    }
    const result = reviewChanges(db, identity, false);
    if ("changes" in result) return { draft, preview: result };
    throw new Error("Expected change preview");
  } catch (error) {
    if (!(error instanceof PlannerError)) throw error;
    return { draft, error: error.details };
  }
}

function validateRemoval(
  db: DatabaseSync,
  ids: string[],
  confirmedEdits: ChangeEdit[],
) {
  const set = overlay(db);
  const removed = new Set(ids);
  if (
    !equal(
      set.draft.edits.filter((e) => removed.has(e.groupId)).sort(compareEdits),
      [...confirmedEdits].sort(compareEdits),
    )
  )
    conflict("HUMAN_EDITS", "待撤回的内容含有人工编辑，请在网页中处理。");
  const owners = new Set(
    set.file.groups
      .filter((g) => removed.has(g.id))
      .flatMap((g) =>
        g.actions.flatMap((a) =>
          a.kind === "create" || a.kind === "recordCreate"
            ? [a.id]
            : a.kind === "copy"
              ? [a.newId]
              : [],
        ),
      ),
  );
  for (const g of set.file.groups.filter((g) => !removed.has(g.id))) {
    const dependentEdit = set.draft.edits.some(
      (e) =>
        e.groupId === g.id &&
        ((["parentId", "beforeId", "itemId"].includes(e.key) &&
          typeof e.value === "string" &&
          owners.has(e.value)) ||
          (Array.isArray(e.value) &&
            e.value.some((link) => owners.has(link.itemId)))),
    );
    if (
      dependentEdit ||
      g.dependsOn.some((id) => removed.has(id)) ||
      g.actions.some((a) => actionTargets(a).some((id) => owners.has(id)))
    )
      conflict(
        "CHANGE_DEPENDENCY",
        "请先处理引用这些内容的「" + g.title + "」。",
      );
  }
}
export function discardChanges(
  db: DatabaseSync,
  ids: string[],
  revision: number,
  confirmedEdits: ChangeEdit[] = [],
) {
  const set = overlay(db);
  checkRevision(set.draft.revision, revision);
  if (
    !ids.length ||
    ids.some((id) => !set.file.groups.some((g) => g.id === id))
  )
    reject("CHANGE_SELECTION", "请选择待审变更。");
  validateRemoval(db, ids, confirmedEdits);
  transaction(db, () => finishGroups(db, new Set(ids), "discarded"));
  return { discarded: ids };
}
function difference(db: DatabaseSync, log: MutationLog): ChangeDifference[] {
  const itemName = (
    id: string | null | undefined,
    side: "before" | "after",
  ) => {
    if (!id) return "根层";
    const names: string[] = [];
    while (id) {
      const item: Item | null =
        log.items.find(([key]) => key === id)?.[1][side] ?? getItem(db, id);
      if (!item) return names.length ? names.join(" / ") : id;
      names.unshift(item.title);
      id = item.parentId;
    }
    return names.join(" / ");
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
      before && itemName(before.parentId, "before"),
      after && itemName(after.parentId, "after"),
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
    add("首页提醒", before?.remindOnHome, after?.remindOnHome);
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
    const links = (record: PlannerRecord | null, side: "before" | "after") =>
      record?.links
        .map(
          (link) =>
            itemName(link.itemId, side) +
            (link.role === "source" ? "（派生）" : ""),
        )
        .join("、");
    add("关联", links(before, "before"), links(after, "after"));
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
