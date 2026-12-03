import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { addDays, localDay, todayIn } from "../shared/dates.ts";
import {
  active,
  type Bootstrap,
  type Changes,
  type CommandResult,
  type HistoryScope,
  type Item,
  type ResultRow,
  type SearchScope,
} from "../shared/model.ts";
import {
  activeSql,
  childCounts,
  getItem,
  head,
  items,
  settings,
  unpack,
} from "./db.ts";
import { inboxRecordCount, recordPage } from "./records.ts";
import { reject, type PlannerError } from "./errors.ts";

export const pageSize = 50;

export function branchIds(db: DatabaseSync, id: string) {
  return new Set(
    db
      .prepare(
        `WITH RECURSIVE branch(id) AS (
    SELECT ? UNION ALL SELECT i.id FROM branch b CROSS JOIN items i ON i.parent_id = b.id
  ) SELECT id FROM branch`,
      )
      .all(id)
      .map((row) => String(row.id)),
  );
}

export function bootstrap(
  db: DatabaseSync,
  mode: Bootstrap["mode"],
  version: string,
  scope: "all" | "plan" = "all",
): Bootstrap {
  const selected =
    scope === "all"
      ? items(db, activeSql)
      : db
          .prepare(
            `
      WITH RECURSIVE visible(id, parent_id) AS (
        SELECT id, parent_id FROM items
        WHERE ${activeSql} AND (
          (lifecycle = 'open' AND attention != 'none')
          OR planned_date IS NOT NULL
          OR due_date IS NOT NULL
          OR (lifecycle = 'waiting' AND followup_date IS NOT NULL)
        )
        UNION
        SELECT parent.id, parent.parent_id FROM visible
        CROSS JOIN items parent ON parent.id = visible.parent_id
        WHERE parent.deleted_at IS NULL AND parent.lifecycle IN ('open','waiting')
      )
      SELECT items.body FROM visible CROSS JOIN items ON items.id = visible.id
    `,
          )
          .all()
          .map((row) => unpack<Item>(row)!);
  return {
    ...head(db),
    mode,
    version,
    settings: settings(db),
    inboxRecords: inboxRecordCount(db),
    items: selected,
    childCounts: childCounts(
      db,
      scope === "plan" ? selected.map(({ id }) => id) : undefined,
    ),
  };
}

export function changes(
  db: DatabaseSync,
  epoch: string,
  since: number,
): Changes {
  const now = head(db);
  if (epoch !== now.epoch || since > now.revision || now.revision - since > 256)
    return { ...now, reset: true };
  const rows = db
    .prepare(
      "SELECT result FROM operations WHERE revision > ? ORDER BY revision",
    )
    .all(since);
  if (rows.length !== now.revision - since || rows.some((row) => !row.result))
    return { ...now, reset: true };
  const updated = new Map<string, Item | null>();
  const counts = {};
  let preferences;
  let inboxRecords: number | undefined;
  for (const row of rows) {
    const { patch } = JSON.parse(String(row.result)) as CommandResult;
    for (const item of patch.items) updated.set(item.id, item);
    for (const id of patch.removed) updated.set(id, null);
    preferences = patch.settings ?? preferences;
    inboxRecords = patch.inboxRecords ?? inboxRecords;
    Object.assign(counts, patch.childCounts);
  }
  return {
    ...now,
    settings: preferences,
    inboxRecords,
    childCounts: counts,
    items: [...updated.values()].filter((item): item is Item => !!item),
    removed: [...updated].filter(([, item]) => !item).map(([id]) => id),
  };
}

export function paths(db: DatabaseSync) {
  const links = new Map(
    db
      .prepare("SELECT id, title, parent_id FROM items")
      .all()
      .map((row) => [
        String(row.id),
        {
          title: String(row.title),
          parent: row.parent_id ? String(row.parent_id) : null,
        },
      ]),
  );
  const memo = new Map<string, string>();
  function trail(id: string | null): string {
    if (!id) return "";
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const entry = links.get(id);
    const prefix = entry ? trail(entry.parent) : "";
    const result = entry ? (prefix ? prefix + " / " : "") + entry.title : "";
    memo.set(id, result);
    return result;
  }
  return trail;
}

export function resolveNamedItem(
  db: DatabaseSync,
  reference: string,
  restore = false,
  path = paths(db),
) {
  const name = reference.normalize("NFC");
  db.function("planner_intent_name", { deterministic: true }, (value) =>
    String(value).normalize("NFC"),
  );
  const scope = restore
    ? "(deleted_at IS NOT NULL OR lifecycle IN ('done','cancelled'))"
    : "deleted_at IS NULL";
  const candidates = db
    .prepare(
      "SELECT id,title FROM items WHERE " +
        scope +
        " AND (planner_intent_name(title) = ? OR " +
        "substr(?, -length(planner_intent_name(title)) - 3) = ' / ' || planner_intent_name(title)) ORDER BY id",
    )
    .all(name, name)
    .map(({ id, title }) => ({
      id: String(id),
      title: String(title),
      path: path(String(id)),
    }))
    .filter(
      ({ title, path }) =>
        title.normalize("NFC") === name || path.normalize("NFC") === name,
    );
  if (candidates.length === 1) return candidates[0];
  rejectAmbiguousReference(reference, candidates);
}

