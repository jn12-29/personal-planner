import { useId, useState, type ReactNode } from "react";
import type { Item } from "../../shared/model.ts";

export type ItemChoice = Pick<Item, "id" | "title" | "parentId">;

export function choicePath(
  item: ItemChoice,
  items: ReadonlyMap<string, ItemChoice>,
) {
  const trail = new Set<string>();
  const titles: string[] = [];
  let next: ItemChoice | undefined = item;
  while (next && !trail.has(next.id)) {
    trail.add(next.id);
    titles.unshift(next.title);
    next = next.parentId ? items.get(next.parentId) : undefined;
  }
  return titles.join(" / ");
}

export function BranchFilter({
  items,
  value,
  change,
  label,
  emptyLabel = "全部事项",
  clearLabel = "清除事项范围",
  initiallyOpen = false,
  onOpen,
  icon,
}: {
  items: ReadonlyMap<string, ItemChoice>;
  value: string;
  change: (value: string) => void;
  label?: string;
  emptyLabel?: string;
  clearLabel?: string | null;
  initiallyOpen?: boolean;
  onOpen?: () => void;
  icon?: ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(initiallyOpen);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(12);
  const title = (item: ItemChoice) => choicePath(item, items);
  const term = query.trim().toLowerCase().normalize("NFC");
  const matches = open
    ? [...items.values()]
        .filter((item) => term || label || !item.parentId)
        .map((item) => ({ id: item.id, path: title(item) }))
        .filter(
          (row) =>
            row.path.toLowerCase().normalize("NFC").includes(term) ||
            row.id.includes(term),
        )
    : [];
  const selected = items.get(value);
  function pick(itemId: string) {
    change(itemId);
    setOpen(false);
  }
  return (
    <div className="branch-filter">
      <button
        type="button"
        className="button quiet"
        aria-expanded={open}
        aria-controls={id}
        aria-label={label}
        onClick={() => {
          if (!open) onOpen?.();
          setOpen(!open);
        }}
      >
        {icon}
        {selected
          ? title(selected)
          : value && label
            ? "事项不可用"
            : emptyLabel}
      </button>
      {open && (
        <div id={id} className="branch-options">
          <input
            type="search"
            aria-label="筛选事项范围"
            placeholder="查找主线或子事项…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setLimit(12);
            }}
          />
          {value && clearLabel && (
            <button
              type="button"
              className="text-button"
              onClick={() => pick("")}
            >
              {clearLabel}
            </button>
          )}
          {matches.slice(0, limit).map(({ id, path }) => (
            <button
              type="button"
              className="text-button"
              key={id}
              onClick={() => pick(id)}
            >
              {path}
              {matches.some((row) => row.id !== id && row.path === path) && (
                <small> · {id.slice(0, 8)}</small>
              )}
            </button>
          ))}
          {matches.length > limit && (
            <button
              type="button"
              className="text-button"
              onClick={() => setLimit(limit + 12)}
            >
              更多事项
            </button>
          )}
          {!matches.length && <span className="muted">没有匹配的事项</span>}
        </div>
      )}
    </div>
  );
}
