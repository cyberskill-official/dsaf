#!/usr/bin/env node
// Run dsaf and seven other accessibility tools on the same pages, in the same browser, with one scoring rule.
//   node benchmarks/comparison/run.mjs               run every tool, write results.json and the tables in ../accuracy/COMPARISON.md
//   node benchmarks/comparison/run.mjs --only <tool> re-run one tool and merge it into the existing results.json
//   node benchmarks/comparison/run.mjs --write-md    regenerate the tables from results.json without running anything
//   node benchmarks/comparison/run.mjs --cases       rebuild cases.json (fetches the pinned ACT test cases if needed)
//   node benchmarks/comparison/run.mjs --self-test   check the scoring functions (no browser, no install)
// Needs `npm ci` in this directory and Playwright's Chromium (`npx playwright install chromium`). See README.md.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { arch, cpus, platform, release, tmpdir } from "node:os";
import { delimiter, dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ACT_ASSETS, ACT_COMMIT, ACT_REPO, REPO, dsafVersion, fetchCorpus, isOffline } from "../accuracy/lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FORENSIC = join(REPO, "benchmarks", "accuracy", "forensic");
const CASES = join(HERE, "cases.json");
const RESULTS = join(HERE, "results.json");
const COMPARISON_MD = join(REPO, "benchmarks", "accuracy", "COMPARISON.md");
const MODULES = join(HERE, "node_modules");
const require = createRequire(import.meta.url);
const version = (pkg) => JSON.parse(readFileSync(join(MODULES, pkg, "package.json"), "utf8")).version;

// ---------------------------------------------------------------------------------------------------------------
// Scoring. One rule for every tool: a page is "reported" when the tool emits at least one finding at its
// violation/error level that maps to a WCAG A or AA requirement. Each adapter below sorts a tool's findings into
// `strict` (those) and `loose` (everything else at error or warning level); nothing else is recorded as a report.
// ---------------------------------------------------------------------------------------------------------------

/** axe-core tags that mean "WCAG 2.x level A or AA". Used for axe-core, for axe rules inside dsaf, pa11y and Lighthouse. */
export const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
export const isWcagTagged = (tags) => (tags || []).some((t) => WCAG_TAGS.includes(t));

/** dsaf: Floor and Reflex findings are strict, except axe rules without a WCAG A/AA tag; Finish is loose. needsReview is neither. */
export function classifyDsaf(findings) {
  const out = { strict: new Set(), loose: new Set() };
  for (const f of findings || []) {
    const gating = f.tier === "floor" || f.tier === "reflex";
    const counts = gating && (!String(f.ruleId).startsWith("axe/") || isWcagTagged(f.tags));
    (counts ? out.strict : out.loose).add(f.ruleId);
  }
  return sorted(out);
}

const sorted = (o) => ({ strict: [...o.strict].sort(), loose: [...o.loose].filter((x) => !o.strict.has(x)).sort() });
const bucket = () => ({ strict: new Set(), loose: new Set() });

/**
 * @param {{id: string, set: string, expected: "defect"|"clean"}[]} cases
 * @param {Record<string, {strict: string[], loose: string[], error?: string}>} outcomes by case id
 * @returns {{strict: object, loose: object}} each {overall, sets: {name: counts}}; counts = cases, tp, fp, fn, tn, errors, recall, precision, f1
 */
export function score(cases, outcomes) {
  const variants = { strict: (o) => o.strict.length > 0, loose: (o) => o.strict.length + o.loose.length > 0 };
  const result = {};
  for (const [name, reported] of Object.entries(variants)) {
    const tally = (list) => {
      const t = { cases: list.length, tp: 0, fp: 0, fn: 0, tn: 0, errors: 0 };
      for (const c of list) {
        const o = outcomes[c.id];
        if (!o || o.error) {
          t.errors++; // a page the tool could not process is counted apart, never as a hit or a miss
          continue;
        }
        const hit = reported(o);
        t[c.expected === "defect" ? (hit ? "tp" : "fn") : hit ? "fp" : "tn"]++;
      }
      const ratio = (a, b) => (b === 0 ? null : +(a / b).toFixed(3));
      t.recall = ratio(t.tp, t.tp + t.fn);
      t.precision = ratio(t.tp, t.tp + t.fp);
      t.f1 = ratio(2 * t.tp, 2 * t.tp + t.fp + t.fn);
      return t;
    };
    const sets = {};
    for (const s of [...new Set(cases.map((c) => c.set))]) sets[s] = tally(cases.filter((c) => c.set === s));
    result[name] = { overall: tally(cases), sets };
  }
  return result;
}

