import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import app from "../package.json" with { type: "json" };
import lock from "../package-lock.json" with { type: "json" };
import cli from "../cli/package.json" with { type: "json" };

const root = fileURLToPath(new URL("../", import.meta.url));
const exec = promisify(execFile);
const { values } = parseArgs({
  options: {
    base: { type: "string" },
    config: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});
if (values.help) {
  console.log(
    "用法  npm run check:update -- [--base REF] [--config /path/to/production.yaml]",
  );
  process.exit(0);
}

async function command(file, args) {
  try {
    const { stdout } = await exec(file, args, {
      cwd: root,
      env: {
        ...process.env,
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        GH_PROMPT_DISABLED: "1",
        LC_ALL: "C",
      },
      timeout: 8_000,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

async function request(origin, path) {
  const response = await fetch(new URL(path, origin), {
    signal: AbortSignal.timeout(5_000),
    redirect: "error",
    cache: "no-store",
  });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response;
}

const version = app.version;
const tag = "v" + version;
const versions = [
  version,
  lock.version,
  lock.packages[""].version,
  cli.version,
];
const versionStatus = versions.every((candidate) => candidate === version)
  ? `一致 · 应用、锁文件和 CLI ${version}`
  : `需处理 · 应用 ${version}，锁文件 ${versions[1]}/${versions[2]}，CLI ${cli.version}`;

async function checkGitHub() {
  const [branch, head, changes, remote] = await Promise.all([
    command("git", ["branch", "--show-current"]),
    command("git", ["rev-parse", "HEAD"]),
    command("git", ["status", "--porcelain=v1"]),
    command("git", ["remote", "get-url", "origin"]),
  ]);
  const ref = branch && "refs/heads/" + branch;
  const repo = remote
    ?.match(/(?:\/\/github\.com\/|@github\.com:)([^\/]+\/[^\/]+)$/i)?.[1]
    ?.replace(/\.git$/, "");
  const changed = changes?.split("\n").filter(Boolean).length;
  const tree =
    changed === undefined
      ? "工作区未核验"
      : changed
        ? `${changed} 项改动尚未提交`
        : "工作区干净";
  const git = remote
    ? command("git", [
        "ls-remote",
        "origin",
        ...(ref ? [ref] : []),
        "refs/tags/" + tag,
        "refs/tags/" + tag + "^{}",
      ])
    : null;
  const gh = (args) => repo && command("gh", [...args, "--repo", repo]);
  const [refs, releases, release, runs] = await Promise.all([
    git,
    gh(["release", "list", "--limit", "20", "--json", "tagName,isLatest"]),
    gh(["release", "view", tag, "--json", "isDraft,isPrerelease,url,assets"]),
    head &&
      gh([
        "run",
        "list",
        "--workflow",
        "ci.yml",
        "--commit",
        head,
        "--limit",
        "1",
        "--json",
        "status,conclusion,url",
      ]),
  ]);
  const remoteRefs = new Map(
    refs
      ?.split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t").reverse()),
  );
  const remoteHead = remoteRefs.get(ref);
  const releasedHead =
    remoteRefs.get("refs/tags/" + tag + "^{}") ??
    remoteRefs.get("refs/tags/" + tag);
  const pushStatus =
    remoteHead && head
      ? remoteHead === head
        ? `origin/${branch} 已包含 HEAD ${head.slice(0, 8)}`
        : `本地 HEAD ${head.slice(0, 8)} 与 origin/${branch} ${remoteHead.slice(0, 8)} 不同`
      : "当前分支的远端提交未确认";
  const listed = releases && JSON.parse(releases);
  const latest = listed && listed.find(({ isLatest }) => isLatest)?.tagName;
  const published = release && JSON.parse(release);
  const run = runs && JSON.parse(runs)[0];
  const ciStatus = run
    ? `HEAD 的 Verify ${run.conclusion || run.status} · ${run.url}`
    : runs
      ? "GitHub 当前无 HEAD 对应的 Verify 运行"
      : "Verify 状态未确认";
  let releaseStatus;
  if (published) {
    const missing = ["planner-cli.tgz", "SHA256SUMS"].filter(
      (name) =>
        !published.assets.some(
          (asset) => asset.name === name && asset.state === "uploaded",
        ),
    );
    const state = published.isDraft
      ? "草稿"
      : published.isPrerelease
        ? "预发行"
        : "正式发布";
    const scope =
      !published.isDraft && (changed || (releasedHead && releasedHead !== head))
        ? "若要发行当前改动，先确认新版本"
        : releasedHead && releasedHead === head
          ? `Tag 对应 HEAD${changed ? "，还有未提交改动" : ""}`
          : releasedHead
            ? "Tag 与 HEAD 不同"
            : "Tag 提交未确认";
    releaseStatus = [
      `${tag} ${state}`,
      scope,
      missing.length ? "缺少 " + missing.join("、") : "两个附件齐备",
      published.url,
    ].join(" · ");
  } else if (
    listed &&
    !releasedHead &&
    !listed.some(({ tagName }) => tagName === tag)
  ) {
    releaseStatus = `${tag} 暂无 Release · 需要公开发行时再创建`;
  } else {
    releaseStatus = `${tag} 的 Release 状态未确认`;
  }
  return {
    git: `${tree} · ${pushStatus}`,
    ci: ciStatus,
    release:
      releaseStatus +
      (latest && latest !== tag ? ` · 最新正式版 ${latest}` : ""),
  };
}

async function checkDocs() {
  const base =
    values.base ??
    (await command("git", [
      "describe",
      "--tags",
      "--match",
      "v[0-9]*",
      "--abbrev=0",
      "HEAD",
    ])) ??
    "HEAD";
  const commit = await command("git", [
    "rev-parse",
    "--verify",
    "--end-of-options",
    base + "^{commit}",
  ]);
  if (!commit) return ["无法确认改动范围，请按本次变更核对说明。"];
  const [tracked, added] = await Promise.all([
    command("git", ["diff", "--name-only", "-z", commit, "--"]),
    command("git", ["ls-files", "-z", "--others", "--exclude-standard"]),
  ]);
  if (tracked === null || added === null)
    return ["无法读取改动文件，请按本次变更核对说明。"];
  const paths = new Set(
    [...tracked.split("\0"), ...added.split("\0")].filter(Boolean),
  );
  const areas = [
    [/^(?:web|shared|server)\//, "功能和操作", ["design/PRODUCT_SPEC.md"]],
    [
      /^cli\/(?:planner|help)\.js$|^shared\/(?:change-intents|commands)\.ts$|^server\/(?:agent|agent-cli|change-routes)\.ts$/,
      "CLI 和 Agent API",
      ["cli/help.js", "docs/AGENT_GUIDE.md"],
    ],
    [
      /^config\/|^deploy\/|^cli\/package\.json$|^scripts\/pack-cli\.mjs$|^server\/(?:access|config|cli|http)\.js$/,
      "安装和升级",
      ["README.md", "docs/OPERATIONS.md"],
    ],
    [
      /^server\/migrations\/|^server\/(?:backup|export)\.ts$|^scripts\/check-update\.mjs$/,
      "运维或数据维护",
      ["docs/OPERATIONS.md"],
    ],
    [/^tests\/|^\.github\/workflows\//, "验收说明", ["docs/ACCEPTANCE.md"]],
  ];
  const reminders = areas
    .filter(([pattern]) => [...paths].some((path) => pattern.test(path)))
    .map(
      ([, label, docs]) =>
        `${label} · 核对 ${docs.map((path) => path + (paths.has(path) ? "（有改动）" : "")).join("、")}`,
    );
  return reminders.length ? [`比较基线 ${base}`, ...reminders] : [];
}

async function checkCli() {
  const executable = await command("which", ["planner"]);
  if (!executable) return "当前 PATH 未找到 planner";
  const installedVersion = await command(executable, ["--version"]);
  if (!installedVersion) return "已找到 planner，版本未确认";
  if (installedVersion !== cli.version)
    return `需更新 · 本机 ${installedVersion}，源码 ${cli.version}`;
  try {
    const installed = dirname(await realpath(executable));
    const matches = await Promise.all(
      cli.files.map(async (file) => {
        const [local, source] = await Promise.all([
          readFile(join(installed, file)),
          readFile(join(root, "cli", file)),
        ]);
        return local.equals(source);
      }),
    );
    return matches.every(Boolean)
      ? `一致 · ${installedVersion}，安装文件与当前 CLI 源码相同`
      : `需更新 · 版本同为 ${installedVersion}，安装文件与当前源码不同`;
  } catch {
    return `版本一致 · ${installedVersion}，安装文件未核验`;
  }
}

async function launchdJob() {
  if (process.platform !== "darwin") return null;
  const label = "com.personal-planner.app";
  for (const domain of ["gui/" + process.getuid(), "system"]) {
    const job = await command("launchctl", ["print", domain + "/" + label]);
    if (!job) continue;
    const args = job
      .match(/^\s*arguments = \{\n([\s\S]*?)\n\s*\}/m)?.[1]
      .split("\n")
      .map((line) => line.trim());
    const pid = job.match(/^\s*pid = (\d+)$/m)?.[1];
    return { pid, entry: args?.[1], config: args?.[3] };
  }
  return null;
}

async function newestSource(paths) {
  const files = await command("git", [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    ...paths,
  ]);
  if (!files) return null;
  try {
    const times = await Promise.all(
      files
        .split("\0")
        .filter(Boolean)
        .map((file) => stat(join(root, file)).then(({ mtimeMs }) => mtimeMs)),
    );
    return Math.max(...times);
  } catch {
    return null;
  }
}

async function checkDeployment() {
  const job = await launchdJob();
  const configPath = values.config ?? job?.config;
  let config;
  let dist;
  let loopback;
  try {
    const { loadProduction, distDir, loopbackAddress } =
      await import("../server/config.js");
    config = loadProduction(configPath);
    dist = distDir;
    loopback = loopbackAddress;
  } catch {
    return {
      endpoints: ["生产配置未能读取。可用 --config 指定实际配置。"],
      backup: "备份状态未确认",
    };
  }
  const targets = [
    [
      config.bind === loopback ? "本机" : "Tailnet（从宿主机）",
      `${config.tls ? "https" : "http"}://${config.tls ? (config.hostnames[0] ?? config.bind) : config.bind}:${config.port}`,
    ],
  ];
  if (config.loopback)
    targets.unshift(["本机", `http://${loopback}:${config.port}`]);
  const backup = request(targets[0][1], "/api/backup")
    .then((response) => response.json())
    .then(({ lastSuccess, lastError }) => {
      const recent = lastSuccess
        ? `最近成功快照 ${lastSuccess}`
        : "未找到成功快照";
      return lastError ? recent + " · 最近备份报告错误" : recent;
    })
    .catch(() => "备份状态未确认");
  const entry = join(dist, "index.html");
  const localHtml = await readFile(entry, "utf8").catch(() => null);
  const assets = localHtml
    ? [...localHtml.matchAll(/"(\/assets\/[^"]+\.(?:js|css))"/g)].map(
        (match) => match[1],
      )
    : [];
  const endpoints = await Promise.all(
    targets.map(async ([name, origin]) => {
      let live;
      try {
        const { mode, version: liveVersion } = await (
          await request(origin, "/api/bootstrap")
        ).json();
        live = mode === "production" && liveVersion;
      } catch {
        return `${name}生产入口未连通`;
      }
      if (!live) return `${name}入口的生产版本未确认`;
      let web = "网页未核验";
      if (localHtml && assets.length) {
        try {
          const html = await (await request(origin, "/")).text();
          const sameAssets =
            html === localHtml &&
            (
              await Promise.all(
                assets.map(async (asset) => {
                  const [served, built] = await Promise.all([
                    request(origin, asset).then((response) =>
                      response.arrayBuffer(),
                    ),
                    readFile(join(dist, asset)),
                  ]);
                  return Buffer.from(served).equals(built);
                }),
              )
            ).every(Boolean);
          web = sameAssets ? "网页与本地构建一致" : "网页与本地构建不同";
        } catch {
          web = "网页资源未能核验";
        }
      }
      return `${name} ${live}${live === version ? "" : "，源码版本 " + version} · ${web}`;
    }),
  );
  const [serverSource, webSource, built, serviceEntry, launch] =
    await Promise.all([
      newestSource(["server", "shared"]),
      newestSource(["web", "shared", "vite.config.js"]),
      stat(entry).catch(() => null),
      job?.entry && realpath(job.entry).catch(() => null),
      job?.pid && command("ps", ["-p", job.pid, "-o", "lstart="]),
    ]);
  const startedAt = Date.parse(launch ?? "");
  const checkoutEntry = await realpath(join(root, "server", "cli.js")).catch(
    () => null,
  );
  const processMatches =
    serviceEntry &&
    serviceEntry === checkoutEntry &&
    Number.isFinite(startedAt) &&
    (!values.config || values.config === job?.config);
  const server =
    processMatches && serverSource
      ? serverSource >= startedAt + 1_000
        ? "需重启检查 · 服务端源码晚于运行进程启动"
        : "服务端源码时间早于运行进程启动"
      : "运行进程与当前服务端源码的先后未确认";
  const web =
    built && webSource
      ? webSource > built.mtimeMs
        ? "需核对构建 · 网页或共享源码晚于本地构建"
        : "本地构建时间晚于网页源码"
      : "本地构建与网页源码的先后未确认";
  return { endpoints: [...endpoints, server, web], backup: await backup };
}

const [github, installed, deployed, docs] = await Promise.all([
  checkGitHub(),
  checkCli(),
  checkDeployment(),
  checkDocs(),
]);
console.log("版本  " + versionStatus);
console.log("Git   " + github.git);
console.log("CI    " + github.ci);
for (const state of deployed.endpoints) console.log("部署  " + state);
console.log("备份  " + deployed.backup);
console.log("CLI   " + installed);
console.log("发布  " + github.release);
for (const note of docs) console.log("文档  " + note);
