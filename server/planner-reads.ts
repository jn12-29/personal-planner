import express from "express";
import type { DatabaseSync } from "node:sqlite";
import { idSchema } from "../shared/commands.ts";
import type { SearchScope } from "../shared/model.ts";
import { agentActivity } from "./agent-activity.ts";
import { PlannerError, reject } from "./errors.ts";
import { integer } from "./http-json.ts";
import { details, review, search } from "./queries.ts";

export function plannerReads(db: DatabaseSync) {
  const router = express.Router();
  router.get("/items/:id", (req, res) => {
    const id = idSchema.safeParse(req.params.id);
    const item = id.success ? details(db, id.data) : null;
    if (!item) throw new PlannerError(404, "NOT_FOUND", "找不到该事项。");
    res.json(item);
  });
  router.get("/search", (req, res) => {
    const scope = req.query.scope ?? "active";
    const q = req.query.q ?? "";
    if (
      !["active", "history", "trash"].includes(String(scope)) ||
      typeof q !== "string" ||
      q.length > 512
    ) {
      reject("BAD_QUERY", "搜索参数无效。");
    }
    res.json(
      search(db, q.trim(), scope as SearchScope, integer(req.query.offset)),
    );
  });
  router.get("/review", (req, res) => {
    const days = integer(req.query.days, 7);
    if (![7, 30].includes(days)) reject("BAD_QUERY", "时间范围无效。");
    res.json(review(db, days));
  });
  router.get("/agent-activity", (req, res) => {
    res.json(agentActivity(db, integer(req.query.offset)));
  });
  return router;
}
