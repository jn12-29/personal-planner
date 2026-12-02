import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { addMonths, localDay, nextOccurrence } from "../shared/dates.ts";
import { active, bySibling, type Recurrence } from "../shared/model.ts";
import {
  getItem,
  head,
  items,
  openDatabase,
  migrate,
  versionOf,
} from "../server/db.ts";
import { PlannerError } from "../server/errors.ts";
import { changes, history, review, search } from "../server/queries.ts";
import { scenario } from "./helpers.ts";

const code = (expected: string) => (error: unknown) =>
  error instanceof PlannerError && error.details.code === expected;
const monthly: Recurrence = { period: "month", interval: 1, endDate: null };

test("A01 A02 A03 A04 — empty database, Unicode capture, defaults and validation", () => {
  const { db, send, create } = scenario();
  assert.deepEqual(items(db), []);
  const notes = "连续记录\nKeep literal <b>Unicode</b> text.";
  const id = create("  中文输入  ", { notes });
  const current = create("Current", { attention: "now" });
  const child = create("子事项", { parentId: current, attention: "none" });
  assert.deepEqual(
    items(db)
      .map((item) => item.id)
      .sort(),
    [id, current, child].sort(),
  );
  assert.deepEqual(
    [
      getItem(db, id)!.title,
      getItem(db, id)!.notes,
      getItem(db, id)!.attention,
    ],
    ["中文输入", notes, "inbox"],
  );
  assert.equal(getItem(db, child)!.parentId, current);
  assert.throws(() => create("   "), code("INVALID_COMMAND"));
  assert.throws(() => create("😀".repeat(501)), code("INVALID_COMMAND"));
  assert.throws(
    () =>
      send({
        kind: "update",
        id,
        fields: { title: " " },
        base: { title: "中文输入" },
      }),
    code("INVALID_COMMAND"),
  );
  assert.equal(getItem(db, id)!.title, "中文输入");
  db.close();
});

test("A05 A06 A09 A10 A15 — hierarchy, lifecycle, blocking and atomic batch operations", () => {
  const { db, send, create } = scenario();
  const parentId = create("Project", { attention: "now" });
  const child = create("待归属");
  send({ kind: "move", id: child, parentId });
  const second = create("Child", { parentId, attention: "next" });
  assert.equal(getItem(db, child)!.attention, "none");
  assert.throws(
    () => send({ kind: "complete", id: parentId }),
    (error) =>
      code("ACTIVE_DESCENDANTS")(error) &&
      (error as PlannerError).details.count === 2,
  );
  send({ kind: "wait", id: second });
  const rank = getItem(db, second)!.attentionRank;
  send({
    kind: "update",
    id: second,
    fields: { followupDate: "2026-12-01" },
    base: { followupDate: null },
  });
  send({ kind: "resume", id: second });
  assert.deepEqual(
    [getItem(db, second)!.attention, getItem(db, second)!.attentionRank],
    ["next", rank],
  );
  assert.throws(
    () => send({ kind: "cancel", id: parentId }),
    code("CONFIRM_BRANCH"),
  );
  const cancel = send({ kind: "cancel", id: parentId, branch: true });
  assert.equal(history(db, "cancelled", 0, 0).total, 3);
  assert.throws(
    () => send({ kind: "restore", id: child }),
    code("RESTORE_ANCESTOR"),
  );
  send({ kind: "restore", id: child, restorePolicy: "ancestors" });
  assert.equal(getItem(db, parentId)!.lifecycle, "open");
  assert.throws(
    () => send({ kind: "undo", targetId: cancel.undoId! }),
    code("UNDO_CONFLICT"),
  );
  const bulk = send({
    kind: "bulk",
    ids: [parentId, child, child],
    action: { kind: "complete" },
  });
  assert.equal(getItem(db, child)!.lifecycle, "done");
  assert.equal(getItem(db, second)!.lifecycle, "cancelled");
  const undone = send({ kind: "undo", targetId: bulk.undoId! });
  assert.equal(getItem(db, child)!.lifecycle, "open");
  send({ kind: "redo", targetId: undone.undoId! });
  assert.equal(getItem(db, parentId)!.lifecycle, "done");
  send({ kind: "restore", id: parentId });
  assert.equal(getItem(db, parentId)!.attention, "now");
  assert.equal(getItem(db, second)!.followupDate, "2026-12-01");
  db.close();
});

