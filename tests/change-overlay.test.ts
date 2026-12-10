import {
  editProposal,
  withdrawProposal,
  pendingContent,
} from "../server/change-proposals.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadChangeIntent } from "../server/change-intents.ts";
import {
  discardChanges,
  reviewChanges,
  saveChangeDraft,
  syncChangeReview,
} from "../server/change-sets.ts";
import {
  getChangeSet,
  openBatches,
  overlay,
  overlayRevision,
} from "../server/change-overlay.ts";
import { getItem, head, openDatabase, migrate } from "../server/db.ts";
import { getRecord } from "../server/records.ts";
import { exportJson, importJson } from "../server/export.ts";
import { scenario } from "./helpers.ts";

function workspace() {
  const { db, create, send } = scenario();
  const context = () => ({ ...head(db), reviewRevision: overlayRevision(db) });
  const load = (
    intent: object,
    replace?: { id: string; epoch: string; revision: number },
  ) =>
    loadChangeIntent(db, {
      id: randomUUID(),
      name: "ideas.json",
      intent,
      context: context(),
      replace,
    });
  const identity = (selected: string[]) => ({
    selected,
    clientId: randomUUID(),
    commandId: randomUUID(),
    epoch: head(db).epoch,
    baseRevision: head(db).revision,
    draftRevision: overlayRevision(db),
  });
  return { db, create, send, context, load, identity };
}

test("two devices extend a pending project and record, review across batches, retain independent drafts and replay the approval", () => {
  const { db, load, identity, send } = workspace();
  const a = load({
    groups: [
      { title: "Project", actions: [{ kind: "create", title: "Research" }] },
      {
        title: "Evidence",
        actions: [{ kind: "recordCreate", body: "Proposed observation" }],
      },
      { title: "Later", actions: [{ kind: "create", title: "Independent" }] },
    ],
  });
  const [project, evidence, later] = a.file.groups;
  const [parent, source] = [project, evidence].map((g) => g.actions[0].id);
  const edit = {
    groupId: later.id,
    action: 0,
    key: "notes",
    value: "Personal draft",
  };
  saveChangeDraft(db, {
    ...overlay(db).draft,
    selected: [project.id],
    edits: [edit],
  });
  const b = load({
    title: "Follow up",
    actions: [
      {
        kind: "create",
        title: "Interview",
        parent: { id: parent },
        as: "child",
      },
      {
        kind: "recordCreate",
        body: "Follow up",
        refs: [{ record: { id: source } }],
        links: [{ item: "$child" }],
      },
    ],
  });
  const child = b.file.groups[0].actions[0].id;
  const note = b.file.groups[0].actions[1].id;
  assert.deepEqual(
    new Set(b.file.groups[0].dependsOn),
    new Set([project.id, evidence.id]),
  );
  assert.equal(pendingContent(db, "item", "Research").rows[0].id, parent);
  assert.equal(pendingContent(db, "item", "", child).rows[0].confirmed, null);
  assert.equal(getItem(db, parent), null);
  assert.throws(
    () => discardChanges(db, [project.id], overlayRevision(db)),
    /引用/,
  );
  editProposal(db, child, {}, { dueDate: "2027-02-04" }, overlayRevision(db));
  const childOnly = identity([b.file.groups[0].id]);
  const preview = reviewChanges(db, childOnly, false);
  assert.ok("required" in preview);
  assert.deepEqual(
    new Set(preview.required),
    new Set([project.id, evidence.id]),
  );
  assert.throws(() => reviewChanges(db, childOnly, true), /前置组/);
  assert.equal(getItem(db, child), null);
  assert.equal(getRecord(db, source), null);
  const body = {
    ...preview.identity,
    edits: [edit],
    submit: true,
  };
  const result = syncChangeReview(db, body);
  assert.ok(result.applied?.undoId);
  assert.equal(getItem(db, child)?.parentId, parent);
  assert.equal(getItem(db, child)?.dueDate, "2027-02-04");
  assert.deepEqual(getRecord(db, note)?.refs, [
    { type: "record", id: source, revision: result.applied.revision },
  ]);
  assert.deepEqual(getRecord(db, note)?.links, [
    { itemId: child, role: "related" },
  ]);
  assert.deepEqual(
    overlay(db).file.groups.map((g) => g.id),
    [later.id],
  );
  assert.deepEqual(overlay(db).draft.edits, [edit]);
  assert.deepEqual(overlay(db).draft.selected, []);
  load({ actions: [{ kind: "recordCreate", body: "Another proposal" }] });
  assert.deepEqual(syncChangeReview(db, body), result);
  send({ kind: "agentUndo", targetId: result.applied.undoId });
  assert.equal(getItem(db, child), null);
  assert.equal(getRecord(db, note), null);
  assert.equal(openBatches(db).length, 2);
  db.close();
});

