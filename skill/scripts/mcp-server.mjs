#!/usr/bin/env node
/**
 * DSAF — Zero-Dependency Lazy-Load Stdio MCP Server & Client Config Installer (`dsaf mcp`).
 * Exposes 16 audit, inspect, manifest, rule-routing, diff-classification & dry-run preview tools
 * (read-only for project files unless `dsaf_audit` receives optional `outDir`;
 * `dsaf_doctor` may update `~/.dsaf/update-check.json` unless `offline: true` or `DSAF_NO_UPDATE_CHECK=1`)
 * over async queued JSON-RPC 2.0 stdio (Content-Length & NDJSON). Every path argument must lie inside a workspace root
 * (DSAF_MCP_ROOTS, else the client's `roots`, else the start directory); tool calls run in a worker thread with a
 * deadline, so `ping` is answered and `notifications/cancelled` stops a call while it runs,
 * plus `dsaf mcp install` to wire Claude, Cursor, Antigravity (JSON) or Codex (config.toml) MCP config.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, realpathSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { emitErrorJsonAndExit, isDirectCliEntry, MCP_TOOL_DEFINITIONS } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const MCP_SERVER_VERSION = DSAF_VERSION;
export const MCP_PROTOCOL_VERSION = "2024-11-05";

export const TOOL_DEFINITIONS = MCP_TOOL_DEFINITIONS;

function requireTarget(args) {
  if (typeof args.target !== "string" || args.target.trim().length === 0) {
    throw new Error("Parameter 'target' is required.");
  }
  return args.target;
}

function optString(args, key) {
  if (args[key] === undefined || args[key] === null) return undefined;
  if (typeof args[key] !== "string") {
    throw new Error(`Parameter '${key}' must be a string.`);
  }
  if (args[key].trim().length === 0) {
    throw new Error(`Parameter '${key}' must not be empty or whitespace-only.`);
  }
  return args[key];
}

function optStringArray(args, key) {
  if (args[key] === undefined || args[key] === null) return undefined;
  if (!Array.isArray(args[key]) || !args[key].every((x) => typeof x === "string" && x.trim().length > 0)) {
    throw new Error(`Parameter '${key}' must be an array of non-empty strings.`);
  }
  return args[key];
}

function optBool(args, key) {
  if (args[key] === undefined || args[key] === null) return false;
  if (typeof args[key] !== "boolean") {
    throw new Error(`Parameter '${key}' must be a boolean.`);
  }
  return args[key];
}

function optBoolOptional(args, key) {
  if (args[key] === undefined || args[key] === null) return undefined;
  if (typeof args[key] !== "boolean") {
    throw new Error(`Parameter '${key}' must be a boolean.`);
  }
  return args[key];
}

function optPosInt(args, key) {
  if (args[key] === undefined || args[key] === null) return undefined;
  if (typeof args[key] !== "number" || !Number.isInteger(args[key]) || args[key] < 1) {
    throw new Error(`Parameter '${key}' must be a positive integer.`);
  }
  return args[key];
}

function optNonNegInt(args, key) {
  if (args[key] === undefined || args[key] === null) return undefined;
  if (typeof args[key] !== "number" || !Number.isInteger(args[key]) || args[key] < 0) {
    throw new Error(`Parameter '${key}' must be a non-negative integer.`);
  }
  return args[key];
}

export function safeHomedir() {
  try {
    return String(homedir() || "").trim();
  } catch {
    return "";
  }
}

const PATH_CI = process.platform === "darwin" || process.platform === "win32";

function isWithinDir(rootCanon, pathCanon) {
  const rel = relative(PATH_CI ? rootCanon.toLowerCase() : rootCanon, PATH_CI ? pathCanon.toLowerCase() : pathCanon);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const MCP_ROOTS_HINT = `Set DSAF_MCP_ROOTS to the project directories this server may read (separated by '${delimiter}') in the server's MCP config "env", or start the server inside the project.`;

/**
 * The directories MCP tool arguments may name, as canonical paths (symlinks resolved): DSAF_MCP_ROOTS when set, else
 * the roots the client listed, else the directory the server was started in. A start directory that is the
 * filesystem root, the home directory or a parent of it is not a project (desktop clients start servers there), so it
 * is not a root: `roots` is empty and only git repositories below the home directory are allowed (see assertInMcpRoots).
 */
export function resolveMcpRoots({ env = process.env, cwd = process.cwd(), home = safeHomedir(), clientRoots = null } = {}) {
  const canonList = (list) => [...new Set(list.map((d) => canonPathSimple(resolve(cwd, d))))];
  const fromEnv = String(env.DSAF_MCP_ROOTS || "")
    .split(delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  if (fromEnv.length > 0) return { roots: canonList(fromEnv), source: "env" };
  const fromClient = (clientRoots || []).filter((d) => typeof d === "string" && d.trim() && isAbsolute(d));
  if (fromClient.length > 0) return { roots: canonList(fromClient), source: "client" };
  const cwdCanon = canonPathSimple(cwd);
  const homeCanon = home ? canonPathSimple(home) : "";
  if (dirname(cwdCanon) === cwdCanon || (homeCanon && isWithinDir(cwdCanon, homeCanon))) {
    return { roots: [], source: "home-repos", home: homeCanon, startedIn: cwdCanon };
  }
  return { roots: [cwdCanon], source: "cwd" };
}

/** Directory paths from a client's `roots/list` result: local file URIs only, anything else is ignored. */
export function clientRootDirs(result) {
  const out = [];
  for (const r of Array.isArray(result?.roots) ? result.roots : []) {
    try {
      if (typeof r?.uri === "string" && /^file:/i.test(r.uri)) out.push(fileURLToPath(r.uri));
    } catch {}
  }
  return out;
}

function assertInMcpRoots(rootInfo, absPath, label, raw) {
  if (rootInfo === null) return; // no confinement asked for (a caller that passed `roots: null`)
  const canon = canonPathSimple(absPath);
  if (rootInfo.source !== "home-repos") {
    if (rootInfo.roots.some((r) => isWithinDir(r, canon))) return;
    throw new Error(
      `Parameter '${label}' is outside the workspace root${rootInfo.roots.length > 1 ? "s" : ""} (${rootInfo.roots.join(", ")}): ${raw}. ${MCP_ROOTS_HINT}`
    );
  }
  // No project to anchor on: allow a path only inside a git repository that lies below the home directory and under
  // no hidden directory, so dotfiles, ~/Library and the rest of the machine stay out of reach.
  const home = rootInfo.home;
  if (home) {
    for (let dir = canon; isWithinDir(home, dir) && !isWithinDir(dir, home); dir = dirname(dir)) {
      if (!existsSync(join(dir, ".git"))) continue;
      if (!relative(home, dir).split(sep).some((seg) => seg.startsWith("."))) return;
      break;
    }
  }
  throw new Error(
    `Parameter '${label}' is not allowed: ${raw}. The server was started in ${rootInfo.startedIn}, which is not a project, and the client listed no roots, so only paths inside a git repository below the home directory (and under no hidden directory) can be read. ${MCP_ROOTS_HINT}`
  );
}

// Arguments that name a file or directory. `target`, `tokens`, `base`, `head` and `rootDir` resolve against the
// start directory; the others against the directory of the tool's main path, as the handlers resolve them.
const MCP_AUX_PATH_ARGS = ["figma", "runtime", "codeConnect", "figmaPath", "outDir", "designMdPath", "findingBaselinePath", "configPath", "customPath", "scope"];

/** Every path a tool call names must lie inside a workspace root, symlinks resolved; checked before any tool code runs. */
function assertMcpArgsInRoots(name, args, rootInfo) {
  if (rootInfo === null) return;
  const check = (abs, label, raw) => assertInMcpRoots(rootInfo, abs, label, raw);
  const str = (k) => (typeof args[k] === "string" && args[k].trim() ? args[k] : null);
  const mainKey = name === "dsaf_figma_diff" ? "tokens" : "target";
  let main = str(mainKey);
  if (name === "dsaf_inspect") {
    // With `cdp`, `target` picks a browser tab; a scheme means a URL (a Windows drive letter is a path). `sample` reads nothing.
    const isUrl = main !== null && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(main) && !/^[a-zA-Z]:[\\/]/.test(main);
    if (str("cdp") || isUrl || (args.sample !== undefined && args.sample !== null)) main = null;
  }
  let baseDir = process.cwd();
  if (main !== null) {
    const absMain = resolve(main);
    check(absMain, mainKey, main);
    baseDir = existsSync(absMain) && statSync(absMain).isFile() ? dirname(absMain) : absMain;
  }
  for (const k of ["base", "head", "rootDir"]) {
    if (str(k)) check(resolve(args[k]), k, args[k]);
  }
  for (const k of MCP_AUX_PATH_ARGS) {
    if (str(k)) check(resolve(baseDir, args[k]), k, args[k]);
  }
  for (const k of ["dsCss", "paths"]) {
    if (!Array.isArray(args[k])) continue;
    for (const entry of args[k]) {
      if (typeof entry !== "string") continue;
      for (const part of k === "dsCss" ? entry.split(",") : [entry]) {
        if (part.trim()) check(resolve(baseDir, part.trim()), k, part.trim());
      }
    }
  }
}

function assertNoSymlinkSegments(rootDir, targetPath, label) {
  const absRoot = resolve(rootDir);
  const realRoot = canonPathSimple(rootDir);
  const absTarget = resolve(targetPath);
  const ci = process.platform === "darwin" || process.platform === "win32";
  const checkFromBase = (baseDir) => {
    const rel = relative(ci ? baseDir.toLowerCase() : baseDir, ci ? absTarget.toLowerCase() : absTarget);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
    const parts = relative(baseDir, absTarget).split(sep).filter(Boolean);
    let cur = baseDir;
    for (const seg of parts) {
      cur = join(cur, seg);
      let lst;
      try {
        lst = lstatSync(cur);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        throw new Error(`Refusing symlink in ${label} path: ${cur}`);
      }
    }
    return true;
  };
  const checkedLex = checkFromBase(absRoot);
  const checkedReal = checkFromBase(realRoot);
  if (!checkedLex && !checkedReal) {
    let cur = absTarget;
    const normRealRoot = ci ? realRoot.toLowerCase() : realRoot;
    while (true) {
      const curCanon = ci ? canonPathSimple(cur).toLowerCase() : canonPathSimple(cur);
      if (curCanon === normRealRoot) break;
      try {
        if (lstatSync(cur).isSymbolicLink()) {
          throw new Error(`Refusing symlink in ${label} path: ${cur}`);
        }
      } catch (err) {
        if (err?.message?.startsWith("Refusing symlink")) throw err;
      }
      const par = dirname(cur);
      if (par === cur) break;
      cur = par;
    }
  }
}

function decodeTextBytes(buf) {
  if (!buf) return null;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
    return b.indexOf(0, 3) !== -1 ? null : b.subarray(3).toString("utf8");
  }
  const decodeUtf16Be = (s) => Buffer.from(s).swap16().toString("utf16le");
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) {
    return b.subarray(2, b.length - (b.length % 2)).toString("utf16le");
  }
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
    return decodeUtf16Be(b.subarray(2, b.length - (b.length % 2)));
  }
  const head = b.subarray(0, 8192);
  if (!head.includes(0)) {
    return b.indexOf(0, head.length) !== -1 ? null : b.toString("utf8");
  }
  if (head.length < 4) return null;
  let evenNul = 0;
  let oddNul = 0;
  for (let i = 0; i < head.length; i++) if (head[i] === 0) i % 2 === 0 ? evenNul++ : oddNul++;
  const half = head.length / 2;
  if (oddNul >= 2 && oddNul > half * 0.6 && evenNul < half * 0.1) {
    return b.subarray(0, b.length - (b.length % 2)).toString("utf16le");
  }
  if (evenNul >= 2 && evenNul > half * 0.6 && oddNul < half * 0.1) {
    return decodeUtf16Be(b.subarray(0, b.length - (b.length % 2)));
  }
  return null;
}

function validateJsonObjectFile(filePath, label, { rootDirs = null } = {}) {
  const abs = resolve(filePath);
  let lst;
  try {
    lst = lstatSync(abs);
  } catch {
    throw new Error(`${label} file not found: ${abs}`);
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Refusing symlink or non-regular ${label} file: ${abs}`);
  }
  if (findNonSymlinkAncestorRoot(dirname(abs))) {
    throw new Error(`Refusing symlinked directory in ${label} path: ${abs}`);
  }
  if (Array.isArray(rootDirs) && rootDirs.length > 0) {
    const absReal = canonPathSimple(abs);
    const ci = process.platform === "darwin" || process.platform === "win32";
    let matchedRoot = null;
    for (const rd of rootDirs) {
      if (!rd) continue;
      const rReal = canonPathSimple(rd);
      const rel = relative(ci ? rReal.toLowerCase() : rReal, ci ? absReal.toLowerCase() : absReal);
      if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
        matchedRoot = rd;
        break;
      }
    }
    if (!matchedRoot) {
      throw new Error(`${label} path escapes workspace root: ${filePath}`);
    }
    assertNoSymlinkSegments(matchedRoot, abs, label);
  }
  if (lst.size > 10_000_000) {
    throw new Error(`${label} file exceeds 10 MB size limit (${lst.size} bytes): ${abs}`);
  }
  let parsed;
  try {
    const decoded = decodeTextBytes(readFileSync(abs));
    if (decoded === null) {
      throw new Error("binary content contains NUL bytes");
    }
    parsed = JSON.parse(decoded.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new Error(`Invalid JSON in ${label} file ${abs}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid ${label} JSON in ${abs}: expected a JSON object.`);
  }
  return abs;
}

async function assertMcpAuxPathsContained(absTarget, paths, label, { splitCommas = true, rootDirOverride = null } = {}) {
  const list = Array.isArray(paths) ? paths : [paths];
  const entries = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "string") continue;
    const parts = splitCommas ? raw.split(",") : [raw];
    for (const part of parts) {
      const p = part.trim();
      if (!p) {
        throw new Error(`Parameter '${label}' must not contain empty file paths.`);
      }
      entries.push(p);
    }
  }
  if (entries.length === 0) return [];
  const baseDir = existsSync(absTarget) && statSync(absTarget).isFile() ? dirname(absTarget) : absTarget;
  const { findGitRoot } = await import("./ci-report.mjs");
  const rootDir = rootDirOverride || findGitRoot(baseDir) || baseDir;
  const rootReal = canonPathSimple(rootDir);
  const ci = process.platform === "darwin" || process.platform === "win32";
  const resolvedOut = [];
  for (const p of entries) {
    const cand = isAbsolute(p) ? resolve(p) : resolve(baseDir, p);
    try {
      if (lstatSync(cand).isSymbolicLink()) {
        throw new Error(`Refusing symlink in '${label}' path: ${p}`);
      }
    } catch (err) {
      if (err?.message?.startsWith("Refusing symlink")) throw err;
    }
    const candReal = canonPathSimple(cand);
    const rel = relative(ci ? rootReal.toLowerCase() : rootReal, ci ? candReal.toLowerCase() : candReal);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`Parameter '${label}' path escapes repository root: ${p}`);
    }
    assertNoSymlinkSegments(rootDir, cand, label);
    resolvedOut.push(cand);
  }
  return resolvedOut;
}

function isDisallowedIpv4(a, b, c, d) {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)) return true;
  if ((a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return true;
  if ((a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99) || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) || a >= 224) return true;
  return false;
}

function isDisallowedInspectHost(rawHost) {
  const host = String(rawHost || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "").replace(/%.*/, "");
  if (!host || host === "metadata" || host === "metadata.google.internal" || host === "metadata.goog" || host === "instance-data") {
    return true;
  }
  if (!host.includes(":")) {
    if (/[\s/?#@\\]/.test(host)) return true;
    let canon;
    try {
      canon = new URL(`http://${host}`).hostname;
    } catch {
      return true;
    }
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(canon)) {
      const [a, b, c, d] = canon.split(".").map(Number);
      return isDisallowedIpv4(a, b, c, d);
    }
    return false;
  }
  let ipv6 = host;
  const lastColon = host.lastIndexOf(":");
  const tail = host.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(tail)) return true;
    const [a, b, c, d] = tail.split(".").map(Number);
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return true;
    ipv6 = `${host.slice(0, lastColon)}:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = ipv6.split("::");
  if (halves.length > 2) return true;
  const parseParts = (s) => (s === "" ? [] : s.split(":").map((p) => (/^[0-9a-f]{1,4}$/.test(p) ? Number.parseInt(p, 16) : -1)));
  const left = parseParts(halves[0]);
  const right = halves.length === 2 ? parseParts(halves[1]) : [];
  if (left.includes(-1) || right.includes(-1)) return true;
  const words =
    halves.length === 2
      ? left.length + right.length < 8
        ? [...left, ...Array(8 - left.length - right.length).fill(0), ...right]
        : null
      : left.length === 8
      ? left
      : null;
  if (!words) return true;
  if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0 && words[6] === 0 && words[7] === 1) {
    return false;
  }
  if (words.every((w) => w === 0)) return true;
  if ((words[0] & 0xffc0) === 0xfe80 || (words[0] & 0xffc0) === 0xfec0 || (words[0] & 0xfe00) === 0xfc00 || (words[0] & 0xff00) === 0xff00) {
    return true;
  }
  if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) return true;
  if (words[0] === 0x2001 && (words[1] === 0 || words[1] === 0x0db8 || (words[1] & 0xfff0) === 0x0010 || (words[1] & 0xfff0) === 0x0020)) {
    return true;
  }
  const ip4 = [words[6] >> 8, words[6] & 0xff, words[7] >> 8, words[7] & 0xff];
  if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0xffff) {
    return isDisallowedIpv4(...ip4);
  }
  if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) {
    return true;
  }
  if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0xffff && words[5] === 0) {
    return isDisallowedIpv4(...ip4);
  }
  if (words[0] === 0x0064 && words[1] === 0xff9b) {
    return words[2] !== 0 || words[3] !== 0 || words[4] !== 0 || words[5] !== 0 || isDisallowedIpv4(...ip4);
  }
  if (words[0] === 0x2002) return isDisallowedIpv4(words[1] >> 8, words[1] & 0xff, words[2] >> 8, words[2] & 0xff);
  return false;
}

/**
 * The message of a failed `dsaf inspect` child, for the MCP client: no list of the user's open CDP pages, no Playwright
 * "Call log:" block and no ANSI colour codes, whether they arrive raw or already escaped (`\x1b[2m`, `\x0aCall log:`).
 */
export function sanitizeInspectErr(m) {
  return String(m || "")
    .replace(/\s*Open pages:[\s\S]*$/i, "")
    .replace(/(?:\s*\n|\\x0a)\s*Call log:[\s\S]*$/i, "")
    .replace(/(?:\u001b|\\x1b)\[[0-?]*[ -/]*[@-~]/g, "")
    .trim();
}

function validateInspectCdp(rawCdp) {
  const s = String(rawCdp || "").trim();
  if (!s) throw new Error("Parameter 'cdp' must not be empty.");
  if (/^\d+$/.test(s)) {
    const port = Number(s);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid CDP port '${s}': expected 1..65535.`);
    return;
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`Invalid CDP endpoint '${s}': expected a port or loopback http(s)/ws(s) URL.`);
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(u.protocol)) {
    throw new Error(`dsaf_inspect rejects disallowed CDP scheme '${u.protocol}'.`);
  }
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h !== "localhost" && h !== "127.0.0.1" && h !== "::1") {
    throw new Error(`dsaf_inspect restricts CDP endpoints to loopback hosts (localhost, 127.0.0.1, ::1); got '${u.hostname}'.`);
  }
}

function findNonSymlinkAncestorRoot(dirPath) {
  let cur = resolve(dirPath);
  let root = null;
  while (true) {
    const par = dirname(cur);
    if (par === cur) break;
    try {
      if (dirname(par) !== par && lstatSync(cur).isSymbolicLink()) root = par;
    } catch {}
    cur = par;
  }
  return root;
}

function safeDesignMdCeiling(p, findGitRoot) {
  const absP = resolve(p);
  let isDir = false;
  let isSym = false;
  try {
    isSym = lstatSync(absP).isSymbolicLink();
    isDir = existsSync(absP) && statSync(absP).isDirectory();
  } catch {}
  const checkDir = isDir ? absP : dirname(absP);
  const symAncestor = findNonSymlinkAncestorRoot(checkDir);
  if (isDir && !isSym && !symAncestor) return absP;
  if (symAncestor) return findGitRoot(symAncestor) || symAncestor;
  return findGitRoot(checkDir) || dirname(absP);
}

function resolveMcpDesignMdRoot(absTarget, rawRootDir, findGitRoot) {
  const baseCeiling = safeDesignMdCeiling(absTarget, findGitRoot);
  if (!rawRootDir) return baseCeiling;
  const reqRoot = resolve(rawRootDir);
  if (dirname(reqRoot) === reqRoot) {
    throw new Error(`Parameter 'rootDir' cannot be filesystem root: ${rawRootDir}`);
  }
  assertPathWithinRoot(baseCeiling, reqRoot, "rootDir", { allowEqual: true });
  return reqRoot;
}

