#!/usr/bin/env node
/**
 * Public API smoke test (roadmap E4). Run: node --test tests/api/run.mjs
 * Packs the repo, installs the tarball into an empty project (offline; the package has no dependencies) and imports
 * it by package name: the import must have no side effects and `check` must return a finding.
 * consumer.ts is type-checked against the installed package when TypeScript can be resolved (or DSAF_TSC points at
 * a tsc script), skipped otherwise.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
const work = mkdtempSync(join(tmpdir(), "dsaf-api-"));
const cleanWork = () => {
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {}
};
after(cleanWork);

const npm = (args, cwd) => {
  const fallbackWinCli =
    process.platform === "win32" ? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js") : null;
  const cli = process.env.npm_execpath || (fallbackWinCli && existsSync(fallbackWinCli) ? fallbackWinCli : null);
  const winQuote = (a) => (/[\s"&<>|^%]/.test(a) ? `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"` : a);
  const res = cli && /\.(?:[cm]?js)$/i.test(cli)
    ? spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" })
    : process.platform === "win32"
    ? spawnSync("npm", args.map(winQuote), { cwd, encoding: "utf8", shell: true })
    : spawnSync("npm", args, { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, `npm ${args.join(" ")} failed: ${res.error?.message || res.stderr}`);
};

try {
  npm(["pack", "--pack-destination", work, "--silent"], REPO);
  const tarballName = readdirSync(work).find((n) => n.endsWith(".tgz"));
  var app = join(work, "app");
  mkdirSync(join(app, "src"), { recursive: true });
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "api-consumer", private: true, type: "module" }));
  writeFileSync(join(app, "src", "a.css"), ".a { width: 100vw; }\n");
  writeFileSync(join(app, "src", "a.html"), '<!doctype html>\n<html lang="en"><head><title>t</title></head><body><main><img src="a.png"></main></body></html>\n');
  npm(["install", `../${tarballName}`, "--offline", "--no-audit", "--no-fund", "--silent"], app);
} catch (err) {
  cleanWork();
  throw err;
}

test("import by package name has no side effects and check() returns a finding", () => {
  writeFileSync(
    join(app, "smoke.mjs"),
    `const listeners = () => ["uncaughtException", "unhandledRejection", "exit"].map((e) => process.listenerCount(e)).join();
const before = listeners();
const out = process.stdout.write, err = process.stderr.write;
let writes = 0;
process.stdout.write = process.stderr.write = () => (writes++, true);
const api = await import("@cyberskill/dsaf");
const afterImport = { writes, listeners: listeners() === before, exitCode: process.exitCode ?? null };
const res = api.check("src", { config: null, waivers: null });
const sarif = api.formatSarif(res.ciFindings, { repoRoot: res.target });
const checkWrites = writes;
process.stdout.write = out; process.stderr.write = err;
console.log(JSON.stringify({ afterImport, checkWrites, exports: Object.keys(api).sort(), rules: Object.keys(api.RULE_CATALOG).length,
  meta: Object.keys(api.RULE_METADATA).length, noConfig: api.loadConfig("src"), sameFn: api.check === api.audit,
  profile: res.profile, exitCode: res.ciVerdict.exitCode, analysed: res.files.analysed, sarifResults: sarif.runs[0].results.length,
  findings: res.ciFindings.map((f) => [f.ruleId, f.file, f.line]) }));
`
  );
  const res = spawnSync(process.execPath, ["smoke.mjs"], { cwd: app, encoding: "utf8", env: { ...process.env, DSAF_PROFILE: "" } });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, "");
  const got = JSON.parse(res.stdout);
  assert.deepEqual(got.afterImport, { writes: 0, listeners: true, exitCode: null }, "importing the package must do nothing");
  assert.equal(got.checkWrites, 0, "check() must not print");
  assert.deepEqual(got.exports, ["RULE_CATALOG", "RULE_METADATA", "audit", "check", "formatSarif", "loadConfig"]);
  assert.ok(got.rules > 100 && got.meta === got.rules);
  assert.equal(got.noConfig, null);
  assert.equal(got.sameFn, true);
  assert.equal(got.profile, "wcag22-aa");
  assert.equal(got.exitCode, 1);
  assert.equal(got.analysed, 2);
  assert.ok(got.sarifResults >= 1);
  const has = (rule, file, line) => got.findings.some((f) => f[0] === rule && f[1] === file && f[2] === line);
  assert.ok(has("dsaf/no-100vw", "a.css", 1) && has("dsaf/a11y-image-alt", "a.html", 2), JSON.stringify(got.findings));
});

test("API validates target, options=null, locked profile, jobs/sarifMaxResults, and formatSarif(null)", async () => {
  const prevProfile = process.env.DSAF_PROFILE;
  delete process.env.DSAF_PROFILE;
  try {
    const api = await import(pathToFileURL(join(app, "node_modules/@cyberskill/dsaf/skill/scripts/index.mjs")).href);
    assert.throws(() => api.audit("   "), /non-empty string/);
    assert.throws(() => api.audit(join(app, "no-such-dir")), /not found/i);
    assert.throws(() => api.audit(app, "bad-opts"), /object/);
    const nullOptsRes = api.audit(app, null);
    assert.equal(nullOptsRes.schema, "dsaf-audit/1");
    assert.equal(nullOptsRes.profile, "wcag22-aa");
    assert.throws(() => api.audit(app, { maxFileSize: -5 }), (err) => err instanceof Error && !(err instanceof TypeError));
    assert.throws(() => api.audit(app, { waivers: { entries: [] } }), (err) => err instanceof Error && !(err instanceof TypeError));
    assert.throws(() => api.audit(app, { profile: "bogus" }), /Unknown --profile/);
    assert.throws(() => api.audit(app, { failOn: "bogus" }), /Invalid --fail-on/);
    assert.throws(() => api.audit(app, { jobs: "zero" }), /Invalid --jobs/);
    assert.throws(() => api.audit(app, { sarifMaxResults: -1 }), /Invalid --sarif-max-results/);
    assert.throws(
      () =>
        api.audit(app, {
          profile: "wcag22-aa",
          config: { path: "dsaf.config.json", sources: ["dsaf.config.json"], hash: "000000000000", profile: "strict", rules: {}, ignores: [], locked: ["profile"] },
        }),
      /locked/i
    );
    assert.equal(api.formatSarif(null, null).runs[0].results.length, 0);
    assert.throws(() => api.audit(app, { config: null, waivers: {} }), Error);
    assert.throws(() => api.audit(app, { config: "bad" }), (err) => err instanceof Error && !(err instanceof TypeError));
    assert.doesNotThrow(() => api.audit(app, { config: { rules: {}, ignores: [], locked: [] }, waivers: null }));
    const pathlessIgnores = api.audit(app, { config: { rules: {}, ignores: ["**/*.css"], locked: [] }, waivers: null });
    assert.equal(pathlessIgnores.ciFindings.some((f) => String(f.file || "").endsWith(".css")), false, "config without .path still applies ignores relative to target");
    assert.equal(pathlessIgnores.files.analysed, 1, "config without .path excludes ignored CSS file");
    assert.throws(() => api.audit(app, { config: { profile: "bogus", rules: {}, ignores: [], locked: [] }, waivers: null }), (err) => err instanceof Error && !(err instanceof TypeError));
    assert.throws(() => api.audit(app, { config: { rules: {}, ignores: "**/*.css", locked: [] }, waivers: null }), (err) => err instanceof Error && !(err instanceof TypeError));
    assert.throws(() => api.audit(app, { config: { rules: {}, ignores: [""], locked: [] }, waivers: null }), Error);
    assert.throws(() => api.audit(app, { config: { rules: { "dsaf/no-100vw": "bogus" }, ignores: [], locked: [] }, waivers: null }), Error);
    assert.throws(() => api.audit(app, { config: { rules: {}, ignores: [], locked: [], allowFloorWaivers: "false" }, waivers: null }), Error);
    assert.throws(() => api.audit(app, { config: { rules: {}, ignores: [], locked: ["ruleSet"], ruleSet: "2026.11" }, ruleSet: "2026.12", waivers: null }), /locked/i);
    assert.throws(() => api.audit(app, { config: { rules: {}, ignores: [], locked: ["maxFileSize"], maxFileSize: 50000 }, maxFileBytes: 1000, waivers: null }), /locked/i);
    const scopedPathless = api.audit(app, { scope: "src", config: { rules: {}, ignores: ["src/**/*.css"], locked: [] }, waivers: null });
    assert.equal(scopedPathless.ciFindings.some((f) => String(f.file || "").endsWith(".css")), false, "R7-ENG-H2: pathless config.ignores + scope resolves relative to target root");
    assert.equal(scopedPathless.files.analysed, 1, "R7-ENG-H2: scoped pathless ignores must also exclude CSS during discovery");
    const rootProvenanceRes = api.audit(app, { config: { rules: {}, ignores: ["**"], locked: [] }, waivers: null });
    assert.equal(rootProvenanceRes.files.analysed, 0);
    assert.throws(() => api.audit(app, { config: null, waivers: null, ruleSet: "" }), Error);
    assert.equal(api.audit(app, { config: null, waivers: null, ruleSet: [2026, 11] }).ruleSet, "2026.11");
    writeFileSync(join(app, "dsaf.config.json"), JSON.stringify({ profile: "strict", locked: ["profile"] }));
    writeFileSync(join(app, "lax.json"), JSON.stringify({ profile: "wcag22-aa" }));
    assert.throws(() => api.audit(app, { configPath: join(app, "lax.json") }), /locked/i, "R11-ENG-H1: api.audit configPath must respect workspace locked policy");
    assert.throws(() => api.audit(app, { config: null, configPath: join(app, "lax.json") }), /alternatives/, "R13: config and configPath together must throw, not silently drop configPath");
    assert.throws(() => api.audit(app, { config: {}, configPath: join(app, "lax.json") }), /alternatives/, "R13: config object plus configPath must throw");
    assert.throws(() => api.audit(app, { config: null }), /locked/i, "R12-ENG-M5: api.audit config: null must not bypass locked workspace policy");
    assert.throws(() => api.audit(app, { config: { profile: "wcag22-aa" } }), /locked/i, "R12-ENG-M5: api.audit inline config must not bypass locked workspace policy");
    const fbNewPath = join(app, "fb-new.json");
    writeFileSync(fbNewPath, JSON.stringify({ schema: "dsaf-finding-baseline/2", entries: [] }));
    const scopedNewRes = api.audit(app, { scope: "NEW", findingBaselinePath: fbNewPath, config: { profile: "strict" }, waivers: null });
    assert.equal(scopedNewRes.schema, "dsaf-audit/1", "R12-ENG-M6: api.audit scope: NEW must be treated case-insensitively");
    writeFileSync(join(app, "dsaf.config.json"), JSON.stringify({ failOnUnanalysed: true, ignores: ["**"], locked: ["failOnUnanalysed"] }));
    assert.throws(() => api.audit(app, { failOnUnanalysed: false }), /locked/i, "R14-SEC-M4: failOnUnanalysed false must reject locked failOnUnanalysed");
    const lockedNullUnanalysed = api.audit(app, { failOnUnanalysed: null, waivers: null });
    assert.equal(lockedNullUnanalysed.ciVerdict.passed, false, "R14-SEC-M4: failOnUnanalysed null must preserve locked failOnUnanalysed: true");
    assert.throws(() => api.audit(app, { failOnUnanalysed: "no" }), /boolean/i, "R14-SEC-M4: non-boolean failOnUnanalysed must reject");

    // Vendored and generated files: findings at Finish and the file listed, unless gateVendored.
    const vendDir = join(app, "vendored-api");
    mkdirSync(join(vendDir, "gen"), { recursive: true });
    writeFileSync(join(vendDir, "gen", "a.html"), '<!-- DO NOT EDIT: generated -->\n<!doctype html>\n<html lang="en"><head><title>t</title></head><body><main><img src="a.png"></main></body></html>\n');
    // A marker in the file lowers Reflex findings only; the config vouches for it with trustVendoredMarkers.
    const vendPlain = api.audit(vendDir, { config: null, waivers: null });
    assert.deepEqual([vendPlain.ciGate.floor, vendPlain.files.vendored[0].floorKept], [1, 1]);
    assert.throws(() => api.audit(vendDir, { config: { trustVendoredMarkers: "yes" }, waivers: null }), /trustVendoredMarkers/);
    const vendRes = api.audit(vendDir, { config: { trustVendoredMarkers: true }, waivers: null });
    assert.equal(vendRes.files.vendoredCount, 1);
    assert.deepEqual(vendRes.files.vendored.map((v) => [v.path, v.marker]), [["gen/a.html", "do-not-edit"]]);
    const vendImg = vendRes.ciFindings.find((f) => f.ruleId === "dsaf/a11y-image-alt");
    assert.equal(vendImg.tier, "finish");
    assert.equal(vendImg.demotedBy, "vendored:do-not-edit");
    assert.equal(vendRes.ciGate.floor, 0);
    const vendGated = api.audit(vendDir, { config: null, waivers: null, gateVendored: true });
    assert.equal(vendGated.ciFindings.find((f) => f.ruleId === "dsaf/a11y-image-alt").tier, "floor");
    assert.equal(vendGated.files.vendoredCount, undefined);
    const vendCfg = api.audit(vendDir, { config: { vendored: ["gen/**"] }, waivers: null });
    assert.equal(vendCfg.files.vendored[0].marker, "config", "a config glob names the file before its marker is read");
    assert.throws(() => api.audit(vendDir, { config: null, waivers: null, gateVendored: "yes" }), /boolean/i);
    assert.throws(() => api.audit(vendDir, { config: { vendored: "gen/**" }, waivers: null }), /vendored/);

    // R15-ENG-M4: inline config without .path under locked workspace config preserves target-relative ignores
    const r15Repo = join(app, "r15-locked-repo");
    const r15Sub = join(r15Repo, "packages/web");
    mkdirSync(join(r15Repo, ".git"), { recursive: true });
    mkdirSync(r15Sub, { recursive: true });
    writeFileSync(join(r15Repo, "dsaf.config.json"), JSON.stringify({ profile: "strict", locked: ["profile"] }));
    writeFileSync(join(r15Sub, "ignored.css"), ".bad { width: 100vw; }\n");
    writeFileSync(join(r15Sub, "kept.css"), ".ok { width: 100vw; }\n");
    const r15LockedInline = api.audit(r15Sub, { config: { profile: "strict", ignores: ["ignored.css"], rules: {}, locked: [] }, waivers: null });
    assert.equal(r15LockedInline.files.analysed, 1, "R15-ENG-M4: inline ignores must resolve relative to subdir even when ancestor config locks profile");
    assert.equal(r15LockedInline.ciFindings.some((f) => String(f.file).includes("ignored.css")), false, "R15-ENG-M4: ignored.css must be skipped relative to subdir");
    assert.throws(
      () => api.audit(r15Sub, { config: { profile: "strict", ignores: ["ignored.css"], rules: {}, locked: [] }, profile: "wcag22-aa", waivers: null }),
      /dsaf\.config\.json/,
      "R15-ENG-M4: locked profile error must still name locking dsaf.config.json via lockedBy"
    );

    // R15-ENG-M2: locking "profile" with profile unset allows default api.audit while rejecting explicit profile
    const r15UnsetLockDir = join(app, "r15-unset-profile-lock");
    mkdirSync(r15UnsetLockDir, { recursive: true });
    writeFileSync(join(r15UnsetLockDir, "dsaf.config.json"), JSON.stringify({ locked: ["profile"], rules: {} }));
    writeFileSync(join(r15UnsetLockDir, "a.css"), ".a { color: inherit; }\n");
    const r15UnsetRes = api.audit(r15UnsetLockDir, { waivers: null });
    assert.equal(r15UnsetRes.profile, "wcag22-aa", "R15-ENG-M2: default api.audit must succeed when profile is locked unset");
    assert.throws(() => api.audit(r15UnsetLockDir, { profile: "wcag22-aa", waivers: null }), /locked/i, "R15-ENG-M2: explicit wcag22-aa must still reject");
    assert.throws(() => api.audit(r15UnsetLockDir, { profile: "strict", waivers: null }), /locked/i, "R15-ENG-M2: explicit strict must still reject");

    // lowerStoryFloor, eslint-disable waivers, normalized failOn, locked gateVendored, and changedLines
    const swDir = join(app, "story-waiver-api");
    mkdirSync(swDir, { recursive: true });
    writeFileSync(
      join(swDir, "Card.stories.jsx"),
      [
        "export function Story() {",
        "  // eslint-disable-next-line jsx-a11y/click-events-have-key-events -- interactive preview row",
        "  return <div onClick={() => {}} />;",
        "}",
        "",
      ].join("\n")
    );
    const swDefault = api.audit(swDir, { config: { rules: {}, ignores: [], locked: [] }, waivers: null });
    assert.equal(swDefault.files.fileKindFloorKept >= 1, true);
    assert.equal(
      swDefault.ciFindings.some((f) => f.ruleId === "dsaf/floor-waiver-rejected" && f.waiverSource === "eslint-disable"),
      true
    );
    const swLowered = api.audit(swDir, { config: { lowerStoryFloor: true, rules: {}, ignores: [], locked: [] }, waivers: null });
    const clickFinding = swLowered.ciFindings.find((f) => f.ruleId === "dsaf/a11y-click-events-have-key-events");
    assert.equal(clickFinding?.fileKind, "story");
    assert.equal(clickFinding?.fileKindFrom, "floor");
    assert.equal(clickFinding?.tier, "reflex");
    const swWarn = api.audit(swDir, {
      config: { rules: { "dsaf/a11y-click-events-have-key-events": "warn" }, ignores: [], locked: [] },
      waivers: null,
    });
    assert.equal(swWarn.ciGate.waived, 1, "eslint-disable waives rule demoted to warn");
    const failNoneRes = api.audit(swDir, { failOn: "NONE", config: null, waivers: null });
    assert.equal(failNoneRes.ciVerdict.passed, true);
    assert.equal(failNoneRes.ciVerdict.failOn, "none");
    const failReflexRes = api.audit(swDir, {
      failOn: "REFLEX",
      config: { lowerStoryFloor: true, rules: {}, ignores: [], locked: [] },
      waivers: null,
    });
    assert.equal(failReflexRes.ciVerdict.passed, false);
    assert.equal(failReflexRes.ciVerdict.failOn, "reflex");
    assert.throws(
      () => api.audit(swDir, { gateVendored: false, config: { gateVendored: true, locked: ["gateVendored"], rules: {}, ignores: [] }, waivers: null }),
      /locked/i
    );

    const clDir = join(app, "changed-lines-api");
    mkdirSync(clDir, { recursive: true });
    writeFileSync(join(clDir, "old.html"), '<!doctype html><html lang="en"><head><title>Old</title></head><body><main><img src="old.png"></main></body></html>\n');
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const git = (args) => {
      const gr = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: clDir, encoding: "utf8", env: gitEnv });
      assert.equal(gr.status, 0, gr.stderr || gr.stdout);
    };
    git(["init"]);
    git(["add", "old.html"]);
    git(["commit", "-m", "init"]);
    writeFileSync(join(clDir, "new.html"), '<!doctype html><html lang="en"><head><title>New</title></head><body><main><img src="a.png"></main></body></html>\n');
    const clRes = api.audit(clDir, { changedLines: "HEAD", config: null, waivers: null });
    assert.equal(clRes.ciGate.preExisting?.floor, 1);
    assert.equal(clRes.changedLines?.preExistingByTier?.floor, 1);
    assert.equal(clRes.ciFindings.find((f) => f.file === "old.html")?.scope, "pre-existing");
    assert.equal(clRes.ciFindings.find((f) => f.file === "new.html")?.scope, "changed");
  } finally {
    rmSync(join(app, "story-waiver-api"), { recursive: true, force: true });
    rmSync(join(app, "changed-lines-api"), { recursive: true, force: true });
    rmSync(join(app, "r15-unset-profile-lock"), { recursive: true, force: true });
    rmSync(join(app, "r15-locked-repo"), { recursive: true, force: true });
    rmSync(join(app, "dsaf.config.json"), { force: true });
    rmSync(join(app, "lax.json"), { force: true });
    rmSync(join(app, "fb-new.json"), { force: true });
    if (prevProfile === undefined) delete process.env.DSAF_PROFILE;
    else process.env.DSAF_PROFILE = prevProfile;
  }
});

