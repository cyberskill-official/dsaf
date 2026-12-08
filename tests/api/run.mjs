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
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
const work = mkdtempSync(join(tmpdir(), "dsaf-api-"));
after(() => rmSync(work, { recursive: true, force: true }));

const npm = (args, cwd) => {
  const cli = process.env.npm_execpath;
  const res = cli && /\.c?js$/.test(cli)
    ? spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" })
    : spawnSync("npm", args, { cwd, encoding: "utf8", shell: process.platform === "win32" });
  assert.equal(res.status, 0, `npm ${args.join(" ")} failed: ${res.error?.message || res.stderr}`);
};

npm(["pack", "--pack-destination", work, "--silent"], REPO);
const tarball = join(work, readdirSync(work).find((n) => n.endsWith(".tgz")));
const app = join(work, "app");
mkdirSync(join(app, "src"), { recursive: true });
writeFileSync(join(app, "package.json"), JSON.stringify({ name: "api-consumer", private: true, type: "module" }));
writeFileSync(join(app, "src", "a.css"), ".a { width: 100vw; }\n");
writeFileSync(join(app, "src", "a.html"), '<!doctype html>\n<html lang="en"><head><title>t</title></head><body><main><img src="a.png"></main></body></html>\n');
npm(["install", tarball, "--offline", "--no-audit", "--no-fund", "--silent"], app);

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
