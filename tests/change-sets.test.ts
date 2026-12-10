import {
  openBatches,
  overlay,
  overlayRevision,
  getChangeSet,
} from "../server/change-overlay.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  changeView,
  loadChangeSet,
  reviewChanges,
  saveChangeDraft,
  syncChangeReview,
} from "../server/change-sets.ts";
import { runAgentCommand } from "../server/commands.ts";
import { getItem, head, openDatabase } from "../server/db.ts";
import { PlannerError } from "../server/errors.ts";
import { exportJson, importJson } from "../server/export.ts";
import { getRecord } from "../server/records.ts";
import { scenario } from "./helpers.ts";

const failsWith = (expected: string) => (value: unknown) =>
  value instanceof PlannerError && value.details.code === expected;

test("T23 — dates for new items do not trigger bulk rescheduling review", () => {
  const { db, create } = scenario();
  const existing = Array.from({ length: 6 }, (_, index) =>
    create("已有事项 " + index),
  );
  const schedule = (id: string) => ({
    kind: "update",
    id,
    fields: { dueDate: "2026-12-07" },
    base: { dueDate: null },
  });
  const newItems = {
    id: randomUUID(),
    title: "新建事项并设置截止日",
    actions: Array.from({ length: 6 }, (_, index) => {
      const id = randomUUID();
      return [{ kind: "create", id, title: "新事项 " + index }, schedule(id)];
    }).flat(),
  };
  const retime = {
    id: randomUUID(),
    title: "安排已有事项",
    actions: existing.map(schedule),
  };
  const { epoch, revision } = head(db);
  const load = (
    actions: typeof retime.actions,
    replace?: { id: string; epoch: string; revision: number },
  ) =>
    loadChangeSet(db, {
      name: "schedule.json",
      replace,
      file: {
        format: "personal-planner.changes",
        version: 1,
        id: randomUUID(),
        epoch,
        baseRevision: revision,
        groups: [newItems, { ...retime, actions }],
      },
    });
  const initial = load(retime.actions.slice(0, 1));
  assert.deepEqual(initial.draft.selected, [newItems.id, retime.id]);
  assert.deepEqual(
    changeView(db, initial).groups.map(({ risky }) => risky),
    [false, false],
  );

  const bulk = load(retime.actions, {
    id: initial.file.id,
    epoch,
    revision: 0,
  });
  assert.deepEqual(bulk.draft.selected, [newItems.id]);
  assert.deepEqual(
    changeView(db, bulk).groups.map(({ risky }) => risky),
    [false, true],
  );
  assert.equal(head(db).revision, revision);
  db.close();
});

