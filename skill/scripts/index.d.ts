/**
 * Types for the DSAF public API (skill/scripts/index.mjs, docs/api.md). Hand-written; semver applies from 2026.12.1.
 * Fields typed `unknown` exist at runtime but are not part of the promise yet.
 */

export type Tier = "floor" | "reflex" | "finish";
export type Severity = "error" | "warning" | "note" | "info";
export type GateProfile = "wcag22-aa" | "wcag21-aa" | "design-system" | "strict";
export type FailOn = Tier | "none";

export interface Finding {
  /** Path relative to the audit target, posix separators. */
  file: string;
  /** 1-based; absent for findings that have no source position (e.g. runtime). */
  line?: number;
  /** 1-based, UTF-16 code units: the offending token, or the line's first non-blank character. Static hook findings only; never part of a finding's identity. */
  column?: number;
  /** For how many things with the defect the finding stands (selectors of a list, missing keys), when they are counted. A finding baseline keeps it: more than accepted is new. */
  defectCount?: number;
  ruleId: string;
  tier: Tier;
  severity: Severity;
  message: string;
  personaIds?: string[];
  selector?: string;
  states?: string[];
  engine?: string;
  /** Present only with `changedLines`: "pre-existing" findings are reported but do not gate. */
  scope?: "changed" | "pre-existing" | "project";
  /** "custom" on findings of a project rule declared in dsaf.config.json `customRules` (experimental); absent on built-in rules. */
  source?: "custom";
  /** Why the finding is below its rule's tier: `profile:<name>`, `profile:config <hash>`, `rule-set:<version>`, `vendored:<marker>` or `file-kind:story` / `file-kind:example`. */
  demotedBy?: string;
  /** Present when the finding is in a story or example file; such findings are reported one level lower. */
  fileKind?: "story" | "example";
  /** The tier before the story or example lowering (absent when the finding kept its tier). */
  fileKindFrom?: "floor" | "reflex";
  /** On waived findings and on `dsaf/floor-waiver-rejected` / `dsaf/waiver-reason-weak`: "eslint-disable" when an eslint-disable comment naming the equivalent ESLint rule waived or attempted to waive it. */
  waiverSource?: "eslint-disable";
  scaleClass?: string;
  nearestToken?: string;
  scaleCandidates?: string[];
  scaleDistance?: number;
  scaleDistancePx?: number;
  storyCoveragePct?: number;
  exportedComponentsCount?: number;
  coveredComponentsCount?: number;
  missingStories?: string[];
  tokenFix?: {
    match: "exact" | "near";
    literal?: string;
    token?: string;
    deltaE?: number;
    safe: boolean;
    replacement?: string;
    reason?: string;
  };
  [key: string]: unknown;
}

export interface SkippedFile {
  path: string;
  reason: string;
}

/** Which files were looked at. Lists are capped at 200 entries; the *Count fields are exact. */
export interface Coverage {
  discovered: number;
  analysed: number;
  excludedCount: number;
  excluded: string[];
  /** How many of `excluded` the config's `ignores` took out. Present only when there are some. */
  ignoredCount?: number;
  skippedCount: number;
  skipped: SkippedFile[];
  /** Supported files skipped as `too-large` or `binary-content`; they fail the gate unless `failOnUnanalysed` is false. Present only when there are some. */
  unjudgedCount?: number;
  failedCount: number;
  failed: SkippedFile[];
  /** Present only when files DSAF wrote itself (reports, JSON artifacts, this run's outputs) were left out. */
  generatedCount?: number;
  /** How many of those generated files are not under this run's output directory and count as not analysed. */
  generatedUnanalysedCount?: number;
  generated?: string[];
  /** Present only when analysed files declare themselves vendored or generated; their findings are at Finish unless `gateVendored` (Floor findings of a file that only carries a marker stay at Floor unless `trustVendoredMarkers`). */
  vendoredCount?: number;
  vendoredFindingsCount?: number;
  vendored?: VendoredFile[];
  /** Present only when findings were reported one level lower because they are in story or example files. */
  fileKindLoweredCount?: number;
  /** Present only when Floor findings in story or example files kept their tier (see `lowerStoryFloor`). */
  fileKindFloorKept?: number;
  /** Present only when findings in story or example files kept their tier under a locked config setting. */
  fileKindHeldByLock?: number;
}

