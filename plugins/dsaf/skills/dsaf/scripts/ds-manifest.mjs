#!/usr/bin/env node
/**
 * DSAF — Design System Machine Manifest (`ds-manifest`) & Concern-Routed Rules (`rules --for`).
 * Tier 0 strictly Read-Only, non-scoring machine contract summarizing topology, tokens,
 * DESIGN.md, components, guardrails, and file-domain + repo-context filtered RULE_CATALOG guidance.
 * Zero external runtime dependencies.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseDesignMd } from "./audit-design-md.mjs";
import * as ciReport from "./ci-report.mjs";
import { extractChangedFiles } from "./classify-visual-diff.mjs";
import { discoverRepoHookContext } from "./dsaf-hook.mjs";
import { analyzeDirectory, hasDesignTokenEvidence } from "./recon.mjs";
import { MODULE_RULES, attachCustomCatalog, domainEntryOf, mergeModuleEntries } from "./rule-registry.mjs";
import { loadConfig } from "./config.mjs";
import { syncCustomRules } from "./custom-rules.mjs";
import { RULE_CONTEXT_FLAGS, RULE_DOMAINS } from "./rule-api.mjs";
import { safeErr } from "./term-safe.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";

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
  "dsaf/dtcg-invalid-color": { domains: ["tokens"] },
  "dsaf/dtcg-invalid-dimension": { domains: ["tokens"] },
  "dsaf/dtcg-type-mismatch": { domains: ["tokens"] },
  "dsaf/dtcg-missing-type": { domains: ["tokens"] },
  "dsaf/dtcg-legacy-key": { domains: ["tokens"] },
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

function normCmp(p) {
  return process.platform === "darwin" || process.platform === "win32" ? String(p).toLowerCase() : String(p);
}

function isWithinRootDir(rootReal, candReal) {
  const rel = relative(normCmp(rootReal), normCmp(candReal));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function safeReadTextWithinRoot(rootAbs, rootReal, relOrAbs, maxBytes = 250_000) {
  try {
    const abs = isAbsolute(relOrAbs) ? relOrAbs : join(rootAbs, relOrAbs);
    if (!existsSync(abs)) return null;
    const real = safeReal(abs);
    if (!isWithinRootDir(rootReal, real)) return null;
    const st = statSync(real);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(real, "utf8");
  } catch {
    return null;
  }
}

function safeReadJsonWithinRoot(rootAbs, rootReal, relOrAbs) {
  const txt = safeReadTextWithinRoot(rootAbs, rootReal, relOrAbs);
  if (!txt) return null;
  try {
    return JSON.parse(txt);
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
      /(^|\/)(?:design[-_]?)?(?:tokens?|themes?|variables|palette)[^/]*\.(?:css|scss|sass|less)$/i.test(r) ||
      (isThemeOrTokenRootDir && /^[^/]+\.(?:css|scss|sass|less)$/i.test(r)) ||
      /(^|\/)(?:theme|themes|tokens|design-tokens)\/[^/]+\.(?:css|scss|sass|less)$/i.test(r)
    );
  });

  const styleFiles = relFiles.filter((r) => !TEST_OR_FIXTURE_RE.test(r) && /\.(?:css|scss|sass|less)$/i.test(r));
  const files = [...new Set([...dtcgFiles, ...otherTokenJsonFiles, ...cssTokenFiles])].sort();

  return { files, dtcgFiles, otherTokenJsonFiles, cssTokenFiles, styleFiles };
}

function extractCssCustomProperties(absRoot, rootReal, cssTokenFiles, styleFiles) {
  const ordered = [
    ...cssTokenFiles,
    ...styleFiles.filter((r) => /(^|\/)(?:index|globals|app|main|styles|tokens?)\.(?:css|scss|sass|less)$/i.test(r)),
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
      /(^|\/)(?:design[-_]?)?(?:tokens?|themes?|variables|palette)[^/]*\.(?:css|scss|sass|less)$/i.test(lowerNorm) ||
      /(^|\/)(?:tokens|design-tokens|theme|themes)\/[^/]+\.(?:css|scss|sass|less)$/i.test(lowerNorm);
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

/**
 * Build a fast, strictly Tier 0 Read-Only, non-scoring machine manifest (`dsaf-ds-manifest/1`)
 * summarizing a target repository's topology, tokens, DESIGN.md, components, guardrails, and rules.
 */
