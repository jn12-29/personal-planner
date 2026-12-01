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
  onAdded,
}: {
  attention?: Attention;
  parentId?: string | null;
  global?: boolean;
  onAdded?: () => void;
}) {
  const [value, setValue] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (running) return;
    const [first, ...remainder] = value.trimStart().split(/\r?\n/);
    const title = first.trim();
    if (!title) return;
    const notes = remainder.join("\n");
    if (Array.from(title).length > 500 || notes.length > 100_000) {
      setError("标题最多 500 个字符，备注最多 100,000 个字符。");
      return;
    }
    setRunning(true);
    const accepted = await workspace.enqueue({
      kind: "create",
      id: uuid(),
      title,
      notes,
      attention,
      parentId,
    });
    setRunning(false);
    if (!accepted) {
      setError(labels.messages.storageFailed);
      return;
    }
    setValue((current) => (current === value ? "" : current));
    setError("");
    onAdded?.();
    if (global) input.current?.focus({ preventScroll: true });
  };
  const label = global
    ? "快速记录事项"
    : parentId
      ? "添加子事项"
      : attention === "none"
        ? "添加根事项"
        : "添加到" + labels.attention[attention];
  return (
    <div className="capture-wrap">
      <form
        className={"capture " + (!global ? "capture-inline" : "")}
        onSubmit={submit}
      >
        {global && <Plus className="muted" aria-hidden />}
        <textarea
          ref={input}
          id={global ? "quick-capture" : undefined}
          aria-label={label}
          placeholder={
            global ? "记下任何事情…" : parentId ? "添加子事项…" : "新事项…"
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
          aria-label={global ? "记录" : label}
        >
          <Plus />
          <span>{global ? "记录" : "添加"}</span>
        </button>
      </form>
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function Section({
  title,
  count,
  children,
  open,
  toggle,
  add,
  highlighted,
  onDrop,
}: {
  title: string;
  count: number;
  children: ReactNode;
  open?: boolean;
  toggle?: () => void;
  add?: () => void;
  highlighted?: boolean;
  onDrop?: React.DragEventHandler<HTMLElement>;
}) {
  const [hasOpened, setHasOpened] = useState(open !== false);
  useEffect(() => {
    if (open !== false) setHasOpened(true);
  }, [open]);
  return (
    <section
      className="section"
      onDragOver={onDrop ? (event) => event.preventDefault() : undefined}
      onDrop={onDrop}
    >
      <div className="section-heading">
        {toggle ? (
          <h2>
            <button
              type="button"
              className="section-toggle"
              onClick={toggle}
              aria-expanded={open}
            >
              <ChevronDown size={15} />
              {highlighted && <span className="indicator" />}
              {title}
              <small>{count}</small>
            </button>
          </h2>
        ) : (
          <h2>
            {title}
            <small>{count}</small>
          </h2>
        )}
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
