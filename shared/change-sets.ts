import { z } from "zod";
import { agentActionSchema, idSchema } from "./commands.ts";
import { recordSourceSchema } from "./records.ts";

const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const summary = z.string().trim().min(1).max(200);
const reason = z.string().max(1200);
export const changeFileSchema = z.strictObject({
  format: z.literal("personal-planner.changes"),
  version: z.literal(1),
  id: idSchema,
  epoch: idSchema,
  baseRevision: revision,
  title: summary.default("工作区变更"),
  reason: reason.default(""),
  refs: z.array(recordSourceSchema).max(100).default([]),
  groups: z
    .array(
      z.strictObject({
        id: idSchema,
        title: summary,
        reason: reason.default(""),
        dependsOn: z.array(idSchema).max(20).default([]),
        actions: z.array(agentActionSchema).min(1).max(100),
      }),
    )
    .min(1)
    .max(20),
});
export const changeLoadSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine((value) => !/[\\/\x00-\x1f]/.test(value)),
  file: changeFileSchema,
  replace: z.boolean().default(false),
});
export const editValueSchema = z.union([
  z.string().max(100_000),
  z.boolean(),
  z.number().finite(),
  z.null(),
]);
export const editKeys = [
  "title",
  "notes",
  "attention",
  "parentId",
  "plannedDate",
  "dueDate",
  "followupDate",
  "body",
  "occurredOn",
  "triaged",
  "role",
  "period",
  "interval",
  "endDate",
  "beforeId",
  "order",
  "branch",
  "repeatPolicy",
  "restorePolicy",
  "independent",
  "subtree",
] as const;
export const editKeySchema = z.enum(editKeys);
const edit = z
  .strictObject({
    groupId: idSchema,
    action: z.number().int().min(0).max(99),
    key: editKeySchema,
    value: editValueSchema.optional(),
    keep: z.boolean().optional(),
  })
  .refine((value) => value.keep === true || value.value !== undefined);
export const changeDraftSchema = z.strictObject({
  revision: revision,
  selected: z.array(idSchema).max(20),
  edits: z.array(edit).max(1000),
});
export const changeSelectionSchema = z.strictObject({
  selected: z.array(idSchema).min(1).max(20),
  clientId: idSchema,
  commandId: idSchema,
  epoch: idSchema,
  baseRevision: revision,
  draftRevision: revision,
});
export const changeSetSchema = z.strictObject({
  name: z.string(),
  file: changeFileSchema,
  loadedAt: z.iso.datetime(),
  state: z.enum(["open", "applied", "discarded", "undone"]),
  draft: changeDraftSchema,
  before: z.record(
    idSchema,
    z.array(
      z.strictObject({
        type: z.enum(["item", "record"]),
        id: idSchema,
        value: z.unknown(),
      }),
    ),
  ),
  execution: z
    .strictObject({
      identity: changeSelectionSchema,
      groups: z.array(idSchema),
      skipped: z.array(idSchema),
      actions: z.array(agentActionSchema),
      undoId: idSchema,
      editedGroups: z.array(idSchema),
    })
    .nullable(),
});
export type ChangeFile = z.output<typeof changeFileSchema>;
export type ChangeGroup = ChangeFile["groups"][number];
export type ChangeDraft = z.output<typeof changeDraftSchema>;
export type ChangeSet = z.output<typeof changeSetSchema>;
export type ChangeEdit = ChangeDraft["edits"][number];
export type EditKey = ChangeEdit["key"];
export type EditValue = z.output<typeof editValueSchema>;
export type ChangeSelection = z.output<typeof changeSelectionSchema>;
export type AgentAction = z.output<typeof agentActionSchema>;

export interface ChangeDifference {
  type: "item" | "record";
  id: string;
  title: string;
  fields: { field: string; before: string; after: string }[];
}
export interface ChangeField {
  key: EditKey;
  original: EditValue;
  current: EditValue;
  canKeep: boolean;
  options?: EditValue[];
}

export function riskyChange(group: ChangeGroup) {
  return group.actions.some((action) =>
    ["cancel", "trash", "repeat", "recordTrash"].includes(action.kind),
  );
}
export const editableKeys = (action: AgentAction): readonly EditKey[] => {
  switch (action.kind) {
    case "create":
      return [
        "title",
        "notes",
        "parentId",
        "attention",
        "plannedDate",
        "dueDate",
      ];
    case "update":
      return [
        "title",
        "notes",
        "plannedDate",
        "dueDate",
        "followupDate",
      ].filter((key) => key in action.fields) as EditKey[];
    case "move":
      return ["parentId", "attention", "beforeId", "order"];
    case "recordCreate":
      return ["body", "occurredOn", "triaged"];
    case "recordUpdate":
      return ["body", "occurredOn", "triaged"].filter(
        (key) => key in action.fields,
      ) as EditKey[];
    case "recordLink":
      return ["role"];
    case "repeat":
      return ["period", "interval", "endDate"];
    case "complete":
    case "cancel":
    case "trash":
      return ["branch", "repeatPolicy"];
    case "restore":
      return ["restorePolicy", "independent"];
    case "copy":
      return ["subtree"];
    default:
      return [];
  }
};
