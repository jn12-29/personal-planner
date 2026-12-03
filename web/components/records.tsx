import { recordHeading } from "../../shared/model.ts";
import {
  startTransition,
  useEffect,
  useOptimistic,
  useState,
  type ReactNode,
} from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import { localDay, prettyDate } from "../../shared/dates.ts";
import type { Item } from "../../shared/model.ts";
import { labels, uuid } from "../../shared/model.ts";
import type { PlannerRecord, RecordScope } from "../../shared/records.ts";
import { useResource } from "../resource.ts";
import { pathText } from "../selectors.ts";
import { useWorkspace, workspace, type Pending } from "../workspace.ts";
import {
  Capture,
  Confirm,
  Empty,
  SectionToggle,
  Segmented,
} from "./primitives.tsx";
import { BranchFilter } from "./branch-filter.tsx";

type RecordPage = {
  rows: (PlannerRecord & { excerpt?: string })[];
  total: number;
  nextOffset: number | null;
};
export const recordDatePreferencesKey = "xu-record-date-folds";

function RecordDateGroups({
  days,
  scope,
  renderRows,
}: {
  days: ReadonlyMap<string, RecordPage["rows"]>;
  scope: RecordScope;
  renderRows: (records: RecordPage["rows"]) => ReactNode;
}) {
  const [folded, setFolded] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(recordDatePreferencesKey) ?? "[]");
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(recordDatePreferencesKey, JSON.stringify(folded));
    } catch {
      // Keep the current view usable without browser storage.
    }
  }, [folded]);
  const months = Map.groupBy(
    [...days].sort(([a], [b]) => b.localeCompare(a)),
    ([day]) => day.slice(0, 7),
  );

  function toggle(key: string) {
    setFolded((previous) =>
      previous.includes(key)
        ? previous.filter((entry) => entry !== key)
        : [...previous, key],
    );
  }

  return [...months].map(([month, dates]) => {
    const monthKey = scope + ":" + month;
    const monthOpen = !folded.includes(monthKey);
    return (
      <section key={month} className="record-month">
        <h3>
          <SectionToggle open={monthOpen} toggle={() => toggle(monthKey)}>
            {prettyDate(month + "-01", { day: undefined })}
          </SectionToggle>
        </h3>
        <div hidden={!monthOpen}>
          {dates.map(([day, records]) => {
            const dayKey = scope + ":" + day;
            const dayOpen = !folded.includes(dayKey);
            return (
              <section key={day} className="record-day">
                <h4>
                  <SectionToggle open={dayOpen} toggle={() => toggle(dayKey)}>
                    {prettyDate(day, { year: undefined })}
                  </SectionToggle>
                </h4>
                <div hidden={!dayOpen}>{renderRows(records)}</div>
              </section>
            );
          })}
        </div>
      </section>
    );
  });
}

type RecordDetails = PlannerRecord & {
  sources?: {
    id: string;
    type: "item" | "record";
    title?: string;
    status: "current" | "edited" | "unavailable";
  }[];
};

function pendingRecord(entry: Pending): RecordPage["rows"][number] | undefined {
  const value = entry.payload;
  if (value.kind !== "recordCreate") return;
  const at = new Date(entry.queuedAt).toISOString();
  return {
    id: value.id,
    body: value.body,
    occurredOn: value.occurredOn ?? null,
    triaged: value.triaged ?? false,
    remindOnHome: value.remindOnHome ?? false,
    source: "user",
    refs: value.refs ?? [],
    reviewPeriod: value.reviewPeriod ?? null,
    links: value.links ?? [],
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
    revision: 0,
  };
}

function localEdit(record: RecordPage["rows"][number], pending: Pending[]) {
  for (const { payload, issue } of pending) {
    if (issue || !("id" in payload) || payload.id !== record.id) continue;
    if (payload.kind === "recordUpdate")
      record = { ...record, excerpt: undefined, ...payload.fields };
    if (payload.kind === "recordOrganize")
      record = { ...record, triaged: true };
    if (payload.kind === "recordTrash")
      record = { ...record, deletedAt: "pending" };
    if (payload.kind === "recordRestore")
      record = { ...record, deletedAt: null };
  }
  return record;
}

