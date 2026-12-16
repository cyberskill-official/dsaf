#!/usr/bin/env node
/**
 * DSAF — Step 0 Read-Only Reconnaissance Scanner (zero external deps).
 * Scans a local repository or records a URL stub strictly read-only to classify
 * target topology (Mode S / C / P), Surface Mode (Persuade / Operate / Read /
 * Experience), tech stack, cloud-isolation risks (T2-Mock), and Step 0 defaults.
 */

import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { errorExitCode, assertWritableOutputFile, findGitRoot, isDirectCliEntry, scanStaticImportsLinear, stripCommentsPreservingLines, writeValidatedOutputFile } from "./ci-report.mjs";
import { compileLinearGlob, isDsafGeneratedFile } from "./config.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { decodeSourceBytes, deterministicNowIso } from "./lib/fs-safe.mjs";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "storybook-static",
  "_audit",
  "_vendor",
  "src-tauri",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".vercel",
  ".vercel-static",
  ".storybook-public",
  "coverage",
  "playwright-report",
  "test-results",
  "audit-output",
  "dsaf-audit-output",
  "draft",
  "__pycache__",
  ".venv",
]);

function safeReadText(filePath, maxBytes = 250_000) {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return decodeSourceBytes(readFileSync(filePath));
  } catch {
    return null;
  }
}

