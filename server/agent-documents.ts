import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  agentDocumentNameSchema,
  agentDocumentUpdateSchema,
  type AgentDocument,
  type AgentDocumentName,
} from "../shared/agent-documents.ts";
import { head } from "./db.ts";
import { conflict, PlannerError } from "./errors.ts";

const defaults: Record<AgentDocumentName, string> = {
  "AGENTS.md": readFileSync(
    new URL("../cli/agent-workspace/AGENTS.md", import.meta.url),
    "utf8",
  ),
  "MEMORY.md": "# Personal Planner 备忘录\n",
};

export const agentDocumentsSchema = z.partialRecord(
  agentDocumentNameSchema,
  z.string(),
);

export function getAgentDocument(
  db: DatabaseSync,
  name: AgentDocumentName,
): AgentDocument {
  const row = db
    .prepare("SELECT body, version FROM agent_documents WHERE name = ?")
    .get(name);
  return row
    ? { name, body: String(row.body), version: String(row.version) }
    : { name, body: defaults[name], version: head(db).epoch };
}

export function agentDocumentName(value: unknown) {
  const parsed = agentDocumentNameSchema.safeParse(value);
  if (!parsed.success)
    throw new PlannerError(404, "NOT_FOUND", "找不到该 Agent 文件。");
  return parsed.data;
}

export function putAgentDocument(
  db: DatabaseSync,
  name: AgentDocumentName,
  body: string,
): AgentDocument {
  const version = randomUUID();
  db.prepare(
    `INSERT INTO agent_documents(name, body, version) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET body = excluded.body, version = excluded.version`,
  ).run(name, body, version);
  return { name, body, version };
}

export function updateAgentDocument(
  db: DatabaseSync,
  name: AgentDocumentName,
  update: z.infer<typeof agentDocumentUpdateSchema>,
): AgentDocument {
  const current = getAgentDocument(db, name);
  if (current.body === update.body) return current;
  if (current.version !== update.version)
    conflict("AGENT_DOCUMENT_CHANGED", "此文件已在别处更新。请查看最新版本。");
  return putAgentDocument(db, name, update.body);
}

export function exportedAgentDocuments(db: DatabaseSync) {
  return Object.fromEntries(
    db
      .prepare("SELECT name, body FROM agent_documents ORDER BY name")
      .all()
      .map(({ name, body }) => [String(name), String(body)]),
  );
}
