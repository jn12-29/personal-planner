#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import packageInfo from "./package.json" with { type: "json" };
import { help } from "./help.js";
import {
  CliError,
  authenticationFor,
  authenticationStatus,
  configureAuthentication,
  requester,
  serverOrigin,
  usage,
  verifyConnection,
} from "./connection.js";
import { guidedConnection } from "./setup.js";

const configDirectory = join(
  process.env.XDG_CONFIG_HOME ??
    (process.platform === "win32" ? process.env.APPDATA : undefined) ??
    join(homedir(), ".config"),
  "personal-planner",
);
const configPath = join(configDirectory, "cli.json");

function config() {
  try {
    return JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT")
      usage("Could not read the Planner CLI config. Check your cli.json file.");
    return {};
  }
}

function save(value) {
  mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
  const temp = join(configDirectory, randomUUID() + ".tmp");
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temp, configPath);
  } finally {
    rmSync(temp, { force: true });
  }
}

function clientId() {
  const stored = config();
  if (!stored.clientId) {
    stored.clientId = randomUUID();
    save(stored);
  }
  return stored.clientId;
}

function selectedServer(options, stored) {
  return (
    options.server ??
    process.env.PLANNER_SERVER ??
    stored.server ??
    process.env.PLANNER_AUTH_ORIGIN
  );
}

function configSummary(stored) {
  const { server, clientId, auth } = stored;
  const active =
    auth && auth.origin === server ? { ...auth, source: "config" } : undefined;
  return {
    server: server === undefined ? undefined : serverOrigin(server),
    clientId,
    auth: authenticationStatus(active, auth),
  };
}

function saveConnection(
  { origin, auth, replacement },
  { confirm = false } = {},
) {
  const next = config();
  next.server = origin;
  next.clientId ??= randomUUID();
  if (replacement) {
    const { type, headers } = replacement;
    next.auth = { origin, type, headers };
  }
  const result = {
    server: origin,
    clientId: next.clientId,
    auth: authenticationStatus(auth, next.auth),
  };
  if (confirm)
    result.message =
      auth?.source === "environment"
        ? `Connected to ${origin}. Settings saved. Environment credentials take precedence.`
        : `Connected to ${origin}. Settings saved.`;
  save(next);
  return result;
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
  const view = readChangeJson(file, "The workspace context");
  const { epoch, revision } = view.workspace ?? view;
  const { reviewRevision } = view;
  if (!epoch || !Number.isSafeInteger(revision))
    usage(
      "Use a JSON context with epoch and revision from planner workspace or planner context.",
    );
  return { epoch, revision, reviewRevision };
}

function saveRetryFile(id, payload) {
  const path = join(configDirectory, "retry-" + id + ".json");
  mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(payload), { mode: 0o600, flag: "wx" });
  return path;
}

function route(path, params = {}) {
  const query = new URLSearchParams(
    Object.entries(params).filter(([, value]) => value !== undefined),
  );
  return path + (query.size ? "?" + query : "");
}

