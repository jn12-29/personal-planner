import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { agentSocketPath } from "../server/config.js";
import { serve } from "../server/http.js";
import type { Payload } from "../shared/commands.ts";
import type {
  AgentActivity,
  Bootstrap,
  CommandResult,
  Item,
} from "../shared/model.ts";
import { agentRequest, freePort, temporary } from "./helpers.ts";

test("AG01–AG04 — local CLI, atomic preview/apply, concurrency and browser undo", async (t) => {
  const storage = await temporary();
  t.after(() => storage.dispose());
  const assets = join(storage.directory, "assets");
  await mkdir(assets);
  await writeFile(join(assets, "index.html"), "<title>Fixture</title>");
  const config = join(storage.directory, "agent.yaml");
  await writeFile(
    config,
    JSON.stringify({
      server: { bind: "100.64.0.1", port: 5173, allowedIps: ["100.64.0.2"] },
      storage: { dataDir: storage.dataDir, backupDir: storage.backupDir },
      agent: { enabled: true },
    }),
  );
  const host = await serve(
    {
      ...storage,
      bind: "127.0.0.1",
      port: await freePort(),
      allowedIps: ["127.0.0.1"],
      hostnames: [],
      agentEnabled: true,
    },
    { assetDir: assets, autoBackup: false, signals: false },
  );
  t.after(() => host.stop());
  const socket = agentSocketPath(storage.dataDir);
  assert.equal((await lstat(dirname(socket))).mode & 0o777, 0o700);
  assert.equal((await lstat(socket)).mode & 0o777, 0o600);
  assert.equal((await fetch(host.origin + "/api/agent/v2/describe")).status, 404);

  const cli = (args: string[], body?: object) =>
    new Promise<{ status: number; data: unknown }>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          "server/agent-cli.ts",
          "--config",
          config,
          ...args,
        ],
        (error, out, err) => {
          try {
            resolve({
              status: error ? Number(error.code) : 0,
              data: JSON.parse(error ? err : out),
            });
          } catch {
            reject(error ?? new Error(err || out));
          }
        },
      );
      child.stdin?.end(body && JSON.stringify(body));
    });
  const describe = await cli(["describe"]);
  assert.equal(describe.status, 0);
  assert.ok(!Object.hasOwn(describe.data as object, "apiVersion"));
  assert.equal(
    (describe.data as { writes: { apply: { path: string } } }).writes.apply.path,
    "/api/agent/apply",
  );
  assert.ok(
    (describe.data as { schemas: { batch: { properties: object } } }).schemas
      .batch.properties,
  );
  const badQuery = await cli(["workspace", "unknown"]);
  assert.equal(badQuery.status, 1);
  assert.equal((badQuery.data as { code: string }).code, "BAD_QUERY");

  const local = (path: string, body?: object) =>
    agentRequest(storage.dataDir, path, body);
  const read = async () => {
    const result = await local("/workspace");
    assert.equal(result.status, 200);
    return result.data as Bootstrap;
  };
  const activities = async () => {
    const result = await local("/agent-activity");
    assert.equal(result.status, 200);
    return (result.data as { rows: AgentActivity[] }).rows;
  };
  const client = randomUUID();
  const browser = (body: object) =>
    fetch(host.origin + "/api/commands", {
      method: "POST",
      headers: { Origin: host.origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const human = async (payload: Payload) => {
    const snapshot = await read();
    const res = await browser({
      clientId: client,
      commandId: randomUUID(),
      epoch: snapshot.epoch,
      baseRevision: snapshot.revision,
      payload,
    });
    assert.equal(res.status, 200, await res.text());
  };
  const inbox = randomUUID();
  const parent = randomUUID();
  await human({
    kind: "create",
    title: "准备换驾照",
    notes: "原始记录",
    id: inbox,
  });
  await human({
    kind: "create",
    title: "个人证件",
    id: parent,
    attention: "none",
  });
  const scoped = await cli(["workspace", "inbox"]);
  assert.equal(scoped.status, 0);
  assert.deepEqual(
    (scoped.data as { items: Item[] }).items.map(({ id }) => id),
    [inbox],
  );
  const before = await read();
  const child = randomUUID();
  const agent = randomUUID();
  const batch = {
    clientId: agent,
    commandId: randomUUID(),
    epoch: before.epoch,
    baseRevision: before.revision,
    payload: {
      kind: "agentBatch",
      summary: "整理换证准备",
      actions: [
        { kind: "move", id: inbox, parentId: parent, attention: "next" },
        {
          kind: "update",
          id: inbox,
          fields: { title: "查换证材料" },
          base: { title: "准备换驾照" },
        },
        { kind: "create", id: child, parentId: inbox, title: "查预约时间" },
      ],
    },
  };
  const preview = await cli(["preview"], batch);
  assert.equal(preview.status, 0);
  assert.equal((preview.data as { preview: boolean }).preview, true);
  assert.ok(
    (preview.data as CommandResult).patch.items.some(({ id }) => id === child),
  );
  assert.deepEqual(await read(), before);
  assert.deepEqual(await activities(), []);
  assert.equal((await browser(batch)).status, 422);

  const invalid = {
    ...batch,
    payload: {
      ...batch.payload,
      actions: [
        ...batch.payload.actions,
        { kind: "complete", id: randomUUID() },
      ],
    },
  };
  const rolledBack = await local("/apply", invalid);
  assert.equal(rolledBack.status, 422);
  assert.deepEqual(rolledBack.data, {
    code: "NOT_FOUND",
    message: "找不到该事项。",
    actionIndex: 3,
  });
  assert.deepEqual(await read(), before);
  assert.equal(
    (
      await local("/apply", {
        ...batch,
        payload: {
          ...batch.payload,
          actions: [{ kind: "permanent", id: null }],
        },
      })
    ).status,
    422,
  );

  await human({
    kind: "update",
    id: inbox,
    fields: { notes: "新补充" },
    base: { notes: "原始记录" },
  });
  const stale = await local("/apply", batch);
  assert.equal(stale.status, 409);
  assert.equal((stale.data as { code: string }).code, "REVISION_CHANGED");
  const fresh = { ...batch, baseRevision: (await read()).revision };
  const applied = await cli(["apply"], fresh);
  assert.equal(applied.status, 0);
  assert.equal((applied.data as CommandResult).undoId, batch.commandId);
  assert.deepEqual((await local("/apply", fresh)).data, applied.data);
  assert.equal((await local("/apply", batch)).status, 409);
  const [entry] = await activities();
  assert.equal(entry.summary, batch.payload.summary);
  assert.ok(entry.undoable);
  assert.ok(entry.items.some(({ id }) => id === child));
  await human({ kind: "undo", targetId: batch.commandId }).then(
    () => assert.fail("A personal undo must not target an Agent batch"),
    (error) => assert.match(error.message, /UNDO_EXPIRED/),
  );
  await human({ kind: "agentUndo", targetId: batch.commandId });
  const after = await read();
  assert.equal(
    after.items.some(({ id }) => id === child),
    false,
  );
  assert.deepEqual(
    after.items
      .filter(({ id }) => id === inbox)
      .map(({ title, notes, attention, parentId }) => ({
        title,
        notes,
        attention,
        parentId,
      })),
    [
      {
        title: "准备换驾照",
        notes: "新补充",
        attention: "inbox",
        parentId: null,
      },
    ],
  );
  assert.equal((await activities())[0].undoable, false);

  const fieldBatch = {
    clientId: agent,
    commandId: randomUUID(),
    epoch: after.epoch,
    baseRevision: after.revision,
    payload: {
      kind: "agentBatch",
      summary: "润色标题",
      actions: [
        {
          kind: "update",
          id: inbox,
          fields: { title: "续期驾照" },
          base: { title: "准备换驾照" },
        },
      ],
    },
  };
  assert.equal((await local("/apply", fieldBatch)).status, 200);
  await human({
    kind: "update",
    id: inbox,
    fields: { notes: "保留人工补充" },
    base: { notes: "新补充" },
  });
  const undone = await cli(["undo"], {
    clientId: agent,
    commandId: randomUUID(),
    epoch: after.epoch,
    baseRevision: (await read()).revision,
    payload: { kind: "agentUndo", targetId: fieldBatch.commandId },
  });
  assert.equal(undone.status, 0);
  const item = (await read()).items.find(({ id }) => id === inbox);
  assert.equal(item?.notes, "保留人工补充");
  assert.equal(item?.title, "准备换驾照");

  const nextBatch = {
    ...fieldBatch,
    commandId: randomUUID(),
    baseRevision: (await read()).revision,
  };
  assert.equal((await local("/apply", nextBatch)).status, 200);
  await human({
    kind: "update",
    id: inbox,
    fields: { title: "手动调整标题" },
    base: { title: "续期驾照" },
  });
  const undoConflict = await local("/undo", {
    clientId: agent,
    commandId: randomUUID(),
    epoch: after.epoch,
    baseRevision: (await read()).revision,
    payload: { kind: "agentUndo", targetId: nextBatch.commandId },
  });
  assert.equal(undoConflict.status, 409);
  assert.equal((undoConflict.data as { code: string }).code, "UNDO_CONFLICT");
  assert.equal(
    (await read()).items.find(({ id }) => id === inbox)?.title,
    "手动调整标题",
  );

  await host.stop();
  await assert.rejects(lstat(socket), { code: "ENOENT" });
});
