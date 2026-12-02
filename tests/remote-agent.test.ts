import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import packageInfo from "../cli/package.json" with { type: "json" };
import { serve } from "../server/http.js";
import { freePort, temporary } from "./helpers.ts";

const run = promisify(execFile);

test("T07 T08 T09 — packed CLI uses the same HTTP access boundary as the browser", async () => {
  const storage = await temporary();
  const temporaryPrefix = join(storage.directory, "install");
  const assets = join(storage.directory, "assets");
  const config = {
    ...storage,
    bind: "127.0.0.1",
    port: await freePort(),
    allowedIps: ["127.0.0.1"],
    hostnames: [],
  };
  const options = { assetDir: assets, autoBackup: false, signals: false };
  let host: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    await mkdir(assets);
    await writeFile(join(assets, "index.html"), "<title>Fixture</title>");
    const release = join(storage.directory, "release");
    await run("npm", ["run", "--silent", "pack:cli", "--", release]);
    const tarball = join(release, "planner-cli.tgz");
    assert.equal(
      (await readFile(join(release, "SHA256SUMS"), "utf8")).trim(),
      createHash("sha256")
        .update(await readFile(tarball))
        .digest("hex") + "  planner-cli.tgz",
    );
    const install = () =>
      run("npm", [
        "install",
        "-g",
        "--offline",
        "--no-audit",
        "--no-fund",
        "--prefix",
        temporaryPrefix,
        tarball,
      ]);
    await install();
    const executable = join(temporaryPrefix, "bin", "planner");
    const { PLANNER_SERVER: _existingServer, ...env } = process.env;
    const cliOptions = {
      cwd: storage.directory,
      env: { ...env, XDG_CONFIG_HOME: storage.directory },
    };
    const cli = async (...args: string[]) =>
      JSON.parse((await run(executable, args, cliOptions)).stdout);
    const help = (await run(executable, ["apply", "--help"], cliOptions))
      .stdout;
    assert.match(help, /exact|same file and commandId/);

    host = await serve(config, options);
    const origin = host.origin;
    assert.equal(
      (await run(executable, ["--version"], cliOptions)).stdout.trim(),
      packageInfo.version,
    );
    const connection = await cli("config", "set", "server", origin);
    await install();
    assert.deepEqual(await cli("config", "show"), connection);
    const doctor = await cli("doctor");
    assert.equal(doctor.mode, "production");
    assert.equal(doctor.apiVersion, 2);
    assert.equal(doctor.cliVersion, packageInfo.version);
    assert.equal(doctor.serverVersion, packageInfo.version);
    const describe = await cli("describe", "--json");
    assert.equal(describe.writes.apply.path, "/api/agent/v2/apply");
    assert.equal(
      describe.writes.changesLoad.path,
      "/api/agent/v2/changes/load",
    );
    const alpha = await cli(
      "item",
      "add",
      "实测中文 + Quotes",
      "--attention",
      "next",
    );
    const beta = await cli("item", "add", "Second item");
    const page = await cli("workspace", "active", "--limit", "1");
    assert.equal(page.items.length, 1);
    assert.equal(page.total, 2);
    assert.equal(page.nextOffset, 1);

    const snapshot = await (await fetch(origin + "/api/bootstrap")).json();
    assert.equal(snapshot.epoch, page.epoch);
    assert.equal(snapshot.revision, beta.revision);
    assert.ok(
      snapshot.items.some(
        ({ title }: { title: string }) => title === "实测中文 + Quotes",
      ),
    );
    const item = alpha.patch.items[0];
    const envelope = {
      clientId: randomUUID(),
      commandId: randomUUID(),
      epoch: snapshot.epoch,
      baseRevision: snapshot.revision,
      payload: {
        kind: "agentBatch",
        summary: "Complete a fixture item",
        actions: [{ kind: "complete", id: item.id }],
      },
    };
    const crossOrigin = await fetch(origin + "/api/agent/v2/apply", {
      method: "POST",
      headers: {
        Origin: "https://unlisted.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(envelope),
    });
    assert.equal(crossOrigin.status, 403);
    const fakeHost = await new Promise<number>((resolve, reject) => {
      const req = request(
        origin + "/api/agent/v2/describe",
        { headers: { Host: "unlisted.example" } },
        (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode!));
        },
      );
      req.on("error", reject).end();
    });
    assert.equal(fakeHost, 403);
    const planFile = join(storage.directory, "batch.json");
    await writeFile(planFile, JSON.stringify(envelope));
    assert.equal((await cli("preview", "--file", planFile)).preview, true);
    assert.equal(
      (await cli("workspace", "active")).revision,
      snapshot.revision,
    );
    const submitted = await cli("apply", "--file", planFile);
    assert.equal(submitted.patch.items[0].lifecycle, "done");
    assert.deepEqual(await cli("apply", "--file", planFile), submitted);
    const undone = await cli("undo", submitted.undoId);
    assert.equal(undone.patch.items[0].lifecycle, "open");
    const captured = await cli(
      "capture",
      "待整理的实验现象。",
      "--remind-on-home",
    );
    const recordId = captured.patch.records[0].id;
    assert.equal(
      (await cli("record", "show", recordId)).body,
      "待整理的实验现象。",
    );
    assert.equal(
      (await cli("workspace", "inbox")).records.rows[0].id,
      recordId,
    );
    assert.equal(
      (await cli("record", "list", "--scope", "home")).rows[0].id,
      recordId,
    );
    const memory = await fetch(origin + "/api/agent/v2/memory.md");
    assert.match(memory.headers.get("content-type") ?? "", /^text\/markdown/);
    assert.equal(memory.headers.get("cache-control"), "no-store");
    const summary = await memory.text();
    const cliSummary = (await run(executable, ["memory"], cliOptions)).stdout;
    for (const text of [summary, cliSummary]) {
      assert.match(text, /待整理的实验现象/);
      assert.ok(!text.includes(recordId));
    }
    const before = await cli("workspace", "active", "--limit", "1");
    const intent = {
      title: "Draft from an independent machine",
      actions: [
        {
          kind: "create",
          title: "Follow-up suggestion",
          parent: "实测中文 + Quotes",
        },
      ],
    };
    await writeFile(
      join(storage.directory, "intent.json"),
      JSON.stringify(intent),
    );
    await writeFile(
      join(storage.directory, "context.json"),
      JSON.stringify(before),
    );
    await assert.rejects(
      run(executable, ["changes", "prepare", "intent.json"], cliOptions),
      { code: 2 },
    );
    const staged = await cli(
      "changes",
      "load",
      "intent.json",
      "--context",
      "context.json",
    );
    const file = staged.file;
    await writeFile(
      join(storage.directory, "retry.json"),
      JSON.stringify({
        id: file.id,
        name: "intent.json",
        context: { epoch: before.epoch, revision: before.revision },
        intent,
      }),
    );
    assert.deepEqual(
      await cli("changes", "load", "--file", "retry.json"),
      staged,
    );
    assert.ok(!Object.hasOwn(staged, "loadHash"));
    await writeFile(
      join(storage.directory, "complete.json"),
      JSON.stringify(file),
    );
    await assert.rejects(
      run(
        executable,
        ["changes", "load", "complete.json", "--replace"],
        cliOptions,
      ),
      { code: 2 },
    );
    assert.equal((await fetch(origin + "/api/agent/v1/describe")).status, 404);
    assert.equal(file.groups[0].actions[0].parentId, item.id);
    assert.equal(staged.state, "open");
    assert.equal(staged.url, "/?changes=" + file.id);
    assert.equal(
      (await cli("workspace", "active", "--limit", "1")).revision,
      before.revision,
    );
    await writeFile(
      join(storage.directory, "invalid.json"),
      Buffer.from([0xff, 0xfe]),
    );
    await assert.rejects(
      run(
        executable,
        ["changes", "load", "invalid.json", "--replace"],
        cliOptions,
      ),
      { code: 2 },
    );
    assert.equal((await cli("changes", "show")).file.id, file.id);
    const draft = await fetch(
      origin + "/api/agent/v2/changes/" + file.id + "/draft",
      {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({
          ...staged.draft,
          edits: [
            {
              groupId: file.groups[0].id,
              action: 0,
              key: "title",
              value: "Title confirmed in browser",
            },
          ],
        }),
      },
    );
    assert.equal(draft.status, 200);
    assert.equal(
      (await cli("changes", "show")).groups[0].final[0].title,
      "Title confirmed in browser",
    );
    const preview = await cli("changes", "preview", file.id, "--all");
    assert.equal(preview.patch.items[0].title, "Title confirmed in browser");
    assert.equal(preview.identity.draftRevision, 1);
    await assert.rejects(
      run(executable, ["changes", "apply", file.id], cliOptions),
      { code: 2 },
    );
    const selectionPath = join(storage.directory, "selection.json");
    await writeFile(selectionPath, JSON.stringify(preview.identity));
    const executed = await cli(
      "changes",
      "apply",
      file.id,
      "--file",
      selectionPath,
    );
    assert.equal(executed.patch.items[0].title, "Title confirmed in browser");
    assert.deepEqual(
      await cli("changes", "apply", file.id, "--file", selectionPath),
      executed,
    );
    await cli("undo", executed.undoId);
    assert.equal((await cli("changes", "show", file.id)).state, "undone");

    await host.stop();
    host = await serve({ ...config, allowedIps: ["100.64.0.2"] }, options);
    for (const path of [
      "/",
      "/api/agent/v2/describe",
      "/api/agent/v2/workspace",
      "/api/agent/v2/memory.md",
    ]) {
      const rejected: Response = await fetch(host.origin + path, {
        headers: { "X-Forwarded-For": "100.64.0.2" },
      });
      assert.equal(rejected.status, 403);
    }
    await assert.rejects(run(executable, ["doctor"], cliOptions), { code: 3 });
  } finally {
    await host?.stop();
    await storage.dispose();
  }
});
