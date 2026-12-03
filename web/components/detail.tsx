import { useEffect, useState } from "react";
import {
  CalendarDays,
  Check,
  ChevronRight,
  Clock3,
  Folder,
  Pause,
  Play,
  Repeat2,
  X,
} from "lucide-react";
import Markdown from "react-markdown";
import { addDays, daysApart } from "../../shared/dates.ts";
import {
  active,
  attentions,
  dateFields,
  labels,
  periods,
  type DateField,
  type Item,
  type Recurrence,
} from "../../shared/model.ts";
import { Capture, Modal } from "./primitives.tsx";
import { TextField } from "./field.tsx";
import type { RowActions } from "./row.tsx";

export function DateControl({
  item,
  field,
  today,
  actions,
  onSaved,
}: {
  item: Item;
  field: DateField;
  today: string;
  actions: RowActions;
  onSaved?: () => void;
}) {
  const [value, setValue] = useState(item[field] ?? "");
  useEffect(() => {
    setValue(item[field] ?? "");
  }, [item, field]);
  const save = (date: string | null) => {
    actions.execute({
      kind: "update",
      id: item.id,
      fields: { [field]: date },
      base: { [field]: item[field] },
    });
    onSaved?.();
  };
  const monday = addDays(
    today,
    (8 - (new Date(today).getUTCDay() || 7)) % 7 || 7,
  );
  return (
    <div className="date-editor">
      <label>
        {labels.date[field]}
        <input
          type="date"
          aria-label={labels.date[field]}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onBlur={() => {
            if (value && value !== item[field]) save(value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && value) {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      </label>
      <div className="quick-dates">
        <button className="button quiet" onClick={() => save(today)}>
          今天
        </button>
        <button
          className="button quiet"
          onClick={() => save(addDays(today, 1))}
        >
          明天
        </button>
        <button className="button quiet" onClick={() => save(monday)}>
          下周一
        </button>
        {item[field] && (
          <button className="button quiet" onClick={() => save(null)}>
            清除
          </button>
        )}
      </div>
    </div>
  );
}

export function DateDialog({
  item,
  initial,
  today,
  actions,
  close,
}: {
  item: Item;
  initial?: DateField;
  today: string;
  actions: RowActions;
  close: () => void;
}) {
  const [field, setField] = useState<DateField>(initial ?? "plannedDate");
  return (
    <Modal title="调整日期" close={close} compact>
      <div className="modal-body">
        <label className="form-label">
          日期类型
          <select
            value={field}
            onChange={(event) => setField(event.target.value as DateField)}
          >
            {dateFields
              .filter(
                (key) => key !== "followupDate" || item.lifecycle === "waiting",
              )
              .map((key) => (
                <option key={key} value={key}>
                  {labels.date[key]}
                </option>
              ))}
          </select>
        </label>
        <DateControl
          item={item}
          field={field}
          today={today}
          actions={actions}
          onSaved={close}
        />
      </div>
    </Modal>
  );
}

function Repetition({ item, actions }: { item: Item; actions: RowActions }) {
  const [rule, setRule] = useState<Recurrence>(
    item.recurrence ?? { period: "week", interval: 1, endDate: null },
  );
  useEffect(() => {
    if (item.recurrence) setRule(item.recurrence);
  }, [item.recurrence]);
  return (
    <details className="detail-section">
      <summary>
        <Repeat2 />
        重复{" "}
        {item.recurrence && (
          <small>
            每 {item.recurrence.interval}{" "}
            {labels.period[item.recurrence.period]}
          </small>
        )}
      </summary>
      <form
        className="repeat-form"
        onSubmit={(event) => {
          event.preventDefault();
          actions.execute({ kind: "repeat", id: item.id, rule });
        }}
      >
        {!item.plannedDate && <p className="muted">请先设置计划日。</p>}
        <label>
          每{" "}
          <input
            aria-label="重复间隔"
            type="number"
            min={1}
            max={999}
            required
            value={rule.interval || ""}
            onChange={(event) =>
              setRule({ ...rule, interval: Number(event.target.value) })
            }
          />
        </label>
        <select
          aria-label="重复周期"
          value={rule.period}
          onChange={(event) =>
            setRule({
              ...rule,
              period: event.target.value as Recurrence["period"],
            })
          }
        >
          {periods.map((period) => (
            <option key={period} value={period}>
              {labels.period[period]}
            </option>
          ))}
        </select>
        <label className="repeat-until">
          结束日{" "}
          <input
            type="date"
            min={item.plannedDate ?? undefined}
            aria-label="重复结束日"
            value={rule.endDate ?? ""}
            onChange={(event) =>
              setRule({ ...rule, endDate: event.target.value || null })
            }
          />
        </label>
        <button
          className="button primary"
          disabled={!item.plannedDate}
          type="submit"
        >
          设置重复
        </button>
        {item.recurrence && (
          <button
            type="button"
            className="button quiet"
            onClick={() =>
              actions.execute({ kind: "repeat", id: item.id, rule: null })
            }
          >
            停止重复
          </button>
        )}
      </form>
    </details>
  );
}

export function Detail({
  item,
  ancestors,
  path,
  children,
  today,
  actions,
  close,
  syncing,
  related,
}: {
  item: Item;
  ancestors: Pick<Item, "id" | "title">[];
  path: string;
  children: Item[];
  today: string;
  actions: RowActions;
  close: () => void;
  syncing: boolean;
  related?: import("react").ReactNode;
}) {
  const [preview, setPreview] = useState(false);
  const [date, setDate] = useState<DateField | null>(null);
  const [adding, setAdding] = useState(false);
  const ended = !active(item);
  const waiting = item.lifecycle === "waiting";
  const ready = children.filter((child) => !active(child)).length;
  const fields = dateFields.filter(
    (key) => item[key] && (key !== "followupDate" || waiting),
  );
  return (
    <aside className="inspector" aria-label="事项详情">
      <header className="inspector-header">
        <span>事项详情</span>
        <button
          type="button"
          className="icon-button mobile-focus"
          aria-label="关闭详情"
          onClick={close}
        >
          <X />
        </button>
      </header>
      {ended ? (
        <h2 className="detail-heading">{item.title}</h2>
      ) : (
        <TextField item={item} field="title" label="事项标题" multiline />
      )}
      <div className="breadcrumbs" aria-label="事项路径">
        {ancestors.length ? (
          ancestors.map((parent, index) => (
            <span key={parent.id}>
              {!!index && <ChevronRight />}
              <button
                className="text-button"
                onClick={() => actions.focus(parent.id)}
              >
                {parent.title}
              </button>
            </span>
          ))
        ) : (
          <span>
            {path || (item.lostParent ? "原归属已不可用" : "无上级事项")}
          </span>
        )}
        {ended && (
          <span>
            {item.deletedAt ? "回收站" : labels.lifecycle[item.lifecycle]}
          </span>
        )}
        {syncing && <small>待同步</small>}
      </div>
      <div className="detail-actions">
        <button
          className={"button " + (waiting ? "quiet" : "primary")}
          onClick={() => actions.finish(item, ended ? "restore" : "complete")}
        >
          <Check />
          {ended ? "恢复事项" : waiting ? "完成事项" : "完成"}
        </button>
        {!ended && (
          <button
            className={"button " + (waiting ? "primary" : "quiet")}
            onClick={() =>
              actions.execute({
                kind: waiting ? "resume" : "wait",
                id: item.id,
              })
            }
          >
            {waiting ? <Play /> : <Pause />}
            {waiting ? "解除等待" : "设为等待"}
          </button>
        )}
      </div>
      <section className="detail-section">
        <div className="field-heading">
          <h3>备注</h3>
          {!ended && (
            <button
              className="text-button"
              onClick={() => setPreview(!preview)}
            >
              {preview ? "编辑" : "预览"}
            </button>
          )}
        </div>
        {preview || ended ? (
          <div className="markdown">
            {item.notes ? (
              <Markdown
                skipHtml
                disallowedElements={["img"]}
                components={{
                  a: ({ href, children }) => (
                    <a href={href} rel="noopener noreferrer" target="_blank">
                      {children}
                    </a>
                  ),
                }}
              >
                {item.notes}
              </Markdown>
            ) : (
              <span className="muted">暂无备注</span>
            )}
          </div>
        ) : (
          <TextField item={item} field="notes" label="备注" multiline />
        )}
      </section>
      <section className="detail-section">
        <h3>组织与计划</h3>
        <label className="detail-field">
          <span>安排</span>
          <select
            disabled={ended}
            value={item.attention}
            onChange={(event) =>
              actions.execute({
                kind: "move",
                id: item.id,
                attention: event.target.value as Item["attention"],
              })
            }
          >
            {attentions.map((group) => (
              <option value={group} key={group}>
                {labels.attention[group]}
              </option>
            ))}
          </select>
        </label>
        <div className="detail-field">
          <span>归属</span>
          <button
            className="button quiet parent-button"
            disabled={ended}
            onClick={() => actions.parent([item])}
          >
            <Folder />
            {path || "无上级事项"}
          </button>
        </div>
      </section>
      <section className="detail-section">
        <h3>时间</h3>
        {fields.map((field) => (
          <div className="detail-field" key={field}>
            <span>{labels.date[field]}</span>
            <button
              className="button quiet"
              onClick={() => actions.editDate(item, field)}
              disabled={ended}
            >
              {field === "followupDate" ? <Clock3 /> : <CalendarDays />}
              {item[field]}
            </button>
          </div>
        ))}
        {item.plannedDate &&
          item.dueDate &&
          daysApart(item.plannedDate, item.dueDate) < 0 && (
            <p className="field-error">计划日在截止日之后。</p>
          )}
        {!ended && (
          <>
            {date ? (
              <DateControl
                item={item}
                field={date}
                today={today}
                actions={actions}
                onSaved={() => setDate(null)}
              />
            ) : (
              <select
                aria-label="添加日期"
                value=""
                onChange={(event) => setDate(event.target.value as DateField)}
              >
                <option value="" disabled>
                  添加日期…
                </option>
                {dateFields
                  .filter(
                    (key) =>
                      !fields.includes(key) &&
                      (key !== "followupDate" || waiting),
                  )
                  .map((key) => (
                    <option key={key} value={key}>
                      {labels.date[key]}
                    </option>
                  ))}
              </select>
            )}
          </>
        )}
      </section>
      <section className="detail-section">
        <h3>
          子事项{" "}
          {children.length ? (
            <small>
              已结束 {ready}/{children.length}
            </small>
          ) : null}
        </h3>
        {children.slice(0, 20).map((child) => (
          <button
            className="child-link"
            key={child.id}
            onClick={() => actions.open(child)}
          >
            {active(child) ? <ChevronRight /> : <Check />}
            {child.title}
          </button>
        ))}
        {!!children.length && (
          <button
            className="button quiet"
            onClick={() => actions.focus(item.id)}
          >
            查看此分支
          </button>
        )}
        {!ended &&
          !item.recurrence &&
          (adding ? (
            <Capture
              attention="none"
              parentId={item.id}
              onAdded={() => setAdding(false)}
            />
          ) : (
            <button className="button quiet" onClick={() => setAdding(true)}>
              添加子事项
            </button>
          ))}
      </section>
      {!ended && !children.length && (
        <Repetition item={item} actions={actions} />
      )}
      {related}
      <footer className="detail-footer">
        {!item.deletedAt && (
          <button className="button quiet" onClick={() => actions.copy(item)}>
            复制事项
          </button>
        )}
        {!ended && (
          <button
            className="button quiet"
            onClick={() => actions.finish(item, "cancel")}
          >
            取消事项
          </button>
        )}
        {item.deletedAt ? (
          <button
            className="button quiet destructive"
            onClick={() => actions.permanent(item)}
          >
            永久删除
          </button>
        ) : (
          <button
            className="button quiet destructive"
            onClick={() => actions.finish(item, "trash")}
          >
            移入回收站
          </button>
        )}
      </footer>
    </aside>
  );
}