export interface VendoredFile {
  path: string;
  /** The marker that matched in a comment of the file's first 10 lines, or "config" for a `vendored` glob. */
  marker: "code-generated" | "@generated" | "do-not-edit" | "auto-generated" | "config";
  /** Line of the marker (marker entries). */
  line?: number;
  /** The glob that matched (config entries). */
  pattern?: string;
  /** Findings of this file moved to Finish. */
  findings: number;
  /** With `changedLines`: the file is new in the diff, or changed and without a marker at the merge base, so it gates like authored code. */
  gated?: boolean;
  /** Floor findings of this file that keep their tier: a marker alone lowers Reflex findings only (see `trustVendoredMarkers`). */
  floorKept?: number;
  /** Findings of this file that keep their tier because a locked config setting covers them. */
  heldByLock?: number;
}

export interface Verdict {
  schema: "dsaf-ci-verdict/1";
  version: string;
  status: "success" | "dry_run" | "hard_fail" | "soft_skip" | "no_files" | "partial" | "incomplete" | (string & {});
  /** 0 pass, 1 gate failed, 3 analysis could not finish. */
  exitCode: 0 | 1 | 3;
  passed: boolean;
  failOn: FailOn;
  floorCount: number;
  reflexCount: number;
  finishCount: number;
  skippedCount: number;
  skippedChecks: unknown[];
  isProtectedBranch: boolean;
  failOnSoftSkip: boolean;
  softSkipOnProtected: boolean;
  /** Gate failures other than findings: "runtime", "regression", "fail-on-new", "unused-ignores", "unanalysed-files". */
  gateFailures: unknown[];
  coverageStatus: "complete" | "partial" | "incomplete" | "no_files";
  /** "strict": any skipped file or zero files fails (`failOnUnanalysed: true`); "off": none does (`false`); "default": supported files skipped for size or content fail. */
  unanalysedPolicy?: "default" | "strict" | "off";
  files: { discovered: number; analysed: number; excluded: number; skipped: number; unjudged?: number; failed: number };
  [key: string]: unknown;
}

export interface Standard {
  spec: string;
  sc?: string;
  level?: string;
  [key: string]: unknown;
}

export interface RuleMetadata {
  basis: "wcag-failure" | "design-system" | "engineering" | "best-practice" | "meta";
  standards: Standard[];
  rationale: string;
  fixable: boolean;
  maturity: "stable" | "experimental" | "deprecated";
  /** DSAF version that introduced the rule. */
  since: string;
  /** Only on a rule that shipped as experimental: the release that made it stable (`--rule-set` compares it). */
  stableSince?: string;
}

export interface RuleCatalogEntry extends RuleMetadata {
  id: string;
  tier: Tier;
  defaultLevel: Severity;
  shortDescription: string;
  help: string;
  helpUri: string;
}

export interface Config {
  /** Absolute path of the config file that was loaded. */
  path: string;
  sources: string[];
  hash: string;
  profile?: GateProfile;
  ruleSet?: string;
  rules: Record<string, "off" | "warn" | "error">;
  ignores: string[];
  failOnUnanalysed?: boolean;
  maxFileSize?: number;
  allowFloorWaivers?: boolean;
  /** Globs (relative to the config file's directory) of vendored or generated paths: their findings are reported at Finish. */
  vendored?: string[];
  /** true: vendored and generated files gate like authored code (the `--gate-vendored` switch). */
  gateVendored?: boolean;
  /** true: a marker a file carries (DO NOT EDIT, @generated) lowers its Floor findings too, not only its Reflex findings. */
  trustVendoredMarkers?: boolean;
  /** true: Floor findings in story and example files are reported at Reflex too (default: only Reflex findings are lowered). */
  lowerStoryFloor?: boolean;
  /** Prefixes (such as `--acme-`) of CSS custom properties that a stylesheet outside the project defines and reads. */
  externalVarPrefixes?: string[];
  /** false: only node_modules and dot-directories are left out by default (docs/exit-codes.md, "Default exclusions"). */
  defaultIgnores?: boolean;
  locked: string[];
  /** Project custom rules (experimental, docs/custom-rules.md); present only when a config in the chain declares some. */
  customRules?: CustomRule[];
}

