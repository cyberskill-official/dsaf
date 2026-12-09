#!/usr/bin/env node
/**
 * Project and organisation policy file (D4).
 * DSAF v2026.12.4 — `dsaf.config.json` loader: extends, profile, ruleSet, rules, ignores, locked, config hash.
 *
 * {
 *   "extends": "../org-policy/dsaf.config.json" | "@org/dsaf-policy" | [ ... ],
 *   "profile": "wcag22-aa",                 // gate profile (see ci-report.mjs GATE_PROFILES)
 *   "ruleSet": "2026.12",                   // pin the gate to the rules of a version
 *   "rules": { "dsaf/hardcoded-color": "error", "dsaf/craft-tiny-text": "off" },   // off | warn | error
 *   "ignores": ["legacy/**", "**\/*.generated.css"],
 *   "failOnUnanalysed": true,
 *   "maxFileSize": 2000000,
 *   "locked": ["profile", "dsaf/a11y-image-alt"]   // a config that extends this one may not change these
 * }
 *
 * The nearest dsaf.config.json from the target directory up to the repository root (the directory holding .git)
 * is used. Nothing above the repository root is ever read. Unknown keys are an error (exit 2), not ignored.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { escCtl, safeErr } from "./term-safe.mjs";

export const CONFIG_VERSION = "2026.12.4";
export const CONFIG_FILE = "dsaf.config.json";
const KEYS = ["$schema", "extends", "profile", "ruleSet", "rules", "ignores", "failOnUnanalysed", "maxFileSize", "allowFloorWaivers", "locked"];
const PROFILES = ["wcag22-aa", "wcag21-aa", "design-system", "strict"];
const LEVELS = ["off", "warn", "error"];

const fail = (file, msg) => {
  throw new Error(escCtl(`${file}: ${msg}`)); // keys, rule ids, extends specs and JSON.parse snippets come from the file: no control character reaches a log
};

/** Nearest config from startDir up to (and including) the repository root; never above it. */
export function findConfig(startDir) {
  let dir = resolve(startDir);
  if (existsSync(dir) && statSync(dir).isFile()) dir = dirname(dir);
  const chain = [];
  for (let cur = dir; ; cur = dirname(cur)) {
    chain.push(cur);
    if (existsSync(join(cur, ".git"))) break;
    if (dirname(cur) === cur) {
      // Not inside a repository: only the target directory itself counts.
      chain.length = 1;
      break;
    }
  }
  for (const d of chain) {
    const p = join(d, CONFIG_FILE);
    if (existsSync(p)) return p;
  }
  return null;
}

function readOne(file) {
  let json;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    fail(file, `cannot be read as JSON (${err.message})`);
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) fail(file, "must be a JSON object");
  for (const k of Object.keys(json)) if (!KEYS.includes(k)) fail(file, `unknown key "${k}" (allowed: ${KEYS.join(", ")})`);
  if (json.profile !== undefined && !PROFILES.includes(json.profile)) fail(file, `"profile" must be one of ${PROFILES.join(", ")}`);
  if (json.ruleSet !== undefined && !/^\d+\.\d+(?:\.\d+)?$/.test(String(json.ruleSet))) fail(file, `"ruleSet" must be a version such as "2026.12"`);
  if (json.rules !== undefined) {
    if (!json.rules || typeof json.rules !== "object" || Array.isArray(json.rules)) fail(file, `"rules" must be an object`);
    for (const [id, lvl] of Object.entries(json.rules)) if (!LEVELS.includes(lvl)) fail(file, `rule "${id}" must be one of ${LEVELS.join(", ")}`);
  }
  for (const k of ["ignores", "locked"]) {
    if (json[k] !== undefined && !(Array.isArray(json[k]) && json[k].every((x) => typeof x === "string" && x))) fail(file, `"${k}" must be an array of non-empty strings`);
  }
  if (json.failOnUnanalysed !== undefined && typeof json.failOnUnanalysed !== "boolean") fail(file, `"failOnUnanalysed" must be true or false`);
  if (json.allowFloorWaivers !== undefined && typeof json.allowFloorWaivers !== "boolean") fail(file, `"allowFloorWaivers" must be true or false`);
  if (json.maxFileSize !== undefined && !(Number.isInteger(json.maxFileSize) && json.maxFileSize >= 0)) fail(file, `"maxFileSize" must be a whole number of bytes`);
  return json;
}

