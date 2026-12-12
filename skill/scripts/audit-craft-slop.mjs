#!/usr/bin/env node
/**
 * DSAF — Deterministic Visual Craft, Typography, Multi-Page Consistency,
 * Brand-vs-DESIGN.md Verification & Advisory AI-Slop Engine.
 * Zero external dependencies.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as nodeParseArgs } from "node:util";
import { parseDesignMd, readDesignMdBounded, resolveDesignMdTarget } from "./audit-design-md.mjs";
import { parseCssColorToRgba } from "./audit-tokens.mjs";
import { assertWritableOutputFile, errorExitCode, findGitRoot, isDirectCliEntry, writeValidatedOutputFile } from "./ci-report.mjs";
import { safeErr } from "./term-safe.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const CRAFT_SLOP_VERSION = DSAF_VERSION;

const GENERIC_FONT_FAMILIES = new Set([
  "sans-serif",
  "serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-sans-serif",
  "ui-serif",
  "ui-monospace",
  "ui-rounded",
  "-apple-system",
  "blinkmacsystemfont",
  "segoe ui",
  "roboto",
  "helvetica neue",
  "arial",
  "noto sans",
  "apple color emoji",
  "segoe ui emoji",
  "segoe ui symbol",
  "noto color emoji",
  "inherit",
  "initial",
  "unset",
]);

/* ---------- Pure Color & Geometry Helpers ---------- */

function toFiniteNumber(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "string") {
    const s = val.trim();
    if (!s) return null;
    if (/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    }
  }
  return null;
}

function toPx(val, baseFontSize = 16) {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val !== "string") return null;
  const s = val.trim().toLowerCase();
  if (!s) return null;
  const m = /^(-?(?:\d+(?:\.\d+)?|\.\d+))\s*(px|rem|em)?$/.exec(s);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return null;
  const unit = m[2] || "px";
  if (unit === "rem" || unit === "em") return num * baseFontSize;
  return num;
}

function toRgbaTuple(val) {
  if (!val) return null;
  if (Array.isArray(val) && val.length >= 3) {
    const r = Number(val[0]);
    const g = Number(val[1]);
    const b = Number(val[2]);
    const a = val.length >= 4 && val[3] !== undefined ? Number(val[3]) : 1;
    if ([r, g, b, a].every(Number.isFinite)) {
      return [
        Math.max(0, Math.min(255, Math.round(r))),
        Math.max(0, Math.min(255, Math.round(g))),
        Math.max(0, Math.min(255, Math.round(b))),
        Math.max(0, Math.min(1, a)),
      ];
    }
    return null;
  }
  if (typeof val === "object" && val !== null) {
    const r = Number(val.r);
    const g = Number(val.g);
    const b = Number(val.b);
    const a = val.a !== undefined ? Number(val.a) : 1;
    if ([r, g, b, a].every(Number.isFinite)) {
      return [
        Math.max(0, Math.min(255, Math.round(r))),
        Math.max(0, Math.min(255, Math.round(g))),
        Math.max(0, Math.min(255, Math.round(b))),
        Math.max(0, Math.min(1, a)),
      ];
    }
    return null;
  }
  if (typeof val === "string") {
    const parsed = parseCssColorToRgba(val.trim());
    return parsed ? [parsed[0], parsed[1], parsed[2], parsed[3] ?? 1] : null;
  }
  return null;
}

