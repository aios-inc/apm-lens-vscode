import * as vscode from "vscode";
import { clearPackageNameCache, documentSettings, globalSettings, SECTION } from "./config";
import {
  clearCredentials,
  loadCredentials,
  onCredentialsChanged,
  promptAndStoreCredentials,
} from "./credentials";
import { type Credentials, DatadogClient } from "./datadog";
import { TIME_RANGES, type TimeRange } from "./format";
import { Insights, spanSearchQuery, windowFor } from "./insights";
import { parseSource } from "./parser";
import { HoverProvider, LensProvider, OPEN_COMMAND } from "./providers";
import { rawResourceName } from "./resources";

const SELECTOR: vscode.DocumentSelector = [
  { language: "typescript", scheme: "file" },
  { language: "typescript", scheme: "untitled" },
];

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  let credentials: Credentials | undefined = await loadCredentials(context.secrets);
  // Integration tests and the demo can't type into the sign-in prompt. Never honored in an
  // installed extension (production mode).
  const testCredentials = process.env.DATADOG_OBSERVE_TEST_CREDENTIALS;
  if (context.extensionMode !== vscode.ExtensionMode.Production && testCredentials) {
    credentials = JSON.parse(testCredentials) as Credentials;
  }
  let client: DatadogClient | undefined;

  const makeClient = (c: Credentials) => {
    const g = globalSettings();
    return new DatadogClient({
      site: g.site,
      apiBaseUrl: g.apiBaseUrl || undefined,
      credentials: c,
    });
  };
  const rebuildClient = () => {
    client = credentials ? makeClient(credentials) : undefined;
  };
  rebuildClient();

  const insights = new Insights(() => client);
  const deps = { insights, isSignedIn: () => credentials !== undefined };
  const lenses = new LensProvider(deps);

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  status.command = "datadogObserve.menu";
  const updateStatus = () => {
    const g = globalSettings();
    const error = insights.lastError;
    if (!credentials) {
      status.text = "$(graph) Datadog: Sign in";
      status.tooltip = "Datadog Observe: set your Datadog keys";
      status.command = "datadogObserve.signIn";
    } else if (!g.enabled) {
      status.text = "$(graph) Datadog: off";
      status.tooltip = "Datadog Observe is turned off";
      status.command = "datadogObserve.menu";
    } else if (error) {
      status.text = `$(warning) Datadog ${g.timeRange}`;
      status.tooltip = `Datadog Observe: ${error.message}`;
      status.command = "datadogObserve.menu";
    } else {
      status.text = `$(graph) Datadog ${g.timeRange}`;
      status.tooltip = `Datadog Observe: ${TIME_RANGES[g.timeRange].label}`;
      status.command = "datadogObserve.menu";
    }
  };
  updateStatus();
  status.show();

  const refreshAll = () => {
    clearPackageNameCache();
    insights.clear();
    lenses.refresh();
    updateStatus();
  };

  context.subscriptions.push(
    status,
    lenses,
    insights.onDidChange(updateStatus),
    vscode.languages.registerCodeLensProvider(SELECTOR, lenses),
    vscode.languages.registerHoverProvider(SELECTOR, new HoverProvider(deps)),

    onCredentialsChanged(context.secrets, async () => {
      credentials = await loadCredentials(context.secrets);
      rebuildClient();
      refreshAll();
    }),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration(SECTION)) return;
      if (
        e.affectsConfiguration(`${SECTION}.site`) ||
        e.affectsConfiguration(`${SECTION}.apiBaseUrl`)
      ) {
        rebuildClient();
      }
      refreshAll();
    }),

    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.fileName.endsWith("package.json")) clearPackageNameCache();
    }),

    vscode.commands.registerCommand(OPEN_COMMAND, (url: string) =>
      vscode.env.openExternal(vscode.Uri.parse(url))
    ),

    vscode.commands.registerCommand("datadogObserve.signIn", () =>
      promptAndStoreCredentials(context.secrets, makeClient)
    ),

    vscode.commands.registerCommand("datadogObserve.signOut", async () => {
      await clearCredentials(context.secrets);
      void vscode.window.showInformationMessage("Datadog Observe: signed out.");
    }),

    vscode.commands.registerCommand("datadogObserve.toggle", async () => {
      const c = vscode.workspace.getConfiguration(SECTION);
      await c.update("enabled", !globalSettings().enabled, vscode.ConfigurationTarget.Global);
    }),

    vscode.commands.registerCommand("datadogObserve.setTimeRange", async () => {
      const current = globalSettings().timeRange;
      const pick = await vscode.window.showQuickPick(
        (Object.keys(TIME_RANGES) as TimeRange[]).map((r) => ({
          label: r,
          description: TIME_RANGES[r].label,
          picked: r === current,
        })),
        { title: "Datadog Observe: Time Range" }
      );
      if (!pick) return;
      await vscode.workspace
        .getConfiguration(SECTION)
        .update("timeRange", pick.label, vscode.ConfigurationTarget.Global);
    }),

    vscode.commands.registerCommand("datadogObserve.refresh", refreshAll),

    vscode.commands.registerCommand("datadogObserve.showWhatIsSent", () =>
      showWhatIsSent(insights, () => client)
    ),

    vscode.commands.registerCommand("datadogObserve.menu", async () => {
      const g = globalSettings();
      const items: (vscode.QuickPickItem & { command: string })[] = [
        {
          label: "$(clock) Time range",
          description: g.timeRange,
          command: "datadogObserve.setTimeRange",
        },
        { label: "$(refresh) Refresh", command: "datadogObserve.refresh" },
        {
          label: g.enabled ? "$(eye-closed) Turn off" : "$(eye) Turn on",
          command: "datadogObserve.toggle",
        },
        {
          label: "$(info) Show what is sent for this file",
          command: "datadogObserve.showWhatIsSent",
        },
        credentials
          ? { label: "$(sign-out) Sign out", command: "datadogObserve.signOut" }
          : { label: "$(sign-in) Sign in", command: "datadogObserve.signIn" },
      ];
      const error = insights.lastError;
      const pick = await vscode.window.showQuickPick(items, {
        title: "Datadog Observe",
        placeHolder: error ? `Last error: ${error.message}` : undefined,
      });
      if (pick) await vscode.commands.executeCommand(pick.command);
    })
  );
}