test("T12 T14 T22–T26 — immutable file, draft CAS, selective edits, exact commit, repeat and undo", () => {
  const { db, create, send } = scenario();
  const present = create("当前标题");
  const keep = create("不能取消");
  const unrelated = create("另一个分支");
  const evidence = randomUUID();
  send({ kind: "recordCreate", id: evidence, body: "原始观察" });
  const begin = head(db);
  const parent = randomUUID(),
    child = randomUUID(),
    generated = randomUUID();
  const parentGroup = randomUUID(),
    childGroup = randomUUID(),
    editGroup = randomUUID(),
    ignored = randomUUID();
  const file = {
    format: "personal-planner.changes",
    version: 1,
    id: randomUUID(),
    epoch: begin.epoch,
    baseRevision: begin.revision,
    title: "周计划",
    groups: [
      {
        id: parentGroup,
        title: "新主线",
        actions: [{ kind: "create", id: parent, title: "原主线建议" }],
      },
      {
        id: childGroup,
        title: "创建子项与记录",
        dependsOn: [parentGroup],
        actions: [
          { kind: "create", id: child, title: "原子项建议", parentId: parent },
          {
            kind: "recordCreate",
            id: generated,
            body: "原报告",
            triaged: true,
            links: [{ itemId: child, role: "related" }],
          },
          { kind: "recordLink", id: evidence, itemId: child, role: "source" },
        ],
      },
      {
        id: editGroup,
        title: "修改已有事项",
        actions: [
          {
            kind: "update",
            id: present,
            fields: { title: "建议标题", plannedDate: "2026-12-07" },
            base: { title: "当前标题", plannedDate: null },
          },
        ],
      },
      { id: ignored, title: "取消", actions: [{ kind: "cancel", id: keep }] },
    ],
  };
  const loaded = loadChangeSet(db, { name: "week.planner-changes.json", file });
  assert.deepEqual(head(db), begin);
  assert.equal(getItem(db, parent), null);
  assert.ok(!loaded.draft.selected.includes(ignored));
  assert.equal(openBatches(db)[0]?.file.id, file.id);
  assert.throws(
    () =>
      loadChangeSet(db, {
        name: "another.json",
        file: { ...file, id: randomUUID() },
      }),
    failsWith("CHANGE_GROUP"),
  );
  assert.throws(
    () =>
      loadChangeSet(db, {
        name: "invalid.json",
        replace: true,
        file: {
          ...file,
          id: randomUUID(),
          groups: [
            {
              id: randomUUID(),
              title: "bad",
              actions: [{ kind: "permanent", id: keep }],
            },
          ],
        },
      }),
    failsWith("INVALID_CHANGE_FILE"),
  );
  assert.equal(openBatches(db)[0]?.file.id, file.id);
  const saved = saveChangeDraft(db, {
    ...overlay(db).draft,
    selected: [childGroup, editGroup],
    edits: [
      { groupId: childGroup, action: 0, key: "title", value: "最终子项" },
      { groupId: childGroup, action: 0, key: "notes", value: "人工备注" },
      { groupId: childGroup, action: 0, key: "dueDate", value: "2026-12-15" },
      { groupId: childGroup, action: 1, key: "body", value: "人工报告" },
      { groupId: editGroup, action: 0, key: "title", keep: true },
      {
        groupId: editGroup,
        action: 0,
        key: "plannedDate",
        value: "2026-12-08",
      },
      { groupId: ignored, action: 0, key: "branch", value: "非法但忽略" },
    ],
  });
  assert.equal(saved.revision, 2);
  assert.throws(
    () => saveChangeDraft(db, { ...saved, revision: 0 }),
    failsWith("DRAFT_CHANGED"),
  );
  assert.deepEqual(head(db), begin);
  assert.equal(
    loadChangeSet(db, { name: "week.planner-changes.json", file }).draft
      .revision,
    1,
  );
  assert.equal(
    changeView(db, getChangeSet(db, file.id)).groups.find(
      (group) => group.id === ignored,
    )?.error !== undefined,
    true,
  );

  send({
    kind: "update",
    id: unrelated,
    fields: { notes: "其他设备无关变更" },
    base: { notes: "" },
  });
  send({
    kind: "update",
    id: present,
    fields: { notes: "同一事项的独立备注" },
    base: { notes: "" },
  });
  const identity = {
    clientId: randomUUID(),
    commandId: randomUUID(),
    epoch: begin.epoch,
    baseRevision: head(db).revision,
    draftRevision: overlayRevision(db),
    selected: [childGroup, editGroup],
  };
  assert.throws(
    () => reviewChanges(db, { ...identity, draftRevision: 0 }, true),
    failsWith("DRAFT_CHANGED"),
  );
  assert.throws(
    () => reviewChanges(db, { ...identity, epoch: randomUUID() }, true),
    failsWith("WORKSPACE_RESET"),
  );
  const preview = reviewChanges(db, identity, false);
  assert.ok("changes" in preview);
  assert.deepEqual(preview.required, [parentGroup]);
  assert.equal(
    preview.patch.items.find((item) => item.id === child)?.dueDate,
    "2026-12-15",
  );
  assert.equal(getItem(db, child), null);
  const outcome = reviewChanges(db, preview.identity, true);
  assert.deepEqual(reviewChanges(db, preview.identity, true), outcome);
  assert.equal(getItem(db, child)?.title, "最终子项");
  assert.equal(getItem(db, child)?.notes, "人工备注");
  assert.equal(getItem(db, present)?.title, "当前标题");
  assert.equal(getItem(db, present)?.plannedDate, "2026-12-08");
  assert.equal(getItem(db, present)?.notes, "同一事项的独立备注");
  assert.equal(getRecord(db, generated)?.body, "人工报告");
  assert.equal(getItem(db, keep)?.lifecycle, "open");
  assert.deepEqual(
    overlay(db).file.groups.map((g) => g.id),
    [ignored],
  );
  const executed = getChangeSet(db, identity.commandId);
  assert.equal(executed.file.groups[1].actions[0].kind, "create");
  assert.deepEqual(executed.execution?.skipped, []);
  assert.equal(
    loadChangeSet(db, { name: "week.planner-changes.json", file }).state,
    "open",
  );

  const restored = openDatabase(":memory:");
  importJson(restored, exportJson(db));
  assert.deepEqual(
    getChangeSet(restored, identity.commandId).execution,
    executed.execution,
  );
  assert.notEqual(head(restored).epoch, begin.epoch);
  assert.equal(getRecord(restored, generated)?.body, "人工报告");
  runAgentCommand(restored, "undo", {
    clientId: identity.clientId,
    commandId: randomUUID(),
    epoch: head(restored).epoch,
    baseRevision: head(restored).revision,
    payload: { kind: "agentUndo", targetId: outcome.undoId },
  });
  assert.equal(getItem(restored, child), null);
  assert.deepEqual(
    overlay(restored).file.groups.map((g) => g.id),
    [ignored],
  );
  restored.close();

  runAgentCommand(db, "undo", {
    clientId: identity.clientId,
    commandId: randomUUID(),
    epoch: begin.epoch,
    baseRevision: outcome.revision,
    payload: { kind: "agentUndo", targetId: outcome.undoId },
  });
  assert.equal(getItem(db, child), null);
  assert.equal(getItem(db, present)?.plannedDate, null);
  assert.equal(getRecord(db, evidence)?.body, "原始观察");
  assert.deepEqual(getRecord(db, evidence)?.links, []);
  assert.equal(getChangeSet(db, identity.commandId).state, "undone");
  db.close();
});

