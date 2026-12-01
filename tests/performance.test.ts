import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { bootstrap, history, search } from "../server/queries.ts";
import { openDatabase } from "../server/db.ts";
import { scenario } from "./helpers.ts";
import { seed } from "./fixture.ts";
import { recordPage } from "../server/records.ts";
import { workspaceContext } from "../server/workspace-context.ts";

export const p95 = (values: number[]) =>
  values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];

test("A23 T17 — service measurements with 5,000 active Items, 1,000 history and 10,000 Records", () => {
  const db = openDatabase(":memory:");
  seed(db, 5_000, 1_000, 10_000);
  const { send } = scenario(db);
  const initial = bootstrap(db, "development", "test");
  assert.equal(initial.items.length, 5_000);
  assert.equal(
    initial.items.filter((item) => item.attention === "now").length,
    100,
  );
  assert.equal(history(db, "done", 0, 0).total, 1_000);
  assert.equal(initial.inboxRecords, 150);
  assert.ok(!JSON.stringify(initial).includes("基准记录"));
  const root = initial.items.find((item) => !item.parentId)!;
  const clients = randomUUID();
  const commands: number[] = [];
  const searches: number[] = [];
  const firstResponse: number[] = [];
  const recordSearch: number[] = [];
  const recordPageTimes: number[] = [];
  const contextTimes: number[] = [];
  const contextSizes: number[] = [];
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
  }
  const numbers = {
    commandP95Ms: p95(commands),
    searchP95Ms: p95(searches),
    bootstrapSerializeP95Ms: p95(firstResponse),
    recordSearchP95Ms: p95(recordSearch),
    recordPageP95Ms: p95(recordPageTimes),
    contextP95Ms: p95(contextTimes),
    contextBytesMax: Math.max(...contextSizes),
  };
  console.log("PERFORMANCE_SERVICE", JSON.stringify(numbers));
  assert.ok(numbers.commandP95Ms <= 100);
  assert.ok(numbers.searchP95Ms <= 200);
  assert.ok(numbers.bootstrapSerializeP95Ms <= 100);
  assert.ok(numbers.recordSearchP95Ms <= 200);
  assert.ok(numbers.recordPageP95Ms <= 100);
  assert.ok(numbers.contextP95Ms <= 200);
  db.close();
});