export function deactivate(): void {}

/** Open a read-only document listing exactly what the extension sends for the active file. */
async function showWhatIsSent(
  insights: Insights,
  getClient: () => DatadogClient | undefined
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showInformationMessage("Datadog Observe: open a TypeScript file first.");
    return;
  }
  const doc = editor.document;
  const settings = await documentSettings(doc);
  const g = globalSettings();
  const lines: string[] = ["# Datadog Observe: what is sent for this file", ""];

  if (!settings) {
    lines.push(
      "Nothing. No Datadog service is configured for this file: set `datadogObserve.service`",
      "or add a package.json with a `name` above it."
    );
  } else {
    const { scope } = settings;
    const { targets } = parseSource(doc.getText(), doc.fileName, settings.routePrefix);
    const shown = g.showMethods ? targets : targets.filter((t) => t.kind === "route");
    const kinds = [
      ...(shown.some((t) => t.kind === "route") ? (["routes"] as const) : []),
      ...(shown.some((t) => t.kind === "method") ? (["methods"] as const) : []),
    ];

    lines.push(
      `- Service: \`${scope.service}\` (from ${settings.serviceSource === "setting" ? "settings" : "package.json"})`,
      `- Env: ${scope.env ? `\`${scope.env}\`` : "every env"}`,
      `- Time range: ${TIME_RANGES[scope.timeRange].label}`,
      `- Site: \`${g.site}\``,
      "",
      "Source code, file names and folder names are never sent. Credentials go only in the",
      "`DD-API-KEY` / `DD-APPLICATION-KEY` (or `Authorization`) headers, which are not shown here.",
      "",
      "## Resources found in this file",
      ""
    );
    if (shown.length === 0) lines.push("None.");
    for (const t of shown) lines.push(`- line ${t.line + 1}: \`${rawResourceName(t)}\``);

    lines.push(
      "",
      "## Metrics queries (at most once every 5 minutes per service, shared by every file)",
      "",
      "These name no resource: each returns every resource of the service, and matching happens",
      "in the editor.",
      ""
    );
    const client = getClient();
    if (!client) {
      lines.push("Not signed in, so nothing is sent.");
    } else if (kinds.length === 0) {
      lines.push("None for this file.");
    } else {
      for (const req of insights.describe(scope, [...kinds], client)) {
        lines.push(
          "```http",
          `${req.method} ${req.url}`,
          "",
          JSON.stringify(req.body, null, 2),
          "```",
          ""
        );
      }
      lines.push(
        "The hover also sends the same hits and p95 queries for the previous period.",
        "",
        "## On hover, only for resources with errors (span search, cached 5 minutes)",
        ""
      );
      const { fromMs, toMs } = windowFor(scope.timeRange, Date.now());
      for (const t of shown) {
        const req = client.describeSpanSearch(
          spanSearchQuery(scope, t, "status:error"),
          fromMs,
          toMs,
          3
        );
        const body = req.body as { data: { attributes: { filter: { query: string } } } };
        lines.push(`- \`${body.data.attributes.filter.query}\``);
      }
    }
  }

  const out = await vscode.workspace.openTextDocument({
    language: "markdown",
    content: lines.join("\n"),
  });
  await vscode.window.showTextDocument(out, {
    preview: true,
    viewColumn: vscode.ViewColumn.Beside,
  });
}
