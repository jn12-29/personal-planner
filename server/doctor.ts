import { X509Certificate } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { backupStatus, type Storage } from "./backup.ts";
import { databaseFile, loopbackAddress } from "./config.js";
import { integrity, openDatabase, versionOf } from "./db.ts";

export async function doctor(
  config: Storage & {
    bind: string;
    port: number;
    loopback?: boolean;
    tls?: { certFile: string; keyFile: string };
  },
) {
  const checks: Record<string, string> = {};
  const report = (name: string, task: () => Promise<string>) =>
    task().then(
      (result) => {
        checks[name] = result;
      },
      (error: Error) => {
        checks[name] = "Error: " + error.message;
      },
    );

  const available = (host: string) => () =>
    new Promise<string>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(config.port, host, () =>
        server.close(() => resolve("Address and port available")),
      );
    });
  await Promise.all([
    report("listener", available(config.bind)),
    ...(config.loopback
      ? [report("localListener", available(loopbackAddress))]
      : []),
    report("data", async () => {
      await access(config.dataDir, constants.R_OK | constants.W_OK);
      const db = openDatabase(join(config.dataDir, databaseFile), true);
      try {
        integrity(db);
        return "SQLite integrity OK, schema version " + versionOf(db);
      } finally {
        db.close();
      }
    }),
    report("backups", async () => {
      await access(dirname(config.backupDir), constants.R_OK | constants.W_OK);
      await access(config.backupDir, constants.R_OK | constants.W_OK).catch(
        (error) => {
          if (error.code !== "ENOENT") throw error;
        },
      );
      const status = await backupStatus(config);
      if (status.lastError) throw new Error(status.lastError);
      return status.lastSuccess
        ? "Last verified: " + status.lastSuccess
        : "No backups created yet";
    }),
    report("tls", async () => {
      if (!config.tls) return "HTTP over Tailscale";
      await access(config.tls.keyFile, constants.R_OK);
      const certificate = new X509Certificate(
        await readFile(config.tls.certFile),
      );
      if (+new Date(certificate.validTo) <= Date.now())
        throw new Error("Certificate expired");
      return "Certificate expires " + certificate.validTo;
    }),
  ]);
  console.log(JSON.stringify(checks, null, 2));
  return Object.values(checks).every((value) => !value.startsWith("Error:"));
}