test("A07 A08 — independent ordering, cycle rejection and 32 levels", () => {
  const { db, send, create } = scenario();
  const parent = create("Root");
  let previous = parent;
  for (let depth = 0; depth < 32; depth++) {
    previous = create("同名", { parentId: previous, attention: "none" });
  }
  const before = head(db).revision;
  assert.throws(
    () => send({ kind: "move", id: parent, parentId: previous }),
    code("CYCLE"),
  );
  assert.equal(head(db).revision, before);
  const leaf = create("Leaf", { parentId: parent, attention: "now" });
  const next = create("Next", { attention: "next" });
  const original = getItem(db, leaf)!;
  send({
    kind: "move",
    id: leaf,
    attention: "next",
    order: "attention",
    beforeId: next,
  });
  assert.equal(getItem(db, leaf)!.siblingRank, original.siblingRank);
  assert.equal(getItem(db, leaf)!.parentId, parent);
  assert.ok(
    getItem(db, leaf)!.attentionRank < getItem(db, next)!.attentionRank,
  );
  const rank = getItem(db, leaf)!.attentionRank;
  send({
    kind: "move",
    id: leaf,
    parentId: null,
    order: "tree",
    beforeId: parent,
  });
  assert.equal(getItem(db, leaf)!.attentionRank, rank);
  assert.ok(getItem(db, leaf)!.siblingRank < getItem(db, parent)!.siblingRank);
  const inbox = create("Keep attention");
  send({ kind: "move", id: inbox, parentId: parent, order: "tree" });
  assert.equal(getItem(db, inbox)!.attention, "inbox");
  db.close();
});

test("A08 — tree sort persists within sibling groups and supports undo and manual ordering", () => {
  const { db, send, create } = scenario();
  const parent = create("项目 10", { attention: "now" });
  const other = create("项目 2");
  const add = (title: string, day: number) => {
    const id = randomUUID();
    send(
      { kind: "create", id, title, parentId: parent },
      { now: new Date(Date.UTC(2026, 11, day)) },
    );
    return id;
  };
  const late = add("事项 10", 1);
  const early = add("事项 2", 2);
  const unscheduled = add("事项 30", 3);
  const finished = add("已完成", 4);
  send({ kind: "complete", id: finished });
  const finishedRank = getItem(db, finished)!.siblingRank;
  for (const [id, plannedDate] of [
    [late, "2026-12-20"],
    [early, "2026-12-10"],
  ]) {
    send({
      kind: "update",
      id,
      fields: { plannedDate },
      base: { plannedDate: null },
    });
  }
  send({ kind: "wait", id: early });
  const siblings = (parentId: string | null) =>
    items(db, "parent_id IS ?", parentId)
      .filter(active)
      .sort(bySibling)
      .map(({ id }) => id);
  const original = getItem(db, late)!;
  send({ kind: "sortTree", parentId: null, rule: "title" });
  assert.deepEqual(siblings(null), [other, parent]);
  assert.deepEqual(siblings(parent), [early, late, unscheduled]);
  assert.equal(getItem(db, late)?.attentionRank, original.attentionRank);
  assert.equal(getItem(db, late)?.updatedAt, original.updatedAt);
  assert.equal(getItem(db, finished)?.siblingRank, finishedRank);

  send({ kind: "sortTree", parentId: parent, rule: "createdAt" });
  assert.deepEqual(siblings(parent), [unscheduled, early, late]);
  assert.deepEqual(siblings(null), [other, parent]);

  const sorted = send({
    kind: "sortTree",
    parentId: parent,
    rule: "plannedDate",
  });
  assert.ok(sorted.undoId);
  assert.deepEqual(siblings(parent), [early, late, unscheduled]);
  const undone = send({ kind: "undo", targetId: sorted.undoId });
  assert.deepEqual(siblings(parent), [unscheduled, early, late]);
  send({ kind: "redo", targetId: undone.undoId! });
  assert.deepEqual(siblings(parent), [early, late, unscheduled]);
  send({
    kind: "move",
    id: unscheduled,
    parentId: parent,
    order: "tree",
    beforeId: early,
  });
  assert.deepEqual(siblings(parent), [unscheduled, early, late]);
  db.close();
});

