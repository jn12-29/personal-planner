import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, stat, writeFile } from "node:fs/promises";
import {
  createServer as httpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as httpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { plannerTestEnv, temporary } from "./helpers.ts";
import { certificate } from "./tls.ts";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../cli/planner.js", import.meta.url));

test("CLI presets share one HTTPS request path and never forward or report credentials", async (t) => {
  const storage = await temporary();
  t.after(storage.dispose);
  const { certFile, keyFile } = await certificate(storage.directory);
  const tls = { cert: await readFile(certFile), key: await readFile(keyFile) };
  const calls: {
    target: string;
    path?: string;
    method?: string;
    headers: IncomingMessage["headers"];
  }[] = [];
  let redirect: string | undefined;
  let deny = false;
  async function listen(target: string, secure: boolean) {
    const handler = (req: IncomingMessage, res: ServerResponse) => {
      calls.push({
        target,
        path: req.url,
        method: req.method,
        headers: req.headers,
      });
      req.resume();
      res.setHeader("Content-Type", "application/json");
      if (target === "primary" && redirect) {
        res.writeHead(307, { Location: redirect });
        res.end();
      } else if (target === "primary" && deny) {
        res.statusCode = 403;
        res.end(
          JSON.stringify({
            code: "REFLECTED",
            message: req.headers.authorization,
            headers: req.headers,
          }),
        );
      } else {
        res.end(
          JSON.stringify(
            req.url === "/api/agent/describe"
              ? {
                  product: "Personal Planner",
                  mode: "production",
                  version: "current",
                }
              : { epoch: randomUUID(), revision: 1, message: "ok" },
          ),
        );
      }
    };
    const server = secure ? httpsServer(tls, handler) : httpServer(handler);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    return `${secure ? "https" : "http"}://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const origin = await listen("primary", true);
  const differentPort = await listen("other HTTPS origin", true);
  const cleartext = await listen("HTTP origin", false);
  const baseEnv = {
    ...plannerTestEnv(storage.directory),
    NODE_EXTRA_CA_CERTS: certFile,
  };
  const types = [
    {
      type: "cloudflare",
      env: {
        PLANNER_CF_CLIENT_ID: "fixture-id",
        PLANNER_CF_CLIENT_SECRET: "fixture-secret",
      },
      headers: {
        "cf-access-client-id": "fixture-id",
        "cf-access-client-secret": "fixture-secret",
      },
    },
    {
      type: "bearer",
      env: { PLANNER_BEARER_TOKEN: "fixture-token" },
      headers: { authorization: "Bearer fixture-token" },
    },
    {
      type: "basic",
      env: {
        PLANNER_BASIC_USERNAME: "fixture-user",
        PLANNER_BASIC_PASSWORD: "fixture-password",
      },
      headers: {
        authorization:
          "Basic " +
          Buffer.from("fixture-user:fixture-password").toString("base64"),
      },
    },
    {
      type: "custom",
      env: {
        PLANNER_AUTH_HEADERS:
          '{"X-Lab-Key":"fixture-key","Cookie":"fixture-cookie"}',
      },
      headers: { "x-lab-key": "fixture-key", cookie: "fixture-cookie" },
    },
  ];
  for (const { type, env, headers } of types) {
    const result = await run(process.execPath, [cli, "doctor"], {
      env: {
        ...baseEnv,
        PLANNER_SERVER: origin,
        PLANNER_AUTH_ORIGIN: origin + "/",
        PLANNER_AUTH_TYPE: type,
        ...env,
      },
    });
    assert.deepEqual(JSON.parse(result.stdout).auth, {
      type,
      origin,
      source: "environment",
      configured: true,
      active: true,
    });
    assert.deepEqual(
      calls.slice(-2).map(({ path }) => path),
      ["/api/agent/describe", "/api/agent/workspace?limit=1"],
    );
    for (const [name, value] of Object.entries(headers)) {
      assert.equal(calls.at(-2)?.headers[name], value);
      assert.equal(calls.at(-1)?.headers[name], value);
      assert.ok(!result.stdout.includes(value));
    }
  }

  const bearer = {
    ...baseEnv,
    PLANNER_SERVER: origin,
    PLANNER_AUTH_ORIGIN: origin,
    PLANNER_AUTH_TYPE: "bearer",
    PLANNER_BEARER_TOKEN: "fixture-token",
  };
  await run(process.execPath, [cli, "item", "add", "Fixture"], { env: bearer });
  const write = calls.at(-1)!;
  assert.equal(write.path, "/api/agent/apply");
  assert.equal(write.method, "POST");
  assert.equal(write.headers.origin, origin);
  assert.equal(write.headers["content-type"], "application/json");
  assert.equal(write.headers.authorization, "Bearer fixture-token");
  const file = join(storage.directory, "personal-planner", "cli.json");
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.ok(saved.clientId);
  assert.ok(!saved.auth);

  await writeFile(
    file,
    JSON.stringify({
      ...saved,
      server: origin,
      auth: {
        type: "bearer",
        origin,
        headers: { Authorization: "Bearer saved-fixture" },
      },
    }),
  );
  const configDoctor = await run(process.execPath, [cli, "doctor"], {
    env: baseEnv,
  });
  assert.equal(JSON.parse(configDoctor.stdout).auth.source, "config");
  assert.equal(calls.at(-1)?.headers.authorization, "Bearer saved-fixture");
  await run(process.execPath, [cli, "doctor"], { env: bearer });
  assert.equal(calls.at(-1)?.headers.authorization, "Bearer fixture-token");

  for (const target of [differentPort, cleartext]) {
    const result = await run(
      process.execPath,
      [cli, "doctor", "--server", target],
      { env: bearer },
    );
    assert.equal(JSON.parse(result.stdout).auth.active, false);
    assert.equal(calls.at(-1)?.headers.authorization, undefined);
  }

  for (const target of [origin, differentPort, cleartext]) {
    redirect = target + "/location-that-must-not-be-followed";
    const before = calls.length;
    await assert.rejects(
      run(process.execPath, [cli, "doctor"], { env: bearer }),
      (error: unknown) => {
        const { code, stderr } = error as { code: number; stderr: string };
        return (
          code === 5 &&
          JSON.parse(stderr).code === "REDIRECT" &&
          !stderr.includes(redirect!)
        );
      },
    );
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1)?.headers.authorization, "Bearer fixture-token");
  }
  redirect = undefined;
  deny = true;
  await assert.rejects(
    run(process.execPath, [cli, "doctor"], { env: bearer }),
    (error: unknown) => {
      const { code, stderr } = error as { code: number; stderr: string };
      assert.equal(code, 3);
      assert.equal(JSON.parse(stderr).code, "HTTP_403");
      assert.ok(!stderr.includes("fixture-token"));
      return true;
    },
  );

  const before = calls.length;
  await assert.rejects(
    run(process.execPath, [cli, "doctor"], {
      env: { ...bearer, NODE_EXTRA_CA_CERTS: "" },
    }),
    (error: unknown) => {
      const { code, stderr } = error as { code: number; stderr: string };
      return (
        code === 5 &&
        /HTTPS verification failed/.test(stderr) &&
        !stderr.includes("fixture-token")
      );
    },
  );
  for (const env of [
    { ...bearer, PLANNER_AUTH_ORIGIN: cleartext, PLANNER_SERVER: cleartext },
    { ...bearer, PLANNER_AUTH_ORIGIN: "" },
    {
      ...bearer,
      PLANNER_AUTH_TYPE: "custom",
      PLANNER_AUTH_HEADERS: '{"HOST":"fixture-key"}',
    },
    {
      ...bearer,
      PLANNER_AUTH_TYPE: "custom",
      PLANNER_AUTH_HEADERS: '{"X-Lab-Key":"fixture-key\\nInjected:"}',
    },
  ]) {
    await assert.rejects(
      run(process.execPath, [cli, "doctor"], { env }),
      (error: unknown) => {
        const { code, stderr } = error as { code: number; stderr: string };
        return (
          code === 2 &&
          JSON.parse(stderr).code === "INVALID_INPUT" &&
          !stderr.includes("fixture-key")
        );
      },
    );
  }
  assert.equal(calls.length, before);
});

async function terminal(
  env: NodeJS.ProcessEnv,
  args: string[],
  prompts: [string, string][],
) {
  const child = spawn(
    "/bin/sh",
    [
      "-c",
      '/bin/cat | /usr/bin/script -q /dev/null "$@"',
      "planner-pty",
      process.execPath,
      cli,
      ...args,
    ],
    { env, timeout: 12_000 },
  );
  let index = 0;
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
    const prompt = prompts[index];
    if (prompt && output.includes(prompt[0])) {
      index++;
      if (index < prompts.length) child.stdin.write(prompt[1] + "\n");
      else child.stdin.end(prompt[1] + "\n");
    }
  });
  if (!prompts.length) child.stdin.end();
  const [exit] = await once(child, "close");
  assert.equal(index, prompts.length, output);
  return { exit, output };
}

test(
  "first connection, failed setup, rotation and clearing through the terminal",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const storage = await temporary();
    t.after(storage.dispose);
    const { certFile, keyFile } = await certificate(storage.directory);
    const tls = {
      cert: await readFile(certFile),
      key: await readFile(keyFile),
    };
    const env = {
      ...plannerTestEnv(storage.directory),
      NODE_EXTRA_CA_CERTS: certFile,
    };
    const invoke = async (...args: string[]) =>
      JSON.parse((await run(process.execPath, [cli, ...args], { env })).stdout);
    const login =
      "https://fixture.cloudflareaccess.com/cdn-cgi/access/login/workspace?state=hidden-redirect-state";
    const firstKey = "hidden-first-key";
    const nextKey = "hidden-next-key";
    let challenge = "cloudflare";
    let malformedWorkspace = false;
    const authorize = (req: IncomingMessage, res: ServerResponse) => {
      if (challenge === "cloudflare") {
        const key = req.headers["cf-access-client-secret"];
        if (!key) {
          res.writeHead(302, { Location: login });
          res.end();
          return false;
        }
        if (key !== firstKey && key !== nextKey) {
          res.statusCode = 403;
          res.end(String(key));
          return false;
        }
      } else {
        res.writeHead(401, {
          "WWW-Authenticate": challenge + ' realm="fixture"',
        });
        res.end();
        return false;
      }
      return true;
    };
    const workspace = (req: IncomingMessage, res: ServerResponse) => {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify(
          req.url === "/api/agent/describe"
            ? {
                product: "Personal Planner",
                mode: "production",
                version: "current",
              }
            : malformedWorkspace
              ? { message: "not a workspace" }
              : { epoch: randomUUID(), revision: 1 },
        ),
      );
    };
    const direct = httpServer(workspace);
    const protectedServer = httpsServer(tls, (req, res) => {
      if (authorize(req, res)) workspace(req, res);
    });
    async function bind(
      server: typeof direct | typeof protectedServer,
      scheme: string,
    ) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(
        () => new Promise<void>((resolve) => server.close(() => resolve())),
      );
      return scheme + "://127.0.0.1:" + (server.address() as AddressInfo).port;
    }
    const local = await bind(direct, "http");
    const origin = await bind(protectedServer, "https");
    const file = join(storage.directory, "personal-planner", "cli.json");

    const localSetup = await terminal(
      env,
      ["config"],
      [["Workspace address", local]],
    );
    assert.equal(localSetup.exit, 0, localSetup.output);
    assert.match(localSetup.output, /Connected to .*Settings saved\./);
    const original = await readFile(file, "utf8");
    assert.equal(JSON.parse(original).server, local);
    assert.equal(JSON.parse(original).auth, undefined);

    const failure = await terminal(
      env,
      ["config", "--server", origin],
      [
        ["[cloudflare]", ""],
        ["Cloudflare Client ID", "hidden-id"],
        ["Cloudflare Client Secret", "hidden-wrong-key"],
        ["Try again?", "n"],
      ],
    );
    assert.equal(failure.exit, 3, failure.output);
    assert.match(failure.output, /Cloudflare Access/);
    assert.doesNotMatch(
      failure.output,
      /hidden-wrong-key|hidden-redirect-state/,
    );
    assert.equal(await readFile(file, "utf8"), original);

    const accepted = await terminal(
      env,
      ["config", "--server", origin],
      [
        ["[cloudflare]", ""],
        ["Cloudflare Client ID", "hidden-id"],
        ["Cloudflare Client Secret", firstKey],
      ],
    );
    assert.equal(accepted.exit, 0, accepted.output);
    assert.doesNotMatch(
      accepted.output,
      /hidden-id|hidden-first-key|hidden-redirect-state/,
    );
    const status = {
      type: "cloudflare",
      origin,
      source: "config",
      configured: true,
      active: true,
    };
    assert.deepEqual(await invoke("config", "auth", "show"), status);
    assert.deepEqual((await invoke("config", "show")).auth, status);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const beforeRotation = await readFile(file, "utf8");
    assert.equal(
      JSON.parse(beforeRotation).auth.headers["cf-access-client-secret"],
      firstKey,
    );

    malformedWorkspace = true;
    const rotation = ["config", "auth", "set", "cloudflare"];
    const credentials: [string, string][] = [
      ["Cloudflare Client ID", "hidden-id"],
      ["Cloudflare Client Secret", nextKey],
    ];
    const rejectedRotation = await terminal(env, rotation, credentials);
    assert.equal(rejectedRotation.exit, 5, rejectedRotation.output);
    assert.match(rejectedRotation.output, /readable workspace/);
    assert.equal(await readFile(file, "utf8"), beforeRotation);
    malformedWorkspace = false;
    assert.equal((await invoke("doctor")).auth.active, true);
    assert.equal((await terminal(env, rotation, credentials)).exit, 0);
    const rotated = JSON.parse(await readFile(file, "utf8"));
    assert.equal(rotated.auth.headers["cf-access-client-secret"], nextKey);
    assert.equal(rotated.clientId, JSON.parse(original).clientId);

    await invoke("config", "set", "server", local);
    assert.deepEqual(await invoke("config", "auth", "show"), {
      ...status,
      active: false,
    });
    assert.deepEqual(
      await invoke("config", "auth", "show", "--server", origin),
      status,
    );
    await invoke("config", "auth", "clear");
    assert.equal(
      (await invoke("config", "auth", "show", "--server", origin)).configured,
      false,
    );
    assert.equal(
      JSON.parse(await readFile(file, "utf8")).clientId,
      rotated.clientId,
    );

    const cleared = await readFile(file, "utf8");
    const jobConfig = join(storage.directory, "unattended");
    const jobEnv = {
      ...env,
      XDG_CONFIG_HOME: jobConfig,
      PLANNER_AUTH_ORIGIN: origin,
      PLANNER_AUTH_TYPE: "cloudflare",
      PLANNER_CF_CLIENT_ID: "hidden-id",
      PLANNER_CF_CLIENT_SECRET: nextKey,
    };
    const unattended = await run(process.execPath, [cli, "doctor"], {
      env: jobEnv,
    });
    assert.equal(JSON.parse(unattended.stdout).auth.source, "environment");
    await run(process.execPath, [cli, "config"], { env: jobEnv });
    const job = JSON.parse(
      await readFile(join(jobConfig, "personal-planner", "cli.json"), "utf8"),
    );
    assert.equal(job.server, origin);
    assert.equal(job.auth, undefined);
    assert.equal(await readFile(file, "utf8"), cleared);
    for (const [scheme, hint] of [
      ["Basic", "basic"],
      ["Bearer", "bearer"],
    ]) {
      challenge = scheme;
      await assert.rejects(
        run(process.execPath, [cli, "doctor", "--server", origin], { env }),
        (error: unknown) =>
          JSON.parse((error as { stderr: string }).stderr).hint === hint,
      );
    }
    await assert.rejects(
      run(process.execPath, [cli, "config", "set", "server", origin], { env }),
    );
    assert.equal(await readFile(file, "utf8"), cleared);
  },
);
