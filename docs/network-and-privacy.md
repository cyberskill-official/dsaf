# Network and Privacy

DSAF is designed for offline-first execution in strict enterprise and Continuous Integration environments. This page documents every network request DSAF can initiate, every switch to disable it, and every file written outside the target repository.

## Summary

- **Zero telemetry:** DSAF includes no analytics, crash reporting, or usage telemetry.
- **Static audits are 100% local:** `dsaf check`, `dsaf audit`, `dsaf hook check`, `dsaf hook stdin`, `dsaf tokens`, `dsaf design-md`, `dsaf figma-diff`, and 14 of the 16 Model Context Protocol tools read local files only and transmit nothing over the network (`figma-diff` reads a Figma export JSON file from disk rather than calling the Figma API). The other two tools are `dsaf_doctor`, which like `dsaf doctor` may look up the latest version (Section 1), and `dsaf_inspect`, which opens the URL you give it in a browser (Section 2).
- **Two autonomous requests:** Without an explicit URL target, DSAF contacts a server for two reasons only: the latest package version on the npm registry, and, during `dsaf update`, whether a DSAF release tag exists on GitHub (Section 1). The `gh` and `git push` commands in a generated workflow run on your own runner (Section 3).
- **Explicit browser targets:** Browser audits navigate strictly to the URLs or Storybook indexes you provide (Section 2).
- **No listening sockets:** `dsaf mcp` communicates exclusively over standard input and output (`stdio`).
- **Disable all update lookups globally:** Set `DSAF_OFFLINE=1`. It stops both.
- **Privacy redaction:** `CODEOWNERS` email addresses are masked in exported reports (Section 5).
- **Git runs isolated:** Git commands on the audited repository do not run anything its own config, hooks, filters or submodules set, and a bare-shaped directory is never used as a repository (Section 7).

## 1. Version lookups

### npm registry

Implementation: `checkLatestVersion` in `skill/scripts/update-check.mjs`.

| Property | Value |
|---|---|
| Request | `GET https://registry.npmjs.org/%40cyberskill%2Fdsaf/latest` |
| Headers / body | DSAF sets `accept: application/json`. Node's built-in `fetch` adds its own fixed headers: `host`, `connection`, `accept-language: *`, `accept-encoding`, `sec-fetch-mode: cors` and `user-agent: node`. No request body, cookie, credential, repository path, file name, finding, or host identifier is sent. |
| Response parsed | Only the `version` field. |
| Timeout | `1.2s` for post-command notices and `dsaf doctor`; `1.5s` for `dsaf update`. Timeouts and errors fail silently without blocking execution. |
| Cache | Cached for 24 hours in `~/.dsaf/update-check.json` (`latestVersion`, `checkedAt`, `registryUrl`). A failed lookup is remembered for 10 minutes (`failedAt`): during that time only `dsaf update` asks the same registry again, and the last known version stays in use. A user name or password in the registry URL is not stored. |

### Release tag on GitHub

Implementation: `resolveAnnualLine` in `skill/scripts/update.mjs`.

| Property | Value |
|---|---|
| Request | `git ls-remote --tags -- https://github.com/cyberskill-official/dsaf.git refs/tags/vYYYY`, run by your `git` without credentials or a prompt. Of your git configuration only proxy and certificate settings are used. |
| When | Only in `dsaf update` (with or without `--check` or `--dry-run`), and only when a workflow of the project uses an older floating `cyberskill-official/dsaf@vYYYY` line. It confirms that the new line exists before the workflow is changed. |
| Timeout | `10s`. On an error or timeout the workflow is left as it is and the command says so. |
| Off | `--offline` or `DSAF_OFFLINE=1`. |

### When registry lookups trigger

