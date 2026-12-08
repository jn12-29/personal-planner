import { readFileSync, realpathSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { normalizeIp } from "./access.js";

const projectDir = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const appDataDir = join(
  homedir(),
  "Library",
  "Application Support",
  "Personal Planner",
);
const devDataDir = join(appDataDir, "Development");
const tailscaleAddresses = new BlockList();
tailscaleAddresses.addSubnet("100.64.0.0", 10, "ipv4");
tailscaleAddresses.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

export const distDir = join(projectDir, "dist");
export const databaseFile = "planner.sqlite";
export const loopbackAddress = "127.0.0.1";
export const agentSocketPath = (dataDir) => join(dataDir, ".agent", "ipc");
export const productionConfigPath = join(
  appDataDir,
  "Production",
  "production.yaml",
);

export const development = {
  bind: loopbackAddress,
  port: 5174,
  allowedIps: [loopbackAddress],
  hostnames: ["localhost"],
  dataDir: devDataDir,
  backupDir: join(appDataDir, "Development Backups"),
  agentEnabled: true,
};

function tailscaleIp(value, field) {
  const ip = normalizeIp(value);
  if (!ip || !tailscaleAddresses.check(ip, isIP(ip) === 4 ? "ipv4" : "ipv6")) {
    throw new Error(`${field} must be a single Tailscale IP address`);
  }
  return ip;
}

function contains(parent, path) {
  const fromParent = relative(parent, path);
  return (
    fromParent !== ".." &&
    !fromParent.startsWith("../") &&
    !isAbsolute(fromParent)
  );
}

function storageDirectory(value, field) {
  if (typeof value !== "string" || !isAbsolute(value)) {
    throw new Error(`${field} must be an absolute directory path`);
  }
  const path = resolve(value);
  if (
    [projectDir, devDataDir].some(
      (other) => contains(other, path) || contains(path, other),
    )
  ) {
    throw new Error(
      `${field} must be separate from the source checkout and development data`,
    );
  }
  return path;
}

export function loadProduction(path, appDir = appDataDir) {
  const configFile = path ?? join(appDir, "Production", "production.yaml");
  let configPath;
  try {
    configPath = realpathSync(configFile);
  } catch (error) {
    if (path !== undefined || error.code !== "ENOENT") throw error;
  }
  if (configPath && contains(projectDir, configPath))
    throw new Error("Keep the production config outside the source checkout");
  const config = configPath
    ? parse(readFileSync(configPath, "utf8"))
    : {
        server: {
          bind: loopbackAddress,
          port: 5173,
          allowedIps: [loopbackAddress],
          hostnames: ["localhost"],
        },
      };
  const server = config?.server;
  const storage = config?.storage ?? {};
  const local = server?.bind === loopbackAddress;
  const bind = local
    ? loopbackAddress
    : tailscaleIp(server?.bind, "server.bind");
  if (isIP(bind) !== 4)
    throw new Error("server.bind must be the host Tailscale IPv4 address");
  const {
    port,
    allowedIps,
    hostnames = [],
    loopback = false,
    loopbackProxyOrigin,
  } = server;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("server.port must be an integer from 1 to 65535");
  }
  if (!Array.isArray(allowedIps) || allowedIps.length === 0) {
    throw new Error("server.allowedIps must contain at least one client IP");
  }
  if (local && allowedIps.some((ip) => normalizeIp(ip) !== loopbackAddress))
    throw new Error("A loopback instance only authorizes 127.0.0.1");
  if (typeof loopback !== "boolean")
    throw new Error("server.loopback must be a boolean");
  const proxyOrigin =
    typeof loopbackProxyOrigin === "string"
      ? URL.parse(loopbackProxyOrigin)
      : null;
  if (loopbackProxyOrigin !== undefined) {
    if (!local && !loopback)
      throw new Error(
        "server.loopbackProxyOrigin requires a loopback listener",
      );
    if (
      proxyOrigin?.protocol !== "https:" ||
      proxyOrigin.origin !== loopbackProxyOrigin
    )
      throw new Error(
        "server.loopbackProxyOrigin must be an exact HTTPS origin",
      );
  }

  const hostnamePattern =
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
  if (
    !Array.isArray(hostnames) ||
    hostnames.some(
      (name) =>
        typeof name !== "string" ||
        !hostnamePattern.test(name) ||
        !/[a-z]/i.test(name),
    )
  ) {
    throw new Error("server.hostnames must contain exact MagicDNS names");
  }

  const dataDir = storageDirectory(
    storage.dataDir ?? (local ? join(appDir, "Production") : undefined),
    "storage.dataDir",
  );
  const backupDir = storageDirectory(
    storage.backupDir ??
      (local ? join(appDir, "Production Backups") : undefined),
    "storage.backupDir",
  );
  const syncDir =
    storage.syncDir == null
      ? undefined
      : storageDirectory(storage.syncDir, "storage.syncDir");
  const directories = [dataDir, backupDir, ...(syncDir ? [syncDir] : [])];
  if (
    directories.some((dir, index) =>
      directories
        .slice(index + 1)
        .some((other) => contains(dir, other) || contains(other, dir)),
    )
  ) {
    throw new Error(
      "Data, backups and sync copies must use separate directories",
    );
  }
  const retention = {
    daily: 30,
    weekly: 12,
    monthly: 12,
    ...storage.retention,
  };
  for (const key of ["daily", "weekly", "monthly"]) {
    if (
      !Number.isInteger(retention[key]) ||
      retention[key] < 1 ||
      retention[key] > 365
    ) {
      throw new Error(
        `storage.retention.${key} must be an integer from 1 to 365`,
      );
    }
  }
  const tls = server.tls == null ? undefined : server.tls;
  const agentEnabled = config?.agent?.enabled ?? false;
  if (typeof agentEnabled !== "boolean") {
    throw new Error("agent.enabled must be a boolean");
  }
  if (
    tls &&
    [tls.certFile, tls.keyFile].some(
      (value) =>
        typeof value !== "string" ||
        !isAbsolute(value) ||
        contains(projectDir, realpathSync(value)),
    )
  ) {
    throw new Error(
      "TLS certificate and key must use absolute paths outside the source checkout",
    );
  }

  return {
    bind,
    port,
    loopback: !local && loopback,
    loopbackProxyOrigin: proxyOrigin ?? undefined,
    allowedIps: local
      ? [loopbackAddress]
      : allowedIps.map((ip) => tailscaleIp(ip, "server.allowedIps entry")),
    hostnames: hostnames.map((name) => name.toLowerCase()),
    dataDir,
    backupDir,
    syncDir,
    retention,
    tls,
    agentEnabled,
  };
}
