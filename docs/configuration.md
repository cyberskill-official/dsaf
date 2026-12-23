# Configuration & Policy (`dsaf.config.json`)

`dsaf.config.json` defines the governance policy for a repository or monorepo package: the gate profile, rule overrides, ignored paths, file limits, and inheritance locks. The file is optional; when omitted, DSAF applies the defaults listed under [Configuration keys](#configuration-keys).

```json
{
  "extends": "../org-policy/dsaf.config.json",
  "profile": "wcag22-aa",
  "ruleSet": "2026.12",
  "rules": {
    "dsaf/hardcoded-color": "error",
    "dsaf/craft-tiny-text": "off"
  },
  "ignores": ["legacy/**", "**/*.generated.css"],
  "vendored": ["src/lib/registry/styles/**"],
  "failOnUnanalysed": true,
  "maxFileSize": 2000000,
  "allowFloorWaivers": false,
  "locked": ["profile", "dsaf/a11y-image-alt"]
}
```

Inspect the resolved policy, source chain, and SHA-256 hash for any directory:

```bash
npx -y @cyberskill/dsaf@2026.12.15 config .
```

The output reports `path`, `sources` (every configuration in the inheritance chain, parents first), `hash`, and the effective keys, or `null` when no configuration applies. An invalid policy exits with code `2`.

## Discovery and lookup

- DSAF searches upward from the target directory for the nearest `dsaf.config.json`, stopping at the repository root (the directory containing `.git`). In a monorepo, individual packages can maintain separate policies.
- Directories above the repository root are never read. Outside a Git repository, only the target directory itself is searched.
- Pass `--config <file>` on `dsaf check`, `dsaf audit`, `dsaf hook check`, `dsaf hook stdin`, `dsaf fix`, `dsaf tokens`, `dsaf adoption`, or `dsaf doctor` to specify a file explicitly.
- Only one discovered `dsaf.config.json` applies; parent files are not merged implicitly unless referenced through `extends`.
- `dsaf check`, `dsaf audit`, `dsaf hook check`, `dsaf hook stdin`, `dsaf fix`, `dsaf tokens`, `dsaf adoption`, `dsaf doctor`, `dsaf config`, and repository scans in `dsaf baseline write` / `dsaf baseline prune` (`--findings <file>` uses that precomputed file instead) read `dsaf.config.json`. `dsaf runtime` reads it too, searching upward from `--root-dir` (default: the current directory) or taking `--config <file>`, but uses only `externalVarPrefixes` and the rule identifiers in `locked` (with their level in `rules`; [what a lock covers](#what-a-rule-lock-covers)): pass `--profile` and `--rule-set` on the command line. An invalid file, such as one with an unknown `profile`, stops `dsaf runtime` with exit code `2`.

## Configuration keys

Any key not listed below fails validation with exit code `2`.

| Key | Type | Default | Description |
|---|---|---|---|
| `$schema` | string | none | Accepted and ignored for editor autocomplete. |
| `extends` | string or string array | none | Parent configuration paths or package names. |
| `profile` | `"wcag22-aa"`, `"wcag21-aa"`, `"design-system"`, `"strict"` | `"wcag22-aa"` | Controls which Floor rules block the gate. `strict` blocks on all Floor rules plus `axe-core` best-practice rules. |
| `ruleSet` | version string (`"2026.12"`, `"2026.12.1"`) | none | Pins gating rules to a release version; newer rules report at `Finish` and never fail the gate. |
| `rules` | object (`<rule-id>`: `"off"` \| `"warn"` \| `"error"`) | `{}` | Overrides individual rules after the gate profile is applied (`off` suppresses, `warn` sets `Reflex`, `error` sets `Floor`). |
| `ignores` | array of glob patterns | `[]` | Paths excluded from analysis (`*`, `**`, `?`, and trailing `/` for directories), resolved relative to the directory of the configuration file that declares them. A leading `/` is optional and anchors the glob at that directory, as in `.gitignore` (`/dist/**` equals `dist/**`). `*` does not cross `/`: `*.css` matches only files directly in that directory, and `**/*.css` matches at any depth. |
| `defaultIgnores` | boolean | `true` | `false` turns the [default exclusions](exit-codes.md#default-exclusions) off: only `node_modules` and directories whose name starts with a dot are still left out. List what you do not want analysed in `ignores`. |
| `failOnUnanalysed` | boolean | unset | Unset: exit `1` when a supported file is skipped for its size or binary content. `true`: exit `1` when zero files are analyzed or any file is skipped (`--fail-on-unanalysed`). `false`: no skipped file fails the gate (`--no-fail-on-unanalysed`). See [Files that were not analysed](exit-codes.md#files-that-were-not-analysed). |
| `vendored` | array of glob patterns | `[]` | Vendored or generated paths, matched like `ignores`. Their files are still analysed; their findings are reported at `Finish`. See [Vendored and generated files](#vendored-and-generated-files). |
| `gateVendored` | boolean | `false` | `true` makes vendored and generated files gate like authored code. Equivalent to `--gate-vendored`. |
| `trustVendoredMarkers` | boolean | `false` | `true` lets a marker a file carries (`DO NOT EDIT`, `@generated`) move its `Floor` findings to `Finish` too. By default a marker moves `Reflex` findings only. No command-line flag: the decision belongs in the reviewed config. |
| `lowerStoryFloor` | boolean | `false` | `true` lets a story or example file's name or place lower its `Floor` findings to `Reflex` too. By default only `Reflex` findings in those files are lowered (to `Finish`). No command-line flag: the decision belongs in the reviewed config. |
| `externalVarPrefixes` | array of strings | `[]` | Prefixes of CSS custom properties that a stylesheet outside the project defines or reads, such as `["--acme-"]` for a CDN theme. The token audit does not count them as orphans or as primitive tokens, and the runtime audit leaves them out of the root variables it captures. Each entry starts with `--` and ends with `-` or `_`. Tailwind (`--tw-`), Radix, Chakra, MUI, Mantine, Ant Design, WordPress, VitePress, Shiki, Bootstrap (`--bs-`), Material Components (`--mdc-`) and Swiper are built in, each by the exact prefix it emits: `--twitter-blue` is a project variable. |
| `maxFileSize` | integer (bytes) | `1000000` | Files larger than this limit are skipped with a coverage reason rather than analyzed, which fails the gate unless `failOnUnanalysed` is `false`. `0` disables the limit. |
| `allowFloorWaivers` | boolean | `false` | Allows `.dsaf/waivers.json` entries containing `owner`, `approvedBy`, and non-expired `expires` to waive Floor findings. |
| `locked` | array of strings | `[]` | Configuration keys or rule identifiers that child policies may not weaken. |
| `customRules` | array of rule objects | `[]` | Project rules declared as data (experimental): a CSS declaration, element or token matcher with a message and a level. Never code. See [Custom rules](custom-rules.md). Lock them with `"customRules"` or a rule id in `locked`. |

All rule identifiers are listed in the [Rule Reference](rules-reference.md).

## Inheritance (`extends`)

- Values starting with `.` or `/` resolve relative to the file containing `extends`; pointing to a directory loads its `dsaf.config.json`.
- Bare package names resolve upward through `node_modules/<package>` (reading either the specified file or the package's `dsaf.config.json`).
- For auto-discovered `dsaf.config.json` files, both the configuration file itself and any `extends` targets (relative paths, symlinks, or `node_modules` walks) must stay within the repository root. Pass `--config <file>` to extend shared policy files outside the repository.
- When given an array, later parents override earlier parents, and the child configuration overrides all parents.
- `rules` merges key by key; `ignores`, `vendored` and `locked` concatenate; all other keys replace parent values.
- Inherited `ignores` and `vendored` globs, and custom rules' `files` and `ignores` globs, stay relative to the directory of the parent file that declares them when that directory contains the extending configuration; a parent anywhere else (an npm preset in `node_modules`, a sibling `../org-policy`) applies its globs to the extending configuration's directory. A parent at the repository root with `"ignores": ["packages/web/legacy/**"]` excludes `legacy/` when the child in `packages/web` runs. Because the same glob text from two directories names different paths, the effective `ignores` or `vendored` list can repeat a glob, and the config hash of such an `extends` chain differs from earlier releases.
- Circular references, inheritance chains deeper than 8 levels, or missing parents exit with code `2`.

## Policy locks (`locked`)

Organizations can lock baseline standards in a shared parent configuration:

- Locking `"profile"`, `"ruleSet"`, `"failOnUnanalysed"`, `"maxFileSize"`, `"allowFloorWaivers"`, `"ignores"`, `"defaultIgnores"`, `"vendored"`, `"gateVendored"`, `"trustVendoredMarkers"`, `"lowerStoryFloor"` or `"externalVarPrefixes"` rejects any child value that differs from the parent. An organization that wants generated files to gate everywhere sets `"gateVendored": true` and locks it; a `--gate-vendored` flag or MCP `gateVendored` that contradicts a locked value exits with code `2`.
- Locking `"customRules"` locks every rule in the `customRules` of the configuration, whatever its namespace, as if `locked` named each identifier. That includes the rules a child adds.
- Locking a rule identifier prevents child policies from lowering its severity (for example from `"error"` to `"warn"` or `"off"`); a locked rule with no explicit level in the parent defaults to `"error"`, so a child may not set a lower one. A gate profile or rule set does not lower a locked rule either ([table](#what-a-rule-lock-covers)). Write the identifier in full (`dsaf/a11y-image-alt`): a name in `locked` or `rules` that matches no rule, no custom rule and (for `locked`) no key that can be locked has no effect, and the command says so in one line on stderr with the nearest known name. The exit code and the report do not change. `axe/` identifiers are not checked.

Any lock violation — including passing `--profile`, `--rule-set`, `--max-file-size`, or explicit `--config` on the command line (or via Model Context Protocol) that weakens or contradicts a locked setting in a parent or repository config — exits with code `2` and names the locking configuration file.

### What a rule lock covers

With a rule identifier in `locked` (or `customRules`, for a custom rule), a finding of that rule keeps the tier it has under the `strict` profile without a rule-set pin, or the level that the locking configuration sets in `rules`. This holds against the profile and the rule set of the locking configuration too: to lock a rule at `Reflex`, give it the level `"warn"` there. A rule that reports at `Reflex` is not raised to `Floor` by the lock alone; give it the level `"error"` for that.

| Way to lower or drop a finding | Rule locked |
|---|---|
| `rules` level `"warn"` or `"off"` in a child or in an explicit `--config` | Refused (exit `2`) |
| `profile` or `ruleSet` in a child, `--profile`, `--rule-set`, `DSAF_PROFILE` | The finding keeps its tier. To refuse the setting itself, lock `profile` or `ruleSet` |
| Vendored or generated files (`vendored`, `trustVendoredMarkers`), story and example files (`lowerStoryFloor`) | The finding keeps its tier, unless the same policy also locks the vendored or story decision |
| A custom rule with the same `id`, or a lower level for it | Refused (exit `2`), also with `customRules` in `locked` |
| Inline `dsaf-ignore`, or an entry in `.dsaf/waivers.json` | Judged at the tier the lock keeps, so a `Floor` finding needs what every `Floor` waiver needs. A `Reflex` finding can be waived; it stays listed as waived |
| `allowFloorWaivers` in a child, with a complete `Floor` waiver | Not covered: lock `allowFloorWaivers` |
| `ignores`, `maxFileSize`, `defaultIgnores` | Not covered: the file is not analysed, so no rule reports on it. Lock the key |
| Demo, test and build directories left out by default | Not covered: `--include-demos` or `"defaultIgnores": false` analyses them |
| `--fail-on`, `--tier`, `--changed-lines`, `--scope`, a finding baseline | Not covered: they select what a run gates or lists, on the command line of the workflow. The tier does not change |

## Precedence order

Highest precedence first:

| Setting | 1 | 2 | 3 | 4 |
|---|---|---|---|---|
| Profile | `--profile` flag | `profile` in `dsaf.config.json` | `DSAF_PROFILE` environment variable | `wcag22-aa` |
| Rule set | `--rule-set` flag | `ruleSet` in `dsaf.config.json` | none | — |
| Unanalyzed files | `--fail-on-unanalysed` or `--no-fail-on-unanalysed` flag (API and MCP `failOnUnanalysed`) | `failOnUnanalysed` in `dsaf.config.json` | Default: supported files skipped for size or binary content fail | — |
| Gate vendored files | `--gate-vendored` flag (MCP and API `gateVendored`) | `gateVendored` in `dsaf.config.json` | `false` | - |
| File size limit | `--max-file-size` (`check`, `audit`, `hook check`, `hook stdin`, `fix`, `tokens`, `adoption`, `doctor`) | `maxFileSize` in `dsaf.config.json` | `DSAF_MAX_FILE_BYTES` | `1000000` (`0` disables the limit) |

`rules` and `ignores` are configured exclusively in `dsaf.config.json`.

`--profile` and `--rule-set` are supported by `dsaf check`, `dsaf audit`, `dsaf hook check`, `dsaf hook stdin`, `dsaf fix`, `dsaf tokens`, `dsaf adoption`, `dsaf doctor`, `dsaf runtime`, `dsaf baseline write`, `dsaf baseline prune`, and `dsaf diff`. Baselines record the profile and rule set used when created; later diffs under another gate emit a single warning without altering counts or verdicts.

Execution flags (`--jobs`, `--cache`, `--cache-dir`, `--fail-on`, `--fail-on-unused-ignores`) are runtime controls and have no `dsaf.config.json` keys.

## Vendored and generated files

Copies of upstream code (a component registry synced from another repository, generated icon modules, compiled styles) are not edited by hand, so a finding in them is not something the pull request can fix. DSAF still analyses these files and still lists every finding, but reports it at `Finish` (severity `note`) so it never fails the default gate.

A file counts as vendored or generated when either:

- a comment within its first 10 lines (and first 2 KB) carries one of these markers: `Code generated ... DO NOT EDIT` (marker `code-generated`), `@generated` (`@generated`), `DO NOT EDIT` (`do-not-edit`), or `auto-generated`, `autogenerated` or `automatically generated` at the start of the comment, or `this file is/was/has been ... generated` (`auto-generated`). Matching is case-insensitive. Only real comments of the file's language count: `//` and `/* */` in scripts, JSON, SCSS and Less; `/* */` in CSS; `<!-- -->` in HTML, Markdown, XML and SVG; in Vue, Svelte, Astro and MDX also `//`, `/* */` and `{/* */}` comments that start their line; `#` in YAML, TOML, Python, Ruby and shell. A marker is a statement about the file, so it has to start a comment line or a sentence and end there: `// DO NOT EDIT`, `/* Generated from tokens.json. Do not edit this file directly. */`, ` * @generated by protoc` and `// Auto-generated by scripts/build.ts` count, while `// please do not edit the shadow values`, `// the types in ./api are @generated by a tool` and `/** Auto-generated ids are used when no id is passed */` do not. A marker in a string literal, in a Markdown heading, in prose, or below line 10 is ignored; or
- its path matches a glob in the `vendored` key of `dsaf.config.json` (relative to the configuration file's directory, like `ignores`). Use this for upstream copies that carry no marker, or whose marker sits in a README of their directory.

Each finding in such a file moves to `Finish` with `demotedBy: "vendored:<marker>"` (`vendored:config` for a glob), with one exception: a marker by itself does not move a `Floor` finding. A marker is text in the scanned file, and a comment at the top of a file should not be able to switch off the accessibility gate for that file. So in a file that only carries a marker, `Reflex` findings move and `Floor` findings keep gating, until the reviewed config vouches for the file: list it under `vendored`, or set `"trustVendoredMarkers": true` to accept every marker in the project. The file's entry counts the findings that stayed in `floorKept`, and the summary line says so. Findings already at `Finish` and findings of rules about DSAF itself or about waivers (rejected or malformed waivers) keep their tier. The move happens after the gate profile and the `rules` levels, so a `"error"` level in `rules` does not raise a vendored finding back to `Floor`.

Outputs:

- `files.vendored` in `check --json`, `audit --json`, `audit-summary.json`, `hook check --json` and the MCP results lists each file (first 200, by path) with `path`, `marker`, `line` (marker entries) or `pattern` (config entries), `findings` (how many of its findings were moved) and, when some stayed, `floorKept` (Floor findings a marker alone does not move) and `heldByLock`; `files.vendoredCount` and `files.vendoredFindingsCount` give the totals. The fields are present only when there are vendored files.
- The text summary of `dsaf check` prints one `Vendored: ...` line with those numbers, `audit-summary.md` one `Vendored files` bullet, and `dsaf hook check` one `DSAF_HOOK_VENDORED:` line, so the move is never silent.
- JSON, `--findings-ndjson`, SARIF (level `note`), JUnit, GitLab Code Quality, `--github` annotations and the HTML report show the findings at `Finish`, exactly as other `Finish` findings.

Under `--profile strict` vendored findings still move to `Finish`: one switch controls this, not the profile. `--gate-vendored` (or `"gateVendored": true`, MCP `gateVendored: true`, GitHub Action `gate-vendored: true`) turns it off, and every file gates as authored code, as before this feature.

A marker is a self-declaration, so a contributor could add one to a hand-written file to get past the gate. DSAF limits that in five ways:

- A marker alone never moves a `Floor` finding (above). The limits below matter for `Reflex` findings, and for `Floor` findings once `trustVendoredMarkers` is on.
- The summary line and `files.vendored` list every file the marker exempts, so a reviewer sees it.
- Under `--changed-lines <git-ref>`, a changed file is treated as vendored only when the file as it was at the merge base already carried a marker in a comment of its head. A new file, and a file that gains its marker in the diff by any route (a marker line added, lines deleted above an old `DO NOT EDIT` so that it enters the first 10 lines, a comment opened around existing text), is listed with `gated: true` and its findings gate as usual. So is every file of a submodule whose pointer moved, because DSAF does not read the old state of a submodule. In output that Git ignores, markers work as they do without `--changed-lines`. A file that was already marked on the base branch keeps working when the pull request edits it. Without `--changed-lines`, a marker added in the same pull request is honoured; teams that want the diff check should gate pull requests with `--changed-lines`, or lock `"gateVendored": true`.
- A locked config is not weakened. When `locked` names `profile`, `allowFloorWaivers` or the finding's own rule, the finding keeps its tier in a vendored file and the file's entry counts it in `heldByLock`. The exception is a policy that also locks the vendored decision itself: with `trustVendoredMarkers` in `locked`, in-file markers apply to `Floor` findings, and with `gateVendored` in `locked` to the findings below `Floor`; with `vendored` in `locked`, the globs apply (a config that extends the locked one cannot add to them). The two locks must come from the same place: every config file that locks the covering setting has to lock the vendored decision too. A config that extends a locked one and adds `gateVendored` or `trustVendoredMarkers` to its own `locked` releases nothing. An organisation config that locks its profile and wants generated files left alone therefore locks `trustVendoredMarkers`, `gateVendored` and `vendored` itself.
- Baselines and SARIF fingerprints do not change: a finding's identity (rule, file, what it is about) does not include its tier, so a baseline written with `--gate-vendored` still matches the same findings at `Finish`, and the other way round. Only the informational `tier` stored in a newly written baseline follows the reported tier, as it does for profile demotions.

Scope: the move applies to `dsaf check`, `dsaf audit`, `dsaf hook check`, the edit-time hook (`dsaf hook stdin`), the Node API and the MCP tools `dsaf_audit` and `dsaf_hook_check`, which all take the opt-out. `dsaf doctor` counts Floor findings the same way, and `dsaf fix` (and the MCP `dsaf_fix_preview`) does not plan Floor fixes for findings that were moved (files under a `vendored` glob, or marked files with `trustVendoredMarkers`), since regenerating the file would drop them (token replacements come from the separate token scan and are still offered); both follow `"gateVendored"` in the config. The standalone `dsaf tokens` and `dsaf adoption` commands do not read markers. Files left out of analysis (by `ignores`, the default patterns such as `vendor/`, or a size limit) are not listed.

## Story and example files

Storybook stories and usage examples stay in scope, but they are scaffolding around a component, not the product, so their `Reflex` findings (severity `warning`) are reported one level lower, at `Finish` (`note`). `Floor` findings (`error`) in them keep gating by default: a file's name and place are part of the change under review, so renaming a file to `*.stories.tsx` or moving it under `examples/` must not switch off the accessibility gate. The reviewed config can opt in with `"lowerStoryFloor": true`, which reports those `Floor` findings at `Reflex` too. The lowering changes the tier, and the severity follows it, because the gate counts tiers: under `--fail-on floor` a lowered finding is listed but does not fail the build, while `--fail-on reflex` still fails on a story's `Floor`-to-`Reflex` finding.

A file is a story file when its name has a `.stories.` or `.story.` part (`Button.stories.tsx`, `Button.story.svelte`, `Intro.stories.mdx`) or it sits under a `stories/` or `__stories__/` directory. It is an example file when its name has an `.example.` or `.examples.` part (`Button.examples.tsx`) or it sits under an `examples/`, `demo/` or `demos/` directory. Directory names are whole path segments and are matched without regard to case; the path is the one the finding reports, relative to the scanned directory (a single-file target such as `dsaf hook check src/stories/Card.tsx`, and the file an agent edits under `dsaf hook stdin`, are classified by their path in their repository). Nothing else counts: `*.demo.tsx`, `sample/`, `playground/`, `my-stories/` and `examples.ts` are authored code. By default the scan leaves out an `examples/` or `demo(s)/` directory at the top of the target, next to a `package.json`, or one that Git ignores; there the lowering applies only with `--include-demos`. Such a directory deeper in the source is scanned, and its findings are lowered without a flag.

The lowering happens after the gate profile, the `rules` levels of the config and the vendored move, and before central waivers, so a `"error"` level in `rules` makes a story finding `Floor`, and it stays there unless `lowerStoryFloor` is set. A locked config is not weakened, as for vendored files: when `locked` names `profile`, `allowFloorWaivers` or the finding's own rule, the finding keeps its tier, unless it is a `Floor` finding and every config file that locks the covering setting also locks `lowerStoryFloor`. An inline `dsaf-ignore` is judged at the tier before the file kind for `Floor` findings, so a story's `Floor` finding is never waivable inline (with or without `lowerStoryFloor`), while a story's `Reflex` finding is waived at `Finish`. Findings of rules about DSAF itself or about waivers (basis `meta`) keep their tier.

Outputs:

- Every finding in a story or example file carries `fileKind` (`"story"` or `"example"`). A lowered finding also carries `fileKindFrom` (its tier before, `"reflex"`, or `"floor"` with `lowerStoryFloor`), and `demotedBy: "file-kind:story"` or `"file-kind:example"` when no earlier step (a profile, a vendored file) already set `demotedBy`. This holds in `check --json`, `audit --json`, `audit-summary.json`, `--findings-ndjson`, `hook check --json`, the MCP results and the Node API; SARIF (level from the tier, `demotedBy` in the result properties), JUnit and GitLab Code Quality show the reported level.
- `files.fileKindLoweredCount` counts the lowered findings, `files.fileKindFloorKept` the `Floor` findings that kept gating, and `files.fileKindHeldByLock` the findings a locked setting held. The text summary of `dsaf check` prints one `Story and example files: ...` line, `audit-summary.md` one bullet, and `dsaf hook check` one `DSAF_HOOK_STORY_EXAMPLE:` line; the `hook check` text listing adds `(story file: lowered from reflex)` to each lowered finding.

Scope: `dsaf check`, `dsaf audit`, `dsaf hook check`, `dsaf hook stdin`, `dsaf tokens`, `dsaf adoption`, the Node API and the MCP tools `dsaf_audit` and `dsaf_hook_check`. Page URLs and routes of the runtime audit are not files and are not classified.

## Open Graph image templates

An Open Graph image template is markup that satori or takumi rasterise to a fixed-size PNG: the argument of `new ImageResponse(...)`, Next.js `opengraph-image` and `twitter-image` modules, `og-image` and `open-graph-image` modules, `*.satori.*` and `*.takumi.*` files, and Nuxt OG Image components under an `OgImage/` directory. The renderer has no access to the page's stylesheets or design tokens, so the literals in it are the template's own. The DOM accessibility rules skip these templates, and so do the token, spacing, typography and scale rules: `dsaf/hardcoded-color`, `dsaf/named-color`, `dsaf/style-object-color`, `dsaf/no-spectral-tailwind-color`, `dsaf/tailwind-arbitrary`, `dsaf/off-grid-spacing`, `dsaf/off-scale-spacing`, `dsaf/off-scale-font-size`, `dsaf/off-scale-radius` and `dsaf/off-scale-z-index`. In a template file every finding of those rules is left out; in any other script file only the lines of the `new ImageResponse(...)` call are, so a page element next to the call is still checked. Other rules still apply. The values still count in the `dsaf/css-proliferation` census and in the token compliance percentage.

## Configuration hash

`hash` is the first 12 hexadecimal characters of the SHA-256 digest of the resolved effective policy. Because it depends strictly on resolved content, identical configurations in different paths share the same hash. `check --json`, `audit --json`, and `hook check --json` attach `config: { path, hash }`, and findings modified by `rules` include `raisedBy` or `demotedBy` referencing that hash.

## Waivers

Waivers are stored outside `dsaf.config.json` so policy changes and temporary exceptions stay cleanly separated:

- **Inline waivers:** Place `dsaf-ignore <rule-id> -- <concrete reason, at least 12 characters>` in a comment adjacent to the code. In a server template (`.html`), a comment of the template engine (`{# … #}`, `<%# … %>`, `{{!-- … --}}`, `{{/* … */}}`, `<?php /* … */ ?>`) does the same as an HTML comment, and the browser does not get it. Valid for `Reflex` and `Finish` findings; rejected on `Floor` findings (`dsaf/floor-waiver-rejected`). Unused inline waivers are listed with `--report-unused-ignores` and fail with exit `1` under `--fail-on-unused-ignores`. A comment on its own line covers the next line of code; a comment on a line of code covers that line. On a line with more than 80 characters of code, comments of this kind not counted (a minified stylesheet), it covers one declaration, style object or class list only: the one directly before the comment when only its end (`;`, or the `}}` of a style object) is between them, otherwise the first finding of the rule after the comment, or the last one before a comment at the end of the line. What an expression, a template tag, a string or a `url()` holds does not end it; in an object of class lists (the variants of `cva`), each entry is one class list.
- **Central waivers (`.dsaf/waivers.json`):** Discovered upward from the target like `dsaf.config.json`. Inspect status via `dsaf waivers list [dir] [--expiring] [--days <n>] [--json]` (`active`, `expiring` within `--days` default `30`, `expired`, or `rejected` for a Floor waiver the gate does not accept).
- **ESLint disable comments for accessibility rules:** An `eslint-disable-next-line`, `eslint-disable-line`, or block `/* eslint-disable ... */ ... /* eslint-enable */` comment (also `<!-- eslint-disable... -->` in Vue and HTML templates and `{/* ... */}` in JSX) that names the ESLint rule making the same check as a DSAF accessibility rule (listed below) is a waiver under exactly the `dsaf-ignore` policy: it never waives a `Floor` finding (the finding stays active and `dsaf/floor-waiver-rejected` is reported at the comment), and it needs a concrete reason after ` -- `, as in `// eslint-disable-next-line jsx-a11y/click-events-have-key-events -- Enter on the list handles it` (without one, or with a boilerplate reason, the finding stays active and `dsaf/waiver-reason-weak` is reported). Since these rules are `Floor` rules, such a comment waives a finding only where the profile or a `"warn"` level in `rules` makes the rule `Reflex`. A bare `eslint-disable` with no rule list, and a disable of any other rule, waive nothing and report nothing. Only real comments count: the same text in a string or template literal is ignored. A waived finding is listed with the other waived findings (counted in `waived`), with `waiverSource: "eslint-disable"`, `waiverReason` holding the reason and `waiverLine` the comment's line; the rejected-waiver and weak-reason findings carry `waiverSource` too. A block disable runs to the next `eslint-enable` that names the rule or names no rule, or to the end of the file. An eslint-disable that matches no DSAF finding is ESLint's business and is not reported as unused.

| DSAF rule | ESLint rules that waive it |
|---|---|
| `dsaf/a11y-click-events-have-key-events` | `jsx-a11y/click-events-have-key-events`, `vuejs-accessibility/click-events-have-key-events` |
| `dsaf/a11y-mouse-events-have-key-events` | `jsx-a11y/mouse-events-have-key-events`, `vuejs-accessibility/mouse-events-have-key-events` |
| `dsaf/a11y-interactive-supports-focus` | `jsx-a11y/interactive-supports-focus`, `vuejs-accessibility/interactive-supports-focus` |
| `dsaf/a11y-no-autofocus` | `jsx-a11y/no-autofocus`, `vuejs-accessibility/no-autofocus` |
| `dsaf/a11y-no-distracting-elements` | `jsx-a11y/no-distracting-elements`, `vuejs-accessibility/no-distracting-elements` |
| `dsaf/a11y-heading-has-content` | `jsx-a11y/heading-has-content`, `vuejs-accessibility/heading-has-content` |
| `dsaf/a11y-media-has-caption` | `jsx-a11y/media-has-caption`, `vuejs-accessibility/media-has-caption` |
| `dsaf/a11y-aria-props` | `jsx-a11y/aria-props`, `vuejs-accessibility/aria-props` |
| `dsaf/a11y-aria-roles` | `jsx-a11y/aria-role`, `vuejs-accessibility/aria-role` |
| `dsaf/a11y-aria-required-attr` | `jsx-a11y/role-has-required-aria-props`, `vuejs-accessibility/role-has-required-aria-props` |
| `dsaf/a11y-positive-tabindex` | `jsx-a11y/tabindex-no-positive`, `vuejs-accessibility/tabindex-no-positive` |
| `dsaf/a11y-frame-title` | `jsx-a11y/iframe-has-title`, `vuejs-accessibility/iframe-has-title` |
| `dsaf/a11y-image-alt`, `dsaf/a11y-area-alt`, `dsaf/a11y-object-alt` | `jsx-a11y/alt-text`, `vuejs-accessibility/alt-text` |
| `dsaf/a11y-link-name` | `jsx-a11y/anchor-has-content`, `vuejs-accessibility/anchor-has-content` |
| `dsaf/a11y-anchor-is-valid` | `jsx-a11y/anchor-is-valid` |
| `dsaf/a11y-aria-valid-attr-value` | `jsx-a11y/aria-proptypes` |
| `dsaf/a11y-aria-allowed-attr` | `jsx-a11y/role-supports-aria-props` |
| `dsaf/a11y-autocomplete-valid` | `jsx-a11y/autocomplete-valid` |
| `dsaf/a11y-html-has-lang` | `jsx-a11y/html-has-lang` |
| `dsaf/a11y-html-lang-valid` | `jsx-a11y/lang` |

Rules with no exact ESLint equivalent are not waived by any ESLint comment, for example `dsaf/a11y-label` (`jsx-a11y/label-has-associated-control` checks the `<label>`, not the control), `dsaf/a11y-button-name` (`control-has-associated-label` covers more elements), `dsaf/a11y-aria-hidden-focus` (`no-aria-hidden-on-focusable` checks the element itself, DSAF its focusable descendants) and `dsaf/a11y-no-duplicate-id`.

```json
{
  "waivers": [
    {
      "rule": "dsaf/hardcoded-color",
      "files": ["src/legacy/**"],
      "reason": "Legacy checkout is scheduled for replacement in Q3; colors are frozen until migration.",
      "owner": "payments-team",
      "expires": "2027-03-31",
      "ticket": "PAY-1204"
    }
  ]
}
```

Every central waiver entry requires `rule`, `reason`, `owner`, and either `files` (a glob or array of globs) or `file` + `snippetHash` (SHA-256 of the trimmed source line). `expires`, `ticket`, and `approvedBy` are optional. Unknown keys, unknown rule identifiers, or boilerplate reasons exit with code `2`. DTCG token findings in `.json` files reported line 1 in earlier releases and now report the line of their token; a `file` + `snippetHash` entry written for one of them against line 1 still waives that rule's findings in that file, and an entry hashed from the token's own line waives only that token.

- Expired waivers suppress nothing and emit `dsaf/waiver-expired` (`Reflex`). "Today" is the UTC date of the system clock; `SOURCE_DATE_EPOCH` does not change it.
- Waiving a `Floor` rule requires `"allowFloorWaivers": true` in `dsaf.config.json` and, on the waiver entry, `owner`, an `approvedBy` that is not the same name as `owner` (compared without case or surrounding spaces), and an `expires` between today and 365 days from today. An entry that misses any of these waives nothing and reports `dsaf/floor-waiver-rejected` with the reason. A Floor exception that is still needed after a year is renewed by editing `expires`, which shows in review.
- Integrity rules with basis `meta` cannot be waived.

## Integrity receipts, provenance, and manifest coverage

`dsaf check`, `dsaf audit`, and `dsaf doctor` verify three optional integrity files relative to the audited root (reporting nothing when absent):

| File | Rule | Trigger condition |
|---|---|---|
| `.dsaf/waivers.json` (scorecard entries with `id`), `scores.json` (`waivers`, `na_justifications`) | `dsaf/waiver-receipt-drift` (`Reflex`) | A recorded SHA-256 `evidence` file hash differs from disk or the file is missing. |
| `tokens/provenance.json`, `.dsaf/provenance.json`, or a header comment in `_ds_bundle.js`, `dist/tokens.css`, `build/tokens.css`, `tokens/tokens.css` | `dsaf/provenance-stale` (`Reflex`) | A recorded source hash differs from the current token source or the source file is missing. |
| `_ds_manifest.json` or `.dsaf/ds-manifest.json` | `dsaf/manifest-coverage-gap` (`Finish`) | A shipped component or template file is absent from all manifest lists. |

### Evidence receipts

`evidence` maps repository-relative file paths to `sha256:<64-hex>` hashes. Run `dsaf doctor . --refresh-receipts` to compute refreshed hashes read-only without modifying files. Gate waivers keyed by `rule` do not carry `evidence`.

```json
{
  "na_justifications": {
    "DS05": {
      "reason": "No motion animations ship on this static documentation surface.",
      "owner": "design-systems-lead",
      "verifiedBy": "audit-runtime",
      "evidence": {
        "src/app.css": "sha256:<64 hex>"
      }
    }
  }
}
```

### Token build provenance

Token pipelines can embed source file hashes (`64` hex characters, optionally prefixed with `sha256:`) in `provenance.json` using `source` + `sourceSha256`, `sources`, or `artifacts[].sources`, or on line 1 of compiled bundles:

```css
/* @dsaf-provenance: {"sources":{"tokens/base.json":"sha256:<64 hex>"}} */
```

(`@ds-bundle:` is also accepted.)

### Manifest coverage

Component manifests declare `components`, `templates`, or `entries` (each containing paths or objects with `path` / `file`), plus an optional `allowlist`. DSAF scans direct children of `components/`, `src/components/`, and `templates/` with extensions `.tsx`, `.jsx`, `.ts`, `.js`, `.vue`, `.svelte`, and `.html` (excluding `index.*`, test, spec, and story files). A non-scoring `dsaf ds-manifest` output lacking those four arrays is not flagged.

```json
{
  "components": ["src/components/Button.tsx"],
  "templates": [],
  "allowlist": ["src/components/Internal.tsx"]
}
```

When `--finding-baseline` is active and unbaselined Floor or Reflex findings appear, DSAF emits `dsaf/new-drift-finding` (`Reflex`) summarizing the new findings while leaving `--fail-on-new` in control of the exit code.

## Action states for `dsaf runtime`

Use `dsaf runtime <target> --actions <file.json>` to verify interactive UI states that only exist after user input (such as open dialogs, expanded dropdown menus, or switched tabs). Schema: `schemas/dsaf-runtime-actions-1.schema.json`. (Actions have no key in `dsaf.config.json`: `dsaf runtime` uses only `externalVarPrefixes` and the locked rule identifiers from that file, and an invalid file stops it with exit code `2`.)

```json
{
  "schema": "dsaf-runtime-actions/1",
  "states": [
    {
      "name": "invite-dialog",
      "match": "settings",
      "steps": [
        { "click": "#invite" },
        { "waitFor": "dialog[open]", "state": "visible" },
        { "fill": "dialog input[name=team]", "value": "Design" },
        { "expect": "#invite", "attribute": "aria-expanded", "value": "true", "timeout": 2000 }
      ]
    }
  ]
}
```

| Step object | Behavior |
|---|---|
| `{ "click": "<selector>" }` | Clicks the first element matching `<selector>`. |
| `{ "hover": "<selector>" }` | Moves the pointer over the matched element. |
| `{ "focus": "<selector>" }` | Focuses the matched element. |
| `{ "fill": "<selector>", "value": "<text>" }` | Replaces the value of an input field. |
| `{ "press": "<key>", "selector": "<selector>" }` | Presses a key (`Escape`, `ArrowDown`, `Control+A`); targets the focused element if `selector` is omitted. |
| `{ "waitFor": "<selector>", "state": "visible" }` | Waits until the element is `visible` (default), `hidden`, `attached`, or `detached`. |
| `{ "expect": "<selector>", "state": "visible" }` | Asserts the element is `visible` or `hidden`. |
| `{ "expect": "<selector>", "attribute": "<name>", "value": "<text>" }` | Asserts the attribute exists or equals `value`. |

- **Closed step vocabulary:** No arbitrary script execution steps exist; unknown keys exit with code `2`.
- **Timeouts and matching:** Every step supports `timeout` (`1` to `30000` milliseconds, default `4000`). `name` allows letters, digits, `-`, and `_`. Optional `match` limits execution to targets whose file name or URL contains that substring.
- **Execution and isolation:** Each action state starts from a fresh page load at `1440x900` in light theme, re-runs geometry, overflow, target-size, boundary contrast, focus-leak, covered-text, and `axe-core` checks (skipping hover contrast so pointer movement does not close menus), and tags findings with `action:<name>`.
- **Unreachable states:** Failed steps report `dsaf/runtime-interaction-fail` and add the state to `needsReview` (excluded from audited coverage). This emits a `Reflex` warning under the default profile and fails the run under `--profile strict` or `--fail-on-unreachable-action`.
- `--actions` cannot be combined with `--cdp` because attached live browser tabs are never reloaded.
