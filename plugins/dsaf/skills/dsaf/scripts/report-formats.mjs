#!/usr/bin/env node
/**
 * Report formats and integrations (D7).
 * DSAF — JUnit XML, GitLab Code Quality JSON, `dsaf-metrics/1`, WCAG success-criterion summary, CODEOWNERS owners.
 *
 * Every formatter takes the findings array `audit` / `check` already produce (the one `formatSarif` receives).
 * Rule id, tier, message, repo-relative path, line and fingerprint are read from `formatSarif` itself, so these
 * formats cannot drift from the SARIF output.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { RULE_CATALOG, findGitRoot, formatMdCodeSpan, formatSarif, gateNotices } from "./ci-report.mjs";
import { compileLinearGlob } from "./config.mjs";
import { decodeSourceBytes, slashPath } from "./lib/fs-safe.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const REPORT_FORMATS_VERSION = DSAF_VERSION;

export const WCAG_DISCLAIMER =
  "Automated checks cannot prove WCAG conformance. They find some failures of some success criteria; a criterion with no automated failure may still fail, and criteria not tested by DSAF need manual review.";

// WCAG 2.2 Level A and AA success criteria (4.1.1 Parsing is obsolete in 2.2 and left out).
const WCAG22 = {
  A: "1.1.1 1.2.1 1.2.2 1.2.3 1.3.1 1.3.2 1.3.3 1.4.1 1.4.2 2.1.1 2.1.2 2.1.4 2.2.1 2.2.2 2.3.1 2.4.1 2.4.2 2.4.3 2.4.4 2.5.1 2.5.2 2.5.3 2.5.4 3.1.1 3.2.1 3.2.2 3.2.6 3.3.1 3.3.2 3.3.7 4.1.2",
  AA: "1.2.4 1.2.5 1.3.4 1.3.5 1.4.3 1.4.4 1.4.5 1.4.10 1.4.11 1.4.12 1.4.13 2.4.5 2.4.6 2.4.7 2.4.11 2.5.7 2.5.8 3.1.2 3.2.3 3.2.4 3.3.3 3.3.4 3.3.8 4.1.3",
};
const WCAG22_LEVEL = new Map(Object.entries(WCAG22).flatMap(([level, list]) => list.split(" ").map((sc) => [sc, level])));

const cmpSc = (a, b) => {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};
const sortedCounts = (map, cmp) => Object.fromEntries([...map.entries()].sort((a, b) => (cmp ? cmp(a[0], b[0]) : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);
const safeDecode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

// ---------------------------------------------------------------- CODEOWNERS

function codeownersMatcher(pattern) {
  let p = String(pattern || "");
  const dirOnly = p.endsWith("/");
  if (dirOnly) p = p.slice(0, -1);
  const anchored = p.includes("/"); // a pattern with a slash (other than a trailing one) is relative to the root
  if (p.startsWith("/")) p = p.slice(1);
  return compileLinearGlob(p, { dirOnly, unanchored: !anchored, dirPrefix: true, noTailOnStar: true });
}

/**
 * Owners of `path` (POSIX, relative to the repository root) under a CODEOWNERS text. The last matching pattern
 * wins; a matching pattern with no owners means "no owner". Returns [] when nothing matches.
 * ponytail: no `\ ` escaped spaces, `[a-z]` ranges or `!` negation (CODEOWNERS itself does not support the last two).
 */
/** Reports are shared more widely than CODEOWNERS: an e-mail owner keeps its first letter and domain only. @handles stay. */
export function maskOwnerEmail(owner) {
  const s = String(owner);
  const at = s.indexOf("@");
  if (at <= 0 || at !== s.lastIndexOf("@") || /\s/.test(s)) return s;
  const domain = s.slice(at + 1);
  const dot = domain.indexOf(".");
  if (dot <= 0 || domain.lastIndexOf(".") >= domain.length - 1) return s;
  return `${s[0]}***@${domain}`;
}

