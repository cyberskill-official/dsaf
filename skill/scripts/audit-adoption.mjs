#!/usr/bin/env node
/**
 * DSAF — Zero-Dep AST/Template Component Adoption, Prop Usage & Story Coverage Scanner.
 * Scans .jsx, .tsx, .vue, .svelte files for DS component adoption vs raw native interactive HTML
 * elements, prop frequencies, spread/inline-style/className overrides, deprecated props via
 * .dsaf/rules.json, and Mode S Storybook story coverage.
 * Zero external dependencies.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { escCtl, safeErr } from "./term-safe.mjs";
import { gzipSync } from "node:zlib";
import {
  applyCentralWaivers,
  applyFileKindDemotion,
  applyGateProfile,
  applyIgnores,
  applyVendoredDemotion,
  assertGateProfile,
  assertWritableOutputFile,
  collectWaiverCustomRules,
  DEFAULT_GATE_PROFILE,
  detectVendoredFiles,
  errorExitCode,
  escMdProseCell,
  escMdProseInline,
  exitAfterStdoutFlush,
  findBalancedDelimEndSimple,
  findScriptCloseRaw,
  formatMdCodeSpan,
  formatVendoredSummary,
  hasSortedSpanAt,
  isCtrlParenAt,
  isDirectCliEntry,
  loadWaivers,
  matchStarWildcard,
  mergeSortedSpans,
  offsetToLine,
  parseRuleSet,
  quotedEscLen,
  scanMarkupContexts,
  scanStaticImportsLinear,
  skipJsRegexInExpr,
  stripCommentsPreservingLines,
  vendoredFilesSection,
  writeValidatedOutputFile,
} from "./ci-report.mjs";
import {
  decodeSourceBytes,
  maskTailwindQuotedContentPreservingLines,
  scanTwTokensWithOffsets,
  splitTwTokenParts,
} from "./dsaf-hook.mjs";
import { SCOPED_DS_PACKAGE_RE, WELL_KNOWN_DS_PACKAGE_RE, analyzeDirectory, classifyDesignSystemMode, extractWorkspaceGlobsFromRoot, isDesignSystemLibraryName, resolveWorkspacePackageRels } from "./recon.mjs";
import { applyConfigRules, compileLinearGlob, ignoreMatcher, isDsafGeneratedFile, loadEffectiveConfig } from "./config.mjs";
import { syncCustomRules } from "./custom-rules.mjs";
import { defaultExclusions } from "./lib/default-exclusions.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const ADOPTION_VERSION = DSAF_VERSION;

const CODE_EXTS = new Set([".jsx", ".tsx", ".vue", ".svelte"]);
const RESOLVABLE_CODE_EXTS = [".tsx", ".jsx", ".ts", ".js", ".vue", ".svelte", ".mts", ".cts", ".mjs", ".cjs"];
const STORY_FILE_RE = /\.stories\.(?:js|jsx|ts|tsx|mdx)$/i;
// Not product components for the adoption counts, next to the shared "test" and "vendor" classes of default-exclusions.mjs.
const TEST_SUPPORT_RE = /__mocks__\/|(?:^|\/)(?:specs?|e2e|cypress|playwright)\/|\.d\.ts$/i;
/** defaultExclusions for this scan (.storybook holds story setup it reads), and the test for a file it does not count. */
const adoptionExclusions = (root, config) => defaultExclusions(root, { config, keepDirs: [".storybook"] });
const isTestOrVendorFile = (exclusionClass, rel) => TEST_SUPPORT_RE.test(rel) || ["test", "vendor"].includes(exclusionClass(rel));

const RAW_HTML_INTERACTIVE_TAGS = new Set(["button", "input", "select", "textarea", "dialog", "table"]);
const RAW_HTML_ORDER = ["button", "input", "select", "textarea", "dialog", "table"];

const TW_NON_COLOR_BG_RE =
  /^bg-(?:none|auto|cover|contain|fixed|local|scroll|center|top|bottom|left|right|left-top|left-bottom|right-top|right-bottom|repeat(?:-x|-y|-round|-space)?|no-repeat|clip-(?:border|padding|content|text)|origin-(?:border|padding|content)|blend-[a-z0-9-]+|gradient-to-[a-z]+|linear-(?:to-[a-z]+|\d+)|radial|conic|size-[a-z0-9_[\]-]+|position-[a-z0-9_[\]-]+)$/i;
const TW_NON_COLOR_TEXT_RE =
  /^text-(?:xs|sm|base|lg|xl|[2-9]xl|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|shadow(?:-[a-z0-9-]+)?)$/i;
const TW_NON_COLOR_BORDER_RE =
  /^border-(?:0|2|4|8|px|solid|dashed|dotted|double|hidden|none|collapse|separate|spacing(?:-[xy])?-(?:\[[^\]]+\]|[a-z0-9_.-]+)|t|r|b|l|x|y|s|e|(?:t|r|b|l|x|y|s|e)-(?:0|2|4|8|px))$/i;
const TW_BORDER_LENGTH_ARBITRARY_RE =
  /^border-(?:(?:t|r|b|l|x|y|s|e)-)?\[\s*(?:length:\s*[^\]]+|thin|medium|thick|\d+(?:\.\d+)?(?:px|rem|em|ch|vw|vh|vmin|vmax|pt|%)?)\s*\]$/i;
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
// Behaviour-only (unstyled) component libraries: no visual DS component to adopt.
const HEADLESS_UI_PKG_RE = /^(?:radix-ui|radix-vue|reka-ui|bits-ui|react-aria-components|react-aria|ariakit|@(?:ariakit|base-ui(?:-components)?|radix-ui|headlessui|react-aria|ark-ui|floating-ui|zag-js|melt-ui)\/)/i;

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

function canonClosest(p) {
  let cur = resolve(p);
  const tail = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return cur;
    tail.unshift(basename(cur));
    cur = parent;
  }
  return join(canonSimple(cur), ...tail);
}

function canonParent(p) {
  const abs = resolve(p);
  const d = safeReal(dirname(abs));
  return d ? join(d, basename(abs)) : abs;
}

function stripBom(text) {
  return typeof text === "string" && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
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

function relFromRootPreservingCase(rootPath, targetPath) {
  let rel = relative(rootPath, targetPath);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    if (isCaseInsensitiveFs()) {
      const normTarget = resolve(targetPath);
      const normRoot = resolve(rootPath);
      const cmpRel = relative(normCmp(normRoot), normCmp(normTarget));
      if (cmpRel && cmpRel !== "." && cmpRel !== ".." && !cmpRel.startsWith(`..${sep}`) && !isAbsolute(cmpRel)) {
        const rootWithSep = normRoot.endsWith(sep) ? normRoot : normRoot + sep;
        if (normCmp(normTarget).startsWith(normCmp(rootWithSep))) {
          rel = normTarget.slice(rootWithSep.length);
        } else {
          rel = cmpRel;
        }
      }
    }
  }
  return rel;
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
    const decoded = decodeSourceBytes(readFileSync(absPath));
    return typeof decoded === "string" ? stripBom(decoded) : null;
  } catch {
    return null;
  }
}