export function rejectAmbiguousReference(
  reference: string,
  candidates: NonNullable<PlannerError["details"]["candidates"]>,
): never {
  if (!candidates.length)
    reject("TARGET_NOT_FOUND", "找不到与「" + reference + "」完全匹配的对象。");
  reject(
    "AMBIGUOUS_TARGET",
    "「" + reference + "」匹配多个对象，请指定完整路径或候选 ID。",
    {
      candidates: candidates.slice(0, 20),
      count: candidates.length,
    },
  );
}

function itemAncestors(db: DatabaseSync) {
  const read = db.prepare(`
    WITH RECURSIVE trail(id, parent_id, title, depth) AS (
      SELECT id, parent_id, title, 0 FROM items WHERE id = ?
      UNION ALL
      SELECT i.id, i.parent_id, i.title, trail.depth + 1
      FROM trail JOIN items i ON i.id = trail.parent_id
    )
    SELECT id, title FROM trail ORDER BY depth DESC
  `);
  return (parentId: string | null) =>
    parentId
      ? read
          .all(parentId)
          .map(({ id, title }) => ({ id: String(id), title: String(title) }))
      : [];
}

export const itemTrail = (db: DatabaseSync, parentId: string | null) =>
  itemAncestors(db)(parentId)
    .map(({ title }) => title)
    .join(" / ");

export function details(db: DatabaseSync, id: string) {
  const item = getItem(db, id);
  if (!item) return null;
  const ancestors = itemAncestors(db)(item.parentId);
  const path = ancestors.map(({ title }) => title).join(" / ");
  const children = items(
    db,
    "parent_id = ? AND deleted_at IS NULL ORDER BY sibling_rank, id",
    id,
  );
  const batchSize = item.deleteBatchId
    ? Number(
        db
          .prepare(
            "SELECT count(*) AS total FROM items WHERE delete_batch_id = ?",
          )
          .get(item.deleteBatchId)!.total,
      )
    : undefined;
  return { item, path, ancestors, children, batchSize };
}

export function search(
  db: DatabaseSync,
  q: string,
  scope: SearchScope,
  offset: number,
  filters: { itemId?: string; from?: string; to?: string } = {},
) {
  const path = paths(db);
  const query = q.toLowerCase().normalize("NFC");
  const rows: { row: ResultRow; weight: number }[] = [];
  const allowed = filters.itemId ? branchIds(db, filters.itemId) : null;
  const timezone = settings(db).timezone ?? "UTC";
  const clause =
    scope === "active"
      ? activeSql
      : scope === "trash"
        ? "deleted_at IS NOT NULL"
        : "deleted_at IS NULL AND lifecycle IN ('done','cancelled')";
  for (const item of items(db, clause)) {
    if (allowed && !allowed.has(item.id)) continue;
    if (filters.from || filters.to) {
      const date = localDay(
        new Date(item.deletedAt ?? item.endedAt ?? item.updatedAt),
        timezone,
      );
      if (
        (filters.from && date < filters.from) ||
        (filters.to && date > filters.to)
      )
        continue;
    }
    const parent = path(item.parentId);
    const title = item.title.toLowerCase().normalize("NFC");
    const weight = !query
      ? 0
      : title === query
        ? 5
        : title.startsWith(query)
          ? 4
          : title.includes(query)
            ? 3
            : parent.toLowerCase().normalize("NFC").includes(query)
              ? 2
              : item.notes.toLowerCase().normalize("NFC").includes(query)
                ? 1
                : -1;
    if (weight >= 0) rows.push({ row: { item, path: parent }, weight });
  }
  rows.sort(
    (left, right) =>
      right.weight - left.weight ||
      right.row.item.updatedAt.localeCompare(left.row.item.updatedAt) ||
      left.row.item.id.localeCompare(right.row.item.id),
  );
  return {
    rows: rows.slice(offset, offset + pageSize).map(({ row }) => row),
    total: rows.length,
  };
}

