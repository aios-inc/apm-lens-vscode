// Opens VS Code with the extension and a sample workspace backed by a mock Datadog API, so you can
// see the lenses and hovers without a Datadog account. Close the window to stop.
import { downloadAndUnzipVSCode } from "@vscode/test-electron";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createSampleWorkspace, startMockDatadog } from "../test/integration/mock-datadog.mjs";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const { server, port } = await startMockDatadog();
const workspace = createSampleWorkspace(port);
const code = await downloadAndUnzipVSCode();

console.log(`Mock Datadog on http://127.0.0.1:${port}, workspace ${workspace}`);
const child = spawn(
  code,
  [
    workspace,
    join(workspace, "src/tickets.ts"),
    `--extensionDevelopmentPath=${root}`,
    "--disable-extensions",
    "--disable-workspace-trust",
    "--skip-welcome",
    `--user-data-dir=${mkdtempSync(join(tmpdir(), "ddo-"))}`,
  ],
  {
    stdio: "ignore",
    env: {
      ...process.env,
      DATADOG_OBSERVE_TEST_CREDENTIALS: JSON.stringify({
        kind: "keys",
        apiKey: "demo",
        appKey: "demo",
      }),
    },
  }
);
child.on("exit", () => {
  server.close();
  process.exit(0);
});
