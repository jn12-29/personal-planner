import { z } from "zod";
import { attentions, periods } from "./model.ts";
import { validDate, validTimezone } from "./dates.ts";
import { treeSortRules } from "./tree-order.ts";
import {
  recordCommandSchema,
  recordLinkSchema,
  reversibleRecordCommands,
} from "./records.ts";

export const idSchema = z.uuid();
export const maxAgentActions = 200;
const title = z
  .string()
  .trim()
  .refine(
    (value) => value.length > 0 && Array.from(value).length <= 500,
    "标题需为 1 至 500 个字符。",
  );
const notes = z.string().max(100_000, "备注不能超过 100,000 个字符。");
const date = z.string().refine(validDate, "请输入有效日期。").nullable();
const timezone = z.string().max(100).refine(validTimezone, "请选择有效时区。");
const attention = z.enum(attentions);
const recurrence = z.strictObject({
  period: z.enum(periods),
  interval: z.number().int().min(1).max(999),
  endDate: date,
});
const fields = z.strictObject({
  title: title.optional(),
  notes: notes.optional(),
  plannedDate: date.optional(),
  dueDate: date.optional(),
  followupDate: date.optional(),
});
const restorePolicy = z.enum(["ancestors", "root"]);
const repeatPolicy = z.enum(["skip", "stop"]);
const update = z.strictObject({
  kind: z.literal("update"),
  id: idSchema,
  fields,
  base: fields,
});
const move = z.strictObject({
  kind: z.literal("move"),
  id: idSchema,
  parentId: idSchema.nullable().optional(),
  attention: attention.optional(),
  order: z.enum(["tree", "attention"]).optional(),
  beforeId: idSchema.nullable().optional(),
});
const finish = z.strictObject({
  kind: z.enum(["complete", "cancel", "trash"]),
  id: idSchema,
  branch: z.boolean().optional(),
  repeatPolicy: repeatPolicy.optional(),
});
const restore = z.strictObject({
  kind: z.literal("restore"),
  id: idSchema,
  restorePolicy: restorePolicy.optional(),
  independent: z.boolean().optional(),
});

export const reversibleItemCommands = [
  z.strictObject({
    kind: z.literal("create"),
    id: idSchema,
    title,
    notes: notes.default(""),
    parentId: idSchema.nullable().default(null),
    attention: attention.optional(),
    plannedDate: date.optional(),
    dueDate: date.optional(),
  }),
  update,
  move,
  finish,
  restore,
  z.strictObject({ kind: z.enum(["wait", "resume"]), id: idSchema }),
  z.strictObject({
    kind: z.literal("repeat"),
    id: idSchema,
    rule: recurrence.nullable(),
  }),
  z.strictObject({
    kind: z.literal("copy"),
    id: idSchema,
    newId: idSchema,
    subtree: z.boolean(),
  }),
] as const;

export const singleCommandSchema = z.union([
  ...reversibleItemCommands,
  z.strictObject({ kind: z.literal("permanent"), id: idSchema.nullable() }),
]);

const agentUndo = z.strictObject({
  kind: z.literal("agentUndo"),
  targetId: idSchema,
});

const batchAction = z.union([
  move.omit({ id: true, beforeId: true, order: true }),
  finish.omit({ id: true }),
  restore.omit({ id: true }),
]);

export const payloadSchema = z.union([
  singleCommandSchema,
  recordCommandSchema,
  z.strictObject({
    kind: z.literal("sortTree"),
    parentId: idSchema.nullable(),
    rule: z.enum(treeSortRules),
  }),
  z.strictObject({
    kind: z.literal("recordOrganize"),
    id: idSchema,
    create: z.array(reversibleItemCommands[0]).max(30),
    links: z.array(recordLinkSchema).max(30),
  }),
  z.strictObject({
    kind: z.literal("bulk"),
    ids: z
      .array(idSchema)
      .min(1)
      .max(5000)
      .transform((ids) => [...new Set(ids)]),
    action: batchAction,
    confirmedIds: z.array(idSchema).max(5000).optional(),
  }),
  z.strictObject({
    kind: z.literal("settings"),
    theme: z.enum(["system", "light", "dark"]).optional(),
    timezone: timezone.optional(),
    initialize: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.enum(["undo", "redo"]), targetId: idSchema }),
  agentUndo,
]);

const commandIdentity = z.strictObject({
  clientId: idSchema,
  commandId: idSchema,
  epoch: idSchema,
  baseRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

export const envelopeSchema = commandIdentity.extend({
  payload: payloadSchema,
});

export const agentActionSchema = z.union([
  ...reversibleItemCommands,
  ...reversibleRecordCommands,
]);

export const agentBatchSchema = commandIdentity.extend({
  payload: z.strictObject({
    kind: z.literal("agentBatch"),
    summary: z.string().trim().min(1).max(200),
    actions: z.array(agentActionSchema).min(1).max(maxAgentActions),
  }),
});

export const agentUndoSchema = commandIdentity.extend({
  payload: agentUndo,
});

export type Envelope = z.output<typeof envelopeSchema>;
export type Payload = z.input<typeof payloadSchema>;
export type ParsedPayload = z.output<typeof payloadSchema>;
export type SingleCommand = z.output<typeof singleCommandSchema>;
