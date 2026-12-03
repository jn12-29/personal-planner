import {
  Fragment,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowDownUp,
  ChevronLeft,
  ChevronRight,
  NotebookPen,
  Plus,
} from "lucide-react";
import {
  addDays,
  addMonths,
  localDay,
  prettyDate,
  validTimezone,
} from "../shared/dates.ts";
import {
  active,
  labels,
  productName,
  type AgentActivity,
  type Attention,
  type BackupStatus,
  type ChildCount,
  type DateField,
  type HistoryScope,
  type Item,
  type ResultRow,
} from "../shared/model.ts";
import {
  treeSortLabels,
  treeSortRules,
  type TreeSortRule,
} from "../shared/tree-order.ts";
import { post, request } from "./api.ts";
import { workspace } from "./workspace.ts";
import {
  Capture,
  Confirm,
  Empty,
  Section,
  Segmented,
} from "./components/primitives.tsx";
import { Rows, type RowContext } from "./components/row.tsx";
import {
  attentionRows,
  eventsFor,
  reminders,
  type DateEvent,
} from "./selectors.ts";
import { useResource } from "./resource.ts";
import {
  InboxRecords,
  Records,
  recordDatePreferencesKey,
} from "./components/records.tsx";
import { Timeline } from "./components/timeline.tsx";
import { BranchFilter } from "./components/branch-filter.tsx";

export interface RowOptions {
  path?: string;
  context?: RowContext;
  eventFields?: DateField[];
  dropDate?: string;
  orderable?: boolean;
  depth?: number;
  expanded?: boolean;
  expand?: () => void;
  batchSize?: number;
}
export type RenderRow = (item: Item, options?: RowOptions) => ReactNode;

const List = memo(function List({
  items,
  row,
  empty,
}: {
  items: Item[];
  row: RenderRow;
  empty: string;
}) {
  const [limit, setLimit] = useState(120);
  return (
    <Rows>
      {items.length ? (
        items.slice(0, limit).map((item) => row(item))
      ) : (
        <Empty>{empty}</Empty>
      )}
      {items.length > limit && (
        <button
          type="button"
          className="button quiet"
          onClick={() => setLimit(limit + 120)}
        >
          显示更多事项
        </button>
      )}
    </Rows>
  );
});

export function Plan({
  items,
  today,
  row,
  inbox,
  later,
  setLater,
  inboxOnly,
  recordCount,
  timezone,
  openRecord,
}: {
  items: ReadonlyMap<string, Item>;
  today: string;
  row: RenderRow;
  inbox: () => void;
  later: boolean;
  setLater: (show: boolean) => void;
  inboxOnly?: boolean;
  recordCount: number;
  timezone: string;
  openRecord: (id: string) => void;
}) {
  const [added, setAdded] = useState<Attention | null>(null);
  const [folded, setFolded] = useState<(Attention | "records")[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("xu-plan-folded") ?? "[]");
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("xu-plan-folded", JSON.stringify(folded));
    } catch {
      // Continue using the preference in memory.
    }
  }, [folded]);
  function toggleFolded(section: Attention | "records") {
    setFolded((previous) =>
      previous.includes(section)
        ? previous.filter((key) => key !== section)
        : [...previous, section],
    );
  }
  const allGroups = useMemo(
    () => ({
      inbox: attentionRows(items, "inbox"),
      now: attentionRows(items, "now"),
      next: attentionRows(items, "next"),
      later: attentionRows(items, "later"),
      none: [],
    }),
    [items],
  );
  const incoming = allGroups.inbox;
  const attention = useMemo(
    () =>
      [...items.values()]
        .map((item) => ({ item, flags: reminders(item, today) }))
        .filter(
          ({ item, flags }) =>
            flags.length &&
            !(
              item.lifecycle === "open" &&
              ["now", "next"].includes(item.attention)
            ),
        )
        .sort(
          (a, b) =>
            a.flags[0] - b.flags[0] ||
            (a.item.dueDate ?? "").localeCompare(b.item.dueDate ?? ""),
        )
        .map(({ item }) => item),
    [items, today],
  );
  const laterWithoutReminders = useMemo(() => {
    const flagged = new Set(attention.map((item) => item.id));
    return allGroups.later.filter((item) => !flagged.has(item.id));
  }, [allGroups.later, attention]);
  function group(name: Attention, empty: string) {
    const itemsInGroup = allGroups[name];
    const visible = name === "later" ? laterWithoutReminders : itemsInGroup;
    const open = name === "later" ? later : !folded.includes(name);
    const toggle = () =>
      name === "later" ? setLater(!later) : toggleFolded(name);
    return (
      <Section
        title={name === "inbox" ? "待整理事项" : labels.attention[name]}
        count={itemsInGroup.length}
        open={open}
        toggle={toggle}
        highlighted={name === "now"}
        add={() => {
          if (!open) toggle();
          setAdded(name);
        }}
        dropAttention={name}
      >
        <List items={visible} row={row} empty={empty} />
        {added === name && (
          <Capture attention={name} onAdded={() => setAdded(null)} />
        )}
      </Section>
    );
  }

  return (
    <>
      <Capture global />
      {inboxOnly ? (
        <InboxRecords
          timezone={timezone}
          open={openRecord}
          inboxRecords={
            <Section
              title="待整理记录"
              count={recordCount}
              open={!folded.includes("records")}
              toggle={() => toggleFolded("records")}
            >
              <Records scope="inbox" timezone={timezone} open={openRecord} />
            </Section>
          }
          inboxItems={group(
            "inbox",
            recordCount ? "暂无待整理事项。" : "暂无待整理事项。新想法随时记。",
          )}
        />
      ) : (
        <>
          {incoming.length > 0 && (
            <button
              type="button"
              className="inbox-entry"
              data-drop-attention="inbox"
              onClick={inbox}
            >
              <NotebookPen />
              <span>{labels.inbox}</span>
              <strong>{incoming.length} 项</strong>待整理事项
              <ChevronRight />
            </button>
          )}
          {group("now", "当前没有事项。把准备投入精力的事安排到这里。")}
          {!!attention.length && (
            <Section title="需要留意" count={attention.length}>
              <List
                items={attention}
                row={(item) => row(item, { orderable: false })}
                empty=""
              />
            </Section>
          )}
          <Records
            scope="home"
            timezone={timezone}
            open={openRecord}
            empty={false}
          />
          {group("next", "接下来准备做什么？")}
          {group("later", "以后再考虑的事项会出现在这里。")}
        </>
      )}
    </>
  );
}

