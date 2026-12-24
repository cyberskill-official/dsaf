#!/usr/bin/env node
/**
 * Shared Action path & symlink containment validator (`scripts/action-validate-paths.mjs`).
 * Repository-only CI helper (excluded from `npm pack` by `package.json#files`).
 * Usage: node <action_path>/scripts/action-validate-paths.mjs [audit|doctor]
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.argv[2] === "--self-test") {
  const selfPath = fileURLToPath(import.meta.url);
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dsaf-action-paths-")));
  const runCase = (modeArg, env) =>
    spawnSync(process.execPath, [selfPath, modeArg], {
      cwd: tmp,
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
  try {
    fs.mkdirSync(path.join(tmp, "apps/web"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "out"), { recursive: true });

    const newScopeAudit = runCase("audit", { DSAF_TARGET: ".", DSAF_SCOPE: "new", DSAF_OUT_DIR: "out", DSAF_SARIF_FILE: "dsaf.sarif" });
    assert.equal(newScopeAudit.status, 0, newScopeAudit.stderr);
    assert.equal(JSON.parse(newScopeAudit.stdout)[1], "new");

    const upperNewSubdir = runCase("audit", { DSAF_TARGET: "apps/web", DSAF_SCOPE: "NEW", DSAF_OUT_DIR: "out", DSAF_SARIF_FILE: "dsaf.sarif" });
    assert.equal(upperNewSubdir.status, 0, upperNewSubdir.stderr);
    assert.equal(JSON.parse(upperNewSubdir.stdout)[1], "apps/web");

    const newScopeDoctor = runCase("doctor", { DSAF_TARGET: ".", DSAF_SCOPE: "new", DSAF_OUT_DIR: "out", DSAF_SARIF_FILE: "dsaf.sarif" });
    assert.equal(newScopeDoctor.status, 0, newScopeDoctor.stderr);
    assert.equal(JSON.parse(newScopeDoctor.stdout)[1], "");

    const newSubdirDoctor = runCase("doctor", { DSAF_TARGET: "apps/web", DSAF_SCOPE: "new", DSAF_OUT_DIR: "out", DSAF_SARIF_FILE: "dsaf.sarif" });
    assert.equal(newSubdirDoctor.status, 0, newSubdirDoctor.stderr);
    assert.equal(JSON.parse(newSubdirDoctor.stdout)[1], "apps/web");

    fs.mkdirSync(path.join(tmp, "new"), { recursive: true });
    const targetNamedNew = runCase("audit", { DSAF_TARGET: "new", DSAF_SCOPE: "", DSAF_OUT_DIR: "out", DSAF_SARIF_FILE: "dsaf.sarif" });
    assert.equal(targetNamedNew.status, 0, targetNamedNew.stderr);
    assert.equal(JSON.parse(targetNamedNew.stdout)[1], "./new");

    const explicitDotNew = runCase("audit", { DSAF_TARGET: ".", DSAF_SCOPE: "./new", DSAF_OUT_DIR: "out", DSAF_SARIF_FILE: "dsaf.sarif" });
    assert.equal(explicitDotNew.status, 0, explicitDotNew.stderr);
    assert.equal(JSON.parse(explicitDotNew.stdout)[1], "./new");

    const mixedDoctorCollision = runCase("audit", {
      DSAF_TARGET: ".",
      DSAF_OUT_DIR: "out",
      DSAF_SARIF_FILE: "out/doctor.json",
      DSAF_RUN_DOCTOR: " True ",
    });
    assert.equal(mixedDoctorCollision.status, 2);

    const upperExtraCollision = runCase("audit", {
      DSAF_TARGET: ".",
      DSAF_OUT_DIR: "out",
      DSAF_SARIF_FILE: "out/junit.xml",
      DSAF_EXTRA_REPORTS: "TRUE",
    });
    assert.equal(upperExtraCollision.status, 2);

    // R14-release-2: sarif-category is the 7th value, without a trailing slash; anything that is not a plain category is refused.
    const baseEnv = { DSAF_TARGET: ".", DSAF_OUT_DIR: "out", DSAF_SARIF_FILE: "dsaf.sarif" };
    assert.equal(JSON.parse(runCase("audit", baseEnv).stdout)[6], "");
    assert.equal(JSON.parse(runCase("audit", { ...baseEnv, DSAF_SARIF_CATEGORY: " dsaf/apps-web/ " }).stdout)[6], "dsaf/apps-web");
    for (const bad of ["../x", "a//b", "a b", "/a", "a\nb", "a%0Ab", "-a"]) {
      assert.equal(runCase("audit", { ...baseEnv, DSAF_SARIF_CATEGORY: bad }).status, 2, `sarif-category '${bad}' must be refused`);
    }

    if (process.platform !== "win32") checkActionSteps(tmp);

    console.log("ACTION_VALIDATE_PATHS_SELFTEST_PASSED");
    process.exit(0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Runs the shell of action.yml's own steps on made-up results: which inputs stop the run, and when the gate fails. */
