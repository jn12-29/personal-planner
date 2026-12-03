import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  changeIntentLoadSchema,
  type ChangeIntent,
  type IntentReference,
} from "../shared/change-intents.ts";
import { changeFileSchema } from "../shared/change-sets.ts";
import { recordHeading } from "../shared/model.ts";
import {
  changeGroupOrder,
  findChangeSet,
  loadChangeSet,
} from "./change-sets.ts";
import { getItem, head } from "./db.ts";
import { conflict, PlannerError, reject } from "./errors.ts";
import { deterministicId } from "./identity.ts";
import { paths } from "./queries.ts";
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
    .update(JSON.stringify(intent.key ? intent : parsed.data))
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
    source = false,
  ): Target {
    if (typeof reference === "string" && reference.startsWith("$")) {
      const created = aliases.get(reference.slice(1));
      if (source || !created || created.type !== type)
        reject("INVALID_ALIAS", "找不到可用的变更别名 " + reference + "。");
      return created;
    }
    if (!context)
      reject(
        "CONTEXT_REQUIRED",
        "引用已有对象需要提供读取工作区时保存的 --context。",
      );
    if (typeof reference !== "string") {
      read(type, reference.id);
      return { id: reference.id };
    }
    const name = reference.normalize("NFC");
    let candidates: NonNullable<PlannerError["details"]["candidates"]>;
    if (type === "item") {
      db.function("planner_intent_name", { deterministic: true }, (value) =>
        String(value).normalize("NFC"),
      );
      const scope = restore
        ? "(deleted_at IS NOT NULL OR lifecycle IN ('done','cancelled'))"
        : "deleted_at IS NULL";
      trail ??= paths(db);
      const parentPath = trail;
      candidates = db
        .prepare(
          "SELECT id,title,parent_id FROM items WHERE " +
            scope +
            " AND (planner_intent_name(title) = ? OR " +
            "substr(?, -length(planner_intent_name(title)) - 3) = ' / ' || planner_intent_name(title)) ORDER BY id",
        )
        .all(name, name)
        .map(({ id, title, parent_id }) => {
          const parent = parentPath(
            parent_id === null ? null : String(parent_id),
          );
          return {
            id: String(id),
            title: String(title),
            path: parent ? parent + " / " + title : String(title),
          };
        })
        .filter(
          ({ title, path }) =>
            title.normalize("NFC") === name || path.normalize("NFC") === name,
        );
    } else {
      db.function("planner_intent_heading", { deterministic: true }, (value) =>
        recordHeading(String(value)).normalize("NFC"),
      );
      candidates = db
        .prepare(
          "SELECT id,created_at FROM records WHERE deleted_at IS " +
            (restore ? "NOT NULL" : "NULL") +
            " AND planner_intent_heading(body) = ? ORDER BY created_at DESC, id",
        )
        .all(name)
        .map(({ id, created_at }) => ({
          id: String(id),
          title: reference,
          createdAt: String(created_at),
        }));
    }
    if (candidates.length === 1) return { id: candidates[0].id };
    if (candidates.length === 0)
      reject(
        "TARGET_NOT_FOUND",
        "找不到与「" + reference + "」完全匹配的对象。",
      );
    reject(
      "AMBIGUOUS_TARGET",
      "「" + reference + "」匹配多个对象，请指定完整路径或候选 ID。",
      {
        candidates: candidates.slice(0, 20),
        count: candidates.length,
      },
    );
  }

  function sources(list: NamedSource[]) {
    return list.map((source) => {
      const type = "item" in source ? "item" : "record";
      const reference = "item" in source ? source.item : source.record;
      const { id } = resolve(type, reference, false, true);
      return { type, id, revision: read(type, id).revision };
    });
  }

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
  const linkedGroups = indexedGroups.map((group) => ({
    ...group,
    dependsOn: group.dependsOn.map((name) => {
      const id = names.get(name);
      if (!id)
        reject("CHANGE_DEPENDENCY", "找不到依赖的变更组：" + name, {
          groupTitle: group.title,
        });
      return id;
    }),
  }));
  const groups = changeGroupOrder({ groups: linkedGroups })(
    linkedGroups.map(({ id }) => id),
  ).map((group) => {
    const id = group.id;
    const dependsOn = new Set(group.dependsOn);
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
              refs: sources(refs),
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
    return {
      id,
      title: group.title,
      actions,
      dependsOn: [...dependsOn],
      reason: group.reason,
      refs: sources(group.refs),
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
    refs: sources(intent.refs),
    groups,
  });
  if (!file.success)
    reject("INVALID_INTENT", "变更意图超出变更文件支持的范围。", {
      field: file.error.issues[0].path.join("."),
    });
  return loadChangeSet(db, { name, file: file.data, replace }, loadHash);
}
