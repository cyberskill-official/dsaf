# Configuration: `dsaf.config.json`

`dsaf.config.json` holds a repository's audit settings: the gate profile, rule levels, ignored files and limits. The file is optional; without it the defaults in the [keys](#keys) table apply. This page describes DSAF `2026.12.3` and was checked against `skill/scripts/config.mjs`.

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

Print what DSAF resolved, with the files it came from and its hash:

```bash
npx -y @cyberskill/dsaf@2026.12.3 config .
```

The output has `path`, `sources` (every file in the `extends` chain, parents first), `hash`, and the effective keys. It prints `null` when no config applies. An invalid config exits `2`.

## Where the file is looked up

- The nearest `dsaf.config.json` from the target directory upwards is used, up to and including the repository root (the directory that holds `.git`). In a monorepo a package can have its own file.
- Nothing above the repository root is read.
- Outside a repository only the target directory itself is checked.
- `--config <file>` on `dsaf check`, `dsaf audit` and `dsaf hook check` names the file directly.
- Only that one file is used; files further up are not merged in. Use `extends` to share settings.
- The file is read by `dsaf check`, `dsaf audit`, `dsaf hook check`, and by `dsaf baseline write` / `dsaf baseline prune` (they run the audit). `dsaf runtime` does not read it; pass `--profile` / `--rule-set` to it directly.

## Keys

A key that is not in this table is an error (exit `2`).

| Key | Type | Default | Meaning |
|---|---|---|---|
| `$schema` | string | none | Accepted and ignored, for editors. |
| `extends` | string or array of strings | none | Parent config(s). See below. |
| `profile` | `"wcag22-aa"`, `"wcag21-aa"`, `"design-system"`, `"strict"` | `"wcag22-aa"` | Which Floor findings block the gate. `strict` is every Floor rule plus axe best-practice rules. |
| `ruleSet` | version string such as `"2026.12"` or `"2026.12.3"` | none | Rules introduced after that version are reported at Finish and never block. |
| `rules` | object: rule id to `"off"`, `"warn"`, `"error"` | `{}` | `off` drops the finding, `warn` reports it at Reflex, `error` makes it Floor. Applied after the profile. |
| `ignores` | array of globs | `[]` | Files that are not analysed. `*`, `**` and `?` are supported; a trailing `/` matches a directory. Paths are relative to the config file's directory. |
| `failOnUnanalysed` | boolean | `false` | Exit `1` when no file was analysed or some file was skipped. Same as `--fail-on-unanalysed`. |
| `maxFileSize` | whole number of bytes | `1000000` | Larger files are reported as skipped instead of analysed. |
| `allowFloorWaivers` | boolean | `false` | Lets `.dsaf/waivers.json` waive a Floor finding when the entry also has `approvedBy` and `expires`. |
| `locked` | array of strings | `[]` | Names a child config may not weaken. See below. |

Rule ids are listed in the [rule reference](rules-reference.md).

## `extends`

- A value that starts with `.` or is absolute is a path, relative to the file that contains it. A directory means the `dsaf.config.json` inside it.
- Any other value is a package: `node_modules/<value>` is searched from the config's directory upwards, and the package's `dsaf.config.json` (or the file the value points at) is used.
- With an array, later parents override earlier ones. The file's own keys override its parents.
- `rules` are merged key by key. `ignores` and `locked` are concatenated. The other keys are replaced.
- A cycle, a chain deeper than 8, or a parent that cannot be found exits `2`.

## `locked`

A parent lists what its children must not weaken:

- `"profile"`, `"ruleSet"`, `"failOnUnanalysed"`, `"maxFileSize"`, `"allowFloorWaivers"`, `"ignores"`: a child that sets a different value is rejected.
- A rule id: a child may keep or raise the level, not lower it. A locked rule with no level in the parent counts as `error`.

A violation exits `2` and names the file that holds the lock. `--profile` on the command line is rejected the same way when it differs from a locked `profile`.

## Precedence

Highest first:

| Setting | 1 | 2 | 3 | 4 |
|---|---|---|---|---|
| Profile | `--profile` | `profile` in the config | `DSAF_PROFILE` environment variable | `wcag22-aa` |
| Rule set | `--rule-set` | `ruleSet` in the config | none | |
| Fail on unanalysed files | on when either `--fail-on-unanalysed` or the config sets it | | | |
| File size limit | `--max-file-size` (`hook check`) | `maxFileSize` in the config | `DSAF_MAX_FILE_BYTES` | `1000000` |

