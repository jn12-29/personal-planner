import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from "react";
import {
  ArrowDown,
  ArrowUp,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  Flag,
  GripVertical,
  MoreHorizontal,
  PanelRight,
  Undo2,
} from "lucide-react";
import type { Payload } from "../../shared/commands.ts";
import {
  active,
  attentions,
  labels,
  type Attention,
  type ChildCount,
  type DateField,
  type Item,
} from "../../shared/model.ts";
import { dateLabel } from "../selectors.ts";
import { TextField } from "./field.tsx";

export type Order = "tree" | "attention";
export interface RowActions {
  open: (item: Item) => void;
  focus: (id: string) => void;
  execute: (payload: Payload) => void;
  finish: (
    item: Item,
    kind: "complete" | "cancel" | "trash" | "restore",
  ) => void;
  parent: (items: Item[]) => void;
  editDate: (item: Item, field?: DateField) => void;
  copy: (item: Item) => void;
  permanent: (item: Item) => void;
  select: (item: Item, modifiers?: { shiftKey: boolean }) => void;
  order: (item: Item, axis: Order, offset: -1 | 1) => void;
  indent: (item: Item, out: boolean) => void;
  drop: (
    id: string,
    target: Item,
    axis: Order,
    position: "before" | "into" | "after",
  ) => void;
}

const dateIcons = {
  plannedDate: CalendarDays,
  dueDate: Flag,
  followupDate: Clock3,
};
export const taskDragType = "application/x-personal-planner-item";
export const dateDragType = "application/x-personal-planner-date";
export function visibleRows(scope: ParentNode = document) {
  return Array.from(scope.querySelectorAll<HTMLElement>("[data-row]")).filter(
    (row) => row.getClientRects().length > 0,
  );
}
export function DateBadge({
  item,
  field,
  today,
  drag,
  actions,
}: {
  item: Item;
  field: DateField;
  today: string;
  drag?: boolean;
  actions: RowActions;
}) {
  if (!item[field]) return null;
  const Icon = dateIcons[field];
  return (
    <button
      type="button"
      className={"date-badge " + (field === "dueDate" ? "due" : "")}
      draggable={drag}
      onDragStart={
        drag
          ? (event) => {
              event.dataTransfer.setData(
                dateDragType,
                JSON.stringify({ id: item.id, field }),
              );
              event.dataTransfer.effectAllowed = "move";
            }
          : undefined
      }
      onClick={() => actions.editDate(item, field)}
      title={labels.date[field]}
    >
      <Icon />
      {dateLabel(field, item[field], today)}
    </button>
  );
}

