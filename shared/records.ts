import { z } from "zod";
import { validDate } from "./dates.ts";

const id = z.uuid();
const day = z.string().refine(validDate);
const recordText = z
  .string()
  .max(100_000)
  .refine((value) => value.trim().length > 0, "请输入记录正文。");

export const recordLinkSchema = z.strictObject({
  itemId: id,
  role: z.enum(["related", "source"]),
});
export type RecordLink = z.output<typeof recordLinkSchema>;
const recordLinks = z.array(recordLinkSchema).max(100);

export function sameRecordLinks(left: RecordLink[], right: RecordLink[]) {
  const key = ({ itemId, role }: RecordLink) => itemId + ":" + role;
  return (
    left.length === right.length &&
    left.map(key).sort().join() === right.map(key).sort().join()
  );
}
export const recordSourceSchema = z.strictObject({
  type: z.enum(["item", "record"]),
  id,
  revision: z.number().int().nonnegative(),
});
const period = z
  .strictObject({ from: day, to: day })
  .refine(({ from, to }) => from <= to);
const fields = z.strictObject({
  body: recordText.optional(),
  occurredOn: day.nullable().optional(),
  triaged: z.boolean().optional(),
  remindOnHome: z.boolean().optional(),
  links: recordLinks.optional(),
});
export const recordSchema = z.strictObject({
  id,
  body: recordText,
  occurredOn: day.nullable(),
  triaged: z.boolean(),
  remindOnHome: z.boolean().default(false),
  source: z.enum(["user", "agent"]),
  refs: z.array(recordSourceSchema).max(100),
  reviewPeriod: period.nullable(),
  links: recordLinks,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  deletedAt: z.iso.datetime().nullable(),
  revision: z.number().int().nonnegative(),
});
export type PlannerRecord = z.output<typeof recordSchema>;

export const reversibleRecordCommands = [
  z.strictObject({
    kind: z.literal("recordCreate"),
    id,
    body: recordText,
    occurredOn: day.nullable().default(null),
    triaged: z.boolean().default(true),
    remindOnHome: z.boolean().optional(),
    links: recordLinks.default([]),
    refs: z.array(recordSourceSchema).max(100).default([]),
    reviewPeriod: period.nullable().default(null),
  }),
  z.strictObject({ kind: z.literal("recordUpdate"), id, fields, base: fields }),
  z.strictObject({
    kind: z.literal("recordLink"),
    id,
    itemId: id,
    role: recordLinkSchema.shape.role.nullable(),
  }),
  z.strictObject({ kind: z.enum(["recordTrash", "recordRestore"]), id }),
] as const;

export const recordCommandSchema = z.union([
  ...reversibleRecordCommands,
  z.strictObject({ kind: z.literal("recordPermanent"), id }),
]);
export type RecordCommand = z.output<typeof recordCommandSchema>;

export const recordEditable = [
  "body",
  "occurredOn",
  "triaged",
  "remindOnHome",
  "links",
] as const;
export const recordScopes = ["active", "inbox", "home", "trash"] as const;
export const recordScopeSchema = z.enum(recordScopes);
export type RecordScope = z.output<typeof recordScopeSchema>;
