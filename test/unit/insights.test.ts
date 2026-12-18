import { describe, expect, it, vi } from "vitest";
import { type Aggregator, DatadogClient, DatadogError } from "../../src/datadog";
import {
  Insights,
  querySpecs,
  type Scope,
  spanSearchQuery,
  statsFor,
  windowFor,
} from "../../src/insights";
import { parseSource } from "../../src/parser";

const scope: Scope = {
  service: "tickets-api",
  env: "prod",
  routeOperation: "express.request",
  methodOperation: "app.method",
  timeRange: "24h",
};

/** A client whose scalar() answers from a table keyed by the query's leading metric expression. */
function fakeClient(answers: Record<string, Record<string, number>>) {
  const client = new DatadogClient({
    site: "datadoghq.com",
    credentials: { kind: "token", token: "t" },
  });
  const scalar = vi.fn(async (query: string, _agg: Aggregator, _from: number, _to: number) => {
    const key = Object.keys(answers).find((k) => query.startsWith(k));
    return new Map(Object.entries(key ? answers[key] : {}));
  });
  client.scalar = scalar as unknown as DatadogClient["scalar"];
  return { client, scalar };
}

describe("querySpecs", () => {
  it("builds the route queries", () => {
    expect(querySpecs(scope, "routes").map((q) => [q.field, q.aggregator, q.query])).toEqual([
      [
        "hits",
        "sum",
        "sum:trace.express.request.hits{service:tickets-api,env:prod} by {resource_name}.as_count()",
      ],
      [
        "errors",
        "sum",
        "sum:trace.express.request.errors{service:tickets-api,env:prod} by {resource_name}.as_count()",
      ],
      [
        "p50",
        "percentile",
        "p50:trace.express.request{service:tickets-api,env:prod} by {resource_name}",
      ],
      [
        "p95",
        "percentile",
        "p95:trace.express.request{service:tickets-api,env:prod} by {resource_name}",
      ],
    ]);
  });

  it("uses avg for methods and drops env when empty", () => {
    const q = querySpecs({ ...scope, env: "" }, "methods");
    expect(q[2].query).toBe("avg:trace.app.method{service:tickets-api} by {resource_name}");
  });
});

describe("spanSearchQuery", () => {
  it("quotes the raw resource name", () => {
    const [t] = parseSource(`@JsonController("/t") class T { @Get("/:id") one() {} }`).targets;
    expect(spanSearchQuery(scope, t, "status:error")).toBe(
      'service:tickets-api env:prod operation_name:express.request resource_name:"GET /t/:id" status:error'
    );
  });

  it("matches @All routes by http.route", () => {
    const [t] = parseSource(`@Controller("x") class X { @All("y") y() {} }`).targets;
    expect(spanSearchQuery(scope, t)).toContain('@http.route:"/x/y"');
  });
});

describe("windowFor", () => {
  it("ends on the current minute and can step back", () => {
    const now = Date.UTC(2026, 11, 17, 12, 30, 45);
    const cur = windowFor("1h", now);
    expect(cur.toMs).toBe(Date.UTC(2026, 11, 17, 12, 30, 0));
    expect(cur.toMs - cur.fromMs).toBe(3_600_000);
    expect(windowFor("1h", now, 1).toMs).toBe(cur.fromMs);
  });
});

