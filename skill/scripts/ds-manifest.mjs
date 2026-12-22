#!/usr/bin/env node
/**
 * DSAF — Design System Machine Manifest (`ds-manifest`) & Concern-Routed Rules (`rules --for`).
 * Tier 0 strictly Read-Only, non-scoring machine contract summarizing topology, tokens,
 * DESIGN.md, components, guardrails, and file-domain + repo-context filtered RULE_CATALOG guidance.
 * Zero external runtime dependencies.
 */

import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { parseDesignMd } from "./audit-design-md.mjs";
import * as ciReport from "./ci-report.mjs";
import { extractChangedFiles } from "./classify-visual-diff.mjs";
import { decodeSourceBytes, discoverRepoHookContext } from "./dsaf-hook.mjs";
import { analyzeDirectory, hasDesignTokenEvidence } from "./recon.mjs";
import { MODULE_RULES, activeCustomCatalogRules, attachCustomCatalog, catalogEntryOf, domainEntryOf, mergeModuleEntries } from "./rule-registry.mjs";
import { loadConfig } from "./config.mjs";
import { compileCustomRule, validateCustomRules } from "./custom-rules.mjs";
import { safeErr } from "./term-safe.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";
import { deterministicNowIso } from "./lib/fs-safe.mjs";

const {
  RULE_CATALOG,
  assertPathWithinRoot,
  assertWritableOutputFile,
  errorExitCode,
  isDirectCliEntry,
  runSafeGit,
  stripCommentsPreservingLines,
  writeValidatedOutputFile,
} = ciReport;

export const DS_MANIFEST_VERSION = DSAF_VERSION;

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

const FILE_RTL_SIGNAL_RE =
  /(?:dir\s*=\s*(?:["']rtl["']|\{\s*["']rtl["']\s*\})|:dir\(\s*rtl\s*\)|\[\s*dir\s*=\s*["']?rtl["']?\s*\]|(?<![a-zA-Z0-9_-])rtl:|(?:^|[^a-zA-Z0-9_$])i18n(?:[A-Z0-9_]|[^a-zA-Z0-9_$])|\b(?:useTranslation|react-i18next|next-intl|react-intl|vue-i18n|@lingui)\b)/;

const TEST_OR_FIXTURE_RE =
  /(\.test\.|\.spec\.|__tests__\/|(^|\/)(?:tests?|fixtures|__fixtures__)\/)/i;

const AUTH_OR_NON_DESIGN_TOKEN_RE =
  /(?:^|[/_.-])(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer|snooze|reset|verify|invite)[/_.-]?tokens?(?:[._-][^/]*)?\.json$/i;

const CONFIG_BASENAME_RE =
  /^(?:package\.json|tsconfig(?:\.[^/]+)?\.json|components\.json|figma\.config\.json|biome\.jsonc?|eslint\.config\.[^/]+|\.eslintrc[^/]*|prettier\.config\.[^/]+|\.prettierrc[^/]*|(?:tailwind|postcss|vite|next|nuxt|svelte|astro|playwright|vitest|jest|babel|rollup|webpack)\.config\.[^/]+|scores\.json|baseline-scores\.json)$/i;

/**
 * Deterministic routing metadata covering every rule in `RULE_CATALOG`.
 * Each rule specifies the file domains where it applies and optional repo context guards.
 * Hand-written entries cover the legacy inline rules; module rules add theirs from `meta.domains` / `meta.requiresContext`.
 */
export const LEGACY_RULE_DOMAIN_META = {
  "dsaf/dtcg-circular-ref": { domains: ["tokens", "design-md"] },
  "dsaf/dtcg-unresolved-ref": { domains: ["tokens", "design-md"] },
  "dsaf/dtcg-contrast-fail": { domains: ["tokens"] },
  "dsaf/dtcg-contrast-possible": { domains: ["tokens"] },
  "dsaf/dtcg-invalid-color": { domains: ["tokens"] },
  "dsaf/dtcg-invalid-dimension": { domains: ["tokens"] },
  "dsaf/dtcg-type-mismatch": { domains: ["tokens"] },
  "dsaf/dtcg-missing-type": { domains: ["tokens"] },
  "dsaf/dtcg-legacy-key": { domains: ["tokens"] },
  "dsaf/dtcg-invalid-font-weight": { domains: ["tokens"] },
  "dsaf/dtcg-invalid-composite": { domains: ["tokens"] },
  "dsaf/dtcg-invalid-name": { domains: ["tokens"] },
  "dsaf/no-transition-all": { domains: ["css", "jsx", "html"] },
  "dsaf/no-layout-transition": { domains: ["css", "jsx", "html"] },
  "dsaf/no-100vw": { domains: ["css", "jsx", "html"] },
  "dsaf/no-outline-none-naked": { domains: ["css", "jsx", "html"] },
  "dsaf/no-autoplay-unmuted": { domains: ["jsx", "html"] },
  "dsaf/no-hidden-at-rest": { domains: ["css", "jsx", "html"] },
  "dsaf/floor-waiver-rejected": { domains: ["css", "jsx", "html", "tokens", "config"] },
  "dsaf/runtime-check-failed": { domains: ["jsx", "html"] },
  "dsaf/runtime-overflow": { domains: ["jsx", "html"] },
  "dsaf/runtime-layout-clip": { domains: ["jsx", "html"] },
  "dsaf/runtime-target-size": { domains: ["jsx", "html"] },
  "dsaf/runtime-contrast": { domains: ["jsx", "html"] },
  "dsaf/runtime-focus-leak": { domains: ["jsx", "html"] },
  "dsaf/runtime-keyboard-trap": { domains: ["jsx", "html"] },
  "dsaf/runtime-disabled-contrast": { domains: ["jsx", "html"] },
  "dsaf/runtime-covered-text": { domains: ["jsx", "html"] },
  "dsaf/runtime-rtl": { domains: ["jsx", "html"] },
  "dsaf/runtime-shell-contract": { domains: ["jsx", "html"] },
  "dsaf/runtime-interaction-fail": { domains: ["jsx", "html"] },
  "dsaf/runtime-screenshot-diff": { domains: ["jsx", "html"] },
  "dsaf/runtime-wiring-diff": { domains: ["jsx", "html"] },
  "dsaf/regression-detected": { domains: ["config"] },
  "dsaf/design-md-contrast-fail": { domains: ["design-md"] },
  "dsaf/token-syntax-contrast": { domains: ["tokens"] },
  "dsaf/no-hover-on-disabled": { domains: ["css", "jsx", "html"] },
  "dsaf/runtime-disabled-hover": { domains: ["jsx", "html"] },
  "dsaf/runtime-modal-stack": { domains: ["jsx", "html"] },
  "dsaf/runtime-forced-colors": { domains: ["css", "jsx", "html"] },
  "dsaf/runtime-focus-obscured": { domains: ["css", "jsx", "html"] },
  "dsaf/runtime-label-in-name": { domains: ["jsx", "html"] },
  "dsaf/runtime-pointer-cancellation": { domains: ["jsx", "html"] },
  "dsaf/runtime-wai-aria-fail": { domains: ["jsx", "html"] },
  "dsaf/runtime-broken-image": { domains: ["jsx", "html"] },
  "dsaf/runtime-script-error": { domains: ["jsx", "html"] },
  "dsaf/brand-drift-fail": { domains: ["design-md", "css", "jsx", "html"], requiresContext: { designMdOrDomain: true } },
  "dsaf/hardcoded-color": { domains: ["css", "jsx", "html"] },
  "dsaf/important-override": { domains: ["css", "jsx", "html"] },
  "dsaf/off-grid-spacing": { domains: ["css", "jsx", "html"] },
  "dsaf/tailwind-arbitrary": { domains: ["css", "jsx", "html"] },
  "dsaf/tailwind-theme-contract": { domains: ["css", "jsx", "html"] },
  "dsaf/waiver-reason-weak": { domains: ["css", "jsx", "html", "config"] },
  "dsaf/waiver-expired": { domains: ["config"] },
  "dsaf/waiver-malformed": { domains: ["css", "jsx", "html", "config"] },
  "dsaf/token-skeleton-contrast": { domains: ["tokens"] },
  "dsaf/no-unguarded-ime-keydown": { domains: ["jsx", "html"] },
  "dsaf/disabled-cursor": { domains: ["css", "jsx", "html"] },
  "dsaf/no-physical-properties": { domains: ["css", "jsx", "html"], requiresContext: { rtl: true } },
  "dsaf/focus-outline-keyboard-only": { domains: ["css", "jsx", "html"] },
  "dsaf/no-classname-clobber": { domains: ["jsx"] },
  "dsaf/no-dark-variant-override": { domains: ["css", "jsx", "html"], requiresContext: { semanticTokens: true } },
  "dsaf/no-spectral-tailwind-color": { domains: ["css", "jsx", "html"], requiresContext: { semanticTokens: true } },
  "dsaf/token-role-mismatch": { domains: ["jsx", "html"], requiresContext: { semanticTokens: true } },
  "dsaf/no-useless-hover": { domains: ["jsx", "html"] },
  "dsaf/no-component-color-override": { domains: ["jsx"], requiresContext: { dsComponents: true } },
  "dsaf/runtime-disabled-cursor": { domains: ["css", "jsx", "html"] },
  "dsaf/craft-gray-on-color": { domains: ["css", "jsx", "html"] },
  "dsaf/craft-concentric-radius": { domains: ["css", "jsx", "html"] },
  "dsaf/craft-control-rhythm": { domains: ["css", "jsx", "html"] },
  "dsaf/craft-cramped-padding": { domains: ["css", "jsx", "html"] },
  "dsaf/craft-tight-leading": { domains: ["css", "jsx", "html"] },
  "dsaf/craft-line-length": { domains: ["css", "jsx", "html"] },
  "dsaf/craft-heading-skip": { domains: ["jsx", "html"] },
  "dsaf/craft-tiny-text": { domains: ["css", "jsx", "html"] },
  "dsaf/craft-text-occlusion": { domains: ["css", "jsx", "html"] },
  "dsaf/craft-clipped-overflow": { domains: ["css", "jsx", "html"] },
  "dsaf/multipage-inconsistency": { domains: ["jsx", "html"] },
  "dsaf/deprecated-prop-used": { domains: ["jsx", "config"], requiresContext: { dsComponentsOrConfig: true } },
  "dsaf/waiver-receipt-drift": { domains: ["config"] },
  "dsaf/new-drift-finding": { domains: ["config"] },
  "dsaf/policy-changed": { domains: ["config"] },
  "dsaf/semantic-orphan-var": { domains: ["tokens", "css"] },
  "dsaf/unused-ignore": { domains: ["css", "jsx", "html", "config"] },
  "dsaf/design-md-incomplete": { domains: ["design-md"] },
  "dsaf/css-proliferation": { domains: ["css"] },
  "dsaf/craft-heading-orphan": { domains: ["jsx", "html"] },
  "dsaf/craft-justified-text": { domains: ["css", "jsx", "html"] },
  "dsaf/craft-all-caps-body": { domains: ["css", "jsx", "html"] },
  "dsaf/craft-edge-flush": { domains: ["css", "jsx", "html"] },
  "dsaf/slop-ai-tell": { domains: ["css", "jsx", "html"] },
  "dsaf/adoption-low": { domains: ["jsx"], requiresContext: { dsComponents: true } },
  "dsaf/story-coverage-gap": { domains: ["jsx"], requiresContext: { modeS: true } },
  "dsaf/design-md-broken-ref": { domains: ["design-md"] },
  "dsaf/design-md-orphan-token": { domains: ["design-md"] },
  "dsaf/design-md-token-like-ignored": { domains: ["design-md"] },
  "dsaf/design-md-missing-primary": { domains: ["design-md"] },
  "dsaf/design-md-invalid-color": { domains: ["design-md"] },
  "dsaf/design-md-duplicate-key": { domains: ["design-md"] },
  "dsaf/design-md-unquoted-hex": { domains: ["design-md"] },
  "dsaf/design-md-section-order": { domains: ["design-md"] },
  "dsaf/token-cvd-indistinct": { domains: ["tokens", "design-md"] },
  "dsaf/token-grade-contrast": { domains: ["tokens"] },
  "dsaf/ci-soft-skip": { domains: ["config"] },
  "dsaf/provenance-stale": { domains: ["tokens", "config"] },
  "dsaf/manifest-coverage-gap": { domains: ["config", "jsx"] },
  "dsaf/runtime-focus-pixel-fail": { domains: ["css", "jsx", "html"] },
  "dsaf/runtime-text-spacing-clip": { domains: ["css", "jsx", "html"] },
  "dsaf/runtime-zoom-200-clip": { domains: ["css", "jsx", "html"] },
  "dsaf/runtime-ios-input-zoom": { domains: ["css", "jsx", "html"] },
  "dsaf/runtime-dark-light-patch": { domains: ["css", "jsx", "html", "tokens"] },
  "dsaf/runtime-theme-scope-leak": { domains: ["css", "jsx", "html", "tokens"] },
  "dsaf/runtime-diacritic-clip": { domains: ["css", "jsx", "html"] },
  "dsaf/runtime-invalid-disabled-distinction": { domains: ["css", "jsx", "html", "tokens"] },
  "dsaf/runtime-zero-js-fail": { domains: ["html", "jsx"] },
  "dsaf/craft-accent-area-budget": { domains: ["css", "jsx", "html", "tokens"] },
  "dsaf/rsc-barrel-use-client": { domains: ["jsx"], requiresContext: { modeS: true } },
  "dsaf/registry-schema-invalid": { domains: ["config"], requiresContext: { modeS: true } },
  "dsaf/optional-peer-leak": { domains: ["jsx"], requiresContext: { modeS: true } },
  "dsaf/duplicate-animation-lib": { domains: ["config", "jsx"], requiresContext: { modeS: true } },
  "dsaf/motion-raw-timing": { domains: ["css", "jsx"] },
  "dsaf/bundle-gzip-budget": { domains: ["config", "css", "jsx"], requiresContext: { modeS: true } },
  "dsaf/component-parity-gap": { domains: ["jsx"], requiresContext: { modeS: true } },
  "dsaf/bilingual-parity-gap": { domains: ["config", "jsx"] },
  "dsaf/llms-txt-missing": { domains: ["design-md", "config"], requiresContext: { modeS: true } },
  "dsaf/runtime-reflow-400-overflow": { domains: ["css", "jsx", "html"] },
  "dsaf/shadow-part-drift": { domains: ["css", "jsx", "html"] },
  "dsaf/runtime-table-headers": { domains: ["jsx", "html"] },
  "dsaf/a11y-image-alt": { domains: ["jsx", "html"] },
  "dsaf/a11y-html-has-lang": { domains: ["jsx", "html"] },
  "dsaf/a11y-document-title": { domains: ["jsx", "html"] },
  "dsaf/a11y-label": { domains: ["jsx", "html"] },
  "dsaf/a11y-select-name": { domains: ["jsx", "html"] },
  "dsaf/a11y-click-events-have-key-events": { domains: ["jsx", "html"] },
  "dsaf/a11y-interactive-supports-focus": { domains: ["jsx", "html"] },
  "dsaf/a11y-positive-tabindex": { domains: ["jsx", "html"] },
  "dsaf/a11y-no-autofocus": { domains: ["jsx", "html"] },
  "dsaf/a11y-aria-roles": { domains: ["jsx", "html"] },
  "dsaf/a11y-aria-props": { domains: ["jsx", "html"] },
  "dsaf/a11y-aria-valid-attr-value": { domains: ["jsx", "html"] },
  "dsaf/a11y-aria-required-attr": { domains: ["jsx", "html"] },
  "dsaf/a11y-aria-hidden-focus": { domains: ["jsx", "html"] },
  "dsaf/a11y-media-has-caption": { domains: ["jsx", "html"] },
  "dsaf/a11y-frame-title": { domains: ["jsx", "html"] },
  "dsaf/a11y-no-duplicate-id": { domains: ["jsx", "html"] },
  "dsaf/a11y-nested-interactive": { domains: ["jsx", "html"] },
  "dsaf/a11y-button-name": { domains: ["jsx", "html"] },
  "dsaf/a11y-link-name": { domains: ["jsx", "html"] },
  "dsaf/a11y-anchor-is-valid": { domains: ["jsx", "html"] },
  "dsaf/a11y-autocomplete-valid": { domains: ["jsx", "html"] },
  "dsaf/a11y-table-headers": { domains: ["jsx", "html"] },
  "dsaf/a11y-landmark-unique": { domains: ["jsx", "html"] },
  "dsaf/a11y-landmark-main": { domains: ["jsx", "html"] },
  "dsaf/a11y-heading-order": { domains: ["jsx", "html"] },
};

