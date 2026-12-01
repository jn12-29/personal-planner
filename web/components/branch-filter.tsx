import { useId, useState } from "react";
import { itemPath, type Item } from "../../shared/model.ts";

export function BranchFilter({
  items,
  value,
  change,
}: {
  items: ReadonlyMap<string, Item>;
  value: string;
  change: (value: string) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(12);
  const title = (item: Item) =>
    [...itemPath(item, items), item].map((part) => part.title).join(" / ");
  const term = query.trim().toLowerCase().normalize("NFC");
  const matches = open
    ? [...items.values()]
        .filter((item) => term || !item.parentId)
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
        onClick={() => setOpen(!open)}
      >
        {selected ? title(selected) : "全部事项"}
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
          {value && (
            <button
              type="button"
              className="text-button"
              onClick={() => pick("")}
            >
              清除事项范围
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
