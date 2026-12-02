import { useEffect, useEffectEvent } from "react";
import type { Attention, DateField } from "../shared/model.ts";
import type { Order } from "./components/row.tsx";

type Position = "before" | "into" | "after";
type Source =
  | { id: string; kind: "item" }
  | { id: string; kind: "date"; fields: DateField[] };
type Target =
  | { node: HTMLElement; date: string }
  | { node: HTMLElement; attention: Attention }
  | { node: HTMLElement; id: string; axis: Order; position: Position };
type Handlers = {
  reorder: (
    id: string,
    targetId: string,
    axis: Order,
    position: Position,
  ) => void;
  attention: (id: string, group: Attention) => void;
  date: (id: string, fields: DateField[], day: string) => void;
};

function dropTarget(source: Source, x: number, y: number): Target | undefined {
  const hit = document.elementFromPoint(x, y);
  if (source.kind === "date") {
    const node = hit?.closest<HTMLElement>("[data-drop-date]");
    return node ? { node, date: node.dataset.dropDate! } : undefined;
  }
  const node = hit?.closest<HTMLElement>("[data-drop-order]");
  if (node) {
    if (node.dataset.row === source.id) return;
    const axis = node.dataset.dropOrder as Order;
    const { top, height } = node.getBoundingClientRect();
    const offset = (y - top) / height;
    const position =
      axis === "tree" && offset > 0.28 && offset < 0.72
        ? "into"
        : offset < 0.5
          ? "before"
          : "after";
    return { node, id: node.dataset.row!, axis, position };
  }
  const group = hit?.closest<HTMLElement>("[data-drop-attention]");
  return group
    ? { node: group, attention: group.dataset.dropAttention as Attention }
    : undefined;
}

function edgeSpeed(value: number, start: number, end: number) {
  const edge = 48;
  if (value < start + edge) return -Math.min(16, (start + edge - value) / 3);
  if (value > end - edge) return Math.min(16, (value - end + edge) / 3);
  return 0;
}

export function usePlannerDrag(handlers: Handlers) {
  const commit = useEffectEvent((source: Source, target: Target) => {
    if ("date" in target && source.kind === "date")
      handlers.date(source.id, source.fields, target.date);
    if ("attention" in target) handlers.attention(source.id, target.attention);
    if ("axis" in target)
      handlers.reorder(source.id, target.id, target.axis, target.position);
  });

  useEffect(() => {
    let gesture:
      | {
          node: HTMLElement;
          source: Source;
          pointer: number;
          startX: number;
          startY: number;
          x: number;
          y: number;
          dragging: boolean;
        }
      | undefined;
    let target: Target | undefined;
    let frame = 0;
    let expandTimer = 0;
    let suppressClick = false;

    const clearTarget = () => {
      if (target) delete target.node.dataset.drop;
      target = undefined;
      window.clearTimeout(expandTimer);
    };
    function paint(next: Target | undefined) {
      const marker =
        next && ("position" in next ? next.position : "destination");
      if (next?.node === target?.node && marker === target?.node.dataset.drop)
        return;
      clearTarget();
      target = next;
      if (!next || !marker) return;
      next.node.dataset.drop = marker;
      if (marker === "into") {
        expandTimer = window.setTimeout(
          () =>
            next.node
              .querySelector<HTMLButtonElement>(
                ".tree-toggle[aria-expanded='false']",
              )
              ?.click(),
          450,
        );
      }
    }
    function scroll() {
      if (!gesture?.dragging) return;
      const { x, y, source } = gesture;
      const horizontal = document
        .elementFromPoint(x, y)
        ?.closest<HTMLElement>(".timeline-scroll");
      if (horizontal) {
        const { left, right } = horizontal.getBoundingClientRect();
        horizontal.scrollLeft += edgeSpeed(x, left, right);
      }
      const speed = edgeSpeed(y, 0, innerHeight);
      if (speed) window.scrollBy(0, speed);
      paint(dropTarget(source, x, y));
      frame = requestAnimationFrame(scroll);
    }
    function down(event: PointerEvent) {
      if (!event.isPrimary || event.button !== 0 || gesture) return;
      suppressClick = false;
      const node = (event.target as Element | null)?.closest<HTMLElement>(
        "[data-drag-item], [data-drag-date]",
      );
      if (!node) return;
      const source: Source = node.dataset.dragItem
        ? { id: node.dataset.dragItem, kind: "item" }
        : {
            id: node.dataset.dragDate!,
            kind: "date",
            fields: node.dataset.dragFields!.split(",") as DateField[],
          };
      gesture = {
        node,
        source,
        pointer: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        x: event.clientX,
        y: event.clientY,
        dragging: false,
      };
    }
    function move(event: PointerEvent) {
      if (!gesture || event.pointerId !== gesture.pointer) return;
      gesture.x = event.clientX;
      gesture.y = event.clientY;
      if (!gesture.dragging) {
        if (
          Math.hypot(gesture.x - gesture.startX, gesture.y - gesture.startY) < 6
        )
          return;
        gesture.dragging = true;
        gesture.node.dataset.dragging = "";
        document.body.dataset.plannerDrag = gesture.source.kind;
        frame = requestAnimationFrame(scroll);
      }
      event.preventDefault();
      paint(dropTarget(gesture.source, gesture.x, gesture.y));
    }
    function reset() {
      if (gesture) delete gesture.node.dataset.dragging;
      delete document.body.dataset.plannerDrag;
      gesture = undefined;
      cancelAnimationFrame(frame);
      clearTarget();
    }
    function up(event: PointerEvent) {
      if (!gesture || event.pointerId !== gesture.pointer) return;
      const { source, dragging } = gesture;
      const next = dragging && dropTarget(source, event.clientX, event.clientY);
      suppressClick = dragging;
      reset();
      if (next) commit(source, next);
    }
    function cancel(event: PointerEvent) {
      if (gesture?.pointer === event.pointerId) reset();
    }
    function click(event: MouseEvent) {
      if (!suppressClick || event.detail === 0) return;
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || !gesture?.dragging) return;
      suppressClick = true;
      reset();
      event.preventDefault();
      event.stopPropagation();
    }

    window.addEventListener("pointerdown", down);
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", reset);
    window.addEventListener("click", click, true);
    window.addEventListener("keydown", escape, true);
    return () => {
      reset();
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", reset);
      window.removeEventListener("click", click, true);
      window.removeEventListener("keydown", escape, true);
    };
  }, []);
}
