import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { localDay } from "../shared/dates.ts";
import {
  recordEditable,
  sameRecordLinks,
  type PlannerRecord,
  type RecordCommand,
  type RecordScope,
} from "../shared/records.ts";
import { getItem, head, settings, type SqlRow } from "./db.ts";
import { conflict, reject } from "./errors.ts";
import type { Mutation } from "./mutation.ts";

const recordColumns =
  "records.data, (SELECT json_group_array(json_object('itemId', item_id, 'role', role)) " +
  "FROM (SELECT item_id, role FROM record_links WHERE record_id = records.id ORDER BY item_id)) AS links";
const dataSelect = "SELECT " + recordColumns + " FROM records";

const unpack = (row: SqlRow): PlannerRecord => ({
  remindOnHome: false,
  ...JSON.parse(String(row.data)),
  links: JSON.parse(String(row.links)),
});

export const getRecord = (db: DatabaseSync, id: string) => {
  const row = db.prepare(dataSelect + " WHERE id = ?").get(id);
  return row ? unpack(row) : null;
};

export const allRecords = (db: DatabaseSync) =>
  db
    .prepare(dataSelect + " ORDER BY id")
    .all()
    .map(unpack);

export const inboxRecordCount = (db: DatabaseSync) =>
  Number(
    db
      .prepare(
        "SELECT count(*) AS n FROM records WHERE deleted_at IS NULL AND triaged = 0",
      )
      .get()!.n,
  );

export function writeRecord(db: DatabaseSync, record: PlannerRecord) {
  const { links, ...data } = record;
  db.prepare(
    "INSERT INTO records(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
  ).run(record.id, JSON.stringify(data));
  db.prepare("DELETE FROM record_links WHERE record_id = ?").run(record.id);
  const insert = db.prepare(
    "INSERT INTO record_links(record_id,item_id,role) VALUES (?,?,?)",
  );
  for (const { itemId, role } of links) insert.run(record.id, itemId, role);
}

export function linkedRecords(db: DatabaseSync, itemId: string) {
  return db
    .prepare(
      dataSelect +
        " WHERE id IN (SELECT record_id FROM record_links WHERE item_id = ?)",
    )
    .all(itemId)
    .map(unpack);
}

export function recordPage(
  db: DatabaseSync,
  options: {
    scope?: RecordScope;
    query?: string;
    itemId?: string;
    from?: string;
    to?: string;
    offset?: number;
    limit?: number;
    dateField?: "occurrence";
    bodyLimit?: number;
  } = {},
) {
  const clauses = [
    options.scope === "trash" ? "deleted_at IS NOT NULL" : "deleted_at IS NULL",
  ];
  const bindings: SQLInputValue[] = [];
  const query = options.query?.toLowerCase().normalize("NFC");
  if (options.scope === "inbox") clauses.push("triaged = 0");
  if (options.scope === "home")
    clauses.push("json_extract(data, '$.remindOnHome') = 1");
  if (options.itemId) {
    clauses.push(
      "id IN (WITH RECURSIVE branch(id) AS (SELECT ? UNION ALL SELECT i.id FROM branch b CROSS JOIN items i ON i.parent_id = b.id WHERE i.deleted_at IS NULL) SELECT record_id FROM record_links JOIN branch ON item_id = branch.id)",
    );
    bindings.push(options.itemId);
  }
  if (query) {
    db.function("planner_contains", { deterministic: true }, (value, term) =>
      Number(
        String(value).toLowerCase().normalize("NFC").includes(String(term)),
      ),
    );
    clauses.push(`(planner_contains(body, ?) OR id IN (
      WITH RECURSIVE matches(id) AS (
        SELECT id FROM items WHERE planner_contains(title, ?)
        UNION SELECT i.id FROM matches m CROSS JOIN items i ON i.parent_id=m.id
      ) SELECT record_id FROM record_links JOIN matches ON item_id=matches.id
    ))`);
    bindings.push(query, query);
  }
  const usesOccurrence = options.dateField === "occurrence";
  const date = usesOccurrence
    ? "coalesce(occurred_on, planner_local_day(created_at))"
    : "planner_local_day(created_at)";
  if (usesOccurrence || options.from || options.to) {
    const timezone = settings(db).timezone ?? "UTC";
    db.function("planner_local_day", { deterministic: true }, (value) =>
      localDay(new Date(String(value)), timezone),
    );
    // An adjacent UTC day covers all workspace offsets before the exact local-day check.
    const occurrence = usesOccurrence ? "occurred_on IS NOT NULL OR " : "";
    if (options.from) {
      clauses.push(
        "(" + occurrence + "created_at >= coalesce(date(?, '-1 day'), ''))",
        date + " >= ?",
      );
      bindings.push(options.from, options.from);
    }
    if (options.to) {
      clauses.push(
        "(" + occurrence + "created_at < coalesce(date(?, '+2 days'), '~'))",
        date + " <= ?",
      );
      bindings.push(options.to, options.to);
    }
  }
  const where = " WHERE " + clauses.join(" AND ");
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 50;
  const order = usesOccurrence
    ? ` ORDER BY ${date} DESC, created_at DESC, id`
    : " ORDER BY created_at DESC, id";
  const pagination = order + " LIMIT ? OFFSET ?";
  const selectPage = query
    ? `SELECT ${recordColumns}, page.total FROM (
        SELECT id AS record_id, count(*) OVER () AS total FROM records${where}${pagination}
      ) AS page JOIN records ON records.id = page.record_id${order}`
    : dataSelect + where + pagination;
  const results = db.prepare(selectPage).all(...bindings, limit, offset);
  const total =
    query && (results.length || !offset)
      ? Number(results[0]?.total ?? 0)
      : Number(
          db
            .prepare("SELECT count(*) AS count FROM records" + where)
            .get(...bindings)!.count,
        );
  const rows = results.map((row) => {
    const record = unpack(row);
    const match = query
      ? record.body.toLowerCase().normalize("NFC").indexOf(query)
      : -1;
    const start = Math.max(0, match - 42);
    const excerpt =
      (start ? "…" : "") + record.body.slice(start, start + 180).trimEnd();
    const truncated =
      options.bodyLimit !== undefined && record.body.length > options.bodyLimit;
    return {
      ...record,
      body: truncated ? record.body.slice(0, options.bodyLimit) : record.body,
      truncated,
      excerpt,
    };
  });
  return {
    ...head(db),
    rows,
    total,
    nextOffset: offset + rows.length < total ? offset + rows.length : null,
  };
}

