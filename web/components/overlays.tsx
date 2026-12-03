import { recordHeading } from "../../shared/model.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Search } from "lucide-react";
import type { Payload } from "../../shared/commands.ts";
import {
  active,
  labels,
  type Item,
  type ResultRow,
  type SearchScope,
} from "../../shared/model.ts";
import type { PlannerRecord } from "../../shared/records.ts";
import { localDay } from "../../shared/dates.ts";
import { Modal, Segmented } from "./primitives.tsx";
import { useResource } from "../resource.ts";
import { useWorkspace, workspace, type Pending } from "../workspace.ts";
import { BranchFilter, choicePath } from "./branch-filter.tsx";

export function SearchPanel({
  close,
  open,
  finish,
  revision,
  openRecord,
  timezone,
}: {
  close: () => void;
  open: (item: Item) => void;
  finish: (item: Item, kind: "complete" | "restore") => void;
  revision: number;
  timezone: string;
  openRecord: (id: string) => void;
}) {
  const workspaceState = useWorkspace();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<SearchScope>("active");
  const [index, setIndex] = useState(0);
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [type, setType] = useState<"all" | "item" | "record">("all");
  const [filter, setFilter] = useState({ from: "", to: "", item: "" });
  const results = useRef<HTMLDivElement>(null);
  const qs = new URLSearchParams({
    q: query,
    scope,
    offset: String(offset),
    type,
  });
  for (const [key, value] of Object.entries(filter))
    if (value) qs.set(key, value);
  const search = useResource<{
    rows: ResultRow[];
    total: number;
    records?: { rows: (PlannerRecord & { excerpt: string })[]; total: number };
  }>("/search?" + qs, revision, 150);
  const rows = search.data?.rows ?? [];
  const records = search.data?.records?.rows ?? [];
  const total = Math.max(
    search.data?.total ?? 0,
    search.data?.records?.total ?? 0,
  );
  const pick = (item: Item) => {
    close();
    open(item);
  };
  const pickRecord = (id: string) => {
    close();
    openRecord(id);
  };
  return (
    <Modal title="搜索事项" close={close}>
      <div className="modal-body search-body">
        <label className="search-input">
          <Search />
          <input
            aria-label="搜索"
            placeholder="搜索事项、记录或归属…"
            data-dialog-focus
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setIndex(0);
              setOffset(0);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229)
                return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const next = Math.max(
                  0,
                  Math.min(
                    rows.length + records.length - 1,
                    index + (event.key === "ArrowDown" ? 1 : -1),
                  ),
                );
                setIndex(next);
                results.current
                  ?.querySelector(
                    ".search-result:nth-child(" + (next + 1) + ")",
                  )
                  ?.scrollIntoView({ block: "nearest" });
              } else if (
                event.key === "Enter" &&
                (rows[index] || records[index - rows.length])
              ) {
                event.preventDefault();
                if (rows[index]) pick(rows[index].item);
                else pickRecord(records[index - rows.length].id);
              }
            }}
          />
        </label>
        <div className="view-tools">
          <Segmented
            options={[
              ["all", "全部类型"],
              ["item", "事项"],
              ["record", "记录"],
            ]}
            active={type}
            name="搜索类型"
            change={(next) => {
              setType(next);
              setIndex(0);
              setOffset(0);
              setSelected([]);
            }}
          />
          <Segmented
            options={[
              ["active", "活动"],
              ["history", "历史"],
              ["trash", "回收站"],
            ]}
            active={scope}
            name="搜索范围"
            change={(value) => {
              setScope(value);
              setIndex(0);
              setOffset(0);
              setSelected([]);
            }}
          />
          {scope !== "active" && !!selected.length && (
            <button
              className="button primary"
              onClick={() => {
                void workspace.enqueue({
                  kind: "bulk",
                  ids: selected,
                  action: { kind: "restore" },
                });
                close();
              }}
            >
              恢复 {selected.length} 项
            </button>
          )}
        </div>
        <details className="search-filters">
          <summary>日期和主线</summary>
          <div className="record-filters">
            <label>
              起日
              <input
                type="date"
                value={filter.from}
                onChange={(e) => {
                  setOffset(0);
                  setFilter({ ...filter, from: e.target.value });
                }}
              />
            </label>
            <label>
              止日
              <input
                type="date"
                value={filter.to}
                onChange={(e) => {
                  setOffset(0);
                  setFilter({ ...filter, to: e.target.value });
                }}
              />
            </label>
            <BranchFilter
              items={workspaceState.items}
              onOpen={() => void workspace.loadAll()}
              value={filter.item}
              change={(item) => {
                setOffset(0);
                setFilter({ ...filter, item });
                setIndex(0);
              }}
            />
          </div>
        </details>
        <div className="search-results" ref={results}>
          {rows.map(({ item, path }, rowIndex) => (
            <div
              className={
                "search-result " + (rowIndex === index ? "current" : "")
              }
              key={item.id}
            >
              {scope !== "active" && (
                <input
                  type="checkbox"
                  aria-label={"选择 " + item.title}
                  checked={selected.includes(item.id)}
                  onChange={(event) =>
                    setSelected(
                      event.target.checked
                        ? [...selected, item.id]
                        : selected.filter((id) => id !== item.id),
                    )
                  }
                />
              )}
              <button
                type="button"
                className="search-pick"
                onClick={() => pick(item)}
              >
                <span>
                  {item.title}
                  <small>
                    事项 · {path || labels.attention[item.attention]}
                    {!active(item)
                      ? " · " +
                        (item.deletedAt
                          ? "回收站"
                          : labels.lifecycle[item.lifecycle])
                      : ""}
                  </small>
                </span>
                <ChevronRight />
              </button>
              <button
                type="button"
                className="button quiet"
                onClick={() => {
                  close();
                  finish(item, active(item) ? "complete" : "restore");
                }}
              >
                {active(item) ? "完成" : "恢复"}
              </button>
            </div>
          ))}
          {records.map((record, at) => (
            <div
              className={
                "search-result " + (rows.length + at === index ? "current" : "")
              }
              key={record.id}
            >
              <button
                type="button"
                className="search-pick"
                onClick={() => pickRecord(record.id)}
              >
                <span>
                  {recordHeading(record.body)}
                  <small>
                    记录 · {localDay(new Date(record.createdAt), timezone)}
                    {record.links.length > 0 &&
                      " · " +
                        record.links
                          .map(
                            ({ itemId }) =>
                              workspace.snapshot().items.get(itemId)?.title,
                          )
                          .filter(Boolean)
                          .join(" / ")}
                    {" · " + record.excerpt}
                  </small>
                </span>
                <ChevronRight />
              </button>
            </div>
          ))}
        </div>
        {search.loading && (
          <p className="muted" role="status">
            正在搜索…
          </p>
        )}
        {search.error && (
          <button className="button quiet" onClick={search.retry}>
            搜索未完成。重试
          </button>
        )}
        {search.data && !rows.length && !records.length && (
          <p className="muted">
            没有找到相关内容。
            {query && (
              <button className="text-button" onClick={() => setQuery("")}>
                清除筛选
              </button>
            )}
          </p>
        )}
        {!!search.data && (offset > 0 || offset + 50 < total) && (
          <div className="pagination">
            <button
              className="button quiet"
              disabled={!offset}
              onClick={() => {
                setIndex(0);
                setOffset(offset - 50);
              }}
            >
              上一页
            </button>
            <button
              className="button quiet"
              disabled={offset + 50 >= total}
              onClick={() => {
                setIndex(0);
                setOffset(offset + 50);
              }}
            >
              下一页
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
}

export function ParentPicker({
  items,
  path,
  choose,
  close,
}: {
  items: Item[];
  path: (item: Item) => string;
  choose: (id: string | null) => void;
  close: () => void;
}) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(50);
  const filtered = useMemo(
    () =>
      items
        .map((item) => ({
          item,
          title: [path(item), item.title].filter(Boolean).join(" / "),
        }))
        .filter((row) => row.title.toLowerCase().includes(query.toLowerCase())),
    [items, path, query],
  );
  return (
    <Modal title="移动到…" close={close}>
      <div className="modal-body parent-picker">
        <input
          data-dialog-focus
          aria-label="筛选上级事项"
          placeholder="筛选上级事项…"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setLimit(50);
          }}
        />
        <button className="button quiet" onClick={() => choose(null)}>
          无上级 · 全部事项
        </button>
        {filtered.slice(0, limit).map(({ item, title }) => (
          <button
            key={item.id}
            className="button quiet"
            onClick={() => choose(item.id)}
          >
            {title}
          </button>
        ))}
        {filtered.length > limit && (
          <button className="button quiet" onClick={() => setLimit(limit + 50)}>
            显示更多
          </button>
        )}
      </div>
    </Modal>
  );
}

