import { localDay } from "../shared/dates.ts";
import { branchIds } from "./queries.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  editableKeys,
  type ChangeEdit,
  type EditValue,
} from "../shared/change-sets.ts";
import { editableFields, recordHeading } from "../shared/model.ts";
import {
  actionTargets,
  checkRevision,
  contentId,
  creatorId,
  openBatches,
  overlay,
  overlayRevision,
  pendingGroups,
  writeChangeSet,
} from "./change-overlay.ts";
import {
  changeGroupOrder,
  changeView,
  compile,
  discardChanges,
  inspectChangeFile,
} from "./change-sets.ts";
import { getItem, head, settings } from "./db.ts";
import { PlannerError, conflict, reject } from "./errors.ts";
import { recordEditable } from "../shared/records.ts";
import { getRecord } from "./records.ts";
export interface ProposalSelector {
  group?: string;
  action?: number;
}
function locateProposal(
  db: DatabaseSync,
  id: string,
  selector: ProposalSelector,
  revision: number,
) {
  checkRevision(overlayRevision(db), revision);
  const batches = openBatches(db);
  const matches = batches.flatMap((batch) =>
    pendingGroups(batch).flatMap((group) =>
      group.actions.flatMap((action, index) =>
        contentId(action) === id &&
        (!selector.group || group.id === selector.group) &&
        (selector.action === undefined || selector.action === index)
          ? [{ batch, group, index, action }]
          : [],
      ),
    ),
  );
  if (matches.length !== 1)
    reject(
      "CHANGE_SELECTION",
      matches.length
        ? "该内容有多个待审操作，请指定 group 和 action。"
        : "找不到待审操作。",
    );
  return { ...matches[0], batches };
}
function saveProposal(
  db: DatabaseSync,
  {
    batches,
    batch,
    group,
  }: Pick<ReturnType<typeof locateProposal>, "batches" | "batch" | "group">,
) {
  const all = overlay(db, batches);
  const targets = new Set([
    ...group.actions.flatMap(actionTargets),
    ...batch.file.refs.map((ref) => ref.id),
    ...(group.refs ?? []).map((ref) => ref.id),
  ]);
  const inferred = all.file.groups
    .filter(
      (other) =>
        other.id !== group.id &&
        other.actions.some((a) => {
          const created = creatorId(a);
          return created !== undefined && targets.has(created);
        }),
    )
    .map((g) => g.id);
  group.dependsOn = [
    ...new Set([
      ...(group.explicitDependencies ?? group.dependsOn),
      ...group.dependsOn.filter((dep) => batch.resolvedBy?.[dep]),
      ...inferred,
    ]),
  ];
  const updated = overlay(db, batches);
  const order = changeGroupOrder(updated.file);
  const current = updated.file.groups.find((g) => g.id === group.id)!;
  const before = inspectChangeFile(
    db,
    { ...updated.file, groups: [current] },
    order,
    updated.draft.edits,
  );
  batch.before[group.id].push(
    ...before[group.id].filter(
      (entry) =>
        !batch.before[group.id].some(
          (prior) => prior.id === entry.id && prior.type === entry.type,
        ),
    ),
  );
  batch.draft.revision++;
  writeChangeSet(db, batch);
}

export function withdrawProposal(
  db: DatabaseSync,
  id: string,
  selector: ProposalSelector,
  revision: number,
) {
  const { batch, group, index, action, batches } = locateProposal(
    db,
    id,
    selector,
    revision,
  );
  if (group.actions.length === 1)
    return discardChanges(db, [group.id], revision);
  if (
    batch.draft.edits.some((e) => e.groupId === group.id && e.action === index)
  )
    conflict("HUMAN_EDITS", "该操作已有人工编辑。");
  const target = creatorId(action);
  const dependents = overlay(db, batches).file.groups.filter(
    (g) =>
      (g.explicitDependencies ?? g.dependsOn).includes(group.id) ||
      (target &&
        ((g.refs ?? []).some((ref) => ref.id === target) ||
          (g.actions.some((a) => actionTargets(a).includes(target)) &&
            g.id !== group.id))),
  );
  if (
    dependents.length ||
    (target &&
      (group.actions.some(
        (a, i) => i !== index && actionTargets(a).includes(target),
      ) ||
        batches.some((b) =>
          b.draft.edits.some(
            (e) =>
              (["parentId", "beforeId", "itemId"].includes(e.key) &&
                e.value === target) ||
              (Array.isArray(e.value) &&
                e.value.some((link) => link.itemId === target)),
          ),
        )))
  )
    conflict("CHANGE_DEPENDENCY", "请先处理依赖该操作的变更。");
  group.actions.splice(index, 1);
  for (const e of batch.draft.edits)
    if (e.groupId === group.id && e.action > index) e.action--;
  saveProposal(db, { batches, batch, group });
  return { withdrawn: id };
}
export function editProposal(
  db: DatabaseSync,
  id: string,
  selector: ProposalSelector,
  fields: Partial<Record<ChangeEdit["key"], EditValue>>,
  revision: number,
) {
  const { batches, batch, group, index, action } = locateProposal(
    db,
    id,
    selector,
    revision,
  );
  const groupId = group.id;
  const edits: ChangeEdit[] = [];
  for (const [name, value] of Object.entries(fields)) {
    const key = name as ChangeEdit["key"];
    if (!editableKeys(action).includes(key)) {
      const update =
        action.kind === "update" && editableFields.some((k) => k === key);
      const record =
        action.kind === "recordUpdate" && recordEditable.some((k) => k === key);
      if (!(update || record) || !("base" in action))
        reject("INVALID_CHANGE_VALUE", "该字段不可编辑。");
      const current = update ? getItem(db, id) : getRecord(db, id);
      if (!current)
        reject(
          "CHANGE_SELECTION",
          "请在该对象的新增建议中调整此字段，或追加修改建议。",
        );
      Object.assign(action.base, { [key]: Reflect.get(current, key) ?? null });
    }
    if (
      batch.draft.edits.some(
        (e) => e.groupId === groupId && e.action === index && e.key === key,
      )
    )
      conflict("HUMAN_EDITS", "该字段已有人工编辑。");
    edits.push({ groupId, action: index, key, value });
  }
  const edited = compile(db, group, edits).find((op) => op.index === index);
  if (!edited) reject("CHANGE_EMPTY", "修改后的操作为空。");
  group.actions[index] = edited.action;
  saveProposal(db, { batches, batch, group });
  return changeView(db, batch);
}

