import type { Recurrence } from "./model.ts";

const dayMs = 86_400_000;
const datesByZone = new Map<string, Intl.DateTimeFormat>();
const utc = (date: string) => new Date(date + "T00:00:00Z");
const iso = (date: Date) => date.toISOString().slice(0, 10);

export function localDay(date: Date, timezone: string): string {
  let format = datesByZone.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    datesByZone.set(timezone, format);
  }
  return format.format(date);
}

export const todayIn = (timezone: string) => localDay(new Date(), timezone);
export const daysApart = (from: string, to: string) =>
  Math.round((+utc(to) - +utc(from)) / dayMs);
export const addDays = (date: string, count: number) =>
  iso(new Date(+utc(date) + count * dayMs));

export function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "0001-01-01") return false;
  const date = utc(value);
  return Number.isFinite(+date) && iso(date) === value;
}

export function validTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return !/^[+-]/.test(value);
  } catch {
    return false;
  }
}

export function addMonths(date: string, count: number): string {
  const value = utc(date);
  const day = value.getUTCDate();
  value.setUTCDate(1);
  value.setUTCMonth(value.getUTCMonth() + count + 1, 0);
  value.setUTCDate(Math.min(day, value.getUTCDate()));
  return iso(value);
}

export function nextOccurrence(
  anchor: string,
  current: string,
  today: string,
  rule: Recurrence,
): string | null {
  const earliest = today > current ? today : addDays(current, 1);
  let next: string;

  if (rule.period === "day" || rule.period === "week") {
    const stride = rule.interval * (rule.period === "week" ? 7 : 1);
    const steps = Math.max(1, Math.ceil(daysApart(anchor, earliest) / stride));
    next = addDays(anchor, steps * stride);
  } else {
    const stride = rule.interval * (rule.period === "year" ? 12 : 1);
    const a = utc(anchor);
    const b = utc(earliest);
    const distance =
      (b.getUTCFullYear() - a.getUTCFullYear()) * 12 +
      b.getUTCMonth() -
      a.getUTCMonth();
    let steps = Math.max(1, Math.floor(distance / stride));
    next = addMonths(anchor, steps * stride);
    if (next < earliest) next = addMonths(anchor, ++steps * stride);
  }

  return validDate(next) && (!rule.endDate || next <= rule.endDate)
    ? next
    : null;
}

export function prettyDate(
  date: string,
  options?: Intl.DateTimeFormatOptions,
): string {
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
    ...options,
    timeZone: "UTC",
  }).format(utc(date));
}
