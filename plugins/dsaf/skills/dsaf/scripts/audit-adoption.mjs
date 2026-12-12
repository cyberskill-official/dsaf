#!/usr/bin/env node
/**
 * DSAF — Zero-Dep AST/Template Component Adoption, Prop Usage & Story Coverage Scanner.
 * Scans .jsx, .tsx, .vue, .svelte files for DS component adoption vs raw native interactive HTML
 * elements, prop frequencies, spread/inline-style/className overrides, deprecated props via
 * .dsaf/rules.json, and Mode S Storybook story coverage.
 * Zero external dependencies.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { safeErr } from "./term-safe.mjs";
import { gzipSync } from "node:zlib";
import {
  applyCentralWaivers,
  applyGateProfile,
  applyIgnores,
  assertGateProfile,
  assertWritableOutputFile,
  DEFAULT_GATE_PROFILE,
  errorExitCode,
  escMdProseCell,
  escMdProseInline,
  exitAfterStdoutFlush,
  findBalancedDelimEndSimple,
  findScriptCloseRaw,
  formatMdCodeSpan,
  isDirectCliEntry,
  loadWaivers,
  matchStarWildcard,
  offsetToLine,
  parseRuleSet,
  quotedEscLen,
  scanMarkupContexts,
  scanStaticImportsLinear,
  skipJsRegexInExpr,
  stripCommentsPreservingLines,
  waiverSnippetHash,
  writeValidatedOutputFile,
} from "./ci-report.mjs";
import {
  maskTailwindQuotedContentPreservingLines,
  scanTwTokensWithOffsets,
  splitTwTokenParts,
} from "./dsaf-hook.mjs";
import { SCOPED_DS_PACKAGE_RE, WELL_KNOWN_DS_PACKAGE_RE, analyzeDirectory, classifyDesignSystemMode, isDesignSystemLibraryName } from "./recon.mjs";
import { applyConfigRules, compileLinearGlob, ignoreMatcher, isDsafGeneratedFile, loadConfig, loadEffectiveConfig } from "./config.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const ADOPTION_VERSION = DSAF_VERSION;

const CODE_EXTS = new Set([".jsx", ".tsx", ".vue", ".svelte"]);
const RESOLVABLE_CODE_EXTS = [".tsx", ".jsx", ".ts", ".js", ".vue", ".svelte"];
const STORY_FILE_RE = /\.stories\.(?:js|jsx|ts|tsx|mdx)$/i;
const TEST_OR_FIXTURE_RE =
  /(?:\.test\.|\.spec\.|__tests__\/|__mocks__\/|__fixtures__\/|(?:^|\/)(?:tests?|specs?|fixtures?|e2e|cypress|playwright|storybook-static|_audit|_vendor|vendor|coverage)\/|\.d\.ts$)/i;

const RAW_HTML_INTERACTIVE_TAGS = new Set(["button", "input", "select", "textarea", "dialog", "table"]);
const RAW_HTML_ORDER = ["button", "input", "select", "textarea", "dialog", "table"];

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "storybook-static",
  "_audit",
  "_vendor",
  "_site",
  "src-tauri",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".vite",
  "coverage",
  "playwright-report",
  "test-results",
  "audit-output",
  "dsaf-audit-output",
  "draft",
  "__pycache__",
  ".venv",
  ".cache",
]);

const TW_NON_COLOR_BG_RE =
  /^bg-(?:none|auto|cover|contain|fixed|local|scroll|center|top|bottom|left|right|left-top|left-bottom|right-top|right-bottom|repeat(?:-x|-y|-round|-space)?|no-repeat|clip-(?:border|padding|content|text)|origin-(?:border|padding|content)|blend-[a-z0-9-]+|gradient-to-[a-z]+|linear-(?:to-[a-z]+|\d+)|radial|conic|size-[a-z0-9_[\]-]+|position-[a-z0-9_[\]-]+)$/i;
const TW_NON_COLOR_TEXT_RE =
  /^text-(?:xs|sm|base|lg|xl|[2-9]xl|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|shadow(?:-[a-z0-9-]+)?)$/i;
const TW_NON_COLOR_BORDER_RE =
  /^border-(?:0|2|4|8|px|solid|dashed|dotted|double|hidden|none|collapse|separate|spacing(?:-[xy])?-[a-z0-9_[\].-]+|t|r|b|l|x|y|s|e|(?:t|r|b|l|x|y|s|e)-(?:0|2|4|8|px))$/i;
const TW_SPACING_CORE_RE =
  /^-?(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me)-(?:\d+(?:\.\d+)?|px|auto|\[[^\]]+\]|(?:2xs|xs|sm|md|lg|xl|2xl|3xl|4xl|none|half|full|gutter|section|card)(?:-[a-z0-9-]+)?)$/i;

const BUILTIN_DS_IMPORT_PATTERNS = [
  "@/components/ui",
  "@/components/ui/*",
  "~/components/ui",
  "~/components/ui/*",
  "#/components/ui",
  "#/components/ui/*",
  "$lib/components/ui",
  "$lib/components/ui/*",
  "src/components/ui",
  "src/components/ui/*",
];

// B7(d): one definition, in recon.mjs, of which package names are a design system.
const BUILTIN_SCOPED_DS_PKG_RE = SCOPED_DS_PACKAGE_RE;
const BUILTIN_WELL_KNOWN_DS_RE = WELL_KNOWN_DS_PACKAGE_RE;

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const TIER_RANK = { floor: 0, reflex: 1, finish: 2 };

function safeReal(p) {
  try {
    return (realpathSync.native || realpathSync)(p);
  } catch {
    return null;
  }
}

function canonSimple(p) {
  return safeReal(p) || resolve(p);
}

function isCaseInsensitiveFs() {
  return process.platform === "darwin" || process.platform === "win32";
}

function normCmp(p) {
  return isCaseInsensitiveFs() ? String(p).toLowerCase() : String(p);
}

function isWithinDir(rootReal, candReal) {
  if (!rootReal || !candReal) return false;
  const rel = relative(normCmp(rootReal), normCmp(candReal));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function toPosix(p) {
  return String(p || "").replace(/\\/g, "/");
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function safeReadText(absPath, maxBytes = 1_000_000) {
  try {
    const st = statSync(absPath);
    if (!st.isFile() || (maxBytes > 0 && st.size > maxBytes)) return null;
    return readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}

function readTextWithCache(absPath, readTextOpt, maxBytes = 1_000_000) {
  if (typeof readTextOpt === "function") {
    const res = readTextOpt(absPath, maxBytes > 0 ? maxBytes : Number.MAX_SAFE_INTEGER);
    if (res !== undefined) return res;
  }
  return safeReadText(absPath, maxBytes);
}

function toPascalCase(raw) {
  const cleaned = String(raw || "")
    .replace(/\.[^.]+$/, "")
    .replace(/[^A-Za-z0-9_-]+/g, "-");
  const parts = cleaned.split(/[-_]+/).filter(Boolean);
  if (parts.length === 0) return "";
  return parts.map((p) => p[0].toUpperCase() + p.slice(1)).join("");
}

function toKebabCase(pascal) {
  return String(pascal || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .toLowerCase();
}

function kebabToCamel(prop) {
  return String(prop || "").replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function componentNameFromFile(relPath) {
  const norm = toPosix(relPath);
  const base = posix.basename(norm);
  const stem = base.replace(/\.(?:stories\.)?(?:tsx|jsx|ts|js|vue|svelte|mdx)$/i, "");
  if (stem.toLowerCase() === "index") {
    const parent = posix.basename(posix.dirname(norm));
    return parent && parent !== "." ? toPascalCase(parent) : "";
  }
  return toPascalCase(stem);
}

/** Resolve and validate optional --scope subpath inside targetRoot. */
export function resolveScopedTarget(targetPath, scope) {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    throw new Error("Target path is required.");
  }
  const absRoot = resolve(targetPath);
  if (!existsSync(absRoot)) {
    throw new Error(`Target not found: ${absRoot}`);
  }
  const stRoot = statSync(absRoot);
  if (scope === undefined || scope === null) {
    return { absRoot, scanRoot: absRoot, normScope: "", isSingleFile: stRoot.isFile() };
  }
  if (typeof scope !== "string" || !scope.trim()) {
    throw new Error("Parameter '--scope' must be a non-empty relative path.");
  }
  if (!stRoot.isDirectory()) {
    throw new Error(`Target must be a directory when --scope is specified: ${absRoot}`);
  }
  const cleanScope = scope.trim().replace(/\\/g, "/");
  const segs = cleanScope.split("/").filter(Boolean);
  if (!cleanScope.startsWith("/") && segs.length > 0 && segs.every((s) => s === ".")) {
    return { absRoot, scanRoot: absRoot, normScope: "", isSingleFile: false };
  }
  const scopedAbs = resolve(absRoot, cleanScope);
  if (!existsSync(scopedAbs) || !statSync(scopedAbs).isDirectory()) {
    throw new Error(`Audit --scope directory not found: ${scopedAbs}`);
  }
  const realRoot = canonSimple(absRoot);
  const realScoped = canonSimple(scopedAbs);
  if (!isWithinDir(realRoot, realScoped)) {
    throw new Error(`Audit --scope escapes target root: ${scope}`);
  }
  const canonicalRel = toPosix(relative(realRoot, realScoped));
  const normScope = canonicalRel && canonicalRel !== "." && canonicalRel !== ".." && !canonicalRel.startsWith("../") ? canonicalRel : "";
  return {
    absRoot,
    scanRoot: normScope ? join(absRoot, normScope) : absRoot,
    normScope,
    isSingleFile: false,
  };
}