`rules` and `ignores` have no command-line equivalent.

`--profile` and `--rule-set` are accepted by `dsaf check`, `dsaf audit`, `dsaf hook check`, `dsaf runtime`, `dsaf baseline write` and `dsaf baseline prune`. A baseline file records the profile and rule set it was written under; comparing it later under another gate prints one warning and changes no count and no verdict.

Flags that are not policy and have no config key: `--jobs <n|auto>` (worker threads, default 1), `--cache` / `--cache-dir <dir>` (per-file result cache, default directory `.dsaf/cache`), `--fail-on <tier>`, `--fail-on-unused-ignores`.

## The config hash

`hash` is the first 12 hex characters of the SHA-256 of the effective config. It depends only on the content, so the same config at another path has the same hash. `dsaf hook check --json`, `dsaf check --json` and `dsaf audit --json` include it as `config.hash`, so a result can be tied to the policy that produced it. A finding changed by `rules` carries `raisedBy` or `demotedBy` with that hash.

## Waivers

Waivers are not part of `dsaf.config.json`:

- Inline: `dsaf-ignore <rule id> -- <concrete reason, at least 12 characters>` in a comment next to the code. Accepted for Reflex and Finish findings. On a Floor finding it is rejected and reported as `dsaf/floor-waiver-rejected`. A comment that suppresses nothing is listed with `--report-unused-ignores` and fails the run (exit `1`) with `--fail-on-unused-ignores`, on `dsaf check`, `dsaf audit` and `dsaf hook check`.
- Central: `.dsaf/waivers.json`, looked up the same way as the config. `dsaf waivers list [dir] [--expiring] [--days <n>] [--json]` lists the entries with their state: `active`, `expiring` (expires within `--days`, default 30) or `expired`. `--expiring` keeps only the expiring and expired entries. The command exits `0` when it could list and `2` on a malformed file; the state of the entries does not change the exit code.

```json
{
  "waivers": [
    {
      "rule": "dsaf/hardcoded-color",
      "files": ["src/legacy/**"],
      "reason": "Legacy checkout is replaced in Q3; colours are frozen until then",
      "owner": "payments-team",
      "expires": "2027-03-31",
      "ticket": "PAY-1204"
    }
  ]
}
```

Each entry needs `rule`, `reason`, `owner`, and either `files` (a glob or an array of globs) or `file` plus `snippetHash` (SHA-256 of the trimmed source line). `expires`, `ticket` and `approvedBy` are optional. An unknown key, an unknown rule id or a boilerplate reason exits `2`. An expired entry waives nothing and is reported as `dsaf/waiver-expired`, a Reflex warning that says whether the entry still covers findings. The findings it used to waive are active again and fail the gate only if their own tier does. A Floor finding is waived only when the config sets `"allowFloorWaivers": true` and the entry has `approvedBy` and `expires`. Rules with basis `meta` cannot be waived.

## Integrity files read by `dsaf check` and `dsaf audit`

Three optional files are verified on every `dsaf check` / `dsaf audit` run (and by `dsaf doctor`). All paths are relative to the audited directory. When a file is absent, its rule reports nothing.

| File | Rule | Reported when |
|---|---|---|
| `.dsaf/waivers.json` (scorecard waivers: entries with `id`), `scores.json` (`waivers`, `na_justifications`) | `dsaf/waiver-receipt-drift` (Reflex) | An `evidence` entry no longer matches the file, or the file is gone |
| `tokens/provenance.json`, `.dsaf/provenance.json`, or a first-line header in `_ds_bundle.js`, `dist/tokens.css`, `build/tokens.css`, `tokens/tokens.css` | `dsaf/provenance-stale` (Reflex) | A recorded source hash no longer matches the source file, or the source is gone |
| `_ds_manifest.json`, else `.dsaf/ds-manifest.json` | `dsaf/manifest-coverage-gap` (Finish) | A shipped file is in none of the manifest's lists |

Receipts. `evidence` maps a path to `sha256:<64 hex>` of the file bytes. `dsaf doctor . --refresh-receipts` prints the current values; it does not write them. A gate waiver (an entry with `rule`) has no `evidence` key.