| Context | Behavior |
|---|---|
| Post-command update notice (`bin/dsaf.mjs`) | Runs after `check`, `setup`, `audit`, `fix`, `personas`, `adoption`, `classify-diff`, `baseline`, `tokens`, `design-md`, `craft-slop`, `runtime`, `inspect`, `scorecard`, `diff`, `guardrails`, `install-skill`, and `waivers`, with every subcommand and with `--dry-run`, when the 24-hour cache is stale. Skipped for `mcp`, `hook`, `integrity`, `verify`, `version`, `update`, `upgrade`, `doctor`, `help`, `recon`, `config`, `manifest`, `ds-manifest`, and `rules`; skipped when passing `--json`, `--sarif`, `--github`, `--help`, `--self-test`, `--offline`, or `--format json\|sarif\|dense`; skipped when `figma-diff` emits its default JSON; skipped on exit code `2`; skipped when `CI=true`, `DSAF_NO_UPDATE_CHECK=1`, or `DSAF_OFFLINE=1`. |
| `dsaf update`, `dsaf update --check` | Queries the registry when the 24-hour cache is stale unless `--offline` or `DSAF_OFFLINE=1` is set (`CI=true` and `DSAF_NO_UPDATE_CHECK=1` do not block explicit `dsaf update`). |
| `dsaf doctor` and `dsaf_doctor` | Queries when cache is stale unless `--offline` (or `offline: true`), `CI=true`, `DSAF_NO_UPDATE_CHECK=1`, or `DSAF_OFFLINE=1` is active. |
| GitHub Action (`action.yml`) | Runs once per workflow job unless `DSAF_NO_UPDATE_CHECK=1` or `DSAF_OFFLINE=1` is set on the step. |

### Disabling version checks

Every variable accepts `1` or `true`:

| Switch | Effect |
|---|---|
| `DSAF_OFFLINE=1` | Disables all registry requests and the release tag request across every command, including `dsaf update` and `dsaf doctor` (reads local cache only). Does not block explicit browser URLs in Section 2. |
| `DSAF_NO_UPDATE_CHECK=1` | Suppresses post-command notices, `dsaf doctor`, and GitHub Action update checks (`dsaf update` still connects unless `--offline` or `DSAF_OFFLINE=1` is set). |
| `CI=true` (or `CI=1`) | Equivalent to `DSAF_NO_UPDATE_CHECK=1` for notices and `doctor`. GitHub Actions and GitLab CI set this automatically; Azure DevOps and Jenkins require `DSAF_OFFLINE=1`. |
| `--offline` | Disables these lookups for a single `dsaf update` or `dsaf doctor` invocation. |

### Private registries and proxies