function checkActionSteps(tmp) {
  const yml = fs.readFileSync(fileURLToPath(new URL("../action.yml", import.meta.url)), "utf8");
  assert.doesNotMatch(yml, /^ +if:.*\binputs\.[\w-]+ == /m, "R14-release-7: an if: reads a raw input; use the checked output of the audit step");
  const stepScript = (name) => {
    const step = yml.split(/^    - (?=name: )/m).find((s) => s.startsWith(`name: ${name}\n`));
    return step.split("      run: |\n")[1].replace(/^        /gm, "");
  };
  const runStep = (name, env) => {
    const out = path.join(tmp, "step-output");
    fs.writeFileSync(out, "");
    const res = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", stepScript(name)], {
      cwd: tmp,
      encoding: "utf8",
      env: { PATH: process.env.PATH, RUNNER_TEMP: tmp, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: out, ...env },
    });
    return { code: res.status, text: res.stdout + res.stderr, outputs: fs.readFileSync(out, "utf8") };
  };

  // R14-release-7: every true/false input is checked; an empty one is its default, never "off".
  const auditStep = "Run DSAF Audit Pipeline";
  const bools = [...stepScript(auditStep).matchAll(/^bool_input \w+ ([\w-]+) "\$\{(\w+):-\}"/gm)];
  assert.equal(bools.length, 10);
  for (const [, input, variable] of bools) {
    const res = runStep(auditStep, { [variable]: "yes" });
    assert.equal(res.code, 2, `R14-release-7: ${input} 'yes' stops the run`);
    assert.ok(res.text.includes(`::error::Input '${input}' must be`), res.text);
  }
  const defaults = runStep(auditStep, { DSAF_FAIL_ON_FLOOR: "", DSAF_UPLOAD_SARIF: " FALSE " }).outputs; // the audit itself cannot start here
  for (const line of ["fail-on-floor=true", "fail-on-new=false", "fail-on-doctor=false", "run-doctor=false", "upload-sarif=false", "comment-pr=true"]) {
    assert.ok(defaults.split("\n").includes(line), `R14-release-7: ${line} in ${defaults}`);
  }

  // R14-release-8: the CLI's exit code is the verdict, except for an old CLI that counts baselined findings in it.
  const summary = path.join(tmp, "gate-summary.json");
  const gate = (data, env = {}) => {
    fs.writeFileSync(summary, JSON.stringify(data));
    return runStep("Enforce Floor Gate", { FAIL_ON_FLOOR: "true", FAIL_ON_DOCTOR: "false", FAIL_ON_NEW: "false", AUDIT_EXIT: "0", FLOOR_COUNT: "0", SUMMARY_JSON: summary, ...env });
  };
  const verdict = { status: "complete", gateFailures: [] };
  const baseline = { passed: true, baselinedCount: 3, newFindings: [] };
  const scoped = { AUDIT_EXIT: "1", FAIL_ON_NEW: "true", SCOPE_NEW_APPLIED: "true" };
  const old = { AUDIT_EXIT: "1", FAIL_ON_NEW: "true", FLOOR_COUNT: "3" };
  for (const [want, label, data, env] of [
    [0, "pass", { ciVerdict: verdict }, {}],
    [0, "accepted Floor findings (exit 0) with a verdict", { ciVerdict: verdict }, { FLOOR_COUNT: "2" }],
    [1, "exit 1", { ciVerdict: verdict }, { AUDIT_EXIT: "1" }],
    [1, "exit 1 under fail-on-new although no new finding is listed", { ciVerdict: verdict, findingBaselineDiff: baseline }, scoped],
    [1, "exit 1 and no readable summary", null, scoped],
    [0, "old CLI, only baselined findings", { ciVerdict: verdict, findingBaselineDiff: baseline }, old],
    [1, "old CLI, nothing baselined explains exit 1", { ciVerdict: verdict, findingBaselineDiff: { ...baseline, baselinedCount: 0 } }, old],
    [1, "old CLI, another gate failed", { ciVerdict: { ...verdict, gateFailures: ["unanalysed-files"] }, findingBaselineDiff: baseline }, old],
    [1, "CLI without ciVerdict and Floor findings", {}, { FLOOR_COUNT: "2" }],
    [0, "fail-on-floor false", { ciVerdict: verdict }, { AUDIT_EXIT: "1", FAIL_ON_FLOOR: "false" }],
    [1, "fail-on-floor false, new findings", { ciVerdict: verdict, findingBaselineDiff: { ...baseline, passed: false } }, { ...scoped, FAIL_ON_FLOOR: "false" }],
    [1, "exit 3 with fail-on-floor false", { ciVerdict: verdict }, { AUDIT_EXIT: "3", FAIL_ON_FLOOR: "false" }],
    [1, "doctor", { ciVerdict: verdict }, { FAIL_ON_DOCTOR: "true", DOCTOR_EXIT: "1" }],
  ]) {
    assert.equal(gate(data, env).code, want, `R14-release-8: ${label}`);
  }
  // R14-release-12: an older CLI reports skipped files by the status only, not in gateFailures; that is not a finding.
  const skippedFiles = gate({ ciVerdict: { status: "partial", gateFailures: [], files: { skipped: 2 } } }, { AUDIT_EXIT: "1" });
  assert.match(skippedFiles.text, /gate failed: files that were not analysed \(2 skipped\)/, "R14-release-12");
  assert.equal(skippedFiles.code, 1);
}