function resolveExtends(spec, fromFile) {
  const base = dirname(fromFile);
  if (spec.startsWith(".") || isAbsolute(spec)) {
    const p = resolve(base, spec);
    return existsSync(p) && statSync(p).isDirectory() ? join(p, CONFIG_FILE) : p;
  }
  // Bare specifier: an installed package that ships a dsaf.config.json (or the file path inside one).
  for (let cur = base; ; cur = dirname(cur)) {
    const p = join(cur, "node_modules", spec);
    if (existsSync(p)) return statSync(p).isDirectory() ? join(p, CONFIG_FILE) : p;
    if (dirname(cur) === cur) break;
  }
  return fail(fromFile, `cannot resolve "extends": "${spec}" (not a path and not found in node_modules)`);
}

const RANK = { off: 0, warn: 1, error: 2 };

/** A locked name may only be kept or strengthened: `cand` (the values a config brings) is checked against `base` (what was merged before it, with its locks). */
function assertLocks(cand, base, file) {
  for (const name of base.locked) {
    const by = base.lockedBy[name];
    if (PROFILES.includes(cand.profile) && name === "profile" && cand.profile !== base.profile) fail(file, `"profile" is locked by ${by}`);
    for (const k of ["ruleSet", "failOnUnanalysed", "maxFileSize", "allowFloorWaivers", "ignores"]) {
      if (name === k && cand[k] !== undefined && JSON.stringify(cand[k]) !== JSON.stringify(base[k])) fail(file, `"${k}" is locked by ${by}`);
    }
    if (cand.rules && cand.rules[name] !== undefined && RANK[cand.rules[name]] < RANK[base.rules[name] ?? "error"]) {
      fail(file, `rule "${name}" is locked by ${by} and cannot be lowered to "${cand.rules[name]}"`);
    }
  }
}

/** What config `a` would change in `b` when both are parents of one file: the values `b` does not set itself, and ignores `b` does not have (ignores add up). */
function siblingView(a, b) {
  const extra = a.ignores.filter((g) => !b.ignores.includes(g));
  return {
    ...Object.fromEntries(["profile", "ruleSet", "failOnUnanalysed", "maxFileSize", "allowFloorWaivers"].filter((k) => a[k] !== undefined).map((k) => [k, a[k]])),
    rules: a.rules,
    ignores: extra.length > 0 ? extra : undefined,
  };
}

