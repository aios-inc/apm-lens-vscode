import type { SpanSummary } from "./datadog";
import {
  formatAgo,
  formatChange,
  formatCount,
  formatLatency,
  formatPercent,
  formatRate,
  TIME_RANGES,
  type TimeRange,
} from "./format";
import type { Scope, Stats } from "./insights";
import type { Target } from "./parser";
import { rawResourceName } from "./resources";

/** One-line CodeLens text, e.g. `1.2k req/h · p95 184ms · 12 errors`. */
export function lensTitle(target: Target, stats: Stats, range: TimeRange): string {
  const parts =
    target.kind === "route"
      ? [formatRate(stats.hits, range, "req"), `p95 ${formatLatency(stats.p95)}`]
      : [formatRate(stats.hits, range, "calls"), `avg ${formatLatency(stats.avg)}`];
  parts.push(errorsText(stats));
  return `$(pulse) ${parts.join(" · ")}`;
}

function errorsText(stats: Stats): string {
  const n = Math.round(stats.errors);
  if (n === 0) return "0 errors";
  return `${formatCount(n)} ${n === 1 ? "error" : "errors"} (${formatPercent(n, stats.hits)})`;
}

export function lensTooltip(target: Target, scope: Scope): string {
  return `${rawResourceName(target)} · ${scope.service}${scope.env ? ` · ${scope.env}` : ""} · ${
    TIME_RANGES[scope.timeRange].label
  }. Click to open in Datadog.`;
}

export interface HoverInput {
  target: Target;
  scope: Scope;
  stats: Stats;
  previous?: Stats;
  errors: SpanSummary[];
  explorerUrl: string;
  traceUrl: (traceId: string) => string;
  now?: number;
}

/** Markdown for the hover card. */
export function hoverMarkdown(input: HoverInput): string {
  const { target, scope, stats, previous } = input;
  const range = scope.timeRange;
  const isRoute = target.kind === "route";
  const lines: string[] = [];

  lines.push(
    `**${escapeMd(rawResourceName(target))}** · ${TIME_RANGES[range].label} · ${code(
      scope.service
    )}${scope.env ? ` · ${code(scope.env)}` : ""}`,
    ""
  );

  const change = formatChange(previous?.p95, stats.p95);
  const prevCell =
    previous?.p95 !== undefined
      ? `${formatLatency(previous.p95)}${change ? ` (${change})` : ""}`
      : "–";

  const head = [
    isRoute ? "Requests" : "Calls",
    "Errors",
    isRoute ? "p50" : "avg",
    "p95",
    `p95 prev ${range}`,
  ];
  const row = [
    `${formatCount(stats.hits)} (${formatRate(stats.hits, range, isRoute ? "req" : "calls")})`,
    `${formatCount(Math.round(stats.errors))} (${formatPercent(stats.errors, stats.hits)})`,
    formatLatency(isRoute ? stats.p50 : stats.avg),
    formatLatency(stats.p95),
    prevCell,
  ];
  lines.push(`| ${head.join(" | ")} |`, `|${head.map(() => " --- ").join("|")}|`);
  lines.push(`| ${row.join(" | ")} |`, "");

  if (input.errors.length > 0) {
    lines.push("**Recent errors**", "");
    for (const e of input.errors) {
      const what = [e.errorType, e.errorMessage].filter(Boolean).join(": ") || "Error";
      const status = e.statusCode ? ` · ${e.statusCode}` : "";
      const ago = formatAgo(e.start, input.now);
      const link = e.traceId ? ` · [trace](${input.traceUrl(e.traceId)})` : "";
      lines.push(`- ${ago}${status} · ${escapeMd(truncate(what, 160))}${link}`);
    }
    lines.push("");
  }

  lines.push(`[Open in Datadog](${input.explorerUrl})`);
  return lines.join("\n");
}

function truncate(s: string, max: number): string {
  const oneLine = s.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/** Inline code span. Backslash escapes don't work inside one, so just keep backticks out. */
function code(s: string): string {
  return `\`${s.replace(/`/g, "'")}\``;
}

/** Escape characters that would otherwise turn into Markdown formatting or break a table. */
export function escapeMd(s: string): string {
  return s.replace(/([\\`*_{}[\]()#+!|<>])/g, "\\$1");
}
