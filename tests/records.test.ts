import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runAgentCommand } from "../server/commands.ts";
import {
  head,
  migrate,
  openDatabase,
  putSettings,
  schemaVersion,
  versionOf,
} from "../server/db.ts";
import { digest, exportJson, importJson } from "../server/export.ts";
import { getRecord, recordPage } from "../server/records.ts";
import {
  overviewMarkdown,
  workspaceContext,
} from "../server/workspace-context.ts";
import { scenario } from "./helpers.ts";
import {
  getAgentDocument,
  putAgentDocument,
} from "../server/agent-documents.ts";

test("T02 T03 T04 T05 T06 T10 T14 T21 — records preserve the original through migration, linkage, undo and export", () => {
  const db = openDatabase(":memory:");
  db.exec(
    readFileSync(
      new URL("../server/migrations/001-initial.sql", import.meta.url),
      "utf8",
    ),
  );
  db.exec("PRAGMA user_version=1");
  const epoch = randomUUID();
  db.prepare("INSERT INTO meta(id,epoch) VALUES (1,?)").run(epoch);
  db.prepare("INSERT INTO workspace_settings(id,value) VALUES (1,?)").run(
    JSON.stringify({ timezone: "Asia/Shanghai", theme: "system" }),
  );
  migrate(db);
  assert.equal(versionOf(db), schemaVersion);
  assert.equal(head(db).epoch, epoch);
  const { create, send } = scenario(db);
  const legacy = create("仍是旧的待整理事项");
  const root = create("研究计划", { attention: "now" });
  const other = create("另一主线", { attention: "none" });
  const id = randomUUID();
  const original =
    "  原始记录 + 过滤符号 %\n\n```js\nconst result = 1;\n```\n" +
    "原文".repeat(1_000);
  send({
    kind: "recordCreate",
    id,
    body: original,
    occurredOn: "2026-12-01",
    triaged: false,
  });
  assert.equal(getRecord(db, id)?.body, original);
  assert.equal(getRecord(db, id)?.source, "user");
  assert.equal(
    recordPage(db, { scope: "inbox", query: "+ 过滤符号 %" }).total,
    1,
  );
  assert.equal(recordPage(db, { scope: "inbox", query: "% 不存在" }).total, 0);
  const task = randomUUID();
  const snapshot = head(db);
  const command = {
    clientId: randomUUID(),
    commandId: randomUUID(),
    epoch: snapshot.epoch,
    baseRevision: snapshot.revision,
    payload: {
      kind: "agentBatch",
      summary: "整理实验原文",
      actions: [
        {
          kind: "create",
          id: task,
          title: "检查实验结果",
          parentId: root,
          attention: "next",
        },
        { kind: "recordLink", id, itemId: task, role: "source" },
        { kind: "recordLink", id, itemId: other, role: "related" },
        {
          kind: "recordUpdate",
          id,
          fields: { triaged: true },
          base: { triaged: false },
        },
      ],
    },
  };
  const preview = runAgentCommand(db, "preview", command);
  assert.equal(preview.patch.records?.[0].links.length, 2);
  assert.deepEqual(head(db), snapshot);
  const result = runAgentCommand(db, "apply", command);
  assert.equal(recordPage(db, { itemId: root }).rows[0].id, id);
  assert.equal(recordPage(db, { itemId: other }).rows[0].id, id);
  assert.equal(getRecord(db, id)?.body, original);
  const scoped = workspaceContext(db, root, {
    limit: 10,
    offset: 0,
    depth: 4,
    from: "2026-11-30",
    to: "2026-12-02",
  });
  assert.equal(scoped.children[0].item.id, task);
  assert.equal(scoped.records.rows[0].id, id);
  assert.equal(scoped.records.rows[0].truncated, true);
  const overviewOptions = {
    days: 7,
    limit: 4,
    now: new Date("2026-12-01T04:00:00Z"),
  };
  const markdown = overviewMarkdown(db, "test", overviewOptions);
  assert.match(markdown, /Asia\/Shanghai/);
  assert.match(markdown, /研究计划 \/ 检查实验结果/);
  assert.match(markdown, /仍是旧的待整理事项/);
  assert.match(markdown, /原始记录 \+ 过滤符号 %/);
  const focused = overviewMarkdown(db, "test", {
    ...overviewOptions,
    itemId: task,
  });
  assert.match(focused, /范围 研究计划 \/ 检查实验结果/);
  for (const internal of [root, legacy, task, id, epoch]) {
    assert.ok(!markdown.includes(internal));
    assert.ok(!focused.includes(internal));
  }
  runAgentCommand(db, "undo", {
    ...command,
    commandId: randomUUID(),
    baseRevision: head(db).revision,
    payload: { kind: "agentUndo", targetId: result.undoId },
  });
  assert.deepEqual(getRecord(db, id)?.links, []);
  assert.equal(getRecord(db, id)?.body, original);
  assert.equal(getRecord(db, id)?.triaged, false);
  send({ kind: "recordLink", id, itemId: root, role: "related" });
  send({ kind: "trash", id: root });
  assert.equal(getRecord(db, id)?.links[0].itemId, root);
  send({ kind: "restore", id: root });
  const restored = openDatabase(":memory:");
  const memo = "# 周报写作约定\n保留原文与日期。\n";
  putAgentDocument(db, "MEMORY.md", memo);
  const content = JSON.parse(exportJson(db));
  importJson(restored, JSON.stringify(content));
  assert.equal(getRecord(restored, id)?.body, original);
  assert.equal(getRecord(restored, id)?.links[0].itemId, root);
  assert.notEqual(head(restored).epoch, epoch);
  assert.equal(getAgentDocument(restored, "MEMORY.md").body, memo);
  const old = openDatabase(":memory:");
  delete content.data.records;
  delete content.data.changeSets;
  delete content.data.agentDocuments;
  delete content.data.revision;
  content.version = 1;
  content.schemaVersion = 1;
  content.checksum = digest(JSON.stringify(content.data));
  importJson(old, JSON.stringify(content));
  assert.equal(versionOf(old), schemaVersion);
  assert.equal(getRecord(old, id), null);
  send({ kind: "trash", id: root });
  send({ kind: "permanent", id: root });
  assert.equal(getRecord(db, id)?.body, original);
  assert.deepEqual(getRecord(db, id)?.links, []);
  old.close();
  restored.close();
  db.close();
});

test("T06 — record filtering preserves Unicode and workspace date boundaries", () => {
  const { db, send } = scenario();
  putSettings(db, { timezone: "America/Los_Angeles", theme: "system" });

  const late = randomUUID(),
    midnight = randomUUID(),
    occurred = randomUUID();
  send(
    { kind: "recordCreate", id: late, body: "Re\u0301sume\u0301 50% +" },
    {
      now: new Date("2026-12-02T07:59:59Z"),
    },
  );
  send(
    { kind: "recordCreate", id: midnight, body: "Résumé after midnight" },
    {
      now: new Date("2026-12-02T08:00:00Z"),
    },
  );
  send(
    {
      kind: "recordCreate",
      id: occurred,
      body: "Résumé",
      occurredOn: "2026-12-01",
    },
    {
      now: new Date("2026-12-15T12:00:00Z"),
    },
  );

  const filter = { query: "RÉSUMÉ", from: "2026-12-01", to: "2026-12-01" };
  assert.deepEqual(
    recordPage(db, filter).rows.map(({ id }) => id),
    [late],
  );
  assert.deepEqual(
    recordPage(db, { ...filter, dateField: "occurrence" }).rows.map(
      ({ id }) => id,
    ),
    [occurred, late],
  );
  db.close();
});
