import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const assets = await mkdtemp(join(tmpdir(), "xu-release-build-"));
try {
  const vite = spawnSync(
    process.execPath,
    ["node_modules/vite/bin/vite.js", "build", "--outDir", assets],
    { stdio: "inherit" },
  );
  if (vite.status !== 0) process.exitCode = vite.status ?? 1;
  else {
    const playwright = spawnSync(
      process.execPath,
      [
        "node_modules/@playwright/test/cli.js",
        "test",
        ...process.argv.slice(2),
      ],
      {
        env: { ...process.env, PLANNER_TEST_ASSETS: assets },
        stdio: "inherit",
      },
    );
    process.exitCode = playwright.status ?? 1;
  }
} finally {
  await rm(assets, { recursive: true, force: true });
}
