import type { DatabaseSync } from "node:sqlite";
import type {
  AgentAction,
  ChangeDraft,
  ChangeGroup,
  ChangeSet,
} from "../shared/change-sets.ts";
import { head } from "./db.ts";
import { conflict, PlannerError } from "./errors.ts";

export function writeChangeSet(db: DatabaseSync, entry: ChangeSet) {
  db.prepare(
    "INSERT INTO change_sets(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
  ).run(entry.file.id, JSON.stringify(entry));
}
export function allChangeSets(db: DatabaseSync): ChangeSet[] {
  return db
    .prepare("SELECT data FROM change_sets ORDER BY rowid")
    .all()
    .map((row) => JSON.parse(String(row.data)));
}
export function openBatches(db: DatabaseSync): ChangeSet[] {
  return db
    .prepare("SELECT data FROM change_sets WHERE state='open' ORDER BY rowid")
    .all()
    .map((row) => JSON.parse(String(row.data)));
}
export function findChangeSet(db: DatabaseSync, id: string): ChangeSet | null {
  const row = db.prepare("SELECT data FROM change_sets WHERE id=?").get(id);
  return row ? JSON.parse(String(row.data)) : null;
}
export function getChangeSet(db: DatabaseSync, id: string): ChangeSet {
  const set = findChangeSet(db, id);
  if (!set) throw new PlannerError(404, "NOT_FOUND", "找不到指定批次。");
  return set;
}
export function pendingGroups(set: ChangeSet) {
  if (set.state !== "open") return [];
  const ids = set.remaining && new Set(set.remaining);
  return set.file.groups.filter((g) => !ids || ids.has(g.id));
}
export function contentId(action: AgentAction) {
  return action.kind === "copy" ? action.newId : action.id;
}
export function creatorId(action: AgentAction) {
  return ["create", "copy", "recordCreate"].includes(action.kind)
    ? contentId(action)
    : undefined;
}
export function actionTargets(action: AgentAction): string[] {
  return [
    ...(action.kind !== "create" && action.kind !== "recordCreate"
      ? [action.id]
      : []),
    ...("parentId" in action && action.parentId ? [action.parentId] : []),
    ...(action.kind === "move" && action.beforeId ? [action.beforeId] : []),
    ...(action.kind === "recordCreate"
      ? [
          ...action.links.map((link) => link.itemId),
          ...action.refs.map((ref) => ref.id),
        ]
      : []),
    ...(action.kind === "recordLink" ? [action.itemId] : []),
    ...(action.kind === "recordUpdate" && action.fields.links
      ? action.fields.links.map((link) => link.itemId)
      : []),
  ];
}

export function groupDraft(draft: ChangeDraft, groups: ChangeGroup[]) {
  const ids = new Set(groups.map((g) => g.id));
  return {
    selected: draft.selected.filter((id) => ids.has(id)),
    edits: draft.edits.filter((e) => ids.has(e.groupId)),
  };
}

export function overlayRevision(db: DatabaseSync) {
  return Number(
    db.prepare("SELECT review_revision FROM meta WHERE id=1").get()!
      .review_revision,
  );
}
export function overlay(
  db: DatabaseSync,
  batches = openBatches(db),
): ChangeSet {
  const now = head(db);
  const groups = batches.flatMap((batch) =>
    pendingGroups(batch).map((group) => ({
      ...group,
      dependsOn: group.dependsOn.filter((id) => !batch.resolvedBy?.[id]),
      batchReason: batch.file.reason,
      refs: [...batch.file.refs, ...(group.refs ?? [])],
    })),
  );
  const before = Object.assign({}, ...batches.map((b) => b.before));
  return {
    name: "",
    loadedAt: batches[0]?.loadedAt ?? "",
    state: "open",
    execution: null,
    before,
    file: {
      format: "personal-planner.changes",
      version: 1,
      id: now.epoch,
      epoch: now.epoch,
      baseRevision: batches.reduce(
        (n, b) => Math.min(n, b.file.baseRevision),
        now.revision,
      ),
      title: "待审阅变更",
      refs: [],
      reason: "",
      groups,
    },
    draft: {
      revision: overlayRevision(db),
      selected: batches.flatMap((b) => b.draft.selected),
      edits: batches.flatMap((b) => b.draft.edits),
    },
  };
}

export function checkEpoch(db: DatabaseSync, epoch: unknown) {
  if (epoch !== head(db).epoch)
    conflict("WORKSPACE_RESET", "工作区已恢复，请重新读取。");
}

export function checkRevision(actual: number, expected: number) {
  if (actual !== expected)
    conflict("DRAFT_CHANGED", "待审内容已更改，请重新读取。");
}

export function finishGroups(
  db: DatabaseSync,
  ids: Set<string>,
  state: "applied" | "discarded",
  commandId?: string,
  appliedRevision?: number,
) {
  const batches = openBatches(db);
  const created = new Set(
    batches
      .flatMap(pendingGroups)
      .filter((g) => ids.has(g.id))
      .flatMap((g) => g.actions.map(creatorId)),
  );
  for (const batch of batches) {
    const groups = pendingGroups(batch);
    const remaining = groups.filter((g) => !ids.has(g.id));
    const resolved =
      state === "applied" &&
      remaining.some((g) => g.dependsOn.some((id) => ids.has(id)));
    if (remaining.length === groups.length && !resolved) continue;
    if (appliedRevision !== undefined && remaining.length) {
      const refs = [
        ...batch.file.refs,
        ...remaining.flatMap((g) => [
          ...(g.refs ?? []),
          ...g.actions.flatMap((a) =>
            a.kind === "recordCreate" ? a.refs : [],
          ),
        ]),
      ];
      for (const ref of refs)
        if (ref.revision === 0 && created.has(ref.id))
          ref.revision = appliedRevision;
    }
    writeChangeSet(db, {
      ...batch,
      remaining: remaining.map((g) => g.id),
      state: remaining.length ? "open" : state,
      ...(resolved && {
        resolvedBy: {
          ...batch.resolvedBy,
          ...Object.fromEntries(
            remaining.flatMap((g) =>
              g.dependsOn
                .filter((id) => ids.has(id))
                .map((id) => [id, commandId!]),
            ),
          ),
        },
      }),
      draft: {
        revision: batch.draft.revision + 1,
        ...groupDraft(batch.draft, remaining),
      },
    });
  }
}
