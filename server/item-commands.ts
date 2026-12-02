import {
  active,
  editableFields,
  labels,
  type Attention,
  type Editable,
  type Item,
  type Recurrence,
} from "../shared/model.ts";
import {
  addDays,
  daysApart,
  nextOccurrence,
  localDay,
} from "../shared/dates.ts";
import type { SingleCommand } from "../shared/commands.ts";
import {
  sortedTreeItems,
  treeSortLabels,
  type TreeSortRule,
} from "../shared/tree-order.ts";
import { activeSql, getItem, getSeries, items, settings } from "./db.ts";
import { conflict, reject } from "./errors.ts";
import type { Mutation } from "./mutation.ts";

export function sortTree(
  m: Mutation,
  parentId: string | null,
  rule: TreeSortRule,
) {
  const candidates = parentId
    ? m.descendants(m.activeItem(parentId).id)
    : items(m.db, activeSql);
  for (const item of sortedTreeItems(candidates, parentId, rule))
    m.put(item, false);
  return m.itemChanges.size
    ? "已按" + treeSortLabels[rule] + "排序"
    : "事项顺序已符合所选规则";
}

export function createItem(
  m: Mutation,
  value: Pick<Item, "id" | "title" | "notes" | "parentId" | "attention">,
  dates?: Partial<Editable>,
) {
  if (getItem(m.db, value.id)) conflict("ID_EXISTS", "此事项已存在。");
  const parent = m.parent(value.parentId);
  if (parent?.recurrence)
    reject("PARENT_REPEATS", "请先停止上级事项的重复，然后添加子事项。");
  const item = m.put({
    plannedDate: dates?.plannedDate ?? null,
    dueDate: dates?.dueDate ?? null,
    followupDate: dates?.followupDate ?? null,
    recurrence: null,
    seriesId: null,
    occurrenceKey: null,
    lifecycle: "open",
    endedAt: null,
    deletedAt: null,
    deleteBatchId: null,
    createdAt: m.time,
    updatedAt: m.time,
    revision: m.revision,
    siblingRank: m.rank("siblingRank", value.parentId),
    attentionRank: m.rank("attentionRank", value.attention),
    id: value.id,
    title: value.title,
    notes: value.notes,
    parentId: value.parentId,
    attention: value.attention,
  });
  m.markProgress(item);
  return item;
}

function repeat(m: Mutation, item: Item, rule: Recurrence | null) {
  const previous = item.seriesId ? getSeries(m.db, item.seriesId) : null;
  if (!rule) {
    if (previous) m.putSeries(previous.id, { ...previous, stoppedAt: m.time });
    if (item.recurrence)
      m.put({ ...item, recurrence: null, seriesId: null, occurrenceKey: null });
    return "已停止重复";
  }

  if (!item.plannedDate) reject("REPEAT_DATE", "请先设置计划日。");
  if (m.children(item.id).length)
    reject("REPEAT_LEAF", "有子事项的事项不能重复。");
  if (rule.endDate && rule.endDate < item.plannedDate)
    reject("REPEAT_END", "结束日须在本次计划日或之后。");
  const seriesId = previous?.id ?? m.newId();
  m.putSeries(seriesId, {
    id: seriesId,
    rule,
    anchor: previous?.anchor ?? item.plannedDate,
    stoppedAt: null,
  });
  m.put({
    ...item,
    recurrence: rule,
    seriesId,
    occurrenceKey: item.occurrenceKey ?? item.plannedDate,
  });
  return "已设置重复";
}

function update(
  m: Mutation,
  item: Item,
  fields: Partial<Editable>,
  base: Partial<Editable>,
) {
  const changed = editableFields.filter((key) => key in fields);
  const conflicts: Partial<Editable> = {};
  for (const key of changed) {
    if (
      !(key in base) ||
      (item[key] !== base[key] && item[key] !== fields[key])
    ) {
      Object.assign(conflicts, { [key]: item[key] });
    }
  }
  if (Object.keys(conflicts).length) {
    conflict("FIELD_CONFLICT", labels.messages.conflict, {
      conflicts: { id: item.id, fields: conflicts, revision: item.revision },
    });
  }
  if (!changed.some((key) => fields[key] !== item[key])) return "已保存";
  if (
    "followupDate" in fields &&
    fields.followupDate &&
    item.lifecycle !== "waiting"
  ) {
    reject("FOLLOWUP_WAITING", "跟进日仅用于等待中的事项。");
  }
  if (item.recurrence && "plannedDate" in fields && !fields.plannedDate) {
    reject("REPEAT_DATE", "请先停止重复，再清除计划日。");
  }
  if (
    item.seriesId &&
    item.recurrence &&
    fields.plannedDate &&
    fields.plannedDate !== item.plannedDate
  ) {
    const series = getSeries(m.db, item.seriesId)!;
    if (series.rule.endDate && fields.plannedDate > series.rule.endDate)
      reject("REPEAT_END", "计划日不能晚于重复结束日。");
    m.putSeries(series.id, { ...series, anchor: fields.plannedDate });
  }
  m.put({ ...item, ...fields });
  m.markProgress(item);
  return "已保存";
}

