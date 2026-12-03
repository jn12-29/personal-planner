#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import packageInfo from "./package.json" with { type: "json" };
import { help } from "./help.js";

const configDirectory = join(
  process.env.XDG_CONFIG_HOME ??
    (process.platform === "win32" ? process.env.APPDATA : undefined) ??
    join(homedir(), ".config"),
  "personal-planner",
);
const configPath = join(configDirectory, "cli.json");

class CliError extends Error {
  constructor(code, message, exit, details = {}) {
    super(message);
    this.code = code;
    this.exit = exit;
    this.details = details;
  }
}

function usage(message) {
  throw new CliError("INVALID_INPUT", message, 2);
}

function config() {
  try {
    return JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT")
      usage(
        "Could not read the Planner CLI config. Run planner config set server <URL>.",
      );
    return {};
  }
}

function save(value) {
  mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
  const temp = join(configDirectory, randomUUID() + ".tmp");
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, configPath);
}

function initializeAgentWorkspace(path, documents) {
  const directory = resolve(path ?? ".");
  const created = [];
  const existing = [];
  mkdirSync(directory, { recursive: true });
  for (const { name, body } of documents) {
    try {
      writeFileSync(join(directory, name), body, {
        flag: "wx",
        mode: 0o600,
      });
      created.push(name);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      existing.push(name);
    }
  }
  return { directory, created, existing };
}

function serverOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    usage(
      "Set an HTTP(S) server address with planner config set server <URL>.",
    );
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    usage("Use a server origin such as http://PLANNER_HOST:PORT.");
  return url.origin;
}

function readEnvelope(file) {
  try {
    return JSON.parse(
      readFileSync(file && file !== "-" ? file : 0, "utf8").replace(
        /^\uFEFF/,
        "",
      ),
    );
  } catch {
    usage("Supply a valid JSON envelope through stdin or --file.");
  }
}

function readChangeJson(file, label) {
  let content;
  try {
    content = readFileSync(file && file !== "-" ? file : 0);
  } catch {
    usage("Could not read " + label + ".");
  }
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(content),
    );
  } catch {
    usage(label + " must be valid UTF-8 JSON.");
  }
}

function readChangeContext(file) {
  if (file === undefined) return undefined;
  if (file === "-") usage("Save the workspace context to a JSON file.");
  const { epoch, revision } =
    readChangeJson(file, "The workspace context") ?? {};
  if (!epoch || !Number.isSafeInteger(revision))
    usage(
      "Use a JSON context with epoch and revision from planner workspace or planner context.",
    );
  return { epoch, revision };
}

function saveRetryFile(id, payload) {
  const path = join(configDirectory, "retry-" + id + ".json");
  mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(payload), { mode: 0o600, flag: "wx" });
  return path;
}