test("exports map: package.json and skill/* stay reachable, the CLI still runs", () => {
  const res = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import { createRequire } from "node:module";
const r = createRequire(import.meta.url);
console.log(r("@cyberskill/dsaf/package.json").version === (await import("@cyberskill/dsaf/skill/scripts/config.mjs")).CONFIG_VERSION);`],
    { cwd: app, encoding: "utf8" }
  );
  assert.equal(res.stdout.trim(), "true", res.stderr);
  const cli = spawnSync(process.execPath, [join(app, "node_modules/@cyberskill/dsaf/bin/dsaf.mjs"), "version"], { cwd: app, encoding: "utf8", env: { ...process.env, DSAF_NO_UPDATE_CHECK: "1" } });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^dsaf v\d/);
});

// The --self-test suites stay in the repository: the installed package has none, and asking for one fails in one line with exit 2.
test("self-test suites are not installed and --self-test says so in one line", () => {
  const pkg = join(app, "node_modules/@cyberskill/dsaf");
  const scripts = readdirSync(join(pkg, "skill/scripts"));
  assert.deepEqual(scripts.filter((n) => n.endsWith("-selftest.mjs")), [], "no *-selftest.mjs may be installed");
  assert.ok(scripts.includes("dsaf-hook.mjs") && scripts.includes("mcp-server.mjs"), "the scripts themselves stay installed");
  const env = { ...process.env, DSAF_NO_UPDATE_CHECK: "1" };
  for (const args of [["hook", "--self-test"], ["mcp", "--self-test"], ["doctor", "--self-test"]]) {
    const res = spawnSync(process.execPath, [join(pkg, "bin/dsaf.mjs"), ...args], { cwd: app, encoding: "utf8", env });
    assert.equal(res.status, 2, `dsaf ${args.join(" ")}: ${res.stderr}`);
    const lines = res.stderr.trim().split("\n");
    assert.equal(lines.length, 1, `dsaf ${args.join(" ")} must print one line, got: ${res.stderr}`);
    assert.match(lines[0], /^ERROR: dsaf \w+ --self-test needs [\w-]+-selftest\.mjs, and the self-test suites are not part of the published package\. Run them from a repository checkout/);
  }
  const direct = spawnSync(process.execPath, [join(pkg, "skill/scripts/ci-report.mjs"), "--self-test"], { cwd: app, encoding: "utf8", env });
  assert.equal(direct.status, 2, direct.stderr);
  assert.doesNotMatch(direct.stderr, /\n\s+at /, "no stack trace");
  // An install is not a broken install: `dsaf integrity` passes and lists the suites it could not run.
  const integrity = spawnSync(process.execPath, [join(pkg, "bin/dsaf.mjs"), "integrity", "--json"], { cwd: app, encoding: "utf8", env: { ...env, DSAF_OFFLINE: "" } });
  assert.equal(integrity.status, 0, integrity.stderr);
  const doc = JSON.parse(integrity.stdout);
  assert.equal(doc.passed, true);
  assert.ok(doc.selfTestsSkipped.includes("dsaf-hook.mjs") && doc.selfTestsSkipped.includes("mcp-server.mjs"), JSON.stringify(doc.selfTestsSkipped));
  assert.ok(doc.selfTests.some((t) => t.script === "config.mjs" && t.passed), "inline self-tests still run");
});

// Project custom rules (customRules in dsaf.config.json, docs/custom-rules.md), end to end through the installed package.
test("custom rules: matchers, scope, gate profiles, overrides, ignores, reports, jobs, cache and invalid configs", () => {
  const pkg = join(app, "node_modules/@cyberskill/dsaf");
  const cliBin = join(pkg, "bin/dsaf.mjs");
  const env = { ...process.env, DSAF_NO_UPDATE_CHECK: "1", DSAF_PROFILE: "", DSAF_CACHE_KEY: "api-test-cache-key-0123456789abcdef" };
  const proj = join(work, "custom-rules");
  const w = (rel, text) => {
    mkdirSync(dirname(join(proj, rel)), { recursive: true });
    writeFileSync(join(proj, rel), text);
  };
  mkdirSync(join(proj, ".git"), { recursive: true });
  const rules = [
    { id: "custom/no-margin-left", message: "Use margin-inline-start.", level: "error", files: ["src/**"], ignores: ["src/legacy/**"], declaration: { property: ["margin-left", "padding-left"] } },
    { id: "custom/icon-name", message: "<Icon> needs aria-label or aria-hidden.", help: "https://design.example.com/icon", level: "warn", element: { name: ["Icon", "*Icon"], requireAnyAttribute: ["aria-label", "aria-hidden"] } },
    { id: "custom/old-brand", message: "Deprecated brand token.", level: "warn", token: { name: ["--color-brand-old", "$brand-old"], replacement: "--color-brand" } },
    { id: "custom/z-tokens", message: "z-index only through tokens.", level: "note", declaration: { property: "z-index", valueNot: ["auto", "0"], requireToken: true } },
  ];
  const writeConfig = (cfg) => w("dsaf.config.json", JSON.stringify(cfg, null, 2));
  writeConfig({ customRules: rules });
  w("src/a.css", ".a {\n  margin-left: 4px;\n  z-index: 10;\n  z-index: var(--z-modal);\n  color: var(--color-brand-old);\n  background: var(--color-brand-old); /* dsaf-ignore custom/old-brand -- the legacy banner keeps its color until the 2027 refresh */\n}\n");
  w("src/legacy/old.css", ".b { margin-left: 1px; }\n");
  w("lib/c.css", ".c { margin-left: 1px; }\n");
  w("src/b.scss", "$brand-old: #f00;\n.b { color: $brand-old; margin-inline-start: 4px; }\n");
  w("src/Toolbar.tsx", 'export const T = () => (\n  <div className="bg-[var(--color-brand-old)]">\n    <Icon name="x" />\n    <StarIcon aria-hidden="true" />\n    <Icon name="y" aria-label="Close" />\n  </div>\n);\n');
  for (let i = 0; i < 6; i++) w(`src/pad${i}.css`, `.p${i} { margin-left: ${i}px; }\n`);
  // A script file, not `node -e`: worker threads (--jobs 4) do not start under -e.
  const api = (code) => {
    writeFileSync(join(app, "custom-rules.mjs"), code);
    const res = spawnSync(process.execPath, ["custom-rules.mjs"], { cwd: app, encoding: "utf8", env, timeout: 120000 });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  const strip = (fs) => fs.filter((f) => f.ruleId.startsWith("custom/")).map((f) => `${f.file}:${f.line}:${f.ruleId}:${f.tier}:${f.source}`).sort();
  const got = api(`const api = await import("@cyberskill/dsaf");
const keys = (o) => JSON.stringify(o);
const before = keys([api.RULE_CATALOG, api.RULE_METADATA]);
const def = api.check(${JSON.stringify(proj)});
const strict = api.check(${JSON.stringify(proj)}, { profile: "strict", jobs: 1 });
const par = api.check(${JSON.stringify(proj)}, { profile: "strict", jobs: 4 });
const sarif = api.formatSarif(strict.ciFindings, { repoRoot: strict.target });
const withCustom = Object.keys(api.RULE_CATALOG).filter((id) => id.startsWith("custom/")).sort();
api.check(${JSON.stringify(join(app, "src"))}, { config: null, waivers: null });
console.log(JSON.stringify({ def: def.ciFindings, defExit: def.ciVerdict.exitCode, strict: strict.ciFindings, strictExit: strict.ciVerdict.exitCode, par: par.ciFindings,
  descriptor: sarif.runs[0].tool.driver.rules.find((r) => r.id === "custom/icon-name") || null, withCustom, restored: keys([api.RULE_CATALOG, api.RULE_METADATA]) === before }));`);
  assert.deepEqual(strip(got.strict), [
    "src/Toolbar.tsx:2:custom/old-brand:reflex:custom",
    "src/Toolbar.tsx:3:custom/icon-name:reflex:custom",
    "src/a.css:2:custom/no-margin-left:floor:custom",
    "src/a.css:3:custom/z-tokens:finish:custom",
    "src/a.css:5:custom/old-brand:reflex:custom",
    "src/b.scss:2:custom/old-brand:reflex:custom",
    ...[0, 1, 2, 3, 4, 5].map((i) => `src/pad${i}.css:1:custom/no-margin-left:floor:custom`),
  ].sort(), "each matcher fires once where it should; files/ignores scope; dsaf-ignore waives; tokens and valueNot pass");
  assert.equal(got.strictExit, 1, "--profile strict: a custom error is Floor and fails the gate");
  assert.equal(got.defExit, 0, "default profile (wcag22-aa): a custom error is reported at Reflex, like built-in design-system rules");
  assert.ok(got.def.some((f) => f.ruleId === "custom/no-margin-left" && f.tier === "reflex" && /^profile:/.test(f.demotedBy)));
  assert.deepEqual(strip(got.par), strip(got.strict), "--jobs 4 equals --jobs 1");
  assert.equal(got.descriptor?.helpUri, "https://design.example.com/icon", "SARIF carries the custom rule descriptor");
  assert.deepEqual(got.withCustom, ["custom/icon-name", "custom/no-margin-left", "custom/old-brand", "custom/z-tokens"]);
  assert.equal(got.restored, true, "with no custom rules the catalogs are exactly the built-in ones again");

  // CLI: overrides, reports in every format, exit codes, and the result cache.
  const cli = (args) => spawnSync(process.execPath, [cliBin, ...args], { cwd: work, encoding: "utf8", env });
  const out = join(work, "custom-out");
  mkdirSync(out, { recursive: true });
  const run = cli(["check", proj, "--json", "--profile", "strict", "--junit", join(out, "j.xml"), "--gitlab-codequality", join(out, "g.json"), "--findings-ndjson", join(out, "f.ndjson"), "--sarif", join(out, "s.sarif")]);
  assert.equal(run.status, 1, run.stderr);
  for (const f of ["j.xml", "g.json", "f.ndjson", "s.sarif"]) assert.match(readFileSync(join(out, f), "utf8"), /custom\/no-margin-left/, `${f} lists the custom finding`);
  writeConfig({ customRules: rules, rules: { "custom/no-margin-left": "off" } });
  assert.equal(cli(["check", proj, "--profile", "strict"]).status, 0, "rules: off turns the custom error off");
  writeConfig({ customRules: rules });
  const hook = cli(["hook", "check", join(proj, "src/a.css"), "--tier", "all", "--json", "--profile", "strict"]);
  assert.deepEqual(strip(JSON.parse(hook.stdout).active).map((x) => x.replace(/^[^:]*:/, "")), ["2:custom/no-margin-left:floor:custom", "3:custom/z-tokens:finish:custom", "5:custom/old-brand:reflex:custom"], "dsaf hook check on one stylesheet runs its custom rules");
  const cacheDir = join(work, "custom-cache");
  const first = JSON.parse(cli(["check", proj, "--json", "--cache-dir", cacheDir]).stdout);
  assert.ok(first.ciFindings.some((f) => f.ruleId === "custom/icon-name" && f.message.startsWith("<Icon> needs")));
  writeConfig({ customRules: rules.map((r) => (r.id === "custom/icon-name" ? { ...r, message: "Name every icon." } : r)) });
  const second = JSON.parse(cli(["check", proj, "--json", "--cache-dir", cacheDir]).stdout);
  assert.ok(second.ciFindings.some((f) => f.ruleId === "custom/icon-name" && f.message.startsWith("Name every icon.")), "a cached run after editing a custom rule shows the new result");

  // Invalid configs exit 2 and say which rule, which key and why.
  for (const [bad, re] of [
    [{ customRules: [{ ...rules[0], script: "./rule.mjs" }] }, /customRules\[0\] \(custom\/no-margin-left\)\.script: is not supported: custom rules are declarative JSON/],
    [{ customRules: ["./rules/no-margin.mjs"] }, /customRules\[0\]: must be a rule object, not a string/],
    [{ customRules: [{ ...rules[0], severity: "high" }] }, /\.severity: unknown key/],
    [{ customRules: [{ ...rules[0], declaration: { property: "x".repeat(150) } }] }, /\.declaration\.property: is 150 characters long; the limit is 100/],
    [{ customRules: [{ ...rules[0], declaration: { property: "(a+)+$" } }] }, /not regular expressions/],
    [{ customRules: [rules[0], rules[0]] }, /customRules\[1\] \(custom\/no-margin-left\)\.id: duplicate id/],
    [{ customRules: [{ ...rules[0], id: "dsaf/hardcoded-color" }] }, /reserved "dsaf\/" namespace/],
  ]) {
    writeConfig(bad);
    const res = cli(["check", proj]);
    assert.equal(res.status, 2, `${JSON.stringify(bad).slice(0, 80)}: ${res.stdout}${res.stderr}`);
    assert.match(res.stdout + res.stderr, re);
  }
  writeConfig({ customRules: rules });
});

test("C6-03: api.audit validates inherited custom/* waivers in monorepo subpackages", async () => {
  const api = await import(pathToFileURL(join(app, "node_modules/@cyberskill/dsaf/skill/scripts/index.mjs")).href);
  const mono = join(work, "c603-mono");
  const appsDir = join(mono, "apps");
  const sub = join(appsDir, "web");
  try {
    mkdirSync(join(mono, ".git"), { recursive: true });
    mkdirSync(join(mono, ".dsaf"), { recursive: true });
    mkdirSync(join(sub, "src"), { recursive: true });
    writeFileSync(
      join(mono, "dsaf.config.json"),
      JSON.stringify({ customRules: [{ id: "custom/no-ml", message: "Use margin-inline-start.", level: "warn", declaration: { property: "margin-left" } }] })
    );
    writeFileSync(
      join(appsDir, "dsaf.config.json"),
      JSON.stringify({ customRules: [{ id: "custom/no-mr", message: "Use margin-inline-end.", level: "warn", declaration: { property: "margin-right" } }] })
    );
    writeFileSync(join(sub, "dsaf.config.json"), JSON.stringify({ ignores: ["dist/**"] }));
    writeFileSync(join(sub, "src/a.css"), ".a { color: #ff0000; }\n");
    writeFileSync(
      join(mono, ".dsaf/waivers.json"),
      JSON.stringify({
        waivers: [
          { rule: "custom/no-ml", files: ["apps/other/**"], owner: "ui-team", reason: "Root custom rule waiver in monorepo" },
          { rule: "custom/no-mr", files: ["apps/other/**"], owner: "ui-team", reason: "Intermediate ancestor custom rule waiver in monorepo" },
          { rule: "dsaf/hardcoded-color", files: ["apps/web/**"], owner: "ui-team", reason: "Subpackage brand migration exception" },
        ],
      })
    );
    const subRes = api.audit(sub);
    assert.equal(subRes.ciGate.waived, 1, "C6-03: api.audit(subpackage) must validate multi-hop ancestor customRules waivers");
    const scopedRes = api.audit(mono, { scope: "apps/web" });
    assert.equal(scopedRes.ciGate.waived, 1, "C6-03: api.audit(root, { scope }) must validate intermediate ancestor customRules waivers");

    // Clean control: unknown custom rule waiver still rejects
    writeFileSync(
      join(mono, ".dsaf/waivers.json"),
      JSON.stringify({ waivers: [{ rule: "custom/missing-rule", files: ["apps/web/**"], owner: "ui-team", reason: "Unknown custom rule control" }] })
    );
    assert.throws(() => api.audit(sub), /custom\/missing-rule/, "C6-03 control: unknown custom/* rule in waiver must still reject");
  } finally {
    rmSync(mono, { recursive: true, force: true });
  }
});

test("inherited custom rules keep their declaring directory through audit(target, { config: loadConfig(target) })", async () => {
  const api = await import(pathToFileURL(join(app, "node_modules/@cyberskill/dsaf/skill/scripts/index.mjs")).href);
  const mono = join(work, "inherited-bases");
  const leaf = join(mono, "packages", "web");
  try {
    mkdirSync(join(mono, ".git"), { recursive: true });
    mkdirSync(join(leaf, "src"), { recursive: true });
    writeFileSync(
      join(mono, "dsaf.config.json"),
      JSON.stringify({ customRules: [{ id: "custom/no-ml", message: "Use margin-inline-start.", level: "warn", files: ["packages/web/src/**"], declaration: { property: "margin-left" } }] })
    );
    writeFileSync(join(leaf, "dsaf.config.json"), JSON.stringify({ extends: "../.." }));
    writeFileSync(join(leaf, "src", "a.css"), ".a { margin-left: 4px; }\n");
    writeFileSync(join(leaf, "b.css"), ".b { margin-left: 4px; }\n");
    const ids = (res) => res.ciFindings.filter((f) => f.ruleId === "custom/no-ml").map((f) => f.file).sort();
    const discovered = ids(api.audit(leaf));
    assert.deepEqual(discovered, ["src/a.css"], "the parent's files glob resolves from the parent's directory");
    assert.deepEqual(ids(api.audit(leaf, { config: api.loadConfig(leaf) })), discovered, "a loaded config passed back in scopes its inherited rules the same way");
  } finally {
    rmSync(mono, { recursive: true, force: true });
  }
});

test("a loaded config that lost its glob bases (JSON round trip) reports the hash of what it applies", async () => {
  const api = await import(pathToFileURL(join(app, "node_modules/@cyberskill/dsaf/skill/scripts/index.mjs")).href);
  const mono = join(work, "roundtrip-bases");
  const leaf = join(mono, "packages", "web");
  try {
    mkdirSync(join(mono, ".git"), { recursive: true });
    mkdirSync(join(leaf, "old"), { recursive: true });
    writeFileSync(join(mono, "dsaf.config.json"), JSON.stringify({ ignores: ["packages/web/old/**"] }));
    writeFileSync(join(leaf, "dsaf.config.json"), JSON.stringify({ extends: "../.." }));
    writeFileSync(join(leaf, "old", "a.html"), '<img src="a.png">\n');
    const loaded = api.loadConfig(leaf);
    const direct = api.audit(leaf, { config: loaded, waivers: null });
    assert.equal(direct.config.hash, loaded.hash, "a loaded config passed back in keeps its hash");
    assert.deepEqual(direct.files.excluded, ["old/a.html"], "its inherited ignore applies from the parent's directory");
    const roundTrip = JSON.parse(JSON.stringify(loaded));
    const res = api.audit(leaf, { config: roundTrip, waivers: null });
    assert.deepEqual(res.files.excluded, [], "without bases the glob applies from the leaf and matches nothing");
    assert.notEqual(res.config.hash, loaded.hash, "the hash computed with bases is not reported for a config without them");
    const plain = api.audit(leaf, { config: { ...roundTrip, path: join(leaf, "x", "dsaf.config.json") }, waivers: null }).config.hash;
    assert.equal(res.config.hash, plain, "the hash depends on the applied settings, not on the incoming hash field");
  } finally {
    rmSync(mono, { recursive: true, force: true });
  }
});

test("dsaf fix: no output of DSAF in the project keeps a token from being used, and an imitation does not hide a real use", async () => {
  const env = { ...process.env, DSAF_OFFLINE: "1", DSAF_NO_UPDATE_CHECK: "1" };
  const source = join(work, "outputs-src");
  const out = join(work, "outputs");
  const make = (dir) => {
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, "t.css"), ":root{--brand:#0055cc}\n");
    writeFileSync(join(dir, "c.css"), ".z{color:#0055cc}\n.b{transition:all 1s}\n");
  };
  make(source);
  mkdirSync(out);
  const run = (args, cwd = source) => spawnSync(process.execPath, [join(REPO, "bin/dsaf.mjs"), ...args], { cwd, encoding: "utf8", env });
  // Every flag of these commands that takes a file or a directory is an input, or it is written below.
  const inputs = /^--(?:axe|baseline|brand|cache-dir|code-connect|config|current|custom|design-md|dir|ds-css|executable-path|figma|finding-baseline|findings|input|preview-href|scope|storybook|target)$/;
  const outputs = {
    check: { "--junit": "j.xml", "--gitlab-codequality": "gl.json", "--findings-ndjson": "f.ndjson", "--sarif": "s.sarif", "--metrics": "m.json", "--wcag-summary": "w.json", "--html": "r.html", "--out": "all" },
    audit: { "--wcag-summary": "w.md", "--junit": "j2.report", "--sarif": "s2.json", "--html": "r2.html" },
    tokens: { "--sarif": "t.sarif", "--out": "t.json" },
    "hook check": { "--sarif": "h.sarif" },
    "baseline write": { "--out": "baseline.json" },
    personas: { "--out": "p.json", "--markdown": "p.md" },
    adoption: { "--out": "a.md" },
    guardrails: { "--out": "guardrails" },
  };
  for (const [command, flags] of Object.entries(outputs)) {
    const usage = run([...command.split(" "), "--help"]).stdout;
    const files = [...new Set([...usage.matchAll(/(--[a-z-]+) <[^>]*(?:\bfile\b|\bdir\b|\.\w+|\bpath\b)[^>]*>/g)].map((m) => m[1]))].filter((flag) => !inputs.test(flag) && flag !== "--max-file-size");
    const known = new Set([...Object.keys(flags), ...(command === "audit" ? Object.keys(outputs.check) : [])]);
    assert.deepEqual(files.filter((flag) => !known.has(flag) && !(command === "baseline write" && flag === "--write-baseline")), [], `${command}: add the new output to this test`);
    const extra = command === "guardrails" ? ["--llms-txt", "--llms-full"] : [];
    const res = run([...command.split(" "), ".", ...extra, ...Object.entries(flags).flatMap(([flag, file]) => [flag, join(out, file)])]);
    assert.ok(res.status < 2, `${command}: ${res.stderr}`);
    for (const file of Object.values(flags)) assert.ok(existsSync(join(out, file)), `${command} wrote ${file}`);
  }
  // Stdout of every command, redirected to a file.
  const commands = ["check", "audit", "tokens", "hook check --tier all", "adoption", "recon", "personas", "ds-manifest", "rules", "doctor", "waivers list", "fix --rule hardcoded-color --rule no-transition-all", "config", "manifest", "design-md"];
  for (const command of commands) {
    for (const format of [[], ["--json"], ["--format", "json"], ["--format", "sarif"], ["--format", "dense"], ["--format", "markdown"], ["--github"]]) {
      const res = run([...command.split(" "), ...(command === "manifest" ? [] : ["."]), ...format]);
      if (res.status < 2) writeFileSync(join(out, `${command.replace(/\W+/g, "-")}${format.join("").replace(/\W+/g, "-")}.txt`), res.stdout);
    }
  }
  const written = readdirSync(out, { recursive: true, encoding: "utf8" }).filter((name) => /\.\w+$/.test(name));
  assert.ok(written.filter((name) => readFileSync(join(out, name), "utf8").includes("--brand")).length > 20, "many of them name the token");
  const { isDsafOutput } = await import(pathToFileURL(join(REPO, "skill/scripts/config.mjs")).href);
  const project = join(work, "outputs-project");
  make(project);
  cpSync(out, join(project, "reports"), { recursive: true });
  writeFileSync(join(project, "npm.log"), `\n> web@1.0.0 check\n> dsaf check .\n\n${readFileSync(join(out, "check.txt"), "utf8")}`);
  const fixed = run(["setup", ".", "--agent", "all", "--scope", "project", "--with-ci"], project);
  assert.equal(fixed.status, 0, fixed.stderr);
  const patched = run(["fix", ".", "--apply", "--rule", "hardcoded-color"], project);
  assert.equal(readFileSync(join(project, "c.css"), "utf8").split("\n")[0], ".z{color:var(--brand, #0055cc)}", patched.stdout + patched.stderr);

  // The marker of an output in a file that sets the token hides nothing.
  const set = ".x{--brand:red}";
  for (const [name, text] of [
    ["page.html", `<!doctype html>\n<html lang="en">\n<head>\n<meta name="generator" content="dsaf 2026.1.1" />\n<style>${set}</style></head></html>\n`],
    ["a.css", `/* DSAF v2026.1.1|dsaf-hook/1|PASS| */\n${set}\n`],
    ["b.css", `/* Generated by DSAF v2026.1.1 */\n${set}\n`],
    ["c.scss", `/* <testsuites name="DSAF"> */\n${set}\n`],
    ["report.md", `# DSAF usage in this project\n\n<style>${set}</style>\n`],
    ["d.js", `const report = { "schema": "dsaf-audit/1" };\nel.style.setProperty("--brand", "red");\n`],
    ["e.json", `[{"check_name":"dsaf/x","style":"${set}"}]\n`],
    ["f.vue", `<!-- DSAF_FIX v1 -->\n<style>${set}</style>\n`],
  ]) {
    assert.equal(isDsafOutput(name, text), false, name);
  }
});