const GLOB_MATCHER_CACHE = new Map();
function globToRegex(pattern) {
  const norm = toPosix(pattern).replace(/^\.\//, "");
  let cached = GLOB_MATCHER_CACHE.get(norm);
  if (!cached) {
    const pred = compileLinearGlob(norm, { exact: true, caseInsensitive: true });
    cached = { test: (input) => pred(toPosix(input)) };
    if (GLOB_MATCHER_CACHE.size < 2048) GLOB_MATCHER_CACHE.set(norm, cached);
  }
  return cached;
}

function isProtectedFile(absFile, protectedContexts) {
  for (const ctx of protectedContexts) {
    const rawRel = toPosix(relative(ctx.rootDir, absFile));
    const realRel = toPosix(relative(canonSimple(ctx.rootDir), canonSimple(absFile)));
    const candidates = realRel !== rawRel ? [rawRel, realRel] : [rawRel];
    for (const pat of ctx.patterns) {
      const cleanPat = toPosix(pat).replace(/^\.\//, "");
      if (!cleanPat) continue;
      for (const relFromRoot of candidates) {
        if (!relFromRoot || relFromRoot === ".." || relFromRoot.startsWith("../") || isAbsolute(relFromRoot)) continue;
        const base = posix.basename(relFromRoot);
        const relCmp = normCmp(relFromRoot);
        const patCmp = normCmp(cleanPat);
        if (relCmp === patCmp || relCmp.startsWith(`${patCmp.replace(/\/+$/, "")}/`)) return true;
        if (globToRegex(cleanPat).test(relFromRoot)) return true;
        if (!cleanPat.includes("/") && (normCmp(base) === patCmp || globToRegex(cleanPat).test(base))) return true;
      }
    }
  }
  return false;
}

function normalizeDeprecatedPropsMap(rawMap, targetMap, sourcePath) {
  if (!isPlainObject(rawMap)) {
    throw new Error(`Invalid .dsaf/rules.json in ${sourcePath}: deprecatedProps must be an object.`);
  }
  for (const [compName, propList] of Object.entries(rawMap)) {
    if (DANGEROUS_KEYS.has(compName) || !compName.trim()) continue;
    if (!Array.isArray(propList)) {
      throw new Error(`Invalid .dsaf/rules.json in ${sourcePath}: deprecatedProps['${compName}'] must be an array.`);
    }
    const existing = targetMap.get(compName) || new Map();
    for (const item of propList) {
      if (typeof item === "string" && item.trim()) {
        existing.set(item.trim(), { prop: item.trim(), replacement: null });
      } else if (isPlainObject(item) && typeof (item.prop || item.name) === "string" && (item.prop || item.name).trim()) {
        const pName = (item.prop || item.name).trim();
        const rep = typeof item.replacement === "string" && item.replacement.trim() ? item.replacement.trim() : null;
        existing.set(pName, { prop: pName, replacement: rep });
      } else {
        throw new Error(`Invalid deprecatedProps entry for '${compName}' in ${sourcePath}.`);
      }
    }
    targetMap.set(compName, existing);
  }
}

/** Discover and merge .dsaf/rules.json from scanRoot up to .git (outer-first). */
function loadRulesHierarchy(startDir, opts = {}) {
  const dirs = [];
  const seen = new Set();
  let cur = resolve(startDir);
  if (existsSync(cur) && statSync(cur).isFile()) cur = dirname(cur);
  let insideGitRepo = false;
  for (let probe = cur, i = 0; i < 14; i++, probe = dirname(probe)) {
    if (existsSync(join(probe, ".git"))) {
      insideGitRepo = true;
      break;
    }
    if (dirname(probe) === probe) break;
  }
  const boundaryReal = !insideGitRepo ? canonSimple(opts.boundaryDir || cur) : null;
  for (let i = 0; i < 14; i++) {
    const realCur = canonSimple(cur);
    if (boundaryReal && !isWithinDir(boundaryReal, realCur)) break;
    if (seen.has(normCmp(realCur))) break;
    seen.add(normCmp(realCur));
    dirs.push(cur);
    if (existsSync(join(cur, ".git"))) break;
    if (boundaryReal && normCmp(realCur) === normCmp(boundaryReal)) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  // Outer-first so root rules are always preserved and inner packages can extend.
  const ordered = dirs.reverse();
  const componentSources = [];
  const componentSourceSet = new Set();
  const deprecatedProps = new Map();
  const protectedContexts = [];
  const filesLoaded = [];

  for (const dir of ordered) {
    const dsafDir = join(dir, ".dsaf");
    const rulesFile = join(dsafDir, "rules.json");
    if (!existsSync(rulesFile)) continue;
    const dirReal = canonSimple(dir);
    try {
      const dsafLst = lstatSync(dsafDir);
      if (dsafLst.isSymbolicLink() && !isWithinDir(dirReal, safeReal(dsafDir))) {
        throw new Error(`Refusing symlinked .dsaf directory outside workspace root: ${dsafDir}`);
      }
      const rLst = lstatSync(rulesFile);
      if (rLst.isSymbolicLink() && !isWithinDir(dirReal, safeReal(rulesFile))) {
        throw new Error(`Refusing symlinked .dsaf/rules.json outside workspace root: ${rulesFile}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Refusing ")) throw err;
    }
    let rulesStat;
    try {
      rulesStat = statSync(rulesFile);
    } catch (err) {
      throw new Error(`Cannot inspect ${rulesFile}: ${safeErr(err)}`);
    }
    if (!rulesStat.isFile()) {
      throw new Error(`Refusing non-regular .dsaf/rules.json: ${rulesFile}`);
    }
    if (rulesStat.size > 2_000_000) {
      throw new Error(`Invalid .dsaf/rules.json in ${rulesFile}: exceeds 2 MB safety limit (${rulesStat.size} bytes).`);
    }
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(rulesFile, "utf8"));
    } catch (err) {
      throw new Error(`Invalid JSON in ${rulesFile}: ${safeErr(err)}`); // the parser message can quote the file's bytes
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`Invalid .dsaf/rules.json in ${rulesFile}: expected a JSON object.`);
    }
    filesLoaded.push(rulesFile);
    if (Object.prototype.hasOwnProperty.call(parsed, "componentSources")) {
      if (!Array.isArray(parsed.componentSources) || parsed.componentSources.some((x) => typeof x !== "string")) {
        throw new Error(`Invalid .dsaf/rules.json in ${rulesFile}: componentSources must be an array of strings.`);
      }
      for (const s of parsed.componentSources) {
        const trimmed = s.trim();
        if (trimmed && !componentSourceSet.has(trimmed)) {
          componentSourceSet.add(trimmed);
          componentSources.push(trimmed);
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(parsed, "deprecatedProps")) {
      normalizeDeprecatedPropsMap(parsed.deprecatedProps, deprecatedProps, rulesFile);
    }
    if (Object.prototype.hasOwnProperty.call(parsed, "protectedFiles")) {
      if (!Array.isArray(parsed.protectedFiles) || parsed.protectedFiles.some((x) => typeof x !== "string")) {
        throw new Error(`Invalid .dsaf/rules.json in ${rulesFile}: protectedFiles must be an array of strings.`);
      }
      protectedContexts.push({ rootDir: dir, patterns: parsed.protectedFiles });
    }
  }

  if (Array.isArray(opts.componentSources)) {
    for (const s of opts.componentSources) {
      if (typeof s === "string" && s.trim() && !componentSourceSet.has(s.trim())) {
        componentSourceSet.add(s.trim());
        componentSources.push(s.trim());
      }
    }
  }
  if (isPlainObject(opts.deprecatedProps)) {
    normalizeDeprecatedPropsMap(opts.deprecatedProps, deprecatedProps, "opts.deprecatedProps");
  }
  if (Array.isArray(opts.protectedFiles) && opts.protectedFiles.length > 0) {
    protectedContexts.push({ rootDir: resolve(startDir), patterns: opts.protectedFiles });
  }

  return { filesLoaded, componentSources, deprecatedProps, protectedContexts };
}

/** Safely collect workspace files under scanRoot with symlink root containment. */
function collectWorkspaceFiles(scanRoot, isSingleFile, opts = {}) {
  const cfgIgnorePred = opts.config?.ignores?.length ? ignoreMatcher(opts.config) : null;
  const fallbackBase = isSingleFile ? dirname(resolve(scanRoot)) : scanRoot;
  const cfgBaseDir = opts.config?.path ? dirname(opts.config.path) : opts.configBaseDir ? resolve(opts.configBaseDir) : fallbackBase;
  const isConfigIgnoredAbs = (absPath) => {
    if (!cfgIgnorePred || !absPath) return false;
    const relCfg = toPosix(relative(cfgBaseDir, absPath));
    return Boolean(relCfg && relCfg !== ".." && !relCfg.startsWith("../") && !isAbsolute(relCfg) && cfgIgnorePred(relCfg));
  };

  if (isSingleFile) {
    const absFile = resolve(scanRoot);
    if (isConfigIgnoredAbs(absFile)) return [];
    const parentReal = canonSimple(dirname(absFile));
    const fileReal = safeReal(absFile);
    if (!fileReal || !isWithinDir(parentReal, fileReal)) return [];
    const base = posix.basename(toPosix(absFile));
    return [{ abs: absFile, rel: base }];
  }

  const rootReal = canonSimple(scanRoot);
  if (Array.isArray(opts.precollectedFiles)) {
    const visitedFiles = new Set();
    const files = [];
    const symFiles = [];
    for (const item of opts.precollectedFiles) {
      const abs = typeof item === "string" ? resolve(scanRoot, item) : item?.abs || item?.full;
      if (!abs) continue;
      const relRaw = relative(scanRoot, abs);
      if (!relRaw || relRaw === "." || relRaw === ".." || relRaw.startsWith(`..${sep}`) || isAbsolute(relRaw)) continue;
      const rel = toPosix(relRaw);
      const dirSegs = rel.split("/").slice(0, -1);
      if (dirSegs.some((seg) => SKIP_DIRS.has(seg))) continue;
      if (dirSegs.some((seg) => seg.startsWith(".") && seg !== ".storybook")) continue;
      const realFile = (typeof item === "object" && item?.real) || safeReal(abs);
      if (!realFile || !isWithinDir(rootReal, realFile)) continue;
      if (isConfigIgnoredAbs(abs) || isConfigIgnoredAbs(realFile)) continue;
      const realRel = toPosix(relative(rootReal, realFile));
      if (realRel.split("/").slice(0, -1).some((seg) => SKIP_DIRS.has(seg))) continue;
      const fKey = normCmp(realFile);
      const isSym =
        typeof item === "object" && typeof item?.isSymlink === "boolean"
          ? item.isSymlink
          : normCmp(rel) !== normCmp(realRel);
      if (isSym) {
        symFiles.push({ abs, rel, fKey });
      } else if (!visitedFiles.has(fKey)) {
        visitedFiles.add(fKey);
        files.push({ abs, rel });
      }
    }
    for (const sf of symFiles.sort((a, b) => a.rel.localeCompare(b.rel, "en"))) {
      if (visitedFiles.has(sf.fKey)) continue;
      visitedFiles.add(sf.fKey);
      files.push({ abs: sf.abs, rel: sf.rel });
    }
    return files.sort((a, b) => a.rel.localeCompare(b.rel, "en"));
  }

  const visitedDirs = new Set();
  const visitedFiles = new Set();
  const files = [];
  const symFiles = [];
  const queue = [{ dir: scanRoot }];
  const symQueue = [];

  while (queue.length > 0 || symQueue.length > 0) {
    const { dir } = queue.length > 0 ? queue.shift() : symQueue.shift();
    const realDir = safeReal(dir);
    if (!isWithinDir(rootReal, realDir)) continue;
    const dirKey = normCmp(realDir);
    if (visitedDirs.has(dirKey)) continue;
    visitedDirs.add(dirKey);

    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const isSym = entry.isSymbolicLink();
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      let resolvedEntry = null;
      if (isSym) {
        resolvedEntry = safeReal(full);
        if (!isWithinDir(rootReal, resolvedEntry)) continue;
        try {
          const st = statSync(full);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
      }
      if (isDir) {
        if (entry.name.startsWith(".") && entry.name !== ".storybook") continue;
        const realEntryDir = resolvedEntry || safeReal(full);
        if (!isWithinDir(rootReal, realEntryDir)) continue;
        const realDirRel = toPosix(relative(rootReal, realEntryDir));
        if (realDirRel.split("/").some((seg) => SKIP_DIRS.has(seg))) continue;
        if (isSym) symQueue.push({ dir: full });
        else queue.push({ dir: full });
        continue;
      }
      if (!isFile) continue;
      const realFile = resolvedEntry || safeReal(full);
      if (!isWithinDir(rootReal, realFile)) continue;
      if (isConfigIgnoredAbs(full) || isConfigIgnoredAbs(realFile)) continue;
      if (isDsafGeneratedFile(full)) continue; // DSAF's own report or artifact is not project content
      const realRel = toPosix(relative(rootReal, realFile));
      if (realRel.split("/").slice(0, -1).some((seg) => SKIP_DIRS.has(seg))) continue;
      const rel = toPosix(relative(scanRoot, full));
      const fKey = normCmp(realFile);
      if (isSym) {
        symFiles.push({ abs: full, rel, fKey });
      } else if (!visitedFiles.has(fKey)) {
        visitedFiles.add(fKey);
        files.push({ abs: full, rel });
      }
    }
  }
  for (const sf of symFiles.sort((a, b) => a.rel.localeCompare(b.rel, "en"))) {
    if (visitedFiles.has(sf.fKey)) continue;
    visitedFiles.add(sf.fKey);
    files.push({ abs: sf.abs, rel: sf.rel });
  }
  return files.sort((a, b) => a.rel.localeCompare(b.rel, "en"));
}

function discoverPackagesMetadata(allFiles, readTextOpt = null) {
  const pkgFiles = allFiles.filter((f) => f.rel === "package.json" || /^packages\/[^/]+\/package\.json$/i.test(f.rel) || /^(?:libs|modules|apps)\/[^/]+\/package\.json$/i.test(f.rel));
  const dsPackageNames = new Set();
  const dsPackageDirs = new Set();
  const pkgByDir = new Map();

  for (const pf of pkgFiles) {
    const raw = readTextWithCache(pf.abs, readTextOpt, 256_000);
    if (!raw) continue;
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isPlainObject(data)) continue;
    const pkgDir = posix.dirname(pf.rel);
    const name = typeof data.name === "string" ? data.name.trim() : "";
    const deps = { ...(isPlainObject(data.dependencies) ? data.dependencies : {}), ...(isPlainObject(data.devDependencies) ? data.devDependencies : {}) };
    const hasAppDep = Boolean(deps.next || deps.nuxt || deps["@sveltejs/kit"] || deps.astro || deps["react-router"]);
    const hasDsKeywords =
      Array.isArray(data.keywords) && data.keywords.some((kw) => /design[-_\s]?system|design[-_\s]?tokens|ui[-_\s]?kit|components/i.test(String(kw)));
    const hasExports = Boolean(data.exports || data.main || data.module);
    const dirBase = pkgDir === "." ? "" : posix.basename(pkgDir);
    const dirLooksDs = /^(?:ui|design[-_]?system|ds|components|primitives|ui-kit)$/i.test(dirBase);
    const nameLooksDs = isDesignSystemLibraryName(name);
    const isDsPkg = Boolean(
      (hasDsKeywords || dirLooksDs || nameLooksDs) && !hasAppDep
    ) || Boolean(pkgDir.startsWith("packages/") && hasExports && !hasAppDep && !/^(?:web|app|client|admin|docs|site)$/i.test(dirBase));

    pkgByDir.set(pkgDir, { pkgDir, name, hasExports, hasDsKeywords, hasAppDep, isDsPkg });
    if (isDsPkg) {
      if (name) dsPackageNames.add(name);
      if (pkgDir !== ".") dsPackageDirs.add(pkgDir);
    }
  }
  return { dsPackageNames, dsPackageDirs, pkgByDir };
}

function matchImportSourcePattern(spec, pattern) {
  const src = String(spec || "").trim();
  const p = String(pattern || "").trim();
  if (!src || !p) return false;
  if (p.endsWith("/*")) {
    const base = p.slice(0, -2);
    return src === base || src.startsWith(`${base}/`);
  }
  if (p.includes("*")) {
    return matchStarWildcard(p, src);
  }
  return src === p || src.startsWith(p.endsWith("/") ? p : `${p}/`);
}

function resolveImportToRelPath(fromAbs, spec, scanRoot, existingRelSet) {
  const s = String(spec || "").trim();
  if (!s) return null;
  const candidates = [];
  if (s.startsWith("./") || s.startsWith("../")) {
    const absCand = resolve(dirname(fromAbs), s);
    const realCand = safeReal(absCand) || absCand;
    const realRoot = canonSimple(scanRoot);
    if (!isWithinDir(realRoot, realCand)) return null;
    candidates.push(toPosix(relative(scanRoot, absCand)));
  } else if (s.startsWith("@/") || s.startsWith("~/") || s.startsWith("#/")) {
    const sub = s.slice(2);
    candidates.push(sub, `src/${sub}`);
  } else if (s.startsWith("$lib/")) {
    const sub = s.slice(5);
    candidates.push(`src/lib/${sub}`, `lib/${sub}`);
  } else if (/^(?:src|packages|components)\//.test(s)) {
    candidates.push(s);
  } else {
    return null;
  }

  for (const base of candidates) {
    const clean = posix.normalize(base).replace(/^\.\//, "");
    if (existingRelSet.has(clean)) return clean;
    for (const ext of RESOLVABLE_CODE_EXTS) {
      if (existingRelSet.has(`${clean}${ext}`)) return `${clean}${ext}`;
    }
    for (const ext of RESOLVABLE_CODE_EXTS) {
      if (existingRelSet.has(`${clean}/index${ext}`)) return `${clean}/index${ext}`;
    }
  }
  return null;
}

/** Extract JS/TS script text slices from a file (handles .jsx/.tsx directly and <script> in .vue/.svelte). */
function extractScriptSlices(cleanComments, ext, markupCtx) {
  if (ext === ".jsx" || ext === ".tsx" || ext === ".js" || ext === ".ts" || ext === ".mdx") {
    return [{ text: cleanComments, baseOffset: 0, allowJsx: ext === ".jsx" || ext === ".tsx" || ext === ".mdx" }];
  }
  const slices = [];
  for (const t of markupCtx.openTags) {
    if (t.selfClosing || t.rawTag.toLowerCase() !== "script") continue;
    const allowScriptJsx = /\blang\s*=\s*["'](?:jsx|tsx)["']/i.test(cleanComments.slice(t.start, t.end));
    const closeInfo = findScriptCloseRaw(cleanComments, t.end, allowScriptJsx);
    const bodyEnd = closeInfo ? closeInfo.closeStart : cleanComments.length;
    if (bodyEnd > t.end) {
      slices.push({ text: cleanComments.slice(t.end, bodyEnd), baseOffset: t.end, allowJsx: allowScriptJsx });
    }
  }
  return slices;
}

function parseImportClause(specStr) {
  const named = [];
  let defaultName = null;
  let namespaceName = null;
  const braceM = /\{([^}]*)\}/.exec(specStr);
  if (braceM) {
    for (const item of braceM[1].split(",")) {
      const clean = item.trim();
      if (!clean || /^type\s+/.test(clean)) continue;
      const asM = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(clean);
      if (asM) {
        named.push({ imported: asM[1], local: asM[2] });
      } else if (/^[A-Za-z_$][\w$]*$/.test(clean)) {
        named.push({ imported: clean, local: clean });
      }
    }
  }
  const withoutBraces = specStr.replace(/\{[^}]*\}/g, "");
  const nsM = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(withoutBraces);
  if (nsM) namespaceName = nsM[1];
  const defPart = withoutBraces.replace(/\*\s+as\s+[A-Za-z_$][\w$]*/g, "").replace(/,/g, "").trim();
  if (defPart && /^[A-Za-z_$][\w$]*$/.test(defPart)) {
    defaultName = defPart;
  }
  return { defaultName, namespaceName, named };
}

/** Parse static ES/CJS imports from a script slice, ignoring strings/comments/prose. */
function parseScriptImports(cleanComments, ext, markupCtx) {
  const imports = [];
  const isBlockedPos = (absIdx) =>
    markupCtx.proseSpans.some(([a, b]) => absIdx >= a && absIdx < b) ||
    markupCtx.jsStringSpans.some(([a, b]) => absIdx >= a && absIdx < b);

  const slices = extractScriptSlices(cleanComments, ext, markupCtx);
  for (const sl of slices) {
    const s = sl.text;
    for (const hit of scanStaticImportsLinear(s, { allowSideEffect: false })) {
      const absIdx = sl.baseOffset + hit.index;
      if (isBlockedPos(absIdx)) continue;
      if (!hit.clause) continue;
      imports.push({ source: hit.source, ...parseImportClause(hit.clause) });
    }
    const cjsRe = /(?:^|[;\r\n}])[ \t]*(?:const|let|var)\s+(\{[^}\n;]*\}|[A-Za-z_$][\w$]*)\s*=\s*require\(\s*["']([^"'\n]+)["']\s*\)/g;
    for (const m of s.matchAll(cjsRe)) {
      const absIdx = sl.baseOffset + m.index;
      if (isBlockedPos(absIdx)) continue;
      imports.push({ source: m[2].trim(), ...parseImportClause(m[1].trim()) });
    }
  }
  return imports;
}

/** Extract exported component symbols from a component module or SFC. */
function extractExportedComponentsFromFile(raw, relPath, cleanComments, markupCtx) {
  const ext = extname(relPath).toLowerCase();
  if (ext === ".vue" || ext === ".svelte") {
    const name = componentNameFromFile(relPath);
    return name ? [{ name, relPath, isBarrelOnly: false }] : [];
  }

  const isBlocked = (idx) =>
    markupCtx.proseSpans.some(([a, b]) => idx >= a && idx < b) ||
    markupCtx.jsStringSpans.some(([a, b]) => idx >= a && idx < b);

  const names = new Set();
  const reExports = [];

  for (const m of cleanComments.matchAll(/(?:^|[;\r\n}])[ \t]*export\s+(?:async\s+)?function\s+([A-Z][A-Za-z0-9_$]*)\s*(?:<|\()/g)) {
    if (!isBlocked(m.index)) names.add(m[1]);
  }
  for (const m of cleanComments.matchAll(/(?:^|[;\r\n}])[ \t]*export\s+(?:const|let|var)\s+([A-Z][A-Za-z0-9_$]*)\s*(?::[^=\n]+)?=\s*([^\n;]+)/g)) {
    if (isBlocked(m.index)) continue;
    const id = m[1];
    const rhs = m[2].trim();
    if (/^[A-Z0-9_]+$/.test(id)) continue;
    if (/^(?:cva|tv|createContext|keyframes|styled\s*\.\s*create|stylex\.create)\b/.test(rhs)) continue;
    names.add(id);
  }
  for (const m of cleanComments.matchAll(/(?:^|[;\r\n}])[ \t]*export\s+class\s+([A-Z][A-Za-z0-9_$]*)\b/g)) {
    if (!isBlocked(m.index)) names.add(m[1]);
  }
  for (const m of cleanComments.matchAll(/(?:^|[;\r\n}])[ \t]*export\s+default\s+(?:async\s+)?function\s*([A-Z][A-Za-z0-9_$]*)?/g)) {
    if (isBlocked(m.index)) continue;
    const defName = m[1] || componentNameFromFile(relPath);
    if (defName && /^[A-Z]/.test(defName)) names.add(defName);
  }
  for (const m of cleanComments.matchAll(/(?:^|[;\r\n}])[ \t]*export\s+default\s+(?:(?:React\.)?(?:memo|forwardRef)\s*\(\s*)?([A-Z][A-Za-z0-9_$]*)/g)) {
    if (isBlocked(m.index)) continue;
    if (!/^[A-Z0-9_]+$/.test(m[1])) names.add(m[1]);
  }
  if (/(?:^|[;\r\n}])[ \t]*export\s+default\s*\(/.test(cleanComments)) {
    const defName = componentNameFromFile(relPath);
    if (defName) names.add(defName);
  }

  let namedExpScanUntil = 0;
  for (const m of cleanComments.matchAll(/(?:^|[;\r\n}])[ \t]*export\s+(?!type\b)\{/g)) {
    if (m.index < namedExpScanUntil) continue;
    const openBrace = m.index + m[0].length - 1;
    const closeBrace = cleanComments.indexOf("}", openBrace + 1);
    if (closeBrace === -1) break;
    if (isBlocked(m.index)) continue;
    namedExpScanUntil = closeBrace + 1;
    const insideBraces = cleanComments.slice(openBrace + 1, closeBrace);
    let p = closeBrace + 1;
    while (p < cleanComments.length && /\s/.test(cleanComments[p])) p++;
    let fromSpec = null;
    if (cleanComments.startsWith("from", p) && /\s/.test(cleanComments[p + 4] || "")) {
      let qPos = p + 4;
      while (qPos < cleanComments.length && /\s/.test(cleanComments[qPos])) qPos++;
      const qt = cleanComments[qPos];
      if (qt === '"' || qt === "'") {
        const endQ = cleanComments.indexOf(qt, qPos + 1);
        const nlIdx = cleanComments.indexOf("\n", qPos + 1);
        if (endQ !== -1 && (nlIdx === -1 || endQ < nlIdx)) {
          fromSpec = cleanComments.slice(qPos + 1, endQ).trim();
          namedExpScanUntil = endQ + 1;
        }
      }
    }
    const items = insideBraces.split(",");
    for (const item of items) {
      const clean = item.trim();
      if (!clean || /^type\s+/.test(clean)) continue;
      const asM = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(clean);
      const orig = asM ? asM[1] : clean;
      const exp = asM ? asM[2] : clean;
      if (exp === "default") {
        const defName = orig !== "default" && /^[A-Z]/.test(orig) ? orig : componentNameFromFile(relPath);
        if (defName && !fromSpec) names.add(defName);
        else if (defName && fromSpec) reExports.push({ exported: defName, imported: orig, fromSpec });
        continue;
      }
      if (!/^[A-Z][A-Za-z0-9_$]*$/.test(exp) || /^[A-Z0-9_]+$/.test(exp)) continue;
      if (fromSpec) reExports.push({ exported: exp, imported: orig, fromSpec });
      else names.add(exp);
    }
  }
  for (const m of cleanComments.matchAll(/(?:^|[;\r\n}])[ \t]*export\s+\*\s+from\s+["']([^"'\n]+)["']/g)) {
    if (!isBlocked(m.index)) reExports.push({ exported: "*", imported: "*", fromSpec: m[1].trim() });
  }

  const isIndexFile = /^index\.[jt]sx?$/i.test(posix.basename(relPath));
  const isBarrelOnly = isIndexFile && names.size === 0 && reExports.length > 0;
  return {
    names: [...names].filter((n) => !/(?:Props|Context|Provider|Options|Config|State|Schema)$/.test(n) || names.size === 1),
    reExports,
    isBarrelOnly,
  };
}

/** Extract string literals and template quasis from a JS expression (for dynamic className helpers). */
function extractStringLiteralsFromExpr(expr) {
  const s = String(expr || "");
  const out = [];
  let i = 0;
  let lastSig = "";
  while (i < s.length) {
    const ch = s[i];
    if (ch === "/" && s[i + 1] === "/") {
      const nl = s.indexOf("\n", i + 2);
      i = nl === -1 ? s.length : nl + 1;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const ce = s.indexOf("*/", i + 2);
      i = ce === -1 ? s.length : ce + 2;
      continue;
    }
    const reEnd = skipJsRegexInExpr(s, i, lastSig, 0);
    if (reEnd !== -1 && reEnd <= s.length) {
      i = reEnd;
      lastSig = "/";
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let buf = "";
      while (j < s.length && s[j] !== ch && s[j] !== "\n") {
        if (s[j] === "\\" && j + 1 < s.length) {
          buf += s[j + 1];
          j += quotedEscLen(s, j, s.length);
          continue;
        }
        buf += s[j++];
      }
      out.push(buf);
      i = j + 1;
      lastSig = ch;
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      let buf = "";
      while (j < s.length && s[j] !== "`") {
        if (s[j] === "\\" && j + 1 < s.length) {
          buf += s[j + 1];
          j += quotedEscLen(s, j, s.length);
          continue;
        }
        if (s[j] === "$" && s[j + 1] === "{") {
          out.push(buf);
          buf = "";
          const endB = findBalancedDelimEndSimple(s, j + 1, "{", "}", true);
          if (endB === -1) break;
          out.push(...extractStringLiteralsFromExpr(s.slice(j + 2, endB)));
          j = endB + 1;
          continue;
        }
        buf += s[j++];
      }
      out.push(buf);
      i = j + 1;
      lastSig = "`";
      continue;
    }
    if (!/\s/.test(ch)) lastSig = ch;
    i++;
  }
  return out;
}

/** A file nested past the scanner limit is reported as failed by the hook phase; adoption just skips it. */
function cleanAndMarkupOrNull(raw, opts) {
  try {
    const cleanComments = stripCommentsPreservingLines(raw, opts);
    return { cleanComments, markupCtx: scanMarkupContexts(cleanComments, opts) };
  } catch (err) {
    if (err?.code !== "DSAF_TOO_DEEP") throw err;
    return null;
  }
}

/** Deterministic attribute/prop extractor for an open tag parsed by scanMarkupContexts. */
function extractTagAttributes(src, tagObj, allowJsx, isSvelte) {
  const attrs = [];
  const limit = tagObj.selfClosing && src[tagObj.end - 2] === "/" ? tagObj.end - 2 : tagObj.end - 1;
  let p = tagObj.attrStart;

  while (p < limit) {
    while (p < limit && /\s/.test(src[p])) p++;
    if (p >= limit) break;
    if (src[p] === "/") {
      p++;
      continue;
    }
    if (src[p] === "{") {
      const closeB = findBalancedDelimEndSimple(src, p, "{", "}", allowJsx);
      if (closeB === -1 || closeB >= limit) break;
      const inner = src.slice(p + 1, closeB).trim();
      if (inner.startsWith("...")) {
        attrs.push({ kind: "spread", expr: inner, offset: p });
      } else if (isSvelte && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(inner)) {
        attrs.push({ kind: "prop", rawName: inner, hasValue: true, valueKind: "expr", valueText: inner, offset: p });
      }
      p = closeB + 1;
      continue;
    }

    const nameStart = p;
    while (p < limit && !/[\s=/>{]/.test(src[p])) p++;
    if (p === nameStart) {
      p++;
      continue;
    }
    const rawName = src.slice(nameStart, p);
    while (p < limit && /\s/.test(src[p])) p++;
    if (p < limit && src[p] === "=") {
      p++;
      while (p < limit && /\s/.test(src[p])) p++;
      if (p >= limit) break;
      if (src[p] === '"' || src[p] === "'") {
        const q = src[p];
        const valStart = p + 1;
        let qEnd = valStart;
        while (qEnd < limit && src[qEnd] !== q) qEnd++;
        attrs.push({
          kind: "prop",
          rawName,
          hasValue: true,
          valueKind: "string",
          valueText: src.slice(valStart, qEnd),
          valueOffset: valStart,
          offset: nameStart,
        });
        p = qEnd < limit ? qEnd + 1 : limit;
      } else if (src[p] === "{") {
        const closeB = findBalancedDelimEndSimple(src, p, "{", "}", allowJsx);
        if (closeB === -1 || closeB >= limit) break;
        attrs.push({
          kind: "prop",
          rawName,
          hasValue: true,
          valueKind: "expr",
          valueText: src.slice(p + 1, closeB),
          valueOffset: p + 1,
          offset: nameStart,
        });
        p = closeB + 1;
      } else {
        const uStart = p;
        while (p < limit && !/[\s>]/.test(src[p])) p++;
        attrs.push({
          kind: "prop",
          rawName,
          hasValue: true,
          valueKind: "unquoted",
          valueText: src.slice(uStart, p),
          valueOffset: uStart,
          offset: nameStart,
        });
      }
    } else {
      attrs.push({ kind: "prop", rawName, hasValue: false, valueKind: "boolean", valueText: "", offset: nameStart });
    }
  }
  return attrs;
}

function isColorUtilityCore(core) {
  const c = String(core || "");
  const m = /^(bg|text|border)(?:-[^\s/]+)?(?:\/[^\s]+)?$/i.exec(c);
  if (!m) return false;
  const fam = m[1].toLowerCase();
  if (fam === "bg") return !TW_NON_COLOR_BG_RE.test(c) && /^bg-/i.test(c);
  if (fam === "text") {
    if (TW_NON_COLOR_TEXT_RE.test(c)) return false;
    if (/^text-\[\s*-?\d+(?:\.\d+)?(?:px|rem|em|ch|vw|vh|%)\s*\]$/i.test(c)) return false;
    return /^text-/i.test(c);
  }
  return !TW_NON_COLOR_BORDER_RE.test(c) && /^border-/i.test(c);
}

function isColorOrSpacingUtility(tok) {
  const parts = splitTwTokenParts(tok);
  if (!parts.valid) return false;
  return isColorUtilityCore(parts.core) || TW_SPACING_CORE_RE.test(parts.core);
}

function findMatchingClassOverrideTokens(rawStrings) {
  const hits = [];
  for (const s of rawStrings) {
    if (!s || typeof s !== "string") continue;
    const masked = maskTailwindQuotedContentPreservingLines(s, "j", false, { preserveBracketQuotes: true });
    for (const { tok } of scanTwTokensWithOffsets(masked)) {
      const cleanTok = tok.replace(/\u001f/g, " ");
      if (isColorOrSpacingUtility(cleanTok)) hits.push(cleanTok);
    }
  }
  return hits;
}

function normalizePropForCensus(rawName, ext) {
  const r = String(rawName || "");
  if (!r) return { propName: null, isSpread: false, isInlineStyle: false, isClassAttr: false, svelteClassToken: null };
  if (ext === ".vue") {
    if (r === "v-bind") return { propName: null, isSpread: true, isInlineStyle: false, isClassAttr: false, svelteClassToken: null };
    if (/^(?:@|v-on:|#|v-slot|v-if$|v-else|v-for$|v-show$|v-cloak$|v-pre$|v-once$)/.test(r)) {
      return { propName: null, isSpread: false, isInlineStyle: false, isClassAttr: false, svelteClassToken: null };
    }
    if (r === ":style" || r === "v-bind:style" || r === "style") {
      return { propName: "style", isSpread: false, isInlineStyle: true, isClassAttr: false, svelteClassToken: null };
    }
    if (r === ":class" || r === "v-bind:class" || r === "class") {
      return { propName: "class", isSpread: false, isInlineStyle: false, isClassAttr: true, svelteClassToken: null };
    }
    if (r.startsWith(":")) return { propName: r.slice(1).split(".")[0], isSpread: false, isInlineStyle: false, isClassAttr: false, svelteClassToken: null };
    if (r.startsWith("v-bind:")) return { propName: r.slice(7).split(".")[0], isSpread: false, isInlineStyle: false, isClassAttr: false, svelteClassToken: null };
    if (r === "v-model") return { propName: "modelValue", isSpread: false, isInlineStyle: false, isClassAttr: false, svelteClassToken: null };
    if (r.startsWith("v-model:")) return { propName: r.slice(8).split(".")[0], isSpread: false, isInlineStyle: false, isClassAttr: false, svelteClassToken: null };
  }
  if (ext === ".svelte") {
    if (/^(?:on:|use:|transition:|in:|out:|animate:|let:)/.test(r)) {
      return { propName: null, isSpread: false, isInlineStyle: false, isClassAttr: false, svelteClassToken: null };
    }
    if (r.startsWith("style:")) return { propName: "style", isSpread: false, isInlineStyle: true, isClassAttr: false, svelteClassToken: null };
    if (r.startsWith("class:")) {
      return { propName: "class", isSpread: false, isInlineStyle: false, isClassAttr: false, svelteClassToken: r.slice(6).split("|")[0] };
    }
    if (r.startsWith("bind:")) return { propName: r.slice(5).split("|")[0], isSpread: false, isInlineStyle: false, isClassAttr: false, svelteClassToken: null };
  }
  if (r === "style") return { propName: "style", isSpread: false, isInlineStyle: true, isClassAttr: false, svelteClassToken: null };
  if (r === "className" || r === "class") return { propName: r, isSpread: false, isInlineStyle: false, isClassAttr: true, svelteClassToken: null };
  return { propName: r, isSpread: false, isInlineStyle: false, isClassAttr: false, svelteClassToken: null };
}

function isNonEmptyStyleValue(attr, ext) {
  if (ext === ".svelte" && attr.rawName.startsWith("style:")) return true;
  if (!attr.hasValue) return false;
  const trimmed = String(attr.valueText || "").trim();
  if (!trimmed) return false;
  if (attr.valueKind === "expr") {
    const inner = trimmed.replace(/^\{|\}$/g, "").trim();
    if (!inner || trimmed === "{}" || trimmed === "undefined" || trimmed === "null" || trimmed === "false") return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Wrapper-aware adoption (informational, one level deep, TSX/JSX only).
// A local component is a design-system wrapper when the JSX it returns has a design-system component at its root
// (after transparent wrappers such as fragments, providers, Suspense or a tooltip with exactly one element child),
// and a raw wrapper when that root is a native element with a design-system equivalent. Every return branch must
// agree (null/false/undefined branches are ignored); anything else is "neither" or, when it is close, "unresolved".
// ---------------------------------------------------------------------------

const WRAPPER_CODE_EXTS = new Set([".tsx", ".jsx"]);
const WRAPPER_CONTROL_WORDS = new Set(["if", "for", "while", "switch", "catch", "with"]);
const WRAPPER_BLOCK_WORDS = new Set(["else", "try", "finally", "do", "catch"]);
const WRAPPER_MAX_REEXPORT_HOPS = 4;

function isTransparentWrapperTag(name) {
  if (name === "") return true; // <>...</>
  if (/^(?:React\.)?(?:Fragment|Suspense|StrictMode)$/.test(name)) return true;
  if (/(?:^|\.)(?:[A-Za-z0-9_$]*Provider|ErrorBoundary)$/.test(name)) return true;
  return /^(?:Tooltip|TooltipTrigger|Tooltip\.Root|Tooltip\.Trigger)$/.test(name);
}

/** Mask of non-code spans: 1 = JS string, 2 = JSX open tag, 3 = JSX text. */
function buildWrapperScanMask(src, markupCtx) {
  const mask = new Uint8Array(src.length);
  for (const [a, b] of markupCtx.jsStringSpans) mask.fill(1, a, b);
  for (const [a, b] of markupCtx.proseSpans) mask.fill(3, a, b);
  const tagAt = new Map();
  for (const t of markupCtx.openTags) {
    if (t.end > t.start) mask.fill(2, t.start, t.end);
    tagAt.set(t.start, t);
  }
  return { src, mask, tagAt };
}

function wsSkip(ctx, p) {
  while (p < ctx.src.length && /\s/.test(ctx.src[p])) p++;
  return p;
}

/** Index of the delimiter closing the one at openIdx, counting only unmasked code. -1 when unbalanced. */
function wrapperMatchDelim(ctx, openIdx, open, close) {
  const { src, mask, tagAt } = ctx;
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (mask[i] === 2) {
      const t = tagAt.get(i);
      if (t) i = t.end - 1;
      continue;
    }
    if (mask[i]) continue;
    const ch = src[i];
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Skip a TS generic argument list starting at '<'. Returns the index after '>' or -1. */
function wrapperSkipGeneric(src, p) {
  let depth = 0;
  for (let i = p; i < src.length && i < p + 400; i++) {
    if (src[i] === "<") depth++;
    else if (src[i] === ">" && src[i - 1] !== "=") {
      depth--;
      if (depth === 0) return i + 1;
    } else if (src[i] === ";") return -1;
  }
  return -1;
}

/** Extent and direct children of a JSX element whose open tag is `tag`. */
function wrapperElementInfo(ctx, tag) {
  if (tag.selfClosing) return { end: tag.end, children: [], hasText: false, hasExpr: false };
  const { src, mask, tagAt } = ctx;
  let depth = 1;
  const children = [];
  let hasText = false;
  let hasExpr = false;
  let i = tag.end;
  while (i < src.length) {
    const m = mask[i];
    if (m === 2) {
      const t = tagAt.get(i);
      if (!t) {
        i++;
        continue;
      }
      if (depth === 1) children.push(t);
      if (!t.selfClosing) depth++;
      i = t.end;
      continue;
    }
    if (m) {
      if (depth === 1 && /\S/.test(src[i])) hasText = true;
      i++;
      continue;
    }
    const ch = src[i];
    if (ch === "{") {
      const e = wrapperMatchDelim(ctx, i, "{", "}");
      if (e === -1) return null;
      if (depth === 1 && /\S/.test(src.slice(i + 1, e))) hasExpr = true;
      i = e + 1;
      continue;
    }
    if (ch === "<" && src[i + 1] === "/") {
      const gt = src.indexOf(">", i);
      if (gt === -1) return null;
      depth--;
      i = gt + 1;
      if (depth === 0) return { end: i, children, hasText, hasExpr };
      continue;
    }
    if (depth === 1 && /\S/.test(ch)) hasText = true;
    i++;
  }
  return null;
}

/**
 * Parse a returned expression at p into branches: a JSX element, a nullish literal, or a ternary of those.
 * Returns { branches: [{ tag } | { nullish: true }], end } or null when the expression is not one of these shapes.
 */
function wrapperParseBranches(ctx, p, depth = 0) {
  if (depth > 8) return null;
  const { src, mask, tagAt } = ctx;
  const start = wsSkip(ctx, p);
  let q = start;
  let parens = 0;
  while (src[q] === "(" && !mask[q]) {
    parens++;
    q = wsSkip(ctx, q + 1);
  }
  const closeParens = (pos) => {
    let r = pos;
    for (let k = 0; k < parens; k++) {
      r = wsSkip(ctx, r);
      if (src[r] !== ")") return -1;
      r++;
    }
    return r;
  };
  if (src[q] === "<" && tagAt.has(q)) {
    const tag = tagAt.get(q);
    const info = wrapperElementInfo(ctx, tag);
    if (!info) return null;
    const end = closeParens(info.end);
    if (end === -1) return null;
    if (tag.rawTag === "" && info.children.length === 0 && !info.hasText && !info.hasExpr) return { branches: [{ nullish: true }], end };
    return { branches: [{ tag }], end };
  }
  const lit = /^(?:null|false|undefined)(?![\w$])/.exec(src.slice(q, q + 10));
  if (lit) {
    const end = closeParens(q + lit[0].length);
    if (end === -1) return null;
    return { branches: [{ nullish: true }], end };
  }
  // Ternary: <cond> ? <branch> : <branch>
  for (const from of parens > 0 ? [q, start] : [start]) {
    let d = 0;
    let qm = -1;
    for (let i = from; i < src.length && i < from + 600; i++) {
      const m = mask[i];
      if (m === 2) break;
      if (m) continue;
      const ch = src[i];
      if (ch === "(" || ch === "[" || ch === "{") d++;
      else if (ch === ")" || ch === "]" || ch === "}") {
        d--;
        if (d < 0) break;
      } else if (d === 0 && ch === ";") break;
      else if (d === 0 && ch === "?" && src[i + 1] !== "." && src[i + 1] !== "?" && src[i - 1] !== "?") {
        qm = i;
        break;
      }
    }
    if (qm === -1) continue;
    const cons = wrapperParseBranches(ctx, qm + 1, depth + 1);
    if (!cons) continue;
    const colon = wsSkip(ctx, cons.end);
    if (src[colon] !== ":") continue;
    const alt = wrapperParseBranches(ctx, colon + 1, depth + 1);
    if (!alt) continue;
    if (from === q) {
      const end = closeParens(alt.end);
      if (end === -1) continue;
      return { branches: [...cons.branches, ...alt.branches], end };
    }
    return { branches: [...cons.branches, ...alt.branches], end: alt.end };
  }
  return null;
}

/** Positions of `return` statements that belong to the function body [start, end) itself, not to nested functions. */
function wrapperTopLevelReturns(ctx, start, end) {
  const { src, mask, tagAt } = ctx;
  const out = [];
  const braceStack = [];
  const parenStack = [];
  let prevSig = "{";
  let prevWord = "";
  let lastParenOpen = -1;
  const wordBefore = (idx) => {
    let k = idx - 1;
    while (k >= 0 && /\s/.test(src[k])) k--;
    let j = k;
    while (j >= 0 && /[\w$]/.test(src[j])) j--;
    return src.slice(j + 1, k + 1);
  };
  const classifyBrace = () => {
    if (prevSig === "=>") return "fn";
    if (prevSig === ")") return WRAPPER_CONTROL_WORDS.has(wordBefore(lastParenOpen)) ? "block" : "fn";
    if (prevSig === "word" && WRAPPER_BLOCK_WORDS.has(prevWord)) return "block";
    if (prevSig === "{" || prevSig === "}" || prevSig === ";") return "block";
    return "obj";
  };
  let i = start;
  while (i < end) {
    const m = mask[i];
    if (m === 2) {
      const t = tagAt.get(i);
      i = t ? t.end : i + 1;
      prevSig = ">";
      continue;
    }
    if (m) {
      prevSig = m === 1 ? '"' : "text";
      i++;
      continue;
    }
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < end && /[\w$]/.test(src[j])) j++;
      const w = src.slice(i, j);
      if (w === "return" && src[i - 1] !== "." && braceStack.every((k) => k === "block")) out.push(i);
      prevSig = "word";
      prevWord = w;
      i = j;
      continue;
    }
    if (ch === "=" && src[i + 1] === ">") {
      prevSig = "=>";
      i += 2;
      continue;
    }
    if (ch === "(") parenStack.push(i);
    else if (ch === ")") lastParenOpen = parenStack.length ? parenStack.pop() : -1;
    else if (ch === "{") braceStack.push(classifyBrace());
    else if (ch === "}") braceStack.pop();
    prevSig = ch;
    i++;
  }
  return out;
}

/** Parse a function expression (optionally inside memo()/forwardRef()) at p into its body. */
function wrapperParseFunctionExpr(ctx, p) {
  const { src } = ctx;
  let q = wsSkip(ctx, p);
  for (let hops = 0; hops < 3; hops++) {
    const hm = /^(?:React\s*\.\s*)?(?:memo|forwardRef)\b\s*/.exec(src.slice(q, q + 40));
    if (!hm) break;
    q += hm[0].length;
    if (src[q] === "<") {
      const g = wrapperSkipGeneric(src, q);
      if (g === -1) return null;
      q = wsSkip(ctx, g);
    }
    if (src[q] !== "(") return null;
    q = wsSkip(ctx, q + 1);
  }
  const asyncM = /^async\s+/.exec(src.slice(q, q + 10));
  if (asyncM) q += asyncM[0].length;
  const bodyFrom = (pos) => {
    const b = wsSkip(ctx, pos);
    if (src[b] === "{") {
      const close = wrapperMatchDelim(ctx, b, "{", "}");
      return close === -1 ? null : { kind: "block", bodyStart: b + 1, bodyEnd: close };
    }
    return { kind: "expr", exprStart: b };
  };
  const fnM = /^function\b\s*\*?\s*(?:[A-Za-z_$][\w$]*)?\s*/.exec(src.slice(q, q + 80));
  if (fnM) {
    q += fnM[0].length;
    if (src[q] === "<") {
      const g = wrapperSkipGeneric(src, q);
      if (g === -1) return null;
      q = wsSkip(ctx, g);
    }
    if (src[q] !== "(") return null;
    const close = wrapperMatchDelim(ctx, q, "(", ")");
    if (close === -1) return null;
    let b = close + 1;
    while (b < src.length && b < close + 300 && (src[b] !== "{" || ctx.mask[b])) b++;
    if (src[b] !== "{") return null;
    const bodyClose = wrapperMatchDelim(ctx, b, "{", "}");
    return bodyClose === -1 ? null : { kind: "block", bodyStart: b + 1, bodyEnd: bodyClose };
  }
  if (src[q] === "<") {
    const g = wrapperSkipGeneric(src, q);
    if (g === -1) return null;
    q = wsSkip(ctx, g);
  }
  let afterParams;
  if (src[q] === "(") {
    const close = wrapperMatchDelim(ctx, q, "(", ")");
    if (close === -1) return null;
    afterParams = wsSkip(ctx, close + 1);
    if (src[afterParams] === ":") {
      const arrow = src.indexOf("=>", afterParams);
      if (arrow === -1 || arrow > afterParams + 300) return null;
      afterParams = arrow;
    }
  } else {
    const idM = /^[A-Za-z_$][\w$]*\s*/.exec(src.slice(q, q + 80));
    if (!idM) return null;
    afterParams = q + idM[0].length;
  }
  if (!src.startsWith("=>", afterParams)) return null;
  return bodyFrom(afterParams + 2);
}

/** Find component definitions and export bindings in one TSX/JSX module. */
function wrapperFindDefinitions(ctx, relPath) {
  const { src, mask } = ctx;
  const defs = new Map(); // localName -> { localName, displayName, offset, body }
  const exports = new Map(); // exportName -> localName
  const at = (m, kwRe) => {
    const rel = m[0].search(kwRe);
    return m.index + (rel < 0 ? 0 : rel);
  };
  const addDef = (localName, displayName, offset, body) => {
    if (!body || defs.has(localName)) return;
    defs.set(localName, { localName, displayName, offset, body });
  };
  const fileStem = componentNameFromFile(relPath) || "Default";

  for (const m of src.matchAll(/(?:^|[;\r\n}])[ \t]*(export[ \t]+(default[ \t]+)?)?(?:async[ \t]+)?function[ \t]+([A-Z][\w$]*)[ \t]*(?=[(<])/g)) {
    const off = at(m, /function/);
    if (mask[off]) continue;
    addDef(m[3], m[3], off, wrapperParseFunctionExpr(ctx, off));
    if (m[1]) exports.set(m[2] ? "default" : m[3], m[3]);
  }
  for (const m of src.matchAll(/(?:^|[;\r\n}])[ \t]*export[ \t]+default[ \t]+(?:async[ \t]+)?function[ \t]*(?=[(<])/g)) {
    const off = at(m, /function/);
    if (mask[off]) continue;
    addDef("default", fileStem, off, wrapperParseFunctionExpr(ctx, off));
    exports.set("default", "default");
  }
  for (const m of src.matchAll(/(?:^|[;\r\n}])[ \t]*(export[ \t]+)?(?:const|let|var)[ \t]+([A-Z][\w$]*)[ \t]*(?::[^=\n;]+)?=(?![=>])/g)) {
    const off = at(m, /(?:const|let|var)/);
    if (mask[off]) continue;
    const body = wrapperParseFunctionExpr(ctx, m.index + m[0].length);
    if (!body) continue;
    addDef(m[2], m[2], off, body);
    if (m[1]) exports.set(m[2], m[2]);
  }
  for (const m of src.matchAll(/(?:^|[;\r\n}])[ \t]*export[ \t]+default[ \t]+(?=(?:React\s*\.\s*)?(?:memo|forwardRef)\b|\(|async\b)/g)) {
    const off = at(m, /export/);
    if (mask[off]) continue;
    const body = wrapperParseFunctionExpr(ctx, m.index + m[0].length);
    if (!body) continue;
    addDef("default", fileStem, off, body);
    exports.set("default", "default");
  }
  for (const m of src.matchAll(/(?:^|[;\r\n}])[ \t]*export[ \t]+default[ \t]+(?:(?:React\s*\.\s*)?(?:memo|forwardRef)\s*\(\s*)?([A-Z][\w$]*)\s*\)?\s*(?:;|$|\r?\n)/gm)) {
    const off = at(m, /export/);
    if (mask[off] || exports.has("default")) continue;
    exports.set("default", m[1]);
  }
  for (const m of src.matchAll(/(?:^|[;\r\n}])[ \t]*export[ \t]*\{([^}]*)\}(?![ \t]*from\b)/g)) {
    const off = at(m, /export/);
    if (mask[off]) continue;
    for (const item of m[1].split(",")) {
      const clean = item.trim();
      if (!clean || /^type\s/.test(clean)) continue;
      const asM = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(clean);
      if (asM) exports.set(asM[2] || asM[1], asM[1]);
    }
  }
  return { defs, exports };
}

/** Classify one returned JSX root, looking through transparent wrappers that have exactly one element child. */
function wrapperClassifyRoot(ctx, tag, resolveDsTag, hops = 0) {
  const name = tag.rawTag;
  if (isTransparentWrapperTag(name) && hops < 6) {
    const info = wrapperElementInfo(ctx, tag);
    if (info && info.children.length === 1 && !info.hasText && !info.hasExpr) {
      return wrapperClassifyRoot(ctx, info.children[0], resolveDsTag, hops + 1);
    }
    if (name === "" || /Fragment$/.test(name)) return { kind: "none" };
  }
  if (!name) return { kind: "none" };
  if (name === name.toLowerCase()) {
    return RAW_HTML_INTERACTIVE_TAGS.has(name) ? { kind: "raw", element: name } : { kind: "none" };
  }
  const ds = resolveDsTag(name);
  if (ds) return { kind: "ds", component: ds.canonicalName, source: ds.source };
  if (/^[A-Z]/.test(name)) return { kind: "ref", name };
  return { kind: "none" };
}

/** Classify a component definition from its body: an array of branch results, or null when not a JSX-returning component. */
function wrapperClassifyDefinition(ctx, body, resolveDsTag) {
  const results = [];
  let unparsable = 0;
  const addParsed = (parsed) => {
    for (const b of parsed.branches) {
      if (b.nullish) continue;
      results.push(wrapperClassifyRoot(ctx, b.tag, resolveDsTag));
    }
  };
  if (body.kind === "expr") {
    const parsed = wrapperParseBranches(ctx, body.exprStart);
    if (!parsed) return null;
    addParsed(parsed);
  } else {
    const returns = wrapperTopLevelReturns(ctx, body.bodyStart, body.bodyEnd);
    if (returns.length === 0) return null;
    for (const r of returns) {
      const parsed = wrapperParseBranches(ctx, r + 6);
      if (!parsed) unparsable++;
      else addParsed(parsed);
    }
  }
  if (results.length === 0) return null;
  return { results, unparsable };
}

/** Combine branch results (refs already resolved to { kind: "wrapperRef" } or { kind: "none" }) into one verdict. */
function wrapperCombine(results, unparsable) {
  const kinds = new Set(results.map((r) => r.kind));
  const interesting = results.filter((r) => r.kind !== "none");
  if (interesting.length === 0) return { kind: "none" };
  const refs = results.filter((r) => r.kind === "wrapperRef");
  if (refs.length > 0) {
    return { kind: "unresolved", reason: `renders local wrapper ${refs[0].name}; wrappers of wrappers are not followed (one level only)` };
  }
  if (unparsable > 0) return { kind: "unresolved", reason: "a return value could not be analysed" };
  if (kinds.size > 1) return { kind: "unresolved", reason: "return branches render different kinds of root" };
  if (kinds.has("ds")) {
    const ids = new Set(results.map((r) => `${r.component}\u0000${r.source}`));
    if (ids.size > 1) {
      return { kind: "unresolved", reason: `return branches render different design-system components (${[...new Set(results.map((r) => r.component))].join(", ")})` };
    }
    return { kind: "ds", component: results[0].component, source: results[0].source };
  }
  const els = new Set(results.map((r) => r.element));
  if (els.size > 1) return { kind: "unresolved", reason: `return branches render different native elements (${[...els].join(", ")})` };
  return { kind: "raw", element: results[0].element };
}

/**
 * Collects local component definitions and their JSX uses across consumer files, then resolves wrappers one level
 * deep. Imports are followed through relative paths, the path aliases resolveImportToRelPath understands, and
 * barrel re-exports.
 */
function createWrapperCollector({ scanRoot: scanRootIn, existingRelSet, readTextFn, maxFileBytes }) {
  // resolveImportToRelPath compares against the real root, so resolve from real paths (macOS tmpdir is a symlink).
  const scanRoot = canonSimple(scanRootIn);
  const files = new Map(); // rel -> { abs, defs, exports, reExports, imports, tagUses }
  const lazyMisses = new Set();

  const analyseFile = ({ rel, src, markupCtx, imports, resolveDsTag }) => {
    const abs = join(scanRoot, rel);
    const ctx = buildWrapperScanMask(src, markupCtx);
    const { defs, exports } = wrapperFindDefinitions(ctx, rel);
    for (const def of defs.values()) {
      def.line = offsetToLine(src, def.offset);
      def.verdict = wrapperClassifyDefinition(ctx, def.body, resolveDsTag);
      delete def.body;
    }
    const tagUses = new Map();
    for (const t of markupCtx.openTags) {
      const nm = t.rawTag;
      if (!nm || !/^[A-Z]/.test(nm) || resolveDsTag(nm)) continue;
      tagUses.set(nm, (tagUses.get(nm) || 0) + 1);
    }
    let reExports = [];
    try {
      reExports = extractExportedComponentsFromFile(src, rel, src, markupCtx).reExports || [];
    } catch {
      reExports = [];
    }
    files.set(rel, {
      abs,
      defs,
      exports,
      reExports,
      imports: imports.map((imp) => ({ ...imp, resolvedRel: resolveImportToRelPath(abs, imp.source, scanRoot, existingRelSet) })),
      tagUses,
    });
  };

  // Barrels and other modules that were not analysed as consumer files: only their re-exports matter.
  const getFile = (rel) => {
    if (files.has(rel)) return files.get(rel);
    if (lazyMisses.has(rel)) return null;
    const abs = join(scanRoot, rel);
    const raw = readTextWithCache(abs, readTextFn, maxFileBytes);
    const ext = extname(rel).toLowerCase();
    const scanned = raw === null || !/^\.(?:[jt]sx?)$/.test(ext) ? null : cleanAndMarkupOrNull(raw, { filePath: rel });
    if (!scanned) {
      lazyMisses.add(rel);
      return null;
    }
    const { cleanComments, markupCtx } = scanned;
    const ctx = buildWrapperScanMask(cleanComments, markupCtx);
    const { exports } = wrapperFindDefinitions(ctx, rel);
    let reExports = [];
    try {
      reExports = extractExportedComponentsFromFile(cleanComments, rel, cleanComments, markupCtx).reExports || [];
    } catch {
      reExports = [];
    }
    const imports = parseScriptImports(cleanComments, ext, markupCtx).map((imp) => ({
      ...imp,
      resolvedRel: resolveImportToRelPath(abs, imp.source, scanRoot, existingRelSet),
    }));
    const info = { abs, defs: new Map(), exports, reExports, imports, tagUses: new Map() };
    files.set(rel, info);
    return info;
  };

  /** Resolve `exportName` of module `rel` to a definition key `${rel}::${localName}`, or null. */
  const resolveExport = (rel, exportName, hops = 0) => {
    if (!rel || hops > WRAPPER_MAX_REEXPORT_HOPS) return null;
    const info = getFile(rel);
    if (!info) return null;
    const local = info.exports.get(exportName);
    if (local !== undefined) {
      if (info.defs.has(local)) return `${rel}::${local}`;
      for (const imp of info.imports) {
        if (!imp.resolvedRel) continue;
        if (imp.defaultName === local) return resolveExport(imp.resolvedRel, "default", hops + 1);
        const nm = imp.named.find((n) => n.local === local);
        if (nm) return resolveExport(imp.resolvedRel, nm.imported, hops + 1);
      }
      return null;
    }
    for (const re of info.reExports) {
      if (re.exported !== exportName && re.exported !== "*") continue;
      const target = resolveImportToRelPath(info.abs, re.fromSpec, scanRoot, existingRelSet);
      if (!target) continue;
      const hit = resolveExport(target, re.exported === "*" ? exportName : re.imported, hops + 1);
      if (hit) return hit;
    }
    return null;
  };

  /** Resolve a JSX tag name used in module `rel` to a definition key, or null when it is not a local component. */
  const resolveLocalTag = (rel, info, tagName) => {
    const dot = tagName.indexOf(".");
    if (dot > 0) {
      const ns = tagName.slice(0, dot);
      const member = tagName.slice(dot + 1);
      if (member.includes(".")) return null;
      const imp = info.imports.find((i) => i.namespaceName === ns && i.resolvedRel);
      return imp ? resolveExport(imp.resolvedRel, member) : null;
    }
    for (const imp of info.imports) {
      if (!imp.resolvedRel) continue;
      if (imp.defaultName === tagName) return resolveExport(imp.resolvedRel, "default");
      const nm = imp.named.find((n) => n.local === tagName);
      if (nm) return resolveExport(imp.resolvedRel, nm.imported);
    }
    if (info.defs.has(tagName)) return `${rel}::${tagName}`;
    return null;
  };

  const getDef = (key) => {
    if (!key) return null;
    const sep = key.lastIndexOf("::");
    return files.get(key.slice(0, sep))?.defs.get(key.slice(sep + 2)) || null;
  };

  const finalVerdict = (key, visiting = new Set()) => {
    const def = getDef(key);
    if (!def) return { kind: "none" };
    if (def.final) return def.final;
    if (!def.verdict) {
      def.final = { kind: "none" };
      return def.final;
    }
    if (visiting.has(key)) return { kind: "none" };
    visiting.add(key);
    const rel = key.slice(0, key.lastIndexOf("::"));
    const info = files.get(rel);
    const results = def.verdict.results.map((r) => {
      if (r.kind !== "ref") return r;
      const refKey = resolveLocalTag(rel, info, r.name);
      if (!refKey || refKey === key) return { kind: "none" };
      const inner = finalVerdict(refKey, visiting);
      return inner.kind === "none" ? { kind: "none" } : { kind: "wrapperRef", name: r.name };
    });
    visiting.delete(key);
    def.final = wrapperCombine(results, def.verdict.unparsable);
    return def.final;
  };

  const finalize = () => {
    let analysed = 0;
    for (const [rel, info] of files) {
      for (const def of info.defs.values()) {
        analysed++;
        finalVerdict(`${rel}::${def.localName}`);
        def.instances = 0;
        def.useFiles = new Set();
      }
    }
    for (const [rel, info] of [...files]) {
      for (const [tagName, count] of info.tagUses) {
        const key = resolveLocalTag(rel, info, tagName);
        const def = getDef(key);
        if (!def || !def.final || def.final.kind === "none") continue;
        def.instances += count;
        def.useFiles.add(rel);
      }
    }
    const wrappers = [];
    const rawWrappers = [];
    const unresolved = [];
    const byComponent = new Map();
    let dsInstances = 0;
    let rawHtmlInstances = 0;
    for (const [rel, info] of files) {
      for (const def of info.defs.values()) {
        const v = def.final;
        if (!v || v.kind === "none") continue;
        const base = { name: def.displayName, file: rel, line: def.line };
        const usage = { instances: def.instances, files: [...def.useFiles].sort() };
        if (v.kind === "ds") {
          wrappers.push({ ...base, component: v.component, source: v.source, ...usage });
          dsInstances += def.instances;
          if (def.instances > 0) byComponent.set(v.component, (byComponent.get(v.component) || 0) + def.instances);
        } else if (v.kind === "raw") {
          rawWrappers.push({ ...base, element: v.element, ...usage });
          rawHtmlInstances += def.instances;
        } else {
          unresolved.push({ ...base, reason: v.reason, ...usage });
        }
      }
    }
    const order = (a, b) => b.instances - a.instances || a.file.localeCompare(b.file, "en") || a.name.localeCompare(b.name, "en");
    return {
      depth: 1,
      localComponentsAnalysed: analysed,
      dsInstances,
      rawHtmlInstances,
      byComponent: [...byComponent.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "en")),
      wrappers: wrappers.sort(order),
      rawWrappers: rawWrappers.sort(order),
      unresolved: unresolved.sort(order),
    };
  };

  return { analyseFile, finalize };
}

/**
 * Scan a directory or file for DS component adoption, prop usage & overrides,
 * deprecated prop hits, and Mode S Storybook story coverage.
 */
export function scanAdoption(targetPath, opts = {}) {
  const { absRoot, scanRoot, normScope, isSingleFile } = resolveScopedTarget(targetPath, opts.scope);
  const readTextFn = typeof opts.readText === "function" ? opts.readText : null;
  const effectiveMaxFileBytes =
    typeof opts.maxFileBytes === "number" && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes >= 0
      ? opts.maxFileBytes
      : typeof opts.config?.maxFileSize === "number" && Number.isFinite(opts.config.maxFileSize) && opts.config.maxFileSize >= 0
      ? opts.config.maxFileSize
      : 1_000_000;
  const scopedOpts = { ...opts, configBaseDir: opts.configBaseDir || absRoot, boundaryDir: absRoot };
  const rules = loadRulesHierarchy(scanRoot, scopedOpts);
  const allFiles = collectWorkspaceFiles(scanRoot, isSingleFile, scopedOpts);
  const existingRelSet = new Set(allFiles.map((f) => f.rel));
  const pkgsMeta = discoverPackagesMetadata(allFiles, readTextFn);

  // Also collect repo-root files when --scope is set so DS package imports & stories resolve cleanly.
  const repoFiles = normScope ? collectWorkspaceFiles(absRoot, false, scopedOpts) : allFiles;
  const repoExistingRelSet = normScope ? new Set(repoFiles.map((f) => f.rel)) : existingRelSet;
  const repoPkgsMeta = normScope ? discoverPackagesMetadata(repoFiles, readTextFn) : pkgsMeta;

  const explicitMode = typeof opts.mode === "string" && /^[SCP]$/i.test(opts.mode.trim()) ? opts.mode.trim().toUpperCase() : null;
  let reconResult = opts.recon || null;
  if (!explicitMode && !reconResult && !isSingleFile) {
    try {
      reconResult = analyzeDirectory(
        absRoot,
        opts.precollectedFiles || readTextFn
          ? { precollectedFiles: opts.precollectedFiles, readText: readTextFn }
          : undefined
      );
    } catch {
      reconResult = null;
    }
  }
  const detectedMode = explicitMode || reconResult?.recommendedMode || "P";

  const codeFiles = [];
  const storyFiles = [];
  const protectedSkipped = [];
  let testSkippedCount = 0;

  for (const f of allFiles) {
    if (isProtectedFile(f.abs, rules.protectedContexts)) {
      protectedSkipped.push(f.rel);
      continue;
    }
    if (TEST_OR_FIXTURE_RE.test(f.rel)) {
      testSkippedCount++;
      continue;
    }
    if (STORY_FILE_RE.test(f.rel)) {
      storyFiles.push(f);
      continue;
    }
    const ext = extname(f.rel).toLowerCase();
    if (CODE_EXTS.has(ext) || /\.(?:ts|js)$/i.test(f.rel)) {
      codeFiles.push(f);
    }
  }

  const hasComponentStories = storyFiles.some(
    (f) => /^(?:src\/)?(?:components|primitives|ui)\//i.test(f.rel) || /^packages\/[^/]+\/src\//i.test(f.rel)
  );
  const hasDsLibraryPkg = pkgsMeta.dsPackageDirs.size > 0 || [...pkgsMeta.pkgByDir.values()].some((p) => p.isDsPkg);
  const rootPkgIsDs = Boolean(pkgsMeta.pkgByDir.get(".")?.isDsPkg);
  const repoRootPkgIsDs = Boolean(repoPkgsMeta.pkgByDir.get(".")?.isDsPkg);
  const storyCoverageApplicable = Boolean(
    explicitMode === "S" ||
    (detectedMode === "S" && explicitMode === null) ||
    hasDsLibraryPkg ||
    (hasComponentStories && explicitMode !== "C" && detectedMode !== "C")
  );

  // Classify DS source directories/files across repoRoot (for story coverage and excluding DS primitive defs from raw HTML denominator)
  const isUnderDsDirectory = (relPath) => {
    const p = toPosix(relPath);
    if (/(?:^|\/)(?:components\/ui|ui\/primitives|primitives|design-system)\//i.test(p)) return true;
    if ((rootPkgIsDs || repoRootPkgIsDs) && /^src\//i.test(p) && !/^src\/(?:pages|routes|app|views|screens|features)\//i.test(p)) {
      return true;
    }
    const pkgM = /^(packages\/[^/]+)\/src\//i.exec(p);
    if (pkgM && (repoPkgsMeta.dsPackageDirs.has(pkgM[1]) || /^packages\/(?:ui|design[-_]?system|ds|components|primitives|ui-kit)$/i.test(pkgM[1]))) {
      return true;
    }
    return false;
  };

  // Helper to judge whether a file path is a candidate DS component module for Mode S Story Coverage
  const isModeSComponentCandidate = (relPath) => {
    if (TEST_OR_FIXTURE_RE.test(relPath) || STORY_FILE_RE.test(relPath)) return false;
    const ext = extname(relPath).toLowerCase();
    if (!CODE_EXTS.has(ext) && ext !== ".ts" && ext !== ".js") return false;
    if (/(?:^|\/)(?:use[A-Z][^/]*|utils?|helpers?|types?|constants?|tokens?|styles?|cn|theme)\.[^.]+$/i.test(relPath)) return false;
    if (/^(?:apps|sites|demos?|examples?)\//i.test(relPath)) return false;
    if (/^packages\/[^/]+\/src\//i.test(relPath)) {
      const pkgDir = relPath.split("/").slice(0, 2).join("/");
      const meta = pkgsMeta.pkgByDir.get(pkgDir);
      if (meta?.hasAppDep) return false;
      if (pkgsMeta.dsPackageDirs.size > 0 && !pkgsMeta.dsPackageDirs.has(pkgDir)) return false;
      return true;
    }
    if (rootPkgIsDs && /^src\//i.test(relPath) && !/^src\/(?:pages|routes|app|views|screens|features)\//i.test(relPath)) {
      return true;
    }
    if (storyCoverageApplicable && /^(?:src\/)?(?:components|primitives)\//i.test(relPath) && pkgsMeta.dsPackageDirs.size === 0) {
      return true;
    }
    return false;
  };

  // Parse Mode S exported components + barrel maps
  const exportedComponentMap = new Map(); // key: `${file}::${name}` -> { name, file, barrelFiles: Set }
  const barrelReExportMap = new Map(); // key: barrelRel -> { reExports, resolvedTargets: Map<exportName, targetRel[]> }
  const dsComponentFilesSet = new Set();

  for (const f of codeFiles) {
    if (!isUnderDsDirectory(f.rel) && !isModeSComponentCandidate(f.rel)) continue;
    const raw = readTextWithCache(f.abs, readTextFn, effectiveMaxFileBytes);
    if (raw === null) continue;
    const ext = extname(f.rel).toLowerCase();
    const sfcOpts =
      ext === ".vue"
        ? { filePath: f.rel, isMarkupSfc: true, braceExprs: false, mustacheExprs: true }
        : ext === ".svelte"
        ? { filePath: f.rel, isMarkupSfc: true, braceExprs: true }
        : { filePath: f.rel };
    const scanned = cleanAndMarkupOrNull(raw, sfcOpts);
    if (!scanned) continue;
    const { cleanComments, markupCtx } = scanned;

    if (ext === ".vue" || ext === ".svelte") {
      dsComponentFilesSet.add(f.rel);
      if (isModeSComponentCandidate(f.rel) && storyCoverageApplicable) {
        const compName = componentNameFromFile(f.rel);
        if (compName) {
          exportedComponentMap.set(`${f.rel}::${compName}`, { name: compName, file: f.rel, storyFiles: new Set() });
        }
      }
      continue;
    }

    const expInfo = extractExportedComponentsFromFile(raw, f.rel, cleanComments, markupCtx);
    if (expInfo.names.length > 0 || expInfo.reExports.length > 0) {
      if (isUnderDsDirectory(f.rel) || (storyCoverageApplicable && !/(?:^|\/)(?:pages|routes|app|views|screens)\//i.test(f.rel))) {
        dsComponentFilesSet.add(f.rel);
      }
    }
    if (expInfo.reExports.length > 0) {
      barrelReExportMap.set(f.rel, expInfo.reExports);
    }
    if (!expInfo.isBarrelOnly && isModeSComponentCandidate(f.rel) && storyCoverageApplicable) {
      for (const compName of expInfo.names) {
        exportedComponentMap.set(`${f.rel}::${compName}`, { name: compName, file: f.rel, storyFiles: new Set() });
      }
    }
  }

  // Resolve barrel re-exports back to exportedComponentMap entries
  const barrelExportTargets = new Map(); // barrelRel -> Map<exportedName, Set<componentKey>>
  const resolveBarrelForComp = (barrelRel, visited = new Set()) => {
    if (barrelExportTargets.has(barrelRel)) return barrelExportTargets.get(barrelRel);
    if (visited.has(barrelRel)) return new Map();
    visited.add(barrelRel);
    const map = new Map();
    const entries = barrelReExportMap.get(barrelRel) || [];
    const barrelAbs = join(scanRoot, barrelRel);
    for (const re of entries) {
      const targetRel = resolveImportToRelPath(barrelAbs, re.fromSpec, scanRoot, existingRelSet);
      if (!targetRel) continue;
      if (re.exported === "*") {
        for (const [key, comp] of exportedComponentMap.entries()) {
          if (comp.file === targetRel) {
            if (!map.has(comp.name)) map.set(comp.name, new Set());
            map.get(comp.name).add(key);
          }
        }
        const subMap = resolveBarrelForComp(targetRel, visited);
        for (const [k, set] of subMap.entries()) {
          if (!map.has(k)) map.set(k, new Set());
          for (const ck of set) map.get(k).add(ck);
        }
      } else {
        const directKey = `${targetRel}::${re.imported}`;
        if (exportedComponentMap.has(directKey)) {
          if (!map.has(re.exported)) map.set(re.exported, new Set());
          map.get(re.exported).add(directKey);
        } else {
          for (const [key, comp] of exportedComponentMap.entries()) {
            if (comp.file === targetRel && (re.imported === "default" || comp.name === re.imported)) {
              if (!map.has(re.exported)) map.set(re.exported, new Set());
              map.get(re.exported).add(key);
            }
          }
          const subMap = resolveBarrelForComp(targetRel, visited);
          if (subMap.has(re.imported)) {
            if (!map.has(re.exported)) map.set(re.exported, new Set());
            for (const ck of subMap.get(re.imported)) map.get(re.exported).add(ck);
          }
        }
      }
    }
    barrelExportTargets.set(barrelRel, map);
    return map;
  };
  for (const barrelRel of barrelReExportMap.keys()) {
    resolveBarrelForComp(barrelRel);
  }

  // Match *.stories.(js|jsx|ts|tsx|mdx) against exported UI components
  if (storyCoverageApplicable && exportedComponentMap.size > 0) {
    const compsByNormName = new Map();
    for (const [key, comp] of exportedComponentMap.entries()) {
      const n = comp.name.toLowerCase();
      if (!compsByNormName.has(n)) compsByNormName.set(n, []);
      compsByNormName.get(n).push({ key, comp });
    }

    for (const sf of storyFiles) {
      const raw = readTextWithCache(sf.abs, readTextFn, effectiveMaxFileBytes);
      if (raw === null) continue;
      const ext = extname(sf.rel).toLowerCase();
      const sfcOpts = { filePath: sf.rel, allowJsx: ext === ".jsx" || ext === ".tsx" || ext === ".mdx" };
      const scanned = cleanAndMarkupOrNull(raw, sfcOpts);
      if (!scanned) continue;
      const { cleanComments, markupCtx } = scanned;
      const imports = parseScriptImports(cleanComments, ext, markupCtx);

      for (const imp of imports) {
        const resolvedRel = resolveImportToRelPath(sf.abs, imp.source, scanRoot, existingRelSet);
        if (resolvedRel) {
          for (const nm of imp.named) {
            const directKey = `${resolvedRel}::${nm.imported}`;
            if (exportedComponentMap.has(directKey)) {
              exportedComponentMap.get(directKey).storyFiles.add(sf.rel);
            }
            const barrelMap = barrelExportTargets.get(resolvedRel);
            if (barrelMap && barrelMap.has(nm.imported)) {
              for (const ck of barrelMap.get(nm.imported)) exportedComponentMap.get(ck)?.storyFiles.add(sf.rel);
            }
          }
          if (imp.defaultName || imp.namespaceName) {
            for (const [key, comp] of exportedComponentMap.entries()) {
              if (comp.file === resolvedRel) comp.storyFiles.add(sf.rel);
            }
          }
        } else {
          // Package-level import in story (e.g. import { Button } from "@acme/ui")
          const isPkgDs =
            BUILTIN_SCOPED_DS_PKG_RE.test(imp.source) ||
            pkgsMeta.dsPackageNames.has(imp.source) ||
            rules.componentSources.some((p) => matchImportSourcePattern(imp.source, p));
          if (isPkgDs) {
            for (const nm of imp.named) {
              for (const item of compsByNormName.get(nm.imported.toLowerCase()) || []) {
                item.comp.storyFiles.add(sf.rel);
              }
            }
            if (imp.defaultName) {
              for (const item of compsByNormName.get(imp.defaultName.toLowerCase()) || []) {
                item.comp.storyFiles.add(sf.rel);
              }
            }
          }
        }
      }

      // CSF component: Comp / MDX <Meta component={Comp} /> / filename stem fallback
      const storyBase = posix.basename(sf.rel).replace(STORY_FILE_RE, "");
      const storyPascal = toPascalCase(storyBase);
      const csfM = /\bcomponent\s*[:=]\s*\{?\s*([A-Z][A-Za-z0-9_$]*)/.exec(cleanComments);
      const candidateNames = new Set();
      if (storyPascal) candidateNames.add(storyPascal.toLowerCase());
      if (csfM) candidateNames.add(csfM[1].toLowerCase());
      for (const cn of candidateNames) {
        for (const item of compsByNormName.get(cn) || []) {
          // Prefer matching directory or matching name
          if (posix.dirname(item.comp.file) === posix.dirname(sf.rel) || storyPascal.toLowerCase() === cn) {
            item.comp.storyFiles.add(sf.rel);
          }
        }
      }
    }
  }

  // Decide DS import recognition
  const isDsImportSource = (fromAbs, spec) => {
    const s = String(spec || "").trim();
    if (!s) return false;
    for (const pat of [...BUILTIN_DS_IMPORT_PATTERNS, ...rules.componentSources]) {
      if (matchImportSourcePattern(s, pat)) return true;
    }
    if (BUILTIN_SCOPED_DS_PKG_RE.test(s) || BUILTIN_WELL_KNOWN_DS_RE.test(s)) return true;
    for (const pkgName of repoPkgsMeta.dsPackageNames) {
      if (s === pkgName || s.startsWith(`${pkgName}/`)) return true;
    }
    if (/^(?:\.?\.\/)?packages\/[^/]+\/src(?:\/|$)/i.test(s) || /packages\/[^/]+\/src(?:\/|$)/i.test(s)) {
      const m = /packages\/([^/]+)\/src/i.exec(s);
      if (m) {
        const pkgDir = `packages/${m[1]}`;
        const meta = repoPkgsMeta.pkgByDir.get(pkgDir);
        if (!meta || !meta.hasAppDep) return true;
      }
    }
    const resolvedRel = resolveImportToRelPath(fromAbs, s, absRoot, repoExistingRelSet);
    if (resolvedRel) {
      if (isUnderDsDirectory(resolvedRel)) return true;
      if (dsComponentFilesSet.has(resolvedRel)) return true;
      const pkgM = /^(packages\/[^/]+)\/src\//i.exec(resolvedRel);
      if (pkgM) {
        const meta = repoPkgsMeta.pkgByDir.get(pkgM[1]);
        if (!meta?.hasAppDep) return true;
      }
    }
    return false;
  };

  // Consumer adoption & prop census scan across .jsx, .tsx, .vue, .svelte
  let consumerFilesScanned = 0;
  let dsInstances = 0;
  let rawHtmlInstances = 0;
  let propsSpreadCount = 0;
  let inlineStyleOverrides = 0;
  let classNameColorSpacingOverrides = 0;
  let deprecatedPropHits = 0;

  const componentBreakdownMap = new Map(); // canonicalName -> { name, count, files: Set, sources: Set, props: Map, propsSpreadCount, inlineStyleOverrides, classNameColorSpacingOverrides, deprecatedPropHits }
  const rawHtmlBreakdownMap = new Map(); // tag -> { tag, count, files: Set }
  const deprecatedPropDetails = [];
  const overrideDetails = [];
  const allActiveFindings = [];
  const allWaivedFindings = [];
  const allUnusedIgnores = [];

  const getComponentEntry = (compName) => {
    let entry = componentBreakdownMap.get(compName);
    if (!entry) {
      entry = {
        name: compName,
        count: 0,
        files: new Set(),
        sources: new Set(),
        props: new Map(),
        propsSpreadCount: 0,
        inlineStyleOverrides: 0,
        classNameColorSpacingOverrides: 0,
        deprecatedPropHits: 0,
      };
      componentBreakdownMap.set(compName, entry);
    }
    return entry;
  };

  const getDeprecatedRulesForComponent = (candidates) => {
    const out = new Map(); // propName -> { prop, replacement }
    for (const key of [...candidates, "*"]) {
      if (!key) continue;
      const map = rules.deprecatedProps.get(key);
      if (!map) continue;
      for (const [pName, info] of map.entries()) out.set(pName, info);
    }
    return out;
  };

  const effRuleSetRaw = opts.ruleSet !== undefined && opts.ruleSet !== null ? opts.ruleSet : opts.config?.ruleSet;
  const effRuleSet = effRuleSetRaw !== undefined && effRuleSetRaw !== null ? parseRuleSet(effRuleSetRaw) : null;
  const shouldApplyPolicy = Boolean(
    opts.applyGatePolicy || opts.profile !== undefined || opts.defaultProfile !== undefined || effRuleSet || opts.config || opts.waivers
  );
  const effProfile = opts.profile
    ? assertGateProfile(String(opts.profile))
    : opts.config?.profile ||
      (opts.defaultProfile ? assertGateProfile(String(opts.defaultProfile)) : opts.applyGatePolicy ? DEFAULT_GATE_PROFILE : "strict");

  const wrapperCollector = createWrapperCollector({ scanRoot, existingRelSet, readTextFn, maxFileBytes: effectiveMaxFileBytes });
  let wrapperFilesSkipped = 0;

  for (const f of codeFiles) {
    const ext = extname(f.rel).toLowerCase();
    if (!CODE_EXTS.has(ext)) continue;

    // Exclude DS primitive library implementation files from consumer adoption denominator
    const isConsumerRouteOrPage = /(?:^|\/)(?:pages|routes|app|views|screens|features)\//i.test(f.rel);
    const isDsImplFile = !isConsumerRouteOrPage && (isUnderDsDirectory(f.rel) || (storyCoverageApplicable && dsComponentFilesSet.has(f.rel)));
    if (isDsImplFile) continue;

    const raw = readTextWithCache(f.abs, readTextFn, effectiveMaxFileBytes);
    if (raw === null) continue;
    consumerFilesScanned++;

    const sfcOpts =
      ext === ".vue"
        ? { filePath: f.rel, isMarkupSfc: true, braceExprs: false, mustacheExprs: true }
        : ext === ".svelte"
        ? { filePath: f.rel, isMarkupSfc: true, braceExprs: true }
        : { filePath: f.rel };
    const scanned = cleanAndMarkupOrNull(raw, sfcOpts);
    if (!scanned) continue;
    const { cleanComments, markupCtx } = scanned;
    const imports = parseScriptImports(cleanComments, ext, markupCtx);

    const dsLocalMap = new Map(); // localName -> { canonicalName, source, altNames }
    const dsKebabMap = new Map(); // kebab-tag -> { canonicalName, source, altNames }
    const dsNamespaceMap = new Map(); // nsName -> { source }

    for (const imp of imports) {
      if (!isDsImportSource(f.abs, imp.source)) continue;
      if (imp.namespaceName) {
        dsNamespaceMap.set(imp.namespaceName, { source: imp.source });
      }
      if (imp.defaultName && /^[A-Z]/.test(imp.defaultName)) {
        const stemPascal = toPascalCase(posix.basename(imp.source).replace(/\.[^.]+$/, ""));
        const canonicalName = imp.defaultName;
        const altNames = [canonicalName];
        if (stemPascal && stemPascal !== canonicalName) altNames.push(stemPascal);
        dsLocalMap.set(imp.defaultName, { canonicalName, source: imp.source, altNames });
        const kebab = toKebabCase(imp.defaultName);
        if (kebab.includes("-")) dsKebabMap.set(kebab, { canonicalName, source: imp.source, altNames });
      }
      for (const nm of imp.named) {
        if (!/^[A-Z]/.test(nm.local) && !/^[A-Z]/.test(nm.imported)) continue;
        const canonicalName = /^[A-Z]/.test(nm.imported) ? nm.imported : nm.local;
        const altNames = [...new Set([canonicalName, nm.local].filter(Boolean))];
        dsLocalMap.set(nm.local, { canonicalName, source: imp.source, altNames });
        const kebabLocal = toKebabCase(nm.local);
        if (kebabLocal.includes("-")) dsKebabMap.set(kebabLocal, { canonicalName, source: imp.source, altNames });
        const kebabCanon = toKebabCase(canonicalName);
        if (kebabCanon.includes("-")) dsKebabMap.set(kebabCanon, { canonicalName, source: imp.source, altNames });
      }
    }

    const resolveDsTag = (rawTag) => {
      if (!rawTag) return null;
      if (dsLocalMap.has(rawTag)) return dsLocalMap.get(rawTag);
      const dotIdx = rawTag.indexOf(".");
      if (dotIdx > 0) {
        const prefix = rawTag.slice(0, dotIdx);
        const member = rawTag.slice(dotIdx + 1);
        if (dsNamespaceMap.has(prefix)) {
          const nsInfo = dsNamespaceMap.get(prefix);
          return { canonicalName: member, source: nsInfo.source, altNames: [member, rawTag] };
        }
        if (dsLocalMap.has(prefix)) {
          const baseInfo = dsLocalMap.get(prefix);
          return {
            canonicalName: `${baseInfo.canonicalName}.${member}`,
            source: baseInfo.source,
            altNames: [`${baseInfo.canonicalName}.${member}`, baseInfo.canonicalName, rawTag],
          };
        }
      }
      if (ext === ".vue" && rawTag.includes("-")) {
        const low = rawTag.toLowerCase();
        if (dsKebabMap.has(low)) return dsKebabMap.get(low);
      }
      return null;
    };

    const fileDeprecatedFindings = [];
    const allowJsxForFile = ext === ".jsx" || ext === ".tsx" || /\blang\s*=\s*["'](?:jsx|tsx)["']/i.test(raw);
    const isSvelte = ext === ".svelte";

    for (const tagObj of markupCtx.openTags) {
      const rawTag = tagObj.rawTag;
      if (!rawTag) continue;
      if (rawTag === rawTag.toLowerCase() && RAW_HTML_INTERACTIVE_TAGS.has(rawTag)) {
        rawHtmlInstances++;
        let rEntry = rawHtmlBreakdownMap.get(rawTag);
        if (!rEntry) {
          rEntry = { tag: rawTag, count: 0, files: new Set() };
          rawHtmlBreakdownMap.set(rawTag, rEntry);
        }
        rEntry.count++;
        rEntry.files.add(f.rel);
        continue;
      }

      const dsMatch = resolveDsTag(rawTag);
      if (!dsMatch) continue;

      dsInstances++;
      const compEntry = getComponentEntry(dsMatch.canonicalName);
      compEntry.count++;
      compEntry.files.add(f.rel);
      compEntry.sources.add(dsMatch.source);

      const attrs = extractTagAttributes(cleanComments, tagObj, allowJsxForFile, isSvelte);
      const deprecatedMap = getDeprecatedRulesForComponent(dsMatch.altNames);

      let tagHasSpread = false;
      let tagHasInlineStyle = false;
      const tagClassOverrideTokens = [];
      const tagSeenProps = new Set();

      for (const attr of attrs) {
        if (attr.kind === "spread") {
          tagHasSpread = true;
          continue;
        }
        const norm = normalizePropForCensus(attr.rawName, ext);
        if (norm.isSpread) {
          tagHasSpread = true;
          continue;
        }
        if (norm.isInlineStyle && isNonEmptyStyleValue(attr, ext)) {
          tagHasInlineStyle = true;
        }
        if (norm.svelteClassToken) {
          if (isColorOrSpacingUtility(norm.svelteClassToken)) {
            tagClassOverrideTokens.push(norm.svelteClassToken);
          }
        } else if (norm.isClassAttr && attr.hasValue) {
          const strCandidates =
            attr.valueKind === "expr" ? extractStringLiteralsFromExpr(attr.valueText) : [attr.valueText];
          tagClassOverrideTokens.push(...findMatchingClassOverrideTokens(strCandidates));
        }

        if (norm.propName) {
          if (!tagSeenProps.has(norm.propName)) {
            tagSeenProps.add(norm.propName);
            compEntry.props.set(norm.propName, (compEntry.props.get(norm.propName) || 0) + 1);
          }
          const camelProp = kebabToCamel(norm.propName);
          const depHit = deprecatedMap.get(norm.propName) || deprecatedMap.get(camelProp);
          if (depHit) {
            deprecatedPropHits++;
            compEntry.deprecatedPropHits++;
            const line = offsetToLine(cleanComments, attr.offset);
            const detail = {
              component: dsMatch.canonicalName,
              prop: depHit.prop,
              rawProp: norm.propName,
              file: f.rel,
              line,
              replacement: depHit.replacement,
            };
            deprecatedPropDetails.push(detail);
            fileDeprecatedFindings.push({
              file: f.rel,
              line,
              ruleId: "dsaf/deprecated-prop-used",
              tier: "reflex",
              severity: "warning",
              component: dsMatch.canonicalName,
              prop: depHit.prop,
              message: `Deprecated prop \`${depHit.prop}\` used on DS component \`<${rawTag}>\`${depHit.replacement ? ` (use \`${depHit.replacement}\` instead)` : ""}.`,
            });
          }
        }
      }

      const tagLine = offsetToLine(cleanComments, tagObj.start);
      if (tagHasSpread) {
        propsSpreadCount++;
        compEntry.propsSpreadCount++;
        overrideDetails.push({ kind: "spread", component: dsMatch.canonicalName, file: f.rel, line: tagLine });
      }
      if (tagHasInlineStyle) {
        inlineStyleOverrides++;
        compEntry.inlineStyleOverrides++;
        overrideDetails.push({ kind: "inline-style", component: dsMatch.canonicalName, file: f.rel, line: tagLine });
      }
      if (tagClassOverrideTokens.length > 0) {
        classNameColorSpacingOverrides++;
        compEntry.classNameColorSpacingOverrides++;
        overrideDetails.push({
          kind: "classname",
          component: dsMatch.canonicalName,
          file: f.rel,
          line: tagLine,
          tokens: tagClassOverrideTokens,
        });
      }
    }

    if (WRAPPER_CODE_EXTS.has(ext)) {
      try {
        wrapperCollector.analyseFile({
          rel: f.rel,
          src: cleanComments,
          markupCtx,
          imports: imports.filter((imp) => !isDsImportSource(f.abs, imp.source)),
          resolveDsTag,
        });
      } catch (err) {
        if (err?.code !== "DSAF_TOO_DEEP" && !(err instanceof RangeError)) throw err;
        wrapperFilesSkipped++;
      }
    }

    if (fileDeprecatedFindings.length > 0 || raw.includes("dsaf-ignore")) {
      const applied = applyIgnores(fileDeprecatedFindings, raw, f.rel, {
        evaluatedRules: ["dsaf/deprecated-prop-used"],
        reportUnusedIgnores: Boolean(opts?.reportUnusedIgnores),
        profile: effProfile,
        ruleSet: effRuleSet,
        config: opts?.config,
      });
      allActiveFindings.push(...applied.active);
      allWaivedFindings.push(...applied.waived);
      if (applied.unusedIgnores?.length) allUnusedIgnores.push(...applied.unusedIgnores);
    }
  }

  const totalOpportunities = dsInstances + rawHtmlInstances;
  const componentAdoptionPct = totalOpportunities > 0 ? Number(((dsInstances / totalOpportunities) * 100).toFixed(1)) : null;

  // Informational only: never feeds componentAdoptionPct or dsaf/adoption-low.
  const indirect = { ...wrapperCollector.finalize(), filesSkipped: wrapperFilesSkipped };
  const wrapperOpportunities = totalOpportunities + indirect.dsInstances + indirect.rawHtmlInstances;
  const adoptionIncludingWrappers =
    wrapperOpportunities > 0 ? Number((((dsInstances + indirect.dsInstances) / wrapperOpportunities) * 100).toFixed(1)) : null;

  const components = [...componentBreakdownMap.values()]
    .map((c) => {
      const propsObj = {};
      for (const [k, v] of [...c.props.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "en"))) {
        propsObj[k] = v;
      }
      return {
        name: c.name,
        count: c.count,
        files: [...c.files].sort(),
        sources: [...c.sources].sort(),
        props: propsObj,
        propsSpreadCount: c.propsSpreadCount,
        inlineStyleOverrides: c.inlineStyleOverrides,
        classNameColorSpacingOverrides: c.classNameColorSpacingOverrides,
        deprecatedPropHits: c.deprecatedPropHits,
      };
    })
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "en"));

  const perComponentProps = {};
  for (const c of components) {
    perComponentProps[c.name] = c.props;
  }

  const rawHtmlBreakdown = [...rawHtmlBreakdownMap.values()]
    .map((r) => ({ tag: r.tag, count: r.count, files: [...r.files].sort() }))
    .sort((a, b) => b.count - a.count || RAW_HTML_ORDER.indexOf(a.tag) - RAW_HTML_ORDER.indexOf(b.tag));

  // Finalize Mode S Story Coverage
  const exportedComponents = [...exportedComponentMap.values()]
    .map((c) => ({
      name: c.name,
      file: c.file,
      covered: c.storyFiles.size > 0,
      storyFiles: [...c.storyFiles].sort(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, "en") || a.file.localeCompare(b.file, "en"));
  const exportedComponentsCount = exportedComponents.length;
  const coveredComponentsCount = exportedComponents.filter((c) => c.covered).length;
  const missingStoryDetails = exportedComponents.filter((c) => !c.covered).map((c) => ({ name: c.name, file: c.file }));
  const missingStories = [...new Set(missingStoryDetails.map((m) => m.name))].sort();
  const storyCoveragePct =
    storyCoverageApplicable && exportedComponentsCount > 0
      ? Number(((coveredComponentsCount / exportedComponentsCount) * 100).toFixed(1))
      : null;

  // Threshold Finish findings
  const scopeLabel = normScope || ".";
  if (totalOpportunities >= 10 && componentAdoptionPct !== null && componentAdoptionPct < 50) {
    allActiveFindings.push({
      file: scopeLabel,
      line: 1,
      ruleId: "dsaf/adoption-low",
      tier: "finish",
      severity: "note",
      componentAdoptionPct,
      dsInstances,
      rawHtmlInstances,
      totalOpportunities,
      message: `DS component adoption is ${componentAdoptionPct}% (${dsInstances}/${totalOpportunities} opportunities; < 50% threshold). Replace native <button>/<input>/<select>/<textarea>/<dialog>/<table> elements with DS primitives.`,
    });
  }
  if (storyCoverageApplicable && storyCoveragePct !== null && storyCoveragePct < 80) {
    const preview = missingStories.slice(0, 6).join(", ") + (missingStories.length > 6 ? ` (+${missingStories.length - 6} more)` : "");
    allActiveFindings.push({
      file: scopeLabel,
      line: 1,
      ruleId: "dsaf/story-coverage-gap",
      tier: "finish",
      severity: "note",
      storyCoveragePct,
      exportedComponentsCount,
      coveredComponentsCount,
      missingStories,
      message: `Mode S story coverage is ${storyCoveragePct}% (${coveredComponentsCount}/${exportedComponentsCount} exported components covered; < 80% threshold). Missing stories: ${preview}.`,
    });
  }

  // B7(d): the mode is recon's verdict (one criterion, classifyDesignSystemMode in recon.mjs). Without a repo to
  // analyse (a single file, or recon failed) the same function decides from the one signal this scan has.
  const finalMode =
    explicitMode ||
    (reconResult?.recommendedMode ? detectedMode : classifyDesignSystemMode({ dsDepCount: dsInstances > 0 ? 1 : 0 }).mode);

  const engineeringDiscipline = auditModeSEngineeringDiscipline(normScope ? scanRoot : absRoot, {
    mode: finalMode,
    precollectedFiles: opts.precollectedFiles,
    readText: readTextFn,
    config: opts.config,
    configBaseDir: opts.configBaseDir || absRoot,
    maxFileBytes: effectiveMaxFileBytes,
  });
  if (engineeringDiscipline.findings.length > 0) {
    allActiveFindings.push(...engineeringDiscipline.findings);
  }

  if (shouldApplyPolicy) {
    let gated = applyGateProfile(allActiveFindings, effProfile, { ruleSet: effRuleSet });
    let gatedWaived = applyGateProfile(allWaivedFindings, effProfile, { ruleSet: effRuleSet });
    if (opts.config) {
      gated = applyConfigRules(gated, opts.config);
      gatedWaived = applyConfigRules(gatedWaived, opts.config);
    }
    if (opts.waivers) {
      const waiverReportBase = isSingleFile ? dirname(scanRoot) : scanRoot;
      const cw = applyCentralWaivers(gated, opts.waivers, {
        allowFloorWaivers: Boolean(opts.config?.allowFloorWaivers),
        profile: effProfile,
        ruleSet: effRuleSet,
        config: opts.config,
        reportRoot: waiverReportBase,
        absPath: (f) => {
          const ff = String(f?.file || "");
          if (!ff) return isSingleFile ? scanRoot : waiverReportBase;
          if (isSingleFile) return ff === basename(scanRoot) ? scanRoot : resolve(waiverReportBase, ff);
          if (normScope && (ff === normScope || ff === ".")) return resolve(absRoot, ff);
          return resolve(scanRoot, ff);
        },
      });
      gated = cw.active;
      if (cw.waived.length > 0) gatedWaived.push(...cw.waived);
    }
    allActiveFindings.length = 0;
    allActiveFindings.push(...gated);
    allWaivedFindings.length = 0;
    allWaivedFindings.push(...gatedWaived);
  }
  const unusedOff = opts.config?.rules?.["dsaf/unused-ignore"] === "off";
  const malformedOff = opts.config?.rules?.["dsaf/waiver-malformed"] === "off";
  if (unusedOff || malformedOff) {
    for (let i = allUnusedIgnores.length - 1; i >= 0; i--) {
      const rid = allUnusedIgnores[i]?.ruleId;
      if ((unusedOff && rid === "dsaf/unused-ignore") || (malformedOff && rid === "dsaf/waiver-malformed")) {
        allUnusedIgnores.splice(i, 1);
      }
    }
    if (!shouldApplyPolicy) {
      for (let i = allActiveFindings.length - 1; i >= 0; i--) {
        const rid = allActiveFindings[i]?.ruleId;
        if ((unusedOff && rid === "dsaf/unused-ignore") || (malformedOff && rid === "dsaf/waiver-malformed")) {
          allActiveFindings.splice(i, 1);
        }
      }
    }
  }

  const findings = [...allActiveFindings].sort((a, b) => {
    const ra = TIER_RANK[a.tier] ?? 9;
    const rb = TIER_RANK[b.tier] ?? 9;
    if (ra !== rb) return ra - rb;
    const fc = String(a.file || "").localeCompare(String(b.file || ""), "en");
    if (fc !== 0) return fc;
    return (a.line || 0) - (b.line || 0);
  });

  const floorFindings = findings.filter((f) => f.tier === "floor").length;
  const reflexFindings = findings.filter((f) => f.tier === "reflex").length;
  const finishFindings = findings.filter((f) => f.tier === "finish").length;

  const deprecatedRulesObj = {};
  for (const [comp, pMap] of rules.deprecatedProps.entries()) {
    deprecatedRulesObj[comp] = [...pMap.keys()].sort();
  }

  return {
    schema: "dsaf-adoption/1",
    version: ADOPTION_VERSION,
    target: absRoot,
    scope: normScope || null,
    mode: finalMode,
    passed: floorFindings === 0,
    filesScanned: {
      total: allFiles.length,
      consumerFiles: consumerFilesScanned,
      dsSourceFiles: dsComponentFilesSet.size,
      storyFiles: storyFiles.length,
      protectedSkipped: protectedSkipped.length,
      testSkipped: testSkippedCount,
    },
    componentAdoptionPct,
    dsInstances,
    rawHtmlInstances,
    totalOpportunities,
    components,
    rawHtmlBreakdown,
    adoptionIncludingWrappers,
    indirect,
    propCensus: {
      perComponent: perComponentProps,
      propsSpreadCount,
      inlineStyleOverrides,
      classNameColorSpacingOverrides,
      deprecatedPropHits,
      deprecatedPropDetails,
      overrideDetails,
    },
    propsSpreadCount,
    inlineStyleOverrides,
    classNameColorSpacingOverrides,
    deprecatedPropHits,
    storyCoverage: {
      applicable: storyCoverageApplicable,
      storyCoveragePct,
      exportedComponentsCount,
      coveredComponentsCount,
      missingStories,
      missingStoryDetails,
      components: exportedComponents,
    },
    storyCoveragePct,
    exportedComponentsCount,
    coveredComponentsCount,
    missingStories,
    protectedFilesSkipped: protectedSkipped,
    engineeringDiscipline,
    rulesConfig: {
      filesLoaded: rules.filesLoaded.map((p) => toPosix(relative(absRoot, p) || basename(p))),
      componentSources: rules.componentSources,
      deprecatedProps: deprecatedRulesObj,
      protectedFilesCount: rules.protectedContexts.reduce((n, c) => n + c.patterns.length, 0),
    },
    summary: {
      passed: floorFindings === 0,
      floorFindings,
      reflexFindings,
      finishFindings,
      waivedFindings: allWaivedFindings.length,
      componentAdoptionPct,
      storyCoveragePct,
      dsInstances,
      rawHtmlInstances,
      totalOpportunities,
      propsSpreadCount,
      inlineStyleOverrides,
      classNameColorSpacingOverrides,
      deprecatedPropHits,
    },
    findings,
    waivedFindings: allWaivedFindings,
    ...(opts?.reportUnusedIgnores ? { unusedIgnores: allUnusedIgnores } : {}),
  };
}

/**
 * Validate shadcn / DS component `registry.json` schema and path safety (`dsaf/registry-schema-invalid`).
 */
export function validateRegistryJson(rootDir, opts = {}) {
  const absRoot = resolve(rootDir || ".");
  let rootReal;
  try {
    rootReal = (realpathSync.native || realpathSync)(absRoot);
  } catch {
    rootReal = absRoot;
  }
  const candPath = opts.registryPath ? resolve(opts.registryPath) : join(absRoot, "registry.json");
  let st;
  try {
    st = lstatSync(candPath);
  } catch {
    return { present: false, valid: true, itemCount: 0, errors: [], findings: [] };
  }
  const relFile = toPosix(relative(absRoot, candPath)) || "registry.json";
  const errors = [];
  let parsed = null;
  const parentReal = safeReal(dirname(candPath));
  const targetReal = safeReal(candPath);
  if (!parentReal || !isWithinDir(rootReal, parentReal) || st.isSymbolicLink() || !targetReal || !isWithinDir(rootReal, targetReal)) {
    if (!parentReal || !isWithinDir(rootReal, parentReal) || !targetReal || !isWithinDir(rootReal, targetReal)) {
      errors.push("registry.json symlink escapes repository root");
    }
  }
  if (errors.length === 0) {
    let targetSt = st;
    if (st.isSymbolicLink()) {
      try {
        targetSt = statSync(candPath);
      } catch {
        errors.push("registry.json symlink target could not be inspected");
      }
    }
    if (errors.length === 0 && !targetSt.isFile()) {
      errors.push("registry.json is not a regular file");
    } else if (errors.length === 0 && targetSt.size > 2_000_000) {
      errors.push(`registry.json exceeds 2 MB size limit (${targetSt.size} bytes)`);
    } else if (errors.length === 0) {
      try {
        const rawReg = typeof opts.readText === "function" ? opts.readText(candPath, 2_000_000) : undefined;
        if (rawReg === null) {
          errors.push("registry.json exceeds 2 MB size limit or could not be read");
        } else {
          parsed = JSON.parse(rawReg !== undefined ? rawReg : readFileSync(candPath, "utf8"));
        }
      } catch (err) {
        errors.push(`Invalid JSON in registry.json: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  let itemCount = 0;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    if (typeof parsed.name !== "string" || !parsed.name.trim()) {
      errors.push("Missing non-empty top-level `name` string");
    }
    if (!Array.isArray(parsed.items) || parsed.items.length === 0) {
      errors.push("Missing non-empty top-level `items` array");
    } else {
      itemCount = parsed.items.length;
      parsed.items.forEach((it, idx) => {
        if (!it || typeof it !== "object") {
          errors.push(`items[${idx}] must be an object`);
          return;
        }
        if (typeof it.name !== "string" || !it.name.trim()) errors.push(`items[${idx}].name must be a non-empty string`);
        if (typeof it.type !== "string" || !it.type.trim()) errors.push(`items[${idx}].type must be a non-empty string`);
        if (!Array.isArray(it.files) || it.files.length === 0) {
          errors.push(`items[${idx}].files must be a non-empty array`);
        } else {
          it.files.forEach((f, fIdx) => {
            const p = typeof f === "string" ? f : f?.path;
            if (typeof p !== "string" || !p.trim()) {
              errors.push(`items[${idx}].files[${fIdx}].path must be a non-empty string`);
              return;
            }
            const cleanP = p.trim();
            if (isAbsolute(cleanP) || cleanP.startsWith("/") || cleanP.split(/[\\/]/).includes("..")) {
              errors.push(`items[${idx}].files[${fIdx}].path contains unsafe traversal or absolute path '${cleanP}'`);
            }
            if (typeof f === "object" && (typeof f.type !== "string" || !f.type.trim())) {
              errors.push(`items[${idx}].files[${fIdx}].type must be a non-empty string`);
            }
          });
        }
      });
    }
  } else if (errors.length === 0) {
    errors.push("registry.json root must be a JSON object");
  }

  const findings = errors.map((msg) => ({
    ruleId: "dsaf/registry-schema-invalid",
    tier: "floor",
    severity: "error",
    file: relFile,
    line: 1,
    message: `registry.json schema failure: ${msg}`,
  }));

  return {
    present: true,
    valid: errors.length === 0,
    itemCount,
    errors,
    findings,
  };
}

const ANIMATION_LIB_FAMILIES = [
  ["framer-motion", "framer"],
  ["motion", "framer"],
  ["gsap", "gsap"],
  ["@react-spring/web", "react-spring"],
  ["animejs", "animejs"],
  ["lottie-web", "lottie"],
  ["@formkit/auto-animate", "auto-animate"],
];

/**
 * Mode S Enterprise Engineering Discipline checks (Wave 7):
 * - RSC barrel `'use client'` check (`dsaf/rsc-barrel-use-client`, Floor)
 * - Optional peer static import isolation (`dsaf/optional-peer-leak`, Reflex)
 * - Competing animation library duplication (`dsaf/duplicate-animation-lib`, Reflex)
 * - Built CSS/JS gzip bundle budget (`dsaf/bundle-gzip-budget`, Reflex)
 * - `registry.json` schema validation (`dsaf/registry-schema-invalid`, Floor)
 */
export function auditModeSEngineeringDiscipline(rootDir, opts = {}) {
  const absRoot = resolve(rootDir || ".");
  const isModeS = opts.mode === "S" || opts.force === true;
  const effectiveMaxFileBytes =
    typeof opts.maxFileBytes === "number" && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes >= 0
      ? opts.maxFileBytes
      : typeof opts.config?.maxFileSize === "number" && Number.isFinite(opts.config.maxFileSize) && opts.config.maxFileSize >= 0
      ? opts.config.maxFileSize
      : 1_000_000;
  const cfgIgnorePred = opts.config?.ignores?.length ? ignoreMatcher(opts.config) : null;
  const cfgBaseDir = opts.config?.path ? dirname(opts.config.path) : opts.configBaseDir ? resolve(opts.configBaseDir) : absRoot;
  const isConfigIgnoredAbs = (absPath) => {
    if (!cfgIgnorePred || !absPath) return false;
    const relCfg = toPosix(relative(cfgBaseDir, absPath));
    return Boolean(relCfg && relCfg !== ".." && !relCfg.startsWith("../") && !isAbsolute(relCfg) && cfgIgnorePred(relCfg));
  };
  const maxCssGzipBytes =
    typeof opts.maxCssGzipBytes === "number" && Number.isFinite(opts.maxCssGzipBytes) ? opts.maxCssGzipBytes : 30 * 1024;
  const maxJsGzipBytes =
    typeof opts.maxJsGzipBytes === "number" && Number.isFinite(opts.maxJsGzipBytes) ? opts.maxJsGzipBytes : 150 * 1024;
  const regAbs = opts.registryPath ? resolve(opts.registryPath) : join(absRoot, "registry.json");
  const registry = isConfigIgnoredAbs(regAbs)
    ? { present: false, valid: true, itemCount: 0, errors: [], findings: [] }
    : validateRegistryJson(absRoot, opts);

  if (!isModeS || !existsSync(absRoot)) {
    return {
      applicable: false,
      mode: opts.mode || null,
      registry,
      rscBarrelViolations: [],
      optionalPeerLeaks: [],
      animationFamilies: [],
      bundleOverages: [],
      findings: [...registry.findings],
      passed: registry.valid,
    };
  }

  let rootReal;
  try {
    rootReal = (realpathSync.native || realpathSync)(absRoot);
  } catch {
    rootReal = absRoot;
  }

  const findings = [...registry.findings];
  const rscBarrelViolations = [];
  const optionalPeerLeaks = [];
  const bundleOverages = [];
  const animationFamilies = new Set();

  const MODE_S_SKIP_DIRS = new Set([".git", "node_modules", ".dsaf", "coverage", "dist", "build", ".next", "storybook-static"]);
  const walk = (dirAbs, depth = 0, skipBuild = true) => {
    if (depth > 8) return [];
    let entries = [];
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return [];
    }
    const out = [];
    for (const ent of entries) {
      if (ent.name === ".git" || ent.name === "node_modules" || ent.name === ".dsaf" || ent.name === "coverage") continue;
      if (skipBuild && (ent.name === "dist" || ent.name === "build" || ent.name === ".next" || ent.name === "storybook-static")) continue;
      const full = join(dirAbs, ent.name);
      try {
        const real = (realpathSync.native || realpathSync)(full);
        const relCheck = relative(rootReal, real);
        if (relCheck === ".." || relCheck.startsWith(`..${sep}`) || isAbsolute(relCheck)) continue;
      } catch {
        continue;
      }
      if (ent.isDirectory()) out.push(...walk(full, depth + 1, skipBuild));
      else if (ent.isFile()) out.push(full);
    }
    return out;
  };

  let nonBuildFiles = null;
  if (Array.isArray(opts.precollectedFiles)) {
    nonBuildFiles = [];
    for (const item of opts.precollectedFiles) {
      const abs = typeof item === "string" ? resolve(absRoot, item) : item?.abs || item?.full;
      if (!abs) continue;
      const relRaw = relative(absRoot, abs);
      if (!relRaw || relRaw === "." || relRaw === ".." || relRaw.startsWith(`..${sep}`) || isAbsolute(relRaw)) continue;
      const segs = toPosix(relRaw).split("/");
      if (segs.length > 9) continue;
      if (segs.slice(0, -1).some((s) => MODE_S_SKIP_DIRS.has(s))) continue;
      const real = (typeof item === "object" && item?.real) || safeReal(abs);
      if (!real) continue;
      const relCheck = relative(rootReal, real);
      if (relCheck === ".." || relCheck.startsWith(`..${sep}`) || isAbsolute(relCheck)) continue;
      if (!isConfigIgnoredAbs(abs)) nonBuildFiles.push(abs);
    }
  } else {
    nonBuildFiles = walk(absRoot, 0, true).filter((p) => !isConfigIgnoredAbs(p));
  }

  // 1. Package inspection (animation libraries & optional peers)
  const optionalPeers = new Set();
  const entryCandidates = [];
  const pkgPaths = nonBuildFiles.filter((p) => basename(p) === "package.json");
  for (const pkgPath of pkgPaths) {
    try {
      const rawPkg = readTextWithCache(pkgPath, opts.readText, 512_000);
      if (rawPkg === null) continue;
      const pkg = JSON.parse(rawPkg);
      const pkgDir = dirname(pkgPath);
      const declared = { ...(pkg.dependencies || {}), ...(pkg.peerDependencies || {}) };
      for (const [depName, fam] of ANIMATION_LIB_FAMILIES) {
        if (Object.prototype.hasOwnProperty.call(declared, depName)) animationFamilies.add(fam);
      }
      const meta = pkg.peerDependenciesMeta || {};
      for (const [peerName, info] of Object.entries(meta)) {
        if (info && info.optional === true) optionalPeers.add(peerName);
      }
      if (typeof pkg.main === "string" && pkg.main.trim()) entryCandidates.push(resolve(pkgDir, pkg.main.trim()));
      if (typeof pkg.module === "string" && pkg.module.trim()) entryCandidates.push(resolve(pkgDir, pkg.module.trim()));
    } catch {}
  }

  if (animationFamilies.size >= 2) {
    const fams = [...animationFamilies].sort();
    findings.push({
      ruleId: "dsaf/duplicate-animation-lib",
      tier: "reflex",
      severity: "warning",
      file: "package.json",
      line: 1,
      message: `Mode S package declares ${fams.length} competing animation libraries (${fams.join(", ")}); standardize on one motion runtime or CSS motion tokens.`,
    });
  }

  // 2. Barrel files ('use client' blanket directive + transitive optional-peer BFS graph)
  const sourceFiles = nonBuildFiles.filter((p) => /\.(?:[cm]?[jt]sx?)$/i.test(p) && !TEST_OR_FIXTURE_RE.test(relative(absRoot, p).split(sep).join("/")));
  const sourceSet = new Set(sourceFiles);
  const sourceContentMap = new Map();
  const seenPeerLeaks = new Set();

  const resolveLocalImport = (fromFile, spec) => {
    if (!spec || !/^\.\.?(?:\/|$)/.test(spec)) return null;
    const base = resolve(dirname(fromFile), spec);
    const tryList = [base];
    const exts = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
    const baseExt = extname(base).toLowerCase();
    if (/^\.(?:[cm]?jsx?)$/.test(baseExt)) {
      const stem = base.slice(0, -baseExt.length);
      for (const tx of [".ts", ".tsx", ".mts", ".cts"]) tryList.push(stem + tx);
    }
    for (const ex of exts) tryList.push(base + ex);
    for (const ex of exts) tryList.push(join(base, `index${ex}`));
    for (const cand of tryList) {
      if (sourceSet.has(cand)) return cand;
    }
    return null;
  };

  const extractRuntimeSpecifiers = (cleanCode) => {
    // Drop TS type-only imports/exports so `import type { X } from "optional-peer"` never triggers runtime leak warnings.
    const runtimeOnly = String(cleanCode || "")
      .replace(/^\s*import\s+type\b[^\n;]*;?/gm, " ")
      .replace(/^\s*export\s+type\b[^\n;]*;?/gm, " ");
    const specs = [];
    for (const hit of scanStaticImportsLinear(runtimeOnly, { allowSideEffect: true })) {
      specs.push(hit.source);
    }
    const expRe = /(?:^|[;\r\n}])[ \t]*export\s+(?=\*|\{)/g;
    let expScanUntil = 0;
    for (const m of runtimeOnly.matchAll(expRe)) {
      if (m.index < expScanUntil) continue;
      let p = m.index + m[0].length;
      if (runtimeOnly[p] === "*") {
        p++;
      } else if (runtimeOnly[p] === "{") {
        let q = null;
        p++;
        while (p < runtimeOnly.length && runtimeOnly[p] !== "}" && runtimeOnly[p] !== ";") {
          if (q) {
            if (runtimeOnly[p] === "\\" && p + 1 < runtimeOnly.length) {
              p += 2;
              continue;
            }
            if (runtimeOnly[p] === q || runtimeOnly[p] === "\n") q = null;
          } else if (runtimeOnly[p] === '"' || runtimeOnly[p] === "'") q = runtimeOnly[p];
          else if (runtimeOnly[p] === "\n") {
            let np = p + 1;
            while (np < runtimeOnly.length && (runtimeOnly[np] === " " || runtimeOnly[np] === "\t")) np++;
            if (/^(?:import|export|const|let|var|function|class)\b/.test(runtimeOnly.slice(np, np + 12))) {
              expScanUntil = p;
              p = -1;
              break;
            }
          }
          p++;
        }
        if (p < 0 || runtimeOnly[p] !== "}") {
          if (p >= 0) expScanUntil = p;
          continue;
        }
        p++;
      }
      while (p < runtimeOnly.length && /\s/.test(runtimeOnly[p])) p++;
      if (runtimeOnly.startsWith("from", p) && /\s/.test(runtimeOnly[p + 4] || "")) {
        let qPos = p + 4;
        while (qPos < runtimeOnly.length && /\s/.test(runtimeOnly[qPos])) qPos++;
        const qt = runtimeOnly[qPos];
        if (qt === '"' || qt === "'") {
          const endQ = runtimeOnly.indexOf(qt, qPos + 1);
          const nlIdx = runtimeOnly.indexOf("\n", qPos + 1);
          if (endQ !== -1 && (nlIdx === -1 || endQ < nlIdx)) {
            specs.push(runtimeOnly.slice(qPos + 1, endQ));
            expScanUntil = endQ + 1;
            continue;
          }
        }
      }
      expScanUntil = p;
    }
    for (const m of runtimeOnly.matchAll(/\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g)) {
      specs.push(m[1]);
    }
    return specs;
  };

  for (const sf of sourceFiles) {
    const rel = toPosix(relative(absRoot, sf));
    const base = basename(sf).toLowerCase();
    const isIndex = /^index\.(?:[cm]?[jt]sx?)$/.test(base);
    let raw = "";
    try {
      const loaded = readTextWithCache(sf, opts.readText, effectiveMaxFileBytes);
      if (loaded === null) continue;
      raw = loaded;
    } catch {
      continue;
    }
    const clean = stripCommentsPreservingLines(raw);
    sourceContentMap.set(sf, { rel, isIndex, raw, clean, specs: extractRuntimeSpecifiers(clean) });

    const trimmedStart = raw.replace(/^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/, "");
    if (isIndex && /^["']use client["']\s*;?/.test(trimmedStart)) {
      const reExportCount = (clean.match(/\bexport\b(?:\s+\*|\s+\{[^};]{1,4000}\})\s+from\s+["'][^"'\n]+["']/g) || []).length;
      if (reExportCount >= 2) {
        rscBarrelViolations.push({ file: rel, reExports: reExportCount });
        findings.push({
          ruleId: "dsaf/rsc-barrel-use-client",
          tier: "floor",
          severity: "error",
          file: rel,
          line: 1,
          message: `Barrel file '${rel}' places 'use client' above ${reExportCount} re-exports; move 'use client' into leaf client components so RSC tree-shaking works.`,
        });
      }
    }
  }

  if (optionalPeers.size > 0) {
    for (const [sf, info] of sourceContentMap.entries()) {
      const isCoreEntry = info.isIndex || entryCandidates.some((ep) => ep === sf);
      if (!isCoreEntry) continue;
      const queue = [{ file: sf, chain: [info.rel], depth: 0 }];
      const visited = new Set([sf]);
      while (queue.length > 0) {
        const cur = queue.shift();
        const node = sourceContentMap.get(cur.file);
        if (!node) continue;
        for (const spec of node.specs) {
          if (/^\.\.?(?:\/|$)/.test(spec)) {
            if (cur.depth < 6) {
              const targetSf = resolveLocalImport(cur.file, spec);
              if (targetSf && !visited.has(targetSf)) {
                visited.add(targetSf);
                const targetInfo = sourceContentMap.get(targetSf);
                queue.push({ file: targetSf, chain: [...cur.chain, targetInfo?.rel || toPosix(relative(absRoot, targetSf))], depth: cur.depth + 1 });
              }
            }
            continue;
          }
          for (const peer of optionalPeers) {
            if (spec === peer || spec.startsWith(`${peer}/`)) {
              const dedupeKey = `${info.rel}\0${peer}`;
              if (seenPeerLeaks.has(dedupeKey)) continue;
              seenPeerLeaks.add(dedupeKey);
              const viaChain = cur.chain.length > 1 ? cur.chain.slice(1).join(" -> ") : null;
              optionalPeerLeaks.push({ file: info.rel, peer, ...(viaChain ? { via: viaChain } : {}) });
              findings.push({
                ruleId: "dsaf/optional-peer-leak",
                tier: "reflex",
                severity: "warning",
                file: info.rel,
                line: 1,
                message: viaChain
                  ? `Core entrypoint '${info.rel}' transitively imports optional peerDependency '${peer}' (via ${viaChain}); isolate or lazy-import optional peer adapters.`
                  : `Core entrypoint '${info.rel}' statically imports optional peerDependency '${peer}'; isolate or lazy-import optional peer adapters.`,
              });
            }
          }
        }
      }
    }
  }

  // 3. Built dist/ / build/ gzip bundle budget
  for (const outSub of ["dist", "build"]) {
    const outDir = join(absRoot, outSub);
    if (!existsSync(outDir)) continue;
    for (const asset of walk(outDir, 0, false)) {
      if (isConfigIgnoredAbs(asset)) continue;
      const ext = extname(asset).toLowerCase();
      if (ext !== ".css" && ext !== ".js" && ext !== ".mjs") continue;
      let buf;
      try {
        const ast = statSync(asset);
        if (!ast.isFile() || ast.size > 20_000_000) continue;
        buf = readFileSync(asset);
      } catch {
        continue;
      }
      const gz = gzipSync(buf).length;
      const limit = ext === ".css" ? maxCssGzipBytes : maxJsGzipBytes;
      if (gz > limit) {
        const relAsset = toPosix(relative(absRoot, asset));
        bundleOverages.push({ file: relAsset, gzipBytes: gz, budgetBytes: limit });
        findings.push({
          ruleId: "dsaf/bundle-gzip-budget",
          tier: "reflex",
          severity: "warning",
          file: relAsset,
          line: 1,
          message: `Built ${ext.slice(1).toUpperCase()} bundle '${relAsset}' gzip size is ${(gz / 1024).toFixed(1)} KB (exceeds ${(limit / 1024).toFixed(1)} KB budget).`,
        });
      }
    }
  }

  return {
    applicable: true,
    mode: opts.mode || "S",
    registry,
    rscBarrelViolations,
    optionalPeerLeaks,
    animationFamilies: [...animationFamilies].sort(),
    bundleOverages,
    findings,
    passed: findings.every((f) => f.tier !== "floor"),
  };
}

/** Render a human-readable Markdown report from a scanAdoption result. */
export function renderAdoptionMarkdown(report) {
  const adoptStr = report.componentAdoptionPct == null ? "N/A" : `${report.componentAdoptionPct}%`;
  const storyStr = report.storyCoveragePct == null ? "N/A" : `${report.storyCoveragePct}%`;
  const lines = [
    `# DSAF Component Adoption & Story Coverage Report (v${report.version || ADOPTION_VERSION})`,
    "",
    `- **Target:** ${formatMdCodeSpan(report.target, false)}`,
    ...(report.scope ? [`- **Scope:** ${formatMdCodeSpan(report.scope, false)}`] : []),
    `- **Detected Mode:** ${formatMdCodeSpan(`Mode ${report.mode || "P"}`, false)}`,
    `- **Component Adoption:** **${adoptStr}** (${report.dsInstances} DS instances / ${report.totalOpportunities} opportunities; ${report.rawHtmlInstances} raw HTML elements)`,
    `- **Override & Prop Census:** \`{...props}\` spreads=${report.propsSpreadCount} · inline \`style\` overrides=${report.inlineStyleOverrides} · \`className\` color/spacing overrides=${report.classNameColorSpacingOverrides} · deprecated prop hits=${report.deprecatedPropHits}`,
    `- **Story Coverage (Mode S):** **${storyStr}** (${report.coveredComponentsCount}/${report.exportedComponentsCount} exported components)`,
    `- **Files Scanned:** consumer=${report.filesScanned?.consumerFiles ?? 0}, dsSources=${report.filesScanned?.dsSourceFiles ?? 0}, stories=${report.filesScanned?.storyFiles ?? 0}, protectedSkipped=${report.filesScanned?.protectedSkipped ?? 0}`,
    "",
  ];

  lines.push("## DS Component Breakdown", "");
  if (!report.components || report.components.length === 0) {
    lines.push("_No Design System component usages detected._", "");
  } else {
    lines.push(
      "| Component | Usages | Files | Top Props | Spreads | Style Overrides | Class Overrides | Deprecated |",
      "|---|---:|---:|---|---:|---:|---:|---:|"
    );
    for (const c of report.components) {
      const topProps = Object.entries(c.props || {})
        .slice(0, 5)
        .map(([k, v]) => `${k}(${v})`)
        .join(", ") || "-";
      lines.push(
        `| ${escMdProseCell(c.name)} | ${c.count} | ${c.files.length} | ${escMdProseCell(topProps)} | ${c.propsSpreadCount} | ${c.inlineStyleOverrides} | ${c.classNameColorSpacingOverrides} | ${c.deprecatedPropHits} |`
      );
    }
    lines.push("");
  }

  if (report.rawHtmlBreakdown && report.rawHtmlBreakdown.length > 0) {
    lines.push("## Raw Native Interactive Elements", "");
    lines.push("| Element | Count | Files |", "|---|---:|---|");
    for (const r of report.rawHtmlBreakdown) {
      const fList = r.files.slice(0, 4).join(", ") + (r.files.length > 4 ? ` (+${r.files.length - 4})` : "");
      lines.push(`| ${formatMdCodeSpan(`<${r.tag}>`, true)} | ${r.count} | ${escMdProseCell(fList)} |`);
    }
    lines.push("");
  }

  const ind = report.indirect;
  if (ind && (ind.wrappers?.length || ind.rawWrappers?.length || ind.unresolved?.length)) {
    const inclStr = report.adoptionIncludingWrappers == null ? "N/A" : `${report.adoptionIncludingWrappers}%`;
    lines.push("## Indirect adoption through local wrappers (informational)", "");
    lines.push(
      `- **Adoption including wrappers:** **${inclStr}** (direct ${adoptStr}; +${ind.dsInstances} design-system instances and +${ind.rawHtmlInstances} raw elements through local wrappers, one level deep; gating still uses the direct number)`
    );
    const fmtList = (items, fmt) => items.slice(0, 10).map(fmt).join(", ") + (items.length > 10 ? ` (+${items.length - 10} more)` : "");
    if (ind.wrappers?.length) {
      lines.push(`- **Design-system wrappers (${ind.wrappers.length}):** ${fmtList(ind.wrappers, (w) => `${formatMdCodeSpan(w.name, false)} -> ${formatMdCodeSpan(w.component, false)} x${w.instances}`)}`);
    }
    if (ind.rawWrappers?.length) {
      lines.push(
        `- **Local components that bypass the design system (${ind.rawWrappers.length}):** ${fmtList(ind.rawWrappers, (w) => `${formatMdCodeSpan(w.name, false)} (${formatMdCodeSpan(`<${w.element}>`, false)}, ${formatMdCodeSpan(`${w.file}:${w.line}`, false)}) x${w.instances}`)}`
      );
    }
    if (ind.unresolved?.length) {
      lines.push(`- **Unresolved (${ind.unresolved.length}):** ${fmtList(ind.unresolved, (u) => `${formatMdCodeSpan(u.name, false)} (${escMdProseInline(u.reason)})`)}`);
    }
    lines.push("");
  }

  if (report.storyCoverage?.applicable) {
    lines.push("## Mode S Story Coverage", "");
    if (report.missingStories && report.missingStories.length > 0) {
      lines.push(`- **Missing Stories (${report.missingStories.length}):** ${report.missingStories.map((m) => formatMdCodeSpan(m, false)).join(", ")}`, "");
    } else if (report.exportedComponentsCount > 0) {
      lines.push("- All exported UI components have matching Storybook stories.", "");
    } else {
      lines.push("_No exported UI components detected in Mode S paths._", "");
    }
  }

  if (report.findings && report.findings.length > 0) {
    lines.push("## Findings", "");
    for (const f of report.findings) {
      lines.push(`- **[${String(f.tier || "finish").toUpperCase()}]** ${formatMdCodeSpan(f.ruleId, false)} (${formatMdCodeSpan(`${f.file}:${f.line || 1}`, false)}): ${escMdProseInline(f.message)}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

/** Wrapper-aware (indirect) adoption: detection, use counting, limits, and proof that the direct numbers are unchanged. */
function runWrapperSelfTest(scratch) {
  const write = (root, rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  const pkg = JSON.stringify({ name: "wrap-app", private: true, dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } });

  // W1. The T5 benchmark project, inline: direct counts stay 9 / 7 / 56.3% and every pre-existing field is still emitted.
  const t5 = join(scratch, "wrap-t5");
  write(t5, "package.json", JSON.stringify({ name: "acme-portal", private: true, dependencies: { react: "^19.0.0", "@acme/ui": "^3.0.0" } }));
  write(t5, "src/components/LegacyTextarea.tsx", `export function LegacyTextarea(props: any) {\n  return <textarea rows={4} {...props} />;\n}\n`);
  write(t5, "src/components/PrimaryButton.tsx", `import { Button } from "@acme/ui";\n\nexport function PrimaryButton(props: any) {\n  return <Button variant="primary" {...props} />;\n}\n`);
  write(
    t5,
    "src/pages/Billing.tsx",
    `import { Button, Input, Modal } from "@acme/ui";\n\nexport function Billing(props: any) {\n  return (\n    <main>\n      <h1>Billing</h1>\n      <Input name="card" label="Card number" />\n      <Input name="cvc" label="CVC" />\n      <Button onClick={props.onPay}>Pay</Button>\n      <button type="button" className="link" onClick={props.onCancel}>Cancel</button>\n      <Modal open={props.open} title="Confirm">\n        <Button variant="danger" onClick={props.onConfirm}>Confirm</Button>\n      </Modal>\n    </main>\n  );\n}\n`
  );
  write(
    t5,
    "src/pages/Profile.tsx",
    `import { Button as Btn } from "@acme/ui";\nimport * as UI from "@acme/ui";\n\nexport function Profile(props: any) {\n  return (\n    <form>\n      <UI.Input name="name" label="Name" />\n      <input type="text" name="nickname" aria-label="Nickname" />\n      <select name="tz" aria-label="Time zone">\n        <option>UTC</option>\n      </select>\n      <Btn type="submit">Save</Btn>\n      <button type="reset">Reset</button>\n    </form>\n  );\n}\n`
  );
  write(
    t5,
    "src/pages/Reports.tsx",
    `import { Table } from "@acme/ui";\nimport { PrimaryButton } from "../components/PrimaryButton";\n\nexport function Reports(props: any) {\n  return (\n    <section>\n      <Table rows={props.rows} />\n      <table>\n        <tbody>\n          <tr><td>Legacy</td></tr>\n        </tbody>\n      </table>\n      <PrimaryButton onClick={props.onExport}>Export</PrimaryButton>\n      <dialog open={props.help}>Help</dialog>\n    </section>\n  );\n}\n`
  );
  const t5r = scanAdoption(t5);
  assert.equal(t5r.dsInstances, 9, "W1: direct design-system instances unchanged (T5 truth 9)");
  assert.equal(t5r.rawHtmlInstances, 7, "W1: raw elements unchanged (T5 truth 7)");
  assert.equal(t5r.componentAdoptionPct, 56.3, "W1: headline adoption unchanged (T5 truth 56.3%)");
  assert.equal(t5r.summary.componentAdoptionPct, 56.3, "W1: summary adoption unchanged");
  const preExistingKeys = [
    "schema", "version", "target", "scope", "mode", "passed", "filesScanned", "componentAdoptionPct", "dsInstances",
    "rawHtmlInstances", "totalOpportunities", "components", "rawHtmlBreakdown", "propCensus", "propsSpreadCount",
    "inlineStyleOverrides", "classNameColorSpacingOverrides", "deprecatedPropHits", "storyCoverage", "storyCoveragePct",
    "exportedComponentsCount", "coveredComponentsCount", "missingStories", "protectedFilesSkipped", "engineeringDiscipline",
    "rulesConfig", "summary", "findings", "waivedFindings",
  ];
  assert.deepEqual(
    Object.keys(t5r).sort(),
    [...preExistingKeys, "adoptionIncludingWrappers", "indirect"].sort(),
    "W1: every pre-existing top-level field is kept; only adoptionIncludingWrappers and indirect are added"
  );
  assert.deepEqual(
    t5r.indirect.wrappers.map((w) => [w.name, w.component, w.instances]),
    [["PrimaryButton", "Button", 1]],
    "W1: T5's PrimaryButton is a Button wrapper used once"
  );
  assert.deepEqual(t5r.indirect.rawWrappers.map((w) => [w.name, w.element, w.instances]), [["LegacyTextarea", "textarea", 0]]);
  assert.equal(t5r.adoptionIncludingWrappers, 58.8, "W1: (9 + 1) / (16 + 1) = 58.8%");

  // W2. Wrapper detection and use counting across files.
  const app = join(scratch, "wrap-app");
  write(app, "package.json", pkg);
  // Alias import of the design-system package inside the wrapper; used 3 times from 2 files.
  write(app, "src/components/PrimaryButton.tsx", `import { Button as DsButton } from "@acme/ui";\nexport function PrimaryButton(props: any) {\n  return <DsButton variant="primary" {...props} />;\n}\n`);
  // Namespace import + forwardRef with generics.
  write(
    app,
    "src/components/Field.tsx",
    `import * as React from "react";\nimport * as UI from "@acme/ui";\nexport const Field = React.forwardRef<HTMLInputElement, { label: string }>((props, ref) => (\n  <UI.Input ref={ref} {...props} />\n));\n`
  );
  // memo(function) + default export + fragment + a null branch.
  write(
    app,
    "src/components/Card.tsx",
    `import { memo } from "react";\nimport { Card as C } from "@acme/ui";\nconst FancyCard = memo(function FancyCard(props: any) {\n  if (!props.show) return null;\n  const label = props.items.map((i: any) => { return i.name; });\n  return (\n    <>\n      <C {...props}>{label}</C>\n    </>\n  );\n});\nexport default FancyCard;\n`
  );
  // Raw wrapper: a local button built on <button>.
  write(app, "src/components/RawButton.tsx", `export function RawButton(props: any) {\n  return <button className="btn" {...props} />;\n}\n`);
  // Not a wrapper: the design-system component sits inside a larger layout.
  write(
    app,
    "src/components/SettingsPanel.tsx",
    `import { Button } from "@acme/ui";\nexport function SettingsPanel() {\n  return (\n    <div className="panel">\n      <h2>Settings</h2>\n      <Button>Save</Button>\n    </div>\n  );\n}\n`
  );
  // Transparent tooltip around a single design-system child.
  write(
    app,
    "src/components/TipButton.tsx",
    `import { Button, Tooltip } from "@acme/ui";\nexport const TipButton = (props: any) => (\n  <Tooltip content="Don't (worry)">\n    <Button {...props} />\n  </Tooltip>\n);\n`
  );
  // Ternary where both branches agree, and one where they do not.
  write(
    app,
    "src/components/Toggle.tsx",
    `import { Switch, Button } from "@acme/ui";\nexport function Toggle({ on }: any) {\n  return on ? <Switch checked /> : <Switch />;\n}\nexport function Mixed({ a }: any) {\n  return a ? <Button /> : <div />;\n}\n`
  );
  // Wrapper of a wrapper: reported as unresolved, never attributed.
  write(app, "src/components/BigFancy.tsx", `import Fancy from "./Card";\nexport function BigFancy(props: any) {\n  return <Fancy size="lg" {...props} />;\n}\n`);
  // Barrel re-exports.
  write(app, "src/components/index.ts", `export { RawButton } from "./RawButton";\nexport * from "./TipButton";\n`);
  write(
    app,
    "src/pages/Home.tsx",
    [
      `import { PrimaryButton } from "../components/PrimaryButton";`,
      `import Fancy from "@/components/Card";`,
      `import { RawButton, TipButton } from "../components";`,
      `import { Field } from "../components/Field";`,
      `import { SettingsPanel } from "../components/SettingsPanel";`,
      `import { BigFancy } from "../components/BigFancy";`,
      `export function Home() {`,
      `  return (`,
      `    <main>`,
      `      <PrimaryButton>A</PrimaryButton>`,
      `      <PrimaryButton>B</PrimaryButton>`,
      `      <Fancy show items={[]} />`,
      `      <RawButton />`,
      `      <TipButton />`,
      `      <Field label="Name" />`,
      `      <SettingsPanel />`,
      `      <BigFancy />`,
      `    </main>`,
      `  );`,
      `}`,
    ].join("\n") + "\n"
  );
  write(
    app,
    "src/pages/About.tsx",
    `import { PrimaryButton } from "../components/PrimaryButton";\nimport { Toggle } from "../components/Toggle";\nexport const About = () => (\n  <section>\n    <PrimaryButton>C</PrimaryButton>\n    <Toggle on />\n  </section>\n);\n`
  );
  const wr = scanAdoption(app);
  const byName = new Map(wr.indirect.wrappers.map((w) => [w.name, w]));
  assert.deepEqual(
    [...byName.keys()].sort(),
    ["FancyCard", "Field", "PrimaryButton", "TipButton", "Toggle"],
    `W2: design-system wrappers detected (got ${[...byName.keys()].join(", ")})`
  );
  const pb = byName.get("PrimaryButton");
  assert.equal(pb.component, "Button", "W2: alias import resolves to the canonical design-system name");
  assert.equal(pb.source, "@acme/ui");
  assert.equal(pb.instances, 3, "W2: PrimaryButton used three times");
  assert.deepEqual(pb.files, ["src/pages/About.tsx", "src/pages/Home.tsx"], "W2: from two files");
  assert.equal(byName.get("Field").component, "Input", "W2: namespace import + forwardRef");
  assert.equal(byName.get("Field").instances, 1);
  assert.equal(byName.get("FancyCard").component, "Card", "W2: memo + fragment + null branch");
  assert.equal(byName.get("FancyCard").instances, 2, "W2: default export imported as Fancy (Home) plus the use inside BigFancy");
  assert.equal(byName.get("TipButton").component, "Button", "W2: tooltip with one element child is transparent");
  assert.equal(byName.get("TipButton").instances, 1, "W2: TipButton resolved through `export *` in a barrel");
  assert.equal(byName.get("Toggle").component, "Switch", "W2: agreeing ternary branches");
  assert.deepEqual(
    wr.indirect.rawWrappers.map((w) => [w.name, w.element, w.instances, w.files]),
    [["RawButton", "button", 1, ["src/pages/Home.tsx"]]],
    "W2: raw wrapper used once through a named barrel re-export"
  );
  const unresolved = new Map(wr.indirect.unresolved.map((u) => [u.name, u]));
  assert.deepEqual([...unresolved.keys()].sort(), ["BigFancy", "Mixed"], "W2: wrapper-of-wrapper and mixed branches are unresolved");
  assert.match(unresolved.get("BigFancy").reason, /one level/);
  assert.equal(unresolved.get("BigFancy").instances, 1, "W2: unresolved wrappers still report their use count");
  assert.equal(wr.indirect.wrappers.some((w) => w.name === "SettingsPanel") || unresolved.has("SettingsPanel"), false, "W2: a layout that merely contains a DS component is not a wrapper");
  assert.equal(wr.indirect.dsInstances, 8, "W2: 3 PrimaryButton + 2 FancyCard + 1 Field + 1 TipButton + 1 Toggle");
  assert.equal(wr.indirect.rawHtmlInstances, 1);
  assert.deepEqual(wr.indirect.byComponent, [
    { name: "Button", count: 4 },
    { name: "Card", count: 2 },
    { name: "Input", count: 1 },
    { name: "Switch", count: 1 },
  ]);
  assert.equal(wr.dsInstances, 9, "W2: direct counts are computed exactly as before");
  assert.equal(wr.rawHtmlInstances, 1);
  assert.equal(wr.componentAdoptionPct, 90);
  assert.equal(wr.adoptionIncludingWrappers, 89.5, "W2: (9 + 8) / (10 + 8 + 1)");
  const md = renderAdoptionMarkdown(wr);
  assert.match(md, /Indirect adoption through local wrappers/, "W2: text output has the wrapper section");
  assert.match(md, /RawButton/, "W2: text output lists raw wrappers");

  // W3. Gating keeps the direct percentage: 40% direct fires dsaf/adoption-low even though wrappers lift it to 70%.
  const gate = join(scratch, "wrap-gate");
  write(gate, "package.json", pkg);
  write(gate, "src/components/Primary.tsx", `import { Button } from "@acme/ui";\nexport const Primary = (p: any) => <Button {...p} />;\n`);
  write(
    gate,
    "src/pages/Page.tsx",
    `import { Button } from "@acme/ui";\nimport { Primary } from "../components/Primary";\nexport function Page() {\n  return (\n    <main>\n      <Button /><Button /><Button />\n      <button /><button /><button /><button /><button /><button />\n      ${"<Primary />".repeat(10)}\n    </main>\n  );\n}\n`
  );
  const gr = scanAdoption(gate);
  assert.equal(gr.componentAdoptionPct, 40, "W3: direct adoption 4/10");
  assert.equal(gr.adoptionIncludingWrappers, 70, "W3: wrapper-inclusive 14/20");
  assert.equal(gr.findings.some((f) => f.ruleId === "dsaf/adoption-low" && f.componentAdoptionPct === 40), true, "W3: dsaf/adoption-low still uses the direct percentage");
}

function runSelfTest() {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-adoption-test-"));
  try {
    // 1. React/TSX Consumer Adoption + Prop Usage + Overrides + Deprecated Props + protectedFiles
    const reactProj = join(scratch, "react-app");
    mkdirSync(join(reactProj, ".dsaf"), { recursive: true });
    mkdirSync(join(reactProj, "src/components/ui"), { recursive: true });
    mkdirSync(join(reactProj, "src/pages"), { recursive: true });
    mkdirSync(join(reactProj, "src/legacy"), { recursive: true });
    mkdirSync(join(reactProj, "node_modules/fake-pkg"), { recursive: true });
    mkdirSync(join(reactProj, "dist"), { recursive: true });

    writeFileSync(
      join(reactProj, "package.json"),
      JSON.stringify({ name: "web-app", private: true, dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } }, null, 2)
    );
    writeFileSync(
      join(reactProj, ".dsaf/rules.json"),
      JSON.stringify(
        {
          componentSources: ["@custom/ds/*"],
          deprecatedProps: { Button: ["isPrimary", "kind"], Modal: ["isOpen"] },
          protectedFiles: ["src/legacy/**"],
        },
        null,
        2
      )
    );
    // DS primitive implementation: its internal <button> must NOT inflate rawHtmlInstances
    writeFileSync(
      join(reactProj, "src/components/ui/button.tsx"),
      `export function Button(props: any) { return <button className="btn" {...props} />; }\n`
    );
    // Protected file: must be skipped cleanly
    writeFileSync(
      join(reactProj, "src/legacy/LegacyPage.tsx"),
      `export const LegacyPage = () => <div><button>Old</button><input /><select /><textarea /><dialog /><table /></div>;\n`
    );
    // Excluded node_modules, dist, *.stories.*, *.test.* files
    writeFileSync(join(reactProj, "node_modules/fake-pkg/Bad.tsx"), `export const X = () => <button>NM</button>;\n`);
    writeFileSync(join(reactProj, "dist/bundle.tsx"), `export const B = () => <button>Dist</button>;\n`);
    writeFileSync(join(reactProj, "src/pages/Dashboard.test.tsx"), `export const T = () => <button>Test</button>;\n`);
    writeFileSync(join(reactProj, "src/pages/Dashboard.stories.tsx"), `export const S = () => <button>Story</button>;\n`);

    writeFileSync(
      join(reactProj, "src/pages/Dashboard.tsx"),
      [
        `import { Button } from "@/components/ui/button";`,
        `import { Badge, Input as DsInput } from "@acme/ui";`,
        `import { Modal } from "@custom/ds/modal";`,
        `// Commented <button>ignored</button>`,
        `const rawStr = "<input type='text' />";`,
        `export function Dashboard(props: any) {`,
        `  return (`,
        `    <main>`,
        `      <Button variant="primary" size="lg" isPrimary kind="cta" {...props} style={{ color: "red" }} className="bg-red-500 p-4">Save</Button>`,
        `      <Badge className="text-sm text-blue-600 mt-2">New</Badge>`,
        `      <DsInput placeholder="Name" />`,
        `      <Modal isOpen />`,
        `      <button type="button">Raw Button</button>`,
        `      <input type="email" />`,
        `      <select><option>A</option></select>`,
        `      <textarea />`,
        `      <dialog />`,
        `      <table />`,
        `    </main>`,
        `  );`,
        `}`,
      ].join("\n") + "\n"
    );

    const reactReport = scanAdoption(reactProj);
    assert.equal(reactReport.schema, "dsaf-adoption/1");
    assert.equal(reactReport.version, ADOPTION_VERSION);
    assert.equal(reactReport.dsInstances, 4, `Expected 4 DS usages, got ${reactReport.dsInstances}`);
    assert.equal(reactReport.rawHtmlInstances, 6, `Expected 6 raw HTML elements, got ${reactReport.rawHtmlInstances}`);
    assert.equal(reactReport.totalOpportunities, 10);
    assert.equal(reactReport.componentAdoptionPct, 40);
    assert.equal(reactReport.propsSpreadCount, 1);
    assert.equal(reactReport.inlineStyleOverrides, 1);
    assert.equal(reactReport.classNameColorSpacingOverrides, 2);
    assert.equal(reactReport.deprecatedPropHits, 3);
    assert.deepEqual(reactReport.protectedFilesSkipped, ["src/legacy/LegacyPage.tsx"]);

    const btnEntry = reactReport.components.find((c) => c.name === "Button");
    assert.ok(btnEntry, "Button breakdown must exist");
    assert.equal(btnEntry.count, 1);
    assert.deepEqual(btnEntry.files, ["src/pages/Dashboard.tsx"]);
    assert.equal(btnEntry.props.variant, 1);
    assert.equal(btnEntry.props.size, 1);
    assert.equal(btnEntry.propsSpreadCount, 1);
    assert.equal(btnEntry.inlineStyleOverrides, 1);
    assert.equal(btnEntry.classNameColorSpacingOverrides, 1);
    assert.equal(btnEntry.deprecatedPropHits, 2);

    const inputEntry = reactReport.components.find((c) => c.name === "Input");
    assert.ok(inputEntry && inputEntry.count === 1, "Aliased import Input as DsInput must map to canonical Input");

    const depFindings = reactReport.findings.filter((f) => f.ruleId === "dsaf/deprecated-prop-used");
    assert.equal(depFindings.length, 3);
    assert.ok(depFindings.every((f) => f.tier === "reflex" && f.severity === "warning"));

    const lowAdoptionFinding = reactReport.findings.find((f) => f.ruleId === "dsaf/adoption-low");
    assert.ok(lowAdoptionFinding, "40% adoption on 10 opportunities must emit dsaf/adoption-low");
    assert.equal(lowAdoptionFinding.tier, "finish");
    assert.equal(lowAdoptionFinding.severity, "note");
    assert.equal(reactReport.findings.some((f) => f.ruleId === "dsaf/story-coverage-gap"), false, "Mode C app must not emit story-coverage-gap");

    // 1b. Inline dsaf-ignore waiver + dynamic className helper + namespace/compound components + empty style={{}}
    const advProj = join(scratch, "adv-react");
    mkdirSync(join(advProj, "src"), { recursive: true });
    mkdirSync(join(advProj, ".dsaf"), { recursive: true });
    writeFileSync(join(advProj, ".dsaf/rules.json"), JSON.stringify({ deprecatedProps: { Button: ["kind"] } }));
    writeFileSync(
      join(advProj, "src/Adv.tsx"),
      [
        `import * as UI from "@scope/ui";`,
        `import { Dialog } from "@acme/ui";`,
        `import { cn } from "./cn";`,
        `export function Adv({ active }: { active: boolean }) {`,
        `  return (`,
        `    <Dialog.Root>`,
        `      <Dialog.Trigger className={cn("font-bold", active && "bg-blue-600 p-4")} style={{}}>`,
        `        {/* dsaf-ignore dsaf/deprecated-prop-used -- legacy migration tracked in sprint 12 */}`,
        `        <UI.Button kind="ghost" style={undefined}>Ok</UI.Button>`,
        `      </Dialog.Trigger>`,
        `      <button>Small Miss</button>`,
        `    </Dialog.Root>`,
        `  );`,
        `}`,
      ].join("\n") + "\n"
    );
    const advReport = scanAdoption(advProj);
    assert.equal(advReport.mode, "C", "Consumer using @scope/ui without Mode S package must classify as Mode C");
    assert.equal(advReport.dsInstances, 3, "Must count Dialog.Root, Dialog.Trigger, and UI.Button");
    assert.equal(advReport.rawHtmlInstances, 1);
    assert.equal(advReport.inlineStyleOverrides, 0, "Empty style={{}} and style={undefined} must not count as overrides");
    assert.equal(advReport.classNameColorSpacingOverrides, 1, "Dynamic className={cn(...)} with bg-blue-600 p-4 must be detected");
    assert.equal(advReport.waivedFindings.length, 1, "Inline dsaf-ignore must waive dsaf/deprecated-prop-used cleanly");
    assert.equal(advReport.findings.some((f) => f.ruleId === "dsaf/adoption-low"), false, "totalOpportunities < 10 must NOT emit dsaf/adoption-low");

    // 2. Vue & Svelte Templates (PascalCase + kebab-case + directives + spreads + overrides + deprecatedProps)
    const sfcProj = join(scratch, "sfc-app");
    mkdirSync(join(sfcProj, ".dsaf"), { recursive: true });
    mkdirSync(join(sfcProj, "src/views"), { recursive: true });
    writeFileSync(
      join(sfcProj, ".dsaf/rules.json"),
      JSON.stringify({ deprecatedProps: { DsButton: ["isPrimary"], Select: ["kind"] } })
    );
    writeFileSync(
      join(sfcProj, "src/views/Profile.vue"),
      [
        `<script setup lang="ts">`,
        `import { ref } from "vue";`,
        `import { DsButton, DsInput } from "@acme/ui";`,
        `const list = ref<Array<string>>([]);`,
        `const extra = { size: "sm" };`,
        `</script>`,
        `<template>`,
        `  <section>`,
        `    <DsButton variant="solid" :disabled="false" v-bind="extra" :style="{ color: 'blue' }" class="bg-amber-500 px-4">Save</DsButton>`,
        `    <ds-button is-primary>Legacy</ds-button>`,
        `    <ds-input v-model="name" />`,
        `    <button type="button">Raw Vue</button>`,
        `  </section>`,
        `</template>`,
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(sfcProj, "src/views/Settings.svelte"),
      [
        `<script lang="ts">`,
        `  import { Button } from "$lib/components/ui/button";`,
        `  import { Select } from "@scope/ui";`,
        `  export let disabled = false;`,
        `</script>`,
        `<Button {disabled} {...$$restProps} style:color="red" class:bg-red-500={true}>Apply</Button>`,
        `<Select kind="legacy" class="m-2" />`,
        `<textarea />`,
        `<dialog />`,
      ].join("\n") + "\n"
    );
    const sfcReport = scanAdoption(sfcProj);
    assert.equal(sfcReport.dsInstances, 5, `Expected 5 SFC DS usages (3 Vue + 2 Svelte), got ${sfcReport.dsInstances}`);
    assert.equal(sfcReport.rawHtmlInstances, 3, `Expected 3 SFC raw HTML tags, got ${sfcReport.rawHtmlInstances}`);
    assert.equal(sfcReport.propsSpreadCount, 2, "Must detect Vue v-bind and Svelte {...$$restProps}");
    assert.equal(sfcReport.inlineStyleOverrides, 2, "Must detect Vue :style and Svelte style:color");
    assert.equal(sfcReport.classNameColorSpacingOverrides, 3, "Must detect Vue class, Svelte class:, and Svelte class overrides");
    assert.equal(sfcReport.deprecatedPropHits, 2, "Must detect Vue kebab-case is-primary and Svelte kind");

    // 3. Mode S Story Coverage (packages/*/src/** + barrel exports + *.stories.(ts|tsx|mdx))
    const dsProj = join(scratch, "ds-monorepo");
    mkdirSync(join(dsProj, "packages/ui/src"), { recursive: true });
    mkdirSync(join(dsProj, "apps/web/src"), { recursive: true });
    writeFileSync(
      join(dsProj, "packages/ui/package.json"),
      JSON.stringify({ name: "@acme/ui", exports: "./src/index.ts", keywords: ["design-system"] })
    );
    writeFileSync(
      join(dsProj, "packages/ui/src/index.ts"),
      `export { Button } from "./Button";\nexport { Input } from "./Input";\nexport { Modal } from "./Modal";\n`
    );
    writeFileSync(join(dsProj, "packages/ui/src/Button.tsx"), `export function Button() { return <button>Btn</button>; }\n`);
    writeFileSync(join(dsProj, "packages/ui/src/Button.stories.tsx"), `import { Button } from "./Button";\nexport default { component: Button };\n`);
    writeFileSync(join(dsProj, "packages/ui/src/Input.tsx"), `export const Input = () => <input />;\n`);
    writeFileSync(join(dsProj, "packages/ui/src/Input.stories.mdx"), `import { Input } from "./index";\n<Meta title="Input" component={Input} />\n`);
    writeFileSync(join(dsProj, "packages/ui/src/Card.vue"), `<template><div>Card</div></template>\n`);
    writeFileSync(join(dsProj, "packages/ui/src/Card.stories.ts"), `import Card from "./Card.vue";\nexport default { component: Card };\n`);
    writeFileSync(join(dsProj, "packages/ui/src/Modal.tsx"), `export function Modal() { return <dialog />; }\n`);
    writeFileSync(join(dsProj, "packages/ui/src/Table.svelte"), `<table />\n`);
    writeFileSync(
      join(dsProj, "apps/web/src/App.tsx"),
      `import { Button } from "../../../packages/ui/src/Button";\nexport const App = () => <Button />;\n`
    );

    const dsReport = scanAdoption(dsProj);
    assert.equal(dsReport.storyCoverage.applicable, true);
    assert.equal(dsReport.exportedComponentsCount, 5, `Expected 5 exported components, got ${dsReport.exportedComponentsCount}`);
    assert.equal(dsReport.coveredComponentsCount, 3, `Expected 3 covered components, got ${dsReport.coveredComponentsCount}`);
    assert.equal(dsReport.storyCoveragePct, 60);
    assert.deepEqual(dsReport.missingStories, ["Modal", "Table"]);
    assert.equal(dsReport.dsInstances, 1, "Consumer apps/web must count packages/ui/src/Button import");
    assert.equal(dsReport.rawHtmlInstances, 0, "Mode S DS primitive internals must not count as consumer raw HTML");
    const storyGap = dsReport.findings.find((f) => f.ruleId === "dsaf/story-coverage-gap");
    assert.ok(storyGap && storyGap.tier === "finish" && storyGap.severity === "note");

    // Adding Modal.stories.tsx raises coverage to 4/5 = 80% -> no story-coverage-gap
    writeFileSync(join(dsProj, "packages/ui/src/Modal.stories.tsx"), `import { Modal } from "@acme/ui";\nexport default { component: Modal };\n`);
    const dsPass = scanAdoption(dsProj);
    assert.equal(dsPass.storyCoveragePct, 80);
    assert.deepEqual(dsPass.missingStories, ["Table"]);
    assert.equal(dsPass.findings.some((f) => f.ruleId === "dsaf/story-coverage-gap"), false);

    // 4. Symlink escape protection & --scope containment
    const outsideDir = join(scratch, "outside-secret");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "Outside.tsx"), `export const O = () => <button>Leak</button>;\n`);
    symlinkSync(outsideDir, join(dsProj, "apps/web/src/escaped"));
    const scopedWeb = scanAdoption(dsProj, { scope: "apps/web" });
    assert.equal(scopedWeb.rawHtmlInstances, 0, "Symlink escaping root must be skipped");
    assert.equal(scopedWeb.dsInstances, 1);
    assert.throws(() => scanAdoption(dsProj, { scope: "../outside-secret" }), /escapes target root/i);

    // 5. Markdown rendering & CLI checks
    const md = renderAdoptionMarkdown(reactReport);
    assert.match(md, /DSAF Component Adoption & Story Coverage Report/);
    assert.match(md, /40%/);
    assert.match(md, /dsaf\/deprecated-prop-used/);

    const selfScript = fileURLToPath(import.meta.url);
    assert.equal(spawnSync(process.execPath, [selfScript, "--bogus-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [selfScript, "--help"], { encoding: "utf8" }).status, 0);
    assert.equal(spawnSync(process.execPath, [selfScript, dsProj, "--scope", "../outside-secret"], { encoding: "utf8" }).status, 2);

    const outJson = join(scratch, "adoption-out.json");
    const cliRun = spawnSync(process.execPath, [selfScript, reactProj, "--json", "--out", outJson], { encoding: "utf8" });
    assert.equal(cliRun.status, 0, `CLI run failed: ${cliRun.stderr}`);
    assert.equal(JSON.parse(cliRun.stdout).componentAdoptionPct, 40);
    assert.equal(JSON.parse(readFileSync(outJson, "utf8")).deprecatedPropHits, 3);

    const scopeCli = spawnSync(process.execPath, [selfScript, dsProj, "--scope", "apps/web", "--json"], { encoding: "utf8" });
    assert.equal(scopeCli.status, 0, `CLI --scope failed: ${scopeCli.stderr}`);
    assert.equal(JSON.parse(scopeCli.stdout).scope, "apps/web");

    // 6. Wave 7: Mode S Engineering Discipline & registry.json schema checks
    {
      const entDir = join(scratch, "mode-s-enterprise");
      mkdirSync(join(entDir, "packages/ui/src"), { recursive: true });
      mkdirSync(join(entDir, "dist"), { recursive: true });
      writeFileSync(
        join(entDir, "package.json"),
        JSON.stringify({
          name: "@acme/ui",
          dependencies: { "framer-motion": "^11.0.0", gsap: "^3.12.0" },
          peerDependencies: { "lucide-react": "^0.400.0" },
          peerDependenciesMeta: { "lucide-react": { optional: true } },
        })
      );
      writeFileSync(
        join(entDir, "packages/ui/src/index.ts"),
        '"use client";\nimport { Check } from "lucide-react";\nexport { Button } from "./Button";\nexport { Card } from "./Card";\nexport const Icon = Check;\n'
      );
      writeFileSync(
        join(entDir, "registry.json"),
        JSON.stringify({
          name: "acme",
          items: [{ name: "button", type: "registry:ui", files: [{ path: "../escape/Button.tsx", type: "registry:ui" }] }],
        })
      );
      // Generate > 30 KB incompressible random-like CSS so gzip stays > 30 KB
      const bloatCss = Array.from({ length: 4000 }, (_, i) => `.c${i}_${(i * 2654435761) >>> 0}{color:#${(i % 900) + 100}}`).join("\n");
      writeFileSync(join(entDir, "dist/theme.css"), bloatCss);

      const entRes = auditModeSEngineeringDiscipline(entDir, { mode: "S" });
      assert.equal(entRes.passed, false);
      const entRules = new Set(entRes.findings.map((f) => f.ruleId));
      assert.ok(entRules.has("dsaf/rsc-barrel-use-client"), "Expected rsc-barrel-use-client");
      assert.ok(entRules.has("dsaf/optional-peer-leak"), "Expected optional-peer-leak");
      // The test/fixture filter looks at the path inside the repo: a repo that itself lives under tests/ is still scanned.
      const nestRoot = mkdtempSync(join(tmpdir(), "dsaf-nested-"));
      const nestedEnt = join(nestRoot, "tests", "ent");
      cpSync(entDir, nestedEnt, { recursive: true });
      try {
        assert.ok(auditModeSEngineeringDiscipline(nestedEnt, { mode: "S" }).findings.some((x) => x.ruleId === "dsaf/rsc-barrel-use-client"), "repo under a tests/ directory must still be scanned");
      } finally {
        rmSync(nestRoot, { recursive: true, force: true });
      }
      assert.ok(entRules.has("dsaf/duplicate-animation-lib"), "Expected duplicate-animation-lib");
      assert.ok(entRules.has("dsaf/bundle-gzip-budget"), "Expected bundle-gzip-budget");
      assert.ok(entRules.has("dsaf/registry-schema-invalid"), "Expected registry-schema-invalid");

      // Clean Mode S package with valid registry.json & small CSS
      const cleanEnt = join(scratch, "mode-s-clean");
      mkdirSync(join(cleanEnt, "packages/ui/src"), { recursive: true });
      writeFileSync(join(cleanEnt, "package.json"), JSON.stringify({ name: "@acme/clean", dependencies: { motion: "^11.0.0" } }));
      writeFileSync(join(cleanEnt, "packages/ui/src/index.ts"), 'export { Button } from "./Button";\nexport { Card } from "./Card";\n');
      writeFileSync(
        join(cleanEnt, "registry.json"),
        JSON.stringify({
          name: "acme",
          items: [{ name: "button", type: "registry:ui", files: [{ path: "packages/ui/src/Button.tsx", type: "registry:ui" }] }],
        })
      );
      const cleanRes = auditModeSEngineeringDiscipline(cleanEnt, { mode: "S" });
      assert.equal(cleanRes.passed, true);
      assert.equal(cleanRes.findings.length, 0);

      // Wave 8: Transitive 2-hop optional-peer leak via barrel + import type negative check
      const transDir = join(scratch, "mode-s-transitive-peer");
      mkdirSync(join(transDir, "src"), { recursive: true });
      writeFileSync(
        join(transDir, "package.json"),
        JSON.stringify({
          name: "@acme/charts",
          main: "src/entry.ts",
          peerDependencies: { recharts: "^2.12.0" },
          peerDependenciesMeta: { recharts: { optional: true } },
        })
      );
      writeFileSync(join(transDir, "src/entry.ts"), 'export { Chart } from "./chart.js";\n');
      writeFileSync(join(transDir, "src/chart.ts"), 'import { LineChart } from "recharts";\nexport const Chart = LineChart;\n');
      const transRes = auditModeSEngineeringDiscipline(transDir, { mode: "S" });
      const transLeak = transRes.findings.find((f) => f.ruleId === "dsaf/optional-peer-leak");
      assert.ok(transLeak, "Expected transitive dsaf/optional-peer-leak from src/entry.ts -> src/chart.ts -> recharts");
      assert.match(transLeak.message, /src\/chart\.ts/);

      const typeOnlyDir = join(scratch, "mode-s-typeonly-peer");
      mkdirSync(join(typeOnlyDir, "src"), { recursive: true });
      writeFileSync(
        join(typeOnlyDir, "package.json"),
        JSON.stringify({
          name: "@acme/types-only",
          main: "src/index.ts",
          peerDependencies: { recharts: "^2.12.0" },
          peerDependenciesMeta: { recharts: { optional: true } },
        })
      );
      writeFileSync(join(typeOnlyDir, "src/index.ts"), 'import type { LineProps } from "recharts";\nexport type ChartProps = LineProps;\n');
      const typeOnlyRes = auditModeSEngineeringDiscipline(typeOnlyDir, { mode: "S" });
      assert.equal(typeOnlyRes.optionalPeerLeaks.length, 0, "import type of optional peer must not trigger dsaf/optional-peer-leak");
    }

    // 7. R3.2 Cache Hooks (`recon`, `precollectedFiles`, `readText`) parity in `scanAdoption`
    {
      const precollected = collectWorkspaceFiles(dsProj, false).map((f) => ({
        abs: f.abs,
        full: f.abs,
        rel: f.rel,
        ext: extname(f.rel).toLowerCase(),
        real: safeReal(f.abs),
      }));
      let cacheHits = 0;
      const textMap = new Map();
      const cachedReadText = (absPath, maxBytes = 1_000_000) => {
        cacheHits++;
        if (!textMap.has(absPath)) textMap.set(absPath, safeReadText(absPath, maxBytes));
        return textMap.get(absPath);
      };
      const cachedDsPass = scanAdoption(dsProj, {
        recon: { recommendedMode: "S" },
        precollectedFiles: precollected,
        readText: cachedReadText,
      });
      assert.deepEqual(cachedDsPass, dsPass, "scanAdoption with recon/precollectedFiles/readText must match baseline");
      assert.ok(cacheHits >= 4, "scanAdoption should route file reads through opts.readText");

      const cachedScoped = scanAdoption(dsProj, {
        scope: "apps/web",
        recon: { recommendedMode: "S" },
        precollectedFiles: precollected,
        readText: cachedReadText,
      });
      assert.deepEqual(cachedScoped, scopedWeb, "Scoped scanAdoption with precollectedFiles/readText must match baseline");
    }

    // B7(d): adoption reports recon's verdict; a single file falls back to the same classifier.
    {
      const b7Dir = join(scratch, "b7-shared");
      mkdirSync(join(b7Dir, "src"), { recursive: true });
      writeFileSync(join(b7Dir, "package.json"), JSON.stringify({ name: "example-c", dependencies: { "@test/ui": "1.0.0" } }));
      writeFileSync(join(b7Dir, "src/App.tsx"), 'import { Button } from "@test/ui";\nexport const App = () => <Button>Save</Button>;\n');
      assert.equal(scanAdoption(b7Dir).mode, analyzeDirectory(b7Dir).recommendedMode, "B7(d): adoption and recon agree on the mode");
      assert.equal(scanAdoption(b7Dir).mode, "C");
      assert.equal(scanAdoption(join(b7Dir, "src/App.tsx")).mode, "C", "B7(d): single file with a rendered DS import");
      writeFileSync(join(b7Dir, "src/App.tsx"), 'export const App = () => <button type="button">Save</button>;\n');
      assert.equal(scanAdoption(b7Dir).mode, analyzeDirectory(b7Dir).recommendedMode);
      assert.equal(scanAdoption(b7Dir).mode, "P");
    }

    {
      // A malformed .dsaf/rules.json cannot put a line of its own or a terminal sequence into the error text.
      const escDir = join(scratch, "rules-esc");
      mkdirSync(join(escDir, ".dsaf"), { recursive: true });
      writeFileSync(join(escDir, ".dsaf", "rules.json"), "x" + String.fromCharCode(10) + "::error::R" + String.fromCharCode(27) + "[2J");
      assert.throws(() => scanAdoption(escDir), (err) => /Invalid JSON in .*rules\.json/.test(err.message) && !/[\u0000-\u001f\u007f-\u009f]/.test(err.message));

      // Round 4 ReDoS regression: pathological protectedFiles & componentSources globs complete linearly
      const redosDir = join(scratch, "r4-redos-adopt");
      mkdirSync(join(redosDir, ".dsaf"), { recursive: true });
      mkdirSync(join(redosDir, "src"), { recursive: true });
      writeFileSync(
        join(redosDir, ".dsaf/rules.json"),
        JSON.stringify({ componentSources: ["************x"], protectedFiles: ["****a****b****c****d"] })
      );
      writeFileSync(
        join(redosDir, "src/App.tsx"),
        `import { Button } from "${"a".repeat(28)}";\nexport function App() { return <Button />; }\n`
      );
      const t0 = Date.now();
      scanAdoption(redosDir);
      assert.ok(Date.now() - t0 < 5000, "adoption globs must execute in linear time without ReDoS");

      // R7-SEC-M3: escaping symlinked registry.json must NEVER be read or parsed
      const regOutside = join(scratch, "r7-reg-outside.json");
      writeFileSync(regOutside, JSON.stringify({ name: "leaked-external-name", items: [] }));
      const regRepo = join(scratch, "r7-reg-repo");
      mkdirSync(regRepo, { recursive: true });
      let regSymOk = true;
      try {
        symlinkSync(regOutside, join(regRepo, "registry.json"));
      } catch {
        regSymOk = false;
      }
      if (regSymOk) {
        const regRes = validateRegistryJson(regRepo);
        assert.equal(regRes.valid, false);
        assert.deepEqual(regRes.errors, ["registry.json symlink escapes repository root"]);
      }

      // R9-ENG-M1 & R9-ENG-M7: scoped Mode S engineering discipline + dist/ ignores + maxFileSize + ..bad filename safety
      const sRoot = join(scratch, "r9-scoped-mode-s");
      mkdirSync(join(sRoot, "dist"), { recursive: true });
      mkdirSync(join(sRoot, "packages/ds/src"), { recursive: true });
      mkdirSync(join(sRoot, "packages/ds/dist"), { recursive: true });
      writeFileSync(join(sRoot, "dist/root-oversize.js"), Array.from({ length: 8000 }, (_, i) => `export const v${i} = ${i};`).join("\n"));
      writeFileSync(join(sRoot, "packages/ds/registry.json"), JSON.stringify({ items: [] }));
      writeFileSync(join(sRoot, "packages/ds/dist/bundle.js"), Array.from({ length: 8000 }, (_, i) => `export const x${i} = "${i}_${(i * 7919).toString(36)}";`).join("\n"));
      writeFileSync(join(sRoot, "packages/ds/src/Button.tsx"), "export function Button() { return <button>ok</button>; }\n");
      const scopedRep = scanAdoption(sRoot, { scope: "packages/ds", mode: "S" });
      assert.ok(scopedRep.findings.some((f) => f.ruleId === "dsaf/registry-schema-invalid" && f.file === "registry.json"));
      assert.ok(!scopedRep.findings.some((f) => String(f.file).includes("root-oversize")));
      const ignoredRep = scanAdoption(sRoot, {
        scope: "packages/ds",
        mode: "S",
        config: { ignores: ["packages/ds/dist/**", "packages/ds/registry.json"] },
      });
      assert.ok(!ignoredRep.findings.some((f) => f.ruleId === "dsaf/bundle-gzip-budget"));
      assert.ok(!ignoredRep.findings.some((f) => f.ruleId === "dsaf/registry-schema-invalid"));
      // maxFileSize & ..bad filename must still be processed normally when not ignored
      const sizeRepo = join(scratch, "r9-size-dotdot");
      mkdirSync(join(sizeRepo, "src"), { recursive: true });
      writeFileSync(join(sizeRepo, "src/..bad.tsx"), "export function App() { return <button>raw</button>; }\n");
      const badNameRep = scanAdoption(sizeRepo, { config: { ignores: ["ignored/**"], maxFileSize: 2048 } });
      assert.equal(badNameRep.rawHtmlInstances, 1, "..bad.tsx inside target must not be skipped as parent traversal");
      const smallLimitRep = scanAdoption(sizeRepo, { config: { maxFileSize: 16 } });
      assert.equal(smallLimitRep.rawHtmlInstances, 0, "files exceeding config.maxFileSize must be skipped");

      // R10-ENG-H3/L1 & R10-SEC-M8/M9: --scope ..sub, maxFileBytes: 0, linear import scanner, >20MB dist skip, CLI policy/waivers
      const r10Adopt = join(scratch, "r10-adopt");
      mkdirSync(join(r10Adopt, "..sub"), { recursive: true });
      mkdirSync(join(r10Adopt, "src"), { recursive: true });
      mkdirSync(join(r10Adopt, ".dsaf"), { recursive: true });
      writeFileSync(join(r10Adopt, "..sub/Comp.tsx"), "export function Comp() { return <button>raw</button>; }\n");
      const dotScopeRep = scanAdoption(r10Adopt, { scope: "..sub" });
      assert.equal(dotScopeRep.scope, "..sub", "R10-ENG-H6: --scope ..sub must not be stripped as traversal");
      assert.equal(dotScopeRep.rawHtmlInstances, 1);

      writeFileSync(join(r10Adopt, "src/big.tsx"), `${"// pad\n".repeat(180_000)}export function Big() { return <button>big</button>; }\n`);
      const tBig0 = Date.now();
      const unlimRep = scanAdoption(r10Adopt, { scope: "src", maxFileBytes: 0 });
      assert.ok(Date.now() - tBig0 < 5000, "R12-SEC: 180k comment-line file must scan linearly in <5000ms");
      assert.equal(unlimRep.rawHtmlInstances, 1, "R10-ENG-L1: maxFileBytes: 0 must scan files larger than 1MB");

      const tImp0 = performance.now();
      parseScriptImports("import x\n".repeat(20_000), ".tsx", { proseSpans: [], jsStringSpans: [] });
      assert.ok(performance.now() - tImp0 < 2500, "R10-SEC-M8: 20k incomplete imports must scan in <2500ms");
      const r10ModeSLib = join(scratch, "r10-mode-s-imp");
      mkdirSync(join(r10ModeSLib, "src"), { recursive: true });
      writeFileSync(join(r10ModeSLib, "package.json"), JSON.stringify({ name: "@acme/ui", exports: "./src/index.ts" }));
      writeFileSync(join(r10ModeSLib, "src/index.ts"), `${"import x\n".repeat(20_000)}export const ok = 1;\n`);
      const tExp0 = performance.now();
      scanAdoption(r10ModeSLib, { mode: "S" });
      assert.ok(performance.now() - tExp0 < 5000, "R10-SEC-M8: extractRuntimeSpecifiers on 20k unclosed imports must finish in <5000ms");

      const r10CliReg = join(scratch, "r10-adopt-cli");
      mkdirSync(join(r10CliReg, "src"), { recursive: true });
      writeFileSync(join(r10CliReg, "package.json"), JSON.stringify({ name: "@acme/ui", exports: "./src/index.ts" }));
      writeFileSync(join(r10CliReg, "registry.json"), JSON.stringify({ items: [] }));
      writeFileSync(join(r10CliReg, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/registry-schema-invalid": "off" } }));
      const cliOffReg = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r10CliReg, "--json"], { encoding: "utf8" });
      assert.equal(cliOffReg.status, 0, `R10-ENG-H3: adoption CLI must honor config.rules=off: ${cliOffReg.stderr}`);
      assert.equal(JSON.parse(cliOffReg.stdout).passed, true);
    }

    // R11-ENG-H2, R11-ENG-H1, R11-ENG-L9: scoped Mode S waivers, explicit --config lock rejection, single-file ignores
    {
      const r11Ad = join(scratch, "r11-ad");
      mkdirSync(join(r11Ad, ".git"), { recursive: true });
      mkdirSync(join(r11Ad, "packages/web/.dsaf"), { recursive: true });
      mkdirSync(join(r11Ad, "packages/web/src"), { recursive: true });
      writeFileSync(join(r11Ad, "package.json"), JSON.stringify({ name: "root", workspaces: ["packages/*"] }));
      writeFileSync(join(r11Ad, "packages/web/package.json"), JSON.stringify({ name: "@acme/web", exports: "./src/index.ts" }));
      writeFileSync(join(r11Ad, "packages/web/registry.json"), JSON.stringify({ items: [] }));
      writeFileSync(join(r11Ad, "packages/web/src/Page.tsx"), "export function Page(){ return <button>Hi</button>; }\n");
      writeFileSync(
        join(r11Ad, "packages/web/dsaf.config.json"),
        JSON.stringify({ profile: "strict", allowFloorWaivers: true, locked: ["profile"] })
      );
      writeFileSync(
        join(r11Ad, "packages/web/.dsaf/waivers.json"),
        JSON.stringify({
          waivers: [{
            rule: "dsaf/registry-schema-invalid",
            files: ["registry.json"],
            owner: "team-ui",
            approvedBy: "lead",
            expires: "2099-01-01",
            reason: "Approved legacy Mode S registry exception",
          }],
        })
      );
      const scopedAdRes = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r11Ad, "--scope", "packages/web", "--json"], { encoding: "utf8" });
      assert.equal(scopedAdRes.status, 0, `R11-ENG-H2: scoped Mode S waiver should pass: ${scopedAdRes.stdout}\n${scopedAdRes.stderr}`);
      assert.equal(JSON.parse(scopedAdRes.stdout).waivedFindings.length >= 1, true, "R11-ENG-H2: scoped registry waiver must be applied");

      writeFileSync(join(r11Ad, "lax.json"), JSON.stringify({ profile: "wcag22-aa" }));
      const lockAdRes = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r11Ad, "--scope", "packages/web", "--config", join(r11Ad, "lax.json"), "--json"], { encoding: "utf8" });
      assert.equal(lockAdRes.status, 2, "R11-ENG-H1: explicit --config must not bypass locked package config");

      writeFileSync(join(r11Ad, "dsaf.config.json"), JSON.stringify({ ignores: ["packages/web/src/**"] }));
      const ignSingleAd = scanAdoption(join(r11Ad, "packages/web/src/Page.tsx"), { config: loadConfig(r11Ad) });
      assert.equal(ignSingleAd.filesScanned.consumerFiles, 0, "R11-ENG-L9: single-file scanAdoption must honor config.ignores");
      assert.equal(ignSingleAd.filesScanned.total, 0, "R11-ENG-L9: ignored single file must not be counted in filesScanned.total");

      // R14-ENG-M1: single-file scanAdoption must match central file+snippetHash and glob waivers cleanly
      const r14SingleDir = join(scratch, "r14-ad-single");
      mkdirSync(join(r14SingleDir, ".git"), { recursive: true });
      mkdirSync(join(r14SingleDir, "src"), { recursive: true });
      mkdirSync(join(r14SingleDir, ".dsaf"), { recursive: true });
      writeFileSync(join(r14SingleDir, "package.json"), JSON.stringify({ name: "app", dependencies: { "@acme/ui": "1.0.0" } }));
      writeFileSync(join(r14SingleDir, ".dsaf/rules.json"), JSON.stringify({ deprecatedProps: { Button: [{ prop: "legacy", replacement: "variant" }] } }));
      const r14SingleFile = join(r14SingleDir, "src/Single.tsx");
      const r14BadLine = "export const Single = () => <Button legacy />;";
      writeFileSync(r14SingleFile, `import { Button } from "@acme/ui";\n${r14BadLine}\n`);
      const r14PreScan = scanAdoption(r14SingleFile);
      assert.equal(r14PreScan.findings.some((f) => f.ruleId === "dsaf/deprecated-prop-used"), true, "R14-ENG-M1: fixture must emit deprecated-prop-used");
      const r14Hash = waiverSnippetHash(r14BadLine);
      writeFileSync(
        join(r14SingleDir, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            { rule: "dsaf/deprecated-prop-used", file: "src/Single.tsx", snippetHash: r14Hash, owner: "ui", reason: "Waive deprecated prop via snippetHash on single file target" },
          ],
        })
      );
      const r14WaivedHash = scanAdoption(r14SingleFile, { applyGatePolicy: true, waivers: loadWaivers(r14SingleDir) });
      assert.equal(r14WaivedHash.findings.some((f) => f.ruleId === "dsaf/deprecated-prop-used"), false, "R14-ENG-M1: single-file scanAdoption must apply central file+snippetHash waiver");
      assert.equal(r14WaivedHash.waivedFindings.length, 1, "R14-ENG-M1: file+snippetHash waiver must appear in waivedFindings");
      writeFileSync(
        join(r14SingleDir, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            { rule: "dsaf/deprecated-prop-used", files: ["src/*.tsx"], owner: "ui", reason: "Waive deprecated prop via src/*.tsx glob on single file target" },
          ],
        })
      );
      const r14WaivedGlob = scanAdoption(r14SingleFile, { applyGatePolicy: true, waivers: loadWaivers(r14SingleDir) });
      assert.equal(r14WaivedGlob.findings.some((f) => f.ruleId === "dsaf/deprecated-prop-used"), false, "R14-ENG-M1: single-file scanAdoption must apply central src/*.tsx glob waiver");

      // R16-ENG-L1: defaultProfile applies when profile & config.profile omitted, and is overridden by config.profile & profile
      const r16ProfDir = join(scratch, "r16-default-profile");
      mkdirSync(join(r16ProfDir, "src/components"), { recursive: true });
      writeFileSync(join(r16ProfDir, "package.json"), JSON.stringify({ name: "app", dependencies: { "@acme/ui": "1.0.0" } }));
      writeFileSync(join(r16ProfDir, "src/components/index.ts"), '"use client";\nexport * from "./A";\nexport * from "./B";\n');
      const r16DefWcag = scanAdoption(r16ProfDir, { mode: "S", applyGatePolicy: true, defaultProfile: "wcag22-aa" });
      const r16RscDef = r16DefWcag.findings.find((f) => f.ruleId === "dsaf/rsc-barrel-use-client");
      assert.equal(r16RscDef?.tier, "reflex", "R16-ENG-L1: defaultProfile='wcag22-aa' must demote design-system rule");
      const r16CfgDs = scanAdoption(r16ProfDir, { mode: "S", applyGatePolicy: true, defaultProfile: "wcag22-aa", config: { profile: "design-system" } });
      const r16RscCfg = r16CfgDs.findings.find((f) => f.ruleId === "dsaf/rsc-barrel-use-client");
      assert.equal(r16RscCfg?.tier, "floor", "R16-ENG-L1: config.profile must override defaultProfile");
      const r16ExplicitStrict = scanAdoption(r16ProfDir, { mode: "S", applyGatePolicy: true, defaultProfile: "wcag22-aa", config: { profile: "wcag21-aa" }, profile: "design-system" });
      const r16RscExp = r16ExplicitStrict.findings.find((f) => f.ruleId === "dsaf/rsc-barrel-use-client");
      assert.equal(r16RscExp?.tier, "floor", "R16-ENG-L1: explicit profile must override config.profile and defaultProfile");

      // R17-SEC-L1: validateRegistryJson checks symlink target size via statSync, not lstatSync link length
      const r17RegDir = join(scratch, "r17-reg-sym");
      mkdirSync(join(r17RegDir, "data"), { recursive: true });
      const bigTarget = join(r17RegDir, "data/huge-reg.json");
      writeFileSync(bigTarget, `{"items":[${'"a",'.repeat(600_000)}"z"]}`);
      let regSymMade = false;
      try {
        symlinkSync(bigTarget, join(r17RegDir, "registry.json"));
        regSymMade = true;
      } catch {}
      if (regSymMade) {
        const regRes = validateRegistryJson(r17RegDir);
        assert.equal(regRes.valid, false, "R17-SEC-L1: oversized symlinked registry.json inside repo must fail validation");
        assert.ok(
          (regRes.errors || []).some((e) => /2 MB/i.test(e)),
          `R17-SEC-L1: expected 2 MB size error, got ${JSON.stringify(regRes.errors)}`
        );
      }

      // R20-ENG-M2: stale dsaf-ignore dsaf/deprecated-prop-used reported when reportUnusedIgnores=true and suppressed by rule "off"
      const r20StaleDir = join(scratch, "r20-stale-deprecated-ignore");
      mkdirSync(join(r20StaleDir, "src"), { recursive: true });
      writeFileSync(join(r20StaleDir, "package.json"), JSON.stringify({ name: "app", dependencies: { "@acme/ui": "^1.0.0" } }));
      writeFileSync(join(r20StaleDir, "src/Clean.tsx"), "// dsaf-ignore dsaf/deprecated-prop-used -- legacy prop\nexport const Clean = () => <div />;\n");
      const r20Stale = scanAdoption(r20StaleDir, { reportUnusedIgnores: true });
      assert.equal(
        r20Stale.findings.some((f) => f.ruleId === "dsaf/unused-ignore" && f.targetRuleId === "dsaf/deprecated-prop-used"),
        true,
        "R20-ENG-M2: stale deprecated-prop-used ignore must emit dsaf/unused-ignore"
      );
      assert.equal((r20Stale.unusedIgnores || []).length, 1, "R20-ENG-M2: unusedIgnores list populated when reportUnusedIgnores=true");
      const r20StaleOff = scanAdoption(r20StaleDir, { reportUnusedIgnores: true, config: { rules: { "dsaf/unused-ignore": "off" } } });
      assert.equal(r20StaleOff.findings.some((f) => f.ruleId === "dsaf/unused-ignore"), false, "R20-ENG-M2: config.rules 'off' must suppress unused-ignore");
      assert.equal((r20StaleOff.unusedIgnores || []).length, 0, "R20-ENG-M2: config.rules 'off' clears unusedIgnores");

      // R21-ENG-M1 & R21-ENG-L3: central waiver meta-findings obey policy gating, and malformed ignore emits even without deprecated findings
      const r21AdpDir = join(scratch, "r21-central-waiver-policy");
      mkdirSync(join(r21AdpDir, ".dsaf"), { recursive: true });
      mkdirSync(join(r21AdpDir, "src"), { recursive: true });
      writeFileSync(join(r21AdpDir, "package.json"), JSON.stringify({ name: "app", dependencies: { "@acme/ui": "^1.0.0" } }));
      writeFileSync(join(r21AdpDir, ".dsaf/rules.json"), JSON.stringify({ deprecatedProps: { Button: ["legacyKind"] } }));
      writeFileSync(
        join(r21AdpDir, "src/Btn.tsx"),
        'import { Button } from "@acme/ui";\nexport const Btn = () => <Button legacyKind="primary">Hi</Button>;\n'
      );
      writeFileSync(
        join(r21AdpDir, "src/CleanMal.tsx"),
        "// dsaf-ignore dsaf/no-such-rule -- typo\nexport const CleanMal = () => <div />;\n"
      );
      writeFileSync(
        join(r21AdpDir, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            { rule: "dsaf/deprecated-prop-used", files: ["src/Btn.tsx"], owner: "eng", reason: "Attempt floor waiver" },
            { rule: "dsaf/deprecated-prop-used", files: ["src/CleanMal.tsx"], owner: "eng", reason: "Expired waiver", expires: "2020-01-01" },
          ],
        })
      );
      const r21LoadedWaivers = loadWaivers(r21AdpDir);
      const r21Base = scanAdoption(r21AdpDir, {
        applyGatePolicy: true,
        waivers: r21LoadedWaivers,
        config: { rules: { "dsaf/deprecated-prop-used": "error" } },
      });
      assert.equal(
        r21Base.findings.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"),
        true,
        "R21-ENG-M1: baseline central floor waiver in adoption must emit dsaf/floor-waiver-rejected"
      );
      assert.equal(
        r21Base.findings.some((f) => f.ruleId === "dsaf/waiver-expired"),
        true,
        "R21-ENG-M1: baseline expired central waiver in adoption must emit dsaf/waiver-expired"
      );
      assert.equal(
        r21Base.findings.some((f) => f.ruleId === "dsaf/waiver-malformed"),
        true,
        "R21-ENG-L3: malformed dsaf-ignore must emit dsaf/waiver-malformed even without reportUnusedIgnores or deprecated findings in that file"
      );
      const r21GatedOff = scanAdoption(r21AdpDir, {
        applyGatePolicy: true,
        waivers: r21LoadedWaivers,
        config: { rules: { "dsaf/deprecated-prop-used": "error", "dsaf/floor-waiver-rejected": "off", "dsaf/waiver-expired": "off" } },
      });
      assert.equal(
        r21GatedOff.findings.some((f) => f.ruleId === "dsaf/floor-waiver-rejected" || f.ruleId === "dsaf/waiver-expired"),
        false,
        "R21-ENG-M1: config rules 'off' must suppress central waiver meta-findings in adoption"
      );

      // R19-SEC-L1: oversized > 2 MB .dsaf/rules.json must throw cleanly without unbounded read
      const r19RulesDir = join(scratch, "r19-huge-rules");
      mkdirSync(join(r19RulesDir, ".dsaf"), { recursive: true });
      writeFileSync(join(r19RulesDir, ".dsaf/rules.json"), `{"componentSources":[${'"x",'.repeat(600_000)}"z"]}`);
      assert.throws(
        () => scanAdoption(r19RulesDir),
        /2 MB/i,
        "R19-SEC-L1: > 2 MB .dsaf/rules.json must throw 2 MB safety limit error"
      );
    }

    runWrapperSelfTest(scratch);

    console.log(
      `ADOPTION_SELF_TEST_PASSED (v${ADOPTION_VERSION} React/TSX + Vue/Svelte + overrides/deprecatedProps + Mode S storyCoverage + wrapper-aware indirect adoption)`
    );
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function main() {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: "boolean", default: false },
        out: { type: "string" },
        scope: { type: "string" },
        config: { type: "string" },
        profile: { type: "string" },
        "rule-set": { type: "string" },
        "max-file-size": { type: "string" },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }

  if (values.help) {
    console.log(cliUsage("Usage: node skill/scripts/audit-adoption.mjs <target> [--json] [--out <file>] [--scope <subpath>] [--config <file>] [--profile <p>] [--rule-set <ver>] [--max-file-size <bytes>] [--self-test] [--help|-h]"));
    process.exit(0);
  }
  if (values["self-test"]) {
    process.exit(runSelfTest());
  }
  if (positionals.length === 0) {
    console.error("Error: <target> is required unless --self-test or --help is passed.");
    process.exit(2);
  }
  if (positionals.length > 1) {
    console.error(`Error: unexpected extra positional argument '${positionals[1]}'. Pass a single <target>.`);
    process.exit(2);
  }

  const assertNotFlagValue = (val, flagName) => {
    const trimmed = String(val ?? "").trim();
    if (!trimmed || trimmed.startsWith("--") || trimmed === "-h") {
      console.error(`Error: invalid value '${val}' for ${flagName}.`);
      process.exit(2);
    }
  };
  assertNotFlagValue(positionals[0], "<target>");
  if (values.out !== undefined) assertNotFlagValue(values.out, "--out");
  if (values.scope !== undefined) assertNotFlagValue(values.scope, "--scope");
  if (values.config !== undefined) assertNotFlagValue(values.config, "--config");
  if (values.profile !== undefined) assertNotFlagValue(values.profile, "--profile");
  if (values["rule-set"] !== undefined) assertNotFlagValue(values["rule-set"], "--rule-set");
  if (values["max-file-size"] !== undefined) assertNotFlagValue(values["max-file-size"], "--max-file-size");

  const absTarget = resolve(positionals[0]);
  if (!existsSync(absTarget)) {
    console.error(`Error: Target not found: ${absTarget}`);
    process.exit(2);
  }
  const rootDir = statSync(absTarget).isDirectory() ? absTarget : dirname(absTarget);

  if (values.scope !== undefined) {
    try {
      resolveScopedTarget(absTarget, values.scope);
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(2);
    }
  }
  if (values.out !== undefined) {
    try {
      assertWritableOutputFile(values.out, "--out", { rootDir });
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(2);
    }
  }

  let report;
  try {
    const reqMaxBytes = values["max-file-size"] !== undefined ? (() => {
      const s = String(values["max-file-size"]).trim();
      if (!/^\d+$/.test(s)) throw new Error(`Invalid --max-file-size '${values["max-file-size"]}'. Expected a non-negative integer.`);
      return Number(s);
    })() : undefined;
    if (values.profile !== undefined) assertGateProfile(String(values.profile));
    if (values["rule-set"] !== undefined) {
      if (!String(values["rule-set"]).trim()) throw new Error("Option '--rule-set' cannot be empty. Expected a version such as 2026.12.");
      parseRuleSet(values["rule-set"]);
    }
    const cfgBaseDir = values.scope ? (realpathSync.native || realpathSync)(resolve(rootDir, values.scope)) : rootDir;
    const cfg = loadEffectiveConfig(cfgBaseDir, {
      configPath: values.config !== undefined ? resolve(values.config) : null,
      fallbackDir: rootDir,
    });
    if (cfg?.locked?.includes("profile") && values.profile !== undefined && values.profile !== cfg.profile) {
      throw new Error(`--profile ${values.profile} conflicts with "profile": "${cfg.profile ?? "unset"}", locked by ${cfg.path || "config"}`);
    }
    if (cfg?.locked?.includes("ruleSet") && values["rule-set"] !== undefined) {
      const reqRs = parseRuleSet(values["rule-set"])?.join(".");
      const cfgRs = cfg.ruleSet !== undefined && cfg.ruleSet !== null ? parseRuleSet(cfg.ruleSet)?.join(".") : null;
      if (reqRs !== cfgRs) {
        throw new Error(`--rule-set ${reqRs} conflicts with "ruleSet": "${cfgRs ?? "unset"}", locked by ${cfg.path || "config"}`);
      }
    }
    if (cfg?.locked?.includes("maxFileSize") && reqMaxBytes !== undefined && reqMaxBytes !== cfg.maxFileSize) {
      throw new Error(`--max-file-size ${reqMaxBytes} conflicts with "maxFileSize": ${cfg.maxFileSize ?? "unset"}, locked by ${cfg.path || "config"}`);
    }
    const waivers = loadWaivers(cfgBaseDir) || (cfgBaseDir !== rootDir ? loadWaivers(rootDir) : null);
    const effProfile = values.profile || cfg?.profile || DEFAULT_GATE_PROFILE;
    const effRuleSet = values["rule-set"] !== undefined ? values["rule-set"] : cfg?.ruleSet;
    report = scanAdoption(positionals[0], {
      scope: values.scope,
      applyGatePolicy: true,
      config: cfg,
      waivers,
      profile: effProfile,
      ruleSet: effRuleSet,
      ...(reqMaxBytes !== undefined ? { maxFileBytes: reqMaxBytes } : {}),
    });
  } catch (err) {
    console.error(`Error: ${safeErr(err)}`);
    process.exit(errorExitCode(err));
  }

  const output = values.json ? JSON.stringify(report, null, 2) + "\n" : renderAdoptionMarkdown(report);
  if (values.out) {
    try {
      writeValidatedOutputFile(values.out, output, { label: "--out", rootDir });
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(errorExitCode(err));
    }
  }
  process.stdout.write(output);
  return exitAfterStdoutFlush(report.passed ? 0 : 1);
}

if (isDirectCliEntry(import.meta.url)) main();
