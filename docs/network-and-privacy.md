# Network and privacy

DSAF `2026.12.4`. This page lists every network access the tool can make, how to turn each one off, and what it writes outside your repository. Each statement was checked against the code named next to it.

## Summary

- The static audit (`dsaf check`, `dsaf audit`, `dsaf hook check`, `dsaf hook stdin`, `dsaf tokens`, `dsaf design-md`, `dsaf figma-diff`, `dsaf doctor` checks, the MCP server tools) reads local files only and sends nothing over the network. `figma-diff` reads a Figma export file from disk; it does not call the Figma API.
- The tool has no telemetry, no analytics and no crash reporting.
- Without being given an address, the tool makes one kind of request: a version lookup against the npm registry (section 1).
- A browser audit opens the URLs you give it, and `--storybook <URL>` makes the tool itself fetch the Storybook index from that URL (section 2).
- The tool does not listen on any port. `dsaf mcp` talks over stdin and stdout.
- Set `DSAF_OFFLINE=1` to stop the version lookup everywhere.
- CODEOWNERS e-mail addresses are masked in the reports that carry owners (section 5).

## 1. Version lookup (the only request the tool makes on its own)

Code: `skill/scripts/update-check.mjs` (`checkLatestVersion`). The code has two `fetch` calls: this one, and the Storybook index in section 2.

| | |
|---|---|
| Request | `GET https://registry.npmjs.org/%40cyberskill%2Fdsaf/latest` |
| Sent | The URL and an `accept: application/json` header, plus whatever Node's built-in `fetch` adds by default. No body. No project path, file name, finding or machine identifier. |
| Read from the reply | The `version` field. |
| Timeout | 1.2 s for the notice and for `doctor`, 1.5 s for `dsaf update`. A failure or timeout is ignored. |
| Cache | The answer is stored for 24 hours in `~/.dsaf/update-check.json` (`latestVersion`, `checkedAt`, `registryUrl`). No request is made while the cache is fresh. |

Who triggers it:

| Trigger | When |
|---|---|
| Update notice after a command (`bin/dsaf.mjs`) | After a run of commands such as `check`, `audit`, `fix`, `setup`, `tokens`, `runtime`. Never for `mcp`, `hook`, `integrity`, `verify`, `version`, `update`, `upgrade`, `doctor`, `help`, `recon`, `manifest`, `ds-manifest`, `rules`; never with `--json`, `--sarif`, `--github`, `--help`, `--self-test`, `--offline`, `--format json\|sarif\|dense`; never for `figma-diff` unless it is run with another `--format` (its default output is JSON); never when the command exited 2; never when `CI=true`, `DSAF_NO_UPDATE_CHECK=1` or `DSAF_OFFLINE=1`. |
| `dsaf update`, `dsaf update --check` | Every run whose cache is older than 24 hours, unless `--offline` is passed. `CI=true` and `DSAF_NO_UPDATE_CHECK=1` do not stop it. |
| `dsaf doctor` and the MCP tool `dsaf_doctor` | Every run whose cache is older than 24 hours, unless `--offline` (tool argument `offline`) is passed, `CI=true`, or `DSAF_NO_UPDATE_CHECK=1`. |
| The GitHub Action (`action.yml`) | Once per run, for the "update available" notice, unless `DSAF_NO_UPDATE_CHECK=1` is set on the step. |

How to turn it off (each variable accepts `1` or `true`):

| Switch | Effect |
|---|---|
| `DSAF_OFFLINE=1` | No version lookup from any command, including `dsaf update` and `dsaf doctor`. Only the cache file is read. It does not affect the browser audits in section 2. |
| `DSAF_NO_UPDATE_CHECK=1` | No update notice, no lookup in `doctor` and in the GitHub Action. `dsaf update` still asks the registry; use `--offline` or `DSAF_OFFLINE=1` there. |
| `CI=true` (or `CI=1`) | Same as `DSAF_NO_UPDATE_CHECK=1` for the notice and `doctor`. GitHub Actions and GitLab CI set it. Azure DevOps and Jenkins do not; set `DSAF_OFFLINE=1` there. |
| `--offline` | On `dsaf update` and `dsaf doctor`: no request for that run. |

Private registry and proxy:

- `npm_config_registry` (or `NPM_CONFIG_REGISTRY`) with an `http(s)://` value replaces `https://registry.npmjs.org`. The request becomes `<registry>/%40cyberskill%2Fdsaf/latest`. `npm` and `npx` export this variable to the processes they start when you have a registry configured.
- `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` and `NO_PROXY` (either case): Node's built-in `fetch` uses them only when Node is started with `NODE_USE_ENV_PROXY=1` or `--use-env-proxy` (Node 22.21 or later, Node 24). When a proxy variable applies to the registry URL and Node would connect directly, DSAF skips the request instead of going around the proxy; `dsaf update` then prints `proxy_set_but_node_env_proxy_off`. To use the proxy, set `NODE_USE_ENV_PROXY=1`.
- `DSAF_UPDATE_CACHE=<file>` or `DSAF_UPDATE_CACHE_DIR=<dir>` moves the cache file.

