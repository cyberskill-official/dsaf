#!/usr/bin/env node
/**
 * Project and organisation policy file (D4).
 * DSAF — `dsaf.config.json` loader: extends, profile, ruleSet, rules, ignores, locked, config hash.
 *
 * {
 *   "extends": "../org-policy/dsaf.config.json" | "@org/dsaf-policy" | [ ... ],
 *   "profile": "wcag22-aa",                 // gate profile (see ci-report.mjs GATE_PROFILES)
 *   "ruleSet": "2026.12",                   // pin the gate to the rules of a version
 *   "rules": { "dsaf/hardcoded-color": "error", "dsaf/craft-tiny-text": "off" },   // off | warn | error
 *   "ignores": ["legacy/**", "**\/*.generated.css"],
 *   "defaultIgnores": true,                 // false: only node_modules and dot-directories are left out by default
 *   "failOnUnanalysed": true,
 *   "vendored": ["src/lib/registry/styles/**"],  // vendored or generated paths: their findings are reported at Finish
 *   "gateVendored": false,                  // true: vendored and generated files gate like authored code
 *   "trustVendoredMarkers": false,          // true: a marker a file carries (DO NOT EDIT, @generated) lowers its Floor findings too
 *   "lowerStoryFloor": false,               // true: Floor findings in story and example files are reported at Reflex too
 *   "externalVarPrefixes": ["--acme-"],     // CSS custom properties that a stylesheet outside the project defines
 *   "maxFileSize": 2000000,
 *   "locked": ["profile", "dsaf/a11y-image-alt"],  // a config that extends this one may not change these
 *   "customRules": [ { "id": "custom/no-margin-left", "message": "...", "level": "warn",
 *                      "declaration": { "property": "margin-left" } } ]   // declarative project rules (custom-rules.mjs)
 * }
 *
 * The nearest dsaf.config.json from the target directory up to the repository root (the directory holding .git)
 * is used. Nothing above the repository root is ever read. Unknown keys are an error (exit 2), not ignored.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { emitErrorJsonAndExit, isDirectCliEntry } from "./command-manifest.mjs";
import { decodeSourceBytes, trySymlink, slashPath } from "./lib/fs-safe.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { mergeCustomRules, validateCustomRules } from "./custom-rules.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const CONFIG_VERSION = DSAF_VERSION;
export const CONFIG_FILE = "dsaf.config.json";
/** `externalVarPrefixes`: whole name segments (`--acme-`), so that `--b` cannot hide every `--brand-*` token. */
export const isExternalVarPrefixList = (v) => Array.isArray(v) && v.every((x) => typeof x === "string" && /^--\w[\w-]*[-_]$/.test(x));
export const EXTERNAL_VAR_PREFIXES_EXPECTED = 'must be an array of custom property prefixes such as "--acme-" (starting with "--" and ending with "-" or "_")';
const KEYS = ["$schema", "extends", "profile", "ruleSet", "rules", "ignores", "failOnUnanalysed", "maxFileSize", "allowFloorWaivers", "locked", "customRules", "vendored", "gateVendored", "trustVendoredMarkers", "lowerStoryFloor", "defaultIgnores", "externalVarPrefixes"];
// Keys with one value per config: the nearest config that sets one wins.
const SCALAR_KEYS = ["profile", "ruleSet", "failOnUnanalysed", "maxFileSize", "allowFloorWaivers", "gateVendored", "trustVendoredMarkers", "lowerStoryFloor", "defaultIgnores", "externalVarPrefixes"];
// Keys that "locked" pins to their exact value ("profile", rule ids and custom rules have their own checks).
const LOCKABLE_KEYS = [...SCALAR_KEYS.filter((k) => k !== "profile"), "ignores", "vendored"];
const PROFILES = ["wcag22-aa", "wcag21-aa", "design-system", "strict"];
const LEVELS = ["off", "warn", "error"];

const fail = (file, msg) => {
  throw new Error(escCtl(`${file}: ${msg}`)); // keys, rule ids, extends specs and JSON.parse snippets come from the file: no control character reaches a log
};

function resolveRepoChain(startDir) {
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
  return { chain, repoRoot: chain[chain.length - 1] };
}

function canonClosestRealpath(targetPath) {
  let cur = resolve(targetPath);
  const tail = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return cur;
    tail.unshift(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    cur = parent;
  }
  try {
    return join(realpathSync.native(cur), ...tail);
  } catch {
    return resolve(targetPath);
  }
}

