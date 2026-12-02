import { useEffect, useRef, useState } from "react";
import type {
  ChangeDraft,
  ChangeReviewRequest,
  ChangeReviewResponse,
} from "../../shared/change-sets.ts";
import { uuid, type CommandError, type Head } from "../../shared/model.ts";
import { post, RequestError } from "../api.ts";
import { workspace } from "../workspace.ts";

const key = (id: string, type: "draft" | "commit") =>
  "planner-change-" + type + ":" + id;
function readLocal<T>(id: string, type: "draft" | "commit"): T | undefined {
  try {
    const value = localStorage.getItem(key(id, type));
    return value ? (JSON.parse(value) as T) : undefined;
  } catch {
    return undefined;
  }
}
function storeLocal(id: string, type: "draft" | "commit", value?: object) {
  try {
    if (value) localStorage.setItem(key(id, type), JSON.stringify(value));
    else localStorage.removeItem(key(id, type));
    return true;
  } catch {
    return false;
  }
}
function same(a: ChangeDraft, b: ChangeDraft) {
  return (
    JSON.stringify([a.selected, a.edits]) ===
    JSON.stringify([b.selected, b.edits])
  );
}

export function useChangeReviewSync({
  id,
  serverDraft,
  head,
  ready,
  open,
  refresh,
}: {
  id: string;
  serverDraft: ChangeDraft;
  head: Head;
  ready: boolean;
  open: boolean;
  refresh: () => void;
}) {
  const [draft, setDraft] = useState(
    () => readLocal<ChangeDraft>(id, "draft") ?? serverDraft,
  );
  const [base, setBase] = useState(serverDraft);
  const baseRef = useRef(serverDraft);
  const client = useState(uuid)[0];
  const [checking, setChecking] = useState(false);
  const [failure, setFailure] = useState<CommandError>();
  const [conflict, setConflict] = useState(
    draft.revision !== base.revision && !same(draft, base),
  );
  const [checked, setChecked] = useState<
    ChangeReviewResponse & { revision: number }
  >();
  const [applying, setApplying] = useState(false);
  const [attempt, setAttempt] = useState(() =>
    readLocal<ChangeReviewRequest>(id, "commit"),
  );
  const busy = useRef(false);
  const flight = useRef<Promise<ChangeReviewResponse> | null>(null);
  const dirty = !same(draft, base);
  const current =
    checked && same(checked.draft, draft) && checked.revision >= head.revision
      ? checked
      : undefined;

  function accept(next: ChangeDraft) {
    baseRef.current = next;
    setBase(next);
  }

  function change(next: ChangeDraft) {
    if (busy.current || attempt) return;
    setDraft(next);
    setFailure(
      storeLocal(id, "draft", next)
        ? undefined
        : {
            code: "LOCAL_STORAGE",
            message: "本机无法保存更改，请保持页面开启直到同步。",
          },
    );
  }

  useEffect(() => {
    if (!open) {
      storeLocal(id, "draft");
      storeLocal(id, "commit");
      return;
    }
    if (
      serverDraft.revision <= baseRef.current.revision ||
      flight.current ||
      busy.current ||
      attempt
    )
      return;
    if (dirty && !same(draft, serverDraft)) {
      setConflict(true);
      return;
    }
    accept(serverDraft);
    setDraft(serverDraft);
    storeLocal(id, "draft");
    setFailure(undefined);
    setConflict(false);
  }, [serverDraft, dirty, draft, open, attempt, id]);

  function receive(result: ChangeReviewResponse, input: ChangeReviewRequest) {
    accept(result.draft);
    setDraft((latest) => {
      const next = { ...latest, revision: result.draft.revision };
      storeLocal(id, "draft", same(next, result.draft) ? undefined : next);
      return next;
    });
    setChecked({
      ...result,
      revision: result.preview?.baseRevision ?? input.baseRevision,
    });
    setFailure(undefined);
    if ((result.preview?.baseRevision ?? 0) > head.revision || result.applied)
      void workspace.refresh();
  }

  function report(error: unknown, submitting: boolean) {
    if (error instanceof RequestError && error.status < 500) {
      if (error.info.code === "DRAFT_CHANGED") setConflict(true);
      setFailure(error.info);
      refresh();
    } else {
      setFailure({
        code: "NETWORK",
        message: submitting
          ? "提交回执未收到。重新核对会使用同一次提交。"
          : "连接中断。已保留本机审阅草稿。",
      });
    }
  }

  function body(next: ChangeDraft, submit: boolean): ChangeReviewRequest {
    return {
      clientId: client,
      commandId: uuid(),
      epoch: head.epoch,
      baseRevision: head.revision,
      draftRevision: baseRef.current.revision,
      selected: next.selected,
      edits: next.edits,
      submit,
    };
  }

  useEffect(() => {
    if (
      !open ||
      !ready ||
      applying ||
      attempt ||
      conflict ||
      checking ||
      flight.current ||
      busy.current ||
      current ||
      (failure && failure.code !== "LOCAL_STORAGE")
    )
      return;
    const timer = window.setTimeout(() => {
      if (busy.current || flight.current) return;
      const input = body(draft, false);
      setChecking(true);
      const pending = post<ChangeReviewResponse>(
        "/agent/v2/changes/" + id + "/review",
        input,
      );
      flight.current = pending;
      void pending
        .then((result) => receive(result, input))
        .catch((error) => report(error, false))
        .finally(() => {
          flight.current = null;
          setChecking(false);
        });
    }, 240);
    return () => window.clearTimeout(timer);
  }, [
    id,
    open,
    ready,
    head.epoch,
    head.revision,
    applying,
    attempt,
    conflict,
    checking,
    current,
    draft,
    failure,
  ]);

  async function apply() {
    if (!ready || busy.current || conflict || !draft.selected.length)
      return undefined;
    busy.current = true;
    setApplying(true);
    const frozen = draft;
    let input = attempt;
    try {
      if (!input) {
        await flight.current;
        input = body(frozen, true);
        storeLocal(id, "commit", input);
        setAttempt(input);
      }
      const result = await post<ChangeReviewResponse>(
        "/agent/v2/changes/" + id + "/review",
        input,
      );
      receive(result, input);
      setAttempt(undefined);
      storeLocal(id, "commit");
      return result;
    } catch (error) {
      if (!input || (error instanceof RequestError && error.status < 500)) {
        setAttempt(undefined);
        storeLocal(id, "commit");
      }
      report(error, !!input);
      return undefined;
    } finally {
      busy.current = false;
      setApplying(false);
    }
  }

  function resolve(useServer: boolean) {
    accept(serverDraft);
    const next = useServer
      ? serverDraft
      : { ...draft, revision: serverDraft.revision };
    setDraft(next);
    storeLocal(id, "draft", useServer ? undefined : next);
    setConflict(false);
    setFailure(undefined);
    setChecked(undefined);
  }

  return {
    draft,
    base,
    change,
    dirty,
    checking,
    conflict,
    resolve,
    applying,
    uncertain: !!attempt,
    current,
    preview: current?.preview,
    problem: current?.error,
    failure,
    apply,
    retry: () => {
      setFailure(undefined);
      setChecked(undefined);
    },
  };
}
