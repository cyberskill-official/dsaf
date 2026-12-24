#!/usr/bin/env node
/**
 * Rule fixtures as data (roadmap E1). Run: node --test tests/rules/run.mjs
 *
 *   tests/rules/<rule-id-without-dsaf-prefix>/valid/<file>       must produce 0 findings of that rule
 *   tests/rules/<rule-id-without-dsaf-prefix>/invalid/<file>     must produce >= 1 (exactly N when the first line says `expect: N`)
 *   tests/rules/<rule-id-without-dsaf-prefix>/known-bugs/<file>  named valid-* or invalid-*: scanner bugs, reported as todo
 *   tests/rules/<rule-id-without-dsaf-prefix>/_context/          optional repo context (.dsaf/rules.json, tokens.css, package.json ...)
 *   tests/rules/NOT_STATIC.json                                  rule ids without fixtures, with a one-line reason (needs a browser)
 *   tests/rules/FINDINGS_ORDER.json                              every finding, in report order, of each fixture that gets two or more.
 *                                                                After an intended change: node tests/rules/run.mjs --update-order
 *
 *   tests/rules/<rule-id-without-dsaf-prefix>/_scanner           optional, one word: which scanner emits the rule (default: hook)
 *   tests/rules/<rule-id-without-dsaf-prefix>/_lines.json        optional, the lines the rule must report, per fixture:
 *                                                                { "invalid/a.tokens.json": [6, 9] } (sorted lines), or for a
 *                                                                directory fixture { "invalid/repo": ["tokens/a.json:6"] }
 *
 * Scanners (a fixture is one entry of valid/ or invalid/):
 *   hook       a file, scanned the way `dsaf hook check <file> --tier all --report-unused-ignores` scans it (profile strict)
 *   tokens     a file or a directory (a small repo), scanned the way `dsaf tokens <path>` scans it (audit-tokens.mjs scanTarget)
 *   design-md  a .md file, or a directory holding DESIGN.md plus the files it links to (`dsaf design-md <path>`)
 *   craft      a snapshot .json (the JSON `dsaf craft-slop <snapshot.json>` reads); static evaluators only, no browser.
 *              A directory holding snapshot.json + DESIGN.md is `dsaf craft-slop snapshot.json --brand DESIGN.md`
 *   accent-area  a .json of pixel bands standing in for the decoded screenshot that the runtime audit hands to
 *              computeAccentColorArea (audit-craft-slop.mjs): { accent: [css colors], width, bands: [[rows, [r,g,b,a]], ...], opts? }
 *   pipeline   a directory (a small repo) run through audit() of skill/scripts/index.mjs, the engine behind `dsaf check <dir>`
 *              (profile strict). It is copied to a temp dir on top of the rule's _context/ (shared base repo) first.
 *   mode-s     a directory run through auditModeSEngineeringDiscipline (audit-adoption.mjs) as Mode S; only for
 *              bundle-gzip-budget, whose byte budgets the pipeline cannot lower (default 30 KB gzip would need big fixtures)
 *   git-diff   a directory with before/ and after/: before/ is committed in a new git repository, after/ is copied over it, and
 *              audit() runs with `changedLines: "HEAD"` (`dsaf check . --changed-lines HEAD`)
 * Top-level entries of a directory fixture named `_*` are runner inputs, not project files: `_options.json` holds options
 * for pipeline / mode-s (keys ending in `Path` are resolved against the fixture, `$`-keys are comments).
 * "Today" is pinned to 2026-06-15 (DSAF_TEST_TODAY) so waiver expiry fixtures do not rot.
 * `expect: N` works for file fixtures whose first line can carry a comment. JSON fixtures explain themselves in a "$description" key.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { boundary } from "./a11y-boundary.mjs";
import { assignedTable, docsTable, fieldTable, given, takenBeyondTable, timesOfPatterns } from "./a11y-given.mjs";
import { oracleCases, truthOf } from "./a11y-pages.mjs";
import { budgetMs } from "../../skill/scripts/timing-budget-selftest.mjs";
import { cases as a11yTable } from "./a11y-table.mjs";
import "./baseline-scope.mjs";
import { PUBLISHED, docsTables, publishedPairs, wrongPairs } from "./contrast-pairs.mjs";
import { docsTable as fixTable, wrongStatements } from "./fix-table.mjs";
import { BY_MESSAGE } from "./identity.mjs";

process.env.DSAF_PROFILE = "strict";
process.env.DSAF_TEST_TODAY = "2026-06-15";
const HERE = dirname(fileURLToPath(import.meta.url));
const { UI_EXTS, checkFile, discoverRepoHookContext, scanUiContent } = await import("../../skill/scripts/dsaf-hook.mjs");
const { RULE_CATALOG } = await import("../../skill/scripts/ci-report.mjs");
const { CODE_EXTS, scanTarget } = await import("../../skill/scripts/audit-tokens.mjs");
const { auditDesignMd } = await import("../../skill/scripts/audit-design-md.mjs");
const craft = await import("../../skill/scripts/audit-craft-slop.mjs");
const { audit } = await import("../../skill/scripts/index.mjs");
const { applyFloorFixes } = await import("../../skill/scripts/fix-floor.mjs");
const { auditModeSEngineeringDiscipline } = await import("../../skill/scripts/audit-adoption.mjs");
const { identityOfRule } = await import("../../skill/scripts/audit-diff.mjs");
const { aboutOf, messageText, readSource } = await import("../../skill/scripts/lib/finding-identity.mjs");

const optionsOf = (abs) => {
  const file = join(abs, "_options.json");
  if (!existsSync(file)) return {};
  const entries = Object.entries(JSON.parse(readFileSync(file, "utf8"))).filter(([k]) => !k.startsWith("$"));
  return Object.fromEntries(entries.map(([k, v]) => [k, k.endsWith("Path") ? join(abs, v) : v]));
};

// Non-hook scanners: fixture path -> findings. `craft` mirrors the aggregation in audit-craft-slop.mjs main() (no --brand, no PNG).
const SCANNERS = {
  tokens: (abs) => scanTarget(abs).ciFindings.active,
  "design-md": (abs) => auditDesignMd(abs, { rootDir: statSync(abs).isDirectory() ? abs : dirname(abs) }).findings,
  craft: (abs) => {
    const isDir = statSync(abs).isDirectory();
    const s = JSON.parse(readFileSync(isDir ? join(abs, "snapshot.json") : abs, "utf8"));
    return [
      ...(isDir ? [craft.evaluateBrandAgainstDesignMd(s, join(abs, "DESIGN.md"))] : []),
      craft.evaluateGrayOnColor(s.graySamples || s.textSamples || s.colors || []),
      craft.evaluateConcentricRadius(s.concentricPairs || s.radiusPairs || []),
      craft.evaluateSiblingControlRhythm(s.controlRows || s.rows || []),
      craft.evaluateTypographyCraft(s),
      craft.scoreAiSlop(s),
      ...(Array.isArray(s.routeSnapshots) ? [craft.evaluateMultiPageConsistency(s.routeSnapshots)] : []),
    ].flatMap((r) => r.findings);
  },
  "accent-area": (abs) => {
    const s = JSON.parse(readFileSync(abs, "utf8"));
    const px = s.bands.flatMap(([rows, rgba]) => Array(rows * s.width).fill(rgba)).flat();
    return craft.computeAccentColorArea({ width: s.width, height: px.length / 4 / s.width, rgba: Uint8Array.from(px) }, s.accent, s.opts).findings;
  },
  pipeline: (abs, ruleDir) => {
    // A known-bugs case runs where it lies: one of the known bugs is about the path of the repo itself.
    const inPlace = abs.includes(`${sep}known-bugs${sep}`);
    const dir = inPlace ? abs : mkdtempSync(join(tmpdir(), "dsaf-rule-"));
    try {
      if (!inPlace) {
        for (const src of [join(ruleDir, "_context"), abs]) {
          if (existsSync(src)) cpSync(src, dir, { recursive: true, filter: (p) => !(dirname(p) === abs && basename(p).startsWith("_")) });
        }
      }
      return audit(dir, { profile: "strict", ...optionsOf(abs) }).ciFindings;
    } finally {
      if (!inPlace) rmSync(dir, { recursive: true, force: true });
    }
  },
  "git-diff": (abs) => {
    const dir = mkdtempSync(join(tmpdir(), "dsaf-rule-"));
    const git = (...args) => assert.equal(spawnSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args]).status, 0);
    try {
      cpSync(join(abs, "before"), dir, { recursive: true });
      git("init", "-q");
      git("add", ".");
      git("commit", "-qm", "before");
      cpSync(join(abs, "after"), dir, { recursive: true });
      return audit(dir, { profile: "strict", changedLines: "HEAD", ...optionsOf(abs) }).ciFindings;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  "mode-s": (abs) => auditModeSEngineeringDiscipline(abs, { mode: "S", ...optionsOf(abs) }).findings,
};
const scannerOf = (ruleDir) => (existsSync(join(ruleDir, "_scanner")) ? readFileSync(join(ruleDir, "_scanner"), "utf8").trim() : "hook");

const NOT_STATIC = JSON.parse(readFileSync(join(HERE, "NOT_STATIC.json"), "utf8"));

// Directory fixtures (a small repo) only exist for the non-hook scanners.
const filesIn = (dir, allowDirs = false) =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((e) => (e.isFile() || (allowDirs && e.isDirectory())) && !/^[._]/.test(e.name))
        .map((e) => e.name)
        .sort()
    : [];

// Every finding of a fixture, of any rule, in the order the scanner reports them.
const scanned = new Map();
function allFindingsOf(ruleDir, kind, name) {
  const abs = join(ruleDir, kind, name);
  if (!scanned.has(abs)) {
    const ctxDir = join(ruleDir, "_context");
    const ctx = existsSync(ctxDir) ? { repoContext: discoverRepoHookContext(ctxDir), dsCssBaseDir: ctxDir } : {};
    const scanner = scannerOf(ruleDir);
    if (scanner !== "hook") assert.ok(SCANNERS[scanner], `unknown scanner '${scanner}' in _scanner`);
    // displayPath is the bare file name so that no rule sees the `tests/` path segment.
    scanned.set(abs, scanner !== "hook" ? SCANNERS[scanner](abs, ruleDir) : checkFile(abs, { tier: "all", reportUnusedIgnores: true, displayPath: name, ...ctx }).active);
  }
  return scanned.get(abs);
}
const findingsOf = (ruleDir, kind, name) => allFindingsOf(ruleDir, kind, name).filter((f) => f.ruleId === `dsaf/${ruleDir.slice(HERE.length + 1)}`);
const countFindings = (ruleDir, kind, name) => findingsOf(ruleDir, kind, name).length;

// _lines.json: the lines a fixture's findings must carry (numbers), or `file:line` strings for a directory fixture.
const expectedLinesOf = (ruleDir) => (existsSync(join(ruleDir, "_lines.json")) ? JSON.parse(readFileSync(join(ruleDir, "_lines.json"), "utf8")) : {});
const linesOf = (findings, want) =>
  findings.map((f) => (want.some((w) => typeof w === "string") ? `${f.file}:${f.line}` : f.line)).sort((a, b) => (typeof a === "number" ? a - b : a < b ? -1 : a > b ? 1 : 0));

const expectedCount = (ruleDir, kind, name) => {
  if (statSync(join(ruleDir, kind, name)).isDirectory()) return null;
  const m = /\bexpect:\s*(\d+)/.exec(readFileSync(join(ruleDir, kind, name), "utf8").split("\n", 1)[0]);
  return m ? Number(m[1]) : null;
};

const ruleDirs = readdirSync(HERE, { withFileTypes: true })
  .filter((e) => e.isDirectory() && !/^[._]/.test(e.name))
  .map((e) => e.name)
  .sort();
const coverage = {};

for (const rule of ruleDirs) {
  const ruleDir = join(HERE, rule);
  const dirsOk = scannerOf(ruleDir) !== "hook";
  const valid = filesIn(join(ruleDir, "valid"), dirsOk);
  const invalid = filesIn(join(ruleDir, "invalid"), dirsOk);
  coverage[rule] = { valid: valid.length, invalid: invalid.length };
  for (const name of valid) {
    test(`${rule} valid/${name}`, () => assert.equal(countFindings(ruleDir, "valid", name), 0));
  }
  const expectedLines = expectedLinesOf(ruleDir);
  for (const key of Object.keys(expectedLines)) {
    test(`${rule} _lines.json names an existing fixture: ${key}`, () => assert.ok(existsSync(join(ruleDir, key)), `no fixture ${key}`));
  }
  for (const name of invalid) {
    test(`${rule} invalid/${name}`, () => {
      const found = findingsOf(ruleDir, "invalid", name);
      const n = found.length;
      const want = expectedCount(ruleDir, "invalid", name);
      if (want === null) assert.ok(n >= 1, "expected at least one finding, got 0");
      else assert.equal(n, want);
      const tier = RULE_CATALOG[`dsaf/${rule}`]?.tier;
      assert.deepEqual(found.filter((f) => f.tier !== tier).map((f) => `line ${f.line}: ${f.tier}`), [], `every finding has the tier of the rule catalog (${tier})`);
      const wantLines = expectedLines[`invalid/${name}`];
      if (wantLines) assert.deepEqual(linesOf(found, wantLines), wantLines, "finding lines (_lines.json)");
    });
  }
  for (const name of filesIn(join(ruleDir, "known-bugs"), dirsOk)) {
    test(`${rule} known-bugs/${name}`, { todo: "scanner bug, see the comment in the file" }, () => {
      const n = countFindings(ruleDir, "known-bugs", name);
      if (name.startsWith("valid-")) assert.equal(n, 0);
      else if (name.startsWith("invalid-")) assert.ok(n >= 1);
      else assert.fail("known-bugs files must be named valid-* or invalid-*");
    });
  }
}

test("identity.mjs: the rules whose findings a baseline knows by their message are listed, each with a reason (R14-gate-87)", () => {
  const listed = Object.keys(BY_MESSAGE).map((id) => `dsaf/${id}`);
  assert.deepEqual(Object.keys(RULE_CATALOG).filter((id) => identityOfRule(id).kind === "message").sort(), listed.sort());
  const byMessage = new Map(listed.map((id) => [id, 0]));
  for (const rule of ruleDirs) {
    const ruleDir = join(HERE, rule);
    for (const kind of ["valid", "invalid"]) for (const name of filesIn(join(ruleDir, kind), scannerOf(ruleDir) !== "hook")) {
      const abs = join(ruleDir, kind, name);
      for (const f of allFindingsOf(ruleDir, kind, name)) {
        const identity = identityOfRule(f.ruleId);
        if (identity.kind === "browser") continue;
        const path = statSync(abs).isDirectory() ? [abs, join(ruleDir, "_context"), join(abs, "after")].map((dir) => join(dir, f.file ?? "")).find((p) => existsSync(p) && statSync(p).isFile()) : abs;
        if (aboutOf(path ? readSource(readFileSync(path, "utf8").replace(/\r\n?/g, "\n"), path) : null, f, identity)) continue;
        assert.ok(byMessage.has(f.ruleId), `${rule} ${kind}/${name}: nothing but its message says what a finding of ${f.ruleId} is about: ${f.message}`);
        byMessage.set(f.ruleId, byMessage.get(f.ruleId) + 1);
        assert.doesNotMatch(messageText(f.message), /\[\d+\]|\(\d+ bytes\)/, "the place in a list, a size");
      }
    }
  }
  for (const [id, n] of byMessage) assert.ok(n > 0, `control: a fixture of ${id}`);
});

const wrongCases = (cases) => {
  const wrong = [];
  for (const [name, expected, source] of cases) {
    const got = new Set(scanUiContent(source, name, { tier: "all" }).active.map((f) => f.ruleId.replace(/^dsaf\//, "")));
    if ([...got].some((id) => id.startsWith("a11y-"))) got.add("a11y");
    for (const e of expected.split(" ")) if (got.has(e.slice(1)) !== (e[0] === "+")) wrong.push(`${name}: expected ${e}\n${source}`);
  }
  return wrong;
};
test("a11y-table.mjs: every template engine, statement form and place, and every value of a return", () => {
  assert.ok(a11yTable.length > 1000);
  assert.deepEqual(wrongCases(a11yTable), []);
});

test("a11y-given.mjs: the forms in the code are the table of docs/concepts.md, and each counts only where it can", () => {
  const docs = readFileSync(join(HERE, "../../docs/concepts.md"), "utf8");
  for (const table of [docsTable(), assignedTable(), fieldTable()]) {
    const from = docs.indexOf(table.split("\n", 1)[0]);
    assert.equal(docs.slice(from, docs.indexOf("\n\n", from)), table, "node tests/rules/a11y-given.mjs prints the tables");
  }
  assert.ok(given.length > 4000);
  assert.deepEqual(wrongCases(given), []);
});

test("a11y-given.mjs: every pattern reads long lists, indents and unclosed code in linear time", () => {
  const [[ms, head, piece]] = timesOfPatterns(8000);
  assert.ok(ms < budgetMs(500), `${ms} ms for ${JSON.stringify(head)} and 8000 times ${JSON.stringify(piece)}`);
});

test("a11y-pages.mjs: headings, ids and landmarks in branches and loops are judged as on the pages that the template can give", () => {
  const wrong = [];
  for (const page of oracleCases(3000)) {
    const { can, must, shown } = truthOf(page);
    const lines = page.source.split("\n");
    const active = scanUiContent(page.source, page.file, { tier: "all" }).active;
    for (const [kind, rule] of [["h", "a11y-heading-order"], ["id", "a11y-no-duplicate-id"]]) {
      const got = active.filter((f) => f.ruleId === `dsaf/${rule}`).map((f) => Number(/>t(\d+)</.exec(lines[f.line - 1])[1]));
      for (const n of got) if (shown.has(n) && !can[kind].has(n)) wrong.push(`${rule} for t${n} on no page:\n${page.source}`);
      for (const n of must[kind]) if (!got.includes(n)) wrong.push(`no ${rule} for t${n}:\n${page.source}`);
    }
    const hasNav = active.some((f) => f.ruleId === "dsaf/a11y-landmark-unique");
    if (hasNav ? can.nav.size === 0 : must.nav.size > 0) wrong.push(`a11y-landmark-unique, ${hasNav ? "on no page" : "missing"}:\n${page.source}`);
  }
  assert.deepEqual(wrong, []);
});

test("contrast-pairs.mjs: the data in the code are the tables of docs/design-system-auditing.md", () => {
  const docs = readFileSync(join(HERE, "../../docs/design-system-auditing.md"), "utf8");
  for (const table of docsTables()) {
    const from = docs.indexOf(table.slice(0, table.indexOf("\n")));
    assert.equal(docs.slice(from, docs.indexOf("\n\n", from)), table, "node tests/rules/contrast-pairs.mjs prints the tables");
  }
});

test("fix-table.mjs: each statement of the table of fixes in docs/getting-started.md holds", () => {
  const docs = readFileSync(join(HERE, "../../docs/getting-started.md"), "utf8");
  const from = docs.indexOf("| Rule | Patched | Listed as manual |");
  assert.equal(docs.slice(from, docs.indexOf("\n\n", from)), fixTable(), "node tests/rules/fix-table.mjs prints the table");
  assert.deepEqual(wrongStatements(), []);
});

test("contrast-pairs.mjs: names made from every row are a pair, and with one other word they are none", () => {
  const { count, wrong } = wrongPairs();
  assert.ok(count > 40000, `${count} cases`);
  assert.deepEqual(wrong.slice(0, 20), []);
});

for (const set of PUBLISHED) {
  test(`contrast-pairs.mjs: ${set.system}`, () => {
    const [equal, want] = publishedPairs(set, true);
    assert.deepEqual(equal, want, "with one color for all tokens each pair fails");
    const [real, failing] = publishedPairs(set, false);
    assert.deepEqual(real, failing, "with the published values");
  });
}

test("a11y-given.mjs: nothing that the table does not have excuses a missing thing", () => {
  const scripts = join(HERE, "../../skill/scripts");
  const files = ["dsaf-hook.mjs", "rule-api.mjs", "lib/a11y-given.mjs", ...readdirSync(join(scripts, "rules")).filter((name) => name.startsWith("a11y-")).map((name) => `rules/${name}`)];
  const taken = takenBeyondTable((source, name) => scanUiContent(source, name, { tier: "all" }).active, files.map((name) => readFileSync(join(scripts, name), "utf8")));
  assert.deepEqual(taken, []);
});

test("a11y-boundary.mjs: what is next to an exemption is reported, as 6a797cd reports it", () => {
  const silent = boundary.filter(([name, rule, source]) => !scanUiContent(source, name, { tier: "all" }).active.some((f) => f.ruleId === `dsaf/${rule}`));
  assert.ok(boundary.length > 5000);
  assert.deepEqual(silent, []);
});

// R14-tokens-23: what `dsaf fix --apply` leaves, the next run lists as manual. It does not edit the same place again.
test("fix: a second --apply changes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsaf-fix-twice-"));
  mkdirSync(join(dir, ".git"));
  let applied = 0;
  for (const rule of ruleDirs) {
    for (const kind of ["valid", "invalid"]) {
      for (const name of filesIn(join(HERE, rule, kind), false)) {
        const file = join(dir, basename(name));
        cpSync(join(HERE, rule, kind, name), file);
        const first = applyFloorFixes(file, { dryRun: false, dsCss: false });
        if (first.patchesApplied > 0) {
          applied++;
          assert.equal(applyFloorFixes(file, { dryRun: false, dsCss: false }).patchesApplied, 0, `${rule} ${kind}/${name}`);
        }
        rmSync(file);
      }
    }
  }
  rmSync(dir, { recursive: true });
  assert.ok(applied > 60, `only ${applied} fixtures were fixed`);
});

test("coverage: every catalog rule is static-with-fixtures or listed in NOT_STATIC.json", () => {
  const ids = Object.keys(RULE_CATALOG).map((id) => id.replace(/^dsaf\//, ""));
  const staticIds = ids.filter((id) => !(id in NOT_STATIC));
  assert.deepEqual(ruleDirs.filter((d) => !ids.includes(d)), [], "fixture directory without a catalog rule");
  assert.deepEqual(ruleDirs.filter((d) => d in NOT_STATIC), [], "rule has fixtures but is listed in NOT_STATIC.json");
  assert.deepEqual(Object.keys(NOT_STATIC).filter((id) => !ids.includes(id)), [], "NOT_STATIC.json names an unknown rule");
  assert.deepEqual(staticIds.filter((id) => !coverage[id]), [], "static rule without any fixture (add fixtures or list it in NOT_STATIC.json)");
  const below = staticIds.filter((id) => coverage[id].valid < 3 || coverage[id].invalid < 3);
  console.log(`rule fixtures: ${staticIds.length} static rules, ${staticIds.length - below.length} with >= 3 valid + 3 invalid, ${Object.keys(NOT_STATIC).length} not static`);
  for (const id of staticIds) console.log(`  ${id}: ${coverage[id].valid} valid, ${coverage[id].invalid} invalid`);
  if (below.length > 0) console.log(`below 3 + 3: ${below.join(", ")}`);
  // Every static rule has at least 3 valid + 3 invalid fixtures, and a new one must too (this replaced a hand-bumped count).
  assert.deepEqual(below, [], "static rule with fewer than 3 valid + 3 invalid fixtures");
});

test("order: the findings of each fixture come in the recorded order (FINDINGS_ORDER.json)", () => {
  const order = {};
  for (const rule of ruleDirs) {
    const ruleDir = join(HERE, rule);
    for (const kind of ["valid", "invalid"]) {
      for (const name of filesIn(join(ruleDir, kind), scannerOf(ruleDir) !== "hook")) {
        const isDir = statSync(join(ruleDir, kind, name)).isDirectory();
        const found = allFindingsOf(ruleDir, kind, name).map((f) => `${isDir ? `${f.file}:` : ""}${f.line} ${f.ruleId.replace(/^dsaf\//, "")}`);
        if (found.length > 1) order[`${rule}/${kind}/${name}`] = found.join(", ");
      }
    }
  }
  const golden = join(HERE, "FINDINGS_ORDER.json");
  if (process.argv.includes("--update-order")) writeFileSync(golden, `${JSON.stringify(order, null, 2)}\n`);
  assert.deepEqual(order, JSON.parse(readFileSync(golden, "utf8")), "after an intended change: node tests/rules/run.mjs --update-order");
});

test("R14-checker-21: every finding has its column before waivers apply, and a rule reports each place on a line", () => {
  // A waiver on a long line covers the declaration it stands next to (applyIgnores), which needs both. With every rule "off",
  // `onOff` gets each finding at that point.
  const customRules = [
    { id: "custom/declaration", level: "error", message: "m", declaration: { property: "*" } },
    { id: "custom/token", level: "error", message: "m", token: { name: ["--*", "$*"] } },
    { id: "custom/element", level: "error", message: "m", element: { name: "*" } },
  ];
  const rules = Object.fromEntries([...Object.keys(RULE_CATALOG), ...customRules.map((r) => r.id)].map((id) => [id, "off"]));
  const root = mkdtempSync(join(tmpdir(), "dsaf-columns-"));
  const seen = new Set();
  const faults = [];
  try {
    const options = { profile: "strict", tier: "all", rtl: true, hasSemanticTokens: true, hasMotionTokens: true, stylesheetCustomRules: true, config: { path: join(root, "dsaf.config.json"), rules, customRules } };
    let n = 0;
    const count = (text, name, from) => {
      const dir = join(root, String(n++));
      mkdirSync(dir);
      writeFileSync(join(dir, name), text);
      const counts = {};
      for (const [scan, run] of [["hook", (o) => checkFile(join(dir, name), o)], ["tokens", (o) => scanTarget(dir, o)]]) {
        run({ ...options, onOff: (f) => {
          if (!(Number.isInteger(f.column) && f.column >= 1)) faults.push(`${scan} ${f.ruleId}: no column in ${from}:${f.line}`);
          const key = `${scan} ${f.ruleId}`;
          counts[key] = (counts[key] || 0) + 1;
          seen.add(key);
        } });
      }
      return counts;
    };
    for (const rule of readdirSync(HERE)) {
      for (const kind of ["valid", "invalid"]) {
        const dir = join(HERE, rule, kind);
        for (const name of existsSync(dir) ? readdirSync(dir) : []) {
          if (!/\.(?:css|scss|less|pcss|html|vue|svelte|astro|[jt]sx?)$/.test(name)) continue;
          const text = readFileSync(join(dir, name), "utf8");
          const from = `${rule}/${kind}/${name}`;
          const counts = count(text, name, from);
          // The same file on one line. Not where a line end has a meaning: `//`, a front matter, indented Sass and Stylus.
          if (/(?<!:)\/\/|^---|lang=["']?(?:sass|styl)/m.test(text) || text.includes("dsaf-ignore")) continue;
          // In a script each top-level statement keeps its own line: a component is found by a statement at the start of a line.
          const breaks = /\.[jt]sx?$/.test(name) ? /\s*\n(?![^\s})\]<])\s*/g : /\s*\n\s*/g;
          const onOne = count(text.replace(breaks, " "), name, `${from} on one line`);
          for (const key of new Set([...Object.keys(counts), ...Object.keys(onOne)])) {
            if (counts[key] !== onOne[key]) faults.push(`${key}: ${counts[key] || 0} findings in ${from}, ${onOne[key] || 0} with the file on one line`);
          }
        }
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.deepEqual(faults, []);
  for (const key of ["hook dsaf/motion-raw-timing", "hook dsaf/shadow-part-drift", "hook custom/declaration", "hook custom/token", "hook custom/element", "tokens dsaf/named-color", "tokens dsaf/off-grid-spacing", "tokens dsaf/semantic-orphan-var", "tokens dsaf/css-proliferation", "tokens custom/declaration", "tokens custom/token"]) {
    assert.ok(seen.has(key), `${key} was not in the scan`);
  }
});