function advance(
  m: Mutation,
  item: Item,
  policy: "skip" | "stop",
): string | null {
  if (!item.seriesId || !item.recurrence || !item.plannedDate) return null;
  const series = getSeries(m.db, item.seriesId);
  if (!series || series.stoppedAt) return null;
  if (policy === "stop") {
    m.putSeries(series.id, { ...series, stoppedAt: m.time });
    return null;
  }
  const today = localDay(new Date(m.time), settings(m.db).timezone ?? "UTC");
  const date = nextOccurrence(
    series.anchor,
    item.plannedDate,
    today,
    series.rule,
  );
  if (!date) {
    m.putSeries(series.id, { ...series, stoppedAt: m.time });
    return null;
  }
  const previous = items(
    m.db,
    "series_id = ? AND occurrence_key = ?",
    series.id,
    date,
  )[0];
  if (previous)
    conflict("REPEAT_EXISTS", "下次重复事项已存在，请检查系列记录。");
  const needParent =
    item.parentId &&
    (!getItem(m.db, item.parentId) || !active(m.item(item.parentId)));
  const parentId = needParent ? null : item.parentId;
  m.put({
    ...item,
    id: m.newId(),
    parentId,
    lifecycle: "open",
    attention: "none",
    occurrenceKey: date,
    recurrence: series.rule,
    plannedDate: date,
    dueDate: item.dueDate
      ? addDays(date, daysApart(item.plannedDate, item.dueDate))
      : null,
    followupDate: null,
    endedAt: null,
    deletedAt: null,
    deleteBatchId: null,
    siblingRank: m.rank("siblingRank", parentId),
    attentionRank: m.rank("attentionRank", "none"),
    createdAt: m.time,
  });
  return date;
}

function ending(
  m: Mutation,
  item: Item,
  command: Extract<SingleCommand, { kind: "complete" | "cancel" | "trash" }>,
) {
  const deleting = command.kind === "trash";
  const completing = command.kind === "complete";
  if (item.deletedAt || (!deleting && !active(item)))
    reject("INACTIVE", "此事项已结束或移入回收站。");

  const descendants = m.descendants(item.id);
  const live = descendants.filter(active);
  if (completing && live.length) {
    reject("ACTIVE_DESCENDANTS", "还有 " + live.length + " 个未完成事项。", {
      count: live.length,
    });
  }
  const targets = [item, ...(deleting ? descendants : completing ? [] : live)];
  if (!completing && targets.length > 1 && !command.branch) {
    reject("CONFIRM_BRANCH", "此操作将影响 " + targets.length + " 个事项。", {
      count: targets.length,
    });
  }
  const recurring = targets.filter(
    (target) => active(target) && target.recurrence,
  );
  if (!completing && recurring.length && !command.repeatPolicy) {
    reject("REPEAT_CHOICE", "请选择跳过本次或停止重复。", {
      count: recurring.length,
    });
  }
  const batchId = deleting ? m.newId() : null;
  for (const target of targets) {
    m.put(
      deleting
        ? { ...target, deletedAt: m.time, deleteBatchId: batchId }
        : {
            ...target,
            lifecycle: completing ? "done" : "cancelled",
            endedAt: m.time,
          },
    );
  }
  const next = recurring
    .map((target) => advance(m, target, command.repeatPolicy ?? "skip"))
    .find(Boolean);
  m.markProgress(item);
  if (deleting) return "已移入回收站（" + targets.length + " 项）";
  return (completing ? "已完成" : "已取消") + (next ? "；下次 " + next : "");
}

function restore(
  m: Mutation,
  item: Item,
  policy?: "ancestors" | "root",
  independent?: boolean,
) {
  const batch = item.deleteBatchId
    ? items(m.db, "delete_batch_id = ?", item.deleteBatchId)
    : [{ ...item, lifecycle: "open" as const, endedAt: null }];
  const ids = new Set(batch.map((record) => record.id));
  const ancestors = new Map<string, Item>();
  const rootIds = new Set<string>();
  for (const record of batch) {
    if (record.lostParent) rootIds.add(record.id);
    if (!record.parentId || ids.has(record.parentId)) continue;
    const trail = m.ancestors(record);
    if (
      trail.some(
        (ancestor) =>
          ancestor.deletedAt ||
          ancestor.recurrence ||
          (active({ ...record, deletedAt: null }) && !active(ancestor)),
      )
    ) {
      if (item.deletedAt || policy === "root") {
        rootIds.add(record.id);
      } else if (
        policy === "ancestors" &&
        trail.every((ancestor) => !ancestor.deletedAt && !ancestor.recurrence)
      ) {
        for (const ancestor of trail) {
          if (!active(ancestor)) ancestors.set(ancestor.id, ancestor);
        }
      } else {
        reject(
          "RESTORE_ANCESTOR",
          "上级事项已结束。选择恢复必要的上级，或移到未安排的根层。",
        );
      }
    }
  }
  for (const ancestor of [...ancestors.values()].reverse()) {
    m.put({ ...ancestor, lifecycle: "open", endedAt: null });
  }

  for (const record of batch) {
    let restored = { ...record, deletedAt: null, deleteBatchId: null };
    if (rootIds.has(record.id)) {
      restored = {
        ...restored,
        parentId: null,
        lostParent: false,
        siblingRank: m.rank("siblingRank", null),
        attention: "none",
        attentionRank: m.rank("attentionRank", "none"),
      };
    }
    if (active(restored) && record.seriesId) {
      const next = items(
        m.db,
        "series_id = ? AND id != ? AND " + activeSql,
        record.seriesId,
        record.id,
      )[0];
      const series = getSeries(m.db, record.seriesId);
      if (next || series?.stoppedAt) {
        if (next && !independent)
          reject(
            "RESTORE_REPEAT",
            "下一次重复已存在。可将这项恢复为独立事项。",
          );
        restored = {
          ...restored,
          seriesId: null,
          occurrenceKey: null,
          recurrence: null,
        };
      }
    }
    m.put(restored);
  }
  return rootIds.size ? "原上级不可用，已恢复到全部事项" : "已恢复到原位置";
}