/** A declarative project rule: data only, never code. Exactly one of `declaration`, `element` or `token`. */
export interface CustomRule {
  /** `<namespace>/<kebab-name>`; the `dsaf/` and `axe/` namespaces are reserved. */
  id: string;
  message: string;
  /** http(s) URL shown as the rule's help link (SARIF helpUri). */
  help?: string;
  level: "error" | "warn" | "note";
  maturity?: "stable" | "experimental";
  /** Globs relative to the config file's directory. */
  files?: string[];
  ignores?: string[];
  declaration?: {
    property: string | string[];
    value?: string | string[];
    valueNot?: string | string[];
    requireToken?: boolean;
    sources?: Array<"stylesheet" | "style-block" | "js-object">;
  };
  element?: {
    name: string | string[];
    attributes?: Array<{ name: string; present?: true; absent?: true; equals?: string; oneOf?: string[] }>;
    requireAnyAttribute?: string | string[];
    fileKinds?: Array<"jsx" | "html" | "vue" | "svelte" | "astro" | "mdx">;
  };
  token?: {
    name: string | string[];
    replacement?: string;
  };
}

export type InlineConfig = Partial<Config>;

export interface Waivers {
  file?: string;
  dir: string;
  entries: unknown[];
}

export interface AuditOptions {
  /** Default: config profile, else `DSAF_PROFILE`, else "wcag22-aa". */
  profile?: GateProfile | null;
  /** Lowest tier that fails the gate. Default "floor". */
  failOn?: FailOn | null;
  /**
   * true: zero analysed files or any skipped file fails the gate. false: no skipped file does. Unset: the config value,
   * else only supported files skipped as `too-large` or `binary-content` fail.
   */
  failOnUnanalysed?: boolean | null;
  /**
   * Gate findings in files that declare themselves vendored or generated like authored code. Default (false or unset,
   * unless the config sets `gateVendored`): they are reported at Finish and the files are listed in `files.vendored`.
   */
  gateVendored?: boolean | null;
  /** Path to a dsaf.config.json; default is discovery upward from the target. Passing both `configPath` and `config` throws. */
  configPath?: string | null;
  /** A loaded config (or inline Partial<Config>), or null to run without one. Passing both `config` and `configPath` throws. */
  config?: Config | InlineConfig | null;
  /** Loaded waivers, or null to run without the central waiver file. */
  waivers?: Waivers | null;
  /** Only rules that existed in this DSAF version gate. */
  ruleSet?: string | [number, number] | [number, number, number] | null;
  /** Sub-directory of the target to audit. */
  scope?: string | null;
  scopeNew?: boolean;
  dsCss?: string | string[] | null;
  includeDemos?: boolean;
  reportUnusedIgnores?: boolean;
  rtl?: boolean;
  /** Files or cache directories to write/use (`outDir`, report files, `findingsNdjsonPath`, `cacheDir`). Nothing is written unless set. */
  outDir?: string | null;
  sarifPath?: string | null;
  junitPath?: string | null;
  gitlabCodeQualityPath?: string | null;
  metricsPath?: string | null;
  wcagSummaryPath?: string | null;
  htmlPath?: string | null;
  previewHref?: string | null;
  findingsNdjsonPath?: string | null;
  cacheDir?: string | null;
  sarifMaxResults?: number | null;
  maxFindingsInSummary?: number | null;
  designMdPath?: string | null;
  figmaPath?: string | null;
  codeConnectDir?: string | null;
  prefix?: string | null;
  /** Runtime (browser) checks; needs Playwright installed by the caller. */
  url?: string | null;
  routes?: string | null;
  cdp?: string | null;
  cdpTarget?: string | null;
  storybook?: string | null;
  browser?: "chromium" | "firefox" | "webkit" | (string & {}) | null;
  brandPath?: string | null;
  mask?: string | null;
  maxAccentArea?: number | string | null;
  /** Seconds one page may take in a browser check (default 120, or DSAF_TARGET_TIMEOUT); 0 turns the limit off. */
  targetTimeout?: number | string | null;
  lighthouse?: boolean;
  zeroJs?: boolean;
  focusAaa?: boolean;
  reflow400?: boolean;
  annotateFailures?: boolean;
  inlineScreenshots?: boolean;
  extendedViewports?: boolean;
  noHideOverlays?: boolean;
  axePath?: string | null;
  executablePath?: string | null;
  themeToggle?: string | null;
  baselinePath?: string | null;
  currentPath?: string | null;
  jobs?: number | "auto" | null;
  maxFileSize?: number | null;
  maxFileBytes?: number | null;
  isProtectedBranch?: boolean;
  allowSoftSkip?: boolean;
  failOnNew?: boolean;
  failOnSoftSkip?: boolean;
  failOnUnusedIgnores?: boolean;
  findingBaselinePath?: string | null;
  changed?: string | null;
  /** Git ref: gate only findings that the changes since the merge base of this ref and HEAD touch or cause (`--changed-lines`). */
  changedLines?: string | null;
  ratchetTolerance?: number | null;
  crossOsRatchet?: boolean;
  /** Other `dsaf audit` flags in camelCase; accepted, not yet part of the promise. */
  [key: string]: unknown;
}

