import {
  type Aggregator,
  type DatadogClient,
  DatadogError,
  type SentRequest,
  type SpanSummary,
  searchQuote,
} from "./datadog";
import { TIME_RANGES, type TimeRange } from "./format";
import type { Target } from "./parser";
import { normalizeTagValue, rawResourceName, resourceKeys } from "./resources";

/** Numbers for one resource. Latencies are in seconds. */
export interface Stats {
  hits: number;
  errors: number;
  p50?: number;
  p95?: number;
  avg?: number;
}

export interface Scope {
  service: string;
  /** Empty string means every env. */
  env: string;
  routeOperation: string;
  methodOperation: string;
  timeRange: TimeRange;
}

export type TableKind = "routes" | "methods";

export interface Table {
  stats: Map<string, Stats>;
  fromMs: number;
  toMs: number;
  fetchedAt: number;
}

type StatField = keyof Stats;

interface QuerySpec {
  field: StatField;
  query: string;
  aggregator: Aggregator;
}

export const CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_BACKOFF_MS = 60 * 1000;

/** Span names dd-trace gives incoming HTTP requests, by framework. Tried in order when detecting. */
export const ROUTE_OPERATIONS = [
  "express.request",
  "fastify.request",
  "koa.request",
  "hapi.request",
  "restify.request",
  "web.request",
] as const;
export const FALLBACK_ROUTE_OPERATION = "express.request";
const DETECTED_TTL_MS = 60 * 60 * 1000;
const DETECTION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function operationFor(scope: Scope, kind: TableKind): string {
  return kind === "routes" ? scope.routeOperation : scope.methodOperation;
}

function tagFilter(scope: Scope): string {
  const tags = [`service:${normalizeTagValue(scope.service)}`];
  if (scope.env) tags.push(`env:${normalizeTagValue(scope.env)}`);
  return tags.join(",");
}

/** One hits query per known span name; the one with the most traffic is the service's. */
export function detectionQueries(scope: Scope): { operation: string; query: string }[] {
  const filter = tagFilter(scope);
  return ROUTE_OPERATIONS.map((operation) => ({
    operation,
    query: `sum:trace.${operation}.hits{${filter}} by {resource_name}.as_count()`,
  }));
}

/** The metrics queries behind a table. Routes get p50 + p95; methods get avg + p95. */
export function querySpecs(scope: Scope, kind: TableKind, fields?: StatField[]): QuerySpec[] {
  const metric = `trace.${operationFor(scope, kind)}`;
  const filter = tagFilter(scope);
  const by = "by {resource_name}";
  const all: QuerySpec[] = [
    { field: "hits", query: `sum:${metric}.hits{${filter}} ${by}.as_count()`, aggregator: "sum" },
    {
      field: "errors",
      query: `sum:${metric}.errors{${filter}} ${by}.as_count()`,
      aggregator: "sum",
    },
    kind === "routes"
      ? { field: "p50", query: `p50:${metric}{${filter}} ${by}`, aggregator: "percentile" }
      : { field: "avg", query: `avg:${metric}{${filter}} ${by}`, aggregator: "avg" },
    { field: "p95", query: `p95:${metric}{${filter}} ${by}`, aggregator: "percentile" },
  ];
  return fields ? all.filter((q) => fields.includes(q.field)) : all;
}

export function spanSearchQuery(scope: Scope, target: Target, extra = ""): string {
  const kind: TableKind = target.kind === "route" ? "routes" : "methods";
  const parts = [`service:${scope.service}`];
  if (scope.env) parts.push(`env:${scope.env}`);
  parts.push(`operation_name:${operationFor(scope, kind)}`);
  if (target.kind === "route" && target.verb === "ALL") {
    // @All() routes are recorded under whichever verb was used; match on the route instead.
    parts.push(`@http.route:${searchQuote(target.path)}`);
  } else {
    parts.push(`resource_name:${searchQuote(rawResourceName(target))}`);
  }
  if (extra) parts.push(extra);
  return parts.join(" ");
}

/** Window ending at the current minute, so requests within a minute share a cache key. */
export function windowFor(range: TimeRange, now: number, periodsBack = 0) {
  const span = TIME_RANGES[range].ms;
  const toMs = Math.floor(now / 60_000) * 60_000 - span * periodsBack;
  return { fromMs: toMs - span, toMs };
}