export function Row({
  item,
  actions,
  context = "list",
  today,
  path,
  children,
  progress,
  expand,
  expanded,
  depth = 0,
  current,
  selecting,
  selected,
  syncing,
  eventFields,
  batchSize,
}: {
  item: Item;
  actions: RowActions;
  today: string;
  path?: string;
  children?: Item[];
  progress?: ChildCount;
  context?: "list" | "tree" | "history" | "schedule";
  expand?: () => void;
  expanded?: boolean;
  depth?: number;
  current?: boolean;
  selecting?: boolean;
  selected?: boolean;
  syncing?: boolean;
  eventFields?: DateField[];
  batchSize?: number;
}) {
  const row = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  const title = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [drop, setDrop] = useState<"before" | "into" | "after" | null>(null);
  const hover = useRef<number | undefined>(undefined);
  const ended = !active(item);
  const count = Math.max(children?.length ?? 0, progress?.total ?? 0);
  const finished = Math.max(
    children?.filter((child) => !active(child)).length ?? 0,
    progress?.ended ?? 0,
  );
  const hasChildren = count > 0;
  const axis: Order = context === "tree" ? "tree" : "attention";
  const onActivate = () =>
    selecting
      ? actions.select(item)
      : ended
        ? actions.finish(item, "restore")
        : actions.finish(item, "complete");
  const clearDrag = () => {
    clearTimeout(hover.current);
    hover.current = undefined;
    setDrop(null);
  };
  useEffect(() => () => clearTimeout(hover.current), []);
  useEffect(() => {
    if (!menuOpen) return;
    const outside = (event: PointerEvent) => {
      if (menu.current && !menu.current.contains(event.target as Node))
        menu.current.open = false;
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [menuOpen]);

  function menuItem(text: string, run: () => void, danger = false) {
    return (
      <button
        type="button"
        className={danger ? "destructive" : ""}
        key={text}
        onClick={() => {
          if (menu.current) menu.current.open = false;
          run();
        }}
      >
        {text}
      </button>
    );
  }
  function position(event: DragEvent): "before" | "into" | "after" {
    const box = row.current!.getBoundingClientRect();
    const y = (event.clientY - box.top) / box.height;
    return axis === "tree" && y > 0.28 && y < 0.72
      ? "into"
      : y < 0.5
        ? "before"
        : "after";
  }

  const dates =
    eventFields ??
    (ended
      ? []
      : (["plannedDate", "dueDate", "followupDate"] as const).filter(
          (field) => field !== "followupDate" || item.lifecycle === "waiting",
        ));
  const moveAllowed = !ended && (context === "tree" || context === "list");

  return (
    <div
      ref={row}
      data-row={item.id}
      data-drop={drop ?? undefined}
      tabIndex={0}
      className={[
        "row",
        current && "row-current",
        selected && "row-selected",
        "depth-" + Math.min(depth, 4),
      ]
        .filter(Boolean)
        .join(" ")}
      onKeyDown={(event) => {
        if (
          event.target !== event.currentTarget ||
          event.nativeEvent.isComposing
        )
          return;
        if (event.key === "Enter") {
          event.preventDefault();
          if (ended) actions.open(item);
          else setEditing(true);
        } else if (event.key === " ") {
          event.preventDefault();
          onActivate();
        } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
          event.preventDefault();
          const visible = visibleRows();
          visible[
            visible.indexOf(event.currentTarget) +
              (event.key === "ArrowUp" ? -1 : 1)
          ]?.focus();
        }
      }}
      onDragOver={
        moveAllowed
          ? (event) => {
              if (!event.dataTransfer.types.includes(taskDragType)) return;
              event.preventDefault();
              const next = position(event);
              setDrop(next);
              if (
                next === "into" &&
                hasChildren &&
                !expanded &&
                expand &&
                !hover.current
              ) {
                hover.current = window.setTimeout(expand, 450);
              } else if (next !== "into") {
                clearTimeout(hover.current);
                hover.current = undefined;
              }
            }
          : undefined
      }
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          clearDrag();
      }}
      onDrop={
        moveAllowed
          ? (event) => {
              if (!event.dataTransfer.types.includes(taskDragType)) return;
              event.preventDefault();
              event.stopPropagation();
              const id = event.dataTransfer.getData(taskDragType);
              const target = position(event);
              clearDrag();
              if (id !== item.id) actions.drop(id, item, axis, target);
            }
          : undefined
      }
    >
      {context === "tree" &&
        (expand ? (
          <button
            className="icon-button tree-toggle"
            type="button"
            aria-expanded={expanded}
            aria-label={(expanded ? "折叠 " : "展开 ") + item.title}
            onClick={expand}
          >
            {expanded ? <ChevronDown /> : <ChevronRight />}
          </button>
        ) : (
          <span className="tree-toggle placeholder" />
        ))}
      <button
        className={
          "icon-button item-check " +
          (item.lifecycle === "waiting" ? "checked-waiting" : "")
        }
        type="button"
        aria-label={
          (selecting ? "选择 " : ended ? "恢复 " : "完成 ") + item.title
        }
        aria-pressed={selecting ? !!selected : undefined}
        onClick={(event) =>
          selecting ? actions.select(item, event) : onActivate()
        }
      >
        {ended && !selecting ? (
          <Undo2 />
        ) : (
          <span className={selecting ? "check-ring square" : "check-ring"}>
            {selected && selecting && <Check />}
          </span>
        )}
      </button>
      <div
        className="row-content"
        onClick={(event) => {
          if (event.target === event.currentTarget) actions.open(item);
        }}
        onDoubleClick={
          context === "tree" && hasChildren
            ? () => actions.focus(item.id)
            : undefined
        }
      >
        <div className="row-title-line">
          {editing && !ended && !selecting ? (
            <TextField
              item={item}
              field="title"
              label="编辑事项标题"
              inline
              finish={() => {
                setEditing(false);
                requestAnimationFrame(() =>
                  title.current?.focus({ preventScroll: true }),
                );
              }}
            />
          ) : (
            <button
              ref={title}
              className={"row-title " + (ended ? "ended" : "")}
              type="button"
              onClick={(event) => {
                if (
                  selecting ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey
                )
                  actions.select(item, event);
                else if (ended) actions.open(item);
                else setEditing(true);
              }}
            >
              {item.title}
            </button>
          )}
          {hasChildren && (
            <button
              type="button"
              className="count-pill"
              onClick={() => actions.focus(item.id)}
              aria-label={"查看子事项，已结束 " + finished + "/" + count}
            >
              {finished}/{count}
            </button>
          )}
        </div>
        <div className="row-meta">
          {path && context !== "tree" && (
            <button
              type="button"
              className="path"
              title={path}
              onClick={() => actions.open(item)}
            >
              {path}
            </button>
          )}
          {item.lifecycle === "waiting" && (
            <span className="meta-icon">
              <Clock3 />
              等待
            </span>
          )}
          {ended && (
            <span>
              {item.deletedAt
                ? batchSize
                  ? batchSize + " 项 · 回收站"
                  : "回收站"
                : labels.lifecycle[item.lifecycle]}
            </span>
          )}
          {context === "tree" && item.attention !== "none" && (
            <span>{labels.attention[item.attention]}</span>
          )}
          {dates.map((field) => (
            <DateBadge
              key={field}
              item={item}
              field={field}
              today={today}
              drag={context === "schedule"}
              actions={actions}
            />
          ))}
          {syncing && <span className="pending-label">待同步</span>}
        </div>
      </div>
      <div className="row-actions">
        {moveAllowed && (
          <span
            className="icon-button drag-handle"
            draggable
            title="拖动排序"
            onDragStart={(event) => {
              event.dataTransfer.setData(taskDragType, item.id);
              event.dataTransfer.effectAllowed = "move";
            }}
            onDragEnd={clearDrag}
            aria-hidden
          >
            <GripVertical />
          </span>
        )}
        <button
          type="button"
          className="icon-button row-detail"
          aria-label={"查看 " + item.title + " 详情"}
          onClick={() => actions.open(item)}
        >
          <PanelRight />
        </button>
        <details
          className="row-menu"
          ref={menu}
          onToggle={(event) => setMenuOpen(event.currentTarget.open)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && menu.current?.open) {
              event.stopPropagation();
              menu.current.open = false;
              menu.current.querySelector("summary")?.focus();
            }
          }}
        >
          <summary
            className="icon-button"
            aria-label={item.title + " 的更多操作"}
          >
            <MoreHorizontal />
          </summary>
          <div className="popup">
            {menuItem("查看详情", () => actions.open(item))}
            {menuItem("选择", () => actions.select(item))}
            {!ended && (
              <>
                <details className="menu-group">
                  <summary>安排到</summary>
                  {attentions
                    .filter((group) => group !== item.attention)
                    .map((group: Attention) =>
                      menuItem(labels.attention[group], () =>
                        actions.execute({
                          kind: "move",
                          id: item.id,
                          attention: group,
                        }),
                      ),
                    )}
                </details>
                {menuItem("移动到…", () => actions.parent([item]))}
                {menuItem("调整日期…", () => actions.editDate(item))}
                {menuItem(
                  item.lifecycle === "waiting" ? "解除等待" : "设为等待",
                  () =>
                    actions.execute({
                      kind: item.lifecycle === "waiting" ? "resume" : "wait",
                      id: item.id,
                    }),
                )}
                {moveAllowed && (
                  <div className="order-controls">
                    <button
                      onClick={() => {
                        menu.current!.open = false;
                        actions.order(item, axis, -1);
                      }}
                      aria-label="上移"
                    >
                      <ArrowUp />
                      上移
                    </button>
                    <button
                      onClick={() => {
                        menu.current!.open = false;
                        actions.order(item, axis, 1);
                      }}
                      aria-label="下移"
                    >
                      <ArrowDown />
                      下移
                    </button>
                  </div>
                )}
                {context === "tree" && (
                  <>
                    {menuItem("缩进", () => actions.indent(item, false))}
                    {menuItem("提升", () => actions.indent(item, true))}
                  </>
                )}
                {menuItem("取消事项", () => actions.finish(item, "cancel"))}
              </>
            )}
            {ended && menuItem("恢复", () => actions.finish(item, "restore"))}
            {!item.deletedAt && menuItem("复制事项", () => actions.copy(item))}
            {item.deletedAt
              ? menuItem("永久删除", () => actions.permanent(item), true)
              : menuItem(
                  "移入回收站",
                  () => actions.finish(item, "trash"),
                  true,
                )}
          </div>
        </details>
      </div>
    </div>
  );
}