function selfTest() {
  const cases = [
    { id: "d1", set: "a", expected: "defect" },
    { id: "d2", set: "a", expected: "defect" },
    { id: "d3", set: "b", expected: "defect" },
    { id: "c1", set: "a", expected: "clean" },
    { id: "c2", set: "b", expected: "clean" },
    { id: "c3", set: "b", expected: "clean" },
  ];
  const outcomes = {
    d1: { strict: ["x"], loose: [] }, // found
    d2: { strict: [], loose: ["advice"] }, // found only under the loose rule
    d3: { strict: [], loose: [] }, // missed
    c1: { strict: ["x"], loose: [] }, // false report
    c2: { strict: [], loose: ["advice"] }, // false report only under the loose rule
    c3: { strict: [], loose: [], error: "timeout" }, // not scored
  };
  const s = score(cases, outcomes);
  assert.deepEqual(s.strict.overall, { cases: 6, tp: 1, fp: 1, fn: 2, tn: 1, errors: 1, recall: 0.333, precision: 0.5, f1: 0.4 });
  assert.deepEqual(s.loose.overall, { cases: 6, tp: 2, fp: 2, fn: 1, tn: 0, errors: 1, recall: 0.667, precision: 0.5, f1: 0.571 });
  assert.deepEqual(s.strict.sets.a, { cases: 3, tp: 1, fp: 1, fn: 1, tn: 0, errors: 0, recall: 0.5, precision: 0.5, f1: 0.5 });
  assert.equal(s.strict.sets.b.precision, null, "no report in a set gives no precision, not 0 or 1");
  assert.equal(score(cases, {}).strict.overall.errors, 6, "a missing outcome is an error, not a clean pass");

  assert.equal(isWcagTagged(["cat.color", "wcag2aa", "wcag143"]), true);
  assert.equal(isWcagTagged(["cat.semantics", "best-practice"]), false);
  assert.equal(isWcagTagged(["wcag2aaa"]), false);
  assert.deepEqual(
    classifyDsaf([
      { ruleId: "dsaf/runtime-contrast", tier: "floor" },
      { ruleId: "dsaf/runtime-target-size", tier: "reflex" },
      { ruleId: "dsaf/craft-x", tier: "finish" },
      { ruleId: "axe/region", tier: "reflex", tags: ["best-practice"] },
      { ruleId: "axe/button-name", tier: "floor", tags: ["wcag2a"] },
    ]),
    { strict: ["axe/button-name", "dsaf/runtime-contrast", "dsaf/runtime-target-size"], loose: ["axe/region", "dsaf/craft-x"] },
  );
  assert.deepEqual(classifyDsaf([]), { strict: [], loose: [] });

  const md = replaceBlock("a\n<!-- generated:t:begin -->\nold\n<!-- generated:t:end -->\nz\n", "t", "new");
  assert.equal(md, "a\n<!-- generated:t:begin -->\nnew\n<!-- generated:t:end -->\nz\n");
  assert.throws(() => replaceBlock("no markers", "t", "new"));
  console.log("comparison self-test passed");
}

// ---------------------------------------------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------------------------------------------

// ACT rules about rendered HTML that mainstream tools implement. Fixed before any tool was run.
const ACT_RULES = ["23a2a8", "2779a5", "4e8ab6", "59796f", "5f99a7", "6a7281", "97a4e1", "b5c3f8", "bf051a", "c487ae", "cae760", "e086e5"];
const ACT_PER_OUTCOME = 2;

function buildCases() {
  const { cases: labels } = JSON.parse(readFileSync(join(FORENSIC, "labels.json"), "utf8"));
  const forensic = (source, set, origin) =>
    labels
      .filter((c) => c.source === source && (set === "forensic" || c.expected === "clean"))
      .map((c) => ({ id: c.path, set, path: `benchmarks/accuracy/forensic/${c.path}`, expected: c.expected === "clean" ? "clean" : "defect", origin }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
  const act = JSON.parse(readFileSync(join(fetchCorpus(), ACT_ASSETS, "testcases.json"), "utf8")).testcases;
  const sample = ACT_RULES.flatMap((rule) =>
    ["failed", "passed"].flatMap((expected) =>
      act
        .filter((t) => t.ruleId === rule && t.expected === expected && t.relativePath.endsWith(".html"))
        .sort((a, b) => (a.testcaseId < b.testcaseId ? -1 : 1))
        .slice(0, ACT_PER_OUTCOME)
        .map((t) => ({ id: `act/${rule}/${t.testcaseId}`, set: "act", source: t.url, expected: expected === "failed" ? "defect" : "clean", origin: "W3C ACT rules test cases", actRule: rule, actRuleName: t.ruleName, actCase: t.testcaseId, actTitle: t.testcaseTitle })),
    ),
  );
  const doc = {
    note: "Generated by `node benchmarks/comparison/run.mjs --cases`. forensic and controls pages are vendored under benchmarks/accuracy/forensic/ with labels from labels.json. act pages are downloaded at run time and not vendored.",
    act: { repo: ACT_REPO, commit: ACT_COMMIT, rules: ACT_RULES, perRule: `first ${ACT_PER_OUTCOME} failed and first ${ACT_PER_OUTCOME} passed cases by sorted test case id` },
    cases: [
      ...forensic("pkg2", "forensic", "third-party benchmark package 2 (pkg2)"),
      ...sample,
      ...forensic("pkg1", "controls", "third-party benchmark package 1 (pkg1), clean pages only"),
    ],
  };
  writeFileSync(CASES, JSON.stringify(doc, null, 2) + "\n");
  console.log(`Wrote cases.json: ${doc.cases.length} cases`);
}

const readCases = () => JSON.parse(readFileSync(CASES, "utf8")).cases;

/** Static server on 127.0.0.1: /forensic/* is the vendored forensic directory; /WAI/* is the ACT cache, at the path the cases have on w3.org, so the images and frames they reference resolve. */
async function serve() {
  const roots = { forensic: FORENSIC, WAI: fetchCorpus() };
  const types = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };
  const server = createServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url || "/", "http://x").pathname);
    } catch {
      res.writeHead(400, { "content-type": "text/plain" }).end("bad request");
      return;
    }
    const [, root, ...rest] = pathname.split("/");
    const base = Object.hasOwn(roots, root) ? roots[root] : null;
    const file = base && normalize(join(base, ...rest));
    if (!file || !file.startsWith(base + sep) || !existsSync(file)) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    try {
      const baseReal = realpathSync(base);
      const fileReal = realpathSync(file);
      if (!fileReal.startsWith(baseReal + sep) || !statSync(fileReal).isFile()) {
        res.writeHead(404, { "content-type": "text/plain" }).end("not found");
        return;
      }
      res.writeHead(200, { "content-type": types[extname(fileReal).toLowerCase()] || "application/octet-stream" }).end(readFileSync(fileReal));
    } catch {
      res.writeHead(500, { "content-type": "text/plain" }).end("read error");
    }
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const url = (c) => (c.set === "act" ? `${origin}/WAI/${ACT_ASSETS}/testcases/${c.actRule}/${c.actCase}.html` : `${origin}/forensic/${c.id}`);
  return { url, close: () => new Promise((ok) => server.close(ok)) };
}