// DSAF_TSC = path of a `typescript/bin/tsc` installed outside the repo (CI does this; the repo has no dependencies).
// When it is set the test never skips: a wrong path fails it.
let tsc = process.env.DSAF_TSC || null;
try {
  tsc ||= createRequire(join(REPO, "package.json")).resolve("typescript/bin/tsc");
} catch {}
test("docs/api.md lists every typed AuditOptions field", () => {
  const body = /export interface AuditOptions \{\n([\s\S]*?)\n\}/.exec(readFileSync(join(REPO, "skill/scripts/index.d.ts"), "utf8"))[1];
  const typed = [...body.matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1]);
  const doc = readFileSync(join(REPO, "docs/api.md"), "utf8").split("### Typed `AuditOptions`")[1].split("\n\n")[1];
  assert.ok(typed.length > 60, `${typed.length} fields read`);
  assert.deepEqual(typed.filter((name) => !doc.includes(`\`${name}\``)), []);
});

test("consumer.ts type-checks against the installed package", { skip: tsc ? false : "typescript is not installed (not a dependency of this repo)" }, () => {
  copyFileSync(join(HERE, "consumer.ts"), join(app, "consumer.ts"));
  const res = spawnSync(process.execPath, [tsc, "--noEmit", "--strict", "--module", "nodenext", "--moduleResolution", "nodenext", "--target", "es2022", "consumer.ts"], { cwd: app, encoding: "utf8" });
  assert.equal(res.status, 0, res.stdout + res.stderr);
});
