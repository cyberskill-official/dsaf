# JSON Schemas

Every versioned JSON document emitted or accepted by DSAF includes a `schema` field formatted as `dsaf-<name>/<N>`. DSAF ships **33 JSON Schema (Draft 2020-12) definitions** inside `schemas/` in both the npm package and the Git repository: 32 output schemas and 1 user-authored input schema (`dsaf-runtime-actions/1`).

Each schema's `$id` resolves to `https://cyberskill-official.github.io/dsaf/schemas/<file>`, and `docs/public/schemas/` mirrors `schemas/` directly on the documentation site at `https://dsaf.cyberskill.world/schemas/<file>`.

## Compatibility contract

- **Additive evolution:** Within a schema major version (`/<N>`), properties are only added, never removed or renamed. Top-level and nested objects stay open (`additionalProperties: true`) so consumers ignore unknown future fields safely.
- **Breaking bumps:** Removing, renaming, or changing the type of a field or removing an allowed enum value increments the version suffix (for example `dsaf-tokens/2` -> `dsaf-tokens/3`) in a new schema file while preserving prior schema files.
- **Closed enumerations:** Enum fields (`tier`, `severity`, `status`, `coverageStatus`, `failOn`, `profile`, and error `code`) are closed; new enum members are treated as schema updates and documented in release notes.
- **Timestamps and paths:** `generated` timestamps honor `SOURCE_DATE_EPOCH` when set. Finding `.file` paths in JSON outputs are relative to the audited target directory (`--sarif`, `--github`, `--junit`, and `--gitlab-codequality` normalize finding paths relative to the Git root when inside a repository). Stdout `--json` from `check`, `audit`, `hook check`, and `tokens` (plus `tokens --out <file>` and Model Context Protocol `dsaf_audit`, `dsaf_tokens`, `dsaf_hook_check`) normalizes `target` relative to the Git root inside a repository or `.` outside one, and `config.path` the same way (its file name alone when it lies outside the repository) (`waivers list` emits `file: ".dsaf/waivers.json"` with no `target` field, and `runtime` normalizes `files[].sourcePath` relative to the working directory); `dsaf audit --out <dir>` (`audit-summary.json`, `tokens.json`, and `recon.json`), secondary commands (`config`, `recon`, `personas`, `ds-manifest`, `adoption`, `doctor`, `design-md`, `fix`, `rules --for`, `setup`, `update`, `install-skill`, `mcp install`, `guardrails`), and auxiliary fields (`sources[]`, `regressionDiff.reportFile`, `findingBaselineDiff.baselineFile`, `runtime.annotatedScreenshots[].path`, `runtime.files[].annotatedScreenshot`, `codeConnect.directory`, and external `designMd.file`) emit resolved paths even inside a Git repository.

## Validation depth

Output schemas validate the top three structural levels (required properties, types, and closed enums) across real command outputs tested by `npm run test:schemas`, leaving user-keyed maps (token names, rule identifiers, phase labels) open.

Because output schemas use `$schema`, `$id`, `title`, and `description` metadata plus only `type`, `required`, `properties`, `additionalProperties`, `items`, `enum`, `const`, `minimum`, `anyOf`, `deprecated`, `$ref`, and `$defs` (while `dsaf-runtime-actions-1.schema.json` also uses `pattern`, `oneOf`, `minItems`, and `maximum`, and `dsaf-recon-1.schema.json` also uses `oneOf`), any standard JSON Schema Draft 2020-12 validator can verify them. Because Ajv v8 enables strict union-type checks by default while union fields use `"type": [...]`, pass `--strict=false` (or `--allow-union-types`) with `ajv-cli`:

```sh
npx @cyberskill/dsaf audit . --json > dsaf.json
npx ajv-cli validate --spec=draft2020 --strict=false \
  -s node_modules/@cyberskill/dsaf/schemas/dsaf-audit-1.schema.json \
  -d dsaf.json
```

When a `--json` invocation fails with exit code `2` or `3` prior to producing results, DSAF emits `dsaf-error/1` instead of the command's primary schema — always check `schema` before parsing. Runs exiting `3` because single files failed emit their normal schema document with failed entries in `files.failed` ([Exit Codes & Coverage](exit-codes.md)).

## Schema catalog