async function direct(send, payload) {
  const { epoch, revision } = await send("/workspace?limit=1");
  const commandId = randomUUID();
  const envelope = {
    clientId: clientId(),
    commandId,
    epoch,
    baseRevision: revision,
    payload,
  };
  try {
    return await send(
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
  if (data.mode && data.latencyMs !== undefined)
    return `${data.server} · ${data.mode} · CLI ${data.cliVersion} · server ${data.serverVersion} · auth ${data.auth.active ? data.auth.type : "none"} · ${data.latencyMs} ms`;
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
      group: { type: "string" },
      action: { type: "string" },
      select: { type: "string" },
      all: { type: "boolean" },
      replace: { type: "string" },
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
    const stored = config();
    if (!operation) {
      result = saveConnection(
        await guidedConnection(
          values.server,
          selectedServer(values, stored),
          stored.auth,
        ),
        { confirm: true },
      );
    } else if (operation === "show" && !argument)
      result = configSummary(stored);
    else if (
      operation === "set" &&
      argument === "server" &&
      extra.length === 1
    ) {
      const origin = serverOrigin(extra[0]);
      const auth = authenticationFor(origin, stored.auth);
      await verifyConnection(origin, auth);
      result = saveConnection({ origin, auth });
    } else if (
      operation === "auth" &&
      argument === "set" &&
      extra.length === 1
    ) {
      const replacement = await configureAuthentication(
        extra[0],
        selectedServer(values, stored),
      );
      const { origin } = replacement;
      const auth = authenticationFor(origin, replacement);
      await verifyConnection(origin, replacement);
      result = saveConnection({ origin, auth, replacement }, { confirm: true });
    } else if (operation === "auth" && argument === "show" && !extra.length) {
      const server = selectedServer(values, stored);
      const auth = authenticationFor(
        server === undefined ? undefined : serverOrigin(server),
        stored.auth,
      );
      result = authenticationStatus(auth, stored.auth);
    } else if (operation === "auth" && argument === "clear" && !extra.length) {
      if (stored.auth) {
        delete stored.auth;
        save(stored);
      }
      result = {
        message:
          "Saved authentication cleared. Environment credentials are still honored.",
      };
    } else
      usage(
        "Run planner config to connect, or planner config --help for other options.",
      );
  } else {
    const stored = config();
    const origin = serverOrigin(selectedServer(values, stored));
    const auth = authenticationFor(origin, stored.auth);
    const send = requester(origin, auth);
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
      result = {
        server: origin,
        cliVersion: packageInfo.version,
        auth: authenticationStatus(auth, stored.auth),
        ...(await verifyConnection(origin, auth)),
      };
    } else if (command === "describe" && !operation) {
      result = await send("/describe");
    } else if (command === "changes" && !extra.length) {
      const root = "/changes";
      function observed(batchId) {
        if (!values.context)
          usage(
            "Pass --context with the saved changes list, changes show or pending content you read.",
          );
        const view = readChangeJson(values.context, "The review context");
        const epoch = view.epoch ?? view.workspace?.epoch;
        const revision = batchId
          ? view.file?.id === batchId
            ? view.draft?.revision
            : view.batches?.find((b) => b.id === batchId)?.revision
          : view.reviewRevision;
        if (!epoch || !Number.isSafeInteger(revision))
          usage(
            "The saved context must identify the observed review or batch revision.",
          );
        return { epoch, revision };
      }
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
              replace: values.replace
                ? { id: values.replace, ...observed(values.replace) }
                : undefined,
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
      } else if (operation === "list" && !argument) {
        result = await send(root);
      } else if (operation === "edit" && argument && values.file) {
        result = await send(
          root + "/content/" + encodeURIComponent(argument) + "/edit",
          {
            ...readChangeJson(values.file, "The field patch"),
            ...observed(),
          },
        );
      } else if (operation === "withdraw" && argument) {
        result = await send(
          root + "/content/" + encodeURIComponent(argument) + "/withdraw",
          {
            group: values.group,
            action:
              values.action === undefined ? undefined : Number(values.action),
            ...observed(),
          },
        );
      } else if (operation === "discard" && argument) {
        result = await send(
          root + "/" + encodeURIComponent(argument) + "/discard",
          observed(argument),
        );
      } else if (operation === "show") {
        result = await send(
          root + "/" + (argument ? encodeURIComponent(argument) : "pending"),
        );
      } else if (
        operation === "apply" &&
        !argument &&
        values.file &&
        !values.select &&
        !values.all
      ) {
        const preview = readEnvelope(values.file);
        result = await send(root + "/apply", preview.identity ?? preview);
      } else if (operation === "preview" && !argument && !values.file) {
        if (Boolean(values.select) === Boolean(values.all))
          usage("Use either --select ID[,ID...] or --all.");
        const staged = await send(root + "/pending");
        const identity = {
          clientId: clientId(),
          commandId: randomUUID(),
          epoch: staged.workspace.epoch,
          baseRevision: staged.workspace.revision,
          draftRevision: staged.draft.revision,
          selected: values.all
            ? staged.groups.map((g) => g.id)
            : values.select.split(",").map((id) => id.trim()),
        };
        result = await send(root + "/preview", identity);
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
      result = await send(
        route("/items/" + encodeURIComponent(operation), {
          scope: values.scope,
        }),
      );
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
      result = await direct(send, {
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
      result = await send(
        route("/records/" + encodeURIComponent(argument), {
          scope: values.scope,
        }),
      );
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
      result = await direct(send, {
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
        result = await direct(send, {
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
