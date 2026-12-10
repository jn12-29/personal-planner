import { loadChangeIntent } from "../server/change-intents.ts";
import { overlay } from "../server/change-overlay.ts";
import { saveChangeDraft } from "../server/change-sets.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import test from "node:test";
import {
  backupDatabase,
  backupStatus,
  lockData,
  restoreDatabase,
} from "../server/backup.ts";
import {
  getItem,
  head,
  integrity,
  items,
  openDatabase,
  versionOf,
} from "../server/db.ts";
import { exportJson, exportMarkdown } from "../server/export.ts";
import { serve } from "../server/http.js";
import { freePort, scenario, temporary } from "./helpers.ts";

test("D01 D02 D04 R02 — snapshots during WAL writes, failed copy, verified replacement and JSON restore", async () => {
  const storage = await temporary();
  try {
    await mkdir(storage.dataDir);
    const live = join(storage.dataDir, "planner.sqlite");
    let db = openDatabase(live);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint=0;");
    const { create, send } = scenario(db);
    const id = create("已提交");
    send({
      kind: "update",
      id,
      fields: { plannedDate: "2026-12-01" },
      base: { plannedDate: null },
    });
    send({
      kind: "repeat",
      id,
      rule: { period: "week", interval: 1, endDate: null },
    });
    for (const title of ["Proposal A", "Proposal B"])
      loadChangeIntent(db, {
        id: randomUUID(),
        name: "batch.json",
        intent: { actions: [{ kind: "create", title }] },
      });
    const pending = overlay(db);
    const edits = [
      {
        groupId: pending.file.groups[1].id,
        action: 0,
        key: "title",
        value: "Reviewed B",
      },
    ];
    saveChangeDraft(db, {
      ...pending.draft,
      selected: [pending.file.groups[0].id],
      edits,
    });
    db.exec("BEGIN IMMEDIATE");
    db.prepare(
      "UPDATE items SET body = json_set(body, '$.notes', 'uncommitted') WHERE id = ?",
    ).run(id);
    const original = await backupDatabase(storage).finally(() =>
      db.exec("ROLLBACK"),
    );
    const initialEpoch = head(db).epoch;
    const archived = openDatabase(join(original.path, "planner.sqlite"), true);
    integrity(archived);
    assert.equal(getItem(archived, id)!.recurrence!.period, "week");
    assert.equal(getItem(archived, id)!.notes, "");
    archived.close();
    create("较新的事项");

    const unusable = join(storage.directory, "regular-file");
    await writeFile(unusable, "Can neither create backups nor copy here.");
    await assert.rejects(backupDatabase({ ...storage, backupDir: unusable }));
    assert.equal(
      (await backupStatus(storage)).lastSuccess,
      original.lastSuccess,
    );
    assert.ok((await backupStatus(storage)).lastError);
    assert.ok(
      (await readdir(storage.backupDir)).includes(
        original.path.split("/").at(-1)!,
      ),
    );

    const copyFailed = await backupDatabase({ ...storage, syncDir: unusable });
    assert.match(copyFailed.lastError ?? "", /SYNC_COPY/);
    assert.equal(copyFailed.copiedAt, null);
    assert.ok(
      (await readdir(storage.backupDir)).includes(
        original.path.split("/").at(-1)!,
      ),
    );
    const syncDir = join(storage.directory, "sync");
    const copied = await backupDatabase({ ...storage, syncDir });
    assert.ok(copied.copiedAt);
    assert.ok(
      JSON.parse(
        await readFile(
          join(syncDir, copied.path.split("/").at(-1)!, "manifest.json"),
          "utf8",
        ),
      ).hash,
    );

    const release = await lockData(storage.dataDir);
    await assert.rejects(
      () => restoreDatabase(storage, original.path),
      /data directory is in use/,
    );
    await release();
    const exportContent = exportJson(db);
    const markdown = exportMarkdown(db);
    assert.match(markdown, /^# Personal Planner\n/);
    assert.match(markdown, /已提交/);
    db.close();

    const restored = await restoreDatabase(storage, original.path);
    assert.ok(restored.previousPath);
    db = openDatabase(live);
    assert.deepEqual(
      items(db).map((item) => item.title),
      ["已提交"],
    );
    assert.notEqual(head(db).epoch, initialEpoch);
    assert.equal(overlay(db).file.groups.length, 2);
    assert.deepEqual(overlay(db).draft.edits, edits);
    assert.throws(
      () =>
        scenario(db).send({ kind: "complete", id }, { epoch: initialEpoch }),
      /工作区已恢复/,
    );
    db.close();

    const bad = join(storage.directory, "corrupt.json");
    await writeFile(bad, exportContent.replace("较新的事项", "tampered"));
    await assert.rejects(() => restoreDatabase(storage, bad), /checksum/);
    db = openDatabase(live, true);
    assert.equal(items(db).length, 1);
    db.close();
    const exported = join(storage.directory, "copy.json");
    await writeFile(exported, exportContent);
    await restoreDatabase(storage, exported);
    db = openDatabase(live, true);
    assert.equal(items(db).length, 2);
    assert.deepEqual(overlay(db).draft.selected, [pending.file.groups[0].id]);
    assert.deepEqual(overlay(db).draft.edits, edits);
    integrity(db);
    db.close();
  } finally {
    await storage.dispose();
  }
});

test("S03 S04 S05 — HTTP guards, content type, protected files and port collision", async () => {
  const storage = await temporary();
  const assets = join(storage.directory, "assets");
  await mkdir(assets);
  await writeFile(
    join(assets, "index.html"),
    "<!doctype html><title>fixture</title>",
  );
  const port = await freePort();
  const options = { assetDir: assets, autoBackup: false, signals: false };
  const config = {
    ...storage,
    bind: "127.0.0.1",
    port,
    allowedIps: ["127.0.0.1"],
    hostnames: [],
  };
  const host = await serve(config, options);
  const get = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(host.origin + path, { headers }, (res) => {
        let body = "";
        res.setEncoding("utf8").on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode!, body }));
      });
      req.on("error", reject).end();
    });
  try {
    assert.equal((await get("/")).status, 200);
    assert.equal((await get("/api/bootstrap")).status, 200);
    assert.equal(
      (await get("/api/bootstrap", { Host: "unlisted.example" })).status,
      403,
    );
    const body = JSON.stringify({});
    for (const origin of [undefined, "null", "https://unlisted.example"]) {
      const res = await fetch(host.origin + "/api/commands", {
        method: "POST",
        body,
        headers: {
          "Content-Type": "application/json",
          ...(origin ? { Origin: origin } : {}),
        },
      });
      assert.equal(res.status, 403);
    }
    const wrongType = await fetch(host.origin + "/api/commands", {
      method: "POST",
      body,
      headers: { Origin: host.origin, "Content-Type": "text/plain" },
    });
    assert.equal(wrongType.status, 415);
    for (const name of [
      "/planner.sqlite",
      "/backup-status.json",
      "/production.yaml",
      "/..%2Fdata%2Fplanner.sqlite",
    ]) {
      assert.equal((await get(name)).status, 404);
    }
    const boot = JSON.parse((await get("/api/bootstrap")).body);
    const committed = await fetch(host.origin + "/api/commands", {
      method: "POST",
      headers: { Origin: host.origin, "Content-Type": "application/json" },
      body: JSON.stringify({
        clientId: randomUUID(),
        commandId: randomUUID(),
        epoch: boot.epoch,
        baseRevision: boot.revision,
        payload: {
          kind: "create",
          id: randomUUID(),
          title: "<svg>literal</svg>",
        },
      }),
    });
    assert.equal(committed.status, 200);
    assert.equal(
      (await committed.json()).patch.items[0].title,
      "<svg>literal</svg>",
    );
    await assert.rejects(
      () =>
        serve(
          { ...config, dataDir: join(storage.directory, "second") },
          options,
        ),
      /EADDRINUSE/,
    );
    assert.equal(
      JSON.parse((await get("/api/bootstrap")).body).revision,
      boot.revision + 1,
    );
  } finally {
    await host.stop();
  }

  const denied = await serve(
    { ...config, allowedIps: ["100.70.0.2"] },
    options,
  );
  try {
    for (const path of [
      "/",
      "/index.html",
      "/api/bootstrap",
      "/api/export?format=json",
    ]) {
      const no = await fetch(denied.origin + path, {
        headers: { "X-Forwarded-For": "100.70.0.2" },
      });
      assert.equal(no.status, 403);
      assert.equal(await no.text(), "Forbidden");
    }
  } finally {
    await denied.stop();
    await storage.dispose();
  }
});