```json
{ "na_justifications": { "D5": { "reason": "No motion on this surface", "evidence": { "src/app.css": "sha256:<64 hex>" } } } }
```

Provenance. Your token build writes the hashes of the sources it compiled, and DSAF verifies them. A hash is 64 hex characters, with or without the `sha256:` prefix. `provenance.json` accepts any of `source` + `sourceSha256`, `sources`, and `artifacts[].sources`:

```json
{
  "sources": { "tokens/base.json": "sha256:<64 hex>" },
  "artifacts": [{ "output": "dist/tokens.css", "sources": { "tokens/base.json": "sha256:<64 hex>" } }]
}
```

A bundle carries the same map in a comment on its first line: `/* @dsaf-provenance: {"sources":{"tokens/base.json":"sha256:<64 hex>"}} */` (`@ds-bundle:` is accepted too).

Manifest coverage. The manifest lists shipped files in `components`, `templates` or `entries` (each an array of paths, or of objects with `path` or `file`). `allowlist` has the same shape and names files left out on purpose. Checked files are the direct children of `components/`, `src/components/` and `templates/` with the extensions `tsx`, `jsx`, `ts`, `js`, `vue`, `svelte`, `html`, except `index.*`, tests, specs and stories. A manifest with none of the four lists (for example the output of `dsaf ds-manifest --json`) is not checked by `dsaf check`.

```json
{ "components": ["src/components/Button.tsx"], "templates": [], "allowlist": ["src/components/Internal.tsx"] }
```

With `--finding-baseline`, a run that has new Floor or Reflex findings also reports one `dsaf/new-drift-finding` (Reflex) that counts them and names the first three. It is added after the baseline comparison, so a baseline never hides it, and `--fail-on-new` still decides the exit code.

## Action states for `dsaf runtime`

`dsaf runtime <target> --actions <file.json>` audits a page in states that only exist after interaction: an open dialog,
an expanded menu, another tab. The file lists named states; each state is a short chain of steps. It is not read from
`dsaf.config.json` (`dsaf runtime` does not read that file). Schema: `schemas/dsaf-runtime-actions-1.schema.json`.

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

| Step | Meaning |
|---|---|
| `{ "click": "<selector>" }` | click the first matching element |
| `{ "hover": "<selector>" }` | move the pointer over it |
| `{ "focus": "<selector>" }` | focus it |
| `{ "fill": "<selector>", "value": "<text>" }` | replace the value of a field |
| `{ "press": "<key>", "selector": "<selector>" }` | press a key (`Escape`, `ArrowDown`, `Control+A`); without `selector` the focused element gets it |
| `{ "waitFor": "<selector>", "state": "visible" }` | wait for `visible` (default), `hidden`, `attached` or `detached` |
| `{ "expect": "<selector>", "state": "visible" }` | require `visible` or `hidden` |
| `{ "expect": "<selector>", "attribute": "<name>", "value": "<text>" }` | require the attribute to be present, or to equal `value` |

- The vocabulary is closed. There is no step that runs script, and a step with an unknown key is a usage error (exit 2).
- Every step has a `timeout` in milliseconds (1 to 30000, default 4000).
- `name` is letters, digits, `-` and `_`. `match` is optional: the state only runs on targets whose file name or URL contains it.
- Each state starts from a fresh load of the page. After its steps, the per-state probes (geometry, overflow, target size,
  boundary contrast, focus leaks, covered text, axe-core) run again at desktop 1440x900 in the light theme. Their findings carry
  `action:<name>` in `states`; a defect also present on the loaded page is one finding with both states. The hover-contrast
  probe is skipped in an action state, because moving the pointer can undo the state.
- A step that cannot be done is the finding `dsaf/runtime-interaction-fail` on that state (which step, and why). The state's
  probes do not run, and the state is also listed under `needsReview`, so it is never counted as audited. Under the default
  profile that finding is advice (Reflex); under `--profile strict`, or with `--fail-on-unreachable-action` under any profile, it fails the page.
- `files[].actionStates` in the JSON lists each state with `reached` and, when a step failed, `failedStep` (1-based).
- `--actions` cannot be combined with `--cdp`: an attached live tab is never reloaded.
