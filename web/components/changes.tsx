import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FileCheck } from "lucide-react";
import {
  attentions,
  labels,
  periods,
  type CommandError,
  type CommandResult,
  type Head,
} from "../../shared/model.ts";
import type {
  ChangeEdit,
  ChangeField,
  ChangeSet,
  EditKey,
  EditValue,
} from "../../shared/change-sets.ts";
import { post } from "../api.ts";
import { useChangeReviewSync } from "./change-review-sync.ts";
import { ChangeTimeline } from "./change-timeline.tsx";
import { BranchFilter, choicePath, type ItemChoice } from "./branch-filter.tsx";
import { useResource } from "../resource.ts";
import { useWorkspace, workspace } from "../workspace.ts";
import { Confirm, Modal } from "./primitives.tsx";
import { AgentDocumentButtons } from "./agent-documents.tsx";

const root = "/agent/changes";
type Staged = Omit<ChangeSet, "before"> & {
  groups: {
    id: string;
    title: string;
    reason: string;
    refs: ChangeSet["file"]["refs"];
    required: string[];
    dependsOn: string[];
    risky: boolean;
    error?: string;
    members: {
      index: number;
      kind: string;
      id: string;
      title: string;
      fields: ChangeField[];
    }[];
  }[];
  workspace: Head;
};
const captions: Record<EditKey, string> = {
  title: "标题",
  notes: "备注",
  attention: "安排",
  parentId: "归属",
  plannedDate: "计划日",
  dueDate: "截止日",
  followupDate: "跟进日",
  body: "记录正文",
  occurredOn: "发生日期",
  triaged: "已整理",
  remindOnHome: "在首页提醒",
  role: "关联方式",
  itemId: "关联事项",
  links: "关联事项",
  period: "重复周期",
  interval: "重复间隔",
  endDate: "重复截止",
  beforeId: "排在前面",
  order: "排序方式",
  branch: "整个分支",
  repeatPolicy: "本次重复",
  restorePolicy: "归属恢复",
  independent: "独立恢复",
  subtree: "复制子树",
};
const operations: Record<string, string> = {
  create: "新增事项",
  update: "修改事项",
  move: "调整安排或归属",
  complete: "完成",
  cancel: "取消",
  trash: "移入回收站",
  restore: "恢复事项",
  wait: "等待",
  resume: "解除等待",
  repeat: "修改重复",
  copy: "复制事项",
  recordCreate: "新增记录",
  recordUpdate: "修改记录",
  recordLink: "关联事项",
  recordTrash: "移入回收站",
  recordRestore: "恢复记录",
};

function pollVisible(interval = 4500) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const tick = () => {
      if (!document.hidden) setCount((value) => value + 1);
    };
    const timer = window.setInterval(tick, interval);
    window.addEventListener("focus", tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", tick);
    };
  }, [interval]);
  return count;
}

export function StagedChangeLink({ open }: { open: (id: string) => void }) {
  const tick = pollVisible();
  const state = useWorkspace();
  const data = useResource<{ count: number }>(root, tick + state.revision).data;
  return data?.count ? (
    <button
      type="button"
      className="inbox-entry"
      onClick={() => open("pending")}
    >
      <FileCheck aria-hidden />
      <span>待审阅</span>
      <strong>{data.count}</strong>
    </button>
  ) : null;
}

export function AgentSettings() {
  const command = `planner config --server "${location.origin}"`;
  const commandField = useRef<HTMLInputElement>(null);

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(command);
      workspace.feedback("已复制连接命令");
    } catch {
      commandField.current?.focus();
      commandField.current?.select();
      workspace.feedback("已选中连接命令，可手动复制");
    }
  }

  return (
    <section>
      <h2>Personal Agent</h2>
      <p>在 Agent 所在设备安装同版本 CLI，然后运行：</p>
      <div className="agent-connect-command">
        <input
          ref={commandField}
          aria-label="CLI 连接命令"
          value={command}
          readOnly
        />
        <button type="button" className="button quiet" onClick={copyCommand}>
          复制命令
        </button>
      </div>
      <p>CLI 会先验证连接，再按需提示在终端输入凭证。</p>
      <a
        className="button quiet"
        href="https://github.com/jn12-29/personal-planner/releases"
        target="_blank"
        rel="noreferrer"
      >
        安装 CLI
      </a>
      <a
        className="button quiet"
        href="https://github.com/jn12-29/personal-planner/blob/main/docs/AGENT_GUIDE.md#开始使用"
        target="_blank"
        rel="noreferrer"
      >
        接入指南
      </a>
      <a
        className="button quiet"
        href="/api/agent/overview.md"
        download="overview.md"
      >
        下载工作区概览
      </a>
      <AgentDocumentButtons />
    </section>
  );
}