test("D03 — startup snapshots a database before a failed migration", async () => {
  const storage = await temporary();
  try {
    await mkdir(storage.dataDir);
    const assets = join(storage.directory, "dist");
    await mkdir(assets);
    await writeFile(join(assets, "index.html"), "<title>fixture</title>");
    const live = join(storage.dataDir, "planner.sqlite");
    const db = openDatabase(live);
    db.exec(
      "CREATE TABLE items(original TEXT); INSERT INTO items VALUES ('original');",
    );
    db.close();
    await assert.rejects(
      () =>
        serve(
          {
            ...storage,
            bind: "127.0.0.1",
            port: 32111,
            allowedIps: ["127.0.0.1"],
            hostnames: [],
          },
          { signals: false, autoBackup: false, assetDir: assets },
        ),
      /already exists/,
    );
    const [snapshot] = await readdir(storage.backupDir);
    const archived = openDatabase(
      join(storage.backupDir, snapshot, "planner.sqlite"),
      true,
    );
    assert.equal(versionOf(archived), 0);
    assert.equal(
      archived.prepare("SELECT original FROM items").get()!.original,
      "original",
    );
    archived.close();
    const checked = openDatabase(live, true);
    assert.equal(versionOf(checked), 0);
    assert.equal(
      checked.prepare("SELECT original FROM items").get()!.original,
      "original",
    );
    checked.close();
    const rollbackDir = join(storage.directory, "rollback");
    await restoreDatabase(
      { ...storage, dataDir: rollbackDir },
      join(storage.backupDir, snapshot),
      { preserveSchema: true },
    );
    const rollback = openDatabase(join(rollbackDir, "planner.sqlite"), true);
    assert.equal(versionOf(rollback), 0);
    assert.equal(
      rollback.prepare("SELECT original FROM items").get()!.original,
      "original",
    );
    rollback.close();
  } finally {
    await storage.dispose();
  }
});