const CODEOWNERS_CACHE = new Map();
export function compileCodeowners(codeownersText) {
  const key = String(codeownersText || "");
  let compiled = CODEOWNERS_CACHE.get(key);
  if (compiled) {
    CODEOWNERS_CACHE.delete(key);
    CODEOWNERS_CACHE.set(key, compiled);
    return compiled;
  }
  compiled = [];
  for (const rawLine of key.split(/\r?\n/)) {
    const line = rawLine.replace(/(^|\s)#.*$/, "").trim();
    if (!line || line.startsWith("[") || line.startsWith("^[")) continue; // GitLab section headers
    const [pattern, ...rest] = line.split(/\s+/);
    compiled.push({ match: codeownersMatcher(pattern), owners: rest });
  }
  if (CODEOWNERS_CACHE.size >= 8) {
    CODEOWNERS_CACHE.delete(CODEOWNERS_CACHE.keys().next().value);
  }
  CODEOWNERS_CACHE.set(key, compiled);
  return compiled;
}

export function ownersFor(path, codeownersText) {
  const p = slashPath(String(path || "")).replace(/^(?:\/+|\.\/)+/, "");
  const rules = Array.isArray(codeownersText) ? codeownersText : compileCodeowners(codeownersText);
  for (let i = rules.length - 1; i >= 0; i--) {
    if (rules[i].match(p)) return rules[i].owners;
  }
  return [];
}

/**
 * CODEOWNERS text of the repository holding `startDir`: looked up at `.github/`, the root, then `docs/` of the
 * git root (`startDir` itself outside a checkout), or null. Symlinked and oversized files are ignored.
 */
export function loadCodeowners(startDir) {
  const root = findGitRoot(startDir) || resolve(startDir);
  let rootReal;
  try {
    rootReal = (realpathSync.native || realpathSync)(root);
  } catch {
    rootReal = root;
  }
  const ci = process.platform === "darwin" || process.platform === "win32";
  for (const rel of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) {
    try {
      const segs = rel.split("/");
      let cur = root;
      let bad = false;
      for (const s of segs) {
        cur = join(cur, s);
        if (lstatSync(cur).isSymbolicLink()) {
          bad = true;
          break;
        }
      }
      if (bad) continue;
      const candidate = join(root, rel);
      const st = lstatSync(candidate);
      const candReal = (realpathSync.native || realpathSync)(candidate);
      const r = relative(ci ? rootReal.toLowerCase() : rootReal, ci ? candReal.toLowerCase() : candReal);
      if (!r || r === ".." || r.startsWith(`..${sep}`) || isAbsolute(r)) continue;
      if (st.isFile() && st.size <= 1_000_000) return decodeSourceBytes(readFileSync(candidate));
    } catch {
      // not there: try the next location
    }
  }
  return null;
}

// ---------------------------------------------------------------- shared rows

function wcagCriteria(ruleId, finding, catalog) {
  const rule = Object.prototype.hasOwnProperty.call(catalog, ruleId) ? catalog[ruleId] : null;
  if (rule) return (rule.standards || []).filter((s) => String(s.spec).startsWith("WCAG")).map((s) => ({ sc: s.sc, level: s.level }));
  // axe findings carry tags such as "wcag143" (SC 1.4.3)
  return (Array.isArray(finding?.tags) ? finding.tags : [])
    .map((t) => /^wcag(\d)(\d)(\d{1,2})$/.exec(String(t)))
    .filter(Boolean)
    .map((m) => ({ sc: `${m[1]}.${m[2]}.${m[3]}`, level: WCAG22_LEVEL.get(`${m[1]}.${m[2]}.${m[3]}`) || "AAA" }));
}

/**
 * opts: { repoRoot (audit target), codeowners (CODEOWNERS text), catalog }.
 * As in SARIF, `path` is relative to the git root holding `repoRoot` (to `repoRoot` itself outside a checkout).
 */
function toRows(findings, opts = {}) {
  const { repoRoot = null, codeowners = null, catalog = RULE_CATALOG } = opts ?? {};
  const list = Array.isArray(findings) ? findings.filter((f) => f && typeof f === "object") : [];
  const compiledOwners = typeof codeowners === "string" ? compileCodeowners(codeowners) : null;
  // maxResults 0: no SARIF result cap, so results stay 1:1 and in order with `list`
  return formatSarif(list, { repoRoot, maxResults: 0 }).runs[0].results.map((r, i) => {
    const path = safeDecode(r.locations[0].physicalLocation.artifactLocation.uri);
    return {
      ruleId: r.ruleId,
      tier: r.properties.tier,
      message: r.message.text,
      path,
      line: r.locations[0].physicalLocation.region.startLine,
      fingerprint: r.partialFingerprints["dsafFinding/v1"],
      basis: (Object.prototype.hasOwnProperty.call(catalog, r.ruleId) && catalog[r.ruleId].basis) || "unclassified",
      criteria: wcagCriteria(r.ruleId, list[i], catalog),
      ...(typeof list[i]?.scope === "string" ? { scope: list[i].scope } : {}),
      ...(compiledOwners ? { owners: ownersFor(path, compiledOwners).map(maskOwnerEmail) } : {}),
    };
  });
}

// ---------------------------------------------------------------- JUnit XML

/** XML 1.0 text/attribute escaping; characters XML cannot carry are dropped. */
export function escXml(v) {
  return String(v ?? "")
    .replace(/[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/gu, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/\r/g, "&#13;")
    .replace(/\n/g, "&#10;")
    .replace(/\t/g, "&#9;");
}

// Tiers that fail the run under each --fail-on value (ci-report.mjs failOnBlockingCount).
const JUNIT_GATING_TIERS = { floor: ["floor"], reflex: ["floor", "reflex"], finish: ["floor", "reflex", "finish"], none: [] };

/**
 * JUnit XML: one testsuite per file, one testcase per rule + location. A finding that gates the run under
 * `opts.failOn` (default "floor": Floor findings only) is a <failure>; any other finding, and any pre-existing
 * finding under --changed-lines, is a passing testcase with the message in <system-out>. `opts.notices` (ci-report.mjs
 * gateNotices) become testcases of a "DSAF gate" suite: an <error> for an incomplete analysis, a <failure> for a gate
 * other than findings. With neither, one passing testcase is emitted so CI servers that reject empty files accept it.
 */
export function formatJUnit(findings, opts = {}) {
  const safeOpts = opts ?? {};
  const rows = toRows(findings, safeOpts);
  const byFile = new Map();
  for (const r of rows) {
    let arr = byFile.get(r.path);
    if (!arr) {
      arr = [];
      byFile.set(r.path, arr);
    }
    arr.push(r);
  }
  const out = ['<?xml version="1.0" encoding="UTF-8"?>'];
  // --changed-lines: a pre-existing Floor finding does not gate, so it is not a <failure>.
  const failOn = String(safeOpts.failOn ?? "floor").trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(JUNIT_GATING_TIERS, failOn)) throw new Error(`Invalid failOn '${safeOpts.failOn}'. Expected ${Object.keys(JUNIT_GATING_TIERS).join("|")}.`);
  const gatingTiers = JUNIT_GATING_TIERS[failOn];
  const isFailure = (r) => gatingTiers.includes(r.tier) && r.scope !== "pre-existing";
  const notices = safeOpts.notices || [];
  const errors = notices.filter((n) => n.kind === "error").length;
  const counts = (tests, failed) => `tests="${tests}" failures="${failed}"${errors > 0 ? ` errors="${errors}"` : ""}`;
  const failures = rows.filter(isFailure).length + notices.length - errors;
  out.push(`<testsuites name="DSAF" ${counts(rows.length + notices.length || 1, failures)}>`);
  if (notices.length > 0) {
    out.push(`  <testsuite name="DSAF gate" ${counts(notices.length, notices.length - errors)}>`);
    for (const n of notices) {
      const tag = n.kind === "error" ? "error" : "failure";
      out.push(`    <testcase classname="DSAF gate" name="${escXml(n.id)}">`, `      <${tag} message="${escXml(n.message)}" type="dsaf/${escXml(n.id)}"/>`, "    </testcase>");
    }
    out.push("  </testsuite>");
  } else if (rows.length === 0) {
    out.push('  <testsuite name="DSAF" tests="1" failures="0">', '    <testcase classname="DSAF" name="no findings"/>', "  </testsuite>");
  }
  for (const path of [...byFile.keys()].sort()) {
    const cases = byFile.get(path).sort((a, b) => a.line - b.line || (a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0));
    out.push(`  <testsuite name="${escXml(path)}" tests="${cases.length}" failures="${cases.filter(isFailure).length}">`);
    for (const r of cases) {
      const owners = r.owners?.length ? ` owners="${escXml(r.owners.join(" "))}"` : "";
      const text = escXml(`${r.path}:${r.line} ${r.ruleId} [${r.tier}${r.scope === "pre-existing" ? ", pre-existing" : ""}] ${r.message}`);
      out.push(`    <testcase classname="${escXml(path)}" name="${escXml(`${r.ruleId} (line ${r.line})`)}" file="${escXml(path)}" line="${r.line}"${owners}>`);
      out.push(isFailure(r) ? `      <failure message="${escXml(r.message)}" type="${escXml(r.ruleId)}">${text}</failure>` : `      <system-out>${text}</system-out>`);
      out.push("    </testcase>");
    }
    out.push("  </testsuite>");
  }
  out.push("</testsuites>");
  return out.join("\n") + "\n";
}

// ---------------------------------------------------------------- GitLab Code Quality

const GITLAB_SEVERITY = { floor: "critical", reflex: "minor", finish: "info" };

/** GitLab Code Quality report: a JSON array. `fingerprint` is the SARIF `dsafFinding/v1` fingerprint. */
export function formatGitLabCodeQuality(findings, opts = {}) {
  return toRows(findings, opts ?? {}).map((r) => ({
    description: r.message,
    check_name: r.ruleId,
    fingerprint: r.fingerprint,
    severity: GITLAB_SEVERITY[r.tier] || "minor",
    location: { path: r.path, lines: { begin: r.line } },
    ...(r.owners ? { owners: r.owners } : {}),
    ...(r.scope ? { scope: r.scope } : {}),
  }));
}

// ---------------------------------------------------------------- dsaf-metrics/1

/** Dashboard metrics. Counts only: no file paths. Keys are in a fixed order, maps sorted by key. */
export function formatMetrics(summary, findings, opts = {}) {
  const rows = toRows(findings, opts ?? {});
  const byRule = new Map();
  const byBasis = new Map();
  const bySc = new Map();
  const byOwner = new Map();
  const byTier = { floor: 0, reflex: 0, finish: 0 };
  for (const r of rows) {
    byTier[r.tier] = (byTier[r.tier] || 0) + 1;
    bump(byRule, r.ruleId);
    bump(byBasis, r.basis);
    for (const c of r.criteria) bump(bySc, c.sc);
    for (const o of r.owners ? (r.owners.length ? r.owners : ["(unowned)"]) : []) bump(byOwner, o);
  }
  const files = summary?.files || {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    schema: "dsaf-metrics/1",
    toolVersion: REPORT_FORMATS_VERSION,
    generated: summary?.generated ?? null,
    profile: summary?.profile ?? null,
    passed: Boolean(summary?.passed),
    verdict: summary?.ciVerdict?.status ?? null,
    files: {
      discovered: num(files.discovered),
      analysed: num(files.analysed),
      excluded: num(files.excludedCount),
      skipped: num(files.skippedCount),
      failed: num(files.failedCount),
    },
    findings: {
      total: rows.length,
      byTier,
      byBasis: sortedCounts(byBasis),
      byRule: sortedCounts(byRule),
      byWcagSc: sortedCounts(bySc, cmpSc),
      ...(rows.some((r) => r.owners) ? { byOwner: sortedCounts(byOwner) } : {}),
    },
  };
}

// ---------------------------------------------------------------- WCAG summary

/**
 * Summary per WCAG success criterion: every WCAG 2.2 A/AA criterion, plus any AAA criterion a rule maps to.
 * status: "fails found" | "no automated failure found" (a DSAF rule maps to it, nothing reported) | "not tested by DSAF".
 * `evidence.findingsSha256` is sha256 of `JSON.stringify(findings)`.
 * `opts.runtime: false` (no browser run happened): `dsaf/runtime-*` rules do not count as a test of their criterion.
 * ponytail: "tested" is read from the rule catalog only; axe-core rules count for a criterion only once they report a finding,
 * and runtime rules are recognised by their id prefix.
 */
export function formatWcagSummary(findings, opts = {}) {
  const safeOpts = opts ?? {};
  const catalog = safeOpts.catalog || RULE_CATALOG;
  const list = Array.isArray(findings) ? findings : [];
  const bySc = new Map([...WCAG22_LEVEL].map(([sc, level]) => [sc, { sc, level, rules: new Set(), findings: 0 }]));
  const entry = ({ sc, level }) => {
    if (!bySc.has(sc)) bySc.set(sc, { sc, level, rules: new Set(), findings: 0 });
    return bySc.get(sc);
  };
  for (const id of Object.keys(catalog)) {
    if (safeOpts.runtime === false && id.startsWith("dsaf/runtime-")) continue;
    for (const c of wcagCriteria(id, null, catalog)) entry(c).rules.add(id);
  }
  for (const r of toRows(list, safeOpts)) {
    for (const c of r.criteria) {
      const e = entry(c);
      e.rules.add(r.ruleId);
      e.findings++;
    }
  }
  const criteria = [...bySc.values()]
    .sort((a, b) => cmpSc(a.sc, b.sc))
    .map((e) => ({
      sc: e.sc,
      level: e.level,
      status: e.findings > 0 ? "fails found" : e.rules.size > 0 ? "no automated failure found" : "not tested by DSAF",
      findings: e.findings,
      rules: [...e.rules].sort(),
    }));
  const count = (status) => criteria.filter((c) => c.status === status).length;
  return {
    schema: "dsaf-wcag-summary/1",
    toolVersion: REPORT_FORMATS_VERSION,
    standard: "WCAG 2.2",
    disclaimer: WCAG_DISCLAIMER,
    evidence: { findingsSha256: createHash("sha256").update(JSON.stringify(list)).digest("hex"), findingCount: list.length },
    totals: { failsFound: count("fails found"), noAutomatedFailureFound: count("no automated failure found"), notTested: count("not tested by DSAF") },
    criteria,
  };
}

export function formatWcagSummaryMarkdown(wcag) {
  const tested = wcag.criteria.filter((c) => c.status !== "not tested by DSAF");
  const untested = wcag.criteria.filter((c) => c.status === "not tested by DSAF");
  return [
    `# ${wcag.standard} summary by success criterion (automated checks only)`,
    "",
    `> ${wcag.disclaimer}`,
    "",
    `- Tool: DSAF ${wcag.toolVersion}`,
    `- Evidence: ${wcag.evidence.findingCount} finding(s), sha256 of the findings JSON \`${wcag.evidence.findingsSha256}\``,
    `- Criteria: ${wcag.totals.failsFound} with fails found, ${wcag.totals.noAutomatedFailureFound} with no automated failure found, ${wcag.totals.notTested} not tested by DSAF`,
    "",
    "| SC | Level | Status | Findings | Rules |",
    "|---|---|---|---|---|",
    ...tested.map((c) => `| ${c.sc} | ${c.level} | ${c.status} | ${c.findings} | ${c.rules.map((r) => formatMdCodeSpan(r, true)).join(", ")} |`),
    "",
    `## Not tested by DSAF (${untested.length})`,
    "",
    untested.map((c) => `${c.sc} (${c.level})`).join(", ") || "None.",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------- pipeline entry

/** Text of one report file for audit-pipeline.mjs. `kind`: junit | gitlab | metrics | wcag (`.md` path -> Markdown). */
export function renderReportFile(kind, filePath, summary, findings, target, extra = {}) {
  const co = loadCodeowners(target);
  const failOn = extra?.failOn;
  const opts = { repoRoot: target, runtime: Boolean(summary?.runtime), ...(co === null ? {} : { codeowners: co }), ...(failOn ? { failOn } : {}), notices: gateNotices(summary?.ciVerdict, { files: summary?.files, unanalysedTargets: summary?.runtime?.unanalysedTargets }) };
  const json = (v) => JSON.stringify(v, null, 2) + "\n";
  if (kind === "junit") return formatJUnit(findings, opts);
  if (kind === "gitlab") return json(formatGitLabCodeQuality(findings, opts));
  if (kind === "metrics") return json(formatMetrics(summary, findings, opts));
  if (kind === "wcag") {
    const wcag = formatWcagSummary(findings, opts);
    return /\.md$/i.test(filePath) ? formatWcagSummaryMarkdown(wcag) : json(wcag);
  }
  throw new Error(`Unknown report kind '${kind}'.`);
}

// ---------------------------------------------------------------- self-test

async function runSelfTest() {
  // CODEOWNERS: last match wins; the common pattern forms.
  const CO = ["# comment", "*            @org/everyone", "*.css        @css-team @design", "/docs/       @docs-team", "packages/web/**  @web-team", "**/generated @bots  # inline", "/docs/internal/"].join("\n");
  const own = (p) => ownersFor(p, CO).join(" ");
  assert.equal(own("README.md"), "@org/everyone");
  assert.equal(own("src/deep/a.css"), "@css-team @design");
  assert.equal(own("docs/guide/a.css"), "@docs-team", "a later /dir/ pattern beats an earlier *.ext");
  assert.equal(own("src/docs/a.md"), "@org/everyone", "/docs/ is anchored to the root");
  assert.equal(own("packages/web/src/a.css"), "@web-team");
  assert.equal(own("packages/webx/a.ts"), "@org/everyone");
  assert.equal(own("a/b/generated/x.ts"), "@bots");
  assert.equal(own("generated"), "@bots");
  assert.equal(own("docs/internal/x.md"), "", "a matching pattern without owners clears the owner");
  assert.deepEqual(ownersFor("a.md", "docs/* @d"), []);
  assert.deepEqual(["jane.doe@example.com", "@org/team", "@jane"].map(maskOwnerEmail), ["j***@example.com", "@org/team", "@jane"]);
  assert.equal(ownersFor("docs/a.md", "docs/* @d").join(), "@d");
  assert.deepEqual(ownersFor("docs/sub/a.md", "docs/* @d"), [], "dir/* owns direct children only");
  assert.equal(ownersFor("x/apps/y.js", "apps/ @a").join(), "@a", "a bare dir/ matches at any depth");

  // The built-in WCAG table agrees with the rule catalog on every A/AA criterion.
  for (const [id, rule] of Object.entries(RULE_CATALOG)) {
    for (const s of rule.standards || []) {
      if (s.level === "A" || s.level === "AA") assert.equal(WCAG22_LEVEL.get(s.sc), s.level, `${id}: SC ${s.sc} level`);
    }
  }
  assert.equal(WCAG22_LEVEL.size, 55);

  // Golden input: one gating finding, one demoted by the profile, one axe finding with a message that needs escaping.
  const findings = [
    { ruleId: "dsaf/dtcg-contrast-fail", tier: "floor", severity: "error", file: "tokens/color.json", line: 12, message: 'Pair "text/surface" is 3.1:1 <4.5:1> & fails' },
    { ruleId: "dsaf/no-transition-all", tier: "reflex", severity: "warning", demotedBy: "profile:wcag22-aa", file: "src/a b.css", line: 3, message: "transition: all" },
    { ruleId: "axe/color-contrast", engine: "axe", tier: "reflex", severity: "warning", tags: ["wcag2aa", "wcag143"], file: "src/a b.css", line: 0, message: "low\ncontrast\u0007" },
  ];
  const opts = { codeowners: "* @org/all\n*.css @css-team\n" };

  assert.equal(
    formatJUnit(findings, opts),
    `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="DSAF" tests="3" failures="1">
  <testsuite name="src/a b.css" tests="2" failures="0">
    <testcase classname="src/a b.css" name="axe/color-contrast (line 1)" file="src/a b.css" line="1" owners="@css-team">
      <system-out>src/a b.css:1 axe/color-contrast [reflex] low&#10;contrast</system-out>
    </testcase>
    <testcase classname="src/a b.css" name="dsaf/no-transition-all (line 3)" file="src/a b.css" line="3" owners="@css-team">
      <system-out>src/a b.css:3 dsaf/no-transition-all [reflex] transition: all</system-out>
    </testcase>
  </testsuite>
  <testsuite name="tokens/color.json" tests="1" failures="1">
    <testcase classname="tokens/color.json" name="dsaf/dtcg-contrast-fail (line 12)" file="tokens/color.json" line="12" owners="@org/all">
      <failure message="Pair &quot;text/surface&quot; is 3.1:1 &lt;4.5:1&gt; &amp; fails" type="dsaf/dtcg-contrast-fail">tokens/color.json:12 dsaf/dtcg-contrast-fail [floor] Pair &quot;text/surface&quot; is 3.1:1 &lt;4.5:1&gt; &amp; fails</failure>
    </testcase>
  </testsuite>
</testsuites>
`
  );
  {
    // JUnit <failure> follows the --fail-on gate; the default stays Floor-only; pre-existing never fails.
    const fails = (o) => Number(/<testsuites [^>]*failures="(\d+)"/.exec(formatJUnit(findings, o))[1]);
    assert.equal(fails({}), 1);
    assert.equal(fails({ failOn: "floor" }), 1);
    assert.equal(fails({ failOn: "reflex" }), 3);
    assert.equal(fails({ failOn: "FINISH" }), 3);
    assert.equal(fails({ failOn: "none" }), 0);
    assert.equal(fails({ failOn: "reflex", repoRoot: null }), 3);
    const pre = findings.map((f) => ({ ...f, scope: "pre-existing" }));
    assert.match(formatJUnit(pre, { failOn: "finish" }), /<testsuites [^>]*failures="0"/);
    assert.throws(() => formatJUnit(findings, { failOn: "bogus" }), /Invalid failOn/);
    assert.match(renderReportFile("junit", "j.xml", null, findings, ".", { failOn: "reflex" }), /<testsuites [^>]*failures="3"/);
    assert.match(renderReportFile("junit", "j.xml", null, findings, "."), /<testsuites [^>]*failures="1"/);
  }
  assert.equal(
    formatJUnit([]),
    `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="DSAF" tests="1" failures="0">
  <testsuite name="DSAF" tests="1" failures="0">
    <testcase classname="DSAF" name="no findings"/>
  </testsuite>
</testsuites>
`
  );

  assert.equal(
    JSON.stringify(formatGitLabCodeQuality(findings, opts)),
    `[{"description":"Pair \\"text/surface\\" is 3.1:1 <4.5:1> & fails","check_name":"dsaf/dtcg-contrast-fail","fingerprint":"d1bb3fbb70bd5f0ba463a29712471172","severity":"critical","location":{"path":"tokens/color.json","lines":{"begin":12}},"owners":["@org/all"]},{"description":"transition: all","check_name":"dsaf/no-transition-all","fingerprint":"50752d6f8b9d366d8c6abd365e0d3e29","severity":"minor","location":{"path":"src/a b.css","lines":{"begin":3}},"owners":["@css-team"]},{"description":"low\\ncontrast\\u0007","check_name":"axe/color-contrast","fingerprint":"6351ee214c5314e2d46a10a654dfbd90","severity":"minor","location":{"path":"src/a b.css","lines":{"begin":1}},"owners":["@css-team"]}]`
  );
  assert.equal(JSON.stringify(formatGitLabCodeQuality(findings)[0].owners), undefined, "no CODEOWNERS: no owners key");

  const summary = {
    generated: "2026-01-02T03:04:05.000Z",
    profile: "wcag22-aa",
    passed: false,
    ciVerdict: { status: "hard_fail" },
    target: "/abs/must/not/appear",
    files: { discovered: 9, analysed: 7, excludedCount: 1, skippedCount: 1, failedCount: 0, skipped: [{ path: "/abs/x" }] },
  };
  const metrics = JSON.stringify(formatMetrics(summary, findings, opts));
  assert.equal(metrics, `{"schema":"dsaf-metrics/1","toolVersion":"${REPORT_FORMATS_VERSION}","generated":"2026-01-02T03:04:05.000Z","profile":"wcag22-aa","passed":false,"verdict":"hard_fail","files":{"discovered":9,"analysed":7,"excluded":1,"skipped":1,"failed":0},"findings":{"total":3,"byTier":{"floor":1,"reflex":2,"finish":0},"byBasis":{"engineering":1,"unclassified":1,"wcag-failure":1},"byRule":{"axe/color-contrast":1,"dsaf/dtcg-contrast-fail":1,"dsaf/no-transition-all":1},"byWcagSc":{"1.4.3":2},"byOwner":{"@css-team":2,"@org/all":1}}}`);
  assert.ok(!metrics.includes("/abs/"), "metrics carry no paths");

  const catalog = Object.fromEntries(["dsaf/dtcg-contrast-fail", "dsaf/no-transition-all", "dsaf/focus-outline-none"].filter((id) => RULE_CATALOG[id]).map((id) => [id, RULE_CATALOG[id]]));
  catalog["test/aaa"] = { basis: "best-practice", standards: [{ spec: "WCAG 2.2", sc: "1.4.6", level: "AAA" }] };
  const wcag = formatWcagSummary(findings, { ...opts, catalog });
  assert.equal(wcag.evidence.findingsSha256, createHash("sha256").update(JSON.stringify(findings)).digest("hex"));
  assert.equal(wcag.criteria.length, 56);
  assert.equal(
    JSON.stringify({ ...wcag, criteria: wcag.criteria.filter((c) => c.status !== "not tested by DSAF") }),
    `{"schema":"dsaf-wcag-summary/1","toolVersion":"${REPORT_FORMATS_VERSION}","standard":"WCAG 2.2","disclaimer":"Automated checks cannot prove WCAG conformance. They find some failures of some success criteria; a criterion with no automated failure may still fail, and criteria not tested by DSAF need manual review.","evidence":{"findingsSha256":"3d90253d0978ecb5e4c7cd72cdd497b6ca497ab01217d07d413e08bb1e98ffc4","findingCount":3},"totals":{"failsFound":1,"noAutomatedFailureFound":1,"notTested":54},"criteria":[{"sc":"1.4.3","level":"AA","status":"fails found","findings":2,"rules":["axe/color-contrast","dsaf/dtcg-contrast-fail"]},{"sc":"1.4.6","level":"AAA","status":"no automated failure found","findings":0,"rules":["test/aaa"]}]}`
  );
  assert.equal(
    formatWcagSummaryMarkdown(wcag),
    `# WCAG 2.2 summary by success criterion (automated checks only)

> Automated checks cannot prove WCAG conformance. They find some failures of some success criteria; a criterion with no automated failure may still fail, and criteria not tested by DSAF need manual review.

- Tool: DSAF ${REPORT_FORMATS_VERSION}
- Evidence: 3 finding(s), sha256 of the findings JSON \`3d90253d0978ecb5e4c7cd72cdd497b6ca497ab01217d07d413e08bb1e98ffc4\`
- Criteria: 1 with fails found, 1 with no automated failure found, 54 not tested by DSAF

| SC | Level | Status | Findings | Rules |
|---|---|---|---|---|
| 1.4.3 | AA | fails found | 2 | \`axe/color-contrast\`, \`dsaf/dtcg-contrast-fail\` |
| 1.4.6 | AAA | no automated failure found | 0 | \`test/aaa\` |

## Not tested by DSAF (54)

1.1.1 (A), 1.2.1 (A), 1.2.2 (A), 1.2.3 (A), 1.2.4 (AA), 1.2.5 (AA), 1.3.1 (A), 1.3.2 (A), 1.3.3 (A), 1.3.4 (AA), 1.3.5 (AA), 1.4.1 (A), 1.4.2 (A), 1.4.4 (AA), 1.4.5 (AA), 1.4.10 (AA), 1.4.11 (AA), 1.4.12 (AA), 1.4.13 (AA), 2.1.1 (A), 2.1.2 (A), 2.1.4 (A), 2.2.1 (A), 2.2.2 (A), 2.3.1 (A), 2.4.1 (A), 2.4.2 (A), 2.4.3 (A), 2.4.4 (A), 2.4.5 (AA), 2.4.6 (AA), 2.4.7 (AA), 2.4.11 (AA), 2.5.1 (A), 2.5.2 (A), 2.5.3 (A), 2.5.4 (A), 2.5.7 (AA), 2.5.8 (AA), 3.1.1 (A), 3.1.2 (AA), 3.2.1 (A), 3.2.2 (A), 3.2.3 (AA), 3.2.4 (AA), 3.2.6 (A), 3.3.1 (A), 3.3.2 (A), 3.3.3 (AA), 3.3.4 (AA), 3.3.7 (A), 3.3.8 (AA), 4.1.2 (A), 4.1.3 (AA)
`
  );

  // Without a browser run, a criterion covered only by runtime rules is "not tested", never "no automated failure found".
  const rtOnly = (runtime) => formatWcagSummary([], { runtime, catalog: { "dsaf/runtime-x": { standards: [{ spec: "WCAG 2.2", sc: "1.4.4", level: "AA" }] } } }).criteria.find((c) => c.sc === "1.4.4").status;
  assert.equal(rtOnly(true), "no automated failure found");
  assert.equal(rtOnly(false), "not tested by DSAF");

  // Pipeline entry: CODEOWNERS is found at the git root and paths are matched from there.
  const root = mkdtempSync(join(tmpdir(), "dsaf-report-formats-"));
  try {
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, ".github"));
    mkdirSync(join(root, "packages", "web"), { recursive: true });
    writeFileSync(join(root, ".github", "CODEOWNERS"), "/packages/web/ @web-team\n");
    writeFileSync(join(root, "CODEOWNERS"), "* @ignored-because-.github-wins\n");
    const target = join(root, "packages", "web");
    assert.equal(loadCodeowners(target), "/packages/web/ @web-team\n");
    const gl = JSON.parse(renderReportFile("gitlab", "gl.json", summary, findings, target));
    assert.deepEqual(gl.map((g) => `${g.location.path} ${g.owners}`), ["packages/web/tokens/color.json @web-team", "packages/web/src/a b.css @web-team", "packages/web/src/a b.css @web-team"]);
    assert.match(renderReportFile("wcag", "wcag.MD", summary, findings, target), /^# WCAG 2\.2 summary/);
    assert.equal(JSON.parse(renderReportFile("wcag", "wcag.json", summary, findings, target)).schema, "dsaf-wcag-summary/1");
    assert.equal(JSON.parse(renderReportFile("metrics", "m.json", summary, findings, target)).findings.byOwner["@web-team"], 3);
    assert.match(renderReportFile("junit", "j.xml", summary, findings, target), /owners="@web-team"/);
    rmSync(join(root, ".github"), { recursive: true });
    rmSync(join(root, "CODEOWNERS"));
    assert.equal(loadCodeowners(target), null);
    assert.ok(!renderReportFile("junit", "j.xml", summary, findings, target).includes("owners="));

    // C8-08: loadCodeowners decodes UTF-16LE/BE BOM CODEOWNERS and rejects binary CODEOWNERS as null
    writeFileSync(
      join(root, "CODEOWNERS"),
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("/packages/web/ @u16le-team\n", "utf16le")])
    );
    assert.equal(loadCodeowners(target), "/packages/web/ @u16le-team\n", "C8-08: UTF-16LE BOM CODEOWNERS must decode");
    assert.deepEqual(ownersFor("packages/web/a.css", loadCodeowners(target)), ["@u16le-team"]);
    writeFileSync(
      join(root, "CODEOWNERS"),
      Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("/packages/web/ @u16be-team\n", "utf16le").swap16()])
    );
    assert.equal(loadCodeowners(target), "/packages/web/ @u16be-team\n", "C8-08: UTF-16BE BOM CODEOWNERS must decode");
    writeFileSync(join(root, "CODEOWNERS"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
    assert.equal(loadCodeowners(target), null, "C8-08 control: binary CODEOWNERS must return null");
    rmSync(join(root, "CODEOWNERS"));

    // End to end: the audit pipeline writes all four files and validates their paths like --sarif.
    const { runAuditPipeline } = await import("./audit-pipeline.mjs");
    writeFileSync(join(root, "CODEOWNERS"), "*.css @css-team\n");
    writeFileSync(join(target, "a.css"), ".a:focus { outline: none; }\n");
    const out = (name) => join(root, "reports", name);
    const paths = { junitPath: out("j.xml"), gitlabCodeQualityPath: out("gl.json"), metricsPath: out("m.json"), wcagSummaryPath: out("w.md") };
    const res = runAuditPipeline({ target, ...paths });
    const gate = res.ciFindings.filter((f) => f.tier === "floor").length;
    assert.ok(gate > 0, "fixture must produce a gating finding");
    assert.ok(readFileSync(paths.junitPath, "utf8").includes(`<testsuites name="DSAF" tests="${res.ciFindings.length}" failures="${gate}">`));
    const e2eGl = JSON.parse(readFileSync(paths.gitlabCodeQualityPath, "utf8"));
    assert.equal(e2eGl.length, res.ciFindings.length);
    assert.deepEqual(e2eGl.find((g) => g.location.path === "packages/web/a.css").owners, ["@css-team"], "paths are from the git root");
    assert.equal(e2eGl.length, new Set(e2eGl.map((g) => g.fingerprint)).size, "fingerprints are unique");
    const e2eMetrics = JSON.parse(readFileSync(paths.metricsPath, "utf8"));
    assert.equal(e2eMetrics.findings.byTier.floor, gate);
    assert.equal(e2eMetrics.profile, res.profile);
    assert.ok(!JSON.stringify(e2eMetrics).includes(root), "metrics carry no absolute path");
    assert.ok(readFileSync(paths.wcagSummaryPath, "utf8").includes(WCAG_DISCLAIMER));
    assert.throws(() => runAuditPipeline({ target, junitPath: out("same"), metricsPath: out("same") }), /Output path collision between --metrics/);
    assert.throws(() => runAuditPipeline({ target, wcagSummaryPath: " " }), /Parameter '--wcag-summary' must be a non-empty path/);
    // Null opts & many same-file JUnit findings stay linear & clean
    const many = Array.from({ length: 2000 }, (_, i) => ({ ruleId: "dsaf/hardcoded-color", tier: "reflex", file: "packages/web/a.css", line: i + 1, message: "hex" }));
    assert.ok(formatJUnit(many, null).includes('tests="2000"'));
    assert.equal(formatMetrics(null, [], null).schema, "dsaf-metrics/1");
    assert.equal(formatWcagSummary([], null).schema, "dsaf-wcag-summary/1");

    // R16-SEC-M5: maskOwnerEmail stays O(N) on adversarial inputs & CODEOWNERS compiles once per table
    assert.equal(maskOwnerEmail("alice@example.com"), "a***@example.com");
    assert.equal(maskOwnerEmail("@web-team"), "@web-team");
    const tMask0 = performance.now();
    const redosOwner = "a" + "@a.".repeat(20000);
    assert.equal(maskOwnerEmail(redosOwner), redosOwner);
    assert.ok(performance.now() - tMask0 < 2500, "R16-SEC-M5: maskOwnerEmail ReDoS input must complete in <2500ms");

    const bigCodeowners = Array.from({ length: 100 }, (_, i) => `/packages/pkg${i}/ @team${i}`).join("\n") + "\n*.css alice@example.com\n";
    const tOwn0 = performance.now();
    const ownMetrics = formatMetrics(
      {},
      many,
      { repoRoot: root, codeowners: bigCodeowners }
    );
    assert.ok(performance.now() - tOwn0 < 2500, "R16-SEC-M5: 2000 findings x 100 CODEOWNERS rules must complete in <2500ms");
    assert.equal(ownMetrics.findings.byOwner["a***@example.com"], 2000);

    // C2-22: ownersFor strips interleaved leading / and ./ prefixes
    assert.deepEqual(ownersFor("/./docs/a.md", "/docs/ @docs-team"), ["@docs-team"], "C2-22: /./docs/a.md must match /docs/");
    assert.deepEqual(ownersFor("docs/a.md", "/docs/ @docs-team"), ["@docs-team"], "C2-22 clean control: docs/a.md matches /docs/");

    // C2-09: toRows aligns filtered findings with formatSarif when null/non-object entries precede real findings
    const sparseFindings = [
      null,
      { ruleId: "axe/color-contrast", tier: "floor", scope: "pre-existing", tags: ["wcag143"], file: "a.html", line: 1, message: "low" },
    ];
    const sparseJunit = formatJUnit(sparseFindings);
    assert.match(sparseJunit, /failures="0"/, "C2-09: formatJUnit must preserve pre-existing scope after null element");
    assert.doesNotMatch(sparseJunit, /<failure/, "C2-09: pre-existing finding after null element must not emit <failure>");
    const sparseWcag = formatWcagSummary(sparseFindings);
    const sc143 = sparseWcag.criteria.find((c) => c.sc === "1.4.3");
    assert.equal(sc143?.findings, 1, "C2-09: formatWcagSummary must preserve tags on finding after null element");
    assert.equal(sc143?.status, "fails found");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  console.log("REPORT_FORMATS_SELF_TEST_PASSED (JUnit + GitLab Code Quality + dsaf-metrics/1 + WCAG summary JSON/Markdown + CODEOWNERS)");
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--self-test")) {
    // no top-level await: the self-test imports audit-pipeline.mjs, which imports this module back
    runSelfTest().then(
      (code) => process.exit(code),
      (err) => {
        console.error(err);
        process.exit(1);
      }
    );
  } else {
    console.error("Usage: node skill/scripts/report-formats.mjs --self-test (formats are written by `dsaf audit --junit|--gitlab-codequality|--metrics|--wcag-summary <file>`)");
    process.exit(2);
  }
}
