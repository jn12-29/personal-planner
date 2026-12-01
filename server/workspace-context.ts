import { recordHeading } from "../shared/model.ts";
import type { DatabaseSync } from "node:sqlite";
import { addDays, localDay } from "../shared/dates.ts";
import { byAttention, labels, type Item } from "../shared/model.ts";
import type { PlannerRecord } from "../shared/records.ts";
import { activeSql, getItem, head, settings, unpack } from "./db.ts";
import { PlannerError } from "./errors.ts";
import { itemTrail, review } from "./queries.ts";
import { recordPage } from "./records.ts";

export const itemLocation = (id: string) => "/?view=tree&item=" + id;
export const recordLocation = (id: string) => "/?view=inbox&record=" + id;

export function workspaceContext(
  db: DatabaseSync,
  id: string,
  options: {
    from?: string;
    to?: string;
    limit: number;
    depth: number;
    offset: number;
  },
) {
  const root = getItem(db, id);
  if (!root) throw new PlannerError(404, "NOT_FOUND", "找不到该事项。");
  const { limit, depth, offset, from, to } = options;
  const branch = `WITH RECURSIVE branch(id, depth) AS (
    SELECT ?, 0 UNION ALL
    SELECT i.id, b.depth + 1 FROM branch b CROSS JOIN items i ON i.parent_id = b.id
    WHERE i.deleted_at IS NULL AND b.depth < ?
  ) `;
  const total = Number(
    db
      .prepare(branch + "SELECT count(*) AS n FROM branch WHERE depth > 0")
      .get(id, depth)!.n,
  );
  const children = db
    .prepare(
      branch +
        `SELECT i.body, b.depth FROM branch b JOIN items i ON i.id = b.id
    WHERE b.depth > 0 ORDER BY b.depth, i.parent_id, i.sibling_rank, i.id LIMIT ? OFFSET ?`,
    )
    .all(id, depth, limit, offset)
    .map((row) => {
      const item = unpack<Item>(row)!;
      return {
        item: brief(item),
        depth: Number(row.depth),
        url: itemLocation(item.id),
      };
    });
  const recent = review(db, 7, { from, to, itemId: id, limit, offset });
  return {
    ...head(db),
    timezone: settings(db).timezone ?? "UTC",
    item: brief(root),
    path: itemTrail(db, root.parentId),
    url: itemLocation(id),
    children,
    total,
    nextOffset:
      offset + children.length < total ? offset + children.length : null,
    records: {
      ...recent.records,
      rows: recent.records.rows.map((r) => ({
        ...r,
        body: clip(r.body, 1200),
        truncated: r.truncated || r.body.length > 1200,
        url: recordLocation(r.id),
        links: r.links.map((link) => ({
          ...link,
          url: itemLocation(link.itemId),
        })),
      })),
    },
    finished: recent.rows.map((row) => ({
      ...row,
      item: brief(row.item),
      url: itemLocation(row.item.id),
    })),
    pending: recent.pending.map((row) => ({
      ...row,
      item: brief(row.item),
      url: itemLocation(row.item.id),
    })),
    from: recent.from,
    to: recent.to,
  };
}

const clip = (value: string, limit: number) =>
  value.length > limit ? value.slice(0, limit) + "…" : value;