async function resolveMcpGatePolicy(absTarget, args, { allowNonDir = false, scope = undefined, allowScopeNew = false, allowWaiverError = false } = {}) {
  const rawProfile = optString(args, "profile");
  const rawRuleSet = optString(args, "ruleSet");
  const rawConfigPath = optString(args, "configPath");
  const reqMaxFileSize = optNonNegInt(args, "maxFileSize");
  const reqFailOnUnanalysed = optBoolOptional(args, "failOnUnanalysed");
  const reqGateVendored = optBoolOptional(args, "gateVendored");
  const [{ assertGateProfile, collectWaiverCustomRules, DEFAULT_GATE_PROFILE, loadWaivers, parseRuleSet, resolveUnanalysedMode }, { assertConfigRespectsLocks, loadConfig, loadEffectiveConfig, withLockSources }, { syncCustomRules }] = await Promise.all([
    import("./ci-report.mjs"),
    import("./config.mjs"),
    import("./custom-rules.mjs"),
  ]);
  if (rawProfile !== undefined) assertGateProfile(rawProfile);
  let cfg = null;
  let waivers = null;
  if (rawConfigPath !== undefined || !allowNonDir || existsSync(absTarget)) {
    const isDirTarget = existsSync(absTarget) && statSync(absTarget).isDirectory();
    const cfgDir = existsSync(absTarget) ? (isDirTarget ? absTarget : dirname(absTarget)) : dirname(absTarget);
    let lookupDir = cfgDir;
    if (isDirTarget && scope !== undefined && scope !== null && scope.trim() && (!allowScopeNew || scope.trim().toLowerCase() !== "new")) {
      const { resolveScopedDir } = await import("./audit-pipeline.mjs");
      lookupDir = resolveScopedDir(cfgDir, scope).scopedDir;
    }
    const resolvedCfgPath =
      rawConfigPath !== undefined ? (isAbsolute(rawConfigPath) ? resolve(rawConfigPath) : resolve(cfgDir, rawConfigPath)) : null;
    if (resolvedCfgPath !== null && lookupDir !== cfgDir) {
      const workspaceCfg = loadEffectiveConfig(lookupDir, { fallbackDir: cfgDir });
      const explicitCfg = loadConfig(cfgDir, { configPath: resolvedCfgPath, containInRepo: true });
      if (workspaceCfg) {
        assertConfigRespectsLocks(explicitCfg, workspaceCfg, String(resolvedCfgPath));
        const mergedLocked = [...new Set([...(explicitCfg.locked || []), ...(workspaceCfg.locked || [])])].sort();
        const eff = mergedLocked.length > (explicitCfg.locked?.length || 0) ? { ...explicitCfg, locked: mergedLocked } : explicitCfg;
        cfg = withLockSources(eff, explicitCfg, workspaceCfg);
      } else {
        cfg = explicitCfg;
      }
    } else {
      cfg = loadEffectiveConfig(lookupDir, {
        configPath: resolvedCfgPath,
        containInRepo: true,
        fallbackDir: cfgDir,
      });
    }
    syncCustomRules(cfg ?? null);
    const waiverCustomRules = collectWaiverCustomRules([lookupDir, cfgDir], cfg?.customRules);
    const waiverOpts = waiverCustomRules.length > 0 ? { customRules: waiverCustomRules } : cfg ? { config: cfg } : undefined;
    try {
      waivers = loadWaivers(lookupDir, waiverOpts) || (lookupDir !== cfgDir ? loadWaivers(cfgDir, waiverOpts) : null);
    } catch (err) {
      if (!allowWaiverError) throw err;
      waivers = undefined;
    }
  } else {
    syncCustomRules(null);
  }
  if (cfg?.locked?.includes("profile") && rawProfile !== undefined && rawProfile !== cfg.profile) {
    throw new Error(`'profile' is locked to '${cfg.profile ?? "unset"}' by ${cfg.path || "config"}`);
  }
  if (rawRuleSet !== undefined) {
    if (!rawRuleSet.trim()) throw new Error("Parameter 'ruleSet' cannot be empty. Expected a version such as 2026.12.");
    const parsedReq = parseRuleSet(rawRuleSet);
    if (cfg?.locked?.includes("ruleSet")) {
      const normReq = parsedReq?.join(".");
      const normCfg = cfg.ruleSet !== undefined && cfg.ruleSet !== null ? parseRuleSet(cfg.ruleSet)?.join(".") : null;
      if (normReq && normReq !== normCfg) {
        throw new Error(`'ruleSet' is locked to '${normCfg ?? "unset"}' by ${cfg.path || "config"}`);
      }
    }
  }
  if (cfg?.locked?.includes("maxFileSize") && reqMaxFileSize !== undefined && reqMaxFileSize !== cfg.maxFileSize) {
    throw new Error(`'maxFileSize' is locked to '${cfg.maxFileSize ?? "unset"}' by ${cfg.path || "config"}`);
  }
  const profile = rawProfile || cfg?.profile || DEFAULT_GATE_PROFILE;
  const ruleSet = rawRuleSet !== undefined ? rawRuleSet : cfg?.ruleSet;
  // true, false, or undefined for the default (ci-report.mjs resolveUnanalysedMode; throws on a locked value).
  const failOnUnanalysed = resolveUnanalysedMode(reqFailOnUnanalysed, cfg, `'failOnUnanalysed' ${reqFailOnUnanalysed}`);
  if (cfg?.locked?.includes("gateVendored") && reqGateVendored !== undefined && reqGateVendored !== Boolean(cfg.gateVendored)) {
    throw new Error(`'gateVendored' is locked to '${Boolean(cfg.gateVendored)}' by ${cfg.path || "config"}`);
  }
  // gateVendored: findings in vendored or generated files gate like authored code (default: reported at Finish).
  return { cfg, waivers, profile, rawProfile, ruleSet, maxFileSize: reqMaxFileSize, failOnUnanalysed, reqFailOnUnanalysed, reqGateVendored };
}

/**
 * spawnSync's result shape from an async child, so the thread stays stoppable while the child runs. In the tool
 * worker the child's pid is reported to the main thread, which kills it when the call is cancelled or times out.
 */
function runChild(file, argv, { timeout, maxBuffer = 16 * 1024 * 1024, env = process.env, stderr = "pipe" } = {}) {
  return new Promise((done) => {
    let out = "";
    let errOut = "";
    let error = null;
    let child;
    try {
      child = spawn(file, argv, { env, stdio: ["ignore", "pipe", stderr] });
    } catch (err) {
      done({ status: null, stdout: out, stderr: errOut, error: err });
      return;
    }
    if (child.pid) parentPort?.postMessage({ childPid: child.pid });
    const stop = (code, message) => {
      error ||= Object.assign(new Error(message), { code });
      child.kill();
    };
    const timer = setTimeout(() => stop("ETIMEDOUT", "timed out"), timeout);
    const take = (chunk, isErr) => {
      if (out.length + errOut.length + chunk.length > maxBuffer) return stop("ENOBUFS", "output exceeded the buffer limit");
      if (isErr) errOut += chunk;
      else out += chunk;
    };
    child.stdout.setEncoding("utf8").on("data", (c) => take(c, false));
    child.stderr?.setEncoding("utf8").on("data", (c) => take(c, true));
    child.once("error", (err) => (error ||= err));
    child.once("close", (status) => {
      clearTimeout(timer);
      if (child.pid) parentPort?.postMessage({ childPid: child.pid, exited: true });
      done({ status, stdout: out, stderr: errOut, error });
    });
  });
}