function loadChain(file, seen = []) {
  if (seen.includes(file)) fail(file, `"extends" cycle: ${[...seen, file].join(" -> ")}`);
  if (seen.length > 8) fail(file, `"extends" chain is deeper than 8`);
  if (!existsSync(file)) fail(seen[seen.length - 1] || file, `extended config not found: ${file}`);
  const own = readOne(file);
  const parents = own.extends === undefined ? [] : Array.isArray(own.extends) ? own.extends : [own.extends];
  let merged = { rules: {}, ignores: [], locked: [], lockedBy: {}, sources: [] };
  for (const spec of parents) {
    if (typeof spec !== "string" || !spec) fail(file, `"extends" must be a string or an array of strings`);
    const parent = loadChain(resolveExtends(spec, file), [...seen, file]);
    // Locks hold between sibling parents too: a later parent may not lower what an earlier one locked, and a value an
    // earlier parent set does not survive under a later parent's lock unless that parent sets the name itself.
    assertLocks(siblingView(parent, merged), merged, file);
    const survives = siblingView(merged, parent);
    for (const k of ["profile", "ruleSet", "failOnUnanalysed", "maxFileSize", "allowFloorWaivers"]) if (parent[k] !== undefined) delete survives[k];
    survives.rules = Object.fromEntries(Object.entries(merged.rules).filter(([id]) => parent.rules[id] === undefined));
    assertLocks(survives, parent, file);
    merged = {
      ...merged,
      ...parent,
      rules: { ...merged.rules, ...parent.rules },
      ignores: [...merged.ignores, ...parent.ignores],
      locked: [...merged.locked, ...parent.locked],
      lockedBy: { ...merged.lockedBy, ...parent.lockedBy },
      sources: [...merged.sources, ...parent.sources],
    };
  }
  // A locked name may only be kept or strengthened by a config that extends the one that locked it.
  assertLocks(own, merged, file);
  const out = {
    ...merged,
    ...Object.fromEntries(["profile", "ruleSet", "failOnUnanalysed", "maxFileSize", "allowFloorWaivers"].filter((k) => own[k] !== undefined).map((k) => [k, own[k]])),
    rules: { ...merged.rules, ...(own.rules || {}) },
    ignores: [...merged.ignores, ...(own.ignores || [])],
    locked: [...new Set([...merged.locked, ...(own.locked || [])])],
    lockedBy: { ...Object.fromEntries((own.locked || []).map((n) => [n, file])), ...merged.lockedBy },
    sources: [...merged.sources, file],
  };
  return out;
}

