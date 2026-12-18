// A local stand-in for the Datadog API plus a sample workspace, shared by the integration test
// and the demo launcher.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Answers by the leading metric expression of the query, like Datadog's scalar endpoint would. */
const SCALAR = {
  "sum:trace.express.request.hits": { "get_/api/tickets/:id": 28_800, "post_/api/tickets": 120 },
  "sum:trace.express.request.errors": { "get_/api/tickets/:id": 12 },
  "p50:trace.express.request": { "get_/api/tickets/:id": 0.042, "post_/api/tickets": 0.09 },
  "p95:trace.express.request": { "get_/api/tickets/:id": 0.184, "post_/api/tickets": 0.31 },
  "sum:trace.app.method.hits": { "ticketservice.assign": 240 },
  "sum:trace.app.method.errors": {},
  "avg:trace.app.method": { "ticketservice.assign": 0.012 },
  "p95:trace.app.method": { "ticketservice.assign": 0.03 },
};

/** Start a mock Datadog API on a free port. */
export async function startMockDatadog() {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = body ? JSON.parse(body) : undefined;
      requests.push({ url: req.url, headers: req.headers, body: json });
      res.setHeader("content-type", "application/json");

      if (req.url === "/api/v2/query/scalar") {
        const q = json.data.attributes.queries[0].query;
        const key = Object.keys(SCALAR).find((k) => q.startsWith(k));
        // The previous period (hover comparison) reports a lower p95.
        const prev = json.data.attributes.to < Date.now() - 23 * 3600 * 1000;
        const table = Object.entries(key ? SCALAR[key] : {}).map(([k, v]) => [
          k,
          prev && q.startsWith("p95") ? v * 0.8 : v,
        ]);
        res.end(
          JSON.stringify({
            data: {
              type: "scalar_response",
              attributes: {
                columns: [
                  { name: "resource_name", type: "group", values: table.map(([k]) => [k]) },
                  { name: "a", type: "number", values: table.map(([, v]) => v) },
                ],
              },
            },
          })
        );
        return;
      }
      if (req.url === "/api/v2/spans/events/search") {
        res.end(
          JSON.stringify({
            data: [
              {
                type: "spans",
                attributes: {
                  trace_id: "68f0c0ffee",
                  span_id: "1",
                  start_timestamp: new Date(Date.now() - 3 * 60_000).toISOString(),
                  resource_name: "GET /api/tickets/:id",
                  custom: {
                    error: { type: "TypeError", message: "Cannot read properties of undefined" },
                    http: { status_code: "500" },
                  },
                },
              },
            ],
          })
        );
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, requests, port: server.address().port };
}

/** A workspace that looks like mechflow-api, pointed at the mock. */
export function createSampleWorkspace(port) {
  const workspace = mkdtempSync(join(tmpdir(), "dd-observe-"));
  mkdirSync(join(workspace, ".vscode"));
  mkdirSync(join(workspace, "src"));
  writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "mechflow-api" }));
  writeFileSync(
    join(workspace, ".vscode/settings.json"),
    JSON.stringify({
      "datadogObserve.apiBaseUrl": `http://127.0.0.1:${port}`,
      "datadogObserve.routePrefix": "/api",
    })
  );
  writeFileSync(
    join(workspace, "src/tickets.ts"),
    `import { JsonController, Get, Post, Param, Body } from "routing-controllers";
import { Service } from "typedi";

@Service()
export class TicketService {
  async assign(id: string) {
    return id;
  }
}

@JsonController("/tickets")
export class TicketController {
  @Get("/:id")
  async one(@Param("id") id: string) {
    return id;
  }

  @Post()
  create(@Body() body: unknown) {
    return body;
  }

  @Get("/unused")
  unused() {
    return null;
  }
}
`
  );
  return workspace;
}