const enumChoices: Partial<
  Record<EditKey, Array<{ value: string; label: string }>>
> = {
  attention: attentions.map((value) => ({
    value,
    label: labels.attention[value],
  })),
  period: periods.map((value) => ({ value, label: labels.period[value] })),
  role: [
    { value: "related", label: "关联" },
    { value: "source", label: "派生来源" },
  ],
  order: [
    { value: "tree", label: "事项树" },
    { value: "attention", label: "注意力" },
  ],
  repeatPolicy: [
    { value: "skip", label: "跳过本次" },
    { value: "stop", label: "停止重复" },
  ],
  restorePolicy: [
    { value: "ancestors", label: "恢复必要上级" },
    { value: "root", label: "移到根层" },
  ],
};
const flagKeys: EditKey[] = [
  "triaged",
  "remindOnHome",
  "branch",
  "independent",
  "subtree",
];
const dateKeys: EditKey[] = [
  "plannedDate",
  "dueDate",
  "followupDate",
  "occurredOn",
  "endDate",
];
const itemKeys: EditKey[] = ["parentId", "beforeId", "itemId"];

const different = (field: ChangeField) =>
  Array.isArray(field.original)
    ? field.original.length > 0
    : field.original !== field.current;

function RecordLinks({
  value,
  items,
  set,
}: {
  value: Extract<EditValue, unknown[]>;
  items: ReadonlyMap<string, ItemChoice>;
  set: (value: EditValue) => void;
}) {
  const choices = (except?: string) =>
    new Map(
      [...items].filter(
        ([id]) => id === except || !value.some((link) => link.itemId === id),
      ),
    );
  return (
    <div className="change-links">
      {value.map((link, index) => (
        <div className="change-link" key={link.itemId}>
          <BranchFilter
            items={choices(link.itemId)}
            value={link.itemId}
            label={"更换关联事项 " + (index + 1)}
            clearLabel={null}
            change={(itemId) =>
              set(
                value.map((row, i) => (i === index ? { ...row, itemId } : row)),
              )
            }
          />
          <select
            aria-label={"关联角色 " + (index + 1)}
            value={link.role}
            onChange={(event) =>
              set(
                value.map((row, i) =>
                  i === index
                    ? {
                        ...row,
                        role: event.target.value as "related" | "source",
                      }
                    : row,
                ),
              )
            }
          >
            <option value="related">关联</option>
            <option value="source">派生来源</option>
          </select>
          <button
            type="button"
            className="text-button"
            onClick={() => set(value.filter((row) => row !== link))}
          >
            移除此拟议关联
          </button>
        </div>
      ))}
      <BranchFilter
        items={choices()}
        value=""
        label="添加关联事项"
        emptyLabel="添加关联事项"
        clearLabel={null}
        change={(itemId) => set([...value, { itemId, role: "related" }])}
      />
    </div>
  );
}

