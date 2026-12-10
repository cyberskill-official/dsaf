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
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  } finally {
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

// DSAF_TSC = path of a `typescript/bin/tsc` installed outside the repo (CI does this; the repo has no dependencies).
// When it is set the test never skips: a wrong path fails it.
let tsc = process.env.DSAF_TSC || null;
try {
  tsc ||= createRequire(join(REPO, "package.json")).resolve("typescript/bin/tsc");
} catch {}
test("consumer.ts type-checks against the installed package", { skip: tsc ? false : "typescript is not installed (not a dependency of this repo)" }, () => {
  copyFileSync(join(HERE, "consumer.ts"), join(app, "consumer.ts"));
  const res = spawnSync(process.execPath, [tsc, "--noEmit", "--strict", "--module", "nodenext", "--moduleResolution", "nodenext", "--target", "es2022", "consumer.ts"], { cwd: app, encoding: "utf8" });
  assert.equal(res.status, 0, res.stdout + res.stderr);
});