export function Rows({ children }: { children: ReactNode }) {
  const element = useRef<HTMLDivElement>(null);
  const previous = useRef({
    signature: "",
    positions: new Map<string, number>(),
  });
  useLayoutEffect(() => {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const rows = Array.from(
      element.current!.querySelectorAll<HTMLElement>(":scope > [data-row]"),
    );
    const signature = rows.map((row) => row.dataset.row).join(",");
    if (signature === previous.current.signature) return;
    const before = previous.current.positions;
    const positions = new Map(
      rows.map((row) => [row.dataset.row!, row.offsetTop]),
    );
    previous.current = { signature, positions };
    if (!before.size) return;
    const top = element.current!.getBoundingClientRect().top;
    const visible = rows.filter(
      (row) =>
        top + row.offsetTop > -80 && top + row.offsetTop < innerHeight + 80,
    );
    for (const row of visible) {
      const old = before.get(row.dataset.row!);
      const current = positions.get(row.dataset.row!)!;
      if (old === current) continue;
      row.animate(
        old === undefined
          ? [{ opacity: 0.45 }, { opacity: 1 }]
          : [
              { transform: `translateY(${old - current}px)` },
              { transform: "none" },
            ],
        { duration: 180, easing: "cubic-bezier(.2,.8,.2,1)" },
      );
    }
  }, [children]);
  return (
    <div className="rows" ref={element}>
      {children}
    </div>
  );
}
