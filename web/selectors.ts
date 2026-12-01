import {
  active,
  byAttention,
  bySibling,
  itemPath,
  type Attention,
  type DateField,
  type Item,
} from "../shared/model.ts";
import { daysApart } from "../shared/dates.ts";

export function childrenByParent(items: ReadonlyMap<string, Item>) {
  const groups = new Map<string | null, Item[]>();
  for (const item of items.values()) {
    if (item.deletedAt) continue;
    const group = groups.get(item.parentId) ?? [];
    group.push(item);
    groups.set(item.parentId, group);
  }
  for (const items of groups.values()) items.sort(bySibling);
  return groups;
}

export function branch(id: string, groups: ReadonlyMap<string | null, Item[]>) {
  const out: Item[] = [];
  const pending = [...(groups.get(id) ?? [])];
  while (pending.length) {
    const item = pending.pop()!;
    out.push(item);
    pending.push(...(groups.get(item.id) ?? []));
  }
  return out;
}

export function attentionRows(
  items: ReadonlyMap<string, Item>,
  group: Attention,
) {
  const rows = [...items.values()].filter(
    (item) =>
      !item.deletedAt && item.lifecycle === "open" && item.attention === group,
  );
  return group === "inbox"
    ? rows.sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      )
    : rows.sort(byAttention);
}

export const pathText = (item: Item, items: ReadonlyMap<string, Item>) =>
  itemPath(item, items)
    .map((parent) => parent.title)
    .join(" / ");

export function reminders(item: Item, today: string) {
  if (!active(item)) return [];
  const flags: number[] = [];
  if (item.dueDate && item.dueDate <= today)
    flags.push(item.dueDate < today ? 0 : 1);
  if (
    item.lifecycle === "waiting" &&
    item.followupDate &&
    item.followupDate <= today
  )
    flags.push(2);
  if (
    item.lifecycle === "open" &&
    item.plannedDate &&
    item.plannedDate <= today
  )
    flags.push(item.plannedDate < today ? 3 : 4);
  return flags;
}

export interface DateEvent {
  item: Item;
  date: string;
  fields: DateField[];
}
export function eventsFor(
  items: ReadonlyMap<string, Item>,
  includeWaitingPlan = false,
) {
  const dates = new Map<string, Map<string, DateEvent>>();
  for (const item of items.values()) {
    if (!active(item)) continue;
    const fields: DateField[] =
      item.lifecycle === "waiting"
        ? includeWaitingPlan
          ? ["dueDate", "plannedDate", "followupDate"]
          : ["dueDate", "followupDate"]
        : ["dueDate", "plannedDate"];
    for (const field of fields) {
      const date = item[field];
      if (!date) continue;
      const group = dates.get(date) ?? new Map();
      const event = group.get(item.id) ?? { item, date, fields: [] };
      event.fields.push(field);
      group.set(item.id, event);
      dates.set(date, group);
    }
  }
  return new Map([...dates].sort(([a], [b]) => a.localeCompare(b)));
}

export function dateLabel(field: DateField, date: string, today: string) {
  if (field === "dueDate") {
    if (date < today) return "已逾期 " + daysApart(date, today) + " 天";
    return date === today ? "今天截止" : "截止 " + date;
  }
  if (field === "followupDate")
    return date <= today ? "待跟进" : "跟进 " + date;
  return date < today
    ? "计划未处理 · " + date
    : date === today
      ? "今天计划"
      : "计划 " + date;
}