function readTextWithCache(absPath, readTextOpt, maxBytes = 1_000_000) {
  if (typeof readTextOpt === "function") {
    let res = readTextOpt(absPath, maxBytes > 0 ? maxBytes : Number.MAX_SAFE_INTEGER);
    if (res !== undefined) {
      if (typeof res === "string" && (res.includes("\u0000") || res.charCodeAt(0) === 0xfffd)) {
        try {
          res = decodeSourceBytes(readFileSync(absPath));
        } catch {}
      }
      return typeof res === "string" ? stripBom(res) : res;
    }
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
  const rawAbs = resolve(targetPath);
  if (!existsSync(rawAbs)) {
    throw new Error(`Target not found: ${rawAbs}`);
  }
  const stRoot = statSync(rawAbs);
  const absRoot = stRoot.isDirectory() ? canonSimple(rawAbs) : canonParent(rawAbs);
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
  const realRoot = absRoot;
  const realScoped = canonSimple(scopedAbs);
  if (!isWithinDir(realRoot, realScoped)) {
    throw new Error(`Audit --scope escapes target root: ${scope}`);
  }
  const canonicalRel = toPosix(relative(realRoot, realScoped));
  const normScope = canonicalRel && canonicalRel !== "." && canonicalRel !== ".." && !canonicalRel.startsWith("../") ? canonicalRel : "";
  return {
    absRoot,
    scanRoot: normScope ? realScoped : absRoot,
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
      const rawRules = decodeSourceBytes(readFileSync(rulesFile));
      if (typeof rawRules !== "string") {
        throw new Error("Binary or unreadable content.");
      }
      parsed = JSON.parse(stripBom(rawRules));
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
    const absStart = resolve(startDir);
    const startBase = existsSync(absStart) && statSync(absStart).isFile() ? dirname(absStart) : absStart;
    protectedContexts.push({ rootDir: startBase, patterns: opts.protectedFiles });
  }

  return { filesLoaded, componentSources, deprecatedProps, protectedContexts };
}

/** Safely collect workspace files under scanRoot with symlink root containment. */
function collectWorkspaceFiles(scanRoot, isSingleFile, opts = {}) {
  const cfgIgnorePred = opts.config?.ignores?.length ? ignoreMatcher(opts.config) : null;
  const fallbackBase = isSingleFile ? dirname(resolve(scanRoot)) : scanRoot;
  const cfgBaseDir = canonClosest(opts.config?.path ? dirname(opts.config.path) : opts.configBaseDir ? resolve(opts.configBaseDir) : fallbackBase);
  const isConfigIgnoredAbs = (absPath) => {
    if (!cfgIgnorePred || !absPath) return false;
    const relCfg = toPosix(relative(cfgBaseDir, canonParent(absPath)));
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
  const exclusionClass = adoptionExclusions(scanRoot, opts.config);
  // Build and tool output only: test and vendor files are collected and counted as skipped, demos count as usage.
  const isOutput = (rel, isDir = false) => exclusionClass(rel, isDir) === "output";
  if (Array.isArray(opts.precollectedFiles)) {
    const visitedFiles = new Set();
    const files = [];
    const symFiles = [];
    for (const item of opts.precollectedFiles) {
      const rawAbs = typeof item === "string" ? resolve(scanRoot, item) : item?.abs || item?.full;
      if (!rawAbs) continue;
      let abs = rawAbs;
      let relRaw = relative(scanRoot, abs);
      if (!relRaw || relRaw === "." || relRaw === ".." || relRaw.startsWith(`..${sep}`) || isAbsolute(relRaw)) {
        abs = canonParent(rawAbs);
        relRaw = relative(scanRoot, abs);
      }
      if (!relRaw || relRaw === "." || relRaw === ".." || relRaw.startsWith(`..${sep}`) || isAbsolute(relRaw)) continue;
      const rel = toPosix(relRaw);
      if (isOutput(posix.dirname(rel), true)) continue;
      const realFile = (typeof item === "object" && item?.real) || safeReal(abs);
      if (!realFile || !isWithinDir(rootReal, realFile)) continue;
      if (isConfigIgnoredAbs(abs) || isConfigIgnoredAbs(realFile)) continue;
      const realRel = toPosix(relative(rootReal, realFile));
      if (isOutput(posix.dirname(realRel), true)) continue;
      const fKey = normCmp(realFile);
      const isSym =
        Boolean(item && typeof item === "object" && item.isSymlink) ||
        normCmp(rel) !== normCmp(realRel);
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
      if (entry.name === ".git" || entry.name === "node_modules") continue;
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
        if (isOutput(toPosix(relative(scanRoot, full)), true)) continue;
        const realEntryDir = resolvedEntry || safeReal(full);
        if (!isWithinDir(rootReal, realEntryDir)) continue;
        const realDirRel = toPosix(relative(rootReal, realEntryDir));
        if (isOutput(realDirRel, true)) continue;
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
      if (isOutput(posix.dirname(realRel), true)) continue;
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
  const byRel = new Map(allFiles.map((f) => [f.rel, f]));
  const { globs: wsGlobs, ordered: wsOrdered } = extractWorkspaceGlobsFromRoot((rf) => {
    const f = byRel.get(rf);
    return f ? readTextWithCache(f.abs, readTextOpt, 256_000) : null;
  });
  const wsRels = resolveWorkspacePackageRels(allFiles.map((f) => f.rel), wsGlobs, { ordered: wsOrdered });
  const pkgFiles = allFiles.filter(
    (f) => wsRels.has(f.rel) || /^(?:apps|packages|libs|modules)\/[^/]+\/package\.json$/i.test(f.rel)
  );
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
    const runtimeDeps = isPlainObject(data.dependencies) ? data.dependencies : {};
    const deps = { ...runtimeDeps, ...(isPlainObject(data.devDependencies) ? data.devDependencies : {}) };
    const hasExports = Boolean(data.exports || data.main || data.module);
    // An app runs on its framework; a library or framework module (Nuxt UI: `nuxt` only in devDependencies, `exports`
    // set) builds and tests against it. A package that publishes nothing is an app whichever list names the framework.
    const isAppFramework = (d) => Boolean(d.next || d.nuxt || d["@sveltejs/kit"] || d.astro || d["react-router"]);
    const hasAppDep = isAppFramework(runtimeDeps) || (isAppFramework(deps) && (!hasExports || data.private === true));
    const hasDsKeywords =
      Array.isArray(data.keywords) &&
      data.keywords.some((kw) => typeof kw === "string" && /design[-_\s]?system|design[-_\s]?tokens|ui[-_\s]?kit|components/i.test(kw));
    const dirBase = pkgDir === "." ? "" : posix.basename(pkgDir);
    const dirLooksDs = /^(?:ui|design[-_]?system|ds|components|primitives|ui-kit)$/i.test(dirBase);
    const nameLooksDs = isDesignSystemLibraryName(name);
    const isDsPkg = Boolean(
      (hasDsKeywords || dirLooksDs || nameLooksDs) && !hasAppDep
    ) || Boolean(pkgDir.startsWith("packages/") && hasExports && !hasAppDep && !/^(?:web|app|client|admin|docs|site)$/i.test(dirBase));

    const usesStorybook = Object.keys(deps).some((d) => d === "storybook" || d.startsWith("@storybook/"));
    pkgByDir.set(pkgDir, { pkgDir, name, hasExports, hasDsKeywords, hasAppDep, isDsPkg, usesStorybook, depNames: Object.keys(deps) });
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

/** JSON with comments and trailing commas (tsconfig.json / jsconfig.json) -> object, or null. Strings are kept whole. */
function parseJsoncTolerant(text) {
  if (typeof text !== "string") return null;
  const src = stripBom(text);
  let out = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j;
    } else if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && src[i + 1] === "*") {
      const e = src.indexOf("*/", i + 2);
      i = e === -1 ? src.length : e + 1;
      out += " ";
    } else if (c === ",") {
      let k = i + 1;
      while (k < src.length && /\s/.test(src[k])) k++;
      if (src[k] !== "}" && src[k] !== "]") out += c;
    } else {
      out += c;
    }
  }
  try {
    const parsed = JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const ALIAS_CONFIG_NAMES = ["tsconfig.json", "jsconfig.json"];
const ALIAS_PROJECT_MARKERS = [...ALIAS_CONFIG_NAMES, "package.json"];
// Per-scan caches, keyed by the scan's existingRelSet, so a long-lived MCP server never reuses a stale tsconfig.
const aliasCacheByScan = new WeakMap();

function isRegularFileSafe(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * `baseUrl` / `paths` of a tsconfig/jsconfig, following relative `extends` (string or array) inside `boundReal`.
 * TypeScript resolves `paths` against `baseUrl` when one is set, else against the directory of the config that declares them.
 */
function loadAliasCompilerOptions(cfgPath, boundReal, depth = 0, seen = new Set()) {
  const key = normCmp(canonSimple(cfgPath));
  if (depth > 8 || seen.has(key)) return null;
  seen.add(key);
  const cfg = parseJsoncTolerant(safeReadText(cfgPath, 512_000));
  if (!cfg) return null;
  const cfgDir = dirname(cfgPath);
  let parent = null;
  const exts = typeof cfg.extends === "string" ? [cfg.extends] : Array.isArray(cfg.extends) ? cfg.extends : [];
  for (const ext of exts) {
    if (typeof ext !== "string" || !/^\.\.?[\\/]/.test(ext)) continue; // package-name extends live in node_modules: skipped
    let extPath = resolve(cfgDir, ext);
    if (!isRegularFileSafe(extPath) && isRegularFileSafe(`${extPath}.json`)) extPath = `${extPath}.json`;
    if (!isRegularFileSafe(extPath) || !isWithinDir(boundReal, canonSimple(extPath))) continue;
    const loaded = loadAliasCompilerOptions(extPath, boundReal, depth + 1, seen);
    if (!loaded) continue;
    parent = {
      baseUrlAbs: loaded.baseUrlAbs ?? parent?.baseUrlAbs ?? null,
      paths: loaded.paths ?? parent?.paths ?? null,
      pathsDir: loaded.paths ? loaded.pathsDir : parent?.pathsDir ?? null,
    };
  }
  const co = isPlainObject(cfg.compilerOptions) ? cfg.compilerOptions : {};
  const baseUrlAbs = typeof co.baseUrl === "string" && co.baseUrl.trim() ? resolve(cfgDir, co.baseUrl.trim()) : parent?.baseUrlAbs ?? null;
  const ownPaths = isPlainObject(co.paths) ? co.paths : null;
  return {
    baseUrlAbs,
    paths: ownPaths || parent?.paths || null,
    pathsDir: ownPaths ? cfgDir : parent?.pathsDir ?? null,
  };
}

/**
 * Alias context of the importing file: the nearest ancestor directory (bounded by `boundRoot`) holding a tsconfig.json,
 * jsconfig.json or package.json, plus the `baseUrl` / `paths` of the tsconfig/jsconfig there. In a monorepo `@/x` in
 * apps/web/src/page.tsx means apps/web/src/x (or whatever apps/web/tsconfig.json says), not <repo>/src/x.
 */
function getAliasContext(fromAbs, boundRoot, cacheKeyObj) {
  let cache = cacheKeyObj ? aliasCacheByScan.get(cacheKeyObj) : null;
  if (cacheKeyObj && !cache) {
    cache = new Map();
    aliasCacheByScan.set(cacheKeyObj, cache);
  }
  const boundReal = canonSimple(boundRoot);
  const startDir = canonClosest(dirname(resolve(fromAbs)));
  const cacheKey = `${boundReal}\u0000${startDir}`;
  if (cache?.has(cacheKey)) return cache.get(cacheKey);
  let ctx = { projectDir: boundReal, baseUrlAbs: null, paths: null, pathsBase: null };
  if (isWithinDir(boundReal, startDir)) {
    let cur = startDir;
    for (let lvl = 0; lvl < 64; lvl++) {
      if (ALIAS_PROJECT_MARKERS.some((n) => isRegularFileSafe(join(cur, n)))) {
        const cfgName = ALIAS_CONFIG_NAMES.find((n) => isRegularFileSafe(join(cur, n)));
        const opts = cfgName ? loadAliasCompilerOptions(join(cur, cfgName), boundReal) : null;
        ctx = {
          projectDir: cur,
          baseUrlAbs: opts?.baseUrlAbs ?? null,
          paths: opts?.paths ?? null,
          pathsBase: opts?.baseUrlAbs ?? opts?.pathsDir ?? null,
        };
        break;
      }
      if (normCmp(cur) === normCmp(boundReal)) break;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  cache?.set(cacheKey, ctx);
  return ctx;
}

/** Absolute candidate bases for `spec` from tsconfig `paths` (TypeScript order: exact key, then longest wildcard prefix). */
function matchTsconfigPaths(spec, paths, pathsBase) {
  if (!paths || !pathsBase) return [];
  let best = null;
  for (const [pat, targets] of Object.entries(paths)) {
    if (DANGEROUS_KEYS.has(pat) || !Array.isArray(targets)) continue;
    const star = pat.indexOf("*");
    if (star === -1) {
      if (pat === spec) {
        best = { targets, mid: "", prefixLen: Infinity };
        break;
      }
      continue;
    }
    const prefix = pat.slice(0, star);
    const suffix = pat.slice(star + 1);
    if (spec.length >= prefix.length + suffix.length && spec.startsWith(prefix) && spec.endsWith(suffix)) {
      if (!best || prefix.length > best.prefixLen) {
        best = { targets, mid: spec.slice(prefix.length, spec.length - suffix.length), prefixLen: prefix.length };
      }
    }
  }
  if (!best) return [];
  return best.targets.filter((t) => typeof t === "string" && t.trim()).map((t) => resolve(pathsBase, t.replace("*", best.mid)));
}

function resolveImportToRelPath(fromAbs, spec, scanRoot, existingRelSet) {
  const s = String(spec || "").trim();
  if (!s) return null;
  const candidates = [];
  if (s.startsWith("./") || s.startsWith("../")) {
    const absCand = resolve(dirname(fromAbs), s);
    const realCand = safeReal(absCand) || canonClosest(absCand);
    const realRoot = canonSimple(scanRoot);
    if (!isWithinDir(realRoot, realCand)) return null;
    const relReal = toPosix(relative(realRoot, realCand));
    if (relReal && relReal !== ".." && !relReal.startsWith("../") && !isAbsolute(relReal)) {
      candidates.push(relReal);
    }
    const relRaw = toPosix(relative(scanRoot, absCand));
    if (relRaw && relRaw !== ".." && !relRaw.startsWith("../") && !isAbsolute(relRaw) && relRaw !== relReal) {
      candidates.push(relRaw);
    }
  } else {
    // Aliases resolve against the importing file's own project (nearest tsconfig/jsconfig/package.json), honouring
    // compilerOptions.paths / baseUrl, before the repo-root conventions below.
    const ctx = getAliasContext(fromAbs, scanRoot, existingRelSet);
    const absCands = [...matchTsconfigPaths(s, ctx.paths, ctx.pathsBase)];
    if (ctx.baseUrlAbs) absCands.push(resolve(ctx.baseUrlAbs, s));
    if (s.startsWith("@/") || s.startsWith("~/") || s.startsWith("#/")) {
      const sub = s.slice(2);
      absCands.push(join(ctx.projectDir, sub), join(ctx.projectDir, "src", sub));
    } else if (s.startsWith("$lib/")) {
      const sub = s.slice(5);
      absCands.push(join(ctx.projectDir, "src", "lib", sub), join(ctx.projectDir, "lib", sub));
    }
    const realRoot = canonSimple(scanRoot);
    for (const abs of absCands) {
      const realCand = canonClosest(abs);
      if (!isWithinDir(realRoot, realCand)) continue;
      const rel = toPosix(relative(realRoot, realCand));
      if (rel && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel) && !rel.split("/").includes("node_modules")) {
        candidates.push(rel);
      }
    }
    if (s.startsWith("@/") || s.startsWith("~/") || s.startsWith("#/")) {
      const sub = s.slice(2);
      candidates.push(sub, `src/${sub}`);
    } else if (s.startsWith("$lib/")) {
      const sub = s.slice(5);
      candidates.push(`src/lib/${sub}`, `lib/${sub}`);
    } else if (/^(?:src|packages|components)\//.test(s)) {
      candidates.push(s);
    }
    if (candidates.length === 0) return null;
  }

  for (const base of candidates) {
    const clean = posix.normalize(base).replace(/^\.\//, "");
    if (existingRelSet.has(clean)) return clean;
    const cleanExt = posix.extname(clean).toLowerCase();
    if (/^\.(?:[cm]?jsx?)$/.test(cleanExt)) {
      const stem = clean.slice(0, -cleanExt.length);
      const tsCounterparts =
        cleanExt === ".mjs"
          ? [".mts", ".ts", ".tsx"]
          : cleanExt === ".cjs"
          ? [".cts", ".ts", ".tsx"]
          : cleanExt === ".jsx"
          ? [".tsx", ".ts", ".mts", ".cts"]
          : [".ts", ".tsx", ".mts", ".cts"];
      for (const tx of tsCounterparts) {
        if (existingRelSet.has(`${stem}${tx}`)) return `${stem}${tx}`;
      }
    }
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
  const braceM = /\{([^}{]*)\}/.exec(specStr);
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
  const withoutBraces = specStr.replace(/\{[^}{]*\}/g, "");
  const nsM = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(withoutBraces);
  if (nsM) namespaceName = nsM[1];
  const defPart = withoutBraces.replace(/\*\s+as\s+[A-Za-z_$][\w$]*/g, "").replace(/,/g, "").trim();
  if (defPart && /^[A-Za-z_$][\w$]*$/.test(defPart)) {
    defaultName = defPart;
  }
  return { defaultName, namespaceName, named };
}

const blockedSpansCache = new WeakMap();

function getBlockedSpans(markupCtx) {
  if (!markupCtx) return [];
  let spans = blockedSpansCache.get(markupCtx);
  if (!spans) {
    spans = mergeSortedSpans([...(markupCtx.proseSpans || []), ...(markupCtx.jsStringSpans || [])]);
    blockedSpansCache.set(markupCtx, spans);
  }
  return spans;
}

/**
 * Find the `=` initializer after a `const|let|var <Ident>` declaration, skipping optional TS `: Type` annotations
 * with balanced delimiters (`(...)`, `{...}`, `[...]`, `<...>`) and `=>` function return types.
 */
function findTsAnnotationInitializerEquals(src, startIdx, maxScan = 2000) {
  let p = startIdx;
  while (p < src.length && (src[p] === " " || src[p] === "\t")) p++;
  if (p >= src.length) return -1;
  if (src[p] === "=") {
    return src[p + 1] !== "=" && src[p + 1] !== ">" ? p : -1;
  }
  if (src[p] !== ":") return -1;
  p++;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let angle = 0;
  const end = Math.min(src.length, p + maxScan);
  let lastNonWs = ":";
  for (let i = p; i < end; i++) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      i++;
      while (i < end && src[i] !== q) {
        if (src[i] === "\\" && i + 1 < end) i += 2;
        else i++;
      }
      lastNonWs = q;
      continue;
    }
    if (ch === "=" && src[i + 1] === ">") {
      lastNonWs = "=>";
      i++;
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "{") brace++;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "<") angle++;
    else if (ch === ">") angle = Math.max(0, angle - 1);
    else if (paren === 0 && brace === 0 && bracket === 0 && angle === 0) {
      if (ch === "=") {
        return src[i + 1] !== "=" && src[i + 1] !== ">" ? i : -1;
      }
      if (ch === ";") return -1;
      if (ch === "\n" || ch === "\r") {
        let k = i + 1;
        while (k < end && (src[k] === " " || src[k] === "\t" || src[k] === "\r" || src[k] === "\n")) k++;
        const nextCh = k < end ? src[k] : "";
        const contPrev = lastNonWs === ":" || lastNonWs === "=>" || lastNonWs === "|" || lastNonWs === "&" || lastNonWs === ",";
        const contNext = nextCh === "=" || nextCh === "|" || nextCh === "&" || nextCh === ".";
        if (!contPrev && !contNext) return -1;
      }
    }
    if (!/\s/.test(ch)) lastNonWs = ch;
  }
  return -1;
}

/** Parse static ES/CJS imports from a script slice, ignoring strings/comments/prose. */
function parseScriptImports(cleanComments, ext, markupCtx) {
  const imports = [];
  const blockedSpans = getBlockedSpans(markupCtx);
  const isBlockedPos = (absIdx) => hasSortedSpanAt(blockedSpans, absIdx);

  const slices = extractScriptSlices(cleanComments, ext, markupCtx);
  for (const sl of slices) {
    const s = sl.text;
    for (const hit of scanStaticImportsLinear(s, { allowSideEffect: false })) {
      const absIdx = sl.baseOffset + hit.index;
      if (isBlockedPos(absIdx)) continue;
      if (!hit.clause) continue;
      imports.push({ source: hit.source, ...parseImportClause(hit.clause) });
    }
    const cjsRe = /(?:^|[;\r\n}])[ \t]*(?:const|let|var)\s+(\{[^}{\n;]*\}|[A-Za-z_$][\w$]*)\s*=\s*require\(\s*["']([^"'\n]+)["']\s*\)/g;
    for (const m of s.matchAll(cjsRe)) {
      const absIdx = sl.baseOffset + m.index;
      if (isBlockedPos(absIdx)) continue;
      imports.push({ source: m[2].trim(), ...parseImportClause(m[1].trim()) });
    }
  }
  return imports;
}

const CLASS_COMPONENT_EXTENDS_RE =
  /\bextends\s+(?:React\.)?(?:Pure)?Component\b|\bextends\s+(?:LitElement|HTMLElement|SvelteComponent)\b/;
const CLASS_COMPONENT_EXTENDS_G_RE =
  /\bextends\s+(?:React\.)?(?:Pure)?Component\b|\bextends\s+(?:LitElement|HTMLElement|SvelteComponent)\b/g;

const blockedClassSpansCache = new WeakMap();

function getBlockedClassSpans(markupCtx) {
  if (!markupCtx) return [];
  let spans = blockedClassSpansCache.get(markupCtx);
  if (!spans) {
    const openTagSpans = (markupCtx.openTags || [])
      .filter((t) => t && t.end > t.start)
      .map((t) => [t.start, t.end]);
    spans = mergeSortedSpans([...getBlockedSpans(markupCtx), ...openTagSpans]);
    blockedClassSpansCache.set(markupCtx, spans);
  }
  return spans;
}

function skipClassGenericAt(src, ltIdx, genericCache = null) {
  if (genericCache && genericCache.has(ltIdx)) return genericCache.get(ltIdx);
  const n = src.length;
  const angleStack = [ltIdx];
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  for (let k = ltIdx + 1; k < n; k++) {
    const ch = src[k];
    if (ch === '"' || ch === "'" || ch === "`") {
      const qt = ch;
      k++;
      while (k < n && src[k] !== qt) {
        if (src[k] === "\\" && k + 1 < n) k += quotedEscLen(src, k, n);
        else k++;
      }
      continue;
    }
    if (ch === "=" && src[k + 1] === ">") {
      k++;
      continue;
    }
    if (brace === 0 && paren === 0 && bracket === 0) {
      if (ch === "<") {
        angleStack.push(k);
        continue;
      }
      if (ch === ">") {
        const openLt = angleStack.pop();
        if (genericCache && openLt !== undefined) genericCache.set(openLt, k + 1);
        if (angleStack.length === 0) return k + 1;
        continue;
      }
      if (ch === ";") {
        if (genericCache) for (const openLt of angleStack) genericCache.set(openLt, -1);
        return -1;
      }
    }
    if (ch === "{") brace++;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
  }
  if (genericCache) for (const openLt of angleStack) genericCache.set(openLt, -1);
  return -1;
}

function findClassHeaderBodyBrace(src, afterNameIdx, genericCache = null) {
  const n = src.length;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let k = afterNameIdx; k < n; k++) {
    const ch = src[k];
    if (ch === '"' || ch === "'" || ch === "`") {
      const qt = ch;
      k++;
      while (k < n && src[k] !== qt) {
        if (src[k] === "\\" && k + 1 < n) k += quotedEscLen(src, k, n);
        else k++;
      }
      continue;
    }
    if (paren === 0 && bracket === 0 && brace === 0) {
      if (ch === "<") {
        const afterGt = skipClassGenericAt(src, k, genericCache);
        if (afterGt === -1) return { braceIdx: -1, eofAtTop: false };
        k = afterGt - 1;
        continue;
      }
      if (ch === "{") return { braceIdx: k, eofAtTop: false };
      if (ch === ";") return { braceIdx: -1, eofAtTop: false };
    }
    if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "{") brace++;
    else if (ch === "}") brace = Math.max(0, brace - 1);
  }
  return { braceIdx: -1, eofAtTop: paren === 0 && bracket === 0 && brace === 0 };
}

function skipClassLeadingGeneric(src, hdrStart, braceIdx, genericCache = null) {
  let p = hdrStart;
  while (p < braceIdx && /\s/.test(src[p])) p++;
  if (src[p] === "<") {
    const afterGen = skipClassGenericAt(src, p, genericCache);
    if (afterGen !== -1 && afterGen <= braceIdx) return afterGen;
  }
  return p;
}

/** Pre-index `class <Name> ... {` declarations once per file so rendersAsComponent runs in O(1) per symbol. */
function buildClassComponentIndex(cleanComments, markupCtx = null) {
  const map = new Map();
  if (!cleanComments || !cleanComments.includes("class")) return map;
  const blockedSpans = getBlockedClassSpans(markupCtx);
  const genericCache = new Map();
  CLASS_COMPONENT_EXTENDS_G_RE.lastIndex = 0;
  let extMatch = CLASS_COMPONENT_EXTENDS_G_RE.exec(cleanComments);
  for (const m of cleanComments.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)/g)) {
    if (blockedSpans.length && hasSortedSpanAt(blockedSpans, m.index)) continue;
    const name = m[1];
    if (name === "extends") continue;
    const hdrStart = m.index + m[0].length;
    const { braceIdx, eofAtTop } = findClassHeaderBodyBrace(cleanComments, hdrStart, genericCache);
    if (braceIdx === -1) {
      if (eofAtTop) break;
      continue;
    }
    const extStart = skipClassLeadingGeneric(cleanComments, hdrStart, braceIdx, genericCache);
    while (extMatch && extMatch.index < extStart) {
      extMatch = CLASS_COMPONENT_EXTENDS_G_RE.exec(cleanComments);
    }
    const isComp = Boolean(extMatch && extMatch.index < braceIdx);
    if (!map.has(name)) map.set(name, isComp);
  }
  return map;
}

