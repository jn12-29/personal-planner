import { readSnapshot } from "./db.ts";
import { pendingContent } from "./change-proposals.ts";
import { recordHeading } from "../shared/model.ts";
import type { DatabaseSync } from "node:sqlite";
import { addDays, localDay } from "../shared/dates.ts";
import { byAttention, itemPath, labels, type Item } from "../shared/model.ts";
import type { PlannerRecord } from "../shared/records.ts";
import { activeSql, getItem, head, settings, unpack } from "./db.ts";
import { PlannerError } from "./errors.ts";
import { branchIds, itemTrail, review } from "./queries.ts";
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
  value.length > limit
    ? value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "") + "…"
    : value;
const brief = (item: Item) => ({
  ...item,
  notes: clip(item.notes, 1200),
  notesTruncated: item.notes.length > 1200,
});
const inline = (value: string) =>
  value.replace(/[\\`*_{}[\]<>|#]/g, "\\$&").replace(/[\r\n]+/g, " ");
const itemLine = (item: Item, parentPath: string) =>
  (parentPath ? inline(clip(parentPath, 95)) + " / " : "") +
  inline(clip(item.title, 90));
const recordLine = (r: PlannerRecord) =>
  `${r.occurredOn ? "发生 " + r.occurredOn + " · " : ""}录入 ${r.createdAt} · ${r.source === "agent" ? "Agent" : "用户"} · ` +
  inline(clip(recordHeading(r.body), 90));
const dateInfo = (i: Item) =>
  [
    i.plannedDate && "计划 " + i.plannedDate,
    i.dueDate && "截止 " + i.dueDate,
    i.lifecycle === "waiting" && i.followupDate && "跟进 " + i.followupDate,
  ]
    .filter(Boolean)
    .join(" · ");

export function overviewMarkdown(
  db: DatabaseSync,
  version: string,
  options: {
    itemId?: string;
    days: number;
    limit: number;
    now?: Date;
  },
) {
  return readSnapshot(db, () => renderOverview(db, version, options));
}

function renderOverview(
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
  const { revision } = head(db);
  const root = itemId ? getItem(db, itemId) : null;
  if (itemId && !root)
    throw new PlannerError(404, "NOT_FOUND", "找不到该事项。");
  const focused = itemId ? branchIds(db, itemId) : undefined;
  const allActive = db
    .prepare(
      "SELECT json_set(body, '$.notes', substr(json_extract(body,'$.notes'), 1, 240)) AS body FROM items WHERE " +
        activeSql +
        " ORDER BY sibling_rank,id",
    )
    .all()
    .map((row) => unpack<Item>(row)!);
  const paths = new Map(allActive.map((item) => [item.id, item]));
  const active = focused
    ? allActive.filter((item) => focused.has(item.id))
    : allActive;
  const output = [
    "# Personal Planner · overview.md",
    "",
    `生成 ${now.toISOString()} · ${today} · ${timezone} · v${version}`,
    `工作区修订 ${revision}`,
    "",
    root
      ? "范围 " +
        itemLine(root, itemTrail(db, root.parentId)) +
        " 及其全部层级子事项。"
      : "范围 整个工作区。",
    "注意力表示做事顺序，生命周期表示事项状态。计划日用于安排，截止日表示期限。",
    "",
  ];
  const section = (
    title: string,
    rows: string[],
    total: number,
    query: string,
    budget: number,
  ) => {
    const prefix = `## ${title}\n\n`;
    const footer = (
      count: number,
    ) => `共 ${total} 项，列出 ${count} 项${count < total ? `，省略 ${total - count} 项` : ""}。
深入查询 \`${query}\`

`;
    const lines: string[] = [];
    let remaining = budget - Buffer.byteLength(prefix + footer(0));
    for (const row of rows.slice(0, limit)) {
      const line = "- " + row + "\n";
      const bytes = Buffer.byteLength(line);
      if (bytes > remaining) break;
      remaining -= bytes;
      lines.push(line);
    }
    output.push(
      prefix +
        lines.join("") +
        (lines.length ? "\n" : "") +
        footer(lines.length),
    );
  };
  const scope = itemId
    ? "planner context <ITEM_ID> --depth 32 --offset 0"
    : "planner workspace active --offset 0";
  const recordScope = itemId ? " --item <ITEM_ID>" : "";
  const itemSummary = (item: Item) => {
    const path = itemPath(item, paths)
      .map(({ title }) => title)
      .join(" / ");
    return (
      itemLine(item, path) +
      (item.notes ? " · " + inline(clip(item.notes, 110)) : "")
    );
  };
  for (const [group, title, budget] of [
    ["now", "当前 · 正在推进", 2350],
    ["next", "接下来", 1950],
  ] as const) {
    const ordered = active
      .filter((item) => item.attention === group && item.lifecycle === "open")
      .sort(byAttention);
    section(
      title,
      ordered
        .slice(0, limit)
        .map((i) => [itemSummary(i), dateInfo(i)].filter(Boolean).join(" · ")),
      ordered.length,
      scope,
      budget,
    );
  }
  const waiting = active
    .filter((item) => item.lifecycle === "waiting")
    .sort(
      (a, b) =>
        (a.followupDate ?? "9999").localeCompare(b.followupDate ?? "9999") ||
        a.id.localeCompare(b.id),
    );
  section(
    "等待与跟进",
    waiting
      .slice(0, limit)
      .map(
        (i) =>
          itemSummary(i) +
          " · 等待 · 注意力 " +
          labels.attention[i.attention] +
          (dateInfo(i) ? " · " + dateInfo(i) : ""),
      ),
    waiting.length,
    scope,
    2050,
  );

  const end = addDays(today, days);
  const dates = active
    .flatMap((item) =>
      [
        item.plannedDate && { item, day: item.plannedDate, field: "计划" },
        item.dueDate && { item, day: item.dueDate, field: "截止" },
        item.lifecycle === "waiting" &&
          item.followupDate && { item, day: item.followupDate, field: "跟进" },
      ].filter((entry) => !!entry),
    )
    .sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        a.field.localeCompare(b.field) ||
        a.item.id.localeCompare(b.item.id),
    );
  const dateSections = [
    {
      title: "逾期截止",
      budget: 1600,
      entries: dates.filter(
        ({ day, field }) => day < today && field === "截止",
      ),
    },
    {
      title: "今日安排",
      budget: 1600,
      entries: dates.filter(({ day }) => day === today),
    },
    {
      title: `接下来 ${days} 天的日期`,
      budget: 1950,
      entries: dates.filter(({ day }) => day > today && day <= end),
    },
    {
      title: "远期截止",
      budget: 1700,
      entries: dates.filter(({ day, field }) => day > end && field === "截止"),
    },
    {
      title: "已过计划",
      budget: 1000,
      entries: dates.filter(
        ({ day, field }) => day < today && field === "计划",
      ),
    },
  ];
  for (const { title, budget, entries } of dateSections)
    section(
      title,
      entries
        .slice(0, limit)
        .map(
          ({ item, day, field }) => `${day} · ${field} · ${itemSummary(item)}`,
        ),
      entries.length,
      scope,
      budget,
    );

  const roots = root
    ? [root]
    : active.filter((i) => !i.parentId || !paths.has(i.parentId));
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
          itemSummary(i) +
          " · " +
          labels.attention[i.attention] +
          " · " +
          labels.lifecycle[i.lifecycle] +
          ` · ${counts.get(i.id) ?? 0} 个直接活跃子事项`,
      ),
    roots.length,
    scope,
    1850,
  );
  const pending = active.filter(
    (i) => i.attention === "inbox" && i.lifecycle === "open",
  );
  section(
    "待整理事项",
    pending.slice(0, limit).map(itemSummary),
    pending.length,
    itemId ? scope : "planner workspace inbox --offset 0",
    1100,
  );
  const drafts = recordPage(db, {
    scope: "inbox",
    itemId,
    limit,
    bodyLimit: 400,
  });
  section(
    "待整理记录",
    drafts.rows.map((r) => recordLine(r) + " · " + inline(clip(r.body, 160))),
    drafts.total,
    "planner record list --scope inbox" + recordScope,
    1500,
  );

  const from = addDays(today, 1 - days);
  const recent = review(db, days, { itemId, limit, from, to: today });
  section(
    "近期记录",
    recent.records.rows.map(
      (r) =>
        recordLine(r) +
        " · " +
        inline(clip(r.body, 160)) +
        (r.refs.length ? ` · ${r.refs.length} 条来源，见原记录` : ""),
    ),
    recent.records.total,
    `planner review ${days}` + recordScope,
    1750,
  );
  section(
    "实际结束",
    recent.rows.map(
      ({ item, path }) =>
        labels.lifecycle[item.lifecycle] +
        " · " +
        itemLine(item, path) +
        " · " +
        localDay(new Date(item.endedAt!), timezone),
    ),
    recent.total,
    `planner review ${days}` + recordScope,
    1250,
  );
  const suggestions = pendingContent(db, "all", "", undefined, {
    itemId,
  }).rows.map((row) => {
    const fields =
      row.effective && "fields" in row.effective
        ? " · " + JSON.stringify(row.effective.fields)
        : "";
    return (
      inline(clip(row.groupTitle + " · " + row.title + fields, 180)) +
      " · 尚未应用"
    );
  });
  section(
    "待审阅建议",
    suggestions.slice(0, limit),
    suggestions.length,
    "planner changes show",
    900,
  );
  output.push(
    "## 深入查询",
    "",
    '用 `planner search "标题关键词" --json` 获取匹配对象，再用 `planner item <ID>` 或 `planner record show <ID>` 查看全文。送审前用 `planner workspace --limit 1 --json` 保存基线。',
    "",
  );
  return output.join("\n");
}
