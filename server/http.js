import { once } from "node:events";
import { access, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { join } from "node:path";
import express from "express";
import { enforceAccess } from "./access.js";
import { accessLog } from "./access-log.ts";
import { startAgent } from "./agent.ts";
import { api } from "./api.ts";
import { backupDatabase, backupStatus, lockData } from "./backup.ts";
import { databaseFile, distDir, loopbackAddress } from "./config.js";
import { migrate, openDatabase, schemaVersion, versionOf } from "./db.ts";

const dayMs = 86_400_000;

/**
 * @param {import('./backup.ts').Storage & {bind:string, port:number, allowedIps:string[], hostnames:string[], loopback?:boolean, loopbackProxyOrigin?:URL, agentEnabled?:boolean, tls?:{certFile:string,keyFile:string}}} settings
 * @param {{dev?:boolean, assetDir?:string, signals?:boolean, autoBackup?:boolean}} options
 */
export async function serve(
  settings,
  { dev = false, assetDir = distDir, signals = true, autoBackup = !dev } = {},
) {
  if (!dev) await access(join(assetDir, "index.html"));
  const release = await lockData(settings.dataDir);
  let database;
  let vite;
  let logs;
  const app = express();
  let server;
  let localServer;
  let agentServer;
  const mode = dev ? "development" : "production";
  const listen = async (listener, host) => {
    listener.listen({ host, port: settings.port, ipv6Only: true });
    await once(listener, "listening");
  };
  const close = (listener) =>
    new Promise((resolve, reject) =>
      listener.close((error) => (error ? reject(error) : resolve(undefined))),
    );
  const tlsOptions = async () => ({
    cert: await readFile(settings.tls.certFile),
    key: await readFile(settings.tls.keyFile),
    minVersion: "TLSv1.2",
  });
  try {
    const live = join(settings.dataDir, databaseFile);
    const exists = await access(live).then(
      () => true,
      (error) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    database = openDatabase(live);
    const version = versionOf(database);
    if (!dev && exists && version < schemaVersion)
      await backupDatabase(settings, "pre-migration");
    migrate(database);
    database.exec("PRAGMA journal_mode = WAL");

    app.set("env", dev ? "development" : "production");
    app.disable("x-powered-by");
    app.disable("trust proxy");
    if (!dev) {
      logs = accessLog(settings.dataDir);
      app.use((req, res, next) => {
        res.on("finish", () => {
          if (req.path.startsWith("/api/") || res.statusCode >= 400) {
            logs.write({
              at: new Date().toISOString(),
              address: req.socket.remoteAddress,
              status: res.statusCode,
              method: req.method,
              command: res.locals.command,
            });
          }
        });
        next();
      });
    }
    const networkAccess = enforceAccess(settings, {
      tls: !!settings.tls,
      dev,
      proxyOrigin:
        settings.bind === loopbackAddress
          ? settings.loopbackProxyOrigin
          : undefined,
    });
    if (!dev && settings.loopback) {
      const localAccess = enforceAccess(
        {
          bind: loopbackAddress,
          port: settings.port,
          allowedIps: [loopbackAddress],
          hostnames: ["localhost"],
        },
        { proxyOrigin: settings.loopbackProxyOrigin },
      );
      app.use((req, res, next) => {
        const check =
          req.socket.localAddress === loopbackAddress
            ? localAccess
            : networkAccess;
        check(req, res, next);
      });
      localServer = createServer(app);
    } else {
      app.use(networkAccess);
    }
    app.use("/api", api(database, mode, settings));

    if (dev) {
      const { createServer: createViteServer } = await import("vite");
      vite = await createViteServer({
        server: { middlewareMode: true, ws: false },
      });
      app.use(vite.middlewares);
    } else {
      app.use(
        express.static(assetDir, {
          setHeaders: (res, path) => {
            if (path.endsWith("index.html") || path.endsWith("sw.js"))
              res.setHeader("Cache-Control", "no-cache");
          },
        }),
      );
    }

    server = settings.tls
      ? createSecureServer(await tlsOptions(), app)
      : createServer(app);
    if (settings.agentEnabled) {
      agentServer = await startAgent(database, mode, settings.dataDir);
    }
    await listen(server, settings.bind);
    if (localServer) await listen(localServer, loopbackAddress);
  } catch (error) {
    if (server?.listening) await close(server);
    if (localServer?.listening) await close(localServer);
    if (agentServer?.listening) await close(agentServer);
    database?.close();
    await logs?.close();
    await vite?.close();
    await release();
    throw error;
  }

  const host = settings.bind.includes(":")
    ? `[${settings.bind}]`
    : settings.bind;
  const address = server.address();
  const origin = `${settings.tls ? "https" : "http"}://${host}:${address.port}`;
  console.log(`Personal Planner listening on ${origin}`);
  if (localServer)
    console.log(
      `Personal Planner listening on http://${loopbackAddress}:${address.port}`,
    );

  let scheduled;
  const backupIfDue = async () => {
    if (scheduled) return;
    try {
      const { lastSuccess } = await backupStatus(settings);
      if (!lastSuccess || Date.now() - +new Date(lastSuccess) >= dayMs) {
        scheduled = backupDatabase(settings, "scheduled");
        await scheduled;
      }
    } catch (error) {
      console.error("Scheduled backup failed:", error.code ?? error.name);
    } finally {
      scheduled = undefined;
    }
  };
  const timer = autoBackup
    ? setInterval(backupIfDue, 60 * 60 * 1000)
    : undefined;
  timer?.unref();
  if (autoBackup) void backupIfDue();

  const reload = async () => {
    try {
      server.setSecureContext(await tlsOptions());
      console.log("TLS certificate reloaded.");
    } catch (error) {
      console.error("TLS reload failed:", error.code ?? error.name);
    }
  };
  let stopping;
  const stop = () => {
    stopping ??= (async () => {
      clearInterval(timer);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      process.off("SIGHUP", reload);
      await Promise.all([
        close(server),
        localServer && close(localServer),
        agentServer && close(agentServer),
      ]);
      await scheduled?.catch(() => {});
      database.close();
      await logs?.close();
      await vite?.close();
      await release();
    })();
    return stopping;
  };
  if (signals) {
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    if (settings.tls) process.on("SIGHUP", reload);
  }
  return { origin, stop };
}
