import { describe, expect, it } from "vitest";
import {
  formatAgo,
  formatChange,
  formatCount,
  formatLatency,
  formatPercent,
  formatRate,
} from "../../src/format";
import type { Scope } from "../../src/insights";
import { parseSource } from "../../src/parser";
import { escapeMd, hoverMarkdown, lensTitle } from "../../src/render";

const scope: Scope = {
  service: "mechflow-api",
  env: "prod",
  routeOperation: "express.request",
  methodOperation: "app.method",
  timeRange: "24h",
};
const [route, method] = parseSource(`
@JsonController("/tickets") class T { @Get("/:id") one() {} }
class S { assign() {} }
`).targets;

describe("format", () => {
  it.each([
    [0, "0"],
    [7, "7"],
    [950, "950"],
    [1234, "1.2k"],
    [1_500_000, "1.5M"],
    [0.25, "0.3"],
  ])("formatCount(%d) = %s", (n, s) => expect(formatCount(n)).toBe(s));

  it.each([
    [0.0004, "0.4ms"],
    [0.0042, "4.2ms"],
    [0.184, "184ms"],
    [1.2345, "1.23s"],
    [undefined, "–"],
  ])("formatLatency(%s) = %s", (sec, s) => expect(formatLatency(sec)).toBe(s));

  it("formats rates per hour, or totals when below 1/h", () => {
    expect(formatRate(28_800, "24h", "req")).toBe("1.2k req/h");
    expect(formatRate(3, "24h", "req")).toBe("3 req / 24h");
    expect(formatRate(0.5, "1h", "req")).toBe("0.5 req/h");
  });

  it("formats percents and changes", () => {
    expect(formatPercent(12, 2400)).toBe("0.5%");
    expect(formatPercent(1, 100_000)).toBe("<0.01%");
    expect(formatPercent(30, 200)).toBe("15%");
    expect(formatChange(0.16, 0.184)).toBe("+15%");
    expect(formatChange(0.2, 0.1)).toBe("-50%");
    expect(formatChange(undefined, 0.1)).toBeUndefined();
  });

  it("formats relative time", () => {
    const now = Date.parse("2026-12-17T12:00:00Z");
    expect(formatAgo("2026-12-17T11:57:00Z", now)).toBe("3m ago");
    expect(formatAgo("2026-12-17T09:00:00Z", now)).toBe("3h ago");
    expect(formatAgo("nope", now)).toBe("");
  });
});

describe("lensTitle", () => {
  it("shows requests, p95 and errors for routes", () => {
    expect(lensTitle(route, { hits: 28_800, errors: 12, p95: 0.184 }, "24h")).toBe(
      "$(pulse) 1.2k req/h · p95 184ms · 12 errors (0.04%)"
    );
  });

  it("shows calls, avg and errors for methods", () => {
    expect(lensTitle(method, { hits: 240, errors: 0, avg: 0.012 }, "24h")).toBe(
      "$(pulse) 10 calls/h · avg 12ms · 0 errors"
    );
  });

  it("says 1 error, not 1 errors", () => {
    expect(lensTitle(route, { hits: 100, errors: 1, p95: 0.1 }, "1h")).toContain("1 error (1%)");
  });
});

describe("hoverMarkdown", () => {
  it("renders the table, comparison, errors and link", () => {
    const md = hoverMarkdown({
      target: route,
      scope,
      stats: { hits: 28_800, errors: 12, p50: 0.042, p95: 0.184 },
      previous: { hits: 27_000, errors: 0, p95: 0.16 },
      errors: [
        {
          traceId: "abc",
          spanId: "1",
          start: "2026-12-17T11:57:00Z",
          resource: "GET /tickets/:id",
          statusCode: 500,
          errorType: "TypeError",
          errorMessage: "Cannot read properties of undefined (reading 'id')",
        },
      ],
      explorerUrl: "https://app.datadoghq.com/apm/traces?x",
      traceUrl: (id) => `https://app.datadoghq.com/apm/trace/${id}`,
      now: Date.parse("2026-12-17T12:00:00Z"),
    });
    expect(md).toContain("**GET /tickets/:id** · last 24 hours · `mechflow-api` · `prod`");
    expect(md).toContain("| 28.8k (1.2k req/h) | 12 (0.04%) | 42ms | 184ms | 160ms (+15%) |");
    expect(md).toContain(
      "- 3m ago · 500 · TypeError: Cannot read properties of undefined \\(reading 'id'\\) · [trace](https://app.datadoghq.com/apm/trace/abc)"
    );
    expect(md).toContain("[Open in Datadog](https://app.datadoghq.com/apm/traces?x)");
  });

  it("escapes markdown", () => {
    expect(escapeMd("a|b*c")).toBe("a\\|b\\*c");
  });
});
