import * as vscode from "vscode";
import { documentSettings, globalSettings } from "./config";
import { tracesExplorerUrl, traceUrl } from "./datadog";
import { type Insights, type Scope, spanSearchQuery, statsFor, windowFor } from "./insights";
import { parseSource, type Target } from "./parser";
import { hoverMarkdown, lensTitle, lensTooltip } from "./render";

export const OPEN_COMMAND = "apmLens.openInDatadog";

/** How long a hover waits for Datadog before showing what it already has. */
const HOVER_TIMEOUT_MS = 4000;

export interface ProviderDeps {
  insights: Insights;
  isSignedIn: () => boolean;
}

interface Analyzed {
  scope: Scope;
  targets: Target[];
}

async function analyze(
  doc: vscode.TextDocument,
  insights: Insights
): Promise<Analyzed | undefined> {
  const settings = await documentSettings(doc);
  if (!settings) return undefined;
  const { targets } = parseSource(doc.getText(), doc.fileName, settings.routePrefix);
  const showMethods = globalSettings().showMethods;
  const shown = showMethods ? targets : targets.filter((t) => t.kind === "route");
  const needsRoutes = shown.some((t) => t.kind === "route");
  return {
    scope: needsRoutes ? await insights.resolveScope(settings.scope) : settings.scope,
    targets: shown,
  };
}

export function explorerUrlFor(scope: Scope, target: Target, now = Date.now()): string {
  const { fromMs, toMs } = windowFor(scope.timeRange, now);
  return tracesExplorerUrl(globalSettings().site, spanSearchQuery(scope, target), fromMs, toMs);
}

export class LensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;
  private readonly subscription: { dispose(): void };

  constructor(private readonly deps: ProviderDeps) {
    this.subscription = deps.insights.onDidChange(() => this.changed.fire());
  }

  refresh(): void {
    this.changed.fire();
  }

  dispose(): void {
    this.subscription.dispose();
    this.changed.dispose();
  }

  async provideCodeLenses(doc: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    if (!globalSettings().enabled || !this.deps.isSignedIn()) return [];
    const analyzed = await analyze(doc, this.deps.insights);
    if (!analyzed || analyzed.targets.length === 0) return [];
    const { scope, targets } = analyzed;

    const routes = targets.some((t) => t.kind === "route")
      ? this.deps.insights.peek(scope, "routes")
      : undefined;
    const methods = targets.some((t) => t.kind === "method")
      ? this.deps.insights.peek(scope, "methods")
      : undefined;

    const lenses: vscode.CodeLens[] = [];
    for (const target of targets) {
      const stats = statsFor(target.kind === "route" ? routes : methods, target);
      if (!stats) continue;
      const range = new vscode.Range(target.line, 0, target.line, 0);
      lenses.push(
        new vscode.CodeLens(range, {
          title: lensTitle(target, stats, scope.timeRange),
          tooltip: lensTooltip(target, scope),
          command: OPEN_COMMAND,
          arguments: [explorerUrlFor(scope, target)],
        })
      );
    }
    return lenses;
  }
}

export class HoverProvider implements vscode.HoverProvider {
  constructor(private readonly deps: ProviderDeps) {}

  async provideHover(
    doc: vscode.TextDocument,
    position: vscode.Position
  ): Promise<vscode.Hover | undefined> {
    if (!globalSettings().enabled || !this.deps.isSignedIn()) return undefined;
    const analyzed = await analyze(doc, this.deps.insights);
    if (!analyzed) return undefined;
    const target = analyzed.targets.find(
      (t) =>
        t.name.line === position.line &&
        position.character >= t.name.start &&
        position.character <= t.name.end
    );
    if (!target) return undefined;

    const { scope } = analyzed;
    const kind = target.kind === "route" ? "routes" : "methods";
    const insights = this.deps.insights;

    const current = statsFor(await withTimeout(insights.get(scope, kind)), target);
    if (!current) return undefined;

    const [previousTable, errors] = await Promise.all([
      withTimeout(insights.previous(scope, kind)),
      current.errors > 0 ? withTimeout(insights.recentErrors(scope, target)) : undefined,
    ]);

    const site = globalSettings().site;
    const md = new vscode.MarkdownString(
      hoverMarkdown({
        target,
        scope,
        stats: current,
        previous: statsFor(previousTable, target),
        errors: errors ?? [],
        explorerUrl: explorerUrlFor(scope, target),
        traceUrl: (id) => traceUrl(site, id),
      })
    );
    md.isTrusted = false;
    const n = target.name;
    return new vscode.Hover(md, new vscode.Range(n.line, n.start, n.line, n.end));
  }
}

async function withTimeout<T>(promise: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), HOVER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
