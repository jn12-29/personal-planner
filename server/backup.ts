import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  access,
  cp,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { backup } from "node:sqlite";
import lockfile from "proper-lockfile";
import { z } from "zod";
import { addDays } from "../shared/dates.ts";
import type { BackupStatus } from "../shared/model.ts";
import { databaseFile } from "./config.js";
import {
  integrity,
  migrate,
  openDatabase,
  schemaVersion,
  versionOf,
} from "./db.ts";
import { importJson } from "./export.ts";

export interface Storage {
  dataDir: string;
  backupDir: string;
  syncDir?: string;
  retention?: { daily: number; weekly: number; monthly: number };
}

const emptyStatus: BackupStatus = {
  lastSuccess: null,
  lastError: null,
  copiedAt: null,
};
const namePrefix = "planner-";
const statusFile = (storage: Storage) =>
  join(storage.dataDir, "backup-status.json");
const manifestSchema = z.strictObject({
  format: z.literal("xu.sqlite"),
  version: z.literal(1),
  schemaVersion: z.number().int().min(0).max(schemaVersion),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  at: z.iso.datetime(),
  reason: z.enum(["manual", "scheduled", "pre-migration", "pre-restore"]),
});
type Manifest = z.infer<typeof manifestSchema>;
type Reason = Manifest["reason"];

export async function lockData(directory: string) {
  await mkdir(directory, { recursive: true });
  try {
    return await lockfile.lock(directory, { stale: 10000, update: 3000 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOCKED") {
      throw new Error(
        "The data directory is in use. Stop the running service before restoring or starting another instance.",
      );
    }
    throw error;
  }
}

export async function backupStatus(storage: Storage): Promise<BackupStatus> {
  try {
    return JSON.parse(
      await readFile(statusFile(storage), "utf8"),
    ) as BackupStatus;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyStatus;
    throw error;
  }
}

async function saveStatus(storage: Storage, value: BackupStatus) {
  const temporary = statusFile(storage) + "." + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
    await rename(temporary, statusFile(storage));
  } finally {
    await rm(temporary, { force: true });
  }
}

async function hash(path: string) {
  const value = createHash("sha256");
  for await (const bytes of createReadStream(path)) value.update(bytes);
  return value.digest("hex");
}

async function snapshot(sourcePath: string, target: string) {
  const source = openDatabase(sourcePath, true);
  try {
    await backup(source, target);
  } finally {
    source.close();
  }
  const output = openDatabase(target);
  try {
    output.exec("PRAGMA journal_mode = DELETE");
    integrity(output);
    return versionOf(output);
  } finally {
    output.close();
  }
}

async function prune(storage: Storage) {
  const retained = storage.retention ?? { daily: 30, weekly: 12, monthly: 12 };
  const folders = (
    await readdir(storage.backupDir, { withFileTypes: true })
  ).filter((entry) => entry.isDirectory() && entry.name.startsWith(namePrefix));
  const snapshots = (
    await Promise.all(
      folders.map(async (entry) => {
        const path = join(storage.backupDir, entry.name);
        try {
          return {
            path,
            manifest: manifestSchema.parse(
              JSON.parse(await readFile(join(path, "manifest.json"), "utf8")),
            ),
          };
        } catch {
          return null;
        }
      }),
    )
  )
    .filter((entry) => entry !== null)
    .sort((a, b) => b.manifest.at.localeCompare(a.manifest.at));

  const keep = new Set(
    snapshots.slice(0, retained.daily).map((entry) => entry.path),
  );
  const tiers = [
    [retained.daily, (day: string) => day],
    [
      retained.weekly,
      (day: string) => addDays(day, -((new Date(day).getUTCDay() + 6) % 7)),
    ],
    [retained.monthly, (day: string) => day.slice(0, 7)],
  ] as const;
  for (const [limit, key] of tiers) {
    const buckets = new Set<string>();
    for (const entry of snapshots) {
      const bucket = key(entry.manifest.at.slice(0, 10));
      if (buckets.size >= limit) break;
      if (!buckets.has(bucket)) {
        buckets.add(bucket);
        keep.add(entry.path);
      }
    }
  }
  for (const entry of snapshots) {
    if (!keep.has(entry.path)) await rm(entry.path, { recursive: true });
  }
}

