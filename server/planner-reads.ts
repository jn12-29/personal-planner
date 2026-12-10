import express from "express";
import type { DatabaseSync } from "node:sqlite";
import { idSchema } from "../shared/commands.ts";
import type { SearchScope } from "../shared/model.ts";
import { recordScopeSchema } from "../shared/records.ts";
import { validDate } from "../shared/dates.ts";
import { pendingContent } from "./change-proposals.ts";
import { overlayRevision } from "./change-overlay.ts";
import { agentActivity } from "./agent-activity.ts";
import { PlannerError, reject } from "./errors.ts";
import { integer } from "./http-json.ts";
import { details, paths, review, search } from "./queries.ts";
import { getRecord, recordPage } from "./records.ts";
import { workspaceContext } from "./workspace-context.ts";
import { descendants, getItem } from "./db.ts";
import { recordHeading } from "../shared/model.ts";

export function dateQuery(value: unknown) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !validDate(value))
    reject("BAD_QUERY", "日期使用 YYYY-MM-DD 格式。");
  return value;
}

function dateRange(query: Record<string, unknown>) {
  const from = dateQuery(query.from);
  const to = dateQuery(query.to);
  if (from && to && from > to)
    reject("BAD_QUERY", "起始日期不能晚于结束日期。");
  return { from, to };
}

export function plannerReads(db: DatabaseSync) {
  const router = express.Router();
  router.get("/context/:id", (req, res) => {
    const id = idSchema.safeParse(req.params.id);
    const limit = integer(req.query.limit, 25);
    const depth = integer(req.query.depth, 4);
    if (!id.success || limit < 1 || limit > 100 || depth > 32)
      reject("BAD_QUERY", "主线或分页参数无效。");
    res.json({
      reviewRevision: overlayRevision(db),
      ...workspaceContext(db, id.data, {
        ...dateRange(req.query),
        limit,
        depth,
        offset: integer(req.query.offset),
      }),
    });
  });
  router.get("/items/:id", (req, res) => {
    const id = idSchema.safeParse(req.params.id);
    if (id.success && req.query.scope === "pending") {
      res.json(pendingContent(db, "item", "", id.data));
      return;
    }
    const item = id.success ? details(db, id.data) : null;
    if (!item) throw new PlannerError(404, "NOT_FOUND", "找不到该事项。");
    res.json(item);
  });
  router.get("/items/:id/descendants", (req, res) => {
    const id = idSchema.safeParse(req.params.id);
    if (!id.success || !getItem(db, id.data))
      throw new PlannerError(404, "NOT_FOUND", "找不到该事项。");
    res.json(descendants(db, id.data));
  });
  router.get("/records/:id", (req, res) => {
    const id = idSchema.safeParse(req.params.id);
    if (id.success && req.query.scope === "pending") {
      res.json(pendingContent(db, "record", "", id.data));
      return;
    }
    const record = id.success ? getRecord(db, id.data) : null;
    if (!record) throw new PlannerError(404, "NOT_FOUND", "找不到该记录。");
    res.json({
      ...record,
      sources: record.refs.map((ref) => {
        const source =
          ref.type === "item" ? getItem(db, ref.id) : getRecord(db, ref.id);
        const status =
          !source || source.deletedAt
            ? "unavailable"
            : source.revision === ref.revision
              ? "current"
              : "edited";
        return {
          ...ref,
          status,
          title:
            source &&
            ("title" in source ? source.title : recordHeading(source.body)),
        };
      }),
    });
  });
  router.get("/records", (req, res) => {
    const scope = recordScopeSchema.safeParse(req.query.scope ?? "active");
    const query = req.query.q ?? "";
    if (!scope.success || typeof query !== "string" || query.length > 512)
      reject("BAD_QUERY", "记录查询参数无效。");
    const itemId = idSchema.optional().safeParse(req.query.item);
    const limit = integer(req.query.limit, 30);
    if (!itemId.success || limit < 1 || limit > 100)
      reject("BAD_QUERY", "记录范围或分页参数无效。");
    const journal = req.query.date === "occurrence";
    const page = recordPage(db, {
      bodyLimit: 1200,
      scope: scope.data,
      query: query.trim(),
      itemId: itemId.data,
      dateField: journal ? "occurrence" : undefined,
      ...dateRange(req.query),
      limit,
      offset: integer(req.query.offset),
    });
    if (!journal) {
      res.json(page);
      return;
    }
    const linkedIds = new Set(
      page.rows.flatMap((record) => record.links.map(({ itemId }) => itemId)),
    );
    const path = paths(db);
    res.json({
      ...page,
      linkPaths: Object.fromEntries([...linkedIds].map((id) => [id, path(id)])),
    });
  });
  router.get("/search", (req, res) => {
    const scope = req.query.scope ?? "active";
    const q = req.query.q ?? "";
    if (
      !["active", "history", "trash", "pending"].includes(String(scope)) ||
      typeof q !== "string" ||
      q.length > 512
    ) {
      reject("BAD_QUERY", "搜索参数无效。");
    }
    const kind = req.query.type ?? "item";
    if (kind !== "item" && kind !== "record" && kind !== "all")
      reject("BAD_QUERY", "搜索类型无效。");
    const offset = integer(req.query.offset);
    const itemId = idSchema.optional().safeParse(req.query.item);
    if (!itemId.success) reject("BAD_QUERY", "事项范围无效。");
    const filters = { ...dateRange(req.query), itemId: itemId.data };
    if (scope === "pending") {
      const result = pendingContent(db, kind, q, undefined, filters);
      res.json({
        ...result,
        total: result.rows.length,
        nextOffset: offset + 50 < result.rows.length ? offset + 50 : null,
        rows: result.rows.slice(offset, offset + 50),
      });
      return;
    }
    const results =
      kind === "record"
        ? { rows: [], total: 0 }
        : search(db, q.trim(), scope as SearchScope, offset, filters);
    const records =
      kind === "item"
        ? undefined
        : recordPage(db, {
            bodyLimit: 1200,
            ...filters,
            query: q.trim(),
            scope: scope === "trash" ? "trash" : "active",
            offset,
            limit: 50,
          });
    res.json({ ...results, ...(records && { records }) });
  });
  router.get("/review", (req, res) => {
    const days = integer(req.query.days, 7);
    if (![7, 30].includes(days)) reject("BAD_QUERY", "时间范围无效。");
    const { from, to } = dateRange(req.query);
    const itemId = idSchema.optional().safeParse(req.query.item);
    const full = req.query.full === "true";
    if (
      full &&
      (req.query.offset !== undefined || req.query.limit !== undefined)
    )
      reject("BAD_QUERY", "完整回顾一次返回整个范围。");
    const extended =
      full ||
      from ||
      to ||
      itemId.data ||
      req.query.offset !== undefined ||
      req.query.limit !== undefined;
    const limit = integer(req.query.limit, 50);
    if (!itemId.success || limit < 1 || limit > 100)
      reject("BAD_QUERY", "回顾范围或分页参数无效。");
    res.json(
      review(
        db,
        days,
        extended
          ? {
              from,
              to,
              itemId: itemId.data,
              limit: full ? undefined : limit,
              offset: integer(req.query.offset),
              full,
            }
          : {},
      ),
    );
  });
  router.get("/agent-activity", (req, res) => {
    res.json(agentActivity(db, integer(req.query.offset)));
  });
  return router;
}
