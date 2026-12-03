import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import { useSyncExternalStore } from "react";
import type { Envelope, Payload } from "../shared/commands.ts";
import {
  active,
  byAttention,
  bySibling,
  dateFields,
  labels,
  uuid,
  type Bootstrap,
  type Changes,
  type ChildCount,
  type CommandError,
  type CommandResult,
  type Head,
  type Item,
  type Patch,
  type WorkspaceSettings,
} from "../shared/model.ts";
import { post, request, RequestError } from "./api.ts";
import {
  insertionRank,
  rankStep,
  sortedTreeItems,
} from "../shared/tree-order.ts";

export interface Pending {
  id: string;
  payload: Payload;
  head: Head | null;
  request?: Envelope;
  issue?: CommandError;
  draft?: string;
  readyAt: number;
  queuedAt: number;
}
interface Device {
  clientId: string;
  undo: string[];
  redo: string[];
}
interface LocalDatabase extends DBSchema {
  outbox: { key: string; value: Pending };
  preferences: { key: "device"; value: Device };
}
interface WorkspaceView {
  items: ReadonlyMap<string, Item>;
  complete: boolean;
  fullLoad: "idle" | "loading" | "error";
  childCounts: Record<string, ChildCount>;
  inboxRecords: number;
  pending: Pending[];
  syncing: ReadonlySet<string>;
  settings: WorkspaceSettings;
  status: "loading" | "ready" | "offline" | "forbidden";
  storageFailed: boolean;
  revision: number;
  epoch: string | null;
  version: string;
  mode: Bootstrap["mode"];
  feedback: { id: number; text: string; undo: boolean; error?: boolean } | null;
}

function affected(payload: Payload) {
  if (payload.kind === "bulk") return payload.ids;
  if ("id" in payload && payload.id) return [payload.id];
  return [];
}

function optimistic(
  entries: Pending[],
  source: ReadonlyMap<string, Item>,
  counts: Record<string, ChildCount>,
) {
  const items = new Map(source);
  const syncing = new Set<string>();
  for (const entry of entries) {
    if (entry.issue) continue;
    const payload = entry.payload;
    for (const id of affected(payload)) syncing.add(id);
    if (payload.kind === "sortTree") {
      for (const item of sortedTreeItems(
        items.values(),
        payload.parentId,
        payload.rule,
      )) {
        items.set(item.id, item);
        syncing.add(item.id);
      }
    } else if (payload.kind === "create" && !items.has(payload.id)) {
      const at = new Date(entry.queuedAt).toISOString();
      items.set(payload.id, {
        id: payload.id,
        title: payload.title,
        notes: payload.notes ?? "",
        parentId: payload.parentId ?? null,
        attention: payload.attention ?? (payload.parentId ? "none" : "inbox"),
        lifecycle: "open",
        siblingRank: Number.MAX_SAFE_INTEGER,
        attentionRank: Number.MAX_SAFE_INTEGER,
        revision: 0,
        createdAt: at,
        updatedAt: at,
        plannedDate: payload.plannedDate ?? null,
        dueDate: payload.dueDate ?? null,
        followupDate: null,
        recurrence: null,
        occurrenceKey: null,
        seriesId: null,
        endedAt: null,
        deletedAt: null,
        deleteBatchId: null,
      });
    } else if ("id" in payload && payload.id) {
      const item = items.get(payload.id);
      if (!item) continue;
      const at = new Date(entry.queuedAt).toISOString();
      if (payload.kind === "update")
        items.set(item.id, { ...item, ...payload.fields });
      if (payload.kind === "move") {
        const parentId =
          payload.parentId === undefined ? item.parentId : payload.parentId;
        const attention =
          payload.attention ??
          (payload.order !== "tree" &&
          payload.parentId &&
          item.attention === "inbox"
            ? "none"
            : item.attention);
        const moved = { ...item, parentId, attention };
        const order = payload.order;
        if (order) {
          const axis = order === "tree" ? "siblingRank" : "attentionRank";
          const siblings = [...items.values()]
            .filter((other) =>
              order === "tree"
                ? !other.deletedAt && other.parentId === parentId
                : active(other) && other.attention === attention,
            )
            .sort(order === "tree" ? bySibling : byAttention);
          if (payload.beforeId) {
            const list = siblings.filter((other) => other.id !== item.id);
            const index = list.findIndex(
              (other) => other.id === payload.beforeId,
            );
            if (index >= 0)
              moved[axis] = insertionRank(list, axis, index, (other) => {
                items.set(other.id, other);
                syncing.add(other.id);
              });
          } else moved[axis] = (siblings.at(-1)?.[axis] ?? 0) + rankStep;
        }
        items.set(item.id, moved);
      }
      if (payload.kind === "wait" || payload.kind === "resume") {
        items.set(item.id, {
          ...item,
          lifecycle: payload.kind === "wait" ? "waiting" : "open",
        });
      }
      if (
        payload.kind === "complete" ||
        payload.kind === "cancel" ||
        payload.kind === "trash"
      ) {
        // Preflight branch actions stay visible until their acknowledged transaction.
        if (
          counts[item.id]?.total ||
          [...items.values()].some(
            (child) => child.parentId === item.id && !child.deletedAt,
          )
        )
          continue;
        items.set(
          item.id,
          payload.kind === "trash"
            ? { ...item, deletedAt: at }
            : {
                ...item,
                lifecycle: payload.kind === "complete" ? "done" : "cancelled",
                endedAt: at,
              },
        );
      }
    }
  }
  return { items, syncing };
}