export function Records({
  scope,
  itemId,
  timezone,
  open,
  filters = false,
  empty = true,
}: {
  scope: RecordScope;
  itemId?: string;
  timezone: string;
  open: (id: string) => void;
  filters?: boolean;
  empty?: boolean;
}) {
  const state = useWorkspace();
  const [filter, setFilter] = useState({
    q: "",
    from: "",
    to: "",
    item: itemId ?? "",
  });
  const [offset, setOffset] = useState(0);
  const limit = itemId ? 8 : 25;
  const params = new URLSearchParams({
    scope,
    offset: String(offset),
    limit: String(limit),
  });
  for (const [key, value] of Object.entries(filter))
    if (value) params.set(key, value);
  const resource = useResource<RecordPage>(
    "/records?" + params,
    state.revision,
    filter.q ? 140 : 0,
  );
  const fromServer = resource.data?.rows ?? [];
  const drafts = offset
    ? []
    : state.pending
        .flatMap((entry) => pendingRecord(entry) ?? [])
        .filter((record) => !fromServer.some((row) => row.id === record.id))
        .filter(
          (record) =>
            !filter.item ||
            record.links.some((link) => link.itemId === filter.item),
        );
  const list = [...drafts, ...fromServer]
    .map((r) => localEdit(r, state.pending))
    .filter((record) => {
      if (scope === "trash") return !!record.deletedAt;
      if (record.deletedAt) return false;
      if (scope === "inbox") return !record.triaged;
      if (scope === "home") return record.remindOnHome;
      return true;
    });
  const days = Map.groupBy(list, ({ createdAt }) =>
    localDay(new Date(createdAt), timezone),
  );
  function change(key: keyof typeof filter, value: string) {
    setFilter({ ...filter, [key]: value });
    setOffset(0);
  }
  const renderRows = (records: RecordPage["rows"]) =>
    records.map((record) => (
      <button
        key={record.id}
        className="record-row"
        onClick={() => open(record.id)}
      >
        <span className="record-title">{recordHeading(record.body)}</span>
        {record.body.trim() !== recordHeading(record.body) && (
          <span className="record-excerpt">
            {record.excerpt ?? record.body.trim().slice(0, 180)}
          </span>
        )}
        <span className="record-meta">
          {record.source === "agent" ? "Agent" : "记录"}
          {record.occurredOn && ` · 发生于 ${record.occurredOn}`}
          {scope !== "home" && record.remindOnHome && " · 首页提醒"}
          {state.syncing.has(record.id) && " · 待同步"}
        </span>
      </button>
    ));
  const content = (
    <div className="record-list">
      {filters && (
        <div className="record-filters">
          <label>
            关键词
            <input
              value={filter.q}
              onChange={(e) => change("q", e.target.value)}
              placeholder="查找记录…"
            />
          </label>
          <label>
            录入起日
            <input
              type="date"
              value={filter.from}
              onChange={(e) => change("from", e.target.value)}
            />
          </label>
          <label>
            录入止日
            <input
              type="date"
              value={filter.to}
              onChange={(e) => change("to", e.target.value)}
            />
          </label>
          <BranchFilter
            items={state.items}
            onOpen={() => void workspace.loadAll()}
            value={filter.item}
            change={(id) => change("item", id)}
          />
        </div>
      )}
      {resource.error && (
        <button type="button" className="button quiet" onClick={resource.retry}>
          无法读取记录，重试
        </button>
      )}
      {resource.loading && !list.length && scope !== "home" && (
        <p role="status" className="muted">
          正在读取记录…
        </p>
      )}
      {!list.length && resource.data && empty && (
        <Empty>这里暂时没有记录。</Empty>
      )}
      {scope === "inbox" || filters ? (
        <RecordDateGroups days={days} scope={scope} renderRows={renderRows} />
      ) : (
        [...days].map(([day, records]) => (
          <section key={day} className="record-day">
            <h3>{prettyDate(day)}</h3>
            {renderRows(records)}
          </section>
        ))
      )}
      {(offset > 0 || resource.data?.nextOffset != null) && (
        <div className="pagination">
          <button
            className="button quiet"
            disabled={!offset}
            onClick={() => setOffset(Math.max(0, offset - limit))}
          >
            <ChevronLeft /> 上一页
          </button>
          <button
            className="button quiet"
            disabled={resource.data?.nextOffset == null}
            onClick={() => setOffset(resource.data!.nextOffset!)}
          >
            下一页 <ChevronRight />
          </button>
        </div>
      )}
    </div>
  );
  if (scope !== "home") return content;
  if (!list.length && !offset && !resource.data?.nextOffset && !resource.error)
    return null;
  return (
    <section className="section" aria-labelledby="home-record-reminders">
      <div className="section-heading">
        <h2 id="home-record-reminders">随想提醒</h2>
      </div>
      {content}
    </section>
  );
}

