import { once } from "node:events";
import { chmod, lstat, mkdir, stat, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import express from "express";
import { z } from "zod";
import packageInfo from "../package.json" with { type: "json" };
import {
  agentBatchSchema,
  agentUndoSchema,
  idSchema,
} from "../shared/commands.ts";
import { productName, type Bootstrap } from "../shared/model.ts";
import { agentDocumentUpdateSchema } from "../shared/agent-documents.ts";
import {
  agentDocumentName,
  getAgentDocument,
  updateAgentDocument,
} from "./agent-documents.ts";
import { runAgentCommand } from "./commands.ts";
import { agentSocketPath } from "./config.js";
import {
  activeSql,
  childCounts,
  getItem,
  head,
  items,
  settings,
} from "./db.ts";
import { reject } from "./errors.ts";
import { formatError, integer, jsonRequests, notFound } from "./http-json.ts";
import { plannerReads } from "./planner-reads.ts";
import { bootstrap, paths, resolveNamedItem } from "./queries.ts";
import { recordPage } from "./records.ts";
import { overviewMarkdown } from "./workspace-context.ts";
import { changeRoutes, changeSchemas } from "./change-routes.ts";

const writes = ["preview", "apply", "undo"] as const;

export function agentRoutes(
  db: DatabaseSync,
  mode: Bootstrap["mode"],
  prefix: "/v2" | "/api/agent/v2",
) {
  const routes = express.Router();
  routes.get("/items/resolve", (req, res) => {
    const value = req.query.name;
    if (typeof value !== "string" || !value.trim())
      reject("BAD_QUERY", "请输入事项名称、完整路径或 ID。");
    const reference = value.trim();
    if (idSchema.safeParse(reference).success) {
      const item = getItem(db, reference);
      if (item && !item.deletedAt) {
        res.json({ id: item.id, title: item.title, path: paths(db)(item.id) });
        return;
      }
    }
    res.json(resolveNamedItem(db, reference));
  });
  routes.use(plannerReads(db));
  routes.use(changeRoutes(db));
  routes.get("/describe", (_req, res) =>
    res.json({
      apiVersion: 2,
      product: productName,
      mode,
      version: packageInfo.version,
      guide: "docs/AGENT_GUIDE.md",
      reads: [
        "/workspace?scope=active|inbox&limit=50&offset=0",
        "/items/:id",
        "/items/resolve?name=TITLE_OR_PATH",
        "/records?scope=active|inbox|home|trash&q=&item=UUID&from=YYYY-MM-DD&to=YYYY-MM-DD&limit=30&offset=0",
        "/records/:id",
        "/search?q=&type=item|record|all&scope=active|history|trash&offset=0",
        "/review?days=7|30&from=YYYY-MM-DD&to=YYYY-MM-DD&item=UUID&full=true",
        "/context/:id?limit=25&offset=0&depth=4",
        "/overview.md?days=7|30&item=UUID",
        "/documents/:name",
        "/changes/current",
        "/changes/:id",
      ].map((path) => prefix + path),
      writes: {
        preview: { path: prefix + "/preview", schema: "batch" },
        apply: { path: prefix + "/apply", schema: "batch" },
        undo: { path: prefix + "/undo", schema: "undo" },
        changesLoad: {
          path: prefix + "/changes/load",
          schema: "changeIntentLoad",
        },
        changesDraft: {
          path: prefix + "/changes/:id/draft",
          schema: "changeDraft",
        },
        changesPreview: {
          path: prefix + "/changes/:id/preview",
          schema: "changeSelection",
        },
        changesApply: {
          path: prefix + "/changes/:id/apply",
          schema: "changeSelection",
        },
        changesReview: {
          path: prefix + "/changes/:id/review",
          schema: "changeReview",
        },
        changesDiscard: { path: prefix + "/changes/:id/discard" },
        documentUpdate: {
          path: prefix + "/documents/:name",
          schema: "agentDocumentUpdate",
        },
      },
      schemas: {
        batch: z.toJSONSchema(agentBatchSchema, { io: "input" }),
        undo: z.toJSONSchema(agentUndoSchema, { io: "input" }),
        agentDocumentUpdate: z.toJSONSchema(agentDocumentUpdateSchema, {
          io: "input",
        }),
        ...changeSchemas,
      },
    }),
  );
  routes.get("/documents/:name", (req, res) => {
    res.json(getAgentDocument(db, agentDocumentName(req.params.name)));
  });
  routes.post("/documents/:name", (req, res) => {
    const name = agentDocumentName(req.params.name);
    const update = agentDocumentUpdateSchema.safeParse(req.body);
    if (!update.success)
      reject("BAD_DOCUMENT", "请提交 Markdown 正文和文件版本。");
    res.json(updateAgentDocument(db, name, update.data));
  });
  routes.get("/overview.md", (req, res) => {
    const itemId = idSchema.optional().safeParse(req.query.item);
    const days = integer(req.query.days, 7);
    const limit = integer(req.query.limit, 12);
    if (!itemId.success || ![7, 30].includes(days) || limit < 1 || limit > 50)
      reject("BAD_QUERY", "快照范围无效。");
    res.type("text/markdown").send(
      overviewMarkdown(db, packageInfo.version, {
        itemId: itemId.data,
        days,
        limit,
      }),
    );
  });
  routes.get("/workspace", (req, res) => {
    const scope = req.query.scope ?? "active";
    if (scope !== "active" && scope !== "inbox")
      reject("BAD_QUERY", "请选择 active 或 inbox。");
    const where =
      scope === "active"
        ? activeSql
        : activeSql + " AND attention = 'inbox' AND lifecycle = 'open'";
    const paged =
      prefix !== "/v2" ||
      req.query.limit !== undefined ||
      req.query.offset !== undefined;
    if (!paged && scope === "active") {
      res.json(bootstrap(db, mode, packageInfo.version));
    } else if (!paged) {
      res.json({
        ...head(db),
        mode,
        version: packageInfo.version,
        settings: settings(db),
        items: items(db, where),
        records: recordPage(db, { scope: "inbox", limit: 50, bodyLimit: 1200 }),
      });
    } else {
      const limit = integer(req.query.limit, 50);
      const offset = integer(req.query.offset);
      if (limit < 1 || limit > 200)
        reject("BAD_QUERY", "每页事项数量须为 1 至 200。");
      const rows = items(
        db,
        where + " ORDER BY sibling_rank, id LIMIT ? OFFSET ?",
        limit,
        offset,
      );
      const total = Number(
        db.prepare("SELECT count(*) AS n FROM items WHERE " + where).get()!.n,
      );
      res.json({
        ...head(db),
        mode,
        version: packageInfo.version,
        settings: settings(db),
        items: rows,
        childCounts:
          scope === "active"
            ? childCounts(
                db,
                rows.map(({ id }) => id),
              )
            : {},
        total,
        nextOffset: offset + rows.length < total ? offset + rows.length : null,
        ...(scope === "inbox"
          ? {
              records: recordPage(db, {
                scope: "inbox",
                offset,
                limit,
                bodyLimit: 1200,
              }),
            }
          : {}),
      });
    }
  });
  for (const action of writes) {
    routes.post("/" + action, (req, res) => {
      const result = runAgentCommand(db, action, req.body);
      res.locals.command = req.body.payload.kind;
      res.json({ ...result, preview: action === "preview" });
    });
  }
  return routes;
}

// The caller holds the workspace lock. A leftover socket cannot be live.
export async function startAgent(
  db: DatabaseSync,
  mode: Bootstrap["mode"],
  dataDir: string,
) {
  const path = agentSocketPath(dataDir);
  if (Buffer.byteLength(path) > 103)
    throw new Error(
      "The Agent socket path is too long. Use a shorter data directory.",
    );
  const owner = process.geteuid?.();
  const data = await stat(dataDir);
  if (data.uid !== owner || data.mode & 0o022)
    throw new Error(
      "The Agent data directory must be owned by the service user and writable by that user only.",
    );
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const privateDir = await lstat(directory);
  if (
    !privateDir.isDirectory() ||
    privateDir.uid !== owner ||
    privateDir.mode & 0o077
  )
    throw new Error(
      "The Agent socket directory must be private and owned by the service user.",
    );

  const stale = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (stale) {
    if (!stale.isSocket() || stale.uid !== owner)
      throw new Error("The Agent socket path is occupied by another file.");
    await unlink(path);
  }

  const app = express();
  app.set("env", "production");
  app.disable("x-powered-by");
  app.use(jsonRequests);
  app.use("/v2", agentRoutes(db, mode, "/v2"));
  app.use(notFound, formatError);
  const server = createServer(app);
  server.listen(path);
  await once(server, "listening");
  try {
    await chmod(path, 0o600);
  } catch (error) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  }
  return server;
}
