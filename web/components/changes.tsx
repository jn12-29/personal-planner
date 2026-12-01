import { useEffect, useMemo, useState, type ReactNode } from "react";
import { FileCheck } from "lucide-react";
import {
  attentions,
  itemPath,
  labels,
  periods,
  uuid,
  type CommandResult,
  type Head,
} from "../../shared/model.ts";
import type {
  ChangeDifference,
  ChangeDraft,
  ChangeEdit,
  ChangeField,
  ChangeSelection,
  ChangeSet,
  EditKey,
  EditValue,
} from "../../shared/change-sets.ts";
import { post, RequestError, request } from "../api.ts";
import { useResource } from "../resource.ts";
import { useWorkspace, workspace } from "../workspace.ts";
import { Confirm, Modal } from "./primitives.tsx";

const root = "/agent/v1/changes";
type Staged = Omit<ChangeSet, "before"> & {
  groups: {
    id: string;
    title: string;
    reason: string;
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
type Preview = CommandResult & {
  selected: string[];
  required: string[];
  changes: ChangeDifference[];
  draftRevision: number;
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
  role: "关联方式",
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
  const data = useResource<{ id: string; title: string } | null>(
    root + "/current",
    tick + state.revision,
  ).data;
  return data ? (
    <button type="button" className="inbox-entry" onClick={() => open(data.id)}>
      <FileCheck aria-hidden />
      <span>审阅变更文件</span>
      <strong>{data.title}</strong>
    </button>
  ) : null;
}

export function AgentSettings() {
  return (
    <section>
      <h2>Personal Agent</h2>
      <p>
        连接地址 <code>{location.origin}</code>
      </p>
      <p>
        在 Agent 所在设备安装 CLI，运行{" "}
        <code>planner config set server {location.origin}</code>，再用{" "}
        <code>planner --help</code> 查看操作。
      </p>
      <a
        className="button quiet"
        href="/api/agent/v1/memory.md"
        download="memory.md"
      >
        下载 memory.md
      </a>
    </section>
  );
}

function similar(a: ChangeDraft, b: ChangeDraft) {
  return (
    JSON.stringify([a.selected, a.edits]) ===
    JSON.stringify([b.selected, b.edits])
  );
}
const draftKey = (id: string) => "planner-change-draft:" + id;
function readDraft(set: Staged): ChangeDraft {
  try {
    const saved = localStorage.getItem(draftKey(set.file.id));
    return saved ? (JSON.parse(saved) as ChangeDraft) : set.draft;
  } catch {
    return set.draft;
  }
}
function persist(id: string, draft?: ChangeDraft) {
  try {
    if (draft) localStorage.setItem(draftKey(id), JSON.stringify(draft));
    else localStorage.removeItem(draftKey(id));
    return true;
  } catch {
    return false;
  }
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
const flagKeys: EditKey[] = ["triaged", "branch", "independent", "subtree"];
const dateKeys: EditKey[] = [
  "plannedDate",
  "dueDate",
  "followupDate",
  "occurredOn",
  "endDate",
];
const itemKeys: EditKey[] = ["parentId", "beforeId"];

function Field({
  field,
  edit,
  onEdit,
  onReset,
  error,
}: {
  field: ChangeField;
  edit?: ChangeEdit;
  onEdit: (value: EditValue, keep?: boolean) => void;
  onReset: () => void;
  error?: string;
}) {
  const state = useWorkspace();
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
    if (itemKeys.includes(key))
      return state.items.get(String(value))?.title ?? String(value);
    if (typeof value === "boolean") return value ? "是" : "否";
    return (
      enumChoices[key]?.find((choice) => choice.value === value)?.label ??
      String(value)
    );
  };
  const choices = enumChoices[key];
  const label = captions[key];
  const stringValue = String(final ?? "");
  const set = (value: EditValue) => onEdit(value);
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
        ) : itemKeys.includes(key) ? (
          <select
            aria-label={label}
            autoFocus
            value={stringValue}
            onChange={(e) => set(e.target.value || null)}
          >
            <option value="">{key === "parentId" ? "根层" : "末尾"}</option>
            {final && !state.items.has(stringValue) && (
              <option value={stringValue}>{stringValue}</option>
            )}
            {[...state.items.values()]
              .filter((item) => !item.deletedAt && !item.endedAt)
              .map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                </option>
              ))}
          </select>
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
          <p className="field-error" role="alert">
            {error}
          </p>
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
  const path = root + "/" + id;
  const [base, setBase] = useState(data.draft);
  const [draft, setDraft] = useState(() => readDraft(data));
  const [saving, setSaving] = useState(false);
  const [draftError, setDraftError] = useState("");
  const [conflict, setConflict] = useState(
    () => readDraft(data).revision !== data.draft.revision,
  );
  const [saveFailed, setSaveFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [preview, setPreview] = useState<{
    identity: ChangeSelection;
    result: Preview;
  }>();
  const [problem, setProblem] = useState<RequestError>();
  const [applying, setApplying] = useState(false);
  const [feedback, setFeedback] = useState<
    CommandResult & { appliedGroups: number }
  >();
  const [discard, setDiscard] = useState(false);
  const [filter, setFilter] = useState<
    "all" | "selected" | "ignored" | "edited" | "conflict"
  >("all");
  const client = useState(uuid)[0];
  const dirty = !similar(draft, base);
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
  const stale = data.file.epoch !== data.workspace.epoch;
  const aware =
    data.state === "open" && !feedback && state.epoch === data.file.epoch;
  const persisted = (next: ChangeDraft) => {
    setDraft(next);
    setSaveFailed(false);
    if (!persist(id, next))
      setDraftError("本机无法保存更改，保持页面开启直到同步。");
  };

  useEffect(() => {
    if (data.draft.revision <= base.revision || saving) return;
    if (dirty || draft.revision !== base.revision) {
      setConflict(true);
      return;
    }
    setBase(data.draft);
    setDraft(data.draft);
    persist(id);
  }, [data.draft, base.revision, dirty, draft.revision, id, saving]);

  useEffect(() => {
    if (
      !aware ||
      !dirty ||
      saving ||
      conflict ||
      saveFailed ||
      state.status !== "ready"
    )
      return;
    const timer = window.setTimeout(() => {
      setSaving(true);
      setDraftError("");
      void post<ChangeDraft>(path + "/draft", {
        ...draft,
        revision: base.revision,
      })
        .then((saved) => {
          setBase(saved);
          setDraft((latest) => {
            const next = { ...latest, revision: saved.revision };
            if (similar(next, saved)) persist(id);
            else persist(id, next);
            return next;
          });
          refresh();
        })
        .catch((error) => {
          if (
            error instanceof RequestError &&
            error.info.code === "DRAFT_CHANGED"
          ) {
            setConflict(true);
            refresh();
          } else {
            setDraftError((error as Error).message);
            setSaveFailed(true);
          }
        })
        .finally(() => setSaving(false));
    }, 240);
    return () => clearTimeout(timer);
  }, [
    aware,
    base.revision,
    conflict,
    dirty,
    draft,
    id,
    path,
    refresh,
    saveFailed,
    saving,
    state.status,
  ]);

  useEffect(() => {
    setPreview(undefined);
    setProblem(undefined);
    if (
      !aware ||
      dirty ||
      saving ||
      conflict ||
      !base.selected.length ||
      !state.epoch ||
      state.status !== "ready"
    )
      return;
    const controller = new AbortController();
    const identity = {
      selected: base.selected,
      clientId: client,
      commandId: uuid(),
      epoch: state.epoch,
      baseRevision: state.revision,
      draftRevision: base.revision,
    };
    void request<Preview>(path + "/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(identity),
      signal: controller.signal,
    })
      .then((result) => {
        if (!controller.signal.aborted) setPreview({ identity, result });
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setProblem(
            error instanceof RequestError
              ? error
              : new RequestError(503, {
                  code: "NETWORK",
                  message: "预览连接中断。",
                }),
          );
      });
    return () => controller.abort();
  }, [
    attempt,
    aware,
    base,
    client,
    conflict,
    dirty,
    path,
    saving,
    state.epoch,
    state.revision,
    state.status,
  ]);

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
      edits.push({ groupId, action, key, value, keep });
    persisted({ ...draft, edits });
  }
  async function apply() {
    if (!preview || dirty || saving || applying) return;
    setApplying(true);
    try {
      const outcome = await post<CommandResult>(
        path + "/apply",
        preview.identity,
      );
      setFeedback({
        ...outcome,
        appliedGroups: preview.result.selected.length,
      });
      persist(id);
      void workspace.refresh();
      refresh();
    } catch (error) {
      if (error instanceof RequestError) setProblem(error);
      else setDraftError((error as Error).message);
      await workspace.refresh();
    } finally {
      setApplying(false);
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
      const item = state.items.get(target);
      if (item) return itemPath(item, state.items)[0]?.id ?? item.id;
    }
    return "";
  });
  const noChanges = problem?.info.code === "CHANGE_EMPTY";
  const applicationCount = noChanges
    ? 0
    : (preview?.result.selected.length ?? desired.size);
  const executedCount =
    feedback?.appliedGroups ?? data.execution?.groups.length;
  function reviewField(groupId: string, action: number, field: ChangeField) {
    return (
      <Field
        key={field.key}
        field={field}
        edit={draft.edits.find(
          (value) =>
            value.groupId === groupId &&
            value.action === action &&
            value.key === field.key,
        )}
        error={
          problem?.info.groupId === groupId &&
          problem.info.actionIndex === action &&
          problem.info.field === field.key
            ? problem.message
            : undefined
        }
        onEdit={(value, keep) => edit(groupId, action, field.key, value, keep)}
        onReset={() => edit(groupId, action, field.key)}
      />
    );
  }
  const filterMatch = (group: Staged["groups"][number]) =>
    filter === "all" ||
    (filter === "selected" && desired.has(group.id)) ||
    (filter === "ignored" && !desired.has(group.id)) ||
    (filter === "edited" && changed.has(group.id)) ||
    (filter === "conflict" &&
      (problem?.info.groupId === group.id || !!group.error));
  if (feedback || data.state !== "open")
    return (
      <div className="modal-body">
        <h3>{data.file.title}</h3>
        <p role="status">
          {feedback || data.state === "applied"
            ? "已应用所选变更"
            : data.state === "undone"
              ? "这批变更已撤销"
              : "已放弃这份文件"}
        </p>
        {executedCount !== undefined && data.state !== "undone" && (
          <p className="muted">
            应用 {executedCount} 组 · 跳过 {data.groups.length - executedCount}{" "}
            组
          </p>
        )}
        {feedback?.undoId && (
          <button
            className="button quiet"
            onClick={async () => {
              if (
                await workspace.enqueue({
                  kind: "agentUndo",
                  targetId: feedback.undoId!,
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
      <div className="modal-body change-review">
        <header className="change-intro">
          <h3>{data.file.title}</h3>
          <p className="muted">
            {data.name} ·{" "}
            {new Intl.DateTimeFormat("zh-CN", {
              dateStyle: "short",
              timeStyle: "short",
              timeZone: state.settings.timezone ?? "UTC",
            }).format(new Date(data.loadedAt))}{" "}
            · 基线 {data.file.baseRevision}
          </p>
          {data.file.reason && (
            <details>
              <summary>查看说明</summary>
              <p>{data.file.reason}</p>
            </details>
          )}
          {!!data.file.refs.length && (
            <details>
              <summary>查看来源</summary>
              {data.file.refs.map((ref) => (
                <button
                  key={ref.type + ref.id}
                  className="text-button"
                  onClick={() =>
                    ref.type === "item" ? openItem(ref.id) : openRecord(ref.id)
                  }
                >
                  {ref.type === "item"
                    ? (state.items.get(ref.id)?.title ?? "原事项")
                    : "原记录"}
                </button>
              ))}
            </details>
          )}
        </header>
        {stale && (
          <p className="field-error" role="alert">
            工作区已经恢复。请重新生成变更文件。
          </p>
        )}
        {conflict && (
          <div className="change-conflict" role="alert">
            另一台设备修改了审阅草稿。本机编辑仍保留。
            <div className="detail-actions">
              <button
                className="button quiet"
                onClick={() => {
                  setBase(data.draft);
                  setDraft(data.draft);
                  persist(id);
                  setConflict(false);
                }}
              >
                使用服务器草稿
              </button>
              <button
                className="button quiet"
                onClick={() => {
                  setBase(data.draft);
                  persisted({ ...draft, revision: data.draft.revision });
                  setConflict(false);
                }}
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
                  <h3>{state.items.get(mainline)?.title ?? "独立变更"}</h3>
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
                            (preview &&
                              !preview.result.selected.includes(group.id))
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
                    {!!group.dependsOn.length && (
                      <p className="muted">
                        需要同时应用{" "}
                        {group.dependsOn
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
                          .filter((field) => field.original !== field.current)
                          .map((field) =>
                            reviewField(group.id, member.index, field),
                          )}
                        {member.fields.some(
                          (field) => field.original === field.current,
                        ) && (
                          <OtherFields
                            edited={draft.edits.some(
                              (value) =>
                                value.groupId === group.id &&
                                value.action === member.index &&
                                member.fields.some(
                                  (field) =>
                                    field.key === value.key &&
                                    field.original === field.current,
                                ),
                            )}
                          >
                            {member.fields
                              .filter(
                                (field) => field.original === field.current,
                              )
                              .map((field) =>
                                reviewField(group.id, member.index, field),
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
        {preview && preview.result.changes.length > 0 && (
          <details className="change-effect">
            <summary>本次所选的实际差异</summary>
            {preview.result.changes.map((change) => (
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
        {draftError && (
          <p className="field-error" role="alert">
            {draftError}
          </p>
        )}
        {saveFailed && (
          <button className="button quiet" onClick={() => setSaveFailed(false)}>
            重试同步草稿
          </button>
        )}
        {problem?.info.code === "NETWORK" && (
          <button
            className="button quiet"
            onClick={() => setAttempt((value) => value + 1)}
          >
            重试读取差异
          </button>
        )}
      </div>
      <footer className="modal-actions change-footer">
        <span role="status">
          应用 {applicationCount} 组 · 忽略{" "}
          {data.groups.length - applicationCount} 组 · 编辑 {changed.size} 组
          {dirty || saving ? " · 同步草稿中…" : ""}
        </span>
        <button className="button quiet" onClick={() => setDiscard(true)}>
          放弃文件
        </button>
        <button
          className="button primary"
          disabled={
            !aware ||
            !preview?.result.changes.length ||
            applying ||
            dirty ||
            saving ||
            conflict ||
            !!problem
          }
          onClick={() => void apply()}
        >
          {applying ? "正在应用…" : `应用所选变更（${applicationCount}）`}
        </button>
      </footer>
      {discard && (
        <Confirm
          title="放弃这份变更文件"
          text={<p>本轮审阅将关闭。</p>}
          action="放弃文件"
          close={() => setDiscard(false)}
          confirm={async () => {
            try {
              await post(path + "/discard", { draftRevision: base.revision });
              persist(id);
              close();
            } catch (error) {
              setDraftError((error as Error).message);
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
    root + "/" + encodeURIComponent(id),
    tick + state.revision,
  );
  return (
    <Modal title="审阅变更文件" close={close}>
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
              无法打开变更文件，重试
            </button>
          ) : (
            <p role="status">正在读取变更文件…</p>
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
