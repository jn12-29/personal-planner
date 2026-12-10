import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import packageInfo from "../cli/package.json" with { type: "json" };
import type { ResultRow } from "../shared/model.ts";
import { serve } from "../server/http.js";
import { openDatabase } from "../server/db.ts";
import { freePort, plannerTestEnv, scenario, temporary } from "./helpers.ts";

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
    const cliOptions = {
      cwd: storage.directory,
      env: plannerTestEnv(storage.directory),
    };
    const cli = async (...args: string[]) =>
      JSON.parse((await run(executable, args, cliOptions)).stdout);
    const help = (await run(executable, ["apply", "--help"], cliOptions))
      .stdout;
    assert.match(help, /exact|same file and commandId/);
    const reviewHelp = (
      await run(executable, ["changes", "--help"], cliOptions)
    ).stdout;
    for (const command of [
      "list",
      "show",
      "load",
      "discard",
      "edit",
      "withdraw",
      "preview",
      "apply",
    ])
      assert.ok(reviewHelp.includes("planner changes " + command));
    const recordHelp = (
      await run(
        executable,
        ["record", "show", randomUUID(), "--help"],
        cliOptions,
      )
    ).stdout;
    assert.match(recordHelp, /--scope pending/);
    host = await serve(config, options);
    const origin = host.origin;
    assert.equal(
      (await run(executable, ["--version"], cliOptions)).stdout.trim(),
      packageInfo.version,
    );
    const connection = await cli("config", "set", "server", origin);
    await install();
    assert.deepEqual(await cli("config", "show"), connection);

    const agentDirectory = join(storage.directory, "agent-workspace");
    assert.deepEqual((await cli("agent", "init", agentDirectory)).created, [
      "AGENTS.md",
      "MEMORY.md",
    ]);
    const guide = await readFile(join(agentDirectory, "AGENTS.md"), "utf8");
    assert.match(guide, /planner review --from .* --full --json/);
    const memo = "# 用户备忘\n周报按主线归纳。\n";
    const memoPath = join(agentDirectory, "MEMORY.md");
    await writeFile(memoPath, memo);
    assert.deepEqual((await cli("agent", "init", agentDirectory)).existing, [
      "AGENTS.md",
      "MEMORY.md",
    ]);
    assert.equal(
      await readFile(join(agentDirectory, "MEMORY.md"), "utf8"),
      memo,
    );
    assert.equal(
      await readFile(join(agentDirectory, "AGENTS.md"), "utf8"),
      guide,
    );
    const baseline = await cli("agent", "read", "MEMORY.md", "--json");
    const documentPath = origin + "/api/agent/documents/MEMORY.md";
    assert.equal(
      (
        await fetch(documentPath, {
          method: "POST",
          headers: {
            Origin: "https://unlisted.example",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ body: memo, version: baseline.version }),
        })
      ).status,
      403,
    );
    await cli(
      "agent",
      "write",
      "MEMORY.md",
      "--file",
      memoPath,
      "--base-version",
      baseline.version,
    );
    assert.equal(
      (await run(executable, ["agent", "read", "MEMORY.md"], cliOptions))
        .stdout,
      memo,
    );
    const freshDirectory = join(storage.directory, "fresh-agent-workspace");
    await cli("agent", "init", freshDirectory);
    assert.equal(
      await readFile(join(freshDirectory, "MEMORY.md"), "utf8"),
      memo,
    );
    const doctor = await cli("doctor");
    assert.equal(doctor.mode, "production");
    assert.equal(doctor.auth.configured, false);
    assert.ok(!Object.hasOwn(doctor, "apiVersion"));
    assert.equal(doctor.cliVersion, packageInfo.version);
    assert.equal(doctor.serverVersion, packageInfo.version);
    const describe = await cli("describe", "--json");
    assert.ok(
      describe.reads.includes("/api/agent/overview.md?days=7|30&item=UUID"),
    );
    assert.equal(describe.writes.apply.path, "/api/agent/apply");
    assert.equal(describe.writes.changesLoad.path, "/api/agent/changes/load");
    for (const operation of [
      "changesEdit",
      "changesWithdraw",
      "changesDiscard",
    ])
      assert.ok(
        describe.schemas[describe.writes[operation].schema].required.includes(
          "revision",
        ),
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
    const crossOrigin = await fetch(origin + "/api/agent/apply", {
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
        origin + "/api/agent/describe",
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
    const overview = await fetch(origin + "/api/agent/overview.md");
    assert.match(overview.headers.get("content-type") ?? "", /^text\/markdown/);
    assert.equal(overview.headers.get("cache-control"), "no-store");
    const summary = await overview.text();
    const cliSummary = (await run(executable, ["overview"], cliOptions)).stdout;
    for (const text of [summary, cliSummary]) {
      assert.match(text, /# Personal Planner · overview\.md/);
      assert.match(text, /待整理的实验现象/);
      assert.ok(!text.includes(recordId));
    }
    const original = "补记的实验观察\n" + "证据。".repeat(500) + "正文尾部";
    const late = await cli(
      "record",
      "add",
      original,
      "--date",
      "2001-01-02",
      "--link",
      item.title,
    );
    assert.equal(late.patch.records[0].links[0].itemId, item.id);
    const secondNote = await cli(
      "record",
      "add",
      "另一条补记",
      "--date",
      "2001-01-03",
    );
    const weekArgs = [
      "--from",
      "2001-01-01",
      "--to",
      "2001-01-07",
      "--limit",
      "1",
    ];
    const first = await cli("review", ...weekArgs);
    assert.equal(first.timezone, "UTC");
    assert.equal(first.nextOffset, 1);
    const second = await cli(
      "review",
      ...weekArgs,
      "--offset",
      String(first.nextOffset),
    );
    assert.equal(second.nextOffset, null);
    const reportRecords = [...first.records.rows, ...second.records.rows];
    assert.deepEqual(
      new Set(reportRecords.map(({ id }) => id)),
      new Set([late.patch.records[0].id, secondNote.patch.records[0].id]),
    );
    assert.equal(
      reportRecords.find(({ id }) => id === late.patch.records[0].id).truncated,
      true,
    );
    assert.equal(
      (await cli("record", "show", late.patch.records[0].id)).body,
      original,
    );
    const journal = scenario(
      openDatabase(join(storage.dataDir, "planner.sqlite")),
    );
    const completed = journal.create("复现实验", { parentId: item.id });
    const cancelled = journal.create("取消旧对照", { parentId: item.id });
    const next = journal.create("提交结果复核", {
      parentId: item.id,
      attention: "next",
      plannedDate: "2001-01-08",
    });
    journal.create("提交结果复核", { parentId: beta.patch.items[0].id });
    const endedAt = new Date("2001-01-05T09:00:00.000Z");
    journal.send({ kind: "complete", id: completed }, { now: endedAt });
    journal.send({ kind: "cancel", id: cancelled }, { now: endedAt });
    for (let index = 0; index < 52; index++) {
      journal.send({
        kind: "recordCreate",
        id: randomUUID(),
        body: "复现笔记 " + index,
        occurredOn: "2001-01-05",
      });
      journal.create("后续检查 " + index, {
        parentId: item.id,
        attention: "later",
      });
    }
    journal.db.close();
    await assert.rejects(
      run(
        executable,
        ["record", "add", "不能猜测归属", "--link", "提交结果复核"],
        cliOptions,
      ),
      (error: { stderr: string }) => {
        const details = JSON.parse(error.stderr);
        assert.equal(details.code, "AMBIGUOUS_TARGET");
        assert.equal(details.candidates.length, 2);
        return true;
      },
    );
    const contribution = await cli(
      "record",
      "add",
      "复现实验结果已核对",
      "--link",
      item.title + " / 提交结果复核",
      "--date",
      "2001-01-05",
    );
    assert.equal(contribution.patch.records[0].links[0].itemId, next);
    const full = await cli(
      "review",
      "--from",
      "2001-01-01",
      "--to",
      "2001-01-07",
      "--full",
      "--json",
    );
    assert.equal(full.nextOffset, null);
    assert.equal(full.records.nextOffset, null);
    assert.equal(full.records.rows.length, 55);
    assert.ok(full.pending.length > 50);
    assert.equal(
      full.pending.find(({ item }: ResultRow) => item.id === next).item
        .plannedDate,
      "2001-01-08",
    );
    const longEntry = full.records.rows.find(
      ({ id }: { id: string }) => id === late.patch.records[0].id,
    );
    assert.equal(longEntry.body, original);
    assert.equal(longEntry.truncated, false);
    assert.equal(longEntry.links[0].path, item.title);
    assert.deepEqual(
      full.records.rows.find(
        ({ id }: { id: string }) => id === secondNote.patch.records[0].id,
      ).links,
      [],
    );
    assert.equal(
      full.records.rows.find(
        ({ id }: { id: string }) => id === contribution.patch.records[0].id,
      ).source,
      "agent",
    );
    for (const [id, lifecycle] of [
      [completed, "done"],
      [cancelled, "cancelled"],
    ]) {
      const row = full.rows.find(({ item }: ResultRow) => item.id === id);
      assert.equal(row.item.lifecycle, lifecycle);
      assert.equal(row.item.endedAt, endedAt.toISOString());
      assert.equal(row.path, item.title);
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
        context: {
          epoch: before.epoch,
          revision: before.revision,
          reviewRevision: before.reviewRevision,
        },
        intent,
      }),
    );
    assert.deepEqual(
      await cli("changes", "load", "--file", "retry.json"),
      staged,
    );
    assert.ok(!Object.hasOwn(staged, "loadHash"));
    assert.equal(file.groups[0].actions[0].parentId, item.id);
    assert.equal(staged.state, "open");
    assert.equal(staged.url, "/?changes=pending");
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
    assert.equal((await cli("changes", "show", file.id)).file.id, file.id);
    const draft = await fetch(origin + "/api/agent/changes/review", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({
        clientId: randomUUID(),
        commandId: randomUUID(),
        draftRevision: (await cli("changes", "list")).reviewRevision,
        submit: false,
        selected: staged.draft.selected,
        epoch: before.epoch,
        baseRevision: before.revision,
        edits: [
          {
            groupId: file.groups[0].id,
            action: 0,
            key: "title",
            value: "Title confirmed in browser",
          },
        ],
      }),
    });
    assert.equal(draft.status, 200);
    assert.equal(
      (await cli("changes", "show")).groups[0].final[0].title,
      "Title confirmed in browser",
    );
    const preview = await cli("changes", "preview", "--all");
    assert.equal(preview.patch.items[0].title, "Title confirmed in browser");
    assert.equal(preview.identity.draftRevision, 2);
    await assert.rejects(run(executable, ["changes", "apply"], cliOptions), {
      code: 2,
    });
    const selectionPath = join(storage.directory, "selection.json");
    await writeFile(selectionPath, JSON.stringify(preview));
    const executed = await cli("changes", "apply", "--file", selectionPath);
    assert.equal(executed.patch.items[0].title, "Title confirmed in browser");
    assert.deepEqual(
      await cli("changes", "apply", "--file", selectionPath),
      executed,
    );
    await cli("undo", executed.undoId);
    assert.equal(
      (await cli("changes", "show", preview.identity.commandId)).state,
      "undone",
    );

    const captureReview = async () => {
      const view = await cli("changes", "list");
      await writeFile(
        join(storage.directory, "observed.json"),
        JSON.stringify(view),
      );
      return view;
    };
    const writeIntent = (actions: object[]) =>
      writeFile(
        join(storage.directory, "ideas.json"),
        JSON.stringify({ actions }),
      );
    await writeIntent([
      { kind: "create", title: "Shared project" },
      { kind: "recordCreate", body: "Independent note" },
    ]);
    const batch = await cli("changes", "load", "ideas.json");
    const [project, note] = batch.file.groups[0].actions;
    await captureReview();
    await writeFile(
      join(storage.directory, "edit.json"),
      JSON.stringify({ fields: { dueDate: "2027-03-21" } }),
    );
    await cli(
      "changes",
      "edit",
      project.id,
      "--file",
      "edit.json",
      "--context",
      "observed.json",
    );
    assert.equal(
      (await cli("item", project.id, "--scope", "pending")).rows[0].effective
        .dueDate,
      "2027-03-21",
    );
    assert.equal(
      (await cli("record", "show", note.id, "--scope", "pending")).rows[0]
        .confirmed,
      null,
    );
    assert.equal(
      (await cli("search", "Shared project", "--scope", "pending")).rows[0].id,
      project.id,
    );
    await captureReview();
    await cli("changes", "withdraw", note.id, "--context", "observed.json");
    await captureReview();
    await writeIntent([{ kind: "create", title: "Revised project" }]);
    const replacement = await cli(
      "changes",
      "load",
      "ideas.json",
      "--replace",
      batch.file.id,
      "--context",
      "observed.json",
    );
    assert.equal(
      (await cli("changes", "show", batch.file.id)).state,
      "discarded",
    );
    await captureReview();
    await cli(
      "changes",
      "discard",
      replacement.file.id,
      "--context",
      "observed.json",
    );
    assert.equal((await captureReview()).count, 0);

    await host.stop();
    host = await serve({ ...config, allowedIps: ["100.64.0.2"] }, options);
    for (const path of [
      "/",
      "/api/agent/describe",
      "/api/agent/workspace",
      "/api/agent/overview.md",
      "/api/agent/documents/MEMORY.md",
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