async function executeTool(name, args = {}) {
  switch (name) {
    case "dsaf_recon": {
      const absTarget = resolve(requireTarget(args));
      const { analyzeDirectory } = await import("./recon.mjs");
      return analyzeDirectory(absTarget);
    }
    case "dsaf_tokens": {
      const absTarget = resolve(requireTarget(args));
      const rawScope = optString(args, "scope");
      const includeDemos = optBool(args, "includeDemos");
      const reportUnusedIgnores = optBool(args, "reportUnusedIgnores");
      const { cfg, waivers, profile, ruleSet, maxFileSize, reqGateVendored } = await resolveMcpGatePolicy(absTarget, args, { allowNonDir: true, scope: rawScope });
      let normScope;
      if (rawScope !== undefined) {
        if (!existsSync(absTarget) || !statSync(absTarget).isDirectory()) {
          throw new Error(`Target must be a directory when 'scope' is specified: ${absTarget}`);
        }
        const { resolveScopedDir } = await import("./audit-pipeline.mjs");
        normScope = resolveScopedDir(absTarget, rawScope).normScope;
      }
      const [{ scanTarget }, { portableTargetPath }] = await Promise.all([
        import("./audit-tokens.mjs"),
        import("./ci-report.mjs"),
      ]);
      const tokRes = scanTarget(absTarget, {
        scope: normScope || undefined,
        includeDemos,
        reportUnusedIgnores,
        applyGatePolicy: true,
        config: cfg,
        waivers,
        profile,
        ruleSet,
        ...(reqGateVendored !== undefined ? { gateVendored: reqGateVendored } : {}),
        ...(maxFileSize !== undefined ? { maxFileBytes: maxFileSize } : {}),
      });
      return { ...tokRes, target: portableTargetPath(tokRes.target) };
    }
    case "dsaf_doctor": {
      const absTarget = resolve(requireTarget(args));
      const scope = optString(args, "scope");
      const dsCss = optStringArray(args, "dsCss");
      const offline =
        optBool(args, "offline") ||
        process.env.DSAF_OFFLINE === "1" ||
        process.env.DSAF_OFFLINE === "true" ||
        process.env.DSAF_NO_UPDATE_CHECK === "1" ||
        process.env.DSAF_NO_UPDATE_CHECK === "true" ||
        process.env.CI === "true" ||
        process.env.CI === "1";
      if (dsCss && dsCss.some((x) => x.split(",").some((p) => p.trim().length === 0))) {
        throw new Error("Parameter 'dsCss' must not contain empty file paths.");
      }
      if (!existsSync(absTarget) || !statSync(absTarget).isDirectory()) {
        throw new Error(`Target directory not found: ${absTarget}`);
      }
      const safeDsCss = dsCss && dsCss.length > 0 ? await assertMcpAuxPathsContained(absTarget, dsCss, "dsCss") : undefined;
      const { cfg, waivers, rawProfile, ruleSet, maxFileSize } = await resolveMcpGatePolicy(absTarget, args, { scope, allowWaiverError: true });
      let scopedDir = absTarget;
      if (scope !== undefined) {
        const { resolveScopedDir } = await import("./audit-pipeline.mjs");
        scopedDir = resolveScopedDir(absTarget, scope).scopedDir;
      }
      if (safeDsCss && safeDsCss.length > 0) {
        const { discoverExternalDsCss } = await import("./dsaf-hook.mjs");
        discoverExternalDsCss(scopedDir, safeDsCss, [absTarget]);
      }
      let updateStatus;
      if (!offline) {
        const { readCachedUpdate } = await import("./update-check.mjs");
        const cached = readCachedUpdate(MCP_SERVER_VERSION);
        if (cached.ok && !cached.stale) {
          updateStatus = cached;
        } else {
          const probe = await runChild(process.execPath, [fileURLToPath(new URL("./update-check.mjs", import.meta.url)), "--json"], { timeout: 2200, stderr: "ignore" });
          if (probe.status === 0 && probe.stdout) {
            try {
              const parsed = JSON.parse(probe.stdout);
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                updateStatus = parsed;
              }
            } catch {}
          }
        }
      }
      const { runDoctor } = await import("./doctor.mjs");
      return runDoctor(absTarget, {
        scope,
        dsCss: safeDsCss,
        offline,
        config: cfg,
        waivers,
        profile: rawProfile,
        ruleSet,
        ...(maxFileSize !== undefined ? { maxFileBytes: maxFileSize } : {}),
        version: MCP_SERVER_VERSION,
        ...(updateStatus ? { updateStatus } : {}),
        home: safeHomedir(),
      });
    }
    case "dsaf_hook_check": {
      const absTarget = resolve(requireTarget(args));
      const rawTier = optString(args, "tier");
      if (rawTier !== undefined && rawTier !== "floor" && rawTier !== "reflex" && rawTier !== "all") {
        throw new Error("Parameter 'tier' must be 'floor', 'reflex', or 'all'.");
      }
      const rawFailOn = optString(args, "failOn");
      const dsCss = optStringArray(args, "dsCss");
      const failOnUnusedIgnores = optBool(args, "failOnUnusedIgnores");
      const reportUnusedIgnores = optBool(args, "reportUnusedIgnores") || failOnUnusedIgnores;
      const safeDsCss = dsCss && dsCss.length > 0 ? await assertMcpAuxPathsContained(absTarget, dsCss, "dsCss") : undefined;
      const [{ cfg, waivers, profile, rawProfile, ruleSet, maxFileSize, failOnUnanalysed, reqGateVendored }, { checkTarget }, { assertFailOn, failOnBlockingCount, portableConfigPath, portableTargetPath, unanalysedGateFails }] = await Promise.all([
        resolveMcpGatePolicy(absTarget, args),
        import("./dsaf-hook.mjs"),
        import("./ci-report.mjs"),
      ]);
      const failOn = rawFailOn !== undefined ? assertFailOn(rawFailOn) : undefined;
      // changedLines: the CLI's --changed-lines; changed-lines.mjs is loaded only when it is given.
      const rawChangedLines = optString(args, "changedLines");
      let changedLinesMod = null;
      let changedLineMap = null;
      const hookBaseDir = existsSync(absTarget) && statSync(absTarget).isFile() ? dirname(absTarget) : absTarget;
      if (rawChangedLines !== undefined) {
        changedLinesMod = await import("./changed-lines.mjs");
        changedLineMap = changedLinesMod.gitChangedLines(hookBaseDir, changedLinesMod.assertSafeGitRef(rawChangedLines, "changedLines"));
      }
      const gateNeedsAll = failOn === "reflex" || failOn === "finish";
      const listTier = failOn === undefined || rawTier !== undefined ? (rawTier || "floor") : gateNeedsAll ? "all" : "floor";
      const analysisTier =
        failOn === undefined && !reportUnusedIgnores
          ? rawTier || "floor"
          : gateNeedsAll || reportUnusedIgnores || listTier !== "floor"
          ? "all"
          : "floor";
      const hookRes = checkTarget(absTarget, {
        tier: analysisTier,
        dsCss: safeDsCss,
        reportUnusedIgnores,
        config: cfg,
        stylesheetCustomRules: true, // custom stylesheet rules run here too, as in `dsaf hook check`
        waivers,
        profile: rawProfile,
        defaultProfile: profile,
        ruleSet,
        ...(maxFileSize !== undefined ? { maxFileBytes: maxFileSize } : {}),
        ...(reqGateVendored !== undefined ? { gateVendored: reqGateVendored } : {}),
        ...(changedLineMap ? { vendoredChangedLines: changedLineMap } : {}),
      });
      const isUnusedOrUnknownIgnore = (f) => Boolean(f && (f.ruleId === "dsaf/unused-ignore" || f.ruleId === "dsaf/waiver-malformed"));
      let gateCounts = hookRes.counts;
      let changedLinesSummary = null;
      if (changedLineMap) {
        const policyChanges = changedLinesMod.policyChangeFindings(changedLineMap, hookBaseDir, { config: cfg, paths: [waivers?.path] });
        hookRes.active.unshift(...policyChanges);
        hookRes.counts.finish += policyChanges.length;
        changedLinesMod.classifyFindingsByChangedLines(hookRes.active, changedLineMap, hookBaseDir);
        changedLinesMod.classifyFindingsByChangedLines(hookRes.unusedIgnores || [], changedLineMap, hookBaseDir);
        const pre = changedLinesMod.preExistingTierCounts(hookRes.active);
        gateCounts = { ...hookRes.counts, floor: hookRes.counts.floor - pre.floor, reflex: hookRes.counts.reflex - pre.reflex, finish: hookRes.counts.finish - pre.finish };
        changedLinesSummary = changedLinesMod.summarizeChangedLines(hookRes.active, changedLineMap);
      }
      const allActive =
        listTier === analysisTier
          ? hookRes.active
          : hookRes.active.filter((f) => f.tier === listTier || f.ruleId === "dsaf/policy-changed" || ((reportUnusedIgnores || gateNeedsAll) && isUnusedOrUnknownIgnore(f)));
      const countsReflectAllTiers = gateNeedsAll || (failOn === "floor" && listTier === "reflex");
      const allWaived = hookRes.waived || [];
      const displayWaived =
        listTier === analysisTier || countsReflectAllTiers
          ? allWaived
          : allWaived.filter((f) => f.tier === listTier);
      const displayWaivers =
        listTier === analysisTier || countsReflectAllTiers
          ? hookRes.waivers
          : { ...hookRes.waivers, waived: displayWaived.length };
      const displayCounts =
        listTier === analysisTier || countsReflectAllTiers
          ? hookRes.counts
          : {
              ...hookRes.counts,
              floor: allActive.filter((x) => x.tier === "floor").length,
              reflex: allActive.filter((x) => x.tier === "reflex").length,
              finish: allActive.filter((x) => x.tier === "finish").length,
              waived: displayWaived.length,
            };
      const cov = hookRes.files;
      const coverageStatus = cov.failedCount > 0 ? "incomplete" : cov.analysed === 0 ? "no_files" : cov.skippedCount > 0 ? "partial" : "complete";
      const blocking =
        failOn !== undefined
          ? failOnBlockingCount(failOn, gateCounts)
          : listTier === "all"
          ? gateCounts.floor + gateCounts.reflex
          : listTier === "reflex"
          ? gateCounts.reflex
          : gateCounts.floor;
      const gatingUnusedCount = (hookRes.unusedIgnores || []).filter((f) => f.scope !== "pre-existing").length;
      const gateFailed = blocking > 0 || unanalysedGateFails(cov, failOnUnanalysed) || (failOnUnusedIgnores && gatingUnusedCount > 0);
      const passed = !gateFailed && cov.failedCount === 0;
      return {
        schema: "dsaf-hook/1",
        target: portableTargetPath(absTarget),
        tier: listTier,
        ...(failOn !== undefined ? { failOn } : {}),
        profile,
        ...(cfg ? { config: { path: portableConfigPath(cfg.path, absTarget), hash: cfg.hash } } : {}),
        coverageStatus,
        ...hookRes,
        counts: displayCounts,
        passed,
        // One list, not the CLI's two identical ones (`active` and `findings`): the copy doubled every result.
        active: undefined,
        findings: allActive,
        waived: displayWaived,
        waivers: displayWaivers,
        ...(changedLinesSummary ? { changedLines: changedLinesSummary } : {}),
      };
    }
    case "dsaf_figma_diff": {
      if (typeof args.tokens !== "string" || args.tokens.trim().length === 0) {
        throw new Error("Parameter 'tokens' is required.");
      }
      const absTokens = resolve(args.tokens);
      let tokLst;
      try {
        tokLst = lstatSync(absTokens);
      } catch {
        throw new Error(`Tokens path not found: ${args.tokens}`);
      }
      if (tokLst.isSymbolicLink() || findNonSymlinkAncestorRoot(dirname(absTokens))) {
        throw new Error(`Refusing symlink in 'tokens' path: ${args.tokens}`);
      }
      const tokBase = tokLst.isFile() ? dirname(absTokens) : absTokens;
      const { findGitRoot } = await import("./ci-report.mjs");
      const tokGit = findGitRoot(tokBase);
      const tokParent = dirname(tokBase);
      const tokContainRoot = tokGit || (tokLst.isDirectory() && dirname(tokParent) !== tokParent ? tokParent : tokBase);
      const figmaPath = optString(args, "figma");
      const runtimePath = optString(args, "runtime");
      const rawCodeConnect = optString(args, "codeConnect") || null;
      const prefix = optString(args, "prefix") || null;
      if (!figmaPath && !runtimePath) {
        throw new Error("Either 'figma' (3-vertex) or 'runtime' (2-vertex) must be supplied.");
      }
      let safeFigmaPath = null;
      if (figmaPath) {
        safeFigmaPath = (await assertMcpAuxPathsContained(tokBase, figmaPath, "figma", { splitCommas: false, rootDirOverride: tokContainRoot }))[0];
        validateJsonObjectFile(safeFigmaPath, "Figma variables", { rootDirs: [tokContainRoot] });
      }
      let safeRuntimePath = null;
      if (runtimePath) {
        safeRuntimePath = (await assertMcpAuxPathsContained(tokBase, runtimePath, "runtime", { splitCommas: false, rootDirOverride: tokContainRoot }))[0];
        validateJsonObjectFile(safeRuntimePath, "Runtime audit", { rootDirs: [tokContainRoot] });
      }
      let codeConnectDir = null;
      if (rawCodeConnect) {
        codeConnectDir = (await assertMcpAuxPathsContained(tokBase, rawCodeConnect, "codeConnect", { splitCommas: false, rootDirOverride: tokContainRoot }))[0];
        let ccLst;
        try {
          ccLst = lstatSync(codeConnectDir);
        } catch {
          throw new Error(`Parameter 'codeConnect' must be an existing directory: ${rawCodeConnect}`);
        }
        if (ccLst.isSymbolicLink() || findNonSymlinkAncestorRoot(dirname(codeConnectDir)) || !statSync(codeConnectDir).isDirectory()) {
          throw new Error(`Parameter 'codeConnect' must be an existing non-symlink directory: ${rawCodeConnect}`);
        }
      }
      const { compareDefinedToShipped, compareVertices } = await import("./audit-figma-diff.mjs");
      if (safeFigmaPath) {
        return compareVertices({
          figmaPath: safeFigmaPath,
          tokensArg: args.tokens,
          codeConnectDir,
          runtimePath: safeRuntimePath || null,
          prefix,
        });
      }
      return compareDefinedToShipped({
        tokensArg: args.tokens,
        runtimePath: safeRuntimePath,
        codeConnectDir,
        prefix,
      });
    }
    case "dsaf_audit": {
      const target = requireTarget(args);
      const absTarget = resolve(target);
      const scope = optString(args, "scope");
      const figmaPath = optString(args, "figmaPath");
      const outDir = optString(args, "outDir");
      const dsCss = optStringArray(args, "dsCss");
      const rawFailOn = optString(args, "failOn");
      const failOnUnusedIgnores = optBool(args, "failOnUnusedIgnores");
      const reportUnusedIgnores = optBool(args, "reportUnusedIgnores") || failOnUnusedIgnores;
      const includeDemos = optBool(args, "includeDemos");
      const rtl = optBool(args, "rtl");
      const rawDesignMdPath = optString(args, "designMdPath");
      const rawFindingBaselinePath = optString(args, "findingBaselinePath");
      const scopeNew = optBool(args, "scopeNew");
      const failOnNew = optBool(args, "failOnNew");
      let jobs;
      if (args.jobs !== undefined && args.jobs !== null) {
        if (typeof args.jobs !== "number" && typeof args.jobs !== "string") {
          throw new Error("Parameter 'jobs' must be a positive integer or 'auto'.");
        }
        const { parseJobs } = await import("./worker-pool.mjs");
        jobs = parseJobs(String(args.jobs));
      }
      const rawChangedLines = optString(args, "changedLines");
      const changedLines = rawChangedLines !== undefined ? (await import("./changed-lines.mjs")).assertSafeGitRef(rawChangedLines, "changedLines") : undefined;
      const { agentConfigDirIn, assertFailOn, assertPathWithinRoot, assertWritableOutputDir, portableTargetPath } = await import("./ci-report.mjs");
      const failOn = rawFailOn !== undefined ? assertFailOn(rawFailOn) : undefined;
      const safeFigmaPath = figmaPath ? (await assertMcpAuxPathsContained(absTarget, figmaPath, "figmaPath", { splitCommas: false }))[0] : undefined;
      const safeDesignMdPath = rawDesignMdPath ? (await assertMcpAuxPathsContained(absTarget, rawDesignMdPath, "designMdPath", { splitCommas: false }))[0] : undefined;
      const safeFindingBaselinePath = rawFindingBaselinePath
        ? (await assertMcpAuxPathsContained(absTarget, rawFindingBaselinePath, "findingBaselinePath", { splitCommas: false }))[0]
        : undefined;
      const safeDsCss = dsCss && dsCss.length > 0 ? await assertMcpAuxPathsContained(absTarget, dsCss, "dsCss") : undefined;
      const { cfg, waivers, profile, rawProfile, ruleSet, maxFileSize, reqFailOnUnanalysed, reqGateVendored } = await resolveMcpGatePolicy(absTarget, args, { allowNonDir: true, scope, allowScopeNew: true });
      let effectiveOutDir = outDir;
      if (outDir !== undefined) {
        if (!existsSync(absTarget) || !statSync(absTarget).isDirectory()) {
          throw new Error(`Target must be an existing directory when 'outDir' is specified: ${absTarget}`);
        }
        const resolvedOutDir = isAbsolute(outDir) ? resolve(outDir) : resolve(absTarget, outDir);
        assertWritableOutputDir(resolvedOutDir, "outDir", { rootDir: absTarget, allowEqualRoot: false });
        assertPathWithinRoot(absTarget, absTarget, "target", { allowEqual: true });
        const canonOutDir = assertPathWithinRoot(absTarget, resolvedOutDir, "outDir", { allowEqual: false });
        // The reports carry text from the audited repository: never into a directory an agent or editor loads
        // instructions or settings from (AGENT_CONFIG_DIRS), checked on the whole path as given and with symlinks resolved,
        // so a target that is itself such a directory, or a link into one, is refused too.
        const agentDir = agentConfigDirIn(resolvedOutDir) ?? agentConfigDirIn(canonOutDir);
        if (agentDir) {
          throw new Error(`Refusing outDir inside '${agentDir}', a directory coding agents or editors load instructions or settings from: ${resolvedOutDir}. Choose a plain reports directory such as 'dsaf-report'.`);
        }
        if (existsSync(resolvedOutDir)) {
          if (!statSync(resolvedOutDir).isDirectory()) {
            throw new Error(`Parameter 'outDir' exists and is not a directory: ${resolvedOutDir}`);
          }
          const RESERVED_STATIC = new Set([
            "recon.json",
            "tokens.json",
            "runtime.json",
            "figma-diff.json",
            "figma-diff.md",
            "audit-diff.md",
            "audit-summary.json",
            "audit-summary.md",
          ]);
          for (const entryName of readdirSync(resolvedOutDir)) {
            const lower = entryName.toLowerCase();
            if (!RESERVED_STATIC.has(lower) && !/^annotated-.*\.png$/.test(lower)) continue;
            const entryPath = join(resolvedOutDir, entryName);
            const lst = lstatSync(entryPath);
            if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink > 1) {
              throw new Error(`Refusing symlinked, hardlinked, or non-file reserved entry in outDir: ${entryPath}`);
            }
            if (lower.endsWith(".json")) {
              if (lst.size > 2_000_000) {
                throw new Error(`Refusing oversized non-DSAF or unverified JSON entry (>2 MB) in outDir: ${entryPath}`);
              }
              let parsed = null;
              try {
                const decoded = decodeTextBytes(readFileSync(entryPath));
                if (decoded !== null) parsed = JSON.parse(decoded.replace(/^\uFEFF/, ""));
              } catch {}
              if (!parsed || typeof parsed !== "object" || typeof parsed.schema !== "string" || !parsed.schema.startsWith("dsaf-")) {
                throw new Error(`Refusing to overwrite pre-existing non-DSAF file in outDir: ${entryPath}`);
              }
            } else if (lower.endsWith(".md")) {
              if (lst.size > 2_000_000) {
                throw new Error(`Refusing oversized non-DSAF markdown entry (>2 MB) in outDir: ${entryPath}`);
              }
              // Every Markdown report DSAF writes opens with a "# DSAF ..." heading on its first line; a file that does not
              // (wherever "DSAF" appears later in it) was written by someone else and is kept.
              const decoded = decodeTextBytes(readFileSync(entryPath));
              const head = decoded !== null ? decoded.slice(0, 512) : "";
              if (!/^\uFEFF?# DSAF\b/.test(head)) {
                throw new Error(`Refusing to overwrite pre-existing non-DSAF file in outDir: ${entryPath}`);
              }
            }
          }
        }
        effectiveOutDir = resolvedOutDir;
      }
      const { runAuditPipeline } = await import("./audit-pipeline.mjs");
      const auditRes = runAuditPipeline({
        target,
        scope,
        figmaPath: safeFigmaPath,
        outDir: effectiveOutDir,
        dsCss: safeDsCss,
        config: cfg,
        waivers,
        profile: rawProfile,
        defaultProfile: profile,
        ruleSet,
        ...(failOn !== undefined ? { failOn } : {}),
        ...(failOnUnusedIgnores ? { failOnUnusedIgnores: true } : {}),
        ...(reportUnusedIgnores ? { reportUnusedIgnores: true } : {}),
        ...(includeDemos ? { includeDemos: true } : {}),
        ...(rtl ? { rtl: true } : {}),
        ...(safeDesignMdPath ? { designMdPath: safeDesignMdPath } : {}),
        ...(safeFindingBaselinePath ? { findingBaselinePath: safeFindingBaselinePath } : {}),
        ...(scopeNew ? { scopeNew: true } : {}),
        ...(failOnNew ? { failOnNew: true } : {}),
        ...(jobs !== undefined ? { jobs } : {}),
        ...(maxFileSize !== undefined ? { maxFileBytes: maxFileSize } : {}),
        ...(reqFailOnUnanalysed !== undefined ? { failOnUnanalysed: reqFailOnUnanalysed } : {}),
        ...(reqGateVendored !== undefined ? { gateVendored: reqGateVendored } : {}),
        ...(changedLines !== undefined ? { changedLines } : {}),
      });
      return {
        ...auditRes,
        target: portableTargetPath(auditRes.target),
        ...(auditRes.tokens ? { tokens: { ...auditRes.tokens, target: portableTargetPath(auditRes.tokens.target) } } : {}),
      };
    }
    case "dsaf_fix_preview": {
      const absTarget = resolve(requireTarget(args));
      const rules = optStringArray(args, "rule");
      const maxFiles = optPosInt(args, "maxFiles");
      const ignoreProtected = optBool(args, "ignoreProtected");
      const allowNear = optBool(args, "allowNear");
      const lang = optString(args, "lang");
      const dsCss = optStringArray(args, "dsCss");
      const safeDsCss = dsCss && dsCss.length > 0 ? await assertMcpAuxPathsContained(absTarget, dsCss, "dsCss") : undefined;
      const [{ cfg, waivers, profile, rawProfile, ruleSet, maxFileSize, reqGateVendored }, { planFloorFixes }] = await Promise.all([
        resolveMcpGatePolicy(absTarget, args),
        import("./fix-floor.mjs"),
      ]);
      const plan = planFloorFixes(absTarget, {
        rules,
        maxFiles,
        ignoreProtected,
        allowNear,
        lang,
        dsCss: safeDsCss,
        config: cfg,
        waivers,
        profile: rawProfile,
        defaultProfile: profile,
        ruleSet,
        ...(reqGateVendored !== undefined ? { gateVendored: reqGateVendored } : {}),
        ...(maxFileSize !== undefined ? { maxFileBytes: maxFileSize } : {}),
      });
      return {
        ...plan,
        files: plan.files.map(({ file, rel, patchCount, patches, skipped, changed }) => ({
          file,
          rel,
          patchCount,
          patches,
          skipped,
          changed,
        })),
      };
    }
    case "dsaf_personas": {
      const absTarget = resolve(requireTarget(args));
      const rawDepth = optString(args, "depth");
      if (rawDepth !== undefined && rawDepth !== "auto" && rawDepth !== "quick" && rawDepth !== "deep") {
        throw new Error("Parameter 'depth' must be 'auto', 'quick', or 'deep'.");
      }
      const customPath = optString(args, "customPath");
      const safeCustomPath = customPath ? (await assertMcpAuxPathsContained(absTarget, customPath, "customPath", { splitCommas: false }))[0] : undefined;
      const max = optPosInt(args, "max") ?? null;
      const { generatePersonas } = await import("./generate-personas.mjs");
      return generatePersonas(absTarget, {
        depth: rawDepth || "auto",
        customPath: safeCustomPath,
        max,
      });
    }
    case "dsaf_design_md": {
      const absTarget = resolve(requireTarget(args));
      const rootDir = optString(args, "rootDir");
      const [{ auditDesignMd }, { findGitRoot }] = await Promise.all([import("./audit-design-md.mjs"), import("./ci-report.mjs")]);
      const effRoot = resolveMcpDesignMdRoot(absTarget, rootDir, findGitRoot);
      return auditDesignMd(absTarget, { rootDir: effRoot, specOnly: optBool(args, "specOnly") });
    }
    case "dsaf_adoption": {
      const absTarget = resolve(requireTarget(args));
      const scope = optString(args, "scope");
      const rawMode = optString(args, "mode");
      if (rawMode !== undefined && !["S", "C", "P"].includes(rawMode)) {
        throw new Error("Parameter 'mode' must be 'S', 'C', or 'P'.");
      }
      const [{ cfg, waivers, profile, ruleSet, maxFileSize }, { scanAdoption }] = await Promise.all([
        resolveMcpGatePolicy(absTarget, args, { allowNonDir: true, scope }),
        import("./audit-adoption.mjs"),
      ]);
      return scanAdoption(absTarget, {
        scope,
        mode: rawMode,
        applyGatePolicy: true,
        config: cfg,
        waivers,
        profile,
        ruleSet,
        ...(maxFileSize !== undefined ? { maxFileBytes: maxFileSize } : {}),
      });
    }
    case "dsaf_ds_manifest": {
      const absTarget = resolve(requireTarget(args));
      const { buildDsManifest } = await import("./ds-manifest.mjs");
      return buildDsManifest(absTarget);
    }
    case "dsaf_rules_for": {
      const absTarget = resolve(requireTarget(args));
      const paths = optStringArray(args, "paths") || [];
      const diffBase = optString(args, "diffBase") || null;
      const { getRulesForPaths } = await import("./ds-manifest.mjs");
      return getRulesForPaths(absTarget, { paths, diffBase });
    }
    case "dsaf_classify_diff": {
      const rawDiffText = args.diffText;
      if (rawDiffText !== undefined && rawDiffText !== null && typeof rawDiffText !== "string") {
        throw new Error("Parameter 'diffText' must be a string.");
      }
      const hasDiffText = typeof rawDiffText === "string";
      const diffBase = optString(args, "diffBase") || "HEAD";
      const target = hasDiffText ? optString(args, "target") : requireTarget(args);
      const { classifyVisualDiff, runGitDiff } = await import("./classify-visual-diff.mjs");
      const diffStr = hasDiffText ? rawDiffText : runGitDiff(resolve(target), diffBase);
      return classifyVisualDiff(diffStr);
    }
    case "dsaf_design_md_export": {
      const absTarget = resolve(requireTarget(args));
      const rawExpFmt = optString(args, "exportFormat") || "dtcg";
      if (!["dtcg", "css", "tailwind-v4"].includes(rawExpFmt)) {
        throw new Error("Parameter 'exportFormat' must be 'dtcg', 'css', or 'tailwind-v4'.");
      }
      const rootDir = optString(args, "rootDir");
      const [{ exportDesignMdDetailed }, { findGitRoot }] = await Promise.all([import("./audit-design-md.mjs"), import("./ci-report.mjs")]);
      const effRoot = resolveMcpDesignMdRoot(absTarget, rootDir, findGitRoot);
      const { content, skipped } = exportDesignMdDetailed(absTarget, rawExpFmt, { rootDir: effRoot });
      return {
        schema: "dsaf-design-md-export/1",
        version: MCP_SERVER_VERSION,
        exportFormat: rawExpFmt,
        content,
        ...(skipped.length ? { skipped } : {}),
      };
    }
    case "dsaf_design_md_diff": {
      if (typeof args.base !== "string" || args.base.trim().length === 0) {
        throw new Error("Parameter 'base' is required.");
      }
      if (typeof args.head !== "string" || args.head.trim().length === 0) {
        throw new Error("Parameter 'head' is required.");
      }
      const absBase = resolve(args.base);
      const absHead = resolve(args.head);
      const rootDir = optString(args, "rootDir");
      const [{ diffDesignMd, resolveDesignMdTarget }, { findGitRoot }] = await Promise.all([import("./audit-design-md.mjs"), import("./ci-report.mjs")]);
      const defaultRootOf = (p) => safeDesignMdCeiling(p, findGitRoot);
      const rootA = defaultRootOf(absBase);
      const rootB = defaultRootOf(absHead);
      resolveDesignMdTarget(absBase, { rootDir: rootA });
      resolveDesignMdTarget(absHead, { rootDir: rootB });
      if (rootDir) {
        const reqRoot = resolve(rootDir);
        if (dirname(reqRoot) === reqRoot) {
          throw new Error(`Parameter 'rootDir' cannot be filesystem root: ${rootDir}`);
        }
        assertPathWithinRoot(rootA, reqRoot, "rootDir", { allowEqual: true });
        if (canonPathSimple(rootA) !== canonPathSimple(rootB)) {
          assertPathWithinRoot(rootB, reqRoot, "rootDir", { allowEqual: true });
        }
        return diffDesignMd(absBase, absHead, { rootDir: reqRoot });
      }
      if (canonPathSimple(rootA) === canonPathSimple(rootB)) {
        return diffDesignMd(absBase, absHead, { rootDir: rootA });
      }
      const diffRes = diffDesignMd(absBase, absHead, { baseContainmentRoot: rootA, headContainmentRoot: rootB });
      const relDisplay = (root, fileAbs) => {
        const r = relative(resolve(root), resolve(fileAbs)).replace(/\\/g, "/");
        return r && !r.startsWith("..") && !isAbsolute(r) ? r : basename(fileAbs);
      };
      return {
        ...diffRes,
        baseFile: relDisplay(rootA, diffRes.baseFile),
        headFile: relDisplay(rootB, diffRes.headFile),
      };
    }
    case "dsaf_inspect": {
      const selector = optString(args, "selector");
      const patch = optString(args, "patch");
      const url = optString(args, "url");
      let patchSample = null;
      if (args.patchSample !== undefined && args.patchSample !== null) {
        if (typeof args.patchSample !== "object" || Array.isArray(args.patchSample)) {
          throw new Error("Parameter 'patchSample' must be an object.");
        }
        patchSample = args.patchSample;
      }
      if (args.sample !== undefined && args.sample !== null) {
        if (typeof args.sample !== "object" || Array.isArray(args.sample)) {
          throw new Error("Parameter 'sample' must be an object.");
        }
        const { buildInspectReport } = await import("./audit-runtime.mjs");
        return buildInspectReport(args.sample, {
          selector: selector || args.sample.selector || "auto",
          url: url || args.sample.url || "",
          patch,
          patchSample,
        });
      }
      const rtArgs = ["--inspect", "--json"];
      if (selector) rtArgs.push("--selector", selector);
      if (patch) rtArgs.push("--patch", patch);
      // No `interactive` argument: a model-chosen call must not put a click-capturing overlay on the user's live tab
      // (CLI only: dsaf inspect --interactive). A client that still sends it is ignored like any unknown argument.
      const cdp = optString(args, "cdp");
      if (cdp) {
        validateInspectCdp(cdp);
        const cdpTarget = optString(args, "target");
        if (!cdpTarget || !cdpTarget.trim()) {
          throw new Error("Parameter 'target' is required when 'cdp' is set.");
        }
        rtArgs.push("--cdp", cdp, "--target", cdpTarget, "--same-origin-only");
      } else {
        const t = requireTarget(args);
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(t) && !/^[a-zA-Z]:[\\/]/.test(t)) {
          let u;
          try {
            u = new URL(t);
          } catch {
            throw new Error(`dsaf_inspect invalid target URL: ${t}`);
          }
          if (u.protocol !== "http:" && u.protocol !== "https:") {
            throw new Error(`dsaf_inspect rejects disallowed URL scheme '${u.protocol}'. Only http(s) URLs or local HTML files are allowed.`);
          }
          if (isDisallowedInspectHost(u.hostname)) {
            throw new Error(`dsaf_inspect rejects disallowed metadata or link-local host '${u.hostname}'.`);
          }
          rtArgs.push(t, "--same-origin-only");
        } else {
          const absHtml = resolve(t);
          let lst;
          try {
            lst = lstatSync(absHtml);
          } catch {
            throw new Error(`dsaf_inspect target HTML file not found: ${absHtml}`);
          }
          if (lst.isSymbolicLink() || !lst.isFile() || !/\.html?$/i.test(absHtml)) {
            throw new Error(`dsaf_inspect requires a regular .html/.htm file: ${absHtml}`);
          }
          if (findNonSymlinkAncestorRoot(dirname(absHtml))) {
            throw new Error(`dsaf_inspect refuses symlinked directory in HTML path: ${absHtml}`);
          }
          const { findGitRoot } = await import("./ci-report.mjs");
          const gitRoot = findGitRoot(dirname(absHtml));
          if (gitRoot) {
            assertPathWithinRoot(gitRoot, absHtml, absHtml, { allowEqual: false });
          }
          rtArgs.push(absHtml, "--same-origin-only");
        }
      }
      const rtPath = join(dirname(fileURLToPath(import.meta.url)), "audit-runtime.mjs");
      // An MCP call asks to inspect a document, not to run code shipped next to it: the child never loads
      // playwright / axe-core / lighthouse from the target's node_modules.
      const res = await runChild(process.execPath, [rtPath, ...rtArgs], {
        timeout: 60_000,
        env: { ...process.env, DSAF_NO_TARGET_PEERS: "1", DSAF_BLOCK_PRIVATE_HOSTS: "1" },
      });
      if (res.error?.code === "ETIMEDOUT") {
        throw new Error("dsaf_inspect timed out after 60000ms.");
      }
      if (res.error) {
        throw new Error(`dsaf_inspect failed: ${res.error.message || res.error.code || "spawn error"}`);
      }
      let parsed = null;
      if (res.stdout && res.stdout.trim().startsWith("{")) {
        try {
          parsed = JSON.parse(res.stdout);
        } catch {}
      }
      if (parsed?.schema === "dsaf-error/1") {
        throw new Error(`dsaf_inspect failed: ${sanitizeInspectErr(parsed.error?.message || "unknown error")}`);
      }
      if (res.status !== 0 && !(res.status === 1 && parsed)) {
        const msg = res.stderr || res.stdout || `exit ${res.status ?? "unknown"}`;
        throw new Error(`dsaf_inspect failed: ${sanitizeInspectErr(msg)}`);
      }
      if (parsed) return parsed;
      throw new Error(`dsaf_inspect failed: ${sanitizeInspectErr(res.stderr || res.stdout) || "unknown runtime error"}`);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function isValidJsonRpcId(id) {
  return typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

const MCP_DEFAULT_MAX_FINDINGS = 50;
const MCP_MAX_STRING_CHARS = 500;
const MCP_TIER_RANK = { floor: 0, reflex: 1, finish: 2 };

/**
 * A tool result sized for a model's context: every list is cut to `maxFindings` (findings Floor first; 0 = no limit)
 * and every string to MCP_MAX_STRING_CHARS, so text taken from an audited file cannot flood the reply. Counts and
 * verdicts are untouched; what was cut is named in `truncated`, in the shape `dsaf-audit/1` already uses.
 */
export function shapeMcpResult(result, maxFindings = MCP_DEFAULT_MAX_FINDINGS, { capStrings = true } = {}) {
  const lists = {};
  const json = JSON.stringify(result, (key, v) => {
    if (capStrings && typeof v === "string" && v.length > MCP_MAX_STRING_CHARS) {
      return `${v.slice(0, MCP_MAX_STRING_CHARS)}… [${v.length - MCP_MAX_STRING_CHARS} more characters]`;
    }
    if (maxFindings > 0 && Array.isArray(v) && v.length > maxFindings) {
      const prev = lists[key] || { total: 0, included: 0 };
      lists[key] = { total: prev.total + v.length, included: prev.included + maxFindings };
      return [...v].sort((a, b) => (MCP_TIER_RANK[a?.tier] ?? 3) - (MCP_TIER_RANK[b?.tier] ?? 3)).slice(0, maxFindings);
    }
    return v;
  });
  const shaped = json === undefined ? null : JSON.parse(json);
  const cut = Object.values(lists);
  if (cut.length > 0 && shaped && typeof shaped === "object" && !Array.isArray(shaped)) {
    shaped.truncated = { total: cut.reduce((n, l) => n + l.total, 0), included: cut.reduce((n, l) => n + l.included, 0), lists };
  }
  return shaped;
}

/** One tool call from validated arguments to the reply text. Runs in the tool worker (stdio server) or in-thread. */
async function runToolCall(toolName, toolArgs, rootInfo) {
  try {
    const format = optString(toolArgs, "format");
    if (format !== undefined && format !== "json" && format !== "dense") {
      throw new Error("Parameter 'format' must be 'json' or 'dense'.");
    }
    // Only the tools that list findings or files per finding take the limit; a contract (rules, manifest) is never cut.
    const hasLimit = Object.hasOwn(TOOL_DEFINITIONS.find((t) => t.name === toolName).inputSchema.properties, "maxFindings");
    const maxFindings = hasLimit ? optNonNegInt(toolArgs, "maxFindings") ?? MCP_DEFAULT_MAX_FINDINGS : 0;
    assertMcpArgsInRoots(toolName, toolArgs, rootInfo);
    // A DESIGN.md export is a document the caller asked for whole; every other string is a label, message or value.
    const result = shapeMcpResult(await executeTool(toolName, toolArgs), maxFindings, { capStrings: toolName !== "dsaf_design_md_export" });
    if (format !== "dense") return { text: JSON.stringify(result), isError: false };
    const { formatDenseOutput } = await import("./ci-report.mjs");
    let repoRootHint;
    if (typeof toolArgs.target === "string" && toolArgs.target.trim()) {
      const absHint = resolve(toolArgs.target);
      const baseHint = existsSync(absHint) && statSync(absHint).isFile() ? dirname(absHint) : absHint;
      if ((toolName === "dsaf_tokens" || toolName === "dsaf_adoption") && typeof toolArgs.scope === "string" && toolArgs.scope.trim() && existsSync(baseHint) && statSync(baseHint).isDirectory()) {
        const { resolveScopedDir } = await import("./audit-pipeline.mjs");
        repoRootHint = resolveScopedDir(baseHint, toolArgs.scope).scopedDir;
      } else {
        repoRootHint = baseHint;
      }
    }
    const cutLines = Object.entries(result?.truncated?.lists || {}).map(([k, l]) => `TRUNCATED|${k}|included=${l.included}|total=${l.total}\n`);
    return { text: formatDenseOutput(result, { repoRoot: repoRootHint }) + cutLines.join(""), isError: false };
  } catch (err) {
    return { text: err instanceof Error ? err.message : String(err), isError: true };
  }
}

const MCP_CALL_TIMEOUT_MS_DEFAULT = 120_000;
const MCP_MAX_QUEUED_CALLS = 64;

/**
 * Runs tool calls one at a time in a worker thread, so the stdio loop stays free to answer `ping` and to act on
 * `notifications/cancelled` while a call runs. A cancelled or overdue call is stopped by ending the worker (and any
 * child process it started); the next call starts a fresh one. `run()` resolves to `null` for a cancelled call.
 */
export function createToolWorkerRunner({ timeoutMs = MCP_CALL_TIMEOUT_MS_DEFAULT } = {}) {
  const queue = [];
  const childPids = new Set();
  let worker = null;
  let current = null;
  let execArgv = null;
  let seq = 0;
  const stopWorker = () => {
    for (const pid of childPids) {
      try {
        process.kill(pid);
      } catch {}
    }
    childPids.clear();
    const w = worker;
    worker = null;
    if (w) {
      w.removeAllListeners();
      w.terminate().catch(() => {});
    }
  };
  const settle = (job, out) => {
    if (current !== job) return;
    clearTimeout(job.timer);
    current = null;
    job.resolve(out);
    pump();
  };
  const startWorker = () => {
    // stdout: true keeps anything tool code prints out of the JSON-RPC stream; it goes to stderr instead.
    const w = new Worker(fileURLToPath(import.meta.url), { workerData: { dsafMcpToolWorker: true }, stdout: true, execArgv });
    w.stdout.on("data", (chunk) => process.stderr.write(chunk));
    w.on("message", (m) => {
      if (m.childPid) {
        if (m.exited) childPids.delete(m.childPid);
        else childPids.add(m.childPid);
      } else if (current && m.seq === current.seq) {
        settle(current, { text: m.text, isError: m.isError });
      }
    });
    const died = (why) => {
      const job = current;
      stopWorker();
      if (job) settle(job, { text: `${job.name} stopped before it finished: ${why}`, isError: true });
    };
    w.on("error", (err) => died(err?.message || "worker error"));
    w.on("exit", (code) => died(`worker exited with code ${code}`));
    return w;
  };
  async function pump() {
    if (current || queue.length === 0) return;
    const job = (current = queue.shift());
    job.timer = setTimeout(() => {
      stopWorker();
      settle(job, {
        text: `${job.name} was stopped after ${timeoutMs} ms. Narrow the call (a sub-directory as 'target', 'scope' or 'paths'), run the CLI for a full audit, or raise DSAF_MCP_CALL_TIMEOUT_MS.`,
        isError: true,
      });
    }, timeoutMs);
    try {
      execArgv ??= (await import("./worker-pool.mjs")).workerExecArgv();
      if (current !== job) return; // cancelled while loading; settle() already started the next call
      worker ||= startWorker();
      worker.postMessage({ seq: job.seq, name: job.name, args: job.args, rootInfo: job.rootInfo });
    } catch (err) {
      stopWorker();
      settle(job, { text: `${job.name} could not start: ${err instanceof Error ? err.message : String(err)}`, isError: true });
    }
  }
  return {
    /** Calls waiting or running. */
    load: () => queue.length + (current ? 1 : 0),
    close: stopWorker,
    run(name, args, rootInfo) {
      if (queue.length >= MCP_MAX_QUEUED_CALLS) {
        return { promise: Promise.resolve({ text: `DSAF is busy: ${queue.length} tool calls are already waiting. Retry when one has finished.`, isError: true }), cancel() {} };
      }
      let job;
      const promise = new Promise((resolveJob) => {
        job = { seq: ++seq, name, args, rootInfo, resolve: resolveJob, timer: null };
        queue.push(job);
        pump();
      });
      const cancel = () => {
        const at = queue.indexOf(job);
        if (at !== -1) {
          queue.splice(at, 1);
          job.resolve(null);
        } else if (current === job) {
          stopWorker();
          settle(job, null);
        }
      };
      return { promise, cancel };
    },
  };
}

if (!isMainThread && workerData?.dsafMcpToolWorker) {
  parentPort.on("message", async ({ seq, name, args, rootInfo }) => {
    parentPort.postMessage({ seq, ...(await runToolCall(name, args, rootInfo)) });
  });
}

const MCP_ROOTS_WAIT_MS = 2000;

/**
 * `roots`: `undefined` confines path arguments to the workspace roots (see resolveMcpRoots); `null` turns the check
 * off for a caller that confines paths itself. `runTool` runs a call (default: in this thread); `send` writes a
 * request to the client and is what lets the dispatcher ask it for its roots.
 */
export function createMcpDispatcher({ roots, runTool, send } = {}) {
  const runCall = runTool || ((name, args, rootInfo) => ({ promise: runToolCall(name, args, rootInfo), cancel() {} }));
  const calls = new Map();
  let clientHasRoots = false;
  let clientRoots = null;
  let rootsSeq = 0;
  let rootsAnswered = null; // resolver of the wait below
  let rootsReady = null; // tool calls wait for this while a roots/list request is open
  const requestClientRoots = () => {
    if (!clientHasRoots || !send) return;
    rootsAnswered?.();
    let timer;
    const ready = new Promise((r) => {
      rootsAnswered = r;
      // A client that never answers must not hold tool calls back: after the wait they use the start directory.
      timer = setTimeout(r, MCP_ROOTS_WAIT_MS);
    }).then(() => {
      clearTimeout(timer);
      if (rootsReady === ready) rootsReady = null;
    });
    rootsReady = ready;
    send({ jsonrpc: "2.0", id: `dsaf-roots-${++rootsSeq}`, method: "roots/list" });
  };

  async function dispatchSingle(msg) {
    // A response from the client (to `roots/list`, the only request this server sends) is consumed, never answered.
    if (msg && typeof msg === "object" && !Array.isArray(msg) && msg.jsonrpc === "2.0" && msg.method === undefined && isValidJsonRpcId(msg.id) && (Object.hasOwn(msg, "result") || Object.hasOwn(msg, "error"))) {
      if (rootsSeq > 0 && msg.id === `dsaf-roots-${rootsSeq}`) {
        if (msg.result && typeof msg.result === "object") clientRoots = clientRootDirs(msg.result);
        rootsAnswered?.();
      }
      return null;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string" || !msg.method) {
      return {
        jsonrpc: "2.0",
        id: !Array.isArray(msg) && isValidJsonRpcId(msg?.id) ? msg.id : null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    if (hasId && !isValidJsonRpcId(msg.id)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request id: expected string or finite number" },
      };
    }
    const hasInvalidObjectParams =
      Object.prototype.hasOwnProperty.call(msg, "params") &&
      msg.params !== undefined &&
      (!msg.params || typeof msg.params !== "object" || Array.isArray(msg.params));

    if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled" || msg.method === "notifications/roots/list_changed") {
      if (hasId) {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32600, message: "Notifications must not include an id" },
        };
      }
      if (msg.method === "notifications/cancelled") calls.get(msg.params?.requestId)?.();
      else requestClientRoots();
      return null;
    }

    if (msg.method === "initialize") {
      if (!hasId) return null;
      if (hasInvalidObjectParams) {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: "Invalid params: expected object" },
        };
      }
      clientHasRoots = Boolean(msg.params?.capabilities?.roots);
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "dsaf", version: MCP_SERVER_VERSION },
        },
      };
    }

    if (msg.method === "ping") {
      if (!hasId) return null;
      if (hasInvalidObjectParams) {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: "Invalid params: expected object" },
        };
      }
      return { jsonrpc: "2.0", id: msg.id, result: {} };
    }

    if (msg.method === "tools/list") {
      if (!hasId) return null;
      if (hasInvalidObjectParams) {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: "Invalid params: expected object" },
        };
      }
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: TOOL_DEFINITIONS },
      };
    }

    if (msg.method === "tools/call") {
      if (!hasId) return null;
      if (!msg.params || typeof msg.params !== "object" || Array.isArray(msg.params)) {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: "Invalid params: expected object" },
        };
      }
      const toolName = msg.params.name;
      if (typeof toolName !== "string" || toolName.trim().length === 0 || !TOOL_DEFINITIONS.some((t) => t.name === toolName)) {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: `Unknown or invalid tool name: ${String(toolName)}` },
        };
      }
      const rawArgs = msg.params.arguments;
      if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: "Invalid params.arguments: expected object" },
        };
      }
      const toolArgs = rawArgs || {};
      let call = null;
      let cancelled = false;
      calls.set(msg.id, () => {
        cancelled = true;
        call?.cancel();
      });
      let out = null;
      try {
        while (rootsReady) await rootsReady;
        if (!cancelled) {
          call = runCall(toolName, toolArgs, roots === null ? null : roots || resolveMcpRoots({ clientRoots }));
          out = await call.promise;
        }
      } finally {
        calls.delete(msg.id);
      }
      if (out === null) return null; // cancelled: the client asked for no reply
      // An argument the tool does not know changes nothing, so say so: a misspelt 'scope' must not pass for a scoped result.
      const known = TOOL_DEFINITIONS.find((t) => t.name === toolName).inputSchema.properties;
      const unknown = Object.keys(toolArgs).filter((k) => !Object.hasOwn(known, k));
      const note = unknown.length > 0 ? `Note: ${toolName} ignored unknown argument(s): ${unknown.join(", ")}. It takes: ${Object.keys(known).join(", ")}.` : null;
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: out.text }, ...(note ? [{ type: "text", text: note }] : [])],
          isError: out.isError,
        },
      };
    }

    if (!hasId) return null;
    return {
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    };
  }

  return async function dispatchMessage(msg) {
    if (Array.isArray(msg)) {
      if (msg.length === 0) {
        return {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid JSON-RPC 2.0 request: empty batch" },
        };
      }
      if (msg.length > 32) {
        return {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid JSON-RPC 2.0 request: batch exceeds 32 items" },
        };
      }
      const batchOut = [];
      for (const item of msg) {
        try {
          const resp = await dispatchSingle(item);
          if (resp !== null) batchOut.push(resp);
        } catch (err) {
          const itemHasId =
            item && typeof item === "object" && !Array.isArray(item) && Object.prototype.hasOwnProperty.call(item, "id") && item.id !== undefined;
          if (itemHasId) {
            batchOut.push({
              jsonrpc: "2.0",
              id: isValidJsonRpcId(item.id) ? item.id : null,
              error: { code: -32603, message: err instanceof Error ? err.message : "Internal error" },
            });
          }
        }
      }
      return batchOut.length > 0 ? batchOut : null;
    }
    return dispatchSingle(msg);
  };
}

