import { useState } from "react";
import type {
  AgentDocument,
  AgentDocumentName,
} from "../../shared/agent-documents.ts";
import { post, request, RequestError } from "../api.ts";
import { useResource } from "../resource.ts";
import { Confirm, Modal } from "./primitives.tsx";

const names = ["AGENTS.md", "MEMORY.md"] as const;

function DocumentEditor({
  name,
  close,
}: {
  name: AgentDocumentName;
  close: () => void;
}) {
  const path = "/agent/v2/documents/" + name;
  const resource = useResource<AgentDocument>(path);
  const [latest, setLatest] = useState<AgentDocument>();
  const [draft, setDraft] = useState<string>();
  const [error, setError] = useState<{ message: string; changed: boolean }>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [compare, setCompare] = useState(false);
  const [discard, setDiscard] = useState(false);
  const current = latest ?? resource.data;
  const dirty = draft !== undefined && draft !== current?.body;
  const conflict = error?.changed;

  async function save() {
    if (!current || draft === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await post<AgentDocument>(path, {
        body: draft,
        version: current.version,
      });
      setLatest(result);
      setDraft(undefined);
      setCompare(false);
      setSaved(true);
    } catch (error) {
      setError({
        message: (error as Error).message,
        changed: error instanceof RequestError && error.status === 409,
      });
    } finally {
      setBusy(false);
    }
  }

  async function compareLatest() {
    setBusy(true);
    try {
      setLatest(await request<AgentDocument>(path));
      setCompare(true);
      setError(undefined);
    } catch (error) {
      setError({ message: (error as Error).message, changed: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Modal
        title={name}
        close={() => {
          if (busy) return;
          if (dirty) setDiscard(true);
          else close();
        }}
      >
        <div className="modal-body agent-document-editor">
          {current ? (
            <textarea
              aria-label={name + " 正文"}
              rows={15}
              spellCheck={false}
              disabled={busy}
              value={draft ?? current.body}
              onChange={(event) => {
                setDraft(event.target.value);
                setSaved(false);
              }}
            />
          ) : resource.error ? (
            <button className="button quiet" onClick={resource.retry}>
              读取失败，重试
            </button>
          ) : (
            <p role="status">正在读取文件…</p>
          )}
          {error && (
            <p className="field-error" role="alert">
              {error.message}
            </p>
          )}
          {conflict && (
            <button
              type="button"
              className="button quiet"
              disabled={busy}
              onClick={() => void compareLatest()}
            >
              查看最新版本
            </button>
          )}
          {compare && current && (
            <details open>
              <summary>服务器当前版本</summary>
              <pre>{current.body}</pre>
            </details>
          )}
          {saved && <p role="status">已保存</p>}
        </div>
        {current && (
          <footer className="modal-actions">
            <button
              type="button"
              className="button primary"
              disabled={!dirty || busy || conflict}
              onClick={() => void save()}
            >
              {busy ? "正在处理…" : "保存"}
            </button>
          </footer>
        )}
      </Modal>
      {discard && (
        <Confirm
          title="放弃未保存的修改？"
          text={name}
          close={() => setDiscard(false)}
          action="放弃修改"
          confirm={close}
        />
      )}
    </>
  );
}

export function AgentDocumentButtons() {
  const [selected, setSelected] = useState<AgentDocumentName>();
  return (
    <>
      {names.map((name) => (
        <button
          key={name}
          type="button"
          className="button quiet"
          onClick={() => setSelected(name)}
        >
          {name}
        </button>
      ))}
      {selected && (
        <DocumentEditor
          key={selected}
          name={selected}
          close={() => setSelected(undefined)}
        />
      )}
    </>
  );
}
