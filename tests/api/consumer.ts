// Type-level consumer of the public API (docs/api.md). Checked with `tsc --noEmit` by tests/api/run.mjs when
// TypeScript is installed; it is never executed.
import { audit, check, formatSarif, loadConfig, RULE_CATALOG, RULE_METADATA } from "@cyberskill/dsaf";
import type { AuditOptions, AuditResult, Config, Coverage, Finding, RuleCatalogEntry, RuleMetadata, Verdict } from "@cyberskill/dsaf";

const options: AuditOptions = {
  profile: "wcag22-aa",
  failOn: "floor",
  config: null,
  waivers: null,
  findingsNdjsonPath: "out.ndjson",
  cacheDir: ".dsaf/cache",
  gateVendored: false,
};
const ruleLevelCheck: Config["rules"][string] = "warn";
const result: AuditResult = check("src", options);
const same: AuditResult = audit("src");
const findings: Finding[] = result.ciFindings;
const verdict: Verdict = result.ciVerdict;
const coverage: Coverage = result.files;
const first: string | undefined = findings[0]?.ruleId;
const line: number | undefined = findings[0]?.line;
const code: 0 | 1 | 3 = verdict.exitCode;
const analysed: number = coverage.analysed;
const vendoredMarker: string | undefined = coverage.vendored?.[0]?.marker;
const demotedBy: string | undefined = findings[0]?.demotedBy;

const sarif = formatSarif(findings, { repoRoot: result.target, maxResults: 100 });
const sarifVersion: "2.1.0" = sarif.version;

const config: Config | null = loadConfig("src", { configPath: null });
const profile: string | undefined = config?.profile;

const entry: RuleCatalogEntry | undefined = RULE_CATALOG["dsaf/no-100vw"];
const meta: RuleMetadata | undefined = RULE_METADATA["dsaf/no-100vw"];
const tier: "floor" | "reflex" | "finish" | undefined = entry?.tier;
const since: string | undefined = meta?.since;

// @ts-expect-error the profile is a closed set
const bad: AuditOptions = { profile: "lenient" };
// @ts-expect-error check() takes a path
check(42);

export { same, first, line, code, analysed, vendoredMarker, demotedBy, sarifVersion, profile, tier, since, bad, ruleLevelCheck };
