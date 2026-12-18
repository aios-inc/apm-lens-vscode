# Datadog Observe

Production numbers from **Datadog APM**, shown right above your routes and service methods in VS Code.

```
1.2k req/h · p95 184ms · 12 errors (0.04%)
@Get("/:id")
async one(@Param("id") id: string) { … }
```

- **Routes** show requests per hour, p95 latency and errors.
- **Service methods** show calls per hour, average latency and errors (needs method-level spans, see below).
- **Hover** the method name for p50, p95, the p95 of the previous period, recent errors with trace links, and a link to the Traces explorer.
- **Click** a lens to open that resource's traces in Datadog.
- **Status bar** (`Datadog 24h`): time range (1h / 24h / 7d), refresh, on/off, sign in or out.

Supported frameworks: **routing-controllers** (`@JsonController`, `@Controller`, `@Get`, `@Method("get", …)`, and the other verb decorators) and **NestJS** (`@Controller`, `@Get`, `@All`, and the rest) running on Express.

## Setup

### 1. Instrument your API with dd-trace

Route numbers need only dd-trace. Its Express integration records each request as an `express.request` span with a resource like `GET /api/tickets/:id`.

```bash
npm i dd-trace
DD_SERVICE=mechflow-api DD_ENV=prod node --import dd-trace/register.js dist/server.js
```

For numbers above **service methods**, copy [`examples/tracing.ts`](examples/tracing.ts) into your API and decorate your services:

```ts
@Service()
@Traced()
export class TicketService {
  async assign(ticketId: string, mechanicId: string) { … }
}
```

`@Traced()` wraps each method in a measured `app.method` span with the resource `TicketService.assign`. Datadog computes trace metrics for measured spans from 100% of traffic, even when traces are sampled.

### 2. Sign in

Run **Datadog Observe: Sign In** and choose one of:

- **API key + Application key** (recommended). Scope the application key to `timeseries_query` and `apm_read`.
- **Access token**: a personal or service access token, sent as a Bearer token.

Credentials are stored in VS Code's SecretStorage (the OS keychain), never in settings.

### 3. Settings

| Setting                          | Default           | Notes                                                                                    |
| -------------------------------- | ----------------- | ---------------------------------------------------------------------------------------- |
| `datadogObserve.site`            | `datadoghq.com`   | US1, US3, US5, EU1, AP1, AP2 or US1-FED.                                                 |
| `datadogObserve.service`         | _(empty)_         | Empty means the `name` from the nearest `package.json`, which is dd-trace's default too. |
| `datadogObserve.env`             | `prod`            | Empty means every env.                                                                   |
| `datadogObserve.routePrefix`     | _(empty)_         | A prefix the source doesn't show, e.g. routing-controllers `routePrefix: "/api"`.        |
| `datadogObserve.timeRange`       | `24h`             | `1h`, `24h` or `7d`. Also set from the status bar.                                       |
| `datadogObserve.routeOperation`  | `express.request` | Span name of incoming requests.                                                          |
| `datadogObserve.methodOperation` | `app.method`      | Span name of `@Traced()` spans.                                                          |
| `datadogObserve.showMethods`     | `true`            | Show lenses above non-route methods.                                                     |
| `datadogObserve.apiBaseUrl`      | _(empty)_         | Override the API host (proxy).                                                           |

`service`, `env`, `routePrefix` and the two operation settings can be set per workspace folder.

## How it works

1. The open file is parsed with the TypeScript compiler (syntax only, no type-checking). Controllers, routes and class methods become resource names: `GET /api/tickets/:id` or `TicketService.assign`.
2. For each service, the extension runs four metrics queries per operation through Datadog's scalar query API, all grouped by `resource_name`:
   - `sum:trace.express.request.hits{service:…,env:…} by {resource_name}.as_count()`
   - the same for `.errors`
   - `p50:` / `p95:` of the `trace.express.request` latency distribution (methods use `avg:` instead of `p50:`)
3. Results are matched in the editor using Datadog's tag normalization (`GET /a/:id` becomes `get_/a/:id`). One set of queries covers every file of the service, and the results are cached for 5 minutes. Rate limits (429) back off using `X-RateLimit-Reset`.
4. A hover additionally fetches the previous period's hits and p95. For resources with errors, it also runs a span search for the latest 3 error spans.

### What leaves your machine

Run **Datadog Observe: Show What Is Sent for This File** to see the exact requests. Here is what's sent:

- the service name and env tag
- metrics queries that name no resource (every resource of the service comes back, and matching happens locally)
- on hover, for resources with errors: a span search containing that resource name, e.g. `resource_name:"GET /api/tickets/:id"`

Never sent: source code, file names or folder names.

## Limitations

- Plain `app.get("/x", …)` routes aren't detected. Only decorator-based controllers are.
- RegExp routes, `#private` methods, static methods, getters and setters, and arrow-function properties get no lens.
- `@All()` routes add up every verb recorded for the path.
- Classes with the same name in one service share numbers, because the resource is `ClassName.method`.
- A route or method with no traffic in the time range gets no lens.
- NestJS on Fastify uses a different span name; set `routeOperation` to match it.

## Development

```bash
npm install
npm run build              # bundle to dist/extension.js (esbuild)
npm test                   # unit tests (vitest)
npm run test:integration   # real VS Code against a mock Datadog API
npm run demo               # open VS Code with the extension, a sample workspace and the mock API
npm run package            # build datadog-observe-0.1.0.vsix
code --install-extension datadog-observe-0.1.0.vsix
```

Press <kbd>F5</kbd> in VS Code to launch an Extension Development Host.
