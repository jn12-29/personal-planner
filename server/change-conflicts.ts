import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import type { AgentAction, ChangeSet } from "../shared/change-sets.ts";
import type { Item } from "../shared/model.ts";
import type { PlannerRecord } from "../shared/records.ts";
import { semantic } from "./commands.ts";
import { getItem } from "./db.ts";
import { conflict } from "./errors.ts";
import { branchIds } from "./queries.ts";
import { getRecord, recordSemantic } from "./records.ts";

type Before = ChangeSet["before"][string][number];

interface Scope {
  entry: Before;
  revision: number;
  keys: string[];
  branchMember?: boolean;
}

const placement = [
  "parentId",
  "lifecycle",
  "deletedAt",
  "recurrence",
  "seriesId",
];
const recurrenceDates = ["plannedDate", "dueDate", "followupDate"];

function structure(db: DatabaseSync, action: AgentAction): Scope[] {
  const scopes: Scope[] = [];
  const addItem = (item: Item, keys: string[], branchMember?: boolean) =>
    scopes.push({
      entry: { type: "item", id: item.id, value: semantic(item) },
      revision: item.revision,
      keys,
      branchMember,
    });
  const trail = (id: string | null | undefined) => {
    while (id) {
      const ancestor = getItem(db, id);
      if (!ancestor) return;
      addItem(ancestor, placement);
      id = ancestor.parentId;
    }
  };
  if (action.kind.startsWith("record")) {
    const record = getRecord(db, action.id);
    if (
      record &&
      action.kind !== "recordCreate" &&
      action.kind !== "recordUpdate"
    ) {
      scopes.push({
        entry: { type: "record", id: record.id, value: recordSemantic(record) },
        revision: record.revision,
        keys:
          action.kind === "recordLink" ? ["deletedAt", "links"] : ["deletedAt"],
      });
    }
    const links =
      action.kind === "recordCreate"
        ? action.links
        : action.kind === "recordLink" && action.role
          ? [action]
          : [];
    for (const { itemId } of links) {
      const target = getItem(db, itemId);
      if (target) addItem(target, ["deletedAt"]);
    }
    return scopes;
  }
  if ("parentId" in action) trail(action.parentId);
  if (action.kind === "create") return scopes;
  const item = getItem(db, action.id);
  if (!item) return scopes;
  if (action.kind === "update") {
    const keys = [
      ...("plannedDate" in action.fields ? ["seriesId", "recurrence"] : []),
      ...("followupDate" in action.fields ? ["lifecycle"] : []),
    ];
    if (keys.length) addItem(item, keys);
    return scopes;
  }
  const rank =
    action.kind === "move" && ("order" in action || "beforeId" in action)
      ? ["siblingRank", "attentionRank"]
      : [];
  const keys =
    action.kind === "copy"
      ? Object.keys(semantic(item)!)
      : [
          ...placement,
          ...rank,
          ...(action.kind === "move" ? ["attention"] : []),
          ...(item.recurrence || action.kind === "repeat"
            ? recurrenceDates
            : []),
          "deleteBatchId",
          "lostParent",
        ];
  addItem(item, keys);
  if (action.kind === "move" && action.beforeId) {
    const anchor = getItem(db, action.beforeId);
    if (anchor) addItem(anchor, [...placement, "attention", ...rank]);
  }
  if (["move", "restore", "complete", "copy"].includes(action.kind))
    trail(item.parentId);
  if (
    action.kind === "cancel" ||
    action.kind === "trash" ||
    (action.kind === "copy" && action.subtree)
  ) {
    for (const id of branchIds(db, item.id)) {
      if (id === item.id) continue;
      const child = getItem(db, id)!;
      if (child.deletedAt || (action.kind === "cancel" && child.endedAt))
        continue;
      addItem(
        child,
        action.kind === "copy"
          ? Object.keys(semantic(child)!)
          : [...placement, ...(child.recurrence ? recurrenceDates : [])],
        true,
      );
    }
  }
  return scopes;
}

export function captureStructure(
  db: DatabaseSync,
  actions: AgentAction[],
): Before[] {
  return actions.flatMap((action) =>
    structure(db, action).map(({ entry }) => entry),
  );
}

export function checkStructure(
  db: DatabaseSync,
  action: AgentAction,
  before: Before[],
  observedRevision: number,
  loadedRevision: number,
  groupId: string,
) {
  const originals = new Map(
    before.map((entry) => [entry.type + entry.id, entry.value]),
  );
  const required = structure(db, action);
  if (
    action.kind === "cancel" ||
    action.kind === "trash" ||
    (action.kind === "copy" && action.subtree)
  ) {
    const branch = new Set(
      required.filter((part) => part.branchMember).map(({ entry }) => entry.id),
    );
    for (const { type, id, value } of before) {
      if (type !== "item" || id === action.id || branch.has(id)) continue;
      const item = value as Item;
      if (item.deletedAt || (action.kind === "cancel" && item.endedAt))
        continue;
      let parent = item.parentId;
      while (parent && parent !== action.id)
        parent =
          (originals.get("item" + parent) as Item | undefined)?.parentId ??
          null;
      if (parent === action.id)
        conflict(
          "CHANGE_STALE",
          "此分支的事项范围已变动，请重新核对或忽略这组操作。",
          { groupId },
        );
    }
  }
  for (const { entry, revision, keys, branchMember } of required) {
    const prior = originals.get(entry.type + entry.id);
    const value = entry.value as Record<string, unknown>;
    if (
      !prior &&
      revision <= (branchMember ? loadedRevision : observedRevision)
    )
      continue;
    if (prior) {
      const old = prior as Record<string, unknown>;
      const unchanged = keys.every((key) => {
        if (key === "links" && action.kind === "recordLink") {
          const role = (source: unknown) =>
            (source as PlannerRecord["links"] | undefined)?.find(
              ({ itemId }) => itemId === action.itemId,
            )?.role ?? null;
          return (
            role(old[key]) === role(value[key]) ||
            role(value[key]) === action.role
          );
        }
        return equal(old[key], value[key]);
      });
      if (unchanged) continue;
    }
    conflict(
      "CHANGE_STALE",
      "事项结构、状态或关联已变动，请重新核对或忽略这组操作。",
      { groupId },
    );
  }
}
