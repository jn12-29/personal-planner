import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  CalendarDays,
  ChevronRight,
  CloudUpload,
  History as HistoryIcon,
  House,
  ListTree,
  NotebookPen,
  Plus,
  Search,
  Settings,
} from "lucide-react";
import type { Payload } from "../shared/commands.ts";
import { prettyDate, todayIn } from "../shared/dates.ts";
import {
  active,
  attentions,
  itemPath,
  labels,
  productName,
  uuid,
  type Attention,
  type DateField,
  type Item,
} from "../shared/model.ts";
import { request } from "./api.ts";
import { usePlannerDrag } from "./drag.ts";
import { DateDialog, Detail } from "./components/detail.tsx";
import {
  Feedback,
  ParentPicker,
  SearchPanel,
  SyncPanel,
} from "./components/overlays.tsx";
import { Confirm, Modal } from "./components/primitives.tsx";
import { RecordDetail, RelatedRecords } from "./components/records.tsx";
import {
  AgentSettings,
  ChangeReview,
  StagedChangeLink,
  closeChangeLink,
} from "./components/changes.tsx";
import {
  Row,
  visibleRows,
  type Order,
  type RowActions,
} from "./components/row.tsx";
import { useResource } from "./resource.ts";
import {
  attentionRows,
  branch,
  childrenByParent,
  pathText,
} from "./selectors.ts";
import {
  History,
  Plan,
  Review,
  Schedule,
  SettingsView,
  Tree,
  type RowOptions,
} from "./views.tsx";
import { useWorkspace, workspace } from "./workspace.ts";

const navigation = [
  ["plan", "规划", House],
  ["inbox", labels.inbox, NotebookPen],
  ["tree", "全部事项", ListTree],
  ["schedule", "日程", CalendarDays],
  ["history", "历史", HistoryIcon],
] as const;
type MainView = (typeof navigation)[number][0];
type View = MainView | "settings" | "review";
interface Route {
  view: View;
  item?: string;
  record?: string;
  focus?: string;
  journalPending?: boolean;
}
type Overlay =
  | { kind: "search" | "sync" }
  | { kind: "parent"; items: Item[] }
  | { kind: "date"; item: Item; field?: DateField }
  | { kind: "copy"; item: Item }
  | { kind: "changes"; id: string }
  | {
      kind: "repeat-choice";
      title: string;
      count: number;
      execute: (policy: "skip" | "stop") => void;
    }
  | {
      kind: "confirm";
      title: string;
      text: ReactNode;
      execute: () => void;
      action: string;
      danger?: boolean;
    };

const preferencesKey = "xu-view-preferences";
function loadPreferences(): {
  expanded: string[];
  later: boolean;
  compact: boolean;
  welcomed?: boolean;
} {
  try {
    return (
      JSON.parse(localStorage.getItem(preferencesKey) ?? "null") ?? {
        expanded: [],
        later: false,
        compact: false,
      }
    );
  } catch {
    return { expanded: [], later: false, compact: false };
  }
}
const views: View[] = [...navigation.map(([key]) => key), "settings", "review"];
function readRoute(): Route {
  const query = new URLSearchParams(location.search);
  const view = views.find((value) => value === query.get("view")) ?? "plan";
  return {
    view,
    item: query.get("item") ?? undefined,
    record: query.get("record") ?? undefined,
    focus: query.get("focus") ?? undefined,
    journalPending: view === "inbox" && query.get("filter") === "pending",
  };
}

function WorkspaceLoading({ error }: { error: boolean }) {
  return error ? (
    <button className="button quiet" onClick={() => void workspace.loadAll()}>
      无法读取全部事项，重试
    </button>
  ) : (
    <p className="muted" role="status">
      正在读取全部事项…
    </p>
  );
}