// ---------------------------------------------------------------------------------------------------------------
// Tools. Each adapter gets (cases, ctx) and returns {version, detail?, outcomes}; ctx.each runs a page function over
// the cases one at a time and turns a throw on one page into {error} for that page. An adapter that throws before
// that (cannot load, cannot start) makes the tool "not run".
// ---------------------------------------------------------------------------------------------------------------

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        p.kill("SIGTERM");
        const k = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, 3000);
        if (typeof k.unref === "function") k.unref();
      } catch {}
    }, 180_000);
    if (typeof timer.unref === "function") timer.unref();
    p.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    p.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, timedOut, out, err });
    });
  });
}

const axeTags = () => new Map(require("axe-core").getRules().map((r) => [r.ruleId, r.tags]));

const TOOLS = {
  dsaf: {
    name: "dsaf",
    async run(cases, ctx) {
      const env = { ...process.env, DSAF_NO_UPDATE_CHECK: "1", NODE_PATH: [MODULES, process.env.NODE_PATH].filter(Boolean).join(delimiter) };
      const review = {};
      const outcomes = await ctx.each(cases, async (c, url) => {
        // Same flags as benchmarks/accuracy/run-forensic-runtime.mjs.
        const r = await run(process.execPath, [join(REPO, "bin", "dsaf.mjs"), "runtime", url, "--json", "--profile", "strict"], { env, cwd: tmpdir() });
        if (r.status !== 0 && r.status !== 1) {
          throw new Error(`dsaf runtime exited ${r.timedOut ? "timeout" : String(r.status)}: ${(r.err || r.out || "").trim().split("\n").pop()}`);
        }
        let j;
        try {
          j = JSON.parse(r.out);
        } catch {
          throw new Error(`exit ${r.status} without JSON: ${(r.err || "").trim().split("\n").pop()}`);
        }
        if (!j || j.schema !== "dsaf-runtime/2") {
          throw new Error(`unexpected dsaf runtime schema '${j?.schema || "none"}'`);
        }
        if (j.axeLoaded !== true) throw new Error("dsaf ran without axe-core");
        review[c.id] = [...new Set((j.needsReview || []).map((f) => f.ruleId))].sort();
        return classifyDsaf(j.findings);
      });
      for (const [id, o] of Object.entries(outcomes)) if (review[id]?.length) o.needsReview = review[id];
      return { version: dsafVersion(), detail: `this checkout, \`dsaf runtime <url> --json --profile strict\`, with axe-core ${version("axe-core")}`, outcomes };
    },
  },

  "axe-core": {
    name: "axe-core",
    async run(cases, ctx) {
      const { source } = require("axe-core");
      const page = await ctx.page();
      const outcomes = await ctx.each(cases, async (c, url) => {
        await page.goto(url, { waitUntil: "load" });
        await page.evaluate(source);
        const violations = await page.evaluate(() => window.axe.run().then((r) => r.violations.map((v) => ({ id: v.id, tags: v.tags }))));
        const o = bucket();
        for (const v of violations) (isWcagTagged(v.tags) ? o.strict : o.loose).add(v.id);
        return sorted(o);
      });
      return { version: version("axe-core"), detail: "default rule set, `violations` only", outcomes };
    },
  },

  pa11y: {
    name: "pa11y",
    async run(cases, ctx) {
      const pa11y = require("pa11y");
      const tags = axeTags();
      const puppeteer = createRequire(require.resolve("pa11y")).call(null, "puppeteer");
      const browser = await puppeteer.launch({ executablePath: ctx.chrome, headless: true });
      try {
        const outcomes = await ctx.each(cases, async (c, url) => {
          const res = await pa11y(url, { browser, standard: "WCAG2AA", runners: ["htmlcs", "axe"], includeWarnings: true, timeout: 60_000 });
          const o = bucket();
          for (const i of res.issues) {
            // HTML_CodeSniffer codes are WCAG techniques; an axe code is a rule id and needs the tag filter.
            const wcag = i.runner === "htmlcs" || isWcagTagged(tags.get(i.code));
            (i.type === "error" && wcag ? o.strict : o.loose).add(`${i.runner}:${i.code}`);
          }
          return sorted(o);
        });
        return { version: version("pa11y"), detail: "standard WCAG2AA, runners htmlcs and axe", outcomes };
      } finally {
        await browser.close();
      }
    },
  },

  htmlcs: {
    name: "HTML_CodeSniffer",
    async run(cases, ctx) {
      const script = join(MODULES, "html_codesniffer", "build", "HTMLCS.js");
      const page = await ctx.page();
      const outcomes = await ctx.each(cases, async (c, url) => {
        await page.goto(url, { waitUntil: "load" });
        await page.addScriptTag({ path: script });
        const messages = await page.evaluate(() => new Promise((ok) => window.HTMLCS.process("WCAG2AA", document, () => ok(window.HTMLCS.getMessages().map((m) => ({ type: m.type, code: m.code }))))));
        const o = bucket();
        for (const m of messages) if (m.type === 1 || m.type === 2) (m.type === 1 ? o.strict : o.loose).add(m.code); // 1 error, 2 warning, 3 notice
        return sorted(o);
      });
      return { version: version("html_codesniffer"), detail: "standard WCAG2AA", outcomes };
    },
  },

  // `potentialviolation` includes manual review checks and `recommendation` includes advisory checks; both land in `loose`.
  ibm: {
    name: "IBM accessibility-checker",
    async run(cases, ctx) {
      const checker = require("accessibility-checker");
      const out = mkdtempSync(join(tmpdir(), "dsaf-comparison-ibm-"));
      const cwd = process.cwd();
      process.chdir(out); // the checker writes its own reports under the working directory
      try {
        await checker.setConfig({ ruleArchive: IBM_ARCHIVE, policies: ["WCAG_2_2"], failLevels: ["violation"], reportLevels: ["violation", "potentialviolation", "recommendation", "potentialrecommendation"], outputFormat: ["disable"], outputFolder: out, cacheFolder: join(out, "cache") });
        const page = await ctx.page();
        const outcomes = await ctx.each(cases, async (c, url) => {
          await page.goto(url, { waitUntil: "load" });
          const { report } = await checker.getCompliance(page, c.id.replace(/[^a-z0-9]+/gi, "-"));
          const o = bucket();
          for (const r of report.results) {
            if (r.level === "violation") o.strict.add(r.ruleId);
            else if (r.level === "potentialviolation" || r.level === "recommendation") o.loose.add(r.ruleId);
          }
          return sorted(o);
        });
        return { version: version("accessibility-checker"), detail: `policy WCAG_2_2, rule archive ${IBM_ARCHIVE}`, outcomes };
      } finally {
        await checker.close().catch(() => {});
        process.chdir(cwd);
        rmSync(out, { recursive: true, force: true });
      }
    },
  },

  qualweb: {
    name: "QualWeb",
    async run(cases, ctx) {
      const { QualWeb } = require("@qualweb/core");
      const { ACTRules } = require("@qualweb/act-rules");
      const { WCAGTechniques } = require("@qualweb/wcag-techniques");
      const { BestPractices } = require("@qualweb/best-practices");
      const qw = new QualWeb();
      await qw.start({ maxConcurrency: 1, timeout: 60_000 }, { executablePath: ctx.chrome, headless: true });
      try {
        const outcomes = await ctx.each(cases, async (c, url) => {
          const reports = await qw.evaluate({ url, modules: [new ACTRules({ levels: ["A", "AA"] }), new WCAGTechniques({ levels: ["A", "AA"] }), new BestPractices({})] });
          const report = reports[url];
          if (!report?.modules) throw new Error("no report");
          const o = bucket();
          // Only the ACT rules module is strict. A failed WCAG technique (for example "no skip link", G1) means one
          // sufficient technique is absent, which is not a failure of the criterion; those and best practices are loose.
          // Both unmapped/technique failures and `warning` outcomes (potential failures needing confirmation) go to `loose`.
          for (const [name, mod] of Object.entries(report.modules)) {
            for (const [code, a] of Object.entries(mod.assertions || {})) {
              const outcome = a.metadata?.outcome;
              const aa = (a.metadata?.["success-criteria"] || []).some((sc) => sc.level === "A" || sc.level === "AA");
              if (outcome === "failed" && aa && name === "act-rules") o.strict.add(code);
              else if (outcome === "failed") o.loose.add(code);
              else if (outcome === "warning") o.loose.add(`${code} (warning)`);
            }
          }
          return sorted(o);
        });
        return { version: version("@qualweb/core"), detail: `act-rules ${version("@qualweb/act-rules")}, wcag-techniques ${version("@qualweb/wcag-techniques")}, best-practices ${version("@qualweb/best-practices")}`, outcomes };
      } finally {
        await qw.stop();
      }
    },
  },

  alfa: {
    name: "Siteimprove Alfa",
    async run(cases, ctx) {
      const { Scraper } = await import("@siteimprove/alfa-scraper");
      const { Audit, Outcome } = await import("@siteimprove/alfa-act");
      const rules = (await import("@siteimprove/alfa-rules")).default;
      const puppeteer = createRequire(require.resolve("@siteimprove/alfa-scraper")).call(null, "puppeteer");
      const scraper = await Scraper.of(puppeteer.launch({ executablePath: ctx.chrome, headless: true }));
      try {
        const outcomes = await ctx.each(cases, async (c, url) => {
          const scraped = await scraper.scrape(url);
          if (!scraped.isOk()) throw new Error(String(scraped.getErr()));
          const o = bucket();
          for (const outcome of await Audit.of(scraped.get(), rules).evaluate()) {
            if (!Outcome.isFailed(outcome)) continue;
            // A WCAG criterion requirement carries `level`: pairs of [level, WCAG versions]. Techniques and best practices carry none.
            const aa = [...outcome.rule.requirements].some((r) => r.level && [...r.level].some(([l]) => l === "A" || l === "AA"));
            (aa ? o.strict : o.loose).add(outcome.rule.uri.split("/").pop());
          }
          return sorted(o);
        });
        return { version: version("@siteimprove/alfa-rules"), detail: `alfa-rules, all rules, alfa-scraper ${version("@siteimprove/alfa-scraper")}`, outcomes };
      } finally {
        await scraper.close();
      }
    },
  },

  lighthouse: {
    name: "Lighthouse (accessibility)",
    async run(cases, ctx) {
      const tags = axeTags();
      const cli = join(MODULES, "lighthouse", "cli", "index.js");
      const outcomes = await ctx.each(cases, async (c, url) => {
        const r = await run(process.execPath, [cli, url, "--only-categories=accessibility", "--output=json", "--quiet", "--chrome-flags=--headless=new"], { env: { ...process.env, CHROME_PATH: ctx.chrome }, cwd: tmpdir() });
        let j;
        try {
          j = JSON.parse(r.out);
        } catch {
          throw new Error(`exit ${r.status} without JSON: ${r.err.trim().split("\n").pop()}`);
        }
        if (j.runtimeError) throw new Error(j.runtimeError.code);
        const o = bucket();
        for (const ref of j.categories.accessibility.auditRefs) {
          const a = j.audits[ref.id];
          // Lighthouse accessibility audits are axe rules under the same id; a failed audit has score 0.
          if (a && a.scoreDisplayMode === "binary" && a.score === 0) (isWcagTagged(tags.get(ref.id)) ? o.strict : o.loose).add(ref.id);
        }
        return sorted(o);
      });
      return { version: version("lighthouse"), detail: "CLI, `--only-categories=accessibility`, default (mobile) emulation", outcomes };
    },
  },
};

