#!/usr/bin/env node
/**
 * DSAF v2026.12.4 — Shared CI Formatter (SARIF 2.1.0, GitHub Annotations, Dense Agent Output) &
 * 3-Tier Gate / Inline Waiver Engine (`Floor` / `Reflex` / `Finish`).
 * Zero external dependencies.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { RULE_BASES, RULE_MATURITIES, RULE_METADATA, ruleHelpUri } from "./rule-metadata.mjs";
import { ignoreMatcher } from "./config.mjs";
import { escCtl } from "./term-safe.mjs";

/** One line of a text log: control characters in it come from repository strings (file names, messages) and are made visible. TAB is kept. */
const escLogLine = (line) => String(line).split("\t").map(escCtl).join("\t");

export const CI_REPORT_VERSION = "2026.12.4";
export const CTRL_PAREN_BEFORE_RE = /(?:^|[^\w$.])(?:if|while|with|for(?:\s+await)?)\s*$/;
export function isCtrlParenAt(
  src,
  openParenIdx,
  minStart = 0,
  allowJsx = true,
  skipLineComments = true,
  includeCatchSwitch = false
) {
  if (!src || openParenIdx <= minStart) return false;
  if (Array.isArray(src)) {
    let p = openParenIdx - 1;
    while (p >= minStart && /\s/.test(src[p])) p--;
    if (p < minStart || !/[A-Za-z0-9_$]/.test(src[p])) return false;
    let ks = p;
    while (ks > minStart && /[A-Za-z0-9_$]/.test(src[ks - 1])) ks--;
    let kw = "";
    for (let k = ks; k <= p; k++) kw += src[k];
    const hasDotOrHash = (startIdx) => {
      let d = startIdx - 1;
      while (d >= minStart && /\s/.test(src[d])) d--;
      return d >= minStart && (src[d] === "." || src[d] === "#");
    };
    if (
      kw === "if" ||
      kw === "while" ||
      kw === "with" ||
      kw === "for" ||
      (includeCatchSwitch && (kw === "catch" || kw === "switch"))
    ) {
      return !hasDotOrHash(ks);
    }
    if (kw === "await") {
      let prevEnd = ks - 1;
      while (prevEnd >= minStart && /\s/.test(src[prevEnd])) prevEnd--;
      if (prevEnd >= minStart && /[A-Za-z0-9_$]/.test(src[prevEnd])) {
        let prevStart = prevEnd;
        while (prevStart > minStart && /[A-Za-z0-9_$]/.test(src[prevStart - 1])) prevStart--;
        let prevKw = "";
        for (let k = prevStart; k <= prevEnd; k++) prevKw += src[k];
        return prevKw === "for" && !hasDotOrHash(prevStart);
      }
    }
    return false;
  }
  const s = String(src);
  const skipBack = (pos) =>
    skipLineComments
      ? skipWsAndJsCommentsBack(s, pos, minStart, allowJsx)
      : skipWsAndBlockCommentsBack(s, pos, minStart, true, allowJsx);
  const kwEnd = skipBack(openParenIdx - 1);
  if (kwEnd < minStart || !/[A-Za-z0-9_$]/.test(s[kwEnd])) return false;
  let kwStart = kwEnd;
  while (kwStart > minStart && /[A-Za-z0-9_$]/.test(s[kwStart - 1])) kwStart--;
  const kw = s.slice(kwStart, kwEnd + 1);
  const hasDotOrHash = (startIdx) => {
    const d = skipBack(startIdx - 1);
    return d >= minStart && (s[d] === "." || s[d] === "#");
  };
  if (
    kw === "if" ||
    kw === "while" ||
    kw === "with" ||
    kw === "for" ||
    (includeCatchSwitch && (kw === "catch" || kw === "switch"))
  ) {
    return !hasDotOrHash(kwStart);
  }
  if (kw === "await") {
    const prevEnd = skipBack(kwStart - 1);
    if (prevEnd >= minStart && /[A-Za-z0-9_$]/.test(s[prevEnd])) {
      let prevStart = prevEnd;
      while (prevStart > minStart && /[A-Za-z0-9_$]/.test(s[prevStart - 1])) prevStart--;
      return s.slice(prevStart, prevEnd + 1) === "for" && !hasDotOrHash(prevStart);
    }
  }
  return false;
}
export function isCtrlParenBefore(prefix) {
  const s = String(prefix || "");
  return isCtrlParenAt(s, s.length, 0, true, true, false);
}

export function quotedEscLen(str, idx, limit = str.length) {
  return idx + 2 < limit && str[idx + 1] === "\r" && str[idx + 2] === "\n" ? 3 : 2;
}

export const RULE_CATALOG = {
  // Floor tier — never waivable, severity: error
  "dsaf/dtcg-circular-ref": {
    id: "dsaf/dtcg-circular-ref",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Circular DTCG token reference detected.",
    help: "Break alias/$ref cycles in your W3C DTCG token graph.",
  },
  "dsaf/dtcg-unresolved-ref": {
    id: "dsaf/dtcg-unresolved-ref",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Unresolved DTCG token alias or $ref.",
    help: "Point token aliases to an existing token path in the token set.",
  },
  "dsaf/dtcg-contrast-fail": {
    id: "dsaf/dtcg-contrast-fail",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Semantic text/surface token pair fails WCAG 2.2 AA (4.5:1).",
    help: "Adjust light/dark semantic token contrast to >= 4.5:1 (APCA Lc >= 60).",
  },
  "dsaf/no-transition-all": {
    id: "dsaf/no-transition-all",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Disallowed transition: all / transition-all.",
    help: "Transition explicit GPU-composited properties (opacity, transform, colors) instead of all.",
  },
  "dsaf/no-layout-transition": {
    id: "dsaf/no-layout-transition",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Animating layout geometry property (width, height, top, left).",
    help: "Animate transform or opacity instead of layout-reflow properties.",
  },
  "dsaf/no-100vw": {
    id: "dsaf/no-100vw",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Horizontal overflow risk from 100vw width.",
    help: "Use width: 100% (or w-full) with overflow-x: clip on html, body.",
  },
  "dsaf/no-outline-none-naked": {
    id: "dsaf/no-outline-none-naked",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Focus outline removed without visible replacement ring.",
    help: "Provide :focus-visible outline (>= 3:1 contrast) or explicit focus ring.",
  },
  "dsaf/no-autoplay-unmuted": {
    id: "dsaf/no-autoplay-unmuted",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Autoplaying <video> missing muted attribute.",
    help: "Add muted (and playsinline) on autoplaying media, or remove autoplay.",
  },
  "dsaf/no-hidden-at-rest": {
    id: "dsaf/no-hidden-at-rest",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Reveal container ships invisible (opacity: 0) at rest.",
    help: "Render visible by default and gate reveal hiding behind .js or @starting-style.",
  },
  "dsaf/floor-waiver-rejected": {
    id: "dsaf/floor-waiver-rejected",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Attempted inline waiver on a non-waivable Floor rule.",
    help: "Fix the Floor defect directly; Floor rules cannot be suppressed via dsaf-ignore.",
  },
  "dsaf/waiver-expired": {
    id: "dsaf/waiver-expired",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "A .dsaf/waivers.json entry is past its `expires` date and no longer waives anything.",
    help: "Fix the waived finding, or have the owner renew the entry with a new `expires` date, or delete the entry.",
  },
  "dsaf/runtime-check-failed": {
    id: "dsaf/runtime-check-failed",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Live runtime accessibility, layout, or contrast check failed.",
    help: "Inspect Playwright runtime output (APCA/WCAG, overflow, hit areas, axe-core) and fix Floor failures.",
  },
  "dsaf/regression-detected": {
    id: "dsaf/regression-detected",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Audit scorecard regressed against baseline.",
    help: "Resolve scorecard or floor regressions reported in audit-diff before merging.",
  },
  "dsaf/design-md-contrast-fail": {
    id: "dsaf/design-md-contrast-fail",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "DESIGN.md semantic color pair fails WCAG 2.2 AA contrast.",
    help: "Fix DESIGN.md token contrast pairs so body text >= 4.5:1 and large/UI pairs >= 3.0:1 in Light and Dark modes.",
  },
  "dsaf/token-syntax-contrast": {
    id: "dsaf/token-syntax-contrast",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Syntax punctuation token fails WCAG 2.2 AA (4.5:1) contrast.",
    help: "Raise syntax-punctuation / code-punctuation contrast against code and page surfaces to >= 4.5:1 in Light and Dark.",
  },
  "dsaf/no-hover-on-disabled": {
    id: "dsaf/no-hover-on-disabled",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Hover styles apply to disabled interactive controls.",
    help: "Guard :hover rules with :not(:disabled):not([aria-disabled='true']) or use Tailwind enabled:hover:*.",
  },
  "dsaf/runtime-disabled-hover": {
    id: "dsaf/runtime-disabled-hover",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Disabled interactive control mutates painted styles under forced :hover.",
    help: "Ensure disabled controls emit zero visual paint changes on hover via :not(:disabled):not([aria-disabled='true']).",
  },
  "dsaf/runtime-modal-stack": {
    id: "dsaf/runtime-modal-stack",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Dialog/modal fails top-layer, Escape dismissal ordering, or trigger focus restoration.",
    help: "Use native <dialog>.showModal() or aria-modal='true', dismiss top-most modal first on Escape, and restore focus to trigger.",
  },
  "dsaf/runtime-forced-colors": {
    id: "dsaf/runtime-forced-colors",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Interactive control or focus indicator disappears under forced-colors: active.",
    help: "Preserve >= 1px transparent/SystemColor borders and visible focus outlines in Windows High Contrast / forced-colors mode.",
  },
  "dsaf/runtime-focus-obscured": {
    id: "dsaf/runtime-focus-obscured",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Keyboard-focused element is obscured by sticky/fixed header, footer, or banner (WCAG 2.4.11).",
    help: "Set scroll-padding-top/bottom or adjust sticky/fixed overlay z-index/layout so focused elements stay unobscured.",
  },
  "dsaf/runtime-label-in-name": {
    id: "dsaf/runtime-label-in-name",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Accessible name omits or reorders visible label text (WCAG 2.5.3).",
    help: "Ensure aria-label / aria-labelledby contains the visible label words in order.",
  },
  "dsaf/runtime-pointer-cancellation": {
    id: "dsaf/runtime-pointer-cancellation",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Control triggers irreversible action on down-event instead of up-event (WCAG 2.5.2).",
    help: "Trigger activation on click/pointerup rather than mousedown/pointerdown/touchstart unless abortable or essential.",
  },
  "dsaf/runtime-wai-aria-fail": {
    id: "dsaf/runtime-wai-aria-fail",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Interactive widget fails WAI-ARIA APG keyboard or state contract.",
    help: "Implement standard WAI-ARIA role/aria-selected/aria-expanded/aria-checked attributes and arrow/Escape/Tab keyboard contracts.",
  },
  "dsaf/runtime-broken-image": {
    id: "dsaf/runtime-broken-image",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Visible image failed to load (naturalWidth === 0).",
    help: "Fix broken asset path/URL or provide valid fallback media so naturalWidth > 0.",
  },
  "dsaf/runtime-script-error": {
    id: "dsaf/runtime-script-error",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Uncaught runtime pageerror or console.error detected.",
    help: "Resolve runtime JavaScript exceptions before shipping.",
  },
  "dsaf/brand-drift-fail": {
    id: "dsaf/brand-drift-fail",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Live rendered colors, fonts, or radii drift from DESIGN.md tokens.",
    help: "Align rendered UI styles to DESIGN.md semantic colors, typography stacks, and rounded scale tokens.",
  },
  "dsaf/design-md-broken-ref": {
    id: "dsaf/design-md-broken-ref",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "DESIGN.md links to a missing local file or nonexistent heading/HTML anchor.",
    help: "Fix broken relative paths or #anchor fragments referenced inside DESIGN.md.",
  },

  // Reflex tier — waivable on the record with concrete reason >= 12 chars
  "dsaf/hardcoded-color": {
    id: "dsaf/hardcoded-color",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Hardcoded color literal outside token definitions.",
    help: "Bind to a semantic CSS var() / DTCG token, or waive reflex with dsaf-ignore.",
  },
  "dsaf/important-override": {
    id: "dsaf/important-override",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "!important specificity override detected.",
    help: "Resolve specificity via layers/tokens or document concrete waiver reason.",
  },
  "dsaf/off-grid-spacing": {
    id: "dsaf/off-grid-spacing",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Off-grid px spacing outside 4px/8px rhythm.",
    help: "Use spacing scale tokens or add explicit reflex optical-nudge reason.",
  },
  "dsaf/tailwind-arbitrary": {
    id: "dsaf/tailwind-arbitrary",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Tailwind arbitrary hex/px bracket utility.",
    help: "Promote repeated values into @theme tokens instead of arbitrary brackets.",
  },
  "dsaf/tailwind-theme-contract": {
    id: "dsaf/tailwind-theme-contract",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Tailwind v4 utility has no @theme variable in the namespace that generates it.",
    help: "Declare the value under its Tailwind v4 namespace in @theme (--color-*, --spacing-*, --radius-*, --text-*) or use a utility the theme defines.",
  },
  "dsaf/waiver-reason-weak": {
    id: "dsaf/waiver-reason-weak",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "dsaf-ignore waiver missing concrete justification (>= 12 chars).",
    help: "Add `-- <project-specific rationale>` (at least 12 characters, non-boilerplate).",
  },
  "dsaf/waiver-malformed": {
    id: "dsaf/waiver-malformed",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "dsaf-ignore comment is malformed or names an unknown rule, so it waives nothing.",
    help: "Write `dsaf-ignore dsaf/<rule-id> -- <reason>` with exactly one rule id from the catalog (`dsaf rules`).",
  },
  "dsaf/token-skeleton-contrast": {
    id: "dsaf/token-skeleton-contrast",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Skeleton loader token contrast below 1.2:1 at 0.925 pulse peak.",
    help: "Adjust skeleton token lightness so 0.925 alpha over surface clears >= 1.2:1 in Light and Dark.",
  },
  "dsaf/no-unguarded-ime-keydown": {
    id: "dsaf/no-unguarded-ime-keydown",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Keydown handler for Enter/Escape/Tab lacks IME composition guard.",
    help: "Check event.isComposing or event.keyCode === 229 before acting on Enter, Escape, or Tab.",
  },
  "dsaf/disabled-cursor": {
    id: "dsaf/disabled-cursor",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Disabled control displays cursor: pointer.",
    help: "Use cursor: default or cursor: not-allowed on :disabled / [aria-disabled='true'] controls.",
  },
  "dsaf/no-physical-properties": {
    id: "dsaf/no-physical-properties",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Physical directional CSS/Tailwind property used in RTL-aware context.",
    help: "Replace left/right physical properties with logical inline-start/end equivalents (ms-/me-/ps-/pe-/start-/end-).",
  },
  "dsaf/focus-outline-keyboard-only": {
    id: "dsaf/focus-outline-keyboard-only",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Focus ring triggers on pointer :focus without :focus-visible.",
    help: "Pair or replace :focus / focus:ring-* with :focus-visible / focus-visible:ring-* for keyboard-only rings.",
  },
  "dsaf/no-classname-clobber": {
    id: "dsaf/no-classname-clobber",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Component accepts className prop but renders static className.",
    help: "Merge incoming className with component defaults instead of overwriting caller classes.",
  },
  "dsaf/no-dark-variant-override": {
    id: "dsaf/no-dark-variant-override",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Local Tailwind dark:* color override bypasses semantic tokens.",
    help: "Bind to semantic CSS variables / theme tokens instead of manual dark:bg-*/dark:text-*/dark:border-* utilities.",
  },
  "dsaf/no-spectral-tailwind-color": {
    id: "dsaf/no-spectral-tailwind-color",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Raw Tailwind spectral palette utility used where semantic tokens exist.",
    help: "Replace raw spectral utilities (e.g., bg-red-500, text-slate-600) with semantic design tokens.",
  },
  "dsaf/token-role-mismatch": {
    id: "dsaf/token-role-mismatch",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Semantic token utility applied to mismatched CSS property role.",
    help: "Match surface/background tokens to bg-* and foreground/ink tokens to text-* utilities.",
  },
  "dsaf/no-useless-hover": {
    id: "dsaf/no-useless-hover",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "hover:* utility applied to non-interactive element.",
    help: "Remove hover:* from static elements or use an interactive element/group trigger.",
  },
  "dsaf/no-component-color-override": {
    id: "dsaf/no-component-color-override",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Direct color class or inline style overrides imported DS component.",
    help: "Use documented DS component variants/props rather than overriding colors externally.",
  },
  "dsaf/runtime-disabled-cursor": {
    id: "dsaf/runtime-disabled-cursor",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Hit-tested disabled control resolves non-default cursor at runtime.",
    help: "Set cursor: default or not-allowed on disabled controls (or seal pointer-events consistently).",
  },
  "dsaf/craft-gray-on-color": {
    id: "dsaf/craft-gray-on-color",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Low-chroma neutral gray text rendered over a chromatic surface.",
    help: "Tint text toward the chromatic surface hue or use crisp high-contrast ink.",
  },
  "dsaf/craft-concentric-radius": {
    id: "dsaf/craft-concentric-radius",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Nested container border-radius breaks concentric geometry (R_inner = max(0, R_outer - padding)).",
    help: "Set child radius <= max(0, parentRadius - padding) within 6px tolerance.",
  },
  "dsaf/craft-control-rhythm": {
    id: "dsaf/craft-control-rhythm",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Adjacent sibling controls on a horizontal row differ in height (> 2px) or centerline (> 3px).",
    help: "Match control heights and vertical alignment across sibling buttons/inputs in the same row.",
  },
  "dsaf/craft-cramped-padding": {
    id: "dsaf/craft-cramped-padding",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Bordered or filled container has cramped internal padding.",
    help: "Give panels/cards >= 8px internal padding so text never crowds container borders.",
  },
  "dsaf/craft-tight-leading": {
    id: "dsaf/craft-tight-leading",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Multi-line prose line-height/font-size ratio is below 1.35.",
    help: "Increase multi-line body copy line-height to >= 1.4..1.65 for comfortable vertical tracking.",
  },
  "dsaf/craft-line-length": {
    id: "dsaf/craft-line-length",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Prose line measure falls outside the 35ch..80ch reading band.",
    help: "Constrain prose blocks with max-width around 60ch..72ch and widen overly narrow columns.",
  },
  "dsaf/craft-heading-skip": {
    id: "dsaf/craft-heading-skip",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Heading hierarchy skips one or more levels (e.g. h1 -> h3).",
    help: "Step heading tags sequentially (h1 -> h2 -> h3) without skipping outline levels.",
  },
  "dsaf/craft-tiny-text": {
    id: "dsaf/craft-tiny-text",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Visible UI or body text renders smaller than 11px.",
    help: "Raise readable text sizes to >= 12px (and >= 16px on coarse mobile inputs/body).",
  },
  "dsaf/craft-text-occlusion": {
    id: "dsaf/craft-text-occlusion",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Visible text is occluded or covered by an overlapping layer.",
    help: "Resolve overlapping fixed/absolute layers or z-index collisions obscuring readable text.",
  },
  "dsaf/craft-clipped-overflow": {
    id: "dsaf/craft-clipped-overflow",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Container clips overflowing child content without scrolling or intentional ellipsis.",
    help: "Allow wrapping, expand container track sizing (minmax(0, 1fr)), or provide explicit horizontal scroll.",
  },
  "dsaf/multipage-inconsistency": {
    id: "dsaf/multipage-inconsistency",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Color palette, typography scale, radius, or spacing diverges across audited routes.",
    help: "Share canonical semantic tokens and typography/spacing scales uniformly across routes.",
  },
  "dsaf/deprecated-prop-used": {
    id: "dsaf/deprecated-prop-used",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Deprecated design system component prop usage detected.",
    help: "Migrate deprecated component props configured in .dsaf/rules.json to supported API props.",
  },
  "dsaf/waiver-receipt-drift": {
    id: "dsaf/waiver-receipt-drift",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "SHA-256 waiver or N/A evidence receipt drifted from source bytes.",
    help: "Re-verify the waived/N/A target file and refresh evidence receipts (`dsaf doctor --refresh-receipts`) or resolve the finding.",
  },
  "dsaf/new-drift-finding": {
    id: "dsaf/new-drift-finding",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "New unbaselined design system or UI drift finding introduced relative to baseline.",
    help: "Resolve the newly introduced drift finding or review and update the finding baseline.",
  },
  "dsaf/token-cvd-indistinct": {
    id: "dsaf/token-cvd-indistinct",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Semantic status or chart colors collapse under Machado 2009 color-vision deficiency simulation (ΔE < 8).",
    help: "Shift hue/lightness separation (e.g. emerald-teal vs red, brighter yellow/amber) so protanopia and deuteranopia ΔE >= 8.",
  },
  "dsaf/design-md-token-like-ignored": {
    id: "dsaf/design-md-token-like-ignored",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Token-like hex or CSS dimension literal placed under an unrecognized DESIGN.md YAML key.",
    help: "Move color/dimension values into colors, spacing, rounded, or typography token groups.",
  },
  "dsaf/ci-soft-skip": {
    id: "dsaf/ci-soft-skip",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Requested optional audit stage was soft-skipped (e.g., missing browser dependency or logic-only PR skip).",
    help: "Install runtime dependencies or disable soft-skip bypasses before merging to protected branches.",
  },
  "dsaf/provenance-stale": {
    id: "dsaf/provenance-stale",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Compiled token/CSS/JS bundle SHA-256 provenance does not match current source tokens.",
    help: "Rebuild design token outputs and refresh provenance hashes before release.",
  },

  // Finish tier — non-blocking advisories & hygiene
  "dsaf/semantic-orphan-var": {
    id: "dsaf/semantic-orphan-var",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Unused semantic CSS custom property.",
    help: "Consume the token in components or prune dead semantic tokens.",
  },
  "dsaf/unused-ignore": {
    id: "dsaf/unused-ignore",
    tier: "finish",
    defaultLevel: "warning",
    shortDescription: "Stale dsaf-ignore comment did not match any finding.",
    help: "Remove obsolete dsaf-ignore directives to keep waivers honest.",
  },
  "dsaf/design-md-incomplete": {
    id: "dsaf/design-md-incomplete",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "DESIGN.md omits required state parity, accessibility, or design-intent sections.",
    help: "Complete Light/Dark parity, state tokens, motion/RTL/focus contracts, and all 7 design-intent sections in DESIGN.md.",
  },
  "dsaf/css-proliferation": {
    id: "dsaf/css-proliferation",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Stylesheet complexity or proliferation threshold exceeded.",
    help: "Consolidate duplicate z-index/shadow/radius/duration values and reduce selector specificity depth.",
  },
  "dsaf/craft-heading-orphan": {
    id: "dsaf/craft-heading-orphan",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Multi-line heading leaves a single-word orphan straggler on the final line.",
    help: "Apply text-wrap: balance or refine headline phrasing to eliminate 1-word orphan lines.",
  },
  "dsaf/craft-justified-text": {
    id: "dsaf/craft-justified-text",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Full-justified text alignment introduces uneven inter-word spacing rivers.",
    help: "Use text-align: start for clean rag and consistent word spacing.",
  },
  "dsaf/craft-all-caps-body": {
    id: "dsaf/craft-all-caps-body",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Long body prose rendered in all-uppercase reduces reading speed.",
    help: "Reserve uppercase for brief micro-labels/eyebrows and keep body copy in sentence case.",
  },
  "dsaf/craft-edge-flush": {
    id: "dsaf/craft-edge-flush",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Card container sits flush against the viewport edge without horizontal padding.",
    help: "Add horizontal page gutter padding around non-full-bleed cards on mobile and desktop.",
  },
  "dsaf/slop-ai-tell": {
    id: "dsaf/slop-ai-tell",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Advisory AI-slop aesthetic tell detected (non-Floor guidance).",
    help: "Replace generic template tells (rounded-box accent borders, nested cards, gradient text, dark glows, marquee, em-dash overuse) with domain-authentic craft.",
  },
  "dsaf/adoption-low": {
    id: "dsaf/adoption-low",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Design system component adoption is below target threshold (< 50%).",
    help: "Replace raw native HTML controls (<button>, <input>, <select>, <textarea>, <dialog>, <table>) with canonical DS components.",
  },
  "dsaf/story-coverage-gap": {
    id: "dsaf/story-coverage-gap",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Storybook story coverage for exported DS components is below 80%.",
    help: "Add *.stories.(js|jsx|ts|tsx|mdx) coverage for exported design system components.",
  },
  "dsaf/design-md-orphan-token": {
    id: "dsaf/design-md-orphan-token",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Color token defined in DESIGN.md has zero references across components, aliases, or prose.",
    help: "Bind the token in components/aliases or prune unused non-MD3-family tokens.",
  },
  "dsaf/design-md-section-order": {
    id: "dsaf/design-md-section-order",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "DESIGN.md top-level sections appear out of canonical specification order.",
    help: "Run `dsaf fix --rule design-md-section-order` or `audit-design-md --fix-order` to reorder deterministically.",
  },
  "dsaf/token-grade-contrast": {
    id: "dsaf/token-grade-contrast",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Numbered tonal color scale fails grade-difference contrast invariant (diff >= 500/50 -> 4.5:1).",
    help: "Recalibrate luminance steps across numbered scale grades (e.g., 50..950) so magic-number contrast holds.",
  },
  "dsaf/manifest-coverage-gap": {
    id: "dsaf/manifest-coverage-gap",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Shipped component or template file is omitted from _ds_manifest.json / .dsaf/ds-manifest.json.",
    help: "Register shipped UI files in the DS manifest or add a documented allowlist entry.",
  },
  // Wave 6 (v0.17.0): Forensic Browser 2.0
  "dsaf/runtime-focus-pixel-fail": {
    id: "dsaf/runtime-focus-pixel-fail",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Keyboard focus indicator fails WCAG 2.4.7 / 2.4.13 pixel-diff visibility threshold.",
    help: "Ensure focused interactive elements render a visible >= 1px (>= 2px for --focus-aaa) outline or border change with >= 3:1 contrast against adjacent pixels.",
  },
  "dsaf/runtime-text-spacing-clip": {
    id: "dsaf/runtime-text-spacing-clip",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Text clips or overflows under WCAG 1.4.12 text-spacing overrides.",
    help: "Replace fixed pixel heights/line-clamp on text containers with min-height and fluid spacing so line-height 1.5, letter-spacing 0.12em, word-spacing 0.16em, and paragraph spacing 2em do not clip content.",
  },
  "dsaf/runtime-zoom-200-clip": {
    id: "dsaf/runtime-zoom-200-clip",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Page overflows horizontally or clips interactive controls at WCAG 1.4.4 200% font-size zoom.",
    help: "Use rem/em fluid layouts instead of fixed px widths/heights so content reflows cleanly when root font size doubles to 32px.",
  },
  "dsaf/runtime-ios-input-zoom": {
    id: "dsaf/runtime-ios-input-zoom",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Form input font-size is below 16px on mobile viewports, triggering automatic iOS Safari zoom.",
    help: "Set mobile input, select, and textarea font-size to at least 16px (1rem) to prevent disorienting viewport zoom on iOS Safari.",
  },
  "dsaf/runtime-dark-light-patch": {
    id: "dsaf/runtime-dark-light-patch",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Bright un-themed light patch detected on dark-mode page surface.",
    help: "Bind container and widget backgrounds to semantic dark-mode surface tokens rather than inheriting white defaults.",
  },
  "dsaf/runtime-theme-scope-leak": {
    id: "dsaf/runtime-theme-scope-leak",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Nested theme scope or portal fails to inherit the active light/dark theme tokens.",
    help: "Mirror active data-theme/class attributes or CSS custom properties into nested ThemeScope wrappers and portal roots.",
  },
  "dsaf/runtime-diacritic-clip": {
    id: "dsaf/runtime-diacritic-clip",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Accented uppercase/lowercase diacritics clip vertically or overflow button/heading ink-box.",
    help: "Increase line-height (>= 1.25) and avoid tight overflow: hidden boxes so Vietnamese/Unicode stacked diacritics render without clipping.",
  },
  "dsaf/runtime-invalid-disabled-distinction": {
    id: "dsaf/runtime-invalid-disabled-distinction",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Invalid and disabled form states are perceptually indistinguishable (OKLab Delta-E < 8).",
    help: "Differentiate aria-invalid and disabled controls by hue/border/iconography (OKLab Delta-E >= 8) so validation errors cannot be mistaken for disabled states.",
  },
  "dsaf/runtime-zero-js-fail": {
    id: "dsaf/runtime-zero-js-fail",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Primary content or above-the-fold layout collapses when JavaScript execution is disabled.",
    help: "Ensure SSR/progressive-enhancement fallback renders legible primary content even when client JavaScript is disabled or slow to hydrate.",
  },
  "dsaf/craft-accent-area-budget": {
    id: "dsaf/craft-accent-area-budget",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "High-saturation accent color exceeds screen-area budget (default <= 10%).",
    help: "Reserve brand accent hues for primary actions and focal highlights (keep total screen-area coverage within --max-accent-area budget, default 10%).",
  },
  // Wave 7 (v0.17.0): Mode S Enterprise, Motion Recipe, 20-APG Parity & Spec-from-Config
  "dsaf/rsc-barrel-use-client": {
    id: "dsaf/rsc-barrel-use-client",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Mode S barrel index re-exports multiple modules with a blanket 'use client' directive, breaking RSC tree-shaking.",
    help: "Move 'use client' directives into individual client leaf components instead of package/folder index barrels.",
  },
  "dsaf/registry-schema-invalid": {
    id: "dsaf/registry-schema-invalid",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Component registry.json fails schema invariants or references unsafe file paths.",
    help: "Ensure registry.json defines name and items[] with name/type/files[] using safe repo-relative paths.",
  },
  "dsaf/optional-peer-leak": {
    id: "dsaf/optional-peer-leak",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Core DS entrypoint statically imports a peerDependenciesMeta optional package without isolation.",
    help: "Lazy-import or isolate optional peer dependencies in dedicated sub-path adapters so core consumers never bundle unused peers.",
  },
  "dsaf/duplicate-animation-lib": {
    id: "dsaf/duplicate-animation-lib",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Multiple competing runtime animation libraries declared in the same design system package.",
    help: "Standardize on a single motion library (or CSS motion tokens) to keep bundle weight and timing consistent.",
  },
  "dsaf/motion-raw-timing": {
    id: "dsaf/motion-raw-timing",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Raw transition/animation duration or cubic-bezier timing literal used where motion tokens exist.",
    help: "Replace hardcoded transition/animation durations and easings with semantic var(--motion-*) / var(--duration-*) tokens.",
  },
  "dsaf/bundle-gzip-budget": {
    id: "dsaf/bundle-gzip-budget",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Built CSS or JS bundle exceeds Mode S gzip size budget (30 KB CSS / 150 KB JS default).",
    help: "Tree-shake, split entrypoints, or trim unused CSS/runtime dependencies so compressed first-load assets fit budget.",
  },
  "dsaf/component-parity-gap": {
    id: "dsaf/component-parity-gap",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Exported DS component is missing one or more required parity artifacts (Story, Test, Docs, or AI manifest).",
    help: "Maintain 5-way parity (Component, Story, Test, Docs/MDX, AI manifest entry) across every shipped DS component.",
  },
  "dsaf/bilingual-parity-gap": {
    id: "dsaf/bilingual-parity-gap",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Locale translation files diverge on keys relative to the primary locale dictionary.",
    help: "Sync missing locale keys across locales/*.json / i18n/*.json before shipping.",
  },
  "dsaf/llms-txt-missing": {
    id: "dsaf/llms-txt-missing",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Design system repository lacks a root llms.txt or docs/llms.txt agent index.",
    help: "Generate llms.txt with `dsaf guardrails --llms-txt` to index DESIGN.md, tokens, and components for coding agents.",
  },
  // Wave 8 (v0.17.0): WCAG 1.4.10 400% Reflow & Shadow DOM ::part() Styling Guard
  "dsaf/runtime-reflow-400-overflow": {
    id: "dsaf/runtime-reflow-400-overflow",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Page overflows horizontally or clips interactive controls at WCAG 1.4.10 400% Reflow (320px CSS viewport).",
    help: "Use fluid grid/flex wrapping and relative widths so vertical-scrolling layouts reflow cleanly at 320px (400% zoom from 1280px) without two-dimensional scrolling.",
  },
  "dsaf/shadow-part-drift": {
    id: "dsaf/shadow-part-drift",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Shadow DOM ::part() selector overrides Web Component styling with hardcoded colors, !important, or un-tokenized values.",
    help: "Style Web Component ::part() surfaces using semantic CSS custom properties (var(--*)) without !important overrides.",
  },
  // Wave 9 (v0.18.0): Runtime Table Headers & Static HTML/JSX Accessibility (R1.3 / R2)
  "dsaf/runtime-table-headers": {
    id: "dsaf/runtime-table-headers",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Data <table> lacks semantic header cells (<th>, role='columnheader', or role='rowheader').",
    help: "Add semantic <th> header cells (with scope='col'/'row' where appropriate) to data tables, or role='presentation' for layout tables.",
  },
  "dsaf/runtime-overflow": {
    id: "dsaf/runtime-overflow",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Rendered content overflows the viewport or its own box horizontally.",
    help: "Remove fixed widths or add wrapping/scroll containers so nothing overflows at the audited viewports.",
  },
  "dsaf/runtime-layout-clip": {
    id: "dsaf/runtime-layout-clip",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Rendered header, badge, table or inline control is crushed or clipped.",
    help: "Give the element room (wrap, min-width, scroll container) so its content is fully visible.",
  },
  "dsaf/runtime-target-size": {
    id: "dsaf/runtime-target-size",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Rendered pointer target is smaller than 24x24 CSS px or clipped by the viewport.",
    help: "Make the target at least 24x24 CSS px (or give it 24px of clear spacing) and keep it inside the viewport.",
  },
  "dsaf/runtime-contrast": {
    id: "dsaf/runtime-contrast",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Rendered text or control boundary fails WCAG contrast.",
    help: "Raise text contrast to 4.5:1 (3:1 large text) and control boundaries to 3:1 against their rendered background.",
  },
  "dsaf/runtime-focus-leak": {
    id: "dsaf/runtime-focus-leak",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Element is focusable while visually hidden or inert.",
    help: "Remove hidden elements from the tab order (hidden, inert, or tabindex=-1) until they are shown.",
  },
  "dsaf/runtime-keyboard-trap": {
    id: "dsaf/runtime-keyboard-trap",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Keyboard focus cannot leave a component with Tab.",
    help: "Let Tab and Shift+Tab move focus out of the component, or document a standard exit key (WCAG 2.1.2).",
  },
  "dsaf/runtime-disabled-contrast": {
    id: "dsaf/runtime-disabled-contrast",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Page-styled disabled control label is below 3:1 contrast.",
    help: "Keep disabled labels readable (about 3:1 or more); disabled controls are exempt from WCAG 1.4.3, so this is advice.",
  },
  "dsaf/runtime-covered-text": {
    id: "dsaf/runtime-covered-text",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Rendered text is covered by another element.",
    help: "Fix stacking or layout so no element paints over readable text.",
  },
  "dsaf/runtime-rtl": {
    id: "dsaf/runtime-rtl",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Right-to-left page fails direction or alignment checks.",
    help: "Set dir='rtl' on right-to-left content, avoid letter-spacing on Arabic script and use logical alignment.",
  },
  "dsaf/runtime-shell-contract": {
    id: "dsaf/runtime-shell-contract",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Preview Shell draft does not meet the canonical shell contract.",
    help: "Clone skill/resources/preview-shell.html and keep its toolbar, panes, states and theme controls intact.",
  },
  "dsaf/runtime-interaction-fail": {
    id: "dsaf/runtime-interaction-fail",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "An interaction (live probe of tabs, disclosure, theme toggle, or a declared `--actions` step) failed or left the page in a broken state.",
    help: "Make the control keep the page on the same URL, restore its state and avoid overflow after interaction.",
  },
  "dsaf/runtime-screenshot-diff": {
    id: "dsaf/runtime-screenshot-diff",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Screenshot differs from the baseline beyond the allowed threshold.",
    help: "Review the visual change; update the baseline if it is intended.",
  },
  "dsaf/runtime-wiring-diff": {
    id: "dsaf/runtime-wiring-diff",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Redesign dropped links, forms, field names, ids or test ids that existed before.",
    help: "Restore the dropped wiring or confirm each removal is intended.",
  },
  "dsaf/a11y-image-alt": {
    id: "dsaf/a11y-image-alt",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<img> element is missing an alt attribute.",
    help: "Provide descriptive alt text on <img>, or alt='' / aria-hidden='true' / role='presentation' for decorative images.",
  },
  "dsaf/a11y-html-has-lang": {
    id: "dsaf/a11y-html-has-lang",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<html> document element is missing a non-empty lang attribute.",
    help: "Set a valid BCP 47 language code on <html> (e.g. <html lang='en'>).",
  },
  "dsaf/a11y-document-title": {
    id: "dsaf/a11y-document-title",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "HTML document is missing a non-empty <title> element.",
    help: "Add a descriptive, non-empty <title> inside <head>.",
  },
  "dsaf/a11y-label": {
    id: "dsaf/a11y-label",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Form control (<input>/<textarea>) lacks an accessible label, or <label> is unassociated.",
    help: "Associate a <label for/htmlFor='id'>, wrap the control in <label>, or add aria-label / aria-labelledby.",
  },
  "dsaf/a11y-select-name": {
    id: "dsaf/a11y-select-name",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<select> element is missing an accessible label or name.",
    help: "Associate a <label for/htmlFor='id'>, wrap <select> in <label>, or provide aria-label / aria-labelledby.",
  },
  "dsaf/a11y-click-events-have-key-events": {
    id: "dsaf/a11y-click-events-have-key-events",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Clickable non-interactive element lacks a keyboard event handler.",
    help: "Use a native <button>/<a> element, or pair onClick with onKeyDown/onKeyUp/onKeyPress.",
  },
  "dsaf/a11y-interactive-supports-focus": {
    id: "dsaf/a11y-interactive-supports-focus",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Element with an interactive ARIA role is not focusable (missing tabindex).",
    help: "Use a natively focusable HTML element or add tabIndex={0} / tabindex='0' alongside keyboard handlers.",
  },
  "dsaf/a11y-positive-tabindex": {
    id: "dsaf/a11y-positive-tabindex",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Positive tabindex (> 0) disrupts natural keyboard focus order.",
    help: "Use tabindex='0' or tabindex='-1' and rely on DOM order instead of positive tabindex values.",
  },
  "dsaf/a11y-no-autofocus": {
    id: "dsaf/a11y-no-autofocus",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "autoFocus / autofocus attribute unexpectedly moves user focus on mount.",
    help: "Remove autofocus / autoFocus unless focus transfer is explicitly triggered by user action in a modal/dialog.",
  },
  "dsaf/a11y-aria-roles": {
    id: "dsaf/a11y-aria-roles",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Invalid or non-standard WAI-ARIA role value.",
    help: "Use a valid WAI-ARIA 1.2 role name.",
  },
  "dsaf/a11y-aria-props": {
    id: "dsaf/a11y-aria-props",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Invalid or misspelled aria-* attribute name.",
    help: "Replace with a valid WAI-ARIA 1.2 aria-* attribute name.",
  },
  "dsaf/a11y-aria-valid-attr-value": {
    id: "dsaf/a11y-aria-valid-attr-value",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Invalid literal value for a WAI-ARIA attribute.",
    help: "Provide a valid value matching the WAI-ARIA attribute type (e.g. 'true'/'false' for boolean ARIA attributes).",
  },
  "dsaf/a11y-aria-required-attr": {
    id: "dsaf/a11y-aria-required-attr",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Element with ARIA role is missing one or more required ARIA attributes.",
    help: "Add the required ARIA state/property attributes for the declared role (e.g. aria-checked for checkbox/switch, aria-expanded for combobox).",
  },
  "dsaf/a11y-aria-hidden-focus": {
    id: "dsaf/a11y-aria-hidden-focus",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Focusable element is nested inside an aria-hidden='true' container.",
    help: "Remove focusable controls from aria-hidden='true' subtrees or set tabindex='-1' and inert.",
  },
  "dsaf/a11y-no-distracting-elements": {
    id: "dsaf/a11y-no-distracting-elements",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Deprecated distracting element (<marquee> or <blink>) detected.",
    help: "Remove <marquee> and <blink>; use calm static presentation or prefers-reduced-motion-guarded transitions.",
  },
  "dsaf/a11y-media-has-caption": {
    id: "dsaf/a11y-media-has-caption",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Unmuted <video> element is missing a captions/subtitles <track>.",
    help: "Add <track kind='captions' src='...' /> (or mark decorative/ambient video as muted).",
  },
  "dsaf/a11y-frame-title": {
    id: "dsaf/a11y-frame-title",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<iframe> element is missing a non-empty title or accessible name.",
    help: "Add a descriptive title attribute (or aria-label / aria-labelledby) to every non-hidden <iframe>.",
  },
  "dsaf/a11y-no-duplicate-id": {
    id: "dsaf/a11y-no-duplicate-id",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Duplicate static id attribute detected within the same file.",
    help: "Ensure every id attribute in a document/template is unique so label/ARIA references resolve unambiguously.",
  },
  "dsaf/a11y-nested-interactive": {
    id: "dsaf/a11y-nested-interactive",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Interactive element nested inside another interactive <a> or <button>.",
    help: "Flatten nested interactive controls so buttons, links, and inputs are siblings rather than ancestors/descendants.",
  },
  "dsaf/a11y-button-name": {
    id: "dsaf/a11y-button-name",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<button> element lacks discernible text or an accessible name.",
    help: "Provide visible button text, aria-label, aria-labelledby, title, or an accessible child (<img alt> / <svg aria-label>).",
  },
  "dsaf/a11y-link-name": {
    id: "dsaf/a11y-link-name",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<a href> link lacks discernible text or an accessible name.",
    help: "Provide descriptive link text, aria-label, aria-labelledby, or an accessible image/icon label inside <a>.",
  },
  "dsaf/a11y-anchor-is-valid": {
    id: "dsaf/a11y-anchor-is-valid",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Anchor <a> uses an invalid or placeholder href ('', '#', or 'javascript:').",
    help: "Provide a valid destination URL on <a href>, or use a <button type='button'> for in-page actions.",
  },
  "dsaf/a11y-autocomplete-valid": {
    id: "dsaf/a11y-autocomplete-valid",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Form field uses an invalid HTML autocomplete token.",
    help: "Use a valid WHATWG HTML autofill token (e.g. 'email', 'given-name', 'off', 'on') on autocomplete.",
  },
  "dsaf/a11y-table-headers": {
    id: "dsaf/a11y-table-headers",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Data <table> contains <td> cells without any <th> or header role.",
    help: "Add <th> header cells (or role='columnheader'/'rowheader') to data tables, or role='presentation' for layout tables.",
  },
  "dsaf/a11y-landmark-unique": {
    id: "dsaf/a11y-landmark-unique",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Multiple <nav> landmarks without unique accessible names.",
    help: "Give each <nav> a distinct aria-label / aria-labelledby when more than one exists.",
  },
  "dsaf/a11y-landmark-main": {
    id: "dsaf/a11y-landmark-main",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "HTML document has no <main> landmark.",
    help: "Wrap the primary content of the document in <main> (or role='main').",
  },
  "dsaf/a11y-heading-order": {
    id: "dsaf/a11y-heading-order",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Heading level skips one or more outline levels (e.g. <h1> to <h4>).",
    help: "Increment heading levels sequentially (h1 -> h2 -> h3) without skipping levels.",
  },
};

// Merge rule-metadata.mjs (basis, standards, rationale, fixable, maturity, since) + derived helpUri into every entry.
for (const rule of Object.values(RULE_CATALOG)) {
  Object.assign(rule, RULE_METADATA[rule.id], { helpUri: ruleHelpUri(rule.id) });
}

/**
 * A5: the one gate rule shared by `check`, `audit`, `hook check`, `tokens` and `runtime`. `--fail-on <tier>` exits 1
 * when a finding at that tier or a more severe one is active; "none" never exits 1 because of findings.
 */
export const FAIL_ON_VALUES = ["floor", "reflex", "finish", "none"];
export function assertFailOn(value) {
  const v = String(value ?? "").trim().toLowerCase();
  if (!FAIL_ON_VALUES.includes(v)) throw new Error(`Invalid --fail-on '${value}'. Expected ${FAIL_ON_VALUES.join("|")}.`);
  return v;
}
export function failOnBlockingCount(failOn, { floor = 0, reflex = 0, finish = 0 } = {}) {
  return failOn === "none" ? 0 : floor + (failOn === "reflex" || failOn === "finish" ? reflex : 0) + (failOn === "finish" ? finish : 0);
}
export const EXIT_CODES_HELP = "Exit codes: 0 pass | 1 gate failed (--fail-on floor|reflex|finish|none) | 2 usage, config or input error | 3 the tool could not finish";

/**
 * Compute CI Honesty Verdict (`dsaf-ci-verdict/1`), preventing soft-skipped checks
 * from silently masquerading as green passes on protected branches.
 */
export function computeCiVerdict({
  floorCount = 0,
  reflexCount = 0,
  finishCount = 0,
  skippedChecks = [],
  dryRun = false,
  isProtectedBranch = false,
  failOnSoftSkip = false,
  gateFailures = [],
  files = null,
  failOnUnanalysed = false,
  failOn = "floor",
} = {}) {
  const blockingFindings = failOnBlockingCount(failOn, { floor: floorCount, reflex: reflexCount, finish: finishCount });
  const gateFails = Array.isArray(gateFailures) ? gateFailures.filter(Boolean) : [];
  // Coverage (A4): "0 findings" is only a pass for files that were actually analysed.
  const cov = files && typeof files === "object" ? files : null;
  const coverageStatus = !cov
    ? null
    : cov.failedCount > 0
    ? "incomplete"
    : cov.analysed === 0
    ? "no_files"
    : cov.skippedCount > 0
    ? "partial"
    : "complete";
  const skipped = Array.isArray(skippedChecks) ? skippedChecks.filter(Boolean) : [];
  const protectedPolicy = Boolean(isProtectedBranch || failOnSoftSkip);
  let status = "success";
  let exitCode = 0;
  let softSkipOnProtected = false;

  if (dryRun) {
    status = "dry_run";
    exitCode = 0;
  } else if (blockingFindings > 0 || gateFails.length > 0) {
    status = "hard_fail";
    exitCode = 1;
  } else if (coverageStatus === "incomplete") {
    // An in-scope file could not be read or crashed the analyser: fail closed, with its own exit code.
    status = "incomplete";
    exitCode = 3;
  } else if (skipped.length > 0) {
    if (protectedPolicy) {
      status = "hard_fail";
      exitCode = 1;
      softSkipOnProtected = true;
    } else {
      status = "soft_skip";
      exitCode = 0;
    }
  } else if (coverageStatus === "no_files" || coverageStatus === "partial") {
    status = coverageStatus;
    exitCode = failOnUnanalysed ? 1 : 0;
  }

  return {
    schema: "dsaf-ci-verdict/1",
    version: CI_REPORT_VERSION,
    status,
    exitCode,
    passed: exitCode === 0,
    failOn,
    floorCount,
    reflexCount,
    finishCount,
    skippedCount: skipped.length,
    skippedChecks: skipped,
    isProtectedBranch: Boolean(isProtectedBranch),
    failOnSoftSkip: Boolean(failOnSoftSkip),
    softSkipOnProtected,
    gateFailures: gateFails,
    ...(cov ? { coverageStatus, files: { discovered: cov.discovered, analysed: cov.analysed, excluded: cov.excludedCount, skipped: cov.skippedCount, failed: cov.failedCount } } : {}),
  };
}

/**
 * D2 (0.19) gate profiles. A profile decides which Floor findings may block the gate; the rest are reported at Reflex.
 *  - "wcag22-aa" (CLI default): WCAG 2.2 Level A/AA failures + meta rules (tool integrity: waivers, regressions).
 *  - "wcag21-aa": the same without the success criteria that are new in WCAG 2.2.
 *  - "design-system": wcag22-aa + design-system and engineering rules.
 *  - "strict": every Floor rule plus axe best-practice rules.
 */
export const GATE_PROFILES = ["wcag22-aa", "wcag21-aa", "design-system", "strict"];
// Self-tests pin "strict" (every Floor rule plus axe best-practice rules) for themselves and the CLIs they spawn; DSAF_PROFILE sets an org-wide default.
if (process.argv.includes("--self-test") && !process.env.DSAF_PROFILE) process.env.DSAF_PROFILE = "strict";
// Same for the result-cache key (dsaf-hook.mjs cacheSecret): a self-test must not create the per-user key file in the home directory.
if (process.argv.includes("--self-test") && !process.env.DSAF_CACHE_KEY) process.env.DSAF_CACHE_KEY = "self-test-cache-key";
export const DEFAULT_GATE_PROFILE = GATE_PROFILES.includes(process.env.DSAF_PROFILE) ? process.env.DSAF_PROFILE : "wcag22-aa";
const WCAG22_ONLY_SC = new Set(["2.4.11", "2.4.12", "2.4.13", "2.5.7", "2.5.8", "3.2.6", "3.3.7", "3.3.8", "3.3.9"]);

export function assertGateProfile(profile) {
  if (!GATE_PROFILES.includes(profile)) throw new Error(`Unknown --profile '${profile}'. Expected one of: ${GATE_PROFILES.join(", ")}.`);
  return profile;
}

export function ruleGatesInProfile(ruleId, profile, finding = null) {
  if (profile === "strict") return true;
  if (String(ruleId).startsWith("axe/")) {
    const tags = finding?.tags || [];
    if (tags.includes("best-practice")) return false;
    return profile === "wcag21-aa" ? tags.some((t) => /^wcag2a{1,2}$|^wcag21a{1,2}$/.test(t)) || tags.length === 0 : true;
  }
  const rule = Object.prototype.hasOwnProperty.call(RULE_CATALOG, ruleId) ? RULE_CATALOG[ruleId] : null;
  if (!rule || !rule.basis) return true; // unknown rule: never silently demote
  if (rule.basis === "meta") return true;
  if (rule.maturity === "experimental") return false; // D3: a new rule cannot block for its first minor, except under strict
  if (rule.basis === "wcag-failure") {
    const aa = (rule.standards || []).filter((s) => s.level === "A" || s.level === "AA");
    return profile === "wcag21-aa" ? aa.some((s) => !WCAG22_ONLY_SC.has(s.sc)) : aa.length > 0;
  }
  return profile === "design-system" && (rule.basis === "design-system" || rule.basis === "engineering");
}

/**
 * D3: `--rule-set 2026.12` -> [2026, 12], `--rule-set 2026.12.1` -> [2026, 12, 1]; rules introduced after that version
 * do not gate. A two-part pin covers every release of that month.
 */
export function parseRuleSet(value) {
  if (value === undefined || value === null || value === "") return null;
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(String(value).trim());
  if (!m) throw new Error(`Invalid --rule-set '${value}'. Expected a version such as 2026.12.`);
  return m.slice(1).filter((p) => p !== undefined).map(Number);
}

function ruleIsNewerThan(ruleId, ruleSet) {
  const since = Object.prototype.hasOwnProperty.call(RULE_CATALOG, ruleId) ? RULE_CATALOG[ruleId].since : null;
  const m = since ? /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(since) : null;
  if (!m) return false;
  // Numeric, part by part; a part the pin leaves out matches any value (pin 2026.12 includes since 2026.12.4).
  for (let i = 0; i < ruleSet.length; i++) {
    const d = Number(m[i + 1] ?? 0) - ruleSet[i];
    if (d !== 0) return d > 0;
  }
  return false;
}

/**
 * Re-tier findings for a gate profile and an optional pinned rule set. Demoted findings keep their rule id and
 * gain `demotedBy`. With `ruleSet`, findings of rules newer than that version are reported at Finish (never gate),
 * so upgrading dsaf cannot turn a green build red until the team moves the pin.
 */
export function applyGateProfile(findings, profile = "strict", { ruleSet = null } = {}) {
  if (!Array.isArray(findings)) return findings;
  if (ruleSet) {
    findings = findings.map((f) =>
      f && f.tier !== "finish" && ruleIsNewerThan(f.ruleId, ruleSet)
        ? { ...f, tier: "finish", severity: "note", demotedBy: `rule-set:${ruleSet.join(".")}` }
        : f
    );
  }
  if (profile === "strict") {
    // strict: axe best-practice rules block the gate too.
    return findings.map((f) =>
      f && f.engine === "axe" && f.tier === "reflex" && (f.tags || []).includes("best-practice") ? { ...f, tier: "floor", severity: "error" } : f
    );
  }
  return findings.map((f) =>
    f && f.tier === "floor" && !ruleGatesInProfile(f.ruleId, profile, f) ? { ...f, tier: "reflex", severity: "warning", demotedBy: `profile:${profile}` } : f
  );
}

/**
 * Render an honest GitHub Actions `$GITHUB_STEP_SUMMARY` Markdown block from a CI verdict.
 */
export function formatGithubStepSummary(verdict, opts = {}) {
  const v = verdict || computeCiVerdict();
  const title = opts.title || "DSAF CI Honesty Verdict";
  const badge =
    v.status === "success"
      ? "PASS (success)"
      : v.status === "dry_run"
      ? "INFO (dry_run)"
      : v.status === "soft_skip"
      ? "WARN (soft_skip — checks skipped)"
      : v.softSkipOnProtected
      ? "FAIL (hard_fail — soft_skip forbidden on protected branch)"
      : "FAIL (hard_fail)";
  const skippedText =
    v.skippedChecks.length > 0
      ? v.skippedChecks.map((s) => (typeof s === "string" ? s : `${s.check || "check"}: ${s.reason || "skipped"}`)).join("; ")
      : "none";
  return [
    `## ${title}`,
    "",
    "| Field | Value |",
    "|---|---|",
    `| Verdict | ${escMdCell(badge)} |`,
    `| Floor Findings | ${v.floorCount} |`,
    `| Reflex Warnings | ${v.reflexCount} |`,
    `| Finish Notes | ${v.finishCount} |`,
    `| Skipped Checks | ${escMdCell(skippedText)} |`,
    `| Protected Branch Policy | ${v.isProtectedBranch || v.failOnSoftSkip ? "fail-closed" : "advisory"} |`,
    "",
  ].join("\n");
}

export const BOILERPLATE_REASON_RE =
  /^(?:ok|okay|fine|ignore|ignored|skip|temp|temporary|todo|fixme|later|needed|legacy|hack|workaround|test|testing|wip|na|n\/a|none|unknown|misc|other|placeholder|because|reason|fix|disable|disabled|suppressed|waive|waived|lgtm|required|intentional|exception|needed\s+here|temporary\s+fix|fix\s*later|will\s+fix\s+later)\.?$/i;

const JS_TIGHT_SQ_KW_RE =
  /(?:^|[^\w$.])(?:return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do|export|import|from|extends|is|infer|as|satisfies|keyof|get|set|static|async|readonly|accessor|override|abstract|declare|public|private|protected)$/;

function isProseContractionQuote(s, quoteIdx, minStart = 0, maxLen = s.length) {
  if (s[quoteIdx] !== "'" || quoteIdx <= minStart || quoteIdx + 1 >= maxLen) return false;
  if (!/[A-Za-z0-9]/.test(s[quoteIdx - 1]) || !/[A-Za-z]/.test(s[quoteIdx + 1])) return false;
  const prefix = s.slice(Math.max(minStart, quoteIdx - 24), quoteIdx);
  return !JS_TIGHT_SQ_KW_RE.test(prefix);
}

function findBlockCommentOpenBack(s, closeSlashIdx, minStart = 0, allowJsx = true) {
  if (!s || closeSlashIdx < minStart + 3 || s[closeSlashIdx] !== "/" || s[closeSlashIdx - 1] !== "*") return -1;
  const nearest = s.lastIndexOf("/*", closeSlashIdx - 3);
  if (nearest === -1 || nearest < minStart) return -1;
  if (s.indexOf("*/", nearest + 2) + 1 !== closeSlashIdx) return -1;
  if (!(allowJsx ? /["'`/<]/ : /["'`/]/).test(s.slice(minStart, nearest))) return nearest;
  const skipLocalWsAndCmt = (pos, limit) => {
    let cur = pos;
    while (cur < limit) {
      if (/\s/.test(s[cur])) {
        cur++;
        continue;
      }
      if (cur + 1 < limit && s[cur] === "/" && s[cur + 1] === "/") {
        const nl = s.indexOf("\n", cur + 2);
        if (nl === -1 || nl >= limit) return limit;
        cur = nl + 1;
        continue;
      }
      if (cur + 1 < limit && s[cur] === "/" && s[cur + 1] === "*") {
        const ce = s.indexOf("*/", cur + 2);
        if (ce === -1 || ce + 2 > limit) return limit;
        cur = ce + 2;
        continue;
      }
      break;
    }
    return cur;
  };
  const findLocalParenClose = (openP, limit) => {
    let depth = 1;
    let pq = null;
    for (let pk = openP + 1; pk < limit; pk++) {
      const pc = s[pk];
      if (pq) {
        if (pc === "\\" && pk + 1 < limit) {
          pk += quotedEscLen(s, pk, limit) - 1;
          continue;
        }
        if (pc === pq || (pq !== "`" && pc === "\n")) pq = null;
        continue;
      }
      if (pc === "/" && pk + 1 < limit && s[pk + 1] === "/") {
        const nl = s.indexOf("\n", pk + 2);
        if (nl === -1 || nl >= limit) return -1;
        pk = nl;
        continue;
      }
      if (pc === "/" && pk + 1 < limit && s[pk + 1] === "*") {
        const ce = s.indexOf("*/", pk + 2);
        if (ce === -1 || ce + 2 > limit) return -1;
        pk = ce + 1;
        continue;
      }
      if (pc === '"' || pc === "'" || pc === "`") pq = pc;
      else if (pc === "(") depth++;
      else if (pc === ")") {
        depth--;
        if (depth === 0) return pk;
      }
    }
    return -1;
  };
  let q = null;
  let lastSig = "";
  let sawNewline = false;
  let lastIdent = "";
  let prevIdent = "";
  let lastIdentIsMember = false;
  const pStack = [];
  const ctxStack = [];
  const resetIdent = () => {
    lastIdent = "";
    prevIdent = "";
    lastIdentIsMember = false;
  };
  let k = minStart;
  while (k < closeSlashIdx) {
    const ch = s[k];
    const top = ctxStack.length > 0 ? ctxStack[ctxStack.length - 1] : null;
    if (q) {
      const isJsxAttrQ = top?.kind === "tag" && top.gDepth === 0;
      if (!isJsxAttrQ && ch === "\\" && k + 1 < closeSlashIdx) {
        k += quotedEscLen(s, k, closeSlashIdx);
        continue;
      }
      if (q === "`" && ch === "$" && k + 1 < closeSlashIdx && s[k + 1] === "{") {
        ctxStack.push({ kind: "brace", isTpl: true });
        q = null;
        lastSig = "{";
        resetIdent();
        sawNewline = false;
        k += 2;
        continue;
      }
      if (ch === q || (q !== "`" && !isJsxAttrQ && ch === "\n")) {
        const closedByQuote = ch === q;
        if (top && top.kind === "tag") top.lastSigChar = closedByQuote ? q : top.lastSigChar;
        lastSig = closedByQuote ? q : lastSig;
        q = null;
        resetIdent();
        sawNewline = !closedByQuote;
      }
      k++;
      continue;
    }
    if (top && top.kind === "tag") {
      if (ch === "/" && k + 1 < closeSlashIdx && s[k + 1] === "*") {
        const ce = s.indexOf("*/", k + 2);
        if (ce === -1) break;
        if (ce + 1 === closeSlashIdx) return k;
        if (ce + 1 > closeSlashIdx) break;
        k = ce + 2;
        continue;
      }
      if (ch === "/" && k + 1 < closeSlashIdx && s[k + 1] === "/") {
        const nl = s.indexOf("\n", k + 2);
        if (nl === -1) break;
        k = nl + 1;
        continue;
      }
      if (ch === '"' || ch === "'" || (ch === "`" && top.gDepth > 0)) {
        q = ch;
        top.hasNonEmpty = true;
        top.lastSigChar = ch;
        sawNewline = false;
        k++;
        continue;
      }
      if (ch === "`" && top.gDepth === 0) {
        ctxStack.pop();
        q = "`";
        lastSig = "`";
        resetIdent();
        sawNewline = false;
        k++;
        continue;
      }
      if (ch === "{") {
        top.hasNonEmpty = true;
        top.lastSigChar = "{";
        ctxStack.push({ kind: "brace", isTpl: false });
        lastSig = "{";
        resetIdent();
        sawNewline = false;
        k++;
        continue;
      }
      if (ch === "<") {
        top.lastSigChar = "<";
        top.gDepth++;
        k++;
        continue;
      }
      if (top.gDepth > 0 && ch === "=" && k + 1 < closeSlashIdx && s[k + 1] === ">") {
        top.lastSigChar = ">";
        k += 2;
        continue;
      }
      if (ch === ";" || (ch === "," && top.gDepth === 0) || (ch === "=" && k + 1 < closeSlashIdx && s[k + 1] === ">")) {
        ctxStack.pop();
        lastSig = ch === "=" ? "=>" : ch;
        resetIdent();
        sawNewline = false;
        k += ch === "=" ? 2 : 1;
        continue;
      }
      if (ch === ">") {
        if (top.gDepth > 0) {
          top.gDepth--;
          top.lastSigChar = ">";
          k++;
          continue;
        }
        const isSelf = top.lastSigChar === "/";
        const isVoid = top.isLower && VOID_HTML_TAGS.has(top.name);
        const isRawLowerTag = top.isLower && (top.name === "script" || top.name === "style");
        const tagBody = s.slice(top.start + 1 + top.rawTag.length, k).trim();
        const hasCompArgs = tagBody.startsWith("<");
        const isDefGen = tagBody.startsWith("=");
        const isExtGen = /(?:^|\s)extends(?:\s+[^\s=/>]|\s*\{)/.test(tagBody);
        const closeTagRe = new RegExp("</" + top.name.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&") + "\\s*>", "i");
        const isModGen =
          /^(?:const|in|out)$/.test(top.rawTag) &&
          /^[A-Za-z_$][\w$]*(?:\s+out\s+[A-Za-z_$][\w$]*)?(?:\s*=\s*[\s\S]*)?$/.test(tagBody) &&
          !closeTagRe.test(s.slice(k + 1));
        let isGenAfterParen = false;
        if (!hasCompArgs && (!top.hasNonEmpty || isModGen || isDefGen || /^(?:const|in|out)$/.test(top.rawTag))) {
          const lookLimit = Math.min(s.length, Math.max(closeSlashIdx + 512, k + 2048));
          const ag = skipLocalWsAndCmt(k + 1, lookLimit);
          if (ag < lookLimit && s[ag] === "(") {
            const rp = findLocalParenClose(ag, lookLimit);
            if (rp !== -1 && rp < lookLimit) {
              const ar = skipLocalWsAndCmt(rp + 1, lookLimit);
              if (ar < lookLimit && (s.startsWith("=>", ar) || s[ar] === ":")) {
                isGenAfterParen = true;
              } else if (ar < lookLimit && s[ar] === "{") {
                isGenAfterParen = !closeTagRe.test(s.slice(rp + 1));
              }
            }
          }
        }
        const isGeneric = !hasCompArgs && (isDefGen || isExtGen || isModGen || isGenAfterParen);
        ctxStack.pop();
        if (!isSelf && !isVoid && !isGeneric) {
          if (top.isLower && top.name === "style") {
            let aw = k + 1;
            while (aw < closeSlashIdx && /\s/.test(s[aw])) aw++;
            if (aw < closeSlashIdx && s[aw] !== "{") {
              const scRe = /<\/style\s*>/gi;
              scRe.lastIndex = k + 1;
              const scHit = scRe.exec(s);
              if (!scHit || scHit.index + scHit[0].length > closeSlashIdx) break;
              lastSig = "jsx>";
              resetIdent();
              sawNewline = false;
              k = scHit.index + scHit[0].length;
              continue;
            }
          } else if (!isRawLowerTag) {
            ctxStack.push({ kind: "markup", tag: top.name });
          }
        }
        lastSig = "jsx>";
        resetIdent();
        sawNewline = false;
        k++;
        continue;
      }
      if (!/\s/.test(ch)) {
        top.lastSigChar = ch;
        if (ch !== "/") top.hasNonEmpty = true;
      }
      k++;
      continue;
    }
    if (top && top.kind === "markup") {
      if (ch === "{") {
        ctxStack.push({ kind: "brace", isTpl: false });
        lastSig = "{";
        resetIdent();
        sawNewline = false;
        k++;
        continue;
      }
      if (ch === "<") {
        if (s.startsWith("<!--", k)) {
          const ce = s.indexOf("-->", k + 4);
          if (ce === -1 || ce + 3 > closeSlashIdx) break;
          k = ce + 3;
          continue;
        }
        if (k + 1 < closeSlashIdx && s[k + 1] === "/") {
          const cm = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(k, Math.min(closeSlashIdx + 1, k + 80)));
          if (cm) {
            const ct = (cm[1] || "").toLowerCase();
            if (!ct) {
              ctxStack.pop();
            } else {
              for (let mk = ctxStack.length - 1; mk >= 0; mk--) {
                if (ctxStack[mk].kind !== "markup") break;
                if (ctxStack[mk].tag === ct) {
                  ctxStack.length = mk;
                  break;
                }
              }
            }
            k += cm[0].length;
            lastSig = "jsx>";
            resetIdent();
            sawNewline = false;
            continue;
          }
        }
        if (k + 1 < closeSlashIdx && s[k + 1] === ">") {
          ctxStack.push({ kind: "markup", tag: "" });
          k += 2;
          lastSig = "jsx>";
          resetIdent();
          sawNewline = false;
          continue;
        }
        const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/><])/.exec(s.slice(k, Math.min(closeSlashIdx + 1, k + 64)));
        if (tm && (s[k + tm[0].length] !== "<" || /^[A-Z]/.test(tm[1]) || tm[1].includes("."))) {
          ctxStack.push({
            kind: "tag",
            name: tm[1].toLowerCase(),
            rawTag: tm[1],
            start: k,
            isLower: /^[a-z]/.test(tm[1]),
            hasNonEmpty: false,
            gDepth: 0,
            lastSigChar: "",
          });
          k += tm[0].length;
          continue;
        }
      }
      k++;
      continue;
    }
    if (ch === "/" && k + 1 < closeSlashIdx && s[k + 1] === "*") {
      const ce = s.indexOf("*/", k + 2);
      if (ce === -1) break;
      if (ce + 1 === closeSlashIdx) return k;
      if (ce + 1 > closeSlashIdx) break;
      if (s.slice(k, ce + 2).includes("\n")) sawNewline = true;
      k = ce + 2;
      continue;
    }
    if (ch === "/" && k + 1 < closeSlashIdx && s[k + 1] === "/") {
      const nl = s.indexOf("\n", k + 2);
      if (nl === -1) break;
      sawNewline = true;
      k = nl + 1;
      continue;
    }
    if (ch === "/") {
      const canRx =
        !(k > minStart && s[k - 1] === "<" && (!s[k + 1] || /[A-Za-z>\s]/.test(s[k + 1]))) &&
        (lastSig === "" ||
          lastSig === "control)" ||
          lastSig === "=>" ||
          lastSig === "kw" ||
          (lastSig.length === 1 && /[=([,:;!&|?{}~+\-*%^<>]/.test(lastSig)));
      if (canRx && k + 1 < closeSlashIdx && s[k + 1] !== "/") {
        const reEnd = skipJsRegexInExpr(s, k, "=", k, false, allowJsx);
        if (reEnd !== -1) {
          if (reEnd > closeSlashIdx) return -1;
          lastSig = "/";
          resetIdent();
          sawNewline = false;
          k = reEnd;
          continue;
        }
      }
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const isContract = isProseContractionQuote(s, k, minStart, closeSlashIdx);
      if (!isContract) {
        q = ch;
        lastSig = ch;
        resetIdent();
        sawNewline = false;
      }
      k++;
      continue;
    }
    if (allowJsx && ch === "<") {
      const canJsx =
        lastSig === "" ||
        lastSig === "control)" ||
        lastSig === "=>" ||
        lastSig === "kw" ||
        (lastSig.length === 1 && /[=([,:;?&|{}~+\-*%^!]/.test(lastSig));
      if (canJsx) {
        if (k + 1 < closeSlashIdx && s[k + 1] === ">") {
          ctxStack.push({ kind: "markup", tag: "" });
          k += 2;
          lastSig = "jsx>";
          resetIdent();
          sawNewline = false;
          continue;
        }
        const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/><])/.exec(s.slice(k, Math.min(closeSlashIdx + 1, k + 64)));
        if (tm && (s[k + tm[0].length] !== "<" || /^[A-Z]/.test(tm[1]) || tm[1].includes("."))) {
          ctxStack.push({
            kind: "tag",
            name: tm[1].toLowerCase(),
            rawTag: tm[1],
            start: k,
            isLower: /^[a-z]/.test(tm[1]),
            hasNonEmpty: false,
            gDepth: 0,
            lastSigChar: "",
          });
          k += tm[0].length;
          continue;
        }
      }
    }
    if (ch === "{") {
      ctxStack.push({ kind: "brace", isTpl: false });
      lastSig = "{";
      resetIdent();
      sawNewline = false;
    } else if (ch === "}") {
      if (top && top.kind === "brace") {
        const popped = ctxStack.pop();
        if (popped.isTpl) {
          q = "`";
          lastSig = "}";
          resetIdent();
          sawNewline = false;
          k++;
          continue;
        }
      }
      lastSig = "}";
      resetIdent();
      sawNewline = false;
    } else if (/[A-Za-z0-9_$]/.test(ch)) {
      const isMember = lastSig === "." || lastSig === "#";
      let wEnd = k + 1;
      while (wEnd < closeSlashIdx && /[A-Za-z0-9_$]/.test(s[wEnd])) wEnd++;
      const word = s.slice(k, wEnd);
      prevIdent = lastIdentIsMember ? "" : lastIdent;
      lastIdent = word;
      lastIdentIsMember = isMember;
      lastSig =
        !isMember && /^(?:return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.test(word)
          ? "kw"
          : "id";
      sawNewline = false;
      k = wEnd;
      continue;
    } else if (ch === "(") {
      const isCtrl =
        !lastIdentIsMember &&
        (/^(?:if|while|for|with|catch|switch)$/.test(lastIdent) || (lastIdent === "await" && prevIdent === "for"));
      pStack.push(isCtrl);
      lastSig = "(";
      resetIdent();
      sawNewline = false;
    } else if (ch === ")") {
      lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      resetIdent();
      sawNewline = false;
    } else if (ch === "=" && k + 1 < closeSlashIdx && s[k + 1] === ">") {
      lastSig = "=>";
      resetIdent();
      sawNewline = false;
      k += 2;
      continue;
    } else if ((ch === "+" || ch === "-") && k + 1 < closeSlashIdx && s[k + 1] === ch) {
      const isPost =
        !sawNewline && (lastSig === "id" || lastSig === ")" || lastSig === "]" || lastSig === "tsNonNull");
      lastSig = isPost ? "postIncDec" : ch;
      resetIdent();
      sawNewline = false;
      k += 2;
      continue;
    } else if (ch === "!") {
      if (k + 1 < closeSlashIdx && s[k + 1] === "=") {
        lastSig = "=";
        resetIdent();
        sawNewline = false;
        k += k + 2 < closeSlashIdx && s[k + 2] === "=" ? 3 : 2;
        continue;
      }
      if (!sawNewline && (lastSig === "id" || lastSig === ")" || lastSig === "]" || lastSig === "tsNonNull")) {
        lastSig = "tsNonNull";
      } else {
        lastSig = "!";
      }
      resetIdent();
      sawNewline = false;
    } else if (ch === "\n" || ch === "\r") {
      sawNewline = true;
    } else if (!/\s/.test(ch)) {
      lastSig = ch;
      resetIdent();
      sawNewline = false;
    }
    k++;
  }
  return -1;
}

function skipWsAndBlockCommentsBack(s, pos, minStart = 0, allowNewlines = true, allowJsx = true) {
  let cur = pos;
  while (cur >= minStart) {
    while (cur >= minStart && (allowNewlines ? /\s/.test(s[cur]) : s[cur] === " " || s[cur] === "\t")) cur--;
    if (cur >= minStart + 1 && s[cur] === "/" && s[cur - 1] === "*") {
      const openC = findBlockCommentOpenBack(s, cur, minStart, allowJsx);
      if (openC !== -1 && openC >= minStart) {
        if (!allowNewlines && s.slice(openC, cur + 1).includes("\n")) break;
        cur = openC - 1;
        continue;
      }
    }
    break;
  }
  return cur;
}

const VOID_HTML_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

function findLineCommentStartOnLine(str, lineStart, lineEnd, minStart = lineStart, allowJsx = true) {
  // C4: only a `//` that starts before lineEnd counts, so search the line, not the rest of the string.
  const fsFrom = Math.max(0, lineStart);
  const fsRel = str.slice(fsFrom, Math.max(0, lineEnd + 1)).indexOf("//");
  const firstSlash = fsRel === -1 ? -1 : fsFrom + fsRel;
  if (firstSlash === -1 || firstSlash >= lineEnd) return -1;
  const btIdx = str.indexOf("`", lineStart);
  const hasBt = btIdx !== -1 && btIdx < lineEnd;
  const bcCloseIdx = str.indexOf("*/", lineStart);
  const hasBlockClose = bcCloseIdx !== -1 && bcCloseIdx < lineEnd;
  const prevBlockOpen = str.lastIndexOf("/*", lineStart);
  const prevBlockClose = str.lastIndexOf("*/", lineStart);
  const maybeInBlock = prevBlockOpen >= minStart && prevBlockOpen > prevBlockClose;
  const hasStyleClose = allowJsx && /<\/style\s*>/i.test(str.slice(lineStart, lineEnd));
  const prevStyleOpen = hasStyleClose ? str.slice(minStart, lineStart).toLowerCase().lastIndexOf("<style") : -1;
  const prevStyleOpenAbs = prevStyleOpen !== -1 ? minStart + prevStyleOpen : -1;
  const hasPriorBt = lineStart > minStart && str.lastIndexOf("`", lineStart - 1) >= minStart;
  const hasPriorJsx = allowJsx && lineStart > minStart && str.lastIndexOf("<", lineStart - 1) >= minStart;
  const singleSlashIdx = lineStart > minStart ? str.indexOf("/", lineStart) : -1;
  const hasSlashBeforeComment = singleSlashIdx !== -1 && singleSlashIdx < firstSlash;
  let scanStart = lineStart;
  if (hasBt || hasBlockClose || maybeInBlock || prevStyleOpenAbs !== -1 || hasPriorBt || hasPriorJsx || hasSlashBeforeComment) {
    if (hasPriorBt || hasPriorJsx || hasSlashBeforeComment) {
      scanStart = minStart;
    } else {
      let anchor = Math.max(minStart, lineStart - 4096);
      if (maybeInBlock && prevBlockOpen < anchor) {
        anchor = prevBlockOpen;
      }
      if (prevStyleOpenAbs !== -1 && prevStyleOpenAbs < anchor) {
        anchor = prevStyleOpenAbs;
      }
      if (anchor > minStart) {
        const prevNl = str.lastIndexOf("\n", anchor);
        scanStart = prevNl !== -1 && prevNl + 1 >= minStart ? prevNl + 1 : minStart;
      } else {
        scanStart = minStart;
      }
    }
  }
  while (scanStart > minStart) {
    let prevEnd = scanStart - 1;
    if (str[prevEnd] === "\n") prevEnd--;
    if (prevEnd >= minStart && str[prevEnd] === "\r") prevEnd--;
    if (prevEnd >= minStart && str[prevEnd] === "\\") {
      const prevNl = str.lastIndexOf("\n", prevEnd);
      scanStart = prevNl !== -1 && prevNl + 1 >= minStart ? prevNl + 1 : minStart;
    } else {
      break;
    }
  }
  let q = null;
  let qInJsxAttr = false;
  let lastSig = "";
  const pStack = [];
  const stack = [];
  let lastIdent = "";
  let prevIdent = "";
  let lastIdentIsMember = false;
  let sawNewline = false;
  const resetIdent = () => {
    lastIdent = "";
    prevIdent = "";
    lastIdentIsMember = false;
  };
  const tryScanJsxOpenAt = (ltPos) => {
    let curMin = scanStart;
    for (let si = stack.length - 1; si >= 0; si--) {
      if (stack[si].kind === "expr" || stack[si].kind === "tpl") {
        curMin = stack[si].minOffset;
        break;
      }
    }
    const tagRes = parseMarkupOpenTagCore(str, ltPos, true, false, {
      fullSrc: str,
      fullOffset: 0,
      minOffset: curMin,
    });
    if (!tagRes) return null;
    return {
      end: tagRes.end - 1,
      attrStart: tagRes.attrStart,
      tagLower: tagRes.tag,
      isLower: /^[a-z]/.test(tagRes.rawTag),
      selfClosing: tagRes.selfClosing,
    };
  };
  const pushJsxOpenTag = (openRes) => {
    if (!openRes.selfClosing && !(openRes.isLower && VOID_HTML_TAGS.has(openRes.tagLower))) {
      let afterOpen = openRes.end + 1;
      while (afterOpen < lineEnd && /\s/.test(str[afterOpen])) afterOpen++;
      const isRawStyleTag = openRes.isLower && openRes.tagLower === "style" && str[afterOpen] !== "{";
      stack.push({ kind: "jsx", tag: openRes.tagLower, rawText: isRawStyleTag });
    }
    lastSig = "jsx>";
    resetIdent();
    sawNewline = false;
  };
  for (let k = scanStart; k < lineEnd; k++) {
    const ch = str[k];
    if (q) {
      if (!qInJsxAttr && ch === "\\" && k + 1 < lineEnd) {
        const escLen = quotedEscLen(str, k, lineEnd);
        if (str.slice(k, k + escLen).includes("\n")) sawNewline = true;
        else sawNewline = false;
        k += escLen - 1;
        continue;
      }
      if (q === "`" && ch === "$" && k + 1 < lineEnd && str[k + 1] === "{") {
        stack.push({ kind: "tpl", braceDepth: 0, minOffset: k + 2 });
        q = null;
        qInJsxAttr = false;
        lastSig = "{";
        resetIdent();
        sawNewline = false;
        k++;
        continue;
      }
      if (ch === q || (!qInJsxAttr && q !== "`" && ch === "\n")) {
        const closedQuote = ch === q;
        q = null;
        qInJsxAttr = false;
        lastSig = ch;
        resetIdent();
        sawNewline = !closedQuote && ch === "\n";
      } else if (ch === "\n") {
        sawNewline = true;
      }
      continue;
    }
    const top = stack.length > 0 ? stack[stack.length - 1] : null;
    if (top && top.kind === "jsxTag") {
      if (ch === '"' || ch === "'") {
        q = ch;
        qInJsxAttr = true;
        lastSig = ch;
        resetIdent();
        sawNewline = false;
        continue;
      }
      if (ch === "{") {
        stack.push({ kind: "expr", braceDepth: 0, minOffset: k + 1 });
        lastSig = "{";
        resetIdent();
        sawNewline = false;
        continue;
      }
      if (ch === "/" && k + 1 < lineEnd && str[k + 1] === "/") {
        if (k >= lineStart) return k;
        const nl = str.indexOf("\n", k + 2);
        if (nl === -1 || nl >= lineEnd) return -1;
        sawNewline = true;
        k = nl;
        continue;
      }
      if (ch === "/" && k + 1 < lineEnd && str[k + 1] === "*") {
        const ce = str.indexOf("*/", k + 2);
        if (ce === -1 || ce + 2 > lineEnd) return -1;
        if (str.slice(k, ce + 2).includes("\n")) sawNewline = true;
        k = ce + 1;
        continue;
      }
      continue;
    }
    if (top && top.kind === "jsx") {
      if (!top.rawText && ch === "{") {
        stack.push({ kind: "expr", braceDepth: 0, minOffset: k + 1 });
        lastSig = "{";
        resetIdent();
        sawNewline = false;
        continue;
      }
      if (ch === "<") {
        if (str[k + 1] === "/") {
          const closeM = /^<\/\s*([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(str.slice(k, Math.min(lineEnd, k + 80)));
          if (closeM) {
            const ct = (closeM[1] || "").toLowerCase();
            if (!top.rawText) {
              if (!ct) {
                stack.pop();
              } else {
                for (let sIdx = stack.length - 1; sIdx >= 0; sIdx--) {
                  if (stack[sIdx].kind !== "jsx") break;
                  if (stack[sIdx].tag === ct) {
                    stack.length = sIdx;
                    break;
                  }
                }
              }
              lastSig = "jsx>";
              resetIdent();
              sawNewline = false;
              k += closeM[0].length - 1;
              continue;
            }
            if (ct === top.tag) {
              stack.pop();
              lastSig = "jsx>";
              resetIdent();
              sawNewline = false;
              k += closeM[0].length - 1;
              continue;
            }
          }
        }
        if (top.rawText) continue;
        if (str[k + 1] === ">") {
          stack.push({ kind: "jsx", tag: "", rawText: false });
          lastSig = "jsx>";
          resetIdent();
          sawNewline = false;
          k++;
          continue;
        }
        if (/[A-Za-z]/.test(str[k + 1] || "")) {
          const openRes = tryScanJsxOpenAt(k);
          if (openRes) {
            if (openRes.end < lineEnd) {
              pushJsxOpenTag(openRes);
              k = openRes.end;
              continue;
            }
            if (openRes.attrStart <= lineEnd) {
              stack.push({ kind: "jsxTag", tag: openRes.tagLower });
              k = openRes.attrStart - 1;
              continue;
            }
          }
        }
      }
      continue;
    }
    if (top && (top.kind === "tpl" || top.kind === "expr")) {
      if (ch === "{") {
        top.braceDepth++;
        lastSig = "{";
        resetIdent();
        sawNewline = false;
        continue;
      }
      if (ch === "}") {
        if (top.braceDepth === 0) {
          stack.pop();
          if (top.kind === "tpl") {
            q = "`";
            qInJsxAttr = false;
            resetIdent();
            sawNewline = false;
            continue;
          }
          lastSig = "}";
          resetIdent();
          sawNewline = false;
          continue;
        }
        top.braceDepth--;
        lastSig = "}";
        resetIdent();
        sawNewline = false;
        continue;
      }
    }
    if (allowJsx && ch === "<" && (str[k + 1] === ">" || /[A-Za-z]/.test(str[k + 1] || ""))) {
      const canJsxHere =
        lastSig === "" ||
        lastSig === "control)" ||
        lastSig === "=>" ||
        lastSig === "jsx>" ||
        (!lastIdentIsMember && /^(?:return|throw|case|default|yield|await|else|do|void)$/.test(lastIdent)) ||
        (lastSig.length === 1 && /[=([,{}:?+&|!~;><*/%^+-]/.test(lastSig));
      if (canJsxHere) {
        if (str[k + 1] === ">") {
          stack.push({ kind: "jsx", tag: "", rawText: false });
          lastSig = "jsx>";
          resetIdent();
          sawNewline = false;
          k++;
          continue;
        }
        const openRes = tryScanJsxOpenAt(k);
        if (openRes) {
          if (openRes.end < lineEnd) {
            pushJsxOpenTag(openRes);
            k = openRes.end;
            continue;
          }
          if (openRes.attrStart <= lineEnd) {
            stack.push({ kind: "jsxTag", tag: openRes.tagLower });
            k = openRes.attrStart - 1;
            continue;
          }
        }
      }
    }
    if (ch === "/" && k + 1 < lineEnd && str[k + 1] === "/") {
      if (k >= lineStart) return k;
      const nl = str.indexOf("\n", k + 2);
      if (nl === -1 || nl >= lineEnd) return -1;
      sawNewline = true;
      k = nl;
      continue;
    }
    if (ch === "/" && k + 1 < lineEnd && str[k + 1] === "*") {
      const ce = str.indexOf("*/", k + 2);
      if (ce === -1 || ce + 2 > lineEnd) return -1;
      if (str.slice(k, ce + 2).includes("\n")) sawNewline = true;
      k = ce + 1;
      continue;
    }
    if (ch === "/") {
      const canRegex =
        !(k > scanStart && str[k - 1] === "<" && (!str[k + 1] || /[A-Za-z>\s]/.test(str[k + 1]))) &&
        (lastSig === "" ||
          lastSig === "control)" ||
          lastSig === "=>" ||
          lastSig === "kw" ||
          (lastSig.length === 1 && /[=([,:;!&|?{}~+\-*%^<>]/.test(lastSig)));
      if (canRegex) {
        const reEnd = skipJsRegexInExpr(str, k, "=", k, false, allowJsx);
        if (reEnd !== -1 && reEnd <= lineEnd) {
          lastSig = "/";
          resetIdent();
          sawNewline = false;
          k = reEnd - 1;
          continue;
        }
      }
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      q = ch;
      qInJsxAttr = false;
      lastSig = ch;
      resetIdent();
      sawNewline = false;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      const isMember = lastSig === "." || lastSig === "#";
      let wEnd = k + 1;
      while (wEnd < lineEnd && /[A-Za-z0-9_$]/.test(str[wEnd])) wEnd++;
      const word = str.slice(k, wEnd);
      prevIdent = lastIdentIsMember ? "" : lastIdent;
      lastIdent = word;
      lastIdentIsMember = isMember;
      lastSig =
        !isMember && /^(?:return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.test(word)
          ? "kw"
          : "id";
      sawNewline = false;
      k = wEnd - 1;
      continue;
    }
    if (ch === "(") {
      const isCtrl =
        !lastIdentIsMember &&
        (/^(?:if|while|for|with|catch|switch)$/.test(lastIdent) || (lastIdent === "await" && prevIdent === "for"));
      pStack.push(isCtrl);
      lastSig = "(";
      resetIdent();
      sawNewline = false;
    } else if (ch === ")") {
      lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      resetIdent();
      sawNewline = false;
    } else if (ch === "=" && k + 1 < lineEnd && str[k + 1] === ">") {
      lastSig = "=>";
      resetIdent();
      sawNewline = false;
      k++;
    } else if ((ch === "+" || ch === "-") && k + 1 < lineEnd && str[k + 1] === ch) {
      const isPost = !sawNewline && (lastSig === "id" || lastSig === ")" || lastSig === "]" || lastSig === "tsNonNull");
      lastSig = isPost ? "postIncDec" : ch;
      resetIdent();
      sawNewline = false;
      k++;
    } else if (ch === "!") {
      if (k + 1 < lineEnd && str[k + 1] === "=") {
        lastSig = "=";
        k += k + 2 < lineEnd && str[k + 2] === "=" ? 2 : 1;
      } else if (!sawNewline && (lastSig === "id" || lastSig === ")" || lastSig === "]" || lastSig === "tsNonNull")) {
        lastSig = "tsNonNull";
      } else {
        lastSig = "!";
      }
      resetIdent();
      sawNewline = false;
    } else if (ch === "\n") {
      sawNewline = true;
    } else if (!/\s/.test(ch)) {
      lastSig = ch;
      resetIdent();
      sawNewline = false;
    }
  }
  return -1;
}

function skipWsAndJsCommentsBack(s, pos, minStart = 0, allowJsx = true) {
  let cur = pos;
  while (cur >= minStart) {
    cur = skipWsAndBlockCommentsBack(s, cur, minStart, true, allowJsx);
    if (cur < minStart) break;
    const lineStart = Math.max(minStart, s.lastIndexOf("\n", cur) + 1);
    const lc = findLineCommentStartOnLine(s, lineStart, cur + 1, minStart, allowJsx);
    if (lc !== -1) {
      cur = lc - 1;
      continue;
    }
    break;
  }
  return cur;
}

function isRawHtmlTag(tagObjOrRaw, expectedLower, caseSensitive = false) {
  const raw =
    typeof tagObjOrRaw === "string"
      ? tagObjOrRaw
      : tagObjOrRaw?.rawTag || tagObjOrRaw?.tag || "";
  return caseSensitive ? raw === expectedLower : raw.toLowerCase() === expectedLower;
}

function isRcdataHtmlTag(tagObjOrRaw, caseSensitive = false) {
  return isRawHtmlTag(tagObjOrRaw, "title", caseSensitive) || isRawHtmlTag(tagObjOrRaw, "textarea", caseSensitive);
}

function findRcdataCloseRaw(src, bodyStart, tagName) {
  const s = String(src || "");
  const safe = String(tagName || "").toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!safe) return null;
  const re = new RegExp(`</${safe}(?:[\\s/][^>]*)?>`, "gi");
  re.lastIndex = Math.max(0, bodyStart);
  const m = re.exec(s);
  if (!m) return null;
  return { closeStart: m.index, closeEnd: m.index + m[0].length };
}

function isTsNonNullBang(s, idx, minStart = 0, skipLineComments = true, allowJsx = true) {
  const p = skipLineComments ? skipWsAndJsCommentsBack(s, idx - 1, minStart, allowJsx) : skipWsAndBlockCommentsBack(s, idx - 1, minStart, true, allowJsx);
  if (p < minStart || s[p] !== "!") return false;
  let q = skipWsAndBlockCommentsBack(s, p - 1, minStart, false, allowJsx);
  while (q >= minStart && s[q] === "!") {
    q = skipWsAndBlockCommentsBack(s, q - 1, minStart, false, allowJsx);
  }
  if (q < minStart) return false;
  const ch = s[q];
  if (ch === "]") return true;
  if (ch === ")") {
    const BT = "`";
    const scanStart = minStart;
    const openParens = [];
    let matchedOpen = -1;
    let qF = null;
    const ctxStackF = [];
    let lastSigF = "";
    let lastPoppedCtrl = false;
    let lastBangIsNonNull = false;
    const isCtrlWord = (pos) => isCtrlParenAt(s, pos, scanStart, allowJsx, skipLineComments, true);
    const evalBangAt = (bangIdx) => {
      const qB = skipWsAndBlockCommentsBack(s, bangIdx - 1, scanStart, false, allowJsx);
      if (qB < scanStart) return false;
      const pc = s[qB];
      if (pc === ")") return !lastPoppedCtrl;
      if (pc === "]") return true;
      if (pc === "!") return lastSigF === "!" && lastBangIsNonNull;
      if (!/[A-Za-z0-9_$]/.test(pc)) return false;
      let ks = qB;
      while (ks > scanStart && /[A-Za-z0-9_$]/.test(s[ks - 1])) ks--;
      const w = s.slice(ks, qB + 1);
      const bKs = skipLineComments
        ? skipWsAndJsCommentsBack(s, ks - 1, scanStart, allowJsx)
        : skipWsAndBlockCommentsBack(s, ks - 1, scanStart, true, allowJsx);
      const isMem = bKs >= scanStart && (s[bKs] === "." || s[bKs] === "#");
      return isMem || !/^(?:return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.test(w);
    };
    const skipFwdRegex = (rxStart) => {
      const nextC = s[rxStart + 1] || "";
      if (s[rxStart] !== "/" || nextC === "/" || nextC === "*" || nextC === ">") return -1;
      if (rxStart > scanStart && s[rxStart - 1] === "<" && (!nextC || /[A-Za-z>\s]/.test(nextC))) return -1;
      const kwEndF = skipLineComments ? skipWsAndJsCommentsBack(s, rxStart - 1, scanStart, allowJsx) : skipWsAndBlockCommentsBack(s, rxStart - 1, scanStart, true, allowJsx);
      const winStartF = Math.max(scanStart, kwEndF - 23);
      const cleanBeforeF = kwEndF >= scanStart ? s.slice(winStartF, kwEndF + 1) : "";
      const isPost = (lastSigF === "+" || lastSigF === "-") && /(?:\+\+|--)$/.test(cleanBeforeF);
      if (isPost) return -1;
      const kwMatchF = /(?:^|[^\w$.])(return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.exec(cleanBeforeF);
      let hasDotF = false;
      if (kwMatchF) {
        const kwStartF = kwEndF - kwMatchF[1].length + 1;
        const df = skipLineComments ? skipWsAndJsCommentsBack(s, kwStartF - 1, scanStart, allowJsx) : skipWsAndBlockCommentsBack(s, kwStartF - 1, scanStart, true, allowJsx);
        hasDotF = df >= scanStart && (s[df] === "." || s[df] === "#");
      }
      const okS =
        lastSigF === "" ||
        lastSigF === "control)" ||
        lastSigF === "=>" ||
        (lastSigF === "!" && !lastBangIsNonNull) ||
        (lastSigF.length === 1 && /[=([,:;&|?{}~+\-*%^<>]/.test(lastSigF)) ||
        (Boolean(kwMatchF) && !hasDotF) ||
        /=>$/.test(cleanBeforeF);
      if (!okS) return -1;
      let rj = rxStart + 1;
      let inCls = false;
      let okClose = false;
      while (rj <= q && s[rj] !== "\n") {
        const rc = s[rj];
        if (rc === "\\" && rj + 1 <= q && s[rj + 1] !== "\n") {
          rj += 2;
          continue;
        }
        if (rc === "[") inCls = true;
        else if (rc === "]" && inCls) inCls = false;
        else if (!inCls && /^<\/(?:[A-Za-z][A-Za-z0-9_.:-]*\s*>|>)/.test(s.slice(rj, rj + 48))) return -1;
        else if (rc === "/" && !inCls) {
          if (s[rj + 1] === "*" || s[rj + 1] === "/") return -1;
          okClose = true;
          rj++;
          const seenFlags = new Set();
          while (rj <= q && /[A-Za-z0-9_$]/.test(s[rj])) {
            if (!/[dgimsuvy]/.test(s[rj]) || seenFlags.has(s[rj])) return -1;
            seenFlags.add(s[rj]);
            rj++;
          }
          if (rj <= q && (/["'`>]/.test(s[rj]) || s.startsWith("/>", rj))) return -1;
          break;
        }
        rj++;
      }
      return okClose ? rj : -1;
    };
    let fk = scanStart;
    while (fk <= q) {
      const fc = s[fk];
      const topF = ctxStackF.length > 0 ? ctxStackF[ctxStackF.length - 1] : null;
      if (qF) {
        const isJsxAttrQ = topF?.kind === "tag" && topF.gDepth === 0;
        if (!isJsxAttrQ && fc === "\\" && fk + 1 <= q) {
          fk += quotedEscLen(s, fk, q + 1);
          continue;
        }
        if (qF === BT && fc === "$" && fk + 1 <= q && s[fk + 1] === "{") {
          ctxStackF.push({ kind: "brace", isTpl: true });
          qF = null;
          lastSigF = "{";
          fk += 2;
          continue;
        }
        if (fc === qF || (qF !== BT && !isJsxAttrQ && fc === "\n")) {
          if (topF && topF.kind === "tag") topF.lastSigChar = qF;
          lastSigF = qF;
          qF = null;
        }
        fk++;
        continue;
      }
      if (topF && topF.kind === "tag") {
        if (fc === "/" && fk + 1 <= q && s[fk + 1] === "/") {
          const eol = s.indexOf("\n", fk + 2);
          fk = eol === -1 || eol > q ? q + 1 : eol + 1;
          continue;
        }
        if (fc === "/" && fk + 1 <= q && s[fk + 1] === "*") {
          const ce = s.indexOf("*/", fk + 2);
          fk = ce === -1 || ce + 2 > q ? q + 1 : ce + 2;
          continue;
        }
        if (fc === '"' || fc === "'" || (fc === BT && topF.gDepth > 0)) {
          qF = fc;
          topF.hasNonEmpty = true;
          topF.lastSigChar = fc;
          fk++;
          continue;
        }
        if (fc === BT && topF.gDepth === 0) {
          ctxStackF.pop();
          qF = BT;
          lastSigF = BT;
          fk++;
          continue;
        }
        if (fc === "{") {
          topF.hasNonEmpty = true;
          topF.lastSigChar = "{";
          ctxStackF.push({ kind: "brace", isTpl: false });
          lastSigF = "{";
          fk++;
          continue;
        }
        if (fc === "<") {
          topF.lastSigChar = "<";
          topF.gDepth++;
          fk++;
          continue;
        }
        if (topF.gDepth > 0 && fc === "=" && fk + 1 <= q && s[fk + 1] === ">") {
          topF.lastSigChar = ">";
          fk += 2;
          continue;
        }
        if (fc === ";" || (fc === "," && topF.gDepth === 0) || (fc === "=" && fk + 1 <= q && s[fk + 1] === ">")) {
          ctxStackF.pop();
          lastSigF = fc === "=" ? "=>" : fc;
          fk += fc === "=" ? 2 : 1;
          continue;
        }
        if (fc === ">") {
          if (topF.gDepth > 0) {
            topF.lastSigChar = ">";
            topF.gDepth--;
            fk++;
            continue;
          }
          const isSelf = topF.lastSigChar === "/";
          const isVoid = topF.isLower && VOID_HTML_TAGS.has(topF.name);
          const tagInner = s.slice(topF.start + 1, fk);
          const rawTagName = topF.rawTag || topF.name;
          const tagBody = tagInner.slice(rawTagName.length).trim();
          const hasComponentTypeArgs = tagBody.startsWith("<");
          const isDefaultGeneric = tagBody.startsWith("=");
          const isExtendsGeneric = /(?:^|\s)extends(?:\s+[^\s=/>]|\s*\{)/.test(tagBody);
          const isTsModifierDefaultBody = (() => {
            if (rawTagName !== "const" && rawTagName !== "in" && rawTagName !== "out") return false;
            const modRe = rawTagName === "in" ? /^(?:out\s+)?([A-Za-z_$][\w$]*)(.*)$/s : /^([A-Za-z_$][\w$]*)(.*)$/s;
            const m = modRe.exec(tagBody);
            if (!m) return false;
            const rest = m[2].trim();
            if (!rest || /^extends\b/.test(rest)) return true;
            if (!rest.startsWith("=")) return false;
            const rhs = rest.slice(1).trim();
            if (!rhs) return false;
            if (rhs[0] === '"' || rhs[0] === "'") {
              let rk = 1;
              while (rk < rhs.length && rhs[rk] !== "\n") {
                if (rhs[rk] === "\\" && rk + 1 < rhs.length) {
                  rk += quotedEscLen(rhs, rk, rhs.length);
                  continue;
                }
                if (rhs[rk] === rhs[0]) return rk === rhs.length - 1;
                rk++;
              }
              return false;
            }
            if (rhs[0] === "{") {
              return findBalancedDelimEndSimple(rhs, 0, "{", "}", true) === rhs.length - 1;
            }
            return /^[^"'`<>=/]+$/.test(rhs);
          })();
          const hasModifierCloseTag =
            isTsModifierDefaultBody &&
            new RegExp("</" + topF.name.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&") + "\\s*>", "i").test(s.slice(fk + 1));
          const isTsModifierGeneric = isTsModifierDefaultBody && !hasModifierCloseTag;
          let isGenericAfterParen = false;
          if (!topF.hasNonEmpty || isTsModifierGeneric || isDefaultGeneric || /^(?:const|in|out)$/.test(rawTagName)) {
            const afterGt = skipJsWsAndComments(s, fk + 1);
            if (afterGt < s.length && s[afterGt] === "(") {
              const rp = findBalancedDelimEndSimple(s, afterGt, "(", ")");
              if (rp !== -1) {
                const afterRp = skipJsWsAndComments(s, rp + 1);
                if (afterRp < s.length && (s.startsWith("=>", afterRp) || s[afterRp] === ":")) {
                  isGenericAfterParen = true;
                } else if (afterRp < s.length && s[afterRp] === "{") {
                  const safeName = topF.name.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
                  isGenericAfterParen = !new RegExp("</" + safeName + "\\s*>", "i").test(s.slice(rp + 1));
                }
              }
            }
          }
          const isGeneric = !hasComponentTypeArgs && (isDefaultGeneric || isExtendsGeneric || isTsModifierGeneric || isGenericAfterParen);
          ctxStackF.pop();
          const isRawLowerTag = topF.isLower && (topF.name === "script" || topF.name === "style");
          if (!isSelf && !isVoid && !isRawLowerTag && !isGeneric) {
            ctxStackF.push({ kind: "markup", tag: topF.name });
          }
          lastSigF = "jsx>";
          fk++;
          continue;
        }
        if (!/\s/.test(fc)) {
          topF.lastSigChar = fc;
          if (fc !== "/") topF.hasNonEmpty = true;
        }
        fk++;
        continue;
      }
      if (topF && topF.kind === "markup") {
        if (fc === "{") {
          ctxStackF.push({ kind: "brace", isTpl: false });
          lastSigF = "{";
          fk++;
          continue;
        }
        if (fc === "<") {
          if (s.startsWith("<!--", fk)) {
            const ce = s.indexOf("-->", fk + 4);
            fk = ce === -1 || ce + 3 > q ? q + 1 : ce + 3;
            continue;
          }
          if (fk + 1 <= q && s[fk + 1] === "/") {
            const cm = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(fk, Math.min(q + 1, fk + 80)));
            if (cm) {
              const ct = (cm[1] || "").toLowerCase();
              if (!ct) {
                ctxStackF.pop();
              } else {
                for (let mk = ctxStackF.length - 1; mk >= 0; mk--) {
                  if (ctxStackF[mk].kind !== "markup") break;
                  if (ctxStackF[mk].tag === ct) {
                    ctxStackF.length = mk;
                    break;
                  }
                }
              }
              fk += cm[0].length;
              lastSigF = "jsx>";
              continue;
            }
          }
          if (fk + 1 <= q && s[fk + 1] === ">") {
            ctxStackF.push({ kind: "markup", tag: "" });
            fk += 2;
            lastSigF = "jsx>";
            continue;
          }
          const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/><])/.exec(s.slice(fk, Math.min(q + 1, fk + 64)));
          if (tm && (s[fk + tm[0].length] !== "<" || /^[A-Z]/.test(tm[1]) || tm[1].includes("."))) {
            ctxStackF.push({
              kind: "tag",
              name: tm[1].toLowerCase(),
              rawTag: tm[1],
              start: fk,
              isLower: /^[a-z]/.test(tm[1]),
              hasNonEmpty: false,
              gDepth: 0,
              lastSigChar: "",
            });
            fk += tm[0].length;
            continue;
          }
        }
        fk++;
        continue;
      }
      if (fc === "/" && fk + 1 <= q && s[fk + 1] === "/") {
        const eol = s.indexOf("\n", fk + 2);
        fk = eol === -1 || eol > q ? q + 1 : eol + 1;
        continue;
      }
      if (fc === "/" && fk + 1 <= q && s[fk + 1] === "*") {
        const ce = s.indexOf("*/", fk + 2);
        fk = ce === -1 || ce + 2 > q ? q + 1 : ce + 2;
        continue;
      }
      const rxEnd = skipFwdRegex(fk);
      if (rxEnd !== -1 && rxEnd <= q + 1) {
        lastSigF = "/";
        fk = rxEnd;
        continue;
      }
      if (fc === '"' || fc === "'" || fc === BT) {
        qF = fc;
        fk++;
        continue;
      }
      if (allowJsx && fc === "<" && isJsxStartAllowedAt(s, fk, lastSigF, scanStart)) {
        if (fk + 1 <= q && s[fk + 1] === ">") {
          ctxStackF.push({ kind: "markup", tag: "" });
          fk += 2;
          lastSigF = "jsx>";
          continue;
        }
        const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/><])/.exec(s.slice(fk, Math.min(q + 1, fk + 64)));
        if (tm && (s[fk + tm[0].length] !== "<" || /^[A-Z]/.test(tm[1]) || tm[1].includes("."))) {
          ctxStackF.push({
            kind: "tag",
            name: tm[1].toLowerCase(),
            rawTag: tm[1],
            start: fk,
            isLower: /^[a-z]/.test(tm[1]),
            hasNonEmpty: false,
            gDepth: 0,
            lastSigChar: "",
          });
          fk += tm[0].length;
          continue;
        }
      }
      if (fc === "{") {
        ctxStackF.push({ kind: "brace", isTpl: false });
        lastSigF = "{";
        fk++;
        continue;
      }
      if (fc === "}") {
        if (topF && topF.kind === "brace") {
          const pF = ctxStackF.pop();
          if (pF.isTpl) {
            qF = BT;
            lastSigF = "}";
            fk++;
            continue;
          }
        }
        const outerTagTop = ctxStackF.length > 0 ? ctxStackF[ctxStackF.length - 1] : null;
        if (outerTagTop && outerTagTop.kind === "tag") outerTagTop.lastSigChar = "}";
        lastSigF = "}";
        fk++;
        continue;
      }
      if (fc === "(") {
        openParens.push({ pos: fk, isCtrl: isCtrlWord(fk) });
        lastSigF = "(";
        fk++;
        continue;
      }
      if (fc === ")") {
        const popped = openParens.length > 0 ? openParens.pop() : null;
        lastPoppedCtrl = Boolean(popped && popped.isCtrl);
        if (fk === q) {
          matchedOpen = popped ? popped.pos : -1;
          break;
        }
        lastSigF = lastPoppedCtrl ? "control)" : ")";
        fk++;
        continue;
      }
      if (fc === "!") {
        lastBangIsNonNull = evalBangAt(fk);
        lastSigF = "!";
        fk++;
        continue;
      }
      if (!/\s/.test(fc)) {
        lastSigF = fc === ">" && fk > scanStart && s[fk - 1] === "=" ? "=>" : fc;
      }
      fk++;
    }
    return !(matchedOpen !== -1 && isCtrlWord(matchedOpen));
  }
  if (!/[\w$]/.test(ch)) return false;
  let wStart = q;
  while (wStart > minStart && /[\w$]/.test(s[wStart - 1])) wStart--;
  const dotPos = skipLineComments
    ? skipWsAndJsCommentsBack(s, wStart - 1, minStart, allowJsx)
    : skipWsAndBlockCommentsBack(s, wStart - 1, minStart, true, allowJsx);
  if (dotPos >= minStart && (s[dotPos] === "." || s[dotPos] === "#")) return true;
  const word = s.slice(wStart, q + 1);
  return !/^(?:return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.test(word);
}

function isJsxTagCloseGt(src, gtIdx, minStart = 0) {
  if (!src || gtIdx < minStart || src[gtIdx] !== ">") return false;
  if (gtIdx > minStart && src[gtIdx - 1] === "<") return true;
  if (gtIdx > minStart && src[gtIdx - 1] === "/") {
    return !(gtIdx - 1 > minStart && src[gtIdx - 2] === "*");
  }
  const win = src.slice(Math.max(minStart, gtIdx - 127), gtIdx + 1);
  return /(?:<\/(?:[A-Za-z][A-Za-z0-9_.:-]*\s*)?|(?:^|[^A-Za-z0-9_$])<(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)(?:\s+[^>{}(\n;&|?,]*)?)>$/.test(
    win
  );
}

export function skipJsRegexInExpr(s, idx, lastSig, minStart = 0, skipLineComments = true, allowJsx = true) {
  if (!s || idx < minStart || idx >= s.length || s[idx] !== "/") return -1;
  const next = idx + 1 < s.length ? s[idx + 1] : "";
  if (next === "/" || next === "*" || next === ">") return -1;
  if (idx > minStart && s[idx - 1] === "<" && (!next || /[A-Za-z>\s]/.test(next))) return -1;
  const skipBack = (pos) =>
    skipLineComments ? skipWsAndJsCommentsBack(s, pos, minStart, allowJsx) : skipWsAndBlockCommentsBack(s, pos, minStart, true, allowJsx);
  const kwEnd = skipBack(idx - 1);
  const winStart = Math.max(minStart, kwEnd - 23);
  const cleanBefore = kwEnd >= minStart ? s.slice(winStart, kwEnd + 1) : "";
  const isPostfixIncDec = (lastSig === "+" || lastSig === "-") && /(?:\+\+|--)$/.test(cleanBefore);
  if (isPostfixIncDec) return -1;
  const isTsBang = lastSig === "!" && isTsNonNullBang(s, idx, minStart, skipLineComments, allowJsx);
  const isJsxGt = allowJsx && lastSig === ">" && kwEnd >= minStart && isJsxTagCloseGt(s, kwEnd, minStart);
  const kwMatch = /(?:^|[^\w$.])(return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.exec(cleanBefore);
  let hasDotBeforeKw = false;
  if (kwMatch) {
    const kwAbsStart = kwEnd - kwMatch[1].length + 1;
    const d = skipBack(kwAbsStart - 1);
    hasDotBeforeKw = d >= minStart && (s[d] === "." || s[d] === "#");
  }
  const allowedStart =
    lastSig === "" ||
    lastSig === "control)" ||
    lastSig === "=>" ||
    (!isTsBang && !isJsxGt && lastSig.length === 1 && /[=([,:;!&|?{}~+\-*%^<>]/.test(lastSig)) ||
    (Boolean(kwMatch) && !hasDotBeforeKw) ||
    /=>$/.test(cleanBefore);
  if (!allowedStart) return -1;
  let j = idx + 1;
  let inClass = false;
  let closed = false;
  while (j < s.length && s[j] !== "\n") {
    const rc = s[j];
    if (rc === "\\" && j + 1 < s.length && s[j + 1] !== "\n") {
      j += 2;
      continue;
    }
    if (rc === "[") inClass = true;
    else if (rc === "]" && inClass) inClass = false;
    else if (!inClass && /^<\/(?:[A-Za-z][A-Za-z0-9_.:-]*\s*>|>)/.test(s.slice(j, j + 48))) {
      return -1;
    } else if (rc === "/" && !inClass) {
      if (s[j + 1] === "*" || s[j + 1] === "/") return -1;
      closed = true;
      j++;
      const seenFlags = new Set();
      while (j < s.length && /[A-Za-z0-9_$]/.test(s[j])) {
        if (!/[dgimsuvy]/.test(s[j]) || seenFlags.has(s[j])) return -1;
        seenFlags.add(s[j]);
        j++;
      }
      if (j < s.length && (/["'`>]/.test(s[j]) || s.startsWith("/>", j))) return -1;
      return j;
    }
    j++;
  }
  return closed ? j : -1;
}

function resolveMarkupSfcFlags(options = {}) {
  const fp = String(options?.filePath || "");
  const isAstroPath = /\.astro$/i.test(fp);
  const isSveltePath = /\.svelte$/i.test(fp);
  const isVuePath = /\.vue$/i.test(fp);
  const isHtmlPath = /\.html?$/i.test(fp);
  const inferredMarkupSfc = isAstroPath || isSveltePath || isVuePath || isHtmlPath;
  const isMarkupSfc =
    options?.isMarkupSfc !== undefined ? Boolean(options.isMarkupSfc) : inferredMarkupSfc;
  const braceExprs =
    options?.braceExprs !== undefined
      ? Boolean(options.braceExprs)
      : isMarkupSfc
      ? isAstroPath || isSveltePath
      : true;
  const mustacheExprs =
    options?.mustacheExprs !== undefined ? Boolean(options.mustacheExprs) : isVuePath;
  const allowJsx =
    options?.allowJsx !== undefined ? Boolean(options.allowJsx) : !isMarkupSfc && !isNonJsxPath(fp);
  return { fp, isAstroPath, isSveltePath, isVuePath, isHtmlPath, isMarkupSfc, braceExprs, mustacheExprs, allowJsx };
}

export function findSvgBlockRanges(src, options = {}) {
  const s = String(src || "");
  if (!/<svg(?=[\s/>])/i.test(s)) return [];
  const BT = "`";
  const ranges = [];
  const sfcFlags = resolveMarkupSfcFlags(options);
  const allowBraceExprs = sfcFlags.braceExprs;
  const allowMustacheExprs = sfcFlags.mustacheExprs;
  const allowSvgJsx = !sfcFlags.isMarkupSfc || allowBraceExprs;
  const findBraceEnd = (openIdx) => findBalancedDelimEndSimple(s, openIdx, "{", "}", allowSvgJsx);
  const scanOpenSvgEnd = (openStart) => {
    let i = openStart + 4;
    let q = null;
    let brace = 0;
    let lastSig = "";
    const parenStack = [];
    while (i < s.length) {
      const ch = s[i];
      if (q) {
        if (ch === "\\" && i + 1 < s.length) i += quotedEscLen(s, i, s.length);
        else {
          if (allowBraceExprs && q === BT && ch === "$" && s[i + 1] === "{") {
            const bEnd = findBraceEnd(i + 1);
            if (bEnd !== -1) { i = bEnd + 1; lastSig = "}"; continue; }
          }
          if (ch === q) {
            q = null;
            lastSig = ch;
          }
          i++;
        }
        continue;
      }
      if (brace > 0) {
        const reEnd = skipJsRegexInExpr(s, i, lastSig, openStart + 4, true, allowSvgJsx);
        if (reEnd !== -1) {
          i = reEnd;
          lastSig = "/";
          continue;
        }
      }
      if (ch === '"' || ch === "'" || ch === BT) q = ch;
      else if (ch === "(") {
        parenStack.push(isCtrlParenAt(s, i, openStart + 4, allowSvgJsx));
        lastSig = "(";
      } else if (ch === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      } else if (allowBraceExprs && ch === "{") {
        brace++;
        lastSig = "{";
      } else if (allowBraceExprs && ch === "}") {
        brace = Math.max(0, brace - 1);
        lastSig = "}";
      } else if (ch === ">" && brace === 0) {
        let p = i - 1;
        while (p >= openStart && /\s/.test(s[p])) p--;
        return { end: i + 1, selfClosing: s[p] === "/" };
      } else if (!/\s/.test(ch)) {
        lastSig = ch;
      }
      i++;
    }
    return null;
  };
  const ctx = options.markupCtx || scanMarkupContexts(s, options);
  const inJsStr = (idx) => ctx.jsStringSpans.some(([a, b]) => idx >= a && idx < b);
  const realOpenTagsByStart = new Map(ctx.openTags.map((t) => [t.start, t]));
  const svgRawHtmlCaseSens = Boolean(allowBraceExprs || allowMustacheExprs || allowSvgJsx);
  const svgOpenTags = ctx.openTags.filter((t) => isRawHtmlTag(t, "svg", svgRawHtmlCaseSens)).sort((a, b) => a.start - b.start);
  const svgCloseRe = svgRawHtmlCaseSens ? /^<\/svg(?=[\s/>])/ : /^<\/svg(?=[\s/>])/i;
  const svgOpenRe = svgRawHtmlCaseSens ? /^<svg(?=[\s/>])/ : /^<svg(?=[\s/>])/i;
  let cursor = 0;
  for (const tag of svgOpenTags) {
    if (tag.start < cursor) continue;
    if (tag.selfClosing) {
      ranges.push({ start: tag.start, end: tag.end });
      cursor = tag.end;
      continue;
    }
    let depth = 1;
    let scan = tag.end;
    let matchedEnd = -1;
    while (scan < s.length && depth > 0) {
      if (inJsStr(scan)) {
        scan++;
        continue;
      }
      if (allowMustacheExprs && s[scan] === "{" && s[scan + 1] === "{") {
        const mEnd = findBalancedDelimEndSimple(s, scan, "{", "}", false, true);
        if (mEnd !== -1) {
          scan = mEnd + 1;
          continue;
        }
      }
      if (allowBraceExprs && s[scan] === "{") {
        const bEnd = findBalancedDelimEndSimple(s, scan, "{", "}", allowSvgJsx, true);
        if (bEnd !== -1) {
          scan = bEnd + 1;
          continue;
        }
      }
      if (s[scan] === "<") {
        if (s.startsWith("<!--", scan)) {
          const ce = s.indexOf("-->", scan + 4);
          scan = ce === -1 ? s.length : ce + 3;
          continue;
        }
        if (svgCloseRe.test(s.slice(scan, scan + 6))) {
          const gt = s.indexOf(">", scan + 5);
          if (gt === -1) break;
          depth--;
          scan = gt + 1;
          if (depth === 0) {
            matchedEnd = scan;
            break;
          }
          continue;
        }
        const knownTag = realOpenTagsByStart.get(scan);
        if (knownTag) {
          if (isRawHtmlTag(knownTag, "svg", svgRawHtmlCaseSens) && !knownTag.selfClosing) depth++;
          else if (!knownTag.selfClosing && isRawHtmlTag(knownTag, "style", svgRawHtmlCaseSens)) {
            const isScssTag = /\blang\s*=\s*["']s[ca]ss["']/i.test(s.slice(knownTag.start, knownTag.end));
            const ci = findStyleCloseRaw(s, knownTag.end, isScssTag);
            scan = ci ? ci.closeEnd : knownTag.end;
            continue;
          } else if (!knownTag.selfClosing && isRawHtmlTag(knownTag, "script", svgRawHtmlCaseSens)) {
            const allowScriptJsx = /\blang\s*=\s*["'](?:jsx|tsx)["']/i.test(s.slice(knownTag.start, knownTag.end));
            const ci = findScriptCloseRaw(s, knownTag.end, allowScriptJsx);
            scan = ci ? ci.closeEnd : knownTag.end;
            continue;
          } else if (sfcFlags.isMarkupSfc && !knownTag.selfClosing && isRcdataHtmlTag(knownTag, svgRawHtmlCaseSens)) {
            const ci = findRcdataCloseRaw(s, knownTag.end, knownTag.tag);
            scan = ci ? ci.closeEnd : s.length;
            continue;
          }
          scan = knownTag.end;
          continue;
        }
        if (svgOpenRe.test(s.slice(scan, scan + 5))) {
          const innerOpen = scanOpenSvgEnd(scan);
          if (!innerOpen) {
            scan += 4;
            continue;
          }
          if (!innerOpen.selfClosing) depth++;
          scan = innerOpen.end;
          continue;
        }
        const innerTag = parseMarkupOpenTagCore(s, scan, allowBraceExprs, !allowBraceExprs);
        if (innerTag) {
          if (!innerTag.selfClosing && isRawHtmlTag(innerTag, "style", svgRawHtmlCaseSens)) {
            const isScssTag = /\blang\s*=\s*["']s[ca]ss["']/i.test(s.slice(innerTag.start, innerTag.end));
            const ci = findStyleCloseRaw(s, innerTag.end, isScssTag);
            scan = ci ? ci.closeEnd : innerTag.end;
            continue;
          }
          if (!innerTag.selfClosing && isRawHtmlTag(innerTag, "script", svgRawHtmlCaseSens)) {
            const allowScriptJsx = /\blang\s*=\s*["'](?:jsx|tsx)["']/i.test(s.slice(innerTag.start, innerTag.end));
            const ci = findScriptCloseRaw(s, innerTag.end, allowScriptJsx);
            scan = ci ? ci.closeEnd : innerTag.end;
            continue;
          }
          if (sfcFlags.isMarkupSfc && !innerTag.selfClosing && isRcdataHtmlTag(innerTag, svgRawHtmlCaseSens)) {
            const ci = findRcdataCloseRaw(s, innerTag.end, innerTag.tag);
            scan = ci ? ci.closeEnd : s.length;
            continue;
          }
          scan = innerTag.end;
          continue;
        }
      }
      scan++;
    }
    if (matchedEnd !== -1) {
      ranges.push({ start: tag.start, end: matchedEnd });
      cursor = matchedEnd;
    } else {
      cursor = tag.end;
    }
  }
  return ranges;
}

export function maskRangePreservingLines(chars, start, end) {
  for (let i = start; i < end && i < chars.length; i++) {
    if (chars[i] !== "\n") chars[i] = " ";
  }
}

export function splitTopLevelCommas(selStr) {
  const parts = [];
  let paren = 0;
  let bracket = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < selStr.length; i++) {
    const ch = selStr[i];
    if (quote) {
      if (ch === "\\" && i + 1 < selStr.length) i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < selStr.length) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      paren++;
    } else if (ch === ")") {
      paren = Math.max(0, paren - 1);
    } else if (ch === "[") {
      bracket++;
    } else if (ch === "]") {
      bracket = Math.max(0, bracket - 1);
    } else if (ch === "," && paren === 0 && bracket === 0) {
      const part = selStr.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
  }
  const tail = selStr.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

const SINGLE_TOKEN_SELECTOR_RE =
  /^(?:@theme(?:\s+(?:inline|static|reference|default))*|@property\s+--[a-zA-Z0-9_-]+|(?::root|:host|\[data-(?:uxs-)?theme(?:\s*(?:[~|^$*]?=[^\]]*))?\]|\.(?:dark|light)|(?:html|body)(?:\[data-(?:uxs-)?theme(?:\s*(?:[~|^$*]?=[^\]]*))?\]|\.(?:dark|light))+)(?:\[data-(?:uxs-)?theme(?:\s*(?:[~|^$*]?=[^\]]*))?\]|\.(?:dark|light))*)$/i;

export function isTokenDefinitionHeader(hdr) {
  const clean = String(hdr || "").trim();
  if (!clean) return false;
  const branches = splitTopLevelCommas(clean);
  return branches.length > 0 && branches.every((b) => SINGLE_TOKEN_SELECTOR_RE.test(b.trim()));
}

const NESTED_THEME_PART = "(?:\\.(?:dark|light)|\\[data-(?:uxs-)?theme(?:\\s*(?:[~|^$*]?=[^\\]]*))?\\])";
const NESTED_THEME_ANCESTOR_RE = new RegExp(`^(?:(?:html|body)${NESTED_THEME_PART}+|${NESTED_THEME_PART}+)$`, "i");
const NESTED_TOKEN_MODIFIER_RE = new RegExp(
  `^(?:&(?:${NESTED_THEME_PART}|:(?:where|is)\\([^()]+\\))*|(?:(?:html|body)${NESTED_THEME_PART}+|${NESTED_THEME_PART}+|:(?:where|is)\\([^()]+\\))\\s+&)$`,
  "i"
);

function areValidNestedThemePseudos(branch) {
  for (const pm of branch.matchAll(/:(?:where|is)\(([^()]+)\)/gi)) {
    const innerBranches = splitTopLevelCommas(pm[1]);
    if (innerBranches.length === 0 || !innerBranches.every((ib) => NESTED_THEME_ANCESTOR_RE.test(ib.trim()))) {
      return false;
    }
  }
  return true;
}

function isNestedTokenModifierHeader(hdr) {
  const clean = String(hdr || "").trim();
  if (!clean) return false;
  const branches = splitTopLevelCommas(clean);
  return (
    branches.length > 0 &&
    branches.every((b) => {
      const tb = b.trim();
      return NESTED_TOKEN_MODIFIER_RE.test(tb) && areValidNestedThemePseudos(tb);
    })
  );
}

// ponytail: replays a 2048-character window for every `="` the open-markup cursor does not claim, i.e. on every
// attribute when markup is scanned as plain CSS text (hasCssSemanticTokensText in dsaf-hook.mjs, reached only when the
// file names a theme selector; .html files now pass only their `<style>` blocks, so this is left for Vue/Svelte/Astro/JSX
// sources). It was 60 % of a 10 s scan of a 50k-line themed HTML. The result
// depends on where the window starts, so it cannot be made incremental without changing answers; the fix is one
// forward tokenizer that this and createOpenMarkupCursor both query.
function isHtmlAttrAssign(chars, quoteIdx) {
  const near = chars.slice(Math.max(0, quoteIdx - 64), quoteIdx).join("");
  if (!/[A-Za-z0-9_:\]\)-]\s*=\s*$/.test(near)) return false;
  const tail = chars.slice(Math.max(0, quoteIdx - 2048), quoteIdx).join("");
  const braceStack = [];
  const markupStack = [];
  let q = null;
  let qIsJs = false;
  let lastLt = -1;
  let lastGt = -1;
  let curTagName = "";
  let curTagIsLower = false;
  let curTagHasContent = false;
  let genericDepth = 0;
  let dirBrack = 0;
  let tagParen = 0;
  let lastSig = "";
  const parenStack = [];
  const curMarkupBase = () => (braceStack.length > 0 ? braceStack[braceStack.length - 1].markupBase : 0);
  const inMarkupProse = () => !(lastLt > lastGt) && markupStack.length > curMarkupBase();
  const pushBraceFrame = (kind) => {
    braceStack.push({
      kind,
      markupBase: markupStack.length,
      savedLt: lastLt,
      savedGt: lastGt,
      savedTag: curTagName,
      savedLower: curTagIsLower,
      savedHas: curTagHasContent,
      savedGen: genericDepth,
      savedDir: dirBrack,
      savedParen: tagParen,
    });
    lastLt = -1;
    lastGt = -1;
    curTagName = "";
    curTagIsLower = false;
    curTagHasContent = false;
    genericDepth = 0;
    dirBrack = 0;
    tagParen = 0;
  };
  for (let k = 0; k < tail.length; k++) {
    const c = tail[k];
    if (q) {
      if ((braceStack.length > 0 || dirBrack > 0 || qIsJs) && c === "\\" && k + 1 < tail.length) {
        k += quotedEscLen(tail, k, tail.length) - 1;
        continue;
      }
      if (q === "`" && c === "$" && k + 1 < tail.length && tail[k + 1] === "{") {
        pushBraceFrame("tpl");
        q = null;
        qIsJs = false;
        lastSig = "{";
        k++;
        continue;
      }
      if (c === q || (qIsJs && q !== "`" && c === "\n")) {
        q = null;
        qIsJs = false;
        lastSig = c;
      }
      continue;
    }
    if (braceStack.length === 0 && c === "\n" && dirBrack > 0) {
      dirBrack = 0;
    }
    if (inMarkupProse()) {
      if (c === "{") {
        pushBraceFrame("child");
        lastSig = "{";
      } else if (c === "<") {
        if (tail.startsWith("<!--", k)) {
          const ce = tail.indexOf("-->", k + 4);
          k = ce === -1 ? tail.length : ce + 2;
          lastSig = ">";
        } else if (tail[k + 1] === "/") {
          const cm = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(tail.slice(k, Math.min(tail.length, k + 80)));
          if (cm) {
            const ct = (cm[1] || "").toLowerCase();
            const minBase = curMarkupBase();
            if (!ct) {
              if (markupStack.length > minBase) markupStack.pop();
            } else {
              for (let mk = markupStack.length - 1; mk >= minBase; mk--) {
                if (markupStack[mk] === ct) {
                  markupStack.length = mk;
                  break;
                }
              }
            }
            k += cm[0].length - 1;
            lastSig = ">";
          }
        } else if (tail[k + 1] === ">") {
          markupStack.push("");
          k++;
          lastSig = ">";
        } else if (/[A-Za-z]/.test(tail[k + 1] || "")) {
          const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/>])/.exec(tail.slice(k, Math.min(tail.length, k + 64)));
          if (tm) {
            lastLt = k;
            curTagName = tm[1].toLowerCase();
            curTagIsLower = /^[a-z]/.test(tm[1]);
            curTagHasContent = false;
            genericDepth = 0;
            dirBrack = 0;
            tagParen = 0;
            lastSig = "<";
          }
        }
      }
      continue;
    }
    if (lastLt > lastGt && k > lastLt + curTagName.length + 1 && !/[\s/>]/.test(c)) {
      curTagHasContent = true;
    }
    if (braceStack.length > 0 || !(lastLt > lastGt)) {
      if (c === "/" && tail[k + 1] === "*") {
        const ce = tail.indexOf("*/", k + 2);
        k = ce === -1 ? tail.length : ce + 1;
        continue;
      }
      if (c === "/" && tail[k + 1] === "/") {
        const nl = tail.indexOf("\n", k + 2);
        k = nl === -1 ? tail.length : nl;
        lastSig = "";
        continue;
      }
      const reEnd = skipJsRegexInExpr(tail, k, lastSig, 0);
      if (reEnd !== -1 && reEnd <= tail.length) {
        lastSig = "/";
        k = reEnd - 1;
        continue;
      }
    }
    if (c === '"' || c === "'" || c === "`") {
      if (braceStack.length > 0) {
        q = c;
        qIsJs = true;
      } else if (lastLt > lastGt && (c === '"' || c === "'")) {
        q = c;
        qIsJs = false;
      } else {
        const isContract = isProseContractionQuote(tail, k, 0);
        const canStartJsStr =
          !isContract &&
          (lastSig === "" ||
            lastSig === "control)" ||
            /[=([,:;?+&|!~{}]/.test(lastSig) ||
            /(?:^|[^\w$.])(?:return|case|default|throw|in|of|instanceof|typeof|void|delete|else|do|await|yield|as|from|import|export|extends|is|infer|satisfies|keyof|new|get|set|static|async|readonly|accessor|override|abstract|declare|public|private|protected)\s*$|=>\s*$/.test(
              tail.slice(Math.max(0, k - 24), k)
            ));
        if (canStartJsStr) {
          q = c;
          qIsJs = true;
        }
      }
      lastSig = c;
    } else if (c === "{") {
      if (braceStack.length > 0 || lastLt > lastGt || markupStack.length > 0) {
        pushBraceFrame(lastLt > lastGt ? "attr" : markupStack.length > curMarkupBase() ? "child" : "js");
      }
      lastSig = "{";
    } else if (c === "}") {
      if (braceStack.length > 0) {
        const bf = braceStack.pop();
        markupStack.length = bf.markupBase;
        lastLt = bf.savedLt;
        lastGt = bf.savedGt;
        curTagName = bf.savedTag;
        curTagIsLower = bf.savedLower;
        curTagHasContent = bf.savedHas;
        genericDepth = bf.savedGen;
        dirBrack = bf.savedDir;
        tagParen = bf.savedParen;
        if (bf.kind === "tpl") {
          q = "`";
          qIsJs = true;
        }
      }
      lastSig = "}";
    } else if (c === "(" && (braceStack.length > 0 || !(lastLt > lastGt))) {
      parenStack.push(isCtrlParenAt(tail, k, 0, true));
      lastSig = "(";
    } else if (c === ")" && (braceStack.length > 0 || !(lastLt > lastGt))) {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
    } else if (dirBrack === 0 && lastLt > lastGt && c === "(") {
      tagParen++;
      lastSig = "(";
    } else if (dirBrack === 0 && lastLt > lastGt && c === ")") {
      if (tagParen > 0) {
        tagParen--;
      } else {
        lastLt = -1;
        curTagName = "";
        curTagIsLower = false;
        curTagHasContent = false;
        genericDepth = 0;
        dirBrack = 0;
        tagParen = 0;
      }
      lastSig = ")";
    } else if (
      c === "[" &&
      lastLt > lastGt &&
      genericDepth === 0 &&
      canOpenTagDirectiveBracket(true, dirBrack, tail.slice(lastLt + 1, k))
    ) {
      dirBrack++;
      lastSig = "[";
    } else if (c === "]" && dirBrack > 0) {
      dirBrack--;
      lastSig = "]";
    } else if (c === "<") {
      if (dirBrack > 0) {
        lastSig = "<";
      } else if (!(lastLt > lastGt) && tail[k + 1] === ">" && isJsxStartAllowedAt(tail, k, lastSig, 0)) {
        markupStack.push("");
        k++;
        lastSig = ">";
      } else if (!(lastLt > lastGt) && tail[k + 1] === "/") {
        const cm = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(tail.slice(k, Math.min(tail.length, k + 80)));
        if (cm) {
          k += cm[0].length - 1;
          lastSig = ">";
        } else {
          lastSig = "<";
        }
      } else {
        const immediatePrevCh = k > 0 ? tail[k - 1] : "";
        let pIdx = k - 1;
        while (pIdx >= 0 && (tail[pIdx] === " " || tail[pIdx] === "\t")) pIdx--;
        const prevCh = pIdx >= 0 ? tail[pIdx] : "";
        const isJsKw =
          /[A-Za-z]/.test(prevCh) &&
          /(?:^|[^\w$.])(?:return|case|throw|else|default|yield|await|void)$/.test(tail.slice(Math.max(0, pIdx - 15), pIdx + 1));
        const blockedByOperand = !isJsKw && /[A-Za-z0-9_$\]\])]/.test(prevCh);
        if (
          lastLt > lastGt &&
          (genericDepth > 0 || (/[A-Za-z0-9_$.]/.test(immediatePrevCh) && !/\s/.test(tail.slice(lastLt + 1, k))))
        ) {
          genericDepth++;
        } else if (!blockedByOperand && /[A-Za-z]/.test(tail[k + 1] || "")) {
          const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)/.exec(tail.slice(k, Math.min(tail.length, k + 64)));
          lastLt = k;
          curTagName = tm ? tm[1].toLowerCase() : "";
          curTagIsLower = /^[a-z]/.test(tail[k + 1] || "");
          curTagHasContent = false;
          genericDepth = 0;
          dirBrack = 0;
          tagParen = 0;
        }
        lastSig = "<";
      }
    } else if (c === ">" && !(k > 0 && tail[k - 1] === "=")) {
      if (dirBrack === 0) {
        if (genericDepth > 0) genericDepth--;
        else {
          if (lastLt > lastGt && curTagName) {
            let pEnd = k - 1;
            while (pEnd > lastLt && /\s/.test(tail[pEnd])) pEnd--;
            const isSelf = pEnd > lastLt && tail[pEnd] === "/";
            const isVoid = curTagIsLower && VOID_HTML_TAGS.has(curTagName);
            const tagInner = tail.slice(lastLt + 1, k);
            const isGeneric =
              /(?:^|\s)extends(?:\s|$)/.test(tagInner) ||
              (!curTagHasContent && /^\s*\([^)]*\)\s*(?:=>|:)/.test(tail.slice(k + 1, Math.min(tail.length, k + 256))));
            const isRawLowerTag = curTagIsLower && (curTagName === "script" || curTagName === "style");
            if (!isSelf && !isVoid && !isRawLowerTag && !isGeneric) {
              markupStack.push(curTagName);
            }
          }
          lastGt = k;
          curTagName = "";
          curTagIsLower = false;
          curTagHasContent = false;
        }
      }
      lastSig = ">";
    } else if (
      dirBrack === 0 &&
      genericDepth === 0 &&
      lastLt > lastGt &&
      (c === ";" ||
        (c === "=" && tail[k + 1] === ">") ||
        c === "," ||
        (c === "&" && tail[k + 1] === "&") ||
        (c === "|" && tail[k + 1] === "|") ||
        (c === "=" && tail[k + 1] === "=" && (k === 0 || tail[k - 1] !== "=")) ||
        (c === "!" && tail[k + 1] === "=") ||
        (c === "?" && /\s/.test(tail[k - 1] || "") && /\s/.test(tail[k + 1] || "")))
    ) {
      lastLt = -1;
      curTagName = "";
      curTagIsLower = false;
      curTagHasContent = false;
      genericDepth = 0;
      dirBrack = 0;
      tagParen = 0;
      lastSig = c === "=" && tail[k + 1] === ">" ? "=>" : c;
    } else if (!/\s/.test(c)) {
      lastSig = c === ">" && k > 0 && tail[k - 1] === "=" ? "=>" : c;
    }
  }
  if (!(lastLt !== -1 && lastLt > lastGt && braceStack.length === 0 && dirBrack === 0 && tagParen === 0)) return false;
  const assignLine = tail.slice(tail.lastIndexOf("\n") + 1).trim();
  if (/^(?:export\s+)?(?:const|let|var|return)\s+[A-Za-z_$][\w$]*\s*=$/.test(assignLine)) return false;
  return true;
}

function findOpenHtmlAttrQuote(candBody) {
  let inTag = false;
  let sawEq = false;
  let brace = 0;
  let exprFromEq = false;
  let attrQ = null;
  const tplBraces = [];
  for (let k = 0; k < candBody.length; k++) {
    const c = candBody[k];
    if (attrQ) {
      if (brace > 0 && c === "\\" && k + 1 < candBody.length) {
        k++;
        continue;
      }
      if (attrQ === "`" && c === "$" && k + 1 < candBody.length && candBody[k + 1] === "{") {
        tplBraces.push(brace);
        brace++;
        attrQ = null;
        k++;
        continue;
      }
      if (c === attrQ) {
        attrQ = null;
        sawEq = false;
      }
      continue;
    }
    if (brace > 0) {
      if (c === '"' || c === "'" || c === "`") attrQ = c;
      else if (c === "{") brace++;
      else if (c === "}") {
        if (tplBraces.length > 0 && brace - 1 === tplBraces[tplBraces.length - 1]) {
          tplBraces.pop();
          brace--;
          attrQ = "`";
        } else {
          brace--;
          if (brace === 0) {
            sawEq = false;
            exprFromEq = false;
          }
        }
      }
      continue;
    }
    if (c === "<" && /[A-Za-z]/.test(candBody[k + 1] || "")) {
      inTag = true;
      sawEq = false;
      exprFromEq = false;
    } else if (c === ">" && !(k > 0 && candBody[k - 1] === "=")) {
      inTag = false;
      sawEq = false;
      exprFromEq = false;
    } else if (inTag) {
      if (c === "=") sawEq = true;
      else if (c === "{") {
        if (sawEq) exprFromEq = true;
        brace++;
      } else if ((c === '"' || c === "'" || c === "`") && sawEq) {
        attrQ = c;
      } else if (!/\s/.test(c) && sawEq) {
        sawEq = false;
      }
    }
  }
  return inTag && attrQ && (brace === 0 || (brace === 1 && exprFromEq)) ? attrQ : null;
}

/**
 * Strip block comments (`/* ... *\/`), HTML comments (`<!-- ... -->`), and JS line
 * comments (`// ...` outside strings, regex literals, and CSS `url(...)`) while preserving exact lines.
 */
function canOpenTagDirectiveBracket(allowGenerics, brack, nonExpr) {
  if (!allowGenerics || brack > 0) return true;
  let d = 0;
  let q = null;
  let k = nonExpr.length - 1;
  while (k >= 0) {
    const ch = nonExpr[k];
    if (q) {
      if (ch === q && !(k > 0 && nonExpr[k - 1] === "\\")) q = null;
      k--;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      k--;
      continue;
    }
    if (ch === "]") {
      d++;
      k--;
      continue;
    }
    if (ch === "[") {
      d--;
      if (d < 0) return false;
      k--;
      continue;
    }
    if (d === 0) {
      if (/\s/.test(ch)) break;
      if (ch === "=" || ch === "<" || ch === ">") return false;
    }
    k--;
  }
  if (d !== 0 || q !== null || k < 0) return false;
  return /^(?:[:@]|[A-Za-z][A-Za-z0-9_.-]*:)/.test(nonExpr.slice(k + 1));
}

function inspectIncompleteOpenTagPrefix(s, ltIdx = 0, allowGenerics = true, allowUnquotedAttr = !allowGenerics) {
  const om = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/<]|$)/.exec(s.slice(ltIdx, ltIdx + 64));
  if (!om) return null;
  const rawTag = om[1];
  let j = ltIdx + 1 + rawTag.length;
  if (s[j] === "<") {
    if (!allowGenerics || (!/^[A-Z]/.test(rawTag) && !rawTag.includes("."))) return null;
    let gq = null;
    let gAngle = 1;
    let gParen = 0;
    let gBrack = 0;
    let gBrace = 0;
    let gk = j + 1;
    while (gk < s.length && gAngle > 0) {
      const gc = s[gk];
      if (gq) {
        if (gc === "\\" && gk + 1 < s.length) {
          gk += quotedEscLen(s, gk, s.length);
          continue;
        }
        if (gc === gq || (gq !== "`" && gc === "\n")) gq = null;
        gk++;
        continue;
      }
      if (gc === "/" && s[gk + 1] === "*") {
        const ce = s.indexOf("*/", gk + 2);
        if (ce === -1) return { incomplete: true, exprStart: -1 };
        gk = ce + 2;
        continue;
      }
      if (gc === "/" && s[gk + 1] === "/") {
        const nl = s.indexOf("\n", gk + 2);
        if (nl === -1) return { incomplete: true, exprStart: -1 };
        gk = nl + 1;
        continue;
      }
      if (gc === '"' || gc === "'" || gc === "`") gq = gc;
      else if (gc === "(") gParen++;
      else if (gc === ")") gParen = Math.max(0, gParen - 1);
      else if (gc === "[") gBrack++;
      else if (gc === "]") gBrack = Math.max(0, gBrack - 1);
      else if (gc === "{") gBrace++;
      else if (gc === "}") gBrace = Math.max(0, gBrace - 1);
      else if (gParen === 0 && gBrack === 0 && gBrace === 0) {
        if (gc === "<") gAngle++;
        else if (gc === ">" && s[gk - 1] !== "=") gAngle--;
        else if (gc === ";") return null;
      }
      gk++;
    }
    if (gAngle > 0) return { incomplete: true, exprStart: -1 };
    if (gk < s.length && !/[\s/>]/.test(s[gk])) return null;
    j = gk;
  }
  let afterTagNameIdx = j;
  if (!allowUnquotedAttr) {
    afterTagNameIdx = skipJsWsAndComments(s, j);
  } else {
    while (afterTagNameIdx < s.length && /\s/.test(s[afterTagNameIdx])) afterTagNameIdx++;
  }
  if (s[afterTagNameIdx] === "=") return null;
  let q = null;
  let qInBracket = false;
  let nonExpr = "";
  let brack = 0;
  let awaitingAttrVal = false;
  let inUnquotedAttrVal = false;
  while (j < s.length) {
    const c = s[j];
    if (q) {
      if (qInBracket && c === "\\" && j + 1 < s.length) {
        j += 2;
        continue;
      }
      if (c === q) {
        q = null;
        qInBracket = false;
        awaitingAttrVal = false;
        inUnquotedAttrVal = false;
      }
      j++;
      continue;
    }
    const inSfcBracket = brack > 0;
    if (c === "\n" && inSfcBracket) return null;
    if (allowGenerics && !allowUnquotedAttr && !inSfcBracket && !inUnquotedAttrVal && !awaitingAttrVal) {
      if (c === "/" && s[j + 1] === "*") {
        const ce = s.indexOf("*/", j + 2);
        if (ce === -1) return { incomplete: true, exprStart: -1 };
        nonExpr += " ";
        j = ce + 2;
        continue;
      }
      if (c === "/" && s[j + 1] === "/") {
        const nl = s.indexOf("\n", j + 2);
        if (nl === -1) return { incomplete: true, exprStart: -1 };
        nonExpr += "\n";
        j = nl + 1;
        continue;
      }
    }
    if (c === '"' || c === "'") {
      if (inUnquotedAttrVal || (!inSfcBracket && !/=\s*$/.test(nonExpr))) return null;
      awaitingAttrVal = false;
      q = c;
      qInBracket = inSfcBracket;
      nonExpr += " ";
      j++;
      continue;
    }
    if (c === "{") {
      awaitingAttrVal = false;
      inUnquotedAttrVal = false;
      const be = findBalancedDelimEndSimple(s, j, "{", "}", allowGenerics);
      if (be === -1) {
        return { incomplete: true, exprStart: inSfcBracket ? -1 : j + 1 };
      }
      nonExpr += " ";
      j = be + 1;
      continue;
    }
    if (!inSfcBracket && inUnquotedAttrVal) {
      if (/\s/.test(c)) {
        inUnquotedAttrVal = false;
        nonExpr += c;
        j++;
        continue;
      }
      if (c === "<" || c === ">" || c === "`") return null;
      nonExpr += c;
      j++;
      continue;
    }
    if (!inSfcBracket && awaitingAttrVal) {
      if (/\s/.test(c)) {
        nonExpr += c;
        j++;
        continue;
      }
      if (c === "<" || c === ">" || c === ";" || c === "`") return null;
      awaitingAttrVal = false;
      inUnquotedAttrVal = true;
      nonExpr += c;
      j++;
      continue;
    }
    if (c === "[" && canOpenTagDirectiveBracket(allowGenerics, brack, nonExpr)) {
      brack++;
      nonExpr += c;
      j++;
      continue;
    }
    if (c === "]" && brack > 0) {
      brack--;
      nonExpr += c;
      j++;
      continue;
    }
    if (c === "<" || c === ";") {
      return null;
    }
    if (!inSfcBracket && (c === ">" || c === "," || c === "&" || c === "?" || c === "(" || c === ")" || c === "[" || c === "`")) {
      return null;
    }
    if (!inSfcBracket && c === "=" && s[j + 1] === ">") return null;
    const isSvelteModifierPipe =
      c === "|" &&
      s[j + 1] !== "|" &&
      /(?:^|\s)[A-Za-z][A-Za-z0-9_-]*:(?:--)?[A-Za-z0-9_-]+(?:\|[A-Za-z0-9_-]+)*$/.test(nonExpr.slice(-96)) &&
      /^(?:[A-Za-z0-9_-]*(?:\s*(?:=|\/?>|\s)|\|)|[A-Za-z0-9_-]*$)/.test(s.slice(j + 1, j + 48));
    if (c === "|" && !inSfcBracket && !isSvelteModifierPipe) return null;
    if (
      !inSfcBracket &&
      allowUnquotedAttr &&
      c === "=" &&
      /[A-Za-z0-9_:-]\s*$/.test(nonExpr) &&
      s[j + 1] !== "=" &&
      s[j + 1] !== ">"
    ) {
      awaitingAttrVal = true;
    }
    nonExpr += c;
    j++;
  }
  return { incomplete: true, exprStart: -1 };
}

function findAstroFrontmatterEnd(srcText, fmBodyStart) {
  let q = null;
  let lastSig = "";
  const parenStack = [];
  const tplBraceDepths = [];
  let k = fmBodyStart;
  while (k < srcText.length) {
    const ch = srcText[k];
    if (q) {
      if (ch === "\\" && k + 1 < srcText.length) {
        k += quotedEscLen(srcText, k, srcText.length);
        continue;
      }
      if (q === "`" && ch === "$" && k + 1 < srcText.length && srcText[k + 1] === "{") {
        tplBraceDepths.push(1);
        q = null;
        lastSig = "{";
        k += 2;
        continue;
      }
      if (ch === q || (q !== "`" && ch === "\n")) {
        q = null;
        lastSig = ch;
      }
      k++;
      continue;
    }
    if (tplBraceDepths.length === 0 && (k === fmBodyStart || srcText[k - 1] === "\n")) {
      const closeM = /^---(?=[ \t]*(?:\r?\n|$))/.exec(srcText.slice(k));
      if (closeM) {
        const lineEnd = srcText[k - 1] === "\n" ? (k >= 2 && srcText[k - 2] === "\r" ? k - 2 : k - 1) : k;
        return { lineEnd, fenceEnd: k + 3 };
      }
    }
    if (ch === "/" && srcText[k + 1] === "/") {
      const nl = srcText.indexOf("\n", k + 2);
      k = nl === -1 ? srcText.length : nl + 1;
      continue;
    }
    if (ch === "/" && srcText[k + 1] === "*") {
      const closeC = srcText.indexOf("*/", k + 2);
      k = closeC === -1 ? srcText.length : closeC + 2;
      continue;
    }
    const reEnd = skipJsRegexInExpr(srcText, k, lastSig, fmBodyStart, true, false);
    if (reEnd !== -1 && reEnd <= srcText.length) {
      lastSig = "/";
      k = reEnd;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      k++;
      continue;
    }
    if (ch === "`" && canStartJsTemplateLiteral(srcText, k, srcText.slice(Math.max(fmBodyStart, k - 4096), k), false, false)) {
      q = "`";
      k++;
      continue;
    }
    if (tplBraceDepths.length > 0) {
      if (ch === "{") {
        tplBraceDepths[tplBraceDepths.length - 1]++;
        lastSig = "{";
        k++;
        continue;
      }
      if (ch === "}") {
        tplBraceDepths[tplBraceDepths.length - 1]--;
        if (tplBraceDepths[tplBraceDepths.length - 1] === 0) {
          tplBraceDepths.pop();
          q = "`";
          lastSig = "}";
        } else {
          lastSig = "}";
        }
        k++;
        continue;
      }
    }
    if (ch === "(") {
      parenStack.push(isCtrlParenAt(srcText, k, fmBodyStart, false));
      lastSig = "(";
    } else if (ch === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
    } else if (!/\s/.test(ch)) {
      lastSig = ch === ">" && k > fmBodyStart && srcText[k - 1] === "=" ? "=>" : ch;
    }
    k++;
  }
  return null;
}

function isNonJsxTypeScriptPath(filePath) {
  return /\.(?:[cm]?ts)$/i.test(String(filePath || "").trim());
}

export function isNonJsxPath(filePath) {
  return /\.(?:[cm]?ts|css|scss|sass|less)$/i.test(String(filePath || "").trim());
}

function findBalancedOpenBack(str, closeIdx, openCh, closeCh, minStart = 0, allowJsx = true) {
  if (!str || closeIdx < minStart || closeIdx >= str.length || str[closeIdx] !== closeCh) return -1;
  let q = null;
  let lastSig = "";
  const tplBraceDepths = [];
  const pStack = [];
  const openStack = [];
  let k = minStart;
  while (k <= closeIdx) {
    const ch = str[k];
    if (q) {
      if (ch === "\\" && k + 1 <= closeIdx) {
        k += quotedEscLen(str, k, closeIdx + 1);
        continue;
      }
      if (q === "`" && ch === "$" && k + 1 <= closeIdx && str[k + 1] === "{") {
        tplBraceDepths.push(0);
        q = null;
        lastSig = "{";
        k += 2;
        continue;
      }
      if (ch === q || (q !== "`" && ch === "\n")) {
        q = null;
        lastSig = ch === "\n" ? "" : ch;
      }
      k++;
      continue;
    }
    if (ch === "/" && k + 1 <= closeIdx && str[k + 1] === "/") {
      const nl = str.indexOf("\n", k + 2);
      if (nl === -1 || nl >= closeIdx) return -1;
      k = nl + 1;
      continue;
    }
    if (ch === "/" && k + 1 <= closeIdx && str[k + 1] === "*") {
      const ce = str.indexOf("*/", k + 2);
      if (ce === -1 || ce + 2 > closeIdx) return -1;
      k = ce + 2;
      continue;
    }
    if (ch === "/") {
      const reEnd = skipJsRegexInExpr(str, k, lastSig, minStart, true, allowJsx);
      if (reEnd !== -1) {
        if (reEnd > closeIdx) return -1;
        lastSig = "/";
        k = reEnd;
        continue;
      }
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      if (ch === "'" && isProseContractionQuote(str, k, minStart, closeIdx + 1)) {
        k++;
        continue;
      }
      q = ch;
      lastSig = ch;
      k++;
      continue;
    }
    if (ch === "=" && k + 1 <= closeIdx && str[k + 1] === ">") {
      lastSig = "=>";
      k += 2;
      continue;
    }
    if (tplBraceDepths.length > 0) {
      if (ch === "{") {
        tplBraceDepths[tplBraceDepths.length - 1]++;
        if (openCh === "{") openStack.push(k);
        lastSig = "{";
        k++;
        continue;
      }
      if (ch === "}") {
        if (tplBraceDepths[tplBraceDepths.length - 1] === 0) {
          tplBraceDepths.pop();
          q = "`";
          lastSig = "`";
          k++;
          continue;
        }
        tplBraceDepths[tplBraceDepths.length - 1]--;
        if (closeCh === "}") {
          if (k === closeIdx) return openStack.length > 0 ? openStack.pop() : -1;
          if (openStack.length > 0) openStack.pop();
        }
        lastSig = "}";
        k++;
        continue;
      }
    }
    if (ch === openCh) {
      openStack.push(k);
      if (ch === "(") {
        pStack.push(isCtrlParenAt(str, k, minStart, allowJsx));
      }
      lastSig = ch;
      k++;
      continue;
    }
    if (ch === closeCh) {
      if (k === closeIdx) {
        return openStack.length > 0 ? openStack.pop() : -1;
      }
      if (openStack.length > 0) openStack.pop();
      if (ch === ")") {
        lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      } else {
        lastSig = ch;
      }
      k++;
      continue;
    }
    if (ch === "(") {
      pStack.push(isCtrlParenAt(str, k, minStart, allowJsx));
      lastSig = "(";
    } else if (ch === ")") {
      lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
    } else if (!/\s/.test(ch)) {
      lastSig = ch;
    }
    k++;
  }
  return -1;
}

const TEMPLATE_PREFIX_OP_RE =
  /(?:[=([,{}:?+&|!~;<*/%^+-]|=>|\b(?:return|throw|case|yield|await|of|in|instanceof|typeof|void|delete|default|else|do|new|extends|is|infer|as|satisfies))$/;
const isTemplatePrefixOp = (str, allowJsx = true) => {
  const trimmed = String(str || "").trimEnd();
  if (!trimmed) return false;
  if (trimmed.endsWith("...")) return true;
  if (TEMPLATE_PREFIX_OP_RE.test(trimmed)) return true;
  if (trimmed.endsWith(">")) {
    if (trimmed.endsWith("-->")) return false;
    if (!allowJsx) return true;
    return !isJsxTagCloseGt(trimmed, trimmed.length - 1, 0);
  }
  return false;
};

function canStartTemplateAfterPrefix(s, backtickIdx, effCtx, cleanCtxEnd, ctxLen, hasTrimmedNewline = false, allowJsx = true) {
  const effLsIdx = effCtx.lastIndexOf("\n") + 1;
  const lPfx = effCtx.slice(effLsIdx);
  const rawLsIdx = s.lastIndexOf("\n", backtickIdx - 1) + 1;
  const rawLinePfx = s.slice(rawLsIdx, backtickIdx);
  const isJsOpPfx = isTemplatePrefixOp(lPfx, allowJsx);
  const isGenericTpl = !isJsOpPfx && endsWithGenericTaggedTemplate(effCtx, effCtx.length, allowJsx);
  const isCtrlHeaderParenEnd = (ctxStr, closeParenIdx) => {
    const oIdx = findBalancedOpenBack(ctxStr, closeParenIdx, "(", ")", 0, allowJsx);
    if (oIdx === -1) return false;
    return isCtrlParenAt(ctxStr, oIdx, 0, allowJsx);
  };
  const findTrailingClosedJsxStart = (t) => {
    if (!allowJsx || !t.endsWith(">") || t.endsWith("-->") || !/(?:(?:^|[^*])\/|<\/[A-Za-z][A-Za-z0-9_.:-]*\s*|<\/)>$/.test(t)) return -1;
    const stack = [];
    let q = null;
    let lastSig = "";
    const pStack = [];
    let lastClosedStart = -1;
    let i = 0;
    while (i < t.length) {
      const ch = t[i];
      if (q) {
        if (ch === "\\" && i + 1 < t.length) {
          i += quotedEscLen(t, i, t.length);
          continue;
        }
        if (q === "`" && ch === "$" && i + 1 < t.length && t[i + 1] === "{") {
          stack.push({ kind: "brace", isTpl: true });
          q = null;
          lastSig = "{";
          i += 2;
          continue;
        }
        if (ch === q || (q !== "`" && ch === "\n")) {
          q = null;
          lastSig = ch;
        }
        i++;
        continue;
      }
      const top = stack.length > 0 ? stack[stack.length - 1] : null;
      if (top && top.kind === "markup") {
        if (ch === "{") {
          stack.push({ kind: "brace", isTpl: false });
          lastSig = "{";
          i++;
          continue;
        }
        if (ch === "<") {
          if (t.startsWith("<!--", i)) {
            const ce = t.indexOf("-->", i + 4);
            if (ce === -1) return -1;
            i = ce + 3;
            continue;
          }
          if (t.startsWith("</>", i)) {
            if (top.tag === "") {
              const closed = stack.pop();
              if (i + 3 === t.length && (stack.length === 0 || stack[stack.length - 1].kind !== "markup")) {
                lastClosedStart = closed.start;
              }
            }
            lastSig = ">";
            i += 3;
            continue;
          }
          const closeM = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)\s*>/.exec(t.slice(i, i + 80));
          if (closeM) {
            const ct = closeM[1].toLowerCase();
            let poppedStart = -1;
            for (let mk = stack.length - 1; mk >= 0; mk--) {
              if (stack[mk].kind !== "markup") break;
              if (stack[mk].tag === ct) {
                poppedStart = stack[mk].start;
                stack.length = mk;
                break;
              }
            }
            const closeEnd = i + closeM[0].length;
            if (poppedStart !== -1 && closeEnd === t.length && (stack.length === 0 || stack[stack.length - 1].kind !== "markup")) {
              lastClosedStart = poppedStart;
            }
            lastSig = ">";
            i = closeEnd;
            continue;
          }
          if (t.startsWith("<>", i)) {
            stack.push({ kind: "markup", tag: "", start: i });
            lastSig = ">";
            i += 2;
            continue;
          }
          const tagRes = parseMarkupOpenTagCore(t, i, true, false, {
            inCloseScan: true,
            preCtx: t.slice(Math.max(0, i - 32), i),
          });
          if (tagRes) {
            if (!tagRes.selfClosing) {
              const isLower = /^[a-z]/.test(tagRes.rawTag);
              if (tagRes.tag === "script" && isLower) {
                const closeInfo = findScriptCloseRaw(t, tagRes.end, false);
                if (!closeInfo) return -1;
                i = closeInfo.closeEnd;
                lastSig = ">";
                continue;
              }
              if (tagRes.tag === "style" && isLower) {
                let afterOpen = tagRes.end;
                while (afterOpen < t.length && /\s/.test(t[afterOpen])) afterOpen++;
                if (t[afterOpen] !== "{") {
                  const openTagText = t.slice(i, tagRes.end);
                  const isScss = /\blang\s*=\s*["']s[ca]ss["']/i.test(openTagText);
                  const closeInfo = findStyleCloseRaw(t, tagRes.end, isScss, false);
                  if (!closeInfo) return -1;
                  i = closeInfo.closeEnd;
                  lastSig = ">";
                  continue;
                }
              }
              if (!(isLower && VOID_HTML_TAGS.has(tagRes.tag))) {
                stack.push({ kind: "markup", tag: tagRes.tag, start: i });
              }
            }
            i = tagRes.end;
            lastSig = ">";
            continue;
          }
        }
        i++;
        continue;
      }
      if (ch === "/" && t[i + 1] === "/") {
        const nl = t.indexOf("\n", i + 2);
        i = nl === -1 ? t.length : nl + 1;
        continue;
      }
      if (ch === "/" && t[i + 1] === "*") {
        const ce = t.indexOf("*/", i + 2);
        i = ce === -1 ? t.length : ce + 2;
        continue;
      }
      if (ch === "/") {
        const reEnd = skipJsRegexInExpr(t, i, lastSig, 0);
        if (reEnd !== -1) {
          lastSig = "/";
          i = reEnd;
          continue;
        }
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        if (ch === "`") {
          if (t.indexOf("`", i + 1) !== -1) q = "`";
        } else {
          q = ch;
        }
        lastSig = ch;
        i++;
        continue;
      }
      if (ch === "<") {
        const canJsxHere =
          lastSig === "" ||
          lastSig === "control)" ||
          lastSig === "=>" ||
          lastSig === "kw" ||
          (lastSig.length === 1 && /[=([,{}:?+&|!~;><*/%^+-]/.test(lastSig));
        if (canJsxHere) {
          if (t.startsWith("<!--", i)) {
            const ce = t.indexOf("-->", i + 4);
            if (ce !== -1) {
              i = ce + 3;
              continue;
            }
          }
          if (t.startsWith("<>", i)) {
            stack.push({ kind: "markup", tag: "", start: i });
            lastSig = ">";
            i += 2;
            continue;
          }
          const tagRes = parseMarkupOpenTagCore(t, i, true, false, {
            inCloseScan: true,
            preCtx: t.slice(Math.max(0, i - 32), i),
          });
          if (tagRes) {
            const isLower = /^[a-z]/.test(tagRes.rawTag);
            if (!tagRes.selfClosing && tagRes.tag === "script" && isLower) {
              const closeInfo = findScriptCloseRaw(t, tagRes.end, false);
              if (!closeInfo) return -1;
              if (closeInfo.closeEnd === t.length) lastClosedStart = i;
              lastSig = ">";
              i = closeInfo.closeEnd;
              continue;
            }
            if (!tagRes.selfClosing && tagRes.tag === "style" && isLower) {
              let afterOpen = tagRes.end;
              while (afterOpen < t.length && /\s/.test(t[afterOpen])) afterOpen++;
              if (t[afterOpen] !== "{") {
                const openTagText = t.slice(i, tagRes.end);
                const isScss = /\blang\s*=\s*["']s[ca]ss["']/i.test(openTagText);
                const closeInfo = findStyleCloseRaw(t, tagRes.end, isScss, false);
                if (!closeInfo) return -1;
                if (closeInfo.closeEnd === t.length) lastClosedStart = i;
                lastSig = ">";
                i = closeInfo.closeEnd;
                continue;
              }
            }
            if (tagRes.selfClosing || (isLower && VOID_HTML_TAGS.has(tagRes.tag))) {
              if (tagRes.end === t.length) lastClosedStart = i;
            } else {
              stack.push({ kind: "markup", tag: tagRes.tag, start: i });
            }
            lastSig = ">";
            i = tagRes.end;
            continue;
          }
        }
      }
      if (/[A-Za-z_$]/.test(ch)) {
        const beforeKw = skipWsAndJsCommentsBack(t, i - 1, 0, allowJsx);
        const isMem = beforeKw >= 0 && (t[beforeKw] === "." || t[beforeKw] === "#");
        let wEnd = i + 1;
        while (wEnd < t.length && /[\w$]/.test(t[wEnd])) wEnd++;
        const word = t.slice(i, wEnd);
        lastSig =
          !isMem && /^(?:return|throw|case|default|yield|await|else|do|void)$/.test(word)
            ? "kw"
            : "id";
        i = wEnd;
        continue;
      }
      if (ch === "(") {
        pStack.push(isCtrlParenAt(t, i, 0, true));
        lastSig = "(";
      } else if (ch === ")") {
        lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      } else if (ch === "{") {
        stack.push({ kind: "brace", isTpl: false });
        lastSig = "{";
      } else if (ch === "}") {
        if (top && top.kind === "brace") {
          stack.pop();
          if (top.isTpl) {
            q = "`";
            lastSig = "{";
            i++;
            continue;
          }
        }
        lastSig = "}";
      } else if (ch === "=" && t[i + 1] === ">") {
        lastSig = "=>";
        i += 2;
        continue;
      } else if (!/\s/.test(ch)) {
        lastSig = ch;
      }
      i++;
    }
    return lastClosedStart;
  };
  const isAsiStmtEnd = (str) => {
    const t = String(str || "").trimEnd();
    if (!t || isTemplatePrefixOp(t, allowJsx)) return true;
    if (/["'`)\]\d]$/.test(t)) return true;
    const jsxStart = findTrailingClosedJsxStart(t);
    if (jsxStart !== -1) {
      const prevEnd = skipWsAndJsCommentsBack(t, jsxStart - 1, 0, allowJsx);
      const beforeElem = prevEnd >= 0 ? t.slice(0, prevEnd + 1).trimEnd() : "";
      if (
        beforeElem !== "" &&
        (isTemplatePrefixOp(beforeElem, allowJsx) ||
          (beforeElem.endsWith(")") && isCtrlHeaderParenEnd(beforeElem, beforeElem.length - 1)))
      ) {
        return true;
      }
    }
    const idM = /(?:^|[^\w$])([A-Za-z_$][\w$]*)$/.exec(t);
    if (!idM) return false;
    if (!/^(?:if|for|while|with|catch|function|class|interface|type|enum|import|export)$/.test(idM[1])) return true;
    const beforeId = skipWsAndJsCommentsBack(t, t.length - idM[1].length - 1, 0, allowJsx);
    if (beforeId < 0) return false;
    if (t[beforeId] === "#") return true;
    return t[beforeId] === "." && !(beforeId >= 2 && t[beforeId - 1] === "." && t[beforeId - 2] === ".");
  };
  const prevStmtBeforeLine = () => {
    if (effLsIdx <= 0) return "";
    const prevEnd = skipWsAndJsCommentsBack(effCtx, effLsIdx - 1, 0, allowJsx);
    return prevEnd >= 0 ? effCtx.slice(0, prevEnd + 1).trimEnd() : "";
  };
  const walkCalleeChainFrom = (startPos, refIdx) => {
    let cp = startPos;
    while (cp >= 0) {
      while (cp >= 0 && /\s/.test(effCtx[cp])) cp--;
      if (cp < 0) break;
      if (effCtx[cp] === "]") {
        const po = findBalancedOpenBack(effCtx, cp, "[", "]", 0, allowJsx);
        if (po === -1) break;
        cp = po - 1;
      } else if (effCtx[cp] === ")") {
        if (isCtrlHeaderParenEnd(effCtx, cp)) break;
        const po = findBalancedOpenBack(effCtx, cp, "(", ")", 0, allowJsx);
        if (po === -1) break;
        cp = po - 1;
      } else if (effCtx[cp] === ">" && cp > 0 && effCtx[cp - 1] !== "=") {
        const po = findBalancedOpenBack(effCtx, cp, "<", ">", 0, allowJsx);
        if (po === -1) break;
        cp = po - 1;
      } else if (/[\w$]/.test(effCtx[cp])) {
        while (cp >= 0 && /[\w$]/.test(effCtx[cp])) cp--;
        if (cp >= 0 && effCtx[cp] === "#") cp--;
        let dotPos = cp;
        while (dotPos >= 0 && /\s/.test(effCtx[dotPos])) dotPos--;
        if (dotPos >= 0 && effCtx[dotPos] === ".") {
          if (dotPos > 0 && effCtx[dotPos - 1] === "?") dotPos--;
          cp = dotPos - 1;
          continue;
        }
        break;
      } else {
        break;
      }
    }
    const cleanChainEnd = skipWsAndJsCommentsBack(effCtx, cp, 0, allowJsx);
    const beforeChain = cleanChainEnd >= 0 ? effCtx.slice(0, cleanChainEnd + 1).trimEnd() : "";
    if (effLsIdx > 0 && /\n/.test(effCtx.slice(Math.max(0, cleanChainEnd + 1), refIdx))) {
      return isAsiStmtEnd(beforeChain);
    }
    return (
      beforeChain === "" ||
      isTemplatePrefixOp(beforeChain, allowJsx) ||
      (beforeChain.endsWith(")") && isCtrlHeaderParenEnd(beforeChain, beforeChain.length - 1))
    );
  };
  if (lPfx.trim() === "" || (hasTrimmedNewline && rawLinePfx.trim() === "")) {
    const before = effCtx.trimEnd();
    if (before === "") return true;
    if (isGenericTpl) return true;
    if (hasTrimmedNewline && rawLinePfx.trim() === "") return isAsiStmtEnd(before);
    if (effLsIdx > 0) return isAsiStmtEnd(prevStmtBeforeLine());
    return isTemplatePrefixOp(before, allowJsx);
  }
  if (isJsOpPfx || isGenericTpl) return true;
  if (/[\])][ \t]*$/.test(lPfx)) {
    const trailLen = lPfx.length - lPfx.trimEnd().length;
    const bEnd = effCtx.length - 1 - trailLen;
    const closeCh = effCtx[bEnd];
    const openCh = closeCh === "]" ? "[" : "(";
    const openIdx = findBalancedOpenBack(effCtx, bEnd, openCh, closeCh, 0, allowJsx);
    if (openIdx !== -1) {
      if (closeCh === ")") {
        if (isCtrlParenAt(effCtx, openIdx, 0, allowJsx)) return true;
      }
      const preOpen = skipWsAndJsCommentsBack(effCtx, openIdx - 1, 0, allowJsx);
      if (preOpen >= 0 && effCtx[preOpen] === ")" && isCtrlHeaderParenEnd(effCtx, preOpen)) return true;
      if (preOpen >= 0 && /[\w$)\]>]/.test(effCtx[preOpen])) {
        if (trailLen === 0 && cleanCtxEnd === ctxLen && rawLinePfx.length === rawLinePfx.trimEnd().length) return true;
        return walkCalleeChainFrom(preOpen, openIdx);
      }
      if (closeCh === ")") {
        const beforeOpen = preOpen >= 0 ? effCtx.slice(0, preOpen + 1).trimEnd() : "";
        if (beforeOpen === "" || isTemplatePrefixOp(beforeOpen, allowJsx)) return true;
        if (effLsIdx > 0 && /\n/.test(effCtx.slice(Math.max(0, preOpen + 1), openIdx))) {
          return isAsiStmtEnd(beforeOpen);
        }
      }
    }
  }
  const tagM = /(?:(?:^|[^\w$<>#])#?[A-Za-z_$][\w$]*(?:\??\.\s*#?[A-Za-z_$][\w$]*)*|\))([ \t]*)$/.exec(lPfx);
  if (!tagM) return false;
  const lPfxTrim = lPfx.trimEnd();
  const kwTagM = /(?:^|[^\w$])(if|else|for|while|with|do|try|finally)$/.exec(lPfxTrim);
  if (kwTagM) {
    const kwStartInEff = effLsIdx + lPfxTrim.length - kwTagM[1].length;
    const beforeKwIdx = skipWsAndJsCommentsBack(effCtx, kwStartInEff - 1, 0, allowJsx);
    const isMemberTag =
      beforeKwIdx >= 0 &&
      (effCtx[beforeKwIdx] === "#" ||
        (effCtx[beforeKwIdx] === "." &&
          !(beforeKwIdx >= 2 && effCtx[beforeKwIdx - 1] === "." && effCtx[beforeKwIdx - 2] === ".")));
    if (!isMemberTag) return false;
  }
  if (tagM[1].length === 0 && cleanCtxEnd === ctxLen && rawLinePfx.length === rawLinePfx.trimEnd().length) return true;
  const rawStrippedTag = lPfx.replace(/(?:#?[A-Za-z_$][\w$]*(?:\??\.\s*#?[A-Za-z_$][\w$]*)*|\))[ \t]*$/, "");
  const strippedTagEnd = skipWsAndJsCommentsBack(rawStrippedTag, rawStrippedTag.length - 1, 0, allowJsx);
  const strippedTag = strippedTagEnd >= 0 ? rawStrippedTag.slice(0, strippedTagEnd + 1).trimEnd() : "";
  if (strippedTag.endsWith(".") && !strippedTag.endsWith("...")) {
    const preDotOffset = strippedTag.length >= 2 && strippedTag[strippedTag.length - 2] === "?" ? 3 : 2;
    return walkCalleeChainFrom(effLsIdx + strippedTag.length - preDotOffset, effLsIdx + strippedTag.length);
  }
  if (strippedTag === "") {
    if (effLsIdx > 0) {
      const prev = prevStmtBeforeLine();
      if (prev.endsWith(".") && !prev.endsWith("...")) {
        const prevDotIdx = skipWsAndJsCommentsBack(effCtx, effLsIdx - 1, 0, allowJsx);
        const preDotIdx = prevDotIdx >= 1 && effCtx[prevDotIdx - 1] === "?" ? prevDotIdx - 2 : prevDotIdx - 1;
        return walkCalleeChainFrom(preDotIdx, prevDotIdx);
      }
      return isAsiStmtEnd(prev);
    }
    return effCtx.slice(0, effLsIdx).trimEnd() === "";
  }
  return (
    isTemplatePrefixOp(strippedTag, allowJsx) ||
    (strippedTag.endsWith(")") && isCtrlHeaderParenEnd(strippedTag, strippedTag.length - 1))
  );
}

function canStartBacktickAfterJsContext(s, backtickIdx, ctx, allowJsx = true) {
  const cleanCtxEnd = skipWsAndJsCommentsBack(ctx, ctx.length - 1, 0, allowJsx) + 1;
  const effCtx = ctx.slice(0, cleanCtxEnd);
  return canStartTemplateAfterPrefix(s, backtickIdx, effCtx, cleanCtxEnd, ctx.length, /\n/.test(ctx.slice(cleanCtxEnd)), allowJsx);
}

// C4: ASCII characters the comment scan has a branch for; every other character only updates lastSig.
const SCAN_COMMENTS_SPECIAL = new Uint8Array(128);
for (const ch of "\\'\"`/<>uU(){}") SCAN_COMMENTS_SPECIAL[ch.charCodeAt(0)] = 1;

// C4: `/\s/.test(ch)` for a one-code-unit string without running the regex on ASCII.
function isWsChar(ch) {
  const c = ch.charCodeAt(0);
  return c < 128 ? c === 32 || (c >= 9 && c <= 13) : /\s/.test(ch);
}

// C4: same text as `chars.slice(a, b).join("")`, read from the source string instead of copied char by char. `masks` lists the
// ascending, disjoint [start, end, maskedText] ranges where `chars` no longer equals `src`.
function maskedCharsStr(src, chars, masks, a, b) {
  if (!masks || a < 0 || b < 0) return chars.slice(a, b).join("");
  if (b > src.length) b = src.length;
  if (a >= b) return "";
  let hi = masks.length - 1;
  while (hi >= 0 && masks[hi][0] >= b) hi--;
  if (hi < 0 || masks[hi][1] <= a) return src.slice(a, b);
  const parts = [];
  let cur = b;
  for (let k = hi; k >= 0 && masks[k][1] > a; k--) {
    const m = masks[k];
    const ms = Math.max(a, m[0]);
    const me = Math.min(b, m[1]);
    if (me < cur) parts.push(src.slice(me, cur));
    parts.push(m[2].slice(ms - m[0], me - m[0]));
    cur = ms;
  }
  if (a < cur) parts.push(src.slice(a, cur));
  return parts.reverse().join("");
}

function createOpenMarkupCursor(rawSrc, chars, options = {}, strAt = (a, b) => chars.slice(a, b).join("")) {
  const { isAstroPath, isMarkupSfc, braceExprs, mustacheExprs, allowJsx } = resolveMarkupSfcFlags(options);
  const hasExplicitNonAstroFile = Boolean(options?.filePath) && !isAstroPath;
  const ctxStack = [];
  let quote = null;
  let lastSig = "";
  const parenStack = [];
  let inRawTag = null;
  let rawTagCloseStart = -1;
  let rawTagCloseEnd = -1;
  let i = 0;
  let fmFenceEnd = -1;
  const allowFrontmatter = isAstroPath || !hasExplicitNonAstroFile;
  if (allowFrontmatter) {
    const fmOpenM = /^(?:\uFEFF)?[ \t\r\n]*---(?=[ \t]*(?:\r?\n|$))/.exec(rawSrc);
    if (fmOpenM) {
      const afterOpenLine = rawSrc.indexOf("\n", fmOpenM[0].length);
      if (afterOpenLine !== -1) {
        const fmClose = findAstroFrontmatterEnd(rawSrc, afterOpenLine + 1);
        if (fmClose) fmFenceEnd = fmClose.fenceEnd;
      }
    }
  }
  let sfcEntered = false;
  if (isMarkupSfc && fmFenceEnd === -1) {
    ctxStack.push({ kind: "markup", tag: "__sfc_root__" });
    sfcEntered = true;
  }

  const topFrame = () => (ctxStack.length > 0 ? ctxStack[ctxStack.length - 1] : null);
  const activeScriptJsx = () => {
    for (let k = ctxStack.length - 1; k >= 0; k--) {
      if (ctxStack[k].kind === "script_jsx") return { frame: ctxStack[k], idx: k };
    }
    return null;
  };
  const enteredScriptBodies = new Set();
  let scriptJsxDepth = 0;
  const enterScriptOrStyleTag = (tagRes, openTagText, bodyStartPos, allowJsxStyle = !isMarkupSfc) => {
    if (tagRes.tag === "script") enteredScriptBodies.add(bodyStartPos);
    if (tagRes.tag === "script" && /\blang\s*=\s*["'](?:jsx|tsx)["']/i.test(openTagText)) {
      const closeInfo = findScriptCloseRaw(rawSrc, bodyStartPos, true);
      scriptJsxDepth++;
      ctxStack.push({
        kind: "script_jsx",
        bodyStart: bodyStartPos,
        closeStart: closeInfo ? closeInfo.closeStart : -1,
        closeEnd: closeInfo ? closeInfo.closeEnd : -1,
      });
      return true;
    }
    inRawTag = tagRes.tag;
    const isScssRaw = tagRes.tag === "style" && /\blang\s*=\s*["']s[ca]ss["']/i.test(openTagText);
    const closeInfo =
      tagRes.tag === "script"
        ? findScriptCloseRaw(rawSrc, bodyStartPos)
        : findStyleCloseRaw(rawSrc, bodyStartPos, isScssRaw, allowJsxStyle);
    rawTagCloseStart = closeInfo ? closeInfo.closeStart : -1;
    rawTagCloseEnd = closeInfo ? closeInfo.closeEnd : -1;
    return false;
  };
  const isRcdataRaw = () => inRawTag === "title" || inRawTag === "textarea";
  const enterRcdataTag = (tagRes, bodyStartPos) => {
    inRawTag = tagRes.tag;
    const closeInfo = findRcdataCloseRaw(rawSrc, bodyStartPos, tagRes.tag);
    rawTagCloseStart = closeInfo ? closeInfo.closeStart : -1;
    rawTagCloseEnd = closeInfo ? closeInfo.closeEnd : -1;
  };
  const canOpenTagAt = (lt, pos) => {
    const c1 = (lt + 1 < pos && chars[lt + 1]) || "";
    return c1 === ">" || /[A-Za-z]/.test(c1);
  };
  const advanceTo = (pos) => {
    if (fmFenceEnd !== -1 && i < fmFenceEnd) {
      if (pos <= fmFenceEnd) return null;
      i = fmFenceEnd;
      lastSig = "";
      if (isMarkupSfc && !sfcEntered) {
        ctxStack.push({ kind: "markup", tag: "__sfc_root__" });
        sfcEntered = true;
      }
    }
    let partialOpenExprStart = -1;
    while (i < pos && i < chars.length) {
      if (inRawTag) {
        if (rawTagCloseEnd === -1) {
          i = pos;
          break;
        }
        if (pos < rawTagCloseEnd) {
          i = pos;
          break;
        }
        i = rawTagCloseEnd;
        inRawTag = null;
        rawTagCloseStart = -1;
        rawTagCloseEnd = -1;
        lastSig = ">";
        continue;
      }
      const sjInfo = scriptJsxDepth > 0 ? activeScriptJsx() : null;
      if (sjInfo && sjInfo.frame.closeStart !== -1 && i >= sjInfo.frame.closeStart) {
        if (pos < sjInfo.frame.closeEnd) {
          i = pos;
          return { inOpenTag: true, exprStart: -1 };
        }
        ctxStack.length = sjInfo.idx;
        scriptJsxDepth--;
        quote = null;
        i = sjInfo.frame.closeEnd;
        lastSig = ">";
        continue;
      }
      const inScriptJsx = Boolean(sjInfo);
      const inAstroFm = fmFenceEnd !== -1 && i < fmFenceEnd;
      const effBraceExprs = inScriptJsx ? true : braceExprs;
      const effIsMarkupSfc = inScriptJsx ? false : isMarkupSfc;
      const effAllowJsx = inAstroFm ? false : (inScriptJsx ? true : (isMarkupSfc ? braceExprs : allowJsx));
      const ch = chars[i];
      if (quote) {
        if (ch === "\\") {
          if (i + 1 >= pos) break;
          const step = quotedEscLen(chars, i, rawSrc.length);
          if (i + step > pos) {
            i = pos;
            break;
          }
          i += step;
          continue;
        }
        if (quote === "`" && ch === "$") {
          if (i + 1 >= pos) break;
          if (chars[i + 1] === "{") {
            ctxStack.push({ kind: "brace", isTpl: true });
            quote = null;
            lastSig = "{";
            i += 2;
            continue;
          }
        }
        if (ch === quote || (quote !== "`" && ch === "\n")) {
          quote = null;
          lastSig = ch === "\n" ? "" : ch;
        }
        i++;
        continue;
      }
      const top = topFrame();
      if (top && top.kind === "markup") {
        if (!inScriptJsx && mustacheExprs && ch === "{" && chars[i + 1] === "{") {
          const exprClose = findBalancedDelimEndSimple(rawSrc, i, "{", "}", braceExprs, true);
          if (exprClose !== -1) {
            ctxStack.push({ kind: "brace", isTpl: false });
            lastSig = "{";
            i++;
            continue;
          }
        }
        if (effBraceExprs && ch === "{") {
          const exprClose = findBalancedDelimEndSimple(rawSrc, i, "{", "}", true, true);
          if (exprClose !== -1) {
            ctxStack.push({ kind: "brace", isTpl: false });
            lastSig = "{";
            i++;
            continue;
          }
        }
        if (ch === "<") {
          if (i + 1 === pos && i + 1 < rawSrc.length && (rawSrc[i + 1] === "/" || rawSrc[i + 1] === "!" || /[A-Za-z]/.test(rawSrc[i + 1]))) {
            return { inOpenTag: true, isAttrTag: false, exprStart: -1 };
          }
          if (rawSrc.startsWith("<!--", i)) {
            const ce = rawSrc.indexOf("-->", i + 4);
            const cEnd = ce === -1 ? rawSrc.length : ce + 3;
            if (pos < cEnd) {
              i = pos;
              return { inOpenTag: true, exprStart: -1 };
            }
            i = cEnd;
            lastSig = ">";
            continue;
          }
          if (rawSrc[i + 1] === "!") {
            const dm = /^<![A-Za-z][^>]*>/.exec(strAt(i, Math.min(pos, i + 256)));
            if (dm && i + dm[0].length <= pos) {
              i += dm[0].length;
              lastSig = ">";
              continue;
            }
            if (/^<![A-Za-z][^>]*>/.test(rawSrc.slice(i, i + 256))) {
              return { inOpenTag: true, exprStart: -1 };
            }
          }
          const slice80 = strAt(i, Math.min(pos, i + 80));
          const closeM = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(slice80);
          if (closeM && i + closeM[0].length <= pos) {
            const ct = (closeM[1] || "").toLowerCase();
            if (!ct) {
              if (top.kind === "markup" && top.tag !== "__sfc_root__") ctxStack.pop();
            } else {
              for (let k = ctxStack.length - 1; k >= 0; k--) {
                if (ctxStack[k].kind !== "markup") break;
                if (ctxStack[k].tag === ct) {
                  ctxStack.length = k;
                  break;
                }
              }
            }
            i += closeM[0].length;
            lastSig = ">";
            continue;
          }
          if (rawSrc[i + 1] === "/" && /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.test(rawSrc.slice(i, i + 80))) {
            return { inOpenTag: true, exprStart: -1 };
          }
          // C2: both tag parsers reject at once unless `<` is followed by a letter or `>`; skip the O(pos - i) copy then.
          const win = canOpenTagAt(i, pos) ? strAt(i, pos) : "";
          const tagRes = win === "" ? null : parseMarkupOpenTagCore(win, 0, effBraceExprs, effIsMarkupSfc, {
            fullSrc: rawSrc,
            fullOffset: i,
            preChars: chars,
            preCtx: strAt(Math.max(0, i - 32), i),
          });
          if (tagRes && i + tagRes.end <= pos) {
            let enteredScriptJsx = false;
            if (!tagRes.selfClosing) {
              const rawHtmlCaseSens = effAllowJsx || effBraceExprs || mustacheExprs;
              if (isRawHtmlTag(tagRes, "script", rawHtmlCaseSens) || isRawHtmlTag(tagRes, "style", rawHtmlCaseSens)) {
                enteredScriptJsx = enterScriptOrStyleTag(tagRes, win.slice(0, tagRes.end), i + tagRes.end, !effIsMarkupSfc);
              } else if (effIsMarkupSfc && isRcdataHtmlTag(tagRes, rawHtmlCaseSens)) {
                enterRcdataTag(tagRes, i + tagRes.end);
              } else if (!(/^[a-z]/.test(win[1] || "") && VOID_HTML_TAGS.has(tagRes.tag))) ctxStack.push({ kind: "markup", tag: tagRes.tag });
            }
            i += tagRes.end;
            lastSig = enteredScriptJsx ? "" : ">";
            continue;
          }
          const inc = win === "" ? null : inspectIncompleteOpenTagPrefix(win, 0, effBraceExprs, effIsMarkupSfc);
          if (inc) {
            partialOpenExprStart = inc.exprStart === -1 ? -1 : i + inc.exprStart;
            return {
              inOpenTag: true,
              isAttrTag: true,
              exprStart: partialOpenExprStart,
              isMarkupSfcNonExpr: Boolean(effIsMarkupSfc && partialOpenExprStart === -1),
            };
          }
        }
        i++;
        continue;
      }
      const effMinStart = sjInfo ? sjInfo.frame.bodyStart : 0;
      if (ch === "/") {
        const lbStart = lastSig === "!" ? effMinStart : Math.max(effMinStart, i - 8192);
        // C2: skipJsRegexInExpr rejects `//`, `/*`, `/>` and `</tag` from the two neighbouring characters alone; apply the
        // same test here so a closing tag does not cost a 12k-character window copy.
        const nx = (i + 1 < pos && chars[i + 1]) || "";
        const cannotBeRegex =
          i < lbStart ||
          nx === "/" ||
          nx === "*" ||
          nx === ">" ||
          (i > lbStart && chars[i - 1] === "<" && (!nx || /[A-Za-z>\s]/.test(nx)));
        const win = cannotBeRegex ? "" : strAt(lbStart, Math.min(pos, i + 4096));
        const reEnd = cannotBeRegex ? -1 : skipJsRegexInExpr(win, i - lbStart, lastSig, 0, true, effAllowJsx);
        if (reEnd !== -1 && lbStart + reEnd <= pos) {
          i = lbStart + reEnd;
          lastSig = "/";
          continue;
        }
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        const isContract =
          ch === "'" &&
          i > effMinStart &&
          /[A-Za-z0-9]/.test(chars[i - 1]) &&
          i + 1 < pos &&
          /[A-Za-z]/.test(chars[i + 1]) &&
          !JS_TIGHT_SQ_KW_RE.test(strAt(Math.max(effMinStart, i - 24), i));
        const okTpl =
          ch !== "`" ||
          canStartBacktickAfterJsContext(rawSrc, i, strAt(Math.max(effMinStart, i - 8192), i), effAllowJsx);
        if (!isContract && okTpl) {
          quote = ch;
        }
        i++;
        continue;
      }
      if (ch === "(") {
        parenStack.push(isCtrlParenAt(chars, i, effMinStart, effAllowJsx));
        lastSig = "(";
      } else if (ch === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      } else if (ch === "{") {
        ctxStack.push({ kind: "brace", isTpl: false });
        lastSig = "{";
      } else if (ch === "}") {
        if (top && top.kind === "brace") {
          const popped = ctxStack.pop();
          if (popped.isTpl) {
            quote = "`";
            i++;
            continue;
          }
        }
        lastSig = "}";
      } else if (effAllowJsx && ch === "<") {
        const preSlice = strAt(Math.max(effMinStart, i - 512), i);
        if (isJsxStartAllowedAt(preSlice, preSlice.length, lastSig, 0)) {
          if (i + 1 === pos && i + 1 < rawSrc.length && (rawSrc[i + 1] === ">" || /[A-Za-z]/.test(rawSrc[i + 1]))) {
            return { inOpenTag: true, isAttrTag: false, exprStart: -1 };
          }
          const win = canOpenTagAt(i, pos) ? strAt(i, pos) : "";
          const tagRes = win === "" ? null : parseMarkupOpenTagCore(win, 0, effBraceExprs, false, {
            fullSrc: rawSrc,
            fullOffset: i,
            minOffset: effMinStart,
            preChars: chars,
            preCtx: strAt(Math.max(effMinStart, i - 32), i),
          });
          if (tagRes && i + tagRes.end <= pos) {
            let enteredScriptJsx = false;
            if (!tagRes.selfClosing) {
              const rawHtmlCaseSens = effAllowJsx || effBraceExprs || mustacheExprs;
              if (isRawHtmlTag(tagRes, "script", rawHtmlCaseSens) || isRawHtmlTag(tagRes, "style", rawHtmlCaseSens)) {
                enteredScriptJsx = enterScriptOrStyleTag(tagRes, win.slice(0, tagRes.end), i + tagRes.end, !effIsMarkupSfc);
              } else if (!(/^[a-z]/.test(win[1] || "") && VOID_HTML_TAGS.has(tagRes.tag))) ctxStack.push({ kind: "markup", tag: tagRes.tag });
            }
            i += tagRes.end;
            lastSig = enteredScriptJsx ? "" : ">";
            continue;
          }
          const inc = win === "" ? null : inspectIncompleteOpenTagPrefix(win, 0, effBraceExprs, effIsMarkupSfc);
          if (inc) {
            partialOpenExprStart = inc.exprStart === -1 ? -1 : i + inc.exprStart;
            return {
              inOpenTag: true,
              isAttrTag: true,
              exprStart: partialOpenExprStart,
              isMarkupSfcNonExpr: Boolean(effIsMarkupSfc && partialOpenExprStart === -1),
            };
          }
        }
        lastSig = "<";
      } else if (!isWsChar(ch)) {
        lastSig = ch === ">" && i > 0 && chars[i - 1] === "=" ? "=>" : ch;
      }
      i++;
    }
    return null;
  };

  let lastPos = -1;
  let lastPartial = null;
  const getPartialAt = (pos) => {
    if (pos === lastPos) return lastPartial;
    if (i > pos) return null;
    lastPos = pos;
    lastPartial = advanceTo(pos);
    return lastPartial;
  };
  const isInOpenMarkup = (pos) => {
    const partial = getPartialAt(pos);
    if (partial) {
      return partial.exprStart === -1 ? false : isInsideOpenMarkupChildren(strAt(partial.exprStart, pos), rawSrc, partial.exprStart);
    }
    const top = topFrame();
    return Boolean(!inRawTag && top && top.kind === "markup");
  };
  isInOpenMarkup.inOpenTagAttr = (pos) => {
    if (!/[A-Za-z0-9_:\]\)-]\s*=\s*$/.test(strAt(Math.max(0, pos - 64), pos))) return false;
    const partial = getPartialAt(pos);
    if (!partial || !partial.isAttrTag) return false;
    if (partial.exprStart !== -1) {
      if (!classifyOpenMarkupEnd(strAt(partial.exprStart, pos), rawSrc, partial.exprStart).inOpenTagAttr) return false;
    }
    const lineStart = rawSrc.lastIndexOf("\n", Math.max(0, pos - 1)) + 1;
    const assignLine = strAt(lineStart, pos).trim();
    return !/^(?:export\s+)?(?:const|let|var|return)\s+[A-Za-z_$][\w$]*\s*=$/.test(assignLine);
  };
  isInOpenMarkup.inMarkupSfcAttrTag = (pos) => {
    const partial = getPartialAt(pos);
    return Boolean(partial && partial.isAttrTag && partial.exprStart === -1 && partial.isMarkupSfcNonExpr);
  };
  isInOpenMarkup.inCodeContext = (pos) => {
    getPartialAt(pos);
    return Boolean((inRawTag && !isRcdataRaw()) || (fmFenceEnd !== -1 && pos < fmFenceEnd) || activeScriptJsx());
  };
  isInOpenMarkup.inStyleTag = (pos) => {
    getPartialAt(pos);
    return inRawTag === "style";
  };
  isInOpenMarkup.rawTagCloseStartAt = (pos) => {
    getPartialAt(pos);
    if (inRawTag && rawTagCloseStart !== -1 && pos < rawTagCloseStart) return rawTagCloseStart;
    const sjInfo = activeScriptJsx();
    if (sjInfo && sjInfo.frame.closeStart !== -1 && pos < sjInfo.frame.closeStart) return sjInfo.frame.closeStart;
    return -1;
  };
  isInOpenMarkup.allowJsxAt = (pos) => {
    getPartialAt(pos);
    if (fmFenceEnd !== -1 && pos < fmFenceEnd) return false;
    if (inRawTag === "script") return false;
    return Boolean(activeScriptJsx()) || (!isMarkupSfc && allowJsx);
  };
  isInOpenMarkup.inJsExpr = (pos) => {
    const partial = getPartialAt(pos);
    if (partial) return partial.exprStart !== -1;
    if (inRawTag === "script" || (fmFenceEnd !== -1 && pos < fmFenceEnd) || Boolean(activeScriptJsx())) return true;
    const top = topFrame();
    return Boolean(!inRawTag && top && top.kind === "brace");
  };
  isInOpenMarkup.isScriptBodyStart = (pos) => {
    getPartialAt(pos);
    return enteredScriptBodies.has(pos);
  };
  isInOpenMarkup.rcdataCloseEndAt = (pos) => {
    getPartialAt(pos);
    if (!isRcdataRaw()) return -1;
    return rawTagCloseEnd === -1 ? rawSrc.length : rawTagCloseEnd;
  };
  return isInOpenMarkup;
}

// C4: neighbouring passes over one file (strip, string spans, inline ignores) scan the same text with the same flags; keep the
// last few results. The key holds every input the scan reads (resolved SFC flags, the raw allowJsx/isCssOnly/filePath options,
// the string-span switch); callers get copies, so a cached result is never mutated.
// ponytail: 12 most recent texts per process; a per-file context object shared by all passes would also cover repeats across passes.
const SCAN_COMMENTS_CACHE = [];
function scanCommentsPreservingLines(raw, collectTokens = false, collectStringSpans = false, options = {}) {
  const s = String(raw || "");
  if (s.length < 256 || s.length > 8_000_000) return scanCommentsPreservingLinesCore(s, collectTokens, collectStringSpans, options);
  const spansArgIsObj = Boolean(collectStringSpans) && typeof collectStringSpans === "object";
  const o = options && typeof options === "object" ? options : spansArgIsObj ? collectStringSpans : {};
  const wantSpans = spansArgIsObj ? Boolean(collectStringSpans.collectStringSpans ?? true) : Boolean(collectStringSpans);
  const f = resolveMarkupSfcFlags(o);
  const jsxArg = o.allowJsx === undefined ? "u" : o.allowJsx ? 1 : 0;
  const key = `${wantSpans ? 1 : 0}${o.isCssOnly ? 1 : 0}${f.isMarkupSfc ? 1 : 0}${f.braceExprs ? 1 : 0}${f.mustacheExprs ? 1 : 0}${jsxArg}|${String(o.filePath || "")}`;
  const hit = SCAN_COMMENTS_CACHE.findIndex((e) => e.key === key && e.s === s);
  if (hit === -1) {
    // Comment tokens never change the mask, so collect them once for the pass that asks next.
    SCAN_COMMENTS_CACHE.unshift({ key, s, res: scanCommentsPreservingLinesCore(s, true, collectStringSpans, options) });
    if (SCAN_COMMENTS_CACHE.length > 12) SCAN_COMMENTS_CACHE.pop();
  } else if (hit > 0) SCAN_COMMENTS_CACHE.unshift(SCAN_COMMENTS_CACHE.splice(hit, 1)[0]);
  const res = SCAN_COMMENTS_CACHE[0].res;
  return {
    cleaned: res.cleaned,
    tokens: collectTokens ? res.tokens.map((t) => ({ ...t })) : null,
    stringSpans: res.stringSpans ? res.stringSpans.map((p) => [p[0], p[1]]) : null,
  };
}

function scanCommentsPreservingLinesCore(raw, collectTokens = false, collectStringSpans = false, options = {}) {
  const optObj =
    options && typeof options === "object"
      ? options
      : collectStringSpans && typeof collectStringSpans === "object"
      ? collectStringSpans
      : {};
  const wantStringSpans =
    collectStringSpans && typeof collectStringSpans === "object"
      ? Boolean(collectStringSpans.collectStringSpans ?? true)
      : Boolean(collectStringSpans);
  const s = String(raw || "");
  const lowerFp = String(optObj.filePath || "").toLowerCase();
  const isCssOnlyScan = Boolean(optObj.isCssOnly) || /\.(?:css|scss|sass|less|styl|stylus)$/i.test(lowerFp);
  const sfcFlags = resolveMarkupSfcFlags(optObj);
  const isMarkupSfc = !isCssOnlyScan && sfcFlags.isMarkupSfc;
  const sfcBraceExprs = sfcFlags.braceExprs;
  const sfcMustacheExprs = sfcFlags.mustacheExprs;
  const allowFrontmatter = sfcFlags.isAstroPath || !sfcFlags.fp;
  const chars = s.split("");
  // C4: every write to `chars` goes through maskRange, so windows are sliced from `s` (maskedCharsStr) instead of re-joined.
  let masks = [];
  const strAt = (a, b) => maskedCharsStr(s, chars, masks, a, b);
  const maskRange = (a, b) => {
    maskRangePreservingLines(chars, a, b);
    const e = Math.min(b, chars.length);
    if (!masks || e <= a) return;
    if (a < 0 || (masks.length > 0 && a < masks[masks.length - 1][1])) masks = null;
    else masks.push([a, e, s.slice(a, e).replace(/[^\n]/g, " ")]);
  };
  const tokens = collectTokens ? [] : null;
  const stringSpans = wantStringSpans ? [] : null;
  let i = 0;
  let jsBoundaryStart = 0;
  const scriptBodyStarts = new Set();
  if (isMarkupSfc && allowFrontmatter) {
    const fmOpenM = /^(?:\uFEFF)?[ \t\r\n]*---(?=[ \t]*(?:\r?\n|$))/.exec(s);
    if (fmOpenM) {
      const afterOpenLine = s.indexOf("\n", fmOpenM[0].length);
      if (afterOpenLine !== -1 && findAstroFrontmatterEnd(s, afterOpenLine + 1)) {
        i = afterOpenLine + 1;
        jsBoundaryStart = i;
      }
    }
  }
  let quote = null;
  let quoteMultiline = false;
  let quoteSpanStart = -1;
  let lastSig = "";
  const templateBraceStack = [];
  const parenStack = [];
  const isInOpenMarkupAt = createOpenMarkupCursor(s, chars, optObj, strAt);
  while (i < s.length) {
    if (!quote && (scriptBodyStarts.has(i) || (!isCssOnlyScan && i > 0 && s[i - 1] === ">" && isInOpenMarkupAt.isScriptBodyStart(i)))) {
      jsBoundaryStart = i;
      lastSig = "";
    }
    if (!quote && isMarkupSfc && i > 0 && s[i - 1] === ">") {
      const rcEnd = isInOpenMarkupAt.rcdataCloseEndAt(i);
      if (rcEnd !== -1) {
        i = rcEnd;
        lastSig = ">";
        continue;
      }
    }
    const ch = s[i];
    if (!quote) {
      // C4: a plain character matches none of the branches below; it only updates lastSig.
      const cc = s.charCodeAt(i);
      if (cc >= 128 || SCAN_COMMENTS_SPECIAL[cc] === 0) {
        if (!isWsChar(ch)) lastSig = ch;
        i++;
        continue;
      }
    }
    const next = i + 1 < s.length ? s[i + 1] : "";
    if (quote) {
      if ((!quoteMultiline || quote === "`") && ch === "\\" && i + 1 < s.length) {
        i += quotedEscLen(s, i, s.length);
        continue;
      }
      if (quote === "`" && ch === "$" && next === "{") {
        if (stringSpans && quoteSpanStart !== -1) {
          stringSpans.push([quoteSpanStart, i]);
        }
        quoteSpanStart = -1;
        templateBraceStack.push(0);
        quote = null;
        quoteMultiline = false;
        lastSig = "{";
        i += 2;
        continue;
      }
      if (ch === quote || (!quoteMultiline && ch === "\n")) {
        if (stringSpans && quoteSpanStart !== -1 && ch === quote) {
          stringSpans.push([quoteSpanStart, i + 1]);
        }
        quote = null;
        quoteMultiline = false;
        quoteSpanStart = -1;
        if (ch !== "\n") lastSig = ch;
      }
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length && (next === "'" || next === '"' || next === "`" || next === "\\" || next === "/")) {
      lastSig = next;
      i += 2;
      continue;
    }
    if (ch === "'") {
      if (isInOpenMarkupAt(i)) {
        lastSig = ch;
        i++;
        continue;
      }
      // Avoid treating contractions/apostrophes in prose (e.g., "Don't", "Users' settings", "The '90s") as single-quoted strings.
      const prev = i > 0 ? s[i - 1] : "";
      const prevWord = s.slice(Math.max(0, i - 24), i);
      const kwM =
        /(?:^|[^\w$])(return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do|export|import|from|extends|is|infer|as|satisfies|keyof)\s*$/.exec(
          prevWord
        );
      const isJsKeywordBefore = Boolean(kwM);
      const eolIdx = s.indexOf("\n", i + 1);
      const lineStartIdx = s.lastIndexOf("\n", i - 1) + 1;
      const lineBeforeQuote = s.slice(lineStartIdx, i);
      const restOfLine = s.slice(i + 1, eolIdx === -1 ? s.length : eolIdx);
      const hasTagTextEqBefore = () => {
        if (lastSig !== "=") return false;
        let k = i - 1;
        while (k >= 0 && /\s/.test(s[k])) k--;
        if (k < 0 || s[k] !== "=") return false;
        k--;
        let bDepth = 0;
        let declBuf = "";
        while (k >= 0 && k >= i - 600) {
          const c = s[k];
          if (c === "}") { bDepth++; k--; continue; }
          if (c === "{") {
            if (bDepth === 0) return false;
            bDepth--;
            k--;
            continue;
          }
          if (bDepth === 0) {
            if (c === "<" || c === ";") return false;
            if (c === "=") return false;
            if (c === ">") {
              if (k > 0 && (s[k - 1] === "=" || s[k - 1] === "-")) {
                return false;
              }
              return !/\b(?:const|let|var)\b/.test(declBuf);
            }
            declBuf = c + declBuf;
          }
          k--;
        }
        return false;
      };
      const inTagTextEq = hasTagTextEqBefore();
      const isStrictJsKw =
        Boolean(kwM) &&
        /^(?:return|throw|typeof|void|delete|yield|await|export|import)$/.test(kwM[1]);
      const isInMarkupProse = isInOpenMarkupAt(i);
      const isPureCodeOrCss =
        isCssOnlyScan ||
        /\.(?:css|scss|sass|less|js|mjs|cjs|ts|mts|cts|jsx|tsx)$/i.test(lowerFp) ||
        Boolean(isInOpenMarkupAt.inCodeContext?.(i)) ||
        (wantStringSpans && !isInMarkupProse);
      const isJsGtOp =
        lastSig === ">" &&
        !isInMarkupProse &&
        !isCssOnlyScan &&
        !(isMarkupSfc && isInOpenMarkupAt.inStyleTag?.(i)) &&
        (!isMarkupSfc || jsBoundaryStart > 0 || Boolean(isInOpenMarkupAt.inJsExpr?.(i))) &&
        !/<\/?[A-Za-z][^>\n]*>\s*$|<>\s*$/.test(lineBeforeQuote);
      const isJsValueContext =
        isJsKeywordBefore ||
        lastSig === "" ||
        isJsGtOp ||
        /[([,:;?+&|!{<]/.test(lastSig) ||
        /=>\s*$/.test(prevWord) ||
        (lastSig === "=" && !inTagTextEq);
      const findJsQuoteCloseWithCont = (srcText, startIdx, qCh) => {
        for (let k = startIdx + 1; k < srcText.length; k++) {
          if (srcText[k] === "\\" && k + 1 < srcText.length) {
            k += quotedEscLen(srcText, k, srcText.length) - 1;
            continue;
          }
          if (srcText[k] === qCh) return k;
          if (srcText[k] === "\n") return -1;
        }
        return -1;
      };
      let hasClosingQuoteOnLine = false;
      for (let rq = 0; rq < restOfLine.length; rq++) {
        if (restOfLine[rq] === "\\" && rq + 1 < restOfLine.length) {
          rq++;
          continue;
        }
        if (restOfLine[rq] === "'") {
          const rPrev = rq > 0 ? restOfLine[rq - 1] : "";
          const rPrev2 = rq > 1 ? restOfLine[rq - 2] : "";
          const rNext = restOfLine[rq + 1] || "";
          const between = restOfLine.slice(0, rq);
          const afterQ = restOfLine.slice(rq + 1, rq + 16);
          const isOtherLeadingContraction =
            !isPureCodeOrCss &&
            (rq === 0 || /[\s>([]/.test(rPrev)) &&
            /^(?:\d{2}s?\b|(?:tis|twas|twill|twere|em|til|bout|round|cause)\b)/i.test(afterQ) &&
            !/^(?:\d{2}s?|[a-z]+)'/i.test(afterQ);
          const isProseTailApostrophe =
            !isPureCodeOrCss &&
            !isJsValueContext &&
            !/[=([,:;?+&|!{]\s*$/.test(lineBeforeQuote) &&
            (/[sSnN]/.test(rPrev) && /[A-Za-z0-9]/.test(rPrev2) || ((rPrev === "n" || rPrev === "N") && rPrev2 === "'")) &&
            (rNext === "" || /[\s<.,;:!?)\]}"]/.test(rNext));
          const allowMarkupCharsInQuote =
            !isInMarkupProse &&
            (isPureCodeOrCss ||
              isStrictJsKw ||
              (isJsKeywordBefore && !/=\s*$/.test(between) && !/<\s*\/?[A-Za-z][^>]*$/.test(between)) ||
              isJsGtOp ||
              /[([,:;?+&|!{<]/.test(lastSig) ||
              /=>\s*$/.test(prevWord) ||
              (lastSig === "=" && !inTagTextEq));
          if (
            (isPureCodeOrCss || !(/[A-Za-z]/.test(rPrev) && /[A-Za-z]/.test(rNext))) &&
            !isOtherLeadingContraction &&
            !isProseTailApostrophe &&
            (allowMarkupCharsInQuote || (!/[<>]/.test(between) && !/=\s*$/.test(between)))
          ) {
            hasClosingQuoteOnLine = true;
            break;
          }
        }
      }
      if (!hasClosingQuoteOnLine && (isPureCodeOrCss || isJsValueContext) && /(?<!\\)(?:\\\\)*\\\r?$/.test(restOfLine)) {
        hasClosingQuoteOnLine = findJsQuoteCloseWithCont(s, i, "'") !== -1;
      }
      const inTagTextEqFinal =
        inTagTextEq && !hasClosingQuoteOnLine;
      const effJsValueContext =
        isPureCodeOrCss ||
        (isJsKeywordBefore && hasClosingQuoteOnLine) ||
        lastSig === "" ||
        isJsGtOp ||
        /[([,:;?+&|!{<]/.test(lastSig) ||
        /=>\s*$/.test(prevWord) ||
        (lastSig === "=" && !inTagTextEqFinal);
      const nextWordSlice = s.slice(i + 1, i + 16);
      const isLeadingContraction =
        !isPureCodeOrCss &&
        !effJsValueContext &&
        !hasClosingQuoteOnLine &&
        (prev === "" || /[\s>([]/.test(prev)) &&
        /^(?:\d{2}s?\b|(?:tis|twas|twill|twere|em|til|bout|round|cause)\b)/i.test(nextWordSlice) &&
        !/^(?:\d{2}s?|[a-z]+)'/i.test(nextWordSlice);
      if (
        (!isPureCodeOrCss &&
          !isJsKeywordBefore &&
          /[A-Za-z0-9]/.test(prev) &&
          (/[A-Za-z]/.test(next) || /[\s<.,!?;:)\]}]/.test(next) || next === "")) ||
        isLeadingContraction
      ) {
        lastSig = ch;
        i++;
        continue;
      }
      quote = ch;
      quoteMultiline = lastSig === "=" && (isInOpenMarkupAt.inOpenTagAttr(i) || isHtmlAttrAssign(chars, i));
      quoteSpanStart = !wantStringSpans || quoteMultiline || hasClosingQuoteOnLine ? i : -1;
      i++;
      continue;
    }
    if (ch === '"') {
      if (isInOpenMarkupAt(i)) {
        lastSig = ch;
        i++;
        continue;
      }
      quote = ch;
      quoteMultiline = lastSig === "=" && (isInOpenMarkupAt.inOpenTagAttr(i) || isHtmlAttrAssign(chars, i));
      if (wantStringSpans) {
        let closesSoon = quoteMultiline;
        if (!closesSoon) {
          for (let k = i + 1; k < s.length; k++) {
            if (s[k] === "\\" && k + 1 < s.length) {
              k += quotedEscLen(s, k, s.length) - 1;
              continue;
            }
            if (s[k] === '"') { closesSoon = true; break; }
            if (s[k] === "\n") break;
          }
        }
        quoteSpanStart = closesSoon ? i : -1;
      }
      i++;
      continue;
    }
    if (ch === "`") {
      const allowJsxAtBt =
        optObj.allowJsx !== undefined
          ? Boolean(optObj.allowJsx)
          : typeof isInOpenMarkupAt.allowJsxAt === "function"
          ? isInOpenMarkupAt.allowJsxAt(i)
          : !isNonJsxPath(optObj.filePath);
      if (canStartJsTemplateLiteral(s, i, strAt(Math.max(jsBoundaryStart, i - 8192), i), isInOpenMarkupAt(i), allowJsxAtBt)) {
        quote = ch;
        quoteMultiline = true;
        quoteSpanStart = wantStringSpans ? i : -1;
      } else {
        lastSig = ch;
      }
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      if (isInOpenMarkupAt(i) || isInOpenMarkupAt.inMarkupSfcAttrTag(i)) {
        lastSig = "*";
        i += 2;
        continue;
      }
      const rawLimit = isInOpenMarkupAt.rawTagCloseStartAt ? isInOpenMarkupAt.rawTagCloseStartAt(i) : -1;
      const end = s.indexOf("*/", i + 2);
      const closedInRange = end !== -1 && (rawLimit === -1 || end + 2 <= rawLimit);
      const stop = closedInRange ? end + 2 : rawLimit !== -1 ? rawLimit : s.length;
      if (collectTokens && closedInRange) {
        tokens.push({ kind: "block", text: s.slice(i, stop), start: i, end: stop });
      }
      maskRange(i, stop);
      i = stop;
      continue;
    }
    if (ch === "<" && s.startsWith("<!--", i)) {
      const isNonMarkupCodeFile = isCssOnlyScan || /\.(?:[cm]?[jt]s)$/i.test(lowerFp);
      const looksLikeJsLtNotDec =
        /[A-Za-z0-9_$)\]]/.test(lastSig) &&
        (/^\s*[A-Za-z_$]/.test(s.slice(i + 4, i + 24)) || s.indexOf("-->", i + 4) === -1);
      const canStartHtmlComment =
        !isNonMarkupCodeFile &&
        (isInOpenMarkupAt(i) ||
          (!isMarkupSfc &&
            !lowerFp &&
            !isInOpenMarkupAt.inCodeContext(i) &&
            (lastSig === "" || lastSig === ">" || !looksLikeJsLtNotDec)));
      if (canStartHtmlComment) {
        const end = s.indexOf("-->", i + 4);
        const stop = end === -1 ? s.length : end + 3;
        if (collectTokens && end !== -1) {
          tokens.push({ kind: "html", text: s.slice(i, stop), start: i, end: stop });
        }
        maskRange(i, stop);
        i = stop;
        continue;
      }
    }
    if (isMarkupSfc && ch === "<" && /^<script(?=[\s/>])/i.test(s.slice(i, i + 10)) && isInOpenMarkupAt(i)) {
      const scTag = parseMarkupOpenTagCore(s, i, sfcBraceExprs, true);
      const isRealRawScript =
        Boolean(scTag && !scTag.selfClosing) &&
        (sfcBraceExprs || sfcMustacheExprs ? scTag.rawTag === "script" : scTag.tag === "script");
      if (isRealRawScript) {
        if (scTag.exprSpans.length === 0) {
          i = scTag.end;
          jsBoundaryStart = scTag.end;
          lastSig = "";
          continue;
        }
        scriptBodyStarts.add(scTag.end);
      }
    }
    if ((ch === "u" || ch === "U") && /^url\(/i.test(s.slice(i, i + 4)) && (i === 0 || /[:\s,([\n]/.test(s[i - 1]))) {
      const beforeUrl = s.slice(Math.max(0, i - 16), i);
      if (!/(?:^|[^\w$])new\s+$/.test(beforeUrl)) {
        let k = i + 4;
        while (k < s.length && /\s/.test(s[k])) k++;
        if (k < s.length && s[k] !== '"' && s[k] !== "'" && s[k] !== ")") {
          let j = k;
          let validCssUrl = true;
          while (j < s.length && s[j] !== ")" && !/\s/.test(s[j])) {
            if ((s[j] === "#" || s[j] === "$") && s[j + 1] === "{") {
              let id = 1;
              let iq = null;
              let jp = j + 2;
              while (jp < s.length && id > 0) {
                const uc = s[jp];
                if (iq) {
                  if (uc === "\\" && jp + 1 < s.length) jp += quotedEscLen(s, jp, s.length);
                  else {
                    if (uc === iq || (iq !== "`" && uc === "\n")) iq = null;
                    jp++;
                  }
                  continue;
                }
                if (uc === '"' || uc === "'" || uc === "`") iq = uc;
                else if (uc === "{") id++;
                else if (uc === "}") id--;
                jp++;
              }
              if (id !== 0) {
                validCssUrl = false;
                break;
              }
              j = jp;
              continue;
            }
            if (s.startsWith("/*", j) || s[j] === "{" || s[j] === "}" || s[j] === '"' || s[j] === "'") {
              validCssUrl = false;
              break;
            }
            j++;
          }
          while (validCssUrl && j < s.length && /\s/.test(s[j])) j++;
          if (validCssUrl && j < s.length && s[j] === ")") {
            i = j + 1;
            lastSig = ")";
            continue;
          }
        }
      }
    }
    if (ch === "/" && next === "/") {
      const prev = i === 0 ? "\n" : s[i - 1];
      const beforeColon = s.slice(Math.max(0, i - 32), i);
      const isStyleFile = isCssOnlyScan || /\.(?:css|scss|sass|less|styl|stylus)$/i.test(String(optObj.filePath || ""));
      const schemeMatch =
        prev === ":"
          ? /(?:^|[^a-zA-Z0-9_$-])((?:https?|ftp|sftp|ftps|file|ws|wss|mailto|data|blob|chrome(?:-extension)?|moz-extension|edge|safari|about|app|vscode|capacitor|tauri|ionic|s3|gs|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|ssh|git|npm|yarn|pnpm|docker|oci|ircs?|ldaps?)):$/i.exec(
              beforeColon
            )
          : null;
      let inSchemeUrlCtx = false;
      if (schemeMatch) {
        const schemeStart = i - (schemeMatch[1].length + 1);
        let eqIdx = schemeStart - 1;
        while (eqIdx >= 0 && (chars[eqIdx] === " " || chars[eqIdx] === "\t")) eqIdx--;
        const inHtmlAttrScheme =
          eqIdx >= 0 && chars[eqIdx] === "=" && (isInOpenMarkupAt.inOpenTagAttr(eqIdx + 1) || isHtmlAttrAssign(chars, eqIdx + 1));
        const inCssCustomPropScheme = /--[a-zA-Z0-9_-]+\s*:\s*$/.test(s.slice(Math.max(0, schemeStart - 64), schemeStart));
        inSchemeUrlCtx = inHtmlAttrScheme || isStyleFile || inCssCustomPropScheme;
      }
      const isSchemeUrl = Boolean(schemeMatch) && inSchemeUrlCtx && i + 2 < s.length && /[A-Za-z0-9/[._~-]/.test(s[i + 2]);
      const isProtoUrlAfterEq =
        prev === "=" &&
        /^\/\/(?:[A-Za-z0-9._-]+\/|(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+|localhost)(?::\d+)?(?=[/?#\s>]|$))/i.test(
          s.slice(i, i + 96)
        ) &&
        (isInOpenMarkupAt.inOpenTagAttr(i) || isHtmlAttrAssign(chars, i));
      if (!isSchemeUrl && !isProtoUrlAfterEq) {
        if (isInOpenMarkupAt(i) || isInOpenMarkupAt.inMarkupSfcAttrTag(i)) {
          lastSig = "/";
          i += 2;
          continue;
        }
        const end = s.indexOf("\n", i + 2);
        let stop = end === -1 ? s.length : end;
        const rawCloseStart = isInOpenMarkupAt.rawTagCloseStartAt?.(i) ?? -1;
        if (rawCloseStart !== -1 && rawCloseStart < stop) {
          stop = rawCloseStart;
        }
        if (collectTokens) {
          tokens.push({ kind: "line", text: s.slice(i, stop).replace(/\r$/, ""), start: i, end: stop });
        }
        maskRange(i, stop);
        i = stop;
        continue;
      }
    }
    const isCandidateSlash =
      ch === "/" &&
      next !== "/" &&
      next !== "*" &&
      next !== ">" &&
      (i === 0 || s[i - 1] !== "<" || (next !== "" && !/[A-Za-z>\s]/.test(next))) &&
      !isCssOnlyScan;
    let inSfcStyleBlock = false;
    let isUnambiguousJsRegexStart = false;
    let shouldScanJsRegex = false;
    if (isCandidateSlash) {
      inSfcStyleBlock = Boolean(isMarkupSfc && isInOpenMarkupAt.inStyleTag?.(i));
      if (!inSfcStyleBlock && !isInOpenMarkupAt(i) && !isInOpenMarkupAt.inMarkupSfcAttrTag(i)) {
        let kwEnd = i - 1;
        while (kwEnd >= jsBoundaryStart && /\s/.test(chars[kwEnd])) kwEnd--;
        const cleanLookback =
          kwEnd >= jsBoundaryStart ? strAt(Math.max(jsBoundaryStart, kwEnd - 32), kwEnd + 1) : "";
        const isPostfixIncDec = (lastSig === "+" || lastSig === "-") && /(?:\+\+|--)$/.test(cleanLookback);
        const isCssColorAlpha =
          lastSig === "%" &&
          (/(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix)\s*\([^;{}]*$/i.test(s.slice(Math.max(0, i - 64), i)) ||
            /\d(?:\.\d+)?%\s*$/.test(s.slice(Math.max(0, i - 32), i)));
        const tsBangWinStart = jsBoundaryStart;
        const allowJsxAtSlash =
          lastSig === "!" || lastSig === ">"
            ? optObj.allowJsx !== undefined
              ? Boolean(optObj.allowJsx)
              : typeof isInOpenMarkupAt.allowJsxAt === "function"
              ? isInOpenMarkupAt.allowJsxAt(i)
              : !isNonJsxPath(optObj.filePath)
            : true;
        const isTsBang =
          lastSig === "!" &&
          isTsNonNullBang(strAt(tsBangWinStart, i), i - tsBangWinStart, 0, true, allowJsxAtSlash);
        const isJsxGt = (() => {
          if (!allowJsxAtSlash || lastSig !== ">" || kwEnd < jsBoundaryStart) return false;
          const gtSlice = strAt(Math.max(jsBoundaryStart, kwEnd - 127), kwEnd + 1);
          return isJsxTagCloseGt(gtSlice, gtSlice.length - 1, 0);
        })();
        const isJsColonRegexStart =
          lastSig === ":" &&
          (!isMarkupSfc || jsBoundaryStart > 0 || Boolean(isInOpenMarkupAt.inJsExpr?.(i)));
        const kwRegexStartM =
          /(?:^|[^\w$.])(return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.exec(cleanLookback);
        let hasDotBeforeKw = false;
        if (kwRegexStartM) {
          let dotChk = kwEnd - kwRegexStartM[1].length;
          while (dotChk >= jsBoundaryStart && /\s/.test(chars[dotChk])) dotChk--;
          hasDotBeforeKw = dotChk >= jsBoundaryStart && (chars[dotChk] === "." || chars[dotChk] === "#");
        }
        isUnambiguousJsRegexStart =
          lastSig === "control)" ||
          lastSig === "=>" ||
          isJsColonRegexStart ||
          (!isTsBang && !isJsxGt && lastSig.length === 1 && /[=([,?+&|!~*%^<>]/.test(lastSig)) ||
          ((lastSig === "+" || lastSig === "-") && !isPostfixIncDec) ||
          (Boolean(kwRegexStartM) && !hasDotBeforeKw) ||
          /=>$/.test(cleanLookback);
        shouldScanJsRegex =
          !isPostfixIncDec &&
          !isCssColorAlpha &&
          (isUnambiguousJsRegexStart || lastSig === "" || /[;:{}]/.test(lastSig));
      }
    }
    if (shouldScanJsRegex) {
      // Scan single-line JS regex literals so `/\`/` or `/'/` do not open multiline string state.
      let j = i + 1;
      let inClass = false;
      let closed = false;
      let sawHtmlCommentStart = false;
      let sawHtmlCommentEnd = false;
      while (j < s.length && s[j] !== "\n") {
        const rc = s[j];
        if (rc === "\\" && j + 1 < s.length && s[j + 1] !== "\n") {
          j += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]" && inClass) inClass = false;
        else if (!inClass && /^<\/(?:[A-Za-z][A-Za-z0-9_.:-]*\s*>|>)/.test(s.slice(j, j + 48))) {
          closed = false;
          break;
        } else if (!inClass && s.startsWith("<!--", j)) {
          sawHtmlCommentStart = true;
        } else if (!inClass && sawHtmlCommentStart && s.startsWith("-->", j)) {
          sawHtmlCommentEnd = true;
        } else if (rc === "/" && !inClass) {
          const eol = s.indexOf("\n", j + 1);
          const lineEnd = eol === -1 ? s.length : eol;
          const remCommentEnd = s.indexOf("-->", j + 1);
          const candBody = s.slice(i + 1, j);
          const restAfterSlash = s.slice(j + 1, lineEnd);
          const isKnownJsCodeCtx =
            !isCssOnlyScan &&
            !inSfcStyleBlock &&
            !isInOpenMarkupAt.inStyleTag?.(i) &&
            (/\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i.test(lowerFp) ||
              Boolean(isInOpenMarkupAt.inCodeContext?.(i)) ||
              (isMarkupSfc && Boolean(isInOpenMarkupAt.inJsExpr?.(i))));
          let hasUnclosedJsInCand = false;
          {
            let cbBrace = 0;
            let cbQuote = null;
            let cbTopQuote = null;
            let sawCssDelim = false;
            let cbInClass = false;
            for (let cp = 0; cp < candBody.length; cp++) {
              const cc = candBody[cp];
              if (cbQuote) {
                if (cc === "\\" && cp + 1 < candBody.length) {
                  cp++;
                  continue;
                }
                if (cc === cbQuote) cbQuote = null;
                continue;
              }
              if (cbTopQuote) {
                if (cc === "\\" && cp + 1 < candBody.length) {
                  cp++;
                  continue;
                }
                if (cc === cbTopQuote) cbTopQuote = null;
                continue;
              }
              if (cc === "\\" && cp + 1 < candBody.length) {
                cp++;
                continue;
              }
              if (cbBrace === 0) {
                if (cc === "[") cbInClass = true;
                else if (cc === "]" && cbInClass) cbInClass = false;
                else if (!isUnambiguousJsRegexStart && !isKnownJsCodeCtx && !cbInClass && (cc === ";" || cc === ":")) sawCssDelim = true;
                else if (!isUnambiguousJsRegexStart && !isKnownJsCodeCtx && !cbInClass && sawCssDelim && (cc === '"' || cc === "'")) cbTopQuote = cc;
                else if (!isUnambiguousJsRegexStart && !isKnownJsCodeCtx && !cbInClass && cc === "{" && !/^\{\d+(?:,\d*)?\}/.test(candBody.slice(cp))) {
                  cbBrace++;
                }
              } else {
                if (cc === '"' || cc === "'" || cc === "`") cbQuote = cc;
                else if (cc === "{") cbBrace++;
                else if (cc === "}") cbBrace--;
              }
            }
            let isLikelyUnclosedCssQuote = false;
            if (cbTopQuote !== null && restAfterSlash.includes(cbTopQuote)) {
              const afterFlagsRest = restAfterSlash.replace(/^[dgimsuvy]+(?![A-Za-z0-9_$])/, "");
              const looksLikeJsRegexCont = /^\s*(?:\.[A-Za-z_$]|&&|\|\||\?\?|[;,)\]}]|\/\/|\/\*|$)/.test(afterFlagsRest);
              let qCount = 0;
              for (let ri = 0; ri < afterFlagsRest.length; ri++) {
                const rc2 = afterFlagsRest[ri];
                if (rc2 === "\\" && ri + 1 < afterFlagsRest.length) {
                  ri++;
                  continue;
                }
                if (qCount % 2 === 0 && rc2 === "/" && (afterFlagsRest[ri + 1] === "/" || afterFlagsRest[ri + 1] === "*")) break;
                if (rc2 === cbTopQuote) qCount++;
              }
              isLikelyUnclosedCssQuote = !(looksLikeJsRegexCont && qCount % 2 === 0);
            }
            if (
              cbQuote !== null ||
              isLikelyUnclosedCssQuote ||
              (cbBrace > 0 && restAfterSlash.indexOf("}") !== -1 && (lastSig === "}" || (i > 0 && s[i - 1] === ">")))
            ) {
              hasUnclosedJsInCand = true;
            }
          }
          const openAttrQ = !isUnambiguousJsRegexStart ? findOpenHtmlAttrQuote(candBody) : null;
          const attrQClose = openAttrQ ? restAfterSlash.indexOf(openAttrQ) : -1;
          let isHtmlAttrUrlSlash = false;
          if (
            openAttrQ !== null &&
            attrQClose !== -1 &&
            (restAfterSlash.indexOf(">", attrQClose + 1) !== -1 ||
              /^\s*\}?(?:\s+[A-Za-z_:]|\s*$)/.test(restAfterSlash.slice(attrQClose + 1)))
          ) {
            const afterFlagsAttr = restAfterSlash.replace(/^[dgimsuvy]+(?![A-Za-z0-9_$])/, "");
            const looksLikeJsRegexTail = /^\s*(?:\.[A-Za-z_$]|&&|\|\||\?\?|[;,)\]}]|\/\/|\/\*|$)/.test(afterFlagsAttr);
            let aqCount = 0;
            for (let ri = 0; ri < afterFlagsAttr.length; ri++) {
              const rc2 = afterFlagsAttr[ri];
              if (rc2 === "\\" && ri + 1 < afterFlagsAttr.length) {
                ri++;
                continue;
              }
              if (aqCount % 2 === 0 && rc2 === "/" && (afterFlagsAttr[ri + 1] === "/" || afterFlagsAttr[ri + 1] === "*")) break;
              if (rc2 === openAttrQ) aqCount++;
            }
            isHtmlAttrUrlSlash = !(looksLikeJsRegexTail && aqCount % 2 === 0);
          }
          const allHtmlComments = sawHtmlCommentStart && sawHtmlCommentEnd ? [...candBody.matchAll(/<!--([\s\S]*?)-->/g)] : [];
          const looksLikeHtmlCommentRegex =
            allHtmlComments.length > 0 &&
            allHtmlComments.every((cm) => /(?:\.[*+?]|\\[sSwWdDbB]|\[\^)/.test(cm[1]) && !/<[A-Za-z]/.test(cm[1]));
          const isEnclosedHtmlComment = sawHtmlCommentStart && sawHtmlCommentEnd && !looksLikeHtmlCommentRegex;
          if (
            hasUnclosedJsInCand ||
            isHtmlAttrUrlSlash ||
            s[j + 1] === "*" ||
            s[j + 1] === "/" ||
            (!isUnambiguousJsRegexStart &&
              (isEnclosedHtmlComment ||
                (sawHtmlCommentStart &&
                  !sawHtmlCommentEnd &&
                  remCommentEnd !== -1 &&
                  remCommentEnd < lineEnd &&
                  !s.slice(j + 1, remCommentEnd).includes("<!--"))))
          ) {
            closed = false;
            break;
          }
          closed = true;
          j++;
          const seenFlags = new Set();
          let badFlags = false;
          while (j < s.length && /[A-Za-z0-9_$]/.test(s[j])) {
            if (!/[dgimsuvy]/.test(s[j]) || seenFlags.has(s[j])) {
              badFlags = true;
              break;
            }
            seenFlags.add(s[j]);
            j++;
          }
          if (badFlags || (j < s.length && (/["'`>]/.test(s[j]) || s.startsWith("/>", j)))) {
            closed = false;
          }
          break;
        }
        j++;
      }
      if (closed) {
        i = j;
        lastSig = "/";
        continue;
      }
    }
    if (ch === "(") {
      parenStack.push(isCtrlParenAt(chars, i, jsBoundaryStart));
      lastSig = "(";
      i++;
      continue;
    }
    if (ch === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      i++;
      continue;
    }
    if (ch === "{" && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1]++;
    } else if (ch === "}" && templateBraceStack.length > 0) {
      if (templateBraceStack[templateBraceStack.length - 1] === 0) {
        templateBraceStack.pop();
        quote = "`";
        quoteMultiline = true;
        quoteSpanStart = i + 1;
        lastSig = "`";
        i++;
        continue;
      }
      templateBraceStack[templateBraceStack.length - 1]--;
    }
    if (!isWsChar(ch)) {
      lastSig = ch === ">" && i > 0 && chars[i - 1] === "=" ? "=>" : ch;
    }
    i++;
  }
  return { cleaned: strAt(0, s.length), tokens, stringSpans };
}

export function stripCommentsPreservingLines(raw, options = {}) {
  return scanCommentsPreservingLines(raw, false, false, options).cleaned;
}

export function computeJsOuterStringSpans(raw, options = {}) {
  return scanCommentsPreservingLines(raw, false, true, options).stringSpans || [];
}

export function isRealOpenTagAttrPos(markupCtx, idx) {
  if (!markupCtx || !Array.isArray(markupCtx.openTags)) return false;
  let tag = null;
  for (const t of markupCtx.openTags) {
    if (t.start < idx && idx < t.end && (!tag || t.end - t.start < tag.end - tag.start)) tag = t;
  }
  if (!tag) return false;
  if (tag.attrValueSpans?.some(([ss, se]) => idx >= ss && idx < se)) return false;
  if (tag.exprSpans?.some((ex) => idx >= ex.start && idx < ex.end)) return false;
  return true;
}

export function computeMarkupJsOuterStringSpans(raw, scanOptions = null, markupCtx = null) {
  const s = String(raw || "");
  if (!scanOptions) return computeJsOuterStringSpans(s);
  const ctx = markupCtx || scanMarkupContexts(s, scanOptions);
  const baseSpans = computeJsOuterStringSpans(s, scanOptions || {});
  const styleAttrSpans = [];
  for (const m of s.matchAll(/(?<![a-zA-Z0-9_-])(?::|v-bind:)style\s*=\s*(["'])/gi)) {
    let tag = null;
    for (const t of ctx.openTags || []) {
      if (t.start < m.index && m.index < t.end && (!tag || t.end - t.start < tag.end - tag.start)) tag = t;
    }
    if (!tag) continue;
    if (tag.attrValueSpans?.some(([ss, se]) => m.index >= ss && m.index < se)) continue;
    if (tag.exprSpans?.some((ex) => m.index >= ex.start && m.index < ex.end)) continue;
    const qIdx = m.index + m[0].length - 1;
    const valSpan = tag.attrValueSpans?.find(([qs, qe]) => qs === qIdx && qe > qs + 1);
    if (valSpan) styleAttrSpans.push(valSpan);
  }
  if (styleAttrSpans.length === 0) return baseSpans;
  const filteredSpans = baseSpans.filter(([a, b]) => !styleAttrSpans.some(([qs, qe]) => a === qs && b === qe));
  for (const [qs, qe] of styleAttrSpans) {
    const inner = s.slice(qs + 1, qe - 1);
    const innerSpans = computeJsOuterStringSpans(inner, { isMarkupSfc: false, braceExprs: false });
    for (const [a, b] of innerSpans) {
      filteredSpans.push([qs + 1 + a, qs + 1 + b]);
    }
  }
  return filteredSpans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

function advanceTemplateEscapeInsideQuote(s, idx, end, quoteChar) {
  let cur = idx;
  let cookedBs = 0;
  while (cur < end && s[cur] === "\\") {
    let bs = 0;
    while (cur + bs < end && s[cur + bs] === "\\") bs++;
    cookedBs += Math.floor(bs / 2);
    cur += bs;
    if (bs % 2 === 1) {
      if (cur >= end) return { nextIdx: cur, escapedQuote: false };
      const ch = s[cur];
      if (ch === "\r" || ch === "\n") {
        cur += ch === "\r" && cur + 1 < end && s[cur + 1] === "\n" ? 2 : 1;
        continue;
      }
      if (ch === quoteChar) {
        return cookedBs % 2 === 1
          ? { nextIdx: cur + 1, escapedQuote: true }
          : { nextIdx: cur, escapedQuote: false };
      }
      return { nextIdx: cur + 1, escapedQuote: false };
    }
    break;
  }
  if (cur >= end) return { nextIdx: cur, escapedQuote: false };
  const after = s[cur];
  if (cookedBs % 2 === 1) {
    if (after === quoteChar) {
      return { nextIdx: cur + 1, escapedQuote: true };
    }
    if (after === "\r" || after === "\n") {
      const nlLen = after === "\r" && cur + 1 < end && s[cur + 1] === "\n" ? 2 : 1;
      return { nextIdx: cur + nlLen, escapedQuote: false };
    }
  }
  return { nextIdx: cur, escapedQuote: false };
}

function skipTsGenericArgsInSrc(str, startCur) {
  let cur = startCur;
  while (cur < str.length && /\s/.test(str[cur])) cur++;
  if (cur >= str.length || str[cur] !== "<") return { cur, ok: true };
  let angle = 0;
  let brace = 0;
  let q = null;
  const limit = Math.min(str.length, cur + 800);
  while (cur < limit) {
    const c = str[cur];
    if (q) {
      if (c === "\\" && cur + 1 < limit) {
        cur += quotedEscLen(str, cur, limit);
        continue;
      }
      if (c === q || (q !== "`" && c === "\n")) q = null;
      cur++;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") q = c;
    else if (c === "{") brace++;
    else if (c === "}") brace = Math.max(0, brace - 1);
    else if (c === "<" && brace === 0) angle++;
    else if (c === ">" && str[cur - 1] !== "=" && brace === 0) {
      angle--;
      if (angle === 0) {
        cur++;
        break;
      }
    } else if (c === ";" && brace === 0) {
      break;
    }
    cur++;
  }
  if (angle !== 0) return { cur: startCur, ok: false };
  while (cur < str.length && /\s/.test(str[cur])) cur++;
  return { cur, ok: true };
}

function findRawNonJsxStyleSpans(srcText, ctx, scanOptions = {}) {
  if (!/<style\b/i.test(srcText)) return [];
  return extractRealStyleBlocks(srcText, ctx, scanOptions)
    .filter((blk) => !blk.isJsxStyle)
    .map((blk) => [blk.openStart, blk.closeEnd]);
}

export function blankStyledTemplateCustomPropsPreservingLines(src, markupCtx = null, scanOptions = {}) {
  const s = String(src || "");
  const tagRe = /(?<![a-zA-Z0-9_$.])(?:styled\b|\bcss\b|\bcreateGlobalStyle\b|\bkeyframes\b)\s*/g;
  if (!tagRe.test(s)) return s;
  tagRe.lastIndex = 0;
  const sForCtx = markupCtx ? s : stripCommentsPreservingLines(s, scanOptions);
  const ctx = markupCtx || scanMarkupContexts(sForCtx, scanOptions);
  const inSpans = (idx, spans) => Array.isArray(spans) && spans.some(([a, b]) => idx >= a && idx < b);
  const inAttrVal = (idx) =>
    ctx.openTags.some((tag) => idx > tag.start && idx < tag.end && tag.attrValueSpans.some(([as, ae]) => idx >= as && idx < ae));
  const rawStyleSpans = findRawNonJsxStyleSpans(sForCtx, ctx, scanOptions);
  const chars = s.split("");
  const allowJsx = resolveMarkupSfcFlags(scanOptions).allowJsx;
  const skipTsGen = (startCur) => skipTsGenericArgsInSrc(sForCtx, startCur);
  for (const m of sForCtx.matchAll(tagRe)) {
    if (
      sForCtx[m.index] !== s[m.index] ||
      inSpans(m.index, ctx.proseSpans) ||
      inSpans(m.index, ctx.jsStringSpans) ||
      inSpans(m.index, rawStyleSpans) ||
      inAttrVal(m.index)
    ) {
      continue;
    }
    const isBareHelper = !/^styled(?:\s|$)/.test(m[0]);
    if (isBareHelper && /\bfunction\s*\*?\s*$/.test(sForCtx.slice(Math.max(0, m.index - 24), m.index))) continue;
    let cur = m.index + m[0].length;
    if (/^styled(?:\s|$)/.test(m[0])) {
      const gPre = skipTsGen(cur);
      if (!gPre.ok) continue;
      cur = gPre.cur;
      if (sForCtx[cur] === ".") {
        const memM = /^\.\s*[a-zA-Z0-9_$]+\b\s*/.exec(sForCtx.slice(cur, cur + 128));
        if (!memM) continue;
        cur += memM[0].length;
        while (cur < sForCtx.length && /\s/.test(sForCtx[cur])) cur++;
      } else if (sForCtx[cur] === "[") {
        const brkM = /^\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\]\s*/.exec(sForCtx.slice(cur, cur + 128));
        if (!brkM) continue;
        cur += brkM[0].length;
        while (cur < sForCtx.length && /\s/.test(sForCtx[cur])) cur++;
      } else if (sForCtx[cur] === "(") {
        const endP = findBalancedDelimEndSimple(sForCtx, cur, "(", ")", allowJsx);
        if (endP === -1) continue;
        cur = endP + 1;
        while (cur < sForCtx.length && /\s/.test(sForCtx[cur])) cur++;
      } else {
        continue;
      }
    }
    while (cur < sForCtx.length) {
      const gInter = skipTsGen(cur);
      if (!gInter.ok) { cur = -1; break; }
      cur = gInter.cur;
      const chainM = /^\s*\.(?:attrs|withConfig)\b\s*/.exec(sForCtx.slice(cur, cur + 64));
      if (!chainM) break;
      cur += chainM[0].length;
      while (cur < sForCtx.length && /\s/.test(sForCtx[cur])) cur++;
      const gC = skipTsGen(cur);
      if (!gC.ok) { cur = -1; break; }
      cur = gC.cur;
      if (sForCtx[cur] === "(") {
        const endC = findBalancedDelimEndSimple(sForCtx, cur, "(", ")", allowJsx);
        if (endC === -1) { cur = -1; break; }
        cur = endC + 1;
        while (cur < sForCtx.length && /\s/.test(sForCtx[cur])) cur++;
      }
    }
    if (cur === -1) continue;
    const gT = skipTsGen(cur);
    if (!gT.ok) continue;
    cur = gT.cur;
    if (sForCtx[cur] === "(") {
      const endCall = findBalancedDelimEndSimple(sForCtx, cur, "(", ")", allowJsx);
      if (endCall !== -1 && !(isBareHelper && isNonCallHelperDecl(sForCtx, m.index, cur, endCall))) {
        blankCssCustomPropsInTemplateExprPreservingLines(
          (a, b) => maskRangePreservingLines(chars, a, b),
          sForCtx,
          cur + 1,
          endCall,
          allowJsx,
          0
        );
      }
      continue;
    }
    if (sForCtx[cur] !== "`") continue;
    let tEnd = -1;
    let ti = cur + 1;
    while (ti < s.length) {
      const ch = s[ti];
      if (ch === "\\" && ti + 1 < s.length) { ti += 2; continue; }
      if (ch === "$" && s[ti + 1] === "{") {
        const endE = findBalancedDelimEndSimple(sForCtx, ti + 1, "{", "}", allowJsx);
        if (endE === -1) break;
        ti = endE + 1;
        continue;
      }
      if (ch === "`") { tEnd = ti; break; }
      ti++;
    }
    if (tEnd === -1) continue;
    const findCssCommentEnd = (cmtStart) => {
      let p = cmtStart + 2;
      while (p < tEnd) {
        if (s[p] === "\\") {
          let bs = 0;
          while (p + bs < tEnd && s[p + bs] === "\\") bs++;
          const afterBs = p + bs < tEnd ? s[p + bs] : "";
          if (bs % 2 === 1 && (afterBs === "`" || (afterBs === "$" && s[p + bs + 1] === "{"))) {
            p += bs + 1;
          } else {
            p += bs;
          }
          continue;
        }
        if (s[p] === "$" && s[p + 1] === "{") {
          const endE = findBalancedDelimEndSimple(sForCtx, p + 1, "{", "}", allowJsx);
          if (endE === -1 || endE >= tEnd) return tEnd;
          p = endE + 1;
          continue;
        }
        if (s[p] === "*") {
          if (s[p + 1] === "/") return p + 2;
          if (s[p + 1] === "\\" && p + 2 < tEnd && s[p + 2] === "/") return p + 3;
        }
        p++;
      }
      return tEnd;
    };
    let k = cur + 1;
    let cssQ = null;
    let urlEnd = -1;
    while (k < tEnd) {
      const ch = s[k];
      if (cssQ) {
        if (ch === "\\") {
          const esc = advanceTemplateEscapeInsideQuote(s, k, tEnd, cssQ);
          k = esc.nextIdx;
          continue;
        }
        if (ch === "$" && s[k + 1] === "{") {
          const endE = findBalancedDelimEndSimple(sForCtx, k + 1, "{", "}", allowJsx);
          if (endE === -1 || endE >= tEnd) break;
          k = endE + 1;
          continue;
        }
        if (ch === cssQ || ch === "\n") cssQ = null;
        k++;
        continue;
      }
      if (ch === "\\") {
        k = advanceTemplateEscapeOutsideQuote(s, k, tEnd);
        continue;
      }
      if (ch === "$" && s[k + 1] === "{") {
        const endE = findBalancedDelimEndSimple(sForCtx, k + 1, "{", "}", allowJsx);
        if (endE === -1 || endE >= tEnd) break;
        blankCssCustomPropsInTemplateExprPreservingLines(
          (a, b) => maskRangePreservingLines(chars, a, b),
          sForCtx,
          k + 2,
          endE,
          allowJsx,
          0
        );
        k = endE + 1;
        continue;
      }
      if (ch === "/" && s[k + 1] === "*") {
        k = findCssCommentEnd(k);
        continue;
      }
      if (k >= urlEnd) {
        const uEnd = skipTemplateCssUnquotedUrl(s, k, cur + 1, tEnd, allowJsx);
        if (uEnd !== -1) {
          if (!s.slice(k, uEnd).includes("${")) {
            k = uEnd;
            continue;
          }
          urlEnd = uEnd;
        }
      }
      if (k >= urlEnd && isTemplateCssLineCommentStart(s, k, cur + 1, tEnd)) {
        k = findTemplateLineCommentEnd(s, k, tEnd, false, allowJsx);
        continue;
      }
      if (ch === '"' || ch === "'") { cssQ = ch; k++; continue; }
      if (k >= urlEnd && ch === "-" && s[k + 1] === "-") {
        const prev = k > cur + 1 ? s[k - 1] : "";
        if (!/[a-zA-Z0-9_.&$-]/.test(prev)) {
          const dm = /^--[a-zA-Z0-9_-]+\s*:(?!:)/.exec(s.slice(k, Math.min(tEnd, k + 128)));
          if (dm) {
            let bp = k - 1;
            while (bp >= cur + 1 && (s[bp] === " " || s[bp] === "\t")) bp--;
            const isBracketBound = bp >= cur + 1 && s[bp] === "[";
            let j = k + dm[0].length;
            let parenDepth = 0;
            let bracketDepth = 0;
            let interpDepth = 0;
            let declQuote = null;
            let stop = tEnd;
            while (j < tEnd) {
              const dc = s[j];
              if (declQuote) {
                if (dc === "\\") {
                  const esc = advanceTemplateEscapeInsideQuote(s, j, tEnd, declQuote);
                  j = esc.nextIdx;
                  continue;
                }
                if (dc === "$" && s[j + 1] === "{") {
                  const endE = findBalancedDelimEndSimple(sForCtx, j + 1, "{", "}", allowJsx);
                  if (endE !== -1 && endE < tEnd) { j = endE + 1; continue; }
                }
                if (dc === declQuote || dc === "\n") declQuote = null;
                j++;
                continue;
              }
              if (dc === "\\") {
                j = advanceTemplateEscapeOutsideQuote(s, j, tEnd);
                continue;
              }
              if (dc === "$" && s[j + 1] === "{") {
                const endE = findBalancedDelimEndSimple(sForCtx, j + 1, "{", "}", allowJsx);
                if (endE !== -1 && endE < tEnd) { j = endE + 1; continue; }
              }
              if (dc === "/" && s[j + 1] === "*") {
                j = findCssCommentEnd(j);
                continue;
              }
              {
                const uEnd = skipTemplateCssUnquotedUrl(s, j, cur + 1, tEnd, allowJsx);
                if (uEnd !== -1) {
                  j = uEnd;
                  continue;
                }
              }
              if (isTemplateCssLineCommentStart(s, j, cur + 1, tEnd)) {
                j = findTemplateLineCommentEnd(s, j, tEnd, false, allowJsx);
                continue;
              }
              if (dc === '"' || dc === "'") { declQuote = dc; j++; continue; }
              if (dc === "(") parenDepth++;
              else if (dc === ")") {
                if (parenDepth === 0 && interpDepth === 0) {
                  stop = j;
                  break;
                }
                parenDepth = Math.max(0, parenDepth - 1);
              } else if (dc === "#" && s[j + 1] === "{") { interpDepth++; j += 2; continue; }
              else if (interpDepth > 0) {
                if (dc === "{") interpDepth++;
                else if (dc === "}") interpDepth--;
              } else if (dc === "[") {
                bracketDepth++;
              } else if (dc === "]") {
                if (isBracketBound && bracketDepth === 0 && parenDepth === 0) {
                  stop = j;
                  break;
                }
                if (bracketDepth > 0) bracketDepth--;
              } else if (dc === ";" && parenDepth === 0) {
                stop = j + 1;
                break;
              } else if ((dc === "{" || dc === "}") && parenDepth === 0) {
                stop = j;
                break;
              }
              j++;
            }
            maskRangePreservingLines(chars, k, stop);
            k = Math.max(k + 1, stop);
            continue;
          }
        }
      }
      k++;
    }
  }
  return chars.join("");
}

export function isValidJsObjKeyPos(str, idx, scanOptions = null, markupCtx = null) {
  const s = String(str || "");
  const ctx = scanOptions || markupCtx ? markupCtx || scanMarkupContexts(s, scanOptions || {}) : null;
  if (ctx) {
    if (ctx.proseSpans?.some(([ps, pe]) => idx >= ps && idx < pe)) return false;
    let bestSpan = null;
    for (const tag of ctx.openTags || []) {
      for (const ex of tag.exprSpans || []) {
        if (idx > ex.start && idx < ex.end - 1) {
          const cand = { start: ex.start + 1, end: ex.end - 1 };
          if (!bestSpan || cand.end - cand.start < bestSpan.end - bestSpan.start) bestSpan = cand;
        }
      }
      for (const [qs, qe] of tag.attrValueSpans || []) {
        if (
          idx > qs &&
          idx < qe - 1 &&
          /(?<![a-zA-Z0-9_-])(?::|v-bind:)[a-zA-Z0-9_.:-]+\s*=\s*$/.test(s.slice(Math.max(tag.start, qs - 64), qs))
        ) {
          const cand = { start: qs + 1, end: qe - 1 };
          if (!bestSpan || cand.end - cand.start < bestSpan.end - bestSpan.start) bestSpan = cand;
        }
      }
    }
    if (bestSpan) {
      return isValidJsObjKeyPos(s.slice(bestSpan.start, bestSpan.end), idx - bestSpan.start);
    }
  }
  let b = idx - 1;
  while (b >= 0 && /[ \t\r\n]/.test(s[b])) b--;
  if (b < 0 || (s[b] !== "{" && s[b] !== ",")) return false;
  let openBrace = b;
  if (s[b] === ",") {
    let q = null;
    let lastSig = "";
    const pStack = [];
    const delimStack = [];
    let k = 0;
    while (k < b) {
      if (!q && ctx?.proseSpans?.length) {
        const pSpan = ctx.proseSpans.find(([ps, pe]) => k >= ps && k < pe);
        if (pSpan) {
          k = Math.min(b, pSpan[1]);
          continue;
        }
      }
      const c = s[k];
      if (q) {
        if (c === "\\" && k + 1 < b) {
          k += quotedEscLen(s, k, b);
          continue;
        }
        if (q === "`" && c === "$" && k + 1 < b && s[k + 1] === "{") {
          delimStack.push({ ch: "${", pos: k });
          q = null;
          lastSig = "{";
          k += 2;
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) {
          q = null;
          lastSig = c === "\n" ? "" : c;
        }
        k++;
        continue;
      }
      if (c === "/" && k + 1 < b && s[k + 1] === "/") {
        const nl = s.indexOf("\n", k + 2);
        if (nl === -1 || nl >= b) return false;
        k = nl + 1;
        continue;
      }
      if (c === "/" && k + 1 < b && s[k + 1] === "*") {
        const ce = s.indexOf("*/", k + 2);
        if (ce === -1 || ce + 2 > b) return false;
        k = ce + 2;
        continue;
      }
      if (c === "/") {
        const reEnd = skipJsRegexInExpr(s, k, lastSig, 0, true, true);
        if (reEnd !== -1) {
          if (reEnd > b) return false;
          lastSig = "/";
          k = reEnd;
          continue;
        }
      }
      if (c === '"' || c === "'" || c === "`") {
        if (c === "'" && isProseContractionQuote(s, k, 0, b)) {
          k++;
          continue;
        }
        q = c;
        lastSig = c;
        k++;
        continue;
      }
      if (c === "=" && k + 1 < b && s[k + 1] === ">") {
        lastSig = "=>";
        k += 2;
        continue;
      }
      if (c === "{" || c === "(" || c === "[") {
        delimStack.push({ ch: c, pos: k });
        if (c === "(") pStack.push(isCtrlParenAt(s, k, 0, true));
        lastSig = c;
      } else if (c === "}") {
        if (delimStack.length > 0) {
          const top = delimStack[delimStack.length - 1];
          if (top.ch === "${") {
            delimStack.pop();
            q = "`";
            lastSig = "`";
            k++;
            continue;
          }
          if (top.ch === "{") delimStack.pop();
        }
        lastSig = "}";
      } else if (c === ")") {
        if (delimStack.length > 0 && delimStack[delimStack.length - 1].ch === "(") delimStack.pop();
        lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      } else if (c === "]") {
        if (delimStack.length > 0 && delimStack[delimStack.length - 1].ch === "[") delimStack.pop();
        lastSig = "]";
      } else if (!/\s/.test(c)) {
        lastSig = c;
      }
      k++;
    }
    if (q || delimStack.length === 0) return false;
    const topDelim = delimStack[delimStack.length - 1];
    if (topDelim.ch !== "{") return false;
    openBrace = topDelim.pos;
  }
  const before = s.slice(Math.max(0, openBrace - 28), openBrace).trimEnd();
  if (
    before !== "" &&
    (!/(?:[=([,{:?+&|!"']|\b(?:return|default|yield|await|throw|case))$/.test(before) || /=>$/.test(before))
  ) {
    return false;
  }
  if (s[b] === ",") {
    const between = s.slice(openBrace + 1, b);
    if (isInsideOpenMarkupChildren(between, s, openBrace + 1)) return false;
  }
  return true;
}

export function canStartJsTemplateLiteral(src, backtickIdx, prevContextSrc = null, openMarkupOverride = null, allowJsx = null) {
  const s = String(src || "");
  const ctx =
    prevContextSrc !== null ? String(prevContextSrc) : s.slice(Math.max(0, backtickIdx - 4096), backtickIdx);
  const ctxStart = prevContextSrc !== null ? backtickIdx - ctx.length : Math.max(0, backtickIdx - 4096);
  if (
    openMarkupOverride !== null
      ? openMarkupOverride
      : isInsideOpenMarkupChildren(ctx, ctxStart >= 0 ? s : null, Math.max(0, ctxStart))
  ) {
    return false;
  }
  const effAllowJsx = allowJsx !== null ? Boolean(allowJsx) : openMarkupOverride !== false;
  return canStartBacktickAfterJsContext(s, backtickIdx, ctx, effAllowJsx);
}

function classifyOpenMarkupEnd(ctx, fullSrc = null, baseOffset = 0) {
  const s = String(ctx || "");
  if (!s.includes("<")) return { inChildren: false, inOpenTagAttr: false };
  const ctxStack = [];
  let quote = null;
  let lastSig = "";
  const parenStack = [];
  let i = 0;
  const topFrame = () => (ctxStack.length > 0 ? ctxStack[ctxStack.length - 1] : null);
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        i += quotedEscLen(s, i, s.length);
        continue;
      }
      if (quote === "`" && ch === "$" && s[i + 1] === "{") {
        ctxStack.push({ kind: "brace", isTpl: true });
        quote = null;
        lastSig = "{";
        i += 2;
        continue;
      }
      if (ch === quote || (quote !== "`" && ch === "\n")) {
        quote = null;
        lastSig = ch;
      }
      i++;
      continue;
    }
    const top = topFrame();
    if (top && top.kind === "markup") {
      if (ch === "{") {
        ctxStack.push({ kind: "brace", isTpl: false });
        lastSig = "{";
        i++;
        continue;
      }
      if (ch === "<") {
        if (s.startsWith("<!--", i)) {
          const ce = s.indexOf("-->", i + 4);
          if (ce === -1) return { inChildren: true, inOpenTagAttr: false };
          i = ce + 3;
          continue;
        }
        const closeM = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(i, i + 80));
        if (closeM) {
          const ct = (closeM[1] || "").toLowerCase();
          if (!ct) {
            if (top.kind === "markup") ctxStack.pop();
          } else {
            for (let k = ctxStack.length - 1; k >= 0; k--) {
              if (ctxStack[k].kind !== "markup") break;
              if (ctxStack[k].tag === ct) {
                ctxStack.length = k;
                break;
              }
            }
          }
          i += closeM[0].length;
          lastSig = ">";
          continue;
        }
        const tagRes = parseMarkupOpenTagCore(
          s,
          i,
          true,
          false,
          fullSrc ? { fullSrc, fullOffset: baseOffset, minOffset: baseOffset, preCtx: s.slice(Math.max(0, i - 32), i) } : null
        );
        if (tagRes) {
          if (!tagRes.selfClosing) {
            if (isRawHtmlTag(tagRes, "script", true)) {
              const cm = /<\/script\s*>/gi;
              cm.lastIndex = tagRes.end;
              const hit = cm.exec(s);
              if (!hit) return { inChildren: false, inOpenTagAttr: false };
              i = hit.index + hit[0].length;
              lastSig = ">";
              continue;
            }
            if (isRawHtmlTag(tagRes, "style", true)) {
              const cm = /<\/style\s*>/gi;
              cm.lastIndex = tagRes.end;
              const hit = cm.exec(s);
              if (!hit) return { inChildren: false, inOpenTagAttr: false };
              i = hit.index + hit[0].length;
              lastSig = ">";
              continue;
            }
            if (!(/^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagRes.tag))) ctxStack.push({ kind: "markup", tag: tagRes.tag });
          }
          i = tagRes.end;
          lastSig = ">";
          continue;
        }
        const inc = inspectIncompleteOpenTagPrefix(s, i, true);
        if (inc) {
          return inc.exprStart === -1
            ? { inChildren: false, inOpenTagAttr: true }
            : classifyOpenMarkupEnd(s.slice(inc.exprStart), fullSrc, baseOffset + inc.exprStart);
        }
      }
      i++;
      continue;
    }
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
    if (ch === "/") {
      const reEnd = skipJsRegexInExpr(s, i, lastSig, 0);
      if (reEnd !== -1) {
        i = reEnd;
        lastSig = "/";
        continue;
      }
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const isContract = isProseContractionQuote(s, i, 0);
      if (
        !isContract &&
        (ch !== "`" || canStartBacktickAfterJsContext(s, i, s.slice(Math.max(0, i - 8192), i)))
      ) {
        quote = ch;
      }
      i++;
      continue;
    }
    if (ch === "(") {
      parenStack.push(isCtrlParenAt(s, i, 0, true));
      lastSig = "(";
    } else if (ch === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
    } else if (ch === "{") {
      ctxStack.push({ kind: "brace", isTpl: false });
      lastSig = "{";
    } else if (ch === "}") {
      if (top && top.kind === "brace") {
        const popped = ctxStack.pop();
        if (popped.isTpl) {
          quote = "`";
          i++;
          continue;
        }
      }
      lastSig = "}";
    } else if (ch === "<") {
      const prevChar = i > 0 ? s[i - 1] : "";
      const isJsKw =
        prevChar &&
        /[A-Za-z]/.test(prevChar) &&
        /(?:^|[^\w$.#])(?:return|case|throw|else|default|yield|await|void)$/.test(s.slice(Math.max(0, i - 16), i));
      const blockedById = !isJsKw && /[A-Za-z0-9_$\]\])]/.test(prevChar);
      if (!blockedById) {
        const tagRes = parseMarkupOpenTagCore(
          s,
          i,
          true,
          false,
          fullSrc ? { fullSrc, fullOffset: baseOffset, minOffset: baseOffset, preCtx: s.slice(Math.max(0, i - 32), i) } : null
        );
        if (tagRes) {
          if (!tagRes.selfClosing) {
            if (isRawHtmlTag(tagRes, "script", true)) {
              const cm = /<\/script\s*>/gi;
              cm.lastIndex = tagRes.end;
              const hit = cm.exec(s);
              if (!hit) return { inChildren: false, inOpenTagAttr: false };
              i = hit.index + hit[0].length;
              lastSig = ">";
              continue;
            }
            if (isRawHtmlTag(tagRes, "style", true)) {
              const cm = /<\/style\s*>/gi;
              cm.lastIndex = tagRes.end;
              const hit = cm.exec(s);
              if (!hit) return { inChildren: false, inOpenTagAttr: false };
              i = hit.index + hit[0].length;
              lastSig = ">";
              continue;
            }
            if (!(/^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagRes.tag))) ctxStack.push({ kind: "markup", tag: tagRes.tag });
          }
          i = tagRes.end;
          lastSig = ">";
          continue;
        }
        const inc = inspectIncompleteOpenTagPrefix(s, i, true);
        if (inc) {
          return inc.exprStart === -1
            ? { inChildren: false, inOpenTagAttr: true }
            : classifyOpenMarkupEnd(s.slice(inc.exprStart), fullSrc, baseOffset + inc.exprStart);
        }
      }
      lastSig = "<";
    } else if (!/\s/.test(ch)) {
      lastSig = ch === ">" && i > 0 && s[i - 1] === "=" ? "=>" : ch;
    }
    i++;
  }
  const t = topFrame();
  return { inChildren: Boolean(t && t.kind === "markup"), inOpenTagAttr: false };
}

function isInsideOpenMarkupChildren(ctx, fullSrc = null, baseOffset = 0) {
  return classifyOpenMarkupEnd(ctx, fullSrc, baseOffset).inChildren;
}

export function findSvelteStyleDirectives(src) {
  const s = String(src || "");
  const out = [];
  const re = /(?<![a-zA-Z0-9_-])style:(--[a-zA-Z0-9_-]+|[a-z][a-z0-9-]*)(?:\|important)?\s*=\s*/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    const prop = m[1];
    const isCustomProp = prop.startsWith("--");
    const valPos = m.index + m[0].length;
    const ch = s[valPos];
    if (ch === '"' || ch === "'") {
      let k = valPos + 1;
      while (k < s.length && s[k] !== ch) {
        if (s[k] === "{") {
          const eb = findBalancedDelimEndSimple(s, k, "{", "}");
          if (eb !== -1) {
            k = eb + 1;
            continue;
          }
        }
        k++;
      }
      if (k < s.length && s[k] === ch) {
        out.push({
          prop,
          isCustomProp,
          isExpr: false,
          start: m.index,
          end: k + 1,
          valStart: valPos + 1,
          valEnd: k,
          value: s.slice(valPos + 1, k),
        });
        re.lastIndex = k + 1;
      }
    } else if (ch === "{") {
      const endBrace = findBalancedDelimEndSimple(s, valPos, "{", "}");
      if (endBrace !== -1) {
        out.push({
          prop,
          isCustomProp,
          isExpr: true,
          start: m.index,
          end: endBrace + 1,
          valStart: valPos + 1,
          valEnd: endBrace,
          value: s.slice(valPos + 1, endBrace),
        });
        re.lastIndex = endBrace + 1;
      }
    }
  }
  return out;
}

export function endsWithGenericTaggedTemplate(src, backtickIdx, allowJsx = true) {
  const s = String(src || "");
  let gk = skipWsAndJsCommentsBack(s, backtickIdx - 1, 0, allowJsx);
  const isClosedBlockCmtBeforeGt =
    gk >= 4 && s[gk - 1] === "/" && s[gk - 2] === "*" && findBlockCommentOpenBack(s, gk - 1, 0, allowJsx) !== -1;
  if (gk < 0 || s[gk] !== ">" || s[gk - 1] === "=" || (s[gk - 1] === "/" && !isClosedBlockCmtBeforeGt)) return false;
  gk--;
  let angle = 1;
  let brace = 0;
  let paren = 0;
  let brack = 0;
  let gnl = 0;
  let checkedLineStart = -1;
  while (gk >= 0 && angle > 0) {
    const curLineStart = s.lastIndexOf("\n", gk) + 1;
    if (curLineStart !== checkedLineStart) {
      checkedLineStart = curLineStart;
      const lc = findLineCommentStartOnLine(s, curLineStart, gk + 1, 0, allowJsx);
      if (lc !== -1) {
        gk = lc - 1;
        continue;
      }
    }
    const gc = s[gk];
    if (gc === "\n") {
      gnl++;
      if (gnl > 40) return false;
      gk--;
      continue;
    }
    if (gc === "/" && gk >= 3 && s[gk - 1] === "*") {
      const openIdx = findBlockCommentOpenBack(s, gk, 0, allowJsx);
      if (openIdx === -1) return false;
      gnl += (s.slice(openIdx, gk + 1).match(/\n/g) || []).length;
      if (gnl > 40) return false;
      gk = openIdx - 1;
      continue;
    }
    if (gc === "`") {
      const winStart = Math.max(0, gk - 800);
      let matchedOpen = -1;
      let scanQ = null;
      for (let cand = winStart; cand < gk; cand++) {
        const sc = s[cand];
        if (scanQ) {
          if (sc === "\\" && cand + 1 < gk) {
            cand++;
            continue;
          }
          if (sc === scanQ || sc === "\n") scanQ = null;
          continue;
        }
        if (sc === '"' || sc === "'") {
          scanQ = sc;
          continue;
        }
        if (sc !== "`") continue;
        let f = cand + 1;
        let ok = true;
        while (f < gk) {
          if (s[f] === "\\" && f + 1 < gk) {
            f += 2;
            continue;
          }
          if (s[f] === "$" && s[f + 1] === "{") {
            const be = findBalancedDelimEndSimple(s, f + 1, "{", "}");
            if (be === -1 || be >= gk) {
              ok = false;
              break;
            }
            f = be + 1;
            continue;
          }
          if (s[f] === "`") {
            ok = false;
            break;
          }
          f++;
        }
        if (ok && f === gk) {
          matchedOpen = cand;
          break;
        }
      }
      if (matchedOpen === -1) return false;
      gnl += (s.slice(matchedOpen, gk).match(/\n/g) || []).length;
      if (gnl > 40) return false;
      gk = matchedOpen - 1;
      continue;
    }
    if (gc === '"' || gc === "'") {
      gk--;
      while (gk >= 0) {
        if (s[gk] === "\n") return false;
        if (s[gk] === gc) {
          let bs = 0;
          while (gk - 1 - bs >= 0 && s[gk - 1 - bs] === "\\") bs++;
          if (bs % 2 === 0) break;
        }
        gk--;
      }
      if (gk < 0) return false;
      gk--;
      continue;
    }
    if (gc === "}") brace++;
    else if (gc === "{") { if (brace > 0) brace--; else return false; }
    else if (gc === ")") paren++;
    else if (gc === "(") { if (paren > 0) paren--; else return false; }
    else if (gc === "]") brack++;
    else if (gc === "[") { if (brack > 0) brack--; else return false; }
    else if (brace === 0 && paren === 0 && brack === 0) {
      if (gc === ">" && gk > 0 && s[gk - 1] === "=") { gk -= 2; continue; }
      if (gc === ";") return false;
      if (gc === ">") angle++;
      else if (gc === "<") {
        angle--;
        if (angle === 0) break;
      }
    }
    gk--;
  }
  if (angle !== 0 || gk < 1 || s[gk] !== "<" || (s[gk + 1] === "/" && s[gk + 2] !== "*" && s[gk + 2] !== "/")) return false;
  const bk = skipWsAndJsCommentsBack(s, gk - 1, 0, allowJsx);
  if (bk < 0 || !/[A-Za-z0-9_$)\]]/.test(s[bk])) return false;
  let idS = bk;
  while (idS > 0 && /[A-Za-z0-9_$]/.test(s[idS - 1])) idS--;
  const ident = s.slice(idS, bk + 1);
  return !/^(?:if|else|for|while|with|do|try|finally|return|case|throw)$/.test(ident);
}

function blankCssCustomPropsInTemplateExprPreservingLines(maskFn, src, exprStart, exprEnd, allowJsx = true, depth = 0) {
  if (depth > 6 || exprEnd <= exprStart) return;
  let k = exprStart;
  let lastSig = "";
  const parenStack = [];
  while (k < exprEnd) {
    const ch = src[k];
    if (ch === "/" && k + 1 < exprEnd && src[k + 1] === "*") {
      const ce = src.indexOf("*/", k + 2);
      k = ce === -1 || ce + 2 > exprEnd ? exprEnd : ce + 2;
      continue;
    }
    if (ch === "/" && k + 1 < exprEnd && src[k + 1] === "/") {
      const nl = src.indexOf("\n", k + 2);
      k = nl === -1 || nl + 1 > exprEnd ? exprEnd : nl + 1;
      continue;
    }
    const reEnd = skipJsRegexInExpr(src, k, lastSig, exprStart, false, allowJsx);
    if (reEnd !== -1 && reEnd <= exprEnd) {
      k = reEnd;
      lastSig = "/";
      continue;
    }
    if (allowJsx) {
      const jsxEnd = skipJsxElementIfAllowed(src, k, exprEnd, lastSig, exprStart);
      if (jsxEnd !== -1) {
        k = jsxEnd;
        lastSig = ">";
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      let ek = k + 1;
      let closed = false;
      while (ek < exprEnd) {
        if (src[ek] === "\\" && ek + 1 < exprEnd) { ek += quotedEscLen(src, ek, exprEnd); continue; }
        if (src[ek] === ch) { closed = true; break; }
        if (src[ek] === "\n") break;
        ek++;
      }
      if (closed) {
        const isObjKey =
          /^\s*:/.test(src.slice(ek + 1, Math.min(exprEnd, ek + 9))) &&
          isValidJsObjKeyPos(src.slice(exprStart, exprEnd), k - exprStart);
        const isComp =
          /(?:===?|!==?)\s*$/.test(src.slice(Math.max(exprStart, k - 12), k)) ||
          /^\s*(?:===?|!==?)/.test(src.slice(ek + 1, Math.min(exprEnd, ek + 12)));
        if (!isObjKey && !isComp) {
          const rawSlice = src.slice(k + 1, ek);
          if (rawSlice.includes("--")) {
            const cleanCss = stripRawCssCommentsPreservingLines(normalizeJsCssQuoteEscapesPreservingOffsets(rawSlice));
            blankCssCustomPropDeclsPreservingLines(cleanCss, {
              allowTemplateExpr: false,
              onBlank: (bs, be) => maskFn(k + 1 + bs, k + 1 + be),
            });
          }
        }
        k = ek + 1;
        lastSig = ch;
        continue;
      }
    } else if (ch === "`") {
      let ti = k + 1;
      let tEnd = -1;
      while (ti < exprEnd) {
        const tc = src[ti];
        if (tc === "\\" && ti + 1 < exprEnd) { ti += 2; continue; }
        if (tc === "$" && ti + 1 < exprEnd && src[ti + 1] === "{") {
          const eEnd = findBalancedDelimEndSimple(src, ti + 1, "{", "}", allowJsx);
          if (eEnd === -1 || eEnd >= exprEnd) break;
          ti = eEnd + 1;
          continue;
        }
        if (tc === "`") { tEnd = ti; break; }
        ti++;
      }
      if (tEnd !== -1) {
        const isObjKey =
          /^\s*:/.test(src.slice(tEnd + 1, Math.min(exprEnd, tEnd + 9))) &&
          isValidJsObjKeyPos(src.slice(exprStart, exprEnd), k - exprStart);
        const isComp =
          /(?:===?|!==?)\s*$/.test(src.slice(Math.max(exprStart, k - 12), k)) ||
          /^\s*(?:===?|!==?)/.test(src.slice(tEnd + 1, Math.min(exprEnd, tEnd + 12)));
        if (!isObjKey && !isComp) {
          const rawSlice = src.slice(k + 1, tEnd);
          if (rawSlice.includes("--") || rawSlice.includes("${")) {
            blankCssCustomPropDeclsPreservingLines(stripCssCommentsInTemplatePreservingLines(rawSlice, allowJsx), {
              allowTemplateExpr: true,
              allowJsx,
              depth: depth + 1,
              onBlank: (bs, be) => maskFn(k + 1 + bs, k + 1 + be),
            });
          }
        }
        k = tEnd + 1;
        lastSig = "`";
        continue;
      }
    } else if (ch === "(") {
      parenStack.push(isCtrlParenAt(src, k, exprStart, allowJsx));
      lastSig = "(";
    } else if (ch === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
    } else if (!/\s/.test(ch)) {
      lastSig = ch === ">" && k > exprStart && src[k - 1] === "=" ? "=>" : ch;
    }
    k++;
  }
}

/**
 * Blank CSS custom property declarations (`--name: ...;`) while preserving newlines,
 * skipping quoted `--var:` substrings and respecting nested parentheses (e.g. `color-mix(..., var(..., rgb(...)))`).
 */
export function blankCssCustomPropDeclsPreservingLines(cssSlice, opts = {}) {
  const allowBracedExpr = Boolean(opts?.allowBracedExpr);
  const allowTemplateExpr = Boolean(opts?.allowTemplateExpr);
  const allowJsx = opts?.allowJsx !== undefined ? Boolean(opts.allowJsx) : allowTemplateExpr;
  const depth = Number(opts?.depth || 0);
  const onBlank = typeof opts?.onBlank === "function" ? opts.onBlank : null;
  const s = String(cssSlice || "");
  const chars = s.split("");
  const maskAndNotify = (startIdx, stopIdx) => {
    maskRangePreservingLines(chars, startIdx, stopIdx);
    if (onBlank) onBlank(startIdx, stopIdx);
  };
  let i = 0;
  let quote = null;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        if (allowTemplateExpr) {
          const esc = advanceTemplateEscapeInsideQuote(s, i, s.length, quote);
          i = esc.nextIdx;
          continue;
        }
        i += quotedEscLen(s, i, s.length);
        continue;
      }
      if (allowTemplateExpr && ch === "$" && s[i + 1] === "{") {
        const openB = i + 1;
        const endB = findBalancedDelimEndSimple(s, openB, "{", "}", allowJsx);
        if (endB !== -1) {
          i = endB + 1;
          continue;
        }
      }
      if (ch === quote || ch === "\n") quote = null;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      i = allowTemplateExpr ? advanceTemplateEscapeOutsideQuote(s, i, s.length) : i + 2;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const ce = allowTemplateExpr
        ? findTemplateBlockCommentEnd(s, i, s.length, false, allowJsx)
        : (() => {
            const idx = s.indexOf("*/", i + 2);
            return idx === -1 ? -1 : idx + 2;
          })();
      i = ce === -1 ? s.length : ce;
      continue;
    }
    if ((allowBracedExpr && ch === "{") || (allowTemplateExpr && ch === "$" && s[i + 1] === "{")) {
      const openB = ch === "$" ? i + 1 : i;
      const endB = findBalancedDelimEndSimple(s, openB, "{", "}", allowJsx);
      if (endB !== -1) {
        if (allowTemplateExpr && ch === "$") {
          blankCssCustomPropsInTemplateExprPreservingLines(maskAndNotify, s, openB + 1, endB, allowJsx, depth + 1);
        }
        i = endB + 1;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "-" && s[i + 1] === "-") {
      const prev = i > 0 ? s[i - 1] : "";
      if (!/[a-zA-Z0-9_.&$-]/.test(prev)) {
        const m = /^--[a-zA-Z0-9_-]+\s*:(?!:)/.exec(s.slice(i, i + 128));
        if (m) {
          let bp = i - 1;
          while (bp >= 0 && (s[bp] === " " || s[bp] === "\t")) bp--;
          const isBracketBound = bp >= 0 && s[bp] === "[";
          let j = i + m[0].length;
          let parenDepth = 0;
          let bracketDepth = 0;
          let interpDepth = 0;
          let declQuote = null;
          let stop = s.length;
          while (j < s.length) {
            const dc = s[j];
            if (declQuote) {
              if (dc === "\\" && j + 1 < s.length) {
                if (allowTemplateExpr) {
                  const esc = advanceTemplateEscapeInsideQuote(s, j, s.length, declQuote);
                  j = esc.nextIdx;
                  continue;
                }
                j += quotedEscLen(s, j, s.length);
                continue;
              }
              if (allowTemplateExpr && dc === "$" && s[j + 1] === "{") {
                const openB = j + 1;
                const endB = findBalancedDelimEndSimple(s, openB, "{", "}", allowJsx);
                if (endB !== -1) {
                  j = endB + 1;
                  continue;
                }
              }
              if (dc === declQuote || dc === "\n") declQuote = null;
              j++;
              continue;
            }
            if (dc === "\\" && j + 1 < s.length) {
              j = allowTemplateExpr ? advanceTemplateEscapeOutsideQuote(s, j, s.length) : j + 2;
              continue;
            }
            if (dc === "/" && s[j + 1] === "*") {
              const ce = allowTemplateExpr
                ? findTemplateBlockCommentEnd(s, j, s.length, false, allowJsx)
                : (() => {
                    const idx = s.indexOf("*/", j + 2);
                    return idx === -1 ? -1 : idx + 2;
                  })();
              j = ce === -1 ? s.length : ce;
              continue;
            }
            if (((allowBracedExpr && dc === "{") || (allowTemplateExpr && dc === "$" && s[j + 1] === "{")) && interpDepth === 0) {
              const openB = dc === "$" ? j + 1 : j;
              const endB = findBalancedDelimEndSimple(s, openB, "{", "}", allowJsx);
              if (endB !== -1) {
                j = endB + 1;
                continue;
              }
            }
            if (dc === '"' || dc === "'") {
              declQuote = dc;
              j++;
              continue;
            }
            if (dc === "#" && s[j + 1] === "{") {
              interpDepth++;
              j += 2;
              continue;
            }
            if (dc === "(") {
              parenDepth++;
              j++;
              continue;
            }
            if (dc === ")") {
              if (parenDepth === 0 && interpDepth === 0) {
                stop = j;
                break;
              }
              parenDepth--;
              j++;
              continue;
            }
            if (dc === "[") {
              bracketDepth++;
              j++;
              continue;
            }
            if (dc === "]") {
              if (isBracketBound && bracketDepth === 0 && parenDepth === 0 && interpDepth === 0) {
                stop = j;
                break;
              }
              if (bracketDepth > 0) bracketDepth--;
              j++;
              continue;
            }
            if (dc === "}" && interpDepth > 0) {
              interpDepth--;
              j++;
              continue;
            }
            if ((dc === ";" || dc === "}" || dc === "{") && parenDepth === 0 && interpDepth === 0) {
              stop = dc === ";" ? j + 1 : j;
              break;
            }
            j++;
          }
          maskAndNotify(i, stop);
          i = stop;
          continue;
        }
      }
    }
    i++;
  }
  return chars.join("");
}

export function findHardcodedColorFunctions(src) {
  const s = String(src || "");
  const out = [];
  const headRe = /\b(rgba?|hsla?|hwb|lch|oklch|lab|oklab|color-mix|light-dark|color)\(/gi;
  let cursor = 0;
  let m;
  while ((m = headRe.exec(s)) !== null) {
    if (m.index < cursor) continue;
    const prev = m.index > 0 ? s[m.index - 1] : "";
    if (prev === "." || prev === "$" || prev === "-") continue;
    const fnName = m[1].toLowerCase();
    const openIdx = m.index + m[0].length - 1;
    let depth = 1;
    let q = null;
    let i = openIdx + 1;
    let aborted = false;
    const hardStop = Math.min(s.length, openIdx + 512);
    while (i < hardStop && depth > 0) {
      const ch = s[i];
      if (q) {
        if (ch === "\\" && i + 1 < hardStop) {
          i += quotedEscLen(s, i, hardStop);
          continue;
        }
        if (ch === q || ch === "\n") q = null;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        q = ch;
        i++;
        continue;
      }
      if (ch === ";" || ch === "{" || ch === "}" || ch === "<" || ch === ">") {
        aborted = true;
        break;
      }
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      i++;
    }
    if (aborted || depth !== 0) {
      cursor = openIdx + 1;
      headRe.lastIndex = cursor;
      continue;
    }
    const full = s.slice(m.index, i);
    const inner = s.slice(openIdx + 1, i - 1).trim();
    cursor = openIdx + 1;
    headRe.lastIndex = cursor;
    if (!inner || /^["']/.test(inner)) continue;
    if (fnName === "color") {
      const isStdColorSpace = /^(?:srgb|srgb-linear|display-p3(?:-linear)?|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?|--[a-z0-9_-]+)\s+(?=[\d.+-]|none\b|(?:calc|min|max|clamp|var)\()/i;
      const isRelColorSpace = /^from\s+\S[\s\S]*\s+(?:srgb|srgb-linear|display-p3(?:-linear)?|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?|--[a-z0-9_-]+)(?:\s+|$)/i;
      if (!isStdColorSpace.test(inner) && !isRelColorSpace.test(inner)) {
        continue;
      }
    } else if (fnName === "color-mix") {
      if (!/^in\s+[a-z0-9-]+\b/i.test(inner) || !inner.includes(",")) {
        continue;
      }
    } else if (fnName === "light-dark") {
      if (
        !inner.includes(",") ||
        (!/(?<![&\\#.])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})(?![0-9a-f_-])/i.test(inner) &&
          !/\b(?:rgba?|hsla?|hwb|lch|oklch|lab|oklab|color-mix|light-dark|color)\(/i.test(inner))
      ) {
        continue;
      }
    } else if (!/(?:\d|from\s+|none\b|calc\(|var\()/i.test(inner)) {
      continue;
    }
    cursor = i;
    headRe.lastIndex = cursor;
    out.push({ index: m.index, text: full });
  }
  return out;
}

function replaceBalancedCssVarCalls(str) {
  const s = String(str || "");
  let out = "";
  let pos = 0;
  const re = /\bvar\s*\(\s*--/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m.index < pos) continue;
    if (m.index > 0 && /[a-zA-Z0-9_-]/.test(s[m.index - 1])) continue;
    const openIdx = s.indexOf("(", m.index);
    const closeIdx = findBalancedDelimEndSimple(s, openIdx, "(", ")", false, false, true);
    if (closeIdx !== -1) {
      out += s.slice(pos, m.index) + "var(--_)";
      pos = closeIdx + 1;
      re.lastIndex = pos;
    }
  }
  return out + s.slice(pos);
}

function collectBalancedCssVarSpans(str) {
  const s = String(str || "");
  const spans = [];
  let pos = 0;
  const re = /\bvar\s*\(\s*--/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m.index < pos) continue;
    if (m.index > 0 && /[a-zA-Z0-9_-]/.test(s[m.index - 1])) continue;
    const openIdx = s.indexOf("(", m.index);
    const closeIdx = findBalancedDelimEndSimple(s, openIdx, "(", ")", false, false, true);
    if (closeIdx !== -1) {
      spans.push([m.index, closeIdx + 1]);
      pos = closeIdx + 1;
      re.lastIndex = pos;
    }
  }
  return spans;
}

function splitTopLevelCssCommaArgs(inner) {
  const s = String(inner || "");
  const parts = [];
  let start = 0;
  let depth = 0;
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\" && i + 1 < s.length) i++;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === "(") depth++;
    else if (c === ")" && depth > 0) depth--;
    else if (c === "," && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

function splitFirstTopLevelSlash(inner) {
  const s = String(inner || "");
  let depth = 0;
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\" && i + 1 < s.length) i++;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === "(") depth++;
    else if (c === ")" && depth > 0) depth--;
    else if (c === "/" && depth === 0) return [s.slice(0, i), s.slice(i + 1)];
  }
  return null;
}

function isSingleColorFnTokenized(fnName, inner) {
  const normInner = replaceBalancedCssVarCalls(inner).trim();
  if (!/\bvar\(\s*--/i.test(normInner)) return false;
  if (/^from\s+/i.test(normInner)) {
    const rest = normInner.replace(/^from\s+/i, "").trimStart();
    if (/^var\(\s*--/i.test(rest) || /^currentcolor(?=$|[\s/])/i.test(rest)) return true;
    const fm = /^([a-z-]+)\(/i.exec(rest);
    if (fm) {
      const closeIdx = findBalancedDelimEndSimple(rest, fm[0].length - 1, "(", ")", false, false, true);
      if (closeIdx !== -1) return isTokenizedColorFn(rest.slice(0, closeIdx + 1));
    }
    return false;
  }
  const slashParts = splitFirstTopLevelSlash(normInner);
  if (slashParts) {
    let basePart = slashParts[0];
    if (fnName === "color") {
      basePart = basePart.replace(/^\s*(?:srgb|srgb-linear|display-p3(?:-linear)?|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?|--[a-z0-9_-]+)\s+/i, "");
    }
    return /\bvar\(\s*--/i.test(basePart);
  }
  const commaArgs = splitTopLevelCssCommaArgs(normInner);
  if (commaArgs.length === 4 || commaArgs.length === 2) {
    return /\bvar\(\s*--/i.test(commaArgs.slice(0, -1).join(","));
  }
  return /\bvar\(\s*--/i.test(normInner);
}

export function isTokenizedColorFn(fnText) {
  const s = String(fnText || "");
  if (!/\bvar\(\s*--/i.test(s)) return false;
  const topBare = replaceBalancedCssVarCalls(maskCssUrlsPreservingLines(s, { onlyWithHash: false }));
  if (/(?<![&\\#.])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/.test(topBare)) {
    return false;
  }
  const varSpans = collectBalancedCssVarSpans(s);
  const checkedCompositeSpans = [];
  const re = /\b(color-mix|light-dark)\s*\(/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (varSpans.some(([vs, ve]) => m.index > vs && m.index < ve)) continue;
    if (m.index > 0 && /[a-zA-Z0-9_-]/.test(s[m.index - 1])) continue;
    const openIdx = s.indexOf("(", m.index);
    const closeIdx = findBalancedDelimEndSimple(s, openIdx, "(", ")", false, false, true);
    if (closeIdx === -1) continue;
    const inner = s.slice(openIdx + 1, closeIdx);
    const args = splitTopLevelCssCommaArgs(inner);
    const fnName = m[1].toLowerCase();
    const branches = fnName === "color-mix" ? args.slice(1) : args;
    for (const branch of branches) {
      const replaced = replaceBalancedCssVarCalls(branch);
      if (/(?<![&\\#.])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/.test(replaced)) {
        return false;
      }
      if (findHardcodedColorFunctions(replaced).some((sub) => !isTokenizedColorFn(sub.text))) {
        return false;
      }
      const subLdRe = /\blight-dark\s*\(/gi;
      let ldm;
      while ((ldm = subLdRe.exec(replaced)) !== null) {
        if (ldm.index > 0 && /[a-zA-Z0-9_-]/.test(replaced[ldm.index - 1])) continue;
        const ldOpen = replaced.indexOf("(", ldm.index);
        const ldClose = findBalancedDelimEndSimple(replaced, ldOpen, "(", ")", false, false, true);
        if (ldClose !== -1 && !isTokenizedColorFn(replaced.slice(ldm.index, ldClose + 1))) {
          return false;
        }
      }
    }
    checkedCompositeSpans.push([m.index, closeIdx + 1]);
    re.lastIndex = closeIdx + 1;
  }
  for (const fn of findHardcodedColorFunctions(s)) {
    if (varSpans.some(([vs, ve]) => fn.index > vs && fn.index < ve)) continue;
    if (checkedCompositeSpans.some(([cs, ce]) => fn.index >= cs && fn.index < ce)) continue;
    const fm = /^([a-z-]+)\s*\(/i.exec(fn.text);
    if (!fm) continue;
    const fnName = fm[1].toLowerCase();
    if (fnName === "color-mix" || fnName === "light-dark") continue;
    const openIdx = fn.text.indexOf("(");
    const closeIdx = findBalancedDelimEndSimple(fn.text, openIdx, "(", ")", false, false, true);
    if (closeIdx !== -1 && !isSingleColorFnTokenized(fnName, fn.text.slice(openIdx + 1, closeIdx))) {
      return false;
    }
  }
  return true;
}

export function extractTwArbitraryBracket(tok) {
  const s = String(tok || "");
  let b = 0;
  let p = 0;
  let q = null;
  let lastColon = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) {
        i++;
        continue;
      }
      if (ch === q) q = null;
      continue;
    }
    if ((b > 0 || p > 0) && (ch === "'" || ch === '"')) {
      q = ch;
      continue;
    }
    if (ch === "(") p++;
    else if (ch === ")" && p > 0) p--;
    else if (ch === "[") b++;
    else if (ch === "]" && b > 0) b--;
    else if (ch === ":" && b === 0 && p === 0) lastColon = i;
  }
  const base = lastColon === -1 ? s : s.slice(lastColon + 1);
  const openIdx = base.indexOf("[");
  if (openIdx === -1) return null;
  let depth = 0;
  let bq = null;
  for (let i = openIdx; i < base.length; i++) {
    const ch = base[i];
    if (bq) {
      if (ch === "\\" && i + 1 < base.length) {
        i++;
        continue;
      }
      if (ch === bq) bq = null;
      continue;
    }
    if (depth > 0 && (ch === "'" || ch === '"')) {
      bq = ch;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return base.slice(openIdx + 1, i);
    }
  }
  return null;
}

export function isTokenizedTwArbitraryColor(tok) {
  const innerBracket = extractTwArbitraryBracket(tok);
  if (!innerBracket) return false;
  const inner = innerBracket
    .replace(
      /^(?:color|background(?:-color|-image)?|border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-color)?|outline(?:-color)?|(?:box|text)-shadow|fill|stroke|accent-color|caret-color|shadow|image|length):/i,
      ""
    )
    .trim();
  if (!inner || inner.startsWith("#")) return false;
  const normFn = inner.replace(/--[a-zA-Z0-9_-]+|_/g, (m) => (m === "_" ? " " : m));
  return isTokenizedColorFn(normFn);
}

function isJsxStartAllowedAt(src, ltIdx, lastSig, minStart = 0) {
  if (lastSig === "" || lastSig === "control)" || lastSig === "=>" || /[=([,:;?&|{}]/.test(lastSig)) return true;
  const prevEnd = skipWsAndJsCommentsBack(src, ltIdx - 1, minStart, true);
  const pre96 = prevEnd >= minStart ? src.slice(Math.max(minStart, prevEnd - 95), prevEnd + 1) : "";
  if (lastSig === ">" || lastSig === "jsx>") {
    return /(?:=>|(?:^|[^*])\/>|<\/[A-Za-z0-9_.:-]*\s*>)\s*$/.test(pre96);
  }
  if (lastSig === "+" || lastSig === "-") {
    if (pre96.endsWith("++") || pre96.endsWith("--")) return false;
    return lastSig === "+";
  }
  if (lastSig === "!") {
    if (isTsNonNullBang(src, ltIdx, minStart, true, true)) return false;
    let b = skipWsAndBlockCommentsBack(src, prevEnd - 1, minStart, false, true);
    while (b >= minStart && src[b] === "!") {
      b = skipWsAndBlockCommentsBack(src, b - 1, minStart, false, true);
    }
    if (b >= minStart && /['"`]/.test(src[b])) return false;
    return true;
  }
  return /(?:^|[^\w$.])(?:return|case|throw|else|default|yield|await|void)\s*$|=>\s*$/.test(pre96.slice(-24));
}

/**
 * How many levels of real call-stack nesting the markup scanners accept (a JSX attribute expression inside a JSX
 * attribute expression, a `${…}` / `{…}` range inside another in `scanMarkupContexts`). Beyond it they throw
 * `DSAF_TOO_DEEP` instead of running into "Maximum call stack size exceeded" at a depth that depends on the platform.
 */
export const MAX_MARKUP_NEST_DEPTH = 256;
export const tooDeeplyNestedError = () =>
  Object.assign(new Error(`too-deeply-nested (> ${MAX_MARKUP_NEST_DEPTH} levels)`), { code: "DSAF_TOO_DEEP" });

// A JSX attribute expression that holds a tag is matched again by each enclosing attribute, which doubled the work per
// level (24 levels did not finish). Nested calls (nestDepth > 0) remember their result for the string being scanned;
// top-level calls, which is every call in ordinary code, skip the cache.
let balancedMemoSrc = null;
let balancedMemo = null;
export function findBalancedDelimEndSimple(s, openIdx, openCh, closeCh, allowJsx = false, stopOnUnmatchedCloseTag = false, isCss = false, nestDepth = 0) {
  if (nestDepth === 0) return findBalancedDelimEndCore(s, openIdx, openCh, closeCh, allowJsx, stopOnUnmatchedCloseTag, isCss, 0);
  if (s !== balancedMemoSrc) {
    balancedMemoSrc = s;
    balancedMemo = new Map();
  }
  const key = `${openIdx}${openCh}${closeCh}${allowJsx ? 1 : 0}${stopOnUnmatchedCloseTag ? 1 : 0}${isCss ? 1 : 0}`;
  let end = balancedMemo.get(key);
  if (end === undefined) balancedMemo.set(key, (end = findBalancedDelimEndCore(s, openIdx, openCh, closeCh, allowJsx, stopOnUnmatchedCloseTag, isCss, nestDepth)));
  return end;
}
function findBalancedDelimEndCore(s, openIdx, openCh, closeCh, allowJsx, stopOnUnmatchedCloseTag, isCss, nestDepth) {
  // Iterative on purpose: `${…}` inside a template literal and `{…}` inside JSX used to be self-calls, and a file with a
  // few thousand nested template literals overflowed the call stack. A nested scan now saves the outer scan's state in
  // `frames` and restarts the loop; when it finds its closer the outer state is restored and the loop goes on after it.
  // Every `return -1` of a nested scan made each outer scan return -1 as well, so those stay plain returns.
  let depth = 1;
  let quote = null;
  let lastSig = openCh;
  let parenStack = [];
  let jsxStack = [];
  let frames = null;
  for (let i = openIdx + 1; i < s.length; i++) {
    const ch = s[i];
    if (jsxStack.length > 0) {
      if (ch === "{") {
        (frames ||= []).push(openIdx, openCh, closeCh, allowJsx, isCss, depth, quote, parenStack, jsxStack);
        openIdx = i;
        openCh = "{";
        closeCh = "}";
        allowJsx = true;
        isCss = false;
        depth = 1;
        quote = null;
        lastSig = "{";
        parenStack = [];
        jsxStack = [];
        continue;
      }
      if (ch === "<" && s[i + 1] === "/") {
        const closeM = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(i, Math.min(s.length, i + 80)));
        if (closeM) {
          const cTag = (closeM[1] || "").toLowerCase();
          if (!cTag) jsxStack.pop();
          else {
            for (let k = jsxStack.length - 1; k >= 0; k--) {
              if (jsxStack[k] === cTag) {
                jsxStack.length = k;
                break;
              }
            }
          }
          i += closeM[0].length - 1;
          if (jsxStack.length === 0) lastSig = ">";
          continue;
        }
      }
      if (ch === "<" && s.startsWith("<!--", i)) {
        const ce = s.indexOf("-->", i + 4);
        if (ce === -1) return -1;
        i = ce + 2;
        continue;
      }
      if (ch === "<") {
        if (s.startsWith("<>", i)) {
          jsxStack.push("");
          i += 1;
          continue;
        }
        const tagObj = parseMarkupOpenTagCore(s, i, true, false, { fullSrc: s, fullOffset: 0, minOffset: openIdx + 1, nestDepth: nestDepth + 1 });
        if (tagObj) {
          const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagObj.tag);
          if (!tagObj.selfClosing && !isVoidHtml) jsxStack.push(tagObj.tag);
          i = tagObj.end - 1;
          continue;
        }
      }
      continue;
    }
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        i += quotedEscLen(s, i, s.length) - 1;
        continue;
      }
      if (quote === "`" && ch === "$" && s[i + 1] === "{") {
        (frames ||= []).push(openIdx, openCh, closeCh, allowJsx, isCss, depth, quote, parenStack, jsxStack);
        i += 1;
        openIdx = i;
        openCh = "{";
        closeCh = "}";
        isCss = false;
        depth = 1;
        quote = null;
        lastSig = "{";
        parenStack = [];
        jsxStack = [];
        continue;
      }
      if (ch === quote || (quote !== "`" && ch === "\n")) {
        if (ch !== "\n") lastSig = ch;
        quote = null;
      }
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const ce = s.indexOf("*/", i + 2);
      if (ce === -1) return -1;
      i = ce + 1;
      continue;
    }
    if (!isCss && ch === "/" && s[i + 1] === "/") {
      const nl = s.indexOf("\n", i + 2);
      if (nl === -1) return -1;
      i = nl;
      continue;
    }
    const reEnd = isCss ? -1 : skipJsRegexInExpr(s, i, lastSig, openIdx + 1, true, allowJsx);
    if (reEnd !== -1) {
      i = reEnd - 1;
      lastSig = "/";
      continue;
    }
    if (
      (allowJsx || stopOnUnmatchedCloseTag) &&
      ch === "<" &&
      s.startsWith("<!--", i) &&
      isJsxStartAllowedAt(s, i, lastSig, openIdx + 1)
    ) {
      const ce = s.indexOf("-->", i + 4);
      if (ce !== -1) {
        i = ce + 2;
        continue;
      }
    }
    if (
      stopOnUnmatchedCloseTag &&
      ch === "<" &&
      s[i + 1] === "/" &&
      /^<\/(?:[A-Za-z][A-Za-z0-9_.:-]*\s*>|>)/.test(s.slice(i, Math.min(s.length, i + 80)))
    ) {
      return -1;
    }
    if (allowJsx && ch === "<" && isJsxStartAllowedAt(s, i, lastSig, openIdx + 1)) {
      if (s.startsWith("<>", i)) {
        jsxStack.push("");
        i += 1;
        continue;
      }
      const tagObj = parseMarkupOpenTagCore(s, i, true, false, { fullSrc: s, fullOffset: 0, minOffset: openIdx + 1, nestDepth: nestDepth + 1 });
      if (tagObj) {
        const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagObj.tag);
        if (!tagObj.selfClosing && !isVoidHtml) jsxStack.push(tagObj.tag);
        else lastSig = ">";
        i = tagObj.end - 1;
        continue;
      }
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(") {
      parenStack.push(isCtrlParenAt(s, i, openIdx + 1, allowJsx));
      if (openCh === "(") depth++;
      lastSig = "(";
    } else if (ch === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      if (closeCh === ")") {
        depth--;
        if (depth === 0) return i;
      }
    } else if (ch === openCh) {
      depth++;
      lastSig = ch;
    } else if (ch === closeCh) {
      depth--;
      if (depth === 0) {
        if (!frames || frames.length === 0) return i;
        jsxStack = frames.pop();
        parenStack = frames.pop();
        quote = frames.pop();
        depth = frames.pop();
        isCss = frames.pop();
        allowJsx = frames.pop();
        closeCh = frames.pop();
        openCh = frames.pop();
        openIdx = frames.pop();
        lastSig = "}";
        continue;
      }
      lastSig = ch;
    } else if (!/\s/.test(ch)) {
      lastSig = ch === ">" && i > openIdx + 1 && s[i - 1] === "=" ? "=>" : ch;
    }
  }
  return -1;
}

export function skipJsxElementIfAllowed(s, ltIdx, endLimit = s.length, lastSig = "", minStart = 0) {
  if (s[ltIdx] !== "<" || !isJsxStartAllowedAt(s, ltIdx, lastSig, minStart)) return -1;
  const jsxStack = [];
  let i = ltIdx;
  if (s.startsWith("<>", ltIdx)) {
    jsxStack.push("");
    i = ltIdx + 2;
  } else {
    const firstTag = parseMarkupOpenTagCore(s, ltIdx, true);
    if (!firstTag || firstTag.end > endLimit) return -1;
    const tagLower = String(firstTag.tag || "").toLowerCase();
    const isVoidHtml = /^[a-z]/.test(s[ltIdx + 1] || "") && VOID_HTML_TAGS.has(tagLower);
    if (firstTag.selfClosing || isVoidHtml) return firstTag.end;
    jsxStack.push(tagLower);
    i = firstTag.end;
  }
  while (i < endLimit && jsxStack.length > 0) {
    const ch = s[i];
    if (ch === "{") {
      const sub = findBalancedDelimEndSimple(s, i, "{", "}", true);
      if (sub === -1 || sub >= endLimit) return -1;
      i = sub + 1;
      continue;
    }
    if (ch === "<" && s[i + 1] === "/") {
      const closeM = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(i, Math.min(endLimit, i + 80)));
      if (closeM) {
        const cTag = (closeM[1] || "").toLowerCase();
        if (!cTag) jsxStack.pop();
        else {
          for (let k = jsxStack.length - 1; k >= 0; k--) {
            if (jsxStack[k] === cTag) {
              jsxStack.length = k;
              break;
            }
          }
        }
        i += closeM[0].length;
        continue;
      }
    }
    if (ch === "<" && s.startsWith("<!--", i)) {
      const ce = s.indexOf("-->", i + 4);
      if (ce === -1 || ce + 3 > endLimit) return -1;
      i = ce + 3;
      continue;
    }
    if (ch === "<") {
      if (s.startsWith("<>", i)) {
        jsxStack.push("");
        i += 2;
        continue;
      }
      const tagObj = parseMarkupOpenTagCore(s, i, true);
      if (tagObj && tagObj.end <= endLimit) {
        const tagLower = String(tagObj.tag || "").toLowerCase();
        const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagLower);
        if (!tagObj.selfClosing && !isVoidHtml) jsxStack.push(tagLower);
        i = tagObj.end;
        continue;
      }
    }
    i++;
  }
  return jsxStack.length === 0 ? i : -1;
}

function isCssTaggedTemplateAt(s, btIdx, minStart) {
  let gk = btIdx - 1;
  while (gk >= minStart && /\s/.test(s[gk])) gk--;
  if (gk < minStart) return false;
  if (s[gk] === ">" && s[gk - 1] !== "=" && s[gk - 1] !== "/") {
    if (!endsWithGenericTaggedTemplate(s, btIdx)) return false;
    gk--;
    let angle = 1;
    let brace = 0;
    let paren = 0;
    let brack = 0;
    while (gk >= minStart && angle > 0) {
      const c = s[gk];
      if (c === "}") brace++;
      else if (c === "{") brace = Math.max(0, brace - 1);
      else if (c === ")") paren++;
      else if (c === "(") paren = Math.max(0, paren - 1);
      else if (c === "]") brack++;
      else if (c === "[") brack = Math.max(0, brack - 1);
      else if (brace === 0 && paren === 0 && brack === 0) {
        if (c === ">") angle++;
        else if (c === "<") {
          angle--;
          if (angle === 0) break;
        }
      }
      gk--;
    }
    if (angle !== 0 || gk <= minStart) return false;
    gk--;
    while (gk >= minStart && /\s/.test(s[gk])) gk--;
  }
  while (gk >= minStart && s[gk] === ")") {
    let p = 1;
    let k = gk - 1;
    while (k >= minStart && p > 0) {
      if (s[k] === ")") p++;
      else if (s[k] === "(") p--;
      k--;
    }
    if (p !== 0) break;
    const prefix = s.slice(Math.max(minStart, k - 48), k + 1);
    let preP = k;
    while (preP >= minStart && /\s/.test(s[preP])) preP--;
    if (preP >= minStart && s[preP] === ">" && preP - 1 >= minStart && s[preP - 1] !== "=") {
      const genOpen = findBalancedOpenBack(s, preP, "<", ">", minStart);
      if (genOpen !== -1) {
        preP = genOpen - 1;
        while (preP >= minStart && /\s/.test(s[preP])) preP--;
      }
    }
    const preGenHead = s.slice(Math.max(minStart, preP - 48), preP + 1);
    if (/(?:^|[^A-Za-z0-9_$.])styled$/.test(preGenHead)) return true;
    if (/\.(?:attrs|withConfig)\s*$/.test(preGenHead)) {
      gk = preP;
      while (gk >= minStart && /\s/.test(s[gk])) gk--;
      const chainCut = s.slice(minStart, gk + 1).replace(/\s*\.(?:attrs|withConfig)\s*$/, "");
      gk = minStart + chainCut.length - 1;
      while (gk >= minStart && /\s/.test(s[gk])) gk--;
      if (gk >= minStart && s[gk] === ">" && gk - 1 >= minStart && s[gk - 1] !== "=") {
        const genOpen = findBalancedOpenBack(s, gk, "<", ">", minStart);
        if (genOpen !== -1) {
          gk = genOpen - 1;
          while (gk >= minStart && /\s/.test(s[gk])) gk--;
        }
      }
      continue;
    }
    break;
  }
  if (gk >= minStart && s[gk] === "]") {
    const openBr = findBalancedOpenBack(s, gk, "[", "]", minStart);
    if (openBr !== -1) {
      let preBr = openBr - 1;
      while (preBr >= minStart && /\s/.test(s[preBr])) preBr--;
      if (preBr >= minStart && s[preBr] === ">" && preBr - 1 >= minStart && s[preBr - 1] !== "=") {
        const genOpen = findBalancedOpenBack(s, preBr, "<", ">", minStart);
        if (genOpen !== -1) {
          preBr = genOpen - 1;
          while (preBr >= minStart && /\s/.test(s[preBr])) preBr--;
        }
      }
      const brHead = s.slice(Math.max(minStart, preBr - 32), preBr + 1);
      if (/(?:^|[^A-Za-z0-9_$.])styled$/.test(brHead)) return true;
    }
  }
  const head = s.slice(Math.max(minStart, gk - 64), gk + 1);
  return /(?:^|[^A-Za-z0-9_$.])(?:styled(?:\.[a-zA-Z0-9_$]+)?|css|createGlobalStyle|keyframes)$/.test(head);
}

function copyStringLiteralsPreservingLines(s, start, end, copySpan, opts = {}) {
  const allowJsx = opts?.allowJsx !== undefined ? Boolean(opts.allowJsx) : true;
  let i = start;
  let quote = null;
  let quoteState = null;
  let skipQuote = false;
  let isObjKeyQuote = false;
  let segStart = start;
  let lastSig = "{";
  const parenStack = [];
  const tplBraces = [];
  const tplSkips = [];
  const tplQuoteStates = [];
  const braceEntries = [{ entryStart: start, p: 0, b: 0 }];
  const findTrailingCompEq = (posAfterQuote) =>
    /^[ \t\r\n]*(?:===?|!==?)/.test(s.slice(posAfterQuote, Math.min(end, posAfterQuote + 16)));
  const isInsideComputedObjKey = (entryStart, quotePos) => {
    const ks = skipJsWsAndComments(s, entryStart, end);
    if (ks >= end || s[ks] !== "[" || quotePos <= ks) return false;
    const closeBr = findBalancedDelimEndSimple(s, ks, "[", "]", allowJsx);
    if (closeBr === -1 || closeBr >= end || quotePos >= closeBr) return false;
    const afterBr = skipJsWsAndComments(s, closeBr + 1, end);
    return afterBr < end && s[afterBr] === ":" && s[afterBr + 1] !== ":";
  };
  const isContentPropPrefix = (entryPfx) => {
    const ks = skipJsWsAndComments(entryPfx, 0, entryPfx.length);
    if (ks >= entryPfx.length) return false;
    if (entryPfx[ks] === "[") {
      const closeBr = findBalancedDelimEndSimple(entryPfx, ks, "[", "]", allowJsx);
      if (closeBr === -1) return false;
      const afterBr = skipJsWsAndComments(entryPfx, closeBr + 1, entryPfx.length);
      if (afterBr >= entryPfx.length || entryPfx[afterBr] !== ":" || entryPfx[afterBr + 1] === ":") return false;
      const rawBracketKey = entryPfx.slice(ks, closeBr + 1);
      const unwrapped = unwrapStaticJsPropKey(rawBracketKey);
      return unwrapped !== rawBracketKey && unwrapped.toLowerCase() === "content";
    }
    const rest = entryPfx.slice(ks);
    const keyM = /^(?:["']content["']|content)(?=$|[\s/:])/i.exec(rest);
    if (!keyM) return false;
    const afterKey = skipJsWsAndComments(rest, keyM[0].length, rest.length);
    return afterKey < rest.length && rest[afterKey] === ":" && rest[afterKey + 1] !== ":";
  };
  while (i < end) {
    const ch = s[i];
    const next = i + 1 < end ? s[i + 1] : "";
    const topEntry = braceEntries[braceEntries.length - 1];
    if (quote) {
      if (ch === "\\" && i + 1 < end) {
        i += quotedEscLen(s, i, end);
        continue;
      }
      if (quote === "`" && ch === "$" && next === "{") {
        if (!skipQuote) copySpan(segStart, i, quoteState, true);
        tplBraces.push(0);
        tplSkips.push(skipQuote);
        tplQuoteStates.push(quoteState);
        braceEntries.push({ entryStart: i + 2, p: 0, b: 0 });
        quote = null;
        quoteState = null;
        skipQuote = false;
        isObjKeyQuote = false;
        lastSig = "{";
        i += 2;
        continue;
      }
      if (ch === quote || (quote !== "`" && ch === "\n")) {
        const isCompRhsCompare = ch === quote && findTrailingCompEq(i + 1);
        const afterQ = ch === quote && isObjKeyQuote ? skipJsWsAndComments(s, i + 1, end) : end;
        const isObjKey = ch === quote && isObjKeyQuote && afterQ < end && s[afterQ] === ":" && s[afterQ + 1] !== ":";
        if (!skipQuote && !isCompRhsCompare && !isObjKey) copySpan(segStart, i, quoteState, true);
        if (ch !== "\n") lastSig = ch;
        quote = null;
        quoteState = null;
        skipQuote = false;
        isObjKeyQuote = false;
      }
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      const ce = s.indexOf("*/", i + 2);
      i = ce === -1 || ce + 2 > end ? end : ce + 2;
      continue;
    }
    if (ch === "/" && next === "/") {
      const nl = s.indexOf("\n", i + 2);
      i = nl === -1 || nl + 1 > end ? end : nl + 1;
      continue;
    }
    const reEnd = skipJsRegexInExpr(s, i, lastSig, start, true, allowJsx);
    if (reEnd !== -1 && reEnd <= end) {
      i = reEnd;
      lastSig = "/";
      continue;
    }
    if (allowJsx) {
      const jsxEnd = skipJsxElementIfAllowed(s, i, end, lastSig, start);
      if (jsxEnd !== -1) {
        i = jsxEnd;
        lastSig = ">";
        continue;
      }
    }
    if (ch === "`" && isCssTaggedTemplateAt(s, i, start)) {
      let tk = i + 1;
      while (tk < end) {
        if (s[tk] === "\\" && tk + 1 < end) {
          tk += quotedEscLen(s, tk, end);
          continue;
        }
        if (s[tk] === "$" && s[tk + 1] === "{") {
          const be = findBalancedDelimEndSimple(s, tk + 1, "{", "}", allowJsx);
          if (be === -1 || be >= end) {
            tk = end;
            break;
          }
          tk = be + 1;
          continue;
        }
        if (s[tk] === "`") {
          tk++;
          break;
        }
        tk++;
      }
      lastSig = "`";
      i = tk;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const entryPfx = s.slice(topEntry.entryStart, i);
      const beforeQuote = s.slice(Math.max(start, i - 16), i).replace(/[ \t\r\n]+$/, "");
      const isCompLhsCompare = /(?:===?|!==?)$/.test(beforeQuote);
      isObjKeyQuote = topEntry.p === 0 && topEntry.b === 0 && skipJsWsAndComments(s, topEntry.entryStart, end) === i;
      skipQuote =
        tplSkips.some(Boolean) ||
        tplQuoteStates.some((qs) => Boolean(qs && (qs.inCssComment || qs.inLineComment || qs.cssQuote))) ||
        isInsideComputedObjKey(topEntry.entryStart, i) ||
        isContentPropPrefix(entryPfx) ||
        isCompLhsCompare;
      quote = ch;
      quoteState =
        opts.statefulCssQuotes && ch === "`"
          ? { cssQuote: null, inCssComment: false, inLineComment: false, urlParenDepth: 0, urlIsData: false, isTemplate: true }
          : null;
      segStart = i + 1;
      i++;
      continue;
    }
    if (ch === "(") {
      parenStack.push(isCtrlParenAt(s, i, start, allowJsx));
      topEntry.p++;
      lastSig = "(";
    } else if (ch === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      topEntry.p = Math.max(0, topEntry.p - 1);
    } else if (ch === "[") {
      topEntry.b++;
      lastSig = "[";
    } else if (ch === "]") {
      topEntry.b = Math.max(0, topEntry.b - 1);
      lastSig = "]";
    } else if (ch === "{" && tplBraces.length > 0 && tplBraces[tplBraces.length - 1] >= 0) {
      tplBraces[tplBraces.length - 1]++;
      braceEntries.push({ entryStart: i + 1, p: 0, b: 0 });
      lastSig = "{";
    } else if (ch === "{" ) {
      braceEntries.push({ entryStart: i + 1, p: 0, b: 0 });
      lastSig = "{";
    } else if (ch === "}" && tplBraces.length > 0 && tplBraces[tplBraces.length - 1] === 0) {
      if (braceEntries.length > 1) braceEntries.pop();
      tplBraces.pop();
      skipQuote = Boolean(tplSkips.pop());
      quoteState = tplQuoteStates.pop() || null;
      isObjKeyQuote = false;
      quote = "`";
      segStart = i + 1;
      i++;
      continue;
    } else if (ch === "}") {
      if (braceEntries.length > 1) braceEntries.pop();
      if (tplBraces.length > 0) tplBraces[tplBraces.length - 1]--;
      lastSig = "}";
    } else if (ch === "," && topEntry.p === 0 && topEntry.b === 0) {
      topEntry.entryStart = i + 1;
      lastSig = ",";
    } else if (!/\s/.test(ch)) {
      lastSig = ch;
    }
    i++;
  }
  if (quote && !skipQuote) copySpan(segStart, end, quoteState, true);
}

export function parseJsHexEscapeAt(str, idx) {
  if (idx < 0 || idx + 1 >= str.length || str[idx] !== "\\") return null;
  const kind = str[idx + 1];
  if (kind === "x") {
    const hex = str.slice(idx + 2, idx + 4);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
    return { ch: String.fromCodePoint(Number.parseInt(hex, 16)), len: 4 };
  }
  if (kind === "u") {
    if (str[idx + 2] === "{") {
      const closeB = str.indexOf("}", idx + 3);
      if (closeB === -1 || closeB === idx + 3 || closeB - (idx + 3) > 6) return null;
      const hex = str.slice(idx + 3, closeB);
      if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
      const cp = Number.parseInt(hex, 16);
      if (cp > 0x10ffff) return null;
      return { ch: String.fromCodePoint(cp), len: closeB - idx + 1 };
    }
    const hex = str.slice(idx + 2, idx + 6);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
    const hi = Number.parseInt(hex, 16);
    if (hi >= 0xd800 && hi <= 0xdbff && str[idx + 6] === "\\" && str[idx + 7] === "u") {
      const loHex = str.slice(idx + 8, idx + 12);
      if (/^[0-9a-fA-F]{4}$/.test(loHex)) {
        const lo = Number.parseInt(loHex, 16);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          const cp = 0x10000 + ((hi - 0xd800) << 10) + (lo - 0xdc00);
          return { ch: String.fromCodePoint(cp), len: 12 };
        }
      }
    }
    return { ch: String.fromCodePoint(hi), len: 6 };
  }
  return null;
}

export function normalizeJsCssQuoteEscapesWithMap(src, options = {}) {
  const s = String(src || "");
  if (!s.includes("\\")) {
    return { text: s, rawStarts: null, rawEnds: null };
  }
  const templateMode = Boolean(options?.templateMode);
  const decodeQuoteEscapes = options?.decodeQuoteEscapes !== undefined ? Boolean(options.decodeQuoteEscapes) : !templateMode;
  const decodeSimpleWsEscapes = options?.decodeSimpleWsEscapes !== undefined ? Boolean(options.decodeSimpleWsEscapes) : !templateMode;
  let out = "";
  const rawStarts = [];
  const rawEnds = [];
  let deferredSp = 0;
  let hasNonTrivialMap = false;
  const emitChar = (ch, r0, r1) => {
    out += ch;
    rawStarts.push(r0);
    rawEnds.push(r1);
  };
  const flushDeferred = (rawPos) => {
    while (deferredSp > 0) {
      emitChar(" ", rawPos, rawPos);
      deferredSp--;
    }
  };
  let i = 0;
  while (i < s.length) {
    if (s[i] === "$" && s[i + 1] === "{") {
      flushDeferred(i);
      emitChar("$", i, i + 1);
      emitChar("{", i + 1, i + 2);
      i += 2;
      continue;
    }
    if (s[i] !== "\\") {
      const ch = s[i];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ";" || ch === "{" || ch === "}") {
        flushDeferred(i);
      }
      emitChar(ch, i, i + 1);
      i++;
      continue;
    }
    const runStart = i;
    while (i < s.length && s[i] === "\\") i++;
    const bs = i - runStart;
    const nextCh = i < s.length ? s[i] : "";
    if (decodeQuoteEscapes && (nextCh === '"' || nextCh === "'") && (bs % 4 === 1 || bs % 4 === 2)) {
      emitChar(" ", runStart, runStart + 1);
      for (let p = runStart + 1; p < i; p++) emitChar("\\", p, p + 1);
      emitChar(nextCh, i, i + 1);
      i++;
      continue;
    }
    if (decodeSimpleWsEscapes && bs % 2 === 1 && (nextCh === "n" || nextCh === "t" || nextCh === "r" || nextCh === "f" || nextCh === "v")) {
      const leadEnd = i - 1;
      for (let p = runStart; p < leadEnd; p++) emitChar("\\", p, p + 1);
      flushDeferred(leadEnd);
      emitChar(" ", leadEnd, i + 1);
      emitChar(" ", leadEnd, i + 1);
      i++;
      continue;
    }
    if (bs % 2 === 1 && i < s.length) {
      const escPos = i - 1;
      const hexEsc = parseJsHexEscapeAt(s, escPos);
      if (hexEsc) {
        hasNonTrivialMap = true;
        for (let p = runStart; p < escPos; p++) emitChar("\\", p, p + 1);
        if (/\s/.test(hexEsc.ch)) {
          flushDeferred(escPos);
          for (let u = 0; u < hexEsc.len; u++) emitChar(" ", escPos, escPos + hexEsc.len);
        } else {
          for (let u = 0; u < hexEsc.ch.length; u++) emitChar(hexEsc.ch[u], escPos, escPos + hexEsc.len);
          deferredSp += hexEsc.len - hexEsc.ch.length;
        }
        i = escPos + hexEsc.len;
        continue;
      }
    }
    for (let p = runStart; p < i; p++) emitChar("\\", p, p + 1);
    if (bs % 2 === 1 && i < s.length) {
      if (s[i] === "\r" && s[i + 1] === "\n") {
        flushDeferred(i);
        emitChar("\r", i, i + 1);
        emitChar("\n", i + 1, i + 2);
        i += 2;
      } else {
        if (s[i] === "\n") flushDeferred(i);
        emitChar(s[i], i, i + 1);
        i++;
      }
    }
  }
  flushDeferred(s.length);
  return {
    text: out,
    rawStarts: hasNonTrivialMap ? rawStarts : null,
    rawEnds: hasNonTrivialMap ? rawEnds : null,
  };
}

export function normalizeJsCssQuoteEscapesPreservingOffsets(src, options = {}) {
  return normalizeJsCssQuoteEscapesWithMap(src, options).text;
}

export function stripRawCssCommentsPreservingLines(cssStr) {
  const s = String(cssStr || "");
  if (!s.includes("/*")) return s;
  const chars = s.split("");
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) {
        i += quotedEscLen(s, i, s.length) - 1;
        continue;
      }
      if (ch === q || ch === "\n") q = null;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      i += quotedEscLen(s, i, s.length) - 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const ce = s.indexOf("*/", i + 2);
      const stop = ce === -1 ? s.length : ce + 2;
      maskRangePreservingLines(chars, i, stop);
      i = stop - 1;
    }
  }
  return chars.join("");
}

function maskCssQuotedStringsWithStatePreservingLines(src, fillChar = " ", initialQuote = null, opts = {}) {
  const s = String(src || "");
  const chars = s.split("");
  const fill = String(fillChar || " ")[0] || " ";
  const stripCssComments = Boolean(opts?.stripCssComments);
  const stripLineComments = Boolean(opts?.stripLineComments);
  let quote = initialQuote;
  let inComment = Boolean(opts?.initialInComment);
  let inLineComment = Boolean(opts?.initialInLineComment);
  let urlParenDepth = stripLineComments ? Math.max(0, Number(opts?.initialUrlParenDepth || 0)) : 0;
  let urlIsData = stripLineComments && urlParenDepth > 0 && Boolean(opts?.initialUrlIsData);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inComment) {
      if (ch === "*" && s[i + 1] === "/") {
        if (chars[i] !== "\n") chars[i] = fill;
        if (chars[i + 1] !== "\n") chars[i + 1] = fill;
        inComment = false;
        i++;
        continue;
      }
      if (chars[i] !== "\n") chars[i] = fill;
      continue;
    }
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
      } else {
        chars[i] = fill;
      }
      continue;
    }
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        const step = quotedEscLen(s, i, s.length);
        for (let m = 0; m < step && i + m < s.length; m++) {
          if (chars[i + m] !== "\n" && chars[i + m] !== "\r") chars[i + m] = fill;
        }
        i += step - 1;
        continue;
      }
      if (ch === quote || ch === "\n") {
        if (chars[i] !== "\n") chars[i] = fill;
        quote = null;
        if (ch === "\n") {
          urlParenDepth = 0;
          urlIsData = false;
        }
        continue;
      }
      if (chars[i] !== "\n") chars[i] = fill;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      i++;
      continue;
    }
    if (urlParenDepth > 0) {
      if (ch === "\n" || ch === "{" || ch === "}" || (ch === ";" && !urlIsData) || (ch === "/" && s[i + 1] === "*")) {
        urlParenDepth = 0;
        urlIsData = false;
      } else {
        if (ch === '"' || ch === "'") {
          quote = ch;
          chars[i] = fill;
        } else if (ch === "(") {
          urlParenDepth++;
        } else if (ch === ")") {
          urlParenDepth--;
          if (urlParenDepth === 0) urlIsData = false;
        }
        continue;
      }
    }
    if (stripLineComments) {
      const uEnd = skipTemplateCssUnquotedUrl(s, i, 0, s.length, false);
      if (uEnd !== -1) {
        i = uEnd - 1;
        continue;
      }
      if (
        (ch === "u" || ch === "U") &&
        (i === 0 || !/[A-Za-z0-9_$-]/.test(s[i - 1])) &&
        /^url\(/i.test(s.slice(i, i + 4))
      ) {
        let uk = i + 4;
        while (uk < s.length && (s[uk] === " " || s[uk] === "\t" || s[uk] === "\r")) uk++;
        if (uk === s.length || (s[uk] !== '"' && s[uk] !== "'" && s[uk] !== "\n" && !(s[uk] === "/" && s[uk + 1] === "*"))) {
          urlParenDepth = 1;
          urlIsData = /^data:/i.test(s.slice(uk, Math.min(s.length, uk + 5)));
          i = uk - 1;
          continue;
        }
      }
    }
    if (stripCssComments && ch === "/" && s[i + 1] === "*") {
      if (chars[i] !== "\n") chars[i] = fill;
      if (chars[i + 1] !== "\n") chars[i + 1] = fill;
      inComment = true;
      i++;
      continue;
    }
    if (stripLineComments && isTemplateCssLineCommentStart(s, i, 0, s.length)) {
      if (chars[i] !== "\n") chars[i] = fill;
      if (chars[i + 1] !== "\n") chars[i + 1] = fill;
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      chars[i] = fill;
    }
  }
  return {
    masked: chars.join(""),
    endQuote: quote,
    endInComment: inComment,
    endInLineComment: inLineComment,
    endUrlParenDepth: urlParenDepth,
    endUrlIsData: urlIsData,
  };
}

export function maskCssQuotedStringsPreservingLines(src, fillChar = " ") {
  return maskCssQuotedStringsWithStatePreservingLines(src, fillChar, null).masked;
}

export function maskCssUrlsPreservingLines(src, options = {}) {
  const s = String(src || "");
  const onlyWithHash = Boolean(options?.onlyWithHash);
  const chars = s.split("");
  let quote = null;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        i += quotedEscLen(s, i, s.length);
        continue;
      }
      if (ch === quote || ch === "\n") quote = null;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const ce = s.indexOf("*/", i + 2);
      i = ce === -1 ? s.length : ce + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if ((ch === "u" || ch === "U") && (i === 0 || !/[A-Za-z0-9_$-]/.test(s[i - 1])) && /^url\s*\(/i.test(s.slice(i, i + 16))) {
      const openP = s.indexOf("(", i + 3);
      let j = openP + 1;
      let depth = 1;
      let uq = null;
      while (j < s.length && depth > 0) {
        const c = s[j];
        if (uq) {
          if (c === "\\" && j + 1 < s.length) {
            j += quotedEscLen(s, j, s.length);
            continue;
          }
          if (c === uq || c === "\n") uq = null;
          j++;
          continue;
        }
        if (c === "\\" && j + 1 < s.length) {
          j += 2;
          continue;
        }
        if (c === '"' || c === "'") {
          uq = c;
          j++;
          continue;
        }
        if (c === "(") depth++;
        else if (c === ")") depth--;
        j++;
      }
      if (depth === 0) {
        if (!onlyWithHash || s.slice(i, j).includes("#")) {
          maskRangePreservingLines(chars, i, j);
        }
        i = j;
        continue;
      }
    }
    i++;
  }
  return chars.join("");
}

/**
 * Extract only CSS/style contexts from non-style UI files (`<style>`, HTML `style="..."`,
 * JSX `style={{ ... }}` / Vue `:style="..."` string literals, and `styled`/`css` template literals
 * excluding `${...}` JS expressions) while preserving exact character offsets and newlines.
 */
function matchInlineRawCloseInLineComment(s, slashIdx, closeRe) {
  const eol = s.indexOf("\n", slashIdx + 2);
  const lineEnd = eol === -1 ? s.length : eol;
  const closeInLine = closeRe.exec(s.slice(slashIdx + 2, lineEnd));
  let immediate = null;
  let fallback = null;
  if (closeInLine) {
    const closeStart = slashIdx + 2 + closeInLine.index;
    const closeEnd = closeStart + closeInLine[0].length;
    const afterClose = s.slice(closeEnd, lineEnd);
    const hit = { closeStart, closeEnd };
    if (/^\s*(?:$|<!--|<[A-Za-z/!])/.test(afterClose)) immediate = hit;
    else fallback = hit;
  }
  return { immediate, fallback, eol };
}

export function findScriptCloseRaw(src, bodyStart, allowJsx = false) {
  const s = String(src || "");
  let i = bodyStart;
  let q = null;
  let lastSig = "";
  let fallbackClose = null;
  const ctxStack = [];
  const parenStack = [];
  const topFrame = () => (ctxStack.length > 0 ? ctxStack[ctxStack.length - 1] : null);
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) {
        i += quotedEscLen(s, i, s.length);
        continue;
      }
      if (q === "`" && ch === "$" && next === "{") {
        ctxStack.push({ kind: "brace", isTpl: true });
        q = null;
        lastSig = "{";
        i += 2;
        continue;
      }
      if (ch === q || (q !== "`" && ch === "\n")) {
        q = null;
        lastSig = ch;
      }
      i++;
      continue;
    }
    const top = topFrame();
    if (allowJsx && top && top.kind === "markup") {
      if (ch === "<" && next === "/") {
        const sm = /^<\/script\s*>/i.exec(s.slice(i, i + 20));
        if (sm) return { closeStart: i, closeEnd: i + sm[0].length };
        const cm = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(i, i + 80));
        if (cm) {
          const ct = (cm[1] || "").toLowerCase();
          if (!ct) {
            ctxStack.pop();
          } else {
            for (let k = ctxStack.length - 1; k >= 0; k--) {
              if (ctxStack[k].kind !== "markup") break;
              if (ctxStack[k].tag === ct) {
                ctxStack.length = k;
                break;
              }
            }
          }
          i += cm[0].length;
          lastSig = ">";
          continue;
        }
      }
      if (ch === "<" && s.startsWith("<!--", i)) {
        const ce = s.indexOf("-->", i + 4);
        if (ce === -1) return fallbackClose;
        i = ce + 3;
        lastSig = ">";
        continue;
      }
      if (ch === "{") {
        ctxStack.push({ kind: "brace", isTpl: false });
        lastSig = "{";
        i++;
        continue;
      }
      if (ch === "<") {
        if (next === ">") {
          ctxStack.push({ kind: "markup", tag: "" });
          i += 2;
          lastSig = ">";
          continue;
        }
        const tagObj = parseMarkupOpenTagCore(s, i, true, false);
        if (tagObj) {
          const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagObj.tag);
          if (!tagObj.selfClosing && !isVoidHtml) {
            ctxStack.push({ kind: "markup", tag: tagObj.tag });
          }
          i = tagObj.end;
          lastSig = ">";
          continue;
        }
      }
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      const ce = s.indexOf("*/", i + 2);
      if (ce === -1) return fallbackClose;
      i = ce + 2;
      continue;
    }
    if (ch === "/" && next === "/") {
      const lcHit = matchInlineRawCloseInLineComment(s, i, /<\/script\s*>/i);
      if (lcHit.immediate) return lcHit.immediate;
      if (lcHit.fallback && !fallbackClose) fallbackClose = lcHit.fallback;
      if (lcHit.eol === -1) return fallbackClose;
      i = lcHit.eol + 1;
      continue;
    }
    if (ch === "/") {
      const reEnd = skipJsRegexInExpr(s, i, lastSig, bodyStart, true, allowJsx);
      if (reEnd !== -1) {
        i = reEnd;
        lastSig = "/";
        continue;
      }
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      q = ch;
      lastSig = ch;
      i++;
      continue;
    }
    if (ch === "(") {
      parenStack.push(isCtrlParenAt(s, i, bodyStart, allowJsx));
      lastSig = "(";
      i++;
      continue;
    }
    if (ch === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      i++;
      continue;
    }
    if (ch === "{") {
      ctxStack.push({ kind: "brace", isTpl: false });
      lastSig = "{";
      i++;
      continue;
    }
    if (ch === "}") {
      if (top && top.kind === "brace") {
        const popped = ctxStack.pop();
        if (popped.isTpl) {
          q = "`";
          i++;
          continue;
        }
      }
      lastSig = "}";
      i++;
      continue;
    }
    if (ch === "<" && next === "/") {
      const cm = /^<\/script\s*>/i.exec(s.slice(i, i + 20));
      if (cm) return { closeStart: i, closeEnd: i + cm[0].length };
    }
    if (allowJsx && ch === "<" && isJsxStartAllowedAt(s, i, lastSig, bodyStart)) {
      if (next === ">") {
        ctxStack.push({ kind: "markup", tag: "" });
        i += 2;
        lastSig = ">";
        continue;
      }
      const tagObj = parseMarkupOpenTagCore(s, i, true, false, {
        fullSrc: s,
        fullOffset: 0,
        minOffset: bodyStart,
        preCtx: s.slice(Math.max(bodyStart, i - 32), i),
      });
      if (tagObj) {
        const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagObj.tag);
        if (!tagObj.selfClosing && !isVoidHtml) {
          ctxStack.push({ kind: "markup", tag: tagObj.tag });
        }
        i = tagObj.end;
        lastSig = ">";
        continue;
      }
    }
    if (!/\s/.test(ch)) {
      lastSig = ch === ">" && i > bodyStart && s[i - 1] === "=" ? "=>" : ch;
    }
    i++;
  }
  return fallbackClose;
}

export function findStyleCloseRaw(src, bodyStart, isScss = false, isJsxStyle = undefined) {
  const s = String(src || "");
  let firstNonWs = bodyStart;
  while (firstNonWs < s.length && /\s/.test(s[firstNonWs])) firstNonWs++;
  const effJsxStyle = (isJsxStyle === undefined || Boolean(isJsxStyle)) && s[firstNonWs] === "{";
  let i = bodyStart;
  let q = null;
  let fallbackClose = null;
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) {
        i += quotedEscLen(s, i, s.length);
        continue;
      }
      if (ch === q || ch === "\n") q = null;
      i++;
      continue;
    }
    if (effJsxStyle && ch === "{") {
      const bEnd = findBalancedDelimEndSimple(s, i, "{", "}", true);
      if (bEnd !== -1) {
        i = bEnd + 1;
        continue;
      }
    }
    if (ch === "/" && next === "*") {
      const ce = s.indexOf("*/", i + 2);
      if (!effJsxStyle) {
        const limit = ce === -1 ? s.length : ce;
        const cm = /<\/style\s*>/i.exec(s.slice(i + 2, limit));
        if (cm) {
          const closeStart = i + 2 + cm.index;
          const hit = { closeStart, closeEnd: closeStart + cm[0].length };
          if (ce === -1 || /<style(?=[\s/>])|\/\*/i.test(s.slice(hit.closeEnd, ce))) return hit;
          if (!fallbackClose) fallbackClose = hit;
        }
      }
      if (ce === -1) return fallbackClose;
      i = ce + 2;
      continue;
    }
    if (isScss && (ch === "u" || ch === "U") && (i === bodyStart || !/[a-zA-Z0-9_-]/.test(s[i - 1]))) {
      const um = /^url\s*\(/i.exec(s.slice(i, i + 16));
      if (um) {
        let uj = i + um[0].length;
        while (uj < s.length && /\s/.test(s[uj])) uj++;
        if (uj < s.length && s[uj] !== '"' && s[uj] !== "'") {
          let validUrl = true;
          while (uj < s.length && s[uj] !== ")") {
            if (s[uj] === "\\" && uj + 1 < s.length) {
              uj += 2;
              continue;
            }
            if (s[uj] === "#" && s[uj + 1] === "{") {
              let ib = 1;
              let iq = null;
              let ip = uj + 2;
              while (ip < s.length && ib > 0) {
                const uc = s[ip];
                if (iq) {
                  if (uc === "\\" && ip + 1 < s.length) ip += quotedEscLen(s, ip, s.length);
                  else {
                    if (uc === iq || uc === "\n") iq = null;
                    ip++;
                  }
                  continue;
                }
                if (uc === '"' || uc === "'") iq = uc;
                else if (uc === "{") ib++;
                else if (uc === "}") ib--;
                ip++;
              }
              if (ib !== 0) {
                validUrl = false;
                break;
              }
              uj = ip;
              continue;
            }
            if (s[uj] === "\n" || s[uj] === "{" || s[uj] === "}" || s.startsWith("/*", uj)) {
              validUrl = false;
              break;
            }
            uj++;
          }
          if (validUrl && uj < s.length && s[uj] === ")") {
            i = uj + 1;
            continue;
          }
        }
      }
    }
    if (isScss && ch === "/" && next === "/") {
      const prev = i === bodyStart ? "\n" : s[i - 1];
      const beforeColon = s.slice(Math.max(bodyStart, i - 32), i);
      const isSchemeUrl =
        prev === ":" &&
        /(?:^|[^a-zA-Z0-9_$-])(?:https?|ftp|sftp|ftps|file|ws|wss|mailto|data|blob|chrome(?:-extension)?|moz-extension|edge|safari|about|app|vscode|capacitor|tauri|ionic|s3|gs|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|ssh|git|npm|yarn|pnpm|docker|oci|ircs?|ldaps?):$/i.test(
          beforeColon
        ) &&
        i + 2 < s.length &&
        /[A-Za-z0-9/[._~-]/.test(s[i + 2]);
      const isProtoUrlAfterEq = prev === "=" && /^\/\/[A-Za-z0-9._-]+\//.test(s.slice(i, i + 64));
      if (isSchemeUrl || isProtoUrlAfterEq) {
        i += 2;
        continue;
      }
      const lcHit = matchInlineRawCloseInLineComment(s, i, /<\/style\s*>/i);
      if (lcHit.immediate) return lcHit.immediate;
      if (lcHit.fallback && !fallbackClose) fallbackClose = lcHit.fallback;
      if (lcHit.eol === -1) return fallbackClose;
      i = lcHit.eol + 1;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      i++;
      continue;
    }
    if (ch === "<" && next === "/") {
      const cm = /^<\/style\s*>/i.exec(s.slice(i, i + 20));
      if (cm) return { closeStart: i, closeEnd: i + cm[0].length };
    }
    i++;
  }
  return fallbackClose;
}

function collectHtmlPropValSpansFromObj(objBody, baseOff) {
  const out = [];
  let oi = 0;
  let oq = null;
  let od = 0;
  let oLastSig = "{";
  const oParenStack = [];
  while (oi < objBody.length) {
    const oc = objBody[oi];
    if (oq) {
      if (oc === "\\" && oi + 1 < objBody.length) {
        oi += quotedEscLen(objBody, oi, objBody.length);
        continue;
      }
      if (oq === "`" && oc === "$" && objBody[oi + 1] === "{") {
        const be = findBalancedDelimEndSimple(objBody, oi + 1, "{", "}");
        if (be !== -1) {
          oi = be + 1;
          continue;
        }
      }
      if (oc === oq || (oq !== "`" && oc === "\n")) {
        oLastSig = oc;
        oq = null;
      }
      oi++;
      continue;
    }
    if (oc === "/" && objBody[oi + 1] === "*") {
      const ce = objBody.indexOf("*/", oi + 2);
      oi = ce === -1 ? objBody.length : ce + 2;
      continue;
    }
    if (oc === "/" && objBody[oi + 1] === "/") {
      const nl = objBody.indexOf("\n", oi + 2);
      oi = nl === -1 ? objBody.length : nl + 1;
      continue;
    }
    const oReEnd = skipJsRegexInExpr(objBody, oi, oLastSig, 0);
    if (oReEnd !== -1) {
      oLastSig = "/";
      oi = oReEnd;
      continue;
    }
    if (od === 0 && (oLastSig === "{" || oLastSig === ",")) {
      const km = /^(?:__html|["']__html["'])\s*:\s*/.exec(objBody.slice(oi, oi + 40));
      if (km && (oi === 0 || !/[A-Za-z0-9_$.]/.test(objBody[oi - 1]))) {
        const vStart = oi + km[0].length;
        let vk = vStart;
        let vq = null;
        let vd = 0;
        let vLastSig = ":";
        const vParenStack = [];
        while (vk < objBody.length) {
          const vc = objBody[vk];
          if (vq) {
            if (vc === "\\" && vk + 1 < objBody.length) {
              vk += quotedEscLen(objBody, vk, objBody.length);
              continue;
            }
            if (vq === "`" && vc === "$" && objBody[vk + 1] === "{") {
              const be = findBalancedDelimEndSimple(objBody, vk + 1, "{", "}");
              if (be !== -1) {
                vk = be + 1;
                continue;
              }
            }
            if (vc === vq || (vq !== "`" && vc === "\n")) {
              vLastSig = vc;
              vq = null;
            }
            vk++;
            continue;
          }
          if (vc === "/" && objBody[vk + 1] === "*") {
            const ce = objBody.indexOf("*/", vk + 2);
            vk = ce === -1 ? objBody.length : ce + 2;
            continue;
          }
          if (vc === "/" && objBody[vk + 1] === "/") {
            const nl = objBody.indexOf("\n", vk + 2);
            vk = nl === -1 ? objBody.length : nl + 1;
            continue;
          }
          const vReEnd = skipJsRegexInExpr(objBody, vk, vLastSig, vStart);
          if (vReEnd !== -1) {
            vLastSig = "/";
            vk = vReEnd;
            continue;
          }
          if (vc === '"' || vc === "'" || vc === "`") {
            vq = vc;
            vLastSig = vc;
            vk++;
            continue;
          }
          if (vc === "(") {
            vParenStack.push(isCtrlParenAt(objBody, vk, vStart, true));
            vLastSig = "(";
            vd++;
            vk++;
            continue;
          }
          if (vc === "{" || vc === "[") {
            vLastSig = vc;
            vd++;
            vk++;
            continue;
          }
          if (vc === ")") {
            if (vd === 0) break;
            vLastSig = vParenStack.length > 0 && vParenStack.pop() ? "control)" : ")";
            vd--;
            vk++;
            continue;
          }
          if (vc === "}" || vc === "]") {
            if (vd === 0) break;
            vLastSig = vc;
            vd--;
            vk++;
            continue;
          }
          if (vc === "," && vd === 0) break;
          if (!/\s/.test(vc)) vLastSig = vc === ">" && vk > vStart && objBody[vk - 1] === "=" ? "=>" : vc;
          vk++;
        }
        const rawValSlice = objBody.slice(vStart, vk);
        const leadWs = rawValSlice.length - rawValSlice.trimStart().length;
        const trailWs = rawValSlice.length - rawValSlice.trimEnd().length;
        const absStart = baseOff + vStart + leadWs;
        const absEnd = baseOff + vk - trailWs;
        if (absEnd > absStart) out.push([absStart, absEnd]);
        oLastSig = ",";
        oi = vk + (vk < objBody.length && objBody[vk] === "," ? 1 : 0);
        continue;
      }
    }
    if (oc === '"' || oc === "'" || oc === "`") {
      oq = oc;
      oLastSig = oc;
      oi++;
      continue;
    }
    if (oc === "(") {
      oParenStack.push(isCtrlParenAt(objBody, oi, 0, true));
      oLastSig = "(";
      od++;
    } else if (oc === "{" || oc === "[") {
      oLastSig = oc;
      od++;
    } else if (oc === ")") {
      oLastSig = oParenStack.length > 0 && oParenStack.pop() ? "control)" : ")";
      od = Math.max(0, od - 1);
    } else if (oc === "}" || oc === "]") {
      oLastSig = oc;
      od = Math.max(0, od - 1);
    } else if (!/\s/.test(oc)) {
      oLastSig = oc === ">" && oi > 0 && objBody[oi - 1] === "=" ? "=>" : oc;
    }
    oi++;
  }
  return out;
}

function extractDangerouslySetInnerHtmlExprSpans(openTagStr) {
  const srcTag = String(openTagStr || "");
  const outSpans = [];
  let idx = 0;
  let q = null;
  while (idx < srcTag.length) {
    const ch = srcTag[idx];
    if (q) {
      if (ch === q) q = null;
      idx++;
      continue;
    }
    const dm = /^dangerouslySetInnerHTML\s*=\s*\{/.exec(srcTag.slice(idx));
    if (dm && (idx === 0 || !/[A-Za-z0-9_$-]/.test(srcTag[idx - 1]))) {
      const outerStart = idx + dm[0].length - 1;
      const outerEnd = findBalancedDelimEndSimple(srcTag, outerStart, "{", "}", true);
      if (outerEnd === -1) break;
      let ei = outerStart + 1;
      let eq = null;
      let eLastSig = "";
      const eParenStack = [];
      while (ei < outerEnd) {
        const ec = srcTag[ei];
        if (eq) {
          if (ec === "\\" && ei + 1 < outerEnd) {
            ei += quotedEscLen(srcTag, ei, outerEnd);
            continue;
          }
          if (eq === "`" && ec === "$" && srcTag[ei + 1] === "{") {
            const be = findBalancedDelimEndSimple(srcTag, ei + 1, "{", "}");
            if (be !== -1 && be < outerEnd) {
              ei = be + 1;
              continue;
            }
          }
          if (ec === eq || (eq !== "`" && ec === "\n")) {
            eLastSig = ec;
            eq = null;
          }
          ei++;
          continue;
        }
        if (ec === "/" && srcTag[ei + 1] === "*") {
          const ce = srcTag.indexOf("*/", ei + 2);
          ei = ce === -1 || ce + 2 > outerEnd ? outerEnd : ce + 2;
          continue;
        }
        if (ec === "/" && srcTag[ei + 1] === "/") {
          const nl = srcTag.indexOf("\n", ei + 2);
          ei = nl === -1 || nl >= outerEnd ? outerEnd : nl + 1;
          continue;
        }
        const eReEnd = skipJsRegexInExpr(srcTag, ei, eLastSig, outerStart + 1);
        if (eReEnd !== -1 && eReEnd <= outerEnd) {
          eLastSig = "/";
          ei = eReEnd;
          continue;
        }
        if (ec === "{") {
          const be = findBalancedDelimEndSimple(srcTag, ei, "{", "}", true);
          if (be === -1 || be >= outerEnd) break;
          outSpans.push(...collectHtmlPropValSpansFromObj(srcTag.slice(ei + 1, be), ei + 1));
          eLastSig = "}";
          ei = be + 1;
          continue;
        }
        if (ec === '"' || ec === "'" || ec === "`") {
          eq = ec;
          eLastSig = ec;
        } else if (ec === "(") {
          eParenStack.push(isCtrlParenAt(srcTag, ei, outerStart + 1, true));
          eLastSig = "(";
        } else if (ec === ")") {
          eLastSig = eParenStack.length > 0 && eParenStack.pop() ? "control)" : ")";
        } else if (!/\s/.test(ec)) {
          eLastSig = ec === ">" && ei > outerStart + 1 && srcTag[ei - 1] === "=" ? "=>" : ec;
        }
        ei++;
      }
      idx = outerEnd + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      idx++;
      continue;
    }
    if (ch === "{") {
      const be = findBalancedDelimEndSimple(srcTag, idx, "{", "}", true);
      if (be !== -1) {
        idx = be + 1;
        continue;
      }
    }
    idx++;
  }
  return outSpans;
}

export function extractRealStyleBlocks(src, markupCtx = null, scanOptions = {}) {
  const s = String(src || "");
  const ctx = markupCtx || scanMarkupContexts(s, scanOptions);
  const blocks = [];
  const sfcFlags = resolveMarkupSfcFlags(scanOptions);
  const allowJsx = sfcFlags.allowJsx;
  const styleCaseSens = allowJsx || sfcFlags.braceExprs || sfcFlags.mustacheExprs;
  for (const tag of ctx.openTags) {
    if (!isRawHtmlTag(tag, "style", styleCaseSens)) continue;
    const openTagRaw = s.slice(tag.start, tag.end);
    const isScss = /\blang\s*=\s*["']s[ca]ss["']/i.test(openTagRaw);
    const isScoped = /\bscoped\b/i.test(openTagRaw);
    const isJsxTagAttr = /(?<![a-zA-Z0-9_-])jsx(?![a-zA-Z0-9_-])(?:\s*=\s*(?:\{\s*true\s*\}|["']true["']))?(?!\s*=\s*(?:\{\s*false\s*\}|["']false["']))/i.test(openTagRaw);
    const isGlobalAttr = /(?<![a-zA-Z0-9_-])global(?![a-zA-Z0-9_-])(?:\s*=\s*(?:\{\s*true\s*\}|["']true["']))?(?!\s*=\s*(?:\{\s*false\s*\}|["']false["']))/i.test(openTagRaw);
    const closeInfo = tag.selfClosing ? null : findStyleCloseRaw(s, tag.end, isScss, !sfcFlags.isMarkupSfc);
    const dSpans = !sfcFlags.isMarkupSfc ? extractDangerouslySetInnerHtmlExprSpans(openTagRaw) : [];
    for (const [es, ee] of dSpans) {
      const bodyStart = tag.start + es;
      const bodyEnd = tag.start + ee;
      blocks.push({
        openStart: tag.start,
        openEnd: tag.end,
        bodyStart,
        bodyEnd,
        closeEnd: closeInfo ? closeInfo.closeEnd : tag.end,
        text: s.slice(bodyStart, bodyEnd),
        isScss,
        isScoped,
        isBlockIsolatedScope: false,
        isJsxStyle: true,
        isDangerousHtml: true,
      });
    }
    if (tag.selfClosing || !closeInfo) continue;
    const text = s.slice(tag.end, closeInfo.closeStart);
    if (dSpans.length > 0 && text.trim().length === 0) continue;
    const isJsxStyle = !sfcFlags.isMarkupSfc && /^\s*\{/.test(text);
    blocks.push({
      openStart: tag.start,
      openEnd: tag.end,
      bodyStart: tag.end,
      bodyEnd: closeInfo.closeStart,
      closeEnd: closeInfo.closeEnd,
      text,
      isScss,
      isScoped,
      isBlockIsolatedScope: Boolean(isJsxStyle && isJsxTagAttr && !isGlobalAttr),
      isJsxStyle,
      isDangerousHtml: false,
    });
  }
  return blocks;
}

function walkStyleJsxJsRange(str, rangeStart, rangeEnd, onTemplate, onString, inCssQuote = false, allowJsx = true) {
  let i = rangeStart;
  let lastSig = "{";
  const parenStack = [];
  while (i < rangeEnd) {
    const ch = str[i];
    if (ch === "/" && str[i + 1] === "/") {
      const nl = str.indexOf("\n", i + 2);
      i = nl === -1 || nl >= rangeEnd ? rangeEnd : nl + 1;
      continue;
    }
    if (ch === "/" && str[i + 1] === "*") {
      const ce = str.indexOf("*/", i + 2);
      i = ce === -1 || ce + 2 > rangeEnd ? rangeEnd : ce + 2;
      continue;
    }
    const reEnd = skipJsRegexInExpr(str, i, lastSig, rangeStart, false, allowJsx);
    if (reEnd !== -1 && reEnd <= rangeEnd) {
      lastSig = "/";
      i = reEnd;
      continue;
    }
    if (allowJsx) {
      const jsxEnd = skipJsxElementIfAllowed(str, i, rangeEnd, lastSig, rangeStart);
      if (jsxEnd !== -1) {
        lastSig = ">";
        i = jsxEnd;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      const innerStart = i + 1;
      let k = innerStart;
      while (k < rangeEnd) {
        if (str[k] === "\\" && k + 1 < rangeEnd) { k += quotedEscLen(str, k, rangeEnd); continue; }
        if (str[k] === ch || str[k] === "\n") break;
        k++;
      }
      const closeIdx = k < rangeEnd && str[k] === ch ? k + 1 : k;
      const beforeComp = /(?:===?|!==?)\s*$/.test(str.slice(Math.max(rangeStart, i - 8), i));
      const afterComp = /^\s*(?:===?|!==?)/.test(str.slice(closeIdx, Math.min(rangeEnd, closeIdx + 8)));
      if (!beforeComp && !afterComp && k > innerStart) {
        onString(innerStart, k, inCssQuote);
      }
      lastSig = ch;
      i = closeIdx;
      continue;
    }
    if (ch === "`") {
      const btStart = i;
      const chunks = [];
      const urlSpans = [];
      let segStart = btStart + 1;
      let k = segStart;
      let cssQ = null;
      let urlEnd = -1;
      while (k < rangeEnd) {
        const tc = str[k];
        if (cssQ) {
          if (tc === "\\") {
            const esc = advanceTemplateEscapeInsideQuote(str, k, rangeEnd, cssQ);
            k = esc.nextIdx;
            continue;
          }
          if (tc === "$" && str[k + 1] === "{") {
            const endE = findBalancedDelimEndSimple(str, k + 1, "{", "}", allowJsx);
            if (endE !== -1 && endE < rangeEnd) {
              if (k > segStart) chunks.push([segStart, k]);
              walkStyleJsxJsRange(str, k + 2, endE, onTemplate, onString, true, allowJsx);
              k = endE + 1;
              segStart = k;
              continue;
            }
          }
          if (tc === cssQ || tc === "\n") cssQ = null;
          k++;
          continue;
        }
        if (tc === "\\") {
          k = advanceTemplateEscapeOutsideQuote(str, k, rangeEnd);
          continue;
        }
        if (tc === "$" && str[k + 1] === "{") {
          const endE = findBalancedDelimEndSimple(str, k + 1, "{", "}", allowJsx);
          if (endE !== -1 && endE < rangeEnd) {
            if (k > segStart) chunks.push([segStart, k]);
            walkStyleJsxJsRange(str, k + 2, endE, onTemplate, onString, inCssQuote, allowJsx);
            k = endE + 1;
            segStart = k;
            continue;
          }
        }
        if (tc === "`") {
          if (k > segStart) chunks.push([segStart, k]);
          onTemplate(btStart, k + 1, chunks, urlSpans);
          k++;
          break;
        }
        if (tc === "/" && str[k + 1] === "*") {
          const endC = findTemplateBlockCommentEnd(str, k, rangeEnd, true, allowJsx);
          k = endC === -1 ? rangeEnd : endC;
          continue;
        }
        if (k >= urlEnd) {
          const uEnd = skipTemplateCssUnquotedUrl(str, k, btStart + 1, rangeEnd, allowJsx);
          if (uEnd !== -1) {
            if (!str.slice(k, uEnd).includes("${")) {
              k = uEnd;
              continue;
            }
            urlEnd = uEnd;
            urlSpans.push([k, uEnd]);
          }
        }
        if (k >= urlEnd && isTemplateCssLineCommentStart(str, k, btStart + 1, rangeEnd)) {
          k = findTemplateLineCommentEnd(str, k, rangeEnd, true, allowJsx);
          continue;
        }
        if (tc === '"' || tc === "'") cssQ = tc;
        k++;
      }
      lastSig = "`";
      i = k;
      continue;
    }
    if (ch === "(") {
      parenStack.push(isCtrlParenAt(str, i, rangeStart, allowJsx));
      lastSig = "(";
    } else if (ch === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
    } else if (!/\s/.test(ch)) {
      lastSig = ch === ">" && i > rangeStart && str[i - 1] === "=" ? "=>" : ch;
    }
    i++;
  }
}

export function findStyleJsxTemplateRanges(src, markupCtx = null, scanOptions = {}) {
  const s = String(src || "");
  const out = [];
  const allowJsx = resolveMarkupSfcFlags(scanOptions).allowJsx;
  for (const blk of extractRealStyleBlocks(s, markupCtx, scanOptions)) {
    if (!blk.isJsxStyle) continue;
    walkStyleJsxJsRange(
      s,
      blk.bodyStart,
      blk.bodyEnd,
      (btStart, btEnd) => {
        out.push({ start: btStart, end: btEnd, contentStart: btStart + 1, contentEnd: btEnd - 1 });
      },
      () => {},
      false,
      allowJsx
    );
  }
  return out;
}

export function findStyleJsxCssStringSpans(src, markupCtx = null, scanOptions = {}) {
  const s = String(src || "");
  const out = [];
  const allowJsx = resolveMarkupSfcFlags(scanOptions).allowJsx;
  for (const blk of extractRealStyleBlocks(s, markupCtx, scanOptions)) {
    if (!blk.isJsxStyle) continue;
    walkStyleJsxJsRange(
      s,
      blk.bodyStart,
      blk.bodyEnd,
      () => {},
      (innerStart, innerEnd, inCssQuote) => {
        if (!inCssQuote) out.push({ start: innerStart, end: innerEnd });
      },
      false,
      allowJsx
    );
  }
  return out;
}

export function findStyleJsxSingleLineStringSpans(blkText) {
  const s = String(blkText || "");
  const spans = [];
  walkStyleJsxJsRange(
    s,
    0,
    s.length,
    () => {},
    (innerStart, innerEnd, inCssQuote) => {
      if (!inCssQuote) spans.push([innerStart, innerEnd]);
    }
  );
  return spans;
}

export function cleanStyleBlockTextWithMapPreservingLines(blkText, isJsxStyle = false, maskCssStrings = false) {
  const s = String(blkText || "");
  if (!isJsxStyle) return { text: s, rawStarts: null, rawEnds: null };
  const out = s.split("").map((c) => (c === "\n" ? "\n" : " "));
  const rawStarts = new Array(s.length).fill(null);
  const rawEnds = new Array(s.length).fill(null);
  let hasMap = false;
  const mergeChunkMap = (baseOff, cs, ce, resMap, preFilterStr = null) => {
    for (let k = cs; k < ce; k++) {
      const ch = resMap.text[k - baseOff];
      if (ch !== undefined && out[k] !== "\n") out[k] = ch;
      if (resMap.rawStarts && resMap.rawEnds && resMap.rawStarts[k - baseOff] != null) {
        if (!preFilterStr || out[k] !== "\n") {
          rawStarts[k] = baseOff + resMap.rawStarts[k - baseOff];
          rawEnds[k] = baseOff + resMap.rawEnds[k - baseOff];
          hasMap = true;
        }
      }
    }
  };
  walkStyleJsxJsRange(
    s,
    0,
    s.length,
    (btStart, btEnd, chunks, urlSpans = []) => {
      const baseOff = btStart + 1;
      const tplChars = s.slice(baseOff, btEnd - 1).split("");
      const maskInterpGap = (gsAbs, geAbs) => {
        if (geAbs <= gsAbs) return;
        const gs = Math.max(0, gsAbs - baseOff);
        const ge = Math.min(tplChars.length, geAbs - baseOff);
        const hasBraceWrap = ge - gs >= 3 && tplChars[gs] === "$" && tplChars[gs + 1] === "{" && tplChars[ge - 1] === "}";
        const innerS = hasBraceWrap ? gs + 2 : gs;
        const innerE = hasBraceWrap ? ge - 1 : ge;
        for (let k = innerS; k < innerE; k++) {
          if (tplChars[k] === "\n") continue;
          const absK = baseOff + k;
          const inUrl = urlSpans.some(([us, ue]) => absK >= us && absK < ue);
          tplChars[k] = inUrl ? "_" : " ";
        }
      };
      let pos = baseOff;
      for (const [cs, ce] of chunks) {
        if (cs > pos) maskInterpGap(pos, cs);
        pos = Math.max(pos, ce);
      }
      if (btEnd - 1 > pos) maskInterpGap(pos, btEnd - 1);
      const noCmt = stripCssCommentsInTemplatePreservingLines(tplChars.join(""));
      const normRes = normalizeJsCssQuoteEscapesWithMap(noCmt, { templateMode: maskCssStrings });
      const maskedText = maskCssStrings ? maskCssQuotedStringsInTemplatePreservingLines(normRes.text) : normRes.text;
      for (const [cs, ce] of chunks) {
        mergeChunkMap(baseOff, cs, ce, { text: maskedText, rawStarts: normRes.rawStarts, rawEnds: normRes.rawEnds });
      }
    },
    (strStart, strEnd, inCssQuote) => {
      if (inCssQuote) return;
      const normRes = normalizeJsCssQuoteEscapesWithMap(s.slice(strStart, strEnd));
      let innerStripped = stripRawCssCommentsPreservingLines(normRes.text);
      if (maskCssStrings) innerStripped = maskCssQuotedStringsPreservingLines(innerStripped);
      mergeChunkMap(strStart, strStart, strEnd, { text: innerStripped, rawStarts: normRes.rawStarts, rawEnds: normRes.rawEnds });
    }
  );
  return {
    text: out.join(""),
    rawStarts: hasMap ? rawStarts : null,
    rawEnds: hasMap ? rawEnds : null,
  };
}

export function cleanStyleBlockTextPreservingLines(blkText, isJsxStyle = false, maskCssStrings = false) {
  return cleanStyleBlockTextWithMapPreservingLines(blkText, isJsxStyle, maskCssStrings).text;
}

export function transformStyleJsxCssSpansPreservingJs(blkText, transformCssFn) {
  const s = String(blkText || "");
  const cleanedRes = cleanStyleBlockTextWithMapPreservingLines(s, true, false);
  const cleaned = cleanedRes.text;
  const tplEntries = [];
  const strEntries = [];
  walkStyleJsxJsRange(
    s,
    0,
    s.length,
    (btStart, btEnd, chunks, urlSpans) => {
      tplEntries.push({ btStart, btEnd, chunks, urlSpans: urlSpans || [] });
    },
    (strStart, strEnd, inCssQuote) => {
      if (!inCssQuote) strEntries.push({ strStart, strEnd });
    }
  );
  let workCss = cleaned;
  if (tplEntries.some((entry) => entry.urlSpans.length > 0)) {
    const workChars = cleaned.split("");
    const fillUrlGap = (gs, ge, urlSpans) => {
      if (ge <= gs) return;
      for (const [us, ue] of urlSpans) {
        const fs = Math.max(gs, us);
        const fe = Math.min(ge, ue);
        for (let k = fs; k < fe; k++) {
          if (workChars[k] !== "\n") workChars[k] = "_";
        }
      }
    };
    for (const { btStart, btEnd, chunks, urlSpans } of tplEntries) {
      if (urlSpans.length === 0) continue;
      let pos = btStart + 1;
      for (const [cs, ce] of chunks) {
        fillUrlGap(pos, cs, urlSpans);
        pos = ce;
      }
      fillUrlGap(pos, btEnd - 1, urlSpans);
    }
    workCss = workChars.join("");
  }
  const transformed = String((typeof transformCssFn === "function" ? transformCssFn(workCss) : workCss) ?? workCss);
  const out = s.split("");
  const applyTransformedSpan = (rangeStart, rangeEnd, outerQ = null) => {
    const isEscRunAt = (idx) => {
      if (!cleanedRes.rawStarts || !cleanedRes.rawEnds) return false;
      const rs = cleanedRes.rawStarts[idx];
      const re = cleanedRes.rawEnds[idx];
      return rs != null && re != null && (rs !== idx || re !== idx + 1);
    };
    const clearOddQuoteBackslash = (idx) => {
      if (!outerQ || idx <= rangeStart || s[idx - 1] !== "\\" || (s[idx] !== outerQ && s[idx] !== "\\")) return;
      let bs = 0;
      for (let b = idx - 1; b >= rangeStart && s[b] === "\\"; b--) bs++;
      if (bs % 2 === 1 && out[idx - 1] === "\\") out[idx - 1] = " ";
    };
    let k = rangeStart;
    while (k < rangeEnd) {
      if (isEscRunAt(k)) {
        const runS = k;
        while (k < rangeEnd && isEscRunAt(k)) k++;
        let anyDiff = false;
        for (let j = runS; j < k; j++) {
          if (out[j] !== "\n" && transformed[j] !== undefined && transformed[j] !== workCss[j]) {
            anyDiff = true;
            break;
          }
        }
        if (anyDiff) {
          for (let j = runS; j < k; j++) {
            if (out[j] === "\n" || transformed[j] === undefined) continue;
            out[j] = transformed[j];
            clearOddQuoteBackslash(j);
          }
        }
        continue;
      }
      if (out[k] !== "\n" && transformed[k] !== undefined && transformed[k] !== workCss[k]) {
        clearOddQuoteBackslash(k);
        out[k] = transformed[k];
      }
      k++;
    }
  };
  for (const { btStart, btEnd, chunks } of tplEntries) {
    for (let ci = 0; ci < chunks.length; ci++) {
      const [cs, ce] = chunks[ci];
      applyTransformedSpan(cs, ce, null);
      const nextCs = ci + 1 < chunks.length ? chunks[ci + 1][0] : btEnd - 1;
      if (ce < nextCs) {
        let pk = ce - 1;
        while (pk >= btStart + 1 && /\s/.test(cleaned[pk])) pk--;
        let nk = nextCs;
        while (nk < btEnd - 1 && /\s/.test(cleaned[nk])) nk++;
        const prevBlanked = pk >= btStart + 1 && workCss[pk] !== transformed[pk];
        const nextBlanked = nk < btEnd - 1 && workCss[nk] !== transformed[nk];
        const isBlankedDeclTail = (() => {
          if (!prevBlanked) return false;
          if (cleaned[pk] === ";" || cleaned[pk] === "{" || cleaned[pk] === "}") return false;
          if (!(nk >= btEnd - 1 || cleaned[nk] === "}")) return false;
          for (let sk = pk; sk >= btStart + 1; sk--) {
            const ch = cleaned[sk];
            if (/\s/.test(ch)) continue;
            if ((ch === ";" || ch === "{" || ch === "}") && workCss[sk] === transformed[sk]) break;
            if (workCss[sk] === transformed[sk]) return false;
          }
          return true;
        })();
        if ((prevBlanked && nextBlanked) || isBlankedDeclTail) {
          maskRangePreservingLines(out, ce, nextCs);
        }
      }
    }
  }
  for (const { strStart, strEnd } of strEntries) {
    const outerQ = strStart > 0 ? s[strStart - 1] : "";
    applyTransformedSpan(strStart, strEnd, outerQ);
  }
  return out.join("");
}

export function isNonCallHelperDecl(src, matchIndex, openParen, closeParen, findBalFn = null) {
  const s = String(src || "");
  const pre = s.slice(Math.max(0, matchIndex - 48), matchIndex);
  if (/\bfunction\s*\*?\s*$/.test(pre)) return true;
  if (/(?:^|[{;,\n])[ \t]*\*\s*$/.test(pre)) return true;
  if (/(?:^|[^\w$.])(?:async|static|public|private|protected|readonly|abstract|override|get|set)\s*\*?\s*$/.test(pre)) return true;
  let pos = closeParen + 1;
  while (pos < s.length && /\s/.test(s[pos])) pos++;
  if (pos >= s.length) return false;
  if (s[pos] === "{") return true;
  if (s[pos] !== ":") return false;
  const prevNonWsIdx = skipWsAndJsCommentsBack(s, matchIndex - 1, 0);
  const prevCh = prevNonWsIdx >= 0 ? s[prevNonWsIdx] : "";
  const hasNewlineBefore = prevNonWsIdx >= 0 && s.slice(prevNonWsIdx + 1, matchIndex).includes("\n");
  const prevIsExprOp =
    prevNonWsIdx >= 0 &&
    (/[?:=([+&|!~^*/%-]/.test(prevCh) || (prevCh === ">" && prevNonWsIdx > 0 && s[prevNonWsIdx - 1] === "="));
  let prevIsPrefixKw = false;
  if (prevNonWsIdx >= 0 && /[A-Za-z0-9_$]/.test(prevCh)) {
    let ks = prevNonWsIdx;
    while (ks > 0 && /[A-Za-z0-9_$]/.test(s[ks - 1])) ks--;
    const w = s.slice(ks, prevNonWsIdx + 1);
    const bKs = skipWsAndJsCommentsBack(s, ks - 1, 0);
    const isMem = bKs >= 0 && (s[bKs] === "." || s[bKs] === "#");
    prevIsPrefixKw =
      !isMem && /^(?:return|throw|yield|await|void|typeof|delete|new|in|of|instanceof|case|else|do)$/.test(w);
  }
  const isDeclStartBoundary =
    prevNonWsIdx < 0 ||
    prevCh === "{" ||
    prevCh === ";" ||
    prevCh === "," ||
    prevCh === "}" ||
    (hasNewlineBefore && !prevIsExprOp && !prevIsPrefixKw && prevCh !== "." && prevCh !== "#");
  if (!isDeclStartBoundary) return false;
  const bal = findBalFn || ((str, oi, oc, cc) => findBalancedDelimEndSimple(str, oi, oc, cc, false));
  let p = pos + 1;
  const limit = Math.min(s.length, pos + 1024);
  while (p < limit) {
    while (p < limit && (s[p] === " " || s[p] === "\t" || s[p] === "\r")) p++;
    if (p >= limit) break;
    const c = s[p];
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      p++;
      while (p < limit) {
        if (s[p] === "\\" && p + 1 < limit) { p += quotedEscLen(s, p, limit); continue; }
        if (s[p] === q || (q !== "`" && s[p] === "\n")) { p++; break; }
        p++;
      }
      continue;
    }
    if (c === "(" || c === "[" || c === "<") {
      const cc = c === "(" ? ")" : c === "[" ? "]" : ">";
      const endD = c === "<"
        ? (() => {
            let d = 1;
            let k = p + 1;
            let gq = null;
            while (k < limit && d > 0) {
              const gc = s[k];
              if (gq) { if (gc === "\\" && k + 1 < limit) { k += quotedEscLen(s, k, limit); continue; } if (gc === gq) gq = null; k++; continue; }
              if (gc === '"' || gc === "'" || gc === "`") gq = gc;
              else if (gc === "<") d++;
              else if (gc === ">" && s[k - 1] !== "=") d--;
              k++;
            }
            return d === 0 ? k - 1 : -1;
          })()
        : bal(s, p, c, cc);
      if (endD === -1 || endD >= limit) return false;
      p = endD + 1;
      continue;
    }
    if (c === "{") {
      const beforeBrace = s.slice(pos + 1, p).trim();
      if (
        beforeBrace.length > 0 &&
        !/[|&(?=,]$/.test(beforeBrace) &&
        !/=>$/.test(beforeBrace) &&
        !/\b(?:as|satisfies)$/.test(beforeBrace) &&
        !/^<(?:[A-Za-z][^>]*)?>$/.test(beforeBrace)
      ) {
        return true;
      }
      const endB = bal(s, p, "{", "}");
      if (endB === -1 || endB >= limit) return false;
      let afterB = endB + 1;
      while (afterB < limit && /\s/.test(s[afterB])) afterB++;
      if (afterB < limit && s[afterB] === "{") return true;
      p = endB + 1;
      continue;
    }
    if (c === ";" || c === "," || c === "}" || c === "\n") {
      const argInner = s.slice(openParen + 1, closeParen).trim();
      const looksLikeParamList = argInner === "" || /^(?:\.\.\.|[A-Za-z_$][\w$]*\s*[?:,=)]|this\s*:)/.test(argInner);
      return isDeclStartBoundary && looksLikeParamList;
    }
    p++;
  }
  return false;
}

export function extractStyledAttrsStyleValueSpans(src, argsStart, argsEnd, allowJsx = true) {
  const s = String(src || "");
  const spans = [];
  const trimSpan = (s0, e0) => {
    let l = s0;
    let r = e0;
    while (true) {
      while (l < r && /\s/.test(s[l])) l++;
      while (r > l && /\s/.test(s[r - 1])) r--;
      const nextR = typeof stripTrailingTsCastEnd === "function" ? stripTrailingTsCastEnd(s, l, r) : r;
      if (nextR !== r) {
        r = nextR;
        continue;
      }
      if (l < r && s[l] === "(" && findBalancedDelimEndSimple(s, l, "(", ")", allowJsx) === r - 1) {
        l++;
        r--;
        continue;
      }
      break;
    }
    return [l, r];
  };
  const splitTop = (s0, e0, sepChar) => {
    const parts = [];
    let curS = s0;
    let p = 0;
    let b = 0;
    let br = 0;
    let q = null;
    let ls = "";
    const pStack = [];
    for (let k = s0; k < e0; k++) {
      const kc = s[k];
      if (q) {
        if (kc === "\\" && k + 1 < e0) { k += quotedEscLen(s, k, e0) - 1; continue; }
        if (q === "`" && kc === "$" && k + 1 < e0 && s[k + 1] === "{") {
          const se = findBalancedDelimEndSimple(s, k + 1, "{", "}", allowJsx);
          if (se !== -1 && se < e0) { ls = "}"; k = se; continue; }
        }
        if (kc === q || (q !== "`" && kc === "\n")) { q = null; ls = kc; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(s, k, ls, s0, false, allowJsx);
      if (reEnd !== -1 && reEnd <= e0) { ls = "/"; k = reEnd - 1; continue; }
      if (allowJsx) {
        const je = skipJsxElementIfAllowed(s, k, e0, ls, s0);
        if (je !== -1) { ls = ">"; k = je - 1; continue; }
      }
      if (kc === '"' || kc === "'" || kc === "`") q = kc;
      else if (kc === "(") {
        pStack.push(isCtrlParenAt(s, k, s0, allowJsx));
        p++;
        ls = "(";
      } else if (kc === ")") {
        p = Math.max(0, p - 1);
        ls = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      } else if (kc === "[") { b++; ls = "["; }
      else if (kc === "]") { b = Math.max(0, b - 1); ls = "]"; }
      else if (kc === "{") { br++; ls = "{"; }
      else if (kc === "}") { br = Math.max(0, br - 1); ls = "}"; }
      else if (kc === sepChar && p === 0 && b === 0 && br === 0) {
        parts.push([curS, k]);
        curS = k + 1;
        ls = kc;
      } else if (!/\s/.test(kc)) {
        ls = kc;
      }
    }
    parts.push([curS, e0]);
    return parts;
  };
  const findArrow = (s0, e0) => {
    let p = 0;
    let b = 0;
    let br = 0;
    let q = null;
    let ls = "";
    for (let k = s0; k < e0 - 1; k++) {
      const kc = s[k];
      if (q) {
        if (kc === "\\" && k + 1 < e0) { k += quotedEscLen(s, k, e0) - 1; continue; }
        if (q === "`" && kc === "$" && k + 1 < e0 && s[k + 1] === "{") {
          const se = findBalancedDelimEndSimple(s, k + 1, "{", "}", allowJsx);
          if (se !== -1 && se < e0) { ls = "}"; k = se; continue; }
        }
        if (kc === q || (q !== "`" && kc === "\n")) { q = null; ls = kc; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(s, k, ls, s0, false, allowJsx);
      if (reEnd !== -1 && reEnd <= e0) { ls = "/"; k = reEnd - 1; continue; }
      if (allowJsx) {
        const je = skipJsxElementIfAllowed(s, k, e0, ls, s0);
        if (je !== -1) { ls = ">"; k = je - 1; continue; }
      }
      if (kc === '"' || kc === "'" || kc === "`") q = kc;
      else if (kc === "(") { p++; ls = "("; }
      else if (kc === ")") { p = Math.max(0, p - 1); ls = ")"; }
      else if (kc === "[") { b++; ls = "["; }
      else if (kc === "]") { b = Math.max(0, b - 1); ls = "]"; }
      else if (kc === "{") { br++; ls = "{"; }
      else if (kc === "}") { br = Math.max(0, br - 1); ls = "}"; }
      else if (kc === "=" && s[k + 1] === ">" && p === 0 && b === 0 && br === 0) return k;
      else if (!/\s/.test(kc)) ls = kc;
    }
    return -1;
  };
  const collectBlockReturns = (bs0, be0) => {
    const ret = [];
    let p = 0;
    let b = 0;
    let br = 0;
    let q = null;
    let ls = "";
    for (let k = bs0; k < be0; k++) {
      const kc = s[k];
      if (q) {
        if (kc === "\\" && k + 1 < be0) { k += quotedEscLen(s, k, be0) - 1; continue; }
        if (q === "`" && kc === "$" && k + 1 < be0 && s[k + 1] === "{") {
          const se = findBalancedDelimEndSimple(s, k + 1, "{", "}", allowJsx);
          if (se !== -1 && se < be0) { ls = "}"; k = se; continue; }
        }
        if (kc === q || (q !== "`" && kc === "\n")) { q = null; ls = kc; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(s, k, ls, bs0, false, allowJsx);
      if (reEnd !== -1 && reEnd <= be0) { ls = "/"; k = reEnd - 1; continue; }
      if (allowJsx) {
        const je = skipJsxElementIfAllowed(s, k, be0, ls, bs0);
        if (je !== -1) { ls = ">"; k = je - 1; continue; }
      }
      if (kc === '"' || kc === "'" || kc === "`") q = kc;
      else if (kc === "(") { p++; ls = "("; }
      else if (kc === ")") { p = Math.max(0, p - 1); ls = ")"; }
      else if (kc === "[") { b++; ls = "["; }
      else if (kc === "]") { b = Math.max(0, b - 1); ls = "]"; }
      else if (kc === "{") { br++; ls = "{"; }
      else if (kc === "}") { br = Math.max(0, br - 1); ls = "}"; }
      else if (
        p === 0 && b === 0 && br === 0 &&
        kc === "r" &&
        (k === bs0 || !/[A-Za-z0-9_$]/.test(s[k - 1])) &&
        /^return(?![A-Za-z0-9_$])/.test(s.slice(k, Math.min(be0, k + 8)))
      ) {
        const rs = k + 6;
        let rp = 0;
        let rb = 0;
        let rbr = 0;
        let rq = null;
        let rls = "return";
        let ek = rs;
        while (ek < be0) {
          const rc = s[ek];
          if (rq) {
            if (rc === "\\" && ek + 1 < be0) { ek += quotedEscLen(s, ek, be0); continue; }
            if (rq === "`" && rc === "$" && ek + 1 < be0 && s[ek + 1] === "{") {
              const se = findBalancedDelimEndSimple(s, ek + 1, "{", "}", allowJsx);
              if (se !== -1 && se < be0) { rls = "}"; ek = se + 1; continue; }
            }
            if (rc === rq || (rq !== "`" && rc === "\n")) { rq = null; rls = rc; }
            ek++;
            continue;
          }
          const rre = skipJsRegexInExpr(s, ek, rls, rs, false, allowJsx);
          if (rre !== -1 && rre <= be0) { rls = "/"; ek = rre; continue; }
          if (allowJsx) {
            const je = skipJsxElementIfAllowed(s, ek, be0, rls, rs);
            if (je !== -1) { rls = ">"; ek = je; continue; }
          }
          if (rc === '"' || rc === "'" || rc === "`") rq = rc;
          else if (rc === "(") { rp++; rls = "("; }
          else if (rc === ")") { if (rp === 0 && rb === 0 && rbr === 0) break; rp--; rls = ")"; }
          else if (rc === "[") { rb++; rls = "["; }
          else if (rc === "]") { if (rb === 0 && rp === 0 && rbr === 0) break; rb--; rls = "]"; }
          else if (rc === "{") { rbr++; rls = "{"; }
          else if (rc === "}") { if (rbr === 0 && rp === 0 && rb === 0) break; rbr--; rls = "}"; }
          else if (rc === ";" && rp === 0 && rb === 0 && rbr === 0) break;
          else if (!/\s/.test(rc)) rls = rc;
          ek++;
        }
        ret.push([rs, ek]);
        k = ek;
        ls = ";";
        continue;
      } else if (!/\s/.test(kc)) {
        ls = kc;
      }
    }
    return ret;
  };
  const visit = (s0, e0) => {
    const [l, r] = trimSpan(s0, e0);
    if (l >= r) return;
    const arr = findArrow(l, r);
    if (arr !== -1) {
      let bl = arr + 2;
      let br = r;
      let bodyWrapped = false;
      while (true) {
        while (bl < br && /\s/.test(s[bl])) bl++;
        while (br > bl && /\s/.test(s[br - 1])) br--;
        const nextR = typeof stripTrailingTsCastEnd === "function" ? stripTrailingTsCastEnd(s, bl, br) : br;
        if (nextR !== br) {
          br = nextR;
          continue;
        }
        if (bl < br && s[bl] === "(" && findBalancedDelimEndSimple(s, bl, "(", ")", allowJsx) === br - 1) {
          bl++;
          br--;
          bodyWrapped = true;
          continue;
        }
        break;
      }
      if (!bodyWrapped && bl < br && s[bl] === "{" && findBalancedDelimEndSimple(s, bl, "{", "}", allowJsx) === br - 1) {
        for (const [rs, re] of collectBlockReturns(bl + 1, br - 1)) visit(rs, re);
      } else {
        visit(bl, br);
      }
      return;
    }
    if (s[l] === "{" && findBalancedDelimEndSimple(s, l, "{", "}", allowJsx) === r - 1) {
      for (const [ps, pe] of splitTop(l + 1, r - 1, ",")) {
        const colParts = splitTop(ps, pe, ":");
        if (colParts.length < 2) continue;
        let rawK = s.slice(colParts[0][0], colParts[0][1]).trim();
        if (rawK.startsWith("[") && rawK.endsWith("]")) rawK = rawK.slice(1, -1).trim();
        if ((rawK.startsWith('"') && rawK.endsWith('"')) || (rawK.startsWith("'") && rawK.endsWith("'")) || (rawK.startsWith("`") && rawK.endsWith("`"))) {
          rawK = rawK.slice(1, -1).trim();
        }
        if (/^(?:style|sx|css)$/i.test(rawK)) {
          spans.push([colParts[0][1] + 1, pe]);
        }
      }
      return;
    }
    let p = 0;
    let b = 0;
    let br = 0;
    let q = null;
    let ls = "";
    let qPos = -1;
    let cPos = -1;
    let qd = 0;
    const splits = [];
    for (let k = l; k < r; k++) {
      const kc = s[k];
      if (q) {
        if (kc === "\\" && k + 1 < r) { k += quotedEscLen(s, k, r) - 1; continue; }
        if (q === "`" && kc === "$" && k + 1 < r && s[k + 1] === "{") {
          const se = findBalancedDelimEndSimple(s, k + 1, "{", "}", allowJsx);
          if (se !== -1 && se < r) { ls = "}"; k = se; continue; }
        }
        if (kc === q || (q !== "`" && kc === "\n")) { q = null; ls = kc; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(s, k, ls, l, false, allowJsx);
      if (reEnd !== -1 && reEnd <= r) { ls = "/"; k = reEnd - 1; continue; }
      if (allowJsx) {
        const je = skipJsxElementIfAllowed(s, k, r, ls, l);
        if (je !== -1) { ls = ">"; k = je - 1; continue; }
      }
      if (kc === '"' || kc === "'" || kc === "`") q = kc;
      else if (kc === "(") { p++; ls = "("; }
      else if (kc === ")") { p = Math.max(0, p - 1); ls = ")"; }
      else if (kc === "[") { b++; ls = "["; }
      else if (kc === "]") { b = Math.max(0, b - 1); ls = "]"; }
      else if (kc === "{") { br++; ls = "{"; }
      else if (kc === "}") { br = Math.max(0, br - 1); ls = "}"; }
      else if (p === 0 && b === 0 && br === 0) {
        if (kc === "?" && s[k + 1] === "?" && k + 1 < r) { splits.push(k); k++; ls = "?"; }
        else if (kc === "?" && s[k + 1] !== "?" && s[k + 1] !== ".") { if (qPos === -1) qPos = k; qd++; ls = "?"; }
        else if (kc === ":" && qd > 0) { qd--; if (qd === 0) { cPos = k; break; } ls = ":"; }
        else if (((kc === "&" && s[k + 1] === "&") || (kc === "|" && s[k + 1] === "|")) && k + 1 < r) { splits.push(k); k++; ls = kc; }
        else if (!/\s/.test(kc)) ls = kc;
      } else if (!/\s/.test(kc)) ls = kc;
    }
    if (qPos !== -1 && cPos !== -1) { visit(qPos + 1, cPos); visit(cPos + 1, r); }
    else if (splits.length > 0) {
      let cs = l;
      for (const op of splits) { visit(cs, op); cs = op + 2; }
      visit(cs, r);
    }
  };
  for (const [as0, ae0] of splitTop(argsStart, argsEnd, ",")) visit(as0, ae0);
  return spans;
}

export function extractImportantStyleSurfacePreservingLines(surface, isStyle, options = {}) {
  const s = String(surface || "");
  if (isStyle) {
    const fp = String(options?.filePath || "");
    const preStyle = /\.(?:scss|sass|less|styl|stylus)$/i.test(fp)
      ? stripCommentsPreservingLines(s, { ...options, allowJsx: false, isCssOnly: true })
      : s;
    return maskCssQuotedStringsWithStatePreservingLines(preStyle, " ", null, { stripCssComments: true }).masked;
  }
  const sForCtx = options.markupCtx ? s : stripCommentsPreservingLines(s, options);
  const ctx = options.markupCtx || scanMarkupContexts(sForCtx, options);
  const chars = sForCtx.split("").map((c) => (c === "\n" ? "\n" : " "));
  const copySpan = (start, end) => {
    for (let k = start; k < end && k < sForCtx.length; k++) chars[k] = sForCtx[k];
  };
  const copyCssSpanMasked = (start, end, quoteState = null, isJsString = false) => {
    const rawSeg = sForCtx.slice(start, end);
    const normSeg = isJsString ? normalizeJsCssQuoteEscapesPreservingOffsets(rawSeg) : rawSeg;
    const res = maskCssQuotedStringsWithStatePreservingLines(
      normSeg,
      " ",
      quoteState ? quoteState.cssQuote : null,
      {
        stripCssComments: true,
        initialInComment: Boolean(quoteState && quoteState.inCssComment),
        stripLineComments: Boolean(quoteState && quoteState.isTemplate),
        initialInLineComment: Boolean(quoteState && quoteState.inLineComment),
        initialUrlParenDepth: Number(quoteState?.urlParenDepth || 0),
        initialUrlIsData: Boolean(quoteState?.urlIsData),
      }
    );
    if (quoteState) {
      quoteState.cssQuote = res.endQuote;
      quoteState.inCssComment = res.endInComment;
      quoteState.inLineComment = res.endInLineComment;
      quoteState.urlParenDepth = res.endUrlParenDepth;
      quoteState.urlIsData = res.endUrlIsData;
    }
    for (let k = 0; k < res.masked.length && start + k < sForCtx.length; k++) chars[start + k] = res.masked[k];
  };
  const inSpans = (idx, spans) => spans.some(([a, b]) => idx >= a && idx < b);
  const inAttrValueSpan = (idx) =>
    ctx.openTags.some((tag) => idx > tag.start && idx < tag.end && tag.attrValueSpans.some(([as, ae]) => idx >= as && idx < ae));
  const inRealTagAttrNamePos = (idx) =>
    ctx.openTags.some(
      (tag) =>
        idx > tag.start &&
        idx < tag.end &&
        !tag.attrValueSpans.some(([as, ae]) => idx >= as && idx < ae) &&
        !tag.exprSpans.some((ex) => idx >= ex.innerStart && idx < ex.innerEnd)
    );

  const rawStyleSpans = [];
  for (const blk of extractRealStyleBlocks(sForCtx, ctx, options)) {
    if (blk.isJsxStyle) {
      const cleaned = cleanStyleBlockTextPreservingLines(blk.text, true, true);
      for (let k = 0; k < cleaned.length && blk.bodyStart + k < blk.bodyEnd; k++) {
        chars[blk.bodyStart + k] = cleaned[k];
      }
    } else {
      rawStyleSpans.push([blk.openStart, blk.closeEnd]);
      copyCssSpanMasked(blk.bodyStart, blk.bodyEnd);
    }
  }
  const copyDirectiveImportant = (m) => {
    const impMod = m.groups?.imp;
    if (!impMod) return;
    const rel = m[0].indexOf(impMod);
    if (rel === -1) return;
    const abs = m.index + rel;
    const rep = "!important";
    for (let i = 0; i < rep.length; i++) chars[abs + i] = rep[i];
  };
  const lowerSurfaceFp = String(options?.filePath || "").toLowerCase();
  const sfcFlags = resolveMarkupSfcFlags(options);
  const isHtmlOrVueStyleAttr = sfcFlags.isHtmlPath || sfcFlags.isVuePath || (!options?.filePath && sfcFlags.isMarkupSfc);
  const quotedStyleAttrRe = isHtmlOrVueStyleAttr
    ? /(?<![a-zA-Z0-9_-])style(?::(?:--[a-zA-Z0-9_-]+|[a-z][a-z0-9-]*)(?<imp>\|important)?)?\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
    : /(?<![a-zA-Z0-9_-])style(?::(?:--[a-zA-Z0-9_-]+|[a-z][a-z0-9-]*)(?<imp>\|important)?)?\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const m of sForCtx.matchAll(quotedStyleAttrRe)) {
    if (!inRealTagAttrNamePos(m.index)) continue;
    copyDirectiveImportant(m);
    const val = m[2] !== undefined ? m[2] : m[3];
    const qChar = m[2] !== undefined ? '"' : "'";
    const innerStart = m.index + m[0].indexOf(qChar) + 1;
    const innerEnd = innerStart + val.length;
    const isBoundStyle = m.index > 0 && sForCtx[m.index - 1] === ":";
    if (isBoundStyle) {
      copyStringLiteralsPreservingLines(sForCtx, innerStart, innerEnd, copyCssSpanMasked, { statefulCssQuotes: true });
    } else if (!val.includes("{")) {
      copyCssSpanMasked(innerStart, innerEnd);
    } else {
      const inlineState = { cssQuote: null, inCssComment: false };
      let k = innerStart;
      let segStart = innerStart;
      let cssQuote = null;
      while (k < innerEnd) {
        const kc = sForCtx[k];
        if (cssQuote) {
          if (kc === "\\" && k + 1 < innerEnd) { k += quotedEscLen(sForCtx, k, innerEnd); continue; }
          if (kc === cssQuote || kc === "\n") cssQuote = null;
          k++;
          continue;
        }
        if (kc === "/" && k + 1 < innerEnd && sForCtx[k + 1] === "*") {
          const ce = sForCtx.indexOf("*/", k + 2);
          k = ce === -1 || ce + 2 > innerEnd ? innerEnd : ce + 2;
          continue;
        }
        if (kc === "\\" && k + 1 < innerEnd) { k += 2; continue; }
        if (kc === '"' || kc === "'") {
          cssQuote = kc;
          k++;
          continue;
        }
        if (kc === "{") {
          const braceEnd = findBalancedDelimEndSimple(sForCtx, k, "{", "}");
          if (braceEnd !== -1 && braceEnd < innerEnd) {
            copyCssSpanMasked(segStart, k, inlineState);
            copyStringLiteralsPreservingLines(sForCtx, k + 1, braceEnd, copyCssSpanMasked, { statefulCssQuotes: true });
            k = braceEnd + 1;
            segStart = k;
            continue;
          }
        }
        k++;
      }
      copyCssSpanMasked(segStart, innerEnd, inlineState);
    }
  }
  for (const m of sForCtx.matchAll(/(?<![a-zA-Z0-9_:-])css\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    if (!inRealTagAttrNamePos(m.index)) continue;
    const val = m[1] !== undefined ? m[1] : m[2];
    const qChar = m[1] !== undefined ? '"' : "'";
    const innerStart = m.index + m[0].indexOf(qChar) + 1;
    const innerEnd = innerStart + val.length;
    copyCssSpanMasked(innerStart, innerEnd);
  }
  const allowJsxInSurface = sfcFlags.allowJsx;
  const tplCopyOpts = { statefulCssQuotes: true, allowJsx: allowJsxInSurface };
  for (const m of sForCtx.matchAll(/(?<![a-zA-Z0-9_-])(?:style(?::(?:--[a-zA-Z0-9_-]+|[a-z][a-z0-9-]*)(?<imp>\|important)?)?|sx|css)\s*=\s*\{/gi)) {
    const propHead = m[0].slice(0, m[0].search(/[\s=:]/));
    if (/^(?:style|sx|css)$/i.test(propHead) && propHead !== propHead.toLowerCase()) continue;
    if (!inRealTagAttrNamePos(m.index)) continue;
    copyDirectiveImportant(m);
    const openOuter = sForCtx.indexOf("{", m.index);
    const closeOuter = findBalancedDelimEndSimple(sForCtx, openOuter, "{", "}", allowJsxInSurface);
    if (closeOuter !== -1) {
      copyStringLiteralsPreservingLines(sForCtx, openOuter + 1, closeOuter, copyCssSpanMasked, tplCopyOpts);
    }
  }
  for (const m of sForCtx.matchAll(/(?<![a-zA-Z0-9_-])style:(?:--[a-zA-Z0-9_-]+|[a-z][a-z0-9-]*)(?<imp>\|important)(?=\s*(?:[\s/>]|$))/gi)) {
    if (!inRealTagAttrNamePos(m.index)) continue;
    copyDirectiveImportant(m);
  }
  const skipTsGenericArgs = (startCur) => {
    return skipTsGenericArgsInSrc(sForCtx, startCur);
  };
  for (const m of sForCtx.matchAll(/(?<![a-zA-Z0-9_$.])(?:styled\b|\bcss\b|\bcreateGlobalStyle\b|\bkeyframes\b)\s*/g)) {
    if (
      inSpans(m.index, ctx.proseSpans) ||
      inSpans(m.index, ctx.jsStringSpans) ||
      inSpans(m.index, rawStyleSpans) ||
      inAttrValueSpan(m.index)
    ) {
      continue;
    }
    const isBareHelper = !/^styled(?:\s|$)/.test(m[0]);
    if (isBareHelper && /\bfunction\s*\*?\s*$/.test(sForCtx.slice(Math.max(0, m.index - 24), m.index))) continue;
    let cur = m.index + m[0].length;
    if (/^styled(?:\s|$)/.test(m[0])) {
      const gPre = skipTsGenericArgs(cur);
      if (!gPre.ok) continue;
      cur = gPre.cur;
      if (sForCtx[cur] === ".") {
        const memM = /^\.\s*[a-zA-Z0-9_$]+\b\s*/.exec(sForCtx.slice(cur, cur + 128));
        if (!memM) continue;
        cur += memM[0].length;
      } else if (sForCtx[cur] === "[") {
        const brkM = /^\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\]\s*/.exec(sForCtx.slice(cur, cur + 128));
        if (!brkM) continue;
        cur += brkM[0].length;
      } else if (sForCtx[cur] === "(") {
        const endStyledArg = findBalancedDelimEndSimple(sForCtx, cur, "(", ")", allowJsxInSurface);
        if (endStyledArg === -1) continue;
        cur = endStyledArg + 1;
        while (cur < sForCtx.length && /\s/.test(sForCtx[cur])) cur++;
      } else {
        continue;
      }
    }
    while (cur < sForCtx.length) {
      const gInter = skipTsGenericArgs(cur);
      if (!gInter.ok) { cur = -1; break; }
      cur = gInter.cur;
      const chainM = /^\s*\.(?:attrs|withConfig)\b\s*/.exec(sForCtx.slice(cur, cur + 64));
      if (!chainM) break;
      const isAttrsChain = /^\s*\.attrs\b/.test(chainM[0]);
      cur += chainM[0].length;
      const gRes = skipTsGenericArgs(cur);
      if (!gRes.ok) {
        cur = -1;
        break;
      }
      cur = gRes.cur;
      if (sForCtx[cur] === "(") {
        const endChainParen = findBalancedDelimEndSimple(sForCtx, cur, "(", ")", allowJsxInSurface);
        if (endChainParen === -1) {
          cur = -1;
          break;
        }
        if (isAttrsChain) {
          for (const [vs, ve] of extractStyledAttrsStyleValueSpans(sForCtx, cur + 1, endChainParen, allowJsxInSurface)) {
            copyStringLiteralsPreservingLines(sForCtx, vs, ve, copyCssSpanMasked, tplCopyOpts);
          }
        }
        cur = endChainParen + 1;
        while (cur < sForCtx.length && /\s/.test(sForCtx[cur])) cur++;
      }
    }
    if (cur === -1) continue;
    const gRes = skipTsGenericArgs(cur);
    if (!gRes.ok) continue;
    cur = gRes.cur;
    if (sForCtx[cur] === "(") {
      const endObjCall = findBalancedDelimEndSimple(sForCtx, cur, "(", ")", allowJsxInSurface);
      if (endObjCall !== -1 && !(isBareHelper && isNonCallHelperDecl(sForCtx, m.index, cur, endObjCall))) {
        copyStringLiteralsPreservingLines(sForCtx, cur + 1, endObjCall, copyCssSpanMasked, tplCopyOpts);
      }
      continue;
    }
    if (sForCtx[cur] !== "`") continue;
    const tplOpen = cur;
    let tplEnd = tplOpen + 1;
    while (tplEnd < sForCtx.length) {
      const tc = sForCtx[tplEnd];
      if (tc === "\\") {
        tplEnd += 2;
        continue;
      }
      if (tc === "$" && sForCtx[tplEnd + 1] === "{") {
        const endE = findBalancedDelimEndSimple(sForCtx, tplEnd + 1, "{", "}", allowJsxInSurface);
        if (endE === -1) {
          tplEnd = sForCtx.length;
          break;
        }
        tplEnd = endE + 1;
        continue;
      }
      if (tc === "`") break;
      tplEnd++;
    }
    const tplChars = sForCtx.slice(tplOpen + 1, tplEnd).split("");
    {
      let ti = 0;
      let segS = 0;
      while (ti < tplChars.length) {
        if (tplChars[ti] === "\\") {
          ti += 2;
          continue;
        }
        if (tplChars[ti] === "$" && tplChars[ti + 1] === "{") {
          if (ti > segS) {
            const dec = normalizeJsCssQuoteEscapesPreservingOffsets(tplChars.slice(segS, ti).join(""), { templateMode: true });
            for (let dk = 0; dk < dec.length && segS + dk < ti; dk++) tplChars[segS + dk] = dec[dk];
          }
          const absInterp = tplOpen + 1 + ti;
          const endE = findBalancedDelimEndSimple(sForCtx, absInterp + 1, "{", "}", allowJsxInSurface);
          if (endE === -1) {
            segS = tplChars.length;
            break;
          }
          ti = endE + 1 - (tplOpen + 1);
          segS = ti;
          continue;
        }
        ti++;
      }
      if (segS < tplChars.length) {
        const dec = normalizeJsCssQuoteEscapesPreservingOffsets(tplChars.slice(segS).join(""), { templateMode: true });
        for (let dk = 0; dk < dec.length && segS + dk < tplChars.length; dk++) tplChars[segS + dk] = dec[dk];
      }
    }
    const tplWork = tplChars.join("");
    let ri = 0;
    let cssQuote = null;
    let urlEnd = -1;
    while (ri < tplWork.length) {
      const ch = tplWork[ri];
      const absI = tplOpen + 1 + ri;
      if (ch === "\\") {
        if (cssQuote) {
          const esc = advanceTemplateEscapeInsideQuote(tplWork, ri, tplWork.length, cssQuote);
          ri = esc.nextIdx;
        } else {
          const nextRi = advanceTemplateEscapeOutsideQuote(tplWork, ri, tplWork.length);
          for (let ek = ri; ek < nextRi && ek < tplWork.length; ek++) {
            const absEk = tplOpen + 1 + ek;
            if (chars[absEk] !== "\n") chars[absEk] = tplWork[ek];
          }
          ri = nextRi;
        }
        continue;
      }
      if (ch === "$" && tplWork[ri + 1] === "{") {
        const endExpr = findBalancedDelimEndSimple(sForCtx, absI + 1, "{", "}", allowJsxInSurface);
        if (endExpr === -1) break;
        if (!cssQuote) {
          copyStringLiteralsPreservingLines(sForCtx, absI + 2, endExpr, copyCssSpanMasked, tplCopyOpts);
        }
        ri = endExpr + 1 - (tplOpen + 1);
        continue;
      }
      if (cssQuote) {
        if (ch === cssQuote || ch === "\n") cssQuote = null;
      } else {
        if (absI >= urlEnd) {
          const uEnd = skipTemplateCssUnquotedUrl(sForCtx, absI, tplOpen + 1, sForCtx.length, allowJsxInSurface);
          if (uEnd !== -1) {
            if (!sForCtx.slice(absI, uEnd).includes("${")) {
              const uRelEnd = Math.min(tplWork.length, uEnd - (tplOpen + 1));
              for (let uk = ri; uk < uRelEnd; uk++) {
                const absUk = tplOpen + 1 + uk;
                if (chars[absUk] !== "\n") chars[absUk] = tplWork[uk];
              }
              ri = uRelEnd;
              continue;
            }
            urlEnd = uEnd;
          }
        }
        if (absI >= urlEnd && ch === "/" && tplWork[ri + 1] === "*") {
          const endC = findTemplateBlockCommentEnd(tplWork, ri, tplWork.length, true, allowJsxInSurface);
          ri = endC === -1 ? tplWork.length : endC;
          continue;
        }
        if (absI >= urlEnd && isTemplateCssLineCommentStart(tplWork, ri, 0, tplWork.length)) {
          ri = findTemplateLineCommentEnd(tplWork, ri, tplWork.length, true, allowJsxInSurface);
          continue;
        }
        if (ch === '"' || ch === "'") {
          cssQuote = ch;
        } else if (chars[absI] !== "\n") {
          chars[absI] = ch;
        }
      }
      ri++;
    }
  }
  return chars.join("");
}

function advanceTemplateEscapeOutsideQuote(s, idx, end) {
  let cur = idx;
  let cookedBs = 0;
  while (cur < end && s[cur] === "\\") {
    let bs = 0;
    while (cur + bs < end && s[cur + bs] === "\\") bs++;
    cookedBs += Math.floor(bs / 2);
    cur += bs;
    if (bs % 2 === 1) {
      if (cur >= end) return cur;
      const ch = s[cur];
      if (ch === "\r" || ch === "\n") {
        cur += ch === "\r" && cur + 1 < end && s[cur + 1] === "\n" ? 2 : 1;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "/") {
        return cookedBs % 2 === 1 ? cur + 1 : cur;
      }
      return cur + 1;
    }
    break;
  }
  if (cur >= end) return cur;
  const after = s[cur];
  if (cookedBs % 2 === 1 && (after === "'" || after === '"' || after === "/")) {
    return cur + 1;
  }
  return cur;
}

function findTemplateBlockCommentEnd(s, startIdx, endLimit = s.length, stopAtBacktick = false, allowJsx = true) {
  let ci = startIdx + 2;
  while (ci < endLimit) {
    if (s[ci] === "\\") {
      let bs = 0;
      while (ci + bs < endLimit && s[ci + bs] === "\\") bs++;
      const afterBs = ci + bs < endLimit ? s[ci + bs] : "";
      if (bs % 2 === 1 && (afterBs === "`" || (afterBs === "$" && s[ci + bs + 1] === "{"))) {
        ci += bs + 1;
      } else {
        ci += bs;
      }
      continue;
    }
    if (s[ci] === "$" && s[ci + 1] === "{") {
      const endE = findBalancedDelimEndSimple(s, ci + 1, "{", "}", allowJsx);
      if (endE === -1 || endE >= endLimit) return -1;
      ci = endE + 1;
      continue;
    }
    if (stopAtBacktick && s[ci] === "`") return ci;
    if (s[ci] === "*") {
      if (s[ci + 1] === "/") return ci + 2;
      if (s[ci + 1] === "\\" && ci + 2 < endLimit && s[ci + 2] === "/") return ci + 3;
    }
    ci++;
  }
  return -1;
}

function skipTemplateCssUnquotedUrl(s, i, startBound = 0, endLimit = s.length, allowJsx = true) {
  if ((s[i] !== "u" && s[i] !== "U") || (i > startBound && /[A-Za-z0-9_$-]/.test(s[i - 1]))) return -1;
  if (!/^url\(/i.test(s.slice(i, Math.min(endLimit, i + 4)))) return -1;
  let uk = i + 4;
  while (uk < endLimit && /[ \t\r\n]/.test(s[uk])) uk++;
  if (uk >= endLimit || s[uk] === '"' || s[uk] === "'" || (s[uk] === "/" && s[uk + 1] === "*")) return -1;
  let uDepth = 1;
  let uq = null;
  const isDataUrl = /^data:/i.test(s.slice(uk, Math.min(endLimit, uk + 5)));
  while (uk < endLimit && uDepth > 0) {
    const uc = s[uk];
    if (uq) {
      if (uc === "\\") {
        const esc = advanceTemplateEscapeInsideQuote(s, uk, endLimit, uq);
        uk = esc.nextIdx;
        continue;
      }
      if (uc === "$" && s[uk + 1] === "{") {
        const endE = findBalancedDelimEndSimple(s, uk + 1, "{", "}", allowJsx);
        if (endE === -1 || endE >= endLimit) return -1;
        uk = endE + 1;
        continue;
      }
      if (uc === "\n") return -1;
      if (uc === uq) uq = null;
      uk++;
      continue;
    }
    if (uc === "\\") {
      uk = advanceTemplateEscapeOutsideQuote(s, uk, endLimit);
      continue;
    }
    if (uc === "$" && s[uk + 1] === "{") {
      const endE = findBalancedDelimEndSimple(s, uk + 1, "{", "}", allowJsx);
      if (endE === -1 || endE >= endLimit) return -1;
      uk = endE + 1;
      continue;
    }
    if (uc === "#" && s[uk + 1] === "{") {
      const endE = findBalancedDelimEndSimple(s, uk + 1, "{", "}", false);
      if (endE === -1 || endE >= endLimit) return -1;
      uk = endE + 1;
      continue;
    }
    if (uc === '"' || uc === "'") {
      uq = uc;
      uk++;
      continue;
    }
    if (uc === "`" || uc === "{" || uc === "}" || uc === "\n" || (uc === ";" && !isDataUrl) || (uc === "/" && s[uk + 1] === "*")) {
      return -1;
    }
    if (uc === "(") uDepth++;
    else if (uc === ")") uDepth--;
    uk++;
  }
  return uDepth === 0 ? uk : -1;
}

function isTemplateCssLineCommentStart(s, idx, startBound = 0, endLimit = s.length) {
  if (idx + 1 >= endLimit || s[idx] !== "/" || s[idx + 1] !== "/") return false;
  const prev = idx > startBound ? s[idx - 1] : "";
  if (prev === ":") {
    const beforeColon = s.slice(Math.max(startBound, idx - 32), idx);
    if (
      /(?:^|[^a-zA-Z0-9_$-])(?:https?|ftp|sftp|ftps|file|ws|wss|mailto|data|blob|chrome(?:-extension)?|moz-extension|edge|safari|about|app|vscode|capacitor|tauri|ionic|s3|gs|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|ssh|git|npm|yarn|pnpm|docker|oci|ircs?|ldaps?):$/i.test(
        beforeColon
      ) &&
      idx + 2 < endLimit &&
      /[A-Za-z0-9/[._~$-]/.test(s[idx + 2])
    ) {
      return false;
    }
  }
  if (/(?:^|[^A-Za-z0-9_$-])url\(\s*$/i.test(s.slice(Math.max(startBound, idx - 32), idx))) {
    return false;
  }
  return true;
}

function findTemplateLineCommentEnd(s, startIdx, endLimit = s.length, stopAtBacktick = false, allowJsx = true) {
  let ci = startIdx + 2;
  while (ci < endLimit) {
    const c = s[ci];
    if (c === "\n") return ci;
    if (stopAtBacktick && c === "`") return ci;
    if (c === "\\") {
      let bs = 0;
      while (ci + bs < endLimit && s[ci + bs] === "\\") bs++;
      const afterBs = ci + bs < endLimit ? s[ci + bs] : "";
      if (bs % 2 === 1 && (afterBs === "`" || (afterBs === "$" && s[ci + bs + 1] === "{"))) {
        ci += bs + 1;
      } else {
        ci += bs;
      }
      continue;
    }
    if (c === "$" && s[ci + 1] === "{") {
      const endE = findBalancedDelimEndSimple(s, ci + 1, "{", "}", allowJsx);
      if (endE === -1 || endE >= endLimit) return endLimit;
      ci = endE + 1;
      continue;
    }
    ci++;
  }
  return endLimit;
}

export function stripCssCommentsInTemplatePreservingLines(tplText, allowJsx = true) {
  const s = String(tplText || "");
  const chars = s.split("");
  let cssQ = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (cssQ) {
      if (ch === "\\") {
        const esc = advanceTemplateEscapeInsideQuote(s, i, s.length, cssQ);
        i = esc.nextIdx - 1;
        continue;
      }
      if (ch === "$" && s[i + 1] === "{") {
        const endE = findBalancedDelimEndSimple(s, i + 1, "{", "}", allowJsx);
        if (endE !== -1) {
          i = endE;
          continue;
        }
      }
      if (ch === cssQ || ch === "\n") cssQ = null;
      continue;
    }
    if (ch === "\\") {
      i = advanceTemplateEscapeOutsideQuote(s, i, s.length) - 1;
      continue;
    }
    if (ch === "$" && s[i + 1] === "{") {
      const endE = findBalancedDelimEndSimple(s, i + 1, "{", "}", allowJsx);
      if (endE !== -1) {
        i = endE;
        continue;
      }
    }
    {
      const uEnd = skipTemplateCssUnquotedUrl(s, i, 0, s.length, allowJsx);
      if (uEnd !== -1) {
        i = uEnd - 1;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      cssQ = ch;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const endC = findTemplateBlockCommentEnd(s, i, s.length, false, allowJsx);
      const stopC = endC === -1 ? s.length : endC;
      maskRangePreservingLines(chars, i, stopC);
      i = stopC - 1;
      continue;
    }
    if (isTemplateCssLineCommentStart(s, i, 0, s.length)) {
      const stopL = findTemplateLineCommentEnd(s, i, s.length, false, allowJsx);
      maskRangePreservingLines(chars, i, stopL);
      i = stopL - 1;
    }
  }
  return chars.join("");
}

export function maskCssQuotedStringsInTemplatePreservingLines(tplText, fillChar = " ", allowJsx = true) {
  const s = String(tplText || "");
  const chars = s.split("");
  const fill = String(fillChar || " ")[0] || " ";
  let cssQ = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (cssQ) {
      if (ch === "\\") {
        const esc = advanceTemplateEscapeInsideQuote(s, i, s.length, cssQ);
        for (let k = i; k < esc.nextIdx; k++) {
          if (chars[k] !== "\n") chars[k] = fill;
        }
        i = esc.nextIdx - 1;
        continue;
      }
      if (ch === "$" && s[i + 1] === "{") {
        const endE = findBalancedDelimEndSimple(s, i + 1, "{", "}", allowJsx);
        if (endE !== -1) {
          i = endE;
          continue;
        }
      }
      if (ch === cssQ || ch === "\n") {
        if (chars[i] !== "\n") chars[i] = fill;
        cssQ = null;
        continue;
      }
      if (chars[i] !== "\n") chars[i] = fill;
      continue;
    }
    if (ch === "\\") {
      i = advanceTemplateEscapeOutsideQuote(s, i, s.length) - 1;
      continue;
    }
    if (ch === "$" && s[i + 1] === "{") {
      const endE = findBalancedDelimEndSimple(s, i + 1, "{", "}", allowJsx);
      if (endE !== -1) {
        i = endE;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      cssQ = ch;
      chars[i] = fill;
    }
  }
  return chars.join("");
}

export function findCssInJsTemplateRanges(src, markupCtx = null, scanOptions = {}) {
  const rawS = String(src || "");
  const s = markupCtx ? rawS : stripCommentsPreservingLines(rawS, scanOptions || {});
  const ctx = markupCtx || scanMarkupContexts(s, scanOptions);
  const allowJsx = resolveMarkupSfcFlags(scanOptions).allowJsx;
  const inSpans = (idx, spans) => Array.isArray(spans) && spans.some(([a, b]) => idx >= a && idx < b);
  const inAttrVal = (idx) =>
    ctx.openTags.some((tag) => idx > tag.start && idx < tag.end && tag.attrValueSpans.some(([as, ae]) => idx >= as && idx < ae));
  const rawStyleSpans = findRawNonJsxStyleSpans(s, ctx, scanOptions);
  const skipTsGen = (startCur) => skipTsGenericArgsInSrc(s, startCur);
  const ranges = [];
  const seenStarts = new Set();
  const pushTpl = (cs, ce) => {
    if (ce > cs && !seenStarts.has(cs)) {
      seenStarts.add(cs);
      ranges.push({ contentStart: cs, contentEnd: ce });
    }
  };
  const collectCallTpls = (cStart, cEnd) => {
    let k = cStart;
    let lastSig = "";
    const parenStack = [];
    const hasTrailingComp = (posAfter) => /^[ \t\r\n]*(?:===?|!==?)/.test(s.slice(posAfter, Math.min(cEnd, posAfter + 16)));
    const hasLeadingComp = (posBefore) => /(?:===?|!==?)\s*$/.test(s.slice(Math.max(cStart, posBefore - 12), posBefore));
    while (k < cEnd) {
      const ch = s[k];
      if (ch === "/" && s[k + 1] === "*") {
        const ce = s.indexOf("*/", k + 2);
        k = ce === -1 || ce + 2 > cEnd ? cEnd : ce + 2;
        continue;
      }
      if (ch === "/" && s[k + 1] === "/") {
        const nl = s.indexOf("\n", k + 2);
        k = nl === -1 || nl + 1 > cEnd ? cEnd : nl + 1;
        continue;
      }
      const reEnd = skipJsRegexInExpr(s, k, lastSig, cStart, false, allowJsx);
      if (reEnd !== -1 && reEnd <= cEnd) {
        k = reEnd;
        lastSig = "/";
        continue;
      }
      if (allowJsx) {
        const je = skipJsxElementIfAllowed(s, k, cEnd, lastSig, cStart);
        if (je !== -1) {
          k = je;
          lastSig = ">";
          continue;
        }
      }
      if (ch === '"' || ch === "'") {
        let ek = k + 1;
        while (ek < cEnd) {
          if (s[ek] === "\\" && ek + 1 < cEnd) { ek += quotedEscLen(s, ek, cEnd); continue; }
          if (s[ek] === ch || s[ek] === "\n") { if (s[ek] === ch) ek++; break; }
          ek++;
        }
        k = ek;
        lastSig = ch;
        continue;
      }
      if (ch === "`") {
        let ti = k + 1;
        let tEnd = -1;
        const exprSpans = [];
        while (ti < cEnd) {
          const tc = s[ti];
          if (tc === "\\" && ti + 1 < cEnd) { ti += quotedEscLen(s, ti, cEnd); continue; }
          if (tc === "$" && ti + 1 < cEnd && s[ti + 1] === "{") {
            const eEnd = findBalancedDelimEndSimple(s, ti + 1, "{", "}", allowJsx);
            if (eEnd === -1 || eEnd >= cEnd) break;
            exprSpans.push([ti + 2, eEnd]);
            ti = eEnd + 1;
            continue;
          }
          if (tc === "`") { tEnd = ti; break; }
          ti++;
        }
        if (tEnd !== -1) {
          if (!hasLeadingComp(k) && !hasTrailingComp(tEnd + 1)) {
            pushTpl(k + 1, tEnd);
          }
          for (const [es, ee] of exprSpans) collectCallTpls(es, ee);
          k = tEnd + 1;
          lastSig = "`";
          continue;
        }
      } else if (ch === "{") {
        const endB = findBalancedDelimEndSimple(s, k, "{", "}", allowJsx);
        if (endB !== -1 && endB < cEnd) {
          const isBlock =
            lastSig === "=>" ||
            lastSig === ")" ||
            lastSig === "control)" ||
            /(?:^|[^\w$])(?:else|try|finally|do)\s*$/.test(s.slice(Math.max(cStart, k - 16), k));
          if (isBlock) collectCallTpls(k + 1, endB);
          k = endB + 1;
          lastSig = "}";
          continue;
        }
      } else if (ch === "(") {
        parenStack.push(isCtrlParenAt(s, k, cStart, true));
        lastSig = "(";
      } else if (ch === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      } else if (ch === "=" && s[k + 1] === ">") {
        lastSig = "=>";
        k += 2;
        continue;
      } else if (!/\s/.test(ch)) {
        lastSig = ch;
      }
      k++;
    }
  };
  for (const m of s.matchAll(/(?<![a-zA-Z0-9_$.])(?:styled\b|\bcss\b|\bcreateGlobalStyle\b|\bkeyframes\b)\s*/g)) {
    if (
      inSpans(m.index, ctx.proseSpans) ||
      inSpans(m.index, ctx.jsStringSpans) ||
      inSpans(m.index, rawStyleSpans) ||
      inAttrVal(m.index)
    ) {
      continue;
    }
    const isBareHelper = !/^styled(?:\s|$)/.test(m[0]);
    if (isBareHelper && /\bfunction\s*\*?\s*$/.test(s.slice(Math.max(0, m.index - 24), m.index))) continue;
    let cur = m.index + m[0].length;
    if (/^styled(?:\s|$)/.test(m[0])) {
      const gPre = skipTsGen(cur);
      if (!gPre.ok) continue;
      cur = gPre.cur;
      if (s[cur] === ".") {
        const memM = /^\.\s*[a-zA-Z0-9_$]+\b\s*/.exec(s.slice(cur, cur + 128));
        if (!memM) continue;
        cur += memM[0].length;
      } else if (s[cur] === "[") {
        const brkM = /^\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\]\s*/.exec(s.slice(cur, cur + 128));
        if (!brkM) continue;
        cur += brkM[0].length;
      } else if (s[cur] === "(") {
        const endP = findBalancedDelimEndSimple(s, cur, "(", ")", allowJsx);
        if (endP === -1) continue;
        cur = endP + 1;
        while (cur < s.length && /\s/.test(s[cur])) cur++;
      } else {
        continue;
      }
    }
    while (cur < s.length) {
      const gInter = skipTsGen(cur);
      if (!gInter.ok) { cur = -1; break; }
      cur = gInter.cur;
      const chainM = /^\s*\.(?:attrs|withConfig)\b\s*/.exec(s.slice(cur, cur + 64));
      if (!chainM) break;
      cur += chainM[0].length;
      const gC = skipTsGen(cur);
      if (!gC.ok) { cur = -1; break; }
      cur = gC.cur;
      if (s[cur] === "(") {
        const endC = findBalancedDelimEndSimple(s, cur, "(", ")", allowJsx);
        if (endC === -1) { cur = -1; break; }
        cur = endC + 1;
        while (cur < s.length && /\s/.test(s[cur])) cur++;
      }
    }
    if (cur === -1) continue;
    const gT = skipTsGen(cur);
    if (!gT.ok) continue;
    cur = gT.cur;
    if (s[cur] === "(") {
      const endCall = findBalancedDelimEndSimple(s, cur, "(", ")", allowJsx);
      if (endCall !== -1 && !(isBareHelper && isNonCallHelperDecl(s, m.index, cur, endCall))) {
        collectCallTpls(cur + 1, endCall);
      }
      continue;
    }
    if (s[cur] !== "`") continue;
    let tEnd = -1;
    let ti = cur + 1;
    while (ti < s.length) {
      const ch = s[ti];
      if (ch === "\\" && ti + 1 < s.length) { ti += 2; continue; }
      if (ch === "$" && s[ti + 1] === "{") {
        const endE = findBalancedDelimEndSimple(s, ti + 1, "{", "}", allowJsx);
        if (endE === -1) break;
        ti = endE + 1;
        continue;
      }
      if (ch === "`") { tEnd = ti; break; }
      ti++;
    }
    if (tEnd !== -1) pushTpl(cur + 1, tEnd);
  }
  return ranges;
}

function canonPathSimple(p) {
  try {
    return (realpathSync.native || realpathSync)(p);
  } catch {
    return resolve(p);
  }
}

export function resolvePathFollowingSymlinks(startBase, rawSpec, label = String(rawSpec || ""), maxHops = 40) {
  const spec = String(rawSpec || "");
  let root;
  let curSegs;
  let queue;
  let hops = 0;

  const baseInput = startBase ? String(startBase) : process.cwd();
  if (isAbsolute(spec)) {
    root = parse(spec).root;
    curSegs = [];
    queue = spec.slice(root.length).split(/[\\/]+/).filter(Boolean);
  } else if (isAbsolute(baseInput)) {
    root = parse(baseInput).root;
    curSegs = [];
    queue = [
      ...baseInput.slice(root.length).split(/[\\/]+/).filter(Boolean),
      ...spec.split(/[\\/]+/).filter(Boolean),
    ];
  } else {
    const cwd = process.cwd();
    root = parse(cwd).root;
    curSegs = [];
    queue = [
      ...cwd.slice(root.length).split(/[\\/]+/).filter(Boolean),
      ...baseInput.split(/[\\/]+/).filter(Boolean),
      ...spec.split(/[\\/]+/).filter(Boolean),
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
        queue = [...linkTarget.slice(root.length).split(/[\\/]+/).filter(Boolean), ...queue];
      } else {
        queue = [...linkTarget.split(/[\\/]+/).filter(Boolean), ...queue];
      }
      continue;
    }
    if (lst) {
      const cp = canonPathSimple(probe);
      root = parse(cp).root;
      curSegs = cp.slice(root.length).split(/[\\/]+/).filter(Boolean);
    } else {
      curSegs.push(seg);
    }
  }
  return curSegs.length > 0 ? join(root, ...curSegs) : root;
}

export function assertPathWithinRoot(rootDir, targetPath, label = String(targetPath || ""), opts = {}) {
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

/**
 * A5 exit contract for everything a script does not handle itself: a closed pipe is not an error; a file-system
 * error on an input or output path is a usage/input error (2); anything else is an internal error (3), never 1,
 * so a pipeline can tell "the code has violations" from "the tool broke". Self-tests keep Node's default.
 */
/** Exit code for a caught fatal error: programming errors are "tool broke" (3); everything else is bad input or usage (2). */
export function errorExitCode(err) {
  return err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError ? 3 : 2;
}

/** A5: what a failed `--json` run prints on stdout (the human text stays on stderr). */
export function cliErrorEnvelope(message, exitCode) {
  return {
    schema: "dsaf-error/1",
    error: { code: exitCode === 3 ? "internal_error" : "usage_or_input_error", message: String(message || "").replace(/^error:\s*/i, "").trim() || "unknown error", exitCode },
  };
}

function installCliErrorContract() {
  // Under --json a run that ends with 2 or 3 before printing its result still answers on stdout, with the envelope.
  // Every script reports errors as text on stderr and then exits, so the envelope is built at exit from that text.
  let fatalMsg = "";
  const argv = process.argv.slice(2).map((a) => a.toLowerCase());
  if (argv.includes("--json") || argv.includes("--format=json") || argv.some((a, i) => a === "--format" && argv[i + 1] === "json")) {
    let wroteStdout = false;
    let errLine = "";
    const outWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, ...rest) => {
      if (chunk && chunk.length) wroteStdout = true;
      return outWrite(chunk, ...rest);
    };
    const errWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, ...rest) => {
      const lines = String(chunk).split("\n").map((l) => l.trim()).filter(Boolean);
      errLine = lines.find((l) => /^error\b/i.test(l)) || (/^error\b/i.test(errLine) ? errLine : lines[lines.length - 1] || errLine);
      return errWrite(chunk, ...rest);
    };
    process.on("exit", (code) => {
      if ((code !== 2 && code !== 3) || wroteStdout) return;
      try {
        writeSync(1, JSON.stringify(cliErrorEnvelope(fatalMsg || errLine, code), null, 2) + "\n");
      } catch {}
    });
  }
  const onFatal = (err) => {
    const code = err && err.code;
    if (code === "EPIPE") process.exit(0);
    const ioCodes = ["EACCES", "EPERM", "ENOENT", "ENOTDIR", "EISDIR", "EROFS", "ENOSPC", "EEXIST", "EMFILE"];
    const io = ioCodes.includes(code);
    const msg = err instanceof Error ? err.message : String(err);
    fatalMsg = io ? msg : `internal error: ${msg}`;
    try {
      process.stderr.write(`ERROR: ${io ? "" : "internal error: "}${msg}\n`);
      if (!io && err instanceof Error && process.env.DSAF_DEBUG) process.stderr.write(`${err.stack}\n`);
      else if (!io) process.stderr.write("(set DSAF_DEBUG=1 for the stack trace)\n");
    } catch {}
    process.exit(io ? 2 : 3);
  };
  process.on("uncaughtException", onFatal);
  process.on("unhandledRejection", onFatal);
  process.stdout.on("error", (err) => (err && err.code === "EPIPE" ? process.exit(0) : onFatal(err)));
}
// Only when a dsaf script is the program being run (not when this module is imported as a library).
if (process.argv[1] && !process.argv.includes("--self-test") && canonPathSimple(dirname(process.argv[1])) === canonPathSimple(dirname(fileURLToPath(import.meta.url)))) {
  installCliErrorContract();
}

export function isDirectCliEntry(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const direct = canonPathSimple(argv1) === canonPathSimple(fileURLToPath(metaUrl));
  // Every CLI enters through here. Piped stdout/stderr are asynchronous on macOS, so process.exit() right after a
  // large write cut the output at 8 KiB (seen in CI, Node 20). Blocking pipes make every write complete first.
  if (direct) for (const s of [process.stdout, process.stderr]) s?._handle?.setBlocking?.(true);
  return direct;
}

export function exitAfterStdoutFlush(code = 0) {
  const exitCode = Number.isInteger(code) ? code : code ? 1 : 0;
  process.exitCode = exitCode;
  if (!process.stdout || process.stdout.destroyed || !process.stdout.writable) {
    process.exit(exitCode);
    return;
  }
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    process.exit(exitCode);
  };
  process.stdout.once("error", finish);
  process.stdout.write("", finish);
}

function assertWritableOutputTarget(targetPath, kind, label = "--out", opts = {}) {
  const raw = String(targetPath ?? "");
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Parameter '${label}' must be a non-empty path.`);
  }
  if (String(label || "").startsWith("--") && (trimmed.startsWith("--") || trimmed === "-h")) {
    throw new Error(`Invalid value '${raw}' for '${label}' (looks like a CLI flag; provide an explicit path instead).`);
  }
  const absOut = resolve(raw);
  let lst = null;
  try {
    lst = lstatSync(absOut);
  } catch (err) {
    if (err?.code === "ENOTDIR") {
      throw new Error(`Output path '${label}' parent is not a directory: ${dirname(absOut)}`);
    }
    if (err?.code !== "ENOENT") throw err;
  }
  if (lst?.isSymbolicLink()) {
    throw new Error(`Refusing symlinked output path '${label}': ${absOut}`);
  }
  if (lst) {
    if (kind === "dir" && !lst.isDirectory()) {
      throw new Error(`Output path '${label}' is not a directory: ${absOut}`);
    }
    if (kind === "file" && lst.isDirectory()) {
      throw new Error(`Output path '${label}' is a directory: ${absOut}`);
    }
  } else {
    let anc = dirname(absOut);
    while (true) {
      let aLst = null;
      try {
        aLst = lstatSync(anc);
      } catch (err) {
        if (err?.code === "ENOTDIR") {
          throw new Error(`Output path '${label}' parent is not a directory: ${dirname(anc)}`);
        }
        if (err?.code !== "ENOENT") throw err;
      }
      if (aLst) {
        if ((aLst.isSymbolicLink() && (!existsSync(anc) || !statSync(anc).isDirectory())) || (!aLst.isSymbolicLink() && !aLst.isDirectory())) {
          throw new Error(`Output path '${label}' parent is not a valid directory: ${anc}`);
        }
        break;
      }
      const p = dirname(anc);
      if (p === anc) break;
      anc = p;
    }
  }
  if (opts.rootDir) {
    const absRoot = resolve(opts.rootDir);
    const realRoot = canonPathSimple(absRoot);
    const ci = process.platform === "darwin" || process.platform === "win32";
    const normCmp = (p) => (ci ? p.toLowerCase() : p);
    const isLexWithin = (baseDir, candPath) => {
      const rel = relative(normCmp(baseDir), normCmp(candPath));
      return !rel || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
    };
    let touchesRoot = isLexWithin(absRoot, absOut) || isLexWithin(realRoot, absOut);
    if (!touchesRoot) {
      let cur = absOut;
      while (true) {
        const cp = canonPathSimple(cur);
        if (isLexWithin(realRoot, cp) || isLexWithin(absRoot, cp)) {
          touchesRoot = true;
          break;
        }
        const par = dirname(cur);
        if (par === cur) break;
        cur = par;
      }
    }
    if (touchesRoot) {
      assertPathWithinRoot(opts.rootDir, absOut, label, { allowEqual: kind === "dir" && Boolean(opts.allowEqualRoot) });
    }
  }
  return absOut;
}

export function assertWritableOutputFile(targetPath, label = "--out", opts = {}) {
  return assertWritableOutputTarget(targetPath, "file", label, opts);
}

export function assertWritableOutputDir(targetPath, label = "--out", opts = {}) {
  return assertWritableOutputTarget(targetPath, "dir", label, opts);
}

export function unwrapStaticJsPropKey(rawKey, findBalFn = null) {
  const k = String(rawKey || "").trim();
  if (!k) return "";
  const bal = findBalFn || ((str, oi, oc, cc) => findBalancedDelimEndSimple(str, oi, oc, cc, false));
  const trimKeyWsAndComments = (s) => {
    const st = skipJsWsAndComments(s, 0);
    if (st >= s.length) return "";
    const en = skipWsAndJsCommentsBack(s, s.length - 1, st, false);
    return en >= st ? s.slice(st, en + 1) : "";
  };
  if (k.startsWith("[") && bal(k, 0, "[", "]") === k.length - 1) {
    let innerKey = trimKeyWsAndComments(k.slice(1, -1));
    while (innerKey) {
      const cut = stripTrailingTsCastEnd(innerKey, 0, innerKey.length, bal);
      if (cut !== innerKey.length) {
        innerKey = trimKeyWsAndComments(innerKey.slice(0, cut));
        continue;
      }
      if (innerKey.startsWith("(") && bal(innerKey, 0, "(", ")") === innerKey.length - 1) {
        innerKey = trimKeyWsAndComments(innerKey.slice(1, -1));
        continue;
      }
      break;
    }
    const staticStrM = /^(?:"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'|`((?:\\.|[^`\\$]|\$(?!\{))*)`)$/.exec(innerKey);
    if (staticStrM) {
      return (staticStrM[1] ?? staticStrM[2] ?? staticStrM[3] ?? "").replace(/\\(.)/g, "$1");
    }
    return k;
  }
  const litM = /^(?:"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)')$/.exec(k);
  if (litM) {
    return (litM[1] ?? litM[2] ?? "").replace(/\\(.)/g, "$1");
  }
  return k;
}

export function stripTrailingTsCastEnd(str, start, end, findBalFn = null) {
  let l = start;
  let r = end;
  while (l < r && /\s/.test(str[l])) l++;
  while (r > l && /\s/.test(str[r - 1])) r--;
  if (l >= r) return r;
  const findCloseBrace = (idx) =>
    findBalFn ? findBalFn(str, idx, "{", "}") : findBalancedDelimEndSimple(str, idx, "{", "}");
  const skipWsAndCommentsTo = (pos) => {
    let pt = pos;
    while (pt < r) {
      if (/\s/.test(str[pt])) {
        pt++;
        continue;
      }
      if (str[pt] === "/" && pt + 1 < r && str[pt + 1] === "/") {
        const nl = str.indexOf("\n", pt + 2);
        pt = nl === -1 || nl >= r ? r : nl + 1;
        continue;
      }
      if (str[pt] === "/" && pt + 1 < r && str[pt + 1] === "*") {
        const ce = str.indexOf("*/", pt + 2);
        pt = ce === -1 || ce + 2 > r ? r : ce + 2;
        continue;
      }
      break;
    }
    return pt;
  };
  const skipBalancedGenericTypeArgs = (ltIdx) => {
    if (str[ltIdx] !== "<") return -1;
    let gq = null;
    let gAngle = 1;
    let gp = 0;
    let gb = 0;
    let gbr = 0;
    let gk = ltIdx + 1;
    while (gk < r && gAngle > 0) {
      const gc = str[gk];
      if (gq) {
        if (gc === "\\" && gk + 1 < r) {
          gk += quotedEscLen(str, gk, r);
          continue;
        }
        if (gq === "`" && gc === "$" && gk + 1 < r && str[gk + 1] === "{") {
          const gse = findCloseBrace(gk + 1);
          if (gse === -1 || gse >= r) return -1;
          gk = gse + 1;
          continue;
        }
        if (gc === gq || (gq !== "`" && gc === "\n")) gq = null;
        gk++;
        continue;
      }
      if (gc === "/" && gk + 1 < r && str[gk + 1] === "/") {
        const nl = str.indexOf("\n", gk + 2);
        if (nl === -1 || nl >= r) return -1;
        gk = nl + 1;
        continue;
      }
      if (gc === "/" && gk + 1 < r && str[gk + 1] === "*") {
        const ce = str.indexOf("*/", gk + 2);
        if (ce === -1 || ce + 2 > r) return -1;
        gk = ce + 2;
        continue;
      }
      if (gc === '"' || gc === "'" || gc === "`") gq = gc;
      else if (gc === "(") gp++;
      else if (gc === ")") gp = Math.max(0, gp - 1);
      else if (gc === "[") gb++;
      else if (gc === "]") gb = Math.max(0, gb - 1);
      else if (gc === "{") gbr++;
      else if (gc === "}") gbr = Math.max(0, gbr - 1);
      else if (gc === "<") gAngle++;
      else if (gc === ">" && str[gk - 1] !== "=") {
        gAngle--;
        if (gAngle === 0) {
          gk++;
          break;
        }
      } else if (gc === ";" && gAngle === 1 && gp === 0 && gb === 0 && gbr === 0) {
        return -1;
      }
      gk++;
    }
    if (gAngle !== 0) return -1;
    const afterG = skipWsAndCommentsTo(gk);
    if (afterG >= r) return gk;
    const nextCh = str[afterG];
    if (nextCh === "[" || nextCh === "|" || nextCh === "&" || nextCh === ".") return gk;
    if (str.startsWith("=>", afterG)) return gk;
    if (/^(?:as|satisfies|extends)(?=$|[\s/[({`"'])/.test(str.slice(afterG, Math.min(r, afterG + 12)))) return gk;
    return -1;
  };
  let p = 0;
  let b = 0;
  let br = 0;
  let q = null;
  let lastSig = "";
  let firstCastPos = -1;
  let hasOuterSwitch = false;
  const parenStack = [];
  for (let k = l; k < r; k++) {
    const c = str[k];
    if (q) {
      if (c === "\\" && k + 1 < r) {
        k += quotedEscLen(str, k, r) - 1;
        continue;
      }
      if (q === "`" && c === "$" && k + 1 < r && str[k + 1] === "{") {
        const se = findCloseBrace(k + 1);
        if (se === -1 || se >= r) break;
        k = se;
        lastSig = "}";
        continue;
      }
      if (c === q || (q !== "`" && c === "\n")) {
        q = null;
        lastSig = c;
      }
      continue;
    }
    if (c === "/" && k + 1 < r && str[k + 1] === "/") {
      const nl = str.indexOf("\n", k + 2);
      k = nl === -1 || nl >= r ? r - 1 : nl;
      continue;
    }
    if (c === "/" && k + 1 < r && str[k + 1] === "*") {
      const ce = str.indexOf("*/", k + 2);
      k = ce === -1 || ce + 2 > r ? r - 1 : ce + 1;
      continue;
    }
    const reEnd = skipJsRegexInExpr(str, k, lastSig, l);
    if (reEnd !== -1 && reEnd <= r) {
      k = reEnd - 1;
      lastSig = "/";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      q = c;
      continue;
    }
    if (c === "(") {
      parenStack.push(isCtrlParenAt(str, k, l, true));
      p++;
      lastSig = "(";
    } else if (c === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      p = Math.max(0, p - 1);
    } else if (c === "[") {
      b++;
      lastSig = "[";
    } else if (c === "]") {
      b = Math.max(0, b - 1);
      lastSig = "]";
    } else if (c === "{") {
      br++;
      lastSig = "{";
    } else if (c === "}") {
      br = Math.max(0, br - 1);
      lastSig = "}";
    } else if (p === 0 && b === 0 && br === 0) {
      if (
        (c === "?" && str[k + 1] !== "." && str[k + 1] !== "?") ||
        (c === "&" && str[k + 1] === "&") ||
        (c === "|" && str[k + 1] === "|") ||
        (c === "?" && str[k + 1] === "?")
      ) {
        hasOuterSwitch = true;
        break;
      }
      if (firstCastPos !== -1) {
        if (c === "=" && k + 1 < r && str[k + 1] === ">") {
          lastSig = "=>";
          k++;
          continue;
        }
        if (c === "<") {
          if (str[k + 1] !== "=" && str[k + 1] !== "<" && lastSig === "id") {
            const gEnd = skipBalancedGenericTypeArgs(k);
            if (gEnd !== -1) {
              k = gEnd - 1;
              lastSig = ">";
              continue;
            }
          }
          hasOuterSwitch = true;
          break;
        }
        if (c === ">") {
          hasOuterSwitch = true;
          break;
        }
        if (
          c === "+" ||
          c === "*" ||
          c === "/" ||
          c === "%" ||
          c === "^" ||
          c === "," ||
          c === ";" ||
          c === "=" ||
          (c === "!" && str[k + 1] === "=")
        ) {
          hasOuterSwitch = true;
          break;
        }
        if (c === "-") {
          const afterDash = skipWsAndCommentsTo(k + 1);
          const isNegNumType =
            str[k + 1] !== "-" &&
            str[k + 1] !== "=" &&
            (lastSig === "castKw" || lastSig === "|" || lastSig === "&" || lastSig === "=>") &&
            afterDash < r &&
            /[0-9]/.test(str[afterDash]);
          if (!isNegNumType) {
            hasOuterSwitch = true;
            break;
          }
          lastSig = "-";
          continue;
        }
        if (/[A-Za-z0-9_$]/.test(c)) {
          let wEnd = k + 1;
          while (wEnd < r && /[A-Za-z0-9_$]/.test(str[wEnd])) wEnd++;
          const w = str.slice(k, wEnd);
          if (lastSig !== "." && /^(?:in|instanceof)$/.test(w)) {
            hasOuterSwitch = true;
            break;
          }
          lastSig = lastSig !== "." && /^(?:as|satisfies)$/.test(w) ? "castKw" : "id";
          k = wEnd - 1;
          continue;
        }
      } else {
        if (
          lastSig &&
          lastSig !== "." &&
          (c === "a" || c === "s") &&
          (k === l || !/[A-Za-z0-9_$]/.test(str[k - 1]))
        ) {
          const kwMatch = /^(?:as|satisfies)(?=\s|\/[/*])/.exec(str.slice(k, Math.min(r, k + 12)));
          if (kwMatch) {
            firstCastPos = k;
            k += kwMatch[0].length - 1;
            lastSig = "castKw";
            continue;
          }
        }
        if (/[A-Za-z0-9_$]/.test(c)) {
          let wEnd = k + 1;
          while (wEnd < r && /[A-Za-z0-9_$]/.test(str[wEnd])) wEnd++;
          lastSig = "id";
          k = wEnd - 1;
          continue;
        }
      }
      if (!/\s/.test(c)) lastSig = c;
    } else if (!/\s/.test(c)) {
      lastSig = c;
    }
  }
  if (hasOuterSwitch) return r;
  if (firstCastPos !== -1) {
    const cut = skipWsAndJsCommentsBack(str, firstCastPos - 1, l, false) + 1;
    if (cut > l) return cut;
  }
  if (r > l + 1 && str[r - 1] === "!") {
    let b = skipWsAndBlockCommentsBack(str, r - 2, l, false, true);
    while (b >= l && str[b] === "!") {
      b = skipWsAndBlockCommentsBack(str, b - 1, l, false, true);
    }
    if (
      b >= l &&
      str[b] !== "=" &&
      (str[b] === ")" ||
        str[b] === "}" ||
        str[b] === "]" ||
        (str[b] === "/" && !(b > l && str[b - 1] === "/")) ||
        /[A-Za-z0-9_$'"`]/.test(str[b]))
    ) {
      return b + 1;
    }
  }
  return r;
}

function skipJsWsAndComments(str, pos, limit = str.length) {
  let p = pos;
  while (p < limit) {
    if (/\s/.test(str[p])) {
      p++;
      continue;
    }
    if (str[p] === "/" && p + 1 < limit && str[p + 1] === "/") {
      const nl = str.indexOf("\n", p + 2);
      p = nl === -1 || nl >= limit ? limit : nl + 1;
      continue;
    }
    if (str[p] === "/" && p + 1 < limit && str[p + 1] === "*") {
      const ce = str.indexOf("*/", p + 2);
      p = ce === -1 || ce + 2 > limit ? limit : ce + 2;
      continue;
    }
    break;
  }
  return p;
}

function classifyAfterReturnType(str, startAfterRp) {
  let k = skipJsWsAndComments(str, startAfterRp);
  if (str[k] !== ":") return null;
  k++;
  const typeStart = k;
  let paren = 0;
  let brack = 0;
  let brace = 0;
  let angle = 0;
  let q = null;
  const limit = Math.min(str.length, k + 512);
  while (k < limit) {
    const ch = str[k];
    if (q) {
      if (ch === "\\" && k + 1 < limit) {
        k += quotedEscLen(str, k, limit);
        continue;
      }
      if (ch === q || (q !== "`" && ch === "\n")) q = null;
      k++;
      continue;
    }
    if (ch === "/" && str[k + 1] === "/") {
      const nl = str.indexOf("\n", k + 2);
      k = nl === -1 ? limit : nl + 1;
      continue;
    }
    if (ch === "/" && str[k + 1] === "*") {
      const ce = str.indexOf("*/", k + 2);
      k = ce === -1 ? limit : ce + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") q = ch;
    else if (ch === "(") paren++;
    else if (ch === ")") {
      if (paren === 0) return null;
      paren--;
    } else if (ch === "[") brack++;
    else if (ch === "]") brack = Math.max(0, brack - 1);
    else if (ch === "{") brace++;
    else if (ch === "}") {
      if (brace === 0) {
        if (paren === 0 && brack === 0 && angle === 0 && str.slice(typeStart, k).trim().length > 0) return "call-sig";
        return null;
      }
      brace--;
    } else if (ch === "<") {
      if (paren === 0 && brack === 0 && brace === 0 && str[k + 1] === "/") return null;
      angle++;
    } else if (ch === ">" && str[k - 1] !== "=") {
      angle = Math.max(0, angle - 1);
    } else if (paren === 0 && brack === 0 && brace === 0 && angle === 0) {
      if (ch === "=" && str[k + 1] === ">") return "arrow";
      if ((ch === ";" || ch === ",") && str.slice(typeStart, k).trim().length > 0) return "call-sig";
    }
    k++;
  }
  return null;
}

function hasArrowAfterReturnType(str, startAfterRp) {
  return classifyAfterReturnType(str, startAfterRp) === "arrow";
}

function parseMarkupOpenTagCore(s, ltIdx, allowGenerics = true, allowUnquotedAttr = !allowGenerics, fullCtx = null) {
  // Every way back into this function from itself goes through a call that hands `nestDepth` on (see MAX_MARKUP_NEST_DEPTH).
  const nestDepth = fullCtx?.nestDepth || 0;
  if (nestDepth > MAX_MARKUP_NEST_DEPTH) throw tooDeeplyNestedError();
  if (s.startsWith("<>", ltIdx)) {
    return { start: ltIdx, end: ltIdx + 2, tag: "", rawTag: "", selfClosing: false, attrValueSpans: [], exprSpans: [] };
  }
  const om = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/><])/.exec(s.slice(ltIdx, ltIdx + 64));
  if (!om) return null;
  const rawTag = om[1];
  const tagLower = rawTag.toLowerCase();
  let j = ltIdx + 1 + rawTag.length;
  if (s[j] === "<") {
    if (!allowGenerics || (!/^[A-Z]/.test(rawTag) && !rawTag.includes("."))) return null;
    let gq = null;
    let gAngle = 1;
    let gParen = 0;
    let gBrack = 0;
    let gBrace = 0;
    let gk = j + 1;
    const gLimit = Math.min(s.length, gk + 1200);
    while (gk < gLimit && gAngle > 0) {
      const gc = s[gk];
      if (gq) {
        if (gc === "\\" && gk + 1 < gLimit) {
          gk += quotedEscLen(s, gk, gLimit);
          continue;
        }
        if (gc === gq || (gq !== "`" && gc === "\n")) gq = null;
        gk++;
        continue;
      }
      if (gc === "/" && s[gk + 1] === "*") {
        const ce = s.indexOf("*/", gk + 2);
        if (ce === -1) return null;
        gk = ce + 2;
        continue;
      }
      if (gc === "/" && s[gk + 1] === "/") {
        const nl = s.indexOf("\n", gk + 2);
        if (nl === -1) return null;
        gk = nl + 1;
        continue;
      }
      if (gc === '"' || gc === "'" || gc === "`") gq = gc;
      else if (gc === "(") gParen++;
      else if (gc === ")") gParen = Math.max(0, gParen - 1);
      else if (gc === "[") gBrack++;
      else if (gc === "]") gBrack = Math.max(0, gBrack - 1);
      else if (gc === "{") gBrace++;
      else if (gc === "}") gBrace = Math.max(0, gBrace - 1);
      else if (gParen === 0 && gBrack === 0 && gBrace === 0) {
        if (gc === "<") gAngle++;
        else if (gc === ">" && s[gk - 1] !== "=") {
          gAngle--;
          if (gAngle === 0) {
            gk++;
            break;
          }
        } else if (gc === ";") {
          return null;
        }
      }
      gk++;
    }
    if (gAngle !== 0 || gk >= s.length || !/[\s/>]/.test(s[gk])) return null;
    j = gk;
  }
  const attrStart = j;
  let afterTagNameIdx = j;
  if (!allowUnquotedAttr) {
    afterTagNameIdx = skipJsWsAndComments(s, j);
  } else {
    while (afterTagNameIdx < s.length && /\s/.test(s[afterTagNameIdx])) afterTagNameIdx++;
  }
  if (s[afterTagNameIdx] === "=") return null;
  let q = null;
  let qInBracket = false;
  let qStart = -1;
  let awaitingAttrVal = false;
  let inUnquotedAttrVal = false;
  let unquotedStart = -1;
  let nonExpr = "";
  let lastSigTagChar = "";
  let hasExtendsTypeArg = false;
  const attrValueSpans = [];
  const exprSpans = [];
  let brack = 0;
  while (j < s.length) {
    const c = s[j];
    if (q) {
      if (qInBracket && c === "\\" && j + 1 < s.length) {
        j += 2;
        continue;
      }
      if (c === q) {
        if (qStart !== -1) attrValueSpans.push([qStart, j + 1]);
        lastSigTagChar = q;
        q = null;
        qInBracket = false;
        qStart = -1;
        awaitingAttrVal = false;
        inUnquotedAttrVal = false;
      }
      j++;
      continue;
    }
    const inSfcBracket = brack > 0;
    if (c === "\n" && inSfcBracket) return null;
    if (allowGenerics && !allowUnquotedAttr && !inSfcBracket && !inUnquotedAttrVal && !awaitingAttrVal) {
      if (c === "/" && s[j + 1] === "*") {
        const ce = s.indexOf("*/", j + 2);
        if (ce === -1) return null;
        nonExpr += " ";
        j = ce + 2;
        continue;
      }
      if (c === "/" && s[j + 1] === "/") {
        const nl = s.indexOf("\n", j + 2);
        if (nl === -1) return null;
        nonExpr += "\n";
        j = nl + 1;
        continue;
      }
    }
    if (c === '"' || c === "'") {
      if (inUnquotedAttrVal || (!inSfcBracket && !/=\s*$/.test(nonExpr))) return null;
      awaitingAttrVal = false;
      q = c;
      qInBracket = inSfcBracket;
      qStart = inSfcBracket ? -1 : j;
      nonExpr += " ";
      j++;
      continue;
    }
    if (c === "{") {
      awaitingAttrVal = false;
      if (inUnquotedAttrVal && unquotedStart !== -1) attrValueSpans.push([unquotedStart, j]);
      inUnquotedAttrVal = false;
      unquotedStart = -1;
      const be = findBalancedDelimEndSimple(s, j, "{", "}", allowGenerics, false, false, nestDepth);
      if (be === -1) return null;
      if (!inSfcBracket) {
        if (/(?:^|\s)extends\s+$/.test(nonExpr)) hasExtendsTypeArg = true;
        exprSpans.push({ start: j, end: be + 1, innerStart: j + 1, innerEnd: be });
      }
      nonExpr += " ";
      lastSigTagChar = "}";
      j = be + 1;
      continue;
    }
    if (!inSfcBracket && inUnquotedAttrVal) {
      if (/\s/.test(c)) {
        if (unquotedStart !== -1) attrValueSpans.push([unquotedStart, j]);
        inUnquotedAttrVal = false;
        unquotedStart = -1;
        nonExpr += c;
        j++;
        continue;
      }
      if (c === "<" || c === "`") return null;
      if (c !== ">") {
        nonExpr += c;
        lastSigTagChar = c;
        j++;
        continue;
      }
      if (unquotedStart !== -1) attrValueSpans.push([unquotedStart, j]);
      inUnquotedAttrVal = false;
      unquotedStart = -1;
    }
    if (!inSfcBracket && awaitingAttrVal) {
      if (/\s/.test(c)) {
        nonExpr += c;
        j++;
        continue;
      }
      if (c === "<" || c === ";" || c === "`") return null;
      if (c === ">") {
        awaitingAttrVal = false;
      } else {
        awaitingAttrVal = false;
        inUnquotedAttrVal = true;
        unquotedStart = j;
        nonExpr += c;
        lastSigTagChar = c;
        j++;
        continue;
      }
    }
    if (c === "[" && canOpenTagDirectiveBracket(allowGenerics, brack, nonExpr)) {
      brack++;
      nonExpr += c;
      lastSigTagChar = c;
      j++;
      continue;
    }
    if (c === "]" && brack > 0) {
      brack--;
      nonExpr += c;
      lastSigTagChar = c;
      j++;
      continue;
    }
    if (c === "<" || c === ";") return null;
    if (c === "`" && !inSfcBracket) return null;
    if (!inSfcBracket && (c === "," || c === "&" || c === "?" || c === "(" || c === ")" || c === "[")) return null;
    const isSvelteModifierPipe =
      c === "|" &&
      s[j + 1] !== "|" &&
      /(?:^|\s)[A-Za-z][A-Za-z0-9_-]*:(?:--)?[A-Za-z0-9_-]+(?:\|[A-Za-z0-9_-]+)*$/.test(nonExpr.slice(-96)) &&
      /^[A-Za-z0-9_-]+(?:\s*(?:=|\/?>|\s)|\|)/.test(s.slice(j + 1, j + 48));
    if (c === "|" && !inSfcBracket && !isSvelteModifierPipe) return null;
    if (!inSfcBracket && c === "=" && s[j + 1] === ">") return null;
    if (
      !inSfcBracket &&
      allowUnquotedAttr &&
      c === "=" &&
      /[A-Za-z0-9_:-]\s*$/.test(nonExpr) &&
      s[j + 1] !== "=" &&
      s[j + 1] !== ">"
    ) {
      awaitingAttrVal = true;
    }
    if (c === ">" && !inSfcBracket) {
      if (hasExtendsTypeArg || /(?:^|\s)extends\s+(?![=/>\s])/.test(nonExpr)) return null;
      const trimNonExpr = nonExpr.trim();
      const isTsModifierGeneric =
        allowGenerics &&
        ((rawTag === "const" && /^[A-Za-z_$][\w$]*(?:\s*=\s*[^="'`<>/]*)?$/.test(trimNonExpr)) ||
          (rawTag === "in" && /^(?:out\s+)?[A-Za-z_$][\w$]*(?:\s*=\s*[^="'`<>/]*)?$/.test(trimNonExpr)) ||
          (rawTag === "out" && /^[A-Za-z_$][\w$]*(?:\s*=\s*[^="'`<>/]*)?$/.test(trimNonExpr)));
      if (!allowUnquotedAttr && (trimNonExpr === "" || isTsModifierGeneric)) {
        const isSelf = lastSigTagChar === "/";
        const disambSrc = fullCtx?.fullSrc ?? s;
        const disambLt = fullCtx?.fullSrc ? fullCtx.fullOffset + ltIdx : ltIdx;
        const disambGt = fullCtx?.fullSrc ? fullCtx.fullOffset + j : j;
        const minLookback = Math.max(fullCtx?.minOffset ?? 0, disambLt - 4096);
        let preCtx;
        if (fullCtx?.preChars) {
          const pc = fullCtx.preChars;
          let prevEnd = disambLt - 1;
          while (prevEnd >= minLookback && /\s/.test(pc[prevEnd])) prevEnd--;
          const rawGap = pc.slice(prevEnd + 1, disambLt).join("");
          const tail = prevEnd >= minLookback ? pc.slice(Math.max(minLookback, prevEnd - 31), prevEnd + 1).join("") : "";
          preCtx = tail + (/\r?\n/.test(rawGap) ? "\n" : rawGap.length > 0 ? " " : "");
        } else if (fullCtx?.fullSrc) {
          const prevEnd = skipWsAndJsCommentsBack(disambSrc, disambLt - 1, fullCtx?.minOffset ?? 0, allowGenerics);
          const rawGap = disambSrc.slice(prevEnd + 1, disambLt);
          const tail = prevEnd >= minLookback ? disambSrc.slice(Math.max(minLookback, prevEnd - 31), prevEnd + 1) : "";
          preCtx = tail + (/\r?\n/.test(rawGap) ? "\n" : rawGap.length > 0 ? " " : "");
        } else if (fullCtx?.preCtx !== undefined) {
          const pc = fullCtx.preCtx;
          const prevEnd = skipWsAndJsCommentsBack(pc, pc.length - 1, 0, allowGenerics);
          const rawGap = pc.slice(prevEnd + 1);
          preCtx = pc.slice(0, prevEnd + 1) + (/\r?\n/.test(rawGap) ? "\n" : rawGap.length > 0 ? " " : "");
        } else {
          const prevEnd = skipWsAndJsCommentsBack(s, ltIdx - 1, fullCtx?.minOffset ?? 0, allowGenerics);
          const rawGap = s.slice(prevEnd + 1, ltIdx);
          const tail = prevEnd >= minLookback ? s.slice(Math.max(minLookback, prevEnd - 31), prevEnd + 1) : "";
          preCtx = tail + (/\r?\n/.test(rawGap) ? "\n" : rawGap.length > 0 ? " " : "");
        }
        const afterGt = skipJsWsAndComments(disambSrc, disambGt + 1);
        if (!isSelf && disambSrc[afterGt] === "(") {
          const rpEnd = findBalancedDelimEndSimple(disambSrc, afterGt, "(", ")");
          if (rpEnd !== -1) {
            const afterRpIdx = skipJsWsAndComments(disambSrc, rpEnd + 1);
            const isArrowAfter = disambSrc.startsWith("=>", afterRpIdx);
            const isColonAfter = disambSrc[afterRpIdx] === ":";
            const isBraceAfter = disambSrc[afterRpIdx] === "{";
            const paramInner = disambSrc.slice(afterGt + 1, rpEnd).trim();
            const safeTag = rawTag.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
            const closeTagRe = new RegExp("</" + safeTag + "\\s*>", "i");
            const hasCloseTag = closeTagRe.test(disambSrc.slice(rpEnd + 1));
            if (!hasCloseTag && /(?:^|\b(?:new|await|return)|[A-Za-z0-9_$.])\s*$/.test(preCtx)) {
              return null;
            }
            const isAsyncGeneric = /\basync\s*$/.test(preCtx);
            const isCallSigPreCtx = /(?:^|[{;,]|(?:\bnew))\s*$/.test(preCtx);
            let closeInSameScopeCache = null;
            const hasCloseTagInSameScope = () => {
              if (closeInSameScopeCache !== null) return closeInSameScopeCache;
              if (fullCtx?.inCloseScan || !hasCloseTag) return (closeInSameScopeCache = false);
              const tagStack = [tagLower];
              let kD = 0;
              let sq = null;
              let lastSig = ")";
              const pStack = [];
              for (let si = rpEnd + 1; si < disambSrc.length; si++) {
                const sc = disambSrc[si];
                if (sq) {
                  if (sc === "\\" && si + 1 < disambSrc.length) {
                    si += quotedEscLen(disambSrc, si, disambSrc.length) - 1;
                    continue;
                  }
                  if (sq === "`" && sc === "$" && disambSrc[si + 1] === "{") {
                    const bEnd = findBalancedDelimEndSimple(disambSrc, si + 1, "{", "}", true, false, false, nestDepth);
                    if (bEnd !== -1) {
                      si = bEnd;
                      continue;
                    }
                  }
                  if (sc === sq || (sq !== "`" && sc === "\n")) {
                    if (sc === sq) lastSig = sc;
                    sq = null;
                  }
                  continue;
                }
                const inChildTagProse = kD === 0 && tagStack.length > 1;
                const atOuterLevel = kD === 0 && tagStack.length === 1;
                if (!inChildTagProse) {
                  if (sc === "/" && disambSrc[si + 1] === "/") {
                    const nl = disambSrc.indexOf("\n", si + 2);
                    const lineTailEnd = nl === -1 ? disambSrc.length : nl;
                    if (atOuterLevel) {
                      if (si > rpEnd + 1 && disambSrc[si - 1] === ":") continue;
                      const tail = disambSrc.slice(si + 2, lineTailEnd);
                      const cm = closeTagRe.exec(tail);
                      if (cm) {
                        const afterClose = tail.slice(cm.index + cm[0].length);
                        const before = disambSrc.slice(rpEnd + 1, si);
                        const lineStartOfSi = disambSrc.lastIndexOf("\n", si) + 1;
                        const isStandaloneLineCmt = /^\s*$/.test(disambSrc.slice(lineStartOfSi, si));
                        if (/^\s*[,;)\]}<]/.test(afterClose) || (!before.includes(";") && !isStandaloneLineCmt)) {
                          continue;
                        }
                      }
                    }
                    si = nl === -1 ? disambSrc.length : nl;
                    continue;
                  }
                  if (sc === "/" && disambSrc[si + 1] === "*") {
                    const ce = disambSrc.indexOf("*/", si + 2);
                    if (atOuterLevel) {
                      if (ce !== -1) {
                        const insideCmt = disambSrc.slice(si + 2, ce);
                        const cm = closeTagRe.exec(insideCmt);
                        const afterClose = cm ? insideCmt.slice(cm.index + cm[0].length) : "";
                        const afterEndCh = ce + 2 < disambSrc.length ? disambSrc[ce + 2] : "";
                        const crossesOut =
                          Boolean(cm) &&
                          (/^\s*[,;)\]}<]/.test(afterClose) || afterEndCh === '"' || afterEndCh === "'" || afterEndCh === "`");
                        if (!crossesOut) {
                          si = ce + 1;
                        }
                      }
                      continue;
                    }
                    si = ce === -1 ? disambSrc.length : ce + 1;
                    continue;
                  }
                  if (sc === "/") {
                    const rxEnd = skipJsRegexInExpr(disambSrc, si, lastSig, rpEnd + 1, true, true);
                    if (rxEnd !== -1) {
                      const rxBody = disambSrc.slice(si + 1, rxEnd);
                      if (!atOuterLevel || !closeTagRe.test(rxBody)) {
                        lastSig = "/";
                        si = rxEnd - 1;
                        continue;
                      }
                    }
                  }
                  if (sc === '"' || sc === "`" || (sc === "'" && (si === 0 || !/[A-Za-z0-9_]/.test(disambSrc[si - 1])))) {
                    if (atOuterLevel) {
                      const quoteCrossesCloseTag = (quoteChar, closeIdx) => {
                        const insideStr = disambSrc.slice(si + 1, closeIdx);
                        const cm = closeTagRe.exec(insideStr);
                        if (!cm) return false;
                        const afterCloseInStr = insideStr.slice(cm.index + cm[0].length);
                        const afterCh = closeIdx + 1 < disambSrc.length ? disambSrc[closeIdx + 1] : "";
                        if (/[A-Za-z0-9_$"'`\\]/.test(afterCh) || /^\s*[,;)\]}<]/.test(afterCloseInStr)) return true;
                        if (quoteChar !== "`") {
                          let remQuotes = 0;
                          for (let rk = closeIdx + 1; rk < disambSrc.length && disambSrc[rk] !== "\n"; rk++) {
                            if (disambSrc[rk] === "\\" && rk + 1 < disambSrc.length) {
                              rk += quotedEscLen(disambSrc, rk, disambSrc.length) - 1;
                              continue;
                            }
                            if (remQuotes % 2 === 0 && disambSrc[rk] === "/" && disambSrc[rk + 1] === "/") break;
                            if (disambSrc[rk] === quoteChar) remQuotes++;
                          }
                          if (remQuotes % 2 === 1) return true;
                        }
                        return false;
                      };
                      if (sc === "`") {
                        let hasCloseBt = false;
                        let closeBtIdx = -1;
                        let qk = si + 1;
                        while (qk < disambSrc.length) {
                          if (disambSrc[qk] === "\\" && qk + 1 < disambSrc.length) {
                            qk += quotedEscLen(disambSrc, qk, disambSrc.length);
                            continue;
                          }
                          if (disambSrc[qk] === "$" && disambSrc[qk + 1] === "{") {
                            const btExprEnd = findBalancedDelimEndSimple(disambSrc, qk + 1, "{", "}", true, false, false, nestDepth);
                            if (btExprEnd === -1) break;
                            qk = btExprEnd + 1;
                            continue;
                          }
                          if (disambSrc[qk] === "`") {
                            hasCloseBt = true;
                            closeBtIdx = qk;
                            break;
                          }
                          qk++;
                        }
                        const minCtxOff = Math.max(fullCtx?.minOffset ?? 0, rpEnd + 1);
                        const btCanStart =
                          hasCloseBt &&
                          !quoteCrossesCloseTag("`", closeBtIdx) &&
                          canStartBacktickAfterJsContext(
                            disambSrc,
                            si,
                            disambSrc.slice(Math.max(minCtxOff, si - 128), si)
                          );
                        if (!btCanStart) continue;
                      } else if (sc === '"' || sc === "'") {
                        let hasCloseOnLine = false;
                        let closeQIdx = -1;
                        let qk = si + 1;
                        while (qk < disambSrc.length && disambSrc[qk] !== "\n") {
                          if (disambSrc[qk] === "\\" && qk + 1 < disambSrc.length) {
                            qk += quotedEscLen(disambSrc, qk, disambSrc.length);
                            continue;
                          }
                          if (disambSrc[qk] === sc) {
                            hasCloseOnLine = true;
                            closeQIdx = qk;
                            break;
                          }
                          qk++;
                        }
                        if (!hasCloseOnLine || quoteCrossesCloseTag(sc, closeQIdx)) continue;
                      }
                    }
                    lastSig = sc;
                    sq = sc;
                    continue;
                  }
                }
                if (kD === 0 && sc === "<") {
                  if (disambSrc.startsWith("</>", si) && tagStack[tagStack.length - 1] === "") {
                    tagStack.pop();
                    lastSig = ">";
                    si += 2;
                    continue;
                  }
                  const closeM = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)\s*>/.exec(disambSrc.slice(si, si + 96));
                  if (closeM && closeM[1].toLowerCase() === tagStack[tagStack.length - 1]) {
                    tagStack.pop();
                    if (tagStack.length === 0) return (closeInSameScopeCache = true);
                    lastSig = ">";
                    si += closeM[0].length - 1;
                    continue;
                  }
                  if (disambSrc.startsWith("<>", si) && disambSrc.indexOf("</>", si + 2) !== -1) {
                    tagStack.push("");
                    lastSig = ">";
                    si += 1;
                    continue;
                  }
                  if (si + 1 < disambSrc.length && /[A-Za-z]/.test(disambSrc[si + 1])) {
                    const innerOpen = parseMarkupOpenTagCore(disambSrc, si, true, false, {
                      fullSrc: disambSrc,
                      fullOffset: 0,
                      minOffset: Math.max(fullCtx?.minOffset ?? 0, rpEnd + 1),
                      inCloseScan: true,
                      nestDepth: nestDepth + 1,
                    });
                    if (innerOpen) {
                      const isTsTypeArg =
                        innerOpen.attrValueSpans.length === 0 &&
                        innerOpen.exprSpans.length === 0 &&
                        si > 0 &&
                        /[A-Za-z0-9_$.]/.test(disambSrc[si - 1]) &&
                        /^\s*[;,)\]|&.?=:]/.test(disambSrc.slice(innerOpen.end, innerOpen.end + 8));
                      if (!isTsTypeArg) {
                        if (!innerOpen.selfClosing) {
                          const innerSafe = innerOpen.rawTag.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
                          if (
                            innerOpen.tag === tagLower ||
                            new RegExp("</" + innerSafe + "\\s*>", "i").test(disambSrc.slice(innerOpen.end))
                          ) {
                            tagStack.push(innerOpen.tag);
                          }
                        }
                        lastSig = ">";
                        si = innerOpen.end - 1;
                        continue;
                      }
                    }
                  }
                }
                if (sc === "{") {
                  kD++;
                  lastSig = "{";
                } else if (sc === "}") {
                  if (kD === 0) return (closeInSameScopeCache = false);
                  kD--;
                  lastSig = "}";
                } else if (sc === "(") {
                  pStack.push(isCtrlParenAt(disambSrc, si, rpEnd + 1, true));
                  lastSig = "(";
                } else if (sc === ")") {
                  lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
                } else if (sc === "=" && disambSrc[si + 1] === ">") {
                  lastSig = "=>";
                  si++;
                } else if (!/\s/.test(sc)) {
                  lastSig = sc;
                }
              }
              return (closeInSameScopeCache = false);
            };
            if (
              /(?:^|[=:({[,;&|?]|=>|\b(?:default|return|export|type|interface|class|function|const|let|var|new|as|satisfies|async))\s*$/.test(
                preCtx
              )
            ) {
              const rtKind = isColonAfter ? classifyAfterReturnType(disambSrc, afterRpIdx) : null;
              if (
                (isArrowAfter && (!hasCloseTagInSameScope() || isAsyncGeneric)) ||
                (isColonAfter &&
                  ((rtKind === "arrow" && (!hasCloseTagInSameScope() || isAsyncGeneric)) ||
                    (rtKind === "call-sig" &&
                      isCallSigPreCtx &&
                      !hasCloseTagInSameScope() &&
                      (paramInner === "" ||
                        /^[A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*$/.test(paramInner) ||
                        /[:?=]|^\.\.\./.test(paramInner))) ||
                    ((!hasCloseTagInSameScope() || isAsyncGeneric) &&
                      (paramInner === "" || /[:?]|^\.\.\./.test(paramInner)))))
              ) {
                return null;
              }
            }
            const isMethodPreCtx =
              /(?:^|[{};,\]*]\s*|\b(?:async|static|public|private|protected|override|abstract|declare|export|default)\s+)$/.test(
                preCtx
              );
            const looksLikeGenericParamList =
              paramInner === "" ||
              /[:?=]|^\.\.\.|^[{[]/.test(paramInner) ||
              /^[A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*$/.test(paramInner);
            if (isBraceAfter && isMethodPreCtx && !hasCloseTagInSameScope() && (isAsyncGeneric || looksLikeGenericParamList)) {
              return null;
            }
          }
        } else if (!isSelf && isTsModifierGeneric && (disambSrc[afterGt] === "{" || /=/.test(trimNonExpr))) {
          const safeTag = rawTag.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
          if (!new RegExp("</" + safeTag + "\\s*>", "i").test(disambSrc.slice(disambGt + 1))) return null;
        }
      }
      return {
        start: ltIdx,
        end: j + 1,
        attrStart,
        tag: tagLower,
        rawTag,
        selfClosing: lastSigTagChar === "/",
        attrValueSpans,
        exprSpans,
      };
    }
    nonExpr += c;
    if (!/\s/.test(c)) lastSigTagChar = c;
    j++;
  }
  return null;
}

export function scanMarkupContexts(src, options = {}) {
  const s = String(src || "");
  const { fp, isAstroPath, isMarkupSfc, braceExprs, mustacheExprs, allowJsx: allowJsxDefault } =
    resolveMarkupSfcFlags(options);
  const openTags = [];
  const proseSpans = [];
  const jsStringSpans = [];
  const jsxChildBraceStarts = new Set();

  let jsRangeDepth = 0;
  const scanJsRange = (startIdx, endIdx, initSig = "", allowJsx = allowJsxDefault) => {
    if (++jsRangeDepth > MAX_MARKUP_NEST_DEPTH) throw tooDeeplyNestedError();
    const jsxStack = [];
    let i = startIdx;
    let lastSig = initSig;
    let proseStart = -1;
    const parenStack = [];
    const flushProse = (endPos) => {
      if (proseStart !== -1 && endPos > proseStart) {
        proseSpans.push([proseStart, endPos]);
      }
      proseStart = -1;
    };
    while (i < endIdx) {
      const ch = s[i];
      const next = i + 1 < endIdx ? s[i + 1] : "";
      if (jsxStack.length > 0) {
        if (ch === "<" && s.startsWith("<!--", i)) {
          flushProse(i);
          const endC = s.indexOf("-->", i + 4);
          i = endC === -1 || endC + 3 > endIdx ? endIdx : endC + 3;
          proseStart = i;
          continue;
        }
        if (ch === "{") {
          flushProse(i);
          const closeB = findBalancedDelimEndSimple(s, i, "{", "}", allowJsx, true);
          if (closeB !== -1 && closeB < endIdx) {
            jsxChildBraceStarts.add(i);
            scanJsRange(i + 1, closeB, "{", allowJsx);
            i = closeB + 1;
            proseStart = i;
            continue;
          }
          i++;
          proseStart = i;
          continue;
        }
        if (ch === "<" && next === "/") {
          const closeM = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(i, Math.min(endIdx, i + 80)));
          if (closeM) {
            flushProse(i);
            const cTag = (closeM[1] || "").toLowerCase();
            if (!cTag) jsxStack.pop();
            else {
              for (let k = jsxStack.length - 1; k >= 0; k--) {
                if (jsxStack[k] === cTag) {
                  jsxStack.length = k;
                  break;
                }
              }
            }
            i += closeM[0].length;
            if (jsxStack.length > 0) proseStart = i;
            else lastSig = ">";
            continue;
          }
        }
        if (ch === "<") {
          const tagObj = parseMarkupOpenTagCore(s, i, true, false, { fullSrc: s, fullOffset: 0, minOffset: startIdx });
          if (tagObj && tagObj.end <= endIdx) {
            flushProse(i);
            openTags.push(tagObj);
            for (const ex of tagObj.exprSpans) {
              scanJsRange(ex.innerStart, ex.innerEnd, "{", allowJsx);
            }
            const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagObj.tag);
            if (!tagObj.selfClosing && !isVoidHtml) {
              const jsRawCaseSens = allowJsx || braceExprs || mustacheExprs;
              if (isRawHtmlTag(tagObj, "script", jsRawCaseSens)) {
                const allowScriptJsx = /\blang\s*=\s*["'](?:jsx|tsx)["']/i.test(s.slice(tagObj.start, tagObj.end));
                const closeInfo = findScriptCloseRaw(s, tagObj.end, allowScriptJsx);
                const scrEnd = closeInfo && closeInfo.closeStart <= endIdx ? closeInfo.closeStart : endIdx;
                scanJsRange(tagObj.end, scrEnd, "", allowScriptJsx);
                i = closeInfo && closeInfo.closeEnd <= endIdx ? closeInfo.closeEnd : endIdx;
                if (jsxStack.length > 0) proseStart = i;
                continue;
              }
              if (isRawHtmlTag(tagObj, "style", jsRawCaseSens)) {
                const isScssTag = /\blang\s*=\s*["']s[ca]ss["']/i.test(s.slice(tagObj.start, tagObj.end));
                const closeInfo = findStyleCloseRaw(s, tagObj.end, isScssTag);
                i = closeInfo && closeInfo.closeEnd <= endIdx ? closeInfo.closeEnd : endIdx;
                if (jsxStack.length > 0) proseStart = i;
                continue;
              }
              jsxStack.push(tagObj.tag);
            }
            i = tagObj.end;
            if (jsxStack.length > 0) proseStart = i;
            continue;
          }
        }
        i++;
        continue;
      }

      if (ch === "/" && next === "*") {
        const ce = s.indexOf("*/", i + 2);
        i = ce === -1 || ce + 2 > endIdx ? endIdx : ce + 2;
        continue;
      }
      if (ch === "/" && next === "/") {
        const nl = s.indexOf("\n", i + 2);
        i = nl === -1 || nl + 1 > endIdx ? endIdx : nl + 1;
        continue;
      }
      const reEnd = skipJsRegexInExpr(s, i, lastSig, startIdx, true, allowJsx);
      if (reEnd !== -1 && reEnd <= endIdx) {
        i = reEnd;
        lastSig = "/";
        continue;
      }
      if (ch === '"' || ch === "'") {
        let k = i + 1;
        let closed = false;
        while (k < endIdx) {
          if (s[k] === "\\" && k + 1 < endIdx) {
            k += quotedEscLen(s, k, endIdx);
            continue;
          }
          if (s[k] === "\n") break;
          if (s[k] === ch) {
            closed = true;
            k++;
            break;
          }
          k++;
        }
        if (closed) {
          jsStringSpans.push([i, k]);
          lastSig = ch;
          i = k;
          continue;
        }
      }
      if (ch === "`" && canStartJsTemplateLiteral(s, i, s.slice(Math.max(startIdx, i - 4096), i), false, allowJsx)) {
        let tk = i + 1;
        let segS = i;
        while (tk < endIdx) {
          if (s[tk] === "\\" && tk + 1 < endIdx) {
            tk += 2;
            continue;
          }
          if (s[tk] === "$" && tk + 1 < endIdx && s[tk + 1] === "{") {
            const be = findBalancedDelimEndSimple(s, tk + 1, "{", "}", allowJsx);
            if (be === -1 || be >= endIdx) {
              tk = endIdx;
              break;
            }
            jsStringSpans.push([segS, tk]);
            scanJsRange(tk + 2, be, "{", allowJsx);
            tk = be + 1;
            segS = tk;
            continue;
          }
          if (s[tk] === "`") {
            tk++;
            jsStringSpans.push([segS, tk]);
            break;
          }
          tk++;
        }
        lastSig = "`";
        i = tk;
        continue;
      }
      if (allowJsx && ch === "<") {
        if (isJsxStartAllowedAt(s, i, lastSig, startIdx)) {
          const tagObj = parseMarkupOpenTagCore(s, i, allowJsx, false, { fullSrc: s, fullOffset: 0, minOffset: startIdx });
          if (tagObj && tagObj.end <= endIdx) {
            openTags.push(tagObj);
            for (const ex of tagObj.exprSpans) {
              scanJsRange(ex.innerStart, ex.innerEnd, "{", allowJsx);
            }
            const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagObj.tag);
            if (!tagObj.selfClosing && !isVoidHtml) {
              const jsRawCaseSens = allowJsx || braceExprs || mustacheExprs;
              if (isRawHtmlTag(tagObj, "script", jsRawCaseSens)) {
                const allowScriptJsx = /\blang\s*=\s*["'](?:jsx|tsx)["']/i.test(s.slice(tagObj.start, tagObj.end));
                const closeInfo = findScriptCloseRaw(s, tagObj.end, allowScriptJsx);
                const scrEnd = closeInfo && closeInfo.closeStart <= endIdx ? closeInfo.closeStart : endIdx;
                scanJsRange(tagObj.end, scrEnd, "", allowScriptJsx);
                i = closeInfo && closeInfo.closeEnd <= endIdx ? closeInfo.closeEnd : endIdx;
                lastSig = ">";
                continue;
              }
              if (isRawHtmlTag(tagObj, "style", jsRawCaseSens)) {
                const isScssTag = /\blang\s*=\s*["']s[ca]ss["']/i.test(s.slice(tagObj.start, tagObj.end));
                const closeInfo = findStyleCloseRaw(s, tagObj.end, isScssTag);
                i = closeInfo && closeInfo.closeEnd <= endIdx ? closeInfo.closeEnd : endIdx;
                lastSig = ">";
                continue;
              }
              jsxStack.push(tagObj.tag);
              proseStart = tagObj.end;
            } else {
              lastSig = ">";
            }
            i = tagObj.end;
            continue;
          }
        }
      }
      if (ch === "(") {
        parenStack.push(isCtrlParenAt(s, i, startIdx, allowJsx));
        lastSig = "(";
      } else if (ch === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      } else if (!/\s/.test(ch)) {
        lastSig = ch === ">" && i > startIdx && s[i - 1] === "=" ? "=>" : ch;
      }
      i++;
    }
    flushProse(endIdx);
    jsRangeDepth--;
  };

  if (isMarkupSfc) {
    let i = 0;
    let textStart = 0;
    const flushText = (endPos) => {
      if (textStart !== -1 && endPos > textStart) proseSpans.push([textStart, endPos]);
      textStart = -1;
    };
    if (isAstroPath || !fp) {
      const fmOpenM = /^(?:\uFEFF)?[ \t\r\n]*---(?=[ \t]*(?:\r?\n|$))/.exec(s);
      if (fmOpenM) {
        const afterOpenLine = s.indexOf("\n", fmOpenM[0].length);
        if (afterOpenLine !== -1) {
          const fmClose = findAstroFrontmatterEnd(s, afterOpenLine + 1);
          if (fmClose) {
            scanJsRange(afterOpenLine + 1, fmClose.lineEnd, "", false);
            i = fmClose.fenceEnd;
            textStart = i;
          }
        }
      }
    }
    while (i < s.length) {
      if (s.startsWith("<!--", i)) {
        flushText(i);
        const end = s.indexOf("-->", i + 4);
        i = end === -1 ? s.length : end + 3;
        textStart = i;
        continue;
      }
      if (mustacheExprs && s.startsWith("{{", i)) {
        const be = findBalancedDelimEndSimple(s, i, "{", "}", false, true);
        if (be !== -1) {
          flushText(i);
          const innerEnd = s[be - 1] === "}" ? be - 1 : be;
          scanJsRange(i + 2, innerEnd, "{", false);
          i = be + 1;
          textStart = i;
          continue;
        }
      }
      if (braceExprs && s[i] === "{") {
        const be = findBalancedDelimEndSimple(s, i, "{", "}", true, true);
        if (be !== -1) {
          flushText(i);
          jsxChildBraceStarts.add(i);
          scanJsRange(i + 1, be, "{", true);
          i = be + 1;
          textStart = i;
          continue;
        }
      }
      if (s[i] === "<") {
        if (s.startsWith("<!", i)) {
          const dm = /^<![A-Za-z][^>]*>/.exec(s.slice(i, i + 256));
          if (dm) {
            flushText(i);
            i += dm[0].length;
            textStart = i;
            continue;
          }
        }
        if (s[i + 1] === "/") {
          const cm = /^<\/[A-Za-z][A-Za-z0-9_.:-]*\s*>/.exec(s.slice(i, i + 80));
          if (cm) {
            flushText(i);
            i += cm[0].length;
            textStart = i;
            continue;
          }
        }
        const tagObj = parseMarkupOpenTagCore(s, i, braceExprs, true);
        if (tagObj) {
          flushText(i);
          openTags.push(tagObj);
          for (const ex of tagObj.exprSpans) {
            scanJsRange(ex.innerStart, ex.innerEnd, "{", braceExprs);
          }
          const sfcCaseSens = Boolean(braceExprs || mustacheExprs);
          if (!tagObj.selfClosing && isRawHtmlTag(tagObj, "script", sfcCaseSens)) {
            const allowScriptJsx = /\blang\s*=\s*["'](?:jsx|tsx)["']/i.test(s.slice(tagObj.start, tagObj.end));
            const closeInfo = findScriptCloseRaw(s, tagObj.end, allowScriptJsx);
            if (closeInfo) {
              scanJsRange(tagObj.end, closeInfo.closeStart, "", allowScriptJsx);
              i = closeInfo.closeEnd;
            } else {
              scanJsRange(tagObj.end, s.length, "", allowScriptJsx);
              i = s.length;
            }
          } else if (!tagObj.selfClosing && isRawHtmlTag(tagObj, "style", sfcCaseSens)) {
            const isScssTag = /\blang\s*=\s*["']s[ca]ss["']/i.test(s.slice(tagObj.start, tagObj.end));
            const closeInfo = findStyleCloseRaw(s, tagObj.end, isScssTag, false);
            i = closeInfo ? closeInfo.closeEnd : tagObj.end;
          } else if (!tagObj.selfClosing && isRcdataHtmlTag(tagObj, sfcCaseSens)) {
            const closeInfo = findRcdataCloseRaw(s, tagObj.end, tagObj.tag);
            if (closeInfo) {
              if (closeInfo.closeStart > tagObj.end) proseSpans.push([tagObj.end, closeInfo.closeStart]);
              i = closeInfo.closeEnd;
            } else {
              if (s.length > tagObj.end) proseSpans.push([tagObj.end, s.length]);
              i = s.length;
            }
          } else {
            i = tagObj.end;
          }
          textStart = i;
          continue;
        }
      }
      i++;
    }
    flushText(s.length);
  } else {
    scanJsRange(0, s.length, "", allowJsxDefault);
  }

  return { openTags, proseSpans, jsStringSpans, jsxChildBraceStarts };
}

export function maskMarkupProsePreservingLines(src, options = {}) {
  const s = String(src || "");
  const ctx = options.markupCtx || scanMarkupContexts(s, options);
  if (ctx.proseSpans.length === 0) return s;
  const chars = s.split("");
  for (const [ps, pe] of ctx.proseSpans) {
    maskRangePreservingLines(chars, ps, pe);
  }
  return chars.join("");
}

/**
 * Mask markup text nodes plus documentation/non-styling JS string literals
 * (preserving standalone color literals like "#ff00aa" unless inside non-styling attributes).
 */
export function maskProseAndDocStringsPreservingLines(src, options = {}) {
  const s = String(src || "");
  const sForCtx = options.markupCtx ? s : stripCommentsPreservingLines(s, options);
  const ctx = options.markupCtx || scanMarkupContexts(sForCtx, options);
  const chars = s.split("");
  for (const [ps, pe] of ctx.proseSpans) {
    maskRangePreservingLines(chars, ps, pe);
  }
  const excludeSpans = Array.isArray(options.excludeSpans) ? options.excludeSpans : [];
  const inSpans = (idx, spans) => spans.some(([a, b]) => idx >= a && idx < b);
  const DOC_ATTR_RE = /^(?:title|alt|placeholder|aria-label|aria-description|aria-placeholder|aria-valuetext|label|helpertext|description|tooltip|summary|caption)$/i;
  const STYLE_OR_CLASS_ATTR_RE = /^(?:class(?:Name|:list)?|:class|v-bind:class|style|sx|:style|v-bind:style)$/i;
  for (const tag of ctx.openTags) {
    for (const [as, ae] of tag.attrValueSpans) {
      if (inSpans(as, excludeSpans)) continue;
      const beforeVal = sForCtx.slice(tag.start, as);
      const am = /([A-Za-z0-9_:-]+)\s*=\s*$/.exec(beforeVal);
      if (am && DOC_ATTR_RE.test(am[1])) {
        maskRangePreservingLines(chars, as, ae);
      }
    }
  }
  const classifyAttrExpr = (ss) => {
    let bestSpanLen = Infinity;
    let bestRole = "other";
    for (const tag of ctx.openTags) {
      if (ss <= tag.start || ss >= tag.end) continue;
      for (const ex of tag.exprSpans) {
        if (ss >= ex.innerStart && ss < ex.innerEnd) {
          const spanLen = ex.innerEnd - ex.innerStart;
          if (spanLen < bestSpanLen) {
            bestSpanLen = spanLen;
            const beforeExpr = sForCtx.slice(tag.start, ex.start);
            const am = /([A-Za-z0-9_:-]+)\s*=\s*$/.exec(beforeExpr);
            if (am) {
              if (DOC_ATTR_RE.test(am[1])) bestRole = "doc-attr";
              else if (STYLE_OR_CLASS_ATTR_RE.test(am[1])) bestRole = "style-attr";
              else bestRole = "other";
            } else {
              bestRole = "other";
            }
          }
        }
      }
    }
    return bestRole;
  };
  for (const [ss, se] of ctx.jsStringSpans) {
    if (inSpans(ss, excludeSpans)) continue;
    const attrRole = classifyAttrExpr(ss);
    if (attrRole === "style-attr") continue;
    if (attrRole === "doc-attr") {
      maskRangePreservingLines(chars, ss, se);
      continue;
    }
    const rawLit = s.slice(ss, se);
    const inner = (rawLit.startsWith('"') || rawLit.startsWith("'") || rawLit.startsWith("`")) && rawLit.length >= 2 && rawLit.endsWith(rawLit[0])
      ? rawLit.slice(1, -1)
      : rawLit.replace(/^["'`]/, "");
    const hasHtmlTag = /<[A-Za-z][A-Za-z0-9_.:-]*(?:\s|\/?>)|<\/[A-Za-z][A-Za-z0-9_.:-]*\s*>/.test(inner);
    const hasAttrSnippet = /(?:^|[\s(>])(?:class(?:Name)?|style(?::--[a-z0-9_-]+)?)\s*=\s*["'{]/i.test(inner);
    const hasProseMarker =
      /\b(?:Issue|Order|Ticket|Bug|Step|Note|Example|Avoid|Instead|Warning|Error|Deprecated|Use)\b\s+(?:#\d+|[a-zA-Z0-9_-]*[\[:#])/i.test(inner) ||
      /^\s*(?:Example|Note|Tip|Warning|Avoid|Instead|Deprecated)\s*:/i.test(inner) ||
      /(?:^|\s)(?:Do\s+not|Don't|Never)\s+[a-z]/i.test(inner) ||
      /\b(?:use|avoid|prefer|instead\s+of|example|note|warning|deprecated)\b[\s:]+(?:var\(--|[a-z0-9-]+-\(--|style:--)/i.test(inner) ||
      /(?:^|\s)[A-Z][a-z]{2,}\s+(?:is|are|was|the|a|an|for|to|of|with|on|in|and|or)\b/.test(inner);
    if (hasHtmlTag || hasAttrSnippet || hasProseMarker) {
      maskRangePreservingLines(chars, ss, se);
    }
  }
  return chars.join("");
}

/**
 * Mask custom property declarations inside `@theme`, `@property`, `:root`, `:host`,
 * `[data-theme]`, `.dark`, `.light` token blocks while keeping regular declarations
 * (`color: ... !important`, `padding: 13px`) visible outside `@theme`/`@property`.
 */
export function stripTokenBlocksPreservingLines(cssText) {
  const cleaned = stripCommentsPreservingLines(cssText, { allowJsx: false, isCssOnly: true });
  const out = [];
  let idx = 0;
  const skipStack = [];
  let curHeader = "";
  let quote = null;
  let interpDepth = 0;
  let inCustomPropDecl = false;
  let varParenDepth = 0;
  let stmtOutStart = 0;
  const topMode = () => (skipStack.length > 0 ? skipStack[skipStack.length - 1].mode : "none");
  const isBlanking = () => {
    const mode = topMode();
    return mode === "all" || (mode === "vars-only" && inCustomPropDecl);
  };
  const blankRangeInOut = (fromIdx) => {
    for (let k = fromIdx; k < out.length; k++) {
      if (out[k] !== "\n") out[k] = " ";
    }
  };
  const resetStmt = (nextStart = out.length) => {
    curHeader = "";
    inCustomPropDecl = false;
    varParenDepth = 0;
    stmtOutStart = nextStart;
  };

  while (idx < cleaned.length) {
    const ch = cleaned[idx];
    if (quote) {
      if (ch === "\\" && idx + 1 < cleaned.length) {
        const escLen = quotedEscLen(cleaned, idx, cleaned.length);
        for (let ek = 0; ek < escLen; ek++) {
          const ec = cleaned[idx + ek];
          out.push(isBlanking() && ec !== "\n" ? " " : ec);
          curHeader += ec;
        }
        idx += escLen;
        continue;
      }
      out.push(isBlanking() && ch !== "\n" ? " " : ch);
      curHeader += ch;
      if (ch === quote || ch === "\n") {
        quote = null;
      }
      idx++;
      continue;
    }
    if (ch === "\\" && idx + 1 < cleaned.length) {
      const nextCh = cleaned[idx + 1];
      out.push(isBlanking() && ch !== "\n" ? " " : ch);
      out.push(isBlanking() && nextCh !== "\n" ? " " : nextCh);
      curHeader += ch + nextCh;
      idx += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out.push(isBlanking() ? " " : ch);
      curHeader += ch;
      idx++;
      continue;
    }
    if (ch === "#" && cleaned[idx + 1] === "{") {
      interpDepth++;
      out.push(isBlanking() ? "  " : "#{");
      curHeader += "#{";
      idx += 2;
      continue;
    }
    if (interpDepth > 0) {
      if (ch === "{") interpDepth++;
      else if (ch === "}") interpDepth--;
      out.push(isBlanking() && ch !== "\n" ? " " : ch);
      curHeader += ch;
      idx++;
      continue;
    }
    if (ch === "{") {
      const hdr = curHeader.trim();
      const topFrame = skipStack.length > 0 ? skipStack[skipStack.length - 1] : null;
      const parentMode = topFrame ? topFrame.mode : "none";
      const parentKeepNested = Boolean(topFrame?.keepNestedAll);
      let nextMode = parentMode;
      let nextKeepNested = parentKeepNested;
      if (isTokenDefinitionHeader(hdr)) {
        if (/^@(?:theme|property)\b/i.test(hdr)) {
          nextMode = "all";
          nextKeepNested = true;
        } else {
          nextMode = "vars-only";
        }
      } else if (parentMode === "vars-only" && isNestedTokenModifierHeader(hdr)) {
        nextMode = "vars-only";
      } else if (!parentKeepNested && !/^@(?:media|supports|layer|container|document|scope)\b/i.test(hdr)) {
        nextMode = "none";
      }
      skipStack.push({ mode: nextMode, keepNestedAll: nextKeepNested });
      out.push(ch);
      resetStmt(out.length);
    } else if (ch === "}") {
      skipStack.pop();
      out.push(ch);
      resetStmt(out.length);
    } else if (inCustomPropDecl) {
      if (ch === "(") varParenDepth++;
      else if (ch === ")") varParenDepth = Math.max(0, varParenDepth - 1);
      if (ch === ";" && varParenDepth === 0) {
        out.push(" ");
        resetStmt(out.length);
      } else {
        out.push(ch === "\n" ? "\n" : " ");
      }
    } else if (topMode() === "vars-only" && ch === ":" && cleaned[idx + 1] !== ":" && /^--[a-zA-Z0-9_-]+$/.test(curHeader.trim())) {
      blankRangeInOut(stmtOutStart);
      inCustomPropDecl = true;
      varParenDepth = 0;
      out.push(" ");
    } else {
      if (isBlanking() && ch !== "\n") out.push(" ");
      else out.push(ch);
      if (ch === ";") {
        resetStmt(out.length);
      } else {
        curHeader += ch;
      }
    }
    idx++;
  }
  return out.join("");
}

export function escMdInline(v) {
  return String(v ?? "").replace(/[\r\n]+/g, " ");
}

export function escMdCell(v) {
  return String(v ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|");
}

export function formatMdCodeSpan(raw, inTableCell = false) {
  let s = escMdInline(raw);
  if (inTableCell) {
    s = s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
  }
  let maxRun = 0;
  for (const m of s.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  const needsPad =
    s.startsWith("`") ||
    s.endsWith("`") ||
    (s.length > 0 && s.startsWith(" ") && s.endsWith(" ") && /[^ ]/.test(s));
  return needsPad ? `${fence} ${s} ${fence}` : `${fence}${s}${fence}`;
}

// C2: callers ask once per finding/rule, so counting newlines from offset 0 each time was quadratic on big files.
// Large texts get a newline-offset index (kept for the last few texts) and a binary search.
const LINE_INDEX_CACHE = new Map();
export function offsetToLine(text, offset) {
  const limit = Math.min(offset, text.length);
  if (!(limit > 0)) return 1;
  if (typeof text !== "string" || text.length < 8192) {
    let line = 1;
    for (let i = 0; i < limit; i++) {
      if (text.charCodeAt(i) === 10) line++;
    }
    return line;
  }
  let nl = LINE_INDEX_CACHE.get(text);
  if (!nl) {
    const offs = [];
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) offs.push(i);
    nl = Int32Array.from(offs);
    if (LINE_INDEX_CACHE.size >= 6) LINE_INDEX_CACHE.clear();
    LINE_INDEX_CACHE.set(text, nl);
  }
  // number of newlines at an offset < limit
  let lo = 0;
  let hi = nl.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (nl[mid] < limit) lo = mid + 1;
    else hi = mid;
  }
  return lo + 1;
}

export const FILLER_REASON_WORD_RE = /^(?:please|pls|now|soon|asap|just|this|that|it|is|for|me|we|us|i|to|be|the|a|an|will|here|and|or|so|bc|cause|stuff|thing|things)$/i;
export function isBoilerplateReason(reason) {
  const trimmed = String(reason || "").trim();
  if (trimmed.length < 12) return true;
  if (BOILERPLATE_REASON_RE.test(trimmed)) return true;
  // R-06: "TODO fix later please" (every word is boilerplate or filler) and "xxxxxxxxxxxxxxxx" (no real words) are not reasons.
  const words = trimmed.split(/[^\p{L}\p{N}/]+/u).filter(Boolean);
  if (words.every((w) => BOILERPLATE_REASON_RE.test(w) || FILLER_REASON_WORD_RE.test(w))) return true;
  return new Set(trimmed.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")).size < 4;
}

export function parseInlineIgnores(raw, options = {}) {
  const s = String(raw || "");
  const filePathStr = String(options?.filePath || "");
  const hasScriptJsxTag = /<script\b[^>]*\blang\s*=\s*["'](?:jsx|tsx)["']/i.test(s);
  const allowJsxBraces =
    (!/\.(?:css|scss|sass|less|html?|vue)$/i.test(filePathStr) ||
      (/\.(?:vue|html?)$/i.test(filePathStr) && hasScriptJsxTag)) &&
    !isNonJsxTypeScriptPath(filePathStr);
  const directives = [];
  const lowerFp = filePathStr.toLowerCase();
  const isCssOnlyFile = /\.(?:css|scss|sass|less)$/i.test(lowerFp);
  const sfcScanOpts = /\.(?:html?|htm)$/i.test(lowerFp)
    ? { isMarkupSfc: true, braceExprs: false, filePath: filePathStr }
    : /\.vue$/i.test(lowerFp)
    ? { isMarkupSfc: true, braceExprs: false, mustacheExprs: true, filePath: filePathStr }
    : /\.(?:svelte|astro)$/i.test(lowerFp)
    ? { isMarkupSfc: true, braceExprs: true, filePath: filePathStr }
    : isCssOnlyFile
    ? { allowJsx: false, filePath: filePathStr }
    : {
        ...(options?.isMarkupSfc !== undefined ? { isMarkupSfc: Boolean(options.isMarkupSfc) } : {}),
        ...(options?.braceExprs !== undefined ? { braceExprs: Boolean(options.braceExprs) } : {}),
        ...(options?.mustacheExprs !== undefined ? { mustacheExprs: Boolean(options.mustacheExprs) } : {}),
        ...(options?.allowJsx !== undefined ? { allowJsx: Boolean(options.allowJsx) } : {}),
        filePath: filePathStr,
      };
  const { cleaned, tokens } = scanCommentsPreservingLines(s, true, false, sfcScanOpts);
  const allTokens = [...(tokens || [])];
  const seenStarts = new Set(allTokens.map((t) => t.start));
  const cleanChars = cleaned.split("");
  const parsedMarkupCtx = isCssOnlyFile ? null : (options?.markupCtx || scanMarkupContexts(cleaned, sfcScanOpts));
  const tplRanges = isCssOnlyFile
    ? []
    : [...findCssInJsTemplateRanges(cleaned, parsedMarkupCtx, sfcScanOpts), ...findStyleJsxTemplateRanges(cleaned, parsedMarkupCtx, sfcScanOpts)];
  const seenTplStarts = new Set(tplRanges.map((tr) => tr.contentStart));
  const cssStrRanges = [];
  const seenStrStarts = new Set();
  const addTplRange = (contentStart, contentEnd) => {
    if (contentEnd <= contentStart || seenTplStarts.has(contentStart)) return;
    seenTplStarts.add(contentStart);
    tplRanges.push({ contentStart, contentEnd });
  };
  const addStrRange = (start, end, { isSvelte = false, isJsString = false } = {}) => {
    if (end <= start || seenStrStarts.has(start)) return;
    seenStrStarts.add(start);
    cssStrRanges.push({ start, end, isSvelte, isJsString });
  };
  if (!isCssOnlyFile) {
    for (const sr of findStyleJsxCssStringSpans(cleaned, parsedMarkupCtx, sfcScanOpts)) {
      addStrRange(sr.start, sr.end, { isSvelte: false, isJsString: true });
    }
  }
  const collectCssStyleRangesInJsExpr = (exprSrc, exprStart, exprEnd, baseOffset = 0, allowJsxSub = allowJsxBraces) => {
    const scanSpan = (s0, e0) => {
      let k = s0;
      let lastSig = "";
      const parenStack = [];
      const findTrailingComp = (posAfter) =>
        /^[ \t\r\n]*(?:===?|!==?)/.test(exprSrc.slice(posAfter, Math.min(e0, posAfter + 16)));
      const findLeadingComp = (posBefore) =>
        /(?:===?|!==?)\s*$/.test(exprSrc.slice(Math.max(s0, posBefore - 12), posBefore));
      while (k < e0) {
        const ch = exprSrc[k];
        const reEnd = skipJsRegexInExpr(exprSrc, k, lastSig, s0, false, allowJsxSub);
        if (reEnd !== -1 && reEnd <= e0) {
          k = reEnd;
          lastSig = "/";
          continue;
        }
        if (allowJsxSub) {
          const jsxEnd = skipJsxElementIfAllowed(exprSrc, k, e0, lastSig, s0);
          if (jsxEnd !== -1) {
            k = jsxEnd;
            lastSig = ">";
            continue;
          }
        }
        if (ch === '"' || ch === "'") {
          let ek = k + 1;
          let closed = false;
          while (ek < e0) {
            if (exprSrc[ek] === "\\" && ek + 1 < e0) { ek += quotedEscLen(exprSrc, ek, e0); continue; }
            if (exprSrc[ek] === ch) { closed = true; break; }
            if (exprSrc[ek] === "\n") break;
            ek++;
          }
          if (closed) {
            const isObjKey =
              /^\s*:/.test(exprSrc.slice(ek + 1, Math.min(e0, ek + 9))) && isValidJsObjKeyPos(exprSrc, k);
            if (!isObjKey && !findLeadingComp(k) && !findTrailingComp(ek + 1)) {
              addStrRange(baseOffset + k + 1, baseOffset + ek, { isSvelte: false, isJsString: true });
            }
            k = ek + 1;
            lastSig = ch;
            continue;
          }
        } else if (ch === "`") {
          let ti = k + 1;
          let tEnd = -1;
          const exprSpans = [];
          while (ti < e0) {
            const tc = exprSrc[ti];
            if (tc === "\\" && ti + 1 < e0) { ti += quotedEscLen(exprSrc, ti, e0); continue; }
            if (tc === "$" && ti + 1 < e0 && exprSrc[ti + 1] === "{") {
              const eEnd = findBalancedDelimEndSimple(exprSrc, ti + 1, "{", "}", allowJsxSub);
              if (eEnd === -1 || eEnd >= e0) break;
              exprSpans.push([ti + 2, eEnd]);
              ti = eEnd + 1;
              continue;
            }
            if (tc === "`") { tEnd = ti; break; }
            ti++;
          }
          if (tEnd !== -1) {
            if (!findLeadingComp(k) && !findTrailingComp(tEnd + 1)) {
              addTplRange(baseOffset + k + 1, baseOffset + tEnd);
            }
            for (const [es, ee] of exprSpans) scanSpan(es, ee);
            k = tEnd + 1;
            lastSig = "`";
            continue;
          }
        } else if (ch === "{") {
          const endB = findBalancedDelimEndSimple(exprSrc, k, "{", "}", allowJsxSub);
          if (endB !== -1 && endB < e0) {
            const isBlock =
              lastSig === "=>" ||
              lastSig === ")" ||
              lastSig === "control)" ||
              /(?:^|[^\w$])(?:else|try|finally|do)\s*$/.test(exprSrc.slice(Math.max(s0, k - 16), k));
            // Intentionally skip JS object literals: style objects use real JS comments (scanned by
            // scanCommentsPreservingLines / scanJsCommentsInSpan) rather than spoofable CSS comments
            // inside property value strings (see R79 anti-spoof tests).
            if (isBlock) scanSpan(k + 1, endB);
            k = endB + 1;
            lastSig = "}";
            continue;
          }
        } else if (ch === "(") {
          parenStack.push(isCtrlParenAt(exprSrc, k, s0, allowJsxSub));
          lastSig = "(";
        } else if (ch === ")") {
          lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        } else if (ch === "=" && exprSrc[k + 1] === ">") {
          lastSig = "=>";
          k += 2;
          continue;
        } else if (!/\s/.test(ch)) {
          lastSig = ch;
        }
        k++;
      }
    };
    scanSpan(exprStart, exprEnd);
  };
  const scanJsCommentsInSpan = (absExprS, absExprE) => {
    if (absExprE <= absExprS) return null;
    const subScan = scanCommentsPreservingLines(cleaned.slice(absExprS, absExprE), true, false, { allowJsx: false });
    for (const subTok of subScan.tokens || []) {
      const absS = absExprS + subTok.start;
      const subEnd = typeof subTok.end === "number" ? subTok.end : subTok.start + subTok.text.length;
      const absE = absExprS + subEnd;
      if (!seenStarts.has(absS)) {
        seenStarts.add(absS);
        allTokens.push({ ...subTok, text: s.slice(absS, absE), start: absS, end: absE, scopeStart: absExprS, scopeEnd: absExprE });
      }
      maskRangePreservingLines(cleanChars, absS, absE);
    }
    return subScan;
  };
  if (parsedMarkupCtx) {
    const inSpans = (idx, spans) => Array.isArray(spans) && spans.some(([a, b]) => idx >= a && idx < b);
    const inAttrVal = (idx) =>
      parsedMarkupCtx.openTags.some((tag) => idx > tag.start && idx < tag.end && tag.attrValueSpans.some(([as, ae]) => idx >= as && idx < ae));
    const rawStyleSpans = findRawNonJsxStyleSpans(cleaned, parsedMarkupCtx, sfcScanOpts);
    for (const m of cleaned.matchAll(/(?<![a-zA-Z0-9_$.])(?:styled\b|\bcss\b|\bcreateGlobalStyle\b|\bkeyframes\b)\s*/g)) {
      if (
        inSpans(m.index, parsedMarkupCtx.proseSpans) ||
        inSpans(m.index, parsedMarkupCtx.jsStringSpans) ||
        inSpans(m.index, rawStyleSpans) ||
        inAttrVal(m.index)
      ) {
        continue;
      }
      const isBareHelper = !/^styled(?:\s|$)/.test(m[0]);
      if (isBareHelper && /\bfunction\s*\*?\s*$/.test(cleaned.slice(Math.max(0, m.index - 24), m.index))) continue;
      let cur = m.index + m[0].length;
      if (!isBareHelper) {
        const gPre = skipTsGenericArgsInSrc(cleaned, cur);
        if (!gPre.ok) continue;
        cur = gPre.cur;
        if (cleaned[cur] === ".") {
          const memM = /^\.\s*[a-zA-Z0-9_$]+\b\s*/.exec(cleaned.slice(cur, cur + 128));
          if (!memM) continue;
          cur += memM[0].length;
        } else if (cleaned[cur] === "[") {
          const brkM = /^\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\]\s*/.exec(cleaned.slice(cur, cur + 128));
          if (!brkM) continue;
          cur += brkM[0].length;
        } else if (cleaned[cur] === "(") {
          const endP = findBalancedDelimEndSimple(cleaned, cur, "(", ")", allowJsxBraces);
          if (endP === -1) continue;
          cur = endP + 1;
          while (cur < cleaned.length && /\s/.test(cleaned[cur])) cur++;
        } else {
          continue;
        }
      }
      while (cur < cleaned.length) {
        const gInter = skipTsGenericArgsInSrc(cleaned, cur);
        if (!gInter.ok) { cur = -1; break; }
        cur = gInter.cur;
        const chainM = /^\s*\.(?:attrs|withConfig)\b\s*/.exec(cleaned.slice(cur, cur + 64));
        if (!chainM) break;
        const isAttrsChain = /^\s*\.attrs\b/.test(chainM[0]);
        cur += chainM[0].length;
        const gC = skipTsGenericArgsInSrc(cleaned, cur);
        if (!gC.ok) { cur = -1; break; }
        cur = gC.cur;
        if (cleaned[cur] === "(") {
          const endC = findBalancedDelimEndSimple(cleaned, cur, "(", ")", allowJsxBraces);
          if (endC === -1) { cur = -1; break; }
          if (isAttrsChain) {
            for (const [vs, ve] of extractStyledAttrsStyleValueSpans(cleaned, cur + 1, endC, allowJsxBraces)) {
              collectCssStyleRangesInJsExpr(cleaned, vs, ve, 0);
            }
          }
          cur = endC + 1;
          while (cur < cleaned.length && /\s/.test(cleaned[cur])) cur++;
        }
      }
      if (cur === -1) continue;
      const gT = skipTsGenericArgsInSrc(cleaned, cur);
      if (!gT.ok) continue;
      cur = gT.cur;
      if (cleaned[cur] === "(") {
        const endObjCall = findBalancedDelimEndSimple(cleaned, cur, "(", ")", allowJsxBraces);
        if (endObjCall !== -1 && !(isBareHelper && isNonCallHelperDecl(cleaned, m.index, cur, endObjCall))) {
          collectCssStyleRangesInJsExpr(cleaned, cur + 1, endObjCall, 0);
        }
      }
    }
    const isHtmlOrVue = /\.(?:html?|htm|vue)$/i.test(lowerFp);
    const isVueFile = /\.vue$/i.test(lowerFp) || Boolean(sfcScanOpts.mustacheExprs);
    const isSvelteFile =
      /\.svelte$/i.test(lowerFp) || (Boolean(sfcScanOpts.isMarkupSfc) && Boolean(sfcScanOpts.braceExprs) && !/\.astro$/i.test(lowerFp));
    const styleAttrRe = isHtmlOrVue
      ? /(?<=[\s}"'/])style\s*=\s*/gi
      : isSvelteFile
      ? /(?<=[\s}"'/])style(?::[a-zA-Z0-9_-]+(?:\|important)?)?\s*=\s*/g
      : /(?<=[\s}"'/])style\s*=\s*/g;
    const rawCssAttrRe = /(?<=[\s}"'/])css\s*=\s*/g;
    const bracedStyleAttrRe = /(?<=[\s}"'/])(?:style(?::(?:--[a-zA-Z0-9_-]+|[a-z][a-z0-9-]*)(?:\|important)?)?|sx|css)\s*=\s*\{/gi;
    const vueBoundStyleAttrRe = /(?<=[\s}"'/])(?::|v-bind:)style\s*=\s*/gi;
    const vueBoundClassAttrRe = /(?<=[\s}"'/])(?::|v-bind:)class\s*=\s*/gi;
    for (const tag of parsedMarkupCtx.openTags) {
      const tagSlice = cleaned.slice(tag.start, tag.end);
      const inTagSub = (absIdx) =>
        tag.attrValueSpans.some(([as, ae]) => absIdx >= as && absIdx < ae) ||
        tag.exprSpans.some((ex) => absIdx >= ex.start && absIdx < ex.end);
      for (const am of tagSlice.matchAll(styleAttrRe)) {
        const absIdx = tag.start + am.index;
        if (inTagSub(absIdx)) continue;
        const valPos = absIdx + am[0].length;
        const sp = tag.attrValueSpans.find(([as]) => as === valPos);
        if (!sp || sp[1] - sp[0] < 2) continue;
        const qCh = cleaned[sp[0]];
        if (qCh !== '"' && qCh !== "'") continue;
        addStrRange(sp[0] + 1, sp[1] - 1, { isSvelte: isSvelteFile, isJsString: false });
      }
      for (const cm of tagSlice.matchAll(rawCssAttrRe)) {
        const absIdx = tag.start + cm.index;
        if (inTagSub(absIdx)) continue;
        const valPos = absIdx + cm[0].length;
        const sp = tag.attrValueSpans.find(([as]) => as === valPos);
        if (!sp || sp[1] - sp[0] < 2) continue;
        const qCh = cleaned[sp[0]];
        if (qCh !== '"' && qCh !== "'") continue;
        addStrRange(sp[0] + 1, sp[1] - 1, { isSvelte: false, isJsString: false });
      }
      for (const bm of tagSlice.matchAll(bracedStyleAttrRe)) {
        const propHead = bm[0].slice(0, bm[0].search(/[\s=:]/));
        if (/^(?:style|sx|css)$/i.test(propHead) && propHead !== propHead.toLowerCase()) continue;
        const absIdx = tag.start + bm.index;
        if (inTagSub(absIdx)) continue;
        const openBrace = absIdx + bm[0].length - 1;
        const closeBrace = findBalancedDelimEndSimple(cleaned, openBrace, "{", "}", true);
        if (closeBrace !== -1) {
          collectCssStyleRangesInJsExpr(cleaned, openBrace + 1, closeBrace, 0);
        }
      }
      if (isVueFile) {
        const scanVueBoundExpr = (attrRe, scanCssExprs = false) => {
          for (const vm of tagSlice.matchAll(attrRe)) {
            const absIdx = tag.start + vm.index;
            if (inTagSub(absIdx)) continue;
            const valPos = absIdx + vm[0].length;
            const sp = tag.attrValueSpans.find(([as]) => as === valPos);
            if (!sp || sp[1] - sp[0] < 2) continue;
            const qCh = cleaned[sp[0]];
            if (qCh !== '"' && qCh !== "'") continue;
            const aStart = sp[0] + 1;
            const aEnd = sp[1] - 1;
            const subScan = scanJsCommentsInSpan(aStart, aEnd);
            if (scanCssExprs && subScan) {
              collectCssStyleRangesInJsExpr(subScan.cleaned, 0, subScan.cleaned.length, aStart, false);
            }
          }
        };
        scanVueBoundExpr(vueBoundStyleAttrRe, true);
        scanVueBoundExpr(vueBoundClassAttrRe, false);
      }
      if (isSvelteFile) {
        const svelteClassAttrRe = /(?<=[\s}"'/])class\s*=\s*/g;
        for (const scm of tagSlice.matchAll(svelteClassAttrRe)) {
          const absIdx = tag.start + scm.index;
          if (inTagSub(absIdx)) continue;
          const valPos = absIdx + scm[0].length;
          const sp = tag.attrValueSpans.find(([as]) => as === valPos);
          if (!sp || sp[1] - sp[0] < 2) continue;
          const qCh = cleaned[sp[0]];
          if (qCh !== '"' && qCh !== "'") continue;
          const aStart = sp[0] + 1;
          const aEnd = sp[1] - 1;
          const valSlice = cleaned.slice(aStart, aEnd);
          let p = 0;
          while (p < valSlice.length) {
            if (valSlice[p] === "{") {
              const eb = findBalancedDelimEndSimple(valSlice, p, "{", "}", true);
              if (eb !== -1 && eb < valSlice.length) {
                scanJsCommentsInSpan(aStart + p + 1, aStart + eb);
                p = eb + 1;
                continue;
              }
            }
            p++;
          }
        }
      }
    }
  }
  for (let trIdx = 0; trIdx < tplRanges.length; trIdx++) {
    const tr = tplRanges[trIdx];
    let p = tr.contentStart;
    let cssQ = null;
    let urlEnd = -1;
    while (p < tr.contentEnd) {
      const ch = cleaned[p];
      if (cssQ) {
        if (ch === "\\") {
          const esc = advanceTemplateEscapeInsideQuote(cleaned, p, tr.contentEnd, cssQ);
          p = esc.nextIdx;
          continue;
        }
        if (ch === "$" && cleaned[p + 1] === "{") {
          const endE = findBalancedDelimEndSimple(cleaned, p + 1, "{", "}", allowJsxBraces);
          if (endE !== -1 && endE < tr.contentEnd) {
            p = endE + 1;
            continue;
          }
        }
        if (ch === cssQ || ch === "\n") cssQ = null;
        p++;
        continue;
      }
      if (ch === "\\") {
        p = advanceTemplateEscapeOutsideQuote(cleaned, p, tr.contentEnd);
        continue;
      }
      if (ch === "$" && cleaned[p + 1] === "{") {
        const endE = findBalancedDelimEndSimple(cleaned, p + 1, "{", "}", allowJsxBraces);
        if (endE !== -1 && endE < tr.contentEnd) {
          collectCssStyleRangesInJsExpr(cleaned, p + 2, endE, 0, allowJsxBraces);
          p = endE + 1;
          continue;
        }
      }
      if (p >= urlEnd) {
        const uEnd = skipTemplateCssUnquotedUrl(cleaned, p, tr.contentStart, tr.contentEnd, allowJsxBraces);
        if (uEnd !== -1) {
          if (!cleaned.slice(p, uEnd).includes("${")) {
            p = uEnd;
            continue;
          }
          urlEnd = uEnd;
        }
      }
      if (ch === '"' || ch === "'") {
        cssQ = ch;
        p++;
        continue;
      }
      if (p >= urlEnd && ch === "/" && cleaned[p + 1] === "*") {
        const cStop = findTemplateBlockCommentEnd(cleaned, p, tr.contentEnd, false, allowJsxBraces);
        if (cStop !== -1) {
          if (!seenStarts.has(p)) {
            seenStarts.add(p);
            allTokens.push({ kind: "block", text: s.slice(p, cStop), start: p, end: cStop, scopeStart: tr.contentStart, scopeEnd: tr.contentEnd });
          }
          maskRangePreservingLines(cleanChars, p, cStop);
          p = cStop;
          continue;
        }
      }
      if (p >= urlEnd && isTemplateCssLineCommentStart(cleaned, p, tr.contentStart, tr.contentEnd)) {
        const cStop = findTemplateLineCommentEnd(cleaned, p, tr.contentEnd, false, allowJsxBraces);
        if (!seenStarts.has(p)) {
          seenStarts.add(p);
          allTokens.push({
            kind: "line",
            text: s.slice(p, cStop).replace(/\r$/, ""),
            start: p,
            end: cStop,
            scopeStart: tr.contentStart,
            scopeEnd: tr.contentEnd,
          });
        }
        maskRangePreservingLines(cleanChars, p, cStop);
        p = cStop;
        continue;
      }
      p++;
    }
  }
  for (const sr of cssStrRanges) {
    const aStart = sr.start;
    const aEnd = sr.end;
    const normRes = sr.isJsString
      ? normalizeJsCssQuoteEscapesWithMap(cleaned.slice(aStart, aEnd))
      : null;
    const workSlice = normRes ? normRes.text : cleaned.slice(aStart, aEnd);
    let p = 0;
    let cssQ = null;
    while (p < workSlice.length) {
      const ch = workSlice[p];
      if (cssQ) {
        if (ch === "\\" && p + 1 < workSlice.length) {
          p += quotedEscLen(workSlice, p, workSlice.length);
          continue;
        }
        if (ch === cssQ || ch === "\n") cssQ = null;
        p++;
        continue;
      }
      if (sr.isSvelte && ch === "{") {
        const eb = findBalancedDelimEndSimple(workSlice, p, "{", "}", true);
        if (eb !== -1 && eb < workSlice.length) {
          scanJsCommentsInSpan(aStart + p + 1, aStart + eb);
          p = eb + 1;
          continue;
        }
      }
      if (ch === '"' || ch === "'") {
        cssQ = ch;
        p++;
        continue;
      }
      if (ch === "/" && p + 1 < workSlice.length && workSlice[p + 1] === "*") {
        const ce = workSlice.indexOf("*/", p + 2);
        if (ce !== -1 && ce + 2 <= workSlice.length) {
          const cStop = ce + 2;
          const rawP = normRes?.rawStarts && normRes.rawStarts[p] != null ? normRes.rawStarts[p] : p;
          const rawStop =
            normRes?.rawEnds && cStop > 0 && normRes.rawEnds[cStop - 1] != null ? normRes.rawEnds[cStop - 1] : cStop;
          const absP = aStart + rawP;
          const absStop = aStart + rawStop;
          if (!seenStarts.has(absP)) {
            seenStarts.add(absP);
            allTokens.push({ kind: "block", text: workSlice.slice(p, cStop), start: absP, end: absStop, scopeStart: aStart, scopeEnd: aEnd });
          }
          maskRangePreservingLines(cleanChars, absP, absStop);
          p = cStop;
          continue;
        }
      }
      p++;
    }
  }
  allTokens.sort((a, b) => a.start - b.start);
  const cleanStr = cleanChars.join("");
  const jsxCleanChars = [...cleanChars];
  const singleLineContainers = [];
  const multiLineContainers = [];
  const tokenToMultiContainer = new Map();
  const multiContainerLineSet = new Set();
  const singleContainerLineSet = new Set();

  if (allowJsxBraces) {
    const seenPairs = new Set();
    for (const tok of allTokens) {
      if ((tok.kind !== "block" && tok.kind !== "line") || tok.scopeStart !== undefined) continue;
      let oPos = tok.start - 1;
      while (oPos >= 0 && /\s/.test(cleanStr[oPos])) oPos--;
      const endOffsetTok = typeof tok.end === "number" ? tok.end : tok.start + tok.text.length;
      let cPos = endOffsetTok;
      while (cPos < cleanStr.length && /\s/.test(cleanStr[cPos])) cPos++;
      if (oPos < 0 || cPos >= cleanStr.length || cleanStr[oPos] !== "{" || cleanStr[cPos] !== "}") continue;
      const pairKey = `${oPos}:${cPos}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      const enclosed = allTokens.filter((t) => {
        const tEnd = typeof t.end === "number" ? t.end : t.start + t.text.length;
        return t.start > oPos && tEnd <= cPos;
      });
      if (enclosed.length === 0) continue;
      const openLineIdx = offsetToLine(s, oPos) - 1;
      const closeLineIdx = offsetToLine(s, cPos) - 1;
      const container = { openPos: oPos, closePos: cPos, openLineIdx, closeLineIdx, enclosed, isSingle: openLineIdx === closeLineIdx, validJsx: false, targetIdx: -1 };
      if (openLineIdx === closeLineIdx) {
        if (enclosed.every((t) => t.kind === "block")) singleLineContainers.push(container);
      } else {
        multiLineContainers.push(container);
      }
    }
  }

  const lineRanges = [];
  let lrStart = 0;
  for (let k = 0; k < s.length; k++) {
    if (s[k] === "\n") {
      const lineEnd = k > 0 && s[k - 1] === "\r" ? k - 1 : k;
      lineRanges.push({ start: lrStart, end: lineEnd });
      lrStart = k + 1;
    }
  }
  lineRanges.push({ start: lrStart, end: s.length });
  const liveLine = (idx) =>
    idx >= 0 && idx < lineRanges.length ? jsxCleanChars.slice(lineRanges[idx].start, lineRanges[idx].end).join("") : "";
  const sliceInScope = (scopeStart, scopeEnd, idx) => {
    if (idx < 0 || idx >= lineRanges.length) return "";
    const a = Math.max(lineRanges[idx].start, scopeStart);
    const b = Math.min(lineRanges[idx].end, scopeEnd);
    return a < b ? jsxCleanChars.slice(a, b).join("") : "";
  };

  const preJsxCleanLines = jsxCleanChars.join("").split(/\r?\n/);
  const blockRe = /^\/\*\s*dsaf-ignore\s+([a-z0-9/_-]+)(?:\s+--\s*([\s\S]*?))?\s*\*\/$/i;
  const htmlRe = /^<!--\s*dsaf-ignore\s+([a-z0-9/_-]+)(?:\s+--\s*([\s\S]*?))?\s*-->$/i;
  const lineRe = /^\/\/\s*dsaf-ignore\s+([a-z0-9/_-]+)(?:\s+--\s*([^\r\n]*?))?\s*$/i;
  const anyCommentLineSet = new Set();
  for (const tok of allTokens) {
    const endOffset = typeof tok.end === "number" ? tok.end : tok.start + tok.text.length;
    const ts = offsetToLine(s, tok.start) - 1;
    const te = offsetToLine(s, Math.max(tok.start, endOffset - 1)) - 1;
    for (let li = ts; li <= te; li++) anyCommentLineSet.add(li);
  }
  const standaloneLineIndices = new Set();
  const isBareConnectorLine = (ln) => String(ln || "").replace(/&&|\|\||[{?:(]/g, "").trim().length === 0;
  const parsedToks = [];
  const malformed = [];
  Object.defineProperty(directives, "malformed", { value: malformed }); // non-enumerable: callers compare the array itself

  for (const tok of allTokens) {
    const trimmed = tok.text.trim();
    const m = tok.kind === "block" ? blockRe.exec(trimmed) : tok.kind === "html" ? htmlRe.exec(trimmed) : lineRe.exec(trimmed);
    if (!m) {
      // D5: a comment that starts with dsaf-ignore but does not parse (no rule, several rules, stray text) is reported, not dropped.
      if (/^(?:\/\*|<!--|\/\/)\s*dsaf-ignore(?![\w-])/i.test(trimmed)) malformed.push({ line: offsetToLine(s, tok.start) });
      continue;
    }
    const startLineIdx = offsetToLine(s, tok.start) - 1;
    const endOffset = typeof tok.end === "number" ? tok.end : tok.start + tok.text.length;
    const endLineIdx = offsetToLine(s, Math.max(tok.start, endOffset - 1)) - 1;
    parsedToks.push({ tok, m, startLineIdx, endLineIdx });
    if (tok.scopeStart === undefined) {
      const prelimStartHasCode = !isBareConnectorLine(preJsxCleanLines[startLineIdx]);
      const prelimEndHasCode = endLineIdx !== startLineIdx && !isBareConnectorLine(preJsxCleanLines[endLineIdx]);
      if (!prelimStartHasCode && !prelimEndHasCode) {
        for (let li = startLineIdx; li <= endLineIdx; li++) standaloneLineIndices.add(li);
      }
    }
  }

  if (allowJsxBraces) {
    const allContainers = [...singleLineContainers, ...multiLineContainers];
    const jsxChildBraceStarts =
      parsedMarkupCtx?.jsxChildBraceStarts ||
      (allContainers.length > 0 ? scanMarkupContexts(cleaned, sfcScanOpts).jsxChildBraceStarts : new Set());
    const isCommentOnlySingleLine = (idx) => singleContainerLineSet.has(idx) && liveLine(idx).trim() === "";
    const beforeOkContainers = [];
    allContainers.sort((a, b) => a.openPos - b.openPos);
    for (const c of allContainers) {
      if (jsxChildBraceStarts.has(c.openPos)) {
        c.beforeOk = true;
        beforeOkContainers.push(c);
        continue;
      }
      let bPos = c.openPos - 1;
      while (bPos >= 0) {
        while (bPos >= 0 && /\s/.test(jsxCleanChars[bPos])) bPos--;
        if (bPos < 0) break;
        let skipped = false;
        for (let ci = beforeOkContainers.length - 1; ci >= 0; ci--) {
          const pc = beforeOkContainers[ci];
          if (bPos >= pc.openPos && bPos <= pc.closePos) {
            bPos = pc.openPos - 1;
            skipped = true;
            break;
          }
        }
        if (!skipped) break;
      }
      if (bPos < 0) {
        c.beforeOk = true;
        beforeOkContainers.push(c);
        continue;
      }
      const prevLineBegin = s.lastIndexOf("\n", bPos) + 1;
      const beforeTokTrim = jsxCleanChars.slice(prevLineBegin, bPos + 1).join("").trim();
      if (!beforeTokTrim || beforeTokTrim === "---" || /(?:&&|\|\||[>({[?:,;]|=>|\breturn)$/.test(beforeTokTrim)) {
        c.beforeOk = true;
        beforeOkContainers.push(c);
      }
    }
    allContainers.sort((a, b) => b.openPos - a.openPos);
    for (const c of allContainers) {
      if (!c.beforeOk) continue;
      const closeLineEnd = c.closeLineIdx < lineRanges.length ? lineRanges[c.closeLineIdx].end : s.length;
      const afterSameLine = jsxCleanChars.slice(c.closePos + 1, closeLineEnd).join("").trim();
      if (afterSameLine !== "") {
        if (/^[<{]/.test(afterSameLine) || jsxChildBraceStarts.has(c.openPos)) {
          jsxCleanChars[c.openPos] = " ";
          jsxCleanChars[c.closePos] = " ";
          if (c.isSingle) {
            singleContainerLineSet.add(c.openLineIdx);
          } else {
            c.validJsx = true;
            c.targetIdx = c.closeLineIdx;
            for (let li = c.openLineIdx; li <= c.closeLineIdx; li++) {
              if (liveLine(li).trim() === "") multiContainerLineSet.add(li);
            }
            for (const t of c.enclosed) tokenToMultiContainer.set(t, c);
          }
        }
        continue;
      }
      let afterCloseIdx = c.closeLineIdx + 1;
      while (
        afterCloseIdx < preJsxCleanLines.length &&
        (standaloneLineIndices.has(afterCloseIdx) ||
          multiContainerLineSet.has(afterCloseIdx) ||
          isCommentOnlySingleLine(afterCloseIdx) ||
          /^\s*$/.test(liveLine(afterCloseIdx)))
      ) {
        afterCloseIdx++;
      }
      const afterCloseTrim = afterCloseIdx < lineRanges.length ? liveLine(afterCloseIdx).trim() : "";
      if (afterCloseTrim && (/^[<{]/.test(afterCloseTrim) || jsxChildBraceStarts.has(c.openPos))) {
        jsxCleanChars[c.openPos] = " ";
        jsxCleanChars[c.closePos] = " ";
        c.validJsx = true;
        c.targetIdx = afterCloseIdx;
        if (c.isSingle) {
          singleContainerLineSet.add(c.openLineIdx);
        } else {
          for (let li = c.openLineIdx; li <= c.closeLineIdx; li++) {
            if (liveLine(li).trim() === "") multiContainerLineSet.add(li);
          }
        }
        for (const t of c.enclosed) tokenToMultiContainer.set(t, c);
      }
    }
  }

  const finalCleanLines = jsxCleanChars.join("").split(/\r?\n/);
  standaloneLineIndices.clear();
  const commentOnlyLines = new Set();
  for (let li = 0; li < finalCleanLines.length; li++) {
    if ((anyCommentLineSet.has(li) || singleContainerLineSet.has(li) || multiContainerLineSet.has(li)) && (finalCleanLines[li] || "").trim() === "") {
      commentOnlyLines.add(li);
    }
  }

  for (const pt of parsedToks) {
    const { tok, m, startLineIdx, endLineIdx } = pt;
    const hasScope = tok.scopeStart !== undefined;
    const startHasCode = hasScope
      ? !isBareConnectorLine(sliceInScope(tok.scopeStart, tok.scopeEnd, startLineIdx))
      : !isBareConnectorLine(finalCleanLines[startLineIdx]);
    const endHasCode =
      endLineIdx !== startLineIdx &&
      (hasScope
        ? !isBareConnectorLine(sliceInScope(tok.scopeStart, tok.scopeEnd, endLineIdx))
        : !isBareConnectorLine(finalCleanLines[endLineIdx]));
    const lineIsInline = startHasCode || endHasCode;
    if (!lineIsInline && !hasScope) {
      for (let li = startLineIdx; li <= endLineIdx; li++) standaloneLineIndices.add(li);
    }
    const rawRule = m[1];
    const rawReason = (m[2] ?? "").replace(/\s+/g, " ").trim();
    const ruleId = normalizeRuleId(rawRule);
    const scopeEndLineIdx = hasScope ? offsetToLine(s, Math.max(tok.scopeStart, tok.scopeEnd - 1)) - 1 : -1;
    directives.push({
      ruleId,
      reason: rawReason,
      line: startLineIdx + 1,
      endLine: endLineIdx + 1,
      isInline: lineIsInline,
      multiContainer: tokenToMultiContainer.get(tok) || null,
      scopeStart: tok.scopeStart,
      scopeEnd: tok.scopeEnd,
      scopeEndLineIdx,
      targetLine: lineIsInline ? (!startHasCode && endHasCode ? endLineIdx + 1 : startLineIdx + 1) : endLineIdx + 2,
      used: false,
      rejected: false,
    });
  }
  const hasCommentInScopeOnLine = (scopeStart, scopeEnd, lineIdx) => {
    if (lineIdx < 0 || lineIdx >= lineRanges.length) return false;
    const la = Math.max(lineRanges[lineIdx].start, scopeStart);
    const lb = Math.min(lineRanges[lineIdx].end, scopeEnd);
    if (la > lb) return false;
    return allTokens.some((tok) => {
      const tEnd = typeof tok.end === "number" ? tok.end : tok.start + tok.text.length;
      if (tok.start < scopeStart || tEnd > scopeEnd) return false;
      return la < lb ? tok.start < lb && tEnd > la : tok.start < la && tEnd > la;
    });
  };
  for (const d of directives) {
    if (d.isInline) continue;
    if (d.scopeStart !== undefined) {
      let nextIdx = d.endLine;
      while (
        nextIdx <= d.scopeEndLineIdx &&
        hasCommentInScopeOnLine(d.scopeStart, d.scopeEnd, nextIdx) &&
        sliceInScope(d.scopeStart, d.scopeEnd, nextIdx).trim() === ""
      ) {
        nextIdx++;
      }
      d.targetLine =
        nextIdx <= d.scopeEndLineIdx && sliceInScope(d.scopeStart, d.scopeEnd, nextIdx).trim() !== ""
          ? nextIdx + 1
          : d.line;
    } else if (d.multiContainer?.validJsx && d.multiContainer.targetIdx >= 0) {
      d.targetLine = d.multiContainer.targetIdx + 1;
    } else {
      let nextIdx = d.endLine;
      while (nextIdx < finalCleanLines.length && (standaloneLineIndices.has(nextIdx) || commentOnlyLines.has(nextIdx))) {
        nextIdx++;
      }
      d.targetLine = nextIdx + 1;
    }
  }
  return directives;
}

function normalizeRuleId(rawRuleId) {
  const clean = String(rawRuleId || "").trim().toLowerCase();
  if (!clean) return "dsaf/unknown";
  return clean.includes("/") ? clean : `dsaf/${clean}`;
}

export function applyIgnores(findings, rawContent, filePath, options = {}) {
  const directives = parseInlineIgnores(rawContent, { filePath });
  const evaluatedRules = options.evaluatedRules
    ? new Set([...options.evaluatedRules].map((r) => normalizeRuleId(r)))
    : null;
  const active = [];
  const waived = [];
  const extraFindings = [];
  const rejectedDirs = new Set();

  for (const f of findings) {
    const ruleId = normalizeRuleId(typeof f.ruleId === "string" ? f.ruleId : "");
    const meta = Object.prototype.hasOwnProperty.call(RULE_CATALOG, ruleId) ? RULE_CATALOG[ruleId] : null;
    const tier = resolveFindingTier(f, meta);
    const rawSev = typeof f.severity === "string" ? f.severity.trim().toLowerCase() : "";
    const severity = tier === "floor" ? "error" : rawSev || meta?.defaultLevel || "warning";
    const parsedLine = typeof f.line === "string" && /^\s*\d+\s*$/.test(f.line) ? Number(f.line.trim()) : f.line;
    const normLine = Number.isInteger(parsedLine) && parsedLine >= 1 ? parsedLine : f.line;
    const norm = { ...f, ruleId, file: f.file || filePath, line: normLine, tier, severity };

    const matchingDir = directives.find(
      (d) => d.ruleId === norm.ruleId && ((norm.line >= d.line && norm.line <= d.endLine) || d.targetLine === norm.line)
    );

    if (!matchingDir) {
      active.push(norm);
      continue;
    }

    if (tier === "floor") {
      active.push(norm);
      if (!rejectedDirs.has(matchingDir)) {
        rejectedDirs.add(matchingDir);
        matchingDir.rejected = true;
        extraFindings.push({
          file: filePath,
          line: matchingDir.line,
          ruleId: "dsaf/floor-waiver-rejected",
          tier: "floor",
          severity: "error",
          targetRuleId: norm.ruleId,
          message: `Cannot waive Floor rule '${norm.ruleId}' via dsaf-ignore; fix the underlying Floor defect.`,
        });
      }
      continue;
    }

    if (isBoilerplateReason(matchingDir.reason)) {
      active.push(norm);
      if (!rejectedDirs.has(matchingDir)) {
        rejectedDirs.add(matchingDir);
        matchingDir.rejected = true;
        extraFindings.push({
          file: filePath,
          line: matchingDir.line,
          ruleId: "dsaf/waiver-reason-weak",
          tier: "reflex",
          severity: "warning",
          targetRuleId: norm.ruleId,
          message: `Reflex waiver for '${norm.ruleId}' requires concrete justification (-- <reason >= 12 chars>).`,
        });
      }
      continue;
    }

    matchingDir.used = true;
    waived.push({ ...norm, waiverReason: matchingDir.reason, waiverLine: matchingDir.line });
  }

  // D5: malformed directives and unknown rule ids are always reported (warning), with or without --report-unused-ignores.
  for (const bad of directives.malformed || []) {
    extraFindings.push({
      file: filePath,
      line: bad.line,
      ruleId: "dsaf/waiver-malformed",
      tier: "reflex",
      severity: "warning",
      message: "Malformed dsaf-ignore comment waives nothing; write `dsaf-ignore dsaf/<rule-id> -- <reason>` with exactly one rule id.",
    });
  }
  const unusedIgnores = [];
  for (const d of directives) {
    if (!d.used && !d.rejected) {
      if (evaluatedRules && Object.prototype.hasOwnProperty.call(RULE_CATALOG, d.ruleId) && !evaluatedRules.has(d.ruleId)) {
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(RULE_CATALOG, d.ruleId)) {
        const unknown = {
          file: filePath,
          line: d.line,
          ruleId: "dsaf/waiver-malformed",
          tier: "reflex",
          severity: "warning",
          targetRuleId: d.ruleId,
          message: `dsaf-ignore names unknown rule '${d.ruleId}' and waives nothing; check the id against \`dsaf rules\`.`,
        };
        unusedIgnores.push(unknown);
        extraFindings.push(unknown);
        continue;
      }
      const rangeStr =
        d.isInline && d.line === d.endLine
          ? String(d.line)
          : `${d.line}..${d.isInline ? d.endLine : d.targetLine}`;
      const stale = {
        file: filePath,
        line: d.line,
        ruleId: "dsaf/unused-ignore",
        tier: "finish",
        severity: "warning",
        targetRuleId: d.ruleId,
        message: `Unused dsaf-ignore directive for '${d.ruleId}' (no matching finding on line ${rangeStr}).`,
      };
      unusedIgnores.push(stale);
      if (options.reportUnusedIgnores) {
        extraFindings.push(stale);
      }
    }
  }

  const allActive = [...active, ...extraFindings];
  return {
    active: allActive,
    waived,
    unusedIgnores,
    counts: {
      floor: allActive.filter((x) => x.tier === "floor").length,
      reflex: allActive.filter((x) => x.tier === "reflex").length,
      finish: allActive.filter((x) => x.tier === "finish").length,
      waived: waived.length,
      unusedIgnores: unusedIgnores.length,
    },
  };
}

// ── D5: central waiver file (.dsaf/waivers.json) ─────────────────────────────────────────────────────────────────────
export const WAIVERS_FILE = ".dsaf/waivers.json";
const WAIVER_KEYS = ["rule", "files", "file", "snippetHash", "reason", "owner", "expires", "ticket", "approvedBy"];

/** Today as YYYY-MM-DD (UTC); SOURCE_DATE_EPOCH pins it for reproducible runs and tests. */
export function waiverToday(env = process.env) {
  const epoch = Number(env.SOURCE_DATE_EPOCH);
  return new Date(env.SOURCE_DATE_EPOCH && Number.isFinite(epoch) ? epoch * 1000 : Date.now()).toISOString().slice(0, 10);
}

/** Hash for a `file` + `snippetHash` waiver: SHA-256 of the finding's source line, trimmed. */
export function waiverSnippetHash(lineText) {
  return createHash("sha256").update(String(lineText).trim()).digest("hex");
}

const isIsoDay = (v) => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
};

/** Validate the `waivers` array of .dsaf/waivers.json. Throws an Error naming the entry on any problem (CLI: exit 2). */
export function parseWaivers(json, label = WAIVERS_FILE) {
  const list = Array.isArray(json) ? json : json && typeof json === "object" ? json.waivers ?? [] : null;
  if (!Array.isArray(list)) throw new Error(`${label}: must be { "waivers": [ ... ] }`);
  const entries = [];
  list.forEach((e, index) => {
    const name = `${label}: waivers[${index}]${e && typeof e.rule === "string" ? ` (${e.rule})` : ""}`;
    const fail = (msg) => {
      throw new Error(escCtl(`${name}: ${msg}`)); // rule ids and keys come from the waiver file
    };
    if (!e || typeof e !== "object" || Array.isArray(e)) fail("must be an object");
    // ponytail: scorecard waivers ({ id, tier, reason, guard, evidence }) share this file and are not gate waivers; they are
    // left to compute-scorecard/doctor. Give them their own file if the two shapes ever need to diverge further.
    if (e.id !== undefined && e.rule === undefined) return;
    for (const k of Object.keys(e)) if (!WAIVER_KEYS.includes(k)) fail(`unknown key "${k}" (allowed: ${WAIVER_KEYS.join(", ")})`);
    const str = (k) => typeof e[k] === "string" && e[k].trim() !== "";
    if (!str("rule")) fail(`"rule" is required (a rule id such as "dsaf/hardcoded-color")`);
    const rule = normalizeRuleId(e.rule);
    const cat = Object.prototype.hasOwnProperty.call(RULE_CATALOG, rule) ? RULE_CATALOG[rule] : null;
    if (!cat && !rule.startsWith("axe/")) fail(`unknown rule id "${e.rule}"`);
    if (cat?.basis === "meta") fail(`rule "${rule}" reports on the tool or on waivers themselves and cannot be waived`);
    const files = typeof e.files === "string" ? [e.files] : e.files;
    if (e.files !== undefined && !(Array.isArray(files) && files.length > 0 && files.every((g) => typeof g === "string" && g.trim() !== ""))) {
      fail(`"files" must be a glob or a non-empty array of globs`);
    }
    const hash = typeof e.snippetHash === "string" ? e.snippetHash.replace(/^sha256:/, "").toLowerCase() : "";
    if (e.files !== undefined ? e.file !== undefined || e.snippetHash !== undefined : !(str("file") && /^[0-9a-f]{64}$/.test(hash))) {
      fail(`needs either "files" (glob) or "file" plus "snippetHash" (SHA-256 of the trimmed source line)`);
    }
    if (!str("reason")) fail(`"reason" is required`);
    if (isBoilerplateReason(e.reason)) fail(`"reason" must be a concrete justification (at least 12 characters, not boilerplate)`);
    if (!str("owner")) fail(`"owner" is required`);
    if (e.expires !== undefined && !isIsoDay(e.expires)) fail(`"expires" must be a real date written YYYY-MM-DD`);
    for (const k of ["ticket", "approvedBy"]) if (e[k] !== undefined && !str(k)) fail(`"${k}" must be a non-empty string`);
    entries.push({
      index,
      rule,
      ...(e.files !== undefined ? { files } : { file: e.file.replace(/\\/g, "/").replace(/^\.\//, ""), snippetHash: hash }),
      reason: e.reason.trim(),
      owner: e.owner.trim(),
      ...(e.expires !== undefined ? { expires: e.expires } : {}),
      ...(e.ticket !== undefined ? { ticket: e.ticket.trim() } : {}),
      ...(e.approvedBy !== undefined ? { approvedBy: e.approvedBy.trim() } : {}),
    });
  });
  return entries;
}

/** Nearest .dsaf/waivers.json from the target up to the repository root (same walk as dsaf.config.json), or null. */
export function loadWaivers(startDir) {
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
  for (const cur of chain) {
    const file = join(cur, ".dsaf", "waivers.json");
    if (existsSync(file)) {
      // The waiver file is policy: a link that leaves the tree is refused instead of followed.
      const real = realpathSync(file);
      if (real !== join(realpathSync(cur), ".dsaf", "waivers.json")) throw new Error(`${file}: must be a regular file inside the project, not a link`);
      let json;
      try {
        json = JSON.parse(readFileSync(real, "utf8"));
      } catch (err) {
        throw new Error(`${file}: cannot be read as JSON (${escCtl(err.message)})`);
      }
      return { path: file, dir: cur, entries: parseWaivers(json, file) };
    }
  }
  return null;
}

/**
 * Apply central waivers to already profiled findings. An expired entry waives nothing and is reported as
 * dsaf/waiver-expired; a Floor finding is waived only with policy `allowFloorWaivers` plus `approvedBy` and `expires`.
 * `absPath(finding)` resolves a finding's file; paths are matched relative to the directory that holds `.dsaf/`.
 */
export function applyCentralWaivers(findings, waivers, opts = {}) {
  const summary = { waived: 0, expired: 0, expiringSoon: 0 };
  if (!waivers || waivers.entries.length === 0) return { active: findings, waived: [], summary };
  const today = opts.today || waiverToday();
  const soon = new Date(Date.parse(`${today}T00:00:00Z`) + 30 * 86_400_000).toISOString().slice(0, 10);
  const absPath = opts.absPath || ((f) => resolve(waivers.dir, String(f.file || "")));
  const who = (e) => `owner ${e.owner}${e.ticket ? `, ticket ${e.ticket}` : ""}`;
  const trail = (e) => ({
    owner: e.owner,
    ...(e.expires ? { expires: e.expires } : {}),
    ...(e.ticket ? { ticket: e.ticket } : {}),
    ...(e.approvedBy ? { approvedBy: e.approvedBy } : {}),
  });
  const scope = (e) => (e.files ? e.files.join(", ") : e.file);
  const extra = [];
  const report = (e, ruleId, message, tier = "floor") =>
    extra.push({ file: WAIVERS_FILE, line: 1, ruleId, tier, severity: tier === "floor" ? "error" : "warning", targetRuleId: e.rule, message, ...trail(e) });
  const live = [];
  const expired = [];
  for (const e of waivers.entries) {
    if (e.expires && e.expires < today) {
      summary.expired++;
      expired.push({ e, match: e.files ? ignoreMatcher({ ignores: e.files }) : null });
    } else {
      if (e.expires && e.expires <= soon) summary.expiringSoon++;
      live.push({ e, match: e.files ? ignoreMatcher({ ignores: e.files }) : null });
    }
  }
  const linesByFile = new Map();
  const lineHash = (abs, line) => {
    if (!linesByFile.has(abs)) {
      let lines = [];
      try {
        lines = readFileSync(abs, "utf8").split(/\r?\n/);
      } catch {
        // unreadable file: nothing to hash, so the waiver does not match
      }
      linesByFile.set(abs, lines);
    }
    const text = linesByFile.get(abs)[Number(line) - 1];
    return text === undefined ? "" : waiverSnippetHash(text);
  };
  const covers = ({ e, match }, f, abs, rel) => e.rule === f.ruleId && (match ? match(rel) : rel === e.file && lineHash(abs, f.line) === e.snippetHash);
  const located = findings.map((f) => {
    const abs = absPath(f);
    return { f, abs, rel: relative(waivers.dir, abs).replace(/\\/g, "/") };
  });
  // An expired entry is a warning, never a gate failure of its own: the findings it used to waive are active again at
  // their own tier, and an entry that matches nothing is only stale configuration.
  for (const x of expired) {
    const back = located.filter(({ f, abs, rel }) => covers(x, f, abs, rel)).length;
    report(
      x.e,
      "dsaf/waiver-expired",
      `Waiver for '${x.e.rule}' on ${scope(x.e)} expired on ${x.e.expires} (${who(x.e)}); ${back > 0 ? `${back} finding(s) it covered are active again. Fix them or renew the entry.` : "it matches no finding. Delete the entry."}`,
      "reflex"
    );
  }
  const active = [];
  const waived = [];
  const rejected = new Set();
  for (const { f, abs, rel } of located) {
    const hit = live.find((x) => covers(x, f, abs, rel));
    if (!hit) {
      active.push(f);
      continue;
    }
    const e = hit.e;
    if (f.tier === "floor") {
      const why = !opts.allowFloorWaivers
        ? `the policy file does not set "allowFloorWaivers": true (dsaf.config.json)`
        : !e.approvedBy
        ? `the entry has no "approvedBy"`
        : !e.expires
        ? `the entry has no "expires"`
        : "";
      if (why) {
        active.push(f);
        if (!rejected.has(e)) {
          rejected.add(e);
          report(e, "dsaf/floor-waiver-rejected", `Cannot waive Floor rule '${e.rule}' on ${scope(e)} (${who(e)}): ${why}.`);
        }
        continue;
      }
    }
    waived.push({ ...f, waiverReason: e.reason, waiverSource: WAIVERS_FILE, ...trail(e) });
  }
  summary.waived = waived.length;
  return { active: [...active, ...extra], waived, summary };
}

function normalizeSarifLevel(level) {
  const v = String(level || "warning").toLowerCase();
  if (v === "error") return "error";
  if (v === "note" || v === "info") return "note";
  if (v === "none") return "none";
  return "warning";
}

function relativeToRepoRoot(filePath, repoRoot) {
  if (!repoRoot) return String(filePath);
  const rawStr = String(filePath);
  if (process.platform !== "win32" && (/^[a-zA-Z]:[\\/]/.test(rawStr) || /^\\\\[^\\]/.test(rawStr))) return rawStr;
  const rawRoot = resolve(repoRoot);
  const rawTarget = resolve(rawRoot, rawStr);
  const isOutside = (rel) => rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel);
  const relRaw = relative(rawRoot, rawTarget);
  if (!isOutside(relRaw)) return relRaw;
  let realRoot = canonPathSimple(rawRoot);
  let realTarget = canonPathSimple(rawTarget);
  try {
    realRoot = resolvePathFollowingSymlinks(null, rawRoot, "repoRoot");
    realTarget = resolvePathFollowingSymlinks(null, rawTarget, "filePath");
  } catch {}
  const relReal = relative(realRoot, realTarget);
  if (!isOutside(relReal)) return relReal;
  return relRaw;
}

function toPosixPath(filePath, repoRoot) {
  if (!filePath) return "unknown";
  let raw = String(filePath);
  if (/^(?:https?:\/\/|data:|cdp:\/\/)/i.test(raw)) return raw;
  if (/^file:/i.test(raw)) {
    try {
      const u = new URL(raw);
      if (process.platform !== "win32" && u.hostname && u.hostname.toLowerCase() !== "localhost") {
        raw = `//${u.hostname}${decodeURIComponent(u.pathname)}`;
      } else {
        raw = fileURLToPath(u);
        if (process.platform !== "win32" && /^\/[a-zA-Z]:\//.test(raw)) raw = raw.slice(1);
      }
    } catch {}
  }
  const skipRel = process.platform !== "win32" && raw.startsWith("//") && !raw.startsWith("///");
  const absOrRel = skipRel ? raw : repoRoot ? relativeToRepoRoot(raw, repoRoot) : raw;
  const posix = String(absOrRel).replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  return posix || ".";
}

function toPosixUri(filePath, repoRoot) {
  if (!filePath) return "unknown";
  let raw = String(filePath);
  if (/^https?:\/\//i.test(raw)) {
    try { return new URL(raw).href; } catch { return raw; }
  }
  if (/^(?:data:|cdp:\/\/)/i.test(raw)) return raw;
  if (/^file:/i.test(raw)) {
    try {
      const u = new URL(raw);
      if (process.platform !== "win32" && u.hostname && u.hostname.toLowerCase() !== "localhost") {
        raw = `//${u.hostname}${decodeURIComponent(u.pathname)}`;
      } else {
        raw = fileURLToPath(u);
        if (process.platform !== "win32" && /^\/[a-zA-Z]:\//.test(raw)) raw = raw.slice(1);
      }
    } catch {
      return raw;
    }
  }
  const skipRel = process.platform !== "win32" && raw.startsWith("//") && !raw.startsWith("///");
  const absOrRel = skipRel ? raw : repoRoot ? relativeToRepoRoot(raw, repoRoot) : raw;
  const posix = String(absOrRel).replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!posix) return ".";
  if (/^[a-zA-Z]:\//.test(posix)) {
    const drive = posix.slice(0, 2);
    const rest = posix
      .slice(3)
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    return "file:" + "///" + `${drive}/${rest}`;
  }
  if (posix.startsWith("//")) {
    const uncParts = posix
      .slice(2)
      .split("/")
      .filter((seg, idx) => idx === 0 || seg !== "")
      .map((seg) => encodeURIComponent(seg));
    return "file:" + "//" + uncParts.join("/");
  }
  if (posix.startsWith("/")) {
    try {
      return pathToFileURL(absOrRel).href;
    } catch {
      return posix;
    }
  }
  return posix
    .split("/")
    .map((seg) => (seg === ".." || seg === "." ? seg : encodeURIComponent(seg)))
    .join("/");
}

function resolveCatalogRule(rawRuleId) {
  const trimmed = String(rawRuleId || "").trim() || "dsaf/unknown";
  const lower = trimmed.toLowerCase();
  const norm = normalizeRuleId(trimmed);
  const cat = Object.prototype.hasOwnProperty.call(RULE_CATALOG, trimmed)
    ? RULE_CATALOG[trimmed]
    : Object.prototype.hasOwnProperty.call(RULE_CATALOG, lower)
    ? RULE_CATALOG[lower]
    : Object.prototype.hasOwnProperty.call(RULE_CATALOG, norm)
    ? RULE_CATALOG[norm]
    : null;
  return { ruleId: cat ? cat.id : norm, cat };
}

function resolveFindingTier(f, cat = null) {
  const rawTier = typeof f?.tier === "string" ? f.tier.trim().toLowerCase() : "";
  const validCallerTier = rawTier === "floor" || rawTier === "reflex" || rawTier === "finish" ? rawTier : "";
  // A catalog Floor rule is Floor whatever the caller says, unless a gate profile demoted it (applyGateProfile).
  const demotedByProfile = typeof f?.demotedBy === "string" && /^(?:profile|rule-set):/.test(f.demotedBy);
  return cat?.tier === "floor" && !demotedByProfile ? "floor" : validCallerTier || cat?.tier || "reflex";
}

function sarifFingerprint(seen, ruleId, uri, identity) {
  const key = `${ruleId}\u0000${uri}\u0000${identity}`;
  const n = (seen.get(key) || 0) + 1;
  seen.set(key, n);
  return createHash("sha256").update(`${key}\u0000${n}`).digest("hex").slice(0, 32);
}

/** Nearest ancestor (or the path itself) holding a `.git` entry; null outside a git checkout. */
export function findGitRoot(startDir) {
  for (let dir = resolve(String(startDir || ".")); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

/** A6: a path for machine-readable output — from the git root, or "." for a target outside any checkout; never absolute. */
export function portableTargetPath(targetPath) {
  const abs = resolve(String(targetPath || "."));
  const root = findGitRoot(abs);
  return root ? relative(root, abs).split(sep).join("/") || "." : ".";
}

export const SARIF_MAX_RESULTS_DEFAULT = 5000;
export function parseSarifMaxResults(value) {
  if (value === undefined || value === null) return undefined;
  if (!/^\d+$/.test(String(value).trim())) throw new Error(`Invalid --sarif-max-results '${value}'. Expected a whole number (0 disables the cap).`);
  return Number(value);
}

export function formatSarif(findings, { toolVersion = CI_REPORT_VERSION, repoRoot = null, maxResults = SARIF_MAX_RESULTS_DEFAULT } = {}) {
  // A7: finding paths are relative to the audit target; code scanning wants them from the repository root.
  const gitRoot = repoRoot ? findGitRoot(repoRoot) : null;
  const rootPrefix = gitRoot ? relative(gitRoot, resolve(repoRoot)).split(sep).map((seg) => encodeURIComponent(seg)).join("/") : "";
  const sarifLocation = (file) => {
    const uri = toPosixUri(file, repoRoot);
    const isRelative = uri !== "unknown" && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri) && !uri.startsWith("/");
    if (!isRelative) return { uri };
    const fromRoot = !rootPrefix || uri.startsWith("..") ? uri : uri === "." ? rootPrefix : `${rootPrefix}/${uri}`;
    return { uri: fromRoot, uriBaseId: "%SRCROOT%" };
  };
  const seenRules = new Map();
  for (const f of findings) {
    const { ruleId, cat } = resolveCatalogRule(f.ruleId);
    if (!seenRules.has(ruleId)) {
      const msgHelp = String(f.message ?? "").trim() || "Resolve DSAF finding.";
      const fallbackTier = resolveFindingTier(f, null);
      const rawSev = typeof f.severity === "string" ? f.severity.trim() : "";
      const fallbackLevel = fallbackTier === "floor" ? "error" : rawSev || "warning";
      seenRules.set(
        ruleId,
        cat || {
          id: ruleId,
          tier: fallbackTier,
          defaultLevel: normalizeSarifLevel(fallbackLevel),
          shortDescription: ruleId,
          help: msgHelp,
        }
      );
    }
  }

  const rules = [...seenRules.values()].map((r) => ({
    id: r.id,
    shortDescription: { text: r.shortDescription },
    help: { text: r.help },
    defaultConfiguration: { level: normalizeSarifLevel(r.defaultLevel) },
    ...(r.helpUri ? { helpUri: r.helpUri } : {}),
    properties: {
      tier: r.tier,
      ...(r.basis ? { basis: r.basis, tags: [r.basis, ...(r.standards || []).map((st) => `${st.spec} ${st.sc} (${st.level})`)] } : {}),
    },
  }));

  // A7: a stable identity per result so code scanning can track an alert across commits. It deliberately
  // leaves the line out (inserting a line above must not create a "new" alert) and numbers repeats instead.
  // ponytail: identity includes the message text; D6 (baseline v2) replaces it with a normalised snippet hash.
  const seenIdentity = new Map();
  const results = findings.map((f) => {
    const rawLine = Number(f.line);
    const line = Number.isFinite(rawLine) && rawLine >= 1 ? Math.floor(rawLine) : 1;
    const { ruleId, cat } = resolveCatalogRule(f.ruleId);
    const effTier = resolveFindingTier(f, cat);
    const rawSev = typeof f.severity === "string" ? f.severity.trim() : "";
    const effSev = effTier === "floor" ? "error" : rawSev || cat?.defaultLevel || "warning";
    const msgText = String(f.message ?? "").trim() || cat?.shortDescription || ruleId;
    const artifactLocation = sarifLocation(f.file);
    const rawCol = Number(f.column ?? f.col);
    return {
      ruleId,
      level: normalizeSarifLevel(effSev),
      message: { text: msgText },
      locations: [
        {
          physicalLocation: {
            artifactLocation,
            region: { startLine: line, ...(Number.isInteger(rawCol) && rawCol >= 1 ? { startColumn: rawCol } : {}) },
          },
        },
      ],
      partialFingerprints: { "dsafFinding/v1": sarifFingerprint(seenIdentity, ruleId, artifactLocation.uri, f.selector || msgText) },
      properties: {
        tier: effTier,
        ...(f.selector ? { selector: f.selector } : {}),
        ...(Array.isArray(f.states) && f.states.length ? { states: f.states } : {}),
        ...(f.demotedBy ? { demotedBy: f.demotedBy } : {}),
      },
    };
  });

  // A7 result cap: code-scanning importers reject or truncate very large runs; keep the most severe and say what was cut.
  const cap = Number.isInteger(maxResults) && maxResults > 0 ? maxResults : Infinity;
  const dropped = Math.max(0, results.length - cap);
  const levelRank = { error: 0, warning: 1, note: 2, none: 3 };
  const keptResults = dropped ? results.map((r, i) => [r, i]).sort((a, b) => levelRank[a[0].level] - levelRank[b[0].level] || a[1] - b[1]).slice(0, cap).map(([r]) => r) : results;

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        originalUriBaseIds: { "%SRCROOT%": { description: { text: "Repository root (git top-level); the audit target when it is not inside a git checkout." } } },
        ...(dropped
          ? {
              invocations: [
                {
                  executionSuccessful: true,
                  toolExecutionNotifications: [
                    {
                      descriptor: { id: "dsaf/sarif-results-truncated" },
                      level: "warning",
                      message: { text: `${dropped} of ${results.length} results were dropped by the SARIF result cap (${cap}); the most severe were kept. Raise it with --sarif-max-results <n> (0 = no cap).` },
                    },
                  ],
                },
              ],
            }
          : {}),
        tool: {
          driver: {
            name: "DSAF",
            version: toolVersion,
            informationUri: "https://cyberskill-official.github.io/dsaf/",
            rules,
          },
        },
        automationDetails: { id: "dsaf/" },
        results: keptResults,
      },
    ],
  };
}

function escapeGithubData(str) {
  return escLogLine(
    String(str || "")
      .replaceAll("%", "%25")
      .replaceAll("\r", "%0D")
      .replaceAll("\n", "%0A")
  );
}

function escapeGithubProp(str) {
  return escapeGithubData(str).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

export function formatGithubAnnotations(findings, { repoRoot = null } = {}) {
  return findings
    .map((f) => {
      const file = escapeGithubProp(toPosixPath(f.file, repoRoot));
      const rawLine = Number(f.line);
      const line = Number.isFinite(rawLine) && rawLine >= 1 ? Math.floor(rawLine) : 1;
      const { ruleId, cat } = resolveCatalogRule(f.ruleId);
      const title = escapeGithubProp(ruleId);
      const effTier = resolveFindingTier(f, cat);
      const rawSev = typeof f.severity === "string" ? f.severity.trim() : "";
      const effSev = effTier === "floor" ? "error" : rawSev || cat?.defaultLevel || "warning";
      const sev = effSev.toLowerCase();
      const cmd = sev === "error" ? "error" : sev === "note" || sev === "info" ? "notice" : "warning";
      const tierStr = effSev ? effTier.toUpperCase() : "REFLEX";
      const msgText = String(f.message ?? "").trim() || cat?.shortDescription || ruleId;
      const msg = escapeGithubData(`[${tierStr}] ${msgText}`);
      const col = Number.isInteger(f.column) && f.column >= 1 ? `,col=${f.column}` : "";
      return `::${cmd} file=${file},line=${line}${col},title=${title}::${msg}`;
    })
    .join("\n");
}

function denseOneLine(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value)
    .replace(/[\r\n]+/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function formatDenseFindingLine(f, repoRoot, opts = {}) {
  const { ruleId, cat } = resolveCatalogRule(f?.ruleId);
  const tier = resolveFindingTier(f, cat);
  const locFile = f?.file ? toPosixPath(f.file, repoRoot) : f?.storyId || f?.route || f?.url || "global";
  const rawLine = Number(f?.line);
  const line = Number.isFinite(rawLine) && rawLine >= 1 ? Math.floor(rawLine) : 1;
  const loc = f?.file ? `${locFile}:${line}` : locFile;

  const measured =
    f?.measured !== undefined
      ? f.measured
      : f?.actual !== undefined
      ? f.actual
      : f?.wcagRatio !== undefined
      ? `wcag=${f.wcagRatio}:1${f.apcaLc !== undefined ? `,Lc=${f.apcaLc}` : ""}`
      : f?.expr !== undefined
      ? f.expr
      : f?.value !== undefined
      ? f.value
      : f?.prop !== undefined
      ? f.prop
      : undefined;

  const expected =
    f?.expected !== undefined
      ? f.expected
      : f?.requiredWcag !== undefined
      ? `wcag>=${f.requiredWcag}:1`
      : f?.nearestToken !== undefined
      ? f.nearestToken
      : f?.replacement !== undefined
      ? f.replacement
      : undefined;

  const parts = [tier, ruleId, loc];
  if (f?.file && f?.storyId) parts.push(`story=${denseOneLine(f.storyId)}`);
  if (f?.file && f?.route) parts.push(`route=${denseOneLine(f.route)}`);
  if (Array.isArray(f?.personaIds) && f.personaIds.length > 0) {
    parts.push(`p=${f.personaIds.join(",")}`);
  }
  if (measured !== undefined) parts.push(`m=${denseOneLine(measured)}`);
  if (expected !== undefined) parts.push(`e=${denseOneLine(expected)}`);
  const msgStr = denseOneLine(f?.message);
  if (msgStr) parts.push(msgStr);
  const fixStr = denseOneLine(f?.fix);
  if (fixStr) parts.push(`fix=${fixStr}`);
  const explicitHelp = denseOneLine(f?.help || f?.suggestion);
  const helpStr = explicitHelp || ((!fixStr && (!msgStr || opts.includeCatalogHelp) && cat?.help) ? denseOneLine(cat.help) : "");
  if (helpStr) parts.push(`help=${helpStr}`);
  return parts.join("|");
}

function resolveDenseFindingsLists(payload) {
  if (Array.isArray(payload)) {
    return { active: payload, waived: [], unused: [] };
  }
  const active = Array.isArray(payload.ciFindings)
    ? payload.ciFindings
    : Array.isArray(payload.ciFindings?.active)
    ? payload.ciFindings.active
    : Array.isArray(payload.active)
    ? payload.active
    : Array.isArray(payload.findings)
    ? payload.findings
    : [];
  const waived = Array.isArray(payload.ciFindings?.waived)
    ? payload.ciFindings.waived
    : Array.isArray(payload.waived)
    ? payload.waived
    : Array.isArray(payload.waivedFindings)
    ? payload.waivedFindings
    : [];
  const unused = Array.isArray(payload.ciFindings?.unusedIgnores)
    ? payload.ciFindings.unusedIgnores
    : Array.isArray(payload.unusedIgnores)
    ? payload.unusedIgnores
    : [];
  return { active, waived, unused };
}

function appendDensePayloadSections(lines, payload) {
  const r = payload.recon || (payload.recommendedMode && payload.topologyLabel ? payload : null);
  if (r) {
    const fws = (r.frameworks || r.stack?.frameworks || []).join(",") || "-";
    const dsPkgs = (r.designSystemPackages || r.stack?.designSystemPackages || []).join(",") || "-";
    lines.push(
      `RECON|mode=${r.recommendedMode || "P"}|surface=${r.surfaceMode || "persuade"}|maturity=${denseOneLine(r.estimatedMaturity || "-")}|fw=${fws}|ds=${dsPkgs}`
    );
  }
  const tok = payload.tokens || (payload.drift && payload.filesScanned ? payload : null);
  if (tok && tok.drift) {
    const d = tok.drift;
    const comp = d.tokenCompliancePct == null ? "N/A" : `${d.tokenCompliancePct}%`;
    lines.push(
      `TOKENS|ui=${tok.filesScanned?.uiAndStyle ?? 0}|dtcg=${tok.dtcgTokenCount ?? tok.dtcg?.tokenCount ?? 0}|compliance=${comp}|refs=${d.colorTokenRefs ?? 0}|hardcoded=${d.hardcodedColorHits ?? 0}|imp=${d.importantOverrides ?? 0}|offGrid=${d.offGridSpacingHits ?? 0}|orphans=${d.orphanCssVariableCount ?? 0}`
    );
    if (d.scaleClassification) {
      const sc = d.scaleClassification;
      lines.push(
        `SCALE|exact=${sc.exact?.length ?? 0}|near=${sc.near?.length ?? 0}|novel=${sc.novel?.length ?? 0}|unresolved=${sc.unresolved?.length ?? 0}`
      );
    }
    if (d.cssCensus) {
      const cc = d.cssCensus;
      lines.push(
        `CENSUS|z=${cc.uniqueZIndexes?.count ?? 0}|shadow=${cc.uniqueBoxShadows?.count ?? 0}|rad=${cc.uniqueBorderRadii?.count ?? 0}|fs=${cc.uniqueFontSizes?.count ?? 0}|spec=${cc.specificitySpikes?.count ?? 0}|oppPct=${cc.opportunityWeightedCompliancePct ?? "N/A"}`
      );
    }
  }
  const dm = payload.designMd && payload.schema !== "dsaf-ds-manifest/1" ? payload.designMd : payload.schema === "dsaf-design-md/1" ? payload : null;
  if (dm) {
    const passVal = dm.passed ?? dm.summary?.passed;
    const cf = dm.contrastFailures ?? dm.summary?.contrastFailures ?? 0;
    const pe = dm.pairsEvaluated ?? dm.contrast?.pairsEvaluated ?? 0;
    const gaps = dm.completenessGaps ?? dm.summary?.completenessGaps ?? 0;
    lines.push(
      `DESIGN_MD|file=${denseOneLine(dm.file || "DESIGN.md")}|fmt=${dm.format || dm.designMdFormat || "-"}|pass=${Boolean(passVal)}|contrastFail=${cf}/${pe}|gaps=${gaps}`
    );
  }
  const ad = payload.adoption || (payload.schema === "dsaf-adoption/1" ? payload : null);
  if (ad) {
    const adoptPct = ad.componentAdoptionPct == null ? "N/A" : `${ad.componentAdoptionPct}%`;
    const storyPct = ad.storyCoveragePct == null ? "N/A" : `${ad.storyCoveragePct}%`;
    lines.push(
      `ADOPTION|mode=${ad.mode || "?"}|pct=${adoptPct}|ds=${ad.dsInstances ?? 0}|raw=${ad.rawHtmlInstances ?? 0}|opp=${ad.totalOpportunities ?? 0}|spread=${ad.propsSpreadCount ?? 0}|inline=${ad.inlineStyleOverrides ?? 0}|cls=${ad.classNameColorSpacingOverrides ?? 0}|depr=${ad.deprecatedPropHits ?? 0}|stories=${storyPct}`
    );
  }
  const dc = payload.diffClassification || (payload.schema === "dsaf-diff-classifier/1" ? payload : null);
  if (dc) {
    const chFiles = Array.isArray(dc.changedFiles) ? dc.changedFiles : [];
    const shownFiles = chFiles.slice(0, 12).join(",") + (chFiles.length > 12 ? `,+${chFiles.length - 12}` : "");
    lines.push(
      `DIFF|bucket=${dc.bucket}|score=${dc.score}|appearanceOnly=${Boolean(dc.appearanceOnly)}|checks=${(dc.recommendedChecks || []).join(",")}|files=${shownFiles || "-"}`
    );
    if (Array.isArray(dc.interactionAffectingReasons) && dc.interactionAffectingReasons.length > 0) {
      lines.push(`DIFF_REASONS|${dc.interactionAffectingReasons.map((x) => denseOneLine(x)).join("; ")}`);
    }
  }
  const bd = payload.findingBaselineDiff || (payload.schema === "dsaf-baseline-diff/1" ? payload : null);
  if (bd) {
    lines.push(
      `BASELINE|pass=${Boolean(bd.passed)}|new=${bd.newCount ?? 0}|baselined=${bd.baselinedCount ?? 0}|resolved=${bd.resolvedCount ?? 0}|total=${bd.totalCurrent ?? 0}`
    );
  }
  if (payload.personas?.items) {
    const impacted = payload.personas.items.filter((p) => (p.impactedCount || 0) > 0);
    lines.push(
      `PERSONAS|count=${payload.personas.count}|src=${payload.personas.source || "signal"}|impacted=${impacted.map((p) => `${p.id}:${p.impactedCount}`).join(",") || "none"}`
    );
  } else if (payload.schema === "dsaf-personas/1" && Array.isArray(payload.personas)) {
    lines.push(`PERSONAS|count=${payload.personaCount ?? payload.personas.length}|uncapped=${Boolean(payload.uncapped)}`);
    for (const p of payload.personas) {
      lines.push(`P|${p.id}|${denseOneLine(p.axis)}|${denseOneLine(p.viewport)}|${denseOneLine(p.name)}`);
    }
  }
  if (payload.schema === "dsaf-doctor/1" && Array.isArray(payload.checks)) {
    lines.push(`DOCTOR|v=${payload.version || CI_REPORT_VERSION}|checks=${payload.checks.length}`);
    for (const c of payload.checks) {
      lines.push(`CHK|${c.id}|${c.status}|${denseOneLine(c.detail)}`);
    }
  }
  const fd = payload.figmaDiff || (payload.triangulationStatus ? payload : null);
  if (fd) {
    const s = fd.summary || {};
    lines.push(
      `FIGMA|status=${denseOneLine(fd.triangulationStatus)}|matched=${s.matchedCount ?? 0}/${s.figmaVariables ?? 0}|drift=${s.valueDriftCount ?? 0}|designOnly=${s.designOnlyCount ?? 0}|codeOnly=${s.codeOnlyCount ?? 0}`
    );
    if (fd.designMdDrift) {
      lines.push(
        `FIGMA_DESIGN_MD|checked=${fd.designMdDrift.checkedCount ?? 0}|mismatches=${fd.designMdDrift.valueMismatches?.length ?? 0}|missDm=${fd.designMdDrift.missingInDesignMd?.length ?? 0}|missCode=${fd.designMdDrift.missingInCode?.length ?? 0}`
      );
    }
  }
  if (payload.schema === "dsaf-ds-manifest/1") {
    const top = payload.topology || {};
    const toks = payload.tokens || {};
    const dmd = payload.designMd || {};
    const comps = payload.components || {};
    const grd = payload.guardrails || {};
    lines.push(
      `TOPOLOGY|mode=${top.mode || "P"}|surface=${top.surfaceMode || "persuade"}|maturity=${denseOneLine(top.maturity || "-")}|fw=${(top.frameworks || []).join(",") || "-"}|ds=${(top.designSystemPackages || []).join(",") || "-"}`
    );
    lines.push(
      `TOKENS_META|files=${toks.count ?? toks.files?.length ?? 0}|cssVars=${toks.cssVarCount ?? 0}|prefixes=${(toks.cssPrefixes || []).join(",") || "-"}|sample=${(toks.sampleVars || []).slice(0, 10).join(",") || "-"}`
    );
    lines.push(
      `DESIGN_MD_META|present=${Boolean(dmd.present)}|name=${denseOneLine(dmd.name || "-")}|dark=${Boolean(dmd.colors?.hasDarkParity)}|colors=${dmd.colors?.count ?? 0}`
    );
    lines.push(
      `COMPONENTS|count=${comps.count ?? 0}|zones=${(comps.zones || []).slice(0, 8).join(",") || "-"}|names=${(comps.names || []).slice(0, 15).join(",") || "-"}`
    );
    lines.push(`GUARDRAILS|present=${Boolean(grd.present)}|hook=${Boolean(grd.hookConfigured)}|ci=${Boolean(grd.ciGateConfigured)}`);
  }
  if (payload.schema === "dsaf-rules-for/1") {
    lines.push(`DOMAINS|${(payload.domains || []).join(",") || "-"}`);
    lines.push(`PATHS|${(payload.paths || []).join(",") || "-"}`);
    if (payload.tokenGuidance) {
      lines.push(
        `TOKEN_GUIDANCE|sem=${Boolean(payload.tokenGuidance.hasSemanticTokens)}|prefixes=${(payload.tokenGuidance.cssPrefixes || []).join(",") || "-"}|vars=${(payload.tokenGuidance.sampleVariables || []).slice(0, 10).join(",") || "-"}`
      );
    }
    if (payload.designMdConstraints?.present) {
      const dmc = payload.designMdConstraints;
      lines.push(
        `DESIGN_MD|file=${denseOneLine(dmc.file || "DESIGN.md")}|dark=${Boolean(dmc.hasDarkParity)}|colors=${(dmc.colors || []).length}`
      );
    }
    for (const rItem of payload.applicableRules || []) {
      const id = rItem.id || rItem.ruleId || "dsaf/unknown";
      const tier = rItem.tier || RULE_CATALOG[id]?.tier || "reflex";
      const help = denseOneLine(rItem.help || rItem.shortDescription || RULE_CATALOG[id]?.help || "");
      lines.push(`R|${id}|${tier}|${(rItem.domains || []).join(",") || "-"}|${help}`);
    }
  }
  if (payload.dryRun !== undefined && Array.isArray(payload.files)) {
    lines.push(
      `FIX|dryRun=${Boolean(payload.dryRun)}|beforeFloor=${payload.beforeFloor ?? 0}|afterFloor=${payload.afterFloor ?? 0}|files=${payload.files.length}`
    );
    for (const f of payload.files) {
      lines.push(`FP|${f.rel || f.file}|patches=${f.patchCount ?? 0}|skipped=${Boolean(f.skipped)}`);
    }
  }
  if (payload.ciVerdict && payload.ciVerdict.schema === "dsaf-ci-verdict/1") {
    const cv = payload.ciVerdict;
    lines.push(
      `VERDICT|status=${cv.status}|skipped=${cv.skippedCount ?? 0}|protected=${Boolean(cv.isProtectedBranch || cv.failOnSoftSkip)}|softSkipBlocked=${Boolean(cv.softSkipOnProtected)}`
    );
  }
}

export function formatDenseOutput(payload, opts = {}) {
  const repoRoot = opts.repoRoot || null;
  if (payload === null || payload === undefined || typeof payload !== "object") {
    return `DSAF v${CI_REPORT_VERSION} val=${denseOneLine(payload)}\n`;
  }

  const { active, waived, unused } = resolveDenseFindingsLists(payload);
  const rawCounts = Array.isArray(payload)
    ? null
    : payload.ciGate || payload.ciFindings?.counts || payload.counts || payload.summary?.byTier || payload.summary || payload.activeRulesSummary?.byTier || null;
  const floorCount =
    rawCounts?.floor ?? rawCounts?.floorFindings ?? active.filter((f) => resolveFindingTier(f, resolveCatalogRule(f?.ruleId).cat) === "floor").length;
  const reflexCount =
    rawCounts?.reflex ?? rawCounts?.reflexFindings ?? active.filter((f) => resolveFindingTier(f, resolveCatalogRule(f?.ruleId).cat) === "reflex").length;
  const finishCount =
    rawCounts?.finish ?? rawCounts?.finishFindings ?? active.filter((f) => resolveFindingTier(f, resolveCatalogRule(f?.ruleId).cat) === "finish").length;
  const waivedCount = rawCounts?.waived ?? rawCounts?.waivedFindings ?? waived.length;
  const unusedCount = rawCounts?.unusedIgnores ?? unused.length;

  const passedVal = Array.isArray(payload) ? floorCount === 0 : payload.passed ?? payload.allPassed ?? payload.summary?.passed;
  const verdict = passedVal === true ? "PASS" : passedVal === false ? "FAIL" : "INFO";
  const schema = Array.isArray(payload) ? "dsaf-findings/1" : payload.schema || "dsaf-report/1";
  const targetStr =
    !Array.isArray(payload) && payload.target
      ? `|target=${denseOneLine(repoRoot && resolve(String(payload.target)) === resolve(String(repoRoot)) ? basename(resolve(String(payload.target))) || "." : payload.target)}`
      : "";

  const lines = [
    `DSAF v${CI_REPORT_VERSION}|${schema}|${verdict}|floor=${floorCount}|reflex=${reflexCount}|finish=${finishCount}|waived=${waivedCount}|unused=${unusedCount}${targetStr}`,
  ];

  if (!Array.isArray(payload)) {
    appendDensePayloadSections(lines, payload);
  }

  for (const f of active) {
    lines.push(formatDenseFindingLine(f, repoRoot, opts));
  }
  for (const w of waived) {
    const { ruleId } = resolveCatalogRule(w?.ruleId);
    const loc = w?.file ? `${toPosixPath(w.file, repoRoot)}:${Math.max(1, Math.floor(Number(w.line) || 1))}` : "global";
    lines.push(`W|${ruleId}|${loc}|${denseOneLine(w?.waiverReason || w?.reason || w?.message || "waived")}`);
  }
  for (const u of unused) {
    const { ruleId } = resolveCatalogRule(u?.ruleId);
    const loc = u?.file ? `${toPosixPath(u.file, repoRoot)}:${Math.max(1, Math.floor(Number(u.line) || 1))}` : "global";
    lines.push(`U|${ruleId}|${loc}|${denseOneLine(u?.message || "unused-ignore")}`);
  }

  return lines.map(escLogLine).join("\n") + "\n";
}

function runSelfTest() {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-cireport-test-"));
  try {
    const sampleCss = [
      "/* dsaf-ignore dsaf/no-transition-all -- cannot waive floor rule */",
      ".a { transition: all 200ms; }",
      "/* dsaf-ignore dsaf/hardcoded-color -- ok */",
      ".b { color: #ff00aa; }",
      ".c { color: #123456; } /* dsaf-ignore dsaf/hardcoded-color -- brand gradient SVG fallback canvas */",
      "/* dsaf-ignore dsaf/important-override -- stale waiver after cleanup */",
      ".d { color: var(--brand); }",
    ].join("\n");

    const rawFindings = [
      { file: "src/app.css", line: 2, ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error", message: "transition: all banned" },
      { file: "src/app.css", line: 4, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "Hardcoded #ff00aa" },
      { file: "src/app.css", line: 5, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "Hardcoded #123456" },
    ];

    const res = applyIgnores(rawFindings, sampleCss, "src/app.css", { reportUnusedIgnores: true });
    assert.ok(res.active.some((x) => x.ruleId === "dsaf/no-transition-all"), "Floor finding must remain active");
    assert.ok(res.active.some((x) => x.ruleId === "dsaf/floor-waiver-rejected"), "Floor waiver must be rejected");
    assert.ok(res.active.some((x) => x.ruleId === "dsaf/hardcoded-color" && x.line === 4), "Weak reason reflex must stay active");
    assert.ok(res.active.some((x) => x.ruleId === "dsaf/waiver-reason-weak"), "Weak reason must emit warning");
    assert.equal(res.waived.length, 1, "Only concrete reflex waiver on line 5 should be waived");
    assert.equal(res.waived[0].line, 5);
    assert.ok(res.active.some((x) => x.ruleId === "dsaf/unused-ignore" && x.line === 6), "Stale waiver must be flagged");

    const sarif = formatSarif(res.active, { toolVersion: CI_REPORT_VERSION });
    assert.equal(sarif.version, "2.1.0");
    assert.equal(sarif.runs[0].tool.driver.name, "DSAF");
    assert.ok(sarif.runs[0].results.length >= 5);

    {
      // A file name, rule id or message from the repository never starts a log line of its own or carries a terminal sequence.
      const evil = "a" + String.fromCharCode(10) + "::warning::x" + String.fromCharCode(27) + "[2J" + String.fromCharCode(0x9b) + ".css";
      const evilF = [{ ruleId: "dsaf/no-transition-all", tier: "reflex", file: evil, line: 1, message: "m" + String.fromCharCode(7) }];
      for (const out of [formatDenseOutput(evilF), formatDenseOutput({ ciFindings: { active: [], waived: evilF, unusedIgnores: evilF } }), formatGithubAnnotations(evilF)]) {
        assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(out) && !/^::warning::x/m.test(out), `control characters escaped in log output: ${JSON.stringify(out)}`);
      }
      assert.match(formatDenseOutput(evilF), /a\\x0a::warning::x\\x1b\[2J\\x9b\.css:1/);
      assert.equal(formatDenseOutput([{ ruleId: "dsaf/no-transition-all", tier: "reflex", file: "a.css", line: 1, message: "tab\there" }]).includes("tab\there"), true, "clean text is unchanged");
      const wRoot = mkdtempSync(join(tmpdir(), "dsaf-waiver-esc-"));
      try {
        mkdirSync(join(wRoot, ".dsaf"));
        const ctl = /[\u0000-\u001f\u007f-\u009f]/;
        writeFileSync(join(wRoot, ".dsaf", "waivers.json"), "x" + String.fromCharCode(10) + "::error::W");
        assert.throws(() => loadWaivers(wRoot), (err) => /cannot be read as JSON/.test(err.message) && !ctl.test(err.message));
        writeFileSync(join(wRoot, ".dsaf", "waivers.json"), JSON.stringify({ waivers: [{ rule: "zz" + String.fromCharCode(10) + "::error::W" + String.fromCharCode(27), files: "x", reason: "legacy screens are replaced soon", owner: "o" }] }));
        assert.throws(() => loadWaivers(wRoot), (err) => /unknown rule id/.test(err.message) && !ctl.test(err.message));
      } finally {
        rmSync(wRoot, { recursive: true, force: true });
      }
    }
    const gh = formatGithubAnnotations(res.active);
    assert.match(gh, /^::error file=src\/app\.css,line=2,title=dsaf\/no-transition-all::/m);
    assert.match(gh, /^::warning file=src\/app\.css,line=6,title=dsaf\/unused-ignore::/m);

    const outSarif = join(scratch, "out.sarif");
    writeFileSync(outSarif, JSON.stringify(sarif, null, 2), "utf8");

    // Round 1 regressions: url(//cdn), // matches /*, descendant dark theme selectors, JSX {/* dsaf-ignore */}, SARIF encoding
    const urlCss = ".hero { background: url(//cdn.example.com/bg.png); transition: all 200ms; }";
    assert.match(stripCommentsPreservingLines(urlCss), /url\(\/\/cdn\.example\.com/);
    const trickyComments = "// matches /*\n.bad { transition: all 200ms; }\n// end */\n";
    assert.match(stripCommentsPreservingLines(trickyComments), /transition: all 200ms/);
    const themeDesc = `[data-theme="dark"] .card { color: #ff00aa !important; }\n.widget {\n  --x: :root;\n  &:hover { color: #123456 !important; }\n}\n`;
    const strippedTheme = stripTokenBlocksPreservingLines(themeDesc);
    assert.match(strippedTheme, /color: #ff00aa/);
    assert.match(strippedTheme, /color: #123456/);
    const jsxWaiver = [
      "{/* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback for canvas */}",
      '<div style={{ color: "#ff00aa" }} />',
    ].join("\n");
    const jsxRes = applyIgnores(
      [{ file: "App.tsx", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" }],
      jsxWaiver,
      "App.tsx",
      { reportUnusedIgnores: true }
    );
    assert.equal(jsxRes.waived.length, 1, "Standalone JSX comment must waive next line");
    assert.equal(jsxRes.unusedIgnores.length, 0);
    const encSarif = formatSarif([{ file: "app/users/[id]/my page.tsx", ruleId: "custom/x", severity: "info", message: "test", line: 3 }]);
    assert.equal(encSarif.runs[0].results[0].level, "note");
    assert.equal(encSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "app/users/%5Bid%5D/my%20page.tsx");

    // Round 2 regressions: GitHub path decoding/severity, quoted CSS braces, bare body/html, JSX apostrophe + regex backtick, leading inline waiver
    const encGh = formatGithubAnnotations([
      { file: "app/users/[id]/my page.tsx", line: 3, ruleId: "custom/x", tier: "reflex", severity: "INFO", message: "ok" },
    ]);
    assert.match(encGh, /^::notice file=app\/users\/\[id\]\/my page\.tsx,line=3,/);
    const quotedBraceCss = ':root { --open: "{"; }\nbody { color: #ff00aa !important; padding: 13px; }\n';
    const strippedBrace = stripTokenBlocksPreservingLines(quotedBraceCss);
    assert.match(strippedBrace, /color: #ff00aa/, "Quoted '{' in :root and bare body {} must not mask component rules");
    const apostropheAndRegex = '<p>Don\'t panic</p>\n{/* <button className="transition-all" /> */}\nconst re = /`/;\n// <button className="transition-all" />\n';
    assert.doesNotMatch(stripCommentsPreservingLines(apostropheAndRegex), /transition-all/);
    const leadInline = [
      "/* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback for legacy canvas */ .a { color: #111111; }",
      ".b { color: #222222; }",
    ].join("\n");
    const leadRes = applyIgnores(
      [
        { file: "a.css", line: 1, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex1" },
        { file: "a.css", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex2" },
      ],
      leadInline,
      "a.css"
    );
    assert.equal(leadRes.waived.length, 1, "Leading inline waiver must waive only line 1");
    assert.equal(leadRes.active.length, 1, "Line 2 must remain active");

    // Round 3 regressions: JSX /> regex guard, keyword/arrow regex literal, scoped html/body token selector, mismatched comment closer
    const jsxCloseAndArrow = [
      '<input {...props} /> {/* <button className="transition-all" /> */}',
      'const f = () => /`/;\n// <div className="transition-all" />',
      'return /`/;\n/* <div className="transition-all" /> */',
    ].join("\n");
    assert.doesNotMatch(
      stripCommentsPreservingLines(jsxCloseAndArrow),
      /transition-all/,
      "JSX self-closing /> and arrow/return regex literals must strip trailing comments cleanly"
    );
    const nonTokenHtmlBody = [
      'html[dir="rtl"] { color: #ff00aa !important; padding: 13px; }',
      'body[data-page="checkout"] { color: #112233 !important; }',
    ].join("\n");
    const nonTokRes = stripTokenBlocksPreservingLines(nonTokenHtmlBody);
    assert.match(nonTokRes, /#ff00aa/, "html[dir=rtl] must not be treated as a token block");
    assert.match(nonTokRes, /#112233/, "body[data-page=checkout] must not be treated as a token block");
    const r3Ignores = parseInlineIgnores("/* dsaf-ignore dsaf/hardcoded-color -- maps A --> B in legacy chart */\n.a { color: #111; }");
    assert.equal(r3Ignores.length, 1);
    assert.equal(r3Ignores[0].reason, "maps A --> B in legacy chart");
    assert.equal(r3Ignores[0].isInline, false);
    assert.equal(r3Ignores[0].targetLine, 2);

    // Round 4 regressions: @theme static, template ${ // comment }, JSX / {page} {/* */}, count++ / total, stacked & double inline ignores
    const r4Theme = "@theme static {\n  --shadow-card: 0 2px 8px rgba(0, 0, 0, 0.12);\n  --color-brand: #1d4ed8;\n}\n.btn { color: #ff00aa; }\n";
    const r4ThemeStripped = stripTokenBlocksPreservingLines(r4Theme);
    assert.doesNotMatch(r4ThemeStripped, /#1d4ed8/, "@theme static tokens must be stripped");
    assert.match(r4ThemeStripped, /#ff00aa/, "Rules after @theme static must remain");

    const r4Comments = [
      'const cls = `card ${\n  // transition-all w-[100vw]\n  active ? "on" : "off"\n}`;',
      '<div>{section} / {page} {/* <button className="transition-all" /> */}</div>',
      '<p>Route: /home {/* <button className="transition-all" /> */}</p>',
      'const pct = count++ / total; // transition-all',
    ].join("\n");
    assert.doesNotMatch(stripCommentsPreservingLines(r4Comments), /transition-all/, "Template expr, JSX slash before comment, and postfix ++ division must strip comments cleanly");

    const stackedSrc = [
      "/* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */",
      "/* dsaf-ignore dsaf/important-override -- host theme cascade override */",
      ".legacy { color: #ff00aa !important; }",
      ".two { color: #123456 !important; } /* dsaf-ignore dsaf/hardcoded-color -- brand fallback tint */ /* dsaf-ignore dsaf/important-override -- host cascade override */",
    ].join("\n");
    const stackedRes = applyIgnores(
      [
        { file: "s.css", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" },
        { file: "s.css", line: 3, ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", message: "imp" },
        { file: "s.css", line: 4, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex2" },
        { file: "s.css", line: 4, ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", message: "imp2" },
      ],
      stackedSrc,
      "s.css",
      { reportUnusedIgnores: true }
    );
    assert.equal(stackedRes.active.length, 0, "Stacked and same-line multi-rule Reflex waivers must waive all 4 findings");
    assert.equal(stackedRes.waived.length, 4);
    assert.equal(stackedRes.unusedIgnores.length, 0);

    // Round 5 regressions: HTML comment after /home, if (...) /`/ regex, plural possessive Users', comment alongside standalone dsaf-ignore
    const r5Lex = [
      '<p>Route: /home <!-- <div class="transition-all"></div> --></p>',
      'if (ok) /`/.test(str);\n// <button className="transition-all" />\n/* <div className="transition-all" /> */',
      '<p>Users\' settings</p> {/* <button className="transition-all" /> */}',
    ].join("\n");
    assert.doesNotMatch(
      stripCommentsPreservingLines(r5Lex),
      /transition-all/,
      "HTML <!-- after /path, control-paren regex literal, and plural possessive Users' must still strip comments cleanly"
    );
    const r5MixedStandalone = [
      "/* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback for canvas */ /* legacy */",
      ".a { color: #ff00aa; }",
    ].join("\n");
    const r5MixedRes = applyIgnores(
      [{ file: "m.css", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" }],
      r5MixedStandalone,
      "m.css",
      { reportUnusedIgnores: true }
    );
    assert.equal(r5MixedRes.waived.length, 1, "Standalone dsaf-ignore sharing line with regular comment must still waive next line");
    assert.equal(r5MixedRes.unusedIgnores.length, 0);

    // Round 6 regressions: JSX division before <Link to={`/x`}> and <a href="/docs">, evaluatedRules filtering
    const r6Jsx = [
      'export const R6 = ({ a }: { a: number }) => <div>{a} / <Link to={`/x`}>X</Link> {/* <div className="transition-all" /> */}</div>;',
      'export const R6b = ({ a }: { a: number }) => <div>{a} / <a href="/docs">D</a></div>; /* <div className="transition-all" /> */',
      'export const R6c = (s: string) => /foo\\/bar/gi.test(s) && /a/v.test(s);',
    ].join("\n");
    const r6Stripped = stripCommentsPreservingLines(r6Jsx);
    assert.doesNotMatch(r6Stripped, /transition-all/, "JSX division before <Link>/<a> must not trap comment stripping in fake regex");
    assert.match(r6Stripped, /\/foo\\\/bar\/gi\.test\(s\)/, "Valid regex literal with flags must be preserved");
    assert.match(r6Stripped, /\/a\/v\.test\(s\)/, "Valid v-flag regex literal must be preserved");

    const evalFilterSrc = [
      "/* dsaf-ignore dsaf/off-grid-spacing -- intentional 1px optical align */",
      "/* dsaf-ignore dsaf/no-typo-rule -- bogus rule name must still warn */",
      ".ok { margin: 13px; }",
    ].join("\n");
    const evalFloorRes = applyIgnores([], evalFilterSrc, "e.css", {
      reportUnusedIgnores: true,
      evaluatedRules: ["dsaf/no-transition-all", "dsaf/no-outline-none-naked"],
    });
    assert.equal(evalFloorRes.unusedIgnores.length, 1, "Only unknown/typo rules must flag unused-ignore when Reflex rules are excluded via evaluatedRules");
    assert.equal(evalFloorRes.unusedIgnores[0].targetRuleId, "dsaf/no-typo-rule");

    // Round 7 regressions: multiline quoted attributes, <!-- regex literals, // after non-whitespace, nested-paren custom prop blanker
    const r7Comments = [
      '<button className="\n px-4\n /* dsaf-ignore dsaf/off-grid-spacing -- should stay in attr? */\n">ok</button>',
      '<div className="a\n /* comment */" /> /* <div className="transition-all" /> */',
      "const hasHtmlOpen = /^<!--/.test(s) && /<!--.*?-->/g.test(s);\n// <div className=\"transition-all\" />",
      "if (ok)// <div className=\"transition-all\" />",
      "const arr = [a[0]// <div className=\"transition-all\" />",
      "const proto = <script src=//cdn.example.com/app.js></script>;",
    ].join("\n");
    const r7Stripped = stripCommentsPreservingLines(r7Comments);
    assert.doesNotMatch(r7Stripped, /transition-all/, "Comments after multiline attrs, <!-- regex literals, and )/] delimiters must be stripped");
    assert.match(r7Stripped, /\/\^<!--\/\.test\(s\)/, "Regex /^<!--/ must not abort comment stripping");
    assert.match(r7Stripped, /cdn\.example\.com\/app\.js/, "Unquoted HTML protocol-relative URL after = must be preserved");

    const r7CssProps = [
      '.card {',
      '  --shadow: 0 2px 8px color-mix(in srgb, #123456 50%, var(--a, rgb(1, 2, 3))) !important;',
      '  content: "--keep-quote: #00ffaa;"; color: #ff00aa;',
      '}',
    ].join("\n");
    const r7Blanked = blankCssCustomPropDeclsPreservingLines(r7CssProps);
    assert.doesNotMatch(r7Blanked, /#123456/, "Nested-paren custom prop declaration must be blanked completely");
    assert.doesNotMatch(r7Blanked, /!important/, "!important inside custom prop must be blanked");
    assert.match(r7Blanked, /#ff00aa/, "Declaration after quoted --var: string must remain intact");

    // Round 8 regressions: JS new URL(/* c */), multiline CSS url(//...), JSX division before <a href="/img">,
    // JSX/Vue !important boolean vs string, SCSS #{} custom prop blanking, nested token rule & .card, fake ignores in strings
    const r8UrlsAndJsx = [
      'const u = new URL(href, /* <div className="transition-all" /> */ origin);',
      'const bg = "url(\\n  //cdn.example.com/hero.png\\n)";',
      '.hero { background: url(\n  //cdn.example.com/hero.png\n); }',
      'export const HeroLink = ({ a }: { a: number }) => <div>{a} / <a href="/img/hero.png">Hero</a> {/* <div className="transition-all" /> */}</div>;',
      'export const TopLink = ({ a }: { a: number }) => <div>{a} / <a href="/#top">Top</a></div>; // <div className="transition-all" />\n',
    ].join("\n");
    const r8StrippedUrls = stripCommentsPreservingLines(r8UrlsAndJsx);
    assert.doesNotMatch(r8StrippedUrls, /transition-all/, "JS new URL comment and JSX <a href=\"/img\"> trailing comments must be stripped");
    assert.match(r8StrippedUrls, /\/\/cdn\.example\.com\/hero\.png/, "Multiline CSS url(//...) must stay intact");

    const r8Imp = [
      '<div style={{ opacity: !important ? 0.5 : 1 }} />',
      '<div :style="{ display: !important ? \'none\' : \'block\' }" />',
      '<div style={{ color: "red !important" }} />',
      '<div :style="{ color: \'blue !important\' }" />',
    ].join("\n");
    const r8ImpSurf = extractImportantStyleSurfacePreservingLines(r8Imp, false);
    const r8ImpMatches = r8ImpSurf.match(/!important\b/g) || [];
    assert.equal(r8ImpMatches.length, 2, "Only string-literal !important in JSX/Vue style must extract, never JS !important booleans");

    const r8ScssVar = ".card { --accent: #{$fallback} #ff00aa; }\n.ok { color: var(--accent); }\n";
    assert.doesNotMatch(blankCssCustomPropDeclsPreservingLines(r8ScssVar), /#ff00aa/, "SCSS #{} inside custom property must blank through trailing hex");

    const r8NestedDark = '[data-theme="dark"] { --bg: #0f172a; & .card { color: #ff00aa !important; } @media (min-width: 768px) { --bg: #111827; } }\n';
    const r8NestedRes = stripTokenBlocksPreservingLines(r8NestedDark);
    assert.doesNotMatch(r8NestedRes, /#0f172a|#111827/, "Top and @media token vars in [data-theme=dark] must be masked");
    assert.match(r8NestedRes, /#ff00aa !important/, "Nested & .card rule inside [data-theme=dark] must remain visible");

    const r8FakeIgnores = [
      'const s = "/* dsaf-ignore dsaf/off-grid-spacing -- fake string */";',
      'const tpl = `// dsaf-ignore dsaf/off-grid-spacing -- fake template`;',
      '<button title="line1\n/* dsaf-ignore dsaf/off-grid-spacing -- fake attr */\n" />',
      '/* outer comment\n// dsaf-ignore dsaf/off-grid-spacing -- nested comment\n*/',
    ].join("\n");
    assert.equal(parseInlineIgnores(r8FakeIgnores).length, 0, "Fake dsaf-ignore tokens in strings, templates, attrs, and nested comments must be ignored");

    // Round 9 regressions (R9-A2-01, R9-A2-02, R9-A2-06): base64 data: URLs with ';', JSX {/path} & `/path` attrs,
    // enclosed HTML comments between slashes, /`</g regex, data-style exclusions, Svelte style={!important}, JSX conditional style={cond ? ...}
    const r9DataUriCss = ".icon { background: url(data:image/png;base64,iVBORw0//AA); transition: all 200ms; }\n";
    const r9DataUriClean = stripCommentsPreservingLines(r9DataUriCss);
    assert.match(r9DataUriClean, /transition: all 200ms;/, "CSS data URI containing ';' and '//' must not truncate trailing declarations");

    const r9LexerCases = [
      'export const C1 = ({ a }: { a: number }) => <div>{a} / <Link to={`/ui/dashboard`}>D</Link> {/* <div className="transition-all" /> */}</div>;\n// <div className="transition-all" />',
      'export const C2 = ({ a }: { a: number }) => <div>{a} / <Link to={"/ui/dashboard"}>D</Link> {/* <div className="transition-all" /> */}</div>;',
      '<p>Price: / <!-- <video autoplay> --> / mo</p>',
      'const re = /`</g;\n// <div className="transition-all" />',
    ].join("\n");
    const r9LexerClean = stripCommentsPreservingLines(r9LexerCases);
    assert.doesNotMatch(r9LexerClean, /transition-all|<video autoplay>/, "Comments after JSX {/path}, `/path`, enclosed HTML comments, and /`</g regex must all strip cleanly");

    const r9StyleCases = [
      '<div data-style="padding: 13px; color: red !important">Meta</div>',
      `<div style="color: {!important ? 'red' : 'blue'}">SvelteBool</div>`,
      `<div style="color: {cond ? 'red !important' : 'blue'}">SvelteReal</div>`,
      `<div style={cond ? { color: "red !important", opacity: !important ? 0.5 : 1 } : undefined} />`,
    ].join("\n");
    const r9ImpSurf = extractImportantStyleSurfacePreservingLines(r9StyleCases, false);
    assert.equal((r9ImpSurf.match(/!important\b/g) || []).length, 2, "Must ignore data-style and Svelte/JSX !important booleans while flagging real !important strings");

    // Round 10 regressions (R10-A2-01, R10-A2-02): CSS url(//...) with commas, multiline url(\n data:...//...\n),
    // JSX arrow & expression URL props, /<!--.*?-->/` backtick regex, prose <!-- comment --> between slashes
    const r10UrlsCss = [
      ".hero { background: url(//res.cloudinary.com/demo/image/upload/w_800,f_auto/sample.jpg); transition: all 200ms; }",
      ".icon { background: url(\n  data:image/png;base64,iVBORw0//AA\n); transition: all 200ms; }",
    ].join("\n");
    const r10UrlsClean = stripCommentsPreservingLines(r10UrlsCss);
    assert.equal((r10UrlsClean.match(/transition: all 200ms;/g) || []).length, 2, "Comma and multiline data: URLs must preserve trailing declarations");

    const r10LexerCases = [
      'export const Nav = ({ a }: { a: number }) => <div>{a} / <Link onClick={() => go()} to="/ui/dashboard">Home</Link> {/* <div className="transition-all" /> */}</div>;',
      'export const Nav2 = ({ a }: { a: number }) => <div>{a} / <Link to={base + "/ui/dashboard"}>Home</Link> {/* <div className="transition-all" /> */}</div>;',
      'const re = /<!--.*?-->`/;\n// <div className="transition-all" />',
      '<p>Price: /foo <!-- transition-all --> bar/ mo</p>',
      '<div>Path: /a <!-- w-[100vw] --> b/ </div>',
    ].join("\n");
    const r10LexerClean = stripCommentsPreservingLines(r10LexerCases);
    assert.doesNotMatch(r10LexerClean, /transition-all|w-\[100vw\]/, "JSX arrow/expr URL props, <!-- regex before backtick, and prose HTML comments between slashes must strip cleanly");

    // Round 11 regressions (R11-A2-01, R11-A2-09, R11-A2-19, R11-A2-20):
    assert.match(
      stripCommentsPreservingLines(".hero { @apply bg-[url(//cdn.example.com/a.png)] transition-all; }"),
      /transition-all/,
      "Tailwind arbitrary url(//...) must preserve subsequent utilities"
    );
    assert.match(
      stripCommentsPreservingLines(".hero { @apply bg-[url(data:image/png;base64,abc//def)] transition-all; }"),
      /transition-all/,
      "Tailwind arbitrary data: url with // must preserve subsequent utilities"
    );
    assert.doesNotMatch(
      stripCommentsPreservingLines("switch (x) { case 1:// <div className='transition-all' />\n break; }"),
      /transition-all/,
      "Switch case comment after 1: must be stripped"
    );
    assert.doesNotMatch(
      stripCommentsPreservingLines("const y = ok ? a :// <div className='transition-all' />\n b;"),
      /transition-all/,
      "Ternary comment after : must be stripped"
    );
    const impStyled = extractImportantStyleSurfacePreservingLines(
      [
        "const Box = styled.div<{ active: boolean }>`color: ${({ active }) => (active ? 'red !important' : 'blue')};`;",
        "const Btn = styled.button<{ onClick?: () => void }>\n`color: red !important;`;",
        '<div style:color="blue !important">Hi</div>',
      ].join("\n"),
      false
    );
    assert.equal((impStyled.match(/!important/g) || []).length, 3, "Generics with =>, `${...}` string literals, and Svelte style: directives must extract !important");
    const scssMasked = stripTokenBlocksPreservingLines(":root {\n  --bg: #fff;\n  @media (min-width: #{$bp}) {\n    --fg: #112233;\n  }\n}\n.btn { color: #ff00aa; }");
    assert.doesNotMatch(scssMasked, /#112233/, "SCSS #{$bp} interpolation inside :root @media must keep token custom prop masked");
    assert.match(scssMasked, /#ff00aa/, "Rules after :root @media #{$bp} must remain unmasked");

    // Round 12 regressions (R12-A2-11, R12-A2-12, R12-A2-13, R12-A2-22):
    const r12Lex = stripCommentsPreservingLines(
      [
        'export const Rate = ({ a, b }: any) => <div>{a} / {b || "1 / 2"} {/* <button className="transition-all" /> */}</div>;',
        'export const X = ({ cur, max }: any) => <div>{cur} / {format("a / b")} {/* <div className="transition-all" /> */}</div>;',
        `<p>The '90s era</p> <!-- <div class="transition-all"></div> -->`,
        `<p>Era = '90s</p>\n<!-- <div class="transition-all"></div> -->`,
        `.btn {\n  color://#ff00aa\n  color://transition: all 200ms;\n  color: red;\n}`,
      ].join("\n")
    );
    assert.doesNotMatch(r12Lex, /transition-all|transition:\s*all|#ff00aa/, "JSX / + string literals, '90s contractions, and spaceless ://# comments must strip cleanly");
    const r12UrlCss = stripCommentsPreservingLines(
      ".hero { background: url(//fonts.googleapis.com/css2?family=Inter:wght@400;700); transition: all 200ms; }"
    );
    assert.match(r12UrlCss, /transition: all 200ms;/, "Semicolon inside unquoted protocol-relative url(...) must preserve trailing declarations");

    const r12Imp = extractImportantStyleSurfacePreservingLines(
      [
        'const Input = styled.input.attrs({ type: "text" })`color: red !important;`;',
        'const Btn = styled(Button).withConfig({ shouldForwardProp: () => true })`color: blue !important;`;',
        "const Global = createGlobalStyle`body { color: green !important; }`;",
        'const objCss = css({ color: "red !important" });',
        'const StyledObj = styled.div({ color: "red !important" });',
      ].join("\n"),
      false
    );
    assert.equal((r12Imp.match(/!important/g) || []).length, 5, "attrs/withConfig, createGlobalStyle, and object-syntax css/styled must extract !important");
    const r12BlankEsc = blankCssCustomPropDeclsPreservingLines(
      ".before\\:content-\\[\\'\\*\\'\\] { --a: #fff; color: #ff00aa; }"
    );
    assert.match(r12BlankEsc, /#ff00aa/, "Escaped quotes in CSS selectors must not hide declarations in blankCssCustomPropDeclsPreservingLines");

    // Round 13 regressions (R13-A2-07, R13-A2-08, R13-A2-09, R13-A2-19):
    const r13Lex = stripCommentsPreservingLines(
      [
        `<button disabled={count > 0} title="a > b" className="\n  px-4\n">Go</button> {/* <div className="transition-all" /> */}`,
        `.alpha-css { color: hsl(0 0% 100% / 0.5); content: "a / b"; /* transition: all 200ms; */ }`,
        `.calc-css { width: calc(100% / 2); content: "a / b"; /* transition: all 200ms; */ }`,
        `const msg = '90s rock!'; // <div className="transition-all" />`,
        `.scss-url-like {\n  min-width://transition: all 200ms;\n  color: red;\n}`,
      ].join("\n")
    );
    assert.doesNotMatch(r13Lex, /transition-all|transition:\s*all/, "JSX > inside expr/attr, CSS % alpha + string slash, JS '90s strings, and compound SCSS :// comments must strip cleanly");
    const r13WaiverSrc = `const err = 'cause it broke!'; /* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */\n.a { color: #111111; }\n`;
    const r13WaiverRes = applyIgnores(
      [{ file: "r13.tsx", line: 1, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" }],
      r13WaiverSrc,
      "r13.tsx",
      { reportUnusedIgnores: true }
    );
    assert.equal(r13WaiverRes.waived.length, 1, "Single-quoted 'cause...' JS string before inline waiver must preserve dsaf-ignore");
    assert.equal(r13WaiverRes.unusedIgnores.length, 0);

    // Round 14 regression (R14-A2-01): CSS backslash-escaped quotes/backticks must not open JS/CSS string state
    const r14EscSel = stripCommentsPreservingLines(
      [
        ".before\\:content-\\[\\'\\*\\'\\] { /* transition: all 200ms; */ color: var(--fg); }",
        ".before\\:content-\\[\\`\\*\\`\\] { color: var(--fg); }",
        ".card { /* transition: all 200ms; */ color: var(--fg); }",
      ].join("\n")
    );
    assert.doesNotMatch(r14EscSel, /transition:\s*all/, "Comments inside/after escaped-quote and escaped-backtick selectors must be stripped");
    const r14EscWaiverSrc = ".before\\:content-\\[\\'\\*\\'\\] { color: #ff00aa; } /* dsaf-ignore dsaf/hardcoded-color -- brand asterisk fallback */\n";
    const r14EscWaiverRes = applyIgnores(
      [{ file: "r14.css", line: 1, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" }],
      r14EscWaiverSrc,
      "r14.css",
      { reportUnusedIgnores: true }
    );
    assert.equal(r14EscWaiverRes.waived.length, 1, "Escaped single quotes in selector must not drop trailing inline dsaf-ignore");
    assert.equal(r14EscWaiverRes.unusedIgnores.length, 0);

    // Round 15 regressions (R15-A2-01, R15-A2-02, R15-A2-03, R15-A2-09):
    const r15Imp = extractImportantStyleSurfacePreservingLines(
      [
        'const StyledBtn = styled(Button, { shouldForwardProp: (p) => p !== "active" })`color: red !important;`;',
        'const StyledObj = styled(Button, { shouldForwardProp: (p) => p !== "active" })({ color: "red !important" });',
      ].join("\n"),
      false
    );
    assert.equal((r15Imp.match(/!important/g) || []).length, 2, "Nested parens in styled(Comp, { shouldForwardProp }) must extract !important");

    const r15Lex = stripCommentsPreservingLines(
      [
        '<button\n  // click -> submit\n  className="\n    px-4\n  ">Go</button> {/* <div className="transition-all" /> */}',
        '<button\n  /* a -> b */\n  className="\n    px-4\n  ">Go</button> {/* <video autoplay src="a.mp4" /> */}',
        '.hero { background: 50% / cover, url("/img/hero.png"); /* transition: all 200ms; */ }',
        'export const Nav1 = ({ a, count }: any) => <div>{a} / <Link disabled={count > 0} to="/ui/home">Home</Link> {/* <div className="transition-all" /> */}</div>;',
        'export const Nav2 = ({ a }: any) => <div>{a} / <Link title="Go >" to="/ui/home">Home</Link> {/* <div className="transition-all" /> */}</div>;',
        'export default /`/;\n// <div className="transition-all" />',
      ].join("\n")
    );
    assert.doesNotMatch(r15Lex, /transition|autoplay/, "Comments inside JSX opening tags, CSS % / before url(), > in attrs before url, and export default /`/ must strip cleanly");

    const r15WaiverSrc = [
      '<button',
      '  // click -> submit',
      '  className="',
      '    bg-[#ff00aa]',
      '  " /> /* dsaf-ignore dsaf/tailwind-arbitrary -- brand swatch preview */',
    ].join("\n");
    assert.equal(parseInlineIgnores(r15WaiverSrc).length, 1, "Comment with -> inside JSX opening tag must not drop inline dsaf-ignore");
    assert.equal(parseInlineIgnores("export default /`/;\n// dsaf-ignore dsaf/hardcoded-color -- brand fallback\n").length, 1);

    const r15SupportsBlank = blankCssCustomPropDeclsPreservingLines("@supports ( --brand-primary: #ff00aa ) {\n  .card { color: #123456 !important; }\n}\n");
    assert.match(r15SupportsBlank, /#123456 !important/, "@supports ( --var: ... ) must stop at closing paren and preserve declarations inside block");

    // Round 16 regressions (R16-A2-01, R16-A2-07, R16-A2-08, R16-A2-12, R16-A2-13):
    const r16SvgRanges = findSvgBlockRanges('<svg ref={chartRef} className="w-full" />\n<div style={{ color: "#ff00aa" }} />\n<svg viewBox="0 0 24 24"><path /></svg>');
    assert.equal(r16SvgRanges.length, 2, "Self-closing <svg /> and later <svg>...</svg> must produce 2 disjoint ranges");
    assert.equal(r16SvgRanges[0].end < r16SvgRanges[1].start, true);
    assert.equal(r16SvgRanges[0].end - r16SvgRanges[0].start < 45, true);

    const r16GenLex = stripCommentsPreservingLines(
      [
        `<Select<Option>\n  className="\n    px-4\n  ">Go</Select> {/* <video autoplay src="a.mp4" /> */}`,
        `.a { content: attr(data-x) '90s!'; /* transition: all 200ms; */ }`,
        `const ok = x < 'cause it broke!'; // <div className="transition-all" />`,
      ].join("\n")
    );
    assert.doesNotMatch(r16GenLex, /autoplay|transition/, "TS generic JSX multiline attr and closed '90s!'/'cause...' strings must strip trailing comments");
    assert.equal(
      parseInlineIgnores(`<Select<Option>\n  className="\n    bg-[#ff00aa]\n  " /> /* dsaf-ignore dsaf/tailwind-arbitrary -- brand swatch preview */\n`).length,
      1
    );
    assert.match(
      extractImportantStyleSurfacePreservingLines('<div style:padding|important="13px" style:width|important="100vw">Hi</div>', false),
      /100vw/
    );
    const r16SuppBlank = blankCssCustomPropDeclsPreservingLines("@supports (--brand-primary: #ff00aa !important) { .card { color: var(--brand); } }\n");
    assert.doesNotMatch(r16SuppBlank, /!important|#ff00aa/);
    assert.equal(isTokenDefinitionHeader("@property --brand-glow"), true);

    // Round 17 regressions (R17-A2-C1..C6):
    // C1: regex /foo:`bar/ with const t = `ok`; must preserve comment & dsaf-ignore stripping
    const r17C1Src = [
      'const re = /foo:`bar/; const t = `ok`;',
      '// <div className="transition-all" />',
      '// dsaf-ignore dsaf/tailwind-arbitrary -- brand swatch',
      'export const x = <div className="w-[13px]" />;',
    ].join("\n");
    const r17C1Clean = stripCommentsPreservingLines(r17C1Src);
    assert.doesNotMatch(r17C1Clean, /transition-all/, "C1 regex with : and backtick before template literal must not disable comment stripping");
    assert.equal(parseInlineIgnores(r17C1Src).length, 1, "C1 dsaf-ignore waiver must survive /foo:`bar/");

    // C2: SCSS url(//cdn.example.com/#{$id}.png) must not swallow trailing declarations
    const r17C2Clean = stripCommentsPreservingLines(".hero { background: url(//cdn.example.com/#{$id}.png); transition: all 200ms; }");
    assert.match(r17C2Clean, /transition: all 200ms;/, "C2 SCSS #{$id} inside url(//...) must preserve trailing rule");

    // C3: English '90s contraction sharing a line with single-quoted JSX attribute must preserve trailing comment stripping
    const r17C3Clean = stripCommentsPreservingLines("export const Q = () => <><p>The '90s</p><button className='px-4'/> {/* <div className=\"transition-all\" /> */}</>;");
    assert.doesNotMatch(r17C3Clean, /transition-all/, "C3 '90s contraction before className='px-4' must not disable {/* ... */} stripping");

    // C4: @keyframes nested inside @theme must stay blanked
    const r17C4Clean = stripTokenBlocksPreservingLines("@theme {\n  --color-a: #111111;\n  @keyframes wiggle {\n    0% { color: #ff00aa; }\n  }\n}\n");
    assert.doesNotMatch(r17C4Clean, /#ff00aa/, "C4 @keyframes inside @theme must stay masked");

    // C5: <svg> attribute expression containing /"/ regex must still isolate full <svg> block
    const r17C5Ranges = findSvgBlockRanges('export const Icon = ({ x }) => <svg onClick={() => /"/.test(x)}><path fill="#ff00aa" /><g style={{ color: "#123456" }} /></svg>;');
    assert.equal(r17C5Ranges.length, 1, "C5 <svg> with /\"/ regex inside attribute expression must produce 1 full block");
    assert.equal(r17C5Ranges[0].end > 100, true);

    // C6: extractImportantStyleSurfacePreservingLines must handle /"/ regex before !important string literal
    const r17C6Imp = extractImportantStyleSurfacePreservingLines('export const Imp = ({ x }) => <div style={{ color: /"/.test(x) ? "red !important" : "blue" }} />;', false);
    assert.match(r17C6Imp, /red !important/, "C6 /\"/ regex in style={{}} must preserve red !important");

    // Round 18 regressions (R18-A2-09, R18-A2-11, R18-A2-18, R18-A2-21):
    const r18Clean = stripCommentsPreservingLines(
      [
        '<p>Era = \'90s</p> <!-- <div class="transition-all"></div> -->',
        '<p>The \'90s were "users\' peak"</p> <!-- <div class="transition-all"></div> -->',
        'const a18 = x! / 2; const s18 = "/ "; // <div className="transition-all" />',
        'const b18 = obj.in / 2; const s19 = "/ "; // <div className="transition-all" />',
      ].join("\n")
    );
    assert.doesNotMatch(r18Clean, /transition-all/, "Era = '90s, users' possessive, x! / 2, and obj.in / 2 must strip trailing comments");
    const r18ImpCss = extractImportantStyleSurfacePreservingLines('.tip::after { content: "#ff00aa rgb(255, 0, 0) !important"; }', true);
    assert.doesNotMatch(r18ImpCss, /!important/, "CSS content strings must not leak !important");
    const r18SvgAttr = findSvgBlockRanges('<svg><text title="</svg>">x</text><div style={{ color: "#ff00aa" }} /></svg>');
    assert.equal(r18SvgAttr.length, 1);
    assert.ok(r18SvgAttr[0].end > 60, "Attribute literal </svg> must not truncate full <svg> block");
    for (const emptyReasonLine of [
      "/* dsaf-ignore dsaf/no-transition-all --*/\n.a { transition: all 200ms; }\n",
      "// dsaf-ignore dsaf/no-transition-all -- \n<div className='transition-all' />\n",
    ]) {
      const r18EmptyWaiver = applyIgnores(
        [{ file: "r18.css", line: 2, ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error", message: "x" }],
        emptyReasonLine,
        "r18.css"
      );
      assert.ok(r18EmptyWaiver.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"), "Empty --*/ or -- waiver must emit rejection");
    }

    // Round 19 regressions (R19-A2-08, R19-A2-09, R19-A2-10):
    const r19Clean = stripCommentsPreservingLines(
      [
        'const x19 = obj.in! / 2; const s19a = "/ "; // <div className="transition-all" />',
        'if (ok19) !/"/.test(x19) // <div className="transition-all" />',
        'const a19 = b19\n!/"/.test(x19) // <div className="transition-all" />',
        '<p>Back in \'90s</p> <!-- <div class="transition-all"></div> -->',
        '<p>Best of \'90s</p> <!-- <div class="transition-all"></div> -->',
        '<p>\n  Era = \'90s <!-- <div class="transition-all"></div> -->\n</p>',
        '<p>{label} = \'90s <!-- <div class="transition-all"></div> --></p>',
      ].join("\n")
    );
    assert.doesNotMatch(r19Clean, /transition-all/, "R19 .in!, if(ok) !/\"/, ASI \\n!/\"/, Back in/of '90s, and multiline/{expr} = '90s must strip comments");
    const r19ImpFp = extractImportantStyleSurfacePreservingLines('const Box = styled.div`content: "${x}"; content: "!important";`;', false);
    assert.doesNotMatch(r19ImpFp, /!important/, "R19 split styled template content string across ${x} must not leak !important");
    const r19ImpFn = extractImportantStyleSurfacePreservingLines('const Box = styled.div`content: "${x}"; color: red !important;`;', false);
    assert.match(r19ImpFn, /!important/, "R19 split styled template real CSS !important after content \"${x}\" must be preserved");

    // Round 20 regressions (R20-A2-M8, R20-A2-M9):
    const r20Clean = stripCommentsPreservingLines(
      [
        '<p>Hits from \'90s</p> <!-- <div class="transition-all"></div> -->',
        '<p>All new \'em</p> <!-- <div class="transition-all"></div> -->',
        'const r20Str = \'90s\'; // <div className="transition-all" />',
      ].join("\n")
    );
    assert.doesNotMatch(r20Clean, /transition-all/, "R20 M9: from/new before '90s/'em prose contractions must strip trailing comments");
    const r20ImpStyledObj = extractImportantStyleSurfacePreservingLines(
      'const F = styled.div({ "&::after": { content: "\'red !important\'" } });',
      false
    );
    assert.doesNotMatch(r20ImpStyledObj, /!important/, "R20 M8: styled.div({ content: }) must not leak !important");
    const r20ImpSvelteBrace = extractImportantStyleSurfacePreservingLines(
      "<div style=\"content: '{not-svelte}'; color: red !important;\" />",
      false
    );
    assert.match(r20ImpSvelteBrace, /!important/, "R20 M8: style content '{not-svelte}' must not swallow trailing !important");

    // Round 21 regressions (R21-A2-M2, R21-A2-M3, R21-A2-M5):
    const r21ArrowSpans = computeJsOuterStringSpans('const fn = () => `"--fake-var": "#ff00aa !important"`;\nconst q = gql<User>`\n  "--gql-var": "#112233"\n`;\n');
    assert.equal(r21ArrowSpans.length, 2, "R21 M2: arrow fn => and gql<User> generic template literals must emit outer spans");
    const r21GenSpans = computeJsOuterStringSpans('const fn = gql<{ id: string }>`"--nested": 1`;\n');
    assert.equal(r21GenSpans.length, 1);
    const r21TplCustom1 = blankStyledTemplateCustomPropsPreservingLines(
      'const G = styled.div`&::after { content: "${y ? \'a"\' : \'c\'}"; } --custom: #ff00aa !important;`;'
    );
    assert.doesNotMatch(r21TplCustom1, /--custom|#ff00aa|!important/, "R21 M3: ${...} quote inside cssQ must not unblank trailing --custom");
    const r21TplCustom2 = blankStyledTemplateCustomPropsPreservingLines(
      'const H = styled.div`--custom: "${y ? \'a"\' : \'c\'}"; color: #ff00aa !important;`;'
    );
    assert.match(r21TplCustom2, /color: #ff00aa !important;/, "R21 M3: ${...} quote inside declQuote must not blank past custom-prop ';'");
    const r21SvelteBlank = blankCssCustomPropDeclsPreservingLines(
      "--x: {active ? '#ff00aa !important' : '#112233'}; color: var(--x);",
      { allowBracedExpr: true }
    );
    assert.doesNotMatch(r21SvelteBlank, /#ff00aa|!important|#112233/, "R21 M5: Svelte style --var: {...} must blank through ';'");
    assert.match(r21SvelteBlank, /color: var\(--x\);/);

    // Round 22 regressions (R22-A2-H2, R22-A2-M2, R22-A2-M4, R22-A2-M5, R22-A2-L4):
    // 1. Indented JSX prose backtick must not swallow trailing {/* dsaf-ignore ... */} or comments
    const r22JsxProse = [
      "<p>",
      "  `literal backtick in JSX prose",
      "</p>",
      "{/* <video autoplay src=\"a.mp4\" /> */}",
      "// dsaf-ignore dsaf/important-override -- documented editorial exception",
      '<div style={{ color: "red !important" }} />',
    ].join("\n");
    assert.doesNotMatch(stripCommentsPreservingLines(r22JsxProse), /autoplay/, "R22 H2: indented JSX prose backtick must not open template literal");
    assert.equal(parseInlineIgnores(r22JsxProse).length, 1, "R22 H2: dsaf-ignore after indented JSX prose backtick must still be parsed");

    // 2. isValidJsObjKeyPos rejects JSX prose comma/semicolon while keeping real object keys
    const r22Prose = '<p>Example, "--fake-a": #ff00aa; Syntax; "--fake-b": 1</p>';
    assert.equal(isValidJsObjKeyPos(r22Prose, r22Prose.indexOf('"--fake-a"')), false);
    assert.equal(isValidJsObjKeyPos(r22Prose, r22Prose.indexOf('"--fake-b"')), false);
    const r22RealObj = 'const x = { a: 1, "--real-var": "#fff" };';
    assert.equal(isValidJsObjKeyPos(r22RealObj, r22RealObj.indexOf('"--real-var"')), true);

    // 3. endsWithGenericTaggedTemplate supports backtick template literal types inside TS generics
    const r22Gen1 = 'const q = gql<`a > b`>`"--var": 1`;';
    assert.equal(endsWithGenericTaggedTemplate(r22Gen1, r22Gen1.lastIndexOf('`"--var"')), true);
    const r22Gen1Spans = computeJsOuterStringSpans(r22Gen1);
    assert.equal(r22Gen1Spans.length, 2);
    const r22Gen1VarIdx = r22Gen1.indexOf('"--var"');
    assert.equal(r22Gen1Spans.some(([s0, e0]) => r22Gen1VarIdx > s0 && r22Gen1VarIdx < e0), true);
    assert.match(
      stripCommentsPreservingLines('const q = gql<`a /* b`>`"--var": 1`;\nexport const Btn = () => <button className="outline-none" />;'),
      /outline-none/
    );
    const r22Gen2 = 'const S = styled.div<{ msg: `don\'t > ok` }>`"--var": 1`;';
    assert.equal(endsWithGenericTaggedTemplate(r22Gen2, r22Gen2.lastIndexOf('`"--var"')), true);
    const r22Gen2Spans = computeJsOuterStringSpans(r22Gen2);
    assert.equal(r22Gen2Spans.length, 2);
    const r22VarIdx = r22Gen2.indexOf('"--var"');
    assert.equal(r22Gen2Spans.some(([s0, e0]) => r22VarIdx > s0 && r22VarIdx < e0), true);

    // 4. Nested css`...` inside styled`...` ${...} preserves CSS quote masking & real !important
    const r22NestedContent = extractImportantStyleSurfacePreservingLines(
      'const B = styled.div`${(p) => p.hot ? css`content: "!important";` : ""}`;',
      false
    );
    assert.doesNotMatch(r22NestedContent, /!important/, "R22 M5: nested css`content: \"!important\"` must stay masked");
    const r22NestedReal = extractImportantStyleSurfacePreservingLines(
      'const B = styled.div`${(p) => p.hot ? css`color: red !important;` : ""}`;',
      false
    );
    assert.match(r22NestedReal, /!important/, "R22 M5: nested css`color: red !important;` must preserve !important");

    // 5. blankStyledTemplateCustomPropsPreservingLines stops before closing ')' of @supports (--x: ...)
    const r22StyledSupp = blankStyledTemplateCustomPropsPreservingLines(
      'const B = styled.div`@supports (--brand: #ff00aa !important) { color: #123456; }`;'
    );
    assert.doesNotMatch(r22StyledSupp, /#ff00aa|!important/);
    assert.match(r22StyledSupp, /\) \{ color: #123456; \}/);

    // 6. Round 23 regressions (#13, #14, #21, #22, #38): multiline JSX prose backtick, emoji UTF-16 offsets,
    // [data-theme-toggle] selector preservation, comparison strings in style={{}}, and strict parseArgs exit 2
    const r23Backtick = [
      "<p>",
      "  Press `Enter to confirm",
      "</p>",
      "// dsaf-ignore dsaf/important-override -- documented editorial exception",
      '<div style={{ color: "red !important" }} />',
      '{/* <button className="outline-none" /> */}',
    ].join("\n");
    assert.equal(parseInlineIgnores(r23Backtick).length, 1);
    assert.doesNotMatch(stripCommentsPreservingLines(r23Backtick), /outline-none/);
    const r23EmojiSurf = extractImportantStyleSurfacePreservingLines(
      'const icons = ["🎨","✨","🚀","🔥","✅","🎉","💡","⚡","🔒","📌"];\nconst Box = styled.div`\n  color: red !important;\n`;\n',
      false
    );
    assert.match(r23EmojiSurf, /!important/);
    assert.match(
      stripTokenBlocksPreservingLines("[data-theme-toggle] { color: #ff00aa !important; }\n"),
      /#ff00aa !important/
    );
    assert.doesNotMatch(
      extractImportantStyleSurfacePreservingLines('<div style={{ color: mode === "!important" ? "red" : "blue" }} />\n', false),
      /!important/
    );
    const ciSelfPath = fileURLToPath(import.meta.url);
    assert.equal(spawnSync(process.execPath, [ciSelfPath, "--bogus-flag-xyz"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [ciSelfPath, "extra"], { encoding: "utf8" }).status, 2);

    // Round 24 regressions (A2-H3 vars-only token stripping, A2-M4 Svelte |important, A3-M4 regex in JSX expr, A3-L7 90s')
    const r24DarkVarsOnly = stripTokenBlocksPreservingLines(
      ".dark {\n  --bg: #0b0e14;\n  color: #ff00aa !important;\n  padding: 13px;\n}\n@theme { --color-ink: #111111; color: #222222; }\n"
    );
    assert.doesNotMatch(r24DarkVarsOnly, /#0b0e14/, "R24 A2-H3: .dark --bg token variable must be blanked");
    assert.match(r24DarkVarsOnly, /color: #ff00aa !important;/, "R24 A2-H3: regular decls inside .dark must stay visible");
    assert.match(r24DarkVarsOnly, /padding: 13px;/, "R24 A2-H3: spacing decls inside .dark must stay visible");
    assert.doesNotMatch(r24DarkVarsOnly, /#111111|#222222/, "R24 A2-H3: @theme block must remain fully masked");

    const r24SvelteImp = extractImportantStyleSurfacePreservingLines(
      '<div style:color|important="red" />\n<span style:background|important={bgVar} />\n',
      false
    );
    assert.equal((r24SvelteImp.match(/!important/g) || []).length, 2, "R24 A2-M4: Svelte |important directives must surface !important");

    const r24RegexInAttr = stripCommentsPreservingLines(
      `<Comp fn={() => /<a>/.test(x)} alt='Keep multiline\nline' />\n<!-- <div class="transition-all"></div> -->`
    );
    assert.doesNotMatch(r24RegexInAttr, /transition-all/, "R24 A3-M4: /<a>/ inside JSX expr must not confuse isHtmlAttrAssign");

    const r24Decade = stripCommentsPreservingLines(`<p>In the 90s' scene</p>\n<!-- <div class="transition-all"></div> -->`);
    assert.doesNotMatch(r24Decade, /transition-all/, "R24 A3-L7: 90s' decade possessive must not open a single-quote string");

    // Round 25 regressions (R25 A1/A2/A4):
    const r25StyleSrc = [
      '<script>const fake = "<style>.a { transition: all; }</style>";</script>',
      '<!-- <style>.cmt { transition: all; }</style> -->',
      '<div>{"<style>.expr { transition: all; }</style>"}</div>',
      '<p>&lt;style&gt;fake&lt;/style&gt; and <style>.x { content: "</style>"; transition: all; }</style></p>',
      '<style lang="scss">.real { color: #ff00aa; }</style>',
    ].join("\n");
    const r25RealStyles = extractRealStyleBlocks(r25StyleSrc, null, { isMarkupSfc: true, braceExprs: true });
    assert.equal(r25RealStyles.length, 2, "R25 A2-H5: must extract only real <style> blocks and respect CSS strings");
    assert.match(r25RealStyles[0].text, /content: "<\/style>"/);
    assert.equal(extractRealStyleBlocks('const fake = "<style>.a{}</style>";', null, { isMarkupSfc: false }).length, 0);

    const r25AstroSrc = [
      "---",
      'const docStr = "<div class=\\"outline-none\\" style=\\"color:red !important\\">demo</div>";',
      "---",
      '<button class="focus-visible:ring-2">OK</button>',
    ].join("\n");
    const r25AstroCtx = scanMarkupContexts(r25AstroSrc, { isMarkupSfc: true, braceExprs: true });
    assert.equal(r25AstroCtx.openTags.length, 1, "R25 A2-H4: HTML string in Astro frontmatter must not become an openTag");
    assert.equal(r25AstroCtx.openTags[0].tag, "button");

    const r25BracketSfc = '<div class:[&_svg]:outline-none={a} class:[&>svg]:ring-0={b} class:[&_svg{stroke:red}]:outline-none={c} style:color|important="red" />';
    const r25BracketCtx = scanMarkupContexts(r25BracketSfc, { isMarkupSfc: true, braceExprs: true });
    assert.equal(r25BracketCtx.openTags.length, 1, "R25 A2-M1: unquoted Tailwind brackets in Svelte directives must parse as openTag");

    const r25ImpGated = extractImportantStyleSurfacePreservingLines(
      [
        '<p>style="color:red !important" styled.div`color:red !important`</p>',
        '<div title=\'style="color:red !important"\' />',
        'const s = \'<div style="color:red !important">\';',
        '<div style="color: red !important" />',
      ].join("\n"),
      false
    );
    assert.equal((r25ImpGated.match(/!important/g) || []).length, 1, "R25 A2-M3: prose/attr/string fake style must not emit !important");

    const r25StaticDocMask = maskProseAndDocStringsPreservingLines(
      '<img alt="#ff00aa" aria-label="#112233" /><div className="bg-[#445566]" />'
    );
    assert.doesNotMatch(r25StaticDocMask, /#ff00aa|#112233/, "R25 A2-M4: static quoted doc attributes must be masked");
    assert.match(r25StaticDocMask, /#445566/);

    // assertWritableOutputFile / assertWritableOutputDir reject live+broken leaf symlinks & rootDir escape
    const r25SecDir = mkdtempSync(join(scratch, "r25-sec-"));
    const r25Repo = join(r25SecDir, "repo");
    const r25Outside = join(r25SecDir, "outside");
    mkdirSync(r25Repo, { recursive: true });
    mkdirSync(r25Outside, { recursive: true });
    const r25OutTarget = join(r25Outside, "secret.json");
    writeFileSync(r25OutTarget, "{}", "utf8");
    symlinkSync(r25OutTarget, join(r25Repo, "live-leaf.json"));
    symlinkSync(join(r25Outside, "missing.json"), join(r25Repo, "broken-leaf.json"));
    symlinkSync(r25Outside, join(r25Repo, "esc-dir"));
    assert.throws(() => assertWritableOutputFile(join(r25Repo, "live-leaf.json"), "--out"), /Refusing symlinked output path/);
    assert.throws(() => assertWritableOutputFile(join(r25Repo, "broken-leaf.json"), "--out"), /Refusing symlinked output path/);
    assert.throws(() => assertWritableOutputFile(join(r25Repo, "esc-dir/out.json"), "--out", { rootDir: r25Repo }), /escapes repository root/);
    assert.throws(() => assertWritableOutputDir(join(r25Repo, "esc-dir"), "--out"), /Refusing symlinked output path/);
    assert.equal(isDirectCliEntry(import.meta.url, resolve(fileURLToPath(import.meta.url))), true);
    const r25SelfSym = join(r25Repo, "ci-report-sym.mjs");
    symlinkSync(fileURLToPath(import.meta.url), r25SelfSym);
    assert.equal(isDirectCliEntry(import.meta.url, r25SelfSym), true);

    // Round 26 regressions (A2-H1 symlinked rootDir containment + A2-M9 '24 contraction waiver)
    const r26SymRoot = join(r25SecDir, "sym-repo");
    symlinkSync(r25Repo, r26SymRoot);
    const realRepo = realpathSync(r25Repo);
    assert.throws(
      () => assertWritableOutputFile(join(realRepo, "esc-dir/pwn.json"), "--out", { rootDir: r26SymRoot }),
      /escapes repository root/
    );
    assert.throws(
      () => assertWritableOutputDir(join(realRepo, "esc-dir/sub"), "--out-dir", { rootDir: r26SymRoot }),
      /escapes repository root/
    );
    const r26YearProse = '<p>Class of \'24</p> <!-- hidden comment --> {/* dsaf-ignore dsaf/important-override -- intentional override */}';
    assert.doesNotMatch(stripCommentsPreservingLines(r26YearProse), /hidden comment/);
    assert.equal(parseInlineIgnores(r26YearProse).length, 1);

    // Round 27 regressions (A2-H1 markup /* and // text, A2-H2 template after >, A2-H3 CSS-in-JS comments & waivers, A2-M1 SARIF/GH symlinked repoRoot)
    const r27JsxGlob = 'export const A = () => <div><span>/*</span><button className="outline-none" /></div>;';
    assert.match(stripCommentsPreservingLines(r27JsxGlob), /outline-none/);
    const r27JsxLineSlash = 'export const B = () => <div><span>path // note</span> <button className="outline-none" /></div>;';
    assert.match(stripCommentsPreservingLines(r27JsxLineSlash), /outline-none/);
    const r27HtmlGlob = '<p>Glob: src/* and CSS /*</p><button class="outline-none">Go</button>';
    assert.match(stripCommentsPreservingLines(r27HtmlGlob), /outline-none/);
    const r27GtTpl = 'const ok = a > 0; styled(Box)`background: url(x); /* just prose`\nexport const Btn = () => <button className="outline-none" />;';
    assert.match(stripCommentsPreservingLines(r27GtTpl), /outline-none/);
    const r27CssInJs = 'const Box = styled.div`\n  /* dsaf-ignore dsaf/important-override -- needed to override legacy third-party utility */\n  color: #111111 !important;\n`;';
    assert.equal(parseInlineIgnores(r27CssInJs).length, 1);
    const r27ImpCssInJs = extractImportantStyleSurfacePreservingLines('const Box = styled.div`/* color: #111 !important; */ color: var(--fg);`;', false);
    assert.doesNotMatch(r27ImpCssInJs, /!important/);
    const r27SarifSym = formatSarif(
      [{ ruleId: "dsaf/no-100vw", tier: "floor", severity: "error", file: join(realRepo, "page.html"), line: 1, message: "bad" }],
      { repoRoot: r26SymRoot }
    );
    assert.equal(r27SarifSym.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "page.html");
    const r27GhSym = formatGithubAnnotations(
      [{ ruleId: "dsaf/no-100vw", tier: "floor", severity: "error", file: join(realRepo, "page.html"), line: 1, message: "bad" }],
      { repoRoot: r26SymRoot }
    );
    assert.match(r27GhSym, /^::error file=page\.html,/);

    // Round 28 regressions (A2-H1 open-markup /* and // with balanced children and >8KB prose; A2-L1 <style> /* comment */ consistency)
    const r28BalancedSlashStar = 'export const Card = () => (\n  <div>\n    Pattern: foo/*\n    <span className="transition-all outline-none">Danger</span>\n    Pattern: bar*/\n  </div>\n);';
    assert.match(stripCommentsPreservingLines(r28BalancedSlashStar), /transition-all outline-none/, "R28 A2-H1: literal /*...*/ across child markup must stay intact");
    const r28ShareLineSlash = 'export const Card2 = () => (\n  <div>\n    Visit //server/share <button className="outline-none" />\n  </div>\n);';
    assert.match(stripCommentsPreservingLines(r28ShareLineSlash), /outline-none/, "R28 A2-H1: literal //server/share in open JSX must not wipe sibling <button>");
    const r28LongOpenDiv = `<div>\n${"plain prose words ".repeat(600)}\nPattern: foo/*\n<span>ok</span>\n<button className="outline-none" />\n</div>`;
    assert.match(stripCommentsPreservingLines(r28LongOpenDiv), /outline-none/, "R28 A2-H1: >8KB open element prose must remain tracked as open markup");
    const r28StyleCommentedImp = extractImportantStyleSurfacePreservingLines("<style>\n/* color: red !important; */\n.ok { color: var(--fg); }\n</style>", false);
    assert.doesNotMatch(r28StyleCommentedImp, /!important/, "R28 A2-L1: extractImportantStyleSurfacePreservingLines must strip comments inside <style>");

    // Round 29 (A2-H2): Svelte element with 2+ chained event modifiers must parse as valid open tag
    const r29SvelteMod = '<button on:click|preventDefault|stopPropagation={go} class="p-4 outline-none">Go</button>';
    const r29SvelteCtx = scanMarkupContexts(r29SvelteMod, { isSvelte: true });
    assert.equal(r29SvelteCtx.openTags.length, 1, "R29 A2-H2: chained Svelte event modifiers must not abort open tag parsing");
    assert.equal(r29SvelteCtx.openTags[0].attrValueSpans.length, 1);
    assert.equal(r29SvelteCtx.openTags[0].exprSpans.length, 1);

    // Round 30 regressions (A2-H1 unified markup/brace cursor & incomplete tag handling, A2-M2 SVG in JS string, A2-M3 regex after "(" string paren, parity fixes)
    const r30FnJsxBody = [
      "export function Panel() {",
      "  return (",
      "    <div>",
      "      // Route A / Route B",
      '      /* prose /* star */',
      '      <button className="outline-none transition-all" />',
      "    </div>",
      "  );",
      "}",
    ].join("\n");
    const r30FnClean = stripCommentsPreservingLines(r30FnJsxBody);
    assert.match(r30FnClean, /outline-none transition-all/, "R30 A2-H1: // and /* inside JSX returned from function brace must stay intact");
    assert.doesNotMatch(
      stripCommentsPreservingLines('<div // attr note\n  className="outline-none"\n/>'),
      /attr note/,
      "R30 A2-H1: comment inside incomplete open tag header must be stripped"
    );
    assert.match(
      stripCommentsPreservingLines('const A = () => <div className={`px-4`}><span className="outline-none" /></div>;'),
      /outline-none/,
      "R30 A2-H1: template literal inside incomplete tag attr expr must remain balanced"
    );
    assert.match(
      stripCommentsPreservingLines('const B = () => <Comp header={<div>// keep prose</div>} className="outline-none" />;'),
      /\/\/ keep prose[\s\S]*outline-none/,
      "R30 A2-H1: JSX children inside open tag brace attr expr must preserve prose"
    );
    assert.deepEqual(
      findSvgBlockRanges('const open = "<svg>";\nconst c = "#ff00aa";\nconst close = "</svg>";\n'),
      [],
      "R30 A2-M2: <svg> / </svg> inside JS string literals must not produce SVG range"
    );
    assert.equal(
      findSvgBlockRanges('<p>Don\'t panic</p>\n<svg viewBox="0 0 10 10"><path /></svg>', { isMarkupSfc: true }).length,
      1,
      "R30 A2-M2: real <svg> after apostrophe prose in markup must still be matched"
    );
    const r30ParenStrRegex = 'if (s === "(") !/[/*]/.test(x);\nif (s === "(") !/a\\/*b/.test(x);\nconst bad = "outline-none";\n';
    assert.match(
      stripCommentsPreservingLines(r30ParenStrRegex),
      /outline-none/,
      "R30 A2-M3: '(' inside string literal must not make !/ look like TS non-null assertion"
    );
    const r30Expr = 'if (s === "(") !/[/*]/.test(x)';
    assert.notEqual(
      skipJsRegexInExpr(r30Expr, r30Expr.indexOf("!/") + 1, "!", 0),
      -1,
      "R30 A2-M3: skipJsRegexInExpr must recognize regex after ! preceded by (\"(\")"
    );
    const r30TsBangExpr = 'getVal(")")!/2';
    assert.equal(
      skipJsRegexInExpr(r30TsBangExpr, r30TsBangExpr.indexOf("!/") + 1, "!", 0),
      -1,
      "R30 A2-M3: genuine TS non-null assertion getVal(\")\")!/2 must still be division"
    );
    assert.equal(
      scanMarkupContexts('const id = <Item>(x: Item): Item => x;\nexport const V = () => <Item><span>hi</span></Item>;').openTags.filter((t) => t.tag === "item").length,
      1,
      "R30 parity: TS generic <Item>(x: Item): Item => must not pair with later <Item></Item>"
    );

    // Round 31 regressions (A2-H1 async generic + A3-M1 parity \" in HTML/JSX attrs)
    const r31AsyncRes = scanMarkupContexts(
      'const f = async <Foo>(x: Foo): Promise<Foo> => x;\nconst C = () => cva("p-[13px]");\nexport const V = () => <Foo><span /></Foo>;'
    );
    assert.equal(r31AsyncRes.openTags.filter((t) => t.tag === "foo").length, 1, "R31 A2-H1: async <Foo>(x: Foo): Promise<Foo> must not push phantom <Foo>");
    assert.equal(r31AsyncRes.proseSpans.length, 0, "R31 A2-H1: cva() after async generic must not fall in proseSpans");
    assert.match(
      stripCommentsPreservingLines('const A = () => <div data-win="\\" style={{ color: "#ff00aa" }} />;\n'),
      /#ff00aa/,
      'R31 A3-M1: data-win="\\" in JSX attribute must close at quote and not swallow rest of element'
    );

    // Round 32 regressions (A2-H2 \" in HTML/JSX/Svelte attrs + A3-H3 interface call-sig generics + A2-M5 var() prose doc strings)
    const r32AttrHtml = '<input data-sep="\\"><video data-sep="\\" autoplay src="/x.mp4"></video>';
    const r32AttrCtx = scanMarkupContexts(r32AttrHtml, { isMarkupSfc: true });
    assert.equal(r32AttrCtx.openTags.filter((t) => t.tag === "video").length, 1, 'R32 A2-H2: data-sep="\\" must close at quote so <video> parses');
    assert.equal(
      findSvgBlockRanges('<svg data-win="\\"><path fill="#ff00aa" /></svg>').length,
      1,
      'R32 A2-H2: <svg data-win="\\"> must parse as SVG block'
    );
    assert.equal(
      findSvelteStyleDirectives('<div style:color="red\\" class="x">').length,
      1,
      'R32 A2-H2: Svelte directive value with trailing \\ must stop at closing quote'
    );
    assert.match(
      stripCommentsPreservingLines('export const A = () => <div data-win="\\"><p>// keep</p></div>;'),
      /\/\/ keep/,
      'R32 A2-H2: trailing backslash in data-win="\\" must not leave markup cursor open'
    );
    const r32CallSigSrc = 'interface I { <Item>(x: Item): void; }\nexport const B = () => cva("bg-[#ff00aa]");\nexport const V = () => <Item><span>hi</span></Item>;';
    const r32CallSig = scanMarkupContexts(r32CallSigSrc);
    assert.equal(r32CallSig.openTags.filter((t) => t.tag === "item").length, 1, "R32 A3-H3: interface call-sig <Item>(x: Item): void; must not pair with <Item>");
    const cvaIdx = r32CallSigSrc.indexOf('cva("bg-[#ff00aa]")');
    assert.equal(r32CallSig.proseSpans.some((sp) => cvaIdx >= sp[0] && cvaIdx < sp[1]), false, "R32 A3-H3: intermediate cva() must not fall inside proseSpans");
    const r32ProseMasked = maskProseAndDocStringsPreservingLines(
      'const doc = "Do not use var(--brand-primary) in raw code";\nconst ok = "var(--brand-primary)";\n<div style={{ color: "var(--brand-primary)" }} />;\n'
    );
    assert.doesNotMatch(r32ProseMasked.split("\n")[0], /--brand-primary/, "R32 A2-M5: instructional string literal with var() must be masked");
    assert.match(r32ProseMasked.split("\n")[1], /--brand-primary/, "R32 A2-M5: literal var(--brand-primary) CSS value must remain");
    assert.match(r32ProseMasked.split("\n")[2], /--brand-primary/, "R32 A2-M5: style attr var(--brand-primary) must remain");

    // Round 33 regressions (A2-M5 multiline block/HTML dsaf-ignore + A3-L10 untyped interface call-sig generics)
    const r33CssSrc = "/*\n  dsaf-ignore dsaf/important-override -- legacy widget cascade override\n*/\n.a { color: red !important; }\n";
    const r33CssRes = applyIgnores(
      [{ ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", line: 4, message: "!important" }],
      r33CssSrc,
      "r33.css"
    );
    assert.equal(r33CssRes.active.length, 0, "R33 A2-M5: multiline /* dsaf-ignore */ must waive line after */");
    assert.equal(r33CssRes.waived.length, 1);
    assert.equal(r33CssRes.unusedIgnores.length, 0);

    const r33HtmlSrc = "<!--\n  dsaf-ignore dsaf/hardcoded-color\n  -- third-party embed color token\n-->\n<div style=\"color: #112233\"></div>\n";
    const r33HtmlRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", line: 5, message: "#112233" }],
      r33HtmlSrc,
      "r33.html"
    );
    assert.equal(r33HtmlRes.active.length, 0, "R33 A2-M5: multiline <!-- dsaf-ignore --> must waive line after -->");
    assert.equal(r33HtmlRes.waived.length, 1);

    const r33UntypedSigSrc = 'interface I { <Item>(x): void; }\nexport const V = () => <Item><span>hi</span></Item>;';
    const r33UntypedSig = scanMarkupContexts(r33UntypedSigSrc);
    assert.equal(r33UntypedSig.openTags.filter((t) => t.tag === "item").length, 1, "R33 A3-L10: untyped interface call-sig <Item>(x): void; must not pair with <Item>");

    // Round 34 (A2-M13 Astro frontmatter `\n---` in JS template/comment, A2-L14 wrapped `{ /* dsaf-ignore */ }`, A2-L15 formatSarif undefined message):
    const r34AstroSrc = [
      "---",
      "const divider = `section 1",
      "---",
      "section 2`;",
      "const exampleHtml = '<button class=\"outline-none\" style=\"color: red !important;\">Demo</button>';",
      "---",
      '<button class="focus-visible:ring-2">Real</button>',
    ].join("\n");
    const r34AstroCtx = scanMarkupContexts(r34AstroSrc, { isMarkupSfc: true });
    assert.equal(
      r34AstroCtx.openTags.filter((t) => t.tag === "button").length,
      1,
      "R34 A2-M13: --- inside Astro frontmatter template literal must not close frontmatter early"
    );
    const exIdx = r34AstroSrc.indexOf("outline-none");
    assert.equal(
      r34AstroCtx.jsStringSpans.some(([s0, e0]) => exIdx >= s0 && exIdx < e0),
      true,
      "R34 A2-M13: exampleHtml after embedded --- inside frontmatter must remain inside jsStringSpans"
    );

    const r34WrappedJsx = [
      "export const A = () => (",
      "  <div>",
      "    {",
      "      /* dsaf-ignore dsaf/important-override -- override legacy portal style rule */",
      "    }",
      '    <div style={{ color: "red !important" }} />',
      "  </div>",
      ");",
    ].join("\n");
    const r34WrappedRes = applyIgnores(
      [{ ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", line: 6, message: "!important" }],
      r34WrappedJsx,
      "r34-wrapped.tsx"
    );
    assert.equal(r34WrappedRes.active.length, 0, "R34 A2-L14: Prettier-wrapped { /* dsaf-ignore */ } must waive line 6 after closing brace");
    assert.equal(r34WrappedRes.waived.length, 1);
    assert.equal(r34WrappedRes.unusedIgnores.length, 0);

    const r34Sarif = formatSarif([{ ruleId: "dsaf/hardcoded-color", severity: "note", file: "" }]);
    assert.equal(typeof r34Sarif.runs[0].results[0].message.text, "string", "R34 A2-L15: formatSarif message.text must always be defined string");
    assert.ok(r34Sarif.runs[0].results[0].message.text.length > 0);

    // Round 36 (R35-A2-H5 </script> in string literal + R35-A2-M3 JSX line comment { \n // dsaf-ignore ... \n }):
    const r36Vue1 = [
      "<script>",
      'const x = "</script><button class=\\"outline-none\\">fake</button>";',
      "</script>",
      '<template><button class="px-2">ok</button></template>',
    ].join("\n");
    const r36Vue1Ctx = scanMarkupContexts(r36Vue1, { isMarkupSfc: true });
    const r36Btns = r36Vue1Ctx.openTags.filter((t) => t.tag === "button");
    assert.equal(r36Btns.length, 1, "R36 A2-H5: only the real <template> button must be in openTags");
    assert.doesNotMatch(r36Vue1.slice(r36Btns[0].start, r36Btns[0].end), /outline-none/, "R36 A2-H5: fake </script><button outline-none> inside JS string must not leak as DOM tag");
    const r36Vue2 = [
      "<script>",
      'const tag = "</script><div>";',
      "// <video autoplay />",
      "</script>",
      '<template><button class="px-2">ok</button></template>',
    ].join("\n");
    assert.doesNotMatch(
      stripCommentsPreservingLines(r36Vue2),
      /<video/,
      "R36 A2-H5: // <video autoplay /> after '</script><div>' string must still be stripped as JS comment"
    );
    const r36JsxLine = [
      "export function App() {",
      "  return (",
      "    <div>",
      "      {",
      "        // dsaf-ignore dsaf/tailwind-arbitrary -- intentional design token",
      "      }",
      '      <div className="p-[13px]" />',
      "    </div>",
      "  );",
      "}",
    ].join("\n");
    const r36JsxRes = applyIgnores(
      [{ ruleId: "dsaf/tailwind-arbitrary", tier: "reflex", severity: "warning", line: 7, message: "p-[13px]" }],
      r36JsxLine,
      "r36.tsx"
    );
    assert.equal(r36JsxRes.active.length, 0, "R36 A2-M3: Prettier-wrapped { // dsaf-ignore } line comment must waive line 7");
    assert.equal(r36JsxRes.unusedIgnores.length, 0);

    const r36Ternary = [
      "ok",
      "  ? // dsaf-ignore dsaf/hardcoded-color -- legacy third-party chart theme",
      '    ".chart { color: #ff00aa; }"',
      '  : ""',
    ].join("\n");
    const r36TernaryRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", line: 3, message: "#ff00aa" }],
      r36Ternary,
      "r36-ternary.tsx"
    );
    assert.equal(r36TernaryRes.active.length, 0, "R36: Prettier-formatted ternary branch ? // dsaf-ignore must waive line 3");
    assert.equal(r36TernaryRes.waived.length, 1);
    assert.equal(r36TernaryRes.unusedIgnores.length, 0);

    const r36InlineCss = "color: #ff00aa; /* dsaf-ignore dsaf/hardcoded-color -- legacy chart palette */";
    const r36InlineRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", line: 1, message: "#ff00aa" }],
      r36InlineCss,
      "r36-inline.css"
    );
    assert.equal(r36InlineRes.active.length, 0, "R36: real inline CSS comment must still waive its own line");
    assert.equal(r36InlineRes.unusedIgnores.length, 0);

    // Round 37 (R36-A2-M1 SFC <script lang="ts"> angle-bracket cast + R36-A2-M3 stacked Prettier JSX waivers):
    const r37SfcTs = [
      '<script setup lang="ts">',
      'const el = <HTMLElement>document.getElementById("x");',
      'const B = styled.button`outline: none; color: #ff00aa;`;',
      "</script>",
      '<template><div class="ok">ok</div></template>',
    ].join("\n");
    const r37SfcCtx = scanMarkupContexts(r37SfcTs, { isMarkupSfc: true });
    const line3Off = r37SfcTs.indexOf("const B");
    assert.equal(
      r37SfcCtx.proseSpans.some(([s0, e0]) => line3Off >= s0 && line3Off < e0),
      false,
      "R37 A2-M1: <HTMLElement> cast in SFC <script lang='ts'> must not classify following code as JSX proseSpans"
    );
    const r37SfcTsx = ['<script lang="tsx">', "const x = <div>hi</div>;", "</script>"].join("\n");
    assert.ok(
      scanMarkupContexts(r37SfcTsx, { isMarkupSfc: true }).openTags.some((t) => t.tag === "div"),
      "R37 A2-M1: SFC <script lang='tsx'> must still scan embedded JSX tags"
    );

    const r37StackedJsx = [
      "{",
      "  /* dsaf-ignore dsaf/tailwind-arbitrary -- valid first waiver reason */",
      "  /* dsaf-ignore dsaf/important-override -- valid second waiver reason */",
      "}",
      '<div className="p-[13px] !text-red-500" />',
    ].join("\n");
    const r37StackedRes = applyIgnores(
      [
        { ruleId: "dsaf/tailwind-arbitrary", tier: "reflex", severity: "warning", line: 5, message: "p-[13px]" },
        { ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", line: 5, message: "!text-red-500" },
      ],
      r37StackedJsx,
      "r37-stacked.tsx",
      { reportUnusedIgnores: true }
    );
    assert.equal(r37StackedRes.active.length, 0, "R37 A2-M3: both stacked Prettier JSX comments must target line 5");
    assert.equal(r37StackedRes.waived.length, 2);
    assert.equal(r37StackedRes.unusedIgnores.length, 0);

    // Round 38 (R37-A3-L1 unified waiver boilerplate rejection parity):
    assert.equal(isBoilerplateReason("temporary fix"), true, "R38 A3-L1: 'temporary fix' must be rejected as boilerplate");
    assert.equal(isBoilerplateReason("will fix later"), true, "R38 A3-L1: 'will fix later' must be rejected as boilerplate");
    assert.equal(isBoilerplateReason("intentional."), true, "R38 A3-L1: 'intentional.' must be rejected as boilerplate");

    // D5 (R-06, G9): boilerplate reasons, malformed/unknown inline waivers, central .dsaf/waivers.json with expiry and Floor policy
    assert.equal(isBoilerplateReason("TODO fix later please"), true, "D5: a reason made only of boilerplate words is rejected");
    assert.equal(isBoilerplateReason("xxxxxxxxxxxxxxxx"), true, "D5: a junk reason is rejected");
    assert.equal(isBoilerplateReason("legacy widget cascade override"), false, "D5: a concrete reason that contains a boilerplate word is kept");
    const d5Inline = applyIgnores(
      [{ file: "d5.css", line: 5, ruleId: "dsaf/hardcoded-color", tier: "reflex", message: "hex" }],
      [
        "/* dsaf-ignore */",
        "/* dsaf-ignore dsaf/hardcoded-color, dsaf/important-override -- two rules in one comment */",
        "/* dsaf-ignore dsaf/hardcoded-colour -- typo in the rule id here */",
        "/* dsaf-ignore dsaf/hardcoded-color -- TODO fix later please */",
        ".a { color: #ff00aa; }",
      ].join("\n"),
      "d5.css"
    );
    assert.deepEqual(
      d5Inline.active.map((f) => `${f.line}:${f.ruleId}:${f.severity}`).sort(),
      ["1:dsaf/waiver-malformed:warning", "2:dsaf/waiver-malformed:warning", "3:dsaf/waiver-malformed:warning", "4:dsaf/waiver-reason-weak:warning", "5:dsaf/hardcoded-color:warning"],
      "D5: blanket, multi-rule and unknown-rule dsaf-ignore are reported without --report-unused-ignores; boilerplate reason does not waive"
    );
    assert.equal(d5Inline.waived.length, 0);

    const d5Ok = { rule: "dsaf/hardcoded-color", files: "src/legacy/**", reason: "Partner palette is locked by contract", owner: "web-platform" };
    for (const [bad, re] of [
      [{ ...d5Ok, ruleId: "x" }, /waivers\[0\] \(dsaf\/hardcoded-color\): unknown key "ruleId"/],
      [{ ...d5Ok, rule: "dsaf/no-such-rule" }, /waivers\[0\] \(dsaf\/no-such-rule\): unknown rule id/],
      [{ ...d5Ok, rule: "dsaf/unused-ignore" }, /cannot be waived/],
      [{ ...d5Ok, expires: "2026-02-30" }, /"expires" must be a real date/],
      [{ ...d5Ok, expires: "30/01/2026" }, /"expires" must be a real date/],
      [{ ...d5Ok, reason: undefined }, /"reason" is required/],
      [{ ...d5Ok, reason: "TODO fix later please" }, /concrete justification/],
      [{ ...d5Ok, owner: " " }, /"owner" is required/],
      [{ ...d5Ok, files: undefined }, /needs either "files"/],
      [{ ...d5Ok, files: undefined, file: "a.css", snippetHash: "abc" }, /needs either "files"/],
    ]) {
      assert.throws(() => parseWaivers({ waivers: [JSON.parse(JSON.stringify(bad))] }), re);
    }
    assert.deepEqual(parseWaivers({ waivers: [{ id: "dsaf/hardcoded-color", tier: "reflex", reason: "scorecard waiver", evidence: {} }] }), [], "D5: scorecard-shaped entries are not gate waivers");

    const d5Root = join(scratch, "d5");
    mkdirSync(join(d5Root, ".dsaf"), { recursive: true });
    mkdirSync(join(d5Root, ".git"), { recursive: true }); // the walk up from src/ stops at the repository root
    mkdirSync(join(d5Root, "src", "legacy"), { recursive: true });
    writeFileSync(join(d5Root, "src", "legacy", "a.css"), ".a {\n  color: #ff00aa;\n}\n");
    const d5Write = (waivers) => writeFileSync(join(d5Root, ".dsaf", "waivers.json"), JSON.stringify({ waivers }));
    const d5Reflex = { file: "src/legacy/a.css", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" };
    const d5Floor = { file: "src/legacy/a.css", line: 1, ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error", message: "floor" };
    const d5Other = { ...d5Reflex, file: "src/new.css" };
    const d5Run = (waivers, findings, opts = {}) => {
      d5Write(waivers);
      return applyCentralWaivers(findings, loadWaivers(join(d5Root, "src")), { today: "2026-06-15", ...opts });
    };
    assert.equal(loadWaivers(scratch), null, "D5: no waiver file means no waivers");
    assert.equal(waiverToday({ SOURCE_DATE_EPOCH: "1781481600" }), "2026-06-15", "D5: SOURCE_DATE_EPOCH pins today");

    const d5Valid = d5Run([{ ...d5Ok, expires: "2026-07-01", ticket: "WEB-42" }], [d5Reflex, d5Other]);
    assert.deepEqual(d5Valid.active, [d5Other], "D5: the glob is matched from the directory that holds .dsaf/");
    assert.deepEqual(
      d5Valid.waived.map((w) => [w.ruleId, w.owner, w.expires, w.ticket, w.waiverSource]),
      [["dsaf/hardcoded-color", "web-platform", "2026-07-01", "WEB-42", ".dsaf/waivers.json"]],
      "D5: a waived finding carries owner, expires and ticket"
    );
    assert.deepEqual(d5Valid.summary, { waived: 1, expired: 0, expiringSoon: 1 }, "D5: 2026-07-01 is within 30 days of 2026-06-15");

    const d5Expired = d5Run([{ ...d5Ok, expires: "2026-06-14", ticket: "WEB-42" }], [d5Reflex]);
    assert.deepEqual(d5Expired.summary, { waived: 0, expired: 1, expiringSoon: 0 });
    assert.equal(d5Expired.active[0], d5Reflex, "D5: an expired waiver no longer waives");
    assert.equal(d5Expired.active[1].ruleId, "dsaf/waiver-expired");
    assert.equal(d5Expired.active[1].tier, "reflex", "D5: an expired waiver warns; the finding it covered is what gates");
    assert.match(d5Expired.active[1].message, /expired on 2026-06-14 \(owner web-platform, ticket WEB-42\); 1 finding\(s\) it covered are active again/);
    assert.match(d5Run([{ ...d5Ok, expires: "2026-06-14" }], []).active[0].message, /matches no finding\. Delete the entry\./);
    assert.equal(d5Run([{ ...d5Ok, expires: "2026-06-15" }], [d5Reflex]).summary.waived, 1, "D5: a waiver is valid through its expires date");

    const d5FloorEntry = { ...d5Ok, rule: "dsaf/no-transition-all", approvedBy: "a11y-lead", expires: "2026-12-31" };
    assert.equal(d5Run([d5FloorEntry], [d5Floor], { allowFloorWaivers: true }).waived[0].approvedBy, "a11y-lead", "D5: approved, dated Floor exception under policy");
    for (const [entry, allow, why] of [
      [d5FloorEntry, false, /allowFloorWaivers/],
      [{ ...d5FloorEntry, approvedBy: undefined }, true, /no "approvedBy"/],
      [{ ...d5FloorEntry, expires: undefined }, true, /no "expires"/],
    ]) {
      const r = d5Run([JSON.parse(JSON.stringify(entry))], [d5Floor], { allowFloorWaivers: allow });
      assert.equal(r.waived.length, 0);
      assert.deepEqual(r.active.map((f) => f.ruleId), ["dsaf/no-transition-all", "dsaf/floor-waiver-rejected"]);
      assert.match(r.active[1].message, why);
    }

    const d5Hash = waiverSnippetHash("  color: #ff00aa;");
    const d5Snip = [{ rule: "dsaf/hardcoded-color", file: "src/legacy/a.css", snippetHash: `sha256:${d5Hash}`, reason: d5Ok.reason, owner: d5Ok.owner }];
    assert.equal(d5Run(d5Snip, [d5Reflex]).waived.length, 1, "D5: file + snippetHash waives the matching line");
    assert.equal(d5Run(d5Snip, [{ ...d5Reflex, line: 1 }]).waived.length, 0, "D5: file + snippetHash does not waive another line");

    writeFileSync(join(d5Root, ".dsaf", "waivers.json"), "{ not json");
    assert.throws(() => loadWaivers(d5Root), /cannot be read as JSON/);
    rmSync(join(d5Root, ".dsaf", "waivers.json"));
    writeFileSync(join(scratch, "d5-outside.json"), JSON.stringify({ waivers: [d5Ok] }));
    symlinkSync(join(scratch, "d5-outside.json"), join(d5Root, ".dsaf", "waivers.json"));
    assert.throws(() => loadWaivers(d5Root), /not a link/);

    // Round 39 (R38-A2-M1 Svelte bracketed directive in open markup cursor + R38-A2-L3 nested &:root vars-only masking):
    const r39Svelte = [
      "<div class:[&_svg]:ring-0={ok}>",
      "  /* 50% off",
      '  <video autoplay src="a.mp4" />',
      "</div>",
      '<div class:[&>span]:p-2={/* note */ ok ? [1, 2] : []}>// keep prose</div>',
    ].join("\n");
    const r39SvelteClean = stripCommentsPreservingLines(r39Svelte);
    assert.match(r39SvelteClean, /autoplay/, "R39 A2-M1: <video autoplay> after class:[&_svg] must not be blanked");
    assert.match(r39SvelteClean, /\/\/ keep prose/, "R39 A2-M1: prose after class:[&>span]={/* note */} must remain intact");
    assert.doesNotMatch(r39SvelteClean, /note/, "R39 A2-M1: JS comment inside directive expression must still be stripped");
    assert.equal(
      stripCommentsPreservingLines("const x = a < b[c & d]; // trailing"),
      "const x = a < b[c & d];            ",
      "R39 A2-M1: JS comparison with indexed bracket & must not trigger markup mode"
    );

    const r39NestedRoot = ":root {\n  --a: #111111;\n  &.dark {\n    --a: #222222;\n    color: #ff00aa;\n  }\n}";
    const r39MaskedRoot = stripTokenBlocksPreservingLines(r39NestedRoot);
    assert.doesNotMatch(r39MaskedRoot, /#222222/, "R39 A2-L3: --a inside :root &.dark must be masked");
    assert.match(r39MaskedRoot, /color: #ff00aa/, "R39 A2-L3: non-var color property inside :root &.dark must remain scannable");

    // Round 41 (R40-A2-M6 symlink/.. lexical collapse prevention + R40-A2-L2 root artifact URI "." ):
    const r41Root = join(scratch, "r41-repo");
    const r41Out = join(scratch, "r41-outside");
    mkdirSync(join(r41Out, "sub"), { recursive: true });
    mkdirSync(r41Root, { recursive: true });
    writeFileSync(join(r41Out, "secret.txt"), "secret");
    symlinkSync(join(r41Out, "sub"), join(r41Root, "sym"));
    assert.throws(
      () => assertPathWithinRoot(r41Root, `${r41Root}/sym/../secret.txt`),
      /escapes repository root/i,
      "R41 A2-M6: sym/.. must resolve symlink before collapsing .. and throw escape error"
    );
    const r41Sarif = formatSarif(
      [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", file: r41Root, line: 1, message: "msg" }],
      { repoRoot: r41Root }
    );
    assert.equal(
      r41Sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
      ".",
      "R41 A2-L2: repoRoot artifactLocation.uri must be '.' rather than empty string"
    );

    // Round 42 (R41-A3-L2 preserve runtime http(s):// URIs in SARIF & GitHub annotations):
    const r42UrlFindings = [
      { ruleId: "dsaf/runtime-check-failed", tier: "floor", severity: "error", file: "http://127.0.0.1:3000/dashboard?tab=1", line: 1, message: "runtime fail" },
    ];
    const r42UrlSarif = formatSarif(r42UrlFindings, { repoRoot: r41Root });
    assert.equal(
      r42UrlSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
      "http://127.0.0.1:3000/dashboard?tab=1",
      "R42 A3-L2: SARIF artifactLocation.uri must preserve runtime http:// URLs verbatim"
    );
    const r42UrlAnn = formatGithubAnnotations(r42UrlFindings, { repoRoot: r41Root });
    assert.match(r42UrlAnn, /file=http%3A\/\/127\.0\.0\.1%3A3000\/dashboard\?tab=1,/);

    // Round 43 (R42-A4-M1 alias/canonical ancestor check in assertWritableOutputTarget, R42-A4-M2 hasOwnProperty RULE_CATALOG, R42-A4-M3 finite integer lines, R42-A4-L4 ././ and file: URI):
    const r43AliasToRoot = join(scratch, "r43-alias-to-root");
    symlinkSync(r41Root, r43AliasToRoot);
    assert.throws(
      () => assertWritableOutputFile(join(r43AliasToRoot, "sym", "secret.txt"), "--sarif", { rootDir: r41Root }),
      /escapes repository root/i,
      "R43 A4-M1: symlink alias pointing into rootDir then escaping via internal symlink must throw"
    );
    const r43ExtOut = assertWritableOutputFile(join(r41Out, "legit-ext.sarif"), "--sarif", { rootDir: r41Root });
    assert.ok(r43ExtOut.endsWith("legit-ext.sarif"));

    const r43ProtoRes = applyIgnores([{ ruleId: "constructor", line: 1, message: "proto" }], "", join(r41Root, "a.css"));
    assert.equal(r43ProtoRes.active[0].tier, "reflex", "R43 A4-M2: constructor ruleId must not inherit Object.prototype");
    const r43SarifMix = formatSarif(
      [
        { ruleId: "constructor", file: "././src/a.css", line: Infinity, message: "inf" },
        { ruleId: "dsaf/no-100vw", tier: "floor", severity: "error", file: pathToFileURL(join(r41Root, "sub", "b.css")).href, line: 3.9, message: "float" },
      ],
      { repoRoot: r41Root }
    );
    assert.equal(r43SarifMix.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "src/a.css", "R43 A4-L4: strip repeated ./");
    assert.equal(r43SarifMix.runs[0].results[0].locations[0].physicalLocation.region.startLine, 1, "R43 A4-M3: Infinity line normalizes to 1");
    assert.equal(r43SarifMix.runs[0].results[1].locations[0].physicalLocation.artifactLocation.uri, "sub/b.css", "R43 A4-L4: file: URL inside repoRoot relativizes cleanly");
    assert.equal(r43SarifMix.runs[0].results[1].locations[0].physicalLocation.region.startLine, 3, "R43 A4-M3: float line floors to 3");
    const r43GhAnn = formatGithubAnnotations(
      [
        { ruleId: "custom/null-tier-check", tier: null, file: "././src/a.css", line: Infinity, severity: "error", message: "m" },
        { ruleId: "DSAF/NO-100VW", tier: null, file: "././src/a.css", line: Infinity, severity: "error", message: "m" },
      ],
      { repoRoot: r41Root }
    );
    assert.match(r43GhAnn, /file=src\/a\.css,line=1,title=custom\/null-tier-check::\[REFLEX\] m/);
    assert.match(r43GhAnn, /file=src\/a\.css,line=1,title=dsaf\/no-100vw::\[FLOOR\] m/);

    // Round 44 (A4-H1 case-insensitive ruleId/tier/Floor, A4-M2 SARIF blank ruleId/message, A4-L3 Windows drive URI, A4-L4 symlinked repoRoot missing child, A3-M2 brace boundary):
    const r44FloorRes = applyIgnores(
      [{ ruleId: "DSAF/NO-TRANSITION-ALL", tier: "reflex", severity: "warning", line: 2, message: "x" }],
      "/* dsaf-ignore dsaf/no-transition-all -- brand animation exception */\n.a { transition: all 0.2s; }",
      join(r41Root, "r44-floor.css")
    );
    assert.equal(r44FloorRes.active.length, 2, "R44 A4-H1: uppercase Floor ruleId downgraded to reflex must remain active + emit rejection");
    assert.equal(r44FloorRes.active[0].tier, "floor");
    assert.equal(r44FloorRes.active[0].severity, "error");
    assert.equal(r44FloorRes.active[1].ruleId, "dsaf/floor-waiver-rejected");
    const r44UpperCustomFloor = applyIgnores(
      [{ ruleId: "DSAF/OFF-GRID-SPACING", tier: "FLOOR", severity: "warning", line: 2, message: "13px" }],
      "/* dsaf-ignore dsaf/off-grid-spacing -- brand card optical margin */\n.a { padding: 13px; }",
      join(r41Root, "r44-upper-floor.css")
    );
    assert.equal(r44UpperCustomFloor.waived.length, 0, "R44 A4-H1: uppercase tier FLOOR must not waive");
    assert.equal(r44UpperCustomFloor.active[1]?.ruleId, "dsaf/floor-waiver-rejected");
    const r44EvalUpper = applyIgnores(
      [],
      "/* dsaf-ignore dsaf/off-grid-spacing -- intentional optical margin */\n.a { padding: 13px; }",
      join(r41Root, "r44-eval.css"),
      { evaluatedRules: new Set(["DSAF/OFF-GRID-SPACING"]), reportUnusedIgnores: true }
    );
    assert.equal(r44EvalUpper.unusedIgnores.length, 1, "R44 A4-H1: evaluatedRules matching must be case-insensitive");

    const r44SarifBlank = formatSarif(
      [
        { ruleId: "", message: "", file: "src/blank.css", line: 2 },
        { message: "", file: "src/undef.css", line: 4 },
      ],
      { repoRoot: r41Root }
    );
    assert.equal(r44SarifBlank.runs[0].results[0].ruleId, "dsaf/unknown");
    assert.equal(r44SarifBlank.runs[0].results[1].ruleId, "dsaf/unknown");
    assert.ok(r44SarifBlank.runs[0].results[0].message.text.length > 0);
    assert.ok(r44SarifBlank.runs[0].results[1].message.text.length > 0);
    assert.equal(r44SarifBlank.runs[0].tool.driver.rules.length, 1);
    assert.equal(r44SarifBlank.runs[0].tool.driver.rules[0].id, "dsaf/unknown");

    const r44SarifWin = formatSarif(
      [{ ruleId: "dsaf/off-grid-spacing", tier: "reflex", severity: "warning", file: "C:\\repo\\my file.css", line: 1, message: "win" }],
      { repoRoot: "/repo" }
    );
    assert.equal(
      r44SarifWin.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
      "file:" + "///C:/repo/my%20file.css",
      "R44 A4-L3: Windows path must preserve drive letter in POSIX URI on any host"
    );

    const r44SymMissingSarif = formatSarif(
      [{ ruleId: "dsaf/off-grid-spacing", tier: "reflex", severity: "warning", file: join(r41Root, "new-dir", "missing.css"), line: 1, message: "miss" }],
      { repoRoot: r43AliasToRoot }
    );
    assert.equal(
      r44SymMissingSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
      "new-dir/missing.css",
      "R44 A4-L4: symlinked repoRoot must relativize nonexistent child under real root cleanly"
    );

    const r44BraceSrc = "} /* dsaf-ignore dsaf/off-grid-spacing -- spacing exception for card */\n.b { padding: 13px; }";
    const r44BraceRes = applyIgnores(
      [{ ruleId: "dsaf/off-grid-spacing", tier: "reflex", severity: "warning", line: 2, message: "13px" }],
      r44BraceSrc,
      join(r41Root, "r44-brace.css")
    );
    assert.equal(r44BraceRes.active.length, 1, "R44 A3-M2: closing brace before dsaf-ignore must stay inline and not waive line 2");

    const r44SelfJsxSrc = "{/* dsaf-ignore dsaf/off-grid-spacing -- spacing exception for card */}\n}\n<div style={{ padding: 13 }} />";
    const r44SelfJsxRes = applyIgnores(
      [{ ruleId: "dsaf/off-grid-spacing", tier: "reflex", severity: "warning", line: 3, message: "13px" }],
      r44SelfJsxSrc,
      join(r41Root, "r44-selfjsx.tsx")
    );
    assert.equal(r44SelfJsxRes.active.length, 1, "R44 A3-M2: self-contained {/* ... */} must not skip closing } on line 2");

    const r44NormalJsxSrc = "{/* dsaf-ignore dsaf/off-grid-spacing -- spacing exception for card */}\n<div style={{ padding: 13 }} />";
    const r44NormalJsxRes = applyIgnores(
      [{ ruleId: "dsaf/off-grid-spacing", tier: "reflex", severity: "warning", line: 2, message: "13px" }],
      r44NormalJsxSrc,
      join(r41Root, "r44-normaljsx.tsx")
    );
    assert.equal(r44NormalJsxRes.active.length, 0, "R44 A3-M2: standalone {/* ... */} must waive line 2");
    assert.equal(r44NormalJsxRes.waived.length, 1);

    // Round 45 (mixed-case RULE_CATALOG SARIF dedup/linking, Allman { } block non-escape, UNC backslash URI):
    const r45MixedCaseSarif = formatSarif(
      [
        { ruleId: "DSAF/NO-100VW", severity: "error", file: "a.css", line: 1, message: "bad1" },
        { ruleId: "dsaf/no-100vw", severity: "error", file: "b.css", line: 2, message: "bad2" },
      ],
      { repoRoot: r41Root }
    );
    assert.deepEqual(
      r45MixedCaseSarif.runs[0].tool.driver.rules.map((r) => r.id),
      ["dsaf/no-100vw"],
      "R45 A4-M1: mixed-case RULE_CATALOG IDs must dedup to single lowercase canonical rule"
    );
    assert.deepEqual(
      r45MixedCaseSarif.runs[0].results.map((r) => r.ruleId),
      ["dsaf/no-100vw", "dsaf/no-100vw"],
      "R45 A4-M1: SARIF results must match canonical driver.rules[].id"
    );

    const r45AllmanCss = [
      ".empty",
      "{",
      "  /* dsaf-ignore dsaf/off-grid-spacing -- unused ignore inside empty block */",
      "}",
      ".real { padding: 13px; }",
    ].join("\n");
    const r45AllmanRes = applyIgnores(
      [{ ruleId: "dsaf/off-grid-spacing", tier: "reflex", severity: "warning", line: 5, message: "13px" }],
      r45AllmanCss,
      join(r41Root, "r45-allman.css"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r45AllmanRes.waived.length, 0, "R45 A4-L1: closed Allman { } block must not escape across } to waive next rule");
    assert.equal(r45AllmanRes.unusedIgnores.length, 1);
    assert.ok(r45AllmanRes.active.some((f) => f.ruleId === "dsaf/off-grid-spacing" && f.line === 5));

    const r45UncSarif = formatSarif(
      [{ ruleId: "dsaf/no-100vw", severity: "error", file: "\\\\server\\share\\my file.css", line: 1, message: "unc" }],
      { repoRoot: null }
    );
    assert.equal(
      r45UncSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
      "file:" + "//server/share/my%20file.css",
      "R45 A4-L2: UNC backslash path must map to RFC 8089 UNC file URI on POSIX"
    );

    // Round 46 (A4-M3 Prettier brace + note/blank gap, A4-M4 stacked/adjacent JSX comments, non-JSX block, A4-L5 cat defaultLevel fallback):
    const r46GapNote = [
      "{",
      "  /* dsaf-ignore dsaf/important-override -- intentional demo override */",
      "}",
      "{/* regular note */}",
      '<div style={{ color: "red !important" }} />',
    ].join("\n");
    const r46GapNoteRes = applyIgnores(
      [{ ruleId: "dsaf/important-override", line: 5, message: "x" }],
      r46GapNote,
      join(r41Root, "r46-gapnote.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r46GapNoteRes.waived.length, 1, "R46 A4-M3: Prettier JSX ignore before regular comment note must waive element");
    assert.equal(r46GapNoteRes.unusedIgnores.length, 0);

    const r46GapBlank = [
      "{",
      "  /* dsaf-ignore dsaf/important-override -- intentional demo override */",
      "}",
      "",
      '<div style={{ color: "red !important" }} />',
    ].join("\n");
    const r46GapBlankRes = applyIgnores(
      [{ ruleId: "dsaf/important-override", line: 5, message: "x" }],
      r46GapBlank,
      join(r41Root, "r46-gapblank.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r46GapBlankRes.waived.length, 1, "R46 A4-M3: Prettier JSX ignore before blank line must waive element");
    assert.equal(r46GapBlankRes.unusedIgnores.length, 0);

    const r46StackedOne = [
      "{/* dsaf-ignore dsaf/important-override -- intentional demo override */",
      " /* dsaf-ignore dsaf/hardcoded-color -- intentional brand hex */}",
      '<div style={{ color: "#ff00aa !important" }} />',
    ].join("\n");
    const r46StackedOneRes = applyIgnores(
      [
        { ruleId: "dsaf/important-override", line: 3, message: "x" },
        { ruleId: "dsaf/hardcoded-color", line: 3, message: "y" },
      ],
      r46StackedOne,
      join(r41Root, "r46-stacked1.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r46StackedOneRes.waived.length, 2, "R46 A4-M4: stacked ignores inside one multiline JSX brace container must waive both");
    assert.equal(r46StackedOneRes.unusedIgnores.length, 0);

    const r46AdjJsx = [
      "{/* dsaf-ignore dsaf/hardcoded-color -- intentional brand hex */} {/* note */}",
      '<div style={{ color: "#ff00aa" }} />',
    ].join("\n");
    const r46AdjJsxRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 2, message: "y" }],
      r46AdjJsx,
      join(r41Root, "r46-adj.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r46AdjJsxRes.waived.length, 1, "R46 A4-M4: JSX ignore sharing line with sibling JSX comment must waive element");
    assert.equal(r46AdjJsxRes.unusedIgnores.length, 0);

    const r46NonJsxBlk = [
      "{",
      "  /* dsaf-ignore dsaf/hardcoded-color -- dead standalone block */",
      "}",
      "const S = styled.div`color: #ff00aa;`;",
    ].join("\n");
    const r46NonJsxRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 4, message: "y" }],
      r46NonJsxBlk,
      join(r41Root, "r46-nonjsx.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r46NonJsxRes.waived.length, 0, "R46 A4-M4: non-JSX block } before const must not waive");
    assert.equal(r46NonJsxRes.unusedIgnores.length, 1);

    const r46DefaultLevelFindings = [
      { ruleId: "dsaf/no-100vw", file: "a.css", line: 1, message: "100vw" },
      { ruleId: "dsaf/semantic-orphan-var", file: "a.css", line: 2, message: "orphan" },
    ];
    const r46DefaultSarif = formatSarif(r46DefaultLevelFindings);
    assert.deepEqual(r46DefaultSarif.runs[0].results.map((r) => r.level), ["error", "note"], "R46 A4-L5: formatSarif must fall back to cat.defaultLevel");
    const r46DefaultGh = formatGithubAnnotations(r46DefaultLevelFindings);
    assert.match(r46DefaultGh, /^::error .*\[FLOOR\] 100vw/m);
    assert.match(r46DefaultGh, /^::notice .*\[FINISH\] orphan/m);

    const r46AstroMulti = [
      "---",
      "---",
      "{",
      "  /* dsaf-ignore dsaf/tailwind-arbitrary -- custom hero grid track width */",
      "}",
      '<div class="w-[317px]" />',
    ].join("\n");
    const r46AstroRes = applyIgnores(
      [{ ruleId: "dsaf/tailwind-arbitrary", line: 6, message: "w-[317px]" }],
      r46AstroMulti,
      join(r41Root, "r46-astro.astro"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r46AstroRes.waived.length, 1, "R46: Astro multiline { /* dsaf-ignore */ } after --- frontmatter must waive element");
    assert.equal(r46AstroRes.unusedIgnores.length, 0);

    // Round 47 (A4-M2 same-line closeLine & trailing comma, A4-M3 intervening regular comment, A4-L5 empty annotation message fallback):
    const r47SameLineJsx = [
      "<>",
      "  {",
      "    /* dsaf-ignore dsaf/hardcoded-color -- same-line brand accent */",
      '  } <span style={{ color: "#ff00aa" }} />',
      "</>",
    ].join("\n");
    const r47SameLineRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 4, message: "hex" }],
      r47SameLineJsx,
      join(r41Root, "r47-sameline.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r47SameLineRes.waived.length, 1, "R47 A4-M2: multiline { /* ignore */ } <span /> on close line must waive same line");
    assert.equal(r47SameLineRes.unusedIgnores.length, 0);

    const r47ObjAfter = [
      "const xs = [",
      "  {",
      "    /* dsaf-ignore dsaf/hardcoded-color -- object literal, not JSX */",
      "  },",
      "];",
      '<span style={{ color: "#ff00aa" }} />',
    ].join("\n");
    const r47ObjRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 6, message: "hex" }],
      r47ObjAfter,
      join(r41Root, "r47-obj.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r47ObjRes.waived.length, 0, "R47 A4-M2: JS object literal }, must NOT waive later JSX");
    assert.equal(r47ObjRes.unusedIgnores.length, 1);

    const r47InterCss = [
      "/* dsaf-ignore dsaf/hardcoded-color -- brand gradient canvas fallback */",
      "/* regular note explaining exception */",
      ".a { color: #ff00aa; }",
    ].join("\n");
    const r47InterCssRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 3, message: "hex" }],
      r47InterCss,
      join(r41Root, "r47-inter.css"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r47InterCssRes.waived.length, 1, "R47 A4-M3: intervening regular CSS comment must skip to next code line");
    assert.equal(r47InterCssRes.unusedIgnores.length, 0);

    const r47InterJs = [
      "// dsaf-ignore dsaf/hardcoded-color -- intentional brand canvas swatch",
      "// eslint-disable-next-line no-inline-styles",
      'const el = <div style={{ color: "#ff00aa" }} />;',
    ].join("\n");
    const r47InterJsRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 3, message: "hex" }],
      r47InterJs,
      join(r41Root, "r47-inter.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r47InterJsRes.waived.length, 1, "R47 A4-M3: intervening regular JS line comment must skip to next code line");

    const r47InterHtml = [
      "<!-- dsaf-ignore dsaf/hardcoded-color -- hero SVG fallback tint -->",
      "<!-- regular HTML comment -->",
      '<div style="color: #ff00aa"></div>',
    ].join("\n");
    const r47InterHtmlRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 3, message: "hex" }],
      r47InterHtml,
      join(r41Root, "r47-inter.html"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r47InterHtmlRes.waived.length, 1, "R47 A4-M3: intervening regular HTML comment must skip to next code line");

    const r47BlankSepCss = [
      "/* dsaf-ignore dsaf/hardcoded-color -- separated by blank line */",
      "",
      ".a { color: #ff00aa; }",
    ].join("\n");
    const r47BlankSepRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 3, message: "hex" }],
      r47BlankSepCss,
      join(r41Root, "r47-blank.css"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r47BlankSepRes.waived.length, 0, "R47 A4-M3: blank line between CSS dsaf-ignore and target must still NOT waive");

    const r47EmptyMsgAnn = formatGithubAnnotations([{ file: "a.css", line: 3, ruleId: "dsaf/no-transition-all", message: "" }]);
    assert.ok(r47EmptyMsgAnn.includes("[FLOOR] ") && r47EmptyMsgAnn.trim().length > r47EmptyMsgAnn.indexOf("[FLOOR] ") + 8, "R47 A4-L5: formatGithubAnnotations must fall back to catalog shortDescription when message is empty");

    // Round 48 regressions (A4-M1, A4-M2):
    const r48StackedSrc = [
      'export const S = ({ title }: any) => (',
      '  <div>',
      '    Hello {title}',
      '    {',
      '      /* dsaf-ignore dsaf/important-override -- first stacked rationale */',
      '    }',
      '    {',
      '      /* dsaf-ignore dsaf/hardcoded-color -- second stacked rationale */',
      '    }',
      '    <span style={{ color: "#ff00aa !important" }} />',
      '  </div>',
      ');',
    ].join("\n");
    const r48StackedDirs = parseInlineIgnores(r48StackedSrc, { filePath: "r48-stacked.tsx" });
    assert.equal(r48StackedDirs.length, 2, "R48 A4-M1: stacked multiline JSX containers after text/{title} must parse both directives");
    const r48StackedApplied = applyIgnores(
      [
        { file: "r48-stacked.tsx", line: 10, ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", message: "!important" },
        { file: "r48-stacked.tsx", line: 10, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#ff00aa" },
      ],
      r48StackedSrc,
      "r48-stacked.tsx",
      { reportUnusedIgnores: true }
    );
    assert.equal(r48StackedApplied.waived.length, 2);
    assert.equal(r48StackedApplied.active.length, 0);
    assert.equal(r48StackedApplied.unusedIgnores.length, 0);

    for (const [negLabel, negSrc] of [
      ["js-fn-block", 'function foo() {\n  /* dsaf-ignore dsaf/important-override -- non-jsx block container */\n}\n<div style={{ color: "red !important" }} />\n'],
      ["js-obj-lit", 'const obj = {\n  /* dsaf-ignore dsaf/important-override -- non-jsx object container */\n};\n<div style={{ color: "red !important" }} />\n'],
    ]) {
      const negApp = applyIgnores(
        [{ file: "r48-neg.tsx", line: 4, ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", message: "!important" }],
        negSrc,
        "r48-neg.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(negApp.waived.length, 0, `R48 A4-M1: ${negLabel} must remain rejected as non-JSX`);
    }

    const r48ImpCommented = extractImportantStyleSurfacePreservingLines('<div style={{ /* " */ color: "red !important" }} />', false);
    assert.match(r48ImpCommented, /!important/, "R48 A4-M2: /* \" */ comment inside style={{}} must not hide !important");
    const r48CmtCtx = scanMarkupContexts('<div>{/* } <video autoplay /> */}</div>', {});
    assert.equal(r48CmtCtx.openTags.some((t) => t.tag === "video"), false, "R48 A4-M2: '}' inside JSX comment must not close container and expose <video>");
    const r48MaskedRaw = maskProseAndDocStringsPreservingLines('/* <div> */ const x = "hello";', {});
    assert.match(r48MaskedRaw, /const x = /, "R48 A4-M2: maskProseAndDocStringsPreservingLines must strip raw comments before scanning JSX tags");

    // Round 49 regressions (R49-A4-H1, R49-A4-M1, R49-A4-M2, R49-A4-L1):
    const r49ProseSrc = [
      'export function Card({ ok }: { ok: boolean }) {',
      '  return (',
      '    <div>',
      "      {ok && <p>It's broken</p>}",
      '    </div>',
      '  );',
      '}',
      '',
      'const badgeCls = "bg-[#ff00aa] p-[13px] transition-all outline-none";',
      'const Box = styled.div`color: #123456 !important;`;',
    ].join("\n");
    const r49Masked = maskProseAndDocStringsPreservingLines(r49ProseSrc, {});
    assert.match(r49Masked, /styled\.div`color: #123456 !important;`/, "R49 A4-H1: apostrophe inside {ok && <p>It's</p>} must not swallow downstream code in proseSpans");
    const r49PopSrc = [
      'export const Demo = () => (',
      '  <Popover',
      "    trigger={<span>It's open</span>}",
      '    style={{ color: "red !important" }}',
      '  >',
      '    <div style={{ color: "blue !important" }} />',
      '  </Popover>',
      ');',
    ].join("\n");
    const r49PopImp = extractImportantStyleSurfacePreservingLines(r49PopSrc, false);
    assert.equal((r49PopImp.match(/!important/gi) || []).length, 2, "R49 A4-H1: apostrophe inside trigger={<span>It's</span>} must not drop host style={{}}");
    const r49SvgSrc = [
      'export const A = ({ ok }: any) => (',
      '  <svg viewBox="0 0 24 24">',
      "    {ok && <text>It's</text>}",
      '    <path fill="#ff00aa" />',
      '  </svg>',
      ');',
      'export const C = () => <div><p>Don\'t</p><span style={{ color: "#123456" }} /></div>;',
      'export const B = () => <svg><path /></svg>;',
    ].join("\n");
    assert.equal(findSvgBlockRanges(r49SvgSrc).length, 2, "R49 A4-H1: findSvgBlockRanges must keep enclosing <svg> when child brace has apostrophe");

    const r49StackedSameLine = [
      '<div>',
      '  {',
      '    /* dsaf-ignore dsaf/important-override -- first valid rationale */',
      '  }',
      '  {',
      '    /* dsaf-ignore dsaf/hardcoded-color -- second valid rationale */',
      '  } <div style={{ color: "#ff00aa !important" }} />',
      '</div>',
    ].join("\n");
    const r49SameLineApp = applyIgnores(
      [
        { file: "r49-same.tsx", line: 7, ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", message: "!important" },
        { file: "r49-same.tsx", line: 7, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#ff00aa" },
      ],
      r49StackedSameLine,
      "r49-same.tsx",
      { reportUnusedIgnores: true }
    );
    assert.equal(r49SameLineApp.waived.length, 2, "R49 A4-M1: closing line with live JSX must receive stacked multiline waiver");
    assert.equal(r49SameLineApp.active.length, 0);
    assert.equal(r49SameLineApp.unusedIgnores.length, 0);

    const r49ScssUrl = [
      '<style lang="scss">.hero { background: url(https://cdn.example.com/bg.png); color: #ff00aa !important; }</style>',
      '<template>',
      '  <p>Route: /a // <button class="outline-none" /></p>',
      '</template>',
    ].join("\n");
    assert.equal(extractRealStyleBlocks(r49ScssUrl, null, { isMarkupSfc: true }).length, 1, "R49 A4-M2: unquoted url(https://...) in SCSS style must not swallow </style>");
    assert.match(extractImportantStyleSurfacePreservingLines(r49ScssUrl, false, { isMarkupSfc: true }), /!important/);
    assert.match(stripCommentsPreservingLines(r49ScssUrl), /outline-none/);

    assert.match(
      extractImportantStyleSurfacePreservingLines('<div style:--brandColor|important={x} />', false),
      /!important/,
      "R49 A4-L1: braced style directive with uppercase CSS variable must match case-insensitively"
    );

    // Round 50 regressions (R50-A4-H1, R50-A4-M1, R50-A4-L1, R50-A2-M4):
    const r50VueUnclosed = '<template><style>.btn { outline: none; }</style><p>Unclosed {{ literal</p></template>\n';
    const r50VueCtx = scanMarkupContexts(r50VueUnclosed, { isMarkupSfc: true, mustacheExprs: true });
    assert.ok(r50VueCtx.proseSpans.every(([s0]) => s0 >= 0), "R50 A4-H1: unclosed {{ must never emit negative proseSpan start");
    assert.equal(extractRealStyleBlocks(r50VueUnclosed, r50VueCtx, { isMarkupSfc: true }).length, 1);
    const r50VueImp = extractImportantStyleSurfacePreservingLines(
      '<template><style>.btn { color: #ff00aa !important; }</style><p>Unclosed {{ literal</p></template>\n',
      false,
      { isMarkupSfc: true, mustacheExprs: true }
    );
    assert.match(r50VueImp, /!important/, "R50 A4-H1: unclosed {{ must not blank preceding <style> block");

    const r50SvelteUnclosed = '<style>.btn { color: #ff00aa !important; }</style><p>Unclosed { brace</p>\n';
    const r50SvelteCtx = scanMarkupContexts(r50SvelteUnclosed, { isMarkupSfc: true, braceExprs: true });
    assert.ok(r50SvelteCtx.proseSpans.every(([s0]) => s0 >= 0), "R50 A4-H1: unclosed { must never emit negative proseSpan start");
    assert.match(
      extractImportantStyleSurfacePreservingLines(r50SvelteUnclosed, false, { isMarkupSfc: true, braceExprs: true }),
      /!important/,
      "R50 A4-H1: unclosed { must not blank preceding <style> block"
    );

    const r50AstroVoid1 = '{show && <img src="/hero.png">} <div style={{ color: "#ff00aa !important" }} />\n';
    assert.match(
      extractImportantStyleSurfacePreservingLines(r50AstroVoid1, false, { isMarkupSfc: true, braceExprs: true }),
      /!important/,
      "R50 A4-M1: lowercase void <img> inside Astro brace expression must not swallow downstream code"
    );
    const r50AstroVoid2 = '{show && <div><img src="/hero.png"></div>} <div style={{ color: "#112233 !important" }} />\n';
    assert.match(
      extractImportantStyleSurfacePreservingLines(r50AstroVoid2, false, { isMarkupSfc: true, braceExprs: true }),
      /!important/,
      "R50 A4-M1: void <img> inside balanced <div> inside Astro brace expression must close properly"
    );
    const r50JsxLink = '{show && <Link href="/"><span>Home</span></Link>} <div style={{ color: "#112233 !important" }} />\n';
    assert.match(
      extractImportantStyleSurfacePreservingLines(r50JsxLink, false),
      /!important/,
      "R50 A4-M1: paired <Link> inside JSX brace expression must remain balanced"
    );

    const r50DirImp = '<div style:--my_accent|important="var(--c)" style:--_bg|important={val} />\n';
    assert.equal(
      (extractImportantStyleSurfacePreservingLines(r50DirImp, false, { isMarkupSfc: true, braceExprs: true }).match(/!important/g) || []).length,
      2,
      "R50 A4-L1: Svelte style:--my_accent|important and style:--_bg|important must emit !important"
    );

    const r50SxCss = extractImportantStyleSurfacePreservingLines(
      '<Box sx={{ color: "#ff00aa !important", "& #ace": { color: "var(--ink)" }, ["#cab"]: { color: "#112233" } }} css={{ background: "#223344" }} CSS={{ background: "#dead00" }} />\n',
      false
    );
    assert.match(r50SxCss, /#ff00aa/);
    assert.match(r50SxCss, /!important/);
    assert.match(r50SxCss, /#112233/);
    assert.match(r50SxCss, /#223344/);
    assert.doesNotMatch(r50SxCss, /#ace/);
    assert.doesNotMatch(r50SxCss, /#cab/);
    assert.doesNotMatch(r50SxCss, /#dead00/);

    // Round 51 regressions (R51-A4-H1..H2, R51-A4-M1..M2, R51-A4-L1..L2 + isHtmlAttrAssign parity twin):
    for (const [label, head] of [
      ["<const T>", "export const id = <const T>(x: T) => x;"],
      ["<in T>", "type F = <in T>(x: T) => void;"],
      ["<out T>", "type G = <out T>(x: T) => T;"],
      ["<in out T>", "type H = <in out T>(x: T) => T;"],
    ]) {
      const src = [
        head,
        'const badgeCls = "bg-[#ff00aa]";',
        'const Box = styled.div`color: red !important;`;',
        '// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback',
        'const ok = "#112233";',
        '// <div className="transition-all" />',
      ].join("\n") + "\n";
      assert.doesNotMatch(stripCommentsPreservingLines(src), /transition-all/, `R51 A4-H1: ${label} must not block trailing comment strip`);
      assert.match(maskProseAndDocStringsPreservingLines(src, {}), /bg-\[#ff00aa\]/, `R51 A4-H1: ${label} must not swallow trailing code into proseSpans`);
      assert.match(extractImportantStyleSurfacePreservingLines(src, false), /!important/, `R51 A4-H1: ${label} must preserve trailing styled.div !important`);
      assert.equal(parseInlineIgnores(src, { filePath: "r51-gen.tsx" }).length, 1, `R51 A4-H1: ${label} must keep trailing dsaf-ignore waiver`);
    }

    const r51AstroFm = [
      '---',
      'const el = <HTMLElement>document.getElementById("x");',
      '// <div className="transition-all" />',
      '// dsaf-ignore dsaf/hardcoded-color -- brand swatch fallback',
      'const fallback = "#ff00aa";',
      '---',
      '<div style="color: #ff00aa" />',
    ].join("\n") + "\n";
    assert.doesNotMatch(stripCommentsPreservingLines(r51AstroFm), /transition-all/, "R51 A4-H2: Astro frontmatter <HTMLElement> cast must not break comment stripping");
    assert.equal(parseInlineIgnores(r51AstroFm, { filePath: "Page.astro" }).length, 1, "R51 A4-H2: Astro frontmatter <HTMLElement> cast must not drop waivers");

    const r51ReturnSvg = 'export const Icon = () => { return<svg viewBox="0 0 24 24"><path fill="#ff00aa" /></svg>; };\n';
    assert.equal(findSvgBlockRanges(r51ReturnSvg).length, 1, "R51 A4-M1: return<svg> without space must be recognized");
    const r51ReturnDiv = 'export const Card = () => { return<div title="#112233" style={{ color: "red !important" }}><p>Hi</p></div>; };\n';
    assert.match(extractImportantStyleSurfacePreservingLines(r51ReturnDiv, false), /!important/, "R51 A4-M1: return<div> without space must expose root style={{}}");
    assert.doesNotMatch(maskProseAndDocStringsPreservingLines(r51ReturnDiv, {}), /#112233/, "R51 A4-M1: return<div> without space must mask title doc attr");

    const r51AstroVoidExpr = '{(() => { const icon = <img src="/a.png">; const hex = "#ff00aa"; return <div style={{ color: hex }} />; })()}\n';
    assert.match(
      maskProseAndDocStringsPreservingLines(r51AstroVoidExpr, { isMarkupSfc: true, braceExprs: true }),
      /const hex = "#ff00aa"/,
      "R51 A4-M2: void <img> inside Astro expression must not turn subsequent JS into prose"
    );
    const r51HtmlNestedScript = [
      '<html><body><script>',
      'const Box = styled.div`',
      '  /* dsaf-ignore dsaf/important-override -- host theme cascade */',
      '  color: red !important;',
      '`;',
      '</script></body></html>',
    ].join("\n") + "\n";
    assert.equal(parseInlineIgnores(r51HtmlNestedScript, { filePath: "index.html" }).length, 1, "R51 A4-M2: nested <script> inside HTML markup must preserve CSS-in-JS waivers");

    const r51MultilineText = [
      'export const App = () => (',
      '  <div>',
      '    {',
      '      /* dsaf-ignore dsaf/hardcoded-color -- brand swatch fallback */',
      '    }',
      '    Hello <span style={{ color: "#ff00aa" }} />',
      '  </div>',
      ');',
    ].join("\n") + "\n";
    const r51MultilineApp = applyIgnores(
      [{ file: "r51-text.tsx", line: 6, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#ff00aa" }],
      r51MultilineText,
      "r51-text.tsx",
      { reportUnusedIgnores: true }
    );
    assert.equal(r51MultilineApp.waived.length, 1, "R51 A4-L1: multiline JSX ignore container must waive line starting with text before JSX");
    assert.equal(r51MultilineApp.unusedIgnores.length, 0);

    const r51SvgCmt = '<svg viewBox="0 0 24 24"><!-- </svg> --><path fill="#ff00aa" /></svg>';
    const r51SvgRanges = findSvgBlockRanges(r51SvgCmt);
    assert.equal(r51SvgRanges.length, 1);
    assert.equal(r51SvgRanges[0].end, r51SvgCmt.length, "R51 A4-L2: findSvgBlockRanges must ignore </svg> inside HTML comments");

    const r51GenericArrowAttr = '<Table<(r: Row) => string>\n  a="line1\n  line2" // <div className="transition-all" />\n/>\n';
    assert.doesNotMatch(stripCommentsPreservingLines(r51GenericArrowAttr), /transition-all/, "R51 A3-M3 parity: isHtmlAttrAssign must keep genericDepth on => inside generic type args");

    // Round 52 regressions (R52-A4-H1..H3, R52-A4-M1..M3):
    const r52SingleQSrc = [
      "const html = '<b>// not comment</b>';",
      "const eq = 'a='; // real strip",
      "return '90s <b>'; // strip me",
      "<p>The '90s</p><span title='ok'>// prose-after</span>",
    ].join("\n") + "\n";
    const r52SingleQRes = scanCommentsPreservingLines(r52SingleQSrc, false, { collectStringSpans: true });
    assert.match(r52SingleQRes.cleaned, /\/\/ not comment/, "R52 A4-H1: single-quoted JS string with <> must preserve inner //");
    assert.doesNotMatch(r52SingleQRes.cleaned, /real strip/, "R52 A4-H1: comment after 'a=' must be stripped");
    assert.doesNotMatch(r52SingleQRes.cleaned, /strip me/, "R52 A4-H1: return '90s <b>' must close and strip trailing //");
    assert.ok(
      r52SingleQRes.stringSpans.some(([a, b]) => r52SingleQSrc.slice(a, b) === "'<b>// not comment</b>'"),
      "R52 A4-H1: single-quoted JS string containing <> must be recorded in stringSpans"
    );
    assert.ok(
      r52SingleQRes.stringSpans.some(([a, b]) => r52SingleQSrc.slice(a, b) === "'a='"),
      "R52 A4-H1: single-quoted JS string ending with = must be recorded in stringSpans"
    );

    const r52LtCompareCtx = scanMarkupContexts("if (i <len + 1) { ok(); }\nconst ok = a > 0;\nconst x = 'keep';\n");
    assert.equal(r52LtCompareCtx.openTags.length, 0, "R52 A4-H2: 'if (i <len + 1)' comparison must NOT parse as open JSX <len>");
    assert.equal(r52LtCompareCtx.proseSpans.length, 0, "R52 A4-H2: comparison must NOT leak following JS into proseSpans");
    assert.equal(r52LtCompareCtx.jsStringSpans.length, 1, "R52 A4-H2: subsequent JS string must still be tracked");
    const r52ReturnCmtJsx = scanMarkupContexts("return /* jsx below */ <div>hi</div>;\n");
    assert.equal(r52ReturnCmtJsx.openTags.length, 1, "R52 A4-H2: return /* c */ <div> must still allow JSX open tag");

    const r52SvelteDir = '<div class:[&>svg]:p-2={ok} title="line1\n// keep inside attr\nline2" />\n';
    assert.match(
      scanCommentsPreservingLines(r52SvelteDir, false, { collectStringSpans: true }).cleaned,
      /\/\/ keep inside attr/,
      "R52 A4-H3: Svelte bracketed directive class:[&>svg]:p-2 must not desync multiline attr quote"
    );

    const r52SfcBraceCtx = scanMarkupContexts('<Table<Row> data={rows} />\n<Card header={<p>Don\'t</p>} />\n', { isMarkupSfc: true, braceExprs: true });
    assert.equal(r52SfcBraceCtx.openTags.length, 3, "R52 A4-M1: SFC with braceExprs:true must parse generic <Table<Row> and JSX <p> inside expr");
    assert.equal(r52SfcBraceCtx.jsStringSpans.length, 0, "R52 A4-M1: apostrophe inside Astro/Svelte JSX child expr must stay prose");

    const r52HtmlSpoofIgnores = parseInlineIgnores("Docs: css`/* dsaf-ignore dsaf/hardcoded-color -- spoof */\n`\n<div style='color:#ff00aa'></div>\n", { filePath: "page.html" });
    assert.equal(r52HtmlSpoofIgnores.length, 0, "R52 A4-M2: css`` inside HTML prose must NOT produce dsaf-ignore directives");
    const r52SvelteProseSpoof = parseInlineIgnores("<p>css`/* dsaf-ignore dsaf/hardcoded-color -- spoof */\n`</p>\n", { filePath: "Comp.svelte" });
    assert.equal(r52SvelteProseSpoof.length, 0, "R52 A4-M2: css`` inside Svelte prose must NOT produce dsaf-ignore directives");
    const r52SvelteScriptOk = parseInlineIgnores("<script>\nconst s = css`/* dsaf-ignore dsaf/hardcoded-color -- valid token */\ncolor: #ff00aa;`;\n</script>\n", { filePath: "Comp.svelte" });
    assert.equal(r52SvelteScriptOk.length, 1, "R52 A4-M2: css`` inside Svelte <script> must still honor waiver");

    const r52HtmlSvgSrc = '<svg><text>Set {a</text></svg><style>.a { color: #ff00aa; }</style>';
    const r52HtmlSvgRanges = findSvgBlockRanges(r52HtmlSvgSrc, { isMarkupSfc: true, braceExprs: false });
    assert.equal(r52HtmlSvgRanges.length, 1);
    assert.equal(r52HtmlSvgRanges[0].end, r52HtmlSvgSrc.indexOf("<style>"), "R52 A4-M3: SVG in HTML must not treat text '{' as brace expr");

    // Round 53 regressions (R53 #4/#6/#7/#8/#9):
    const r53CssInJsSrc = [
      "const Card = styled.div`",
      "  /* --fake-token: #ff00aa; ${helper} */",
      "  --card-bg: /* inner ) ; } ${expr} */ #abcdef;",
      "  color: #112233;",
      "`;",
    ].join("\n") + "\n";
    const r53CssInJsBlanked = blankStyledTemplateCustomPropsPreservingLines(r53CssInJsSrc);
    assert.match(r53CssInJsBlanked, /color: #112233;/, "R53 #6: real color after --card-bg with /* ; } */ comment must stay visible");
    assert.doesNotMatch(r53CssInJsBlanked, /#abcdef;/, "R53 #6: --card-bg value after /* ) ; } */ comment must be fully blanked");
    assert.match(r53CssInJsBlanked, /\/\* --fake-token:/, "R53 #6: custom-prop-like text inside CSS block comment must be skipped cleanly");

    const r53ProseDq = '<>\n  <p>Say "hi</p>\n  <p>Line "two</p><button className="outline-none" />\n</>\n';
    const r53ProseDqClean = stripCommentsPreservingLines(r53ProseDq);
    assert.match(r53ProseDqClean, /className="outline-none"/, "R53 #7: unclosed double quote in open markup prose must not eat sibling button");
    assert.equal(computeJsOuterStringSpans('<p>Say "hi</p><button onClick={() => {}} />\n').length, 0, "R53 #7: open markup double quote must not emit jsStringSpan");
    const r53ProseSq = '<p>Say \'hi</p><button className="outline-none" />\n';
    assert.match(stripCommentsPreservingLines(r53ProseSq), /className="outline-none"/, "R53 #7: single quote in open markup prose must not eat sibling button");
    assert.equal(computeJsOuterStringSpans('<p>Say \'hi</p><button onClick={() => {}} />\n').length, 0, "R53 #7: open markup single quote must not emit jsStringSpan");
    assert.deepEqual(
      computeJsOuterStringSpans(r53ProseSq).map(([a, b]) => r53ProseSq.slice(a, b)),
      ['"outline-none"'],
      "R53 #7: only button attribute quote should emit stringSpan after open markup single quote"
    );

    const r53SvgScriptSrc = '<svg><script>const x = "</svg>";</script><path fill="#ff00aa" /></svg><style>.a{}</style>';
    const r53SvgScriptRanges = findSvgBlockRanges(r53SvgScriptSrc);
    assert.equal(r53SvgScriptRanges.length, 1);
    assert.equal(r53SvgScriptRanges[0].end, r53SvgScriptSrc.indexOf("<style>"), "R53 #8: <script> inside <svg> must ignore quoted </svg>");
    const r53SvgStyleSrc = '<svg><g><style>.x::after { content: "</svg>"; } /* </svg> */</style></g><rect /></svg>';
    const r53SvgStyleRanges = findSvgBlockRanges(r53SvgStyleSrc);
    assert.equal(r53SvgStyleRanges.length, 1);
    assert.equal(r53SvgStyleRanges[0].end, r53SvgStyleSrc.length, "R53 #8: nested <style> inside <svg> must ignore </svg> in CSS string/comment");

    const r53TsxUnmatchedBrace = 'return (\n  <svg><text>Set {a</text></svg>\n  <div>Visit //share <button className="outline-none" /></div>\n);\n';
    const r53TsxClean = stripCommentsPreservingLines(r53TsxUnmatchedBrace);
    assert.match(r53TsxClean, /\/\/share <button className="outline-none" \/>/, "R53 #9: TSX {a before </text> must stop on unmatched close tag and preserve //share");

    const r53HtmlSrc = [
      "<svg><text>Set {a</text></svg>",
      "Hello // keep-top-html",
      '<div>Visit //share \'keep\' "keep" <button class="outline-none" /></div>',
      "<script>// strip-html-js\nconst s = css`/* dsaf-ignore dsaf/hardcoded-color -- valid waiver */\n`;</script>",
    ].join("\n") + "\n";
    const r53HtmlClean = stripCommentsPreservingLines(r53HtmlSrc, { isMarkupSfc: true, braceExprs: false });
    assert.match(r53HtmlClean, /Hello \/\/ keep-top-html/, "R53 #9/#4: HTML top-level SFC prose must preserve //");
    assert.match(r53HtmlClean, /Visit \/\/share/, "R53 #9/#4: HTML {a in <svg><text> must preserve //share");
    assert.doesNotMatch(r53HtmlClean, /strip-html-js/, "R53 #9/#4: HTML <script> JS comment must still be stripped");
    assert.equal(
      parseInlineIgnores('<p>css`/* dsaf-ignore dsaf/hardcoded-color -- spoof */\n`</p>\n// dsaf-ignore dsaf/focus-outline -- spoof\n', { filePath: "page.html" }).length,
      0,
      "R53 #4: parseInlineIgnores must respect open HTML prose"
    );

    const r53VueSrc = "<template><p>Set {a and {{ b</p><p>{{ ok ? '// strip-vue' : 'ok' }} // keep-vue</p></template>\n";
    const r53VueClean = stripCommentsPreservingLines(r53VueSrc, { isMarkupSfc: true, braceExprs: false, mustacheExprs: true });
    assert.match(r53VueClean, /\/\/ keep-vue/, "R53 #4: Vue open template prose must preserve // keep-vue");
    assert.match(r53VueClean, /'\/\/ strip-vue'/, "R53 #4: Vue mustache string literal must be preserved");

    const r53SvelteSrc = "<p>Set {a</p><p>Visit // keep-svelte</p><script>import'react'; // strip-svelte</script>\n";
    const r53SvelteClean = stripCommentsPreservingLines(r53SvelteSrc, { isMarkupSfc: true, braceExprs: true });
    assert.match(r53SvelteClean, /\/\/ keep-svelte/, "R53 #4: Svelte {a unmatched prose must preserve // keep-svelte");
    assert.doesNotMatch(r53SvelteClean, /strip-svelte/, "R53 #4: Svelte <script> import'react' must not look like contraction and break trailing //");

    const r53AstroSrc = "---\nconst s = 'x // keep-fm';\n// strip-fm\n---\n<p>Visit // keep-astro</p>\n";
    const r53AstroClean = stripCommentsPreservingLines(r53AstroSrc, { isMarkupSfc: true, braceExprs: true });
    assert.doesNotMatch(r53AstroClean, /strip-fm/, "R53 #4: Astro frontmatter JS comment must be stripped");
    assert.match(r53AstroClean, /\/\/ keep-fm/, "R53 #4: Astro frontmatter string literal must be preserved");
    assert.match(r53AstroClean, /\/\/ keep-astro/, "R53 #4: Astro body prose // must be preserved");

    // Round 54 regressions (#1/#2/#8 helpers + #10 + #11 + #14 + #15):
    const r54FlushRes = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { exitAfterStdoutFlush } from ${JSON.stringify(pathToFileURL(fileURLToPath(import.meta.url)).href)}; process.stdout.write("x".repeat(512 * 1024)); exitAfterStdoutFlush(1);`,
      ],
      { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 }
    );
    assert.equal(r54FlushRes.status, 1, "R54 #1/#2: exitAfterStdoutFlush must preserve exit code 1");
    assert.equal(r54FlushRes.stdout.length, 512 * 1024, "R54 #1/#2: exitAfterStdoutFlush must drain 512 KiB stdout without 64 KiB truncation");

    const r54VueAnd = '<template><div :style="ok && { padding: \'13px\' }" /></template>\n';
    const r54VueAndSpans = computeMarkupJsOuterStringSpans(r54VueAnd, { isMarkupSfc: true, braceExprs: false, mustacheExprs: true });
    assert.deepEqual(
      r54VueAndSpans.map(([a, b]) => r54VueAnd.slice(a, b)),
      ["'13px'"],
      "R54 #10: Vue :style with && must preserve inner JS string spans"
    );
    const r54VueTernary = '<template><div :style="count > 0 ? { \'--a\': \'#fff\' } : {}" /><p title="abc">hi</p></template>\n';
    const r54VueTernarySpans = computeMarkupJsOuterStringSpans(r54VueTernary, { isMarkupSfc: true, braceExprs: false, mustacheExprs: true });
    assert.deepEqual(
      r54VueTernarySpans.map(([a, b]) => r54VueTernary.slice(a, b)),
      ["'--a'", "'#fff'", '"abc"'],
      "R54 #10: Vue :style with > and ? must preserve inner JS string spans and sibling attributes"
    );

    const r54SvgFn = "export function C() {\n  return (\n    <div>\n      <svg><text>Set {a</text><path fill=\"#ff00aa\" /></svg>\n      <div style={{ color: \"#123456\" }} />\n    </div>\n  );\n}\n// </svg>\n";
    const r54SvgRanges = findSvgBlockRanges(r54SvgFn);
    assert.equal(r54SvgRanges.length, 1, "R54 #11: <svg><text>Set {a</text> inside TSX component must still close </svg>");
    assert.equal(r54SvgRanges[0].end, r54SvgFn.indexOf("</svg>") + 6, "R54 #11: SVG range must not swallow sibling <div>");

    const r54ForAwait1 = 'for await (const x of items) /foo`bar/.test(x);\n// <div className="transition-all" />\n';
    const r54ForAwait2 = 'for await (const x of items) !/foo`bar/.test(x);\n// <div className="transition-all" />\n';
    assert.doesNotMatch(stripCommentsPreservingLines(r54ForAwait1), /transition-all/, "R54 #14: for await (...) /.../ must strip trailing comment");
    assert.doesNotMatch(stripCommentsPreservingLines(r54ForAwait2), /transition-all/, "R54 #14: for await (...) !/.../ must strip trailing comment");

    const r54ArrowCmtRegex = 'const f = () => /* c */ /"/g; // <div className="transition-all" />\n';
    assert.doesNotMatch(stripCommentsPreservingLines(r54ArrowCmtRegex), /transition-all/, "R54 #15: => /* c */ /\"/g must parse regex and strip trailing //");
    assert.equal(computeJsOuterStringSpans('function f() { return /* c */ /"a"/.test(x); }\n').length, 0, "R54 #15: return /* c */ /\"a\"/ must not emit stringSpan");

    // Round 55 (#1, #2, #10, #11, #12, #13, #18):
    const r55ProseBraceVue = "<p>Set {a</p>\n<div :style=\"{\n  // keep\n  padding: '13px'\n}\" />\n";
    const r55VueOpts = { isMarkupSfc: true, braceExprs: false, mustacheExprs: true };
    assert.match(stripCommentsPreservingLines(r55ProseBraceVue, r55VueOpts), /\/\/ keep/, "R55 #1: '{' in HTML/Vue prose must not break :style multiline attr");
    assert.deepEqual(
      computeMarkupJsOuterStringSpans(r55ProseBraceVue, r55VueOpts).map(([a, b]) => r55ProseBraceVue.slice(a, b)),
      ["'13px'"],
      "R55 #1: Vue :style must emit single non-duplicated JS span after prose '{'"
    );
    assert.equal(
      parseInlineIgnores('<p>Set {a</p>\n<div class="a\n/* dsaf-ignore dsaf/off-grid-spacing -- spoof inside attr */\n" />\n', { filePath: "Comp.vue" }).length,
      0,
      "R55 #1: spoofed waiver inside multiline attr after prose '{' must be rejected"
    );

    const r55ArrWith1 = "const x = arr.with(0, 1) / fn(`a / b`);\n// <div className=\"transition-all\" />\n";
    const r55ArrWith2 = "const y = arr.\n  with(0, 1) / fn(`a / b`);\n// <div className=\"transition-all\" />\n";
    const r55ArrWith3 = "const z = obj.with(0, 1)!/fn(`a/b`);\n// <div className=\"transition-all\" />\n";
    assert.doesNotMatch(stripCommentsPreservingLines(r55ArrWith1), /transition-all/, "R55 #2: arr.with(...) / ... must strip trailing comment");
    assert.doesNotMatch(stripCommentsPreservingLines(r55ArrWith2), /transition-all/, "R55 #2: arr.\\nwith(...) / ... must strip trailing comment");
    assert.doesNotMatch(stripCommentsPreservingLines(r55ArrWith3), /transition-all/, "R55 #2: obj.with(...)!/... must strip trailing comment");

    const r55OpenProseSlash = "<p>Path: / [a <!-- <video autoplay> -->] /</p>\n";
    assert.doesNotMatch(
      stripCommentsPreservingLines(r55OpenProseSlash, { isMarkupSfc: true, braceExprs: false }),
      /<video/,
      "R55 #10: slash + bracket in open markup prose must not swallow HTML comment"
    );

    for (const [lbl, src] of [
      ["block-comment", "const x = foo! /* div */ / fn(`a / b`);\n// <div className=\"transition-all\" />\n"],
      ["newline", "const x = foo!\n  / fn(`a / b`);\n// <div className=\"transition-all\" />\n"],
      ["line-comment", "const x = foo! // div\n  / fn(`a / b`);\n// <div className=\"transition-all\" />\n"],
    ]) {
      assert.doesNotMatch(stripCommentsPreservingLines(src), /transition-all/, `R55 #11: TS non-null bang separated by ${lbl} must strip trailing comment`);
    }

    const r55EscTpl1 = "const B = styled.div`.a\\\\\\'b\\\\\\' { /* color: #ff00aa; */ color: var(--fg); }`;";
    assert.doesNotMatch(stripCssCommentsInTemplatePreservingLines(r55EscTpl1), /#ff00aa/, "R55 #12: escaped quote before /* */ in CSS-in-JS must still strip comment");
    assert.match(maskCssQuotedStringsInTemplatePreservingLines(r55EscTpl1, " "), /var\(--fg\)/, "R55 #12: escaped quote must not mask var(--fg)");
    const r55EscTpl2 = "const C = styled.div`.a\\\\\\'b { --x: #123456; color: #ff00aa; }`;";
    const r55EscBlanked = blankStyledTemplateCustomPropsPreservingLines(r55EscTpl2);
    assert.doesNotMatch(r55EscBlanked, /#123456/, "R55 #12: --x custom prop after escaped quote must blank");
    assert.match(r55EscBlanked, /color: #ff00aa;/, "R55 #12: regular color decl after --x must remain");
    const r55EscTpl3 = "const D = styled.div`.a\\\\\\'b { color: #ff00aa; } /* dsaf-ignore dsaf/hardcoded-color -- brand asterisk fallback */`;\n";
    assert.equal(parseInlineIgnores(r55EscTpl3, { filePath: "Comp.tsx" }).length, 1, "R55 #12: waiver after escaped quote in CSS-in-JS must stay active");

    const r55JsxCmtRegex = [
      "export const A = () => (",
      "  <div>",
      "    {(() => {",
      "      // <video autoplay />",
      "      const a = 1",
      "      return /* c */ /`/.test(x)",
      "    })()}",
      "  </div>",
      ");",
    ].join("\n") + "\n";
    const r55JsxCmtClean = stripCommentsPreservingLines(r55JsxCmtRegex);
    assert.doesNotMatch(r55JsxCmtClean, /autoplay/, "R55 #13: { return /* c */ /`/ } inside JSX expr must strip inner comments");
    assert.doesNotMatch(r55JsxCmtClean, /\/\* c \*\//, "R55 #13: inner /* c */ before regex must be stripped");

    const r55GenTagged = "const q = gql<User> `\n  return <div>\n`;\n// <div className=\"transition-all\" />\n";
    assert.doesNotMatch(stripCommentsPreservingLines(r55GenTagged), /transition-all/, "R55 #18: generic tagged template with space before backtick must not open JSX <div>");

    // R56 A4-H1: PascalCase <Link>/<Input> are NOT HTML void tags
    const r56Link = '<Link href="/x">/* text <div className="transition-all" /> */</Link>\n';
    assert.match(stripCommentsPreservingLines(r56Link), /transition-all/, "R56 A4-H1: PascalCase <Link> must push onto JSX stack");
    const r56InputOpenClose = '<Input>/* text <div className="transition-all" /> */</Input>\n';
    assert.match(stripCommentsPreservingLines(r56InputOpenClose), /transition-all/, "R56 A4-H1: non-self-closing <Input>...</Input> must push onto JSX stack");
    const r56InputSelfClose = '<Input placeholder="hi" /> /* real js comment <div className="transition-all" /> */\nconst z = 1;\n';
    assert.doesNotMatch(stripCommentsPreservingLines(r56InputSelfClose), /transition-all/, "R56 A4-H1: self-closing <Input /> leaves JS comment active");

    // R56 A4-H2: single/multiline block comments before template literal & >=24-char block comment in JSX expr
    const r56Tpl1 = "const a = /* c */ `hello ${/* x */ 1} // keep`;\n// strip_me\n";
    const r56Tpl1Out = stripCommentsPreservingLines(r56Tpl1);
    assert.match(r56Tpl1Out, /\/\/ keep/, "R56 A4-H2 #1: /* c */ before backtick must allow template literal");
    assert.doesNotMatch(r56Tpl1Out, /strip_me/, "R56 A4-H2 #1: trailing line comment must still be stripped");
    const r56Tpl2 = "const b = /* multi\n   line */ `world // keep2`;\n// strip_me2\n";
    assert.match(stripCommentsPreservingLines(r56Tpl2), /\/\/ keep2/, "R56 A4-H2 #2: multiline block comment before backtick must allow template literal");
    assert.doesNotMatch(stripCommentsPreservingLines(r56Tpl2), /strip_me2/, "R56 A4-H2 #2: line comment after multiline-commented template must strip");
    const r56JsxLongComment = "const c = <div>{ /* comment longer than 24 chars */ `keep3 // inner` }</div>; // strip3\n";
    assert.match(stripCommentsPreservingLines(r56JsxLongComment), /keep3 \/\/ inner/, "R56 A4-H2 #3: long block comment inside JSX expr before template");
    assert.doesNotMatch(stripCommentsPreservingLines(r56JsxLongComment), /strip3/, "R56 A4-H2 #3: tail comment after JSX expr");

    // R56 A4-M3: comparison before `<len)` and escaped quotes must not fake HTML attr assignment
    const r56M3 = 'if (i <len) foo(\\"ok\\");\nconst s = "a // keep4";\n// strip4\n';
    assert.match(stripCommentsPreservingLines(r56M3), /a \/\/ keep4/, "R56 A4-M3: `if (i <len) foo(\\\"ok\\\")` must not misdetect HTML attr");
    assert.doesNotMatch(stripCommentsPreservingLines(r56M3), /strip4/, "R56 A4-M3: trailing comment after string must still strip");

    // R56 A4-M4: JS regex `/<!--/` before `// -->` must not trigger HTML comment mode
    const r56M4 = 'const re = /<!--/;\nconst keep5 = 42; // --> strip5\n';
    const r56M4Out = stripCommentsPreservingLines(r56M4);
    assert.match(r56M4Out, /const keep5 = 42;/, "R56 A4-M4: regex /<!--/ must not leave HTML comment open across // -->");
    assert.doesNotMatch(r56M4Out, /strip5/, "R56 A4-M4: JS line comment after /<!--/ must be stripped");

    // R56 isTokenizedTwArbitraryColor
    assert.equal(isTokenizedTwArbitraryColor("bg-[hsl(var(--primary))]"), true);
    assert.equal(isTokenizedTwArbitraryColor("text-[color-mix(in_srgb,var(--a),transparent)]"), true);
    assert.equal(isTokenizedTwArbitraryColor("bg-[#ff00aa]"), false);

    // R57 (A4-L2, A3-H2 parity, A4-M2, A4-H3, A4-M1, A4-L1, A3-H1, A4-M5, A4-M4, A4-M3, A4-H2):
    {
      // A4-L2: CSS Nesting dark/theme modifiers inside :root keep vars-only mode
      const nestedThemeCss = [
        ":root {",
        "  --bg: #ffffff;",
        "  &:where(.dark) { --bg: #111111; }",
        "  .dark & { --fg: #eeeeee; }",
        '  html[data-theme="dark"] & { --muted: #999999; }',
        "}",
      ].join("\n");
      const tokBlanked = stripTokenBlocksPreservingLines(nestedThemeCss);
      assert.doesNotMatch(tokBlanked, /#111111|#eeeeee|#999999/, "R57 A4-L2: nested theme selectors inside :root must stay vars-only");

      // A3-H2 parity: regex at brace===0 outside open HTML tag
      const reLtSrc = 'const re = /<div/;\nconst s = "a // keep_r57";\n// strip_r57\n';
      const reLtOut = stripCommentsPreservingLines(reLtSrc);
      assert.match(reLtOut, /keep_r57/, "R57 A3-H2: regex /<div/ at brace===0 must not mimic HTML attr assign");
      assert.doesNotMatch(reLtOut, /strip_r57/, "R57 A3-H2: comment after regex /<div/ must still strip");

      // A4-M2: unquoted URL attr value containing ?, &, =, (, ), [, ], |
      const unqAttrSrc = '<a href=https://example.com?a=1&b=2 class="text-[#ff00aa]">Link</a>\n';
      const unqTags = scanMarkupContexts(unqAttrSrc, { isMarkupSfc: true });
      assert.ok(unqTags.openTags.some((t) => t.tag === "a" && t.attrValueSpans.length >= 2), "R57 A4-M2: unquoted URL query attr must not abort open-tag parse");

      // A4-H3: .ts / .mts / .cts disable JSX tag scanning
      const tsSrc = [
        "const el = <HTMLElement>raw; // dsaf-ignore dsaf/hardcoded-color -- dom cast bypass ok",
        "const s = <Record<string, any>>x;",
        "// strip_ts_cmt",
      ].join("\n") + "\n";
      assert.doesNotMatch(stripCommentsPreservingLines(tsSrc, { filePath: "helper.ts" }), /strip_ts_cmt/, "R57 A4-H3: .ts cast <HTMLElement> must not open JSX tag");
      assert.equal(parseInlineIgnores(tsSrc, { filePath: "helper.mts" }).length, 1, "R57 A4-H3: .mts inline ignore after <HTMLElement> must parse");

      // A4-M1: spaced tagged template does not open JSX
      const spacedTag = 'const s = tag `<div>`;\n// strip_spaced_tag\n';
      assert.doesNotMatch(stripCommentsPreservingLines(spacedTag), /strip_spaced_tag/, "R57 A4-M1: spaced tagged template must not open JSX <div>");

      // A4-L1: template tail span after } does not include }
      const tplSpan = 'const t = `a${1}b`;\n// strip_tpl_tail\n';
      assert.doesNotMatch(stripCommentsPreservingLines(tplSpan), /strip_tpl_tail/, "R57 A4-L1: template tail after } must strip trailing comment cleanly");

      // A3-H1: template escape parity for \\' (2-3 backslashes = escaped quote in CSS) vs \\\\' / \' (0,1,4 = closing quote)
      const tpl1 = "const A1 = styled.div`.a{content:'x\\';color:#ff00aa !important;}`;\n";
      const tpl2 = "const A2 = styled.div`.a{content:'x\\\\';color:#ff00aa !important;}`;\n";
      const tpl3 = "const A3 = styled.div`.a{content:'x\\\\\\';color:#ff00aa !important;}`;\n";
      const tpl4 = "const A4 = styled.div`.a{content:'x\\\\\\\\';color:#ff00aa !important;}`;\n";
      assert.match(extractImportantStyleSurfacePreservingLines(tpl1, false), /!important/, "R57 A3-H1: 1 backslash before quote in template closes quote");
      assert.doesNotMatch(extractImportantStyleSurfacePreservingLines(tpl2, false), /!important/, "R57 A3-H1: 2 backslashes before quote in template escape quote");
      assert.doesNotMatch(extractImportantStyleSurfacePreservingLines(tpl3, false), /!important/, "R57 A3-H1: 3 backslashes before quote in template escape quote");
      assert.match(extractImportantStyleSurfacePreservingLines(tpl4, false), /!important/, "R57 A3-H1: 4 backslashes before quote in template close quote");

      // A4-M5: blankCssCustomPropDeclsPreservingLines respects backslash escape in unquoted CSS custom prop
      const escVarCss = ".x { --a: foo\\;bar; color: #ff00aa; }\n";
      const blankedEscVar = blankCssCustomPropDeclsPreservingLines(escVarCss);
      assert.match(blankedEscVar, /color: #ff00aa;/, "R57 A4-M5: escaped semicolon inside --a must not swallow color property");

      // A4-M4: template CSS quote state across ${...}
      const tplQuote1 = 'export const Q1 = () => <div style={{ fontFamily: `"${font}", sans-serif !important` }} />;';
      const tplQuote2 = 'export const Q2 = () => <div style={{ listStyleType: `"${x} !important"` }} />;';
      assert.match(extractImportantStyleSurfacePreservingLines(tplQuote1, false), /!important/, "R57 A4-M4: closing quote after ${font} must expose !important");
      assert.doesNotMatch(extractImportantStyleSurfacePreservingLines(tplQuote2, false), /!important/, "R57 A4-M4: open quote before ${x} must mask trailing !important");

      // A4-M3: innermost tag classification inside nested attr expression
      const nestedAttrSrc = 'export const N = () => <div className={<span title="#ff00aa" /> ? "a" : "b"} />;';
      const nestedMasked = maskProseAndDocStringsPreservingLines(nestedAttrSrc);
      assert.doesNotMatch(nestedMasked, /#ff00aa/, "R57 A4-M3: inner <span title=...> inside className expr must mask #ff00aa as doc attr");

      // A4-H2: normalizeRuleId in applyIgnores + resolveCatalogRule
      const bareFindings = [
        { file: "Comp.tsx", line: 1, ruleId: "no-outline-none-naked", tier: "reflex", severity: "warning", message: "m" },
      ];
      const bareRes = applyIgnores(bareFindings, 'const a = 1; // dsaf-ignore no-outline-none-naked -- intentional keyboard wrapper reason\n', "Comp.tsx", {
        evaluatedRules: ["no-outline-none-naked"],
      });
      assert.ok(bareRes.active.some((f) => f.ruleId === "dsaf/no-outline-none-naked" && f.tier === "floor"), "R57 A4-H2: Floor bare ruleId must normalize to dsaf/no-outline-none-naked and stay unwaivable");
      assert.ok(bareRes.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"), "R57 A4-H2: bare Floor waiver must trigger rejection");
      assert.equal(bareRes.waived.length, 0, "R57 A4-H2: normalized Floor rule must not waive");
      const bareSarif = formatSarif(bareFindings, { toolVersion: CI_REPORT_VERSION });
      assert.equal(bareSarif.runs[0].results[0].ruleId, "dsaf/no-outline-none-naked", "R57 A4-H2: resolveCatalogRule must normalize bare catalog ruleId");
    }

    // R58 (A4-H ? inside TS generic attr, A4-M scheme/proto comment stripping in JS vs HTML/CSS, A4-L single-line JSX block validation, styled<Props> parity):
    {
      const r58GenericSrc = [
        '<Table<Row extends { a: string } ? A : B> className="',
        "  px-4",
        "  // internal note inside attr",
        "  /* dsaf-ignore dsaf/hardcoded-color -- spoofed waiver inside multiline attr */",
        '" style={{ color: "#ff00aa" }} />',
      ].join("\n");
      const r58GenericSpans = computeJsOuterStringSpans(r58GenericSrc, { filePath: "Comp.tsx" });
      assert.equal(r58GenericSpans.length, 2, "R58 A4-H: multiline className attr after generic '?' + '#ff00aa' must both be string spans");
      assert.match(stripCommentsPreservingLines(r58GenericSrc, { filePath: "Comp.tsx" }), /dsaf-ignore/, "R58 A4-H: multiline attr string after '?' must not have interior comments stripped");
      const r58GenericApplied = applyIgnores(
        [{ file: "Comp.tsx", line: 5, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "m" }],
        r58GenericSrc,
        "Comp.tsx",
        { evaluatedRules: ["dsaf/hardcoded-color"], reportUnusedIgnores: true }
      );
      assert.equal(r58GenericApplied.active.length, 1, "R58 A4-H: spoofed waiver inside generic attr string must NOT waive finding");
      assert.equal(r58GenericApplied.waived.length, 0);

      for (const [label, src] of [
        [
          "proto after =",
          [
            "const url =//cdn.example.com/v1 use `var` syntax",
            "// dsaf-ignore dsaf/hardcoded-color -- justified legacy brand swatch token",
            'const swatch = "#ff00aa";',
          ].join("\n"),
        ],
        [
          "scheme inside block",
          [
            "if (ok) { https://cdn.example.com/v1 use `var` syntax",
            "  // dsaf-ignore dsaf/hardcoded-color -- justified legacy brand swatch token",
            '  const swatch = "#ff00aa";',
            "}",
          ].join("\n"),
        ],
      ]) {
        const res = applyIgnores(
          [{ file: "theme.ts", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "m" }],
          src,
          "theme.ts",
          { evaluatedRules: ["dsaf/hardcoded-color"] }
        );
        assert.equal(res.waived.length, 1, `R58 A4-M (${label}): JS // comment must strip so backticks do not mask valid downstream waiver`);
      }
      assert.match(stripCommentsPreservingLines('<a href=https://example.com>hi</a>\n<img src=//cdn.example.com/a.png />\n', { filePath: "a.html" }), /https:\/\/example\.com/, "R58 A4-M: real unquoted HTML attr URLs must still be preserved");
      assert.match(stripCommentsPreservingLines(":root { --api: https://example.com/v1; background: url(https://x.test/a.png); }\n", { filePath: "a.css" }), /https:\/\/example\.com\/v1/, "R58 A4-M: CSS custom prop and url() URLs must still be preserved");

      const r58NonJsxSingle = [
        "function noop()",
        "{ /* dsaf-ignore dsaf/hardcoded-color -- non-jsx statement block on single line */ }",
        '<div style={{ color: "#ff00aa" }} />',
      ].join("\n");
      const r58NonJsxRes = applyIgnores(
        [{ file: "App.tsx", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "m" }],
        r58NonJsxSingle,
        "App.tsx"
      );
      assert.equal(r58NonJsxRes.counts.waived, 0, "R58 A4-L: non-JSX single-line statement block must not waive next line");
      const r58ValidJsxSingle = 'export const V = () => (\n  <div>\n    {/* dsaf-ignore dsaf/hardcoded-color -- valid jsx single line comment */}\n    <span style={{ color: "#ff00aa" }} />\n  </div>\n);\n';
      assert.equal(
        applyIgnores(
          [{ file: "App.tsx", line: 4, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "m" }],
          r58ValidJsxSingle,
          "App.tsx"
        ).counts.waived,
        1,
        "R58 A4-L: valid JSX single-line comment must still waive next element"
      );

      const r58StyledSrc = [
        'const C = styled<Props>("div")`color: #ff00aa !important;`;',
        'const D = styled<Props>(Base)`color: #00aaff !important;`;',
        'const E = styled<Props>("div")({ color: "#cc1122 !important" });',
        'const F = styled<Props>.div`color: #33dd44 !important;`;',
      ].join("\n");
      assert.equal((extractImportantStyleSurfacePreservingLines(r58StyledSrc, false).match(/!important/g) || []).length, 4, "R58 A3-L parity: styled<Props> forms must all extract !important");
      assert.equal((extractImportantStyleSurfacePreservingLines(r58StyledSrc, false).match(/#[0-9a-f]{6}/gi) || []).length, 4, "R58 A3-L parity: styled<Props> forms must all extract colors");
    }

    // R59 #1 (fullCtx lookahead for <Tag>(...)), #2 (styled["div"]), #7 (partial-var color-mix/light-dark):
    {
      const r59P = 'export const A = () => <p>(note) // <span className="transition-all" /></p>;\n';
      assert.match(stripCommentsPreservingLines(r59P, { filePath: "Comp.tsx" }), /transition-all/, "R59 #1: <p>(note) // inside JSX children must not be stripped");

      const r59Spoof = 'export const B = () => <Span>(x) /* dsaf-ignore dsaf/hardcoded-color -- spoof inside prose */</Span>;\n';
      assert.equal(parseInlineIgnores(r59Spoof, { filePath: "Comp.tsx" }).length, 0, "R59 #1: spoofed waiver after <Span>(x) inside JSX prose must be rejected");

      const r59Bt = '<div>(note)`prose</div>\n// <span className="transition-all" />\n';
      assert.equal(canStartJsTemplateLiteral(r59Bt, r59Bt.indexOf("`")), false, "R59 #1: backtick after <div>(note) inside JSX children must not start template");
      assert.doesNotMatch(stripCommentsPreservingLines(r59Bt, { filePath: "Comp.tsx" }), /transition-all/, "R59 #1: comment after </div> following backtick prose must strip");

      const r59BrkStyled = [
        'const Box = styled["div"]`',
        "  color: #112233;",
        "`;",
        '// <div className="transition-all" />',
        "// dsaf-ignore dsaf/important-override -- intentional override",
        'export const B = () => <div style={{ color: "red !important" }} />;',
        'const Btn = styled["button"].attrs({ type: "button" })`color: #ff00aa !important;`;',
      ].join("\n") + "\n";
      assert.doesNotMatch(stripCommentsPreservingLines(r59BrkStyled, { filePath: "Comp.tsx" }), /transition-all/, 'R59 #2: styled["div"] must not desync downstream comments');
      assert.equal(parseInlineIgnores(r59BrkStyled, { filePath: "Comp.tsx" }).length, 1, 'R59 #2: downstream dsaf-ignore after styled["div"] must parse');
      const r59Imp = extractImportantStyleSurfacePreservingLines(r59BrkStyled, false, { filePath: "Comp.tsx" });
      assert.equal((r59Imp.match(/!important/g) || []).length, 2, 'R59 #2: styled["div"] and styled["button"].attrs(...) must preserve CSS/JS !important');

      assert.equal(isTokenizedColorFn("color-mix(in srgb, var(--a) 50%, oklch(0.6 0.2 30))"), false);
      assert.equal(isTokenizedColorFn("color-mix(in srgb, var(--a), #ff00aa)"), false);
      assert.equal(isTokenizedColorFn("light-dark(var(--a), oklch(0.6 0.2 30))"), false);
      assert.equal(isTokenizedColorFn("color-mix(in srgb, var(--a), transparent)"), true);
      assert.equal(isTokenizedColorFn("color-mix(in srgb, var(--a) 85%, white)"), true);
      assert.equal(isTokenizedColorFn("color-mix(in srgb, var(--a, rgb(1, 2, 3)), transparent)"), true);
      assert.equal(isTokenizedColorFn("light-dark(var(--a), var(--b))"), true);
      assert.equal(isTokenizedTwArbitraryColor("text-[color-mix(in_srgb,var(--a),oklch(0.6_0.2_30))]"), false);
      assert.equal(isTokenizedTwArbitraryColor("border-[color-mix(in_srgb,var(--a),transparent)]"), true);

      // R60 (#2 paren/spaced styled-components templates, #3 <style jsx> templates, #9 CSS --icon-hint: <svg>, #10 var-alpha colors):
      const r60ParenStyled = [
        "const A = styled(Button)`/* .dead { color: #000001 !important; } */ /* dsaf-ignore dsaf/important-override -- ok-a */ color: #112233 !important;`;",
        "const B = styled.input.attrs({ type: \"text\" })`/* dsaf-ignore dsaf/important-override -- ok-b */ color: #223344 !important;`;",
        "const C = styled(Button) /* note */ `/* dsaf-ignore dsaf/important-override -- ok-c */ color: #334455 !important;`;",
        "// dsaf-ignore dsaf/hardcoded-color -- brand fallback",
        'const fallback = "#445566";',
        '// <div className="transition-all" />',
      ].join("\n") + "\n";
      const r60ParenClean = stripCommentsPreservingLines(r60ParenStyled);
      assert.doesNotMatch(r60ParenClean, /\bnote\b|transition-all/, "R60 #2: spaced /* note */ and trailing JS comment after paren styled templates must strip cleanly");
      assert.equal(parseInlineIgnores(r60ParenStyled, { filePath: "Comp.tsx" }).length, 4, "R60 #2: waivers inside and downstream of styled(Button)/attrs() must parse");
      const r60ParenImp = extractImportantStyleSurfacePreservingLines(r60ParenStyled, false);
      assert.doesNotMatch(r60ParenImp, /#000001/, "R60 #2: commented !important inside styled(Button) must be stripped");
      assert.match(r60ParenImp, /#112233 !important/, "R60 #2: extractImportantStyleSurfacePreservingLines must include styled(Button)");
      assert.match(r60ParenImp, /#223344 !important/, "R60 #2: extractImportantStyleSurfacePreservingLines must include styled.input.attrs()");
      assert.match(r60ParenImp, /#334455 !important/, "R60 #2: extractImportantStyleSurfacePreservingLines must include spaced styled(Button) /* note */");

      const r60StyleJsx = [
        "export function Hero() {",
        "  return (",
        "    <div>",
        "      <style jsx>{`",
        "        /* .dead { transition: all 200ms; outline: none; color: red !important; } */",
        "        /* dsaf-ignore dsaf/important-override -- intentional styled-jsx override */",
        "        .btn { color: var(--brand) !important; }",
        "      `}</style>",
        "    </div>",
        "  );",
        "}",
      ].join("\n") + "\n";
      const r60JsxImp = extractImportantStyleSurfacePreservingLines(r60StyleJsx, false);
      assert.doesNotMatch(r60JsxImp, /dead|red|transition/, "R60 #3: <style jsx> comment must be stripped before important-style extraction");
      assert.match(r60JsxImp, /!important/, "R60 #3: live .btn !important inside <style jsx> must remain visible");
      assert.equal(parseInlineIgnores(r60StyleJsx, { filePath: "Hero.tsx" }).length, 1, "R60 #3: dsaf-ignore inside <style jsx> must parse");

      const r60CssSvgHint = [
        ":root { --icon-hint: <svg>; }",
        "/* .bad { transition: all 200ms; color: red !important; } */",
        "/* dsaf-ignore dsaf/important-override -- intentional modal override */",
        ".btn { color: var(--brand) !important; }",
      ].join("\n") + "\n";
      const r60CssCommentFree = stripCommentsPreservingLines(r60CssSvgHint, { filePath: "styles.css" });
      assert.doesNotMatch(
        r60CssCommentFree,
        /transition/,
        "R60 #9: literal <svg> inside CSS file must not disable CSS comment stripping"
      );
      assert.doesNotMatch(
        extractImportantStyleSurfacePreservingLines(r60CssCommentFree, true, { filePath: "styles.css" }),
        /\.bad/,
        "R60 #9: literal <svg> inside CSS file must not leak commented !important rules"
      );
      assert.equal(parseInlineIgnores(r60CssSvgHint, { filePath: "styles.css" }).length, 1, "R60 #9: dsaf-ignore in CSS after --icon-hint: <svg> must parse");
      assert.equal(
        applyIgnores(
          [{ file: "styles.css", line: 4, ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", message: "!important" }],
          r60CssSvgHint,
          "styles.css",
          { reportUnusedIgnores: true }
        ).waived.length,
        1,
        "R60 #9: CSS waiver after --icon-hint: <svg> must waive line 4"
      );

      for (const badFn of [
        "rgba(255, 0, 170, var(--alpha))",
        "oklch(0.6 0.2 30 / var(--alpha))",
        "rgb(from #ff00aa r g b / var(--alpha))",
        "color-mix(in srgb, var(--a), rgba(255, 0, 170, var(--alpha)))",
        "color(srgb 1 0 0.5 / var(--alpha))",
      ]) {
        assert.equal(isTokenizedColorFn(badFn), false, `R60 #10: hardcoded channel with var(--alpha) '${badFn}' must NOT count as tokenized`);
      }
      for (const okFn of [
        "hsl(var(--primary) / 0.5)",
        "oklch(from var(--brand) l c h / 0.5)",
        "rgba(var(--rgb), 0.5)",
      ]) {
        assert.equal(isTokenizedColorFn(okFn), true, `R60 #10: tokenized channel '${okFn}' must pass`);
      }
      assert.equal(isTokenizedTwArbitraryColor("bg-[rgba(255,0,170,var(--alpha))]"), false, "R60 #10: TW arbitrary rgba with hardcoded channels + var(--alpha) must flag");

      // R61 (#21 TS template literal types, #22 stripTrailingTsCastEnd after as/satisfies, #23 calc(% /) inside color-mix, #24 light-dark var fallbacks, #3 keyframes !important):
      for (const [label, line1] of [
        ["extends", "type Variant<T extends `sm`> = T;"],
        ["is", 'function isSm(x: unknown): x is `sm` { return x === "sm"; }'],
        ["infer", "type Tail<T> = T extends `${infer Head}x` ? Head : never;"],
        ["as", "type Tag = 'a' as `sm`;"],
      ]) {
        const src = `${line1}\n// dsaf-ignore dsaf/hardcoded-color -- brand swatch\nexport const C = () => <div style={{ color: "#ff00aa" }} />;\n// <span className="transition-all" />\n`;
        assert.equal(parseInlineIgnores(src, { filePath: "T.tsx" }).length, 1, `R61 #21 (${label}): TS template literal type must keep downstream dsaf-ignore`);
        assert.doesNotMatch(stripCommentsPreservingLines(src, { filePath: "T.tsx" }), /transition-all/, `R61 #21 (${label}): trailing comment must strip`);
      }

      const r61CastTern = 'flag as boolean ? "13px" : "8px"';
      assert.equal(stripTrailingTsCastEnd(r61CastTern, 0, r61CastTern.length), r61CastTern.length, "R61 #22: cast inside ternary test must preserve full ternary");
      const r61CastPlain = '"none" as const';
      assert.equal(r61CastPlain.slice(0, stripTrailingTsCastEnd(r61CastPlain, 0, r61CastPlain.length)), '"none"', "R61 #22: trailing cast must still trim");

      const r61MixSlash = "color-mix(in srgb, hsl(var(--h) 100% 50% / calc(100% / 2)), oklch(0.6 0.2 30))";
      assert.equal(isTokenizedColorFn(r61MixSlash), false, "R61 #23: calc(100% / 2) in first branch must not hide hardcoded oklch in second branch");
      assert.equal(isTokenizedTwArbitraryColor(`bg-[${r61MixSlash.replaceAll(" ", "_")}]`), false, "R61 #23: TW arbitrary calc(100% / 2) variant must also flag");

      const r61LdVarFb = "light-dark(var(--light, rgb(255, 255, 255)), var(--dark, rgb(0, 0, 0)))";
      assert.equal(isTokenizedColorFn(r61LdVarFb), true, "R61 #24: light-dark with only var() fallbacks must be tokenized");
      assert.equal(findHardcodedColorFunctions(`.a { color: ${r61LdVarFb}; }`).length, 1, "R61 #24: findHardcodedColorFunctions must emit 1 outer light-dark match");
      assert.equal(findHardcodedColorFunctions(".a { color: light-dark(white, black); }").length, 0, "R61 #24: named light-dark(white, black) without hex/fn stays clean");

      assert.match(
        extractImportantStyleSurfacePreservingLines("const K = keyframes`from { background: #ff00aa !important; }`;\n", false),
        /!important/,
        "R61 #3: extractImportantStyleSurfacePreservingLines must include keyframes``"
      );

      // R62 #12 (createOpenMarkupCursor regex lookback) & #13 (<script lang="tsx"> JSX tracking):
      const r62RetRe = [
        "const fn = () => { return /<div>/g; }; // strip-me-r62",
        "const ok = <div>https://example.com</div>;",
      ].join("\n");
      const r62RetOut = stripCommentsPreservingLines(r62RetRe, { filePath: "R62Ret.tsx" });
      assert.doesNotMatch(r62RetOut, /strip-me-r62/, "R62 #12: regex after return inside markup cursor must not trap JSX open tag");
      assert.match(r62RetOut, /https:\/\/example\.com/, "R62 #12: following JSX child URL must stay intact");

      const r62BangDiv = "const v = x! / 2; // strip-me-bang\nconst d = x++ / 2; /* strip-me-inc */\n";
      const r62BangOut = stripCommentsPreservingLines(r62BangDiv, { filePath: "R62Div.tsx" });
      assert.doesNotMatch(r62BangOut, /strip-me-bang|strip-me-inc/, "R62 #12: postfix ++ and TS ! before / must not misparse regex");

      const r62SfcTsx = [
        '<script setup lang="tsx">',
        "// js-comment-inside-tsx",
        "const V = () => <div>https://example.com<span>ok</span></div>;",
        "</script>",
      ].join("\n");
      const r62SfcOut = stripCommentsPreservingLines(r62SfcTsx, {
        filePath: "R62.vue",
        isMarkupSfc: true,
        braceExprs: false,
        mustacheExprs: true,
      });
      assert.doesNotMatch(r62SfcOut, /js-comment-inside-tsx/, "R62 #13: JS comment inside <script lang='tsx'> must still strip");
      assert.match(r62SfcOut, /https:\/\/example\.com<span>ok<\/span>/, "R62 #13: JSX children inside <script lang='tsx'> must preserve URL");

      assert.match(
        extractImportantStyleSurfacePreservingLines('<div css="color: #ff00aa !important;" />\n', false, { filePath: "R62CssAttr.tsx" }),
        /#ff00aa\s*!important/,
        "R62 #1: extractImportantStyleSurfacePreservingLines must include quoted css='...' attribute"
      );

      // R63 #12 (<T extends { ... } = { ... }>), #13 (findScriptCloseRaw JSX prose), #14 (script/Astro --- lookback),
      // #15 (isTsNonNullBang/isHtmlAttrAssign JSX prose backtick), #16 (Vue <script lang="tsx"> JSX ignore), #17 (nested keyframes``):
      const r63ExtGenSrc = [
        "export const id = <T extends { id: string } = { id: string }>(xs: T[]) => xs;",
        "// strip-me-r63",
        "const ok = <div>https://example.com</div>;",
      ].join("\n");
      const r63ExtGenOut = stripCommentsPreservingLines(r63ExtGenSrc, { filePath: "R63ExtGen.tsx" });
      assert.doesNotMatch(r63ExtGenOut, /strip-me-r63/, "R63 #12: <T extends { id: string } = { id: string }> must not open JSX tag");
      assert.match(r63ExtGenOut, /https:\/\/example\.com/, "R63 #12: trailing JSX child URL must remain intact");

      const r63TsxScript = [
        '<script setup lang="tsx">',
        "// strip-me-tsx-r63",
        "const View = () => <p>Press `Enter and don't worry</p>;",
        "</script>",
        '<template><div style="color: #ff00aa">ok</div></template>',
      ].join("\n");
      const r63Close = findScriptCloseRaw(r63TsxScript, r63TsxScript.indexOf("\n") + 1, true);
      assert.ok(
        r63Close && r63TsxScript.slice(r63Close.closeStart, r63Close.closeEnd) === "</script>",
        "R63 #13: findScriptCloseRaw(..., true) must close at </script> past JSX prose backtick/apostrophe"
      );
      const r63TsxOut = stripCommentsPreservingLines(r63TsxScript, {
        filePath: "R63Script.vue",
        isMarkupSfc: true,
        braceExprs: false,
        mustacheExprs: true,
      });
      assert.doesNotMatch(r63TsxOut, /strip-me-tsx-r63/);
      assert.match(r63TsxOut, /<template><div style="color: #ff00aa">ok<\/div><\/template>/);

      const r63ScriptTpl = stripCommentsPreservingLines("<script>\n`/* keep-me-r63 */`\n</script>\n", {
        filePath: "R63Tpl.html",
        isMarkupSfc: true,
        braceExprs: false,
      });
      assert.match(r63ScriptTpl, /\/\* keep-me-r63 \*\//, "R63 #14: leading template literal inside <script> must stay intact");

      const r63TsxTpl = stripCommentsPreservingLines('<script setup lang="tsx">\n`/* keep-me-tsx-r63 */`\n</script>\n', {
        filePath: "R63TsxTpl.vue",
        isMarkupSfc: true,
        braceExprs: false,
        mustacheExprs: true,
      });
      assert.match(r63TsxTpl, /\/\* keep-me-tsx-r63 \*\//, "R63 #14: leading template literal inside <script lang='tsx'> must stay intact");

      const r63AstroFm = stripCommentsPreservingLines("---\nconst ok = /foo 'bar'/.test(x);\n// strip-fm-r63\n---\n<div>hi</div>\n", {
        filePath: "R63Fm.astro",
        isMarkupSfc: true,
        braceExprs: true,
      });
      assert.doesNotMatch(r63AstroFm, /strip-fm-r63/, "R63 #14: regex with quote right after Astro --- frontmatter must not trap rest of file");

      const r63ProseBang = stripCommentsPreservingLines(
        "const View = () => <p>Press `Enter</p>;\nif (ok)!\n/foo 'bar'/.test(x);\n// strip-after-bang\n",
        { filePath: "R63ProseBang.tsx" }
      );
      assert.doesNotMatch(r63ProseBang, /strip-after-bang/, "R63 #15: JSX prose backtick before if (ok)! /foo 'bar'/ must not corrupt isTsNonNullBang");

      const r63ProseAttr = stripCommentsPreservingLines(
        'const View = () => <p>Note: `backtick</p>;\nconst X = <div style="color: #ff00aa;\n/* keep-inside-attr */\nbackground: red;" />;\nconst z = \'ok\';\n// strip-after-attr\n',
        { filePath: "R63ProseAttr.tsx" }
      );
      assert.match(r63ProseAttr, /keep-inside-attr/, "R63 #15: multiline style=\"...\" attribute comment must stay preserved after JSX prose backtick");
      assert.doesNotMatch(r63ProseAttr, /strip-after-attr/, "R63 #15: JSX prose backtick before multiline style=\"...\" must not corrupt isHtmlAttrAssign");

      const r63VueIgSrc = [
        '<script setup lang="tsx">',
        "export const Card = () => (",
        "  <div>",
        "    {/* dsaf-ignore dsaf/hardcoded-color -- legacy third-party chart theme */}",
        '    <span style={{ color: "#ff00aa" }}>x</span>',
        "  </div>",
        ");",
        "</script>",
        "<template><div /></template>",
      ].join("\n");
      const r63VueIgRes = applyIgnores(
        [{ file: "R63VueTsx.vue", line: 5, ruleId: "dsaf/hardcoded-color", tier: "reflex", message: "hex" }],
        r63VueIgSrc,
        "R63VueTsx.vue"
      );
      assert.equal(r63VueIgRes.waived.length, 1, "R63 #16: .vue with <script lang='tsx'> must unwrap {/* dsaf-ignore ... */}");
      assert.equal(r63VueIgRes.active.length, 0);

      const r63KfNested = "const Box = styled.div`${keyframes`/* color: #ff00aa !important; */ from { opacity: 0; }`}`;\n";
      assert.doesNotMatch(
        extractImportantStyleSurfacePreservingLines(r63KfNested, false),
        /!important/,
        "R63 #17: commented !important inside nested keyframes template must stay masked"
      );

      // R64 #4, #8-#14:
      const r64NonCalls = [
        'const obj = { css(opts = { color: "#ff00aa !important" }) { return opts; } };',
        'function* css(opts = { color: "#ff00aa !important" }) { yield opts; }',
        'function keyframes(opts = { color: "#ff00aa !important" }) { return opts; }',
        'class C { css(opts = { color: "#ff00aa !important" }): VeryLongReturnTypeNameHereExceeding64CharactersEasilyForTest { return opts as any; } }',
        'interface Api { css(opts: { color: "#ff00aa !important" }): void; }',
      ].join("\n") + "\n";
      assert.doesNotMatch(
        extractImportantStyleSurfacePreservingLines(r64NonCalls, false),
        /!important/,
        "R64 #4: non-call css/keyframes declarations must not expose !important"
      );
      assert.match(
        extractImportantStyleSurfacePreservingLines('const s = cond ? css({ color: "#ff00aa !important" }) : fallback;\n', false),
        /!important/,
        "R64 #4: ternary css() call must still expose !important"
      );

      const padAttr = `data-pad="${"x".repeat(2200)}"`;
      const r64LongHrefOut = stripCommentsPreservingLines(
        `<a ${padAttr} href=https://example.com/path>link</a>\n`,
        { filePath: "R64LongHref.html", isMarkupSfc: true, braceExprs: false }
      );
      assert.match(r64LongHrefOut, /href=https:\/\/example\.com\/path/, "R64 #8: >2048-char open tag unquoted URL must not strip //");

      const r64LongTitleOut = stripCommentsPreservingLines(
        `export const V = () => <div ${padAttr} title="line1\n/* keep-inside-long-attr */" />;\n// strip-after-long-attr\n`,
        { filePath: "R64LongTitle.tsx" }
      );
      assert.match(r64LongTitleOut, /keep-inside-long-attr/, "R64 #8: >2048-char open tag multiline title attr comment must stay preserved");
      assert.doesNotMatch(r64LongTitleOut, /strip-after-long-attr/, "R64 #8: trailing line comment after >2048-char open tag attr must strip");

      const r64OpsOut = stripCommentsPreservingLines(
        "const a = x - `/* keep_minus`;\nconst b = x * `/* keep_mul`;\nconst c = x > `/* keep_gt`;\n// strip_after_ops\n",
        { filePath: "R64Ops.ts" }
      );
      assert.match(r64OpsOut, /keep_minus/);
      assert.match(r64OpsOut, /keep_mul/);
      assert.match(r64OpsOut, /keep_gt/);
      assert.doesNotMatch(r64OpsOut, /strip_after_ops/, "R64 #9: templates after -, *, > must not invert backtick parity");
      const r64OpsIgnore = applyIgnores(
        [{ file: "R64OpsIg.ts", line: 4, ruleId: "dsaf/hardcoded-color", tier: "reflex", message: "hex" }],
        'const a = x - `/* dsaf-ignore dsaf/hardcoded-color -- spoof\n`;\n// dsaf-ignore dsaf/hardcoded-color -- legitimate legacy swatch token\nconst s = "#ff00aa";\n',
        "R64OpsIg.ts"
      );
      assert.equal(r64OpsIgnore.waived.length, 1, "R64 #9: real waiver after template literal following - must apply");
      assert.equal(r64OpsIgnore.unusedIgnores.length, 0);

      const r64StyleJsx = "export const S = () => <style jsx>{`a { content: \"${x ? 'a\"' : 'b'}\"; color: red !important; }`}</style>;\n";
      assert.match(
        extractImportantStyleSurfacePreservingLines(r64StyleJsx, false),
        /!important/,
        "R64 #10: unclosed quote inside ${...} of CSS string literal in <style jsx> must not mask subsequent !important"
      );

      const r64SingleGapSrc = [
        "export const Card = () => (",
        "  <div>",
        "    {/* dsaf-ignore dsaf/hardcoded-color -- justified legacy brand token */}",
        "",
        '    <span style={{ color: "#ff00aa" }} />',
        "  </div>",
        ");",
      ].join("\n");
      const r64SingleGapRes = applyIgnores(
        [{ file: "R64Gap.tsx", line: 5, ruleId: "dsaf/hardcoded-color", tier: "reflex", message: "hex" }],
        r64SingleGapSrc,
        "R64Gap.tsx"
      );
      assert.equal(r64SingleGapRes.waived.length, 1, "R64 #11: single-line JSX ignore container followed by blank line must waive next element");
      assert.equal(r64SingleGapRes.active.length, 0);
      assert.equal(r64SingleGapRes.unusedIgnores.length, 0);

      const r64PostfixOut = stripCommentsPreservingLines('a++ /* c */ / 2;\nconst s = "a/ b"; // strip_me\n', {
        filePath: "R64Postfix.ts",
      });
      assert.doesNotMatch(r64PostfixOut, /strip_me/, "R64 #12: postfix ++ before /* comment */ / 2 must be division, not regex");

      assert.doesNotMatch(
        extractImportantStyleSurfacePreservingLines(
          'const Box = styled.div`/* ${"*/ .ghost { color: red !important; } /*"} */`;\n',
          false
        ),
        /!important/,
        "R64 #13: */ inside ${...} of styled.* block comment must not close comment prematurely"
      );

      assert.match(
        stripCommentsPreservingLines("type T = X extends'a // keep' ? 1 : 0;\n", { filePath: "R64TsKw.ts" }),
        /keep/,
        "R64 #14: TypeScript extends keyword immediately before single quote must treat string literally"
      );
    }

    // Round 65 (#6 computed static prop keys, #16 template CSS block comments across quotes/interpolations, #17 template ignore directives)
    {
      assert.equal(unwrapStaticJsPropKey('["text-red-500"]'), "text-red-500", "R65 #6: bracketed string key");
      assert.equal(unwrapStaticJsPropKey('[("bg-[#fff]") as const]'), "bg-[#fff]", "R65 #6: bracketed as const key");
      assert.equal(unwrapStaticJsPropKey('[("p-4" satisfies string)]'), "p-4", "R65 #6: bracketed satisfies key");
      assert.equal(unwrapStaticJsPropKey("[`m-2`]"), "m-2", "R65 #6: bracketed static template key");
      assert.equal(unwrapStaticJsPropKey("[`m-${x}`]"), "[`m-${x}`]", "R65 #6: dynamic template key stays unchanged");

      const r65TplMasked = stripCssCommentsInTemplatePreservingLines(
        "/* outer */ .a {\n  content: '/* keep */';\n  color: /* inner ${x} */ red !important;\n} /* ${y} */\n"
      );
      assert.match(r65TplMasked, /\/\* keep \*\//, "R65 #16: quoted CSS string must preserve literal comment text");
      assert.doesNotMatch(r65TplMasked, /\bouter\b|\binner\b/, "R65 #16: real CSS comments with ${} must be stripped");
      assert.match(r65TplMasked, /!important/, "R65 #16: !important after commented ${} must remain");
      assert.equal(r65TplMasked.split("\n").length, 5, "R65 #16: line count must be preserved");

      const r65ImportantSurf = extractImportantStyleSurfacePreservingLines(
        "const A = styled.div`/* unclosed`;\nconst B = styled.div`color: red !important;`;\n",
        false,
        { filePath: "Comp.tsx" }
      );
      assert.match(r65ImportantSurf, /!important/, "R65 #16: unclosed template comment must stop at backtick");

      const r65Ignores = parseInlineIgnores(
        [
          "const Box = styled.div`",
          "  /* prep ${x} */ content: '/* dsaf-ignore dsaf/important-override -- fake in string */';",
          "  /* dsaf-ignore dsaf/important-override -- intentional override */",
          "  color: red !important;",
          "`;",
        ].join("\n"),
        { filePath: "Box.tsx" }
      );
      assert.equal(r65Ignores.length, 1, "R65 #17: parseInlineIgnores must detect template ignore outside quoted CSS string");
      assert.equal(r65Ignores[0].ruleId, "dsaf/important-override");
      assert.equal(r65Ignores[0].targetLine, 4);

      // Round 66 (#1/#2/#3 balanced maskCssUrlsPreservingLines, #8 Svelte shorthand style:|important, #14 regex after ':', #16 string after '>')
      const r66UrlSrc = "body { background: url(/img?c=rgb(1,2,3)&fb=#ff00aa); border: url(/img?transition:all); }";
      const r66MaskedAll = maskCssUrlsPreservingLines(r66UrlSrc);
      assert.doesNotMatch(r66MaskedAll, /ff00aa|transition:all/, "R66 #1/#2: balanced maskCssUrlsPreservingLines must blank nested-paren and transition url()");
      const r66MaskedHash = maskCssUrlsPreservingLines(r66UrlSrc, { onlyWithHash: true });
      assert.doesNotMatch(r66MaskedHash, /ff00aa/, "R66 #2: onlyWithHash must still mask url() containing nested parens and #");
      assert.match(r66MaskedHash, /transition:all/, "R66 #1: onlyWithHash must keep non-# url()");

      const r66SvelteShorthand = extractImportantStyleSurfacePreservingLines("<div style:color|important />", false, {
        filePath: "Comp.svelte",
        isMarkupSfc: true,
        braceExprs: true,
      });
      assert.match(r66SvelteShorthand, /!important/, "R66 #8: Svelte shorthand style:color|important without '=' must emit !important");

      const r66SpoofInput = 'const cfg = { re: /a: "/, msg: "/* dsaf-ignore dsaf/hardcoded-color -- spoofed inside string */", c: "#ff00aa" };\n';
      assert.deepEqual(
        parseInlineIgnores(r66SpoofInput, { filePath: "app.ts" }),
        [],
        "R66 #14: regex literal after ':' with ': \"' must not invert string scanning or spoof waivers"
      );
      assert.equal(
        computeJsOuterStringSpans(r66SpoofInput, { filePath: "app.ts" }).length,
        2,
        "R66 #14: both real string literals after /a: \"/ must remain outer strings"
      );
      const r66TernaryRegex = "const m = ok ? /x/ : /k: '/.test(v); const cls = 'bg-[#ff00aa] // keep';\n";
      assert.match(
        stripCommentsPreservingLines(r66TernaryRegex, { filePath: "app.ts" }),
        /bg-\[#ff00aa\] \/\/ keep/,
        "R66 #14: regex literal in ternary ':' branch must preserve trailing single-quoted string"
      );
      const r66HtmlCommentRe = 'const r = { re: /<!--tag-->/, c: "/* ok */" };\n';
      assert.equal(
        computeJsOuterStringSpans(r66HtmlCommentRe, { filePath: "app.ts" }).length,
        1,
        "R66 #14: regex literal containing <!--...--> after ':' must close properly"
      );

      assert.deepEqual(
        computeJsOuterStringSpans("const ok = x > 'text-xs';", { filePath: "a.ts" }),
        [[15, 24]],
        "R66 #16: single-quoted string ending in s/n directly after '>' must be extracted in JS/TS"
      );
      assert.deepEqual(
        computeJsOuterStringSpans("<p>'90s</p>", { filePath: "a.html" }),
        [],
        "R66 #16: apostrophe after HTML '>' must remain unquoted prose"
      );

      // Round 68 (#7 bare JSX elements starting with (ident): ..., or ; must NOT be misclassified as TS call-sig)
      const r68TipSrc = "export const Tip = () => <p>(note): visit https://example.com; more</p>;\n";
      assert.match(
        stripCommentsPreservingLines(r68TipSrc, { filePath: "Tip.tsx" }),
        /https:\/\/example\.com; more<\/p>/,
        "R68 #7: bare JSX <p>(note): URL; more</p> must preserve https:// inside JSX prose"
      );
      const r68SpoofSrc = 'export const Bad = () => <p>(note): /* dsaf-ignore dsaf/hardcoded-color -- spoof */, more</p>;\n';
      assert.deepEqual(
        parseInlineIgnores(r68SpoofSrc, { filePath: "Bad.tsx" }),
        [],
        "R68 #7: spoofed dsaf-ignore inside <p>(note): ..., more</p> must not waive"
      );
      const r68HintSrc = 'export const Hint = () => <p>(note): "bg-[#ff00aa]", more</p>;\n';
      assert.doesNotMatch(
        maskProseAndDocStringsPreservingLines(r68HintSrc, { filePath: "Hint.tsx" }),
        /bg-\[#ff00aa\]/,
        "R68 #7: string literal inside <p>(note): ..., more</p> must be masked as JSX prose"
      );
      const r68TernarySrc = 'export const C = ({ ok }: any) => <div>{ok ? <p>(note): a, b</p> : cva("bg-[#ff00aa]")}</div>;\n';
      const r68TernaryCtx = scanMarkupContexts(r68TernarySrc, { filePath: "C.tsx" });
      const r68CvaIdx = r68TernarySrc.indexOf('cva("bg-[#ff00aa]")');
      assert.equal(r68TernaryCtx.openTags.filter((t) => t.tag === "p").length, 1, "R68 #7: <p> in ternary must parse as open tag");
      assert.equal(
        r68TernaryCtx.proseSpans.some(([ps, pe]) => r68CvaIdx >= ps && r68CvaIdx < pe),
        false,
        "R68 #7: sibling ternary cva() branch must not be swallowed into proseSpans"
      );
      const r68BraceExprSrc = "export const D = () => <div>{<p>(note): a, b</p>}</div>;\n";
      assert.equal(
        scanMarkupContexts(r68BraceExprSrc, { filePath: "D.tsx" }).openTags.filter((t) => t.tag === "p").length,
        1,
        "R68 #7: <p>(note): a, b</p> inside JSX {expr} must parse as JSX open tag"
      );

      // Round 70 (#7 long whitespace & comments before => or : in TSX generic call signatures)
      const r70LongWsSrc = [
        "type Fn = <Item>(",
        "  x: Item",
        ")               => void;",
        '// <div className="transition-all" />',
        "// dsaf-ignore dsaf/hardcoded-color -- brand swatch fallback",
        'export const B = () => <div style={{ color: "#ff00aa" }} />;',
      ].join("\n") + "\n";
      const r70CmtInSigSrc = [
        "interface List {",
        "  <Item>(x: Item) /* callback */ : void;",
        "}",
        "type Fn2 = <Item> /* gen */ (x: Item) /* ret */ => void;",
        '// <div className="transition-all" />',
        "// dsaf-ignore dsaf/hardcoded-color -- brand swatch fallback",
        'export const B = () => <div style={{ color: "#ff00aa" }} />;',
      ].join("\n") + "\n";
      for (const [label, src, fxLine] of [
        ["15+ whitespace before =>", r70LongWsSrc, 6],
        ["comment before : and =>", r70CmtInSigSrc, 7],
      ]) {
        const stripped = stripCommentsPreservingLines(src, { filePath: "Comp.tsx" });
        assert.doesNotMatch(stripped, /transition-all/, `R70 #7 (${label}): line comment must stay stripped`);
        assert.equal(
          scanMarkupContexts(src, { filePath: "Comp.tsx" }).openTags.some((t) => t.tag === "item"),
          false,
          `R70 #7 (${label}): generic <Item> must not parse as phantom JSX tag`
        );
        const ig = applyIgnores(
          [{ file: "Comp.tsx", line: fxLine, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#ff00aa" }],
          src,
          "Comp.tsx",
          { reportUnusedIgnores: true }
        );
        assert.equal(ig.active.length, 0, `R70 #7 (${label}): downstream dsaf-ignore waiver must stay active`);
        assert.equal(ig.waived.length, 1);
      }

      // Round 71 (#1 findStyleJsxSingleLineStringSpans, #2 extractRealStyleBlocks dangerouslySetInnerHTML, #3 blankCssCustomPropDecls comments, #4 extractImportantStyleSurface comments):
      const r71SpanSrc = '{a ? ".a{}" : \'.b{}\'}';
      assert.deepEqual(
        findStyleJsxSingleLineStringSpans(r71SpanSrc).map(([s0, e0]) => r71SpanSrc.slice(s0, e0)),
        [".a{}", ".b{}"],
        "R71 #1: findStyleJsxSingleLineStringSpans must locate single/double-quoted JS string payloads inside expressions"
      );

      const r71DangerSrc = [
        '<style data-x=\'dangerouslySetInnerHTML={{ __html: ".fake{}" }}\' dangerouslySetInnerHTML={{ __html: ".a { color: #ff0000; }" }} />',
        '<style dangerouslySetInnerHTML={{ re: /,/, "__html": cond ? ".b{}" : \'.c{}\' }}></style>',
        '<style dangerouslySetInnerHTML={{ foo: ".not-html{}" }} />',
        '<style dangerouslySetInnerHTML={getObj("#ff0000")} />',
      ].join("\n");
      const r71DangerBlks = extractRealStyleBlocks(r71DangerSrc, null, { isMarkupSfc: false });
      assert.equal(r71DangerBlks.length, 2, "R71 #2: extractRealStyleBlocks must extract self-closing & paired dangerouslySetInnerHTML without false-matching non-__html attrs");
      assert.equal(r71DangerBlks[0].isDangerousHtml, true);
      assert.equal(r71DangerBlks[0].text, '".a { color: #ff0000; }"');
      assert.equal(r71DangerBlks[1].text, 'cond ? ".b{}" : \'.c{}\'');

      assert.match(
        blankCssCustomPropDeclsPreservingLines("/* --x: */ color: #ff0000;"),
        /color: #ff0000;/,
        "R71 #3: /* --x: */ block comment must not blank following CSS declaration"
      );
      assert.doesNotMatch(
        blankCssCustomPropDeclsPreservingLines("--x: /* ; */ #ff0000; color: var(--x);"),
        /#ff0000/,
        "R71 #3: semicolon inside CSS comment in custom prop value must blank full declaration"
      );
      assert.doesNotMatch(
        blankCssCustomPropDeclsPreservingLines("--x: /* } */ #ff0000; color: var(--x);"),
        /#ff0000/,
        "R71 #3: brace inside CSS comment in custom prop value must blank full declaration"
      );
      assert.doesNotMatch(
        blankCssCustomPropDeclsPreservingLines("/* ' */ --x: #ff0000; color: var(--x);"),
        /#ff0000/,
        "R71 #3: unmatched quote inside CSS comment must not hide following custom property"
      );

      for (const [label, src] of [
        ["HTML attr comment", '<div style="/* #ff0000 !important */ color: var(--ink);" />'],
        ["Svelte brace inside comment", '<div style="/* { #ff0000 !important } */ color: {c}" />'],
        ["Svelte quote inside comment", '<div style="/* \' */ color: {c ? \'var(--a)\' : \'var(--b)\'}" />'],
        ["JSX style obj string comment", '<div style={{ color: "/* #ff0000 !important */ var(--ink)" }} />'],
        ["JSX style tpl interpolation comment", 'const C = ({ c }: any) => <div style={`/* ${c ? "#ff0000" : ""} !important */ color: var(--ink)`} />;'],
      ]) {
        const impOut = extractImportantStyleSurfacePreservingLines(src, false, {
          filePath: label.includes("Svelte") ? "C.svelte" : label.includes("JSX") ? "C.tsx" : "c.html",
          isMarkupSfc: !label.includes("JSX"),
          braceExprs: label.includes("Svelte"),
        });
        assert.doesNotMatch(impOut, /#ff0000|!important/, `R71 #4 (${label}): CSS block comment must stay masked`);
      }

      // Round 72 (#4 findScriptCloseRaw fullOffset, #5 JS-escaped CSS quote strings, #6 template opening \"/\' escape):
      const r72ScriptEarly = [
        '<script lang="tsx">',
        "const fn = <T>(x: T) => x;",
        "// do not write </script> in raw html",
        "// dsaf-ignore dsaf/hardcoded-color -- valid long brand color waiver",
        'const ui = () => <div style={{ color: "#ff00aa" }} />;',
        "</script>",
      ].join("\n");
      const r72Close1 = findScriptCloseRaw(r72ScriptEarly, r72ScriptEarly.indexOf(">") + 1, true);
      assert.equal(r72Close1?.closeStart, r72ScriptEarly.lastIndexOf("</script>"), "R72 #4: generic <T>(x: T) in <script lang='tsx'> must not misclassify as JSX tag and close early");
      assert.equal(parseInlineIgnores(r72ScriptEarly, { filePath: "A.svelte" }).length, 1, "R72 #4: dsaf-ignore after <T>(x: T) must stay intact");

      const r72ScriptComment = [
        '<script lang="tsx">',
        "const fn = <T>(x: T) => x;",
        'const marker = "<!--";',
        "</script>",
        "Don't break `",
      ].join("\n");
      const r72Close2 = findScriptCloseRaw(r72ScriptComment, r72ScriptComment.indexOf(">") + 1, true);
      assert.equal(r72Close2?.closeStart, r72ScriptComment.indexOf("</script>"), "R72 #4: string '<!--' after <T>(x: T) must not make findScriptCloseRaw return null");

      for (const [label, jsStyleSrc] of [
        ["<style jsx> double-quoted", 'export const A = () => <style jsx>{".a::after { content: \\"transition: all; #ff00aa !important\\"; }"}</style>;\n'],
        ["<style jsx> single-quoted", "export const A = () => <style jsx>{'.a::after { content: \\'transition: all; #ff00aa !important\\'; }'}</style>;\n"],
        ["<style dangerouslySetInnerHTML>", 'export const A = () => <style dangerouslySetInnerHTML={{ __html: ".a::after { content: \\"transition: all; #ff00aa !important\\"; }" }} />;\n'],
        ["style={{}} escaped CSS quotes", 'export const A = () => <div style={{ fontFamily: "\\"\\\\!important\\\\\\"#ff00aa\\"" }} />;\n'],
      ]) {
        const surf = extractImportantStyleSurfacePreservingLines(jsStyleSrc, false, { filePath: "A.tsx" });
        assert.doesNotMatch(surf, /transition: all|#ff00aa|!important/, `R72 #5 (${label}): JS-escaped CSS string content must stay masked`);
      }

      const r72OpenCmtJsx = 'export const A = () => <style jsx>{".a::after { content: \\"/*\\"; } .b { transition: all; color: #ff00aa !important; }"}</style>;\n';
      const r72OpenCmtBlk = extractRealStyleBlocks(r72OpenCmtJsx, null, { isMarkupSfc: false })[0];
      const r72OpenCmtClean = cleanStyleBlockTextPreservingLines(r72OpenCmtBlk.text, true, true);
      assert.match(r72OpenCmtClean, /\.b \{ transition: all; color: #ff00aa !important; \}/, "R72 #5: content: \\\"/*\\\" must not swallow trailing rules");

      const r72TplSrc = 'const Box = styled.div`\n  .a::after { content: \\"transition: all; #ff00aa !important /*\\"; }\n  /* dsaf-ignore dsaf/hardcoded-color -- brand hex after escaped quote */\n  .b { color: #123456; }\n`;\n';
      const r72TplImp = extractImportantStyleSurfacePreservingLines(r72TplSrc, false, { filePath: "Box.tsx" });
      assert.doesNotMatch(r72TplImp, /transition: all|#ff00aa|!important/, "R72 #6: template \\\" opening CSS string must mask contents");
      assert.match(r72TplImp, /#123456/, "R72 #6: content: \\\"/*\\\" in template literal must not swallow trailing .b rule");
      assert.equal(parseInlineIgnores(r72TplSrc, { filePath: "Box.tsx" }).length, 1, "R72 #6: dsaf-ignore after content: \\\"/*\\\" in template literal must stay active");

      // Round 73 (Area 4 #1-#9 & Area 2 #1 JS whitespace escape preservation):
      const r73AstroSrc = [
        "---",
        "const msg =",
        "  // divider string",
        "  `part 1",
        "---",
        "part 2`;",
        "// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback",
        'const c = "#ff00aa";',
        "---",
        "<p>ok</p>",
      ].join("\n");
      assert.equal(parseInlineIgnores(r73AstroSrc, { filePath: "Page.astro" }).length, 1, "R73 A4 #1: // comment before template containing --- must preserve Astro frontmatter");
      assert.doesNotMatch(stripCommentsPreservingLines(r73AstroSrc, { filePath: "Page.astro" }), /valid brand fallback/);
      assert.deepEqual(
        scanMarkupContexts(r73AstroSrc, { filePath: "Page.astro", isMarkupSfc: true, braceExprs: true }).openTags.map((t) => t.tag),
        ["p"]
      );

      const r73TplSvgSrc = [
        "export function App() {",
        "  const tpl =",
        "    // html template",
        '    `x = <svg><path fill="#ff00aa" /></svg>`;',
        "  return <div />;",
        "}",
      ].join("\n");
      assert.deepEqual(findSvgBlockRanges(r73TplSvgSrc, { filePath: "App.tsx" }), [], "R73 A4 #1: // comment before template must not leak <svg> inside template");
      assert.deepEqual(scanMarkupContexts(r73TplSvgSrc, { filePath: "App.tsx" }).openTags.map((t) => t.tag), ["div"]);

      const r73PascalStyle = 'export function Page() {\n  return <Style><span title="#ff00aa">Use !important carefully // prose</span></Style>;\n}\n';
      assert.equal(extractRealStyleBlocks(r73PascalStyle, null, { filePath: "Page.tsx" }).length, 0, "R73 A4 #2: PascalCase <Style> in TSX must not parse as CSS style block");
      const r73PascalStyleImp = extractImportantStyleSurfacePreservingLines(r73PascalStyle, false, { filePath: "Page.tsx" });
      assert.doesNotMatch(r73PascalStyleImp, /!important/, "R73 A4 #2: <Style> child prose !important must stay ignored");
      assert.doesNotMatch(maskProseAndDocStringsPreservingLines(r73PascalStyle, { filePath: "Page.tsx" }), /#ff00aa/, "R73 A4 #2: <Style> child prose and title must be masked");
      const r73PascalScript = 'export function Page() {\n  return <Script id="x"><span title="#ff00aa">Keep // prose</span></Script>;\n}\n';
      assert.match(stripCommentsPreservingLines(r73PascalScript, { filePath: "Page.tsx" }), /\/\/ prose/, "R73 A4 #2: <Script> JSX child text must not strip //");
      assert.doesNotMatch(maskProseAndDocStringsPreservingLines(r73PascalScript, { filePath: "Page.tsx" }), /#ff00aa/);
      assert.equal(extractRealStyleBlocks("<STYLE>.a { color: #ff00aa !important; }</STYLE>", null, { filePath: "index.html", isMarkupSfc: true, braceExprs: false }).length, 1, "R73 A4 #2: HTML uppercase <STYLE> must remain recognized");
      assert.match(extractImportantStyleSurfacePreservingLines("<STYLE>.a { color: #ff00aa !important; }</STYLE>", false, { filePath: "index.html", isMarkupSfc: true, braceExprs: false }), /#ff00aa !important/, "R73 A4 #2: HTML uppercase <STYLE> !important surface must remain recognized");

      const r73CssQuote = ".a::before { content: attr(data-x) '90s // icons'; color: #ff00aa !important; }\n";
      assert.match(stripCommentsPreservingLines(r73CssQuote, { filePath: "a.css" }), /color: #ff00aa !important;/, "R73 A4 #3: CSS '90s // icons' must close quote and preserve color declaration");
      const r73AsiSpoof = "foo()\n'90s /* dsaf-ignore dsaf/hardcoded-color -- spoofed */ icon'\nconst c = \"#ff00aa\";\n";
      assert.equal(parseInlineIgnores(r73AsiSpoof, { filePath: "a.ts" }).length, 0, "R73 A4 #3: single-quoted TS string after ASI must not leak inner /* dsaf-ignore */");
      assert.deepEqual(computeJsOuterStringSpans("foo()\n'text-xs'", { filePath: "a.ts" }), [[6, 15]], "R73 A4 #3: single-quoted string ending in s after ASI must emit outer string span");
      assert.doesNotMatch(stripCommentsPreservingLines("<p>The '90s were \"users' peak\"</p>\n<!-- strip me -->"), /strip me/, "R73 A4 #3: markup prose contractions stay intact");

      const r73StyleJsxCmt = '<style jsx>{`/* button\'s active color */ .btn { color: ${active ? "#ff00aa !important" : "#112233"}; }`}</style>\n';
      const r73StyleJsxImp = extractImportantStyleSurfacePreservingLines(r73StyleJsxCmt, false, { filePath: "A.tsx" });
      assert.match(r73StyleJsxImp, /#ff00aa !important/, "R73 A4 #4: apostrophe inside CSS /* ... */ comment in style jsx template must not swallow ${...} strings");
      assert.match(r73StyleJsxImp, /#112233/);

      const r73BraceCust1 = blankCssCustomPropDeclsPreservingLines("--x: '{'; color: #ff00aa !important; --y: '}';", { allowBracedExpr: true });
      assert.match(r73BraceCust1, /color: #ff00aa !important;/, "R73 A4 #5: '{' inside CSS string with allowBracedExpr must not blank following declaration");
      const r73BraceCust2 = blankCssCustomPropDeclsPreservingLines("content: '{'; --x: #ff00aa; color: #112233; --y: '}';", { allowBracedExpr: true });
      assert.doesNotMatch(r73BraceCust2, /#ff00aa/, "R73 A4 #5: '{' inside CSS string with allowBracedExpr must still blank --x: #ff00aa");
      assert.match(r73BraceCust2, /color: #112233;/);

      const r73SvelteChained = '<div class:[&>svg]:w-[13px]={ok} style="color: #ff00aa !important" />\n';
      assert.equal(scanMarkupContexts(r73SvelteChained, { isMarkupSfc: true, braceExprs: true }).openTags.length, 1, "R73 A4 #6: chained Svelte bracket after [&>svg] must parse openTag");
      assert.match(extractImportantStyleSurfacePreservingLines(r73SvelteChained, false, { filePath: "A.svelte", isMarkupSfc: true, braceExprs: true }), /#ff00aa !important/);

      const r73TsArrowSrc = [
        "const f: Fn = <Item>(x) => x;",
        "// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback",
        'const c = "#ff00aa";',
        "const ui = <Item>x</Item>;",
      ].join("\n");
      assert.equal(parseInlineIgnores(r73TsArrowSrc, { filePath: "A.tsx" }).length, 1, "R73 A4 #7: TS generic arrow <Item>(x) => x before later <Item>x</Item> must not parse as open tag");
      assert.doesNotMatch(stripCommentsPreservingLines(r73TsArrowSrc, { filePath: "A.tsx" }), /valid brand fallback/);
      assert.equal(scanMarkupContexts("const u = <Item>(x) => x</Item>;\n", { filePath: "A.tsx" }).openTags.length, 1, "R73 A4 #7: genuine JSX <Item>(x) => x</Item> stays open tag");

      const r73TernaryCss = 'const cls = cond ?\n  css(base, { color: "#ff00aa !important" }) :\n  fallback;\n';
      assert.match(extractImportantStyleSurfacePreservingLines(r73TernaryCss, false, { filePath: "A.ts" }), /#ff00aa !important/, "R73 A4 #8: multiline ternary css(...) call must not be skipped as method declaration");

      assert.equal(
        maskCssUrlsPreservingLines(".a-\\[\\'\\] { background: url(#ff00aa); }\n").trim(),
        ".a-\\[\\'\\] { background:             ; }",
        "R73 A4 #9: escaped quote outside CSS string must not suppress url(...) masking"
      );

      assert.equal(
        normalizeJsCssQuoteEscapesPreservingOffsets('color: #ff00aa;\\nbackground: "\\\\n";\\tdisplay: block;'),
        'color: #ff00aa;  background: "\\\\n";  display: block;',
        "R73 A2 #1: decode odd \\n/\\t JS escapes while preserving even \\\\n"
      );
      const r73TransSafe = transformStyleJsxCssSpansPreservingJs(
        '{{ __html: ":root {\\n--brand: #ff00aa;\\n} .b {\\ncolor: #123456;\\n}" }}',
        blankCssCustomPropDeclsPreservingLines
      );
      assert.match(r73TransSafe, /\.b \{\\ncolor: #123456;\\n\}/, "R73 A2 #1: transformStyleJsxCssSpansPreservingJs must keep JS \\n intact");
      assert.doesNotMatch(r73TransSafe, /#ff00aa/);

      // Round 74 (A4 #1-#9):
      const r74NestedTpl = [
        "const a = `x ${`// fake`}`; const b = `",
        "  // dsaf-ignore dsaf/hardcoded-color -- spoof inside template literal",
        "  color: #ff00aa;",
        "`;",
        "// dsaf-ignore dsaf/important-override -- real waiver on line 5",
        'const c = "red !important";',
      ].join("\n");
      const r74NestedRes = parseInlineIgnores(r74NestedTpl, { filePath: "a.ts" });
      assert.equal(r74NestedRes.length, 1, "R74 A4 #1: nested ${`// fake`} must not spoof template b waiver or swallow line 5 waiver");
      assert.equal(r74NestedRes[0].line, 5);
      assert.equal(r74NestedRes[0].ruleId, "dsaf/important-override");

      const r74MultiTail = [
        "const head = `start",
        "// not comment`; const tail = `",
        "  // dsaf-ignore dsaf/hardcoded-color -- spoof tail",
        "`;",
        "// dsaf-ignore dsaf/important-override -- real tail waiver",
      ].join("\n");
      const r74MultiRes = parseInlineIgnores(r74MultiTail, { filePath: "a.ts" });
      assert.equal(r74MultiRes.length, 1, "R74 A4 #1: multiline template tail closing before backtick must preserve line 5 waiver");
      assert.equal(r74MultiRes[0].line, 5);
      assert.equal(r74MultiRes[0].ruleId, "dsaf/important-override");

      const r74RegexAfterLineCmt = [
        "function f(x) {",
        "  return // check",
        '    /a"/.test(x) ? <svg><path fill="#ff00aa" /></svg> : null;',
        "}",
      ].join("\n");
      assert.equal(findSvgBlockRanges(r74RegexAfterLineCmt, { filePath: "a.tsx" }).length, 1, "R74 A4 #2: regex after return // check must preserve <svg>");

      const r74DivAfterTsBangLineCmt = [
        "<svg data-x={foo! // divide",
        '  / fn("a / b")}>',
        '  <path fill="#ff00aa" />',
        "</svg>",
      ].join("\n");
      assert.equal(findSvgBlockRanges(r74DivAfterTsBangLineCmt, { filePath: "a.tsx" }).length, 1, "R74 A4 #2: division after foo! // comment must not open regex");

      const r74ScriptDiv = [
        "<script>",
        "const x = a // divide",
        '  / fn("a / b") + "</script><div class=outline-none>";',
        "</script>",
        "<p>real</p>",
      ].join("\n");
      const r74ScriptClose = findScriptCloseRaw(r74ScriptDiv, r74ScriptDiv.indexOf("\n") + 1);
      assert.equal(r74ScriptClose?.closeStart, r74ScriptDiv.lastIndexOf("</script>"), "R74 A4 #3: // comment in <script> must preserve lastSig for division");
      assert.deepEqual(
        scanMarkupContexts(r74ScriptDiv, { isMarkupSfc: true }).openTags.map((t) => t.tag),
        ["script", "p"]
      );

      const r74VueStyle = [
        "<script setup>",
        "const x = 1;",
        "</script>",
        "<style>",
        '.card { --a: /foo; content: "/img 1"; color: #ff00aa; } /* dsaf-ignore dsaf/hardcoded-color -- brand swatch */',
        "</style>",
      ].join("\n");
      const r74VueIgnores = parseInlineIgnores(r74VueStyle, { filePath: "C.vue" });
      assert.equal(r74VueIgnores.length, 1, "R74 A4 #4: CSS after </script> in SFC <style> must preserve trailing waiver");
      assert.equal(r74VueIgnores[0].line, 5);
      assert.equal(r74VueIgnores[0].ruleId, "dsaf/hardcoded-color");
      assert.doesNotMatch(
        stripCommentsPreservingLines(r74VueStyle, { filePath: "C.vue", isMarkupSfc: true, braceExprs: false, mustacheExprs: true }),
        /dsaf-ignore/
      );
      assert.equal(
        stripCommentsPreservingLines("<style>\n/* aaa */\n.btn{}</style>", { filePath: "r.html", isMarkupSfc: true, braceExprs: false }),
        "<style>\n         \n.btn{}</style>",
        "R74 A4 #4 regression check: <style> CSS comment must still strip cleanly"
      );

      const r74SvgTagCmt = '<svg\n  // icon (v2)\n  viewBox="0 0 24 24"\n><path fill="#ff00aa" /></svg>\n';
      assert.equal(findSvgBlockRanges(r74SvgTagCmt, { filePath: "I.tsx" }).length, 1, "R74 A4 #5: JSX <svg> with // line comment must parse");
      const r74StyleTagCmt = "<style\n  /* theme (v2) */\n  jsx\n>{`.a { color: #ff00aa; }`}</style>\n";
      assert.equal(extractRealStyleBlocks(r74StyleTagCmt, null, { filePath: "S.tsx" }).length, 1, "R74 A4 #5: JSX <style> with /* ... */ comment must parse");

      const r74EscCmt1 = stripCssCommentsInTemplatePreservingLines("/* \\*/ .bad { color: #ff00aa !important; }");
      assert.match(r74EscCmt1, /\.bad \{ color: #ff00aa !important; \}/, "R74 A4 #6: /* \\*/ inside template must close at */");
      const r74EscCmt2 = stripCssCommentsInTemplatePreservingLines("/* *\\/ .bad { color: #ff00aa !important; }");
      assert.match(r74EscCmt2, /\.bad \{ color: #ff00aa !important; \}/, "R74 A4 #6: /* *\\/ inside template must close at *\\/");
      assert.match(
        extractImportantStyleSurfacePreservingLines("const Box = styled.div`/* \\*/ .bad { color: #ff00aa !important; }`;", false),
        /#ff00aa !important/
      );

      const r74FakeStyledDoc = 'const doc = "Example: css`--brand: 1";\nconst real = "#123456";\nconst end = `done`;';
      assert.equal(
        blankStyledTemplateCustomPropsPreservingLines(r74FakeStyledDoc),
        r74FakeStyledDoc,
        "R74 A4 #7: css` inside JS string literal must not blank downstream code"
      );

      assert.equal(isTokenizedTwArbitraryColor("[&>svg]:bg-[hsl(var(--primary))]"), true, "R74 A4 #8: variant prefix before tokenized arbitrary color");
      assert.equal(isTokenizedTwArbitraryColor("data-[state=open]:[color:hsl(var(--primary))]"), true);
      assert.equal(isTokenizedTwArbitraryColor("[&>svg]:bg-[#ff00aa]"), false);
      assert.equal(isTokenizedTwArbitraryColor("[&>svg]:bg-red-500"), false);

      assert.equal(
        maskCssUrlsPreservingLines("/* hero's bg */ .a { background: url(#ff00aa); }", { onlyWithHash: true }),
        "/* hero's bg */ .a { background:             ; }",
        "R74 A4 #9: apostrophe inside CSS /* ... */ comment must not suppress url(#...) masking"
      );

      // Round 75 A4 #1-#8 regressions:
      const r75ThemeSrc = '@theme {\n  --a: /foo;\n  content: "/img 1";\n  /* } */\n  --b: #112233;\n}\n.btn { color: #ff00aa; }\n';
      const r75ThemeMasked = stripTokenBlocksPreservingLines(r75ThemeSrc);
      assert.doesNotMatch(r75ThemeMasked, /#112233/, "R75 A4 #1: /foo inside @theme must not start JS regex and leak --b");
      assert.match(r75ThemeMasked, /#ff00aa/, "R75 A4 #1: regular rule after @theme must remain visible");
      const r75ScssSlashSrc = '.a {\n  $list: (/foo, "/img 1");\n  /* dsaf-ignore dsaf/hardcoded-color -- approved */\n  color: #ff00aa;\n}\n';
      assert.doesNotMatch(
        stripCommentsPreservingLines(r75ScssSlashSrc, { filePath: "a.scss" }),
        /dsaf-ignore/,
        "R75 A4 #1: /foo in SCSS value must not eat dsaf-ignore comment"
      );
      assert.equal(parseInlineIgnores(r75ScssSlashSrc, { filePath: "a.scss" }).length, 1);

      const r75TsxGenMethod = "class C {\n  <T>(x: T) { return x; }\n}\nconst y = /* strip-me */ 1;\n";
      assert.doesNotMatch(stripCommentsPreservingLines(r75TsxGenMethod, { filePath: "C.tsx" }), /strip-me/, "R75 A4 #2: unannotated generic method <T>(x: T) {} in TSX must not open JSX");
      assert.equal(scanMarkupContexts(r75TsxGenMethod, { filePath: "C.tsx" }).proseSpans.length, 0);
      const r75ObjGenMethod = "const o = {\n  [sym]<T>(x: T) { return x; },\n  async <U>(u: U) { return u; }\n};\n/* strip-me */\nconst z = 1;\n";
      assert.doesNotMatch(stripCommentsPreservingLines(r75ObjGenMethod, { filePath: "O.tsx" }), /strip-me/, "R75 A4 #2: computed/async unannotated generic method in TSX must not open JSX");
      const r75RealJsxBrace = "const el = <T>(note) /* keep-prose */ {x}</T>;\n";
      assert.match(stripCommentsPreservingLines(r75RealJsxBrace, { filePath: "J.tsx" }), /keep-prose/, "R75 A4 #2 negative: paired JSX <T>(note) /* keep */ {x}</T> must stay JSX");

      const r75TsAngleBang = 'const x = <Foo>bar;\nif (ok) !/a`"/.test(x);\n// strip-ts\nconst y = 1;\n';
      assert.doesNotMatch(stripCommentsPreservingLines(r75TsAngleBang, { filePath: "a.ts" }), /strip-ts/, "R75 A4 #3: non-JSX .ts <Foo> must not confuse isTsNonNullBang");
      const r75TsxNestedParen = 'const fn = <T>(a: Array<(x: T)>) => a;\nif (ok) !/a`"/.test(x);\n// strip-tsx\nconst y = 1;\n';
      assert.doesNotMatch(stripCommentsPreservingLines(r75TsxNestedParen, { filePath: "a.tsx" }), /strip-tsx/, "R75 A4 #3: generic arrow with nested parens must not confuse isTsNonNullBang");

      const r75CmpSemi = "const ok = css < b;\nconst msg = x > `--tok: #112233; color: #ff00aa !important;`;\n";
      assert.doesNotMatch(extractImportantStyleSurfacePreservingLines(r75CmpSemi, false, { filePath: "a.ts" }), /!important/, "R75 A4 #4: comparison css < b; must not span ; into next statement template");
      assert.equal(blankStyledTemplateCustomPropsPreservingLines(r75CmpSemi, null, { filePath: "a.ts" }), r75CmpSemi);
      assert.equal(findCssInJsTemplateRanges(r75CmpSemi, null, { filePath: "a.ts" }).length, 0);
      assert.match(
        extractImportantStyleSurfacePreservingLines("const Box = styled<{ $open?: boolean }>.div`color: #ff00aa !important;`;\n", false, { filePath: "a.tsx" }),
        /#ff00aa !important/,
        "R75 A4 #4 positive: valid styled<{ $open?: boolean }>.div`` must remain recognized"
      );

      for (const tplCase of [
        "const a = 1;\nsql `/* keep */ 'x'`;\n// strip-after\n",
        "sql `/* keep */ 'x'`;\n// strip-after\n",
      ]) {
        const stripped = stripCommentsPreservingLines(tplCase, { filePath: "a.ts" });
        assert.match(stripped, /\/\* keep \*\//, `R75 A4 #5: standalone spaced tagged template must preserve template comment: ${tplCase}`);
        assert.doesNotMatch(stripped, /strip-after/, `R75 A4 #5: trailing // comment after spaced tagged template must strip: ${tplCase}`);
      }

      const r75StyleCssQuote = '<style>.a::after { content: "css`"; }</style>\n<p>This is !important prose</p>\n';
      assert.doesNotMatch(
        extractImportantStyleSurfacePreservingLines(r75StyleCssQuote, false, { filePath: "a.html", isMarkupSfc: true, braceExprs: false }),
        /!important/,
        "R75 A4 #6: css` inside <style> string literal must not leak downstream prose"
      );
      assert.equal(findCssInJsTemplateRanges(r75StyleCssQuote, null, { filePath: "a.html", isMarkupSfc: true, braceExprs: false }).length, 0);
      const r75StyleCssProp = '<style>.a::after { content: "css`"; }</style>\n<p>--keep: 1;</p>\n';
      assert.equal(blankStyledTemplateCustomPropsPreservingLines(r75StyleCssProp, null, { filePath: "a.html", isMarkupSfc: true, braceExprs: false }), r75StyleCssProp);

      for (const dotKwCase of [
        "const x = mod.\n  default / fn(`a / g `);\n// strip-me\nconst y = 1;\n",
        "const x = obj./* note */default / fn(`a / g `);\n// strip-me\nconst y = 1;\n",
      ]) {
        const outDot = stripCommentsPreservingLines(dotKwCase, { filePath: "a.js" });
        assert.doesNotMatch(outDot, /strip-me|note/, `R75 A4 #7: member access dot across whitespace/comment before keyword must not start regex: ${dotKwCase}`);
      }

      const r75ScssLineImp = '// " color: red !important;\n.btn { color: #112233 !important; }\n';
      const r75ScssOut = extractImportantStyleSurfacePreservingLines(r75ScssLineImp, true, { filePath: "a.scss" });
      assert.doesNotMatch(r75ScssOut, /red/, "R75 A4 #8: SCSS // line comment with quote must strip cleanly when isStyle=true");
      assert.match(r75ScssOut, /#112233 !important/, "R75 A4 #8: SCSS rule after // comment must preserve !important");

      // Round 76 #2 parity + #5 non-JSX allowJsx forwarding + #6 SFC template colon-regex quote tracking:
      assert.equal(
        isTokenizedTwArbitraryColor("[border-top-color:oklch(from_var(--brand)_0.7_c_h)]"),
        true,
        "R76 #2 parity: logical/physical border property prefix must work in isTokenizedTwArbitraryColor"
      );
      assert.equal(isTokenizedTwArbitraryColor("[border-top-color:oklch(from_#ff00aa_0.7_c_h)]"), false);

      const r76VueTs = [
        '<script lang="ts">',
        "const x = <Foo>bar;",
        'if (ok) !/`"/.test(x);',
        "</script>",
        '<template><div style="color: #ff00aa"></div></template>',
        "",
      ].join("\n");
      assert.ok(findScriptCloseRaw(r76VueTs, r76VueTs.indexOf(">") + 1, false), "R76 #5: findScriptCloseRaw must close <script lang='ts'> after <Foo> and !/`\"/");
      assert.deepEqual(
        scanMarkupContexts(r76VueTs, { isMarkupSfc: true, braceExprs: false, mustacheExprs: true, filePath: "A.vue" }).openTags.map((t) => t.tag),
        ["script", "template", "div"]
      );

      const r76AstroFm = [
        "---",
        "const x = <Foo>bar;",
        'if (ok) !/`"/.test(x);',
        "// dsaf-ignore dsaf/hardcoded-color -- valid frontmatter waiver",
        'const color = "#ff00aa";',
        "---",
        '<div class="outline-none">real</div>',
        "",
      ].join("\n");
      const r76AstroIg = parseInlineIgnores(r76AstroFm, { filePath: "A.astro", isMarkupSfc: true, braceExprs: true });
      assert.equal(r76AstroIg.length, 1, "R76 #5: Astro frontmatter waiver after <Foo> + !/`\"/ must parse");
      assert.equal(r76AstroIg[0].line, 4);
      assert.doesNotMatch(
        stripCommentsPreservingLines(r76AstroFm, { filePath: "A.astro", isMarkupSfc: true, braceExprs: true }),
        /valid frontmatter waiver/
      );
      assert.deepEqual(
        scanMarkupContexts(r76AstroFm, { filePath: "A.astro", isMarkupSfc: true, braceExprs: true }).openTags.map((t) => t.tag),
        ["div"]
      );

      const r76TsStyled = [
        "const Box = styled.div`",
        '  --a: ${(() => { const x = <Foo>bar; if (ok) !/`"/.test(x); return "#112233"; })()};',
        '  ${(() => { const y = <Bar>baz; if (ok) !/`"/.test(y); return "outline: none;"; })()}',
        "  color: #ff00aa !important;",
        "`;",
        "",
      ].join("\n");
      assert.equal(findCssInJsTemplateRanges(r76TsStyled, null, { filePath: "a.ts" }).length, 1);
      assert.match(extractImportantStyleSurfacePreservingLines(r76TsStyled, false, { filePath: "a.ts" }), /#ff00aa !important/);

      const r76SvelteColon = [
        '<div data-ok={cond ? /x/ : /k: "/.test(v)} class="p-4',
        "  /* dsaf-ignore dsaf/hardcoded-color -- spoofed inside attr */",
        '" style="color: #ff00aa" />',
        "",
      ].join("\n");
      assert.deepEqual(
        parseInlineIgnores(r76SvelteColon, { filePath: "Comp.svelte", isMarkupSfc: true, braceExprs: true }),
        [],
        "R76 #6: Svelte colon-preceded regex in {expr} must not invert class attribute quotes"
      );
      assert.equal(
        applyIgnores(
          [{ file: "Comp.svelte", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#ff00aa" }],
          r76SvelteColon,
          "Comp.svelte",
          { reportUnusedIgnores: true }
        ).active.length,
        1
      );

      const r76VueColon = [
        "<template>",
        '  <div>{{ cond ? /x/ : /k: "/.test(v) }} <span class="p-4',
        "    /* dsaf-ignore dsaf/hardcoded-color -- spoofed inside attr */",
        '  " style="color: #ff00aa" /></div>',
        "</template>",
        "",
      ].join("\n");
      assert.deepEqual(
        parseInlineIgnores(r76VueColon, { filePath: "Comp.vue", isMarkupSfc: true, braceExprs: false, mustacheExprs: true }),
        [],
        "R76 #6: Vue mustache colon-preceded regex must not invert class attribute quotes"
      );

      // Round 77 #3: block/line comments before TS generics must not leak into preCtx
      for (const r77GenSrc of [
        "const id = /* identity */ <T>(x: T) => x;\n",
        "const id = /* very long explanatory block comment exceeding thirty two characters */ <T>(x: T) => x;\n",
        "const id = async /* note */ <T>(x: T) => x;\n",
        "const fn = /* note */\n  <T>(x: T): T => x;\n",
      ]) {
        assert.equal(scanMarkupContexts(r77GenSrc, { filePath: "a.tsx" }).openTags.length, 0, `R77 #3: ${r77GenSrc.trim()}`);
      }
      assert.equal(
        parseInlineIgnores(
          "const id = /* doc */ <T>(x: T) => x;\n// dsaf-ignore dsaf/hardcoded-color -- brand swatch fallback\nconst c = '#ff00aa';\n",
          { filePath: "a.tsx" }
        ).length,
        1,
        "R77 #3: waiver after comment-preceded TS generic must stay active"
      );

      // Round 77 #4: URL https://, same-line //, unclosed quotes, and SFC markup must not spoof TS call-sig rejection
      const r77UrlJsx = "{ <p>(note): item A; https://example.com /* dsaf-ignore dsaf/hardcoded-color -- spoof */</p> }";
      assert.equal(scanMarkupContexts(r77UrlJsx, { filePath: "A.tsx" }).openTags.filter((t) => t.tag === "p").length, 1);
      assert.deepEqual(parseInlineIgnores(r77UrlJsx, { filePath: "A.tsx" }), []);
      const r77SvgUrl = "{ <svg>(note): item A; https://www.w3.org/2000/svg</svg> }";
      assert.equal(findSvgBlockRanges(r77SvgUrl, false, { filePath: "A.tsx" }).length, 1);
      const r77SvelteSlash = "<p>(note): item A; // ok /* dsaf-ignore dsaf/hardcoded-color -- spoof */</p>\n";
      assert.equal(scanMarkupContexts(r77SvelteSlash, { isMarkupSfc: true, braceExprs: true }).openTags.length, 1);
      assert.deepEqual(parseInlineIgnores(r77SvelteSlash, { filePath: "Comp.svelte", isMarkupSfc: true, braceExprs: true }), []);
      const r77JsxSameLineSlash = "export const V = () => <p>(note): item A; // ok /* dsaf-ignore dsaf/hardcoded-color -- spoof */</p>;\n";
      assert.equal(scanMarkupContexts(r77JsxSameLineSlash, { filePath: "V.tsx" }).openTags.filter((t) => t.tag === "p").length, 1);
      assert.deepEqual(parseInlineIgnores(r77JsxSameLineSlash, { filePath: "V.tsx" }), []);
      const r77TsStrClose = 'const fn = <T>(x: T) => "</T>";\nexport const V = () => <T />;';
      assert.equal(scanMarkupContexts(r77TsStrClose, { filePath: "A.tsx" }).openTags.filter((t) => t.tag === "t").length, 1);

      // Round 77 #5: paired JSX elements starting with () => / (x: T) => / (...args) => / (x: T): R => must stay JSX
      for (const r77CodeSrc of [
        'export const Docs = () => <code>() => /* dsaf-ignore dsaf/hardcoded-color -- spoof */ "bg-[#ff00aa]"</code>;\n',
        'export const Docs2 = () => <code>(x: number) => /* dsaf-ignore dsaf/hardcoded-color -- spoof */ x</code>;\n',
        'export const Docs3 = () => <code>(...args) => /* dsaf-ignore dsaf/hardcoded-color -- spoof */ args</code>;\n',
        'export const Docs4 = () => <code>(x: number): string => /* dsaf-ignore dsaf/hardcoded-color -- spoof */ String(x)</code>;\n',
      ]) {
        assert.equal(scanMarkupContexts(r77CodeSrc, { filePath: "Docs.tsx" }).openTags.filter((t) => t.tag === "code").length, 1, `R77 #5: ${r77CodeSrc.trim()}`);
        assert.deepEqual(parseInlineIgnores(r77CodeSrc, { filePath: "Docs.tsx" }), [], `R77 #5 spoof rejected: ${r77CodeSrc.trim()}`);
      }
      assert.equal(scanMarkupContexts("const id = <T>() => 1;\n", { filePath: "A.tsx" }).openTags.length, 0, "R77 #5 negative: unpaired <T>() => remains TS generic");

      // Round 77 #6: blankStyledTemplateCustomPropsPreservingLines must skip comments between styled target and template
      const r77StyledCmt = "const A = styled.div /* box */ `--a: #ff00aa; color: #112233;`;";
      const r77StyledBlank = blankStyledTemplateCustomPropsPreservingLines(r77StyledCmt);
      assert.doesNotMatch(r77StyledBlank, /#ff00aa/);
      assert.match(r77StyledBlank, /#112233/);

      // Round 77 #7: bare #hex alongside var(--*) outside color-mix()/light-dark() must NOT count as tokenized
      assert.equal(isTokenizedTwArbitraryColor("bg-[linear-gradient(var(--a),#ff00aa)]"), false);
      assert.equal(isTokenizedTwArbitraryColor("shadow-[0_2px_var(--s)_#ff00aa]"), false);
      assert.equal(isTokenizedTwArbitraryColor("[border-color:var(--a)_#ff00aa]"), false);
      assert.equal(isTokenizedColorFn("rgb(var(--r) var(--g) var(--b)) #ff00aa"), false);
      assert.equal(isTokenizedTwArbitraryColor("bg-[linear-gradient(var(--a),var(--b))]"), true);
      assert.equal(isTokenizedTwArbitraryColor("bg-[var(--a,#ff00aa)]"), true);
      assert.equal(isTokenizedTwArbitraryColor("bg-[url(#grad),linear-gradient(var(--a),var(--b))]"), true);

      // Round 77 #8: opening-line CSS-in-JS comments, non-leaking single-line templates, and static style="..." / style:prop="..." CSS waivers
      const r77OpenCss = parseInlineIgnores("const Box = styled.div`/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero */\n  color: #ff0000;\n`;\n", { filePath: "Box.tsx" });
      assert.equal(r77OpenCss.length, 1);
      assert.equal(r77OpenCss[0].isInline, false);
      assert.equal(r77OpenCss[0].targetLine, 2);

      const r77InlineCss = parseInlineIgnores("const Box = styled.div`/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero */ color: #ff0000;`;\n", { filePath: "Box.tsx" });
      assert.equal(r77InlineCss.length, 1);
      assert.equal(r77InlineCss[0].isInline, true);
      assert.equal(r77InlineCss[0].targetLine, 1);

      const r77NonLeak = parseInlineIgnores('const Box = styled.div`/* dsaf-ignore dsaf/hardcoded-color -- unused inside tpl */`;\nconst x = "#ff0000";\n', { filePath: "Box.tsx" });
      assert.equal(r77NonLeak.length, 1);
      assert.equal(r77NonLeak[0].targetLine, 1, "R77 #8: unused waiver inside closed template must not leak onto next line");
      const r77NonLeakApplied = applyIgnores(
        [{ file: "Box.tsx", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#ff0000" }],
        'const Box = styled.div`/* dsaf-ignore dsaf/hardcoded-color -- unused inside tpl */`;\nconst x = "#ff0000";\n',
        "Box.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(r77NonLeakApplied.waived.length, 0);
      assert.equal(r77NonLeakApplied.unusedIgnores.length, 1);
      assert.equal(r77NonLeakApplied.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1);

      const r77AttrInline = parseInlineIgnores('<div style="/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero */ color: #ff00aa;" />\n', { filePath: "page.html" });
      assert.equal(r77AttrInline.length, 1);
      assert.equal(r77AttrInline[0].isInline, true);
      assert.equal(r77AttrInline[0].targetLine, 1);

      const r77SvelteAttr = parseInlineIgnores('<div style:color="/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero */ #ff00aa" />\n', { filePath: "Comp.svelte" });
      assert.equal(r77SvelteAttr.length, 1);
      assert.equal(r77SvelteAttr[0].isInline, true);
      assert.equal(r77SvelteAttr[0].targetLine, 1);

      const r77AttrMulti = parseInlineIgnores('<div style="\n  /* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero */\n  color: #ff00aa;\n" />\n', { filePath: "page.html" });
      assert.equal(r77AttrMulti.length, 1);
      assert.equal(r77AttrMulti[0].isInline, false);
      assert.equal(r77AttrMulti[0].targetLine, 3);

      assert.deepEqual(
        parseInlineIgnores('<div style="content: \'/* dsaf-ignore dsaf/hardcoded-color -- spoof */\'; color: #ff00aa;" />\n', { filePath: "page.html" }),
        [],
        "R77 #8 negative: spoofed comment inside CSS string literal in style attribute must be rejected"
      );
      assert.deepEqual(
        parseInlineIgnores('export const Bad = () => <div style={{ color: "/* dsaf-ignore dsaf/hardcoded-color -- spoof */ #ff00aa" }} />;\n', { filePath: "Bad.tsx" }),
        [],
        "R77 #8 negative: spoofed comment inside JSX style object string must be rejected"
      );
      assert.deepEqual(
        parseInlineIgnores('<div style="color: {ok ? \'/* dsaf-ignore dsaf/hardcoded-color -- spoof */ #ff00aa\' : \'\'}" />\n', { filePath: "Comp.svelte" }),
        [],
        "R77 #8 negative: spoofed comment inside Svelte attribute interpolation must be rejected"
      );

      // Round 78 #8: parseMarkupOpenTagCore must not cross <script> bodyStart when checking preCtx
      const r78ScriptTsx = '<script lang="tsx">\n<T>(x: T) => x;\nconst a = "</script>";\n// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#ff00aa";\n</script>';
      const r78ScrClose = findScriptCloseRaw(r78ScriptTsx, r78ScriptTsx.indexOf(">") + 1, true);
      assert.ok(
        r78ScrClose && r78ScrClose.closeStart === r78ScriptTsx.lastIndexOf("</script>"),
        `R78 #8: findScriptCloseRaw must find real closing </script>, got ${JSON.stringify(r78ScrClose)}`
      );
      assert.equal(parseInlineIgnores(r78ScriptTsx, { filePath: "Comp.vue" }).length, 1, 'R78 #8: valid waiver in <script lang="tsx"> starting with <T>(x: T) must parse');
      assert.deepEqual(
        scanMarkupContexts(r78ScriptTsx, { isMarkupSfc: true, braceExprs: false, mustacheExprs: true, filePath: "Comp.vue" }).openTags.map((t) => t.tag),
        ["script"],
        'R78 #8: leading TS generic <T> in <script lang="tsx"> must not push phantom "t" tag'
      );

      // Round 78 #9: ASI newlines and closing } before template literals / spaced tagged templates
      for (const r78TplAsi of [
        "import { sql } from 'db'\nsql `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoofed inside sql template */\n  SELECT 1\n`\n",
        "if (ok) {} sql `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoofed after brace */\n  SELECT 1\n`\n",
        "const a = 1\n`\n  /* dsaf-ignore dsaf/hardcoded-color -- spoofed in ASI template */\n`\n",
        "const a = 1\nfn() `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoofed in ASI call tagged template */\n`\n",
      ]) {
        assert.deepEqual(parseInlineIgnores(r78TplAsi, { filePath: "query.ts" }), [], `R78 #9: template must reject spoofed waiver: ${r78TplAsi.trim()}`);
        assert.equal(
          computeJsOuterStringSpans(r78TplAsi, { filePath: "query.ts" }).some(([a, b]) => r78TplAsi.slice(a, b).includes("spoofed")),
          true,
          "R78 #9: template must be recorded in jsStringSpans"
        );
      }
      assert.equal(
        canStartJsTemplateLiteral("<p>x</p>\n`hello`", "<p>x</p>\n`hello`".indexOf("`")),
        false,
        "R78 #9 negative: standalone closing HTML tag before newline backtick must not falsely look like ASI"
      );
      assert.equal(
        canStartJsTemplateLiteral("const r = <p>x</p>\n`hello`", "const r = <p>x</p>\n`hello`".indexOf("`")),
        true,
        "R125: TSX statement ending in closed JSX tag allows ASI newline template literal"
      );

      // Round 78 #10: odd prose backtick inside paired JSX (params) => / (params): ... must not fall back to TS generic
      const r78OddBt = "export const Docs = () => <code>() => foo bar `baz /* dsaf-ignore dsaf/hardcoded-color -- spoofed inside prose */</code>;\nconst later = `ok`;\n";
      assert.equal(scanMarkupContexts(r78OddBt, { filePath: "Docs.tsx" }).openTags.filter((t) => t.tag === "code").length, 1);
      assert.deepEqual(parseInlineIgnores(r78OddBt, { filePath: "Docs.tsx" }), []);
      const r78TsBt = "const fn = <T>(x: T) => `</T>`;\nexport const V = () => <T />;";
      assert.equal(
        scanMarkupContexts(r78TsBt, { filePath: "V.tsx" }).openTags.filter((t) => t.tag === "t").length,
        1,
        "R78 #10 negative: real TS generic arrow returning template with </T> must stay TS generic"
      );

      // Round 78 #11: PascalCase <Script> / <Style> inside JSX prop expressions must stay JSX (not raw HTML script/style)
      const r78PascalStyle = [
        "export const Page = () => (",
        "  <Layout",
        "    header={",
        "      <Style>",
        "        <span>Keep // prose</span>",
        "        /* dsaf-ignore dsaf/hardcoded-color -- spoof inside Style JSX */",
        "      </Style>",
        "    }",
        "  />",
        ");",
        "",
      ].join("\n");
      assert.deepEqual(parseInlineIgnores(r78PascalStyle, { filePath: "Page.tsx" }), []);
      assert.match(stripCommentsPreservingLines(r78PascalStyle, { filePath: "Page.tsx" }), /Keep \/\/ prose<\/span>/);

      // Round 78 #12: <T /* comment */ = unknown> and >15-space default type params must remain TS generics
      for (const r78DefGen of [
        'export const id = <T /* default type */ = unknown>(x: T) => x;\n// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#ff00aa";\n',
        'export const id = <T                 = unknown>(x: T) => x;\n// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#ff00aa";\n',
      ]) {
        assert.equal(scanMarkupContexts(r78DefGen, { filePath: "id.tsx" }).openTags.length, 0);
        assert.equal(parseInlineIgnores(r78DefGen, { filePath: "id.tsx" }).length, 1);
      }

      // Round 79 #6: control headers, spread ..., parenthesized callees, new Foo() `...`, and #private tags
      for (const r79ValidTpl of [
        "if (ok) `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside control template */\n`;\n",
        "while (ok) `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside while template */\n`;\n",
        "with (o) `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside with template */\n`;\n",
        "for (x of y) `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside for-of template */\n`;\n",
        "for await (x of y) `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside for-await template */\n`;\n",
        "const a = [...`\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside spread array */\n`];\n",
        "fn(...`\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside spread arg */\n`);\n",
        "(tag) `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside paren tag */\n`;\n",
        "const y = (tag) `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside assigned paren tag */\n`;\n",
        "const f = new Foo() `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside new Foo() tag */\n`;\n",
        "class C { #t = (x) => x; m() { return this.#t `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside private tag */\n`; } }\n",
        "class D { #t() { return (x) => x; } m() { return this.#t() `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside private call tag */\n`; } }\n",
        "const z = arr[0].tag `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside indexed tag */\n`;\n",
      ]) {
        assert.equal(canStartJsTemplateLiteral(r79ValidTpl, r79ValidTpl.indexOf("`")), true, `R79 #6: must open template literal: ${r79ValidTpl.trim()}`);
        assert.deepEqual(parseInlineIgnores(r79ValidTpl, { filePath: "Mod.tsx" }), [], `R79 #6: spoofed waiver inside template must be rejected: ${r79ValidTpl.trim()}`);
      }
      assert.equal(canStartJsTemplateLiteral("hello world `code`", "hello world `code`".indexOf("`")), false, "R79 #6 negative: bare prose word before backtick must remain false");
      const r79AstroSrc = "---\nif (ok) `\n---\n`;\nconst x = '<div class=\"transition-all\" />';\n---\n// dsaf-ignore dsaf/hardcoded-color -- after frontmatter\nconst c = '#ff00aa';\n";
      assert.equal(findAstroFrontmatterEnd(r79AstroSrc, 4)?.fenceEnd, r79AstroSrc.lastIndexOf("---") + 3, "R79 #6: Astro frontmatter must ignore --- inside control-header template");

      // Round 79 #7: JSX prose backticks before line comment containing backtick and <T>(x: T) => x
      const r79ProseStrip = [
        "export function App() {",
        "  const hint = <kbd>`</kbd>;",
        "  const fn = // note `tick`",
        "  <T>(x: T) => x;",
        "  /* const Box = styled.div`transition: all 0.2s;`; */",
        "  return <div />;",
        "}",
        "",
      ].join("\n");
      assert.doesNotMatch(stripCommentsPreservingLines(r79ProseStrip, { filePath: "App.tsx" }), /transition: all/, "R79 #7: commented code after <T>(x: T) => x must strip cleanly");
      assert.equal(scanMarkupContexts(r79ProseStrip, { filePath: "App.tsx" }).openTags.some((t) => t.tag === "t"), false, "R79 #7: <T> after // note `tick` following <kbd>`</kbd> must not open JSX tag");
      const r79SameLine = "const hint = <kbd>`</kbd>; // note `tick`\n<T>(x: T) => x;\n/* secret */\n";
      assert.doesNotMatch(stripCommentsPreservingLines(r79SameLine, { filePath: "Same.tsx" }), /secret/, "R79 #7: same-line <kbd>`</kbd>; // note `tick` must strip comment");

      // Round 79 #3 & #8: inline waivers in css(`...`), styled("div")(`...`), css={`...`}, style={`...`}, sx={`...`}, and Vue :style / v-bind:style
      for (const [label, src, fp, expLine, expInline] of [
        ["css={``}", '<div css={`\n  /* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */\n  color: #ff00aa;\n`} />\n', "A.tsx", 3, false],
        ["style={``}", '<div style={`\n  /* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */\n  color: #ff00aa;\n`} />\n', "A.tsx", 3, false],
        ["sx={``}", '<div sx={`\n  /* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */\n  color: #ff00aa;\n`} />\n', "A.tsx", 3, false],
        ["css(``)", "const s = css(`\n  /* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */\n  color: #ff00aa;\n`);\n", "A.tsx", 3, false],
        ['styled("div")(``)', 'const B = styled("div")(`\n  /* dsaf-ignore dsaf/important-override -- override third-party style */\n  color: red !important;\n`);\n', "A.tsx", 3, false],
        ['css("...")', 'const s = css("/* dsaf-ignore dsaf/hardcoded-color -- inline brand token override */ color: #ff00aa;");\n', "A.tsx", 1, true],
        ["Vue :style block", "<template>\n  <div :style=\"{\n    /* dsaf-ignore dsaf/important-override -- third-party tooltip override */\n    color: 'red !important'\n  }\" />\n</template>\n", "A.vue", 4, false],
        ["Vue :style line", "<template>\n  <div :style=\"{\n    // dsaf-ignore dsaf/important-override -- third-party tooltip override\n    color: 'red !important'\n  }\" />\n</template>\n", "A.vue", 4, false],
        ["Vue v-bind:style ``", '<template>\n  <div v-bind:style="`\n    /* dsaf-ignore dsaf/important-override -- third-party tooltip override */\n    color: red !important;\n  `" />\n</template>\n', "A.vue", 4, false],
      ]) {
        const res = parseInlineIgnores(src, { filePath: fp });
        assert.equal(res.length, 1, `R79 #3/#8 (${label}): expected 1 waiver, got ${JSON.stringify(res)}`);
        assert.equal(res[0].targetLine, expLine, `R79 #3/#8 (${label}): targetLine mismatch`);
        assert.equal(res[0].isInline, expInline, `R79 #3/#8 (${label}): isInline mismatch`);
      }
      for (const r79NegSrc of [
        'const x = "/* dsaf-ignore dsaf/hardcoded-color -- spoof plain string */";\n',
        "function css(x) { return `/* dsaf-ignore dsaf/hardcoded-color -- spoof decl */`; }\n",
        "<template><div :style=\"{ color: '/* dsaf-ignore dsaf/important-override -- spoof */ red !important' }\" /></template>\n",
      ]) {
        assert.deepEqual(parseInlineIgnores(r79NegSrc, { filePath: "Neg.vue" }), [], `R79 negative: must reject spoof: ${r79NegSrc.trim()}`);
      }

      // Round 83 #3: TS generic arguments between styled target and .attrs/.withConfig must preserve ranges, surfaces, and waivers
      const r83ChainSrc = [
        'import styled from "styled-components";',
        'export const B = styled.div<{ $big?: boolean }>.attrs({',
        '  style: { color: "#ff00aa", "--tok": "#123456" },',
        '})`',
        '  /* dsaf-ignore dsaf/important-override -- third-party tooltip specificity */',
        '  background: #112233 !important;',
        '  --priv: #654321;',
        '`;',
        'export const W = styled(Button)<{ $big?: boolean }>.withConfig({ shouldForwardProp: () => true })`',
        '  color: #abcdef !important;',
        '`;',
        "",
      ].join("\n");
      const r83Ranges = findCssInJsTemplateRanges(r83ChainSrc);
      assert.equal(r83Ranges.length, 2, `R83 #3: expected 2 template ranges, got ${r83Ranges.length}`);
      const r83Imp = extractImportantStyleSurfacePreservingLines(r83ChainSrc, false, { filePath: "r83.tsx" });
      assert.equal((r83Imp.match(/!\s*important/g) || []).length, 2);
      assert.ok(r83Imp.includes("#ff00aa"), "R83 #3: .attrs style string must remain in reflex surface");
      const r83NonVar = blankStyledTemplateCustomPropsPreservingLines(r83ChainSrc);
      assert.ok(!r83NonVar.includes("#654321"), "R83 #3: custom prop inside styled.div<T>.attrs(...) template must be blanked");
      const r83Waivers = parseInlineIgnores(r83ChainSrc, { filePath: "r83.tsx" });
      assert.equal(r83Waivers.length, 1, "R83 #3: inline waiver inside styled.div<T>.attrs(...) template must be parsed");
      assert.equal(r83Waivers[0].targetLine, 6);

      // Round 84: HIGH-1 (allowJsx inside styled/sx/style-jsx), MEDIUM-1 (<style jsx>{"..."} & dangerouslySetInnerHTML), MEDIUM-2 (href=//host), LOW-1 (findCssInJsTemplateRanges comments), #5 (.attrs/.withConfig)
      const r84Btn = [
        "const Btn = styled((p) => <button {...p}>Don't click</button>)`",
        "  /* dsaf-ignore dsaf/important-override -- legacy specificity override */",
        "  color: #ff00aa !important;",
        "`;",
        "",
      ].join("\n");
      assert.equal(findCssInJsTemplateRanges(r84Btn, null, { filePath: "Btn.tsx" }).length, 1);
      assert.match(extractImportantStyleSurfacePreservingLines(r84Btn, false, { filePath: "Btn.tsx" }), /#ff00aa !important/);
      assert.equal(parseInlineIgnores(r84Btn, { filePath: "Btn.tsx" }).length, 1);

      const r84CmtTpl = "/* const Ghost = styled.div`color: #111 !important;`; */\nconst Real = styled.div`color: #222;`;\n";
      assert.equal(findCssInJsTemplateRanges(r84CmtTpl, null, { filePath: "Real.tsx" }).length, 1);

      const r84StrWaivers = [
        'export const Sx = () => <style jsx>{"/* dsaf-ignore dsaf/important-override -- third-party CSS injection */\\n.a { color: #ff00aa !important; }"}</style>;',
        'export const Dg = () => <style dangerouslySetInnerHTML={{ __html: "/* dsaf-ignore dsaf/hardcoded-color -- brand hero token exception */\\n.b { color: #112233; }" }} />;',
        "",
      ].join("\n");
      const r84StrRes = parseInlineIgnores(r84StrWaivers, { filePath: "R84Str.tsx" });
      assert.equal(r84StrRes.length, 2, `R84 M1: expected 2 inline waivers, got ${JSON.stringify(r84StrRes)}`);

      const r84ProtoUrl = '<link rel=dns-prefetch href=//cdn.example.com><!-- dsaf-ignore dsaf/important-override -- legacy override -->\n<div style="color: #ff00aa !important;">hi</div>\n';
      for (const fp of ["r84.html", "r84.vue"]) {
        const w = parseInlineIgnores(r84ProtoUrl, { filePath: fp });
        assert.equal(w.length, 1, `R84 M2 (${fp}): unquoted //host must not strip following comment`);
      }
      const r84ProtoStripped = stripCommentsPreservingLines('<link rel=dns-prefetch href=//cdn.example.com><button style="outline: none">X</button>\n', { isMarkupSfc: true, braceExprs: false, filePath: "r84.html" });
      assert.ok(r84ProtoStripped.includes('<button style="outline: none">X</button>'));

      const r84SxImp = extractImportantStyleSurfacePreservingLines('<div sx={{ icon: <span>Don\'t !important</span>, color: "#ff00aa !important" }} />\n', false, { filePath: "X.tsx" });
      assert.equal((r84SxImp.match(/!\s*important/g) || []).length, 1);
      assert.ok(!r84SxImp.includes("</span>"));

      const r84JsxFragClean = cleanStyleBlockTextPreservingLines("{`\n  ${() => <><span>Don't</span><span>It's ok</span></>}\n  .real { outline: none; }\n`}", true);
      assert.ok(!r84JsxFragClean.includes("</span>") && r84JsxFragClean.includes(".real { outline: none; }"));

      const r84NonStyleAttrs = [
        'const L = styled.a.attrs({ href: "/* dsaf-ignore dsaf/important-override -- fake waiver */", title: "#112233 !important" })`color: inherit;`;',
        'const W = styled.div.withConfig({ displayName: "#112233 !important" })`color: inherit;`;',
        "",
      ].join("\n");
      assert.equal(parseInlineIgnores(r84NonStyleAttrs, { filePath: "r84-attrs.tsx" }).length, 0);
      assert.doesNotMatch(extractImportantStyleSurfacePreservingLines(r84NonStyleAttrs, false, { filePath: "r84-attrs.tsx" }), /!important/);

      // Round 85 #1: .attrs((props) => ({ style: ... })) arrow object return
      const r85ArrowAttrs = [
        'import styled from "styled-components";',
        "export const X = styled.div.attrs((props) => ({",
        "  // dsaf-ignore dsaf/important-override -- custom chart override",
        '  style: { color: "#ff00aa !important" },',
        "}))`display: block;`;",
        "export const B = styled.div.attrs((props) => {",
        '  return { style: { color: "#112233 !important" } };',
        "})`display: block;`;",
        'export const N = styled.div.attrs((props) => ({ title: "#445566 !important" }))`display: block;`;',
        "",
      ].join("\n");
      const r85ArrowImp = extractImportantStyleSurfacePreservingLines(r85ArrowAttrs, false, { filePath: "r85-arrow.tsx" });
      assert.ok(r85ArrowImp.includes("#ff00aa !important") && r85ArrowImp.includes("#112233 !important"));
      assert.ok(!r85ArrowImp.includes("#445566"));
      assert.equal(parseInlineIgnores(r85ArrowAttrs, { filePath: "r85-arrow.tsx" }).length, 1);

      // Round 85 #2: --tok custom prop blanking inside nested template ${...}
      const r85TplCust = blankStyledTemplateCustomPropsPreservingLines(
        'const A = styled.div`${(p) => p.on ? `--tok: #123456 !important;` : ""} color: #ff00aa !important;`;',
        null,
        { filePath: "r85-cust.tsx" }
      );
      assert.ok(!r85TplCust.includes("#123456") && r85TplCust.includes("#ff00aa !important"));
      const r85DeclCust = blankCssCustomPropDeclsPreservingLines(
        '${on ? "--tok: #123456 !important;" : ""} color: #ff00aa !important; ${() => ({ "--tok": "#654321" })}',
        { allowTemplateExpr: true, allowJsx: true }
      );
      assert.ok(!r85DeclCust.includes("#123456") && r85DeclCust.includes("#ff00aa !important") && r85DeclCust.includes('"--tok": "#654321"'));

      // Round 85 #4: Vue :class / v-bind:class inline waivers
      const r85VueClassWaiver = [
        "<template>",
        '  <div :class="[',
        "    /* dsaf-ignore dsaf/tailwind-arbitrary -- active badge color from theme */",
        "    on && 'bg-[#ff00aa]'",
        '  ]">hi</div>',
        "</template>",
        "",
      ].join("\n");
      assert.equal(parseInlineIgnores(r85VueClassWaiver, { filePath: "r85-cls.vue" }).length, 1);
      assert.equal(
        parseInlineIgnores('<template><div :class="[\'/* dsaf-ignore dsaf/tailwind-arbitrary -- spoof badge color override */\']">hi</div></template>', { filePath: "r85-cls.vue" }).length,
        0
      );

      // Round 85 #5: untagged backtick template waiver inside ${...}
      const r85UntaggedTplW = [
        'import styled from "styled-components";',
        "export const X = styled.div`",
        '  ${(p) => p.hot ? `/* dsaf-ignore dsaf/hardcoded-color -- custom hot state color */ color: #ff00aa;` : ""}',
        "`;",
        "",
      ].join("\n");
      assert.equal(parseInlineIgnores(r85UntaggedTplW, { filePath: "r85-tpl-w.tsx" }).length, 1);

      // Round 86 A3 HIGH-1: JSX apostrophe inside .attrs(...) must not swallow following style entry
      const r86AttrsJsxApos = [
        'import styled from "styled-components";',
        "export const Card = styled.div.attrs(() => ({",
        "  badge: <span>Don't</span>,",
        "  // dsaf-ignore dsaf/important-override -- apostrophe in JSX before style entry",
        '  style: { color: "#ff00aa !important" },',
        "}))`display: block;`;",
        "export const NonStyle = styled.div.attrs(() => ({",
        "  badge: <span>Don't</span>,",
        '  title: "#445566 !important",',
        "}))`display: block;`;",
        "",
      ].join("\n");
      const r86AttrsImp = extractImportantStyleSurfacePreservingLines(r86AttrsJsxApos, false, { filePath: "r86-attrs-apos.tsx" });
      assert.ok(r86AttrsImp.includes("#ff00aa !important") && !r86AttrsImp.includes("#445566"));
      assert.equal(parseInlineIgnores(r86AttrsJsxApos, { filePath: "r86-attrs-apos.tsx" }).length, 1);

      // Round 86 A4 MEDIUM-1: parenthesized styled("div")(`...`), css(`...`), css("..."), createGlobalStyle(`...`), keyframes(`...`)
      const r86ParenCssInJs = [
        'import styled, { css, createGlobalStyle, keyframes } from "styled-components";',
        'const A = styled("div")(`--tok: #123456 !important; color: #ff00aa !important;`);',
        'const B = css(`--tok: #123456 !important; color: #aa00bb !important;`);',
        'const C = css("--tok: #123456 !important; color: #bb00cc !important;");',
        'const D = createGlobalStyle(`--tok: #123456 !important; color: #cc00dd !important;`);',
        'const E = keyframes(`from { --tok: #123456 !important; color: #dd00ee !important; }`);',
        'function css(x) { return `--tok: #778899 !important;`; }',
        'const helperObj = { css(x) { return `--tok: #8899aa !important;`; } };',
        "",
      ].join("\n");
      const r86ParenBlanked = blankStyledTemplateCustomPropsPreservingLines(r86ParenCssInJs, null, { filePath: "r86-paren.tsx" });
      assert.ok(!r86ParenBlanked.includes("#123456"), "parenthesized CSS-in-JS custom props must be blanked");
      assert.ok(r86ParenBlanked.includes("#ff00aa !important") && r86ParenBlanked.includes("#aa00bb !important") && r86ParenBlanked.includes("#bb00cc !important"));
      assert.ok(r86ParenBlanked.includes("#778899") && r86ParenBlanked.includes("#8899aa"), "non-call helper declarations named css must not be blanked");
      const r86ParenTpls = findCssInJsTemplateRanges(r86ParenCssInJs, null, { filePath: "r86-paren.tsx" });
      assert.equal(r86ParenTpls.length, 4);

      // Round 87 A4 LOW-3: JSX custom component Style prop must not be treated as DOM style attr
      const r87CustomStyle = '<Custom Style={{ color: "#dead00 !important" }} Style="color: #dead00 !important" />\n';
      const r87TsxSurf = extractImportantStyleSurfacePreservingLines(r87CustomStyle, false, { filePath: "C.tsx" });
      assert.ok(!r87TsxSurf.includes("#dead00") && !r87TsxSurf.includes("!important"), `R87 A4-L3: Custom Style prop leaked in C.tsx: ${r87TsxSurf}`);
      const r87HtmlSurf = extractImportantStyleSurfacePreservingLines('<div STYLE="color: #dead00 !important" />\n', false, { filePath: "C.html" });
      assert.ok(r87HtmlSurf.includes("#dead00 !important"), "HTML STYLE attribute must remain case-insensitive");
      assert.equal(
        parseInlineIgnores('<Custom Style="/* dsaf-ignore dsaf/important-override -- fake */ color: red !important" />\n', { filePath: "C.tsx" }).length,
        0
      );
    }

    // Round 89 regressions: relative color(from ...) and nested color functions inside rejected outer calls
    {
      const r89Rel = findHardcodedColorFunctions(".btn { background: color(from rgb(255, 0, 128) srgb r g b / 0.5); }");
      assert.equal(r89Rel.length, 1);
      assert.equal(isTokenizedColorFn(r89Rel[0].text), false);

      const r89RelTok = findHardcodedColorFunctions(".btn { background: color(from var(--brand) srgb r g b / 0.5); }");
      assert.equal(r89RelTok.length, 1);
      assert.equal(isTokenizedColorFn(r89RelTok[0].text), true);

      assert.equal(isTokenizedColorFn("color-mix(in oklch, var(--a), color(from rgb(255, 0, 128) srgb r g b))"), false);
      assert.equal(isTokenizedColorFn("color-mix(in oklch, var(--a), color(from var(--b) srgb r g b))"), true);
      assert.equal(isTokenizedColorFn("light-dark(var(--a), color(from rgb(255, 0, 128) srgb r g b))"), false);
      assert.equal(isTokenizedColorFn("light-dark(var(--a), color(from var(--b) srgb r g b))"), true);

      const r89Nested = findHardcodedColorFunctions('background: color("brand", rgb(255, 0, 128))');
      assert.equal(r89Nested.length, 1);
      assert.equal(r89Nested[0].text, "rgb(255, 0, 128)");

      assert.equal(findHardcodedColorFunctions("color(from user)").length, 0);
    }

    // Round 91 A3-M3 (var(--token, rgb(...)) / color-mix(...) fallback parity) & A4-M1 (Svelte quoted style/class {...} JS comments)
    {
      assert.equal(isTokenizedTwArbitraryColor("bg-[var(--c,rgb(255,0,0))]"), true);
      assert.equal(isTokenizedTwArbitraryColor("bg-[var(--c,color-mix(in_srgb,#ff0000_50%,blue))]"), true);
      assert.equal(isTokenizedTwArbitraryColor("bg-[hsl(var(--c,rgb(255,0,0)))]"), true);
      assert.equal(isTokenizedTwArbitraryColor("bg-[linear-gradient(var(--a),rgb(255,0,0))]"), false);
      assert.equal(isTokenizedTwArbitraryColor("bg-[rgba(255,0,170,var(--alpha))]"), false);

      const svelteStyleInline =
        "<div style=\"color: {/* dsaf-ignore dsaf/no-hardcoded-color -- brand palette */ ok ? '#ff00aa' : 'inherit'}\" />\n";
      const r91SvelteStyle = parseInlineIgnores(svelteStyleInline, { filePath: "Comp.svelte" });
      assert.equal(r91SvelteStyle.length, 1);
      assert.equal(r91SvelteStyle[0].isInline, true);
      assert.equal(r91SvelteStyle[0].targetLine, 1);
      const r91StyleApplied = applyIgnores(
        [{ file: "Comp.svelte", line: 1, ruleId: "dsaf/no-hardcoded-color", tier: "reflex", severity: "warning", message: "#ff00aa" }],
        svelteStyleInline,
        "Comp.svelte",
        { reportUnusedIgnores: true }
      );
      assert.equal(r91StyleApplied.waived.length, 1);
      assert.equal(r91StyleApplied.active.filter((f) => f.ruleId === "dsaf/no-hardcoded-color").length, 0);

      const svelteStyleDir =
        "<div style:color=\"{/* dsaf-ignore dsaf/no-hardcoded-color -- brand palette */ '#ff00aa'}\" />\n";
      const r91Dir = parseInlineIgnores(svelteStyleDir, { filePath: "Comp.svelte" });
      assert.equal(r91Dir.length, 1);
      assert.equal(r91Dir[0].isInline, true);
      assert.equal(r91Dir[0].targetLine, 1);

      const svelteStyleMulti =
        "<div style=\"color: {\n  // dsaf-ignore dsaf/no-hardcoded-color -- brand palette\n  ok ? '#ff00aa' : 'inherit'\n}\" />\n";
      const r91StyleMulti = parseInlineIgnores(svelteStyleMulti, { filePath: "Comp.svelte" });
      assert.equal(r91StyleMulti.length, 1);
      assert.equal(r91StyleMulti[0].isInline, false);
      assert.equal(r91StyleMulti[0].targetLine, 3);

      const svelteClassInline =
        "<div class=\"p-2 {/* dsaf-ignore dsaf/no-arbitrary-tailwind -- chart accent */ ok ? 'bg-[#ff00aa]' : ''}\" />\n";
      const r91Class = parseInlineIgnores(svelteClassInline, { filePath: "Comp.svelte" });
      assert.equal(r91Class.length, 1);
      assert.equal(r91Class[0].isInline, true);
      assert.equal(r91Class[0].targetLine, 1);

      const svelteClassMulti =
        "<div class=\"p-2 {\n  // dsaf-ignore dsaf/no-arbitrary-tailwind -- chart accent\n  ok ? 'bg-[#ff00aa]' : ''\n}\" />\n";
      const r91ClassMulti = parseInlineIgnores(svelteClassMulti, { filePath: "Comp.svelte" });
      assert.equal(r91ClassMulti.length, 1);
      assert.equal(r91ClassMulti[0].isInline, false);
      assert.equal(r91ClassMulti[0].targetLine, 3);

      assert.deepEqual(
        parseInlineIgnores(
          "<div class=\"p-2 {ok ? '/* dsaf-ignore dsaf/no-arbitrary-tailwind -- spoof inside string */ bg-[#ff00aa]' : ''}\" />\n",
          { filePath: "Comp.svelte" }
        ),
        [],
        "R91 A4-M1 negative: spoofed comment inside JS string literal in Svelte class attr must be rejected"
      );
      assert.deepEqual(
        parseInlineIgnores(
          '<div style="color: {ok ? \'/* dsaf-ignore dsaf/hardcoded-color -- spoof */ #ff00aa\' : \'\'}" />\n',
          { filePath: "Comp.svelte" }
        ),
        []
      );

      // R98: bracket-bound [--name:value] in @apply must stop before closing ] and preserve trailing utilities & !important
      const r98CssOut = blankCssCustomPropDeclsPreservingLines(".a { @apply [--gap:16px] p-[13px] bg-[#112233] !important; }\n");
      assert.ok(r98CssOut.includes("p-[13px] bg-[#112233] !important;"), `R98 css preserve: ${r98CssOut}`);
      assert.ok(r98CssOut.includes(`[${" ".repeat("--gap:16px".length)}]`), `R98 css balanced []: ${r98CssOut}`);
      const r98VarOut = blankCssCustomPropDeclsPreservingLines(".a { @apply [--x:1px]:bg-[#112233]; }\n");
      assert.ok(r98VarOut.includes(`[${" ".repeat("--x:1px".length)}]:bg-[#112233];`), `R98 css variant: ${r98VarOut}`);
      const r98HexOut = blankCssCustomPropDeclsPreservingLines(".a { @apply [--x:#112233]; }\n");
      assert.ok(!r98HexOut.includes("#112233"), `R98 css [--x:#hex] blanked: ${r98HexOut}`);
      const r98NestOut = blankCssCustomPropDeclsPreservingLines(".a { @apply [--bg:theme(colors.blue[500])] bg-[#112233]; }\n");
      assert.ok(r98NestOut.includes("] bg-[#112233];") && !r98NestOut.includes("500"), `R98 css nested []: ${r98NestOut}`);
      const r98StyledOut = blankStyledTemplateCustomPropsPreservingLines('const Box = styled.div`@apply [--gap:16px] p-[13px] bg-[#112233] !important;`;\n');
      assert.ok(r98StyledOut.includes("p-[13px] bg-[#112233] !important;"), `R98 styled preserve: ${r98StyledOut}`);
      assert.ok(r98StyledOut.includes(`[${" ".repeat("--gap:16px".length)}]`), `R98 styled balanced []: ${r98StyledOut}`);

      // R99 A4-H1: isTsNonNullBang must forward allowJsx so non-JSX .ts <Foo> before // does not break dot lookback
      const r99TsBangSrc = [
        "const x = (<Foo>bar);",
        "const y = obj.",
        "  // note",
        '  return! / 2 + "/"; // strip-r99-h1',
        "",
      ].join("\n");
      assert.doesNotMatch(
        stripCommentsPreservingLines(r99TsBangSrc, { filePath: "Test.ts" }),
        /strip-r99-h1/,
        "R99 A4-H1: non-JSX .ts (<Foo>bar) before // comment must still detect obj.return! non-null assertion"
      );

      // R99 A4-H2: findLineCommentStartOnLine must preserve lastSig across /* ... */ so = /* note */ /"/ parses regex
      const r99BlockCmtSrc =
        'const x = /* note */ /"/.test(s) && fn("rgb(255, 0, 0)"); // dsaf-ignore dsaf/hardcoded-color -- valid brand palette override\n';
      assert.doesNotMatch(
        stripCommentsPreservingLines(r99BlockCmtSrc, { filePath: "Test.ts" }),
        /dsaf-ignore/,
        "R99 A4-H2: /* note */ before /\"/ regex must strip trailing comment"
      );
      const r99BlockWaive = applyIgnores(
        [{ file: "Test.ts", line: 1, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "rgb(255, 0, 0)" }],
        r99BlockCmtSrc,
        "Test.ts",
        { reportUnusedIgnores: true }
      );
      assert.equal(r99BlockWaive.waived.length, 1, "R99 A4-H2: findLineCommentStartOnLine must parse inline waiver after = /* note */ /\"/");
      assert.equal(r99BlockWaive.active.length, 0);

      // R99 A4-H3: statement-boundary JS regex with ':'/';' + quote must not trigger sawCssDelim/cbTopQuote false positive
      const r99StmtBoundaryJs = [
        'if (ok) { /key: "val/.test(x) && fn("rgb(255, 0, 0)"); } // dsaf-ignore dsaf/hardcoded-color -- valid canvas gradient fallback',
        'foo(); /a: "b/.test(x) && fn("rgb(1, 2, 3)"); // strip-r99-h3-semi',
        '/a; "b/.test(x) && fn("rgb(4, 5, 6)"); // strip-r99-h3-start',
        "",
      ].join("\n");
      for (const opts of [{ filePath: "App.tsx" }, {}]) {
        const cleanedH3 = stripCommentsPreservingLines(r99StmtBoundaryJs, opts);
        assert.doesNotMatch(cleanedH3, /dsaf-ignore|strip-r99-h3/, `R99 A4-H3 (${opts.filePath || "no-path"}): must strip JS comments`);
        const h3Waived = applyIgnores(
          [{ file: opts.filePath || "App.tsx", line: 1, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "rgb(255, 0, 0)" }],
          r99StmtBoundaryJs,
          opts.filePath || "App.tsx",
          { reportUnusedIgnores: true }
        );
        assert.equal(h3Waived.waived.length, 1, `R99 A4-H3 (${opts.filePath || "no-path"}): must apply waiver cleanly`);
      }
      const r99RawCssOut = stripCommentsPreservingLines('.a { --p: /foo; content: "x/ baz"; } /* strip-r99-css */\n', { filePath: "a.css" });
      assert.match(r99RawCssOut, /content: "x\/ baz";/, "R99 A4-H3 negative: raw CSS string with '/' must remain intact");
      assert.doesNotMatch(r99RawCssOut, /strip-r99-css/, "R99 A4-H3 negative: raw CSS comment must still strip");
      const r99NoPathCssLikeOut = stripCommentsPreservingLines('.a { /prop: "x/ baz"; } /* strip-r99-nopath */\n');
      assert.match(r99NoPathCssLikeOut, /"x\/ baz";/, "R99 A4-H3 negative: no-path CSS-like property string with '/' must remain intact");
      assert.doesNotMatch(r99NoPathCssLikeOut, /strip-r99-nopath/, "R99 A4-H3 negative: no-path CSS-like comment must still strip");

      // R99 A4-M1: unclosed <script> / <style> in scanJsRange must advance to endIdx rather than rewinding to tagObj.end
      const r99UnclosedScriptNest = scanMarkupContexts('export const A = () => <div><script>const a = "hi";', { filePath: "A.tsx" });
      assert.equal(r99UnclosedScriptNest.jsStringSpans.length, 1, "R99 A4-M1: unclosed nested <script> must scan string once");
      assert.equal(r99UnclosedScriptNest.proseSpans.length, 0, "R99 A4-M1: unclosed nested <script> body must not be treated as JSX prose");

      const r99UnclosedScriptTop = scanMarkupContexts('const a = <script>const s = "hi";', { filePath: "A.tsx" });
      assert.equal(r99UnclosedScriptTop.jsStringSpans.length, 1, "R99 A4-M1: unclosed top-level <script> must scan string once");
      assert.equal(r99UnclosedScriptTop.proseSpans.length, 0);

      const r99UnclosedStyleNest = scanMarkupContexts('export const A = () => <div><style>.a { content: "hi"; }', { filePath: "A.tsx" });
      assert.equal(r99UnclosedStyleNest.jsStringSpans.length, 0, "R99 A4-M1: unclosed nested <style> must not scan CSS strings as JS");
      assert.equal(r99UnclosedStyleNest.proseSpans.length, 0);

      const r99UnclosedStyleTop = scanMarkupContexts('const a = <style>.a { content: "hi"; }', { filePath: "A.tsx" });
      assert.equal(r99UnclosedStyleTop.jsStringSpans.length, 0, "R99 A4-M1: unclosed top-level <style> must not scan CSS strings as JS");
      assert.equal(r99UnclosedStyleTop.proseSpans.length, 0);

      // R100 A4-M1: // line comments inside <script> and <style lang="scss"> must stop before </script> / </style>
      const r100Html = [
        "<script>window.__BOOT__ = true; // inline boot flag</script>",
        "<style>",
        "  .btn { color: #ff00aa !important; }",
        "</style>",
        '<div style="color: #dead00 !important">Bad</div>',
        "",
      ].join("\n");
      const r100HtmlOpts = { filePath: "index.html", isMarkupSfc: true, braceExprs: false };
      const r100Stripped = stripCommentsPreservingLines(r100Html, r100HtmlOpts);
      assert.match(r100Stripped, /<\/script>/, "R100 A4-M1: // before </script> must preserve closing tag");
      assert.equal(
        (extractImportantStyleSurfacePreservingLines(r100Html, false, r100HtmlOpts).match(/!important\b/g) || []).length,
        2,
        "R100 A4-M1: downstream <style> and style= must keep both !important overrides"
      );
      assert.deepEqual(
        scanMarkupContexts(r100Html, r100HtmlOpts).openTags.map((t) => t.tag),
        ["script", "style", "div"],
        "R100 A4-M1: raw <script> scan must close at inline </script>"
      );
      assert.equal(extractRealStyleBlocks(r100Html, null, r100HtmlOpts).length, 1);
      assert.equal(
        parseInlineIgnores("<script>init();// boot</script><!-- dsaf-ignore dsaf/important-override -- intentional widget fallback -->", {
          filePath: "index.html",
        }).length,
        1,
        "R100 A4-M1: same-line HTML comment waiver after </script> must be preserved"
      );
      const r100VueScss = '<style lang="scss">.a { color: red !important; } // inline note</style>';
      const r100VueOpts = { filePath: "Comp.vue", isMarkupSfc: true, braceExprs: false, mustacheExprs: true };
      assert.equal(extractRealStyleBlocks(r100VueScss, null, r100VueOpts).length, 1);
      assert.match(extractImportantStyleSurfacePreservingLines(r100VueScss, false, r100VueOpts), /!important\b/);
      const r100Svelte = "<script>\nlet x = 1; // init</script>\n<div>Text {/* dsaf-ignore dsaf/hardcoded-color -- valid brand chart override */}</div>";
      assert.ok(scanMarkupContexts(r100Svelte, { isMarkupSfc: true, braceExprs: true, filePath: "Comp.svelte" }).jsxChildBraceStarts.size >= 1);
      assert.equal(parseInlineIgnores(r100Svelte, { filePath: "Comp.svelte" }).length, 1);

      const r100FallbackHtml = "<script>init(); // boot</script>Hello";
      assert.deepEqual(
        scanMarkupContexts(r100FallbackHtml, r100HtmlOpts).openTags.map((t) => t.tag),
        ["script"],
        "R100 A4-M1 fallbackClose: <script>init(); // boot</script>Hello must close cleanly when no later </script> follows"
      );
      const r100TwoScripts = "<script>a(); // note</script>\n<script>b();</script>";
      assert.equal(
        findScriptCloseRaw(r100TwoScripts, r100TwoScripts.indexOf(">") + 1, false)?.closeStart,
        r100TwoScripts.indexOf("</script>"),
        "R100 A4-M1: inline // note</script> must close at the first </script>, not a subsequent <script>"
      );

      // R100 A4-L1: multiline inline /* dsaf-ignore ... */ with code on both start and end lines must match findings on endLine
      const r100MultiInline = [
        "const ok = 1; /* dsaf-ignore dsaf/hardcoded-color -- brand palette",
        '   exception for legacy chart */ const bad = "#ff00aa";',
        'const line3 = "#112233";',
      ].join("\n");
      const r100Line2Res = applyIgnores(
        [{ file: "a.tsx", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#ff00aa" }],
        r100MultiInline,
        "a.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(r100Line2Res.waived.length, 1, "R100 A4-L1: multiline inline waiver must waive finding on closing endLine");
      assert.equal(r100Line2Res.active.length, 0);
      assert.equal(r100Line2Res.unusedIgnores.length, 0);
      const r100Line3Res = applyIgnores(
        [{ file: "a.tsx", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#112233" }],
        r100MultiInline,
        "a.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(r100Line3Res.waived.length, 0, "R100 A4-L1 negative: multiline inline waiver must not spill to line 3");
      assert.equal(r100Line3Res.unusedIgnores.length, 1);
      assert.match(r100Line3Res.unusedIgnores[0].message, /line 1\.\.2/);

      // R101 A4-M1 (findLineCommentStartOnLine multi-line /* ... */ quote), A4-L1 (`with` control paren), A4-M2 (findSvgBlockRanges fallback quotes), A4-M3 (CRLF \\\r\n line continuation)
      const r101McA = '{(() => {\n  return /* multi\n   "quote */ // real comment\n  /`/.test(x);\n})()} <div style={{ color: "#ff00aa" }} />';
      const r101McB = '<div data-x={a! /* multi\n "quote */ // real comment\n / 2} style={{ color: "#ff00aa" }} data-y={1 / 2} />';
      const r101McLong = `{(() => {\n  return /* ${"x".repeat(4200)}\n   "quote */ // real comment\n  /\`/.test(x);\n})()} <div style={{ color: "#ff00aa" }} />`;
      assert.equal(findBalancedDelimEndSimple(r101McA, 0, "{", "}", true), r101McA.indexOf("})()}") + 4, "R101 A4-M1 Repro A balanced end");
      assert.ok(scanMarkupContexts(r101McA, { filePath: "a.tsx" }).openTags.some((t) => t.tag === "div"));
      assert.equal(scanMarkupContexts(r101McB, { filePath: "a.tsx" }).openTags[0]?.exprSpans.length, 3, "R101 A4-M1 Repro B must preserve all 3 exprSpans");
      assert.ok(scanMarkupContexts(r101McLong, { filePath: "a.tsx" }).openTags.some((t) => t.tag === "div"), "R101 A4-M1 >4096 char block comment");

      const r101WithSrc = '<div data-x={(() => { with (o) /`/; a! // real comment\n / 2; })()} style={{ color: "#ff00aa" }} data-y={1 / 2} />';
      const r101WithCtx = scanMarkupContexts(r101WithSrc, { filePath: "a.tsx" });
      assert.equal(r101WithCtx.openTags[0]?.tag, "div", "R101 A4-L1: with (...) control paren must allow trailing /regex/");
      assert.equal(r101WithCtx.jsStringSpans.length, 1);

      const r101Svg1 = '<svg viewBox="0 0 24 24"><text>a <b don\'t</text><path fill="#ff00aa" /></svg>';
      assert.equal(findSvgBlockRanges(r101Svg1, { filePath: "a.tsx" }).length, 1, "R101 A4-M2 SVG prose apostrophe TSX");
      assert.equal(findSvgBlockRanges(r101Svg1, { isMarkupSfc: true, braceExprs: false, filePath: "a.html" }).length, 1, "R101 A4-M2 SVG prose apostrophe HTML");
      const r101Svg2 = '<svg viewBox="0 0 24 24"><text>a <b don\'t</text><path /></svg><p>won\'t</p><svg><rect /></svg>';
      assert.equal(findSvgBlockRanges(r101Svg2, { filePath: "a.tsx" }).length, 2, "R101 A4-M2 must find both SVG blocks across prose apostrophe");

      const r101CrlfSpoof = 'const s = "a \\\r\n// dsaf-ignore dsaf/non-token-spacing -- spoofed";\r\nconst c = "13px";';
      assert.deepEqual(parseInlineIgnores(r101CrlfSpoof, { filePath: "a.ts" }), [], "R101 A4-M3: CRLF string continuation must not spoof dsaf-ignore");

      const r101CrlfCssImp = extractImportantStyleSurfacePreservingLines('.a { content: "a \\\r\nhello"; color: #ff00aa !important; }', true, { filePath: "a.css" });
      assert.match(r101CrlfCssImp, /#ff00aa\s+!important/, "R101 A4-M3: CRLF string continuation must preserve trailing CSS !important");
      const r101CrlfCssFake = extractImportantStyleSurfacePreservingLines('.a { content: "a \\\r\n!important"; }', true, { filePath: "a.css" });
      assert.doesNotMatch(r101CrlfCssFake, /!important/, "R101 A4-M3: CRLF string continuation must mask !important inside string");

      const r101CrlfWaive = parseInlineIgnores('.a { content: "a \\\r\nhello"; /* dsaf-ignore dsaf/non-token-spacing -- real waiver reason */ }\r\n.b { padding: 13px; }', { filePath: "a.css" });
      assert.equal(r101CrlfWaive.length, 1, "R101 A4-M3: real CSS waiver after CRLF string continuation must parse");
      const r101CrlfBlank = blankCssCustomPropDeclsPreservingLines('.a {\r\n  --tok: "a \\\r\nhello";\r\n  color: rgb(1, 2, 3);\r\n}');
      assert.match(r101CrlfBlank, /color: rgb\(1, 2, 3\);/, "R101 A4-M3: blankCssCustomPropDecls must preserve next declaration after CRLF --tok");

      const r101CrlfScript = '<script>\r\nconst s = "a \\\r\n</script>";\r\nconst real = "#ff00aa";\r\n</script>';
      assert.equal(findScriptCloseRaw(r101CrlfScript, 8, false)?.closeStart, r101CrlfScript.lastIndexOf("</script>"), "R101 A4-M3: findScriptCloseRaw CRLF continuation");
      const r101CrlfStyle = '<style>\r\n.a { content: "a \\\r\n</style>"; }\r\n.b { color: #ff00aa; }\r\n</style>';
      assert.equal(findStyleCloseRaw(r101CrlfStyle, 7)?.closeStart, r101CrlfStyle.lastIndexOf("</style>"), "R101 A4-M3: findStyleCloseRaw CRLF continuation");
      const r101CrlfStripSrc = 'const s = "a \\\r\nhello"; const x = /* strip-block */ "#ff00aa"; // strip me\r\nconst y = 1;';
      const r101CrlfStrip = stripCommentsPreservingLines(r101CrlfStripSrc, { filePath: "a.ts" });
      assert.doesNotMatch(r101CrlfStrip, /strip me|strip-block/, "R101 A4-M3: stripCommentsPreservingLines CRLF continuation must strip comments after string");
      assert.match(r101CrlfStrip, /"#ff00aa"/, "R101 A4-M3: string after CRLF continuation must stay intact");
      assert.equal(scanMarkupContexts(r101CrlfStripSrc, { filePath: "a.ts" }).jsStringSpans.length, 2, "R101 A4-M3: scanMarkupContexts must keep 2 clean JS string spans across CRLF continuation");
    }

    // R102 regression tests (Area 4 A4-H1..A4-L3 + sister CRLF continuations)
    {
      const crlfCont = "\\" + "\r\n";
      const r102CommentTag = scanMarkupContexts("<div /* c */><span></span></div>", { filePath: "a.tsx" }).openTags;
      assert.equal(r102CommentTag.length, 2, "R102 A4-H1: open tag ending with block comment before > must still parse following tags");
      assert.equal(r102CommentTag[0].selfClosing, false, "R102 A4-H1: block comment before > must not mark open tag selfClosing");

      const r102NonNull = stripCommentsPreservingLines("const z = a /* c */ ! / 2; // strip me\nconst w = 1;", { filePath: "a.ts" });
      assert.doesNotMatch(r102NonNull, /strip me/, "R102 A4-H1: TS non-null ! after block comment must treat following / as division, not regex");
      assert.match(r102NonNull, /const w = 1;/, "R102 A4-H1: code after non-null division must remain intact");

      const r102CssUrl = maskCssUrlsPreservingLines(`a{background:url("x${crlfCont});color:#112233");color:#ff00aa}`, { filePath: "a.css" });
      assert.doesNotMatch(r102CssUrl, /#112233/, "R102 A4-M1: maskCssUrlsPreservingLines must keep full quoted url() masked across CRLF continuation");
      assert.match(r102CssUrl, /#ff00aa/, "R102 A4-M1: style after CRLF-continued url() must remain visible");

      const r102TokStrip = stripTokenBlocksPreservingLines(`:root{--x:"a${crlfCont}}";--c:#112233;} .b{color:#ff00aa}`, { filePath: "a.css" });
      assert.doesNotMatch(r102TokStrip, /#112233/, "R102 A4-M2: stripTokenBlocksPreservingLines must keep } inside CRLF-continued token string");
      assert.match(r102TokStrip, /#ff00aa/, "R102 A4-M2: rules after token block with CRLF-continued string must remain intact");

      const r102JsOuterSrc = `const s = "a${crlfCont}b\\"c"; const t = "#ff00aa";`;
      const r102JsOuter = computeJsOuterStringSpans(r102JsOuterSrc, { filePath: "a.ts" });
      assert.equal(r102JsOuter.length, 2, "R102 A4-M3: computeJsOuterStringSpans must keep 2 spans across CRLF continuation");
      assert.equal(r102JsOuterSrc.slice(r102JsOuter[1][0], r102JsOuter[1][1]), '"#ff00aa"', "R102 A4-M3: second outer string after CRLF continuation must align accurately");

      const r102BlankProps = blankStyledTemplateCustomPropsPreservingLines(
        `const x = css\`--a: \${"v${crlfCont};#112233"}; color: #ff00aa;\`;`,
        null,
        { filePath: "a.ts" }
      );
      assert.doesNotMatch(r102BlankProps, /#112233/, "R102 A4-L1: blankStyledTemplateCustomPropsPreservingLines must keep CRLF-continued expression inside custom prop");
      assert.match(r102BlankProps, /#ff00aa/, "R102 A4-L1: non-custom property after CRLF-continued expression must remain visible");

      const r102Important = extractImportantStyleSurfacePreservingLines(`.a{--x:"a${crlfCont}; !important"; color:#ff00aa;}`, true, { filePath: "a.css" });
      assert.doesNotMatch(r102Important, /!important/, "R102 A4-L2: extractImportantStyleSurfacePreservingLines must keep CRLF-continued string inside custom prop blanked");
      assert.match(r102Important, /#ff00aa/, "R102 A4-L2: following property must remain intact");

      const r102TsxGenSrc = `<Comp<"a${crlfCont}>"> x="1" /><div/>`;
      const r102TsxGenTags = scanMarkupContexts(r102TsxGenSrc, { filePath: "a.tsx" }).openTags;
      assert.equal(r102TsxGenTags.length, 2, "R102 A4-L3: TSX generic string with CRLF continuation must not prematurely close tag");
      assert.equal(r102TsxGenTags[0].end, r102TsxGenSrc.indexOf("<div/>"), "R102 A4-L3: open tag end must span past TSX generic CRLF continuation");

      const r102SvgSrc = `<svg data-x={"a${crlfCont}>"}><rect/></svg>`;
      const r102SvgRanges = findSvgBlockRanges(r102SvgSrc, { filePath: "a.tsx" });
      assert.equal(r102SvgRanges.length, 1, "R102 sister: findSvgBlockRanges must find single range across CRLF continuation");
      assert.equal(r102SvgRanges[0].end, r102SvgSrc.length, "R102 sister: SVG range must span full <svg> across CRLF continuation");

      const r102AstroSrc = `---\nconst s = "a${crlfCont}---";\nconst t = "<style>.bad{}</style>";\n---\n<style>.b{color:#ff00aa}</style>`;
      const r102AstroStyles = extractRealStyleBlocks(r102AstroSrc, null, { filePath: "a.astro", isAstro: true, isMarkupSfc: true });
      assert.equal(r102AstroStyles.length, 1, "R102 sister: Astro frontmatter CRLF continuation must not close frontmatter early");
      assert.equal(r102AstroStyles[0].text, ".b{color:#ff00aa}", "R102 sister: real Astro <style> after frontmatter must be extracted cleanly");
    }

    // R103 regression tests (Area 4 A4-H1..A4-M3)
    {
      const r103GenArrow = 'export const f = <Foo>(\n  a = x! // note `tick`\n  / fn(`a / g`)\n) => a;\nconst z = <svg><path /></svg>;';
      assert.deepEqual(
        scanMarkupContexts(r103GenArrow, { filePath: "A.tsx" }).openTags.map((t) => t.tag),
        ["svg", "path"],
        "R103 A4-H1: multiline TS generic arrow with ! // `tick` must not swallow subsequent <svg>"
      );
      assert.equal(findSvgBlockRanges(r103GenArrow, { filePath: "A.tsx" }).length, 1, "R103 A4-H1: findSvgBlockRanges must detect <svg> after multiline generic arrow");

      const r103ScriptSfc = `<script lang="tsx">\n${r103GenArrow}\n</script>\n<template><div>hi</div></template>`;
      assert.equal(
        scanMarkupContexts(r103ScriptSfc, { filePath: "A.vue", isMarkupSfc: true, braceExprs: true }).openTags.some((t) => t.tag === "div"),
        true,
        "R103 A4-H1: SFC <script lang='tsx'> must close cleanly after multiline generic arrow"
      );

      const r103ConstGenArrow = 'const g = <const T>(\n  a = x! // note `tick`\n  / fn(`a / g`)\n) => a;\nconst z = <svg><path /></svg>;';
      assert.equal(findSvgBlockRanges(r103ConstGenArrow, { filePath: "A.tsx" }).length, 1, "R103 A4-H1: <const T>(...) => a generic arrow must not break SVG scan");

      const r103LongTpl = `const msg = \`\n${"x".repeat(4200)}\n\`; const r = (x + a)! // note\n/ fn(\`a / g\`);\nexport const Icon = () => <svg><path /></svg>;`;
      assert.equal(findSvgBlockRanges(r103LongTpl, { filePath: "A.tsx" }).length, 1, "R103 A4-M1: >4096-byte multiline template literal must not break ! // rescan");

      const r103AwaitSvg = 'async function f() {\n  return (await // wait\n    <svg><path /></svg>);\n}';
      assert.equal(findSvgBlockRanges(r103AwaitSvg, { filePath: "A.tsx" }).length, 1, "R103 A4-M2: await // comment before <svg> must still detect SVG");

      const r103YieldDiv = 'function* g() {\n  const x = (yield // comment\n  <div>hello ) world</div>);\n}';
      assert.equal(
        scanMarkupContexts(r103YieldDiv, { filePath: "A.tsx" }).openTags.some((t) => t.tag === "div"),
        true,
        "R103 A4-M2: yield // comment before <div> must still detect JSX open tag"
      );

      const r103ArrowCmt = 'fn((x) => // arrow comment\n  <div>hello ) world</div>\n)';
      assert.equal(
        findBalancedDelimEndSimple(r103ArrowCmt, r103ArrowCmt.indexOf("("), "(", ")", true),
        r103ArrowCmt.lastIndexOf(")"),
        "R103 A4-M3: => // comment before JSX must keep JSX balanced inside parens"
      );

      const r103ArrowGap = `fn((x) => /* ${" ".repeat(520)} */ <div>hello ) world</div>)`;
      assert.equal(
        findBalancedDelimEndSimple(r103ArrowGap, r103ArrowGap.indexOf("("), "(", ")", true),
        r103ArrowGap.lastIndexOf(")"),
        "R103 A4-M3: => /* >512 spaces */ before JSX must preserve => lastSig"
      );

      const r103MultiStyleUrl = '<style lang="scss">\n  .hero { background: url(https://cdn.example.com/bg.png); }</style>\n<template><p>hi</p></template>';
      assert.deepEqual(
        scanMarkupContexts(r103MultiStyleUrl).openTags.map((t) => t.tag),
        ["style", "template", "p"],
        "R103 A4-M2: multiline <style> closing on url(https://...) line must still parse following <template>"
      );
    }

    // R104 regression tests (Area 4 A4-M1..A4-M5, A4-L1..A4-L2)
    {
      const crlf = "\\" + "\r\n";

      // A4-M1: blankCssCustomPropDeclsPreservingLines template-literal escape parity
      const r104TplProp = blankCssCustomPropDeclsPreservingLines('--x: "\\\\\\\\"; color: #ff00aa;', { allowTemplateExpr: true });
      assert.match(r104TplProp, /color:\s*#ff00aa;/, `R104 A4-M1: escaped backslash in template custom prop must not leave quote open: ${r104TplProp}`);
      const r104TplEscQ = blankCssCustomPropDeclsPreservingLines('--x: "\\\\" ; color: #bad;"; color: #ff00aa;', { allowTemplateExpr: true });
      assert.doesNotMatch(r104TplEscQ, /#bad/, "R104 A4-M1: template-escaped quote must stay inside custom prop");
      assert.match(r104TplEscQ, /color:\s*#ff00aa;/, "R104 A4-M1: trailing property after template-escaped quote must remain intact");

      // A4-M2: scanSimpleJsxTagEnd must reject TS generic constraints with extends
      for (const tsSrc of [
        'const f = <T extends "foo">(x: T) => x; // <button class="outline-none" />\nconst ok = 1;',
        'const g = <T extends { a: 1 }>(x: T) => x; // <button class="outline-none" />\nconst ok = 1;',
        'const h = <T extends Foo>(x: T) => x; // <button class="outline-none" /></T>\nconst ok = 1;',
      ]) {
        const stripped = stripCommentsPreservingLines(tsSrc, { filePath: "a.tsx" });
        assert.doesNotMatch(stripped, /outline-none/, `R104 A4-M2: TS generic extends constraint must not masquerade as JSX: ${tsSrc}`);
      }
      const jsxPos = stripCommentsPreservingLines('<Foo extends="bar">https://a.test</Foo>\n<Bar {...props}>https://b.test</Bar>', { filePath: "a.tsx" });
      assert.match(jsxPos, /https:\/\/a\.test/, "R104 A4-M2 positive: JSX extends= attribute must preserve body URL");
      assert.match(jsxPos, /https:\/\/b\.test/, "R104 A4-M2 positive: JSX spread attribute must preserve body URL");

      // A4-M3: isHtmlAttrAssign CRLF continuation
      const r104AttrSrc = `<div title={"a${crlf}} data-k=\\"x\\""} data-ok="1" /><span />`;
      const r104AttrTags = scanMarkupContexts(r104AttrSrc, { filePath: "a.tsx" }).openTags;
      assert.deepEqual(r104AttrTags.map((t) => t.tag), ["div", "span"], "R104 A4-M3: CRLF string inside JSX attr expr must not split tag");

      // A4-M4: hasCloseTagInSameScope CRLF continuation inside quote & template strings
      const r104CloseQ = `const f1 = <Foo>(a = "x${crlf}</Foo>") => a;\nconst b1 = <svg><path /></svg>;`;
      const r104CloseBt = `const f2 = <Foo>(a = \`x${crlf}</Foo>\`) => a;\nconst b2 = <svg><path /></svg>;`;
      assert.equal(findSvgBlockRanges(r104CloseQ, { filePath: "a.tsx" }).length, 1, "R104 A4-M4: CRLF in quoted default arg must not trigger fake </Foo> match");
      assert.equal(findSvgBlockRanges(r104CloseBt, { filePath: "a.tsx" }).length, 1, "R104 A4-M4: CRLF in template default arg must not trigger fake </Foo> match");

      // A4-M5: stripRawCssCommentsPreservingLines CRLF string continuation
      const r104RawCss = `.a { content: "a${crlf}/* keep */"; /* drop */ color: #ff00aa; }`;
      const r104RawOut = stripRawCssCommentsPreservingLines(r104RawCss);
      assert.equal(r104RawOut.length, r104RawCss.length, "R104 A4-M5: length must be preserved");
      assert.match(r104RawOut, /\/\* keep \*\//, "R104 A4-M5: /* keep */ inside CRLF-continued string must remain");
      assert.doesNotMatch(r104RawOut, /drop/, "R104 A4-M5: /* drop */ after CRLF-continued string must be stripped");

      // A4-L1: extractDangerouslySetInnerHtmlExprSpans, extractStyledAttrsStyleValueSpans, stripTrailingTsCastEnd CRLF
      const r104DngSpans = extractDangerouslySetInnerHtmlExprSpans(`<style dangerouslySetInnerHTML={{ __html: "a${crlf}}" }} />`);
      assert.equal(r104DngSpans.length, 1, "R104 A4-L1: dangerouslySetInnerHTML CRLF string continuation must yield 1 span");
      const r104AttrsStr = `p => { const s = "a${crlf}return"; return { style: { color: "#ff00aa" } }; }`;
      const r104AttrsSpans = extractStyledAttrsStyleValueSpans(r104AttrsStr, 0, r104AttrsStr.length, true);
      assert.equal(r104AttrsSpans.length, 1, "R104 A4-L1: styled attrs CRLF continuation must still extract style value span");
      const r104CastStr = `"hello${crlf} as string"`;
      assert.equal(stripTrailingTsCastEnd(r104CastStr, 0, r104CastStr.length), r104CastStr.length, "R104 A4-L1: CRLF string continuation must not trip TS cast stripper");

      // A4-L2: createOpenMarkupCursor must not treat non-SFC leading --- as Astro frontmatter
      const r104TsxDashes = '---\nconst x = 1; // <div class="outline-none" />\n---\nconst y = 2;';
      const r104TsxOut = stripCommentsPreservingLines(r104TsxDashes, { filePath: "a.tsx" });
      assert.doesNotMatch(r104TsxOut, /outline-none/, "R104 A4-L2: non-SFC .tsx leading --- must still strip JS comments");
      const r104AstroPathOut = stripCommentsPreservingLines('---\nconst a = 1; // strip-fm\n---\nhttps://example.com // keep-body\n', { filePath: "Page.astro" });
      assert.doesNotMatch(r104AstroPathOut, /strip-fm/, "R104 A4-L2: .astro filePath must still strip frontmatter comments");
      assert.match(r104AstroPathOut, /https:\/\/example\.com \/\/ keep-body/, "R104 A4-L2: .astro filePath without isMarkupSfc must preserve template body prose");
    }

    // R105 regression tests (Area 4 A4-H1, A4-H2, A4-M1, A4-L1)
    {
      // A4-H1: hasCloseTagInSameScope must ignore </T> inside JS comments
      for (const cmt of [
        '// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback for </T>',
        '/* dsaf-ignore dsaf/hardcoded-color -- workaround for </T> edge case */',
      ]) {
        const src = `export const id = <T>(x: T) => x;\n${cmt}\nconst c = "#ff00aa";\n`;
        assert.deepEqual(scanMarkupContexts(src, { filePath: "A.tsx" }).openTags, [], `R105 A4-H1: </T> in comment must not turn <T> into JSX (${cmt})`);
        assert.doesNotMatch(stripCommentsPreservingLines(src, { filePath: "A.tsx" }), /dsaf-ignore/, "R105 A4-H1: comment must be stripped");
        assert.equal(parseInlineIgnores(src, { filePath: "A.tsx" }).length, 1, "R105 A4-H1: waiver must be preserved");
      }

      // A4-H2: isTsNonNullBang must treat <T = ...>, <const T>, <in T>, <out T> as TS generics
      for (const hdr of [
        "export const id = <T = unknown>(x: T) => x;",
        "export const id = <const T>(x: T) => x;",
        "export const id = <in T>(x: T) => void 0;",
        "export const id = <out T>(x: T) => x;",
      ]) {
        const src = `${hdr}\nif (ok) !/\`/.test(s);\n// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#ff00aa";\n`;
        assert.doesNotMatch(stripCommentsPreservingLines(src, { filePath: "A.tsx" }), /dsaf-ignore/, `R105 A4-H2: ${hdr} must preserve !/regex/ disambiguation`);
        assert.equal(parseInlineIgnores(src, { filePath: "A.tsx" }).length, 1, `R105 A4-H2: ${hdr} must preserve trailing waiver`);
      }

      // A4-M1: findStyleCloseRaw with <style jsx>{...<span>Don't</span>...}</style>
      const r105StyleJsx = [
        "export const Page = () => (",
        "  <div>",
        '    <style jsx>{`${ok ? <span>Don\'t</span> : ""} .btn { color: #ff00aa !important; }`}</style>',
        '    <span style={{ color: "#123 !important" }} title="Example: #abcdef">Don\'t use #ff00aa</span>',
        "  </div>",
        ");",
      ].join("\n");
      assert.equal(extractRealStyleBlocks(r105StyleJsx, null, { filePath: "A.tsx" }).length, 1, "R105 A4-M1: must extract <style jsx> containing JSX apostrophe");
      assert.match(extractImportantStyleSurfacePreservingLines(r105StyleJsx, false, { filePath: "A.tsx" }), /!important/, "R105 A4-M1: must preserve !important");
      assert.ok(scanMarkupContexts(r105StyleJsx, { filePath: "A.tsx" }).openTags.some((t) => t.tag === "span"), "R105 A4-M1: must continue parsing subsequent JSX tags");
      assert.doesNotMatch(maskProseAndDocStringsPreservingLines(r105StyleJsx, { filePath: "A.tsx" }), /use #ff00aa/, "R105 A4-M1: must mask trailing JSX prose #ff00aa");

      // A4-L1: findCssCommentEnd in blankStyledTemplateCustomPropsPreservingLines with escaped \${
      const r105TplEsc = [
        "const S = styled.div`",
        "  /* Example: \\${props => props.bg */",
        "  --tok: #ff00aa;",
        "  color: var(--tok);",
        "`;",
      ].join("\n");
      const r105Blanked = blankStyledTemplateCustomPropsPreservingLines(r105TplEsc, null, { filePath: "A.tsx" });
      assert.doesNotMatch(r105Blanked, /#ff00aa/, `R105 A4-L1: escaped \\${"${"} inside CSS block comment must still close comment and blank --tok: ${r105Blanked}`);
    }

    // R106 regression tests (Area 4 A4-M1, A4-M2, A4-L1)
    {
      // A4-M1: scanCommentsPreservingLines must remain O(N) on long whitespace runs
      const tWs = performance.now();
      const wsOut = stripCommentsPreservingLines(" ".repeat(16000), { filePath: "a.ts" });
      const wsMs = performance.now() - tWs;
      assert.equal(wsOut.length, 16000, "R106 A4-M1: whitespace length must be preserved");
      assert.ok(wsMs < 200, `R106 A4-M1: whitespace scan must be linear (< 200ms), took ${wsMs.toFixed(1)}ms`);

      // C4: window slicing, the recent-results cache, the ASCII whitespace test and the bounded `//` search match the plain versions
      {
        const c4Src = "const a = 1; /* c1 */ const b = `x`; // tail\n".repeat(8);
        const c4Chars = c4Src.split("");
        const c4Masks = [];
        for (const m of c4Src.matchAll(/\/\*.*?\*\/|\/\/.*/g)) {
          maskRangePreservingLines(c4Chars, m.index, m.index + m[0].length);
          c4Masks.push([m.index, m.index + m[0].length, m[0].replace(/[^\n]/g, " ")]);
        }
        for (const [a, b] of [[0, c4Src.length], [5, 20], [15, 16], [30, 300], [50, 50], [300, 999]]) {
          assert.equal(maskedCharsStr(c4Src, c4Chars, c4Masks, a, b), c4Chars.slice(a, b).join(""), `C4: maskedCharsStr(${a}, ${b})`);
        }
        const c4First = scanCommentsPreservingLines(c4Src, false, false, { filePath: "a.ts" });
        const c4Again = scanCommentsPreservingLines(c4Src, true, false, { filePath: "a.ts" });
        assert.equal(c4First.tokens, null, "C4: tokens stay null when not requested");
        assert.equal(c4First.cleaned, c4Chars.join(""), "C4: scan masks both comment kinds");
        assert.equal(c4Again.cleaned, c4First.cleaned, "C4: cached scan returns the same mask");
        assert.equal(c4Again.tokens.length, 16, "C4: cached scan still returns comment tokens");
        c4Again.tokens.length = 0;
        assert.equal(scanCommentsPreservingLines(c4Src, true, false, { filePath: "a.ts" }).tokens.length, 16, "C4: callers get copies of cached tokens");
        for (let cu = 0; cu < 0x10000; cu++) {
          const c4Ch = String.fromCharCode(cu);
          if (isWsChar(c4Ch) !== /\s/.test(c4Ch)) assert.fail(`C4: isWsChar differs from \\s at U+${cu.toString(16)}`);
        }
        const c4Lines = "a = 1;\nb = 2; // c";
        assert.equal(findLineCommentStartOnLine(c4Lines, 0, 6, 0, false), -1, "C4: a // on a later line is not on this line");
        assert.equal(findLineCommentStartOnLine(c4Lines, 7, c4Lines.length, 0, false), 14, "C4: // on the line itself is found");
      }

      // A4-M2: hasCloseTagInSameScope & isMethodPreCtx on JSX prose with unmatched ), (, [
      const r106JsxCloseParen =
        'export function C() {\n  return (\n    <p>(note) {val} ) <span style={{ color: "#fff" }}>// keep</span></p>\n  );\n}\n';
      const r106Ctx1 = scanMarkupContexts(r106JsxCloseParen, { filePath: "A.tsx" });
      assert.ok(r106Ctx1.openTags.some((t) => t.tag === "p"), "R106 A4-M2: <p> with unmatched ) must parse");
      assert.ok(r106Ctx1.openTags.some((t) => t.tag === "span"), "R106 A4-M2: nested <span> after unmatched ) must parse");
      assert.match(stripCommentsPreservingLines(r106JsxCloseParen, { filePath: "A.tsx" }), /\/\/ keep<\/span><\/p>/, "R106 A4-M2: // keep inside JSX prose must be preserved");

      const r106WaiverSrc = [
        "export function C() {",
        "  return (",
        "    <p>(note) {val} )",
        "      {/* dsaf-ignore dsaf/hardcoded-color -- Approved gradient hex override */}",
        '      <span style={{ color: "#fff" }} />',
        "    </p>",
        "  );",
        "}",
      ].join("\n");
      const r106Ignores = parseInlineIgnores(r106WaiverSrc, { filePath: "A.tsx" });
      assert.equal(r106Ignores.length, 1, "R106 A4-M2: standalone waiver inside <p> with unmatched ) must parse");
      assert.equal(r106Ignores[0].isInline, false);
      assert.equal(r106Ignores[0].targetLine, 5);

      const r106ArrowProse =
        'export function C() {\n  return (\n    <p>(note) => ) <span style={{ color: "#fff" }}>// keep</span></p>\n  );\n}\n';
      assert.ok(scanMarkupContexts(r106ArrowProse, { filePath: "A.tsx" }).openTags.some((t) => t.tag === "span"), "R106 A4-M2: arrow-like prose inside <p> must preserve nested <span>");
      assert.match(stripCommentsPreservingLines(r106ArrowProse, { filePath: "A.tsx" }), /\/\/ keep<\/span><\/p>/);

      const r106UnmatchedOpen =
        'export function E() {\n  return (\n    <p>(note) {val} ( see [1 <span style={{ color: "#fff" }}>// keep</span></p>\n  );\n}\n';
      assert.ok(scanMarkupContexts(r106UnmatchedOpen, { filePath: "A.tsx" }).openTags.some((t) => t.tag === "span"), "R106 A4-M2: unmatched ( and [ in JSX prose must not break tag close");
      assert.match(stripCommentsPreservingLines(r106UnmatchedOpen, { filePath: "A.tsx" }), /\/\/ keep<\/span><\/p>/);

      // A4-M2 negative & scaling guards
      const r106TsNeg =
        'const f = <T>(x: T) => x as Array<Foo>;\n// dsaf-ignore dsaf/hardcoded-color -- approved </T> fallback token\nconst c = "#ff00aa";\n';
      assert.deepEqual(scanMarkupContexts(r106TsNeg, { filePath: "A.tsx" }).openTags, [], "R106 A4-M2: TS generic with Array<Foo> and // </T> must stay TS");
      assert.equal(parseInlineIgnores(r106TsNeg, { filePath: "A.tsx" }).length, 1, "R106 A4-M2: waiver after TS generic must remain active");
      const r106NestedCall = "<T>{(<T>(x: T) => x)(1)}</T>";
      assert.deepEqual(
        scanMarkupContexts(r106NestedCall, { filePath: "A.tsx" }).openTags.map((t) => t.tag),
        ["t"],
        "R106 A4-M2: outer <T> wrapping {(<T>(x: T) => x)(1)} must keep outer <T> and not pair inner generic"
      );
      const tRec = performance.now();
      scanMarkupContexts("<T>(x)=>".repeat(24) + "</T>", { filePath: "a.tsx" });
      const recMs = performance.now() - tRec;
      assert.ok(recMs < 200, `R106 A4-M2: repeated <T>(x)=> scan must not blow up (< 200ms), took ${recMs.toFixed(1)}ms`);

      // A4-L1: <script lang="tsx"> inside SFC must report inCodeContext() === true
      const r106Sfc1 = "<script lang=\"tsx\">\nfoo()\n'90s \\\n  // keep'; const secret = '#123456';\n</script>";
      const r106Sfc1Out = stripCommentsPreservingLines(r106Sfc1, { filePath: "A.vue", isMarkupSfc: true, braceExprs: false });
      assert.equal(r106Sfc1Out, r106Sfc1, "R106 A4-L1: ASI multiline single-quoted string in <script lang=\"tsx\"> must not trigger contraction mode");
      const r106Sfc2 =
        "<script lang=\"tsx\">\nfoo()\n'90s \\\n  retro /* dsaf-ignore dsaf/hardcoded-color -- approved brand override inside string literal */';\n</script>";
      assert.deepEqual(parseInlineIgnores(r106Sfc2, { filePath: "A.vue" }), [], "R106 A4-L1: waiver inside <script lang=\"tsx\"> multiline string must be ignored");
    }

    // R107 regression tests (Area 4 A4-1 unquoted SFC attrs & A4-2 generic <Comp<T>> JSX in isTsNonNullBang)
    {
      // A4-1: // and /* in HTML/Vue/Svelte/Astro unquoted attribute values must stay intact
      const r107SpoofHtml = '<a title=foo//dsaf-ignore dsaf/hardcoded-color -- spoof><div style="color: #ff00aa">x</div></a>\n';
      for (const [fp, braceExprs] of [
        ["index.html", false],
        ["App.vue", false],
        ["App.svelte", true],
      ]) {
        assert.equal(
          stripCommentsPreservingLines(r107SpoofHtml, { filePath: fp, isMarkupSfc: true, braceExprs }),
          r107SpoofHtml,
          `R107 A4-1 (${fp}): unquoted attr // must not be stripped as comment`
        );
        assert.deepEqual(
          parseInlineIgnores(r107SpoofHtml, { filePath: fp }),
          [],
          `R107 A4-1 (${fp}): unquoted attr // must not spoof dsaf-ignore waiver`
        );
      }

      const r107GlobHtml = '<div data-glob=src/*><button style="outline: none">x</button></div>\n';
      for (const [fp, braceExprs] of [
        ["index.html", false],
        ["App.svelte", true],
      ]) {
        assert.equal(
          stripCommentsPreservingLines(r107GlobHtml, { filePath: fp, isMarkupSfc: true, braceExprs }),
          r107GlobHtml,
          `R107 A4-1 (${fp}): unquoted attr /* must not open block comment`
        );
      }

      const r107PathHtml = '<a href=/foo/bar title="x/y"><div style="color: #ff00aa">x</div></a>\n';
      assert.equal(
        stripCommentsPreservingLines(r107PathHtml, { filePath: "index.html", isMarkupSfc: true, braceExprs: false }),
        r107PathHtml,
        "R107 A4-1: unquoted /foo/bar path attr must stay intact"
      );

      // A4-1 negatives: Svelte brace expressions & TSX open-tag comments must still be stripped
      assert.doesNotMatch(
        stripCommentsPreservingLines(
          '<div class={ok ? "a" : /* dsaf-ignore dsaf/hardcoded-color -- approved svelte expr waiver */ "b"} />\n',
          { filePath: "App.svelte", isMarkupSfc: true, braceExprs: true }
        ),
        /approved svelte expr waiver/,
        "R107 A4-1 negative: Svelte brace expression comment must still be stripped"
      );
      assert.doesNotMatch(
        stripCommentsPreservingLines(
          '<div /* dsaf-ignore dsaf/hardcoded-color -- approved jsx tag comment */ style={{ color: "#fff" }} />\n',
          { filePath: "A.tsx" }
        ),
        /approved jsx tag comment/,
        "R107 A4-1 negative: TSX open-tag comment must still be stripped"
      );

      // A4-2: generic JSX <Comp<T>> inside control headers in isTsNonNullBang
      for (const [label, head] of [
        ["top-level <Comp<T>>", "if (<Comp<T>>'</Comp>) !/`/.test(x);"],
        ["nested <Box><Box<T>></Box>'</Box>", "if (<Box><Box<T>></Box>'</Box>) !/`/.test(x);"],
        ["arrow type arg <Comp<(x: number) => void>>", "if (<Comp<(x: number) => void>>'</Comp>) !/`/.test(x);"],
        ["extends type arg <Comp<T extends Foo>>", "if (<Comp<T extends Foo>>'</Comp>) !/`/.test(x);"],
      ]) {
        const src = `${head}\n// dsaf-ignore dsaf/hardcoded-color -- brand fallback\nconst c = "#ff00aa";\n`;
        assert.doesNotMatch(
          stripCommentsPreservingLines(src, { filePath: "A.tsx" }),
          /brand fallback/,
          `R107 A4-2 (${label}): line 2 comment must be stripped`
        );
        const ig = parseInlineIgnores(src, { filePath: "A.tsx" });
        assert.equal(ig.length, 1, `R107 A4-2 (${label}): expected 1 ignore directive`);
        assert.equal(ig[0].targetLine, 3, `R107 A4-2 (${label}): expected targetLine=3`);
      }
    }

    // R108 regression tests (Area 4: JS regex { in cbBrace, .astro inference, and Floor severity clamping)
    {
      const r108RegexMultiline = 'const re = /{ `foo/;\n// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#fff";\n';
      assert.doesNotMatch(
        stripCommentsPreservingLines(r108RegexMultiline, { filePath: "a.js" }),
        /valid brand fallback/,
        "R108 A4-1: { in unambiguous JS regex must not suppress comment stripping on next line"
      );
      const r108RegexIg = parseInlineIgnores(r108RegexMultiline, { filePath: "a.js" });
      assert.equal(r108RegexIg.length, 1, "R108 A4-1: expected 1 inline ignore after /{ `foo/");
      assert.equal(r108RegexIg[0].targetLine, 3, "R108 A4-1: expected targetLine=3");
      assert.doesNotMatch(
        stripCommentsPreservingLines('const re = /{ "foo/; // dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\n', { filePath: "a.js" }),
        /valid brand fallback/,
        "R108 A4-1: /{ \"foo/ must not keep trailing inline comment unstripped"
      );
      assert.doesNotMatch(
        stripCommentsPreservingLines('function f() { /{ `foo/.test(x);\n// strip-me\n}\n', { filePath: "a.js" }),
        /strip-me/,
        "R108 A4-1: known JS block /{ `foo/.test(x) must still strip subsequent comments"
      );

      const r108AstroScript = '<p>Press `backtick</p>\n<script>if (ok) !/a`"/.test(x);\n// strip-me\n</script>\n<style>.a{color:red;}</style>\n';
      const r108AstroStripped = stripCommentsPreservingLines(r108AstroScript, { filePath: "Page.astro" });
      assert.doesNotMatch(r108AstroStripped, /strip-me/, "R108 A4-2: .astro <script> without isMarkupSfc must still strip JS comments");
      assert.match(r108AstroStripped, /Press `backtick/, "R108 A4-2: .astro markup prose backtick must remain intact");

      const r108AstroStyle = '---\nconst msg = "<style>.a{color:#111 !important}</style>";\n---\n<style>.b{color:#ff00aa !important;}</style>\n';
      const r108StyleBlocks = extractRealStyleBlocks(r108AstroStyle, null, { filePath: "Page.astro" });
      assert.equal(r108StyleBlocks.length, 1, "R108 A4-2: .astro filePath must infer SFC and extract 1 real <style> block");
      assert.equal(r108StyleBlocks[0].isJsxStyle, false, "R108 A4-2: .astro <style> must not be marked isJsxStyle");
      assert.match(r108StyleBlocks[0].text, /\.b\b/, "R108 A4-2: extracted .astro style block must be .b");
      const r108ImpSurface = extractImportantStyleSurfacePreservingLines(r108AstroStyle, false, { filePath: "Page.astro" });
      assert.match(r108ImpSurface, /#ff00aa !important/, "R108 A4-2: .astro real <style> !important must be preserved");
      assert.doesNotMatch(r108ImpSurface, /#111 !important/, "R108 A4-2: .astro frontmatter string <style> must not leak");

      const r108AstroSvg = '---\nconst fake = "<svg><path /></svg>";\n---\n<svg viewBox="0 0 10 10"><path /></svg>\n';
      assert.equal(
        findSvgBlockRanges(r108AstroSvg, { filePath: "Page.astro" }).length,
        1,
        "R108 A4-2: .astro filePath must ignore frontmatter string <svg> and detect 1 real <svg>"
      );

      const r108FloorFindings = [
        { file: "src/a.css", line: 1, ruleId: "DSAF/NO-TRANSITION-ALL", tier: "reflex", severity: "warning", message: "bad transition" },
        { file: "src/a.css", line: 2, ruleId: "dsaf/custom-floor", tier: "floor", severity: "warning", message: "custom floor" },
      ];
      const r108Sarif = formatSarif(r108FloorFindings);
      assert.equal(r108Sarif.runs[0].results.length, 2);
      for (const res of r108Sarif.runs[0].results) {
        assert.equal(res.level, "error", `R108 A4-3: SARIF result level for ${res.ruleId} must clamp to error`);
        assert.equal(res.properties.tier, "floor", `R108 A4-3: SARIF tier for ${res.ruleId} must be floor`);
      }
      for (const rule of r108Sarif.runs[0].tool.driver.rules) {
        assert.equal(rule.defaultConfiguration.level, "error", `R108 A4-3: SARIF rule level for ${rule.id} must clamp to error`);
        assert.equal(rule.properties.tier, "floor", `R108 A4-3: SARIF rule tier for ${rule.id} must be floor`);
      }
      const r108GhLines = formatGithubAnnotations(r108FloorFindings).split("\n");
      assert.equal(r108GhLines.length, 2, "R108 A4-3: expected 2 GitHub annotation lines");
      for (const line of r108GhLines) {
        assert.ok(line.startsWith("::error "), `R108 A4-3: GitHub Floor annotation must use ::error (${line})`);
        assert.match(line, /\[FLOOR\]/, `R108 A4-3: GitHub Floor annotation must include [FLOOR] (${line})`);
      }
    }

    // R109 regression tests (Area 4: HTML-attr slash regex gating + literal backslash in scanSimpleJsxTagEnd attrs)
    {
      const r109RegexIgSrc =
        'const ok = /<div\\s+class="/.test(html) ? "<a>" : "<b>"; // dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#ff00aa";\n';
      assert.doesNotMatch(
        stripCommentsPreservingLines(r109RegexIgSrc, { filePath: "a.ts" }),
        /valid brand fallback/,
        "R109 A4-1: unambiguous JS regex matching HTML attr prefix must not suppress trailing comment"
      );
      const r109RegexIg = parseInlineIgnores(r109RegexIgSrc, { filePath: "a.ts" });
      assert.equal(r109RegexIg.length, 1, "R109 A4-1: trailing dsaf-ignore after /<div\\s+class=\"/ must be parsed");

      const r109RegexTruncSrc = 'const re = /<div\\s+class="/; const hint = "/* >";\nexport const c = "#ff00aa";\n';
      assert.match(
        stripCommentsPreservingLines(r109RegexTruncSrc, { filePath: "a.ts" }),
        /export const c = "#ff00aa";/,
        "R109 A4-1: /<div\\s+class=\"/ before string containing /* > must not swallow remainder of file"
      );

      assert.doesNotMatch(
        stripCommentsPreservingLines(
          'function f() { /<div\\s+class="/.test(html) ? "<a>" : "<b>"; // strip-me\n}\n',
          { filePath: "a.ts" }
        ),
        /strip-me/,
        "R109 A4-1: statement-start regex /<div\\s+class=\"/.test(...) must still strip trailing comment"
      );

      const r109HtmlLinkOut = stripCommentsPreservingLines(
        'export const L = ({ a }: { a: number }) => <div>{a} / <a href="/.well-known">W</a></div>; // strip-me\n',
        { filePath: "A.tsx" }
      );
      assert.doesNotMatch(r109HtmlLinkOut, /strip-me/, "R109 A4-1 negative: real JSX <a href=\"/.well-known\"> must strip trailing comment");
      assert.match(r109HtmlLinkOut, /\/\.well-known/, "R109 A4-1 negative: real JSX <a href=\"/.well-known\"> path must stay intact");

      const r109BalInput = '{(<span title="\\" />)! // c\n / fn("a / b")}';
      assert.equal(
        findBalancedDelimEndSimple(r109BalInput, 0, "{", "}", true),
        r109BalInput.length - 1,
        "R109 A4-2: trailing backslash in JSX string attr must not escape closing quote in findBalancedDelimEndSimple"
      );
      const r109BsIgSrc =
        'export const A = () => <div>{(<span title="\\" />)! // dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\n  / fn("a / b")}</div>;\n';
      assert.doesNotMatch(
        stripCommentsPreservingLines(r109BsIgSrc, { filePath: "A.tsx" }),
        /valid brand fallback/,
        "R109 A4-2: comment after (<span title=\"\\\" />)! must still be stripped"
      );
      assert.equal(
        parseInlineIgnores(r109BsIgSrc, { filePath: "A.tsx" }).length,
        1,
        "R109 A4-2: dsaf-ignore after (<span title=\"\\\" />)! must be parsed"
      );
      const r109BsSvgSrc =
        'const x = (<span title="\\" />)! // comment\n  / fn(`a / b`);\nexport const Icon = () => <svg><path fill="#ff00aa" /></svg>;\n';
      const r109Tags = scanMarkupContexts(r109BsSvgSrc, { filePath: "A.tsx" }).openTags.map((t) => t.tag);
      assert.ok(r109Tags.includes("svg") && r109Tags.includes("path"), `R109 A4-2: expected svg & path tags, got ${r109Tags}`);
      assert.equal(findSvgBlockRanges(r109BsSvgSrc, { filePath: "A.tsx" }).length, 1, "R109 A4-2: trailing <svg> must be preserved");
    }

    // R116 regression tests (Area 4/Area 3 shared: Stylis // line comments & // dsaf-ignore in CSS templates and <style jsx>)
    {
      const r116TplOut = stripCssCommentsInTemplatePreservingLines(
        [
          ".x {",
          "  // width: 100vw;",
          "  // TODO {",
          "  background-image: url(https://cdn.example.com/a.png);",
          "  mask-image: url(//cdn.example.com/a.png);",
          "  border-image: url(https://cdn.example.com/${id}/a.png);",
          '  content: "//quoted";',
          "}",
        ].join("\n")
      );
      assert.doesNotMatch(r116TplOut, /100vw|TODO/, "R116: stripCssCommentsInTemplatePreservingLines must strip Stylis // comments");
      assert.match(r116TplOut, /https:\/\/cdn\.example\.com\/a\.png/, "R116: must preserve url(https://...)");
      assert.match(r116TplOut, /url\(\/\/cdn\.example\.com\/a\.png\)/, "R116: must preserve protocol-relative url(//...)");
      assert.match(r116TplOut, /https:\/\/cdn\.example\.com\/\$\{id\}\/a\.png/, "R116: must preserve interpolated url(https://...)");
      assert.match(r116TplOut, /"\/\/quoted"/, "R116: must preserve // inside CSS strings");

      const r116StyleJsxBlk = cleanStyleBlockTextPreservingLines(
        "{\`\n  // /* unclosed\n  // don't\n  .x { outline: none; }\n\`}",
        true
      );
      assert.doesNotMatch(r116StyleJsxBlk, /unclosed|don't/, "R116: cleanStyleBlockTextPreservingLines must strip Stylis // comments in <style jsx>");
      assert.match(r116StyleJsxBlk, /\.x\s*\{\s*outline:\s*none;\s*\}/, "R116: // /* unclosed must not swallow trailing CSS rule");

      const r116StyledImp = extractImportantStyleSurfacePreservingLines(
        [
          'import styled from "styled-components";',
          "const B = styled.button\`",
          "  // color: #112233 !important;",
          "  background: url(https://example.com/a.png);",
          "  color: #112233 !important;",
          "\`;",
          "const C = css(\`",
          "  // color: #112233 !important;",
          "  mask: url(//cdn.example.com/a.png);",
          "  color: #112233 !important;",
          "\`);",
        ].join("\n"),
        false,
        { filePath: "a.tsx" }
      );
      assert.equal((r116StyledImp.match(/!important/g) || []).length, 2, `R116: expected only 2 un-commented !important occurrences, got: ${r116StyledImp}`);
      assert.equal((r116StyledImp.match(/#112233/g) || []).length, 2, `R116: expected only 2 un-commented #112233 occurrences, got: ${r116StyledImp}`);

      const r116IgStyled = [
        'import styled from "styled-components";',
        "const B = styled.button\`",
        "  // dsaf-ignore dsaf/hardcoded-color -- temporary legacy token migration",
        "  color: #112233;",
        "\`;",
        "export const C = () => <style jsx>{\`",
        "  // dsaf-ignore dsaf/hardcoded-color -- temporary legacy token migration",
        "  .x { color: #112233; }",
        "\`}</style>;",
      ].join("\n");
      const r116Dirs = parseInlineIgnores(r116IgStyled, { filePath: "a.tsx" });
      assert.equal(r116Dirs.length, 2, `R116: expected 2 // dsaf-ignore directives in CSS templates, got ${r116Dirs.length}`);
      assert.deepEqual(
        r116Dirs.map((d) => [d.ruleId, d.targetLine]),
        [
          ["dsaf/hardcoded-color", 4],
          ["dsaf/hardcoded-color", 8],
        ],
        "R116: // dsaf-ignore directives inside styled and <style jsx> must target next CSS line"
      );
    }

    // R117 regression tests (Area 4: generic comments, unified tpl/JSX stack in findLineCommentStartOnLine, comments in isInsideOpenMarkupChildren)
    {
      const r117Gen = 'const Title = styled.h1<Props /* ) */>`color: "#112233";`;\n';
      const r117GenBt = r117Gen.indexOf("`");
      assert.equal(endsWithGenericTaggedTemplate(r117Gen, r117GenBt), true, "R117: endsWithGenericTaggedTemplate must skip /* ) */ comment");
      assert.equal(canStartJsTemplateLiteral(r117Gen, r117GenBt), true, "R117: canStartJsTemplateLiteral must skip /* ) */ comment in generic");
      assert.deepEqual(
        scanMarkupContexts(r117Gen, { filePath: "A.tsx" }).jsStringSpans.map(([a, b]) => r117Gen.slice(a, b)),
        ['`color: "#112233";`'],
        "R117: generic /* ) */ must span full template literal rather than inner quoted string"
      );

      const r117MultiGen = [
        "const Card = styled.div<",
        "  Props // )",
        "  /* > // ) */",
        "> /* tail */ `color: #112233;`;",
        "",
      ].join("\n");
      assert.equal(endsWithGenericTaggedTemplate(r117MultiGen, r117MultiGen.indexOf("`")), true, "R117: multiline generic with // ) and /* > // ) */ must resolve");

      const r117Astro = [
        "---",
        "const Box = styled.div<Props /* ) */>`",
        "---",
        "`;",
        "// dsaf-ignore dsaf/hardcoded-color -- real frontmatter waiver",
        'const c = "#ff00aa";',
        "---",
        "<div>Hello</div>",
        "",
      ].join("\n");
      assert.equal(parseInlineIgnores(r117Astro, { filePath: "Page.astro" }).length, 1, "R117: Astro frontmatter waiver after generic /* ) */ template must parse");
      assert.doesNotMatch(stripCommentsPreservingLines(r117Astro, { filePath: "Page.astro" }), /real frontmatter waiver/);

      const r117TplJsx = 'const x = `a ${<div>{"}"}</div>}` + (y)! // note\n  / fn("a / `");\nconst c = "#ff00aa";\n';
      const r117TplCtx = scanMarkupContexts(r117TplJsx, { filePath: "A.tsx" });
      assert.ok(r117TplCtx.jsStringSpans.some(([a, b]) => r117TplJsx.slice(a, b) === '"#ff00aa"'), "R117: ${<div>{\"}\"}</div>} must not corrupt trailing string spans");
      const r117BalExpr = '{const x = `a ${<div>{"}"}</div>}` + (y)! // note\n  / fn("a / }");}';
      assert.equal(findBalancedDelimEndSimple(r117BalExpr, 0, "{", "}", true), r117BalExpr.length - 1, "R117: findBalancedDelimEndSimple must match outer }");
      const r117SvgSrc = 'const x = `a ${<div>{"}"}</div>}` + (y)! // note\n  / fn("a / `");\nconst Icon = () => <svg><path fill="#ff00aa" /></svg>;\n';
      assert.equal(findSvgBlockRanges(r117SvgSrc, { filePath: "A.tsx" }).length, 1, "R117: trailing <svg> after ${<div>{\"}\"}</div>} must be preserved");

      for (const [label, src] of [
        ["line comment <Box /> // <div>", "const a = <Box />;\n// <div>\nconst s = `hello`;\n"],
        ["JSX brace comment {/* <span> */}", "const el = <div>{/* <span> */}<span /></div>;\nconst s = `hello`;\n"],
        ["inline block comment /* <span> */", "<div data-x={() => { /* <span> */ return `hello`; }} />\n"],
      ]) {
        assert.equal(canStartJsTemplateLiteral(src, src.indexOf("`")), true, `R117 (${label}): expected true`);
      }
      const r117InChild = "const el = <div>hello `world`</div>;\n";
      assert.equal(canStartJsTemplateLiteral(r117InChild, r117InChild.indexOf("`")), false, "R117 neg: backtick inside open JSX children must return false");
    }

    // R119 regression tests (Area 4: bounded-rewind template parity in findLineCommentStartOnLine & same-line close tags in hasCloseTagInSameScope)
    {
      const pad4k = "const p = 1;\n".repeat(360);
      const pad1k = "line\n".repeat(200);

      const f1Html = `<script>\nconst tpl = \`start\n/*\`;\n${pad4k}const y = (a)!\n  // real comment\n  / fn(\`a / (1)\`);\n</script>\n<p>Keep // prose</p>\n`;
      const f1HtmlClose = findScriptCloseRaw(f1Html, f1Html.indexOf("<script>") + "<script>".length, false);
      assert.ok(f1HtmlClose && f1HtmlClose.closeStart === f1Html.indexOf("</script>"), "R119 1a: findScriptCloseRaw must close cleanly past >4KB prior template");
      assert.match(stripCommentsPreservingLines(f1Html, { filePath: "Page.html" }), /<p>Keep \/\/ prose<\/p>/, "R119 1a: HTML prose after </script> must remain intact");

      const f1Tsx = `const tpl = \`start\n/*\`;\n${pad4k}const y = (a)!\n  // real comment\n  / fn(\`a / (1)\`);\nexport const Card = () => <div><svg><path fill="#ff00aa" /></svg></div>;\n`;
      assert.ok(scanMarkupContexts(f1Tsx, { filePath: "A.tsx" }).openTags.length >= 3, "R119 1a: TSX openTags past >4KB template + /* must parse");
      assert.equal(findSvgBlockRanges(f1Tsx, { filePath: "A.tsx" }).length, 1, "R119 1a: TSX <svg> past >4KB template + /* must be preserved");

      const f1StyleTsx = `const s = \`start\n<style>\`;\n${pad4k}const y = (a)!\n  // real comment </style>\n  / fn(\`a / (1)\`);\nexport const Card = () => <div style={{ color: "#ff00aa !important" }} />;\n`;
      assert.ok(scanMarkupContexts(f1StyleTsx, { filePath: "A.tsx" }).openTags.length >= 1, "R119 1b: <style> inside >4KB template must not poison downstream // </style>");

      const f1CloseTsx = `const tpl = \`start\n${pad4k}end\`;\nconst y = (a)!\n/* note */ // real comment\n  / fn(\`a / (1)\`);\nexport const Card = () => <div style={{ color: "#ff00aa !important" }} />;\n`;
      assert.ok(scanMarkupContexts(f1CloseTsx, { filePath: "A.tsx" }).openTags.length >= 1, "R119 1c: */ // comment after closed >4KB template must keep openTags");

      const f1TaggedTpl = `const tpl = \`start\n${pad1k}end\`;\nconst x = sql<Row /* ) */ // )\n>\`SELECT 1\`;\n`;
      assert.equal(endsWithGenericTaggedTemplate(f1TaggedTpl, f1TaggedTpl.indexOf("`SELECT")), true, "R119 1c: endsWithGenericTaggedTemplate must handle >1KB prior template");

      const f2Slash = 'export const V = () => <p>(x: number) => item // ok</p>;\n';
      assert.equal(scanMarkupContexts(f2Slash, { filePath: "V.tsx" }).openTags.length, 1, "R119 2a: <p>(x: number) => item // ok</p> must open <p>");
      assert.match(stripCommentsPreservingLines(f2Slash, { filePath: "V.tsx" }), /\/\/ ok<\/p>;/, "R119 2a: // ok inside JSX prose must stay intact");

      const f2SlashCode = 'export const V = () => <code>(x: number) => `bg-[#ff00aa]` // ok</code>;\n';
      assert.doesNotMatch(maskProseAndDocStringsPreservingLines(f2SlashCode, { filePath: "Docs.tsx" }), /bg-\[#ff00aa\]/, "R119 2a: <code> prose with // must stay masked");

      const f2Quote = 'const arr = [<p>(x: number) => "alpha</p>, "beta"];\n';
      assert.equal(scanMarkupContexts(f2Quote, { filePath: "V.tsx" }).openTags.length, 1, "R119 2b: quote crossing </p> must still open <p>");
      assert.match(maskProseAndDocStringsPreservingLines(f2Quote, { filePath: "V.tsx" }), /, "beta"\];/, "R119 2b: trailing array string after </p> must stay intact");

      const f2Block = 'const arr = [<p>(x: number) => /* a</p>, "/* b */"];\n';
      assert.equal(scanMarkupContexts(f2Block, { filePath: "V.tsx" }).openTags.length, 1, "R119 2b: /* crossing </p> must still open <p>");

      const f2Ignore = 'export const V = () => <p>(x: number) => /* dsaf-ignore dsaf/hardcoded-color -- spoofed inside jsx prose */ item // ok</p>;\n';
      assert.deepEqual(parseInlineIgnores(f2Ignore, { filePath: "V.tsx" }), [], "R119 2c: spoofed dsaf-ignore inside JSX prose must be rejected");
    }

    {
      // R120 regression tests (Area 4: generic JSX tag in scanSimpleJsxTagEnd + JS regex skipping in hasCloseTagInSameScope)
      const r120Brace = [
        "export const App = () => (",
        "  <div>",
        "    {(() => {",
        "      const y = (<Comp<T>>Don't</Comp>)! // dsaf-ignore dsaf/hardcoded-color -- valid brand fallback",
        "        / fn(`a / b`);",
        "      /* dsaf-ignore dsaf/important-override -- real waiver inside expr */",
        '      return <span style={{ color: "#ff00aa !important" }} />;',
        "    })()}",
        "  </div>",
        ");",
        "",
      ].join("\n");
      const openOuterBrace = r120Brace.indexOf("{(()");
      assert.equal(
        findBalancedDelimEndSimple(r120Brace, openOuterBrace, "{", "}", true),
        r120Brace.indexOf("})()}") + 4,
        "R120 1.1: <Comp<T>>Don't</Comp> must allow outer JSX brace expression to balance"
      );
      const r120Stripped = stripCommentsPreservingLines(r120Brace, { filePath: "A.tsx" });
      assert.doesNotMatch(r120Stripped, /dsaf-ignore dsaf\/hardcoded-color/, "R120 1.1: line comment after (<Comp<T>>Don't</Comp>)! must strip");
      assert.doesNotMatch(r120Stripped, /dsaf-ignore dsaf\/important-override/, "R120 1.1: block comment inside generic-JSX expr must strip");
      const r120Ignores = parseInlineIgnores(r120Brace, { filePath: "A.tsx" });
      assert.equal(r120Ignores.length, 2, `R120 1.1: expected 2 inline ignores, got ${r120Ignores.length}`);
      assert.deepEqual(
        r120Ignores.map((d) => d.ruleId).sort(),
        ["dsaf/hardcoded-color", "dsaf/important-override"],
        "R120 1.1: both dsaf-ignore directives must be extracted"
      );

      const r120Svg = [
        "const f = (<Comp<T>>Don't</Comp>)! // note",
        "  / fn(`a / b`);",
        'export const C = () => <svg><path fill="#ff00aa" /></svg>;',
        "",
      ].join("\n");
      assert.equal(findSvgBlockRanges(r120Svg, { filePath: "A.tsx" }).length, 1, "R120 1.2: <svg> after <Comp<T>>Don't</Comp> must be preserved");
      const r120SvgTags = scanMarkupContexts(r120Svg, { filePath: "A.tsx" }).openTags.map((t) => t.tag);
      for (const expectedTag of ["comp", "svg", "path"]) {
        assert.ok(r120SvgTags.includes(expectedTag), `R120 1.2: openTags must include '${expectedTag}', got ${JSON.stringify(r120SvgTags)}`);
      }

      const r120RegexQuote = 'const fn = <Foo>(x: Foo) => /"/.test(x) ? "#ff00aa" : "</Foo>";\n';
      assert.deepEqual(scanMarkupContexts(r120RegexQuote, { filePath: "A.tsx" }).openTags, [], "R120 2.1: <Foo>(x: Foo) => /\"/.test(x) ... must not open JSX tag");
      assert.match(maskProseAndDocStringsPreservingLines(r120RegexQuote, { filePath: "A.tsx" }), /"#ff00aa"/, "R120 2.1: ternary branch #ff00aa must remain intact");

      const r120RegexBt = [
        "const fn = <Foo>(x: Foo) => /`/.test(x)",
        '  ? "#ff00aa" // dsaf-ignore dsaf/hardcoded-color -- valid brand fallback',
        "  : `</Foo>`;",
        "const ok = ``;",
        "",
      ].join("\n");
      assert.deepEqual(scanMarkupContexts(r120RegexBt, { filePath: "A.tsx" }).openTags, [], "R120 2.2: <Foo>(x: Foo) => /`/ ... must not open JSX tag");
      const r120RegexBtIgnores = parseInlineIgnores(r120RegexBt, { filePath: "A.tsx" });
      assert.equal(r120RegexBtIgnores.length, 1, "R120 2.2: line 2 dsaf-ignore must be extracted");
      assert.equal(r120RegexBtIgnores[0].ruleId, "dsaf/hardcoded-color");
      assert.equal(r120RegexBtIgnores[0].line, 2);
      assert.doesNotMatch(stripCommentsPreservingLines(r120RegexBt, { filePath: "A.tsx" }), /dsaf-ignore dsaf\/hardcoded-color/, "R120 2.2: line 2 comment must strip");
      assert.match(maskProseAndDocStringsPreservingLines(r120RegexBt, { filePath: "A.tsx" }), /"#ff00aa"/, "R120 2.2: line 2 #ff00aa must remain intact");

      const r120NegSlash = "export const V = () => <p>(x: number) => /a</p> / b;\n";
      assert.equal(scanMarkupContexts(r120NegSlash, { filePath: "V.tsx" }).openTags.length, 1, "R120 neg: <p>(x: number) => /a</p> / b must still open <p>");
    }

    {
      // R122 regression tests (Area 4: multiline JSX rewind + opening-tag comments + forward tsNonNull tracking in findLineCommentStartOnLine)
      const r122Src1 = [
        "export function App(measure: (el: any) => number | null) {",
        "  const ratio = measure(<div>",
        "    Don't</div>)! // convert to base",
        "    / getScale(`a / b`);",
        "  return (",
        "    <>",
        "      <style jsx>{`.a { color: #ff00aa !important; }`}</style>",
        "      <p>Prose #123456</p>",
        '      <svg viewBox="0 0 10 10"><path d="M0 0" /></svg>',
        "    </>",
        "  );",
        "}",
        "",
      ].join("\n");
      assert.equal(
        skipJsRegexInExpr(r122Src1, r122Src1.indexOf("/ getScale"), "!", 0, true, true),
        -1,
        "R122 1: division after multiline <div>\\nDon't</div>)! // comment must not parse as regex"
      );
      const r122Tags1 = scanMarkupContexts(r122Src1, { filePath: "App.tsx" }).openTags.map((t) => t.tag);
      for (const expectedTag of ["div", "style", "p", "svg", "path"]) {
        assert.ok(r122Tags1.includes(expectedTag), `R122 1: openTags must include '${expectedTag}', got ${JSON.stringify(r122Tags1)}`);
      }
      assert.equal(findSvgBlockRanges(r122Src1, { filePath: "App.tsx" }).length, 1, "R122 1: <svg> must be detected");
      assert.equal(extractRealStyleBlocks(r122Src1, null, { filePath: "App.tsx" }).length, 1, "R122 1: <style jsx> block must be detected");
      assert.ok(
        !maskMarkupProsePreservingLines(r122Src1, { filePath: "App.tsx" }).includes("#123456"),
        "R122 1: <p>Prose #123456</p> must be masked"
      );

      const r122Src2 = [
        "const preamble = `ok`;",
        "export function App(measure: (el: any) => number | null) {",
        "  const ratio = measure(<div",
        "    // comment inside opening tag",
        '    id="x">Don\'t</div>)! // convert to base',
        "    / getScale(`a / b`);",
        '  return <svg viewBox="0 0 10 10"><path d="M0 0" /></svg>;',
        "}",
        "",
      ].join("\n");
      assert.equal(
        skipJsRegexInExpr(r122Src2, r122Src2.indexOf("/ getScale"), "!", 0, true, true),
        -1,
        "R122 2: multiline <div // comment> must track JSX body across closing apostrophe line"
      );
      assert.equal(findSvgBlockRanges(r122Src2, { filePath: "App.tsx" }).length, 1, "R122 2: trailing <svg> must be preserved");

      const r122Src3 = [
        "export function App(measure: (el: any) => number | null) {",
        '  const ratio = measure(<div id="x" /* trailing cmt */>Don\'t</div>)! // note',
        "    / getScale(`a / b`);",
        '  return <svg viewBox="0 0 10 10"><path d="M0 0" /></svg>;',
        "}",
        "",
      ].join("\n");
      assert.equal(
        skipJsRegexInExpr(r122Src3, r122Src3.indexOf("/ getScale"), "!", 0, true, true),
        -1,
        "R122 3: trailing block comment before > must not mark <div> as self-closing"
      );
      assert.equal(findSvgBlockRanges(r122Src3, { filePath: "App.tsx" }).length, 1, "R122 3: trailing <svg> must be preserved");

      const r122Src4 = [
        "const a = foo()! // early return",
        "  / bar(`x / y`);",
        "export function App(measure: (el: any) => number | null) {",
        "  const ratio = measure(<div>",
        "    Don't</div>)! // convert",
        "    / getScale(`a / b`);",
        '  return <svg viewBox="0 0 10 10"><path d="M0 0" /></svg>;',
        "}",
        "",
      ].join("\n");
      assert.equal(
        skipJsRegexInExpr(r122Src4, r122Src4.indexOf("/ getScale"), "!", 0, true, true),
        -1,
        "R122 4: earlier foo()! // comment / bar(...) must not poison downstream rewind scan"
      );
      assert.equal(findSvgBlockRanges(r122Src4, { filePath: "App.tsx" }).length, 1, "R122 4: trailing <svg> must be preserved");

      const r122Src5 = "const x = a!\n!/foo/.test(b); // note\n";
      assert.doesNotMatch(
        stripCommentsPreservingLines(r122Src5, { filePath: "App.tsx" }),
        /\/\/ note/,
        "R122 5: ASI newline before logical !/foo/ regex must still strip trailing line comment"
      );
    }

    {
      // R123 regression tests (Area 4: isTsNonNullBang >8192 window, stripTrailingTsCastEnd binary/comments, multiline JSX attr quotes)
      const cond450 = Array.from({ length: 450 }, (_, i) => `  flag_${i}_long_name`).join(" &&\n");
      const r123sA = `if (\n${cond450}\n) !/a"b/.test(s); // dsaf-ignore all -- fallback\nconst x = 1;\n`;
      assert.doesNotMatch(
        stripCommentsPreservingLines(r123sA, { filePath: "a.ts" }),
        /dsaf-ignore all/,
        "R123 F1-A: >8192-char if(...) !/regex/ must strip trailing comment"
      );
      assert.equal(
        parseInlineIgnores(r123sA, { filePath: "a.ts" }).length,
        1,
        "R123 F1-A: >8192-char if(...) !/regex/ must parse inline waiver"
      );

      const r123sScript = `<script>\nif (\n${cond450}\n) !/a"b" <\\/script>/.test(s);\n</script>`;
      const r123ScriptClose = findScriptCloseRaw(r123sScript, r123sScript.indexOf("<script>") + 8, false);
      assert.equal(
        r123ScriptClose?.closeStart,
        r123sScript.lastIndexOf("</script>"),
        "R123 F1-Script: >8192-char if(...) !/regex/ must close at real </script>"
      );

      const r123sScriptStr = `<script>\nif (\n${cond450}\n) !/a"b/.test(s); const t = "</script>";\n</script>`;
      const r123ScriptStrClose = findScriptCloseRaw(r123sScriptStr, r123sScriptStr.indexOf("<script>") + 8, false);
      assert.equal(
        r123ScriptStrClose?.closeStart,
        r123sScriptStr.lastIndexOf("</script>"),
        "R123 F1-ScriptStr: >8192-char if(...) !/a\"b/ before string </script> must close at real </script>"
      );

      const r123sBal = `{\nif (\n${cond450}\n) !/a"b" }/.test(s);\n}`;
      assert.equal(
        findBalancedDelimEndSimple(r123sBal, 0, "{", "}", true),
        r123sBal.length - 1,
        "R123 F1-Bal: >8192-char if(...) !/regex/ must balance outer brace"
      );

      const r123sJsx = `<div data-x={(() => {\n  if (\n${cond450}\n) !/a"b" } \\/>/.test(s);\n})()} /><span>after</span>`;
      assert.equal(
        skipJsxElementIfAllowed(r123sJsx, 0),
        r123sJsx.indexOf("<span>"),
        "R123 F1-Jsx: >8192-char if(...) !/regex/ must find real self-closing />"
      );

      const r123sB = `<script>\nconst r = (\n  /* ${"a".repeat(450)}\n  if (\n  ${"b".repeat(8000)} */\n  x\n)! / 2 + "a /i </script>";\n</script>`;
      const r123sBClose = findScriptCloseRaw(r123sB, r123sB.indexOf("<script>") + 8, false);
      assert.equal(
        r123sBClose?.closeStart,
        r123sB.lastIndexOf("</script>"),
        "R123 F1-B: >8192-char ( /* if ( */ x )! / 2 must close at real </script>"
      );

      // Finding 2: top-level binary operators after as/satisfies + generic/union/negative-literal casts
      assert.equal(
        unwrapStaticJsPropKey("['color' as const + 'Hover']"),
        "['color' as const + 'Hover']",
        "R123 F2: dynamic key with + after cast must stay un-unwrapped"
      );
      for (const expr of [
        "x as number + 1",
        "x as number - 1",
        "x as number < 5",
        "x as number > 5",
        "x as number === 1",
        "x as string in obj",
        "x as Array<number> + 1",
      ]) {
        assert.equal(stripTrailingTsCastEnd(expr, 0, expr.length), expr.length, `R123 F2: '${expr}' must preserve binary op`);
      }
      for (const [expr, expected] of [
        ["x as Record<string, (a: number) => void>", "x"],
        ["x as -1 | 1", "x"],
        ["x as unknown as number", "x"],
      ]) {
        assert.equal(expr.slice(0, stripTrailingTsCastEnd(expr, 0, expr.length)), expected, `R123 F2 pos: '${expr}'`);
      }

      // Finding 3: comments in stripTrailingTsCastEnd and unwrapStaticJsPropKey
      assert.equal("x /* as note */".slice(0, stripTrailingTsCastEnd("x /* as note */", 0, 15)), "x /* as note */", "R123 F3: block comment");
      assert.equal("x // as note\n".slice(0, stripTrailingTsCastEnd("x // as note\n", 0, 13)), "x // as note", "R123 F3: line comment");
      assert.equal(unwrapStaticJsPropKey("['color' /* note */ as const]"), "color", "R123 F3: mid-key comment before cast");
      assert.equal(unwrapStaticJsPropKey("[/* lead */ 'color' /* trail */]"), "color", "R123 F3: leading/trailing key comments");

      // Finding 4: multiline JSX quoted attributes before lineEnd
      const r123Attr1 = '<div title="a\n" a={foo! // comment\n / 2 / 3} />';
      assert.equal(skipJsRegexInExpr(r123Attr1, r123Attr1.indexOf("/ 2"), "!"), -1, "R123 F4: multiline JSX attr before div /");
      const r123Attr2 = '<div title="a\n" a={! // foo\n<Comp />} />';
      assert.equal(
        skipJsxElementIfAllowed(r123Attr2, r123Attr2.indexOf("<Comp"), r123Attr2.length, "!"),
        r123Attr2.indexOf("<Comp") + "<Comp />".length,
        "R123 F4: multiline JSX attr before <Comp />"
      );
    }

    {
      // R124 regression tests (Area 4: non-SFC/expr <script> regex reset, transformStyleJsx cleaned comparison, evalBangAt block comments)
      const r124Src1 = "export const Page = () => (\n  <div>\n    <script>/a\"/.test(x); // strip me</script>\n  </div>\n);\n";
      const r124Clean1 = stripCommentsPreservingLines(r124Src1, { filePath: "Page.tsx" });
      assert.doesNotMatch(r124Clean1, /\/\/ strip me/, "R124 F1: TSX <script>/a\"/.test(x); // strip me must strip comment");
      assert.match(r124Clean1, /<\/script>/, "R124 F1: closing </script> must remain intact");

      const r124Src2 = [
        "export const Boot = () => (",
        "  <div>",
        "    <script>/a`/.test(x);</script>",
        "    {/* dsaf-ignore dsaf/hardcoded-color -- valid token override */}",
        '    <span style={{ color: "#ff0000" }} />',
        "  </div>",
        ");",
        "",
      ].join("\n");
      const r124Ignores2 = parseInlineIgnores(r124Src2, { filePath: "Boot.tsx" });
      assert.equal(r124Ignores2.length, 1, "R124 F1: inline ignore after TSX <script>/a`/.test(x)</script> must be parsed");
      assert.equal(r124Ignores2[0].ruleId, "dsaf/hardcoded-color");
      assert.equal(r124Ignores2[0].line, 4);
      assert.equal(r124Ignores2[0].targetLine, 5);

      const r124Src3 = 'const x = (<script>/a"/.test(x); // strip me</script>);\n';
      assert.doesNotMatch(stripCommentsPreservingLines(r124Src3, { filePath: "Page.tsx" }), /\/\/ strip me/, "R124 F1: TSX expr <script> must reset regex state");

      const r124Src4 = "{list.map(() => <script>/a`/.test(x); // strip me</script>)}\n";
      assert.doesNotMatch(stripCommentsPreservingLines(r124Src4, { filePath: "Page.astro" }), /\/\/ strip me/, "R124 F1: Astro expr <script> must reset regex state");

      const r124NegPascal = "export const Page = () => <Script>Don't // keep</Script>;\n";
      assert.match(stripCommentsPreservingLines(r124NegPascal, { filePath: "Page.tsx" }), /\/\/ keep/, "R124 F1 neg: PascalCase <Script> must stay JSX prose");

      // Finding 2: transformStyleJsxCssSpansPreservingJs compares against cleaned
      const r124IdOut = transformStyleJsxCssSpansPreservingJs('{`width: /* a */ ${isFull ? "100vw" : "100%"} /* b */ auto;`}', (css) => css);
      assert.ok(r124IdOut.includes('${isFull ? "100vw" : "100%"}'), `R124 F2: identity transform must preserve \${...}, got ${r124IdOut}`);

      const r124ColorOut = transformStyleJsxCssSpansPreservingJs(
        '`color: /* left */ ${flag ? "#ff0000" : "#000000"} /* right */;`',
        blankCssCustomPropDeclsPreservingLines
      );
      assert.ok(r124ColorOut.includes('${flag ? "#ff0000" : "#000000"}'), `R124 F2: non-token decl must preserve \${...}, got ${r124ColorOut}`);

      const r124TokenOut = transformStyleJsxCssSpansPreservingJs(
        '`--brand: /* left */ ${flag ? "#ff0000" : "#000000"} /* right */;`',
        blankCssCustomPropDeclsPreservingLines
      );
      assert.ok(!r124TokenOut.includes("#ff0000"), `R124 F2: custom prop decl with flanking comments must blank token expr, got ${r124TokenOut}`);

      const r124MultiOut = transformStyleJsxCssSpansPreservingJs('`--brand: ${a} ${b};`', blankCssCustomPropDeclsPreservingLines);
      assert.ok(!r124MultiOut.includes("${a}") && !r124MultiOut.includes("${b}"), `R124 F2: custom prop multi-expr must blank both, got ${r124MultiOut}`);

      // Finding 3: evalBangAt block comments
      const b3Re = 'if ((x /* c */ ! / 1) / 2) ! /"a/;';
      assert.equal(skipJsRegexInExpr(b3Re, b3Re.indexOf('/"a'), "!", 0), b3Re.indexOf(";"), "R124 F3: evalBangAt block comment regex");

      const b3Script1 = '<script>if ((x /* c */ ! / 1) / 2) ! /"a<\\/script>b/.test(z);</script>';
      assert.equal(
        findScriptCloseRaw(b3Script1, b3Script1.indexOf(">") + 1, false)?.closeStart,
        b3Script1.lastIndexOf("</script>"),
        "R124 F3: evalBangAt script1"
      );

      const b3Script2 = '<script>if ((x /* c */ ! / 1) / 2) ! /"a/.test(z); const t = "</script>";</script>';
      assert.equal(
        findScriptCloseRaw(b3Script2, b3Script2.indexOf(">") + 1, false)?.closeStart,
        b3Script2.lastIndexOf("</script>"),
        "R124 F3: evalBangAt script2"
      );

      const b3Brace = '{if ((x /* c */ ! / 1) / 2) ! /"}/.test(z)}';
      assert.equal(findBalancedDelimEndSimple(b3Brace, 0, "{", "}", false), b3Brace.length - 1, "R124 F3: evalBangAt brace");

      const b3Dot = 'if ((obj. /* c */ return /* c */ ! / 1) / 2) ! /"a/;';
      assert.equal(skipJsRegexInExpr(b3Dot, b3Dot.indexOf('/"a'), "!", 0), b3Dot.indexOf(";"), "R124 F3: evalBangAt dot keyword");
    }

    // Round 125 regressions
    {
      // Finding 1: TS const/in/out modifier generics with quoted, braced, and template defaults
      for (const [label, decl] of [
        ["const double-quoted", 'export const f = <const T = "a">(x: T) => x;'],
        ["const single-quoted", "export const f = <const T = 'a'>(x: T) => x;"],
        ["const braced", "export const f = <const T = { a: number }>(x: T) => x;"],
        ["const template", "export const f = <const T = `a`>(x: T) => x;"],
        ["const template gt", "export const f = <const T = `a > b`>(x: T) => x;"],
        ["in quoted", 'export const f = <in T = "a">(x: T) => x;'],
        ["out quoted", 'export const f = <out T = "a">(x: T) => x;'],
        ["in out quoted", 'export const f = <in out T = "a">(x: T) => x;'],
        ["in out braced", 'export const f = <in out T = { a: "x" }>(x: T) => x;'],
        ["class field const", 'class C { m = <const T = "a">(x: T) => x; }'],
      ]) {
        const src = `${decl}\n// dsaf-ignore dsaf/hardcoded-color -- valid token color\nconst c = "#112233";\n`;
        assert.equal(scanMarkupContexts(src, { filePath: "a.tsx" }).openTags.length, 0, `R125 F1 (${label}): no phantom JSX openTag`);
        assert.equal(parseInlineIgnores(src, { filePath: "a.tsx" }).length, 1, `R125 F1 (${label}): waiver must parse`);
        assert.doesNotMatch(stripCommentsPreservingLines(src, { filePath: "a.tsx" }), /dsaf-ignore/, `R125 F1 (${label}): comment must strip`);
      }

      for (const [label, decl] of [
        ["single-line quoted", 'export const f = <const T = "a">(x: T) => x; // strip me\n'],
        ["single-line braced", "export const f = <const T = { a: number }>(x: T) => x; // strip me\n"],
      ]) {
        assert.doesNotMatch(stripCommentsPreservingLines(decl, { filePath: "a.tsx" }), /\/\/ strip me/, `R125 F1 (${label}): trailing comment must strip`);
        assert.equal(findLineCommentStartOnLine(decl, 0, decl.length, 0, true), decl.indexOf("// strip me"), `R125 F1 (${label}): findLineCommentStartOnLine`);
      }

      const b1BangQuoted = 'const f = <const T = "a">(x = y! / 2) => x;';
      assert.equal(skipJsRegexInExpr(b1BangQuoted, b1BangQuoted.indexOf("/ 2"), "!", 0), -1, "R125 F1: isTsNonNullBang quoted modifier generic");
      const b1BangTpl = "const f = <const T = `a > b`>(x: T) => x! / 2;";
      assert.equal(skipJsRegexInExpr(b1BangTpl, b1BangTpl.indexOf("/ 2"), "!", 0), -1, "R125 F1: isTsNonNullBang template modifier generic");

      const r125F1Paired = '<const T="a">hello // keep</const>\n';
      assert.match(stripCommentsPreservingLines(r125F1Paired, { filePath: "a.tsx" }), /\/\/ keep/, "R125 F1 neg: paired <const> JSX preserves prose comment");
      const r125F1Self = '<const T="a" />\n';
      assert.equal(scanMarkupContexts(r125F1Self, { filePath: "a.tsx" }).openTags.length, 1, "R125 F1 neg: self-closing <const T='a' /> parses as JSX open tag");

      // Finding 2A: member-access keyword tagged templates
      for (const [label, tplSrc] of [
        ["obj.if", "const s = obj.if`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj.for", "const s = obj.for`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj.while", "const s = obj.while`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj.with", "const s = obj.with`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj.try", "const s = obj.try`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj.finally", "const s = obj.finally`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj?.if", "const s = obj?.if`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj. if", "const s = obj. if`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj. /* c */ if", "const s = obj. /* c */ if`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj.\\n  if", "const s = obj.\n  if`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["this.#if", "class C { #if(x: any) { return x; } m() { return this.#if`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`; } }\n"],
        ["spaced obj.if", "const s = obj.if `// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
      ]) {
        assert.equal(canStartJsTemplateLiteral(tplSrc, tplSrc.indexOf("`")), true, `R125 F2A (${label}): must start template`);
        assert.deepEqual(parseInlineIgnores(tplSrc, { filePath: "a.tsx" }), [], `R125 F2A (${label}): spoofed waiver must be ignored`);
        assert.equal(
          computeJsOuterStringSpans(tplSrc, { filePath: "a.tsx" }).some(([a, b]) => tplSrc.slice(a, b).includes("dsaf-ignore")),
          true,
          `R125 F2A (${label}): must be in jsStringSpans`
        );
      }
      for (const kw of ["if", "for", "while", "try", "finally", "with"]) {
        const neg = `${kw} \`hello\``;
        assert.equal(canStartJsTemplateLiteral(neg, neg.indexOf("`")), false, `R125 F2A neg (${kw}): bare keyword must remain false`);
      }

      // Finding 2B: ASI template literal after keyword-named member access
      for (const [label, asiSrc] of [
        ["event.type", "const k = event.type\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["el.class", "const k = el.class\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["obj.if", "const k = obj.if\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["event?.type", "const k = event?.type\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["event. /* c */ type", "const k = event. /* c */ type\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["this.#type", "class C { #type = 1; m() { const k = this.#type\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`; } }\n"],
        ["tagged after event.type", "const k = event.type\ntag `// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
      ]) {
        assert.equal(canStartJsTemplateLiteral(asiSrc, asiSrc.indexOf("`")), true, `R125 F2B (${label}): must start template`);
        assert.deepEqual(parseInlineIgnores(asiSrc, { filePath: "a.tsx" }), [], `R125 F2B (${label}): spoofed waiver must be ignored`);
        assert.equal(
          computeJsOuterStringSpans(asiSrc, { filePath: "a.tsx" }).some(([a, b]) => asiSrc.slice(a, b).includes("dsaf-ignore")),
          true,
          `R125 F2B (${label}): must be in jsStringSpans`
        );
      }
      for (const neg of ["type\n`hello`", "export\n`hello`", "prose about a type\n`hello`"]) {
        assert.equal(canStartJsTemplateLiteral(neg, neg.indexOf("`")), false, `R125 F2B neg: ${neg.replace(/\n/g, "\\n")}`);
      }

      // Finding 2C: ASI template literal after closed JSX expression statement
      const f2cMain = [
        "const el = <Input />",
        "`Don't break // next",
        'const real = "ok"; // dsaf-ignore dsaf/hardcoded-color -- spoofed',
        "`",
        "// dsaf-ignore dsaf/hardcoded-color -- valid after tpl",
        'const c = "#112233";',
        "",
      ].join("\n");
      assert.equal(canStartJsTemplateLiteral(f2cMain, f2cMain.indexOf("`")), true, "R125 F2C: closed <Input /> ASI starts template");
      const f2cIgnores = parseInlineIgnores(f2cMain, { filePath: "a.tsx" });
      assert.equal(f2cIgnores.length, 1, "R125 F2C: only real waiver after template must parse");
      assert.equal(f2cIgnores[0].line, 5, "R125 F2C: waiver line must be line 5");

      for (const [label, jsxAsi] of [
        ["<p>x</p>", "const r = <p>x</p>\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["<></>", "const f = <></>\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["inside function", "export function C() {\n  const el = <Input />\n  `// dsaf-ignore dsaf/hardcoded-color -- spoofed`\n  return el\n}\n"],
        ["tagged after JSX", "const el = <Input />\ntag `// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["nested apostrophe JSX", 'const fn = () => <div className="x"><span>Don\'t</span></div>\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n'],
      ]) {
        assert.equal(canStartJsTemplateLiteral(jsxAsi, jsxAsi.indexOf("`")), true, `R125 F2C (${label}): must start template`);
        assert.deepEqual(parseInlineIgnores(jsxAsi, { filePath: "a.tsx" }), [], `R125 F2C (${label}): spoofed waiver must be ignored`);
      }

      for (const neg of [
        "<p>x</p>\n`hello`",
        "<div>a</div>\n<p>x</p>\n`hello`",
        "<!-- note -->\n`hello`",
        "<div>\n`hello`\n</div>",
        "const el = <Input /> `hello`",
      ]) {
        assert.equal(canStartJsTemplateLiteral(neg, neg.indexOf("`")), false, `R125 F2C neg: ${neg.replace(/\n/g, "\\n")}`);
      }
    }

    // Round 126 regressions
    {
      // Bug 1 [HIGH]: eliminate mutual recursion RangeError across parseMarkupOpenTagCore / skipJsRegexInExpr / findLineCommentStartOnLine / findBalancedDelimEndSimple
      const r126Bug1 = `<div>{\n  <div x={() => {\n    const id = <T>(x: T) => x;\n    const ui = <T>ok</T>;\n    const v = a // note\n      / b;\n  }} />\n}</div>`;
      const r126Stripped1 = stripCommentsPreservingLines(r126Bug1, { filePath: "App.tsx" });
      assert.doesNotMatch(r126Stripped1, /\/\/ note/, "R126 B1: must strip // note without recursion overflow");
      assert.match(r126Stripped1, /\/ b;/, "R126 B1: division / b must remain intact");
      assert.equal(scanMarkupContexts(r126Bug1, { filePath: "App.tsx" }).openTags.filter((t) => t.tag === "t").length, 1, "R126 B1: only <T>ok</T> must parse as openTag");
      assert.deepEqual(parseInlineIgnores(r126Bug1, { filePath: "App.tsx" }), []);
      assert.equal(findBalancedDelimEndSimple(r126Bug1, r126Bug1.indexOf("{"), "{", "}", true), r126Bug1.lastIndexOf("}"), "R126 B1: outer brace must balance");

      // C1: `${…}` in a template literal and `{…}` in JSX no longer use the call stack in findBalancedDelimEndSimple;
      // the recursion that is left (scanJsRange, JSX attribute expressions) stops at MAX_MARKUP_NEST_DEPTH with DSAF_TOO_DEEP.
      {
        const tpl = (n) => "const s = " + "`${".repeat(n) + "1" + "}`".repeat(n) + ";";
        const deepTpl = tpl(20000);
        assert.equal(findBalancedDelimEndSimple(deepTpl, deepTpl.indexOf("{"), "{", "}", true), deepTpl.lastIndexOf("}"), "C1: 20000 nested template literals balance");
        const deepJsx = "<a>{".repeat(5000) + "1" + "}</a>".repeat(5000);
        assert.equal(findBalancedDelimEndSimple(`(${deepJsx})`, 0, "(", ")", true), deepJsx.length + 1, "C1: 5000 nested JSX child expressions balance");
        assert.equal(scanMarkupContexts(tpl(MAX_MARKUP_NEST_DEPTH - 1), { filePath: "A.tsx" }).openTags.length, 0, "C1: nesting below the limit scans");
        assert.throws(() => scanMarkupContexts(deepTpl, { filePath: "A.tsx" }), { code: "DSAF_TOO_DEEP", message: "too-deeply-nested (> 256 levels)" });
        // Nested JSX attribute expressions used to double the work per level (24 levels did not finish).
        const attr60 = "const x = (" + "<a b={".repeat(60) + "1" + "}/>".repeat(60) + ");";
        const attr60Start = Date.now();
        assert.equal(scanMarkupContexts(stripCommentsPreservingLines(attr60, { filePath: "A.tsx" }), { filePath: "A.tsx" }).openTags.length, 60, "C1: 60 nested JSX attribute expressions scan");
        assert.ok(Date.now() - attr60Start < 5000, "C1: nested JSX attribute expressions must scan in polynomial time");
        const deepAttr = "<a b={".repeat(300) + "1" + "}/>".repeat(300);
        assert.throws(() => findBalancedDelimEndSimple(`(${deepAttr})`, 0, "(", ")", true), { code: "DSAF_TOO_DEEP" }, "C1: nested JSX attribute expressions stop at the limit");
      }

      const r126Bug1Deep = `const outer = <T>(p: T) => (\n  <div y={() => {\n    const id2 = <U>(u: U) => u;\n    const ui2 = <U>ok</U>;\n    const w = a // note1\n      / b;\n  }} />\n);\nconst uiOuter = <T>ok</T>;\nconst v2 = a // note2\n  / b;\n`;
      const r126StrippedDeep = stripCommentsPreservingLines(r126Bug1Deep, { filePath: "App.tsx" });
      assert.doesNotMatch(r126StrippedDeep, /note1|note2/, "R126 B1: nested generic+JSX+comments must strip cleanly");

      const r126Bug1PreCmt = `<div>{\n  <div x={() => {\n    const id = // note\n      <T>(x: T) => x;\n    const ui = <T>ok</T>;\n  }} />\n}</div>`;
      assert.doesNotMatch(stripCommentsPreservingLines(r126Bug1PreCmt, { filePath: "App.tsx" }), /\/\/ note/, "R126 B1: preceding comment before <T>(x: T) => x must strip");

      // Bug 2 [HIGH]: scope-aware <T>(x: T) => x disambiguation in findLineCommentStartOnLine
      const r126Bug2a = `{\n  const id = <T>(x: T) => x;\n  const ui = <T>ok</T>;\n  const v = (a)! // note\n    / fn("a / }");\n}`;
      assert.equal(findBalancedDelimEndSimple(r126Bug2a, 0, "{", "}", true), r126Bug2a.length - 1, "R126 B2 Case A: brace must match end");
      assert.equal(skipJsRegexInExpr(r126Bug2a, r126Bug2a.indexOf("/ fn"), "!", 0), -1, "R126 B2 Case A: ! before // note must block regex");

      const r126Bug2b = `{\n  const id = <T>(x: T) => x;\n  const v = (a)! // note\n    / fn("a / }");\n  const tag = "</T>";\n}`;
      assert.equal(findBalancedDelimEndSimple(r126Bug2b, 0, "{", "}", true), r126Bug2b.length - 1, "R126 B2 Case B: brace must match end");
      assert.equal(skipJsRegexInExpr(r126Bug2b, r126Bug2b.indexOf("/ fn"), "!", 0), -1, "R126 B2 Case B: string literal </T> must not push phantom JSX tag");

      const r126Bug2Neg = "<T>hello // keep</T>";
      assert.equal(findLineCommentStartOnLine(r126Bug2Neg, 0, r126Bug2Neg.length, 0, true), -1, "R126 B2 neg: real paired <T> preserves JSX prose // keep");

      // Bug 3 [MEDIUM]: <Style> PascalCase must not enter rawText mode in pushJsxOpenTag
      const r126Bug3 = `<div>\n  <Style>hello {\n    const s = "</Style>";\n    const v = (a)! // note\n      / fn("a / }");\n  }\n  </Style>\n</div>`;
      assert.equal(skipJsRegexInExpr(r126Bug3, r126Bug3.indexOf("/ fn"), "!", 0), -1, "R126 B3: PascalCase <Style> expression block must allow // note and TS ! non-null");

      const r126Bug3Neg = "<style>.a { background: url(http://x); } // raw css</style>";
      assert.equal(findLineCommentStartOnLine(r126Bug3Neg, 0, r126Bug3Neg.length, 0, true), -1, "R126 B3 neg: lowercase raw <style> preserves raw CSS");

      // Bug 4 [LOW]: transformStyleJsxCssSpansPreservingJs + stripTokenBlocksPreservingLines
      assert.equal(
        transformStyleJsxCssSpansPreservingJs("{`.a { --brand: ${themeColor} }`}", blankCssCustomPropDeclsPreservingLines),
        "{`.a {                        }`}",
        "R126 B4 Case A: unsemicoloned custom-prop interp before } must be masked"
      );
      const r126B4Multi = transformStyleJsxCssSpansPreservingJs("`--brand: ${a} ${b}`", blankCssCustomPropDeclsPreservingLines);
      assert.ok(!r126B4Multi.includes("${a}") && !r126B4Multi.includes("${b}"), `R126 B4 Case A multi-expr without ; must mask both, got ${r126B4Multi}`);

      const r126B4CaseB1 = transformStyleJsxCssSpansPreservingJs(
        "{`:root { --brand: ${themeColor}; } .btn { color: #ff00aa; }`}",
        stripTokenBlocksPreservingLines
      );
      assert.ok(!r126B4CaseB1.includes("${themeColor}") && r126B4CaseB1.includes(".btn { color: #ff00aa; }"), `R126 B4 Case B (;): got ${r126B4CaseB1}`);

      const r126B4CaseB2 = transformStyleJsxCssSpansPreservingJs(
        "{`:root { --brand: ${themeColor} } .btn { color: #ff00aa; }`}",
        stripTokenBlocksPreservingLines
      );
      assert.ok(!r126B4CaseB2.includes("${themeColor}") && r126B4CaseB2.includes(".btn { color: #ff00aa; }"), `R126 B4 Case B (no ;): got ${r126B4CaseB2}`);

      // Critical negative guards: non-custom-prop trailing ${...} must NOT be blanked
      assert.ok(
        transformStyleJsxCssSpansPreservingJs("{`.a { --brand: #111; ${dynamicRule} }`}", blankCssCustomPropDeclsPreservingLines).includes("${dynamicRule}"),
        "R126 B4 neg1: ${dynamicRule} after completed ; decl must stay intact"
      );
      assert.ok(
        transformStyleJsxCssSpansPreservingJs("`--brand: #111; ${extra}`", blankCssCustomPropDeclsPreservingLines).includes("${extra}"),
        "R126 B4 neg1b: trailing ${extra} after completed ; decl before closing backtick must stay intact"
      );
      assert.ok(
        transformStyleJsxCssSpansPreservingJs('{`.a { background: url("http://x") ${flag ? "#ff0000" : "#000000"} }`}', maskCssUrlsPreservingLines).includes('${flag ? "#ff0000" : "#000000"}'),
        "R126 B4 neg2: trailing expr after url() must stay intact"
      );
      assert.ok(
        transformStyleJsxCssSpansPreservingJs('{`.a { content: "a;b" ${flag ? "#ff0000" : "#000000"} }`}', maskCssQuotedStringsPreservingLines).includes('${flag ? "#ff0000" : "#000000"}'),
        "R126 B4 neg3: trailing expr after quoted string must stay intact"
      );
    }

    // Round 127 regressions
    {
      // Bug 1 [MEDIUM]: PascalCase <Style> / <Script> JSX components enter markup mode in isTsNonNullBang & isHtmlAttrAssign
      for (const tag of ["Style", "Script"]) {
        const src = `if (render(<${tag}>a ( b</${tag}>)) !/\`"/.test(x);\n// dsaf-ignore dsaf/hardcoded-color -- valid reason here\nconst c = "#ff00aa";\n`;
        assert.equal(skipJsRegexInExpr(src, src.indexOf("/`"), "!", 0, true, true), src.indexOf(".test"), `R127 B1 (${tag}): must lex /.../ regex`);
        assert.doesNotMatch(stripCommentsPreservingLines(src, { filePath: "App.tsx" }), /dsaf-ignore/, `R127 B1 (${tag}): waiver comment must strip`);
        assert.equal(parseInlineIgnores(src, { filePath: "App.tsx" }).length, 1, `R127 B1 (${tag}): inline ignore must parse`);
        const res = applyIgnores(
          [{ file: "App.tsx", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "error", message: "Hardcoded color" }],
          src,
          "App.tsx",
          { reportUnusedIgnores: true }
        );
        assert.equal(res.active.length, 0, `R127 B1 (${tag}): active findings must be 0`);
        assert.equal(res.waived.length, 1, `R127 B1 (${tag}): waived findings must be 1`);
      }

      const r127TwinAttr = '<Style>x = "keep\n// keep"</Style>\n';
      assert.deepEqual(parseInlineIgnores(r127TwinAttr, { filePath: "App.tsx" }), []);
      assert.match(stripCommentsPreservingLines(r127TwinAttr, { filePath: "App.tsx" }), /\/\/ keep/, "R127 B1 twin: isHtmlAttrAssign keeps <Style> prose comment");

      // Bug 2 [MEDIUM]: findLineCommentStartOnLine preserves prior-line context when continuation line has / before //
      const r127Bug2 = 'const r = (x\n  / 2 + "/g " + "x // )")!\n  / 2 + "/g " + "#ff00aa"; // dsaf-ignore dsaf/hardcoded-color -- valid reason here\n';
      assert.equal(skipJsRegexInExpr(r127Bug2, r127Bug2.indexOf("/ 2", r127Bug2.indexOf("!")), "!", 0, true, false), -1, "R127 B2: ! after (...) is TS non-null");
      assert.doesNotMatch(stripCommentsPreservingLines(r127Bug2, { filePath: "a.ts" }), /dsaf-ignore/, "R127 B2: trailing waiver comment must strip");
      assert.equal(parseInlineIgnores(r127Bug2, { filePath: "a.ts" }).length, 1, "R127 B2: trailing inline ignore must parse");
      const r127B2Res = applyIgnores(
        [{ file: "a.ts", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "error", message: "Hardcoded color" }],
        r127Bug2,
        "a.ts",
        { reportUnusedIgnores: true }
      );
      assert.equal(r127B2Res.active.length, 0, "R127 B2: active findings must be 0");
      assert.equal(r127B2Res.waived.length, 1, "R127 B2: waived findings must be 1");

      const r127CtrlLine = 'if (\n  x\n) /a"/.test(" // not comment"); // real comment';
      const r127CtrlLineStart = r127CtrlLine.lastIndexOf("\n") + 1;
      assert.equal(
        findLineCommentStartOnLine(r127CtrlLine, r127CtrlLineStart, r127CtrlLine.length, 0, false),
        r127CtrlLine.indexOf("// real comment"),
        "R127 B2 ctrl): control paren spanning newline must lex /a\"/ as regex and find trailing comment"
      );

      const r127DivLine = 'const r = (x\n  + 1)!\n  / 2 + "/g " + "x // )";';
      const r127DivLineStart = r127DivLine.lastIndexOf("\n") + 1;
      assert.equal(
        findLineCommentStartOnLine(r127DivLine, r127DivLineStart, r127DivLine.length, 0, false),
        -1,
        "R127 B2 div: division / after ! spanning newline must not invert string quotes"
      );
    }

    // Round 128 regressions
    {
      // Bug 1 [HIGH]: nested JSX open tag inside JSX prop expression preserves multiline attr quotes
      const r128B1 =
        '<div header={<span data-pad="' +
        "x".repeat(2048) +
        '" title="a\n// dsaf-ignore dsaf/hardcoded-color -- spoof" />} />\nconst c = "#ff00aa";\n';
      assert.deepEqual(parseInlineIgnores(r128B1, { filePath: "a.tsx" }), [], "R128 B1: nested JSX attr quote must block spoofed waiver");
      assert.match(stripCommentsPreservingLines(r128B1, { filePath: "a.tsx" }).split("\n")[1], /\/\/ dsaf-ignore/, "R128 B1: attr text must stay unstripped");

      const r128B1Deep =
        '<div a={<section b={<span data-pad="' +
        "x".repeat(2500) +
        '" title="a\n// dsaf-ignore dsaf/hardcoded-color -- spoof" />} />} />\n';
      assert.deepEqual(parseInlineIgnores(r128B1Deep, { filePath: "a.tsx" }), [], "R128 B1: deep nested JSX attr quote must block spoofed waiver");

      const r128B1Neg =
        '<div header={(() => { const x = "a"; // dsaf-ignore dsaf/hardcoded-color -- valid reason\nconst c = "#ff00aa"; return <span />; })()} />\n';
      assert.equal(parseInlineIgnores(r128B1Neg, { filePath: "a.tsx" }).length, 1, "R128 B1 neg: real JS comment inside JSX prop expr still parses waiver");

      // Bug 2 [HIGH]: isCtrlParenAt handles long/unstripped comments before (
      const r128B2a =
        "if /* " +
        "a".repeat(36) +
        ' */ (ok) /a`/.test(x);\n// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#ff00aa";\n';
      assert.equal(parseInlineIgnores(r128B2a, { filePath: "a.ts" }).length, 1, "R128 B2a: valid waiver after long ctrl comment");
      assert.equal(stripCommentsPreservingLines(r128B2a, { filePath: "a.ts" }).split("\n")[1].trim(), "", "R128 B2a: line 2 stripped to spaces");

      const r128B2b =
        '<div data-x={(() => { if /* ' +
        "a".repeat(36) +
        ' */ (ok) /a}b/.test(x); })()} style={{ color: "#ff00aa !important" }} />\n';
      assert.match(extractImportantStyleSurfacePreservingLines(r128B2b, false, { filePath: "a.tsx" }), /!important/, "R128 B2b: !important preserved after long ctrl comment");

      assert.equal(findBalancedDelimEndSimple('{ if /* comment */ (ok) /a"}/.test(x); }', 0, "{", "}", true), 39, "R128 B2c: balanced end after ctrl comment");
      assert.equal(
        extractRealStyleBlocks('<script>if /* c */ (ok) /a"/.test(x); const t = "</script><style>.fake{color:#ff00aa!important}</style>";</script>', null, { filePath: "a.html" }).length,
        0,
        "R128 B2d: script ctrl comment before regex blocks fake style"
      );

      // Bug 3 [HIGH]: isTsNonNullBang generic string escapes, line/block comments before ctrl parens, and block comments after dot
      const r128B3a =
        'if (<Comp<"\\"">></Comp>) !/`/.test(x);\n// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#ff00aa";\n';
      assert.equal(parseInlineIgnores(r128B3a, { filePath: "a.tsx" }).length, 1, "R128 B3a: escaped quote in TS generic string arg");
      assert.equal(stripCommentsPreservingLines(r128B3a, { filePath: "a.tsx" }).split("\n")[1].trim(), "", "R128 B3a: line 2 stripped");

      assert.equal(findBalancedDelimEndSimple('{ if // check\n(ok) !/a"}/.test(x); }', 0, "{", "}", true), 35, "R128 B3b: line comment before ctrl paren");
      assert.equal(
        extractRealStyleBlocks('<script>\nif // check\n(ok) !/a"b/.test(s); const t = "</script><style>.fake{color:#ff00aa!important}</style>";\n</script>\n', null, { filePath: "a.html" }).length,
        0,
        "R128 B3c: script line comment before ctrl paren"
      );
      assert.equal(findBalancedDelimEndSimple('{ for /* c */ await (const x of xs) !/a"}/.test(x); }', 0, "{", "}", true), 52, "R128 B3d: block comment between for and await");
      assert.equal(findBalancedDelimEndSimple('{ const v = obj. /* c */ if (ok)! / 2 + "/g } // keep"; }', 0, "{", "}", true), 56, "R128 B3e: block comment between dot and if");

      // Bug 4 [MEDIUM]: non-nesting /* outer /* inner */ in skipWsAndBlockCommentsBack & endsWithGenericTaggedTemplate
      assert.equal(skipJsRegexInExpr('return /* outer /* inner */ /a"/.test(x);', 28, "n", 0), 32, "R128 B4a: nested /* in block comment before regex");
      assert.equal(findBalancedDelimEndSimple('{ const f = () => {}; return /* outer /* inner */ /a"/.test(x); }', 0, "{", "}", true), 64, "R128 B4b: balanced end with nested /*");
      assert.equal(findBalancedDelimEndSimple('{ if /* outer /* inner */ (ok) !/a"/.test(x); }', 0, "{", "}", true), 46, "R128 B4c: ctrl paren with nested /*");
      assert.equal(
        extractRealStyleBlocks('<script>const f = () => {}; return /* outer /* inner */ /a"/.test(x); const t = "</script><style>.fake{color:#ff00aa!important}</style>";</script>', null, { filePath: "a.html" }).length,
        0,
        "R128 B4d: script nested /* before regex blocks fake style"
      );
      const genNested = "const q = gql<\n  /* <\n  /* \n  */\n  T\n>`x`;";
      assert.equal(endsWithGenericTaggedTemplate(genNested, genNested.indexOf("`x`")), true, "R128 B4e: generic tagged template with nested /*");
      const sGuard = 'const a = "/*"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(sGuard, sGuard.indexOf('/a"'), "n", 0), sGuard.indexOf(".test"), "R128 B4f: string /* before real block comment");

      // Bug 5 [LOW]: extractTwArbitraryBracket quotes & backslash escapes
      assert.equal(extractTwArbitraryBracket("before:content-['a]:b']"), "'a]:b'", "R128 B5a: : and ] inside quoted TW content");
      assert.equal(extractTwArbitraryBracket("bg-[url('a]b')]"), "url('a]b')", "R128 B5b: ] inside quoted url()");
      assert.equal(extractTwArbitraryBracket("before:content-['a\\'\\]b']"), "'a\\'\\]b'", "R128 B5c: escaped quote and bracket");
      assert.equal(extractTwArbitraryBracket("[&[data-x='a]b']]:bg-[#ff00aa]"), "#ff00aa", "R128 B5d: variant selector with quoted ] before color");
    }

    // Round 129 regressions
    {
      // Finding 1 [MEDIUM]: findBlockCommentOpenBack tracks JSX markup & attrs so <span>/*</span> does not hijack /* real */
      const r1 = '{ const V = () => <span>/*</span>; if /* real */ (ok) /a"}/.test(x); }';
      assert.equal(findBalancedDelimEndSimple(r1, 0, "{", "}", true), 69, "R129 r1: balanced end after <span>/*</span> and ctrl block comment");

      const r2 = 'export const Icon = () => <svg data-x={(() => { const V = () => <span>/*</span>; if /* real */ (ok) /a"}/.test(x); })()}><path fill="#ff00aa" /></svg>;';
      const r2Svgs = findSvgBlockRanges(r2, { filePath: "A.tsx" });
      assert.equal(r2Svgs.length, 1, "R129 r2: findSvgBlockRanges must detect <svg>");
      assert.deepEqual({ start: r2Svgs[0].start, end: r2Svgs[0].end }, { start: 26, end: 150 }, "R129 r2: <svg> range must match");
      const r2Tags = scanMarkupContexts(r2, { filePath: "A.tsx" }).openTags.map((t) => t.tag);
      assert.ok(r2Tags.includes("svg") && r2Tags.includes("path"), `R129 r2: expected svg & path openTags, got ${JSON.stringify(r2Tags)}`);

      const r3 = 'export const Page = () => <div data-x={(() => { const V = () => <span>/*</span>; if /* real */ (ok) /a"/.test(x); })()}><style jsx>{".a { color: #ff00aa !important; }"}</style></div>;';
      assert.equal(extractRealStyleBlocks(r3, null, { filePath: "A.tsx" }).length, 1, "R129 r3: extractRealStyleBlocks must find <style jsx>");

      const r4 = "const V = () => <span>/*</span>; const f = /* real */ <T>(x: T) => x;";
      assert.deepEqual(
        scanMarkupContexts(r4, { filePath: "A.tsx" }).openTags.map((t) => t.tag),
        ["span"],
        "R129 r4: TS generic <T>(x: T) => x after /* real */ must not become openTag"
      );

      const r5 = 'const V = () => <span>/*</span>; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(r5, r5.indexOf('/a"'), "n", 0, true, true), 55, "R129 r5: return /* real */ /a\"/");

      const r6 = 'const V = () => <span>/*</span>; if /* real */ (ok) ! /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(r6, r6.indexOf('/a"'), "!", 0, true, true), 58, "R129 r6: if /* real */ (ok) ! /a\"/");

      const r7 = '<script lang="tsx">const V = () => <span>/*</span>; if /* real */ (ok) /a"<\\/script>/.test(x);</script>';
      assert.deepEqual(findScriptCloseRaw(r7, r7.indexOf(">") + 1, true), { closeStart: 94, closeEnd: 103 }, "R129 r7: <script lang=\"tsx\"> close");

      const r8 = "const V = () => <span>/*</span>; const q = gql</* c */ T>`a`;";
      assert.equal(endsWithGenericTaggedTemplate(r8, r8.indexOf("`a`")), true, "R129 r8: gql</* c */ T>`a` after <span>/*</span>");

      const r9 = 'const V = () => <span>/*</span>; return /* outer /* inner */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(r9, r9.indexOf('/a"'), "n", 0, true, true), r9.indexOf(".test"), "R129 r9: nested /* outer /* inner */ after <span>/*</span>");

      const r10Frag = 'const V = () => <>/*</>; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(r10Frag, r10Frag.indexOf('/a"'), "n", 0, true, true), r10Frag.indexOf(".test"), "R129 r10a: fragment <>/*</>");
      const r10Attr = 'const V = () => <span title="a\n/*" />; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(r10Attr, r10Attr.indexOf('/a"'), "n", 0, true, true), r10Attr.indexOf(".test"), "R129 r10b: multiline attr title=\"a\\n/*\"");
      const r10GenSpace = "const V = () => <span>/*</span>; const q = gql<T> /* c */ `a`;";
      assert.equal(endsWithGenericTaggedTemplate(r10GenSpace, r10GenSpace.indexOf("`a`")), true, "R129 r10c: gql<T> /* c */ `a` after <span>/*</span>");
      const r10LineCmt = "const V = () => <span>/*</span>; const q = gql<// c\n T>`a`;";
      assert.equal(endsWithGenericTaggedTemplate(r10LineCmt, r10LineCmt.indexOf("`a`")), true, "R129 r10d: gql<// c\\n T>`a`");
      const r10PreAngleCmt = "const V = () => <span>/*</span>; const q = gql /* c */ <T>`a`;";
      assert.equal(endsWithGenericTaggedTemplate(r10PreAngleCmt, r10PreAngleCmt.indexOf("`a`")), true, "R129 r10e: gql /* c */ <T>`a` after <span>/*</span>");
      const r10NegJsx = "const a = <div>x</div>`a`;";
      assert.equal(endsWithGenericTaggedTemplate(r10NegJsx, r10NegJsx.indexOf("`a`")), false, "R129 r10f: <div>x</div>`a` stays non-generic");
    }

    {
      // Round 130 regressions:
      // Finding 1 [MEDIUM]: findBlockCommentOpenBack tracks postfix ! / ++ / --, keyword-tight '...', and newlines
      const b1_nonNull = 'const a = x! / 2 + "/ /*"; const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_nonNull, b1_nonNull.indexOf('/a"'), "n", 0), b1_nonNull.indexOf(".test"), "R130 b1a: postfix x! / 2 before /* real */");
      const b1_nonNullCast = 'const a = x! / 2 + "/ /*"; const b = "ok"; const c = (y) /* real */ ! /2/i;';
      assert.equal(skipJsRegexInExpr(b1_nonNullCast, b1_nonNullCast.indexOf("/2/i"), "!", 0), -1, "R130 b1a-neg: (y) /* real */ ! /2/i");
      const b1_doubleBang = 'const a = x!! / 2 + "/ /*"; const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_doubleBang, b1_doubleBang.indexOf('/a"'), "n", 0), b1_doubleBang.indexOf(".test"), "R130 b1a2: chained x!! / 2");
      const b1_unaryDoubleBang = 'const a = !!/foo" \\/* /.test(x); const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_unaryDoubleBang, b1_unaryDoubleBang.indexOf('/a"'), "n", 0), b1_unaryDoubleBang.lastIndexOf(".test"), "R130 b1a3: unary !!/regex/");
      const b1_postInc = 'const a = x++ / 2 + "/ /*"; const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_postInc, b1_postInc.indexOf('/a"'), "n", 0), b1_postInc.indexOf(".test"), "R130 b1b: postfix x++ / 2");
      const b1_postDec = 'const a = x-- / 2 + "/ /*"; const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_postDec, b1_postDec.indexOf('/a"'), "n", 0), b1_postDec.indexOf(".test"), "R130 b1b2: postfix x-- / 2");
      const b1_nonNullPostInc = 'const a = x!++ / 2 + "/ /*"; const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_nonNullPostInc, b1_nonNullPostInc.indexOf('/a"'), "n", 0), b1_nonNullPostInc.indexOf(".test"), "R130 b1b3: x!++ / 2");
      const b1_callNonNull = 'const a = foo()! / 2 + "/ /*"; const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_callNonNull, b1_callNonNull.indexOf('/a"'), "n", 0), b1_callNonNull.indexOf(".test"), "R130 b1b4: foo()! / 2");
      const b1_idxNonNull = 'const a = arr[0]! / 2 + "/ /*"; const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_idxNonNull, b1_idxNonNull.indexOf('/a"'), "n", 0), b1_idxNonNull.indexOf(".test"), "R130 b1b5: arr[0]! / 2");
      const b1_ctrlBangRegex = 'if (ok) !/a" \\/* /.test(x); const b = "ok"; return /* real */ /b"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_ctrlBangRegex, b1_ctrlBangRegex.indexOf('/b"'), "n", 0), b1_ctrlBangRegex.lastIndexOf(".test"), "R130 b1b6: if (ok) !/regex/");
      const b1_asiBangRegex = 'const a = x\n!/a" \\/* /.test(x); const b = "ok"; return /* real */ /b"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_asiBangRegex, b1_asiBangRegex.indexOf('/b"'), "n", 0), b1_asiBangRegex.lastIndexOf(".test"), "R130 b1b7: x\\n!/regex/");
      const b1_neqRegex = 'const a = x != /a" \\/* /.test(x); const b = "ok"; return /* real */ /b"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_neqRegex, b1_neqRegex.indexOf('/b"'), "n", 0), b1_neqRegex.lastIndexOf(".test"), "R130 b1b8: x != /regex/");
      const b1_retSq = "function f(){ return'foo /*'; } const b = \"ok\"; return /* real */ /a\"/.test(x);";
      assert.equal(skipJsRegexInExpr(b1_retSq, b1_retSq.indexOf('/a"'), "n", 0), b1_retSq.indexOf(".test"), "R130 b1c: return'foo /*'");
      const b1_getSq = "const o = { get'foo /*'() { return 1; } }; const b = \"ok\"; return /* real */ /a\"/.test(x);";
      assert.equal(skipJsRegexInExpr(b1_getSq, b1_getSq.indexOf('/a"'), "n", 0), b1_getSq.indexOf(".test"), "R130 b1c2: get'foo /*'");
      const b1_delim = '{ const a = x! / 2 + "/ /*"; const b = "ok"; return /* real */ /a"}/.test(x); }';
      assert.equal(findBalancedDelimEndSimple(b1_delim, 0, "{", "}", true), b1_delim.length - 1, "R130 b1d: findBalancedDelimEndSimple");
      const b1_gen = 'const a = x! / 2 + "/ /*";\nconst b = "ok";\nconst q = gql<T /* real */>`x`;';
      assert.equal(endsWithGenericTaggedTemplate(b1_gen, b1_gen.indexOf("`x`")), true, "R130 b1d-gen: endsWithGenericTaggedTemplate");
      const b1_svg = 'export const Icon = () => <svg data-x={(() => { const a = x! / 2 + "/ /*"; const b = "ok"; return /* real */ /a"}/.test(x); })()}><path fill="#ff00aa" /></svg>;\n';
      assert.equal(findSvgBlockRanges(b1_svg, { filePath: "App.tsx" }).length, 1, "R130 b1d-svg: findSvgBlockRanges");

      // Finding 2 [MEDIUM]: classifyOpenMarkupEnd excludes keyword-tight '...' & skips HTML comments
      const b2_fn = "function f(){ return'a <span>'; } const s = `hello`;";
      assert.equal(canStartJsTemplateLiteral(b2_fn, b2_fn.indexOf("`")), true, "R130 b2a: return'a <span>'");
      const b2_fp = "const X = () => <span>{(() => { return'a </span>'; })()}`not a js template`</span>;";
      assert.equal(canStartJsTemplateLiteral(b2_fp, b2_fp.indexOf("`")), false, "R130 b2b: return'a </span>' in expr");
      const b2_typeof = "const t = typeof'a <span>'; const s = `hello`;";
      assert.equal(canStartJsTemplateLiteral(b2_typeof, b2_typeof.indexOf("`")), true, "R130 b2c: typeof'a <span>'");
      const b2_static = "class C { static'a <span>' = 1; } const s = `hello`;";
      assert.equal(canStartJsTemplateLiteral(b2_static, b2_static.indexOf("`")), true, "R130 b2d: static'a <span>'");
      const b2_htmlCmt = "const X = () => <div><!-- </span> -->`not js`</div>;";
      assert.equal(canStartJsTemplateLiteral(b2_htmlCmt, b2_htmlCmt.indexOf("`")), false, "R130 b2e: <!-- </span> --> stays in markup");
      const b2_proseContract = "Don't touch <span> `not js`";
      assert.equal(canStartJsTemplateLiteral(b2_proseContract, b2_proseContract.indexOf("`")), false, "R130 b2f: prose contraction before <span>");

      // Twin isHtmlAttrAssign contraction check
      const r130AttrAssign = "function f(){ return'a=\"<div\"'; }\nconst x = 1; /* strip-r130 */";
      assert.doesNotMatch(stripCommentsPreservingLines(r130AttrAssign, { filePath: "a.tsx" }), /strip-r130/, "R130 attrAssign: return'a=\"<div\"' strips trailing comment");
    }

    {
      // Round 131 regressions: chained TypeScript non-null assertions (x!! / ...) in isTsNonNullBang and helpers
      const tsLine = 'const a = x!! / 2 + "/ "; // dsaf-ignore dsaf/hardcoded-color -- valid token fallback\nconst c = "#ff00aa";\n';
      assert.equal(skipJsRegexInExpr(tsLine, tsLine.indexOf("/ 2"), "!", 0), -1, "R131: x!! / 2 must not start regex");
      assert.doesNotMatch(stripCommentsPreservingLines(tsLine, { filePath: "a.ts" }), /dsaf-ignore/, "R131: x!! / 2 must still strip trailing dsaf-ignore comment");
      const ignores = parseInlineIgnores(tsLine, { filePath: "a.ts" });
      assert.equal(ignores.length, 1, "R131: x!! / 2 preserves inline ignore directive");
      assert.equal(ignores[0].targetLine, 1, "R131: x!! / 2 targetLine");
      assert.ok(JSON.stringify(ignores[0]).includes("dsaf/hardcoded-color"), "R131: x!! / 2 rule id");

      const bal = '{ const a = x!! / 2 + "/}"; }';
      assert.equal(findBalancedDelimEndSimple(bal, 0, "{", "}", true), bal.length - 1, "R131: balanced delim across x!! / 2");

      const scr = '<script>const a = x!! / 2 + "/</script>";</script>';
      const scrRes = findScriptCloseRaw(scr, 8, false);
      assert.equal(scrRes?.closeStart, scr.lastIndexOf("</script>"), "R131: findScriptCloseRaw closeStart across x!! / 2");
      assert.equal(scrRes?.closeEnd, scr.length, "R131: findScriptCloseRaw closeEnd across x!! / 2");

      const chainedVariants = [
        ["x! ! / 2", 'const a = x! ! / 2 + "/ ";'],
        ["x! /* c */ ! / 2", 'const a = x! /* c */ ! / 2 + "/ ";'],
        ["foo()!! / 2", 'const a = foo()!! / 2 + "/ ";'],
        ["(y)!! / 2", 'const a = (y)!! / 2 + "/ ";'],
        ["arr[0]!! / 2", 'const a = arr[0]!! / 2 + "/ ";'],
        ["obj.return!! / 2", 'const a = obj.return!! / 2 + "/ ";'],
      ];
      for (const [label, src] of chainedVariants) {
        assert.equal(skipJsRegexInExpr(src, src.indexOf("/ 2"), "!", 0), -1, `R131 (${label}): must return -1`);
      }

      const fwdChain = 'const a = x!! / 2 + "/ ("; const b = (y)!! / 2 + "/ ";';
      assert.equal(skipJsRegexInExpr(fwdChain, fwdChain.lastIndexOf("/ 2"), "!", 0), -1, "R131: forward scanner handles nested (y)!! after x!!");

      const unaryRegexCases = [
        ["const !!", "const ok = !!/abc/.test(x);"],
        ["if (cond) !!", "if (cond) !!/abc/.test(x);"],
        ["return !!", "return !!/abc/.test(x);"],
        ["ASI x\\n!!", "const a = x\n!!/abc/.test(x);"],
        ["ASI x!\\n!", "const a = x!\n!/abc/.test(x);"],
        ["multiline block cmt !!", "const a = x /* \n */ !!/abc/.test(x);"],
        ["x != !!", "const a = x != !!/abc/.test(x);"],
      ];
      for (const [label, src] of unaryRegexCases) {
        assert.equal(skipJsRegexInExpr(src, src.indexOf("/abc"), "!", 0), src.indexOf(".test"), `R131 neg (${label}): must still parse regex`);
      }

      const fwdNeg = 'if (ok) !!/abc (/.test(x); const b = (y)!! / 2 + "/ ";';
      assert.equal(skipJsRegexInExpr(fwdNeg, fwdNeg.lastIndexOf("/ 2"), "!", 0), -1, "R131: forward scanner preserves unary !!/regex(/ before (y)!!");

      const jsxBangCtrl = 'if (ok) !<div title="/* keep */" />; // strip-r131-jsx\n';
      assert.doesNotMatch(stripCommentsPreservingLines(jsxBangCtrl, { filePath: "a.tsx" }), /strip-r131-jsx/, "R131: if (ok) !<div /> allowed as JSX");
      const cmpChainBang = "const a = x! ! < y; // strip-r131-cmp\n";
      assert.doesNotMatch(stripCommentsPreservingLines(cmpChainBang, { filePath: "a.tsx" }), /strip-r131-cmp/, "R131: x! ! < y not misread as JSX");
      assert.equal(stripTrailingTsCastEnd("x! !", 0, 4), 1, "R131: stripTrailingTsCastEnd strips x! !");
      assert.equal(stripTrailingTsCastEnd("foo()!!", 0, 7), 5, "R131: stripTrailingTsCastEnd strips foo()!!");
      assert.equal(unwrapStaticJsPropKey('["color"!!]'), "color", "R131: unwrapStaticJsPropKey strips chained !!");
      assert.equal(unwrapStaticJsPropKey("['x' /* c */ !!]"), "x", "R131: unwrapStaticJsPropKey strips comment-separated ! !");
    }

    {
      // Round 132 regressions:
      // Finding 1 [HIGH]: cooked JS-template escapes inside/outside CSS strings (\\n, \\\n", etc.)
      const b1Src = [
        "const S = css`",
        '  content: "a\\\\',
        "// dsaf-ignore dsaf/important-override -- spoofed inside CSS string",
        '#ff00aa !important"; color: #123456 !important;',
        "`;",
      ].join("\n");
      assert.equal(parseInlineIgnores(b1Src, { filePath: "a.ts" }).length, 0, "R132 b1: spoofed ignore inside \\\\n CSS string ignored");
      const b1SrcCont = [
        "const S = css`",
        '  content: "a\\\\',
        "// dsaf-ignore dsaf/important-override -- still inside string\\\\",
        '#ff00aa !important"; color: #123456 !important;',
        "`;",
      ].join("\n");
      assert.equal(parseInlineIgnores(b1SrcCont, { filePath: "a.ts" }).length, 0, "R132 b1-cont: chained \\\\n ignores comment");
      const b1Surf = extractImportantStyleSurfacePreservingLines(b1SrcCont, false, { filePath: "a.ts" });
      assert.doesNotMatch(b1Surf, /#ff00aa/, "R132 b1: string #ff00aa !important masked across \\\\n");
      assert.match(b1Surf, /#123456 !important/, "R132 b1: real #123456 !important preserved");
      const b1TwoLine = [
        "const S = css`",
        '  content: "a\\\\',
        '#ff00aa !important"; color: #123456 !important;',
        "`;",
      ].join("\n");
      const b1TwoLineSurf = extractImportantStyleSurfacePreservingLines(b1TwoLine, false, { filePath: "a.ts" });
      assert.doesNotMatch(b1TwoLineSurf, /#ff00aa/, "R132 b1-2line: string #ff00aa !important masked across \\\\n");
      assert.match(b1TwoLineSurf, /#123456 !important/, "R132 b1-2line: real #123456 !important preserved");

      const b1MaskLf = maskCssQuotedStringsInTemplatePreservingLines('content: "a\\\\\n#fff"; color: #123;', " ");
      assert.doesNotMatch(b1MaskLf, /#fff/, "R132 b1-lf: #fff masked inside \\\\n CSS string");
      assert.match(b1MaskLf, /; color: #123;/, "R132 b1-lf: color: #123 outside string preserved");

      const b1MaskCrlf = maskCssQuotedStringsInTemplatePreservingLines('content: "a\\\\\r\n#fff"; color: #123;', " ");
      assert.doesNotMatch(b1MaskCrlf, /#fff/, "R132 b1-crlf: #fff masked inside \\\\r\\n CSS string");
      assert.match(b1MaskCrlf, /; color: #123;/, "R132 b1-crlf: color: #123 outside string preserved");

      const b1Bs3Quote = maskCssQuotedStringsInTemplatePreservingLines('content: "a\\\\\\\n"#fff"; color: #123;', " ");
      assert.doesNotMatch(b1Bs3Quote, /#fff/, "R132 b1-bs3q: \\\\\\n quote cooks to escaped \\\" inside CSS string");
      assert.match(b1Bs3Quote, /; color: #123;/, "R132 b1-bs3q: trailing color preserved");

      const b1Bs3Nl = maskCssQuotedStringsInTemplatePreservingLines('content: "a\\\\\\\n\n#fff"; color: #123;', " ");
      assert.doesNotMatch(b1Bs3Nl, /#fff/, "R132 b1-bs3nl: \\\\\\n + \\n cooks to CSS line continuation");
      assert.match(b1Bs3Nl, /; color: #123;/, "R132 b1-bs3nl: trailing color preserved");

      const b1Bs4Nl = maskCssQuotedStringsInTemplatePreservingLines('content: "a\\\\\\\\\ncolor: #123;', " ");
      assert.match(b1Bs4Nl, /color: #123;/, "R132 b1-bs4nl: \\\\\\\\n unescaped newline closes CSS string");

      const b1ChainedClose = maskCssQuotedStringsInTemplatePreservingLines('content: "a\\\\\\\n\\\\"; color: #123;', " ");
      assert.match(b1ChainedClose, /; color: #123;/, "R132 b1-chain: \\\\\\n\\\\ quote closes CSS string");

      const b1OutBs3 = stripCssCommentsInTemplatePreservingLines('.a\\\\\\\n" { /* strip */ color: red; }');
      assert.doesNotMatch(b1OutBs3, /strip/, "R132 b1-out: \\\\\\n quote outside string stays escaped");
      assert.match(b1OutBs3, /color: red;/, "R132 b1-out: rule after stripped comment preserved");

      // Finding 2 [HIGH]: PrivateIdentifier #return / #new division vs regex
      const b2Main = [
        "class C {",
        "  #return = 10;",
        "  f() {",
        '    return this.#return / 2 + "` / `";',
        "  }",
        "  // dsaf-ignore dsaf/important-override -- real waiver",
        '  g() { return <svg><path fill="#ff00aa" /></svg>; }',
        "}",
      ].join("\n");
      assert.equal(parseInlineIgnores(b2Main, { filePath: "a.tsx" }).length, 1, "R132 b2: this.#return / 2 preserves waiver");
      assert.equal(findSvgBlockRanges(b2Main, { filePath: "a.tsx" }).length, 1, "R132 b2: this.#return / 2 preserves subsequent <svg>");
      assert.equal(skipJsRegexInExpr("this.#return / 2 + x / 2", "this.#return / 2 + x / 2".indexOf("/"), "n", 0), -1, "R132 b2: this.#return / 2 is division");
      const b2Ctrl = 'if (this.#return / 2 + "a / b") !/regex/.test(y);';
      assert.equal(skipJsRegexInExpr(b2Ctrl, b2Ctrl.indexOf("/regex"), "!", 0), b2Ctrl.indexOf(".test"), "R132 b2: unary ! after if (this.#return / 2)");
      const b2New = 'const a = this.#new / 2 + "/ "; /* strip-r132 */';
      assert.doesNotMatch(stripCommentsPreservingLines(b2New, { filePath: "a.ts" }), /strip-r132/, "R132 b2: this.#new / 2 strips trailing comment");
      const b2DotCmt = 'const a = this. /* c */ return / 2 + "/ "; /* strip-r132-dot */';
      assert.equal(skipJsRegexInExpr(b2DotCmt, b2DotCmt.indexOf("/ 2"), "n", 0), -1, "R132 b2: this. /* c */ return / 2 is division");

      // Finding 3 [MEDIUM]: allowJsx propagation for Astro frontmatter and non-JSX TS
      const b3Astro = [
        "---",
        "const el = <HTMLElement>node // check if",
        "`",
        "---",
        "<style>.spoof { color: #112233 !important; }</style>",
        "// dsaf-ignore dsaf/important-override -- spoofed inside frontmatter string",
        "`",
        "// dsaf-ignore dsaf/hardcoded-color -- real waiver in frontmatter",
        'const c = "#123456";',
        "---",
        "<!-- dsaf-ignore dsaf/hardcoded-color -- real waiver after frontmatter -->",
        "<style>.real { color: #445566; }</style>",
      ].join("\n");
      assert.deepEqual(
        extractRealStyleBlocks(b3Astro, null, { filePath: "Page.astro" }).map((b) => b.text),
        [".real { color: #445566; }"],
        "R132 b3-astro: spoofed style inside frontmatter template ignored"
      );
      const astroIgnores = parseInlineIgnores(b3Astro, { filePath: "Page.astro" });
      assert.equal(astroIgnores.length, 2, "R132 b3-astro: preserves frontmatter and post-frontmatter waivers without spoofed string waiver");
      assert.deepEqual(
        astroIgnores.map((x) => ({ ruleId: x.ruleId, line: x.line, targetLine: x.targetLine })),
        [
          { ruleId: "dsaf/hardcoded-color", line: 8, targetLine: 9 },
          { ruleId: "dsaf/hardcoded-color", line: 11, targetLine: 12 },
        ],
        "R132 b3-astro: exact waiver lines preserved"
      );

      const b3Ts = [
        "const el = <HTMLElement>node // check if",
        "`",
        'const c = "#ff00aa";',
        "`",
      ].join("\n");
      assert.equal(canStartJsTemplateLiteral(b3Ts, b3Ts.indexOf("`"), null, false), true, "R132 b3-ts: non-JSX backtick starts template");
      const tsSpans = scanMarkupContexts(b3Ts, { filePath: "a.ts" }).jsStringSpans;
      assert.ok(
        tsSpans.some(([a, b]) => a === b3Ts.indexOf("`") && b === b3Ts.lastIndexOf("`") + 1),
        "R132 b3-ts: scanMarkupContexts records full template literal span"
      );
      assert.equal(
        canStartJsTemplateLiteral("const r = <p>x</p>\n`hello`", "const r = <p>x</p>\n`hello`".indexOf("`")),
        true,
        "R132 b3-jsx: closed <p>x</p> template preserved"
      );
      assert.match(
        stripCommentsPreservingLines("const r = <Input />\n`/* keep-r132 */`", { filePath: "a.tsx" }),
        /keep-r132/,
        "R132 b3-tsx: JSX self-closing template preserved"
      );
    }

    {
      // Round 133 regressions:
      // Finding 1 [MEDIUM]: scoped CSS/style directives must not waive across empty blank lines
      const styledBlank = [
        "const Card = styled.div`",
        "  /* dsaf-ignore dsaf/hardcoded-color -- brand swatch token pending migration */",
        "",
        "  color: #ff00aa;",
        "`;",
      ].join("\n");
      const styledBlankRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", line: 4, message: "hex" }],
        styledBlank,
        "Card.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(styledBlankRes.waived.length, 0, "R133 f1: styled blank line stops waiver");
      assert.equal(styledBlankRes.unusedIgnores.length, 1, "R133 f1: styled blank line flags unused ignore");

      const styleJsxBlank = [
        "<style jsx>{`",
        "  /* dsaf-ignore dsaf/hardcoded-color -- brand swatch token pending migration */",
        "",
        "  .a { color: #ff00aa; }",
        "`}</style>",
      ].join("\n");
      const styleJsxBlankRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", line: 4, message: "hex" }],
        styleJsxBlank,
        "Card.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(styleJsxBlankRes.waived.length, 0, "R133 f1: style-jsx blank line stops waiver");
      assert.equal(styleJsxBlankRes.unusedIgnores.length, 1, "R133 f1: style-jsx blank line flags unused ignore");

      const inlineStyleBlank = [
        '<div style="',
        "  /* dsaf-ignore dsaf/hardcoded-color -- brand swatch token pending migration */",
        "",
        '  color: #ff00aa;',
        '" />',
      ].join("\n");
      const inlineStyleBlankRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", line: 4, message: "hex" }],
        inlineStyleBlank,
        "Card.html",
        { reportUnusedIgnores: true }
      );
      assert.equal(inlineStyleBlankRes.waived.length, 0, "R133 f1: inline style attr blank line stops waiver");
      assert.equal(inlineStyleBlankRes.unusedIgnores.length, 1, "R133 f1: inline style attr blank line flags unused ignore");

      const styledTrailingOuter = [
        "const Card = styled.div`",
        "  /* dsaf-ignore dsaf/hardcoded-color -- trailing inside styled */",
        '`; const c = "#ff00aa";',
      ].join("\n");
      const styledTrailingRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", line: 3, message: "hex" }],
        styledTrailingOuter,
        "Card.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(styledTrailingRes.waived.length, 0, "R133 f1: trailing scoped ignore must not waive outer JS on closing backtick line");
      assert.equal(styledTrailingRes.unusedIgnores.length, 1, "R133 f1: trailing scoped ignore flagged unused");

      const styledInterveningCmt = [
        "const Card = styled.div`",
        "  /* dsaf-ignore dsaf/hardcoded-color -- valid reason */",
        "  /* regular CSS note */",
        "  color: #ff00aa;",
        "`;",
      ].join("\n");
      const styledInterRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", line: 4, message: "hex" }],
        styledInterveningCmt,
        "Card.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(styledInterRes.waived.length, 1, "R133 f1: intervening regular CSS comment inside styled still skips");
      assert.equal(styledInterRes.unusedIgnores.length, 0, "R133 f1: no unused ignore when intervening CSS comment skips");

      const styledMultilineCmt = [
        "const Card = styled.div`",
        "  /* dsaf-ignore dsaf/hardcoded-color -- valid reason */",
        "  /* line 1",
        "",
        "     line 3 */",
        "  color: #ff00aa;",
        "`;",
      ].join("\n");
      const styledMultiRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", line: 6, message: "hex" }],
        styledMultilineCmt,
        "Card.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(styledMultiRes.waived.length, 1, "R133 f1: blank line inside multiline CSS comment still skips");
      assert.equal(styledMultiRes.unusedIgnores.length, 0, "R133 f1: multiline CSS comment waiver used");

      const styledStackedDirs = [
        "const Card = styled.div`",
        "  /* dsaf-ignore dsaf/hardcoded-color -- swatch reason */",
        "  /* dsaf-ignore dsaf/important-override -- host cascade reason */",
        "  color: #ff00aa !important;",
        "`;",
      ].join("\n");
      const styledStackedRes = applyIgnores(
        [
          { ruleId: "dsaf/hardcoded-color", line: 4, message: "hex" },
          { ruleId: "dsaf/important-override", line: 4, message: "important" },
        ],
        styledStackedDirs,
        "Card.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(styledStackedRes.waived.length, 2, "R133 f1: stacked scoped dsaf-ignore directives waive line 4");
      assert.equal(styledStackedRes.unusedIgnores.length, 0, "R133 f1: both stacked directives used");

      // Finding 2 [MEDIUM]: computed/cast content keys & bracketed TS-cast keys in copyStringLiteralsPreservingLines
      const compObj = 'export const A = () => <div style={{ ["content"]: "#ff00aa !important" }} />;';
      assert.equal(extractImportantStyleSurfacePreservingLines(compObj, false, { filePath: "A.tsx" }).trim(), "", "R133 f2: computed [\"content\"] skipped");
      const tplObj = 'export const A = () => <div style={{ [`content`]: "#ff00aa !important" }} />;';
      assert.equal(extractImportantStyleSurfacePreservingLines(tplObj, false, { filePath: "A.tsx" }).trim(), "", "R133 f2: computed [`content`] skipped");
      const tsCastObj = 'const S = styled.div({ ["content" as const]: "!important" });';
      assert.equal(extractImportantStyleSurfacePreservingLines(tsCastObj, false, { filePath: "A.tsx" }).trim(), "", "R133 f2: [\"content\" as const] skipped");
      const parenSatObj = 'const S = styled.div({ [("content" satisfies string)!]: "#ff00aa !important" });';
      assert.equal(extractImportantStyleSurfacePreservingLines(parenSatObj, false, { filePath: "A.tsx" }).trim(), "", "R133 f2: [(\"content\" satisfies string)!] skipped");
      const ternaryContent = 'const S = styled.div({ ["content"]: ok ? "#ff00aa !important" : "#123456" });';
      assert.equal(extractImportantStyleSurfacePreservingLines(ternaryContent, false, { filePath: "A.tsx" }).trim(), "", "R133 f2: ternary under computed [\"content\"] skipped");
      const nonContentCast = 'const S = styled.div({ ["color" as const]: "#ff00aa !important" });';
      assert.equal(extractImportantStyleSurfacePreservingLines(nonContentCast, false, { filePath: "A.tsx" }).trim(), "#ff00aa !important", "R133 f2: [\"color\" as const] suppresses key only");
      const arrayStyleVal = 'const S = styled.div({ color: ["#ff00aa", "#123456"] });';
      const arraySurf = extractImportantStyleSurfacePreservingLines(arrayStyleVal, false, { filePath: "A.tsx" });
      assert.match(arraySurf, /#ff00aa/, "R133 f2: array style value #ff00aa preserved");
      assert.match(arraySurf, /#123456/, "R133 f2: array style value #123456 preserved");
    }

    {
      // Finding 1 [MEDIUM]: isNonCallHelperDecl ternary/expr boundaries + JSX/TS cast branch after ':'
      const impJsx = 'const x = cond ? css({ color: "#ff00aa !important" }) : <div className="x">{children}</div>;';
      assert.match(
        extractImportantStyleSurfacePreservingLines(impJsx, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f1: ternary css() before JSX branch preserves !important"
      );
      const impTs = 'const x = cond ? css({ color: "#ff00aa !important" }) : fallback as { color: string };';
      assert.match(
        extractImportantStyleSurfacePreservingLines(impTs, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f1: ternary css() before TS cast preserves !important"
      );
      const prop = 'const x = cond ? css({ "--brand-red": "#ff00aa" }) : <div>{children}</div>;';
      const propIdx = prop.indexOf("css");
      const propOpen = prop.indexOf("(", propIdx);
      const propClose = prop.indexOf(")", prop.indexOf("}", propOpen));
      assert.equal(isNonCallHelperDecl(prop, propIdx, propOpen, propClose), false, "R134 f1: ternary css({ --var }) is call");
      const tpl = "const x = cond ? css(`color: #ff00aa !important;`) : <div>{children}</div>;";
      assert.match(
        extractImportantStyleSurfacePreservingLines(tpl, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f1: ternary css(`...`) preserves !important"
      );
      const ign = [
        'const x = cond ? css("/* dsaf-ignore dsaf/hardcoded-color -- valid fallback */") : <div>{children}</div>;',
        'const y = "#ff00aa";',
      ].join("\n");
      const ignIdx = ign.indexOf("css");
      assert.equal(
        isNonCallHelperDecl(ign, ignIdx, ign.indexOf("(", ignIdx), ign.indexOf(")", ign.indexOf('")', ignIdx))),
        false,
        "R134 f1: ternary css(ignore) before JSX is call"
      );
      const switchCase = 'switch (x) { case css({ color: "#ff00aa !important" }): { break; } }';
      assert.match(
        extractImportantStyleSurfacePreservingLines(switchCase, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f1: switch case css() call preserves !important"
      );
      const multiTernary = [
        "const x = cond ?",
        '  css({ color: "#ff00aa !important" })',
        "  : <div>{children}</div>;",
      ].join("\n");
      assert.match(
        extractImportantStyleSurfacePreservingLines(multiTernary, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f1: multiline ternary css() preserves !important"
      );
      const declPositiveCases = [
        ["class method", "class A { css(x: string): ReturnType { return x; } }"],
        ["class after }", "class A { m() {} css(x: string): { color: string } { return { color: x }; } }"],
        ["interface method", "interface I { css(x: string): void; }"],
        ["object method", "const o = { a: 1, css(x: string): string { return x; } };"],
      ];
      for (const [label, src] of declPositiveCases) {
        const mIdx = src.indexOf("css(");
        const oIdx = src.indexOf("(", mIdx);
        const cIdx = src.indexOf(")", oIdx);
        assert.equal(isNonCallHelperDecl(src, mIdx, oIdx, cIdx), true, `R134 f1 pos (${label}): true decl`);
      }

      // Finding 2 [MEDIUM]: regex literals after comparison/shift operators (<, >, <<, >>, >>>)
      const jsxSrc = '<div style={{ color: (a > /"/.test(s)) ? "#ff00aa !important" : "red" }} />';
      assert.match(
        extractImportantStyleSurfacePreservingLines(jsxSrc, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f2: a > /\"/ in JSX style attr preserves !important"
      );
      const attrsSrc = 'const B = styled.div.attrs(() => ({ x: a > /"/.test(s), style: { color: "#ff00aa !important" } }))``;';
      assert.match(
        extractImportantStyleSurfacePreservingLines(attrsSrc, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f2: a > /\"/ in styled.attrs preserves !important"
      );
      const tsSrc = [
        "const ok = len > /`/.source.length;",
        "// dsaf-ignore dsaf/hardcoded-color -- real token override",
        "const Box = css`color: #ff00aa !important;`;",
      ].join("\n");
      const tsIgRes = applyIgnores([{ ruleId: "dsaf/hardcoded-color", line: 3, message: "hex" }], tsSrc, "A.tsx", {
        reportUnusedIgnores: true,
      });
      assert.equal(tsIgRes.waived.length, 1, "R134 f2: len > /`/ waiver applies");
      assert.equal(tsIgRes.unusedIgnores.length, 0, "R134 f2: len > /`/ waiver used");
      const ccWaiver = "const r = x > /[//]/; // dsaf-ignore dsaf/hardcoded-color -- real waiver reason";
      const ccRes = applyIgnores([{ ruleId: "dsaf/hardcoded-color", line: 1, message: "hex" }], ccWaiver, "A.ts", {
        reportUnusedIgnores: true,
      });
      assert.equal(ccRes.waived.length, 1, "R134 f2: x > /[//]/ recognizes trailing line waiver");
      assert.equal(ccRes.unusedIgnores.length, 0, "R134 f2: x > /[//]/ trailing line waiver used");
      const ccGeneric = "const k = x > /[//]/; const Box = css<T>`color: #ff00aa !important;`;";
      assert.match(
        extractImportantStyleSurfacePreservingLines(ccGeneric, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f2: x > /[//]/ allows subsequent css<T> generic template"
      );
      for (const op of ["<", "<<", ">", ">>", ">>>"]) {
        const opSrc = `const r = a ${op} /[//]/.source.length; // dsaf-ignore dsaf/hardcoded-color -- valid reason`;
        const opRes = applyIgnores([{ ruleId: "dsaf/hardcoded-color", line: 1, message: "hex" }], opSrc, "A.ts");
        assert.equal(opRes.waived.length, 1, `R134 f2: operator ${op} allows regex with [//]`);
      }
      assert.equal(skipJsRegexInExpr('a > /"/.test(s)', 4, ">", 0, true, true), 7, "R134 f2: skipJsRegexInExpr a > /\"/");
      for (const jsxClose of ['<div /> / "div"', '<div>a</div> / "div"', '<></> / "div"', '<br> / "div"']) {
        assert.equal(
          skipJsRegexInExpr(jsxClose, jsxClose.indexOf('/ "'), ">", 0, true, true),
          -1,
          `R134 f2: JSX tag close (${jsxClose}) must not start regex`
        );
      }

      // Finding 3 [LOW]: findBlockCommentOpenBack exact O(1) fast-path & -1 fallback
      assert.equal(stripTrailingTsCastEnd('"/*" + /foo*/ as any', 0, 20), 13, "R134 f3: string /* + regex /foo*/ as any");
      assert.equal(stripTrailingTsCastEnd('"/*" + /foo*/!', 0, 14), 13, "R134 f3: string /* + regex /foo*/!");
      assert.equal(stripTrailingTsCastEnd('"/*" + /foo*/ as const', 0, 22), 13, "R134 f3: string /* + regex /foo*/ as const");
      assert.equal(stripTrailingTsCastEnd("/* c1 */ const r = /foo*/ as any", 0, 32), 25, "R134 f3: prior comment + regex /foo*/ as any");
      assert.equal(stripTrailingTsCastEnd('const a = "/*" + x /* real */ as any', 0, 36), 18, "R134 f3: string /* before real /* real */");
      assert.equal(stripTrailingTsCastEnd("x /* real */ as any", 0, 19), 1, "R134 f3: normal trailing block comment");
      assert.equal(stripTrailingTsCastEnd('"/*" + (a > /foo*/) as any', 0, 26), 19, "R134 f3: paren comparison regex before as any");
      assert.equal(
        skipJsRegexInExpr('"/*" + /foo*/ / 2', '"/*" + /foo*/ / 2'.indexOf("/ 2"), "/", 0, true, true),
        -1,
        "R134 f3: / 2 after /* + /foo*/ is division"
      );
    }

    {
      // Finding 1 [MEDIUM]: isJsxTagCloseGt must not treat */ before > as JSX />
      assert.equal(
        skipJsRegexInExpr('const r = a/* c */> /"/.test(x);', 20, ">", 0, true, true),
        23,
        "R135 f1: a/* c */> /\"/ starts regex"
      );
      assert.equal(
        findBalancedDelimEndSimple('{ const r = a/* c */> /"/.test(x); }', 0, "{", "}", true),
        35,
        "R135 f1: balanced delim handles a/* c */> /\"/"
      );
      assert.deepEqual(
        findScriptCloseRaw('<script lang="tsx">const r = a/* c */> /"<\\/script>/.test(x);</script>', 19, true),
        { closeStart: 61, closeEnd: 70 },
        "R135 f1: findScriptCloseRaw handles a/* c */> regex"
      );
      const r135Attrs = 'const C = styled.div.attrs(() => { const r = a/* c */> /"/.test(x); return { style: { color: "#ff0000" } }; })``;';
      assert.deepEqual(
        extractStyledAttrsStyleValueSpans(r135Attrs, 27, 109, true),
        [[83, 105]],
        "R135 f1: extractStyledAttrsStyleValueSpans preserves style after a/* c */> regex"
      );
      assert.deepEqual(
        scanMarkupContexts('<div>{a/* c */> /"/.test(x) ? <span style={{ color: "#ff0000" }}>x</span> : null}</div>', {
          filePath: "a.tsx",
        }).proseSpans,
        [[65, 66]],
        "R135 f1: scanMarkupContexts does not leak JSX expr into proseSpans"
      );
      const realCommentBeforeSelfClose = '<div /* c *//> / "div"';
      assert.equal(
        skipJsRegexInExpr(realCommentBeforeSelfClose, realCommentBeforeSelfClose.indexOf('/ "'), ">", 0, true, true),
        -1,
        "R135 f1 neg: real <div /* c *//> keeps rejecting regex"
      );

      // Finding 2 [MEDIUM]: isTemplatePrefixOp */ guard + allowJsx propagation
      assert.equal(
        canStartJsTemplateLiteral("const r = a/* c */> `// keep\n`;", 20, null, null, true),
        true,
        "R135 f2: a/* c */> opens template with allowJsx=true"
      );
      assert.equal(
        canStartJsTemplateLiteral("const r = a/* c */> `// keep\n`;", 20, null, null, false),
        true,
        "R135 f2: a/* c */> opens template with allowJsx=false"
      );
      const astroFm = "---\nconst r = a/* c */> `\n---\n`;\nconst x = 1; // strip me\n---\n<p>See // keep prose</p>";
      const astroStripped = stripCommentsPreservingLines(astroFm, { filePath: "a.astro" });
      assert.equal(astroStripped.includes("// strip me"), false, "R135 f2: Astro frontmatter // strip me is stripped");
      assert.equal(astroStripped.includes("// keep prose"), true, "R135 f2: Astro HTML // keep prose is preserved");
      const astroProse = scanMarkupContexts(astroFm, { filePath: "a.astro" }).proseSpans;
      assert.ok(astroProse.length >= 1, "R135 f2: Astro post-frontmatter prose found");
      assert.ok(
        astroProse.every(([s]) => s >= astroFm.indexOf("\n<p>")),
        "R135 f2: Astro frontmatter code excluded from proseSpans"
      );
      assert.ok(
        astroProse.some(([s, e]) => astroFm.slice(s, e) === "See // keep prose"),
        "R135 f2: Astro HTML body prose preserved"
      );
      const htmlCommentTpl = "<!-- comment --> `prose`";
      assert.equal(
        canStartJsTemplateLiteral(htmlCommentTpl, htmlCommentTpl.indexOf("`"), null, null, true),
        false,
        "R135 f2 neg: HTML comment before backtick stays false"
      );
      const multiLineSelfCloseTpl = 'prose <Input\n  type="text"\n/> `code`';
      assert.equal(
        canStartJsTemplateLiteral(multiLineSelfCloseTpl, multiLineSelfCloseTpl.indexOf("`"), null, null, true),
        false,
        "R135 f2 neg: multiline self-closing JSX tag before backtick stays false"
      );

      // Finding 3 [LOW]: instanceof keyword across expression-prefix scanners
      assert.equal(
        skipJsRegexInExpr("const ok = x instanceof /`/;", 24, "f", 0, true, false),
        27,
        "R135 f3: x instanceof /`/ skips regex"
      );
      assert.equal(
        parseInlineIgnores('const ok = x instanceof /"/; // dsaf-ignore dsaf/hardcoded-color -- valid reason', {
          filePath: "a.ts",
        }).length,
        1,
        "R135 f3: trailing waiver recognized after x instanceof /\"/"
      );
      assert.equal(
        parseInlineIgnores(
          'const ok = x instanceof /`/;\n// dsaf-ignore dsaf/hardcoded-color -- valid token exemption\nconst c = "#ff0000";',
          { filePath: "a.ts" }
        ).length,
        1,
        "R135 f3: next-line waiver recognized after x instanceof /`/"
      );
      assert.equal(
        stripCommentsPreservingLines(
          'const ok = x instanceof /"/; // dsaf-ignore dsaf/hardcoded-color -- valid reason',
          { filePath: "a.ts" }
        ).includes("dsaf-ignore"),
        false,
        "R135 f3: trailing comment stripped after x instanceof /\"/"
      );
      assert.equal(
        findBalancedDelimEndSimple("{ x instanceof /`/; }", 0, "{", "}", false),
        20,
        "R135 f3: balanced delim handles x instanceof /`/"
      );
      assert.equal(
        isCtrlParenAt('const a = x instanceof /"/; if /* ( */ (ok) /a"/.test(y);', 39, 0, false),
        true,
        "R135 f3: isCtrlParenAt handles x instanceof /\"/"
      );
      assert.equal(
        canStartJsTemplateLiteral("const r = x instanceof `// keep\n`;", 23, null, null, false),
        true,
        "R135 f3: x instanceof opens template literal"
      );
      assert.deepEqual(
        computeJsOuterStringSpans("const r = x instanceof `// keep\n`;", { filePath: "a.ts" }),
        [[23, 33]],
        "R135 f3: computeJsOuterStringSpans captures template after instanceof"
      );
      assert.equal(
        skipJsRegexInExpr("obj.instanceof / 2 + x / 2", "obj.instanceof / 2 + x / 2".indexOf("/ 2"), "f", 0, true, false),
        -1,
        "R135 f3 neg: obj.instanceof / 2 is division"
      );
      assert.equal(
        skipJsRegexInExpr(
          "this.#instanceof / 2 + x / 2",
          "this.#instanceof / 2 + x / 2".indexOf("/ 2"),
          "f",
          0,
          true,
          false
        ),
        -1,
        "R135 f3 neg: this.#instanceof / 2 is division"
      );
    }

    {
      // Finding 1 [HIGH]: findBalancedOpenBack skips JS regexes & comments
      const s1 =
        "if (/)/.test(x)) `/* inside template`\nconst a = 1; // dsaf-ignore dsaf/off-grid-spacing -- must parse now";
      assert.equal(canStartJsTemplateLiteral(s1, s1.indexOf("`"), null, null, false), true, "R136 f1: /)/.test(x)) opens template");
      assert.equal(computeJsOuterStringSpans(s1, { filePath: "a.js" }).length, 1, "R136 f1: outer string span captured");
      const stripped1 = stripCommentsPreservingLines(s1, { filePath: "a.js" });
      assert.match(stripped1, /const a = 1;/, "R136 f1: const a = 1 preserved");
      assert.equal(stripped1.includes("dsaf-ignore"), false, "R136 f1: line 2 comment stripped");
      assert.equal(parseInlineIgnores(s1, { filePath: "a.js" }).length, 1, "R136 f1: line 2 waiver parsed");
      assert.equal(
        canStartJsTemplateLiteral('if (cond /* " */) `hi`', 18, null, null, false),
        true,
        'R136 f1: if (cond /* " */) opens template'
      );
      const s1c = "if (cond // )\n) `hi`";
      assert.equal(
        canStartJsTemplateLiteral(s1c, s1c.indexOf("`"), null, null, false),
        true,
        "R136 f1: line comment ) inside ctrl header opens template"
      );
      const s1t = 'if (`a)${fn(")")}`) `hi`';
      assert.equal(
        canStartJsTemplateLiteral(s1t, s1t.lastIndexOf("`hi`"), null, null, false),
        true,
        "R136 f1: template ${fn(\")\")} inside ctrl header opens template"
      );

      // Finding 2 [MEDIUM]: dynamic bracketed & event attributes in isHtmlAttrAssign & inOpenTagAttr
      const vueDynCases = [
        '<template>\n  <div :[prop]="foo\nbar"><!-- dsaf-ignore dsaf/off-grid-spacing -- valid reason --></div>\n</template>',
        '<template>\n  <div @[event]="foo\nbar"><!-- dsaf-ignore dsaf/off-grid-spacing -- valid reason --></div>\n</template>',
        '<template>\n  <div v-bind:[prop]="foo\nbar"><!-- dsaf-ignore dsaf/off-grid-spacing -- valid reason --></div>\n</template>',
        '<template>\n  <div (click)="foo\nbar"><!-- dsaf-ignore dsaf/off-grid-spacing -- valid reason --></div>\n</template>',
      ];
      for (const vueSrc of vueDynCases) {
        assert.equal(parseInlineIgnores(vueSrc, { filePath: "App.vue" }).length, 1, `R136 f2: parses waiver after ${vueSrc.slice(18, 32)}`);
        assert.equal(
          stripCommentsPreservingLines(vueSrc, { filePath: "App.vue" }).includes("dsaf-ignore"),
          false,
          `R136 f2: masks HTML comment after ${vueSrc.slice(18, 32)}`
        );
      }
      const jsArrAssign = 'arr[0] = "foo\n// dsaf-ignore dsaf/off-grid-spacing -- valid reason here"';
      assert.equal(
        parseInlineIgnores(jsArrAssign, { filePath: "a.js" }).length,
        1,
        "R136 f2 neg: JS array index assign must not enable multiline attr"
      );

      // Finding 3 [MEDIUM]: isValidJsObjKeyPos handles strings/templates with JSX-like tags and regex delimiters
      const objHtml = '{ html: "<div>", "--bg": "#123456" }';
      assert.equal(isValidJsObjKeyPos(objHtml, objHtml.indexOf('"--bg"')), true, 'R136 f3: html: "<div>" object key');
      const objRe = '{ re: /}/, "--bg": "#123456" }';
      assert.equal(isValidJsObjKeyPos(objRe, objRe.indexOf('"--bg"')), true, "R136 f3: /}/ regex object key");
      const objTpl = '{ tpl: `<div>`, "--bg": "#123456" }';
      assert.equal(isValidJsObjKeyPos(objTpl, objTpl.indexOf('"--bg"')), true, "R136 f3: tpl: `<div>` object key");
      assert.equal(
        blankStyledTemplateCustomPropsPreservingLines('css({ html: "<div>", "--x: #123456;": "a" })'),
        'css({ html: "<div>", "--x: #123456;": "a" })',
        "R136 f3: object key --x preserved"
      );
      const negJsx = 'const el = <div>{cond && <span>Hello, "--fake": "#fff"</span>}</div>;';
      assert.equal(isValidJsObjKeyPos(negJsx, negJsx.indexOf('"--fake"')), false, "R136 f3 neg: open JSX children rejected");
      const negFn = 'const fn = () => { const a = 1, "--fake": 2 };';
      assert.equal(isValidJsObjKeyPos(negFn, negFn.indexOf('"--fake"')), false, "R136 f3 neg: function block before { rejected");

      // Finding 4 [LOW]: findBlockCommentOpenBack & isTsNonNullBang look ahead past closeSlashIdx/q for generic signatures
      const genAfterCmt = "const x = styled<{ fn: <T>(x: T) /* c */ => void }>`color: #123456`;";
      assert.equal(endsWithGenericTaggedTemplate(genAfterCmt, genAfterCmt.indexOf("`"), true), true, "R136 f4: <T>(x: T) /* c */ => void");
      const genMidCmt = "const x = styled<{ fn: <T> /* c */ (x: T) => void }>`color: #123456`;";
      assert.equal(endsWithGenericTaggedTemplate(genMidCmt, genMidCmt.indexOf("`"), true), true, "R136 f4: <T> /* c */ (x: T) => void");
      const genInnerCmt = "const x = styled<{ fn: <T>(x: T /* c */) => void }>`color: #123456`;";
      assert.equal(endsWithGenericTaggedTemplate(genInnerCmt, genInnerCmt.indexOf("`"), true), true, "R136 f4: <T>(x: T /* c */) => void");
      const genBang = "const f = <T>(x = y! / 2) => x;";
      assert.equal(
        skipJsRegexInExpr(genBang, genBang.indexOf("/ 2"), "!", 0, true, true),
        -1,
        "R136 f4: y! / 2 inside <T>(...) => x is division"
      );

      // Finding 5 [LOW]: maskProseAndDocStringsPreservingLines matches DOC_ATTR_RE across comments using sForCtx
      assert.equal(
        maskProseAndDocStringsPreservingLines('<div title /* note */ ="#ff00aa" />', { filePath: "A.tsx" }).includes("#ff00aa"),
        false,
        "R136 f5: doc attr string masked across inline comment"
      );
      assert.equal(
        maskProseAndDocStringsPreservingLines('<div title /* note */ ={"#ff00aa"} />', { filePath: "A.tsx" }).includes("#ff00aa"),
        false,
        "R136 f5: doc attr braced expr masked across inline comment"
      );
      assert.equal(
        maskProseAndDocStringsPreservingLines('<div className /* note */ ={"use #ff00aa"} />', { filePath: "A.tsx" }).includes("#ff00aa"),
        true,
        "R136 f5 neg: className attr braced expr remains unmasked across inline comment"
      );
    }

    {
      // Finding 1 [MEDIUM]: HTML RCDATA elements (<title>, <textarea>) treated as raw text in HTML/SFCs
      const taStyle = "<textarea><style>.a{color:#fff !important}</style></textarea>";
      assert.deepEqual(extractRealStyleBlocks(taStyle, null, { filePath: "a.html" }), [], "R137 f1: style inside <textarea> ignored");
      assert.equal(
        extractImportantStyleSurfacePreservingLines(taStyle, false, { filePath: "a.html" }).trim(),
        "",
        "R137 f1: !important inside <textarea> ignored"
      );
      const taSvg = '<textarea><svg><path fill="#fff"/></svg></textarea>';
      assert.deepEqual(findSvgBlockRanges(taSvg, { filePath: "a.html" }), [], "R137 f1: svg inside <textarea> ignored");
      const taScript = '<textarea><script>const x = 1;</textarea><div style="color:#000 !important">after</div>';
      assert.match(
        extractImportantStyleSurfacePreservingLines(taScript, false, { filePath: "a.html" }),
        /!important/,
        "R137 f1: unclosed <script> inside <textarea> does not swallow trailing elements"
      );
      const titleHtmlCmt = "<title>Price <!--</title>\n<style>.a { color: #ff0000 !important; }</style>";
      assert.equal(
        extractRealStyleBlocks(titleHtmlCmt, null, { filePath: "a.html" }).length,
        1,
        "R137 f1: <!-- inside <title> does not eat following <style>"
      );
      assert.match(
        extractImportantStyleSurfacePreservingLines(titleHtmlCmt, false, { filePath: "a.html" }),
        /!important/,
        "R137 f1: !important preserved after <title>Price <!--</title>"
      );
      const taFakeComment = [
        "<textarea>/* keep */ // dsaf-ignore dsaf/important-override -- fake inside rcdata",
        '"unclosed',
        "</textarea>",
        "<!-- dsaf-ignore dsaf/important-override -- valid reason here -->",
        "<style>.b{color:#111 !important}</style>",
      ].join("\n");
      const taIgnores = parseInlineIgnores(taFakeComment, { filePath: "a.html" });
      assert.equal(taIgnores.length, 1, "R137 f1: ignores comments inside <textarea> while parsing line 4 waiver");
      assert.equal(taIgnores[0].line, 4, "R137 f1: waiver is only on line 4");
      assert.equal(
        extractRealStyleBlocks(taFakeComment, null, { filePath: "a.html" }).length,
        1,
        "R137 f1: unclosed quote in <textarea> does not hide line 5 <style>"
      );
      const taStyleAttr = '<textarea style="color: #ff00aa !important"><style>.fake{color:#111 !important}</style></textarea>';
      const taStyleAttrSurf = extractImportantStyleSurfacePreservingLines(taStyleAttr, false, { filePath: "a.html" });
      assert.match(taStyleAttrSurf, /#ff00aa !important/, "R137 f1: <textarea style> attr preserved");
      assert.equal(taStyleAttrSurf.includes(".fake"), false, "R137 f1: inner fake <style> inside <textarea> masked");
      const svgWithTitle = '<svg><title>User\'s chart</title><path fill="url(#deadbeef)" /></svg>';
      assert.deepEqual(
        findSvgBlockRanges(svgWithTitle, { filePath: "a.html" }),
        [{ start: 0, end: svgWithTitle.length }],
        "R137 f1: SVG <title> keeps outer SVG block intact"
      );
      const svgForeignTa = '<svg><foreignObject><textarea></svg></textarea></foreignObject><path fill="#fff"/></svg>';
      assert.deepEqual(
        findSvgBlockRanges(svgForeignTa, { filePath: "a.html" }),
        [{ start: 0, end: svgForeignTa.length }],
        "R137 f1: <textarea></svg></textarea> inside foreignObject does not close outer <svg> early"
      );
      const jsxTitle = 'const X = () => <title>{ok ? <span style={{ color: "#ff00aa !important" }} /> : null}</title>;';
      assert.match(
        extractImportantStyleSurfacePreservingLines(jsxTitle, false, { filePath: "A.tsx" }),
        /!important/,
        "R137 f1 neg: TSX <title>{expr}</title> still evaluates JSX expressions"
      );
      const vuePascalTitle = '<template><Title><div style="color:#ff00aa !important">x</div></Title></template>';
      assert.match(
        extractImportantStyleSurfacePreservingLines(vuePascalTitle, false, { filePath: "A.vue" }),
        /!important/,
        "R137 f1 neg: PascalCase <Title> component in Vue still evaluates slot children"
      );

      // Finding 2 [MEDIUM]: scanCommentsPreservingLines & findBalancedDelimEndSimple gate <!-- on active markup
      const tsHtmlOp = [
        "export function f(x: number, y: number, n: number) {",
        '  if (x <!--y) return "#111";',
        "  // dsaf-ignore dsaf/hardcoded-color -- brand hero primary accent",
        '  const color = "#ff0000";',
        "  while (n-->0) {}",
        "  return color;",
        "}",
      ].join("\n");
      const tsSpans = computeJsOuterStringSpans(tsHtmlOp, { filePath: "a.ts" }).map(([a, b]) => tsHtmlOp.slice(a, b));
      assert.deepEqual(tsSpans, ['"#111"', '"#ff0000"'], "R137 f2: x <!--y in .ts preserves string spans");
      const tsIgnores = parseInlineIgnores(tsHtmlOp, { filePath: "a.ts" });
      assert.equal(tsIgnores.length, 1, "R137 f2: x <!--y in .ts keeps // dsaf-ignore waiver");
      assert.equal(tsIgnores[0].line, 3, "R137 f2: .ts waiver parsed on line 3");
      const tsStripped = stripCommentsPreservingLines(tsHtmlOp, { filePath: "a.ts" });
      assert.match(tsStripped, /while \(n-->0\) \{\}/, "R137 f2: while (n-->0) preserved in .ts");
      assert.equal(tsStripped.includes("dsaf-ignore"), false, "R137 f2: line 3 comment stripped in .ts");

      const htmlScriptOp = [
        "<script>",
        "if (x <!--y) {",
        '  const c = "#ff0000";',
        "}",
        "</script>",
        "<style>.a { color: #111 !important; }</style>",
      ].join("\n");
      assert.equal(
        extractRealStyleBlocks(htmlScriptOp, null, { filePath: "a.html" }).length,
        1,
        "R137 f2: x <!--y inside HTML <script> does not swallow </script> or <style>"
      );
      assert.match(
        extractImportantStyleSurfacePreservingLines(htmlScriptOp, false, { filePath: "a.html" }),
        /!important/,
        "R137 f2: !important preserved after <script> with x <!--y"
      );
      const tsxHtmlOp =
        'export function f(x: number, y: number, n: number) { if (x <!--y) return <div style={{ color: "#ff00aa !important" }} />; while (n-->0) {} }';
      assert.match(
        extractImportantStyleSurfacePreservingLines(tsxHtmlOp, false, { filePath: "a.tsx" }),
        /!important/,
        "R137 f2: x <!--y in .tsx preserves JSX style"
      );
      const delimHtmlOp = "{ if (x <!--y) { return 1; } while (n-->0) {} }";
      assert.equal(
        findBalancedDelimEndSimple(delimHtmlOp, 0, "{", "}", true),
        delimHtmlOp.length - 1,
        "R137 f2: findBalancedDelimEndSimple handles x <!--y and n-->0 in JS"
      );
      const validHtmlWaiver = [
        "<!-- dsaf-ignore dsaf/important-override -- valid reason here -->",
        "<style>.a { color: #111 !important; }</style>",
      ].join("\n");
      assert.equal(
        parseInlineIgnores(validHtmlWaiver, { filePath: "a.html" }).length,
        1,
        "R137 f2 neg: real HTML comment waiver still parsed in .html"
      );
    }

    // Round 139: interpolated unquoted url(...) // across template scanners & chunked CSS masker, R79 anti-spoof, PascalCase <Svg>
    {
      // 1a/1b: blankStyledTemplateCustomPropsPreservingLines outer & inner --var loops with url(...${x}//...)
      const r139VarUrl = "const B = styled.div`--bg: url(data:image/png;base64,${b64}//AA); color: #ff00aa;`;\n";
      const r139VarBlanked = blankStyledTemplateCustomPropsPreservingLines(r139VarUrl, null, { filePath: "a.tsx" });
      assert.doesNotMatch(r139VarBlanked, /--bg:/, "R139 f1a: --bg with interpolated url // must be blanked");
      assert.match(r139VarBlanked, /color: #ff00aa;/, "R139 f1a: color after --bg interpolated url // must be preserved");

      const r139BgThenVar = "const B = styled.div`background: url(data:image/png;base64,${b64}//AA); --x: #123456; color: #ff00aa;`;\n";
      const r139BgBlanked = blankStyledTemplateCustomPropsPreservingLines(r139BgThenVar, null, { filePath: "a.tsx" });
      assert.doesNotMatch(r139BgBlanked, /--x: #123456/, "R139 f1b: --x after interpolated url // must be blanked");
      assert.match(r139BgBlanked, /color: #ff00aa;/, "R139 f1b: color after --x must be preserved");

      const r139DashColonUrl = "const B = styled.div`background: url(https://${host}/a--b:c//d); color: #ff00aa;`;\n";
      assert.equal(
        blankStyledTemplateCustomPropsPreservingLines(r139DashColonUrl, null, { filePath: "a.tsx" }),
        r139DashColonUrl,
        "R139 f1b: -- inside interpolated url(...) must not blank following rules"
      );

      // 1c: walkStyleJsxJsRange callers
      const r139JsxBody = "{`background: url(data:image/png;base64,${b64}//AA); :root { --tok: 1px; } color: ${\"#ff00aa\"};`}";
      const r139JsxStrs = findStyleJsxSingleLineStringSpans(r139JsxBody).map(([s0, e0]) => r139JsxBody.slice(s0, e0));
      assert.deepEqual(r139JsxStrs, ["#ff00aa"], "R139 f1c: findStyleJsxSingleLineStringSpans must reach expr after url(...${b64}//AA)");
      const r139JsxCleaned = cleanStyleBlockTextPreservingLines(r139JsxBody, true);
      assert.ok(!r139JsxCleaned.includes("${"), "R139 f1c: cleanStyleBlockTextPreservingLines must blank ${...} after url(...${b64}//AA)");
      assert.match(r139JsxCleaned, /:root \{ --tok: 1px; \}/, "R139 f1c: cleanStyleBlockTextPreservingLines preserves :root block");
      assert.match(r139JsxCleaned, /#ff00aa/, "R139 f1c: cleanStyleBlockTextPreservingLines preserves interpolated string");
      const r139JsxTx = transformStyleJsxCssSpansPreservingJs(r139JsxBody, stripTokenBlocksPreservingLines);
      assert.match(r139JsxTx, /url\(data:image\/png;base64,\$\{b64\}\/\/AA\)/, "R139 f1c: transform preserves url(${b64}//AA)");
      assert.doesNotMatch(r139JsxTx, /--tok/, "R139 f1c: transform strips :root block after url(${b64}//AA)");
      assert.match(r139JsxTx, /color: \$\{"#ff00aa"\};/, "R139 f1c: transform preserves color expr after :root block");
      const r139JsxRootUrl = "{`:root { --bg: url(data:image/png;base64,${b64}//AA); } color: ${\"#ff00aa\"};`}";
      const r139JsxRootUrlTx = transformStyleJsxCssSpansPreservingJs(r139JsxRootUrl, stripTokenBlocksPreservingLines);
      assert.doesNotMatch(r139JsxRootUrlTx, /--bg|\$\{b64\}|\/\/AA/, "R139 f1c: transform blanks :root interpolated url and ${b64}");
      assert.match(r139JsxRootUrlTx, /color: \$\{"#ff00aa"\};/, "R139 f1c: transform preserves color expr after blanked :root url");
      const r139JsxStrUrl = "{`background: url(${\"https://a.com\"}/x//y); :root { --tok: 1px; }`}";
      const r139JsxStrUrlTx = transformStyleJsxCssSpansPreservingJs(r139JsxStrUrl, stripTokenBlocksPreservingLines);
      assert.match(r139JsxStrUrlTx, /url\(\$\{"https:\/\/a\.com"\}\/x\/\/y\)/, "R139 f1c: transform keeps string expr inside url without leaking _");
      assert.doesNotMatch(r139JsxStrUrlTx, /--tok|_/, "R139 f1c: transform strips :root after str-expr url and leaks no _");
      const r139JsxRealCmt = "{`background: url(https://${host}/a/b); // comment #ff00aa\ncolor: ${\"#112233\"};`}";
      assert.deepEqual(
        findStyleJsxSingleLineStringSpans(r139JsxRealCmt).map(([s0, e0]) => r139JsxRealCmt.slice(s0, e0)),
        ["#112233"],
        "R139 f1c neg: real // comment after url(...) still strips to EOL"
      );

      // 1d/1f: extractImportantStyleSurfacePreservingLines (tagged template + chunked css(...))
      for (const [label, src] of [
        ["styled data: //", "const B = styled.div`background: url(data:image/png;base64,${b64}//AA); color: #ff00aa !important;`;"],
        ["css() //cdn/${id}//", "const B = css(`background: url(//cdn.example.com/${id}//v2.png); color: #ff00aa !important;`);"],
        ["css() ${base}//x", "const B = css(`background: url(${base}//x); color: #ff00aa !important;`);"],
        ["css() data: ;base64,${b}//", "const B = css(`background: url(data:image/svg+xml,${a};base64,${b}//AA); color: #ff00aa !important;`);"],
      ]) {
        assert.match(
          extractImportantStyleSurfacePreservingLines(src, false, { filePath: "a.tsx" }),
          /!important/,
          `R139 f1d/f1f (${label}): !important must be preserved`
        );
      }
      for (const [label, src] of [
        ["styled real // after )", "const B = styled.div`background: url(https://${host}/a/b); // comment !important\ncolor: #111;`;"],
        ["css() real // on next line after unclosed url", "const C = css(`background: url(foo\n// comment !important\ncolor: #111;`);"],
      ]) {
        assert.doesNotMatch(
          extractImportantStyleSurfacePreservingLines(src, false, { filePath: "a.tsx" }),
          /!important/,
          `R139 f1d/f1f neg (${label}): real // comment !important must be stripped`
        );
      }

      // 1e: parseInlineIgnores with interpolated url(...) //
      for (const [label, src] of [
        ["styled.div", "const B = styled.div`background: url(//cdn.example.com/${id}//v2.png); /* dsaf-ignore dsaf/important-override -- intentional override */ color: #ff00aa !important;`;"],
        ["css()", "const B = css(`background: url(//cdn.example.com/${id}//v2.png); /* dsaf-ignore dsaf/important-override -- intentional override */ color: #ff00aa !important;`);"],
      ]) {
        const ig = parseInlineIgnores(src, { filePath: "a.tsx" });
        assert.equal(ig.length, 1, `R139 f1e (${label}): expected 1 waiver`);
        assert.equal(ig[0].ruleId, "dsaf/important-override", `R139 f1e (${label}): rule match`);
      }
      assert.deepEqual(
        parseInlineIgnores(
          "const B = styled.div`background: url(https://${id}// dsaf-ignore dsaf/important-override -- spoof comment); color: #ff00aa !important;`;",
          { filePath: "a.tsx" }
        ),
        [],
        "R139 f1e neg: // inside interpolated url(...) must not parse dsaf-ignore"
      );

      // 2: R79 anti-spoof confirmation vs real JS comments in css({ ... }) / style={{ ... }}
      for (const [label, src] of [
        ["css obj", 'const s = css({\n  /* dsaf-ignore dsaf/important-override -- real js comment waiver */\n  color: "#ff00aa !important"\n});\n'],
        ["jsx style obj", 'export const A = () => <div style={{\n  /* dsaf-ignore dsaf/important-override -- real js comment waiver */\n  color: "#ff00aa !important"\n}} />;\n'],
      ]) {
        const applied = applyIgnores([{ ruleId: "dsaf/important-override", line: 3, message: "!important" }], src, "a.tsx");
        assert.equal(applied.active.length, 0, `R139 f2 (${label}): active should be 0`);
        assert.equal(applied.waived.length, 1, `R139 f2 (${label}): waived should be 1`);
      }
      assert.deepEqual(
        parseInlineIgnores('const s = css({ color: "/* dsaf-ignore dsaf/important-override -- spoof */ #ff00aa !important" });\n', { filePath: "a.tsx" }),
        [],
        "R139 f2 neg: R79 spoof string inside css({...}) property value stays rejected"
      );
      assert.deepEqual(
        parseInlineIgnores('export const A = () => <div style={{ color: `/* dsaf-ignore dsaf/important-override -- spoof */ #ff00aa !important` }} />;\n', { filePath: "a.tsx" }),
        [],
        "R139 f2 neg: R79 spoof template inside JSX style={{...}} property value stays rejected"
      );

      // 3: findSvgBlockRanges respects svgRawHtmlCaseSens for PascalCase <Svg> components
      assert.deepEqual(
        findSvgBlockRanges('export const Card = () => <Svg><div style={{ color: "#ff00aa !important" }} /></Svg>;', { filePath: "Card.tsx" }),
        [],
        "R139 f3: TSX PascalCase <Svg> must not be masked as raw <svg>"
      );
      assert.deepEqual(
        findSvgBlockRanges('<template><Svg><div style="color: #ff00aa !important">x</div></Svg></template>', { filePath: "Card.vue" }),
        [],
        "R139 f3: Vue PascalCase <Svg> must not be masked as raw <svg>"
      );
      assert.deepEqual(
        findSvgBlockRanges('<Svg><div style="color: #ff00aa !important">x</div></Svg>', { filePath: "Card.svelte" }),
        [],
        "R139 f3: Svelte PascalCase <Svg> must not be masked as raw <svg>"
      );
      assert.deepEqual(
        findSvgBlockRanges('---\n---\n<Svg><div style="color: #ff00aa !important">x</div></Svg>', { filePath: "Card.astro" }),
        [],
        "R139 f3: Astro PascalCase <Svg> must not be masked as raw <svg>"
      );
      const r139MixedSvg = 'export const Card = () => <svg><Svg>hi</Svg><path /></svg><div style={{ color: "#ff00aa !important" }} />;';
      const r139MixedRanges = findSvgBlockRanges(r139MixedSvg, { filePath: "Card.tsx" });
      assert.equal(r139MixedRanges.length, 1, "R139 f3: nested <Svg> inside lowercase <svg> must yield 1 range");
      assert.equal(
        r139MixedSvg.slice(r139MixedRanges[0].start, r139MixedRanges[0].end),
        "<svg><Svg>hi</Svg><path /></svg>",
        "R139 f3: <Svg>/<\\/Svg> inside <svg> must not distort depth tracking"
      );
      assert.equal(
        findSvgBlockRanges('<SVG><rect fill="#ff00aa" /></SVG>', { filePath: "card.html" }).length,
        1,
        "R139 f3 neg: HTML <SVG> remains case-insensitive"
      );
    }

    // Round 146: tier normalization parity across formatSarif/formatGithubAnnotations, flag-like --out rejection, and markup-aware isValidJsObjKeyPos
    {
      const r146Findings = [
        { ruleId: "dsaf/semantic-orphan-var", tier: "   ", file: "a.css", line: 1, message: "ws finish" },
        { ruleId: "dsaf/unused-ignore", tier: "unknown", file: "a.css", line: 2, message: "bad tier finish" },
        { ruleId: "custom/rule", tier: "   ", file: "a.css", line: 3, message: "ws custom" },
        { ruleId: "custom/rule2", tier: "bogus", file: "a.css", line: 4, message: "bad custom" },
        { ruleId: "custom/floor", tier: "  FLOOR  ", file: "a.css", line: 5, message: "trimmed floor" },
      ];
      const igTiers = applyIgnores(r146Findings, "", "a.css").active.map((x) => x.tier);
      assert.deepEqual(igTiers, ["finish", "finish", "reflex", "reflex", "floor"]);
      const sarifOut = formatSarif(r146Findings);
      assert.deepEqual(
        sarifOut.runs[0].results.map((r) => r.properties.tier),
        igTiers,
        "R146 formatSarif results tier must match applyIgnores"
      );
      assert.deepEqual(
        sarifOut.runs[0].tool.driver.rules.map((r) => [r.id, r.properties.tier]),
        [
          ["dsaf/semantic-orphan-var", "finish"],
          ["dsaf/unused-ignore", "finish"],
          ["custom/rule", "reflex"],
          ["custom/rule2", "reflex"],
          ["custom/floor", "floor"],
        ]
      );
      const ghLines = formatGithubAnnotations(r146Findings).split("\n");
      assert.match(ghLines[0], /::\[FINISH\] ws finish$/);
      assert.match(ghLines[1], /::\[FINISH\] bad tier finish$/);
      assert.match(ghLines[2], /::\[REFLEX\] ws custom$/);
      assert.match(ghLines[3], /::\[REFLEX\] bad custom$/);
      assert.match(ghLines[4], /::error .*::\[FLOOR\] trimmed floor$/);

      assert.throws(() => assertWritableOutputFile("-h", "--out"), /CLI flag/i);
      assert.throws(() => assertWritableOutputFile("--json", "--out"), /CLI flag/i);

      const vueStyle = '<template><div :style="{ color: \'red\', \'--x\': \'#222\' }" /></template>';
      assert.equal(isValidJsObjKeyPos(vueStyle, vueStyle.indexOf("'--x'"), { isMarkupSfc: true, braceExprs: false }), true);
      const tsxProse = '<><p>Users\' guide</p><div style={{ color: "red", "--x": "#222" }} /></>';
      assert.equal(isValidJsObjKeyPos(tsxProse, tsxProse.indexOf('"--x"'), { isJsx: true, braceExprs: true }), true);
      const tsxFake = '<p>Users\' guide, "--fake": "#222"</p>';
      assert.equal(isValidJsObjKeyPos(tsxFake, tsxFake.indexOf('"--fake"'), { isJsx: true, braceExprs: true }), false);
    }

    // Round 149: unclosed /* inside <style> clamped at </style> in findStyleCloseRaw & scanCommentsPreservingLines
    {
      const unclosedHtml = "<style>\n.bad { color: #ff00aa !important; }\n/* unclosed\n</style>\n<div style=\"color: #123456\">ok</div>\n";
      const bodyStart = unclosedHtml.indexOf(">") + 1;
      const closeRes = findStyleCloseRaw(unclosedHtml, bodyStart, false, false);
      assert.ok(closeRes, "R149 findStyleCloseRaw must find </style> when /* inside <style> is unclosed");
      assert.equal(unclosedHtml.slice(closeRes.closeStart, closeRes.closeEnd), "</style>");
      const stripped = stripCommentsPreservingLines(unclosedHtml, { filePath: "r149.html", isMarkupSfc: true, braceExprs: false });
      assert.match(stripped, /<\/style>/);
      assert.match(stripped, /<div style="color: #123456">ok<\/div>/);
      assert.doesNotMatch(stripped, /unclosed/);
      const blks1 = extractRealStyleBlocks(unclosedHtml, null, { filePath: "r149.html", isMarkupSfc: true, braceExprs: false });
      assert.equal(blks1.length, 1);
      const impSurf = extractImportantStyleSurfacePreservingLines(unclosedHtml, false, { filePath: "r149.html", isMarkupSfc: true, braceExprs: false });
      assert.match(impSurf, /!important/);
      assert.match(impSurf, /#123456/);

      const twoStyles = "<style>\n.bad { color: #ff00aa !important; }\n/* unclosed\n</style>\n<style>/* closed */ .ok { color: var(--fg); }</style>\n";
      const blks2 = extractRealStyleBlocks(twoStyles, null, { filePath: "r149-two.html", isMarkupSfc: true, braceExprs: false });
      assert.equal(blks2.length, 2, "R149 two <style> blocks with unclosed /* in first must return 2 blocks");

      const closedHint = "<style>\n/* </style> */\n.card { color: #ff00aa !important; }\n</style>\n";
      const blksClosed = extractRealStyleBlocks(closedHint, null, { filePath: "r149-closed.html", isMarkupSfc: true, braceExprs: false });
      assert.equal(blksClosed.length, 1);
      assert.match(blksClosed[0].text, /\.card/, "R149 closed /* </style> */ must still include full block content");
    }

    // Round 153: unspaced #hex inside isTokenizedColorFn
    {
      assert.equal(isTokenizedColorFn("color-mix(in srgb, var(--a), 50%#ff0000)"), false);
      assert.equal(isTokenizedColorFn("light-dark(var(--a), var(--b)#ff0000)"), false);
      assert.equal(isTokenizedColorFn("light-dark(var(--a)#ff0000, var(--b))"), false);
      assert.equal(isTokenizedColorFn("color-mix(in srgb, var(--a), 50% var(--b))"), true);
    }

    // Round 156: JS hex/unicode escapes in CSS-in-JS helpers + applyIgnores numeric string line coercion
    {
      const escSample = 'color: \\u0023ff00aa; width: 100\\x76w; margin: 0 \\u0021important; content: \\u0022#112233\\u0022;';
      const normRes = normalizeJsCssQuoteEscapesWithMap(escSample);
      assert.equal(normRes.text.length, escSample.length, "R156 normalizeJsCssQuoteEscapesWithMap must preserve UTF-16 length");
      assert.match(normRes.text, /#ff00aa/);
      assert.match(normRes.text, /100vw/);
      assert.match(normRes.text, /!important/);
      assert.ok(normRes.rawStarts && normRes.rawEnds, "R156 hex/unicode decoding must record rawOffsets map");

      const tplInterpSample = 'color: \\u0023ff00aa${suffix}; @apply bg\\u002d\\u005b#ff00aa\\u005d;';
      const tplNorm = normalizeJsCssQuoteEscapesWithMap(tplInterpSample);
      assert.equal(tplNorm.text.indexOf("${suffix}"), tplInterpSample.indexOf("${suffix}"), "R156 ${...} offset must stay invariant");
      assert.match(tplNorm.text, /@apply bg-\[#ff00aa\]\s*;/);

      const evenBs = 'color: "\\\\u0023ff00aa"; odd: \\\\\\u0023;';
      const evenNorm = normalizeJsCssQuoteEscapesPreservingOffsets(evenBs);
      assert.doesNotMatch(evenNorm, /odd: .*#;/, "R156 even/escaped backslash before u0023 must not decode");

      const jsxBlk = cleanStyleBlockTextPreservingLines('{\`a:focus { outline: 2px \\u0073olid currentColor; }\n.b { color: \\u0023ff00aa; margin: 0 \\u0021important; }\`}', true, true);
      assert.equal(jsxBlk.split("\n").length, 2);
      assert.match(jsxBlk, /2px solid/);
      assert.match(jsxBlk, /#ff00aa/);
      assert.match(jsxBlk, /!important/);

      const impStyled = extractImportantStyleSurfacePreservingLines(
        'const Box = styled.div\`color: \\u0023ff00aa; margin: 0 \\u0021important; content: \\u0022#112233\\u0022;\`;\n',
        false,
        { filePath: "r156.tsx", isMarkupSfc: false, braceExprs: true }
      );
      assert.match(impStyled, /#ff00aa/);
      assert.match(impStyled, /!important/);
      assert.doesNotMatch(impStyled, /#112233/, "R156 decoded quote inside styled template must mask quoted string");

      const strLineRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", file: "a.css", line: "2", message: "hex" }],
        "/* dsaf-ignore dsaf/hardcoded-color -- chart preview swatch */\n.a { color: #ff00aa; }\n",
        "a.css"
      );
      assert.equal(strLineRes.active.length, 0, "R156 applyIgnores must coerce string line '2' for standalone line-1 ignore");
      assert.equal(strLineRes.waived.length, 1);
    }

    // Round 159: Windows file-drive URIs must preserve drive path & file URI on POSIX hosts
    {
      const winFileUri = "file:" + "///C:/repo/my%20file.css";
      const winFindings = [
        {
          ruleId: "dsaf/no-outline-none-naked",
          tier: "floor",
          file: winFileUri,
          line: 4,
          message: "Naked outline none",
        },
      ];
      const sarifWin = formatSarif(winFindings, { repoRoot: "/tmp/posix-ws" });
      assert.equal(sarifWin.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, winFileUri);
      const annWin = formatGithubAnnotations(winFindings, { repoRoot: "/tmp/posix-ws" });
      assert.equal(annWin, "::error file=C%3A/repo/my file.css,line=4,title=dsaf/no-outline-none-naked::[FLOOR] Naked outline none");
    }

    // Round 160: isolated <style jsx> scope, ${...} escape masking, transformStyleJsxCssSpansPreservingJs rawStarts/rawEnds, JS-escaped inline ignore, UNC file URI
    {
      const jsxBlks = extractRealStyleBlocks(
        '<style jsx>{`.a{color:#fff}`}</style><style jsx global>{`.b{color:#000}`}</style><style data-jsx>{`.c{color:#111}`}</style><style jsx={false}>{`.d{color:#222}`}</style>',
        null,
        { filePath: "Comp.tsx", isMarkupSfc: false }
      );
      assert.equal(jsxBlks.map((b) => b.isBlockIsolatedScope).join(","), "true,false,false,false", "R160 isBlockIsolatedScope flags");

      const tplEscQuote = cleanStyleBlockTextPreservingLines('{`.a { --x: ${flag ? "\\u0022" : "a"}; color: #ff00aa; }`}', true, true);
      assert.match(tplEscQuote, /#ff00aa/, "R160 ${\"\\u0022\"} must not poison CSS string masking");

      const txPreserved = transformStyleJsxCssSpansPreservingJs('{`.a { --raw: \\u0023111111; } .b { transition: \\u0061ll; }`}', (css) =>
        css.replace(/transition:\s*all\b/, "transition: color")
      );
      assert.match(txPreserved, /\\u0023111111/, "R160 untouched \\u0023 in template must stay intact");
      assert.match(txPreserved, /transition:\s*color\s*;/, "R160 mutated declaration must write cleanly via rawStarts/rawEnds");
      assert.doesNotMatch(txPreserved, /color\s+ll/, "R160 deferred spaces must not corrupt edited token");

      const igJsStrRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", file: "Ign.tsx", line: 1, message: "hex" }],
        "<style jsx>{'\\u002f* dsaf-ignore dsaf/hardcoded-color -- brand preview swatch *\\u002f .a { color: #ff00aa; }'}</style>\n",
        "Ign.tsx"
      );
      assert.equal(igJsStrRes.active.length, 0, "R160 JS-escaped inline ignore comment inside <style jsx>{'...'} must waive");
      assert.equal(igJsStrRes.waived.length, 1);

      const uncUri = "file:" + "//server/share/my%20file.css";
      const uncFindings = [
        {
          ruleId: "dsaf/no-outline-none-naked",
          tier: "floor",
          file: uncUri,
          line: 9,
          message: "Naked outline none",
        },
      ];
      const sarifUnc = formatSarif(uncFindings, { repoRoot: "/tmp/posix-ws" });
      assert.equal(sarifUnc.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, uncUri);
      const annUnc = formatGithubAnnotations(uncFindings, { repoRoot: "/tmp/posix-ws" });
      assert.equal(annUnc, "::error file=//server/share/my file.css,line=9,title=dsaf/no-outline-none-naked::[FLOOR] Naked outline none");
    }

    // Wave 1 RULE_CATALOG parity & tier enforcement checks
    {
      assert.equal(CI_REPORT_VERSION, "2026.12.4");
      // Rule metadata (rule-metadata.mjs): every catalog rule is classified; wcag-failure rules map to an A/AA criterion.
      for (const id of Object.keys(RULE_METADATA)) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `RULE_METADATA key ${id} is not in RULE_CATALOG`);
      }
      for (const [id, r] of Object.entries(RULE_CATALOG)) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_METADATA, id), `Missing RULE_METADATA entry for ${id}`);
        assert.ok(RULE_BASES.includes(r.basis), `Invalid basis for ${id}`);
        assert.ok(RULE_MATURITIES.includes(r.maturity), `Invalid maturity for ${id}`);
        assert.ok(typeof r.rationale === "string" && r.rationale.trim().length > 0, `Missing rationale for ${id}`);
        assert.equal(typeof r.fixable, "boolean", `fixable must be boolean for ${id}`);
        assert.match(r.since, /^\d+\.\d+\.\d+$/, `Invalid since for ${id}`);
        assert.ok(/^https:\/\/\S+#[a-z0-9-]+$/.test(r.helpUri), `Invalid helpUri for ${id}`);
        assert.ok(Array.isArray(r.standards), `standards must be an array for ${id}`);
        for (const s of r.standards) {
          assert.ok(s.spec && /^\d\.\d\.\d{1,2}$/.test(s.sc) && ["A", "AA", "AAA"].includes(s.level), `Malformed standards entry for ${id}`);
        }
        const hasAOrAa = r.standards.some((s) => s.level === "A" || s.level === "AA");
        // Only wcag-failure rules may cite an A/AA criterion, so a gate profile can be derived from either field.
        assert.equal(hasAOrAa, r.basis === "wcag-failure", `basis/standards mismatch for ${id}`);
      }
      const v10Expected = [
        ["dsaf/design-md-contrast-fail", "floor", "error"],
        ["dsaf/token-syntax-contrast", "floor", "error"],
        ["dsaf/no-hover-on-disabled", "floor", "error"],
        ["dsaf/token-skeleton-contrast", "reflex", "warning"],
        ["dsaf/no-unguarded-ime-keydown", "reflex", "warning"],
        ["dsaf/disabled-cursor", "reflex", "warning"],
        ["dsaf/no-physical-properties", "reflex", "warning"],
        ["dsaf/focus-outline-keyboard-only", "reflex", "warning"],
        ["dsaf/no-classname-clobber", "reflex", "warning"],
        ["dsaf/no-dark-variant-override", "reflex", "warning"],
        ["dsaf/no-spectral-tailwind-color", "reflex", "warning"],
        ["dsaf/token-role-mismatch", "reflex", "warning"],
        ["dsaf/no-useless-hover", "reflex", "warning"],
        ["dsaf/no-component-color-override", "reflex", "warning"],
        ["dsaf/design-md-incomplete", "finish", "note"],
        ["dsaf/css-proliferation", "finish", "note"],
      ];
      for (const [id, tier, level] of v10Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 1 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, tier, `Tier mismatch for ${id}`);
        assert.equal(RULE_CATALOG[id].defaultLevel, level, `Level mismatch for ${id}`);
      }
      const v10Findings = v10Expected.map(([id], idx) => ({ file: "src/Button.tsx", line: idx + 1, ruleId: id }));
      const v10IgnoreCss = [
        "/* dsaf-ignore dsaf/no-hover-on-disabled -- trying to waive floor rule */",
        ".a {} /* dsaf-ignore dsaf/disabled-cursor -- legacy vendor button requires pointer */",
      ].join("\n");
      const v10Applied = applyIgnores(
        [
          { file: "src/btn.css", line: 2, ruleId: "dsaf/no-hover-on-disabled" },
          { file: "src/btn.css", line: 2, ruleId: "dsaf/disabled-cursor" },
        ],
        v10IgnoreCss,
        "src/btn.css"
      );
      assert.ok(v10Applied.active.some((x) => x.ruleId === "dsaf/no-hover-on-disabled"), "Wave 1 floor rule must remain active");
      assert.ok(v10Applied.active.some((x) => x.ruleId === "dsaf/floor-waiver-rejected"), "Wave 1 floor waiver must be rejected");
      assert.ok(v10Applied.waived.some((x) => x.ruleId === "dsaf/disabled-cursor"), "Wave 1 reflex rule must be waivable with concrete reason");
      const v10Sarif = formatSarif(v10Findings);
      assert.equal(v10Sarif.runs[0].tool.driver.version, CI_REPORT_VERSION);
      assert.equal(v10Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/design-md-incomplete")?.level, "note");
      assert.equal(v10Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/token-syntax-contrast")?.level, "error");
    }

    // Wave 2 RULE_CATALOG parity & tier enforcement checks
    {
      const v11Expected = [
        ["dsaf/runtime-disabled-hover", "floor", "error"],
        ["dsaf/runtime-modal-stack", "floor", "error"],
        ["dsaf/runtime-forced-colors", "floor", "error"],
        ["dsaf/runtime-focus-obscured", "floor", "error"],
        ["dsaf/runtime-label-in-name", "floor", "error"],
        ["dsaf/runtime-pointer-cancellation", "floor", "error"],
        ["dsaf/runtime-wai-aria-fail", "floor", "error"],
        ["dsaf/runtime-broken-image", "floor", "error"],
        ["dsaf/runtime-script-error", "floor", "error"],
        ["dsaf/brand-drift-fail", "floor", "error"],
        ["dsaf/runtime-disabled-cursor", "reflex", "warning"],
        ["dsaf/craft-gray-on-color", "reflex", "warning"],
        ["dsaf/craft-concentric-radius", "reflex", "warning"],
        ["dsaf/craft-control-rhythm", "reflex", "warning"],
        ["dsaf/craft-cramped-padding", "reflex", "warning"],
        ["dsaf/craft-tight-leading", "reflex", "warning"],
        ["dsaf/craft-line-length", "reflex", "warning"],
        ["dsaf/craft-heading-skip", "reflex", "warning"],
        ["dsaf/craft-tiny-text", "reflex", "warning"],
        ["dsaf/craft-text-occlusion", "reflex", "warning"],
        ["dsaf/craft-clipped-overflow", "reflex", "warning"],
        ["dsaf/multipage-inconsistency", "reflex", "warning"],
        ["dsaf/craft-heading-orphan", "finish", "note"],
        ["dsaf/craft-justified-text", "finish", "note"],
        ["dsaf/craft-all-caps-body", "finish", "note"],
        ["dsaf/craft-edge-flush", "finish", "note"],
        ["dsaf/slop-ai-tell", "finish", "note"],
      ];
      for (const [id, tier, level] of v11Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 2 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, tier, `Tier mismatch for ${id}`);
        assert.equal(RULE_CATALOG[id].defaultLevel, level, `Level mismatch for ${id}`);
      }
      const v11IgnoreCss = [
        "/* dsaf-ignore dsaf/brand-drift-fail -- attempting to suppress floor brand drift */",
        ".badge {} /* dsaf-ignore dsaf/craft-gray-on-color -- third-party chart embed palette */",
      ].join("\n");
      const v11Applied = applyIgnores(
        [
          { file: "src/app.css", line: 2, ruleId: "dsaf/brand-drift-fail" },
          { file: "src/app.css", line: 2, ruleId: "dsaf/craft-gray-on-color" },
        ],
        v11IgnoreCss,
        "src/app.css"
      );
      assert.ok(v11Applied.active.some((x) => x.ruleId === "dsaf/brand-drift-fail"), "Wave 2 floor rule must remain active");
      assert.ok(v11Applied.active.some((x) => x.ruleId === "dsaf/floor-waiver-rejected"), "Wave 2 floor waiver must be rejected");
      assert.ok(v11Applied.waived.some((x) => x.ruleId === "dsaf/craft-gray-on-color"), "Wave 2 reflex craft rule must be waivable");
      const v11Sarif = formatSarif(v11Expected.map(([id], idx) => ({ file: "src/Page.tsx", line: idx + 1, ruleId: id })));
      assert.equal(v11Sarif.runs[0].tool.driver.version, CI_REPORT_VERSION);
      assert.equal(v11Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/slop-ai-tell")?.level, "note");
      assert.equal(v11Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/runtime-disabled-hover")?.level, "error");
      assert.equal(v11Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/multipage-inconsistency")?.level, "warning");
    }

    // Wave 3 RULE_CATALOG parity & tier enforcement checks
    {
      const v12Expected = [
        ["dsaf/adoption-low", "finish", "note"],
        ["dsaf/story-coverage-gap", "finish", "note"],
        ["dsaf/deprecated-prop-used", "reflex", "warning"],
        ["dsaf/waiver-receipt-drift", "reflex", "warning"],
        ["dsaf/new-drift-finding", "reflex", "warning"],
      ];
      for (const [id, tier, level] of v12Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 3 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, tier, `Tier mismatch for ${id}`);
        assert.equal(RULE_CATALOG[id].defaultLevel, level, `Level mismatch for ${id}`);
      }
      const v12IgnoreTsx = [
        "{/* dsaf-ignore dsaf/deprecated-prop-used -- legacy checkout variant kept until Q3 migration */}",
        "<Button kind=\"primary\" />",
      ].join("\n");
      const v12Applied = applyIgnores(
        [{ file: "src/Checkout.tsx", line: 2, ruleId: "dsaf/deprecated-prop-used" }],
        v12IgnoreTsx,
        "src/Checkout.tsx"
      );
      assert.equal(v12Applied.active.length, 0, "Wave 3 reflex rule should be waivable with concrete reason");
      assert.equal(v12Applied.waived.length, 1);

      const v12Sarif = formatSarif(v12Expected.map(([id], idx) => ({ file: "src/Card.tsx", line: idx + 1, ruleId: id })));
      assert.equal(v12Sarif.runs[0].tool.driver.version, CI_REPORT_VERSION);
      assert.equal(v12Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/adoption-low")?.level, "note");
      assert.equal(v12Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/story-coverage-gap")?.level, "note");
      assert.equal(v12Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/deprecated-prop-used")?.level, "warning");
      assert.equal(v12Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/waiver-receipt-drift")?.level, "warning");
      assert.equal(v12Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/new-drift-finding")?.level, "warning");
    }

    // v0.17.0 Wave 4: formatDenseOutput lossless compression checks
    {
      const densePayload = {
        schema: "dsaf-audit/1",
        engine_version: CI_REPORT_VERSION,
        target: "/tmp/demo-app",
        passed: false,
        ciGate: { floor: 1, reflex: 1, finish: 1, waived: 0, unusedIgnores: 0 },
        recon: {
          recommendedMode: "C",
          topologyLabel: "Conformance (Mode C)",
          surfaceMode: "operate",
          estimatedMaturity: "developing",
          frameworks: ["react"],
          designSystemPackages: ["@acme/ui"],
        },
        tokens: {
          filesScanned: { uiAndStyle: 4, tokenJson: 1 },
          dtcgTokenCount: 24,
          drift: {
            tokenCompliancePct: 82,
            colorTokenRefs: 14,
            hardcodedColorHits: 3,
            importantOverrides: 0,
            offGridSpacingHits: 1,
            orphanCssVariableCount: 2,
          },
        },
        ciFindings: [
          {
            ruleId: "dsaf/no-100vw",
            tier: "floor",
            file: "src/Layout.css",
            line: 12,
            measured: "100vw",
            expected: "100%",
            fix: "Replace width: 100vw with width: 100% and overflow-x: clip",
            personaIds: ["P01", "P04"],
            message: "Horizontal overflow risk from 100vw",
          },
          {
            ruleId: "dsaf/hardcoded-color",
            tier: "reflex",
            file: "src/Button.css",
            line: 27,
            measured: "#ff00aa",
            expected: "var(--color-accent)",
            personaIds: ["P02"],
            message: "Hardcoded hex color outside tokens",
          },
          {
            ruleId: "dsaf/adoption-low",
            tier: "finish",
            file: "src/Page.tsx",
            line: 5,
            measured: "35%",
            expected: ">= 50%",
            help: "Replace native controls with DS primitives",
            personaIds: ["P03"],
            message: "Low DS component adoption",
          },
        ],
      };
      const prettyJson = JSON.stringify(densePayload, null, 2);
      const denseOut = formatDenseOutput(densePayload);
      assert.ok(
        denseOut.length <= prettyJson.length * 0.5,
        `Dense output (${denseOut.length}B) must cut size >= 50% vs pretty JSON (${prettyJson.length}B)`
      );
      assert.match(denseOut, /\bFAIL\b/);
      assert.match(denseOut, /floor=1\|reflex=1\|finish=1\|waived=0\|unused=0/);
      for (const f of densePayload.ciFindings) {
        assert.ok(denseOut.includes(f.ruleId), `Missing ruleId ${f.ruleId}`);
        assert.ok(denseOut.includes(f.tier), `Missing tier ${f.tier}`);
        assert.ok(denseOut.includes(`${f.file}:${f.line}`), `Missing ${f.file}:${f.line}`);
        assert.ok(denseOut.includes(String(f.measured)), `Missing measured ${f.measured}`);
        assert.ok(denseOut.includes(String(f.expected)), `Missing expected ${f.expected}`);
        for (const pid of f.personaIds) {
          assert.ok(denseOut.includes(pid), `Missing personaId ${pid}`);
        }
      }
      assert.ok(denseOut.includes(densePayload.ciFindings[0].fix), "Missing explicit fix");
      assert.ok(denseOut.includes(densePayload.ciFindings[2].help), "Missing explicit help");
      const denseWithCatHelp = formatDenseOutput(densePayload, { includeCatalogHelp: true });
      assert.ok(denseWithCatHelp.includes(RULE_CATALOG["dsaf/hardcoded-color"].help), "Missing opt-in catalog fallback help");
    }

    // Wave 5: RULE_CATALOG additions & CI Honesty Verdict
    {
      const w5Expected = [
        ["dsaf/design-md-broken-ref", "floor", "error"],
        ["dsaf/design-md-orphan-token", "finish", "note"],
        ["dsaf/design-md-token-like-ignored", "reflex", "warning"],
        ["dsaf/design-md-section-order", "finish", "note"],
        ["dsaf/token-cvd-indistinct", "reflex", "warning"],
        ["dsaf/token-grade-contrast", "finish", "note"],
        ["dsaf/ci-soft-skip", "reflex", "warning"],
        ["dsaf/provenance-stale", "reflex", "warning"],
        ["dsaf/manifest-coverage-gap", "finish", "note"],
      ];
      for (const [id, tier, level] of w5Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 5 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, tier);
        assert.equal(RULE_CATALOG[id].defaultLevel, level);
      }
      // A5 --fail-on: one gate rule; A7: cap, startColumn, %SRCROOT%; A5: JSON error envelope.
      assert.equal(computeCiVerdict({ reflexCount: 1 }).exitCode, 0);
      assert.equal(computeCiVerdict({ reflexCount: 1, failOn: "reflex" }).exitCode, 1);
      assert.equal(computeCiVerdict({ finishCount: 1, failOn: "reflex" }).exitCode, 0);
      assert.equal(computeCiVerdict({ finishCount: 1, failOn: "finish" }).exitCode, 1);
      assert.equal(computeCiVerdict({ floorCount: 2, failOn: "none" }).exitCode, 0);
      assert.equal(computeCiVerdict({ floorCount: 2, failOn: "none", gateFailures: ["fail-on-new"] }).exitCode, 1);
      assert.throws(() => assertFailOn("all"), /Invalid --fail-on/);
      assert.deepEqual(cliErrorEnvelope("ERROR: Target not found: x", 2), { schema: "dsaf-error/1", error: { code: "usage_or_input_error", message: "Target not found: x", exitCode: 2 } });
      assert.equal(cliErrorEnvelope("boom", 3).error.code, "internal_error");
      {
        const capRoot = mkdtempSync(join(tmpdir(), "dsaf-sarif-cap-"));
        try {
          mkdirSync(join(capRoot, ".git"));
          const pkgDir = join(capRoot, "packages", "web");
          const capFindings = [
            { ruleId: "custom/a", tier: "reflex", severity: "warning", file: "src/a.css", line: 1, message: "a" },
            { ruleId: "custom/b", tier: "reflex", severity: "warning", file: "src/a.css", line: 2, message: "b" },
            { ruleId: "custom/c", tier: "floor", severity: "error", file: join(pkgDir, "src", "b c.css"), line: 3, column: 7, message: "c" },
          ];
          const capRun = formatSarif(capFindings, { repoRoot: pkgDir, maxResults: 2 }).runs[0];
          assert.deepEqual(capRun.results.map((r) => r.ruleId), ["custom/c", "custom/a"], "cap keeps the most severe results");
          assert.match(capRun.invocations[0].toolExecutionNotifications[0].message.text, /^1 of 3 results were dropped/);
          assert.deepEqual(capRun.results[0].locations[0].physicalLocation.artifactLocation, { uri: "packages/web/src/b%20c.css", uriBaseId: "%SRCROOT%" });
          assert.equal(capRun.results[1].locations[0].physicalLocation.artifactLocation.uri, "packages/web/src/a.css");
          assert.deepEqual(capRun.results[0].locations[0].physicalLocation.region, { startLine: 3, startColumn: 7 });
          assert.deepEqual(capRun.results[1].locations[0].physicalLocation.region, { startLine: 1 }, "no column is invented");
          assert.match(formatGithubAnnotations(capFindings.slice(1)), /^::warning file=src\/a\.css,line=2,title=custom\/b::.*\n::error file=[^,]+,line=3,col=7,title=custom\/c::/, "annotations carry col= only when the finding has a column");
          assert.ok(capRun.originalUriBaseIds["%SRCROOT%"]);
          const fullRun = formatSarif(capFindings, { repoRoot: pkgDir }).runs[0];
          assert.equal(fullRun.results.length, 3);
          assert.equal(fullRun.invocations, undefined);
          assert.equal(portableTargetPath(pkgDir), "packages/web");
          assert.equal(portableTargetPath(capRoot), ".");
        } finally {
          rmSync(capRoot, { recursive: true, force: true });
        }
      }
      const okV = computeCiVerdict({ floorCount: 0, reflexCount: 1 });
      assert.equal(okV.status, "success");
      assert.equal(okV.exitCode, 0);
      const gateV = computeCiVerdict({ floorCount: 0, gateFailures: [false, "fail-on-new"] });
      assert.equal(gateV.status, "hard_fail");
      assert.equal(gateV.exitCode, 1);
      {
        const pf = [
          { ruleId: "dsaf/a11y-image-alt", tier: "floor", severity: "error" },
          { ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error" },
          { ruleId: "dsaf/floor-waiver-rejected", tier: "floor", severity: "error" },
          { ruleId: "dsaf/runtime-target-size", tier: "floor", severity: "error" },
          { ruleId: "axe/region", tier: "reflex", severity: "warning", engine: "axe", tags: ["best-practice"] },
          { ruleId: "vendor/unknown", tier: "floor", severity: "error" },
        ];
        const tiers = (p) => applyGateProfile(pf, p).map((f) => f.tier[0]).join("");
        assert.equal(tiers("strict"), "ffffff");
        assert.equal(tiers("wcag22-aa"), "frffrf");
        assert.equal(tiers("wcag21-aa"), "frfrrf", "2.5.8 target size is new in WCAG 2.2");
        assert.equal(tiers("design-system"), "ffffrf");
        assert.equal(applyGateProfile(pf, "wcag22-aa")[1].demotedBy, "profile:wcag22-aa");
        assert.throws(() => assertGateProfile("nope"));
        assert.deepEqual(parseRuleSet("2026.12"), [2026, 12]);
        assert.deepEqual(parseRuleSet("2026.12.1"), [2026, 12, 1]);
        assert.throws(() => parseRuleSet("latest"));
        assert.throws(() => parseRuleSet("2026"));
        // Every rule is "since 2026.12.1" (the first release): a pin before it demotes every catalogued rule, a pin on it none.
        const pinTiers = (pin) => applyGateProfile(pf, "strict", { ruleSet: parseRuleSet(pin) }).map((f) => f.tier);
        assert.deepEqual(pinTiers("2026.11"), ["finish", "finish", "finish", "finish", "floor", "floor"], "a pin before the first release demotes every catalogued rule; axe and unknown ids are untouched");
        assert.equal(applyGateProfile(pf, "strict", { ruleSet: parseRuleSet("2026.11") })[0].demotedBy, "rule-set:2026.11");
        assert.deepEqual(pinTiers("2025.12.9"), pinTiers("2026.11"), "the year is compared before the month");
        for (const pin of ["2026.12", "2026.12.1", "2027.1"]) assert.deepEqual(pinTiers(pin), pf.map(() => "floor"), `--rule-set ${pin} includes every rule of the first release`);
        // One rule newer than the pin, built explicitly: give a catalogued rule a later `since` for these assertions only.
        const sinceBefore = RULE_CATALOG["dsaf/runtime-target-size"].since;
        try {
          // Far-future numbers: scripts/bump-version.mjs rewrites the current version string wherever it appears.
          RULE_CATALOG["dsaf/runtime-target-size"].since = "2031.5.3";
          for (const pin of ["2031.5.1", "2031.5.2", "2031.4", "2030.12"]) assert.equal(pinTiers(pin)[3], "finish", `a rule introduced in 2031.5.3 must not gate under --rule-set ${pin}`);
          for (const pin of ["2031.5", "2031.5.3", "2031.5.10", "2031.6"]) assert.equal(pinTiers(pin)[3], "floor", `a rule introduced in 2031.5.3 gates under --rule-set ${pin}`);
          assert.equal(pinTiers("2031.5.1")[0], "floor", "older rules keep gating under the pin");
          RULE_CATALOG["dsaf/runtime-target-size"].since = "2027.1.1";
          assert.equal(pinTiers("2026.12")[3], "finish", "a two-part pin does not include a later month");
          assert.equal(pinTiers("2027.1")[3], "floor");
        } finally {
          RULE_CATALOG["dsaf/runtime-target-size"].since = sinceBefore;
        }
        for (const [id, r] of Object.entries(RULE_CATALOG)) {
          if (r.tier === "floor" && ruleGatesInProfile(id, "wcag22-aa") && r.basis !== "meta") {
            assert.ok(r.standards.some((s) => s.level === "A" || s.level === "AA"), `${id} gates wcag22-aa without an A/AA criterion`);
          }
        }
      }
      {
        const mk = (line) => formatSarif([
          { ruleId: "dsaf/no-transition-all", tier: "floor", file: "a.css", line, message: "x" },
          { ruleId: "dsaf/no-transition-all", tier: "floor", file: "a.css", line: line + 5, message: "x" },
        ]).runs[0];
        const fp = (run) => run.results.map((r) => r.partialFingerprints["dsafFinding/v1"]);
        assert.deepEqual(fp(mk(1)), fp(mk(2)), "inserting a line must not change SARIF fingerprints");
        assert.notEqual(fp(mk(1))[0], fp(mk(1))[1], "two identical findings in one file need distinct fingerprints");
        assert.ok(mk(1).tool.driver.rules[0].helpUri, "SARIF rule descriptors carry helpUri");
      }
      const cov = (o) => ({ discovered: 2, analysed: 2, excludedCount: 0, skippedCount: 0, failedCount: 0, ...o });
      assert.equal(computeCiVerdict({ files: cov() }).status, "success");
      assert.equal(computeCiVerdict({ files: cov({ analysed: 0 }) }).status, "no_files");
      assert.equal(computeCiVerdict({ files: cov({ skippedCount: 1 }) }).status, "partial");
      assert.equal(computeCiVerdict({ files: cov({ skippedCount: 1 }) }).exitCode, 0);
      assert.equal(computeCiVerdict({ files: cov({ skippedCount: 1 }), failOnUnanalysed: true }).exitCode, 1);
      assert.equal(computeCiVerdict({ files: cov({ failedCount: 1 }) }).exitCode, 3);
      assert.equal(computeCiVerdict({ files: cov({ failedCount: 1 }), floorCount: 1 }).exitCode, 1);
      const softV = computeCiVerdict({ floorCount: 0, skippedChecks: [{ check: "runtime", reason: "missing playwright" }] });
      assert.equal(softV.status, "soft_skip");
      assert.equal(softV.exitCode, 0);
      const protV = computeCiVerdict({
        floorCount: 0,
        skippedChecks: [{ check: "runtime", reason: "missing playwright" }],
        isProtectedBranch: true,
      });
      assert.equal(protV.status, "hard_fail");
      assert.equal(protV.softSkipOnProtected, true);
      assert.equal(protV.exitCode, 1);
      assert.match(formatGithubStepSummary(protV), /soft_skip forbidden on protected branch/);
    }

    // Wave 6: Forensic Browser 2.0 RULE_CATALOG parity & tier checks (76 -> 86 rules)
    {
      const w6Expected = [
        ["dsaf/runtime-focus-pixel-fail", "floor", "error"],
        ["dsaf/runtime-text-spacing-clip", "floor", "error"],
        ["dsaf/runtime-zoom-200-clip", "floor", "error"],
        ["dsaf/runtime-ios-input-zoom", "floor", "error"],
        ["dsaf/runtime-dark-light-patch", "reflex", "warning"],
        ["dsaf/runtime-theme-scope-leak", "reflex", "warning"],
        ["dsaf/runtime-diacritic-clip", "reflex", "warning"],
        ["dsaf/runtime-invalid-disabled-distinction", "reflex", "warning"],
        ["dsaf/runtime-zero-js-fail", "reflex", "warning"],
        ["dsaf/craft-accent-area-budget", "finish", "note"],
      ];
      for (const [id, tier, level] of w6Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 6 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, tier, `Tier mismatch for ${id}`);
        assert.equal(RULE_CATALOG[id].defaultLevel, level, `Level mismatch for ${id}`);
      }
      assert.equal(Object.keys(RULE_CATALOG).length, 141, "Expected 141 catalog rules (124 + 13 runtime ids for A1/B5 + landmark-main split + 2 waiver ids for D5 + tailwind-theme-contract for B7)");
    }

    // Wave 7: Mode S Enterprise, Motion Recipe, 5-Way Parity & llms.txt RULE_CATALOG checks (86 -> 95 rules)
    {
      const w7Expected = [
        ["dsaf/rsc-barrel-use-client", "floor", "error"],
        ["dsaf/registry-schema-invalid", "floor", "error"],
        ["dsaf/optional-peer-leak", "reflex", "warning"],
        ["dsaf/duplicate-animation-lib", "reflex", "warning"],
        ["dsaf/motion-raw-timing", "reflex", "warning"],
        ["dsaf/bundle-gzip-budget", "reflex", "warning"],
        ["dsaf/component-parity-gap", "reflex", "warning"],
        ["dsaf/bilingual-parity-gap", "finish", "note"],
        ["dsaf/llms-txt-missing", "finish", "note"],
      ];
      for (const [id, tier, level] of w7Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 7 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, tier, `Tier mismatch for ${id}`);
        assert.equal(RULE_CATALOG[id].defaultLevel, level, `Level mismatch for ${id}`);
      }
      assert.equal(Object.keys(RULE_CATALOG).length, 141, "Expected 141 catalog rules (124 + 13 runtime ids for A1/B5 + landmark-main split + 2 waiver ids for D5 + tailwind-theme-contract for B7)");
    }

    // Wave 8: WCAG 1.4.10 400% Reflow & Shadow DOM ::part() RULE_CATALOG checks (95 -> 97 rules)
    {
      const w8Expected = [
        ["dsaf/runtime-reflow-400-overflow", "floor", "error"],
        ["dsaf/shadow-part-drift", "reflex", "warning"],
      ];
      for (const [id, tier, level] of w8Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 8 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, tier, `Tier mismatch for ${id}`);
        assert.equal(RULE_CATALOG[id].defaultLevel, level, `Level mismatch for ${id}`);
      }
      assert.equal(Object.keys(RULE_CATALOG).length, 141, "Expected 141 catalog rules (124 + 13 runtime ids for A1/B5 + landmark-main split + 2 waiver ids for D5 + tailwind-theme-contract for B7)");
    }

    // Wave 9: Runtime table headers & 26 static HTML/JSX a11y RULE_CATALOG checks (97 -> 124 rules)
    {
      const w9Expected = [
        "dsaf/runtime-table-headers",
        "dsaf/a11y-image-alt",
        "dsaf/a11y-html-has-lang",
        "dsaf/a11y-document-title",
        "dsaf/a11y-label",
        "dsaf/a11y-select-name",
        "dsaf/a11y-click-events-have-key-events",
        "dsaf/a11y-interactive-supports-focus",
        "dsaf/a11y-positive-tabindex",
        "dsaf/a11y-no-autofocus",
        "dsaf/a11y-aria-roles",
        "dsaf/a11y-aria-props",
        "dsaf/a11y-aria-valid-attr-value",
        "dsaf/a11y-aria-required-attr",
        "dsaf/a11y-aria-hidden-focus",
        "dsaf/a11y-no-distracting-elements",
        "dsaf/a11y-media-has-caption",
        "dsaf/a11y-frame-title",
        "dsaf/a11y-no-duplicate-id",
        "dsaf/a11y-nested-interactive",
        "dsaf/a11y-button-name",
        "dsaf/a11y-link-name",
        "dsaf/a11y-anchor-is-valid",
        "dsaf/a11y-autocomplete-valid",
        "dsaf/a11y-table-headers",
        "dsaf/a11y-landmark-unique",
        "dsaf/a11y-heading-order",
      ];
      for (const id of w9Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 9 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, "floor", `Tier mismatch for ${id}`);
        assert.equal(RULE_CATALOG[id].defaultLevel, "error", `Level mismatch for ${id}`);
      }
      assert.equal(Object.keys(RULE_CATALOG).length, 141, "Expected 141 catalog rules (124 + 13 runtime ids for A1/B5 + landmark-main split + 2 waiver ids for D5 + tailwind-theme-contract for B7)");
    }

    console.log("CI_REPORT_SELF_TEST_PASSED (SARIF 2.1.0 + GitHub annotations + dense format + 3-tier waiver & unused-ignore gate)");
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      strict: true,
      allowPositionals: false,
      options: {
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (values.help) {
    console.log("Usage: node skill/scripts/ci-report.mjs [--self-test] [--help]");
    process.exit(0);
  }
  if (values["self-test"]) process.exit(runSelfTest());
  console.log("ci-report.mjs provides SARIF 2.1.0, GitHub annotations, and 3-tier waiver helpers for DSAF scripts. Pass --self-test to verify.");
}

if (isDirectCliEntry(import.meta.url)) main();
