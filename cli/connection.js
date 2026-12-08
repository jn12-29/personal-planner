import { createInterface } from "node:readline/promises";

export class CliError extends Error {
  constructor(code, message, exit, details = {}) {
    super(message);
    this.code = code;
    this.exit = exit;
    this.details = details;
  }
}

export function usage(message) {
  throw new CliError("INVALID_INPUT", message, 2);
}

export function serverOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    usage(
      "Use the workspace's HTTP(S) address. Run planner config to connect.",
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

const presets = {
  cloudflare: {
    inputs: [
      ["PLANNER_CF_CLIENT_ID", "Cloudflare Client ID"],
      ["PLANNER_CF_CLIENT_SECRET", "Cloudflare Client Secret"],
    ],
    headers: ([id, secret]) => ({
      "CF-Access-Client-Id": id,
      "CF-Access-Client-Secret": secret,
    }),
  },
  bearer: {
    inputs: [["PLANNER_BEARER_TOKEN", "Bearer token"]],
    headers: ([token]) => ({ Authorization: "Bearer " + token }),
  },
  basic: {
    inputs: [
      ["PLANNER_BASIC_USERNAME", "Basic username"],
      ["PLANNER_BASIC_PASSWORD", "Basic password"],
    ],
    headers: ([username, password]) => {
      if (username.includes(":"))
        usage("A Basic username cannot contain a colon.");
      return {
        Authorization:
          "Basic " + Buffer.from(username + ":" + password).toString("base64"),
      };
    },
  },
  custom: {
    inputs: [
      ["PLANNER_AUTH_HEADERS", "Authentication headers (one JSON object)"],
    ],
    headers: ([json]) => {
      try {
        return JSON.parse(json);
      } catch {
        usage("Supply the authentication headers as a JSON object.");
      }
    },
  },
};

function preset(type) {
  if (!Object.hasOwn(presets, type))
    usage("Choose an authentication preset from planner config auth --help.");
  return presets[type];
}

function httpsOrigin(value) {
  const origin = serverOrigin(value);
  if (!origin.startsWith("https://"))
    usage("Authentication requires an HTTPS origin.");
  return origin;
}

const reservedHeaders = new Set([
  "connection",
  "content-length",
  "content-type",
  "expect",
  "forwarded",
  "host",
  "keep-alive",
  "origin",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function validatedHeaders(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    usage("Supply the authentication headers as a JSON object.");
  const headers = new Headers();
  for (const [name, field] of Object.entries(value)) {
    const key = name.toLowerCase();
    if (
      !/^[!#$%&'*+.^_\u0060|~\w-]+$/.test(key) ||
      reservedHeaders.has(key) ||
      key.startsWith("x-forwarded-") ||
      headers.has(key) ||
      typeof field !== "string" ||
      !field.trim() ||
      /[\u0000-\u001f\u007f]/.test(field)
    )
      usage(
        "Use unique, nonempty authentication headers with valid names and values.",
      );
    try {
      headers.set(key, field);
    } catch {
      usage("Use valid HTTP header values.");
    }
  }
  if (!headers.keys().next().value)
    usage("Supply at least one authentication header.");
  return Object.fromEntries(headers);
}

export async function withTerminalPrompt(read, { hidden = false } = {}) {
  if (!process.stdin.isTTY)
    usage(
      "Run planner config in a terminal. For unattended access, see planner config auth --help.",
    );
  const input = createInterface({
    input: process.stdin,
    // A hidden prompt still supports line editing without drawing the contents.
    output: hidden ? undefined : process.stderr,
    terminal: true,
    historySize: 0,
  });
  const cancel = new AbortController();
  input.on("SIGINT", () => cancel.abort());
  input.on("close", () => cancel.abort());
  try {
    return await read(async (label) => {
      if (hidden) process.stderr.write(label);
      const value = await input.question(hidden ? "" : label, {
        signal: cancel.signal,
      });
      if (hidden) process.stderr.write("\n");
      return value;
    });
  } catch (error) {
    if (cancel.signal.aborted) usage("Connection setup was cancelled.");
    throw error;
  } finally {
    input.close();
  }
}

export async function configureAuthentication(type, server) {
  const selected = preset(type);
  const origin = httpsOrigin(server);
  const values = await withTerminalPrompt(
    async (ask) => {
      const fields = [];
      for (const [, label] of selected.inputs) {
        const value = await ask(`${label} (hidden): `);
        if (!value.trim()) usage(`${label} is required.`);
        fields.push(value);
      }
      return fields;
    },
    { hidden: true },
  );
  return {
    origin,
    type,
    source: "config",
    headers: validatedHeaders(selected.headers(values)),
  };
}

export function authenticationFor(origin, saved) {
  const env = process.env;
  const type = env.PLANNER_AUTH_TYPE;
  const address = env.PLANNER_AUTH_ORIGIN;
  if (
    type !== undefined ||
    address !== undefined ||
    Object.values(presets).some(({ inputs }) =>
      inputs.some(([key]) => env[key] !== undefined),
    )
  ) {
    if (!type || !address)
      usage(
        "Set PLANNER_AUTH_TYPE and PLANNER_AUTH_ORIGIN to use authentication from the environment.",
      );
    const bound = httpsOrigin(address);
    if (bound === origin) {
      const selected = preset(type);
      const values = selected.inputs.map(([key]) => {
        const value = env[key];
        if (!value?.trim()) usage(`Set ${key} for this authentication preset.`);
        return value;
      });
      return {
        origin,
        type,
        source: "environment",
        headers: validatedHeaders(selected.headers(values)),
      };
    }
  }
  if (saved && saved.origin === origin) {
    httpsOrigin(origin);
    preset(saved.type);
    return {
      origin,
      type: saved.type,
      source: "config",
      headers: validatedHeaders(saved.headers),
    };
  }
}

export function authenticationStatus(active, saved) {
  const profile = active ?? saved;
  if (!profile) return { type: "none", configured: false, active: false };
  preset(profile.type);
  return {
    type: profile.type,
    origin: httpsOrigin(profile.origin),
    source: active?.source ?? "config",
    configured: true,
    active: Boolean(active),
  };
}

function authenticationHint(response, origin) {
  const { status, headers } = response;
  const location = headers.get("location");
  if (status >= 300 && status < 400 && location) {
    const login = URL.parse(location, origin);
    if (
      login?.protocol === "https:" &&
      (login.origin === origin ||
        login.hostname.endsWith(".cloudflareaccess.com")) &&
      /^\/cdn-cgi\/access\/login(?:\/|$)/.test(login.pathname)
    )
      return "cloudflare";
  }
  if (status !== 401 && status !== 403) return;
  const challenge = /(?:^|,\s*)(Basic|Bearer)\b/i.exec(
    headers.get("www-authenticate") ?? "",
  );
  return challenge?.[1].toLowerCase();
}

function networkMessage(error) {
  const code = error.cause?.code;
  if (
    error.name === "TimeoutError" ||
    ["UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT"].includes(code)
  )
    return "Connection timed out. Check that this device can reach the workspace.";
  if (["ENOTFOUND", "EAI_AGAIN"].includes(code))
    return "The workspace hostname did not resolve. Check the address and DNS.";
  if (code === "ECONNREFUSED")
    return "The server refused the connection. Check that Planner is running and the port is correct.";
  if (typeof code === "string" && /CERT|ISSUER|TLS/.test(code))
    return "HTTPS verification failed. Check the hostname and the server certificate trust.";
  return "Connection failed. Check the server address and network.";
}

export function requester(origin, authentication, { diagnostic = false } = {}) {
  return async (path, body) => {
    let response;
    let text;
    try {
      response = await fetch(origin + "/api/agent" + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...authentication?.headers,
          ...(body === undefined
            ? {}
            : { Origin: origin, "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
      });
      if (
        response.ok ||
        (!diagnostic && !authentication && response.status >= 400)
      )
        text = await response.text();
      else await response.body?.cancel();
    } catch (error) {
      throw new CliError(
        "NETWORK",
        body === undefined
          ? networkMessage(error)
          : "The result is unknown. Read the current state or retry the exact envelope and commandId.",
        5,
      );
    }
    const { status } = response;
    const hint = authenticationHint(response, origin);
    if (status >= 300 && status < 400)
      throw new CliError(
        "REDIRECT",
        hint === "cloudflare"
          ? "Cloudflare Access returned a login redirect. Check the service token or run planner config."
          : "The server redirected. Use the final workspace address.",
        5,
        { status, hint },
      );
    let data;
    if (text !== undefined) {
      try {
        data = JSON.parse(text);
      } catch {
        // Non-JSON HTTP responses have no domain payload.
      }
    }
    if (!response.ok) {
      const exit =
        status === 401 || status === 403
          ? 3
          : status === 409
            ? 4
            : status < 500
              ? 2
              : 5;
      // An authentication gateway may reflect credentials in its response body.
      throw new CliError(
        data?.code ?? "HTTP_" + status,
        data?.message ??
          (exit === 3
            ? "Access denied. Check the gateway credentials and the server's access policy, or run planner config."
            : exit === 4
              ? "Planner reports a conflict. Read the current state before retrying."
              : diagnostic && status === 404
                ? "The current Planner Agent API was not found at this address. Check the workspace URL and server release."
                : "Planner returned HTTP " + status + "."),
        exit,
        data ?? { status, hint },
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
        "Expected a Planner JSON response. Check the server origin.",
        5,
      );
    return data;
  };
}

export async function verifyConnection(origin, auth) {
  const send = requester(origin, auth, { diagnostic: true });
  const start = performance.now();
  try {
    const description = await send("/describe");
    if (
      description?.product !== "Personal Planner" ||
      typeof description.version !== "string"
    )
      throw new CliError(
        "BAD_RESPONSE",
        "This address did not identify itself as Personal Planner.",
        5,
      );
    const head = await send("/workspace?limit=1");
    if (typeof head?.epoch !== "string" || !Number.isSafeInteger(head.revision))
      throw new CliError(
        "BAD_RESPONSE",
        "Planner did not return a readable workspace.",
        5,
      );
    return {
      mode: description.mode,
      serverVersion: description.version,
      epoch: head.epoch,
      revision: head.revision,
      latencyMs: Math.round(performance.now() - start),
    };
  } catch (error) {
    if (error instanceof CliError) {
      error.details = {
        ...error.details,
        server: origin,
        auth: authenticationStatus(auth),
      };
    }
    throw error;
  }
}
