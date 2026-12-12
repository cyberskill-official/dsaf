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
  "failOnUnanalysed": true,
  "maxFileSize": 2000000,
  "allowFloorWaivers": false,
  "locked": ["profile", "dsaf/a11y-image-alt"]
}
```

Inspect the resolved policy, source chain, and SHA-256 hash for any directory:

```bash
npx -y @cyberskill/dsaf@2026.12.5 config .
```

The output reports `path`, `sources` (every configuration in the inheritance chain, parents first), `hash`, and the effective keys, or `null` when no configuration applies. An invalid policy exits with code `2`.

## Discovery and lookup

- DSAF searches upward from the target directory for the nearest `dsaf.config.json`, stopping at the repository root (the directory containing `.git`). In a monorepo, individual packages can maintain separate policies.
- Directories above the repository root are never read. Outside a Git repository, only the target directory itself is searched.
- Pass `--config <file>` on `dsaf check`, `dsaf audit`, `dsaf hook check`, `dsaf hook stdin`, `dsaf fix`, `dsaf tokens`, `dsaf adoption`, or `dsaf doctor` to specify a file explicitly.
- Only one discovered `dsaf.config.json` applies; parent files are not merged implicitly unless referenced through `extends`.
- `dsaf check`, `dsaf audit`, `dsaf hook check`, `dsaf hook stdin`, `dsaf fix`, `dsaf tokens`, `dsaf adoption`, `dsaf doctor`, `dsaf config`, and repository scans in `dsaf baseline write` / `dsaf baseline prune` (`--findings <file>` uses that precomputed file instead) read `dsaf.config.json`. `dsaf runtime` does not read it; pass `--profile` and `--rule-set` on the command line instead.

## Configuration keys

Any key not listed below fails validation with exit code `2`.

| Key | Type | Default | Description |
|---|---|---|---|
| `$schema` | string | none | Accepted and ignored for editor autocomplete. |
| `extends` | string or string array | none | Parent configuration paths or package names. |
| `profile` | `"wcag22-aa"`, `"wcag21-aa"`, `"design-system"`, `"strict"` | `"wcag22-aa"` | Controls which Floor rules block the gate. `strict` blocks on all Floor rules plus `axe-core` best-practice rules. |
| `ruleSet` | version string (`"2026.12"`, `"2026.12.5"`) | none | Pins gating rules to a release version; newer rules report at `Finish` and never fail the gate. |
| `rules` | object (`<rule-id>`: `"off"` \| `"warn"` \| `"error"`) | `{}` | Overrides individual rules after the gate profile is applied (`off` suppresses, `warn` sets `Reflex`, `error` sets `Floor`). |
| `ignores` | array of glob patterns | `[]` | Paths excluded from analysis (`*`, `**`, `?`, and trailing `/` for directories), resolved relative to the configuration file's directory. |
| `failOnUnanalysed` | boolean | `false` | Fails with exit code `1` when zero files are analyzed or any file is skipped. Equivalent to `--fail-on-unanalysed`. |
| `maxFileSize` | integer (bytes) | `1000000` | Files larger than this limit are skipped with a coverage reason rather than analyzed. |
| `allowFloorWaivers` | boolean | `false` | Allows `.dsaf/waivers.json` entries containing `owner`, `approvedBy`, and non-expired `expires` to waive Floor findings. |
| `locked` | array of strings | `[]` | Configuration keys or rule identifiers that child policies may not weaken. |
| `customRules` | array of rule objects | `[]` | Project rules declared as data (experimental): a CSS declaration, element or token matcher with a message and a level. Never code. See [Custom rules](custom-rules.md). Lock them with `"customRules"` or a rule id in `locked`. |

All rule identifiers are listed in the [Rule Reference](rules-reference.md).

## Inheritance (`extends`)

- Values starting with `.` or `/` resolve relative to the file containing `extends`; pointing to a directory loads its `dsaf.config.json`.
- Bare package names resolve upward through `node_modules/<package>` (reading either the specified file or the package's `dsaf.config.json`).
- For auto-discovered `dsaf.config.json` files, both the configuration file itself and any `extends` targets (relative paths, symlinks, or `node_modules` walks) must stay within the repository root. Pass `--config <file>` to extend shared policy files outside the repository.
- When given an array, later parents override earlier parents, and the child configuration overrides all parents.
- `rules` merges key by key; `ignores` and `locked` concatenate; all other keys replace parent values.
- Circular references, inheritance chains deeper than 8 levels, or missing parents exit with code `2`.

## Policy locks (`locked`)

Organizations can lock baseline standards in a shared parent configuration:

- Locking `"profile"`, `"ruleSet"`, `"failOnUnanalysed"`, `"maxFileSize"`, `"allowFloorWaivers"`, or `"ignores"` rejects any child value that differs from the parent.
- Locking a rule identifier prevents child policies from lowering its severity (for example from `"error"` to `"warn"` or `"off"`); a locked rule with no explicit level in the parent defaults to `"error"`.

Any lock violation — including passing `--profile`, `--rule-set`, `--max-file-size`, or explicit `--config` on the command line (or via Model Context Protocol) that weakens or contradicts a locked setting in a parent or repository config — exits with code `2` and names the locking configuration file.

## Precedence order

Highest precedence first:

| Setting | 1 | 2 | 3 | 4 |
|---|---|---|---|---|
| Profile | `--profile` flag | `profile` in `dsaf.config.json` | `DSAF_PROFILE` environment variable | `wcag22-aa` |
| Rule set | `--rule-set` flag | `ruleSet` in `dsaf.config.json` | none | — |
| Fail on unanalyzed files | Enabled if either `--fail-on-unanalysed` or `failOnUnanalysed` is `true` | — | — | — |
| File size limit | `--max-file-size` (`check`, `audit`, `hook check`, `hook stdin`, `fix`, `tokens`, `adoption`, `doctor`) | `maxFileSize` in `dsaf.config.json` | `DSAF_MAX_FILE_BYTES` | `1000000` |

`rules` and `ignores` are configured exclusively in `dsaf.config.json`.

`--profile` and `--rule-set` are supported by `dsaf check`, `dsaf audit`, `dsaf hook check`, `dsaf hook stdin`, `dsaf fix`, `dsaf tokens`, `dsaf adoption`, `dsaf doctor`, `dsaf runtime`, `dsaf baseline write`, `dsaf baseline prune`, and `dsaf diff`. Baselines record the profile and rule set used when created; later diffs under another gate emit a single warning without altering counts or verdicts.

Execution flags (`--jobs`, `--cache`, `--cache-dir`, `--fail-on`, `--fail-on-unused-ignores`) are runtime controls and have no `dsaf.config.json` keys.

## Configuration hash

`hash` is the first 12 hexadecimal characters of the SHA-256 digest of the resolved effective policy. Because it depends strictly on resolved content, identical configurations in different paths share the same hash. `check --json`, `audit --json`, and `hook check --json` attach `config: { path, hash }`, and findings modified by `rules` include `raisedBy` or `demotedBy` referencing that hash.

## Waivers

Waivers are stored outside `dsaf.config.json` so policy changes and temporary exceptions stay cleanly separated:

- **Inline waivers:** Place `dsaf-ignore <rule-id> -- <concrete reason, at least 12 characters>` in a comment adjacent to the code. Valid for `Reflex` and `Finish` findings; rejected on `Floor` findings (`dsaf/floor-waiver-rejected`). Unused inline waivers are listed with `--report-unused-ignores` and fail with exit `1` under `--fail-on-unused-ignores`.
- **Central waivers (`.dsaf/waivers.json`):** Discovered upward from the target like `dsaf.config.json`. Inspect status via `dsaf waivers list [dir] [--expiring] [--days <n>] [--json]` (`active`, `expiring` within `--days` default `30`, or `expired`).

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

Every central waiver entry requires `rule`, `reason`, `owner`, and either `files` (a glob or array of globs) or `file` + `snippetHash` (SHA-256 of the trimmed source line). `expires`, `ticket`, and `approvedBy` are optional. Unknown keys, unknown rule identifiers, or boilerplate reasons exit with code `2`.

- Expired waivers suppress nothing and emit `dsaf/waiver-expired` (`Reflex`).
- Waiving a `Floor` rule requires both `"allowFloorWaivers": true` in `dsaf.config.json` and `owner`, `approvedBy`, and non-expired `expires` (`YYYY-MM-DD >= today`) on the waiver entry.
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

Use `dsaf runtime <target> --actions <file.json>` to verify interactive UI states that only exist after user input (such as open dialogs, expanded dropdown menus, or switched tabs). Schema: `schemas/dsaf-runtime-actions-1.schema.json`. (`dsaf runtime` does not read `dsaf.config.json`.)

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