export function InboxRecords({
  inboxRecords,
  inboxItems,
  timezone,
  open,
}: {
  inboxRecords: ReactNode;
  inboxItems: ReactNode;
  timezone: string;
  open: (id: string) => void;
}) {
  const [pane, setPane] = useState<"inbox" | "active">("inbox");
  return (
    <>
      <div className="view-tools">
        <Segmented
          name="随想记视图"
          options={[
            ["inbox", "待整理"],
            ["active", "记录"],
          ]}
          active={pane}
          change={setPane}
        />
      </div>
      {pane === "inbox" ? (
        <>
          {inboxRecords}
          {inboxItems}
        </>
      ) : (
        <Records scope="active" timezone={timezone} open={open} filters />
      )}
    </>
  );
}

export function RelatedRecords({
  item,
  timezone,
  open,
}: {
  item: Item;
  timezone: string;
  open: (id: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  return (
    <section className="detail-section">
      <div className="field-heading">
        <h3>相关记录</h3>
      </div>
      {adding ? (
        <Capture recordFor={item.id} onAdded={() => setAdding(false)} />
      ) : (
        <button className="button quiet" onClick={() => setAdding(true)}>
          记一笔
        </button>
      )}
      <Records
        scope="active"
        itemId={item.id}
        timezone={timezone}
        open={open}
        empty={false}
      />
    </section>
  );
}

export function RecordDetail({
  id,
  timezone,
  close,
  openItem,
  openRecord,
}: {
  id: string;
  timezone: string;
  close: () => void;
  openItem: (id: string) => void;
  openRecord: (id: string) => void;
}) {
  const state = useWorkspace();
  const resource = useResource<RecordDetails>(
    "/records/" + encodeURIComponent(id),
    state.revision,
  );
  const pending = state.pending.find(
    (entry) => entry.payload.kind === "recordCreate" && entry.payload.id === id,
  );
  const fetched = resource.data ?? (pending && pendingRecord(pending));
  const record = fetched && localEdit(fetched, state.pending);
  const [reminder, setReminder] = useOptimistic(record?.remindOnHome ?? false);
  const [edit, setEdit] = useState<{
    body: string;
    occurredOn: string;
    original: PlannerRecord;
  }>();
  const [link, setLink] = useState("");
  const [derive, setDerive] = useState<string>();
  const [parent, setParent] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [copySource, setCopySource] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const choices = link.trim()
    ? [...state.items.values()]
        .filter(
          (item) =>
            !item.deletedAt &&
            (item.title + " " + pathText(item, state.items))
              .toLowerCase()
              .includes(link.trim().toLowerCase()),
        )
        .slice(0, 12)
    : [];
  async function send(payload: Parameters<typeof workspace.enqueue>[0]) {
    setSaving(true);
    const ok = await workspace.enqueue(payload);
    setSaving(false);
    setError(ok ? "" : labels.messages.storageFailed);
    return ok;
  }
  return (
    <aside className="inspector" aria-label="记录详情">
      <header className="inspector-header">
        <h2 className="detail-heading">记录</h2>
        <button
          className="icon-button mobile-focus"
          aria-label="关闭记录"
          onClick={close}
        >
          <X />
        </button>
      </header>
      {!record &&
        (resource.error ? (
          <button className="button quiet" onClick={resource.retry}>
            找不到该记录，重试
          </button>
        ) : (
          <p role="status">正在读取记录…</p>
        ))}
      {record && (
        <>
          <p className="record-meta">
            {record.source === "agent" ? "Agent 生成" : "录入"} ·{" "}
            {localDay(new Date(record.createdAt), timezone)}
            {record.occurredOn && " · 发生于 " + record.occurredOn}
            {record.reviewPeriod &&
              ` · 回顾 ${record.reviewPeriod.from} 至 ${record.reviewPeriod.to}`}
            {state.syncing.has(id) && " · 待同步"}
          </p>
          <section className="detail-section">
            {edit ? (
              <form
                onSubmit={async (event) => {
                  event.preventDefault();
                  if (!edit.body.trim() || edit.body.length > 100_000) {
                    setError("请输入 1 至 100,000 个字符。");
                    return;
                  }
                  const fields = {
                    body: edit.body,
                    occurredOn: edit.occurredOn || null,
                  };
                  const base = {
                    body: edit.original.body,
                    occurredOn: edit.original.occurredOn,
                  };
                  if (await send({ kind: "recordUpdate", id, fields, base }))
                    setEdit(undefined);
                }}
              >
                <label className="form-label">
                  正文
                  <textarea
                    data-dialog-focus
                    rows={9}
                    value={edit.body}
                    onChange={(event) =>
                      setEdit({ ...edit, body: event.target.value })
                    }
                  />
                </label>
                <label className="form-label">
                  发生日期
                  <input
                    type="date"
                    value={edit.occurredOn}
                    onChange={(event) =>
                      setEdit({ ...edit, occurredOn: event.target.value })
                    }
                  />
                </label>
                <div className="detail-actions">
                  <button className="button primary" disabled={saving}>
                    保存
                  </button>
                  <button
                    type="button"
                    className="button quiet"
                    onClick={() => setEdit(undefined)}
                  >
                    取消
                  </button>
                </div>
              </form>
            ) : (
              <>
                <div className="markdown record-body">
                  <ReactMarkdown skipHtml>{record.body}</ReactMarkdown>
                </div>
                {!record.deletedAt && (
                  <div className="detail-actions">
                    <button
                      className="button quiet"
                      onClick={() =>
                        setEdit({
                          body: record.body,
                          occurredOn: record.occurredOn ?? "",
                          original: record,
                        })
                      }
                    >
                      编辑
                    </button>
                    <button
                      className="button quiet"
                      onClick={async () => {
                        try {
                          if (navigator.clipboard) {
                            await navigator.clipboard.writeText(record.body);
                            workspace.feedback("已复制 Markdown");
                            return;
                          }
                        } catch {
                          // The raw text stays selectable if clipboard access is denied.
                        }
                        setCopySource(true);
                      }}
                    >
                      复制 Markdown
                    </button>
                  </div>
                )}
                {copySource && (
                  <label className="form-label">
                    已选中 Markdown 原文，可直接复制
                    <textarea
                      readOnly
                      autoFocus
                      rows={8}
                      value={record.body}
                      onFocus={(event) => event.currentTarget.select()}
                    />
                  </label>
                )}
              </>
            )}
          </section>
          {!record.deletedAt && (
            <label className="record-reminder-choice">
              <input
                type="checkbox"
                checked={reminder}
                disabled={saving}
                onChange={(event) => {
                  const remindOnHome = event.target.checked;
                  startTransition(async () => {
                    setReminder(remindOnHome);
                    await send({
                      kind: "recordUpdate",
                      id,
                      fields: { remindOnHome },
                      base: { remindOnHome: record.remindOnHome },
                    });
                  });
                }}
              />
              在首页提醒
            </label>
          )}
          {!!resource.data?.sources?.length && (
            <section className="detail-section">
              <h3>来源</h3>
              {resource.data.sources.map((source) => (
                <div className="record-link" key={source.type + source.id}>
                  {source.status === "unavailable" ? (
                    <span>来源已不可用</span>
                  ) : (
                    <button
                      className="text-button"
                      onClick={() =>
                        source.type === "item"
                          ? openItem(source.id)
                          : openRecord(source.id)
                      }
                    >
                      {source.title}
                    </button>
                  )}
                  {source.status === "edited" && (
                    <span className="muted">来源已编辑</span>
                  )}
                </div>
              ))}
            </section>
          )}
          {!record.deletedAt ? (
            <section className="detail-section">
              <h3>关联事项</h3>
              {record.links.map(({ itemId, role }) => (
                <div className="record-link" key={itemId}>
                  <button
                    className="text-button"
                    onClick={() => openItem(itemId)}
                  >
                    {state.items.get(itemId)?.title ?? "查看关联事项"}
                  </button>
                  {role === "source" && <span className="muted">派生</span>}
                  <button
                    className="button quiet"
                    onClick={() =>
                      void send({ kind: "recordLink", id, itemId, role: null })
                    }
                  >
                    清除关联
                  </button>
                </div>
              ))}
              <label className="form-label">
                关联已有事项
                <input
                  value={link}
                  placeholder="搜索事项…"
                  onFocus={() => void workspace.loadAll()}
                  onChange={(e) => setLink(e.target.value)}
                />
              </label>
              {choices.map((item) => (
                <button
                  key={item.id}
                  className="search-pick"
                  onClick={async () => {
                    if (
                      await send({
                        kind: "recordOrganize",
                        id,
                        create: [],
                        links: [{ itemId: item.id, role: "related" }],
                      })
                    )
                      setLink("");
                  }}
                >
                  {item.title}
                  <small>{pathText(item, state.items)}</small>
                </button>
              ))}
              {derive !== undefined && (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const titles = derive
                      .split("\n")
                      .map((line) => line.trim())
                      .filter(Boolean);
                    if (!titles.length || titles.length > 30) {
                      setError("请输入 1 至 30 行事项标题。");
                      return;
                    }
                    if (
                      await send({
                        kind: "recordOrganize",
                        id,
                        links: [],
                        create: titles.map((title) => ({
                          kind: "create",
                          id: uuid(),
                          title,
                          parentId: parent || null,
                          attention: parent ? "none" : "next",
                        })),
                      })
                    )
                      setDerive(undefined);
                  }}
                >
                  <label className="form-label">
                    事项标题（每行一项）
                    <textarea
                      rows={4}
                      value={derive}
                      onChange={(e) => setDerive(e.target.value)}
                    />
                  </label>
                  <label className="form-label">
                    归属
                    <select
                      value={parent}
                      onChange={(e) => setParent(e.target.value)}
                    >
                      <option value="">根层</option>
                      {[...state.items.values()]
                        .filter(
                          (i) =>
                            !i.parentId &&
                            !i.deletedAt &&
                            !i.endedAt &&
                            !i.recurrence,
                        )
                        .map((i) => (
                          <option key={i.id} value={i.id}>
                            {i.title}
                          </option>
                        ))}
                    </select>
                  </label>
                  <div className="detail-actions">
                    <button className="button primary" disabled={saving}>
                      创建并关联
                    </button>
                    <button
                      type="button"
                      className="button quiet"
                      onClick={() => setDerive(undefined)}
                    >
                      取消
                    </button>
                  </div>
                </form>
              )}
              <div className="detail-actions">
                {derive === undefined && (
                  <button
                    className="button quiet"
                    onClick={() => {
                      void workspace.loadAll();
                      setDerive(recordHeading(record.body));
                    }}
                  >
                    拆成事项
                  </button>
                )}
                {!record.triaged && (
                  <button
                    className="button quiet"
                    onClick={() =>
                      void send({
                        kind: "recordOrganize",
                        id,
                        create: [],
                        links: [],
                      })
                    }
                  >
                    标为已整理
                  </button>
                )}
              </div>
            </section>
          ) : null}
          <footer className="detail-footer">
            {record.deletedAt ? (
              <>
                <button
                  className="button quiet"
                  onClick={() => void send({ kind: "recordRestore", id })}
                >
                  恢复
                </button>
                <button
                  className="button quiet destructive"
                  onClick={() => setDeleting(true)}
                >
                  永久删除
                </button>
              </>
            ) : (
              <button
                className="button quiet destructive"
                onClick={async () => {
                  if (await send({ kind: "recordTrash", id })) close();
                }}
              >
                移入回收站
              </button>
            )}
          </footer>
          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
          {deleting && (
            <Confirm
              title="永久删除记录"
              text={<p>这条记录将无法从回收站恢复。</p>}
              action="永久删除"
              danger
              close={() => setDeleting(false)}
              confirm={async () => {
                if (await send({ kind: "recordPermanent", id })) close();
                setDeleting(false);
              }}
            />
          )}
        </>
      )}
    </aside>
  );
}