test("T24 — affected object conflict keeps the staged draft", () => {
  const { db, create, send } = scenario();
  const id = create("旧标题");
  const base = head(db);
  const group = randomUUID();
  const file = {
    format: "personal-planner.changes",
    version: 1,
    id: randomUUID(),
    epoch: base.epoch,
    baseRevision: base.revision,
    groups: [
      {
        id: group,
        title: "修改标题",
        actions: [
          {
            kind: "update",
            id,
            fields: { title: "提议标题" },
            base: { title: "旧标题" },
          },
        ],
      },
    ],
  };
  loadChangeSet(db, { name: "review.json", file });
  send({
    kind: "update",
    id,
    fields: { title: "设备上的新标题" },
    base: { title: "旧标题" },
  });
  assert.throws(
    () =>
      reviewChanges(
        db,
        {
          selected: [group],
          clientId: randomUUID(),
          commandId: randomUUID(),
          epoch: base.epoch,
          baseRevision: head(db).revision,
          draftRevision: overlayRevision(db),
        },
        true,
      ),
    (error: unknown) => {
      assert.ok(error instanceof PlannerError);
      assert.equal(error.details.code, "FIELD_CONFLICT");
      assert.equal(error.details.groupId, group);
      assert.equal(error.details.field, "title");
      assert.deepEqual(error.details.fieldValues, {
        base: "旧标题",
        current: "设备上的新标题",
        proposed: "提议标题",
      });
      return true;
    },
  );
  const input = {
    selected: [group],
    clientId: randomUUID(),
    commandId: randomUUID(),
    epoch: base.epoch,
    baseRevision: base.revision,
    draftRevision: overlayRevision(db),
    submit: true,
    edits: [
      {
        groupId: group,
        action: 0,
        key: "title",
        value: "人工复核后的标题",
        confirmedBase: "设备上的新标题",
      },
    ],
  };
  assert.equal(getItem(db, id)?.title, "设备上的新标题");
  assert.equal(openBatches(db)[0]?.file.id, file.id);
  const outcome = syncChangeReview(db, input);
  assert.equal(outcome.applied?.patch.items[0].title, "人工复核后的标题");
  assert.equal(outcome.appliedGroups, 1);
  assert.deepEqual(syncChangeReview(db, input), outcome);
  assert.throws(
    () => syncChangeReview(db, { ...input, commandId: randomUUID() }),
    failsWith("DRAFT_CHANGED"),
  );
  assert.equal(head(db).revision, outcome.applied?.revision);
  db.close();
});