export function App() {
  const state = useWorkspace();
  const [route, setRoute] = useState(readRoute);
  const routeRef = useRef(route);
  const [overlay, setOverlay] = useState<Overlay | null>(() => {
    const id = new URLSearchParams(location.search).get("changes");
    return id ? { kind: "changes", id } : null;
  });
  const [preferences, setPreferences] = useState(loadPreferences);
  const [selected, setSelected] = useState<string[]>([]);
  const selectionAnchor = useRef<string | undefined>(undefined);
  const returnFocus = useRef<HTMLElement | undefined>(undefined);
  const openedFromTrash = useRef<string | undefined>(undefined);
  const scrolls = useRef(new Map<View, number>());
  const [instant, setInstant] = useState(() => new Date());
  const [mobile, setMobile] = useState(
    () => matchMedia("(max-width: 640px)").matches,
  );
  const [pendingVisible, showPending] = useState(false);
  const timeZone =
    state.settings.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = useMemo(() => todayIn(timeZone), [timeZone, instant]);
  const groups = useMemo(() => childrenByParent(state.items), [state.items]);
  const detail = useResource<{
    item: Item;
    path: string;
    ancestors: Pick<Item, "id" | "title">[];
    children: Item[];
    batchSize?: number;
  }>(route.item ? "/items/" + route.item : null, state.revision);
  const activeDetail = route.item
    ? (state.items.get(route.item) ?? detail.data?.item)
    : undefined;

  useEffect(() => {
    void workspace.initialize(routeRef.current.view === "tree");
    const timer = window.setInterval(() => setInstant(new Date()), 15_000);
    const refocus = () => setInstant(new Date());
    window.addEventListener("focus", refocus);
    const screen = matchMedia("(max-width: 640px)");
    const screenChange = () => setMobile(screen.matches);
    screen.addEventListener("change", screenChange);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refocus);
      screen.removeEventListener("change", screenChange);
    };
  }, []);

  const needsAll =
    route.view === "tree" ||
    overlay?.kind === "parent" ||
    overlay?.kind === "changes";
  const workspaceReady = state.epoch !== null;
  useEffect(() => {
    if (needsAll && workspaceReady) void workspace.loadAll();
  }, [needsAll, workspaceReady]);

  useEffect(() => {
    if (detail.data)
      workspace.cacheItems([detail.data.item, ...detail.data.children]);
  }, [detail.data]);

  useEffect(() => {
    if (state.settings.theme === "system")
      delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = state.settings.theme;
  }, [state.settings.theme]);

  const hasPending = state.pending.length > 0;
  useEffect(() => {
    if (!hasPending) {
      showPending(false);
      return;
    }
    const id = window.setTimeout(() => showPending(true), 150);
    return () => clearTimeout(id);
  }, [hasPending]);

  useEffect(() => {
    try {
      localStorage.setItem(preferencesKey, JSON.stringify(preferences));
    } catch {
      // The state remains usable in memory when view preferences cannot persist.
    }
  }, [preferences]);

  function applyRoute(next: Route) {
    const previous = routeRef.current;
    routeRef.current = next;
    if (previous.view !== next.view || previous.focus !== next.focus) {
      scrolls.current.set(previous.view, window.scrollY);
      setSelected([]);
      requestAnimationFrame(() =>
        window.scrollTo(0, scrolls.current.get(next.view) ?? 0),
      );
    }
    setRoute(next);
  }

  useEffect(() => {
    const pop = () => applyRoute(readRoute());
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);

  function navigate(next: Route, replace = false) {
    const params = new URLSearchParams();
    if (next.view !== "plan") params.set("view", next.view);
    if (next.item) params.set("item", next.item);
    if (next.record) params.set("record", next.record);
    if (next.focus) params.set("focus", next.focus);
    if (next.view === "inbox" && next.journalPending)
      params.set("filter", "pending");
    const query = params.toString();
    const url = location.pathname + (query ? "?" + query : "");
    if (replace) history.replaceState(null, "", url);
    else if (url !== location.pathname + location.search)
      history.pushState(null, "", url);
    applyRoute(next);
  }

  function closeDetail() {
    navigate({ ...route, item: undefined, record: undefined }, true);
    requestAnimationFrame(() => {
      if (returnFocus.current?.isConnected)
        returnFocus.current.focus({ preventScroll: true });
      else
        document
          .querySelector<HTMLElement>(".page h1")
          ?.focus({ preventScroll: true });
    });
  }

  useEffect(() => {
    if (
      detail.error &&
      !activeDetail &&
      route.item &&
      state.status === "ready"
    ) {
      workspace.feedback(labels.messages.missing, false, true);
      closeDetail();
    } else if (
      activeDetail?.deletedAt &&
      openedFromTrash.current !== activeDetail.id &&
      !["history", "review"].includes(route.view) &&
      state.status === "ready"
    ) {
      workspace.feedback(labels.messages.trash);
      closeDetail();
    }
  }, [detail.error, activeDetail?.deletedAt, route.item, state.status]);

  useEffect(() => {
    if (mobile && (activeDetail || route.record))
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>(".mobile-focus")?.focus(),
      );
  }, [mobile, activeDetail?.id, route.record]);

  function newFocus() {
    if (route.view !== "plan" && route.view !== "inbox")
      navigate({ view: "plan" });
    requestAnimationFrame(() =>
      document.getElementById("quick-capture")?.focus(),
    );
  }

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented)
        return;
      const input =
        event.target instanceof HTMLElement &&
        event.target.closest("input,textarea,select,[contenteditable]");
      const major = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (major && key === "k") {
        event.preventDefault();
        setOverlay(overlay?.kind === "search" ? null : { kind: "search" });
        return;
      }
      if (event.key === "Escape" && !overlay) {
        if (route.item || route.record) {
          event.preventDefault();
          closeDetail();
        } else if (selected.length) setSelected([]);
      }
      if (input || overlay || event.altKey) return;
      if (key === "n" && !major) {
        event.preventDefault();
        newFocus();
      }
      if (key === "z" && major) {
        event.preventDefault();
        workspace.undo(event.shiftKey);
      }
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [overlay, route, selected.length]);

  function execute(payload: Payload) {
    void workspace.enqueue(payload).then((accepted) => {
      if (!accepted)
        workspace.feedback(labels.messages.storageFailed, false, true);
    });
  }

  function open(item: Item) {
    if (document.activeElement instanceof HTMLElement)
      returnFocus.current = document.activeElement;
    openedFromTrash.current = item.deletedAt ? item.id : undefined;
    workspace.cacheItems([item]);
    navigate({ ...route, item: item.id, record: undefined });
  }

  function openRecord(id: string) {
    if (document.activeElement instanceof HTMLElement)
      returnFocus.current = document.activeElement;
    navigate({ ...route, item: undefined, record: id });
  }

  function openItemId(id: string) {
    const item = state.items.get(id);
    if (item) open(item);
    else
      void request<{ item: Item }>("/items/" + encodeURIComponent(id))
        .then(({ item }) => open(item))
        .catch(() => workspace.feedback(labels.messages.missing, false, true));
  }

  function focus(id: string) {
    setPreferences((value) => ({
      ...value,
      expanded: [...new Set([...value.expanded, id])],
    }));
    navigate({ view: "tree", focus: id });
  }

  function toggle(id: string) {
    const open = !preferences.expanded.includes(id);
    setPreferences((value) => ({
      ...value,
      expanded: open
        ? [...value.expanded, id]
        : value.expanded.filter((key) => key !== id),
    }));
    if (open)
      void request<{ children: Item[] }>("/items/" + id)
        .then((result) => workspace.cacheItems(result.children))
        .catch(() => {});
  }

  function moveFocusAfter(id: string) {
    const rows = visibleRows();
    const index = rows.findIndex((row) => row.dataset.row === id);
    const next = rows[index + 1] ?? rows[index - 1];
    requestAnimationFrame(() => {
      if (next?.isConnected) next.focus({ preventScroll: true });
      else
        document
          .querySelector<HTMLElement>(".page h1")
          ?.focus({ preventScroll: true });
    });
  }

  async function actionBranch(
    item: Item,
    kind: "complete" | "cancel" | "trash",
  ) {
    const count = state.childCounts[item.id];
    const loaded = branch(item.id, groups);
    if (
      item.revision === 0 ||
      count?.total === 0 ||
      (state.complete && !count && !loaded.length) ||
      (kind !== "trash" &&
        (state.complete || (count && count.total === count.ended)))
    )
      return loaded;
    return request<Item[]>("/items/" + item.id + "/descendants");
  }

  async function finish(
    item: Item,
    kind: "complete" | "cancel" | "trash" | "restore",
  ) {
    if (kind === "restore") {
      execute({ kind, id: item.id });
      return;
    }
    const descendants = await actionBranch(item, kind).catch(() => {
      workspace.feedback("无法确认子事项，请重试。", false, true);
      return null;
    });
    if (!descendants) return;
    const live = descendants.filter(active);
    if (kind === "complete" && live.length) {
      setOverlay({
        kind: "confirm",
        title: "还有 " + live.length + " 个未完成事项",
        text: "完成上级前，请先处理未结束的子事项。",
        action: "查看子事项",
        execute: () => focus(item.id),
      });
      return;
    }
    if (
      state.syncing.has(item.id) &&
      state.pending.some(
        (entry) =>
          "id" in entry.payload &&
          entry.payload.id === item.id &&
          entry.payload.kind === kind,
      )
    )
      return;
    const targets =
      kind === "trash" ? descendants : kind === "cancel" ? live : [];
    const count = 1 + targets.length;
    const run = (repeatPolicy?: "skip" | "stop") => {
      execute({ kind, id: item.id, branch: count > 1, repeatPolicy });
      if (route.item === item.id) closeDetail();
      moveFocusAfter(item.id);
    };
    const title = kind === "trash" ? "移入回收站" : "取消整个分支";
    if (
      kind !== "complete" &&
      [item, ...targets].some((record) => active(record) && record.recurrence)
    ) {
      setOverlay({ kind: "repeat-choice", title, count, execute: run });
    } else if (count > 1) {
      setOverlay({
        kind: "confirm",
        title,
        text:
          kind === "trash"
            ? "将 " + count + " 项移入回收站，可恢复。"
            : "将取消 " + count + " 项。记录会保留在历史中。",
        action: kind === "trash" ? "移入回收站" : "取消分支",
        execute: run,
      });
    } else run();
  }

  function inView(item: Item, axis: Order) {
    return axis === "tree"
      ? (groups.get(item.parentId) ?? []).filter(active)
      : attentionRows(state.items, item.attention);
  }

  function drop(
    id: string,
    target: Item,
    axis: Order,
    position: "before" | "into" | "after",
  ) {
    if (id === target.id) return;
    if (axis === "tree" && position === "into") {
      execute({ kind: "move", id, parentId: target.id, order: "tree" });
      return;
    }
    const list = inView(target, axis).filter((item) => item.id !== id);
    const index = list.findIndex((item) => item.id === target.id);
    const beforeId =
      position === "before" ? target.id : (list[index + 1]?.id ?? null);
    execute(
      axis === "tree"
        ? {
            kind: "move",
            id,
            parentId: target.parentId,
            order: "tree",
            beforeId,
          }
        : {
            kind: "move",
            id,
            attention: target.attention,
            order: "attention",
            beforeId,
          },
    );
  }

  usePlannerDrag({
    reorder: (id, targetId, axis, position) => {
      const target = state.items.get(targetId);
      if (target) drop(id, target, axis, position);
    },
    attention: (id, attention) =>
      execute({ kind: "move", id, attention, order: "attention" }),
    date: (id, fields, day) => {
      const item = state.items.get(id);
      if (!item) return;
      const changed = fields.filter((field) => item[field] !== day);
      if (!changed.length) return;
      execute({
        kind: "update",
        id,
        fields: Object.fromEntries(changed.map((field) => [field, day])),
        base: Object.fromEntries(changed.map((field) => [field, item[field]])),
      });
    },
  });

  function order(item: Item, axis: Order, offset: -1 | 1) {
    const list = inView(item, axis);
    const target = list[list.findIndex(({ id }) => item.id === id) + offset];
    if (target) drop(item.id, target, axis, offset === -1 ? "before" : "after");
  }

  function indent(item: Item, out: boolean) {
    const list = inView(item, "tree");
    const target = out
      ? item.parentId
        ? state.items.get(item.parentId)
        : null
      : list[list.findIndex(({ id }) => id === item.id) - 1];
    if (!target) return;
    if (out) drop(item.id, target, "tree", "after");
    else drop(item.id, target, "tree", "into");
  }

  function selectItem(item: Item, modifiers?: { shiftKey: boolean }) {
    const ids = visibleRows(document.querySelector(".page")!).map(
      (row) => row.dataset.row!,
    );
    if (
      modifiers?.shiftKey &&
      selectionAnchor.current &&
      ids.includes(selectionAnchor.current)
    ) {
      const from = ids.indexOf(selectionAnchor.current),
        to = ids.indexOf(item.id);
      setSelected((items) => [
        ...new Set([
          ...items,
          ...ids.slice(Math.min(from, to), Math.max(from, to) + 1),
        ]),
      ]);
    } else {
      setSelected((items) =>
        items.includes(item.id)
          ? items.filter((id) => id !== item.id)
          : [...items, item.id],
      );
      selectionAnchor.current = item.id;
    }
    workspace.cacheItems([item]);
  }

  function permanent(item?: Item, total?: number) {
    const run = (count: number) =>
      setOverlay({
        kind: "confirm",
        title: "永久删除 " + count + " 项？",
        text: "这些记录将无法从回收站恢复。",
        action: "永久删除",
        danger: true,
        execute: () => {
          execute({ kind: "permanent", id: item?.id ?? null });
          if (route.item) closeDetail();
        },
      });
    if (total) run(total);
    else if (item)
      void request<{ batchSize?: number }>("/items/" + item.id)
        .then((found) => run(found.batchSize ?? 1))
        .catch(() =>
          workspace.feedback("无法确认回收站影响数量，请重试。", false, true),
        );
  }

  const actions: RowActions = {
    open,
    focus,
    execute,
    finish,
    order,
    indent,
    permanent,
    select: selectItem,
    parent: (items) => setOverlay({ kind: "parent", items }),
    editDate: (item, field) => setOverlay({ kind: "date", item, field }),
    copy: (item) => setOverlay({ kind: "copy", item }),
  };

  const render = (item: Item, options: RowOptions = {}) => (
    <Row
      key={item.id}
      item={item}
      actions={actions}
      today={today}
      path={options.path ?? pathText(item, state.items)}
      children={groups.get(item.id)}
      progress={state.childCounts[item.id]}
      current={route.item === item.id}
      selecting={selected.length > 0}
      selected={selected.includes(item.id)}
      syncing={state.syncing.has(item.id)}
      {...options}
    />
  );

  const selectedItems = selected
    .map((id) => state.items.get(id))
    .filter((item): item is Item => !!item);
  function applyBatch(action: Extract<Payload, { kind: "bulk" }>["action"]) {
    execute({ kind: "bulk", ids: selected, action });
    setSelected([]);
  }
  async function confirmBatch(kind: "cancel" | "trash") {
    const title = kind === "trash" ? "批量移入回收站" : "批量取消";
    const records = new Map<string, Item>();
    const subtrees = await Promise.all(
      selectedItems.map((item) => actionBranch(item, kind)),
    ).catch(() => {
      workspace.feedback("无法确认子事项，请重试。", false, true);
      return null;
    });
    if (!subtrees) return;
    for (const [index, item] of selectedItems.entries()) {
      records.set(item.id, item);
      for (const child of subtrees[index])
        if (kind === "trash" || active(child)) records.set(child.id, child);
    }
    const count = records.size;
    if (
      [...records.values()].some(
        (record) => active(record) && record.recurrence,
      )
    ) {
      setOverlay({
        kind: "repeat-choice",
        count,
        title,
        execute: (repeatPolicy) =>
          applyBatch({ kind, branch: true, repeatPolicy }),
      });
    } else
      setOverlay({
        kind: "confirm",
        title,
        text: "此操作将影响 " + count + " 项。",
        action: "确认",
        execute: () => applyBatch({ kind, branch: true }),
      });
  }

  const navName =
    navigation.find(([key]) => key === route.view)?.[1] ??
    (route.view === "review" ? "回顾" : "设置");
  const pageTitle =
    route.view === "plan"
      ? "我的规划"
      : route.view === "tree" && route.focus
        ? (state.items.get(route.focus)?.title ?? navName)
        : navName;
  const recordCount =
    state.inboxRecords +
    state.pending.filter(
      ({ payload, issue }) =>
        !issue && payload.kind === "recordCreate" && payload.triaged === false,
    ).length;
  const inbox = attentionRows(state.items, "inbox").length + recordCount;
  const sideLinks = (mobileNav: boolean) =>
    navigation.map(([key, name, Icon]) => (
      <button
        className="nav-link"
        key={key}
        aria-current={
          route.view === key || (key === "history" && route.view === "review")
            ? "page"
            : undefined
        }
        onClick={() => navigate({ view: key })}
        onMouseEnter={
          key === "tree" && state.status === "ready"
            ? () => void workspace.loadAll()
            : undefined
        }
        onFocus={
          key === "tree" && state.status === "ready"
            ? (event) => {
                if (event.currentTarget.matches(":focus-visible"))
                  void workspace.loadAll();
              }
            : undefined
        }
        type="button"
        aria-label={name}
        title={name}
      >
        <Icon />
        <span>{mobileNav && key === "tree" ? "全部" : name}</span>
        {key === "inbox" && inbox > 0 && <small>{inbox}</small>}
      </button>
    ));

  let view: ReactNode;
  if (route.view === "plan" || route.view === "inbox")
    view = (
      <Plan
        key={route.view}
        items={state.items}
        today={today}
        row={render}
        inbox={() => navigate({ view: "inbox", journalPending: true })}
        later={preferences.later}
        setLater={(later) => setPreferences((value) => ({ ...value, later }))}
        inboxOnly={route.view === "inbox"}
        journalPending={!!route.journalPending}
        setJournalPending={(journalPending) =>
          navigate({ ...route, journalPending }, true)
        }
        recordCount={recordCount}
        timezone={timeZone}
        openRecord={openRecord}
        openItem={openItemId}
      />
    );
  else if (route.view === "tree")
    view = !state.complete ? (
      <WorkspaceLoading
        error={state.fullLoad === "error" || state.status === "offline"}
      />
    ) : (
      <Tree
        root={route.focus ? state.items.get(route.focus) : undefined}
        groups={groups}
        counts={state.childCounts}
        expanded={new Set(preferences.expanded)}
        toggle={toggle}
        row={render}
        focus={focus}
        reset={() => navigate({ view: "tree" })}
        sort={(parentId, rule) => execute({ kind: "sortTree", parentId, rule })}
      />
    );
  else if (route.view === "schedule")
    view = (
      <Schedule
        items={state.items}
        today={today}
        row={render}
        timelineOpen={open}
        timelineEdit={(item, field) =>
          setOverlay({ kind: "date", item, field })
        }
      />
    );
  else if (route.view === "history")
    view = (
      <History
        revision={state.revision}
        timezone={timeZone}
        row={render}
        review={() => navigate({ view: "review" })}
        emptyTrash={(count) => permanent(undefined, count)}
        openRecord={openRecord}
        undoAgent={(targetId) => execute({ kind: "agentUndo", targetId })}
        pendingAgentUndos={
          new Set(
            state.pending.flatMap(({ payload, issue }) =>
              !issue && payload.kind === "agentUndo" ? [payload.targetId] : [],
            ),
          )
        }
      />
    );
  else if (route.view === "review")
    view = (
      <Review
        revision={state.revision}
        row={render}
        back={() => navigate({ view: "history" })}
        inbox={() => navigate({ view: "inbox", journalPending: true })}
        openRecord={openRecord}
        items={state.items}
        timezone={timeZone}
      />
    );
  else
    view = (
      <SettingsView
        theme={state.settings.theme}
        timezone={timeZone}
        mode={state.mode}
        version={state.version}
        pending={state.pending.length}
        agentInfo={<AgentSettings />}
      />
    );

  const blocked = state.pending.some((entry) => entry.issue);
  const appIsInert = mobile && !!(activeDetail || route.record);
  const closeOverlay = () => {
    if (overlay?.kind === "changes") closeChangeLink();
    setOverlay(null);
  };

  return (
    <>
      <a className="skip-link" href="#main-content">
        跳到主要内容
      </a>
      <div className={"app " + (preferences.compact ? "compact-sidebar" : "")}>
        <aside className="sidebar" aria-label="侧栏" inert={appIsInert}>
          <button
            className="brand"
            type="button"
            aria-label={productName}
            title="折叠或展开侧栏"
            onClick={() =>
              setPreferences((value) => ({ ...value, compact: !value.compact }))
            }
          >
            <svg className="brand-mark" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M8.5 18V6h4.25a3.75 3.75 0 0 1 0 7.5H8.5" />
            </svg>
            <span className="brand-text">{productName}</span>
          </button>
          <nav className="desktop-navigation" aria-label="主导航">
            {sideLinks(false)}
          </nav>
          <div className="sidebar-bottom">
            <button
              className="nav-link"
              aria-current={route.view === "settings" ? "page" : undefined}
              onClick={() => navigate({ view: "settings" })}
              title="设置"
            >
              <Settings />
              <span>设置</span>
            </button>
            {state.mode === "development" && (
              <div className="environment">开发环境</div>
            )}
          </div>
        </aside>
        <main id="main-content" className="main">
          <header className="topbar" inert={appIsInert}>
            <div className="crumb">
              <span>工作台</span>
              <ChevronRight />
              <strong>{navName}</strong>
            </div>
            <div className="top-actions">
              {pendingVisible && !blocked && state.status === "ready" && (
                <button
                  className="icon-button"
                  aria-label="查看待同步"
                  onClick={() => setOverlay({ kind: "sync" })}
                >
                  <CloudUpload />
                </button>
              )}
              <button
                className="button quiet search-button"
                aria-label="搜索"
                onClick={() => setOverlay({ kind: "search" })}
              >
                <Search />
                <span>搜索</span>
              </button>
              <button
                className="icon-button mobile-settings"
                aria-label="设置"
                onClick={() => navigate({ view: "settings" })}
              >
                <Settings />
              </button>
              <button
                className="button primary top-add"
                aria-label="新建事项"
                onClick={newFocus}
              >
                <Plus />
                <span>新建</span>
              </button>
            </div>
          </header>
          {(state.status === "offline" ||
            state.status === "forbidden" ||
            state.storageFailed ||
            blocked) && (
            <div className="sync-banner" inert={appIsInert}>
              <span role="status">
                {state.status === "forbidden"
                  ? labels.messages.forbidden
                  : state.storageFailed
                    ? labels.messages.storageFailed
                    : state.status === "offline"
                      ? labels.messages.offline
                      : blocked
                        ? "有修改需要处理。"
                        : state.pending.length + " 项待同步"}
              </span>
              {!!state.pending.length && (
                <button
                  className="button quiet"
                  onClick={() => setOverlay({ kind: "sync" })}
                >
                  查看待同步
                </button>
              )}
              {state.status === "offline" && (
                <button
                  className="button quiet"
                  onClick={() => void workspace.refresh()}
                >
                  重试连接
                </button>
              )}
            </div>
          )}
          <div className="main-body">
            <div className="page" inert={appIsInert}>
              <header className="page-heading">
                {route.view === "plan" && (
                  <div className="eyebrow">
                    {prettyDate(today, { weekday: "long" })}
                  </div>
                )}
                <h1 tabIndex={-1}>{pageTitle}</h1>
              </header>
              {state.status === "ready" && route.view === "plan" && (
                <StagedChangeLink
                  open={(id) => {
                    const url = new URL(location.href);
                    url.searchParams.set("changes", id);
                    history.replaceState(null, "", url);
                    setOverlay({ kind: "changes", id });
                  }}
                />
              )}
              {route.view === "plan" &&
                !preferences.welcomed &&
                state.status === "ready" &&
                !state.items.size &&
                !recordCount && (
                  <div className="first-tip">
                    <p>先记下想法，稍后在「{labels.inbox}」整理。</p>
                    <button
                      className="text-button"
                      onClick={() =>
                        setPreferences((value) => ({
                          ...value,
                          welcomed: true,
                        }))
                      }
                    >
                      知道了
                    </button>
                  </div>
                )}
              {state.status === "forbidden" ? (
                <p>{labels.messages.forbidden}</p>
              ) : (
                view
              )}
            </div>
            {activeDetail && state.status !== "forbidden" && (
              <Detail
                key={activeDetail.id}
                item={activeDetail}
                ancestors={
                  detail.data?.ancestors ?? itemPath(activeDetail, state.items)
                }
                path={detail.data?.path ?? pathText(activeDetail, state.items)}
                children={groups.get(activeDetail.id) ?? []}
                today={today}
                actions={actions}
                close={closeDetail}
                syncing={state.syncing.has(activeDetail.id)}
                related={
                  <RelatedRecords
                    item={activeDetail}
                    timezone={timeZone}
                    open={openRecord}
                  />
                }
              />
            )}
            {route.record && state.status !== "forbidden" && (
              <RecordDetail
                key={route.record}
                id={route.record}
                timezone={timeZone}
                close={closeDetail}
                openItem={openItemId}
                openRecord={openRecord}
              />
            )}
          </div>
        </main>
      </div>
      <nav className="mobile-nav" aria-label="移动端主导航" inert={appIsInert}>
        {sideLinks(true)}
      </nav>
      {!!selected.length && (
        <div className="batch-bar" aria-label="批量操作">
          <span>已选 {selected.length} 项</span>
          <button
            className="button quiet"
            onClick={() => {
              const ids = [
                ...new Set(
                  visibleRows(document.querySelector(".page")!).map(
                    (row) => row.dataset.row!,
                  ),
                ),
              ];
              setSelected(ids);
              for (const id of ids) {
                if (!state.items.has(id))
                  void request<{ item: Item }>("/items/" + id)
                    .then(({ item }) => workspace.cacheItems([item]))
                    .catch(() => {});
              }
            }}
          >
            全选可见
          </button>
          {selectedItems.every((item) => !active(item)) ? (
            <button
              className="button quiet"
              onClick={() => applyBatch({ kind: "restore" })}
            >
              恢复
            </button>
          ) : (
            <>
              <select
                aria-label="批量安排"
                value=""
                onChange={(event) =>
                  applyBatch({
                    kind: "move",
                    attention: event.target.value as Attention,
                  })
                }
              >
                <option value="" disabled>
                  安排
                </option>
                {attentions.map((key) => (
                  <option key={key} value={key}>
                    {labels.attention[key]}
                  </option>
                ))}
              </select>
              <button
                className="button quiet"
                onClick={() =>
                  setOverlay({ kind: "parent", items: selectedItems })
                }
              >
                移动到…
              </button>
              <button
                className="button quiet"
                onClick={() => applyBatch({ kind: "complete" })}
              >
                完成
              </button>
              <button
                className="button quiet"
                onClick={() => confirmBatch("cancel")}
              >
                取消事项
              </button>
            </>
          )}
          <button
            className="button quiet destructive"
            onClick={() => confirmBatch("trash")}
          >
            移入回收站
          </button>
          <button className="button quiet" onClick={() => setSelected([])}>
            退出
          </button>
        </div>
      )}
      {state.feedback && (
        <Feedback
          key={state.feedback.id}
          value={state.feedback}
          onUndo={() => workspace.undo()}
        />
      )}
      {overlay?.kind === "search" && (
        <SearchPanel
          close={closeOverlay}
          open={open}
          openRecord={openRecord}
          timezone={timeZone}
          finish={finish}
          revision={state.revision}
        />
      )}
      {overlay?.kind === "sync" && (
        <SyncPanel close={closeOverlay} entries={state.pending} focus={focus} />
      )}
      {overlay?.kind === "date" && (
        <DateDialog
          item={state.items.get(overlay.item.id) ?? overlay.item}
          initial={overlay.field}
          today={today}
          actions={actions}
          close={closeOverlay}
        />
      )}
      {overlay?.kind === "changes" &&
        (state.complete ? (
          <ChangeReview
            id={overlay.id}
            close={closeOverlay}
            openItem={(id) => {
              closeOverlay();
              openItemId(id);
            }}
            openRecord={(id) => {
              closeOverlay();
              openRecord(id);
            }}
          />
        ) : (
          <Modal title="审阅变更" close={closeOverlay}>
            <div className="modal-body">
              <WorkspaceLoading
                error={state.fullLoad === "error" || state.status === "offline"}
              />
            </div>
          </Modal>
        ))}
      {overlay?.kind === "confirm" && (
        <Confirm
          title={overlay.title}
          text={overlay.text}
          action={overlay.action}
          danger={overlay.danger}
          close={closeOverlay}
          confirm={() => {
            const run = overlay.execute;
            closeOverlay();
            run();
          }}
        />
      )}
      {overlay?.kind === "parent" &&
        (state.complete ? (
          (() => {
            const excluded = new Set(
              overlay.items.flatMap((item) => [
                item.id,
                ...branch(item.id, groups).map((child) => child.id),
              ]),
            );
            const candidates = [...state.items.values()].filter(
              (item) =>
                active(item) && !item.recurrence && !excluded.has(item.id),
            );
            return (
              <ParentPicker
                close={closeOverlay}
                items={candidates}
                path={(item) => pathText(item, state.items)}
                choose={(parentId) => {
                  if (overlay.items.length === 1)
                    execute({
                      kind: "move",
                      id: overlay.items[0].id,
                      parentId,
                    });
                  else applyBatch({ kind: "move", parentId });
                  closeOverlay();
                }}
              />
            );
          })()
        ) : (
          <Modal title="移动到…" close={closeOverlay}>
            <div className="modal-body">
              <WorkspaceLoading
                error={state.fullLoad === "error" || state.status === "offline"}
              />
            </div>
          </Modal>
        ))}
      {overlay?.kind === "copy" && (
        <Modal title="复制事项" close={closeOverlay} compact>
          <div className="modal-body">
            <p>副本将放进{labels.inbox}。</p>
            <button
              className="button primary"
              onClick={() => {
                execute({
                  kind: "copy",
                  id: overlay.item.id,
                  newId: uuid(),
                  subtree: false,
                });
                closeOverlay();
              }}
            >
              复制当前事项
            </button>
            {!!(
              state.childCounts[overlay.item.id]?.total ??
              groups.get(overlay.item.id)?.length
            ) && (
              <button
                className="button quiet"
                onClick={() => {
                  execute({
                    kind: "copy",
                    id: overlay.item.id,
                    newId: uuid(),
                    subtree: true,
                  });
                  closeOverlay();
                }}
              >
                连同子事项复制
              </button>
            )}
          </div>
        </Modal>
      )}
      {overlay?.kind === "repeat-choice" && (
        <Modal title={overlay.title} close={closeOverlay} compact>
          <div className="modal-body">
            <p>将影响 {overlay.count} 项。请选择重复事项接下来的安排。</p>
            <div className="button-group">
              <button
                className="button quiet"
                data-dialog-focus
                onClick={closeOverlay}
              >
                返回
              </button>
              <button
                className="button quiet"
                onClick={() => {
                  overlay.execute("skip");
                  closeOverlay();
                }}
              >
                跳过本次
              </button>
              <button
                className="button primary"
                onClick={() => {
                  overlay.execute("stop");
                  closeOverlay();
                }}
              >
                停止重复
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