export const RULE_DOMAIN_META = mergeModuleEntries(LEGACY_RULE_DOMAIN_META, MODULE_RULES, domainEntryOf, "RULE_DOMAIN_META");
attachCustomCatalog(RULE_DOMAIN_META, domainEntryOf);

const TIER_ORDER = { floor: 0, reflex: 1, finish: 2 };

function safeReal(p) {
  try {
    return (realpathSync.native || realpathSync)(p);
  } catch {
    return resolve(p);
  }
}

function safeRealStrict(p) {
  try {
    return (realpathSync.native || realpathSync)(p);
  } catch {
    return null;
  }
}

function normCmp(p) {
  return process.platform === "darwin" || process.platform === "win32" ? String(p).toLowerCase() : String(p);
}

function isWithinRootDir(rootReal, candReal) {
  const rel = relative(normCmp(rootReal), normCmp(candReal));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function canonParent(p) {
  const abs = resolve(p);
  const d = safeRealStrict(dirname(abs));
  return d ? join(d, basename(abs)) : abs;
}

function relFromRootPreservingCase(rootPath, targetPath) {
  let rel = relative(rootPath, targetPath);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    if (process.platform === "darwin" || process.platform === "win32") {
      const normRoot = resolve(rootPath);
      const normTarget = resolve(targetPath);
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

function resolvePrecollectedRel(absRoot, rootReal, rawAbs, real) {
  const isValidRel = (r) => Boolean(r && r !== "." && r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
  let abs = resolve(rawAbs);
  let relRaw = relFromRootPreservingCase(absRoot, abs);
  if (!isValidRel(relRaw)) {
    abs = canonParent(rawAbs);
    relRaw = relFromRootPreservingCase(absRoot, abs);
  }
  if (!isValidRel(relRaw)) {
    relRaw = relFromRootPreservingCase(rootReal, abs);
  }
  if (!isValidRel(relRaw)) {
    relRaw = relFromRootPreservingCase(rootReal, real);
  }
  return isValidRel(relRaw) ? relRaw : null;
}

function isSafeRegularFileWithinRoot(absRoot, rootReal, relOrAbs) {
  try {
    const abs = isAbsolute(relOrAbs) ? resolve(relOrAbs) : resolve(absRoot, relOrAbs);
    const rel = relative(absRoot, abs);
    if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
    const real = safeRealStrict(abs);
    if (!real || !isWithinRootDir(rootReal, real)) return false;
    return statSync(real).isFile();
  } catch {
    return false;
  }
}

function safeReadTextWithinRoot(rootAbs, rootReal, relOrAbs, maxBytes = 250_000) {
  try {
    const abs = isAbsolute(relOrAbs) ? relOrAbs : join(rootAbs, relOrAbs);
    if (!existsSync(abs)) return null;
    const real = safeReal(abs);
    if (!isWithinRootDir(rootReal, real)) return null;
    const st = statSync(real);
    if (!st.isFile() || st.size > maxBytes) return null;
    const decoded = decodeSourceBytes(readFileSync(real));
    return typeof decoded === "string" ? decoded.replace(/^\uFEFF/, "") : null;
  } catch {
    return null;
  }
}

function safeReadJsonWithinRoot(rootAbs, rootReal, relOrAbs) {
  const txt = safeReadTextWithinRoot(rootAbs, rootReal, relOrAbs);
  if (!txt) return null;
  try {
    return JSON.parse(txt.replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function collectSafeRepoFiles(absRoot, maxFiles = 3000) {
  const rootReal = safeReal(absRoot);
  const visitedDirs = new Set([normCmp(rootReal)]);
  const visitedFiles = new Set();
  const relFiles = [];
  const queue = [{ dir: absRoot, real: rootReal }];

  while (queue.length > 0 && relFiles.length < maxFiles) {
    const { dir } = queue.shift();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (relFiles.length >= maxFiles) break;
      if (SKIP_DIRS.has(entry.name)) continue;
      if (entry.isDirectory() && entry.name.startsWith(".") && entry.name !== ".storybook") continue;

      const full = join(dir, entry.name);
      const isSym = entry.isSymbolicLink();
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      let realEntry = null;
      if (isSym) {
        try {
          realEntry = safeReal(full);
          if (!isWithinRootDir(rootReal, realEntry)) continue;
          const st = statSync(realEntry);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
      } else {
        realEntry = safeReal(full);
      }
      const rel = relative(absRoot, full).replace(/\\/g, "/");
      if (isDir) {
        const key = normCmp(realEntry);
        if (!visitedDirs.has(key)) {
          visitedDirs.add(key);
          queue.push({ dir: full, real: realEntry });
        }
      } else if (isFile) {
        const key = normCmp(realEntry);
        if (!visitedFiles.has(key)) {
          visitedFiles.add(key);
          relFiles.push(rel);
        }
      }
    }
  }
  return relFiles;
}

function flattenObjectKeys(obj, prefix = "", out = []) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      flattenObjectKeys(v, next, out);
    } else {
      out.push(next);
    }
  }
  return out;
}

function discoverTokenFiles(absRoot, rootReal, relFiles) {
  const rootBase = basename(absRoot);
  const isTokenRootDir = /^(?:tokens|design-tokens)$/i.test(rootBase);
  const isThemeOrTokenRootDir = /^(?:theme|themes|tokens|design-tokens)$/i.test(rootBase);
  const dtcgFiles = [];
  const otherTokenJsonFiles = [];

  for (const r of relFiles) {
    if (TEST_OR_FIXTURE_RE.test(r) || AUTH_OR_NON_DESIGN_TOKEN_RE.test(r)) continue;
    const lower = r.toLowerCase();
    if (!lower.endsWith(".json")) continue;
    if (/(?:^|\/)(?:package|tsconfig[^/]*|.*schema.*|meta)\.json$/i.test(lower)) continue;
    const looksLikeTokenJson =
      /\.tokens\.json$/i.test(lower) ||
      /(?:^|[/_.-])tokens?(?:[._-][^/]*)?\.json$/i.test(lower) ||
      isTokenRootDir ||
      /(^|\/)(?:tokens|design-tokens)\/(?:.+\/)?[^/]+\.json$/i.test(lower);
    if (!looksLikeTokenJson) continue;
    const raw = safeReadTextWithinRoot(absRoot, rootReal, r, 250_000);
    if (!raw) continue;
    const ev = hasDesignTokenEvidence(raw);
    if (ev.dtcg) dtcgFiles.push(r);
    else if (ev.valid) otherTokenJsonFiles.push(r);
  }

  const cssTokenFiles = relFiles.filter((r) => {
    if (TEST_OR_FIXTURE_RE.test(r)) return false;
    return (
      /(^|\/)(?:design[-_]?)?(?:tokens?|themes?|variables|palette)[^/]*\.(?:css|scss|sass|less|pcss|postcss)$/i.test(r) ||
      (isThemeOrTokenRootDir && /^[^/]+\.(?:css|scss|sass|less|pcss|postcss)$/i.test(r)) ||
      /(^|\/)(?:theme|themes|tokens|design-tokens)\/[^/]+\.(?:css|scss|sass|less|pcss|postcss)$/i.test(r)
    );
  });

  const styleFiles = relFiles.filter((r) => !TEST_OR_FIXTURE_RE.test(r) && /\.(?:css|scss|sass|less|pcss|postcss)$/i.test(r));
  const files = [...new Set([...dtcgFiles, ...otherTokenJsonFiles, ...cssTokenFiles])].sort();

  return { files, dtcgFiles, otherTokenJsonFiles, cssTokenFiles, styleFiles };
}

function extractCssCustomProperties(absRoot, rootReal, cssTokenFiles, styleFiles) {
  const ordered = [
    ...cssTokenFiles,
    ...styleFiles.filter((r) => /(^|\/)(?:index|globals|app|main|styles|tokens?)\.(?:css|scss|sass|less|pcss|postcss)$/i.test(r)),
    ...styleFiles,
  ];
  const seenFiles = new Set();
  const varsSet = new Set();
  const prefixCounts = new Map();

  for (const rel of ordered) {
    if (seenFiles.has(rel)) continue;
    seenFiles.add(rel);
    if (seenFiles.size > 35) break;
    const raw = safeReadTextWithinRoot(absRoot, rootReal, rel, 250_000);
    if (!raw) continue;
    const noComments = stripCommentsPreservingLines(raw, { filePath: rel, allowJsx: false });
    const noStrings = noComments.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""');
    for (const m of noStrings.matchAll(/(?<![a-zA-Z0-9_.&-])(--[a-zA-Z0-9_-]+)\s*:(?!:)/g)) {
      const varName = m[1];
      if (!varsSet.has(varName)) {
        varsSet.add(varName);
        const body = varName.slice(2);
        const dashIdx = body.indexOf("-");
        if (dashIdx > 0) {
          const pfx = `--${body.slice(0, dashIdx + 1)}`;
          prefixCounts.set(pfx, (prefixCounts.get(pfx) || 0) + 1);
        }
      }
    }
  }

  const allVars = [...varsSet].sort();
  const cssPrefixes = [...prefixCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "en"))
    .map(([pfx]) => pfx);

  const prioritizedVars = [
    ...allVars.filter((v) => /^--(?:[a-z]+-)?(?:color|bg|surface|canvas|ink|fg|text|brand|primary|accent|border|focus|space|gap|radius|rounded|font)/i.test(v)),
    ...allVars,
  ];
  const sampleVars = [...new Set(prioritizedVars)].slice(0, 30);

  return {
    cssVarCount: allVars.length,
    cssPrefixes,
    sampleVars,
    allVars,
  };
}

function inspectDesignMdSummary(absRoot, rootReal) {
  for (const cand of ["DESIGN.md", "design.md"]) {
    const absCand = join(absRoot, cand);
    if (!existsSync(absCand)) continue;
    const raw = safeReadTextWithinRoot(absRoot, rootReal, cand, 512_000);
    if (raw === null) continue;
    try {
      const parsed = parseDesignMd(raw);
      const colorKeys = flattenObjectKeys(parsed.colors);
      const typographyKeys = flattenObjectKeys(parsed.typography);
      const spacingKeys = flattenObjectKeys(parsed.spacing);
      const roundedKeys = flattenObjectKeys(parsed.rounded);
      const componentKeys =
        parsed.components && typeof parsed.components === "object" && !Array.isArray(parsed.components)
          ? Object.keys(parsed.components)
          : [];
      const hasDarkParity =
        Boolean(parsed.colors && typeof parsed.colors === "object" && parsed.colors.dark) ||
        colorKeys.some((k) => /(?:^|\.)dark(?:$|[._-])/i.test(k) || /^dark-/i.test(k)) ||
        parsed.headings.some((h) => /\bdark\b/i.test(h.title));

      return {
        present: true,
        file: cand,
        format: parsed.format,
        name: parsed.name || null,
        version: parsed.version || null,
        description: parsed.description || null,
        colors: {
          count: colorKeys.length,
          keys: colorKeys.slice(0, 40),
          hasDarkParity,
        },
        typography: {
          count: typographyKeys.length,
          keys: typographyKeys.slice(0, 20),
        },
        spacing: {
          count: spacingKeys.length,
          keys: spacingKeys.slice(0, 20),
        },
        rounded: {
          count: roundedKeys.length,
          keys: roundedKeys.slice(0, 20),
        },
        components: {
          count: componentKeys.length,
          names: componentKeys.slice(0, 30),
          summary: componentKeys.slice(0, 20).map((name) => ({
            name,
            tokens:
              parsed.components[name] && typeof parsed.components[name] === "object"
                ? Object.keys(parsed.components[name])
                : [],
          })),
        },
      };
    } catch {
      return {
        present: true,
        file: cand,
        format: "unknown",
        name: null,
        version: null,
        description: null,
        colors: { count: 0, keys: [], hasDarkParity: false },
        typography: { count: 0, keys: [] },
        spacing: { count: 0, keys: [] },
        rounded: { count: 0, keys: [] },
        components: { count: 0, names: [], summary: [] },
      };
    }
  }

  return {
    present: false,
    file: null,
    format: null,
    name: null,
    version: null,
    description: null,
    colors: { count: 0, keys: [], hasDarkParity: false },
    typography: { count: 0, keys: [] },
    spacing: { count: 0, keys: [] },
    rounded: { count: 0, keys: [] },
    components: { count: 0, names: [], summary: [] },
  };
}

function inspectComponents(relFiles, recon, hookCtx) {
  const modeS = recon.recommendedMode === "S";
  const compFiles = [];
  const zonesSet = new Set();
  const namesSet = new Set();

  for (const r of relFiles) {
    if (TEST_OR_FIXTURE_RE.test(r) || /\.stories\.(tsx|jsx|ts|js|mdx)$/i.test(r)) continue;
    if (!/\.(tsx|jsx|vue|svelte|astro)$/i.test(r)) continue;

    const isExplicitCompZone =
      /(^|\/)(?:components?|primitives?|ui|design-system)\/.+/i.test(r) ||
      /^packages\/[^/]+\/src\/.+/i.test(r) ||
      (modeS && /^src\/(?!pages\/|routes\/|app\/|views\/|screens\/).+/i.test(r));
    const matchesSourcePrefix = (hookCtx.componentSources || []).some((src) => {
      const norm = String(src || "").replace(/^\.\//, "").replace(/^@\/?/, "src/");
      return norm && r.toLowerCase().includes(norm.toLowerCase());
    });
    if (!isExplicitCompZone && !matchesSourcePrefix) continue;

    compFiles.push(r);
    const parent = dirname(r).replace(/\\/g, "/");
    if (parent && parent !== ".") zonesSet.add(parent);
    const base = basename(r, extname(r));
    if (base && !/^index$/i.test(base)) {
      namesSet.add(base);
    }
  }

  const sources = [...new Set([...(hookCtx.componentSources || []), ...(recon.stack?.designSystemPackages || [])])].sort();
  return {
    zones: [...zonesSet].sort(),
    files: compFiles.slice(0, 200),
    count: compFiles.length,
    names: [...namesSet].sort().slice(0, 100),
    sources,
  };
}

function inspectGuardrails(absRoot, rootReal) {
  const guardrailFiles = [];
  for (const dirRel of [".dsaf-guardrails", ".dsaf-plugin"]) {
    const dirAbs = join(absRoot, dirRel);
    if (!existsSync(dirAbs)) continue;
    const dirReal = safeReal(dirAbs);
    if (!isWithinRootDir(rootReal, dirReal)) continue;
    try {
      if (!statSync(dirReal).isDirectory()) continue;
      for (const e of readdirSync(dirReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
        if (e.isFile()) guardrailFiles.push(`${dirRel}/${e.name}`);
      }
    } catch {}
  }

  const rulesFilePresent = Boolean(safeReadJsonWithinRoot(absRoot, rootReal, ".dsaf/rules.json"));
  const baselinePresent = Boolean(safeReadJsonWithinRoot(absRoot, rootReal, ".dsaf/baseline.json"));
  const waiversPresent = Boolean(safeReadJsonWithinRoot(absRoot, rootReal, ".dsaf/waivers.json"));
  const personasPresent = Boolean(safeReadJsonWithinRoot(absRoot, rootReal, ".dsaf/personas.json"));

  const hookFiles = [];
  for (const rel of [".claude/settings.json", ".cursor/hooks.json", ".codex/hooks.json", ".codex/dsaf-hook.json"]) {
    const txt = safeReadTextWithinRoot(absRoot, rootReal, rel, 128_000);
    if (txt && (/dsaf-hook\.mjs|@cyberskill\/dsaf(?:@[^\s"']+)?\s+hook/i.test(txt))) {
      hookFiles.push(rel);
    }
  }

  const ciFiles = [];
  if (guardrailFiles.includes(".dsaf-guardrails/dsaf-regression-gate.yml")) {
    ciFiles.push(".dsaf-guardrails/dsaf-regression-gate.yml");
  }
  const wfDir = join(absRoot, ".github", "workflows");
  if (existsSync(wfDir) && isWithinRootDir(rootReal, safeReal(wfDir))) {
    try {
      for (const e of readdirSync(wfDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
        if (!e.isFile() || !/\.(ya?ml)$/i.test(e.name)) continue;
        const rel = `.github/workflows/${e.name}`;
        const txt = safeReadTextWithinRoot(absRoot, rootReal, rel, 128_000);
        if (txt && /dsaf|check-design-discipline\.mjs/i.test(txt)) {
          ciFiles.push(rel);
        }
      }
    } catch {}
  }

  return {
    present: guardrailFiles.length > 0 || rulesFilePresent,
    dir: existsSync(join(absRoot, ".dsaf-guardrails"))
      ? ".dsaf-guardrails"
      : existsSync(join(absRoot, ".dsaf-plugin"))
      ? ".dsaf-plugin"
      : null,
    files: guardrailFiles,
    hookConfigured: hookFiles.length > 0,
    hookFiles,
    ciGateConfigured: ciFiles.length > 0,
    ciFiles,
    rulesFilePresent,
    baselinePresent,
    waiversPresent,
    personasPresent,
  };
}

function buildContextSignals(recon, hookCtx, designMd, tokens, components, rulesJson = null) {
  const rtl = Boolean(hookCtx.rtlFromRepo);
  const tailwind = Boolean(
    recon.stack?.hasTailwindTheme ||
      (recon.stack?.frameworks || []).some((f) => f === "tailwindcss" || f.startsWith("@tailwindcss/"))
  );
  const hasDesignMd = Boolean(designMd.present);
  const hasDtcgTokens = Boolean(recon.stack?.hasDtcgTokens || tokens.dtcgFiles.length > 0);
  const hasSemanticTokens = Boolean(hookCtx.hasSemanticTokensFromRepo || hasDtcgTokens || tokens.cssVarCount > 0);
  const hasDeprecatedProps = Boolean(
    rulesJson &&
      rulesJson.deprecatedProps &&
      typeof rulesJson.deprecatedProps === "object" &&
      Object.keys(rulesJson.deprecatedProps).length > 0
  );
  const hasDsComponents = Boolean(
    components.count > 0 ||
      (components.sources && components.sources.length > 0) ||
      recon.stack?.hasShadcnMarkers ||
      recon.recommendedMode === "S" ||
      recon.recommendedMode === "C"
  );
  const modeS = Boolean(recon.recommendedMode === "S" || (recon.counts?.stories || 0) >= 2);

  return {
    rtl,
    tailwind,
    hasDesignMd,
    hasDtcgTokens,
    hasSemanticTokens,
    hasDsComponents,
    hasDeprecatedProps,
    modeS,
  };
}

function gatherRepoSnapshot(targetPath) {
  const raw = typeof targetPath === "string" && targetPath.trim() ? targetPath.trim() : ".";
  const absRoot = resolve(raw);
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    throw new Error(`Target directory does not exist: ${absRoot}`);
  }
  const rootReal = safeReal(absRoot);
  const recon = analyzeDirectory(absRoot);
  const hookCtx = discoverRepoHookContext(absRoot);
  const relFiles = collectSafeRepoFiles(absRoot);
  const tokenDiscovery = discoverTokenFiles(absRoot, rootReal, relFiles);
  const cssProps = extractCssCustomProperties(absRoot, rootReal, tokenDiscovery.cssTokenFiles, tokenDiscovery.styleFiles);
  const designMd = inspectDesignMdSummary(absRoot, rootReal);
  const components = inspectComponents(relFiles, recon, hookCtx);
  const guardrails = inspectGuardrails(absRoot, rootReal);
  const rulesJson = safeReadJsonWithinRoot(absRoot, rootReal, ".dsaf/rules.json");
  const contextSignals = buildContextSignals(recon, hookCtx, designMd, tokenDiscovery, components, rulesJson);

  return {
    absRoot,
    rootReal,
    recon,
    hookCtx,
    relFiles,
    tokenDiscovery,
    cssProps,
    designMd,
    components,
    guardrails,
    rulesJson,
    contextSignals,
  };
}

/**
 * Classify a repository-relative POSIX path into one of DSAF's 6 concern domains:
 * `css`, `jsx`, `tokens`, `design-md`, `html`, `config`.
 */
export function classifyFilePath(relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/").replace(/^\.\//, "");
  const base = basename(norm);
  const lowerBase = base.toLowerCase();
  const lowerNorm = norm.toLowerCase();
  const ext = extname(lowerBase);

  if (lowerBase === "design.md") {
    return { path: norm, domain: "design-md", subKind: "design-md" };
  }

  const isAuthTokenJson = AUTH_OR_NON_DESIGN_TOKEN_RE.test(lowerNorm);
  if (
    ext === ".json" &&
    !isAuthTokenJson &&
    !CONFIG_BASENAME_RE.test(lowerBase) &&
    (/\.tokens\.json$/i.test(lowerBase) ||
      /(?:^|[/_.-])tokens?(?:[._-][^/]*)?\.json$/i.test(lowerBase) ||
      /(^|\/)(?:tokens|design-tokens)\/.+\.json$/i.test(lowerNorm))
  ) {
    return { path: norm, domain: "tokens", subKind: "json-tokens" };
  }

  if (ext === ".css" || ext === ".scss" || ext === ".sass" || ext === ".less" || ext === ".pcss" || ext === ".postcss") {
    const isDedicatedTokenSheet =
      /(^|\/)(?:design[-_]?)?(?:tokens?|themes?|variables|palette)[^/]*\.(?:css|scss|sass|less|pcss|postcss)$/i.test(lowerNorm) ||
      /(^|\/)(?:tokens|design-tokens|theme|themes)\/[^/]+\.(?:css|scss|sass|less|pcss|postcss)$/i.test(lowerNorm);
    if (isDedicatedTokenSheet) {
      return { path: norm, domain: "tokens", subKind: "css-tokens" };
    }
    return { path: norm, domain: "css", subKind: ext.slice(1) };
  }

  if (ext === ".html" || ext === ".htm") {
    return { path: norm, domain: "html", subKind: "html" };
  }

  if (CONFIG_BASENAME_RE.test(lowerBase) || /(^|\/)\.dsaf\/[^/]+\.json$/i.test(lowerNorm) || /(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i.test(lowerNorm)) {
    return { path: norm, domain: "config", subKind: ext ? ext.slice(1) : "config" };
  }

  if (ext === ".tsx" || ext === ".jsx" || ext === ".vue" || ext === ".svelte" || ext === ".astro" || ext === ".mdx" || ext === ".ts" || ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    if (/\.config\.[^/]+$/i.test(lowerBase)) {
      return { path: norm, domain: "config", subKind: "config" };
    }
    return { path: norm, domain: "jsx", subKind: ext.slice(1) };
  }

  return { path: norm, domain: "config", subKind: ext ? ext.slice(1) : "other" };
}

function summarizeRulesByTier(rules) {
  const byTier = { floor: 0, reflex: 0, finish: 0 };
  for (const r of rules) {
    if (r.tier === "floor") byTier.floor++;
    else if (r.tier === "reflex") byTier.reflex++;
    else byTier.finish++;
  }
  return byTier;
}

function resolveTargetRuleSet(absRoot, opts = {}) {
  // Project custom rules (dsaf.config.json customRules) are resolved per-target without mutating shared global catalogs.
  let customCfg = opts.config;
  if (customCfg === undefined) {
    try {
      customCfg = loadConfig(absRoot);
    } catch {
      customCfg = null;
    }
  }
  const activeCustomIds = new Set(activeCustomCatalogRules().map((r) => r.meta.id));
  const builtinEntries = [];
  for (const rule of Object.values(RULE_CATALOG)) {
    if (activeCustomIds.has(rule.id)) continue;
    builtinEntries.push({
      rule,
      meta: Object.hasOwn(RULE_DOMAIN_META, rule.id) ? RULE_DOMAIN_META[rule.id] : null,
    });
  }
  const raw = customCfg && Array.isArray(customCfg.customRules) ? customCfg.customRules : [];
  if (raw.length === 0) return builtinEntries;
  const baseDir = customCfg && typeof customCfg.path === "string" && customCfg.path ? dirname(customCfg.path) : null;
  const defs = validateCustomRules(raw, (msg) => {
    throw new Error(`${customCfg.path || "config"}: ${msg}`);
  });
  const builtinIds = new Set(builtinEntries.map((e) => e.rule.id));
  const customEntries = defs.map((d) => {
    const compiled = compileCustomRule(d, { baseDir });
    if (builtinIds.has(compiled.meta.id)) {
      throw new Error(`custom rule ${compiled.meta.id} collides with a built-in rule id`);
    }
    return {
      rule: catalogEntryOf(compiled),
      meta: domainEntryOf(compiled),
    };
  });
  return [...builtinEntries, ...customEntries];
}

/**
 * Build a fast, strictly Tier 0 Read-Only, non-scoring machine manifest (`dsaf-ds-manifest/1`)
 * summarizing a target repository's topology, tokens, DESIGN.md, components, guardrails, and rules.
 */
export function buildDsManifest(targetPath = ".", opts = {}) {
  const snap = gatherRepoSnapshot(targetPath);
  const { absRoot, recon, tokenDiscovery, cssProps, designMd, components, guardrails, contextSignals } = snap;

  const catalogEntries = resolveTargetRuleSet(absRoot, opts).map((e) => e.rule);
  const catalogByTier = summarizeRulesByTier(catalogEntries);
  const floorRuleIds = catalogEntries.filter((r) => r.tier === "floor").map((r) => r.id).sort();
  const contextRuleIds = [];
  if (contextSignals.rtl) contextRuleIds.push("dsaf/no-physical-properties");
  if (contextSignals.hasDsComponents) {
    contextRuleIds.push("dsaf/no-component-color-override", "dsaf/deprecated-prop-used", "dsaf/adoption-low");
  }
  if (contextSignals.modeS) contextRuleIds.push("dsaf/story-coverage-gap");
  if (contextSignals.hasSemanticTokens) {
    contextRuleIds.push("dsaf/no-dark-variant-override", "dsaf/no-spectral-tailwind-color", "dsaf/token-role-mismatch");
  }
  if (contextSignals.hasDesignMd) {
    contextRuleIds.push("dsaf/design-md-contrast-fail", "dsaf/design-md-incomplete", "dsaf/brand-drift-fail");
  }

  return {
    schema: "dsaf-ds-manifest/1",
    version: DS_MANIFEST_VERSION,
    generated: deterministicNowIso(),
    target: absRoot,
    topology: {
      mode: recon.recommendedMode,
      label: recon.topologyLabel,
      surfaceMode: recon.surfaceMode,
      surfaceModeRationale: recon.surfaceModeRationale,
      maturity: recon.estimatedMaturity,
      frameworks: recon.stack?.frameworks || [],
      designSystemPackages: recon.stack?.designSystemPackages || [],
      hasShadcnMarkers: Boolean(recon.stack?.hasShadcnMarkers),
      hasTailwindTheme: Boolean(recon.stack?.hasTailwindTheme),
      hasDtcgTokens: Boolean(recon.stack?.hasDtcgTokens || tokenDiscovery.dtcgFiles.length > 0),
    },
    tokens: {
      files: tokenDiscovery.files,
      count: tokenDiscovery.files.length,
      dtcgFiles: tokenDiscovery.dtcgFiles,
      cssTokenFiles: tokenDiscovery.cssTokenFiles,
      cssVarCount: cssProps.cssVarCount,
      cssPrefixes: cssProps.cssPrefixes,
      sampleVars: cssProps.sampleVars,
      hasSemanticTokens: contextSignals.hasSemanticTokens,
      hasTailwindTheme: Boolean(recon.stack?.hasTailwindTheme),
    },
    designMd,
    components,
    guardrails,
    activeRulesSummary: {
      totalCatalogRules: catalogEntries.length,
      byTier: catalogByTier,
      contextSignals,
      floorRuleIds,
      contextRuleIds: contextRuleIds.sort(),
    },
  };
}

function resolveDiffChangedPaths(absRoot, diffBase, fallbackDiffText = null) {
  const ref = String(diffBase ?? "").trim();
  if (!ref || ref.startsWith("-") || ref.includes("\0") || /\s/.test(ref)) {
    throw new Error(`Invalid git base ref: ${JSON.stringify(diffBase)}`);
  }

  const primary = runSafeGit(
    absRoot,
    ["-c", "core.quotepath=false", "diff", "--relative", "--name-only", "--diff-filter=ACMRTUXB", ref, "--", "."],
    { maxBuffer: 10 * 1024 * 1024 }
  );
  if (!primary.error && primary.status === 0) {
    const files = String(primary.stdout || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    return { paths: [...new Set(files)], diffFallbackUsed: false, diffWarning: null };
  }

  if (typeof fallbackDiffText === "string" && fallbackDiffText.trim()) {
    return {
      paths: extractChangedFiles(fallbackDiffText),
      diffFallbackUsed: true,
      diffWarning: `git diff '${ref}' failed; parsed fallback diffText.`,
    };
  }

  const primaryErr = (primary.stderr || primary.stdout || primary.error?.message || "git diff failed").trim();

  // Fallback 1: single-commit / shallow clone where HEAD~1 does not exist -> inspect HEAD tree
  const treeRes = runSafeGit(
    absRoot,
    ["-c", "core.quotepath=false", "diff-tree", "--relative", "--root", "--no-commit-id", "--name-only", "-r", "HEAD", "--", "."],
    { maxBuffer: 10 * 1024 * 1024 }
  );
  if (!treeRes.error && treeRes.status === 0) {
    const files = String(treeRes.stdout || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      paths: [...new Set(files)],
      diffFallbackUsed: true,
      diffWarning: `git diff '${ref}' unavailable (${primaryErr}); fell back to HEAD tree.`,
    };
  }

  // Fallback 2: unborn HEAD or working tree status
  const statusRes = runSafeGit(absRoot, ["-c", "core.quotepath=false", "status", "--porcelain", "-uall", "--", "."], { maxBuffer: 10 * 1024 * 1024 });
  if (!statusRes.error && statusRes.status === 0) {
    const prefixRes = runSafeGit(absRoot, ["rev-parse", "--show-prefix"], { maxBuffer: 1024 * 1024 });
    const showPrefix =
      !prefixRes.error && prefixRes.status === 0 ? String(prefixRes.stdout || "").trim().replace(/\\/g, "/").replace(/^\/+/, "") : "";
    const files = [];
    for (const line of String(statusRes.stdout || "").split(/\r?\n/)) {
      if (!line || line.length < 4) continue;
      let p = line.slice(3).trim();
      const arrowIdx = p.indexOf(" -> ");
      if (arrowIdx !== -1) p = p.slice(arrowIdx + 4).trim();
      if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
      p = p.replace(/\\/g, "/");
      if (showPrefix && p.startsWith(showPrefix)) p = p.slice(showPrefix.length);
      if (p && p !== ".." && !p.startsWith("../")) files.push(p);
    }
    return {
      paths: [...new Set(files)],
      diffFallbackUsed: true,
      diffWarning: `git diff '${ref}' unavailable (${primaryErr}); fell back to git status.`,
    };
  }

  return {
    paths: [],
    diffFallbackUsed: true,
    diffWarning: `git diff '${ref}' unavailable (${primaryErr}); returning empty diff path list.`,
  };
}

function validateAndNormalizeInputPaths(absRoot, rootReal, rawPaths) {
  const seen = new Set();
  const normalized = [];
  for (const raw of rawPaths) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed || trimmed.includes("\0")) {
      throw new Error(`Invalid file path: ${JSON.stringify(raw)}`);
    }
    const candidate = isAbsolute(trimmed) ? trimmed : resolve(absRoot, trimmed);
    let canonFile;
    try {
      canonFile = assertPathWithinRoot(absRoot, candidate, trimmed, { allowEqual: false });
    } catch (err) {
      // The shared guard words its error for output files; these are input paths (--for, --diff).
      if (/escapes repository root/.test(String(err?.message))) throw new Error(`Path '${trimmed}' escapes the target repository root: ${candidate}`);
      throw err;
    }
    const relPosix = relative(rootReal, canonFile).replace(/\\/g, "/");
    if (!relPosix || relPosix === "." || relPosix === ".." || relPosix.startsWith("../")) {
      throw new Error(`Path escapes target repository root: ${trimmed}`);
    }
    if (!seen.has(relPosix)) {
      seen.add(relPosix);
      normalized.push(relPosix);
    }
  }
  return normalized;
}

function checkRuleApplicable(rule, meta, activeDomains, ctx) {
  const matchedDomains = meta.domains.filter((d) => activeDomains.has(d));
  if (matchedDomains.length === 0) return null;

  const req = meta.requiresContext || null;
  if (req) {
    if (req.rtl && !ctx.rtl) return null;
    if (req.semanticTokens && !ctx.hasSemanticTokens) return null;
    if (req.dsComponents && !ctx.hasDsComponents) return null;
    if (req.dsComponentsOrConfig && !ctx.hasDsComponents && !activeDomains.has("config") && !ctx.hasDeprecatedProps) return null;
    if (req.modeS && !ctx.modeS) return null;
    if (req.designMdOrDomain && !activeDomains.has("design-md") && !ctx.hasDesignMd) return null;
  }

  const reasons = [`domains: ${matchedDomains.join(", ")}`];
  if (req?.rtl) reasons.push("RTL/i18n context active");
  if (req?.dsComponents || req?.dsComponentsOrConfig) reasons.push("DS component context active");
  if (req?.semanticTokens) reasons.push("semantic tokens present");
  if (req?.modeS) reasons.push("Mode S / Storybook context");
  if (req?.designMdOrDomain) reasons.push("DESIGN.md contract active");

  return {
    id: rule.id,
    tier: rule.tier,
    defaultLevel: rule.defaultLevel,
    shortDescription: rule.shortDescription,
    help: rule.help,
    domains: matchedDomains,
    reason: reasons.join("; "),
  };
}

/**
 * Filter `RULE_CATALOG` to ONLY rules relevant to the supplied file paths (or git diff)
 * plus repository context (RTL/i18n, DS components, semantic tokens, DESIGN.md),
 * returning `dsaf-rules-for/1`.
 */
export function getRulesForPaths(targetPath = ".", opts = {}) {
  const snap = gatherRepoSnapshot(targetPath);
  const { absRoot, rootReal, recon, tokenDiscovery, cssProps, designMd, components, contextSignals } = snap;
  // Project custom rules (dsaf.config.json customRules) are listed like built-in rules. An unreadable config lists none:
  // `dsaf check` reports it with exit 2.
  const targetRules = resolveTargetRuleSet(absRoot, opts);

  const inputPaths = Array.isArray(opts.paths)
    ? opts.paths
    : typeof opts.paths === "string"
    ? opts.paths.split(",").map((s) => s.trim()).filter(Boolean)
    : [];

  let diffBase = null;
  let diffFallbackUsed = false;
  let diffWarning = null;
  let combinedRawPaths = [...inputPaths];

  if (opts.diffBase !== undefined && opts.diffBase !== null && String(opts.diffBase).trim() !== "") {
    diffBase = String(opts.diffBase).trim();
    const diffRes = resolveDiffChangedPaths(absRoot, diffBase, opts.diffText ?? null);
    diffFallbackUsed = diffRes.diffFallbackUsed;
    diffWarning = diffRes.diffWarning;
    combinedRawPaths = [...combinedRawPaths, ...diffRes.paths];
  }

  const normalizedPaths = validateAndNormalizeInputPaths(absRoot, rootReal, combinedRawPaths);
  const classifiedPaths = normalizedPaths.map((p) => classifyFilePath(p));
  const activeDomainsList = [...new Set(classifiedPaths.map((c) => c.domain))].sort();
  const activeDomains = new Set(activeDomainsList);

  // Detect file-level RTL signal on existing files in `paths` even if repo-level i18n wasn't configured
  let fileRtlDetected = false;
  for (const rel of normalizedPaths) {
    const content = safeReadTextWithinRoot(absRoot, rootReal, rel, 128_000);
    if (content && FILE_RTL_SIGNAL_RE.test(content)) {
      fileRtlDetected = true;
      break;
    }
  }

  const effectiveCtx = {
    ...contextSignals,
    rtl: contextSignals.rtl || fileRtlDetected,
  };

  const applicableRules = [];
  for (const { rule, meta } of targetRules) {
    if (!meta) continue;
    const entry = checkRuleApplicable(rule, meta, activeDomains, effectiveCtx);
    if (entry) applicableRules.push(entry);
  }

  applicableRules.sort(
    (a, b) => (TIER_ORDER[a.tier] ?? 9) - (TIER_ORDER[b.tier] ?? 9) || a.id.localeCompare(b.id, "en")
  );

  const tokenGuidanceBullets = [];
  if (cssProps.cssPrefixes.length > 0) {
    tokenGuidanceBullets.push(`Prefer existing CSS custom properties (${cssProps.cssPrefixes.slice(0, 8).join(", ")}) over literal colors or arbitrary spacing.`);
  } else if (designMd.present) {
    tokenGuidanceBullets.push("Bind colors, spacing, and radii to the semantic DESIGN.md contract rather than raw literals.");
  } else {
    tokenGuidanceBullets.push("Avoid hardcoded hex/rgb colors and off-grid px spacing (follow 4px/8px grid rhythm).");
  }
  if (effectiveCtx.hasSemanticTokens && effectiveCtx.tailwind) {
    tokenGuidanceBullets.push("Use semantic Tailwind token utilities rather than spectral palette classes or local dark:* overrides.");
  }
  if (effectiveCtx.rtl) {
    tokenGuidanceBullets.push("Use logical directional CSS/Tailwind properties (margin-inline, padding-inline, ms-/me-/ps-/pe-/start-/end-).");
  }

  const tokenGuidance = {
    hasSemanticTokens: effectiveCtx.hasSemanticTokens,
    tailwindTokensConfigured: Boolean(recon.stack?.hasTailwindTheme),
    cssPrefixes: cssProps.cssPrefixes,
    sampleVariables: cssProps.sampleVars,
    tokenFiles: tokenDiscovery.files,
    guidance: tokenGuidanceBullets,
  };

  const designMdConstraints = {
    present: designMd.present,
    file: designMd.file,
    name: designMd.name,
    hasDarkParity: designMd.colors.hasDarkParity,
    colors: designMd.colors.keys,
    typography: designMd.typography.keys,
    spacing: designMd.spacing.keys,
    rounded: designMd.rounded.keys,
    components: designMd.components.names,
    invariants: designMd.present
      ? [
          "Light/Dark parity (1:1 light and dark tokens, >= 4.5:1 text contrast, >= 3.0:1 UI contrast)",
          "Interactive state parity (-hover, -focus, -pressed, -disabled)",
          "prefers-reduced-motion media guard and zero transition: all",
          "Focus ring (:focus-visible) >= 3.0:1 contrast",
          "Logical directional properties for RTL safety",
        ]
      : [],
  };

  const byTier = summarizeRulesByTier(applicableRules);
  const totalCatalog = targetRules.length;

  return {
    schema: "dsaf-rules-for/1",
    version: DS_MANIFEST_VERSION,
    target: absRoot,
    paths: normalizedPaths,
    classifiedPaths,
    domains: activeDomainsList,
    repoContext: {
      mode: recon.recommendedMode,
      surfaceMode: recon.surfaceMode,
      rtl: effectiveCtx.rtl,
      dsComponents: effectiveCtx.hasDsComponents,
      componentSources: components.sources,
      semanticTokens: effectiveCtx.hasSemanticTokens,
      tailwind: effectiveCtx.tailwind,
      designMd: effectiveCtx.hasDesignMd,
      modeS: effectiveCtx.modeS,
    },
    applicableRules,
    tokenGuidance,
    designMdConstraints,
    summary: {
      pathCount: normalizedPaths.length,
      domainCount: activeDomainsList.length,
      applicableRuleCount: applicableRules.length,
      catalogTotalCount: totalCatalog,
      filteredOutCount: totalCatalog - applicableRules.length,
      byTier,
      rtlContext: effectiveCtx.rtl,
      dsComponentContext: effectiveCtx.hasDsComponents,
      diffBase,
      diffFallbackUsed,
      diffWarning,
    },
  };
}

export function renderDsManifestMarkdown(manifest) {
  const m = manifest;
  const lines = [
    `# DSAF Design System Manifest (v${m.version || DS_MANIFEST_VERSION})`,
    "",
    `- **Schema:** ${ciReport.formatMdCodeSpan(m.schema)}`,
    `- **Target:** ${ciReport.formatMdCodeSpan(m.target)}`,
    `- **Topology:** Mode ${ciReport.formatMdCodeSpan(m.topology.mode)} (${ciReport.escMdProseInline(m.topology.label)}) · Surface Mode: ${ciReport.formatMdCodeSpan(m.topology.surfaceMode)}`,
    `- **Frameworks:** ${m.topology.frameworks.length > 0 ? m.topology.frameworks.map((f) => ciReport.formatMdCodeSpan(f)).join(", ") : "_none detected_"}`,
    `- **DS Packages:** ${m.topology.designSystemPackages.length > 0 ? m.topology.designSystemPackages.map((p) => ciReport.formatMdCodeSpan(p)).join(", ") : "_none_"}`,
    "",
    "## Tokens",
    `- **Token Files (${m.tokens.count}):** ${m.tokens.files.length > 0 ? m.tokens.files.slice(0, 12).map((f) => ciReport.formatMdCodeSpan(f)).join(", ") : "_none_"}`,
    `- **CSS Custom Properties:** ${m.tokens.cssVarCount} (prefixes: ${m.tokens.cssPrefixes.length > 0 ? m.tokens.cssPrefixes.slice(0, 10).map((p) => ciReport.formatMdCodeSpan(p)).join(", ") : "_none_"})`,
    "",
    "## DESIGN.md",
    m.designMd.present
      ? `- **Present:** ${ciReport.formatMdCodeSpan(m.designMd.file)} (${ciReport.escMdProseInline(m.designMd.name || "unnamed")}, format ${ciReport.formatMdCodeSpan(m.designMd.format)}, colors: ${m.designMd.colors.count}, darkParity: ${m.designMd.colors.hasDarkParity}, components: ${m.designMd.components.count})`
      : "- **Present:** No",
    "",
    "## Components",
    `- **Discovered Files:** ${m.components.count} across ${m.components.zones.length} zone(s): ${m.components.zones.slice(0, 10).map((z) => ciReport.formatMdCodeSpan(z)).join(", ") || "_none_"}`,
    `- **Component Names:** ${m.components.names.slice(0, 20).map((n) => ciReport.formatMdCodeSpan(n)).join(", ") || "_none_"}`,
    "",
    "## Guardrails & Governance",
    `- **Guardrails Present:** ${m.guardrails.present ? "Yes" : "No"} | **Edit-Time Hooks:** ${m.guardrails.hookConfigured ? "Yes" : "No"} | **CI Gate:** ${m.guardrails.ciGateConfigured ? "Yes" : "No"}`,
    "",
    "## Active Rule Catalog Summary",
    `- **Total Rules:** ${m.activeRulesSummary.totalCatalogRules} (Floor: ${m.activeRulesSummary.byTier.floor}, Reflex: ${m.activeRulesSummary.byTier.reflex}, Finish: ${m.activeRulesSummary.byTier.finish})`,
    "",
  ];
  return lines.join("\n");
}

// dsaf/component-parity-gap: folders of a docs site, sandbox, playground or example app; their components are not the DS.
const PARITY_NON_DS_SEGMENT_RE = /\/(?:www|website|site|docs?|documentation|sandbox(?:es)?|playgrounds?|examples?|demos?|stories|storybook|e2e|templates?)\//i;
// Folders whose files are never DS components: test fixtures and mocks, internal helpers, hooks.
const PARITY_NOT_COMPONENT_SEGMENT_RE = /\/(?:__tests__|__mocks__|mocks?|__fixtures__|fixtures|tests?|internal|hooks|utils?|helpers?)\//i;
// Families judged per repository: DS package sources are ranked first, so app folders only fill what is left.
const PARITY_MAX_COMPONENTS = 200;
// An agent index: `llms.txt` / `llms-full.txt` as a file, or served by a framework route (`app/(llms)/llms.txt/route.ts`).
const LLMS_FILE_OR_ROUTE_RE = /(?:^|\/)llms(?:-full)?\.txt(?:\/route\.[cm]?[jt]sx?)?$/i;

/**
 * Audit 5-way Mode S component parity across Component / Story / Test / Docs / AI-Manifest
 * (`dsaf/component-parity-gap`, Reflex). Context-gated to Mode S unless `opts.force === true`.
 */
export function auditComponentParity(rootDir, opts = {}) {
  const absRoot = resolve(rootDir || ".");
  let rootReal;
  try {
    rootReal = (realpathSync.native || realpathSync)(absRoot);
  } catch {
    rootReal = absRoot;
  }
  const reconRes =
    opts.mode || opts.recon
      ? opts.recon || null
      : analyzeDirectory(
          absRoot,
          opts.precollectedFiles || opts.readText
            ? { precollectedFiles: opts.precollectedFiles, readText: opts.readText }
            : undefined
        );
  const mode = opts.mode || reconRes?.recommendedMode || "P";
  if (mode !== "S" && opts.force !== true) {
    return { applicable: false, mode, totalComponents: 0, fullParityCount: 0, components: [], findings: [], passed: true };
  }

  const PARITY_SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "coverage"]);
  const allFiles = [];
  if (Array.isArray(opts.precollectedFiles)) {
    for (const item of opts.precollectedFiles) {
      const rawAbs = typeof item === "string" ? resolve(absRoot, item) : item?.abs || item?.full;
      if (!rawAbs) continue;
      if (typeof item === "object" && item !== null && (item.isSymlink || item.isSym)) continue;
      const real = (typeof item === "object" && item?.real) || safeRealStrict(rawAbs);
      if (!real || !isWithinRootDir(rootReal, real)) continue;
      const relRaw = resolvePrecollectedRel(absRoot, rootReal, rawAbs, real);
      if (!relRaw) continue;
      const rel = relRaw.replace(/\\/g, "/");
      const segs = rel.split("/");
      if (segs.length > 9) continue;
      if (segs.slice(0, -1).some((s) => PARITY_SKIP_DIRS.has(s))) continue;
      try {
        if (!statSync(real).isFile()) continue;
      } catch {
        continue;
      }
      const realRelRaw = relFromRootPreservingCase(rootReal, real);
      if (!realRelRaw || realRelRaw === "." || realRelRaw === ".." || realRelRaw.startsWith(`..${sep}`) || isAbsolute(realRelRaw)) continue;
      const realRel = realRelRaw.replace(/\\/g, "/");
      if (normCmp(rel) !== normCmp(realRel)) continue;
      if (realRel.split("/").slice(0, -1).some((s) => PARITY_SKIP_DIRS.has(s))) continue;
      allFiles.push(rel);
    }
  } else {
    const walk = (dirAbs, depth = 0) => {
      if (depth > 8) return;
      let entries = [];
      try {
        entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
      } catch {
        return;
      }
      for (const ent of entries) {
        if (PARITY_SKIP_DIRS.has(ent.name)) continue;
        const full = join(dirAbs, ent.name);
        try {
          const real = (realpathSync.native || realpathSync)(full);
          if (!isWithinRootDir(rootReal, real)) continue;
        } catch {
          continue;
        }
        if (ent.isDirectory()) walk(full, depth + 1);
        else if (ent.isFile()) allFiles.push(relative(absRoot, full).replace(/\\/g, "/"));
      }
    };
    walk(absRoot);
  }

  // Candidates: component sources of the design system itself. Code Connect files (`X.figma.tsx`) and internal files
  // (`_X.tsx`) are not components; a docs site, sandbox or playground app (`apps/www/components/**`) is not the DS.
  const compCandidates = allFiles.filter(
    (rel) =>
      /\.(?:tsx|jsx|vue|svelte)$/i.test(rel) &&
      !/(?:\.stories\.|\.story\.|\.test\.|\.spec\.|\.figma\.|\.docs\.|\.examples?\.|^index\.|^_|^use[A-Z])/.test(basename(rel)) &&
      !PARITY_NOT_COMPONENT_SEGMENT_RE.test(`/${dirname(rel)}/`) &&
      /(?:^|\/)(?:components?|ui|primitives|packages\/[^/]+\/src)\//i.test(rel)
  );
  const isNonDsAppPath = (rel) => PARITY_NON_DS_SEGMENT_RE.test(`/${dirname(rel)}/`);
  const dsCandidates = compCandidates.filter((rel) => !isNonDsAppPath(rel));
  // DS package sources first (`packages/*/src`, root `src/`), so the cap below never spends itself on app code.
  const dsRank = (rel) => (/^(?:packages\/[^/]+\/src|src)\//i.test(rel) ? 0 : 1);
  const compFiles = (dsCandidates.length > 0 ? dsCandidates : compCandidates)
    .map((rel, i) => [rel, i])
    .sort((a, b) => dsRank(a[0]) - dsRank(b[0]) || a[1] - b[1])
    .map(([rel]) => rel);
  const storyFiles = allFiles.filter((rel) => /\.(?:stories|story)\.(?:[jt]sx?|mdx|svelte|vue)$/i.test(rel));
  const testFiles = allFiles.filter((rel) => /(?:\.(?:test|spec)\.(?:[cm]?[jt]sx?)$|__tests__\/)/i.test(rel));
  // Docs: a docs/ tree, MDX, DESIGN.md, or a per-component docs source (`X.docs.json`, Primer's components.json input).
  const docFiles = allFiles.filter((rel) => /(?:^docs\/|\.mdx$|DESIGN\.md$|\.docs\.json$)/i.test(rel));
  const hasLlms = allFiles.some((rel) => LLMS_FILE_OR_ROUTE_RE.test(rel));
  const hasManifest =
    isSafeRegularFileWithinRoot(absRoot, rootReal, ".dsaf/ds-manifest.json") ||
    isSafeRegularFileWithinRoot(absRoot, rootReal, "_ds_manifest.json");
  const designMdText = (() => {
    const rootReal = safeReal(absRoot);
    for (const cand of ["DESIGN.md", "design.md"]) {
      const designMdAbs = join(absRoot, cand);
      if (!existsSync(designMdAbs)) continue;
      let designReal;
      try {
        designReal = safeReal(designMdAbs);
        if (!isWithinRootDir(rootReal, designReal) || !statSync(designReal).isFile()) continue;
      } catch {
        continue;
      }
      if (typeof opts.readText === "function") {
        const cached = opts.readText(designReal, 2_000_000);
        if (cached === null) continue;
        if (cached !== undefined) {
          if (typeof cached === "string" && (cached.includes("\u0000") || cached.charCodeAt(0) === 0xfffd)) {
            const raw = safeReadTextWithinRoot(absRoot, rootReal, cand, 2_000_000);
            if (raw === null) continue;
            return raw;
          }
          return typeof cached === "string" ? cached.replace(/^\uFEFF/, "") : "";
        }
      }
      const raw = safeReadTextWithinRoot(absRoot, rootReal, cand, 2_000_000);
      if (raw !== null) return raw;
    }
    return "";
  })();

  const escRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const normStem = (name) =>
    String(name || "")
      .replace(/(?:\.(?:stories|story|test|spec|docs))?\.[^.]+$/i, "")
      .replace(/[-_.]+/g, "")
      .toLowerCase();
  const evidenceFor = (compName) => {
    const lowName = compName.toLowerCase();
    const stemKey = normStem(compName);
    const inDesignMd = new RegExp(`\\b${escRe(compName)}\\b`).test(designMdText);
    return {
      story: storyFiles.some((s) => {
        const b = basename(s).toLowerCase();
        return b.startsWith(`${lowName}.`) || normStem(b) === stemKey;
      }),
      test: testFiles.some((t) => {
        const b = basename(t).toLowerCase();
        return b.startsWith(`${lowName}.`) || normStem(b) === stemKey;
      }),
      docs: docFiles.some((d) => {
        const b = basename(d).toLowerCase();
        return b.startsWith(`${lowName}.`) || normStem(b) === stemKey;
      }) || inDesignMd,
      ownDocsJson: docFiles.some((d) => basename(d).toLowerCase() === `${lowName}.docs.json`),
      ai: hasLlms || hasManifest || inDesignMd,
    };
  };
  // Family: a compound sub-part or helper file is judged with the component it belongs to. `ActionList/Divider.tsx`
  // belongs to ActionList (the folder holds ActionList.tsx); `rich-text-editor-menu.tsx` belongs to the sibling
  // `rich-text-editor.tsx`. A file with its own story or own `X.docs.json` is a public component and is judged alone.
  const filesByDir = new Map();
  for (const rel of compCandidates) {
    const d = dirname(rel);
    if (!filesByDir.has(d)) filesByDir.set(d, []);
    filesByDir.get(d).push(basename(rel).replace(/\.[^.]+$/, ""));
  }
  const resolveFamily = (rel) => {
    const own = basename(rel).replace(/\.[^.]+$/, "");
    const dir = dirname(rel);
    const siblings = filesByDir.get(dir) || [];
    const ev = evidenceFor(own);
    if (ev.story || ev.ownDocsJson) return { name: own, familyDir: dir };
    // `KeybindingHint/components/Key.tsx`: the family folder is the one above a nested `components/` or `parts/`
    const isNestedSubdir = /^(?:components|parts)$/i.test(basename(dir)) && !/(?:^|\/)src$/.test(dirname(dir));
    const familyFolderDir = isNestedSubdir ? dirname(dir) : dir;
    const dirName = basename(familyFolderDir);
    if (dirName && dirName !== "." && dirName.toLowerCase() !== own.toLowerCase()) {
      // the folder is a component family: it holds `<Folder>.tsx`, or a story / docs source named after the folder
      const inFolder = (filesByDir.get(familyFolderDir) || []).find((n) => n.toLowerCase() === dirName.toLowerCase());
      if (inFolder) return { name: inFolder, familyDir: familyFolderDir };
      const parentDir = dirname(familyFolderDir);
      const inParent = (filesByDir.get(parentDir) || []).find((n) => n.toLowerCase() === dirName.toLowerCase());
      if (inParent) return { name: inParent, familyDir: parentDir };
      const dirEv = evidenceFor(dirName);
      if (dirEv.ownDocsJson || dirEv.story) return { name: dirName, familyDir: familyFolderDir };
    }
    const low = own.toLowerCase();
    const parent = siblings
      .filter((n) => n.length < own.length && (low.startsWith(`${n.toLowerCase()}-`) || (/^[A-Z]/.test(n) && own.startsWith(n) && /^[A-Z]/.test(own.slice(n.length)))))
      .sort((a, b) => b.length - a.length)[0];
    return { name: parent || own, familyDir: dir };
  };

  const components = [];
  const findings = [];
  const seenFamilies = new Set();
  for (const cf of compFiles) {
    if (components.length >= PARITY_MAX_COMPONENTS) break;
    const { name: compName, familyDir } = resolveFamily(cf);
    if (!compName || compName.toLowerCase() === "index") continue;
    const familyKey = `${normCmp(familyDir)}\0${compName.toLowerCase()}`;
    if (seenFamilies.has(familyKey)) continue;
    seenFamilies.add(familyKey);
    const ev = evidenceFor(compName);
    const hasStory = ev.story;
    const hasTest = ev.test;
    const hasDocs = ev.docs;
    const hasAi = ev.ai;

    const missing = [];
    if (!hasStory) missing.push("story");
    if (!hasTest) missing.push("test");
    if (!hasDocs) missing.push("docs");
    if (!hasAi) missing.push("ai-manifest");
    const mainFile =
      compFiles.find(
        (f) => dirname(f) === familyDir && basename(f).replace(/\.[^.]+$/, "").toLowerCase() === compName.toLowerCase()
      ) || cf;
    components.push({
      name: compName,
      file: mainFile,
      parity: { component: true, story: hasStory, test: hasTest, docs: hasDocs, aiManifest: hasAi },
      missing,
    });
    if (missing.length > 0) {
      findings.push({
        ruleId: "dsaf/component-parity-gap",
        tier: "reflex",
        severity: "warning",
        file: mainFile,
        line: 1,
        component: compName,
        missing,
        message: `Component '${compName}' has incomplete 5-way parity (missing: ${missing.join(", ")}).`,
      });
    }
  }

  return {
    applicable: components.length > 0,
    mode,
    totalComponents: components.length,
    fullParityCount: components.filter((c) => c.missing.length === 0).length,
    components,
    findings,
    passed: true,
    allPassed: findings.length === 0,
  };
}

/**
 * Audit bilingual / locale dictionary key parity (`dsaf/bilingual-parity-gap`, Finish).
 */
export function auditBilingualParity(rootDir, _opts = {}) {
  const absRoot = resolve(rootDir || ".");
  let rootReal;
  try {
    rootReal = (realpathSync.native || realpathSync)(absRoot);
  } catch {
    rootReal = absRoot;
  }

  const localeDirs = ["locales", "i18n", "src/locales", "src/i18n"].map((d) => join(absRoot, d)).filter((d) => existsSync(d));
  const localeMap = new Map();
  const flattenKeys = (obj, prefix = "", out = new Set(), depth = 0) => {
    if (depth > 32 || !obj || typeof obj !== "object" || Array.isArray(obj)) return out;
    for (const [k, v] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === "object" && !Array.isArray(v)) flattenKeys(v, next, out, depth + 1);
      else out.add(next);
    }
    return out;
  };

  for (const dirAbs of localeDirs) {
    try {
      const dirReal = (realpathSync.native || realpathSync)(dirAbs);
      if (!isWithinRootDir(rootReal, dirReal) || !statSync(dirAbs).isDirectory()) continue;
      const readLocaleJsonIfSafe = (fp) => {
        try {
          const lst = lstatSync(fp);
          if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 5_000_000) return null;
          const fpReal = (realpathSync.native || realpathSync)(fp);
          if (!isWithinRootDir(rootReal, fpReal)) return null;
          const decoded = decodeSourceBytes(readFileSync(fpReal));
          if (typeof decoded !== "string") return null;
          return JSON.parse(decoded.replace(/^\uFEFF/, ""));
        } catch {
          return null;
        }
      };
      for (const ent of readdirSync(dirAbs, { withFileTypes: true })) {
        if (ent.isFile() && ent.name.endsWith(".json")) {
          const fp = join(dirAbs, ent.name);
          const parsed = readLocaleJsonIfSafe(fp);
          if (!parsed) continue;
          const loc = ent.name.replace(/\.json$/i, "");
          const keys = flattenKeys(parsed);
          const existing = localeMap.get(loc) || { file: relative(absRoot, fp).replace(/\\/g, "/"), keys: new Set() };
          for (const k of keys) existing.keys.add(k);
          localeMap.set(loc, existing);
        } else if (ent.isDirectory()) {
          const subDir = join(dirAbs, ent.name);
          const subLst = lstatSync(subDir);
          if (subLst.isSymbolicLink() || !subLst.isDirectory()) continue;
          const subReal = (realpathSync.native || realpathSync)(subDir);
          if (!isWithinRootDir(rootReal, subReal)) continue;
          const existing = localeMap.get(ent.name) || { file: relative(absRoot, subDir).replace(/\\/g, "/"), keys: new Set() };
          for (const sf of readdirSync(subReal)) {
            if (!sf.endsWith(".json")) continue;
            const fp = join(subReal, sf);
            const parsed = readLocaleJsonIfSafe(fp);
            if (!parsed) continue;
            const ns = sf.replace(/\.json$/i, "");
            const keys = flattenKeys(parsed, ns);
            for (const k of keys) existing.keys.add(k);
          }
          if (existing.keys.size > 0) localeMap.set(ent.name, existing);
        }
      }
    } catch {}
  }

  if (localeMap.size < 2) {
    return { applicable: false, locales: [...localeMap.keys()], missingKeys: {}, findings: [], passed: true };
  }

  const allKeys = new Set();
  for (const entry of localeMap.values()) {
    for (const k of entry.keys) allKeys.add(k);
  }
  const missingKeys = Object.create(null);
  const findings = [];
  for (const [loc, entry] of localeMap.entries()) {
    const missing = [...allKeys].filter((k) => !entry.keys.has(k)).sort();
    if (missing.length > 0) {
      missingKeys[loc] = missing;
      findings.push({
        ruleId: "dsaf/bilingual-parity-gap",
        tier: "finish",
        severity: "note",
        file: entry.file,
        line: 1,
        locale: loc,
        missingCount: missing.length,
        message: `Locale '${loc}' is missing ${missing.length} translation key(s): ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? "..." : ""}.`,
      });
    }
  }

  return {
    applicable: true,
    locales: [...localeMap.keys()].sort(),
    totalKeys: allKeys.size,
    missingKeys,
    findings,
    passed: true,
    allPassed: findings.length === 0,
  };
}

/**
 * An `llms.txt` served by a framework route handler (Next.js `app/(llms)/llms.txt/route.ts`): a directory named
 * `llms.txt` holding `route.{ts,js}`. Bounded walk (depth 8), skipping dependency and build folders.
 */
function findLlmsRoute(absRoot, rootReal, precollectedFiles) {
  const routeRe = /(?:^|\/)llms(?:-full)?\.txt\/route\.[cm]?[jt]sx?$/i;
  if (Array.isArray(precollectedFiles)) {
    for (const item of precollectedFiles) {
      const rawAbs = typeof item === "string" ? resolve(absRoot, item) : item?.abs || item?.full;
      if (!rawAbs) continue;
      const real = (typeof item === "object" && item?.real) || safeRealStrict(rawAbs);
      if (!real || !isWithinRootDir(rootReal, real)) continue;
      const relRaw = resolvePrecollectedRel(absRoot, rootReal, rawAbs, real);
      const rel = relRaw ? relRaw.replace(/\\/g, "/") : "";
      const realRelRaw = relFromRootPreservingCase(rootReal, real);
      const realRel = realRelRaw ? realRelRaw.replace(/\\/g, "/") : "";
      if (
        rel &&
        rel !== "." &&
        rel !== ".." &&
        !rel.startsWith("../") &&
        !isAbsolute(rel) &&
        !/(?:^|\/)node_modules\//.test(rel) &&
        !/(?:^|\/)node_modules\//.test(realRel) &&
        routeRe.test(rel) &&
        isSafeRegularFileWithinRoot(absRoot, rootReal, rel)
      ) {
        return rel;
      }
    }
    return null;
  }
  const skip = new Set([".git", "node_modules", "dist", "build", "coverage", ".next", "out"]);
  const walk = (dirAbs, depth) => {
    if (depth > 8) return null;
    const dirReal = safeRealStrict(dirAbs);
    if (!dirReal || !isWithinRootDir(rootReal, dirReal)) return null;
    let entries = [];
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
    } catch {
      return null;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.isSymbolicLink() || skip.has(ent.name)) continue;
      const full = join(dirAbs, ent.name);
      if (/^llms(?:-full)?\.txt$/i.test(ent.name)) {
        const route = ["route.ts", "route.js", "route.mts", "route.mjs", "route.tsx", "route.jsx"].find((f) =>
          isSafeRegularFileWithinRoot(absRoot, rootReal, join(full, f))
        );
        if (route) return relative(absRoot, join(full, route)).replace(/\\/g, "/");
      }
      const hit = walk(full, depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  return walk(absRoot, 0);
}

/**
 * Check for `llms.txt` agent documentation entrypoint in Mode S (`dsaf/llms-txt-missing`, Finish).
 */
export function checkLlmsTxt(rootDir, opts = {}) {
  const absRoot = resolve(rootDir || ".");
  const rootReal = safeRealStrict(absRoot) || absRoot;
  const reconRes =
    opts.mode || opts.recon
      ? opts.recon || null
      : analyzeDirectory(
          absRoot,
          opts.precollectedFiles || opts.readText
            ? { precollectedFiles: opts.precollectedFiles, readText: opts.readText }
            : undefined
        );
  const mode = opts.mode || reconRes?.recommendedMode || "P";
  const candidates = ["llms.txt", "public/llms.txt", "docs/llms.txt"];
  const fileHit = candidates.find((rel) => isSafeRegularFileWithinRoot(absRoot, rootReal, rel)) || null;

  if (mode !== "S" && opts.force !== true) {
    return { applicable: false, mode, present: Boolean(fileHit), path: fileHit, findings: [], passed: true };
  }
  const foundPath = fileHit || findLlmsRoute(absRoot, rootReal, opts.precollectedFiles);
  const findings = [];
  if (!foundPath) {
    findings.push({
      ruleId: "dsaf/llms-txt-missing",
      tier: "finish",
      severity: "note",
      file: "llms.txt",
      line: 1,
      message: "Mode S repository lacks `llms.txt` (or `docs/llms.txt`) for coding agents; generate with `dsaf guardrails --llms-txt`.",
    });
  }
  return {
    applicable: true,
    mode,
    present: Boolean(foundPath),
    path: foundPath,
    findings,
    passed: true,
    allPassed: Boolean(foundPath),
  };
}

export function renderRulesForMarkdown(result) {
  const r = result;
  const lines = [
    `# DSAF Concern-Routed Rules (v${r.version || DS_MANIFEST_VERSION})`,
    "",
    `- **Schema:** ${ciReport.formatMdCodeSpan(r.schema)}`,
    `- **Target:** ${ciReport.formatMdCodeSpan(r.target)}`,
    `- **Paths (${r.summary.pathCount}):** ${r.paths.length > 0 ? r.paths.map((p) => ciReport.formatMdCodeSpan(p)).join(", ") : "_none_"}`,
    `- **Classified Domains:** ${r.domains.length > 0 ? r.domains.map((d) => ciReport.formatMdCodeSpan(d)).join(", ") : "_none_"}`,
    `- **Repo Context:** Mode ${ciReport.formatMdCodeSpan(r.repoContext.mode)} · Surface ${ciReport.formatMdCodeSpan(r.repoContext.surfaceMode)} · RTL=${r.repoContext.rtl} · DS=${r.repoContext.dsComponents} · SemanticTokens=${r.repoContext.semanticTokens}`,
    `- **Rules Matched:** ${r.summary.applicableRuleCount} / ${r.summary.catalogTotalCount} (Floor: ${r.summary.byTier.floor}, Reflex: ${r.summary.byTier.reflex}, Finish: ${r.summary.byTier.finish})`,
    "",
  ];
  if (r.summary.diffWarning) {
    lines.push(`> **Diff Note:** ${ciReport.escMdProseInline(r.summary.diffWarning)}`, "");
  }

  lines.push("## Applicable Rules", "");
  if (r.applicableRules.length === 0) {
    lines.push("_No applicable rules for empty path set._", "");
  } else {
    lines.push("| Tier | Rule ID | Summary | Guidance |", "|---|---|---|---|");
    for (const rule of r.applicableRules) {
      lines.push(
        `| ${ciReport.escMdProseCell(rule.tier.toUpperCase())} | ${ciReport.formatMdCodeSpan(rule.id, true)} | ${ciReport.escMdProseCell(rule.shortDescription)} | ${ciReport.escMdProseCell(rule.help)} |`
      );
    }
    lines.push("");
  }

  lines.push("## Token Guidance", "");
  if (r.tokenGuidance.cssPrefixes.length > 0) {
    lines.push(`- **Prefixes:** ${r.tokenGuidance.cssPrefixes.slice(0, 12).map((p) => ciReport.formatMdCodeSpan(p)).join(", ")}`);
  }
  if (r.tokenGuidance.sampleVariables.length > 0) {
    lines.push(`- **Sample Vars:** ${r.tokenGuidance.sampleVariables.slice(0, 15).map((v) => ciReport.formatMdCodeSpan(`var(${v})`)).join(", ")}`);
  }
  for (const g of r.tokenGuidance.guidance) {
    lines.push(`- ${ciReport.escMdProseInline(g)}`);
  }
  lines.push("");

  if (r.designMdConstraints.present) {
    lines.push("## DESIGN.md Constraints", "");
    lines.push(`- **Contract:** ${ciReport.formatMdCodeSpan(r.designMdConstraints.file)} (${ciReport.escMdProseInline(r.designMdConstraints.name || "DS")}) · Dark Parity: ${r.designMdConstraints.hasDarkParity}`);
    for (const inv of r.designMdConstraints.invariants) {
      lines.push(`- ${ciReport.escMdProseInline(inv)}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

function formatDenseFallback(payload, repoRoot = null) {
  if (!payload || typeof payload !== "object") return `${String(payload)}\n`;
  const targetBadge = payload.target && repoRoot && resolve(String(payload.target)) === resolve(String(repoRoot)) ? basename(resolve(String(payload.target))) || "." : payload.target;
  if (payload.schema === "dsaf-ds-manifest/1") {
    const m = payload;
    const lines = [
      `DSAF_DS_MANIFEST v${m.version} schema=${m.schema} mode=${m.topology.mode} surface=${m.topology.surfaceMode} maturity=${m.topology.maturity}${targetBadge ? ` target=${targetBadge}` : ""}`,
      `TOPOLOGY fw=[${m.topology.frameworks.join(",")}] ds=[${m.topology.designSystemPackages.join(",")}] shadcn=${m.topology.hasShadcnMarkers} twTheme=${m.topology.hasTailwindTheme} dtcg=${m.topology.hasDtcgTokens}`,
      `TOKENS count=${m.tokens.count} cssVars=${m.tokens.cssVarCount} prefixes=[${m.tokens.cssPrefixes.join(",")}] files=[${m.tokens.files.slice(0, 12).join(",")}] sample=[${m.tokens.sampleVars.slice(0, 12).join(",")}]`,
      `DESIGN_MD present=${m.designMd.present} name=${JSON.stringify(m.designMd.name)} dark=${m.designMd.colors.hasDarkParity} colors=${m.designMd.colors.count} comps=[${m.designMd.components.names.slice(0, 12).join(",")}]`,
      `COMPONENTS count=${m.components.count} zones=[${m.components.zones.slice(0, 10).join(",")}] names=[${m.components.names.slice(0, 20).join(",")}]`,
      `GUARDRAILS present=${m.guardrails.present} hook=${m.guardrails.hookConfigured} ci=${m.guardrails.ciGateConfigured} files=[${m.guardrails.files.join(",")}]`,
      `RULES total=${m.activeRulesSummary.totalCatalogRules} F=${m.activeRulesSummary.byTier.floor} R=${m.activeRulesSummary.byTier.reflex} N=${m.activeRulesSummary.byTier.finish} rtl=${m.activeRulesSummary.contextSignals.rtl} dsCtx=${m.activeRulesSummary.contextSignals.hasDsComponents}`,
    ];
    return lines.join("\n") + "\n";
  }

  if (payload.schema === "dsaf-rules-for/1") {
    const r = payload;
    const lines = [
      `DSAF_RULES_FOR v${r.version} schema=${r.schema} paths=${r.summary.pathCount} domains=[${r.domains.join(",")}] rules=${r.summary.applicableRuleCount}/${r.summary.catalogTotalCount} F=${r.summary.byTier.floor} R=${r.summary.byTier.reflex} N=${r.summary.byTier.finish}`,
      `FILES ${r.classifiedPaths.map((c) => `${c.path}:${c.domain}`).join(",") || "(none)"}`,
      `CONTEXT mode=${r.repoContext.mode} surface=${r.repoContext.surfaceMode} rtl=${r.repoContext.rtl} ds=${r.repoContext.dsComponents} semTok=${r.repoContext.semanticTokens} designMd=${r.repoContext.designMd}`,
      `TOKENS prefixes=[${r.tokenGuidance.cssPrefixes.join(",")}] vars=[${r.tokenGuidance.sampleVariables.slice(0, 12).join(",")}]`,
    ];
    if (r.designMdConstraints.present) {
      lines.push(
        `DESIGN_MD file=${r.designMdConstraints.file} dark=${r.designMdConstraints.hasDarkParity} colors=${r.designMdConstraints.colors.length} spacing=[${r.designMdConstraints.spacing.join(",")}] rounded=[${r.designMdConstraints.rounded.join(",")}]`
      );
    }
    for (const rule of r.applicableRules) {
      lines.push(`[${rule.tier.toUpperCase()}] ${rule.id} | ${rule.shortDescription} -> ${rule.help}`);
    }
    return lines.join("\n") + "\n";
  }

  return JSON.stringify(payload) + "\n";
}

function formatOutputPayload(payload, format, repoRoot = null) {
  if (format === "json") {
    return JSON.stringify(payload, null, 2) + "\n";
  }
  if (format === "dense") {
    if (typeof ciReport.formatDenseOutput === "function") {
      return ciReport.formatDenseOutput(payload, repoRoot ? { repoRoot } : undefined);
    }
    return formatDenseFallback(payload, repoRoot);
  }
  return payload.schema === "dsaf-rules-for/1"
    ? renderRulesForMarkdown(payload)
    : renderDsManifestMarkdown(payload);
}

function printHelp() {
  console.log(cliUsage(`DSAF v${DS_MANIFEST_VERSION} — DS Machine Manifest & Concern-Routed Rules

Usage:
  node skill/scripts/ds-manifest.mjs [target] [--json] [--format dense|json|markdown] [--out <file>]
  node skill/scripts/ds-manifest.mjs --mode rules [--for <p1,p2>] [--diff <baseRef>] [--target <dir>] [--json] [--format dense|json|markdown] [--out <file>]
  node skill/scripts/ds-manifest.mjs --for <p1,p2> [--target <dir>] [--json] [--format dense|json|markdown] [--out <file>]
  node skill/scripts/ds-manifest.mjs --diff <baseRef> [--target <dir>] [--json] [--format dense|json|markdown] [--out <file>]
  node skill/scripts/ds-manifest.mjs --self-test | --help

Options:
  --for <paths>      Comma-separated (or repeated) file paths to route rules for (combinable with --diff)
  --diff <baseRef>   Git base ref (e.g. HEAD~1, main) to extract changed files (defaults to HEAD in rules mode; combinable with --for)
  --target <dir>     Target workspace directory (defaults to positional target or '.')
  --mode <mode>      Explicit mode: 'manifest' or 'rules'
  --format <fmt>     Output format: markdown | json | dense
  --json             Alias for --format json
  --out <file>       Write output cleanly to file
  --self-test        Run deterministic unit tests
  -h, --help         Show this help`));
}

// The self-test suite lives in ds-manifest-selftest.mjs and is loaded only for --self-test, so normal ds-manifest runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./ds-manifest-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("ds-manifest-selftest.mjs")) throw err;
    console.error("ERROR: dsaf ds-manifest --self-test needs ds-manifest-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    DS_MANIFEST_MODULE_URL: import.meta.url,
    auditBilingualParity,
    auditComponentParity,
    buildDsManifest,
    checkLlmsTxt,
    classifyFilePath,
    collectSafeRepoFiles,
    DS_MANIFEST_VERSION,
    formatOutputPayload,
    getRulesForPaths,
    renderDsManifestMarkdown,
    renderRulesForMarkdown,
    RULE_CATALOG,
    RULE_DOMAIN_META,
    safeReadTextWithinRoot,
    safeReal,
  });
}

function assertStringOption(val, flagName) {
  if (typeof val !== "string") {
    throw new Error(`Option '${flagName}' requires a string value.`);
  }
  const trimmed = val.trim();
  if (!trimmed || trimmed.startsWith("--") || trimmed === "-h") {
    throw new Error(`Invalid value '${val}' for '${flagName}'.`);
  }
  return trimmed;
}

function main() {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        for: { type: "string", multiple: true },
        diff: { type: "string" },
        target: { type: "string" },
        mode: { type: "string" },
        format: { type: "string" },
        json: { type: "boolean", default: false },
        out: { type: "string" },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }

  if (values.help) {
    printHelp();
    process.exit(0);
  }
  if (values["self-test"]) {
    // Asynchronous only because the suite file is imported on demand; main() stays synchronous (no top-level await).
    runSelfTest().then((code) => process.exit(code), (err) => process.nextTick(() => { throw err; }));
    return;
  }

  try {
    if (values.json && values.format !== undefined) {
      throw new Error("Conflicting output flags (--json and --format). Choose only one.");
    }
    const cleanFormat = values.format !== undefined ? assertStringOption(values.format, "--format").toLowerCase() : null;
    if (cleanFormat !== null && !["markdown", "md", "json", "dense"].includes(cleanFormat)) {
      throw new Error(`Unsupported --format '${values.format}'. Expected markdown|json|dense.`);
    }
    const format = values.json ? "json" : cleanFormat === "md" ? "markdown" : cleanFormat || "markdown";

    const cleanMode = values.mode !== undefined ? assertStringOption(values.mode, "--mode").toLowerCase() : null;
    if (cleanMode !== null && cleanMode !== "manifest" && cleanMode !== "rules") {
      throw new Error(`Unsupported --mode '${values.mode}'. Expected manifest|rules.`);
    }

    const forPaths = [];
    if (Array.isArray(values.for)) {
      for (const rawFor of values.for) {
        const cleanFor = assertStringOption(rawFor, "--for");
        for (const seg of cleanFor.split(",")) {
          const item = seg.trim();
          if (!item) throw new Error("Empty entry inside --for path list.");
          forPaths.push(item);
        }
      }
    }

    const diffBase = values.diff !== undefined ? assertStringOption(values.diff, "--diff") : null;
    const explicitTarget = values.target !== undefined ? assertStringOption(values.target, "--target") : null;
    const outPath = values.out !== undefined ? assertStringOption(values.out, "--out") : null;

    const isRulesMode = cleanMode === "rules" || forPaths.length > 0 || diffBase !== null;

    let targetDir = explicitTarget || ".";
    if (positionals.length > 0) {
      if (isRulesMode && forPaths.length === 0 && diffBase === null) {
        if (positionals.length === 1 && !explicitTarget) {
          const singlePos = assertStringOption(positionals[0], "<path>");
          if (existsSync(resolve(singlePos)) && statSync(resolve(singlePos)).isDirectory()) {
            targetDir = singlePos;
          } else {
            forPaths.push(singlePos);
          }
        } else {
          for (const p of positionals) {
            forPaths.push(assertStringOption(p, "<path>"));
          }
        }
      } else if (!explicitTarget && positionals.length === 1) {
        targetDir = assertStringOption(positionals[0], "<target>");
      } else {
        throw new Error(`Unexpected positional argument '${positionals[0]}'.`);
      }
    }

    if (outPath) {
      assertWritableOutputFile(outPath, "--out", { rootDir: resolve(targetDir) });
    }

    let payload;
    if (isRulesMode) {
      const effectiveDiffBase = forPaths.length === 0 && diffBase === null ? "HEAD" : diffBase;
      payload = getRulesForPaths(targetDir, { paths: forPaths, diffBase: effectiveDiffBase });
    } else {
      payload = buildDsManifest(targetDir);
    }

    const rendered = formatOutputPayload(payload, format, resolve(targetDir));
    if (outPath) {
      writeValidatedOutputFile(outPath, rendered, { label: "--out", rootDir: resolve(targetDir) });
    }
    process.stdout.write(rendered);
    process.exit(0);
  } catch (err) {
    console.error(`Error: ${safeErr(err)}`);
    process.exit(errorExitCode(err));
  }
}

if (isDirectCliEntry(import.meta.url)) main();