// The checker's default is "latest", which is fetched at run time and changes; this pins the rule set.
const IBM_ARCHIVE = "13July2026";

// ---------------------------------------------------------------------------------------------------------------
// Run, merge, render
// ---------------------------------------------------------------------------------------------------------------

async function runTools(only) {
  if (only !== undefined && only !== null && !Object.hasOwn(TOOLS, only)) {
    throw new Error(`--only needs one of: ${Object.keys(TOOLS).join(", ")}`);
  }
  if (isOffline() && (!only || only === "ibm")) throw new Error("DSAF_OFFLINE is set and the ibm tool downloads its rule archive. Run without DSAF_OFFLINE, or one other tool with --only.");
  if (!existsSync(join(MODULES, "playwright"))) throw new Error("benchmarks/comparison/node_modules is missing. Run `npm ci` in benchmarks/comparison first.");
  const { chromium } = require("playwright");
  const cases = readCases();
  const server = await serve();
  const browser = await chromium.launch();
  const ctx = {
    chrome: chromium.executablePath(),
    page: () => browser.newPage(),
    async each(list, fn) {
      const outcomes = {};
      for (const c of list) {
        try {
          outcomes[c.id] = await fn(c, server.url(c));
        } catch (e) {
          outcomes[c.id] = { strict: [], loose: [], error: String(e.message || e).split("\n")[0].replaceAll(server.url({ id: "" }).replace("/forensic/", ""), "") };
        }
        process.stderr.write(outcomes[c.id].error ? "x" : outcomes[c.id].strict.length ? "!" : ".");
      }
      process.stderr.write("\n");
      return outcomes;
    },
  };
  const previous = existsSync(RESULTS) ? JSON.parse(readFileSync(RESULTS, "utf8")) : { tools: {} };
  const tools = only && previous?.tools && typeof previous.tools === "object" ? previous.tools : {};
  try {
    for (const [id, tool] of Object.entries(TOOLS)) {
      if (only && id !== only) continue;
      process.stderr.write(`${tool.name}\n`);
      try {
        const r = await tool.run(cases, ctx);
        tools[id] = { name: tool.name, status: "ran", version: r.version, detail: r.detail, scores: score(cases, r.outcomes), outcomes: r.outcomes };
      } catch (e) {
        tools[id] = { name: tool.name, status: "not run", reason: String(e.message || e).split("\n")[0] };
        process.stderr.write(`  not run: ${tools[id].reason}\n`);
      }
    }
    const doc = {
      note: "Generated by benchmarks/comparison/run.mjs. Do not edit by hand.",
      date: new Date().toISOString().slice(0, 10),
      machine: { os: `${platform()} ${release()}`, arch: arch(), cores: cpus().length, cpu: cpus()[0]?.model, node: process.version },
      browser: `Chromium ${browser.version()} (Playwright ${version("playwright")})`,
      act: { repo: ACT_REPO, commit: ACT_COMMIT },
      scoring: {
        strict: "at least one finding at the tool's violation or error level that maps to a WCAG A or AA requirement",
        loose: "at least one finding at error or warning level, WCAG or not (needs-review, cantTell, incomplete and notice levels never count)",
      },
      cases: cases.map(({ id, set, expected }) => ({ id, set, expected })),
      tools: Object.fromEntries(Object.keys(TOOLS).filter((id) => tools[id]).map((id) => [id, tools[id]])),
    };
    writeFileSync(RESULTS, JSON.stringify(doc, null, 2) + "\n");
    console.log("Wrote benchmarks/comparison/results.json");
  } finally {
    await browser.close();
    await server.close();
  }
}