test("A11 A12 A13 — workspace date boundaries, recurrence anchors, exhaustion and conditional undo", () => {
  assert.equal(
    localDay(new Date("2026-12-01T01:00Z"), "America/Los_Angeles"),
    "2026-11-30",
  );
  assert.equal(
    localDay(new Date("2026-12-01T01:00Z"), "Asia/Shanghai"),
    "2026-12-01",
  );
  assert.equal(addMonths("2024-01-31", 1), "2024-02-29");
  assert.equal(
    nextOccurrence("2024-01-31", "2024-02-29", "2024-03-15", monthly),
    "2024-03-31",
  );
  assert.equal(
    nextOccurrence("2024-02-29", "2025-02-28", "2028-01-01", {
      ...monthly,
      period: "year",
    }),
    "2028-02-29",
  );
  assert.equal(
    nextOccurrence("2026-11-28", "2026-11-28", "2026-12-01", {
      ...monthly,
      period: "day",
      interval: 2,
    }),
    "2026-12-02",
  );
  assert.equal(
    nextOccurrence("2026-11-28", "2026-11-28", "2026-12-01", {
      ...monthly,
      period: "week",
      endDate: "2026-12-03",
    }),
    null,
  );

  const { db, create, send } = scenario();
  const leaf = create("重复");
  send({
    kind: "update",
    id: leaf,
    fields: { plannedDate: "2026-01-31", dueDate: "2026-02-02" },
    base: { plannedDate: null, dueDate: null },
  });
  send({ kind: "repeat", id: leaf, rule: monthly });
  const complete = send({ kind: "complete", id: leaf });
  let next = complete.patch.items.find((item) => item.id !== leaf)!;
  assert.deepEqual(
    [next.plannedDate, next.dueDate, next.attention],
    ["2026-12-31", "2027-01-02", "none"],
  );
  const reverted = send({ kind: "undo", targetId: complete.undoId! });
  assert.equal(getItem(db, next.id), null);
  assert.equal(getItem(db, leaf)!.lifecycle, "open");
  const again = send({ kind: "redo", targetId: reverted.undoId! });
  next = getItem(db, next.id)!;
  send({
    kind: "update",
    id: next.id,
    fields: { notes: "Changed elsewhere" },
    base: { notes: "" },
  });
  assert.throws(
    () => send({ kind: "undo", targetId: again.undoId! }),
    code("UNDO_CONFLICT"),
  );
  assert.throws(
    () => send({ kind: "cancel", id: next.id }),
    code("REPEAT_CHOICE"),
  );
  send({ kind: "cancel", id: next.id, repeatPolicy: "stop" });
  assert.equal(items(db).length, 2);
  db.close();
});

test("A14 A15 A16 — CJK search, literal syntax, trash batches and irreversible removal", () => {
  const { db, create, send } = scenario();
  const parent = create("Research 分支");
  const child = create("%_特殊", { notes: "Detailed Note", parentId: parent });
  assert.equal(search(db, "research", "active", 0).rows[0].item.id, parent);
  assert.equal(search(db, "分支", "active", 0).rows.length, 2);
  assert.equal(search(db, "%_", "active", 0).rows[0].item.id, child);
  assert.equal(search(db, "detailed note", "active", 0).total, 1);
  assert.equal(search(db, "' OR 1=1 --", "active", 0).total, 0);
  const archived = create("Archive 历史检索");
  send({ kind: "complete", id: archived });
  assert.deepEqual(
    search(db, "历史检索", "history", 0).rows.map(({ item }) => item.id),
    [archived],
  );
  assert.throws(
    () => send({ kind: "permanent", id: child }),
    code("NOT_IN_TRASH"),
  );
  send({ kind: "trash", id: child });
  const operation = send({ kind: "trash", id: parent });
  assert.equal(history(db, "trash", 0, 0).total, 2);
  assert.equal(send({ kind: "permanent", id: parent }).undoId, null);
  assert.equal(getItem(db, parent), null);
  assert.throws(
    () => send({ kind: "undo", targetId: operation.undoId! }),
    code("UNDO_EXPIRED"),
  );
  assert.match(send({ kind: "restore", id: child }).message, /原上级不可用/);
  assert.equal(getItem(db, child)!.parentId, null);
  send({ kind: "trash", id: child });
  send({ kind: "permanent", id: null });
  assert.deepEqual(
    items(db).map((item) => item.id),
    [archived],
  );
  db.close();
});