/** Combine the stats of every key a target can appear under (`@All()` routes, merged classes). */
export function statsFor(table: Table | undefined, target: Target): Stats | undefined {
  if (!table) return undefined;
  const matches = resourceKeys(target)
    .map((k) => table.stats.get(k))
    .filter((s): s is Stats => s !== undefined);
  if (matches.length === 0) return undefined;
  if (matches.length === 1) return matches[0];
  const maxOf = (f: "p50" | "p95" | "avg") => {
    const vals = matches.map((m) => m[f]).filter((v): v is number => v !== undefined);
    return vals.length ? Math.max(...vals) : undefined;
  };
  return {
    hits: matches.reduce((n, m) => n + m.hits, 0),
    errors: matches.reduce((n, m) => n + m.errors, 0),
    p50: maxOf("p50"),
    p95: maxOf("p95"),
    avg: maxOf("avg"),
  };
}

type Listener = () => void;

/**
 * Fetches and caches per-service tables of numbers from Datadog.
 *
 * A table holds every resource of one operation for one service, so one set of queries covers every
 * file of the service. Tables refresh at most every five minutes; callers get the cached (possibly
 * stale) table right away and are told through `onDidChange` when a fresh one lands.
 */
export class Insights {
  private readonly tables = new Map<string, Table>();
  private readonly inflight = new Map<string, Promise<Table | undefined>>();
  private readonly spans = new Map<string, { at: number; value: SpanSummary[] }>();
  private readonly listeners = new Set<Listener>();
  private readonly detected = new Map<string, { at: number; operation?: string }>();
  private readonly detecting = new Map<string, Promise<string | undefined>>();
  private backoffUntil = 0;
  lastError: DatadogError | undefined;

  constructor(
    private readonly getClient: () => DatadogClient | undefined,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = CACHE_TTL_MS
  ) {}

  onDidChange(listener: Listener): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  clear(): void {
    this.tables.clear();
    this.spans.clear();
    this.detected.clear();
    this.backoffUntil = 0;
    this.lastError = undefined;
    this.emit();
  }

  /**
   * The scope with its route span name filled in. An empty `routeOperation` means "detect": the
   * span name with the most traffic for the service wins, and the answer is cached for an hour.
   */
  async resolveScope(scope: Scope): Promise<Scope> {
    if (scope.routeOperation) return scope;
    const operation = (await this.detectRouteOperation(scope)) ?? FALLBACK_ROUTE_OPERATION;
    return { ...scope, routeOperation: operation };
  }

  /** The detected route span name, if detection already ran for this service. */
  detectedRouteOperation(scope: Scope): string | undefined {
    return this.detected.get(detectionKey(scope))?.operation;
  }

  private detectRouteOperation(scope: Scope): Promise<string | undefined> {
    const key = detectionKey(scope);
    const cached = this.detected.get(key);
    const ttl = cached?.operation ? DETECTED_TTL_MS : this.ttlMs;
    if (cached && this.now() - cached.at < ttl) return Promise.resolve(cached.operation);

    const running = this.detecting.get(key);
    if (running) return running;

    const client = this.getClient();
    if (!client || this.now() < this.backoffUntil) return Promise.resolve(cached?.operation);

    const toMs = Math.floor(this.now() / 60_000) * 60_000;
    const fromMs = toMs - DETECTION_WINDOW_MS;
    const promise = Promise.all(
      detectionQueries(scope).map(async ({ operation, query }) => {
        const byResource = await client.scalar(query, "sum", fromMs, toMs);
        let hits = 0;
        for (const value of byResource.values()) hits += value;
        return { operation, hits };
      })
    )
      .then((counts) => {
        const best = counts.reduce<{ operation?: string; hits: number }>(
          (top, c) => (c.hits > top.hits ? c : top),
          { hits: 0 }
        );
        this.detected.set(key, { at: this.now(), operation: best.operation });
        return best.operation;
      })
      .catch((err) => {
        this.handleError(err);
        return cached?.operation;
      })
      .finally(() => this.detecting.delete(key));
    this.detecting.set(key, promise);
    return promise;
  }

  /** Cached table right away; starts a refresh in the background when missing or stale. */
  peek(scope: Scope, kind: TableKind): Table | undefined {
    const key = tableKey(scope, kind, 0);
    const cached = this.tables.get(key);
    if (!cached || this.now() - cached.fetchedAt >= this.ttlMs) {
      void this.load(scope, kind, 0).then((t) => {
        if (t && t !== cached) this.emit();
      });
    }
    return cached;
  }