function sameCanonPath(a, b) {
  return process.platform === "darwin" || process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isWithinBoundary(boundaryReal, targetPath) {
  const targetReal = canonClosestRealpath(targetPath);
  const ci = process.platform === "darwin" || process.platform === "win32";
  const b = ci ? boundaryReal.toLowerCase() : boundaryReal;
  const t = ci ? targetReal.toLowerCase() : targetReal;
  const rel = relative(b, t);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Nearest config from startDir up to (and including) the repository root; never above it. */
export function findConfig(startDir) {
  const { chain, repoRoot } = resolveRepoChain(startDir);
  let repoReal;
  try {
    repoReal = realpathSync.native(repoRoot);
  } catch {
    repoReal = resolve(repoRoot);
  }
  for (const d of chain) {
    const p = join(d, CONFIG_FILE);
    let st = null;
    try {
      st = lstatSync(p);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        fail(p, `cannot be accessed (${err?.code || err?.message || "error"})`);
      }
    }
    if (!st) continue;
    if (!isWithinBoundary(repoReal, p)) {
      fail(p, `config resolves outside repository root (${repoRoot})`);
    }
    if (!existsSync(p)) {
      fail(p, "config is a broken symlink or unreadable");
    }
    return p;
  }
  return null;
}

function readOne(file) {
  let st;
  try {
    st = statSync(file);
  } catch (err) {
    fail(file, `cannot be read (${err.message})`);
  }
  if (!st.isFile()) fail(file, "must be a regular file");
  if (st.size > 262_144) fail(file, `exceeds 256 KiB size limit (${st.size} bytes)`);
  let rawBytes;
  try {
    rawBytes = readFileSync(file);
  } catch (err) {
    fail(file, `cannot be read (${err.message})`);
  }
  const rawText = decodeSourceBytes(rawBytes);
  if (rawText === null) fail(file, "cannot be read as JSON (binary or undecodable bytes)");
  let json;
  try {
    json = JSON.parse(rawText.replace(/^\uFEFF/, ""));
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
  for (const k of ["ignores", "locked", "vendored"]) {
    if (json[k] !== undefined && !(Array.isArray(json[k]) && json[k].every((x) => typeof x === "string" && x))) fail(file, `"${k}" must be an array of non-empty strings`);
  }
  if (json.failOnUnanalysed !== undefined && typeof json.failOnUnanalysed !== "boolean") fail(file, `"failOnUnanalysed" must be true or false`);
  if (json.allowFloorWaivers !== undefined && typeof json.allowFloorWaivers !== "boolean") fail(file, `"allowFloorWaivers" must be true or false`);
  if (json.gateVendored !== undefined && typeof json.gateVendored !== "boolean") fail(file, `"gateVendored" must be true or false`);
  if (json.trustVendoredMarkers !== undefined && typeof json.trustVendoredMarkers !== "boolean") fail(file, `"trustVendoredMarkers" must be true or false`);
  if (json.lowerStoryFloor !== undefined && typeof json.lowerStoryFloor !== "boolean") fail(file, `"lowerStoryFloor" must be true or false`);
  if (json.externalVarPrefixes !== undefined && !isExternalVarPrefixList(json.externalVarPrefixes)) fail(file, `"externalVarPrefixes" ${EXTERNAL_VAR_PREFIXES_EXPECTED}`);
  if (json.defaultIgnores !== undefined && typeof json.defaultIgnores !== "boolean") fail(file, `"defaultIgnores" must be true or false`);
  if (json.maxFileSize !== undefined && !(Number.isInteger(json.maxFileSize) && json.maxFileSize >= 0)) fail(file, `"maxFileSize" must be a whole number of bytes`);
  if (json.customRules !== undefined) json.customRules = validateCustomRules(json.customRules, (msg) => fail(file, msg));
  return json;
}

function resolveExtends(spec, fromFile, boundaryReal = null) {
  if (spec.includes("\0")) fail(fromFile, `invalid "extends" specifier`);
  const base = dirname(fromFile);
  if (spec.startsWith(".") || isAbsolute(spec)) {
    const p = resolve(base, spec);
    const resolved = existsSync(p) && statSync(p).isDirectory() ? join(p, CONFIG_FILE) : p;
    if (boundaryReal && !isWithinBoundary(boundaryReal, resolved)) {
      fail(fromFile, `"extends" target "${spec}" escapes repository root`);
    }
    return resolved;
  }
  // Bare specifier: an installed package that ships a dsaf.config.json (or the file path inside one).
  for (let cur = base; ; cur = dirname(cur)) {
    if (boundaryReal && !isWithinBoundary(boundaryReal, cur)) break;
    const p = join(cur, "node_modules", spec);
    if (existsSync(p)) {
      const resolved = statSync(p).isDirectory() ? join(p, CONFIG_FILE) : p;
      if (boundaryReal && !isWithinBoundary(boundaryReal, resolved)) {
        fail(fromFile, `"extends" package "${spec}" resolves outside repository root`);
      }
      return resolved;
    }
    if (boundaryReal && sameCanonPath(canonClosestRealpath(cur), boundaryReal)) break;
    if (dirname(cur) === cur) break;
  }
  return fail(fromFile, `cannot resolve "extends": "${spec}" (not a path and not found in node_modules)`);
}

const RANK = { off: 0, warn: 1, error: 2 };

const customRuleBaseRank = (r, explicitBaseRule) => {
  if (explicitBaseRule !== undefined) return RANK[explicitBaseRule];
  if (r?.level === "error") return RANK.error;
  if (r?.level === "warn") return RANK.warn;
  return 0.5; // note > off (0)
};

/** A locked name may only be kept or strengthened: `cand` (the values a config brings) is checked against `base` (what was merged before it, with its locks). */
function assertLocks(cand, base, file) {
  for (const name of base.locked) {
    const by = Object.prototype.hasOwnProperty.call(base.lockedBy || {}, name) ? base.lockedBy[name] : "config";
    if (PROFILES.includes(cand.profile) && name === "profile" && cand.profile !== base.profile) fail(file, `"profile" is locked by ${by}`);
    for (const k of LOCKABLE_KEYS) {
      if (name === k && cand[k] !== undefined && JSON.stringify(cand[k]) !== JSON.stringify(base[k])) fail(file, `"${k}" is locked by ${by}`);
    }
    const baseCustom = Array.isArray(base.customRules) ? base.customRules : [];
    const candRuleVal = cand.rules && Object.prototype.hasOwnProperty.call(cand.rules, name) ? cand.rules[name] : undefined;
    const baseRuleVal = Object.prototype.hasOwnProperty.call(base.rules, name) ? base.rules[name] : undefined;
    const lockedCustomRule = baseCustom.find((r) => r.id === name);
    const minRank = lockedCustomRule ? customRuleBaseRank(lockedCustomRule, baseRuleVal) : RANK[baseRuleVal ?? "error"];
    if (candRuleVal !== undefined && RANK[candRuleVal] < minRank) {
      fail(file, `rule "${name}" is locked by ${by} and cannot be lowered to "${candRuleVal}"`);
    }
    if (name === "customRules" && cand.rules) {
      for (const r of baseCustom) {
        if (!Object.prototype.hasOwnProperty.call(cand.rules, r.id)) continue;
        const cv = cand.rules[r.id];
        if (cv !== undefined && RANK[cv] < customRuleBaseRank(r, base.rules[r.id])) {
          fail(file, `custom rule "${r.id}" is locked by ${by} and cannot be lowered to "${cv}"`);
        }
      }
    }
  }
}

/** Verify a standalone config object does not weaken or drop any setting locked by a workspace config. */
export function assertConfigRespectsLocks(candidateCfg, lockedBaseCfg, label = "config") {
  if (!lockedBaseCfg || !Array.isArray(lockedBaseCfg.locked) || lockedBaseCfg.locked.length === 0) return;
  if (!candidateCfg || typeof candidateCfg !== "object") return;
  const by = lockedBaseCfg.path || "workspace config";
  const baseRules = lockedBaseCfg.rules || {};
  const candRules = candidateCfg.rules || {};
  const baseCustom = Array.isArray(lockedBaseCfg.customRules) ? lockedBaseCfg.customRules : [];
  const candCustom = Array.isArray(candidateCfg.customRules) ? candidateCfg.customRules : [];
  for (const name of lockedBaseCfg.locked) {
    // A locked custom rule (or all of them, "customRules") must reach the candidate unchanged.
    for (const r of baseCustom) {
      if (name !== "customRules" && name !== r.id) continue;
      const c = candCustom.find((x) => x.id === r.id);
      if (!c || JSON.stringify(c) !== JSON.stringify(r)) fail(label, `custom rule "${r.id}" is locked by ${by} and must not be ${c ? "redefined" : "dropped"}`);
    }
    if (name === "customRules") {
      for (const r of baseCustom) {
        const c = candCustom.find((x) => x.id === r.id);
        const hasCandRule = Object.prototype.hasOwnProperty.call(candRules, r.id) && candRules[r.id] !== undefined;
        const candLvl = hasCandRule ? candRules[r.id] : undefined;
        const baseLvl = Object.prototype.hasOwnProperty.call(baseRules, r.id) ? baseRules[r.id] : r.level === "note" ? "note" : r.level;
        const minRank = customRuleBaseRank(r, baseRules[r.id]);
        const candRank = customRuleBaseRank(c || r, candLvl);
        if (candRank === undefined || candRank < minRank) {
          fail(label, `custom rule "${r.id}" is locked at "${baseLvl}" by ${by} and cannot be lowered to "${candLvl ?? (c?.level || r.level)}"`);
        }
      }
      continue;
    }
    if (name === "profile") {
      if (candidateCfg.profile !== lockedBaseCfg.profile) {
        fail(label, `"profile" is locked to ${lockedBaseCfg.profile === undefined ? "unset" : `"${lockedBaseCfg.profile}"`} by ${by}`);
      }
      continue;
    }
    if (LOCKABLE_KEYS.includes(name)) {
      const valOf = (obj) => (name === "ignores" || name === "vendored" ? (Array.isArray(obj?.[name]) ? obj[name] : []) : obj?.[name]);
      if (JSON.stringify(valOf(candidateCfg)) !== JSON.stringify(valOf(lockedBaseCfg))) {
        fail(label, `"${name}" is locked by ${by}`);
      }
      continue;
    }
    const lockedCustom = baseCustom.find((r) => r.id === name);
    const hasBaseRule = Object.prototype.hasOwnProperty.call(baseRules, name) && baseRules[name] !== undefined;
    const baseLvl = hasBaseRule ? baseRules[name] : lockedCustom ? (lockedCustom.level === "note" ? "note" : lockedCustom.level) : "error";
    const minRank = lockedCustom ? customRuleBaseRank(lockedCustom, baseRules[name]) : RANK[baseLvl];
    const candLvl = Object.prototype.hasOwnProperty.call(candRules, name) ? candRules[name] : undefined;
    if ((hasBaseRule || lockedCustom) ? (candLvl !== undefined && RANK[candLvl] < minRank) || (hasBaseRule && candLvl === undefined) : candLvl !== undefined && RANK[candLvl] < minRank) {
      fail(label, `rule "${name}" is locked at "${baseLvl}" by ${by} and cannot be lowered to "${candLvl ?? "default"}"`);
    }
  }
}

/** What config `a` would change in `b` when both are parents of one file: the values `b` does not set itself, and ignores/vendored entries `b` does not have (arrays add up). */
function siblingView(a, b) {
  const extra = (a.ignores || []).filter((g) => !(b.ignores || []).includes(g));
  const extraVendored = (a.vendored || []).filter((g) => !(b.vendored || []).includes(g));
  return {
    ...Object.fromEntries(SCALAR_KEYS.filter((k) => a[k] !== undefined).map((k) => [k, a[k]])),
    rules: a.rules,
    ignores: extra.length > 0 ? extra : undefined,
    vendored: extraVendored.length > 0 ? extraVendored : undefined,
  };
}

/**
 * Which config files lock each name: { name: [file, ...] }. A lock that a config adds on a name does not speak for the
 * configs above it that lock other names, so a reader that needs to know whether two locks belong to the same policy
 * (ci-report.mjs vendoredHeldByLock) compares these lists. Kept off the enumerable fields of a loaded config: the
 * values are host paths and must not reach a report.
 */
const mergeLockSources = (...maps) => {
  const out = Object.create(null);
  for (const m of maps) {
    for (const name of Object.keys(m || {})) {
      const cur = out[name] || (out[name] = []);
      for (const src of m[name] || []) if (!cur.includes(src)) cur.push(src);
    }
  }
  return out;
};
const INLINE_LOCK_SOURCE = "(inline config)";

/**
 * The lock sources of a config (see mergeLockSources), or null when they are not known. A config loaded from files
 * carries them; a plain object passed by a caller is one source for all of its locks. A file-loaded config that lost
 * them (a copy made with spread) gives null, and the reader treats that as the strict case.
 */
export function lockSourcesOf(config) {
  if (!config || !Array.isArray(config.locked)) return null;
  if (config.lockSources && typeof config.lockSources === "object") return config.lockSources;
  if (Array.isArray(config.sources) && config.sources.length > 0) return null;
  return Object.fromEntries(config.locked.map((n) => [n, [INLINE_LOCK_SOURCE]]));
}

/** `target` with the lock sources of every given config, as a non-enumerable `lockSources`. Returns `target`. */
export function withLockSources(target, ...configs) {
  const maps = configs.map((c) => lockSourcesOf(c));
  if (maps.some((m) => m === null)) return target; // unknown stays unknown
  Object.defineProperty(target, "lockSources", { value: mergeLockSources(...maps), enumerable: false, configurable: true, writable: true });
  return target;
}

/**
 * `globs` plus `extra`, each with the absolute directory of the config file that declared it (`dirs` / `extraDirs`,
 * parallel arrays). A glob is relative to its own config's directory, so the same text from two directories is kept
 * twice; the same text from the same directory once.
 */
const appendUniqueGlobs = (globs, dirs, extra, extraDirs) => {
  const key = (g, d) => `${d}\0${g}`;
  const seen = new Set(globs.map((g, i) => key(g, dirs[i])));
  const outGlobs = [...globs];
  const outDirs = [...dirs];
  extra.forEach((g, i) => {
    const k = key(g, extraDirs[i]);
    if (seen.has(k)) return;
    seen.add(k);
    outGlobs.push(g);
    outDirs.push(extraDirs[i]);
  });
  return { globs: outGlobs, dirs: outDirs };
};

/** The declaring directory of every rule of `merged` (a mergeCustomRules result), from the inputs' parallel dir arrays. */
const customRuleDirsOf = (merged, ...inputs) => {
  const byRule = new Map();
  for (const [rules, dirs] of inputs) rules.forEach((r, i) => byRule.set(r, dirs[i]));
  return merged.map((r) => byRule.get(r));
};

const appendUnique = (arr, extra) => {
  const seen = new Set(arr);
  const out = [...arr];
  for (const x of extra) {
    if (!seen.has(x)) {
      seen.add(x);
      out.push(x);
    }
  }
  return out;
};

function loadChain(file, seen = [], boundaryReal = null, ctx = { memo: new Map(), budget: { visits: 0, limit: 256 } }) {
  const canon = canonClosestRealpath(file);
  if (boundaryReal && !isWithinBoundary(boundaryReal, file)) {
    fail(seen[seen.length - 1] || file, `config path resolves outside repository root: ${file}`);
  }
  if (seen.some((s) => sameCanonPath(canonClosestRealpath(s), canon))) fail(file, `"extends" cycle: ${[...seen, file].join(" -> ")}`);
  if (seen.length > 8) fail(file, `"extends" chain is deeper than 8`);
  ctx.budget.visits++;
  if (ctx.budget.visits > ctx.budget.limit) fail(file, `"extends" DAG expansion exceeded ${ctx.budget.limit} visits`);
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  const memoKey = ciFs ? canon.toLowerCase() : canon;
  if (ctx.memo.has(memoKey)) {
    const cached = ctx.memo.get(memoKey);
    if (seen.length + cached.maxSubDepth > 8) fail(file, `"extends" chain is deeper than 8`);
    return cached;
  }
  if (!existsSync(file)) fail(seen[seen.length - 1] || file, `extended config not found: ${file}`);
  const own = readOne(file);
  const parents = own.extends === undefined ? [] : Array.isArray(own.extends) ? own.extends : [own.extends];
  // ignoreDirs / vendoredDirs / customRuleDirs: the absolute directory of the config that declared each entry of ignores /
  // vendored / customRules.
  let merged = { rules: {}, ignores: [], ignoreDirs: [], vendored: [], vendoredDirs: [], locked: [], lockedBy: {}, lockSources: {}, sources: [], customRules: [], customRuleDirs: [] };
  let maxSubDepth = 0;
  for (const spec of parents) {
    if (typeof spec !== "string" || !spec) fail(file, `"extends" must be a string or an array of strings`);
    const parent = loadChain(resolveExtends(spec, file, boundaryReal), [...seen, file], boundaryReal, ctx);
    maxSubDepth = Math.max(maxSubDepth, 1 + (parent.maxSubDepth || 0));
    // Locks hold between sibling parents too: a later parent may not lower what an earlier one locked, and a value an
    // earlier parent set does not survive under a later parent's lock unless that parent sets the name itself.
    assertLocks(siblingView(parent, merged), merged, file);
    const survives = siblingView(merged, parent);
    for (const k of SCALAR_KEYS) if (parent[k] !== undefined) delete survives[k];
    survives.rules = Object.fromEntries(Object.entries(merged.rules).filter(([id]) => !Object.prototype.hasOwnProperty.call(parent.rules, id)));
    assertLocks(survives, parent, file);
    // Custom rules merge by id; a later parent may not redefine one an earlier parent locked.
    const parentCustom = mergeCustomRules(merged.customRules, parent.customRules, merged.locked, merged.lockedBy, (msg) => fail(file, msg));
    const parentIgnores = appendUniqueGlobs(merged.ignores, merged.ignoreDirs, parent.ignores, parent.ignoreDirs);
    const parentVendored = appendUniqueGlobs(merged.vendored, merged.vendoredDirs, parent.vendored, parent.vendoredDirs);
    merged = {
      ...merged,
      ...parent,
      customRules: parentCustom,
      customRuleDirs: customRuleDirsOf(parentCustom, [merged.customRules, merged.customRuleDirs], [parent.customRules, parent.customRuleDirs]),
      rules: { ...merged.rules, ...parent.rules },
      ignores: parentIgnores.globs,
      ignoreDirs: parentIgnores.dirs,
      vendored: parentVendored.globs,
      vendoredDirs: parentVendored.dirs,
      locked: appendUnique(merged.locked, parent.locked),
      lockedBy: { ...merged.lockedBy, ...parent.lockedBy },
      lockSources: mergeLockSources(merged.lockSources, parent.lockSources),
      sources: appendUnique(merged.sources, parent.sources),
    };
  }
  // A locked name may only be kept or strengthened by a config that extends the one that locked it.
  assertLocks(own, merged, file);
  const ownDir = dirname(resolve(file));
  const ownCustom = own.customRules || [];
  const allCustom = mergeCustomRules(merged.customRules, ownCustom, merged.locked, merged.lockedBy, (msg) => fail(file, msg));
  const ownIgnores = own.ignores || [];
  const allIgnores = appendUniqueGlobs(merged.ignores, merged.ignoreDirs, ownIgnores, ownIgnores.map(() => ownDir));
  const ownVendored = own.vendored || [];
  const allVendored = appendUniqueGlobs(merged.vendored, merged.vendoredDirs, ownVendored, ownVendored.map(() => ownDir));
  const out = {
    ...merged,
    ...Object.fromEntries(SCALAR_KEYS.filter((k) => own[k] !== undefined).map((k) => [k, own[k]])),
    rules: { ...merged.rules, ...(own.rules || {}) },
    customRules: allCustom,
    customRuleDirs: customRuleDirsOf(allCustom, [merged.customRules, merged.customRuleDirs], [ownCustom, ownCustom.map(() => ownDir)]),
    ignores: allIgnores.globs,
    ignoreDirs: allIgnores.dirs,
    vendored: allVendored.globs,
    vendoredDirs: allVendored.dirs,
    locked: appendUnique(merged.locked, own.locked || []),
    lockedBy: { ...Object.fromEntries((own.locked || []).map((n) => [n, file])), ...merged.lockedBy },
    lockSources: mergeLockSources(merged.lockSources, Object.fromEntries((own.locked || []).map((n) => [n, [file]]))),
    sources: appendUnique(merged.sources, [file]),
    maxSubDepth,
  };
  ctx.memo.set(memoKey, out);
  return out;
}

/** Load the effective config for a target, or null when there is none. Throws on any invalid config. */
export function loadConfig(startDir, opts = {}) {
  const { configPath = null, containInRepo = false } = opts ?? {};
  if (configPath !== undefined && configPath !== null) {
    if (typeof configPath !== "string" || !configPath.trim()) {
      throw new Error("Config path must be a non-empty string.");
    }
  }
  const hasExplicit = typeof configPath === "string" && configPath.trim().length > 0;
  const file = hasExplicit ? resolve(configPath) : findConfig(startDir);
  if (!file) return null;
  if (!existsSync(file)) throw new Error(`Config not found: ${file}`);
  let boundaryReal = null;
  if (!hasExplicit || containInRepo) {
    const { repoRoot } = resolveRepoChain(startDir);
    try {
      boundaryReal = realpathSync.native(repoRoot);
    } catch {
      boundaryReal = resolve(repoRoot);
    }
    if (hasExplicit && !isWithinBoundary(boundaryReal, file)) {
      fail(file, `config path resolves outside repository root (${repoRoot})`);
    }
  }
  const c = loadChain(file, [], boundaryReal);
  // Globs of `ignores`, `vendored` and customRules[].files / .ignores are relative to the directory of the config that declared
  // them. A config reached through `extends` from another directory gets a `bases` array property on the array: per
  // entry, that directory relative to this config's directory ("" for this one). JSON (the hash, every report) does not
  // see array properties, and structured clone (worker payloads) keeps them.
  const leafDir = dirname(resolve(file));
  // Only a config in an ancestor directory (or this one) keeps its own base. A parent anywhere else (an npm preset in
  // node_modules, a sibling ../org-policy) gets base "": its globs apply to this config's directory, as before.
  const withBases = (arr, dirs) => {
    const bases = dirs.map((d) => {
      const b = relative(leafDir, d);
      return isAncestorBase(b) ? b : "";
    });
    if (bases.every((b) => b === "")) return arr;
    const out = [...arr];
    out.bases = bases;
    return out;
  };
  const effective = {
    ...(c.profile !== undefined ? { profile: c.profile } : {}),
    ...(c.ruleSet !== undefined ? { ruleSet: String(c.ruleSet) } : {}),
    rules: Object.fromEntries(Object.entries(c.rules).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    ignores: withBases(c.ignores, c.ignoreDirs),
    ...(c.failOnUnanalysed !== undefined ? { failOnUnanalysed: c.failOnUnanalysed } : {}),
    ...(c.maxFileSize !== undefined ? { maxFileSize: c.maxFileSize } : {}),
    ...(c.allowFloorWaivers !== undefined ? { allowFloorWaivers: c.allowFloorWaivers } : {}),
    // Present only when set, so the hash of every config without them is unchanged.
    ...(c.vendored.length > 0 ? { vendored: withBases(c.vendored, c.vendoredDirs) } : {}),
    ...(c.gateVendored !== undefined ? { gateVendored: c.gateVendored } : {}),
    ...(c.trustVendoredMarkers !== undefined ? { trustVendoredMarkers: c.trustVendoredMarkers } : {}),
    ...(c.lowerStoryFloor !== undefined ? { lowerStoryFloor: c.lowerStoryFloor } : {}),
    ...(c.externalVarPrefixes?.length > 0 ? { externalVarPrefixes: [...c.externalVarPrefixes] } : {}),
    ...(c.defaultIgnores !== undefined ? { defaultIgnores: c.defaultIgnores } : {}),
    locked: [...c.locked].sort(),
    // Present only when some config declares custom rules, so the hash of every other config is unchanged.
    ...(c.customRules.length > 0 ? { customRules: withBases(c.customRules, c.customRuleDirs) } : {}),
  };
  const hash = effectiveConfigHash({ path: file, ...effective });
  const loaded = { path: file, sources: c.sources, hash, ...effective };
  Object.defineProperty(loaded, "lockSources", { value: c.lockSources, enumerable: false, configurable: true, writable: true });
  return loaded;
}

/** The names that `locked` takes besides rule ids. */
export const LOCK_KEYS = ["profile", "customRules", ...LOCKABLE_KEYS];

/** The files of a loaded config whose own `locked` or `rules` holds `name`. */
export function configFilesNaming(config, key, name) {
  const files =
    key === "locked"
      ? lockSourcesOf(config)?.[name] || []
      : (config.sources || []).filter((file) => Object.prototype.hasOwnProperty.call(readOne(file).rules || {}, name));
  return files.length > 0 ? files : [config.path || INLINE_LOCK_SOURCE];
}

/** Load effective config from `configPath` (enforcing locks against any workspace config) or auto-discover. */
export function loadEffectiveConfig(startDir, opts = {}) {
  const { configPath = null, containInRepo = false, fallbackDir = null } = opts ?? {};
  const startCfg = loadConfig(startDir);
  const fallbackCfg =
    fallbackDir && !sameCanonPath(canonClosestRealpath(fallbackDir), canonClosestRealpath(startDir))
      ? loadConfig(fallbackDir)
      : null;
  let workspaceCfg = startCfg || fallbackCfg;
  if (
    startCfg &&
    fallbackCfg &&
    !sameCanonPath(canonClosestRealpath(startCfg.path), canonClosestRealpath(fallbackCfg.path)) &&
    Array.isArray(fallbackCfg.locked) &&
    fallbackCfg.locked.length > 0
  ) {
    assertConfigRespectsLocks(startCfg, fallbackCfg, startCfg.path || "config");
    const mergedLocked = [...new Set([...(startCfg.locked || []), ...fallbackCfg.locked])].sort();
    const effWs = mergedLocked.length > (startCfg.locked?.length || 0) ? { ...startCfg, locked: mergedLocked } : startCfg;
    workspaceCfg = withLockSources(effWs, startCfg, fallbackCfg);
  }
  if (configPath !== undefined && configPath !== null) {
    if (typeof configPath !== "string" || !configPath.trim()) {
      throw new Error("Config path must be a non-empty string.");
    }
    const explicitCfg = loadConfig(startDir, { configPath, containInRepo });
    if (workspaceCfg) {
      assertConfigRespectsLocks(explicitCfg, workspaceCfg, String(configPath));
      const mergedLocked = [...new Set([...(explicitCfg.locked || []), ...(workspaceCfg.locked || [])])].sort();
      // The workspace's lock sources are merged on every path: an explicit config that lists the workspace's locks
      // again itself adds no name to `locked`, and must not become their only source for that.
      const eff = mergedLocked.length > (explicitCfg.locked?.length || 0) ? { ...explicitCfg, locked: mergedLocked } : explicitCfg;
      return withLockSources(eff, explicitCfg, workspaceCfg);
    }
    return explicitCfg;
  }
  return workspaceCfg;
}

/** Compile a glob matcher (`** /`, `**`, `*`, `?`) running in guaranteed linear O(|P|*|S|) time (ReDoS-free). */
export function compileLinearGlob(pattern, opts = {}) {
  if (pattern === null || pattern === undefined) return () => false;
  const { unanchored = false, dirPrefix = false, dirOnly = false, exact = false, noTailOnStar = false, caseInsensitive = false } = opts;
  const rawPat = String(pattern);
  let norm = rawPat.replace(/^(?:\.\/)+/, "");
  if (dirOnly && norm.endsWith("/")) norm = norm.slice(0, -1);
  if (unanchored && norm.startsWith("/")) norm = norm.slice(1);
  if (!exact && (norm === "" || norm === "/" || norm === ".")) return () => false;
  const ops = [];
  if (unanchored) ops.push({ op: "dirEntry" }, { op: "dirLoop" });
  for (let i = 0; i < norm.length; ) {
    if (norm.startsWith("**/", i)) {
      if (ops.length < 2 || ops[ops.length - 1].op !== "dirLoop") ops.push({ op: "dirEntry" }, { op: "dirLoop" });
      i += 3;
    } else if (norm.startsWith("**", i)) {
      if (ops.length === 0 || ops[ops.length - 1].op !== "dbl") ops.push({ op: "dbl" });
      i += 2;
    } else if (norm[i] === "*") {
      if (ops.length === 0 || ops[ops.length - 1].op !== "star") ops.push({ op: "star" });
      i += 1;
    } else if (norm[i] === "?") {
      ops.push({ op: "qmark" });
      i += 1;
    } else {
      const c = caseInsensitive ? norm[i].toLowerCase() : norm[i];
      ops.push({ op: "lit", ch: c });
      i += 1;
    }
  }
  const hasDirSlashTail = !exact && (dirOnly || (dirPrefix && norm.endsWith("/")));
  const endsWithStar = norm.endsWith("*");
  const hasOptSlashTail = !exact && !dirOnly && !hasDirSlashTail && !(noTailOnStar && endsWithStar);
  if (dirOnly) {
    ops.push({ op: "lit", ch: "/" });
    ops.push({ op: "dbl" });
  } else if (hasDirSlashTail || (exact && norm.endsWith("**/"))) {
    ops.push({ op: "dbl" });
  }
  const tailBase = ops.length;
  const totalStates = hasOptSlashTail ? tailBase + 3 : tailBase + 1;
  const acceptState = totalStates - 1;

  const epsStep = (states) => {
    const seen = new Uint8Array(totalStates);
    const q = [];
    for (const s of states) {
      if (!seen[s]) {
        seen[s] = 1;
        q.push(s);
      }
    }
    for (let head = 0; head < q.length; head++) {
      const s = q[head];
      if (s < tailBase) {
        const op = ops[s].op;
        if (op === "dirEntry") {
          if (!seen[s + 2]) {
            seen[s + 2] = 1;
            q.push(s + 2);
          }
        } else if ((op === "dbl" || op === "star") && !seen[s + 1]) {
          seen[s + 1] = 1;
          q.push(s + 1);
        }
      } else if (hasOptSlashTail) {
        if (s === tailBase && !seen[acceptState]) {
          seen[acceptState] = 1;
          q.push(acceptState);
        } else if (s === tailBase + 1 && !seen[acceptState]) {
          seen[acceptState] = 1;
          q.push(acceptState);
        }
      }
    }
    return q;
  };

  return (input) => {
    const raw = String(input ?? "");
    if (exact && raw === "" && norm !== "") return false;
    const str = caseInsensitive ? raw.toLowerCase() : raw;
    let active = epsStep([0]);
    for (let idx = 0; idx < str.length; idx++) {
      const ch = str[idx];
      const next = [];
      for (const s of active) {
        if (s < tailBase) {
          const t = ops[s];
          if (t.op === "dirEntry") {
            next.push(s + 1);
            if (ch === "/") next.push(s + 2);
          } else if (t.op === "dirLoop") {
            next.push(s);
            if (ch === "/") next.push(s + 1);
          } else if (t.op === "dbl") {
            next.push(s);
          } else if (t.op === "star") {
            if (ch !== "/") next.push(s);
          } else if (t.op === "qmark") {
            if (ch !== "/") next.push(s + 1);
          } else if (ch === t.ch) {
            next.push(s + 1);
          }
        } else if (hasOptSlashTail) {
          if (s === tailBase && ch === "/") next.push(tailBase + 1);
          else if (s === tailBase + 1) next.push(tailBase + 1);
        }
      }
      if (next.length === 0) return false;
      active = epsStep(next);
    }
    return active.includes(acceptState);
  };
}

/**
 * True when `base` (a `bases` entry: a declaring config's directory relative to the leaf config's) names the leaf's own
 * directory or one of its ancestors ("", "..", "../.."). Any other base is not honoured: such globs match from the leaf.
 */
export const isAncestorBase = (base, pathSep = sep) => {
  if (typeof base !== "string") return false;
  if (base === "") return true;
  // Split by the platform separator only: on POSIX `..\..` is one directory name (a child), not two steps up.
  const segs = base.split(pathSep === "\\" ? /[\\/]/ : "/");
  if (segs.length > 1 && segs[segs.length - 1] === "") segs.pop();
  return segs.every((s) => s === "..");
};

/**
 * The `bases` of a config glob array as the matchers apply them (ignoreMatcher, detectVendoredFiles, syncCustomRules):
 * only with a config path, a base per entry, and an ancestor base ("" otherwise). Null when none applies.
 */
const appliedBases = (arr, hasPath) => {
  if (!hasPath || !Array.isArray(arr) || !Array.isArray(arr.bases) || arr.bases.length !== arr.length) return null;
  const bases = arr.bases.map((b) => (typeof b === "string" && isAncestorBase(b) ? b : ""));
  return bases.every((b) => b === "") ? null : bases;
};

/**
 * The hash loadConfig reports, computed from a config's effective settings and the glob bases that actually apply. A
 * config passed in by hand (or after a JSON round trip, which drops `bases`) gets the hash of what it really does.
 */
export function effectiveConfigHash(config) {
  const c = config ?? {};
  const effective = {
    ...(c.profile !== undefined ? { profile: c.profile } : {}),
    ...(c.ruleSet !== undefined ? { ruleSet: String(c.ruleSet) } : {}),
    rules: Object.fromEntries(Object.entries(c.rules || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    ignores: [...(c.ignores || [])],
    ...(c.failOnUnanalysed !== undefined ? { failOnUnanalysed: c.failOnUnanalysed } : {}),
    ...(c.maxFileSize !== undefined ? { maxFileSize: c.maxFileSize } : {}),
    ...(c.allowFloorWaivers !== undefined ? { allowFloorWaivers: c.allowFloorWaivers } : {}),
    ...(Array.isArray(c.vendored) && c.vendored.length > 0 ? { vendored: [...c.vendored] } : {}),
    ...(c.gateVendored !== undefined ? { gateVendored: c.gateVendored } : {}),
    ...(c.trustVendoredMarkers !== undefined ? { trustVendoredMarkers: c.trustVendoredMarkers } : {}),
    ...(c.lowerStoryFloor !== undefined ? { lowerStoryFloor: c.lowerStoryFloor } : {}),
    ...(c.externalVarPrefixes?.length > 0 ? { externalVarPrefixes: [...c.externalVarPrefixes] } : {}),
    ...(c.defaultIgnores !== undefined ? { defaultIgnores: c.defaultIgnores } : {}),
    locked: [...(c.locked || [])].sort(),
    ...(Array.isArray(c.customRules) && c.customRules.length > 0 ? { customRules: [...c.customRules] } : {}),
  };
  // The bases change what the globs match, so a chain that has any is hashed with them (as "/"-separated paths, the same
  // on every OS); a single config file has none and keeps the hash of its plain JSON.
  const hasPath = typeof c.path === "string" && c.path.length > 0;
  const hashBases = {};
  for (const k of ["ignores", "vendored", "customRules"]) {
    const bases = appliedBases(c[k], hasPath);
    if (bases && effective[k]) hashBases[k] = bases.map((b) => b.split(sep).join("/"));
  }
  const hashInput = Object.keys(hashBases).length > 0 ? JSON.stringify([effective, hashBases]) : JSON.stringify(effective);
  return createHash("sha256").update(hashInput).digest("hex").slice(0, 12);
}

/** A config glob with its leading `/` removed: like gitignore, `/dist/**` is anchored at the config's directory. */
export const anchorConfigGlob = (g) => String(g ?? "").replace(/^\/+/, "");

/**
 * `ignores` globs (`*`, `**`, `?`) against a posix path relative to the config's directory (`config.path`). A glob
 * inherited through `extends` from a config in another directory (`ignores.bases`, see loadConfig) is matched relative to
 * that config's directory; a path outside it does not match.
 */
export function ignoreMatcher(config) {
  if (!config || !config.ignores || config.ignores.length === 0) return () => false;
  const rawBases = config.ignores.bases;
  const bases = Array.isArray(rawBases) && rawBases.length === config.ignores.length && typeof config.path === "string" && config.path ? rawBases : null;
  const leafDir = bases ? dirname(resolve(config.path)) : null;
  const matchers = config.ignores.map((g, i) => ({
    fn: compileLinearGlob(anchorConfigGlob(g), { dirPrefix: true }),
    base: bases && bases[i] !== "" && isAncestorBase(bases[i]) ? resolve(leafDir, bases[i]) : null,
  }));
  return (relPath) => {
    const p = slashPath(String(relPath));
    return matchers.some(({ fn, base }) => {
      if (!base) return fn(p);
      const r = relative(base, resolve(leafDir, p)).split(sep).join("/");
      return Boolean(r) && r !== ".." && !r.startsWith("../") && !isAbsolute(r) && fn(r);
    });
  };
}

// Files DSAF wrote itself (HTML report, JSON artifacts) are never project source or a token source. The generator marker
// alone (`<meta name="generator" content="dsaf ...">` in an HTML file, a first `"schema": "dsaf-<kind>/<n>"` key in a
// JSON file) is one line anyone can add, so it never exempts a file by itself. A marked file is left out only with
// evidence that DSAF wrote it (classifyDsafGeneratedFile):
//   1. it lies under the output directory of the current run (`outDirs`), or under a directory named `audit-output` or
//      `dsaf-audit-output` (the default output directory names);
//   2. or its content has the full shape of a DSAF report or artifact (the exact report head and page structure for HTML,
//      a complete document of a known DSAF schema for JSON) AND another file of the same directory is a DSAF run artifact
//      with the full shape too, one of the two being a run artifact name of `--out` (audit-summary.json, recon.json,
//      tokens.json, runtime.json, figma-diff.json) holding the schema of that name.
// Anything else that carries the marker is scanned like any other file.
export function dsafGeneratorMetaTag(version) {
  return `<meta name="generator" content="dsaf ${String(version).replace(/[^0-9A-Za-z.+-]/g, "")}" />`;
}
const GENERATED_SNIFF_BYTES = 1024;
const GENERATED_FULL_READ_MAX = 64 * 1024 * 1024;
const GENERATED_HTML_RE = /<meta\s+name=["']generator["']\s+content=["']dsaf(?:[\s"'])/i;
const GENERATED_JSON_RE = /^﻿?\s*\{\s*"schema"\s*:\s*"dsaf-[a-z0-9-]+\/\d+"/;
/** Directory names DSAF writes its output to by default. */
export const DSAF_DEFAULT_OUTPUT_DIR_NAMES = Object.freeze(["audit-output", "dsaf-audit-output"]);
// The head generate-html-report.mjs writes, byte for byte up to the generator meta, and the page landmarks it always has.
const REPORT_HTML_HEAD_RE = /^﻿?<!doctype html>\n<html lang="en">\n<head>\n {2}<meta charset="utf-8" \/>\n {2}<meta name="generator" content="dsaf [0-9A-Za-z.+-]+" \/>\n/;
const REPORT_HTML_BODY_MARKS = [
  '<a class="skip-link" href="#main-content">Skip to main content</a>',
  '<header class="topbar">',
  "<span>DSAF Audit Report</span>",
  '<main class="wrap" id="main-content">',
  '<section class="report-head">',
];
// Required top-level keys of the DSAF documents a run writes to disk (from schemas/*.schema.json; the config self-test
// keeps them in step). A JSON file is a complete DSAF document when its schema is one of these and every key is present.
export const DSAF_DOCUMENT_REQUIRED_KEYS = Object.freeze({
  "dsaf-audit/1": ["engine_version","generated","dataTier","target","passed","ciGate","ciVerdict","profile","files","recon","tokens","personas","runtime","figmaDiff","designMd","regressionDiff","adoption","parity","ciFindings"],
  "dsaf-recon/1": ["generated","target","kind","filesScanned","recommendedMode","topologyLabel","surfaceMode","surfaceModeRationale","estimatedMaturity","recommendedDataTier","t2MockRequired","cloudEnvKeysDetected","cloudSdkDeps","stack","counts","samples"],
  "dsaf-tokens/2": ["generated","target","filesScanned","invalidTokenFiles","coverageStatus","dtcg","dtcgModes","dtcgFiles","drift","ciFindings"],
  "dsaf-runtime/2": ["browser","axeLoaded","cdpAttached","files","wiringDiff","screenshotDiff","lighthouse","multiPageConsistency","brandDrift","craftQuality","slopScore","disabledAudit","forcedColors","wcag22Probes","modalEscapeStack","forensicResilience","annotatedScreenshots","findings","allPassed","needsReview","profile","failOn"],
  "dsaf-figma-diff/1": ["generated","triangulationStatus","summary","matchedTokens","valueDrift","designOnlyTokens","codeOnlyTokens","codeConnect","shippedSummary"],
  "dsaf-adoption/1": ["version","target","scope","mode","passed","filesScanned","componentAdoptionPct","dsInstances","rawHtmlInstances","totalOpportunities","components","rawHtmlBreakdown","propCensus","propsSpreadCount","inlineStyleOverrides","classNameColorSpacingOverrides","deprecatedPropHits","storyCoverage","storyCoveragePct","exportedComponentsCount","coveredComponentsCount","missingStories","protectedFilesSkipped","engineeringDiscipline","rulesConfig","summary","findings","waivedFindings"],
  "dsaf-design-md/1": ["version","file","designMdFormat","hasFrontmatter","hasInterleavedYaml","hasNumberedSections","metadata","tokens","aliases","agentPromptGuideColors","contrast","externalRefs","orphanTokens","ignoredTokenLikes","sectionOrderViolations","completeness","findings","summary","passed"],
  "dsaf-hook/1": ["target","tier","passed","profile","coverageStatus","files","counts","waivers","findings","waived","unusedIgnores"],
  "dsaf-metrics/1": ["toolVersion","generated","profile","passed","verdict","files","findings"],
  "dsaf-wcag-summary/1": ["toolVersion","standard","disclaimer","evidence","totals","criteria"],
  "dsaf-craft-slop/1": ["version","passed","grayOnColor","concentricRadius","controlRhythm","typographyCraft","aiSlop","multiPageConsistency","brandDrift","findings"],
  "dsaf-ds-manifest/1": ["version","generated","target","topology","tokens","designMd","components","guardrails","activeRulesSummary"],
  "dsaf-personas/1": ["version","generated","target","repository","depth","uncapped","maxCap","signalsMatched","customPersonaCount","recommendedMode","surfaceMode","t2MockRequired","personaCount","personas","seededJourneys","cognitiveWalkthroughQuestions","syntheticEdgeDatasets","epistemicRules"],
  "dsaf-scores/2": ["engine_version","generated","type","profile","weights","review_provenance","waivers","na_justifications","naWarnings","phases","deltas","criterion_deltas","criteria"],
});
const DSAF_RECON_URL_REQUIRED_KEYS = Object.freeze(["generated","target","kind","recommendedMode","topologyLabel","surfaceMode","surfaceModeRationale","recommendedDataTier","t2MockRequired","hostname","note"]);
// Run artifact names of `--out` and the schema each holds.
const DSAF_RUN_ARTIFACT_SCHEMAS = Object.freeze({
  "audit-summary.json": "dsaf-audit/1",
  "recon.json": "dsaf-recon/1",
  "tokens.json": "dsaf-tokens/2",
  "runtime.json": "dsaf-runtime/2",
  "figma-diff.json": "dsaf-figma-diff/1",
});

/** True when `head` (the start of a file) carries DSAF's own generator marker. The marker alone is not evidence; see above. */
export function isDsafGeneratedText(head, ext) {
  const e = String(ext || "").toLowerCase();
  if (e === ".html" || e === ".htm") return GENERATED_HTML_RE.test(String(head || ""));
  if (e === ".json") return GENERATED_JSON_RE.test(String(head || ""));
  return false;
}

function generatedExt(p) {
  const dot = p.lastIndexOf(".");
  const slash = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return dot > slash ? p.slice(dot).toLowerCase() : "";
}

function readGeneratedHead(p) {
  let fd = null;
  try {
    fd = openSync(p, "r");
    const buf = Buffer.alloc(GENERATED_SNIFF_BYTES);
    const n = readSync(fd, buf, 0, GENERATED_SNIFF_BYTES, 0);
    return buf.toString("utf8", 0, n);
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function readGeneratedFull(p) {
  try {
    const st = statSync(p);
    if (!st.isFile() || st.size > GENERATED_FULL_READ_MAX) return null;
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

/** True when `text` has the full shape of DSAF's HTML report (exact head, page landmarks, closing tag). */
export function isDsafReportHtmlShape(text) {
  const t = String(text || "");
  return REPORT_HTML_HEAD_RE.test(t) && REPORT_HTML_BODY_MARKS.every((m) => t.includes(m)) && /<\/html>\s*$/.test(t);
}

/** The schema of `text` when it is a complete DSAF document of a known kind (every required key present), else null. */
export function dsafDocumentSchema(text) {
  const t = String(text || "");
  if (!GENERATED_JSON_RE.test(t)) return null;
  let doc;
  try {
    doc = JSON.parse(t.replace(/^﻿/, ""));
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || typeof doc.schema !== "string") return null;
  const req =
    doc.schema === "dsaf-recon/1" && doc.kind === "url"
      ? DSAF_RECON_URL_REQUIRED_KEYS
      : Object.prototype.hasOwnProperty.call(DSAF_DOCUMENT_REQUIRED_KEYS, doc.schema)
      ? DSAF_DOCUMENT_REQUIRED_KEYS[doc.schema]
      : null;
  if (!req) return null;
  return req.every((k) => Object.prototype.hasOwnProperty.call(doc, k)) ? doc.schema : null;
}

/** "report" | "artifact" | "document" when the file has the full shape of DSAF output, else null. */
function dsafFullShape(p, ext) {
  const text = readGeneratedFull(p);
  if (text === null) return null;
  if (ext === ".html" || ext === ".htm") return isDsafReportHtmlShape(text) ? "report" : null;
  const schema = dsafDocumentSchema(text);
  if (!schema) return null;
  const expected = DSAF_RUN_ARTIFACT_SCHEMAS[basename(p)];
  return expected === schema ? "artifact" : expected ? null : "document";
}

const pathSegments = (p) => String(p).split(/[\\/]+/).filter(Boolean);
const isSameOrUnderPath = (parent, child) => {
  const ci = process.platform === "darwin" || process.platform === "win32";
  const norm = (x) => (ci ? resolve(x).toLowerCase() : resolve(x));
  const rel = relative(norm(parent), norm(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/**
 * Why the file at `absPath` is DSAF output, or null when it is project content. `outDirs` are the output directories of
 * the current run. Returns `{ reason, underRunOutput }` where reason is `run-output-dir`, `default-output-dir` or
 * `beside-run-artifacts`; `underRunOutput` is true only for the first. Unreadable files are project content (null).
 */
export function classifyDsafGeneratedFile(absPath, { outDirs = [] } = {}) {
  const p = String(absPath || "");
  const ext = generatedExt(p);
  if (ext !== ".html" && ext !== ".htm" && ext !== ".json") return null;
  const head = readGeneratedHead(p);
  if (head === null || !isDsafGeneratedText(head, ext)) return null;
  if ((outDirs || []).some((d) => d && isSameOrUnderPath(d, p))) return { reason: "run-output-dir", underRunOutput: true };
  if (pathSegments(dirname(p)).some((seg) => DSAF_DEFAULT_OUTPUT_DIR_NAMES.includes(seg))) return { reason: "default-output-dir", underRunOutput: false };
  const own = dsafFullShape(p, ext);
  if (!own) return null;
  const dir = dirname(p);
  const self = basename(p);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  const ownIsArtifact = own === "artifact";
  for (const name of names.sort()) {
    if (name === self) continue;
    const isArtifactName = Object.prototype.hasOwnProperty.call(DSAF_RUN_ARTIFACT_SCHEMAS, name);
    if (!ownIsArtifact && !isArtifactName) continue; // at least one of the pair must be a run artifact of --out
    const sExt = generatedExt(name);
    if (sExt !== ".html" && sExt !== ".htm" && sExt !== ".json") continue;
    const sibling = join(dir, name);
    const sHead = readGeneratedHead(sibling);
    if (sHead === null || !isDsafGeneratedText(sHead, sExt)) continue;
    if (dsafFullShape(sibling, sExt)) return { reason: "beside-run-artifacts", underRunOutput: false };
  }
  return null;
}

const jsonOf = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const isEveryLine = (text, test) => {
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  return lines.length > 0 && lines.every(test);
};
const hasStrings = (o, keys) => Boolean(o) && keys.every((k) => typeof o[k] === "string");
/**
 * What DSAF writes, each as a test of the whole text. The start of a file is easy to imitate, so every test asks for
 * something that a stylesheet, a script or a page of the project cannot have. A new output format needs a line here:
 * tests/api/run.mjs writes each one into a project and fails without it.
 */
const DSAF_OUTPUT_FORMATS = [
  // Files: the HTML report, the JSON documents, SARIF, JUnit, GitLab code quality, findings as NDJSON.
  isDsafReportHtmlShape,
  (text) => GENERATED_JSON_RE.test(text) && jsonOf(text) !== null,
  (text) => /^\{\s*"version":/.test(text) && ["dryRun", "beforeFloor", "patchesPlanned", "manualSkipped", "files"].every((key) => key in (jsonOf(text) ?? {})), // `dsaf fix --json`
  (text) => /^\s*\{\s*"\$schema":\s*"[^"]*\/sarif-\d/.test(text) && Array.isArray(jsonOf(text)?.runs),
  (text) => /^(?:<\?xml[^>]*\?>\s*)?<testsuites name="DSAF"[^>]*>/.test(text) && /<\/testsuites>\s*$/.test(text),
  (text) => {
    const list = text.startsWith("[") ? jsonOf(text) : null;
    return Array.isArray(list) && list.length > 0 && list.every((e) => hasStrings(e, ["description", "check_name", "fingerprint", "severity"]) && typeof e.location?.path === "string");
  },
  (text) => text.startsWith("{") && isEveryLine(text, (line) => hasStrings(jsonOf(line), ["file", "ruleId", "tier", "message"])),
  // Text on stdout: dense, GitHub annotations, the summaries.
  (text) => /^DSAF v[\d.]+\|dsaf-[a-z-]+\/\d+\|/.test(text) && isEveryLine(text, (line) => line.includes("|")),
  (text) => isEveryLine(text, (line) => /^::(?:error|warning|notice)[ :]/.test(line)),
  (text) => /^(?:DSAF Check \([A-Z]+\) |DSAF_[A-Z_]+(?: v[\d.]+|:) ?|DSAF INSPECT [^\n]*(?:hints=\d|: NOT FOUND)|FILE [^\n]*: (?:PASS|FAIL)[^\n]*\(pageErrors=\d|DSAF Doctor v[\d.]+ |DSAF Command Manifest \(v[\d.]+\)|Target: .*\nFiles scanned: tokenJson=\d)/.test(text),
  (text) => /^# DSAF [A-Z][^\n]*(?:\(`?v\d+\.\d+\.\d+|Triangulation Report|Persona Matrix — |Baseline Diff$|Regression Diff$)/m.test(text.split("\n", 1)[0]),
  // Beside the project: the generated checker and workflow, the text for agents, a clone of the preview shell.
  (text) => /^[^\n]*\n?[^\n]*\n?[^\n]*Generated by DSAF v[\d.]+/.test(text) && text.includes("Design Discipline Gate"),
  (text) => /^# [^\n]* — Full Design System & Agent Reference \(llms-full\.txt\)\n/.test(text),
  (text) => /^\s*(?:<!doctype html>\s*)?<html\b[^>]*\sdata-uxs-(?:theme|viewport|state|ambition)=/i.test(text),
];

/**
 * True for a file that DSAF wrote about the project or beside it, by its content, and for the copy that `dsaf fix` keeps.
 * Such a file says nothing about what the project does, so a question like "is this token set anywhere else" leaves it out.
 * Exported tokens and a DESIGN.md are part of the project. What the scan leaves out needs the evidence of
 * classifyDsafGeneratedFile.
 */
export function isDsafOutput(name, text) {
  if (/\.dsaf\.bak$/i.test(name)) return true;
  // `npm run` writes the command above the output.
  const body = String(text || "").replace(/^﻿/, "").replace(/^(?:[ \t]*\r?\n|> [^\n]*\n)+/, "");
  return DSAF_OUTPUT_FORMATS.some((test) => test(body));
}

/** True when the file at `absPath` is DSAF output by the evidence rules of classifyDsafGeneratedFile. */
export function isDsafGeneratedFile(absPath, options = {}) {
  return classifyDsafGeneratedFile(absPath, options) !== null;
}

/** What a config takes out of the gate, for `config` in the reports; {} when it takes nothing out. */
export function policyEffect(cfg, removed) {
  const rulesOff = Object.keys(cfg.rules || {}).filter((id) => cfg.rules[id] === "off").sort();
  return {
    ...(rulesOff.length > 0 ? { rulesOff, ...(removed === undefined ? {} : { offFindingsCount: removed }) } : {}),
    ...(cfg.ignores?.length > 0 ? { ignoreGlobs: cfg.ignores.length } : {}),
    ...(cfg.customRules?.length > 0 ? { customRules: cfg.customRules.map((r) => r.id) } : {}),
  };
}

/** Apply `rules` levels: off removes the finding, warn makes it Reflex, error makes it Floor. Runs after the profile. */
export function applyConfigRules(findings, config, onOff = null) {
  if (!config || !config.rules || Object.keys(config.rules).length === 0) return findings;
  const lockedList = Array.isArray(config.locked) ? config.locked : [];
  const floorRejectedLocked = lockedList.includes("allowFloorWaivers") || lockedList.includes("dsaf/floor-waiver-rejected");
  const out = [];
  for (const f of findings) {
    const lvl =
      f && typeof f.ruleId === "string" && Object.prototype.hasOwnProperty.call(config.rules, f.ruleId)
        ? config.rules[f.ruleId]
        : undefined;
    if (floorRejectedLocked && typeof f?.ruleId === "string" && f.ruleId.trim().toLowerCase() === "dsaf/floor-waiver-rejected") {
      if (lvl === "off" || (lvl === "warn" && String(f.tier || "").trim().toLowerCase() === "floor")) {
        out.push(f);
        continue;
      }
    }
    if (lvl === "off") {
      onOff?.(f);
      continue;
    }
    // A finding lowered for its story or example file (ci-report.mjs applyFileKindDemotion) had its config level applied
    // before it was lowered: applying it again would undo the lowering.
    if (f?.fileKind) out.push(f);
    else if (lvl === "warn" && f.tier !== "reflex") out.push({ ...f, tier: "reflex", severity: "warning", demotedBy: `profile:config ${config.hash || "inline"}` });
    else if (lvl === "error" && f.tier !== "floor") {
      const { demotedBy: _dropped, ...rest } = f;
      out.push({ ...rest, tier: "floor", severity: "error", raisedBy: `config ${config.hash || "inline"}` });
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
    w("outside-org/dsaf.config.json", { profile: "wcag22-aa", rules: { "dsaf/a11y-image-alt": "error" } });
    w("node_modules/@evil/pkg/dsaf.config.json", { profile: "strict" });
    w("repo/org/dsaf.config.json", { profile: "wcag22-aa", rules: { "dsaf/a11y-image-alt": "error", "dsaf/hardcoded-color": "warn" }, locked: ["profile", "dsaf/a11y-image-alt"] });
    w("repo/packages/web/dsaf.config.json", { extends: "../../org", rules: { "dsaf/hardcoded-color": "off", "dsaf/craft-tiny-text": "error" }, ignores: ["legacy/**", "**/*.gen.css"] });
    mkdirSync(join(root, "repo", "packages", "web", "src"), { recursive: true });

    const cfg = loadConfig(join(root, "repo", "packages", "web", "src"), null);
    assert.equal(cfg.path, join(root, "repo", "packages", "web", "dsaf.config.json"), "nearest config up to the repo root");
    assert.equal(cfg.profile, "wcag22-aa");
    assert.deepEqual(cfg.rules, { "dsaf/a11y-image-alt": "error", "dsaf/craft-tiny-text": "error", "dsaf/hardcoded-color": "off" });
    assert.match(cfg.hash, /^[0-9a-f]{12}$/);
    assert.equal(loadConfig(join(root, "repo", "packages", "web")).hash, cfg.hash, "hash depends on content, not on where it is loaded from");
    assert.throws(() => loadConfig(join(root, "repo"), { configPath: "   " }), /non-empty string/);

    rmSync(join(root, "repo", "packages", "web", "dsaf.config.json"));
    assert.equal(loadConfig(join(root, "repo", "packages", "web", "src")), null, "a config above the repository root is not used");

    w("repo/packages/web/dsaf.config.json", { extends: "../../org", rules: { "dsaf/a11y-image-alt": "off" } });
    assert.throws(() => loadConfig(join(root, "repo", "packages", "web")), /locked by .*org/);
    w("repo/packages/web/dsaf.config.json", { extends: "../../org", profile: "strict" });
    assert.throws(() => loadConfig(join(root, "repo", "packages", "web")), /"profile" is locked/);
    w("repo/dsaf.config.json", { rulez: {} });
    assert.throws(() => loadConfig(join(root, "repo")), /unknown key "rulez"/);
    w("repo/dsaf.config.json", { allowFloorWaivers: "yes" });
    assert.throws(() => loadConfig(join(root, "repo")), /"allowFloorWaivers" must be true or false/);
    w("repo/dsaf.config.json", { allowFloorWaivers: true });
    assert.equal(loadConfig(join(root, "repo")).allowFloorWaivers, true, "D5: Floor exceptions via .dsaf/waivers.json are opt-in");
    w("repo/org/dsaf.config.json", { locked: ["allowFloorWaivers"] });
    w("repo/dsaf.config.json", { extends: "./org", allowFloorWaivers: true });
    assert.throws(() => loadConfig(join(root, "repo")), /"allowFloorWaivers" is locked/);
    // Vendored paths add up along extends; gateVendored is a locked-able switch; neither changes the hash when unset.
    w("repo/org/dsaf.config.json", { vendored: ["vendor/**"] });
    w("repo/dsaf.config.json", { extends: "./org", vendored: ["src/gen/**"], gateVendored: false });
    {
      const vc = loadConfig(join(root, "repo"));
      assert.deepEqual([...vc.vendored], ["vendor/**", "src/gen/**"]);
      assert.equal(vc.vendored.bases, undefined, "org/ is not an ancestor of repo/: its glob applies from repo/, as before");
      assert.equal(vc.gateVendored, false);
    }
    w("repo/dsaf.config.json", { vendored: "vendor/**" });
    assert.throws(() => loadConfig(join(root, "repo")), /"vendored" must be an array of non-empty strings/);
    w("repo/dsaf.config.json", { gateVendored: "yes" });
    assert.throws(() => loadConfig(join(root, "repo")), /"gateVendored" must be true or false/);
    // trustVendoredMarkers (a marker in a file may lower its Floor findings): a boolean, inherited along extends, and
    // lock-able. Locked without a value, the default (false) is what is locked.
    w("repo/dsaf.config.json", { trustVendoredMarkers: "yes" });
    assert.throws(() => loadConfig(join(root, "repo")), /"trustVendoredMarkers" must be true or false/);
    w("repo/org/dsaf.config.json", { trustVendoredMarkers: true });
    w("repo/dsaf.config.json", { extends: "./org" });
    assert.equal(loadConfig(join(root, "repo")).trustVendoredMarkers, true);
    w("repo/org/dsaf.config.json", { locked: ["trustVendoredMarkers"] });
    w("repo/dsaf.config.json", { extends: "./org", trustVendoredMarkers: true });
    assert.throws(() => loadConfig(join(root, "repo")), /"trustVendoredMarkers" is locked/);
    w("repo/org/dsaf.config.json", { trustVendoredMarkers: false, locked: ["trustVendoredMarkers"] });
    assert.throws(() => assertConfigRespectsLocks({ trustVendoredMarkers: true }, loadConfig(join(root, "repo", "org")), "explicit.json"), /"trustVendoredMarkers" is locked/);
    // externalVarPrefixes (R14-tokens-3): validated, inherited, replaced by a child and lock-able like the scalar keys.
    for (const bad of ["--acme-", ["acme-"], ["--acme"], ["--"], [""], [1]]) {
      w("repo/dsaf.config.json", { externalVarPrefixes: bad });
      assert.throws(() => loadConfig(join(root, "repo")), /"externalVarPrefixes" must be an array of custom property prefixes/, JSON.stringify(bad));
    }
    w("repo/org/dsaf.config.json", { externalVarPrefixes: ["--acme-"], locked: ["externalVarPrefixes"] });
    w("repo/dsaf.config.json", { extends: "./org" });
    assert.deepEqual(loadConfig(join(root, "repo")).externalVarPrefixes, ["--acme-"]);
    assert.notEqual(effectiveConfigHash({ externalVarPrefixes: ["--acme-"] }), effectiveConfigHash({}));
    assert.equal(effectiveConfigHash({ externalVarPrefixes: [] }), effectiveConfigHash({}));
    w("repo/dsaf.config.json", { extends: "./org", externalVarPrefixes: ["--acme-", "--more-"] });
    assert.throws(() => loadConfig(join(root, "repo")), /"externalVarPrefixes" is locked/);
    w("repo/org/dsaf.config.json", { gateVendored: true, locked: ["gateVendored"] });
    w("repo/dsaf.config.json", { extends: "./org", gateVendored: false });
    assert.throws(() => loadConfig(join(root, "repo")), /"gateVendored" is locked/);
    // Lock sources: which file locks what. Not enumerable (host paths), lost by a copy (then unknown), and one source
    // for a plain object. A config that adds a lock below does not become a source of the locks above it.
    w("repo/org/dsaf.config.json", { profile: "wcag22-aa", locked: ["profile"] });
    w("repo/dsaf.config.json", { extends: "./org", locked: ["gateVendored", "profile"] });
    {
      const lc = loadConfig(join(root, "repo"));
      const ls = lockSourcesOf(lc);
      assert.deepEqual(Object.keys(ls).sort(), ["gateVendored", "profile"]);
      assert.deepEqual([ls.profile.length, ls.gateVendored.length], [2, 1]);
      assert.ok(ls.profile.some((f) => !ls.gateVendored.includes(f)), "the config above is a source of the profile lock only");
      assert.equal(Object.keys(lc).includes("lockSources"), false);
      assert.doesNotMatch(JSON.stringify(lc), /lockSources/);
      assert.equal(lockSourcesOf({ ...lc }), null, "a copy loses the sources: unknown");
      assert.deepEqual(lockSourcesOf({ locked: ["a"] }), { a: ["(inline config)"] });
      assert.deepEqual(lockSourcesOf(withLockSources({ locked: ["a", "profile"] }, { locked: ["a"] }, lc)).a, ["(inline config)"]);
      assert.equal(lockSourcesOf(withLockSources({ locked: ["a"], sources: ["x"] }, { ...lc })), null, "unknown stays unknown");
    }
    w("repo/dsaf.config.json", { profile: "strict" });
    {
      const plain = loadConfig(join(root, "repo"));
      assert.equal("vendored" in plain || "gateVendored" in plain, false);
    }
    w("repo/org/dsaf.config.json", { locked: ["allowFloorWaivers"] });
    // A second parent may not weaken what the first one locked, in either order; a harmless second parent is fine.
    w("repo/org/dsaf.config.json", { profile: "strict", rules: { "dsaf/a11y-image-alt": "error" }, locked: ["profile", "dsaf/a11y-image-alt", "allowFloorWaivers"], allowFloorWaivers: false });
    for (const [weak, re] of [[{ profile: "design-system" }, /"profile" is locked by .*org/], [{ rules: { "dsaf/a11y-image-alt": "off" } }, /rule "dsaf\/a11y-image-alt" is locked by .*org/], [{ allowFloorWaivers: true }, /"allowFloorWaivers" is locked by .*org/]]) {
      w("repo/weak.json", weak);
      w("repo/dsaf.config.json", { extends: ["./org", "./weak.json"] });
      assert.throws(() => loadConfig(join(root, "repo")), re, "a later sibling parent cannot weaken a lock");
    }
    w("repo/org/dsaf.config.json", { locked: ["allowFloorWaivers", "dsaf/a11y-image-alt"] });
    w("repo/weak.json", { allowFloorWaivers: true });
    w("repo/dsaf.config.json", { extends: ["./weak.json", "./org"] });
    assert.throws(() => loadConfig(join(root, "repo")), /"allowFloorWaivers" is locked by .*org/, "an earlier sibling's value does not survive a lock that leaves the name unset");
    w("repo/org/dsaf.config.json", { profile: "strict", rules: { "dsaf/a11y-image-alt": "warn" }, ignores: ["vendor/**"], locked: ["profile", "dsaf/a11y-image-alt", "ignores"] });
    w("repo/weak.json", { extends: "./org", rules: { "dsaf/a11y-image-alt": "error", "dsaf/hardcoded-color": "off" } });
    w("repo/dsaf.config.json", { extends: ["./org", "./weak.json"] });
    assert.deepEqual([loadConfig(join(root, "repo")).profile, loadConfig(join(root, "repo")).rules["dsaf/a11y-image-alt"]], ["strict", "error"], "a second parent that keeps or raises locked names loads");
    w("repo/dsaf.config.json", { ["bad" + String.fromCharCode(10) + "::error::x" + String.fromCharCode(27)]: 1 });
    assert.throws(() => loadConfig(join(root, "repo")), (err) => !/[\u0000-\u001f\u007f-\u009f]/.test(err.message) && err.message.includes("bad\\x0a::error::x\\x1b"), "config error text carries no control character");
    w("repo/org/dsaf.config.json", { locked: ["allowFloorWaivers"] });
    w("repo/dsaf.config.json", "{ not json");
    assert.throws(() => loadConfig(join(root, "repo")), /cannot be read as JSON/);
    w("repo/dsaf.config.json", { extends: "./dsaf.config.json" });
    assert.throws(() => loadConfig(join(root, "repo")), /cycle/);

    // Boundary confinement tests for auto-discovered configs vs explicit --config
    w("repo/dsaf.config.json", { extends: "../outside-org" });
    assert.throws(() => loadConfig(join(root, "repo")), /escapes repository root/, "auto-discovered extends ../outside must be rejected");
    w("repo/dsaf.config.json", { extends: join(root, "outside-org/dsaf.config.json") });
    assert.throws(() => loadConfig(join(root, "repo")), /escapes repository root/, "auto-discovered absolute extends outside repo must be rejected");
    w("repo/dsaf.config.json", { extends: "@evil/pkg" });
    assert.throws(() => loadConfig(join(root, "repo")), /cannot resolve "extends"/, "node_modules walk stops at repository root");
    if (trySymlink(join(root, "outside-org/dsaf.config.json"), join(root, "repo/sym-ext.json"), "file")) {
      w("repo/dsaf.config.json", { extends: "./sym-ext.json" });
      assert.throws(() => loadConfig(join(root, "repo")), /escapes repository root/, "symlinked extends escaping repo must be rejected");
    }
    w("repo/huge.json", JSON.stringify({ ignores: ["a/".repeat(300000)] }));
    w("repo/dsaf.config.json", { extends: "./huge.json" });
    assert.throws(() => loadConfig(join(root, "repo")), /256 KiB/, "oversized config must be rejected");
    w("repo/dsaf.config.json", { extends: "../outside-org" });
    const explicitCfg = loadConfig(join(root, "repo"), { configPath: join(root, "repo/dsaf.config.json") });
    assert.equal(explicitCfg.profile, "wcag22-aa", "explicit --config may extend outside repository root");
    rmSync(join(root, "repo/dsaf.config.json"));
    if (trySymlink(join(root, "outside-org/dsaf.config.json"), join(root, "repo/dsaf.config.json"), "file")) {
      assert.throws(() => loadConfig(join(root, "repo")), /outside repository root/, "symlinked dsaf.config.json escaping repo must be rejected");
    }

    // C8-08: UTF-16LE/BE BOM dsaf.config.json loads cleanly; binary dsaf.config.json fails cleanly
    {
      const c808Dir = join(root, "c808-utf16-cfg");
      mkdirSync(c808Dir, { recursive: true });
      const cfgText = JSON.stringify({ profile: "strict", rules: { "dsaf/hardcoded-color": "error" } });
      writeFileSync(join(c808Dir, "dsaf.config.json"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(cfgText, "utf16le")]));
      assert.equal(loadConfig(c808Dir).profile, "strict", "C8-08: UTF-16LE BOM dsaf.config.json must load");
      writeFileSync(join(c808Dir, "dsaf.config.json"), Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(cfgText, "utf16le").swap16()]));
      assert.equal(loadConfig(c808Dir).rules["dsaf/hardcoded-color"], "error", "C8-08: UTF-16BE BOM dsaf.config.json must load");
      writeFileSync(join(c808Dir, "dsaf.config.json"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
      assert.throws(() => loadConfig(c808Dir), /binary or undecodable/i, "C8-08 control: binary dsaf.config.json must fail cleanly");
    }

    const m = ignoreMatcher({ ignores: ["legacy/**", "**/*.gen.css", "docs/"] });
    assert.deepEqual(
      ["legacy/a.css", "src/legacy/a.css", "src/x.gen.css", "x.gen.css", "docs/a/b.html", "src/a.css"].map(m),
      [true, false, true, true, true, false]
    );
    const redosMatcher = ignoreMatcher({ ignores: ["**/**/*/**/**/*/**/target.css"] });
    const t0 = Date.now();
    assert.equal(redosMatcher("a/".repeat(40) + "miss.css"), false);
    assert.ok(Date.now() - t0 < 5000, "pathological **/* glob must finish without catastrophic backtracking");

    const applied = applyConfigRules(
      [
        { ruleId: "dsaf/hardcoded-color", tier: "reflex" },
        { ruleId: "dsaf/craft-tiny-text", tier: "reflex" },
        { ruleId: "dsaf/a11y-label", tier: "floor" },
      ],
      { hash: "abc", rules: { "dsaf/hardcoded-color": "off", "dsaf/craft-tiny-text": "error", "dsaf/a11y-label": "warn" } }
    );
    assert.deepEqual(applied.map((f) => `${f.ruleId}:${f.tier}`), ["dsaf/craft-tiny-text:floor", "dsaf/a11y-label:reflex"]);
    const inlineRaised = applyConfigRules([{ ruleId: "dsaf/craft-tiny-text", tier: "reflex" }], { rules: { "dsaf/craft-tiny-text": "error" } });
    assert.equal(inlineRaised[0].raisedBy, "config inline", "R8-ENG-M2: inline config without hash must emit 'config inline', not 'config undefined'");
    // R9-ENG-H1: **/ must enforce directory boundary and must not match arbitrary substring suffixes
    const mBtn = compileLinearGlob("**/button.tsx", { dirPrefix: true });
    assert.equal(mBtn("button.tsx"), true);
    assert.equal(mBtn("src/button.tsx"), true);
    assert.equal(mBtn("src/ui/button.tsx"), true);
    assert.equal(mBtn("src/my-button.tsx"), false);
    assert.equal(mBtn("my-button.tsx"), false);
    const mDist = compileLinearGlob("**/dist/**", { dirPrefix: true });
    assert.equal(mDist("dist/a.css"), true);
    assert.equal(mDist("packages/ui/dist/a.css"), true);
    assert.equal(mDist("src/redist/a.css"), false);
    assert.equal(mDist("distributable/a.css"), false);
    const mMid = compileLinearGlob("a/**/b", { exact: true });
    assert.equal(mMid("a/b"), true);
    assert.equal(mMid("a/x/b"), true);
    assert.equal(mMid("a/x/y/b"), true);
    assert.equal(mMid("a/xb"), false);
    assert.equal(mMid("a/x/yb"), false);
    const mUnanc = compileLinearGlob("button.tsx", { unanchored: true, exact: true });
    assert.equal(mUnanc("button.tsx"), true);
    assert.equal(mUnanc("src/button.tsx"), true);
    assert.equal(mUnanc("src/my-button.tsx"), false);

    // R10-SEC-H1 & R10-ENG-H1: DAG extends memoization/budget, containInRepo, assertConfigRespectsLocks, and "./"/null/exact globs
    for (let li = 0; li <= 8; li++) {
      const obj = li === 8
        ? { profile: "strict" }
        : { extends: Array.from({ length: 5 }, () => `./c${li + 1}.json`) };
      w(`repo/dag/c${li}.json`, obj);
    }
    const tDag0 = performance.now();
    const dagCfg = loadConfig(join(root, "repo/dag"), { configPath: join(root, "repo/dag/c0.json") });
    assert.equal(dagCfg.profile, "strict");
    assert.ok(performance.now() - tDag0 < 2500, "R10-SEC-H1: 9-layer fan-out 5 diamond extends DAG must memoize in <2500ms");
    const wideExt = { extends: Array.from({ length: 300 }, () => "./c8.json") };
    w("repo/dag/wide.json", wideExt);
    assert.throws(() => loadConfig(join(root, "repo/dag"), { configPath: join(root, "repo/dag/wide.json") }), /budget|visits/i);
    assert.throws(
      () => loadConfig(join(root, "repo"), { configPath: join(root, "outside-org/dsaf.config.json"), containInRepo: true }),
      /outside repository root/
    );
    w("repo/lock-base/dsaf.config.json", {
      profile: "wcag22-aa",
      rules: { "dsaf/a11y-image-alt": "error" },
      maxFileSize: 500000,
      allowFloorWaivers: false,
      locked: ["profile", "dsaf/a11y-image-alt", "maxFileSize", "allowFloorWaivers"],
    });
    const repoLockCfg = loadConfig(join(root, "repo/lock-base"));
    assert.throws(
      () => assertConfigRespectsLocks({ profile: "strict", rules: { "dsaf/a11y-image-alt": "error" }, maxFileSize: 500000, allowFloorWaivers: false }, repoLockCfg, "lax.json"),
      /locked/
    );
    assert.throws(
      () => assertConfigRespectsLocks({ profile: "wcag22-aa", rules: {}, maxFileSize: 500000, allowFloorWaivers: false }, repoLockCfg, "omitted-rule.json"),
      /locked/
    );
    assert.throws(
      () => assertConfigRespectsLocks({ profile: "wcag22-aa", rules: { "dsaf/a11y-image-alt": "error" }, maxFileSize: 100000, allowFloorWaivers: false }, repoLockCfg, "changed-size.json"),
      /locked/
    );
    assert.doesNotThrow(
      () => assertConfigRespectsLocks({ profile: "wcag22-aa", rules: { "dsaf/a11y-image-alt": "error" }, maxFileSize: 500000, allowFloorWaivers: false }, repoLockCfg, "matching.json")
    );
    const orgLockCfg = loadConfig(join(root, "repo/org"));
    assert.throws(
      () => assertConfigRespectsLocks({ allowFloorWaivers: true }, orgLockCfg, "org-waiver.json"),
      /locked/
    );
    w("repo/lock-base/lax.json", { profile: "strict", rules: { "dsaf/a11y-image-alt": "error" }, maxFileSize: 500000, allowFloorWaivers: false });
    assert.throws(
      () => loadEffectiveConfig(join(root, "repo/lock-base"), { configPath: join(root, "repo/lock-base/lax.json") }),
      /locked/,
      "R11-ENG-H1: loadEffectiveConfig must reject explicit configPath weakening locked workspace config"
    );
    w("repo/lock-base/strict-ok.json", { profile: "wcag22-aa", rules: { "dsaf/a11y-image-alt": "error" }, maxFileSize: 500000, allowFloorWaivers: false });
    const okEff = loadEffectiveConfig(join(root, "repo/lock-base"), { configPath: join(root, "repo/lock-base/strict-ok.json") });
    assert.equal(okEff.profile, "wcag22-aa");
    assert.deepEqual(
      okEff.locked,
      ["allowFloorWaivers", "dsaf/a11y-image-alt", "maxFileSize", "profile"],
      "R12-SEC-H3: explicit configPath must inherit workspaceCfg.locked so downstream gates stay locked"
    );
    {
      // Lock sources on the explicit-config path: the workspace config stays a source of its locks, also when the
      // explicit config lists every one of them again (no name is added to `locked` then) and adds one of its own.
      const wsFile = loadConfig(join(root, "repo/lock-base")).path;
      const okSources = lockSourcesOf(okEff);
      assert.ok(okSources.profile.includes(wsFile));
      w("repo/lock-base/relock.json", { profile: "wcag22-aa", rules: { "dsaf/a11y-image-alt": "error" }, maxFileSize: 500000, allowFloorWaivers: false, locked: ["allowFloorWaivers", "dsaf/a11y-image-alt", "maxFileSize", "profile", "gateVendored"] });
      const relock = loadEffectiveConfig(join(root, "repo/lock-base"), { configPath: join(root, "repo/lock-base/relock.json") });
      const rs = lockSourcesOf(relock);
      assert.ok(rs.profile.includes(wsFile), "the workspace config is still a source of the profile lock");
      assert.equal(rs.gateVendored.includes(wsFile), false);
      assert.equal(rs.profile.every((src) => rs.gateVendored.includes(src)), false, "so the explicit config's own gateVendored lock releases nothing");
      assert.equal(Object.keys(relock).includes("lockSources"), false);
    }
    w("repo/lock-implicit/dsaf.config.json", { locked: ["dsaf/a11y-image-alt"] });
    assert.equal(
      loadEffectiveConfig(join(root, "repo/lock-implicit"), { configPath: join(root, "repo/lock-implicit/dsaf.config.json") }).locked[0],
      "dsaf/a11y-image-alt",
      "R12-ENG-H2: passing workspace own configPath with locked implicit rule must not throw"
    );
    assert.equal(ignoreMatcher({ ignores: ["./", "././", ".", ""] })("a.css"), false, "R10-ENG-H1: ./ and empty ignores must not match files");
    assert.equal(compileLinearGlob(null, { dirPrefix: true })("a.css"), false, "R10-ENG-H1: null pattern must not crash");
    assert.equal(compileLinearGlob(null, { exact: true })(""), false, "R10-ENG-H1: exact null pattern must not match empty string");
    assert.equal(ignoreMatcher({ ignores: [""] })("/a.css"), false, "R10-ENG-H1: empty ignore must match nothing");
    assert.equal(compileLinearGlob("**/", { exact: true })(""), false, "R10-ENG-H1: exact **/ must not match empty string");
    assert.equal(compileLinearGlob("a/**/", { exact: true })("a/b"), true, "R10-ENG-H1: exact a/**/ must match files inside a/");
    assert.doesNotThrow(
      () => assertConfigRespectsLocks({ rules: {} }, { locked: ["toString", "constructor"], rules: {}, path: "locked.json" }),
      "R17-SEC-L3: Object.prototype property names in locked rules must not crash"
    );
    w("repo/lock-proto-base/dsaf.config.json", { locked: ["toString", "constructor"] });
    w("repo/lock-proto-child/dsaf.config.json", { extends: "../lock-proto-base/dsaf.config.json", rules: {} });
    assert.deepEqual(
      loadConfig(join(root, "repo/lock-proto-child")).locked,
      ["constructor", "toString"],
      "R17-SEC-L3: extends inheritance with prototype property names in locked must use own-property lookup"
    );
    w("repo/sib-proto-a/dsaf.config.json", { rules: { toString: "warn" } });
    w("repo/sib-proto-b/dsaf.config.json", { locked: ["toString"] });
    w("repo/sib-proto-child/dsaf.config.json", { extends: ["../sib-proto-a/dsaf.config.json", "../sib-proto-b/dsaf.config.json"] });
    assert.throws(
      () => loadConfig(join(root, "repo/sib-proto-child")),
      /locked/i,
      "R18-SEC-L1: sibling extends surviving rules check must use own-property lookup"
    );

    // R19-ENG-H2: applyConfigRules must ignore Object.prototype keys like toString / constructor
    const r19Out = applyConfigRules(
      [
        { ruleId: "toString", tier: "reflex", severity: "warning" },
        { ruleId: "constructor", tier: "floor", severity: "error" },
      ],
      { rules: { "dsaf/hardcoded-color": "off" }, hash: "test19" }
    );
    assert.deepEqual(
      r19Out.map((f) => f.ruleId),
      ["toString", "constructor"],
      "R19-ENG-H2: applyConfigRules must not treat Object.prototype methods as rule configs"
    );

    // customRules (custom-rules.mjs): validated per file, merged by id along extends, lockable, absent when none is declared.
    const crLegacy = { id: "custom/no-legacy-button", message: "Use <Button>.", level: "error", element: { name: "LegacyButton" } };
    w("repo/cr-org/dsaf.config.json", { customRules: [crLegacy], locked: ["customRules"] });
    w("repo/cr-app/dsaf.config.json", { extends: "../cr-org", customRules: [{ id: "custom/no-margin-left", message: "m", level: "warn", declaration: { property: "margin-left" } }] });
    const crCfg = loadConfig(join(root, "repo/cr-app"));
    assert.deepEqual(crCfg.customRules.map((r) => `${r.id}:${r.level}`), ["custom/no-legacy-button:error", "custom/no-margin-left:warn"], "parent rules first, child rules appended");
    assert.deepEqual(crCfg.customRules[0].element.name, ["LegacyButton"], "lists are normalized");
    w("repo/cr-app/dsaf.config.json", { extends: "../cr-org", customRules: [{ ...crLegacy, level: "note" }] });
    assert.throws(() => loadConfig(join(root, "repo/cr-app")), /custom rule "custom\/no-legacy-button" is locked by .*cr-org/, "a locked custom rule cannot be redefined");
    w("repo/cr-app/dsaf.config.json", { extends: "../cr-org", customRules: [crLegacy] });
    assert.equal(loadConfig(join(root, "repo/cr-app")).customRules.length, 1, "repeating a locked rule unchanged is allowed");
    w("repo/cr-app/dsaf.config.json", { customRules: [{ id: "custom/x", message: "m", level: "warn", script: "./x.js", declaration: { property: "color" } }] });
    assert.throws(() => loadConfig(join(root, "repo/cr-app")), /cr-app.*customRules\[0\] \(custom\/x\)\.script: is not supported/);
    w("repo/cr-app/dsaf.config.json", { customRules: "./rules.mjs" });
    assert.throws(() => loadConfig(join(root, "repo/cr-app")), /"customRules" must be an array/);
    w("repo/cr-plain/dsaf.config.json", { profile: "strict" });
    assert.equal(Object.hasOwn(loadConfig(join(root, "repo/cr-plain")), "customRules"), false, "no customRules key (and an unchanged hash) without custom rules");
    const crOrg = loadConfig(join(root, "repo/cr-org"));
    assert.throws(() => assertConfigRespectsLocks({ customRules: [] }, crOrg, "explicit.json"), /custom rule "custom\/no-legacy-button" is locked by .* must not be dropped/);
    assert.doesNotThrow(() => assertConfigRespectsLocks({ customRules: [crOrg.customRules[0]] }, crOrg, "explicit.json"));
    w("repo/cr-app/dsaf.config.json", { extends: "../cr-org", rules: { "custom/no-legacy-button": "off" } });
    assert.throws(() => loadConfig(join(root, "repo/cr-app")), /rule "custom\/no-legacy-button" is locked by .* cannot be lowered|custom rule "custom\/no-legacy-button" is locked by .* cannot be lowered/, "locked customRules cannot be turned off via rules");
    w("repo/cr-app/dsaf.config.json", { extends: "../cr-org", rules: { "custom/no-legacy-button": "warn" } });
    assert.throws(() => loadConfig(join(root, "repo/cr-app")), /rule "custom\/no-legacy-button" is locked by .* cannot be lowered|custom rule "custom\/no-legacy-button" is locked by .* cannot be lowered/, "locked error custom rule cannot be lowered to warn");
    assert.throws(() => assertConfigRespectsLocks({ customRules: [crOrg.customRules[0]], rules: { "custom/no-legacy-button": "off" } }, crOrg, "explicit.json"), /cannot be lowered/);
    w("repo/cr-warn-org/dsaf.config.json", { customRules: [{ id: "custom/warn-only", message: "m", level: "warn", declaration: { property: "color" } }], locked: ["custom/warn-only"] });
    const crWarnOrg = loadConfig(join(root, "repo/cr-warn-org"));
    assert.doesNotThrow(() => assertConfigRespectsLocks({ customRules: crWarnOrg.customRules, rules: { "custom/warn-only": "warn" } }, crWarnOrg, "explicit-warn.json"));
    assert.throws(() => assertConfigRespectsLocks({ customRules: crWarnOrg.customRules, rules: { "custom/warn-only": "off" } }, crWarnOrg, "explicit-off.json"), /cannot be lowered/);
    // S-11: locked: ["customRules"] must reject omitting a custom rule from candidate rules when base raised its level.
    w("repo/cr-raised-org/dsaf.config.json", { customRules: [{ id: "custom/foo", message: "m", level: "warn", declaration: { property: "color" } }], rules: { "custom/foo": "error" }, locked: ["customRules"] });
    const crRaisedOrg = loadConfig(join(root, "repo/cr-raised-org"));
    assert.throws(
      () => assertConfigRespectsLocks({ customRules: crRaisedOrg.customRules, rules: {} }, crRaisedOrg, "omitted-custom-rule.json"),
      /cannot be lowered/,
      "S-11: omitting a raised custom rule when customRules is locked must not silently lower it"
    );
    assert.doesNotThrow(
      () => assertConfigRespectsLocks({ customRules: crRaisedOrg.customRules, rules: { "custom/foo": "error" } }, crRaisedOrg, "kept-custom-rule.json")
    );
    // C-02: locked allowFloorWaivers / dsaf/floor-waiver-rejected must block rules["dsaf/floor-waiver-rejected"]: "off" / "warn".
    const lockedRejFinding = { ruleId: "dsaf/floor-waiver-rejected", tier: "floor", severity: "error", file: ".dsaf/waivers.json", line: 1 };
    assert.equal(
      applyConfigRules([lockedRejFinding], { locked: ["allowFloorWaivers"], rules: { "dsaf/floor-waiver-rejected": "off" } }).length,
      1,
      "C-02: locked allowFloorWaivers must prevent silencing dsaf/floor-waiver-rejected"
    );
    assert.equal(
      applyConfigRules([lockedRejFinding], { locked: ["dsaf/floor-waiver-rejected"], rules: { "dsaf/floor-waiver-rejected": "warn" } })[0].tier,
      "floor",
      "C-02: locked dsaf/floor-waiver-rejected must prevent downgrading floor-waiver-rejected to warn"
    );
    w("repo/vend-p1/dsaf.config.json", { vendored: ["legacy/**"], locked: ["vendored"] });
    w("repo/vend-p2/dsaf.config.json", { vendored: ["extra/**"] });
    w("repo/vend-child/dsaf.config.json", { extends: ["../vend-p1", "../vend-p2"] });
    assert.throws(() => loadConfig(join(root, "repo/vend-child")), /"vendored" is locked/, "sibling parent cannot add vendored globs when locked by earlier parent");

    // S2-18: scoped config under fallbackDir must enforce fallbackDir's locks and merge locked + lockSources
    mkdirSync(join(root, "repo/s2-scope/sub"), { recursive: true });
    w("repo/s2-scope/dsaf.config.json", { gateVendored: true, locked: ["gateVendored"] });
    w("repo/s2-scope/sub/dsaf.config.json", { gateVendored: false });
    assert.throws(
      () => loadEffectiveConfig(join(root, "repo/s2-scope/sub"), { fallbackDir: join(root, "repo/s2-scope") }),
      /"gateVendored" is locked/,
      "S2-18: scoped sub-config bypassing root locked gateVendored must fail"
    );
    w("repo/s2-scope/sub/dsaf.config.json", { gateVendored: true, profile: "strict", locked: ["profile"] });
    {
      const rootCfg = loadConfig(join(root, "repo/s2-scope"));
      const subEff = loadEffectiveConfig(join(root, "repo/s2-scope/sub"), { fallbackDir: join(root, "repo/s2-scope") });
      assert.deepEqual(subEff.locked, ["gateVendored", "profile"], "S2-18: merged locked preserves both root and sub locks");
      const subSources = lockSourcesOf(subEff);
      assert.ok(subSources?.gateVendored?.includes(rootCfg.path), "S2-18: lockSources preserves fallbackDir lock source");
      assert.ok(subSources?.profile?.includes(subEff.path), "S2-18: lockSources preserves scoped config lock source");
    }

    // S4-14: UTF-8 BOM in dsaf.config.json and extended parent configs parses cleanly; malformed BOM JSON still fails
    {
      const bomRoot = join(root, "repo/s4-bom");
      const bomParent = join(root, "repo/s4-bom-parent");
      mkdirSync(bomRoot, { recursive: true });
      mkdirSync(bomParent, { recursive: true });
      const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]);
      writeFileSync(
        join(bomParent, "dsaf.config.json"),
        Buffer.concat([utf8Bom, Buffer.from(JSON.stringify({ profile: "strict", trustVendoredMarkers: true, locked: ["profile", "trustVendoredMarkers"] }))])
      );
      writeFileSync(
        join(bomRoot, "dsaf.config.json"),
        Buffer.concat([utf8Bom, Buffer.from(JSON.stringify({ extends: "../s4-bom-parent", lowerStoryFloor: true, locked: ["lowerStoryFloor"] }))])
      );
      const bomCfg = loadConfig(bomRoot);
      assert.equal(bomCfg.profile, "strict", "S4-14: BOM parent config profile preserved");
      assert.equal(bomCfg.trustVendoredMarkers, true, "S4-14: BOM parent config trustVendoredMarkers preserved");
      assert.equal(bomCfg.lowerStoryFloor, true, "S4-14: BOM child config lowerStoryFloor preserved");
      assert.deepEqual(bomCfg.locked, ["lowerStoryFloor", "profile", "trustVendoredMarkers"], "S4-14: BOM locked keys merged");
      // R14-gate-6: defaultIgnores is validated, inherited and lockable; a config without it keeps its hash.
      const diDir = join(bomRoot, "r14-default-ignores");
      const diWrite = (name, json) => (mkdirSync(join(diDir, name), { recursive: true }), writeFileSync(join(diDir, name, "dsaf.config.json"), JSON.stringify(json)), join(diDir, name));
      diWrite("org", { defaultIgnores: true, locked: ["defaultIgnores"] });
      assert.equal(loadConfig(diWrite("child", { extends: "../org" })).defaultIgnores, true);
      assert.throws(() => loadConfig(diWrite("weaker", { extends: "../org", defaultIgnores: false })), /defaultIgnores/);
      assert.throws(() => loadConfig(diWrite("bad", { defaultIgnores: "no" })), /"defaultIgnores" must be true or false/);
      assert.notEqual(loadConfig(diWrite("on", { defaultIgnores: false })).hash, loadConfig(diWrite("off", {})).hash);
      const bomSources = lockSourcesOf(bomCfg);
      assert.ok(bomSources?.profile?.some((p) => p.endsWith("s4-bom-parent/dsaf.config.json") || p.endsWith("s4-bom-parent\\dsaf.config.json")));
      const bomEff = loadEffectiveConfig(bomRoot);
      assert.equal(lockSourcesOf(withLockSources({ ...bomEff }, bomEff))?.lowerStoryFloor?.[0], bomEff.path, "S4-03/S4-14: withLockSources preserves non-enumerable lockSources");
      assert.equal(Object.keys(withLockSources({ ...bomEff }, bomEff)).includes("lockSources"), false);
      const badBomDir = join(root, "repo/s4-bom-bad");
      mkdirSync(badBomDir, { recursive: true });
      writeFileSync(join(badBomDir, "dsaf.config.json"), Buffer.concat([utf8Bom, Buffer.from("{not-json")]));
      assert.throws(() => loadConfig(badBomDir), /cannot be read as JSON/, "S4-14: malformed JSON after BOM still fails closed");
    }

    if (process.platform !== "win32" && (typeof process.getuid !== "function" || process.getuid() !== 0)) {
      const eaccesDir = join(root, "repo", "eacces-cfg");
      const eaccesSub = join(eaccesDir, "sub");
      mkdirSync(eaccesSub, { recursive: true });
      writeFileSync(join(eaccesDir, "dsaf.config.json"), JSON.stringify({ profile: "strict" }));
      chmodSync(eaccesDir, 0o000);
      try {
        assert.throws(() => findConfig(eaccesSub), /cannot be accessed/, "R24-SEC-L5: non-ENOENT lstatSync errors must fail closed");
      } finally {
        chmodSync(eaccesDir, 0o755);
      }
    }

    // DSAF's own reports and artifacts: the generator marker alone never exempts a file; location or full shape plus a
    // sibling run artifact does.
    const gen = join(root, "generated");
    mkdirSync(gen, { recursive: true });
    const fullReport = (v = CONFIG_VERSION) =>
      `<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="utf-8" />\n  ${dsafGeneratorMetaTag(v)}\n  <title>r</title>\n</head>\n<body>\n  <a class="skip-link" href="#main-content">Skip to main content</a>\n  <header class="topbar"><span>DSAF Audit Report</span></header>\n  <main class="wrap" id="main-content">\n    <section class="report-head"></section>\n  </main>\n</body>\n</html>\n`;
    const fullDoc = (schema, extra = {}) => {
      const doc = { schema };
      for (const k of DSAF_DOCUMENT_REQUIRED_KEYS[schema]) doc[k] = null;
      return JSON.stringify({ ...doc, ...extra }, null, 2) + "\n";
    };
    // 1. The reviewer's reproduction: one marker line in a hand-written page is not evidence.
    writeFileSync(join(gen, "page.html"), `<!doctype html><html lang="en"><head><meta name="generator" content="dsaf"><title>x</title></head><body><img src="a.png"></body></html>`);
    assert.equal(isDsafGeneratedFile(join(gen, "page.html")), false, "a marker line alone does not exempt a page");
    writeFileSync(join(gen, "hugo.html"), `<!doctype html><head><meta name="generator" content="Hugo 0.120" /></head>`);
    assert.equal(isDsafGeneratedFile(join(gen, "hugo.html")), false, "another generator is project content");
    // A full report shape on its own, or a lone complete artifact, is still not evidence.
    writeFileSync(join(gen, "report.html"), fullReport());
    assert.equal(isDsafReportHtmlShape(readFileSync(join(gen, "report.html"), "utf8")), true);
    assert.equal(isDsafGeneratedFile(join(gen, "report.html")), false, "full report shape without a sibling run artifact is scanned");
    writeFileSync(join(gen, "design-tokens.json"), `{ "color": { "schema": "dsaf-tokens/2", "$value": "#fff" } }`);
    assert.equal(isDsafGeneratedFile(join(gen, "design-tokens.json")), false, "a nested schema key is not the artifact marker");
    writeFileSync(join(gen, "report.css"), `/* <meta name="generator" content="dsaf 1" /> */`);
    assert.equal(isDsafGeneratedFile(join(gen, "report.css")), false, "only .html/.htm/.json are sniffed");
    assert.equal(isDsafGeneratedFile(join(gen, "missing.html")), false, "unreadable files are not generated");
    // A first-key-only artifact next to the full report is not a complete document, so neither is excluded.
    writeFileSync(join(gen, "tokens.json"), `{\n  "schema": "dsaf-tokens/2",\n  "generated": "x"\n}\n`);
    assert.equal(dsafDocumentSchema(readFileSync(join(gen, "tokens.json"), "utf8")), null, "first key only is not a complete document");
    assert.equal(isDsafGeneratedFile(join(gen, "report.html")), false);
    assert.equal(isDsafGeneratedFile(join(gen, "tokens.json")), false);
    // 2. A complete tokens.json next to the full report: both are DSAF output (a report copied with its artifacts).
    writeFileSync(join(gen, "tokens.json"), fullDoc("dsaf-tokens/2"));
    assert.deepEqual(classifyDsafGeneratedFile(join(gen, "report.html")), { reason: "beside-run-artifacts", underRunOutput: false });
    assert.equal(isDsafGeneratedFile(join(gen, "tokens.json")), true);
    assert.equal(isDsafGeneratedFile(join(gen, "page.html")), false, "the marker-only page next to real artifacts is still scanned");
    // A run artifact name holding another schema is not the artifact of that name.
    const wrong = join(root, "wrong-kind");
    mkdirSync(wrong, { recursive: true });
    writeFileSync(join(wrong, "report.html"), fullReport());
    writeFileSync(join(wrong, "recon.json"), fullDoc("dsaf-tokens/2"));
    assert.equal(isDsafGeneratedFile(join(wrong, "report.html")), false, "recon.json must hold dsaf-recon/1");
    // A full report shape under a version string with other characters is not the exact head.
    writeFileSync(join(wrong, "recon.json"), fullDoc("dsaf-recon/1"));
    writeFileSync(join(wrong, "report.html"), fullReport().replace(/content="dsaf [^"]*"/, 'content="dsaf"'));
    assert.equal(isDsafGeneratedFile(join(wrong, "report.html")), false, "the exact generator content format is part of the shape");
    // 3. Location: this run's output directory, or a directory with the default output name, on the marker.
    const custom = join(root, "custom-out");
    mkdirSync(custom, { recursive: true });
    writeFileSync(join(custom, "summary.html"), `<html><head><meta name="generator" content="dsaf 1" /></head></html>`);
    assert.deepEqual(classifyDsafGeneratedFile(join(custom, "summary.html"), { outDirs: [custom] }), { reason: "run-output-dir", underRunOutput: true });
    assert.equal(isDsafGeneratedFile(join(custom, "summary.html")), false, "without the run's --out it is project content");
    const defOut = join(root, "app", "audit-output", "old");
    mkdirSync(defOut, { recursive: true });
    writeFileSync(join(defOut, "r.html"), `<html><head><meta name="generator" content="dsaf 1" /></head></html>`);
    assert.deepEqual(classifyDsafGeneratedFile(join(defOut, "r.html")), { reason: "default-output-dir", underRunOutput: false });
    // The required keys kept here match the published schemas.
    const schemaDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas");
    if (existsSync(schemaDir)) {
      for (const [schema, keys] of Object.entries(DSAF_DOCUMENT_REQUIRED_KEYS)) {
        const m = /^dsaf-(.+)\/(\d+)$/.exec(schema);
        const file = join(schemaDir, `dsaf-${m[1]}-${m[2]}.schema.json`);
        const schemaDoc = JSON.parse(readFileSync(file, "utf8"));
        let published = schemaDoc.required.filter((k) => k !== "schema");
        if (Array.isArray(schemaDoc.oneOf)) {
          const dirBranch = schemaDoc.oneOf.find((b) => b?.properties?.kind?.const === "directory");
          if (dirBranch && Array.isArray(dirBranch.required)) {
            published = [...new Set([...published, ...dirBranch.required])];
          }
          const urlBranch = schemaDoc.oneOf.find((b) => b?.properties?.kind?.const === "url");
          if (urlBranch && Array.isArray(urlBranch.required)) {
            const urlPublished = [...new Set([...schemaDoc.required.filter((k) => k !== "schema"), ...urlBranch.required])];
            assert.deepEqual([...DSAF_RECON_URL_REQUIRED_KEYS].sort(), [...urlPublished].sort(), `URL required keys of ${schema} match ${file}`);
          }
        }
        assert.deepEqual([...keys].sort(), [...published].sort(), `required keys of ${schema} match ${file}`);
      }
    }
    // Inherited ignores stay relative to the directory of the config that declared them; a leading "/" anchors a glob
    // at that directory; a single config file keeps its serialized form and hash.
    {
      const gb = join(root, "globbase");
      mkdirSync(join(gb, ".git"), { recursive: true });
      mkdirSync(join(gb, "packages", "web"), { recursive: true });
      writeFileSync(join(gb, "dsaf.config.json"), JSON.stringify({ ignores: ["packages/web/legacy/**", "/packages/web/gen/**", "legacy/**"] }));
      const single = loadConfig(gb);
      assert.equal(single.ignores.bases, undefined, "a single config file gets no bases");
      assert.equal(single.hash, createHash("sha256").update(JSON.stringify({ rules: {}, ignores: ["packages/web/legacy/**", "/packages/web/gen/**", "legacy/**"], locked: [] })).digest("hex").slice(0, 12), "single-file hash unchanged");
      writeFileSync(join(gb, "packages", "web", "dsaf.config.json"), JSON.stringify({ extends: "../..", ignores: ["legacy/**"] }));
      const leaf = loadConfig(join(gb, "packages", "web"));
      const up = join("..", "..");
      assert.deepEqual([...leaf.ignores], ["packages/web/legacy/**", "/packages/web/gen/**", "legacy/**", "legacy/**"], "the same glob from two directories is kept twice");
      assert.deepEqual(leaf.ignores.bases, [up, up, up, ""]);
      assert.ok(!JSON.stringify(leaf).includes("\"bases\""));
      const ig = ignoreMatcher(leaf);
      assert.equal(ig("legacy/a.css"), true, "parent glob packages/web/legacy/** covers the leaf's legacy/");
      assert.equal(ig("gen/a.css"), true, "an anchored parent glob covers the leaf's gen/");
      assert.equal(ig("src/a.css"), false, "control");
      writeFileSync(join(gb, "dsaf.config.json"), JSON.stringify({ vendored: ["packages/web/gen/**"] }));
      writeFileSync(join(gb, "packages", "web", "dsaf.config.json"), JSON.stringify({ extends: "../..", vendored: ["gen/**"] }));
      const vLeaf = loadConfig(join(gb, "packages", "web"));
      assert.deepEqual([...vLeaf.vendored], ["packages/web/gen/**", "gen/**"]);
      assert.deepEqual(vLeaf.vendored.bases, [up, ""], "inherited vendored globs carry their config's directory");
      assert.equal(loadConfig(gb).vendored.bases, undefined, "a single config file gets no vendored bases");
      // Moving an inherited glob into the extending config changes what it matches, so it changes the hash too.
      writeFileSync(join(gb, "dsaf.config.json"), JSON.stringify({ ignores: ["legacy/**"] }));
      writeFileSync(join(gb, "packages", "web", "dsaf.config.json"), JSON.stringify({ extends: "../.." }));
      const inheritedHash = loadConfig(join(gb, "packages", "web")).hash;
      writeFileSync(join(gb, "packages", "web", "dsaf.config.json"), JSON.stringify({ ignores: ["legacy/**"] }));
      const inlineCfg = loadConfig(join(gb, "packages", "web"));
      assert.equal(inlineCfg.ignores.bases, undefined);
      assert.notEqual(inheritedHash, inlineCfg.hash, "an inherited glob and the same glob written inline hash differently");
      assert.equal(inlineCfg.hash, createHash("sha256").update(JSON.stringify({ rules: {}, ignores: ["legacy/**"], locked: [] })).digest("hex").slice(0, 12), "single-file hash is the plain JSON hash");
      assert.equal(ignoreMatcher({ ignores: ["/dist/**"] })("dist/a.css"), true, "a leading / anchors at the config directory");
      assert.equal(ignoreMatcher({ ignores: ["*.css"] })("x/a.css"), false, "*.css matches the top level only");
      assert.equal(ignoreMatcher({ ignores: ["**/*.css"] })("x/a.css"), true);
    }
    // Only an ancestor config keeps its directory as a glob base. An npm preset (node_modules) or a sibling ../org-policy
    // parent applies its globs to the extending config's directory, with the same hash as a chain without bases.
    {
      assert.equal(isAncestorBase(""), true);
      assert.equal(isAncestorBase(join("..", "..")), true);
      assert.equal(isAncestorBase(join("node_modules", "@org", "cfg")), false);
      assert.equal(isAncestorBase(join("..", "org-policy")), false);
      const plainHash = (eff) => createHash("sha256").update(JSON.stringify(eff)).digest("hex").slice(0, 12);
      const pr = join(root, "presetbase");
      mkdirSync(join(pr, "proj", ".git"), { recursive: true });
      mkdirSync(join(pr, "proj", "node_modules", "@org", "cfg"), { recursive: true });
      writeFileSync(join(pr, "proj", "node_modules", "@org", "cfg", "dsaf.config.json"), JSON.stringify({ ignores: ["legacy/**"], vendored: ["gen/**"] }));
      writeFileSync(join(pr, "proj", "dsaf.config.json"), JSON.stringify({ extends: "@org/cfg" }));
      const pkg = loadConfig(join(pr, "proj"));
      assert.equal(pkg.ignores.bases, undefined, "an npm preset's ignores get no base");
      assert.equal(pkg.vendored.bases, undefined, "an npm preset's vendored globs get no base");
      assert.equal(ignoreMatcher(pkg)("legacy/a.css"), true, "an npm preset's ignores apply to the project");
      assert.equal(pkg.hash, plainHash({ rules: {}, ignores: ["legacy/**"], vendored: ["gen/**"], locked: [] }), "npm preset chain keeps the plain hash");
      // Sibling parent: org-policy next to the project (explicit --config, so the repo boundary does not apply).
      mkdirSync(join(pr, "org-policy"), { recursive: true });
      writeFileSync(join(pr, "org-policy", "dsaf.config.json"), JSON.stringify({ ignores: ["legacy/**"] }));
      mkdirSync(join(pr, "sib"), { recursive: true });
      writeFileSync(join(pr, "sib", "dsaf.config.json"), JSON.stringify({ extends: "../org-policy/dsaf.config.json", ignores: ["tmp/**"] }));
      const sib = loadConfig(join(pr, "sib"), { configPath: join(pr, "sib", "dsaf.config.json") });
      assert.equal(sib.ignores.bases, undefined, "a sibling parent's ignores get no base");
      assert.equal(ignoreMatcher(sib)("legacy/a.css"), true, "a sibling parent's ignores apply to the extending config's directory");
      assert.equal(sib.hash, plainHash({ rules: {}, ignores: ["legacy/**", "tmp/**"], locked: [] }), "sibling chain keeps the plain hash");
      // A root parent plus an npm preset: only the ancestor keeps its base.
      mkdirSync(join(pr, "proj", "packages", "web"), { recursive: true });
      writeFileSync(join(pr, "proj", "dsaf.config.json"), JSON.stringify({ extends: "@org/cfg", ignores: ["packages/web/old/**"] }));
      writeFileSync(join(pr, "proj", "packages", "web", "dsaf.config.json"), JSON.stringify({ extends: "../.." }));
      const mixed = loadConfig(join(pr, "proj", "packages", "web"));
      assert.deepEqual([...mixed.ignores], ["legacy/**", "packages/web/old/**"]);
      assert.deepEqual(mixed.ignores.bases, ["", join("..", "..")], "the monorepo root keeps its base; the preset applies from the leaf");
      const mixedIg = ignoreMatcher(mixed);
      assert.equal(mixedIg("old/a.css"), true);
      assert.equal(mixedIg("legacy/a.css"), true);
      assert.equal(mixedIg("src/a.css"), false, "control");
      assert.equal(ignoreMatcher({ ignores: Object.assign(["legacy/**"], { bases: [join("..", "x")] }), path: join(pr, "sib", "dsaf.config.json") })("legacy/a.css"), true, "a non-ancestor base passed in by hand is not honoured");
      // Segments split by the platform separator only: win32 takes both separators, POSIX only "/".
      assert.equal(isAncestorBase("..\\..", "\\"), true);
      assert.equal(isAncestorBase("../..", "\\"), true);
      assert.equal(isAncestorBase("..\\..", "/"), false, "on POSIX `..\\..` is one directory name");
      assert.equal(isAncestorBase("../../", "/"), true);
      assert.equal(isAncestorBase("..foo", "/"), false);
      assert.equal(isAncestorBase("../..foo", "/"), false);
      assert.equal(isAncestorBase("/..", "/"), false);
      // The hash of a loaded config is the hash of what it applies: recomputing it gives the same value, and a copy that
      // lost its bases (JSON round trip) hashes like a chain without them.
      assert.equal(effectiveConfigHash(mixed), mixed.hash);
      assert.equal(effectiveConfigHash(pkg), pkg.hash);
      const roundTrip = JSON.parse(JSON.stringify(mixed));
      assert.notEqual(effectiveConfigHash(roundTrip), mixed.hash);
      assert.equal(effectiveConfigHash(roundTrip), plainHash({ rules: {}, ignores: ["legacy/**", "packages/web/old/**"], vendored: ["gen/**"], locked: [] }));
      assert.equal(effectiveConfigHash({ ...mixed, path: undefined }), effectiveConfigHash(roundTrip), "bases without a config path do not apply");
    }
    // A child directory literally named `..\..` is not an ancestor on POSIX: its globs apply from the extending config.
    if (process.platform !== "win32") {
      const bs = join(root, "bsdir");
      const child = join(bs, "..\\..");
      mkdirSync(join(bs, ".git"), { recursive: true });
      mkdirSync(child, { recursive: true });
      writeFileSync(join(child, "dsaf.config.json"), JSON.stringify({ ignores: ["legacy/**"] }));
      writeFileSync(join(bs, "dsaf.config.json"), JSON.stringify({ extends: "./..\\../dsaf.config.json" }));
      const bc = loadConfig(bs);
      assert.equal(bc.ignores.bases, undefined, "a child named `..\\..` gets no base");
      assert.equal(ignoreMatcher(bc)("legacy/a.html"), true);
      assert.equal(bc.hash, createHash("sha256").update(JSON.stringify({ rules: {}, ignores: ["legacy/**"], locked: [] })).digest("hex").slice(0, 12));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log("DSAF_CONFIG_SELF_TEST_PASSED (nearest-in-repo + extends + locked + unknown key + ignores + rule levels)");
  return 0;
}

if (isDirectCliEntry(import.meta.url)) {
  const argv = process.argv.slice(2);
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        "self-test": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    emitErrorJsonAndExit(2, safeErr(err), argv);
  }
  if (values["self-test"]) process.exit(runSelfTest());
  if (values.help) {
    console.log("Usage: dsaf config [dir] [--json]\nPrints the effective dsaf.config.json for <dir> (default: current directory) as JSON, with `extends` resolved; prints null when no config applies. Exit 2 on an invalid config.");
    process.exit(0);
  }
  if (positionals.length > 1) {
    emitErrorJsonAndExit(2, `Unexpected positional argument '${positionals[1]}'. Pass a single [dir].`, argv);
  }
  try {
    const cfg = loadConfig(positionals[0] || ".");
    console.log(JSON.stringify(cfg, null, 2));
    // The rule catalog is loaded only when there is a name to look up.
    if (cfg && (cfg.locked.length > 0 || Object.keys(cfg.rules).length > 0)) import("./ci-report.mjs").then((m) => m.noticeUnknownConfigIds(cfg));
  } catch (err) {
    emitErrorJsonAndExit(2, safeErr(err), argv);
  }
}
