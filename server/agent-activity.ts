import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { AgentActivity, CommandResult } from "../shared/model.ts";
import { semantic, undoLifetime } from "./commands.ts";
import type { MutationLog } from "./mutation.ts";
import { pageSize } from "./queries.ts";

export function agentActivity(db: DatabaseSync, offset: number) {
  const since = new Date(Date.now() - undoLifetime).toISOString();
  const filter =
    "kind = 'agentBatch' AND created_at > ? AND changes IS NOT NULL AND result IS NOT NULL";
  const total = Number(
    db
      .prepare("SELECT count(*) AS total FROM operations WHERE " + filter)
      .get(since)!.total,
  );
  const rows: AgentActivity[] = db
    .prepare(
      "SELECT id, created_at, changes, result, undoable FROM operations WHERE " +
        filter +
        " ORDER BY revision DESC LIMIT ? OFFSET ?",
    )
    .all(since, pageSize, offset)
    .map((row) => {
      const { agent } = JSON.parse(String(row.result)) as CommandResult;
      const log = JSON.parse(String(row.changes)) as MutationLog;
      return {
        id: String(row.id),
        at: String(row.created_at),
        ...agent!,
        undoable: !!row.undoable,
        items: log.items
          .filter(
            ([, { before, after }]) =>
              !isDeepStrictEqual(semantic(before), semantic(after)),
          )
          .map(([id, { before, after }]) => ({
            id,
            title: (after ?? before)!.title,
          })),
      };
    });
  return { rows, total };
}
