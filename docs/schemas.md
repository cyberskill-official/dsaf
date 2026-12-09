# JSON Schemas for DSAF output

The JSON documents listed below carry a `schema` field of the form `dsaf-<name>/<N>`. Each one has a JSON Schema
(draft 2020-12) in the `schemas/` directory of the npm package and of the repository: 33 files in DSAF `2026.12.4`, 32 for
outputs and one for an input file you write (`dsaf-runtime-actions/1`). The `$id` of a schema is
`https://cyberskill-official.github.io/dsaf/schemas/<file>` (which redirects to the site); `docs/public/schemas/` in the repository is a byte copy of `schemas/` that the
documentation site serves at `https://dsaf.cyberskill.world/schemas/<file>`. Documents without a schema file are under "Not covered".

## Compatibility rule

- Within a version number, fields are only added. A consumer must ignore fields it does not know; the schemas leave objects open for that reason.
- Removing a field, renaming it, changing its type or removing a value it used to take bumps the number (`dsaf-tokens/2` becomes `dsaf-tokens/3`) and gets its own schema file. The old file stays.
- Enumerated values (`tier`, `severity`, `status`, `coverageStatus`, `failOn`, `profile`, error `code`) are closed: a new value is a schema change and is listed in the release notes.
- Timestamps (`generated`) follow `SOURCE_DATE_EPOCH` when it is set. File paths are relative to the git root when the target is inside a repository. Outside a repository, `check`, `audit`, `hook check`, `tokens` and `waivers list` print `.`; the other commands print the absolute path of the target.

## What the schemas check

They were derived from real output of the commands below and are checked against real output on every `npm test`
(`npm run test:schemas`, cases in `tests/schemas/cases.mjs`). They constrain the top three levels of each document: required
fields, types and enumerated values. Deeper structures, and objects keyed by your own names (token names, rule ids, phases),
are left open. A field that the test inputs only ever produced as `null` is unconstrained.

The output schemas use only `type`, `required`, `properties`, `additionalProperties`, `items`, `enum`, `const`, `minimum`
(the input schema `dsaf-runtime-actions-1` also uses `pattern`, `oneOf`, `$ref` and `$defs`), so any draft 2020-12 validator
reads them. Example with `ajv-cli`:

```sh
dsaf audit . --json > dsaf.json
npx ajv-cli validate --spec=draft2020 -s node_modules/@cyberskill/dsaf/schemas/dsaf-audit-1.schema.json -d dsaf.json
```

A run under `--json` that ends with exit code 2 or 3 before it has a result prints `dsaf-error/1` instead of the command's own
document, so check the `schema` field first. A run that exits 3 because single files failed prints its own document, with
those files under `files.failed` (see [exit codes](exit-codes.md)).

## Outputs

The "Produced by" column shows the command that the schema test runs; `<target>` is a project directory. Other flags do not change the `schema` value.

| Output | Schema file | Produced by |
|---|---|---|
| `dsaf-error/1` | `schemas/dsaf-error-1.schema.json` | any command run with `--json` that ends with exit code 2 or 3 before it has a result |
| `dsaf-hook/1` | `schemas/dsaf-hook-1.schema.json` | `dsaf hook check <target>/styles.css --tier all --json` (a file or a directory) |
| `dsaf-audit/1` | `schemas/dsaf-audit-1.schema.json` | `dsaf audit <target> --json`, `dsaf check <target> --json` |
| `dsaf-ci-verdict/1` | `schemas/dsaf-ci-verdict-1.schema.json` | `ciVerdict` inside the `dsaf audit` / `dsaf check` JSON |
| `dsaf-metrics/1` | `schemas/dsaf-metrics-1.schema.json` | `dsaf audit <target> --metrics <file>` |
| `dsaf-wcag-summary/1` | `schemas/dsaf-wcag-summary-1.schema.json` | `dsaf audit <target> --wcag-summary <file>` |
| `dsaf-tokens/2` | `schemas/dsaf-tokens-2.schema.json` | `dsaf tokens <target> --json` |
| `dsaf-design-md/1` | `schemas/dsaf-design-md-1.schema.json` | `dsaf design-md <target> --json` |
| `dsaf-design-md-diff/1` | `schemas/dsaf-design-md-diff-1.schema.json` | `dsaf design-md diff <target>/DESIGN.md <file.md> --json` |
| `dsaf-craft-slop/1` | `schemas/dsaf-craft-slop-1.schema.json` | `dsaf craft-slop <file.json> --json` |
| `dsaf-adoption/1` | `schemas/dsaf-adoption-1.schema.json` | `dsaf adoption <target> --json` |
| `dsaf-recon/1` | `schemas/dsaf-recon-1.schema.json` | `dsaf recon <repo-dir-or-url>` (`--json` accepted) |
| `dsaf-scores/2` | `schemas/dsaf-scores-2.schema.json` | `dsaf scorecard --input <file> --json` |
| `dsaf-command-manifest/1` | `schemas/dsaf-command-manifest-1.schema.json` | `dsaf manifest --json` |
| `dsaf-ds-manifest/1` | `schemas/dsaf-ds-manifest-1.schema.json` | `dsaf ds-manifest <target> --json` |
| `dsaf-rules-for/1` | `schemas/dsaf-rules-for-1.schema.json` | `dsaf rules --for <target>/styles.css --json` |
| `dsaf-doctor/1` | `schemas/dsaf-doctor-1.schema.json` | `dsaf doctor <target> --offline --json` |
| `dsaf-diff-classifier/1` | `schemas/dsaf-diff-classifier-1.schema.json` | `dsaf classify-diff --diff <file.diff> --target <target> --json` |
| `dsaf-personas/1` | `schemas/dsaf-personas-1.schema.json` | `dsaf personas <target> --json` |
| `dsaf-finding-baseline/2` | `schemas/dsaf-finding-baseline-2.schema.json` | `dsaf baseline write <target> --out <file>` (the file) |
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
| `dsaf-runtime/2` | `schemas/dsaf-runtime-2.schema.json` | `dsaf runtime <target>/index.html --no-timestamp --json` (needs Playwright) |
| `dsaf-inspect/1` | `schemas/dsaf-inspect-1.schema.json` | `dsaf inspect <target>/index.html --selector h1 --json` (needs Playwright) |
| `dsaf-runtime-actions/1` | `schemas/dsaf-runtime-actions-1.schema.json` | an input you write: the file given to `dsaf runtime --actions <file>` (see [configuration.md](configuration.md#action-states-for-dsaf-runtime)); this schema is closed, unknown step keys are rejected |

`dsaf integrity --json` re-runs every script self-test (about two minutes), so its case runs only with `DSAF_SCHEMA_SLOW=1`.
The two browser outputs are validated when Playwright is resolvable (`NODE_PATH`), otherwise those cases are skipped.

## Not covered

- SARIF, JUnit and GitLab Code Quality reports follow their own public formats.
- `.dsaf/waivers.json` (`dsaf-waivers/1`) and `dsaf.config.json` are files you write; see [configuration.md](configuration.md).
- `--findings-ndjson <file>` writes one finding object per line, without a `schema` field.
- `dsaf-baseline/1` is an older baseline format. DSAF reads it but does not write it.
- MCP tool results wrap the same documents; `dsaf-design-md-export/1` and `dsaf-pw/1` appear only there.
- Internal cache files (`dsaf-update-cache/1`, `dsaf-receipts-refresh/1`) are not a public contract.
- `dsaf config` has no versioned JSON document yet.
