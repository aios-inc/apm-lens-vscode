import { describe, expect, it, vi } from "vitest";
import {
  appBaseUrl,
  DatadogClient,
  DatadogError,
  parseScalarResponse,
  parseSpanSearchResponse,
  searchQuote,
  tracesExplorerUrl,
} from "../../src/datadog";
import { normalizeTagValue, resourceKeys } from "../../src/resources";

describe("normalizeTagValue", () => {
  it.each([
    ["GET /tickets/:id", "get_/tickets/:id"],
    ["TicketService.assign", "ticketservice.assign"],
    ["GET /a b  c", "get_/a_b_c"],
    ["POST /x/{id}", "post_/x/_id"],
    ["  weird!! ", "weird"],
    ["@scope/api", "scope/api"],
  ])("%s → %s", (input, expected) => {
    expect(normalizeTagValue(input)).toBe(expected);
  });

  it("caps at 200 characters", () => {
    expect(normalizeTagValue("a".repeat(300))).toHaveLength(200);
  });
});

describe("resourceKeys", () => {
  it("expands @All routes to every verb", () => {
    const keys = resourceKeys({
      kind: "route",
      className: "A",
      methodName: "a",
      verb: "ALL",
      path: "/x",
      line: 0,
      name: { line: 0, start: 0, end: 1 },
    });
    expect(keys).toContain("get_/x");
    expect(keys).toContain("delete_/x");
    expect(keys).toHaveLength(7);
  });
});

describe("site URLs", () => {
  it.each([
    ["datadoghq.com", "https://app.datadoghq.com"],
    ["datadoghq.eu", "https://app.datadoghq.eu"],
    ["us5.datadoghq.com", "https://us5.datadoghq.com"],
    ["ap1.datadoghq.com", "https://ap1.datadoghq.com"],
    ["ddog-gov.com", "https://app.ddog-gov.com"],
  ])("%s → %s", (site, url) => {
    expect(appBaseUrl(site)).toBe(url);
  });

  it("builds a paused traces explorer link", () => {
    const url = new URL(
      tracesExplorerUrl("datadoghq.com", 'service:a resource_name:"GET /x"', 1, 2)
    );
    expect(url.pathname).toBe("/apm/traces");
    expect(url.searchParams.get("query")).toBe('service:a resource_name:"GET /x"');
    expect(url.searchParams.get("start")).toBe("1");
    expect(url.searchParams.get("paused")).toBe("true");
  });

  it("quotes search values", () => {
    expect(searchQuote('a "b" \\c')).toBe('"a \\"b\\" \\\\c"');
  });
});

describe("parseScalarResponse", () => {
  it("maps normalized group values to numbers", () => {
    const map = parseScalarResponse({
      data: {
        type: "scalar_response",
        attributes: {
          columns: [
            { name: "resource_name", type: "group", values: [["get_/a"], ["post_/b"], ["get_/c"]] },
            { name: "a", type: "number", values: [10, 2.5, null] },
          ],
        },
      },
    });
    expect([...map]).toEqual([
      ["get_/a", 10],
      ["post_/b", 2.5],
    ]);
  });

  it("returns an empty map for empty or odd responses", () => {
    expect(parseScalarResponse({}).size).toBe(0);
    expect(parseScalarResponse({ data: { attributes: { columns: [] } } }).size).toBe(0);
    expect(parseScalarResponse(undefined).size).toBe(0);
  });
});

describe("parseSpanSearchResponse", () => {
  it("pulls ids, time and error details", () => {
    const spans = parseSpanSearchResponse({
      data: [
        {
          type: "spans",
          attributes: {
            trace_id: "abc",
            span_id: "123",
            start_timestamp: "2026-12-17T10:00:00Z",
            resource_name: "GET /x",
            custom: { error: { type: "TypeError", message: "boom" }, http: { status_code: "500" } },
          },
        },
      ],
    });
    expect(spans).toEqual([
      {
        traceId: "abc",
        spanId: "123",
        start: "2026-12-17T10:00:00Z",
        resource: "GET /x",
        statusCode: 500,
        errorType: "TypeError",
        errorMessage: "boom",
      },
    ]);
  });
});

describe("DatadogClient", () => {
  const ok = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  it("sends keys as headers and the scalar body", async () => {
    const fetchImpl = vi.fn(async () =>
      ok({ data: { attributes: { columns: [] } } })
    ) as unknown as typeof fetch;
    const client = new DatadogClient({
      site: "datadoghq.eu",
      credentials: { kind: "keys", apiKey: "k", appKey: "a" },
      fetchImpl,
    });
    await client.scalar("sum:x{*} by {resource_name}", "sum", 1000, 2000);

    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("https://api.datadoghq.eu/api/v2/query/scalar");
    expect(init.headers["DD-API-KEY"]).toBe("k");
    expect(init.headers["DD-APPLICATION-KEY"]).toBe("a");
    expect(JSON.parse(init.body)).toEqual({
      data: {
        type: "scalar_request",
        attributes: {
          from: 1000,
          to: 2000,
          queries: [
            {
              data_source: "metrics",
              name: "a",
              query: "sum:x{*} by {resource_name}",
              aggregator: "sum",
            },
          ],
        },
      },
    });
  });

  it("sends tokens as Bearer", async () => {
    const fetchImpl = vi.fn(async () => ok({ data: [] })) as unknown as typeof fetch;
    const client = new DatadogClient({
      site: "datadoghq.com",
      apiBaseUrl: "http://localhost:1234/",
      credentials: { kind: "token", token: "t" },
      fetchImpl,
    });
    await client.searchSpans("service:a", 1, 2);
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("http://localhost:1234/api/v2/spans/events/search");
    expect(init.headers.Authorization).toBe("Bearer t");
  });

  it("turns 429s into DatadogError with the reset time", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ errors: ["Too many requests"] }), {
          status: 429,
          headers: { "x-ratelimit-reset": "42" },
        })
    ) as unknown as typeof fetch;
    const client = new DatadogClient({
      site: "datadoghq.com",
      credentials: { kind: "token", token: "t" },
      fetchImpl,
    });
    const err = await client.scalar("q", "sum", 1, 2).catch((e) => e);
    expect(err).toBeInstanceOf(DatadogError);
    expect(err.status).toBe(429);
    expect(err.retryAfterSec).toBe(42);
    expect(err.message).toContain("Too many requests");
  });
});

describe("tracesExplorerUrl encoding", () => {
  it("encodes spaces as %20, not +", () => {
    const url = tracesExplorerUrl("datadoghq.com", "service:a env:b", 1, 2);
    expect(url).toContain("query=service%3Aa%20env%3Ab");
    expect(url).not.toContain("+");
  });
});
