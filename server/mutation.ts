import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  active,
  byAttention,
  bySibling,
  type Attention,
  type Item,
  type Patch,
  type Series,
  type WorkspaceSettings,
} from "../shared/model.ts";
import {
  activeSql,
  childCounts,
  getItem,
  getSeries,
  items,
  putSettings,
  settings,
} from "./db.ts";
import { conflict, reject } from "./errors.ts";
import {
  getRecord,
  inboxRecordCount,
  linkedRecords,
  writeRecord,
} from "./records.ts";
import type { PlannerRecord } from "../shared/records.ts";

interface Delta<T> {
  before: T | null;
  after: T | null;
}
export interface MutationLog {
  items: [string, Delta<Item>][];
  series: [string, Delta<Series>][];
  settings?: { before: WorkspaceSettings; after: WorkspaceSettings };
  records?: [string, Delta<PlannerRecord>][];
}

export class Mutation {
  readonly db: DatabaseSync;
  readonly revision: number;
  readonly time: string;
  readonly itemChanges = new Map<string, Delta<Item>>();
  readonly seriesChanges = new Map<string, Delta<Series>>();
  readonly recordChanges = new Map<string, Delta<PlannerRecord>>();
  changesMade = 0;
  settingsChange?: { before: WorkspaceSettings; after: WorkspaceSettings };

  readonly newId: () => string;

  constructor(
    db: DatabaseSync,
    revision: number,
    time: string,
    newId: () => string = randomUUID,
  ) {
    this.db = db;
    this.revision = revision;
    this.time = time;
    this.newId = newId;
  }

  item(id: string) {
    const item = getItem(this.db, id);
    if (!item) reject("NOT_FOUND", "找不到该事项。");
    return item;
  }

  activeItem(id: string) {
    const item = this.item(id);
    if (!active(item)) reject("INACTIVE", "此事项已结束或移入回收站。");
    return item;
  }

  parent(id: string | null) {
    return id ? this.activeItem(id) : null;
  }

  put(item: Item, touch = true, preserveRevision = false) {
    const before = getItem(this.db, item.id);
    const after = {
      ...item,
      updatedAt: touch ? this.time : item.updatedAt,
      revision: preserveRevision ? item.revision : this.revision,
    };
    this.db
      .prepare(
        "INSERT INTO items(id, body) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body",
      )
      .run(item.id, JSON.stringify(after));
    this.record(this.itemChanges, item.id, { before, after });
    return after;
  }

  remove(id: string) {
    const before = getItem(this.db, id);
    for (const record of linkedRecords(this.db, id))
      this.putRecord(record.id, {
        ...record,
        links: record.links.filter(({ itemId }) => itemId !== id),
      });
    this.db.prepare("DELETE FROM items WHERE id = ?").run(id);
    this.record(this.itemChanges, id, { before, after: null });
  }

  putRecord(id: string, record: PlannerRecord | null, touch = true) {
    const before = getRecord(this.db, id);
    const after = record && {
      ...record,
      links: [...record.links].sort((a, b) => a.itemId.localeCompare(b.itemId)),
      updatedAt: touch ? this.time : record.updatedAt,
      revision: touch ? this.revision : record.revision,
    };
    if (after) writeRecord(this.db, after);
    else this.db.prepare("DELETE FROM records WHERE id = ?").run(id);
    this.record(this.recordChanges, id, { before, after });
  }

  putSeries(id: string, after: Series | null) {
    const before = getSeries(this.db, id);
    if (after) {
      this.db
        .prepare(
          "INSERT INTO recurrence_series(id, body) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body",
        )
        .run(id, JSON.stringify(after));
    } else {
      this.db.prepare("DELETE FROM recurrence_series WHERE id = ?").run(id);
    }
    this.record(this.seriesChanges, id, { before, after });
  }

  setPreferences(after: WorkspaceSettings) {
    const before = settings(this.db);
    putSettings(this.db, after);
    this.settingsChange = {
      before: this.settingsChange?.before ?? before,
      after,
    };
  }

  children(id: string | null, includeDeleted = false) {
    return items(
      this.db,
      includeDeleted
        ? "parent_id IS ?"
        : "parent_id IS ? AND deleted_at IS NULL",
      id,
    ).sort(bySibling);
  }

  ancestors(item: Item) {
    const result: Item[] = [];
    const visited = new Set([item.id]);
    let parentId = item.parentId;
    while (parentId) {
      if (visited.has(parentId))
        reject("CYCLE", "无法将事项移到自己或它的子事项下。");
      const parent = this.item(parentId);
      result.push(parent);
      visited.add(parentId);
      parentId = parent.parentId;
    }
    return result;
  }

  descendants(id: string) {
    const rows = this.db
      .prepare(
        `
      WITH RECURSIVE branch(id) AS (
        SELECT id FROM items WHERE parent_id = ? AND deleted_at IS NULL
        UNION ALL SELECT items.id FROM items JOIN branch ON items.parent_id = branch.id WHERE deleted_at IS NULL
      )
      SELECT body FROM items JOIN branch USING(id)
    `,
      )
      .all(id);
    return rows.map((row) => JSON.parse(String(row.body)) as Item);
  }