## 2. Browser audits open the URLs you give them

Code: `skill/scripts/audit-runtime.mjs`. A browser is started only by `dsaf runtime`, `dsaf inspect`, and by `dsaf check` / `dsaf audit` when you pass `--url`, `--storybook` or `--cdp`. Without those flags `check` and `audit` are static.

| What | Network access |
|---|---|
| `--url <file or directory>` | Local HTML files are opened from disk. |
| `--url <http(s) URL>`, `--routes` | The browser loads that address. |
| `--storybook <URL>` | The tool itself (Node's `fetch`, not the browser) requests `<URL>/index.json`, then `<URL>/stories.json` if the first fails, and the browser loads each story. `DSAF_OFFLINE` and the proxy check of section 1 do not apply to this request. A local `index.json` path is read from disk. |
| `--cdp <port or URL>` | The tool connects to a browser you already run. |
| `--lighthouse` | Runs only for an `http(s)` page and together with `--cdp`: the `lighthouse` package from your `node_modules` audits that page through the same browser. Lighthouse is third-party code; DSAF passes it the URL and the debugging port and reads the four category scores. |
| `dsaf recon <URL>` | No request. The URL text is classified; nothing is fetched. |
| `dsaf figma-diff`, `--figma <file>` | No request. Figma variables are read from a JSON export on disk. |
| Any audited page | The page loads whatever it references (fonts, scripts, images, API calls). DSAF does not block these requests. It does stop the page from taking its tab to another kind of address: a web page cannot navigate to `file:` or `data:`, a local file cannot navigate outside its own directory or to the web, and popups are closed (`--same-origin-only` also blocks leaving the starting origin; with `--cdp` only the audited tab is restricted). Chromium runs in its OS sandbox unless you pass `--no-sandbox` or set `DSAF_NO_SANDBOX=1`. Audit a page with no external references, or run the job in a network sandbox, when that matters. |

Playwright, `axe-core` and Lighthouse are not bundled and are never downloaded by DSAF. They are looked up in this order: DSAF's own install or `NODE_PATH`, then the project of the current directory, then the project of the audited target (`dsaf runtime`, `dsaf inspect` and `check` / `audit --url` only; never from the MCP server or `dsaf doctor`). The search stops at the first directory with a `package.json` or `.git` and skips directories that are world-writable or owned by another user. Those three commands execute the Playwright they find, so run them only on projects whose `node_modules` you trust. `dsaf doctor` only checks that Playwright is present; `axe-core` is injected from that local file, not from a CDN. When Playwright is missing, `dsaf runtime` and `dsaf inspect` stop with exit code 2, and so do `dsaf check` / `dsaf audit` with `--url` unless `--allow-soft-skip` is passed (then the static checks run and the verdict is `soft_skip`); nothing is downloaded. See [exit codes](exit-codes.md).

## 3. `npx` and generated configuration

`npx -y @cyberskill/dsaf@<version> ...` is npm downloading the package, not DSAF. It follows your npm configuration (registry, proxy, certificates). `npx` looks in the current directory first: run inside a checkout you do not trust, it runs that checkout's `node_modules` copy of the package and honours its `.npmrc`.

Generated configuration inside a repository pins the exact installed version, so a new release is never executed without a reviewed change. The user-scope MCP entry instead points at the DSAF install by absolute path:

| Generated by | File | Content |
|---|---|---|
| `dsaf setup --scope project`, `dsaf mcp install --scope project` | `.mcp.json`, `.cursor/mcp.json`, `.codex/mcp.json`, `.agent/mcp.json` | `npx -y @cyberskill/dsaf@2026.12.4 mcp` |
| `dsaf setup`, `dsaf mcp install` with `--scope user` | The same clients' files in your home directory | `node <absolute path>/bin/dsaf.mjs mcp` when DSAF is installed (globally or as a dev dependency). When the command itself was run through `npx`, there is no stable path: the entry is `npx --prefix ~/.dsaf/npx -y @cyberskill/dsaf@2026.12.4 mcp`, and the command tells you to install DSAF and run it again. |
| `dsaf setup --with-hook`, `dsaf hook install` | `.claude/settings.json`, `.cursor/hooks.json`, `.codex/hooks.json` | `npx -y @cyberskill/dsaf@2026.12.4 hook stdin` |
| `dsaf setup --with-ci` | `.github/workflows/dsaf-gate.yml` | `uses: cyberskill-official/dsaf@v2026.12.4` |
| `dsaf setup --with-auto-update` | `.github/workflows/dsaf-auto-update.yml` | `npx -y @cyberskill/dsaf@latest update . --all-agents --json`, weekly. This is the one generated file that follows the registry: it exists to move the pins above and open a pull request. It does not touch `.github/workflows/`, because the default token may not edit workflows; move the pin in `dsaf-gate.yml` by hand or with Dependabot. |

- `--track-latest` on `setup`, `mcp install` and `hook install` writes the unpinned forms instead (`@cyberskill/dsaf@latest`, `npx -y @cyberskill/dsaf`, `cyberskill-official/dsaf@v2026`).
- `dsaf update` moves an older pinned version in MCP, hook and workflow files to the version of the CLI that runs it. Unpinned forms are left as they are. A path-based MCP entry is never rewritten: it is reported as up to date, outdated (the install it points at is older) or broken (the install is gone; run `dsaf setup` again). On Windows a `node.cmd` or `npx.cmd` in the root of the opened project can still be picked up by the client; open only projects you trust.
- No network at all: add `@cyberskill/dsaf` as a dev dependency from your internal registry, then use `dsaf hook install --local` (the hook runs `node <path>/dsaf-hook.mjs`, no `npx`) and set the MCP command to the installed binary.

The GitHub Action runs the CLI that is checked out with the action (`dsaf-version: bundled`, the default). Setting `dsaf-version` to a version or tag makes it run `npx --yes @cyberskill/dsaf@<that>`. With `upload-sarif: "true"` it uploads the SARIF file to GitHub code scanning, and with `comment-pr: "true"` it writes a pull request comment through the GitHub API. Both inputs default to `"true"`; set them to `"false"` to keep the results inside the job.

## 4. What is written outside the repository

| Path | Written by | Content |
|---|---|---|
| `~/.dsaf/update-check.json` | The version lookup | Latest version, time of the check, registry URL. Nothing is written when `HOME` is empty. |
| Agent skill directories in your home directory | `dsaf setup` and `dsaf install-skill` with `--scope user` (the default for `setup`) | A copy of the DSAF skill. |
| `~/.dsaf/npx/` | `dsaf setup` / `dsaf mcp install` with `--scope user`, only when run through `npx` | An empty directory that the generated `npx --prefix` entry points at. |
| `~/.claude.json`, `~/.cursor/mcp.json`, `~/.codex/mcp.json`, `~/.gemini/antigravity/mcp_config.json` | `dsaf setup` and `dsaf mcp install` with `--scope user` | One `mcpServers.dsaf` entry; other keys are kept. |
| The system temporary directory | Some commands | Scratch directories named `dsaf-*`, removed when the command ends. |
| `~/.dsaf/cache-key` | The first run with `--cache` or `--cache-dir` when `DSAF_CACHE_KEY` is not set | A random key (mode 0600) that names the cache entries, so entries that arrive with a checkout are never used. |
| `.dsaf/cache/` under the working directory (or the `--cache-dir` you pass) | `hook check`, `check`, `audit` with `--cache` | Per-file scan results. Not written without `--cache` or `--cache-dir`. |

Use `--scope project` to keep skill and MCP files inside the repository, and `--dry-run` to see the paths first. Everything else (reports, SARIF, baselines, `.dsaf/`, `.dsaf-guardrails/`) is written inside the target directory or to the path you pass.

## 5. What the reports contain

Reports are written only to the paths you pass (`--sarif`, `--junit`, `--gitlab-codequality`, `--metrics`, `--wcag-summary`, `--html`, `--out`, `--findings-ndjson`) or to stdout. Nothing is uploaded by the CLI.

- File paths in findings are relative to the git root. `dsaf config` and, outside a git repository, commands other than `check`, `audit`, `hook check`, `tokens` and `waivers list` print absolute paths of the target (see [schemas](schemas.md)).
- When the repository has a CODEOWNERS file, findings in JUnit, GitLab Code Quality and metrics output carry `owners`. An e-mail owner keeps its first character and its domain: an owner written as `jane.doe` at `corp.example` appears as `j***` at `corp.example`. `@handles` and `@org/team` names are written as they are.
- `--metrics` output has counts only, no file paths.

## 6. Check it yourself

```bash
# No request leaves the machine; the result says where the answer came from.
DSAF_OFFLINE=1 npx -y @cyberskill/dsaf@2026.12.4 update --check --json
# -> "cli": { ..., "reason": "offline_cache_miss" }   (or "fromCache": true)
```

The self-test `node skill/scripts/update-check.mjs --self-test` asserts that `DSAF_OFFLINE=1` makes zero requests and that a configured proxy is not bypassed.
