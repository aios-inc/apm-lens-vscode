// Runs inside the VS Code extension host.
const assert = require("node:assert/strict");
const path = require("node:path");
const vscode = require("vscode");

async function waitFor(fn, timeoutMs = 20000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out; last value: ${JSON.stringify(last)}`);
}

async function run() {
  const file = path.join(process.env.DATADOG_OBSERVE_WORKSPACE, "src/tickets.ts");
  const doc = await vscode.workspace.openTextDocument(file);
  await vscode.window.showTextDocument(doc);

  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === "datadog-observe");
  assert.ok(ext, "extension is installed");
  await ext.activate();

  // The first request starts the fetch; lenses appear once the numbers land.
  const lenses = await waitFor(async () => {
    const result = await vscode.commands.executeCommand(
      "vscode.executeCodeLensProvider",
      doc.uri,
      100
    );
    const titled = (result || []).filter((l) => l.command && l.command.title.includes("$(pulse)"));
    return titled.length >= 3 ? titled : undefined;
  });

  const byLine = Object.fromEntries(lenses.map((l) => [l.range.start.line, l.command]));
  console.log(
    "Lenses:",
    JSON.stringify(Object.fromEntries(lenses.map((l) => [l.range.start.line + 1, l.command.title])))
  );

  assert.equal(byLine[5].title, "$(pulse) 10 calls/h · avg 12ms · 0 errors"); // TicketService.assign
  assert.equal(byLine[12].title, "$(pulse) 1.2k req/h · p95 184ms · 12 errors (0.04%)"); // GET /api/tickets/:id
  assert.equal(byLine[17].title, "$(pulse) 5 req/h · p95 310ms · 0 errors"); // POST /api/tickets
  assert.equal(byLine[22], undefined, "routes without traffic get no lens");
  assert.equal(byLine[12].command, "datadogObserve.openInDatadog");
  assert.match(byLine[12].arguments[0], /^https:\/\/app\.datadoghq\.com\/apm\/traces\?/);
  assert.ok(
    decodeURIComponent(byLine[12].arguments[0]).includes('resource_name:"GET /api/tickets/:id"')
  );

  // Hover on the method name `one`.
  const nameLine = 13;
  const col = doc.lineAt(nameLine).text.indexOf("one") + 1;
  const hovers = await vscode.commands.executeCommand(
    "vscode.executeHoverProvider",
    doc.uri,
    new vscode.Position(nameLine, col)
  );
  const md = hovers
    .flatMap((h) => h.contents)
    .map((c) => (typeof c === "string" ? c : c.value))
    .find((v) => v.includes("GET /api/tickets/:id"));
  assert.ok(md, "hover shows the route");
  console.log("Hover:\n" + md);
  assert.ok(
    md.includes("| 28.8k (1.2k req/h) | 12 (0.04%) | 42ms | 184ms | 147ms (+25%) |"),
    "stats row"
  );
  assert.ok(md.includes("TypeError: Cannot read properties of undefined"), "recent error");
  assert.ok(md.includes("[trace](https://app.datadoghq.com/apm/trace/68f0c0ffee)"), "trace link");
  assert.ok(
    md.includes("[Open in Datadog](https://app.datadoghq.com/apm/traces?"),
    "explorer link"
  );
}

module.exports = { run };
