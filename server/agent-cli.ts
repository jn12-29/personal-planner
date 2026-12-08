import { readFileSync } from "node:fs";
import { request } from "node:http";
import { agentSocketPath, development, loadProduction } from "./config.js";

const usage =
  "agent [--dev | --config PATH] {describe | workspace [active|inbox] | item ID | search QUERY [SCOPE] [OFFSET] | review [DAYS] | activity [OFFSET] | preview | apply | undo}\n" +
  "preview, apply and undo read a JSON command from stdin.";

function query(path: string, values: Record<string, string>) {
  return path + "?" + new URLSearchParams(values);
}

function route(args: string[]) {
  const [command, first, second, third] = args;
  switch (command) {
    case "describe":
      if (args.length === 1) return "/describe";
      break;
    case "workspace":
      if (args.length <= 2)
        return query("/workspace", { scope: first ?? "active" });
      break;
    case "item":
      if (args.length === 2) return "/items/" + encodeURIComponent(first);
      break;
    case "search":
      if (args.length >= 2 && args.length <= 4)
        return query("/search", {
          q: first,
          scope: second ?? "active",
          offset: third ?? "0",
        });
      break;
    case "review":
      if (args.length <= 2) return query("/review", { days: first ?? "7" });
      break;
    case "activity":
      if (args.length <= 2)
        return query("/agent-activity", { offset: first ?? "0" });
      break;
    case "preview":
    case "apply":
    case "undo":
      if (args.length === 1) return "/" + command;
      break;
  }
  throw new Error(usage);
}

function send(socketPath: string, path: string, body?: string) {
  return new Promise<{ status: number; data: string }>((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path: "/api/agent" + path,
        method: body === undefined ? "GET" : "POST",
        headers:
          body === undefined ? {} : { "Content-Type": "application/json" },
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode!, data }));
        res.on("error", reject);
      },
    );
    req.on("error", reject).end(body);
  });
}

const args = process.argv.slice(2);
try {
  if (!args.length || args[0] === "--help") {
    console.log(usage);
  } else {
    const dev = args[0] === "--dev";
    let configPath;
    if (dev) args.shift();
    else if (args[0] === "--config") {
      [, configPath] = args.splice(0, 2);
      if (!configPath) throw new Error(usage);
    }
    const path = route(args);
    const config = dev ? development : loadProduction(configPath);
    if (!config.agentEnabled)
      throw new Error(
        "Enable agent.enabled in the production YAML and restart the service.",
      );
    const body = ["/preview", "/apply", "/undo"].includes(path)
      ? readFileSync(0, "utf8")
      : undefined;
    const result = await send(agentSocketPath(config.dataDir), path, body);
    if (result.status >= 400) {
      console.error(result.data);
      process.exitCode = 1;
    } else {
      console.log(result.data);
    }
  }
} catch (error) {
  const failure = error as NodeJS.ErrnoException;
  const message =
    ["ENOENT", "ECONNREFUSED"].includes(failure.code ?? "") &&
    failure.syscall === "connect"
      ? "The Agent socket is unavailable. Start Personal Planner with Agent access enabled."
      : failure.message;
  console.error(JSON.stringify({ code: failure.code ?? "AGENT_CLI", message }));
  process.exitCode = 1;
}