function srgbToLinearChannel(c) {
  const v = Math.max(0, Math.min(255, c)) / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function srgbToOklabLocal(rgb) {
  const r = srgbToLinearChannel(rgb[0]);
  const g = srgbToLinearChannel(rgb[1]);
  const b = srgbToLinearChannel(rgb[2]);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}

function oklabDeltaELocal(labA, labB) {
  return Math.hypot(labA[0] - labB[0], labA[1] - labB[1], labA[2] - labB[2]) * 100;
}

/**
 * Measure percentage of rendered viewport covered by chromatic accent colors (60-30-10 rule).
 * Standalone pure OKLab pixel evaluator (zero import from audit-runtime to prevent ESM cycles).
 */
export function computeAccentColorArea(decodedPng, accentRgbs = [], opts = {}) {
  const maxRatio =
    typeof opts.maxRatio === "number" && Number.isFinite(opts.maxRatio) && opts.maxRatio > 0 && opts.maxRatio <= 1
      ? opts.maxRatio
      : 0.1;
  const deltaEThreshold =
    typeof opts.deltaEThreshold === "number" && Number.isFinite(opts.deltaEThreshold) && opts.deltaEThreshold > 0
      ? opts.deltaEThreshold
      : 15;
  const stride =
    typeof opts.stride === "number" && Number.isInteger(opts.stride) && opts.stride >= 1 ? opts.stride : 2;
  const windowHeight =
    typeof opts.windowHeight === "number" && Number.isFinite(opts.windowHeight) && opts.windowHeight >= 1
      ? Math.floor(opts.windowHeight)
      : 0;
  const file = String(opts.file || "page");
  const fallbackHighChroma = opts.fallbackHighChroma === true;

  if (
    !decodedPng ||
    !decodedPng.rgba ||
    !Number.isInteger(decodedPng.width) ||
    !Number.isInteger(decodedPng.height) ||
    decodedPng.width <= 0 ||
    decodedPng.height <= 0 ||
    decodedPng.rgba.length < decodedPng.width * decodedPng.height * 4
  ) {
    return {
      checked: false,
      skippedReason: "invalid_png_buffer",
      ratio: 0,
      pct: 0,
      maxRatio,
      sampledPixels: 0,
      accentPixels: 0,
      exceeded: false,
      passed: true,
      findings: [],
    };
  }

  const accentLabs = [];
  for (const c of Array.isArray(accentRgbs) ? accentRgbs : [accentRgbs]) {
    const rgba = toRgbaTuple(c);
    if (!rgba || rgba[3] < 0.25) continue;
    const lab = srgbToOklabLocal(rgba);
    const chroma = Math.hypot(lab[1], lab[2]);
    if (chroma < 0.08 || lab[0] < 0.22) continue;
    accentLabs.push(lab);
  }

  if (accentLabs.length === 0 && !fallbackHighChroma) {
    return {
      checked: false,
      skippedReason: "no_chromatic_accent",
      ratio: 0,
      pct: 0,
      maxRatio,
      sampledPixels: 0,
      accentPixels: 0,
      exceeded: false,
      passed: true,
      findings: [],
    };
  }

  const { width, height, rgba } = decodedPng;
  let sampledPixels = 0;
  let accentPixels = 0;
  const trackRows = windowHeight > 0 && height > windowHeight;
  const rowCounts = trackRows ? [] : null;
  for (let y = 0; y < height; y += stride) {
    let rowSampled = 0;
    let rowAccent = 0;
    for (let x = 0; x < width; x += stride) {
      const idx = (y * width + x) * 4;
      if (rgba[idx + 3] < 128) continue;
      rowSampled++;
      const lab = srgbToOklabLocal([rgba[idx], rgba[idx + 1], rgba[idx + 2]]);
      const pixelChroma = Math.hypot(lab[1], lab[2]);
      let isAccent = false;
      if (pixelChroma >= 0.08 && lab[0] >= 0.22) {
        if (accentLabs.length > 0) {
          for (const aLab of accentLabs) {
            if (oklabDeltaELocal(lab, aLab) <= deltaEThreshold) {
              isAccent = true;
              break;
            }
          }
        }
        if (!isAccent && fallbackHighChroma && pixelChroma >= 0.14 && lab[0] >= 0.25) {
          isAccent = true;
        }
      }
      if (isAccent) rowAccent++;
    }
    sampledPixels += rowSampled;
    accentPixels += rowAccent;
    if (trackRows) rowCounts.push({ y, sampled: rowSampled, accent: rowAccent });
  }

  const fullRatio = sampledPixels > 0 ? accentPixels / sampledPixels : 0;
  let maxWindowRatio = 0;
  if (trackRows && rowCounts.length > 0) {
    const step = Math.max(1, Math.floor(windowHeight / 2));
    const starts = [];
    for (let y0 = 0; y0 + windowHeight < height; y0 += step) {
      starts.push(y0);
    }
    const finalStart = Math.max(0, height - windowHeight);
    if (starts.length === 0 || starts[starts.length - 1] !== finalStart) {
      starts.push(finalStart);
    }
    let lo = 0;
    let hi = 0;
    let winSampled = 0;
    let winAccent = 0;
    for (const startY of starts) {
      const endY = startY + windowHeight;
      while (hi < rowCounts.length && rowCounts[hi].y < endY) {
        winSampled += rowCounts[hi].sampled;
        winAccent += rowCounts[hi].accent;
        hi++;
      }
      while (lo < hi && rowCounts[lo].y < startY) {
        winSampled -= rowCounts[lo].sampled;
        winAccent -= rowCounts[lo].accent;
        lo++;
      }
      if (winSampled > 0) {
        const wr = winAccent / winSampled;
        if (wr > maxWindowRatio) maxWindowRatio = wr;
      }
    }
  }

  const ratio = Math.max(fullRatio, maxWindowRatio);
  const exceeded = sampledPixels > 0 && ratio > maxRatio;
  const pct = Number((ratio * 100).toFixed(2));
  const maxPct = Number((maxRatio * 100).toFixed(1));
  const findings = [];
  if (exceeded) {
    findings.push({
      ruleId: "dsaf/craft-accent-area-budget",
      tier: "finish",
      severity: "info",
      file,
      line: 1,
      message: `High-saturation accent color covers ${pct}% of viewport area (exceeds budget <= ${maxPct}%).`,
    });
  }

  return {
    checked: true,
    ratio: Number(ratio.toFixed(4)),
    pct,
    maxRatio,
    sampledPixels,
    accentPixels,
    exceeded,
    passed: !exceeded,
    findings,
  };
}

function compositeOverRgba(fg, bg) {
  const fa = fg[3] ?? 1;
  if (fa >= 0.999) return [fg[0], fg[1], fg[2], 1];
  const ba = bg[3] ?? 1;
  const outA = fa + ba * (1 - fa);
  if (outA <= 1e-6) return [0, 0, 0, 0];
  return [
    Math.round((fg[0] * fa + bg[0] * ba * (1 - fa)) / outA),
    Math.round((fg[1] * fa + bg[1] * ba * (1 - fa)) / outA),
    Math.round((fg[2] * fa + bg[2] * ba * (1 - fa)) / outA),
    outA,
  ];
}

function rgbaToHex([r, g, b]) {
  const hex = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function rgbToOklab([r, g, b]) {
  const lin = (v) => {
    const s = Math.max(0, Math.min(255, v)) / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const lr = lin(r);
  const lg = lin(g);
  const lb = lin(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bCh = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.hypot(a, bCh);
  return { L, a, b: bCh, C };
}

function rgbToHslSaturation([r, g, b]) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const mx = Math.max(rn, gn, bn);
  const mn = Math.min(rn, gn, bn);
  const d = mx - mn;
  if (d <= 1e-6) return 0;
  const l = (mx + mn) / 2;
  const denom = 1 - Math.abs(2 * l - 1);
  return denom <= 1e-6 ? 0 : d / denom;
}

function oklabDistance(rgbA, rgbB) {
  const a = rgbToOklab(rgbA);
  const b = rgbToOklab(rgbB);
  return Math.hypot(a.L - b.L, a.a - b.a, a.b - b.b);
}

function isChromaticSurface(rgb) {
  const lab = rgbToOklab(rgb);
  const hslS = rgbToHslSaturation(rgb);
  const span = Math.max(rgb[0], rgb[1], rgb[2]) - Math.min(rgb[0], rgb[1], rgb[2]);
  return lab.C >= 0.055 || (lab.C >= 0.014 && hslS >= 0.7 && span >= 14);
}

function isLowChromaNeutralGrayText(rgb) {
  const lab = rgbToOklab(rgb);
  const hslS = rgbToHslSaturation(rgb);
  const minCh = Math.min(rgb[0], rgb[1], rgb[2]);
  const maxCh = Math.max(rgb[0], rgb[1], rgb[2]);
  if (lab.L > 0.94 || minCh >= 242) return false;
  if (lab.L < 0.24 || maxCh <= 36) return false;
  return lab.C <= 0.045 && hslS <= 0.35;
}

function normalizeCorners(corners) {
  if (Array.isArray(corners)) {
    const vals = [0, 0, 0, 0];
    for (let i = 0; i < 4; i++) {
      const n = toPx(corners[i]);
      vals[i] = n !== null ? Math.max(0, n) : 0;
    }
    return vals;
  }
  if (typeof corners === "number") {
    const n = Number.isFinite(corners) ? Math.max(0, corners) : 0;
    return [n, n, n, n];
  }
  if (typeof corners === "string") {
    const parts = corners.trim().split(/\s+/).map((p) => toPx(p)).filter((v) => v !== null);
    if (parts.length === 1) return [parts[0], parts[0], parts[0], parts[0]];
    if (parts.length === 2) return [parts[0], parts[1], parts[0], parts[1]];
    if (parts.length === 3) return [parts[0], parts[1], parts[2], parts[1]];
    if (parts.length >= 4) return parts.slice(0, 4);
  }
  if (corners && typeof corners === "object") {
    return [
      Math.max(0, toPx(corners.topLeft ?? corners.tl ?? 0) || 0),
      Math.max(0, toPx(corners.topRight ?? corners.tr ?? 0) || 0),
      Math.max(0, toPx(corners.bottomRight ?? corners.br ?? 0) || 0),
      Math.max(0, toPx(corners.bottomLeft ?? corners.bl ?? 0) || 0),
    ];
  }
  return [0, 0, 0, 0];
}

function normalizeSideIdx(sideIdx) {
  if (typeof sideIdx === "number" && Number.isInteger(sideIdx) && sideIdx >= 0 && sideIdx <= 3) {
    return sideIdx;
  }
  if (typeof sideIdx === "string") {
    const low = sideIdx.trim().toLowerCase();
    if (low === "top" || low === "0") return 0;
    if (low === "right" || low === "1") return 1;
    if (low === "bottom" || low === "2") return 2;
    if (low === "left" || low === "3") return 3;
  }
  return -1;
}

/* ---------- 1. Corner Geometry Helper (Square-Callout Exception) ---------- */

/**
 * Checks whether the two corners away from an accent border side (`0=Top,1=Right,2=Bottom,3=Left`)
 * have border-radius >= 4px so square callouts/pull-quotes do NOT trigger `border-accent-on-rounded`.
 */
export function isRoundedAwayFromSide(corners, sideIdx) {
  const idx = normalizeSideIdx(sideIdx);
  if (idx === -1) return false;
  const [tl, tr, br, bl] = normalizeCorners(corners);
  if (idx === 0) return br >= 4 && bl >= 4;
  if (idx === 1) return tl >= 4 && bl >= 4;
  if (idx === 2) return tl >= 4 && tr >= 4;
  return tr >= 4 && br >= 4;
}

/* ---------- 2. Gray-on-Color Evaluator ---------- */

/**
 * Detects low-chroma neutral gray text rendered on chromatic colored surfaces.
 */
export function evaluateGrayOnColor(samples) {
  const list = Array.isArray(samples)
    ? samples
    : Array.isArray(samples?.samples)
    ? samples.samples
    : Array.isArray(samples?.textSamples)
    ? samples.textSamples
    : [];
  const violations = [];
  const findings = [];
  let checkedCount = 0;

  for (const s of list) {
    if (!s || s.isDisabled) continue;
    const rawFg = toRgbaTuple(s.fg ?? s.fgColor ?? s.color);
    const rawBg = toRgbaTuple(s.bg ?? s.bgColor ?? s.backgroundColor);
    if (!rawFg || !rawBg || rawFg[3] <= 0.05 || rawBg[3] <= 0.05) continue;
    checkedCount++;
    const bg = rawBg[3] < 0.999 ? compositeOverRgba(rawBg, [255, 255, 255, 1]) : rawBg;
    const fg = rawFg[3] < 0.999 ? compositeOverRgba(rawFg, bg) : rawFg;
    if (!isChromaticSurface(bg) || !isLowChromaNeutralGrayText(fg)) continue;

    const fgLab = rgbToOklab(fg);
    const bgLab = rgbToOklab(bg);
    const fgHex = rgbaToHex(fg);
    const bgHex = rgbaToHex(bg);
    const label = String(s.label || s.selector || s.tag || s.text || "text").trim().slice(0, 48);
    violations.push({
      label,
      fgHex,
      bgHex,
      fgChroma: Number(fgLab.C.toFixed(4)),
      bgChroma: Number(bgLab.C.toFixed(4)),
    });
    findings.push({
      ruleId: "dsaf/craft-gray-on-color",
      tier: "reflex",
      severity: "warning",
      file: s.file || "runtime",
      line: Number.isInteger(s.line) && s.line >= 1 ? s.line : 1,
      label,
      fgHex,
      bgHex,
      message: `Neutral gray text (${fgHex}, chroma=${fgLab.C.toFixed(3)}) rendered on chromatic surface (${bgHex}, chroma=${bgLab.C.toFixed(3)}) in ${label}; tint text to surface hue or use high-contrast ink.`,
    });
  }

  return {
    passed: violations.length === 0,
    checkedCount,
    violations,
    findings,
  };
}

/* ---------- 3. Concentric Nested Radius Evaluator ---------- */

/**
 * Detects nested rounded containers where `childRadiusPx >= parentRadiusPx` (when `parentRadiusPx > 0`)
 * or diverges severely (`> 6px`) from `Math.max(0, parentRadiusPx - paddingPx)`.
 */
export function evaluateConcentricRadius(pairs) {
  const list = Array.isArray(pairs) ? pairs : Array.isArray(pairs?.pairs) ? pairs.pairs : [];
  const violations = [];
  const findings = [];
  let checkedCount = 0;

  for (const item of list) {
    if (!item || item.isPill) continue;
    const parentRadiusPx = toPx(item.parentRadiusPx ?? item.parentRadius ?? item.outerRadiusPx);
    const childRadiusPx = toPx(item.childRadiusPx ?? item.childRadius ?? item.innerRadiusPx);
    const paddingPx = Math.max(0, toPx(item.paddingPx ?? item.padding ?? item.insetPx ?? 0) ?? 0);
    if (parentRadiusPx === null || childRadiusPx === null || parentRadiusPx <= 0) continue;
    checkedCount++;

    const expectedRadiusPx = Math.max(0, parentRadiusPx - paddingPx);
    const deltaPx = Number(Math.abs(childRadiusPx - expectedRadiusPx).toFixed(2));
    const childExceedsParent = childRadiusPx >= parentRadiusPx;
    const severeDivergence = deltaPx > 6;
    if (!childExceedsParent && !severeDivergence) continue;

    const label = String(item.label || [item.parentLabel, item.childLabel].filter(Boolean).join(" > ") || "nested-container")
      .trim()
      .slice(0, 64);
    const reason = childExceedsParent
      ? `childRadius (${childRadiusPx}px) >= parentRadius (${parentRadiusPx}px)`
      : `childRadius (${childRadiusPx}px) diverges by ${deltaPx}px from expected ${expectedRadiusPx}px`;
    violations.push({
      label,
      parentRadiusPx,
      childRadiusPx,
      paddingPx,
      expectedRadiusPx,
      deltaPx,
      reason,
    });
    findings.push({
      ruleId: "dsaf/craft-concentric-radius",
      tier: "reflex",
      severity: "warning",
      file: item.file || "runtime",
      line: Number.isInteger(item.line) && item.line >= 1 ? item.line : 1,
      label,
      message: `Non-concentric nested radius on ${label}: ${reason} (R_inner = max(0, R_outer - padding) = ${expectedRadiusPx}px).`,
    });
  }

  return {
    passed: violations.length === 0,
    checkedCount,
    violations,
    findings,
  };
}

/* ---------- 4. Sibling Control Rhythm Evaluator ---------- */

/**
 * Detects adjacent controls on the same horizontal row differing in height > 2px or vertical centerline > 3px.
 */
export function evaluateSiblingControlRhythm(rows) {
  let rowList = [];
  if (Array.isArray(rows)) {
    if (rows.length > 0 && !Array.isArray(rows[0]) && !Array.isArray(rows[0]?.controls) && !Array.isArray(rows[0]?.items)) {
      rowList = [rows];
    } else {
      rowList = rows;
    }
  } else if (Array.isArray(rows?.rows)) {
    rowList = rows.rows;
  }

  const violations = [];
  const findings = [];
  let rowsChecked = 0;
  let pairsChecked = 0;

  for (let rIdx = 0; rIdx < rowList.length; rIdx++) {
    const rawRow = rowList[rIdx];
    const rawControls = Array.isArray(rawRow) ? rawRow : Array.isArray(rawRow?.controls) ? rawRow.controls : Array.isArray(rawRow?.items) ? rawRow.items : [];
    const controls = rawControls
      .map((c, idx) => {
        if (!c || typeof c !== "object") return null;
        const top = toFiniteNumber(c.top ?? c.y);
        const bottom = toFiniteNumber(c.bottom);
        const rawH = toPx(c.height ?? c.h);
        const height = rawH !== null ? rawH : top !== null && bottom !== null ? bottom - top : null;
        if (height === null || height <= 0) return null;
        const explicitCy = toFiniteNumber(c.centerY ?? c.cy);
        const centerY = explicitCy !== null ? explicitCy : top !== null ? top + height / 2 : null;
        const left = toFiniteNumber(c.left ?? c.x);
        const label = String(c.label || c.text || c.tag || `ctrl-${idx + 1}`).trim().slice(0, 32);
        return { label, height, centerY, left, idx, file: c.file, line: c.line };
      })
      .filter(Boolean);

    if (controls.length < 2) continue;
    rowsChecked++;
    if (controls.every((c) => c.left !== null)) {
      controls.sort((a, b) => a.left - b.left || a.idx - b.idx);
    }

    const rowFile = (!Array.isArray(rawRow) && rawRow?.file) || "runtime";
    const rowLine = (!Array.isArray(rawRow) && Number.isInteger(rawRow?.line) && rawRow.line >= 1 && rawRow.line) || 1;
    const rowLabel = (!Array.isArray(rawRow) && rawRow?.rowLabel) || `row-${rIdx + 1}`;

    for (let i = 0; i < controls.length - 1; i++) {
      const a = controls[i];
      const b = controls[i + 1];
      pairsChecked++;
      const heightDiffPx = Number(Math.abs(a.height - b.height).toFixed(2));
      const centerlineDiffPx =
        a.centerY !== null && b.centerY !== null ? Number(Math.abs(a.centerY - b.centerY).toFixed(2)) : 0;
      if (heightDiffPx <= 2 && centerlineDiffPx <= 3) continue;

      violations.push({
        row: rowLabel,
        first: a.label,
        second: b.label,
        heightDiffPx,
        centerlineDiffPx,
      });
      findings.push({
        ruleId: "dsaf/craft-control-rhythm",
        tier: "reflex",
        severity: "warning",
        file: a.file || b.file || rowFile,
        line: a.line || b.line || rowLine,
        message: `Sibling control rhythm mismatch (${rowLabel}: '${a.label}' vs '${b.label}'): heightDiff=${heightDiffPx}px (max 2px), centerlineDiff=${centerlineDiffPx}px (max 3px).`,
      });
    }
  }

  return {
    passed: violations.length === 0,
    rowsChecked,
    pairsChecked,
    violations,
    findings,
  };
}

/* ---------- 5. Typography & Layout Craft Evaluator ---------- */

function parseLineHeightPx(rawLineHeight, fontSizePx) {
  if (typeof rawLineHeight === "number" && Number.isFinite(rawLineHeight)) {
    return rawLineHeight <= 4 && fontSizePx >= 8 ? rawLineHeight * fontSizePx : rawLineHeight;
  }
  if (typeof rawLineHeight === "string") {
    const s = rawLineHeight.trim().toLowerCase();
    if (!s || s === "normal") return fontSizePx * 1.2;
    if (/^\d+(?:\.\d+)?$/.test(s)) {
      const unitless = Number(s);
      return unitless <= 4 && fontSizePx >= 8 ? unitless * fontSizePx : unitless;
    }
    return toPx(s, fontSizePx);
  }
  return null;
}

function isHeadingElement(item) {
  if (!item) return false;
  if (item.isHeading === true) return true;
  const tag = String(item.tag || "").trim().toLowerCase();
  return /^h[1-6]$/.test(tag);
}

function getHeadingLevel(h) {
  if (!h || typeof h !== "object") return null;
  const n = Number(h.level);
  if (Number.isInteger(n) && n >= 1 && n <= 6) return n;
  const m = /^h([1-6])$/i.exec(String(h.tag || "").trim());
  return m ? Number(m[1]) : null;
}

function parsePaddingSides(item) {
  const pt = toPx(item.paddingTop ?? item.paddingY ?? item.padding);
  const pr = toPx(item.paddingRight ?? item.paddingX ?? item.padding);
  const pb = toPx(item.paddingBottom ?? item.paddingY ?? item.padding);
  const pl = toPx(item.paddingLeft ?? item.paddingX ?? item.padding);
  const sides = [pt, pr, pb, pl].filter((v) => v !== null);
  return sides.length > 0 ? { pt: pt ?? 0, pr: pr ?? 0, pb: pb ?? 0, pl: pl ?? 0, min: Math.min(...sides) } : null;
}

function isUpperCaseBodyText(item) {
  const text = String(item.text || "").trim();
  const words = text ? text.split(/\s+/).filter(Boolean) : [];
  const wordCount = toFiniteNumber(item.wordCount) ?? words.length;
  if (wordCount < 6) return false;
  const tt = String(item.textTransform || "").trim().toLowerCase();
  if (tt === "uppercase") return true;
  const letters = text.replace(/[^A-Za-z]/g, "");
  if (letters.length < 20) return false;
  const upperCount = letters.replace(/[^A-Z]/g, "").length;
  return upperCount / letters.length >= 0.9;
}

/**
 * Evaluates typography & layout craft defects:
 * `crampedPadding`, `tightLeading`, `lineLength`, `skippedHeading`, `unbalancedHeading`/`straggler`,
 * `tinyText`, `allCapsBody`, `justifiedText`, `brokenImage`, `edgeFlushCards`,
 * `textOcclusion`, `clippedOverflowContainer`, `scriptError`.
 */
export function evaluateTypographyCraft(snapshot = {}) {
  const s = snapshot && typeof snapshot === "object" ? snapshot : {};
  const findings = [];
  const counts = {
    crampedPadding: 0,
    tightLeading: 0,
    lineLength: 0,
    skippedHeading: 0,
    unbalancedHeading: 0,
    tinyText: 0,
    allCapsBody: 0,
    justifiedText: 0,
    brokenImage: 0,
    edgeFlushCards: 0,
    textOcclusion: 0,
    clippedOverflowContainer: 0,
    scriptError: 0,
  };

  const pushFinding = (countKey, ruleId, tier, item, message) => {
    counts[countKey]++;
    findings.push({
      ruleId,
      tier,
      severity: tier === "floor" ? "error" : tier === "finish" ? "note" : "warning",
      check: countKey,
      file: (item && typeof item === "object" && item.file) || s.file || "runtime",
      line: (item && typeof item === "object" && Number.isInteger(item.line) && item.line >= 1 && item.line) || 1,
      message,
    });
  };

  // 1. crampedPadding (Reflex)
  if (Array.isArray(s.crampedPadding)) {
    for (const item of s.crampedPadding) {
      const label = String(item?.label || item?.tag || "container").slice(0, 40);
      pushFinding("crampedPadding", "dsaf/craft-cramped-padding", "reflex", item, `Cramped container padding on ${label}.`);
    }
  } else {
    const rawPadCandidates = [...(Array.isArray(s.containers) ? s.containers : []), ...(Array.isArray(s.cards) ? s.cards : [])];
    const seenPadObjs = new Set();
    const seenPadKeys = new Set();
    const padCandidates = [];
    for (const item of rawPadCandidates) {
      if (!item || typeof item !== "object") continue;
      if (seenPadObjs.has(item)) continue;
      seenPadObjs.add(item);
      const hasIdentity = Boolean(
        item.selector ||
          item.id ||
          (item.label && (item.left !== undefined || item.right !== undefined || item.width !== undefined))
      );
      if (hasIdentity) {
        const key = [
          item.selector || "",
          item.id || "",
          item.label || "",
          item.tag || "",
          item.left ?? "",
          item.right ?? "",
          item.width ?? "",
          item.paddingTop ?? "",
          item.paddingRight ?? "",
          item.paddingBottom ?? "",
          item.paddingLeft ?? "",
        ].join("|");
        if (seenPadKeys.has(key)) continue;
        seenPadKeys.add(key);
      }
      padCandidates.push(item);
    }
    for (const item of padCandidates) {
      if (!item || item.hasBackgroundOrBorder === false || item.isIconOnly) continue;
      if (item.cramped === true) {
        const label = String(item.label || item.tag || "container").slice(0, 40);
        pushFinding("crampedPadding", "dsaf/craft-cramped-padding", "reflex", item, `Cramped container padding on ${label}.`);
        continue;
      }
      const p = parsePaddingSides(item);
      if (!p) continue;
      const isBtn = String(item.kind || item.tag || "").toLowerCase() === "button";
      const minX = Math.min(p.pl, p.pr);
      const minY = Math.min(p.pt, p.pb);
      const cramped = isBtn ? minX < 6 || minY < 3 : p.min < 8;
      if (cramped) {
        const label = String(item.label || item.tag || "container").slice(0, 40);
        pushFinding(
          "crampedPadding",
          "dsaf/craft-cramped-padding",
          "reflex",
          item,
          `Cramped padding (${p.pt}/${p.pr}/${p.pb}/${p.pl}px) on ${label}; provide breathing room (>= 8px on panels/cards).`
        );
      }
    }
  }

  const proseList = [
    ...(Array.isArray(s.proseBlocks) ? s.proseBlocks : []),
    ...(Array.isArray(s.textBlocks) ? s.textBlocks : []),
    ...(Array.isArray(s.paragraphs) ? s.paragraphs : []),
    ...(Array.isArray(s.typographySamples) ? s.typographySamples : []),
  ];

  // 2. tightLeading (Reflex)
  if (Array.isArray(s.tightLeading)) {
    for (const item of s.tightLeading) {
      const label = String(item?.label || item?.tag || "prose").slice(0, 40);
      pushFinding("tightLeading", "dsaf/craft-tight-leading", "reflex", item, `Tight multi-line prose leading on ${label} (< 1.35).`);
    }
  } else {
    for (const item of proseList) {
      if (!item || isHeadingElement(item) || item.isProse === false) continue;
      const tag = String(item.tag || "").toLowerCase();
      if (["button", "code", "pre", "badge"].includes(tag)) continue;
      const fs = toPx(item.fontSize);
      const lh = fs ? parseLineHeightPx(item.lineHeight, fs) : null;
      if (!fs || !lh || fs <= 0) continue;
      const text = String(item.text || "").trim();
      const lineCount = toFiniteNumber(item.lineCount) ?? (Array.isArray(item.lines) ? item.lines.length : null);
      const heightPx = toPx(item.height);
      const isMultiLine =
        (lineCount !== null && lineCount >= 2) ||
        (heightPx !== null && heightPx >= lh * 1.75) ||
        text.length >= 80;
      if (!isMultiLine) continue;
      const ratio = lh / fs;
      if (ratio < 1.35) {
        const label = String(item.label || tag || "prose").slice(0, 40);
        pushFinding(
          "tightLeading",
          "dsaf/craft-tight-leading",
          "reflex",
          item,
          `Tight leading (${ratio.toFixed(2)} < 1.35) on multi-line ${label} (${lh}px / ${fs}px).`
        );
      }
    }
  }

  // 3. lineLength (Reflex)
  if (Array.isArray(s.lineLength)) {
    for (const item of s.lineLength) {
      const label = String(item?.label || item?.tag || "prose").slice(0, 40);
      pushFinding("lineLength", "dsaf/craft-line-length", "reflex", item, `Prose measure out of 35ch..80ch ergonomic band on ${label}.`);
    }
  } else {
    for (const item of proseList) {
      if (!item || isHeadingElement(item) || item.isProse === false) continue;
      const tag = String(item.tag || "").toLowerCase();
      if (["button", "code", "pre", "th", "td", "badge"].includes(tag)) continue;
      const text = String(item.text || "").trim();
      const lineCount = toFiniteNumber(item.lineCount) ?? (Array.isArray(item.lines) ? item.lines.length : null);
      let ch = toFiniteNumber(item.charsPerLine ?? item.measureCh);
      if (ch === null && Array.isArray(item.lines) && item.lines.length >= 2) {
        const nonFinal = item.lines.slice(0, -1).map((ln) => String(ln).trim().length);
        ch = nonFinal.reduce((acc, n) => acc + n, 0) / nonFinal.length;
      }
      if (ch === null) {
        const wPx = toPx(item.widthPx ?? item.width);
        const fs = toPx(item.fontSize);
        if (wPx && fs) ch = wPx / (0.52 * fs);
      }
      if (ch === null) continue;
      const tooWide = ch > 80 && (text.length >= 85 || item.charsPerLine !== undefined || item.measureCh !== undefined || (lineCount ?? 0) >= 2);
      const tooNarrow = ch < 35 && ((lineCount !== null && lineCount >= 2) || text.length >= 60 || (lineCount === null && text.length === 0 && (item.charsPerLine !== undefined || item.measureCh !== undefined)));
      if (tooWide || tooNarrow) {
        const label = String(item.label || tag || "prose").slice(0, 40);
        pushFinding(
          "lineLength",
          "dsaf/craft-line-length",
          "reflex",
          item,
          `Prose line length ~${Math.round(ch)}ch on ${label} falls outside 35ch..80ch.`
        );
      }
    }
  }

  // 4. skippedHeading (Reflex)
  if (Array.isArray(s.skippedHeading) || Array.isArray(s.skippedHeadings)) {
    for (const item of s.skippedHeading || s.skippedHeadings) {
      pushFinding(
        "skippedHeading",
        "dsaf/craft-heading-skip",
        "reflex",
        item,
        item?.message || `Skipped heading level (${item?.from ?? "h1"} -> ${item?.to ?? "h3"}).`
      );
    }
  } else if (Array.isArray(s.headings) && s.headings.length >= 2) {
    let prevLevel = null;
    for (const h of s.headings) {
      const lvl = getHeadingLevel(h);
      if (lvl === null) continue;
      if (prevLevel !== null && lvl > prevLevel + 1) {
        const snippet = String(h.text || "").trim().slice(0, 32);
        pushFinding(
          "skippedHeading",
          "dsaf/craft-heading-skip",
          "reflex",
          h,
          `Skipped heading level h${prevLevel} -> h${lvl}${snippet ? ` ('${snippet}')` : ""}.`
        );
      }
      prevLevel = lvl;
    }
  }

  // 5. unbalancedHeading / straggler (Finish)
  if (Array.isArray(s.unbalancedHeading) || Array.isArray(s.stragglers)) {
    for (const item of s.unbalancedHeading || s.stragglers) {
      const snippet = String(item?.text || item?.label || "heading").trim().slice(0, 40);
      pushFinding(
        "unbalancedHeading",
        "dsaf/craft-heading-orphan",
        "finish",
        item,
        `Heading straggler (1-word orphan last line) on '${snippet}'; use text-wrap: balance.`
      );
    }
  } else if (Array.isArray(s.headings)) {
    for (const h of s.headings) {
      if (!h || typeof h !== "object") continue;
      const text = String(h.text || "").trim();
      const lines = Array.isArray(h.lines) ? h.lines.map((ln) => String(ln).trim()).filter(Boolean) : null;
      const lineCount = toFiniteNumber(h.lineCount) ?? (lines ? lines.length : null);
      if (lineCount === null || lineCount < 2) continue;
      const totalWords = text ? text.split(/\s+/).filter(Boolean).length : lines ? lines.join(" ").split(/\s+/).filter(Boolean).length : 0;
      const lastLineWords =
        toFiniteNumber(h.lastLineWords) ??
        (lines && lines.length >= 2 ? lines[lines.length - 1].split(/\s+/).filter(Boolean).length : null);
      if (lastLineWords === 1 && (totalWords >= 3 || (!text && !lines))) {
        const snippet = (text || lines?.join(" ") || "heading").slice(0, 40);
        pushFinding(
          "unbalancedHeading",
          "dsaf/craft-heading-orphan",
          "finish",
          h,
          `Unbalanced heading straggler (1-word orphan last line) on '${snippet}'; apply text-wrap: balance.`
        );
      }
    }
  }

  // 6. tinyText (Reflex)
  if (Array.isArray(s.tinyText)) {
    for (const item of s.tinyText) {
      const label = String(item?.label || item?.text || item?.tag || "text").slice(0, 40);
      pushFinding("tinyText", "dsaf/craft-tiny-text", "reflex", item, `Tiny text (< 11px) on ${label}.`);
    }
  } else {
    const tinyCandidates = [
      ...(Array.isArray(s.textSamples) ? s.textSamples : []),
      ...(Array.isArray(s.typographySamples) ? s.typographySamples : []),
      ...(Array.isArray(s.proseBlocks) ? s.proseBlocks : []),
      ...(Array.isArray(s.elements) ? s.elements : []),
    ];
    for (const item of tinyCandidates) {
      if (!item || item.isDecorative || item.isHidden) continue;
      const txt = String(item.text || item.label || "").trim();
      const fs = toPx(item.fontSize);
      if (txt.length > 0 && fs !== null && fs > 0 && fs < 11) {
        pushFinding(
          "tinyText",
          "dsaf/craft-tiny-text",
          "reflex",
          item,
          `Tiny illegible text (${fs}px < 11px) on '${txt.slice(0, 32)}'.`
        );
      }
    }
  }

  // 7. allCapsBody (Finish)
  if (Array.isArray(s.allCapsBody)) {
    for (const item of s.allCapsBody) {
      const snippet = String(item?.text || item?.label || "body").slice(0, 40);
      pushFinding("allCapsBody", "dsaf/craft-all-caps-body", "finish", item, `All-caps long body copy on '${snippet}'.`);
    }
  } else {
    for (const item of proseList) {
      if (!item || isHeadingElement(item)) continue;
      if (isUpperCaseBodyText(item)) {
        const snippet = String(item.text || item.label || "body").trim().slice(0, 40);
        pushFinding("allCapsBody", "dsaf/craft-all-caps-body", "finish", item, `All-caps long body copy degrades readability ('${snippet}').`);
      }
    }
  }

  // 8. justifiedText (Finish)
  if (Array.isArray(s.justifiedText)) {
    for (const item of s.justifiedText) {
      const snippet = String(item?.text || item?.label || "prose").slice(0, 40);
      pushFinding("justifiedText", "dsaf/craft-justified-text", "finish", item, `Full-justified prose on '${snippet}' causes uneven word rivers.`);
    }
  } else {
    for (const item of proseList) {
      if (!item) continue;
      const align = String(item.textAlign || "").trim().toLowerCase();
      if (align === "justify") {
        const snippet = String(item.text || item.label || item.tag || "prose").trim().slice(0, 40);
        pushFinding("justifiedText", "dsaf/craft-justified-text", "finish", item, `text-align: justify on '${snippet}' creates uneven spacing rivers; use text-align: start.`);
      }
    }
  }

  // 9. brokenImage (Floor)
  if (Array.isArray(s.brokenImage) || Array.isArray(s.brokenImages)) {
    for (const item of s.brokenImage || s.brokenImages) {
      const src = String(item?.src || item?.alt || "image").slice(0, 48);
      pushFinding("brokenImage", "dsaf/runtime-broken-image", "floor", item, `Broken image (naturalWidth === 0): ${src}.`);
    }
  } else if (Array.isArray(s.images)) {
    for (const img of s.images) {
      if (!img || img.visible === false) continue;
      const nw = toFiniteNumber(img.naturalWidth);
      if (img.isBroken === true || nw === 0) {
        const src = String(img.src || img.alt || "image").slice(0, 48);
        pushFinding("brokenImage", "dsaf/runtime-broken-image", "floor", img, `Broken image (naturalWidth === 0): ${src}.`);
      }
    }
  }

  // 10. edgeFlushCards (Finish)
  if (Array.isArray(s.edgeFlushCards)) {
    for (const item of s.edgeFlushCards) {
      const label = String(item?.label || item?.tag || "card").slice(0, 40);
      pushFinding("edgeFlushCards", "dsaf/craft-edge-flush", "finish", item, `Card '${label}' touches viewport edge with no outer horizontal gutter.`);
    }
  } else if (Array.isArray(s.cards) || Array.isArray(s.edgeCards)) {
    for (const card of [...(Array.isArray(s.cards) ? s.cards : []), ...(Array.isArray(s.edgeCards) ? s.edgeCards : [])]) {
      if (!card || card.isFullBleed || card.hasBorderOrBg === false) continue;
      const leftGap = toFiniteNumber(card.leftGapPx);
      const rightGap = toFiniteNumber(card.rightGapPx);
      const vw = toFiniteNumber(card.viewportWidth);
      const left = toFiniteNumber(card.left);
      const right = toFiniteNumber(card.right);
      const width = toFiniteNumber(card.width);
      const flushFromGaps = (leftGap !== null && leftGap <= 2) || (rightGap !== null && rightGap <= 2);
      const flushFromVw = vw && vw > 0 && (width === null || width >= 120) && ((left !== null && left <= 2) || (right !== null && vw - right <= 2));
      if (card.isEdgeFlush === true || card.touchesViewportEdge === true || flushFromGaps || flushFromVw) {
        const label = String(card.label || card.tag || "card").slice(0, 40);
        pushFinding("edgeFlushCards", "dsaf/craft-edge-flush", "finish", card, `Card '${label}' sits flush against viewport edge without horizontal container padding.`);
      }
    }
  }

  // 11. textOcclusion (Reflex)
  const occludedList = Array.isArray(s.textOcclusion)
    ? s.textOcclusion
    : Array.isArray(s.occludedTexts)
    ? s.occludedTexts
    : Array.isArray(s.coveredText)
    ? s.coveredText
    : [];
  for (const item of occludedList) {
    const snippet = String(item?.text || item?.label || item?.tag || "text").trim().slice(0, 36);
    const by = item?.coveredBy ? ` (covered by ${item.coveredBy})` : "";
    pushFinding("textOcclusion", "dsaf/craft-text-occlusion", "reflex", item, `Text occlusion detected on '${snippet}'${by}.`);
  }

  // 12. clippedOverflowContainer (Reflex)
  const clippedList = Array.isArray(s.clippedOverflowContainer)
    ? s.clippedOverflowContainer
    : Array.isArray(s.clippedContainers)
    ? s.clippedContainers
    : [
        ...(Array.isArray(s.clippedTargets) ? s.clippedTargets : []),
        ...(Array.isArray(s.childOverflows) ? s.childOverflows : []),
      ];
  for (const item of clippedList) {
    if (!item || item.ellipsis === true || item.intentionalTruncation === true) continue;
    const sw = toFiniteNumber(item.scrollWidth ?? item.scrollW);
    const cw = toFiniteNumber(item.clientWidth ?? item.clientW);
    const sh = toFiniteNumber(item.scrollHeight ?? item.scrollH);
    const ch = toFiniteNumber(item.clientHeight ?? item.clientH);
    const hasDimensions = (sw !== null && cw !== null) || (sh !== null && ch !== null);
    const clippedBySize =
      (sw !== null && cw !== null && sw > cw + 2) || (sh !== null && ch !== null && sh > ch + 2);
    if (hasDimensions && !clippedBySize && item.clipped !== true) continue;
    const label = String(item.label || item.text || item.tag || "container").trim().slice(0, 40);
    pushFinding("clippedOverflowContainer", "dsaf/craft-clipped-overflow", "reflex", item, `Clipped overflow container detected on '${label}'.`);
  }

  // 13. scriptError (Floor)
  const errList = Array.isArray(s.scriptError)
    ? s.scriptError
    : [
        ...(Array.isArray(s.scriptErrors) ? s.scriptErrors : []),
        ...(Array.isArray(s.pageErrors) ? s.pageErrors : []),
        ...(Array.isArray(s.consoleErrors) ? s.consoleErrors : []),
      ];
  for (const item of errList) {
    const msg = typeof item === "string" ? item : String(item?.message || item?.text || "Runtime script error");
    pushFinding("scriptError", "dsaf/runtime-script-error", "floor", typeof item === "object" ? item : null, `Uncaught runtime script/console error: ${msg.slice(0, 120)}`);
  }

  const floorCount = findings.filter((f) => f.tier === "floor").length;
  const reflexCount = findings.filter((f) => f.tier === "reflex").length;
  const finishCount = findings.filter((f) => f.tier === "finish").length;

  return {
    findings,
    counts: {
      ...counts,
      floor: floorCount,
      reflex: reflexCount,
      finish: finishCount,
      total: findings.length,
    },
    passed: floorCount === 0 && reflexCount === 0,
    floorPassed: floorCount === 0,
    clean: findings.length === 0,
  };
}

/* ---------- 6. Advisory AI-Slop Scoring Engine (Strictly NOT Floor) ---------- */

const SLOP_TELL_META = {
  "border-accent-on-rounded": {
    weight: 15,
    tier: "finish",
    description: "Colored single-side accent border applied onto a rounded box (square callouts/pull-quotes exempt).",
  },
  "nested-cards": {
    weight: 15,
    tier: "finish",
    description: "Card-inside-card surface stacking inflating visual chrome.",
  },
  "icon-tile-stack": {
    weight: 12,
    tier: "finish",
    description: "Repetitive rounded icon-tile stacked card grid.",
  },
  "gradient-text": {
    weight: 12,
    tier: "finish",
    description: "Decorative gradient-clipped headline text.",
  },
  "dark-glow": {
    weight: 12,
    tier: "finish",
    description: "Gratuitous dark-mode radial spotlight / blurred ambient glow orb.",
  },
  "flat-type-hierarchy": {
    weight: 12,
    tier: "finish",
    description: "Compressed h1-to-body type ratio (< 1.35x) weakening scannable focal hierarchy.",
  },
  marquee: {
    weight: 10,
    tier: "finish",
    description: "Auto-scrolling marquee / infinite logo ticker.",
  },
  "hero-eyebrow-chip": {
    weight: 8,
    tier: "finish",
    description: "Generic hero eyebrow pill chip above H1.",
  },
  "em-dash-overuse": {
    weight: 8,
    tier: "finish",
    description: "Excessive em-dash punctuation cadence across UI/editorial copy.",
  },
};

function detectAccentSideFromBorders(item) {
  const explicitSide = normalizeSideIdx(item.sideIdx ?? item.accentSide);
  if (explicitSide !== -1) return explicitSide;
  const bw = item.borderWidths;
  let sides;
  if (Array.isArray(bw) && bw.length === 4) {
    sides = bw.map((v) => toPx(v) ?? 0);
  } else if (bw && typeof bw === "object") {
    sides = [
      toPx(bw.top ?? 0) ?? 0,
      toPx(bw.right ?? 0) ?? 0,
      toPx(bw.bottom ?? 0) ?? 0,
      toPx(bw.left ?? 0) ?? 0,
    ];
  } else {
    sides = [
      toPx(item.borderTopWidth ?? 0) ?? 0,
      toPx(item.borderRightWidth ?? 0) ?? 0,
      toPx(item.borderBottomWidth ?? 0) ?? 0,
      toPx(item.borderLeftWidth ?? 0) ?? 0,
    ];
  }
  const maxW = Math.max(...sides);
  if (maxW < 2) return -1;
  const maxIndices = sides.map((w, i) => (w === maxW ? i : -1)).filter((i) => i !== -1);
  if (maxIndices.length !== 1) return -1;
  const sideIdx = maxIndices[0];
  const others = sides.filter((_, i) => i !== sideIdx);
  const maxOther = Math.max(...others);
  return maxW >= Math.max(2, maxOther * 2) ? sideIdx : -1;
}

/**
 * Computes an advisory 0..100 AI-slop score (strictly Finish/Reflex, never Floor).
 * Lower is cleaner: 0 = zero AI slop tells, 100 = saturated AI slop.
 */
export function scoreAiSlop(snapshot = {}) {
  const s = snapshot && typeof snapshot === "object" ? snapshot : {};
  const tellHits = new Map();
  const addTell = (id, count = 1, detail = "") => {
    if (count <= 0 || !Object.prototype.hasOwnProperty.call(SLOP_TELL_META, id)) return;
    const prev = tellHits.get(id) || { id, count: 0, details: [] };
    prev.count += count;
    if (detail) prev.details.push(detail);
    tellHits.set(id, prev);
  };

  // 1. border-accent-on-rounded (honors square-callout exception via isRoundedAwayFromSide!)
  const borderAccentItems = [
    ...(Array.isArray(s.borderAccents) ? s.borderAccents : []),
    ...(Array.isArray(s.accentBorders) ? s.accentBorders : []),
    ...(Array.isArray(s.borderAccentOnRounded) ? s.borderAccentOnRounded : []),
  ];
  for (const item of borderAccentItems) {
    if (!item || typeof item !== "object") continue;
    const sideIdx = detectAccentSideFromBorders(item);
    if (sideIdx === -1) continue;
    const corners = item.corners ?? item.borderRadius ?? 0;
    if (isRoundedAwayFromSide(corners, sideIdx)) {
      const label = String(item.label || item.tag || "callout").slice(0, 36);
      addTell("border-accent-on-rounded", 1, `Accent border on rounded box (${label})`);
    }
  }
  if (typeof s.borderAccentOnRounded === "number" && s.borderAccentOnRounded > 0) {
    addTell("border-accent-on-rounded", s.borderAccentOnRounded, "Detected accent border on rounded container");
  }

  // 2. nested-cards
  if (Array.isArray(s.nestedCards)) {
    if (s.nestedCards.length > 0) addTell("nested-cards", s.nestedCards.length, `${s.nestedCards.length} nested card surface(s)`);
  } else if (typeof s.nestedCards === "number" && s.nestedCards > 0) {
    addTell("nested-cards", s.nestedCards, `${s.nestedCards} nested card surface(s)`);
  } else if (s.nestedCards === true) {
    addTell("nested-cards", 1, "Nested card-inside-card surface");
  } else if (typeof s.nestedCardCount === "number" && s.nestedCardCount > 0) {
    addTell("nested-cards", s.nestedCardCount, `${s.nestedCardCount} nested card surface(s)`);
  }

  // 3. icon-tile-stack
  if (Array.isArray(s.iconTileStacks)) {
    if (s.iconTileStacks.length > 0) addTell("icon-tile-stack", s.iconTileStacks.length, `${s.iconTileStacks.length} icon-tile stack(s)`);
  } else if (Array.isArray(s.iconTiles) && s.iconTiles.length >= 3) {
    addTell("icon-tile-stack", 1, `${s.iconTiles.length} stacked icon-tile cards`);
  } else if (typeof s.iconTileStacks === "number" && s.iconTileStacks > 0) {
    addTell("icon-tile-stack", s.iconTileStacks, `${s.iconTileStacks} icon-tile stack(s)`);
  } else if (s.iconTileStack === true || s.hasIconTileStack === true || (typeof s.iconTileCount === "number" && s.iconTileCount >= 3)) {
    addTell("icon-tile-stack", 1, "Repetitive icon-tile card stack");
  }

  // 4. gradient-text
  if (Array.isArray(s.gradientText) || Array.isArray(s.gradientTexts)) {
    const arr = s.gradientText || s.gradientTexts;
    if (arr.length > 0) addTell("gradient-text", arr.length, `${arr.length} gradient-clipped text element(s)`);
  } else if (typeof s.gradientText === "number" && s.gradientText > 0) {
    addTell("gradient-text", s.gradientText, `${s.gradientText} gradient-clipped text element(s)`);
  } else if (s.gradientText === true || (typeof s.gradientTextCount === "number" && s.gradientTextCount > 0)) {
    addTell("gradient-text", typeof s.gradientTextCount === "number" ? s.gradientTextCount : 1, "Gradient-clipped headline text");
  }

  // 5. dark-glow / radial-spotlight-glow
  const glowArr = s.darkGlow || s.radialSpotlightGlow || s.glows || s.spotlightGlows;
  if (Array.isArray(glowArr)) {
    if (glowArr.length > 0) addTell("dark-glow", glowArr.length, `${glowArr.length} dark-glow / radial-spotlight-glow layer(s)`);
  } else if (typeof glowArr === "number" && glowArr > 0) {
    addTell("dark-glow", glowArr, `${glowArr} dark-glow / radial-spotlight-glow layer(s)`);
  } else if (glowArr === true || (typeof s.darkGlowCount === "number" && s.darkGlowCount > 0)) {
    addTell("dark-glow", typeof s.darkGlowCount === "number" ? s.darkGlowCount : 1, "Radial spotlight dark-glow backdrop");
  }

  // 6. flat-type-hierarchy
  if (s.flatTypeHierarchy === true || (Array.isArray(s.flatTypeHierarchy) && s.flatTypeHierarchy.length > 0)) {
    addTell("flat-type-hierarchy", 1, "Flat heading-to-body typography scale (< 1.35x)");
  } else {
    const h1Size = toPx(s.h1FontSizePx ?? s.typography?.h1Size ?? s.typography?.h1Px);
    const bodySize = toPx(s.bodyFontSizePx ?? s.typography?.bodySize ?? s.typography?.bodyPx);
    if (h1Size && bodySize && bodySize > 0 && h1Size / bodySize < 1.35) {
      addTell("flat-type-hierarchy", 1, `H1 (${h1Size}px) / body (${bodySize}px) ratio = ${(h1Size / bodySize).toFixed(2)}x (< 1.35x)`);
    }
  }

  // 7. marquee
  const marqueeArr = s.marquee || s.marquees;
  if (Array.isArray(marqueeArr)) {
    if (marqueeArr.length > 0) addTell("marquee", marqueeArr.length, `${marqueeArr.length} auto-scrolling marquee(s)`);
  } else if (typeof marqueeArr === "number" && marqueeArr > 0) {
    addTell("marquee", marqueeArr, `${marqueeArr} auto-scrolling marquee(s)`);
  } else if (marqueeArr === true || (typeof s.marqueeCount === "number" && s.marqueeCount > 0)) {
    addTell("marquee", typeof s.marqueeCount === "number" ? s.marqueeCount : 1, "Infinite marquee ticker");
  }

  // 8. hero-eyebrow-chip
  const eyebrowArr = s.heroEyebrowChip || s.heroEyebrowChips;
  if (Array.isArray(eyebrowArr)) {
    if (eyebrowArr.length > 0) addTell("hero-eyebrow-chip", eyebrowArr.length, `${eyebrowArr.length} hero eyebrow chip(s)`);
  } else if (typeof eyebrowArr === "number" && eyebrowArr > 0) {
    addTell("hero-eyebrow-chip", eyebrowArr, `${eyebrowArr} hero eyebrow chip(s)`);
  } else if (eyebrowArr === true || (typeof s.heroEyebrowChipCount === "number" && s.heroEyebrowChipCount > 0)) {
    addTell("hero-eyebrow-chip", typeof s.heroEyebrowChipCount === "number" ? s.heroEyebrowChipCount : 1, "Pill eyebrow chip above hero H1");
  }

  // 9. em-dash-overuse
  if (s.emDashOveruse === true || (typeof s.emDashOveruse === "number" && s.emDashOveruse > 0)) {
    addTell("em-dash-overuse", typeof s.emDashOveruse === "number" ? s.emDashOveruse : 1, "Excessive em-dash cadence in copy");
  } else {
    const copyStr = String(s.copyText ?? s.bodyText ?? s.text ?? "");
    const emMatches = copyStr.match(/\u2014/g);
    const emDashCount = toFiniteNumber(s.emDashCount) ?? (emMatches ? emMatches.length : 0);
    const words = copyStr.trim() ? copyStr.trim().split(/\s+/).filter(Boolean).length : 0;
    const wordCount = toFiniteNumber(s.wordCount) ?? words;
    const per100Words = wordCount > 0 ? (emDashCount / wordCount) * 100 : emDashCount * 10;
    if (emDashCount >= 6 || (emDashCount >= 4 && per100Words >= 2.5)) {
      addTell("em-dash-overuse", 1, `${emDashCount} em-dashes across ${wordCount || "?"} words`);
    }
  }

  let rawScore = 0;
  const tells = [];
  const tellCounts = {};
  const findings = [];
  for (const [id, hit] of tellHits.entries()) {
    const meta = SLOP_TELL_META[id];
    const pts = meta.weight + Math.min(6, Math.max(0, hit.count - 1) * 3);
    rawScore += pts;
    tellCounts[id] = hit.count;
    const summary = hit.details[0] || meta.description;
    tells.push({
      id,
      ...(id === "dark-glow" ? { alias: "radial-spotlight-glow" } : {}),
      count: hit.count,
      weight: meta.weight,
      points: pts,
      tier: meta.tier,
      detail: summary,
    });
    findings.push({
      ruleId: "dsaf/slop-ai-tell",
      tier: "finish",
      severity: "note",
      tell: id,
      count: hit.count,
      file: s.file || "runtime",
      line: 1,
      message: `Advisory AI-slop tell '${id}' (x${hit.count}): ${summary}.`,
    });
  }

  const slopScore = Math.max(0, Math.min(100, Math.round(rawScore)));
  const grade = slopScore <= 10 ? "A" : slopScore <= 25 ? "B" : slopScore <= 45 ? "C" : slopScore <= 70 ? "D" : "F";

  return {
    slopScore,
    grade,
    tells,
    tellCounts,
    maxPossible: 100,
    advisoryOnly: true,
    passed: true,
    findings,
  };
}

/* ---------- 7. Multi-Page Consistency Evaluator ---------- */

function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const item of setA) {
    if (setB.has(item)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 1;
}

function averagePairwiseSimilarity(sets) {
  const nonEmpty = sets.filter((st) => st.size > 0);
  if (nonEmpty.length < 2) return null;
  let total = 0;
  let pairs = 0;
  for (let i = 0; i < nonEmpty.length; i++) {
    for (let j = i + 1; j < nonEmpty.length; j++) {
      total += jaccardSimilarity(nonEmpty[i], nonEmpty[j]);
      pairs++;
    }
  }
  return pairs > 0 ? total / pairs : 1;
}

function extractPrimaryFontName(rawFont) {
  const first = String(rawFont || "")
    .split(",")[0]
    .replace(/^['"]|['"]$/g, "")
    .trim()
    .toLowerCase();
  return first || null;
}

/**
 * Measures color palette, typography scale, border-radius, and spacing divergence across `--routes` snapshots.
 */
export function evaluateMultiPageConsistency(routeSnapshots) {
  const routes = Array.isArray(routeSnapshots) ? routeSnapshots.filter(Boolean) : [];
  if (routes.length < 2) {
    return {
      consistencyScore: 100,
      grade: "A",
      routesCompared: routes.length,
      dimensionScores: {},
      driftItems: [],
      findings: [],
      passed: true,
    };
  }

  const routeNames = routes.map((r, i) => String(r.route || r.url || r.file || `route-${i + 1}`));
  const colorSets = routes.map((r) => {
    const out = new Set();
    for (const c of [...(r.colors || []), ...(r.palette || [])]) {
      const rgba = toRgbaTuple(c);
      if (rgba && rgba[3] > 0.05) out.add(rgbaToHex(rgba));
    }
    return out;
  });

  const fontSets = routes.map((r) => {
    const out = new Set();
    for (const f of [...(r.fontFamilies || []), ...(r.typographyScale?.fontFamilies || [])]) {
      const norm = extractPrimaryFontName(f);
      if (norm) out.add(norm);
    }
    return out;
  });

  const fontSizeSets = routes.map((r) => {
    const out = new Set();
    for (const fs of [...(r.fontSizes || []), ...(r.typographyScale?.fontSizes || [])]) {
      const px = toPx(fs);
      if (px !== null && px > 0) out.add(String(Math.round(px)));
    }
    const bodyPx = toPx(r.typographyScale?.bodyPx ?? r.bodyFontSizePx);
    if (bodyPx) out.add(`body:${Math.round(bodyPx)}`);
    return out;
  });

  const radiusSets = routes.map((r) => {
    const out = new Set();
    for (const rad of [...(r.borderRadii || []), ...(r.radii || [])]) {
      const px = toPx(rad);
      if (px === null || px <= 0) continue;
      out.add(px >= 999 ? "pill" : String(Math.round(px)));
    }
    return out;
  });

  const spacingSets = routes.map((r) => {
    const out = new Set();
    for (const sp of [...(r.spacing || []), ...(r.spacings || [])]) {
      const px = toPx(sp);
      if (px !== null && px > 0) out.add(String(Math.round(px)));
    }
    return out;
  });

  const driftItems = [];
  const findings = [];
  const dimensionScores = {};

  const recordDimension = (dim, sim, threshold, label, detailSets) => {
    if (sim === null) return;
    const scorePct = Math.round(sim * 100);
    dimensionScores[dim] = scorePct;
    if (sim < threshold) {
      const perRoute = routeNames.map((name, i) => ({ route: name, values: [...detailSets[i]].slice(0, 8) }));
      const msg = `${label} diverges across routes (${scorePct}% similarity < ${Math.round(threshold * 100)}%): ${perRoute
        .map((p) => `${p.route}=[${p.values.join(", ")}]`)
        .join(" vs ")}.`;
      driftItems.push({ dimension: dim, similarityPct: scorePct, perRoute, message: msg });
      findings.push({
        ruleId: "dsaf/multipage-inconsistency",
        tier: "reflex",
        severity: "warning",
        dimension: dim,
        file: routeNames[0] || "routes",
        line: 1,
        message: msg,
      });
    }
  };

  recordDimension("color-palette", averagePairwiseSimilarity(colorSets), 0.5, "Color palette", colorSets);

  const fontFamSim = averagePairwiseSimilarity(fontSets);
  const fontSizeSim = averagePairwiseSimilarity(fontSizeSets);
  const typeSim =
    fontFamSim !== null && fontSizeSim !== null
      ? fontFamSim * 0.6 + fontSizeSim * 0.4
      : fontFamSim ?? fontSizeSim;
  recordDimension(
    "typography-scale",
    typeSim,
    0.5,
    "Typography scale & families",
    fontSets.map((fs, i) => new Set([...fs, ...fontSizeSets[i]]))
  );

  recordDimension("border-radius", averagePairwiseSimilarity(radiusSets), 0.5, "Border-radius scale", radiusSets);
  recordDimension("spacing", averagePairwiseSimilarity(spacingSets), 0.5, "Spacing rhythm", spacingSets);

  const dimVals = Object.values(dimensionScores);
  const consistencyScore = dimVals.length > 0 ? Math.round(dimVals.reduce((a, b) => a + b, 0) / dimVals.length) : 100;
  const grade =
    consistencyScore >= 90
      ? "A"
      : consistencyScore >= 75
      ? "B"
      : consistencyScore >= 60
      ? "C"
      : consistencyScore >= 40
      ? "D"
      : "F";

  return {
    consistencyScore,
    grade,
    routesCompared: routes.length,
    dimensionScores,
    driftItems,
    findings,
    passed: driftItems.length === 0 && consistencyScore >= 75,
  };
}

/* ---------- 8. Live Brand vs DESIGN.md Verification ---------- */

function flattenObjEntries(obj, prefix = "", out = []) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) flattenObjEntries(v, key, out);
    else out.push([key, v]);
  }
  return out;
}

function splitFontStackTokens(raw) {
  return String(raw || "")
    .split(",")
    .map((part) => part.replace(/^['"]|['"]$/g, "").trim().toLowerCase())
    .filter(Boolean);
}

function findBrandSymlinkRoot(dirPath) {
  let cur = resolve(dirPath);
  let symRoot = null;
  while (true) {
    const par = dirname(cur);
    if (par === cur) break;
    try {
      if (dirname(par) !== par && lstatSync(cur).isSymbolicLink()) symRoot = par;
    } catch {}
    cur = par;
  }
  return symRoot;
}

export function resolveSafeBrandDesignMd(rawPath, opts = {}) {
  const abs = resolve(rawPath);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new Error(opts.notFoundMessage || `DESIGN.md file not found: ${abs}`);
  }
  let lst = null;
  try {
    lst = lstatSync(abs);
  } catch {}
  const parentSymRoot = findBrandSymlinkRoot(dirname(abs));
  if (lst?.isSymbolicLink() || parentSymRoot) {
    const containmentRoot = parentSymRoot
      ? findGitRoot(parentSymRoot) || parentSymRoot
      : findGitRoot(dirname(abs)) || dirname(abs);
    resolveDesignMdTarget(abs, { containmentRoot });
  }
  return { fileAbs: abs, markdownText: readDesignMdBounded(abs) };
}

/**
 * Parses `DESIGN.md` via `parseDesignMd` + `parseCssColorToRgba` and diffs live rendered
 * colors, fonts, and border-radii against declared `DESIGN.md` tokens.
 */
export function evaluateBrandAgainstDesignMd(snapshot, designMdPathOrText) {
  if (typeof designMdPathOrText !== "string" || !designMdPathOrText.trim()) {
    throw new Error("DESIGN.md path or markdown content is required.");
  }
  const rawInput = designMdPathOrText.trim();
  let markdownText = designMdPathOrText;
  if (!/\n/.test(rawInput)) {
    const abs = resolve(rawInput);
    if (existsSync(abs)) {
      if (!statSync(abs).isFile()) {
        throw new Error(`DESIGN.md target is not a file: ${abs}`);
      }
      markdownText = resolveSafeBrandDesignMd(abs).markdownText;
    } else if (/\.md$/i.test(rawInput)) {
      throw new Error(`DESIGN.md file not found: ${abs}`);
    }
  }

  const parsed = parseDesignMd(markdownText);
  const snap = snapshot && typeof snapshot === "object" ? snapshot : {};
  const modeHint = typeof snap.mode === "string" ? snap.mode.trim().toLowerCase() : typeof snap.theme === "string" ? snap.theme.trim().toLowerCase() : null;

  const expectedColors = [];
  const semanticColors = new Map();
  for (const [key, val] of flattenObjEntries(parsed.colors)) {
    if (typeof val !== "string") continue;
    const lowK = key.toLowerCase();
    const isDarkKey = /^dark[._-]/i.test(lowK);
    const isLightKey = /^light[._-]/i.test(lowK);
    if (modeHint === "light" && isDarkKey) continue;
    if (modeHint === "dark" && isLightKey) continue;
    const rgba = parseCssColorToRgba(val, modeHint === "dark" ? "dark" : modeHint === "light" ? "light" : null);
    if (!rgba) continue;
    const entry = { key, hex: rgbaToHex(rgba), rgba };
    expectedColors.push(entry);
    const baseRole = lowK.replace(/^(?:dark|light)[._-]/, "");
    if (modeHint === "dark") {
      if (isDarkKey || !semanticColors.has(baseRole)) semanticColors.set(baseRole, entry);
    } else {
      if (!isDarkKey) semanticColors.set(baseRole, entry);
    }
  }
  if (expectedColors.length === 0 && Array.isArray(parsed.extractedColors)) {
    for (const item of parsed.extractedColors) {
      const rgba = parseCssColorToRgba(item.hex, modeHint);
      if (rgba) expectedColors.push({ key: item.label || item.role || "extracted", hex: rgbaToHex(rgba), rgba });
    }
  }

  const expectedFonts = new Set();
  for (const [key, val] of [...flattenObjEntries(parsed.typography), ...flattenObjEntries(parsed.components)]) {
    if (typeof val !== "string") continue;
    if (!/font|family|sans|serif|mono|display/i.test(key)) continue;
    for (const tok of splitFontStackTokens(val)) expectedFonts.add(tok);
  }

  const expectedRadii = [];
  for (const [key, val] of [...flattenObjEntries(parsed.rounded), ...flattenObjEntries(parsed.components)]) {
    if (!key.includes("rounded") && !/radius/i.test(key) && !hasKeyFromRounded(parsed.rounded, key)) continue;
    const px = toPx(val);
    if (px !== null && px >= 0) expectedRadii.push({ key, px });
  }
  for (const [key, val] of flattenObjEntries(parsed.rounded)) {
    const px = toPx(val);
    if (px !== null && px >= 0 && !expectedRadii.some((r) => r.key === key && r.px === px)) {
      expectedRadii.push({ key, px });
    }
  }

  const drifts = [];
  const findings = [];
  let checkedColors = 0;
  let checkedFonts = 0;
  let checkedRadii = 0;

  const pushDrift = (category, actual, expected, detail, token = null) => {
    drifts.push({ category, actual, expected, token, detail });
    findings.push({
      ruleId: "dsaf/brand-drift-fail",
      tier: "floor",
      severity: "error",
      category,
      actual,
      expected,
      file: snap.file || "runtime",
      line: 1,
      message: `Brand drift against DESIGN.md (${category}): ${detail}`,
    });
  };

  // Semantic color role checks when explicitly provided in snapshot
  for (const [snapProp, roleCandidates] of [
    ["primaryColor", ["primary", "brand", "brand-primary", "accent"]],
    ["canvasColor", ["canvas", "bg", "background", "surface"]],
    ["inkColor", ["ink", "text", "foreground", "fg"]],
  ]) {
    if (!snap[snapProp]) continue;
    const actualRgba = toRgbaTuple(snap[snapProp]);
    if (!actualRgba) continue;
    const expectedEntry = roleCandidates.map((r) => semanticColors.get(r)).find(Boolean);
    if (!expectedEntry) continue;
    checkedColors++;
    const dE = oklabDistance(actualRgba, expectedEntry.rgba);
    if (dE > 0.045) {
      pushDrift(
        "color",
        rgbaToHex(actualRgba),
        expectedEntry.hex,
        `${snapProp} ${rgbaToHex(actualRgba)} diverges from DESIGN.md '${expectedEntry.key}' (${expectedEntry.hex}, OKLab ΔE=${dE.toFixed(3)})`,
        expectedEntry.key
      );
    }
  }

  // Rendered color palette check
  const rawSnapColors = [...(Array.isArray(snap.colors) ? snap.colors : []), ...(Array.isArray(snap.renderedColors) ? snap.renderedColors : [])];
  if (expectedColors.length > 0) {
    const seenHex = new Set();
    for (const c of rawSnapColors) {
      const rgba = toRgbaTuple(typeof c === "object" && c !== null && !Array.isArray(c) ? c.value ?? c.hex ?? c.color : c);
      if (!rgba || rgba[3] < 0.15) continue;
      const hex = rgbaToHex(rgba);
      if (seenHex.has(hex)) continue;
      seenHex.add(hex);
      checkedColors++;
      let bestDist = Infinity;
      let nearest = null;
      for (const exp of expectedColors) {
        const d = oklabDistance(rgba, exp.rgba);
        if (d < bestDist) {
          bestDist = d;
          nearest = exp;
        }
      }
      if (bestDist > 0.045) {
        pushDrift(
          "color",
          hex,
          nearest ? nearest.hex : null,
          `Rendered color ${hex} is outside DESIGN.md palette (nearest '${nearest?.key}' ${nearest?.hex}, OKLab ΔE=${bestDist.toFixed(3)})`,
          nearest?.key || null
        );
      }
    }
  }

  // Rendered font check
  const rawSnapFonts = [
    ...(Array.isArray(snap.fontFamilies) ? snap.fontFamilies : []),
    ...(Array.isArray(snap.fonts) ? snap.fonts : []),
    ...(Array.isArray(snap.renderedFonts) ? snap.renderedFonts : []),
  ];
  if (expectedFonts.size > 0) {
    const seenFonts = new Set();
    for (const rawStack of rawSnapFonts) {
      const tokens = splitFontStackTokens(rawStack);
      if (tokens.length === 0) continue;
      const primary = tokens[0];
      if (seenFonts.has(primary)) continue;
      seenFonts.add(primary);
      checkedFonts++;
      const authoredInSnap = tokens.filter((t) => !GENERIC_FONT_FAMILIES.has(t));
      const matched =
        authoredInSnap.length > 0
          ? authoredInSnap.some((t) => expectedFonts.has(t))
          : tokens.some((t) => expectedFonts.has(t));
      if (!matched) {
        const expList = [...expectedFonts].filter((f) => !GENERIC_FONT_FAMILIES.has(f)).slice(0, 6);
        pushDrift(
          "typography",
          primary,
          expList.join(", "),
          `Rendered font family '${rawStack}' is not declared in DESIGN.md typography (${expList.join(", ") || [...expectedFonts].join(", ")})`
        );
      }
    }
  }

  // Rendered radius check
  const rawSnapRadii = [
    ...(Array.isArray(snap.borderRadii) ? snap.borderRadii : []),
    ...(Array.isArray(snap.radii) ? snap.radii : []),
    ...(Array.isArray(snap.renderedRadii) ? snap.renderedRadii : []),
  ];
  if (expectedRadii.length > 0) {
    const hasPillToken = expectedRadii.some((r) => r.px >= 500);
    const seenRadii = new Set();
    for (const rawR of rawSnapRadii) {
      const px = toPx(rawR);
      if (px === null || px <= 0) continue;
      const keyNum = px >= 500 ? 9999 : Math.round(px);
      if (seenRadii.has(keyNum)) continue;
      seenRadii.add(keyNum);
      checkedRadii++;
      if (keyNum === 9999 && hasPillToken) continue;
      let bestDiff = Infinity;
      let nearest = null;
      for (const exp of expectedRadii) {
        const diff = Math.abs(px - exp.px);
        if (diff < bestDiff) {
          bestDiff = diff;
          nearest = exp;
        }
      }
      if (bestDiff > 2) {
        pushDrift(
          "radius",
          `${px}px`,
          nearest ? `${nearest.px}px` : null,
          `Rendered border-radius ${px}px drifts from DESIGN.md rounded tokens (nearest '${nearest?.key}': ${nearest?.px}px)`,
          nearest?.key || null
        );
      }
    }
  }

  const totalChecked = checkedColors + checkedFonts + checkedRadii;
  const brandScore =
    drifts.length === 0
      ? 100
      : Math.max(0, Math.round(100 * (1 - drifts.length / Math.max(1, totalChecked + drifts.length))));

  return {
    passed: drifts.length === 0,
    brandScore,
    designMdName: parsed.name || null,
    designMdFormat: parsed.format || "unknown",
    checkedCounts: { colors: checkedColors, fonts: checkedFonts, radii: checkedRadii },
    drifts,
    findings,
  };
}

function hasKeyFromRounded(roundedObj, flatKey) {
  if (!roundedObj || typeof roundedObj !== "object") return false;
  return Object.prototype.hasOwnProperty.call(roundedObj, flatKey);
}

/* ---------- Comprehensive Deterministic Self-Test ---------- */

function runSelfTest() {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-craft-slop-test-"));
  try {
    assert.equal(CRAFT_SLOP_VERSION, DSAF_VERSION);

    // 1. isRoundedAwayFromSide + square-callout exemption
    assert.equal(isRoundedAwayFromSide([12, 12, 12, 12], 3), true, "Uniformly rounded card with left border triggers");
    assert.equal(isRoundedAwayFromSide([0, 0, 0, 0], 3), false, "Square callout border-left must NOT trigger");
    assert.equal(isRoundedAwayFromSide([8, 0, 0, 8], 3), false, "Right corners square (away from left) must NOT trigger");
    assert.equal(isRoundedAwayFromSide([0, 0, 8, 8], 0), true, "Bottom corners rounded away from top border triggers");
    assert.equal(isRoundedAwayFromSide([8, 0, 0, 8], 1), true, "Left corners rounded away from right border triggers");
    assert.equal(isRoundedAwayFromSide([8, 8, 0, 0], 2), true, "Top corners rounded away from bottom border triggers");
    assert.equal(isRoundedAwayFromSide([2, 2, 2, 2], 3), false, "Sub-4px crisp radius must NOT trigger");

    // 2. evaluateGrayOnColor (positive & negative controls)
    const grayHit = evaluateGrayOnColor([
      { label: "callout-sub", fg: "#6b7280", bg: "#dbeafe" },
      { label: "pill-muted", fg: "#9ca3af", bg: "#2563eb" },
      { label: "badge-ok-tinted", fg: "#1e40af", bg: "#dbeafe" },
      { label: "btn-ok-white", fg: "#ffffff", bg: "#2563eb" },
      { label: "card-ok-neutral", fg: "#6b7280", bg: "#ffffff" },
      { label: "dark-slate-ok", fg: "#94a3b8", bg: "#0f172a" },
    ]);
    assert.equal(grayHit.passed, false);
    assert.equal(grayHit.violations.length, 2, "Must detect exactly the 2 gray-on-color pairs without false positives");
    assert.ok(grayHit.findings.every((f) => f.ruleId === "dsaf/craft-gray-on-color" && f.tier === "reflex"));

    // 3. evaluateConcentricRadius (positive & negative controls)
    const radRes = evaluateConcentricRadius([
      { label: "bad-equal", parentRadiusPx: 16, childRadiusPx: 16, paddingPx: 8 },
      { label: "bad-diverge", parentRadiusPx: 24, childRadiusPx: 2, paddingPx: 4 },
      { label: "good-concentric", parentRadiusPx: 16, childRadiusPx: 8, paddingPx: 8 },
      { label: "good-snap-zero", parentRadiusPx: 16, childRadiusPx: 0, paddingPx: 16 },
      { label: "good-square-parent", parentRadiusPx: 0, childRadiusPx: 8, paddingPx: 16 },
    ]);
    assert.equal(radRes.passed, false);
    assert.equal(radRes.violations.length, 2);
    assert.ok(radRes.findings.every((f) => f.ruleId === "dsaf/craft-concentric-radius" && f.tier === "reflex"));

    // 4. evaluateSiblingControlRhythm (positive & negative controls)
    const rhythmRes = evaluateSiblingControlRhythm([
      [
        { label: "search-input", top: 10, left: 0, width: 200, height: 36 },
        { label: "search-btn", top: 10, left: 208, width: 90, height: 42 },
      ],
      [
        { label: "save", top: 10, left: 0, width: 80, height: 40 },
        { label: "cancel", top: 16, left: 88, width: 80, height: 40 },
      ],
      [
        { label: "ok-a", top: 10, left: 0, width: 80, height: 40 },
        { label: "ok-b", top: 10, left: 88, width: 80, height: 41 },
      ],
    ]);
    assert.equal(rhythmRes.passed, false);
    assert.equal(rhythmRes.violations.length, 2, "Must catch >2px height diff and >3px centerline diff while passing <=1px diff");
    assert.ok(rhythmRes.findings.every((f) => f.ruleId === "dsaf/craft-control-rhythm" && f.tier === "reflex"));

    // 5. evaluateTypographyCraft (all 13 checks + clean negative control)
    const cleanCraft = evaluateTypographyCraft({
      containers: [{ label: "card", paddingTop: 16, paddingRight: 16, paddingBottom: 16, paddingLeft: 16 }],
      proseBlocks: [{ tag: "p", fontSize: 16, lineHeight: 24, lineCount: 3, charsPerLine: 62, textAlign: "start", text: "Balanced prose with generous leading and comfortable measure across lines." }],
      headings: [
        { level: 1, text: "Design tokens at scale", lines: ["Design tokens", "at scale"] },
        { level: 2, text: "Color roles", lines: ["Color roles"] },
      ],
      images: [{ src: "/hero.webp", naturalWidth: 1200, naturalHeight: 675 }],
    });
    assert.equal(cleanCraft.passed, true);
    assert.equal(cleanCraft.clean, true);
    assert.equal(cleanCraft.counts.total, 0);

    const badCraft = evaluateTypographyCraft({
      containers: [{ label: "tight-card", paddingTop: 4, paddingRight: 16, paddingBottom: 16, paddingLeft: 16 }],
      proseBlocks: [
        { tag: "p", fontSize: 16, lineHeight: 19, lineCount: 4, charsPerLine: 96, textAlign: "justify", text: "THIS ENTIRE LONG BODY PARAGRAPH IS WRITTEN IN ALL CAPS WITH VERY TIGHT LEADING AND WIDE LINE MEASURE." },
        { tag: "p", fontSize: 16, lineHeight: 24, lineCount: 3, charsPerLine: 24, text: "Narrow prose column wrapping onto short fragments across multiple lines." },
      ],
      headings: [
        { level: 1, text: "Build reliable design systems", lines: ["Build reliable design", "systems"] },
        { level: 3, text: "Skipped H2", lines: ["Skipped H2"] },
      ],
      textSamples: [{ tag: "span", fontSize: 9, text: "Legal fine print" }],
      images: [{ src: "/missing.png", naturalWidth: 0, naturalHeight: 0 }],
      cards: [{ label: "flush-card", viewportWidth: 375, left: 0, right: 375, width: 375 }],
      coveredText: [{ tag: "p", text: "Hidden behind modal", coveredBy: "div" }],
      clippedContainers: [{ tag: "div", text: "Clipped pill", scrollWidth: 180, clientWidth: 110 }],
      pageErrors: ["TypeError: Cannot read properties of null"],
    });
    assert.equal(badCraft.passed, false);
    assert.equal(badCraft.floorPassed, false);
    assert.equal(badCraft.counts.crampedPadding, 1);
    assert.equal(badCraft.counts.tightLeading, 1);
    assert.equal(badCraft.counts.lineLength, 2);
    assert.equal(badCraft.counts.skippedHeading, 1);
    assert.equal(badCraft.counts.unbalancedHeading, 1);
    assert.equal(badCraft.counts.tinyText, 1);
    assert.equal(badCraft.counts.allCapsBody, 1);
    assert.equal(badCraft.counts.justifiedText, 1);
    assert.equal(badCraft.counts.brokenImage, 1);
    assert.equal(badCraft.counts.edgeFlushCards, 1);
    assert.equal(badCraft.counts.textOcclusion, 1);
    assert.equal(badCraft.counts.clippedOverflowContainer, 1);
    assert.equal(badCraft.counts.scriptError, 1);

    // 6. scoreAiSlop (strictly advisory, square callout exempt)
    const squareCalloutRes = scoreAiSlop({
      borderAccents: [{ label: "pull-quote", corners: [0, 0, 0, 0], borderLeftWidth: 4, borderTopWidth: 0, borderRightWidth: 0, borderBottomWidth: 0 }],
      h1FontSizePx: 36,
      bodyFontSizePx: 16,
      copyText: "Plain editorial prose — clear and concise.",
    });
    assert.equal(squareCalloutRes.slopScore, 0, "Square callout border-left and single em-dash must score 0 slop");
    assert.equal(squareCalloutRes.grade, "A");
    assert.equal(squareCalloutRes.tells.length, 0);

    const heavySlopRes = scoreAiSlop({
      borderAccents: [{ label: "rounded-callout", corners: [12, 12, 12, 12], borderLeftWidth: 4, borderTopWidth: 1, borderRightWidth: 1, borderBottomWidth: 1 }],
      nestedCards: 2,
      iconTileStacks: 1,
      gradientText: 1,
      radialSpotlightGlow: true,
      h1FontSizePx: 18,
      bodyFontSizePx: 16,
      marquee: true,
      heroEyebrowChip: true,
      copyText: "One — two — three — four — five — six AI dashes in short hero copy.",
    });
    assert.ok(heavySlopRes.slopScore >= 80 && heavySlopRes.slopScore <= 100);
    assert.equal(heavySlopRes.tells.length, 9);
    assert.ok(heavySlopRes.findings.every((f) => f.tier !== "floor" && f.ruleId === "dsaf/slop-ai-tell"), "AI slop must NEVER emit Floor tier");

    // 7. evaluateMultiPageConsistency
    const consistentRoutes = evaluateMultiPageConsistency([
      { route: "/", colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ['"Inter", sans-serif'], fontSizes: [16, 24, 36], borderRadii: [8, 12], spacing: [8, 16, 24] },
      { route: "/settings", colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["Inter, system-ui"], fontSizes: [16, 24, 36], borderRadii: [8, 12], spacing: [8, 16, 24] },
    ]);
    assert.equal(consistentRoutes.passed, true);
    assert.equal(consistentRoutes.consistencyScore, 100);
    assert.equal(consistentRoutes.driftItems.length, 0);

    const driftedRoutes = evaluateMultiPageConsistency([
      { route: "/", colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["Inter"], fontSizes: [16, 36], borderRadii: [8], spacing: [8, 16, 24] },
      { route: "/promo", colors: ["#fef3c7", "#7c3aed", "#ec4899"], fontFamilies: ["Georgia"], fontSizes: [13, 20], borderRadii: [24], spacing: [5, 15, 25] },
    ]);
    assert.equal(driftedRoutes.passed, false);
    assert.equal(driftedRoutes.consistencyScore, 0);
    assert.equal(driftedRoutes.driftItems.length, 4);
    assert.ok(driftedRoutes.findings.every((f) => f.ruleId === "dsaf/multipage-inconsistency" && f.tier === "reflex"));

    // 8. evaluateBrandAgainstDesignMd
    const designMdPath = join(scratch, "DESIGN.md");
    writeFileSync(
      designMdPath,
      `---
version: "2026.12.5"
name: "Acme Brand"
colors:
  canvas: "#ffffff"
  ink: "#0f172a"
  primary: "#1d4ed8"
  on-primary: "#ffffff"
  dark:
    canvas: "#0b1120"
    ink: "#f8fafc"
    primary: "#60a5fa"
typography:
  font-sans: '"Inter", system-ui, sans-serif'
  font-mono: '"JetBrains Mono", monospace'
rounded:
  sm: "4px"
  md: "8px"
  lg: "12px"
---
# Acme Brand
`,
      "utf8"
    );
    const brandPass = evaluateBrandAgainstDesignMd(
      {
        mode: "light",
        primaryColor: "#1d4ed8",
        canvasColor: "#ffffff",
        colors: ["#ffffff", "#0f172a", "#1d4ed8"],
        fontFamilies: ["Inter, system-ui, sans-serif"],
        borderRadii: [4, 8, 12],
      },
      designMdPath
    );
    assert.equal(brandPass.passed, true, `Brand pass unexpected drift: ${JSON.stringify(brandPass.drifts)}`);
    assert.equal(brandPass.brandScore, 100);

    const brandFail = evaluateBrandAgainstDesignMd(
      {
        mode: "light",
        primaryColor: "#9333ea",
        colors: ["#9333ea"],
        fontFamilies: ["Comic Sans MS, cursive"],
        borderRadii: [28],
      },
      designMdPath
    );
    assert.equal(brandFail.passed, false);
    assert.ok(brandFail.drifts.some((d) => d.category === "color"));
    assert.ok(brandFail.drifts.some((d) => d.category === "typography"));
    assert.ok(brandFail.drifts.some((d) => d.category === "radius"));
    assert.ok(brandFail.findings.every((f) => f.ruleId === "dsaf/brand-drift-fail" && f.tier === "floor"));

    // Schema B inline DESIGN.md text verification
    const schemaBBrand = evaluateBrandAgainstDesignMd(
      { colors: ["#1d4ed8", "#ffffff"], borderRadii: [8] },
      "# Meridian Brand\n\n## 1. Agent Prompt Guide\n- **Primary**: #1d4ed8\n- **Canvas**: #ffffff\n- rounded-md: 8px\n"
    );
    assert.equal(schemaBBrand.passed, true, "Inline Schema B DESIGN.md text must match rendered tokens");

    // 9. CLI tests (--help, unknown flag -> exit 2, JSON snapshot evaluation)
    const selfScript = fileURLToPath(import.meta.url);
    assert.equal(spawnSync(process.execPath, [selfScript, "--help"], { encoding: "utf8" }).status, 0);
    assert.equal(spawnSync(process.execPath, [selfScript, "--unknown-flag"], { encoding: "utf8" }).status, 2);

    const snapFile = join(scratch, "snap.json");
    writeFileSync(
      snapFile,
      JSON.stringify({
        colors: [{ label: "badge", fg: "#6b7280", bg: "#dbeafe" }],
        concentricPairs: [{ label: "card", parentRadiusPx: 16, childRadiusPx: 8, paddingPx: 8 }],
        rows: [[{ label: "a", top: 0, height: 40 }, { label: "b", top: 0, height: 40 }]],
        proseBlocks: [{ tag: "p", fontSize: 16, lineHeight: 24, lineCount: 2, charsPerLine: 60 }],
        brandColors: ["#9333ea"],
        renderedColors: ["#9333ea"],
      }),
      "utf8"
    );
    const cliBrandFail = spawnSync(process.execPath, [selfScript, snapFile, "--brand", designMdPath, "--json"], { encoding: "utf8" });
    assert.equal(cliBrandFail.status, 1, `Brand drift via CLI must exit 1: ${cliBrandFail.stderr}`);
    const parsedCli = JSON.parse(cliBrandFail.stdout);
    assert.equal(parsedCli.grayOnColor.violations.length, 1);
    assert.equal(parsedCli.brandDrift.passed, false);

    // 10. Wave 6 computeAccentColorArea unit tests (60-30-10 screen-area budget)
    {
      const mkPng = (w, h, fillFn) => {
        const rgba = new Uint8Array(w * h * 4);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const [r, g, b, a] = fillFn(x, y);
            const idx = (y * w + x) * 4;
            rgba[idx] = r;
            rgba[idx + 1] = g;
            rgba[idx + 2] = b;
            rgba[idx + 3] = a;
          }
        }
        return { width: w, height: h, rgba };
      };
      // 4% accent (#2563eb) on white canvas -> passes <= 10% budget
      const passPng = mkPng(20, 20, (x, y) => (y === 0 && x < 16 ? [37, 99, 235, 255] : [255, 255, 255, 255]));
      const passArea = computeAccentColorArea(passPng, ["#2563eb"], { maxRatio: 0.1, stride: 1 });
      assert.equal(passArea.checked, true);
      assert.equal(passArea.passed, true);
      assert.equal(passArea.exceeded, false);
      assert.equal(passArea.findings.length, 0);
      assert.ok(passArea.ratio <= 0.05);

      // 30% accent (#2563eb) on white canvas -> triggers dsaf/craft-accent-area-budget (finish)
      const failPng = mkPng(20, 20, (_x, y) => (y < 6 ? [37, 99, 235, 255] : [255, 255, 255, 255]));
      const failArea = computeAccentColorArea(failPng, ["#2563eb"], { maxRatio: 0.1, stride: 1, file: "hero.html" });
      assert.equal(failArea.checked, true);
      assert.equal(failArea.passed, false);
      assert.equal(failArea.exceeded, true);
      assert.equal(failArea.findings.length, 1);
      assert.equal(failArea.findings[0].ruleId, "dsaf/craft-accent-area-budget");
      assert.equal(failArea.findings[0].tier, "finish");

      // Gray/achromatic accent token ignored safely without fallbackHighChroma
      const achromaticSkip = computeAccentColorArea(passPng, ["#ffffff", "#64748b"]);
      assert.equal(achromaticSkip.checked, false);
      assert.equal(achromaticSkip.skippedReason, "no_chromatic_accent");

      // Dark neutral #0f172a must NOT match dark red #450a0a in palette (OKLab pixel chroma/L guard)
      const darkSlatePng = mkPng(20, 20, () => [15, 23, 42, 255]);
      const darkSlateRes = computeAccentColorArea(darkSlatePng, ["#450a0a", "#0f172a"], {
        maxRatio: 0.1,
        stride: 1,
        fallbackHighChroma: true,
      });
      assert.equal(darkSlateRes.checked, true);
      assert.equal(darkSlateRes.passed, true);
      assert.equal(darkSlateRes.accentPixels, 0);

      // Below-fold high-chroma flood (#ff006e) detected via windowHeight + fallbackHighChroma
      const tallPng = mkPng(20, 60, (_x, y) => (y >= 42 && y < 54 ? [255, 0, 110, 255] : [15, 23, 42, 255]));
      const winRes = computeAccentColorArea(tallPng, ["#1d4ed8"], {
        maxRatio: 0.1,
        stride: 1,
        windowHeight: 30,
        fallbackHighChroma: true,
      });
      assert.equal(winRes.checked, true);
      assert.equal(winRes.exceeded, true);
      assert.ok(winRes.ratio >= 0.35, `Expected windowed ratio >= 0.35, got ${winRes.ratio}`);

      // Deduplicate containers vs cards for crampedPadding
      const sharedCard = {
        label: "section.unthemed-card",
        tag: "section",
        left: 16,
        right: 496,
        width: 480,
        paddingTop: 4,
        paddingRight: 4,
        paddingBottom: 4,
        paddingLeft: 4,
      };
      const dedupRes = evaluateTypographyCraft({
        containers: [sharedCard, { ...sharedCard }],
        cards: [sharedCard, { ...sharedCard }],
      });
      assert.equal(dedupRes.counts.crampedPadding, 1, "Duplicate container/card entries must emit crampedPadding only once");

      // Round 5: non-object snapshots (null, array, primitive) exit 2 with dsaf-error/1 instead of TypeError exit 3 or silent exit 0
      for (const badBody of ["null", "[]", "123", '"hello"']) {
        const badSnap = join(scratch, `bad-snap-${badBody.length}.json`);
        writeFileSync(badSnap, badBody);
        const badRes = spawnSync(process.execPath, [fileURLToPath(import.meta.url), badSnap, "--json"], { encoding: "utf8" });
        assert.equal(badRes.status, 2, `snapshot ${badBody} must exit 2`);
        assert.equal(JSON.parse(badRes.stdout).error?.code, "usage_or_input_error");
      }
      // R16-ENG-L2: evaluateBrandAgainstDesignMd enforces symlink containment and 5 MB bounded read
      const r16BrandHost = join(scratch, "r16-brand-host");
      const r16BrandOut = join(scratch, "r16-brand-out");
      mkdirSync(r16BrandHost, { recursive: true });
      mkdirSync(r16BrandOut, { recursive: true });
      const r16BrandExtFile = join(r16BrandOut, "ext.md");
      writeFileSync(r16BrandExtFile, "---\ncolors:\n  bg: \"#ffffff\"\n  ink: \"#111111\"\n---\n# Ext\n");
      const r16BrandSymFile = join(r16BrandHost, "sym-brand.md");
      let r16MadeSym = false;
      try {
        symlinkSync(r16BrandExtFile, r16BrandSymFile);
        r16MadeSym = true;
      } catch {}
      if (r16MadeSym) {
        assert.throws(
          () => evaluateBrandAgainstDesignMd({ paletteHex: [], computedVars: {} }, r16BrandSymFile),
          /Refusing DESIGN\.md outside workspace root/i,
          "R16-ENG-L2: escaping symlinked --brand must be rejected"
        );
      }
      const r16BrandHuge = join(r16BrandHost, "huge-brand.md");
      writeFileSync(r16BrandHuge, "# Huge\n" + "x".repeat(5_100_000));
      assert.throws(
        () => evaluateBrandAgainstDesignMd({ paletteHex: [], computedVars: {} }, r16BrandHuge),
        /exceeds 5 MB/i,
        "R16-ENG-L2: >5 MB --brand file must be rejected"
      );

      const r22HugeSnap = join(scratch, "huge-snap.json");
      writeFileSync(r22HugeSnap, "{}");
      truncateSync(r22HugeSnap, 50_000_001);
      const r22HugeCli = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r22HugeSnap], { encoding: "utf8" });
      assert.equal(r22HugeCli.status, 2, "R22-SEC-L2: >50 MB snapshot JSON must exit 2 without reading");
      const r22BrokenSnap = join(scratch, "broken-snap.json");
      let r22BrokenMade = false;
      try {
        symlinkSync(join(scratch, "missing-snap-target.json"), r22BrokenSnap);
        r22BrokenMade = true;
      } catch {}
      if (r22BrokenMade) {
        const r22BrokenCli = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r22BrokenSnap], { encoding: "utf8" });
        assert.equal(r22BrokenCli.status, 2, "R22-SEC-L2: broken symlink snapshot JSON must exit 2");
        assert.match(r22BrokenCli.stderr, /broken symlink/i);
      }
    }

    console.log(`AUDIT_CRAFT_SLOP_SELF_TEST_PASSED (v${CRAFT_SLOP_VERSION} gray-on-color + concentric + rhythm + 13 craft + advisory AI-slop + multipage + DESIGN.md brand)`);
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/* ---------- CLI Entrypoint ---------- */