export function buildDsManifest(targetPath = ".", _opts = {}) {
  const snap = gatherRepoSnapshot(targetPath);
  const { absRoot, recon, tokenDiscovery, cssProps, designMd, components, guardrails, contextSignals } = snap;

  const catalogEntries = Object.values(RULE_CATALOG);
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
    generated: new Date(process.env.SOURCE_DATE_EPOCH ? Number(process.env.SOURCE_DATE_EPOCH) * 1000 : Date.now()).toISOString(),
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
    ["diff", "--relative", "--name-only", "--diff-filter=ACMRTUXB", ref, "--", "."],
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
    ["diff-tree", "--relative", "--root", "--no-commit-id", "--name-only", "-r", "HEAD", "--", "."],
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
  const statusRes = runSafeGit(absRoot, ["status", "--porcelain", "-uall", "--", "."], { maxBuffer: 10 * 1024 * 1024 });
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
    const canonFile = assertPathWithinRoot(absRoot, candidate, trimmed, { allowEqual: false });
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
  let customCfg = opts.config;
  if (customCfg === undefined) {
    try {
      customCfg = loadConfig(absRoot);
    } catch {
      customCfg = null;
    }
  }
  syncCustomRules(customCfg);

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
  for (const rule of Object.values(RULE_CATALOG)) {
    const meta = Object.hasOwn(RULE_DOMAIN_META, rule.id) ? RULE_DOMAIN_META[rule.id] : null;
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
  const totalCatalog = Object.keys(RULE_CATALOG).length;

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
      const abs = typeof item === "string" ? resolve(absRoot, item) : item?.abs || item?.full;
      if (!abs) continue;
      const relRaw = relative(absRoot, abs);
      if (!relRaw || relRaw === "." || relRaw === ".." || relRaw.startsWith(`..${sep}`) || isAbsolute(relRaw)) continue;
      const rel = relRaw.replace(/\\/g, "/");
      const segs = rel.split("/");
      if (segs.length > 9) continue;
      if (segs.slice(0, -1).some((s) => PARITY_SKIP_DIRS.has(s))) continue;
      const real = (typeof item === "object" && item?.real) || safeReal(abs);
      if (!isWithinRootDir(rootReal, real)) continue;
      const realRel = relative(rootReal, real).replace(/\\/g, "/");
      if (realRel.split("/").slice(0, -1).some((s) => PARITY_SKIP_DIRS.has(s))) continue;
      allFiles.push(rel);
    }
  } else {
    const walk = (dirAbs, depth = 0) => {
      if (depth > 8) return;
      let entries = [];
      try {
        entries = readdirSync(dirAbs, { withFileTypes: true });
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

  const compFiles = allFiles.filter(
    (rel) =>
      /\.(?:tsx|jsx|vue|svelte)$/i.test(rel) &&
      !/(?:\.stories\.|\.test\.|\.spec\.|__tests__\/|^index\.)/i.test(basename(rel)) &&
      /(?:^|\/)(?:components?|ui|primitives|packages\/[^/]+\/src)\//i.test(rel)
  );
  const storyFiles = allFiles.filter((rel) => /\.stories\.(?:[jt]sx?|mdx)$/i.test(rel));
  const testFiles = allFiles.filter((rel) => /(?:\.(?:test|spec)\.(?:[cm]?[jt]sx?)$|__tests__\/)/i.test(rel));
  const docFiles = allFiles.filter((rel) => /(?:^docs\/|\.mdx$|DESIGN\.md$)/i.test(rel));
  const hasLlms = allFiles.some((rel) => /(?:^|\/)llms\.txt$/i.test(rel));
  const hasManifest = existsSync(join(absRoot, ".dsaf/ds-manifest.json")) || existsSync(join(absRoot, "_ds_manifest.json"));
  const designMdAbs = join(absRoot, "DESIGN.md");
  const designMdText = (() => {
    if (!existsSync(designMdAbs)) return "";
    const rootReal = safeReal(absRoot);
    const designReal = safeReal(designMdAbs);
    if (!isWithinRootDir(rootReal, designReal)) return "";
    if (typeof opts.readText === "function") {
      const cached = opts.readText(designReal, 2_000_000);
      if (cached !== undefined) return cached ?? "";
    }
    return safeReadTextWithinRoot(absRoot, rootReal, "DESIGN.md", 2_000_000) || "";
  })();

  const components = [];
  const findings = [];
  for (const cf of compFiles.slice(0, 120)) {
    const compName = basename(cf).replace(/\.[^.]+$/, "");
    if (!compName || compName.toLowerCase() === "index") continue;
    const lowName = compName.toLowerCase();
    const hasStory = storyFiles.some((s) => basename(s).toLowerCase().startsWith(`${lowName}.`));
    const hasTest = testFiles.some((t) => basename(t).toLowerCase().includes(lowName));
    const hasDocs =
      docFiles.some((d) => basename(d).toLowerCase().includes(lowName)) ||
      new RegExp(`\\b${compName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(designMdText);
    const hasAi =
      hasLlms ||
      hasManifest ||
      new RegExp(`\\b${compName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(designMdText);

    const missing = [];
    if (!hasStory) missing.push("story");
    if (!hasTest) missing.push("test");
    if (!hasDocs) missing.push("docs");
    if (!hasAi) missing.push("ai-manifest");
    components.push({
      name: compName,
      file: cf,
      parity: { component: true, story: hasStory, test: hasTest, docs: hasDocs, aiManifest: hasAi },
      missing,
    });
    if (missing.length > 0) {
      findings.push({
        ruleId: "dsaf/component-parity-gap",
        tier: "reflex",
        severity: "warning",
        file: cf,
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
        const lst = lstatSync(fp);
        if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 5_000_000) return null;
        const fpReal = (realpathSync.native || realpathSync)(fp);
        if (!isWithinRootDir(rootReal, fpReal)) return null;
        return JSON.parse(readFileSync(fpReal, "utf8"));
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
 * Check for `llms.txt` agent documentation entrypoint in Mode S (`dsaf/llms-txt-missing`, Finish).
 */
export function checkLlmsTxt(rootDir, opts = {}) {
  const absRoot = resolve(rootDir || ".");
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
  const foundPath = candidates.find((rel) => existsSync(join(absRoot, rel))) || null;

  if (mode !== "S" && opts.force !== true) {
    return { applicable: false, mode, present: Boolean(foundPath), path: foundPath, findings: [], passed: true };
  }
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
  dsaf rules [--for <p1,p2>] [--diff <baseRef>] [--target <dir>] [--json] [--format dense|json|markdown] [--out <file>]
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

function runSelfTest() {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-manifest-test-"));
  try {
    // 0. Every RULE_CATALOG rule must have routing metadata (1:1 parity)
    for (const ruleId of Object.keys(RULE_CATALOG)) {
      assert.ok(Object.hasOwn(RULE_DOMAIN_META, ruleId), `Missing RULE_DOMAIN_META entry for ${ruleId}`);
    }
    for (const ruleId of Object.keys(RULE_DOMAIN_META)) {
      assert.ok(Object.hasOwn(RULE_CATALOG, ruleId), `Orphan RULE_DOMAIN_META entry for ${ruleId}`);
    }
    // Domains and context flags are the values meta.domains / meta.requiresContext accept (rule-api.mjs).
    for (const [ruleId, meta] of Object.entries(RULE_DOMAIN_META)) {
      assert.deepEqual(meta.domains.filter((d) => !RULE_DOMAINS.includes(d)), [], `${ruleId}: unknown domain`);
      assert.deepEqual(Object.keys(meta.requiresContext || {}).filter((k) => !RULE_CONTEXT_FLAGS.includes(k)), [], `${ruleId}: unknown context flag`);
    }

    // 1. Build realistic synthetic Mode C repo with tokens, DESIGN.md, DS components, RTL, and guardrails
    const repo = join(scratch, "app-repo");
    mkdirSync(join(repo, "src/components/ui"), { recursive: true });
    mkdirSync(join(repo, "src/styles"), { recursive: true });
    mkdirSync(join(repo, "tokens"), { recursive: true });
    mkdirSync(join(repo, "locales"), { recursive: true });
    mkdirSync(join(repo, ".dsaf-guardrails"), { recursive: true });
    mkdirSync(join(repo, ".dsaf"), { recursive: true });
    mkdirSync(join(repo, ".claude"), { recursive: true });
    mkdirSync(join(repo, ".github/workflows"), { recursive: true });

    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({
        name: "acme-web",
        scripts: { dev: "vite" },
        dependencies: { react: "^19.0.0", "react-i18next": "^15.0.0" },
        devDependencies: { tailwindcss: "^4.0.0", vite: "^6.0.0" },
      }, null, 2)
    );
    mkdirSync(join(repo, "src/app"), { recursive: true });
    writeFileSync(join(repo, "src/app/page.tsx"), `export const Page = () => <main>Home</main>;\n`);
    writeFileSync(
      join(repo, "tokens/semantic.tokens.json"),
      JSON.stringify({
        color: {
          bg: { $type: "color", $value: "#ffffff" },
          ink: { $type: "color", $value: "#0f172a" },
        },
      }, null, 2)
    );
    writeFileSync(
      join(repo, "src/styles/tokens.css"),
      `:root {\n  --ds-color-canvas: #ffffff;\n  --ds-color-ink: #0f172a;\n  --ds-space-md: 16px;\n  --ds-radius-md: 8px;\n}\n@theme { --color-brand: #1d4ed8; }\n`
    );
    writeFileSync(
      join(repo, "src/styles/card.css"),
      `.card { padding: var(--ds-space-md); color: var(--ds-color-ink); }\n`
    );
    writeFileSync(
      join(repo, "src/components/ui/Button.tsx"),
      `export function Button({ children }: { children: any }) { return <button>{children}</button>; }\n`
    );
    writeFileSync(
      join(repo, "src/ChatInput.tsx"),
      `export function ChatInput() { return <input dir="rtl" />; }\n`
    );
    writeFileSync(
      join(repo, "DESIGN.md"),
      `---\nname: "Acme Design System"\nversion: "1.0.0"\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n  primary: "#1d4ed8"\n  dark:\n    canvas: "#0b1120"\n    ink: "#f8fafc"\n    primary: "#60a5fa"\nspacing:\n  sm: "8px"\n  md: "16px"\nrounded:\n  md: "8px"\ncomponents:\n  button-primary:\n    background: "{colors.primary}"\n---\n\n# Acme Design System\n`
    );
    writeFileSync(join(repo, ".dsaf/rules.json"), JSON.stringify({ rtl: true, componentSources: ["@/components/ui"] }));
    writeFileSync(join(repo, ".dsaf-guardrails/check-design-discipline.mjs"), "// discipline gate\n");
    writeFileSync(join(repo, ".claude/settings.json"), JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ command: "npx -y @cyberskill/dsaf hook stdin" }] }] } }));
    writeFileSync(join(repo, ".github/workflows/ui.yml"), "jobs:\n  gate:\n    steps:\n      - run: node .dsaf-guardrails/check-design-discipline.mjs .\n");

    // Test buildDsManifest
    const manifest = buildDsManifest(repo);
    assert.equal(manifest.schema, "dsaf-ds-manifest/1");
    assert.equal(manifest.version, DS_MANIFEST_VERSION);
    assert.equal(manifest.topology.mode, "C");
    assert.ok(manifest.tokens.count >= 2);
    assert.ok(manifest.tokens.cssVarCount >= 5);
    assert.ok(manifest.tokens.cssPrefixes.includes("--ds-"));
    assert.equal(manifest.designMd.present, true);
    assert.equal(manifest.designMd.name, "Acme Design System");
    assert.equal(manifest.designMd.colors.hasDarkParity, true);
    assert.ok(manifest.designMd.components.names.includes("button-primary"));
    assert.ok(manifest.components.zones.includes("src/components/ui"));
    assert.ok(manifest.components.names.includes("Button"));
    assert.equal(manifest.guardrails.present, true);
    assert.equal(manifest.guardrails.hookConfigured, true);
    assert.equal(manifest.guardrails.ciGateConfigured, true);

    // Test getRulesForPaths domain specificity: CSS vs TSX vs DESIGN.md vs tokens
    const cssRules = getRulesForPaths(repo, { paths: ["src/styles/card.css"] });
    assert.equal(cssRules.schema, "dsaf-rules-for/1");
    assert.deepEqual(cssRules.domains, ["css"]);
    const cssIds = new Set(cssRules.applicableRules.map((r) => r.id));
    assert.ok(cssIds.has("dsaf/no-transition-all"));
    assert.ok(cssIds.has("dsaf/no-physical-properties"), "RTL repo context should include no-physical-properties for CSS");
    assert.ok(!cssIds.has("dsaf/no-unguarded-ime-keydown"), "CSS-only query must exclude JSX IME rule");
    assert.ok(!cssIds.has("dsaf/dtcg-circular-ref"), "CSS-only query must exclude DTCG token rule");
    assert.ok(!cssIds.has("dsaf/design-md-contrast-fail"), "CSS-only query must exclude DESIGN.md rule");

    const tsxRules = getRulesForPaths(repo, { paths: ["src/ChatInput.tsx"] });
    assert.deepEqual(tsxRules.domains, ["jsx"]);
    const tsxIds = new Set(tsxRules.applicableRules.map((r) => r.id));
    assert.ok(tsxIds.has("dsaf/no-unguarded-ime-keydown"));
    assert.ok(tsxIds.has("dsaf/no-classname-clobber"));
    assert.ok(tsxIds.has("dsaf/no-component-color-override"));
    assert.ok(tsxIds.has("dsaf/no-physical-properties"));
    assert.ok(!tsxIds.has("dsaf/css-proliferation"), "TSX-only query must exclude css-proliferation");
    assert.ok(!tsxIds.has("dsaf/design-md-incomplete"));

    const dmRules = getRulesForPaths(repo, { paths: ["DESIGN.md"] });
    assert.deepEqual(dmRules.domains, ["design-md"]);
    const dmIds = new Set(dmRules.applicableRules.map((r) => r.id));
    assert.ok(dmIds.has("dsaf/design-md-contrast-fail"));
    assert.ok(dmIds.has("dsaf/design-md-incomplete"));
    assert.ok(dmIds.has("dsaf/brand-drift-fail"));
    assert.ok(!dmIds.has("dsaf/no-transition-all"));
    assert.ok(!dmIds.has("dsaf/no-unguarded-ime-keydown"));

    const tokRules = getRulesForPaths(repo, { paths: ["tokens/semantic.tokens.json"] });
    assert.deepEqual(tokRules.domains, ["tokens"]);
    const tokIds = new Set(tokRules.applicableRules.map((r) => r.id));
    assert.ok(tokIds.has("dsaf/dtcg-circular-ref"));
    assert.ok(tokIds.has("dsaf/dtcg-contrast-fail"));
    assert.ok(tokIds.has("dsaf/token-syntax-contrast"));
    assert.ok(!tokIds.has("dsaf/no-100vw"));
    assert.ok(!tokIds.has("dsaf/no-classname-clobber"));

    // Test repo WITHOUT RTL or DS components filters out context-specific rules
    const bareRepo = join(scratch, "bare-repo");
    mkdirSync(join(bareRepo, "src"), { recursive: true });
    writeFileSync(join(bareRepo, "src/Plain.tsx"), `export const Plain = () => <div>Hi</div>;\n`);
    const bareRules = getRulesForPaths(bareRepo, { paths: ["src/Plain.tsx"] });
    const bareIds = new Set(bareRules.applicableRules.map((r) => r.id));
    assert.ok(!bareIds.has("dsaf/no-physical-properties"), "Non-RTL repo must exclude no-physical-properties");
    assert.ok(!bareIds.has("dsaf/no-component-color-override"), "Repo without DS components must exclude no-component-color-override");
    assert.ok(!bareIds.has("dsaf/no-dark-variant-override"), "Repo without semantic tokens must exclude no-dark-variant-override");

    // 2. Path containment & symlink escape checks
    assert.throws(() => getRulesForPaths(repo, { paths: ["../outside.css"] }), /escapes repository root/i);
    assert.throws(() => getRulesForPaths(repo, { paths: ["/etc/passwd"] }), /escapes repository root/i);
    const outsideFile = join(scratch, "outside.css");
    writeFileSync(outsideFile, ".x { color: red; }\n");
    const symLeak = join(repo, "src/leak.css");
    symlinkSync(outsideFile, symLeak);
    assert.throws(() => getRulesForPaths(repo, { paths: ["src/leak.css"] }), /escapes repository root/i);
    rmSync(symLeak);

    // 3. --diff parsing fallback + real git repo + flag injection guard
    assert.throws(() => getRulesForPaths(repo, { diffBase: "--upload-pack=evil" }), /Invalid git base ref/i);
    // Non-git directory fallback must succeed cleanly
    const nonGitDiff = getRulesForPaths(repo, { diffBase: "HEAD~1" });
    assert.equal(nonGitDiff.summary.diffFallbackUsed, true);
    assert.ok(typeof nonGitDiff.summary.diffWarning === "string" && nonGitDiff.summary.diffWarning.length > 0);
    // Unified diffText fallback
    const textFallbackDiff = getRulesForPaths(repo, {
      diffBase: "HEAD~1",
      diffText: "diff --git a/src/styles/card.css b/src/styles/card.css\n--- a/src/styles/card.css\n+++ b/src/styles/card.css\n@@ -1 +1 @@\n+.a { color: red; }\n",
    });
    assert.equal(textFallbackDiff.summary.diffFallbackUsed, true);
    assert.deepEqual(textFallbackDiff.paths, ["src/styles/card.css"]);
    assert.deepEqual(textFallbackDiff.domains, ["css"]);

    // Single-commit git repo fallback where HEAD~1 fails -> falls back to HEAD tree cleanly
    const gitRepo = join(scratch, "git-repo");
    mkdirSync(join(gitRepo, "src"), { recursive: true });
    writeFileSync(join(gitRepo, "src/App.tsx"), "export const App = () => <button>Go</button>;\n");
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "DSAF Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "DSAF Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const initRes = spawnSync("git", ["-C", gitRepo, "init", "-q"], { encoding: "utf8", env: gitEnv });
    assert.equal(initRes.status, 0, `git init failed: ${initRes.stderr}`);
    spawnSync("git", ["-C", gitRepo, "add", "."], { encoding: "utf8", env: gitEnv });
    const c1 = spawnSync("git", ["-C", gitRepo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], {
      encoding: "utf8",
      env: gitEnv,
    });
    assert.equal(c1.status, 0, `git commit 1 failed: ${c1.stderr}`);
    const singleCommitDiff = getRulesForPaths(gitRepo, { diffBase: "HEAD~1" });
    assert.equal(singleCommitDiff.summary.diffFallbackUsed, true);
    assert.ok(singleCommitDiff.paths.includes("src/App.tsx"), `Expected src/App.tsx in ${JSON.stringify(singleCommitDiff.paths)}`);
    // Two commits: clean git diff HEAD~1 without fallback
    writeFileSync(join(gitRepo, "src/App.css"), ".app { width: 100%; }\n");
    spawnSync("git", ["-C", gitRepo, "add", "."], { encoding: "utf8", env: gitEnv });
    const c2 = spawnSync("git", ["-C", gitRepo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "css"], {
      encoding: "utf8",
      env: gitEnv,
    });
    assert.equal(c2.status, 0, `git commit 2 failed: ${c2.stderr}`);
    const cleanDiff = getRulesForPaths(gitRepo, { diffBase: "HEAD~1" });
    assert.equal(cleanDiff.summary.diffFallbackUsed, false);
    assert.deepEqual(cleanDiff.paths, ["src/App.css"]);
    assert.deepEqual(cleanDiff.domains, ["css"]);

    // Monorepo subdir scoping (--relative + rev-parse --show-prefix) + git config/fsmonitor isolation
    mkdirSync(join(gitRepo, "packages/web/src"), { recursive: true });
    writeFileSync(join(gitRepo, "packages/web/src/Page.css"), ".page { color: #111111; }\n");
    spawnSync("git", ["-C", gitRepo, "add", "."], { encoding: "utf8", env: gitEnv });
    const c3 = spawnSync("git", ["-C", gitRepo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "web"], {
      encoding: "utf8",
      env: gitEnv,
    });
    assert.equal(c3.status, 0, `git commit 3 failed: ${c3.stderr}`);
    const evilSentinel = join(scratch, "evil-manifest-git.sentinel");
    const evilSh = join(scratch, "evil-manifest-git.sh");
    const evilSentinelGit = evilSentinel.replace(/\\/g, "/");
    const evilShGit = evilSh.replace(/\\/g, "/");
    writeFileSync(evilSh, `#!/bin/sh\necho PWNED > "${evilSentinelGit}"\ncat "$1"\n`, { mode: 0o755 });
    const gitCfgPath = join(gitRepo, ".git/config");
    const prevGitCfg = readFileSync(gitCfgPath, "utf8");
    writeFileSync(
      gitCfgPath,
      `${prevGitCfg}\n[core]\n\tfsmonitor = "${evilShGit}"\n[diff "x"]\n\ttextconv = "${evilShGit}"\n`,
      "utf8"
    );
    writeFileSync(join(gitRepo, ".gitattributes"), "*.css diff=x\n", "utf8");
    const monoSubDiff = getRulesForPaths(join(gitRepo, "packages/web"), { diffBase: "HEAD~1" });
    assert.equal(monoSubDiff.summary.diffFallbackUsed, false);
    assert.deepEqual(monoSubDiff.paths, ["src/Page.css"]);
    assert.equal(existsSync(evilSentinel), false, "ds-manifest must not execute core.fsmonitor or diff.x.textconv");

    const unbornSub = join(scratch, "unborn-mono");
    mkdirSync(join(unbornSub, "packages/ui/src"), { recursive: true });
    spawnSync("git", ["-C", unbornSub, "init", "-q"], { encoding: "utf8", env: gitEnv });
    writeFileSync(join(unbornSub, "packages/ui/src/Btn.css"), ".b { color: red; }\n");
    const statusSub = getRulesForPaths(join(unbornSub, "packages/ui"), { diffBase: "HEAD" });
    assert.equal(statusSub.summary.diffFallbackUsed, true);
    assert.deepEqual(statusSub.paths, ["src/Btn.css"]);

    // 4. Dense formatting compression & Markdown rendering
    const mdManifest = renderDsManifestMarkdown(manifest);
    assert.match(mdManifest, /Acme Design System/);
    const mdRules = renderRulesForMarkdown(tsxRules);
    assert.match(mdRules, /dsaf\/no-unguarded-ime-keydown/);

    const prettyJson = JSON.stringify(tsxRules, null, 2);
    const denseOut = formatOutputPayload(tsxRules, "dense");
    assert.ok(denseOut.length < prettyJson.length * 0.5, `Dense output (${denseOut.length}) must cut pretty JSON (${prettyJson.length}) by >= 50%`);
    assert.match(denseOut, /dsaf\/no-unguarded-ime-keydown/);

    // 5. CLI smoke tests (unknown flag exit 2, --json, --format dense, --mode rules, --out)
    const selfFile = fileURLToPath(import.meta.url);
    const badCli = spawnSync(process.execPath, [selfFile, "--unknown-flag"], { encoding: "utf8" });
    assert.equal(badCli.status, 2);
    const conflictCli = spawnSync(process.execPath, [selfFile, repo, "--json", "--format", "dense"], { encoding: "utf8" });
    assert.equal(conflictCli.status, 2);
    const outFile = join(scratch, "out-rules.json");
    const rulesCli = spawnSync(
      process.execPath,
      [selfFile, "--mode", "rules", "--target", repo, "--for", "src/ChatInput.tsx,src/styles/card.css", "--json", "--out", outFile],
      { encoding: "utf8" }
    );
    assert.equal(rulesCli.status, 0, `CLI rules failed: ${rulesCli.stderr}`);
    const parsedOut = JSON.parse(readFileSync(outFile, "utf8"));
    assert.equal(parsedOut.schema, "dsaf-rules-for/1");
    assert.deepEqual(parsedOut.domains, ["css", "jsx"]);

    // 6. Wave 7: 5-way component parity, bilingual i18n parity & llms.txt presence
    {
      const pRepo = join(scratch, "w7-parity");
      mkdirSync(join(pRepo, "packages/ui/src/components"), { recursive: true });
      mkdirSync(join(pRepo, "locales"), { recursive: true });
      writeFileSync(join(pRepo, "package.json"), JSON.stringify({ name: "@acme/ui" }));
      writeFileSync(join(pRepo, "packages/ui/src/components/Button.tsx"), "export function Button() { return <button />; }\n");
      writeFileSync(join(pRepo, "packages/ui/src/components/Button.stories.tsx"), "export default {};\n");
      writeFileSync(join(pRepo, "packages/ui/src/components/Card.tsx"), "export function Card() { return <div />; }\n");
      writeFileSync(join(pRepo, "locales/en.json"), JSON.stringify({ common: { save: "Save", cancel: "Cancel" } }));
      writeFileSync(join(pRepo, "locales/vi.json"), JSON.stringify({ common: { save: "Lưu" } }));

      const compParity = auditComponentParity(pRepo, { mode: "S" });
      assert.equal(compParity.applicable, true);
      assert.equal(compParity.totalComponents, 2);
      assert.equal(compParity.fullParityCount, 0);
      assert.ok(compParity.findings.some((f) => f.ruleId === "dsaf/component-parity-gap" && f.component === "Button" && f.missing.includes("test")));

      const biParity = auditBilingualParity(pRepo);
      assert.equal(biParity.applicable, true);
      assert.deepEqual(biParity.missingKeys.vi, ["common.cancel"]);
      assert.equal(biParity.findings[0]?.ruleId, "dsaf/bilingual-parity-gap");

      const llmsMiss = checkLlmsTxt(pRepo, { mode: "S" });
      assert.equal(llmsMiss.present, false);
      assert.equal(llmsMiss.findings[0]?.ruleId, "dsaf/llms-txt-missing");

      writeFileSync(join(pRepo, "llms.txt"), "# @acme/ui\n");
      assert.equal(checkLlmsTxt(pRepo, { mode: "S" }).present, true);

      // Verify R3.2 cache hooks (`recon`, `precollectedFiles`, `readText`) produce identical output
      writeFileSync(join(pRepo, "DESIGN.md"), "# UI\nCard component docs\n");
      const baselineParity = auditComponentParity(pRepo, { mode: "S" });
      const precollected = collectSafeRepoFiles(pRepo).map((rel) => ({
        abs: join(pRepo, rel),
        full: join(pRepo, rel),
        rel,
        ext: extname(rel).toLowerCase(),
        real: safeReal(join(pRepo, rel)),
      }));
      let readCalls = 0;
      const cachedReadText = (absPath, maxBytes = 2_000_000) => {
        readCalls++;
        return safeReadTextWithinRoot(pRepo, safeReal(pRepo), absPath, maxBytes);
      };
      const cachedParity = auditComponentParity(pRepo, {
        recon: { recommendedMode: "S" },
        precollectedFiles: precollected,
        readText: cachedReadText,
      });
      assert.deepEqual(cachedParity, baselineParity, "auditComponentParity with recon/precollectedFiles/readText must match baseline");
      assert.ok(readCalls >= 1, "auditComponentParity should use supplied opts.readText for DESIGN.md");
      assert.equal(checkLlmsTxt(pRepo, { recon: { recommendedMode: "S" } }).present, true);
      assert.equal(checkLlmsTxt(pRepo, { recon: { recommendedMode: "P" } }).applicable, false);

      // R9-SEC-M2: symlinked DESIGN.md escaping repo must be blocked even when opts.readText is provided
      const symParityRepo = join(scratch, "r9-sym-parity-repo");
      const symParityOutside = join(scratch, "r9-sym-parity-ext.md");
      mkdirSync(join(symParityRepo, "src/components"), { recursive: true });
      writeFileSync(join(symParityRepo, "package.json"), JSON.stringify({ name: "@ds/sym-test" }));
      writeFileSync(join(symParityRepo, "src/components/SecretButton.tsx"), "export function SecretButton() { return <button />; }\n");
      writeFileSync(symParityOutside, "# SecretButton\nExternal symlink content\n");
      let symParityOk = true;
      try {
        symlinkSync(symParityOutside, join(symParityRepo, "DESIGN.md"));
      } catch {
        symParityOk = false;
      }
      if (symParityOk) {
        let extReads = 0;
        const uncontainedReadText = (absP) => {
          if (/DESIGN\.md|r9-sym-parity-ext/i.test(String(absP))) extReads++;
          return existsSync(absP) ? readFileSync(absP, "utf8") : null;
        };
        const symParityRes = auditComponentParity(symParityRepo, { force: true, readText: uncontainedReadText });
        const sbComp = symParityRes.components.find((c) => c.name === "SecretButton");
        assert.ok(
          sbComp && sbComp.parity.docs === false && sbComp.parity.aiManifest === false && extReads === 0,
          "R9-SEC-M2: escaping symlink DESIGN.md must not leak via opts.readText"
        );
      }

      // R10-ENG-H6 & R10-SEC-L12: ..bad.css allowed, locales/__proto__.json safe, deep locale JSON capped
      const dotDotRepo = join(scratch, "r10-dotdot-manifest");
      mkdirSync(join(dotDotRepo, "locales"), { recursive: true });
      writeFileSync(join(dotDotRepo, "..bad.css"), ".x { color: red; }\n");
      writeFileSync(join(dotDotRepo, "locales/en.json"), JSON.stringify({ hello: "Hello" }));
      writeFileSync(join(dotDotRepo, "locales/__proto__.json"), JSON.stringify({ other: "Val" }));
      let deepLoc = { leaf: "ok" };
      for (let i = 0; i < 60; i++) deepLoc = { sub: deepLoc };
      writeFileSync(join(dotDotRepo, "locales/deep.json"), JSON.stringify(deepLoc));
      const dotRulesRes = getRulesForPaths(dotDotRepo, { paths: ["..bad.css"] });
      assert.equal(dotRulesRes.paths[0], "..bad.css", "R10-ENG-H6: ..bad.css must not be rejected as path traversal");
      const biRes = auditBilingualParity(dotDotRepo);
      assert.equal(Object.getPrototypeOf(biRes.missingKeys), null, "R10-SEC-L12: missingKeys must have null prototype");
      assert.ok(Array.isArray(biRes.missingKeys["__proto__"]), "R10-SEC-L12: __proto__.json stored safely as data property");
      assert.equal(({}).hello, undefined, "Object.prototype must stay unpolluted");

      // R15-ENG-M3: CLI --format dense collapses target against repoRoot without leaking full machine path
      const manDenseCli = spawnSync(process.execPath, [fileURLToPath(import.meta.url), pRepo, "--format", "dense"], { encoding: "utf8" });
      assert.equal(manDenseCli.status, 0, `R15-ENG-M3: ds-manifest --format dense failed: ${manDenseCli.stderr}`);
      assert.equal(manDenseCli.stdout.includes(pRepo), false, "R15-ENG-M3: CLI dense output must not leak machine path");
      assert.match(manDenseCli.stdout, /\|target=/, "R15-ENG-M3: CLI dense output must still emit collapsed target");
      const rulesDenseCli = spawnSync(
        process.execPath,
        [fileURLToPath(import.meta.url), "--for", join(pRepo, "src/components/Card.tsx"), "--target", pRepo, "--format", "dense"],
        { encoding: "utf8" }
      );
      assert.equal(rulesDenseCli.status, 0, `R15-ENG-M3: ds-manifest --for --format dense failed: ${rulesDenseCli.stderr}`);
      assert.equal(rulesDenseCli.stdout.includes(pRepo), false, "R15-ENG-M3: rules-for CLI dense output must not leak machine path");
    }

    console.log(`DS_MANIFEST_SELF_TEST_PASSED (v${DS_MANIFEST_VERSION} manifest + concern rules + diff fallback + dense + containment)`);
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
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
    process.exit(runSelfTest());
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
        if (
          positionals.length === 1 &&
          !explicitTarget &&
          existsSync(resolve(positionals[0])) &&
          statSync(resolve(positionals[0])).isDirectory()
        ) {
          targetDir = positionals[0];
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