class Workspace {
  private db?: IDBPDatabase<LocalDatabase>;
  private device: Device = { clientId: uuid(), undo: [], redo: [] };
  private listeners = new Set<() => void>();
  private serverItems = new Map<string, Item>();
  private entries: Pending[] = [];
  private changesTimer?: number;
  private queueTimer?: number;
  private booted = false;
  private drainActive = false;
  private refreshActive?: Promise<void>;
  private fullRequest?: Promise<boolean>;
  private seenFeedback = 0;
  private current: WorkspaceView = {
    items: new Map(),
    complete: false,
    fullLoad: "idle",
    childCounts: {},
    inboxRecords: 0,
    pending: [],
    syncing: new Set(),
    mode: "development",
    version: "",
    settings: { timezone: null, theme: "system" },
    status: "loading",
    storageFailed: false,
    revision: 0,
    epoch: null,
    feedback: null,
  };

  subscribe = (callback: () => void) => {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  };
  snapshot = () => this.current;
  confirmedItems = (): ReadonlyMap<string, Item> => this.serverItems;

  private publish(changes: Partial<WorkspaceView> = {}) {
    const derived = optimistic(
      this.entries,
      this.serverItems,
      changes.childCounts ?? this.current.childCounts,
    );
    this.current = {
      ...this.current,
      ...changes,
      ...derived,
      pending: [...this.entries],
    };
    for (const listener of this.listeners) listener();
  }

  feedback(text: string, undo = false, error = false) {
    this.publish({ feedback: { id: ++this.seenFeedback, text, undo, error } });
  }

  dismiss() {
    this.publish({ feedback: null });
  }

  private async restoreOutbox() {
    try {
      this.db = await openDB<LocalDatabase>("xu-planner-local", 1, {
        upgrade(db) {
          db.createObjectStore("outbox", { keyPath: "id" });
          db.createObjectStore("preferences");
        },
      });
      this.device = (await this.db.get("preferences", "device")) ?? this.device;
      await this.db.put("preferences", this.device, "device");
      this.entries = (await this.db.getAll("outbox")).sort(
        (a, b) => a.queuedAt - b.queuedAt,
      );
      this.publish();
    } catch {
      this.publish({ storageFailed: true });
    }
  }

