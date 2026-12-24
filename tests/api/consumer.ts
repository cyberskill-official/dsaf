// Type-level consumer of the public API (docs/api.md). Checked with `tsc --noEmit` by tests/api/run.mjs when
// TypeScript is installed; it is never executed.
import { audit, check, formatSarif, loadConfig, RULE_CATALOG, RULE_METADATA } from "@cyberskill/dsaf";
import type {
  AuditOptions,
  AuditResult,
  Config,
  Coverage,
  CustomRule,
  FailOn,
  Finding,
  GateProfile,
  InlineConfig,
  RuleCatalogEntry,
  RuleMetadata,
  SarifOptions,
  SkippedFile,
  Standard,
  Tier,
  VendoredFile,
  Verdict,
  Waivers,
} from "@cyberskill/dsaf";

const customRule: CustomRule = {
  id: "custom/no-red",
  message: "Avoid raw red",
  level: "warn",
  declaration: { property: "color", value: "red" },
};
const inlineCfg: InlineConfig = {
  lowerStoryFloor: true,
  trustVendoredMarkers: false,
  customRules: [customRule],
};
const waiversOpt: Waivers = { dir: ".", entries: [] };
const profileOpt: GateProfile = "wcag22-aa";
const failOnOpt: FailOn = "floor";
const options: AuditOptions = {
  profile: profileOpt,
  failOn: failOnOpt,
  ruleSet: "2026.12",
  changedLines: "origin/main",
  config: inlineCfg,
  waivers: waiversOpt,
  findingsNdjsonPath: "out.ndjson",
  cacheDir: ".dsaf/cache",
  gateVendored: false,
};
const ruleLevelCheck: Config["rules"][string] = "warn";
const result: AuditResult = check("src", options);
const same: AuditResult = audit("src");
const nullAuditOpts: AuditResult = audit("src", null);
const nullCheckOpts: AuditResult = check("src", null);
const nullableFieldsOpts: AuditOptions = {
  profile: null,
  failOn: null,
  failOnUnanalysed: null,
  gateVendored: null,
  configPath: null,
  config: null,
  waivers: null,
  ruleSet: null,
  scope: null,
  dsCss: null,
  outDir: null,
  sarifPath: null,
  junitPath: null,
  gitlabCodeQualityPath: null,
  metricsPath: null,
  wcagSummaryPath: null,
  htmlPath: null,
  previewHref: null,
  findingsNdjsonPath: null,
  cacheDir: null,
  sarifMaxResults: null,
  maxFindingsInSummary: null,
  designMdPath: null,
  figmaPath: null,
  codeConnectDir: null,
  prefix: null,
  url: null,
  routes: null,
  cdp: null,
  cdpTarget: null,
  storybook: null,
  browser: null,
  brandPath: null,
  mask: null,
  maxAccentArea: null,
  targetTimeout: null,
  axePath: null,
  executablePath: null,
  themeToggle: null,
  baselinePath: null,
  currentPath: null,
  jobs: null,
  maxFileSize: null,
  maxFileBytes: null,
  findingBaselinePath: null,
  changed: null,
  changedLines: null,
  ratchetTolerance: null,
};
const withNullableFields: AuditResult = audit("src", nullableFieldsOpts);
const withTypedExtras: AuditResult = check("src", {
  scopeNew: true,
  previewHref: "preview.html",
  maxFindingsInSummary: 500,
  isProtectedBranch: false,
});
const findings: Finding[] = result.ciFindings;
const readonlyFindings: readonly Finding[] = findings;
const verdict: Verdict = result.ciVerdict;
const coverage: Coverage = result.files;
const first: string | undefined = findings[0]?.ruleId;
const line: number | undefined = findings[0]?.line;
const fileKind: "story" | "example" | undefined = findings[0]?.fileKind;
const fileKindFrom: "floor" | "reflex" | undefined = findings[0]?.fileKindFrom;
const waiverSource: "eslint-disable" | undefined = findings[0]?.waiverSource;
const code: 0 | 1 | 3 = verdict.exitCode;
const isProtectedBranch: boolean = verdict.isProtectedBranch;
const waiversExpired: number = result.ciGate.waiversExpired;
const analysed: number = coverage.analysed;
const generatedUnanalysedCount: number | undefined = coverage.generatedUnanalysedCount;
const skippedFile: SkippedFile | undefined = coverage.skipped[0];
const vendoredFile: VendoredFile | undefined = coverage.vendored?.[0];
const vendoredMarker: string | undefined = vendoredFile?.marker;
const demotedBy: string | undefined = findings[0]?.demotedBy;
const changedSummary = result.changedLines?.preExistingByTier?.floor;

const sarifOpts: SarifOptions = { repoRoot: result.target, maxResults: 100 };
const sarif = formatSarif(findings, sarifOpts);
const sarifFromReadonly = formatSarif(readonlyFindings, { repoRoot: null, maxResults: null });
const sarifFromNull = formatSarif(null, null);
const sarifFromUndefined = formatSarif(undefined);
const sarifVersion: "2.1.0" = sarif.version;

const config: Config | null = loadConfig("src", { configPath: null, containInRepo: true });
const configNullOpts: Config | null = loadConfig("src", null);
const profile: string | undefined = config?.profile;

const entry: RuleCatalogEntry | undefined = RULE_CATALOG["dsaf/no-100vw"];
const meta: RuleMetadata | undefined = RULE_METADATA["dsaf/no-100vw"];
const tier: Tier | undefined = entry?.tier;
const since: string | undefined = meta?.since;
const firstStandard: Standard | undefined = meta?.standards[0];

// @ts-expect-error the profile is a closed set
const bad: AuditOptions = { profile: "lenient" };
// @ts-expect-error failOn is a closed set
const badFailOn: AuditOptions = { failOn: "bogus" };
// @ts-expect-error failOnUnanalysed rejects non-boolean strings
const badUnanalysed: AuditOptions = { failOnUnanalysed: "no" };
// @ts-expect-error config rules accept only off, warn, or error
const badRuleLevel: Config["rules"][string] = "note";
// @ts-expect-error check() takes a path
check(42);
// @ts-expect-error audit() target must be a string when provided
audit(null);
// @ts-expect-error formatSarif() rejects non-Finding array items
formatSarif(["not-a-finding"]);

export {
  same,
  nullAuditOpts,
  nullCheckOpts,
  withNullableFields,
  withTypedExtras,
  first,
  line,
  fileKind,
  fileKindFrom,
  waiverSource,
  code,
  isProtectedBranch,
  waiversExpired,
  analysed,
  generatedUnanalysedCount,
  skippedFile,
  vendoredMarker,
  demotedBy,
  changedSummary,
  sarifFromReadonly,
  sarifFromNull,
  sarifFromUndefined,
  sarifVersion,
  configNullOpts,
  profile,
  tier,
  since,
  firstStandard,
  bad,
  badFailOn,
  badUnanalysed,
  badRuleLevel,
  ruleLevelCheck,
};
