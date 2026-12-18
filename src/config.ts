import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { isTimeRange, type TimeRange } from "./format";
import type { Scope } from "./insights";

export const SECTION = "datadogObserve";

export interface GlobalSettings {
  enabled: boolean;
  site: string;
  apiBaseUrl: string;
  timeRange: TimeRange;
  showMethods: boolean;
}

export interface DocumentSettings {
  scope: Scope;
  routePrefix: string;
  /** Where the service name came from, for "Show What Is Sent". */
  serviceSource: "setting" | "package.json";
}

export function globalSettings(): GlobalSettings {
  const c = vscode.workspace.getConfiguration(SECTION);
  const range = c.get<string>("timeRange", "24h");
  return {
    enabled: c.get<boolean>("enabled", true),
    site: c.get<string>("site", "datadoghq.com") || "datadoghq.com",
    apiBaseUrl: c.get<string>("apiBaseUrl", "").trim(),
    timeRange: isTimeRange(range) ? range : "24h",
    showMethods: c.get<boolean>("showMethods", true),
  };
}

/** Settings for one document; resource-scoped settings can differ per workspace folder. */
export async function documentSettings(
  doc: vscode.TextDocument
): Promise<DocumentSettings | undefined> {
  const c = vscode.workspace.getConfiguration(SECTION, doc.uri);
  const configured = c.get<string>("service", "").trim();
  let service = configured;
  let serviceSource: DocumentSettings["serviceSource"] = "setting";
  if (!service && doc.uri.scheme === "file") {
    service = (await nearestPackageName(path.dirname(doc.uri.fsPath))) ?? "";
    serviceSource = "package.json";
  }
  if (!service) return undefined;

  return {
    scope: {
      service,
      env: c.get<string>("env", "prod").trim(),
      routeOperation:
        c.get<string>("routeOperation", "express.request").trim() || "express.request",
      methodOperation: c.get<string>("methodOperation", "app.method").trim() || "app.method",
      timeRange: globalSettings().timeRange,
    },
    routePrefix: c.get<string>("routePrefix", ""),
    serviceSource,
  };
}

const packageNameCache = new Map<string, string | null>();

export function clearPackageNameCache(): void {
  packageNameCache.clear();
}

/** `name` from the closest package.json at or above `dir`, without leaving the workspace folder. */
async function nearestPackageName(dir: string): Promise<string | undefined> {
  const stopAt = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(dir))?.uri.fsPath;
  const visited: string[] = [];
  let current = dir;
  let found: string | null = null;

  for (;;) {
    const cached = packageNameCache.get(current);
    if (cached !== undefined) {
      found = cached;
      break;
    }
    visited.push(current);
    const name = await readPackageName(path.join(current, "package.json"));
    if (name) {
      found = name;
      break;
    }
    const parent = path.dirname(current);
    if (parent === current || (stopAt && current === stopAt)) break;
    current = parent;
  }

  for (const v of visited) packageNameCache.set(v, found);
  return found ?? undefined;
}

async function readPackageName(file: string): Promise<string | undefined> {
  try {
    const json = JSON.parse(await fs.readFile(file, "utf8")) as { name?: unknown };
    // dd-trace uses package.json's name as the service when DD_SERVICE isn't set.
    return typeof json.name === "string" && json.name ? json.name : undefined;
  } catch {
    return undefined;
  }
}