export function recordSemantic(record: PlannerRecord | null) {
  if (!record) return null;
  const {
    updatedAt: _updatedAt,
    revision: _revision,
    remindOnHome = false,
    ...rest
  } = record;
  return { ...rest, remindOnHome };
}

export function applyRecord(
  m: Mutation,
  command: RecordCommand,
  source: PlannerRecord["source"],
) {
  const prior = getRecord(m.db, command.id);
  if (command.kind === "recordCreate") {
    if (prior) conflict("ITEM_EXISTS", "已有同一 ID 的记录。");
    const { kind: _kind, ...data } = command;
    if (
      new Set(data.links.map(({ itemId }) => itemId)).size !== data.links.length
    )
      reject("DUPLICATE_LINK", "同一事项只需关联一次。");
    for (const { itemId } of data.links)
      if (m.item(itemId).deletedAt)
        reject("INACTIVE", "关联事项已移入回收站。");
    for (const ref of data.refs) {
      const object =
        ref.type === "item" ? getItem(m.db, ref.id) : getRecord(m.db, ref.id);
      if (!object || object.deletedAt || object.revision !== ref.revision)
        conflict("SOURCE_CHANGED", "来源已变动，请重新读取。");
    }
    m.putRecord(command.id, {
      ...data,
      remindOnHome: data.remindOnHome ?? false,
      source,
      createdAt: m.time,
      updatedAt: m.time,
      revision: m.revision,
      deletedAt: null,
    });
    return data.triaged ? "已保存记录" : "已记下，待整理";
  }
  if (!prior) reject("NOT_FOUND", "找不到该记录。");
  if (command.kind === "recordRestore" || command.kind === "recordPermanent") {
    if (!prior.deletedAt) reject("NOT_TRASHED", "记录不在回收站。");
    const restore = command.kind === "recordRestore";
    m.putRecord(prior.id, restore ? { ...prior, deletedAt: null } : null);
    if (!restore)
      m.db
        .prepare(
          `
      UPDATE operations SET result = NULL, changes = NULL, undoable = 0
      WHERE EXISTS (SELECT 1 FROM json_each(operations.changes,'$.records') WHERE json_extract(value, '$[0]') = ?)
    `,
        )
        .run(prior.id);
    return restore ? "已恢复记录" : "已永久删除记录";
  }
  if (prior.deletedAt) reject("INACTIVE", "记录已移入回收站。");
  if (command.kind === "recordTrash") {
    m.putRecord(prior.id, { ...prior, deletedAt: m.time });
    return "已移入回收站";
  }
  if (command.kind === "recordLink") {
    if (command.role && m.item(command.itemId).deletedAt)
      reject("INACTIVE", "关联事项已移入回收站。");
    if (
      (prior.links.find((link) => link.itemId === command.itemId)?.role ??
        null) === command.role
    )
      return "关联未变";
    const links = prior.links.filter(({ itemId }) => itemId !== command.itemId);
    if (command.role)
      links.push({ itemId: command.itemId, role: command.role });
    if (links.length > 100)
      reject("TOO_MANY_LINKS", "每条记录最多关联 100 项。");
    m.putRecord(prior.id, { ...prior, links });
    return command.role ? "已关联事项" : "已清除关联";
  }
  if (command.kind === "recordUpdate") {
    const { fields, base } = command;
    const keys = recordEditable.filter((key) => key in fields);
    const matches = (key: (typeof keys)[number], candidate: typeof fields) =>
      key === "links"
        ? !!candidate.links && sameRecordLinks(prior.links, candidate.links)
        : prior[key] === candidate[key];
    const conflicts = keys.filter(
      (key) => !(key in base) || (!matches(key, base) && !matches(key, fields)),
    );
    if (conflicts.length)
      conflict("RECORD_CONFLICT", "这条记录已被修改。", {
        recordConflict: {
          id: prior.id,
          revision: prior.revision,
          fields: Object.fromEntries(conflicts.map((key) => [key, prior[key]])),
        },
      });
    if (fields.links) {
      if (
        new Set(fields.links.map(({ itemId }) => itemId)).size !==
        fields.links.length
      )
        reject("DUPLICATE_LINK", "同一事项只需关联一次。");
      const existing = new Set(prior.links.map(({ itemId }) => itemId));
      for (const { itemId } of fields.links)
        if (!existing.has(itemId) && m.item(itemId).deletedAt)
          reject("INACTIVE", "关联事项已移入回收站。");
    }
    if (keys.some((key) => !matches(key, fields)))
      m.putRecord(prior.id, { ...prior, ...fields });
    if (fields.remindOnHome !== undefined && keys.length === 1)
      return fields.remindOnHome ? "已开启首页提醒" : "已关闭首页提醒";
    if (fields.triaged !== undefined && keys.length === 1)
      return fields.triaged ? "已整理记录" : "已标为待整理";
    return "已保存记录";
  }
  return reject("INVALID_COMMAND", "无法处理记录命令。");
}