/** Extract exported component symbols from a component module or SFC. */
// dsaf/story-coverage-gap counts symbols that render: not a React context, and not a class unless it extends a
// component class (React.Component, LitElement, HTMLElement).
function rendersAsComponent(name, cleanComments, classIndex = null) {
  if (/Context$/.test(name)) return false;
  if (classIndex) {
    const isCompClass = classIndex.get(name);
    return isCompClass === undefined ? true : isCompClass;
  }
  const genericCache = new Map();
  const re = new RegExp(`\\bclass\\s+${name.replace(/\$/g, "\\$")}\\b`, "g");
  for (const m of cleanComments.matchAll(re)) {
    const hdrStart = m.index + m[0].length;
    const { braceIdx } = findClassHeaderBodyBrace(cleanComments, hdrStart, genericCache);
    if (braceIdx === -1) continue;
    const extStart = skipClassLeadingGeneric(cleanComments, hdrStart, braceIdx, genericCache);
    return CLASS_COMPONENT_EXTENDS_RE.test(cleanComments.slice(extStart, braceIdx));
  }
  return true;
}

function extractExportedComponentsFromFile(raw, relPath, cleanComments, markupCtx) {
  const blockedSpans = getBlockedSpans(markupCtx);
  const isBlocked = (idx) => hasSortedSpanAt(blockedSpans, idx);

  const names = new Set();
  const reExports = [];

  for (const m of cleanComments.matchAll(/(?:^|[;\r\n}])[ \t]*export\s+(?:async\s+)?function\s+([A-Z][A-Za-z0-9_$]*)\s*(?:<|\()/g)) {
    if (!isBlocked(m.index)) names.add(m[1]);
  }
  for (const m of cleanComments.matchAll(/(?:^|[;\r\n}])[ \t]*export\s+(?:const|let|var)\s+([A-Z][A-Za-z0-9_$]*)/g)) {
    if (isBlocked(m.index)) continue;
    const eqIdx = findTsAnnotationInitializerEquals(cleanComments, m.index + m[0].length);
    if (eqIdx === -1) continue;
    let rhsStart = eqIdx + 1;
    while (rhsStart < cleanComments.length && /\s/.test(cleanComments[rhsStart])) rhsStart++;
    let rhsEnd = rhsStart;
    while (rhsEnd < cleanComments.length && cleanComments[rhsEnd] !== "\n" && cleanComments[rhsEnd] !== ";") rhsEnd++;
    const rhs = cleanComments.slice(rhsStart, rhsEnd).trim();
    if (!rhs) continue;
    const id = m[1];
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
        if (fromSpec) {
          reExports.push({ exported: "default", imported: orig, fromSpec });
        } else {
          const defName = orig !== "default" && /^[A-Z]/.test(orig) ? orig : componentNameFromFile(relPath);
          if (defName) names.add(defName);
        }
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
  if (!s) return out;
  // Iterative frame stack over (start, end, mode) indices into `s` avoids call-stack overflow and substring copies.
  const stack = [{ mode: "expr", start: 0, end: s.length, i: 0, lastSig: "" }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.mode === "expr") {
      const { start, end } = frame;
      let pushed = false;
      while (frame.i < end) {
        const i = frame.i;
        const ch = s[i];
        if (ch === "/" && i + 1 < end && s[i + 1] === "/") {
          const nl = s.indexOf("\n", i + 2);
          frame.i = nl === -1 || nl >= end ? end : nl + 1;
          continue;
        }
        if (ch === "/" && i + 1 < end && s[i + 1] === "*") {
          const ce = s.indexOf("*/", i + 2);
          frame.i = ce === -1 || ce + 2 > end ? end : ce + 2;
          continue;
        }
        const reEnd = skipJsRegexInExpr(s, i, frame.lastSig, start);
        if (reEnd !== -1 && reEnd <= end) {
          frame.i = reEnd;
          frame.lastSig = "/";
          continue;
        }
        if (ch === '"' || ch === "'") {
          let j = i + 1;
          let buf = "";
          while (j < end && s[j] !== ch && s[j] !== "\n") {
            if (s[j] === "\\" && j + 1 < end) {
              buf += s[j + 1];
              j += quotedEscLen(s, j, end);
              continue;
            }
            buf += s[j++];
          }
          out.push(buf);
          frame.i = j + 1;
          frame.lastSig = ch;
          continue;
        }
        if (ch === "`") {
          stack.push({ mode: "tpl", start: i + 1, end, i: i + 1, buf: "" });
          pushed = true;
          break;
        }
        if (!/\s/.test(ch)) frame.lastSig = ch;
        frame.i++;
      }
      if (!pushed) stack.pop();
    } else {
      const { end } = frame;
      let j = frame.i;
      let paused = false;
      while (j < end && s[j] !== "`") {
        if (s[j] === "\\" && j + 1 < end) {
          frame.buf += s[j + 1];
          j += quotedEscLen(s, j, end);
          continue;
        }
        if (s[j] === "$" && j + 1 < end && s[j + 1] === "{") {
          out.push(frame.buf);
          frame.buf = "";
          const endB = findBalancedDelimEndSimple(s, j + 1, "{", "}", true);
          if (endB === -1 || endB >= end) break;
          frame.i = endB + 1;
          stack.push({ mode: "expr", start: j + 2, end: endB, i: j + 2, lastSig: "" });
          paused = true;
          break;
        }
        frame.buf += s[j++];
      }
      if (paused) continue;
      out.push(frame.buf);
      stack.pop();
      const parent = stack[stack.length - 1];
      parent.i = j + 1;
      parent.lastSig = "`";
    }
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
  const m = /^(bg|text|border)-((?:\[[^\]]*\]|[^\s/[\]])+)(?:\/(\[[^\]]*\]|[^\s]+))?$/i.exec(c);
  if (!m) return false;
  const fam = m[1].toLowerCase();
  if (fam === "bg") return !TW_NON_COLOR_BG_RE.test(c) && /^bg-/i.test(c);
  if (fam === "text") {
    if (TW_NON_COLOR_TEXT_RE.test(c)) return false;
    if (/^text-\[\s*(?:length:\s*[^\]]+|-?\d+(?:\.\d+)?(?:px|rem|em|ch|vw|vh|%))\s*\]$/i.test(c)) return false;
    return /^text-/i.test(c);
  }
  if (TW_NON_COLOR_BORDER_RE.test(c) || TW_BORDER_LENGTH_ARBITRARY_RE.test(c)) return false;
  return /^border-/i.test(c);
}

