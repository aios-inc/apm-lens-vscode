# APM Lens for Datadog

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

> APM Lens is a community extension. It is not made, endorsed or supported by Datadog, Inc.

## Supported frameworks

TypeScript APIs with decorator-based controllers, traced with [dd-trace](https://github.com/DataDog/dd-trace-js):

| Framework                                      | Decorators                                                                 |
| ---------------------------------------------- | -------------------------------------------------------------------------- |
| **NestJS** (Express, Fastify or Node platform) | `@Controller`, `@Get`, `@Post`, `@All` and the other verb decorators       |
| **routing-controllers** (Express or Koa)       | `@JsonController`, `@Controller`, `@Get`, `@Method("get", …)` and the rest |

The span name of incoming requests is detected from your traffic, so you don't need to know whether dd-trace records `express.request`, `fastify.request`, `koa.request`, `hapi.request`, `restify.request` or `web.request`.

## Install

- **VS Code**: search for "APM Lens for Datadog" in the Extensions view, or run `code --install-extension aios-inc.apm-lens-datadog`.
- **Cursor, VSCodium and other Open VSX editors**: search for "APM Lens for Datadog" in the Extensions view.
- **From a release**: download the `.vsix` from [Releases](https://github.com/aios-inc/apm-lens-vscode/releases) and run **Extensions: Install from VSIX…**.

## Setup

### 1. Instrument your API with dd-trace

Route numbers need only dd-trace:

```bash
npm i dd-trace
DD_SERVICE=tickets-api DD_ENV=prod node --import dd-trace/register.js dist/server.js
```

For numbers above **service methods**, copy [`examples/tracing.ts`](examples/tracing.ts) into your API and decorate your services:

```ts
@Service()
@Traced()
export class TicketService {
  async assign(ticketId: string, assigneeId: string) { … }
}
```

`@Traced()` wraps each method in a measured `app.method` span with the resource `TicketService.assign`. Datadog computes trace metrics for measured spans from 100% of traffic, even when traces are sampled. Without method spans, set `apmLens.showMethods` to `false`.

### 2. Sign in

Run **APM Lens: Sign In** and choose one of:

- **API key + Application key** (recommended). Scope the application key to `timeseries_query` and `apm_read`, so it can only read.
- **Access token**: a personal or service access token, sent as a Bearer token.

Credentials are stored in VS Code's SecretStorage (the OS keychain), never in settings.

### 3. Point it at your service

Most setups only need these, in your user or workspace settings:

```json
{
  "apmLens.site": "datadoghq.eu",
  "apmLens.service": "tickets-api",
  "apmLens.env": "production"
}
```

| Setting                   | Default         | Notes                                                                                                   |
| ------------------------- | --------------- | ------------------------------------------------------------------------------------------------------- |
| `apmLens.site`            | `datadoghq.com` | US1, US3, US5, EU1, AP1, AP2 or US1-FED.                                                                |
| `apmLens.service`         | _(empty)_       | Your `DD_SERVICE`. Empty means the `name` from the nearest `package.json`, which is dd-trace's default. |
| `apmLens.env`             | `prod`          | Your `DD_ENV`. Empty means every env.                                                                   |
| `apmLens.routePrefix`     | _(empty)_       | A prefix the source doesn't show, e.g. `app.setGlobalPrefix("api")` or `routePrefix: "/api"`.           |
| `apmLens.timeRange`       | `24h`           | `1h`, `24h` or `7d`. Also set from the status bar.                                                      |
| `apmLens.routeOperation`  | _(empty)_       | Span name of incoming requests. Empty means detect it from your traffic.                                |
| `apmLens.methodOperation` | `app.method`    | Span name of `@Traced()` spans.                                                                         |
| `apmLens.showMethods`     | `true`          | Show lenses above non-route methods.                                                                    |
| `apmLens.apiBaseUrl`      | _(empty)_       | Override the API host (proxy).                                                                          |

`service`, `env`, `routePrefix` and the two operation settings can be set per workspace folder, so a monorepo can point each app at its own service.

## How it works

1. The open file is parsed with the TypeScript compiler (syntax only, no type-checking). Controllers, routes and class methods become resource names: `GET /api/tickets/:id` or `TicketService.assign`.
2. When `routeOperation` is empty, one hits query per known span name finds the one your service records (once an hour per service).
3. For each service, the extension runs four metrics queries per operation through Datadog's scalar query API, all grouped by `resource_name`:
   - `sum:trace.express.request.hits{service:…,env:…} by {resource_name}.as_count()`
   - the same for `.errors`
   - `p50:` / `p95:` of the latency distribution (methods use `avg:` instead of `p50:`)
4. Results are matched in the editor using Datadog's tag normalization (`GET /a/:id` becomes `get_/a/:id`). One set of queries covers every file of the service, and the results are cached for 5 minutes. Rate limits (429) back off using `X-RateLimit-Reset`.
5. A hover also fetches the previous period's hits and p95. For resources with errors, it runs a span search for the latest 3 error spans.

### What leaves your machine

Run **APM Lens: Show What Is Sent for This File** to see the exact requests. Here is what's sent:

- the service name and env tag
- metrics queries that name no resource (every resource of the service comes back, and matching happens locally)
- on hover, for resources with errors: a span search containing that resource name, e.g. `resource_name:"GET /api/tickets/:id"`

Never sent: source code, file names or folder names. Nothing is sent anywhere but your Datadog site.

## Limitations

- Only TypeScript files are read.
- Plain `app.get("/x", …)` routes aren't detected. Only decorator-based controllers are.
- GraphQL resolvers get no lens yet.
- RegExp routes, `#private` methods, static methods, getters and setters, and arrow-function properties get no lens.
- `@All()` routes add up every verb recorded for the path.
- Classes with the same name in one service share numbers, because the resource is `ClassName.method`.
- A route or method with no traffic in the time range gets no lens.

## Contributing

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the scripts, and [SECURITY.md](SECURITY.md) to report a vulnerability.

## License

[MIT](LICENSE)
