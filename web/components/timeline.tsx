import { useMemo, useState, type ReactNode } from "react";
import { addDays, prettyDate } from "../../shared/dates.ts";
import {
  active,
  labels,
  type DateField,
  type Item,
} from "../../shared/model.ts";
import { eventsFor, type DateEvent } from "../selectors.ts";
import { Empty, Modal } from "./primitives.tsx";

const symbols = {
  plannedDate: "●",
  dueDate: "◆",
  followupDate: "■",
} satisfies Record<DateField, string>;
const priority = (event: DateEvent) =>
  event.fields.includes("dueDate")
    ? 0
    : event.fields.includes("followupDate")
      ? 1
      : 2;

function TimelineDetails({
  label,
  children,
  className,
}: {
  label: string;
  children: () => ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className={className}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{label}</summary>
      {open && children()}
    </details>
  );
}

export function Timeline({
  items,
  today,
  start,
  span,
  mobile,
  visibleIds,
  open,
  edit,
}: {
  items: ReadonlyMap<string, Item>;
  today: string;
  start: string;
  span: number;
  mobile: boolean;
  visibleIds?: ReadonlySet<string>;
  open?: (item: Item) => void;
  edit?: (item: Item, field: DateField) => void;
}) {
  const allDates = useMemo(() => eventsFor(items, true), [items]);
  const editable = Boolean(edit);
  const days = Array.from({ length: span }, (_, index) =>
    addDays(start, index),
  );
  const end = addDays(start, span);
  const [selected, setSelected] = useState<DateEvent>();
  const [folded, setFolded] = useState(new Set<string>());
  const [limit, setLimit] = useState(10);
  const [focus, setFocus] = useState("");
  const rootIds = useMemo(() => {
    const roots = new Map<string, string>();
    const parents = new Set(
      [...items.values()].flatMap((item) =>
        item.parentId ? [item.parentId] : [],
      ),
    );
    for (const item of items.values()) {
      let root = item;
      while (root.parentId && items.has(root.parentId))
        root = items.get(root.parentId)!;
      roots.set(item.id, parents.has(root.id) ? root.id : "independent");
    }
    return roots;
  }, [items]);
  const root = focus === "independent" || items.has(focus) ? focus : "";
  const inFocus = (id: string) =>
    (!visibleIds || visibleIds.has(id)) && (!root || rootIds.get(id) === root);
  const dates = useMemo(() => {
    if (!root && !visibleIds) return allDates;
    const result = new Map<string, Map<string, DateEvent>>();
    for (const [date, entries] of allDates) {
      const visible = new Map(
        [...entries].filter(
          ([id]) =>
            (!visibleIds || visibleIds.has(id)) &&
            (!root || rootIds.get(id) === root),
        ),
      );
      if (visible.size) result.set(date, visible);
    }
    return result;
  }, [allDates, root, rootIds, visibleIds]);
  const tracks = new Map<string, Map<string, DateEvent[]>>();
  for (const day of days)
    for (const event of dates.get(day)?.values() ?? []) {
      const root = rootIds.get(event.item.id) ?? "independent";
      const track = tracks.get(root) ?? new Map();
      const list = track.get(day) ?? [];
      list.push(event);
      track.set(day, list);
      tracks.set(root, track);
    }
  const far = Map.groupBy(
    [...dates].filter(([date]) => date >= end && date >= today),
    ([date]) => date.slice(0, 7),
  );
  const past = [...dates]
    .filter(([date]) => date < today && date < start)
    .flatMap(([, rows]) => [...rows.values()]);
  const undated = [...items.values()].filter(
    (item) =>
      inFocus(item.id) &&
      active(item) &&
      !item.plannedDate &&
      (visibleIds || ["now", "next"].includes(item.attention)),
  );
  const period = (day: string) =>
    day < today
      ? "past"
      : day === today
        ? "today"
        : day <= addDays(today, 7)
          ? "near"
          : "future";
  const zone = (day: string) =>
    ({ past: "已过", today: "今天", near: "近期", future: "未来" })[
      period(day)
    ];
  const groupName = (id: string) =>
    id === "independent" ? "独立事项" : (items.get(id)?.title ?? "事项");
  const mainlines = [
    ...new Set(
      [...rootIds]
        .filter(([id]) => !visibleIds || visibleIds.has(id))
        .map(([, root]) => root),
    ),
  ].sort((a, b) => groupName(a).localeCompare(groupName(b), "zh-CN"));
  function marker(event: DateEvent) {
    const Marker = open ? "button" : "div";
    return (
      <Marker
        key={event.item.id}
        type={open ? "button" : undefined}
        className="timeline-marker"
        onClick={open ? () => setSelected(event) : undefined}
        data-drag-date={editable ? event.item.id : undefined}
        data-drag-fields={editable ? event.fields.join(",") : undefined}
        aria-label={`${event.item.title} · ${event.date} · ${event.fields.map((field) => labels.date[field]).join("、")}`}
      >
        <span className="timeline-symbols">
          {event.fields.map((field) => (
            <span
              key={field}
              className={field}
              data-drag-date={editable ? event.item.id : undefined}
              data-drag-fields={editable ? field : undefined}
            >
              {symbols[field]}{" "}
              <span className="timeline-type">{labels.date[field]}</span>
            </span>
          ))}
        </span>
        <span className="timeline-label">{event.item.title}</span>
      </Marker>
    );
  }
  function events(list: DateEvent[], max = 2) {
    const rows = [...list].sort(
      (a, b) =>
        priority(a) - priority(b) ||
        a.item.title.localeCompare(b.item.title, "zh-CN"),
    );
    return (
      <>
        {rows.slice(0, max).map(marker)}
        {rows.length > max && (
          <TimelineDetails
            className="timeline-overflow"
            label={`另有 ${rows.length - max} 项`}
          >
            {() => rows.slice(max).map(marker)}
          </TimelineDetails>
        )}
      </>
    );
  }
  const selectedItem = selected && items.get(selected.item.id);
  return (
    <div className="timeline">
      <div className="timeline-legend" aria-label="时间标记图例">
        <span className="plannedDate">● 计划日</span>
        <span className="dueDate">◆ 截止日</span>
        <span className="followupDate">■ 跟进日</span>
        {mainlines.length > 1 && (
          <label className="timeline-focus">
            主线
            <select
              value={root}
              onChange={(event) => {
                setFocus(event.target.value);
                setLimit(10);
              }}
            >
              <option value="">全部主线</option>
              {mainlines.map((id) => (
                <option key={id} value={id}>
                  {groupName(id)}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {!!past.length && (
        <details className="timeline-aux">
          <summary>已过日期 · {past.length} 项待留意</summary>
          {past
            .slice(-25)
            .reverse()
            .map((event) => (
              <div
                className="timeline-aux-row"
                key={event.date + event.item.id}
                data-drop-date={editable ? event.date : undefined}
              >
                <time dateTime={event.date}>{event.date}</time>
                {marker(event)}
              </div>
            ))}
          {past.length > 25 && (
            <p className="muted">更早的 {past.length - 25} 项可在列表查看。</p>
          )}
        </details>
      )}
      {mobile ? (
        <ol className="timeline-list" aria-label="日期轴">
          {days.map((day, index) => {
            const list = [...(dates.get(day)?.values() ?? [])];
            const boundary =
              day === today ||
              index === 0 ||
              period(days[index - 1]) !== period(day);
            if (!list.length && !boundary && !editable) return null;
            return (
              <li
                key={day}
                className={period(day)}
                data-drop-date={editable ? day : undefined}
              >
                <time dateTime={day}>
                  {zone(day)} · {prettyDate(day)}
                </time>
                {list.length ? (
                  events(list, 3)
                ) : boundary ? (
                  <span className="muted">该日无日期安排</span>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : (
        <div
          className="timeline-scroll"
          tabIndex={0}
          aria-label="按主线排列的日期轴"
        >
          <table
            className={
              span === 30 ? "timeline-grid month-scale" : "timeline-grid"
            }
          >
            <thead>
              <tr>
                <th scope="col">主线</th>
                {days.map((day) => (
                  <th
                    key={day}
                    scope="col"
                    className={period(day)}
                    data-drop-date={editable ? day : undefined}
                  >
                    <time dateTime={day}>{day.slice(5).replace("-", "/")}</time>
                    {(day === today ||
                      day === start ||
                      day === addDays(today, 1) ||
                      day === addDays(today, 8)) && <small>{zone(day)}</small>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {[...tracks].slice(0, limit).map(([id, track]) => (
                <tr key={id}>
                  <th scope="row">
                    <button
                      type="button"
                      aria-expanded={!folded.has(id)}
                      onClick={() =>
                        setFolded((previous) => {
                          const next = new Set(previous);
                          if (next.has(id)) next.delete(id);
                          else next.add(id);
                          return next;
                        })
                      }
                    >
                      {folded.has(id) ? "▸" : "▾"} {groupName(id)}
                    </button>
                  </th>
                  {days.map((day) => (
                    <td
                      key={day}
                      className={period(day)}
                      data-drop-date={editable ? day : undefined}
                    >
                      {folded.has(id) ? (
                        track.get(day)?.length ? (
                          <span className="muted">
                            {track.get(day)!.length} 项
                          </span>
                        ) : null
                      ) : (
                        events(track.get(day) ?? [])
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {!tracks.size && <Empty>这段日期没有安排。</Empty>}
          {tracks.size > limit && (
            <button
              className="button quiet"
              onClick={() => setLimit(limit + 10)}
            >
              显示更多主线
            </button>
          )}
        </div>
      )}
      {!!far.size && (
        <section className="timeline-aux">
          <h3>更远计划</h3>
          {[...far].map(([month, entries]) => (
            <TimelineDetails
              key={month}
              label={`${month} · ${entries.reduce((total, [, rows]) => total + rows.size, 0)} 项日期安排`}
            >
              {() =>
                entries.map(([day, rows]) => (
                  <div
                    className="timeline-aux-row"
                    key={day}
                    data-drop-date={editable ? day : undefined}
                  >
                    <time dateTime={day}>{day}</time>
                    {events([...rows.values()])}
                  </div>
                ))
              }
            </TimelineDetails>
          ))}
        </section>
      )}
      {!!undated.length && (
        <details className="timeline-aux">
          <summary>待定日期 · {undated.length} 项</summary>
          {undated.slice(0, 30).map((item) => (
            <div className="timeline-aux-row" key={item.id}>
              {open ? (
                <button
                  className="text-button"
                  onClick={() => open(item)}
                  data-drag-date={editable ? item.id : undefined}
                  data-drag-fields={editable ? "plannedDate" : undefined}
                >
                  {item.title}
                </button>
              ) : (
                <span>{item.title}</span>
              )}
              <span className="muted">
                {labels.attention[item.attention]}
                {item.dueDate ? " · 截止 " + item.dueDate : ""}
              </span>
            </div>
          ))}
          {undated.length > 30 && (
            <p className="muted">可在规划页查看其余事项。</p>
          )}
        </details>
      )}
      {selected && selectedItem && open && edit && (
        <Modal
          title={selectedItem.title}
          close={() => setSelected(undefined)}
          compact
        >
          <div className="modal-body">
            <p className="muted">
              {groupName(rootIds.get(selectedItem.id) ?? "independent")} ·{" "}
              {selected.date}
            </p>
            <div className="detail-actions">
              {selected.fields.map((field) => (
                <button
                  key={field}
                  className="button quiet"
                  onClick={() => {
                    setSelected(undefined);
                    edit(selectedItem, field);
                  }}
                >
                  调整{labels.date[field]}
                </button>
              ))}
            </div>
            <button
              className="button primary"
              onClick={() => {
                setSelected(undefined);
                open(selectedItem);
              }}
            >
              查看事项详情
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
