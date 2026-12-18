export type TimeRange = "1h" | "24h" | "7d";

export const TIME_RANGES: Record<TimeRange, { ms: number; label: string }> = {
  "1h": { ms: 60 * 60 * 1000, label: "last hour" },
  "24h": { ms: 24 * 60 * 60 * 1000, label: "last 24 hours" },
  "7d": { ms: 7 * 24 * 60 * 60 * 1000, label: "last 7 days" },
};

export function isTimeRange(value: unknown): value is TimeRange {
  return typeof value === "string" && value in TIME_RANGES;
}

/** 950 → "950", 1234 → "1.2k", 1_500_000 → "1.5M". */
export function formatCount(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (abs >= 1_000) return `${trim(n / 1_000)}k`;
  if (abs >= 10 || Number.isInteger(n)) return String(Math.round(n));
  return trim(n);
}

function trim(n: number): string {
  return (Math.round(n * 10) / 10).toFixed(1).replace(/\.0$/, "");
}

/** Per-hour rate, e.g. "1.2k req/h"; below 1/h shows the total instead, e.g. "3 req / 24h". */
export function formatRate(total: number, range: TimeRange, unit: string): string {
  const hours = TIME_RANGES[range].ms / 3_600_000;
  const perHour = total / hours;
  if (perHour >= 1 || range === "1h") return `${formatCount(perHour)} ${unit}/h`;
  return `${formatCount(total)} ${unit} / ${range}`;
}

/** Latency from seconds (Datadog trace distributions are in seconds). */
export function formatLatency(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds)) return "–";
  const ms = seconds * 1000;
  if (ms < 1) return `${(Math.round(ms * 100) / 100).toString()}ms`;
  if (ms < 10) return `${(Math.round(ms * 10) / 10).toString()}ms`;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(Math.round(ms / 10) / 100).toString()}s`;
}

export function formatPercent(part: number, total: number): string {
  if (total <= 0) return "0%";
  const pct = (part / total) * 100;
  if (pct === 0) return "0%";
  if (pct < 0.01) return "<0.01%";
  if (pct < 1) return `${(Math.round(pct * 100) / 100).toString()}%`;
  return `${(Math.round(pct * 10) / 10).toString()}%`;
}

/** "+15%" / "-8%" change from `before` to `after`, or undefined when it can't be computed. */
export function formatChange(before: number | undefined, after: number | undefined) {
  if (before === undefined || after === undefined || before <= 0) return undefined;
  const pct = Math.round(((after - before) / before) * 100);
  return `${pct > 0 ? "+" : ""}${pct}%`;
}

export function formatAgo(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const sec = Math.max(0, Math.round((now - t) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}
