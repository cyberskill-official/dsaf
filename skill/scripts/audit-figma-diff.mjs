#!/usr/bin/env node
/**
 * DSAF — Automated 4-Vertex Figma MCP / Code Connect / DESIGN.md Triangulation CLI.
 * Compares Designed (Figma variable JSON + optional Code Connect *.figma.* files)
 * against Defined (W3C DTCG tokens / CSS variables / audit-tokens JSON) and optional
 * Shipped runtime summary (`audit-runtime --json`). Zero external dependencies.
 */

import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { assertWritableOutputFile, errorExitCode, findGitRoot, isDirectCliEntry, writeValidatedOutputFile } from "./ci-report.mjs";
import { computeJsOuterStringSpans, maskCssQuotedStringsPreservingLines, quotedEscLen, splitTopLevelCommas, stripCommentsPreservingLines } from "./lib/source-lexer.mjs";
import { hasDesignTokenEvidence } from "./recon.mjs";
import { decodeSourceBytes } from "./dsaf-hook.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { cloneSafeDtcgValue, colorSpaceInSrgbGamutToRgba, evalCssNumericExpr, findBalancedCssParenEndSkippingComments, fontWeightNumber, hwbToSrgb, labToSrgb, parseCssColorToRgba, parseCssColorToSpaceColor, resolveDtcgExtends, splitCssTopLevel, splitCssTopLevelSpaces, stripCssComments, wideColorInSrgbGamutToRgba } from "./audit-tokens.mjs";
import { parseDesignMd, readDesignMdBounded, walkTokenNodes } from "./audit-design-md.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { deterministicNowIso, slashPath } from "./lib/fs-safe.mjs";
import { defaultExclusions, inventoryExclusions } from "./lib/default-exclusions.mjs";

const DANGEROUS_OBJ_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_TOKEN_DEPTH = 64;
const MAX_MODE_SYNTH = 100_000;
const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

function stripBom(str) {
  return String(str || "").replace(/^\uFEFF/, "");
}

function parseJsonText(rawText) {
  return JSON.parse(stripBom(rawText));
}

function readDecodedText(filePath) {
  const decoded = decodeSourceBytes(readFileSync(filePath));
  return typeof decoded === "string" ? stripBom(decoded) : null;
}

function readRegularJsonFile(filePath, label, maxBytes = 10_000_000, { allowSymlink = false } = {}) {
  const abs = resolve(filePath);
  let lst;
  try {
    lst = allowSymlink ? statSync(abs) : lstatSync(abs);
  } catch {
    throw new Error(`${label} file not found: ${abs}`);
  }
  if ((!allowSymlink && lst.isSymbolicLink()) || !lst.isFile()) {
    throw new Error(`Refusing symlink or non-regular ${label} file: ${abs}`);
  }
  if (lst.size > maxBytes) {
    throw new Error(`${label} file exceeds ${Math.round(maxBytes / 1_000_000)} MB limit (${lst.size} bytes): ${abs}`);
  }
  const txt = readDecodedText(abs);
  if (txt === null) {
    throw new Error(`Invalid or binary ${label} file: ${abs}`);
  }
  return parseJsonText(txt);
}

function normalizeKey(rawKey) {
  return String(rawKey || "")
    .trim()
    .replace(/^--+/, "")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1.$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1.$2")
    .replace(/[/_\\\s]+/g, ".")
    .replace(/(^|\.)@+/g, "$1")
    .replace(/\.+/g, ".")
    .replace(/^\.|\.$/g, "")
    .toLowerCase();
}

function canonKey(key) {
  return String(key || "").replaceAll("-", ".");
}

function stripPrimitivesSegment(key) {
  return String(key || "")
    .replace(/(?:^|[._-])primitives(?=[._-]|$)/gi, "")
    .replace(/([._-])\1+/g, "$1")
    .replace(/^[._-]+|[._-]+$/g, "");
}

function normalizeCssNumberString(str) {
  return String(str)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s*,\s*/g, ", ")
    .replace(/(^|[\s,(])-?\.(\d+)/g, (full, pre, dec) => `${pre}${full.includes("-") ? "-" : ""}0.${dec}`);
}

function formatRgbaHexOrStr(rgba) {
  if (!rgba) return null;
  const [r, g, b, a] = rgba;
  const alpha = typeof a === "number" && Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : 1;
  const roundedA = Number(alpha.toFixed(4));
  if (Math.abs(roundedA - 1) > 1e-6) {
    return normalizeCssNumberString(`rgba(${r}, ${g}, ${b}, ${roundedA})`);
  }
  const toHex = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

const CSS_COLOR_FN_SPACES = new Set(["display-p3", "display-p3-linear", "srgb-linear", "a98-rgb", "prophoto-rgb", "rec2020", "xyz", "xyz-d50", "xyz-d65"]);

function formatSpaceColorNormalized(sp) {
  if (!sp) return null;
  const alpha = Number.isNaN(sp.alpha) ? 0 : Math.max(0, Math.min(1, sp.alpha));
  const c0 = Number.isNaN(sp.comps[0]) ? 0 : sp.comps[0];
  const c1 = Number.isNaN(sp.comps[1]) ? 0 : sp.comps[1];
  const c2 = Number.isNaN(sp.comps[2]) ? 0 : sp.comps[2];
  const rawCs = String(sp.cs || "").toLowerCase();
  const cs = rawCs === "xyz" ? "xyz-d65" : rawCs;
  const fmtFull = (n) => {
    const v = Number.isFinite(n) ? (Object.is(n, -0) ? 0 : n) : 0;
    return String(v);
  };
  const fmtNum = (n) => {
    const v = Number(n.toFixed(4));
    return String(Object.is(v, -0) ? 0 : v);
  };
  const roundedA = Number(alpha.toFixed(4));
  const aSuf = Math.abs(roundedA - 1) <= 1e-6 ? "" : ` / ${roundedA}`;
  if (cs === "oklch" || cs === "oklab") {
    const normOk = okColorFuncToHex(`${cs}(${fmtFull(c0)} ${fmtFull(c1)} ${fmtFull(c2)}${aSuf})`);
    if (normOk) return normOk;
  } else if (cs === "lab" || cs === "lch" || cs === "hwb") {
    const normLab = labLchHwbFuncToNormalized(`${cs}(${fmtFull(c0)} ${fmtFull(c1)} ${fmtFull(c2)}${aSuf})`);
    if (normLab) return normLab;
  } else if (CSS_COLOR_FN_SPACES.has(cs)) {
    const inGamut = colorSpaceInSrgbGamutToRgba(cs, c0, c1, c2, alpha);
    if (inGamut) return formatRgbaHexOrStr(inGamut);
    return normalizeCssNumberString(`color(${cs} ${fmtNum(c0)} ${fmtNum(c1)} ${fmtNum(c2)}${aSuf})`);
  } else if (cs === "srgb") {
    if ([c0, c1, c2].every((n) => n >= -1e-6 && n <= 1 + 1e-6)) {
      return formatRgbaHexOrStr([
        Math.round(Math.max(0, Math.min(1, c0)) * 255),
        Math.round(Math.max(0, Math.min(1, c1)) * 255),
        Math.round(Math.max(0, Math.min(1, c2)) * 255),
        alpha,
      ]);
    }
    return normalizeCssNumberString(`color(srgb ${fmtNum(c0)} ${fmtNum(c1)} ${fmtNum(c2)}${aSuf})`);
  }
  return null;
}

function cssColorFnToNormalized(s, mode = null) {
  const raw = String(s || "").trim();
  const outer = /^color\s*\(/i.test(raw) ? parseOuterCssFunction(raw) : null;
  if (outer?.fn === "color") {
    if (/^from\s+/i.test(outer.body)) {
      const sp = parseCssColorToSpaceColor(raw, mode);
      return sp ? formatSpaceColorNormalized(sp) : null;
    }
    const slashParts = splitCssTopLevel(outer.body, "/");
    if (slashParts.length <= 2) {
      const mainToks = splitCssTopLevelSpaces(slashParts[0]);
      if (mainToks.length >= 2) {
        const rawCs = mainToks[0].toLowerCase();
        const cs = rawCs === "xyz" ? "xyz-d65" : rawCs;
        let alphaNum = 1;
        let alphaValid = true;
        if (slashParts.length === 2) {
          const rawA = slashParts[1].trim();
          const aVal = /^none$/i.test(rawA) ? 0 : evalCssNumericExpr(rawA, 1, "scalar");
          if (aVal !== null && Number.isFinite(aVal)) {
            alphaNum = Math.max(0, Math.min(1, aVal));
          } else {
            alphaValid = false;
          }
        }
        if ((cs === "srgb" || CSS_COLOR_FN_SPACES.has(cs)) && mainToks.length === 4 && alphaValid) {
          const compNums = mainToks.slice(1).map((tok) => {
            if (/^none$/i.test(tok)) return 0;
            const v = evalCssNumericExpr(tok, 1, "scalar");
            return v !== null && Number.isFinite(v) ? v : NaN;
          });
          if (compNums.every(Number.isFinite)) {
            if (cs === "srgb") {
              if (compNums.every((n) => n >= -1e-6 && n <= 1 + 1e-6)) {
                return formatRgbaHexOrStr([
                  Math.round(Math.max(0, Math.min(1, compNums[0])) * 255),
                  Math.round(Math.max(0, Math.min(1, compNums[1])) * 255),
                  Math.round(Math.max(0, Math.min(1, compNums[2])) * 255),
                  alphaNum,
                ]);
              }
            } else {
              const inGamut = colorSpaceInSrgbGamutToRgba(cs, compNums[0], compNums[1], compNums[2], alphaNum);
              if (inGamut) return formatRgbaHexOrStr(inGamut);
            }
          }
        }
        const fmtNumTok = (tok) => {
          if (/^none$/i.test(tok)) return "0";
          const v = evalCssNumericExpr(tok, 1, "scalar");
          if (v === null || !Number.isFinite(v)) return tok;
          const rounded = Number(v.toFixed(4));
          return String(Object.is(rounded, -0) ? 0 : rounded);
        };
        const mainPart = mainToks.slice(1).map(fmtNumTok).join(" ");
        if (slashParts.length === 2 && alphaValid) {
          const roundedA = Number(alphaNum.toFixed(4));
          const suffix = Math.abs(roundedA - 1) <= 1e-6 ? "" : ` / ${roundedA}`;
          return normalizeCssNumberString(`color(${cs} ${mainPart}${suffix})`);
        }
        return normalizeCssNumberString(`color(${cs} ${mainPart})`);
      }
    }
  }
  if (/^(?:hwb|lab|lch)\s*\(/i.test(raw)) {
    return labLchHwbFuncToNormalized(raw, mode);
  }
  return null;
}

function labLchHwbFuncToNormalized(s, mode = null) {
  const raw = String(s || "").trim();
  const outer = /^(?:hwb|lab|lch)\s*\(/i.test(raw) ? parseOuterCssFunction(raw) : null;
  if (!outer || !/^(?:hwb|lab|lch)$/.test(outer.fn)) return null;
  if (/^from\s+/i.test(outer.body)) {
    const sp = parseCssColorToSpaceColor(raw, mode);
    return sp ? formatSpaceColorNormalized(sp) : null;
  }
  const kind = outer.fn;
  const slashParts = splitCssTopLevel(outer.body, "/");
  if (slashParts.length > 2) return null;
  const mainToks = splitCssTopLevelSpaces(slashParts[0]);
  if (mainToks.length !== 3) return null;
  const evalScalar = (tok, pctScale) => {
    const t = String(tok || "").trim();
    if (!t) return null;
    if (/^none$/i.test(t)) return 0;
    const v = evalCssNumericExpr(t, pctScale, "scalar");
    return v !== null && Number.isFinite(v) ? v : null;
  };
  let clampedA = null;
  if (slashParts.length === 2) {
    const aParsed = evalScalar(slashParts[1], 1);
    if (aParsed === null) return null;
    clampedA = Math.max(0, Math.min(1, aParsed));
  }
  const effAlpha = clampedA === null ? 1 : clampedA;
  const fmtNum = (n) => {
    const v = Number(n.toFixed(4));
    return String(Object.is(v, -0) ? 0 : v);
  };
  const roundedA = clampedA !== null ? Number(clampedA.toFixed(4)) : null;
  const alphaSuffix = roundedA !== null && Math.abs(roundedA - 1) > 1e-6 ? ` / ${roundedA}` : "";
  const parseAngle = (tok) => {
    const hRaw = String(tok || "").trim().toLowerCase();
    if (hRaw === "none") return 0;
    if (/%/.test(hRaw)) return null;
    const hParsed = evalCssNumericExpr(hRaw, null, "angle");
    if (hParsed === null || !Number.isFinite(hParsed)) return null;
    const hMod = ((hParsed % 360) + 360) % 360;
    return Math.abs(hMod - 360) < 1e-6 ? 0 : hMod;
  };
  if (kind === "lab") {
    const rawL = evalScalar(mainToks[0], 100);
    const a = evalScalar(mainToks[1], 125);
    const b = evalScalar(mainToks[2], 125);
    if (rawL === null || a === null || b === null) return null;
    const L = Math.max(0, Math.min(100, rawL));
    const inGamut = wideColorInSrgbGamutToRgba("lab", L, a, b, effAlpha);
    if (inGamut) return formatRgbaHexOrStr(inGamut);
    return `lab(${fmtNum(L)} ${fmtNum(a)} ${fmtNum(b)}${alphaSuffix})`;
  }
  if (kind === "lch") {
    const rawL = evalScalar(mainToks[0], 100);
    const rawC = evalScalar(mainToks[1], 150);
    const normH = parseAngle(mainToks[2]);
    if (rawL === null || rawC === null || normH === null) return null;
    const L = Math.max(0, Math.min(100, rawL));
    const cPos = Math.max(0, rawC);
    const inGamut = wideColorInSrgbGamutToRgba("lch", L, cPos, normH, effAlpha);
    if (inGamut) return formatRgbaHexOrStr(inGamut);
    return `lch(${fmtNum(L)} ${fmtNum(cPos)} ${fmtNum(normH)}${alphaSuffix})`;
  }
  const normH = parseAngle(mainToks[0]);
  const w = evalScalar(mainToks[1], 100);
  const b = evalScalar(mainToks[2], 100);
  if (normH === null || w === null || b === null) return null;
  const inGamut = wideColorInSrgbGamutToRgba("hwb", normH, w, b, effAlpha);
  if (inGamut) return formatRgbaHexOrStr(inGamut);
  return `hwb(${fmtNum(normH)} ${fmtNum(w)} ${fmtNum(b)}${alphaSuffix})`;
}

function rgbFuncToHex(s, mode = null) {
  if (!/^rgba?\(/i.test(String(s || "").trim())) return null;
  return formatRgbaHexOrStr(parseCssColorToRgba(s, mode));
}

function hslFuncToHex(s, mode = null) {
  if (!/^hsla?\(/i.test(String(s || "").trim())) return null;
  return formatRgbaHexOrStr(parseCssColorToRgba(s, mode));
}

function okColorFuncToHex(s, mode = null) {
  const raw = String(s || "").trim();
  const outer = /^(?:oklab|oklch)\s*\(/i.test(raw) ? parseOuterCssFunction(raw) : null;
  if (!outer || (outer.fn !== "oklab" && outer.fn !== "oklch")) return null;
  if (/^from\s+/i.test(outer.body)) {
    const sp = parseCssColorToSpaceColor(raw, mode);
    return sp ? formatSpaceColorNormalized(sp) : null;
  }
  const kind = outer.fn;
  const slashParts = splitCssTopLevel(outer.body, "/");
  if (slashParts.length > 2) return null;
  const commaParts = splitCssTopLevel(slashParts[0], ",");
  let mainToks = commaParts.length > 1 ? commaParts : splitCssTopLevelSpaces(slashParts[0]);
  let alphaTok = slashParts.length === 2 ? slashParts[1].trim() : null;
  if (alphaTok === null && commaParts.length === 4) {
    alphaTok = commaParts[3];
    mainToks = commaParts.slice(0, 3);
  }
  if (mainToks.length !== 3) return null;
  const evalScalar = (tok, pctScale) => {
    const t = String(tok || "").trim();
    if (!t) return null;
    if (/^none$/i.test(t)) return 0;
    const v = evalCssNumericExpr(t, pctScale, "scalar");
    return v !== null && Number.isFinite(v) ? v : null;
  };
  let clampedA = null;
  if (alphaTok !== null) {
    const aParsed = evalScalar(alphaTok, 1);
    if (aParsed === null) return null;
    clampedA = Math.max(0, Math.min(1, aParsed));
  }
  const rawL = evalScalar(mainToks[0], 1);
  if (rawL === null) return null;
  const L = Math.max(0, Math.min(1, rawL));
  let a = 0;
  let b = 0;
  let cPos = 0;
  let hDeg = 0;
  if (kind === "oklab") {
    const pa = evalScalar(mainToks[1], 0.4);
    const pb = evalScalar(mainToks[2], 0.4);
    if (pa === null || pb === null) return null;
    a = pa;
    b = pb;
  } else {
    const C = evalScalar(mainToks[1], 0.4);
    if (C === null) return null;
    cPos = Math.max(0, C);
    const hRaw = String(mainToks[2] || "").trim().toLowerCase();
    if (hRaw !== "none") {
      if (/%/.test(hRaw)) return null;
      const hParsed = evalCssNumericExpr(hRaw, null, "angle");
      if (hParsed === null || !Number.isFinite(hParsed)) return null;
      hDeg = hParsed;
    }
    const hRad = (hDeg * Math.PI) / 180;
    a = cPos * Math.cos(hRad);
    b = cPos * Math.sin(hRad);
  }
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_;
  const mc = m_ * m_ * m_;
  const sc = s_ * s_ * s_;
  const lr = 4.0767416621 * l - 3.3077115913 * mc + 0.2309699292 * sc;
  const lg = -1.2684380046 * l + 2.6097574011 * mc - 0.3413193965 * sc;
  const lb = -0.0041960863 * l - 0.7034186147 * mc + 1.7076147010 * sc;
  if (lr < -0.005 || lr > 1.005 || lg < -0.005 || lg > 1.005 || lb < -0.005 || lb > 1.005) {
    const fmtNum = (n) => {
      const v = Number(n.toFixed(4));
      return String(Object.is(v, -0) ? 0 : v);
    };
    const roundedA = clampedA !== null ? Number(clampedA.toFixed(4)) : null;
    const alphaSuffix = roundedA !== null && Math.abs(roundedA - 1) > 1e-6 ? ` / ${roundedA}` : "";
    if (kind === "oklch") {
      const hMod = ((hDeg % 360) + 360) % 360;
      const normH = Math.abs(hMod - 360) < 1e-6 ? 0 : hMod;
      return `oklch(${fmtNum(L)} ${fmtNum(cPos)} ${fmtNum(normH)}${alphaSuffix})`;
    }
    return `oklab(${fmtNum(L)} ${fmtNum(a)} ${fmtNum(b)}${alphaSuffix})`;
  }
  const toSrgb = (lin) => {
    const c = Math.max(0, Math.min(1, lin));
    const enc = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    return Math.max(0, Math.min(255, Math.round(enc * 255)));
  };
  const [r, g, bCh] = [toSrgb(lr), toSrgb(lg), toSrgb(lb)];
  const roundedOutA = clampedA !== null ? Number(clampedA.toFixed(4)) : null;
  if (roundedOutA !== null && Math.abs(roundedOutA - 1) > 1e-6) {
    return normalizeCssNumberString(`rgba(${r}, ${g}, ${bCh}, ${roundedOutA})`);
  }
  const toHex = (n) => n.toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(bCh)}`;
}

function isBorderTokenObj(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  if (
    !Object.prototype.hasOwnProperty.call(v, "color") ||
    !Object.prototype.hasOwnProperty.call(v, "width") ||
    !Object.prototype.hasOwnProperty.call(v, "style") ||
    typeof v.style !== "string"
  ) {
    return false;
  }
  const allowed = new Set(["color", "width", "style", "type", "description", "extensions"]);
  return Object.keys(v).every((k) => k.startsWith("$") || allowed.has(k));
}

function isTransitionTokenObj(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  if (
    !Object.prototype.hasOwnProperty.call(v, "duration") ||
    !Object.prototype.hasOwnProperty.call(v, "timingFunction")
  ) {
    return false;
  }
  const allowed = new Set(["duration", "delay", "timingFunction", "type", "description", "extensions"]);
  return Object.keys(v).every((k) => k.startsWith("$") || allowed.has(k));
}

function isShadowTokenObj(v) {
  return Boolean(
    v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      Object.prototype.hasOwnProperty.call(v, "offsetX") &&
      Object.prototype.hasOwnProperty.call(v, "offsetY") &&
      Object.prototype.hasOwnProperty.call(v, "color")
  );
}

function splitShadowTokens(layer) {
  return splitCssTopLevelSpaces(layer);
}

function isRecognizedShadowColorToken(tok) {
  const s = String(tok || "").trim();
  if (
    /^(?:#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\(|var\(--|currentcolor$)/i.test(
      s
    )
  ) {
    return true;
  }
  return Boolean(parseCssColorToRgba(s));
}

function looksLikeShadow(str) {
  const layers = splitCssTopLevel(String(str || "")).map((l) => l.trim()).filter(Boolean);
  if (layers.length === 0) return false;
  for (const layer of layers) {
    const parts = splitShadowTokens(layer);
    let insetCount = 0;
    let lengthCount = 0;
    let colorCount = 0;
    for (const rawTok of parts) {
      const tok = rawTok.trim();
      if (!tok) continue;
      if (/^inset$/i.test(tok)) {
        insetCount++;
        if (insetCount > 1) return false;
      } else if (/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em)?$/i.test(tok)) {
        lengthCount++;
      } else if (isRecognizedShadowColorToken(tok)) {
        colorCount++;
      } else {
        return false;
      }
    }
    if (lengthCount < 2 || lengthCount > 4 || colorCount !== 1) return false;
  }
  return true;
}

function normalizeShadowLayer(layer, mode = null) {
  const parts = splitShadowTokens(layer);

  let isInset = false;
  const lengths = [];
  const colors = [];
  for (const rawTok of parts) {
    const tok = rawTok.trim();
    if (!tok) continue;
    if (/^inset$/i.test(tok)) {
      isInset = true;
    } else if (/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em)?$/i.test(tok)) {
      const zero = /^0(?:\.0+)?(?:px|rem|em)?$/i.test(tok);
      lengths.push(zero ? "0" : normalizeCssNumberString(tok));
    } else {
      const conv = normalizeValue(tok, mode);
      colors.push(typeof conv === "string" ? conv : normalizeCssNumberString(tok));
    }
  }
  if (lengths.length === 2) lengths.push("0");
  if (lengths.length >= 4 && lengths[3] === "0") lengths.splice(3, 1);
  const ordered = [];
  if (isInset) ordered.push("inset");
  ordered.push(...lengths, ...colors);
  return ordered.join(" ");
}

function normalizeShadowString(s, mode = null) {
  return splitCssTopLevel(String(s || ""))
    .map((layer) => normalizeShadowLayer(layer, mode))
    .filter(Boolean)
    .join(", ");
}

function parseOuterCssFunction(str) {
  const s = String(str || "").trim();
  const m = /^([a-z-]+)\s*\(/i.exec(s);
  if (!m) return null;
  const openIdx = s.indexOf("(");
  const closeIdx = findBalancedCssParenEndSkippingComments(s, openIdx);
  if (closeIdx !== s.length - 1) return null;
  return { fn: m[1].toLowerCase(), body: s.slice(openIdx + 1, closeIdx).trim() };
}

function isFigmaRgbaColorObj(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const keys = Object.keys(obj);
  if (keys.length < 3 || keys.length > 4) return false;
  if (!keys.every((k) => k === "r" || k === "g" || k === "b" || k === "a")) return false;
  if (typeof obj.r !== "number" || !Number.isFinite(obj.r)) return false;
  if (typeof obj.g !== "number" || !Number.isFinite(obj.g)) return false;
  if (typeof obj.b !== "number" || !Number.isFinite(obj.b)) return false;
  if (obj.a !== undefined && (typeof obj.a !== "number" || !Number.isFinite(obj.a))) return false;
  return true;
}

function normalizeValue(val, mode = null, recDepth = 0) {
  if (val == null) return null;
  if (recDepth > 64) return typeof val === "string" ? val : null;
  if (Array.isArray(val)) {
    if (val.length === 4 && val.every((n) => typeof n === "number" && Number.isFinite(n))) {
      return `cubic-bezier(${val.map((n) => String(Number(n.toFixed(4)))).join(", ")})`;
    }
    const isShadowArrayItem = (item) =>
      isShadowTokenObj(item) || (typeof item === "string" && looksLikeShadow(item));
    if (val.length > 0 && val.every(isShadowArrayItem)) {
      return val
        .map((item) => {
          if (typeof item === "string") {
            const norm = normalizeValue(item, mode, recDepth + 1) ?? item;
            return normalizeShadowString(norm, mode);
          }
          return normalizeValue(item, mode, recDepth + 1);
        })
        .filter(Boolean)
        .join(", ");
    }
    if (val.length > 0 && val.every((x) => typeof x === "string" && x.trim().length > 0)) {
      return normalizeCssNumberString(
        val
          .map((s) => {
            const t = s.trim();
            const unq =
              /^"(?:\\.|[^"\\])+"$/.test(t) || /^'(?:\\.|[^'\\])+'$/.test(t)
                ? t.slice(1, -1).trim()
                : t;
            return /\s/.test(unq) ? `"${unq}"` : unq;
          })
          .join(", ")
      );
    }
    return JSON.stringify(
      val.map((item) => (typeof item === "number" && Number.isFinite(item) ? (Object.is(item, -0) ? 0 : item) : normalizeValue(item, mode, recDepth + 1)))
    );
  }
  if (typeof val === "object") {
    if (Array.isArray(val.components) && val.components.length >= 3) {
      const rawCs = String(val.colorSpace || "srgb").toLowerCase();
      const cs = rawCs === "xyz" ? "xyz-d65" : rawCs;
      if (cs !== "srgb") {
        const rawAlpha =
          typeof val.alpha === "string" && /^none$/i.test(val.alpha.trim())
            ? 0
            : typeof val.alpha === "number" && Number.isFinite(val.alpha)
            ? Math.max(0, Math.min(1, val.alpha))
            : 1;
        const roundedObjA = Number(rawAlpha.toFixed(4));
        const hasVisibleAlpha = Math.abs(roundedObjA - 1) > 1e-6;
        const a = hasVisibleAlpha ? ` / ${roundedObjA}` : "";
        const fmtComp = (c) => {
          if (typeof c === "string" && /^none$/i.test(c.trim())) return 0;
          if (typeof c === "number" && Number.isFinite(c)) {
            const r = Number(c.toFixed(4));
            return Object.is(r, -0) ? 0 : r;
          }
          return c;
        };
        const body = `${val.components.map(fmtComp).join(" ")}${a}`;
        const formatted = normalizeCssNumberString(CSS_COLOR_FN_SPACES.has(cs) ? `color(${cs} ${body})` : `${cs}(${body})`);
        if (cs === "oklch" || cs === "oklab") {
          const okHex = okColorFuncToHex(formatted);
          if (okHex) return okHex;
        }
        const isNoneComp = (c) => typeof c === "string" && /^none$/i.test(c.trim());
        if (cs === "hsl" || cs === "hsla") {
          const c0 = isNoneComp(val.components[0]) ? 0 : val.components[0];
          const c1 = isNoneComp(val.components[1]) ? 0 : val.components[1];
          const c2 = isNoneComp(val.components[2]) ? 0 : val.components[2];
          if ([c0, c1, c2].every((n) => typeof n === "number" && Number.isFinite(n))) {
            const hslHex = hslFuncToHex(normalizeCssNumberString(`hsl(${c0} ${c1}% ${c2}%${a})`));
            if (hslHex) return hslHex;
          }
        }
        const objA = hasVisibleAlpha ? roundedObjA : 1;
        const nNums = val.components.slice(0, 3).map((c) => (isNoneComp(c) ? 0 : c));
        if (nNums.every((n) => typeof n === "number" && Number.isFinite(n))) {
          if (CSS_COLOR_FN_SPACES.has(cs)) {
            const inGamut = colorSpaceInSrgbGamutToRgba(cs, nNums[0], nNums[1], nNums[2], objA);
            if (inGamut) return formatRgbaHexOrStr(inGamut);
          }
          if (cs === "hwb" || cs === "lab" || cs === "lch") {
            const normLabLchHwb = labLchHwbFuncToNormalized(formatted);
            if (normLabLchHwb) return normLabLchHwb;
          }
        }
        return formatted;
      }
      const nums = val.components.slice(0, 3).map((c) => (typeof c === "string" && /^none$/i.test(c.trim()) ? 0 : c));
      if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) {
        return `${cs}(${val.components.join(", ")})`;
      }
      const alpha =
        typeof val.alpha === "string" && /^none$/i.test(val.alpha.trim())
          ? 0
          : typeof val.alpha === "number" && Number.isFinite(val.alpha)
          ? Math.max(0, Math.min(1, val.alpha))
          : 1;
      const roundedAlpha = Number(alpha.toFixed(4));
      const isLegacy255 =
        nums.every((n) => n >= 0 && n <= 255) &&
        (nums.some((n) => n > 2) || (nums.every((n) => Number.isInteger(n)) && nums.some((n) => n > 1)));
      if (!isLegacy255 && nums.some((n) => n < -1e-6 || n > 1 + 1e-6)) {
        const fmtComp = (n) => {
          const r = Number(n.toFixed(4));
          return Object.is(r, -0) ? 0 : r;
        };
        const aSuf = Math.abs(roundedAlpha - 1) <= 1e-6 ? "" : ` / ${roundedAlpha}`;
        return normalizeCssNumberString(`color(srgb ${nums.map(fmtComp).join(" ")}${aSuf})`);
      }
      const scale = isLegacy255 ? 1 : 255;
      const toChan = (n) => Math.max(0, Math.min(255, Math.round(n * scale)));
      const [r, g, b] = [toChan(nums[0]), toChan(nums[1]), toChan(nums[2])];
      if (Math.abs(roundedAlpha - 1) > 1e-6) {
        return normalizeCssNumberString(`rgba(${r}, ${g}, ${b}, ${roundedAlpha})`);
      }
      const toHex = (n) => n.toString(16).padStart(2, "0");
      return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
    }
    if (isFigmaRgbaColorObj(val)) {
      const nums = [val.r, val.g, val.b];
      const isLegacy255 =
        nums.every((n) => n >= 0 && n <= 255) &&
        (nums.some((n) => n > 2) || (nums.every((n) => Number.isInteger(n)) && nums.some((n) => n > 1)));
      const scale = isLegacy255 ? 1 : 255;
      const toChan = (n) => Math.max(0, Math.min(255, Math.round(n * scale)));
      const [r, g, b] = [toChan(val.r), toChan(val.g), toChan(val.b)];
      const alpha = val.a !== undefined ? Math.max(0, Math.min(1, val.a)) : 1;
      const roundedAlpha = Number(alpha.toFixed(4));
      if (Math.abs(roundedAlpha - 1) > 1e-6) {
        return normalizeCssNumberString(`rgba(${r}, ${g}, ${b}, ${roundedAlpha})`);
      }
      const toHex = (n) => n.toString(16).padStart(2, "0");
      return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
    }
    if (Object.prototype.hasOwnProperty.call(val, "value") && typeof val.unit === "string") {
      return normalizeCssNumberString(`${val.value}${val.unit}`);
    }
    if (isShadowTokenObj(val)) {
      const parts = [];
      if (val.inset) parts.push("inset");
      parts.push(normalizeValue(val.offsetX, mode, recDepth + 1) ?? "0");
      parts.push(normalizeValue(val.offsetY, mode, recDepth + 1) ?? "0");
      parts.push(val.blur != null ? normalizeValue(val.blur, mode, recDepth + 1) ?? "0" : "0");
      if (val.spread != null) {
        const spreadNorm = normalizeShadowString(normalizeValue(val.spread, mode, recDepth + 1), mode);
        if (spreadNorm && spreadNorm !== "0") parts.push(spreadNorm);
      }
      parts.push(normalizeValue(val.color, mode, recDepth + 1) ?? "#000000");
      return normalizeShadowString(normalizeCssNumberString(parts.filter(Boolean).join(" ")), mode);
    }
    if (isBorderTokenObj(val)) {
      const w = normalizeValue(val.width, mode, recDepth + 1) ?? "0px";
      const st = String(val.style || "").trim().toLowerCase();
      const col = normalizeValue(val.color, mode, recDepth + 1) ?? "#000000";
      return normalizeCssNumberString(`${w} ${st} ${col}`);
    }
    if (isTransitionTokenObj(val)) {
      const dur = normalizeValue(val.duration, mode, recDepth + 1) ?? "0ms";
      const tf = normalizeValue(val.timingFunction, mode, recDepth + 1) ?? "ease";
      const rawDelay = val.delay != null ? normalizeValue(val.delay, mode, recDepth + 1) : null;
      const delayMs = rawDelay !== null ? parseDurationMs(rawDelay) : 0;
      const parts = [dur, tf];
      if (rawDelay !== null && (delayMs === null || Math.abs(delayMs) > 1e-6)) {
        parts.push(rawDelay);
      }
      return normalizeCssNumberString(parts.filter(Boolean).join(" "));
    }
    const sorted = Object.create(null);
    for (const k of Object.keys(val).sort()) {
      const sub = val[k];
      const isFontWeightKey = /^(?:font-?weight|weight)$/i.test(k);
      sorted[k] =
        typeof sub === "number" && Number.isFinite(sub)
          ? Object.is(sub, -0)
            ? 0
            : sub
          : isFontWeightKey && typeof sub === "string"
          ? normalizeWeightOrFont(sub)
          : normalizeValue(sub, mode, recDepth + 1);
    }
    return JSON.stringify(sorted);
  }
  const rawValStr = String(val);
  let s = normalizeCssNumberString(rawValStr.includes("/*") ? stripCssComments(rawValStr) : rawValStr);
  if ((mode === "light" || mode === "dark") && /\blight-dark\s*\(/i.test(s)) {
    s = normalizeCssNumberString(resolveEmbeddedLightDark(s, mode, recDepth + 1));
  }
  const lowerKw = s.toLowerCase();
  if (lowerKw === "transparent") return "rgba(0, 0, 0, 0)";
  if (/^[a-z]+$/i.test(lowerKw)) {
    const namedRgba = parseCssColorToRgba(lowerKw, mode);
    if (namedRgba) return formatRgbaHexOrStr(namedRgba);
  }
  const outerFn = /^light-dark\s*\(/i.test(s) ? parseOuterCssFunction(s) : null;
  if (outerFn?.fn === "light-dark") {
    const args = splitCssTopLevel(outerFn.body);
    if (args.length === 2) {
      if (mode === "light" || mode === "dark") {
        return normalizeValue(mode === "dark" ? args[1] : args[0], mode, recDepth + 1);
      }
      const normL = normalizeValue(args[0], "light", recDepth + 1) ?? args[0].trim();
      const normD = normalizeValue(args[1], "dark", recDepth + 1) ?? args[1].trim();
      return normalizeCssNumberString(`light-dark(${normL}, ${normD})`);
    }
  }
  if (/^color-mix\s*\(/i.test(s)) {
    if (mode !== "light" && mode !== "dark" && /\blight-dark\s*\(/i.test(s)) {
      const normL = normalizeValue(s, "light", recDepth + 1);
      const normD = normalizeValue(s, "dark", recDepth + 1);
      if (normL && normD && normL !== normD) {
        return normalizeCssNumberString(`light-dark(${normL}, ${normD})`);
      }
      if (normL) return normL;
    }
    const sp = parseCssColorToSpaceColor(s, mode);
    const normSp = formatSpaceColorNormalized(sp);
    if (normSp) return normSp;
    const mixRgba = parseCssColorToRgba(s, mode);
    if (mixRgba) return formatRgbaHexOrStr(mixRgba);
  }
  const rgbHex = rgbFuncToHex(s, mode) || hslFuncToHex(s, mode) || okColorFuncToHex(s, mode) || cssColorFnToNormalized(s, mode);
  if (rgbHex) return rgbHex;
  if (/^#[0-9a-f]{3}$/i.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  if (/^#[0-9a-f]{4}$/i.test(s)) {
    const r = Number.parseInt(s[1] + s[1], 16);
    const g = Number.parseInt(s[2] + s[2], 16);
    const b = Number.parseInt(s[3] + s[3], 16);
    const a = Number.parseInt(s[4] + s[4], 16);
    if (a === 255) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
    return normalizeCssNumberString(`rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(4))})`);
  }
  if (/^#[0-9a-f]{8}$/i.test(s)) {
    const r = Number.parseInt(s.slice(1, 3), 16);
    const g = Number.parseInt(s.slice(3, 5), 16);
    const b = Number.parseInt(s.slice(5, 7), 16);
    const a = Number.parseInt(s.slice(7, 9), 16);
    if (a === 255) return s.slice(0, 7);
    return normalizeCssNumberString(`rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(4))})`);
  }
  if (/\(/.test(s) && !looksLikeShadow(s)) {
    return normalizeCssNumberString(normalizeEmbeddedCssColors(s, mode, recDepth + 1));
  }
  return s;
}

function resolveEmbeddedLightDark(inputStr, mode, recDepth = 0) {
  if (recDepth > 64 || (mode !== "light" && mode !== "dark")) return inputStr;
  let cur = String(inputStr || "");
  for (let pass = 0; pass < 6 && /\blight-dark\s*\(/i.test(cur); pass++) {
    let out = "";
    let i = 0;
    let q = null;
    let changed = false;
    while (i < cur.length) {
      const ch = cur[i];
      if (q) {
        out += ch;
        if (ch === "\\" && i + 1 < cur.length) {
          out += cur[i + 1];
          i += 2;
          continue;
        }
        if (ch === q) q = null;
        i++;
        continue;
      }
      if (ch === "\\" && i + 1 < cur.length) {
        const adv = i + 2 < cur.length && cur[i + 1] === "\r" && cur[i + 2] === "\n" ? 3 : 2;
        out += cur.slice(i, i + adv);
        i += adv;
        continue;
      }
      if (ch === "/" && cur[i + 1] === "*") {
        const ce = cur.indexOf("*/", i + 2);
        if (ce === -1) {
          out += cur.slice(i);
          i = cur.length;
          break;
        }
        out += cur.slice(i, ce + 2);
        i = ce + 2;
        continue;
      }
      if (ch === "'" || ch === '"') {
        q = ch;
        out += ch;
        i++;
        continue;
      }
      if ((i === 0 || !/[a-zA-Z0-9_-]/.test(cur[i - 1])) && /^light-dark\s*\(/i.test(cur.slice(i))) {
        const openIdx = cur.indexOf("(", i);
        const endIdx = findBalancedCssParenEndSkippingComments(cur, openIdx);
        if (endIdx !== -1) {
          const body = cur.slice(openIdx + 1, endIdx);
          const args = splitCssTopLevel(body);
          if (args.length === 2) {
            const rawBranch = mode === "dark" ? args[1] : args[0];
            const innerResolved = resolveEmbeddedLightDark(rawBranch.trim(), mode, recDepth + 1);
            const cleanInner = innerResolved.includes("/*") ? stripCssComments(innerResolved).trim() : innerResolved;
            const hasUnresolvedRef = /\{[^}]+\}|\bvar\s*\(/i.test(cleanInner);
            const normBranch = hasUnresolvedRef ? cleanInner : (normalizeValue(cleanInner, mode, recDepth + 1) ?? cleanInner);
            out += String(normBranch);
            changed = true;
            i = endIdx + 1;
            continue;
          }
        } else {
          out += cur.slice(i);
          i = cur.length;
          break;
        }
      }
      out += ch;
      i++;
    }
    cur = out;
    if (!changed) break;
  }
  return cur;
}

function normalizeEmbeddedCssColors(str, mode, recDepth = 0) {
  if (recDepth > 64) return String(str || "");
  let out = "";
  let i = 0;
  let q = null;
  const s = String(str || "");
  while (i < s.length) {
    const ch = s[i];
    if (q) {
      out += ch;
      if (ch === "\\" && i + 1 < s.length) {
        out += s[i + 1];
        i += 2;
        continue;
      }
      if (ch === q) q = null;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      const adv = i + 2 < s.length && s[i + 1] === "\r" && s[i + 2] === "\n" ? 3 : 2;
      out += s.slice(i, i + adv);
      i += adv;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const ce = s.indexOf("*/", i + 2);
      if (ce === -1) {
        out += s.slice(i);
        i = s.length;
        break;
      }
      out += s.slice(i, ce + 2);
      i = ce + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "#" && (i === 0 || /[\s,(/]/.test(s[i - 1]))) {
      const hm = /^#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})(?![0-9a-f_-])/i.exec(s.slice(i));
      if (hm) {
        const normHex = normalizeValue(hm[0], mode);
        out += normHex || hm[0];
        i += hm[0].length;
        continue;
      }
    }
    if (/[a-z]/i.test(ch) && (i === 0 || !/[a-zA-Z0-9_-]/.test(s[i - 1]))) {
      const fm = /^(?:rgba?|hsla?|oklch|oklab|hwb|lab|lch|color-mix|light-dark|color)\s*\(/i.exec(s.slice(i));
      if (fm) {
        const openIdx = i + fm[0].length - 1;
        const endIdx = findBalancedCssParenEndSkippingComments(s, openIdx);
        if (endIdx === -1) {
          out += s.slice(i);
          i = s.length;
          break;
        }
        if (!(i === 0 && endIdx === s.length - 1)) {
          const slice = s.slice(i, endIdx + 1);
          const normFn = normalizeValue(slice, mode, recDepth + 1);
          out += normFn || slice;
          i = endIdx + 1;
          continue;
        }
        out += fm[0];
        i += fm[0].length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/** The number of a font weight name or number as a string, or null when it is neither. */
const fontWeightString = (s) => {
  const n = fontWeightNumber(s);
  return n === null ? null : String(n);
};

function parseLengthPx(v) {
  if (typeof v !== "string") return null;
  const m = normalizeCssNumberString(v).match(/^(-?\d+(?:\.\d+)?)(px|rem|em)?$/i);
  if (!m) return null;
  const num = Number.parseFloat(m[1]);
  if (!Number.isFinite(num)) return null;
  const unit = (m[2] || "").toLowerCase();
  return unit === "rem" || unit === "em" ? num * 16 : num;
}

function parseDurationMs(v) {
  if (typeof v !== "string") return null;
  const m = normalizeCssNumberString(v).match(/^(-?\d+(?:\.\d+)?)(ms|s)$/i);
  if (!m) return null;
  const num = Number.parseFloat(m[1]);
  if (!Number.isFinite(num)) return null;
  return m[2].toLowerCase() === "s" ? num * 1000 : num;
}

function normalizeWeightOrFont(v) {
  if (typeof v !== "string") return v;
  const s = normalizeCssNumberString(v);
  const italicMatch = s.match(/^(.+?)\s+italic$/);
  const weight = fontWeightString(italicMatch ? italicMatch[1] : s);
  if (weight === null) return s;
  return italicMatch ? `${weight} italic` : weight;
}

function normalizeTokenValue(rawV, isFontWeight = false, mode = null) {
  if (isFontWeight && typeof rawV === "string") {
    const weight = fontWeightString(normalizeCssNumberString(rawV));
    if (weight !== null) return weight;
  }
  return normalizeValue(rawV, mode);
}

function extractPrimaryFont(v) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s.includes(",") && !/^["']/.test(s)) return null;
  if (/[(){}[\]#:]|^-?(?:\d|\.\d)/.test(s)) return null;
  const first = s.split(",")[0].trim();
  const unq =
    /^"(?:\\.|[^"\\])+"$/.test(first) || /^'(?:\\.|[^'\\])+'$/.test(first)
      ? first.slice(1, -1).trim()
      : first.replace(/^["']|["']$/g, "").trim();
  return unq.toLowerCase();
}

function isFontStackHint(v) {
  if (Array.isArray(v)) {
    return (
      v.length >= 2 &&
      v.every((x) => typeof x === "string" && x.trim().length > 0 && !/[(){}[\]#:]|^-?(?:\d|\.\d)/.test(x.trim()))
    );
  }
  const s = String(v || "").trim();
  if (!s || /^[{[]/.test(s)) return false;
  return /["']|\b(?:sans-serif|serif|monospace|system-ui|ui-sans-serif|ui-serif|ui-monospace|cursive|fantasy|-apple-system|blinkmacsystemfont|segoe ui)\b/i.test(s);
}

function parseRgbaColorStr(str) {
  if (typeof str !== "string") return null;
  const s = str.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) {
    return {
      r: Number.parseInt(s.slice(1, 3), 16),
      g: Number.parseInt(s.slice(3, 5), 16),
      b: Number.parseInt(s.slice(5, 7), 16),
      a: 1,
    };
  }
  const m = s.match(/^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/);
  if (m) {
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: Number(m[4]) };
  }
  return null;
}

function rgbaColorsClose(strA, strB) {
  const a = parseRgbaColorStr(strA);
  const b = parseRgbaColorStr(strB);
  if (!a || !b) return false;
  return (
    Math.abs(a.r - b.r) <= 1 &&
    Math.abs(a.g - b.g) <= 1 &&
    Math.abs(a.b - b.b) <= 1 &&
    Math.abs(a.a - b.a) <= 1 / 255 + 1e-4
  );
}

function shadowsClose(shadowA, shadowB, mode = null) {
  const layersA = splitCssTopLevel(shadowA).filter(Boolean);
  const layersB = splitCssTopLevel(shadowB).filter(Boolean);
  if (layersA.length !== layersB.length) return false;
  for (let i = 0; i < layersA.length; i++) {
    const tA = splitShadowTokens(layersA[i]);
    const tB = splitShadowTokens(layersB[i]);
    if (tA.length !== tB.length) return false;
    for (let j = 0; j < tA.length; j++) {
      if (tA[j] === tB[j]) continue;
      if (rgbaColorsClose(tA[j], tB[j])) continue;
      const pxA = parseLengthPx(tA[j]);
      const pxB = parseLengthPx(tB[j]);
      if (pxA !== null && pxB !== null && Math.abs(pxA - pxB) <= 1e-4) continue;
      if (valuesMatch(tA[j], tB[j], mode)) continue;
      return false;
    }
  }
  return true;
}

function isW3cDimensionObj(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  if (typeof obj.unit !== "string" || !obj.unit.trim()) return false;
  const numOk =
    (typeof obj.value === "number" && Number.isFinite(obj.value)) ||
    (typeof obj.value === "string" && /^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(obj.value.trim()));
  if (!numOk) return false;
  const allowedKeys = new Set(["value", "unit", "type", "description", "extensions"]);
  return Object.keys(obj).every((k) => k.startsWith("$") || allowedKeys.has(k));
}

function isW3cColorObj(obj) {
  return Boolean(
    obj &&
      typeof obj === "object" &&
      !Array.isArray(obj) &&
      typeof obj.colorSpace === "string" &&
      Array.isArray(obj.components) &&
      obj.components.length >= 3
  );
}

const BORDER_STYLE_KWS = new Set(["none", "hidden", "dotted", "dashed", "solid", "double", "groove", "ridge", "inset", "outset"]);
function parseBorderShorthand(str, mode = null) {
  if (typeof str !== "string") return null;
  const parts = splitShadowTokens(str.trim()).filter(Boolean);
  if (parts.length < 2 || parts.length > 3) return null;
  let width = null;
  let style = null;
  let color = null;
  for (const tok of parts) {
    const low = tok.trim().toLowerCase();
    if (BORDER_STYLE_KWS.has(low)) {
      if (style !== null) return null;
      style = low;
    } else if (parseLengthPx(tok) !== null || /^(?:thin|medium|thick)$/i.test(low)) {
      if (width !== null) return null;
      width = low === "thin" ? "1px" : low === "medium" ? "3px" : low === "thick" ? "5px" : normalizeValue(tok, mode);
    } else if (isRecognizedShadowColorToken(tok)) {
      if (color !== null) return null;
      color = normalizeValue(tok, mode);
    } else {
      return null;
    }
  }
  if (style === null || (width === null && color === null)) return null;
  return { width: width ?? "3px", style, color };
}

function bordersClose(a, b, mode = null) {
  if (!a || !b || a.style !== b.style) return false;
  const pxA = parseLengthPx(a.width);
  const pxB = parseLengthPx(b.width);
  if (pxA === null || pxB === null || Math.abs(pxA - pxB) > 0.05) return false;
  if (a.color === null || b.color === null) return a.color === b.color;
  return a.color === b.color || rgbaColorsClose(a.color, b.color) || valuesMatch(a.color, b.color, mode);
}

const TRANSITION_TIMING_KWS = new Set(["ease", "ease-in", "ease-out", "ease-in-out", "linear", "step-start", "step-end"]);
const CSS_EASING_BEZIER = {
  ease: [0.25, 0.1, 0.25, 1],
  "ease-in": [0.42, 0, 1, 1],
  "ease-out": [0, 0, 0.58, 1],
  "ease-in-out": [0.42, 0, 0.58, 1],
  linear: [0, 0, 1, 1],
};
function parseCubicBezierVals(tfStr) {
  const low = String(tfStr || "").trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(CSS_EASING_BEZIER, low)) {
    return CSS_EASING_BEZIER[low];
  }
  const m = /^cubic-bezier\(\s*([^)]+)\s*\)$/i.exec(low);
  if (!m) return null;
  const nums = splitTopLevelCommas(m[1]).map((x) => Number(x.trim()));
  return nums.length === 4 && nums.every((n) => Number.isFinite(n)) ? nums : null;
}

function parseTransitionShorthand(str) {
  if (typeof str !== "string" || !str.trim() || splitCssTopLevel(str).length !== 1) return null;
  const parts = splitShadowTokens(str.trim()).filter(Boolean);
  if (parts.length < 1 || parts.length > 4) return null;
  let durationMs = null;
  let delayMs = null;
  let timing = null;
  let prop = null;
  for (const rawTok of parts) {
    const tok = normalizeCssNumberString(rawTok);
    const dur = parseDurationMs(tok);
    if (dur !== null) {
      if (durationMs === null) durationMs = dur;
      else if (delayMs === null) delayMs = dur;
      else return null;
      continue;
    }
    const low = tok.toLowerCase();
    if (TRANSITION_TIMING_KWS.has(low) || /^(?:cubic-bezier|steps|linear)\s*\(/i.test(low)) {
      if (timing !== null) return null;
      timing = low;
      continue;
    }
    if (/^[a-z_-][a-z0-9_-]*$/i.test(low) && prop === null) {
      prop = low;
      continue;
    }
    return null;
  }
  if (durationMs === null && timing === null) return null;
  return {
    durationMs: durationMs ?? 0,
    delayMs: delayMs ?? 0,
    timing: timing ?? "ease",
    prop,
  };
}

function transitionsClose(a, b) {
  if (!a || !b) return false;
  const normPropA = a.prop && a.prop !== "all" ? a.prop : "all";
  const normPropB = b.prop && b.prop !== "all" ? b.prop : "all";
  if (normPropA !== normPropB) return false;
  if (Math.abs(a.durationMs - b.durationMs) > 0.1) return false;
  if (Math.abs(a.delayMs - b.delayMs) > 0.1) return false;
  if (a.timing === b.timing) return true;
  const cbA = parseCubicBezierVals(a.timing);
  const cbB = parseCubicBezierVals(b.timing);
  return Boolean(cbA && cbB && cbA.every((v, idx) => Math.abs(v - cbB[idx]) <= 1e-4));
}

function isW3cStructuredValueObj(obj) {
  return (
    isW3cDimensionObj(obj) ||
    isW3cColorObj(obj) ||
    isFigmaRgbaColorObj(obj) ||
    isShadowTokenObj(obj) ||
    isBorderTokenObj(obj) ||
    isTransitionTokenObj(obj)
  );
}

const NON_LENGTH_TOKEN_TYPE_RE = /^(?:font[-._]?weight|line[-._]?height|opacity|z[-._]?index|ratio|order|number[-._]?ratio|flex[-._]?(?:grow|shrink))$/i;
const NON_LENGTH_TOKEN_KEY_RE = /(?:^|\.)(?:font[-._]?weight|weight|line[-._]?height|opacity|z[-._]?index|ratio|order|flex[-._]?(?:grow|shrink)|columns?)(?:$|\.)/i;
const FONT_WEIGHT_TOKEN_KEY_RE = /(?:^|[._-])(?:font[-._]?weight|fontweight|weights?)(?:$|[._-])/i;
const NON_FONT_WEIGHT_KEY_RE = /(?:^|[._-])(?:border|stroke|outline|divider|rule|hairline)(?:$|[._-])/i;

function isFontWeightKeyName(k) {
  const s = String(k || "");
  return FONT_WEIGHT_TOKEN_KEY_RE.test(s) && !NON_FONT_WEIGHT_KEY_RE.test(s);
}

function extractComparableCompositeObj(raw, norm) {
  if (raw && typeof raw === "object" && !Array.isArray(raw) && !isW3cStructuredValueObj(raw)) {
    return raw;
  }
  const tryParseObj = (cand) => {
    if (typeof cand !== "string") return null;
    const t = cand.trim();
    if (!t.startsWith("{") || !t.endsWith("}")) return null;
    try {
      const parsed = JSON.parse(t);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !isW3cStructuredValueObj(parsed)) {
        return parsed;
      }
    } catch {}
    return null;
  };
  return tryParseObj(raw) || tryParseObj(norm);
}

/** What a Figma number means for a token of this name, where the code has another unit or scale. */
const figmaScaleOf = (key) => /(?:^|[._-])(?:(line[-._]?height)|(opacity))(?:$|[._-])/i.exec(key)?.slice(1).findIndex(Boolean) ?? -1;
/**
 * A Figma line height is in pixels, next to `24px` or `1.5rem`; below 4 it is a ratio. A Figma opacity goes from 0 to 100, next to
 * `0.5` or `50%`. `scale` is what figmaScaleOf gave.
 */
function isSameFigmaNumber(figma, code, scale) {
  if (scale === -1 || !/^(?:\d+\.?\d*|\.\d+)$/.test(figma)) return false;
  const n = Number(figma);
  if (scale === 0) return n >= 4 && /^[\d.]+(?:px|rem)$/i.test(code) && Math.abs(parseLengthPx(code) - n) <= 0.05;
  const m = /^([\d.]+)(%?)$/.exec(code);
  if (!m) return false;
  const value = Number(m[1]) / (m[2] ? 100 : 1);
  return (n >= 1 && Math.abs(value - n / 100) <= 1e-6) || Math.abs(value - n) <= 1e-6;
}

export function valuesMatch(fVal, dVal, mode = null, options = {}) {
  if (fVal === dVal) return true;
  if (fVal == null || dVal == null) return false;
  const hasExplicitAllowUnitless = typeof options?.allowUnitlessLength === "boolean";
  const allowUnitlessLength = Boolean(options?.allowUnitlessLength);
  const disallowNumericLength = Boolean(options?.disallowNumericLength) || (hasExplicitAllowUnitless && !allowUnitlessLength);
  const allowFontWeightCoercion = options?.allowFontWeightCoercion !== false;
  const normA = normalizeValue(fVal, mode);
  const normB = normalizeValue(dVal, mode);
  if (normA === normB) return true;
  if (mode === null && typeof normA === "string" && typeof normB === "string") {
    const isLdA = /\blight-dark\s*\(/i.test(normA);
    const isLdB = /\blight-dark\s*\(/i.test(normB);
    if (isLdA !== isLdB) {
      return (
        valuesMatch(isLdA ? resolveEmbeddedLightDark(normA, "light") : normA, isLdB ? resolveEmbeddedLightDark(normB, "light") : normB, "light", options) ||
        valuesMatch(isLdA ? resolveEmbeddedLightDark(normA, "dark") : normA, isLdB ? resolveEmbeddedLightDark(normB, "dark") : normB, "dark", options)
      );
    }
  }
  const compA = extractComparableCompositeObj(fVal, normA);
  const compB = extractComparableCompositeObj(dVal, normB);
  if (compA && compB) {
    const keysA = Object.keys(compA).sort();
    const keysB = Object.keys(compB).sort();
    return (
      keysA.length === keysB.length &&
      keysA.every((k, idx) => {
        if (k !== keysB[idx]) return false;
        const aSub = compA[k];
        const bSub = compB[k];
        const subAllowWeight = isFontWeightKeyName(k) || isFontWeightKeyName(normalizeKey(k));
        if (options?.figmaScale !== undefined) options = { ...options, figmaScale: figmaScaleOf(normalizeKey(k)) };
        if (NON_LENGTH_TOKEN_KEY_RE.test(k) || NON_LENGTH_TOKEN_KEY_RE.test(normalizeKey(k))) {
          return valuesMatch(aSub, bSub, mode, {
            ...options,
            allowUnitlessLength: false,
            disallowNumericLength: true,
            allowFontWeightCoercion: subAllowWeight,
          });
        }
        const subAllowUnitless = Boolean(options?.allowUnitlessLength) || typeof aSub === "number" || typeof bSub === "number";
        return valuesMatch(aSub, bSub, mode, {
          ...options,
          allowUnitlessLength: subAllowUnitless,
          allowFontWeightCoercion: subAllowWeight,
        });
      })
    );
  }
  if (typeof normA === "string" && normA.startsWith("[") && normA.endsWith("]") && typeof normB === "string" && normB.startsWith("[") && normB.endsWith("]")) {
    try {
      const arrA = JSON.parse(normA);
      const arrB = JSON.parse(normB);
      if (Array.isArray(arrA) && Array.isArray(arrB) && arrA.length === arrB.length && arrA.every((x, i) => valuesMatch(x, arrB[i], mode, options))) {
        return true;
      }
    } catch {}
  }
  if (typeof normA === "string" && typeof normB === "string" && rgbaColorsClose(normA, normB)) return true;
  if (typeof normA === "string" && typeof normB === "string" && looksLikeShadow(normA) && looksLikeShadow(normB)) {
    const snA = normalizeShadowString(normA, mode);
    const snB = normalizeShadowString(normB, mode);
    if (snA === snB || shadowsClose(snA, snB, mode)) return true;
  }
  if (typeof normA === "string" && typeof normB === "string") {
    const cbA = parseCubicBezierVals(normA);
    const cbB = parseCubicBezierVals(normB);
    if (cbA && cbB && cbA.every((v, idx) => Math.abs(v - cbB[idx]) <= 1e-4)) return true;
    const bA = parseBorderShorthand(normA, mode);
    const bB = parseBorderShorthand(normB, mode);
    if (bA && bB && bordersClose(bA, bB, mode)) return true;
    const tA = parseTransitionShorthand(normA);
    const tB = parseTransitionShorthand(normB);
    if (tA && tB && transitionsClose(tA, tB)) return true;
  }
  const msA = parseDurationMs(normA);
  const msB = parseDurationMs(normB);
  if (msA !== null && msB !== null && Math.abs(msA - msB) <= 0.1) return true;
  const normTrimA = String(normA || "").trim();
  const normTrimB = String(normB || "").trim();
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(normTrimA) && /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(normTrimB)) {
    if (Math.abs(Number(normTrimA) - Number(normTrimB)) <= 1e-6) return true;
  }
  const pxA = parseLengthPx(normA);
  const pxB = parseLengthPx(normB);
  const hasLengthUnit = (s) => /(?:px|rem|em)$/i.test(String(s || "").trim());
  const bothHaveUnits = hasLengthUnit(normA) && hasLengthUnit(normB);
  const eitherZero = !options?.disallowNumericLength && pxA === 0 && pxB === 0 && (hasLengthUnit(normA) || hasLengthUnit(normB));
  const mayBeUnitless = !disallowNumericLength && (allowUnitlessLength || typeof fVal === "number" || typeof dVal === "number");
  const numericInput = mayBeUnitless && (hasLengthUnit(normA) || hasLengthUnit(normB));
  // A Figma number has no unit: next to a duration it is milliseconds, as next to a length it is pixels.
  if (mayBeUnitless && (msA === null) !== (msB === null)) {
    const num = Number(msA === null ? normTrimA || NaN : normTrimB || NaN);
    if (Math.abs(num - (msA ?? msB)) <= 0.1) return true;
  }
  if (pxA !== null && pxB !== null && (bothHaveUnits || eitherZero || numericInput) && Math.abs(pxA - pxB) <= 0.05) {
    return true;
  }
  if (options?.figmaScale !== undefined && isSameFigmaNumber(normTrimA, normTrimB, options.figmaScale)) return true;
  if (allowFontWeightCoercion) {
    const rawWeightA =
      typeof fVal === "string" || typeof fVal === "number" ? normalizeWeightOrFont(String(fVal)) : normalizeWeightOrFont(normA);
    const rawWeightB =
      typeof dVal === "string" || typeof dVal === "number" ? normalizeWeightOrFont(String(dVal)) : normalizeWeightOrFont(normB);
    if (normalizeWeightOrFont(normA) === normalizeWeightOrFont(normB) || rawWeightA === rawWeightB) return true;
  }
  const normAFontSrc = typeof normA === "string" ? normA : String(fVal);
  const normBFontSrc = typeof normB === "string" ? normB : String(dVal);
  const pfA = extractPrimaryFont(normAFontSrc);
  const pfB = extractPrimaryFont(normBFontSrc);
  const looksLikeFont = isFontStackHint(fVal) || isFontStackHint(dVal) || isFontStackHint(normAFontSrc) || isFontStackHint(normBFontSrc);
  if ((pfA !== null || pfB !== null) && looksLikeFont && (pfA ?? normAFontSrc.trim().toLowerCase()) === (pfB ?? normBFontSrc.trim().toLowerCase())) {
    return true;
  }
  return false;
}

function unwrapExtModeLeafRaw(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return node;
  if (Object.prototype.hasOwnProperty.call(node, "$value")) return node.$value;
  if (Object.prototype.hasOwnProperty.call(node, "value") && !isW3cStructuredValueObj(node)) return node.value;
  if (typeof node.$ref === "string") return { $ref: node.$ref };
  return node;
}

const JSON_PTR_CYCLE = Symbol("JSON_PTR_CYCLE");

function resolveJsonPointerInTree(refStr, rootTree, depth = 0, visited = new Set()) {
  if (typeof refStr !== "string" || !rootTree || typeof rootTree !== "object") return undefined;
  const s = refStr.trim();
  if (!s.startsWith("#/")) return undefined;
  if (depth > 16 || visited.has(s)) return depth === 0 ? undefined : JSON_PTR_CYCLE;
  const segs = s
    .slice(2)
    .split("/")
    .filter(Boolean)
    .map((seg) => seg.replaceAll("~1", "/").replaceAll("~0", "~"));
  const inExtPath = segs.some((seg) => seg === "$extensions" || seg === "extensions");
  let cur = rootTree;
  for (let idx = 0; idx < segs.length; idx++) {
    const seg = segs[idx];
    if (cur == null || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      if (!/^(?:0|[1-9]\d*)$/.test(seg)) return undefined;
      const arrIdx = Number(seg);
      if (arrIdx >= cur.length) return undefined;
      cur = cur[arrIdx];
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(cur, seg)) {
      cur = cur[seg];
    } else if (cur.$root && typeof cur.$root === "object" && Object.prototype.hasOwnProperty.call(cur.$root, seg)) {
      cur = cur.$root[seg];
    } else if (seg === "$root") {
      continue;
    } else if (seg === "$extensions" && !Object.prototype.hasOwnProperty.call(cur, "$extensions") && cur.extensions && typeof cur.extensions === "object") {
      cur = cur.extensions;
    } else if (seg === "extensions" && !Object.prototype.hasOwnProperty.call(cur, "extensions") && cur.$extensions && typeof cur.$extensions === "object") {
      cur = cur.$extensions;
    } else if (inExtPath && idx > 0) {
      let unwrapped = unwrapExtModeLeafRaw(cur);
      if (
        unwrapped &&
        typeof unwrapped === "object" &&
        !Array.isArray(unwrapped) &&
        typeof unwrapped.$ref === "string"
      ) {
        const nextVisited = new Set(visited);
        nextVisited.add(s);
        const nested = resolveJsonPointerInTree(unwrapped.$ref, rootTree, depth + 1, nextVisited);
        if (nested === JSON_PTR_CYCLE) return depth === 0 ? undefined : JSON_PTR_CYCLE;
        unwrapped = nested;
      } else if (unwrapped === cur) {
        return undefined;
      }
      if (unwrapped == null || typeof unwrapped !== "object") return undefined;
      if (Array.isArray(unwrapped)) {
        if (!/^(?:0|[1-9]\d*)$/.test(seg)) return undefined;
        const arrIdx = Number(seg);
        if (arrIdx >= unwrapped.length) return undefined;
        cur = unwrapped[arrIdx];
      } else if (Object.prototype.hasOwnProperty.call(unwrapped, seg)) {
        cur = unwrapped[seg];
      } else {
        return undefined;
      }
    } else {
      return undefined;
    }
  }
  if (cur && typeof cur === "object" && !Array.isArray(cur) && typeof cur.$ref === "string") {
    const nextVisited = new Set(visited);
    nextVisited.add(s);
    const nested = resolveJsonPointerInTree(cur.$ref, rootTree, depth + 1, nextVisited);
    if (nested === JSON_PTR_CYCLE) return depth === 0 ? undefined : JSON_PTR_CYCLE;
    return nested !== undefined ? nested : cur;
  }
  if (segs.includes("$extensions") || segs.includes("extensions")) {
    return unwrapExtModeLeafRaw(cur);
  }
  if (cur && typeof cur === "object" && !Array.isArray(cur)) {
    if (Object.prototype.hasOwnProperty.call(cur, "$value")) return cur.$value;
    if (Object.prototype.hasOwnProperty.call(cur, "value") && !isW3cStructuredValueObj(cur)) return cur.value;
  }
  return cur;
}

function resolvePointerKey(refStr) {
  if (typeof refStr !== "string") return null;
  const s = refStr.trim();
  if (s.startsWith("#/")) {
    const segs = s
      .slice(2)
      .split("/")
      .filter(Boolean)
      .map((seg) => seg.replaceAll("~1", "/").replaceAll("~0", "~"));
    const extIdx = segs.findIndex((seg) => seg === "$extensions" || seg === "extensions");
    if (extIdx > 0) {
      const baseSegs = segs.slice(0, extIdx).filter((seg) => seg !== "$root");
      const modeName = segs[extIdx + 1] && /^(?:mode|modes|com\.figma\.modes?|org\.designtokens\.mode)$/i.test(segs[extIdx + 1]) ? segs[extIdx + 2] : null;
      const baseKey = normalizeKey(baseSegs.join("."));
      return modeName && extIdx + 3 === segs.length ? normalizeKey(`${modeName}.${baseKey}`) : null;
    }
    const valIdx = segs.findIndex((seg) => seg === "$value" || seg === "value");
    if (valIdx > 0 && valIdx < segs.length - 1) return null;
    return normalizeKey((valIdx > 0 ? segs.slice(0, valIdx) : segs).filter((seg) => seg !== "$root").join("."));
  }
  return normalizeKey(s);
}

function resolvePointerBaseKey(refStr) {
  if (typeof refStr !== "string") return null;
  const s = refStr.trim();
  if (!s.startsWith("#/")) return normalizeKey(s);
  const segs = s
    .slice(2)
    .split("/")
    .filter(Boolean)
    .map((seg) => seg.replaceAll("~1", "/").replaceAll("~0", "~"));
  const cutIdx = segs.findIndex(
    (seg, idx) => idx > 0 && (seg === "$value" || seg === "value" || seg === "$extensions" || seg === "extensions")
  );
  const baseSegs = (cutIdx > 0 ? segs.slice(0, cutIdx) : segs).filter((seg) => seg !== "$root");
  return normalizeKey(baseSegs.join("."));
}

function mapEmbeddedLightDark(inputStr, onBranch, recDepth = 0) {
  if (recDepth > 64) return String(inputStr || "");
  const cur = String(inputStr || "");
  if (!/\blight-dark\s*\(/i.test(cur)) return cur;
  let out = "";
  let i = 0;
  let q = null;
  while (i < cur.length) {
    const ch = cur[i];
    if (q) {
      out += ch;
      if (ch === "\\" && i + 1 < cur.length) {
        out += cur[i + 1];
        i += 2;
        continue;
      }
      if (ch === q) q = null;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < cur.length) {
      const adv = i + 2 < cur.length && cur[i + 1] === "\r" && cur[i + 2] === "\n" ? 3 : 2;
      out += cur.slice(i, i + adv);
      i += adv;
      continue;
    }
    if (ch === "/" && cur[i + 1] === "*") {
      const ce = cur.indexOf("*/", i + 2);
      if (ce === -1) {
        out += cur.slice(i);
        i = cur.length;
        break;
      }
      out += cur.slice(i, ce + 2);
      i = ce + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      out += ch;
      i++;
      continue;
    }
    if ((i === 0 || !/[a-zA-Z0-9_-]/.test(cur[i - 1])) && /^light-dark\s*\(/i.test(cur.slice(i))) {
      const openIdx = cur.indexOf("(", i);
      const endIdx = findBalancedCssParenEndSkippingComments(cur, openIdx);
      if (endIdx !== -1) {
        const body = cur.slice(openIdx + 1, endIdx);
        const args = splitCssTopLevel(body);
        if (args.length === 2) {
          const b0 = args[0].includes("/*") ? stripCssComments(args[0]).trim() : args[0].trim();
          const b1 = args[1].includes("/*") ? stripCssComments(args[1]).trim() : args[1].trim();
          const lRes = onBranch(b0, "light");
          const dRes = onBranch(b1, "dark");
          out += `light-dark(${lRes}, ${dRes})`;
          i = endIdx + 1;
          continue;
        }
      } else {
        out += cur.slice(i);
        i = cur.length;
        break;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function splitRawPathSegs(segs) {
  return (Array.isArray(segs) ? segs : [])
    .flatMap((s) => String(s || "").split(/[/.\\\s]+/))
    .filter(Boolean);
}

function buildStructuralModeDetector(rawPathSegs, explicitKeyModes, knownModes, allCanonKeys) {
  const modeCanonToName = new Map();
  const normKnown = ["light", "dark", ...(knownModes || [])]
    .map((m) => normalizeKey(String(m || "")).toLowerCase())
    .filter(Boolean);
  for (const nm of normKnown) {
    const mc = canonKey(nm);
    if (mc && !modeCanonToName.has(mc)) modeCanonToName.set(mc, nm);
  }
  const knownModeSeqs = [...new Set(normKnown)]
    .map((m) => ({ modeStr: m, seq: canonKey(m).split(".").filter(Boolean) }))
    .filter((entry) => entry.seq.length > 0)
    .sort((a, b) => b.seq.length - a.seq.length);
  const leafSiblingsByParent = new Map();
  if (rawPathSegs instanceof Map) {
    for (const segs of rawPathSegs.values()) {
      if (!Array.isArray(segs) || segs.length === 0) continue;
      const leafCanon = canonKey(normalizeKey(segs[segs.length - 1]));
      if (!leafCanon) continue;
      const parentCanon = segs
        .slice(0, -1)
        .map((s) => canonKey(normalizeKey(s)))
        .filter(Boolean)
        .join(".");
      let sibSet = leafSiblingsByParent.get(parentCanon);
      if (!sibSet) {
        sibSet = new Set();
        leafSiblingsByParent.set(parentCanon, sibSet);
      }
      sibSet.add(leafCanon);
    }
  }
  const stripModeFromCanon = (canonStr, modeNorm) => {
    const mcSegs = canonKey(modeNorm).toLowerCase().split(".").filter(Boolean);
    const cSegs = String(canonStr || "").toLowerCase().split(".").filter(Boolean);
    if (mcSegs.length === 0) return canonStr;
    for (let i = 0; i <= cSegs.length - mcSegs.length; i++) {
      let ok = true;
      for (let j = 0; j < mcSegs.length; j++) {
        if (cSegs[i + j] !== mcSegs[j]) {
          ok = false;
          break;
        }
      }
      if (ok) return [...cSegs.slice(0, i), ...cSegs.slice(i + mcSegs.length)].join(".");
    }
    return canonStr;
  };
  const hasLeafSiblingOrBase = (parentCanon, segCanon) => {
    const sibs = leafSiblingsByParent.get(parentCanon);
    if (segCanon === "light" || segCanon === "dark") {
      const opp = segCanon === "light" ? "dark" : "light";
      return Boolean((sibs && sibs.has(opp)) || (parentCanon && allCanonKeys?.has(parentCanon)));
    }
    if (parentCanon && allCanonKeys?.has(parentCanon)) return true;
    if (!sibs) return false;
    for (const sibCanon of sibs) {
      if (sibCanon !== segCanon && modeCanonToName.has(sibCanon)) return true;
    }
    return false;
  };
  const findInRawSegs = (rawSegs, allowLeaf = false) => {
    if (!Array.isArray(rawSegs) || rawSegs.length === 0) return null;
    const lim = allowLeaf ? rawSegs.length : Math.max(0, rawSegs.length - 1);
    for (let idx = 0; idx < lim; idx++) {
      const segCanon = canonKey(normalizeKey(rawSegs[idx]));
      const modeName = modeCanonToName.get(segCanon);
      if (!modeName) continue;
      const isLeaf = idx === rawSegs.length - 1;
      if (isLeaf) {
        const parentCanon = rawSegs
          .slice(0, idx)
          .map((s) => canonKey(normalizeKey(s)))
          .filter(Boolean)
          .join(".");
        if (!hasLeafSiblingOrBase(parentCanon, segCanon)) continue;
      }
      const stripped = [...rawSegs.slice(0, idx), ...rawSegs.slice(idx + 1)]
        .map((s) => canonKey(normalizeKey(s)))
        .filter(Boolean)
        .join(".");
      return { mode: modeName, stripped };
    }
    return null;
  };
  const findFallbackSeq = (ck, allowLeaf = false) => {
    const segs = String(ck || "").toLowerCase().split(".").filter(Boolean);
    const lim = allowLeaf ? segs.length : Math.max(0, segs.length - 1);
    for (let idx = 0; idx < lim; idx++) {
      for (const { modeStr, seq: mSeq } of knownModeSeqs) {
        const end = idx + mSeq.length;
        if (allowLeaf ? end > segs.length : end >= segs.length) continue;
        let match = true;
        for (let j = 0; j < mSeq.length; j++) {
          if (segs[idx + j] !== mSeq[j]) {
            match = false;
            break;
          }
        }
        if (match) {
          return { mode: modeStr, stripped: [...segs.slice(0, idx), ...segs.slice(end)].join(".") };
        }
      }
    }
    return null;
  };
  const findKeyModeHit = (k, allowLeaf = false) => {
    const ck = canonKey(String(k || "")).toLowerCase();
    if (!ck) return null;
    if (explicitKeyModes instanceof Map && explicitKeyModes.has(ck)) {
      const expMode = explicitKeyModes.get(ck);
      return { mode: expMode, stripped: stripModeFromCanon(ck, expMode) };
    }
    if (rawPathSegs instanceof Map && rawPathSegs.has(ck)) {
      return findInRawSegs(rawPathSegs.get(ck), allowLeaf);
    }
    return findFallbackSeq(ck, allowLeaf);
  };
  return { findInRawSegs, findKeyModeHit };
}

function propagateModeAffectedTokens(out, aliases, composites) {
  const pointerRefs = out.__pointerRefs instanceof Map ? out.__pointerRefs : null;
  const rawPathSegs = out.__rawPathSegs instanceof Map ? out.__rawPathSegs : (out.__rawPathSegs = new Map());
  const explicitKeyModes = out.__explicitKeyModes instanceof Map ? out.__explicitKeyModes : (out.__explicitKeyModes = new Map());
  const modeLocalCanonKeys = { light: new Set(), dark: new Set() };
  for (const mapRef of [out, aliases, composites, pointerRefs].filter(Boolean)) {
    for (const k of mapRef.keys()) {
      const m = /^(light|dark)\.(.+)$/i.exec(k);
      if (m) modeLocalCanonKeys[m[1].toLowerCase()].add(canonKey(m[2]));
    }
  }
  const allModePrefixes = [
    ...new Set(["light", "dark", ...(out.__modes || [])].map((x) => normalizeKey(x).toLowerCase()).filter(Boolean)),
  ];
  const allCanonKeys = new Set();
  for (const mapRef of [out, aliases, composites, pointerRefs].filter(Boolean)) {
    for (const k of mapRef.keys()) allCanonKeys.add(canonKey(k));
  }
  const modeDetector = buildStructuralModeDetector(rawPathSegs, explicitKeyModes, allModePrefixes, allCanonKeys);
  const hasExplicitModeKey = (k) => Boolean(modeDetector.findKeyModeHit(k, true));
  const isModePinnedPointer = (refStr) => {
    if (typeof refStr !== "string") return false;
    const s = refStr.trim();
    if (!s.startsWith("#/")) return false;
    const rawSegs = s
      .slice(2)
      .split("/")
      .filter(Boolean)
      .map((seg) => seg.replaceAll("~1", "/").replaceAll("~0", "~"));
    const extIdx = rawSegs.findIndex((seg) => seg === "$extensions" || seg === "extensions");
    if (
      extIdx > 0 &&
      rawSegs[extIdx + 1] &&
      /^(?:mode|modes|com\.figma\.modes?|org\.designtokens\.mode)$/i.test(rawSegs[extIdx + 1]) &&
      Boolean(rawSegs[extIdx + 2])
    ) {
      return true;
    }
    const cutIdx = rawSegs.findIndex(
      (seg, idx) => idx > 0 && (seg === "$value" || seg === "value" || seg === "$extensions" || seg === "extensions")
    );
    const baseSegs = (cutIdx > 0 ? rawSegs.slice(0, cutIdx) : rawSegs).filter((seg) => seg !== "$root");
    const splitBase = splitRawPathSegs(baseSegs);
    return splitBase.length > 0 && Boolean(modeDetector.findInRawSegs(splitBase, true));
  };
  for (const [k, target] of [...aliases.entries()]) {
    const m = /^(light|dark)\.(.+)$/i.exec(k);
    if (!m) continue;
    const fm = m[1].toLowerCase();
    if (!hasExplicitModeKey(target) && modeLocalCanonKeys[fm].has(canonKey(target))) {
      aliases.set(k, `${fm}.${target}`);
    }
  }
  const knownCanons = new Set(allCanonKeys);
  const collectRefsInComposite = (rawV) => {
    const refs = [];
    const seen = new Set();
    const walk = (item, depth = 0) => {
      if (depth > MAX_TOKEN_DEPTH) return;
      if (typeof item === "string") {
        for (const rm of item.matchAll(/\{([^}]+)\}/g)) {
          const cleaned = normalizeKey(rm[1]).replace(/\.\$root$/i, "");
          if (cleaned) refs.push(cleaned);
        }
      } else if (Array.isArray(item)) {
        if (seen.has(item)) return;
        seen.add(item);
        for (const sub of item) walk(sub, depth + 1);
      } else if (item && typeof item === "object") {
        if (seen.has(item)) return;
        seen.add(item);
        if (typeof item.$ref === "string") {
          if (!isModePinnedPointer(item.$ref)) {
            const ptr = resolvePointerBaseKey(item.$ref);
            if (ptr) refs.push(ptr);
          }
        }
        for (const [ck2, cv2] of Object.entries(item)) {
          if (ck2 !== "$ref" && !DANGEROUS_OBJ_KEYS.has(ck2)) walk(cv2, depth + 1);
        }
      }
    };
    walk(rawV, 0);
    return refs;
  };
  const findModeSegAny = (k) => modeDetector.findKeyModeHit(k, true);
  const containsLightDarkFn = (val, seen = new Set(), depth = 0) => {
    if (depth > MAX_TOKEN_DEPTH) return false;
    if (typeof val === "string") return /\blight-dark\s*\(/i.test(val);
    if (!val || typeof val !== "object" || seen.has(val)) return false;
    seen.add(val);
    if (Array.isArray(val)) return val.some((item) => containsLightDarkFn(item, seen, depth + 1));
    return Object.entries(val).some(([k, item]) => !DANGEROUS_OBJ_KEYS.has(k) && containsLightDarkFn(item, seen, depth + 1));
  };
  const registerSynthLightTwin = (baseCk, synthCk) => {
    if (!baseCk || !synthCk || baseCk === synthCk) return;
    const twins = out.__extModeLightTwins instanceof Map ? out.__extModeLightTwins : (out.__extModeLightTwins = new Map());
    if (!twins.has(baseCk)) twins.set(baseCk, synthCk);
    if (!twins.has(synthCk)) twins.set(synthCk, baseCk);
  };
  let totalSynth = 0;
  const modeAffectedCanons = new Map();
  for (const mp of allModePrefixes) {
    const set = new Set();
    for (const mapRef of [out, aliases, composites, pointerRefs].filter(Boolean)) {
      for (const k of mapRef.keys()) {
        const hit = findModeSegAny(k);
        if (hit && (hit.mode === mp || canonKey(hit.mode) === canonKey(mp)) && hit.stripped) set.add(hit.stripped);
      }
    }
    if (mp === "light" || mp === "dark") {
      for (const [k, v] of [...out.entries()]) {
        if (!hasExplicitModeKey(k) && typeof v === "string" && /\blight-dark\s*\(/i.test(v)) {
          const ck = canonKey(k);
          set.add(ck);
          if (!/\{[^}]+\}/.test(v)) {
            const synthKey = `${mp}.${k}`;
            const synthCk = canonKey(synthKey);
            if (!knownCanons.has(synthCk) && totalSynth < MAX_MODE_SYNTH) {
              totalSynth++;
              knownCanons.add(synthCk);
              out.set(synthKey, normalizeValue(v, mp));
              explicitKeyModes.set(synthCk, mp);
              if (mp === "light") registerSynthLightTwin(ck, synthCk);
            }
          }
        }
      }
      for (const [k, rawComp] of [...composites.entries()]) {
        if (!hasExplicitModeKey(k) && containsLightDarkFn(rawComp)) {
          const ck = canonKey(k);
          set.add(ck);
          const synthKey = `${mp}.${k}`;
          const synthCk = canonKey(synthKey);
          if (!knownCanons.has(synthCk) && totalSynth < MAX_MODE_SYNTH) {
            totalSynth++;
            knownCanons.add(synthCk);
            composites.set(synthKey, rawComp);
            explicitKeyModes.set(synthCk, mp);
            if (mp === "light") registerSynthLightTwin(ck, synthCk);
          }
        }
      }
    }
    if (set.size > 0) modeAffectedCanons.set(mp, set);
  }
  const revDeps = new Map();
  const addRevDep = (depCk, edge) => {
    if (!depCk) return;
    let list = revDeps.get(depCk);
    if (!list) {
      list = [];
      revDeps.set(depCk, list);
    }
    list.push(edge);
  };
  for (const [k, target] of aliases.entries()) {
    if (hasExplicitModeKey(k)) continue;
    if (pointerRefs?.has(k) && isModePinnedPointer(pointerRefs.get(k))) continue;
    addRevDep(canonKey(target), { kind: "alias", k, ck: canonKey(k), target });
  }
  if (pointerRefs) {
    for (const [k, rawPtr] of pointerRefs.entries()) {
      if (hasExplicitModeKey(k) || isModePinnedPointer(rawPtr)) continue;
      const basePtr = resolvePointerBaseKey(rawPtr);
      if (basePtr) addRevDep(canonKey(basePtr), { kind: "ptr", k, ck: canonKey(k), rawPtr });
    }
  }
  for (const [k, rawComp] of composites.entries()) {
    if (hasExplicitModeKey(k)) continue;
    const edge = { kind: "comp", k, ck: canonKey(k), rawComp };
    const seenRefCks = new Set();
    for (const r of collectRefsInComposite(rawComp)) {
      const refCk = canonKey(r);
      if (refCk && !seenRefCks.has(refCk)) {
        seenRefCks.add(refCk);
        addRevDep(refCk, edge);
      }
    }
  }
  for (const [mp, affectedSet] of modeAffectedCanons.entries()) {
    const queue = [...affectedSet];
    for (let qi = 0; qi < queue.length; qi++) {
      const edges = revDeps.get(queue[qi]);
      if (!edges) continue;
      for (const edge of edges) {
        if (affectedSet.has(edge.ck)) continue;
        affectedSet.add(edge.ck);
        queue.push(edge.ck);
        const synthKey = `${mp}.${edge.k}`;
        const synthCk = canonKey(synthKey);
        if (!knownCanons.has(synthCk) && totalSynth < MAX_MODE_SYNTH) {
          totalSynth++;
          knownCanons.add(synthCk);
          if (edge.kind === "alias") {
            aliases.set(synthKey, edge.target);
            explicitKeyModes.set(synthCk, mp);
            if (pointerRefs && pointerRefs.has(edge.k) && !pointerRefs.has(synthKey)) {
              pointerRefs.set(synthKey, pointerRefs.get(edge.k));
            }
          } else if (edge.kind === "ptr") {
            pointerRefs.set(synthKey, edge.rawPtr);
            explicitKeyModes.set(synthCk, mp);
            if (aliases.has(edge.k) && !aliases.has(synthKey)) {
              aliases.set(synthKey, aliases.get(edge.k));
            }
          } else {
            composites.set(synthKey, edge.rawComp);
            explicitKeyModes.set(synthCk, mp);
          }
          if (mp === "light") registerSynthLightTwin(edge.ck, synthCk);
        }
      }
    }
  }
}

function getExtModes(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return null;
  const ext = hasOwn(node, "$extensions") ? node.$extensions : hasOwn(node, "extensions") ? node.extensions : null;
  if (!ext || typeof ext !== "object" || Array.isArray(ext)) return null;
  let cand = null;
  for (const mk of ["mode", "modes", "com.figma.mode", "com.figma.modes", "org.designtokens.mode"]) {
    if (hasOwn(ext, mk) && ext[mk] !== undefined && ext[mk] !== null) {
      cand = ext[mk];
      break;
    }
  }
  return cand && typeof cand === "object" && !Array.isArray(cand) && Object.keys(cand).length > 0 ? cand : null;
}

function hasNonMetaObjectChild(node) {
  return Object.entries(node).some(
    ([k, v]) =>
      !DANGEROUS_OBJ_KEYS.has(k) &&
      (!k.startsWith("$") || k === "$root") &&
      k !== "type" &&
      k !== "description" &&
      k !== "extensions" &&
      v &&
      typeof v === "object" &&
      !Array.isArray(v)
  );
}

function hasNestedTokenDescendant(obj, depth = 0, memo = new WeakMap()) {
  if (depth > MAX_TOKEN_DEPTH || !obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  if (memo.has(obj)) return memo.get(obj);
  memo.set(obj, false);
  let res = false;
  for (const [k, v] of Object.entries(obj)) {
    if (DANGEROUS_OBJ_KEYS.has(k) || (k.startsWith("$") && k !== "$root") || k === "extensions") continue;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      if (
        hasOwn(v, "$value") ||
        (hasOwn(v, "$ref") && typeof v.$ref === "string") ||
        (hasOwn(v, "value") && !isW3cDimensionObj(v)) ||
        (Boolean(getExtModes(v)) && !hasNonMetaObjectChild(v)) ||
        hasNestedTokenDescendant(v, depth + 1, memo)
      ) {
        res = true;
        break;
      }
    }
  }
  if (res || depth === 0) memo.set(obj, res);
  else memo.set(obj, res);
  return res;
}

function containsTokenRef(val, depth = 0, seen = new Set()) {
  if (depth > MAX_TOKEN_DEPTH) return false;
  if (typeof val === "string") return /\{[^}]+\}/.test(val);
  if (Array.isArray(val)) {
    if (seen.has(val)) return false;
    seen.add(val);
    return val.some((item) => containsTokenRef(item, depth + 1, seen));
  }
  if (val && typeof val === "object") {
    if (seen.has(val)) return false;
    seen.add(val);
    if (hasOwn(val, "$ref") && typeof val.$ref === "string") return true;
    return Object.entries(val).some(([k, v]) => !DANGEROUS_OBJ_KEYS.has(k) && containsTokenRef(v, depth + 1, seen));
  }
  return false;
}

function markFontWeightKey(outMap, key) {
  if (!outMap || !key) return;
  const set = outMap.__fontWeightKeys instanceof Set ? outMap.__fontWeightKeys : (outMap.__fontWeightKeys = new Set());
  set.add(key);
}

function flattenGenericTokens(
  node,
  prefix = [],
  out = new Map(),
  rawAliases = new Map(),
  compositeRaws = new Map(),
  knownModes = null,
  expanded = false,
  inheritedType = "",
  rootTree = null,
  depth = 0
) {
  if (depth > MAX_TOKEN_DEPTH) return out;
  const modeSet = knownModes || (out.__modes instanceof Set ? out.__modes : (out.__modes = new Set()));
  const numericKeys = out.__numericKeys instanceof Set ? out.__numericKeys : (out.__numericKeys = new Set());
  const nonLengthKeys = out.__nonLengthKeys instanceof Set ? out.__nonLengthKeys : (out.__nonLengthKeys = new Set());
  const pointerRefs = out.__pointerRefs instanceof Map ? out.__pointerRefs : (out.__pointerRefs = new Map());
  const rawPathSegs = out.__rawPathSegs instanceof Map ? out.__rawPathSegs : (out.__rawPathSegs = new Map());
  const explicitKeyModes = out.__explicitKeyModes instanceof Map ? out.__explicitKeyModes : (out.__explicitKeyModes = new Map());
  const nestedMemo = out.__nestedTokenMemo instanceof WeakMap ? out.__nestedTokenMemo : (out.__nestedTokenMemo = new WeakMap());
  if (!node || typeof node !== "object" || Array.isArray(node)) return out;
  if (!expanded) node = resolveDtcgExtends(node);
  const treeRoot = rootTree || node;
  if (!rootTree) out.__rawTree = treeRoot;
  const curType = String(
    (hasOwn(node, "$type") && node.$type) || (hasOwn(node, "type") && node.type) || inheritedType || ""
  ).trim();
  const hasDollarVal = hasOwn(node, "$value");
  const rawLegacyVal = hasOwn(node, "value") ? node.value : undefined;
  const siblingHasToken = Object.entries(node).some(
    ([k, v]) =>
      !DANGEROUS_OBJ_KEYS.has(k) &&
      k !== "value" &&
      (!k.startsWith("$") || k === "$root") &&
      k !== "extensions" &&
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      (hasOwn(v, "$value") ||
        (hasOwn(v, "$ref") && typeof v.$ref === "string") ||
        (hasOwn(v, "value") && !isW3cDimensionObj(v)) ||
        (Boolean(getExtModes(v)) && !hasNonMetaObjectChild(v)) ||
        hasNestedTokenDescendant(v, depth + 1, nestedMemo))
  );
  const isUnwrappedStructuredLeaf =
    prefix.length > 0 && !hasDollarVal && !siblingHasToken && isW3cStructuredValueObj(node);
  const hasLegacyLeafVal =
    !isUnwrappedStructuredLeaf &&
    !siblingHasToken &&
    hasOwn(node, "value") &&
    (rawLegacyVal === null ||
      typeof rawLegacyVal !== "object" ||
      Array.isArray(rawLegacyVal) ||
      isW3cStructuredValueObj(rawLegacyVal) ||
      (!hasOwn(rawLegacyVal, "$value") &&
        !(hasOwn(rawLegacyVal, "$ref") && typeof rawLegacyVal.$ref === "string") &&
        !hasOwn(rawLegacyVal, "value") &&
        !(Boolean(getExtModes(rawLegacyVal)) && !hasNonMetaObjectChild(rawLegacyVal)) &&
        !hasNestedTokenDescendant(rawLegacyVal, depth + 1, nestedMemo)));
  const hasVal = hasDollarVal || hasLegacyLeafVal || isUnwrappedStructuredLeaf;
  const hasRef = hasOwn(node, "$ref") && typeof node.$ref === "string";
  const extModes = getExtModes(node);
  const hasExtModeLeaf = prefix.length > 0 && Boolean(extModes) && !hasNonMetaObjectChild(node);
  if (hasVal || hasRef || hasExtModeLeaf) {
    const recordLeafVal = (targetKey, rawV, entryType = curType) => {
      if (!targetKey) return;
      const isFontWeightToken =
        /^font[-._]?weight$/i.test(String(entryType || "").trim()) || isFontWeightKeyName(targetKey);
      if (isFontWeightToken) markFontWeightKey(out, targetKey);
      if (rawV && typeof rawV === "object" && hasOwn(rawV, "$ref") && typeof rawV.$ref === "string") {
        const ptr = resolvePointerKey(rawV.$ref);
        if (ptr) rawAliases.set(targetKey, ptr);
        if (rawV.$ref.trim().startsWith("#/")) pointerRefs.set(targetKey, rawV.$ref.trim());
      } else if (typeof rawV === "string" && /^\{([^}]+)\}$/.test(rawV.trim())) {
        rawAliases.set(targetKey, normalizeKey(rawV.trim().slice(1, -1)).replace(/\.\$root$/i, ""));
      } else if ((typeof rawV === "object" && rawV !== null && containsTokenRef(rawV)) || (typeof rawV === "string" && /\{[^}]+\}/.test(rawV))) {
        compositeRaws.set(targetKey, rawV);
      } else {
        const norm = normalizeTokenValue(rawV, isFontWeightToken);
        if (norm !== null) {
          out.set(targetKey, norm);
          if (NON_LENGTH_TOKEN_TYPE_RE.test(String(entryType || "").trim()) || NON_LENGTH_TOKEN_KEY_RE.test(targetKey)) {
            nonLengthKeys.add(targetKey);
          }
          if (
            typeof rawV === "number" &&
            Number.isFinite(rawV) &&
            !NON_LENGTH_TOKEN_TYPE_RE.test(String(entryType || "").trim()) &&
            !NON_LENGTH_TOKEN_KEY_RE.test(targetKey)
          ) {
            numericKeys.add(targetKey);
          }
        }
      }
    };
    const v = hasDollarVal ? node.$value : isUnwrappedStructuredLeaf ? node : hasLegacyLeafVal ? node.value : null;
    const key = normalizeKey(prefix.join("."));
    if (key) {
      rawPathSegs.set(canonKey(key), splitRawPathSegs(prefix));
      if (hasRef) {
        if (/^font[-._]?weight$/i.test(curType) || isFontWeightKeyName(key)) {
          markFontWeightKey(out, key);
        }
        const ptr = resolvePointerKey(node.$ref);
        if (ptr) rawAliases.set(key, ptr);
        if (node.$ref.trim().startsWith("#/")) pointerRefs.set(key, node.$ref.trim());
      } else if (hasVal) {
        recordLeafVal(key, v, curType);
      }
      if (extModes) {
        const extModeOrigin = out.__extModeOrigin instanceof Map ? out.__extModeOrigin : (out.__extModeOrigin = new Map());
        const extModeLightTwins =
          out.__extModeLightTwins instanceof Map ? out.__extModeLightTwins : (out.__extModeLightTwins = new Map());
        for (const [mKey, mRaw] of Object.entries(extModes)) {
          if (DANGEROUS_OBJ_KEYS.has(mKey)) continue;
          const cleanMode = normalizeKey(mKey);
          if (!cleanMode) continue;
          modeSet.add(cleanMode);
          const keyBaseForMode = /^(?:light|dark)\./i.test(key) ? key.replace(/^(?:light|dark)\./i, "") : key;
          const modeLeafKey = key.startsWith(`${cleanMode}.`) ? key : `${cleanMode}.${keyBaseForMode}`;
          explicitKeyModes.set(canonKey(modeLeafKey), cleanMode.toLowerCase());
          if ((hasVal || hasRef) && cleanMode === "light" && modeLeafKey !== key) {
            const cBase = canonKey(key);
            const cLight = canonKey(modeLeafKey);
            if (cBase && cLight && cBase !== cLight) {
              extModeLightTwins.set(cBase, cLight);
              extModeLightTwins.set(cLight, cBase);
            }
          }
          const srcFmM = /^(light|dark)\./i.exec(key);
          if (srcFmM && cleanMode !== "light" && cleanMode !== "dark") {
            extModeOrigin.set(canonKey(modeLeafKey), srcFmM[1].toLowerCase());
          }
          const isWrap =
            mRaw &&
            typeof mRaw === "object" &&
            !Array.isArray(mRaw) &&
            (hasOwn(mRaw, "$value") || (hasOwn(mRaw, "value") && !isW3cStructuredValueObj(mRaw)));
          const unwrapped = isWrap
            ? hasOwn(mRaw, "$value")
              ? mRaw.$value
              : mRaw.value
            : mRaw;
          const modeEntryType = isWrap
            ? String((hasOwn(mRaw, "$type") && mRaw.$type) || (hasOwn(mRaw, "type") && mRaw.type) || curType || "").trim()
            : curType;
          recordLeafVal(modeLeafKey, unwrapped, modeEntryType);
        }
      }
    }
    return out;
  }
  for (const [k, v] of Object.entries(node)) {
    if (DANGEROUS_OBJ_KEYS.has(k)) continue;
    if (k === "$root" && v && typeof v === "object" && !Array.isArray(v)) {
      const parentExt = hasOwn(node, "$extensions") ? node.$extensions : hasOwn(node, "extensions") ? node.extensions : null;
      const rootExt = hasOwn(v, "$extensions") ? v.$extensions : hasOwn(v, "extensions") ? v.extensions : null;
      let mergedExt = parentExt;
      if (parentExt && typeof parentExt === "object" && !Array.isArray(parentExt) && rootExt && typeof rootExt === "object" && !Array.isArray(rootExt)) {
        const safeParent = cloneSafeDtcgValue(parentExt);
        const safeRoot = cloneSafeDtcgValue(rootExt);
        mergedExt = { ...safeParent, ...safeRoot };
        for (const mk of ["mode", "modes", "com.figma.mode", "com.figma.modes", "org.designtokens.mode"]) {
          if (
            hasOwn(safeParent, mk) &&
            safeParent[mk] &&
            typeof safeParent[mk] === "object" &&
            !Array.isArray(safeParent[mk]) &&
            hasOwn(safeRoot, mk) &&
            safeRoot[mk] &&
            typeof safeRoot[mk] === "object" &&
            !Array.isArray(safeRoot[mk])
          ) {
            mergedExt[mk] = { ...safeParent[mk], ...safeRoot[mk] };
          }
        }
      }
      const mergedRoot =
        mergedExt && typeof mergedExt === "object" && !Array.isArray(mergedExt)
          ? { ...cloneSafeDtcgValue(v), $extensions: cloneSafeDtcgValue(mergedExt) }
          : v;
      flattenGenericTokens(mergedRoot, [...prefix], out, rawAliases, compositeRaws, modeSet, true, curType, treeRoot, depth + 1);
      continue;
    }
    if (k.startsWith("$") || k === "extensions") continue;
    if ((k === "type" || k === "description") && (v == null || typeof v !== "object")) continue;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      flattenGenericTokens(v, [...prefix, k], out, rawAliases, compositeRaws, modeSet, true, curType, treeRoot, depth + 1);
    } else if (
      Array.isArray(v) &&
      v.length > 0 &&
      (v.every((x) => typeof x === "string" && x.trim().length > 0) ||
        v.every((x) => typeof x === "number" && Number.isFinite(x)) ||
        v.every(
          (x) =>
            isShadowTokenObj(x) ||
            (typeof x === "string" && (looksLikeShadow(x) || /\{[^}]+\}/.test(x))) ||
            (x && typeof x === "object" && !Array.isArray(x) && containsTokenRef(x))
        ))
    ) {
      const key = normalizeKey([...prefix, k].join("."));
      if (key) {
        rawPathSegs.set(canonKey(key), splitRawPathSegs([...prefix, k]));
        if (containsTokenRef(v)) {
          compositeRaws.set(key, v);
        } else {
          const norm = normalizeValue(v);
          if (norm !== null) out.set(key, norm);
        }
      }
    } else if (v != null && (typeof v === "string" || typeof v === "number")) {
      const key = normalizeKey([...prefix, k].join("."));
      if (key) rawPathSegs.set(canonKey(key), splitRawPathSegs([...prefix, k]));
      const isFontWeightToken = Boolean(key && (/^font[-._]?weight$/i.test(curType) || isFontWeightKeyName(key)));
      if (isFontWeightToken) markFontWeightKey(out, key);
      const str = String(v).trim();
      if (/^\{([^}]+)\}$/.test(str)) {
        rawAliases.set(key, normalizeKey(str.slice(1, -1)).replace(/\.\$root$/i, ""));
      } else if (/\{[^}]+\}/.test(str)) {
        compositeRaws.set(key, str);
      } else {
        const norm = normalizeTokenValue(str, isFontWeightToken);
        out.set(key, norm);
        if (NON_LENGTH_TOKEN_TYPE_RE.test(curType) || NON_LENGTH_TOKEN_KEY_RE.test(key)) {
          nonLengthKeys.add(key);
        }
        if (
          typeof v === "number" &&
          Number.isFinite(v) &&
          !NON_LENGTH_TOKEN_TYPE_RE.test(curType) &&
          !NON_LENGTH_TOKEN_KEY_RE.test(key)
        ) {
          numericKeys.add(key);
        }
      }
    }
  }
  return out;
}

function resolveAliases(valuesMap, aliasesMap, fallbacksMap = new Map(), compositeRaws = null, options = {}) {
  const defaultMode = options?.defaultMode === "light" || options?.defaultMode === "dark" ? options.defaultMode : null;
  const overrideCanonKeys = new Set([...(options?.overrideKeys || [])].map(canonKey));
  const canonValues = new Map();
  const modeResolvedCache = new Map();
  const canonAliases = new Map();
  const canonFallbacks = new Map();
  const canonComposites = new Map();
  const rawTree = valuesMap.__rawTree || null;
  const pointerRefs = valuesMap.__pointerRefs instanceof Map ? valuesMap.__pointerRefs : null;
  const canonPointerRefs = new Map();
  for (const [k, v] of valuesMap.entries()) {
    const ck = canonKey(k);
    if (!canonValues.has(ck)) canonValues.set(ck, v);
  }
  for (const [k, t] of aliasesMap.entries()) {
    const ck = canonKey(k);
    if (!canonAliases.has(ck)) canonAliases.set(ck, canonKey(t));
  }
  if (pointerRefs) {
    for (const [k, pRef] of pointerRefs.entries()) {
      const ck = canonKey(k);
      if (!canonPointerRefs.has(ck)) canonPointerRefs.set(ck, pRef);
    }
  }
  for (const [k, fb] of fallbacksMap.entries()) {
    const ck = canonKey(k);
    if (!canonFallbacks.has(ck)) canonFallbacks.set(ck, fb);
  }
  if (compositeRaws) {
    for (const [k, rawV] of compositeRaws.entries()) {
      const ck = canonKey(k);
      if (!canonComposites.has(ck)) canonComposites.set(ck, rawV);
    }
  }

  const knownModes = new Set(["light", "dark"]);
  if (valuesMap.__modes instanceof Set) {
    for (const m of valuesMap.__modes) knownModes.add(canonKey(m));
  }
  const extModeOrigin = valuesMap.__extModeOrigin instanceof Map ? valuesMap.__extModeOrigin : null;
  const allCanonKeys = new Set([
    ...canonValues.keys(),
    ...canonAliases.keys(),
    ...canonComposites.keys(),
    ...canonPointerRefs.keys(),
  ]);
  const modeDetector = buildStructuralModeDetector(valuesMap.__rawPathSegs, valuesMap.__explicitKeyModes, knownModes, allCanonKeys);
  const findModeSeg = (k, allowLeaf = false) => modeDetector.findKeyModeHit(k, allowLeaf)?.mode || "";
  const pointerValCache = new Map();
  let expansionSteps = 0;
  let cycleHits = 0;
  const MAX_EXPANSION_STEPS = 50_000;
  const MAX_EXPANDED_LEN = 16_384;
  const resolvePointerDirectVal = (refStr, modeHintKey, nextStack, reqMode = null) => {
    if (!rawTree || typeof refStr !== "string") return null;
    const effReqMode = reqMode === "light" || reqMode === "dark" ? reqMode : null;
    const hintMode = findModeSeg(modeHintKey, true).toLowerCase();
    const trimmedRef = refStr.trim();
    const originFm = extModeOrigin ? extModeOrigin.get(canonKey(modeHintKey)) || null : null;
    const ptrCacheKey = `${effReqMode || ""}\0${hintMode}\0${originFm || ""}\0${trimmedRef}`;
    if (pointerValCache.has(ptrCacheKey)) return pointerValCache.get(ptrCacheKey);
    const ptrStackKey = `$ref\0${effReqMode || ""}\0${hintMode}\0${trimmedRef}`;
    if (nextStack.includes(ptrStackKey)) {
      cycleHits++;
      return null;
    }
    if (nextStack.length > 32 || ++expansionSteps > MAX_EXPANSION_STEPS) return null;
    const ptrStack = [...nextStack, ptrStackKey];
    const cBefore = cycleHits;
    const cachePointerResult = (res) => {
      if (cycleHits === cBefore && expansionSteps <= MAX_EXPANSION_STEPS) {
        pointerValCache.set(ptrCacheKey, res);
      }
      return res;
    };
    const isHashPtr = trimmedRef.startsWith("#/");
    const segs = isHashPtr ? trimmedRef.slice(2).split("/").filter(Boolean) : [];
    const cutIdx = segs.findIndex(
      (seg, idx) => idx > 0 && (seg === "$value" || seg === "value" || seg === "$extensions" || seg === "extensions")
    );
    const baseLen = cutIdx > 0 ? cutIdx : segs.length;
    const baseSegs = segs.slice(0, baseLen);
    const isRefModeExplicit = baseSegs.length > 0 && Boolean(modeDetector.findInRawSegs(baseSegs, false));
    const tryPtrWithMode = (mk) => {
      if (segs.length === 0) return undefined;
      const cands = [`#/${mk}/${segs.join("/")}`];
      for (let d = 1; d < baseLen; d++) {
        cands.push(`#/${[...segs.slice(0, d), mk, ...segs.slice(d)].join("/")}`);
      }
      if (baseLen >= 1) {
        cands.push(`#/${[...segs.slice(0, baseLen), mk, ...segs.slice(baseLen)].join("/")}`);
      }
      for (const cand of cands) {
        const v = resolveJsonPointerInTree(cand, rawTree);
        if (v !== undefined) return v;
      }
      if (cutIdx > 0 && (segs[cutIdx] === "$value" || segs[cutIdx] === "value")) {
        const subTail = segs.slice(cutIdx + 1);
        for (const extKey of ["$extensions", "extensions"]) {
          for (const modeKey of ["mode", "modes", "com.figma.mode", "com.figma.modes", "org.designtokens.mode"]) {
            const v = resolveJsonPointerInTree(`#/${[...baseSegs, extKey, modeKey, mk, ...subTail].join("/")}`, rawTree);
            if (v !== undefined) return v;
          }
        }
      }
      return undefined;
    };
    const modeFallback = hintMode || effReqMode;
    let ptrVal;
    if (isHashPtr && !isRefModeExplicit && modeFallback) {
      ptrVal = tryPtrWithMode(modeFallback);
      if (ptrVal === undefined && originFm && originFm !== modeFallback) {
        ptrVal = tryPtrWithMode(originFm);
      }
      if (ptrVal === undefined) {
        ptrVal = resolveJsonPointerInTree(refStr, rawTree);
      }
    } else {
      ptrVal = resolveJsonPointerInTree(refStr, rawTree);
      if (ptrVal === undefined && isHashPtr && !isRefModeExplicit) {
        for (const mk of ["light", "dark"]) {
          ptrVal = tryPtrWithMode(mk);
          if (ptrVal !== undefined) break;
        }
      }
    }
    if (ptrVal === undefined) return cachePointerResult(null);
    const substituted = substituteRefs(ptrVal, ptrStack, modeHintKey, effReqMode);
    if (typeof substituted === "string" && substituted.length > MAX_EXPANDED_LEN) {
      return cachePointerResult(null);
    }
    if (substituted && typeof substituted === "object" && !Array.isArray(substituted) && typeof substituted.$ref === "string") {
      return cachePointerResult(null);
    }
    const evalMode = hintMode === "light" || hintMode === "dark" ? hintMode : effReqMode;
    const normRes = normalizeValue(substituted, evalMode);
    if (typeof normRes === "string" && normRes.length > MAX_EXPANDED_LEN) return cachePointerResult(null);
    return cachePointerResult(normRes);
  };
  const hasRegisteredKey = (candKey) => {
    const cc = canonKey(candKey);
    return (
      valuesMap.has(candKey) ||
      canonValues.has(cc) ||
      aliasesMap.has(candKey) ||
      canonAliases.has(cc) ||
      Boolean(compositeRaws && (compositeRaws.has(candKey) || canonComposites.has(cc))) ||
      Boolean(pointerRefs && (pointerRefs.has(candKey) || canonPointerRefs.has(cc)))
    );
  };
  const isCandidateInMode = (candKey, mk) =>
    hasRegisteredKey(candKey) && canonKey(findModeSeg(candKey, true)).toLowerCase() === canonKey(mk).toLowerCase();
  const tryModeTargets = (rawTarget, modeHintKey, nextStack, reqMode = null) => {
    if (!rawTarget) return null;
    const isModeExplicit = Boolean(findModeSeg(rawTarget, false));
    const hintSeg = findModeSeg(modeHintKey, true);
    const keyMode = hintSeg ? hintSeg.toLowerCase() : null;
    const effReqMode = reqMode === "light" || reqMode === "dark" ? reqMode : (keyMode === "light" || keyMode === "dark" ? keyMode : null);
    const tryMode = keyMode || effReqMode;
    const originFm = extModeOrigin ? extModeOrigin.get(canonKey(modeHintKey)) || null : null;
    const tryWithMode = (mk) => {
      const prefCand = `${mk}.${rawTarget}`;
      if (isCandidateInMode(prefCand, mk)) {
        const found = resolveOne(prefCand, nextStack);
        if (found !== null) return found;
      }
      for (let dotIdx = rawTarget.indexOf("."); dotIdx !== -1; dotIdx = rawTarget.indexOf(".", dotIdx + 1)) {
        const midCand = `${rawTarget.slice(0, dotIdx)}.${mk}.${rawTarget.slice(dotIdx + 1)}`;
        if (isCandidateInMode(midCand, mk)) {
          const found = resolveOne(midCand, nextStack);
          if (found !== null) return found;
        }
      }
      const sufCand = `${rawTarget}.${mk}`;
      if (isCandidateInMode(sufCand, mk)) return resolveOne(sufCand, nextStack);
      return null;
    };
    if (!isModeExplicit && tryMode && !overrideCanonKeys.has(canonKey(rawTarget))) {
      let found = null;
      if (!originFm) {
        found = tryWithMode(tryMode);
      } else {
        const candKey = `${tryMode}.${rawTarget}`;
        const targetOrigin = extModeOrigin.get(canonKey(candKey)) || null;
        if ((!targetOrigin || targetOrigin === originFm) && isCandidateInMode(candKey, tryMode)) {
          found = resolveOne(candKey, nextStack);
        }
        if (found === null) {
          for (let dotIdx = rawTarget.indexOf("."); dotIdx !== -1; dotIdx = rawTarget.indexOf(".", dotIdx + 1)) {
            const midCand = `${rawTarget.slice(0, dotIdx)}.${tryMode}.${rawTarget.slice(dotIdx + 1)}`;
            const midOrigin = extModeOrigin.get(canonKey(midCand)) || null;
            if ((!midOrigin || midOrigin === originFm) && isCandidateInMode(midCand, tryMode)) {
              found = resolveOne(midCand, nextStack);
              if (found !== null) break;
            }
          }
        }
        if (found === null) {
          const sufCand = `${rawTarget}.${tryMode}`;
          const sufOrigin = extModeOrigin.get(canonKey(sufCand)) || null;
          if ((!sufOrigin || sufOrigin === originFm) && isCandidateInMode(sufCand, tryMode)) {
            found = resolveOne(sufCand, nextStack);
          }
        }
      }
      if (found !== null) return found;
      if (originFm && originFm !== tryMode) {
        found = tryWithMode(originFm);
        if (found !== null) return found;
      }
    }
    let found = resolveOne(rawTarget, nextStack, effReqMode);
    if (found === null && !isModeExplicit) {
      const modeCandidates = tryMode ? [] : ["light", "dark"];
      for (const mk of modeCandidates) {
        found = tryWithMode(mk);
        if (found !== null) break;
      }
    }
    return found;
  };

  const makeSafeLdSentinel = (text, base = "\u0001LD") => {
    let tag = base;
    let n = 0;
    const s = String(text || "");
    while (s.includes(`${tag}:`)) {
      tag = `${base}_${++n}`;
    }
    const re = new RegExp(`${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d+)\u0001`, "g");
    return { format: (idx) => `${tag}:${idx}\u0001`, re };
  };

  const substituteRefs = (rawVal, nextStack, modeHintKey, reqMode = null) => {
    if (++expansionSteps > MAX_EXPANSION_STEPS) return rawVal;
    if (typeof rawVal === "string") {
      if (rawVal.length > MAX_EXPANDED_LEN) return rawVal;
      const reqLdMode = reqMode === "light" || reqMode === "dark" ? reqMode : null;
      const effRawVal =
        reqLdMode && /\blight-dark\s*\(/i.test(rawVal) ? resolveEmbeddedLightDark(rawVal, reqLdMode) : rawVal;
      const trimmed = effRawVal.trim();
      if (/^\{([^}]+)\}$/.test(trimmed)) {
        const targetKey = normalizeKey(trimmed.slice(1, -1)).replace(/\.\$root$/i, "");
        const resolved = tryModeTargets(targetKey, modeHintKey, nextStack, reqLdMode);
        if (typeof resolved === "string" && resolved.length > MAX_EXPANDED_LEN) return effRawVal;
        return resolved !== null ? resolved : effRawVal;
      }
      const boundedReplaceRefs = (str, hintKey, modeArg) => {
        let len = str.length;
        let aborted = false;
        const out = str.replace(/\{([^}]+)\}/g, (full, inner) => {
          if (aborted || expansionSteps > MAX_EXPANSION_STEPS) {
            aborted = true;
            return full;
          }
          const tk = normalizeKey(inner).replace(/\.\$root$/i, "");
          const resolved = tryModeTargets(tk, hintKey, nextStack, modeArg);
          if (resolved === null) return full;
          const rep = String(resolved);
          len += rep.length - full.length;
          if (len > MAX_EXPANDED_LEN) {
            aborted = true;
            return full;
          }
          return rep;
        });
        return aborted || out.length > MAX_EXPANDED_LEN ? null : out;
      };
      if (/\blight-dark\s*\(/i.test(effRawVal)) {
        const existingMode = findModeSeg(modeHintKey, true).toLowerCase();
        const hintCanon = modeHintKey ? canonKey(modeHintKey) : "";
        const strippedHint = modeHintKey ? String(modeHintKey).replace(/^(?:light|dark)\./i, "") : "";
        const ldSentinel = makeSafeLdSentinel(effRawVal);
        const ldReplacements = [];
        const skeleton = mapEmbeddedLightDark(effRawVal, (branchExpr, bMode) => {
          const effMode = existingMode === "light" || existingMode === "dark" ? existingMode : bMode;
          const effHint = existingMode ? modeHintKey : strippedHint ? `${bMode}.${strippedHint}` : bMode;
          const branchStack =
            !existingMode && hintCanon && nextStack.length > 0 && nextStack[nextStack.length - 1] === hintCanon
              ? [...nextStack.slice(0, -1), `${bMode}\0${hintCanon}`]
              : nextStack;
          const res = substituteRefs(branchExpr, branchStack, effHint, effMode);
          const idx = ldReplacements.length;
          ldReplacements.push(String(res ?? branchExpr));
          return ldSentinel.format(idx);
        });
        const outerResolved = boundedReplaceRefs(skeleton, modeHintKey, reqLdMode);
        if (outerResolved === null) return effRawVal;
        let finalLen = outerResolved.length;
        let ldAborted = false;
        const joined = outerResolved.replace(ldSentinel.re, (full, idx) => {
          const idxNum = Number(idx);
          if (!hasOwn(ldReplacements, idxNum)) return full;
          const seg = ldReplacements[idxNum];
          finalLen += seg.length - full.length;
          if (finalLen > MAX_EXPANDED_LEN) {
            ldAborted = true;
            return full;
          }
          return seg;
        });
        return ldAborted || joined.length > MAX_EXPANDED_LEN ? effRawVal : joined;
      }
      const simpleOut = boundedReplaceRefs(effRawVal, modeHintKey, reqLdMode);
      return simpleOut !== null ? simpleOut : effRawVal;
    }
    if (Array.isArray(rawVal)) return rawVal.map((item) => substituteRefs(item, nextStack, modeHintKey, reqMode));
    if (rawVal && typeof rawVal === "object") {
      if (typeof rawVal.$ref === "string") {
        const ptrStr = rawVal.$ref.trim();
        const isExtPointer = /\/\$?extensions\//i.test(ptrStr);
        const hasDeepSubPath =
          /\/\$?value\/.+/i.test(ptrStr) ||
          /\/(?:mode|modes|com\.figma\.modes?|org\.designtokens\.mode)\/[^/]+\/.+/i.test(ptrStr);
        if (hasDeepSubPath) {
          const directPtr = resolvePointerDirectVal(ptrStr, modeHintKey, nextStack, reqMode);
          return directPtr !== null ? directPtr : rawVal;
        }
        const ptr = resolvePointerKey(rawVal.$ref);
        if (isExtPointer) {
          if (ptr) {
            const exactExt = resolveOne(ptr, nextStack, reqMode);
            if (exactExt !== null) return exactExt;
          }
          const directPtr = resolvePointerDirectVal(ptrStr, modeHintKey, nextStack, reqMode);
          return directPtr !== null ? directPtr : rawVal;
        }
        if (ptr) {
          const resolved = tryModeTargets(ptr, modeHintKey, nextStack, reqMode);
          if (resolved !== null) return resolved;
        }
        const directPtr = resolvePointerDirectVal(ptrStr, modeHintKey, nextStack, reqMode);
        if (directPtr !== null) return directPtr;
      }
      const copy = {};
      for (const [ck2, cv2] of Object.entries(rawVal)) {
        if (DANGEROUS_OBJ_KEYS.has(ck2)) continue;
        copy[ck2] = substituteRefs(cv2, nextStack, modeHintKey, reqMode);
      }
      return copy;
    }
    return rawVal;
  };

  const resolveCssVarsInComposite = (rawStr, nextStack, modeHintKey = "", reqMode = null) => {
    const s = String(rawStr || "");
    if (++expansionSteps > MAX_EXPANSION_STEPS || s.length > MAX_EXPANDED_LEN) return s;
    const reqLdMode = reqMode === "light" || reqMode === "dark" ? reqMode : null;
    const effStr = reqLdMode && /\blight-dark\s*\(/i.test(s) ? resolveEmbeddedLightDark(s, reqLdMode) : s;
    const resolveLinearCssVars = (linStr, linStack, linHint, linMode) => {
      if (linStr.length > MAX_EXPANDED_LEN || expansionSteps > MAX_EXPANSION_STEPS) return linStr;
      let out = "";
      let i = 0;
      while (i < linStr.length) {
        const m = /\bvar\(/i.exec(linStr.slice(i));
        if (!m) {
          out += linStr.slice(i);
          break;
        }
        const start = i + m.index;
        out += linStr.slice(i, start);
        if (out.length > MAX_EXPANDED_LEN) return linStr;
        let j = start + m[0].length;
        let d = 1;
        let q = null;
        let commaIdx = -1;
        while (j < linStr.length && d > 0) {
          const c = linStr[j];
          if (q) {
            if (c === "\\" && j + 1 < linStr.length) { j += 2; continue; }
            if (c === q) q = null;
          } else if (c === '"' || c === "'") q = c;
          else if (c === "(") d++;
          else if (c === ")") d--;
          else if (c === "," && d === 1 && commaIdx === -1) commaIdx = j;
          j++;
        }
        if (d !== 0) {
          out += linStr.slice(start);
          break;
        }
        const closeIdx = j - 1;
        const bodyStart = start + m[0].length;
        const namePart = (commaIdx === -1 ? linStr.slice(bodyStart, closeIdx) : linStr.slice(bodyStart, commaIdx)).trim();
        const fbPart = commaIdx === -1 ? null : linStr.slice(commaIdx + 1, closeIdx).trim();
        const nameM = /^--([a-zA-Z0-9_-]+)$/.exec(namePart);
        let resolved = null;
        if (nameM) {
          const rawName = nameM[1];
          const vLower = rawName.toLowerCase();
          resolved =
            tryModeTargets(normalizeKey(rawName.replaceAll("-", ".")), linHint, linStack, linMode) ??
            tryModeTargets(normalizeKey(rawName), linHint, linStack, linMode) ??
            tryModeTargets(normalizeKey(vLower.replaceAll("-", ".")), linHint, linStack, linMode) ??
            tryModeTargets(normalizeKey(vLower), linHint, linStack, linMode);
        }
        if (resolved === null && fbPart !== null) {
          resolved = resolveCssVarsInComposite(fbPart, linStack, linHint, linMode);
        }
        const piece = resolved !== null ? String(resolved) : linStr.slice(start, j);
        if (out.length + piece.length > MAX_EXPANDED_LEN) return linStr;
        out += piece;
        i = j;
      }
      return out.length > MAX_EXPANDED_LEN ? linStr : out;
    };
    if (/\blight-dark\s*\(/i.test(effStr)) {
      const existingMode = findModeSeg(modeHintKey, true).toLowerCase();
      const hintCanon = modeHintKey ? canonKey(modeHintKey) : "";
      const strippedHint = modeHintKey ? String(modeHintKey).replace(/^(?:light|dark)\./i, "") : "";
      const ldSentinel = makeSafeLdSentinel(effStr);
      const ldReplacements = [];
      const skeleton = mapEmbeddedLightDark(effStr, (branchExpr, bMode) => {
        const effMode = existingMode === "light" || existingMode === "dark" ? existingMode : bMode;
        const effHint = existingMode ? modeHintKey : strippedHint ? `${bMode}.${strippedHint}` : bMode;
        const branchStack =
          !existingMode && hintCanon && nextStack.length > 0 && nextStack[nextStack.length - 1] === hintCanon
            ? [...nextStack.slice(0, -1), `${bMode}\0${hintCanon}`]
            : nextStack;
        const res = resolveCssVarsInComposite(branchExpr, branchStack, effHint, effMode);
        const idx = ldReplacements.length;
        ldReplacements.push(String(res ?? branchExpr));
        return ldSentinel.format(idx);
      });
      const MAX_COMP_LEN = 32_768;
      const outerResolved = resolveLinearCssVars(skeleton, nextStack, modeHintKey, reqLdMode);
      let totalLen = 0;
      let capped = false;
      const expanded = outerResolved.replace(ldSentinel.re, (full, idx) => {
        const idxNum = Number(idx);
        if (!hasOwn(ldReplacements, idxNum)) return full;
        const rep = ldReplacements[idxNum];
        if (capped) return "";
        if (totalLen + rep.length > MAX_COMP_LEN) {
          capped = true;
          return rep.slice(0, Math.max(0, MAX_COMP_LEN - totalLen));
        }
        totalLen += rep.length;
        return rep;
      });
      return expanded.length > MAX_COMP_LEN ? expanded.slice(0, MAX_COMP_LEN) : expanded;
    }
    return resolveLinearCssVars(effStr, nextStack, modeHintKey, reqLdMode);
  };

  const resolveOne = (key, stack = [], reqMode = null) => {
    const ck = canonKey(key);
    const modeSeg = findModeSeg(key, true).toLowerCase();
    const ownMode = modeSeg === "light" || modeSeg === "dark" ? modeSeg : null;
    const reqLdMode = reqMode === "light" || reqMode === "dark" ? reqMode : null;
    const evalMode = ownMode || reqLdMode;
    const isModeScopedCall = Boolean(reqLdMode && !ownMode);
    const mCacheKey = isModeScopedCall ? `${evalMode}\0${ck}` : null;
    if (isModeScopedCall) {
      if (modeResolvedCache.has(mCacheKey)) return modeResolvedCache.get(mCacheKey);
      if (valuesMap.has(key) || canonValues.has(ck)) {
        const existing = valuesMap.has(key) ? valuesMap.get(key) : canonValues.get(ck);
        if (typeof existing === "string" && /\blight-dark\s*\(/i.test(existing)) {
          const collapsed = normalizeValue(resolveEmbeddedLightDark(existing, evalMode), evalMode);
          if (collapsed !== null) modeResolvedCache.set(mCacheKey, collapsed);
          return collapsed;
        }
        return existing;
      }
    } else {
      if (valuesMap.has(key)) return valuesMap.get(key);
      if (canonValues.has(ck)) return canonValues.get(ck);
    }
    const stackKey = evalMode ? `${evalMode}\0${ck}` : ck;
    if (stack.length >= 128 || stack.includes(stackKey)) {
      if (stack.includes(stackKey)) cycleHits++;
      return null;
    }
    if (++expansionSteps > MAX_EXPANSION_STEPS) return null;
    const nextStack = [...stack, stackKey];
    if (compositeRaws && (compositeRaws.has(key) || canonComposites.has(ck))) {
      const rawComp = compositeRaws.has(key) ? compositeRaws.get(key) : canonComposites.get(ck);
      if (rawComp && typeof rawComp === "object" && typeof rawComp.__cssVarComposite === "string") {
        const substituted = resolveCssVarsInComposite(rawComp.__cssVarComposite, nextStack, key, evalMode);
        const norm = typeof substituted === "string" && substituted.length > MAX_EXPANDED_LEN ? null : normalizeValue(substituted, evalMode);
        if (norm !== null && !(typeof norm === "string" && norm.length > MAX_EXPANDED_LEN)) {
          if (isModeScopedCall) modeResolvedCache.set(mCacheKey, norm);
          else {
            valuesMap.set(key, norm);
            canonValues.set(ck, norm);
          }
          return norm;
        }
        return null;
      }
      const preSub =
        typeof rawComp === "string" && evalMode && /\blight-dark\s*\(/i.test(rawComp)
          ? resolveEmbeddedLightDark(rawComp, evalMode)
          : rawComp;
      const substituted = substituteRefs(preSub, nextStack, key, evalMode);
      const norm = typeof substituted === "string" && substituted.length > MAX_EXPANDED_LEN ? null : normalizeValue(substituted, evalMode);
      if (norm !== null && !(typeof norm === "string" && norm.length > MAX_EXPANDED_LEN)) {
        if (isModeScopedCall) modeResolvedCache.set(mCacheKey, norm);
        else {
          valuesMap.set(key, norm);
          canonValues.set(ck, norm);
        }
        return norm;
      }
      return null;
    }
    const finalizeVal = (rawRes) => {
      let outVal = rawRes;
      if (evalMode && typeof outVal === "string" && /\blight-dark\s*\(/i.test(outVal)) {
        outVal = normalizeValue(resolveEmbeddedLightDark(outVal, evalMode), evalMode);
      }
      if (typeof outVal === "string" && outVal.length > MAX_EXPANDED_LEN) return null;
      if (outVal !== null) {
        if (isModeScopedCall) modeResolvedCache.set(mCacheKey, outVal);
        else canonValues.set(ck, outVal);
      }
      return outVal;
    };
    const target = aliasesMap.get(key) ?? canonAliases.get(ck);
    const rawPtr = (pointerRefs && pointerRefs.get(key)) ?? canonPointerRefs.get(ck) ?? null;
    const isExtPointer = Boolean(rawPtr && /\/\$?extensions\//i.test(rawPtr));
    const hasDeepSubPath = Boolean(
      rawPtr &&
        (/\/\$?value\/.+/i.test(rawPtr) ||
          /\/(?:mode|modes|com\.figma\.modes?|org\.designtokens\.mode)\/[^/]+\/.+/i.test(rawPtr))
    );
    if (hasDeepSubPath) {
      return finalizeVal(resolvePointerDirectVal(rawPtr, key, nextStack, evalMode));
    }
    if (isExtPointer) {
      let val = target ? resolveOne(target, nextStack, evalMode) : null;
      if (val === null) val = resolvePointerDirectVal(rawPtr, key, nextStack, evalMode);
      return finalizeVal(val);
    }
    let val = target ? tryModeTargets(target, key, nextStack, evalMode) : null;
    if (val === null && rawPtr) {
      val = resolvePointerDirectVal(rawPtr, key, nextStack, evalMode);
    }
    if (val === null) {
      const fbChain = fallbacksMap.get(key) ?? canonFallbacks.get(ck);
      const steps = Array.isArray(fbChain) ? fbChain : fbChain ? [fbChain] : [];
      for (const step of steps) {
        val = step.alias ? tryModeTargets(step.alias, key, nextStack, evalMode) : step.literal ?? null;
        if (val !== null) break;
      }
    }
    return finalizeVal(val);
  };
  for (const k of new Set([...aliasesMap.keys(), ...(pointerRefs ? pointerRefs.keys() : [])])) {
    const keyMode = findModeSeg(k, true).toLowerCase();
    const val = resolveOne(k, [], keyMode ? null : defaultMode);
    if (val !== null) {
      valuesMap.set(k, val);
      if (!keyMode && defaultMode) canonValues.set(canonKey(k), val);
    }
  }
  if (compositeRaws) {
    for (const k of compositeRaws.keys()) {
      const keyMode = findModeSeg(k, true).toLowerCase();
      const val = resolveOne(k, [], keyMode ? null : defaultMode);
      if (val !== null && !valuesMap.has(k)) {
        valuesMap.set(k, val);
        if (!keyMode && defaultMode) canonValues.set(canonKey(k), val);
      }
    }
  }
  const propagateFlagSet = (keysProp, canonProp, skipRe = null) => {
    const kSet = valuesMap[keysProp];
    if (!(kSet instanceof Set)) return;
    const cSet = new Set([...kSet].map(canonKey));
    const matchesTarget = (rawT, modeSeg) => {
      const ct = canonKey(rawT);
      if (cSet.has(ct)) return true;
      if (modeSeg && (cSet.has(`${modeSeg}.${ct}`) || cSet.has(`${ct}.${modeSeg}`))) return true;
      return cSet.has(`light.${ct}`) || cSet.has(`dark.${ct}`) || cSet.has(`${ct}.light`) || cSet.has(`${ct}.dark`);
    };
    let chg = true;
    for (let pass = 0; pass < 16 && chg; pass++) {
      chg = false;
      for (const [k, rawTarget] of aliasesMap.entries()) {
        const ck = canonKey(k);
        if (cSet.has(ck) || (skipRe && skipRe.test(k))) continue;
        const modeSeg = findModeSeg(k, true).toLowerCase();
        if (matchesTarget(rawTarget, modeSeg)) {
          cSet.add(ck);
          kSet.add(k);
          chg = true;
        }
      }
    }
    valuesMap[canonProp] = cSet;
  };
  propagateFlagSet("__numericKeys", "__numericCanons", NON_LENGTH_TOKEN_KEY_RE);
  propagateFlagSet("__nonLengthKeys", "__nonLengthCanons", null);
  propagateFlagSet("__fontWeightKeys", "__fontWeightCanons", null);
}

function parseFigmaRestVariablesPayload(raw, out) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const container =
    hasOwn(raw, "meta") && raw.meta && typeof raw.meta === "object" && !Array.isArray(raw.meta) && hasOwn(raw.meta, "variables")
      ? raw.meta
      : raw;
  const varsObj = container.variables;
  if (!varsObj || typeof varsObj !== "object" || Array.isArray(varsObj)) return false;
  const entries = Object.entries(varsObj).filter(([, v]) => v && typeof v === "object" && !Array.isArray(v));
  const looksLikeRestApi = entries.some(
    ([, v]) => typeof v.name === "string" && v.valuesByMode && typeof v.valuesByMode === "object" && !Array.isArray(v.valuesByMode)
  );
  if (!looksLikeRestApi) return false;

  const collectionsById = new Map();
  const colModeIdsByName = new Map();
  if (container.variableCollections && typeof container.variableCollections === "object" && !Array.isArray(container.variableCollections)) {
    for (const [ck, col] of Object.entries(container.variableCollections)) {
      if (!col || typeof col !== "object") continue;
      collectionsById.set(ck, col);
      if (typeof col.id === "string") collectionsById.set(col.id, col);
      if (!colModeIdsByName.has(col) && Array.isArray(col.modes)) {
        const byName = new Map();
        for (const m of col.modes) {
          if (!m || typeof m.name !== "string" || typeof m.modeId !== "string") continue;
          const lw = m.name.trim().toLowerCase();
          if (!lw) continue;
          let arr = byName.get(lw);
          if (!arr) {
            arr = [];
            byName.set(lw, arr);
          }
          arr.push(m.modeId);
        }
        colModeIdsByName.set(col, byName);
      }
    }
  }
  const varById = new Map();
  const varModeIds = new Map();
  for (const [vk, v] of entries) {
    varById.set(vk, v);
    if (typeof v.id === "string") varById.set(v.id, v);
    if (v.valuesByMode && typeof v.valuesByMode === "object" && !Array.isArray(v.valuesByMode)) {
      varModeIds.set(v, Object.keys(v.valuesByMode));
    }
  }
  if (!(out.__modes instanceof Set)) out.__modes = new Set();
  if (!(out.__numericKeys instanceof Set)) out.__numericKeys = new Set();
  if (!Array.isArray(out.__malformed)) out.__malformed = [];

  // A COLOR value must carry finite numeric r/g/b channels and, when present, a finite numeric alpha. Anything else
  // (and any other non-scalar value) is reported as a malformed variable, never compared as "[object Object]".
  const restColorProblem = (cObj) => {
    const bad = ["r", "g", "b"].filter((ch) => typeof cObj[ch] !== "number" || !Number.isFinite(cObj[ch]));
    if (bad.length > 0) return `COLOR value has missing or non-numeric channel(s) ${bad.join(", ")}`;
    if (hasOwn(cObj, "a") && (typeof cObj.a !== "number" || !Number.isFinite(cObj.a))) return "COLOR value has a non-numeric alpha (a)";
    return null;
  };

  const fmtRestColor = (cObj) => {
    const to255 = (c) => Math.round(Math.max(0, Math.min(1, c)) * 255);
    const r = to255(cObj.r);
    const g = to255(cObj.g);
    const b = to255(cObj.b);
    const a = typeof cObj.a === "number" && Number.isFinite(cObj.a) ? Math.max(0, Math.min(1, cObj.a)) : 1;
    if (a >= 0.9999) {
      return `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
    }
    return normalizeValue(`rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(4))})`);
  };

  const MAX_REST_MEMO = 200_000;
  const MAX_REST_HOPS = 2_000_000;
  let totalRestHops = 0;
  const modeFreeMemo = new Map();
  const wildcardMemo = new Map();
  const restMemo = new Map();
  const colHasModeName = (col, wanted) => Boolean(col && wanted && colModeIdsByName.get(col)?.has(wanted));
  const resolveRestValue = (val, resolvedType, normKeyName, modeId = null, modeName = null, mode = null, visited = new Set()) => {
    const wanted = modeName ? String(modeName).trim().toLowerCase() : "";
    let curVal = val;
    let curResolvedType = resolvedType;
    let curNormKeyName = normKeyName;
    let curModeId = modeId;
    const seenStates = new Set();
    const hops = [];
    const storeSuffix = (out, initMultiCols = null, tailHasMulti = false) => {
      if (visited.size !== 0) return;
      let suffixHasMulti = tailHasMulti;
      let suffixMatchedModeName = false;
      const suffixMultiCols = new Set(initMultiCols || []);
      for (let hi = hops.length - 1; hi >= 0; hi--) {
        const h = hops[hi];
        if (h.isMultiMode) {
          suffixHasMulti = true;
          if (h.col) suffixMultiCols.add(h.col);
        }
        if (h.matchedModeName) suffixMatchedModeName = true;
        if (!suffixHasMulti) {
          if (modeFreeMemo.size < MAX_REST_MEMO) modeFreeMemo.set(h.baseKey, out);
        } else if (!suffixMatchedModeName && suffixMultiCols.size <= 16) {
          if (wildcardMemo.size < MAX_REST_MEMO) wildcardMemo.set(h.baseKey, { out, multiCols: [...suffixMultiCols] });
        } else if (restMemo.size < MAX_REST_MEMO) {
          restMemo.set(h.fullKey, out);
        }
      }
    };
    while (curVal != null && typeof curVal === "object" && curVal.type === "VARIABLE_ALIAS" && typeof curVal.id === "string") {
      if (++totalRestHops > MAX_REST_HOPS) {
        const nullOut = { value: null, isNumeric: false };
        storeSuffix(nullOut);
        return nullOut;
      }
      const targetVar = varById.get(curVal.id);
      if (!targetVar || !targetVar.valuesByMode || typeof targetVar.valuesByMode !== "object") {
        const nullOut = { value: null, isNumeric: false };
        storeSuffix(nullOut);
        return nullOut;
      }
      const tCol = collectionsById.get(targetVar.variableCollectionId);
      const tVbm = targetVar.valuesByMode;
      const tModeIds = varModeIds.get(targetVar) || Object.keys(tVbm);
      const tIsMultiMode = tModeIds.length > 1;
      let tModeId = null;
      let matchedByModeName = false;
      if (curModeId && hasOwn(tVbm, curModeId)) tModeId = curModeId;
      if (!tModeId && wanted && tCol) {
        const candidates = colModeIdsByName.get(tCol)?.get(wanted);
        if (candidates) {
          for (const cid of candidates) {
            if (hasOwn(tVbm, cid)) {
              tModeId = cid;
              break;
            }
          }
        }
        if (tModeId && tIsMultiMode) matchedByModeName = true;
      }
      if (!tModeId && tCol?.defaultModeId && hasOwn(tVbm, tCol.defaultModeId)) {
        tModeId = tCol.defaultModeId;
      }
      if (!tModeId) tModeId = tModeIds[0] || null;
      if (!tModeId) {
        const nullOut = { value: null, isNumeric: false };
        storeSuffix(nullOut);
        return nullOut;
      }
      const nextResolvedType = targetVar.resolvedType || curResolvedType;
      const nextNormKeyName = targetVar.name ? normalizeKey(targetVar.name) : curNormKeyName;
      const baseKey = `${curVal.id}\0${tModeId}\0${mode ?? ""}\0${nextResolvedType === "FLOAT" ? 1 : 0}\0${isFontWeightKeyName(nextNormKeyName) ? 1 : 0}`;
      const fullKey = `${baseKey}\0${wanted}`;
      if (modeFreeMemo.has(baseKey)) {
        const cached = modeFreeMemo.get(baseKey);
        storeSuffix(cached, null, false);
        return cached;
      }
      const wild = wildcardMemo.get(baseKey);
      if (wild && (!wanted || wild.multiCols.every((c) => !colHasModeName(c, wanted)))) {
        storeSuffix(wild.out, wild.multiCols, true);
        return wild.out;
      }
      if (restMemo.has(fullKey)) {
        const cached = restMemo.get(fullKey);
        if (visited.size === 0) {
          for (const h of hops) if (restMemo.size < MAX_REST_MEMO) restMemo.set(h.fullKey, cached);
        }
        return cached;
      }
      const stateKey = `${curVal.id}\0${tModeId}`;
      if (seenStates.has(stateKey) || visited.has(curVal.id)) {
        const nullOut = { value: null, isNumeric: false };
        hops.push({ baseKey, fullKey, col: tCol, isMultiMode: tIsMultiMode, matchedModeName: matchedByModeName });
        storeSuffix(nullOut);
        return nullOut;
      }
      hops.push({ baseKey, fullKey, col: tCol, isMultiMode: tIsMultiMode, matchedModeName: matchedByModeName });
      seenStates.add(stateKey);
      curVal = tVbm[tModeId];
      curResolvedType = nextResolvedType;
      curNormKeyName = nextNormKeyName;
      curModeId = tModeId;
    }
    let out;
    if (curVal == null) {
      out = { value: null, isNumeric: false };
    } else if (typeof curVal === "object") {
      const looksColor =
        !Array.isArray(curVal) && (curResolvedType === "COLOR" || ["r", "g", "b", "a"].some((ch) => hasOwn(curVal, ch)));
      // resolvedType comes from the (untrusted) Figma file: only Figma's own type names reach the report text.
      const typeLabel = ["COLOR", "FLOAT", "STRING", "BOOLEAN"].includes(curResolvedType) ? curResolvedType : "value";
      const problem = looksColor ? restColorProblem(curVal) : `${typeLabel} is a non-scalar ${Array.isArray(curVal) ? "array" : "object"}`;
      out = problem ? { value: null, isNumeric: false, malformed: problem } : { value: fmtRestColor(curVal), isNumeric: false };
    } else if (curResolvedType === "FLOAT" || typeof curVal === "number") {
      out = {
        value: normalizeTokenValue(String(curVal), isFontWeightKeyName(curNormKeyName), mode),
        isNumeric: true,
      };
    } else {
      out = {
        value: normalizeTokenValue(String(curVal), isFontWeightKeyName(curNormKeyName), mode),
        isNumeric: false,
      };
    }
    storeSuffix(out);
    return out;
  };

  for (const [, v] of entries) {
    if (v.deletedButReferenced === true || typeof v.name !== "string" || !v.name.trim()) continue;
    const baseKey = normalizeKey(v.name);
    if (!baseKey) continue;
    const col = collectionsById.get(v.variableCollectionId);
    const modes =
      Array.isArray(col?.modes) && col.modes.length > 0
        ? col.modes
        : Object.keys(v.valuesByMode).map((id) => ({ modeId: id, name: id }));
    const defaultModeId = col?.defaultModeId || modes[0]?.modeId;
    if (modes.length <= 1) {
      const mId = modes[0]?.modeId ?? Object.keys(v.valuesByMode)[0];
      if (!mId || !hasOwn(v.valuesByMode, mId)) continue;
      const resolved = resolveRestValue(v.valuesByMode[mId], v.resolvedType, baseKey, mId, modes[0]?.name || null, null);
      if (resolved.malformed) out.__malformed.push({ name: v.name, mode: null, reason: resolved.malformed });
      if (resolved.value != null) {
        out.set(baseKey, resolved.value);
        if (resolved.isNumeric && !NON_LENGTH_TOKEN_KEY_RE.test(baseKey)) {
          out.__numericKeys.add(baseKey);
        }
      }
      continue;
    }
    for (const m of modes) {
      if (!m || !m.modeId || !hasOwn(v.valuesByMode, m.modeId)) continue;
      const normMode = String(m.name || m.modeId)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      const isDarkMode = normMode === "dark";
      const isDefault = m.modeId === defaultModeId;
      const emitKey = isDarkMode
        ? `dark.${baseKey}`
        : isDefault || !normMode || normMode === "default"
        ? baseKey
        : `${normMode}.${baseKey}`;
      if (normMode && normMode !== "default") out.__modes.add(normMode);
      const resolved = resolveRestValue(
        v.valuesByMode[m.modeId],
        v.resolvedType,
        baseKey,
        m.modeId,
        m.name || normMode,
        isDarkMode ? "dark" : normMode === "light" ? "light" : null
      );
      if (resolved.malformed) out.__malformed.push({ name: v.name, mode: String(m.name || m.modeId), reason: resolved.malformed });
      if (resolved.value != null) {
        out.set(emitKey, resolved.value);
        if (resolved.isNumeric && !NON_LENGTH_TOKEN_KEY_RE.test(baseKey)) {
          out.__numericKeys.add(emitKey);
        }
      }
    }
  }
  return true;
}

export function loadFigmaVariables(figmaPath, { allowSymlink = true } = {}) {
  const absFigma = resolve(figmaPath);
  const parsedRaw = readRegularJsonFile(absFigma, "Figma variables", 10_000_000, { allowSymlink });
  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    throw new Error(`Invalid Figma variables JSON '${absFigma}': must be a JSON object.`);
  }
  const raw = cloneSafeDtcgValue(parsedRaw);
  const out = new Map();
  const aliases = new Map();
  const composites = new Map();
  const hasComps = hasOwn(raw, "components") && Array.isArray(raw.components);
  if (!parseFigmaRestVariablesPayload(raw, out)) {
    const hasVars = hasOwn(raw, "variables") && raw.variables && typeof raw.variables === "object" && !Array.isArray(raw.variables);
    const root = hasVars
      ? raw.variables
      : hasComps
      ? Object.fromEntries(Object.entries(raw).filter(([k]) => k !== "components" && !DANGEROUS_OBJ_KEYS.has(k)))
      : raw;
    flattenGenericTokens(root, [], out, aliases, composites);
    propagateModeAffectedTokens(out, aliases, composites);
    resolveAliases(out, aliases, new Map(), composites);
  }
  const figmaComponents = hasComps ? raw.components.map(String) : [];
  const malformedVariables = Array.isArray(out.__malformed) ? out.__malformed : [];
  return { variables: out, components: figmaComponents, malformedVariables };
}

const DARK_SELECTOR_RE =
  /(?:\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\s*=\s*["']?dark["']?(?:\s+[is])?\s*\]|(?<!(?:^|[^\\])(?:\\\\)*\\)\.(?:dark|uxs-dark)(?![\\a-zA-Z0-9_-]))/i;
const NEGATED_LIGHT_RE =
  /(?:(?<!(?:^|[^\\])(?:\\\\)*\\)\.(?:light|uxs-light)(?![\\a-zA-Z0-9_-])|\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\s*=\s*["']?light["']?(?:\s+[is])?\s*\])/i;
const EXPLICIT_LIGHT_RE =
  /(?:(?<!(?:^|[^\\])(?:\\\\)*\\)\.(?:light|uxs-light)(?![\\a-zA-Z0-9_-])|\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\s*=\s*["']?(?:light|default)["']?(?:\s+[is])?\s*\])/i;
const NON_DEFAULT_THEME_ATTR_RE =
  /\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\s*=\s*["']?([a-z0-9_-]+)["']?(?:\s+[is])?\s*\]/gi;

function findBalancedSelectorParenEnd(str, openIdx) {
  if (openIdx < 0 || str[openIdx] !== "(") return -1;
  let d = 1;
  let q = null;
  let k = openIdx + 1;
  while (k < str.length && d > 0) {
    const c = str[k];
    if (q) {
      if (c === "\\" && k + 1 < str.length) {
        k += quotedEscLen(str, k, str.length);
        continue;
      }
      if (c === q) q = null;
      k++;
      continue;
    }
    if (c === "\\" && k + 1 < str.length) {
      k += quotedEscLen(str, k, str.length);
      continue;
    }
    if (c === '"' || c === "'") q = c;
    else if (c === "(") d++;
    else if (c === ")") d--;
    k++;
  }
  return d === 0 ? k : -1;
}

function maskSelectorQuotedStrings(sel) {
  const s = String(sel || "");
  if (!s.includes('"') && !s.includes("'")) return s;
  const out = s.split("");
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < s.length) {
      i += quotedEscLen(s, i, s.length);
      continue;
    }
    if (ch === '"' || ch === "'") {
      const start = i;
      let j = i + 1;
      while (j < s.length) {
        const c = s[j];
        if (c === "\\" && j + 1 < s.length) {
          j += quotedEscLen(s, j, s.length);
          continue;
        }
        if (c === ch) {
          j++;
          break;
        }
        j++;
      }
      const closed = j > start + 1 && s[j - 1] === ch;
      const inner = closed ? s.slice(start + 1, j - 1) : s.slice(start + 1, j);
      const isThemeAttrVal =
        closed &&
        /^[a-z0-9_-]+$/i.test(inner) &&
        /\[\s*data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\s*=\s*$/i.test(s.slice(Math.max(0, start - 64), start)) &&
        /^\s*(?:[is]\s*)?\]/i.test(s.slice(j, j + 16));
      if (!isThemeAttrVal) {
        const endMask = closed ? j - 1 : j;
        for (let m = start + 1; m < endMask; m++) {
          if (out[m] !== "\n") out[m] = " ";
        }
      }
      i = j;
      continue;
    }
    i++;
  }
  return out.join("");
}

function stripBalancedPseudo(str, nameRe = /^:not\(/i) {
  const s = String(str || "");
  let out = "";
  let i = 0;
  let outerQ = null;
  while (i < s.length) {
    const ch = s[i];
    if (outerQ) {
      if (ch === "\\" && i + 1 < s.length) {
        const el = quotedEscLen(s, i, s.length);
        out += s.slice(i, i + el);
        i += el;
      } else {
        out += ch;
        if (ch === outerQ) outerQ = null;
        i++;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      const el = quotedEscLen(s, i, s.length);
      out += s.slice(i, i + el);
      i += el;
      continue;
    }
    if (ch === '"' || ch === "'") {
      outerQ = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === ":" && nameRe.test(s.slice(i, i + 12))) {
      const open = s.indexOf("(", i);
      const end = findBalancedSelectorParenEnd(s, open);
      if (end !== -1) {
        i = end;
        continue;
      }
      out += s.slice(i);
      break;
    }
    out += ch;
    i++;
  }
  return out;
}

function containsNegatedLightPseudo(selStr) {
  const sInner = String(selStr || "");
  let j = 0;
  let q = null;
  while (j < sInner.length) {
    const ch = sInner[j];
    if (q) {
      if (ch === "\\" && j + 1 < sInner.length) j += quotedEscLen(sInner, j, sInner.length);
      else {
        if (ch === q) q = null;
        j++;
      }
      continue;
    }
    if (ch === "\\" && j + 1 < sInner.length) {
      j += quotedEscLen(sInner, j, sInner.length);
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; j++; continue; }
    if (ch === ":" && sInner.slice(j, j + 5).toLowerCase() === ":not(") {
      const pOpen = j + 4;
      const end = findBalancedSelectorParenEnd(sInner, pOpen);
      const argEnd = end === -1 ? sInner.length : end - 1;
      const argInner = maskSelectorQuotedStrings(sInner.slice(pOpen + 1, argEnd));
      if (NEGATED_LIGHT_RE.test(argInner)) {
        return true;
      }
      j = end === -1 ? sInner.length : end;
      continue;
    }
    j++;
  }
  return false;
}

function expandSelectorPseudoBranches(selStr, maxBranches = 1024, maxDepth = 32) {
  if (maxDepth <= 0) return null;
  const s = String(selStr || "");
  let q = null;
  let brack = 0;
  for (let i = 0; i < s.length; ) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) {
        i += quotedEscLen(s, i, s.length);
        continue;
      }
      if (ch === q) q = null;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      i += quotedEscLen(s, i, s.length);
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      i++;
      continue;
    }
    if (ch === "[") {
      brack++;
      i++;
      continue;
    }
    if (ch === "]" && brack > 0) {
      brack--;
      i++;
      continue;
    }
    if (brack === 0 && ch === ":") {
      const head = s.slice(i, i + 8).toLowerCase();
      if (head.startsWith(":not(")) {
        const closeEnd = findBalancedSelectorParenEnd(s, i + 4);
        if (closeEnd === -1) break;
        i = closeEnd;
        continue;
      }
      if (head.startsWith(":where(") || head.startsWith(":is(")) {
        const openIdx = s.indexOf("(", i);
        const closeEnd = findBalancedSelectorParenEnd(s, openIdx);
        if (closeEnd === -1) return null;
        const prefix = s.slice(0, i);
        const innerStr = s.slice(openIdx + 1, closeEnd - 1);
        const suffix = s.slice(closeEnd);
        const rawArgs = splitTopLevelCommas(innerStr).map((a) => a.trim()).filter(Boolean);
        if (rawArgs.length === 0) return [];
        const suffixBranches = expandSelectorPseudoBranches(suffix, maxBranches, maxDepth - 1);
        if (suffixBranches !== null && suffixBranches.length === 0) return [];
        const argBranchLists = [];
        for (const arg of rawArgs) {
          const argBranches = expandSelectorPseudoBranches(arg, maxBranches, maxDepth - 1);
          if (argBranches === null) return null;
          if (argBranches.length > 0 && suffixBranches === null) return null;
          if (argBranches.length > 0) argBranchLists.push(argBranches);
        }
        if (argBranchLists.length === 0) return [];
        if (suffixBranches === null) return null;
        const out = [];
        for (const argBranches of argBranchLists) {
          for (const ab of argBranches) {
            for (const sb of suffixBranches) {
              out.push(`${prefix}${ab}${sb}`);
              if (out.length > maxBranches) return null;
            }
          }
        }
        return out;
      }
    }
    i++;
  }
  return [s];
}

function buildSelectorParenCloseMap(s) {
  const n = s.length;
  const close = new Int32Array(n).fill(-1);
  const stack = [];
  let q = null;
  for (let i = 0; i < n; ) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < n) {
        i += quotedEscLen(s, i, n);
        continue;
      }
      if (ch === q) q = null;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < n) {
      i += quotedEscLen(s, i, n);
      continue;
    }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === "(") stack.push(i);
    else if (ch === ")" && stack.length > 0) close[stack.pop()] = i;
    i++;
  }
  return close;
}

function trimSelectorRange(s, a, b) {
  let lo = a;
  let hi = b;
  while (lo < hi && /\s/.test(s[lo])) lo++;
  while (hi > lo && /\s/.test(s[hi - 1])) hi--;
  return lo < hi ? [lo, hi] : null;
}

function splitSelectorSliceCommas(s, close, start, end) {
  const out = [];
  let q = null;
  let brack = 0;
  let segStart = start;
  for (let i = start; i < end; ) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < end) {
        i += quotedEscLen(s, i, end);
        continue;
      }
      if (ch === q) q = null;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < end) {
      i += quotedEscLen(s, i, end);
      continue;
    }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === "[") brack++;
    else if (ch === "]" && brack > 0) brack--;
    else if (ch === "(" && close[i] !== -1 && close[i] < end) {
      i = close[i] + 1;
      continue;
    } else if (brack === 0 && ch === ",") {
      const sub = trimSelectorRange(s, segStart, i);
      if (sub) out.push(sub);
      segStart = i + 1;
    }
    i++;
  }
  const last = trimSelectorRange(s, segStart, end);
  if (last) out.push(last);
  return out;
}

function scanSelectorBranchNode(s, close, start, end) {
  let skel = "";
  const pseudos = [];
  let q = null;
  let brack = 0;
  let lastAppend = start;
  for (let i = start; i < end; ) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < end) {
        i += quotedEscLen(s, i, end);
        continue;
      }
      if (ch === q) q = null;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < end) {
      i += quotedEscLen(s, i, end);
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      i++;
      continue;
    }
    if (ch === "[") {
      brack++;
      i++;
      continue;
    }
    if (ch === "]" && brack > 0) {
      brack--;
      i++;
      continue;
    }
    if (brack === 0 && ch === ":") {
      const head = s.slice(i, Math.min(end, i + 8)).toLowerCase();
      if (head.startsWith(":not(")) {
        const openIdx = i + 4;
        const closeIdx = close[openIdx];
        if (closeIdx !== -1 && closeIdx < end) {
          i = closeIdx + 1;
          continue;
        }
      } else if (head.startsWith(":where(") || head.startsWith(":is(")) {
        const openIdx = i + (head.startsWith(":where(") ? 6 : 3);
        const closeIdx = close[openIdx];
        if (closeIdx !== -1 && closeIdx < end) {
          skel += s.slice(lastAppend, i) + " ";
          pseudos.push([openIdx + 1, closeIdx]);
          i = closeIdx + 1;
          lastAppend = i;
          continue;
        }
      }
    }
    i++;
  }
  skel += s.slice(lastAppend, end);
  return { skel, pseudos };
}

function selectorFallbackAllBranchesMatch(rb, pred) {
  const s = String(rb || "");
  const close = buildSelectorParenCloseMap(s);
  const evalBranch = (bStart, bEnd) => {
    let curStart = bStart;
    let curEnd = bEnd;
    while (true) {
      const { skel, pseudos } = scanSelectorBranchNode(s, close, curStart, curEnd);
      if (pred(skel)) return { done: true, value: true };
      if (pseudos.length === 0) return { done: true, value: false };
      if (pseudos.length === 1) {
        const args = splitSelectorSliceCommas(s, close, pseudos[0][0], pseudos[0][1]);
        if (args.length === 0) return { done: true, value: false };
        if (args.length === 1) {
          curStart = args[0][0];
          curEnd = args[0][1];
          continue;
        }
      }
      return { done: false, pseudos };
    }
  };
  const rootEval = evalBranch(0, s.length);
  if (rootEval.done) return rootEval.value;
  const stack = [{ kind: "or", items: rootEval.pseudos, idx: 0 }];
  let hasVal = false;
  let lastVal = false;
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (top.kind === "or") {
      if (hasVal && lastVal) {
        stack.pop();
        lastVal = true;
        hasVal = true;
        continue;
      }
      hasVal = false;
      if (top.idx >= top.items.length) {
        stack.pop();
        lastVal = false;
        hasVal = true;
        continue;
      }
      const [pStart, pEnd] = top.items[top.idx++];
      const args = splitSelectorSliceCommas(s, close, pStart, pEnd);
      if (args.length === 0) {
        lastVal = false;
        hasVal = true;
        continue;
      }
      stack.push({ kind: "and", items: args, idx: 0 });
    } else {
      if (hasVal && !lastVal) {
        stack.pop();
        lastVal = false;
        hasVal = true;
        continue;
      }
      hasVal = false;
      if (top.idx >= top.items.length) {
        stack.pop();
        lastVal = true;
        hasVal = true;
        continue;
      }
      const [aStart, aEnd] = top.items[top.idx++];
      const res = evalBranch(aStart, aEnd);
      if (res.done) {
        lastVal = res.value;
        hasVal = true;
      } else {
        stack.push({ kind: "or", items: res.pseudos, idx: 0 });
      }
    }
  }
  return lastVal;
}

function baseTargetKind(token) {
  const t = String(token || "").trim().toLowerCase();
  if (t === ":root" || t === "html") return "root";
  if (t === "body") return "body";
  if (t === ":host") return "host";
  return null;
}

function extractUnconditionalBranchTargetKinds(branch) {
  const s = String(branch || "").trim();
  if (!s) return new Set();
  let i = 0;
  let possible = null;
  const restrict = (kindSet) => {
    if (!kindSet || kindSet.size === 0) {
      possible = new Set();
      return false;
    }
    if (possible === null) {
      possible = new Set(kindSet);
    } else {
      for (const k of [...possible]) {
        if (!kindSet.has(k)) possible.delete(k);
      }
    }
    return possible.size > 0;
  };
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch) || ch === ">" || ch === "+" || ch === "~") return new Set();
    if (ch === "*") {
      if (s[i + 1] === "|") {
        i += 2;
        continue;
      }
      if (possible === null) possible = new Set(["root", "body", "host"]);
      i++;
      continue;
    }
    if (ch === "|") {
      if (i > 0 && s[i - 1] !== "*") return new Set();
      i++;
      continue;
    }
    if (ch === ":") {
      if (s[i + 1] === ":") return new Set();
      const m = /^:(where|is)\(/i.exec(s.slice(i, i + 8));
      if (m) {
        const open = i + m[0].length - 1;
        const end = findBalancedSelectorParenEnd(s, open);
        if (end === -1) return new Set();
        const innerKinds = extractNegatedTargetKinds(s.slice(open + 1, end - 1));
        if (!restrict(innerKinds)) return new Set();
        i = end;
        continue;
      }
      const pm = /^:(root|host)(?![a-zA-Z0-9_-]|\()/i.exec(s.slice(i, i + 8));
      if (pm) {
        const kind = baseTargetKind(pm[0]);
        if (!restrict(kind ? new Set([kind]) : null)) return new Set();
        i += pm[0].length;
        continue;
      }
      return new Set();
    }
    if (/[a-zA-Z]/.test(ch)) {
      const tm = /^(html|body)(?![\\a-zA-Z0-9_-])/i.exec(s.slice(i, i + 8));
      if (tm && (i === 0 || s[i - 1] === "|")) {
        const kind = baseTargetKind(tm[1]);
        if (!restrict(kind ? new Set([kind]) : null)) return new Set();
        i += tm[1].length;
        continue;
      }
      return new Set();
    }
    return new Set();
  }
  return possible || new Set();
}

function extractNegatedTargetKinds(inner) {
  const kinds = new Set();
  for (const branch of splitTopLevelCommas(String(inner || ""))) {
    for (const k of extractUnconditionalBranchTargetKinds(branch)) {
      kinds.add(k);
    }
  }
  return kinds;
}

function hasSameTargetNegationContradiction(notInner, targets) {
  if (!targets || targets.size === 0) return false;
  const negated = extractNegatedTargetKinds(notInner);
  for (const k of targets) {
    if (negated.has(k)) return true;
  }
  return false;
}

function isImpossibleSelectorBranch(branch) {
  const s = String(branch || "").trim();
  if (!s || !/:not\(/i.test(s)) return false;
  let i = 0;
  let q = null;
  let brack = 0;
  let matchedTargets = new Set();
  let negatedTargets = new Set();
  let atCompoundStart = true;
  const hasContradiction = () => {
    for (const k of matchedTargets) {
      if (negatedTargets.has(k)) return true;
    }
    return false;
  };
  while (i < s.length) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) i += quotedEscLen(s, i, s.length);
      else {
        if (ch === q) q = null;
        i++;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      atCompoundStart = false;
      i += quotedEscLen(s, i, s.length);
      continue;
    }
    if (ch === '"' || ch === "'") {
      atCompoundStart = false;
      q = ch;
      i++;
      continue;
    }
    if (ch === "[") {
      atCompoundStart = false;
      brack++;
      i++;
      continue;
    }
    if (ch === "]" && brack > 0) {
      brack--;
      i++;
      continue;
    }
    if (brack > 0) {
      i++;
      continue;
    }
    if (/\s/.test(ch) || ch === ">" || ch === "+" || ch === "~") {
      if (hasContradiction()) return true;
      matchedTargets = new Set();
      negatedTargets = new Set();
      atCompoundStart = true;
      i++;
      continue;
    }
    if (ch === "*" && s[i + 1] === "|") {
      atCompoundStart = true;
      i += 2;
      continue;
    }
    if (ch === "|" && (i === 0 || s[i - 1] === "*")) {
      atCompoundStart = true;
      i++;
      continue;
    }
    if (ch === "(") {
      const end = findBalancedSelectorParenEnd(s, i);
      atCompoundStart = false;
      if (end === -1) break;
      i = end;
      continue;
    }
    if (ch === ":" && s[i + 1] !== ":") {
      if (/^:not\(/i.test(s.slice(i, i + 5))) {
        const open = i + 4;
        const end = findBalancedSelectorParenEnd(s, open);
        if (end === -1) break;
        for (const k of extractNegatedTargetKinds(s.slice(open + 1, end - 1))) {
          negatedTargets.add(k);
        }
        atCompoundStart = false;
        i = end;
        continue;
      }
      const rm = /^:(root|host)(?![a-zA-Z0-9_-])/i.exec(s.slice(i, i + 8));
      if (rm) {
        const kind = baseTargetKind(rm[0]);
        if (kind) matchedTargets.add(kind);
        atCompoundStart = false;
        i += rm[0].length;
        continue;
      }
      atCompoundStart = false;
      i++;
      continue;
    }
    if (atCompoundStart && (ch === "h" || ch === "H" || ch === "b" || ch === "B")) {
      const tm = /^(?:html|body)(?![\\a-zA-Z0-9_-])/i.exec(s.slice(i, i + 6));
      if (tm) {
        const kind = baseTargetKind(tm[0]);
        if (kind) matchedTargets.add(kind);
        atCompoundStart = false;
        i += tm[0].length;
        continue;
      }
    }
    atCompoundStart = false;
    i++;
  }
  return hasContradiction();
}

function selectorMatchesAllBranches(hdr, pred, onLimitFallback = null) {
  const raw = String(hdr || "").trim();
  if (!raw) return false;
  const rawBranches = splitTopLevelCommas(raw).map((b) => b.trim()).filter(Boolean);
  if (rawBranches.length === 0) return false;
  let hasNonEmptyBranch = false;
  for (const rb of rawBranches) {
    const expanded = expandSelectorPseudoBranches(rb, 1024, 32);
    if (expanded === null) {
      hasNonEmptyBranch = true;
      if (!(onLimitFallback && onLimitFallback(rb))) return false;
      continue;
    }
    const feasible = expanded.filter((b) => !isImpossibleSelectorBranch(b));
    if (feasible.length === 0) continue;
    hasNonEmptyBranch = true;
    if (!feasible.every(pred)) return false;
  }
  return hasNonEmptyBranch;
}

function isNonEmptySelectorBranch(branch) {
  if (!/:(?:where|is|not)\(/i.test(branch)) return true;
  const exp = expandSelectorPseudoBranches(branch, 1024, 32);
  return exp === null || exp.some((b) => !isImpossibleSelectorBranch(b));
}

function isEmptySelectorHeader(hdr) {
  const raw = String(hdr || "").trim();
  if (!raw || /^@/.test(raw)) return false;
  const rawBranches = splitTopLevelCommas(raw).map((b) => b.trim()).filter(Boolean);
  if (rawBranches.length === 0) return false;
  for (const rb of rawBranches) {
    if (!/:(?:where|is|not)\(/i.test(rb)) return false;
    const expanded = expandSelectorPseudoBranches(rb, 1024, 32);
    if (expanded === null || expanded.some((b) => !isImpossibleSelectorBranch(b))) return false;
  }
  return true;
}

function isDarkSingleBranch(branch) {
  if (containsNegatedLightPseudo(branch)) return true;
  const clean = maskSelectorQuotedStrings(stripBalancedPseudo(branch, /^:not\(/i).trim());
  return Boolean(clean && DARK_SELECTOR_RE.test(clean));
}

function isDarkSelectorHeader(hdr) {
  return selectorMatchesAllBranches(hdr, isDarkSingleBranch, (rb) => selectorFallbackAllBranchesMatch(rb, isDarkSingleBranch));
}

function isNonDefaultSingleBranch(branch) {
  if (isDarkSingleBranch(branch)) return true;
  const clean = maskSelectorQuotedStrings(stripBalancedPseudo(branch, /^:not\(/i).trim());
  if (!clean) return false;
  NON_DEFAULT_THEME_ATTR_RE.lastIndex = 0;
  for (const m of clean.matchAll(NON_DEFAULT_THEME_ATTR_RE)) {
    const val = String(m[1] || "").toLowerCase();
    if (val && val !== "light" && val !== "default") return true;
  }
  return false;
}

function isNonDefaultThemeSelectorHeader(hdr) {
  return selectorMatchesAllBranches(
    hdr,
    isNonDefaultSingleBranch,
    (rb) => selectorFallbackAllBranchesMatch(rb, isNonDefaultSingleBranch)
  );
}

function isExplicitLightSingleBranch(branch) {
  const clean = maskSelectorQuotedStrings(stripBalancedPseudo(branch, /^:not\(/i).trim());
  return Boolean(clean && EXPLICIT_LIGHT_RE.test(clean));
}

function isExplicitLightSelectorHeader(hdr) {
  const raw = String(hdr || "").trim();
  if (!raw || /^@/.test(raw)) return false;
  return selectorMatchesAllBranches(raw, isExplicitLightSingleBranch);
}

function stripSelectorAttrBrackets(sel) {
  const s = String(sel || "");
  if (!s.includes("[")) return s;
  let out = "";
  let q = null;
  let brack = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) i += quotedEscLen(s, i, s.length) - 1;
      else if (ch === q) q = null;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      const el = quotedEscLen(s, i, s.length);
      if (brack === 0) out += s.slice(i, i + el);
      i += el - 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      continue;
    }
    if (ch === "[") {
      if (brack === 0) out += "[]";
      brack++;
      continue;
    }
    if (ch === "]" && brack > 0) {
      brack--;
      continue;
    }
    if (brack === 0) out += ch;
  }
  return out;
}

function negatesRootElement(inner) {
  const clean = stripSelectorAttrBrackets(maskSelectorQuotedStrings(inner));
  return /(?:(?<!(?:^|[^\\])(?:\\\\)*\\)(?<!:):(?:root|host)|(?:^|[\s,>+~()])(?:html|body))(?![\\a-zA-Z0-9_-])/i.test(clean);
}

function evalLocalNotBranch(notInner, rejectNotInner, hasRoot, targets) {
  if (!notInner.trim() || rejectNotInner(notInner)) return "reject";
  if (targets && targets.size > 0 && hasSameTargetNegationContradiction(notInner, targets)) {
    return "impossible";
  }
  if (!hasRoot && negatesRootElement(notInner)) return "reject";
  return "ok";
}

function evalLeadingGroupBranches(inner, depth, outerHasRoot, outerTargets, rejectNotInner, evalSubBranch) {
  let allInnerRoot = true;
  let innerTargets = null;
  let satisfiableCount = 0;
  for (const b of inner) {
    if (depth > 0 && /^:not\(/i.test(b) && findBalancedSelectorParenEnd(b, 4) === b.length) {
      const status = evalLocalNotBranch(b.slice(5, -1), rejectNotInner, outerHasRoot, outerTargets);
      if (status === "reject") return { ok: false, impossible: false };
      if (status === "impossible") continue;
      satisfiableCount++;
      if (!outerHasRoot) allInnerRoot = false;
      innerTargets =
        innerTargets === null
          ? new Set(outerTargets || [])
          : new Set([...innerTargets].filter((k) => outerTargets?.has(k)));
      continue;
    }
    const res = evalSubBranch(b);
    if (!res.ok) {
      if (res.impossible) continue;
      return { ok: false, impossible: false };
    }
    satisfiableCount++;
    if (!res.hasRoot) allInnerRoot = false;
    innerTargets =
      innerTargets === null
        ? new Set(res.targets)
        : new Set([...innerTargets].filter((k) => res.targets.has(k)));
  }
  if (satisfiableCount === 0) return { ok: false, impossible: true };
  return { ok: true, allInnerRoot, innerTargets };
}

function isValidRootTrailingPseudo(
  t,
  p,
  rest,
  rejectNotInner,
  evalBranch,
  rejectGroupInner = null,
  onTrailingNot = null,
  evalGroupNot = null
) {
  const isNotPseudo = /^:not\(/i.test(rest);
  const open = p + rest.indexOf("(");
  const end = findBalancedSelectorParenEnd(t, open);
  if (end === -1) return { nextP: -1, impossible: false };
  const inner = t.slice(open + 1, end - 1);
  if (isNotPseudo) {
    if (!inner.trim() || rejectNotInner(inner)) return { nextP: -1, impossible: false };
    if (onTrailingNot) onTrailingNot(inner);
    return { nextP: end, impossible: false };
  }
  if (rejectGroupInner && rejectGroupInner(inner)) return { nextP: -1, impossible: false };
  const innerBranches = splitTopLevelCommas(inner).map((s) => s.trim()).filter(Boolean).filter(isNonEmptySelectorBranch);
  if (innerBranches.length === 0) return { nextP: -1, impossible: false };
  let satisfiableCount = 0;
  for (const ib of innerBranches) {
    if (/^:not\(/i.test(ib) && findBalancedSelectorParenEnd(ib, 4) === ib.length) {
      const notInner = ib.slice(5, -1);
      const status = evalGroupNot
        ? evalGroupNot(notInner)
        : !notInner.trim() || rejectNotInner(notInner)
        ? "reject"
        : "ok";
      if (status === "reject") return { nextP: -1, impossible: false };
      if (status === "impossible") continue;
      satisfiableCount++;
      continue;
    }
    const status = evalBranch(ib);
    if (status === "impossible") continue;
    if (status === "reject" || status === false) return { nextP: -1, impossible: false };
    satisfiableCount++;
  }
  if (satisfiableCount === 0) return { nextP: -1, impossible: true };
  return { nextP: end, impossible: false };
}

function isRootTokenSelectorHeader(hdr, parentIsRoot = false) {
  const clean = String(hdr || "").trim();
  if (!clean) return false;
  if (isNonDefaultThemeSelectorHeader(clean)) return false;
  if (/^@theme(?:\s+(?:inline|static|reference|default))*\b/i.test(clean)) return true;
  if (/^@(?:media|supports|layer|container|document|scope)\b/i.test(clean)) return false;
  const lightAttrReStr = "\\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\\s*=\\s*[\"']?(?:light|default)[\"']?(?:\\s+[is])?\\s*\\]";
  const rootBases = parentIsRoot
    ? `:root|:host|html|body|&(?![a-zA-Z0-9_-]|::)|(?:${lightAttrReStr}|\\.(?:light|uxs-light)(?![\\\\a-zA-Z0-9_-]))`
    : `:root|:host|html|body|(?:${lightAttrReStr}|\\.(?:light|uxs-light)(?![\\\\a-zA-Z0-9_-]))`;
  const baseRe = new RegExp(`^(?:${rootBases})`, "i");
  const rejectLightNotInner = (inner) => NEGATED_LIGHT_RE.test(maskSelectorQuotedStrings(inner));
  const evalSingleRootBranch = (branch, depth = 0, outerHasRoot = false, outerTargets = null) => {
    if (depth > 32) return { ok: false, hasRoot: false, targets: new Set() };
    const t = branch.trim();
    if (!t) return { ok: false, hasRoot: false, targets: new Set() };
    if (depth === 0 && isNonDefaultThemeSelectorHeader(t)) return { ok: false, hasRoot: false, targets: new Set() };
    let p = 0;
    let hasRoot = outerHasRoot;
    const targets = new Set(outerTargets || []);
    const deferredNotInners = [];
    const leadingFn = /^:(?:where|is)\(/i.exec(t);
    if (leadingFn) {
      const open = t.indexOf("(");
      const end = findBalancedSelectorParenEnd(t, open);
      if (end === -1) return { ok: false, hasRoot: false, targets };
      const inner = splitTopLevelCommas(t.slice(open + 1, end - 1)).map((s) => s.trim()).filter(Boolean).filter(isNonEmptySelectorBranch);
      if (inner.length === 0) return { ok: false, hasRoot: false, targets };
      const grp = evalLeadingGroupBranches(inner, depth, outerHasRoot, outerTargets, rejectLightNotInner, (b) =>
        evalSingleRootBranch(b, depth + 1, outerHasRoot, outerTargets)
      );
      if (!grp.ok) return { ok: false, hasRoot: false, targets, ...(grp.impossible ? { impossible: true } : {}) };
      if (grp.allInnerRoot) hasRoot = true;
      if (grp.innerTargets) for (const k of grp.innerTargets) targets.add(k);
      p = end;
    } else {
      const baseM = baseRe.exec(t);
      if (!baseM) return { ok: false, hasRoot: false, targets };
      if (/^(?::root|:host|html|body)$/i.test(baseM[0])) hasRoot = true;
      const bKind = baseTargetKind(baseM[0]);
      if (bKind) targets.add(bKind);
      p = baseM[0].length;
    }
    while (p < t.length) {
      const rest = t.slice(p);
      const attrM = /^\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)(?:\s*=\s*["']?(?:light|default)["']?(?:\s+[is])?\s*)?\]/i.exec(rest);
      if (attrM) {
        p += attrM[0].length;
        continue;
      }
      const clsM = /^\.(?:light|uxs-light)(?![\\a-zA-Z0-9_-])/i.exec(rest);
      if (clsM) {
        p += clsM[0].length;
        continue;
      }
      const rootPseudoM = /^:(?:root|host)(?![a-zA-Z0-9_-])/i.exec(rest);
      if (rootPseudoM) {
        hasRoot = true;
        const rKind = baseTargetKind(rootPseudoM[0]);
        if (rKind) targets.add(rKind);
        p += rootPseudoM[0].length;
        continue;
      }
      if (parentIsRoot && rest[0] === "&" && !/[a-zA-Z0-9_-]/.test(rest[1] || "") && rest.slice(1, 3) !== "::") {
        p += 1;
        continue;
      }
      if (/^:(?:where|is|not)\(/i.exec(rest)) {
        let groupAllHaveRoot = true;
        let groupTargets = null;
        const { nextP, impossible } = isValidRootTrailingPseudo(
          t,
          p,
          rest,
          rejectLightNotInner,
          (ib) => {
            const res = evalSingleRootBranch(ib, depth + 1, hasRoot, targets);
            if (!res.ok) return res.impossible ? "impossible" : "reject";
            if (!res.hasRoot) groupAllHaveRoot = false;
            groupTargets =
              groupTargets === null
                ? new Set(res.targets)
                : new Set([...groupTargets].filter((k) => res.targets.has(k)));
            return "ok";
          },
          (inner) => containsNegatedLightPseudo(inner) || isNonDefaultSingleBranch(inner),
          (notInner) => {
            deferredNotInners.push(notInner);
          },
          (notInner) => {
            const status = evalLocalNotBranch(notInner, rejectLightNotInner, hasRoot, targets);
            if (status === "ok") {
              if (!hasRoot) groupAllHaveRoot = false;
              groupTargets =
                groupTargets === null
                  ? new Set(targets)
                  : new Set([...groupTargets].filter((k) => targets.has(k)));
            }
            return status;
          }
        );
        if (nextP === -1) return { ok: false, hasRoot: false, targets, ...(impossible ? { impossible: true } : {}) };
        if (/^:(?:where|is)\(/i.test(rest)) {
          if (groupAllHaveRoot) hasRoot = true;
          if (groupTargets) for (const k of groupTargets) targets.add(k);
        }
        p = nextP;
        continue;
      }
      return { ok: false, hasRoot: false, targets };
    }
    if (!hasRoot && deferredNotInners.some(negatesRootElement)) {
      return { ok: false, hasRoot: false, targets };
    }
    if (targets.size > 0 && deferredNotInners.some((ni) => hasSameTargetNegationContradiction(ni, targets))) {
      return { ok: false, hasRoot: false, targets, impossible: true };
    }
    return { ok: true, hasRoot, targets };
  };
  const isSingleRootBranch = (branch) => evalSingleRootBranch(branch, 0, false).ok;
  const branches = splitTopLevelCommas(clean).map((b) => b.trim()).filter(Boolean).filter(isNonEmptySelectorBranch);
  return (
    branches.length > 0 &&
    branches.some((b) => isSingleRootBranch(b)) &&
    branches.every((b) => isSingleRootBranch(b) || isNonDefaultThemeSelectorHeader(b))
  );
}

function isRootDarkSelectorHeader(hdr, parentIsRoot = false) {
  const clean = String(hdr || "").trim();
  if (!clean || !isDarkSelectorHeader(clean)) return false;
  const darkAttrReStr = "\\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\\s*=\\s*[\"']?dark[\"']?(?:\\s+[is])?\\s*\\]";
  const darkBaseTokens = `${darkAttrReStr}|\\.(?:dark|uxs-dark)(?![\\\\a-zA-Z0-9_-])`;
  const rootDarkBases = parentIsRoot
    ? `:root|:host|html|body|&(?![a-zA-Z0-9_-]|::)|(?:${darkBaseTokens})`
    : `:root|:host|html|body|(?:${darkBaseTokens})`;
  const baseRe = new RegExp(`^(?:${rootDarkBases})`, "i");
  const rejectDarkNotInner = (inner) => DARK_SELECTOR_RE.test(maskSelectorQuotedStrings(inner));
  const evalSingleDarkRoot = (branch, depth = 0, outerDarkVerified = false, outerHasRoot = false, outerTargets = null) => {
    if (depth > 32) return { ok: false, hasRoot: false, targets: new Set() };
    const t = branch.trim();
    if (!t) return { ok: false, hasRoot: false, targets: new Set() };
    const isDarkVerified = outerDarkVerified || (depth === 0 && isDarkSelectorHeader(t));
    if (!outerDarkVerified && depth === 0 && !isDarkVerified) return { ok: false, hasRoot: false, targets: new Set() };
    let p = 0;
    let hasRoot = outerHasRoot;
    const targets = new Set(outerTargets || []);
    const deferredNotInners = [];
    const leadingFn = /^:(?:where|is)\(/i.exec(t);
    if (leadingFn) {
      const open = t.indexOf("(");
      const end = findBalancedSelectorParenEnd(t, open);
      if (end === -1) return { ok: false, hasRoot: false, targets };
      const inner = splitTopLevelCommas(t.slice(open + 1, end - 1)).map((s) => s.trim()).filter(Boolean).filter(isNonEmptySelectorBranch);
      if (inner.length === 0) return { ok: false, hasRoot: false, targets };
      const allowRootBaseInner = outerDarkVerified || (end < t.length && isDarkVerified);
      const grp = evalLeadingGroupBranches(inner, depth, outerHasRoot, outerTargets, rejectDarkNotInner, (b) =>
        evalSingleDarkRoot(b, depth + 1, allowRootBaseInner, outerHasRoot, outerTargets)
      );
      if (!grp.ok) return { ok: false, hasRoot: false, targets, ...(grp.impossible ? { impossible: true } : {}) };
      if (grp.allInnerRoot) hasRoot = true;
      if (grp.innerTargets) for (const k of grp.innerTargets) targets.add(k);
      p = end;
    } else {
      const bm = baseRe.exec(t);
      if (!bm) return { ok: false, hasRoot: false, targets };
      if (/^(?::root|:host|html|body)$/i.test(bm[0])) hasRoot = true;
      const bKind = baseTargetKind(bm[0]);
      if (bKind) targets.add(bKind);
      p = bm[0].length;
    }
    while (p < t.length) {
      const rest = t.slice(p);
      const attrM = /^\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\s*=\s*["']?dark["']?(?:\s+[is])?\s*\]/i.exec(rest);
      if (attrM) {
        p += attrM[0].length;
        continue;
      }
      const clsM = /^\.(?:dark|uxs-dark)(?![\\a-zA-Z0-9_-])/i.exec(rest);
      if (clsM) {
        p += clsM[0].length;
        continue;
      }
      const rootPseudoM = /^:(?:root|host)(?![a-zA-Z0-9_-])/i.exec(rest);
      if (rootPseudoM) {
        hasRoot = true;
        const rKind = baseTargetKind(rootPseudoM[0]);
        if (rKind) targets.add(rKind);
        p += rootPseudoM[0].length;
        continue;
      }
      if (parentIsRoot && rest[0] === "&" && !/[a-zA-Z0-9_-]/.test(rest[1] || "") && rest.slice(1, 3) !== "::") {
        p += 1;
        continue;
      }
      if (/^:(?:where|is|not)\(/i.exec(rest)) {
        let groupAllHaveRoot = true;
        let groupTargets = null;
        const { nextP, impossible } = isValidRootTrailingPseudo(
          t,
          p,
          rest,
          rejectDarkNotInner,
          (ib) => {
            const res = evalSingleDarkRoot(ib, depth + 1, true, hasRoot, targets);
            if (!res.ok) return res.impossible ? "impossible" : "reject";
            if (!res.hasRoot) groupAllHaveRoot = false;
            groupTargets =
              groupTargets === null
                ? new Set(res.targets)
                : new Set([...groupTargets].filter((k) => res.targets.has(k)));
            return "ok";
          },
          null,
          (notInner) => {
            deferredNotInners.push(notInner);
          },
          (notInner) => {
            const status = evalLocalNotBranch(notInner, rejectDarkNotInner, hasRoot, targets);
            if (status === "ok") {
              if (!hasRoot) groupAllHaveRoot = false;
              groupTargets =
                groupTargets === null
                  ? new Set(targets)
                  : new Set([...groupTargets].filter((k) => targets.has(k)));
            }
            return status;
          }
        );
        if (nextP === -1) return { ok: false, hasRoot: false, targets, ...(impossible ? { impossible: true } : {}) };
        if (/^:(?:where|is)\(/i.test(rest)) {
          if (groupAllHaveRoot) hasRoot = true;
          if (groupTargets) for (const k of groupTargets) targets.add(k);
        }
        p = nextP;
        continue;
      }
      return { ok: false, hasRoot: false, targets };
    }
    if (!hasRoot && deferredNotInners.some(negatesRootElement)) {
      return { ok: false, hasRoot: false, targets };
    }
    if (targets.size > 0 && deferredNotInners.some((ni) => hasSameTargetNegationContradiction(ni, targets))) {
      return { ok: false, hasRoot: false, targets, impossible: true };
    }
    return { ok: true, hasRoot, targets };
  };
  const branches = splitTopLevelCommas(clean).map((b) => b.trim()).filter(Boolean).filter(isNonEmptySelectorBranch);
  return branches.length > 0 && branches.every((b) => evalSingleDarkRoot(b, 0, false, false).ok);
}

const MEDIA_SCHEME_RE = /(\bnot\s*(?:(?:all|screen|print)\s+and\s*)?)?\(\s*prefers-color-scheme\s*:\s*(dark|light)\b/i;
/** "dark" or "light" when an `@media` block applies to one color scheme (`not (… : dark)` is light), else null. */
function mediaScheme(hdr) {
  const m = /^@media\b/i.test(hdr) && MEDIA_SCHEME_RE.exec(hdr);
  return m ? (Boolean(m[1]) === /^dark$/i.test(m[2]) ? "light" : "dark") : null;
}

/** Whether an `@media` query (without its color scheme) holds on an ordinary screen of a user who has set no preference. */
function isDefaultMedia(prelude) {
  return splitTopLevelCommas(prelude).some((query) => {
    const q = query.replace(
      /(\bnot\s*)?\(\s*(?:prefers-(?:reduced-(?:motion|transparency|data)|contrast)|forced-colors|inverted-colors)\s*(?::\s*([\w-]+)\s*)?\)/gi,
      (m, not, value) => (Boolean(not) !== /^(?:no-preference|none)$/i.test(value || "") ? "" : m)
    );
    const rest = q.replace(/\(\s*prefers-color-scheme\s*:\s*[\w-]+\s*\)/gi, "").replace(/[()]|\b(?:only|all|screen|and|or)\b/gi, " ").trim();
    return rest === "" || /^not\s+(?:print|speech)$/i.test(rest) || (rest.toLowerCase() === "not" && /prefers-color-scheme/i.test(q));
  });
}

/** Whether the declarations in this at-rule are not the default values: they apply in some conditions only. */
const isConditionalAtRule = (hdr) =>
  /^@media\b/i.test(hdr)
    ? !isDefaultMedia(hdr.slice("@media".length))
    : /^@(?:supports|container|starting-style|(?:-\w+-)?keyframes|include|mixin|variant|if|else)\b/i.test(hdr);

const TAILWIND_THEME_LAYER = "\0theme";

/**
 * The custom property declarations of the stylesheets, split by where they apply. The readers let the last declaration win,
 * so each part is written in the order of the cascade: conditional blocks first, then the layers in their order, then the
 * rest. A conditional value thus counts only for a token that has no other. The conditional dark ones come apart, because
 * for those a default value outside the dark blocks also counts.
 */
function extractSplitCssText(...cssTexts) {
  const newOut = () => ({ conditional: [], layers: new Map(), rest: [] });
  const outs = { rootOut: newOut(), scopedOut: newOut(), darkRootOut: newOut(), darkScopedOut: newOut() };
  // Layer names in the order in which they first occur; inside a layer, its own sublayers come before its direct rules.
  const layerTree = new Map();
  let anonymousLayers = 0;
  const addLayer = (parent, name) => {
    const path = [...parent, ...name.split(".")].slice(0, 32); // no real stylesheet nests deeper; bounds the walk below
    let level = layerTree;
    for (const seg of path) {
      if (!level.has(seg)) level.set(seg, new Map());
      level = level.get(seg);
    }
    return path;
  };
  // Tailwind writes the variables of `@theme` into its first layer, so any other rule wins over them.
  addLayer([], TAILWIND_THEME_LAYER);
  for (const cssText of cssTexts) splitCssTextInto(cssText, outs, addLayer, () => `\0${anonymousLayers++}`);
  const layerOrder = [];
  const walkLayers = (level, prefix) => {
    for (const [seg, sub] of level) {
      walkLayers(sub, `${prefix}${seg}.`);
      layerOrder.push(`${prefix}${seg}.`);
    }
  };
  walkLayers(layerTree, "");
  const inOrder = ({ layers, rest }) => [...layerOrder.flatMap((name) => layers.get(name) || []), ...rest].join("");
  return {
    rootCss: outs.rootOut.conditional.join("") + inOrder(outs.rootOut),
    scopedCss: outs.scopedOut.conditional.join("") + inOrder(outs.scopedOut),
    darkRootCss: inOrder(outs.darkRootOut),
    darkScopedCss: inOrder(outs.darkScopedOut),
    darkConditionalCss: [outs.darkRootOut.conditional.join(""), outs.darkScopedOut.conditional.join("")],
  };
}

function splitCssTextInto(cssText, { rootOut, scopedOut, darkRootOut, darkScopedOut }, addLayer, anonymousLayer) {
  const cleaned = stripCommentsPreservingLines(cssText, { allowJsx: false, isCssOnly: true });
  let idx = 0;
  let depth = 0;
  let skipDepth = null;
  let darkDepth = null;
  let curHeader = "";
  let pending = "";
  let quote = null;
  let interpDepth = 0;
  const scopeStack = [];
  // Per open block: whether it, or a block around it, is conditional, and the path of its cascade layer.
  const cascadeStack = [{ conditional: false, layer: [] }];

  const activeScope = () => {
    for (let k = scopeStack.length - 1; k >= 0; k--) {
      if (scopeStack[k] === "root" || scopeStack[k] === "scoped") return scopeStack[k];
    }
    return "root";
  };
  const targetBuf = () => {
    const scoped = activeScope() === "scoped";
    const out = darkDepth !== null ? (scoped ? darkScopedOut : darkRootOut) : scoped ? scopedOut : rootOut;
    const { conditional, layer } = cascadeStack.at(-1);
    if (conditional) return out.conditional;
    if (layer.length === 0) return out.rest;
    const name = `${layer.join(".")}.`;
    if (!out.layers.has(name)) out.layers.set(name, []);
    return out.layers.get(name);
  };

  while (idx < cleaned.length) {
    const ch = cleaned[idx];
    if (quote) {
      if (skipDepth === null) {
        pending += ch;
        curHeader += ch;
      }
      if (ch === "\\" && idx + 1 < cleaned.length) {
        const step = quotedEscLen(cleaned, idx, cleaned.length);
        if (skipDepth === null) {
          const rest = cleaned.slice(idx + 1, idx + step);
          pending += rest;
          curHeader += rest;
        }
        idx += step;
        continue;
      } else if (ch === quote || ch === "\n") {
        quote = null;
      }
      idx++;
      continue;
    }
    if (ch === "\\" && idx + 1 < cleaned.length) {
      if (skipDepth === null) {
        pending += ch + cleaned[idx + 1];
        curHeader += ch + cleaned[idx + 1];
      }
      idx += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      if (skipDepth === null) {
        pending += ch;
        curHeader += ch;
      }
      idx++;
      continue;
    }
    if (ch === "#" && cleaned[idx + 1] === "{") {
      interpDepth++;
      if (skipDepth === null) {
        pending += "#{";
        curHeader += "#{";
      }
      idx += 2;
      continue;
    }
    if (interpDepth > 0) {
      if (ch === "{") interpDepth++;
      else if (ch === "}") interpDepth--;
      if (skipDepth === null) {
        pending += ch;
        curHeader += ch;
      }
      idx++;
      continue;
    }
    if (ch === "{") {
      depth++;
      const hdr = curHeader.trim();
      curHeader = "";
      pending = "";
      const scheme = mediaScheme(hdr);
      const isDarkMedia = scheme === "dark";
      const isLightMedia = scheme === "light";
      const isEmptySel = isEmptySelectorHeader(hdr);
      const isDarkSel = !isEmptySel && isDarkSelectorHeader(hdr);
      const isExplicitLightSel = !isEmptySel && isExplicitLightSelectorHeader(hdr);
      const isNonDefaultAlt = !isEmptySel && isNonDefaultThemeSelectorHeader(hdr) && !isDarkSel;
      if (skipDepth === null) {
        if (isEmptySel) {
          skipDepth = depth;
        } else if (darkDepth === null && (isDarkMedia || isDarkSel)) {
          darkDepth = depth;
        } else if (isNonDefaultAlt || (darkDepth !== null && (isLightMedia || isExplicitLightSel))) {
          skipDepth = depth;
        }
      }
      const parentIsRoot = scopeStack.some((k) => k === "root") && !scopeStack.includes("scoped");
      let nextKind = "scoped";
      if (!isEmptySel && isRootTokenSelectorHeader(hdr, parentIsRoot)) nextKind = "root";
      else if (/^@(?:media|supports|layer|container|document|scope)\b/i.test(hdr)) nextKind = "container";
      else if (!isEmptySel && darkDepth !== null && isDarkSel && isRootDarkSelectorHeader(hdr, parentIsRoot) && !scopeStack.includes("scoped")) nextKind = "root";
      scopeStack.push(nextKind);
      const around = cascadeStack.at(-1);
      const layerName = /^@layer\b\s*(.*)$/is.exec(hdr)?.[1].trim();
      cascadeStack.push({
        conditional: around.conditional || isConditionalAtRule(hdr),
        layer: /^@theme\b/i.test(hdr) ? [TAILWIND_THEME_LAYER] : layerName === undefined ? around.layer : addLayer(around.layer, layerName || anonymousLayer()),
      });
      if (skipDepth === null) targetBuf().push(" { ");
    } else if (ch === "}") {
      const wasSkipped = skipDepth !== null;
      const bufBeforeReset = wasSkipped ? null : targetBuf();
      if (skipDepth !== null && depth === skipDepth) skipDepth = null;
      if (darkDepth !== null && depth === darkDepth) darkDepth = null;
      depth = Math.max(0, depth - 1);
      curHeader = "";
      if (!wasSkipped && pending) bufBeforeReset.push(pending);
      pending = "";
      scopeStack.pop();
      if (cascadeStack.length > 1) cascadeStack.pop();
      if (!wasSkipped && bufBeforeReset) {
        bufBeforeReset.push(" }\n");
      }
    } else {
      if (ch === ";") {
        const layerNames = /^\s*@layer\s+(.+)$/is.exec(pending)?.[1];
        if (layerNames) for (const name of layerNames.split(",")) addLayer(cascadeStack.at(-1).layer, name.trim());
        else if (skipDepth === null && !/^\s*@(?:import|charset|namespace)\b/i.test(pending)) {
          targetBuf().push(`${pending};`);
        }
        pending = "";
        curHeader = "";
      } else if (skipDepth === null) {
        pending += ch;
        curHeader += ch;
      }
    }
    idx++;
  }
  if (skipDepth === null && pending) targetBuf().push(pending);
  for (const out of [rootOut, scopedOut, darkRootOut, darkScopedOut]) for (const part of [out.conditional, ...out.layers.values(), out.rest]) if (part.length > 0) part.push("\n");
}

function parseOuterVarCall(rawVal) {
  const s = String(rawVal || "").trim();
  if (!/^var\s*\(/i.test(s) || !s.endsWith(")")) return null;
  const openIdx = s.indexOf("(");
  let depth = 0;
  let quote = null;
  let firstComma = -1;
  for (let i = openIdx; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) i += quotedEscLen(s, i, s.length) - 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) {
        if (i !== s.length - 1) return null;
        break;
      }
    } else if (ch === "," && depth === 1 && firstComma === -1) {
      firstComma = i;
    }
  }
  if (depth !== 0) return null;
  const argStr = firstComma === -1 ? s.slice(openIdx + 1, -1) : s.slice(openIdx + 1, firstComma);
  const nameMatch = argStr.trim().match(/^--([a-zA-Z0-9_-]+)$/);
  if (!nameMatch) return null;
  const fallback = firstComma === -1 ? null : s.slice(firstComma + 1, -1).trim() || null;
  return { name: nameMatch[1], fallback };
}

function parseVarFallbackChain(rawVal, isFontWeight = false) {
  const chain = [];
  let cur = String(rawVal || "").trim();
  while (cur) {
    const parsed = parseOuterVarCall(cur);
    if (!parsed) {
      const norm = normalizeTokenValue(cur, isFontWeight);
      if (norm !== null) chain.push({ literal: norm });
      break;
    }
    chain.push({ alias: normalizeKey(parsed.name.replaceAll("-", ".")) });
    cur = parsed.fallback ? parsed.fallback.trim() : "";
  }
  return chain;
}

function extractCustomPropsFromSplitSlice(defaultCss, outMap, aliasesMap, fallbacksMap = new Map(), compositesMap = null, lockedKeys = new Set()) {
  const maskedCss = maskCssQuotedStringsPreservingLines(defaultCss);
  const canWrite = (k) => !lockedKeys.has(canonKey(k));
  const rawPathSegs = outMap.__rawPathSegs instanceof Map ? outMap.__rawPathSegs : (outMap.__rawPathSegs = new Map());
  const keysByCanon = new Map();
  const trackCanonKey = (k) => {
    const ck = canonKey(k);
    let set = keysByCanon.get(ck);
    if (!set) {
      set = new Set();
      keysByCanon.set(ck, set);
    }
    set.add(k);
  };
  for (const k of outMap.keys()) trackCanonKey(k);
  for (const k of aliasesMap.keys()) trackCanonKey(k);
  for (const k of fallbacksMap.keys()) trackCanonKey(k);
  if (compositesMap) for (const k of compositesMap.keys()) trackCanonKey(k);
  const purgeCanon = (ck) => {
    const existing = keysByCanon.get(ck);
    if (!existing) return;
    for (const ek of existing) {
      outMap.delete(ek);
      aliasesMap.delete(ek);
      fallbacksMap.delete(ek);
      if (compositesMap) compositesMap.delete(ek);
    }
    existing.clear();
  };
  const setAlias = (k, targetDot, fbChain, rawVarSeg = null) => {
    if (!canWrite(k)) return;
    aliasesMap.set(k, targetDot);
    outMap.delete(k);
    if (compositesMap) compositesMap.delete(k);
    if (fbChain) fallbacksMap.set(k, fbChain);
    else fallbacksMap.delete(k);
    if (rawVarSeg) rawPathSegs.set(canonKey(k), [rawVarSeg]);
    trackCanonKey(k);
  };
  const setComposite = (k, rawVal, rawVarSeg = null) => {
    if (!canWrite(k)) return;
    compositesMap.set(k, { __cssVarComposite: rawVal });
    outMap.delete(k);
    aliasesMap.delete(k);
    fallbacksMap.delete(k);
    if (rawVarSeg) rawPathSegs.set(canonKey(k), [rawVarSeg]);
    trackCanonKey(k);
  };
  const setLiteral = (k, norm, rawVarSeg = null) => {
    if (!canWrite(k)) return;
    outMap.set(k, norm);
    aliasesMap.delete(k);
    fallbacksMap.delete(k);
    if (compositesMap) compositesMap.delete(k);
    if (rawVarSeg) rawPathSegs.set(canonKey(k), [rawVarSeg]);
    trackCanonKey(k);
  };
  for (const m of maskedCss.matchAll(/(?<![a-zA-Z0-9_.&-])--([a-zA-Z0-9_-]+)\s*:(?!:)/g)) {
    const varName = m[1];
    let idx = m.index + m[0].length;
    let quote = null;
    let scssInterp = 0;
    let parenDepth = 0;
    while (idx < defaultCss.length) {
      const ch = defaultCss[idx];
      if (quote) {
        if (ch === "\\" && idx + 1 < defaultCss.length) {
          idx += quotedEscLen(defaultCss, idx, defaultCss.length);
          continue;
        }
        if (ch === quote || ch === "\n") quote = null;
        idx++;
        continue;
      }
      if (scssInterp > 0) {
        if (ch === "{") scssInterp++;
        else if (ch === "}") scssInterp--;
        idx++;
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "#" && defaultCss[idx + 1] === "{") {
        scssInterp++;
        idx += 2;
        continue;
      } else if (ch === "(") parenDepth++;
      else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if ((ch === ";" && parenDepth === 0) || ch === "{" || ch === "}") break;
      idx++;
    }
    const rawSeg = defaultCss.slice(m.index + m[0].length, idx);
    const rawVal = rawSeg.trim().replace(/\s*!\s*important\s*$/i, "").replace(/\s+/g, " ");
    const dotKey = normalizeKey(varName.replaceAll("-", "."));
    const rawKey = normalizeKey(varName);
    const isFwVar = isFontWeightKeyName(dotKey) || isFontWeightKeyName(rawKey);
    if (isFwVar) {
      if (canWrite(dotKey)) markFontWeightKey(outMap, dotKey);
      if (rawKey !== dotKey && canWrite(rawKey)) markFontWeightKey(outMap, rawKey);
    }
    const varParsed = parseOuterVarCall(rawVal);
    if (varParsed) {
      const targetDot = normalizeKey(varParsed.name.replaceAll("-", "."));
      const fbChain = varParsed.fallback ? parseVarFallbackChain(varParsed.fallback, isFwVar) : null;
      const validFb = fbChain && fbChain.length > 0 ? fbChain : null;
      if (canWrite(dotKey)) purgeCanon(canonKey(dotKey));
      setAlias(dotKey, targetDot, validFb, varName);
      if (rawKey !== dotKey) setAlias(rawKey, targetDot, validFb, varName);
      continue;
    }
    if (compositesMap && /\bvar\(\s*--[a-zA-Z0-9_-]+/i.test(rawVal)) {
      if (canWrite(dotKey)) purgeCanon(canonKey(dotKey));
      setComposite(dotKey, rawVal, varName);
      if (rawKey !== dotKey) setComposite(rawKey, rawVal, varName);
      continue;
    }
    const norm = normalizeTokenValue(rawVal, isFwVar);
    if (norm === null) continue;
    if (canWrite(dotKey)) purgeCanon(canonKey(dotKey));
    setLiteral(dotKey, norm, varName);
    if (rawKey !== dotKey) setLiteral(rawKey, norm, varName);
  }
}

function collectMapKeys(out, aliases, composites) {
  return new Set([...out.keys(), ...aliases.keys(), ...(composites ? composites.keys() : [])].map(canonKey));
}

function extractCssCustomProperties(cssText, outMap, aliasesMap, fallbacksMap = new Map(), compositesMap = null) {
  const { rootCss, scopedCss } = extractSplitCssText(cssText);
  const initialLocked = collectMapKeys(outMap, aliasesMap, compositesMap);
  extractCustomPropsFromSplitSlice(rootCss, outMap, aliasesMap, fallbacksMap, compositesMap, initialLocked);
  const scopedLocked = collectMapKeys(outMap, aliasesMap, compositesMap);
  extractCustomPropsFromSplitSlice(scopedCss, outMap, aliasesMap, fallbacksMap, compositesMap, scopedLocked);
}

function canonFsPath(p) {
  try {
    return (realpathSync.native || realpathSync)(p);
  } catch {
    return resolve(p);
  }
}

function findSymlinkRoot(dirPath) {
  let cur = resolve(dirPath);
  let root = null;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) break;
    try {
      if (dirname(parent) !== parent && lstatSync(cur).isSymbolicLink()) root = parent;
    } catch {}
    cur = parent;
  }
  return root;
}

function assertContainedTargetPath(absPath, label, { allowFileSymlink = false, allowDir = true, allowFile = true, extraAllowedRoots = [] } = {}) {
  const capLabel = label.charAt(0).toUpperCase() + label.slice(1);
  let lst;
  try {
    lst = lstatSync(absPath);
  } catch {
    throw new Error(`${capLabel} target not found: ${absPath}`);
  }
  let st;
  try {
    st = statSync(absPath);
  } catch {
    if (lst.isSymbolicLink()) throw new Error(`Refusing symlink ${label} target: ${absPath}`);
    throw new Error(`${capLabel} target not found: ${absPath}`);
  }
  if (st.isDirectory() && !allowDir) throw new Error(`${capLabel} directory not found: ${absPath}`);
  if (st.isFile() && !allowFile) throw new Error(`${capLabel} target is not a directory: ${absPath}`);
  if (!st.isDirectory() && !st.isFile()) throw new Error(`${capLabel} target is not a file or directory: ${absPath}`);
  if (lst.isSymbolicLink() && !st.isDirectory() && !allowFileSymlink) {
    throw new Error(`Refusing symlink ${label} target: ${absPath}`);
  }
  const absDir = st.isDirectory() ? absPath : dirname(absPath);
  const symRoot = findSymlinkRoot(absDir);
  if (lst.isSymbolicLink() || symRoot) {
    const baseRoot = findGitRoot(symRoot || absDir) || (symRoot || absDir);
    const candidates = [baseRoot, ...extraAllowedRoots.filter(Boolean)];
    let realAbs = null;
    try {
      realAbs = (realpathSync.native || realpathSync)(absPath);
    } catch {
      realAbs = null;
    }
    const contained =
      Boolean(realAbs) &&
      candidates.some((base) => {
        try {
          const realBase = (realpathSync.native || realpathSync)(base);
          return isWithinRoot(realAbs, realBase);
        } catch {
          return false;
        }
      });
    if (!contained) {
      throw new Error(`Refusing symlink ${label} target: ${absPath}`);
    }
  }
  return { lst, st };
}

function resolveTokensProjectRoot(tokensArg, targetAbs) {
  if (!tokensArg) return null;
  try {
    const tokensAbs = resolve(tokensArg);
    const tokensDir = existsSync(tokensAbs) && statSync(tokensAbs).isDirectory() ? tokensAbs : dirname(tokensAbs);
    const tokensSymRoot = findSymlinkRoot(tokensDir);
    const tokensRoot = tokensSymRoot ? findGitRoot(tokensSymRoot) || tokensSymRoot : findGitRoot(tokensDir) || tokensDir;
    const relTok = relative(tokensRoot, targetAbs);
    if (relTok !== ".." && !relTok.startsWith(`..${sep}`) && !isAbsolute(relTok)) {
      return tokensRoot;
    }
  } catch {}
  return null;
}

/** The canonical keys of `keys` and of every token whose value refers to one of them, directly or through others. */
function affectedCanons(keys, aliases, fallbacks, composites) {
  const affected = new Set([...keys].map(canonKey));
  let changed = true;
  while (changed) {
    changed = false;
    for (const [k, target] of aliases.entries()) {
      const ck = canonKey(k);
      if (affected.has(ck)) continue;
      const fbSteps = fallbacks.get(k);
      const isHit =
        affected.has(canonKey(target)) ||
        (Array.isArray(fbSteps) && fbSteps.some((st2) => st2?.alias && affected.has(canonKey(st2.alias))));
      if (isHit) {
        affected.add(ck);
        changed = true;
      }
    }
    for (const [k, rawV] of composites.entries()) {
      const ck = canonKey(k);
      if (affected.has(ck)) continue;
      const rawStr = rawV && typeof rawV === "object" && typeof rawV.__cssVarComposite === "string" ? rawV.__cssVarComposite : JSON.stringify(rawV);
      let isHit = false;
      for (const vm of String(rawStr || "").matchAll(/--([a-zA-Z0-9_-]+)/g)) {
        if (
          affected.has(canonKey(normalizeKey(vm[1].replaceAll("-", ".")))) ||
          affected.has(canonKey(normalizeKey(vm[1])))
        ) {
          isHit = true;
          break;
        }
      }
      if (!isHit) {
        for (const rm of String(rawStr || "").matchAll(/\{([^}]+)\}/g)) {
          if (affected.has(canonKey(normalizeKey(rm[1])))) {
            isHit = true;
            break;
          }
        }
      }
      if (isHit) {
        affected.add(ck);
        changed = true;
      }
    }
  }
  return affected;
}

export function loadDefinedTokens(tokensArg, excludeFiles = new Set(), options = {}) {
  const abs = resolve(tokensArg);
  if (!existsSync(abs)) throw new Error(`Tokens target not found: ${abs}`);
  const canonExcludes = new Set([...excludeFiles].map(canonFsPath));
  const out = new Map();
  out.__modes = new Set();
  const aliases = new Map();
  const fallbacks = new Map();
  const composites = new Map();
  const { st } = assertContainedTargetPath(abs, "tokens", { allowFileSymlink: false });

  const rawJsonEntries = [];
  const seenJsonFiles = new Set();
  const cssTexts = [];

  const hasThemeExtModeLeaf = (node) => {
    const modeObj = getExtModes(node);
    return Boolean(modeObj && Object.keys(modeObj).some((mk) => /^(light|dark)$/i.test(mk)));
  };
  const hasThemeExtModeTree = (node) => {
    if (!node || typeof node !== "object") return false;
    if (Array.isArray(node)) return node.some(hasThemeExtModeTree);
    if (hasThemeExtModeLeaf(node)) return true;
    return Object.entries(node).some(([k, v]) => (!k.startsWith("$") || k === "$root") && v && typeof v === "object" && hasThemeExtModeTree(v));
  };

  const isRawTokenLeaf = (obj) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
    if (
      hasOwn(obj, "$value") ||
      (hasOwn(obj, "$ref") && typeof obj.$ref === "string") ||
      (isW3cStructuredValueObj(obj) && !hasNestedTokenDescendant(obj)) ||
      (Boolean(getExtModes(obj)) && !hasNonMetaObjectChild(obj))
    ) {
      return true;
    }
    return hasOwn(obj, "value") && !hasNestedTokenDescendant(obj);
  };

  const mergeRawTokenTrees = (target, incoming) => {
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return target;
    for (const [k, v] of Object.entries(incoming)) {
      if (DANGEROUS_OBJ_KEYS.has(k)) continue;
      const existing = hasOwn(target, k) ? target[k] : undefined;
      if (
        existing &&
        typeof existing === "object" &&
        !Array.isArray(existing) &&
        v &&
        typeof v === "object" &&
        !Array.isArray(v) &&
        !k.startsWith("$") &&
        k !== "extensions" &&
        !isRawTokenLeaf(existing) &&
        !isRawTokenLeaf(v)
      ) {
        const exType = hasOwn(existing, "$type")
          ? existing.$type
          : hasOwn(existing, "type") && typeof existing.type === "string"
          ? existing.type
          : null;
        const inType = hasOwn(v, "$type")
          ? v.$type
          : hasOwn(v, "type") && typeof v.type === "string"
          ? v.type
          : null;
        if (exType !== inType) {
          delete existing.$type;
          if (hasOwn(existing, "type") && typeof existing.type === "string") delete existing.type;
          const cleanV = cloneSafeDtcgValue(v);
          delete cleanV.$type;
          if (hasOwn(cleanV, "type") && typeof cleanV.type === "string") delete cleanV.type;
          mergeRawTokenTrees(existing, cleanV);
        } else {
          mergeRawTokenTrees(existing, v);
        }
      } else if (!hasOwn(target, k)) {
        target[k] = v && typeof v === "object" ? cloneSafeDtcgValue(v) : v;
      }
    }
    return target;
  };

  const queueTokenJson = (parsed, relForMode, sourcePath = null) => {
    if (sourcePath) {
      const cs = canonFsPath(sourcePath);
      if (seenJsonFiles.has(cs)) return;
      seenJsonFiles.add(cs);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const safeParsed = cloneSafeDtcgValue(parsed);
    const modeTarget = slashPath(String(relForMode || ""));
    const hasLightSeg = /(?:^|[/_.-])light(?:[/_.-]|\.tokens?\.json$|\.json$)/i.test(modeTarget);
    const hasDarkSeg = /(?:^|[/_.-])dark(?:[/_.-]|\.tokens?\.json$|\.json$)/i.test(modeTarget);
    const hasLeadingRootMode = Object.keys(safeParsed).some((k) => /^(light|dark)$/i.test(k));
    const hasInternalModes = hasLeadingRootMode || (st.isFile() && hasThemeExtModeTree(safeParsed));
    const fileMode = hasLightSeg && hasDarkSeg ? null : hasInternalModes ? null : hasLightSeg ? "light" : hasDarkSeg ? "dark" : null;
    rawJsonEntries.push({ parsed: safeParsed, fileMode });
  };

  const scanDir = (dir, scanOpts = {}) => {
    const jsonOnly = Boolean(scanOpts?.jsonOnly);
    let rootReal;
    try {
      rootReal = realpathSync(dir);
    } catch {
      return;
    }
    const exclusionClass = defaultExclusions(dir);
    const isExcludedDefinedRel = (relPath, isDirEntry = false) =>
      exclusionClass(relPath, isDirEntry) !== "" || (!isDirEntry && /(?:^|[._-])(?:test|mock|fixture)(?:$|[._-])/i.test(basename(relPath)));
    const isHardAuthJsonTarget = (fileNameLow, relPath) =>
      fileNameLow.endsWith(".json") &&
      (/(?:^|[/_.-])(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer|snooze|reset|verify|invite)[/_.-]?tokens?(?:[._-][^/]*)?\.json$/i.test(
        relPath
      ) ||
        /(?:^|[._-])(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer|snooze|reset|verify|invite)(?:$|[._-]).*tokens?(?:[._-][^/]*)?\.json$/i.test(
          fileNameLow
        ) ||
        /(?:^|\/)(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer)\/.+\.json$/i.test(relPath));
    const isSoftAuthWordJson = (fileNameLow) =>
      fileNameLow.endsWith(".json") &&
      /(?:^|[._-])(?:auth|csrf|jwt|oauth|oa|session|refresh|access|api|secret|bearer|snooze|reset|verify|invite)(?:$|[._-])/.test(
        fileNameLow
      );
    const visitedDirs = new Set();
    const visitedFiles = new Set();
    const walk = (cur) => {
      let realCur = cur;
      try {
        realCur = realpathSync(cur);
      } catch {
        return;
      }
      if (!isWithinRoot(realCur, rootReal)) return;
      if (visitedDirs.has(realCur)) return;
      visitedDirs.add(realCur);
      let entries = [];
      try {
        entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
      } catch {
        return;
      }
      for (const e of entries) {
        const full = join(cur, e.name);
        let isDir = e.isDirectory();
        let isFile = e.isFile();
        let resolvedEntry = null;
        if (e.isSymbolicLink()) {
          try {
            const realEntry = realpathSync(full);
            if (!isWithinRoot(realEntry, rootReal)) continue;
            resolvedEntry = realEntry;
            const fst = statSync(full);
            isDir = fst.isDirectory();
            isFile = fst.isFile();
          } catch {
            continue;
          }
        }
        if (isDir) {
          const dirRel = slashPath(relative(dir, full));
          let realEntryDir = resolvedEntry;
          if (!realEntryDir) {
            try {
              realEntryDir = realpathSync(full);
            } catch {
              continue;
            }
          }
          if (!isWithinRoot(realEntryDir, rootReal)) continue;
          const realDirRel = slashPath(relative(rootReal, realEntryDir));
          if (isExcludedDefinedRel(dirRel, true) || isExcludedDefinedRel(realDirRel, true)) continue;
          walk(full);
          continue;
        }
        if (!isFile) continue;
        {
          let realFile = resolvedEntry;
          if (!realFile) {
            try {
              realFile = realpathSync(full);
            } catch {
              continue;
            }
          }
          if (!isWithinRoot(realFile, rootReal)) continue;
          if (canonExcludes.has(canonFsPath(full)) || canonExcludes.has(canonFsPath(realFile))) continue;
          const rel = slashPath(relative(dir, full));
          const realRel = slashPath(relative(rootReal, realFile));
          if (isExcludedDefinedRel(rel, false) || isExcludedDefinedRel(realRel, false)) continue;
          const low = e.name.toLowerCase();
          const realLow = basename(realFile).toLowerCase();
          if (isHardAuthJsonTarget(low, rel) || isHardAuthJsonTarget(realLow, realRel)) continue;
          const isSoftAuth = isSoftAuthWordJson(low) || isSoftAuthWordJson(realLow);
          if (visitedFiles.has(realFile)) continue;
          visitedFiles.add(realFile);
          const isTokenRootDir = /^(?:tokens|design-tokens)$/i.test(basename(resolve(dir)));
          const isInCanonicalTokDir =
            isTokenRootDir || /(^|\/)(?:tokens|design-tokens)\/(?:.+\/)?[^/]+\.json$/i.test(rel);
          if (
            low.endsWith(".json") &&
            (/\.tokens\.json$/.test(low) ||
              /(?:^|[._-])tokens?(?:[._-][^/]*)?\.json$/.test(low) ||
              isInCanonicalTokDir) &&
            (!isSoftAuth || isInCanonicalTokDir) &&
            !/(?:^|\/)(?:package|tsconfig[^/]*|.*schema.*|meta)\.json$/i.test(low)
          ) {
            try {
              if (statSync(full).size > 10_000_000) continue;
              const rawTokJson = readDecodedText(full);
              if (rawTokJson === null) continue;
              const ev = hasDesignTokenEvidence(rawTokJson);
              if (!(isSoftAuth ? ev.dtcg : ev.valid)) continue;
              const parsed = JSON.parse(rawTokJson);
              if (typeof parsed?.schema === "string" && parsed.schema.startsWith("dsaf-")) continue;
              queueTokenJson(parsed, rel, full);
            } catch {}
          } else if (!jsonOnly && (low.endsWith(".css") || low.endsWith(".scss"))) {
            try {
              if (statSync(full).size <= 10_000_000) {
                const cssTxt = readDecodedText(full);
                if (cssTxt !== null) cssTexts.push(cssTxt);
              }
            } catch {}
          }
        }
      }
    };
    walk(dir);
  };

  if (st.isDirectory()) {
    scanDir(abs);
    if (rawJsonEntries.length === 0 && options?.fallbackTokenRoot) {
      const fbRoot = resolve(options.fallbackTokenRoot);
      if (fbRoot !== abs) {
        let fbOk = false;
        try {
          assertContainedTargetPath(fbRoot, "fallback tokens", { allowFile: false, extraAllowedRoots: [abs] });
          fbOk = true;
        } catch {}
        if (fbOk) {
          scanDir(fbRoot, { jsonOnly: true });
          if (rawJsonEntries.length === 0 && cssTexts.length === 0) {
            for (const sub of ["tokens", "design-tokens"]) {
              const subDir = join(fbRoot, sub);
              try {
                assertContainedTargetPath(subDir, "fallback tokens", { allowFile: false, extraAllowedRoots: [fbRoot] });
                scanDir(subDir);
              } catch {}
            }
          }
        }
      }
    }
  } else if (abs.toLowerCase().endsWith(".json")) {
    const absSt = statSync(abs);
    if (absSt.size > 10_000_000) throw new Error(`Tokens JSON exceeds 10 MB limit (${absSt.size} bytes): ${abs}`);
    const rawJsonTxt = readDecodedText(abs);
    if (rawJsonTxt === null) throw new Error(`Invalid or binary tokens JSON '${abs}': unreadable encoding.`);
    const json = parseJsonText(rawJsonTxt);
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      throw new Error(`Invalid tokens JSON '${abs}': must be a JSON object.`);
    }
    if (json.schema && String(json.schema).startsWith("dsaf-tokens/")) {
      const manifestDir = dirname(abs);
      const gitRoot = findGitRoot(manifestDir);
      const fallbackRoot = options?.fallbackTokenRoot ? resolve(options.fallbackTokenRoot) : null;
      let allowedDir = gitRoot || fallbackRoot || manifestDir;
      if (!gitRoot && !fallbackRoot) {
        const dirBase = basename(manifestDir);
        const parentDir = dirname(manifestDir);
        const sysTmp = realpathSync(tmpdir());
        const rawTmp = resolve(tmpdir());
        if (
          /^(?:reports?|audit-output|dsaf-audit-output|\.dsaf|dist|build|out)$/i.test(dirBase) &&
          parentDir !== manifestDir &&
          dirname(parentDir) !== parentDir &&
          realpathSync(parentDir) !== sysTmp &&
          realpathSync(parentDir) !== rawTmp
        ) {
          allowedDir = parentDir;
        }
      }
      let allowedBaseReal = null;
      try {
        allowedBaseReal = realpathSync(allowedDir);
      } catch {
        allowedBaseReal = null;
      }

      const targetStr = typeof json.target === "string" && json.target.trim() ? json.target.trim() : null;
      const resolvedTarget = targetStr ? (isAbsolute(targetStr) ? targetStr : resolve(manifestDir, targetStr)) : null;
      let targetStat = null;
      let targetAllowed = false;
      if (resolvedTarget && existsSync(resolvedTarget) && allowedBaseReal) {
        try {
          const realTarget = realpathSync(resolvedTarget);
          if (isWithinRoot(realTarget, allowedBaseReal)) {
            targetStat = statSync(resolvedTarget);
            targetAllowed = true;
          }
        } catch {
          targetStat = null;
          targetAllowed = false;
        }
      }
      if (targetAllowed && targetStat?.isDirectory()) {
        scanDir(resolvedTarget);
      } else if (targetAllowed && targetStat?.isFile() && !canonExcludes.has(canonFsPath(resolvedTarget))) {
        const tLow = resolvedTarget.toLowerCase();
        if (tLow.endsWith(".json")) {
          try {
            if (targetStat.size <= 10_000_000) {
              const targetTxt = readDecodedText(resolvedTarget);
              if (targetTxt !== null) {
                const parsedTarget = parseJsonText(targetTxt);
                if (!(typeof parsedTarget?.schema === "string" && parsedTarget.schema.startsWith("dsaf-"))) {
                  queueTokenJson(parsedTarget, basename(resolvedTarget), resolvedTarget);
                }
              }
            }
          } catch {}
        } else if (tLow.endsWith(".css") || tLow.endsWith(".scss")) {
          try {
            if (targetStat.size <= 10_000_000) {
              const cssTxt = readDecodedText(resolvedTarget);
              if (cssTxt !== null) cssTexts.push(cssTxt);
            }
          } catch {}
        }
      }
      if (Array.isArray(json.dtcgFiles)) {
        const manifestBase =
          targetAllowed && targetStat?.isDirectory()
            ? resolvedTarget
            : targetAllowed && targetStat?.isFile()
            ? dirname(resolvedTarget)
            : manifestDir;
        let manifestBaseReal = null;
        try {
          manifestBaseReal = realpathSync(manifestBase);
        } catch {
          manifestBaseReal = null;
        }
        for (const df of json.dtcgFiles) {
          if (!manifestBaseReal || !allowedBaseReal || !df || typeof df !== "object" || typeof df.file !== "string" || !df.file.trim()) continue;
          const p = resolve(manifestBase, df.file);
          if (!existsSync(p)) continue;
          let realP;
          try {
            realP = realpathSync(p);
          } catch {
            continue;
          }
          if (!isWithinRoot(realP, manifestBaseReal) || !isWithinRoot(realP, allowedBaseReal)) continue;
          const pSt = statSync(p);
          if (pSt.isFile() && pSt.size <= 10_000_000 && !canonExcludes.has(canonFsPath(p))) {
            try {
              const dfTxt = readDecodedText(p);
              if (dfTxt !== null) queueTokenJson(parseJsonText(dfTxt), df.file, p);
            } catch {}
          }
        }
      }
    } else if (!canonExcludes.has(canonFsPath(abs))) {
      queueTokenJson(json, basename(abs), abs);
    }
  } else if (!canonExcludes.has(canonFsPath(abs))) {
    if (st.size > 10_000_000) throw new Error(`CSS/SCSS file exceeds 10 MB limit (${st.size} bytes): ${abs}`);
    const cssTxt = readDecodedText(abs);
    if (cssTxt === null) throw new Error(`Invalid or binary CSS/SCSS file: ${abs}`);
    cssTexts.push(cssTxt);
  }

  // Pass 1: collect mode-local paths before cross-file $extends so mode-local refs stay bound to source mode
  if (rawJsonEntries.length > 0) {
    const modeLocalRawKeys = { light: new Set(), dark: new Set() };
    const modeExtendsRawGroups = { light: new Set(), dark: new Set() };
    const collectRawPaths = (node, segs, fm) => {
      if (!node || typeof node !== "object" || Array.isArray(node)) return;
      const pKey = normalizeKey(segs.join("."));
      const cpKey = canonKey(pKey);
      const isLeaf = Boolean(pKey && isRawTokenLeaf(node));
      if (isLeaf && fm && hasThemeExtModeLeaf(node)) return;
      if (fm && cpKey && !/^(light|dark)(?:\.|$)/i.test(cpKey)) {
        if (typeof node.$extends === "string") modeExtendsRawGroups[fm].add(cpKey);
        modeLocalRawKeys[fm].add(cpKey);
      }
      if (isLeaf) return;
      for (const [k, v] of Object.entries(node)) {
        if (k === "$root" && v && typeof v === "object" && !Array.isArray(v)) {
          collectRawPaths(v, segs, fm);
          continue;
        }
        if (k.startsWith("$") || k === "extensions") continue;
        if ((k === "type" || k === "description") && (v == null || typeof v !== "object")) continue;
        if (v && typeof v === "object" && !Array.isArray(v)) collectRawPaths(v, [...segs, k], fm);
      }
    };
    for (const { parsed, fileMode } of rawJsonEntries) {
      if (fileMode) collectRawPaths(parsed, [], fileMode);
    }
    const isFmLocal = (candRaw, fm) => {
      const ck = canonKey(normalizeKey(String(candRaw || "").replace(/\.\$root$/i, "")));
      if (!ck || /^(light|dark)(?:\.|$)/i.test(ck)) return false;
      if (modeLocalRawKeys[fm].has(ck)) return true;
      const parts = ck.split(".");
      for (let pi = parts.length - 1; pi >= 1; pi--) {
        if (modeExtendsRawGroups[fm].has(parts.slice(0, pi).join("."))) return true;
      }
      return false;
    };
    const rewriteModePtr = (ref, fm) => {
      if (typeof ref !== "string" || !ref.startsWith("#/")) return ref;
      const segs = ref.slice(2).split("/").filter(Boolean).map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
      for (let i = segs.length; i > 0; i--) {
        if (i < segs.length && segs[i] !== "$value" && segs[i] !== "value" && segs[i] !== "$extensions" && segs[i] !== "extensions") continue;
        const cand = segs.slice(0, i).filter((seg) => seg !== "$root").join(".");
        if (isFmLocal(cand, fm)) return `#/${fm}/${ref.slice(2)}`;
      }
      return ref;
    };
    const rewriteModeVal = (val, fm) => {
      if (typeof val === "string") {
        const m = val.trim().match(/^\{([^}]+)\}$/);
        if (m) {
          const inner = m[1].trim();
          return isFmLocal(inner, fm) ? `{${fm}.${inner}}` : val;
        }
        if (/\{([^{}:;,"'()\r\n]+)\}/.test(val)) {
          return val.replace(/\{([^{}:;,"'()\r\n]+)\}/g, (full, rawInner) => {
            const inner = rawInner.trim();
            return inner && isFmLocal(inner, fm) ? `{${fm}.${inner}}` : full;
          });
        }
        return val;
      }
      if (Array.isArray(val)) return val.map((x) => rewriteModeVal(x, fm));
      if (val && typeof val === "object") {
        const outObj = {};
        for (const [ok, ov] of Object.entries(val)) {
          outObj[ok] = ok === "$ref" ? rewriteModePtr(ov, fm) : rewriteModeVal(ov, fm);
        }
        return outObj;
      }
      return val;
    };
    const qualifyParsedForFileMode = (node, fm, pathSegs = []) => {
      if (!node || typeof node !== "object") return node;
      if (Array.isArray(node)) return node.map((x) => qualifyParsedForFileMode(x, fm, pathSegs));
      const curCanon = canonKey(normalizeKey(pathSegs.join(".")));
      const isSelfOrAncestorCanon = (candRaw) => {
        const ck = canonKey(normalizeKey(String(candRaw || "").replace(/\.\$root$/i, "")));
        return Boolean(curCanon && ck) && (ck === curCanon || curCanon.startsWith(`${ck}.`));
      };
      const rewriteExtendsModeRef = (v) => {
        const trimmed = v.trim();
        if (trimmed.startsWith("#/")) {
          const segs = trimmed
            .slice(2)
            .split("/")
            .filter(Boolean)
            .map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
          if (segs.length > 0 && segs[segs.length - 1] === "$value") segs.pop();
          const cand = segs.filter((seg) => seg !== "$root").join(".");
          return isSelfOrAncestorCanon(cand) ? v : rewriteModePtr(trimmed, fm);
        }
        const m = trimmed.match(/^\{([^}]+)\}$/);
        if (m && isSelfOrAncestorCanon(m[1].trim())) {
          return v;
        }
        return rewriteModeVal(v, fm);
      };
      const rewriteExtModeRefs = (val) => {
        if (Array.isArray(val)) return val.map((x) => rewriteExtModeRefs(x));
        if (val && typeof val === "object") {
          const outObj = {};
          for (const [ok, ov] of Object.entries(val)) {
            if (ok === "$ref" && typeof ov === "string") {
              outObj[ok] = rewriteModePtr(ov, fm);
            } else if (ok.toLowerCase() === fm) {
              outObj[ok] = rewriteModeVal(ov, fm);
            } else {
              outObj[ok] = rewriteExtModeRefs(ov);
            }
          }
          return outObj;
        }
        return val;
      };
      const copy = {};
      for (const [k, v] of Object.entries(node)) {
        if (DANGEROUS_OBJ_KEYS.has(k)) continue;
        if (k === "$ref" && typeof v === "string") {
          copy[k] = rewriteModePtr(v, fm);
        } else if (k === "$extends" && typeof v === "string") {
          copy[k] = rewriteExtendsModeRef(v);
        } else if (k === "$value" || k === "value") {
          copy[k] = rewriteModeVal(v, fm);
        } else if (k === "$extensions" || k === "extensions") {
          copy[k] = rewriteExtModeRefs(v);
        } else {
          const nextSegs = k === "$root" ? pathSegs : [...pathSegs, k];
          copy[k] = v && typeof v === "object" ? qualifyParsedForFileMode(v, fm, nextSegs) : v;
        }
      }
      return copy;
    };
    const materializeInheritedTypes = (node, inheritedType = "", isRoot = true) => {
      if (!node || typeof node !== "object" || Array.isArray(node)) return node;
      const ownType = String(
        (hasOwn(node, "$type") && node.$type) || (hasOwn(node, "type") && typeof node.type === "string" ? node.type : "") || ""
      ).trim();
      const effType = ownType || inheritedType;
      if (isRawTokenLeaf(node)) {
        const leaf = cloneSafeDtcgValue(node);
        if (effType && !hasOwn(leaf, "$type") && !hasOwn(leaf, "type")) leaf.$type = effType;
        return leaf;
      }
      const hasExtends = hasOwn(node, "$extends") && typeof node.$extends === "string";
      const outNode = {};
      if (!isRoot && !ownType && effType && !hasExtends) {
        outNode.$type = effType;
      } else if (hasExtends && ownType) {
        outNode.$__dsafExtendsType = ownType;
      } else if (hasExtends && !ownType && inheritedType) {
        outNode.$__dsafFallbackType = inheritedType;
      }
      const childType = hasExtends ? ownType : effType;
      for (const [k, v] of Object.entries(node)) {
        if (DANGEROUS_OBJ_KEYS.has(k)) continue;
        if ((isRoot || hasExtends) && (k === "$type" || (k === "type" && typeof v === "string"))) continue;
        if (k === "$root" && v && typeof v === "object" && !Array.isArray(v)) {
          outNode[k] = materializeInheritedTypes(v, childType, false);
        } else if (k === "$extensions" || k === "extensions" || k.startsWith("$")) {
          outNode[k] = v && typeof v === "object" ? cloneSafeDtcgValue(v) : v;
        } else if (v && typeof v === "object" && !Array.isArray(v)) {
          outNode[k] = materializeInheritedTypes(v, childType, false);
        } else {
          outNode[k] = v;
        }
      }
      return outNode;
    };
    const splitFileModeExtModeRawTree = (node) => {
      if (!node || typeof node !== "object" || Array.isArray(node)) return { modeTree: node, rootTree: null };
      if (isRawTokenLeaf(node)) {
        return hasThemeExtModeLeaf(node) ? { modeTree: null, rootTree: node } : { modeTree: node, rootTree: null };
      }
      const modeOut = {};
      const rootOut = {};
      let hasModeChild = false;
      let hasRootChild = false;
      for (const [k, v] of Object.entries(node)) {
        if (k === "$root" && v && typeof v === "object" && !Array.isArray(v)) {
          const sub = splitFileModeExtModeRawTree(v);
          if (sub.modeTree) {
            modeOut[k] = sub.modeTree;
            hasModeChild = true;
          }
          if (sub.rootTree) {
            rootOut[k] = sub.rootTree;
            hasRootChild = true;
          }
        } else if (k.startsWith("$") || k === "extensions" || v == null || typeof v !== "object" || Array.isArray(v)) {
          modeOut[k] = v;
          if (k === "$extends") hasModeChild = true;
          if (k === "$type" || k === "type") rootOut[k] = v;
        } else {
          const sub = splitFileModeExtModeRawTree(v);
          if (sub.modeTree) {
            modeOut[k] = sub.modeTree;
            hasModeChild = true;
          }
          if (sub.rootTree) {
            rootOut[k] = sub.rootTree;
            hasRootChild = true;
          }
        }
      }
      return {
        modeTree: hasModeChild ? modeOut : null,
        rootTree: hasRootChild ? rootOut : null,
      };
    };
    const combinedRawTree = {};
    for (const { parsed, fileMode } of rawJsonEntries) {
      const typed = materializeInheritedTypes(parsed);
      const qualified = fileMode ? qualifyParsedForFileMode(typed, fileMode) : typed;
      if (fileMode) {
        const splitTrees = splitFileModeExtModeRawTree(qualified);
        if (splitTrees.modeTree) mergeRawTokenTrees(combinedRawTree, { [fileMode]: splitTrees.modeTree });
        if (splitTrees.rootTree) mergeRawTokenTrees(combinedRawTree, splitTrees.rootTree);
      } else {
        mergeRawTokenTrees(combinedRawTree, qualified);
      }
    }
    const expandedTree = resolveDtcgExtends(combinedRawTree);
    flattenGenericTokens(expandedTree, [], out, aliases, composites, out.__modes, true);
    propagateModeAffectedTokens(out, aliases, composites);
  }
  const rawDtcgKeys = new Set([
    ...out.keys(),
    ...aliases.keys(),
    ...composites.keys(),
    ...(out.__pointerRefs instanceof Map ? out.__pointerRefs.keys() : []),
  ]);

  // Pass 2 & 3: merge all :root/@theme CSS custom properties before component-scoped rules
  const { rootCss, scopedCss, darkRootCss, darkScopedCss, darkConditionalCss } = extractSplitCssText(...cssTexts);
  if (rootCss) {
    const lockedAfterDtcg = collectMapKeys(out, aliases, composites);
    extractCustomPropsFromSplitSlice(rootCss, out, aliases, fallbacks, composites, lockedAfterDtcg);
  }
  if (scopedCss) {
    const lockedAfterRoot = collectMapKeys(out, aliases, composites);
    extractCustomPropsFromSplitSlice(scopedCss, out, aliases, fallbacks, composites, lockedAfterRoot);
  }
  const baseCanons = collectMapKeys(out, aliases, composites);

  const baseOut = new Map(out);
  if (out.__modes) baseOut.__modes = out.__modes;
  if (out.__numericKeys) baseOut.__numericKeys = out.__numericKeys;
  if (out.__nonLengthKeys) baseOut.__nonLengthKeys = out.__nonLengthKeys;
  if (out.__fontWeightKeys) baseOut.__fontWeightKeys = out.__fontWeightKeys;
  if (out.__rawTree) baseOut.__rawTree = out.__rawTree;
  if (out.__pointerRefs) baseOut.__pointerRefs = out.__pointerRefs;
  if (out.__extModeOrigin) baseOut.__extModeOrigin = out.__extModeOrigin;
  if (out.__extModeLightTwins) baseOut.__extModeLightTwins = out.__extModeLightTwins;
  if (out.__rawPathSegs instanceof Map) baseOut.__rawPathSegs = new Map(out.__rawPathSegs);
  if (out.__explicitKeyModes instanceof Map) baseOut.__explicitKeyModes = new Map(out.__explicitKeyModes);
  resolveAliases(out, aliases, fallbacks, composites);
  out.__dtcgKeys = new Set([...rawDtcgKeys].filter((k) => out.has(k)));
  // Tokens that the CSS gives more than one value (`[data-density=compact] { --space-2: 12px }`), or that use such a one.
  const cssDeclCounts = new Map();
  for (const css of cssTexts) {
    for (const m of stripCommentsPreservingLines(css, { allowJsx: false, isCssOnly: true }).matchAll(/(?<![\w-])--([\w-]+)\s*:/g)) {
      const key = normalizeKey(m[1].replaceAll("-", "."));
      cssDeclCounts.set(key, (cssDeclCounts.get(key) || 0) + 1);
    }
  }
  const redeclared = [...cssDeclCounts].filter(([, n]) => n > 1).map(([k]) => k);
  Object.defineProperty(out, "__redeclaredCanons", { value: affectedCanons(redeclared, aliases, fallbacks, composites), enumerable: false });

  if (darkRootCss || darkScopedCss || darkConditionalCss.some(Boolean)) {
    const darkOut = new Map();
    const darkAliases = new Map();
    const darkFallbacks = new Map();
    const darkComposites = new Map();
    if (darkRootCss) {
      extractCustomPropsFromSplitSlice(darkRootCss, darkOut, darkAliases, darkFallbacks, darkComposites, new Set());
    }
    if (darkScopedCss) {
      const lockedAfterDarkRoot = collectMapKeys(darkOut, darkAliases, darkComposites);
      extractCustomPropsFromSplitSlice(darkScopedCss, darkOut, darkAliases, darkFallbacks, darkComposites, lockedAfterDarkRoot);
    }
    for (const css of darkConditionalCss.filter(Boolean)) {
      const locked = new Set([...baseCanons, ...collectMapKeys(darkOut, darkAliases, darkComposites)]);
      extractCustomPropsFromSplitSlice(css, darkOut, darkAliases, darkFallbacks, darkComposites, locked);
    }
    const darkKeys = new Set([...darkOut.keys(), ...darkAliases.keys(), ...darkComposites.keys()]);
    const darkOverrideCanons = new Set([...darkKeys].map(canonKey));
    const filterNotDarkOverridden = (map) => {
      const next = new Map();
      for (const [k, v] of map.entries()) {
        if (!darkOverrideCanons.has(canonKey(k))) next.set(k, v);
      }
      return next;
    };
    const mergedDarkOut = filterNotDarkOverridden(baseOut);
    for (const [k, v] of darkOut.entries()) mergedDarkOut.set(k, v);
    if (out.__modes) mergedDarkOut.__modes = out.__modes;
    if (out.__numericKeys) mergedDarkOut.__numericKeys = out.__numericKeys;
    if (out.__nonLengthKeys) mergedDarkOut.__nonLengthKeys = out.__nonLengthKeys;
    if (out.__fontWeightKeys) mergedDarkOut.__fontWeightKeys = out.__fontWeightKeys;
    if (out.__rawTree) mergedDarkOut.__rawTree = out.__rawTree;
    if (out.__pointerRefs instanceof Map) mergedDarkOut.__pointerRefs = filterNotDarkOverridden(out.__pointerRefs);
    if (out.__extModeOrigin) mergedDarkOut.__extModeOrigin = out.__extModeOrigin;
    if (out.__extModeLightTwins) mergedDarkOut.__extModeLightTwins = out.__extModeLightTwins;
    if (out.__rawPathSegs instanceof Map || darkOut.__rawPathSegs instanceof Map) {
      const nextRaw = new Map(out.__rawPathSegs || []);
      if (darkOut.__rawPathSegs instanceof Map) {
        for (const [rk, rv] of darkOut.__rawPathSegs.entries()) nextRaw.set(rk, rv);
      }
      mergedDarkOut.__rawPathSegs = nextRaw;
    }
    if (out.__explicitKeyModes instanceof Map) {
      mergedDarkOut.__explicitKeyModes = new Map(
        [...out.__explicitKeyModes.entries()].filter(([ek]) => !darkOverrideCanons.has(canonKey(ek)))
      );
    }
    const mergedDarkAliases = filterNotDarkOverridden(aliases);
    for (const [k, v] of darkAliases.entries()) mergedDarkAliases.set(k, v);
    const mergedDarkFallbacks = filterNotDarkOverridden(fallbacks);
    for (const [k, v] of darkFallbacks.entries()) mergedDarkFallbacks.set(k, v);
    const mergedDarkComposites = filterNotDarkOverridden(composites);
    for (const [k, v] of darkComposites.entries()) mergedDarkComposites.set(k, v);
    for (const dk of darkKeys) {
      if (darkOut.has(dk)) {
        mergedDarkAliases.delete(dk);
        mergedDarkFallbacks.delete(dk);
        mergedDarkComposites.delete(dk);
      } else if (darkAliases.has(dk)) {
        mergedDarkOut.delete(dk);
        if (!darkFallbacks.has(dk)) mergedDarkFallbacks.delete(dk);
        mergedDarkComposites.delete(dk);
      } else if (darkComposites.has(dk)) {
        mergedDarkOut.delete(dk);
        mergedDarkAliases.delete(dk);
        mergedDarkFallbacks.delete(dk);
      }
    }
    resolveAliases(mergedDarkOut, mergedDarkAliases, mergedDarkFallbacks, mergedDarkComposites, {
      defaultMode: "dark",
      overrideKeys: darkKeys,
    });
    const darkAffectedCanons = affectedCanons(darkKeys, mergedDarkAliases, mergedDarkFallbacks, mergedDarkComposites);
    const outKeysByCanon = new Map();
    for (const ok of out.keys()) {
      const ck = canonKey(ok);
      let arr = outKeysByCanon.get(ck);
      if (!arr) {
        arr = [];
        outKeysByCanon.set(ck, arr);
      }
      arr.push(ok);
    }
    const resolvedDarkCss = new Map();
    for (const [dk, val] of mergedDarkOut.entries()) {
      if (/^light\./i.test(dk)) continue;
      const dck = canonKey(dk);
      if (darkAffectedCanons.has(dck) || !out.has(dk) || val !== out.get(dk)) {
        if (/^dark\./i.test(dk)) {
          for (const ok of outKeysByCanon.get(dck) || []) out.set(ok, val);
        }
        resolvedDarkCss.set(dk, val);
      }
    }
    if (resolvedDarkCss.size > 0) {
      Object.defineProperty(out, "__darkCssTokens", { value: resolvedDarkCss, enumerable: false });
    }
  }
  return out;
}

function isWithinRoot(candReal, baseReal) {
  if (!candReal || !baseReal) return false;
  const normC = process.platform === "darwin" || process.platform === "win32" ? candReal.toLowerCase() : candReal;
  const normB = process.platform === "darwin" || process.platform === "win32" ? baseReal.toLowerCase() : baseReal;
  const baseWithSep = normB.endsWith(sep) ? normB : normB + sep;
  return normC === normB || normC.startsWith(baseWithSep);
}

export function scanCodeConnect(codeConnectDir, options = {}) {
  if (!codeConnectDir) return null;
  const abs = resolve(codeConnectDir);
  let existsTarget = false;
  try {
    lstatSync(abs);
    existsTarget = true;
  } catch {}
  if (!existsTarget) throw new Error(`Code Connect directory not found: ${abs}`);
  const files = [];
  const mappedComponents = new Set();
  let batchEntriesCount = 0;

  const extraAllowedRoots = [];
  const tokRoot = resolveTokensProjectRoot(options?.tokensArg, abs);
  if (tokRoot) extraAllowedRoots.push(tokRoot);
  const { st: rootSt } = assertContainedTargetPath(abs, "Code Connect", {
    allowFileSymlink: false,
    extraAllowedRoots,
  });
  let rootReal;
  try {
    rootReal = realpathSync(abs);
  } catch {
    return {
      directory: abs,
      codeConnectFiles: 0,
      batchEntriesCount: 0,
      mappedComponentsCount: 0,
      mappedComponents: [],
      files: [],
    };
  }
  const rootBoundary = rootSt.isDirectory() ? rootReal : dirname(rootReal);
  const visitedFiles = new Set();

  const scanFile = (full, relDisplay) => {
    let txt;
    try {
      if (statSync(full).size > 5_000_000) return;
      txt = readDecodedText(full);
      if (txt === null) return;
    } catch {
      return;
    }
    const cleanTxt = stripCommentsPreservingLines(txt, { filePath: full });
    const strSpans = computeJsOuterStringSpans(txt, { filePath: full });
    const inJsStr = (idx) => {
      let lo = 0;
      let hi = strSpans.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const [s0, e0] = strSpans[mid];
        if (idx < s0) hi = mid - 1;
        else if (idx >= e0) lo = mid + 1;
        else return true;
      }
      return false;
    };
    const found = new Set();

    let skipConnectUntil = -1;
    let angleMatch = null;
    const getAngleMatch = (openIdx) => {
      if (!angleMatch) {
        angleMatch = new Map();
        const stack = [];
        let q = null;
        for (let k = 0; k < cleanTxt.length; k++) {
          const ch = cleanTxt[k];
          if (q) {
            if (ch === "\\" && k + 1 < cleanTxt.length) {
              k += quotedEscLen(cleanTxt, k, cleanTxt.length) - 1;
            } else if (ch === q || (q !== "`" && ch === "\n")) {
              q = null;
            }
            continue;
          }
          if (ch === '"' || ch === "'" || ch === "`") q = ch;
          else if (ch === "<") stack.push(k);
          else if (ch === ">" && cleanTxt[k - 1] !== "=" && stack.length > 0) {
            angleMatch.set(stack.pop(), k + 1);
          }
        }
      }
      return angleMatch.get(openIdx);
    };
    for (const m of cleanTxt.matchAll(/\bfigma\.connect\b/g)) {
      if (m.index < skipConnectUntil || inJsStr(m.index)) continue;
      let cur = m.index + m[0].length;
      while (cur < cleanTxt.length && /\s/.test(cleanTxt[cur])) cur++;
      if (cleanTxt[cur] === "<") {
        const afterAngle = getAngleMatch(cur);
        if (afterAngle === undefined) continue;
        cur = afterAngle;
        while (cur < cleanTxt.length && /\s/.test(cleanTxt[cur])) cur++;
      }
      if (cleanTxt[cur] !== "(") continue;
      cur++;
      while (cur < cleanTxt.length && /\s/.test(cleanTxt[cur])) cur++;
      const compM = /^([A-Za-z0-9_.]+)/.exec(cleanTxt.slice(cur, cur + 160));
      if (compM) {
        found.add(compM[1]);
      } else if (cleanTxt[cur] === '"' || cleanTxt[cur] === "'" || cleanTxt[cur] === "`") {
        let j = cur;
        let p = 1;
        let q = null;
        while (j < cleanTxt.length && p > 0) {
          const ch = cleanTxt[j];
          if (q) {
            if (ch === "\\" && j + 1 < cleanTxt.length) {
              j += quotedEscLen(cleanTxt, j, cleanTxt.length);
              continue;
            }
            if (ch === q || (q !== "`" && ch === "\n")) q = null;
          } else if (ch === '"' || ch === "'" || ch === "`") {
            q = ch;
          } else if (ch === "(") {
            p++;
          } else if (ch === ")") {
            p--;
            if (p === 0) break;
          }
          j++;
        }
        if (p !== 0) break;
        skipConnectUntil = j;
        const firstComma = (() => {
          let cq = null;
          for (let ci = cur; ci < j; ci++) {
            const c = cleanTxt[ci];
            if (cq) {
              if (c === "\\" && ci + 1 < j) { ci += quotedEscLen(cleanTxt, ci, j) - 1; continue; }
              if (c === cq || (cq !== "`" && c === "\n")) cq = null;
            } else if (c === '"' || c === "'" || c === "`") cq = c;
            else if (c === ",") return ci;
          }
          return -1;
        })();
        const restBody = firstComma !== -1 ? cleanTxt.slice(firstComma + 1, j) : "";
        const propM = /(?:component|name|selector)\s*:\s*["']([A-Za-z0-9_.-]+)["']/i.exec(restBody);
        const tagMatches = [...restBody.matchAll(/<([A-Za-z][A-Za-z0-9_.-]*)(?=[\s/>])/g)].map((tm) => tm[1]);
        const preferredTag = tagMatches.find((t) => t.includes("-") || /^[A-Z]/.test(t)) || tagMatches[0];
        const fileStem = basename(full)
          .replace(/\.figma\.(?:batch\.)?(?:tsx?|jsx?|mjs|cjs)$/i, "")
          .replace(/[^A-Za-z0-9_.-]/g, "");
        if (propM && propM[1]) found.add(propM[1]);
        else if (preferredTag) found.add(preferredTag);
        else if (fileStem) found.add(fileStem);
      }
    }
    for (const m of txt.matchAll(/\/\/\s*component\s*=\s*([A-Za-z0-9_.-]+)/g)) {
      if (inJsStr(m.index)) continue;
      found.add(m[1]);
    }
    let skipExportUntil = -1;
    for (const m of cleanTxt.matchAll(/\bexport\s+default\s*\{/g)) {
      if (m.index < skipExportUntil || inJsStr(m.index)) continue;
      let cur = m.index + m[0].length;
      let depth = 1;
      let pD = 0;
      let brD = 0;
      let q = null;
      let entryStart = cur;
      const topEntries = [];
      const skipTplExpr = (openBraceIdx) => {
        let j = openBraceIdx + 1;
        const frames = [{ bDepth: 1, iq: null }];
        while (j < cleanTxt.length && frames.length > 0) {
          const top = frames[frames.length - 1];
          const ic = cleanTxt[j];
          if (top.iq) {
            if (ic === "\\" && j + 1 < cleanTxt.length) {
              j += quotedEscLen(cleanTxt, j, cleanTxt.length);
              continue;
            }
            if (top.iq === "`" && ic === "$" && j + 1 < cleanTxt.length && cleanTxt[j + 1] === "{") {
              j += 2;
              frames.push({ bDepth: 1, iq: null });
              continue;
            }
            if (ic === top.iq || (top.iq !== "`" && ic === "\n")) top.iq = null;
            j++;
            continue;
          }
          if (ic === '"' || ic === "'" || ic === "`") top.iq = ic;
          else if (ic === "{") top.bDepth++;
          else if (ic === "}") {
            top.bDepth--;
            if (top.bDepth === 0) frames.pop();
          }
          j++;
        }
        return j;
      };
      while (cur < cleanTxt.length && depth > 0) {
        const ch = cleanTxt[cur];
        if (q) {
          if (ch === "\\" && cur + 1 < cleanTxt.length) {
            cur += quotedEscLen(cleanTxt, cur, cleanTxt.length);
            continue;
          }
          if (q === "`" && ch === "$" && cur + 1 < cleanTxt.length && cleanTxt[cur + 1] === "{") {
            cur = skipTplExpr(cur + 1);
            continue;
          }
          if (ch === q || (q !== "`" && ch === "\n")) q = null;
          cur++;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          q = ch;
        } else if (ch === "{") {
          depth++;
        } else if (ch === "}") {
          depth--;
          if (depth === 0) {
            topEntries.push(cleanTxt.slice(entryStart, cur));
            break;
          }
        } else if (ch === "(") {
          pD++;
        } else if (ch === ")") {
          pD = Math.max(0, pD - 1);
        } else if (ch === "[") {
          brD++;
        } else if (ch === "]") {
          brD = Math.max(0, brD - 1);
        } else if (ch === "," && depth === 1 && pD === 0 && brD === 0) {
          topEntries.push(cleanTxt.slice(entryStart, cur));
          entryStart = cur + 1;
        }
        cur++;
      }
      skipExportUntil = cur;
      for (const rawEntry of topEntries) {
        const idM = /^(?:["']id["']|id)\s*:\s*(["'])([A-Za-z0-9_.-]+)\1(?:\s+(?:as|satisfies)\s+[^,;]+)?$/ .exec(rawEntry.trim());
        if (idM) found.add(idM[2]);
      }
    }

    if (/\.figma\.batch\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(full)) {
      const jsonPath = full.replace(/\.(ts|tsx|js|jsx|mjs|cjs)$/i, ".json");
      let jsonLst = null;
      try {
        jsonLst = lstatSync(jsonPath);
      } catch {
        jsonLst = null;
      }
      if (jsonLst && !jsonLst.isSymbolicLink() && jsonLst.isFile() && jsonLst.size <= 5_000_000) {
        let realBatchJson = null;
        try {
          realBatchJson = realpathSync(jsonPath);
        } catch {
          realBatchJson = null;
        }
        if (realBatchJson && isWithinRoot(realBatchJson, rootBoundary)) {
          try {
            const batchTxt = readDecodedText(realBatchJson);
            if (batchTxt !== null) {
              const batchData = parseJsonText(batchTxt);
              const items = Array.isArray(batchData) ? batchData : Array.isArray(batchData?.components) ? batchData.components : [];
              for (const item of items) {
                const name = typeof item === "string" ? item : item?.component || item?.name || item?.id;
                if (typeof name === "string" && name.trim()) {
                  found.add(name.trim());
                  batchEntriesCount++;
                }
              }
            }
          } catch {}
        }
      }
    }

    const list = [...found].sort();
    for (const comp of list) mappedComponents.add(comp);
    files.push({ file: slashPath(relDisplay), connections: list });
  };

  if (rootSt.isFile()) {
    if (/\.figma(?:\.batch)?\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(abs)) {
      visitedFiles.add(rootReal);
      scanFile(abs, abs.split(/[/\\]/).pop() || abs);
    }
  } else if (rootSt.isDirectory()) {
    const isExcludedCcRel = inventoryExclusions(abs);
    // Different on purpose from the other scans: a link may lead into a dot-directory (shared files kept out of the tree).
    const isExcludedCcTarget = (rel, isDirEntry) => isExcludedCcRel(rel.replace(/(^|\/)\.+/g, "$1"), isDirEntry);
    const visitedDirs = new Set();
    const walk = (dir) => {
      let realDir;
      try {
        realDir = realpathSync(dir);
      } catch {
        return;
      }
      if (!isWithinRoot(realDir, rootReal)) return;
      if (visitedDirs.has(realDir)) return;
      visitedDirs.add(realDir);
      let dirEntries = [];
      try {
        dirEntries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
      } catch {
        return;
      }
      for (const e of dirEntries) {
        const full = join(dir, e.name);
        let isDir = e.isDirectory();
        let isFile = e.isFile();
        let resolvedEntry = null;
        if (e.isSymbolicLink()) {
          try {
            const realEntry = realpathSync(full);
            if (!isWithinRoot(realEntry, rootReal)) continue;
            resolvedEntry = realEntry;
            const st = statSync(full);
            isDir = st.isDirectory();
            isFile = st.isFile();
          } catch {
            continue;
          }
        }
        if (isDir) {
          const dirRel = slashPath(relative(abs, full));
          let realEntryDir = resolvedEntry;
          if (!realEntryDir) {
            try {
              realEntryDir = realpathSync(full);
            } catch {
              continue;
            }
          }
          if (!isWithinRoot(realEntryDir, rootReal)) continue;
          const realDirRel = slashPath(relative(rootReal, realEntryDir));
          if (isExcludedCcRel(dirRel, true) || isExcludedCcTarget(realDirRel, true)) continue;
          walk(full);
          continue;
        }
        if (!isFile) continue;
        if (/\.figma(?:\.batch)?\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(e.name)) {
          let realFile = resolvedEntry;
          if (!realFile) {
            try {
              realFile = realpathSync(full);
            } catch {
              continue;
            }
          }
          if (!isWithinRoot(realFile, rootReal)) continue;
          const realRel = slashPath(relative(rootReal, realFile));
          if (isExcludedCcTarget(realRel, false) || visitedFiles.has(realFile)) continue;
          visitedFiles.add(realFile);
          scanFile(full, relative(abs, full));
        }
      }
    };
    walk(abs);
  }
  return {
    directory: abs,
    codeConnectFiles: files.length,
    batchEntriesCount,
    mappedComponentsCount: mappedComponents.size,
    mappedComponents: [...mappedComponents].sort(),
    files,
  };
}

const STANDARD_TOKEN_CATEGORIES = new Set([
  "color", "colors", "colour", "font", "fonts", "typography", "space", "spacing",
  "size", "sizes", "radius", "radii", "shadow", "shadows", "border", "borders",
  "duration", "motion", "ease", "z", "zindex", "breakpoint", "breakpoints",
  "semantic", "primitive", "primitives", "surface", "text", "background", "bg",
  "light", "dark", "theme", "opacity", "line", "letter",
]);

const CONTAINER_WRAPPER_PREFIXES = new Set([
  "semantic",
  "semantics",
  "primitive",
  "primitives",
  "theme",
  "themes",
  "token",
  "tokens",
  "sys",
  "system",
  "alias",
  "aliases",
  "core",
  "base",
  "global",
  "app",
  "ui",
  "foundation",
  "foundations",
]);

function detectDominantPrefix(definedMap, figmaMap, opts = {}) {
  const allowWrappers = Boolean(opts?.allowWrapperPrefixes);
  const uniqueCanons = new Set();
  for (const k of definedMap.keys()) {
    const canon = canonKey(k);
    if (canon) uniqueCanons.add(canon);
  }
  const total = uniqueCanons.size;
  if (total === 0) return null;
  const segCounts = new Map();
  for (const canon of uniqueCanons) {
    const dot = canon.indexOf(".");
    if (dot <= 0) continue;
    const seg = canon.slice(0, dot);
    segCounts.set(seg, (segCounts.get(seg) || 0) + 1);
  }
  let topSeg = null;
  let topCount = 0;
  for (const [seg, cnt] of segCounts.entries()) {
    if (cnt > topCount) {
      topSeg = seg;
      topCount = cnt;
    }
  }
  if (
    !topSeg ||
    topCount / total < 0.6 ||
    (STANDARD_TOKEN_CATEGORIES.has(topSeg) && !(allowWrappers && CONTAINER_WRAPPER_PREFIXES.has(topSeg)))
  ) {
    return null;
  }
  const uniqueFigmaCanons = new Set();
  for (const k of figmaMap.keys()) {
    const ck = canonKey(k);
    if (ck) uniqueFigmaCanons.add(ck);
  }
  const figmaPrefixCount = [...uniqueFigmaCanons].filter((ck) => ck.startsWith(`${topSeg}.`)).length;
  if (uniqueFigmaCanons.size > 0 && figmaPrefixCount / uniqueFigmaCanons.size >= 0.1) return null;
  return topSeg;
}

function splitLeadingModeKey(k) {
  const m = /^(light|dark)\.(.+)$/i.exec(String(k || ""));
  return m ? { mode: m[1].toLowerCase(), rest: m[2] } : { mode: null, rest: String(k || "") };
}

function verifyPrefixOverlap(candPrefix, srcMap, refMaps) {
  if (!candPrefix) return null;
  const refCanonSets = refMaps
    .filter(Boolean)
    .map((m) => new Set([...m.keys()].map((k) => canonKey(k)).filter(Boolean)));
  for (const k of srcMap.keys()) {
    const ck = canonKey(k);
    const { mode, rest } = splitLeadingModeKey(ck);
    const bare = ck.startsWith(`${candPrefix}.`)
      ? ck.slice(candPrefix.length + 1)
      : mode && rest.startsWith(`${candPrefix}.`)
      ? rest.slice(candPrefix.length + 1)
      : null;
    if (!bare) continue;
    const modeBare = mode ? `${mode}.${bare}` : bare;
    const { rest: innerBareRest } = !mode ? splitLeadingModeKey(bare) : { rest: null };
    if (refCanonSets.some((s) => s.has(bare) || s.has(modeBare) || (innerBareRest && s.has(innerBareRest)))) {
      return candPrefix;
    }
  }
  return null;
}

function verifyDualPrefixOverlap(candA, candB, aMaps, bMaps) {
  if (!candA || !candB || candA === candB) return false;
  const stripMapKeys = (maps, pref) => {
    const out = new Set();
    const prefDot = `${pref}.`;
    for (const m of maps) {
      if (!m) continue;
      for (const k of m.keys()) {
        const ck = canonKey(k);
        const { mode, rest } = splitLeadingModeKey(ck);
        let bare = ck;
        if (ck.startsWith(prefDot)) bare = ck.slice(prefDot.length);
        else if (mode && rest.startsWith(prefDot)) bare = `${mode}.${rest.slice(prefDot.length)}`;
        if (bare) out.add(bare);
        if (mode) {
          const { rest: bareRest } = splitLeadingModeKey(bare);
          if (bareRest) out.add(bareRest);
        }
      }
    }
    return out;
  };
  const aStripped = stripMapKeys(aMaps, candA);
  const bStripped = stripMapKeys(bMaps, candB);
  for (const k of aStripped) {
    if (bStripped.has(k)) return true;
  }
  return false;
}

function collectNamespaceModePrefixes(tokenMap, nonDefaultModes, extraPrefixes = []) {
  const prefixes = new Set(extraPrefixes.map((p) => canonKey(String(p || ""))).filter(Boolean));
  const lightRests = new Map();
  const nonDefaultRests = new Map();
  for (const k of tokenMap.keys()) {
    const ck = canonKey(String(k || ""));
    const segs = ck.split(".").filter(Boolean);
    if (segs.length < 3) continue;
    const ns = segs[0];
    const modeSeg = segs[1];
    if (ns === "light" || ns === "default" || nonDefaultModes.has(ns)) continue;
    const rest = segs.slice(2).join(".");
    if (!rest) continue;
    if (modeSeg === "light") {
      let s = lightRests.get(ns);
      if (!s) lightRests.set(ns, (s = new Set()));
      s.add(rest);
    } else if (nonDefaultModes.has(modeSeg)) {
      let s = nonDefaultRests.get(ns);
      if (!s) nonDefaultRests.set(ns, (s = new Set()));
      s.add(rest);
    }
  }
  for (const [ns, lSet] of lightRests.entries()) {
    const ndSet = nonDefaultRests.get(ns);
    if (!ndSet) continue;
    for (const r of lSet) {
      if (ndSet.has(r)) {
        prefixes.add(ns);
        break;
      }
    }
  }
  return [...prefixes].sort((a, b) => b.length - a.length);
}

function stripModeFromKey(k, modeName, modePrefixes = []) {
  const s = String(k || "");
  const mEsc = modeName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const leadRe = new RegExp(`^${mEsc}\\.`, "i");
  if (leadRe.test(s)) return s.replace(leadRe, "");
  const ck = canonKey(s);
  for (const p of modePrefixes) {
    const marker = `${p}.${modeName.toLowerCase()}.`;
    if (ck.startsWith(marker)) {
      const pEsc = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const dotRe = new RegExp(`^(${pEsc})[.-]${mEsc}[.-]`, "i");
      if (dotRe.test(s)) return s.replace(dotRe, "$1.");
      return `${p}.${ck.slice(marker.length)}`;
    }
  }
  return s;
}

function hasModeInKey(k, modeList, modePrefixes = []) {
  const ck2 = canonKey(String(k || ""));
  for (const m of modeList) {
    const ml = String(m || "").toLowerCase();
    if (!ml) continue;
    if (ck2.startsWith(`${ml}.`)) return true;
    for (const p of modePrefixes) {
      if (ck2.startsWith(`${p}.${ml}.`)) return true;
    }
  }
  return false;
}

function loadRuntimeReport(runtimePath) {
  const abs = resolve(runtimePath);
  let rt;
  try {
    rt = readRegularJsonFile(abs, "Runtime audit");
  } catch (err) {
    if (err instanceof Error && /(?:Refusing symlink or non-regular|exceeds \d+ MB limit)/.test(err.message)) {
      throw err;
    }
    throw new Error(`Failed to read or parse runtime report "${abs}": ${err.message}`);
  }
  if (!rt || typeof rt !== "object" || Array.isArray(rt) || !Array.isArray(rt.files)) {
    throw new Error(
      `Invalid runtime report "${abs}": expected a JSON object with a "files" array (produced by audit-runtime.mjs).`
    );
  }
  if (
    rt.schema !== undefined &&
    rt.schema !== null &&
    (typeof rt.schema !== "string" || !/^dsaf-(?:runtime|pw)\//i.test(rt.schema))
  ) {
    throw new Error(
      `Invalid runtime report "${abs}": unexpected schema "${String(rt.schema)}" (expected "dsaf-runtime/*" or "dsaf-pw/*").`
    );
  }
  return rt;
}

function resolveDesignMdVertexPath(tokensArg, designMdPath = null, autoDesignMd = false) {
  if (designMdPath) {
    const abs = resolve(designMdPath);
    if (!existsSync(abs)) throw new Error(`DESIGN.md target not found: ${abs}`);
    const st = statSync(abs);
    let resolvedFile = abs;
    const absDir = st.isDirectory() ? abs : dirname(abs);
    const symRoot = findSymlinkRoot(absDir);
    let symDirRoot = symRoot ? findGitRoot(symRoot) || symRoot : findGitRoot(absDir) || absDir;
    if (tokensArg) {
      const tokensAbs = resolve(tokensArg);
      const tokensDir = existsSync(tokensAbs) && statSync(tokensAbs).isDirectory() ? tokensAbs : dirname(tokensAbs);
      const tokensSymRoot = findSymlinkRoot(tokensDir);
      const tokensRoot = tokensSymRoot ? findGitRoot(tokensSymRoot) || tokensSymRoot : findGitRoot(tokensDir) || tokensDir;
      const relTok = relative(tokensRoot, abs);
      if (relTok !== ".." && !relTok.startsWith(`..${sep}`) && !isAbsolute(relTok)) {
        symDirRoot = tokensRoot;
      }
    }
    if (st.isDirectory()) {
      const candidate = ["DESIGN.md", "design.md"]
        .map((name) => join(abs, name))
        .find((p) => {
          try {
            return existsSync(p) && statSync(p).isFile();
          } catch {
            return false;
          }
        });
      if (!candidate) {
        throw new Error(`No DESIGN.md found in directory: ${abs}`);
      }
      resolvedFile = candidate;
    } else if (!st.isFile()) {
      throw new Error(`DESIGN.md target is not a file: ${abs}`);
    }
    const rootReal = (realpathSync.native || realpathSync)(symDirRoot);
    const fileReal = (realpathSync.native || realpathSync)(resolvedFile);
    const ciFs = process.platform === "darwin" || process.platform === "win32";
    const rel = relative(ciFs ? rootReal.toLowerCase() : rootReal, ciFs ? fileReal.toLowerCase() : fileReal);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`Refusing DESIGN.md symlink outside workspace root: ${resolvedFile}`);
    }
    if (statSync(resolvedFile).size > 5_000_000) {
      throw new Error(`DESIGN.md exceeds 5 MB limit (${statSync(resolvedFile).size} bytes): ${resolvedFile}`);
    }
    return resolvedFile;
  }
  if (!autoDesignMd || !tokensArg) return null;
  const tokensAbs = resolve(tokensArg);
  const baseDir = existsSync(tokensAbs) && statSync(tokensAbs).isDirectory() ? tokensAbs : dirname(tokensAbs);
  const rootsToCheck = [baseDir];
  if (/^(?:tokens|design-tokens)$/i.test(basename(baseDir))) {
    rootsToCheck.push(dirname(baseDir));
  }
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  for (const dirRoot of rootsToCheck) {
    for (const name of ["DESIGN.md", "design.md"]) {
      const cand = join(dirRoot, name);
      if (!existsSync(cand)) continue;
      try {
        const rootReal = (realpathSync.native || realpathSync)(dirRoot);
        const candReal = (realpathSync.native || realpathSync)(cand);
        const rel = relative(ciFs ? rootReal.toLowerCase() : rootReal, ciFs ? candReal.toLowerCase() : candReal);
        if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && statSync(cand).isFile()) {
          return cand;
        }
      } catch {}
    }
  }
  return null;
}

// The DESIGN.md audit decides what is a token, a group or metadata (walkTokenNodes). A role next to a `$value`, which that
// audit reports, is still compared here.
const flattenDesignMdSection = (obj) =>
  walkTokenNodes(obj).flatMap(({ key, value }) => {
    if (isW3cStructuredValueObj(value)) return [{ rawKey: key, value }];
    if (value === undefined || value === null || (typeof value === "object" && !Array.isArray(value)) || String(value).trim() === "") return [];
    return [{ rawKey: key, value: String(value) }];
  });

function isComparableColorRadiusSpacingKey(keyStr, valStr = null) {
  const ck = canonKey(normalizeKey(keyStr));
  if (
    /(?:^|\.)(?:font|typography|line\.height|letter\.spacing|word\.spacing|border\.width|border\.style|text\.align|text\.transform|text\.decoration|duration|timing|shadow|elevation|z\.index)(?:\.|$)/i.test(
      ck
    )
  ) {
    return false;
  }
  if (
    /(?:^|\.)(?:colors?|bg|background|surface|canvas|ink|text|fg|foreground|primary|secondary|accent|brand|error|danger|warning|success|info|border|ring|focus|radius|radii|rounded|spacing|space)(?:\.|$)/i.test(
      ck
    )
  ) {
    return true;
  }
  if (typeof valStr === "string") {
    const t = valStr.trim();
    if (/^(?:#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|light-dark)\()/i.test(t)) {
      return true;
    }
  }
  return false;
}

function buildDesignMdCandidateKeys(category, rawKey) {
  const norm = canonKey(normalizeKey(rawKey));
  let mode = null;
  let rest = norm;
  if (/^dark\./i.test(norm)) {
    mode = "dark";
    rest = norm.slice(5);
  } else if (/^light\./i.test(norm)) {
    mode = "light";
    rest = norm.slice(6);
  }
  const catAliases =
    category === "colors"
      ? ["colors", "color", ""]
      : category === "rounded"
      ? ["rounded", "radius", "radii", "border.radius", ""]
      : ["spacing", "space", "size.space", ""];
  const candidates = [];
  const pushC = (c) => {
    if (c && !candidates.includes(c)) candidates.push(c);
  };
  for (const cp of catAliases) {
    const joined = cp ? `${cp}.${rest}` : rest;
    if (mode === "dark") {
      pushC(`dark.${joined}`);
      if (cp) pushC(`${cp}.dark.${rest}`);
    } else if (mode === "light") {
      pushC(`light.${joined}`);
      if (cp) pushC(`${cp}.light.${rest}`);
      pushC(joined);
    } else {
      pushC(joined);
      pushC(`light.${joined}`);
      if (cp) pushC(`${cp}.light.${rest}`);
    }
  }
  return { mode, rest, candidates };
}

function computeDesignMdDrift({
  designMdAbsPath,
  defined,
  figmaVariables = null,
  shippedVarsRaw = null,
  definedPrefix = null,
  figmaPrefix = null,
  shippedPrefix = null,
}) {
  const rawMd = readDesignMdBounded(designMdAbsPath);
  const parsed = parseDesignMd(rawMd);

  const dmEntries = [];
  for (const category of ["colors", "rounded", "spacing"]) {
    const sectionObj = parsed[category];
    if (!sectionObj || typeof sectionObj !== "object") continue;
    for (const item of flattenDesignMdSection(sectionObj)) {
      if (category === "colors" && /(?:^|\.)(?:primitives?|palettes?)(?:\.|$)/i.test(canonKey(item.rawKey))) {
        continue;
      }
      dmEntries.push({
        category,
        rawKey: item.rawKey,
        fullKey: `${category}.${item.rawKey}`,
        rawValue: item.value,
      });
    }
  }

  const addLookupVariants = (map, rawKey, entryObj, pref) => {
    const ck = canonKey(normalizeKey(rawKey));
    if (!ck) return;
    const { mode, rest } = splitLeadingModeKey(ck);
    const stripped = canonKey(stripPrimitivesSegment(ck));
    const variants = [ck, stripped];
    if (pref && ck.startsWith(`${pref}.`)) variants.push(ck.slice(pref.length + 1));
    if (pref && mode && rest.startsWith(`${pref}.`)) variants.push(`${mode}.${rest.slice(pref.length + 1)}`);
    for (const v of variants) {
      if (v && !map.has(v)) map.set(v, entryObj);
    }
  };

  const definedLookup = new Map();
  for (const [dKey, dVal] of [...defined.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
    addLookupVariants(definedLookup, dKey, { key: canonKey(dKey), value: dVal, rawKey: dKey }, definedPrefix);
  }
  const darkCssMap = defined.__darkCssTokens instanceof Map ? defined.__darkCssTokens : null;
  if (darkCssMap) {
    for (const [dk, dVal] of [...darkCssMap.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
      const darkCanon = /^dark\./i.test(canonKey(dk)) ? canonKey(dk) : `dark.${canonKey(dk)}`;
      addLookupVariants(definedLookup, darkCanon, { key: darkCanon, value: dVal, rawKey: darkCanon }, definedPrefix);
    }
  }

  const shippedLookup = new Map();
  if (shippedVarsRaw && shippedVarsRaw.size > 0) {
    for (const [cssVar, sVal] of [...shippedVarsRaw.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
      const normVal = normalizeTokenValue(sVal, false);
      addLookupVariants(shippedLookup, cssVar, { cssVar, key: canonKey(normalizeKey(cssVar)), value: normVal }, shippedPrefix || definedPrefix);
    }
  }

  const figmaLookup = new Map();
  if (figmaVariables && figmaVariables.size > 0) {
    for (const [fKey, fVal] of [...figmaVariables.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
      addLookupVariants(figmaLookup, fKey, { key: fKey, value: fVal }, figmaPrefix);
    }
  }

  const matchedDefinedKeys = new Set();
  const matchedFigmaKeys = new Set();
  const matchedShippedKeys = new Set();
  const missingInCode = [];
  const valueMismatches = [];
  const seenMissingCanons = new Set();
  const toMissingCanon = (rawKey, pref) => {
    const ck = canonKey(normalizeKey(rawKey));
    if (!ck) return "";
    const { mode, rest } = splitLeadingModeKey(ck);
    let bare = ck;
    if (pref && ck.startsWith(`${pref}.`)) bare = ck.slice(pref.length + 1);
    else if (pref && mode && rest.startsWith(`${pref}.`)) bare = `${mode}.${rest.slice(pref.length + 1)}`;
    return bare.replace(/^light\./, "");
  };
  const seedMatchedCanon = (hitKey, pref) => {
    const c1 = toMissingCanon(hitKey, pref);
    if (c1) seenMissingCanons.add(c1);
    const c2 = toMissingCanon(hitKey, null);
    if (c2) seenMissingCanons.add(c2);
  };
  let matchedCount = 0;

  for (const dm of dmEntries) {
    const { mode, candidates } = buildDesignMdCandidateKeys(dm.category, dm.rawKey);
    const findHit = (lMap) => {
      for (const c of candidates) {
        if (lMap.has(c)) return lMap.get(c);
      }
      return null;
    };
    const defHit = findHit(definedLookup);
    const shipHit = findHit(shippedLookup);
    const figHit = findHit(figmaLookup);

    if (defHit) {
      matchedDefinedKeys.add(defHit.key);
      seedMatchedCanon(defHit.key, definedPrefix);
    }
    if (shipHit) {
      matchedShippedKeys.add(shipHit.key);
      seedMatchedCanon(shipHit.key, shippedPrefix || definedPrefix);
    }
    if (figHit) {
      matchedFigmaKeys.add(figHit.key);
      seedMatchedCanon(figHit.key, figmaPrefix);
    }

    if (!defHit && !shipHit) {
      missingInCode.push({
        key: dm.fullKey,
        category: dm.category,
        designMdValue: normalizeValue(dm.rawValue, mode),
      });
      continue;
    }

    const dmCmpVal = normalizeValue(dm.rawValue, mode);
    const mismatchWith = [];
    if (defHit && !valuesMatch(dmCmpVal, defHit.value, mode, { allowUnitlessLength: true })) {
      mismatchWith.push("defined");
    }
    if (shipHit && !valuesMatch(dmCmpVal, shipHit.value, mode, { allowUnitlessLength: true })) {
      mismatchWith.push("shipped");
    }
    if (figHit && !valuesMatch(dmCmpVal, figHit.value, mode, { allowUnitlessLength: true })) {
      mismatchWith.push("figma");
    }

    if (mismatchWith.length > 0) {
      valueMismatches.push({
        key: dm.fullKey,
        category: dm.category,
        designMdValue: dmCmpVal,
        ...(defHit ? { definedKey: defHit.key, definedValue: defHit.value } : {}),
        ...(shipHit ? { shippedKey: shipHit.cssVar, shippedValue: shipHit.value } : {}),
        ...(figHit ? { figmaKey: figHit.key, figmaValue: figHit.value } : {}),
        mismatchWith,
      });
    } else {
      matchedCount++;
    }
  }

  const missingInDesignMd = [];
  const recordMissingFromDm = (rawKey, val, source, pref) => {
    const ck = canonKey(normalizeKey(rawKey));
    if (!ck || /(?:^|\.)(?:primitives?|palettes?)(?:\.|$)/i.test(ck)) return;
    if (!isComparableColorRadiusSpacingKey(ck, val)) return;
    const dedup = toMissingCanon(ck, pref);
    if (!dedup || seenMissingCanons.has(dedup)) return;
    seenMissingCanons.add(dedup);
    missingInDesignMd.push({ key: ck, value: val, source });
  };

  for (const [dKey, dVal] of [...defined.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
    const ck = canonKey(dKey);
    if (matchedDefinedKeys.has(ck)) continue;
    const extLight = defined.__extModeLightTwins instanceof Map ? defined.__extModeLightTwins.get(ck) : null;
    if (extLight && matchedDefinedKeys.has(canonKey(extLight))) continue;
    recordMissingFromDm(ck, dVal, "defined", definedPrefix);
  }
  if (darkCssMap) {
    for (const [dk, dVal] of [...darkCssMap.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
      const darkCanon = /^dark\./i.test(canonKey(dk)) ? canonKey(dk) : `dark.${canonKey(dk)}`;
      if (matchedDefinedKeys.has(darkCanon)) continue;
      recordMissingFromDm(darkCanon, dVal, "defined", definedPrefix);
    }
  }
  if (figmaVariables && figmaVariables.size > 0) {
    for (const [fKey, fVal] of [...figmaVariables.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
      if (matchedFigmaKeys.has(fKey)) continue;
      // A mode with the value of the base: DESIGN.md has nothing to say about it beyond the base token.
      const dot = fKey.indexOf(".");
      if (dot > 0 && (figmaVariables.__modes?.has(fKey.slice(0, dot)) || /^dark\./i.test(fKey)) && figmaVariables.get(fKey.slice(dot + 1)) === fVal) continue;
      recordMissingFromDm(fKey, fVal, "figma", figmaPrefix);
    }
  }
  if (shippedVarsRaw && shippedVarsRaw.size > 0) {
    for (const [cssVar, sVal] of [...shippedVarsRaw.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
      const ck = canonKey(normalizeKey(cssVar));
      if (matchedShippedKeys.has(ck)) continue;
      recordMissingFromDm(ck, normalizeTokenValue(sVal, false), "shipped", shippedPrefix || definedPrefix);
    }
  }

  return {
    file: basename(designMdAbsPath),
    format: parsed.format,
    checkedCount: dmEntries.length,
    matchedCount,
    missingInDesignMd,
    missingInCode,
    valueMismatches,
  };
}

export function compareVertices({ figmaPath, tokensArg, codeConnectDir = null, runtimePath = null, prefix = null, fallbackTokenRoot = null, designMdPath = null, autoDesignMd = false }) {
  const absFigma = resolve(figmaPath);
  const figma = loadFigmaVariables(absFigma);
  const defined = loadDefinedTokens(tokensArg, new Set([canonFsPath(absFigma)]), { fallbackTokenRoot });
  const codeConnect = scanCodeConnect(codeConnectDir, { tokensArg });

  let shippedSummary = null;
  const shippedVarsRaw = new Map();
  if (runtimePath) {
    const rt = loadRuntimeReport(runtimePath);
    const firstCheck = rt.files?.[0]?.checks?.[0];
    for (const f of rt.files) {
      if (!f || typeof f !== "object") continue;
      if (f.computedVars && typeof f.computedVars === "object") {
        for (const [k, v] of Object.entries(f.computedVars)) {
          if (!shippedVarsRaw.has(k)) shippedVarsRaw.set(k, v);
        }
      }
    }
    shippedSummary = {
      schema: rt.schema || null,
      allPassed: Boolean(rt.allPassed),
      filesAudited: rt.files?.length ?? 0,
      buttonSignatures: firstCheck?.componentInventory?.buttons?.distinctSignatures ?? null,
      shippedVarsSampled: shippedVarsRaw.size,
      shippedMatchedCount: 0,
      shippedDriftCount: 0,
      shippedDrift: [],
      definedNotShippedCount: 0,
      definedNotShipped: [],
    };
  }

  const explicitPrefix = prefix ? canonKey(normalizeKey(prefix)).replace(/^\.+|\.+$/g, "") : null;
  const splitLeadingMode = splitLeadingModeKey;
  const stripLeadingModeMap = (srcMap) => {
    const resMap = new Map();
    for (const [k, v] of srcMap.entries()) {
      const { rest } = splitLeadingMode(canonKey(k));
      if (rest && !resMap.has(rest)) resMap.set(rest, v);
    }
    return resMap;
  };
  const noModeDefined = stripLeadingModeMap(defined);
  const noModeFigma = stripLeadingModeMap(figma.variables);
  const hasDtcgMix =
    defined.__dtcgKeys instanceof Set &&
    defined.__dtcgKeys.size > 0 &&
    defined.__dtcgKeys.size < defined.size;
  const dtcgOnlyDefined = hasDtcgMix
    ? new Map([...defined.entries()].filter(([dk]) => defined.__dtcgKeys.has(dk)))
    : null;
  const cssOnlyDefined = hasDtcgMix
    ? new Map([...defined.entries()].filter(([dk]) => !defined.__dtcgKeys.has(dk)))
    : null;
  const noModeDtcg = dtcgOnlyDefined ? stripLeadingModeMap(dtcgOnlyDefined) : null;
  const noModeCss = cssOnlyDefined ? stripLeadingModeMap(cssOnlyDefined) : null;
  const detectDefinedPrefixForOpts = (dpOpts) => {
    const mixed = hasDtcgMix
      ? verifyPrefixOverlap(
          detectDominantPrefix(cssOnlyDefined, figma.variables, dpOpts) ||
            detectDominantPrefix(noModeCss, noModeFigma, dpOpts) ||
            detectDominantPrefix(noModeCss, figma.variables, dpOpts) ||
            detectDominantPrefix(cssOnlyDefined, dtcgOnlyDefined, dpOpts) ||
            detectDominantPrefix(noModeCss, noModeDtcg, dpOpts),
          cssOnlyDefined,
          [figma.variables, noModeFigma, dtcgOnlyDefined, noModeDtcg]
        ) ||
        verifyPrefixOverlap(
          detectDominantPrefix(dtcgOnlyDefined, figma.variables, dpOpts) ||
            detectDominantPrefix(noModeDtcg, noModeFigma, dpOpts) ||
            detectDominantPrefix(noModeDtcg, figma.variables, dpOpts),
          dtcgOnlyDefined,
          [figma.variables, noModeFigma, cssOnlyDefined, noModeCss]
        )
      : null;
    return (
      verifyPrefixOverlap(detectDominantPrefix(defined, figma.variables, dpOpts), defined, [figma.variables, noModeFigma]) ||
      verifyPrefixOverlap(detectDominantPrefix(defined, noModeFigma, dpOpts), defined, [figma.variables, noModeFigma]) ||
      verifyPrefixOverlap(detectDominantPrefix(noModeDefined, noModeFigma, dpOpts), noModeDefined, [figma.variables, noModeFigma]) ||
      verifyPrefixOverlap(detectDominantPrefix(noModeDefined, figma.variables, dpOpts), noModeDefined, [figma.variables, noModeFigma]) ||
      mixed
    );
  };
  let definedPrefix =
    explicitPrefix ||
    detectDefinedPrefixForOpts(undefined) ||
    detectDefinedPrefixForOpts({ allowWrapperPrefixes: true });
  if (!definedPrefix && !explicitPrefix) {
    for (const dpOpts of [undefined, { allowWrapperPrefixes: true }]) {
      const candDef =
        detectDominantPrefix(defined, noModeFigma, dpOpts) ||
        detectDominantPrefix(noModeDefined, noModeFigma, dpOpts);
      const candFig =
        detectDominantPrefix(figma.variables, defined, dpOpts) ||
        detectDominantPrefix(figma.variables, noModeDefined, dpOpts) ||
        detectDominantPrefix(noModeFigma, defined, dpOpts) ||
        detectDominantPrefix(noModeFigma, noModeDefined, dpOpts);
      if (candDef && candFig && verifyDualPrefixOverlap(candDef, candFig, [defined, noModeDefined], [figma.variables, noModeFigma])) {
        definedPrefix = candDef;
        break;
      }
    }
  }
  const strippedDefinedForPrefix = new Map();
  for (const [dKey, dVal] of defined.entries()) {
    const ck = canonKey(dKey);
    const { mode, rest } = splitLeadingMode(ck);
    let bare = ck;
    if (definedPrefix && ck.startsWith(`${definedPrefix}.`)) {
      bare = ck.slice(definedPrefix.length + 1);
    } else if (definedPrefix && mode && rest.startsWith(`${definedPrefix}.`)) {
      bare = `${mode}.${rest.slice(definedPrefix.length + 1)}`;
    }
    if (!strippedDefinedForPrefix.has(bare)) strippedDefinedForPrefix.set(bare, dVal);
  }
  const noModeStrippedDefined = stripLeadingModeMap(strippedDefinedForPrefix);
  const detectFigmaPrefixForOpts = (dpOpts) =>
    verifyPrefixOverlap(detectDominantPrefix(figma.variables, strippedDefinedForPrefix, dpOpts), figma.variables, [strippedDefinedForPrefix, noModeStrippedDefined]) ||
    verifyPrefixOverlap(detectDominantPrefix(figma.variables, noModeStrippedDefined, dpOpts), figma.variables, [strippedDefinedForPrefix, noModeStrippedDefined]) ||
    verifyPrefixOverlap(detectDominantPrefix(noModeFigma, noModeStrippedDefined, dpOpts), noModeFigma, [strippedDefinedForPrefix, noModeStrippedDefined]) ||
    verifyPrefixOverlap(detectDominantPrefix(noModeFigma, strippedDefinedForPrefix, dpOpts), noModeFigma, [strippedDefinedForPrefix, noModeStrippedDefined]);
  const figmaPrefix =
    explicitPrefix ||
    detectFigmaPrefixForOpts(undefined) ||
    detectFigmaPrefixForOpts({ allowWrapperPrefixes: true });
  const directLookup = new Map();
  const strippedLookup = new Map();
  for (const [dKey, dVal] of defined.entries()) {
    const ck = canonKey(dKey);
    if (!directLookup.has(dKey)) directLookup.set(dKey, { key: dKey, value: dVal });
    if (!directLookup.has(ck)) directLookup.set(ck, { key: dKey, value: dVal });
    const { mode, rest } = splitLeadingMode(ck);
    if (definedPrefix && ck.startsWith(`${definedPrefix}.`)) {
      const bareCanon = ck.slice(definedPrefix.length + 1);
      if (!strippedLookup.has(bareCanon)) strippedLookup.set(bareCanon, { key: dKey, value: dVal });
    } else if (definedPrefix && mode && rest.startsWith(`${definedPrefix}.`)) {
      const bareRest = rest.slice(definedPrefix.length + 1);
      const bareModeCanon = `${mode}.${bareRest}`;
      if (!strippedLookup.has(bareModeCanon)) strippedLookup.set(bareModeCanon, { key: dKey, value: dVal });
    }
  }

  const darkCssMap = defined.__darkCssTokens instanceof Map ? defined.__darkCssTokens : null;
  const darkDirectLookup = new Map();
  const darkStrippedLookup = new Map();
  if (darkCssMap) {
    for (const [dKey, dVal] of darkCssMap.entries()) {
      const alreadyDark = /^dark\./i.test(dKey);
      const displayKey = alreadyDark ? dKey : `dark.${dKey}`;
      const lookupKeys = alreadyDark ? [dKey, dKey.slice(5)] : [dKey, displayKey];
      for (const lk of lookupKeys) {
        const lck = canonKey(lk);
        if (!darkDirectLookup.has(lk)) darkDirectLookup.set(lk, { key: displayKey, value: dVal });
        if (!darkDirectLookup.has(lck)) darkDirectLookup.set(lck, { key: displayKey, value: dVal });
        if (definedPrefix && lck.startsWith(`${definedPrefix}.`)) {
          const bareCanon = lck.slice(definedPrefix.length + 1);
          if (!darkStrippedLookup.has(bareCanon)) darkStrippedLookup.set(bareCanon, { key: displayKey, value: dVal });
          if (!alreadyDark && !darkStrippedLookup.has(`dark.${bareCanon}`)) {
            darkStrippedLookup.set(`dark.${bareCanon}`, { key: displayKey, value: dVal });
          }
        }
        const { mode: lkMode, rest: lkRest } = splitLeadingMode(lck);
        if (definedPrefix && lkMode === "dark" && lkRest.startsWith(`${definedPrefix}.`)) {
          const bareModeCanon = `dark.${lkRest.slice(definedPrefix.length + 1)}`;
          if (!darkStrippedLookup.has(bareModeCanon)) darkStrippedLookup.set(bareModeCanon, { key: displayKey, value: dVal });
        }
      }
    }
  }

  const matchedTokens = [];
  const matchedPairs = [];
  const allResolvedPairs = [];
  const valueDrift = [];
  const designOnlyTokens = [];
  const matchedDefinedCanons = new Set();

  const lookupInMaps = (keyStr, dMap, sMap) => {
    const ck = canonKey(keyStr);
    const strippedCk = canonKey(stripPrimitivesSegment(ck));
    const bareFigma = figmaPrefix && ck.startsWith(`${figmaPrefix}.`) ? ck.slice(figmaPrefix.length + 1) : null;
    const bareStrippedFigma =
      figmaPrefix && strippedCk.startsWith(`${figmaPrefix}.`) ? strippedCk.slice(figmaPrefix.length + 1) : null;
    const { mode: ckMode, rest: ckRest } = splitLeadingMode(ck);
    const bareModeFigma =
      ckMode && figmaPrefix && ckRest.startsWith(`${figmaPrefix}.`) ? `${ckMode}.${ckRest.slice(figmaPrefix.length + 1)}` : null;
    const { mode: sckMode, rest: sckRest } = splitLeadingMode(strippedCk);
    const bareStrippedModeFigma =
      sckMode && figmaPrefix && sckRest.startsWith(`${figmaPrefix}.`)
        ? `${sckMode}.${sckRest.slice(figmaPrefix.length + 1)}`
        : null;
    const candidates = [
      keyStr,
      ck,
      stripPrimitivesSegment(keyStr),
      canonKey(stripPrimitivesSegment(keyStr)),
      stripPrimitivesSegment(ck),
      ...(bareFigma ? [bareFigma, stripPrimitivesSegment(bareFigma)] : []),
      ...(bareStrippedFigma && bareStrippedFigma !== bareFigma ? [bareStrippedFigma] : []),
      ...(bareModeFigma ? [bareModeFigma, stripPrimitivesSegment(bareModeFigma)] : []),
      ...(bareStrippedModeFigma && bareStrippedModeFigma !== bareModeFigma ? [bareStrippedModeFigma] : []),
    ];
    for (const cand of candidates) {
      if (dMap.has(cand)) return dMap.get(cand);
    }
    for (const cand of candidates) {
      if (sMap.has(cand)) return sMap.get(cand);
    }
    return null;
  };
  const figmaNsModePrefixes = collectNamespaceModePrefixes(
    figma.variables,
    new Set(["dark"]),
    figmaPrefix ? [figmaPrefix] : []
  );
  const definedNsModePrefixes = collectNamespaceModePrefixes(
    defined,
    new Set(["dark"]),
    definedPrefix ? [definedPrefix] : []
  );
  const extractFigmaModeInfo = (fKey) => {
    const ck = canonKey(fKey);
    const bareFKey = figmaPrefix && ck.startsWith(`${figmaPrefix}.`) ? ck.slice(figmaPrefix.length + 1) : null;
    if (/^dark\./i.test(fKey)) return { mode: "dark", rest: fKey.slice(5), modeKey: fKey, bareFKey };
    if (/^light\./i.test(fKey)) return { mode: "light", rest: fKey.slice(6), modeKey: fKey, bareFKey };
    if (bareFKey && /^dark\./i.test(bareFKey)) return { mode: "dark", rest: bareFKey.slice(5), modeKey: bareFKey, bareFKey };
    if (bareFKey && /^light\./i.test(bareFKey)) return { mode: "light", rest: bareFKey.slice(6), modeKey: bareFKey, bareFKey };
    const matchNsMode = (str) => {
      for (const ns of figmaNsModePrefixes) {
        if (str.startsWith(`${ns}.dark.`)) {
          const tail = str.slice(ns.length + 6);
          return { mode: "dark", rest: `${ns}.${tail}`, modeKey: `dark.${ns}.${tail}`, bareFKey };
        }
        if (str.startsWith(`${ns}.light.`)) {
          const tail = str.slice(ns.length + 7);
          return { mode: "light", rest: `${ns}.${tail}`, modeKey: `light.${ns}.${tail}`, bareFKey };
        }
      }
      return null;
    };
    return matchNsMode(ck) || (bareFKey ? matchNsMode(bareFKey) : null) || { mode: null, rest: fKey, modeKey: fKey, bareFKey };
  };
  const resolveDefinedEntry = (fKey, fVal = null) => {
    const { mode: fMode, rest: fRest, modeKey, bareFKey } = extractFigmaModeInfo(fKey);
    if (fMode === "dark" && darkCssMap) {
      const darkExactHit =
        lookupInMaps(fKey, darkDirectLookup, darkStrippedLookup) ||
        (modeKey !== fKey ? lookupInMaps(modeKey, darkDirectLookup, darkStrippedLookup) : null);
      if (darkExactHit) return { ...darkExactHit, fromDarkCss: true };
    }
    const directHit =
      lookupInMaps(fKey, directLookup, strippedLookup) ||
      (modeKey !== fKey ? lookupInMaps(modeKey, directLookup, strippedLookup) : null);
    if (directHit) {
      const directCk = canonKey(directHit.key);
      if (
        !fMode &&
        !/(?:^|\.)(?:light|dark)(?:\.|$)/i.test(directCk) &&
        !(typeof fVal === "string" && /\blight-dark\s*\(/i.test(fVal))
      ) {
        const twinCk = defined.__extModeLightTwins instanceof Map ? defined.__extModeLightTwins.get(directCk) : null;
        if (twinCk) {
          const twinHit = lookupInMaps(twinCk, directLookup, strippedLookup);
          if (twinHit) return { ...twinHit, fromDarkCss: false };
        }
      }
      return { ...directHit, fromDarkCss: false };
    }
    if (fMode && definedNsModePrefixes.length > 0) {
      const ckRest = canonKey(fRest);
      for (const ns of definedNsModePrefixes) {
        if (ckRest.startsWith(`${ns}.`)) {
          const nsModeHit = lookupInMaps(`${ns}.${fMode}.${ckRest.slice(ns.length + 1)}`, directLookup, strippedLookup);
          if (nsModeHit) return { ...nsModeHit, fromDarkCss: false };
        }
      }
    }
    if (fMode === "dark" && darkCssMap) {
      const darkHit = lookupInMaps(fRest, darkDirectLookup, darkStrippedLookup);
      if (darkHit) return { ...darkHit, fromDarkCss: true };
    }
    if (fMode === "dark") {
      const darkBareHit = lookupInMaps(fRest, directLookup, strippedLookup);
      if (darkBareHit && typeof darkBareHit.value === "string" && /\blight-dark\s*\(/i.test(darkBareHit.value)) {
        return { ...darkBareHit, fromDarkCss: false };
      }
    }
    if (fMode === "light") {
      const lightHit = lookupInMaps(fRest, directLookup, strippedLookup);
      if (lightHit) return { ...lightHit, fromDarkCss: false };
    }
    if (!fMode) {
      const ckF = canonKey(fKey);
      let nsPrefLightHit = null;
      for (const ns of definedNsModePrefixes) {
        if (ckF.startsWith(`${ns}.`)) {
          nsPrefLightHit = lookupInMaps(`${ns}.light.${ckF.slice(ns.length + 1)}`, directLookup, strippedLookup);
          if (nsPrefLightHit) break;
        } else if (bareFKey && bareFKey.startsWith(`${ns}.`)) {
          nsPrefLightHit = lookupInMaps(`${ns}.light.${bareFKey.slice(ns.length + 1)}`, directLookup, strippedLookup);
          if (nsPrefLightHit) break;
        }
      }
      const prefLightHit =
        lookupInMaps(`light.${fKey}`, directLookup, strippedLookup) ||
        (bareFKey ? lookupInMaps(`light.${bareFKey}`, directLookup, strippedLookup) : null) ||
        nsPrefLightHit;
      if (prefLightHit) return { ...prefLightHit, fromDarkCss: false };
    }
    return null;
  };

  const hasKeyOrCanonInSet = (map, keysProp, canonsProp, k) =>
    Boolean(
      map &&
        ((map[keysProp] instanceof Set && map[keysProp].has(k)) ||
          (map[canonsProp] instanceof Set && map[canonsProp].has(canonKey(k))))
    );
  const isNumericLengthKey = (map, k) => hasKeyOrCanonInSet(map, "__numericKeys", "__numericCanons", k);
  const isNonLengthKey = (map, k) => NON_LENGTH_TOKEN_KEY_RE.test(k) || hasKeyOrCanonInSet(map, "__nonLengthKeys", "__nonLengthCanons", k);
  const isFontWeightKey = (map, k) => isFontWeightKeyName(k) || hasKeyOrCanonInSet(map, "__fontWeightKeys", "__fontWeightCanons", k);

  // Figma exports a value for every mode, also when it is the same in all. Code that has no value of its own for the
  // mode uses the base value there, so an equal base value is a match. A token that the CSS declares again may have its
  // own value in the mode: only dark blocks are read, so for any other mode it stays unmatched.
  const figmaModes = new Set(["light", "dark", ...(figma.variables.__modes || [])]);
  const baseKeyOf = (fKey) => {
    const { mode, rest } = extractFigmaModeInfo(fKey);
    if (mode) return rest;
    const dot = fKey.indexOf(".");
    return dot > 0 && figmaModes.has(fKey.slice(0, dot)) ? fKey.slice(dot + 1) : null;
  };
  const compareOptions = (fKey, definedKey) => ({
    allowUnitlessLength: isNumericLengthKey(figma.variables, fKey) || isNumericLengthKey(defined, definedKey),
    disallowNumericLength: isNonLengthKey(figma.variables, fKey) || isNonLengthKey(defined, definedKey),
    allowFontWeightCoercion: isFontWeightKey(figma.variables, fKey) || isFontWeightKey(defined, definedKey),
    figmaScale: Math.max(figmaScaleOf(fKey), figmaScaleOf(definedKey)),
  });
  const resolveEqualBase = (fKey, fVal) => {
    const baseKey = baseKeyOf(fKey);
    const base = baseKey && resolveDefinedEntry(baseKey, fVal);
    const isDark = extractFigmaModeInfo(fKey).mode === "dark" && darkCssMap;
    if (!base || (!isDark && defined.__redeclaredCanons?.has(canonKey(base.key)))) return null;
    return valuesMatch(fVal, base.value, null, compareOptions(fKey, base.key)) ? base : null;
  };

  for (const [fKey, fVal] of [...figma.variables.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
    const found = resolveDefinedEntry(fKey, fVal) || resolveEqualBase(fKey, fVal);
    if (!found) {
      designOnlyTokens.push({ key: fKey, figmaValue: fVal });
    } else {
      matchedDefinedCanons.add(canonKey(found.key));
      allResolvedPairs.push({ figmaKey: fKey, definedKey: found.key, value: found.value, fromDarkCss: Boolean(found.fromDarkCss) });
      const fModeInfo = extractFigmaModeInfo(fKey);
      const cmpMode = fModeInfo.mode === "dark" || found.fromDarkCss ? "dark" : fModeInfo.mode === "light" ? "light" : null;
      if (valuesMatch(fVal, found.value, cmpMode, compareOptions(fKey, found.key))) {
        matchedTokens.push({ key: fKey, value: found.value });
        matchedPairs.push({ figmaKey: fKey, definedKey: found.key, value: found.value });
      } else {
        valueDrift.push({ key: fKey, figmaValue: fVal, definedValue: found.value });
      }
    }
  }

  let detectedShippedPrefix = null;
  if (shippedSummary && shippedVarsRaw.size > 0) {
    const shippedNorm = new Map();
    const shippedCanonMap = new Map();
    for (const [cssVar, val] of shippedVarsRaw.entries()) {
      const nk = normalizeKey(cssVar);
      const ck = canonKey(nk);
      const isFw = isFontWeightKeyName(nk) || isFontWeightKeyName(ck);
      const normVal = normalizeTokenValue(val, isFw);
      if (nk && !shippedNorm.has(nk)) shippedNorm.set(nk, { cssVar, value: normVal, rawValue: val });
      if (ck && !shippedNorm.has(ck)) shippedNorm.set(ck, { cssVar, value: normVal, rawValue: val });
      if (ck && !shippedCanonMap.has(ck)) shippedCanonMap.set(ck, { cssVar, value: normVal, rawValue: val });
    }
    const dtcgDefinedOnly =
      defined.__dtcgKeys instanceof Set && defined.__dtcgKeys.size > 0 && defined.__dtcgKeys.size < defined.size
        ? new Map([...defined.entries()].filter(([k]) => defined.__dtcgKeys.has(k)))
        : null;
    const noModeShipped = stripLeadingModeMap(shippedCanonMap);
    const detectShippedPrefixForOpts = (dpOpts) => {
      const defRefs = [defined, noModeDefined, strippedDefinedForPrefix, noModeStrippedDefined, figma.variables, noModeFigma];
      for (const sMap of [shippedCanonMap, noModeShipped]) {
        const cand =
          detectDominantPrefix(sMap, defined, dpOpts) ||
          detectDominantPrefix(sMap, strippedDefinedForPrefix, dpOpts) ||
          detectDominantPrefix(sMap, noModeDefined, dpOpts) ||
          detectDominantPrefix(sMap, noModeStrippedDefined, dpOpts);
        const verified =
          verifyPrefixOverlap(cand, shippedCanonMap, defRefs) ||
          verifyPrefixOverlap(cand, noModeShipped, defRefs);
        if (verified) return verified;
      }
      if (dtcgDefinedOnly) {
        const dtcgRefs = [dtcgDefinedOnly, noModeDtcg, strippedDefinedForPrefix, noModeStrippedDefined];
        for (const sMap of [shippedCanonMap, noModeShipped]) {
          const candDtcg =
            detectDominantPrefix(sMap, dtcgDefinedOnly, dpOpts) ||
            detectDominantPrefix(sMap, noModeDtcg, dpOpts);
          const verifiedDtcg =
            verifyPrefixOverlap(candDtcg, shippedCanonMap, dtcgRefs) ||
            verifyPrefixOverlap(candDtcg, noModeShipped, dtcgRefs);
          if (verifiedDtcg) return verifiedDtcg;
        }
      }
      return null;
    };
    const shippedPrefix =
      explicitPrefix ||
      detectShippedPrefixForOpts(undefined) ||
      detectShippedPrefixForOpts({ allowWrapperPrefixes: true }) ||
      definedPrefix;
    detectedShippedPrefix = shippedPrefix || null;
    const detectDefinedVsShippedForOpts = (dpOpts) =>
      verifyPrefixOverlap(detectDominantPrefix(defined, shippedCanonMap, dpOpts), defined, [shippedCanonMap, noModeShipped]) ||
      verifyPrefixOverlap(detectDominantPrefix(defined, noModeShipped, dpOpts), defined, [shippedCanonMap, noModeShipped]) ||
      verifyPrefixOverlap(detectDominantPrefix(noModeDefined, shippedCanonMap, dpOpts), noModeDefined, [shippedCanonMap, noModeShipped]) ||
      verifyPrefixOverlap(detectDominantPrefix(noModeDefined, noModeShipped, dpOpts), noModeDefined, [shippedCanonMap, noModeShipped]);
    const definedVsShippedPrefix =
      definedPrefix ||
      detectDefinedVsShippedForOpts(undefined) ||
      detectDefinedVsShippedForOpts({ allowWrapperPrefixes: true });
    const stripPrefAfterMode = (k, pref) => {
      if (!pref || !k) return null;
      const prefDot = `${pref}.`;
      if (k.startsWith(prefDot)) return k.slice(prefDot.length);
      const { mode, rest } = splitLeadingModeKey(k);
      if (mode && rest.startsWith(prefDot)) return `${mode}.${rest.slice(prefDot.length)}`;
      return null;
    };
    if (shippedPrefix) {
      for (const [sCk, info] of shippedCanonMap.entries()) {
        const bareCanon = stripPrefAfterMode(sCk, shippedPrefix);
        if (bareCanon && !shippedNorm.has(bareCanon)) {
          shippedNorm.set(bareCanon, { cssVar: info.cssVar, value: info.value, rawValue: info.rawValue });
        }
      }
    }
    const nonDefaultModes = new Set(["dark"]);
    if (defined.__modes instanceof Set) {
      for (const m of defined.__modes) {
        const cm = canonKey(m);
        if (cm && cm !== "light" && cm !== "default") nonDefaultModes.add(cm);
      }
    }
    const modePrefixes = collectNamespaceModePrefixes(defined, nonDefaultModes, [
      figmaPrefix,
      definedPrefix,
      definedVsShippedPrefix,
      shippedPrefix,
      ...figmaNsModePrefixes,
    ]);
    const isNonDefaultModeKey = (k) => hasModeInKey(k, nonDefaultModes, modePrefixes);
    const isDarkModeKey = (k) => hasModeInKey(k, ["dark"], modePrefixes);
    const isLightModeKey = (k) => hasModeInKey(k, ["light"], modePrefixes);
    const stripLightModePrefix = (k) => stripModeFromKey(k, "light", modePrefixes);
    const noLightDefinedMap = new Map([...defined.entries()].map(([dk, dv]) => [stripLightModePrefix(dk), dv]));
    const noLightDefinedPrefix =
      definedVsShippedPrefix ||
      verifyPrefixOverlap(detectDominantPrefix(noLightDefinedMap, shippedCanonMap), noLightDefinedMap, [shippedCanonMap]) ||
      verifyPrefixOverlap(detectDominantPrefix(noLightDefinedMap, shippedCanonMap, { allowWrapperPrefixes: true }), noLightDefinedMap, [shippedCanonMap]);
    const seenDefined = new Set();
    const shippedPairs = [...allResolvedPairs].sort(
      (a, b) => Number(isNonDefaultModeKey(a.figmaKey)) - Number(isNonDefaultModeKey(b.figmaKey))
    );
    for (const pair of shippedPairs) {
      const ck = canonKey(pair.definedKey);
      const noLightKey = stripLightModePrefix(pair.definedKey);
      const noLightCk = stripLightModePrefix(ck);
      const bareCk = stripPrefAfterMode(ck, definedVsShippedPrefix);
      const bareDefinedCk = stripPrefAfterMode(ck, definedPrefix);
      const bareNoLightCk = stripPrefAfterMode(noLightCk, noLightDefinedPrefix);
      const bareDefinedNoLightCk = stripPrefAfterMode(noLightCk, definedPrefix);
      const bareShippedCk = stripPrefAfterMode(ck, shippedPrefix);
      const bareShippedNoLightCk = stripPrefAfterMode(noLightCk, shippedPrefix);
      const nonDefaultShippedHit =
        shippedNorm.has(ck) ||
        Boolean(bareDefinedCk && shippedNorm.has(bareDefinedCk)) ||
        Boolean(bareCk && shippedNorm.has(bareCk)) ||
        Boolean(bareShippedCk && shippedNorm.has(bareShippedCk));
      if (pair.fromDarkCss || (isNonDefaultModeKey(ck) && !nonDefaultShippedHit)) continue;
      if (seenDefined.has(ck)) continue;
      seenDefined.add(ck);
      const extLightTwin = defined.__extModeLightTwins instanceof Map ? defined.__extModeLightTwins.get(ck) : null;
      const lightPrefCands =
        !isDarkModeKey(ck) && !isLightModeKey(ck)
          ? [
              ...(extLightTwin ? [extLightTwin] : []),
              `light.${ck}`,
              ...(bareCk ? [`light.${bareCk}`] : []),
              ...(bareDefinedCk ? [`light.${bareDefinedCk}`] : []),
            ]
          : [];
      const cands = [
        pair.definedKey,
        ck,
        stripPrimitivesSegment(pair.definedKey),
        canonKey(stripPrimitivesSegment(pair.definedKey)),
        stripPrimitivesSegment(ck),
        ...(noLightKey !== pair.definedKey ? [noLightKey, stripPrimitivesSegment(noLightKey), canonKey(stripPrimitivesSegment(noLightKey))] : []),
        ...(noLightCk !== ck ? [noLightCk, stripPrimitivesSegment(noLightCk)] : []),
        ...(bareCk ? [bareCk] : []),
        ...(bareDefinedCk ? [bareDefinedCk] : []),
        ...(bareNoLightCk ? [bareNoLightCk] : []),
        ...(bareDefinedNoLightCk ? [bareDefinedNoLightCk] : []),
        ...(bareShippedCk ? [bareShippedCk] : []),
        ...(bareShippedNoLightCk ? [bareShippedNoLightCk] : []),
        ...lightPrefCands,
      ];
      let hit = null;
      let hitCand = null;
      for (const c of cands) {
        if (shippedNorm.has(c)) {
          hit = shippedNorm.get(c);
          hitCand = c;
          break;
        }
      }
      if (!hit) {
        shippedSummary.definedNotShipped.push({ key: pair.figmaKey, definedValue: pair.value });
      } else {
        const cmpShippedMode = isDarkModeKey(ck)
          ? "dark"
          : isLightModeKey(ck) || (hitCand && isLightModeKey(hitCand))
          ? "light"
          : null;
        const allowUnitlessLength = isNumericLengthKey(figma.variables, pair.figmaKey) || isNumericLengthKey(defined, pair.definedKey);
        const disallowNumericLength = isNonLengthKey(figma.variables, pair.figmaKey) || isNonLengthKey(defined, pair.definedKey);
        const allowFontWeightCoercion = isFontWeightKey(figma.variables, pair.figmaKey) || isFontWeightKey(defined, pair.definedKey);
        const shippedCmpVal = allowFontWeightCoercion ? normalizeTokenValue(hit.rawValue ?? hit.value, true) : hit.value;
        if (valuesMatch(pair.value, shippedCmpVal, cmpShippedMode, { allowUnitlessLength, disallowNumericLength, allowFontWeightCoercion })) {
          shippedSummary.shippedMatchedCount++;
        } else {
          shippedSummary.shippedDrift.push({
            key: pair.figmaKey,
            cssVar: hit.cssVar,
            definedValue: pair.value,
            shippedValue: shippedCmpVal,
          });
        }
      }
    }
    shippedSummary.shippedDriftCount = shippedSummary.shippedDrift.length;
    shippedSummary.definedNotShippedCount = shippedSummary.definedNotShipped.length;
    shippedSummary.definedNotShipped = shippedSummary.definedNotShipped.slice(0, 25);
  }

  const codeOnlyTokens = [];
  const seenCodeNorms = new Set();
  const effectiveCssPrefix = definedPrefix || detectedShippedPrefix || null;
  const baseDefinedCanons = new Set();
  const allModeNsPrefixes = [...new Set([...definedNsModePrefixes, ...figmaNsModePrefixes])];
  const toModeEquivKey = (rawKey, allowStripCssPrefix) => {
    let ck = canonKey(rawKey);
    if (!ck) return "";
    if (allowStripCssPrefix && effectiveCssPrefix) {
      const { mode, rest } = splitLeadingMode(ck);
      if (ck.startsWith(`${effectiveCssPrefix}.`)) {
        ck = ck.slice(effectiveCssPrefix.length + 1);
      } else if (mode && rest.startsWith(`${effectiveCssPrefix}.`)) {
        ck = `${mode}.${rest.slice(effectiveCssPrefix.length + 1)}`;
      }
    }
    for (const ns of allModeNsPrefixes) {
      if (ck.startsWith(`${ns}.dark.`)) {
        ck = `dark.${ns}.${ck.slice(ns.length + 6)}`;
        break;
      }
      if (ck.startsWith(`${ns}.light.`)) {
        ck = `${ns}.${ck.slice(ns.length + 7)}`;
        break;
      }
    }
    if (ck.startsWith("light.")) ck = ck.slice(6);
    return ck;
  };
  const matchedEquivCanons = new Set();
  for (const pair of allResolvedPairs) {
    const pairIsDtcg =
      !pair.fromDarkCss && defined.__dtcgKeys instanceof Set && defined.__dtcgKeys.has(pair.definedKey);
    const pairAllowStrip = !pairIsDtcg || !hasDtcgMix;
    const equiv = toModeEquivKey(pair.definedKey, pairAllowStrip);
    if (equiv) {
      matchedEquivCanons.add(equiv);
      if (extractFigmaModeInfo(pair.figmaKey).mode === "dark" && !equiv.startsWith("dark.")) {
        matchedEquivCanons.add(`dark.${equiv}`);
      }
    }
  }
  const baseDefinedEquivCanons = new Set();
  for (const [dKey, dVal] of [...defined.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
    const dotted = canonKey(dKey);
    baseDefinedCanons.add(dotted);
    const dIsDtcg = defined.__dtcgKeys instanceof Set && defined.__dtcgKeys.has(dKey);
    const dEquiv = toModeEquivKey(dotted, !dIsDtcg || !hasDtcgMix);
    if (dEquiv) baseDefinedEquivCanons.add(dEquiv);
    const extLightTwin = defined.__extModeLightTwins instanceof Map ? defined.__extModeLightTwins.get(dotted) : null;
    if (
      matchedDefinedCanons.has(dotted) ||
      (extLightTwin && matchedDefinedCanons.has(extLightTwin)) ||
      (dEquiv && matchedEquivCanons.has(dEquiv))
    ) {
      continue;
    }
    if (effectiveCssPrefix && !(defined.__dtcgKeys instanceof Set && defined.__dtcgKeys.has(dKey))) {
      const { mode: dMode, rest: dRest } = splitLeadingMode(dotted);
      let bareMirror = null;
      if (dotted.startsWith(`${effectiveCssPrefix}.`)) {
        bareMirror = dotted.slice(effectiveCssPrefix.length + 1);
      } else if (dMode && dRest.startsWith(`${effectiveCssPrefix}.`)) {
        bareMirror = `${dMode}.${dRest.slice(effectiveCssPrefix.length + 1)}`;
      }
      const bareLightTwin =
        bareMirror && !dMode && defined.__extModeLightTwins instanceof Map ? defined.__extModeLightTwins.get(bareMirror) : null;
      if (
        bareMirror &&
        (matchedDefinedCanons.has(bareMirror) ||
          (!dMode && (matchedDefinedCanons.has(`light.${bareMirror}`) || (bareLightTwin && matchedDefinedCanons.has(bareLightTwin)))))
      ) {
        continue;
      }
    }
    if (seenCodeNorms.has(dotted) || (extLightTwin && seenCodeNorms.has(extLightTwin))) continue;
    seenCodeNorms.add(dotted);
    codeOnlyTokens.push({ key: dotted, definedValue: dVal });
  }
  const darkOnlyCanons = new Set();
  const matchedDarkCssCanons = new Set();
  if (darkCssMap) {
    for (const [dk, dVal] of [...darkCssMap.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
      const dotted = canonKey(dk);
      const baseDotted = dotted.replace(/^dark\./i, "");
      const darkDotted = /^dark\./i.test(dotted) ? dotted : `dark.${dotted}`;
      const bareBase =
        effectiveCssPrefix && baseDotted.startsWith(`${effectiveCssPrefix}.`)
          ? baseDotted.slice(effectiveCssPrefix.length + 1)
          : null;
      const darkEquiv = toModeEquivKey(darkDotted, true);
      const isMatched =
        matchedDefinedCanons.has(darkDotted) ||
        matchedDefinedCanons.has(dotted) ||
        (bareBase ? matchedDefinedCanons.has(`dark.${bareBase}`) : false) ||
        Boolean(darkEquiv && matchedEquivCanons.has(darkEquiv));
      if (isMatched) matchedDarkCssCanons.add(darkDotted);
      if (baseDefinedCanons.has(baseDotted) || baseDefinedCanons.has(darkDotted)) continue;
      if (bareBase && (baseDefinedCanons.has(bareBase) || baseDefinedCanons.has(`dark.${bareBase}`))) continue;
      if (darkEquiv && baseDefinedEquivCanons.has(darkEquiv)) continue;
      darkOnlyCanons.add(darkDotted);
      if (isMatched || seenCodeNorms.has(darkDotted)) continue;
      seenCodeNorms.add(darkDotted);
      codeOnlyTokens.push({ key: darkDotted, definedValue: dVal });
    }
  }

  const uniqueDefinedCanons = new Set();
  for (const dKey of defined.keys()) uniqueDefinedCanons.add(canonKey(dKey));
  for (const dc of darkOnlyCanons) uniqueDefinedCanons.add(dc);
  for (const mc of matchedDarkCssCanons) uniqueDefinedCanons.add(mc);
  const totalFigma = figma.variables.size;
  const triangulationCoveragePct = totalFigma > 0 ? Number(((matchedTokens.length / totalFigma) * 100).toFixed(1)) : null;

  const resolvedDesignMd = resolveDesignMdVertexPath(tokensArg, designMdPath, autoDesignMd);
  const designMdDrift = resolvedDesignMd
    ? computeDesignMdDrift({
        designMdAbsPath: resolvedDesignMd,
        defined,
        figmaVariables: figma.variables,
        shippedVarsRaw,
        definedPrefix,
        figmaPrefix,
        shippedPrefix: detectedShippedPrefix,
      })
    : null;

  const baseStatus = runtimePath ? "3-vertex (Designed <-> Defined <-> Shipped)" : "2-vertex (Designed <-> Defined)";
  const triangulationStatus = designMdDrift
    ? runtimePath
      ? "4-vertex (Designed <-> Defined <-> Shipped <-> DESIGN.md)"
      : "3-vertex (Designed <-> Defined <-> DESIGN.md)"
    : baseStatus;

  return {
    schema: "dsaf-figma-diff/1",
    generated: deterministicNowIso(),
    triangulationStatus,
    summary: {
      figmaVariables: totalFigma,
      definedVariablesSampled: uniqueDefinedCanons.size,
      detectedPrefix: definedPrefix || figmaPrefix || detectedShippedPrefix || null,
      matchedCount: matchedTokens.length,
      valueDriftCount: valueDrift.length,
      designOnlyCount: designOnlyTokens.length,
      codeOnlyCount: codeOnlyTokens.length,
      triangulationCoveragePct,
    },
    matchedTokens,
    valueDrift,
    designOnlyTokens,
    codeOnlyTokens: codeOnlyTokens.slice(0, 40),
    codeConnect,
    shippedSummary,
    ...(designMdDrift ? { designMdDrift } : {}),
    ...(figma.malformedVariables?.length > 0 ? { malformedFigmaVariables: figma.malformedVariables.slice(0, 200) } : {}),
  };
}

function buildShippedLookup(rt) {
  const shippedVarsRaw = new Map();
  const firstCheck = rt.files?.[0]?.checks?.[0];
  for (const f of rt.files || []) {
    if (!f || typeof f !== "object") continue;
    if (f.computedVars && typeof f.computedVars === "object") {
      for (const [k, v] of Object.entries(f.computedVars)) {
        if (!shippedVarsRaw.has(k)) shippedVarsRaw.set(k, v);
      }
    }
  }
  return { shippedVarsRaw, firstCheck };
}

export function compareDefinedToShipped({ tokensArg, runtimePath, codeConnectDir = null, prefix = null, fallbackTokenRoot = null, designMdPath = null, autoDesignMd = false }) {
  if (!runtimePath) {
    throw new Error("runtimePath is required for 2-vertex Defined <-> Shipped comparison.");
  }
  const defined = loadDefinedTokens(tokensArg, new Set(), { fallbackTokenRoot });
  const codeConnect = scanCodeConnect(codeConnectDir, { tokensArg });
  const rt = loadRuntimeReport(runtimePath);
  const { shippedVarsRaw, firstCheck } = buildShippedLookup(rt);

  const shippedNorm = new Map();
  const shippedUnique = new Map();
  for (const [cssVar, val] of shippedVarsRaw.entries()) {
    const nk = normalizeKey(cssVar);
    const ck = canonKey(nk);
    const isFw = isFontWeightKeyName(nk) || isFontWeightKeyName(ck);
    const normVal = normalizeTokenValue(val, isFw);
    if (nk && !shippedNorm.has(nk)) shippedNorm.set(nk, { cssVar, canon: ck, value: normVal, rawValue: val });
    if (ck && !shippedNorm.has(ck)) shippedNorm.set(ck, { cssVar, canon: ck, value: normVal, rawValue: val });
    if (ck && !shippedUnique.has(ck)) shippedUnique.set(ck, { cssVar, value: normVal, rawValue: val });
  }

  const nonDefaultModes = new Set(["dark"]);
  if (defined.__modes instanceof Set) {
    for (const m of defined.__modes) {
      const cm = canonKey(m);
      if (cm && cm !== "light" && cm !== "default") nonDefaultModes.add(cm);
    }
  }
  const nsModePrefixes = collectNamespaceModePrefixes(defined, nonDefaultModes, prefix ? [prefix] : []);
  const stripLightModePrefix = (k, prefixes = nsModePrefixes) => stripModeFromKey(k, "light", prefixes);
  const stripAnyModePrefix = (k, prefixes = nsModePrefixes) => {
    let cur = stripModeFromKey(k, "light", prefixes);
    for (const m of nonDefaultModes) {
      const next = stripModeFromKey(cur, m, prefixes);
      if (next !== cur) {
        cur = next;
        break;
      }
    }
    return cur;
  };
  const noLightDefined = new Map([...defined.entries()].map(([dk, dv]) => [stripLightModePrefix(dk), dv]));
  const noModeDefined = new Map([...defined.entries()].map(([dk, dv]) => [stripAnyModePrefix(dk), dv]));
  const hasDtcgMix = defined.__dtcgKeys instanceof Set && defined.__dtcgKeys.size > 0 && defined.__dtcgKeys.size < defined.size;
  const dtcgOnlyDefined = hasDtcgMix ? new Map([...defined.entries()].filter(([dk]) => defined.__dtcgKeys.has(dk))) : null;
  const cssOnlyDefined = hasDtcgMix ? new Map([...defined.entries()].filter(([dk]) => !defined.__dtcgKeys.has(dk))) : null;
  const noLightDtcg = dtcgOnlyDefined ? new Map([...dtcgOnlyDefined.entries()].map(([dk, dv]) => [stripLightModePrefix(dk), dv])) : null;
  const noModeDtcg = dtcgOnlyDefined ? new Map([...dtcgOnlyDefined.entries()].map(([dk, dv]) => [stripAnyModePrefix(dk), dv])) : null;
  const noLightCss = cssOnlyDefined ? new Map([...cssOnlyDefined.entries()].map(([dk, dv]) => [stripLightModePrefix(dk), dv])) : null;
  const noModeCss = cssOnlyDefined ? new Map([...cssOnlyDefined.entries()].map(([dk, dv]) => [stripAnyModePrefix(dk), dv])) : null;
  const explicitPrefix = prefix ? canonKey(normalizeKey(prefix)).replace(/^\.+|\.+$/g, "") : null;
  const noModeShippedUnique = new Map([...shippedUnique.entries()].map(([sk, sv]) => [stripAnyModePrefix(sk), sv]));
  const stripModePrefSimple = (k, pref) => {
    const prefDot = `${pref}.`;
    if (k.startsWith(prefDot)) return k.slice(prefDot.length);
    const { mode, rest } = splitLeadingModeKey(k);
    if (mode && rest.startsWith(prefDot)) return `${mode}.${rest.slice(prefDot.length)}`;
    return null;
  };
  const detectShippedDirectForOpts = (dpOpts) =>
    verifyPrefixOverlap(detectDominantPrefix(shippedUnique, defined, dpOpts), shippedUnique, [defined, noLightDefined, noModeDefined]) ||
    verifyPrefixOverlap(detectDominantPrefix(shippedUnique, noLightDefined, dpOpts), shippedUnique, [defined, noLightDefined, noModeDefined]) ||
    verifyPrefixOverlap(detectDominantPrefix(shippedUnique, noModeDefined, dpOpts), shippedUnique, [defined, noLightDefined, noModeDefined]) ||
    verifyPrefixOverlap(detectDominantPrefix(noModeShippedUnique, noModeDefined, dpOpts), noModeShippedUnique, [defined, noLightDefined, noModeDefined]) ||
    (dtcgOnlyDefined
      ? verifyPrefixOverlap(detectDominantPrefix(shippedUnique, dtcgOnlyDefined, dpOpts), shippedUnique, [dtcgOnlyDefined, noLightDtcg, noModeDtcg]) ||
        verifyPrefixOverlap(detectDominantPrefix(shippedUnique, noLightDtcg, dpOpts), shippedUnique, [dtcgOnlyDefined, noLightDtcg, noModeDtcg]) ||
        verifyPrefixOverlap(detectDominantPrefix(shippedUnique, noModeDtcg, dpOpts), shippedUnique, [dtcgOnlyDefined, noLightDtcg, noModeDtcg]) ||
        verifyPrefixOverlap(detectDominantPrefix(noModeShippedUnique, noModeDtcg, dpOpts), noModeShippedUnique, [dtcgOnlyDefined, noLightDtcg, noModeDtcg])
      : null);
  let shippedPrefix =
    explicitPrefix ||
    detectShippedDirectForOpts(undefined) ||
    detectShippedDirectForOpts({ allowWrapperPrefixes: true });
  const detectDefinedDirectForOpts = (dpOpts) =>
    verifyPrefixOverlap(detectDominantPrefix(defined, shippedUnique, dpOpts), defined, [shippedUnique, noModeShippedUnique]) ||
    verifyPrefixOverlap(detectDominantPrefix(noLightDefined, shippedUnique, dpOpts), noLightDefined, [shippedUnique, noModeShippedUnique]) ||
    verifyPrefixOverlap(detectDominantPrefix(noModeDefined, shippedUnique, dpOpts), noModeDefined, [shippedUnique, noModeShippedUnique]) ||
    verifyPrefixOverlap(detectDominantPrefix(noModeDefined, noModeShippedUnique, dpOpts), noModeDefined, [shippedUnique, noModeShippedUnique]) ||
    (dtcgOnlyDefined
      ? verifyPrefixOverlap(detectDominantPrefix(dtcgOnlyDefined, shippedUnique, dpOpts), dtcgOnlyDefined, [shippedUnique, noModeShippedUnique]) ||
        verifyPrefixOverlap(detectDominantPrefix(noLightDtcg, shippedUnique, dpOpts), noLightDtcg, [shippedUnique, noModeShippedUnique]) ||
        verifyPrefixOverlap(detectDominantPrefix(noModeDtcg, shippedUnique, dpOpts), noModeDtcg, [shippedUnique, noModeShippedUnique]) ||
        verifyPrefixOverlap(detectDominantPrefix(noModeDtcg, noModeShippedUnique, dpOpts), noModeDtcg, [shippedUnique, noModeShippedUnique]) ||
        verifyPrefixOverlap(detectDominantPrefix(cssOnlyDefined, shippedUnique, dpOpts), cssOnlyDefined, [shippedUnique, noModeShippedUnique]) ||
        verifyPrefixOverlap(detectDominantPrefix(noLightCss, shippedUnique, dpOpts), noLightCss, [shippedUnique, noModeShippedUnique]) ||
        verifyPrefixOverlap(detectDominantPrefix(noModeCss, shippedUnique, dpOpts), noModeCss, [shippedUnique, noModeShippedUnique])
      : null);
  let definedPrefix =
    explicitPrefix ||
    detectDefinedDirectForOpts(undefined) ||
    detectDefinedDirectForOpts({ allowWrapperPrefixes: true });
  if (!explicitPrefix && definedPrefix && !shippedPrefix) {
    const stripPrefMap = (m) => {
      const outM = new Map();
      for (const [dk, dv] of m.entries()) {
        const ck = canonKey(dk);
        outM.set(stripModePrefSimple(ck, definedPrefix) || ck, dv);
      }
      return outM;
    };
    const strippedDefTmp = stripPrefMap(defined);
    const noModeStrippedDefTmp = stripPrefMap(noModeDefined);
    for (const dpOpts of [undefined, { allowWrapperPrefixes: true }]) {
      shippedPrefix =
        verifyPrefixOverlap(detectDominantPrefix(shippedUnique, strippedDefTmp, dpOpts), shippedUnique, [strippedDefTmp, noModeStrippedDefTmp]) ||
        verifyPrefixOverlap(detectDominantPrefix(shippedUnique, noModeStrippedDefTmp, dpOpts), shippedUnique, [strippedDefTmp, noModeStrippedDefTmp]) ||
        verifyPrefixOverlap(detectDominantPrefix(noModeShippedUnique, noModeStrippedDefTmp, dpOpts), noModeShippedUnique, [strippedDefTmp, noModeStrippedDefTmp]);
      if (shippedPrefix) break;
    }
  }
  if (!explicitPrefix && !definedPrefix && !shippedPrefix) {
    for (const dpOpts of [undefined, { allowWrapperPrefixes: true }]) {
      const candDef =
        detectDominantPrefix(defined, shippedUnique, dpOpts) ||
        detectDominantPrefix(noLightDefined, shippedUnique, dpOpts) ||
        detectDominantPrefix(noModeDefined, shippedUnique, dpOpts) ||
        detectDominantPrefix(noModeDefined, noModeShippedUnique, dpOpts) ||
        (dtcgOnlyDefined
          ? detectDominantPrefix(dtcgOnlyDefined, shippedUnique, dpOpts) ||
            detectDominantPrefix(noLightDtcg, shippedUnique, dpOpts) ||
            detectDominantPrefix(noModeDtcg, shippedUnique, dpOpts) ||
            detectDominantPrefix(noModeDtcg, noModeShippedUnique, dpOpts)
          : null);
      const candShip =
        detectDominantPrefix(shippedUnique, defined, dpOpts) ||
        detectDominantPrefix(shippedUnique, noLightDefined, dpOpts) ||
        detectDominantPrefix(shippedUnique, noModeDefined, dpOpts) ||
        detectDominantPrefix(noModeShippedUnique, noModeDefined, dpOpts);
      if (
        candDef &&
        candShip &&
        verifyDualPrefixOverlap(
          candDef,
          candShip,
          [defined, noLightDefined, noModeDefined, ...(dtcgOnlyDefined ? [dtcgOnlyDefined, noModeDtcg] : [])],
          [shippedUnique, noModeShippedUnique]
        )
      ) {
        definedPrefix = candDef;
        shippedPrefix = candShip;
        break;
      }
    }
  }
  if (shippedPrefix) {
    for (const [sCk, info] of shippedUnique.entries()) {
      const { mode, rest } = splitLeadingModeKey(sCk);
      if (sCk.startsWith(`${shippedPrefix}.`)) {
        const bareCanon = sCk.slice(shippedPrefix.length + 1);
        if (!shippedNorm.has(bareCanon)) shippedNorm.set(bareCanon, { cssVar: info.cssVar, canon: sCk, value: info.value, rawValue: info.rawValue });
      } else if (mode && rest.startsWith(`${shippedPrefix}.`)) {
        const bareModeCanon = `${mode}.${rest.slice(shippedPrefix.length + 1)}`;
        if (!shippedNorm.has(bareModeCanon)) shippedNorm.set(bareModeCanon, { cssVar: info.cssVar, canon: sCk, value: info.value, rawValue: info.rawValue });
      }
    }
  }

  const defStripPrefix = definedPrefix || shippedPrefix;
  const allModePrefixes = [...new Set([...nsModePrefixes, ...(definedPrefix ? [definedPrefix] : []), ...(shippedPrefix ? [shippedPrefix] : [])])];
  const isDarkModeKey = (k) => hasModeInKey(k, ["dark"], allModePrefixes);
  const isLightModeKey = (k) => hasModeInKey(k, ["light"], allModePrefixes);
  const isNonDefaultModeKey = (k) => hasModeInKey(k, nonDefaultModes, allModePrefixes);
  const uniqueDefined = new Map();
  const isDtcgEntryKey = (k) => defined.__dtcgKeys instanceof Set && defined.__dtcgKeys.has(k);
  const stripPrefAfterMode = (k, pref) => {
    if (!pref || !k) return null;
    const prefDot = `${pref}.`;
    if (k.startsWith(prefDot)) return k.slice(prefDot.length);
    const { mode, rest } = splitLeadingModeKey(k);
    if (mode && rest.startsWith(prefDot)) return `${mode}.${rest.slice(prefDot.length)}`;
    return null;
  };
  const baseNoModeDefined = new Set();
  for (const [dKey, dVal] of [...defined.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
    const fullCk = canonKey(dKey);
    baseNoModeDefined.add(stripAnyModePrefix(fullCk, allModePrefixes));
    const bareDefFullCk = stripPrefAfterMode(fullCk, defStripPrefix);
    const nonDefaultHit =
      shippedNorm.has(fullCk) ||
      Boolean(bareDefFullCk && shippedNorm.has(bareDefFullCk));
    if (isNonDefaultModeKey(fullCk) && !nonDefaultHit) continue;
    const noLightCk = stripLightModePrefix(fullCk, allModePrefixes);
    const bareKey = stripPrefAfterMode(noLightCk, defStripPrefix) || noLightCk;
    const prev = uniqueDefined.get(bareKey);
    const curIsDtcg = isDtcgEntryKey(dKey);
    const prevIsDtcg = prev ? isDtcgEntryKey(prev.key) : false;
    const curIsLight = isLightModeKey(fullCk);
    const prevIsLight = prev ? isLightModeKey(prev.canon) : false;
    const prefer =
      !prev ||
      (curIsDtcg && !prevIsDtcg) ||
      (curIsDtcg === prevIsDtcg &&
        ((curIsLight && !prevIsLight) ||
          (curIsLight === prevIsLight && dKey.includes(".") && !prev.key.includes("."))));
    if (prefer) {
      uniqueDefined.set(bareKey, { key: dKey, bareKey, canon: fullCk, noLightCanon: noLightCk, value: dVal });
    }
  }
  const darkCssMap = defined.__darkCssTokens instanceof Map ? defined.__darkCssTokens : null;
  if (darkCssMap) {
    for (const [dKey, dVal] of [...darkCssMap.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
      const fullCk = canonKey(dKey);
      const baseCk = fullCk.replace(/^dark\./i, "");
      const darkCk = /^dark\./i.test(fullCk) ? fullCk : `dark.${fullCk}`;
      const bareBase = defStripPrefix && baseCk.startsWith(`${defStripPrefix}.`) ? baseCk.slice(defStripPrefix.length + 1) : baseCk;
      if (baseNoModeDefined.has(baseCk) || (bareBase !== baseCk && baseNoModeDefined.has(bareBase))) continue;
      if (
        !shippedNorm.has(darkCk) &&
        !shippedNorm.has(baseCk) &&
        !shippedNorm.has(bareBase) &&
        !shippedNorm.has(`dark.${bareBase}`)
      ) {
        continue;
      }
      const bareKey = `dark.${bareBase}`;
      if (!uniqueDefined.has(bareKey)) {
        uniqueDefined.set(bareKey, {
          key: darkCk,
          bareKey,
          canon: darkCk,
          noLightCanon: darkCk,
          extraCands: [baseCk, bareBase, `dark.${bareBase}`],
          value: dVal,
        });
      }
    }
  }

  const matchedTokens = [];
  const valueDrift = [];
  const definedNotShipped = [];
  const matchedShippedCanons = new Set();

  for (const entry of uniqueDefined.values()) {
    const noLightKey = stripLightModePrefix(entry.key, allModePrefixes);
    const noLightCk = entry.noLightCanon || stripLightModePrefix(entry.canon, allModePrefixes);
    const barePrefix = stripPrefAfterMode(entry.canon, defStripPrefix);
    const bareNoLightPrefix = stripPrefAfterMode(noLightCk, defStripPrefix);
    const extLightTwin = defined.__extModeLightTwins instanceof Map ? defined.__extModeLightTwins.get(entry.canon) : null;
    const cands = [
      entry.key,
      entry.canon,
      stripPrimitivesSegment(entry.key),
      canonKey(stripPrimitivesSegment(entry.key)),
      stripPrimitivesSegment(entry.canon),
      ...(noLightKey !== entry.key ? [noLightKey, stripPrimitivesSegment(noLightKey), canonKey(stripPrimitivesSegment(noLightKey))] : []),
      ...(noLightCk !== entry.canon ? [noLightCk, stripPrimitivesSegment(noLightCk)] : []),
      ...(barePrefix ? [barePrefix] : []),
      ...(bareNoLightPrefix ? [bareNoLightPrefix] : []),
      ...(extLightTwin ? [extLightTwin] : []),
      ...(!isDarkModeKey(entry.canon) && !isLightModeKey(entry.canon)
        ? [`light.${entry.canon}`, ...(barePrefix ? [`light.${barePrefix}`] : [])]
        : []),
      ...(Array.isArray(entry.extraCands) ? entry.extraCands : []),
    ];
    let hit = null;
    let hitCand = null;
    for (const c of cands) {
      if (shippedNorm.has(c)) {
        hit = shippedNorm.get(c);
        hitCand = c;
        break;
      }
    }
    if (!hit) {
      definedNotShipped.push({ key: entry.canon, definedValue: entry.value });
    } else {
      matchedShippedCanons.add(hit.canon);
      const cmpShippedMode = isDarkModeKey(entry.canon)
        ? "dark"
        : isLightModeKey(entry.canon) || (hitCand && isLightModeKey(hitCand))
        ? "light"
        : null;
      const allowUnitlessLength = Boolean(
        defined &&
          ((defined.__numericKeys instanceof Set && defined.__numericKeys.has(entry.key)) ||
            (defined.__numericCanons instanceof Set && defined.__numericCanons.has(entry.canon)))
      );
      const disallowNumericLength =
        NON_LENGTH_TOKEN_KEY_RE.test(entry.key) ||
        NON_LENGTH_TOKEN_KEY_RE.test(entry.canon) ||
        Boolean(
          defined &&
            ((defined.__nonLengthKeys instanceof Set && defined.__nonLengthKeys.has(entry.key)) ||
              (defined.__nonLengthCanons instanceof Set && defined.__nonLengthCanons.has(entry.canon)))
        );
      const allowFontWeightCoercion =
        isFontWeightKeyName(entry.key) ||
        isFontWeightKeyName(entry.canon) ||
        Boolean(
          defined &&
            ((defined.__fontWeightKeys instanceof Set && defined.__fontWeightKeys.has(entry.key)) ||
              (defined.__fontWeightCanons instanceof Set && defined.__fontWeightCanons.has(entry.canon)))
        );
      const shippedCmpVal = allowFontWeightCoercion ? normalizeTokenValue(hit.rawValue ?? hit.value, true) : hit.value;
      if (valuesMatch(entry.value, shippedCmpVal, cmpShippedMode, { allowUnitlessLength, disallowNumericLength, allowFontWeightCoercion })) {
        matchedTokens.push({ key: entry.canon, cssVar: hit.cssVar, value: entry.value });
      } else {
        valueDrift.push({
          key: entry.canon,
          cssVar: hit.cssVar,
          definedValue: entry.value,
          shippedValue: shippedCmpVal,
        });
      }
    }
  }

  const shippedOnlyTokens = [];
  for (const [sCk, info] of shippedUnique.entries()) {
    if (!matchedShippedCanons.has(sCk)) {
      shippedOnlyTokens.push({ key: sCk, cssVar: info.cssVar, shippedValue: info.value });
    }
  }

  const totalDefined = uniqueDefined.size;
  const shippedCoveragePct = totalDefined > 0 ? Number(((matchedTokens.length / totalDefined) * 100).toFixed(1)) : null;

  const resolvedDesignMd = resolveDesignMdVertexPath(tokensArg, designMdPath, autoDesignMd);
  const designMdDrift = resolvedDesignMd
    ? computeDesignMdDrift({
        designMdAbsPath: resolvedDesignMd,
        defined,
        figmaVariables: null,
        shippedVarsRaw,
        definedPrefix,
        figmaPrefix: null,
        shippedPrefix,
      })
    : null;

  return {
    schema: "dsaf-figma-diff/1",
    generated: deterministicNowIso(),
    triangulationStatus: designMdDrift ? "3-vertex (Defined <-> Shipped <-> DESIGN.md)" : "2-vertex (Defined <-> Shipped)",
    summary: {
      figmaVariables: 0,
      definedVariablesSampled: totalDefined,
      detectedPrefix: shippedPrefix || definedPrefix || null,
      matchedCount: matchedTokens.length,
      valueDriftCount: valueDrift.length,
      designOnlyCount: 0,
      codeOnlyCount: shippedOnlyTokens.length,
      shippedOnlyCount: shippedOnlyTokens.length,
      definedNotShippedCount: definedNotShipped.length,
      shippedVarsSampled: shippedVarsRaw.size,
      triangulationCoveragePct: shippedCoveragePct,
    },
    matchedTokens,
    valueDrift,
    designOnlyTokens: [],
    codeOnlyTokens: shippedOnlyTokens.slice(0, 40),
    shippedOnlyTokens: shippedOnlyTokens.slice(0, 40),
    codeConnect,
    shippedSummary: {
      schema: rt.schema || null,
      allPassed: Boolean(rt.allPassed),
      filesAudited: rt.files?.length ?? 0,
      buttonSignatures: firstCheck?.componentInventory?.buttons?.distinctSignatures ?? null,
      shippedVarsSampled: shippedVarsRaw.size,
      shippedMatchedCount: matchedTokens.length,
      shippedDriftCount: valueDrift.length,
      shippedDrift: valueDrift.map((d) => ({
        key: d.key,
        cssVar: d.cssVar,
        definedValue: d.definedValue,
        shippedValue: d.shippedValue,
      })),
      definedNotShippedCount: definedNotShipped.length,
      definedNotShipped: definedNotShipped.slice(0, 25),
    },
    ...(designMdDrift ? { designMdDrift } : {}),
  };
}

export function renderMarkdown(res) {
  const s = res.summary;
  const statusStr = String(res.triangulationStatus || "");
  const isDefinedToShipped = (statusStr.startsWith("2-vertex") || statusStr.startsWith("3-vertex")) && statusStr.includes("Defined <-> Shipped") && !statusStr.includes("Designed");
  const isTwoVertexFigma = statusStr.startsWith("2-vertex") && !isDefinedToShipped;
  const isFourVertex = statusStr.startsWith("4-vertex");
  const mdCodeSpan = (raw, inTable = false) => {
    let text = escCtl(String(raw ?? "").replace(/\r?\n+/g, " "));
    if (inTable) text = text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
    const runs = text.match(/`+/g);
    const fence = "`".repeat(runs ? Math.max(...runs.map((r) => r.length)) + 1 : 1);
    const pad = text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ") && text.trim().length > 0);
    return pad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
  };
  const lines = [
    isDefinedToShipped
      ? `# DSAF ${statusStr.startsWith("3-vertex") ? "3-Vertex" : "2-Vertex"} Token Triangulation Report (\`Defined\` <-> \`Shipped\`${res.designMdDrift ? " <-> `DESIGN.md`" : ""})`
      : isFourVertex
      ? "# DSAF 4-Vertex Figma & DESIGN.md Triangulation Report"
      : isTwoVertexFigma
      ? "# DSAF 2-Vertex Figma Triangulation Report"
      : "# DSAF 3-Vertex Figma Triangulation Report",
    "",
    `- **Status:** ${escCtl(res.triangulationStatus)}`,
    isDefinedToShipped
      ? `- **Shipped Coverage:** ${s.triangulationCoveragePct == null ? "N/A" : `${s.triangulationCoveragePct}%`} (${s.matchedCount}/${s.definedVariablesSampled} defined tokens matched in shipped DOM)${s.detectedPrefix ? ` | Prefix: ${mdCodeSpan(`--${s.detectedPrefix}-*`)}` : ""}`
      : `- **Triangulation Coverage:** ${s.triangulationCoveragePct == null ? "N/A" : `${s.triangulationCoveragePct}%`} (${s.matchedCount}/${s.figmaVariables} exact/equivalent matches)${s.detectedPrefix ? ` | Prefix: ${mdCodeSpan(`--${s.detectedPrefix}-*`)}` : ""}`,
    isDefinedToShipped
      ? `- **Value Drift:** ${s.valueDriftCount} | **Defined-Not-Shipped:** ${s.definedNotShippedCount ?? 0} | **Shipped-Only:** ${s.codeOnlyCount}`
      : `- **Value Drift:** ${s.valueDriftCount} | **Design-Only:** ${s.designOnlyCount} | **Code-Only:** ${s.codeOnlyCount}`,
    "",
  ];
  if (res.valueDrift.length > 0 && !isDefinedToShipped) {
    lines.push("## Value Drift (`Designed` vs `Defined`)", "", "| Token | Figma (`Designed`) | Code (`Defined`) |", "|---|---|---|");
    for (const d of res.valueDrift.slice(0, 40)) {
      lines.push(`| ${mdCodeSpan(d.key, true)} | ${mdCodeSpan(d.figmaValue, true)} | ${mdCodeSpan(d.definedValue, true)} |`);
    }
    lines.push("");
  }
  if (Array.isArray(res.malformedFigmaVariables) && res.malformedFigmaVariables.length > 0) {
    lines.push("## Malformed Figma Variables (Not Compared)", "");
    for (const mv of res.malformedFigmaVariables.slice(0, 40)) {
      lines.push(`- ${mdCodeSpan(mv.name)}${mv.mode ? ` (mode ${mdCodeSpan(mv.mode)})` : ""}: ${escCtl(String(mv.reason ?? "").replace(/\r?\n+/g, " "))}`);
    }
    lines.push("");
  }
  if (res.designOnlyTokens.length > 0) {
    lines.push("## Design-Only Tokens (Missing in Code)", "");
    for (const t of res.designOnlyTokens.slice(0, 20)) lines.push(`- ${mdCodeSpan(t.key)}: ${mdCodeSpan(t.figmaValue)}`);
    lines.push("");
  }
  if (res.shippedSummary?.shippedVarsSampled > 0) {
    const sh = res.shippedSummary;
    lines.push(
      "## Shipped Runtime Verification (Vertex 3)",
      "",
      `- Computed CSS Vars Sampled: ${sh.shippedVarsSampled} | Matched: ${sh.shippedMatchedCount} | Runtime Drift: ${sh.shippedDriftCount} | Defined-Not-Shipped: ${sh.definedNotShippedCount}`,
      ""
    );
    if (sh.shippedDrift.length > 0) {
      lines.push("| Token | CSS Var | Defined | Shipped |", "|---|---|---|---|");
      for (const d of sh.shippedDrift.slice(0, 30)) {
        lines.push(`| ${mdCodeSpan(d.key, true)} | ${mdCodeSpan(d.cssVar, true)} | ${mdCodeSpan(d.definedValue, true)} | ${mdCodeSpan(d.shippedValue, true)} |`);
      }
      lines.push("");
    }
  }
  if (res.codeConnect) {
    const previewList = res.codeConnect.mappedComponents.slice(0, 25).map((n) => mdCodeSpan(String(n).replace(/\r?\n+/g, " "))).join(", ");
    const extra = res.codeConnect.mappedComponentsCount > 25 ? `, ... (+${res.codeConnect.mappedComponentsCount - 25} more)` : "";
    lines.push(
      "## Code Connect Coverage",
      "",
      `- Files: ${res.codeConnect.codeConnectFiles}${res.codeConnect.batchEntriesCount ? ` (incl. ${res.codeConnect.batchEntriesCount} batch entries)` : ""} | Mapped Components: ${res.codeConnect.mappedComponentsCount} (${previewList ? previewList + extra : "none"})`,
      ""
    );
  }
  if (res.designMdDrift) {
    const dm = res.designMdDrift;
    lines.push(
      "## DESIGN.md Drift (Vertex 4)",
      "",
      `- File: ${mdCodeSpan(dm.file)} (${mdCodeSpan(dm.format)}) | Checked: ${dm.checkedCount} | Matched: ${dm.matchedCount ?? 0} | Value Mismatches: ${dm.valueMismatches.length} | Missing in Code: ${dm.missingInCode.length} | Missing in DESIGN.md: ${dm.missingInDesignMd.length}`,
      ""
    );
    if (dm.valueMismatches.length > 0) {
      lines.push("| DESIGN.md Key | DESIGN.md Value | Code/Reference Value | Drift With |", "|---|---|---|---|");
      for (const m of dm.valueMismatches.slice(0, 30)) {
        const refVal = m.definedValue ?? m.shippedValue ?? m.figmaValue ?? "";
        lines.push(`| ${mdCodeSpan(m.key, true)} | ${mdCodeSpan(m.designMdValue, true)} | ${mdCodeSpan(refVal, true)} | ${mdCodeSpan((m.mismatchWith || []).join(", "), true)} |`);
      }
      lines.push("");
    }
    if (dm.missingInCode.length > 0) {
      lines.push("### Missing in Code", "");
      for (const t of dm.missingInCode.slice(0, 25)) {
        lines.push(`- ${mdCodeSpan(t.key)}: ${mdCodeSpan(t.designMdValue)}`);
      }
      lines.push("");
    }
    if (dm.missingInDesignMd.length > 0) {
      lines.push("### Missing in DESIGN.md", "");
      for (const t of dm.missingInDesignMd.slice(0, 25)) {
        lines.push(`- ${mdCodeSpan(t.key)} (${mdCodeSpan(t.source)}): ${mdCodeSpan(t.value)}`);
      }
      lines.push("");
    }
  }
  return lines.join("\n");
}

// The self-test suite lives in audit-figma-diff-selftest.mjs and is loaded only for --self-test, so normal figma-diff runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./audit-figma-diff-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("audit-figma-diff-selftest.mjs")) throw err;
    console.error("ERROR: dsaf figma-diff --self-test needs audit-figma-diff-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    FIGMA_DIFF_MODULE_URL: import.meta.url,
    canonFsPath,
    compareDefinedToShipped,
    compareVertices,
    extractSplitCssText,
    flattenGenericTokens,
    loadDefinedTokens,
    loadFigmaVariables,
    normalizeShadowString,
    normalizeValue,
    propagateModeAffectedTokens,
    renderMarkdown,
    resolveDesignMdVertexPath,
    resolveEmbeddedLightDark,
    scanCodeConnect,
    stripPrimitivesSegment,
    valuesMatch,
  });
}

const FIGMA_DIFF_CLI_OPTIONS = {
  figma: { type: "string" },
  tokens: { type: "string" },
  prefix: { type: "string" },
  "code-connect": { type: "string" },
  runtime: { type: "string" },
  "design-md": { type: "string" },
  "auto-design-md": { type: "boolean", default: false },
  format: { type: "string" },
  json: { type: "boolean", default: false },
  out: { type: "string" },
  "self-test": { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
};
const FIGMA_DIFF_CLI_FLAGS = new Set(["-h", ...Object.keys(FIGMA_DIFF_CLI_OPTIONS).map((k) => `--${k}`)]);

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: FIGMA_DIFF_CLI_OPTIONS,
    }));
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }

  if (values.help) {
    console.log(cliUsage(
      "Usage: node skill/scripts/audit-figma-diff.mjs --tokens <tokens.json|dir|tokens-report.json> [--figma <figma-vars.json>] [--runtime <runtime.json>] [--design-md <file>] [--auto-design-md] [--prefix <str>] [--code-connect <dir>] [--json] [--format json|markdown] [--out <file>] [--self-test] [--help]"
    ));
    process.exit(0);
  }
  if (values["self-test"]) {
    // A failing assertion is rethrown outside the promise chain so it surfaces as an uncaught exception, as before.
    runSelfTest().then((code) => process.exit(code), (err) => process.nextTick(() => { throw err; }));
    return;
  }

  if (values.format !== undefined && values.json) {
    console.error(`Error: conflicting output format flags (--format=${escCtl(values.format)}, --json). Choose only one output format.`);
    process.exit(2);
  }
  const cleanFmt = String(values.format ?? "json").toLowerCase();
  if (cleanFmt !== "json" && cleanFmt !== "markdown") {
    console.error(`Error: invalid --format '${escCtl(values.format)}'. Expected json|markdown.`);
    process.exit(2);
  }
  const assertNotFlagValue = (val, flagName) => {
    const trimmed = String(val ?? "").trim();
    if (trimmed.startsWith("--") || trimmed === "-h") {
      console.error(`Error: invalid value '${escCtl(val)}' for ${flagName} (looks like a CLI flag; provide an explicit value instead).`);
      process.exit(2);
    }
  };
  for (const [k, flag] of [
    ["figma", "--figma"],
    ["tokens", "--tokens"],
    ["code-connect", "--code-connect"],
    ["runtime", "--runtime"],
    ["design-md", "--design-md"],
    ["format", "--format"],
    ["out", "--out"],
  ]) {
    if (values[k] !== undefined) assertNotFlagValue(values[k], flag);
  }
  if (!values.tokens || !values.tokens.trim()) {
    console.error("Error: non-empty --tokens is required unless --self-test is passed.");
    process.exit(2);
  }
  if (values.figma !== undefined && !values.figma.trim()) {
    console.error("Error: --figma <file> cannot be empty or whitespace-only.");
    process.exit(2);
  }
  if (values.runtime !== undefined && !values.runtime.trim()) {
    console.error("Error: --runtime <file> cannot be empty or whitespace-only.");
    process.exit(2);
  }
  if (values["design-md"] !== undefined && !values["design-md"].trim()) {
    console.error("Error: --design-md <file> cannot be empty or whitespace-only.");
    process.exit(2);
  }
  if (values["code-connect"] !== undefined && !values["code-connect"].trim()) {
    console.error("Error: --code-connect <dir> cannot be empty or whitespace-only.");
    process.exit(2);
  }
  if (values.prefix !== undefined) {
    const trimmedPrefix = values.prefix.trim();
    if (!trimmedPrefix) {
      console.error("Error: --prefix <str> cannot be empty or whitespace-only.");
      process.exit(2);
    }
    const flagHead = trimmedPrefix.split("=")[0];
    if (FIGMA_DIFF_CLI_FLAGS.has(flagHead) || trimmedPrefix === "--" || trimmedPrefix === "-h") {
      console.error(`Error: invalid value '${escCtl(values.prefix)}' for --prefix (looks like a CLI flag; provide an explicit value instead).`);
      process.exit(2);
    }
  }
  if (!values.figma && !values.runtime) {
    console.error("Error: --tokens together with --figma or --runtime is required unless --self-test is passed.");
    process.exit(2);
  }
  if (!existsSync(resolve(values.tokens))) {
    console.error(`Error: Tokens target not found: ${escCtl(resolve(values.tokens))}`);
    process.exit(2);
  }
  if (values.figma) {
    let fLst;
    try {
      fLst = lstatSync(resolve(values.figma));
    } catch {
      console.error(`Error: Figma variables file not found: ${escCtl(resolve(values.figma))}`);
      process.exit(2);
    }
    if (fLst.isSymbolicLink() || !fLst.isFile()) {
      console.error(`Error: Refusing symlink or non-regular Figma variables file: ${escCtl(resolve(values.figma))}`);
      process.exit(2);
    }
    if (fLst.size > 10_000_000) {
      console.error(`Error: Figma variables file exceeds 10 MB limit (${fLst.size} bytes): ${escCtl(resolve(values.figma))}`);
      process.exit(2);
    }
  }
  if (values.runtime) {
    let rLst;
    try {
      rLst = lstatSync(resolve(values.runtime));
    } catch {
      console.error(`Error: Runtime audit file not found: ${escCtl(resolve(values.runtime))}`);
      process.exit(2);
    }
    if (rLst.isSymbolicLink() || !rLst.isFile()) {
      console.error(`Error: Refusing symlink or non-regular Runtime audit file: ${escCtl(resolve(values.runtime))}`);
      process.exit(2);
    }
    if (rLst.size > 10_000_000) {
      console.error(`Error: Runtime audit file exceeds 10 MB limit (${rLst.size} bytes): ${escCtl(resolve(values.runtime))}`);
      process.exit(2);
    }
  }
  if (values["design-md"] !== undefined) {
    try {
      resolveDesignMdVertexPath(values.tokens, values["design-md"], false);
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(2);
    }
  }
  if (values["code-connect"]) {
    try {
      const ccAbs = resolve(values["code-connect"]);
      const tokRoot = resolveTokensProjectRoot(values.tokens, ccAbs);
      assertContainedTargetPath(ccAbs, "Code Connect", {
        allowFile: false,
        extraAllowedRoots: tokRoot ? [tokRoot] : [],
      });
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(2);
    }
  }
  let outRootDirs = null;
  if (values.out !== undefined) {
    try {
      const tokensAbs = resolve(values.tokens);
      const tokensDir = statSync(tokensAbs).isDirectory() ? tokensAbs : dirname(tokensAbs);
      const primaryOutRoot = findGitRoot(tokensDir) || tokensDir;
      outRootDirs = [...new Set([primaryOutRoot, process.cwd(), findGitRoot(process.cwd())].filter(Boolean))];
      assertWritableOutputFile(values.out, "--out", { rootDirs: outRootDirs });
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(2);
    }
  }

  try {
    const res = values.figma
      ? compareVertices({
          figmaPath: values.figma,
          tokensArg: values.tokens,
          codeConnectDir: values["code-connect"] || null,
          runtimePath: values.runtime || null,
          prefix: values.prefix || null,
          designMdPath: values["design-md"] || null,
          autoDesignMd: Boolean(values["auto-design-md"]),
        })
      : compareDefinedToShipped({
          tokensArg: values.tokens,
          runtimePath: values.runtime,
          codeConnectDir: values["code-connect"] || null,
          prefix: values.prefix || null,
          designMdPath: values["design-md"] || null,
          autoDesignMd: Boolean(values["auto-design-md"]),
        });
    const fmt = values.json ? "json" : cleanFmt;
    const output = fmt === "markdown" ? renderMarkdown(res) + "\n" : JSON.stringify(res, null, 2) + "\n";
    if (values.out) {
      writeValidatedOutputFile(values.out, output, { label: "--out", rootDirs: outRootDirs });
    }
    process.stdout.write(output);
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(errorExitCode(err));
  }
}

if (isDirectCliEntry(import.meta.url)) main();
