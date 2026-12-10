import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { bootstrap, history, search } from "../server/queries.ts";
import { getItem, head, openDatabase } from "../server/db.ts";
import { performanceBudgetMs, scenario } from "./helpers.ts";
import { seed } from "./fixture.ts";
import { recordPage } from "../server/records.ts";
import {
  overviewMarkdown,
  workspaceContext,
} from "../server/workspace-context.ts";
import { addDays, localDay } from "../shared/dates.ts";
import { loadChangeSet } from "../server/change-sets.ts";

export const p95 = (values: number[]) =>
  values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];

test("A23 T17 — service measurements with 5,000 active Items, 1,000 history and 10,000 Records", () => {
  const db = openDatabase(":memory:");
  seed(db, 5_000, 1_000, 10_000);
  const { send } = scenario(db);
  const initial = bootstrap(db, "development", "test");
  const plan = bootstrap(db, "development", "test", "plan");
  assert.equal(initial.items.length, 5_000);
  assert.equal(plan.items.length, 200);
  assert.equal(plan.revision, initial.revision);
  assert.equal(
    initial.items.filter((item) => item.attention === "now").length,
    100,
  );
  assert.equal(history(db, "done", 0, 0).total, 1_000);
  assert.equal(initial.inboxRecords, 150);
  assert.ok(!JSON.stringify(initial).includes("基准记录"));
  const root = initial.items.find((item) => !item.parentId)!;
  const now = new Date();
  const today = localDay(now, "Asia/Shanghai");
  const waiting = initial.items.find((item) => item.attention === "now")!;
  const far = initial.items.find((item) => item.title === "验证事项 200")!;
  assert.ok(!plan.items.some((item) => item.id === far.id));
  send({ kind: "wait", id: waiting.id });
  send({
    kind: "update",
    id: waiting.id,
    fields: { followupDate: today },
    base: { followupDate: null },
  });
  send({
    kind: "update",
    id: far.id,
    fields: { dueDate: addDays(today, 60) },
    base: { dueDate: null },
  });
  const dated = bootstrap(db, "development", "test", "plan");
  assert.ok(dated.items.some((item) => item.id === far.id));
  assert.ok(dated.items.some((item) => item.id === waiting.id));
  assert.deepEqual(dated.childCounts[root.id], initial.childCounts[root.id]);
  const headBeforeDraft = head(db);
  const pendingChange = randomUUID();
  loadChangeSet(db, {
    name: "fixture.json",
    file: {
      format: "personal-planner.changes",
      version: 1,
      id: pendingChange,
      epoch: headBeforeDraft.epoch,
      baseRevision: headBeforeDraft.revision,
      title: "独立待审文件",
      groups: [
        {
          id: randomUUID(),
          title: "暂存事项",
          actions: [
            { kind: "create", id: randomUUID(), title: "未保存进计划的建议" },
          ],
        },
      ],
    },
  });
  const clients = randomUUID();
  const commands: number[] = [];
  const searches: number[] = [];
  const firstResponse: number[] = [];
  const planResponse: number[] = [];
  const recordSearch: number[] = [];
  const recordPageTimes: number[] = [];
  const contextTimes: number[] = [];
  const contextSizes: number[] = [];
  const overviewTimes: number[] = [];
  const overviewSizes: number[] = [];
  for (let i = 0; i < 35; i++) {
    let start = performance.now();
    const searchResult = search(db, i % 2 ? "searchable" : "文献", "active", 0);
    searches.push(performance.now() - start);
    assert.ok(searchResult.total > 500);
    const item = initial.items[i + 10];
    start = performance.now();
    send(
      {
        kind: "update",
        id: item.id,
        fields: { title: item.title + " revised" },
        base: { title: item.title },
      },
      { clientId: clients },
    );
    commands.push(performance.now() - start);
    start = performance.now();
    JSON.stringify(bootstrap(db, "development", "test"));
    firstResponse.push(performance.now() - start);
    start = performance.now();
    JSON.stringify(bootstrap(db, "development", "test", "plan"));
    planResponse.push(performance.now() - start);
    start = performance.now();
    const results = recordPage(db, {
      query: i % 2 ? "末尾核验 50% +" : "Measurement",
      offset: i * 25,
      limit: 25,
      bodyLimit: 1200,
    });
    recordSearch.push(performance.now() - start);
    assert.equal(results.total, 1_000);
    assert.ok(results.rows.every((record) => record.truncated));
    start = performance.now();
    const listed = recordPage(db, {
      offset: i * 25,
      limit: 25,
      bodyLimit: 1200,
    });
    recordPageTimes.push(performance.now() - start);
    assert.equal(listed.total, 10_000);
    assert.equal(listed.rows.length, 25);
    start = performance.now();
    const context = workspaceContext(db, root.id, {
      depth: 2,
      limit: 25,
      offset: i * 25,
    });
    contextSizes.push(Buffer.byteLength(JSON.stringify(context)));
    contextTimes.push(performance.now() - start);
    start = performance.now();
    const text = overviewMarkdown(db, "test", { days: 30, limit: 50, now });
    overviewTimes.push(performance.now() - start);
    overviewSizes.push(Buffer.byteLength(text));
    assert.match(text, /## 远期截止[\s\S]*截止.*\n/);
    assert.ok(text.includes(far.title));
    assert.ok(text.includes("未保存进计划的建议 · 尚未应用"));
    assert.ok(!text.includes(pendingChange));
    assert.ok(text.includes("## 近期记录") && text.includes("## 实际结束"));
    assert.ok(!text.split("## 待审阅建议")[0].includes("未保存进计划的建议"));
    const inProgress = text.slice(
      text.indexOf("## 当前"),
      text.indexOf("## 接下来"),
    );
    const waitingTitle = getItem(db, waiting.id)!.title;
    assert.ok(!inProgress.includes(waitingTitle));
    assert.ok(
      text
        .slice(text.indexOf("## 等待与跟进"), text.indexOf("## 逾期截止"))
        .includes(waitingTitle),
    );
  }
  const numbers = {
    commandP95Ms: p95(commands),
    searchP95Ms: p95(searches),
    bootstrapSerializeP95Ms: p95(firstResponse),
    planSerializeP95Ms: p95(planResponse),
    planResponseBytes: Buffer.byteLength(JSON.stringify(plan)),
    fullResponseBytes: Buffer.byteLength(JSON.stringify(initial)),
    recordSearchP95Ms: p95(recordSearch),
    recordPageP95Ms: p95(recordPageTimes),
    contextP95Ms: p95(contextTimes),
    contextBytesMax: Math.max(...contextSizes),
    overviewP95Ms: p95(overviewTimes),
    overviewBytesMax: Math.max(...overviewSizes),
  };
  console.log("PERFORMANCE_SERVICE", JSON.stringify(numbers));
  assert.ok(numbers.commandP95Ms <= performanceBudgetMs(100));
  assert.ok(numbers.searchP95Ms <= performanceBudgetMs(200));
  assert.ok(numbers.bootstrapSerializeP95Ms <= performanceBudgetMs(100));
  assert.ok(numbers.planSerializeP95Ms <= performanceBudgetMs(100));
  assert.ok(numbers.recordSearchP95Ms <= performanceBudgetMs(200));
  assert.ok(numbers.recordPageP95Ms <= performanceBudgetMs(100));
  assert.ok(numbers.contextP95Ms <= performanceBudgetMs(200));
  assert.ok(numbers.overviewBytesMax <= 24_000);
  assert.ok(numbers.overviewP95Ms <= performanceBudgetMs(200));
  assert.equal(getItem(db, far.id)?.dueDate, addDays(today, 60));
  db.close();
});
