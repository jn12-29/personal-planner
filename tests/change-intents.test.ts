import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { loadChangeIntent } from "../server/change-intents.ts";
import { activeChangeSet, reviewChanges } from "../server/change-sets.ts";
import { getItem, head } from "../server/db.ts";
import { PlannerError } from "../server/errors.ts";
import { getRecord } from "../server/records.ts";
import { scenario } from "./helpers.ts";

test("Short intents compile names, dates, sources and cross-group aliases into reviewable changes", () => {
  const { db, create, send } = scenario();
  const project = create("论文");
  const target = create("阅读 / 校对", { parentId: project });
  const source = randomUUID();
  send({ kind: "recordCreate", id: source, body: "已完成第一稿" });
  const context = head(db);
  const request = {
    id: randomUUID(),
    name: "review.json",
    context,
    intent: {
      refs: [{ record: "已完成第一稿" }],
      groups: [
        {
          title: "安排论文工作",
          actions: [
            {
              kind: "update",
              item: "论文 / 阅读 / 校对",
              fields: { dueDate: "2026-12-08" },
            },
            {
              kind: "create",
              title: "读笔记",
              as: "阅读",
              parent: "论文",
              plannedDate: "2026-12-05",
            },
          ],
        },
        {
          title: "保存阅读提示",
          actions: [
            {
              kind: "recordCreate",
              body: "复核方法部分",
              links: [{ item: "$阅读" }],
            },
          ],
        },
      ],
    },
  };
  const staged = loadChangeIntent(db, request);
  const { file } = staged;
  const [work, notes] = file.groups;
  const [, reading] = work.actions;
  const [note] = notes.actions;
  assert.deepEqual(work.actions[0], {
    kind: "update",
    id: target,
    fields: { dueDate: "2026-12-08" },
    base: { dueDate: null },
  });
  assert.deepEqual(notes.dependsOn, [work.id]);
  assert.deepEqual(file.refs, [
    { type: "record", id: source, revision: context.revision },
  ]);
  assert.deepEqual(activeChangeSet(db), staged);
  assert.deepEqual(head(db), context);
  assert.equal(getItem(db, reading.id), null);
  assert.deepEqual(loadChangeIntent(db, request), staged);
  assert.throws(
    () => loadChangeIntent(db, { ...request, name: "another.json" }),
    (error) =>
      error instanceof PlannerError &&
      error.details.code === "COMMAND_ID_REUSED",
  );
  const result = reviewChanges(
    db,
    file.id,
    {
      clientId: randomUUID(),
      commandId: randomUUID(),
      epoch: context.epoch,
      baseRevision: context.revision,
      draftRevision: staged.draft.revision,
      selected: [notes.id],
    },
    true,
  );
  assert.ok(result.undoId);
  assert.equal(getItem(db, target)?.dueDate, "2026-12-08");
  assert.equal(getItem(db, reading.id)?.parentId, project);
  assert.equal(getItem(db, reading.id)?.plannedDate, "2026-12-05");
  assert.deepEqual(getRecord(db, note.id)?.links, [
    { itemId: reading.id, role: "related" },
  ]);
  assert.equal(loadChangeIntent(db, request).state, "applied");
  db.close();
});

test("Short intents identify ambiguous targets and reject stale or missing context", () => {
  const { db, create } = scenario();
  const first = create("复核", { parentId: create("甲") });
  create("复核", { parentId: create("乙") });
  const context = head(db);
  const intent = {
    actions: [{ kind: "move", item: "复核", attention: "next" }],
  };
  const submit = { id: randomUUID(), name: "open.json", intent };
  assert.throws(
    () => loadChangeIntent(db, { ...submit, context }),
    (error) =>
      error instanceof PlannerError &&
      error.details.code === "AMBIGUOUS_TARGET" &&
      error.details.actionIndex === 0 &&
      error.details.candidates
        ?.map(({ path }) => path)
        .sort()
        .join(",") === "乙 / 复核,甲 / 复核",
  );
  assert.throws(
    () => loadChangeIntent(db, submit),
    (error) =>
      error instanceof PlannerError &&
      error.details.code === "CONTEXT_REQUIRED",
  );
  const staged = loadChangeIntent(db, {
    ...submit,
    context,
    intent: { actions: [{ ...intent.actions[0], item: { id: first } }] },
  });
  assert.equal(staged.file.groups[0].actions[0].id, first);
  create("并发事项");
  assert.throws(
    () =>
      loadChangeIntent(db, {
        ...submit,
        id: randomUUID(),
        context,
        replace: true,
      }),
    (error) =>
      error instanceof PlannerError &&
      error.details.code === "REVISION_CHANGED",
  );
  assert.deepEqual(activeChangeSet(db), staged);
  const fresh = loadChangeIntent(db, {
    id: randomUUID(),
    name: "fresh.json",
    replace: true,
    intent: { actions: [{ kind: "create", title: "纯新增不需要快照" }] },
  });
  assert.equal(fresh.file.baseRevision, head(db).revision);
  assert.deepEqual(activeChangeSet(db), fresh);
  db.close();
});