test("S05 — empty/malformed whitelist and unavailable bind address fail closed", async () => {
  const { loadProduction } = await import("../server/config.js");
  const { stringify } = await import("yaml");
  const storage = await temporary();
  try {
    const configFile = join(storage.directory, "fixture.yaml");
    const port = await freePort();
    const assets = join(storage.directory, "assets");
    await mkdir(assets);
    await writeFile(join(assets, "index.html"), "<title>fixture</title>");
    const document = {
      server: { bind: "100.64.1.1", port, allowedIps: [] as string[] },
      storage: { dataDir: storage.dataDir, backupDir: storage.backupDir },
    };
    await writeFile(configFile, stringify(document));
    assert.throws(() => loadProduction(configFile), /allowedIps/);
    document.server.allowedIps = ["100.66.0.0/24"];
    await writeFile(configFile, stringify(document));
    assert.throws(() => loadProduction(configFile), /single Tailscale IP/);
    document.server.allowedIps = ["100.66.0.2"];
    await writeFile(configFile, stringify(document));
    await assert.rejects(
      () =>
        serve(loadProduction(configFile), {
          signals: false,
          autoBackup: false,
          assetDir: assets,
        }),
      /EADDRNOTAVAIL/,
    );
    await assert.rejects(() =>
      fetch("http://127.0.0.1:" + port + "/api/health"),
    );
  } finally {
    await storage.dispose();
  }
});

test("S01 S03 — loopback shares production data and accepts the configured proxy origin", async () => {
  const storage = await temporary();
  const assets = join(storage.directory, "assets");
  await mkdir(assets);
  await writeFile(
    join(assets, "index.html"),
    "<title>Shared production site</title>",
  );
  const port = await freePort();
  const proxyOrigin = new URL("https://planner.example.com");
  const host = await serve(
    {
      ...storage,
      bind: "::1",
      port,
      allowedIps: ["::1"],
      hostnames: [],
      loopback: true,
      loopbackProxyOrigin: proxyOrigin,
    },
    { assetDir: assets, signals: false, autoBackup: false },
  );
  const loopback = "http://127.0.0.1:" + port;
  const requestStatus = (
    url: string,
    headers: Record<string, string>,
    body?: string,
  ) =>
    new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        url,
        { method: body === undefined ? "GET" : "POST", headers },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode!));
        },
      );
      req.on("error", reject).end(body);
    });
  try {
    assert.equal(
      await (await fetch(loopback)).text(),
      await (await fetch(host.origin)).text(),
    );
    const boot = await (await fetch(host.origin + "/api/bootstrap")).json();
    const request = {
      clientId: randomUUID(),
      commandId: randomUUID(),
      epoch: boot.epoch,
      baseRevision: boot.revision,
      payload: { kind: "create", id: randomUUID(), title: "Shared record" },
    };
    const write = (origin: string) =>
      fetch(loopback + "/api/commands", {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });
    assert.equal((await write(host.origin)).status, 403);
    const proxyHost = { Host: proxyOrigin.host };
    assert.equal(await requestStatus(host.origin, proxyHost), 403);
    assert.equal(
      await requestStatus(host.origin, { Host: new URL(loopback).host }),
      403,
    );
    assert.equal(await requestStatus(loopback, proxyHost), 200);
    assert.equal((await write(loopback)).status, 200);

    const proxiedRequest = {
      ...request,
      commandId: randomUUID(),
      baseRevision: boot.revision + 1,
      payload: { ...request.payload, id: randomUUID(), title: "Proxy record" },
    };
    const proxyWrite = (origin: string) =>
      requestStatus(
        loopback + "/api/commands",
        { ...proxyHost, Origin: origin, "Content-Type": "application/json" },
        JSON.stringify(proxiedRequest),
      );
    assert.equal(await proxyWrite(loopback), 403);
    assert.equal(await proxyWrite(proxyOrigin.origin), 200);
    const shared = await (await fetch(host.origin + "/api/bootstrap")).json();
    assert.deepEqual(
      new Set(shared.items.map(({ id }: { id: string }) => id)),
      new Set([request.payload.id, proxiedRequest.payload.id]),
    );
  } finally {
    await host.stop();
    await storage.dispose();
  }
});