const treeSortHints: Record<TreeSortRule, string> = {
  title: "拼音与字母",
  createdAt: "最新在前",
  plannedDate: "最早在前",
};

export function Tree({
  root,
  groups,
  counts,
  expanded,
  toggle,
  row,
  focus,
  reset,
  sort,
}: {
  root?: Item;
  groups: ReadonlyMap<string | null, Item[]>;
  expanded: ReadonlySet<string>;
  counts: Record<string, ChildCount>;
  toggle: (id: string) => void;
  row: RenderRow;
  focus: (id: string) => void;
  reset: () => void;
  sort: (parentId: string | null, rule: TreeSortRule) => void;
}) {
  const [adding, setAdding] = useState<string | null>(null);
  const [ended, setEnded] = useState(new Set<string>());
  const [limit, setLimit] = useState(100);
  const sortMenu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      const menu = sortMenu.current;
      if (menu?.open && !menu.contains(event.target as Node)) menu.open = false;
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, []);
  const roots = root ? [root] : (groups.get(null) ?? []).filter(active);
  let visible = 0;

  function closeSortMenu(menu: HTMLDetailsElement) {
    menu.open = false;
    menu.querySelector("summary")?.focus({ preventScroll: true });
  }

  function add(id?: string) {
    const target = id ?? "";
    return adding === target ? (
      <Capture
        attention="none"
        parentId={id ?? null}
        onAdded={() => setAdding(null)}
      />
    ) : (
      <button
        type="button"
        className="button quiet branch-add"
        onClick={() => setAdding(target)}
      >
        <Plus />
        {id ? "添加子事项" : "添加根事项"}
      </button>
    );
  }
  function node(item: Item, depth: number): ReactNode {
    if (visible++ >= limit) return null;
    const children = groups.get(item.id) ?? [];
    const closed = children.filter((child) => !active(child));
    const endedCount = Math.max(closed.length, counts[item.id]?.ended ?? 0);
    const isOpen = expanded.has(item.id) || item.id === root?.id;
    return (
      <Fragment key={item.id}>
        {row(item, {
          context: "tree",
          depth,
          expanded: isOpen,
          expand:
            children.length || counts[item.id]?.total
              ? () => {
                  if (depth >= 4) focus(item.id);
                  else toggle(item.id);
                }
              : undefined,
        })}
        {isOpen && depth < 4 && (
          <>
            {children.filter(active).map((child) => node(child, depth + 1))}
            {!!endedCount && (
              <div className={"tree-extra depth-" + Math.min(depth + 1, 4)}>
                <button
                  className="button quiet"
                  aria-expanded={ended.has(item.id)}
                  onClick={() => {
                    const next = new Set(ended);
                    if (next.has(item.id)) next.delete(item.id);
                    else {
                      next.add(item.id);
                      if (closed.length < endedCount)
                        void request<{ children: Item[] }>("/items/" + item.id)
                          .then(({ children }) =>
                            workspace.cacheItems(children),
                          )
                          .catch(() =>
                            workspace.feedback(
                              "无法读取已结束的子事项，请重试。",
                              false,
                              true,
                            ),
                          );
                    }
                    setEnded(next);
                  }}
                >
                  已结束 {endedCount} 项
                </button>
                {ended.has(item.id) &&
                  closed.map((child) => row(child, { context: "history" }))}
              </div>
            )}
            {active(item) && !item.recurrence && (
              <div className={"tree-extra depth-" + Math.min(depth + 1, 4)}>
                {add(item.id)}
              </div>
            )}
          </>
        )}
      </Fragment>
    );
  }

  return (
    <>
      {root && (
        <button className="button quiet" onClick={reset}>
          <ChevronLeft />
          全部事项
        </button>
      )}
      <Section
        title={root ? "当前分支" : "事项树"}
        count={roots.length}
        add={() => setAdding(root?.id ?? "")}
        actions={
          (root ? active(root) : roots.length > 0) && (
            <details
              ref={sortMenu}
              className="row-menu tree-sort"
              onKeyDown={(event) => {
                if (event.key === "Escape" && event.currentTarget.open) {
                  event.preventDefault();
                  event.stopPropagation();
                  closeSortMenu(event.currentTarget);
                }
              }}
            >
              <summary className="button quiet">
                <ArrowDownUp />
                {root ? "分支排序" : "排序"}
              </summary>
              <div className="popup">
                {treeSortRules.map((rule) => (
                  <button
                    key={rule}
                    type="button"
                    onClick={() => {
                      if (sortMenu.current) closeSortMenu(sortMenu.current);
                      sort(root?.id ?? null, rule);
                    }}
                  >
                    按{treeSortLabels[rule]}
                    <small>{treeSortHints[rule]}</small>
                  </button>
                ))}
              </div>
            </details>
          )
        }
      >
        <Rows>
          {roots.length ? (
            roots.map((item) => node(item, 0))
          ) : (
            <Empty>还没有事项。</Empty>
          )}
        </Rows>
        {visible > limit && (
          <button
            className="button quiet"
            onClick={() => setLimit(limit + 100)}
          >
            显示更多事项
          </button>
        )}
        {!root && add()}
      </Section>
    </>
  );
}

