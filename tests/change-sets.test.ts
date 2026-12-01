import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  activeChangeSet,
  changeView,
  getChangeSet,
  loadChangeSet,
  reviewChanges,
  saveChangeDraft,
} from "../server/change-sets.ts";
import { runAgentCommand } from "../server/commands.ts";
import { getItem, head, openDatabase } from "../server/db.ts";
import { PlannerError } from "../server/errors.ts";
import { exportJson, importJson } from "../server/export.ts";
import { getRecord } from "../server/records.ts";
import { scenario } from "./helpers.ts";

const failsWith = (expected: string) => (value: unknown) =>
  value instanceof PlannerError && value.details.code === expected;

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
  assert.equal(activeChangeSet(db)?.file.id, file.id);
  assert.throws(
    () =>
      loadChangeSet(db, {
        name: "another.json",
        file: { ...file, id: randomUUID() },
      }),
    failsWith("CHANGE_ALREADY_OPEN"),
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
  assert.equal(activeChangeSet(db)?.file.id, file.id);
  const saved = saveChangeDraft(db, file.id, {
    ...loaded.draft,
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
  assert.equal(saved.revision, 1);
  assert.throws(
    () => saveChangeDraft(db, file.id, { ...saved, revision: 0 }),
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
  const identity = {
    clientId: randomUUID(),
    commandId: randomUUID(),
    epoch: begin.epoch,
    baseRevision: head(db).revision,
    draftRevision: 1,
    selected: [childGroup, editGroup],
  };
  assert.throws(
    () => reviewChanges(db, file.id, { ...identity, draftRevision: 0 }, true),
    failsWith("DRAFT_CHANGED"),
  );
  assert.throws(
    () =>
      reviewChanges(db, file.id, { ...identity, epoch: randomUUID() }, true),
    failsWith("WORKSPACE_RESET"),
  );
  const preview = reviewChanges(db, file.id, identity, false);
  assert.ok("changes" in preview);
  assert.deepEqual(preview.required, [parentGroup]);
  assert.equal(
    preview.patch.items.find((item) => item.id === child)?.dueDate,
    "2026-12-15",
  );
  assert.equal(getItem(db, child), null);
  const outcome = reviewChanges(db, file.id, identity, true);
  assert.deepEqual(reviewChanges(db, file.id, identity, true), outcome);
  assert.equal(getItem(db, child)?.title, "最终子项");
  assert.equal(getItem(db, child)?.notes, "人工备注");
  assert.equal(getItem(db, present)?.title, "当前标题");
  assert.equal(getItem(db, present)?.plannedDate, "2026-12-08");
  assert.equal(getRecord(db, generated)?.body, "人工报告");
  assert.equal(getItem(db, keep)?.lifecycle, "open");
  assert.equal(activeChangeSet(db), null);
  const executed = getChangeSet(db, file.id);
  assert.equal(executed.file.groups[1].actions[0].kind, "create");
  assert.deepEqual(executed.execution?.skipped, [ignored]);
  assert.equal(
    loadChangeSet(db, { name: "week.planner-changes.json", file }).state,
    "applied",
  );

  const restored = openDatabase(":memory:");
  importJson(restored, exportJson(db));
  assert.deepEqual(
    getChangeSet(restored, file.id).execution,
    executed.execution,
  );
  assert.notEqual(head(restored).epoch, begin.epoch);
  assert.equal(getRecord(restored, generated)?.body, "人工报告");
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
  assert.equal(getChangeSet(db, file.id).state, "undone");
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
        file.id,
        {
          selected: [group],
          clientId: randomUUID(),
          commandId: randomUUID(),
          epoch: base.epoch,
          baseRevision: head(db).revision,
          draftRevision: 0,
        },
        true,
      ),
    failsWith("CHANGE_STALE"),
  );
  assert.equal(getItem(db, id)?.title, "设备上的新标题");
  assert.equal(activeChangeSet(db)?.file.id, file.id);
  db.close();
});