function maskTwBracketSpaces(tok) {
  const s = String(tok || "");
  if (!/\s/.test(s)) return s;
  let br = 0;
  let par = 0;
  let q = null;
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) {
        out += ch + s[i + 1];
        i++;
        continue;
      }
      if (ch === q) q = null;
      out += /\s/.test(ch) ? "\u001f" : ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      out += ch;
    } else if (ch === "[") {
      br++;
      out += ch;
    } else if (ch === "]") {
      br = Math.max(0, br - 1);
      out += ch;
    } else if (ch === "(") {
      par++;
      out += ch;
    } else if (ch === ")") {
      par = Math.max(0, par - 1);
      out += ch;
    } else if ((br > 0 || par > 0) && /\s/.test(ch)) {
      out += "\u001f";
    } else {
      out += ch;
    }
  }
  return out;
}

function isColorOrSpacingUtility(tok) {
  const parts = splitTwTokenParts(maskTwBracketSpaces(tok));
  if (!parts.valid) return false;
  const core = parts.core.replace(/\u001f/g, " ");
  return isColorUtilityCore(core) || TW_SPACING_CORE_RE.test(core);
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
  const isDynamicBinding =
    attr.valueKind === "expr" ||
    (ext === ".vue" && (attr.rawName === ":style" || attr.rawName === "v-bind:style"));
  if (isDynamicBinding) {
    const inner = trimmed.replace(/^\{|\}$/g, "").trim();
    if (!inner || trimmed === "{}" || trimmed === "[]" || trimmed === "undefined" || trimmed === "null" || trimmed === "false") {
      return false;
    }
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

/** Mask of non-code spans: 1 = JS string, 2 = JSX open tag, 3 = JSX text, plus precomputed closing delimiter indices. */
function buildWrapperScanMask(src, markupCtx) {
  const n = src.length;
  const mask = new Uint8Array(n);
  for (const [a, b] of markupCtx.jsStringSpans) mask.fill(1, a, b);
  for (const [a, b] of markupCtx.proseSpans) mask.fill(3, a, b);
  const tagAt = new Map();
  for (const t of markupCtx.openTags) {
    if (t.end > t.start) mask.fill(2, t.start, t.end);
    tagAt.set(t.start, t);
  }

  const matchClose = new Int32Array(n).fill(-1);
  const parenStack = [];
  const bracketStack = [];
  const braceStack = [];
  const tplBraceDepths = [];
  let inTpl = false;
  let lastSig = "";

  for (let i = 0; i < n; i++) {
    const m = mask[i];
    if (m === 2) {
      const t = tagAt.get(i);
      if (t && t.end > i) i = t.end - 1;
      lastSig = ">";
      continue;
    }
    if (m !== 0) {
      lastSig = m === 1 ? '"' : ">";
      continue;
    }
    const ch = src[i];
    if (inTpl) {
      if (ch === "\\" && i + 1 < n) {
        i += quotedEscLen(src, i, n) - 1;
        continue;
      }
      if (ch === "$" && i + 1 < n && src[i + 1] === "{") {
        tplBraceDepths.push(braceStack.length);
        braceStack.push(i + 1);
        i++;
        inTpl = false;
        lastSig = "{";
        continue;
      }
      if (ch === "`") {
        inTpl = false;
        lastSig = "`";
      }
      continue;
    }
    if (ch === "/" && i + 1 < n && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl === -1 ? n - 1 : nl;
      continue;
    }
    if (ch === "/" && i + 1 < n && src[i + 1] === "*") {
      const ce = src.indexOf("*/", i + 2);
      i = ce === -1 ? n - 1 : ce + 1;
      continue;
    }
    const reEnd = skipJsRegexInExpr(src, i, lastSig, 0);
    if (reEnd !== -1 && reEnd <= n) {
      i = reEnd - 1;
      lastSig = "/";
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n && src[j] !== ch && src[j] !== "\n") {
        if (src[j] === "\\" && j + 1 < n) j += quotedEscLen(src, j, n);
        else j++;
      }
      i = j < n ? j : n - 1;
      lastSig = ch;
      continue;
    }
    if (ch === "`") {
      inTpl = true;
      lastSig = "`";
      continue;
    }
    if (ch === "(") {
      parenStack.push({ idx: i, isCtrl: isCtrlParenAt(src, i, 0, true) });
      lastSig = "(";
    } else if (ch === ")") {
      const pEntry = parenStack.pop();
      if (pEntry !== undefined) matchClose[pEntry.idx] = i;
      lastSig = pEntry?.isCtrl ? "control)" : ")";
    } else if (ch === "[") {
      bracketStack.push(i);
      lastSig = "[";
    } else if (ch === "]") {
      const open = bracketStack.pop();
      if (open !== undefined) matchClose[open] = i;
      lastSig = "]";
    } else if (ch === "{") {
      braceStack.push(i);
      lastSig = "{";
    } else if (ch === "}") {
      const open = braceStack.pop();
      if (open !== undefined) matchClose[open] = i;
      if (tplBraceDepths.length > 0 && braceStack.length === tplBraceDepths[tplBraceDepths.length - 1]) {
        tplBraceDepths.pop();
        inTpl = true;
      }
      lastSig = "}";
    } else if (!/\s/.test(ch)) {
      lastSig = ch === ">" && i > 0 && src[i - 1] === "=" ? "=>" : ch;
    }
  }
  return { src, mask, tagAt, matchClose, genericCache: new Map() };
}

function wsSkip(ctx, p) {
  while (p < ctx.src.length && /\s/.test(ctx.src[p])) p++;
  return p;
}

/** Index of the delimiter closing the one at openIdx, counting only unmasked code. -1 when unbalanced. */
function wrapperMatchDelim(ctx, openIdx, open, close) {
  if (openIdx < 0 || openIdx >= ctx.src.length || ctx.mask[openIdx] !== 0 || ctx.src[openIdx] !== open) return -1;
  const closeIdx = ctx.matchClose[openIdx];
  return closeIdx >= 0 && ctx.src[closeIdx] === close ? closeIdx : -1;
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
  const { src, mask, tagAt, matchClose } = ctx;
  const out = [];
  const braceStack = [];
  let nonBlockCount = 0;
  const parenWordStack = [];
  let bracketDepth = 0;
  const genericCache = ctx.genericCache || (ctx.genericCache = new Map());
  let prevSig = "{";
  let prevWord = "";
  let lastParenWord = "";
  let lastParenIsFn = false;
  let sawFnKeyword = false;
  let inReturnType = false;
  let justSkippedReturnTypeBrace = false;
  const isBlockKind = (k) => k === "block" || k === "switch";
  const topSwitch = () => {
    const top = braceStack.length ? braceStack[braceStack.length - 1] : null;
    return top && typeof top === "object" && top.kind === "switch" ? top : null;
  };
  const classifyBrace = () => {
    if (inReturnType) {
      const continuesType =
        prevSig === ":" ||
        prevSig === "|" ||
        prevSig === "&" ||
        prevSig === "=>" ||
        prevSig === "?" ||
        prevSig === "=" ||
        prevSig === "," ||
        prevSig === "<" ||
        prevSig === "(" ||
        prevSig === "[" ||
        (prevSig === "word" && (prevWord === "is" || prevWord === "extends" || prevWord === "infer"));
      return continuesType ? "obj" : "fn";
    }
    if (prevSig === "=>") return "fn";
    if (prevSig === "}" && justSkippedReturnTypeBrace) return "fn";
    if (prevSig === ")") {
      if (!WRAPPER_CONTROL_WORDS.has(lastParenWord)) return "fn";
      return lastParenWord === "switch" ? "switch" : "block";
    }
    if (prevSig === "word" && WRAPPER_BLOCK_WORDS.has(prevWord)) return "block";
    if (prevSig === "{" || prevSig === "}" || prevSig === ";" || prevSig === "case:") return "block";
    return "obj";
  };
  let i = start;
  while (i < end) {
    const m = mask[i];
    if (m === 2) {
      const t = tagAt.get(i);
      i = t ? t.end : i + 1;
      prevSig = ">";
      justSkippedReturnTypeBrace = false;
      continue;
    }
    if (m) {
      prevSig = m === 1 ? '"' : "text";
      justSkippedReturnTypeBrace = false;
      i++;
      continue;
    }
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const reLastSig =
      prevSig === "word"
        ? prevWord.slice(-1)
        : prevSig === ")" && WRAPPER_CONTROL_WORDS.has(lastParenWord)
        ? "control)"
        : prevSig === "case:"
        ? ":"
        : prevSig;
    const reEnd = ch === "/" ? skipJsRegexInExpr(src, i, reLastSig, start) : -1;
    if (reEnd !== -1 && reEnd <= end) {
      prevSig = "/";
      justSkippedReturnTypeBrace = false;
      i = reEnd;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < end && /[\w$]/.test(src[j])) j++;
      const w = src.slice(i, j);
      if (w === "return" && src[i - 1] !== "." && nonBlockCount === 0) out.push(i);
      if (w === "function" && src[i - 1] !== ".") sawFnKeyword = true;
      const sw = topSwitch();
      if (
        sw &&
        src[i - 1] !== "." &&
        parenWordStack.length === sw.parenBase &&
        bracketDepth === sw.bracketBase &&
        (w === "case" || w === "default")
      ) {
        sw.pendingCase = true;
        sw.caseTernary = 0;
      }
      prevSig = "word";
      prevWord = w;
      justSkippedReturnTypeBrace = false;
      i = j;
      continue;
    }
    if (ch === "=" && src[i + 1] === ">") {
      prevSig = "=>";
      sawFnKeyword = false;
      justSkippedReturnTypeBrace = false;
      i += 2;
      continue;
    }
    if (ch === "?" && src[i + 1] !== "." && src[i + 1] !== "?" && src[i - 1] !== "?") {
      const sw = topSwitch();
      if (sw && sw.pendingCase && parenWordStack.length === sw.parenBase && bracketDepth === sw.bracketBase) {
        sw.caseTernary++;
      }
      justSkippedReturnTypeBrace = false;
      prevSig = ch;
      i++;
      continue;
    }
    if (ch === ":") {
      justSkippedReturnTypeBrace = false;
      const sw = topSwitch();
      if (sw && sw.pendingCase && parenWordStack.length === sw.parenBase && bracketDepth === sw.bracketBase) {
        if (sw.caseTernary > 0) {
          sw.caseTernary--;
          prevSig = ":";
        } else {
          sw.pendingCase = false;
          prevSig = "case:";
        }
        i++;
        continue;
      }
      if (prevSig === ")" && lastParenIsFn) {
        inReturnType = true;
      }
      prevSig = ":";
      i++;
      continue;
    }
    if (ch === "(") {
      parenWordStack.push({ word: prevSig === "word" ? prevWord : "", isFn: sawFnKeyword });
      sawFnKeyword = false;
    } else if (ch === ")") {
      const pEntry = parenWordStack.length ? parenWordStack.pop() : null;
      lastParenWord = pEntry ? pEntry.word : "";
      lastParenIsFn = Boolean(pEntry && pEntry.isFn);
      sawFnKeyword = false;
    } else if (ch === "[") {
      bracketDepth++;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === "{") {
      const kind = classifyBrace();
      const skipAsReturnTypeBrace = kind === "obj" && inReturnType;
      if (!isBlockKind(kind)) {
        const closeBrace = matchClose[i];
        if (closeBrace !== -1 && closeBrace < end) {
          prevSig = "}";
          if (kind === "fn") {
            inReturnType = false;
            justSkippedReturnTypeBrace = false;
          } else {
            justSkippedReturnTypeBrace = skipAsReturnTypeBrace;
          }
          i = closeBrace + 1;
          continue;
        }
      }
      sawFnKeyword = false;
      inReturnType = false;
      justSkippedReturnTypeBrace = false;
      if (kind === "switch") {
        braceStack.push({
          kind: "switch",
          parenBase: parenWordStack.length,
          bracketBase: bracketDepth,
          pendingCase: false,
          caseTernary: 0,
        });
      } else {
        braceStack.push(kind);
      }
      if (!isBlockKind(kind)) nonBlockCount++;
    } else if (ch === "}") {
      sawFnKeyword = false;
      inReturnType = false;
      justSkippedReturnTypeBrace = false;
      if (braceStack.length) {
        const popped = braceStack.pop();
        const poppedKind = typeof popped === "object" ? popped.kind : popped;
        if (!isBlockKind(poppedKind)) nonBlockCount--;
      }
    } else if (ch === ";") {
      sawFnKeyword = false;
      inReturnType = false;
      justSkippedReturnTypeBrace = false;
    } else if (ch === "<" && sawFnKeyword) {
      const afterGen = skipClassGenericAt(src, i, genericCache);
      if (afterGen !== -1 && afterGen <= end) {
        prevSig = ">";
        justSkippedReturnTypeBrace = false;
        i = afterGen;
        continue;
      }
      sawFnKeyword = false;
      justSkippedReturnTypeBrace = false;
    } else {
      justSkippedReturnTypeBrace = false;
    }
    prevSig = ch;
    i++;
  }
  return out;
}