function monthStart(day: string) {
  return day.slice(0, 7) + "-01";
}
function firstCell(day: string) {
  const start = monthStart(day);
  return addDays(start, -((new Date(start).getUTCDay() + 6) % 7));
}

function ScheduleDay({
  date,
  today,
  children,
}: {
  date: string;
  today: string;
  children: ReactNode;
}) {
  const current = date === today;
  return (
    <section
      className={current ? "agenda-day agenda-today" : "agenda-day"}
      aria-label={current ? "今天" : prettyDate(date)}
      data-drop-date={date}
    >
      <h2 className="agenda-date">
        <time dateTime={date}>
          <strong>{prettyDate(date, { year: undefined })}</strong>
          <small>
            {current ? "今天" : date.slice(0, 4)} ·{" "}
            {prettyDate(date, {
              year: undefined,
              month: undefined,
              day: undefined,
              weekday: "short",
            })}
          </small>
        </time>
      </h2>
      <Rows>{children}</Rows>
    </section>
  );
}

export function Schedule({
  items,
  today,
  row,
  timelineOpen,
  timelineEdit,
}: {
  items: ReadonlyMap<string, Item>;
  today: string;
  row: RenderRow;
  timelineOpen: (item: Item) => void;
  timelineEdit: (item: Item, field: DateField) => void;
}) {
  const [mode, setMode] = useState<"timeline" | "list" | "month">(() => {
    try {
      const preference = localStorage.getItem("planner-schedule-mode");
      return preference === "list" || preference === "month"
        ? preference
        : "timeline";
    } catch {
      return "timeline";
    }
  });
  const [scale, setScale] = useState<"7" | "30" | "all">("7");
  const [compactByScale, setCompactByScale] = useState<
    Partial<Record<typeof scale, boolean>>
  >({});
  useEffect(() => {
    try {
      localStorage.setItem("planner-schedule-mode", mode);
    } catch {
      /* The view remains usable without persistence. */
    }
  }, [mode]);
  const [selected, select] = useState(today);
  const previousToday = useRef(today);
  useEffect(() => {
    const previous = previousToday.current;
    previousToday.current = today;
    select((current) => (current === previous ? today : current));
  }, [today]);
  const dates = useMemo(() => eventsFor(items), [items]);
  const byDate = (date: string) => Array.from(dates.get(date)?.values() ?? []);
  const month = selected.slice(0, 7);
  const monthDates =
    mode === "month"
      ? [...dates].filter(([date]) => date.startsWith(month))
      : [];
  const renderEvent = (event: DateEvent, context: "schedule" | "agenda") =>
    row(event.item, {
      context,
      eventFields: event.fields,
      dropDate: event.date,
    });
  const render = (event: DateEvent) => renderEvent(event, "schedule");
  const inListRange = (date: string) => date >= selected;
  const isTodayFollowup = ({ date, fields }: DateEvent) =>
    date === today && fields.length === 1 && fields[0] === "followupDate";
  const past = Array.from(dates)
    .filter(([date]) => date < today && !inListRange(date))
    .flatMap(([, events]) => [...events.values()]);
  const groups = [
    ["逾期截止", past.filter((event) => event.fields.includes("dueDate"))],
    [
      "计划未处理",
      past.filter(
        (event) =>
          !event.fields.includes("dueDate") &&
          event.fields.includes("plannedDate"),
      ),
    ],
    [
      "待跟进",
      [
        ...past.filter(
          (event) =>
            !event.fields.includes("dueDate") &&
            event.fields.includes("followupDate"),
        ),
        ...byDate(today).filter(isTodayFollowup),
      ],
    ],
  ] as const;
  const visible = [...dates].flatMap(([date, events]) => {
    if (!inListRange(date)) return [];
    const entries = [...events.values()].filter(
      (event) => !isTodayFollowup(event),
    );
    return entries.length ? [[date, entries] as const] : [];
  });
  const step = mode === "timeline" ? (scale === "30" ? 30 : 7) : 1;
  return (
    <>
      <div className="view-tools">
        <Segmented
          options={[
            ["timeline", "时间线"],
            ["list", "列表"],
            ["month", "月览"],
          ]}
          active={mode}
          change={setMode}
          name="日程显示方式"
        />
        {mode === "timeline" && (
          <Segmented
            name="时间线尺度"
            options={[
              ["7", "7 日"],
              ["30", "30 日"],
              ["all", "全部"],
            ]}
            active={scale}
            change={setScale}
          />
        )}
        {(mode !== "timeline" || scale !== "all") && (
          <div className="date-nav">
            <button
              className="icon-button"
              aria-label="上一段日期"
              onClick={() =>
                select(
                  mode === "month"
                    ? addMonths(selected, -1)
                    : addDays(selected, -step),
                )
              }
            >
              <ChevronLeft />
            </button>
            <span>
              {mode === "month"
                ? prettyDate(selected, { day: undefined })
                : prettyDate(selected)}
            </span>
            <button
              className="icon-button"
              aria-label="下一段日期"
              onClick={() =>
                select(
                  mode === "month"
                    ? addMonths(selected, 1)
                    : addDays(selected, step),
                )
              }
            >
              <ChevronRight />
            </button>
            <button className="button quiet" onClick={() => select(today)}>
              今天
            </button>
          </div>
        )}
      </div>
      {mode === "timeline" ? (
        <Timeline
          items={items}
          today={today}
          start={selected}
          span={scale === "all" ? scale : Number(scale)}
          compactPreference={compactByScale[scale]}
          onCompactChange={(compact) =>
            setCompactByScale((current) => ({ ...current, [scale]: compact }))
          }
          open={timelineOpen}
          edit={timelineEdit}
        />
      ) : mode === "month" ? (
        <>
          <div className="calendar">
            {["一", "二", "三", "四", "五", "六", "日"].map((day) => (
              <span key={day} className="weekday">
                {day}
              </span>
            ))}
            {Array.from({ length: 42 }, (_, index) =>
              addDays(firstCell(selected), index),
            ).map((date) => (
              <button
                type="button"
                className={date.startsWith(month) ? "" : "muted"}
                key={date}
                aria-label={prettyDate(date)}
                aria-pressed={selected === date}
                data-calendar-date={date}
                data-drop-date={date}
                onClick={() => select(date)}
                onKeyDown={(event) => {
                  const shifts = {
                    ArrowLeft: -1,
                    ArrowRight: 1,
                    ArrowUp: -7,
                    ArrowDown: 7,
                  };
                  if (!(event.key in shifts)) return;
                  event.preventDefault();
                  const next = addDays(
                    date,
                    shifts[event.key as keyof typeof shifts],
                  );
                  select(next);
                  requestAnimationFrame(() =>
                    document
                      .querySelector<HTMLElement>(
                        '[data-calendar-date="' + next + '"]',
                      )
                      ?.focus(),
                  );
                }}
              >
                {Number(date.slice(8))}
                {!!dates.get(date)?.size && (
                  <small>{dates.get(date)?.size}</small>
                )}
              </button>
            ))}
          </div>
          <Section
            title={selected === today ? "今天" : prettyDate(selected)}
            count={byDate(selected).length}
            dropDate={selected}
          >
            <Rows>
              {byDate(selected).length ? (
                byDate(selected).map(render)
              ) : (
                <Empty>这一天没有已安排事项。</Empty>
              )}
            </Rows>
          </Section>
          <Section
            title="当月日程"
            count={monthDates.reduce(
              (total, [, events]) => total + events.size,
              0,
            )}
          >
            <div className="month-agenda">
              {monthDates.length ? (
                monthDates.map(([date, events]) => (
                  <div
                    key={date}
                    className="month-agenda-day"
                    data-drop-date={date}
                  >
                    <h3>
                      <time dateTime={date}>
                        {prettyDate(date, {
                          year: undefined,
                          weekday: "short",
                        })}
                      </time>
                    </h3>
                    <Rows>{[...events.values()].map(render)}</Rows>
                  </div>
                ))
              ) : (
                <Empty>这个月没有已安排事项。</Empty>
              )}
            </div>
          </Section>
        </>
      ) : (
        <>
          {groups.map(
            ([title, events]) =>
              events.length > 0 && (
                <Section key={title} title={title} count={events.length}>
                  <Rows>
                    {events.map((event) => (
                      <Fragment key={event.item.id + event.date}>
                        {render(event)}
                      </Fragment>
                    ))}
                  </Rows>
                </Section>
              ),
          )}
          <div className="agenda-days">
            {visible.map(([date, events]) => (
              <ScheduleDay key={date} date={date} today={today}>
                {events.map((event) => renderEvent(event, "agenda"))}
              </ScheduleDay>
            ))}
          </div>
          {!visible.length && !groups.some(([, events]) => events.length) && (
            <Empty>暂无已安排日期的事项。</Empty>
          )}
        </>
      )}
    </>
  );
}