test("A17 A18 A19 D04 — stale baselines, exact replay, conflict and workspace epoch", () => {
  const { db, send, create } = scenario();
  const id = create("Content");
  const baseRevision = head(db).revision;
  const other = randomUUID();
  const key = randomUUID();
  const payload = {
    kind: "update",
    id,
    fields: { title: "新标题" },
    base: { title: "Content" },
  } as const;
  const first = send(payload, { commandId: key, baseRevision });
  assert.deepEqual(send(payload, { commandId: key, baseRevision }), first);
  assert.throws(
    () =>
      send(
        { ...payload, fields: { title: "changed" } },
        { commandId: key, baseRevision },
      ),
    code("COMMAND_ID_REUSED"),
  );
  send(
    { kind: "update", id, fields: { notes: "合并" }, base: { notes: "" } },
    { clientId: other, baseRevision },
  );
  assert.throws(
    () =>
      send(
        { ...payload, fields: { title: "冲突" } },
        { clientId: other, baseRevision },
      ),
    code("FIELD_CONFLICT"),
  );
  assert.throws(
    () => send({ kind: "complete", id }, { clientId: other, baseRevision }),
    code("REVISION_CHANGED"),
  );
  const done = send({ kind: "complete", id });
  assert.throws(() => send({ kind: "complete", id }), code("INACTIVE"));
  send({ kind: "undo", targetId: done.undoId! });
  assert.equal(getItem(db, id)!.notes, "合并");
  assert.throws(
    () => send({ kind: "complete", id }, { epoch: randomUUID() }),
    code("WORKSPACE_RESET"),
  );
  assert.equal(changes(db, randomUUID(), 0).reset, true);
  assert.ok(!changes(db, head(db).epoch, baseRevision).reset);
  db.close();
});

test("A09 A24 — preflight rolls back until confirmed and review is read-only", () => {
  const { db, send, create } = scenario();
  const one = create("old", { attention: "now" });
  send(
    {
      kind: "update",
      id: one,
      fields: { notes: "Often edited" },
      base: { notes: "" },
    },
    { now: new Date(Date.now() - 9 * 86_400_000) },
  );
  const absent = randomUUID();
  const request = {
    kind: "bulk",
    ids: [one, absent],
    action: { kind: "move", attention: "next" },
  } as const;
  assert.throws(
    () => send({ ...request, ids: [...request.ids] }),
    code("BATCH_INVALID"),
  );
  assert.equal(getItem(db, one)!.attention, "now");
  const checkpoint = head(db);
  assert.equal(review(db, 7).stale[0].item.id, one);
  assert.deepEqual(head(db), checkpoint);
  send(
    { ...request, ids: [...request.ids], confirmedIds: [one] },
    { now: new Date() },
  );
  assert.equal(review(db, 30).stale.length, 0);
  db.close();
});

test("D03 — schema migration is transactional when a DDL statement fails", () => {
  const db = openDatabase(":memory:");
  db.exec(
    "CREATE TABLE items(original TEXT); INSERT INTO items VALUES ('preserved');",
  );
  assert.throws(() => migrate(db), /already exists/);
  assert.equal(versionOf(db), 0);
  assert.equal(
    db.prepare("SELECT original FROM items").get()!.original,
    "preserved",
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS total FROM sqlite_master WHERE name = 'meta'",
      )
      .get()!.total,
    0,
  );
  db.close();
});

test("A18 — two clients completing the same repeating item create one successor", () => {
  const { db, send, create } = scenario();
  const id = create("Recurring");
  send({
    kind: "update",
    id,
    fields: { plannedDate: "2026-12-01" },
    base: { plannedDate: null },
  });
  send({
    kind: "repeat",
    id,
    rule: { period: "day", interval: 1, endDate: null },
  });
  const revision = head(db).revision;
  const first = send(
    { kind: "complete", id },
    { baseRevision: revision, clientId: randomUUID() },
  );
  assert.throws(
    () =>
      send(
        { kind: "complete", id },
        { baseRevision: revision, clientId: randomUUID() },
      ),
    code("REVISION_CHANGED"),
  );
  assert.equal(
    first.patch.items.filter((item) => item.lifecycle === "open").length,
    1,
  );
  assert.equal(
    items(db, "lifecycle = 'open' AND series_id IS NOT NULL").length,
    1,
  );
  db.close();
});