export function pendingContent(
  db: DatabaseSync,
  type: string,
  q = "",
  id?: string,
  filters: { itemId?: string; from?: string; to?: string } = {},
) {
  const batches = openBatches(db);
  const set = overlay(db, batches);
  const batchByGroup = new Map(
    batches.flatMap((batch) =>
      pendingGroups(batch).map((g) => [g.id, batch] as const),
    ),
  );
  const timezone = settings(db).timezone ?? "UTC";
  const query = q.trim().toLocaleLowerCase().normalize("NFC");
  const all = set.file.groups.flatMap((group) => {
    let operations: ReturnType<typeof compile> = [];
    let error: string | undefined;
    try {
      operations = compile(db, group, set.draft.edits);
    } catch (caught) {
      if (!(caught instanceof PlannerError)) throw caught;
      error = caught.message;
    }
    return group.actions.map((action, index) => {
      const target = contentId(action);
      const kind = action.kind.startsWith("record") ? "record" : "item";

      const confirmed =
        kind === "item" ? getItem(db, target) : getRecord(db, target);
      const edits = set.draft.edits.filter(
        (e) => e.groupId === group.id && e.action === index,
      );
      const effective =
        operations.find((op) => op.index === index)?.action ?? null;
      const title =
        effective?.kind === "create"
          ? effective.title
          : effective?.kind === "recordCreate"
            ? recordHeading(effective.body)
            : confirmed
              ? "body" in confirmed
                ? recordHeading(confirmed.body)
                : confirmed.title
              : group.title;
      return {
        type: kind,
        id: target,
        batchId: batchByGroup.get(group.id)!.file.id,
        loadedAt: batchByGroup.get(group.id)!.loadedAt,
        groupTitle: group.title,
        groupId: group.id,
        actionIndex: index,
        title,
        confirmed,
        proposed: action,
        edits,
        effective,
        error,
      };
    });
  });
  const branch = filters.itemId && branchIds(db, filters.itemId);
  if (branch) {
    const children = new Map<string, string[]>();
    for (const row of all) {
      const action = row.effective ?? row.proposed;
      if ("parentId" in action && action.parentId) {
        const siblings = children.get(action.parentId) ?? [];
        siblings.push(row.id);
        children.set(action.parentId, siblings);
      }
    }
    for (const parent of branch)
      for (const child of children.get(parent) ?? []) branch.add(child);
  }
  const rows = all.filter((row) => {
    if ((id && row.id !== id) || (type !== "all" && type !== row.type))
      return false;
    if (filters.from || filters.to) {
      const day = localDay(new Date(row.loadedAt), timezone);
      if (
        (filters.from && day < filters.from) ||
        (filters.to && day > filters.to)
      )
        return false;
    }
    if (
      branch &&
      !branch.has(row.id) &&
      !actionTargets(row.effective ?? row.proposed).some((id) =>
        branch.has(id),
      ) &&
      !(
        row.confirmed &&
        "links" in row.confirmed &&
        row.confirmed.links.some((l) => branch.has(l.itemId))
      )
    )
      return false;
    return (
      !query ||
      [
        row.title,
        row.groupTitle,
        JSON.stringify(row.proposed),
        JSON.stringify(row.effective),
        row.confirmed &&
          ("body" in row.confirmed ? row.confirmed.body : row.confirmed.notes),
      ]
        .join(" ")
        .toLocaleLowerCase()
        .normalize("NFC")
        .includes(query)
    );
  });
  return {
    ...head(db),
    reviewRevision: set.draft.revision,
    scope: "pending",
    rows,
  };
}
