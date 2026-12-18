# Contributing

Thanks for helping improve APM Lens for Datadog. Bug reports, fixes and support for more frameworks are all welcome.

## Getting started

You need Node.js 20 or later and npm.

```bash
git clone https://github.com/aios-inc/apm-lens-vscode.git
cd apm-lens-vscode
npm install
```

Press <kbd>F5</kbd> in VS Code to launch an Extension Development Host, or run `npm run demo` to open VS Code with the extension, a sample workspace and a mock Datadog API. Neither needs a Datadog account.

## Scripts

| Command                    | What it does                                            |
| -------------------------- | ------------------------------------------------------- |
| `npm run build`            | Bundles the extension to `dist/extension.js` (esbuild)  |
| `npm test`                 | Runs the unit tests (Vitest)                            |
| `npm run test:integration` | Runs the extension in a real VS Code against a mock API |
| `npm run demo`             | Opens VS Code with a sample workspace and the mock API  |
| `npm run typecheck`        | Type checks the source                                  |
| `npm run format`           | Formats every file with Prettier                        |
| `npm run format:check`     | Checks formatting without writing                       |
| `npm run package`          | Builds `apm-lens-datadog-<version>.vsix`                |

Run `npm run format:check && npm run typecheck && npm test && npm run test:integration` before you open a pull request. CI runs the same checks.

## Project layout

- `src/parser.ts` turns a TypeScript file into routes and methods.
- `src/resources.ts` turns those into Datadog resource names and normalizes them.
- `src/insights.ts` builds the metrics queries, detects the route span name and caches results.
- `src/datadog.ts` is the Datadog API client.
- `src/providers.ts` and `src/render.ts` draw the lenses and hovers.
- `test/unit/` covers each module with a fake client; `test/integration/` drives a real VS Code against `test/integration/mock-datadog.mjs`.

## Guidelines

- Never send source code, file names or folder names to Datadog. **Show What Is Sent** must list every request.
- Add or update tests for every change in behavior.
- Use neutral example data, such as `tickets-api` or `GET /api/tickets/:id`.

## Commits and pull requests

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/), for example `feat: detect hapi routes` or `fix: match @All routes`. Keep pull requests focused on one change and describe what you changed and why.

## Releases

1. Bump `version` in `package.json` and add a section to `CHANGELOG.md`.
2. Merge to `main`, then push a matching tag: `git tag v0.2.0 && git push origin v0.2.0`.
3. The Release workflow runs every check, publishes to the VS Code Marketplace and Open VSX, and attaches the `.vsix` to a GitHub release.

Publishing needs two repository secrets: `VSCE_PAT` (an Azure DevOps token with the Marketplace **Manage** scope for the `aios-inc` publisher) and `OVSX_PAT` (an Open VSX access token). A store whose secret is missing is skipped.