const MAX_FRAME_BYTES = 10 * 1024 * 1024;
const MAX_HEADER_BYTES = 16 * 1024;

function isPotentialIncompleteHeaderBlock(headerSlice) {
  if (!headerSlice) return false;
  const lines = headerSlice.split("\n");
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (!/^[A-Za-z][A-Za-z0-9-]{0,127}[ \t]*:[^\r\n]*$/.test(line)) return false;
  }
  const tail = lines[lines.length - 1].replace(/\r$/, "");
  return (
    tail === "" ||
    /^[A-Za-z][A-Za-z0-9-]{0,127}[ \t]*:[^\r\n]*$/.test(tail) ||
    /^[A-Za-z][A-Za-z0-9-]{0,127}[ \t]*$/.test(tail)
  );
}

function isLooseIncompleteHeaderBlock(headerSlice) {
  if (!headerSlice) return false;
  const lines = headerSlice.split("\n");
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (!/^[A-Za-z][^\r\n:]*:[^\r\n]*$/.test(line)) return false;
  }
  const tail = lines[lines.length - 1].replace(/\r$/, "");
  return (
    tail === "" ||
    /^[A-Za-z][^\r\n:]*:[^\r\n]*$/.test(tail) ||
    /^[A-Za-z][A-Za-z0-9_ .-]{0,511}$/.test(tail)
  );
}

function isValidCompleteHeaderBlock(headerSlice) {
  if (!headerSlice) return false;
  const lines = headerSlice.split("\n");
  if (lines.length === 0) return false;
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, "");
    if (!/^[A-Za-z][A-Za-z0-9-]{0,127}[ \t]*:[^\r\n]*$/.test(line)) return false;
  }
  return true;
}

