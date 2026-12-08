import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Payload } from "../shared/commands.ts";
import { runCommand } from "../server/commands.ts";
import { agentSocketPath } from "../server/config.js";
import { head, migrate, openDatabase } from "../server/db.ts";

export const moment = new Date("2026-12-01T09:30:00.000Z");

const performanceBudgetMultiplier = Number(
  process.env.PLANNER_PERF_BUDGET_MULTIPLIER ?? 1,
);
export const performanceBudgetMs = (milliseconds: number) =>
  milliseconds * performanceBudgetMultiplier;

export function scenario(db = openDatabase(":memory:")) {
  migrate(db);
  const client = randomUUID();
  const send = (
    payload: Payload,
    options: {
      clientId?: string;
      commandId?: string;
      baseRevision?: number;
      epoch?: string;
      now?: Date;
    } = {},
  ) => {
    const current = head(db);
    return runCommand(
      db,
      {
        commandId: options.commandId ?? randomUUID(),
        clientId: options.clientId ?? client,
        epoch: options.epoch ?? current.epoch,
        baseRevision: options.baseRevision ?? current.revision,
        payload,
      },
      options.now ?? moment,
    );
  };
  const create = (
    title: string,
    extra: Partial<Extract<Payload, { kind: "create" }>> = {},
  ) => {
    const id = extra.id ?? randomUUID();
    send({ kind: "create", id, title, ...extra });
    return id;
  };
  return { db, client, send, create };
}

export async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), "xu-test-"));
  return {
    directory,
    dataDir: join(directory, "data"),
    backupDir: join(directory, "backups"),
    dispose: () => rm(directory, { force: true, recursive: true }),
  };
}

export function plannerTestEnv(directory: string) {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^PLANNER_(SERVER$|AUTH_|CF_|BEARER_|BASIC_)/.test(key),
      ),
    ),
    XDG_CONFIG_HOME: directory,
  };
}

export async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address()!;
  const closed = once(server, "close");
  server.close();
  await closed;
  if (typeof address === "string") throw new Error("Expected a TCP address");
  return address.port;
}

export function agentRequest(dataDir: string, path: string, body?: object) {
  return new Promise<{ status: number; data: unknown }>((resolve, reject) => {
    const req = request(
      {
        socketPath: agentSocketPath(dataDir),
        path: "/api/agent" + path,
        method: body ? "POST" : "GET",
        headers: body ? { "Content-Type": "application/json" } : {},
      },
      async (res) => {
        try {
          let raw = "";
          res.setEncoding("utf8");
          for await (const chunk of res) raw += chunk;
          resolve({ status: res.statusCode!, data: JSON.parse(raw) });
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("error", reject).end(body && JSON.stringify(body));
  });
}
