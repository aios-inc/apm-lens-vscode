import * as vscode from "vscode";
import { type Credentials, DatadogClient, DatadogError } from "./datadog";

const SECRET_KEY = "datadogObserve.credentials";

export async function loadCredentials(
  secrets: vscode.SecretStorage
): Promise<Credentials | undefined> {
  const raw = await secrets.get(SECRET_KEY);
  if (!raw) return undefined;
  try {
    const c = JSON.parse(raw) as Credentials;
    if (c.kind === "keys" && c.apiKey && c.appKey) return c;
    if (c.kind === "token" && c.token) return c;
  } catch {
    // Corrupt entry: treat as signed out.
  }
  return undefined;
}

export async function clearCredentials(secrets: vscode.SecretStorage): Promise<void> {
  await secrets.delete(SECRET_KEY);
}

export function onCredentialsChanged(
  secrets: vscode.SecretStorage,
  listener: () => void
): vscode.Disposable {
  return secrets.onDidChange((e) => {
    if (e.key === SECRET_KEY) listener();
  });
}

/** Ask for keys or a token, check them against Datadog, and store them in SecretStorage. */
export async function promptAndStoreCredentials(
  secrets: vscode.SecretStorage,
  makeClient: (c: Credentials) => DatadogClient
): Promise<boolean> {
  const mode = await vscode.window.showQuickPick(
    [
      {
        label: "API key + Application key",
        description: "Recommended",
        detail: "Scope the application key to timeseries_query and apm_read.",
        value: "keys" as const,
      },
      {
        label: "Access token",
        detail: "A personal or service access token, sent as a Bearer token.",
        value: "token" as const,
      },
    ],
    { title: "Datadog Observe: Sign In", placeHolder: "How do you want to authenticate?" }
  );
  if (!mode) return false;

  let credentials: Credentials;
  if (mode.value === "keys") {
    const apiKey = await askSecret("Datadog API key", "Organization Settings → API Keys");
    if (!apiKey) return false;
    const appKey = await askSecret(
      "Datadog application key",
      "Organization Settings → Application Keys (scopes: timeseries_query, apm_read)"
    );
    if (!appKey) return false;
    credentials = { kind: "keys", apiKey, appKey };
  } else {
    const token = await askSecret("Datadog access token", "Personal or service access token");
    if (!token) return false;
    credentials = { kind: "token", token };
  }

  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Checking Datadog credentials…" },
      () => makeClient(credentials).validate()
    );
  } catch (err) {
    const message = err instanceof DatadogError ? err.message : String(err);
    void vscode.window.showErrorMessage(`Datadog Observe: ${message}`);
    return false;
  }

  await secrets.store(SECRET_KEY, JSON.stringify(credentials));
  void vscode.window.showInformationMessage("Datadog Observe: signed in.");
  return true;
}

async function askSecret(title: string, prompt: string): Promise<string | undefined> {
  const value = await vscode.window.showInputBox({
    title,
    prompt,
    password: true,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : "Required"),
  });
  return value?.trim() || undefined;
}
