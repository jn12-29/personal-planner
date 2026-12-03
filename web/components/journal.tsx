import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, PanelRight, Pencil } from "lucide-react";
import Markdown from "react-markdown";
import { localDay } from "../../shared/dates.ts";
import { itemPath, recordHeading, type Item } from "../../shared/model.ts";
import type { PlannerRecord } from "../../shared/records.ts";
import { request } from "../api.ts";
import { useResource } from "../resource.ts";
import { useWorkspace, workspace } from "../workspace.ts";
import { BranchFilter, choicePath } from "./branch-filter.tsx";
import { JournalEditor } from "./journal-editor.tsx";
import { Empty, Section, Segmented } from "./primitives.tsx";
import {
  localEdit,
  pendingRecord,
  RecordDateGroups,
  type RecordPage,
  type RecordPreview,
} from "./records.tsx";

const pageSize = 25;
type JournalPage = RecordPage & { linkPaths: Record<string, string> };
type JournalPages = Omit<JournalPage, "total"> & {
  revision: number;
  count: number;
};
type Filters = { q: string; from: string; to: string; item: string };
type Scope = "active" | "inbox";

function useJournalPages(path: string, revision: number) {
  const [count, setCount] = useState(1);
  const [result, setResult] = useState<JournalPages>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [attempt, retry] = useState(0);
  const committed = useRef<JournalPages>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    const previous = committed.current;
    const data: JournalPages =
      previous?.revision === revision
        ? {
            ...previous,
            rows: [...previous.rows],
            linkPaths: { ...previous.linkPaths },
          }
        : { revision, count: 0, rows: [], linkPaths: {}, nextOffset: 0 };
    setLoading(true);
    setError(false);
    async function load() {
      try {
        while (data.count < count && data.nextOffset !== null) {
          const page = await request<JournalPage>(
            path + "&offset=" + data.nextOffset,
            {
              signal: controller.signal,
            },
          );
          data.count++;
          data.rows.push(...page.rows);
          Object.assign(data.linkPaths, page.linkPaths);
          data.nextOffset = page.nextOffset;
        }
        if (!controller.signal.aborted) {
          committed.current = data;
          setResult(data);
        }
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [path, revision, count, attempt]);
  return {
    result,
    loading,
    error,
    more: () => setCount((value) => Math.max(value, (result?.count ?? 0) + 1)),
    retry: () => retry((value) => value + 1),
  };
}

const timeLabel = (at: string, timeZone: string) =>
  new Intl.DateTimeFormat("zh-CN", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(at));
const foldedBody = (body: string) =>
  body.split("\n").slice(0, 9).join("\n").slice(0, 720);

function JournalEntry({
  preview,
  timezone,
  linkPaths,
  open,
  openItem,
}: {
  preview: RecordPreview;
  timezone: string;
  linkPaths: Record<string, string>;
  open: (id: string) => void;
  openItem: (id: string) => void;
}) {
  const state = useWorkspace();
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const resource = useResource<PlannerRecord>(
    preview.truncated && (expanded || editing)
      ? "/records/" + preview.id
      : null,
    state.revision,
  );
  const record = resource.data
    ? localEdit(resource.data, state.pending)
    : preview;
  const ready = !preview.truncated || !!resource.data;
  const snippet = foldedBody(record.body);
  const canExpand = preview.truncated || snippet !== record.body;
  const title = recordHeading(record.body);
  return (
    <article className="journal-entry" data-record-id={record.id}>
      <header className="journal-entry-header">
        <div className="record-meta">
          <time dateTime={record.createdAt}>
            {record.occurredOn
              ? "录入于 " + localDay(new Date(record.createdAt), timezone)
              : timeLabel(record.createdAt, timezone)}
          </time>
          {record.source === "agent" && <span>Agent</span>}
          {!record.triaged && <span>待整理</span>}
          {record.remindOnHome && <span>首页提醒</span>}
          {state.syncing.has(record.id) && <span>待同步</span>}
        </div>
        {!editing && (
          <div className="journal-entry-actions">
            <button
              type="button"
              className="icon-button"
              aria-label={"编辑记录 " + title}
              title="编辑记录"
              onClick={() => setEditing(true)}
            >
              <Pencil size={16} />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label={"查看记录详情 " + title}
              title="查看记录详情"
              onClick={() => open(record.id)}
            >
              <PanelRight size={16} />
            </button>
          </div>
        )}
      </header>
      {editing && ready ? (
        <JournalEditor
          record={record}
          items={state.items}
          linkPaths={linkPaths}
          cancel={() => setEditing(false)}
          saved={() => setEditing(false)}
        />
      ) : (
        <>
          <div className="markdown journal-body">
            <Markdown skipHtml>
              {expanded && ready ? record.body : snippet}
            </Markdown>
          </div>
          {resource.error && (expanded || editing) ? (
            <button
              type="button"
              className="button quiet"
              onClick={resource.retry}
            >
              无法读取全文，重试
            </button>
          ) : !ready && (expanded || editing) ? (
            <span role="status" className="muted">
              正在读取全文…
            </span>
          ) : (
            canExpand && (
              <button
                type="button"
                className="text-button journal-expand"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                <ChevronDown size={15} aria-hidden />
                {expanded ? "收起正文" : "展开全文"}
              </button>
            )
          )}
          {editing && (
            <button
              type="button"
              className="button quiet"
              onClick={() => setEditing(false)}
            >
              取消
            </button>
          )}
          {!!record.links.length && (
            <ul className="journal-links">
              {record.links.map(({ itemId }) => {
                const item = state.items.get(itemId);
                return (
                  <li key={itemId}>
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => openItem(itemId)}
                    >
                      {linkPaths[itemId] ||
                        (item ? choicePath(item, state.items) : "查看关联事项")}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </article>
  );
}

function JournalStream({
  path,
  scope,
  criteria,
  timezone,
  open,
  openItem,
}: {
  path: string;
  scope: Scope;
  criteria: Filters;
  timezone: string;
  open: (id: string) => void;
  openItem: (id: string) => void;
}) {
  const state = useWorkspace();
  const { result, loading, error, more, retry } = useJournalPages(
    path,
    state.revision,
  );
  const loadButton = useRef<HTMLButtonElement>(null);
  const hasMore = result?.nextOffset != null;
  useEffect(() => {
    if (!hasMore || loading || error) return;
    function onScroll() {
      const button = loadButton.current;
      if (
        button?.getClientRects().length &&
        button.getBoundingClientRect().top < window.innerHeight + 260
      )
        more();
    }
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [hasMore, loading, error, more]);

  const linkPaths = result?.linkPaths ?? {};
  const rows = new Map(result?.rows.map((row) => [row.id, row]));
  const term = criteria.q.trim().toLowerCase().normalize("NFC");
  function includesItem(id: string) {
    const item: Item | undefined = state.items.get(id);
    return (
      id === criteria.item ||
      (!!item &&
        itemPath(item, state.items).some(({ id }) => id === criteria.item))
    );
  }
  for (const entry of state.pending) {
    const record = pendingRecord(entry);
    if (!record || rows.has(record.id)) continue;
    if (
      criteria.item &&
      !record.links.some(({ itemId }) => includesItem(itemId))
    )
      continue;
    if (term && !record.body.toLowerCase().normalize("NFC").includes(term))
      continue;
    rows.set(record.id, record);
  }
  const days = new Map<string, RecordPreview[]>();
  for (const value of rows.values()) {
    const record = localEdit(value, state.pending);
    if (record.deletedAt || (scope === "inbox" && record.triaged)) continue;
    const day =
      record.occurredOn ?? localDay(new Date(record.createdAt), timezone);
    if (
      (criteria.from && day < criteria.from) ||
      (criteria.to && day > criteria.to)
    )
      continue;
    const entries = days.get(day) ?? [];
    entries.push(record);
    days.set(day, entries);
  }
  for (const records of days.values())
    records.sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
    );

  return (
    <div className="journal-stream">
      <RecordDateGroups
        days={days}
        scope={scope}
        renderRows={(rows) =>
          rows.map((record) => (
            <JournalEntry
              key={record.id}
              preview={record}
              timezone={timezone}
              linkPaths={linkPaths}
              open={open}
              openItem={openItem}
            />
          ))
        }
      />
      {error ? (
        <button type="button" className="button quiet" onClick={retry}>
          无法读取记录，重试
        </button>
      ) : loading ? (
        <p role="status" className="muted">
          正在读取记录…
        </p>
      ) : (
        !days.size && <Empty>这里暂时没有记录。</Empty>
      )}
      {hasMore && (
        <button
          ref={loadButton}
          type="button"
          className="button quiet journal-load"
          onClick={more}
          disabled={loading || error}
        >
          加载更多记录
        </button>
      )}
    </div>
  );
}

export function Journal({
  scope,
  setScope,
  timezone,
  open,
  openItem,
  inboxCount,
  inboxOpen,
  toggleInbox,
  inboxItems,
}: {
  scope: Scope;
  setScope: (scope: Scope) => void;
  timezone: string;
  open: (id: string) => void;
  openItem: (id: string) => void;
  inboxCount: number;
  inboxOpen: boolean;
  toggleInbox: () => void;
  inboxItems: ReactNode;
}) {
  const state = useWorkspace();
  const [filter, setFilter] = useState<Filters>({
    q: "",
    from: "",
    to: "",
    item: "",
  });
  const [criterion, setCriterion] = useState(filter);
  useEffect(() => {
    const timer = window.setTimeout(
      () => setCriterion(filter),
      filter.q !== criterion.q ? 150 : 0,
    );
    return () => window.clearTimeout(timer);
  }, [filter, criterion.q]);
  const params = new URLSearchParams({
    scope,
    limit: String(pageSize),
    date: "occurrence",
  });
  for (const [key, value] of Object.entries(criterion))
    if (value) params.set(key, value);
  const path = "/records?" + params;
  const stream = (
    <JournalStream
      key={path}
      path={path}
      scope={scope}
      criteria={criterion}
      timezone={timezone}
      open={open}
      openItem={openItem}
    />
  );
  function change(key: keyof Filters, value: string) {
    setFilter((previous) => ({ ...previous, [key]: value }));
  }
  return (
    <div className="journal">
      <JournalEditor
        items={state.items}
        saved={(triaged) => {
          if (triaged) setScope("active");
        }}
      />
      <div className="journal-toolbar">
        <Segmented
          name="随想记视图"
          options={[
            ["active", "全部记录"],
            ["inbox", "待整理"],
          ]}
          active={scope}
          change={setScope}
        />
        <div className="record-filters">
          <input
            aria-label="关键词"
            type="search"
            placeholder="查找记录…"
            value={filter.q}
            onChange={(event) => change("q", event.target.value)}
          />
          <details className="journal-editor-options">
            <summary className="button quiet">筛选</summary>
            <div>
              <label>
                发生起日
                <input
                  type="date"
                  value={filter.from}
                  max={filter.to || undefined}
                  onChange={(event) => change("from", event.target.value)}
                />
              </label>
              <label>
                发生止日
                <input
                  type="date"
                  value={filter.to}
                  min={filter.from || undefined}
                  onChange={(event) => change("to", event.target.value)}
                />
              </label>
              <BranchFilter
                items={state.items}
                onOpen={() => void workspace.loadAll()}
                value={filter.item}
                change={(id) => change("item", id)}
              />
            </div>
          </details>
        </div>
      </div>
      {scope === "inbox" ? (
        <>
          <Section
            title="待整理记录"
            count={inboxCount}
            open={inboxOpen}
            toggle={toggleInbox}
          >
            {stream}
          </Section>
          {inboxItems}
        </>
      ) : (
        stream
      )}
    </div>
  );
}