function draftText(payload: Payload) {
  if (payload.kind === "create")
    return [payload.title, payload.notes].filter(Boolean).join("\n");
  if (payload.kind === "update")
    return Object.values(payload.fields)
      .filter((value) => value != null)
      .join("\n");
  if (payload.kind === "recordCreate") return payload.body;
  if (payload.kind === "recordUpdate")
    return String(
      payload.fields.body ?? payload.fields.occurredOn ?? "更新记录",
    );
  return "";
}

export function SyncPanel({
  entries,
  close,
  focus,
}: {
  entries: Pending[];
  close: () => void;
  focus: (id: string) => void;
}) {
  const [discard, setDiscard] = useState<string | null>(null);
  const { items } = useWorkspace();

  function describeRecordFields(
    fields: Extract<Payload, { kind: "recordUpdate" }>["fields"],
  ) {
    return [
      fields.body,
      fields.occurredOn === undefined
        ? undefined
        : "发生日期 " + (fields.occurredOn ?? "未设置"),
      fields.triaged === undefined
        ? undefined
        : fields.triaged
          ? "已整理"
          : "待整理",
      fields.remindOnHome === undefined
        ? undefined
        : fields.remindOnHome
          ? "首页提醒已开启"
          : "首页提醒已关闭",
      fields.links === undefined
        ? undefined
        : fields.links.length
          ? "关联事项 " +
            fields.links
              .map(({ itemId, role }) => {
                const item = items.get(itemId);
                return (
                  (item ? choicePath(item, items) : itemId) +
                  "（" +
                  (role === "related" ? "相关" : "来源") +
                  "）"
                );
              })
              .join("、")
          : "无关联事项",
    ]
      .filter(Boolean)
      .join("\n");
  }

  return (
    <Modal title="本机待同步" close={close}>
      <div className="modal-body">
        {!entries.length && <p>这台设备的修改已同步。</p>}
        {entries.map((entry) => {
          const payload = entry.payload;
          const issue = entry.issue;
          const text = draftText(payload);
          const blocked = issue?.code;
          const issueFields = issue?.conflicts?.fields;
          const rejectIds = new Set(issue?.invalid?.map(({ id }) => id));
          return (
            <section className="sync-entry" key={entry.id}>
              <h3>{text ? text.split("\n")[0].slice(0, 100) : "待同步操作"}</h3>
              <p>{issue?.message ?? "已保存在此设备，等待同步。"}</p>
              {issue?.recordConflict && payload.kind === "recordUpdate" && (
                <div>
                  <dl>
                    <dt>本机内容</dt>
                    <dd>{describeRecordFields(payload.fields)}</dd>
                    <dt>服务器内容</dt>
                    <dd>{describeRecordFields(issue.recordConflict.fields)}</dd>
                  </dl>
                  <button
                    className="button primary"
                    onClick={() =>
                      void workspace.retry(entry, {
                        ...payload,
                        base: {
                          ...payload.base,
                          ...issue.recordConflict!.fields,
                        },
                      })
                    }
                  >
                    保留本机内容
                  </button>
                  <button
                    className="button quiet"
                    onClick={() => {
                      const fields = Object.fromEntries(
                        Object.entries(payload.fields).filter(
                          ([key]) => !(key in issue.recordConflict!.fields),
                        ),
                      );
                      if (Object.keys(fields).length)
                        void workspace.retry(entry, { ...payload, fields });
                      else void workspace.discard(entry);
                    }}
                  >
                    使用服务器内容
                  </button>
                </div>
              )}
              {issueFields && payload.kind === "update" && (
                <>
                  <dl>
                    <dt>本机内容</dt>
                    <dd>{text}</dd>
                    <dt>服务器内容</dt>
                    <dd>
                      {Object.values(issueFields)
                        .map((item) => item ?? "已清除")
                        .join("\n")}
                    </dd>
                  </dl>
                  <button
                    className="button primary"
                    onClick={() =>
                      void workspace.retry(entry, {
                        ...payload,
                        base: { ...payload.base, ...issueFields },
                      })
                    }
                  >
                    保留本机内容
                  </button>
                  <button
                    className="button quiet"
                    onClick={() => {
                      const remaining = Object.fromEntries(
                        Object.entries(payload.fields).filter(
                          ([key]) => !(key in issueFields),
                        ),
                      );
                      if (Object.keys(remaining).length)
                        void workspace.retry(entry, {
                          ...payload,
                          fields: remaining,
                        });
                      else void workspace.discard(entry);
                    }}
                  >
                    使用服务器内容
                  </button>
                </>
              )}
              {blocked === "ACTIVE_DESCENDANTS" &&
                payload.kind === "complete" && (
                  <button
                    className="button quiet"
                    onClick={() => {
                      void workspace.discard(entry);
                      close();
                      focus(payload.id);
                    }}
                  >
                    查看子事项
                  </button>
                )}
              {blocked === "CONFIRM_BRANCH" &&
                (payload.kind === "trash" || payload.kind === "cancel") && (
                  <button
                    className="button primary"
                    onClick={() =>
                      void workspace.retry(entry, { ...payload, branch: true })
                    }
                  >
                    确认处理 {issue?.count} 项
                  </button>
                )}
              {blocked === "REPEAT_CHOICE" &&
                (payload.kind === "trash" || payload.kind === "cancel") && (
                  <>
                    <button
                      className="button quiet"
                      onClick={() =>
                        void workspace.retry(entry, {
                          ...payload,
                          repeatPolicy: "skip",
                        })
                      }
                    >
                      跳过本次
                    </button>
                    <button
                      className="button primary"
                      onClick={() =>
                        void workspace.retry(entry, {
                          ...payload,
                          repeatPolicy: "stop",
                        })
                      }
                    >
                      停止重复
                    </button>
                  </>
                )}
              {blocked === "RESTORE_ANCESTOR" && payload.kind === "restore" && (
                <>
                  <button
                    className="button primary"
                    onClick={() =>
                      void workspace.retry(entry, {
                        ...payload,
                        restorePolicy: "ancestors",
                      })
                    }
                  >
                    恢复必要的上级
                  </button>
                  <button
                    className="button quiet"
                    onClick={() =>
                      void workspace.retry(entry, {
                        ...payload,
                        restorePolicy: "root",
                      })
                    }
                  >
                    移到未安排的根层
                  </button>
                </>
              )}
              {blocked === "RESTORE_REPEAT" && payload.kind === "restore" && (
                <button
                  className="button primary"
                  onClick={() =>
                    void workspace.retry(entry, {
                      ...payload,
                      independent: true,
                    })
                  }
                >
                  恢复为独立事项
                </button>
              )}
              {issue?.invalid && payload.kind === "bulk" && (
                <>
                  <ul>
                    {issue.invalid.map((invalid) => (
                      <li key={invalid.id}>
                        {invalid.title} · {invalid.message}
                      </li>
                    ))}
                  </ul>
                  {!!issue.count && (
                    <button
                      className="button primary"
                      onClick={() =>
                        void workspace.retry(entry, {
                          ...payload,
                          confirmedIds: payload.ids.filter(
                            (id) => !rejectIds.has(id),
                          ),
                        })
                      }
                    >
                      只处理可执行事项
                    </button>
                  )}
                </>
              )}
              {payload.kind === "create" && payload.parentId && issue && (
                <button
                  className="button quiet"
                  onClick={() =>
                    void workspace.retry(entry, {
                      ...payload,
                      parentId: null,
                      attention: "none",
                    })
                  }
                >
                  保存在根层
                </button>
              )}
              {issue &&
                !issueFields &&
                [
                  "WORKSPACE_RESET",
                  "REVISION_CHANGED",
                  "ORDER_CHANGED",
                ].includes(issue.code) && (
                  <button
                    className="button primary"
                    onClick={() => void workspace.retry(entry)}
                  >
                    确认重试
                  </button>
                )}
              {discard === entry.id ? (
                <p>
                  丢弃本机这项修改？
                  <button
                    className="button quiet"
                    onClick={() => setDiscard(null)}
                  >
                    保留
                  </button>
                  <button
                    className="button danger"
                    onClick={() => {
                      void workspace.discard(entry);
                      setDiscard(null);
                    }}
                  >
                    丢弃
                  </button>
                </p>
              ) : (
                <button
                  className="button quiet destructive"
                  onClick={() => setDiscard(entry.id)}
                >
                  丢弃本机修改
                </button>
              )}
            </section>
          );
        })}
      </div>
    </Modal>
  );
}

const feedbackDuration = 4000;

export function Feedback({
  value,
  onUndo,
}: {
  value: { id: number; text: string; undo: boolean; error?: boolean };
  onUndo: () => void;
}) {
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (paused || value.error) return;
    const timer = window.setTimeout(
      () => workspace.dismiss(),
      feedbackDuration,
    );
    return () => clearTimeout(timer);
  }, [value.id, paused, value.error]);
  return (
    <div
      className="feedback"
      onFocus={(event) => setPaused(event.target.matches(":focus-visible"))}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setPaused(false);
      }}
    >
      <span role={value.error ? "alert" : "status"}>{value.text}</span>
      {value.undo && (
        <button type="button" className="button quiet" onClick={onUndo}>
          撤销
        </button>
      )}
      <button
        type="button"
        className="button quiet"
        aria-label="关闭提示"
        onClick={() => workspace.dismiss()}
      >
        关闭
      </button>
      {!paused && !value.error && (
        <span
          className="feedback-countdown"
          style={{ animationDuration: feedbackDuration + "ms" }}
          aria-hidden="true"
        />
      )}
    </div>
  );
}