/** Load the effective config for a target, or null when there is none. Throws on any invalid config. */
export function loadConfig(startDir, { configPath = null } = {}) {
  const file = configPath ? resolve(configPath) : findConfig(startDir);
  if (!file) return null;
  if (!existsSync(file)) throw new Error(`Config not found: ${file}`);
  const c = loadChain(file);
  const effective = {
    ...(c.profile !== undefined ? { profile: c.profile } : {}),
    ...(c.ruleSet !== undefined ? { ruleSet: String(c.ruleSet) } : {}),
    rules: Object.fromEntries(Object.entries(c.rules).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    ignores: c.ignores,
    ...(c.failOnUnanalysed !== undefined ? { failOnUnanalysed: c.failOnUnanalysed } : {}),
    ...(c.maxFileSize !== undefined ? { maxFileSize: c.maxFileSize } : {}),
    ...(c.allowFloorWaivers !== undefined ? { allowFloorWaivers: c.allowFloorWaivers } : {}),
    locked: [...c.locked].sort(),
  };
  const hash = createHash("sha256").update(JSON.stringify(effective)).digest("hex").slice(0, 12);
  return { path: file, sources: c.sources, hash, ...effective };
}

/** `ignores` globs (`*`, `**`, `?`) against a posix path relative to the config's directory. */
export function ignoreMatcher(config) {
  if (!config || !config.ignores || config.ignores.length === 0) return () => false;
  const res = config.ignores.map((g) => {
    const body = g
      .replace(/^\.\//, "")
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*\//g, "\u0000")
      .replace(/\*\*/g, "\u0001")
      .replace(/\*/g, "[^/]*")
      .replace(/\?/g, "[^/]")
      .replace(/\u0000/g, "(?:.*/)?")
      .replace(/\u0001/g, ".*");
    return new RegExp(`^${body}${g.endsWith("/") ? ".*" : "(?:/.*)?"}$`);
  });
  return (relPath) => res.some((re) => re.test(String(relPath).replace(/\\/g, "/")));
}

/** Apply `rules` levels: off removes the finding, warn makes it Reflex, error makes it Floor. Runs after the profile. */
export function applyConfigRules(findings, config) {
  if (!config || !config.rules || Object.keys(config.rules).length === 0) return findings;
  const out = [];
  for (const f of findings) {
    const lvl = f && config.rules[f.ruleId];
    if (lvl === "off") continue;
    if (lvl === "warn" && f.tier !== "reflex") out.push({ ...f, tier: "reflex", severity: "warning", demotedBy: `profile:config ${config.hash}` });
    else if (lvl === "error" && f.tier !== "floor") {
      const { demotedBy: _dropped, ...rest } = f;
      out.push({ ...rest, tier: "floor", severity: "error", raisedBy: `config ${config.hash}` });
    } else out.push(f);
  }
  return out;
}

function runSelfTest() {
  const root = mkdtempSync(join(tmpdir(), "dsaf-config-"));
  try {
    const w = (rel, obj) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), typeof obj === "string" ? obj : JSON.stringify(obj));
    };
    mkdirSync(join(root, "repo", ".git"), { recursive: true });
    w("dsaf.config.json", { profile: "strict" }); // above the repository root: must never be read
    w("org/dsaf.config.json", { profile: "wcag22-aa", rules: { "dsaf/a11y-image-alt": "error", "dsaf/hardcoded-color": "warn" }, locked: ["profile", "dsaf/a11y-image-alt"] });
    w("repo/dsaf.config.json", { extends: "../org", rules: { "dsaf/hardcoded-color": "off", "dsaf/craft-tiny-text": "error" }, ignores: ["legacy/**", "**/*.gen.css"] });
    mkdirSync(join(root, "repo", "packages", "web"), { recursive: true });

    const cfg = loadConfig(join(root, "repo", "packages", "web"));
    assert.equal(cfg.path, join(root, "repo", "dsaf.config.json"), "nearest config up to the repo root");
    assert.equal(cfg.profile, "wcag22-aa");
    assert.deepEqual(cfg.rules, { "dsaf/a11y-image-alt": "error", "dsaf/craft-tiny-text": "error", "dsaf/hardcoded-color": "off" });
    assert.match(cfg.hash, /^[0-9a-f]{12}$/);
    assert.equal(loadConfig(join(root, "repo")).hash, cfg.hash, "hash depends on content, not on where it is loaded from");

    rmSync(join(root, "repo", "dsaf.config.json"));
    assert.equal(loadConfig(join(root, "repo", "packages", "web")), null, "a config above the repository root is not used");

    w("repo/dsaf.config.json", { extends: "../org", rules: { "dsaf/a11y-image-alt": "off" } });
    assert.throws(() => loadConfig(join(root, "repo")), /locked by .*org/);
    w("repo/dsaf.config.json", { extends: "../org", profile: "strict" });
    assert.throws(() => loadConfig(join(root, "repo")), /"profile" is locked/);
    w("repo/dsaf.config.json", { rulez: {} });
    assert.throws(() => loadConfig(join(root, "repo")), /unknown key "rulez"/);
    w("repo/dsaf.config.json", { allowFloorWaivers: "yes" });
    assert.throws(() => loadConfig(join(root, "repo")), /"allowFloorWaivers" must be true or false/);
    w("repo/dsaf.config.json", { allowFloorWaivers: true });
    assert.equal(loadConfig(join(root, "repo")).allowFloorWaivers, true, "D5: Floor exceptions via .dsaf/waivers.json are opt-in");
    w("org/dsaf.config.json", { locked: ["allowFloorWaivers"] });
    w("repo/dsaf.config.json", { extends: "../org", allowFloorWaivers: true });
    assert.throws(() => loadConfig(join(root, "repo")), /"allowFloorWaivers" is locked/);
    // A second parent may not weaken what the first one locked, in either order; a harmless second parent is fine.
    w("org/dsaf.config.json", { profile: "strict", rules: { "dsaf/a11y-image-alt": "error" }, locked: ["profile", "dsaf/a11y-image-alt", "allowFloorWaivers"], allowFloorWaivers: false });
    for (const [weak, re] of [[{ profile: "design-system" }, /"profile" is locked by .*org/], [{ rules: { "dsaf/a11y-image-alt": "off" } }, /rule "dsaf\/a11y-image-alt" is locked by .*org/], [{ allowFloorWaivers: true }, /"allowFloorWaivers" is locked by .*org/]]) {
      w("repo/weak.json", weak);
      w("repo/dsaf.config.json", { extends: ["../org", "./weak.json"] });
      assert.throws(() => loadConfig(join(root, "repo")), re, "a later sibling parent cannot weaken a lock");
    }
    w("org/dsaf.config.json", { locked: ["allowFloorWaivers", "dsaf/a11y-image-alt"] });
    w("repo/weak.json", { allowFloorWaivers: true });
    w("repo/dsaf.config.json", { extends: ["./weak.json", "../org"] });
    assert.throws(() => loadConfig(join(root, "repo")), /"allowFloorWaivers" is locked by .*org/, "an earlier sibling's value does not survive a lock that leaves the name unset");
    w("org/dsaf.config.json", { profile: "strict", rules: { "dsaf/a11y-image-alt": "warn" }, ignores: ["vendor/**"], locked: ["profile", "dsaf/a11y-image-alt", "ignores"] });
    w("repo/weak.json", { extends: "../org", rules: { "dsaf/a11y-image-alt": "error", "dsaf/hardcoded-color": "off" } });
    w("repo/dsaf.config.json", { extends: ["../org", "./weak.json"] });
    assert.deepEqual([loadConfig(join(root, "repo")).profile, loadConfig(join(root, "repo")).rules["dsaf/a11y-image-alt"]], ["strict", "error"], "a second parent that keeps or raises locked names loads");
    w("repo/dsaf.config.json", { ["bad" + String.fromCharCode(10) + "::error::x" + String.fromCharCode(27)]: 1 });
    assert.throws(() => loadConfig(join(root, "repo")), (err) => !/[\u0000-\u001f\u007f-\u009f]/.test(err.message) && err.message.includes("bad\\x0a::error::x\\x1b"), "config error text carries no control character");
    w("org/dsaf.config.json", { locked: ["allowFloorWaivers"] });
    w("repo/dsaf.config.json", "{ not json");
    assert.throws(() => loadConfig(join(root, "repo")), /cannot be read as JSON/);
    w("repo/dsaf.config.json", { extends: "./dsaf.config.json" });
    assert.throws(() => loadConfig(join(root, "repo")), /cycle/);

    const m = ignoreMatcher({ ignores: ["legacy/**", "**/*.gen.css", "docs/"] });
    assert.deepEqual(
      ["legacy/a.css", "src/legacy/a.css", "src/x.gen.css", "x.gen.css", "docs/a/b.html", "src/a.css"].map(m),
      [true, false, true, true, true, false]
    );

    const applied = applyConfigRules(
      [
        { ruleId: "dsaf/hardcoded-color", tier: "reflex" },
        { ruleId: "dsaf/craft-tiny-text", tier: "reflex" },
        { ruleId: "dsaf/a11y-label", tier: "floor" },
      ],
      { hash: "abc", rules: { "dsaf/hardcoded-color": "off", "dsaf/craft-tiny-text": "error", "dsaf/a11y-label": "warn" } }
    );
    assert.deepEqual(applied.map((f) => `${f.ruleId}:${f.tier}`), ["dsaf/craft-tiny-text:floor", "dsaf/a11y-label:reflex"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log("DSAF_CONFIG_SELF_TEST_PASSED (nearest-in-repo + extends + locked + unknown key + ignores + rule levels)");
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--self-test")) process.exit(runSelfTest());
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log("Usage: dsaf config [dir]\nPrints the effective dsaf.config.json for <dir> (default: current directory) as JSON, with `extends` resolved; prints null when no config applies. Exit 2 on an invalid config.");
    process.exit(0);
  }
  try {
    const cfg = loadConfig(process.argv[2] || ".");
    console.log(JSON.stringify(cfg, null, 2));
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }
}
