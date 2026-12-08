# Programmatic API

`@cyberskill/dsaf` can be imported from Node (ESM, Node >= 20). The package has no dependencies, and importing it runs
nothing: no CLI code, no output, no process handlers.

```js
import { check, formatSarif, RULE_CATALOG } from "@cyberskill/dsaf";

const result = check("src");                      // synchronous; same engine and defaults as `dsaf check src`
for (const f of result.ciFindings) {
  console.log(`${f.file}:${f.line ?? 0}  ${f.tier}  ${f.ruleId}  ${RULE_CATALOG[f.ruleId]?.shortDescription}`);
}
const sarif = formatSarif(result.ciFindings, { repoRoot: result.target });
process.exitCode = result.ciVerdict.exitCode;     // 0 pass, 1 gate failed, 3 analysis could not finish
```

## Surface

| Export | What it is |
|---|---|
| `audit(target = ".", options?)` | Runs the audit on a directory and returns the `dsaf-audit/1` result (`passed`, `profile`, `ciVerdict`, `ciGate`, `files`, `unknownValues`, `ciFindings`, ...). Same engine as `dsaf audit`. |
| `check(target = ".", options?)` | The same function as `audit`. On the command line `dsaf check` is `dsaf audit --compact`, which only changes how the result is printed. |
| `formatSarif(findings, { repoRoot?, maxResults?, toolVersion? })` | SARIF 2.1.0 log object for a list of findings. |
| `loadConfig(startDir, { configPath? })` | The effective `dsaf.config.json` for a directory, or `null`. Throws on an invalid config. |
| `RULE_CATALOG` | Every rule by id: `tier`, `defaultLevel`, `shortDescription`, `help`, `helpUri`, plus the metadata fields. |
| `RULE_METADATA` | Per rule: `basis`, `standards`, `rationale`, `fixable`, `maturity`, `since`. |

Types ship with the package (`skill/scripts/index.d.ts`): `AuditOptions`, `AuditResult`, `Finding`, `Verdict`,
`Coverage`, `Config`, `RuleCatalogEntry`, `RuleMetadata`.

### Defaults of `audit` / `check`

They match the CLI ([configuration](configuration.md), [exit codes](exit-codes.md)):

- `dsaf.config.json` and `.dsaf/waivers.json` are discovered from the target. Pass `config: null` or `waivers: null`
  to run without them, or `configPath` to name a config file.
- Gate profile: `options.profile`, else the config's profile, else the `DSAF_PROFILE` environment variable, else `wcag22-aa`.
- `failOn` is `"floor"`.
- Nothing is written to disk unless you pass an output option (`outDir`, `sarifPath`, `junitPath`,
  `gitlabCodeQualityPath`, `metricsPath`, `wcagSummaryPath`, `htmlPath`).
- Errors (target missing or not a directory, invalid config, bad option) are thrown as `Error`; the functions never
  call `process.exit`.
- `result.target` is an absolute path. Finding paths are relative to it.
- `result.files` is the coverage (`discovered`, `analysed`, and `excluded` / `skipped` / `failed` lists with exact
  `*Count` fields). `result.unknownValues` is `{ count, byRule }`: attribute values that only exist at runtime
  (`aria-label={props.label}`) and were therefore not judged.

Typed options (`AuditOptions`): `profile`, `ruleSet`, `failOn`, `failOnUnanalysed`, `configPath`, `config`, `waivers`,
`scope`, `dsCss`, `includeDemos`, `reportUnusedIgnores`, `rtl`, `sarifMaxResults`, `designMdPath`, `figmaPath`, `url`,
`routes`, and the output paths above.

The other `dsaf audit` flags are accepted in camelCase but are not typed, so they are outside the stability promise
below: for example `jobs` (worker threads), `cacheDir` (per-file result cache, as `--cache-dir`),
`failOnUnusedIgnores` (implies `reportUnusedIgnores`), `findingBaselinePath`, `scopeNew`, `failOnNew`, `findingsNdjsonPath`. Runtime checks (`url`)
start a browser and need Playwright installed by the caller.

## Stability

From 0.19, semantic versioning applies to this surface: the six exports above, the option and result fields that
`index.d.ts` names with a concrete type, and the `dsaf-audit/1` / `dsaf-ci-verdict/1` schema ids. A breaking change to
any of them follows semver and is listed in the release notes.

Not covered:

- Fields typed `unknown` or reached through an index signature in `index.d.ts`.
- Which findings a release reports. New rules and scanner fixes arrive in minor versions; pin `ruleSet` in
  `dsaf.config.json` to keep the gate steady across upgrades.
- Everything else in the package. Deep imports such as `@cyberskill/dsaf/skill/scripts/ci-report.mjs` still resolve,
  for existing integrations, but they are internal and can change in any release.