export function replaceBlock(text, name, body) {
  const begin = `<!-- generated:${name}:begin -->`;
  const end = `<!-- generated:${name}:end -->`;
  const i = text.indexOf(begin);
  const j = text.indexOf(end);
  if (i < 0 || j < i) throw new Error(`COMPARISON.md has no ${begin} ... ${end} block`);
  return text.slice(0, i + begin.length) + "\n" + body + "\n" + text.slice(j);
}

const SET_TITLES = { forensic: "forensic", act: "act", controls: "controls" };

function writeMd() {
  const r = JSON.parse(readFileSync(RESULTS, "utf8"));
  const toolsMap = r.tools && typeof r.tools === "object" ? r.tools : {};
  const cases = Array.isArray(r.cases) ? r.cases : [];
  const toolList = Object.values(toolsMap).filter(Boolean);
  const ran = toolList.filter((t) => t.status === "ran");
  const notRun = toolList.filter((t) => t.status !== "ran");
  if (ran.length === 0) throw new Error("results.json has no completed tool runs");
  const zeroMetric = { cases: 0, tp: 0, fp: 0, fn: 0, tn: 0, errors: 0, recall: null, precision: null, f1: null };
  const metricOf = (t, variant, pick) => pick(t?.scores?.[variant]) || zeroMetric;
  const num = (x) => (x == null ? "n/a" : Number(x).toFixed(3));
  const label = (t) => `${t.name || "unknown"}${t.version ? ` ${t.version}` : ""}`;
  const byF1 = (variant, pick) => [...ran].sort((a, b) => (metricOf(b, variant, pick).f1 ?? -1) - (metricOf(a, variant, pick).f1 ?? -1) || metricOf(a, variant, pick).fp - metricOf(b, variant, pick).fp || (String(a.name) < String(b.name) ? -1 : 1));
  const notRunRows = (cols) => notRun.map((t) => `| ${t.name || "unknown"} | not run: ${t.reason || "unknown"} |${" |".repeat(cols - 2)}`);
  const full = (variant, pick) => {
    const errors = ran.some((t) => metricOf(t, variant, pick).errors > 0);
    return [
      `| Tool | TP | FP | FN | TN |${errors ? " Not scored |" : ""} Recall | Precision | F1 |`,
      `|---|---|---|---|---|${errors ? "---|" : ""}---|---|---|`,
      ...byF1(variant, pick).map((t) => {
        const s = metricOf(t, variant, pick);
        return `| ${label(t)} | ${s.tp} | ${s.fp} | ${s.fn} | ${s.tn} |${errors ? ` ${s.errors} |` : ""} ${num(s.recall)} | ${num(s.precision)} | ${num(s.f1)} |`;
      }),
      ...notRunRows(errors ? 9 : 8),
    ].join("\n");
  };
  const overall = (s) => s?.overall;
  const any = ran[0]?.scores?.strict || { overall: zeroMetric, sets: { forensic: zeroMetric, act: zeroMetric, controls: zeroMetric } };
  const defects = (any.overall?.cases ?? cases.length) - cases.filter((c) => c.expected === "clean").length;
  const clean = (any.overall?.cases ?? cases.length) - defects;
  const machine = r.machine || {};

  const blocks = {
    run: `Run of ${r.date || "unknown"} on ${machine.os || "unknown"} (${machine.arch || "unknown"}, ${machine.cores ?? "?"} cores, ${machine.cpu || "unknown"}), Node ${machine.node || "unknown"}, ${r.browser || "unknown"}. ${any.overall?.cases ?? cases.length} pages: ${defects} with a labelled defect, ${clean} without.`,
    topline: [
      `| Tool | Defects found (of ${defects}) | Reports on clean pages (of ${clean}) | F1 |`,
      "|---|---|---|---|",
      ...byF1("strict", overall).map((t) => {
        const s = metricOf(t, "strict", overall);
        const title = s.errors > 0 ? `${label(t)}, ${s.errors} ${s.errors === 1 ? "page" : "pages"} not scored` : label(t);
        return `| ${title} | ${s.tp} | ${s.fp} | ${num(s.f1)} |`;
      }),
      ...notRunRows(4),
    ].join("\n"),
    overall: full("strict", overall),
    forensic: full("strict", (s) => s?.sets?.[SET_TITLES.forensic]),
    act: full("strict", (s) => s?.sets?.[SET_TITLES.act]),
    controls: ["| Tool | Reports on the " + (any.sets?.controls?.cases ?? 0) + " pages | Rules reported |", "|---|---|---|", ...[...ran].sort((a, b) => metricOf(a, "strict", (s) => s?.sets?.controls).fp - metricOf(b, "strict", (s) => s?.sets?.controls).fp || (String(a.name) < String(b.name) ? -1 : 1)).map((t) => {
      const rules = [...new Set(cases.filter((c) => c.set === "controls").flatMap((c) => t.outcomes?.[c.id]?.strict || []))].sort();
      return `| ${label(t)} | ${metricOf(t, "strict", (s) => s?.sets?.controls).fp} | ${rules.map((x) => "`" + x + "`").join(", ")} |`;
    })].join("\n"),
    loose: [
      "| Tool | Strict: found | Strict: on clean | Strict F1 | Loose: found | Loose: on clean | Loose F1 |",
      "|---|---|---|---|---|---|---|",
      ...byF1("strict", overall).map((t) => {
        const st = metricOf(t, "strict", overall);
        const ls = metricOf(t, "loose", overall);
        return `| ${label(t)} | ${st.tp} | ${st.fp} | ${num(st.f1)} | ${ls.tp} | ${ls.fp} | ${num(ls.f1)} |`;
      }),
    ].join("\n"),
    tools: ["| Tool | Version | How it was run |", "|---|---|---|", ...toolList.map((t) => (t.status === "ran" ? `| ${t.name} | ${t.version || "unknown"} | ${t.detail || ""} |` : `| ${t.name} | not run | ${t.reason || "unknown"} |`))].join("\n"),
  };
  // Sentences with numbers are generated too, so a re-run cannot leave them stale.
  const rank = (pick) => {
    const order = byF1("strict", pick);
    const d = metricOf(toolsMap.dsaf, "strict", pick);
    const place = order.filter((t) => (metricOf(t, "strict", pick).f1 ?? -1) > (d.f1 ?? -1)).length + 1;
    const other = order.find((t) => t !== toolsMap.dsaf && (place === 1 || (metricOf(t, "strict", pick).f1 ?? -1) > (d.f1 ?? -1)));
    const o = metricOf(other, "strict", pick);
    const tail = other
      ? `${place === 1 ? "Next" : "First"} is ${other.name} with ${num(o.f1)} (${o.tp} found, ${o.fp} on clean pages${o.errors ? `, ${o.errors} pages not scored` : ""}).`
      : "";
    return { d, place, text: `${place === 1 ? "the highest" : `place ${place} of ${order.length} by`} F1, ${num(d.f1)} (${d.tp} of ${d.tp + d.fn} defects found, reports on ${d.fp} of ${d.fp + d.tn} clean pages).${tail ? " " + tail : ""}` };
  };
  const fewest = Math.min(...ran.map((t) => metricOf(t, "strict", overall).fp));
  const cleanest = ran.filter((t) => metricOf(t, "strict", overall).fp === fewest);
  const d = toolsMap.dsaf;
  const only = (rule) => cases.filter((c) => d?.outcomes?.[c.id]?.strict?.length === 1 && d.outcomes[c.id].strict[0] === rule);
  const contrast = only("dsaf/runtime-contrast");
  const unscored = ran.filter((t) => metricOf(t, "strict", overall).errors > 0);
  const qw = toolsMap.qualweb?.outcomes;
  const dFp = metricOf(d, "strict", overall).fp;
  blocks.summary = toolsMap.dsaf?.status === "ran"
    ? [
        `- On all ${any.overall?.cases ?? cases.length} pages dsaf has ${rank(overall).text}`,
        `- On the ${any.sets?.forensic?.cases ?? 0} forensic pages dsaf has ${rank((s) => s?.sets?.forensic).text}`,
        `- On the ${any.sets?.act?.cases ?? 0} ACT pages dsaf has ${rank((s) => s?.sets?.act).text}`,
        `- Fewest reports on the ${clean} clean pages: ${cleanest.map((t) => t.name).join(", ")} with ${fewest}. dsaf reports on ${dFp}.`,
      ].join("\n")
    : `- Fewest reports on the ${clean} clean pages: ${cleanest.map((t) => t.name).join(", ")} with ${fewest}.`;
  const ids = (list) => list.map((c) => "`" + c.id + "`").join(", ");
  const withContrast = cases.filter((c) => d?.outcomes?.[c.id]?.strict?.includes("dsaf/runtime-contrast"));
  const qwAlt = (expected) => cases.filter((c) => c.expected === expected && [...(qw?.[c.id]?.strict || []), ...(qw?.[c.id]?.loose || [])].some((x) => /^QW-(ACT-R|WCAG-T)\d+$/.test(x))).length;
  const axe = toolsMap["axe-core"]?.outcomes;
  const actClean = cases.filter((c) => c.set === "act" && c.expected === "clean");
  const lhAct = metricOf(toolsMap.lighthouse, "strict", (s) => s?.sets?.act);
  const actTotal = cases.filter((c) => c.set === "act").length;
  blocks.notes = [
    ...(toolsMap.dsaf?.status === "ran" ? [`- dsaf: \`dsaf/runtime-contrast\` is among the counted rules on ${withContrast.length} pages${withContrast.length ? " (" + ids(withContrast) + ")" : ""} and is the only counted rule on ${contrast.length}${contrast.length ? " (" + ids(contrast) + ")" : ""}.`] : []),
    ...unscored.map((t) => `- ${t.name}: ${metricOf(t, "strict", overall).errors} page(s) not scored because the tool failed on them (${[...new Set(Object.values(t.outcomes || {}).filter((o) => o?.error).map((o) => o.error.replace(/^.*?: /, "")))].join("; ")}).`),
    ...(toolsMap.lighthouse?.status === "ran" && lhAct.errors > 0 ? [`- Lighthouse ACT denominator: ${lhAct.tp + lhAct.fp + lhAct.fn + lhAct.tn} of ${actTotal} ACT pages were scored (${lhAct.errors} skipped due to NO_FCP on non-painting snippets).`] : []),
    `- Loose adapter buckets include IBM \`potentialviolation\` and \`recommendation\` findings, plus QualWeb failed techniques and \`warning\` outcomes (potential failures needing confirmation).`,
    ...(qw ? [`- QualWeb: counting failed WCAG techniques (\`QW-WCAG-T*\`) as well as failed ACT rules would make it report on ${qwAlt("defect")} of ${defects} pages with a defect and ${qwAlt("clean")} of ${clean} clean pages.`] : []),
    ...(axe ? [`- ACT pages labelled clean on which axe-core reports \`html-has-lang\` or \`document-title\`: ${actClean.filter((c) => axe[c.id]?.strict?.some((x) => x === "html-has-lang" || x === "document-title")).length} of ${actClean.length}.`] : []),
  ].join("\n");
  let md = readFileSync(COMPARISON_MD, "utf8");
  for (const [name, body] of Object.entries(blocks)) md = replaceBlock(md, name, body);
  writeFileSync(COMPARISON_MD, md);
  console.log("Wrote the generated tables in benchmarks/accuracy/COMPARISON.md");
}