- `npm_config_registry` (or `NPM_CONFIG_REGISTRY`) with an `http(s)://` URL replaces `https://registry.npmjs.org`.
- When `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, or `NO_PROXY` applies to the registry URL while Node's built-in `fetch` does not have `NODE_USE_ENV_PROXY=1` (or `--use-env-proxy` on Node 22.21+ / 24), DSAF skips the lookup rather than bypassing your proxy (`dsaf update` reports `proxy_set_but_node_env_proxy_off`). Set `NODE_USE_ENV_PROXY=1` to route requests through the proxy.
- Relocate the cache path with `DSAF_UPDATE_CACHE=<file>` or `DSAF_UPDATE_CACHE_DIR=<dir>`.

## 2. Browser verification URLs

Browser processes launch only during `dsaf runtime`, `dsaf inspect`, and `dsaf check` / `dsaf audit` with `--url`, `--storybook`, or `--cdp`.

| Target or flag | Network activity |
|---|---|
| `--url <file-or-dir>` | Loads local HTML files from disk. |
| `--url <http(s)-url>`, `--routes` | Navigates Chromium, Firefox, or WebKit to the supplied address. |
| `--storybook <url>` | Node `fetch` requests `<url>/index.json` (falling back to `<url>/stories.json`), then the browser opens each story. Local `index.json` paths read from disk. |
| `--cdp <port-or-url>` | Attaches to an already-running browser instance over Chrome DevTools Protocol. |
| `--lighthouse` | Executes the local `lighthouse` package from `node_modules` over the `--cdp` endpoint for HTTP(S) pages. |
| `dsaf recon <url>` | Inspects URL strings statically; performs zero network requests. |
| `dsaf figma-diff`, `--figma <file>` | Reads exported Figma JSON files from disk; never calls the Figma API. |
| Page subresources & navigation guard | Audited pages load whatever external scripts, fonts, or APIs they reference. DSAF blocks web pages from navigating to `file:` or `data:`, blocks local files from navigating outside their directory or onto the web, closes popups, disables browser downloads, and with `--same-origin-only` blocks leaving the initial origin. |

`playwright`, `axe-core`, and `lighthouse` are never downloaded by DSAF. Lookups check DSAF's installation or `NODE_PATH`, then the current working directory, then the target project (`runtime`, `inspect`, and `check`/`audit --url` only — never `mcp` or `doctor`), stopping at `package.json` or `.git` and skipping world-writable or foreign-owned directories. Only run browser commands on target projects whose `node_modules` you trust.

## 3. Package execution (`npx`) and generated configurations

Running `npx -y @cyberskill/dsaf@<version>` delegates package resolution to `npm` (honoring your `.npmrc`, registry, and proxy). Note that `npx` prefers a matching package inside the current directory's `node_modules` if present — only invoke `npx` inside repositories you trust.

Generated repository configurations pin exact installed versions so updates occur only through explicit reviewed changes:

| Generator command | File path | Written entry |
|---|---|---|
| `dsaf setup --scope project`, `dsaf mcp install --scope project` | `.mcp.json`, `.cursor/mcp.json`, `.codex/config.toml`, `.agents/mcp_config.json` | `npx -y @cyberskill/dsaf@2026.12.16 mcp` |
| `dsaf setup`, `dsaf mcp install` (`--scope user`) | Client configuration in home directory | `node <absolute-path>/bin/dsaf.mjs mcp` when installed globally or as a dev dependency (or `npx --prefix ~/.dsaf/npx -y @cyberskill/dsaf@2026.12.16 mcp` when invoked via `npx`). |
| `dsaf setup --with-hook`, `dsaf hook install` | `.claude/settings.json`, `.cursor/hooks.json`, `.codex/hooks.json` | `npx -y @cyberskill/dsaf@2026.12.16 hook stdin` |
| `dsaf setup --with-ci` | `.github/workflows/dsaf-gate.yml` | `uses: cyberskill-official/dsaf@v2026.12.16` |
| `dsaf setup --with-auto-update` | `.github/workflows/dsaf-auto-update.yml` | Weekly `npx -y @cyberskill/dsaf@latest update . --all-agents --json` opening a pull request via `gh` (never modifies `.github/workflows/`). The step that runs the package has no token and runs no npm install scripts; only the push step gets `GH_TOKEN`. |

- Generated workflows pin GitHub's own actions by commit and check out with `persist-credentials: false`.
- Running `dsaf setup`, `dsaf mcp install`, `dsaf hook install` or `dsaf update` again keeps what you added: in an MCP entry only `command` and `args` are written, and in a hook entry only the pinned version is moved.
- `dsaf update <target>` changes that project only, also with `--all-agents`. Installs in your home directory are updated with `--scope user`, or by `dsaf update --all-agents` without a target.
- `--track-latest` writes unpinned `@latest` / `@v2026` references instead.
- `dsaf update` updates pinned repository configurations to match the running CLI version while leaving unpinned references untouched and validating path-based user-scope Model Context Protocol entries.
- **Air-gapped environments:** Install `@cyberskill/dsaf` as a dev dependency from your internal npm mirror, run `dsaf hook install --local`, and point your Model Context Protocol configuration directly to the local package binary.

The GitHub Action defaults to `dsaf-version: bundled` (executing the action checkout's CLI). Setting `dsaf-version` to a version or dist-tag installs `@cyberskill/dsaf@<that>` into an isolated temporary directory under `$RUNNER_TEMP` using `npm install --ignore-scripts` and executes its binary directly via `node`. Passing `upload-sarif: "true"` or `comment-pr: "true"` (both enabled by default) interacts with GitHub APIs; set both to `"false"` to keep artifacts strictly inside the runner.

## 4. Files written outside the target repository

| Path | Created by | Contents |
|---|---|---|
| `~/.dsaf/update-check.json` | Version lookup | Latest version, timestamp, registry URL, time of the last failed lookup (skipped when `HOME` is unset). |
| Home agent skill directories | `dsaf setup` / `dsaf install-skill` (`--scope user`) | Copy of the `dsaf` skill bundle. |
| `~/.dsaf/npx/` | `dsaf setup` / `mcp install` (`--scope user` via `npx`) | Empty prefix directory targeted by fallback `npx` entries. |
| `~/.claude.json`, `~/.cursor/mcp.json`, `~/.codex/config.toml`, `~/.gemini/config/mcp_config.json` | `dsaf setup` / `mcp install` (`--scope user`) | Single `mcpServers.dsaf` entry in the JSON files, single `[mcp_servers.dsaf]` table in Codex `config.toml` (preserves existing servers and every other line). `CLAUDE_CONFIG_DIR` and `CODEX_HOME` move these files. |
| System temp directory | Subprocess tasks | Temporary `dsaf-*` scratch directories cleaned up on exit. `--changed-lines` writes nothing there: the second scan reads the old contents of the changed files from Git into memory. |
| `~/.dsaf/cache-key` | First `--cache` or `--cache-dir` run without `DSAF_CACHE_KEY` | Random `0600` cache namespace key preventing pre-seeded repository caches from affecting verdicts. |
| `.dsaf/cache/` (or `--cache-dir`) | `hook check`, `check`, `audit` with `--cache` | Keyed per-file scan cache. |

Pass `--scope project` to contain skill and Model Context Protocol files within the repository, and `--dry-run` to list every path before anything is written.

## 5. Report contents and redaction

Reports write exclusively to stdout or explicit output paths (`--sarif`, `--junit`, `--gitlab-codequality`, `--metrics`, `--wcag-summary`, `--html`, `--out`, `--findings-ndjson`).

- Finding `.file` paths in JSON outputs are relative to the audited target directory, while Continuous Integration interchange formats (`--sarif`, `--github`, `--junit`, `--gitlab-codequality`) normalize finding paths relative to the Git root inside a repository. Stdout `--json` from `check`, `audit`, `hook check`, and `tokens` (plus `tokens --out <file>` and Model Context Protocol `dsaf_audit`, `dsaf_tokens`, `dsaf_hook_check`) normalizes `target` relative to the Git root inside a repository or `.` outside one, and `config.path` the same way (its file name alone when it lies outside the repository) (`waivers list` emits `file: ".dsaf/waivers.json"` with no `target` field, and `runtime` normalizes `files[].sourcePath` relative to the working directory), whereas `dsaf audit --out <dir>` (`audit-summary.json`, `tokens.json`, and `recon.json`), secondary commands (`config`, `recon`, `personas`, `ds-manifest`, `adoption`, `doctor`, `design-md`, `fix`, `rules --for`, `setup`, `update`, `install-skill`, `mcp install`, `guardrails`), and auxiliary path fields (`sources[]`, `regressionDiff.reportFile`, `findingBaselineDiff.baselineFile`, `runtime.annotatedScreenshots[].path`, `runtime.files[].annotatedScreenshot`, `codeConnect.directory`, and external `designMd.file`) emit resolved paths even inside a Git repository ([JSON Schemas](schemas.md)).
- When `CODEOWNERS` is present, JUnit, GitLab Code Quality, and metrics outputs attach `owners`. Email addresses are redacted to their initial character plus domain (for example `jane.doe` at `corp.example` becomes `j***` at `corp.example`), while `@handle` and `@org/team` entries are preserved.
- `--metrics` emits aggregate counts only, with zero file paths.

## 6. Self-verifying offline behavior

```bash
DSAF_OFFLINE=1 npx -y @cyberskill/dsaf@2026.12.16 update --check --json
# Returns "reason": "offline_cache_miss" or "fromCache": true with zero outbound traffic
```

From a source clone, `node skill/scripts/update-check.mjs --self-test` verifies programmatically that `DSAF_OFFLINE=1` performs zero network requests and that configured proxies are never bypassed.

## 7. Git commands on the audited repository

`--changed`, `--changed-lines`, `rules --diff` / `ds-manifest --diff`, `classify-diff` and the matching MCP tools (`dsaf_hook_check` and `dsaf_audit` with `changedLines`, `dsaf_rules_for` with `diffBase`, `dsaf_classify_diff`) run read-only Git commands (`rev-parse`, `merge-base`, `diff`, `diff-tree`, `status`, `ls-files`, `ls-tree`, `cat-file`, `show`, `config`) inside the target. A repository, or a directory handed to the MCP server, can carry its own `.git/config` or be shaped like a bare repository with its own `config`, and Git honours command-running settings from there. DSAF therefore runs Git as follows:

- Your system and global Git config are not read (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL` set to the null device), except your `safe.directory` entries, which are passed on so a checkout you marked safe still works. Inherited `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_CONFIG_*` and similar variables are dropped, and `GIT_TERMINAL_PROMPT=0` and `GIT_OPTIONAL_LOCKS=0` are set (so `status` does not rewrite the audited index).
- Command-line config, which outranks the repository's own, sets `safe.bareRepository=explicit` (a bare-shaped directory is never used as a repository), `core.fsmonitor=false`, `core.hooksPath` to the null device, `core.pager=cat`, `diff.external=`, `diff.ignoreSubmodules=all` and `diff.submodule=short`, plus `core.sshCommand`, `log.showSignature` and `protocol.*` defaults. Output is never paged (`--no-pager`).
- The settings that change what a diff shows are pinned to Git's own defaults, so the verdict does not depend on `.git/config`: `diff.context`, `diff.interHunkContext`, `diff.algorithm`, `diff.indentHeuristic`, `diff.renames`, `diff.renameLimit`, `diff.noprefix`, `diff.mnemonicPrefix`, `diff.srcPrefix`, `diff.dstPrefix`, `diff.relative`, `diff.orderFile`, `diff.suppressBlankEmpty`, `diff.wsErrorHighlight`, `diff.colorMoved`, `diff.colorMovedWS`, `color.*`, `core.attributesFile`, `core.ignoreStat`, `core.checkStat`, `core.trustctime`, `core.untrackedCache`, `core.bigFileThreshold` and `core.useReplaceRefs`.
- On Windows, `git.exe` is looked up in the absolute directories of `PATH` and started by its full path. Windows would otherwise try the current directory first, which is the audited repository.
- The merge base is read with `diff --raw` and `cat-file --batch`, which run no filter, `textconv` or hook, and only for the paths the diff touches. Names a checkout would refuse (`..`, `.git`) are left out. The contents stay in memory.
- In a partial clone (`git clone --filter=...`), `git diff` itself downloads the old contents of the files it compares from the clone's remote, in one request for each `diff`. `DSAF_OFFLINE=1` does not prevent that; `GIT_NO_LAZY_FETCH=1` (Git 2.45 or later) does. `--changed-lines` never asks for files outside the diff. Because `core.sshCommand` is switched off, a partial clone over ssh needs the contents beforehand (`git diff --stat <merge base>`); without them the run stops with exit `2`.
- `diff` gets `--no-ext-diff`, `--no-textconv` and `--ignore-submodules=all`, and `status` gets `--ignore-submodules=all`, so Git starts nothing inside a submodule. The exceptions are `--changed-lines`, `--changed` and `classify-diff`, which pass `--ignore-submodules=dirty` to see a submodule whose pointer moved; Git reads that pointer without starting a process in the submodule. `diff` runs only inside a work tree, never as an implicit `--no-index` comparison.
- Before a command that reads work-tree files (`diff`, `status`), DSAF lists the repository's `filter.<driver>` settings and empties each driver on the command line, so a clean or process filter routed by `.gitattributes` does not run. A driver name Git cannot take on the command line (it contains `=`) stops the command with an error.
