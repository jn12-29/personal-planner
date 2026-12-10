import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  DatabaseSync,
  type SQLInputValue,
  type SQLOutputValue,
} from "node:sqlite";
import type {
  ChildCount,
  Head,
  Item,
  Series,
  WorkspaceSettings,
} from "../shared/model.ts";

const migrations = [
  new URL("./migrations/001-initial.sql", import.meta.url),
  new URL("./migrations/002-records.sql", import.meta.url),
  new URL("./migrations/003-change-sets.sql", import.meta.url),
  new URL("./migrations/004-home-reminders.sql", import.meta.url),
  new URL("./migrations/005-agent-documents.sql", import.meta.url),
  new URL("./migrations/006-change-overlay.sql", import.meta.url),
];
export const schemaVersion = migrations.length;
export const timeout = 5_000;
const defaults: WorkspaceSettings = { timezone: null, theme: "system" };
export const activeSql =
  "deleted_at IS NULL AND lifecycle IN ('open','waiting')";
export type SqlRow = Record<string, SQLOutputValue>;

export function openDatabase(path: string, readOnly = false): DatabaseSync {
  return new DatabaseSync(path, {
    readOnly,
    timeout,
    enableForeignKeyConstraints: true,
  });
}

export function transaction<T>(
  db: DatabaseSync,
  run: () => T,
  rollback = false,
  readOnly = false,
): T {
  const nested = db.isTransaction;
  db.exec(
    nested
      ? "SAVEPOINT planner_transaction"
      : readOnly
        ? "BEGIN"
        : "BEGIN IMMEDIATE",
  );
  try {
    const result = run();
    if (nested) {
      if (rollback) db.exec("ROLLBACK TO planner_transaction");
      db.exec("RELEASE planner_transaction");
    } else db.exec(rollback ? "ROLLBACK" : "COMMIT");
    return result;
  } catch (error) {
    db.exec(
      nested
        ? "ROLLBACK TO planner_transaction; RELEASE planner_transaction"
        : "ROLLBACK",
    );
    throw error;
  }
}

export function readSnapshot<T>(db: DatabaseSync, read: () => T) {
  return transaction(db, read, false, true);
}

export const versionOf = (db: DatabaseSync) =>
  Number(db.prepare("PRAGMA user_version").get()!.user_version);

export function migrate(db: DatabaseSync): void {
  const version = versionOf(db);
  if (version === schemaVersion) return;
  if (version > schemaVersion)
    throw new Error("This database requires a newer Personal Planner version.");

  transaction(db, () => {
    for (let next = version + 1; next <= schemaVersion; next++) {
      db.exec(readFileSync(migrations[next - 1], "utf8"));
      db.exec("PRAGMA user_version = " + next);
    }
    if (version === 0) {
      db.prepare("INSERT INTO meta(id, epoch) VALUES (1, ?)").run(randomUUID());
      db.prepare("INSERT INTO workspace_settings(id, value) VALUES (1, ?)").run(
        JSON.stringify(defaults),
      );
    }
  });
}

export function head(db: DatabaseSync): Head {
  const row = db
    .prepare("SELECT epoch, revision FROM meta WHERE id = 1")
    .get()!;
  return { epoch: String(row.epoch), revision: Number(row.revision) };
}

export function settings(db: DatabaseSync): WorkspaceSettings {
  return JSON.parse(
    String(
      db.prepare("SELECT value FROM workspace_settings WHERE id = 1").get()!
        .value,
    ),
  );
}

export function putSettings(db: DatabaseSync, value: WorkspaceSettings): void {
  db.prepare("UPDATE workspace_settings SET value = ? WHERE id = 1").run(
    JSON.stringify(value),
  );
}

export function getItem(db: DatabaseSync, id: string): Item | null {
  return unpack<Item>(
    db.prepare("SELECT body FROM items WHERE id = ?").get(id),
  );
}

export function getSeries(db: DatabaseSync, id: string): Series | null {
  return unpack<Series>(
    db.prepare("SELECT body FROM recurrence_series WHERE id = ?").get(id),
  );
}

export function items(
  db: DatabaseSync,
  clause = "1",
  ...bindings: SQLInputValue[]
): Item[] {
  return db
    .prepare("SELECT body FROM items WHERE " + clause)
    .all(...bindings)
    .map((row) => unpack<Item>(row)!);
}

export function unpack<T>(row?: SqlRow): T | null {
  return row ? JSON.parse(String(row.body)) : null;
}

export function descendants(db: DatabaseSync, id: string): Item[] {
  return db
    .prepare(
      `
      WITH RECURSIVE branch(id) AS (
        SELECT id FROM items WHERE parent_id = ? AND deleted_at IS NULL
        UNION ALL
        SELECT items.id FROM items JOIN branch ON items.parent_id = branch.id
        WHERE deleted_at IS NULL
      )
      SELECT body FROM items JOIN branch USING(id)
    `,
    )
    .all(id)
    .map((row) => unpack<Item>(row)!);
}

export function childCounts(
  db: DatabaseSync,
  ids?: string[],
): Record<string, ChildCount> {
  const sql =
    "SELECT parent_id, count(*) AS total, sum(lifecycle IN ('done','cancelled')) AS ended" +
    " FROM items WHERE deleted_at IS NULL AND parent_id IS NOT NULL" +
    (ids ? " AND parent_id IN (SELECT value FROM json_each(?))" : "") +
    " GROUP BY parent_id";
  const rows = ids
    ? db.prepare(sql).all(JSON.stringify(ids))
    : db.prepare(sql).all();
  return Object.assign(
    Object.fromEntries((ids ?? []).map((id) => [id, { total: 0, ended: 0 }])),
    Object.fromEntries(
      rows.map((row) => [
        String(row.parent_id),
        { total: Number(row.total), ended: Number(row.ended) },
      ]),
    ),
  );
}

export function integrity(db: DatabaseSync): void {
  const rows = db.prepare("PRAGMA integrity_check").all();
  if (rows.length !== 1 || rows[0].integrity_check !== "ok") {
    throw new Error("SQLite integrity check failed.");
  }
  if (db.prepare("PRAGMA foreign_key_check").get())
    throw new Error("SQLite foreign key check failed.");
}