test("HTTPS — direct TLS, validated CA and exact HTTPS Origin", async () => {
  const { request } = await import("node:https");
  const { certificate } = await import("./tls.ts");
  const storage = await temporary();
  const tls = await certificate(storage.directory);
  const assets = join(storage.directory, "assets");
  await mkdir(assets);
  await writeFile(join(assets, "index.html"), "<title>TLS fixture</title>");
  const host = await serve(
    {
      ...storage,
      tls,
      bind: "127.0.0.1",
      port: await freePort(),
      allowedIps: ["127.0.0.1"],
      hostnames: [],
    },
    { assetDir: assets, signals: false, autoBackup: false },
  );
  const local = (path: string, method = "GET", origin?: string) =>
    new Promise<number>((resolve, reject) => {
      const options = {
        ca: tls.ca,
        method,
        headers: origin
          ? { Origin: origin, "Content-Type": "application/json" }
          : undefined,
      };
      const req = request(host.origin + path, options, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode!));
      });
      req.on("error", reject).end(origin ? "{}" : undefined);
    });
  try {
    assert.equal(await local("/api/health"), 200);
    assert.equal(
      await local(
        "/api/commands",
        "POST",
        host.origin.replace("https:", "http:"),
      ),
      403,
    );
    assert.equal(await local("/api/commands", "POST", host.origin), 422);
  } finally {
    await host.stop();
    await storage.dispose();
  }
});

test("Release — default macOS production startup is empty, loopback-only and durable", async () => {
  const storage = await temporary();
  const { loadProduction } = await import("../server/config.js");
  const config = loadProduction(undefined, storage.directory);
  assert.equal(config.bind, "127.0.0.1");
  assert.deepEqual(config.allowedIps, ["127.0.0.1"]);
  assert.equal(config.loopback, false);
  assert.throws(
    () => loadProduction(join(storage.directory, "explicit-missing.yaml")),
    /ENOENT/,
  );
  const assets = join(storage.directory, "public");
  const port = await freePort();
  let application: Awaited<ReturnType<typeof serve>> | undefined;
  const fixture = { ...config, port };
  try {
    await mkdir(assets);
    await writeFile(
      join(assets, "index.html"),
      "<title>Personal Planner</title>",
    );
    application = await serve(fixture, {
      assetDir: assets,
      signals: false,
      autoBackup: false,
    });
    const boot = () =>
      fetch(application!.origin + "/api/bootstrap").then((res) => res.json());
    const initial = await boot();
    assert.equal(initial.items.length, 0);
    assert.equal(initial.inboxRecords, 0);
    const record = randomUUID();
    const response = await fetch(application.origin + "/api/commands", {
      method: "POST",
      headers: {
        Origin: application.origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        clientId: randomUUID(),
        commandId: randomUUID(),
        epoch: initial.epoch,
        baseRevision: initial.revision,
        payload: { kind: "recordCreate", id: record, body: "首次启动记录" },
      }),
    });
    assert.equal(response.status, 200);
    await application.stop();
    application = await serve(fixture, {
      assetDir: assets,
      signals: false,
      autoBackup: false,
    });
    assert.equal((await boot()).inboxRecords, 0);
    const captured = await fetch(
      application.origin + "/api/records/" + record,
    ).then((res) => res.json());
    assert.equal(captured.body, "首次启动记录");
    assert.equal(captured.triaged, true);
  } finally {
    await application?.stop();
    await storage.dispose();
  }
});
