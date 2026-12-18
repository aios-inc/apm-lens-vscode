import { normalizeTagValue } from "./resources";

/** API key + application key, or a personal/service access token sent as a Bearer token. */
export type Credentials =
  { kind: "keys"; apiKey: string; appKey: string } | { kind: "token"; token: string };

export type Aggregator = "sum" | "avg" | "max" | "percentile";

export interface ClientOptions {
  site: string;
  /** Overrides the API host derived from the site (proxies, tests). */
  apiBaseUrl?: string;
  credentials: Credentials;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class DatadogError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Seconds until the rate limit resets, when Datadog says so. */
    readonly retryAfterSec?: number
  ) {
    super(message);
    this.name = "DatadogError";
  }
}

export interface SpanSummary {
  traceId: string;
  spanId: string;
  /** ISO timestamp. */
  start: string;
  resource: string;
  statusCode?: number;
  errorType?: string;
  errorMessage?: string;
}

/** Every request the client makes, for "Show What Is Sent". */
export interface SentRequest {
  method: "GET" | "POST";
  url: string;
  body?: unknown;
}

export function apiBaseUrl(site: string): string {
  return `https://api.${site}`;
}

/** US1, EU and gov live at `app.<site>`; the other sites already have a region subdomain. */
export function appBaseUrl(site: string): string {
  return /^(us\d|ap\d)\./.test(site) ? `https://${site}` : `https://app.${site}`;
}

export function tracesExplorerUrl(site: string, query: string, fromMs: number, toMs: number) {
  // encodeURIComponent (spaces as %20) rather than URLSearchParams (spaces as +).
  const params = { query, start: String(fromMs), end: String(toMs), paused: "true" };
  const qs = Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  return `${appBaseUrl(site)}/apm/traces?${qs}`;
}

export function traceUrl(site: string, traceId: string): string {
  return `${appBaseUrl(site)}/apm/trace/${encodeURIComponent(traceId)}`;
}

/** Quote a value for Datadog search syntax: `resource_name:"GET /a/:id"`. */
export function searchQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export class DatadogClient {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: ClientOptions) {
    this.base = (options.apiBaseUrl || apiBaseUrl(options.site)).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  /** Describe the scalar request without sending it. */
  describeScalar(query: string, aggregator: Aggregator, fromMs: number, toMs: number): SentRequest {
    return {
      method: "POST",
      url: `${this.base}/api/v2/query/scalar`,
      body: {
        data: {
          type: "scalar_request",
          attributes: {
            from: fromMs,
            to: toMs,
            queries: [{ data_source: "metrics", name: "a", query, aggregator }],
          },
        },
      },
    };
  }

  /**
   * Run one metrics query reduced to a single number per group.
   *
   * Returns a map from the normalized value of the first group-by tag to the number. Groups without
   * a value are left out.
   */
  async scalar(
    query: string,
    aggregator: Aggregator,
    fromMs: number,
    toMs: number
  ): Promise<Map<string, number>> {
    const req = this.describeScalar(query, aggregator, fromMs, toMs);
    const json = await this.request(req);
    return parseScalarResponse(json);
  }

  describeSpanSearch(query: string, fromMs: number, toMs: number, limit: number): SentRequest {
    return {
      method: "POST",
      url: `${this.base}/api/v2/spans/events/search`,
      body: {
        data: {
          type: "search_request",
          attributes: {
            filter: { query, from: String(fromMs), to: String(toMs) },
            sort: "-timestamp",
            page: { limit },
          },
        },
      },
    };
  }

  async searchSpans(
    query: string,
    fromMs: number,
    toMs: number,
    limit = 3
  ): Promise<SpanSummary[]> {
    const json = await this.request(this.describeSpanSearch(query, fromMs, toMs, limit));
    return parseSpanSearchResponse(json);
  }

  /** Checks the API key (keys mode only; tokens are checked by the first real query). */
  async validate(): Promise<void> {
    if (this.options.credentials.kind !== "keys") return;
    await this.request({ method: "GET", url: `${this.base}/api/v1/validate` });
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
    };
    const c = this.options.credentials;
    if (c.kind === "keys") {
      h["DD-API-KEY"] = c.apiKey;
      h["DD-APPLICATION-KEY"] = c.appKey;
    } else {
      h.Authorization = `Bearer ${c.token}`;
    }
    return h;
  }

  private async request(req: SentRequest): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(req.url, {
        method: req.method,
        headers: this.headers(),
        body: req.body === undefined ? undefined : JSON.stringify(req.body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new DatadogError(`Could not reach Datadog: ${(err as Error).message}`, 0);
    }

    const text = await res.text();
    let json: unknown = undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      // Non-JSON error pages are reported by status below.
    }

    if (!res.ok) {
      const reset = Number(res.headers.get("x-ratelimit-reset"));
      throw new DatadogError(
        errorMessage(res.status, json),
        res.status,
        Number.isFinite(reset) && reset > 0 ? reset : undefined
      );
    }
    return json;
  }
}