interface Results {
  rows: ResultRow[];
  total: number;
  count?: number;
}

function Pagination({
  offset,
  total,
  onChange,
}: {
  offset: number;
  total: number;
  onChange: (offset: number) => void;
}) {
  if (offset === 0 && total <= 50) return null;
  return (
    <div className="pagination">
      <button
        className="button quiet"
        disabled={!offset}
        onClick={() => onChange(offset - 50)}
      >
        上一页
      </button>
      <span>
        {offset + 1}–{Math.min(offset + 50, total)} / {total}
      </span>
      <button
        className="button quiet"
        disabled={offset + 50 >= total}
        onClick={() => onChange(offset + 50)}
      >
        下一页
      </button>
    </div>
  );
}

function AgentHistory({
  revision,
  timezone,
  offset,
  onPage,
  undo,
  pending,
}: {
  revision: number;
  timezone: string;
  offset: number;
  onPage: (offset: number) => void;
  undo: (id: string) => void;
  pending: ReadonlySet<string>;
}) {
  const state = useResource<{ rows: AgentActivity[]; total: number }>(
    "/agent-activity?offset=" + offset,
    revision,
  );
  const format = new Intl.DateTimeFormat("zh-CN", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: timezone,
  });
  if (state.error)
    return (
      <button className="button quiet" onClick={state.retry}>
        无法读取 Agent 活动。重试
      </button>
    );
  if (!state.data)
    return (
      state.loading && (
        <p role="status" className="muted">
          正在读取 Agent 活动…
        </p>
      )
    );
  if (!state.data.total) return <Empty>最近 30 天没有 Agent 变更。</Empty>;
  return (
    <>
      <ul className="agent-activity">
        {state.data.rows.map(
          ({ id, at, summary, actionCount, items, undoable }) => (
            <li key={id}>
              <div className="agent-activity-heading">
                <div>
                  <h2>{summary}</h2>
                  <p className="muted">
                    <time dateTime={at}>{format.format(new Date(at))}</time>
                    {" · " + actionCount + " 个操作"}
                  </p>
                </div>
                {undoable ? (
                  <button
                    type="button"
                    className="button quiet"
                    disabled={pending.has(id)}
                    onClick={() => undo(id)}
                  >
                    {pending.has(id) ? "正在撤销…" : "撤销这批修改"}
                  </button>
                ) : (
                  <span className="muted">已撤销</span>
                )}
              </div>
              {!!items.length && (
                <details>
                  <summary>涉及 {items.length} 项</summary>
                  <ul>
                    {items.map((item) => (
                      <li key={item.id}>{item.title}</li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          ),
        )}
      </ul>
      <Pagination offset={offset} total={state.data.total} onChange={onPage} />
    </>
  );
}

export function History({
  revision,
  timezone,
  row,
  review,
  emptyTrash,
  undoAgent,
  pendingAgentUndos,
  openRecord,
}: {
  revision: number;
  timezone: string;
  row: RenderRow;
  review: () => void;
  emptyTrash: (count: number) => void;
  undoAgent: (id: string) => void;
  pendingAgentUndos: ReadonlySet<string>;
  openRecord: (id: string) => void;
}) {
  const [scope, setScope] = useState<HistoryScope | "agent" | "recordsTrash">(
    "done",
  );
  const [days, setDays] = useState("0");
  const [offset, setOffset] = useState(0);
  const state = useResource<Results>(
    scope === "agent" || scope === "recordsTrash"
      ? null
      : "/history?scope=" + scope + "&days=" + days + "&offset=" + offset,
    revision,
  );
  const total = state.data?.total;
  useEffect(() => {
    if (offset && total !== undefined && offset >= total)
      setOffset(Math.max(0, Math.floor((total - 1) / 50) * 50));
  }, [offset, total]);
  const records = new Map<string, ResultRow[]>();
  for (const result of state.data?.rows ?? []) {
    const timestamp =
      scope === "trash" ? result.item.deletedAt : result.item.endedAt;
    const date = timestamp ? localDay(new Date(timestamp), timezone) : "";
    const group = records.get(date) ?? [];
    group.push(result);
    records.set(date, group);
  }

  return (
    <>
      <div className="view-tools">
        <Segmented
          options={[
            ["done", "已完成"],
            ["cancelled", "已取消"],
            ["trash", "回收站"],
            ["recordsTrash", "已删除记录"],
            ["agent", "Agent 活动"],
          ]}
          active={scope}
          change={(next) => {
            setScope(next);
            setOffset(0);
          }}
          name="历史类型"
        />
        <button className="button quiet" onClick={review}>
          回顾最近 7 天
        </button>
      </div>
      {scope === "recordsTrash" ? (
        <Records scope="trash" timezone={timezone} open={openRecord} />
      ) : scope === "agent" ? (
        <AgentHistory
          revision={revision}
          timezone={timezone}
          offset={offset}
          onPage={setOffset}
          undo={undoAgent}
          pending={pendingAgentUndos}
        />
      ) : (
        <>
          <div className="view-tools">
            <label className="filter-label">
              时间范围
              <select
                value={days}
                onChange={(event) => {
                  setDays(event.target.value);
                  setOffset(0);
                }}
              >
                <option value="0">全部</option>
                <option value="7">最近 7 日</option>
                <option value="30">最近 30 日</option>
              </select>
            </label>
            {scope === "trash" && !!state.data?.count && (
              <button
                type="button"
                className="button quiet destructive"
                onClick={() => emptyTrash(state.data!.count!)}
              >
                清空回收站
              </button>
            )}
          </div>
          {state.error && (
            <button className="button quiet" onClick={state.retry}>
              无法读取历史。重试
            </button>
          )}
          {state.loading && (
            <p role="status" className="muted">
              正在读取历史…
            </p>
          )}
          {!!state.data && !state.data.rows.length && (
            <Empty>这里暂时没有记录。</Empty>
          )}
          {[...records].map(([date, results]) => (
            <Section
              key={date}
              title={date ? prettyDate(date) : "记录"}
              count={results.length}
            >
              <Rows>
                {results.map(({ item, path, batchSize }) =>
                  row(item, { context: "history", path, batchSize }),
                )}
              </Rows>
            </Section>
          ))}
          {state.data && (
            <Pagination
              offset={offset}
              total={state.data.total}
              onChange={setOffset}
            />
          )}
        </>
      )}
    </>
  );
}

export function Review({
  revision,
  row,
  back,
  inbox,
  items,
  openRecord,
  timezone,
}: {
  revision: number;
  row: RenderRow;
  back: () => void;
  inbox: () => void;
  items: ReadonlyMap<string, Item>;
  openRecord: (id: string) => void;
  timezone: string;
}) {
  const [days, setDays] = useState("7");
  const [range, setRange] = useState({ from: "", to: "", item: "" });
  const [offset, setOffset] = useState(0);
  const query = new URLSearchParams({
    days,
    limit: "50",
    offset: String(offset),
  });
  for (const [key, value] of Object.entries(range))
    if (value) query.set(key, value);
  const state = useResource<{
    rows: ResultRow[];
    stale: ResultRow[];
    inbox: number;
    total: number;
    pending: ResultRow[];
    records: {
      rows: import("../shared/records.ts").PlannerRecord[];
      total: number;
    };
  }>("/review?" + query, revision);
  const groups = Map.groupBy(
    state.data?.rows ?? [],
    (result) => result.path.split(" / ")[0] || "无上级事项",
  );
  return (
    <>
      <div className="view-tools">
        <button className="button quiet" onClick={back}>
          <ChevronLeft />
          返回历史
        </button>
        <Segmented
          options={[
            ["7", "最近 7 日"],
            ["30", "最近 30 日"],
          ]}
          active={days}
          change={(value) => {
            setDays(value);
            setOffset(0);
          }}
          name="复盘时间范围"
        />
      </div>
      <div className="record-filters">
        <label>
          起日
          <input
            type="date"
            value={range.from}
            onChange={(e) => {
              setRange({ ...range, from: e.target.value });
              setOffset(0);
            }}
          />
        </label>
        <label>
          止日
          <input
            type="date"
            value={range.to}
            onChange={(e) => {
              setRange({ ...range, to: e.target.value });
              setOffset(0);
            }}
          />
        </label>
        <BranchFilter
          items={items}
          onOpen={() => void workspace.loadAll()}
          value={range.item}
          change={(item) => {
            setRange({ ...range, item });
            setOffset(0);
          }}
        />
      </div>
      {state.error && (
        <button className="button quiet" onClick={state.retry}>
          无法读取回顾。重试
        </button>
      )}
      {state.data && (
        <>
          {groups.size ? (
            [...groups].map(([group, results]) => (
              <Section key={group} title={group} count={results.length}>
                <Rows>
                  {results.map(({ item, path }) =>
                    row(item, { context: "history", path }),
                  )}
                </Rows>
              </Section>
            ))
          ) : (
            <Empty>这段时间没有已结束事项。</Empty>
          )}
          <Section title="超过 7 日没有进展" count={state.data.stale.length}>
            <Rows>
              {state.data.stale.length ? (
                state.data.stale.map(({ item, path }) => row(item, { path }))
              ) : (
                <Empty>当前与接下来没有需要回顾的旧事项。</Empty>
              )}
            </Rows>
          </Section>
          {state.data.records.rows.length > 0 && (
            <Section title="期间记录" count={state.data.records.rows.length}>
              {state.data.records.rows.map((record) => (
                <button
                  className="record-row"
                  key={record.id}
                  onClick={() => openRecord(record.id)}
                >
                  <span>{record.body.trim().split("\n")[0].slice(0, 120)}</span>
                  <span className="record-meta">
                    录入 {localDay(new Date(record.createdAt), timezone)}
                    {record.occurredOn && " · 发生 " + record.occurredOn}
                    {record.source === "agent" && " · Agent"}
                  </span>
                </button>
              ))}
            </Section>
          )}
          {!!state.data.pending.length && (
            <details className="timeline-aux">
              <summary>仍待处理</summary>
              <Rows>
                {state.data.pending.map(({ item, path }) =>
                  row(item, { path }),
                )}
              </Rows>
            </details>
          )}
          <Pagination
            offset={offset}
            total={Math.max(state.data.total, state.data.records.total)}
            onChange={setOffset}
          />
          <button className="inbox-entry" onClick={inbox}>
            <NotebookPen />
            <span>{labels.inbox}</span>
            <strong>{state.data.inbox} 项</strong>待整理
          </button>
        </>
      )}
    </>
  );
}

export function SettingsView({
  theme,
  timezone,
  mode,
  version,
  pending,
  agentInfo,
}: {
  theme: "system" | "light" | "dark";
  timezone: string;
  mode: string;
  version: string;
  pending: number;
  agentInfo?: ReactNode;
}) {
  const status = useResource<BackupStatus>("/backup");
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<BackupStatus>();
  const [backupError, setBackupError] = useState("");
  const [zone, setZone] = useState(timezone);
  const [zoneError, setZoneError] = useState("");
  const [clear, setClear] = useState(false);

  return (
    <div className="settings">
      {agentInfo}
      <section>
        <h2>外观</h2>
        <label className="setting-row">
          主题
          <select
            value={theme}
            onChange={(event) => {
              void workspace.enqueue({
                kind: "settings",
                theme: event.target.value as typeof theme,
              });
            }}
          >
            <option value="system">跟随系统</option>
            <option value="light">浅色</option>
            <option value="dark">深色</option>
          </select>
        </label>
      </section>
      <section>
        <h2>日期与时区</h2>
        <form
          className="setting-row"
          onSubmit={(event) => {
            event.preventDefault();
            if (!validTimezone(zone)) {
              setZoneError("请选择有效的 IANA 时区。");
              return;
            }
            setZoneError("");
            void workspace.enqueue({ kind: "settings", timezone: zone });
          }}
        >
          <label>
            工作区时区
            <input
              list="timezones"
              value={zone}
              onChange={(event) => setZone(event.target.value)}
            />
          </label>
          <datalist id="timezones">
            {Intl.supportedValuesOf("timeZone").map((name) => (
              <option value={name} key={name} />
            ))}
          </datalist>
          {zone !== timezone && (
            <button className="button primary" type="submit">
              更新时区
            </button>
          )}
        </form>
        {zoneError && (
          <p className="field-error" role="alert">
            {zoneError}
          </p>
        )}
      </section>
      <section>
        <h2>数据与备份</h2>
        <div className="setting-row">
          <div>
            <strong>SQLite 快照</strong>
            <small>
              {(last ?? status.data)?.lastSuccess
                ? "最近一次备份：" +
                  new Date((last ?? status.data)!.lastSuccess!).toLocaleString(
                    "zh-CN",
                    { timeZone: timezone },
                  )
                : "暂无已验证的本地快照"}
            </small>
          </div>
          <button
            className="button primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setBackupError("");
              try {
                setLast(await post<BackupStatus>("/backup", {}));
              } catch (error) {
                setBackupError((error as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "正在备份…" : "立即备份"}
          </button>
        </div>
        {(backupError || (last ?? status.data)?.lastError || status.error) && (
          <p className="field-error" role="alert">
            {backupError ||
              "备份需要检查：" +
                ((last ?? status.data)?.lastError ?? status.error)}
          </p>
        )}
        {(last ?? status.data)?.copiedAt && (
          <p className="muted">
            最近复制到同步目录：
            {new Date((last ?? status.data)!.copiedAt!).toLocaleString(
              "zh-CN",
              { timeZone: timezone },
            )}
          </p>
        )}
        <div className="setting-row">
          <div>
            <strong>导出</strong>
            <small>JSON 可恢复，Markdown 便于阅读。</small>
          </div>
          <div className="button-group">
            <a className="button quiet" href="/api/export?format=json">
              JSON
            </a>
            <a className="button quiet" href="/api/export?format=markdown">
              Markdown
            </a>
          </div>
        </div>
        <details className="setting-row">
          <summary>恢复工作区</summary>
          <p>
            在宿主机停止服务，使用 <code>npm run restore -- 快照路径</code>
            。恢复将替换整个工作区，并先保留独立的当前快照。
          </p>
        </details>
        <div className="setting-row">
          <div>
            <strong>清除本机草稿与缓存</strong>
            <small>
              {pending ? pending + " 项未同步" : "服务器数据会保留。"}
            </small>
          </div>
          <button
            className="button quiet destructive"
            onClick={() => setClear(true)}
          >
            清除本机数据
          </button>
        </div>
      </section>
      <section>
        <h2>键盘快捷键</h2>
        <dl className="shortcuts">
          <dt>搜索</dt>
          <dd>
            <kbd>⌘ / Ctrl + K</kbd>
          </dd>
          <dt>快速记录</dt>
          <dd>
            <kbd>N</kbd>
          </dd>
          <dt>撤销 / 重做</dt>
          <dd>
            <kbd>⌘ / Ctrl + Z / ⇧ Z</kbd>
          </dd>
          <dt>列表操作</dt>
          <dd>
            <kbd>↑ ↓</kbd> 移动 · <kbd>Enter</kbd> 编辑 · <kbd>Space</kbd> 完成
          </dd>
        </dl>
      </section>
      <section>
        <h2>服务信息</h2>
        <p>
          {productName}{" "}
          <span className="muted">
            {version} · {mode === "development" ? "开发环境" : "生产环境"}
          </span>
        </p>
      </section>
      {clear && (
        <Confirm
          title="清除本机数据"
          text={
            pending
              ? "将删除这台设备上 " + pending + " 项未同步的修改和撤销记录。"
              : "将清除这台设备的草稿与撤销记录。"
          }
          close={() => setClear(false)}
          action="清除"
          danger
          confirm={async () => {
            if (await workspace.clearLocal()) {
              localStorage.removeItem("xu-view-preferences");
              localStorage.removeItem("xu-plan-folded");
              localStorage.removeItem(recordDatePreferencesKey);
              setClear(false);
              workspace.feedback("已清除本机数据");
            }
          }}
        />
      )}
    </div>
  );
}