async function copySnapshot(path: string, syncDir: string) {
  await mkdir(syncDir, { recursive: true });
  const temporary = await mkdtemp(join(dirname(syncDir), ".planner-sync-"));
  try {
    await cp(path, temporary, { recursive: true });
    await rename(temporary, join(syncDir, basename(path)));
  } finally {
    await rm(temporary, { force: true, recursive: true });
  }
}

const issue = (error: unknown) =>
  (error as NodeJS.ErrnoException).code ?? "BACKUP_FAILED";

export async function backupDatabase(
  storage: Storage,
  reason: Reason = "manual",
) {
  const previous = await backupStatus(storage);
  let path = "";
  let staging: string | undefined;
  let result: BackupStatus = previous;
  try {
    await mkdir(storage.backupDir, { recursive: true });
    staging = await mkdtemp(
      join(dirname(storage.backupDir), ".planner-snapshot-"),
    );
    const target = join(staging, databaseFile);
    const version = await snapshot(join(storage.dataDir, databaseFile), target);
    const at = new Date().toISOString();
    const manifest: Manifest = {
      format: "xu.sqlite",
      version: 1,
      schemaVersion: version,
      hash: await hash(target),
      at,
      reason,
    };
    await writeFile(
      join(staging, "manifest.json"),
      JSON.stringify(manifest, null, 2),
      { mode: 0o600 },
    );
    path = join(
      storage.backupDir,
      namePrefix + at.replaceAll(":", "-") + "-" + randomUUID(),
    );
    await rename(staging, path);
    result = { ...previous, lastSuccess: at, lastError: null };
    if (storage.syncDir) {
      try {
        await copySnapshot(path, storage.syncDir);
        result.copiedAt = new Date().toISOString();
      } catch (error) {
        result.lastError = "SYNC_COPY: " + issue(error);
      }
    }
    if (!result.lastError) await prune(storage);
    await saveStatus(storage, result);
    return { path, ...result };
  } catch (error) {
    await saveStatus(storage, { ...result, lastError: issue(error) }).catch(
      () => {},
    );
    throw error;
  } finally {
    if (staging) await rm(staging, { force: true, recursive: true });
  }
}

export async function restoreDatabase(
  storage: Storage,
  input: string,
  { preserveSchema = false } = {},
) {
  const release = await lockData(storage.dataDir);
  const directory = await mkdtemp(join(storage.dataDir, ".restore-")).catch(
    async (error) => {
      await release();
      throw error;
    },
  );
  try {
    const staged = join(directory, databaseFile);
    if ((await stat(input)).isDirectory()) {
      const manifest = manifestSchema.parse(
        JSON.parse(await readFile(join(input, "manifest.json"), "utf8")),
      );
      const source = join(input, databaseFile);
      await cp(source, staged);
      if ((await hash(staged)) !== manifest.hash)
        throw new Error("Snapshot checksum does not match.");
      const db = openDatabase(staged);
      try {
        if (versionOf(db) !== manifest.schemaVersion)
          throw new Error("Snapshot schema version does not match.");
        integrity(db);
        if (!preserveSchema) migrate(db);
        if (versionOf(db) > 0)
          db.prepare("UPDATE meta SET epoch = ? WHERE id = 1").run(
            randomUUID(),
          );
        if (versionOf(db) >= 6)
          db.exec(
            "UPDATE change_sets SET data=json_set(data,'$.file.epoch',(SELECT epoch FROM meta)) WHERE state='open'",
          );
        integrity(db);
      } finally {
        db.close();
      }
    } else {
      if (preserveSchema)
        throw new Error("Binary rollback requires a verified SQLite snapshot.");
      const db = openDatabase(staged);
      try {
        importJson(db, await readFile(input, "utf8"));
        integrity(db);
      } finally {
        db.close();
      }
    }

    const live = join(storage.dataDir, databaseFile);
    const exists = await access(live).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    let previousPath: string | null = null;
    if (exists) {
      await backupDatabase(storage, "pre-restore");
      const original = openDatabase(live);
      try {
        original.exec(
          "PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;",
        );
      } finally {
        original.close();
      }
      previousPath = join(
        storage.dataDir,
        "before-restore-" + randomUUID() + ".sqlite",
      );
      await link(live, previousPath);
    }
    await rename(staged, live);
    return { path: live, previousPath };
  } finally {
    await rm(directory, { recursive: true, force: true });
    await release();
  }
}
