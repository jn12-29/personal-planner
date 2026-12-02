import { active, bySibling, type Item } from "./model.ts";

export const rankStep = 2048;
export type RankAxis = "siblingRank" | "attentionRank";

export function insertionRank(
  items: readonly Item[],
  axis: RankAxis,
  index: number,
  rebalance: (item: Item) => void,
) {
  const previous = items[index - 1]?.[axis] ?? 0;
  const following = items[index]?.[axis] ?? previous + rankStep;
  if (following - previous > 1) return Math.floor((previous + following) / 2);
  items.forEach((item, position) => {
    const rank = (position + 1) * rankStep;
    if (item[axis] !== rank) rebalance({ ...item, [axis]: rank });
  });
  return index * rankStep + rankStep / 2;
}
export const treeSortRules = ["title", "createdAt", "plannedDate"] as const;
export type TreeSortRule = (typeof treeSortRules)[number];

export const treeSortLabels: Record<TreeSortRule, string> = {
  title: "名称",
  createdAt: "录入日期",
  plannedDate: "计划时间",
};

const byTitle = new Intl.Collator("zh-CN", { numeric: true }).compare;
const comparisons: Record<TreeSortRule, (a: Item, b: Item) => number> = {
  title: (a, b) => byTitle(a.title, b.title),
  createdAt: (a, b) => b.createdAt.localeCompare(a.createdAt),
  plannedDate: (a, b) =>
    Number(!a.plannedDate) - Number(!b.plannedDate) ||
    (a.plannedDate ?? "").localeCompare(b.plannedDate ?? ""),
};

export function* sortedTreeItems(
  items: Iterable<Item>,
  parentId: string | null,
  rule: TreeSortRule,
) {
  const groups = new Map<string | null, Item[]>();
  for (const item of items) {
    if (!active(item)) continue;
    const group = groups.get(item.parentId) ?? [];
    group.push(item);
    groups.set(item.parentId, group);
  }
  const pending = [parentId];
  while (pending.length) {
    const group = groups.get(pending.pop()!);
    if (!group) continue;
    for (const item of group) pending.push(item.id);
    if (group.length < 2) continue;
    group.sort(bySibling);
    const ordered = [...group].sort(comparisons[rule]);
    if (ordered.every((item, index) => item.id === group[index].id)) continue;
    for (const [index, item] of ordered.entries()) {
      const siblingRank = (index + 1) * rankStep;
      if (item.siblingRank !== siblingRank) yield { ...item, siblingRank };
    }
  }
}