test("incremental edits, atomic replacements, optimistic revisions and field-level human protection", () => {
  const { db, load, create } = workspace();
  const fixed = create("Formal");
  const a = load({
    actions: [
      { kind: "create", title: "Delete me" },
      { kind: "create", title: "Keep me" },
    ],
  });
  const group = a.file.groups[0],
    [drop, keep] = group.actions;
  const draft = saveChangeDraft(db, {
    ...overlay(db).draft,
    edits: [
      { groupId: group.id, action: 1, key: "notes", value: "Handwritten" },
    ],
  });
  editProposal(db, keep.id, {}, { title: "New title" }, draft.revision);
  assert.throws(
    () => editProposal(db, keep.id, {}, { dueDate: null }, draft.revision),
    /重新读取/,
  );
  assert.throws(
    () =>
      editProposal(
        db,
        keep.id,
        {},
        { notes: "Overwrite" },
        overlayRevision(db),
      ),
    /人工编辑/,
  );
  const b = load({ actions: [{ kind: "create", title: "Third" }] });
  const replace = {
    id: b.file.id,
    epoch: b.file.epoch,
    revision: b.draft.revision,
  };
  assert.throws(() =>
    load(
      {
        actions: [{ kind: "move", item: { id: fixed }, parent: { id: fixed } }],
      },
      replace,
    ),
  );
  assert.equal(getChangeSet(db, b.file.id).state, "open");
  const c = load(
    { actions: [{ kind: "create", title: "Replacement" }] },
    replace,
  );
  assert.equal(getChangeSet(db, b.file.id).state, "discarded");
  assert.throws(
    () =>
      load(
        { actions: [{ kind: "create", title: "Do not replace the edits" }] },
        {
          id: a.file.id,
          epoch: a.file.epoch,
          revision: getChangeSet(db, a.file.id).draft.revision,
        },
      ),
    /人工编辑/,
  );
  withdrawProposal(db, drop.id, {}, overlayRevision(db));
  const state = overlay(db);
  assert.equal(state.draft.edits[0].action, 0);
  assert.equal(state.draft.edits[0].value, "Handwritten");
  assert.equal(state.file.groups[0].actions[0].id, keep.id);
  discardChanges(db, [c.file.groups[0].id], state.draft.revision);
  assert.equal(openBatches(db).length, 1);
  assert.equal(head(db).revision, 1);
  db.close();
});

test("approving a prerequisite alone pins its source revision and detects later edits or undo", () => {
  const { db, load, identity, send } = workspace();
  const a = load({ actions: [{ kind: "recordCreate", body: "Evidence" }] });
  const group = a.file.groups[0],
    source = group.actions[0].id;
  const b = load({
    refs: [{ record: { id: source } }],
    actions: [{ kind: "create", title: "Next step" }],
  });
  const applied = reviewChanges(db, identity([group.id]), true);
  assert.ok(applied.undoId);
  const dependent = () =>
    reviewChanges(db, identity([b.file.groups[0].id]), false);
  assert.ok("changes" in dependent());
  send({ kind: "agentUndo", targetId: applied.undoId });
  assert.throws(dependent, /已撤销/);
  db.close();
});