export function createFrameReader(onMessage, onError) {
  let buf = Buffer.alloc(0);
  let tailChunks = [];
  let tailLen = 0;
  let pendingBodyNeed = 0;
  let pendingNdjsonLine = false;
  let detectedMode = null;
  let awaitingHeaderResync = false;
  let resyncAtBoundary = true;
  let resyncOversizeEmitted = false;
  let discardingOversizedHeader = false;
  let tentativeNdjsonHeaderDiscard = false;
  let discardingOversizedLine = false;
  let discardingOversizedLineMayBeHeader = false;
  let discardingOversizedLineSawColon = false;
  let discardingOversizedArray = false;
  let arrayStack = [];
  let arrayInStr = false;
  let arrayEsc = false;
  let arrayInvalid = false;
  let discardLineHasColon = false;
  let discardLinePrefixNonEmpty = false;
  let discardLineTrimEmpty = true;
  let discardLineMayBeCoreHeader = false;

  const isBoundaryByte = (b) => b === 0x0d || b === 0x0a || b === 0x7d || b === 0x5d;
  const peekJsonStart = (b) => {
    let idx = 0;
    while (idx < b.length && (b[idx] === 0x20 || b[idx] === 0x09)) idx++;
    if (idx + 2 < b.length && b[idx] === 0xef && b[idx + 1] === 0xbb && b[idx + 2] === 0xbf) {
      idx += 3;
      while (idx < b.length && (b[idx] === 0x20 || b[idx] === 0x09)) idx++;
    }
    return { idx, byte: idx < b.length ? b[idx] : null };
  };
  const resetArrayDiscard = () => {
    discardingOversizedArray = false;
    arrayStack = [];
    arrayInStr = false;
    arrayEsc = false;
    arrayInvalid = false;
  };
  const completeArrayValueOnTop = () => {
    if (arrayStack.length === 0) return;
    const parent = arrayStack[arrayStack.length - 1];
    if (parent.kind === "[") {
      parent.expectSep = true;
    } else if (parent.kind === "{") {
      parent.phase = parent.phase === "key-or-close" ? "colon" : "comma-or-close";
    }
  };
  const canStartArrayLineByte = (b) => {
    if (arrayInvalid || arrayInStr || arrayStack.length === 0) return false;
    const top = arrayStack[arrayStack.length - 1];
    if (top.inPrim) {
      if (top.kind === "[") return true;
      return true;
    }
    if (top.kind === "[") {
      if (top.expectSep) return b === 0x2c || b === 0x5d;
      if (b === 0x2c && arrayStack.length === 1 && !top.sawLeadingComma) return true;
      return (
        b === 0x5d ||
        b === 0x5b ||
        b === 0x7b ||
        b === 0x22 ||
        b === 0x2d ||
        (b >= 0x30 && b <= 0x39) ||
        b === 0x74 ||
        b === 0x66 ||
        b === 0x6e
      );
    }
    if (top.phase === "key-or-close") return b === 0x22 || b === 0x7d;
    if (top.phase === "colon") return b === 0x3a;
    if (top.phase === "value") {
      return (
        b === 0x5b ||
        b === 0x7b ||
        b === 0x22 ||
        b === 0x2d ||
        (b >= 0x30 && b <= 0x39) ||
        b === 0x74 ||
        b === 0x66 ||
        b === 0x6e
      );
    }
    return b === 0x2c || b === 0x7d;
  };
  const scanArrayBytes = (slice, startIdx = 0) => {
    const canAcceptValue = (top) =>
      (top.kind === "[" && !top.expectSep) || (top.kind === "{" && top.phase === "value");
    for (let i = startIdx; i < slice.length; i++) {
      if (arrayInvalid) return { done: true, closed: false, endOffset: i };
      const b = slice[i];
      if (arrayInStr) {
        if (arrayEsc) {
          arrayEsc = false;
        } else if (b === 0x5c) {
          arrayEsc = true;
        } else if (b === 0x0a || b === 0x0d) {
          arrayInvalid = true;
          return { done: true, closed: false, endOffset: i };
        } else if (b === 0x22) {
          arrayInStr = false;
          completeArrayValueOnTop();
        }
        continue;
      }
      if (arrayStack.length === 0) {
        if (b === 0x5b) {
          arrayStack.push({ kind: "[", expectSep: false, inPrim: false, sawLeadingComma: false });
          continue;
        }
        arrayInvalid = true;
        return { done: true, closed: false, endOffset: i };
      }
      const top = arrayStack[arrayStack.length - 1];
      if (top.inPrim) {
        if (
          (b >= 0x30 && b <= 0x39) ||
          (b >= 0x61 && b <= 0x7a) ||
          b === 0x45 ||
          b === 0x2e ||
          b === 0x2b ||
          b === 0x2d
        ) {
          continue;
        }
        top.inPrim = false;
        if (top.kind === "[") top.expectSep = true;
        else top.phase = "comma-or-close";
      }
      if (b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a) continue;
      if (b === 0x22) {
        if (top.kind === "{" && top.phase === "key-or-close") {
          arrayInStr = true;
        } else if (canAcceptValue(top)) {
          arrayInStr = true;
        } else {
          arrayInvalid = true;
          return { done: true, closed: false, endOffset: i };
        }
        continue;
      }
      if (b === 0x5b || b === 0x7b) {
        if (!canAcceptValue(top) || arrayStack.length >= 4096) {
          arrayInvalid = true;
          return { done: true, closed: false, endOffset: i };
        }
        arrayStack.push(
          b === 0x5b
            ? { kind: "[", expectSep: false, inPrim: false, sawLeadingComma: false }
            : { kind: "{", phase: "key-or-close", inPrim: false }
        );
        continue;
      }
      if (b === 0x5d) {
        if (top.kind !== "[") {
          arrayInvalid = true;
          return { done: true, closed: false, endOffset: i };
        }
        arrayStack.pop();
        if (arrayStack.length === 0) {
          return { done: true, closed: true, endOffset: i + 1 };
        }
        completeArrayValueOnTop();
        continue;
      }
      if (b === 0x7d) {
        if (top.kind !== "{" || (top.phase !== "key-or-close" && top.phase !== "comma-or-close")) {
          arrayInvalid = true;
          return { done: true, closed: false, endOffset: i };
        }
        arrayStack.pop();
        if (arrayStack.length === 0) {
          arrayInvalid = true;
          return { done: true, closed: false, endOffset: i };
        }
        completeArrayValueOnTop();
        continue;
      }
      if (b === 0x2c) {
        if (top.kind === "[") {
          if (top.expectSep) {
            top.expectSep = false;
          } else if (arrayStack.length === 1 && !top.sawLeadingComma) {
            top.sawLeadingComma = true;
          } else {
            arrayInvalid = true;
            return { done: true, closed: false, endOffset: i };
          }
        } else if (top.phase === "comma-or-close") {
          top.phase = "key-or-close";
        } else {
          arrayInvalid = true;
          return { done: true, closed: false, endOffset: i };
        }
        continue;
      }
      if (b === 0x3a) {
        if (top.kind === "{" && top.phase === "colon") {
          top.phase = "value";
        } else {
          arrayInvalid = true;
          return { done: true, closed: false, endOffset: i };
        }
        continue;
      }
      if (
        (b >= 0x30 && b <= 0x39) ||
        b === 0x2d ||
        b === 0x74 ||
        b === 0x66 ||
        b === 0x6e
      ) {
        if (!canAcceptValue(top)) {
          arrayInvalid = true;
          return { done: true, closed: false, endOffset: i };
        }
        top.inPrim = true;
        continue;
      }
      arrayInvalid = true;
      return { done: true, closed: false, endOffset: i };
    }
    return { done: false, closed: false, endOffset: slice.length };
  };

  const rejectContentLengthHeader = (
    err,
    keepDiscardingHeader = false,
    nextOffset = -1,
    tentativeNdjson = false,
    allowNdjsonRecovery = tentativeNdjson
  ) => {
    if (nextOffset >= 0) {
      resyncAtBoundary = nextOffset > 0 ? isBoundaryByte(buf[nextOffset - 1]) : true;
      buf = buf.subarray(nextOffset);
      discardLineHasColon = false;
      discardLinePrefixNonEmpty = false;
      discardLineTrimEmpty = true;
      discardLineMayBeCoreHeader = false;
    } else if (keepDiscardingHeader) {
      const lastNl = buf.lastIndexOf(0x0a);
      const tailLine = lastNl === -1 ? buf : buf.subarray(lastNl + 1);
      discardLineHasColon = tailLine.includes(0x3a);
      discardLineTrimEmpty = tailLine.toString("latin1").trim() === "";
      if (discardLineHasColon) {
        discardLinePrefixNonEmpty = tailLine.toString("latin1").trim().length > 0;
        discardLineMayBeCoreHeader = false;
        buf = buf.subarray(Math.max(0, buf.length - 3));
      } else if (tailLine.length > 256) {
        const tailRaw = tailLine.toString("latin1").replace(/\r$/, "");
        if (/^Content-(?:Length|Type)[ \t]*$/i.test(tailRaw)) {
          discardLineMayBeCoreHeader = true;
          discardLinePrefixNonEmpty = true;
          buf = Buffer.alloc(0);
        } else {
          discardLineMayBeCoreHeader = false;
          const dropLen = tailLine.length - 256;
          discardLinePrefixNonEmpty = tailLine.subarray(0, dropLen).toString("latin1").trim().length > 0;
          buf = Buffer.from(tailLine.subarray(dropLen));
        }
      } else {
        discardLinePrefixNonEmpty = false;
        discardLineMayBeCoreHeader = false;
        buf = Buffer.from(tailLine);
      }
      resyncAtBoundary = true;
    } else {
      buf = Buffer.alloc(0);
      discardLineHasColon = false;
      discardLinePrefixNonEmpty = false;
      discardLineTrimEmpty = true;
      discardLineMayBeCoreHeader = false;
      resyncAtBoundary = true;
    }
    awaitingHeaderResync = !(allowNdjsonRecovery && !keepDiscardingHeader);
    resyncOversizeEmitted = false;
    discardingOversizedHeader = keepDiscardingHeader;
    tentativeNdjsonHeaderDiscard = allowNdjsonRecovery && keepDiscardingHeader;
    if (onError) onError(err, tentativeNdjson ? "ndjson" : "content-length");
    else throw err;
  };

  const findOversizedHeaderStop = (buffer, limit) => {
    const bound = Math.min(buffer.length, limit);
    let pos = 0;
    while (pos < bound) {
      const nlIdx = buffer.indexOf(0x0a, pos);
      const isCompleteLine = nlIdx !== -1 && nlIdx < bound;
      const lineEnd = isCompleteLine ? nlIdx : bound;
      const lineSlice = buffer.subarray(pos, lineEnd);
      const lineStr = lineSlice.toString("latin1").replace(/\r$/, "");
      const trimmedStart = lineStr.replace(/^(?:[ \t]|\xef\xbb\xbf)+/, "");
      if (pos > 0 && (trimmedStart[0] === "{" || trimmedStart[0] === "[")) {
        return { stopped: true, nextOffset: pos, reason: "json" };
      }
      if (!isCompleteLine) break;
      const trimmedLine = lineStr.trim();
      if (trimmedLine === "") {
        return { stopped: true, nextOffset: nlIdx + 1, reason: "blank" };
      }
      if (!lineSlice.includes(0x3a) && trimmedLine !== "") {
        return { stopped: true, nextOffset: nlIdx + 1, reason: "non-header" };
      }
      pos = nlIdx + 1;
    }
    return { stopped: false, nextOffset: -1, reason: null };
  };

  const rejectOversizedUnseparatedHeader = (tentativeNdjson = false, allowNdjsonRecovery = tentativeNdjson) => {
    const stop = findOversizedHeaderStop(buf, buf.length);
    if (stop.stopped && stop.nextOffset > 0) {
      rejectContentLengthHeader(
        new Error("MCP header block exceeded 16KB without terminator"),
        false,
        stop.nextOffset,
        tentativeNdjson,
        stop.reason === "blank" ? tentativeNdjson : allowNdjsonRecovery
      );
      return true;
    }
    rejectContentLengthHeader(
      new Error("MCP header block exceeded 16KB without terminator"),
      true,
      -1,
      tentativeNdjson,
      allowNdjsonRecovery
    );
    return false;
  };

  const coalescePending = (extra = null) => {
    if (tailChunks.length === 0 && (!extra || extra.length === 0)) return;
    const parts = [];
    if (buf.length > 0) parts.push(buf);
    for (const c of tailChunks) parts.push(c);
    if (extra && extra.length > 0) parts.push(extra);
    tailChunks = [];
    tailLen = 0;
    buf = parts.length === 0 ? Buffer.alloc(0) : parts.length === 1 ? parts[0] : Buffer.concat(parts);
  };

  function pushChunk(chunk) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    if (b.length === 0) return;
    if (pendingBodyNeed > 0) {
      tailChunks.push(b);
      tailLen += b.length;
      if (buf.length + tailLen < pendingBodyNeed) return;
      pendingBodyNeed = 0;
      coalescePending();
    } else if (pendingNdjsonLine) {
      if (!b.includes(0x0a) && buf.length + tailLen + b.length <= MAX_FRAME_BYTES) {
        tailChunks.push(b);
        tailLen += b.length;
        return;
      }
      pendingNdjsonLine = false;
      coalescePending(b);
    } else {
      coalescePending(b);
    }
    while (buf.length > 0) {
      pendingBodyNeed = 0;
      pendingNdjsonLine = false;
      if (discardingOversizedLine) {
        const nlIdx = buf.indexOf(0x0a);
        if (nlIdx === -1) {
          if (discardingOversizedArray) {
            scanArrayBytes(buf);
            if (arrayInvalid || arrayStack.length === 0) resetArrayDiscard();
          } else if (discardingOversizedLineMayBeHeader && buf.includes(0x3a)) {
            discardingOversizedLineSawColon = true;
          }
          buf = Buffer.alloc(0);
          resyncAtBoundary = false;
          break;
        }
        if (discardingOversizedArray) {
          discardingOversizedLineMayBeHeader = false;
          discardingOversizedLineSawColon = false;
          const res = scanArrayBytes(buf.subarray(0, nlIdx + 1));
          if (res.closed) {
            buf = buf.subarray(res.endOffset);
            resetArrayDiscard();
            discardingOversizedLine = false;
            resyncAtBoundary = true;
            continue;
          }
          buf = buf.subarray(nlIdx + 1);
          discardingOversizedLine = false;
          resyncAtBoundary = true;
          if (arrayInvalid || arrayStack.length === 0) resetArrayDiscard();
          continue;
        }
        const wasHeaderCandidate = discardingOversizedLineMayBeHeader;
        const tailHasColon = discardingOversizedLineSawColon || buf.subarray(0, nlIdx).includes(0x3a);
        discardingOversizedLineMayBeHeader = false;
        discardingOversizedLineSawColon = false;
        buf = buf.subarray(nlIdx + 1);
        discardingOversizedLine = false;
        resyncAtBoundary = true;
        if (wasHeaderCandidate && tailHasColon) {
          discardingOversizedHeader = true;
          awaitingHeaderResync = true;
          tentativeNdjsonHeaderDiscard = detectedMode !== "content-length";
          resyncOversizeEmitted = false;
          discardLineHasColon = false;
          discardLinePrefixNonEmpty = false;
          discardLineTrimEmpty = true;
        }
        continue;
      }
      if (discardingOversizedArray) {
        const latinHead = buf.subarray(0, Math.min(buf.length, 64)).toString("latin1");
        if (/^[ \t]*Content-(?:Length|Type)[ \t]*:/i.test(latinHead) && (resyncAtBoundary || /^[ \t]+/.test(latinHead))) {
          resetArrayDiscard();
        } else {
          let wsIdx = 0;
          while (wsIdx < buf.length && (buf[wsIdx] === 0x20 || buf[wsIdx] === 0x09 || buf[wsIdx] === 0x0d)) {
            wsIdx++;
          }
          if (wsIdx === buf.length) {
            if (buf.length > MAX_FRAME_BYTES) {
              buf = Buffer.alloc(0);
              resyncAtBoundary = false;
              discardingOversizedLine = true;
            }
            break;
          }
          if (buf[wsIdx] === 0x0a) {
            scanArrayBytes(buf.subarray(0, wsIdx + 1));
            buf = buf.subarray(wsIdx + 1);
            resyncAtBoundary = true;
            if (arrayInvalid || arrayStack.length === 0) resetArrayDiscard();
            continue;
          }
          if (!canStartArrayLineByte(buf[wsIdx])) {
            resetArrayDiscard();
            continue;
          }
          const nlIdx = buf.indexOf(0x0a);
          if (nlIdx === -1) {
            if (buf.length > MAX_FRAME_BYTES) {
              scanArrayBytes(buf);
              resyncAtBoundary = buf.length > 0 && isBoundaryByte(buf[buf.length - 1]);
              buf = Buffer.alloc(0);
              discardingOversizedLine = true;
              if (arrayInvalid || arrayStack.length === 0) resetArrayDiscard();
            }
            break;
          }
          const res = scanArrayBytes(buf.subarray(0, nlIdx + 1));
          if (res.closed) {
            buf = buf.subarray(res.endOffset);
            resetArrayDiscard();
            resyncAtBoundary = true;
            continue;
          }
          buf = buf.subarray(nlIdx + 1);
          resyncAtBoundary = true;
          if (arrayInvalid || arrayStack.length === 0) resetArrayDiscard();
          continue;
        }
      }
      if (discardingOversizedHeader) {
        let pos = 0;
        let ended = false;
        while (pos < buf.length) {
          const nlIdx = buf.indexOf(0x0a, pos);
          const lineSlice = buf.subarray(pos, nlIdx === -1 ? buf.length : nlIdx);
          const rawLineNoNl = lineSlice.toString("latin1");
          const lineStr = rawLineNoNl.replace(/\r$/, "");
          const trimmedStart = lineStr.replace(/^(?:[ \t]|\xef\xbb\xbf)+/, "");
          if (
            tentativeNdjsonHeaderDiscard &&
            !discardLineHasColon &&
            ((discardLineMayBeCoreHeader && /^[ \t]*:/.test(rawLineNoNl)) ||
              (!discardLinePrefixNonEmpty && /^Content-(?:Length|Type)[ \t]*:/i.test(lineStr.replace(/^\xef\xbb\xbf/, ""))))
          ) {
            tentativeNdjsonHeaderDiscard = false;
          }
          if (!discardLineHasColon) {
            if (!discardLinePrefixNonEmpty && (trimmedStart[0] === "{" || trimmedStart[0] === "[")) {
              buf = buf.subarray(pos);
              discardingOversizedHeader = false;
              discardLineHasColon = false;
              discardLinePrefixNonEmpty = false;
              discardLineTrimEmpty = true;
              discardLineMayBeCoreHeader = false;
              if (tentativeNdjsonHeaderDiscard) {
                tentativeNdjsonHeaderDiscard = false;
                awaitingHeaderResync = false;
              }
              resyncAtBoundary = true;
              ended = true;
              break;
            }
          }
          if (nlIdx === -1) {
            const hasColon = discardLineHasColon || lineSlice.includes(0x3a);
            if (hasColon) {
              discardLineHasColon = true;
              discardLinePrefixNonEmpty = discardLinePrefixNonEmpty || lineStr.trim().length > 0;
              discardLineTrimEmpty = false;
              discardLineMayBeCoreHeader = false;
              buf = buf.subarray(Math.max(pos, buf.length - 3));
            } else if (discardLineMayBeCoreHeader && /^[ \t]*$/.test(rawLineNoNl)) {
              discardLineTrimEmpty = false;
              buf = Buffer.alloc(0);
            } else {
              if (discardLineMayBeCoreHeader) {
                discardLineMayBeCoreHeader = false;
              }
              const avail = buf.length - pos;
              if (!discardLinePrefixNonEmpty && avail > 256 && /^Content-(?:Length|Type)[ \t]*$/i.test(lineStr)) {
                discardLineMayBeCoreHeader = true;
                discardLinePrefixNonEmpty = true;
                discardLineTrimEmpty = false;
                buf = Buffer.alloc(0);
              } else {
                const keep = Math.min(256, avail);
                if (avail > keep) {
                  const droppedStr = lineSlice.subarray(0, avail - keep).toString("latin1");
                  if (droppedStr.trim().length > 0) discardLinePrefixNonEmpty = true;
                }
                discardLineTrimEmpty = discardLineTrimEmpty && lineStr.trim() === "";
                buf = buf.subarray(buf.length - keep);
              }
            }
            break;
          }
          const trimmedLine = lineStr.trim();
          if (discardLineTrimEmpty && trimmedLine === "") {
            buf = buf.subarray(nlIdx + 1);
            discardingOversizedHeader = false;
            discardLineHasColon = false;
            discardLinePrefixNonEmpty = false;
            discardLineTrimEmpty = true;
            discardLineMayBeCoreHeader = false;
            if (tentativeNdjsonHeaderDiscard) {
              tentativeNdjsonHeaderDiscard = false;
              if (detectedMode === "ndjson") awaitingHeaderResync = false;
            }
            resyncAtBoundary = true;
            ended = true;
            break;
          }
          const hasColon = discardLineHasColon || lineSlice.includes(0x3a);
          if (!hasColon && (trimmedLine !== "" || discardLinePrefixNonEmpty)) {
            buf = buf.subarray(nlIdx + 1);
            discardingOversizedHeader = false;
            discardLineHasColon = false;
            discardLinePrefixNonEmpty = false;
            discardLineTrimEmpty = true;
            discardLineMayBeCoreHeader = false;
            if (tentativeNdjsonHeaderDiscard) {
              tentativeNdjsonHeaderDiscard = false;
              awaitingHeaderResync = false;
            }
            resyncAtBoundary = true;
            ended = true;
            break;
          }
          pos = nlIdx + 1;
          discardLineHasColon = false;
          discardLinePrefixNonEmpty = false;
          discardLineTrimEmpty = true;
          discardLineMayBeCoreHeader = false;
        }
        if (!ended && discardingOversizedHeader) {
          if (pos > 0) buf = buf.subarray(pos);
          break;
        }
        continue;
      }

      const stripLeadingBlankLines = () => {
        let lead = 0;
        while (lead < buf.length) {
          if (buf[lead] === 0x0d || buf[lead] === 0x0a) {
            lead++;
            continue;
          }
          if (buf[lead] === 0x20 || buf[lead] === 0x09) {
            let j = lead;
            while (j < buf.length && (buf[j] === 0x20 || buf[j] === 0x09)) j++;
            if (j < buf.length && (buf[j] === 0x0a || buf[j] === 0x0d)) {
              lead = buf[j] === 0x0d && j + 1 < buf.length && buf[j + 1] === 0x0a ? j + 2 : j + 1;
              continue;
            }
          }
          break;
        }
        if (lead > 0) {
          buf = buf.subarray(lead);
          resyncAtBoundary = true;
        }
      };
      stripLeadingBlankLines();
      if (buf.length === 0) break;
      if (
        (!awaitingHeaderResync || resyncAtBoundary) &&
        buf.length >= 3 &&
        buf[0] === 0xef &&
        buf[1] === 0xbb &&
        buf[2] === 0xbf
      ) {
        buf = buf.subarray(3);
        stripLeadingBlankLines();
        if (buf.length === 0) break;
      }

      if (awaitingHeaderResync) {
        const latin = buf.toString("latin1");
        const resyncHdrRe = /(Content-(?:Length|Type)[ \t]*:)/gi;
        let hdrMatch = null;
        let rm;
        while ((rm = resyncHdrRe.exec(latin)) !== null) {
          const hasBomBefore = rm.index >= 3 && latin.slice(rm.index - 3, rm.index) === "\xef\xbb\xbf";
          const boundIdx = hasBomBefore ? rm.index - 3 : rm.index;
          const atBound = boundIdx === 0 ? resyncAtBoundary : /[\r\n}\]]/.test(latin[boundIdx - 1]);
          if (atBound) {
            hdrMatch = rm;
            break;
          }
        }
        if (!hdrMatch) {
          // The first line after a rejected header is that header's body and is dropped. When it is one whole JSON-RPC
          // message, the lines after it lie outside the body, so a client that sends NDJSON is served again.
          const bodyNl = buf[0] === 0x7b ? buf.indexOf(0x0a) : -1;
          if (bodyNl !== -1 && bodyNl <= MAX_FRAME_BYTES && !discardingOversizedLine) {
            let body = null;
            try {
              body = JSON.parse(buf.subarray(0, bodyNl).toString("utf8"));
            } catch {}
            if (body?.jsonrpc === "2.0") {
              buf = buf.subarray(bodyNl + 1);
              resyncAtBoundary = true;
              awaitingHeaderResync = false;
              detectedMode = "ndjson";
              continue;
            }
          }
          if (buf.length > MAX_FRAME_BYTES) {
            const tailStart = Math.max(0, buf.length - 32);
            const tail = buf.subarray(tailStart).toString("latin1");
            let partialLen = -1;
            for (let ti = 0; ti < tail.length; ti++) {
              if (tail[ti] !== "c" && tail[ti] !== "C") continue;
              const absIdx = tailStart + ti;
              const atBound = absIdx === 0 ? resyncAtBoundary : isBoundaryByte(buf[absIdx - 1]);
              if (!atBound) continue;
              const cand = tail.slice(ti).replace(/[ \t]+(?=:|$)/g, "").toLowerCase();
              if ("content-length:".startsWith(cand) || "content-type:".startsWith(cand)) {
                partialLen = tail.length - ti;
                break;
              }
            }
            if (partialLen > 0) {
              buf = buf.subarray(buf.length - partialLen);
              resyncAtBoundary = true;
              break;
            }
            resyncAtBoundary = buf.length > 0 && isBoundaryByte(buf[buf.length - 1]);
            buf = Buffer.alloc(0);
            if (!resyncOversizeEmitted) {
              resyncOversizeEmitted = true;
              const err = new Error("Oversized malformed frame exceeded 10MB limit");
              if (onError) onError(err, detectedMode || "content-length");
              else throw err;
            }
          }
          break;
        }
        const hStart = hdrMatch.index;
        if (hStart > 0) {
          buf = buf.subarray(hStart);
          resyncAtBoundary = true;
          continue;
        }
      }

      const { idx: peek, byte: firstByte } = peekJsonStart(buf);
      if (firstByte === 0x7b || firstByte === 0x5b) {
        const firstNl = buf.indexOf("\n");
        if (firstNl === -1) {
          if (buf.length > MAX_FRAME_BYTES) {
            if (firstByte === 0x5b) {
              resetArrayDiscard();
              scanArrayBytes(buf, peek);
              if (!arrayInvalid && arrayStack.length > 0) {
                discardingOversizedArray = true;
              } else {
                resetArrayDiscard();
              }
            }
            buf = Buffer.alloc(0);
            discardingOversizedLine = true;
            const err = new Error("NDJSON frame exceeded 10MB limit");
            if (onError) onError(err, detectedMode || "ndjson");
            else throw err;
          } else {
            pendingNdjsonLine = true;
          }
          break;
        }
        if (firstNl > MAX_FRAME_BYTES) {
          let nextSliceStart = firstNl + 1;
          if (firstByte === 0x5b) {
            resetArrayDiscard();
            const res = scanArrayBytes(buf.subarray(peek, firstNl + 1), 0);
            if (!res.closed && !arrayInvalid && arrayStack.length > 0) {
              discardingOversizedArray = true;
            } else {
              if (res.closed) nextSliceStart = peek + res.endOffset;
              resetArrayDiscard();
            }
          }
          buf = buf.subarray(nextSliceStart);
          resyncAtBoundary = true;
          const err = new Error("NDJSON frame exceeded 10MB limit");
          if (onError) onError(err, detectedMode || "ndjson");
          else throw err;
          continue;
        }
        const line = buf.subarray(0, firstNl).toString("utf8").trim().replace(/^\uFEFF/, "");
        buf = buf.subarray(firstNl + 1);
        resyncAtBoundary = true;
        if (awaitingHeaderResync || !line) continue;
        if (!detectedMode) detectedMode = "ndjson";
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch (err) {
          if (onError) onError(err, detectedMode);
          else throw err;
          continue;
        }
        onMessage(parsed, "ndjson");
        continue;
      }

      const sepCrlf = buf.indexOf("\r\n\r\n");
      const sepLf = buf.indexOf("\n\n");
      const head = buf.subarray(0, Math.min(buf.length, 256)).toString("utf8");
      const hasSep = sepCrlf !== -1 || sepLf !== -1;
      const useCrlf = sepCrlf !== -1 && (sepLf === -1 || sepCrlf <= sepLf);
      const hdrEnd = useCrlf ? sepCrlf : sepLf;
      const sepLen = useCrlf ? 4 : 2;
      if (hasSep && hdrEnd > MAX_HEADER_BYTES) {
        const headerPreview = buf.subarray(0, MAX_HEADER_BYTES + 1).toString("utf8");
        const blockText = buf.subarray(0, Math.min(hdrEnd, MAX_FRAME_BYTES)).toString("utf8").replace(/\r/g, "");
        const hasCoreHeaderInBlock = /(?:^|\n)Content-(?:Length|Type)[ \t]*:/im.test(blockText);
        const hasJsonLineInBlock = /(?:^|\n)[ \t]*\uFEFF?[ \t]*[\[{]/.test(blockText);
        const firstNlOversize = buf.indexOf(0x0a);
        const hasOversizedFirstHeaderLine =
          firstNlOversize > MAX_HEADER_BYTES &&
          firstNlOversize <= Math.min(hdrEnd + (useCrlf ? 1 : 0), MAX_FRAME_BYTES) &&
          /^[A-Za-z]/.test(head) &&
          buf.subarray(0, firstNlOversize).includes(0x3a);
        const previewLooksHeader =
          detectedMode === "content-length" ||
          /^Content-(?:Length|Type)[ \t]*:/i.test(head) ||
          ((isPotentialIncompleteHeaderBlock(headerPreview) || isLooseIncompleteHeaderBlock(headerPreview) || hasOversizedFirstHeaderLine) &&
            detectedMode !== "ndjson") ||
          (hasCoreHeaderInBlock && !hasJsonLineInBlock);
        if (previewLooksHeader) {
          const stop = findOversizedHeaderStop(buf, hdrEnd + sepLen);
          const nextOff = stop.stopped && stop.nextOffset > 0 ? stop.nextOffset : hdrEnd + sepLen;
          const preStopText = buf
            .subarray(0, stop.stopped && stop.nextOffset > 0 ? stop.nextOffset : hdrEnd)
            .toString("utf8")
            .replace(/\r/g, "");
          const preStopHasCore = /(?:^|\n)Content-(?:Length|Type)[ \t]*:/i.test(preStopText);
          const isTentativeNdjsonBlock = detectedMode === "ndjson" && !preStopHasCore;
          const allowBlockNdjsonRecovery =
            detectedMode !== "content-length" &&
            !preStopHasCore &&
            stop.stopped &&
            stop.nextOffset > 0 &&
            stop.reason !== "blank";
          rejectContentLengthHeader(
            new Error("MCP header block exceeded 16KB"),
            false,
            nextOff,
            isTentativeNdjsonBlock,
            allowBlockNdjsonRecovery
          );
          continue;
        }
      }
      if (!hasSep && buf.length > MAX_HEADER_BYTES) {
        const oversizePreview = buf.subarray(0, MAX_HEADER_BYTES + 1).toString("utf8");
        const bufTextForJson = buf.subarray(0, Math.min(buf.length, MAX_FRAME_BYTES)).toString("utf8").replace(/\r/g, "");
        const hasJsonLine = /(?:^|\n)[ \t]*\uFEFF?[ \t]*[\[{]/.test(bufTextForJson);
        const startsWithCoreHeader = /^Content-(?:Length|Type)[ \t]*:/i.test(head);
        const hasCoreHeader = startsWithCoreHeader || /(?:^|\n)Content-(?:Length|Type)[ \t]*:/im.test(bufTextForJson);
        const firstNlPreview = buf.indexOf(0x0a);
        const hasOversizedHeaderLine =
          firstNlPreview !== -1 &&
          firstNlPreview <= MAX_FRAME_BYTES &&
          /^[A-Za-z]/.test(head) &&
          buf.subarray(0, firstNlPreview).includes(0x3a);
        if (
          (!hasJsonLine &&
            (detectedMode === "content-length" ||
              startsWithCoreHeader ||
              hasCoreHeader ||
              hasOversizedHeaderLine ||
              isLooseIncompleteHeaderBlock(oversizePreview))) ||
          (hasOversizedHeaderLine && firstNlPreview > MAX_HEADER_BYTES)
        ) {
          const isTentativeNdjson = detectedMode === "ndjson" && !hasCoreHeader;
          const allowNdjsonRecovery = detectedMode !== "content-length" && !hasCoreHeader;
          if (rejectOversizedUnseparatedHeader(isTentativeNdjson, allowNdjsonRecovery)) continue;
          break;
        }
      }
      const headerSlice =
        hasSep && hdrEnd <= MAX_HEADER_BYTES
          ? buf.subarray(0, hdrEnd).toString("utf8")
          : !hasSep
          ? buf.subarray(0, Math.min(buf.length, MAX_HEADER_BYTES)).toString("utf8")
          : "";
      const headerSliceNorm = headerSlice.replace(/\r/g, "");
      const hasPartialJsonLine = !hasSep && /(?:^|\n)[ \t]*\uFEFF?[ \t]*[\[{]/.test(headerSliceNorm);
      const startsWithCoreHeader = /^Content-(?:Length|Type)[ \t]*:/i.test(head);
      const hasPartialCoreHeader = !hasSep && /(?:^|\n)Content-(?:Length|Type)[ \t]*:/im.test(headerSliceNorm);
      const hasPartialHeader =
        !hasSep &&
        !hasPartialJsonLine &&
        (detectedMode === "content-length" ||
          startsWithCoreHeader ||
          hasPartialCoreHeader ||
          (detectedMode !== "ndjson" &&
            (isPotentialIncompleteHeaderBlock(headerSlice) ||
              isLooseIncompleteHeaderBlock(headerSlice))));
      let isHeaderBlockWithSep = false;
      if (hasSep && hdrEnd <= MAX_HEADER_BYTES) {
        const hdrLines = headerSlice.split("\n").map((l) => l.replace(/\r$/, ""));
        const hasJsonBodyLine = hdrLines.some((l) => /^[ \t]*\uFEFF?[ \t]*[\[{]/.test(l));
        if (!hasJsonBodyLine) {
          if (detectedMode === "content-length") {
            isHeaderBlockWithSep = true;
          } else {
            const firstLine = hdrLines[0] || "";
            const startsWithCoreHeader = /^Content-(?:Length|Type)[ \t]*:/i.test(firstLine);
            const hasCoreHeaderLine = /(?:^|\n)Content-(?:Length|Type)[ \t]*:/im.test(headerSlice.replace(/\r/g, ""));
            isHeaderBlockWithSep =
              startsWithCoreHeader ||
              hasCoreHeaderLine ||
              (isValidCompleteHeaderBlock(headerSlice) && hasCoreHeaderLine);
          }
        }
      }
      const looksLikeHeader = hasSep && hdrEnd <= MAX_HEADER_BYTES ? isHeaderBlockWithSep : hasPartialHeader;

      if (!looksLikeHeader) {
        const firstNl = buf.indexOf("\n");
        if (firstNl === -1) {
          if (buf.length > MAX_HEADER_BYTES) {
            discardingOversizedLineMayBeHeader = detectedMode !== "ndjson" && /^[A-Za-z]/.test(head);
            discardingOversizedLineSawColon = buf.includes(0x3a);
            buf = Buffer.alloc(0);
            discardingOversizedLine = true;
            const err = new Error("Oversized malformed frame before delimiter");
            if (onError) onError(err, detectedMode || "ndjson");
            else throw err;
          }
          break;
        }
        if (firstNl > MAX_FRAME_BYTES) {
          const bigLineHasHeaderColon = detectedMode !== "ndjson" && /^[A-Za-z]/.test(head) && buf.subarray(0, firstNl).includes(0x3a);
          buf = buf.subarray(firstNl + 1);
          resyncAtBoundary = true;
          if (bigLineHasHeaderColon) {
            const bigLineIsCoreHeader = /^Content-(?:Length|Type)[ \t]*:/i.test(head);
            discardingOversizedHeader = true;
            awaitingHeaderResync = true;
            tentativeNdjsonHeaderDiscard = detectedMode !== "content-length" && !bigLineIsCoreHeader;
            resyncOversizeEmitted = false;
            discardLineHasColon = false;
            discardLinePrefixNonEmpty = false;
            discardLineTrimEmpty = true;
          }
          const err = new Error("Malformed frame exceeded 10MB limit");
          if (onError) onError(err, detectedMode || "ndjson");
          else throw err;
          continue;
        }
        const badLine = buf.subarray(0, firstNl).toString("utf8").trim().replace(/^\uFEFF/, "");
        buf = buf.subarray(firstNl + 1);
        resyncAtBoundary = true;
        if (awaitingHeaderResync || !badLine) continue;
        let parsedBad;
        try {
          parsedBad = JSON.parse(badLine);
        } catch (err) {
          if (onError) onError(err, detectedMode || "ndjson");
          else throw err;
          continue;
        }
        onMessage(parsedBad, detectedMode || "ndjson");
        continue;
      }

      if (!hasSep) {
        if (buf.length > MAX_HEADER_BYTES) {
          const hasCoreHdr =
            startsWithCoreHeader ||
            hasPartialCoreHeader ||
            /(?:^|\n)Content-(?:Length|Type)[ \t]*:/im.test(
              buf.subarray(0, Math.min(buf.length, MAX_FRAME_BYTES)).toString("utf8").replace(/\r/g, "")
            );
          const isTentativeNdjson = detectedMode === "ndjson" && !hasCoreHdr;
          const allowNdjsonRecovery = detectedMode !== "content-length" && !hasCoreHdr;
          if (rejectOversizedUnseparatedHeader(isTentativeNdjson, allowNdjsonRecovery)) continue;
        }
        break;
      }

      detectedMode = "content-length";
      if (hdrEnd > MAX_HEADER_BYTES) {
        rejectContentLengthHeader(new Error("MCP header block exceeded 16KB"), false, hdrEnd + sepLen);
        continue;
      }
      const headerText = headerSlice;
      if (!isValidCompleteHeaderBlock(headerText)) {
        rejectContentLengthHeader(new Error("Malformed MCP header block"), false, hdrEnd + sepLen);
        continue;
      }
      const clMatches = [...headerText.matchAll(/(?:^|\r?\n)Content-Length[ \t]*:[ \t]*([^\r\n]*)/gi)];
      if (clMatches.length === 0) {
        rejectContentLengthHeader(new Error("Missing Content-Length header"), false, hdrEnd + sepLen);
        continue;
      }
      if (clMatches.length > 1) {
        rejectContentLengthHeader(new Error("Duplicate Content-Length header"), false, hdrEnd + sepLen);
        continue;
      }
      const rawLen = clMatches[0][1].replace(/^[ \t]+|[ \t]+$/g, "");
      const bodyLen = /^\d+$/.test(rawLen) ? Number.parseInt(rawLen, 10) : Number.NaN;
      if (!Number.isSafeInteger(bodyLen) || bodyLen < 0 || bodyLen > MAX_FRAME_BYTES) {
        rejectContentLengthHeader(new Error(`Invalid Content-Length: ${rawLen}`), false, hdrEnd + sepLen);
        continue;
      }
      awaitingHeaderResync = false;
      tentativeNdjsonHeaderDiscard = false;
      resyncOversizeEmitted = false;
      resyncAtBoundary = true;
      const totalNeed = hdrEnd + sepLen + bodyLen;
      if (buf.length < totalNeed) {
        pendingBodyNeed = totalNeed;
        break;
      }
      const bodyStr = buf.subarray(hdrEnd + sepLen, totalNeed).toString("utf8").trimStart().replace(/^\uFEFF/, "");
      buf = buf.subarray(totalNeed);
      let parsedBody;
      try {
        parsedBody = JSON.parse(bodyStr);
      } catch (err) {
        if (onError) onError(err, "content-length");
        else throw err;
        continue;
      }
      onMessage(parsedBody, "content-length");
    }
  }

  pushChunk.flush = () => {
    pendingBodyNeed = 0;
    pendingNdjsonLine = false;
    coalescePending();
    if (buf.length === 0) return;
    let lead = 0;
    while (lead < buf.length && (buf[lead] === 0x0d || buf[lead] === 0x0a || buf[lead] === 0x20 || buf[lead] === 0x09)) {
      lead++;
    }
    if (lead > 0) buf = buf.subarray(lead);
    if (buf.length === 0) return;
    if (awaitingHeaderResync || discardingOversizedHeader || discardingOversizedLine || discardingOversizedArray) {
      buf = Buffer.alloc(0);
      return;
    }
    const { byte: firstByte } = peekJsonStart(buf);
    if (detectedMode !== "content-length" && (firstByte === 0x7b || firstByte === 0x5b) && !buf.includes(0x0a)) {
      if (buf.length > MAX_FRAME_BYTES) {
        buf = Buffer.alloc(0);
        const err = new Error("NDJSON frame exceeded 10MB limit");
        if (onError) onError(err, detectedMode || "ndjson");
        else throw err;
        return;
      }
      const line = buf.toString("utf8").trim().replace(/^\uFEFF/, "");
      buf = Buffer.alloc(0);
      if (!line) return;
      if (!detectedMode) detectedMode = "ndjson";
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        if (onError) onError(err, detectedMode);
        else throw err;
        return;
      }
      onMessage(parsed, "ndjson");
      return;
    }
    buf = Buffer.alloc(0);
    const err = new Error("Unexpected EOF: truncated MCP frame");
    if (onError) onError(err, detectedMode || "content-length");
    else throw err;
  };

  return pushChunk;
}

export function formatMcpResponse(payload, mode = "ndjson") {
  const json = JSON.stringify(payload);
  if (mode === "content-length") {
    const byteLen = Buffer.byteLength(json, "utf8");
    return `Content-Length: ${byteLen}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// Minimal TOML editor for one MCP server table in Codex's `config.toml` (kept in this file: the MCP server's static
// import budget in scripts/command-costs.json allows no further module).
//
// Codex reads MCP servers from `~/.codex/config.toml` (and `.codex/config.toml` in trusted projects) as
// `[mcp_servers.<name>]` tables with `command`, `args`, `env`. There is no TOML document model here: the file is
// scanned into statements (table headers and key/value lines, with byte offsets) to find DSAF's own table, then text
// is spliced. Every byte outside the `command` / `args` values of `[mcp_servers.<name>]` stays as it was; new content
// is only ever added, as one block, when the table is missing. CodexTomlError is thrown when an edit is not
// certainly safe: a file that cannot be scanned, `mcp_servers` as an inline table or array of tables, the server
// written as dotted keys or an inline table, or a duplicated table.
// ---------------------------------------------------------------------------------------------------------------

export class CodexTomlError extends Error {
  constructor(message) {
    super(message);
    this.name = "CodexTomlError";
  }
}

const BARE_KEY_RE = /[A-Za-z0-9_-]/;

function lineOf(src, idx) {
  let n = 1;
  for (let i = 0; i < idx && i < src.length; i++) if (src.charCodeAt(i) === 10) n++;
  return n;
}

function fail(src, idx, what) {
  throw new CodexTomlError(`line ${lineOf(src, idx)}: ${what}`);
}

function skipWs(src, i) {
  while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
  return i;
}

function skipComment(src, i) {
  if (src[i] !== "#") return i;
  while (i < src.length && src[i] !== "\n" && !(src[i] === "\r" && src[i + 1] === "\n")) i++;
  return i;
}

function atEol(src, i) {
  return i >= src.length || src[i] === "\n" || (src[i] === "\r" && src[i + 1] === "\n");
}

function eol(src, i) {
  if (i >= src.length) return i;
  if (src[i] === "\n") return i + 1;
  if (src[i] === "\r" && src[i + 1] === "\n") return i + 2;
  return fail(src, i, `unexpected '${src[i]}' (expected end of line)`);
}

// Skips whitespace, newlines and comments (inside arrays and multi-line inline tables).
function skipWsNlComments(src, i) {
  for (;;) {
    const j = skipComment(src, skipWs(src, i));
    if (j < src.length && (src[j] === "\n" || (src[j] === "\r" && src[j + 1] === "\n"))) {
      i = eol(src, j);
      continue;
    }
    return j;
  }
}

const ESCAPES = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" };

function decodeTomlEscape(src, j) {
  const e = src[j + 1];
  if (Object.hasOwn(ESCAPES, e)) return { ch: ESCAPES[e], next: j + 2 };
  const len = e === "u" ? 4 : e === "U" ? 8 : e === "x" ? 2 : 0;
  const hex = src.slice(j + 2, j + 2 + len);
  if (!len || hex.length !== len || !/^[0-9A-Fa-f]+$/.test(hex)) fail(src, j, "invalid escape in a string");
  const cp = Number.parseInt(hex, 16);
  if (!Number.isInteger(cp) || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    fail(src, j, "invalid Unicode scalar in escape");
  }
  return { ch: String.fromCodePoint(cp), next: j + 2 + len };
}

function parseBasicString(src, i) {
  let j = i + 1;
  let out = "";
  while (j < src.length) {
    const ch = src[j];
    if (ch === '"') return { value: out, end: j + 1 };
    if (ch === "\n" || ch === "\r") fail(src, j, "newline inside a string");
    if (ch === "\\") {
      const dec = decodeTomlEscape(src, j);
      out += dec.ch;
      j = dec.next;
      continue;
    }
    out += ch;
    j++;
  }
  return fail(src, i, "unterminated string");
}

function parseLiteralString(src, i) {
  const j = src.indexOf("'", i + 1);
  const nl = src.slice(i + 1, j < 0 ? src.length : j).search(/[\r\n]/);
  if (j < 0 || nl >= 0) fail(src, i, "unterminated literal string");
  return { value: src.slice(i + 1, j), end: j + 1 };
}

function parseMultilineString(src, i, quote) {
  const delim = quote.repeat(3);
  let j = i + 3;
  if (src[j] === "\r" && src[j + 1] === "\n") j += 2;
  else if (src[j] === "\n") j += 1;
  let out = "";
  while (j < src.length) {
    if (quote === '"' && src[j] === "\\") {
      let k = j + 1;
      while (k < src.length && (src[k] === " " || src[k] === "\t")) k++;
      if (src[k] === "\r" || src[k] === "\n") {
        while (k < src.length && (src[k] === " " || src[k] === "\t" || src[k] === "\r" || src[k] === "\n")) k++;
        j = k;
        continue;
      }
      const dec = decodeTomlEscape(src, j);
      out += dec.ch;
      j = dec.next;
      continue;
    }
    if (src.startsWith(delim, j)) {
      let extra = 0;
      while (extra < 2 && src[j + 3 + extra] === quote) extra++;
      out += quote.repeat(extra);
      return { value: out, end: j + 3 + extra };
    }
    out += src[j];
    j++;
  }
  return fail(src, i, "unterminated multi-line string");
}

function parseKey(src, i) {
  const path = [];
  for (;;) {
    i = skipWs(src, i);
    if (src[i] === '"') {
      if (src.startsWith('"""', i)) fail(src, i, "multi-line string used as a key");
      const s = parseBasicString(src, i);
      path.push(s.value);
      i = s.end;
    } else if (src[i] === "'") {
      if (src.startsWith("'''", i)) fail(src, i, "multi-line string used as a key");
      const s = parseLiteralString(src, i);
      path.push(s.value);
      i = s.end;
    } else {
      const start = i;
      while (i < src.length && BARE_KEY_RE.test(src[i])) i++;
      if (i === start) fail(src, i, "expected a key");
      path.push(src.slice(start, i));
    }
    i = skipWs(src, i);
    if (src[i] !== ".") return { path, end: i };
    i++;
  }
}

const MAX_TOML_DEPTH = 64;

function parseValue(src, i, depth = 0) {
  if (depth > MAX_TOML_DEPTH) fail(src, i, "Maximum TOML nesting depth exceeded.");
  if (src.startsWith('"""', i)) return { kind: "string", ...parseMultilineString(src, i, '"') };
  if (src.startsWith("'''", i)) return { kind: "string", ...parseMultilineString(src, i, "'") };
  if (src[i] === '"') return { kind: "string", ...parseBasicString(src, i) };
  if (src[i] === "'") return { kind: "string", ...parseLiteralString(src, i) };
  if (src[i] === "[") {
    const items = [];
    let j = i + 1;
    for (;;) {
      j = skipWsNlComments(src, j);
      if (src[j] === "]") return { kind: "array", value: items, end: j + 1 };
      if (j >= src.length) fail(src, i, "unterminated array");
      const v = parseValue(src, j, depth + 1);
      items.push(v.kind === "string" ? v.value : undefined);
      j = skipWsNlComments(src, v.end);
      if (src[j] === ",") j++;
      else if (src[j] !== "]") fail(src, j, "expected ',' or ']' in an array");
    }
  }
  if (src[i] === "{") {
    const keys = [];
    let j = i + 1;
    for (;;) {
      j = skipWsNlComments(src, j);
      if (src[j] === "}") return { kind: "inline-table", value: undefined, keys, end: j + 1 };
      if (j >= src.length) fail(src, i, "unterminated inline table");
      const k = parseKey(src, j);
      keys.push(k.path);
      j = skipWs(src, k.end);
      if (src[j] !== "=") fail(src, j, "expected '=' in an inline table");
      const v = parseValue(src, skipWsNlComments(src, j + 1), depth + 1);
      j = skipWsNlComments(src, v.end);
      if (src[j] === ",") j++;
      else if (src[j] !== "}") fail(src, j, "expected ',' or '}' in an inline table");
    }
  }
  // Bare scalar: number, boolean, date-time. A local date may be followed by " HH:MM..." (space-separated date-time).
  let j = i;
  while (j < src.length && !/[ \t#,\]}\r\n]/.test(src[j])) j++;
  if (j === i) fail(src, i, "expected a value");
  if (/^\d{4}-\d{2}-\d{2}$/.test(src.slice(i, j)) && src[j] === " " && /\d/.test(src[j + 1] || "")) {
    j++;
    while (j < src.length && !/[ \t#,\]}\r\n]/.test(src[j])) j++;
  }
  return { kind: "scalar", value: undefined, end: j };
}

/**
 * Splits a TOML document into statements. Table headers: `{ kind: "table", path, isArray, start, end }`.
 * Key/values: `{ kind: "kv", table, tableIsArray, key, value, start, valueStart, valueEnd, end }`.
 * `start` is the first byte of the line, `end` the first byte after its line break.
 */
export function scanToml(src) {
  const stmts = [];
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0;
  let table = [];
  let tableIsArray = false;
  while (i < src.length) {
    const lineStart = i;
    i = skipComment(src, skipWs(src, i));
    if (atEol(src, i)) {
      i = eol(src, i);
      continue;
    }
    if (src[i] === "[") {
      const isArray = src[i + 1] === "[";
      const k = parseKey(src, i + (isArray ? 2 : 1));
      let j = k.end;
      if (src[j] !== "]" || (isArray && src[j + 1] !== "]")) fail(src, j, "expected ']' to close a table header");
      j = skipComment(src, skipWs(src, j + (isArray ? 2 : 1)));
      const end = eol(src, j);
      stmts.push({ kind: "table", path: k.path, isArray, start: lineStart, end });
      table = k.path;
      tableIsArray = isArray;
      i = end;
      continue;
    }
    const k = parseKey(src, i);
    let j = k.end;
    if (src[j] !== "=") fail(src, j, "expected '=' after a key");
    const valueStart = skipWs(src, j + 1);
    const v = parseValue(src, valueStart);
    j = skipComment(src, skipWs(src, v.end));
    const end = eol(src, j);
    stmts.push({ kind: "kv", table, tableIsArray, key: k.path, value: v, start: lineStart, valueStart, valueEnd: v.end, end });
    i = end;
  }
  return stmts;
}

/** TOML basic string with every character that needs it escaped (backslashes in Windows paths, quotes, controls). */
export function tomlString(s) {
  let out = '"';
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\f") out += "\\f";
    else if (ch === "\r") out += "\\r";
    else if (c < 0x20 || c === 0x7f) out += `\\u${c.toString(16).padStart(4, "0").toUpperCase()}`;
    else out += ch;
  }
  return `${out}"`;
}

export function tomlStringArray(items) {
  return `[${items.map(tomlString).join(", ")}]`;
}

const pathStartsWith = (path, prefix) => prefix.every((seg, idx) => path[idx] === seg);

/**
 * Finds `[mcp_servers.<name>]` and checks that every other mention of that server (or of `mcp_servers` itself)
 * is in a form this editor can leave alone. Throws CodexTomlError otherwise.
 */
export function locateMcpServerTable(src, name = "dsaf") {
  let stmts;
  try {
    stmts = scanToml(src);
  } catch (err) {
    if (err instanceof CodexTomlError) throw new CodexTomlError(`cannot read the file as TOML (${err.message})`);
    throw err;
  }
  const own = ["mcp_servers", name];
  const mains = [];
  const subs = [];
  for (const st of stmts) {
    if (st.kind === "table") {
      if (st.isArray && ((st.path.length === 1 && st.path[0] === "mcp_servers") || pathStartsWith(st.path, own))) {
        throw new CodexTomlError(`line ${lineOf(src, st.start)}: 'mcp_servers' is written as an array of tables ([[...]]), which Codex does not read as MCP servers`);
      }
      if (pathStartsWith(st.path, own)) (st.path.length === 2 ? mains : subs).push(st);
      continue;
    }
    if (st.tableIsArray) continue;
    const full = [...st.table, ...st.key];
    if (full[0] !== "mcp_servers") continue;
    if (full.length === 1) {
      throw new CodexTomlError(`line ${lineOf(src, st.start)}: 'mcp_servers' is set as an inline table or value, so a [mcp_servers.${name}] table cannot be added next to it`);
    }
    if (full[1] === name && !pathStartsWith(st.table, own)) {
      throw new CodexTomlError(`line ${lineOf(src, st.start)}: the '${name}' MCP server is written as dotted keys or an inline table`);
    }
  }
  if (mains.length > 1) {
    throw new CodexTomlError(`line ${lineOf(src, mains[1].start)}: [mcp_servers.${name}] appears more than once`);
  }
  const main = mains[0] || null;
  let regionEnd = src.length;
  let kvs = [];
  if (main) {
    const next = stmts.find((st) => st.kind === "table" && st.start > main.start);
    regionEnd = next ? next.start : src.length;
    kvs = stmts.filter((st) => st.kind === "kv" && st.start > main.start && st.start < regionEnd);
  }
  return { main, subs, kvs, regionEnd };
}

/** Reads `command` / `args` of `[mcp_servers.<name>]`. Returns null when the table is absent. Throws CodexTomlError. */
export function readMcpServerEntry(src, name = "dsaf") {
  const { main, kvs } = locateMcpServerTable(src, name);
  if (!main) return null;
  const entry = {};
  for (const kv of kvs) {
    if (kv.key.length !== 1) continue;
    if (kv.key[0] === "command" && kv.value.kind === "string") {
      if (typeof kv.value.value !== "string") {
        throw new CodexTomlError(`line ${lineOf(src, kv.start)}: 'command' must be a string`);
      }
      entry.command = kv.value.value;
    }
    if (kv.key[0] === "args" && kv.value.kind === "array") {
      if (kv.value.value.some((v) => typeof v !== "string")) {
        throw new CodexTomlError(`line ${lineOf(src, kv.start)}: 'args' must be an array of strings`);
      }
      entry.args = kv.value.value;
    }
  }
  return entry;
}

/**
 * Sets `command` and `args` of `[mcp_servers.<name>]`, adding the table when it is missing.
 * Other keys of the table (`env`, `enabled`, timeouts), its sub-tables and the rest of the file are kept byte for byte.
 * Returns `{ text, changed, created }`. Throws CodexTomlError when the file is in a form it cannot safely edit.
 */
export function upsertMcpServerEntry(src, entry, name = "dsaf") {
  const text = typeof src === "string" ? src : "";
  const { main, subs, kvs } = locateMcpServerTable(text, name);
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const values = { command: tomlString(entry.command), args: tomlStringArray(entry.args) };
  const header = `[mcp_servers.${/^[A-Za-z0-9_-]+$/.test(name) ? name : tomlString(name)}]`;

  if (main) {
    const edits = [];
    const missing = [];
    for (const key of ["command", "args"]) {
      const hits = kvs.filter((kv) => kv.key[0] === key);
      if (hits.some((kv) => kv.key.length !== 1)) {
        throw new CodexTomlError(`line ${lineOf(text, hits[0].start)}: '${key}' in [mcp_servers.${name}] is written as dotted keys`);
      }
      if (hits.length > 1) {
        throw new CodexTomlError(`line ${lineOf(text, hits[1].start)}: '${key}' appears more than once in [mcp_servers.${name}]`);
      }
      if (hits.length === 1) edits.push({ from: hits[0].valueStart, to: hits[0].valueEnd, insert: values[key] });
      else missing.push(`${key} = ${values[key]}${nl}`);
    }
    if (missing.length > 0) {
      let at = main.end;
      let lead = "";
      if (at === text.length && !/\n$/.test(text)) lead = nl; // header is the last line and has no line break
      edits.push({ from: at, to: at, insert: lead + missing.join("") });
    }
    let out = text;
    for (const e of edits.sort((a, b) => b.from - a.from)) out = out.slice(0, e.from) + e.insert + out.slice(e.to);
    return { text: out, changed: out !== text, created: false };
  }

  const block = `${header}${nl}command = ${values.command}${nl}args = ${values.args}${nl}`;
  if (subs.length > 0) {
    // Sub-tables such as [mcp_servers.<name>.env] exist without the table itself: put the table right before them.
    const at = Math.min(...subs.map((s) => s.start));
    const out = text.slice(0, at) + block + nl + text.slice(at);
    return { text: out, changed: true, created: true };
  }
  let out = text;
  const hasContent = /\S/.test(out.replace(/^﻿/, ""));
  if (hasContent && !/\n$/.test(out)) out += nl;
  if (hasContent && !/(\r?\n){2}$/.test(out)) out += nl;
  out += block;
  return { text: out, changed: true, created: true };
}

// Where each client reads MCP servers (checked against the client documentation, December 2026):
// Claude Code `~/.claude.json` / `.mcp.json`; Cursor `~/.cursor/mcp.json` / `.cursor/mcp.json`;
// Codex `[mcp_servers.<name>]` in `~/.codex/config.toml` / `.codex/config.toml` (trusted projects only);
// Antigravity `~/.gemini/config/mcp_config.json` / `.agents/mcp_config.json`.
const MCP_USER_ROOTS = {
  claude: [".claude.json"],
  cursor: [".cursor", "mcp.json"],
  codex: [".codex", "config.toml"],
  antigravity: [".gemini", "config", "mcp_config.json"],
};
const MCP_PROJECT_ROOTS = {
  claude: [".mcp.json"],
  cursor: [".cursor", "mcp.json"],
  codex: [".codex", "config.toml"],
  antigravity: [".agents", "mcp_config.json"],
};

export function resolveMcpTargets({ agent = "claude", scope = "project", dir, cwd = process.cwd(), home } = {}) {
  const normScope = typeof scope === "string" ? scope.trim().toLowerCase() : scope;
  if (normScope !== "user" && normScope !== "project") {
    throw new Error(`Unsupported --scope '${scope}'. Expected 'user' or 'project'.`);
  }
  const roots = normScope === "user" ? MCP_USER_ROOTS : MCP_PROJECT_ROOTS;
  const parsedRequested = String(agent || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const key of parsedRequested) {
    if (key !== "all" && !Object.hasOwn(roots, key)) {
      throw new Error(`Unknown --agent '${key}'. Supported: ${Object.keys(roots).join(", ")}, all`);
    }
  }
  const requested = parsedRequested.includes("all") ? Object.keys(roots) : parsedRequested;
  if (requested.length === 0) {
    throw new Error("No valid agent selected. Pass --agent claude|cursor|codex|antigravity|all.");
  }
  if (dir !== undefined) {
    if (typeof dir !== "string" || dir.trim().length === 0) {
      throw new Error("Parameter '--dir' must be a non-empty path.");
    }
    const trimmedDir = dir.trim();
    if (trimmedDir.startsWith("--") || trimmedDir === "-h") {
      throw new Error(`Invalid value '${dir}' for '--dir' (looks like a CLI flag; provide an explicit path instead).`);
    }
    const resolvedDir = resolve(trimmedDir);
    const isDirPath = (existsSync(resolvedDir) && statSync(resolvedDir).isDirectory()) || !/\.(?:json|toml)$/i.test(resolvedDir);
    const customPath = isDirPath ? join(resolvedDir, "mcp.json") : resolvedDir;
    return [{ agent: "custom", scope: "custom", path: customPath, format: /\.toml$/i.test(customPath) ? "toml" : "json" }];
  }
  if (cwd !== undefined && (typeof cwd !== "string" || cwd.trim().length === 0)) {
    throw new Error("Parameter '--cwd' must be a non-empty path.");
  }
  if (cwd !== undefined && (cwd.trim().startsWith("--") || cwd.trim() === "-h")) {
    throw new Error(`Invalid value '${cwd}' for '--cwd' (looks like a CLI flag; provide an explicit path instead).`);
  }
  const resolvedHome = normScope === "user" ? (home !== undefined ? home : safeHomedir()) : null;
  if (normScope === "user" && (typeof resolvedHome !== "string" || resolvedHome.trim().length === 0)) {
    throw new Error("User home directory could not be resolved (HOME is empty).");
  }
  const base = normScope === "user" ? resolve(resolvedHome) : resolve(cwd);
  const seen = new Set();
  const out = [];
  for (const key of requested) {
    if (!Object.hasOwn(roots, key)) {
      throw new Error(`Unknown --agent '${key}'. Supported: ${Object.keys(roots).join(", ")}, all`);
    }
    const dest = join(base, ...roots[key]);
    if (seen.has(dest)) continue;
    seen.add(dest);
    out.push({ agent: key, scope: normScope, path: dest, format: /\.toml$/i.test(dest) ? "toml" : "json" });
  }
  return out;
}

// Locations older DSAF releases wrote that the clients do not document reading. `dsaf setup`, `dsaf mcp install`
// and `dsaf doctor` report a `dsaf` entry left in one of them; nothing deletes it.
export const MCP_LEGACY_ROOTS = {
  user: {
    codex: [".codex", "mcp.json"],
    antigravity: [".gemini", "antigravity", "mcp_config.json"],
  },
  project: {
    codex: [".codex", "mcp.json"],
    antigravity: [".agent", "mcp.json"],
  },
};

/**
 * Finds `mcpServers.dsaf` entries in legacy locations (see MCP_LEGACY_ROOTS). Read-only, never throws: an unreadable,
 * oversized, symlinked or malformed file is skipped. Returns `[{ agent, scope, path, replacement, fix }]`.
 */
export function findStaleMcpConfigs({ agent = "all", scope = "project", cwd = process.cwd(), home } = {}) {
  const sc = typeof scope === "string" ? scope.trim().toLowerCase() : scope;
  const legacy = MCP_LEGACY_ROOTS[sc];
  if (!legacy) return [];
  const resolvedHome = sc === "user" ? (home !== undefined ? home : safeHomedir()) : null;
  const base =
    sc === "user"
      ? typeof resolvedHome === "string" && resolvedHome.trim()
        ? resolve(resolvedHome)
        : null
      : typeof cwd === "string" && cwd.trim()
      ? resolve(cwd)
      : null;
  if (!base) return [];
  const wanted = String(agent || "")
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean);
  const agents = wanted.includes("all") ? Object.keys(legacy) : wanted.filter((a) => Object.hasOwn(legacy, a));
  const current = sc === "user" ? MCP_USER_ROOTS : MCP_PROJECT_ROOTS;
  const out = [];
  for (const a of agents) {
    const path = join(base, ...legacy[a]);
    try {
      const rel = relative(canonPathSimple(base), canonPathSimple(path));
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue; // a symlinked parent leads outside the scope root
      const lst = lstatSync(path);
      if (!lst.isFile() || lst.size > 2_000_000) continue;
      const decoded = decodeTextBytes(readFileSync(path));
      if (decoded === null) continue;
      const parsed = JSON.parse(decoded.replace(/^\uFEFF/, ""));
      const servers = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.mcpServers : null;
      if (!servers || typeof servers !== "object" || Array.isArray(servers) || !Object.hasOwn(servers, "dsaf")) continue;
    } catch {
      continue;
    }
    const replacement = join(base, ...current[a]);
    const client = a === "codex" ? "Codex reads MCP servers only from config.toml" : "Antigravity reads MCP servers from mcp_config.json in its documented locations";
    out.push({
      agent: a,
      scope: sc,
      path,
      replacement,
      fix: `${client}; the 'dsaf' entry in ${path} is not used. Remove that entry (or the file, if nothing else is in it) and keep the one in ${replacement}.`,
    });
  }
  return out;
}

function canonPathSimple(p) {
  let cur = resolve(p);
  const tail = [];
  while (!existsSync(cur)) {
    const par = dirname(cur);
    if (par === cur) return cur;
    tail.unshift(cur.slice(par.length + (par.endsWith(sep) ? 0 : 1)));
    cur = par;
  }
  try {
    const real = (realpathSync.native || realpathSync)(cur);
    return tail.length ? join(real, ...tail) : real;
  } catch {
    return resolve(p);
  }
}

function resolvePathFollowingSymlinks(startBase, rawSpec, label = String(rawSpec || ""), maxHops = 40) {
  const spec = String(rawSpec || "");
  let root;
  let curSegs;
  let queue;
  let hops = 0;

  const pathSepRe = process.platform === "win32" ? /[\\/]+/ : /\/+/;
  const baseInput = startBase ? String(startBase) : process.cwd();
  if (isAbsolute(spec)) {
    root = parse(spec).root;
    curSegs = [];
    queue = spec.slice(root.length).split(pathSepRe).filter(Boolean);
  } else if (isAbsolute(baseInput)) {
    root = parse(baseInput).root;
    curSegs = [];
    queue = [
      ...baseInput.slice(root.length).split(pathSepRe).filter(Boolean),
      ...spec.split(pathSepRe).filter(Boolean),
    ];
  } else {
    const cwd = process.cwd();
    root = parse(cwd).root;
    curSegs = [];
    queue = [
      ...cwd.slice(root.length).split(pathSepRe).filter(Boolean),
      ...baseInput.split(pathSepRe).filter(Boolean),
      ...spec.split(pathSepRe).filter(Boolean),
    ];
  }

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (curSegs.length > 0) curSegs.pop();
      continue;
    }
    const probe = curSegs.length > 0 ? join(root, ...curSegs, seg) : join(root, seg);
    let lst = null;
    try {
      lst = lstatSync(probe);
    } catch {
      lst = null;
    }
    if (lst && lst.isSymbolicLink()) {
      hops++;
      if (hops > maxHops) {
        throw new Error(`Too many symbolic link hops while resolving path '${label}': ${rawSpec}`);
      }
      const linkTarget = readlinkSync(probe);
      if (isAbsolute(linkTarget)) {
        root = parse(linkTarget).root;
        curSegs = [];
        queue = [...linkTarget.slice(root.length).split(pathSepRe).filter(Boolean), ...queue];
      } else {
        queue = [...linkTarget.split(pathSepRe).filter(Boolean), ...queue];
      }
      continue;
    }
    if (lst) {
      const cp = canonPathSimple(probe);
      root = parse(cp).root;
      curSegs = cp.slice(root.length).split(pathSepRe).filter(Boolean);
    } else {
      curSegs.push(seg);
    }
  }
  return curSegs.length > 0 ? join(root, ...curSegs) : root;
}

function assertPathWithinRoot(rootDir, targetPath, label = String(targetPath || ""), opts = {}) {
  const allowEqual = opts.allowEqual !== undefined ? Boolean(opts.allowEqual) : false;
  const canonRootRaw = resolvePathFollowingSymlinks(null, rootDir, "root");
  const canonFullRaw = resolvePathFollowingSymlinks(null, targetPath, label);
  const ci = process.platform === "darwin" || process.platform === "win32";
  const canonRoot = ci ? canonRootRaw.toLowerCase() : canonRootRaw;
  const canonFull = ci ? canonFullRaw.toLowerCase() : canonFullRaw;
  const rel = relative(canonRoot, canonFull);
  if ((!allowEqual && !rel) || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Destination path '${label}' escapes repository root: ${targetPath}`);
  }
  return canonFullRaw;
}

function assertWritableMcpPath(targetPath, projectRoot = null) {
  const abs = resolve(targetPath);
  if (projectRoot) {
    assertPathWithinRoot(projectRoot, abs, abs, { allowEqual: false });
  }
  const dirsToCheck = [];
  let cur = dirname(abs);
  while (true) {
    dirsToCheck.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const d of dirsToCheck.reverse()) {
    let lst;
    try {
      lst = lstatSync(d);
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
    if (lst.isSymbolicLink()) {
      if (!existsSync(d) || !statSync(d).isDirectory()) {
        throw new Error(`MCP config parent path is not a valid directory: ${d}`);
      }
    } else if (!lst.isDirectory()) {
      throw new Error(`MCP config parent path is not a directory: ${d}`);
    }
  }
  try {
    const tLst = lstatSync(abs);
    if (tLst.isSymbolicLink()) {
      throw new Error(
        existsSync(abs)
          ? `Refusing symlinked MCP config target: ${abs}`
          : `MCP config target is a broken symlink: ${abs}`
      );
    }
    if (tLst.isDirectory()) {
      throw new Error(`Existing MCP config path is a directory: ${abs}`);
    }
    if (!tLst.isFile()) {
      throw new Error(`Existing MCP config path is not a regular file: ${abs}`);
    }
    if (tLst.nlink > 1) {
      throw new Error(`Refusing hardlinked MCP config target: ${abs}`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

// A user-scope MCP entry is started by the agent client inside whatever project is open, so that project must not get
// to pick the code. Stable install: launch this copy by absolute path. npx cache / temp run (no stable path to point at):
// keep the pinned npx form but resolve from a directory outside any project.
const DSAF_BIN = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "dsaf.mjs");

export function isStableInstallPath(binPath, tmpRoots = [tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp"])]) {
  if (!existsSync(binPath)) return false;
  const bin = canonPathSimple(binPath);
  // ponytail: path heuristic (npm `_npx` cache, pnpm `dlx` cache, OS temp dir); add a segment when another runner's cache shows up.
  if (bin.split(/[\\/]/).some((seg) => seg === "_npx" || seg === "dlx")) return false;
  return !tmpRoots.some((t) => {
    const rel = relative(canonPathSimple(t), bin);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  });
}

export function installMcpConfig(opts = {}) {
  if (opts.pin && opts.packageTag !== undefined && opts.packageTag !== null) {
    throw new Error("Cannot combine --pin and --tag; choose one package specifier.");
  }
  if (opts.trackLatest && (opts.pin || (opts.packageTag !== undefined && opts.packageTag !== null))) {
    throw new Error("Cannot combine --track-latest with --pin or --tag; choose one package specifier.");
  }
  let cleanTag = null;
  if (opts.packageTag !== undefined && opts.packageTag !== null) {
    if (typeof opts.packageTag !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(opts.packageTag.trim())) {
      throw new Error(`Invalid --tag '${opts.packageTag}': expected a valid npm version or dist-tag.`);
    }
    cleanTag = opts.packageTag.trim();
  }
  const targets = resolveMcpTargets(opts);
  const pkgSpec = cleanTag
    ? `@cyberskill/dsaf@${cleanTag}`
    : opts.trackLatest
    ? "@cyberskill/dsaf@latest"
    : `@cyberskill/dsaf@${MCP_SERVER_VERSION}`; // F5: exact installed version by default (--pin is now the default and kept as a no-op)
  const serverEntry = {
    command: "npx",
    args: ["-y", pkgSpec, "mcp"],
  };
  // Pinned user-scope entries only: project scope (committed, shared) and unpinned specs (--track-latest, dist-tags) keep the form above.
  const binPath = opts.dsafBin || DSAF_BIN;
  const userLaunch = !/^@cyberskill\/dsaf@v?\d/.test(pkgSpec) ? null : isStableInstallPath(binPath, opts.tmpRoots) ? "path" : "npx-prefix";
  const hasUserTarget = targets.some((t) => t.scope === "user");
  const userHome = hasUserTarget ? (opts.home !== undefined ? opts.home : safeHomedir()) : null;
  const prefixDir =
    userLaunch === "npx-prefix" && hasUserTarget && typeof userHome === "string" && userHome.trim()
      ? join(resolve(userHome), ".dsaf", "npx")
      : null;
  const userEntry =
    userLaunch === "path"
      ? { command: "node", args: [binPath, "mcp"] }
      : prefixDir
      ? { command: "npx", args: ["--prefix", prefixDir, "-y", pkgSpec, "mcp"] }
      : serverEntry;
  const projectRoot = opts.dir === undefined && targets.some((t) => t.scope === "project") ? resolve(opts.cwd || process.cwd()) : null;
  if (projectRoot !== null) {
    try {
      lstatSync(projectRoot);
    } catch (err) {
      if (err?.code === "ENOENT") throw new Error(`Target directory not found: ${projectRoot}`);
      throw err;
    }
    if (!existsSync(projectRoot) || !statSync(projectRoot).isDirectory()) {
      throw new Error(`Target path is not a directory: ${projectRoot}`);
    }
  }
  // What `t` should hold: `text` is null when the file already says it. `bytes` is the content the plan was made from.
  const planTarget = (t) => {
    assertWritableMcpPath(t.path, t.scope === "project" ? projectRoot : null);
    const entry = t.scope === "user" ? userEntry : serverEntry;
    let existing = {};
    let existingRaw = null;
    let bytes = null;
    if (existsSync(t.path)) {
      const cfgStat = statSync(t.path);
      if (!cfgStat.isFile()) {
        throw new Error(`Existing MCP config is not a regular file: ${t.path}`);
      }
      if (cfgStat.size > 2_000_000) {
        throw new Error(`Existing MCP config exceeds 2 MB safety limit (${cfgStat.size} bytes): ${t.path}`);
      }
      bytes = readFileSync(t.path);
      const decoded = decodeTextBytes(bytes);
      if (decoded === null) {
        throw new Error(`Existing MCP config is not valid text (binary NUL bytes): ${t.path}`);
      }
      existingRaw = decoded;
    }
    if (t.format === "toml") {
      let edit;
      try {
        edit = upsertMcpServerEntry(existingRaw ?? "", entry, "dsaf");
      } catch (err) {
        if (!(err instanceof CodexTomlError)) throw err;
        throw new Error(
          `Refusing to edit ${t.path}: ${err.message}. DSAF only rewrites a [mcp_servers.dsaf] table. ` +
            `Remove the existing dsaf entry (or rewrite it as a [mcp_servers.dsaf] table), or add this by hand, then re-run:\n` +
            `[mcp_servers.dsaf]\ncommand = ${tomlString(entry.command)}\nargs = ${tomlStringArray(entry.args)}`
        );
      }
      return { t, bytes, text: edit.changed ? edit.text : null };
    }
    if (existingRaw !== null) {
      const raw = existingRaw.replace(/^\uFEFF/, "").trim();
      if (raw) {
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new Error(`Existing MCP config is not valid JSON: ${t.path}`);
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(`Existing MCP config root must be a JSON object: ${t.path}`);
        }
        if (
          parsed.mcpServers !== undefined &&
          (!parsed.mcpServers || typeof parsed.mcpServers !== "object" || Array.isArray(parsed.mcpServers))
        ) {
          throw new Error(`Existing MCP config 'mcpServers' must be a JSON object: ${t.path}`);
        }
        existing = parsed;
      }
    }
    // Only `command` and `args` are DSAF's: `env`, `disabled` and any other key the user added to the entry stay.
    const own = existing.mcpServers?.dsaf;
    const merged = {
      ...existing,
      mcpServers: {
        ...(existing.mcpServers || {}),
        dsaf: { ...(own && typeof own === "object" && !Array.isArray(own) ? own : {}), command: entry.command, args: entry.args },
      },
    };
    const unchanged = existingRaw !== null && JSON.stringify(merged) === JSON.stringify(existing);
    return { t, bytes, text: unchanged ? null : JSON.stringify(merged, null, 2) + "\n" };
  };
  const planned = targets.map(planTarget);
  const results = [];
  const ensureSafePrefixDir = (dirPath, create = true) => {
    const parent = dirname(dirPath);
    if (parent !== dirPath) {
      try {
        const pSt = lstatSync(parent);
        if (pSt.isSymbolicLink()) throw new Error(`Refusing symlinked parent for npx --prefix directory: ${parent}`);
        if (!pSt.isDirectory()) throw new Error(`Refusing unsafe npx --prefix parent directory: ${parent}`);
      } catch (pErr) {
        if (pErr?.code === "ENOTDIR") throw new Error(`Refusing unsafe npx --prefix parent directory: ${parent}`);
        if (pErr?.code !== "ENOENT") throw pErr;
      }
    }
    try {
      const st = lstatSync(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing unsafe npx --prefix directory: ${dirPath}`);
      }
    } catch (err) {
      if (err?.code === "ENOTDIR") {
        throw new Error(`Refusing unsafe npx --prefix directory: ${dirPath}`);
      }
      if (err?.code !== "ENOENT") throw err;
    }
    if (create) mkdirSync(dirPath, { recursive: true });
  };
  if (prefixDir && planned.some(({ t }) => t.scope === "user" && userLaunch === "npx-prefix")) {
    ensureSafePrefixDir(prefixDir, !opts.dryRun);
  }
  for (const first of planned) {
    const { t } = first;
    const launch = t.scope === "user" ? userLaunch : null;
    let plan = first;
    if (!opts.dryRun && plan.text !== null) {
      mkdirSync(dirname(t.path), { recursive: true });
      // A running client rewrites its own config (Claude Code keeps session state in ~/.claude.json): when the file
      // changed since it was read, merge into the new content instead of putting the old one back.
      for (let tries = 0; plan.text !== null && !writeConfigTextAtomic(t.path, plan.text, { projectRoot: t.scope === "project" ? projectRoot : null, defaultMode: t.format === "toml" ? 0o600 : 0o666, expected: plan.bytes }); tries++) {
        if (tries >= 4) throw new Error(`${t.path} keeps changing while DSAF updates it; close the client that writes it, then re-run.`);
        plan = planTarget(t);
      }
    }
    const stale =
      t.scope === "custom"
        ? []
        : findStaleMcpConfigs({
            agent: t.agent,
            scope: t.scope,
            cwd: projectRoot || opts.cwd,
            home: t.scope === "user" ? (opts.home !== undefined ? opts.home : safeHomedir()) : null,
          });
    results.push({
      agent: t.agent,
      scope: t.scope,
      path: t.path,
      dryRun: Boolean(opts.dryRun),
      serverKey: "dsaf",
      packageSpec: pkgSpec,
      ...(t.format === "toml" ? { format: "toml", unchanged: first.text === null } : first.text === null ? { unchanged: true } : {}),
      ...(launch ? { launch } : {}),
      ...(launch === "path" ? { binPath } : {}),
      ...(stale.length > 0 ? { stale } : {}),
    });
  }
  return results;
}