test("Release — independent edits, effective group counts and source revisions", () => {
  const { db, create, send } = scenario();
  const item = create("计划");
  const source = create("只属另一组的依据");
  const sourceRevision = getItem(db, source)!.revision;
  const before = head(db);
  const group = randomUUID(),
    ignored = randomUUID(),
    empty = randomUUID();
  const file = {
    format: "personal-planner.changes",
    version: 1,
    id: randomUUID(),
    epoch: before.epoch,
    baseRevision: before.revision,
    groups: [
      {
        id: group,
        title: "安排日期",
        actions: [
          {
            kind: "update",
            id: item,
            fields: { plannedDate: "2026-12-07" },
            base: { plannedDate: null },
          },
        ],
      },
      {
        id: empty,
        title: "已有值",
        actions: [
          {
            kind: "update",
            id: item,
            fields: { title: "计划" },
            base: { title: "计划" },
          },
        ],
      },
      {
        id: ignored,
        title: "重新阅读依据",
        refs: [{ type: "item", id: source, revision: sourceRevision }],
        actions: [
          {
            kind: "update",
            id: source,
            fields: { title: "读取依据" },
            base: { title: "只属另一组的依据" },
          },
        ],
      },
    ],
  };
  loadChangeSet(db, { name: "field.json", file });
  send({
    kind: "update",
    id: item,
    fields: { notes: "更新了备注" },
    base: { notes: "" },
  });
  send({
    kind: "update",
    id: source,
    fields: { notes: "来源变了" },
    base: { notes: "" },
  });
  const input = {
    epoch: before.epoch,
    baseRevision: before.revision,
    selected: [group, empty],
    clientId: randomUUID(),
    commandId: randomUUID(),
    draftRevision: overlayRevision(db),
  };
  assert.throws(
    () => reviewChanges(db, { ...input, selected: [ignored] }, false),
    failsWith("SOURCE_CHANGED"),
  );
  assert.throws(
    () => reviewChanges(db, { ...input, selected: [empty] }, true),
    failsWith("CHANGE_EMPTY"),
  );
  const preview = reviewChanges(db, input, false);
  assert.ok("changes" in preview);
  assert.deepEqual(preview.selected, [group]);
  const result = reviewChanges(db, input, true);
  assert.equal(getItem(db, item)?.notes, "更新了备注");
  assert.equal(getItem(db, item)?.plannedDate, "2026-12-07");
  assert.deepEqual(reviewChanges(db, input, true), result);
  db.close();
});

