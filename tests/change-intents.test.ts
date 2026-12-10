import {
  openBatches,
  overlay,
  overlayRevision,
} from "../server/change-overlay.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { loadChangeIntent } from "../server/change-intents.ts";
import { reviewChanges, saveChangeDraft } from "../server/change-sets.ts";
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
  assert.deepEqual(openBatches(db)[0], staged);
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
    {
      clientId: randomUUID(),
      commandId: randomUUID(),
      epoch: context.epoch,
      baseRevision: context.revision,
      draftRevision: overlayRevision(db),
      selected: [work.id, notes.id],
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
        replace: { id: staged.file.id, epoch: context.epoch, revision: 0 },
      }),
    (error) =>
      error instanceof PlannerError &&
      error.details.code === "REVISION_CHANGED",
  );
  assert.deepEqual(openBatches(db)[0], staged);
  const fresh = loadChangeIntent(db, {
    id: randomUUID(),
    name: "fresh.json",
    replace: { id: staged.file.id, epoch: context.epoch, revision: 0 },
    intent: { actions: [{ kind: "create", title: "纯新增不需要快照" }] },
  });
  assert.equal(fresh.file.baseRevision, head(db).revision);
  assert.deepEqual(openBatches(db)[0], fresh);
  db.close();
});

test("Intent dependencies run in order and sequential field edits preserve conflict detection", () => {
  const { db, create, send } = scenario();
  const item = create("主题");
  const record = randomUUID();
  send({ kind: "recordCreate", id: record, body: "草稿" });
  const context = head(db);
  const groups = [
    {
      as: "finish",
      title: "第二步",
      dependsOn: ["setup"],
      actions: [
        { kind: "update", item: { id: item }, fields: { title: "定稿" } },
        {
          kind: "recordUpdate",
          record: { id: record },
          fields: { body: "最终观察" },
        },
      ],
    },
    {
      as: "setup",
      title: "第一步",
      actions: [
        { kind: "update", item: { id: item }, fields: { title: "初步更新" } },
        {
          kind: "recordUpdate",
          record: { id: record },
          fields: { body: "初步观察" },
        },
      ],
    },
  ];
  const request = { id: randomUUID(), name: "sequence.json", context };
  for (const name of ["finish", "missing"]) {
    assert.throws(
      () =>
        loadChangeIntent(db, {
          ...request,
          intent: { groups: [groups[0], { ...groups[1], dependsOn: [name] }] },
        }),
      (error) =>
        error instanceof PlannerError &&
        error.details.code === "CHANGE_DEPENDENCY",
    );
  }
  const staged = loadChangeIntent(db, { ...request, intent: { groups } });
  const [setup, finish] = staged.file.groups;
  assert.deepEqual(finish.dependsOn, [setup.id]);
  const draft = saveChangeDraft(db, {
    revision: overlayRevision(db),
    selected: [finish.id],
    edits: [
      {
        groupId: setup.id,
        action: 0,
        key: "title",
        value: "人工修改的中间标题",
      },
    ],
  });
  const identity = {
    epoch: context.epoch,
    baseRevision: context.revision,
    clientId: randomUUID(),
    commandId: randomUUID(),
    draftRevision: draft.revision,
    selected: [finish.id],
  };
  const preview = reviewChanges(db, identity, false);
  assert.ok("required" in preview);
  assert.deepEqual(preview.required, [setup.id]);
  assert.equal(preview.patch.items[0].title, "定稿");
  assert.equal(preview.patch.records?.[0].body, "最终观察");
  assert.equal(getItem(db, item)?.title, "主题");
  send({
    kind: "update",
    id: item,
    fields: { title: "其他设备" },
    base: { title: "主题" },
  });
  assert.throws(
    () => reviewChanges(db, preview.identity, true),
    (error) =>
      error instanceof PlannerError && error.details.code === "FIELD_CONFLICT",
  );
  const confirmed = saveChangeDraft(db, {
    ...draft,
    edits: [{ ...draft.edits[0], confirmedBase: "其他设备" }],
  });
  const applied = reviewChanges(
    db,
    {
      ...preview.identity,
      draftRevision: confirmed.revision,
      baseRevision: head(db).revision,
    },
    true,
  );
  assert.ok(applied.undoId);
  assert.equal(getItem(db, item)?.title, "定稿");
  assert.equal(getRecord(db, record)?.body, "最终观察");
  db.close();
});

test("Large keyed intents can be edited, applied, retried and undone", () => {
  const { db, create, send } = scenario();
  const refs = Array.from({ length: 101 }, (_, index) => ({
    item: { id: create("依据 " + index) },
  }));
  const actions = Array.from({ length: 242 }, (_, index) => ({
    kind: "create",
    title: "大批量事项 " + index,
    plannedDate: "2026-12-07",
    dueDate: "2026-12-09",
  }));
  const first = {
    as: "first",
    title: "首组",
    actions: actions.slice(0, 201),
    refs,
  };
  const groups = [
    first,
    ...actions.slice(201).map((action, index) => ({
      as: "group-" + index,
      title: "分组 " + index,
      actions: [action],
    })),
  ];
  const finalGroup = groups.at(-1)!;
  const request = {
    id: randomUUID(),
    name: "batch.json",
    context: head(db),
    intent: {
      key: "scheduled-batch",
      refs,
      groups: [
        ...groups.slice(0, -1),
        { ...finalGroup, dependsOn: groups.slice(0, -1).map(({ as }) => as) },
      ],
    },
  };
  const staged = loadChangeIntent(db, request);
  assert.equal(staged.file.groups.length, groups.length);
  const draft = saveChangeDraft(db, {
    ...overlay(db).draft,
    edits: [
      {
        groupId: staged.file.groups[0].id,
        action: 200,
        key: "title",
        value: "审阅时编辑的事项",
      },
    ],
  });
  const context = head(db);
  const result = reviewChanges(
    db,
    {
      clientId: randomUUID(),
      commandId: randomUUID(),
      epoch: context.epoch,
      baseRevision: context.revision,
      draftRevision: draft.revision,
      selected: draft.selected,
    },
    true,
  );
  assert.equal(result.patch.items.length, actions.length);
  assert.ok(
    result.patch.items.some(({ title }) => title === "审阅时编辑的事项"),
  );
  assert.ok(
    result.patch.items.every(
      ({ plannedDate, dueDate }) =>
        plannedDate === "2026-12-07" && dueDate === "2026-12-09",
    ),
  );
  const applied = loadChangeIntent(db, {
    ...request,
    id: randomUUID(),
    name: "renamed.json",
    context: head(db),
  });
  assert.equal(applied.file.id, staged.file.id);
  assert.equal(applied.state, "applied");
  assert.equal(openBatches(db).length, 0);
  assert.throws(
    () =>
      loadChangeIntent(db, {
        ...request,
        id: randomUUID(),
        intent: { ...request.intent, title: "其他内容" },
      }),
    (error) =>
      error instanceof PlannerError &&
      error.details.code === "COMMAND_ID_REUSED",
  );
  assert.equal(head(db).revision, result.revision);
  assert.ok(result.undoId);
  const undone = send({ kind: "agentUndo", targetId: result.undoId });
  assert.equal(undone.patch.removed.length, actions.length);
  db.close();
});
