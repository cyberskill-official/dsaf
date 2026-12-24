# AI Coding Agents & Model Context Protocol

DSAF is designed from the ground up to keep AI coding agents aligned with your design system, accessibility floor, and token architecture — without drowning agent context windows in noisy boilerplate.

## 1. Install via the Claude Plugin Marketplace

In terminal CLI (auto-adds the marketplace if not registered):

```sh
# Standalone public plugin:
claude plugin install dsaf --marketplace cyberskill-official/dsaf

# Or CyberSkill internal unified hub (org members — installs cyberskill:dsaf and sibling skills):
claude plugin install cyberskill --marketplace cyberskill-official/plugins
```

*(Or inside an interactive Claude Code session: run `/plugin marketplace add cyberskill-official/dsaf` then `/plugin install dsaf@dsaf`, or `/plugin marketplace add cyberskill-official/plugins` then `/plugin install cyberskill@cyberskill-plugins`.)*

For **Claude.ai**, **Claude Desktop**, or **Claude Team** without command-line marketplace access:

1. Download `dsaf-v*.plugin` (or `*-plugin.zip`) from [GitHub Releases](https://github.com/cyberskill-official/dsaf/releases).
2. Import the archive under **Plugins -> Add plugins -> Upload a file**.

When Node.js 20 or later is available locally, the plugin launches the bundled 16-tool Model Context Protocol server automatically via `${CLAUDE_PLUGIN_ROOT}`.

## 2. Configure skills and Model Context Protocol across clients (`dsaf setup`)

For **Claude Code**, **Cursor**, **Codex**, **Antigravity**, or generic `.agents` clients, run `dsaf setup` to install both the agent skill and the stdio Model Context Protocol (`dsaf mcp`) entry:

```bash
npx @cyberskill/dsaf setup --agent claude
# Or configure all supported clients in user scope:
npx @cyberskill/dsaf setup --agent all --scope user

# Include edit-time hooks, Continuous Integration workflow, and weekly updates:
npx @cyberskill/dsaf setup . --with-hook --with-ci --with-auto-update
```

### Security model: user scope versus project scope

- **User scope (`--scope user`, default):** When `@cyberskill/dsaf` is installed globally or as a dev dependency, `dsaf setup` writes `node <absolute path>/bin/dsaf.mjs mcp` into your home configuration (`~/.claude.json`, `~/.cursor/mcp.json`, `~/.codex/config.toml`, `~/.gemini/config/mcp_config.json`). This ensures an untrusted repository cannot override which code executes when an agent opens it. (If run directly through `npx` without a stable local install, it uses an isolated `--prefix ~/.dsaf/npx` entry and recommends installing globally or locally.) When `CLAUDE_CONFIG_DIR` or `CODEX_HOME` is set, the user files of Claude Code or Codex are read and written in that directory instead, also by `hook install --dir ~`, `setup --with-hook` in your home directory, `dsaf doctor` and `dsaf update`.
- **Project scope (`--scope project`):** Writes `.mcp.json`, `.cursor/mcp.json`, `.codex/config.toml`, or `.agents/mcp_config.json` pinned to the exact version (`npx -y @cyberskill/dsaf@2026.12.15 mcp`), which `dsaf update` upgrades explicitly. Codex loads a project's `.codex/config.toml` only after you trust the project.
- **Codex `config.toml`:** Codex reads MCP servers only from `config.toml`, as `[mcp_servers.<name>]` tables. DSAF adds or updates its own `[mcp_servers.dsaf]` table (`command` and `args`) and leaves every other line of the file as it was, including comments, other servers and keys you added to the `dsaf` table such as `enabled` or `[mcp_servers.dsaf.env]`. When the file already describes `dsaf` in a form DSAF cannot rewrite safely (an inline table `mcp_servers = { ... }`, dotted keys such as `mcp_servers.dsaf.command = ...`, `[[mcp_servers]]`, or a file it cannot read as TOML), setup stops, changes nothing and prints the table to add by hand.
- **File encoding:** `dsaf setup`, `mcp install`, `hook install`, `update` and `baseline` do not rewrite a file that is not valid UTF-8 (for example one saved as Latin-1), because characters in it would be lost. They stop with exit code 2, change nothing and name the file: save it as UTF-8, then run again.
- **Stale entries from older releases:** Earlier releases wrote Codex entries to `~/.codex/mcp.json` or `.codex/mcp.json`, and Antigravity entries to `~/.gemini/antigravity/mcp_config.json` or `.agent/mcp.json`. The clients do not read MCP servers from those files. `dsaf setup`, `dsaf mcp install`, `dsaf update` and `dsaf doctor` report a `dsaf` entry left there; DSAF never deletes it, so remove the entry (or the file, if nothing else is in it) yourself.
- Pass `--track-latest` to follow `@latest` instead of pinning versions, or `--dry-run` to preview exact file paths first. See [Network and Privacy](network-and-privacy.md) for all written paths.

## 3. Sixteen-tool Model Context Protocol server (`dsaf mcp`)

`dsaf mcp` runs over standard input and output (`stdio`) with lazy dynamic imports — startup takes under 40 milliseconds, and heavy audit modules load only when invoked. Every tool accepts `format: "json"` (default) or `format: "dense"` for lossless compressed output. Dense results are usually 40% to 90% shorter than the JSON ones; `dsaf_design_md_export` gains little, because the exported document is returned as it is.

| Tool | Purpose | Key required inputs |
|---|---|---|
| `dsaf_recon` | Read-only repository reconnaissance (audit mode, Surface Mode, stack, tokens) | `target` |
| `dsaf_audit` | Unified static, triangulation, and scorecard audit pipeline | `target` (writes to disk only when `outDir` is passed) |
| `dsaf_tokens` | W3C Design Tokens validation, contrast parity, hardcoded colors, and grid drift | `target` |
| `dsaf_adoption` | Design system component adoption percentage, property overrides, deprecated properties, and story coverage | `target` |
| `dsaf_design_md` | Validate `DESIGN.md` frontmatter tokens, accessibility contrast, and 7-section completeness (pass `specOnly: true` to skip the DSAF extension checks) | `target` |
| `dsaf_design_md_export` | Export `DESIGN.md` tokens into W3C DTCG JSON, CSS custom properties, or Tailwind v4 `@theme`; `skipped` lists each value left out (a color that is not usable, a reference that does not resolve), with the reason | `target` |
| `dsaf_design_md_diff` | Semantically diff two `DESIGN.md` files for token and contrast regressions | `base`, `head` |
| `dsaf_figma_diff` | Compare Defined tokens, Designed Figma variables, and Shipped runtime CSS | `tokens` + (`figma` or `runtime`) |
| `dsaf_hook_check` | Fast Floor and Reflex static scanner (focus outlines, unnamed controls, ARIA mismatches); the token-scan rules (`dsaf/named-color`, `dsaf/off-grid-spacing`, `dsaf/off-scale-*`, `dsaf/tailwind-theme-contract`) run only in `dsaf_audit` and `dsaf_tokens` | `target` |
| `dsaf_fix_preview` | Read-only dry-run preview of deterministic Floor remediations (with `rule: ["hardcoded-color"]`, replacements of hardcoded colors with their token, and with `allowNear: true` also of near matches, like `dsaf fix --allow-near`; optional `lang`, such as `"en"`, plans a missing `<html lang>`, like `dsaf fix --lang`) | `target` |
| `dsaf_personas` | Signal-driven Multi-Axis Persona Matrix generator merged with `.dsaf/personas.custom.json` | `target` |
| `dsaf_ds_manifest` | Non-scoring machine-readable design system contract (`dsaf-ds-manifest/1`) | `target` |
| `dsaf_rules_for` | Route only the rules, token prefixes, and `DESIGN.md` constraints matching touched paths | `target` (`paths` or `diffBase`) |
| `dsaf_classify_diff` | Classify a Git diff into `logic-only`, `appearance-only`, or `interaction-affecting` | `target` or `diffText` |
| `dsaf_inspect` | Inspect a live DOM element (box model, typography, WCAG contrast, CSS variables, ARIA) | `target`, `cdp`, or `sample` |
| `dsaf_doctor` | Workspace health diagnostic for guardrails, tokens, hooks, receipts, and runtime prerequisites | `target` |

`dsaf_audit` and `dsaf_hook_check` also take an optional `changedLines` string, the CLI's `--changed-lines <git-ref>`: pass a ref such as `origin/main` and only findings whose element or declaration the diff touched since the merge base of that ref and `HEAD` (added, modified or deleted lines; working tree and untracked files included) gate, by the same rule as the CLI. Every other finding stays in the result with `scope: "pre-existing"`, and the result gains a `changedLines` block with the counts. The ref follows the CLI rule (non-empty, no leading `-`, no whitespace). An invalid ref, an unknown ref, a missing merge base or a target outside a git work tree is returned as a tool error before any scan. An agent that has just edited a few files can call `dsaf_hook_check` with `changedLines: "HEAD"` to see only what its own edits introduced.

To register only the Model Context Protocol entry without copying skill files:

```bash
npx @cyberskill/dsaf mcp install --agent cursor --scope project
```

### Workspace roots: which paths a tool call may name

Every argument that names a file or directory (`target`, `scope`, `outDir`, `tokens`, `figma`, `base`, `head`, `dsCss`, `configPath` and the rest) must lie inside a workspace root, with symlinks resolved. Anything else is refused as a tool error before a file is read, and the error names the root and how to change it. The roots are, in this order:

1. `DSAF_MCP_ROOTS`, when set: one or more directories separated by `:` (`;` on Windows).
2. The roots the client lists (the `roots` capability of the Model Context Protocol). The server asks again when the client says they changed.
3. The directory the server was started in. Claude Code starts it in your project.

Some desktop clients start servers in your home directory or in `/` and list no roots. Neither is a project, so DSAF does not open it up: a tool call may then only name paths inside a git repository below your home directory that is not under a hidden directory. To allow exactly the projects you want, set the variable in the client's configuration (DSAF keeps `env` when it updates the entry):

```json
{ "mcpServers": { "dsaf": { "command": "node", "args": ["/path/to/dsaf.mjs", "mcp"], "env": { "DSAF_MCP_ROOTS": "/path/to/project-a:/path/to/project-b" } } } }
```

### Result size, time limit and cancellation

- Results are compact JSON sized for a model's context. The tools that list findings take `maxFindings` (default 50, `0` = no limit): every longer list is cut, findings Floor first, and `truncated` (a `TRUNCATED|` line in dense output) names each list with its full length. `counts` and `passed` always cover every finding. A string longer than 500 characters is shortened and says by how much, except the document `dsaf_design_md_export` returns and the help text of DSAF's own rules.
- `dsaf_hook_check` returns its findings once, as `findings`; the command line's JSON also carries the same list as `active`.
- Tool calls run one at a time beside the protocol loop, so `ping` is answered while a call runs and `notifications/cancelled` stops it. A call that runs longer than 2 minutes is stopped and returns an error; `DSAF_MCP_CALL_TIMEOUT_MS` changes the limit (whole milliseconds, `0` = no limit). The server does not start with a value that is not a whole number of 0 or more.
- An argument the tool does not know changes nothing. The result then carries a second text item that names it and lists the arguments the tool takes.

### Report output directories

`dsaf_audit` writes its reports only when `outDir` is passed, and only inside `target`. The reports quote the audited repository (paths, names, messages), so the tool refuses an `outDir` that is, or lies inside, a directory coding agents or editors load instructions, rules, commands, skills or settings from: `.agent`, `.agents`, `.aider`, `.amazonq`, `.augment`, `.claude`, `.clinerules`, `.codex`, `.continue`, `.cursor`, `.gemini`, `.git`, `.github`, `.goose`, `.idea`, `.junie`, `.kilocode`, `.kiro`, `.opencode`, `.qwen`, `.roo`, `.trae`, `.vscode`, `.windsurf` and `.zed`. Every segment of the absolute path is compared case-insensitively, both as given and with symlinks resolved, so a `target` that is itself such a directory, or a link into one, is refused too. Two places count as checkouts rather than configuration: an agent's own git worktree (`.claude/worktrees/<name>` holding `.git`, checked again from inside), and a `.github` directory that is the top of a repository with none above it (an organisation's `.github` repository). In an existing `outDir`, the tool also refuses to replace a report file DSAF did not write: a Markdown report must open with a `# DSAF` heading on its first line, and a JSON report must carry a `schema` starting with `dsaf-`. Pick a plain directory such as `dsaf-report`. The CLI (`dsaf audit --out`) only warns for the same locations; see the [CLI reference](cli-reference.md#_6-key-global-and-pipeline-flags).

## 4. Edit-time agent hooks (`dsaf hook`)

Keep agents from introducing regressions during live code edits by wiring `dsaf hook stdin` into Claude Code, Cursor, or Codex hooks:

```bash
# Install project hook configurations (defaults to pinned version)
npx @cyberskill/dsaf hook install --agent claude

# Or install using local node_modules with zero network access:
npx @cyberskill/dsaf hook install --agent claude --local

# Check changed files directly in a terminal or pre-commit hook:
npx @cyberskill/dsaf hook check src/ --changed origin/main --tier floor
```

- **Running it again:** What DSAF changes depends on whose command it is. Matcher, timeout and the rest of the entry always stay.
  - **A command that only starts DSAF** (environment variables, `npx`, `node` with its flags, or a runner of installed programs such as `pnpm exec dsaf`, then `hook stdin` and its arguments) belongs to DSAF. The pinned version moves, `--local` or `--track-latest` changes how the command starts, and `--gate` adds or removes the pre-edit and post-edit entries. When its file is gone, it gets a launcher that works. Environment and arguments stay. An exact duplicate is removed.
  - **Any other command that also starts DSAF** (`prettier … && npx … hook stdin`, a guard such as `[ -f … ] &&`, `|| true`, a redirect, `sh -c "…"`, `if … then …`, `timeout 5 …`) belongs to you. DSAF moves an exact version in it and changes nothing else, and it adds no second entry unless it is certain that the command cannot run. When that is certain, or the command cannot be switched or removed as asked, it stays, DSAF names it in a note and adds an entry of its own once. Change or remove yours by hand, or the check runs twice.
  - **When a hook cannot run:** `dsaf doctor` and `hook install` say so only with proof, and count every other hook as one that works. They do not follow a shell command in full. There are two proofs:
    - The command is plain: calls joined with `&&`, `||`, `;` or line ends, guards such as `[ -f path ]` and `[ -x path ]`, `if … then … else … fi`, and redirects to `/dev/null`. And no DSAF call that has its files can be reached in it: the script of the call, a guard in front of it, or a script in front of it (`bash scripts/check.sh && …`) is gone. A fallback counts: `[ -f … ] && node … || npx … hook stdin` runs also when the file is gone. Paths relative to the project are checked here.
    - In a command with anything else (`cd`, a subshell, a pipe, a loop, `case`, a function, `sh -c "…"`, another variable), every DSAF call names an absolute path that is gone. `~/…`, `$HOME/…` and `$CLAUDE_PROJECT_DIR/…` count as absolute. Nothing else is judged in such a command, so it can be unable to run without a warning.
    - A path in a call that another program starts counts only behind `env`, `timeout`, `nice`, `nohup`, `time`, `exec`, `command`, `flock`, `sudo`, `sh -c` and the like. Behind any other program (`docker exec`, `ssh`, `wsl`) the files can be on another machine, so nothing is said about them.
    - A path without quotes that starts with `$HOME` or `$CLAUDE_PROJECT_DIR` counts as gone when the value has a space, because the shell splits it. No other path counts as gone when the shell fills in a part of it: `$(pwd)/…`, backticks, another variable, a pattern such as `*`, `{a,b}` or `~user`. A command that can put the file there itself (a package manager, `git`, `curl`, `cp` and the like) counts as one that works.
  - `dsaf doctor` reads the hooks of the project and those of the user, for Claude Code, Cursor and Codex. It also reports a hook that stands where the client does not take it for an edit check (another event, or the layout of another client).
  - DSAF stops before it writes anything when `hooks`, an edit event in it, `mcpServers` or `mcpServers.dsaf` is not of the type the client reads.
  - The rest of the file keeps its indentation, line ends and values; DSAF refuses to write a JSON config that holds a number JavaScript cannot represent exactly. To start over, delete the entry first.
- **Codex:** `dsaf hook install --agent codex` writes `.codex/hooks.json`. Codex runs a new or changed hook only after you review it with `/hooks`, and reads `.codex/` only in a project that it trusts, so run `/hooks` after an install and after `dsaf update`. This is what `--gate both` writes, apart from the status messages:

  ```json
  {
    "hooks": {
      "PostToolUse": [
        { "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "npx -y @cyberskill/dsaf@2026.12.15 hook stdin", "timeout": 5 }] }
      ],
      "PreToolUse": [
        { "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "npx -y @cyberskill/dsaf@2026.12.15 hook stdin --gate pre-edit", "timeout": 5 }] }
      ]
    }
  }
  ```

  - Codex sends an edit as an `apply_patch` call with the whole patch. The matchers `Edit`, `Write` and `apply_patch` all select it. A `[hooks]` table in `config.toml` works too, but keep hooks in one of the two files: Codex loads both and warns. DSAF writes and `dsaf doctor` reads `hooks.json` only.
  - After the edit, DSAF checks every file that the patch added, changed or moved, as it is on disk, and answers in one message. Before the edit, it judges the patch as a whole: it reads the project as the patch will leave it, with the stylesheets and the config in the patch, and denies the patch only for a Floor finding that it adds (see pre-edit gating below). When the patch takes away the focus style of a class, the other files that use the class are checked too, up to 2,000 UI files; in a larger project the message says that they were not checked.
  - A file it did not check (a patch that does not fit the file, a link, a file over the size limit, no time left) is named in the message and never denied. The same goes for a finding on code that comes from such a file. Files that DSAF does not check, and deletions, are not mentioned.
- **Pre-edit gating (`pre-edit`):** Blocks edits introducing Floor accessibility or layout failures before they are written. It denies an edit when a finding stands on an element or a declaration that the file did not have, with that finding, in the same form before. The post-edit check reports the findings that were there already.
  - Code that the edit does not change passes, wherever it goes: lower in the file, into a wrapper, into another file of the same patch, or through a formatter (white space, quotes, line breaks, comments). Clean code can be added and changed anywhere.
  - **Whoever changes an element or a declaration with a finding fixes it in the same edit.** Another class, attribute, text, value, selector or component name is a changed form, so the edit is denied until the finding is fixed. This also holds for small changes, such as a margin class on a button that already has a bare `outline-none`. The message names the code and says so.
  - A copy is new, and so is a finding that you add while you fix another one. A lower-tier finding never stands for a higher one.
  - An element counts with its opening tag and its text. One that holds other elements, such as a table, a video or a clickable card, counts with its tag alone, so you can work on what it holds; a button, a label and a heading never do. Its content counts too when the rule reads it (names of buttons, links, labels, headings and images), when a clean element has the same tag, and when what it held is now in another element of that kind.
  - A declaration counts with its property and value, its selector, the at-rules around it and, in CSS-in-JS, its component. A `${mixin}` on a line of its own is not a part of what stands below it; one in a selector, such as `${Icon}:focus`, is. Each selector of a list that has the finding counts once: to split a list, to join two rules or to write out a nested rule adds nothing, and one more selector is new. A selector with a focus style of its own does not have the finding, so in `.a:focus, .b:focus { outline: none; }` it is new when you remove the ring of `.a`, and a fix when you add one. In a list of more than 64 selectors, or a file with hundreds of lists, every selector counts, with a focus style or without. To put a rule with a finding into a `@media` or `@layer` block changes it.
  - What counts is that the files had this form with the finding, not where, so three edits pass that add a defect: one of two elements with the same text gets the defect that the other one loses, an element that holds others is fixed and given other content while a new one with its old tag is added, and a Codex patch fixes a selector or an element in one file and adds the same one in another.
  - A class string in a script (`cn`, `cva`, `tv`, `clsx`) counts with the string and the name or key that it belongs to.
  - Some findings are about the page and not about one element, and the edit is denied when the page gets more of them. A missing or wrong page language, a missing title and a missing `<main>` count once for the page. Every `<nav>` that needs a name of its own counts, and so does every heading that skips a level, every further element with an `id` that is already taken, and every unknown id in the `headers` of a table cell.
  - When the file as it is now could not be checked, for example in time, nobody knows which findings the edit adds. The answer then says "not checked" and names no finding as new. An edit of a single file is denied with it, as when the new content cannot be checked.
  - An edit of a file that DSAF does not check, such as Markdown or JSON, is let through whatever is wrong with its path, the hook's options or the config.
- **Post-edit warnings (`post-edit`):** Reports Reflex and Finish drift inline while letting edits proceed.

A hook check of one edited file sees the same companion classes for `dsaf/no-outline-none-naked` as a scan of its project: when an element drops its outline and a class on it draws the focus ring in a stylesheet elsewhere in the project, `dsaf hook stdin` and `dsaf hook check <file>` read the stylesheets of the file's project root (the nearest directory above it holding `dsaf.config.json`, `package.json` or `.git`), skipping `node_modules`, build output and the config's `ignores`, just as `dsaf hook check <root>` does. `hook stdin` reads them only when an outline removal needs them. Above 4000 directories, 400 stylesheets or 4 MiB of stylesheets the check keeps to the file itself and `--ds-css` and says so: `files.projectStylesheets` in `hook check --json`, a `DSAF_HOOK_PROJECT_STYLESHEETS` line in text output when the run reports a `dsaf/no-outline-none-naked` finding, and a note next to the finding in the hook message.

## 5. Agent-native contracts and lossless dense output

Instead of feeding an entire rule book into every prompt, give coding agents exactly the context they need:

```bash
# Discover all CLI commands and all 16 MCP tool schemas from one source
npx @cyberskill/dsaf manifest --json

# Print your repository's design system contract (tokens, components, DESIGN.md, guardrails)
npx @cyberskill/dsaf ds-manifest . --format dense

# Fetch only the rules and token constraints that apply to edited files
npx @cyberskill/dsaf rules --for src/styles.css,src/Button.tsx --format dense
npx @cyberskill/dsaf rules --diff origin/main --format dense

# Classify pull request visual impact to decide whether browser checks are needed
npx @cyberskill/dsaf classify-diff --base origin/main --json
```

Dense output of `check`, `audit`, `hook check` and `tokens` has a `GATE|<id>|<reason>` line for every reason a run fails other than its findings, and `check`, `audit` and `hook check` a `NOT_ANALYSED|<file>|<reason>` line for each file they did not judge (the first 50, then a count).

## 6. Compile standalone design system plugins (`dsaf guardrails --plugin`)

For organizations shipping an internal design system to dozens of product teams, compile your repository's tokens and `DESIGN.md` into an installable agent plugin:

```bash
npx @cyberskill/dsaf guardrails . --plugin --out .dsaf-plugin
```

The generated bundle contains:
- `plugin.json` manifest
- `skills/<name>-design/SKILL.md` agent skill instructions
- Contrast-verified `skills/<name>-design/references/DESIGN.md` and `skills/<name>-design/references/tokens.css`
- Standalone zero-dependency `scripts/check-design-discipline.mjs` guardrail check

You can also generate standalone `llms.txt` and `llms-full.txt` agent indexes via `dsaf guardrails . --llms-txt --llms-full`.