function parseCliArgs(argv) {
  let mode = "run";
  let only = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      return { mode: "help", only: null };
    } else if (a === "--self-test" || a === "--cases" || a === "--write-md") {
      if (mode !== "run" || only !== null) throw new Error(`Conflicting flag: ${a}`);
      mode = a.slice(2);
    } else if (a === "--only") {
      if (mode !== "run" || only !== null) throw new Error("Duplicate or conflicting --only flag");
      const next = argv[++i];
      if (!next || next.startsWith("-")) throw new Error(`--only requires one of: ${Object.keys(TOOLS).join(", ")}`);
      if (!Object.hasOwn(TOOLS, next)) throw new Error(`--only needs one of: ${Object.keys(TOOLS).join(", ")}`);
      only = next;
    } else {
      throw new Error(`Unknown CLI argument: ${a}`);
    }
  }
  return { mode, only };
}

const isEntrypoint = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }

  if (parsed.mode === "help") {
    console.log(
      [
        "DSAF Benchmark Comparison Runner",
        "Usage: node benchmarks/comparison/run.mjs [--only <tool>] [--cases] [--write-md] [--self-test] [--help|-h]",
        `Tools: ${Object.keys(TOOLS).join(", ")}`,
      ].join("\n")
    );
    process.exit(0);
  } else if (parsed.mode === "self-test") selfTest();
  else if (parsed.mode === "cases") buildCases();
  else if (parsed.mode === "write-md") writeMd();
  else {
    await runTools(parsed.only);
    writeMd();
  }
}