function wrapperSkipReturnTypeAnnotation(ctx, colonIdx, kind) {
  const { src, mask, tagAt } = ctx;
  const n = src.length;
  const maxEnd = Math.min(n, colonIdx + 2000);
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  let lastSig = ":";
  let lastWord = "";
  let i = colonIdx + 1;
  while (i < maxEnd) {
    const m = mask[i];
    if (m === 2) {
      const t = tagAt.get(i);
      i = t ? t.end : i + 1;
      lastSig = ">";
      continue;
    }
    if (m) {
      lastSig = m === 1 ? '"' : "text";
      i++;
      continue;
    }
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "=" && src[i + 1] === ">") {
      if (kind === "arrow" && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
        return i;
      }
      lastSig = "=>";
      i += 2;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < maxEnd && /[\w$]/.test(src[j])) j++;
      lastWord = src.slice(i, j);
      lastSig = "word";
      i = j;
      continue;
    }
    if (paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
      if (ch === ";") return -1;
      if (kind === "function" && ch === "{") {
        const continuesType =
          lastSig === ":" ||
          lastSig === "|" ||
          lastSig === "&" ||
          lastSig === "=>" ||
          lastSig === "?" ||
          lastSig === "=" ||
          (lastSig === "word" && (lastWord === "is" || lastWord === "extends" || lastWord === "infer"));
        if (!continuesType) return i;
      }
    }
    if (ch === "(") paren++;
    else if (ch === ")") {
      if (paren === 0) return -1;
      paren--;
    } else if (ch === "[") bracket++;
    else if (ch === "]") {
      if (bracket === 0) return -1;
      bracket--;
    } else if (ch === "{") brace++;
    else if (ch === "}") {
      if (brace === 0) return -1;
      brace--;
    } else if (ch === "<") angle++;
    else if (ch === ">") {
      if (angle > 0) angle--;
    }
    lastSig = ch;
    i++;
  }
  return -1;
}