function errorMessage(status: number, json: unknown): string {
  const errors = (json as { errors?: unknown } | undefined)?.errors;
  const detail = Array.isArray(errors)
    ? errors
        .map((e) => (typeof e === "string" ? e : ((e as { detail?: string })?.detail ?? "")))
        .filter(Boolean)
        .join("; ")
    : typeof errors === "string"
      ? errors
      : "";
  const hint =
    status === 401
      ? "The API key or token was rejected."
      : status === 403
        ? "The application key or token lacks the timeseries_query / apm_read scope."
        : status === 429
          ? "Datadog rate limit reached."
          : `Datadog returned ${status}.`;
  return detail ? `${hint} ${detail}` : hint;
}

interface ScalarColumn {
  name?: string;
  type?: string;
  values?: unknown[];
}

export function parseScalarResponse(json: unknown): Map<string, number> {
  const result = new Map<string, number>();
  const columns = (json as { data?: { attributes?: { columns?: ScalarColumn[] } } })?.data
    ?.attributes?.columns;
  if (!Array.isArray(columns)) return result;

  const groups = columns.find((c) => c.type === "group");
  const numbers = columns.find((c) => c.type === "number");
  if (!groups?.values || !numbers?.values) return result;

  groups.values.forEach((g, i) => {
    const raw = Array.isArray(g) ? g[0] : g;
    const value = numbers.values?.[i];
    if (typeof raw !== "string" || typeof value !== "number" || !Number.isFinite(value)) return;
    const key = normalizeTagValue(raw);
    // Two raw values can normalize to the same key; Datadog would have merged them too.
    result.set(key, (result.get(key) ?? 0) + value);
  });
  return result;
}

export function parseSpanSearchResponse(json: unknown): SpanSummary[] {
  const data = (json as { data?: unknown[] })?.data;
  if (!Array.isArray(data)) return [];
  return data.flatMap((item) => {
    const a = (item as { attributes?: Record<string, unknown> })?.attributes;
    if (!a) return [];
    const custom = (a.custom ?? {}) as Record<string, unknown>;
    const attrs = (a.attributes ?? {}) as Record<string, unknown>;
    const error = (custom.error ?? attrs.error ?? {}) as Record<string, unknown>;
    const http = (custom.http ?? attrs.http ?? {}) as Record<string, unknown>;
    const status = Number(http.status_code);
    return [
      {
        traceId: String(a.trace_id ?? ""),
        spanId: String(a.span_id ?? ""),
        start: String(a.start_timestamp ?? a.end_timestamp ?? ""),
        resource: String(a.resource_name ?? ""),
        statusCode: Number.isFinite(status) && status > 0 ? status : undefined,
        errorType: typeof error.type === "string" ? error.type : undefined,
        errorMessage: typeof error.message === "string" ? error.message : undefined,
      },
    ];
  });
}
