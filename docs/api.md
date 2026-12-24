# Node.js Programmatic API

`@cyberskill/dsaf` exposes a zero-dependency ECMAScript Module (ESM) API for Node.js 20 or later. Importing the package runs no CLI initialization, produces no console output, and registers no process handlers.

```js
import { check, formatSarif, RULE_CATALOG } from "@cyberskill/dsaf";

const result = check("src"); // Synchronous; uses the same engine and defaults as `dsaf check src`
for (const finding of result.ciFindings) {
  console.log(
    `${finding.file}:${finding.line ?? 0}  ${finding.tier}  ${finding.ruleId}  ${RULE_CATALOG[finding.ruleId]?.shortDescription}`
  );
}
const sarif = formatSarif(result.ciFindings, { repoRoot: result.target });
process.exitCode = result.ciVerdict.exitCode; // 0 pass, 1 gate failed, 3 incomplete analysis
```

## Public exports

| Export | Description |
|---|---|
| `audit(target = ".", options?)` | Audits a directory and returns the `dsaf-audit/1` result (`passed`, `profile`, `ciVerdict`, `ciGate`, `files`, `unknownValues`, `ciFindings`, and related fields). Runs the same engine as `dsaf audit`. |
| `check(target = ".", options?)` | Alias of `audit`. In the command-line tool, `dsaf check` maps to `dsaf audit --compact`, differing only in terminal formatting. |
| `formatSarif(findings, { repoRoot?, maxResults?, toolVersion? })` | Generates a Static Analysis Results Interchange Format (SARIF 2.1.0) log object for a list of findings. |
| `loadConfig(startDir, { configPath?, containInRepo? })` | Resolves the effective `dsaf.config.json` policy for a directory, or returns `null` when absent. Throws an `Error` if configuration, containment (`containInRepo`), or lock validation fails. |
| `RULE_CATALOG` | Lookup object keyed by rule identifier: `tier`, `defaultLevel`, `shortDescription`, `help`, `helpUri`, and rule metadata. |
| `RULE_METADATA` | Metadata lookup keyed by rule identifier: `basis`, `standards`, `rationale`, `fixable`, `maturity`, `since`, and `stableSince` on a rule that shipped as experimental and became stable later. |

TypeScript declarations ship inside the package (`skill/scripts/index.d.ts`), exporting `Tier`, `Severity` (`"error" | "warning" | "note" | "info"`), `GateProfile`, `FailOn`, `Finding`, `SkippedFile`, `VendoredFile`, `Verdict`, `Coverage`, `Standard`, `Config`, `InlineConfig`, `CustomRule`, `Waivers`, `AuditOptions`, `AuditResult`, `SarifOptions`, `RuleCatalogEntry`, and `RuleMetadata`.

## Defaults and options of `audit` and `check`

Behavior matches the command-line tool ([Configuration & Policy](configuration.md), [Exit Codes & Coverage](exit-codes.md)):

- `dsaf.config.json` and `.dsaf/waivers.json` are discovered upward from `target`. Pass `config: null` or `waivers: null` to bypass discovery, or `configPath` to supply an explicit configuration file (`config` and `configPath` are alternatives: passing both throws an `Error`; passing a non-null `waivers` object without a non-empty `dir` string and an `entries` array, or negative/non-integer `maxFileSize`/`maxFileBytes`, throws an `Error`).
- **Gate profile precedence:** `options.profile`, then `dsaf.config.json`, then `DSAF_PROFILE` (read at module import time when `DEFAULT_GATE_PROFILE` initializes), then `"wcag22-aa"`. A `DSAF_PROFILE`, `DSAF_MAX_FILE_BYTES` or `DSAF_FILE_TIMEOUT_MS` that is set but not valid makes `audit()` and `check()` throw, as the command-line tool exits `2`.
- **Gate tier:** `failOn` defaults to `"floor"`.
- **Side effects:** Zero files are written to disk unless an explicit output path option is passed (`outDir`, `sarifPath`, `junitPath`, `gitlabCodeQualityPath`, `metricsPath`, `wcagSummaryPath`, `htmlPath`, `findingsNdjsonPath`, or `cacheDir`, which writes cache entries and initializes `~/.dsaf/cache-key` when `DSAF_CACHE_KEY` is unset).
- **Error handling:** Missing targets, invalid configurations, and invalid options throw standard `Error` instances rather than calling `process.exit`.
- **Coverage & unknown values:** `result.target` holds the resolved absolute path (finding paths are relative to it). `result.files` contains `discovered`, `analysed`, `excluded`, `skipped`, and `failed` lists with exact `*Count` totals. `result.unknownValues` (`{ count, byRule }`) counts dynamic runtime attribute expressions (`aria-label={props.label}`) that static analysis intentionally skips.

### Typed `AuditOptions`

`profile`, `ruleSet`, `failOn`, `failOnUnanalysed`, `gateVendored` (findings in vendored or generated files gate like authored code; default: reported at Finish and listed in `files.vendored`; a marker comment alone moves Reflex findings only, see `config.trustVendoredMarkers`), `configPath`, `config`, `waivers`, `scope`, `scopeNew`, `dsCss`, `includeDemos`, `reportUnusedIgnores`, `rtl`, `previewHref`, `sarifMaxResults`, `maxFindingsInSummary`, `designMdPath`, `figmaPath`, `codeConnectDir`, `prefix`, `url`, `routes`, `cdp`, `cdpTarget`, `storybook`, `browser`, `brandPath`, `mask`, `maxAccentArea`, `targetTimeout`, `lighthouse`, `zeroJs`, `focusAaa`, `reflow400`, `annotateFailures`, `inlineScreenshots`, `extendedViewports`, `noHideOverlays`, `axePath`, `executablePath`, `themeToggle`, `baselinePath`, `currentPath`, `jobs`, `maxFileSize`, `maxFileBytes`, `isProtectedBranch`, `allowSoftSkip`, `failOnNew`, `failOnSoftSkip`, `failOnUnusedIgnores` (implies `reportUnusedIgnores`), `findingBaselinePath`, `changed`, `changedLines`, `ratchetTolerance`, `crossOsRatchet`, `findingsNdjsonPath`, `cacheDir`, and the output paths listed above (`outDir`, `sarifPath`, `junitPath`, `gitlabCodeQualityPath`, `metricsPath`, `wcagSummaryPath`, `htmlPath`).

Other `dsaf audit` flags are accepted in camelCase through the index signature and are outside the stability promise below (for example `compact` or `format`). Runtime checks (`url`, `storybook`, `cdp`) launch or connect to a browser and require Playwright to be installed by the caller.

## Stability guarantee

The six exports above, concrete typed fields in `index.d.ts`, and the `dsaf-audit/1` and `dsaf-ci-verdict/1` schema identifiers form the supported public API surface. Any breaking change is documented explicitly under "Behaviour change" in [Release Notes](https://github.com/cyberskill-official/dsaf/blob/main/RELEASE_NOTES.md).

Outside the stability promise:

- Properties typed `unknown` or accessed through index signatures in `index.d.ts`.
- Specific findings emitted across minor updates: new rules and scanner accuracy improvements ship in minor releases (pin `ruleSet` in `dsaf.config.json` to hold gates steady across upgrades).
- Internal package modules: deep subpath imports (such as `@cyberskill/dsaf/skill/scripts/ci-report.mjs`) remain resolvable for existing scripts, though their internal exports may change across releases.
