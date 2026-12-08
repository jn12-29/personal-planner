import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import app from "../package.json" with { type: "json" };
import cli from "../cli/package.json" with { type: "json" };

assert.equal(cli.version, app.version);
assert.equal(cli.license, app.license);
assert.deepEqual(await readFile("LICENSE"), await readFile("cli/LICENSE"));

const directory = resolve(process.argv[2] ?? "release");
const staging = await mkdtemp(join(tmpdir(), "planner-cli-"));
try {
  const [report] = JSON.parse(
    execFileSync(
      "npm",
      ["pack", "./cli", "--json", "--pack-destination", staging],
      { encoding: "utf8" },
    ),
  );
  const expected = [
    "LICENSE",
    "README.md",
    "connection.js",
    "help.js",
    "package.json",
    "planner.js",
    "setup.js",
  ];
  assert.deepEqual(report.files.map(({ path }) => path).sort(), expected);
  assert.equal(report.version, cli.version);
  const archive = await readFile(join(staging, report.filename));
  const digest = createHash("sha256").update(archive).digest("hex");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "planner-cli.tgz"), archive, { flag: "wx" });
  await writeFile(
    join(directory, "SHA256SUMS"),
    digest + "  planner-cli.tgz\n",
    { flag: "wx" },
  );
  console.log(`Packed Personal Planner CLI ${cli.version} in ${directory}`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