const brief = (item: Item) => ({
  ...item,
  notes: clip(item.notes, 1200),
  notesTruncated: item.notes.length > 1200,
});
const inline = (value: string) =>
  value.replace(/[\\`*_{}[\]<>|#]/g, "\\$&").replace(/[\r\n]+/g, " ");
const itemLine = (i: Item) =>
  inline(i.title) + ` [${i.id}](${itemLocation(i.id)})`;
const recordLine = (r: PlannerRecord) =>
  `${r.occurredOn ? "发生 " + r.occurredOn + " · " : ""}录入 ${r.createdAt} · ${r.source === "agent" ? "Agent" : "用户"} · ` +
  `${inline(recordHeading(r.body))} [${r.id}](${recordLocation(r.id)})`;
const dateInfo = (i: Item) =>
  [
    i.plannedDate && "计划 " + i.plannedDate,
    i.dueDate && "截止 " + i.dueDate,
    i.lifecycle === "waiting" && i.followupDate && "跟进 " + i.followupDate,
  ]
    .filter(Boolean)
    .join(" · ");

export function memoryMarkdown(
  db: DatabaseSync,
  version: string,
  options: {
    itemId?: string;
    days: number;
    limit: number;
    now?: Date;
  },
) {
  db.exec("BEGIN");
  try {
    const result = renderMemory(db, version, options);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function renderMemory(
  db: DatabaseSync,
  version: string,
  {
    itemId,
    days,
    limit,
    now = new Date(),
  }: {
    itemId?: string;
    days: number;
    limit: number;
    now?: Date;
  },
) {
  const timezone = settings(db).timezone ?? "UTC";
  const today = localDay(now, timezone);
  const { epoch, revision } = head(db);
  const focus = itemId
    ? workspaceContext(db, itemId, { limit, offset: 0, depth: 4 })
    : null;
  const active = focus
    ? [focus.item, ...focus.children.map(({ item }) => item)].filter(
        (i) => !i.endedAt && !i.deletedAt,
      )
    : db
        .prepare(
          "SELECT json_set(body, '$.notes', substr(json_extract(body,'$.notes'), 1, 300)) AS body FROM items WHERE " +
            activeSql +
            " ORDER BY sibling_rank,id",
        )
        .all()
        .map((row) => unpack<Item>(row)!);
  const list = [
    "# Personal Planner · memory.md",
    "",
    `生成 ${now.toISOString()} · ${today} · ${timezone} · v${version}`,
    `epoch ${epoch} · revision ${revision}`,
    "",
    "计划日用于安排，截止日表示期限，等待中的事项可有跟进日。当前、接下来、以后表示注意力。",
    "",
  ];
  const section = (title: string, lines: string[], total = lines.length) => {
    list.push(
      "## " + title,
      "",
      ...(lines.length ? lines.map((line) => "- " + line) : ["暂无。"]),
    );
    if (total > lines.length)
      list.push(
        "",
        `省略 ${total - lines.length} 项，按 ID 或使用分页查询读取。`,
      );
    list.push("");
  };
  for (const group of ["now", "next"] as const) {
    const ordered = active
      .filter((i) => i.attention === group)
      .sort(byAttention);
    section(
      labels.attention[group],
      ordered
        .slice(0, limit)
        .map((i) => itemLine(i) + (dateInfo(i) ? " · " + dateInfo(i) : "")),
      ordered.length,
    );
  }
  const end = addDays(today, days);
  const dated = active
    .flatMap((item) =>
      [
        item.plannedDate && { item, day: item.plannedDate, field: "计划" },
        item.dueDate && { item, day: item.dueDate, field: "截止" },
        item.lifecycle === "waiting" &&
          item.followupDate && { item, day: item.followupDate, field: "跟进" },
      ]
        .filter((entry) => entry && entry.day <= end)
        .flatMap((entry) => (entry ? [entry] : [])),
    )
    .sort((a, b) => a.day.localeCompare(b.day));
  section(
    "近期日期与提醒",
    dated
      .slice(0, limit)
      .map(
        ({ item, day, field }) =>
          `${day} · ${field}${day < today ? "（已过）" : ""} · ${itemLine(item)}`,
      ),
    dated.length,
  );
  const activeIds = new Set(active.map(({ id }) => id));
  const roots = active.filter((i) => !i.parentId || !activeIds.has(i.parentId));
  const counts = new Map<string, number>();
  for (const item of active)
    if (item.parentId)
      counts.set(item.parentId, (counts.get(item.parentId) ?? 0) + 1);
  section(
    "主线",
    roots
      .slice(0, limit)
      .map(
        (i) =>
          itemLine(i) +
          " · " +
          labels.attention[i.attention] +
          " · " +
          labels.lifecycle[i.lifecycle] +
          ` · ${counts.get(i.id) ?? 0} 个直接活跃子事项` +
          (i.notes ? " · " + inline(clip(i.notes, 200)) : ""),
      ),
    roots.length,
  );
  if (focus)
    section(
      "主线当前事项",
      focus.children.map(
        ({ item, depth }) =>
          `第 ${depth} 层 · ${itemLine(item)} · ${labels.attention[item.attention]} · ${labels.lifecycle[item.lifecycle]}`,
      ),
      focus.total,
    );
  const pending = active.filter(
    (i) => i.attention === "inbox" && i.lifecycle === "open",
  );
  const drafts = recordPage(db, {
    scope: "inbox",
    itemId,
    limit,
    bodyLimit: 600,
  });
  section(
    "待整理事项与记录",
    [
      ...pending
        .slice(0, limit)
        .map(
          (i) =>
            itemLine(i) + (i.notes ? " · " + inline(clip(i.notes, 220)) : ""),
        ),
      ...drafts.rows.map(
        (r) => recordLine(r) + " · " + inline(clip(r.body, 300)),
      ),
    ],
    pending.length + drafts.total,
  );
  const recent = review(db, days, { itemId, limit });
  section(
    "近期记录",
    recent.records.rows.map(
      (r) => recordLine(r) + " · " + inline(clip(r.body, 300)),
    ),
    recent.records.total,
  );
  section(
    "实际结束",
    recent.rows.map(
      ({ item }) =>
        labels.lifecycle[item.lifecycle] +
        " · " +
        itemLine(item) +
        " · " +
        item.endedAt,
    ),
    recent.total,
  );
  const suggestions = db
    .prepare(
      "SELECT id,json_extract(data,'$.file.title') AS title FROM change_sets WHERE state='open' LIMIT ?",
    )
    .all(limit);
  const suggestionCount = Number(
    db
      .prepare("SELECT count(*) AS n FROM change_sets WHERE state='open'")
      .get()!.n,
  );
  section(
    "待审阅变更文件",
    suggestions.map(
      (row) => inline(String(row.title)) + " · " + row.id + " · 尚未应用",
    ),
    suggestionCount,
  );
  list.push(
    "## 深入查询",
    "",
    "`planner workspace active`、`planner context <事项 UUID>`、`planner record show <记录 UUID>`、`planner search <关键词>`。",
    "需要最新状态时重新读取当前快照。",
    "",
  );
  const byteLimit = 24_000;
  if (Buffer.byteLength(list.join("\n")) <= byteLimit) return list.join("\n");
  while (Buffer.byteLength(list.join("\n")) > byteLimit) list.pop();
  return (
    list.join("\n") +
    "\n\n输出达到 24 KB 上限。末尾部分已省略，请使用 context、record list 或分页查询。\n"
  );
}