  async initialize(full: boolean) {
    if (this.booted) return;
    this.booted = true;
    this.refreshActive = this.fetchCurrent(full, this.restoreOutbox()).finally(
      () => {
        this.refreshActive = undefined;
      },
    );
    await this.refresh();
    const tick = () => {
      clearTimeout(this.changesTimer);
      this.changesTimer = window.setTimeout(
        async () => {
          await this.refresh();
          tick();
        },
        document.hidden ? 25_000 : 5_000,
      );
    };
    tick();
    window.addEventListener("online", () => {
      void this.refresh();
    });
    window.addEventListener("focus", () => {
      void this.refresh();
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) void this.refresh();
      tick();
    });
  }

  async refresh() {
    this.refreshActive ??= this.fetchCurrent().finally(() => {
      this.refreshActive = undefined;
    });
    await this.refreshActive;
    if (
      this.current.status === "ready" &&
      !this.current.settings.timezone &&
      this.db &&
      !this.entries.some(
        (entry) =>
          entry.payload.kind === "settings" && entry.payload.initialize,
      )
    ) {
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      await this.enqueue({ kind: "settings", initialize: true, timezone });
    }
    void this.drain();
  }

  async loadAll() {
    if (this.current.complete) return true;
    this.fullRequest ??= this.expandWorkspace().finally(() => {
      this.fullRequest = undefined;
    });
    return this.fullRequest;
  }

  private async expandWorkspace() {
    this.publish({ fullLoad: "loading" });
    await this.refreshActive;
    if (!this.current.complete && this.current.status !== "forbidden") {
      this.refreshActive = this.fetchCurrent(true).finally(() => {
        this.refreshActive = undefined;
      });
      await this.refresh();
    }
    this.publish({ fullLoad: this.current.complete ? "idle" : "error" });
    return this.current.complete;
  }

  private async fetchCurrent(
    full = this.current.complete,
    local?: Promise<void>,
  ) {
    const current = this.current;
    try {
      if (current.epoch && (!full || current.complete)) {
        const qs = new URLSearchParams({
          since: String(current.revision),
          epoch: current.epoch,
        });
        const update = await request<Changes>("/changes?" + qs);
        if (
          !update.reset &&
          (this.current.complete ||
            !update.items.some(
              (item) =>
                active(item) &&
                item.parentId &&
                !this.serverItems.has(item.parentId),
            ))
        ) {
          if (
            update.epoch === this.current.epoch &&
            update.revision > this.current.revision
          ) {
            this.apply(update, update);
          }
          if (this.current.status !== "ready")
            this.publish({ status: "ready" });
          return;
        }
      }
      let loaded = await request<Bootstrap>(
        full ? "/bootstrap" : "/bootstrap?scope=plan",
      );
      await local;
      // A write can be acknowledged while the snapshot is in transit.
      while (
        loaded.epoch === this.current.epoch &&
        loaded.revision < this.current.revision
      )
        loaded = await request<Bootstrap>(
          full ? "/bootstrap" : "/bootstrap?scope=plan",
        );
      if (!full && this.current.complete) return;
      if (current.epoch && loaded.epoch !== current.epoch) {
        this.device = { ...this.device, undo: [], redo: [] };
        await this.db?.put("preferences", this.device, "device");
      }
      this.serverItems = new Map(loaded.items.map((item) => [item.id, item]));
      this.publish({
        status: "ready",
        complete: full,
        epoch: loaded.epoch,
        revision: loaded.revision,
        settings: loaded.settings,
        version: loaded.version,
        mode: loaded.mode,
        childCounts: loaded.childCounts,
        inboxRecords: loaded.inboxRecords ?? 0,
      });
    } catch (error) {
      await local;
      if (error instanceof RequestError && error.status === 403) {
        this.serverItems.clear();
        this.publish({ status: "forbidden", complete: false, epoch: null });
      } else if (!full || current.complete || !current.epoch) {
        this.publish({ status: "offline" });
      }
    }
  }

  private apply(patch: Patch, head: Head) {
    if (
      head.revision < this.current.revision &&
      head.epoch === this.current.epoch
    )
      return;
    for (const item of patch.items) this.serverItems.set(item.id, item);
    for (const id of patch.removed) this.serverItems.delete(id);
    this.publish({
      epoch: head.epoch,
      revision: head.revision,
      settings: patch.settings ?? this.current.settings,
      inboxRecords: patch.inboxRecords ?? this.current.inboxRecords,
      status: "ready",
      childCounts: patch.childCounts
        ? { ...this.current.childCounts, ...patch.childCounts }
        : this.current.childCounts,
    });
  }

  cacheItems(items: Item[]) {
    let changed = false;
    for (const item of items) {
      if ((this.serverItems.get(item.id)?.revision ?? -1) > item.revision)
        continue;
      if (this.serverItems.get(item.id) === item) continue;
      this.serverItems.set(item.id, item);
      changed = true;
    }
    if (changed) this.publish();
  }

  async enqueue(
    payload: Payload,
    options: { draft?: string; delay?: number } = {},
  ) {
    if (!this.db) {
      this.publish({ storageFailed: true });
      return false;
    }
    const snapshot = this.current;
    const existing = options.draft
      ? this.entries.find(
          (entry) =>
            entry.draft === options.draft && !entry.request && !entry.issue,
        )
      : undefined;
    const now = Date.now();
    if (existing?.payload.kind === "update" && payload.kind === "update") {
      payload = { ...payload, base: existing.payload.base };
    }
    if (!existing && payload.kind === "update" && options.draft) {
      const preceding = this.entries.findLast(
        (entry) => entry.draft === options.draft && !entry.issue,
      );
      if (preceding?.payload.kind === "update") {
        payload = { ...payload, base: preceding.payload.fields };
      }
    }
    const entry: Pending = {
      id: existing?.id ?? uuid(),
      payload,
      head:
        existing?.head ??
        (snapshot.epoch
          ? { epoch: snapshot.epoch, revision: snapshot.revision }
          : null),
      draft: options.draft,
      readyAt: now + (options.delay ?? 0),
      queuedAt: existing?.queuedAt ?? now,
    };
    try {
      await this.db.put("outbox", entry);
      if (existing)
        this.entries = this.entries.map((prior) =>
          prior.id === existing.id ? entry : prior,
        );
      else this.entries.push(entry);
      this.publish({ storageFailed: false });
      void this.drain();
      return true;
    } catch {
      this.publish({ storageFailed: true });
      return false;
    }
  }

  async flushDraft(key: string) {
    const ready = this.entries.find(
      (entry) => entry.draft === key && !entry.request && !entry.issue,
    );
    if (!ready || !this.db) return;
    ready.readyAt = 0;
    await this.db
      .put("outbox", ready)
      .catch(() => this.publish({ storageFailed: true }));
    void this.drain();
  }

  async cancelDraft(key: string) {
    const entry = this.entries.find(
      (record) => record.draft === key && !record.request && !record.issue,
    );
    if (entry) await this.discard(entry);
  }

  async discard(entry: Pending) {
    try {
      await this.db?.delete("outbox", entry.id);
      this.entries = this.entries.filter((record) => record.id !== entry.id);
      this.publish();
      void this.drain();
    } catch {
      this.publish({ storageFailed: true });
    }
  }

  async retry(entry: Pending, payload = entry.payload) {
    if (!this.db) return;
    const head = this.current.epoch
      ? { epoch: this.current.epoch, revision: this.current.revision }
      : null;
    const replacement: Pending = {
      ...entry,
      id: uuid(),
      payload,
      head,
      request: undefined,
      issue: undefined,
      readyAt: 0,
    };
    try {
      const tx = this.db.transaction("outbox", "readwrite");
      await tx.store.delete(entry.id);
      await tx.store.put(replacement);
      await tx.done;
      this.entries = this.entries.map((previous) =>
        previous.id === entry.id ? replacement : previous,
      );
      this.publish();
      void this.refresh();
    } catch {
      this.publish({ storageFailed: true });
    }
  }

  undo(redo = false) {
    const kind = redo ? "redo" : "undo";
    const stack = redo ? this.device.redo : this.device.undo;
    const targetId = stack.at(-1);
    if (
      targetId &&
      !this.entries.some(
        (entry) =>
          entry.payload.kind === kind && entry.payload.targetId === targetId,
      )
    ) {
      void this.enqueue({ kind, targetId });
    }
  }

  async clearLocal() {
    if (!this.db) return false;
    if (this.drainActive) {
      this.feedback("正在提交修改，请稍后清理本机数据。", false, true);
      return false;
    }
    try {
      const device = { clientId: uuid(), undo: [], redo: [] };
      const tx = this.db.transaction(["outbox", "preferences"], "readwrite");
      await tx.objectStore("outbox").clear();
      await tx.objectStore("preferences").put(device, "device");
      await tx.done;
      this.entries = [];
      this.device = device;
      if ("caches" in window) await caches.delete("xu-private-shell-v1");
      this.publish();
      return true;
    } catch {
      this.publish({ storageFailed: true });
      return false;
    }
  }

  private async recordSuccess(
    entry: Pending,
    result: CommandResult,
    previousRevision: number,
  ) {
    if (!this.db) return;
    if (this.current.epoch && this.current.epoch !== result.epoch) {
      entry.issue = {
        code: "WORKSPACE_RESET",
        message: "工作区已恢复。请先检查本机保留的修改。",
      };
      await this.db.put("outbox", entry);
      this.publish();
      return;
    }
    const payload = entry.payload;
    const next = {
      ...this.device,
      undo: [...this.device.undo],
      redo: [...this.device.redo],
    };
    if (result.undoId) {
      if (payload.kind === "undo") {
        next.undo = next.undo.filter((id) => id !== payload.targetId);
        next.redo.push(result.undoId);
      } else if (payload.kind === "redo") {
        next.redo = next.redo.filter((id) => id !== payload.targetId);
        next.undo.push(result.undoId);
      } else {
        next.undo.push(result.undoId);
        next.redo = [];
      }
      next.undo = next.undo.slice(-100);
      next.redo = next.redo.slice(-100);
    }
    const tx = this.db.transaction(["outbox", "preferences"], "readwrite");
    await tx.objectStore("outbox").delete(entry.id);
    await tx.objectStore("preferences").put(next, "device");
    if (result.revision === previousRevision + 1) {
      for (const pending of this.entries) {
        if (
          pending.id !== entry.id &&
          !pending.request &&
          pending.head?.epoch === result.epoch &&
          pending.head.revision === previousRevision
        ) {
          pending.head = { epoch: result.epoch, revision: result.revision };
          await tx.objectStore("outbox").put(pending);
        }
      }
    }
    await tx.done;
    this.device = next;
    this.entries = this.entries.filter((record) => record.id !== entry.id);
    if (result.revision > this.current.revision + 1) await this.fetchCurrent();
    if (result.revision >= this.current.revision)
      this.apply(result.patch, result);
    else this.publish();
    const dateChange =
      payload.kind === "update" &&
      dateFields.some((field) => field in payload.fields);
    if (
      (payload.kind !== "update" || dateChange) &&
      !(payload.kind === "settings" && payload.initialize)
    ) {
      this.feedback(
        dateChange && result.undoId ? "已调整日期" : result.message,
        !!result.undoId && payload.kind !== "undo",
      );
    }
  }

  private async drain() {
    if (
      this.drainActive ||
      !this.db ||
      !this.current.epoch ||
      this.current.status !== "ready"
    )
      return;
    this.drainActive = true;
    clearTimeout(this.queueTimer);
    try {
      while (this.current.status === "ready") {
        const blocked = new Set(
          this.entries
            .filter((entry) => entry.issue)
            .flatMap((entry) => affected(entry.payload)),
        );
        const next = this.entries.find(
          (entry) =>
            !entry.issue &&
            !affected(entry.payload).some((id) => blocked.has(id)) &&
            !(
              entry.payload.kind === "create" &&
              entry.payload.parentId &&
              blocked.has(entry.payload.parentId)
            ),
        );
        if (!next) break;
        if (next.readyAt > Date.now()) {
          this.queueTimer = window.setTimeout(() => {
            void this.drain();
          }, next.readyAt - Date.now());
          break;
        }
        const revision = this.current.revision;
        const epoch = this.current.epoch;
        if (!epoch) break;
        try {
          // The frozen envelope is durable before the first request. A retry can only resend that envelope.
          if (!next.request) {
            next.request = {
              clientId: this.device.clientId,
              commandId: next.id,
              epoch: next.head?.epoch ?? epoch,
              baseRevision: next.head?.revision ?? revision,
              payload: next.payload,
            } as Envelope;
            try {
              await this.db.put("outbox", next);
            } catch (error) {
              next.request = undefined;
              throw error;
            }
          }
          const result = await post<CommandResult>("/commands", next.request);
          await this.recordSuccess(next, result, revision);
        } catch (error) {
          if (
            error instanceof RequestError &&
            [404, 409, 422].includes(error.status)
          ) {
            next.issue = error.info;
            await this.db.put("outbox", next);
            this.publish();
            if (error.status === 409) await this.fetchCurrent();
          } else if (error instanceof RequestError && error.status === 403) {
            this.serverItems.clear();
            this.publish({ status: "forbidden", complete: false, epoch: null });
          } else if (error instanceof RequestError && error.status >= 500) {
            this.feedback(labels.messages.retry, false, true);
            this.queueTimer = window.setTimeout(() => {
              void this.drain();
            }, 5000);
            break;
          } else {
            this.publish({ status: "offline" });
          }
        }
      }
    } catch {
      this.publish({ storageFailed: true });
    } finally {
      this.drainActive = false;
    }
  }
}

export const workspace = new Workspace();
export const useWorkspace = () =>
  useSyncExternalStore(workspace.subscribe, workspace.snapshot);