  /** Fresh-enough table, waiting for the network if needed. */
  async get(scope: Scope, kind: TableKind): Promise<Table | undefined> {
    return this.load(scope, kind, 0);
  }

  /** The period before the current one (p95 and hits only), for the hover's comparison. */
  async previous(scope: Scope, kind: TableKind): Promise<Table | undefined> {
    return this.load(scope, kind, 1);
  }

  async recentErrors(scope: Scope, target: Target): Promise<SpanSummary[]> {
    const client = this.getClient();
    if (!client || this.now() < this.backoffUntil) return [];
    const { fromMs, toMs } = windowFor(scope.timeRange, this.now());
    const query = spanSearchQuery(scope, target, "status:error");
    const key = `${query}|${fromMs}`;
    const cached = this.spans.get(key);
    if (cached && this.now() - cached.at < this.ttlMs) return cached.value;
    try {
      const value = await client.searchSpans(query, fromMs, toMs, 3);
      this.spans.set(key, { at: this.now(), value });
      return value;
    } catch (err) {
      this.handleError(err);
      return [];
    }
  }

  /** Every request a refresh of these tables would send. */
  describe(scope: Scope, kinds: TableKind[], client: DatadogClient): SentRequest[] {
    const { fromMs, toMs } = windowFor(scope.timeRange, this.now());
    return kinds.flatMap((kind) =>
      querySpecs(scope, kind).map((q) => client.describeScalar(q.query, q.aggregator, fromMs, toMs))
    );
  }

  private load(scope: Scope, kind: TableKind, periodsBack: number): Promise<Table | undefined> {
    const key = tableKey(scope, kind, periodsBack);
    const cached = this.tables.get(key);
    if (cached && this.now() - cached.fetchedAt < this.ttlMs) return Promise.resolve(cached);

    const running = this.inflight.get(key);
    if (running) return running;

    const client = this.getClient();
    if (!client || this.now() < this.backoffUntil) return Promise.resolve(cached);

    const promise = this.fetchTable(client, scope, kind, periodsBack)
      .then((table) => {
        this.tables.set(key, table);
        if (this.lastError) {
          this.lastError = undefined;
          this.emit();
        }
        return table;
      })
      .catch((err) => {
        this.handleError(err);
        return cached;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }

  private async fetchTable(
    client: DatadogClient,
    scope: Scope,
    kind: TableKind,
    periodsBack: number
  ): Promise<Table> {
    const { fromMs, toMs } = windowFor(scope.timeRange, this.now(), periodsBack);
    const specs = querySpecs(scope, kind, periodsBack > 0 ? ["hits", "p95"] : undefined);
    const results = await Promise.all(
      specs.map((q) => client.scalar(q.query, q.aggregator, fromMs, toMs))
    );

    const stats = new Map<string, Stats>();
    specs.forEach((spec, i) => {
      for (const [resource, value] of results[i]) {
        const s = stats.get(resource) ?? { hits: 0, errors: 0 };
        s[spec.field] = value;
        stats.set(resource, s);
      }
    });
    // A resource seen only in latency queries still had traffic; one seen only in errors can't
    // happen without hits. Drop entries with no hits so a lens never reads "0 req/h".
    for (const [resource, s] of stats) if (s.hits <= 0) stats.delete(resource);

    return { stats, fromMs, toMs, fetchedAt: this.now() };
  }

  private handleError(err: unknown): void {
    const error =
      err instanceof DatadogError ? err : new DatadogError(String((err as Error)?.message), 0);
    if (error.status === 429) {
      const waitMs = error.retryAfterSec ? error.retryAfterSec * 1000 : DEFAULT_BACKOFF_MS;
      this.backoffUntil = this.now() + waitMs;
    } else if (error.status === 401 || error.status === 403) {
      // Bad credentials won't fix themselves; wait for a sign-in (which calls clear()).
      this.backoffUntil = Number.POSITIVE_INFINITY;
    } else {
      this.backoffUntil = this.now() + DEFAULT_BACKOFF_MS;
    }
    this.lastError = error;
    this.emit();
  }

  private emit(): void {
    for (const l of this.listeners) l();
  }
}

function detectionKey(scope: Scope): string {
  return [scope.service, scope.env].join("|");
}

function tableKey(scope: Scope, kind: TableKind, periodsBack: number): string {
  return [
    scope.service,
    scope.env,
    operationFor(scope, kind),
    scope.timeRange,
    kind,
    periodsBack,
  ].join("|");
}
