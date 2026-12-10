import { editProposal, withdrawProposal } from "./change-proposals.ts";
import express from "express";
import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import { idSchema } from "../shared/commands.ts";
import { changeIntentLoadSchema } from "../shared/change-intents.ts";
import {
  changeDraftSchema,
  changeSelectionSchema,
  changeReviewSchema,
  editKeySchema,
  editValueSchema,
} from "../shared/change-sets.ts";
import { reject } from "./errors.ts";
import { transaction, head } from "./db.ts";
import { loadChangeIntent } from "./change-intents.ts";
import {
  contentId,
  openBatches,
  overlay,
  pendingGroups,
  getChangeSet,
  checkEpoch,
  checkRevision,
  overlayRevision,
} from "./change-overlay.ts";
import {
  changeView,
  discardChanges,
  reviewChanges,
  syncChangeReview,
} from "./change-sets.ts";

const batchVersion = z.strictObject({
  epoch: idSchema,
  revision: changeDraftSchema.shape.revision,
});
const selector = batchVersion.extend({
  group: idSchema.optional(),
  action: z.number().int().nonnegative().optional(),
});
const patchSchema = selector.extend({
  fields: z
    .partialRecord(editKeySchema, editValueSchema)
    .refine((values) => Object.keys(values).length > 0),
});
export const changeSchemas = {
  changeIntentLoad: z.toJSONSchema(changeIntentLoadSchema, { io: "input" }),
  changeSelection: z.toJSONSchema(changeSelectionSchema, { io: "input" }),
  changeReview: z.toJSONSchema(changeReviewSchema, { io: "input" }),
  changeEdit: z.toJSONSchema(patchSchema, { io: "input" }),
  changeWithdraw: z.toJSONSchema(selector, { io: "input" }),
  changeDiscard: z.toJSONSchema(batchVersion, { io: "input" }),
};

export function changeRoutes(db: DatabaseSync) {
  const router = express.Router();
  router.get("/changes", (_req, res) => {
    const batches = openBatches(db);
    const ids = new Set(
      batches.flatMap((b) =>
        pendingGroups(b).flatMap((g) => g.actions.map(contentId)),
      ),
    );
    res.json({
      ...head(db),
      reviewRevision: overlayRevision(db),
      count: ids.size,
      batches: batches.map((b) => ({
        id: b.file.id,
        title: b.file.title,
        revision: b.draft.revision,
        groups: pendingGroups(b).map((g) => g.id),
      })),
    });
  });
  router.get("/changes/pending", (_req, res) =>
    res.json(changeView(db, overlay(db))),
  );
  router.get("/changes/reviews/:id", (req, res) => {
    const stored = getChangeSet(db, req.params.id);
    res.json(changeView(db, stored.state === "open" ? overlay(db) : stored));
  });
  router.get("/changes/:id", (req, res) =>
    res.json(changeView(db, getChangeSet(db, req.params.id))),
  );
  router.post("/changes/load", (req, res) => {
    const set = transaction(db, () => loadChangeIntent(db, req.body));
    res.locals.command = "changesLoad";
    res.json(changeView(db, set));
  });
  for (const method of ["preview", "apply"] as const) {
    router.post("/changes/" + method, (req, res) => {
      const result = transaction(db, () =>
        reviewChanges(db, req.body, method === "apply"),
      );
      if (method === "apply") res.locals.command = "changesApply";
      res.json(result);
    });
  }
  router.post("/changes/review", (req, res) => {
    const result = transaction(db, () => syncChangeReview(db, req.body));
    if (result.applied) res.locals.command = "changesApply";
    res.json(result);
  });
  router.post("/changes/content/:id/edit", (req, res) => {
    const parse = patchSchema.safeParse(req.body);
    if (!parse.success) reject("INVALID_INTENT", "请提供修订和待修改字段。");
    const { revision, fields, ...selector } = parse.data;
    checkEpoch(db, selector.epoch);
    res.json(
      transaction(db, () =>
        editProposal(db, req.params.id, selector, fields, revision),
      ),
    );
  });
  router.post("/changes/content/:id/withdraw", (req, res) => {
    const parsed = selector.safeParse(req.body);
    if (!parsed.success) reject("CHANGE_SELECTION", "请指定内容及其修订。");
    checkEpoch(db, parsed.data.epoch);
    res.json(
      transaction(db, () =>
        withdrawProposal(db, req.params.id, parsed.data, parsed.data.revision),
      ),
    );
  });
  router.post("/changes/groups/discard", (req, res) => {
    const parse = z
      .strictObject({
        epoch: idSchema,
        revision: changeDraftSchema.shape.revision,
        groups: z.array(idSchema).min(1),
        edits: changeDraftSchema.shape.edits.default([]),
      })
      .safeParse(req.body);
    if (!parse.success) reject("CHANGE_SELECTION", "请提供待撤回变更和修订。");
    checkEpoch(db, parse.data.epoch);
    res.json(
      transaction(db, () =>
        discardChanges(
          db,
          parse.data.groups,
          parse.data.revision,
          parse.data.edits,
        ),
      ),
    );
  });
  router.post("/changes/:id/discard", (req, res) => {
    const parsed = batchVersion.safeParse(req.body);
    if (!parsed.success)
      reject("CHANGE_SELECTION", "请提供批次的上下文和修订。");
    res.json(
      transaction(db, () => {
        checkEpoch(db, parsed.data.epoch);
        const set = getChangeSet(db, req.params.id);
        checkRevision(set.draft.revision, parsed.data.revision);
        return discardChanges(
          db,
          pendingGroups(set).map((g) => g.id),
          overlayRevision(db),
        );
      }),
    );
  });
  return router;
}