const isTrueInput = (val) => String(val ?? "").trim().toLowerCase() === "true";
const mode = process.argv[2] === "doctor" ? "doctor" : "audit";
const repoRoot = fs.realpathSync(process.cwd());
const cwdAbs = path.resolve(process.cwd());

const rawTarget = (process.env.DSAF_TARGET || ".").trim() || ".";
const rawScope = (process.env.DSAF_SCOPE || "").trim();
const rawOutDir = (process.env.DSAF_OUT_DIR || "").trim();
const rawSarif = (process.env.DSAF_SARIF_FILE || "").trim();
const rawVer = (process.env.DSAF_VERSION || "").trim();
const rawConfig = (process.env.DSAF_CONFIG || "").trim();
const rawFindingBaseline = (process.env.DSAF_FINDING_BASELINE || "").trim();
const rawSarifCategory = (process.env.DSAF_SARIF_CATEGORY || "").trim();

const ci = process.platform === "darwin" || process.platform === "win32";
const norm = (p) => (ci ? p.toLowerCase() : p);

const isWithin = (root, child) => {
  const r = path.relative(norm(root), norm(child));
  return r === "" || (r !== ".." && !r.startsWith(".." + path.sep) && !path.isAbsolute(r));
};

const fail = (msg) => {
  console.error(msg);
  process.exit(2);
};

