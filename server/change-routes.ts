import express from "express";
import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import { idSchema } from "../shared/commands.ts";
import { changePrepareSchema } from "../shared/change-intents.ts";
import {
  changeDraftSchema,
  changeFileSchema,
  changeLoadSchema,
  changeSelectionSchema,
  changeReviewSchema,
} from "../shared/change-sets.ts";
import { reject } from "./errors.ts";
import { prepareChangeFile } from "./change-intents.ts";
import {
  activeChangeSet,
  changeView,
  discardChanges,
  getChangeSet,
  loadChangeSet,
  reviewChanges,
  saveChangeDraft,
  syncChangeReview,
} from "./change-sets.ts";

export const changeSchemas = {
  changePrepare: z.toJSONSchema(changePrepareSchema, { io: "input" }),
  changeFile: z.toJSONSchema(changeFileSchema, { io: "input" }),
  changeLoad: z.toJSONSchema(changeLoadSchema, { io: "input" }),
  changeDraft: z.toJSONSchema(changeDraftSchema, { io: "input" }),
  changeSelection: z.toJSONSchema(changeSelectionSchema, { io: "input" }),
  changeReview: z.toJSONSchema(changeReviewSchema, { io: "input" }),
};

export function changeRoutes(db: DatabaseSync) {
  const router = express.Router();
  const id = (input: unknown) => {
    const parse = idSchema.safeParse(input);
    if (!parse.success) reject("BAD_QUERY", "变更文件 ID 无效。");
    return parse.data;
  };
  router.get("/changes/current", (_req, res) => {
    const active = activeChangeSet(db);
    res.json(
      active
        ? {
            id: active.file.id,
            name: active.name,
            title: active.file.title,
            draftRevision: active.draft.revision,
            loadedAt: active.loadedAt,
            url: "/?changes=" + active.file.id,
          }
        : null,
    );
  });
  router.get("/changes/:id", (req, res) =>
    res.json(changeView(db, getChangeSet(db, id(req.params.id)))),
  );
  router.post("/changes/prepare", (req, res) =>
    res.json(prepareChangeFile(db, req.body)),
  );
  router.post("/changes/load", (req, res) => {
    const set = loadChangeSet(db, req.body);
    res.locals.command = "changesLoad";
    res.json(changeView(db, set));
  });
  router.post("/changes/:id/draft", (req, res) =>
    res.json(saveChangeDraft(db, id(req.params.id), req.body)),
  );
  router.post("/changes/:id/preview", (req, res) =>
    res.json(reviewChanges(db, id(req.params.id), req.body, false)),
  );
  router.post("/changes/:id/apply", (req, res) => {
    const result = reviewChanges(db, id(req.params.id), req.body, true);
    res.locals.command = "changesApply";
    res.json(result);
  });
  router.post("/changes/:id/review", (req, res) => {
    const result = syncChangeReview(db, id(req.params.id), req.body);
    if (result.applied) res.locals.command = "changesApply";
    res.json(result);
  });
  router.post("/changes/:id/discard", (req, res) => {
    if (!Number.isSafeInteger(req.body?.draftRevision))
      reject("INVALID_DRAFT", "缺少草稿修订。");
    res.json(
      changeView(
        db,
        discardChanges(db, id(req.params.id), req.body.draftRevision),
      ),
    );
  });
  return router;
}
