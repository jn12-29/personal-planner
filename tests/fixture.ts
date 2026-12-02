import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { Mutation } from "../server/mutation.ts";
import { migrate, transaction } from "../server/db.ts";
import type { Item } from "../shared/model.ts";
import { writeRecord } from "../server/records.ts";

export function seed(
  db: DatabaseSync,
  activeRows = 5_000,
  endedRows = 1_000,
  recordRows = 0,
) {
  migrate(db);
  const time = new Date().toISOString();
  const roots = Array.from({ length: 6 }, randomUUID);
  const create = (
    index: number,
    id: string,
    parentId: string | null,
    terminal: boolean,
    attention: Item["attention"],
  ) => ({
    id,
    parentId,
    title: "验证事项 " + index + (index % 7 ? "" : " Searchable 文献"),
    notes: "Fixture for performance only. 测试记录，不是生产数据。",
    attention,
    lifecycle: terminal ? ("done" as const) : ("open" as const),
    siblingRank: index * 2048,
    attentionRank: index * 2048,
    plannedDate: null,
    dueDate: null,
    followupDate: null,
    seriesId: null,
    occurrenceKey: null,
    recurrence: null,
    createdAt: time,
    updatedAt: time,
    endedAt: terminal ? time : null,
    deletedAt: null,
    deleteBatchId: null,
    revision: 1,
  });
  transaction(db, () => {
    const mutation = new Mutation(db, 1, time);
    mutation.setPreferences({ timezone: "Asia/Shanghai", theme: "system" });
    roots.forEach((id, index) =>
      mutation.put(create(index, id, roots[index - 1] ?? null, false, "none")),
    );
    for (let i = roots.length; i < activeRows + endedRows; i++) {
      const terminal = i >= activeRows;
      mutation.put(
        create(
          i,
          randomUUID(),
          roots[i % roots.length],
          terminal,
          i < 106 ? "now" : i < 150 ? "next" : i < 200 ? "inbox" : "none",
        ),
      );
    }
    for (let i = 0; i < recordRows; i++) {
      const createdAt = new Date(+new Date(time) - i * 3_600_000).toISOString();
      writeRecord(db, {
        id: randomUUID(),
        body:
          `基准记录 ${i}\n\n` +
          (i % 10
            ? "日常记录"
            : "Long Markdown。列出变量 XY。\n".repeat(600) +
              "\n末尾核验 50% + Measurement"),
        triaged: i >= 150,
        remindOnHome: false,
        source: "user",
        occurredOn: null,
        reviewPeriod: null,
        refs: [],
        links: [{ itemId: roots[i % roots.length], role: "related" }],
        createdAt,
        updatedAt: createdAt,
        deletedAt: null,
        revision: 1,
      });
    }
    db.exec("UPDATE meta SET revision = 1");
  });
}