test("R14-checker-32: the file scan and the token scan report the same places", () => {
  // `dsaf hook check` is the file scan with the custom stylesheet rules, `dsaf check` the token scan next to the file scan.
  // Where they differ, `dsaf check` reports what either of them finds.
  const differ = {
    "hardcoded-color/invalid/og-image-response-neighbour.tsx": "the file scan leaves out the image template, the token scan the whole file",
    "tailwind-arbitrary/invalid/og-image-response-neighbour.tsx": "the same",
    "hardcoded-color/invalid/sass-literal-in-rule-body.scss": "for the token scan every variable of a Sass file is a token definition, for the file scan not one in a rule",
  };
  const customRules = [
    { id: "custom/declaration", level: "error", message: "m", declaration: { property: ["color", "margin-left", "outline", "padding", "width", "z-index"] } },
    { id: "custom/token", level: "error", message: "m", token: { name: ["--old", "--old-*", "$old", "$old-*"] } },
  ];
  const isCustom = (f) => f.ruleId.startsWith("custom/");
  const map = "@old: #f0f0f0;\n@map: { primary: #ff0011; width: 3px }\n.m() !important;\n.a { color: @old; width: inherit; .m() !important }";
  const crafted = {
    "comments.html": ["{# X #}", "{% comment %}X{% endcomment %}", "{{!-- X --}}", "{{! X }}", "<%# X %>", "<%-- X --%>", "{{/* X */}}", "<?php /* X */ ?>", "{* X *}", "@* X *@", "<#-- X -->"]
      .map((c) => c.replace("X", '<b class="p-[3px]" style="color: #123456 !important">x</b>')).join("\n"),
    "blocks.vue": '<template><b>x</b></template>\n<docs>\n<b class="p-[3px]" style="color: #123456">x</b>\n</docs>\n<i18n>{ "a": "#123456" }</i18n>',
    "keywords.css": ".a { color: inherit; width: unset; margin-left: initial; padding: revert; z-index: revert-layer; outline: Inherit }",
    "map.less": map,
    ...Object.fromEntries(["vue", "svelte", "astro"].map((ext) => [`map.${ext}`, `<b>x</b>\n<style lang="less">\n${map}\n</style>`])),
    "indented.vue": '<template><b>x</b></template>\n<style lang="sass">\n.a\n  color: #123456\n  width: var(--old)\n</style>\n<style lang="stylus">\n.a\n  color #123456\n  width var(--old)\n</style>',
    "prose.mdx": '# Hi, it\'s here\n\n{/* dsaf-ignore dsaf/hardcoded-color -- legacy brand page, ticket ABC-123 */}\n<b style={{ color: \'#123456\' }}>x</b>\n\n<b className="p-[3px]">x</b> {/* dsaf-ignore dsaf/tailwind-arbitrary -- legacy brand page, ticket ABC-123 */}\n\n<style>{`\n/* dsaf-ignore dsaf/hardcoded-color -- legacy brand page, ticket ABC-123 */\n.a { color: #123456 }\n.b { color: #654321 }\n`}</style>',
    "quotes.svelte": "<b style={'color: #123456'} class={'p-[3px]'} style:color={'#123456'}>x</b>",
    "tags.html": '<b style="color: {% if a %}#111111{% else %}var(--old){% endif %}; width: <%= a ? \'var(--old)\' : \'3px\' %>">x</b>\n<style>\n.a { color: {% if a %}#111111{% else %}#222222{% endif %}; {% if b %}width: var(--old){% endif %} }\n{% if c %}\n.b, .c{{ d }} { margin-left: 3px !important }\n{% endif %}\n</style>',
  };
  // Every file type that both scans read; one of them left out below fails the test.
  const types = new Set([...UI_EXTS].filter((ext) => CODE_EXTS.has(ext)).map((ext) => ext.slice(1)));
  const compared = new Set();
  const root = mkdtempSync(join(tmpdir(), "dsaf-agree-"));
  const seen = { hook: new Set(), check: new Set() };
  const results = [];
  let n = 0;
  const compare = (name, text, from) => {
    const dir = join(root, String(n++));
    mkdirSync(dir);
    compared.add(extname(name).slice(1));
    const file = join(dir, name);
    writeFileSync(file, text);
    const options = { tier: "all", profile: "strict", config: { path: join(root, "dsaf.config.json"), rules: {}, customRules } };
    const places = (...scans) => scans.flatMap(({ active, waived }) => [...active, ...waived.map((f) => ({ ...f, isWaived: true }))]);
    const own = checkFile(file, options);
    const found = {
      hook: places(checkFile(file, { ...options, stylesheetCustomRules: true })),
      check: places(scanTarget(file, options).ciFindings, { active: own.active.filter(isCustom), waived: own.waived.filter(isCustom) }),
    };
    for (const scan of ["hook", "check"]) for (const f of found[scan]) seen[scan].add(f.ruleId);
    results.push({ from, found });
  };
  try {
    for (const [name, text] of Object.entries(crafted)) compare(name, text, name);
    for (const rule of readdirSync(HERE)) {
      for (const kind of ["valid", "invalid"]) {
        const dir = join(HERE, rule, kind);
        for (const name of existsSync(dir) ? readdirSync(dir) : []) {
          const ext = extname(name).slice(1);
          if (!types.has(ext)) continue;
          const text = readFileSync(join(dir, name), "utf8");
          const from = `${rule}/${kind}/${name}`;
          compare(name, text, from);
          // The same source in the other forms that readSource() knows, for the rules of both scans.
          if (!/^(?:hardcoded-color|important-override|tailwind-arbitrary|waiver-.*)$/.test(rule)) continue;
          if (/^(?:css|scss|less)$/.test(ext)) compare("a.vue", `<template><b>x</b></template>\n<style${ext === "css" ? "" : ` lang="${ext}"`}>\n${text}\n</style>`, `${from} in a Vue file`);
          if (ext === "css") for (const as of ["pcss", "postcss"]) compare(`a.${as}`, text, `${from} as .${as}`);
          if (ext === "css") compare("a.mdx", `# Hi\n\n<style>{\`\n${text.replace(/[\\`$]/g, "\\$&")}\n\`}</style>`, `${from} in an MDX file`);
          if (ext === "html") compare("a.htm", text, `${from} as .htm`);
          if (ext === "css") compare("a.html", `<b>x</b>\n<style>\n{% if a %}\n${text}\n{% endif %}\n</style>`, `${from} in a template condition`);
          if (ext === "html") compare("a.html", `{% comment %}\n${text}\n{% endcomment %}`, `${from} in a template comment`);
        }
      }
    }
    assert.deepEqual([...types].filter((ext) => !compared.has(ext)), [], "file types without a case");
    const both = [...seen.hook].filter((id) => seen.check.has(id)).sort();
    assert.deepEqual(both, ["custom/declaration", "custom/token", "dsaf/hardcoded-color", "dsaf/important-override", "dsaf/tailwind-arbitrary", "dsaf/waiver-malformed", "dsaf/waiver-reason-weak"]);
    const places = (list) => list.filter((f) => both.includes(f.ruleId)).map((f) => `${f.ruleId}:${f.line}${f.isWaived ? " waived" : ""}`).sort();
    const faults = results.filter(({ found }) => String(places(found.hook)) !== String(places(found.check)));
    assert.deepEqual(faults.map((r) => r.from).sort(), Object.keys(differ).sort(), faults.filter((r) => !differ[r.from]).map((r) => `${r.from}\n  hook  ${places(r.found.hook)}\n  check ${places(r.found.check)}`).join("\n"));
    const at = (name) => places(results.find((r) => r.from === name).found.hook);
    for (const name of ["comments.html", "blocks.vue", "keywords.css"]) assert.deepEqual(at(name), [], name);
    for (const name of ["map.vue", "map.svelte", "map.astro"]) assert.deepEqual(at(name), at("map.less").map((p) => p.replace(/\d+$/, (l) => Number(l) + 2)), name);
    assert.deepEqual(at("prose.mdx").filter((p) => p.startsWith("dsaf/")), ["dsaf/hardcoded-color:10 waived", "dsaf/hardcoded-color:11", "dsaf/hardcoded-color:4 waived", "dsaf/tailwind-arbitrary:6 waived"]);
    assert.deepEqual(at("tags.html"), ["custom/declaration:3", "custom/declaration:3", "custom/declaration:3", "custom/declaration:5", "custom/token:1", "custom/token:3", "dsaf/hardcoded-color:1", "dsaf/hardcoded-color:3", "dsaf/hardcoded-color:3", "dsaf/important-override:5"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