test("independent proposals for the same field require resolution", () => {
  const { db, load, create, identity } = workspace();
  const item = create("Original");
  const groups = ["First", "Second"].map(
    (title) =>
      load({
        actions: [{ kind: "update", item: { id: item }, fields: { title } }],
      }).file.groups[0].id,
  );
  assert.throws(() => reviewChanges(db, identity(groups), true), /不同值/);
  assert.equal(getItem(db, item)?.title, "Original");
  db.close();
});

test("schema 5 migration preserves batch and review data; multiple pending batches survive JSON restore and remain actionable", () => {
  const { db, load, create } = workspace();
  const item = create("Existing");
  const a = load({
    actions: [{ kind: "recordCreate", body: "Pending record" }],
  });
  const group = a.file.groups[0];
  const current = getChangeSet(db, a.file.id);
  current.draft = {
    revision: 7,
    selected: [],
    edits: [
      { groupId: group.id, action: 0, key: "body", value: "Edited on phone" },
    ],
  };
  delete current.file.groups[0].explicitDependencies;
  const old = openDatabase(":memory:");
  for (const filename of [
    "001-initial",
    "002-records",
    "003-change-sets",
    "004-home-reminders",
    "005-agent-documents",
  ]) {
    old.exec(
      readFileSync(
        new URL("../server/migrations/" + filename + ".sql", import.meta.url),
        "utf8",
      ),
    );
  }
  old.exec("PRAGMA user_version=5");
  old
    .prepare("INSERT INTO meta(id,epoch,revision) VALUES (1,?,1)")
    .run(head(db).epoch);
  old
    .prepare("INSERT INTO workspace_settings(id,value) VALUES (1,?)")
    .run('{"theme":"system","timezone":null}');
  const row = db.prepare("SELECT body FROM items WHERE id=?").get(item)!;
  old.prepare("INSERT INTO items(id,body) VALUES (?,?)").run(item, row.body);
  old
    .prepare("INSERT INTO change_sets(id,data) VALUES (?,?)")
    .run(a.file.id, JSON.stringify(current));
  migrate(old);
  assert.deepEqual(getChangeSet(old, a.file.id), current);
  loadChangeIntent(old, {
    id: randomUUID(),
    name: "next.json",
    intent: {
      actions: [{ kind: "create", parent: { id: item }, title: "Next" }],
    },
    context: head(old),
  });
  const restored = openDatabase(":memory:");
  importJson(restored, exportJson(old));
  const staged = overlay(restored);
  assert.equal(staged.file.groups.length, 2);
  assert.deepEqual(staged.draft.edits, current.draft.edits);
  assert.ok(!staged.draft.selected.includes(group.id));
  reviewChanges(
    restored,
    {
      clientId: randomUUID(),
      commandId: randomUUID(),
      epoch: head(restored).epoch,
      baseRevision: head(restored).revision,
      draftRevision: staged.draft.revision,
      selected: [group.id],
    },
    true,
  );
  assert.equal(
    getRecord(restored, group.actions[0].id)?.body,
    "Edited on phone",
  );
  assert.notEqual(head(restored).epoch, head(db).epoch);
  for (const connection of [db, old, restored]) connection.close();
});

test("a previously satisfied lifecycle change stays out of the patch and undo", () => {
  const { db, load, create, send, identity } = workspace();
  const id = create("Waiting for review");
  const batch = load({
    groups: [
      { title: "Complete", actions: [{ kind: "complete", item: { id } }] },
      {
        title: "Record",
        actions: [{ kind: "recordCreate", body: "Reviewed" }],
      },
    ],
  });
  send({ kind: "complete", id });
  const was = getItem(db, id)!;
  const result = reviewChanges(
    db,
    identity(batch.file.groups.map((g) => g.id)),
    true,
  );
  assert.equal(result.patch.items.length, 0);
  assert.deepEqual(getItem(db, id), was);
  send({ kind: "agentUndo", targetId: result.undoId! });
  assert.deepEqual(getItem(db, id), was);
  db.close();
});
