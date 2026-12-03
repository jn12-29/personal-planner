import { useMemo, useState } from "react";
import type { ChangePreview } from "../../shared/change-sets.ts";
import { todayIn } from "../../shared/dates.ts";
import {
  active,
  itemPath,
  labels,
  type DateField,
  type Item,
} from "../../shared/model.ts";
import { useWorkspace, workspace } from "../workspace.ts";
import { Segmented } from "./primitives.tsx";
import { Timeline } from "./timeline.tsx";

const fields: DateField[] = ["plannedDate", "dueDate", "followupDate"];

function signature(item: Item | undefined, items: ReadonlyMap<string, Item>) {
  if (!item || !active(item)) return null;
  return {
    path: itemPath(item, items)
      .map(({ id }) => id)
      .join("/"),
    lifecycle: item.lifecycle,
    attention:
      !item.plannedDate && ["now", "next"].includes(item.attention)
        ? item.attention
        : "",
    dates: fields.map((field) =>
      field === "followupDate" && item.lifecycle !== "waiting"
        ? null
        : item[field],
    ),
  };
}

export function ChangeTimeline({
  preview,
  checking,
}: {
  preview?: ChangePreview;
  checking: boolean;
}) {
  const state = useWorkspace();
  const [open, setOpen] = useState(false);
  const [pane, setPane] = useState<"before" | "after">("after");
  const [scope, setScope] = useState<"affected" | "all">("affected");
  const [limit, setLimit] = useState(12);
  const comparison = useMemo(() => {
    if (
      !preview ||
      preview.baseRevision !== state.revision ||
      (!preview.patch.items.length && !preview.patch.removed.length)
    )
      return undefined;
    const before = new Map(workspace.confirmedItems());
    const after = new Map(before);
    for (const item of preview.patch.items) after.set(item.id, item);
    for (const id of preview.patch.removed) after.delete(id);
    const moving = preview.patch.items.some(
      (item) => item.parentId !== before.get(item.id)?.parentId,
    );
    const candidates = moving
      ? new Set([...before.keys(), ...after.keys()])
      : new Set([
          ...preview.patch.items.map(({ id }) => id),
          ...preview.patch.removed,
        ]);
    const rows = [...candidates].flatMap((id) => {
      const a = before.get(id),
        b = after.get(id);
      const was = signature(a, before),
        will = signature(b, after);
      if (JSON.stringify(was) === JSON.stringify(will)) return [];
      const kind = !was
        ? "新增"
        : !will
          ? "移除"
          : was.path !== will.path
            ? "归属变化"
            : was.dates.some((date, index) => date !== will.dates[index])
              ? "改期"
              : "安排变化";
      return [
        {
          id,
          title: (b ?? a)!.title,
          kind,
          a: was ? a : undefined,
          b: will ? b : undefined,
        },
      ];
    });
    return rows.length
      ? { before, after, rows, ids: new Set(rows.map(({ id }) => id)) }
      : undefined;
  }, [preview, state.revision]);
  if (!comparison && !checking && !open) return null;

  function description(
    item: Item | undefined,
    items: ReadonlyMap<string, Item>,
  ) {
    if (!item) return "无";
    const path =
      itemPath(item, items)
        .map(({ title }) => title)
        .join(" / ") || "根层";
    const dates = fields.flatMap((field) =>
      item[field] && (field !== "followupDate" || item.lifecycle === "waiting")
        ? [labels.date[field] + " " + item[field]]
        : [],
    );
    return (
      path +
      " · " +
      (dates.join(" · ") || "待安排") +
      (item.lifecycle === "waiting" ? " · 等待" : "")
    );
  }
  const today = todayIn(state.settings.timezone ?? "UTC");
  return (
    <details
      className="change-effect change-timeline"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        时间线预览{comparison ? ` · ${comparison.rows.length} 项` : ""}
      </summary>
      {open &&
        (comparison ? (
          <>
            <ol className="change-timeline-summary">
              {comparison.rows
                .slice(0, limit)
                .map(({ id, title, kind, a, b }) => (
                  <li key={id}>
                    <strong>{title}</strong> <small>{kind}</small>
                    <span>当前 {description(a, comparison.before)}</span>
                    <span>拟应用 {description(b, comparison.after)}</span>
                  </li>
                ))}
            </ol>
            {comparison.rows.length > limit && (
              <button
                type="button"
                className="button quiet"
                onClick={() => setLimit(limit + 12)}
              >
                显示更多变化
              </button>
            )}
            <div className="change-timeline-controls">
              <Segmented
                name="时间线对比"
                active={pane}
                change={setPane}
                options={[
                  ["before", "当前安排"],
                  ["after", "拟应用安排"],
                ]}
              />
              <Segmented
                name="时间线范围"
                active={scope}
                change={setScope}
                options={[
                  ["affected", "仅看变化"],
                  ["all", "全部安排"],
                ]}
              />
            </div>
            <Timeline
              key={pane + ":" + scope}
              items={comparison[pane]}
              visibleIds={scope === "affected" ? comparison.ids : undefined}
              today={today}
              start={today}
              span={8}
              vertical
            />
          </>
        ) : (
          <p role="status">
            {checking ? "正在校验最新安排…" : "当前没有可预览的时间线变更。"}
          </p>
        ))}
    </details>
  );
}
