import { z } from "zod";

export const agentDocumentNameSchema = z.enum(["AGENTS.md", "MEMORY.md"]);
export type AgentDocumentName = z.infer<typeof agentDocumentNameSchema>;

export const agentDocumentUpdateSchema = z.strictObject({
  body: z.string(),
  version: z.uuid(),
});

export interface AgentDocument {
  name: AgentDocumentName;
  body: string;
  version: string;
}