function main() {
  let values;
  let positionals;
  try {
    ({ values, positionals } = nodeParseArgs({
      allowPositionals: true,
      strict: true,
      options: {
        brand: { type: "string" },
        out: { type: "string" },
        json: { type: "boolean", default: false },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }

  if (values.help) {
    console.log(cliUsage(
      "Usage: node skill/scripts/audit-craft-slop.mjs <snapshot.json> [--brand <DESIGN.md>] [--out <file>] [--json] [--self-test] [--help|-h]\n" +
        "Exit codes: 0 pass, 1 active Floor findings, 2 usage/input/I/O error, 3 internal error."
    ));
    process.exit(0);
  }
  if (values["self-test"]) {
    process.exit(runSelfTest());
  }

  if (positionals.length === 0) {
    console.error("Error: <snapshot.json> is required unless --self-test or --help is passed.");
    process.exit(2);
  }
  if (positionals.length > 1) {
    console.error(`Error: unexpected extra positional argument '${positionals[1]}'.`);
    process.exit(2);
  }

  const assertNotFlagValue = (val, flagName) => {
    const trimmed = String(val ?? "").trim();
    if (!trimmed || trimmed.startsWith("--") || trimmed === "-h") {
      console.error(`Error: invalid value '${val}' for ${flagName}.`);
      process.exit(2);
    }
  };
  assertNotFlagValue(positionals[0], "<snapshot.json>");
  if (values.brand !== undefined) assertNotFlagValue(values.brand, "--brand");
  if (values.out !== undefined) assertNotFlagValue(values.out, "--out");

  const snapPath = resolve(positionals[0]);
  let snapLst = null;
  try {
    snapLst = lstatSync(snapPath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      console.error(`Error: Snapshot JSON file not found: ${snapPath}`);
      process.exit(2);
    }
    throw err;
  }
  if (snapLst.isSymbolicLink() && !existsSync(snapPath)) {
    console.error(`Error: Snapshot JSON file is a broken symlink: ${snapPath}`);
    process.exit(2);
  }
  const snapSt = statSync(snapPath);
  if (!snapSt.isFile()) {
    console.error(`Error: Snapshot path is not a regular file: ${snapPath}`);
    process.exit(2);
  }
  if (snapSt.size > 50_000_000) {
    console.error(`Error: Snapshot JSON exceeds 50 MB limit (${snapSt.size} bytes): ${snapPath}`);
    process.exit(2);
  }
  const snapRootDir = findGitRoot(dirname(snapPath)) || dirname(snapPath);
  if (values.out) {
    try {
      assertWritableOutputFile(values.out, "--out", { rootDir: snapRootDir });
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(2);
    }
  }

  let snap;
  try {
    snap = JSON.parse(readFileSync(snapPath, "utf8"));
  } catch (err) {
    console.error(`Error: Invalid JSON in ${snapPath}: ${safeErr(err)}`);
    process.exit(2);
  }
  if (!snap || typeof snap !== "object" || Array.isArray(snap)) {
    console.error(`Error: Invalid snapshot JSON in ${snapPath}: expected a JSON object.`);
    process.exit(2);
  }

  const grayOnColor = evaluateGrayOnColor(snap.graySamples || snap.textSamples || snap.colors || []);
  const concentricRadius = evaluateConcentricRadius(snap.concentricPairs || snap.radiusPairs || []);
  const controlRhythm = evaluateSiblingControlRhythm(snap.controlRows || snap.rows || []);
  const typographyCraft = evaluateTypographyCraft(snap);
  const aiSlop = scoreAiSlop(snap);
  const multiPageConsistency = Array.isArray(snap.routeSnapshots) ? evaluateMultiPageConsistency(snap.routeSnapshots) : null;
  let brandDrift = null;
  if (values.brand) {
    try {
      brandDrift = evaluateBrandAgainstDesignMd(snap, values.brand);
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(2);
    }
  }

  const findings = [
    ...grayOnColor.findings,
    ...concentricRadius.findings,
    ...controlRhythm.findings,
    ...typographyCraft.findings,
    ...aiSlop.findings,
    ...(multiPageConsistency ? multiPageConsistency.findings : []),
    ...(brandDrift ? brandDrift.findings : []),
  ];
  const floorFail = findings.some((f) => f.tier === "floor");
  const report = {
    schema: "dsaf-craft-slop/1",
    version: CRAFT_SLOP_VERSION,
    passed: !floorFail,
    grayOnColor,
    concentricRadius,
    controlRhythm,
    typographyCraft,
    aiSlop,
    multiPageConsistency,
    brandDrift,
    findings,
  };

  const outStr = values.json
    ? JSON.stringify(report, null, 2) + "\n"
    : `DSAF Craft & Slop (v${CRAFT_SLOP_VERSION}): ${report.passed ? "PASS" : "FAIL"} | craftFindings=${typographyCraft.counts.total} slopScore=${aiSlop.slopScore} (${aiSlop.grade})${brandDrift ? ` brand=${brandDrift.passed ? "PASS" : "FAIL"} (${brandDrift.brandScore})` : ""}\n`;

  if (values.out) {
    try {
      writeValidatedOutputFile(values.out, outStr, { label: "--out", rootDir: snapRootDir });
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(errorExitCode(err));
    }
  }
  process.stdout.write(outStr);
  process.exit(report.passed ? 0 : 1);
}

if (isDirectCliEntry(import.meta.url)) main();