export interface AuditResult {
  schema: "dsaf-audit/1";
  engine_version: string;
  generated: string;
  dataTier: string;
  /** Absolute path of the audited directory. */
  target: string;
  passed: boolean;
  profile: GateProfile;
  ruleSet?: string;
  config?: {
    /** From the git root of the target; the bare file name for a file outside it, "inline" for a config object. */
    path: string;
    hash: string;
    /** Rule ids the config sets to "off". */
    rulesOff?: string[];
    /** Findings removed because their rule is off (present with `rulesOff`). */
    offFindingsCount?: number;
    /** Number of `ignores` globs in force. */
    ignoreGlobs?: number;
    [key: string]: unknown;
  };
  /** With `scope`: the audited directory, relative to the target. */
  scope?: string;
  /** Rule and place of every waived finding; absent when there are none. */
  waivedFindings?: Array<{ ruleId: string; tier?: string; file: string; line?: number; column?: number; [key: string]: unknown }>;
  waivers?: {
    waived?: number;
    expired?: number;
    expiringSoon?: number;
    findings?: Array<{
      ruleId: string;
      tier: string;
      severity: string;
      file: string;
      line?: number;
      message: string;
      waiverReason?: string;
      waiverSource?: string;
      [key: string]: unknown;
    }>;
    [key: string]: unknown;
  };
  changedLines?: {
    baseRef: string;
    mergeBase: string;
    changedFiles: number;
    changedCount: number;
    preExistingCount: number;
    projectCount: number;
    preExistingByTier: { floor?: number; reflex?: number; finish?: number; [key: string]: unknown };
    [key: string]: unknown;
  };
  ciVerdict: Verdict;
  ciGate: {
    floor: number;
    reflex: number;
    finish: number;
    waived: number;
    /** Floor findings among the waived ones. Present only when there are some. */
    waivedFloor?: number;
    waiversExpired: number;
    waiversExpiringSoon: number;
    unusedIgnores: number;
    baselined?: { total?: number; floor?: number; reflex?: number; finish?: number; [key: string]: unknown };
    preExisting?: { floor?: number; reflex?: number; finish?: number; [key: string]: unknown };
    [key: string]: unknown;
  };
  files: Coverage;
  /** Attribute values that only exist at runtime: not judged, counted per rule (`count` is 0 when there are none). */
  unknownValues?: { count: number; byRule: Record<string, number> };
  /** Active findings, Floor first. */
  ciFindings: Finding[];
  truncated?: { total: number; included: number; lists?: Record<string, unknown>; [key: string]: unknown };
  findingBaselineDiff?: {
    /** Baseline entries this run cannot judge; absent when there are none. */
    notJudgedCount?: number;
    /** Baseline entries whose finding is waived now; absent when there are none. */
    waivedCount?: number;
    [key: string]: unknown;
  };
  /** The checks made only on request that this run made, apart from those with a section of their own. */
  optionalChecks?: string[];
  [key: string]: unknown;
}

/** Engine behind `dsaf audit <dir>`, with the CLI defaults. Synchronous. Throws on a bad target, config or option. */
export function audit(target?: string, options?: AuditOptions | null): AuditResult;
/** Same engine and result as `audit` (`dsaf check` is `dsaf audit --compact`). */
export function check(target?: string, options?: AuditOptions | null): AuditResult;

export interface SarifOptions {
  toolVersion?: string;
  /** The audit target; makes result URIs relative to its git root. */
  repoRoot?: string | null;
  /** Default 5000; 0 disables the cap. */
  maxResults?: number | null;
}
/** SARIF 2.1.0 log for a list of findings. */
export function formatSarif(
  findings: readonly Finding[] | null | undefined,
  options?: SarifOptions | null
): { version: "2.1.0"; runs: unknown[]; [key: string]: unknown };

/** Effective config for a target directory (or file), or null when there is none. Throws on an invalid config. */
export function loadConfig(startDir: string, options?: { configPath?: string | null; containInRepo?: boolean } | null): Config | null;

export const RULE_CATALOG: Readonly<Record<string, RuleCatalogEntry>>;
export const RULE_METADATA: Readonly<Record<string, RuleMetadata>>;
