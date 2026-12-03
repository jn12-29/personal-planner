import { useRef, useState } from "react";
import { Link2, X } from "lucide-react";
import type { Payload } from "../../shared/commands.ts";
import { labels, uuid, type Item } from "../../shared/model.ts";
import {
  recordEditable,
  sameRecordLinks,
  type PlannerRecord,
  type RecordLink,
} from "../../shared/records.ts";
import { workspace } from "../workspace.ts";
import { BranchFilter, choicePath } from "./branch-filter.tsx";

type Draft = Pick<PlannerRecord, (typeof recordEditable)[number]>;

const emptyRecord: Draft = {
  body: "",
  occurredOn: null,
  triaged: true,
  remindOnHome: false,
  links: [],
};

export function JournalEditor({
  record,
  items,
  linkPaths,
  cancel,
  saved,
}: {
  record?: PlannerRecord;
  items: ReadonlyMap<string, Item>;
  linkPaths?: Record<string, string>;
  cancel?: () => void;
  saved: (triaged: boolean) => void;
}) {
  const [original] = useState<Draft>(() => record ?? emptyRecord);
  const [draft, setDraft] = useState(original);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const options = useRef<HTMLDetailsElement>(null);

  function addLink(itemId: string) {
    setDraft((previous) =>
      previous.links.some((link) => link.itemId === itemId)
        ? previous
        : {
            ...previous,
            links: [...previous.links, { itemId, role: "related" }],
          },
    );
  }

  function linkName({ itemId }: RecordLink) {
    const item = items.get(itemId);
    return linkPaths?.[itemId] || (item ? choicePath(item, items) : "关联事项");
  }

  async function submit() {
    if (saving || !draft.body.trim()) return;
    if (draft.body.length > 100_000 || draft.links.length > 100) {
      setError("正文最多 100,000 个字符，每条记录最多关联 100 项。");
      return;
    }
    const fields = {
      body: draft.body,
      occurredOn: draft.occurredOn,
      triaged: draft.triaged,
      remindOnHome: draft.remindOnHome,
      links: draft.links,
    };
    let payload: Payload;
    if (record) {
      const base: Partial<typeof fields> = {};
      const changes: Partial<typeof fields> = {};
      for (const key of recordEditable) {
        if (
          key === "links"
            ? sameRecordLinks(fields.links, original.links)
            : fields[key] === original[key]
        )
          continue;
        Object.assign(changes, { [key]: fields[key] });
        Object.assign(base, { [key]: original[key] });
      }
      if (!Object.keys(changes).length) {
        cancel?.();
        return;
      }
      payload = { kind: "recordUpdate", id: record.id, fields: changes, base };
    } else payload = { kind: "recordCreate", id: uuid(), ...fields };
    setSaving(true);
    const accepted = await workspace.enqueue(payload);
    setSaving(false);
    if (!accepted) {
      setError(labels.messages.storageFailed);
      return;
    }
    setError("");
    if (!record) {
      setDraft((current) => (current === draft ? emptyRecord : current));
      if (options.current) options.current.open = false;
      input.current?.focus({ preventScroll: true });
    }
    saved(fields.triaged);
  }

  return (
    <form
      className="journal-editor"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <textarea
        ref={input}
        id={record ? undefined : "quick-capture"}
        aria-label={record ? "编辑记录正文" : "快速记录"}
        aria-invalid={!!error}
        placeholder="记下此刻的想法或进展…"
        rows={record ? 8 : 3}
        autoFocus={!!record || window.matchMedia("(pointer: fine)").matches}
        value={draft.body}
        onChange={(event) => setDraft({ ...draft, body: event.target.value })}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            (event.metaKey || event.ctrlKey) &&
            !event.nativeEvent.isComposing &&
            event.keyCode !== 229
          ) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
      />
      {!!draft.links.length && (
        <ul className="journal-links">
          {draft.links.map((link) => (
            <li key={link.itemId}>
              <span>{linkName(link)}</span>
              <button
                type="button"
                className="icon-button"
                aria-label={"移除关联 " + linkName(link)}
                onClick={() =>
                  setDraft({
                    ...draft,
                    links: draft.links.filter(
                      ({ itemId }) => itemId !== link.itemId,
                    ),
                  })
                }
              >
                <X />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="journal-editor-tools">
        <div className="journal-options">
          <BranchFilter
            items={items}
            value=""
            change={addLink}
            label="关联项目"
            emptyLabel="关联项目"
            onOpen={() => void workspace.loadAll()}
            icon={<Link2 size={15} />}
          />
          <details ref={options} className="journal-editor-options">
            <summary className="button quiet">
              {draft.occurredOn || "日期与选项"}
            </summary>
            <div>
              <label className="form-label">
                发生日期
                <input
                  type="date"
                  value={draft.occurredOn ?? ""}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      occurredOn: event.target.value || null,
                    })
                  }
                />
              </label>
              <label className="record-reminder-choice">
                <input
                  type="checkbox"
                  checked={!draft.triaged}
                  onChange={(event) =>
                    setDraft({ ...draft, triaged: !event.target.checked })
                  }
                />
                待整理
              </label>
              <label className="record-reminder-choice">
                <input
                  type="checkbox"
                  checked={draft.remindOnHome}
                  onChange={(event) =>
                    setDraft({ ...draft, remindOnHome: event.target.checked })
                  }
                />
                在首页提醒
              </label>
            </div>
          </details>
        </div>
        <div className="button-group">
          {cancel && (
            <button type="button" className="button quiet" onClick={cancel}>
              取消
            </button>
          )}
          <button
            type="submit"
            className="button primary"
            disabled={saving || !draft.body.trim()}
          >
            {record ? "保存" : "记录"}
          </button>
        </div>
      </div>
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
