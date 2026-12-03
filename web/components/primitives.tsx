import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { ChevronDown, Plus, X } from "lucide-react";
import { labels, uuid, type Attention } from "../../shared/model.ts";
import { workspace } from "../workspace.ts";

export function Modal({
  title,
  children,
  close,
  compact = false,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  compact?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    const previous = document.activeElement;
    element.showModal();
    element.querySelector<HTMLElement>("[data-dialog-focus]")?.focus();
    return () => {
      if (element.open) element.close();
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      className={compact ? "modal compact" : "modal"}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target === dialog.current) close();
      }}
    >
      <div className="modal-surface">
        <header className="modal-heading">
          <h2>{title}</h2>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭"
            onClick={close}
          >
            <X />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

export function Confirm({
  title,
  text,
  confirm,
  close,
  danger,
  action = "确认",
}: {
  title: string;
  text: ReactNode;
  confirm: () => void;
  close: () => void;
  danger?: boolean;
  action?: string;
}) {
  return (
    <Modal title={title} close={close} compact>
      <div className="modal-body">{text}</div>
      <footer className="modal-actions">
        <button data-dialog-focus className="button quiet" onClick={close}>
          取消
        </button>
        <button
          className={danger ? "button danger" : "button primary"}
          onClick={confirm}
        >
          {action}
        </button>
      </footer>
    </Modal>
  );
}

export function Capture({
  attention = "inbox",
  parentId = null,
  global = false,
  recordFor,
  onAdded,
}: {
  attention?: Attention;
  parentId?: string | null;
  global?: boolean;
  recordFor?: string;
  onAdded?: () => void;
}) {
  const [value, setValue] = useState("");
  const [remindOnHome, setRemindOnHome] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const submit = async (
    event: { preventDefault: () => void },
    kind: "item" | "record" | "kept" = global || recordFor ? "record" : "item",
  ) => {
    event.preventDefault();
    if (running) return;
    const [first, ...remainder] = value.trimStart().split(/\r?\n/);
    const title = first.trim();
    if (!value.trim()) return;
    const notes = remainder.join("\n");
    if (
      kind === "item"
        ? Array.from(title).length > 500 || notes.length > 100_000
        : value.length > 100_000
    ) {
      setError(
        kind === "item"
          ? "标题最多 500 个字符，备注最多 100,000 个字符。"
          : "记录最多 100,000 个字符。",
      );
      return;
    }
    setRunning(true);
    const accepted = await workspace.enqueue(
      kind === "item"
        ? {
            kind: "create",
            id: uuid(),
            title,
            notes,
            attention,
            parentId,
          }
        : {
            kind: "recordCreate",
            id: uuid(),
            body: value,
            triaged: !!recordFor || kind === "kept",
            remindOnHome,
            links: recordFor ? [{ itemId: recordFor, role: "related" }] : [],
          },
    );
    setRunning(false);
    if (!accepted) {
      setError(labels.messages.storageFailed);
      return;
    }
    setValue((current) => (current === value ? "" : current));
    setRemindOnHome(false);
    setError("");
    onAdded?.();
    if (global) input.current?.focus({ preventScroll: true });
  };
  const label = recordFor
    ? "记一笔"
    : global
      ? "快速记录"
      : parentId
        ? "添加子事项"
        : attention === "none"
          ? "添加根事项"
          : "添加到" + labels.attention[attention];
  return (
    <div className="capture-wrap">
      <form
        className={"capture " + (!global ? "capture-inline" : "")}
        onSubmit={(event: FormEvent) => void submit(event)}
      >
        {global && <Plus className="muted" aria-hidden />}
        <textarea
          ref={input}
          id={global ? "quick-capture" : undefined}
          aria-label={label}
          placeholder={
            global || recordFor
              ? "记下任何事情…"
              : parentId
                ? "添加子事项…"
                : "新事项…"
          }
          value={value}
          aria-invalid={!!error}
          rows={1}
          autoFocus={!global}
          onChange={(event) => {
            setValue(event.target.value);
            if (error) setError("");
          }}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229
            ) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <button
          className="button primary capture-submit"
          type="submit"
          disabled={running}
          aria-label={global || recordFor ? "记录" : label}
        >
          <Plus />
          <span>{global || recordFor ? "记录" : "添加"}</span>
        </button>
      </form>
      {(global || recordFor) && value.trim() && (
        <div className="capture-alternatives">
          {global && (
            <>
              <button
                type="button"
                className="text-button"
                disabled={running}
                onClick={(event) => void submit(event, "item")}
              >
                新建事项
              </button>
              <button
                type="button"
                className="text-button"
                disabled={running}
                onClick={(event) => void submit(event, "kept")}
              >
                仅记录
              </button>
            </>
          )}
          <label className="record-reminder-choice">
            <input
              type="checkbox"
              checked={remindOnHome}
              disabled={running}
              onChange={(event) => setRemindOnHome(event.target.checked)}
            />
            在首页提醒
          </label>
        </div>
      )}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function SectionToggle({
  open,
  toggle,
  children,
}: {
  open?: boolean;
  toggle: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="section-toggle"
      onClick={toggle}
      aria-expanded={open}
    >
      <ChevronDown size={15} aria-hidden />
      {children}
    </button>
  );
}

export function Section({
  title,
  count,
  children,
  open,
  toggle,
  add,
  actions,
  highlighted,
  dropAttention,
  dropDate,
}: {
  title: string;
  count: number;
  children: ReactNode;
  open?: boolean;
  toggle?: () => void;
  add?: () => void;
  actions?: ReactNode;
  highlighted?: boolean;
  dropAttention?: Attention;
  dropDate?: string;
}) {
  const [hasOpened, setHasOpened] = useState(open !== false);
  useEffect(() => {
    if (open !== false) setHasOpened(true);
  }, [open]);
  return (
    <section
      className="section"
      aria-label={title}
      data-drop-attention={dropAttention}
      data-drop-date={dropDate}
    >
      <div className="section-heading">
        {toggle ? (
          <h2>
            <SectionToggle open={open} toggle={toggle}>
              {highlighted && <span className="indicator" />}
              {title}
              <small>{count}</small>
            </SectionToggle>
          </h2>
        ) : (
          <h2>
            {title}
            <small>{count}</small>
          </h2>
        )}
        {(actions || add) && (
          <div className="section-actions">
            {actions}
            {add && (
              <button
                type="button"
                className="icon-button"
                aria-label={"添加到" + title}
                onClick={add}
              >
                <Plus />
              </button>
            )}
          </div>
        )}
      </div>
      {(hasOpened || open !== false) && (
        <div hidden={open === false}>{children}</div>
      )}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function Segmented<T extends string>({
  options,
  active,
  change,
  name,
}: {
  options: [T, string][];
  active: T;
  change: (value: T) => void;
  name: string;
}) {
  return (
    <div className="segmented" role="group" aria-label={name}>
      {options.map(([value, label]) => (
        <button
          key={value}
          type="button"
          aria-pressed={active === value}
          onClick={() => change(value)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