function safeReadJson(filePath) {
  const txt = safeReadText(filePath);
  if (!txt) return null;
  try {
    return JSON.parse(txt.replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

export function hasDesignTokenEvidence(raw) {
  if (!raw || typeof raw !== "string") return { dtcg: false, valid: false };
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return { dtcg: false, valid: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { dtcg: false, valid: false };
  if (
    (typeof parsed.short_name === "string" || typeof parsed.start_url === "string") &&
    (Array.isArray(parsed.icons) || typeof parsed.theme_color === "string" || typeof parsed.background_color === "string")
  ) {
    return { dtcg: false, valid: false };
  }
  const hasObjProps =
    Object.prototype.hasOwnProperty.call(parsed, "properties") &&
    parsed.properties &&
    typeof parsed.properties === "object" &&
    !Array.isArray(parsed.properties);
  const isJsonSchemaDoc =
    (typeof parsed.$schema === "string" && /json-schema\.org/i.test(parsed.$schema)) ||
    (hasObjProps &&
      (Object.prototype.hasOwnProperty.call(parsed, "$defs") ||
        Object.prototype.hasOwnProperty.call(parsed, "definitions") ||
        (Object.prototype.hasOwnProperty.call(parsed, "$schema") &&
          (parsed.type === "object" ||
            Array.isArray(parsed.required) ||
            Object.prototype.hasOwnProperty.call(parsed, "additionalProperties") ||
            Object.prototype.hasOwnProperty.call(parsed, "$id") ||
            Object.prototype.hasOwnProperty.call(parsed, "title")))));
  if (isJsonSchemaDoc) return { dtcg: false, valid: false };
  const isDtcgTree = (node, depth = 0, inheritedType = null) => {
    if (!node || typeof node !== "object" || Array.isArray(node) || depth > 20) return false;
    const curType = typeof node.$type === "string" && node.$type.trim() ? node.$type.trim() : inheritedType;
    if (Object.prototype.hasOwnProperty.call(node, "$value")) return true;
    if (typeof node.$extends === "string" && /^(?:\{[^{}]*[^\s{}][^{}]*\}|#\/\S.*)$/.test(node.$extends.trim())) return true;
    if (typeof node.$ref === "string" && node.$ref.trim().startsWith("#/") && curType) return true;
    const extObj = node.$extensions;
    if (extObj && typeof extObj === "object" && !Array.isArray(extObj)) {
      let modeMap = null;
      for (const mk of ["mode", "modes", "com.figma.mode", "com.figma.modes", "org.designtokens.mode"]) {
        const cand = extObj[mk];
        if (cand && typeof cand === "object" && !Array.isArray(cand)) {
          modeMap = cand;
          break;
        }
      }
      if (modeMap) {
        const modeKeys = Object.keys(modeMap);
        if (modeKeys.length > 0 && (Boolean(curType) || modeKeys.some((mk) => /^(?:light|dark|default|high-contrast)$/i.test(mk)))) {
          return true;
        }
      }
    }
    return Object.entries(node).some(
      ([k, v]) => (!k.startsWith("$") || k === "$root") && k !== "extensions" && v && typeof v === "object" && isDtcgTree(v, depth + 1, curType)
    );
  };
  if (isDtcgTree(parsed)) return { dtcg: true, valid: true };
  const NON_DESIGN_PARENT_RE =
    /(?:^|[_-])(?:session|auth|oauth|jwt|csrf|access|refresh|bearer|cookie|cache|ttl|expir(?:y|es|ation)|timeout|retr(?:y|ies)|backoff|delay|interval|limit|quota|port|host|rate[-_]?limit|pagination|cursor|token[-_]?config|api|secret|credential)(?:$|[_-])/i;
  const DOMAIN_KEY_RE =
    /(?:^|[_-])(?:colors?|palettes?|surface|background|foreground|brand|accent|spacing|space|font|fonts|typography|radius|radii|shadows?|elevation|borders?|primitives?|semantics?|breakpoints?|z[-_]?index|motion|duration|easing)(?:$|[_-])/i;
  const COLOR_VAL_RE =
    /^(?:#(?:[0-9a-f]{3,8})|(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb|color)\([^)]*\))$/i;
  const DIM_VAL_RE = /^-?\d+(?:\.\d+)?(?:px|rem|em|ms)$/i;
  const SHORT_DURATION_S_RE = /^0*(?:\d(?:\.\d+)?|10(?:\.0+)?)s$/i;
  const isDesignValStr = (rawV, allowDim = false) => {
    const tv = rawV.trim();
    return COLOR_VAL_RE.test(tv) || (allowDim && (DIM_VAL_RE.test(tv) || SHORT_DURATION_S_RE.test(tv)));
  };
  const STRICT_DESIGN_TYPE_RE =
    /^(?:color|dimension|spacing|sizing|border-?radius|border-?width|font-?family|font-?weight|font-?size|line-?height|letter-?spacing|cubic-?bezier|shadow|box-shadow|border|typography|transition|gradient)$/i;
  const GENERIC_TOKEN_TYPE_RE = /^(?:number|duration|opacity|other)$/i;
  const DOTTED_ALIAS_RE = /^\{[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+\}$/;
  const hasTopLevelGroup = (rootKey) => Object.prototype.hasOwnProperty.call(parsed, rootKey);
  let visits = 0;
  const walk = (node, inDomain) => {
    if (!node || typeof node !== "object" || visits > 1000) return false;
    visits++;
    if (Array.isArray(node)) return false;
    if (Object.prototype.hasOwnProperty.call(node, "value")) {
      const v = node.value;
      const tp = typeof node.type === "string" ? node.type.trim() : "";
      if (tp && STRICT_DESIGN_TYPE_RE.test(tp)) return true;
      if (tp && GENERIC_TOKEN_TYPE_RE.test(tp) && inDomain) return true;
      if (typeof v === "string") {
        const tv = v.trim();
        if (isDesignValStr(tv, inDomain)) return true;
        if (DOTTED_ALIAS_RE.test(tv)) {
          const firstSeg = tv.slice(1, tv.indexOf("."));
          if (inDomain || hasTopLevelGroup(firstSeg)) return true;
        }
      }
      if (typeof v === "number" && Number.isFinite(v) && inDomain) return true;
    }
    for (const [k, v] of Object.entries(node)) {
      const normKey = k.replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2").replace(/([a-z0-9])([A-Z])/g, "$1-$2");
      if (NON_DESIGN_PARENT_RE.test(normKey)) continue;
      const nextDomain = inDomain || DOMAIN_KEY_RE.test(normKey);
      if (nextDomain && typeof v === "string" && isDesignValStr(v, true)) return true;
      if (v && typeof v === "object" && walk(v, nextDomain)) return true;
    }
    return false;
  };
  return { dtcg: false, valid: walk(parsed, false) };
}

function relPreservingRealCase(rootReal, rootRealPref, real, ciFs, normCmp) {
  let out = relative(rootReal, real).replace(/\\/g, "/");
  if (ciFs && (out === ".." || out.startsWith("../") || isAbsolute(out))) {
    if (normCmp(real) === normCmp(rootReal)) return "";
    if (normCmp(real).startsWith(normCmp(rootRealPref))) {
      out = real.slice(rootRealPref.length).replace(/\\/g, "/");
    }
  }
  return out;
}

function isExcludedReconRelPath(relPosix, targetIsDir, { isSymlinkTarget = false } = {}) {
  if (!relPosix) return false;
  if (/(^|\/)(ios\/App\/App\/public|android\/app\/src\/main\/assets\/public)(\/|$)/i.test(relPosix)) return true;
  const segs = relPosix.split("/").filter(Boolean);
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (SKIP_DIRS.has(seg)) return true;
    const segIsDir = i < segs.length - 1 || targetIsDir;
    if (segIsDir && seg.startsWith(".") && seg !== ".storybook") {
      if (isSymlinkTarget && (seg === ".pnpm-store" || seg === ".pnpm")) continue;
      return true;
    }
  }
  return false;
}

function filterPrecollectedFiles(rootDir, precollectedFiles, maxFiles = 3500) {
  const files = [];
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  const safeReal = (p) => (realpathSync.native || realpathSync)(p);
  const normCmp = (p) => (ciFs ? p.toLowerCase() : p);
  let rootReal = resolve(rootDir);
  try {
    rootReal = safeReal(rootDir);
  } catch {}
  const isWithinRoot = (candReal) => {
    const r = relative(normCmp(rootReal), normCmp(candReal));
    return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
  };
  const visitedFiles = new Set();
  const symFiles = [];
  const dirSymCache = new Map();
  const dirRealCache = new Map();
  const cachedReal = (dirPath) => {
    const key = normCmp(dirPath);
    if (dirRealCache.has(key)) return dirRealCache.get(key);
    let resolvedReal = null;
    try {
      resolvedReal = safeReal(dirPath);
    } catch {
      resolvedReal = null;
    }
    dirRealCache.set(key, resolvedReal);
    return resolvedReal;
  };
  const rootDirAbs = resolve(rootDir);
  const rootDirPref = rootDirAbs.endsWith(sep) ? rootDirAbs : rootDirAbs + sep;
  const rootRealPref = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  const rootRealCmp = normCmp(rootReal);
  const isDirSym = (dirPath) => {
    const key = normCmp(dirPath);
    if (dirSymCache.has(key)) return dirSymCache.get(key);
    let sym = false;
    try {
      sym = lstatSync(dirPath).isSymbolicLink();
    } catch {
      sym = false;
    }
    dirSymCache.set(key, sym);
    return sym;
  };
  const hasSymAncestor = (relPosix) => {
    const segs = relPosix.split("/").filter(Boolean);
    let cur = rootDir;
    for (let i = 0; i < segs.length - 1; i++) {
      cur = join(cur, segs[i]);
      if (isDirSym(cur)) return true;
    }
    return false;
  };
  for (const entry of precollectedFiles) {
    if (files.length >= maxFiles) break;
    const rawPath = typeof entry === "string" ? entry : entry?.abs || entry?.full || entry?.rel || "";
    if (!rawPath) continue;
    let full = isAbsolute(rawPath) ? resolve(rawPath) : resolve(rootDir, rawPath);
    let rel = relative(rootDir, full).replace(/\\/g, "/");
    let real = typeof entry === "object" && entry && typeof entry.real === "string" ? entry.real : null;
    const ensureReal = () => {
      if (real) return real;
      try {
        real = safeReal(full);
      } catch {
        real = null;
      }
      return real;
    };
    if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
      if (!ensureReal() || !isWithinRoot(real)) continue;
      let fbRel = null;
      if (ciFs && normCmp(full).startsWith(normCmp(rootDirPref))) {
        fbRel = full.slice(rootDirPref.length).replace(/\\/g, "/");
      } else if (normCmp(full).startsWith(normCmp(rootRealPref))) {
        fbRel = full.slice(rootRealPref.length).replace(/\\/g, "/");
      } else {
        const parsedFull = parse(full);
        const segs = full.slice(parsedFull.root.length).split(sep).filter(Boolean);
        let cur = parsedFull.root;
        if (normCmp(cachedReal(cur) || "") === rootRealCmp) {
          fbRel = segs.join("/");
        } else {
          for (let i = 0; i < segs.length - 1; i++) {
            cur = join(cur, segs[i]);
            if (normCmp(cachedReal(cur) || "") === rootRealCmp) {
              fbRel = segs.slice(i + 1).join("/");
              break;
            }
          }
        }
      }
      if (!fbRel) {
        fbRel = relPreservingRealCase(rootReal, rootRealPref, real, ciFs, normCmp);
      }
      if (!fbRel || fbRel === ".." || fbRel.startsWith("../") || isAbsolute(fbRel)) continue;
      rel = fbRel;
      full = join(rootDir, rel);
    }
    if (isExcludedReconRelPath(rel, false)) continue;
    if (!ensureReal() || !isWithinRoot(real)) continue;
    let isFile = false;
    try {
      isFile = statSync(full).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) continue;
    if (isDsafGeneratedFile(full) || (real !== full && isDsafGeneratedFile(real))) continue;
    const realKey = normCmp(real);
    const explicitSym = typeof entry === "object" && entry && typeof entry.isSym === "boolean" ? entry.isSym : null;
    let isSym = explicitSym === true;
    if (!isSym) {
      if (hasSymAncestor(rel)) {
        isSym = true;
      } else if (explicitSym === null) {
        try {
          isSym = lstatSync(full).isSymbolicLink();
        } catch {
          isSym = false;
        }
      }
    }
    const realRel = relPreservingRealCase(rootReal, rootRealPref, real, ciFs, normCmp);
    if (isExcludedReconRelPath(realRel, false, { isSymlinkTarget: isSym || normCmp(rel) !== normCmp(realRel) })) {
      continue;
    }
    if (isSym) {
      symFiles.push({ full, realKey });
    } else if (!visitedFiles.has(realKey)) {
      visitedFiles.add(realKey);
      files.push(full);
    }
  }
  for (const sf of symFiles) {
    if (files.length >= maxFiles) break;
    if (visitedFiles.has(sf.realKey)) continue;
    visitedFiles.add(sf.realKey);
    files.push(sf.full);
  }
  return files;
}

/**
 * Breadth-first directory traversal prioritizing shallow config, token, package,
 * and source entrypoints before deep fixture/audit/cache trees hit maxFiles.
 */
function collectFiles(rootDir, maxFiles = 3500) {
  const files = [];
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  const safeReal = (p) => (realpathSync.native || realpathSync)(p);
  let rootReal = resolve(rootDir);
  try {
    rootReal = safeReal(rootDir);
  } catch {}
  const rootRealPref = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  const queue = [{ full: rootDir, real: rootReal }];
  const symQueue = [];
  const normCmp = (p) => (ciFs ? p.toLowerCase() : p);
  const isWithinRoot = (candReal) => {
    const r = relative(normCmp(rootReal), normCmp(candReal));
    return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
  };
  const isExcludedRelPath = isExcludedReconRelPath;
  const visitedDirs = new Set([normCmp(rootReal)]);
  const visitedFiles = new Set();
  const symFiles = [];
  while ((queue.length > 0 || symQueue.length > 0) && files.length < maxFiles) {
    let dir;
    let dirReal;
    if (queue.length > 0) {
      ({ full: dir, real: dirReal } = queue.shift());
    } else {
      const symItem = symQueue.shift();
      if (visitedDirs.has(symItem.realKey)) continue;
      visitedDirs.add(symItem.realKey);
      dir = symItem.full;
      dirReal = symItem.real;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
    } catch {
      continue;
    }
    const subDirs = [];
    const symSubDirs = [];
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const isSym = entry.isSymbolicLink();
      let isFile = entry.isFile();
      let isDir = entry.isDirectory();
      let symReal = null;
      if (isSym) {
        try {
          symReal = safeReal(full);
          if (!isWithinRoot(symReal)) continue;
          const st = statSync(full);
          isFile = st.isFile();
          isDir = st.isDirectory();
          const realRel = relPreservingRealCase(rootReal, rootRealPref, symReal, ciFs, normCmp);
          if (isExcludedRelPath(realRel, isDir, { isSymlinkTarget: true })) continue;
        } catch {
          continue;
        }
      }
      if (isDir && entry.name.startsWith(".") && entry.name !== ".storybook") continue;
      const rel = relative(rootDir, full).replace(/\\/g, "/");
      if (isExcludedRelPath(rel, isDir)) continue;
      if (isFile) {
        if (isDsafGeneratedFile(full) || (symReal && symReal !== full && isDsafGeneratedFile(symReal))) continue; // DSAF's own report or artifact is not project content
        if (isSym) {
          symFiles.push({ full, realKey: normCmp(symReal) });
        } else {
          visitedFiles.add(normCmp(join(dirReal, entry.name)));
          files.push(full);
        }
      } else if (isDir) {
        let real;
        let realKey;
        try {
          real = symReal || safeReal(full);
          if (!isWithinRoot(real)) continue;
          realKey = normCmp(real);
          if (visitedDirs.has(realKey)) continue;
        } catch {
          continue;
        }
        if (isSym) {
          symSubDirs.push({ full, real, realKey });
        } else {
          visitedDirs.add(realKey);
          subDirs.push({ full, real });
        }
      }
    }
    for (const sub of subDirs) queue.push(sub);
    for (const subSym of symSubDirs) symQueue.push(subSym);
  }
  for (const sf of symFiles) {
    if (files.length >= maxFiles) break;
    if (visitedFiles.has(sf.realKey)) continue;
    visitedFiles.add(sf.realKey);
    files.push(sf.full);
  }
  return files;
}

/**
 * Inspect .env* filenames read-only for key names ONLY (never expose secret values!).
 */
function inspectEnvKeysOnly(rootDir, relFiles, readTextFn = safeReadText) {
  const cloudKeyRe = /(SUPABASE|FIREBASE|AWS_|POSTGRES|DATABASE_URL|MONGO|DYNAMO|STRIPE|CLERK|AUTH0|APPWRITE|CONVEX)/i;
  const detectedKeys = new Set();
  const envFiles = [];
  for (const rel of relFiles) {
    const base = rel.split("/").pop() || "";
    if (!base.startsWith(".env")) continue;
    envFiles.push(rel);
    const txt = readTextFn(join(rootDir, rel), 64_000);
    if (!txt) continue;
    for (const line of txt.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      if (m && cloudKeyRe.test(m[1])) detectedKeys.add(m[1]);
    }
  }
  return { envFiles, cloudKeys: [...detectedKeys].sort() };
}

/**
 * Classify dominant Surface Mode:
 * - "read": docs, articles, changelogs, markdown-heavy knowledge bases
 * - "experience": 3D/canvas/gallery/portfolio showcases
 * - "operate": dashboards, tables, admins, editors, settings, workspaces
 * - "persuade": marketing, landing, pricing, product homepages
 */
// B7(d): the one criterion for "this repo is / consumes a design system", shared by `recon` and `adoption`.
// Package names that are a design system by naming convention (`@scope/ui`, `@scope/design-system`, ...) or by being a
// well-known component library. `audit-adoption.mjs` imports these instead of keeping its own copies.
export const SCOPED_DS_PACKAGE_RE =
  /^@[a-z0-9][a-z0-9._-]*\/(?:ui(?:[-/]|$)|design-system(?:[-/]|$)|ds(?:[-/]|$)|components(?:[-/]|$)|primitives(?:[-/]|$)|ui-kit(?:[-/]|$))/i;
export const WELL_KNOWN_DS_PACKAGE_RE =
  /^(?:@mui\/material|@chakra-ui\/react|@mantine\/core|antd|primereact|@fluentui\/react-components|@nextui-org\/react|@heroui\/react|@radix-ui\/themes)(?:\/|$)/i;
const DS_DEPENDENCY_RE =
  /(design-system|\/design$|radix|reka-ui|bits-ui|base-ui|headlessui|ark-ui|chakra|mantine|antd|@mui\/material|primereact|shoelace|ariakit|react-aria|tamagui|nativewind)/;

const DS_IMPORT_ALIAS_RE = /^(?:[@~#]|\$lib|src)\/components\/ui(?:\/|$)/;

/**
 * True when an import source names a design-system package. Declared dependencies are matched with DS_DEPENDENCY_RE
 * alone: the `@scope/ui` convention is also used by tooling (`@vitest/ui`), which is declared but never imported by UI code.
 */
export function isDesignSystemPackageName(name) {
  const n = String(name || "").trim().toLowerCase();
  return Boolean(n) && (DS_DEPENDENCY_RE.test(n) || SCOPED_DS_PACKAGE_RE.test(n) || WELL_KNOWN_DS_PACKAGE_RE.test(n));
}

/** True when a package's own name says it is a design-system library (`@acme/ui`, `acme-design-system`, `ui-kit`). */
export function isDesignSystemLibraryName(name) {
  const n = String(name || "").trim();
  return Boolean(n) && (SCOPED_DS_PACKAGE_RE.test(n) || /(?:^|[-_/])(?:design-system|ui-kit|components)(?:$|[-_/])/i.test(n));
}

/**
 * Mode S (is a design system) / C (product on a design system) / P (no formal design system) from repo signals.
 * Every signal is optional (missing = absent), so a caller with one file can still ask: `{ dsDepCount: 1 }` -> C.
 */
export function classifyDesignSystemMode(sig = {}) {
  const stories = Number(sig.storyCount) || 0;
  const components = Number(sig.componentCount) || 0;
  const hasTokens = Boolean(sig.hasTokens);
  const hasLibraryEntry = Boolean(sig.hasLibraryEntry);
  const isAppLike = Boolean(sig.isAppLike);
  const noStyledDsDep = !(Number(sig.nonHeadlessDsDepCount) > 0);
  const dsSignals =
    (stories >= 2 ? 2 : 0) +
    (hasTokens ? 2 : 0) +
    (hasLibraryEntry && components >= 3 ? 2 : hasLibraryEntry && components >= 1 ? 1 : 0) +
    (sig.hasDesignMd ? 1 : 0) +
    (sig.hasRegistryJson ? 1 : 0) +
    (Number(sig.governanceCount) >= 2 ? 1 : 0) +
    (sig.hasFigmaCodeConnect ? 1 : 0) +
    (sig.rootKeywordsDesignSystem ? 1 : 0);
  let mode = "P";
  if (
    (dsSignals >= 4 && hasLibraryEntry && (!isAppLike || (sig.hasWorkspacePackageEntry && stories >= 2)) && noStyledDsDep) ||
    (hasLibraryEntry &&
      hasTokens &&
      !isAppLike &&
      noStyledDsDep &&
      (sig.hasDesignMd || sig.hasRegistryJson || components >= 1 || sig.rootPackageNamedDs)) ||
    (dsSignals >= 4 && !isAppLike && noStyledDsDep) ||
    (dsSignals >= 4 && stories >= 3 && !(Number(sig.appRouteCount) > 0) && noStyledDsDep)
  ) {
    mode = "S";
  } else if (Number(sig.dsDepCount) > 0 || (isAppLike && (sig.consumptionSignals || dsSignals >= 3))) {
    mode = "C";
  }
  const label = {
    S: "Mode S — Design System Core",
    C: "Mode C — Product-on-DS Conformance & Drift",
    P: "Mode P — Product UX/UI (No Formal Design System)",
  }[mode];
  return { mode, label, dsSignals };
}

export function detectSurfaceMode(input) {
  const src = input && typeof input === "object" ? input : {};
  const relFiles = Array.isArray(src.relFiles) ? src.relFiles : [];
  const deps =
    src.deps != null && typeof src.deps !== "string" && typeof src.deps[Symbol.iterator] === "function"
      ? src.deps
      : [];
  const appRoutes = Array.isArray(src.appRoutes) ? src.appRoutes : [];
  const componentFiles = Array.isArray(src.componentFiles) ? src.componentFiles : [];
  const isDesignSystem = Boolean(src.isDesignSystem);
  const depSet = new Set([...deps].map((d) => String(d).toLowerCase()));
  const docsDeps = ["docusaurus", "@docusaurus/core", "vitepress", "nextra", "fumadocs-core", "mintlify", "@astrojs/starlight"];
  const docsHits = relFiles.filter((r) => /(^|\/)(docs?|guides?|blog|articles?|reference|changelog)\//i.test(r)).length;
  const routeText = appRoutes.join("\n");
  const allText = relFiles.join("\n");

  const expDeps = ["three", "@react-three/fiber", "pixi.js", "p5", "ogl"];
  if (expDeps.some((d) => depSet.has(d))) {
    return { surfaceMode: "experience", surfaceModeRationale: "Canvas/WebGL/3D rendering dependency detected." };
  }

  const operateDeps = [
    "@tanstack/react-table",
    "@tanstack/react-query",
    "zustand",
    "@reduxjs/toolkit",
    "redux",
    "ag-grid-community",
    "recharts",
    "@tauri-apps/api",
    "@tauri-apps/cli",
    "electron",
    "@capacitor/core",
  ];
  const normSeg = (s) =>
    String(s || "")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .toLowerCase();
  const interactiveComponentHits = componentFiles.filter((f) =>
    /(?:^|[/_.-])(modal|dialog|sidebar|drawer|panel|editor|table|ledger|settings|composer|workspace|picker|form|filter|toolbar)(?:$|[/_.-])/i.test(
      normSeg(f)
    )
  ).length;

  if (
    isDesignSystem ||
    docsDeps.some((d) => depSet.has(d)) ||
    (appRoutes.length >= 2 &&
      appRoutes.filter((r) => /(?:^|[/_.-])(docs?|guides?|blog|articles?|changelog)(?:$|[/_.-])/i.test(normSeg(r))).length / appRoutes.length >= 0.5)
  ) {
    return {
      surfaceMode: "read",
      surfaceModeRationale: isDesignSystem
        ? "Design system / component documentation surface detected."
        : "Documentation/reading framework or docs-heavy route structure detected.",
    };
  }

  if (
    operateDeps.some((d) => depSet.has(d)) ||
    appRoutes.some((r) =>
      /(?:^|[/_.-])(dashboard|admin|settings|workspace|console|editor|billing|account|analytics|inbox|tables?)(?:$|[/_.-])/i.test(
        normSeg(r)
      )
    ) ||
    interactiveComponentHits >= 3
  ) {
    return { surfaceMode: "operate", surfaceModeRationale: "Interactive workspace, desktop/mobile app shell, table, or multi-panel UI signals detected." };
  }

  if (docsHits >= 5 && componentFiles.length <= 2) {
    return {
      surfaceMode: "read",
      surfaceModeRationale: "Documentation/reading framework or docs-heavy route structure detected.",
    };
  }

  const nonAssetFiles = relFiles.filter((r) => !/(^|\/)(?:images?|img|assets?|media|icons?)\//i.test(r));
  const hasExperienceDir = nonAssetFiles.some((r) => /(^|\/)(?:portfolio|gallery|showcase|exhibition)\//i.test(r));
  const hasExperienceFile = nonAssetFiles.some(
    (r) =>
      /\.(?:tsx|jsx|ts|js|vue|svelte|astro|html|mdx?)$/i.test(r) &&
      /(^|\/)(?:portfolio|gallery|showcase|exhibition)\b/i.test(r)
  );
  if (!isDesignSystem && (hasExperienceDir || hasExperienceFile)) {
    return { surfaceMode: "experience", surfaceModeRationale: "Gallery/portfolio/showcase experience signals detected." };
  }

  return { surfaceMode: "persuade", surfaceModeRationale: "Defaulted to conversion/product presentation surface (landing/marketing/site)." };
}

export function parsePnpmWorkspaceGlobs(yamlText) {
  if (!yamlText || typeof yamlText !== "string") return [];
  const parseScalar = (rawVal) => {
    const t = String(rawVal || "").trim();
    if (!t) return "";
    if (t[0] === "'") {
      let val = "";
      for (let i = 1; i < t.length; i++) {
        if (t[i] === "'" && t[i + 1] === "'") {
          val += "'";
          i++;
          continue;
        }
        if (t[i] === "'") return val.trim();
        val += t[i];
      }
      return val.trim();
    }
    if (t[0] === '"') {
      let val = "";
      for (let i = 1; i < t.length; i++) {
        if (t[i] === "\\" && i + 1 < t.length) {
          val += t[i + 1];
          i++;
          continue;
        }
        if (t[i] === '"') return val.trim();
        val += t[i];
      }
      return val.trim();
    }
    if (t.startsWith("#")) return "";
    return t.replace(/\s+#.*$/, "").trim();
  };
  const extractFlowItems = (flowBody) => {
    const items = [];
    let q = null;
    let start = 0;
    let stop = false;
    for (let i = 0; i < flowBody.length; i++) {
      const ch = flowBody[i];
      if (q) {
        if (q === "'" && ch === "'" && flowBody[i + 1] === "'") {
          i++;
          continue;
        }
        if (q === '"' && ch === "\\" && i + 1 < flowBody.length) {
          i++;
          continue;
        }
        if (ch === q) q = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        q = ch;
        continue;
      }
      if (ch === "#" && (i === 0 || /\s/.test(flowBody[i - 1]))) {
        const piece = parseScalar(flowBody.slice(start, i));
        if (piece) items.push(piece);
        start = flowBody.length;
        break;
      }
      if (ch === ",") {
        const piece = parseScalar(flowBody.slice(start, i));
        if (piece) items.push(piece);
        start = i + 1;
        continue;
      }
      if (ch === "]") {
        const piece = parseScalar(flowBody.slice(start, i));
        if (piece) items.push(piece);
        stop = true;
        break;
      }
    }
    if (!stop && start < flowBody.length) {
      const piece = parseScalar(flowBody.slice(start));
      if (piece) items.push(piece);
    }
    return { items, closed: stop };
  };

  const lines = yamlText.replace(/^\uFEFF/, "").split(/\r?\n/);
  const globs = [];
  let inPackages = false;
  let packagesIndent = 0;
  let inFlowSeq = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---") continue;
    if (trimmed === "...") {
      if (inPackages) break;
      continue;
    }
    if (inFlowSeq) {
      const { items, closed } = extractFlowItems(trimmed);
      globs.push(...items);
      if (closed) {
        inFlowSeq = false;
        inPackages = false;
        break;
      }
      continue;
    }
    const indent = rawLine.length - rawLine.trimStart().length;
    if (!inPackages) {
      if (indent === 0) {
        const pkgM = /^(?:packages|"packages"|'packages')\s*:(.*)$/.exec(trimmed);
        if (pkgM) {
          inPackages = true;
          packagesIndent = 0;
          const after = pkgM[1].trim();
          if (after.startsWith("[")) {
            const { items, closed } = extractFlowItems(after.slice(1));
            globs.push(...items);
            if (closed) break;
            inFlowSeq = true;
          }
        }
      }
      continue;
    }
    if (indent <= packagesIndent && !trimmed.startsWith("-")) {
      break;
    }
    if (indent > packagesIndent && globs.length === 0 && trimmed.startsWith("[")) {
      const { items, closed } = extractFlowItems(trimmed.slice(1));
      globs.push(...items);
      if (closed) break;
      inFlowSeq = true;
      continue;
    }
    if (/^-(?:\s+|$)/.test(trimmed)) {
      const itemText = parseScalar(trimmed.slice(1));
      if (itemText) globs.push(itemText);
    } else if (indent > packagesIndent && /^[A-Za-z0-9_.-]+\s*:/.test(trimmed)) {
      break;
    }
  }
  return globs;
}

export function resolveWorkspacePackageRels(relFiles, wsGlobs = [], opts = {}) {
  const expandWorkspaceBraces = (pat, maxOut = 64) => {
    const s = String(pat || "");
    const step = (str) => {
      let i = 0;
      while (i < str.length) {
        if (str[i] === "\\" && i + 1 < str.length) {
          i += 2;
          continue;
        }
        if (str[i] === "{") {
          let depth = 1;
          let j = i + 1;
          const parts = [];
          let curStart = i + 1;
          let hasTopComma = false;
          while (j < str.length && depth > 0) {
            const c = str[j];
            if (c === "\\" && j + 1 < str.length) {
              j += 2;
              continue;
            }
            if (c === "{") depth++;
            else if (c === "}") {
              depth--;
              if (depth === 0) {
                parts.push(str.slice(curStart, j));
                break;
              }
            } else if (c === "," && depth === 1) {
              hasTopComma = true;
              parts.push(str.slice(curStart, j));
              curStart = j + 1;
            }
            j++;
          }
          if (depth > 0) break;
          if (depth === 0 && hasTopComma) {
            const prefix = str.slice(0, i);
            const suffix = str.slice(j + 1);
            const expanded = [];
            for (const p of parts) {
              const combined = `${prefix}${p}${suffix}`.replace(/\/{2,}/g, "/");
              for (const sub of step(combined)) {
                expanded.push(sub);
                if (expanded.length >= maxOut) return expanded;
              }
            }
            return expanded;
          }
        }
        i++;
      }
      return [str];
    };
    return step(s);
  };
  const globToPkgRe = (pat) => {
    const clean = String(pat || "")
      .replace(/^\.\//, "")
      .replace(/\/package\.json$/, "")
      .replace(/\/+$/, "");
    if (!clean) return null;
    if (clean === "**") return { test: (rel) => rel === "package.json" || rel.endsWith("/package.json") };
    const pred = compileLinearGlob(`${clean}/package.json`, { exact: true });
    return { test: (rel) => pred(rel) };
  };
  const positiveWs = wsGlobs.filter((g) => g && !String(g).trim().startsWith("!"));
  const negativeWs = wsGlobs.filter((g) => g && String(g).trim().startsWith("!"));
  const pkgPaths = new Set(
    positiveWs.length > 0
      ? relFiles.filter((r) => r === "package.json")
      : relFiles.filter(
          (r) => r === "package.json" || /^[^/]+\/package\.json$/.test(r) || /^(apps|packages|libs|modules|sites|web|workspaces)\/[^/]+\/package\.json$/.test(r)
        )
  );
  // PNPM evaluates workspace globs in declared order (allowing later re-inclusion); npm/yarn package.json workspaces apply negations last.
  const orderedGlobs = opts.ordered ? wsGlobs : [...positiveWs, ...negativeWs];
  for (const rawGlob of orderedGlobs) {
    const gStr = String(rawGlob || "").trim();
    if (!gStr) continue;
    const isNeg = gStr.startsWith("!");
    for (const expandedPat of expandWorkspaceBraces(isNeg ? gStr.slice(1) : gStr)) {
      const wsRe = globToPkgRe(expandedPat);
      if (!wsRe) continue;
      for (const r of relFiles) {
        if (!wsRe.test(r)) continue;
        if (isNeg) {
          if (r !== "package.json") pkgPaths.delete(r);
        } else {
          pkgPaths.add(r);
        }
      }
    }
  }
  return pkgPaths;
}

export function extractWorkspaceGlobsFromRoot(readFn) {
  const pkgRaw = typeof readFn === "function" ? readFn("package.json") : null;
  let rootPkg = null;
  if (pkgRaw) {
    try {
      rootPkg = JSON.parse(pkgRaw.replace(/^\uFEFF/, ""));
    } catch {}
  }
  const pkgWsGlobs = Array.isArray(rootPkg?.workspaces)
    ? rootPkg.workspaces
    : Array.isArray(rootPkg?.workspaces?.packages)
    ? rootPkg.workspaces.packages
    : [];
  const pnpmRaw = (typeof readFn === "function" ? readFn("pnpm-workspace.yaml") || readFn("pnpm-workspace.yml") : null) || "";
  const pnpmWsGlobs = pnpmRaw ? parsePnpmWorkspaceGlobs(pnpmRaw) : [];
  if (pnpmWsGlobs.length > 0) return { globs: pnpmWsGlobs, ordered: true };
  return { globs: pkgWsGlobs, ordered: false };
}

export function analyzeDirectory(inputDir, options = {}) {
  const root = resolve(inputDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`Target directory does not exist: ${root}`);
  }

  const readText = (filePath, maxBytes = 250_000) =>
    typeof options.readText === "function" ? options.readText(filePath, maxBytes) : safeReadText(filePath, maxBytes);
  const readJson = (filePath) => {
    const txt = readText(filePath, 250_000);
    if (!txt) return null;
    try {
      return JSON.parse(txt.replace(/^\uFEFF/, ""));
    } catch {
      return null;
    }
  };

  const allFiles = Array.isArray(options.precollectedFiles)
    ? filterPrecollectedFiles(root, options.precollectedFiles)
    : collectFiles(root);
  const relFiles = allFiles.map((f) => relative(root, f).replace(/\\/g, "/"));

  const rootPkg = relFiles.includes("package.json") ? readJson(join(root, "package.json")) : null;
  const { globs: wsGlobs, ordered: wsOrdered } = extractWorkspaceGlobsFromRoot((rf) =>
    relFiles.includes(rf) ? readText(join(root, rf), 250_000) : null
  );
  const pkgPaths = resolveWorkspacePackageRels(relFiles, wsGlobs, { ordered: wsOrdered });
  const pkgInfos = [...pkgPaths].sort().map((r) => ({ rel: r, data: readJson(join(root, r)) })).filter((p) => p.data);

  const deps = new Set();
  const runtimeDeps = new Set();
  const workspacePackageNames = new Set();
  const workspacePkgMeta = new Map();
  const internalWorkspaceDsDeps = new Set();
  let hasExportsOrMain = false;
  let hasPackageExports = false;
  let hasWorkspacePackageEntry = false;
  let hasDevAppScripts = false;
  let rootKeywordsDesignSystem = false;
  let rootPackageNamedDs = false;
  for (const { rel, data } of pkgInfos) {
    if (rel === "package.json" && isDesignSystemLibraryName(data.name)) rootPackageNamedDs = true;
    if (typeof data.name === "string" && data.name.trim()) {
      const wsName = data.name.trim().toLowerCase();
      const hasDsKeywords =
        Array.isArray(data.keywords) && data.keywords.some((kw) => /design[-_\s]?system|design[-_\s]?tokens/i.test(String(kw)));
      workspacePackageNames.add(wsName);
      workspacePkgMeta.set(wsName, {
        rel,
        hasExportsOrMain: Boolean(data.exports || data.main || data.module),
        hasDsKeywords,
      });
    }
  }
  const pkgScriptsList = [];
  for (const { rel, data } of pkgInfos) {
    const ownName = typeof data.name === "string" && data.name.trim() ? data.name.trim().toLowerCase() : "";
    const maybeTrackInternalDsDep = (lk) => {
      if (!workspacePackageNames.has(lk) || lk === ownName) return false;
      const wsMeta = workspacePkgMeta.get(lk);
      if (
        /(design-system|\/design$|\/design-tokens$)/i.test(lk) ||
        Boolean(wsMeta && (wsMeta.hasDsKeywords || (/(?:^|\/)(?:ui|ui-kit|components)$/i.test(lk) && wsMeta.hasExportsOrMain)))
      ) {
        internalWorkspaceDsDeps.add(lk);
      }
      return true;
    };
    for (const k of Object.keys(data.dependencies || {})) {
      const lk = k.toLowerCase();
      if (!maybeTrackInternalDsDep(lk)) runtimeDeps.add(lk);
    }
    for (const bucket of [data.dependencies, data.devDependencies, data.peerDependencies]) {
      if (bucket && typeof bucket === "object") {
        for (const k of Object.keys(bucket)) {
          const lk = k.toLowerCase();
          if (!maybeTrackInternalDsDep(lk)) deps.add(lk);
        }
      }
    }
    if (rel === "package.json" || !/^(?:apps|sites|web|docs|examples?|demos?)\//i.test(rel)) {
      const hasPkgDsKeywords =
        Array.isArray(data.keywords) && data.keywords.some((kw) => /design[-_\s]?system|design[-_\s]?tokens/i.test(String(kw)));
      if (hasPkgDsKeywords) {
        rootKeywordsDesignSystem = true;
      }
      const hasPkgExports = Boolean(data.exports || data.module || hasPkgDsKeywords);
      const hasPkgMain = Boolean(data.main);
      if (hasPkgExports) hasPackageExports = true;
      if (hasPkgExports || hasPkgMain) hasExportsOrMain = true;
      if (rel !== "package.json" && (hasPkgExports || hasPkgMain)) hasWorkspacePackageEntry = true;
    }
    if (data.scripts && typeof data.scripts === "object") {
      pkgScriptsList.push(Object.keys(data.scripts).join(" "));
    }
  }
  const hasAppRunnerDep =
    deps.has("vite") ||
    deps.has("astro") ||
    deps.has("@sveltejs/kit") ||
    runtimeDeps.has("next") ||
    deps.has("nuxt") ||
    runtimeDeps.has("react-router");
  if (hasAppRunnerDep && pkgScriptsList.some((sc) => /\b(dev|start|preview|serve)\b/i.test(sc))) {
    hasDevAppScripts = true;
  }

  const AUTH_OR_TEST_TOKEN_RE = /(\.test\.|\.spec\.|__tests__\/|(^|\/)(?:tests?|fixtures|__fixtures__)\/|\[[^\]]+\]|(^|\/)route\.(ts|js|tsx|jsx)$|(?:^|[/_.-])(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer|snooze|reset|verify|invite)[/_.-]?token|(?:^|\/)(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer)\/.+\.json$)/i;
  const TEST_OR_AUTH_UI_RE = /(\.test\.|\.spec\.|__tests__\/|(^|\/)(?:tests?|fixtures|__fixtures__)\/|(?:^|[/_.-])(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer|snooze|reset|verify|invite)[/_.-]?token)/i;
  const stories = relFiles.filter(
    (r) => !TEST_OR_AUTH_UI_RE.test(r) && (/\.stories\.(tsx|jsx|ts|js|mdx)$/.test(r) || /(^|\/)\.storybook\//.test(r))
  );
  const rootBaseName = basename(resolve(root));
  const isTokenRootDir = /^(?:tokens|design-tokens)$/i.test(rootBaseName);
  const isThemeOrTokenRootDir = /^(?:theme|themes|tokens|design-tokens)$/i.test(rootBaseName);
  const candidateTokenJsonFiles = relFiles.filter(
    (r) =>
      !AUTH_OR_TEST_TOKEN_RE.test(r) &&
      !/(^|\/)(?:tests?|fixtures|__fixtures__)\//i.test(r) &&
      (/\.tokens\.json$/i.test(r) ||
        /(?:^|[/_.-])tokens?(?:[._-][^/]*)?\.json$/i.test(r) ||
        (isTokenRootDir && /\.json$/i.test(r)) ||
        /(^|\/)(?:tokens|design-tokens)\/(?:.+\/)?[^/]+\.json$/i.test(r)) &&
      !/(?:^|\/)(?:package|tsconfig[^/]*|.*schema.*|meta)\.json$/i.test(r)
  );
  const tokenJsonPriority = (r) => {
    if (/\.tokens\.json$/i.test(r)) return 0;
    if (isTokenRootDir || /(^|\/)(?:tokens|design-tokens)\//i.test(r)) return 1;
    return 2;
  };
  const prioritizedTokenJsonFiles = [...candidateTokenJsonFiles].sort(
    (a, b) => tokenJsonPriority(a) - tokenJsonPriority(b) || a.localeCompare(b, "en")
  );
  const tokenJsonFiles = [];
  let hasDtcgTokens = false;
  let checkedTokenCandidates = 0;
  for (const tf of prioritizedTokenJsonFiles) {
    if (checkedTokenCandidates >= 200) break;
    checkedTokenCandidates++;
    const raw = readText(join(root, tf), 250_000);
    const ev = hasDesignTokenEvidence(raw);
    if (ev.dtcg) {
      hasDtcgTokens = true;
      tokenJsonFiles.push(tf);
    } else if (ev.valid) {
      tokenJsonFiles.push(tf);
    }
  }

  const cssTokenFiles = relFiles.filter((r) => {
    if (AUTH_OR_TEST_TOKEN_RE.test(r)) return false;
    return (
      /(^|\/)(?:design[-_]?)?(?:tokens?|themes?|variables|palette)[^/]*\.(css|scss)$/i.test(r) ||
      (isThemeOrTokenRootDir &&
        (/^[^/]+\.(css|scss)$/i.test(r) || /^(?:index|tokens?|colors?|theme)\.(ts|js)$/i.test(r))) ||
      /(^|\/)(?:theme|themes|tokens|design-tokens)\/[^/]+\.(css|scss)$/i.test(r) ||
      /(^|\/)(?:theme|themes|tokens|design-tokens)\/(?:index|tokens?|colors?|theme)\.(ts|js)$/i.test(r)
    );
  });
  const figmaCodeConnect = relFiles.filter((r) => /\.figma(?:\.batch)?\.(ts|tsx|js|jsx)$/i.test(r) || r.endsWith("figma.config.json"));
  const componentFiles = relFiles.filter(
    (r) => !TEST_OR_AUTH_UI_RE.test(r) && !/\.stories\.(tsx|jsx|ts|js|mdx)$/i.test(r) && /(^|\/)(components?|primitives?|ui)\/.+\.(tsx|jsx|vue|svelte|astro)$/.test(r)
  );
  const appRoutes = relFiles.filter(
    (r) => !TEST_OR_AUTH_UI_RE.test(r) && !/\.stories\.(tsx|jsx|ts|js|mdx)$/i.test(r) && /(^|\/)(app|pages|routes|views|screens)\/.+\.(tsx|jsx|vue|svelte|astro|html)$/.test(r)
  );
  const rootHtml = relFiles.filter((r) => r === "index.html" || /^[^/]+\/index\.html$/.test(r));
  const styleFiles = relFiles.filter((r) => !TEST_OR_AUTH_UI_RE.test(r) && /\.(css|scss)$/i.test(r));
  const aiRuleFiles = relFiles.filter((r) => /(^|\/)(AGENTS\.md|CLAUDE\.md|DESIGN\.md|llms\.txt|\.cursorrules)$/i.test(r));
  const governanceFiles = relFiles.filter((r) => /(^|\/)(CHANGELOG\.md|RELEASE_NOTES\.md|CONTRIBUTING\.md|CODEOWNERS|rfcs?\/)/i.test(r));
  const testFiles = relFiles.filter((r) => /(\.test\.|\.spec\.|(^|\/)tests?\/|playwright)/i.test(r));

  let hasTailwindTheme = false;
  let cssCustomPropCount = 0;
  const prioritizedStyles = [
    ...cssTokenFiles.filter((r) => /\.(css|scss)$/i.test(r)),
    ...styleFiles.filter((r) => /(^|\/)(?:index|globals|app|main|styles|tokens?)\.(css|scss)$/i.test(r)),
    ...styleFiles,
  ];
  const seenStyles = new Set();
  for (const sf of prioritizedStyles) {
    if (seenStyles.has(sf)) continue;
    seenStyles.add(sf);
    if (seenStyles.size > 25) break;
    const txt = readText(join(root, sf), 180_000);
    if (!txt) continue;
    const cleanTxt = stripCommentsPreservingLines(txt, { filePath: sf, allowJsx: false });
    const strippedTxt = cleanTxt.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""');
    if (/(?:^|[;}\s])@theme(?:\s+(?:inline|static|reference|default))*\s*\{/i.test(strippedTxt)) hasTailwindTheme = true;
    const varDefs = strippedTxt.match(/(?<![a-zA-Z0-9_.&-])--[a-zA-Z0-9_-]+\s*:(?!:)/g);
    if (varDefs) cssCustomPropCount += varDefs.length;
  }

  const externalDsDeps = [...deps].filter((d) => DS_DEPENDENCY_RE.test(d) || WELL_KNOWN_DS_PACKAGE_RE.test(d));
  const nonHeadlessDsDeps = externalDsDeps.filter(
    (d) =>
      !/^(?:radix-ui|radix-vue|reka-ui|bits-ui|react-aria-components|react-aria|ariakit|@(?:ariakit|base-ui(?:-components)?|radix-ui(?!\/themes(?:\/|$))|headlessui|react-aria|ark-ui|floating-ui)\/)/i.test(
        d
      )
  );
  const dsDeps = [...new Set([...externalDsDeps, ...internalWorkspaceDsDeps])];
  // B7(d): a component file that renders something imported from a design-system package is consumption evidence
  // even when package.json does not declare the package under a name DS_DEPENDENCY_RE knows (`@acme/ui`, a hoisted
  // workspace dependency). Looked for only when no dependency settled it; an import that is never rendered does not count.
  let importsDsPackage = false;
  if (dsDeps.length === 0) {
    for (const r of relFiles) {
      if (!/\.(?:tsx|jsx|vue|svelte|astro)$/i.test(r) || TEST_OR_AUTH_UI_RE.test(r) || /\.stories\.[a-z]+$/i.test(r)) continue;
      const txt = readText(join(root, r), 180_000);
      if (!txt || !txt.includes("from")) continue;
      const isDsSpec = (spec) => DS_IMPORT_ALIAS_RE.test(spec) || (!/^[./]/.test(spec) && isDesignSystemPackageName(spec));
      if (!scanStaticImportsLinear(txt, { allowSideEffect: false }).some((hit) => isDsSpec(hit.source))) continue;
      const clean = stripCommentsPreservingLines(txt, { filePath: r });
      for (const hit of scanStaticImportsLinear(clean, { allowSideEffect: false })) {
        if (!isDsSpec(hit.source)) continue;
        // local names of the clause: `Default`, `{ A, B as C }`, `* as NS`; rendered as <Name>, <NS.Part> or <kebab-name>
        const names = hit.clause
          .replace(/[{}*]/g, " ")
          .split(",")
          .map((part) => part.trim())
          .filter((part) => part && !/^type\s+/i.test(part))
          .map((part) => part.split(/\s+as\s+/).pop().trim())
          .filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
        const tags = names.flatMap((n) => [n, n.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase()]).filter((t) => /[A-Z-]/.test(t)); // not a native tag
        if (tags.length > 0) {
          const tagRe = new RegExp(`<(?:${tags.map((t) => t.replace(/\$/g, "\\$")).join("|")})[\\s/>.]`, "g");
          let tm;
          while ((tm = tagRe.exec(clean)) !== null) {
            const idx = tm.index;
            const prev = idx > 0 ? clean[idx - 1] : "";
            if (/[\w$)\]]/.test(prev)) {
              const before = clean.slice(Math.max(0, idx - 32), idx);
              if (!/(?:^|[^\w$])(?:return|yield|await|else|case|default|throw)$/.test(before)) {
                continue;
              }
            }
            importsDsPackage = true;
            break;
          }
          if (importsDsPackage) break;
        }
      }
      if (importsDsPackage) break;
    }
  }
  const hasShadcnMarkers =
    relFiles.some((r) => !TEST_OR_AUTH_UI_RE.test(r) && /(^|\/)components\.json$/i.test(r)) ||
    relFiles.some((r) => !TEST_OR_AUTH_UI_RE.test(r) && /(^|\/)components\/ui\/.+\.(tsx|jsx)$/.test(r));

  const envCheck = inspectEnvKeysOnly(root, relFiles, readText);
  const cloudSdkDeps = [...runtimeDeps]
    .filter((d) =>
      /^(?:@supabase\/supabase-js|firebase|firebase-admin|@firebase\/firestore|convex|appwrite|mongodb|pg|prisma|@prisma\/client|@aws-sdk\/client-dynamodb)$/i.test(d)
    )
    .sort();
  const t2MockRequired = envCheck.cloudKeys.length > 0 || cloudSdkDeps.length > 0;

  // Determine Topology: Mode S vs Mode C vs Mode P
  let isAppLike = appRoutes.length > 0 || hasDevAppScripts || rootHtml.length > 0;
  if (runtimeDeps.has("next") || deps.has("astro") || deps.has("@sveltejs/kit") || deps.has("nuxt") || runtimeDeps.has("@capacitor/core")) {
    isAppLike = true;
  }

  const hasDesignMd = relFiles.some((r) => !TEST_OR_AUTH_UI_RE.test(r) && /(?:^|\/)DESIGN\.md$/i.test(r));
  const hasRegistryJson = relFiles.some((r) => !TEST_OR_AUTH_UI_RE.test(r) && /(?:^|\/)registry\.json$/i.test(r));
  const hasLibraryEntry = hasPackageExports || (!isAppLike && hasExportsOrMain);

  const consumptionSignals =
    dsDeps.length > 0 ||
    hasShadcnMarkers ||
    hasDtcgTokens ||
    tokenJsonFiles.length > 0 ||
    hasTailwindTheme ||
    (cssTokenFiles.length > 0 && cssCustomPropCount >= 12);

  const { mode: recommendedMode, label: topologyLabel } = classifyDesignSystemMode({
    storyCount: stories.length,
    componentCount: componentFiles.length,
    hasTokens: hasDtcgTokens || tokenJsonFiles.length > 0,
    hasLibraryEntry,
    isAppLike,
    hasWorkspacePackageEntry,
    appRouteCount: appRoutes.length,
    hasDesignMd,
    hasRegistryJson,
    governanceCount: governanceFiles.length,
    hasFigmaCodeConnect: figmaCodeConnect.length > 0,
    rootKeywordsDesignSystem,
    rootPackageNamedDs,
    dsDepCount: dsDeps.length + (importsDsPackage ? 1 : 0),
    nonHeadlessDsDepCount: nonHeadlessDsDeps.length,
    consumptionSignals,
  });

  // Maturity heuristic (Step 0 hint, verified further in runtime)
  let maturity = "tier_2_baseline";
  if (recommendedMode === "S") {
    maturity = hasDtcgTokens && stories.length > 0 && governanceFiles.length > 0 && testFiles.length > 0 ? "tier_3_mature" : "tier_2_baseline";
  } else if (!consumptionSignals && styleFiles.length <= 2 && componentFiles.length <= 2) {
    maturity = "tier_1_crude";
  } else if (consumptionSignals && testFiles.length > 0 && aiRuleFiles.length > 0) {
    maturity = "tier_3_mature";
  }

  const stack = {
    frameworks: [...deps].filter((d) =>
      ["react", "react-dom", "next", "vue", "nuxt", "svelte", "@sveltejs/kit", "astro", "tailwindcss", "@tailwindcss/vite", "@tailwindcss/postcss", "@tailwindcss/cli", "@capacitor/core", "vite", "tauri", "@tauri-apps/api", "@tauri-apps/cli", "electron", "expo", "react-native"].includes(d)
    ),
    designSystemPackages: dsDeps,
    hasShadcnMarkers,
    hasTailwindTheme,
    hasDtcgTokens,
  };
  const { surfaceMode, surfaceModeRationale } = detectSurfaceMode({
    relFiles,
    deps,
    appRoutes,
    componentFiles,
    isDesignSystem: recommendedMode === "S",
  });

  return {
    schema: "dsaf-recon/1",
    generated: deterministicNowIso(),
    target: root,
    kind: "directory",
    filesScanned: allFiles.length,
    recommendedMode,
    topologyLabel,
    surfaceMode,
    surfaceModeRationale,
    estimatedMaturity: maturity,
    recommendedDataTier: t2MockRequired ? "T2 + T2-Mock" : "T2",
    t2MockRequired,
    cloudEnvKeysDetected: envCheck.cloudKeys,
    cloudSdkDeps,
    stack,
    counts: {
      packages: pkgInfos.length,
      components: componentFiles.length,
      appRoutes: appRoutes.length,
      stories: stories.length,
      tokenJsonFiles: tokenJsonFiles.length,
      cssTokenFiles: cssTokenFiles.length,
      cssCustomPropDefsSampled: cssCustomPropCount,
      figmaCodeConnect: figmaCodeConnect.length,
      styleFiles: styleFiles.length,
      testFiles: testFiles.length,
      aiRuleFiles: aiRuleFiles.length,
      governanceFiles: governanceFiles.length,
    },
    samples: {
      appRoutes: appRoutes.slice(0, 20),
      stories: stories.slice(0, 5),
      tokenFiles: [...tokenJsonFiles, ...cssTokenFiles].slice(0, 8),
      figmaCodeConnect: figmaCodeConnect.slice(0, 5),
      aiRuleFiles: aiRuleFiles.slice(0, 5),
      envFiles: envCheck.envFiles,
    },
  };
}

export function analyzeUrlTarget(targetUrl) {
  let hostname = "";
  let pathname = "/";
  let safeTarget = "";
  try {
    const parsedUrl = new URL(targetUrl);
    if ((parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") || !parsedUrl.hostname) {
      throw new Error("Unsupported protocol");
    }
    hostname = parsedUrl.hostname.toLowerCase();
    pathname = parsedUrl.pathname || "/";
    const safeUrl = new URL(parsedUrl.href);
    safeUrl.username = "";
    safeUrl.password = "";
    safeUrl.search = "";
    safeUrl.hash = "";
    safeTarget = safeUrl.href;
  } catch {
    throw new Error(`Invalid URL: ${sanitizeUrlForError(targetUrl)}`);
  }
  const cleanHost = hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const hostLabels = cleanHost.split(".");
  const nonTldLabels = hostLabels.length > 1 ? hostLabels.slice(0, -1) : hostLabels;
  const hostLabelSet = new Set(nonTldLabels);
  const urlPathSignal = `${cleanHost}${pathname}`;
  const isLocal =
    cleanHost === "localhost" ||
    cleanHost === "::1" ||
    cleanHost === "::" ||
    cleanHost === "::ffff:0:0" ||
    /^::ffff:0\.0\.0\.0$/i.test(cleanHost) ||
    /^127\./.test(cleanHost) ||
    /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/i.test(cleanHost) ||
    /^::ffff:127\./i.test(cleanHost) ||
    cleanHost === "0.0.0.0" ||
    cleanHost.endsWith(".localhost") ||
    cleanHost.endsWith(".local");
  const isStaging = /(^|\.)(staging|dev|preview|qa|sandbox)\./.test(hostname);
  const isReadUrl =
    hostLabelSet.has("docs") ||
    /(?:^|[.-])storybook(?:$|[.-])/.test(cleanHost) ||
    /(?:^|\/)(?:docs|storybook)(?:$|\/)/i.test(pathname);
  const isOperateUrl =
    ["dashboard", "app", "console", "admin"].some((lbl) => hostLabelSet.has(lbl)) ||
    /(?:^|\/)(?:dashboard|app|console|admin)(?:$|\/)/i.test(pathname);
  return {
    schema: "dsaf-recon/1",
    generated: deterministicNowIso(),
    target: safeTarget,
    kind: "url",
    hostname,
    recommendedMode: /storybook/i.test(urlPathSignal) ? "S" : "P",
    topologyLabel: /storybook/i.test(urlPathSignal)
      ? "Mode S — Design System Storybook URL (inspect DOM to confirm)"
      : "Live URL (inspect rendered DOM/styles to distinguish Mode C vs Mode P)",
    surfaceMode: isReadUrl ? "read" : isOperateUrl ? "operate" : "persuade",
    surfaceModeRationale: "Preliminary hint from URL path; confirm from rendered UI.",
    recommendedDataTier: isLocal ? "T2 (confirm T2-Mock if remote cloud calls detected)" : isStaging ? "T1" : "T0",
    t2MockRequired: isLocal,
    note: "Pair URL recon with live Tier 0 Playwright/browser DOM inspection to verify themes, 375px clipping, and DS classes.",
  };
}

// The self-test suite lives in recon-selftest.mjs and is loaded only for --self-test, so normal recon runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./recon-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("recon-selftest.mjs")) throw err;
    console.error("ERROR: dsaf recon --self-test needs recon-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    RECON_MODULE_URL: import.meta.url,
    analyzeDirectory,
    analyzeUrlTarget,
    classifyDesignSystemMode,
    detectSurfaceMode,
    hasDesignTokenEvidence,
    isDesignSystemPackageName,
    parsePnpmWorkspaceGlobs,
    safeReadText,
  });
}

function sanitizeUrlForError(rawUrl) {
  const s = String(rawUrl ?? "").trim();
  try {
    const p = new URL(s);
    p.username = "";
    p.password = "";
    p.search = "";
    p.hash = "";
    return p.href;
  } catch {
    const noQueryHash = s.split(/[?#]/)[0];
    return noQueryHash.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/]*@/, "$1");
  }
}

function main() {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        out: { type: "string" },
        // The result is always JSON (dsaf-recon/1); --json is accepted so every command takes it and failures get the dsaf-error/1 envelope.
        json: { type: "boolean", default: false },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }

  if (values.help) {
    console.log(cliUsage("Usage: node skill/scripts/recon.mjs <repo-dir-or-url> [--out <recon.json>] [--json] [--self-test] [--help]"));
    process.exit(0);
  }
  if (values["self-test"]) {
    // Asynchronous only because the suite file is imported on demand; main() stays synchronous (no top-level await).
    runSelfTest().then((code) => process.exit(code), (err) => process.nextTick(() => { throw err; }));
    return;
  }
  if (positionals.length > 1) {
    console.error(`Error: unexpected extra positional argument '${escCtl(positionals[1])}'. Pass a single <repo-dir-or-url>.`);
    process.exit(2);
  }
  const rawTarget = positionals[0];
  if (!rawTarget || !rawTarget.trim()) {
    console.error("Error: non-empty <repo-dir-or-url> is required unless --self-test is passed.");
    process.exit(2);
  }
  const trimmedTarget = rawTarget.trim();
  const isUrlTarget = /^https?:\/\//i.test(trimmedTarget);
  const target = isUrlTarget ? trimmedTarget : rawTarget;
  if (isUrlTarget) {
    let parsedUrl;
    try {
      parsedUrl = new URL(target);
    } catch {
      console.error(`Error: Invalid URL target: ${escCtl(sanitizeUrlForError(target))}`);
      process.exit(2);
    }
    if (!parsedUrl.hostname) {
      console.error(`Error: URL target must include a hostname: ${escCtl(sanitizeUrlForError(target))}`);
      process.exit(2);
    }
  } else {
    const absTarget = resolve(target);
    if (!existsSync(absTarget)) {
      console.error(`Error: Target directory not found: ${escCtl(absTarget)}`);
      process.exit(2);
    }
    if (!statSync(absTarget).isDirectory()) {
      console.error(`Error: Target path must be a directory or http(s) URL (got non-directory): ${escCtl(absTarget)}`);
      process.exit(2);
    }
  }
  let outOpts = {};
  if (values.out !== undefined) {
    try {
      const cwdRoot = process.cwd();
      const rootDirs = isUrlTarget
        ? [cwdRoot, findGitRoot(cwdRoot)].filter(Boolean)
        : [resolve(target), cwdRoot, findGitRoot(resolve(target)), findGitRoot(cwdRoot)].filter(Boolean);
      outOpts = { rootDirs: [...new Set(rootDirs)] };
      assertWritableOutputFile(values.out, "--out", outOpts);
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(2);
    }
  }

  try {
    const result = isUrlTarget ? analyzeUrlTarget(target) : analyzeDirectory(target);
    const json = JSON.stringify(result, null, 2) + "\n";
    if (values.out) {
      writeValidatedOutputFile(values.out, json, { label: "--out", ...outOpts });
    }
    process.stdout.write(json);
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(errorExitCode(err));
  }
}

if (isDirectCliEntry(import.meta.url)) main();