  markProgress(item: Item) {
    for (const parent of this.ancestors(item)) {
      if (parent.updatedAt !== this.time) this.put(parent);
    }
  }

  rank(
    axis: "siblingRank" | "attentionRank",
    group: string | null,
    id?: string,
    beforeId?: string | null,
  ) {
    if (!beforeId) {
      const query =
        axis === "siblingRank"
          ? "SELECT max(sibling_rank) AS rank FROM items WHERE parent_id IS ? AND deleted_at IS NULL"
          : "SELECT max(attention_rank) AS rank FROM items WHERE attention = ? AND " +
            activeSql;
      return Number(this.db.prepare(query).get(group)!.rank ?? 0) + 2048;
    }
    const groupItems =
      axis === "siblingRank"
        ? this.children(group)
        : items(this.db, "attention = ? AND " + activeSql, group).sort(
            byAttention,
          );
    const list = groupItems.filter((item) => item.id !== id);
    const index = beforeId
      ? list.findIndex((item) => item.id === beforeId)
      : list.length;
    if (index < 0) conflict("ORDER_CHANGED", "目标位置已变动，请重试。");
    const previous = list[index - 1]?.[axis] ?? 0;
    const following = list[index]?.[axis] ?? previous + 2048;
    if (following - previous > 1) return Math.floor((previous + following) / 2);
    list.forEach((item, position) =>
      this.put({ ...item, [axis]: (position + 1) * 2048 }, false),
    );
    return index * 2048 + 1024;
  }

  setMember(
    item: Item,
    parentId: string | null,
    attention: Attention,
    order?: "tree" | "attention",
    beforeId?: string | null,
  ) {
    const parent = this.parent(parentId);
    if (parent?.recurrence)
      reject("PARENT_REPEATS", "请先停止上级事项的重复，然后添加子事项。");
    if (
      parent?.id === item.id ||
      (parent &&
        this.ancestors(parent).some((ancestor) => ancestor.id === item.id))
    ) {
      reject("CYCLE", "无法将事项移到自己或它的子事项下。");
    }
    const treeChanged = item.parentId !== parentId || order === "tree";
    const attentionChanged =
      item.attention !== attention || order === "attention";
    return this.put({
      ...item,
      parentId,
      attention,
      siblingRank: treeChanged
        ? this.rank(
            "siblingRank",
            parentId,
            item.id,
            order === "tree" ? beforeId : null,
          )
        : item.siblingRank,
      attentionRank: attentionChanged
        ? this.rank(
            "attentionRank",
            attention,
            item.id,
            order === "attention" ? beforeId : null,
          )
        : item.attentionRank,
    });
  }

  assertInvariants() {
    for (const { after: item } of this.itemChanges.values()) {
      if (!item || item.deletedAt) continue;
      const ancestors = this.ancestors(item);
      if (
        ancestors.some(
          (parent) => parent.deletedAt || (active(item) && !active(parent)),
        )
      ) {
        conflict("PARENT_CHANGED", "上级事项已变动，请检查归属。");
      }
      const children = this.children(item.id);
      if (
        (!active(item) && children.some(active)) ||
        (item.recurrence && active(item) && children.length)
      ) {
        conflict("BRANCH_CHANGED", "分支已变动，请先查看子事项。");
      }
    }
  }

  merge(delta: Mutation) {
    for (const [id, change] of delta.itemChanges)
      this.record(this.itemChanges, id, change);
    for (const [id, change] of delta.seriesChanges)
      this.record(this.seriesChanges, id, change);
    for (const [id, change] of delta.recordChanges)
      this.record(this.recordChanges, id, change);
  }

  log(): MutationLog {
    return {
      items: [...this.itemChanges],
      series: [...this.seriesChanges],
      settings: this.settingsChange,
      ...(this.recordChanges.size ? { records: [...this.recordChanges] } : {}),
    };
  }

  patch(): Patch {
    const changed: Item[] = [];
    const removed: string[] = [];
    const parents = new Set<string>();
    for (const [id, delta] of this.itemChanges) {
      if (delta.after) changed.push(delta.after);
      else removed.push(id);
      for (const parentId of [delta.before?.parentId, delta.after?.parentId])
        if (parentId) parents.add(parentId);
    }
    return {
      items: changed,
      removed,
      ...(parents.size
        ? { childCounts: childCounts(this.db, [...parents]) }
        : {}),
      ...(this.settingsChange ? { settings: this.settingsChange.after } : {}),
      ...(this.recordChanges.size
        ? {
            records: [...this.recordChanges.values()].flatMap(({ after }) =>
              after ? [after] : [],
            ),
            removedRecords: [...this.recordChanges].flatMap(
              ([id, { after }]) => (after ? [] : [id]),
            ),
            inboxRecords: inboxRecordCount(this.db),
          }
        : {}),
    };
  }

  private record<T>(map: Map<string, Delta<T>>, id: string, delta: Delta<T>) {
    this.changesMade++;
    const saved = map.get(id);
    map.set(id, {
      before: saved ? saved.before : delta.before,
      after: delta.after,
    });
  }
}