async function request(origin, path, body) {
  let response;
  let text;
  try {
    response = await fetch(origin + "/api/agent/v2" + path, {
      method: body === undefined ? "GET" : "POST",
      headers:
        body === undefined
          ? {}
          : { Origin: origin, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    text = await response.text();
  } catch {
    throw new CliError(
      "NETWORK",
      body === undefined
        ? "Connection failed. Check the server address and Tailnet."
        : "The result is unknown. Read the current state or retry the exact envelope and commandId.",
      5,
    );
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    /* Non-JSON HTTP responses have no domain payload. */
  }
  if (!response.ok) {
    const status = response.status;
    const exit =
      status === 401 || status === 403
        ? 3
        : status === 409
          ? 4
          : status < 500
            ? 2
            : 5;
    throw new CliError(
      data?.code ?? "HTTP_" + status,
      data?.message ??
        (exit === 3
          ? "This device cannot access the Planner server."
          : "Planner returned HTTP " + status + "."),
      exit,
      data,
    );
  }
  if (
    path.startsWith("/overview.md") &&
    response.headers.get("content-type")?.startsWith("text/markdown")
  )
    return text;
  if (data === undefined)
    throw new CliError(
      "BAD_RESPONSE",
      "Expected a Planner JSON response. Check the server address and API version.",
      5,
    );
  return data;
}

function route(path, params = {}) {
  const query = new URLSearchParams(
    Object.entries(params).filter(([, value]) => value !== undefined),
  );
  return path + (query.size ? "?" + query : "");
}

async function direct(origin, stored, payload) {
  const { epoch, revision } = await request(origin, "/workspace?limit=1");
  if (!stored.clientId) {
    stored.clientId = randomUUID();
    save(stored);
  }
  const commandId = randomUUID();
  const envelope = {
    clientId: stored.clientId,
    commandId,
    epoch,
    baseRevision: revision,
    payload,
  };
  try {
    return await request(
      origin,
      payload.kind === "agentUndo" ? "/undo" : "/apply",
      envelope,
    );
  } catch (error) {
    if (error.code === "NETWORK") {
      const retryFile = saveRetryFile(commandId, envelope);
      error.details = { ...error.details, commandId, retryFile };
    }
    throw error;
  }
}

function format(data, json) {
  if (typeof data === "string") return data.trimEnd();
  if (json || !process.stdout.isTTY) return JSON.stringify(data);
  if (data.mode && data.apiVersion && data.latencyMs !== undefined)
    return `${data.server} · ${data.mode} · CLI ${data.cliVersion} · server ${data.version} · API v${data.apiVersion} · ${data.latencyMs} ms`;
  if (typeof data.message === "string")
    return data.message + (data.undoId ? "\nUndo: " + data.undoId : "");
  if (Array.isArray(data.items))
    return data.items.length
      ? data.items.map(({ id, title }) => `${title}  ${id}`).join("\n")
      : "No items.";
  return JSON.stringify(data, null, 2);
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "V" },
      server: { type: "string" },
      json: { type: "boolean" },
      file: { type: "string" },
      context: { type: "string" },
      offset: { type: "string" },
      full: { type: "boolean" },
      limit: { type: "string" },
      scope: { type: "string" },
      parent: { type: "string" },
      attention: { type: "string" },
      item: { type: "string" },
      type: { type: "string" },
      days: { type: "string" },
      depth: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      link: { type: "string" },
      date: { type: "string" },
      "remind-on-home": { type: "boolean" },
      stdin: { type: "boolean" },
      select: { type: "string" },
      all: { type: "boolean" },
      replace: { type: "boolean" },
      "draft-revision": { type: "string" },
      "base-revision": { type: "string" },
      "base-version": { type: "string" },
    },
  });
  const [command, operation, argument, ...extra] = positionals;
  let result;
  if (values.version) {
    console.log(packageInfo.version);
  } else if (!command || command === "help" || values.help) {
    console.log(
      help((command === "help" ? positionals.slice(1) : positionals).join(" ")),
    );
  } else if (command === "config") {
    if (operation === "show" && !argument) result = config();
    else if (
      operation === "set" &&
      argument === "server" &&
      extra.length === 1
    ) {
      const stored = config();
      result = {
        server: serverOrigin(extra[0]),
        clientId: stored.clientId ?? randomUUID(),
      };
      save(result);
    } else usage("Use planner config set server <URL> or planner config show.");
  } else {
    const stored = config();
    const origin = serverOrigin(
      values.server ?? process.env.PLANNER_SERVER ?? stored.server,
    );
    const send = (path, body) => request(origin, path, body);
    if (command === "agent" && operation === "init" && !extra.length) {
      const documents = await Promise.all(
        ["AGENTS.md", "MEMORY.md"].map(async (name) => ({
          name,
          body: (await send("/documents/" + name)).body,
        })),
      );
      result = initializeAgentWorkspace(argument, documents);
    } else if (
      command === "agent" &&
      ["read", "write"].includes(operation) &&
      ["AGENTS.md", "MEMORY.md"].includes(argument) &&
      !extra.length
    ) {
      const path = "/documents/" + argument;
      if (operation === "read") {
        const document = await send(path);
        if (values.json) result = document;
        else process.stdout.write(document.body);
      } else {
        if (!values.file)
          usage("Use planner agent write NAME --file PATH (or - for stdin).");
        const body = readFileSync(
          values.file === "-" ? 0 : values.file,
          "utf8",
        );
        const version = values["base-version"] ?? (await send(path)).version;
        const saved = await send(path, { body, version });
        result = { name: saved.name, version: saved.version };
      }
    } else if (command === "doctor" && !operation) {
      const start = performance.now();
      const { apiVersion, mode, version } = await send("/describe");
      if (apiVersion !== 2)
        throw new CliError(
          "API_VERSION",
          "This server does not provide Agent API v2. Upgrade Personal Planner and the CLI together.",
          5,
          {
            server: origin,
            cliVersion: packageInfo.version,
            serverVersion: version,
            apiVersion,
            mode,
          },
        );
      const { epoch, revision } = await send("/workspace?limit=1");
      result = {
        server: origin,
        apiVersion,
        mode,
        version,
        serverVersion: version,
        cliVersion: packageInfo.version,
        epoch,
        revision,
        latencyMs: Math.round(performance.now() - start),
      };
    } else if (command === "describe" && !operation) {
      result = await send("/describe");
    } else if (command === "changes" && !extra.length) {
      const root = "/changes";
      if (operation === "load") {
        if (
          values.file ? argument || values.context || values.replace : !argument
        )
          usage(
            "Use planner changes load <intent.json|-> or retry with --file PATH.",
          );
        const payload = values.file
          ? readChangeJson(values.file, "The saved load request")
          : {
              id: randomUUID(),
              name: argument === "-" ? "stdin.json" : basename(argument),
              intent: readChangeJson(argument, "The change intent"),
              context: readChangeContext(values.context),
              replace: values.replace ?? false,
            };
        try {
          result = await send(root + "/load", payload);
        } catch (error) {
          if (error.code !== "NETWORK") throw error;
          const retryFile = values.file ?? saveRetryFile(randomUUID(), payload);
          throw new CliError(
            "NETWORK",
            "The review might already be staged. Retry the same request with planner changes load --file " +
              JSON.stringify(retryFile) +
              ".",
            5,
            { retryFile },
          );
        }
      } else if (["show", "preview", "apply", "discard"].includes(operation)) {
        const current = argument
          ? { id: argument }
          : await send(root + "/current");
        if (!current)
          usage(
            "There is no open change file. Run planner changes load <file>.",
          );
        const path = root + "/" + encodeURIComponent(current.id);
        const staged = await send(path);
        if (operation === "show") result = staged;
        else if (operation === "discard")
          result = await send(path + "/discard", {
            draftRevision: staged.draft.revision,
          });
        else if (values.file) {
          const data = readEnvelope(values.file);
          if (!Array.isArray(data.selected) || !data.selected.length)
            usage("The input must explicitly identify the selected group IDs.");
          result = await send(path + "/" + operation, data);
        } else {
          if (!values.select && !values.all)
            usage("Specify --select ID[,ID...] or --all.");
          if (values.select && values.all)
            usage("Use either --select or --all.");
          if (
            operation === "apply" &&
            (values["draft-revision"] === undefined ||
              values["base-revision"] === undefined)
          )
            usage(
              "Use the confirmed --draft-revision and --base-revision from preview, or pass its identity with --file.",
            );
          const revision = (value, fallback) => {
            if (value === undefined) return fallback;
            if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
              usage("Revisions must be nonnegative integers.");
            return Number(value);
          };
          if (!stored.clientId) {
            stored.clientId = randomUUID();
            save(stored);
          }
          const identity = {
            clientId: stored.clientId,
            commandId: randomUUID(),
            epoch: staged.workspace.epoch,
            baseRevision: revision(
              values["base-revision"],
              staged.workspace.revision,
            ),
            draftRevision: revision(
              values["draft-revision"],
              staged.draft.revision,
            ),
            selected: values.all
              ? staged.file.groups.map((group) => group.id)
              : values.select.split(",").map((id) => id.trim()),
          };
          result = await send(path + "/" + operation, identity);
          if (operation === "preview") result = { ...result, identity };
        }
      } else usage("Use planner changes --help.");
    } else if (command === "overview" && !operation) {
      result = await send(
        route("/overview.md", {
          item: values.item,
          days: values.days,
          limit: values.limit,
        }),
      );
    } else if (command === "context" && operation && !argument) {
      result = await send(
        route("/context/" + encodeURIComponent(operation), {
          from: values.from,
          to: values.to,
          limit: values.limit,
          depth: values.depth,
          offset: values.offset,
        }),
      );
    } else if (command === "workspace" && !argument) {
      result = await send(
        route("/workspace", {
          scope: operation,
          limit: values.limit,
          offset: values.offset,
        }),
      );
    } else if (command === "search" && operation !== undefined && !argument) {
      result = await send(
        route("/search", {
          q: operation,
          scope: values.scope,
          offset: values.offset,
          type: values.type ?? "all",
          item: values.item,
          from: values.from,
          to: values.to,
        }),
      );
    } else if (command === "item" && operation && !argument) {
      result = await send("/items/" + encodeURIComponent(operation));
    } else if (
      command === "item" &&
      ["add", "done"].includes(operation) &&
      argument &&
      !extra.length
    ) {
      const action =
        operation === "add"
          ? {
              kind: "create",
              id: randomUUID(),
              title: argument,
              parentId: values.parent,
              attention: values.attention,
            }
          : { kind: "complete", id: argument };
      result = await direct(origin, stored, {
        kind: "agentBatch",
        summary: operation === "add" ? "CLI 新建事项" : "CLI 完成事项",
        actions: [action],
      });
    } else if (command === "review" && !argument) {
      if (
        values.full &&
        (values.limit !== undefined || values.offset !== undefined)
      )
        usage(
          "Use --full for the complete range or use --limit and --offset to page.",
        );
      result = await send(
        route("/review", {
          days: operation,
          from: values.from,
          to: values.to,
          item: values.item,
          limit: values.full ? undefined : (values.limit ?? "50"),
          offset: values.offset,
          full: values.full ? "true" : undefined,
        }),
      );
    } else if (
      command === "record" &&
      operation === "show" &&
      argument &&
      !extra.length
    ) {
      result = await send("/records/" + encodeURIComponent(argument));
    } else if (command === "record" && operation === "list" && !argument) {
      result = await send(
        route("/records", {
          scope: values.scope,
          item: values.item,
          from: values.from,
          to: values.to,
          limit: values.limit,
          offset: values.offset,
        }),
      );
    } else if (
      (command === "capture" && !argument) ||
      (command === "record" && operation === "add" && !extra.length)
    ) {
      const capture = command === "capture";
      const body = values.stdin
        ? readFileSync(0, "utf8").replace(/^\uFEFF/, "")
        : capture
          ? operation
          : argument;
      if (typeof body !== "string" || !body.trim())
        usage("Supply record text or --stdin.");
      const project = values.link
        ? await send(route("/items/resolve", { name: values.link }))
        : undefined;
      result = await direct(origin, stored, {
        kind: "agentBatch",
        summary: capture ? "CLI 记下原文" : "CLI 保存记录",
        actions: [
          {
            kind: "recordCreate",
            id: randomUUID(),
            body,
            triaged: !capture,
            remindOnHome: values["remind-on-home"],
            occurredOn: values.date ?? null,
            links: project ? [{ itemId: project.id, role: "related" }] : [],
          },
        ],
      });
    } else if (command === "activity" && !operation) {
      result = await send(route("/agent-activity", { offset: values.offset }));
    } else if (["preview", "apply", "undo"].includes(command) && !argument) {
      if (command === "undo" && operation && !values.file)
        result = await direct(origin, stored, {
          kind: "agentUndo",
          targetId: operation,
        });
      else if (!operation)
        result = await send("/" + command, readEnvelope(values.file));
      else usage("Use planner " + command + " --help.");
    } else {
      usage("Unknown or incomplete command. Run planner --help.");
    }
  }
  if (result !== undefined)
    console.log(format(result, values.json || command === "describe"));
} catch (error) {
  const detail = {
    ...error.details,
    code: error.code ?? "CLI_ERROR",
    message: error.message,
  };
  console.error(process.stderr.isTTY ? detail.message : JSON.stringify(detail));
  process.exitCode = error.exit ?? 2;
}