export function history(
  db: DatabaseSync,
  scope: HistoryScope,
  days: number,
  offset: number,
) {
  const timezone = settings(db).timezone ?? "UTC";
  const start = days ? addDays(todayIn(timezone), 1 - days) : null;
  const ancestors = itemAncestors(db);
  const path = (item: Item) =>
    ancestors(item.parentId)
      .map(({ title }) => title)
      .join(" / ");
  const timeColumn = scope === "trash" ? "deleted_at" : "ended_at";
  const bindings: SQLInputValue[] = [];
  let range = "";
  if (start) {
    db.function("planner_history_day", { deterministic: true }, (value) =>
      localDay(new Date(String(value)), timezone),
    );
    range = ` AND ${timeColumn} >= ? AND CASE WHEN ${timeColumn} >= ? THEN 1
      ELSE planner_history_day(${timeColumn}) >= ? END`;
    bindings.push(addDays(start, -1), addDays(start, 1), start);
  }
  if (scope === "trash") {
    const filter = "deleted_at IS NOT NULL" + range;
    const page = db
      .prepare(
        `
        WITH page AS (
          SELECT delete_batch_id, count(*) AS size, max(deleted_at) AS deletedAt,
                 min(id) AS firstId
          FROM items WHERE ${filter}
          GROUP BY delete_batch_id
          ORDER BY deletedAt DESC, firstId
          LIMIT ? OFFSET ?
        )
        SELECT root.body, page.size FROM page
        JOIN items root ON root.id = (
          SELECT member.id FROM items member
          LEFT JOIN items parent
            ON parent.id = member.parent_id AND parent.delete_batch_id = page.delete_batch_id
          WHERE member.delete_batch_id = page.delete_batch_id
          ORDER BY parent.id IS NOT NULL, member.deleted_at DESC, member.id
          LIMIT 1
        )
        ORDER BY page.deletedAt DESC, page.firstId
      `,
      )
      .all(...bindings, pageSize, offset);
    const count = db
      .prepare(
        "SELECT count(*) AS count FROM items WHERE deleted_at IS NOT NULL",
      )
      .get()!;
    const total = db
      .prepare(
        "SELECT count(DISTINCT delete_batch_id) AS total FROM items WHERE " +
          filter,
      )
      .get(...bindings)!;
    return {
      rows: page.map((row) => {
        const item = unpack<Item>(row)!;
        return { item, path: path(item), batchSize: Number(row.size) };
      }),
      count: Number(count.count),
      total: Number(total.total),
    };
  }
  const filter = "deleted_at IS NULL AND lifecycle = ?" + range;
  return {
    rows: items(
      db,
      filter + " ORDER BY ended_at DESC, id LIMIT ? OFFSET ?",
      scope,
      ...bindings,
      pageSize,
      offset,
    ).map((item) => ({ item, path: path(item) })),
    total: Number(
      db
        .prepare("SELECT count(*) AS total FROM items WHERE " + filter)
        .get(scope, ...bindings)!.total,
    ),
  };
}

export function review(
  db: DatabaseSync,
  days: number,
  filter: {
    from?: string;
    to?: string;
    itemId?: string;
    offset?: number;
    limit?: number;
    full?: boolean;
  } = {},
) {
  const timezone = settings(db).timezone ?? "UTC";
  const today = todayIn(timezone);
  const start = filter.from ?? addDays(filter.to ?? today, 1 - days);
  const end = filter.to ?? today;
  const staleBefore = addDays(today, -7);
  const path = paths(db);
  const rows: ResultRow[] = [];
  const stale: ResultRow[] = [];
  const pending: ResultRow[] = [];
  const allowed = filter.itemId ? branchIds(db, filter.itemId) : null;
  let inbox = 0;
  for (const item of items(
    db,
    "deleted_at IS NULL ORDER BY ended_at DESC, id",
  )) {
    if (allowed && !allowed.has(item.id)) continue;
    if (active(item)) {
      if (item.attention !== "inbox")
        pending.push({ item, path: path(item.parentId) });
      if (item.attention === "inbox" && item.lifecycle === "open") inbox++;
      if (
        (item.attention === "now" || item.attention === "next") &&
        localDay(new Date(item.updatedAt), timezone) < staleBefore
      ) {
        stale.push({ item, path: path(item.parentId) });
      }
    } else {
      const date = localDay(new Date(item.endedAt!), timezone);
      if (date >= start && date <= end)
        rows.push({ item, path: path(item.parentId) });
    }
  }
  const offset = filter.offset ?? 0;
  const limit = filter.limit ?? 50;
  const records = recordPage(db, {
    bodyLimit: filter.full ? undefined : 1200,
    from: start,
    to: end,
    itemId: filter.itemId,
    offset,
    limit: filter.full ? -1 : limit,
    dateField: "occurrence",
  });
  return {
    epoch: records.epoch,
    revision: records.revision,
    timezone,
    rows:
      filter.full || filter.limit === undefined
        ? rows
        : rows.slice(offset, offset + limit),
    total: rows.length,
    nextOffset:
      !filter.full && filter.limit !== undefined && offset + limit < rows.length
        ? offset + limit
        : records.nextOffset,
    stale:
      filter.full || filter.limit === undefined ? stale : stale.slice(0, limit),
    pending: filter.full ? pending : pending.slice(0, limit),
    inbox,
    from: start,
    to: end,
    records: filter.full
      ? {
          ...records,
          rows: records.rows.map((record) => ({
            ...record,
            links: record.links.map((link) => ({
              ...link,
              path: path(link.itemId),
            })),
          })),
        }
      : records,
  };
}
