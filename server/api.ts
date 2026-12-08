import { randomBytes } from "node:crypto";
import express from "express";
import { rateLimit } from "express-rate-limit";
import type { DatabaseSync } from "node:sqlite";
import packageInfo from "../package.json" with { type: "json" };
import type { Bootstrap, HistoryScope } from "../shared/model.ts";
import { idSchema } from "../shared/commands.ts";
import { networkDownloadBytes, networkUploadBytes } from "../shared/network.ts";
import { agentRoutes } from "./agent.ts";
import { backupDatabase, backupStatus, type Storage } from "./backup.ts";
import { runCommand } from "./commands.ts";
import { PlannerError, reject } from "./errors.ts";
import { exportJson, exportMarkdown } from "./export.ts";
import { formatError, integer, jsonRequests, notFound } from "./http-json.ts";
import { plannerReads } from "./planner-reads.ts";
import { bootstrap, changes, history } from "./queries.ts";

let networkDownload: Buffer | undefined;

export function api(
  db: DatabaseSync,
  mode: Bootstrap["mode"],
  storage: Storage,
) {
  const router = express.Router();
  let activeBackup: ReturnType<typeof backupDatabase> | null = null;
  let recentBackupError: string | null = null;

  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use(
    rateLimit({
      windowMs: 60_000,
      limit: 900,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      validate: { xForwardedForHeader: false, forwardedHeader: false },
      message: { code: "RATE_LIMIT", message: "操作较频繁，请稍后重试。" },
    }),
  );
  router.get("/network/download", (_req, res) => {
    networkDownload ??= randomBytes(networkDownloadBytes);
    res
      .set("Cache-Control", "no-store, no-transform")
      .set("Content-Length", String(networkDownload.length))
      .type("application/octet-stream")
      .end(networkDownload);
  });
  router.post(
    "/network/upload",
    express.raw({
      type: "application/octet-stream",
      limit: networkUploadBytes,
    }),
    (req, res) => {
      if (!req.is("application/octet-stream"))
        throw new PlannerError(
          415,
          "CONTENT_TYPE",
          "测速请求需使用二进制数据。",
        );
      if (!req.body?.length) reject("BAD_BODY", "测速数据为空。");
      res.status(204).end();
    },
  );
  router.use(jsonRequests);
  router.use("/agent/v2", agentRoutes(db, mode, "/api/agent/v2"));
  router.use(plannerReads(db));

  router.get("/health", (_req, res) => {
    db.prepare("PRAGMA schema_version").get();
    res.json({ status: "ok" });
  });
  router.get("/bootstrap", (req, res) => {
    const scope = req.query.scope ?? "all";
    if (scope !== "all" && scope !== "plan")
      reject("BAD_QUERY", "工作区范围无效。");
    res.json(bootstrap(db, mode, packageInfo.version, scope));
  });
  router.get("/changes", (req, res) => {
    const epoch = idSchema.safeParse(req.query.epoch);
    if (!epoch.success) reject("BAD_QUERY", "工作区参数无效。");
    res.json(changes(db, epoch.data, integer(req.query.since)));
  });
  router.get("/history", (req, res) => {
    const scope = req.query.scope ?? "done";
    if (!["done", "cancelled", "trash"].includes(String(scope)))
      reject("BAD_QUERY", "历史类型无效。");
    const days = integer(req.query.days);
    if (![0, 7, 30].includes(days)) reject("BAD_QUERY", "时间范围无效。");
    res.json(
      history(db, scope as HistoryScope, days, integer(req.query.offset)),
    );
  });
  router.get("/export", (req, res) => {
    if (req.query.format === "json") {
      res
        .attachment("personal-planner.json")
        .type("application/json")
        .send(exportJson(db));
    } else if (req.query.format === "markdown") {
      res
        .attachment("personal-planner.md")
        .type("text/markdown")
        .send(exportMarkdown(db));
    } else {
      reject("BAD_QUERY", "请选择 JSON 或 Markdown。");
    }
  });
  router.get("/backup", async (_req, res) => {
    const result = await backupStatus(storage);
    res.json({ ...result, lastError: recentBackupError ?? result.lastError });
  });
  router.post("/backup", async (_req, res) => {
    activeBackup ??= backupDatabase(storage).finally(() => {
      activeBackup = null;
    });
    try {
      const { lastSuccess, lastError, copiedAt } = await activeBackup;
      recentBackupError = lastError;
      res.json({ lastSuccess, lastError, copiedAt });
    } catch (error) {
      recentBackupError =
        (error as NodeJS.ErrnoException).code ?? "BACKUP_FAILED";
      throw new PlannerError(
        500,
        "BACKUP_FAILED",
        "最近一次备份未成功。请检查宿主机备份目录后重试。",
      );
    }
  });
  router.post("/commands", (req, res) => {
    const result = runCommand(db, req.body);
    res.locals.command = req.body.payload.kind;
    res.json(result);
  });

  router.use(notFound);
  router.use(formatError);
  return router;
}