const assertRawPathNoSymlinks = (rawSpec, label) => {
  let relRaw = rawSpec;
  if (path.isAbsolute(rawSpec)) {
    const lexAbs = path.resolve(rawSpec);
    if (isWithin(repoRoot, lexAbs)) {
      relRaw = path.relative(repoRoot, lexAbs);
    } else if (isWithin(cwdAbs, lexAbs)) {
      relRaw = path.relative(cwdAbs, lexAbs);
    } else {
      fail(`ERROR: Input '${label}' (${rawSpec}) escapes repository root.`);
    }
  } else {
    const lexAbs = path.resolve(repoRoot, rawSpec);
    if (!isWithin(repoRoot, lexAbs)) {
      fail(`ERROR: Input '${label}' (${rawSpec}) escapes repository root.`);
    }
  }
  const segs = String(relRaw).split(/[\\/]+/).filter(Boolean);
  let cur = repoRoot;
  for (let idx = 0; idx < segs.length; idx++) {
    const s = segs[idx];
    if (s === ".") continue;
    if (s === "..") {
      if (norm(cur) === norm(repoRoot)) {
        fail(`ERROR: Input '${label}' (${rawSpec}) escapes repository root.`);
      }
      cur = path.dirname(cur);
      continue;
    }
    cur = path.join(cur, s);
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch {}
    if (st && st.isSymbolicLink()) {
      fail(`ERROR: Input '${label}' traverses symlink: ${cur}`);
    }
    if (idx < segs.length - 1 && st && !st.isDirectory()) {
      fail(`ERROR: Parent path of '${label}' exists and is not a directory: ${cur}`);
    }
  }
};

const resolveNoCollapse = (baseDir, rawSpec, label) => {
  let root;
  let curSegs;
  let queue;
  if (path.isAbsolute(rawSpec)) {
    root = path.parse(rawSpec).root;
    curSegs = [];
    queue = rawSpec.slice(root.length).split(/[\\/]+/).filter(Boolean);
  } else {
    const absBase = path.isAbsolute(baseDir) ? baseDir : path.resolve(baseDir);
    root = path.parse(absBase).root;
    curSegs = [];
    queue = [
      ...absBase.slice(root.length).split(/[\\/]+/).filter(Boolean),
      ...rawSpec.split(/[\\/]+/).filter(Boolean),
    ];
  }
  let hops = 0;
  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (curSegs.length > 0) curSegs.pop();
      continue;
    }
    const probe = curSegs.length > 0 ? path.join(root, ...curSegs, seg) : path.join(root, seg);
    let lst = null;
    try {
      lst = fs.lstatSync(probe);
    } catch {}
    if (lst && lst.isSymbolicLink()) {
      hops++;
      if (hops > 40) {
        fail(`ERROR: Too many symbolic link hops resolving ${label}: ${rawSpec}`);
      }
      const targetLink = fs.readlinkSync(probe);
      if (path.isAbsolute(targetLink)) {
        root = path.parse(targetLink).root;
        curSegs = [];
        queue = [...targetLink.slice(root.length).split(/[\\/]+/).filter(Boolean), ...queue];
      } else {
        queue = [...targetLink.split(/[\\/]+/).filter(Boolean), ...queue];
      }
      continue;
    }
    if (lst) {
      const cp = fs.realpathSync(probe);
      root = path.parse(cp).root;
      curSegs = cp.slice(root.length).split(/[\\/]+/).filter(Boolean);
    } else {
      curSegs.push(seg);
    }
  }
  return curSegs.length > 0 ? path.join(root, ...curSegs) : root;
};

const assertNotSymlink = (p, label) => {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) {
      fail(`ERROR: Refusing to overwrite symlinked ${label}: ${p}`);
    }
  } catch {}
};

const assertAncestorsValid = (resolvedAbs, label) => {
  const relDir = path.relative(repoRoot, path.dirname(resolvedAbs));
  if (!relDir || relDir === ".") return;
  const segs = relDir.split(path.sep).filter(Boolean);
  let cur = repoRoot;
  for (const s of segs) {
    cur = path.join(cur, s);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        fail(`ERROR: Parent directory of '${label}' is a symlink: ${cur}`);
      }
      if (!fs.statSync(cur).isDirectory()) {
        fail(`ERROR: Parent path of '${label}' exists and is not a directory: ${cur}`);
      }
    } catch {}
  }
};

const resolveExistingRepoFile = (rawSpec, label) => {
  if (!rawSpec) return "";
  assertRawPathNoSymlinks(rawSpec, label);
  const resolved = resolveNoCollapse(repoRoot, rawSpec, label);
  if (!isWithin(repoRoot, resolved)) {
    fail(`ERROR: Input '${label}' (${rawSpec}) escapes repository root.`);
  }
  assertAncestorsValid(resolved, label);
  assertNotSymlink(resolved, label);
  assertNotSymlink(path.resolve(repoRoot, rawSpec), label);
  if (!fs.existsSync(resolved)) {
    fail(`ERROR: Input '${label}' file not found: ${rawSpec}`);
  }
  if (!fs.statSync(resolved).isFile()) {
    fail(`ERROR: Input '${label}' must be a regular file: ${rawSpec}`);
  }
  return path.relative(repoRoot, resolved).replace(/\\/g, "/");
};

