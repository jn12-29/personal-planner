import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  active,
  attentions,
  byAttention,
  bySibling,
  labels,
  lifecycles,
  periods,
  productName,
  type Item,
  type Series,
  type WorkspaceSettings,
} from "../shared/model.ts";
import { validDate, validTimezone } from "../shared/dates.ts";
import {
  integrity,
  items,
  migrate,
  schemaVersion,
  settings,
  transaction,
} from "./db.ts";
import { Mutation } from "./mutation.ts";

export const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

export function exportJson(db: DatabaseSync) {
  const data = {
    settings: settings(db),
    items: items(db, "1 ORDER BY id"),
    series: db
      .prepare("SELECT body FROM recurrence_series ORDER BY id")
      .all()
      .map((row) => JSON.parse(String(row.body))),
  };
  return (
    JSON.stringify(
      {
        format: "xu.personal-planner",
        version: 1,
        schemaVersion,
        exportedAt: new Date().toISOString(),
        checksum: digest(JSON.stringify(data)),
        data,
      },
      null,
      2,
    ) + "\n"
  );
}

export function exportMarkdown(db: DatabaseSync) {
  const visible = items(db, "deleted_at IS NULL ORDER BY sibling_rank, id");
  const groups = new Map<string | null, Item[]>();
  for (const item of visible) {
    const list = groups.get(item.parentId) ?? [];
    list.push(item);
    groups.set(item.parentId, list);
  }
  const escape = (text: string) => text.replace(/[\\`*_{}[\]<>|#]/g, "\\$&");
  const line = (item: Item) => escape(item.title.replace(/[\r\n]+/g, " "));
  const branch = (item: Item, depth: number): string => {
    const prefix = "  ".repeat(depth);
    return (
      prefix +
      "- " +
      line(item) +
      " · " +
      labels.lifecycle[item.lifecycle] +
      (item.plannedDate ? " · 计划 " + item.plannedDate : "") +
      (item.dueDate ? " · 截止 " + item.dueDate : "") +
      "\n" +
      (item.notes
        ? item.notes
            .split("\n")
            .map((note) => prefix + "  " + escape(note))
            .join("\n") + "\n"
        : "") +
      (groups.get(item.id) ?? [])
        .sort(bySibling)
        .map((child) => branch(child, depth + 1))
        .join("")
    );
  };
  const plan = ["now", "next", "later", "inbox"]
    .map(
      (group) =>
        "### " +
        labels.attention[group as keyof typeof labels.attention] +
        "\n\n" +
        visible
          .filter((item) => active(item) && item.attention === group)
          .sort(byAttention)
          .map((item) => "- " + line(item) + "\n")
          .join(""),
    )
    .join("\n");
  const history = visible
    .filter((item) => !active(item))
    .sort((a, b) => b.endedAt!.localeCompare(a.endedAt!))
    .map(
      (item) =>
        "- " +
        line(item) +
        " · " +
        labels.lifecycle[item.lifecycle] +
        " · " +
        item.endedAt +
        "\n",
    )
    .join("");
  return (
    `# ${productName}\n\n## 事项树\n\n` +
    (groups.get(null) ?? []).map((item) => branch(item, 0)).join("") +
    "\n## 规划\n\n" +
    plan +
    "\n## 历史\n\n" +
    history
  );
}

const id = z.uuid();
const date = z.string().refine(validDate).nullable();
const timestamp = z.iso.datetime();
const rule = z.strictObject({
  period: z.enum(periods),
  interval: z.number().int().min(1).max(999),
  endDate: date,
});
const itemSchema = z.strictObject({
  id,
  parentId: id.nullable(),
  title: z
    .string()
    .refine(
      (text) =>
        text.trim() === text &&
        Array.from(text).length >= 1 &&
        Array.from(text).length <= 500,
    ),
  lostParent: z.boolean().optional(),
  notes: z.string().max(100_000),
  attention: z.enum(attentions),
  lifecycle: z.enum(lifecycles),
  siblingRank: z.number().int(),
  attentionRank: z.number().int(),
  plannedDate: date,
  dueDate: date,
  followupDate: date,
  recurrence: rule.nullable(),
  seriesId: id.nullable(),
  occurrenceKey: date,
  revision: z.number().int().min(0),
  updatedAt: timestamp,
  createdAt: timestamp,
  endedAt: timestamp.nullable(),
  deletedAt: timestamp.nullable(),
  deleteBatchId: id.nullable(),
});
const seriesSchema = z.strictObject({
  id,
  rule,
  anchor: z.string().refine(validDate),
  stoppedAt: timestamp.nullable(),
});
const headerSchema = z.strictObject({
  format: z.literal("xu.personal-planner"),
  version: z.literal(1),
  schemaVersion: z.literal(schemaVersion),
  exportedAt: timestamp,
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
  data: z.unknown(),
});
const dataSchema = z.strictObject({
  settings: z.strictObject({
    timezone: z.string().refine(validTimezone).nullable(),
    theme: z.enum(["system", "light", "dark"]),
  }),
  items: z.array(itemSchema),
  series: z.array(seriesSchema),
});

export function importJson(db: DatabaseSync, input: string) {
  const envelope = headerSchema.parse(JSON.parse(input));
  if (digest(JSON.stringify(envelope.data)) !== envelope.checksum)
    throw new Error("Export checksum does not match.");
  const content: {
    settings: WorkspaceSettings;
    items: Item[];
    series: Series[];
  } = dataSchema.parse(envelope.data);
  if (
    new Set(content.items.map((item) => item.id)).size !==
      content.items.length ||
    new Set(content.series.map((rule) => rule.id)).size !==
      content.series.length
  ) {
    throw new Error("Export contains duplicate IDs.");
  }
  migrate(db);
  transaction(db, () => {
    const mutation = new Mutation(db, 0, new Date().toISOString());
    mutation.setPreferences(content.settings);
    for (const series of content.series) mutation.putSeries(series.id, series);
    for (const item of content.items) mutation.put(item, false);
    mutation.assertInvariants();
    integrity(db);
  });
}
