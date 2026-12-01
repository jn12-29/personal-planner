import { useEffect, useRef, useState } from "react";
import type { Editable, Item } from "../../shared/model.ts";
import { workspace } from "../workspace.ts";

export function TextField({
  item,
  field,
  label,
  multiline,
  inline,
  disabled,
  finish,
}: {
  item: Item;
  field: "title" | "notes";
  label: string;
  multiline?: boolean;
  inline?: boolean;
  disabled?: boolean;
  finish?: () => void;
}) {
  const initial = item[field];
  const key = item.id + ":" + field;
  const [value, setValue] = useState(initial);
  const [error, setError] = useState("");
  const baseline = useRef(initial);
  const fieldElement = useRef<HTMLInputElement | HTMLTextAreaElement | null>(
    null,
  );
  const editing = useRef(false);
  const composing = useRef(false);
  const lastWrite = useRef<Promise<boolean> | undefined>(undefined);
  const lastLocal = useRef<string | undefined>(undefined);
  const discard = useRef(false);

  useEffect(() => {
    if (!editing.current) {
      setValue(initial);
      baseline.current = initial;
    } else if (initial === lastLocal.current) {
      baseline.current = initial;
    }
  }, [initial]);

  useEffect(() => {
    if (inline) {
      fieldElement.current?.focus({ preventScroll: true });
      fieldElement.current?.select();
    }
  }, [inline]);

  function queue(text: string) {
    const normalized = field === "title" ? text.trim() : text;
    if (
      field === "title" &&
      (!normalized || Array.from(normalized).length > 500)
    ) {
      setError("标题需为 1 至 500 个字符。");
      void workspace.cancelDraft(key);
      return;
    }
    if (field === "notes" && normalized.length > 100_000) {
      setError("备注不能超过 100,000 个字符。");
      return;
    }
    setError("");
    lastLocal.current = normalized;
    lastWrite.current = workspace.enqueue(
      {
        kind: "update",
        id: item.id,
        fields: { [field]: normalized } as Partial<Editable>,
        base: { [field]: baseline.current } as Partial<Editable>,
      },
      { draft: key, delay: 450 },
    );
  }

  async function commit() {
    if (discard.current) {
      discard.current = false;
      return;
    }
    if (composing.current) return;
    editing.current = false;
    if (error) return;
    const success = await lastWrite.current;
    if (success === false) {
      setError("修改尚未保存，请保留文字并重试。");
      return;
    }
    await workspace.flushDraft(key);
    finish?.();
  }

  const events = {
    onChange: (
      event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
    ) => {
      setValue(event.target.value);
      if (!composing.current) queue(event.target.value);
    },
    onFocus: () => {
      editing.current = true;
      baseline.current = initial;
    },
    onBlur: () => {
      void commit();
    },
    onCompositionStart: () => {
      composing.current = true;
    },
    onCompositionEnd: (
      event: React.CompositionEvent<HTMLInputElement | HTMLTextAreaElement>,
    ) => {
      composing.current = false;
      queue(event.currentTarget.value);
    },
    onKeyDown: (
      event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
    ) => {
      if (
        composing.current ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229
      )
        return;
      if (event.key === "Escape") {
        event.stopPropagation();
        event.preventDefault();
        discard.current = true;
        editing.current = false;
        setValue(baseline.current);
        setError("");
        void Promise.resolve(lastWrite.current)
          .then(() => workspace.cancelDraft(key))
          .then(() => {
            setValue(
              workspace.snapshot().items.get(item.id)?.[field] ??
                baseline.current,
            );
            finish?.();
          });
        if (!inline) event.currentTarget.blur();
      } else if (
        event.key === "Enter" &&
        (!multiline || event.ctrlKey || event.metaKey)
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (error) return;
        if (inline) void commit();
        else event.currentTarget.blur();
      }
    },
  };
  return (
    <div className={"text-field " + (inline ? "inline" : "")}>
      {multiline ? (
        <textarea
          {...events}
          ref={(element) => {
            fieldElement.current = element;
          }}
          rows={field === "title" ? 2 : 4}
          className={field === "title" ? "detail-title" : "notes-input"}
          aria-label={label}
          disabled={disabled}
          aria-invalid={!!error}
          value={value}
          placeholder={field === "notes" ? "补充背景、想法或链接…" : undefined}
        />
      ) : (
        <input
          {...events}
          ref={(element) => {
            fieldElement.current = element;
          }}
          className="inline-title"
          aria-label={label}
          disabled={disabled}
          aria-invalid={!!error}
          value={value}
        />
      )}
      {error && (
        <span className="field-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
