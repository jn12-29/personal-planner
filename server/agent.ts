import { once } from "node:events";
import { chmod, lstat, mkdir, stat, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import express from "express";
import { z } from "zod";
import packageInfo from "../package.json" with { type: "json" };
import { agentBatchSchema, agentUndoSchema } from "../shared/commands.ts";
import { productName, type Bootstrap } from "../shared/model.ts";
import { runAgentCommand } from "./commands.ts";
import { agentSocketPath } from "./config.js";
import { activeSql, head, items, settings } from "./db.ts";
import { reject } from "./errors.ts";
import { formatError, jsonRequests, notFound } from "./http-json.ts";
import { plannerReads } from "./planner-reads.ts";
import { bootstrap } from "./queries.ts";

const writes = ["preview", "apply", "undo"] as const;

function dispatcher(db: DatabaseSync, mode: Bootstrap["mode"]) {
  const routes = express.Router();
  routes.use(jsonRequests);
  routes.use(plannerReads(db));
  routes.get("/describe", (_req, res) =>
    res.json({
      apiVersion: 1,
      product: productName,
      mode,
      guide: "docs/AGENT_GUIDE.md",
      reads: [
        "/v1/workspace?scope=active|inbox",
        "/v1/items/:id",
        "/v1/search?q=&scope=active|history|trash&offset=0",
        "/v1/review?days=7|30",
        "/v1/agent-activity?offset=0",
      ],
      writes: {
        preview: { path: "/v1/preview", schema: "batch" },
        apply: { path: "/v1/apply", schema: "batch" },
        undo: { path: "/v1/undo", schema: "undo" },
      },
      schemas: {
        batch: z.toJSONSchema(agentBatchSchema, { io: "input" }),
        undo: z.toJSONSchema(agentUndoSchema, { io: "input" }),
      },
    }),
  );
  routes.get("/workspace", (req, res) => {
    const scope = req.query.scope ?? "active";
    if (scope === "active") {
      res.json(bootstrap(db, mode, packageInfo.version));
    } else if (scope === "inbox") {
      res.json({
        ...head(db),
        mode,
        version: packageInfo.version,
        settings: settings(db),
        items: items(
          db,
          activeSql + " AND attention = 'inbox' AND lifecycle = 'open'",
        ),
      });
    } else {
      reject("BAD_QUERY", "请选择 active 或 inbox。");
    }
  });
  for (const action of writes) {
    routes.post("/" + action, (req, res) => {
      const result = runAgentCommand(db, action, req.body);
      res.json({ ...result, preview: action === "preview" });
    });
  }
  const app = express();
  app.set("env", "production");
  app.disable("x-powered-by");
  app.use("/v1", routes);
  app.use(notFound, formatError);
  return app;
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

  const server = createServer(dispatcher(db, mode));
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