function copy(
  m: Mutation,
  command: Extract<SingleCommand, { kind: "copy" }>,
  item: Item,
) {
  function duplicate(
    source: Item,
    id: string,
    parentId: string | null,
    attention: Attention,
  ) {
    const created = createItem(
      m,
      { id, parentId, attention, title: source.title, notes: source.notes },
      {
        plannedDate: source.plannedDate,
        dueDate: source.dueDate,
      },
    );
    if (command.subtree) {
      for (const child of m.children(source.id))
        duplicate(child, m.newId(), created.id, "none");
    }
  }
  duplicate(
    item,
    command.newId,
    item.parentId && active(m.item(item.parentId)) ? item.parentId : null,
    "inbox",
  );
  return "已复制到" + labels.inbox;
}

function permanent(m: Mutation, id: string | null) {
  const item = id ? m.item(id) : null;
  if (item && !item.deletedAt)
    reject("NOT_IN_TRASH", "只能永久删除回收站中的事项。");
  const batch = item
    ? items(m.db, "delete_batch_id = ?", item.deleteBatchId)
    : items(m.db, "deleted_at IS NOT NULL");
  const ids = new Set(batch.map((record) => record.id));
  for (const record of batch) {
    for (const child of m.children(record.id, true)) {
      if (!ids.has(child.id))
        m.put({ ...child, parentId: null, lostParent: true }, false);
    }
    m.remove(record.id);
  }
  const gone = JSON.stringify([...ids]);
  m.db
    .prepare(
      `
    UPDATE operations SET result = NULL, changes = NULL, undoable = 0
    WHERE EXISTS(
      SELECT 1 FROM json_each(operations.changes, '$.items')
      WHERE json_extract(value, '$[0]') IN (SELECT value FROM json_each(?))
    )
  `,
    )
    .run(gone);
  return "已永久删除 " + batch.length + " 项";
}

export function applyItem(m: Mutation, command: SingleCommand): string {
  if (command.kind === "create") {
    const attention =
      command.attention ?? (command.parentId ? "none" : "inbox");
    createItem(m, { ...command, attention }, command);
    return command.parentId
      ? "已添加子事项"
      : attention === "inbox"
        ? "已记下，待整理"
        : "已添加到" + labels.attention[attention];
  }
  if (command.kind === "permanent") return permanent(m, command.id);
  const item = m.item(command.id);
  if (
    command.kind === "complete" ||
    command.kind === "cancel" ||
    command.kind === "trash"
  ) {
    return ending(m, item, command);
  }
  if (command.kind === "restore") {
    if (active(item)) reject("ALREADY_ACTIVE", "事项已恢复。");
    return restore(m, item, command.restorePolicy, command.independent);
  }
  if (command.kind === "copy") return copy(m, command, item);
  if (!active(item)) reject("INACTIVE", "此事项已结束或移入回收站。");
  switch (command.kind) {
    case "update":
      return update(m, item, command.fields, command.base);
    case "move": {
      const assigned =
        command.order !== "tree" &&
        command.parentId &&
        item.attention === "inbox"
          ? "none"
          : item.attention;
      m.setMember(
        item,
        command.parentId === undefined ? item.parentId : command.parentId,
        command.attention ?? assigned,
        command.order,
        command.beforeId,
      );
      return command.attention
        ? "已移到" + labels.attention[command.attention]
        : "已调整位置";
    }
    case "wait":
    case "resume":
      m.put({
        ...item,
        lifecycle: command.kind === "wait" ? "waiting" : "open",
      });
      return command.kind === "wait" ? "已设为等待，可随时恢复" : "已解除等待";
    case "repeat":
      return repeat(m, item, command.rule);
    default:
      return reject("COMMAND", "无法处理此操作。");
  }
}