if (rawVer && rawVer !== "bundled" && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rawVer)) {
  fail(`ERROR: Input 'dsaf-version' (${rawVer}) must be 'bundled' or a valid npm version/dist-tag.`);
}
// The category becomes runs[].automationDetails.id in the SARIF ("<category>/"), which Code Scanning keys uploads on.
if (rawSarifCategory && !/^[A-Za-z0-9](?:[A-Za-z0-9._-]|\/(?!\/))*$/.test(rawSarifCategory.replace(/\/+$/, ""))) {
  fail(`ERROR: Input 'sarif-category' (${rawSarifCategory}) must start with a letter or digit and hold only letters, digits, '.', '_', '-' and single '/'.`);
}
const sarifCategory = rawSarifCategory.replace(/\/+$/, "");
if (!rawOutDir) {
  fail("ERROR: Input 'out-dir' must be a non-empty path.");
}

assertRawPathNoSymlinks(rawOutDir, "out-dir");
const resolvedOutDir = resolveNoCollapse(repoRoot, rawOutDir, "out-dir");
if (!isWithin(repoRoot, resolvedOutDir)) {
  fail(`ERROR: Input 'out-dir' (${rawOutDir}) escapes repository root.`);
}
assertAncestorsValid(resolvedOutDir, "out-dir");
assertNotSymlink(resolvedOutDir, "out-dir");
assertNotSymlink(path.resolve(repoRoot, rawOutDir), "out-dir");
if (fs.existsSync(resolvedOutDir) && !fs.statSync(resolvedOutDir).isDirectory()) {
  fail(`ERROR: Input 'out-dir' exists and is not a directory: ${rawOutDir}`);
}
const canonOutRel = path.relative(repoRoot, resolvedOutDir).replace(/\\/g, "/") || ".";

const realTarget = resolveNoCollapse(repoRoot, rawTarget, "target");
if (!isWithin(repoRoot, realTarget)) {
  fail(`ERROR: Input 'target' (${rawTarget}) escapes repository root.`);
}
if (!fs.existsSync(realTarget)) {
  fail(`ERROR: Input 'target' not found: ${rawTarget}`);
}
if (!fs.statSync(realTarget).isDirectory()) {
  fail(`ERROR: Input 'target' must be a directory; got file '${rawTarget}'.`);
}
const relTarget = path.relative(repoRoot, realTarget).replace(/\\/g, "/");
const scopeIsNewKeyword = mode === "audit" && rawScope.toLowerCase() === "new";
let cliScope = "";
if (rawScope) {
  if (rawScope.toLowerCase() === "new") {
    // 'scope: new' selects unbaselined-only gating in audit-pipeline (--scope new / --scope-new), not a subdirectory;
    // doctor has no such keyword, so omit it in doctor mode while preserving any subdirectory target scope.
    if (mode === "audit") {
      if (relTarget !== "" && !relTarget.startsWith("..")) {
        cliScope = relTarget.toLowerCase() === "new" ? `./${relTarget}` : relTarget;
      } else {
        cliScope = "new";
      }
    } else if (relTarget !== "" && !relTarget.startsWith("..")) {
      cliScope = relTarget.toLowerCase() === "new" ? `./${relTarget}` : relTarget;
    }
  } else {
    const effScope = resolveNoCollapse(realTarget, rawScope, "scope");
    if (!isWithin(realTarget, effScope)) {
      fail(`ERROR: Input 'scope' (${rawScope}) escapes target '${rawTarget}'.`);
    }
    if (!fs.existsSync(effScope) || !fs.statSync(effScope).isDirectory()) {
      fail(`ERROR: Input 'scope' directory not found: ${rawScope}`);
    }
    cliScope = path.relative(repoRoot, effScope).replace(/\\/g, "/") || relTarget;
  }
} else if (relTarget !== "" && !relTarget.startsWith("..")) {
  cliScope = relTarget;
}
if (!scopeIsNewKeyword && cliScope && cliScope.toLowerCase() === "new") {
  cliScope = `./${cliScope}`;
}