function Field({
  field,
  edit,
  onEdit,
  onReset,
  error,
  items,
  entityId,
}: {
  field: ChangeField;
  edit?: ChangeEdit;
  onEdit: (value: EditValue, keep?: boolean, confirmedBase?: EditValue) => void;
  onReset: () => void;
  error?: CommandError;
  items: ReadonlyMap<string, ItemChoice>;
  entityId: string;
}) {
  const [editing, setEditing] = useState(false);
  const { key } = field;
  const final = edit
    ? edit.keep
      ? field.current
      : (edit.value ?? null)
    : field.original;
  const text = (value: EditValue) => {
    if (value === null || value === "")
      return key === "parentId" ? "根层" : "无";
    const itemName = (id: string) => {
      const item = items.get(id);
      return item ? choicePath(item, items) : "事项不可用";
    };
    if (Array.isArray(value))
      return value.length
        ? value
            .map(
              ({ itemId, role }) =>
                itemName(itemId) + (role === "source" ? "（派生来源）" : ""),
            )
            .join("、")
        : "无";
    if (itemKeys.includes(key)) return itemName(String(value));
    if (typeof value === "boolean") return value ? "是" : "否";
    return (
      enumChoices[key]?.find((choice) => choice.value === value)?.label ??
      String(value)
    );
  };
  const choices = enumChoices[key];
  const label = captions[key];
  const stringValue = String(final ?? "");
  const set = (value: EditValue) => onEdit(value, false, edit?.confirmedBase);
  const conflict = error?.fieldValues;
  return (
    <div className={"change-field" + (error ? " invalid" : "")}>
      <strong>{label}</strong>
      <div className="change-value">
        <small>当前</small>
        <span>{text(field.current)}</span>
      </div>
      <div className="change-value">
        <small>
          拟应用 {edit && <span className="edited-label">已编辑</span>}
        </small>
        {!editing ? (
          <button
            className="change-edit-button"
            aria-label={"编辑" + label}
            onClick={() => setEditing(true)}
          >
            {text(final)}
          </button>
        ) : flagKeys.includes(key) ? (
          <label>
            <input
              type="checkbox"
              aria-label={label}
              checked={!!final}
              onChange={(event) => set(event.target.checked)}
            />{" "}
            {label}
          </label>
        ) : key === "body" || key === "notes" ? (
          <textarea
            aria-label={label}
            rows={4}
            autoFocus
            value={stringValue}
            onChange={(e) => set(e.target.value)}
          />
        ) : key === "links" ? (
          <RecordLinks
            items={items}
            value={Array.isArray(final) ? final : []}
            set={set}
          />
        ) : itemKeys.includes(key) ? (
          <BranchFilter
            items={new Map([...items].filter(([id]) => id !== entityId))}
            value={stringValue}
            label={label}
            emptyLabel={
              key === "parentId"
                ? "根层"
                : key === "beforeId"
                  ? "末尾"
                  : "选择事项"
            }
            clearLabel={
              key === "parentId"
                ? "移到根层"
                : key === "beforeId"
                  ? "排到末尾"
                  : null
            }
            initiallyOpen
            change={(id) => set(id || null)}
          />
        ) : choices ? (
          <select
            aria-label={label}
            autoFocus
            value={stringValue}
            onChange={(e) => set(e.target.value || null)}
          >
            <option value="">无</option>
            {choices.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
        ) : (
          <input
            aria-label={label}
            autoFocus
            type={
              dateKeys.includes(key)
                ? "date"
                : key === "interval"
                  ? "number"
                  : "text"
            }
            value={stringValue}
            onChange={(e) =>
              set(
                dateKeys.includes(key)
                  ? e.target.value || null
                  : key === "interval"
                    ? e.target.valueAsNumber || e.target.value
                    : e.target.value,
              )
            }
          />
        )}
        {editing && (
          <button className="text-button" onClick={() => setEditing(false)}>
            完成编辑
          </button>
        )}
        {edit && (
          <details>
            <summary>原建议</summary>
            <span>{text(field.original)}</span>
          </details>
        )}
        <div className="change-field-actions">
          {field.canKeep && !edit?.keep && (
            <button className="text-button" onClick={() => onEdit(null, true)}>
              保留当前值
            </button>
          )}
          {edit && (
            <button className="text-button" onClick={onReset}>
              恢复原建议
            </button>
          )}
        </div>
        {error && (
          <div className="field-error" role="alert">
            <p>{error.message}</p>
            {conflict && (
              <>
                <p>
                  生成时 {text(conflict.base ?? null)} · 服务器{" "}
                  {text(conflict.current)} · 拟应用 {text(conflict.proposed)}
                </p>
                <button
                  className="text-button"
                  onClick={() => {
                    onEdit(final, false, conflict.current);
                    setEditing(true);
                  }}
                >
                  以服务器值为基线重审
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function OtherFields({
  edited,
  children,
}: {
  edited: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState<boolean>();
  return (
    <details
      className="change-extra-fields"
      open={open ?? edited}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>其他字段{edited ? " · 已编辑" : ""}</summary>
      {children}
    </details>
  );
}

function ReviewChanges({
  data,
  refresh,
  close,
  openItem,
  openRecord,
}: {
  data: Staged;
  refresh: () => void;
  close: () => void;
  openItem: (id: string) => void;
  openRecord: (id: string) => void;
}) {
  const state = useWorkspace();
  const id = data.file.id;
  const [feedback, setFeedback] = useState<
    CommandResult & { appliedGroups: number }
  >();
  const [discard, setDiscard] = useState(false);
  const [discardError, setDiscardError] = useState("");
  const [filter, setFilter] = useState<
    "all" | "selected" | "ignored" | "edited" | "conflict"
  >("all");
  const stale = data.file.epoch !== data.workspace.epoch;
  const aware =
    data.state === "open" && !feedback && state.epoch === data.file.epoch;
  const sync = useChangeReviewSync({
    id,
    serverDraft: data.draft,
    head: {
      epoch: state.epoch ?? data.workspace.epoch,
      revision: state.revision,
    },
    ready: aware && state.status === "ready",
    open: data.state === "open" && !feedback,
    refresh,
  });
  const {
    draft,
    base,
    change: persisted,
    dirty,
    checking,
    conflict,
    applying,
    uncertain,
    preview,
    problem,
    failure,
  } = sync;
  const desired = useMemo(
    () =>
      new Set(
        draft.selected.flatMap(
          (group) =>
            data.groups.find((value) => value.id === group)?.required ?? [
              group,
            ],
        ),
      ),
    [draft.selected, data.groups],
  );
  const changed = new Set(draft.edits.map((edit) => edit.groupId));
  const requires = (group: Staged["groups"][number]) =>
    preview?.dependencies.find(({ groupId }) => groupId === group.id)
      ?.requires ?? group.dependsOn;
  const hasScheduleEdits = data.file.groups.some(
    (group) =>
      desired.has(group.id) &&
      group.actions.some((action) =>
        action.kind === "update"
          ? Object.keys(action.fields).some((field) =>
              ["plannedDate", "dueDate", "followupDate"].includes(field),
            )
          : !action.kind.startsWith("record"),
      ),
  );

  const proposedItems = useMemo(() => {
    const result = new Map<string, ItemChoice>(state.items);
    for (const group of data.file.groups) {
      group.actions.forEach((action, index) => {
        if (action.kind !== "create") return;
        const values = draft.edits.filter(
          (edit) => edit.groupId === group.id && edit.action === index,
        );
        const title = values.find((edit) => edit.key === "title")?.value;
        const parent = values.find((edit) => edit.key === "parentId");
        result.set(action.id, {
          id: action.id,
          title: typeof title === "string" && title ? title : action.title,
          parentId: parent ? (parent.value as string | null) : action.parentId,
        });
      });
    }
    return result;
  }, [state.items, data.file.groups, draft.edits]);
  const availableItems = useMemo(() => {
    const choices = new Map(state.items as ReadonlyMap<string, ItemChoice>);
    for (const group of data.file.groups) {
      if (desired.has(group.id))
        for (const action of group.actions) {
          if (action.kind === "create")
            choices.set(action.id, proposedItems.get(action.id)!);
        }
    }
    return choices;
  }, [state.items, data.file.groups, desired, proposedItems]);
  function choose(id: string, accept: boolean) {
    const next = accept
      ? [...new Set([...draft.selected, id])]
      : draft.selected.filter(
          (key) =>
            !data.groups
              .find((group) => group.id === key)
              ?.required.includes(id),
        );
    persisted({ ...draft, selected: next });
  }
  function edit(
    groupId: string,
    action: number,
    key: EditKey,
    value?: EditValue,
    keep?: boolean,
    confirmedBase?: EditValue,
  ) {
    const edits = draft.edits.filter(
      (patch) =>
        !(
          patch.groupId === groupId &&
          patch.action === action &&
          patch.key === key
        ),
    );
    if (value !== undefined || keep)
      edits.push({
        groupId,
        action,
        contentId: data.groups.find((g) => g.id === groupId)?.members[action]
          .id,
        key,
        value,
        keep,
        ...(confirmedBase !== undefined && { confirmedBase }),
      });
    persisted({ ...draft, edits });
  }
  async function apply() {
    const result = await sync.apply([...desired]);
    if (result?.applied) {
      setFeedback({ ...result.applied, appliedGroups: result.appliedGroups! });
      if (result.applied.undoId) {
        const url = new URL(location.href);
        url.searchParams.set("changes", result.applied.undoId);
        history.replaceState(null, "", url);
      }
      refresh();
    }
  }
  const sections = Map.groupBy(data.groups, (group) => {
    const source = data.file.groups.find((entry) => entry.id === group.id)!;
    for (const action of source.actions) {
      const target =
        ("parentId" in action && action.parentId) ||
        (action.kind === "recordLink" && action.itemId) ||
        (action.kind === "recordCreate" && action.links[0]?.itemId) ||
        action.id;
      let item = proposedItems.get(target);
      if (item) {
        const seen = new Set<string>();
        while (
          item.parentId &&
          proposedItems.has(item.parentId) &&
          !seen.has(item.id)
        ) {
          seen.add(item.id);
          item = proposedItems.get(item.parentId)!;
        }
        return item.id;
      }
    }
    return "";
  });
  const noChanges = problem?.code === "CHANGE_EMPTY";
  const applicationCount = noChanges
    ? 0
    : (preview?.selected.length ?? desired.size);
  const executedCount =
    feedback?.appliedGroups ?? data.execution?.groups.length;
  const undoId =
    data.state === "undone"
      ? undefined
      : (feedback?.undoId ?? data.execution?.undoId);
  function reviewField(
    groupId: string,
    action: number,
    entityId: string,
    field: ChangeField,
  ) {
    return (
      <Field
        key={field.key}
        field={field}
        items={availableItems}
        entityId={entityId}
        edit={draft.edits.find(
          (value) =>
            value.groupId === groupId &&
            value.action === action &&
            value.key === field.key,
        )}
        error={
          problem?.groupId === groupId &&
          problem?.actionIndex === action &&
          problem?.field === field.key
            ? problem
            : undefined
        }
        onEdit={(value, keep, confirmedBase) =>
          edit(groupId, action, field.key, value, keep, confirmedBase)
        }
        onReset={() => edit(groupId, action, field.key)}
      />
    );
  }
  function sourceLink(ref: ChangeSet["file"]["refs"][number], index: number) {
    const pending =
      ref.revision === 0 &&
      data.groups.find((g) => g.members.some((m) => m.id === ref.id));
    const title = pending
      ? "待审 · " + pending.title
      : ref.type === "item"
        ? (state.items.get(ref.id)?.title ?? "原事项")
        : "原记录";
    function show() {
      if (pending) {
        setFilter("all");
        requestAnimationFrame(() =>
          document
            .getElementById("review-" + pending.id)
            ?.scrollIntoView({ block: "center" }),
        );
      } else if (ref.type === "item") openItem(ref.id);
      else openRecord(ref.id);
    }
    return (
      <button key={index} className="text-button" onClick={show}>
        {title}
      </button>
    );
  }
  const filterMatch = (group: Staged["groups"][number]) =>
    filter === "all" ||
    (filter === "selected" && desired.has(group.id)) ||
    (filter === "ignored" && !desired.has(group.id)) ||
    (filter === "edited" && changed.has(group.id)) ||
    (filter === "conflict" && (problem?.groupId === group.id || !!group.error));
  if (feedback || data.state !== "open")
    return (
      <div className="modal-body">
        <h3>{data.file.title}</h3>
        <p role="status">
          {feedback || data.state === "applied"
            ? "已应用所选变更"
            : data.state === "undone"
              ? "这批变更已撤销"
              : "已放弃变更"}
        </p>
        {executedCount !== undefined && data.state !== "undone" && (
          <p className="muted">应用 {executedCount} 组</p>
        )}
        {undoId && (
          <button
            className="button quiet"
            onClick={async () => {
              if (
                await workspace.enqueue({
                  kind: "agentUndo",
                  targetId: undoId,
                })
              )
                close();
            }}
          >
            撤销这批修改
          </button>
        )}
      </div>
    );

  return (
    <>
      <div className="modal-body change-review" inert={applying || uncertain}>
        {stale && (
          <p className="field-error" role="alert">
            工作区已经恢复。请重新打开待审阅区。
          </p>
        )}
        {conflict && (
          <div className="change-conflict" role="alert">
            另一台设备修改了审阅草稿。本机编辑仍保留。
            <div className="detail-actions">
              <button
                className="button quiet"
                onClick={() => sync.resolve(true)}
              >
                使用服务器草稿
              </button>
              <button
                className="button quiet"
                onClick={() => sync.resolve(false)}
              >
                重新提交本机草稿
              </button>
            </div>
          </div>
        )}
        <div className="view-tools">
          <button
            className="button quiet"
            onClick={() =>
              persisted({
                ...draft,
                selected: data.file.groups.map((group) => group.id),
              })
            }
          >
            全选
          </button>
          <button
            className="button quiet"
            onClick={() => persisted({ ...draft, selected: [] })}
          >
            全不选
          </button>
          <label className="filter-label">
            筛选
            <select
              value={filter}
              onChange={(e) => setFilter(e.target.value as typeof filter)}
            >
              <option value="all">全部</option>
              <option value="selected">待应用</option>
              <option value="ignored">已忽略</option>
              <option value="edited">已编辑</option>
              <option value="conflict">有冲突</option>
            </select>
          </label>
        </div>
        {[...sections].map(
          ([mainline, groups]) =>
            groups.some(filterMatch) && (
              <section key={mainline} className="change-section">
                <div className="field-heading">
                  <h3>{proposedItems.get(mainline)?.title ?? "独立变更"}</h3>
                  <button
                    className="text-button"
                    onClick={() =>
                      persisted({
                        ...draft,
                        selected: [
                          ...new Set([
                            ...draft.selected,
                            ...groups.map((group) => group.id),
                          ]),
                        ],
                      })
                    }
                  >
                    选中本组
                  </button>
                </div>
                {groups.filter(filterMatch).map((group) => (
                  <article
                    key={group.id}
                    id={"review-" + group.id}
                    className={
                      "change-group" + (desired.has(group.id) ? "" : " ignored")
                    }
                  >
                    <header>
                      <label>
                        <input
                          type="checkbox"
                          checked={desired.has(group.id)}
                          onChange={(event) =>
                            choose(group.id, event.target.checked)
                          }
                        />{" "}
                        {group.title}
                      </label>
                      <span className="record-meta">
                        {desired.has(group.id)
                          ? noChanges ||
                            (preview && !preview.selected.includes(group.id))
                            ? "无变更"
                            : "待应用"
                          : "已忽略"}
                        {changed.has(group.id) ? " · 已编辑" : ""}
                        {group.risky ? " · 重大变更" : ""}
                      </span>
                    </header>
                    {group.reason && (
                      <details>
                        <summary>理由</summary>
                        <p>{group.reason}</p>
                      </details>
                    )}
                    {!!group.refs.length && (
                      <details>
                        <summary>查看来源</summary>
                        {group.refs.map(sourceLink)}
                      </details>
                    )}
                    {!!requires(group).length && (
                      <p className="muted">
                        需要同时应用{" "}
                        {requires(group)
                          .map(
                            (dep) =>
                              data.groups.find((value) => value.id === dep)
                                ?.title,
                          )
                          .join("、")}
                      </p>
                    )}
                    {desired.has(group.id) &&
                      !draft.selected.includes(group.id) && (
                        <p className="muted">已因依赖纳入。</p>
                      )}
                    {changed.has(group.id) && (
                      <button
                        className="text-button"
                        onClick={() =>
                          persisted({
                            ...draft,
                            edits: draft.edits.filter(
                              (edit) => edit.groupId !== group.id,
                            ),
                          })
                        }
                      >
                        恢复本组建议
                      </button>
                    )}
                    {group.members.map((member) => (
                      <section key={member.index} className="change-member">
                        <h4>
                          {operations[member.kind] ?? member.kind} ·{" "}
                          {state.items.has(member.id) ? (
                            <button
                              className="text-button"
                              onClick={() => openItem(member.id)}
                            >
                              {member.title}
                            </button>
                          ) : (
                            member.title
                          )}
                        </h4>
                        {member.fields
                          .filter((field) => different(field))
                          .map((field) =>
                            reviewField(
                              group.id,
                              member.index,
                              member.id,
                              field,
                            ),
                          )}
                        {member.fields.some((field) => !different(field)) && (
                          <OtherFields
                            edited={draft.edits.some(
                              (value) =>
                                value.groupId === group.id &&
                                value.action === member.index &&
                                member.fields.some(
                                  (field) =>
                                    field.key === value.key &&
                                    !different(field),
                                ),
                            )}
                          >
                            {member.fields
                              .filter((field) => !different(field))
                              .map((field) =>
                                reviewField(
                                  group.id,
                                  member.index,
                                  member.id,
                                  field,
                                ),
                              )}
                          </OtherFields>
                        )}
                      </section>
                    ))}
                  </article>
                ))}
              </section>
            ),
        )}
        <ChangeTimeline
          preview={preview}
          checking={
            hasScheduleEdits &&
            (!sync.current ||
              (!!preview && preview.baseRevision !== state.revision)) &&
            !uncertain
          }
        />
        {preview && preview.changes.length > 0 && (
          <details className="change-effect">
            <summary>本次所选的实际差异</summary>
            {preview.changes.map((change) => (
              <div key={change.type + change.id}>
                <strong>{change.title}</strong>
                {change.fields.map((field) => (
                  <p key={field.field}>
                    {field.field} · {field.before} → {field.after}
                  </p>
                ))}
              </div>
            ))}
          </details>
        )}
        {problem && !noChanges && (
          <p className="field-error" role="alert">
            {problem.message}
          </p>
        )}
        {discardError && (
          <p className="field-error" role="alert">
            {discardError}
          </p>
        )}
        {failure && !uncertain && (
          <p className="field-error" role="alert">
            {failure.message}
          </p>
        )}
        {failure?.code === "NETWORK" && !uncertain && (
          <button className="button quiet" onClick={sync.retry}>
            重试同步草稿
          </button>
        )}
      </div>
      <footer className="modal-actions change-footer">
        <span role="status">
          应用 {applicationCount} 组 · 未选{" "}
          {data.groups.length - desired.size} 组 · 编辑 {changed.size} 组
          {uncertain && !applying
            ? " · 等待核对提交结果"
            : dirty || checking
              ? " · 等待最新校验"
              : ""}
        </span>
        <button
          className="button quiet"
          disabled={
            !draft.selected.length ||
            applying ||
            uncertain ||
            checking ||
            dirty ||
            conflict
          }
          onClick={() => setDiscard(true)}
        >
          放弃所选
        </button>
        <button
          className="button primary"
          disabled={
            !aware ||
            state.status !== "ready" ||
            applying ||
            (conflict && !uncertain) ||
            (!uncertain && (!desired.size || !!problem))
          }
          onClick={() => void apply()}
        >
          {applying
            ? "正在应用…"
            : uncertain
              ? "核对上次提交"
              : `应用所选变更（${applicationCount}）`}
        </button>
      </footer>
      {discard && (
        <Confirm
          title="放弃所选变更"
          text={
            <p>
              将撤回明确勾选的 {draft.selected.length}{" "}
              组变更。其他变更继续待审。
            </p>
          }
          action="放弃所选"
          close={() => setDiscard(false)}
          confirm={async () => {
            try {
              await post(root + "/groups/discard", {
                epoch: data.workspace.epoch,
                revision: base.revision,
                groups: draft.selected,
                edits: draft.edits.filter((e) =>
                  draft.selected.includes(e.groupId),
                ),
              });
              close();
            } catch (error) {
              setDiscardError((error as Error).message);
              setDiscard(false);
            }
          }}
        />
      )}
    </>
  );
}

export function ChangeReview({
  id,
  close,
  openItem,
  openRecord,
}: {
  id: string;
  close: () => void;
  openItem: (id: string) => void;
  openRecord: (id: string) => void;
}) {
  const tick = pollVisible();
  const state = useWorkspace();
  const resource = useResource<Staged>(
    id === "pending"
      ? root + "/pending"
      : root + "/reviews/" + encodeURIComponent(id),
    tick + state.revision,
  );
  return (
    <Modal title="审阅变更" close={close}>
      {resource.data ? (
        <ReviewChanges
          key={id}
          data={resource.data}
          refresh={resource.retry}
          close={close}
          openItem={openItem}
          openRecord={openRecord}
        />
      ) : (
        <div className="modal-body">
          {resource.error ? (
            <button className="button quiet" onClick={resource.retry}>
              无法打开待审内容，重试
            </button>
          ) : (
            <p role="status">正在读取待审内容…</p>
          )}
        </div>
      )}
    </Modal>
  );
}

export function closeChangeLink() {
  const url = new URL(location.href);
  if (url.searchParams.has("changes")) {
    url.searchParams.delete("changes");
    history.replaceState(null, "", url);
  }
}
