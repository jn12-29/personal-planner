import type { PlannerRecord, recordEditable } from "./records.ts";

export const productName = "Personal Planner";
export const attentions = ["inbox", "now", "next", "later", "none"] as const;
export const lifecycles = ["open", "waiting", "done", "cancelled"] as const;
export const dateFields = ["plannedDate", "dueDate", "followupDate"] as const;
export const periods = ["day", "week", "month", "year"] as const;
export const editableFields = ["title", "notes", ...dateFields] as const;

export type Attention = (typeof attentions)[number];
export type Lifecycle = (typeof lifecycles)[number];
export type DateField = (typeof dateFields)[number];
export type Period = (typeof periods)[number];
export type EditableField = (typeof editableFields)[number];

export interface Recurrence {
  period: Period;
  interval: number;
  endDate: string | null;
}

export interface Series {
  id: string;
  rule: Recurrence;
  anchor: string;
  stoppedAt: string | null;
}

export interface Item {
  id: string;
  parentId: string | null;
  lostParent?: boolean;
  title: string;
  notes: string;
  attention: Attention;
  lifecycle: Lifecycle;
  siblingRank: number;
  attentionRank: number;
  plannedDate: string | null;
  dueDate: string | null;
  followupDate: string | null;
  seriesId: string | null;
  occurrenceKey: string | null;
  recurrence: Recurrence | null;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
  deletedAt: string | null;
  deleteBatchId: string | null;
  revision: number;
}

export type Editable = Pick<Item, EditableField>;
export interface WorkspaceSettings {
  timezone: string | null;
  theme: "system" | "light" | "dark";
}

export interface Patch {
  items: Item[];
  removed: string[];
  settings?: WorkspaceSettings;
  childCounts?: Record<string, ChildCount>;
  records?: PlannerRecord[];
  removedRecords?: string[];
  inboxRecords?: number;
}

export interface ChildCount {
  total: number;
  ended: number;
}

export interface Head {
  revision: number;
  epoch: string;
}

export interface Bootstrap extends Head {
  items: Item[];
  childCounts: Record<string, ChildCount>;
  settings: WorkspaceSettings;
  mode: "development" | "production";
  version: string;
  inboxRecords?: number;
}

export type Changes =
  (Head & { reset: true }) | (Head & Patch & { reset?: false });

export interface CommandResult extends Head {
  patch: Patch;
  undoId: string | null;
  message: string;
  agent?: { summary: string; actionCount: number };
}

export interface AgentActivity {
  id: string;
  at: string;
  summary: string;
  actionCount: number;
  undoable: boolean;
  items: { id: string; title: string }[];
}

export interface CommandError {
  code: string;
  message: string;
  revision?: number;
  conflicts?: { id: string; fields: Partial<Editable>; revision: number };
  invalid?: { id: string; title: string; message: string }[];
  count?: number;
  actionIndex?: number;
  groupId?: string;
  groupTitle?: string;
  field?: string;
  candidates?: {
    id: string;
    title: string;
    path?: string;
    createdAt?: string;
  }[];
  fieldValues?: {
    base: string | number | boolean | null;
    current: string | number | boolean | null;
    proposed: string | number | boolean | null;
  };
  recordConflict?: {
    id: string;
    revision: number;
    fields: Partial<Pick<PlannerRecord, (typeof recordEditable)[number]>>;
  };
}

export type HistoryScope = "done" | "cancelled" | "trash";
export type SearchScope = "active" | "history" | "trash";
export interface ResultRow {
  item: Item;
  path: string;
  batchSize?: number;
}

export interface BackupStatus {
  lastSuccess: string | null;
  lastError: string | null;
  copiedAt: string | null;
}

export const labels = {
  inbox: "随想记",
  attention: {
    inbox: "待整理",
    now: "当前",
    next: "接下来",
    later: "以后",
    none: "未安排",
  },
  lifecycle: {
    open: "未完成",
    waiting: "等待",
    done: "已完成",
    cancelled: "已取消",
  },
  date: { plannedDate: "计划日", dueDate: "截止日", followupDate: "跟进日" },
  period: { day: "天", week: "周", month: "月", year: "年" },
  messages: {
    offline: "暂时无法连接。未同步的修改已保存在此设备。",
    storageFailed: "无法在此设备保存修改。请保留当前页面并重试。",
    conflict: "此事项已在另一台设备修改。请选择要保留的内容。",
    forbidden: "此设备无权访问。请在宿主机检查白名单。",
    missing: "找不到该事项。",
    trash: "该事项已移动到回收站。",
    retry: "未能保存。你的修改仍在，请重试。",
  },
} as const;

export function active(item: Item): boolean {
  return (
    !item.deletedAt &&
    (item.lifecycle === "open" || item.lifecycle === "waiting")
  );
}

export const bySibling = (left: Item, right: Item) =>
  left.siblingRank - right.siblingRank || left.id.localeCompare(right.id);
export const byAttention = (left: Item, right: Item) =>
  left.attentionRank - right.attentionRank || left.id.localeCompare(right.id);

export function itemPath(item: Item, items: ReadonlyMap<string, Item>): Item[] {
  const path: Item[] = [];
  let parentId = item.parentId;
  while (parentId) {
    const parent = items.get(parentId);
    if (!parent) break;
    path.push(parent);
    parentId = parent.parentId;
  }
  return path.reverse();
}

export function uuid(): string {
  // getRandomValues is available on the HTTP Tailnet origin as well as HTTPS.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (value) =>
    value.toString(16).padStart(2, "0"),
  ).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export const recordHeading = (body: string) =>
  Array.from(body.trim().split(/\r?\n/, 1)[0]).slice(0, 96).join("");