| Schema identifier | Schema file | Producing command or input role |
|---|---|---|
| `dsaf-error/1` | `schemas/dsaf-error-1.schema.json` | Any `--json` command exiting `2` or `3` prior to results |
| `dsaf-hook/1` | `schemas/dsaf-hook-1.schema.json` | `dsaf hook check <target>/styles.css --tier all --json` |
| `dsaf-audit/1` | `schemas/dsaf-audit-1.schema.json` | `dsaf audit <target> --json`, `dsaf check <target> --json` |
| `dsaf-ci-verdict/1` | `schemas/dsaf-ci-verdict-1.schema.json` | `ciVerdict` object inside `dsaf audit` / `dsaf check` JSON |
| `dsaf-metrics/1` | `schemas/dsaf-metrics-1.schema.json` | `dsaf audit <target> --metrics <file>` |
| `dsaf-wcag-summary/1` | `schemas/dsaf-wcag-summary-1.schema.json` | `dsaf audit <target> --wcag-summary <file>` |
| `dsaf-tokens/2` | `schemas/dsaf-tokens-2.schema.json` | `dsaf tokens <target> --json` |
| `dsaf-design-md/1` | `schemas/dsaf-design-md-1.schema.json` | `dsaf design-md <target> --json` |
| `dsaf-design-md-diff/1` | `schemas/dsaf-design-md-diff-1.schema.json` | `dsaf design-md diff <target>/DESIGN.md <file.md> --json` |
| `dsaf-craft-slop/1` | `schemas/dsaf-craft-slop-1.schema.json` | `dsaf craft-slop <file.json> --json` |
| `dsaf-adoption/1` | `schemas/dsaf-adoption-1.schema.json` | `dsaf adoption <target> --json` |
| `dsaf-recon/1` | `schemas/dsaf-recon-1.schema.json` | `dsaf recon <repo-dir-or-url> --json` |
| `dsaf-scores/2` | `schemas/dsaf-scores-2.schema.json` | `dsaf scorecard --input <file> --json` |
| `dsaf-command-manifest/1` | `schemas/dsaf-command-manifest-1.schema.json` | `dsaf manifest --json` |
| `dsaf-ds-manifest/1` | `schemas/dsaf-ds-manifest-1.schema.json` | `dsaf ds-manifest <target> --json` |
| `dsaf-rules-for/1` | `schemas/dsaf-rules-for-1.schema.json` | `dsaf rules --for <target>/styles.css --json` |
| `dsaf-doctor/1` | `schemas/dsaf-doctor-1.schema.json` | `dsaf doctor <target> --offline --json` |
| `dsaf-diff-classifier/1` | `schemas/dsaf-diff-classifier-1.schema.json` | `dsaf classify-diff --diff <file.diff> --target <target> --json` |
| `dsaf-personas/1` | `schemas/dsaf-personas-1.schema.json` | `dsaf personas <target> --json` |
| `dsaf-finding-baseline/2` | `schemas/dsaf-finding-baseline-2.schema.json` | `dsaf baseline write <target> --out <file>` |
| `dsaf-baseline-diff/1` | `schemas/dsaf-baseline-diff-1.schema.json` | `dsaf baseline --finding-baseline <file.json> --findings <file.json> --repo-root <target> --json` |
| `dsaf-baseline-prune/1` | `schemas/dsaf-baseline-prune-1.schema.json` | `dsaf baseline prune <target> --finding-baseline <file.json> --out <file.json> --json` |
| `dsaf-figma-diff/1` | `schemas/dsaf-figma-diff-1.schema.json` | `dsaf figma-diff --tokens <target> --figma <file.json> --design-md <target>/DESIGN.md --json` |
| `dsaf-install-skill/1` | `schemas/dsaf-install-skill-1.schema.json` | `dsaf install-skill --agent claude --scope project --cwd <target> --dry-run --json` |
| `dsaf-setup/1` | `schemas/dsaf-setup-1.schema.json` | `dsaf setup <target> --agent claude --scope project --dry-run --json` |
| `dsaf-guardrails/1` | `schemas/dsaf-guardrails-1.schema.json` | `dsaf guardrails <target> --out <dir> --json` |
| `dsaf-waivers-list/1` | `schemas/dsaf-waivers-list-1.schema.json` | `dsaf waivers list <target> --json` |
| `dsaf-update/1` | `schemas/dsaf-update-1.schema.json` | `dsaf update <target> --check --offline --json` |
| `dsaf-mcp-install/1` | `schemas/dsaf-mcp-install-1.schema.json` | `dsaf mcp install --agent claude --scope project --cwd <target> --dry-run --json` |
| `dsaf-integrity/1` | `schemas/dsaf-integrity-1.schema.json` | `dsaf integrity --json` |
| `dsaf-runtime/2` | `schemas/dsaf-runtime-2.schema.json` | `dsaf runtime <target>/index.html --no-timestamp --json` (requires Playwright) |
| `dsaf-inspect/1` | `schemas/dsaf-inspect-1.schema.json` | `dsaf inspect <target>/index.html --selector h1 --json` (requires Playwright) |
| `dsaf-runtime-actions/1` | `schemas/dsaf-runtime-actions-1.schema.json` | User-authored input for `dsaf runtime --actions <file>` ([Action States](configuration.md#action-states-for-dsaf-runtime)); closed schema rejecting unknown step keys |

`dsaf integrity --json` executes all script self-tests, so its report is validated where they run anyway: `npm test` (`scripts/verify-repo.mjs`) takes its integrity result from that report and checks it against the schema. `tests/schemas/run.mjs` runs the same case only under `DSAF_SCHEMA_SLOW=1`. From an npm install it skips the scripts whose self-test suite is not part of the published package and lists them in `selfTestsSkipped`. Browser schemas (`dsaf-runtime/2`, `dsaf-inspect/1`) validate when Playwright is resolvable via `NODE_PATH`.

## Formats outside this directory

- **SARIF 2.1.0, JUnit XML, and GitLab Code Quality** follow their respective external specifications.
- **`.dsaf/waivers.json` (`dsaf-waivers/1`) and `dsaf.config.json`** are user-authored policy inputs documented in [Configuration & Policy](configuration.md).
- **`--findings-ndjson <file>`** emits newline-delimited finding objects without a wrapper `schema` property.
- **`dsaf-baseline/1`** is a legacy baseline format accepted for backward compatibility; new baselines always write `dsaf-finding-baseline/2`.
- **Model Context Protocol tool results** return these JSON documents in `content[0].text` (`dsaf_audit`, `dsaf_tokens`, and `dsaf_hook_check` normalize `target` the same way as the command-line tool); `dsaf-design-md-export/1` appears inside Model Context Protocol responses only (`dsaf-pw/1` is a legacy runtime snapshot format accepted as input by `dsaf figma-diff`).
- **Internal caches** (`dsaf-update-cache/1`, `dsaf-receipts-refresh/1`) are internal implementation details rather than public contracts.
- **`dsaf config`** currently emits raw resolved JSON without a versioned schema identifier.
- **`dsaf fix --json`** and **`dsaf version --json`** currently emit unversioned command result objects without a versioned `schema` field.