/** Parse a function expression (optionally inside memo()/forwardRef()) at p into its body. */
function wrapperParseFunctionExpr(ctx, p) {
  const { src } = ctx;
  const genericCache = ctx.genericCache || (ctx.genericCache = new Map());
  let q = wsSkip(ctx, p);
  for (let hops = 0; hops < 3; hops++) {
    const hm = /^(?:React\s*\.\s*)?(?:memo|forwardRef)\b\s*/.exec(src.slice(q, q + 40));
    if (!hm) break;
    q += hm[0].length;
    if (src[q] === "<") {
      const g = skipClassGenericAt(src, q, genericCache);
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
      const g = skipClassGenericAt(src, q, genericCache);
      if (g === -1) return null;
      q = wsSkip(ctx, g);
    }
    if (src[q] !== "(") return null;
    const close = wrapperMatchDelim(ctx, q, "(", ")");
    if (close === -1) return null;
    let b = wsSkip(ctx, close + 1);
    if (src[b] === ":") {
      b = wrapperSkipReturnTypeAnnotation(ctx, b, "function");
      if (b === -1) return null;
    }
    if (src[b] !== "{") return null;
    const bodyClose = wrapperMatchDelim(ctx, b, "{", "}");
    return bodyClose === -1 ? null : { kind: "block", bodyStart: b + 1, bodyEnd: bodyClose };
  }
  if (src[q] === "<") {
    const g = skipClassGenericAt(src, q, genericCache);
    if (g === -1) return null;
    q = wsSkip(ctx, g);
  }
  let afterParams;
  if (src[q] === "(") {
    const close = wrapperMatchDelim(ctx, q, "(", ")");
    if (close === -1) return null;
    afterParams = wsSkip(ctx, close + 1);
    if (src[afterParams] === ":") {
      afterParams = wrapperSkipReturnTypeAnnotation(ctx, afterParams, "arrow");
      if (afterParams === -1) return null;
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
  for (const m of src.matchAll(/(?:^|[;\r\n}])[ \t]*(export[ \t]+)?(?:const|let|var)[ \t]+([A-Z][\w$]*)/g)) {
    const off = at(m, /(?:const|let|var)/);
    if (mask[off]) continue;
    const eqIdx = findTsAnnotationInitializerEquals(src, m.index + m[0].length);
    if (eqIdx === -1) continue;
    const body = wrapperParseFunctionExpr(ctx, eqIdx + 1);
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
  for (const m of src.matchAll(/(?:^|[;\r\n}])[ \t]*export[ \t]*\{([^}{]*)\}(?![ \t]*from\b)/g)) {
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
      if (re.exported === "*" && exportName === "default") continue;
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
  if (opts.gateVendored !== undefined && opts.gateVendored !== null && typeof opts.gateVendored !== "boolean") {
    throw new Error("Option 'gateVendored' must be a boolean when provided.");
  }
  if (
    opts.config?.locked?.includes("gateVendored") &&
    opts.gateVendored !== undefined &&
    opts.gateVendored !== null &&
    Boolean(opts.gateVendored) !== Boolean(opts.config.gateVendored)
  ) {
    throw new Error(
      `gateVendored '${Boolean(opts.gateVendored)}' conflicts with "gateVendored": ${opts.config.gateVendored ?? "unset"}, locked by ${opts.config.path || opts.config.lockedBy || "config"}`
    );
  }
  const readTextFn = typeof opts.readText === "function" ? opts.readText : null;
  const effectiveMaxFileBytes =
    typeof opts.maxFileBytes === "number" && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes >= 0
      ? opts.maxFileBytes
      : typeof opts.config?.maxFileSize === "number" && Number.isFinite(opts.config.maxFileSize) && opts.config.maxFileSize >= 0
      ? opts.config.maxFileSize
      : 1_000_000;
  const baseDir = isSingleFile ? dirname(absRoot) : absRoot;
  const scopedOpts = { ...opts, configBaseDir: opts.configBaseDir || baseDir, boundaryDir: opts.boundaryDir || baseDir };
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

  const exclusionClass = adoptionExclusions(scanRoot, opts.config);
  const codeFiles = [];
  const storyFiles = [];
  const protectedSkipped = [];
  let testSkippedCount = 0;

  for (const f of allFiles) {
    if (isProtectedFile(f.abs, rules.protectedContexts)) {
      protectedSkipped.push(f.rel);
      continue;
    }
    if (isTestOrVendorFile(exclusionClass, f.rel)) {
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
    if (isTestOrVendorFile(exclusionClass, relPath) || STORY_FILE_RE.test(relPath)) return false;
    const ext = extname(relPath).toLowerCase();
    if (!CODE_EXTS.has(ext) && ext !== ".ts" && ext !== ".js") return false;
    if (/(?:^|\/)(?:use[A-Z][^/]*|utils?|helpers?|types?|constants?|tokens?|styles?|cn|theme)\.[^.]+$/i.test(relPath)) return false;
    if (/^(?:apps|sites|demos?|examples?)\//i.test(relPath)) return false;
    const matchedPkgDir = [...pkgsMeta.pkgByDir.keys()]
      .filter((d) => d !== "." && (relPath.startsWith(`${d}/src/`) || relPath === `${d}/src`))
      .sort((a, b) => b.length - a.length)[0];
    if (matchedPkgDir) {
      const meta = pkgsMeta.pkgByDir.get(matchedPkgDir);
      if (meta?.hasAppDep) return false;
      if (pkgsMeta.dsPackageDirs.size > 0 && !pkgsMeta.dsPackageDirs.has(matchedPkgDir)) return false;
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
      const classIndex = buildClassComponentIndex(cleanComments, markupCtx);
      for (const compName of expInfo.names) {
        if (!rendersAsComponent(compName, cleanComments, classIndex)) continue;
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
          if (k === "default") continue;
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
            const barrelMap = barrelExportTargets.get(resolvedRel);
            if (barrelMap) {
              if (imp.defaultName && barrelMap.has("default")) {
                for (const ck of barrelMap.get("default")) exportedComponentMap.get(ck)?.storyFiles.add(sf.rel);
              }
              if (imp.namespaceName) {
                for (const set of barrelMap.values()) {
                  for (const ck of set) exportedComponentMap.get(ck)?.storyFiles.add(sf.rel);
                }
              }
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
    const resolvedRel = resolveImportToRelPath(fromAbs, s, baseDir, repoExistingRelSet);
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
          const isClassExpr =
            attr.valueKind === "expr" ||
            (ext === ".vue" && (attr.rawName === ":class" || attr.rawName === "v-bind:class"));
          const strCandidates = isClassExpr ? extractStringLiteralsFromExpr(attr.valueText) : [attr.valueText];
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
        onOff: opts?.onOff,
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

  // Finalize Mode S Story Coverage, per component family: compound parts (AccordionItem, AccordionItemTrigger) and the
  // sub-part files of a component folder (ActionList/Item.tsx) are covered by the family's stories, the way Chakra and
  // Primer organise them. Only a project that uses Storybook (a story file, a Storybook dependency or .storybook/) is held
  // to story coverage.
  const usesStorybook =
    storyFiles.length > 0 ||
    [...pkgsMeta.pkgByDir.values(), ...repoPkgsMeta.pkgByDir.values()].some((p) => p.usesStorybook) ||
    existsSync(join(scanRoot, ".storybook")) ||
    existsSync(join(absRoot, ".storybook"));
  const normStem = (t) => String(t || "").toLowerCase().replace(/[-_.]/g, "");
  const storyStems = new Set(storyFiles.map((f) => normStem(posix.basename(f.rel).replace(STORY_FILE_RE, ""))));
  const GENERIC_DIRS = new Set(["", ".", "src", "lib", "components", "component", "ui", "primitives", "internal", "core", "react", "vue", "svelte"]);
  const familyOfComponent = (c) => {
    const dir = posix.dirname(c.file);
    const dirKey = normStem(posix.basename(dir));
    const stem = normStem(posix.basename(c.file).replace(/\.[^.]+$/, ""));
    const name = c.name.toLowerCase();
    if (!GENERIC_DIRS.has(dirKey) && (stem === dirKey || name.startsWith(dirKey) || storyStems.has(dirKey))) {
      return { key: `dir:${dir}`, label: toPascalCase(posix.basename(dir)) || c.name, stem: dirKey };
    }
    if (stem.length >= 3 && name.startsWith(stem)) return { key: `file:${c.file}`, label: toPascalCase(posix.basename(c.file).replace(/\.[^.]+$/, "")) || c.name, stem };
    return { key: `comp:${c.file}::${c.name}`, label: c.name, stem: name };
  };
  const families = new Map();
  for (const c of exportedComponentMap.values()) {
    const fam = familyOfComponent(c);
    if (!families.has(fam.key)) families.set(fam.key, { ...fam, members: [], covered: storyStems.has(fam.stem) });
    const entry = families.get(fam.key);
    entry.members.push(c);
    if (c.storyFiles.size > 0) entry.covered = true;
  }
  const familyOfKey = new Map();
  for (const fam of families.values()) for (const c of fam.members) familyOfKey.set(`${c.file}::${c.name}`, fam);
  const exportedComponents = [...exportedComponentMap.values()]
    .map((c) => ({
      name: c.name,
      file: c.file,
      covered: c.storyFiles.size > 0 || Boolean(familyOfKey.get(`${c.file}::${c.name}`)?.covered),
      storyFiles: [...c.storyFiles].sort(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, "en") || a.file.localeCompare(b.file, "en"));
  const familyList = [...families.values()];
  const exportedComponentsCount = familyList.length;
  const coveredComponentsCount = familyList.filter((f) => f.covered).length;
  const missingStoryDetails = familyList
    .filter((f) => !f.covered)
    .map((f) => ({ name: f.label, file: f.members[0].file }))
    .sort((a, b) => a.name.localeCompare(b.name, "en") || a.file.localeCompare(b.file, "en"));
  const missingStories = [...new Set(missingStoryDetails.map((m) => m.name))].sort();
  const storyCoveragePct =
    storyCoverageApplicable && usesStorybook && exportedComponentsCount > 0
      ? Number(((coveredComponentsCount / exportedComponentsCount) * 100).toFixed(1))
      : null;

  // Threshold Finish findings
  const scopeLabel = normScope || ".";
  // A styled DS must be there to adopt: a design-system dependency that is not a headless behaviour library
  // (@headlessui/react, Radix primitives, React Aria, Ariakit ...), a DS package or DS source folder of the project, a
  // configured component source, or DS usage. Without one there is no DS button to use instead of <button>.
  const dsLikeDeps = [...new Set([...pkgsMeta.pkgByDir.values(), ...repoPkgsMeta.pkgByDir.values()].flatMap((p) => p.depNames || []))].filter(
    (d) => (BUILTIN_WELL_KNOWN_DS_RE.test(d) || BUILTIN_SCOPED_DS_PKG_RE.test(d)) && !HEADLESS_UI_PKG_RE.test(d)
  );
  const styledDsPresent =
    dsLikeDeps.length > 0 ||
    dsInstances > 0 ||
    rules.componentSources.length > 0 ||
    hasDsLibraryPkg ||
    rootPkgIsDs ||
    repoRootPkgIsDs ||
    codeFiles.some((f) => isUnderDsDirectory(f.rel));
  if (styledDsPresent && totalOpportunities >= 10 && componentAdoptionPct !== null && componentAdoptionPct < 50) {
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
      message: `Story coverage is ${storyCoveragePct}% (${coveredComponentsCount}/${exportedComponentsCount} exported component families covered; < 80% threshold). Missing stories: ${preview}.`,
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
    configBaseDir: opts.configBaseDir || baseDir,
    maxFileBytes: effectiveMaxFileBytes,
  });
  if (engineeringDiscipline.findings.length > 0) {
    allActiveFindings.push(...engineeringDiscipline.findings);
  }

  let vendored = new Map();
  let vendoredMoved = 0;
  if (shouldApplyPolicy) {
    if (opts.config !== undefined) syncCustomRules(opts.config);
    let gated = applyGateProfile(allActiveFindings, effProfile, { ruleSet: effRuleSet });
    let gatedWaived = applyGateProfile(allWaivedFindings, effProfile, { ruleSet: effRuleSet });
    if (opts.config) {
      gated = applyConfigRules(gated, opts.config, opts.onOff);
      gatedWaived = applyConfigRules(gatedWaived, opts.config);
    }
    const gateVendored =
      opts.gateVendored !== undefined && opts.gateVendored !== null
        ? Boolean(opts.gateVendored)
        : opts.config?.gateVendored === true;
    if (!gateVendored) {
      const vendoredCandidateRoot = isSingleFile ? dirname(scanRoot) : scanRoot;
      const vendoredCandidates = allFiles.map((f) => ({ rel: f.rel, full: canonParent(f.abs) }));
      const seenCandRel = new Set(vendoredCandidates.map((c) => c.rel));
      const candRootReal = canonSimple(vendoredCandidateRoot);
      for (const f of gated) {
        const rel = typeof f?.file === "string" ? f.file : "";
        if (!rel || rel === "." || rel === normScope || seenCandRel.has(rel)) continue;
        const full = resolve(vendoredCandidateRoot, rel);
        const fullReal = safeReal(full);
        if (!fullReal || !isWithinDir(candRootReal, fullReal)) continue;
        seenCandRel.add(rel);
        vendoredCandidates.push({ rel, full: canonParent(full) });
      }
      const vendoredConfig = opts.config?.path ? { ...opts.config, path: canonParent(opts.config.path) } : opts.config || null;
      vendored = detectVendoredFiles(vendoredCandidates, {
        config: vendoredConfig,
        configBaseDir: canonClosest(opts.configBaseDir || baseDir),
        changedLines: opts.vendoredChangedLines || null,
      });
      if (vendored.size > 0 && !opts.vendoredDetectOnly) {
        ({ findings: gated, moved: vendoredMoved } = applyVendoredDemotion(gated, vendored, { config: opts.config || null }));
        const waivedVendoredClone = new Map([...vendored.entries()].map(([k, v]) => [k, { ...v }]));
        gatedWaived = applyVendoredDemotion(gatedWaived, waivedVendoredClone, { config: opts.config || null }).findings;
      }
    }
    // Story and example files: Reflex findings one level lower, after the profile, config and vendored levels (ci-report.mjs applyFileKindDemotion).
    gated = applyFileKindDemotion(gated, { config: opts.config || null }).findings;
    gatedWaived = applyFileKindDemotion(gatedWaived, { config: opts.config || null }).findings;
    if (opts.waivers) {
      const waiverReportBase = isSingleFile ? dirname(scanRoot) : scanRoot;
      const cw = applyCentralWaivers(gated, opts.waivers, {
        allowFloorWaivers: Boolean(opts.config?.allowFloorWaivers),
        profile: effProfile,
        ruleSet: effRuleSet,
        config: opts.config,
        reportRoot: waiverReportBase,
        readText: (abs) => readTextWithCache(abs, opts.readText, 10_000_000),
        absPath: (f) => {
          const ff = String(f?.file || "");
          if (!ff) return isSingleFile ? scanRoot : waiverReportBase;
          if (isSingleFile) return ff === basename(scanRoot) ? scanRoot : resolve(waiverReportBase, ff);
          if (normScope && (ff === normScope || ff === ".")) return resolve(absRoot, ff);
          return resolve(scanRoot, ff);
        },
      });
      gated = cw.active;
      if (cw.waived.length > 0) {
        gatedWaived.push(...cw.waived);
        if (vendored && vendored.size > 0) {
          for (const wf of cw.waived) {
            if (typeof wf?.demotedBy === "string" && wf.demotedBy.startsWith("vendored:")) {
              vendoredMoved = Math.max(0, vendoredMoved - 1);
              const vEntry = typeof wf.file === "string" ? vendored.get(wf.file) : undefined;
              if (vEntry && vEntry.findings > 0) vEntry.findings--;
            }
          }
        }
      }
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
      ...(opts.vendoredDetectOnly ? {} : vendoredFilesSection(vendored, vendoredMoved)),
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
      filesLoaded: rules.filesLoaded.map((p) => toPosix(relative(baseDir, p) || basename(p))),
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
        let rawReg = typeof opts.readText === "function" ? opts.readText(candPath, 2_000_000) : undefined;
        if (rawReg === null) {
          errors.push("registry.json exceeds 2 MB size limit or could not be read");
        } else {
          if (rawReg === undefined || (typeof rawReg === "string" && (rawReg.includes("\u0000") || rawReg.charCodeAt(0) === 0xfffd))) {
            rawReg = decodeSourceBytes(readFileSync(candPath));
          }
          if (typeof rawReg !== "string") {
            errors.push("registry.json contains binary or unreadable content");
          } else {
            parsed = JSON.parse(stripBom(rawReg));
          }
        }
      } catch (err) {
        errors.push(`Invalid JSON in registry.json: ${safeErr(err)}`);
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
            if (isAbsolute(cleanP) || /^[A-Za-z]:/.test(cleanP) || /^[\\/]/.test(cleanP) || cleanP.split(/[\\/]/).includes("..")) {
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
  const absRoot = canonSimple(resolve(rootDir || "."));
  const isModeS = opts.mode === "S" || opts.force === true;
  const effectiveMaxFileBytes =
    typeof opts.maxFileBytes === "number" && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes >= 0
      ? opts.maxFileBytes
      : typeof opts.config?.maxFileSize === "number" && Number.isFinite(opts.config.maxFileSize) && opts.config.maxFileSize >= 0
      ? opts.config.maxFileSize
      : 1_000_000;
  const cfgIgnorePred = opts.config?.ignores?.length ? ignoreMatcher(opts.config) : null;
  const cfgBaseDir = canonClosest(opts.config?.path ? dirname(opts.config.path) : opts.configBaseDir ? resolve(opts.configBaseDir) : absRoot);
  const isConfigIgnoredAbs = (absPath) => {
    if (!cfgIgnorePred || !absPath) return false;
    const relCfg = toPosix(relative(cfgBaseDir, canonParent(absPath)));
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

  const exclusionClass = adoptionExclusions(absRoot, opts.config);
  const isOutputDir = (rel) => exclusionClass(rel, true) === "output";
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
      if (ent.name === ".git" || ent.name === "node_modules" || ent.name === ".dsaf") continue;
      const full = join(dirAbs, ent.name);
      if (skipBuild && ent.isDirectory() && isOutputDir(toPosix(relative(absRoot, full)))) continue;
      try {
        const real = (realpathSync.native || realpathSync)(full);
        const ciFs = process.platform === "darwin" || process.platform === "win32";
        const relCheck = relative(ciFs ? rootReal.toLowerCase() : rootReal, ciFs ? real.toLowerCase() : real);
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
      const rawAbs = typeof item === "string" ? resolve(absRoot, item) : item?.abs || item?.full;
      if (!rawAbs) continue;
      if (typeof item === "object" && item !== null && (item.isSymlink || item.isSym)) continue;
      let abs = resolve(rawAbs);
      let relRaw = relFromRootPreservingCase(absRoot, abs);
      if (!relRaw || relRaw === "." || relRaw === ".." || relRaw.startsWith(`..${sep}`) || isAbsolute(relRaw)) {
        abs = canonParent(rawAbs);
        relRaw = relFromRootPreservingCase(absRoot, abs);
      }
      if (!relRaw || relRaw === "." || relRaw === ".." || relRaw.startsWith(`..${sep}`) || isAbsolute(relRaw)) continue;
      const rel = toPosix(relRaw);
      const segs = rel.split("/");
      if (segs.length > 9) continue;
      if (isOutputDir(posix.dirname(rel))) continue;
      const real = (typeof item === "object" && item?.real) || safeReal(abs);
      if (!real || !isWithinDir(rootReal, real)) continue;
      const realRelRaw = relFromRootPreservingCase(rootReal, real);
      if (!realRelRaw || realRelRaw === "." || realRelRaw === ".." || realRelRaw.startsWith(`..${sep}`) || isAbsolute(realRelRaw)) continue;
      const realRel = toPosix(realRelRaw);
      const realSegs = realRel.split("/");
      if (realSegs.length > 9) continue;
      if (isOutputDir(posix.dirname(realRel))) continue;
      if (normCmp(rel) !== normCmp(realRel)) continue;
      try {
        if (!statSync(real).isFile()) continue;
      } catch {
        if (!item?.real) continue;
      }
      const canonAbs = join(absRoot, ...realSegs);
      if (!isConfigIgnoredAbs(canonAbs)) nonBuildFiles.push(canonAbs);
    }
  } else {
    nonBuildFiles = walk(absRoot, 0, true).filter((p) => !isConfigIgnoredAbs(p));
  }

  // 1. Package inspection (optional peers scoped per package; animation libraries checked per package + across workspace)
  const pkgScopes = [];
  const pkgPaths = nonBuildFiles.filter((p) => basename(p) === "package.json");
  let animPkgFile = null;
  let reportedAnimFinding = false;
  for (const pkgPath of pkgPaths) {
    try {
      const rawPkg = readTextWithCache(pkgPath, opts.readText, 512_000);
      if (rawPkg === null) continue;
      const pkg = JSON.parse(rawPkg);
      if (!isPlainObject(pkg)) continue;
      const pkgDir = dirname(pkgPath);
      const pkgRel = toPosix(relative(absRoot, pkgPath)) || "package.json";
      const declared = {
        ...(isPlainObject(pkg.dependencies) ? pkg.dependencies : {}),
        ...(isPlainObject(pkg.peerDependencies) ? pkg.peerDependencies : {}),
      };
      const pkgAnimFams = new Set();
      for (const [depName, fam] of ANIMATION_LIB_FAMILIES) {
        if (Object.prototype.hasOwnProperty.call(declared, depName)) {
          animationFamilies.add(fam);
          pkgAnimFams.add(fam);
          if (!animPkgFile) animPkgFile = pkgRel;
        }
      }
      if (pkgAnimFams.size >= 2) {
        const fams = [...pkgAnimFams].sort();
        reportedAnimFinding = true;
        findings.push({
          ruleId: "dsaf/duplicate-animation-lib",
          tier: "reflex",
          severity: "warning",
          file: pkgRel,
          line: 1,
          message: `Mode S package declares ${fams.length} competing animation libraries (${fams.join(", ")}); standardize on one motion runtime or CSS motion tokens.`,
        });
      }
      const pkgOptional = new Set();
      const meta = isPlainObject(pkg.peerDependenciesMeta) ? pkg.peerDependenciesMeta : {};
      for (const [peerName, info] of Object.entries(meta)) {
        if (info && info.optional === true) pkgOptional.add(peerName);
      }
      const pkgEntries = new Set();
      if (typeof pkg.main === "string" && pkg.main.trim()) pkgEntries.add(resolve(pkgDir, pkg.main.trim()));
      if (typeof pkg.module === "string" && pkg.module.trim()) pkgEntries.add(resolve(pkgDir, pkg.module.trim()));
      pkgScopes.push({ pkgDir, pkgRel, optionalPeers: pkgOptional, entryCandidates: pkgEntries });
    } catch {}
  }
  if (!reportedAnimFinding && animationFamilies.size >= 2) {
    const fams = [...animationFamilies].sort();
    findings.push({
      ruleId: "dsaf/duplicate-animation-lib",
      tier: "reflex",
      severity: "warning",
      file: existsSync(join(absRoot, "package.json")) ? "package.json" : animPkgFile || "package.json",
      line: 1,
      message: `Mode S repository declares ${fams.length} competing animation libraries (${fams.join(", ")}); standardize on one motion runtime or CSS motion tokens.`,
    });
  }
  pkgScopes.sort((a, b) => b.pkgDir.length - a.pkgDir.length);

  // 2. Barrel files ('use client' blanket directive + transitive optional-peer BFS graph)
  const sourceFiles = nonBuildFiles.filter((p) => /\.(?:[cm]?[jt]sx?)$/i.test(p) && !isTestOrVendorFile(exclusionClass, toPosix(relative(absRoot, p))));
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
    // Drop TS type-only imports/exports so `import type { X }`, `import { type X } from "optional-peer"`,
    // and `export { type X } from "optional-peer"` never trigger runtime leak warnings.
    const runtimeOnly = String(cleanCode || "")
      .replace(/^\s*import\s+type\b[^\n;]*;?/gm, " ")
      .replace(/^\s*export\s+type\b[^\n;]*;?/gm, " ")
      .replace(/\b(?:import|export)\s*\{([^}{]*)\}\s*from\s*["']([^"'\n]+)["']/g, (full, specsBody) => {
        const rem = specsBody
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s && !/^type\s+/.test(s));
        return rem.length === 0 ? " " : full;
      });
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
        while (p < runtimeOnly.length && /\s/.test(runtimeOnly[p])) p++;
        if (runtimeOnly.startsWith("as", p) && /\s/.test(runtimeOnly[p + 2] || "")) {
          p += 2;
          while (p < runtimeOnly.length && /\s/.test(runtimeOnly[p])) p++;
          while (p < runtimeOnly.length && /[A-Za-z0-9_$]/.test(runtimeOnly[p])) p++;
        }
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

    const trimmedStart = clean.trimStart();
    if (isIndex && /^(?:"use client"|'use client')\s*;?/.test(trimmedStart)) {
      const reExportCount = (clean.match(/\bexport\b(?:\s+\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\s+\{[^}{;]{1,4000}\})\s+from\s+["'][^"'\n]+["']/g) || []).length;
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

  const ownerScopeForFile = (fileAbs) =>
    pkgScopes.find((s) => s.pkgDir === absRoot || fileAbs === s.pkgDir || fileAbs.startsWith(s.pkgDir + sep)) || null;
  if (pkgScopes.some((s) => s.optionalPeers.size > 0)) {
    for (const [sf, info] of sourceContentMap.entries()) {
      const ownerScope = ownerScopeForFile(sf);
      if (!ownerScope || ownerScope.optionalPeers.size === 0) continue;
      const isCoreEntry = info.isIndex || ownerScope.entryCandidates.has(sf);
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
          for (const peer of ownerScope.optionalPeers) {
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
    ...(report.filesScanned?.vendoredCount > 0 ? [`- **Vendored files:** ${escMdProseInline(formatVendoredSummary(report.filesScanned).replace(/^Vendored: /, ""))}`] : []),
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

// The self-test suite lives in audit-adoption-selftest.mjs and is loaded only for --self-test, so normal adoption runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./audit-adoption-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("audit-adoption-selftest.mjs")) throw err;
    console.error("ERROR: dsaf adoption --self-test needs audit-adoption-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    ADOPTION_MODULE_URL: import.meta.url,
    ADOPTION_VERSION,
    auditModeSEngineeringDiscipline,
    collectWorkspaceFiles,
    extractStringLiteralsFromExpr,
    parseScriptImports,
    renderAdoptionMarkdown,
    rendersAsComponent,
    safeReadText,
    safeReal,
    scanAdoption,
    validateRegistryJson,
  });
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
        "gate-vendored": { type: "boolean", default: false },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }

  if (values.help) {
    console.log(cliUsage("Usage: node skill/scripts/audit-adoption.mjs <target> [--json] [--out <file>] [--scope <subpath>] [--config <file>] [--profile <p>] [--rule-set <ver>] [--max-file-size <bytes>] [--gate-vendored] [--self-test] [--help|-h]"));
    process.exit(0);
  }
  if (values["self-test"]) {
    // Asynchronous only because the suite file is imported on demand; main() stays synchronous (no top-level await).
    runSelfTest().then((code) => process.exit(code), (err) => process.nextTick(() => { throw err; }));
    return;
  }
  if (positionals.length === 0) {
    console.error("Error: <target> is required unless --self-test or --help is passed.");
    process.exit(2);
  }
  if (positionals.length > 1) {
    console.error(`Error: unexpected extra positional argument '${escCtl(positionals[1])}'. Pass a single <target>.`);
    process.exit(2);
  }

  const assertNotFlagValue = (val, flagName) => {
    const trimmed = String(val ?? "").trim();
    if (!trimmed || trimmed.startsWith("--") || trimmed === "-h") {
      console.error(`Error: invalid value '${escCtl(val)}' for ${escCtl(flagName)}.`);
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
    console.error(`Error: Target not found: ${escCtl(absTarget)}`);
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
    const realRootDir = (realpathSync.native || realpathSync)(rootDir);
    const cfgBaseDir = values.scope ? (realpathSync.native || realpathSync)(resolve(rootDir, values.scope)) : realRootDir;
    const cfg = loadEffectiveConfig(cfgBaseDir, {
      configPath: values.config !== undefined ? resolve(values.config) : null,
      fallbackDir: realRootDir,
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
    if (cfg?.locked?.includes("gateVendored") && values["gate-vendored"] && cfg.gateVendored !== true) {
      throw new Error(`--gate-vendored conflicts with "gateVendored": ${cfg.gateVendored ?? "unset"}, locked by ${cfg.path || "config"}`);
    }
    syncCustomRules(cfg);
    const waiverCustomRules = collectWaiverCustomRules([cfgBaseDir, realRootDir], cfg?.customRules);
    const waiverOpts = waiverCustomRules.length > 0 ? { customRules: waiverCustomRules } : {};
    const waivers = loadWaivers(cfgBaseDir, waiverOpts) || (cfgBaseDir !== realRootDir ? loadWaivers(realRootDir, waiverOpts) : null);
    const effProfile = values.profile || cfg?.profile || DEFAULT_GATE_PROFILE;
    const effRuleSet = values["rule-set"] !== undefined ? values["rule-set"] : cfg?.ruleSet;
    report = scanAdoption(positionals[0], {
      scope: values.scope,
      applyGatePolicy: true,
      config: cfg,
      waivers,
      profile: effProfile,
      ruleSet: effRuleSet,
      ...(values["gate-vendored"] ? { gateVendored: true } : {}),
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