// Replaces a config file through a temporary sibling and a rename, so a reader never sees half a file and a
// symlink planted at the target is replaced, never followed. The path is checked (no symlinked target, parents are
// directories, inside the project for project scope) before and after the temporary file is written.
// `expected` is the content the text was made from (null: no file): when the file holds something else just before the
// rename, nothing is written and the result is false.
function writeConfigTextAtomic(targetPath, text, { projectRoot = null, defaultMode = 0o600, expected = null } = {}) {
  assertWritableMcpPath(targetPath, projectRoot);
  const abs = resolve(targetPath);
  let realParent = dirname(abs);
  try {
    realParent = (realpathSync.native || realpathSync)(realParent);
  } catch {}
  const dest = join(realParent, basename(abs));
  assertWritableMcpPath(dest, projectRoot);
  let mode = defaultMode;
  try {
    mode = lstatSync(dest).mode & 0o777;
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const tmp = join(realParent, `.${basename(dest)}.dsaf-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0);
  const fd = openSync(tmp, flags, mode);
  let renamed = false;
  try {
    try {
      const buf = Buffer.from(text, "utf8");
      let offset = 0;
      while (offset < buf.length) offset += writeSync(fd, buf, offset, buf.length - offset);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    assertWritableMcpPath(dest, projectRoot);
    const now = existsSync(dest) ? readFileSync(dest) : null;
    if (now === null ? expected !== null : expected === null || !now.equals(expected)) return false;
    renameSync(tmp, dest);
    renamed = true;
    return true;
  } finally {
    if (!renamed) {
      try {
        unlinkSync(tmp);
      } catch {}
    }
  }
}

function writeStdout(chunk) {
  return new Promise((resolveWrite) => {
    if (!process.stdout || process.stdout.destroyed || process.stdout.writableEnded || !process.stdout.writable) {
      resolveWrite();
      return;
    }
    const done = () => {
      process.stdout.off("error", onWriteError);
      resolveWrite();
    };
    const onWriteError = () => done();
    process.stdout.once("error", onWriteError);
    try {
      process.stdout.write(chunk, done);
    } catch {
      done();
    }
  });
}

function runStdioServer() {
  globalThis.console = new console.Console(process.stderr); // stdout carries JSON-RPC only: a stray console.log goes to stderr
  const envTimeout = Number(process.env.DSAF_MCP_CALL_TIMEOUT_MS);
  const runner = createToolWorkerRunner(Number.isInteger(envTimeout) && envTimeout > 0 ? { timeoutMs: envTimeout } : {});
  let writes = Promise.resolve();
  let lastMode = "ndjson";
  const write = (res, mode) => (writes = writes.then(() => writeStdout(formatMcpResponse(res, mode))));
  const dispatch = createMcpDispatcher({ runTool: runner.run, send: (req) => write(req, lastMode) });
  let pending = 0;
  let stdinEnded = false;
  const exitWhenDone = () => {
    if (stdinEnded && pending === 0) writes.then(() => writeStdout("")).then(() => process.exit(0));
  };
  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") {
      process.exit(0);
    }
  });
  process.stdin.on("error", () => {
    stdinEnded = true;
    exitWhenDone();
  });
  // Messages are handled as they arrive, so a ping or a cancellation is not queued behind a running tool call (the
  // runner queues those). Reading pauses only when replies other than waiting tool calls pile up.
  const track = (task) => {
    pending++;
    if (pending - runner.load() >= 16) process.stdin.pause();
    task()
      .catch(async (err) => {
        try {
          const { safeErr } = await import("./term-safe.mjs");
          process.stderr.write(`MCP stdio queue error: ${safeErr(err)}\n`);
        } catch {}
      })
      .finally(() => {
        pending--;
        if (pending - runner.load() < 8 && !stdinEnded) process.stdin.resume();
        exitWhenDone();
      });
  };

  const push = createFrameReader(
    (msg, mode) => {
      lastMode = mode || lastMode;
      track(async () => {
        try {
          const res = await dispatch(msg);
          if (res) {
            await write(res, mode);
          }
        } catch (err) {
          const hasId =
            msg && typeof msg === "object" && !Array.isArray(msg) && Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
          if (hasId) {
            const errResp = {
              jsonrpc: "2.0",
              id: isValidJsonRpcId(msg.id) ? msg.id : null,
              error: { code: -32603, message: err instanceof Error ? err.message : "Internal error" },
            };
            await write(errResp, mode);
          }
        }
      });
    },
    (err, mode) => {
      track(async () => {
        const errResp = {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : "Parse error" },
        };
        await write(errResp, mode || "ndjson");
      });
    }
  );
  process.stdin.on("data", (chunk) => push(chunk));
  process.stdin.on("end", () => {
    stdinEnded = true;
    if (typeof push.flush === "function") push.flush();
    exitWhenDone();
  });
}

// A tool worker loads this file with the parent's argv: only the main thread is the CLI.
const isEntrypoint = isMainThread && isDirectCliEntry(import.meta.url);
if (isEntrypoint) {
  (async () => {
    const argv = process.argv.slice(2);
    try {
      const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
          agent: { type: "string" },
          scope: { type: "string" },
          dir: { type: "string" },
          cwd: { type: "string" },
          pin: { type: "boolean", default: false },
          "track-latest": { type: "boolean", default: false },
          tag: { type: "string" },
          "dry-run": { type: "boolean", default: false },
          json: { type: "boolean", default: false },
          "self-test": { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
      if (values.help) {
        console.log(
          [
            `DSAF v${MCP_SERVER_VERSION} — Stdio MCP Server & Installer`,
            "Usage:",
            "  dsaf mcp                          Run JSON-RPC 2.0 stdio MCP server (16 audit, inspect, manifest & dry-run tools)",
            "  dsaf mcp install [--agent claude|cursor|codex|antigravity|all] [--scope project|user] [--dir <path>] [--cwd <dir>] [--pin|--track-latest|--tag <ver>] [--dry-run] [--json] [--help]",
            "  dsaf mcp --self-test",
          ].join("\n")
        );
        process.exit(0);
      }
      if (values["self-test"]) {
        let runMcpSelfTest;
        try {
          ({ runMcpSelfTest } = await import("./mcp-server-selftest.mjs"));
        } catch (err) {
          if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("mcp-server-selftest.mjs")) throw err;
          console.error("ERROR: dsaf mcp --self-test needs mcp-server-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
          process.exit(2);
        }
        process.exit(
          await runMcpSelfTest({
            canonPathSimple,
            clientRootDirs,
            createFrameReader,
            createMcpDispatcher,
            createToolWorkerRunner,
            resolveMcpRoots,
            shapeMcpResult,
            formatMcpResponse,
            installMcpConfig,
            isDisallowedInspectHost,
            isStableInstallPath,
            sanitizeInspectErr,
            MAX_FRAME_BYTES,
            MCP_SERVER_VERSION,
            resolveMcpTargets,
            TOOL_DEFINITIONS,
            writeStdout,
          })
        );
      }
      if (positionals[0] === "install") {
        if (positionals.length > 1) {
          emitErrorJsonAndExit(
            2,
            `Unexpected argument '${positionals[1]}' for 'dsaf mcp install'. Use --cwd <dir> for project scope or --dir <path> for custom config directory.`,
            argv
          );
        }
        if (values.tag !== undefined && values.tag.trim().length === 0) {
          throw new Error("Parameter '--tag' must be a non-empty version or dist-tag.");
        }
        const results = installMcpConfig({
          agent: values.agent ?? "claude",
          scope: values.scope ?? "project",
          dir: values.dir,
          cwd: values.cwd !== undefined ? values.cwd : process.cwd(),
          pin: Boolean(values.pin),
          trackLatest: Boolean(values["track-latest"]),
          packageTag: values.tag !== undefined ? values.tag : undefined,
          dryRun: values["dry-run"],
        });
        if (values.json) {
          process.stdout.write(JSON.stringify({ schema: "dsaf-mcp-install/1", results }, null, 2) + "\n");
        } else {
          const { escCtl } = await import("./term-safe.mjs");
          for (const r of results) {
            console.log(`${r.dryRun ? "[DRY-RUN] " : ""}Configured DSAF MCP (${escCtl(r.agent)}/${escCtl(r.scope)}) -> ${escCtl(r.path)}${r.unchanged ? " (already up to date)" : ""}`);
            for (const st of r.stale || []) console.log(`Note: stale DSAF MCP entry in ${escCtl(st.path)}. ${escCtl(st.fix)}`);
          }
          if (results.some((r) => r.launch === "npx-prefix")) {
            console.log("Note: dsaf is running from npx or a temp directory, so the user-scope entry starts it through npx, with the empty directory ~/.dsaf/npx as its prefix. Install it (`npm i -g @cyberskill/dsaf`, or as a devDependency), then re-run this command to get an entry that starts the installed copy by path.");
          }
          console.log("DSAF_MCP_INSTALL_COMPLETE");
        }
        process.exit(0);
      }
      if (positionals.length > 0) {
        emitErrorJsonAndExit(2, `Unknown mcp subcommand '${positionals[0]}'. Run without arguments for stdio MCP, or 'dsaf mcp install'.`, argv);
      }
      const installOnlyFlags = [];
      if (values.agent !== undefined) installOnlyFlags.push("--agent");
      if (values.scope !== undefined) installOnlyFlags.push("--scope");
      if (values.dir !== undefined) installOnlyFlags.push("--dir");
      if (values.cwd !== undefined) installOnlyFlags.push("--cwd");
      if (values.pin) installOnlyFlags.push("--pin");
      if (values["track-latest"]) installOnlyFlags.push("--track-latest");
      if (values.tag !== undefined) installOnlyFlags.push("--tag");
      if (values["dry-run"]) installOnlyFlags.push("--dry-run");
      if (values.json) installOnlyFlags.push("--json");
      if (installOnlyFlags.length > 0) {
        emitErrorJsonAndExit(
          2,
          `Install-only flag(s) (${installOnlyFlags.join(", ")}) require the 'install' subcommand: dsaf mcp install ...`,
          argv
        );
      }
      runStdioServer();
    } catch (err) {
      const msg = (await import("./term-safe.mjs")).safeErr(err);
      const code =
        typeof err?.code === "string" && err.code.startsWith("ERR_PARSE_ARGS_")
          ? 2
          : err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError
          ? 3
          : 2;
      emitErrorJsonAndExit(code, msg, argv);
    }
  })();
}
