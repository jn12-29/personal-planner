import { z } from "zod";
import { changeLoadSchema, maxChangeGroups } from "./change-sets.ts";
import {
  idSchema,
  maxAgentActions,
  reversibleItemCommands,
} from "./commands.ts";
import { recordLinkSchema, reversibleRecordCommands } from "./records.ts";

const [create, update, move, finish, restore, wait, repeat, copy] =
  reversibleItemCommands;
const [recordCreate, recordUpdate, recordLink, recordLifecycle] =
  reversibleRecordCommands;
const text = z.string().trim().min(1).max(200);
const name = z.string().trim().min(1).max(16_500);
const reference = z.union([name, z.strictObject({ id: idSchema })]);
const aliasName = z.string().regex(/^[\p{L}\p{N}_-]{1,80}$/u);
const alias = aliasName.optional();
const item = { item: reference };
const record = { record: reference };
const refs = z
  .array(z.union([z.strictObject(item), z.strictObject(record)]))
  .max(100);

const action = z.discriminatedUnion("kind", [
  create.omit({ id: true, parentId: true }).extend({
    as: alias,
    parent: reference.nullable().optional(),
  }),
  update.omit({ id: true, base: true }).extend(item),
  move.omit({ id: true, parentId: true, beforeId: true }).extend({
    ...item,
    parent: reference.nullable().optional(),
    before: reference.nullable().optional(),
  }),
  finish.omit({ id: true }).extend(item),
  restore.omit({ id: true }).extend(item),
  wait.omit({ id: true }).extend(item),
  repeat.omit({ id: true }).extend(item),
  copy.omit({ id: true, newId: true }).extend({ ...item, as: alias }),
  recordCreate.omit({ id: true, links: true, refs: true }).extend({
    as: alias,
    links: z
      .array(
        recordLinkSchema.omit({ itemId: true }).extend({
          ...item,
          role: recordLinkSchema.shape.role.default("related"),
        }),
      )
      .max(100)
      .default([]),
    refs: refs.default([]),
  }),
  recordUpdate.omit({ id: true, base: true }).extend(record),
  recordLink.omit({ id: true, itemId: true }).extend({ ...record, ...item }),
  recordLifecycle.omit({ id: true }).extend(record),
]);
const actions = z.array(action).min(1).max(maxAgentActions);
const description = {
  title: text.optional(),
  reason: z.string().max(1200).default(""),
  refs: refs.default([]),
};
const intentDescription = {
  ...description,
  key: z.string().trim().min(1).max(160).optional(),
};
export const changeIntentLoadSchema = z.strictObject({
  id: idSchema,
  name: changeLoadSchema.shape.name,
  replace: changeLoadSchema.shape.replace,
  context: z
    .strictObject({
      epoch: idSchema,
      revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    })
    .optional(),
  intent: z.union([
    z.strictObject({ ...intentDescription, actions }),
    z
      .strictObject({
        ...intentDescription,
        groups: z
          .array(
            z.strictObject({
              ...description,
              as: alias,
              title: text,
              dependsOn: z.array(aliasName).max(maxChangeGroups).default([]),
              actions,
            }),
          )
          .min(1)
          .max(maxChangeGroups),
      })
      .refine(
        ({ groups }) =>
          groups.reduce((sum, group) => sum + group.actions.length, 0) <=
          maxAgentActions,
        {
          path: ["groups"],
          message: `An intent supports at most ${maxAgentActions} actions.`,
        },
      ),
  ]),
});

export type ChangeIntent = z.output<typeof action>;
export type IntentReference = z.output<typeof reference>;
