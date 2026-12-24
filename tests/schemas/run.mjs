#!/usr/bin/env node
/**
 * Published JSON Schemas vs real output (roadmap A8). Run: node --test tests/schemas/run.mjs
 *
 * Every case in `cases.mjs` runs its command on a temp copy of `fixture/` with SOURCE_DATE_EPOCH set and the output is
 * validated against `schemas/<name>.schema.json`. The same cases run a second time with another repo laid over the
 * fixture, so a schema is checked against more than one shape of output. Cases marked `golden` are also compared with
 * `golden/<case>.json` (paths, temp dir and package version masked).
 *
 *   UPDATE_GOLDEN=1      rewrite the golden files instead of comparing
 *   DSAF_SCHEMA_SLOW=1   also run the slow cases (`dsaf integrity --json` re-runs every self-test; `npm test` already
 *                        validates that report against its schema, in scripts/verify-repo.mjs)
 *   NODE_PATH=...        if `playwright` resolves, the browser cases run; if `ajv` resolves, every output is cross-checked with it
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { discoverChromeFallbackPaths } from "../../skill/scripts/audit-runtime.mjs";
import { DSAF_VERSION } from "../../skill/scripts/version.mjs";
import { FIX_PAGES, compareFixedPage } from "../rules/fix-browser.mjs";
import { CASES, REPO_ROOT, makeMinimalWorkspace, makeWorkspace, normalise, runCase } from "./cases.mjs";
import { validate, validateSchemaSubset } from "./validate.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA_DIR = join(REPO_ROOT, "schemas");
const require = createRequire(join(REPO_ROOT, "package.json"));
const optional = (id) => {
  try {
    return require(id);
  } catch {
    return null;
  }
};
const hasPlaywright = Boolean(optional("playwright") || optional("@playwright/test"));
if (process.env.DSAF_REQUIRE_PLAYWRIGHT === "1") {
  assert.ok(hasPlaywright, "DSAF_REQUIRE_PLAYWRIGHT=1 is set, but playwright could not be resolved (check NODE_PATH).");
}
const Ajv = optional("ajv/dist/2020");
if (process.env.DSAF_REQUIRE_AJV === "1") {
  assert.ok(Ajv, "DSAF_REQUIRE_AJV=1 is set, but ajv/dist/2020 could not be resolved (check NODE_PATH).");
}
const ajv = Ajv ? new (Ajv.default || Ajv)({ strict: true, allowUnionTypes: true, allErrors: true }) : null;

const schemaFiles = readdirSync(SCHEMA_DIR).filter((f) => f.endsWith(".schema.json")).sort();
const schemas = Object.fromEntries(schemaFiles.map((f) => [f.replace(/\.schema\.json$/, ""), JSON.parse(readFileSync(join(SCHEMA_DIR, f), "utf8"))]));

function check(name, json) {
  const schema = schemas[name];
  assert.ok(schema, `schemas/${name}.schema.json is missing`);
  assert.deepEqual(validate(json, schema).slice(0, 20), [], `output does not match schemas/${name}.schema.json`);
  if (ajv) {
    const fn = ajv.getSchema(schema.$id) || ajv.compile(schema);
    assert.ok(fn(json), `ajv disagrees with tests/schemas/validate.mjs: ${JSON.stringify((fn.errors || []).slice(0, 5))}`);
  }
}

// Not a schema, but the suite that has a browser in CI.
test("dsaf fix changes on a page only what docs/getting-started.md says", { skip: hasPlaywright ? false : "Playwright is not resolvable (set NODE_PATH)" }, async () => {
  const { chromium } = optional("playwright") || optional("@playwright/test");
  const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { executablePath: discoverChromeFallbackPaths()[0] });
  try {
    const page = await browser.newPage();
    for (const [css, isEdited] of FIX_PAGES) {
      const { edited, differences } = await compareFixedPage(page, css);
      assert.deepEqual({ edited, differences }, { edited: isEdited, differences: [] }, css);
    }
  } finally {
    await browser.close();
  }
});

const workspaces = [];
after(() => workspaces.forEach((w) => w.ws.cleanup()));
try {
  workspaces.push({ label: "fixture", ws: makeWorkspace(), golden: true });
  workspaces.push({ label: "fixture + mode-s-ds", ws: makeWorkspace(join(REPO_ROOT, "fixtures/synthetic/mode-s-ds")), golden: false });
} catch (err) {
  workspaces.forEach((w) => w.ws.cleanup());
  throw err;
}

for (const { label, ws, golden } of workspaces) {
  for (const c of CASES) {
    const skip = c.slow && !process.env.DSAF_SCHEMA_SLOW ? "slow: set DSAF_SCHEMA_SLOW=1" : c.browser && !hasPlaywright ? "Playwright is not resolvable (set NODE_PATH)" : c.browser && !golden ? "browser cases run once" : c.slow && !golden ? "slow cases run once" : false;
    test(`${c.name} matches ${c.schema} (${label})`, { skip }, () => {
      const { json, text } = runCase(c, ws);
      check(c.schema, json);
      if (c.expect) assert.ok(c.expect(json), `${c.name}: the output lacks the fields this case exists for`);
      // ponytail: goldens hold POSIX paths, so they are compared on POSIX only; normalise separators if Windows goldens are ever wanted.
      if (!c.golden || !golden || process.platform === "win32") return;
      const file = join(HERE, "golden", `${c.name}.json`);
      const actual = normalise(text, ws.tmp);
      if (process.env.UPDATE_GOLDEN) return writeFileSync(file, actual);
      assert.ok(existsSync(file), `missing golden ${c.name}.json (run with UPDATE_GOLDEN=1)`);
      assert.equal(actual, readFileSync(file, "utf8"), `output differs from tests/schemas/golden/${c.name}.json (intended? run with UPDATE_GOLDEN=1)`);
    });
  }
}

test("MCP tool results match the schema they name, also when lists are cut", () => {
  const repo = join(workspaces[0].ws.tmp, "repo");
  assert.ok(existsSync(repo), repo);
  const tools = ["dsaf_recon", "dsaf_audit", "dsaf_tokens", "dsaf_adoption", "dsaf_design_md", "dsaf_hook_check", "dsaf_personas", "dsaf_ds_manifest", "dsaf_rules_for", "dsaf_doctor"];
  const cut = new Set(["dsaf_audit", "dsaf_tokens", "dsaf_adoption", "dsaf_design_md", "dsaf_hook_check"]);
  const input = tools
    .map((name, id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { target: repo, ...(cut.has(name) ? { maxFindings: 1 } : {}), ...(name === "dsaf_hook_check" ? { tier: "all" } : {}), ...(name === "dsaf_doctor" ? { offline: true } : {}), ...(name === "dsaf_rules_for" ? { paths: ["styles.css"] } : {}) } } }))
    .map((r) => `${JSON.stringify(r)}\n`)
    .join("");
  const res = spawnSync(process.execPath, [join(REPO_ROOT, "bin/dsaf.mjs"), "mcp"], { cwd: repo, input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const replies = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(replies.length, tools.length, res.stderr);
  for (const { id, result } of replies) {
    assert.equal(result.isError, false, `${tools[id]}: ${result.content[0].text}`);
    const doc = JSON.parse(result.content[0].text);
    check(doc.schema.replace("/", "-"), doc);
    if (tools[id] === "dsaf_hook_check") assert.ok(doc.truncated.lists.findings.total > 1 && doc.findings.length === 1, "the cut list is named");
  }
});

test("every schema is well-formed, inside the validator's subset, and exercised by a case", () => {
  for (const [name, schema] of Object.entries(schemas)) {
    assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema", name);
    assert.equal(schema.$id, `https://cyberskill-official.github.io/dsaf/schemas/${name}.schema.json`, name);
    assert.equal(schema.additionalProperties, true, `${name}: top level must stay open (fields are added within a version)`);
    assert.equal(schema.properties.schema.const, name.replace(/-(\d+)$/, "/$1"), name);
    assert.ok(CASES.some((c) => c.schema === name), `${name}: no case in tests/schemas/cases.mjs`);
    // An object that satisfies nothing: the only complaints may be about the instance, never about an unsupported keyword.
    assert.deepEqual(validateSchemaSubset(schema), [], `${name}: unsupported keyword or unresolved $ref inside schema`);
    if (ajv) assert.ok(ajv.getSchema(schema.$id) || ajv.compile(schema), `${name}: failed ajv Draft 2020-12 schema compilation`);
  }
  const listed = readFileSync(join(REPO_ROOT, "docs/schemas.md"), "utf8");
  for (const f of schemaFiles) assert.ok(listed.includes(f), `docs/schemas.md does not list ${f}`);
});

test("validator rejects what the schemas forbid", () => {
  const s = schemas["dsaf-error-1"];
  const ok = { schema: "dsaf-error/1", error: { code: "internal_error", message: "x", exitCode: 3 }, extra: 1 };
  assert.deepEqual(validate(ok, s), []);
  assert.equal(validate({ ...ok, schema: "dsaf-error/2" }, s).length, 1);
  assert.equal(validate({ ...ok, error: { ...ok.error, code: "oops" } }, s).length, 1);
  assert.equal(validate({ ...ok, error: { code: "internal_error", exitCode: 3 } }, s).length, 1);
  assert.equal(validate({ ...ok, error: "text" }, s).length, 1);
  const sub = { type: "object", properties: { n: { type: "integer", minimum: 0 }, v: { anyOf: [{ type: "string", pattern: "^a" }, { type: "null" }] }, r: { $ref: "#/$defs/t" } }, additionalProperties: false, $defs: { t: { oneOf: [{ const: 1 }, { type: "array", items: { type: "boolean" } }] } } };
  assert.deepEqual(validate({ n: 1, v: "ab", r: [true] }, sub), []);
  assert.equal(validate({ n: -1, v: "b", r: [1], z: 0 }, sub).length, 4);
  assert.equal(validate({}, { format: "date" }).length, 1, "unknown keywords are reported, not ignored");
  assert.ok(validateSchemaSubset({ type: "object", properties: { a: { maxLength: 10 } } }).length > 0, "R12-CI-L5: unknown nested property keyword rejected");
  assert.ok(validateSchemaSubset({ type: "object", $defs: { d: { minLength: 2 } }, properties: { a: { $ref: "#/$defs/d" } } }).length > 0, "R12-CI-L5: unknown $defs keyword rejected");
  assert.ok(validateSchemaSubset({ type: "object", properties: { a: { $ref: "#/$defs/constructor" } } }).length > 0, "R12-CI-L5: Object prototype property must not count as $defs entry");

  // R8-DOC-M3: dsaf-runtime-actions-1 must reject empty states/steps and timeout > 30000
  const actSchema = schemas["dsaf-runtime-actions-1"];
  const actBadEmptyStates = { schema: "dsaf-runtime-actions/1", states: [] };
  const actBadEmptySteps = { schema: "dsaf-runtime-actions/1", states: [{ name: "open", steps: [] }] };
  const actBadTimeout = { schema: "dsaf-runtime-actions/1", states: [{ name: "open", steps: [{ click: "#go", timeout: 30001 }] }] };
  assert.ok(validate(actBadEmptyStates, actSchema).length > 0, "empty states[] must be rejected");
  assert.ok(validate(actBadEmptySteps, actSchema).length > 0, "empty steps[] must be rejected");
  assert.ok(validate(actBadTimeout, actSchema).length > 0, "timeout > 30000 must be rejected");
  if (ajv) {
    const actFn = ajv.getSchema(actSchema.$id) || ajv.compile(actSchema);
    assert.equal(actFn(actBadEmptyStates), false, "ajv must reject empty states[]");
    assert.equal(actFn(actBadEmptySteps), false, "ajv must reject empty steps[]");
    assert.equal(actFn(actBadTimeout), false, "ajv must reject timeout > 30000");
  }

  // I-03: dsaf-recon-1 must distinguish kind:"url" (requiring hostname+note) from kind:"directory" (requiring filesScanned/stack/counts/samples)
  const reconSchema = schemas["dsaf-recon-1"];
  const reconBase = {
    schema: "dsaf-recon/1",
    generated: "2026-01-01T00:00:00.000Z",
    target: "https://example.com/dashboard",
    kind: "url",
    recommendedMode: "P",
    topologyLabel: "Live URL",
    surfaceMode: "operate",
    surfaceModeRationale: "Preliminary hint",
    recommendedDataTier: "T0",
    t2MockRequired: false,
  };
  const reconUrlOk = { ...reconBase, hostname: "example.com", note: "Pair with browser inspection." };
  const reconUrlMissingNote = { ...reconBase, hostname: "example.com" };
  const reconDirMissingFields = { ...reconBase, target: ".", kind: "directory" };
  const reconBadKind = { ...reconUrlOk, kind: "git" };
  assert.deepEqual(validate(reconUrlOk, reconSchema), []);
  assert.ok(validate(reconUrlMissingNote, reconSchema).length > 0, "url recon missing note must be rejected");
  assert.ok(validate(reconDirMissingFields, reconSchema).length > 0, "directory recon missing directory fields must be rejected");
  assert.ok(validate(reconBadKind, reconSchema).length > 0, "unknown recon kind must be rejected");
  if (ajv) {
    const reconFn = ajv.getSchema(reconSchema.$id) || ajv.compile(reconSchema);
    assert.equal(reconFn(reconUrlOk), true);
    assert.equal(reconFn(reconUrlMissingNote), false);
    assert.equal(reconFn(reconDirMissingFields), false);
    assert.equal(reconFn(reconBadKind), false);
  }
});

test("non-happy-path CLI outputs and nullable fields satisfy schemas", () => {
  const minWs = makeMinimalWorkspace();
  try {
    const tokensRes = runCase({ name: "min-tokens", schema: "dsaf-tokens-2", args: ["tokens", "@/repo", "--json"], exit: [0, 1] }, minWs);
    assert.equal(tokensRes.json.dtcg, null);
    assert.equal(tokensRes.json.dtcgModes, null);
    assert.equal(tokensRes.json.drift.tokenCompliancePct, null);
    check("dsaf-tokens-2", tokensRes.json);

    // I-02: dtcg.valueIssues emits invalid_font_weight and invalid_composite
    const tokensIssuesRes = runCase({ name: "min-tokens-value-issues", schema: "dsaf-tokens-2", args: ["tokens", "@/repo-dtcg-invalid", "--json"], exit: [0, 1] }, minWs);
    assert.ok(tokensIssuesRes.json.dtcg?.valueIssues?.some((i) => i.type === "invalid_font_weight"));
    assert.ok(tokensIssuesRes.json.dtcg?.valueIssues?.some((i) => i.type === "invalid_composite"));
    check("dsaf-tokens-2", tokensIssuesRes.json);

    const adoptionRes = runCase({ name: "min-adoption", schema: "dsaf-adoption-1", args: ["adoption", "@/repo", "--json"], exit: [0, 1] }, minWs);
    assert.ok(adoptionRes.json.findings.some((f) => f.ruleId === "dsaf/adoption-low"));
    check("dsaf-adoption-1", adoptionRes.json);

    const auditRes = runCase({ name: "min-audit", schema: "dsaf-audit-1", args: ["audit", "@/repo", "--json"], exit: [0, 1] }, minWs);
    check("dsaf-audit-1", auditRes.json);

    const auditSchemaBRes = runCase({ name: "min-audit-schema-b", schema: "dsaf-audit-1", args: ["audit", "@/repo-schema-b", "--json"], exit: [0, 1] }, minWs);
    check("dsaf-audit-1", auditSchemaBRes.json);

    const doctorRes = runCase({ name: "min-doctor", schema: "dsaf-doctor-1", args: ["doctor", "@/repo", "--offline", "--json"], exit: [0, 1] }, minWs);
    check("dsaf-doctor-1", doctorRes.json);

    const scoreRes = runCase({ name: "min-scorecard", schema: "dsaf-scores-2", args: ["scorecard", "--input", "@/inputs/all-na-scorecard.json", "--json"], exit: [0] }, minWs);
    assert.equal(scoreRes.json.phases.before.total, null);
    check("dsaf-scores-2", scoreRes.json);

    // Round 3 non-happy-path schemas:
    // 1. dsaf-figma-diff-1 without DESIGN.md, with empty figma vars, and 2-vertex --runtime mode
    const figmaEmptyRes = runCase({ name: "min-figma-empty", schema: "dsaf-figma-diff-1", args: ["figma-diff", "--tokens", "@/repo", "--figma", "@/inputs/empty-figma.json", "--json"], exit: [0, 1] }, minWs);
    assert.equal(figmaEmptyRes.json.designMdDrift, undefined);
    assert.equal(figmaEmptyRes.json.summary.triangulationCoveragePct, null);
    check("dsaf-figma-diff-1", figmaEmptyRes.json);

    const figma2VertexRes = runCase({ name: "min-figma-2v", schema: "dsaf-figma-diff-1", args: ["figma-diff", "--tokens", "@/repo", "--runtime", "@/inputs/min-runtime.json", "--json"], exit: [0, 1] }, minWs);
    assert.equal(figma2VertexRes.json.designMdDrift, undefined);
    check("dsaf-figma-diff-1", figma2VertexRes.json);

    // 2. dsaf-update-1 with fresh cache omitting cli.reason
    const updateCacheRes = runCase({ name: "min-update-cached", schema: "dsaf-update-1", args: ["update", "@/repo", "--check", "--offline", "--json"], exit: [0, 1] }, minWs);
    assert.equal(updateCacheRes.json.cli.reason, undefined);
    check("dsaf-update-1", updateCacheRes.json);

    // 3. dsaf-finding-baseline-2 and dsaf-baseline-prune-1 with profile: null (--findings array without profile)
    const baseNullRes = runCase({ name: "min-base-null", schema: "dsaf-finding-baseline-2", args: ["baseline", "write", "@/repo", "--findings", "@/inputs/arr-findings.json", "--out", "@/out/null-base.json", "--json"], exit: [0], read: "@/out/null-base.json" }, minWs);
    assert.equal(baseNullRes.json.profile, null);
    check("dsaf-finding-baseline-2", baseNullRes.json);

    const pruneNullRes = runCase({ name: "min-prune-null", schema: "dsaf-baseline-prune-1", args: ["baseline", "prune", "@/repo", "--finding-baseline", "@/out/null-base.json", "--findings", "@/inputs/arr-findings.json", "--out", "@/out/null-pruned.json", "--json"], exit: [0] }, minWs);
    assert.equal(pruneNullRes.json.baseline.profile, null);
    check("dsaf-baseline-prune-1", pruneNullRes.json);

    // 4. dsaf-design-md-1 plain Schema B with metadata.*: null & dsaf-ds-manifest-1 without DESIGN.md
    const dmSchemaBRes = runCase({ name: "min-dm-b", schema: "dsaf-design-md-1", args: ["design-md", "@/repo-schema-b", "--json"], exit: [0, 1] }, minWs);
    assert.equal(dmSchemaBRes.json.metadata.version, null);
    check("dsaf-design-md-1", dmSchemaBRes.json);

    const manifestEmptyRes = runCase({ name: "min-ds-manifest-empty", schema: "dsaf-ds-manifest-1", args: ["ds-manifest", "@/repo", "--json"], exit: [0] }, minWs);
    assert.equal(manifestEmptyRes.json.designMd.file, null);
    check("dsaf-ds-manifest-1", manifestEmptyRes.json);

    // 5. dsaf-inspect-1 with found: false (element: null) & sparse null typography/colors
    check("dsaf-inspect-1", {
      schema: "dsaf-inspect/1",
      version: DSAF_VERSION,
      selector: ".missing",
      url: "http://127.0.0.1:4173/",
      found: false,
      element: null,
      hints: ["Element not found"],
    });
    check("dsaf-inspect-1", {
      schema: "dsaf-inspect/1",
      version: DSAF_VERSION,
      selector: "div",
      url: "http://127.0.0.1:4173/",
      found: true,
      element: {
        tag: "div",
        id: null,
        role: null,
        accessibleName: "",
        bbox: { left: 0, top: 0, width: 10, height: 10 },
        typography: { fontFamily: null, fontSizePx: null, lineHeightPx: null, fontWeight: null },
        colors: { color: null, backgroundColor: null, wcagContrast: null, apcaLc: null },
        cssCustomProperties: {},
        ariaStates: {},
        focusable: false,
      },
      hints: [],
    });

    check("dsaf-runtime-2", {
      schema: "dsaf-runtime/2",
      browser: "chromium",
      axeLoaded: false,
      cdpAttached: false,
      files: [{
        file: "http://127.0.0.1:4173/",
        sourcePath: null,
        pageErrors: [],
        consoleErrors: [],
        hiddenOverlaysCount: 0,
        storyReadiness: null,
        webVitals: {},
        computedVars: {},
        shell: null,
        interactions: null,
        screenshot: null,
        reducedMotion: null,
        pixelBehind: [],
        disabledAudit: {},
        forcedColors: {},
        wcag22Probes: {},
        modalEscapeStack: {},
        focusPixelDiff: {},
        textSpacingTorture: {},
        zoom200Resilience: {},
        darkLightPatches: {},
        diacriticsAndStates: {},
        zeroJsResilience: null,
        accentArea: null,
        annotatedScreenshot: null,
        craftQuality: {},
        slopScore: {},
        brandDrift: null,
        findings: [],
        checks: [],
        passed: true,
        needsReview: [],
        probeCoverage: [],
      }],
      wiringDiff: null,
      screenshotDiff: null,
      lighthouse: null,
      multiPageConsistency: null,
      brandDrift: null,
      craftQuality: null,
      slopScore: null,
      disabledAudit: null,
      forcedColors: null,
      wcag22Probes: null,
      modalEscapeStack: null,
      forensicResilience: null,
      annotatedScreenshots: [],
      findings: [],
      allPassed: true,
      needsReview: [],
      profile: "wcag22-aa",
      failOn: "floor",
    });

    // R-14: dsaf-runtime/2 with cdpViolated: true leaves the 13 probe objects as null
    check("dsaf-runtime-2", {
      schema: "dsaf-runtime/2",
      browser: "chromium",
      axeLoaded: false,
      cdpAttached: true,
      files: [{
        file: "http://127.0.0.1:4173/",
        sourcePath: null,
        pageErrors: ["dsaf navigation policy: disallowed CDP navigation; probing and screenshots skipped."],
        consoleErrors: [],
        hiddenOverlaysCount: 0,
        storyReadiness: null,
        webVitals: null,
        computedVars: null,
        shell: null,
        interactions: null,
        screenshot: null,
        reducedMotion: null,
        pixelBehind: [],
        disabledAudit: null,
        forcedColors: null,
        wcag22Probes: null,
        modalEscapeStack: null,
        focusPixelDiff: null,
        textSpacingTorture: null,
        zoom200Resilience: null,
        darkLightPatches: null,
        diacriticsAndStates: null,
        zeroJsResilience: null,
        accentArea: null,
        annotatedScreenshot: null,
        craftQuality: null,
        slopScore: null,
        brandDrift: null,
        findings: [],
        checks: [],
        passed: false,
        needsReview: [],
        probeCoverage: [],
      }],
      wiringDiff: null,
      screenshotDiff: null,
      lighthouse: null,
      multiPageConsistency: null,
      brandDrift: null,
      craftQuality: null,
      slopScore: null,
      disabledAudit: null,
      forcedColors: null,
      wcag22Probes: null,
      modalEscapeStack: null,
      forensicResilience: null,
      annotatedScreenshots: [],
      findings: [],
      allPassed: false,
      needsReview: [],
      profile: "wcag22-aa",
      failOn: "floor",
    });

    // Round 4 non-happy-path schemas:
    // 1. dsaf-craft-slop-1 findings without `label` (typography/control-rhythm evaluators)
    const craftNoLabelRes = runCase({ name: "min-craft-nolabel", schema: "dsaf-craft-slop-1", args: ["craft-slop", "@/inputs/craft-slop-nolabel.json", "--json"], exit: [0, 1] }, minWs);
    assert.ok(craftNoLabelRes.json.findings.some((f) => f.label === undefined));
    check("dsaf-craft-slop-1", craftNoLabelRes.json);

    // 2. dsaf-design-md-1 Schema A with nested `tokens.typography` object, scalar/array component entries, and numeric YAML scalars (`weight-*` & component ref)
    const dmNestedTypoRes = runCase({ name: "min-dm-nested-typo", schema: "dsaf-design-md-1", args: ["design-md", "@/repo-schema-a-nested/DESIGN.md", "--json"], exit: [0, 1] }, minWs);
    assert.equal(dmNestedTypoRes.json.tokens.components.button, "Primary CTA");
    assert.equal(Array.isArray(dmNestedTypoRes.json.tokens.components.tags), true);
    assert.equal(typeof dmNestedTypoRes.json.tokens.typography.body, "object");
    assert.equal(typeof dmNestedTypoRes.json.tokens.components["button-primary"]["font-weight"], "number");
    assert.equal(typeof dmNestedTypoRes.json.tokens.flat["typography.weight-regular"], "number");
    check("dsaf-design-md-1", dmNestedTypoRes.json);

    // 3. dsaf-design-md-1 Schema A with YAML sequence top-level token categories coerced to plain objects
    const dmSeqRes = runCase({ name: "min-dm-seq", schema: "dsaf-design-md-1", args: ["design-md", "@/repo-schema-a-seq/DESIGN.md", "--json"], exit: [0, 1] }, minWs);
    assert.equal(Array.isArray(dmSeqRes.json.tokens.colors), false);
    assert.equal(Array.isArray(dmSeqRes.json.tokens.typography), false);
    assert.equal(Array.isArray(dmSeqRes.json.tokens.components), false);
    check("dsaf-design-md-1", dmSeqRes.json);
  } finally {
    minWs.cleanup();
  }
});