const canonConfigRel = resolveExistingRepoFile(rawConfig, "config");

if (mode === "doctor") {
  const docFile = path.join(resolvedOutDir, "doctor.json");
  assertNotSymlink(docFile, "doctor.json");
  if (fs.existsSync(docFile) && !fs.statSync(docFile).isFile()) {
    fail(`ERROR: Output target is not a file: ${docFile}`);
  }
  if (rawSarif) {
    assertRawPathNoSymlinks(rawSarif, "sarif-file");
    const directSarif = resolveNoCollapse(repoRoot, rawSarif, "sarif-file");
    if (!isWithin(repoRoot, directSarif)) {
      fail(`ERROR: Input 'sarif-file' (${rawSarif}) escapes repository root.`);
    }
    if (norm(docFile) === norm(directSarif) || isWithin(docFile, directSarif) || isWithin(directSarif, docFile)) {
      fail(`ERROR: Input 'sarif-file' (${rawSarif}) collides with doctor output path 'doctor.json'.`);
    }
  }
  const docOutRel = canonOutRel === "." ? "doctor.json" : `${canonOutRel}/doctor.json`;
  process.stdout.write(JSON.stringify([".", cliScope, docOutRel, canonConfigRel]));
  process.exit(0);
}

const OUT_RESERVED = [
  "audit-summary.json",
  "audit-summary.md",
  "recon.json",
  "tokens.json",
  "runtime.json",
  "figma-diff.json",
  "figma-diff.md",
  "audit-diff.md",
  ...(isTrueInput(process.env.DSAF_RUN_DOCTOR) ? ["doctor.json"] : []),
  ...(isTrueInput(process.env.DSAF_EXTRA_REPORTS)
    ? ["junit.xml", "gl-code-quality-report.json", "metrics.json", "wcag-summary.md"]
    : []),
];

let canonSarifRel = "";
if (rawSarif) {
  assertRawPathNoSymlinks(rawSarif, "sarif-file");
  const directSarif = resolveNoCollapse(repoRoot, rawSarif, "sarif-file");
  if (!isWithin(repoRoot, directSarif)) {
    fail(`ERROR: Input 'sarif-file' (${rawSarif}) escapes repository root.`);
  }
  assertAncestorsValid(directSarif, "sarif-file");
  assertNotSymlink(directSarif, "sarif-file");
  assertNotSymlink(path.resolve(repoRoot, rawSarif), "sarif-file");
  if (fs.existsSync(directSarif) && !fs.statSync(directSarif).isFile()) {
    fail(`ERROR: Input 'sarif-file' exists and is not a file: ${rawSarif}`);
  }
  if (norm(directSarif) === norm(resolvedOutDir) || isWithin(directSarif, resolvedOutDir)) {
    fail(`ERROR: Input 'sarif-file' (${rawSarif}) collides with audit output directory.`);
  }
  for (const fname of OUT_RESERVED) {
    const p = path.join(resolvedOutDir, fname);
    if (norm(directSarif) === norm(p) || isWithin(p, directSarif) || isWithin(directSarif, p)) {
      fail(`ERROR: Input 'sarif-file' (${rawSarif}) collides with reserved output path '${fname}'.`);
    }
  }
  canonSarifRel = path.relative(repoRoot, directSarif).replace(/\\/g, "/");
}

for (const fname of OUT_RESERVED) {
  const p = path.join(resolvedOutDir, fname);
  assertNotSymlink(p, fname);
  if (fs.existsSync(p) && !fs.statSync(p).isFile()) {
    fail(`ERROR: Output target is not a file: ${p}`);
  }
}

const canonBaselineRel = resolveExistingRepoFile(rawFindingBaseline, "finding-baseline");

process.stdout.write(JSON.stringify([".", cliScope, canonOutRel, canonSarifRel, canonConfigRel, canonBaselineRel, sarifCategory]));
