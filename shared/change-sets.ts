import { z } from "zod";
import { agentActionSchema, idSchema } from "./commands.ts";
import {
  recordEditable,
  recordLinkSchema,
  recordSourceSchema,
} from "./records.ts";
import type { CommandError, CommandResult } from "./model.ts";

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
  refs: z.array(recordSourceSchema).default([]),
  groups: z
    .array(
      z.strictObject({
        id: idSchema,
        title: summary,
        reason: reason.default(""),
        batchReason: reason.optional(),
        refs: z.array(recordSourceSchema).optional(),
        dependsOn: z.array(idSchema).default([]),
        explicitDependencies: z.array(idSchema).optional(),
        actions: z.array(agentActionSchema).min(1),
      }),
    )
    .min(1),
});
export const changeLoadSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine((value) => !/[\\/\x00-\x1f]/.test(value)),
  file: changeFileSchema,
  replace: z
    .strictObject({ id: idSchema, epoch: idSchema, revision })
    .optional(),
});
export const editValueSchema = z.union([
  z.string().max(100_000),
  z.boolean(),
  z.number().finite(),
  z.null(),
  z.array(recordLinkSchema).max(100),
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
  "remindOnHome",
  "role",
  "itemId",
  "links",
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
    action: z.number().int().nonnegative(),
    contentId: idSchema.optional(),
    key: editKeySchema,
    value: editValueSchema.optional(),
    keep: z.boolean().optional(),
    confirmedBase: editValueSchema.optional(),
  })
  .refine((value) => value.keep === true || value.value !== undefined);
export const changeDraftSchema = z.strictObject({
  revision: revision,
  selected: z.array(idSchema),
  edits: z.array(edit),
});
export const changeSelectionSchema = z.strictObject({
  selected: z.array(idSchema).min(1),
  clientId: idSchema,
  commandId: idSchema,
  epoch: idSchema,
  baseRevision: revision,
  draftRevision: revision,
});
export const changeReviewSchema = changeSelectionSchema.extend({
  selected: changeDraftSchema.shape.selected,
  edits: changeDraftSchema.shape.edits,
  submit: z.boolean(),
});
export const changeSetSchema = z.strictObject({
  name: z.string(),
  resolvedBy: z.record(idSchema, idSchema).optional(),
  remaining: z.array(idSchema).optional(),
  approval: z.literal(true).optional(),
  loadHash: z.string().optional(),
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
      commandBaseRevision: revision.optional(),
      submittedDraftRevision: revision.optional(),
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
export type ChangeReviewRequest = z.output<typeof changeReviewSchema>;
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
  base?: EditValue;
}

export interface ChangePreview extends CommandResult {
  identity: ChangeSelection;
  selected: string[];
  required: string[];
  changes: ChangeDifference[];
  baseRevision: number;
  draftRevision: number;
  dependencies: { groupId: string; requires: string[] }[];
}

export interface ChangeReviewResponse {
  draft: ChangeDraft;
  preview?: ChangePreview;
  applied?: CommandResult;
  appliedGroups?: number;
  error?: CommandError;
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
      return [...recordEditable];
    case "recordUpdate":
      return recordEditable.filter((key) => key in action.fields);
    case "recordLink":
      return ["itemId", "role"];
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
