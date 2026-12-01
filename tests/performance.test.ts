import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { bootstrap, history, search } from "../server/queries.ts";
import { openDatabase } from "../server/db.ts";
import { scenario } from "./helpers.ts";
import { seed } from "./fixture.ts";

export const p95 = (values: number[]) =>
  values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];

test("A23 — service measurements with 5,000 active, 1,000 history and six populated levels", () => {
  const db = openDatabase(":memory:");
  seed(db);
  const { send } = scenario(db);
  const initial = bootstrap(db, "development", "test");
  assert.equal(initial.items.length, 5_000);
  assert.equal(
    initial.items.filter((item) => item.attention === "now").length,
    100,
  );
  assert.equal(history(db, "done", 0, 0).total, 1_000);
  const clients = randomUUID();
  const commands: number[] = [];
  const searches: number[] = [];
  const firstResponse: number[] = [];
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
  }
  const numbers = {
    commandP95Ms: p95(commands),
    searchP95Ms: p95(searches),
    bootstrapSerializeP95Ms: p95(firstResponse),
  };
  console.log("PERFORMANCE_SERVICE", JSON.stringify(numbers));
  assert.ok(numbers.commandP95Ms <= 100);
  assert.ok(numbers.searchP95Ms <= 200);
  assert.ok(numbers.bootstrapSerializeP95Ms <= 100);
  db.close();
});
