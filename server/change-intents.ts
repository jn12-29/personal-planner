import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  changeIntentLoadSchema,
  type ChangeIntent,
  type IntentReference,
} from "../shared/change-intents.ts";
import { changeFileSchema } from "../shared/change-sets.ts";
import { recordHeading } from "../shared/model.ts";
import { changeGroupOrder, compile, loadChangeSet } from "./change-sets.ts";
import {
  findChangeSet,
  openBatches,
  pendingGroups,
  checkRevision,
  overlayRevision,
} from "./change-overlay.ts";
import { getItem, head } from "./db.ts";
import { conflict, PlannerError, reject } from "./errors.ts";
import { deterministicId } from "./identity.ts";
import {
  paths,
  rejectAmbiguousReference,
  resolveNamedItem,
} from "./queries.ts";
import { getRecord } from "./records.ts";

type TargetType = "item" | "record";
type NamedSource = { item: IntentReference } | { record: IntentReference };
type Target = {
  id: string;
  group?: string;
  fields?: object;
};

function baseFields(fields: object, original: object) {
  return Object.fromEntries(
    Object.keys(fields).map((key) => [key, Reflect.get(original, key)]),
  );
}

export function loadChangeIntent(db: DatabaseSync, input: unknown) {
  const parsed = changeIntentLoadSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const errors = issue.code === "invalid_union" ? issue.errors.flat() : [];
    const detail = errors.reduce(
      (best, current) =>
        current.path.length > best.path.length ? current : best,
      issue,
    );
    reject("INVALID_INTENT", "变更意图格式无效。", {
      field: (detail === issue
        ? issue.path
        : [...issue.path, ...detail.path]
      ).join("."),
    });
  }
  const { name, replace, intent, context } = parsed.data;
  const now = head(db);
  if (context && context.epoch !== now.epoch)
    conflict("WORKSPACE_RESET", "工作区已更换，请重新读取后再送审。");
  const id = intent.key
    ? deterministicId(JSON.stringify(["change-intent", now.epoch, intent.key]))
    : parsed.data.id;
  const loadHash = createHash("sha256")
    .update(
      JSON.stringify(
        intent.key ? (replace ? [intent, replace] : intent) : parsed.data,
      ),
    )
    .digest("hex");
  const existing = findChangeSet(db, id);
  if (existing) {
    if (existing.loadHash !== loadHash)
      conflict("COMMAND_ID_REUSED", "相同送审 ID 已用于不同内容。");
    return existing;
  }
  if (context && context.revision !== now.revision)
    conflict("REVISION_CHANGED", "工作区已变动，请重新读取后再送审。", {
      revision: now.revision,
    });

  const aliases = new Map<string, Target & { type: TargetType }>();
  const pending = new Map<string, Target & { type: TargetType }>();
  for (const batch of openBatches(db)) {
    for (const group of pendingGroups(batch)) {
      for (const [index, original] of group.actions.entries()) {
        if (!["create", "copy", "recordCreate"].includes(original.kind))
          continue;
        const id = original.kind === "copy" ? original.newId : original.id;
        pending.set(id, {
          id,
          group: group.id,
          type: original.kind === "recordCreate" ? "record" : "item",
          get fields() {
            const a = compile(db, group, batch.draft.edits).find(
              (op) => op.index === index,
            )!.action;
            return a.kind === "copy"
              ? (getItem(db, a.id) ?? pending.get(a.id)?.fields)
              : {
                  plannedDate: null,
                  dueDate: null,
                  followupDate: null,
                  remindOnHome: false,
                  ...a,
                };
          },
        });
      }
    }
  }
  let trail: ReturnType<typeof paths> | undefined;

  function read(type: TargetType, id: string) {
    const object = type === "item" ? getItem(db, id) : getRecord(db, id);
    if (!object) reject("TARGET_NOT_FOUND", "找不到指定对象。");
    return object;
  }

  function resolve(
    type: TargetType,
    reference: IntentReference,
    restore = false,
  ): Target {
    if (typeof reference === "string" && reference.startsWith("$")) {
      const created = aliases.get(reference.slice(1));
      if (!created || created.type !== type)
        reject("INVALID_ALIAS", "找不到可用的变更别名 " + reference + "。");
      return created;
    }
    if (!context)
      reject(
        "CONTEXT_REQUIRED",
        "引用已有对象需要提供读取工作区时保存的 --context。",
      );
    if (typeof reference !== "string") {
      const proposed = pending.get(reference.id);
      if (proposed?.type === type) {
        if (context.reviewRevision === undefined)
          reject(
            "CONTEXT_REQUIRED",
            "引用待审内容需要待审修订，请重新读取工作区。",
          );
        checkRevision(overlayRevision(db), context.reviewRevision);
        return proposed;
      }
      read(type, reference.id);
      return { id: reference.id };
    }
    if (type === "item") {
      trail ??= paths(db);
      return { id: resolveNamedItem(db, reference, restore, trail).id };
    }
    db.function("planner_intent_heading", { deterministic: true }, (value) =>
      recordHeading(String(value)).normalize("NFC"),
    );
    const candidates = db
      .prepare(
        "SELECT id,created_at FROM records WHERE deleted_at IS " +
          (restore ? "NOT NULL" : "NULL") +
          " AND planner_intent_heading(body) = ? ORDER BY created_at DESC, id",
      )
      .all(reference.normalize("NFC"))
      .map(({ id, created_at }) => ({
        id: String(id),
        title: reference,
        createdAt: String(created_at),
      }));
    if (candidates.length === 1) return { id: candidates[0].id };
    rejectAmbiguousReference(reference, candidates);
  }

  function sources(
    list: NamedSource[],
    dependencies: Set<string>,
    group?: string,
  ) {
    return list.map((source) => {
      const type = "item" in source ? "item" : "record";
      const reference = "item" in source ? source.item : source.record;
      const target = resolve(type, reference);
      if (target.group && target.group !== group)
        dependencies.add(target.group);
      return {
        type,
        id: target.id,
        revision: target.group ? 0 : read(type, target.id).revision,
      };
    });
  }

  const sourceGroups = new Set<string>();
  const fileRefs = sources(intent.refs, sourceGroups);
  const title = intent.title ?? "工作区变更";
  const declaredGroups =
    "groups" in intent
      ? intent.groups
      : [
          {
            title,
            as: undefined,
            dependsOn: [],
            reason: "",
            refs: [],
            actions: intent.actions,
          },
        ];
  const names = new Map<string, string>();
  const indexedGroups = declaredGroups.map((group) => {
    const id = randomUUID();
    if (group.as) {
      if (names.has(group.as))
        reject("CHANGE_DEPENDENCY", "变更组别名重复：" + group.as);
      names.set(group.as, id);
    }
    return { ...group, id };
  });
  const producers = new Map<string, string>();
  for (const group of indexedGroups)
    for (const action of group.actions) {
      if ("as" in action && action.as) producers.set(action.as, group.id);
    }
  const linkedGroups = indexedGroups.map((group) => {
    const explicit = group.dependsOn.map((name) => {
      const id = names.get(name);
      if (!id)
        reject("CHANGE_DEPENDENCY", "找不到依赖的变更组：" + name, {
          groupTitle: group.title,
        });
      return id;
    });
    const inferred = new Set(explicit);
    function dependency(ref: IntentReference | null | undefined) {
      if (typeof ref !== "string" || !ref.startsWith("$")) return;
      const owner = producers.get(ref.slice(1));
      if (owner && owner !== group.id) inferred.add(owner);
    }
    const evidence = (ref: NamedSource) =>
      dependency("item" in ref ? ref.item : ref.record);
    group.refs.forEach(evidence);
    for (const action of group.actions) {
      if ("item" in action) dependency(action.item);
      if ("record" in action) dependency(action.record);
      if ("parent" in action) dependency(action.parent);
      if ("before" in action) dependency(action.before);
      if (action.kind === "recordCreate") {
        action.links.forEach((link) => dependency(link.item));
        action.refs.forEach(evidence);
      }
    }
    return { ...group, explicit, dependsOn: [...inferred] };
  });
  const groups = changeGroupOrder({ groups: linkedGroups })(
    linkedGroups.map(({ id }) => id),
  ).map((group) => {
    const id = group.id;
    const dependsOn = new Set([...group.dependsOn, ...sourceGroups]);
    function target(
      type: TargetType,
      reference: IntentReference,
      restore = false,
    ) {
      const resolved = resolve(type, reference, restore);
      if (resolved.group && resolved.group !== id)
        dependsOn.add(resolved.group);
      return resolved;
    }
    function placement(reference: IntentReference | null | undefined) {
      return reference == null ? reference : target("item", reference).id;
    }
    function created(
      type: TargetType,
      name: string | undefined,
      fields: object,
    ) {
      const target = { id: randomUUID(), type, group: id, fields };
      if (name) {
        if (aliases.has(name))
          reject("DUPLICATE_ALIAS", "变更别名重复：" + name);
        aliases.set(name, target);
      }
      return target.id;
    }
    function compile(intent: ChangeIntent): object[] {
      switch (intent.kind) {
        case "create": {
          const { as, parent, ...action } = intent;
          const parentId = placement(parent);
          const id = created("item", as, {
            title: action.title,
            notes: action.notes,
            plannedDate: action.plannedDate ?? null,
            dueDate: action.dueDate ?? null,
            followupDate: null,
          });
          return [{ ...action, id, parentId }];
        }
        case "move": {
          const { item, parent, before, ...action } = intent;
          return [
            {
              ...action,
              id: target("item", item).id,
              ...(parent !== undefined && { parentId: placement(parent) }),
              ...(before !== undefined && { beforeId: placement(before) }),
            },
          ];
        }
        case "copy": {
          const { item, as, ...action } = intent;
          const reference = target("item", item);
          const original = reference.fields ?? read("item", reference.id);
          return [
            {
              ...action,
              id: reference.id,
              newId: created("item", as, { ...original, followupDate: null }),
            },
          ];
        }
        case "recordCreate": {
          const { as, links, refs, ...action } = intent;
          return [
            {
              ...action,
              id: created("record", as, {
                ...action,
                remindOnHome: action.remindOnHome ?? false,
              }),
              links: links.map(({ item, role }) => ({
                itemId: target("item", item).id,
                role,
              })),
              refs: sources(refs, dependsOn, id),
            },
          ];
        }
        case "recordLink": {
          const { record, item, ...action } = intent;
          return [
            {
              ...action,
              id: target("record", record).id,
              itemId: target("item", item).id,
            },
          ];
        }
        case "update":
        case "recordUpdate": {
          const type = "item" in intent ? "item" : "record";
          const targetRef = "item" in intent ? intent.item : intent.record;
          const reference = target(type, targetRef);
          return [
            {
              kind: intent.kind,
              id: reference.id,
              fields: intent.fields,
              base: baseFields(
                intent.fields,
                reference.fields ?? read(type, reference.id),
              ),
            },
          ];
        }
        default: {
          if ("record" in intent) {
            const { record, ...action } = intent;
            return [
              {
                ...action,
                id: target("record", record, action.kind === "recordRestore")
                  .id,
              },
            ];
          }
          const { item, ...action } = intent;
          return [
            {
              ...action,
              id: target("item", item, action.kind === "restore").id,
            },
          ];
        }
      }
    }

    const actions = group.actions.flatMap((action, actionIndex) => {
      try {
        return compile(action);
      } catch (error) {
        if (error instanceof PlannerError)
          Object.assign(error.details, {
            groupTitle: group.title,
            actionIndex,
          });
        throw error;
      }
    });
    const refs = sources(group.refs, dependsOn, id);
    return {
      id,
      title: group.title,
      actions,
      dependsOn: [...dependsOn],
      explicitDependencies: group.explicit,
      reason: group.reason,
      refs,
    };
  });
  const file = changeFileSchema.safeParse({
    format: "personal-planner.changes",
    version: 1,
    id,
    epoch: now.epoch,
    baseRevision: now.revision,
    title,
    reason: intent.reason,
    refs: fileRefs,
    groups,
  });
  if (!file.success)
    reject("INVALID_INTENT", "变更意图超出变更文件支持的范围。", {
      field: file.error.issues[0].path.join("."),
    });
  return loadChangeSet(db, { name, file: file.data, replace }, loadHash);
}
