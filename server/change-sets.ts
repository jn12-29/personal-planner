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
export function findChangeSet(db: DatabaseSync, id: string): ChangeSet | null {
  const row = db.prepare("SELECT data FROM change_sets WHERE id=?").get(id);
  return row ? JSON.parse(String(row.data)) : null;
}
export function getChangeSet(db: DatabaseSync, id: string): ChangeSet {
  const set = findChangeSet(db, id);
  if (!set) throw new PlannerError(404, "NOT_FOUND", "找不到这份变更文件。");
  return set;
}

function requireOpen(db: DatabaseSync, id: string) {
  const set = getChangeSet(db, id);
  if (set.state !== "open") conflict("CHANGE_CLOSED", "这份变更文件已处理。");
  return set;
}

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
  for (const { ref, groupId } of [
    ...file.refs.map((ref) => ({ ref, groupId: undefined })),
    ...groups.flatMap((group) =>
      (group.refs ?? []).map((ref) => ({ ref, groupId: group.id })),
    ),
  ]) {
    const source =
      ref.type === "item" ? getItem(db, ref.id) : getRecord(db, ref.id);
    if (!source || source.deletedAt || source.revision !== ref.revision)
      conflict("SOURCE_CHANGED", "引用的来源已变动，请重新读取后生成。", {
        groupId,
      });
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
      let action = original;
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
  const open = activeChangeSet(db);
  if (open && !replace)
    conflict("CHANGE_ALREADY_OPEN", "已有一份待审阅文件，可先处理或显式替换。");
  const order = changeGroupOrder(file);
  const before = inspectChangeFile(db, file, order);
  const excluded = riskyGroups(file, before);
  for (const group of order(file.groups.map(({ id }) => id))) {
    if (group.dependsOn.some((id) => excluded.has(id))) excluded.add(group.id);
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
    if (open) writeChangeSet(db, { ...open, state: "discarded" });
    writeChangeSet(db, set);
  });
  return set;
}

function inspectChangeFile(
  db: DatabaseSync,
  file: ChangeFile,
  order: (selected: string[]) => ChangeGroup[],
) {
  const now = head(db);
  checkSources(db, file, file.groups);
  const before: ChangeSet["before"] = {};
  for (const group of file.groups) {
    const resolved = order([group.id]);
    const originalActions = resolved.flatMap((value) => value.actions);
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

export function saveChangeDraft(db: DatabaseSync, id: string, input: unknown) {
  const parse = changeDraftSchema.safeParse(input);
  if (!parse.success) reject("INVALID_DRAFT", "审阅草稿格式无效。");
  const next = parse.data;
  const set = requireOpen(db, id);
  if (next.revision !== set.draft.revision)
    conflict("DRAFT_CHANGED", "另一台设备刚修改了审阅草稿，请重新读取。");
  if (set.file.epoch !== head(db).epoch)
    conflict("WORKSPACE_RESET", "工作区已恢复。");
  changeGroupOrder(set.file)(next.selected);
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

function compile(db: DatabaseSync, group: ChangeGroup, edits: ChangeEdit[]) {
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
  const order = changeGroupOrder(set.file);
  const groups = set.file.groups.map((group) => {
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
      final = compile(db, group, set.draft.edits).map(({ action }) => action);
    } catch (caught) {
      error = (caught as Error).message;
    }
    return {
      id: group.id,
      title: group.title,
      reason: group.reason,
      dependsOn: group.dependsOn,
      required: order([group.id]).map(({ id }) => id),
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
    stale: set.file.epoch !== now.epoch,
    url: "/?changes=" + set.file.id,
  };
}

function actionTargets(action: AgentAction): string[] {
  return [
    ...(action.kind !== "create" && !action.kind.startsWith("record")
      ? [action.id]
      : []),
    ...("parentId" in action && action.parentId ? [action.parentId] : []),
    ...(action.kind === "move" && action.beforeId ? [action.beforeId] : []),
    ...(action.kind === "recordCreate"
      ? action.links.map(({ itemId }) => itemId)
      : []),
    ...(action.kind === "recordLink" && action.role ? [action.itemId] : []),
  ];
}

function reviewPlan(db: DatabaseSync, set: ChangeSet, selected: string[]) {
  const resolved = changeGroupOrder(set.file)(selected);
  const compiled = new Map(
    resolved.map((group) => [group.id, compile(db, group, set.draft.edits)]),
  );
  const newItems = new Map<string, string>();
  for (const group of set.file.groups)
    for (const action of group.actions) {
      if (action.kind === "create") newItems.set(action.id, group.id);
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
  id: string,
  input: unknown,
  apply: boolean,
  submittedDraftRevision?: number,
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
    conflict("CHANGE_CLOSED", "这份变更文件已处理。");
  }
  if (draftRevision !== set.draft.revision)
    conflict("DRAFT_CHANGED", "审阅草稿已更改，请重新读取当前内容。");
  if (identity.baseRevision > now.revision)
    conflict("REVISION_CHANGED", "工作区修订已失效，请重新读取。", {
      revision: now.revision,
    });
  const plan = reviewPlan(db, set, selected);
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
    for (const { action, group } of actions)
      checkStructure(
        db,
        action,
        set.before[group.id],
        identity.baseRevision,
        set.file.baseRevision,
        group.id,
      );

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
      id,
      selected: groups,
      required: plan
        .map(({ group }) => group.id)
        .filter((group) => !selected.includes(group)),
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
      writeChangeSet(db, {
        ...set,
        state: "applied",
        execution: {
          identity: selection,
          groups,
          actions: final,
          undoId: applied.undoId,
          commandBaseRevision: now.revision,
          submittedDraftRevision,
          skipped: set.file.groups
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

export function syncChangeReview(
  db: DatabaseSync,
  id: string,
  input: unknown,
): ChangeReviewResponse {
  const parsed = changeReviewSchema.safeParse(input);
  if (!parsed.success) reject("INVALID_DRAFT", "审阅草稿或提交身份无效。");
  const { submit, edits, ...request } = parsed.data;
  const set = getChangeSet(db, id);
  if (request.epoch !== head(db).epoch || request.epoch !== set.file.epoch)
    conflict("WORKSPACE_RESET", "工作区已恢复。");
  if (set.state !== "open") {
    const execution = set.execution;
    if (
      submit &&
      execution &&
      request.draftRevision === execution.submittedDraftRevision &&
      equal(edits, set.draft.edits) &&
      equal(
        { ...request, draftRevision: set.draft.revision },
        execution.identity,
      )
    ) {
      return {
        draft: set.draft,
        applied: reviewChanges(db, id, execution.identity, true),
        appliedGroups: execution.groups.length,
      };
    }
    conflict("CHANGE_CLOSED", "这份变更文件已处理。");
  }
  const draft = saveChangeDraft(db, id, {
    revision: request.draftRevision,
    edits,
    selected: request.selected,
  });
  if (!request.selected.length) return { draft };
  const identity = { ...request, draftRevision: draft.revision };
  try {
    if (submit) {
      const applied = reviewChanges(
        db,
        id,
        identity,
        true,
        request.draftRevision,
      );
      return {
        draft,
        applied,
        appliedGroups: getChangeSet(db, id).execution!.groups.length,
      };
    }
    const result = reviewChanges(db, id, identity, false);
    if ("changes" in result) return { draft, preview: result };
    throw new Error("Expected change preview");
  } catch (error) {
    if (!(error instanceof PlannerError)) throw error;
    return { draft, error: error.details };
  }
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