test("Release — review link targets can use selected creations and keep prior relationships", () => {
  const { db, create, send } = scenario();
  const parent = create("台架");
  const other = create("另一台架");
  const evidence = randomUUID();
  send({
    kind: "recordCreate",
    id: evidence,
    body: "原始记录",
    links: [{ itemId: parent, role: "related" }],
  });
  const initial = head(db);
  const created = randomUUID(),
    record = randomUUID(),
    projectGroup = randomUUID(),
    recordsGroup = randomUUID();
  const file = {
    format: "personal-planner.changes",
    version: 1,
    id: randomUUID(),
    epoch: initial.epoch,
    baseRevision: initial.revision,
    groups: [
      {
        id: recordsGroup,
        title: "两条记录",
        actions: [
          {
            kind: "recordCreate",
            id: record,
            body: "拟新增记录",
            links: [{ itemId: parent, role: "related" }],
          },
          { kind: "recordLink", id: evidence, itemId: parent, role: "source" },
        ],
      },
      {
        id: projectGroup,
        title: "新事项",
        actions: [
          { kind: "create", id: created, parentId: other, title: "台架" },
        ],
      },
    ],
  };
  loadChangeSet(db, { name: "links.json", file });
  const input = {
    baseRevision: initial.revision,
    epoch: initial.epoch,
    clientId: randomUUID(),
    commandId: randomUUID(),
    draftRevision: overlayRevision(db),
    submit: false,
    selected: [recordsGroup],
    edits: [
      {
        groupId: recordsGroup,
        action: 0,
        key: "links",
        value: [{ itemId: created, role: "source" }],
      },
      { groupId: recordsGroup, action: 1, key: "itemId", value: created },
      { groupId: recordsGroup, action: 1, key: "role", value: "related" },
    ],
  };
  const blocked = syncChangeReview(db, input);
  assert.equal(blocked.error?.code, "CHANGE_DEPENDENCY");
  assert.equal(blocked.draft.revision, 2);
  assert.equal(getItem(db, created), null);
  const select = {
    ...input,
    commandId: randomUUID(),
    draftRevision: overlayRevision(db),
    selected: [recordsGroup, projectGroup],
  };
  const { preview, draft } = syncChangeReview(db, select);
  assert.ok(preview);
  assert.match(
    preview.changes
      .find(({ id }) => id === record)
      ?.fields.find(({ field }) => field === "关联")?.after ?? "",
    /另一台架 \/ 台架（派生）/,
  );
  assert.equal(getRecord(db, evidence)?.links.length, 1);
  const { applied } = syncChangeReview(db, {
    ...select,
    commandId: randomUUID(),
    draftRevision: draft.revision,
    submit: true,
  });
  assert.ok(applied?.undoId);
  assert.deepEqual(getRecord(db, record)?.links, [
    { itemId: created, role: "source" },
  ]);
  assert.deepEqual(
    new Set(getRecord(db, evidence)?.links.map(({ itemId }) => itemId)),
    new Set([parent, created]),
  );
  runAgentCommand(db, "undo", {
    clientId: input.clientId,
    commandId: randomUUID(),
    epoch: input.epoch,
    baseRevision: applied.revision,
    payload: { kind: "agentUndo", targetId: applied.undoId },
  });
  assert.equal(getRecord(db, record), null);
  assert.deepEqual(getRecord(db, evidence)?.links, [
    { itemId: parent, role: "related" },
  ]);
  db.close();
});

test("Release — changes in branch membership invalidate a destructive preview", () => {
  const { db, create, send } = scenario();
  const root = create("项目");
  const child = create("子事项", { parentId: root });
  const previous = head(db);
  const group = randomUUID();
  const file = {
    format: "personal-planner.changes",
    version: 1,
    id: randomUUID(),
    epoch: previous.epoch,
    baseRevision: previous.revision,
    groups: [
      {
        id: group,
        title: "取消分支",
        actions: [{ kind: "cancel", id: root, branch: true }],
      },
    ],
  };
  loadChangeSet(db, { name: "cancel.json", file });
  send({ kind: "move", id: child, parentId: null });
  assert.throws(
    () =>
      reviewChanges(
        db,
        {
          clientId: randomUUID(),
          commandId: randomUUID(),
          epoch: previous.epoch,
          baseRevision: previous.revision,
          draftRevision: overlayRevision(db),
          selected: [group],
        },
        true,
      ),
    failsWith("CHANGE_STALE"),
  );
  assert.equal(getItem(db, root)?.lifecycle, "open");
  db.close();
});