describe("Insights", () => {
  const file = `
@JsonController("/tickets")
class TicketController {
  @Get("/:id") one() {}
  @Post() create() {}
  @Get("/quiet") quiet() {}
}
@Service()
class TicketService { assign() {} }
`;
  const targets = parseSource(file).targets;

  it("fetches a table once and matches targets to it", async () => {
    const { client, scalar } = fakeClient({
      "sum:trace.express.request.hits": { "get_/tickets/:id": 2400, "post_/tickets": 48 },
      "sum:trace.express.request.errors": { "get_/tickets/:id": 12 },
      "p50:trace.express.request": { "get_/tickets/:id": 0.04, "post_/tickets": 0.1 },
      "p95:trace.express.request": { "get_/tickets/:id": 0.184, "post_/tickets": 0.3 },
    });
    let now = 1_000_000_000;
    const insights = new Insights(
      () => client,
      () => now
    );

    const table = await insights.get(scope, "routes");
    expect(scalar).toHaveBeenCalledTimes(4);
    expect(statsFor(table, targets[0])).toEqual({ hits: 2400, errors: 12, p50: 0.04, p95: 0.184 });
    expect(statsFor(table, targets[1])).toEqual({ hits: 48, errors: 0, p50: 0.1, p95: 0.3 });
    expect(statsFor(table, targets[2])).toBeUndefined();

    // Cached within the TTL...
    await insights.get(scope, "routes");
    expect(scalar).toHaveBeenCalledTimes(4);
    // ...and refreshed after it.
    now += 5 * 60 * 1000;
    await insights.get(scope, "routes");
    expect(scalar).toHaveBeenCalledTimes(8);
  });

  it("peek returns the stale table and notifies when fresh data lands", async () => {
    const { client } = fakeClient({ "sum:trace.app.method.hits": { "ticketservice.assign": 10 } });
    const insights = new Insights(
      () => client,
      () => 0
    );
    const changed = vi.fn();
    insights.onDidChange(changed);

    expect(insights.peek(scope, "methods")).toBeUndefined();
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    expect(statsFor(insights.peek(scope, "methods"), targets[3])?.hits).toBe(10);
  });

  it("shares one in-flight request between callers", async () => {
    const { client, scalar } = fakeClient({});
    const insights = new Insights(
      () => client,
      () => 0
    );
    await Promise.all([insights.get(scope, "routes"), insights.get(scope, "routes")]);
    expect(scalar).toHaveBeenCalledTimes(4);
  });

  it("previous() only asks for hits and p95 of the earlier window", async () => {
    const { client, scalar } = fakeClient({});
    const now = Date.UTC(2026, 11, 17, 12, 0, 0);
    const insights = new Insights(
      () => client,
      () => now
    );
    await insights.previous(scope, "routes");
    expect(scalar.mock.calls.map((c) => c[0].split(":")[0])).toEqual(["sum", "p95"]);
    const cur = windowFor("24h", now);
    expect(scalar.mock.calls[0][3]).toBe(cur.fromMs);
  });

  it("backs off after a rate limit and keeps the last table", async () => {
    const { client, scalar } = fakeClient({
      "sum:trace.express.request.hits": { "get_/tickets/:id": 1 },
    });
    let now = 0;
    const insights = new Insights(
      () => client,
      () => now
    );
    const first = await insights.get(scope, "routes");

    scalar.mockRejectedValue(new DatadogError("Datadog rate limit reached.", 429, 30));
    now += 5 * 60 * 1000;
    expect(await insights.get(scope, "routes")).toBe(first);
    expect(insights.lastError?.status).toBe(429);

    const calls = scalar.mock.calls.length;
    now += 10_000;
    await insights.get(scope, "routes");
    expect(scalar.mock.calls.length).toBe(calls); // still backing off

    now += 30_000;
    await insights.get(scope, "routes");
    expect(scalar.mock.calls.length).toBeGreaterThan(calls);
  });

  it("does nothing without a client", async () => {
    const insights = new Insights(
      () => undefined,
      () => 0
    );
    expect(await insights.get(scope, "routes")).toBeUndefined();
    expect(await insights.recentErrors(scope, targets[0])).toEqual([]);
  });
});

describe("route span name detection", () => {
  const auto: Scope = { ...scope, routeOperation: "" };

  it("keeps a configured span name without querying", async () => {
    const { client, scalar } = fakeClient({});
    const insights = new Insights(() => client);
    expect((await insights.resolveScope(scope)).routeOperation).toBe("express.request");
    expect(scalar).not.toHaveBeenCalled();
  });

  it("picks the span name with the most traffic and caches it", async () => {
    const { client, scalar } = fakeClient({
      "sum:trace.express.request.hits": { "get_/health": 3 },
      "sum:trace.web.request.hits": { "get_/orders": 900, "post_/orders": 100 },
    });
    let now = 1_000_000_000;
    const insights = new Insights(
      () => client,
      () => now
    );

    expect((await insights.resolveScope(auto)).routeOperation).toBe("web.request");
    expect(scalar).toHaveBeenCalledTimes(6);
    expect(scalar.mock.calls.map((c) => c[0])).toContain(
      "sum:trace.fastify.request.hits{service:tickets-api,env:prod} by {resource_name}.as_count()"
    );
    expect(insights.detectedRouteOperation(auto)).toBe("web.request");

    now += 30 * 60 * 1000;
    await insights.resolveScope(auto);
    expect(scalar).toHaveBeenCalledTimes(6);
  });

  it("falls back to express.request when nothing has traffic, and retries later", async () => {
    const { client, scalar } = fakeClient({});
    let now = 1_000_000_000;
    const insights = new Insights(
      () => client,
      () => now
    );

    expect((await insights.resolveScope(auto)).routeOperation).toBe("express.request");
    expect(insights.detectedRouteOperation(auto)).toBeUndefined();
    now += 5 * 60 * 1000;
    await insights.resolveScope(auto);
    expect(scalar).toHaveBeenCalledTimes(12);
  });

  it("falls back without a client", async () => {
    const insights = new Insights(() => undefined);
    expect((await insights.resolveScope(auto)).routeOperation).toBe("express.request");
  });
});
