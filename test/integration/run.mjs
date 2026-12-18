// Runs the extension inside a real VS Code against a local mock of the Datadog API.
import { runTests } from "@vscode/test-electron";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createSampleWorkspace, startMockDatadog } from "./mock-datadog.mjs";

const root = resolve(fileURLToPath(import.meta.url), "../../..");
const { server, requests, port } = await startMockDatadog();
const workspace = createSampleWorkspace(port);

let exitCode = 0;
try {
  await runTests({
    extensionDevelopmentPath: root,
    extensionTestsPath: join(root, "test/integration/suite.cjs"),
    launchArgs: [
      workspace,
      "--disable-extensions",
      "--disable-workspace-trust",
      // The default user-data dir makes the IPC socket path too long on macOS.
      `--user-data-dir=${mkdtempSync(join(tmpdir(), "ddo-"))}`,
    ],
    extensionTestsEnv: {
      DATADOG_OBSERVE_TEST_CREDENTIALS: JSON.stringify({
        kind: "keys",
        apiKey: "k1",
        appKey: "a1",
      }),
      DATADOG_OBSERVE_WORKSPACE: workspace,
    },
  });

  // Checks on what actually went over the wire.
  const scalar = requests.filter((r) => r.url === "/api/v2/query/scalar");
  const fail = (msg) => {
    throw new Error(msg);
  };
  if (
    !requests.every(
      (r) => r.headers["dd-api-key"] === "k1" && r.headers["dd-application-key"] === "a1"
    )
  ) {
    fail("Every request must carry DD-API-KEY and DD-APPLICATION-KEY");
  }
  const sent = JSON.stringify(requests.map((r) => r.body));
  if (sent.includes("tickets.ts") || sent.includes(workspace))
    fail("File names must never be sent");
  // 4 route + 4 method queries for the current window, 2 for the hover's previous window.
  if (scalar.length !== 10) fail(`Expected 10 scalar requests, got ${scalar.length}`);
  console.log(`Mock Datadog saw ${requests.length} requests; wire checks passed.`);
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  server.close();
}
process.exit(exitCode);
