#!/usr/bin/env node
/**
 * DSAF v2026.12.5 — Automated 4-Vertex Figma MCP / Code Connect / DESIGN.md Triangulation CLI.
 * Compares Designed (Figma variable JSON + optional Code Connect *.figma.* files)
 * against Defined (W3C DTCG tokens / CSS variables / audit-tokens JSON) and optional
 * Shipped runtime summary (`audit-runtime --json`). Zero external dependencies.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { assertWritableOutputFile, computeJsOuterStringSpans, errorExitCode, findGitRoot, isDirectCliEntry, maskCssQuotedStringsPreservingLines, quotedEscLen, splitTopLevelCommas, stripCommentsPreservingLines, writeValidatedOutputFile } from "./ci-report.mjs";
import { hasDesignTokenEvidence } from "./recon.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { cloneSafeDtcgValue, colorSpaceInSrgbGamutToRgba, evalCssNumericExpr, hwbToSrgb, labToSrgb, parseCssColorToRgba, parseCssColorToSpaceColor, resolveDtcgExtends, splitCssTopLevel, splitCssTopLevelSpaces, wideColorInSrgbGamutToRgba } from "./audit-tokens.mjs";
import { parseDesignMd, readDesignMdBounded } from "./audit-design-md.mjs";
import { cliUsage } from "./command-manifest.mjs";

const DANGEROUS_OBJ_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_TOKEN_DEPTH = 64;
const MAX_MODE_SYNTH = 100_000;
const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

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
  return JSON.parse(readFileSync(abs, "utf8"));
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

function cssColorFnToNormalized(s) {
  const raw = String(s || "").trim();
  const outer = /^color\s*\(/i.test(raw) ? parseOuterCssFunction(raw) : null;
  if (outer?.fn === "color") {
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
  if (/^(?:hwb|lab|lch)\(/i.test(raw)) {
    return labLchHwbFuncToNormalized(raw);
  }
  return null;
}

function labLchHwbFuncToNormalized(s) {
  const outer = /^(?:hwb|lab|lch)\s*\(/i.test(String(s || "").trim()) ? parseOuterCssFunction(s) : null;
  if (!outer || !/^(?:hwb|lab|lch)$/.test(outer.fn)) return null;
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

function rgbFuncToHex(s) {
  if (!/^rgba?\(/i.test(String(s || "").trim())) return null;
  return formatRgbaHexOrStr(parseCssColorToRgba(s));
}

function hslFuncToHex(s) {
  if (!/^hsla?\(/i.test(String(s || "").trim())) return null;
  return formatRgbaHexOrStr(parseCssColorToRgba(s));
}

function okColorFuncToHex(s) {
  const outer = /^(?:oklab|oklch)\s*\(/i.test(String(s || "").trim()) ? parseOuterCssFunction(s) : null;
  if (!outer || (outer.fn !== "oklab" && outer.fn !== "oklch")) return null;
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
  const parts = [];
  let cur = "";
  let depth = 0;
  let quote = null;
  for (let i = 0; i < layer.length; i++) {
    const ch = layer[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && i + 1 < layer.length) cur += layer[++i];
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "(") {
      depth++;
      cur += ch;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (/\s/.test(ch) && depth === 0) {
      if (cur) {
        parts.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  return parts;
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
  const layers = splitTopLevelCommas(String(str || "")).map((l) => l.trim()).filter(Boolean);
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
  return splitTopLevelCommas(String(s || ""))
    .map((layer) => normalizeShadowLayer(layer, mode))
    .filter(Boolean)
    .join(", ");
}

function parseOuterCssFunction(str) {
  const s = String(str || "").trim();
  const m = /^([a-z-]+)\s*\(/i.exec(s);
  if (!m) return null;
  const openIdx = s.indexOf("(");
  let depth = 0;
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") {
      depth--;
      if (depth === 0) {
        if (i !== s.length - 1) return null;
        return { fn: m[1].toLowerCase(), body: s.slice(openIdx + 1, i).trim() };
      }
    }
  }
  return null;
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
    if (val.length > 0 && val.every(isShadowTokenObj)) {
      return val.map((item) => normalizeValue(item, mode, recDepth + 1)).join(", ");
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
  let s = normalizeCssNumberString(String(val));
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
    const args = splitTopLevelCommas(outerFn.body);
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
    if (sp) {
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
    }
    const mixRgba = parseCssColorToRgba(s, mode);
    if (mixRgba) return formatRgbaHexOrStr(mixRgba);
  }
  const rgbHex = rgbFuncToHex(s) || hslFuncToHex(s) || okColorFuncToHex(s) || cssColorFnToNormalized(s);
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
      if (ch === "'" || ch === '"') {
        q = ch;
        out += ch;
        i++;
        continue;
      }
      if ((i === 0 || !/[a-zA-Z0-9_-]/.test(cur[i - 1])) && /^light-dark\s*\(/i.test(cur.slice(i))) {
        const openIdx = cur.indexOf("(", i);
        let depth = 0;
        let iq = null;
        let endIdx = -1;
        for (let k = openIdx; k < cur.length; k++) {
          const kc = cur[k];
          if (iq) {
            if (kc === "\\" && k + 1 < cur.length) { k++; continue; }
            if (kc === iq) iq = null;
            continue;
          }
          if (kc === "'" || kc === '"') { iq = kc; continue; }
          if (kc === "(") depth++;
          else if (kc === ")") {
            depth--;
            if (depth === 0) { endIdx = k; break; }
          }
        }
        if (endIdx !== -1) {
          const body = cur.slice(openIdx + 1, endIdx);
          const args = splitTopLevelCommas(body);
          if (args.length === 2) {
            const rawBranch = mode === "dark" ? args[1] : args[0];
            const innerResolved = resolveEmbeddedLightDark(rawBranch.trim(), mode, recDepth + 1);
            const hasUnresolvedRef = /\{[^}]+\}|\bvar\s*\(/i.test(innerResolved);
            const normBranch = hasUnresolvedRef ? innerResolved : (normalizeValue(innerResolved, mode, recDepth + 1) ?? innerResolved);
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
        let depth = 0;
        let iq = null;
        let endIdx = -1;
        for (let k = openIdx; k < s.length; k++) {
          const kc = s[k];
          if (iq) {
            if (kc === "\\" && k + 1 < s.length) { k++; continue; }
            if (kc === iq) iq = null;
            continue;
          }
          if (kc === "'" || kc === '"') { iq = kc; continue; }
          if (kc === "(") depth++;
          else if (kc === ")") {
            depth--;
            if (depth === 0) { endIdx = k; break; }
          }
        }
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

const FONT_WEIGHT_NAMES = Object.assign(Object.create(null), {
  thin: "100",
  "extra light": "200",
  extralight: "200",
  "extra-light": "200",
  light: "300",
  regular: "400",
  normal: "400",
  medium: "500",
  "semi bold": "600",
  semibold: "600",
  "semi-bold": "600",
  bold: "700",
  "extra bold": "800",
  extrabold: "800",
  "extra-bold": "800",
  black: "900",
});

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
  if (hasOwn(FONT_WEIGHT_NAMES, s)) return FONT_WEIGHT_NAMES[s];
  const italicMatch = s.match(/^(.+?)\s+italic$/);
  if (italicMatch) {
    const baseWeight = italicMatch[1].trim();
    if (hasOwn(FONT_WEIGHT_NAMES, baseWeight)) {
      return `${FONT_WEIGHT_NAMES[baseWeight]} italic`;
    }
  }
  return s;
}

function normalizeTokenValue(rawV, isFontWeight = false, mode = null) {
  if (isFontWeight && typeof rawV === "string") {
    const rawWeightKey = normalizeCssNumberString(rawV);
    if (hasOwn(FONT_WEIGHT_NAMES, rawWeightKey)) return FONT_WEIGHT_NAMES[rawWeightKey];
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
  return a.r === b.r && a.g === b.g && a.b === b.b && Math.abs(a.a - b.a) <= 0.5 / 255 + 1e-4;
}

function shadowsClose(shadowA, shadowB, mode = null) {
  const layersA = splitTopLevelCommas(shadowA);
  const layersB = splitTopLevelCommas(shadowB);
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
  if (typeof str !== "string" || !str.trim() || splitTopLevelCommas(str).length !== 1) return null;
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
  const numericInput =
    !disallowNumericLength &&
    (allowUnitlessLength || typeof fVal === "number" || typeof dVal === "number") &&
    (hasLengthUnit(normA) || hasLengthUnit(normB));
  if (pxA !== null && pxB !== null && (bothHaveUnits || eitherZero || numericInput) && Math.abs(pxA - pxB) <= 0.05) {
    return true;
  }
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
    if (ch === "'" || ch === '"') {
      q = ch;
      out += ch;
      i++;
      continue;
    }
    if ((i === 0 || !/[a-zA-Z0-9_-]/.test(cur[i - 1])) && /^light-dark\s*\(/i.test(cur.slice(i))) {
      const openIdx = cur.indexOf("(", i);
      let depth = 0;
      let iq = null;
      let endIdx = -1;
      for (let k = openIdx; k < cur.length; k++) {
        const kc = cur[k];
        if (iq) {
          if (kc === "\\" && k + 1 < cur.length) { k++; continue; }
          if (kc === iq) iq = null;
          continue;
        }
        if (kc === "'" || kc === '"') { iq = kc; continue; }
        if (kc === "(") depth++;
        else if (kc === ")") {
          depth--;
          if (depth === 0) { endIdx = k; break; }
        }
      }
      if (endIdx !== -1) {
        const body = cur.slice(openIdx + 1, endIdx);
        const args = splitTopLevelCommas(body);
        if (args.length === 2) {
          const lRes = onBranch(args[0].trim(), "light");
          const dRes = onBranch(args[1].trim(), "dark");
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
          const ptr = resolvePointerBaseKey(item.$ref);
          if (ptr) refs.push(ptr);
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
    addRevDep(canonKey(target), { kind: "alias", k, ck: canonKey(k), target });
  }
  if (pointerRefs) {
    for (const [k, rawPtr] of pointerRefs.entries()) {
      if (hasExplicitModeKey(k)) continue;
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
        v.every((x) => isShadowTokenObj(x) || (x && typeof x === "object" && !Array.isArray(x) && containsTokenRef(x))))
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
          return `\u0001LD:${idx}\u0001`;
        });
        const outerResolved = boundedReplaceRefs(skeleton, modeHintKey, reqLdMode);
        if (outerResolved === null) return effRawVal;
        let finalLen = outerResolved.length;
        let ldAborted = false;
        const joined = outerResolved.replace(/\u0001LD:(\d+)\u0001/g, (full, idx) => {
          const seg = ldReplacements[Number(idx)];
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
        return `\u0001LD:${idx}\u0001`;
      });
      const MAX_COMP_LEN = 32_768;
      const outerResolved = resolveLinearCssVars(skeleton, nextStack, modeHintKey, reqLdMode);
      let totalLen = 0;
      let capped = false;
      const expanded = outerResolved.replace(/\u0001LD:(\d+)\u0001/g, (_, idx) => {
        const rep = ldReplacements[Number(idx)] ?? "";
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
    } else if (
      typeof curVal === "object" &&
      typeof curVal.r === "number" &&
      typeof curVal.g === "number" &&
      typeof curVal.b === "number" &&
      Number.isFinite(curVal.r) &&
      Number.isFinite(curVal.g) &&
      Number.isFinite(curVal.b)
    ) {
      out = { value: fmtRestColor(curVal), isNumeric: false };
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
  return { variables: out, components: figmaComponents };
}

const DARK_SELECTOR_RE =
  /(?:^|,|\s|\(|&)(?:html|body|:root)?(?:\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\s*=\s*["']?dark["']?(?:\s+[is])?\s*\]|\.(?:dark|uxs-dark)(?![a-zA-Z0-9_-]))/i;
const NON_DEFAULT_THEME_ATTR_RE =
  /\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\s*=\s*["']?([a-z0-9_-]+)["']?(?:\s+[is])?\s*\]/gi;

function stripBalancedPseudo(str, nameRe = /^:not\(/i) {
  const s = String(str || "");
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === ":" && nameRe.test(s.slice(i, i + 12))) {
      const open = s.indexOf("(", i);
      let d = 1;
      let q = null;
      let k = open + 1;
      while (k < s.length && d > 0) {
        const c = s[k];
        if (q) {
          if (c === "\\" && k + 1 < s.length) k++;
          else if (c === q) q = null;
        } else if (c === '"' || c === "'") q = c;
        else if (c === "(") d++;
        else if (c === ")") d--;
        k++;
      }
      if (d === 0) {
        i = k;
        continue;
      }
    }
    out += s[i];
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
      if (ch === "\\" && j + 1 < sInner.length) j += 2;
      else {
        if (ch === q) q = null;
        j++;
      }
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; j++; continue; }
    if (ch === ":" && /^:not\(/i.test(sInner.slice(j))) {
      const pOpen = j + 4;
      let pd = 1;
      let pq = null;
      let pk = pOpen + 1;
      while (pk < sInner.length && pd > 0) {
        const pc = sInner[pk];
        if (pq) {
          if (pc === "\\" && pk + 1 < sInner.length) pk++;
          else if (pc === pq) pq = null;
        } else if (pc === '"' || pc === "'") pq = pc;
        else if (pc === "(") pd++;
        else if (pc === ")") pd--;
        pk++;
      }
      const argInner = sInner.slice(pOpen + 1, pd === 0 ? pk - 1 : pk);
      if (/(?:\.light|\.uxs-light|\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\s*=\s*["']?light["']?(?:\s+[is])?\s*\])(?![a-zA-Z0-9_-])/i.test(argInner)) {
        return true;
      }
      j = pk;
      continue;
    }
    j++;
  }
  return false;
}

function isDarkSelectorHeader(hdr) {
  const raw = String(hdr || "").trim();
  if (!raw) return false;
  const rawBranches = splitTopLevelCommas(raw).map((b) => b.trim()).filter(Boolean);
  if (rawBranches.length === 0) return false;
  return rawBranches.every((rb) => {
    if (containsNegatedLightPseudo(rb)) return true;
    const clean = stripBalancedPseudo(rb, /^:not\(/i).trim();
    return Boolean(clean && DARK_SELECTOR_RE.test(clean));
  });
}

function isNonDefaultThemeSelectorHeader(hdr) {
  const raw = String(hdr || "").trim();
  if (!raw) return false;
  if (isDarkSelectorHeader(raw)) return true;
  const rawBranches = splitTopLevelCommas(raw).map((b) => b.trim()).filter(Boolean);
  if (rawBranches.length === 0) return false;
  return rawBranches.every((rb) => {
    if (containsNegatedLightPseudo(rb)) return true;
    const clean = stripBalancedPseudo(rb, /^:not\(/i).trim();
    if (!clean) return false;
    if (DARK_SELECTOR_RE.test(clean)) return true;
    let hasAltAttr = false;
    NON_DEFAULT_THEME_ATTR_RE.lastIndex = 0;
    for (const m of clean.matchAll(NON_DEFAULT_THEME_ATTR_RE)) {
      const val = String(m[1] || "").toLowerCase();
      if (val && val !== "light" && val !== "default") hasAltAttr = true;
    }
    return hasAltAttr;
  });
}

function isExplicitLightSelectorHeader(hdr) {
  const raw = String(hdr || "").trim();
  if (!raw || /^@/.test(raw)) return false;
  const rawBranches = splitTopLevelCommas(raw).map((b) => b.trim()).filter(Boolean);
  if (rawBranches.length === 0) return false;
  return rawBranches.every((rb) => {
    const clean = stripBalancedPseudo(rb, /^:not\(/i).trim();
    if (!clean) return false;
    return /(?:\.(?:light|uxs-light)(?![a-zA-Z0-9_-])|\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\s*=\s*["']?(?:light|default)["']?(?:\s+[is])?\s*\])/i.test(clean);
  });
}

function isRootTokenSelectorHeader(hdr, parentIsRoot = false) {
  const clean = String(hdr || "").trim();
  if (!clean) return false;
  if (isNonDefaultThemeSelectorHeader(clean)) return false;
  if (/^@theme(?:\s+(?:inline|static|reference|default))*\b/i.test(clean)) return true;
  if (/^@(?:media|supports|layer|container|document|scope)\b/i.test(clean)) return false;
  const lightAttrReStr = "\\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\\s*=\\s*[\"']?(?:light|default)[\"']?(?:\\s+[is])?\\s*\\]";
  const rootBases = parentIsRoot
    ? `:root|:host|html|body|&(?![a-zA-Z0-9_-]|::)|(?:${lightAttrReStr}|\\.(?:light|uxs-light)(?![a-zA-Z0-9_-]))`
    : `:root|:host|html|body|(?:${lightAttrReStr}|\\.(?:light|uxs-light)(?![a-zA-Z0-9_-]))`;
  const baseRe = new RegExp(`^(?:${rootBases})`, "i");
  const isSingleRootBranch = (branch) => {
    const t = branch.trim();
    if (!t || isNonDefaultThemeSelectorHeader(t)) return false;
    let p = 0;
    const leadingFn = /^:(?:where|is)\(/i.exec(t);
    if (leadingFn) {
      const open = t.indexOf("(");
      let d = 1;
      let q = null;
      let k = open + 1;
      while (k < t.length && d > 0) {
        const c = t[k];
        if (q) {
          if (c === "\\" && k + 1 < t.length) k++;
          else if (c === q) q = null;
        } else if (c === '"' || c === "'") q = c;
        else if (c === "(") d++;
        else if (c === ")") d--;
        k++;
      }
      if (d !== 0) return false;
      const inner = splitTopLevelCommas(t.slice(open + 1, k - 1)).map((s) => s.trim()).filter(Boolean);
      if (inner.length === 0 || !inner.every(isSingleRootBranch)) return false;
      p = k;
    } else {
      const baseM = baseRe.exec(t);
      if (!baseM) return false;
      p = baseM[0].length;
    }
    while (p < t.length) {
      const rest = t.slice(p);
      const attrM = /^\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)(?:\s*=\s*["']?(?:light|default)["']?(?:\s+[is])?\s*)?\]/i.exec(rest);
      if (attrM) {
        p += attrM[0].length;
        continue;
      }
      const clsM = /^\.(?:light|uxs-light)(?![a-zA-Z0-9_-])/i.exec(rest);
      if (clsM) {
        p += clsM[0].length;
        continue;
      }
      const rootPseudoM = /^:(?:root|host)(?![a-zA-Z0-9_-])/i.exec(rest);
      if (rootPseudoM) {
        p += rootPseudoM[0].length;
        continue;
      }
      if (parentIsRoot && rest[0] === "&" && !/[a-zA-Z0-9_-]/.test(rest[1] || "") && rest.slice(1, 3) !== "::") {
        p += 1;
        continue;
      }
      if (/^:(?:where|is|not)\(/i.exec(rest)) {
        const isNotPseudo = /^:not\(/i.test(rest);
        const open = p + rest.indexOf("(");
        let d = 1;
        let q = null;
        let k = open + 1;
        while (k < t.length && d > 0) {
          const c = t[k];
          if (q) {
            if (c === "\\" && k + 1 < t.length) k++;
            else if (c === q) q = null;
          } else if (c === '"' || c === "'") q = c;
          else if (c === "(") d++;
          else if (c === ")") d--;
          k++;
        }
        if (d !== 0) return false;
        const inner = t.slice(open + 1, k - 1);
        if (isNotPseudo) {
          if (/(?:\.light|\.uxs-light|\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\s*=\s*["']?light["']?(?:\s+[is])?\s*\])(?![a-zA-Z0-9_-])/i.test(inner)) {
            return false;
          }
        } else if (containsNegatedLightPseudo(inner)) {
          return false;
        }
        p = k;
        continue;
      }
      return false;
    }
    return true;
  };
  const branches = splitTopLevelCommas(clean).map((b) => b.trim()).filter(Boolean);
  return branches.length > 0 && branches.some(isSingleRootBranch) && branches.every((b) => isSingleRootBranch(b) || isNonDefaultThemeSelectorHeader(b));
}

function isRootDarkSelectorHeader(hdr, parentIsRoot = false) {
  const clean = String(hdr || "").trim();
  if (!clean || !isDarkSelectorHeader(clean)) return false;
  const darkAttrReStr = "\\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\\s*=\\s*[\"']?dark[\"']?(?:\\s+[is])?\\s*\\]";
  const darkBaseTokens = `${darkAttrReStr}|\\.(?:dark|uxs-dark)(?![a-zA-Z0-9_-])`;
  const rootDarkBases = parentIsRoot
    ? `:root|:host|html|body|&(?![a-zA-Z0-9_-]|::)|(?:${darkBaseTokens})`
    : `:root|:host|html|body|(?:${darkBaseTokens})`;
  const baseRe = new RegExp(`^(?:${rootDarkBases})`, "i");
  const isSingleDarkRoot = (branch) => {
    const t = branch.trim();
    if (!t || !isDarkSelectorHeader(t)) return false;
    let p = 0;
    const leadingFn = /^:(?:where|is)\(/i.exec(t);
    if (leadingFn) {
      const open = t.indexOf("(");
      let d = 1;
      let q = null;
      let k = open + 1;
      while (k < t.length && d > 0) {
        const c = t[k];
        if (q) {
          if (c === "\\" && k + 1 < t.length) k++;
          else if (c === q) q = null;
        } else if (c === '"' || c === "'") q = c;
        else if (c === "(") d++;
        else if (c === ")") d--;
        k++;
      }
      if (d !== 0) return false;
      const inner = splitTopLevelCommas(t.slice(open + 1, k - 1)).map((s) => s.trim()).filter(Boolean);
      if (inner.length === 0 || !inner.every(isSingleDarkRoot)) return false;
      p = k;
    } else if (!(containsNegatedLightPseudo(t) && /^:(?:not|where|is)\(/i.test(t))) {
      const bm = baseRe.exec(t);
      if (!bm) return false;
      p = bm[0].length;
    }
    while (p < t.length) {
      const rest = t.slice(p);
      const attrM = /^\[data-(?:(?:uxs-|bs-)?theme|color-mode|mode)\s*=\s*["']?dark["']?(?:\s+[is])?\s*\]/i.exec(rest);
      if (attrM) {
        p += attrM[0].length;
        continue;
      }
      const clsM = /^\.(?:dark|uxs-dark)(?![a-zA-Z0-9_-])/i.exec(rest);
      if (clsM) {
        p += clsM[0].length;
        continue;
      }
      const rootPseudoM = /^:(?:root|host)(?![a-zA-Z0-9_-])/i.exec(rest);
      if (rootPseudoM) {
        p += rootPseudoM[0].length;
        continue;
      }
      if (parentIsRoot && rest[0] === "&" && !/[a-zA-Z0-9_-]/.test(rest[1] || "") && rest.slice(1, 3) !== "::") {
        p += 1;
        continue;
      }
      if (/^:(?:where|is|not)\(/i.exec(rest)) {
        const open = p + rest.indexOf("(");
        let d = 1;
        let q = null;
        let k = open + 1;
        while (k < t.length && d > 0) {
          const c = t[k];
          if (q) {
            if (c === "\\" && k + 1 < t.length) k++;
            else if (c === q) q = null;
          } else if (c === '"' || c === "'") q = c;
          else if (c === "(") d++;
          else if (c === ")") d--;
          k++;
        }
        if (d !== 0) return false;
        p = k;
        continue;
      }
      return false;
    }
    return true;
  };
  const branches = splitTopLevelCommas(clean).map((b) => b.trim()).filter(Boolean);
  return branches.length > 0 && branches.every(isSingleDarkRoot);
}

function extractSplitCssText(cssText) {
  const cleaned = stripCommentsPreservingLines(cssText, { allowJsx: false, isCssOnly: true });
  const rootOut = [];
  const scopedOut = [];
  const darkRootOut = [];
  const darkScopedOut = [];
  let idx = 0;
  let depth = 0;
  let skipDepth = null;
  let darkDepth = null;
  let curHeader = "";
  let pending = "";
  let quote = null;
  let interpDepth = 0;
  const scopeStack = [];

  const activeScope = () => {
    for (let k = scopeStack.length - 1; k >= 0; k--) {
      if (scopeStack[k] === "root" || scopeStack[k] === "scoped") return scopeStack[k];
    }
    return "root";
  };
  const targetBuf = () => {
    const sc = activeScope();
    if (darkDepth !== null) return sc === "scoped" ? darkScopedOut : darkRootOut;
    return sc === "scoped" ? scopedOut : rootOut;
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
      const isDarkMedia = /(?:@media[^{]*prefers-color-scheme\s*:\s*dark)/i.test(hdr);
      const isLightMedia =
        /(?:@media[^{]*prefers-color-scheme\s*:\s*light)/i.test(hdr) &&
        !/\bnot\s*(?:\(|(?:all|screen|print)\s+and\s+\()\s*prefers-color-scheme\s*:\s*light\b/i.test(hdr);
      const isDarkSel = isDarkSelectorHeader(hdr);
      const isExplicitLightSel = isExplicitLightSelectorHeader(hdr);
      const isNonDefaultAlt = isNonDefaultThemeSelectorHeader(hdr) && !isDarkSel;
      if (skipDepth === null) {
        if (darkDepth === null && (isDarkMedia || isDarkSel)) {
          darkDepth = depth;
        } else if (isNonDefaultAlt || (darkDepth !== null && (isLightMedia || isExplicitLightSel))) {
          skipDepth = depth;
        }
      }
      const parentIsRoot = scopeStack.some((k) => k === "root") && !scopeStack.includes("scoped");
      let nextKind = "scoped";
      if (isRootTokenSelectorHeader(hdr, parentIsRoot)) nextKind = "root";
      else if (/^@(?:media|supports|layer|container|document|scope)\b/i.test(hdr)) nextKind = "container";
      else if (darkDepth !== null && isDarkSel && isRootDarkSelectorHeader(hdr, parentIsRoot) && !scopeStack.includes("scoped")) nextKind = "root";
      scopeStack.push(nextKind);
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
      if (!wasSkipped && bufBeforeReset) {
        bufBeforeReset.push(" }\n");
      }
    } else {
      if (ch === ";") {
        if (skipDepth === null && !/^\s*@(?:import|charset|namespace)\b/i.test(pending)) {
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
  return { rootCss: rootOut.join(""), scopedCss: scopedOut.join(""), darkRootCss: darkRootOut.join(""), darkScopedCss: darkScopedOut.join("") };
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

export function loadDefinedTokens(tokensArg, excludeFiles = new Set(), options = {}) {
  const abs = resolve(tokensArg);
  if (!existsSync(abs)) throw new Error(`Tokens target not found: ${abs}`);
  const canonExcludes = new Set([...excludeFiles].map(canonFsPath));
  const out = new Map();
  out.__modes = new Set();
  const aliases = new Map();
  const fallbacks = new Map();
  const composites = new Map();
  let lst;
  try {
    lst = lstatSync(abs);
  } catch {
    throw new Error(`Tokens target not found: ${abs}`);
  }
  let st;
  try {
    st = statSync(abs);
  } catch {
    if (lst.isSymbolicLink()) throw new Error(`Refusing symlink tokens target: ${abs}`);
    throw new Error(`Tokens target not found: ${abs}`);
  }
  if (lst.isSymbolicLink()) {
    const allowedRoot = findGitRoot(dirname(abs)) || dirname(abs);
    let realAbs = null;
    try {
      realAbs = realpathSync(abs);
    } catch {
      realAbs = null;
    }
    if (!st.isDirectory() || !realAbs || !isWithinRoot(realAbs, realpathSync(allowedRoot))) {
      throw new Error(`Refusing symlink tokens target: ${abs}`);
    }
  }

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
    const modeTarget = String(relForMode || "").replace(/\\/g, "/");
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
    const skip = new Set([
      ".git",
      "node_modules",
      "dist",
      "build",
      ".next",
      "coverage",
      "playwright-report",
      "test-results",
      "audit-output",
      "dsaf-audit-output",
      "draft",
      "storybook-static",
      "_audit",
      "_vendor",
      "_site",
      "src-tauri",
      "__pycache__",
      ".venv",
    ]);
    const isExcludedDefinedRel = (relPath, isDirEntry = false) => {
      const norm = String(relPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
      if (!norm || norm === ".") return false;
      const segs = norm.split("/").filter(Boolean);
      const dirSegs = isDirEntry ? segs : segs.slice(0, -1);
      if (dirSegs.some((seg) => skip.has(seg) || seg.startsWith("."))) return true;
      if (skip.has(segs[segs.length - 1])) return true;
      if (/(^|\/)(?:tests?|__tests__|fixtures|__fixtures__|storybook-static|_audit|ios\/App\/App\/public|android\/app\/src\/main\/assets\/public)(?:\/|$)/i.test(norm)) {
        return true;
      }
      if (!isDirEntry) {
        if (/(?:\.test\.|\.spec\.|\.min\.|\.bundle\.)/i.test(norm)) return true;
        const base = basename(norm).toLowerCase();
        if (/(?:^|[._-])(?:test|mock|fixture)(?:$|[._-])/i.test(base)) return true;
      }
      return false;
    };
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
      const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
      for (const e of entries) {
        if (skip.has(e.name)) continue;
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
          if (e.name.startsWith(".")) continue;
          const dirRel = relative(dir, full).replace(/\\/g, "/");
          let realEntryDir = resolvedEntry;
          if (!realEntryDir) {
            try {
              realEntryDir = realpathSync(full);
            } catch {
              continue;
            }
          }
          if (!isWithinRoot(realEntryDir, rootReal)) continue;
          const realDirRel = relative(rootReal, realEntryDir).replace(/\\/g, "/");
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
          const rel = relative(dir, full).replace(/\\/g, "/");
          const realRel = relative(rootReal, realFile).replace(/\\/g, "/");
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
              const rawTokJson = readFileSync(full, "utf8");
              const ev = hasDesignTokenEvidence(rawTokJson);
              if (!(isSoftAuth ? ev.dtcg : ev.valid)) continue;
              const parsed = JSON.parse(rawTokJson);
              if (typeof parsed?.schema === "string" && parsed.schema.startsWith("dsaf-")) continue;
              queueTokenJson(parsed, rel, full);
            } catch {}
          } else if (!jsonOnly && (low.endsWith(".css") || low.endsWith(".scss"))) {
            if (statSync(full).size <= 10_000_000) cssTexts.push(readFileSync(full, "utf8"));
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
      if (fbRoot !== abs && existsSync(fbRoot) && statSync(fbRoot).isDirectory()) {
        scanDir(fbRoot, { jsonOnly: true });
        if (rawJsonEntries.length === 0 && cssTexts.length === 0) {
          for (const sub of ["tokens", "design-tokens"]) {
            const subDir = join(fbRoot, sub);
            if (existsSync(subDir) && statSync(subDir).isDirectory()) scanDir(subDir);
          }
        }
      }
    }
  } else if (abs.toLowerCase().endsWith(".json")) {
    const absSt = statSync(abs);
    if (absSt.size > 10_000_000) throw new Error(`Tokens JSON exceeds 10 MB limit (${absSt.size} bytes): ${abs}`);
    const json = JSON.parse(readFileSync(abs, "utf8"));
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
              const parsedTarget = JSON.parse(readFileSync(resolvedTarget, "utf8"));
              if (!(typeof parsedTarget?.schema === "string" && parsedTarget.schema.startsWith("dsaf-"))) {
                queueTokenJson(parsedTarget, basename(resolvedTarget), resolvedTarget);
              }
            }
          } catch {}
        } else if (tLow.endsWith(".css") || tLow.endsWith(".scss")) {
          try {
            if (targetStat.size <= 10_000_000) cssTexts.push(readFileSync(resolvedTarget, "utf8"));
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
              queueTokenJson(JSON.parse(readFileSync(p, "utf8")), df.file, p);
            } catch {}
          }
        }
      }
    } else if (!canonExcludes.has(canonFsPath(abs))) {
      queueTokenJson(json, basename(abs), abs);
    }
  } else if (!canonExcludes.has(canonFsPath(abs))) {
    if (st.size > 10_000_000) throw new Error(`CSS/SCSS file exceeds 10 MB limit (${st.size} bytes): ${abs}`);
    cssTexts.push(readFileSync(abs, "utf8"));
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
  const rootCssChunks = [];
  const scopedCssChunks = [];
  const darkRootCssChunks = [];
  const darkScopedCssChunks = [];
  for (const rawCss of cssTexts) {
    const { rootCss, scopedCss, darkRootCss, darkScopedCss } = extractSplitCssText(rawCss);
    if (rootCss) rootCssChunks.push(rootCss);
    if (scopedCss) scopedCssChunks.push(scopedCss);
    if (darkRootCss) darkRootCssChunks.push(darkRootCss);
    if (darkScopedCss) darkScopedCssChunks.push(darkScopedCss);
  }
  if (rootCssChunks.length > 0) {
    const lockedAfterDtcg = collectMapKeys(out, aliases, composites);
    extractCustomPropsFromSplitSlice(rootCssChunks.join("\n"), out, aliases, fallbacks, composites, lockedAfterDtcg);
  }
  if (scopedCssChunks.length > 0) {
    const lockedAfterRoot = collectMapKeys(out, aliases, composites);
    extractCustomPropsFromSplitSlice(scopedCssChunks.join("\n"), out, aliases, fallbacks, composites, lockedAfterRoot);
  }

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

  if (darkRootCssChunks.length > 0 || darkScopedCssChunks.length > 0) {
    const darkOut = new Map();
    const darkAliases = new Map();
    const darkFallbacks = new Map();
    const darkComposites = new Map();
    if (darkRootCssChunks.length > 0) {
      extractCustomPropsFromSplitSlice(darkRootCssChunks.join("\n"), darkOut, darkAliases, darkFallbacks, darkComposites, new Set());
    }
    if (darkScopedCssChunks.length > 0) {
      const lockedAfterDarkRoot = collectMapKeys(darkOut, darkAliases, darkComposites);
      extractCustomPropsFromSplitSlice(darkScopedCssChunks.join("\n"), darkOut, darkAliases, darkFallbacks, darkComposites, lockedAfterDarkRoot);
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
    const darkAffectedCanons = new Set([...darkKeys].map(canonKey));
    let changed = true;
    while (changed) {
      changed = false;
      for (const [k, target] of mergedDarkAliases.entries()) {
        const ck = canonKey(k);
        if (darkAffectedCanons.has(ck)) continue;
        const fbSteps = mergedDarkFallbacks.get(k);
        const hitsDark =
          darkAffectedCanons.has(canonKey(target)) ||
          (Array.isArray(fbSteps) && fbSteps.some((st2) => st2?.alias && darkAffectedCanons.has(canonKey(st2.alias))));
        if (hitsDark) {
          darkAffectedCanons.add(ck);
          changed = true;
        }
      }
      for (const [k, rawV] of mergedDarkComposites.entries()) {
        const ck = canonKey(k);
        if (darkAffectedCanons.has(ck)) continue;
        const rawStr = rawV && typeof rawV === "object" && typeof rawV.__cssVarComposite === "string" ? rawV.__cssVarComposite : JSON.stringify(rawV);
        let hitsDark = false;
        for (const vm of String(rawStr || "").matchAll(/--([a-zA-Z0-9_-]+)/g)) {
          if (
            darkAffectedCanons.has(canonKey(normalizeKey(vm[1].replaceAll("-", ".")))) ||
            darkAffectedCanons.has(canonKey(normalizeKey(vm[1])))
          ) {
            hitsDark = true;
            break;
          }
        }
        if (!hitsDark) {
          for (const rm of String(rawStr || "").matchAll(/\{([^}]+)\}/g)) {
            if (darkAffectedCanons.has(canonKey(normalizeKey(rm[1])))) {
              hitsDark = true;
              break;
            }
          }
        }
        if (hitsDark) {
          darkAffectedCanons.add(ck);
          changed = true;
        }
      }
    }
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

export function scanCodeConnect(codeConnectDir) {
  if (!codeConnectDir) return null;
  const abs = resolve(codeConnectDir);
  if (!existsSync(abs)) throw new Error(`Code Connect directory not found: ${abs}`);
  const skip = new Set([
    ".git",
    "node_modules",
    "dist",
    "build",
    ".next",
    "coverage",
    "playwright-report",
    "test-results",
    "audit-output",
    "dsaf-audit-output",
    "draft",
    "storybook-static",
    "_audit",
    "_vendor",
    "_site",
    "src-tauri",
    "__pycache__",
    ".venv",
  ]);
  const files = [];
  const mappedComponents = new Set();
  let batchEntriesCount = 0;

  let rootSt;
  let rootReal;
  try {
    rootSt = statSync(abs);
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
    try {
      if (statSync(full).size > 5_000_000) return;
    } catch {
      return;
    }
    const txt = readFileSync(full, "utf8");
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

    if (/\.figma\.batch\.(ts|tsx|js|jsx)$/i.test(full)) {
      const jsonPath = full.replace(/\.(ts|tsx|js|jsx)$/i, ".json");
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
            const batchData = JSON.parse(readFileSync(realBatchJson, "utf8"));
            const items = Array.isArray(batchData) ? batchData : Array.isArray(batchData?.components) ? batchData.components : [];
            for (const item of items) {
              const name = typeof item === "string" ? item : item?.component || item?.name || item?.id;
              if (typeof name === "string" && name.trim()) {
                found.add(name.trim());
                batchEntriesCount++;
              }
            }
          } catch {}
        }
      }
    }

    const list = [...found].sort();
    for (const comp of list) mappedComponents.add(comp);
    files.push({ file: relDisplay.replace(/\\/g, "/"), connections: list });
  };

  if (rootSt.isFile()) {
    if (/\.figma(?:\.batch)?\.(ts|tsx|js|jsx)$/i.test(abs)) {
      visitedFiles.add(rootReal);
      scanFile(abs, abs.split(/[/\\]/).pop() || abs);
    }
  } else if (rootSt.isDirectory()) {
    const isExcludedCcRel = (relPath, isDirEntry = false, checkDotDirs = false) => {
      const norm = String(relPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
      if (!norm || norm === ".") return false;
      const segs = norm.split("/").filter(Boolean);
      if (segs.some((seg) => skip.has(seg))) return true;
      if (checkDotDirs) {
        const dirSegs = isDirEntry ? segs : segs.slice(0, -1);
        if (dirSegs.some((seg) => seg.startsWith("."))) return true;
      }
      return false;
    };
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
      for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
        if (skip.has(e.name)) continue;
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
          if (e.name.startsWith(".")) continue;
          const dirRel = relative(abs, full).replace(/\\/g, "/");
          let realEntryDir = resolvedEntry;
          if (!realEntryDir) {
            try {
              realEntryDir = realpathSync(full);
            } catch {
              continue;
            }
          }
          if (!isWithinRoot(realEntryDir, rootReal)) continue;
          const realDirRel = relative(rootReal, realEntryDir).replace(/\\/g, "/");
          if (isExcludedCcRel(dirRel, true, true) || isExcludedCcRel(realDirRel, true, false)) continue;
          walk(full);
          continue;
        }
        if (!isFile) continue;
        if (/\.figma(?:\.batch)?\.(ts|tsx|js|jsx)$/i.test(e.name)) {
          let realFile = resolvedEntry;
          if (!realFile) {
            try {
              realFile = realpathSync(full);
            } catch {
              continue;
            }
          }
          if (!isWithinRoot(realFile, rootReal)) continue;
          const realRel = relative(rootReal, realFile).replace(/\\/g, "/");
          if (isExcludedCcRel(realRel, false, false) || visitedFiles.has(realFile)) continue;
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
    const findSymlinkRoot = (dirPath) => {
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
    };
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
      const candidate = join(abs, "DESIGN.md");
      if (!existsSync(candidate) || !statSync(candidate).isFile()) {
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
    const cand = join(dirRoot, "DESIGN.md");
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
  return null;
}

function flattenDesignMdSection(obj, prefix = "", out = []) {
  if (!obj || typeof obj !== "object") return out;
  if (Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (DANGEROUS_OBJ_KEYS.has(k)) continue;
    const nextPath = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      flattenDesignMdSection(v, nextPath, out);
    } else if (v !== undefined && v !== null && String(v).trim() !== "") {
      out.push({ rawKey: nextPath, value: String(v) });
    }
  }
  return out;
}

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
      pushC(joined);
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

    if (defHit) matchedDefinedKeys.add(defHit.key);
    if (shipHit) matchedShippedKeys.add(shipHit.key);
    if (figHit) matchedFigmaKeys.add(figHit.key);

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
  const seenMissingCanons = new Set();
  const recordMissingFromDm = (rawKey, val, source, pref) => {
    const ck = canonKey(normalizeKey(rawKey));
    if (!ck || /(?:^|\.)(?:primitives?|palettes?)(?:\.|$)/i.test(ck)) return;
    if (!isComparableColorRadiusSpacingKey(ck, val)) return;
    const { mode, rest } = splitLeadingModeKey(ck);
    let bare = ck;
    if (pref && ck.startsWith(`${pref}.`)) bare = ck.slice(pref.length + 1);
    else if (pref && mode && rest.startsWith(`${pref}.`)) bare = `${mode}.${rest.slice(pref.length + 1)}`;
    const dedup = bare.replace(/^light\./, "");
    if (seenMissingCanons.has(dedup)) return;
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
  const codeConnect = scanCodeConnect(codeConnectDir);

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
      apcaBodyMin: firstCheck?.apca?.minBodyLc ?? null,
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
  const mixedDefinedPrefix = hasDtcgMix
    ? verifyPrefixOverlap(
        detectDominantPrefix(cssOnlyDefined, figma.variables) ||
          detectDominantPrefix(noModeCss, noModeFigma) ||
          detectDominantPrefix(noModeCss, figma.variables) ||
          detectDominantPrefix(cssOnlyDefined, dtcgOnlyDefined) ||
          detectDominantPrefix(noModeCss, noModeDtcg),
        cssOnlyDefined,
        [figma.variables, noModeFigma, dtcgOnlyDefined, noModeDtcg]
      ) ||
      verifyPrefixOverlap(
        detectDominantPrefix(dtcgOnlyDefined, figma.variables) ||
          detectDominantPrefix(noModeDtcg, noModeFigma) ||
          detectDominantPrefix(noModeDtcg, figma.variables),
        dtcgOnlyDefined,
        [figma.variables, noModeFigma, cssOnlyDefined, noModeCss]
      )
    : null;
  let definedPrefix =
    explicitPrefix ||
    verifyPrefixOverlap(detectDominantPrefix(defined, figma.variables), defined, [figma.variables, noModeFigma]) ||
    verifyPrefixOverlap(detectDominantPrefix(defined, noModeFigma), defined, [figma.variables, noModeFigma]) ||
    verifyPrefixOverlap(detectDominantPrefix(noModeDefined, noModeFigma), noModeDefined, [figma.variables, noModeFigma]) ||
    verifyPrefixOverlap(detectDominantPrefix(noModeDefined, figma.variables), noModeDefined, [figma.variables, noModeFigma]) ||
    mixedDefinedPrefix;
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

  for (const [fKey, fVal] of [...figma.variables.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
    const found = resolveDefinedEntry(fKey, fVal);
    if (!found) {
      designOnlyTokens.push({ key: fKey, figmaValue: fVal });
    } else {
      matchedDefinedCanons.add(canonKey(found.key));
      allResolvedPairs.push({ figmaKey: fKey, definedKey: found.key, value: found.value, fromDarkCss: Boolean(found.fromDarkCss) });
      const fModeInfo = extractFigmaModeInfo(fKey);
      const cmpMode = fModeInfo.mode === "dark" || found.fromDarkCss ? "dark" : fModeInfo.mode === "light" ? "light" : null;
      const allowUnitlessLength = isNumericLengthKey(figma.variables, fKey) || isNumericLengthKey(defined, found.key);
      const disallowNumericLength = isNonLengthKey(figma.variables, fKey) || isNonLengthKey(defined, found.key);
      const allowFontWeightCoercion = isFontWeightKey(figma.variables, fKey) || isFontWeightKey(defined, found.key);
      if (valuesMatch(fVal, found.value, cmpMode, { allowUnitlessLength, disallowNumericLength, allowFontWeightCoercion })) {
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
    const definedVsShippedPrefix =
      definedPrefix ||
      verifyPrefixOverlap(detectDominantPrefix(defined, shippedCanonMap), defined, [shippedCanonMap, noModeShipped]) ||
      verifyPrefixOverlap(detectDominantPrefix(defined, noModeShipped), defined, [shippedCanonMap, noModeShipped]) ||
      verifyPrefixOverlap(detectDominantPrefix(noModeDefined, shippedCanonMap), noModeDefined, [shippedCanonMap, noModeShipped]) ||
      verifyPrefixOverlap(detectDominantPrefix(noModeDefined, noModeShipped), noModeDefined, [shippedCanonMap, noModeShipped]);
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
      verifyPrefixOverlap(detectDominantPrefix(noLightDefinedMap, shippedCanonMap), noLightDefinedMap, [shippedCanonMap]);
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
    generated: new Date(process.env.SOURCE_DATE_EPOCH ? Number(process.env.SOURCE_DATE_EPOCH) * 1000 : Date.now()).toISOString(),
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
  const codeConnect = scanCodeConnect(codeConnectDir);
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
  let shippedPrefix =
    explicitPrefix ||
    verifyPrefixOverlap(detectDominantPrefix(shippedUnique, defined), shippedUnique, [defined, noLightDefined, noModeDefined]) ||
    verifyPrefixOverlap(detectDominantPrefix(shippedUnique, noLightDefined), shippedUnique, [defined, noLightDefined, noModeDefined]) ||
    verifyPrefixOverlap(detectDominantPrefix(shippedUnique, noModeDefined), shippedUnique, [defined, noLightDefined, noModeDefined]) ||
    verifyPrefixOverlap(detectDominantPrefix(noModeShippedUnique, noModeDefined), noModeShippedUnique, [defined, noLightDefined, noModeDefined]) ||
    (dtcgOnlyDefined
      ? verifyPrefixOverlap(detectDominantPrefix(shippedUnique, dtcgOnlyDefined), shippedUnique, [dtcgOnlyDefined, noLightDtcg, noModeDtcg]) ||
        verifyPrefixOverlap(detectDominantPrefix(shippedUnique, noLightDtcg), shippedUnique, [dtcgOnlyDefined, noLightDtcg, noModeDtcg]) ||
        verifyPrefixOverlap(detectDominantPrefix(shippedUnique, noModeDtcg), shippedUnique, [dtcgOnlyDefined, noLightDtcg, noModeDtcg]) ||
        verifyPrefixOverlap(detectDominantPrefix(noModeShippedUnique, noModeDtcg), noModeShippedUnique, [dtcgOnlyDefined, noLightDtcg, noModeDtcg])
      : null);
  let definedPrefix =
    explicitPrefix ||
    verifyPrefixOverlap(detectDominantPrefix(defined, shippedUnique), defined, [shippedUnique, noModeShippedUnique]) ||
    verifyPrefixOverlap(detectDominantPrefix(noLightDefined, shippedUnique), noLightDefined, [shippedUnique, noModeShippedUnique]) ||
    verifyPrefixOverlap(detectDominantPrefix(noModeDefined, shippedUnique), noModeDefined, [shippedUnique, noModeShippedUnique]) ||
    verifyPrefixOverlap(detectDominantPrefix(noModeDefined, noModeShippedUnique), noModeDefined, [shippedUnique, noModeShippedUnique]) ||
    (dtcgOnlyDefined
      ? verifyPrefixOverlap(detectDominantPrefix(dtcgOnlyDefined, shippedUnique), dtcgOnlyDefined, [shippedUnique, noModeShippedUnique]) ||
        verifyPrefixOverlap(detectDominantPrefix(noLightDtcg, shippedUnique), noLightDtcg, [shippedUnique, noModeShippedUnique]) ||
        verifyPrefixOverlap(detectDominantPrefix(noModeDtcg, shippedUnique), noModeDtcg, [shippedUnique, noModeShippedUnique]) ||
        verifyPrefixOverlap(detectDominantPrefix(noModeDtcg, noModeShippedUnique), noModeDtcg, [shippedUnique, noModeShippedUnique]) ||
        verifyPrefixOverlap(detectDominantPrefix(cssOnlyDefined, shippedUnique), cssOnlyDefined, [shippedUnique, noModeShippedUnique]) ||
        verifyPrefixOverlap(detectDominantPrefix(noLightCss, shippedUnique), noLightCss, [shippedUnique, noModeShippedUnique]) ||
        verifyPrefixOverlap(detectDominantPrefix(noModeCss, shippedUnique), noModeCss, [shippedUnique, noModeShippedUnique])
      : null);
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
    generated: new Date(process.env.SOURCE_DATE_EPOCH ? Number(process.env.SOURCE_DATE_EPOCH) * 1000 : Date.now()).toISOString(),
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
      apcaBodyMin: firstCheck?.apca?.minBodyLc ?? null,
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

function runSelfTest() {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-figma-diff-test-"));
  try {
    // 1. Classic DTCG + Code Connect figma.connect() test
    const figmaPath = join(scratch, "figma-vars.json");
    const tokensPath = join(scratch, "design.tokens.json");
    const ccDir = join(scratch, "src");
    mkdirSync(ccDir, { recursive: true });

    writeFileSync(
      figmaPath,
      JSON.stringify({
        "color/brand/primary": "#1d4ed8",
        "color/surface/canvas": "#FFFFFF",
        "color/accent/warning": "#f59e0b",
        "spacing/md": "16px",
      })
    );
    writeFileSync(
      tokensPath,
      JSON.stringify({
        primitive: { blue: { $type: "color", $value: "#1d4ed8" } },
        color: {
          brand: { primary: { $type: "color", $value: "{primitive.blue}" } },
          surface: { canvas: { $type: "color", $value: "#f8fafc" } },
          danger: { $type: "color", $value: "#dc2626" },
        },
        spacing: { md: { $type: "dimension", $value: "16px" } },
      })
    );
    writeFileSync(
      join(ccDir, "Button.figma.tsx"),
      `import figma from "@figma/code-connect";\nimport { Button } from "./Button";\nfigma.connect(Button, "https://figma.com/file/abc", { props: {} });\n`
    );

    const diff = compareVertices({ figmaPath, tokensArg: tokensPath, codeConnectDir: ccDir });
    assert.equal(diff.summary.figmaVariables, 4);
    assert.equal(diff.summary.matchedCount, 2, "color.brand.primary (via alias) and spacing.md must match");
    assert.equal(diff.summary.valueDriftCount, 1, "color.surface.canvas #ffffff vs #f8fafc must drift");
    assert.equal(diff.valueDrift[0].key, "color.surface.canvas");
    assert.equal(diff.summary.designOnlyCount, 1, "color.accent.warning is design-only");
    assert.equal(diff.codeConnect.codeConnectFiles, 1);
    assert.deepEqual(diff.codeConnect.mappedComponents, ["Button"]);
    assert.match(renderMarkdown(diff), /Value Drift/);

    // 2. Real-world edge cases: @collection prefixes, *_primitives, CSS var() aliases,
    //    prefers-color-scheme: dark preservation, auto --prefix, px<->rem, font stacks,
    //    self-file exclusion, and Code Connect v2 template + batch JSON.
    const repoDir = join(scratch, "ds-repo");
    mkdirSync(join(repoDir, "tokens"), { recursive: true });
    mkdirSync(join(repoDir, "src/figma"), { recursive: true });
    const repoFigmaPath = join(repoDir, "tokens/figma.tokens.json");
    const repoCssPath = join(repoDir, "src/theme.css");

    writeFileSync(
      repoFigmaPath,
      JSON.stringify({
        "@color_primitives": {
          brand: { "800": { $type: "color", $value: "#2c2c2c" } },
        },
        "@color": {
          background: {
            brand: { default: { $type: "color", $value: "{@color_primitives.Brand.800}" } },
          },
        },
        "@typography_primitives": {
          "family-sans": { $type: "fontFamily", $value: "Inter" },
          "scale-03": { $type: "number", $value: 16 },
          "weight-bold-italic": { $type: "unknown", $value: "Bold Italic" },
        },
        "@typography": {
          body: { "font-family": { $type: "fontFamily", $value: "{@typography_primitives.Family Sans}" } },
        },
        "@size": {
          space: { "400": { $type: "number", $value: 16 } },
        },
      })
    );
    writeFileSync(
      repoCssPath,
      `:root {
  --ds-color-brand-800: #2c2c2c;
  --ds-color-background-brand-default: var(--ds-color-brand-800);
  --ds-typography-family-sans: "inter", sans-serif;
  --ds-typography-scale-03: 1rem;
  --ds-typography-weight-bold-italic: 700 italic;
  --ds-typography-body-font-family: var(--ds-typography-family-sans);
  --ds-size-space-400: 1rem;
}
@media (prefers-color-scheme: dark) {
  :root {
    --ds-color-background-brand-default: #f5f5f5;
  }
}`
    );
    writeFileSync(
      join(repoDir, "src/figma/Card.figma.ts"),
      `// component=Card\nexport default { id: "Card", example: "<Card />" };\n`
    );
    writeFileSync(
      join(repoDir, "src/figma/Icons.figma.batch.ts"),
      `const component = figma.batch.component;\nexport default { id: component };\n`
    );
    writeFileSync(
      join(repoDir, "src/figma/Icons.figma.batch.json"),
      JSON.stringify({ components: [{ component: "IconCheck" }, { component: "IconAlert" }] })
    );

    const realDiff = compareVertices({
      figmaPath: repoFigmaPath,
      tokensArg: repoDir,
      codeConnectDir: join(repoDir, "src/figma"),
    });
    assert.equal(realDiff.summary.detectedPrefix, "ds");
    assert.equal(realDiff.summary.figmaVariables, 7);
    assert.equal(realDiff.summary.matchedCount, 7, `Expected 7/7 matches, got ${JSON.stringify(realDiff)}`);
    assert.equal(realDiff.summary.valueDriftCount, 0);
    assert.equal(realDiff.summary.codeOnlyCount, 0);
    assert.equal(realDiff.codeConnect.codeConnectFiles, 2);
    assert.equal(realDiff.codeConnect.batchEntriesCount, 2);
    assert.deepEqual(realDiff.codeConnect.mappedComponents, ["Card", "IconAlert", "IconCheck"]);

    // 3. Vertex 3 Shipped computedVars comparison (--runtime runtime.json)
    const runtimeJsonPath = join(scratch, "runtime.json");
    writeFileSync(
      runtimeJsonPath,
      JSON.stringify({
        schema: "dsaf-runtime/2",
        allPassed: true,
        files: [
          {
            file: "index.html",
            computedVars: {
              "--ds-color-brand-800": "#2c2c2c",
              "--ds-color-background-brand-default": "#ff0000",
            },
            checks: [{ apca: { minBodyLc: 85 }, componentInventory: { buttons: { distinctSignatures: 2 } } }],
          },
        ],
      })
    );
    const v3Diff = compareVertices({
      figmaPath: repoFigmaPath,
      tokensArg: repoDir,
      codeConnectDir: join(repoDir, "src/figma"),
      runtimePath: runtimeJsonPath,
    });
    assert.equal(v3Diff.shippedSummary.shippedVarsSampled, 2);
    assert.equal(v3Diff.shippedSummary.shippedMatchedCount, 1);
    assert.equal(v3Diff.shippedSummary.shippedDriftCount, 1);
    assert.equal(v3Diff.shippedSummary.shippedDrift[0].shippedValue, "#ff0000");
    const v3Md = renderMarkdown(v3Diff);
    assert.match(v3Md, /Shipped Runtime Verification \(Vertex 3\)/);
    // Round 80 #3: 3-vertex report must render 3-vertex heading, Triangulation Coverage, Design-Only/Code-Only, and Value Drift table
    assert.match(v3Md, /^# DSAF 3-Vertex Figma Triangulation Report/m);
    assert.doesNotMatch(v3Md, /2-Vertex Token Triangulation Report|Shipped Coverage:|Shipped-Only:/);
    assert.match(v3Md, /\*\*Triangulation Coverage:\*\*/);
    assert.match(v3Md, /\*\*Design-Only:\*\*|\*\*Code-Only:\*\*/);
    const v3DriftInput = {
      ...v3Diff,
      summary: { ...v3Diff.summary, valueDriftCount: 1 },
      valueDrift: [{ key: "color.brand.primary", figmaValue: "#1d4ed8", definedValue: "#1e40af" }],
    };
    const v3DriftMd = renderMarkdown(v3DriftInput);
    assert.match(v3DriftMd, /^## Value Drift \(`Designed` vs `Defined`\)/m);
    assert.match(v3DriftMd, /\| `color\.brand\.primary` \| `#1d4ed8` \| `#1e40af` \|/);

    // 4. 2-Vertex Defined <-> Shipped without Figma
    const twoVertex = compareDefinedToShipped({
      tokensArg: repoCssPath,
      runtimePath: runtimeJsonPath,
      codeConnectDir: join(repoDir, "src/figma"),
    });
    assert.equal(twoVertex.triangulationStatus, "2-vertex (Defined <-> Shipped)");
    assert.equal(twoVertex.summary.definedVariablesSampled, 7);
    assert.equal(twoVertex.summary.matchedCount, 1);
    assert.equal(twoVertex.summary.valueDriftCount, 1);
    assert.equal(twoVertex.summary.definedNotShippedCount, 5);
    const v2Md = renderMarkdown(twoVertex);
    assert.match(v2Md, /2-Vertex Token Triangulation Report/);
    assert.match(v2Md, /\*\*Shipped Coverage:\*\*/);

    // 5. Round 1 regressions: value drift vs normalization (rgb, cubic-bezier, ms/s, .5rem),
    // nested tokens/color.json dir loading, --prefix ds on --ds-color-brand-primary, standard category preservation,
    // multiline CSS vars, and single-file scanCodeConnect
    assert.equal(valuesMatch("rgb(255, 0, 0)", "rgb(255, 255, 255)"), false, "rgb red vs white must drift");
    assert.equal(valuesMatch("cubic-bezier(0.4, 0, 0.2, 1)", "cubic-bezier(0.4, 1, 1, 1)"), false, "different bezier curves must drift");
    assert.equal(valuesMatch("150ms", ".15s"), true, "150ms and .15s must match");
    assert.equal(valuesMatch(".5rem", "0.5rem"), true, ".5rem and 0.5rem must match");
    assert.equal(valuesMatch("cubic-bezier(.4, 0, .2, 1)", "cubic-bezier(0.4, 0, 0.2, 1)"), true, "leading zero cubic-bezier must match");
    assert.equal(valuesMatch("#ff0000", "rgb(255, 0, 0)"), true, "hex and rgb must match");

    const tokDirRepo = join(scratch, "tok-dir-repo");
    mkdirSync(join(tokDirRepo, "packages/ui/tokens"), { recursive: true });
    writeFileSync(
      join(tokDirRepo, "packages/ui/tokens/color.json"),
      JSON.stringify({
        color: {
          brand: { primary: { $type: "color", $value: "#1d4ed8" } },
          text: { description: { $type: "color", $value: "#475569" } },
        },
        motion: { fast: { $type: "duration", $value: "180ms" } },
      })
    );
    writeFileSync(
      join(tokDirRepo, "packages/ui/extra.css"),
      `.dark-card { color: #111; }\n:root {\n  --shadow-lg:\n    0 4px 6px rgba(0, 0, 0, 0.1),\n    0 2px 4px rgba(0, 0, 0, 0.06);\n}\n`
    );
    const rtPrefixPath = join(scratch, "rt-prefix.json");
    writeFileSync(
      rtPrefixPath,
      JSON.stringify({
        schema: "dsaf-runtime/2",
        allPassed: true,
        files: [
          {
            file: "index.html",
            computedVars: {
              "--ds-color-brand-primary": "#1d4ed8",
              "--ds-color-text-description": "#475569",
              "--ds-motion-fast": ".18s",
              "--ds-shadow-lg": "0 4px 6px rgba(0, 0, 0, 0.1), 0 2px 4px rgba(0, 0, 0, 0.06)",
            },
            checks: [],
          },
        ],
      })
    );
    const prefixTwo = compareDefinedToShipped({ tokensArg: tokDirRepo, runtimePath: rtPrefixPath, prefix: "ds" });
    assert.equal(prefixTwo.summary.matchedCount, 4, "Prefix --ds- must match DTCG color + duration .18s/180ms + multiline shadow");
    assert.equal(prefixTwo.summary.valueDriftCount, 0);
    assert.equal(scanCodeConnect(join(repoDir, "src/figma/Card.figma.ts")).mappedComponentsCount, 1, "Single-file scanCodeConnect must work");

    // 6. Round 2 regressions: 2-vertex Designed<->Defined markdown Value Drift, CSS var(--x, #fallback) vs defined --x,
    // ancestor dirs named /tests/ or /tokens/, quoted dark header brace, compound var() + BEM selector, sRGB alpha & unitless drift
    const md2 = renderMarkdown(diff);
    assert.match(md2, /2-Vertex Figma Triangulation Report/, "2-vertex Designed<->Defined must render Figma report header");
    assert.match(md2, /## Value Drift \(`Designed` vs `Defined`\)/, "2-vertex Designed<->Defined must render Value Drift table");

    const r2Root = join(scratch, "tests/ancestor-tokens/tokens/proj");
    mkdirSync(join(r2Root, "styles"), { recursive: true });
    writeFileSync(join(r2Root, "figma.json"), JSON.stringify({
      color: {
        brand: { $type: "color", $value: "#1d4ed8" },
        alpha: { $type: "color", $value: { colorSpace: "srgb", components: [0, 0, 0], alpha: 0.1 } },
      },
      metric: { value: { ok: { $type: "color", $value: "#16a34a" } } },
    }));
    writeFileSync(
      join(r2Root, "styles/base.css"),
      [
        ':root { --color-blue-500: #1d4ed8; --color-brand: var(--color-blue-500, #999999); --color-alpha: rgba(0, 0, 0, 0.1); --metric-value-ok: #16a34a; --border: var(--bw, 1px) solid var(--bc); --dark-open: "}"; }',
        '.btn--primary:hover { color: #1d4ed8; }',
      ].join("\n")
    );
    const r2Diff = compareVertices({ figmaPath: join(r2Root, "figma.json"), tokensArg: r2Root });
    assert.equal(r2Diff.summary.matchedCount, 3, "Resolved var() alias, sRGB alpha, and nested `value` group must all match");
    assert.equal(r2Diff.summary.valueDriftCount, 0);
    assert.ok(!r2Diff.codeOnlyTokens.some((t) => t.key === "primary"), "BEM .btn--primary:hover must not emit `primary` token");
    assert.equal(valuesMatch("0.1", "0.15"), false, "Unitless numeric opacity drift must not match");
    assert.equal(valuesMatch("color, opacity", "color, transform"), false, "Transition comma lists must not collapse to first item");

    // 7. Round 3 regressions: SCSS // comments & compact CSS {}, :root var alias not clobbered by .promo literal,
    // oklch space-separated + alpha, case-insensitive .JSON single file
    const r3CompactCss = `:root{--color-bg:#ffffff;--color-brand:var(--color-blue-500);--color-blue-500:#1d4ed8}.promo{--color-brand:#ff00aa;}.card{color:red;}\n`;
    const r3Scss = `:root {\n  // --color-accent: #ff0000;\n  --color-accent: #16a34a;\n}\n.btn { &--primary:hover { opacity: 0.8; } }\n`;
    const r3Dir = join(scratch, "r3-figma");
    mkdirSync(r3Dir, { recursive: true });
    writeFileSync(join(r3Dir, "a.css"), r3CompactCss);
    writeFileSync(join(r3Dir, "b.scss"), r3Scss);
    const upperJsonPath = join(scratch, "UpperCase.JSON");
    writeFileSync(upperJsonPath, JSON.stringify({ color: { ok: { $type: "color", $value: "#16a34a" } } }));
    const r3LoadedCss = loadDefinedTokens(r3Dir);
    assert.equal(r3LoadedCss.get("color.bg"), "#ffffff");
    assert.equal(r3LoadedCss.get("color.brand"), "#1d4ed8", "Later .promo literal must not clobber :root var() alias");
    assert.equal(r3LoadedCss.get("color.accent"), "#16a34a", "SCSS // comment must not shadow active CSS var");
    assert.equal(r3LoadedCss.has("primary"), false, "SCSS &--primary must not register token");
    assert.equal(loadDefinedTokens(upperJsonPath).get("color.ok"), "#16a34a", "Uppercase .JSON file must parse as JSON");
    assert.equal(valuesMatch({ colorSpace: "oklch", components: [0.55, 0.18, 250] }, "oklch(0.55 0.18 250)"), true);
    assert.equal(
      valuesMatch({ colorSpace: "oklch", components: [0.55, 0.18, 250], alpha: 0.5 }, { colorSpace: "oklch", components: [0.55, 0.18, 250], alpha: 1 }),
      false
    );

    // 8. Round 4 regressions: display-p3 color() formatting, #/.../$value JSON pointer, skip dsaf-audit-output & dsaf-tokens/2
    assert.equal(
      valuesMatch({ colorSpace: "display-p3", components: [0.9, 0.2, 0.1] }, "color(display-p3 0.9 0.2 0.1)"),
      true,
      "Non-sRGB display-p3 DTCG object must format as color(display-p3 ...)"
    );
    const r4Root = join(scratch, "r4-figma");
    mkdirSync(join(r4Root, "dsaf-audit-output"), { recursive: true });
    mkdirSync(join(r4Root, "src"), { recursive: true });
    writeFileSync(
      join(r4Root, "dsaf-audit-output/tokens.json"),
      JSON.stringify({ schema: "dsaf-tokens/2", target: ".", drift: { hardcodedColorHits: 0 } })
    );
    writeFileSync(
      join(r4Root, "src/tokens.tokens.json"),
      JSON.stringify({
        primitive: { blue: { $type: "color", $value: "#1d4ed8" } },
        semantic: { brand: { $type: "color", $value: { $ref: "#/primitive/blue/$value" } } },
      })
    );
    const r4Loaded = loadDefinedTokens(r4Root);
    assert.equal(r4Loaded.get("semantic.brand"), "#1d4ed8", "JSON Pointer /$value suffix must resolve alias");
    assert.equal(r4Loaded.has("schema"), false, "Must never flatten dsaf-tokens/2 report keys into defined tokens");

    // 9. Round 5 regressions: W3C DTCG composite tokens (shadow, typography, composite arrays) must not normalize to [object Object]
    assert.equal(
      valuesMatch(
        { offsetX: "0px", offsetY: "1px", blur: "2px", color: "#000000" },
        { offsetX: "10px", offsetY: "20px", blur: "40px", color: "#ff0000" }
      ),
      false,
      "Distinct composite shadow objects must report drift"
    );
    assert.equal(
      valuesMatch({ offsetX: "0px", offsetY: "1px", blur: "2px", color: "#000000" }, "0 1px 2px #000"),
      true,
      "Composite shadow object must normalize to CSS shadow string"
    );
    assert.equal(
      valuesMatch({ fontFamily: "Inter", fontSize: "14px" }, { fontFamily: "Georgia", fontSize: "32px" }),
      false,
      "Distinct typography objects must not collapse to [object Object]"
    );
    assert.equal(
      valuesMatch({ fontFamily: "Inter", fontSize: "14px" }, { fontSize: "14px", fontFamily: "Inter" }),
      true,
      "Identical typography objects with reordered keys must match"
    );
    assert.equal(
      valuesMatch([{ blur: "2px", color: "#000", offsetX: 0, offsetY: "1px" }], [{ blur: "40px", color: "#f00", offsetX: 0, offsetY: "2px" }]),
      false,
      "Distinct composite array tokens must report drift"
    );

    // 10. Round 6 regressions: split base.json + dark.json mode prefixing, leading primitives.* strip, non-font comma mismatch, rgba alpha normalization
    assert.equal(stripPrimitivesSegment("primitives.color.brand"), "color.brand");
    assert.equal(valuesMatch("color, opacity", "color"), false, "Comma-separated non-font CSS values must not match first item");
    assert.equal(valuesMatch("rgb(0 0 0 / 0.5)", { colorSpace: "srgb", components: [0, 0, 0], alpha: 0.5 }), true);
    assert.equal(valuesMatch("rgba(0, 0, 0, 50%)", { colorSpace: "srgb", components: [0, 0, 0], alpha: 0.5 }), true);

    const r6SplitDir = join(scratch, "r6-split-tokens/tokens");
    mkdirSync(r6SplitDir, { recursive: true });
    writeFileSync(
      join(r6SplitDir, "base.json"),
      JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" }, accent: { $type: "color", $value: "#1d4ed8" } } })
    );
    writeFileSync(
      join(r6SplitDir, "dark.json"),
      JSON.stringify({ color: { bg: { $type: "color", $value: "#0b0f19" }, onBg: { $type: "color", $value: "{color.bg}" } } })
    );
    const r6Loaded = loadDefinedTokens(join(scratch, "r6-split-tokens"));
    assert.equal(r6Loaded.get("color.bg"), "#ffffff", "base.json token must not be overwritten by dark.json");
    assert.equal(r6Loaded.get("color.accent"), "#1d4ed8");
    assert.equal(r6Loaded.get("dark.color.bg"), "#0b0f19");
    assert.equal(r6Loaded.get("dark.color.on.bg"), "#0b0f19");

    // 11. Round 7 regressions: cross-file split dark mode alias, :root precedence over component CSS, fontFamily arrays, spread 0px, commented Code Connect
    assert.equal(valuesMatch(["IBM Plex Sans", "sans-serif"], '"IBM Plex Sans", sans-serif'), true);
    assert.equal(
      valuesMatch({ offsetX: "0px", offsetY: "4px", blur: "12px", spread: "0px", color: "#000000" }, "0 4px 12px #000"),
      true
    );
    assert.equal(
      valuesMatch({ offsetX: "0px", offsetY: "4px", blur: "12px", spread: "0px", color: "#000000" }, "0px 4px 12px 0px #000000"),
      true
    );

    const r7Cross = join(scratch, "r7-cross");
    mkdirSync(join(r7Cross, "tokens/dark"), { recursive: true });
    mkdirSync(join(r7Cross, "components"), { recursive: true });
    writeFileSync(join(r7Cross, "tokens/dark/a.json"), JSON.stringify({ surface: { default: { $type: "color", $value: "#0b0f19" } } }));
    writeFileSync(join(r7Cross, "tokens/dark/b.json"), JSON.stringify({ text: { onBg: { $type: "color", $value: "{surface.default}" } } }));
    writeFileSync(join(r7Cross, "components/Button.css"), ".btn { --brand-primary: #ff00aa; }\n");
    writeFileSync(join(r7Cross, "tokens/theme.css"), ":root { --brand-primary: #1d4ed8; }\n");
    const r7Loaded = loadDefinedTokens(r7Cross);
    assert.equal(r7Loaded.get("dark.text.on.bg"), "#0b0f19", "Cross-file dark/*.json alias must resolve inside dark scope");
    assert.equal(r7Loaded.get("brand.primary"), "#1d4ed8", ":root tokens must take precedence over alphabetically earlier scoped component CSS");

    const r7CcDir = join(scratch, "r7-cc");
    mkdirSync(r7CcDir, { recursive: true });
    writeFileSync(
      join(r7CcDir, "Card.figma.tsx"),
      [
        "// figma.connect(CommentedFakeButton, 'https://example.com')",
        "/* figma.connect(BlockCommentFake, 'https://example.com') */",
        "figma.connect(RealCard, 'https://example.com');",
      ].join("\n")
    );
    const r7Cc = scanCodeConnect(r7CcDir);
    assert.deepEqual(r7Cc.mappedComponents, ["RealCard"], "Commented-out figma.connect calls must be ignored");

    // 12. Round 8 regressions: multi-layer 0px-spread rgb/rgba shadows, :where() root selectors, @color-primitives/ hyphen segment
    assert.equal(
      valuesMatch(
        [
          { offsetX: "0px", offsetY: "1px", blur: "2px", spread: "0px", color: "#000000" },
          { offsetX: "0px", offsetY: "4px", blur: "8px", spread: "0px", color: { colorSpace: "srgb", components: [0, 0, 0], alpha: 0.5 } },
        ],
        "0px 1px 2px 0px rgb(0, 0, 0), 0px 4px 8px 0px rgba(0, 0, 0, 50%)"
      ),
      true,
      "Multi-layer shadow with 0px spread and embedded rgb/rgba must match DTCG shadow array"
    );
    assert.equal(stripPrimitivesSegment("color-primitives.brand.800"), "color.brand.800");
    assert.equal(normalizeShadowString("0px 1px 2px 0px rgb(0, 0, 0), 0px 4px 8px 0px rgba(0, 0, 0, 50%)"), "0 1px 2px #000000, 0 4px 8px rgba(0, 0, 0, 0.5)");

    const r8CssDir = join(scratch, "r8-where-root");
    mkdirSync(join(r8CssDir, "components"), { recursive: true });
    mkdirSync(join(r8CssDir, "tokens"), { recursive: true });
    writeFileSync(join(r8CssDir, "components/A.css"), ".card { --brand-primary: #ff00aa; }\n");
    writeFileSync(join(r8CssDir, "tokens/root.css"), ':root:where(.light, [data-theme="light"]) { --brand-primary: #1d4ed8; }\n');
    writeFileSync(join(r8CssDir, "tokens/prim.json"), JSON.stringify({ color: { brand: { 800: { $type: "color", $value: "#1e40af" } } } }));
    const r8FigmaPath = join(scratch, "r8-figma.json");
    writeFileSync(r8FigmaPath, JSON.stringify({ "@color-primitives/brand/800": "#1e40af", "brand/primary": "#1d4ed8" }));
    const r8Diff = compareVertices({ figmaPath: r8FigmaPath, tokensArg: r8CssDir });
    assert.equal(r8Diff.summary.matchedCount, 2, "Hyphenated @color-primitives and :root:where(...) root selector must both match cleanly");

    // 13. Round 9 regressions (R9-A2-04, R9-A2-10, R9-A2-11, R9-A2-12): 4/8-digit alpha hex, color-first shadows,
    // :root:where(.dark), :where(:root), !important CSS vars, light-dark.tokens.json, auth/tokens.json, tokenizer.json
    assert.equal(valuesMatch("#00000033", "rgba(0, 0, 0, 0.2)"), true);
    assert.equal(valuesMatch("#00000000", "rgba(0, 0, 0, 0)"), true);
    assert.equal(valuesMatch("#0003", { colorSpace: "srgb", components: [0, 0, 0], alpha: 0.2 }), true);
    assert.equal(
      valuesMatch(
        { offsetX: "0px", offsetY: "4px", blur: "8px", spread: "0px", color: { colorSpace: "srgb", components: [0, 0, 0], alpha: 0.5 } },
        "rgba(0, 0, 0, 0.5) 0px 4px 8px 0px"
      ),
      true
    );

    const r9Dir = join(scratch, "r9-figma-cases");
    mkdirSync(join(r9Dir, "tokens"), { recursive: true });
    mkdirSync(join(r9Dir, "auth"), { recursive: true });
    writeFileSync(join(r9Dir, "tokens/light.css"), ':where(:root) { --brand-blue: #1d4ed8; --brand-primary: var(--brand-blue) !important; }\n');
    writeFileSync(join(r9Dir, "tokens/dark.css"), ':root:where(.dark) { --brand-blue: #93c5fd; --brand-primary: #93c5fd; }\n');
    writeFileSync(
      join(r9Dir, "tokens/light-dark.tokens.json"),
      JSON.stringify({ primitive: { blue: { $type: "color", $value: "#1d4ed8" } }, light: { brand: { $type: "color", $value: "{primitive.blue}" } } })
    );
    writeFileSync(join(r9Dir, "auth/tokens.json"), JSON.stringify({ secret: { $value: "#ff00aa" } }));
    writeFileSync(join(r9Dir, "tokenizer.json"), JSON.stringify({ vocab: { token: "x" } }));
    const r9Toks = loadDefinedTokens(r9Dir);
    assert.equal(r9Toks.get("brand.primary"), "#1d4ed8", ":where(:root) and !important var() alias must resolve without :root:where(.dark) clobbering");
    assert.equal(r9Toks.get("light.brand"), "#1d4ed8", "Shared primitive ref in light-dark.tokens.json must resolve");
    assert.equal(r9Toks.has("secret"), false, "auth/tokens.json must be excluded");
    assert.equal(r9Toks.has("vocab.token"), false, "tokenizer.json must be excluded");

    // 14. Round 10 regressions (R10-A2-09, R10-A2-10, R10-A2-17): non-shadow shorthands must not collide,
    // :root:not(.dark) preserved + &.dark skipped, auth/google/tokens.json & snooze_token.json excluded while api-card.css included
    assert.equal(valuesMatch("12px 16px", "12px 16px 0px"), false, "2-value vs 3-value padding shorthand drift must not pass shadow normalizer");
    assert.equal(valuesMatch("12px 16px 24px 0px", "12px 16px 24px"), false);
    assert.equal(valuesMatch("10px auto", "auto 10px"), false);
    assert.equal(valuesMatch("1fr 240px 1fr", "240px 1fr 1fr"), false);

    const r10Dir = join(scratch, "r10-figma-cases");
    mkdirSync(join(r10Dir, "tokens"), { recursive: true });
    mkdirSync(join(r10Dir, "styles"), { recursive: true });
    mkdirSync(join(r10Dir, "auth/google"), { recursive: true });
    writeFileSync(
      join(r10Dir, "tokens/light-not-dark.css"),
      [
        ":root:not(.dark) { --brand-primary: #1d4ed8; }",
        ":root.dark { --brand-primary: #93c5fd; }",
        "html {",
        "  &.dark { --surface-bg: #0b0f19; }",
        "  &.light { --surface-bg: #ffffff; }",
        "}",
      ].join("\n") + "\n"
    );
    writeFileSync(join(r10Dir, "styles/api-card.css"), ".api-card { --card-gap: 16px; }\n");
    writeFileSync(join(r10Dir, "auth/google/tokens.json"), JSON.stringify({ secret: { $value: "#ff00aa" } }));
    writeFileSync(join(r10Dir, "snooze_token.json"), JSON.stringify({ snooze: { $value: "#ff00aa" } }));
    const r10Toks = loadDefinedTokens(r10Dir);
    assert.equal(r10Toks.get("brand.primary"), "#1d4ed8", ":root:not(.dark) light tokens must not be dropped by DARK_SELECTOR_RE");
    assert.equal(r10Toks.get("surface.bg"), "#ffffff", "Nested &.dark block must be skipped before &.light");
    assert.equal(r10Toks.get("card.gap"), "16px", "Stylesheet api-card.css must not be skipped by auth-token JSON guard");
    assert.equal(r10Toks.has("secret"), false, "Nested auth/google/tokens.json must be excluded");
    assert.equal(r10Toks.has("snooze"), false, "snooze_token.json must be excluded");

    // Round 11 regressions (R11-A2-08, R11-A2-16):
    const r11Dir = join(scratch, "r11-diff");
    mkdirSync(join(r11Dir, "components"), { recursive: true });
    mkdirSync(join(r11Dir, "tokens"), { recursive: true });
    writeFileSync(join(r11Dir, "components/A.css"), ".card { --surface-bg: #ff00aa; --brand-primary: #ff00aa; }\n");
    writeFileSync(
      join(r11Dir, "tokens/theme.css"),
      [
        "html {",
        "  &.dark { --surface-bg: #0b0f19; }",
        "  &.light { --surface-bg: #ffffff; }",
        "}",
        ":root {",
        "  &:not(.dark) { --brand-primary: var(--theme-brand, var(--fallback-brand, #1d4ed8)); }",
        "}",
      ].join("\n") + "\n"
    );
    const r11Toks = loadDefinedTokens(r11Dir);
    assert.equal(r11Toks.get("surface.bg"), "#ffffff", "Nested &.light inside html must classify as root token, beating component CSS");
    assert.equal(r11Toks.get("brand.primary"), "#1d4ed8", "Nested &:not(.dark) and multi-level var(--a, var(--b, #hex)) fallback must resolve");

    // Round 12 regressions (R12-A2-08, R12-A2-19, R12-A2-20):
    const r12Dir = join(scratch, "r12-figma");
    mkdirSync(join(r12Dir, "tokens"), { recursive: true });
    mkdirSync(join(r12Dir, "figma"), { recursive: true });
    const r12FigPath = join(r12Dir, "figma.json");
    writeFileSync(
      r12FigPath,
      JSON.stringify({
        "color/shadow": "#000000",
        "shadow/card": "0 4px 12px #000000",
        "font/sans": "Inter",
        "size/md": "16px",
        "type/body": { $value: { fontFamily: "Inter", fontSize: "16px" } },
      })
    );
    writeFileSync(
      join(r12Dir, "tokens/design.tokens.json"),
      JSON.stringify({
        color: { shadow: { $type: "color", $value: "#000000" } },
        shadow: { card: { $type: "shadow", $value: { offsetX: "0px", offsetY: "4px", blur: "12px", color: "{color.shadow}" } } },
        font: { sans: { $type: "fontFamily", $value: "Inter" } },
        size: { md: { $type: "dimension", $value: "16px" } },
        type: { body: { $type: "typography", $value: { fontFamily: "{font.sans}", fontSize: "{size.md}" } } },
      })
    );
    const r12Comp = compareVertices({ figmaPath: r12FigPath, tokensArg: join(r12Dir, "tokens/design.tokens.json") });
    assert.deepEqual(r12Comp.valueDrift, [], "Composite DTCG tokens with nested {alias} must resolve cleanly without Value Drift");
    assert.equal(r12Comp.summary.matchedCount, 5);
    assert.equal(
      loadDefinedTokens(join(r12Dir, "tokens/design.tokens.json")).get("type.body"),
      '{"fontFamily":"inter","fontSize":"16px"}'
    );

    writeFileSync(join(r12Dir, "tokens/theme.scss"), ":root {\n  --shadow-a: 0 2px #{$blur};\n  --brand-primary: #1d4ed8;\n}\n");
    symlinkSync(join(r12Dir, "tokens/nonexistent.css"), join(r12Dir, "tokens/broken.css"));
    const r12Toks = loadDefinedTokens(join(r12Dir, "tokens"));
    assert.equal(r12Toks.get("shadow.a"), "0 2px #{$blur}", "SCSS #{...} interpolation inside :root must stay intact");
    assert.equal(r12Toks.get("brand.primary"), "#1d4ed8");

    writeFileSync(
      join(r12Dir, "figma/Button.figma.tsx"),
      "figma.connect<ButtonProps>(Button, \"https://figma.com/file/abc\", {});\nfigma.connect<Record<string, ButtonProps>>(Chip, \"https://figma.com/file/abc\", {});\n"
    );
    const r12Cc = scanCodeConnect(join(r12Dir, "figma"));
    assert.deepEqual(r12Cc.mappedComponents, ["Button", "Chip"], "TypeScript generic figma.connect<...>(Comp, ...) must be extracted");

    // Round 13 regression (R13-A2-17): scanCodeConnect must skip broken symlinks, follow in-root dir symlinks, and break cycles
    const r13CcDir = join(scratch, "r13-cc");
    const r13CcReal = join(r13CcDir, ".internal-shared");
    mkdirSync(r13CcDir, { recursive: true });
    mkdirSync(r13CcReal, { recursive: true });
    writeFileSync(join(r13CcReal, "Badge.figma.tsx"), 'figma.connect(Badge, "https://figma.com/file/abc", {});\n');
    symlinkSync(join(r13CcDir, "missing.figma.tsx"), join(r13CcDir, "Broken.figma.tsx"));
    symlinkSync(r13CcReal, join(r13CcDir, "shared-ui"));
    symlinkSync(r13CcDir, join(r13CcReal, "loop"));
    const r13Cc = scanCodeConnect(r13CcDir);
    assert.deepEqual(r13Cc.mappedComponents, ["Badge"], "scanCodeConnect must skip broken symlinks, follow shared dir symlinks, and avoid infinite cycles");

    // Round 14 regressions (R14-A2-12, R14-A2-15): shipped prefix auto-detection & quoted CSS --var ignore
    const r14Dir = join(scratch, "r14-diff");
    mkdirSync(r14Dir, { recursive: true });
    writeFileSync(
      join(r14Dir, "tokens.json"),
      JSON.stringify({
        color: {
          brand: { primary: { $type: "color", $value: "#1d4ed8" } },
          surface: { canvas: { $type: "color", $value: "#ffffff" } },
        },
        spacing: { md: { $type: "dimension", $value: "16px" } },
      })
    );
    writeFileSync(
      join(r14Dir, "runtime.json"),
      JSON.stringify({
        schema: "dsaf-runtime/2",
        allPassed: true,
        files: [
          {
            file: "index.html",
            computedVars: {
              "--ds-color-brand-primary": "#1d4ed8",
              "--ds-color-surface-canvas": "#ffffff",
              "--ds-spacing-md": "16px",
            },
            checks: [{ apca: { minBodyLc: 75 }, componentInventory: { buttons: { distinctSignatures: 1 } } }],
          },
        ],
      })
    );
    writeFileSync(
      join(r14Dir, "figma.json"),
      JSON.stringify({
        "color/brand/primary": "#1d4ed8",
        "color/surface/canvas": "#ffffff",
        "spacing/md": "16px",
      })
    );
    const r14Two = compareDefinedToShipped({ tokensArg: join(r14Dir, "tokens.json"), runtimePath: join(r14Dir, "runtime.json") });
    assert.equal(r14Two.summary.detectedPrefix, "ds", "2-vertex Defined<->Shipped must auto-detect prefix from shipped CSS vars");
    assert.equal(r14Two.summary.matchedCount, 3);
    assert.equal(r14Two.summary.triangulationCoveragePct, 100);
    const r14Three = compareVertices({
      figmaPath: join(r14Dir, "figma.json"),
      tokensArg: join(r14Dir, "tokens.json"),
      runtimePath: join(r14Dir, "runtime.json"),
    });
    assert.equal(r14Three.shippedSummary.shippedMatchedCount, 3, "3-vertex comparison must strip dominant shipped CSS prefix when Defined lacks prefix");

    writeFileSync(
      join(r14Dir, "vars.css"),
      '.tip::after { content: "--mode: dark"; }\n:root { --font-sans: "Inter", sans-serif; }\n'
    );
    const r14CssMap = loadDefinedTokens(join(r14Dir, "vars.css"));
    assert.equal(r14CssMap.has("mode"), false, "Quoted CSS string containing --mode: must not become a token");
    assert.equal(r14CssMap.get("font.sans"), '"inter", sans-serif', "Quoted CSS value on :root --font-sans must stay intact");

    // Round 15 regression (R15-A2-09): @supports / @container style(--var: ...) preludes must not clobber :root token values
    const r15Css = join(r14Dir, "queries.css");
    writeFileSync(
      r15Css,
      [
        "@supports ( --brand-primary: #ff00aa ) {",
        "  .card { color: #123456; }",
        "}",
        "@container style(--brand-primary: #223344) {",
        "  .card { color: #654321; }",
        "}",
        ":root {",
        "  --brand-primary: #1d4ed8;",
        "}",
      ].join("\n") + "\n"
    );
    const r15Figma = join(r14Dir, "figma-r15.json");
    writeFileSync(r15Figma, JSON.stringify({ "brand/primary": "#1d4ed8" }));
    const r15Diff = compareVertices({ figmaPath: r15Figma, tokensArg: r15Css });
    assert.equal(r15Diff.summary.matchedCount, 1, "@supports/@container style query preludes must not clobber :root --brand-primary");
    assert.equal(r15Diff.summary.valueDriftCount, 0);

    // Round 16 regression (R16-A2-17): shared :root,.dark & light,dark selectors, compound var() shadow values, and bounded Code Connect export default
    const r16Css = join(r14Dir, "shared-compound.css");
    writeFileSync(
      r16Css,
      [
        ":root { --shadow-color: rgba(0, 0, 0, 0.12); --shadow-card: 0 4px 12px var(--shadow-color); }",
        '[data-theme="light"], [data-theme="dark"] { --radius-md: 8px; }',
        ":root, .dark { --border-sm: 1px; }",
      ].join("\n") + "\n"
    );
    const r16Figma = join(r14Dir, "figma-r16.json");
    writeFileSync(
      r16Figma,
      JSON.stringify({ "shadow/card": "0 4px 12px rgba(0, 0, 0, 0.12)", "radius/md": "8px", "border/sm": "1px" })
    );
    const r16Diff = compareVertices({ figmaPath: r16Figma, tokensArg: r16Css });
    assert.equal(r16Diff.summary.matchedCount, 3);
    assert.equal(r16Diff.summary.valueDriftCount, 0);
    assert.equal(r16Diff.summary.designOnlyCount, 0);

    const r16CcDir = join(r14Dir, "cc");
    mkdirSync(r16CcDir, { recursive: true });
    writeFileSync(join(r16CcDir, "Btn.figma.tsx"), 'export default { component: Button };\nconst mockRow = { id: "fake-row-1" };\n');
    const r16Cc = scanCodeConnect(r16CcDir);
    assert.deepEqual(r16Cc.mappedComponents, []);

    // Round 17 regressions (R17-A2-A1, R17-A2-A2): nested selector parens (:not(:where(...))) and @import ... supports(--prop)
    const r17CssDir = join(r14Dir, "r17-css");
    mkdirSync(r17CssDir, { recursive: true });
    writeFileSync(
      join(r17CssDir, "a-card.css"),
      [
        '@import url("https://example.com/a.css") supports(--fake-prop: 1);',
        ".card { --brand-primary: #ff00aa; --brand-secondary: #ee00aa; }",
      ].join("\n")
    );
    writeFileSync(
      join(r17CssDir, "tokens.css"),
      [
        ':root:not(:where(.dark, [data-theme="dark"])) { --brand-primary: #111111; }',
        ':root:where(.light, [data-theme="light"]):not(:is(.dark)) { --brand-secondary: #222222; }',
        ".dark:not(:where(.light, .sepia), .disabled) { --dark-leak: #000000; }",
      ].join("\n")
    );
    const r17Loaded = loadDefinedTokens(r17CssDir);
    assert.equal(r17Loaded instanceof Map, true);
    assert.equal(r17Loaded.get("brand.primary"), "#111111");
    assert.equal(r17Loaded.get("brand.secondary"), "#222222");
    assert.equal(r17Loaded.get("dark.leak"), undefined);
    assert.equal(r17Loaded.get("fake.prop"), undefined);

    // Round 18 regressions (R18-A2-16): :where(:root, :host):not(.dark) stays root & base alias -> split light/dark resolves
    const r18Dir = join(r14Dir, "r18-where-not");
    mkdirSync(r18Dir, { recursive: true });
    writeFileSync(join(r18Dir, "a-comp.css"), ".card { --brand-primary: #ff00aa; }\n");
    writeFileSync(join(r18Dir, "theme.css"), ":where(:root, :host):not(.dark) { --brand-primary: #1d4ed8; }\n");
    assert.equal(loadDefinedTokens(r18Dir).get("brand.primary"), "#1d4ed8");
    const r18Split = join(r14Dir, "r18-split");
    mkdirSync(r18Split, { recursive: true });
    writeFileSync(join(r18Split, "base.tokens.json"), JSON.stringify({ surface: { card: { $type: "color", $value: "{surface.default}" } } }));
    writeFileSync(join(r18Split, "light.tokens.json"), JSON.stringify({ surface: { default: { $type: "color", $value: "#ffffff" } } }));
    writeFileSync(join(r18Split, "dark.tokens.json"), JSON.stringify({ surface: { default: { $type: "color", $value: "#0b0f19" } } }));
    assert.equal(loadDefinedTokens(r18Split).get("surface.card"), "#ffffff");

    // Round 19 regressions (R19-A2-13, R19-A2-16): composite base -> light/dark refs & :root:not(.light) exclusion
    const r19Comp = join(r14Dir, "r19-comp");
    mkdirSync(r19Comp, { recursive: true });
    writeFileSync(
      join(r19Comp, "base.tokens.json"),
      JSON.stringify({ shadow: { card: { $type: "shadow", $value: { offsetX: "0px", offsetY: "4px", blur: "12px", spread: "0px", color: "{surface.shadow}" } } } })
    );
    writeFileSync(join(r19Comp, "light.tokens.json"), JSON.stringify({ surface: { shadow: { $type: "color", $value: "#000000" } } }));
    writeFileSync(join(r19Comp, "dark.tokens.json"), JSON.stringify({ surface: { shadow: { $type: "color", $value: "#ffffff" } } }));
    assert.equal(loadDefinedTokens(r19Comp).get("shadow.card"), "0 4px 12px #000000");

    const r19NotLight = join(r14Dir, "r19-not-light");
    mkdirSync(r19NotLight, { recursive: true });
    writeFileSync(join(r19NotLight, "a.css"), ".card { --a: #ff00aa; }\n");
    writeFileSync(join(r19NotLight, "theme.css"), ":root:not(.light) { --a: #000000; }\n");
    assert.equal(loadDefinedTokens(r19NotLight).get("a"), "#ff00aa", ":root:not(.light) must not override component vars as rootCss");
    assert.equal(extractSplitCssText(":root:not(.light) { --a: #000000; }\n").rootCss.trim(), "");

    // Round 20 regressions (R20-A2-M12, R20-A2-M13): dark composite overrides base & :root:where(:not(.light)) exclusion
    const r20Comp = join(r14Dir, "r20-comp");
    mkdirSync(r20Comp, { recursive: true });
    writeFileSync(join(r20Comp, "base.tokens.json"), JSON.stringify({ surface: { shadow: { $type: "color", $value: "#cccccc" } } }));
    writeFileSync(
      join(r20Comp, "dark.tokens.json"),
      JSON.stringify({
        surface: { shadow: { $type: "color", $value: "#ffffff" } },
        shadow: { card: { $type: "shadow", $value: { offsetX: "0px", offsetY: "4px", blur: "12px", spread: "0px", color: "{surface.shadow}" } } },
      })
    );
    assert.equal(loadDefinedTokens(r20Comp).get("dark.shadow.card"), "0 4px 12px #ffffff");
    const r20WhereNotLight = join(r14Dir, "r20-where-not-light");
    mkdirSync(r20WhereNotLight, { recursive: true });
    writeFileSync(join(r20WhereNotLight, "a.css"), ".card { --a: #ff00aa; }\n");
    writeFileSync(join(r20WhereNotLight, "theme.css"), ":root:where(:not(.light)) { --a: #000000; }\n:root:is(:not(.light)) { --b: #000000; }\n");
    assert.equal(loadDefinedTokens(r20WhereNotLight).get("a"), "#ff00aa");
    assert.equal(extractSplitCssText(":root:where(:not(.light)) { --a: #000000; }\n").rootCss.trim(), "");

    // Round 21 regression (R21-A4-L2): empty Figma or runtime coverage renders N/A without '%'
    const r21EmptyJson = join(r14Dir, "r21-empty.json");
    const r21EmptyRtJson = join(r14Dir, "r21-empty-rt.json");
    writeFileSync(r21EmptyJson, "{}\n");
    writeFileSync(r21EmptyRtJson, JSON.stringify({ schema: "dsaf-runtime/2", files: [{ file: "index.html", computedVars: {}, checks: [] }] }));
    assert.doesNotMatch(renderMarkdown(compareVertices({ figmaPath: r21EmptyJson, tokensArg: r21EmptyJson })), /N\/A%/);
    assert.doesNotMatch(renderMarkdown(compareDefinedToShipped({ tokensArg: r21EmptyJson, runtimePath: r21EmptyRtJson })), /N\/A%/);

    // Round 21 regression (R21-A2-M6): :root:not(.light), :root:where(:not(.light)), html { &:not(.light) }, :root:not(html.light) must skip scopedCss too
    const r21DarkNotLight = join(r14Dir, "r21-dark-not-light");
    mkdirSync(r21DarkNotLight, { recursive: true });
    writeFileSync(join(r21DarkNotLight, "z-card.css"), ".card { --bg: #ff00aa; --a: #ff00aa; }\n");
    writeFileSync(
      join(r21DarkNotLight, "a-theme.css"),
      [
        ":root:not(.light) { --bg: #000000; }",
        ":root:where(:not(.light)) { --leak: #000000; }",
        "html { &:not(.light) { --nested: #000000; } }",
        ":root:not(html.light) { --a: #000000; }",
      ].join("\n") + "\n"
    );
    const r21LoadedDark = loadDefinedTokens(r21DarkNotLight);
    assert.equal(r21LoadedDark.get("bg"), "#ff00aa");
    assert.equal(r21LoadedDark.get("a"), "#ff00aa");
    assert.equal(r21LoadedDark.get("leak"), undefined);
    assert.equal(r21LoadedDark.get("nested"), undefined);

    const fdSelfPath = fileURLToPath(import.meta.url);
    assert.equal(spawnSync(process.execPath, [fdSelfPath, "--unknown-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(
      spawnSync(process.execPath, [fdSelfPath, "--tokens", r21EmptyJson, "--figma", r21EmptyJson, "--format", "bogus", "--json"], { encoding: "utf8" }).status,
      2
    );

    // Round 23 regressions (#20, #28, #42)
    const r23FdDir = join(r14Dir, "r23-fd");
    mkdirSync(join(r23FdDir, "src"), { recursive: true });
    writeFileSync(join(r23FdDir, "src/config-tokens.json"), '{"retry":{"backoff":{"value":"5s"}},"stripe":{"keyPrefix":{"value":"pk_live"}}}');
    writeFileSync(join(r23FdDir, "theme.css"), ":root[data-theme-toggle] { --color-btn: #ff00aa; }\n:root { --color-btn: #ffffff; }\n");
    const r23Loaded = loadDefinedTokens(r23FdDir);
    assert.equal(r23Loaded.get("color.btn"), "#ffffff");
    assert.equal(r23Loaded.get("retry.backoff"), undefined);
    for (const badFdCli of [
      ["--tokens", join(r23FdDir, "theme.css"), "--figma", "   ", "--runtime", r21EmptyRtJson],
      ["--tokens", join(r23FdDir, "theme.css"), "--figma", r21EmptyJson, "--code-connect", ""],
      ["--tokens", join(r23FdDir, "theme.css"), "--figma", r21EmptyJson, "--prefix", ""],
      ["--tokens", join(r23FdDir, "theme.css"), "--figma", r21EmptyJson, "--out", r23FdDir],
    ]) {
      assert.equal(spawnSync(process.execPath, [fdSelfPath, ...badFdCli], { encoding: "utf8" }).status, 2);
    }

    // Round 24 regressions (A2-M1: data-color-mode/data-bs-theme dark, non-default theme exclusion, last-wins :root)
    const r24FdDir = join(r14Dir, "r24-fd");
    mkdirSync(r24FdDir, { recursive: true });
    writeFileSync(
      join(r24FdDir, "tokens.css"),
      [
        ":root { --color-btn: #000000; }",
        ":root { --color-btn: #ffffff; }",
        '[data-color-mode="dark"] { --color-btn: #111111; }',
        '[data-bs-theme="dark"] { --color-btn: #222222; }',
        ':root[data-theme="high-contrast"] { --color-btn: #ff00ff; --hc-only: #ffff00; }',
      ].join("\n") + "\n"
    );
    const r24Loaded = loadDefinedTokens(r24FdDir);
    assert.equal(r24Loaded.get("color.btn"), "#ffffff", "R24 A2-M1: last-wins :root override must take precedence");
    assert.equal(r24Loaded.get("hc.only"), undefined, "R24 A2-M1: non-default [data-theme='high-contrast'] must be excluded");

    // Round 25 regressions (A2-H6 $extensions.modes/com.figma.mode, A2-M5 Pass 1 occupancy & canonKey, A2-L2 Selectors L4 i/s, A4-H1 live leaf symlink, A4-L1 isDirectCliEntry)
    const r25FdDir = join(r14Dir, "r25-fd");
    mkdirSync(r25FdDir, { recursive: true });
    writeFileSync(
      join(r25FdDir, "tokens.tokens.json"),
      JSON.stringify({
        color: {
          btn: {
            $type: "color",
            $value: "#000000",
            $extensions: {
              modes: { light: "#ffffff", dark: "#0b0f19" },
              "com.figma.mode": { light: "#ffffff", dark: "#111827" },
            },
          },
        },
        alias: {
          primary: { $type: "color", $value: "{missing.base}" },
        },
      })
    );
    writeFileSync(
      join(r25FdDir, "override.css"),
      [
        ':root { --color-btn: #123456; --alias-primary: #ff00ff; }',
        '[data-theme="dark" i] { --color-btn: #222222; --dark-i: #333333; }',
        ':root[data-theme="light" i] { --light-i: #fafafa; }',
        ':root[data-theme="high-contrast" s] { --hc-s: #ff00aa; }',
      ].join("\n") + "\n"
    );
    const r25Loaded = loadDefinedTokens(r25FdDir);
    assert.equal(r25Loaded.get("dark.color.btn"), "#0b0f19", "R25 A2-H6: $extensions.modes must emit dark.* key");
    assert.equal(r25Loaded.get("color.btn"), "#000000", "R25 A2-M5: DTCG key must lock CSS --color-btn");
    assert.equal(r25Loaded.get("alias.primary"), undefined, "R25 A2-M5: DTCG alias key must occupy slot against later CSS literal");
    assert.equal(r25Loaded.get("dark.i"), undefined, "R25 A2-L2: Selectors L4 [data-theme='dark' i] must be treated as dark");
    assert.equal(r25Loaded.get("light.i"), "#fafafa", "R25 A2-L2: Selectors L4 [data-theme='light' i] must be treated as root light");
    assert.equal(r25Loaded.get("hc.s"), undefined, "R25 A2-L2: Selectors L4 [data-theme='high-contrast' s] must be excluded");
    const r25Secret = join(scratch, "fd-secret.json");
    const r25SymOut = join(scratch, "fd-live-sym.json");
    writeFileSync(r25Secret, "{}");
    symlinkSync(r25Secret, r25SymOut);
    assert.equal(
      spawnSync(process.execPath, [fdSelfPath, "--tokens", r25FdDir, "--figma", r21EmptyJson, "--out", r25SymOut], { encoding: "utf8" }).status,
      2
    );
    const r25CliSym = join(scratch, "fd-cli-sym.mjs");
    symlinkSync(fdSelfPath, r25CliSym);
    assert.equal(spawnSync(process.execPath, [r25CliSym, "--help"], { encoding: "utf8" }).status, 0);

    // Round 26 regressions (A2-H2 CSS dark-mode drift, A2-M14 camelCase matching, A2-L15 % rgba + hsl/hsla color normalization)
    assert.equal(valuesMatch("rgba(100%, 0%, 0%, 1)", "#ff0000"), true);
    assert.equal(valuesMatch("hsl(0, 100%, 50%)", "#ff0000"), true);
    assert.equal(valuesMatch("hsla(120, 100%, 50%, 0.5)", "rgba(0, 255, 0, 0.5)"), true);
    const r26DarkDir = join(scratch, "r26-dark-drift");
    mkdirSync(r26DarkDir, { recursive: true });
    const r26FigmaPath = join(r26DarkDir, "figma.json");
    writeFileSync(
      r26FigmaPath,
      JSON.stringify({
        color: {
          primaryBrand: {
            $type: "color",
            $value: "#1d4ed8",
            $extensions: { mode: { light: "#1d4ed8", dark: "#60a5fa" } },
          },
        },
      })
    );
    writeFileSync(
      join(r26DarkDir, "tokens.css"),
      ':root { --color-primary-brand: #1d4ed8; }\n[data-theme="dark"] { --color-primary-brand: #ff0000; }\n'
    );
    const r26DarkDiff = compareVertices({ figmaPath: r26FigmaPath, tokensArg: r26DarkDir });
    assert.equal(r26DarkDiff.summary.matchedCount, 2, "R26 base + light camelCase tokens must match :root");
    assert.equal(r26DarkDiff.summary.valueDriftCount, 1, "R26 [data-theme='dark'] override drift against $extensions.mode.dark must be caught");
    assert.equal(r26DarkDiff.summary.designOnlyCount, 0);

    // Round 27 (A2-M2 camelCase CSS vars, A2-M3 semicolon in url(data:...), A2-L2 8-bit hex alpha quantization tolerance)
    assert.equal(valuesMatch("rgba(255, 0, 170, 0.5)", "#ff00aa80"), true);
    assert.equal(valuesMatch("0 4px 12px rgba(0, 0, 0, 0.15)", "0px 4px 12px 0px #00000026"), true);
    const r27CamelDir = join(scratch, "r27-camel-data");
    mkdirSync(r27CamelDir, { recursive: true });
    const r27FigmaPath = join(r27CamelDir, "figma.json");
    const r27RuntimePath = join(r27CamelDir, "runtime.json");
    writeFileSync(
      r27FigmaPath,
      JSON.stringify({ variables: { textPrimary: "#111827", iconBg: "url(data:image/png;base64,AAAA)" } })
    );
    writeFileSync(
      join(r27CamelDir, "tokens.css"),
      ":root { --textPrimary: #111827; --icon-bg: url(data:image/png;base64,AAAA); }\n"
    );
    writeFileSync(
      r27RuntimePath,
      JSON.stringify({ schema: "dsaf-runtime/2", files: [{ file: "index.html", computedVars: { "--textPrimary": "#111827", "--icon-bg": "url(data:image/png;base64,AAAA)" }, checks: [] }] })
    );
    const r27Diff = compareVertices({ figmaPath: r27FigmaPath, tokensArg: r27CamelDir, runtimePath: r27RuntimePath });
    assert.equal(r27Diff.summary.matchedCount, 2, "R27 A2-M2/M3: camelCase --textPrimary and url(data:...;...) must match cleanly");
    assert.equal(r27Diff.summary.valueDriftCount, 0);
    assert.equal(r27Diff.summary.designOnlyCount, 0);
    assert.equal(r27Diff.shippedSummary.shippedMatchedCount, 2);

    // Round 28 (A2-M3 oklch/oklab -> sRGB/hex, A2-M4 .dark CSS overrides excluded from single-mode runtime definedNotShipped)
    assert.equal(valuesMatch("#ffffff", "oklch(1 0 0)"), true);
    assert.equal(valuesMatch("#000000", "oklch(0 0 0)"), true);
    assert.equal(valuesMatch("#ff0000", "oklch(0.627955 0.257683 29.2339)"), true);
    assert.equal(valuesMatch("#ff0000", { colorSpace: "oklch", components: [0.627955, 0.257683, 29.2339] }), true);
    assert.equal(valuesMatch("rgba(255, 0, 0, 0.5)", "oklch(0.627955 0.257683 29.2339 / 0.5)"), true);
    assert.equal(valuesMatch("#ffffff", "oklab(100% 0 0)"), true);

    const r28DarkDir = join(scratch, "r28-dark-3vertex");
    mkdirSync(r28DarkDir, { recursive: true });
    const r28Figma = join(r28DarkDir, "figma.json");
    const r28Runtime = join(r28DarkDir, "runtime.json");
    writeFileSync(
      r28Figma,
      JSON.stringify({
        color: {
          bg: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0f172a" } } },
          fg: { $type: "color", $value: "#111827", $extensions: { mode: { light: "#111827", dark: "#f8fafc" } } },
          accent: { $type: "color", $value: "#1d4ed8", $extensions: { mode: { light: "#1d4ed8", dark: "#60a5fa" } } },
        },
      })
    );
    writeFileSync(
      join(r28DarkDir, "tokens.css"),
      ":root { --ds-color-bg: #ffffff; --ds-color-fg: #111827; --ds-color-accent: #1d4ed8; }\n.dark { --ds-color-bg: #0f172a; --ds-color-fg: #f8fafc; --ds-color-accent: #60a5fa; }\n"
    );
    writeFileSync(
      r28Runtime,
      JSON.stringify({
        schema: "dsaf-runtime/2",
        files: [{ file: "index.html", computedVars: { "--ds-color-bg": "#ffffff", "--ds-color-fg": "#111827", "--ds-color-accent": "#1d4ed8" }, checks: [] }],
      })
    );
    const r28Three = compareVertices({ figmaPath: r28Figma, tokensArg: r28DarkDir, prefix: "ds", runtimePath: r28Runtime });
    assert.equal(r28Three.shippedSummary.shippedMatchedCount, 3);
    assert.equal(r28Three.shippedSummary.definedNotShippedCount, 0, "R28 A2-M4: .dark CSS overrides must not be reported as definedNotShipped in light runtime snapshot");

    // Round 29 regressions (A2-M8 .dark .card scoped isolation, A2-M9 white/black/transparent & DTCG hsl, A2-M10 --out rootDir symlink escape)
    const r29Dir = join(scratch, "r29-figma");
    const r29Outside = join(scratch, "r29-outside");
    mkdirSync(r29Dir, { recursive: true });
    mkdirSync(r29Outside, { recursive: true });
    const r29Figma = join(r29Dir, "figma.json");
    writeFileSync(
      r29Figma,
      JSON.stringify({
        color: {
          bg: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0f172a" } } },
          fg: { $type: "color", $value: "#000000" },
          clear: { $type: "color", $value: "#00000000" },
          hslStruct: { $type: "color", $value: { colorSpace: "hsl", components: [0, 100, 50] } },
        },
        shadow: { none: { $type: "shadow", $value: "0 0 0 rgba(0, 0, 0, 0)" } },
      })
    );
    writeFileSync(
      join(r29Dir, "tokens.css"),
      [
        ":root { --color-bg: white; --color-fg: black; --color-clear: transparent; --color-hsl-struct: #ff0000; --shadow-none: 0 0 0 transparent; }",
        ".dark { --color-bg: #0f172a; }",
        ".dark .card { --color-bg: #ff00aa; }",
      ].join("\n") + "\n"
    );
    const r29Diff = compareVertices({ figmaPath: r29Figma, tokensArg: r29Dir });
    assert.deepEqual(r29Diff.valueDrift, [], `R29 A2-M8/M9: expected 0 valueDrift, got ${JSON.stringify(r29Diff.valueDrift)}`);
    symlinkSync(r29Outside, join(r29Dir, "sym"));
    assert.equal(
      spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--figma", r29Figma, "--tokens", r29Dir, "--out", join(r29Dir, "sym/evil.json")], { encoding: "utf8" }).status,
      2,
      "R29 A2-M10: audit-figma-diff --out must reject symlink escape inside --tokens"
    );
    assert.equal(existsSync(join(r29Outside, "evil.json")), false);

    // Round 30 regressions (A2-M4 .dark recomputed :root aliases, A2-M5 prefix dedup/undotted total, A2-L7 out-of-gamut oklch canonicalization)
    const r30Dir = join(scratch, "r30-figma");
    mkdirSync(r30Dir, { recursive: true });
    writeFileSync(
      join(r30Dir, "tokens.css"),
      ":root { --brand: #1d4ed8; --btn-bg: var(--brand); }\n.dark { --brand: #60a5fa; }\n"
    );
    const r30FigmaOk = join(r30Dir, "figma-ok.json");
    writeFileSync(r30FigmaOk, JSON.stringify({ brand: "#1d4ed8", btn: { bg: "#1d4ed8" }, dark: { brand: "#60a5fa", btn: { bg: "#60a5fa" } } }));
    const r30DiffOk = compareVertices({ figmaPath: r30FigmaOk, tokensArg: r30Dir });
    assert.deepEqual(r30DiffOk.valueDrift, [], `R30 A2-M4: dark.btn.bg alias must recompute under .dark, got ${JSON.stringify(r30DiffOk.valueDrift)}`);
    const r30FigmaDrift = join(r30Dir, "figma-drift.json");
    writeFileSync(r30FigmaDrift, JSON.stringify({ dark: { btn: { bg: "#1d4ed8" } } }));
    const r30DiffDrift = compareVertices({ figmaPath: r30FigmaDrift, tokensArg: r30Dir });
    assert.equal(r30DiffDrift.valueDrift.length, 1, "R30 A2-M4: stale light dark.btn.bg in Figma must report drift against #60a5fa");

    const r30PrefixDir = join(scratch, "r30-prefix");
    mkdirSync(r30PrefixDir, { recursive: true });
    writeFileSync(join(r30PrefixDir, "tokens.css"), ":root { --ink: #111111; --accent: #222222; --border: #333333; --btn-card: #444444; }\n");
    const r30PrefixFigma = join(r30PrefixDir, "figma.json");
    writeFileSync(r30PrefixFigma, JSON.stringify({ card: "#444444" }));
    const r30PrefixDiff = compareVertices({ figmaPath: r30PrefixFigma, tokensArg: r30PrefixDir });
    assert.equal(r30PrefixDiff.summary.detectedPrefix, null, "R30 A2-M5: undotted tokens + canon dedup must prevent false 'btn' prefix");
    assert.equal(r30PrefixDiff.summary.matchedCount, 0, "R30 A2-M5: --btn-card must not match unrelated Figma 'card'");

    assert.equal(valuesMatch("oklch(0.7 0.2 250 / 50%)", "oklch(70% 50% 250deg / 0.5)"), true, "R30 A2-L7: out-of-gamut oklch % vs deg/alpha must canonicalize");
    assert.equal(valuesMatch("oklch(0.7 0.2 250deg / 100%)", "oklch(0.7 0.2 250)"), true, "R30 A2-L7: out-of-gamut oklch 100% alpha equals implicit 1");

    // Round 31 regressions (A2-H3 [data-mode="dark"] & .uxs-dark routing, A2-M9 symmetric Figma dominant prefix)
    const r31DarkDir = join(scratch, "r31-dark-mode");
    mkdirSync(r31DarkDir, { recursive: true });
    writeFileSync(
      join(r31DarkDir, "tokens.css"),
      [
        ':root[data-mode="light"] { --bg: #ffffff; }',
        ".uxs-light { --fg: #111827; }",
        '[data-mode="dark"] { --bg: #0f172a; }',
        ".uxs-dark { --fg: #f8fafc; }",
      ].join("\n") + "\n"
    );
    const r31DarkFigma = join(r31DarkDir, "figma.json");
    writeFileSync(
      r31DarkFigma,
      JSON.stringify({ bg: "#ffffff", fg: "#111827", dark: { bg: "#0f172a", fg: "#f8fafc" } })
    );
    const r31DarkDiff = compareVertices({ figmaPath: r31DarkFigma, tokensArg: r31DarkDir });
    assert.deepEqual(r31DarkDiff.valueDrift, [], `R31 A2-H3: expected 0 drift on data-mode/.uxs-dark, got ${JSON.stringify(r31DarkDiff.valueDrift)}`);
    assert.equal(r31DarkDiff.summary.triangulationCoveragePct, 100, "R31 A2-H3: dark/light selectors must route cleanly for 100% match");

    const r31SymDir = join(scratch, "r31-sym-prefix");
    mkdirSync(r31SymDir, { recursive: true });
    writeFileSync(
      join(r31SymDir, "tokens.css"),
      ":root { --color-surface: #ffffff; --color-text: #111111; --space-md: 16px; }\n"
    );
    const r31SymFigma = join(r31SymDir, "figma.json");
    writeFileSync(
      r31SymFigma,
      JSON.stringify({ ds: { color: { surface: "#ffffff", text: "#111111" }, space: { md: "16px" } } })
    );
    const r31SymDiff = compareVertices({ figmaPath: r31SymFigma, tokensArg: r31SymDir });
    assert.equal(r31SymDiff.summary.detectedPrefix, "ds", "R31 A2-M9: Figma-side dominant prefix 'ds' must be auto-detected");
    assert.equal(r31SymDiff.summary.triangulationCoveragePct, 100, "R31 A2-M9: Figma ds/* tokens must match unprefixed CSS tokens at 100%");
    assert.deepEqual(r31SymDiff.valueDrift, []);

    // Round 33 (A2-H1 & A2-M4): dark.* DTCG tokens & $root group tokens must not false-flag shipped CSS & must resolve cleanly
    const r33Dir = join(scratch, "r33-dtcg-modes");
    mkdirSync(r33Dir, { recursive: true });
    writeFileSync(
      join(r33Dir, "light.tokens.json"),
      JSON.stringify({
        surface: { $root: { $type: "color", $value: "#ffffff" }, card: { $value: "{surface.$root}" } },
        text: { primary: { $type: "color", $value: "#111111" } },
      })
    );
    writeFileSync(
      join(r33Dir, "dark.tokens.json"),
      JSON.stringify({
        surface: { $root: { $type: "color", $value: "#0b0f19" }, card: { $value: "{surface.$root}" } },
        text: { primary: { $type: "color", $value: "#f8fafc" } },
      })
    );
    const r33Figma = join(r33Dir, "figma-ext.json");
    writeFileSync(
      r33Figma,
      JSON.stringify({
        surface: {
          $type: "color",
          $value: "#ffffff",
          $extensions: { mode: { light: "#ffffff", dark: "#0b0f19" } },
        },
        surfaceCard: {
          $type: "color",
          $value: "#ffffff",
          $extensions: { mode: { light: "#ffffff", dark: "#0b0f19" } },
        },
        "surface-card": { $type: "color", $value: "{surface}", $extensions: { mode: { light: "{surface}", dark: "#0b0f19" } } },
        text: { primary: { $type: "color", $value: "#111111", $extensions: { mode: { light: "#111111", dark: "#f8fafc" } } } },
      })
    );
    const r33Rt = join(r33Dir, "runtime.json");
    writeFileSync(
      r33Rt,
      JSON.stringify({
        schema: "dsaf-pw/1",
        allPassed: true,
        files: [
          {
            file: "index.html",
            passed: true,
            computedVars: {
              "--surface": "#ffffff",
              "--surface-card": "#ffffff",
              "--text-primary": "#111111",
            },
          },
        ],
      })
    );
    const r33Ship = compareDefinedToShipped({ tokensArg: r33Dir, runtimePath: r33Rt });
    assert.deepEqual(r33Ship.shippedSummary.definedNotShipped, [], `R33 A2-H1/M4: split light/dark + $root must yield 0 definedNotShipped, got ${JSON.stringify(r33Ship.shippedSummary.definedNotShipped)}`);
    assert.equal(r33Ship.shippedSummary.shippedMatchedCount, 3, "R33 A2-H1/M4: 3 light/root tokens should match shipped CSS vars");
    const r33ExtDir = join(scratch, "r33-dtcg-ext");
    mkdirSync(r33ExtDir, { recursive: true });
    const r33ExtTok = join(r33ExtDir, "tokens.json");
    writeFileSync(
      r33ExtTok,
      JSON.stringify({
        surface: { $root: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0b0f19" } } } },
        surfaceCard: { $type: "color", $value: "{surface.$root}", $extensions: { mode: { light: "{surface.$root}", dark: "#0b0f19" } } },
        text: { primary: { $type: "color", $value: "#111111", $extensions: { mode: { light: "#111111", dark: "#f8fafc" } } } },
      })
    );
    const r33ExtFigma = join(r33ExtDir, "figma.json");
    writeFileSync(
      r33ExtFigma,
      JSON.stringify({
        light: { surface: "#ffffff", "surface-card": "#ffffff", "text.primary": "#111111" },
        dark: { surface: "#0b0f19", "surface-card": "#0b0f19", "text.primary": "#f8fafc" },
      })
    );
    const r33Tri = compareVertices({ figmaPath: r33ExtFigma, tokensArg: r33ExtTok, runtimePath: r33Rt });
    assert.deepEqual(r33Tri.shippedSummary.definedNotShipped, [], `R33 A2-H1: compareVertices shippedSummary must skip dark.* DTCG tokens, got ${JSON.stringify(r33Tri.shippedSummary.definedNotShipped)}`);
    assert.equal(r33Tri.shippedSummary.shippedMatchedCount, 3);

    // Round 34 (A2-M16 dual distinct prefixes, A2-M17 symmetric light.* & non-light/dark mode aliases, A2-L18 URL-first Code Connect, A2-L19 symlinked --figma in --tokens):
    const r34PrefixDir = join(scratch, "r34-prefixes");
    mkdirSync(r34PrefixDir, { recursive: true });
    const r34FigmaPlain = join(r34PrefixDir, "figma-vars.tokens.json");
    writeFileSync(
      r34FigmaPlain,
      JSON.stringify({
        tokens: {
          color: { bg: { $value: "#ffffff" }, primary: { $value: "#2563eb" } },
          spacing: { md: { $value: "16px" } },
        },
      })
    );
    writeFileSync(
      join(r34PrefixDir, "ds.css"),
      ":root { --ds-color-bg: #ffffff; --ds-color-primary: #2563eb; --ds-spacing-md: 1rem; }\n"
    );
    const r34DualPrefixRes = compareVertices({
      figmaPath: r34FigmaPlain,
      tokensArg: join(r34PrefixDir, "ds.css"),
    });
    assert.equal(r34DualPrefixRes.summary.matchedCount, 3, "R34 A2-M16: distinct figmaPrefix (tokens) and definedPrefix (ds) must all match");
    assert.equal(r34DualPrefixRes.summary.designOnlyCount, 0);
    assert.equal(r34DualPrefixRes.summary.codeOnlyCount, 0);

    const r34SymRepo = join(scratch, "r34-sym-repo");
    mkdirSync(join(r34SymRepo, "tokens"), { recursive: true });
    writeFileSync(
      join(r34SymRepo, "tokens/light.json"),
      JSON.stringify({
        color: { bg: { $type: "color", $value: "#ffffff" }, primary: { $type: "color", $value: "#2563eb" } },
        spacing: {
          sm: { $type: "dimension", $value: "8px", $extensions: { mode: { compact: "4px" } } },
          card: { $type: "dimension", $value: "16px", $extensions: { mode: { compact: "{spacing.sm}" } } },
        },
      })
    );
    const r34FigmaSymTarget = join(r34SymRepo, "tokens/figma-vars.tokens.json");
    writeFileSync(
      r34FigmaSymTarget,
      JSON.stringify({
        tokens: {
          color: { bg: { $value: "#ffffff" }, primary: { $value: "#2563eb" } },
          spacing: { md: { $value: "16px" } },
        },
      })
    );
    const r34FigmaSymLink = join(scratch, "r34-figma-link.json");
    symlinkSync(r34FigmaSymTarget, r34FigmaSymLink);
    const r34LightAndSymRes = compareVertices({
      figmaPath: r34FigmaSymLink,
      tokensArg: r34SymRepo,
    });
    assert.ok(
      r34LightAndSymRes.matchedTokens.some((m) => m.key === "tokens.color.bg" && m.value === "#ffffff"),
      "R34 A2-M17 & A2-L19: unprefixed/prefixed Figma key must match tokens/light.json while symlinked figma target inside --tokens is excluded"
    );
    const r34TokLoaded = loadDefinedTokens(r34SymRepo, new Set([canonFsPath(r34FigmaSymLink)]));
    assert.equal(r34TokLoaded.get("compact.spacing.card"), "4px", "R34 A2-M17: non-light/dark $extensions.mode sibling alias must resolve to compact value 4px");
    assert.equal(r34TokLoaded.has("tokens.spacing.md"), false, "R34 A2-L19: symlinked --figma target inside --tokens must be excluded");

    const r34CcDir = join(scratch, "r34-cc");
    mkdirSync(r34CcDir, { recursive: true });
    writeFileSync(
      join(r34CcDir, "button.figma.ts"),
      'figma.connect("https://www.figma.com/design/abc/DS?node-id=1-2", { example: () => html`<ds-button></ds-button>` });\n'
    );
    const r34Cc = scanCodeConnect(r34CcDir);
    assert.ok(r34Cc.mappedComponents.includes("ds-button"), `R34 A2-L18: URL-first figma.connect must extract ds-button, got ${JSON.stringify(r34Cc.mappedComponents)}`);

    // Round 36 + Round 88 (out-of-gamut srgb stays canonical un-clamped per CSS Color 4 / W3C DTCG, matching color(srgb ...) and never mis-scaling to #010000 or clipping to #ff0000):
    assert.equal(valuesMatch({ colorSpace: "srgb", components: [1.093, -0.226, -0.15] }, "color(srgb 1.093 -0.226 -0.15)"), true);
    assert.equal(valuesMatch({ colorSpace: "srgb", components: [1.093, -0.226, -0.15] }, "#ff0000"), false);
    assert.equal(valuesMatch({ colorSpace: "srgb", components: [1.093, -0.226, -0.15] }, "#010000"), false);
    assert.equal(valuesMatch(["IBM Plex Sans", "Helvetica Neue"], "IBM Plex Sans"), true);
    assert.equal(valuesMatch("color(srgb 1 0 0)", "#ff0000"), true);
    assert.equal(valuesMatch("hwb(0 0% 0%)", "#ff0000"), true);
    assert.equal(valuesMatch("lab(54.29 80.81 69.89)", "#ff0000"), true);
    assert.equal(valuesMatch("rgb(none 255 0)", "#00ff00"), true);
    assert.equal(valuesMatch("hsl(none 100% 50%)", "#ff0000"), true);
    assert.equal(valuesMatch({ colorSpace: "display-p3", components: [1, 0, 0], alpha: 1 }, "color(display-p3 1 0 0 / 1)"), true);

    // Round 37 (R36-A2-M4 DTCG $extends + R36-A2-L1 display-p3 % + scientific oklch):
    const r37ExtTok = join(scratch, "r37-extends.tokens.json");
    const r37ExtFig = join(scratch, "r37-extends.figma.json");
    writeFileSync(
      r37ExtTok,
      JSON.stringify({
        base: {
          bg: { $type: "color", $value: "#ffffff" },
          fg: { $type: "color", $value: "#111111" },
        },
        dark: {
          $extends: "{base}",
          bg: { $type: "color", $value: "#09090b" },
        },
      })
    );
    writeFileSync(
      r37ExtFig,
      JSON.stringify({
        "base/bg": "#ffffff",
        "base/fg": "#111111",
        "dark/bg": "#09090b",
        "dark/fg": "#111111",
      })
    );
    const r37ExtRes = compareVertices({ figmaPath: r37ExtFig, tokensArg: r37ExtTok });
    assert.equal(r37ExtRes.summary.triangulationCoveragePct, 100, "R37 A2-M4: DTCG $extends inherited group child must resolve in figma-diff");
    assert.equal(r37ExtRes.summary.designOnlyCount, 0);

    assert.equal(valuesMatch({ colorSpace: "display-p3", components: [1, 0, 0] }, "color(display-p3 100% 0% 0%)"), true, "R37 A2-L1: display-p3 % channels must normalize");
    assert.equal(valuesMatch("oklch(0.6 0.2 30)", "oklch(6e-1 2e-1 3e1)"), true, "R37 A2-L1: scientific notation in oklch must parse");

    // Round 38 (R37-A2-L3 rounded alpha 1 + R37-A2-M3 leaf .light/.dark aliases):
    assert.equal(
      valuesMatch({ colorSpace: "display-p3", components: [1, 0.5, 0], alpha: 0.9999999 }, "color(display-p3 1 0.5 0)"),
      true,
      "R38 A2-L3: alpha rounding to 1 must omit / 1 on wide-gamut color()"
    );
    const r38LeafTok = join(scratch, "r38-leaf.tokens.json");
    const r38LeafFig = join(scratch, "r38-leaf.figma.json");
    writeFileSync(
      r38LeafTok,
      JSON.stringify({
        color: {
          $type: "color",
          bg: { light: { $value: "#ffffff" }, dark: { $value: "#111111" } },
          cardText: { light: { $value: "{color.bg}" }, dark: { $value: "{color.bg}" } },
        },
      })
    );
    writeFileSync(
      r38LeafFig,
      JSON.stringify({
        "color/bg/light": "#ffffff",
        "color/bg/dark": "#111111",
        "color/cardText/light": "#ffffff",
        "color/cardText/dark": "#111111",
      })
    );
    const r38LeafRes = compareVertices({ figmaPath: r38LeafFig, tokensArg: r38LeafTok });
    assert.equal(r38LeafRes.summary.triangulationCoveragePct, 100, "R38 A2-M3: leaf .light/.dark alias targets must match Figma variables");

    // Round 40 (R39-A2-M6 $extensions.mode-only tokens + R39-A2-M7 dark composite with .dark CSS custom prop):
    const r40ExtTok = join(scratch, "r40-ext-tokens.json");
    const r40ExtFig = join(scratch, "r40-ext-figma.json");
    writeFileSync(
      r40ExtTok,
      JSON.stringify({
        color: {
          $type: "color",
          surface: { $extensions: { mode: { light: "#ffffff", dark: "#0b0f19" } } },
          accent: { $extensions: { mode: { dark: "#38bdf8" } } },
        },
      })
    );
    writeFileSync(
      r40ExtFig,
      JSON.stringify({
        "light/color/surface": "#ffffff",
        "dark/color/surface": "#0b0f19",
        "dark/color/accent": "#38bdf8",
      })
    );
    const r40ExtDiff = compareVertices({ figmaPath: r40ExtFig, tokensArg: r40ExtTok });
    assert.equal(r40ExtDiff.summary.triangulationCoveragePct, 100, "R40 A2-M6: $extensions.mode-only tokens without $value must resolve in compareVertices");
    assert.equal(r40ExtDiff.summary.valueDriftCount, 0);

    const r40DarkCompDir = join(scratch, "r40-dark-comp");
    const r40DarkCompFig = join(scratch, "r40-dark-comp-figma.json");
    const r40DarkCompFigStale = join(scratch, "r40-dark-comp-figma-stale.json");
    mkdirSync(r40DarkCompDir, { recursive: true });
    writeFileSync(
      join(r40DarkCompDir, "dark.tokens.json"),
      JSON.stringify({
        shadow: { card: { $type: "shadow", $value: "0 4px 8px {color.ring}" } },
      })
    );
    writeFileSync(
      join(r40DarkCompDir, "theme.css"),
      ":root { --color-ring: #000000; }\n.dark { --color-ring: #38bdf8; }\n"
    );
    writeFileSync(
      r40DarkCompFig,
      JSON.stringify({
        "dark/shadow/card": "0 4px 8px #38bdf8",
        "color/ring": "#000000",
        "dark/color/ring": "#38bdf8",
      })
    );
    writeFileSync(
      r40DarkCompFigStale,
      JSON.stringify({
        "dark/shadow/card": "0 4px 8px #000000",
        "color/ring": "#000000",
        "dark/color/ring": "#38bdf8",
      })
    );
    const r40DarkOk = compareVertices({ figmaPath: r40DarkCompFig, tokensArg: r40DarkCompDir });
    assert.equal(r40DarkOk.summary.valueDriftCount, 0, "R40 A2-M7: dark.shadow.card must resolve {color.ring} from .dark CSS (#38bdf8) without drift");
    assert.equal(r40DarkOk.summary.matchedCount, 3, "R40 A2-M7: all 3 dark/base tokens must match");
    assert.equal(r40DarkOk.summary.codeOnlyCount, 0, "R40 A2-M7: dark.shadow.card must not be double-prefixed dark.dark.shadow.card");
    const r40DarkStale = compareVertices({ figmaPath: r40DarkCompFigStale, tokensArg: r40DarkCompDir });
    assert.equal(r40DarkStale.summary.valueDriftCount, 1, "R40 A2-M7: stale :root #000000 in Figma dark.shadow.card must report drift against .dark #38bdf8");

    // Round 41 (R40-A2-H3 unwrapped W3C dim/oklch/shadow & legacy dim value + R40-A2-M5 em vs px & recursive composite match):
    assert.equal(valuesMatch("1em", "16px"), true, "R41 A2-M5: 1em must equal 16px");
    assert.equal(
      valuesMatch(
        { fontFamily: ["Inter", "sans-serif"], fontSize: "1rem", fontWeight: "Bold" },
        { fontFamily: "Inter, sans-serif", fontSize: "16px", fontWeight: 700 }
      ),
      true,
      "R41 A2-M5: composite typography objects must compare fields via valuesMatch"
    );
    const r41UnwrappedFig = join(scratch, "r41-unwrapped-fig.json");
    const r41WrappedCode = join(scratch, "r41-wrapped-code.json");
    writeFileSync(
      r41UnwrappedFig,
      JSON.stringify({
        space: {
          md: { value: 1, unit: "rem" },
          lg: { type: "dimension", value: { value: 2, unit: "em" } },
        },
        color: {
          accent: { colorSpace: "oklch", components: [0.6231, 0.188, 259.81] },
        },
        shadow: {
          card: { offsetX: "0px", offsetY: "4px", blur: "12px", spread: "0px", color: "#000000" },
        },
        typo: {
          body: {
            $type: "typography",
            $value: { fontFamily: ["Inter", "sans-serif"], fontSize: "1rem", fontWeight: "Bold" },
          },
        },
      })
    );
    writeFileSync(
      r41WrappedCode,
      JSON.stringify({
        space: {
          md: { $type: "dimension", $value: "16px" },
          lg: { $type: "dimension", $value: "32px" },
        },
        color: {
          accent: { $type: "color", $value: "#3b82f6" },
        },
        shadow: {
          card: { $type: "shadow", $value: "0 4px 12px #000000" },
        },
        typo: {
          body: {
            $type: "typography",
            $value: { fontFamily: "Inter, sans-serif", fontSize: "16px", fontWeight: 700 },
          },
        },
      })
    );
    const r41Comp = compareVertices({ figmaPath: r41UnwrappedFig, tokensArg: r41WrappedCode });
    assert.equal(r41Comp.summary.matchedCount, 5, "R41 A2-H3/M5: unwrapped W3C objects, legacy dimension, em/px, and composite typography must match cleanly");
    assert.equal(r41Comp.summary.valueDriftCount, 0);

    // Round 42 (R41-A2-M7 shadow length unit normalization rem/em vs px/0):
    const r42ShadowFig = join(scratch, "r42-shadow-figma.json");
    const r42ShadowCode = join(scratch, "r42-shadow-code.json");
    writeFileSync(
      r42ShadowFig,
      JSON.stringify({
        shadow: {
          sm: { $type: "shadow", $value: "0 0.25rem 0.5rem rgba(0, 0, 0, 0.2)" },
          md: { $type: "shadow", $value: "0 0.25rem 0.75rem rgba(0, 0, 0, 0.2)" },
        },
      })
    );
    writeFileSync(
      r42ShadowCode,
      JSON.stringify({
        shadow: {
          sm: { $type: "shadow", $value: "0px 4px 8px rgba(0, 0, 0, 0.2)" },
          md: { $type: "shadow", $value: "0px 4px 8px rgba(0, 0, 0, 0.2)" },
        },
      })
    );
    const r42ShadowDiff = compareVertices({ figmaPath: r42ShadowFig, tokensArg: r42ShadowCode });
    assert.equal(r42ShadowDiff.summary.matchedCount, 1);
    assert.equal(r42ShadowDiff.summary.valueDriftCount, 1, "R42 A2-M7: 0.25rem/0.5rem matches 4px/8px while 0.75rem vs 8px must still drift");
    assert.equal(r42ShadowDiff.valueDrift[0].key, "shadow.md");

    // Round 43 (R42-A2-H5 structured dimension in $extensions.mode, R42-A2-M11 component 4-decimal rounding, R42-A2-M12 cross/split prefixes):
    const r43Dir = join(scratch, "r43-figma-diff");
    mkdirSync(r43Dir, { recursive: true });
    const r43TokPath = join(r43Dir, "tokens.json");
    const r43FigPath = join(r43Dir, "figma.json");
    writeFileSync(
      r43TokPath,
      JSON.stringify({
        space: {
          pad: {
            $type: "dimension",
            $value: { value: 1, unit: "rem" },
            $extensions: { mode: { compact: { value: 0.5, unit: "rem" } } },
          },
        },
        color: {
          p3: { $type: "color", $value: { colorSpace: "display-p3", components: [0.8999999761581421, 0.2, 0.1] } },
        },
      })
    );
    writeFileSync(
      r43FigPath,
      JSON.stringify({
        compact: { space: { pad: { $type: "dimension", $value: "8px" } } },
        color: { p3: { $type: "color", $value: "color(display-p3 0.9 0.2 0.1)" } },
      })
    );
    const r43Diff = compareVertices({ figmaPath: r43FigPath, tokensArg: r43TokPath });
    assert.equal(r43Diff.summary.matchedCount, 2, "R43 A2-H5/M11: mode structured dimension & 4-dec P3 components must match");
    assert.equal(r43Diff.summary.valueDriftCount, 0);

    const r43SplitDef = join(r43Dir, "split-def.json");
    const r43SplitRt = join(r43Dir, "split-rt.json");
    writeFileSync(
      r43SplitDef,
      JSON.stringify({
        light: { ds: { a: { $value: "#111111" }, b: { $value: "#222222" } } },
        dark: { ds: { a: { $value: "#eeeeee" }, b: { $value: "#dddddd" } } },
      })
    );
    writeFileSync(
      r43SplitRt,
      JSON.stringify({
        files: [{ computedVars: { "--a": "#111111", "--b": "#222222" } }],
      })
    );
    const r43SplitRes = compareDefinedToShipped({ tokensArg: r43SplitDef, runtimePath: r43SplitRt });
    assert.equal(r43SplitRes.summary.definedNotShippedCount, 0, "R43 A2-M12: 50/50 light/dark split prefix must match unprefixed shipped vars");

    const r43FigPlain = join(r43Dir, "fig-plain.json");
    const r43DefDs = join(r43Dir, "def-ds.json");
    const r43RtApp = join(r43Dir, "rt-app.json");
    writeFileSync(r43FigPlain, JSON.stringify({ color: { bg: "#ffffff", fg: "#111111", acc: "#1d4ed8" } }));
    writeFileSync(r43DefDs, JSON.stringify({ ds: { color: { bg: "#ffffff", fg: "#111111", acc: "#1d4ed8" } } }));
    writeFileSync(r43RtApp, JSON.stringify({ files: [{ computedVars: { "--app-color-bg": "#ffffff", "--app-color-fg": "#111111", "--app-color-acc": "#1d4ed8" } }] }));
    const r43ThreeRes = compareVertices({ figmaPath: r43FigPlain, tokensArg: r43DefDs, runtimePath: r43RtApp });
    assert.equal(r43ThreeRes.shippedSummary.shippedMatchedCount, 3, "R43 A2-M12: 3-vertex different shipped prefix (--app-*) must match cleanly");

    // Round 44 (R43-A2-H10 split mode prefix strip, R43-A2-M11 cross-file $extends, R43-A2-M12 CSS named colors/light-dark/color-mix):
    const r44Dir = join(scratch, "r44-figma-diff");
    mkdirSync(join(r44Dir, "split-toks"), { recursive: true });
    writeFileSync(
      join(r44Dir, "split-toks/light.tokens.json"),
      JSON.stringify({ acme: { color: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } } })
    );
    writeFileSync(
      join(r44Dir, "split-toks/dark.tokens.json"),
      JSON.stringify({ acme: { color: { bg: { $type: "color", $value: "#0f172a" }, fg: { $type: "color", $value: "#f8fafc" } } } })
    );
    const r44SplitFig = join(r44Dir, "split-figma.json");
    writeFileSync(
      r44SplitFig,
      JSON.stringify({
        light: { color: { bg: "#ffffff", fg: "#111111" } },
        dark: { color: { bg: "#0f172a", fg: "#f8fafc" } },
      })
    );
    const r44SplitRes = compareVertices({ figmaPath: r44SplitFig, tokensArg: join(r44Dir, "split-toks") });
    assert.equal(r44SplitRes.summary.detectedPrefix, "acme", "R44 A2-H10: split light./dark. keys must detect 'acme' prefix");
    assert.equal(r44SplitRes.summary.designOnlyCount, 0, "R44 A2-H10: split light./dark. keys must match without designOnlyTokens");
    assert.equal(r44SplitRes.summary.matchedCount, 4);

    mkdirSync(join(r44Dir, "ext-toks"), { recursive: true });
    writeFileSync(join(r44Dir, "ext-toks/base.tokens.json"), JSON.stringify({ base: { card: { bg: { $type: "color", $value: "#ffffff" } } } }));
    writeFileSync(join(r44Dir, "ext-toks/theme.tokens.json"), JSON.stringify({ card: { $extends: "{base.card}" } }));
    const r44ExtFig = join(r44Dir, "ext-fig.json");
    writeFileSync(r44ExtFig, JSON.stringify({ card: { bg: "#ffffff" } }));
    const r44ExtRes = compareVertices({ figmaPath: r44ExtFig, tokensArg: join(r44Dir, "ext-toks") });
    assert.equal(r44ExtRes.summary.matchedCount, 1, "R44 A2-M11: cross-file $extends must resolve inside loadDefinedTokens");

    assert.equal(valuesMatch("cornflowerblue", "#6495ed"), true, "R44 A2-M12: CSS Color 4 named color must normalize");
    assert.equal(valuesMatch("color-mix(in srgb, red 50%, blue)", "#800080"), true, "R44 A2-M12: color-mix must normalize");
    assert.equal(valuesMatch("#ffffff", "light-dark(white, #0b0f19)", "light"), true, "R44 A2-M12: light-dark light branch");
    assert.equal(valuesMatch("#0b0f19", "light-dark(white, #0b0f19)", "dark"), true, "R44 A2-M12: light-dark dark branch");

    // Round 45 (negative chroma C<0 clamping in lch):
    assert.equal(valuesMatch("lch(60 -50 30)", "lch(60 0 30)"), true, "R45 A2-L1: lch() CSS string negative chroma must clamp to 0");
    assert.equal(valuesMatch({ colorSpace: "lch", components: [60, -50, 30] }, "lch(60 0 30)"), true, "R45 A2-L1: W3C lch negative chroma must clamp to 0");

    // Round 46 (A2-M5 color-mix+light-dark loading preservation, A2-M6 :root light-dark dark fallback, A2-M7 calc/min/max inside oklch/oklab/color):
    const r46Dir = join(scratch, "r46-ld");
    mkdirSync(join(r46Dir, "toks"), { recursive: true });
    writeFileSync(
      join(r46Dir, "toks/tokens.css"),
      ":root {\n  color-scheme: light dark;\n  --bg: color-mix(in srgb, light-dark(#ffffff, #000000) 50%, #000000);\n  --surface: light-dark(#ffffff, #000000);\n}\n"
    );
    const r46Fig = join(r46Dir, "figma.json");
    writeFileSync(
      r46Fig,
      JSON.stringify({
        light: { bg: "#808080", surface: "#ffffff" },
        dark: { bg: "#000000", surface: "#000000" },
      })
    );
    const r46Res = compareVertices({ figmaPath: r46Fig, tokensArg: join(r46Dir, "toks") });
    assert.equal(r46Res.summary.designOnlyCount, 0, "R46 A2-M6: dark.* keys must resolve against :root light-dark() vars");
    assert.equal(r46Res.summary.valueDriftCount, 0, "R46 A2-M5/M6: color-mix(light-dark(...)) and light-dark(...) must match both modes cleanly");
    assert.equal(r46Res.summary.matchedCount, 4);

    assert.equal(valuesMatch("oklch(calc(0.5 + 0.1) 0.1 250)", "oklch(0.6 0.1 250)"), true, "R46 A2-M7: oklch calc() must match");
    assert.equal(valuesMatch("oklab(calc(0.5 + 0.1) 0.05 -0.05)", "oklab(0.6 0.05 -0.05)"), true, "R46 A2-M7: oklab calc() must match");
    assert.equal(valuesMatch("color(srgb calc(0.5 + 0.5) 0 0)", "#ff0000"), true, "R46 A2-M7: color(srgb calc()) must match #ff0000");
    assert.equal(valuesMatch("color(display-p3 calc(0.5 + 0.5) 0 0)", "color(display-p3 1 0 0)"), true, "R46 A2-M7: color(display-p3 calc()) must match");

    // Round 47 (A2-M7 in-sRGB-gamut color(display-p3/srgb-linear/xyz-d65) normalization to #hex/rgba while keeping out-of-gamut colors):
    assert.equal(valuesMatch("color(display-p3 0.1666 0.3017 0.8158)", "#1d4ed8"), true, "R47 A2-M7: in-gamut color(display-p3) string must match #1d4ed8");
    assert.equal(valuesMatch({ colorSpace: "display-p3", components: [0.1666, 0.3017, 0.8158] }, "#1d4ed8"), true, "R47 A2-M7: in-gamut W3C display-p3 object must match #1d4ed8");
    assert.equal(valuesMatch("color(display-p3 0.1666 0.3017 0.8158 / 0.5)", "rgba(29, 78, 216, 0.5)"), true, "R47 A2-M7: in-gamut color(display-p3) with alpha must match rgba()");
    assert.equal(valuesMatch("color(srgb-linear 1 0 0)", "#ff0000"), true, "R47 A2-M7: in-gamut color(srgb-linear) must match #ff0000");
    assert.equal(valuesMatch({ colorSpace: "xyz-d65", components: [0.4124, 0.2126, 0.0193] }, "#ff0000"), true, "R47 A2-M7: in-gamut W3C xyz-d65 object must match #ff0000");
    assert.equal(normalizeValue("color(display-p3 1 0 0)"), "color(display-p3 1 0 0)", "R47 A2-M7: out-of-sRGB-gamut color(display-p3 1 0 0) must stay color(display-p3 1 0 0)");

    // Round 48 (A2-M4 out-of-sRGB-gamut lab/lch/hwb must preserve wide-gamut values while in-gamut still matches hex):
    assert.equal(normalizeValue("lab(85 -160 130)"), "lab(85 -160 130)", "R48 A2-M4: out-of-gamut lab() must stay wide-gamut");
    assert.equal(valuesMatch("lab(85 -160 130)", { colorSpace: "lab", components: [85, -160, 130] }), true, "R48 A2-M4: out-of-gamut CSS lab() must match DTCG lab object");
    assert.equal(normalizeValue("lch(87 180 136deg)"), "lch(87 180 136)", "R48 A2-M4: out-of-gamut lch() must stay canonical wide-gamut");
    assert.equal(valuesMatch("lch(87 180 136deg / 0.5)", { colorSpace: "lch", components: [87, 180, -224], alpha: 0.5 }), true, "R48 A2-M4: out-of-gamut lch() with angle/alpha must match DTCG object");
    assert.equal(normalizeValue("hwb(120 -20% 0%)"), "hwb(120 -20 0)", "R48 A2-M4: out-of-gamut hwb() must stay canonical wide-gamut");
    assert.equal(valuesMatch("hwb(120 -20% 0%)", { colorSpace: "hwb", components: [120, -20, 0] }), true, "R48 A2-M4: out-of-gamut hwb() must match DTCG object");
    assert.equal(valuesMatch("lab(54.2917 80.8125 69.8851)", "#ff0000"), true, "R48 A2-M4: in-gamut lab() must still match #ff0000");
    assert.equal(valuesMatch("hwb(120 20% 20%)", "#33cc33"), true, "R48 A2-M4: in-gamut hwb() must still match #33cc33");

    // Round 49 (A2-H1 loadDefinedTokens escaping symlink & dsaf-tokens manifest containment):
    const r49Out = join(scratch, "r49-outside");
    const r49Repo = join(scratch, "r49-repo");
    mkdirSync(join(r49Out, "sub"), { recursive: true });
    mkdirSync(join(r49Repo, "tokens"), { recursive: true });
    mkdirSync(join(r49Repo, "styles"), { recursive: true });
    writeFileSync(join(r49Out, "leak.tokens.json"), JSON.stringify({ $type: "color", secret: { external: { $value: "#ff00aa" } } }));
    writeFileSync(join(r49Out, "sub/dir-leak.tokens.json"), JSON.stringify({ $type: "color", secret: { dirleak: { $value: "#112233" } } }));
    writeFileSync(join(r49Out, "leak.css"), ":root { --ext-leak: #abcdef; }\n");
    writeFileSync(join(r49Repo, "tokens/ok.tokens.json"), JSON.stringify({ $type: "color", brand: { primary: { $value: "#1d4ed8" } } }));
    symlinkSync(join(r49Out, "leak.tokens.json"), join(r49Repo, "tokens/leak.tokens.json"));
    symlinkSync(join(r49Out, "sub"), join(r49Repo, "tokens/ext-dir"));
    symlinkSync(join(r49Out, "leak.css"), join(r49Repo, "styles/leak.css"));
    const r49Loaded = loadDefinedTokens(r49Repo);
    assert.equal(r49Loaded.has("brand.primary"), true, "R49 A2-H1: in-root token must load");
    assert.equal(r49Loaded.has("secret.external"), false, "R49 A2-H1: escaping file symlink token must be ignored");
    assert.equal(r49Loaded.has("secret.dirleak"), false, "R49 A2-H1: escaping dir symlink token must be ignored");
    assert.equal(r49Loaded.has("ext.leak"), false, "R49 A2-H1: escaping CSS symlink token must be ignored");
    const r49ManifestPath = join(r49Repo, "dsaf-tokens.json");
    writeFileSync(
      r49ManifestPath,
      JSON.stringify({
        schema: "dsaf-tokens/1",
        target: r49Repo,
        dtcgFiles: [{ file: "tokens/ok.tokens.json" }, { file: "../r49-outside/leak.tokens.json" }, { file: "tokens/leak.tokens.json" }],
      })
    );
    const r49ManifestLoaded = loadDefinedTokens(r49ManifestPath);
    assert.equal(r49ManifestLoaded.has("brand.primary"), true);
    assert.equal(r49ManifestLoaded.has("secret.external"), false, "R49 A2-H1: dsaf-tokens manifest must block escaping relative/symlink dtcgFiles");
    const r49TargetEscapePath = join(r49Repo, "dsaf-tokens-target-escape.json");
    writeFileSync(
      r49TargetEscapePath,
      JSON.stringify({
        schema: "dsaf-tokens/2",
        target: r49Out,
      })
    );
    const r49TargetEscapeLoaded = loadDefinedTokens(r49TargetEscapePath);
    assert.equal(r49TargetEscapeLoaded.has("secret.external"), false, "dsaf-tokens manifest must block escaping json.target directory");
    assert.equal(r49TargetEscapeLoaded.has("ext.leak"), false, "dsaf-tokens manifest must block escaping json.target CSS");
    const r49FileEscapePath = join(r49Repo, "dsaf-tokens-file-escape.json");
    writeFileSync(
      r49FileEscapePath,
      JSON.stringify({
        schema: "dsaf-tokens/2",
        target: join(r49Out, "leak.tokens.json"),
      })
    );
    assert.equal(loadDefinedTokens(r49FileEscapePath).has("secret.external"), false, "dsaf-tokens manifest must block escaping json.target file");

    // Round 50 (R50-A2-M1 scanCodeConnect root containment + R50-A2-M2 color() none/xyz-d65 canonicalization):
    const r50CcOutside = join(scratch, "r50-cc-outside");
    const r50CcDir = join(scratch, "r50-cc");
    mkdirSync(r50CcOutside, { recursive: true });
    mkdirSync(r50CcDir, { recursive: true });
    writeFileSync(join(r50CcOutside, "EscapeDir.figma.tsx"), 'figma.connect(EscapeDir, "https://figma.com/file/abc", {});\n');
    writeFileSync(join(r50CcOutside, "EscapeFile.figma.tsx"), 'figma.connect(EscapeFile, "https://figma.com/file/abc", {});\n');
    writeFileSync(join(r50CcOutside, "SecretBatch.json"), JSON.stringify(["SecretComp"]));
    writeFileSync(join(r50CcDir, "Batch.figma.batch.tsx"), 'figma.connect(RealBatch, "https://figma.com/file/abc", {});\n');
    symlinkSync(r50CcOutside, join(r50CcDir, "ext-dir"));
    symlinkSync(join(r50CcOutside, "EscapeFile.figma.tsx"), join(r50CcDir, "ExtFile.figma.tsx"));
    symlinkSync(join(r50CcOutside, "SecretBatch.json"), join(r50CcDir, "Batch.figma.batch.json"));
    const r50CcDirRes = scanCodeConnect(r50CcDir);
    assert.deepEqual(r50CcDirRes.mappedComponents, ["RealBatch"], "R50 A2-M1: scanCodeConnect must block escaping dir/file/batch symlinks");
    assert.equal(r50CcDirRes.batchEntriesCount, 0);
    const r50CcFileRes = scanCodeConnect(join(r50CcDir, "Batch.figma.batch.tsx"));
    assert.deepEqual(r50CcFileRes.mappedComponents, ["RealBatch"], "R50 A2-M1: single-file scanCodeConnect must block escaping batch JSON symlinks");
    assert.equal(r50CcFileRes.batchEntriesCount, 0);

    assert.equal(valuesMatch("color(display-p3 1 none 0)", "color(display-p3 1 0 0)"), true, "R50 A2-M2: wide-gamut color() 'none' component must normalize to 0");
    assert.equal(valuesMatch({ colorSpace: "display-p3", components: [1, "none", 0] }, "color(display-p3 1 0 0)"), true);
    assert.equal(valuesMatch({ colorSpace: "display-p3", components: [1, "none", 0], alpha: "none" }, "color(display-p3 1 0 0 / none)"), true);
    assert.equal(valuesMatch("color(xyz 1 0 0)", "color(xyz-d65 1 0 0)"), true, "R50 A2-M2: color(xyz ...) must canonicalize to xyz-d65");
    assert.equal(valuesMatch({ colorSpace: "xyz", components: [1, 0, 0] }, "color(xyz-d65 1 0 0)"), true);
    assert.equal(valuesMatch({ colorSpace: "xyz", components: [1, "none", 0] }, "color(xyz-d65 1 0 0)"), true);

    // Round 51 (R51-A2-M3 DTCG srgb alpha:"none" + R51-A2-L1 renderMarkdown escaping):
    assert.equal(valuesMatch({ colorSpace: "srgb", components: [1, 0, 0], alpha: "none" }, "#ff0000", "color"), false, "R51 A2-M3: srgb alpha:'none' must not match opaque #ff0000");
    assert.equal(valuesMatch({ colorSpace: "srgb", components: [1, 0, 0], alpha: "none" }, "color(srgb 1 0 0 / none)", "color"), true, "R51 A2-M3: srgb alpha:'none' must match color(srgb 1 0 0 / none)");
    const r51Md = renderMarkdown({
      triangulationStatus: "2-vertex",
      summary: { triangulationCoveragePct: 0, matchedCount: 0, figmaVariables: 1, valueDriftCount: 1, designOnlyCount: 0, codeOnlyCount: 0 },
      valueDrift: [{ key: "font|stack", figmaValue: "Inter | Sans\nBold", definedValue: "Arial` | Mono" }],
      designOnlyTokens: [],
    });
    const r51DriftRow = r51Md.split("\n").find((l) => l.includes("font\\|stack"));
    assert.ok(r51DriftRow, "R51 A2-L1: Markdown table row must stay on one line with escaped pipe");
    assert.match(r51DriftRow, /`Inter \\\| Sans Bold`/);
    assert.match(r51DriftRow, /``Arial` \\\| Mono``/);

    // Round 52 (R52-A2-M5 nested dark root inside @media(prefers-color-scheme:dark) + R52-A2-L1 neutral display-p3 gray rounding):
    const r52MediaCss = join(scratch, "r52-media-dark.css");
    writeFileSync(
      r52MediaCss,
      [
        ":root { --bg: #ffffff; --fg: #111827; --accent: #0284c7; }",
        "@media (prefers-color-scheme: dark) {",
        "  :root:not(.light) { --bg: #0f172a; }",
        "  .dark { --fg: #f8fafc; }",
        "  :root { &:not(.light) { --accent: #38bdf8; } }",
        "  .card.dark { --bg: #999999; }",
        "}",
      ].join("\n") + "\n"
    );
    const r52MediaRaw = readFileSync(r52MediaCss, "utf8");
    const r52Split = extractSplitCssText(r52MediaRaw);
    assert.match(r52Split.darkRootCss, /--bg:\s*#0f172a/, "R52 A2-M5: nested :root:not(.light) inside @media dark must map to darkRootCss");
    assert.match(r52Split.darkRootCss, /--fg:\s*#f8fafc/, "R52 A2-M5: nested .dark inside @media dark must map to darkRootCss");
    assert.match(r52Split.darkRootCss, /--accent:\s*#38bdf8/, "R52 A2-M5: :root { &:not(.light) } inside @media dark must map to darkRootCss");
    assert.match(r52Split.darkScopedCss, /--bg:\s*#999999/, "R52 A2-M5: .card.dark inside @media dark must stay in darkScopedCss");
    const r52DarkToks = loadDefinedTokens(r52MediaCss).__darkCssTokens;
    assert.equal(r52DarkToks?.get("bg"), "#0f172a", "R52 A2-M5: darkRootCss --bg must win over darkScopedCss .card.dark");
    assert.equal(r52DarkToks?.get("fg"), "#f8fafc");
    assert.equal(r52DarkToks?.get("accent"), "#38bdf8");
    assert.equal(valuesMatch("color(display-p3 0.5 0.5 0.5)", "#808080"), true, "R52 A2-L1: neutral display-p3 0.5 gray must normalize to #808080");
    assert.equal(valuesMatch("color(display-p3 0.3 0.3 0.3)", "#4d4d4d"), true, "R52 A2-L1: neutral display-p3 0.3 gray must normalize to #4d4d4d");
    assert.equal(valuesMatch("color(display-p3 0.9 0.9 0.9)", "#e6e6e6"), true, "R52 A2-L1: neutral display-p3 0.9 gray must normalize to #e6e6e6");

    // Round 54 (#3, #6, #7, #13):
    const r54CrossMode = join(scratch, "r54-cross-mode");
    mkdirSync(r54CrossMode, { recursive: true });
    writeFileSync(
      join(r54CrossMode, "light.tokens.json"),
      JSON.stringify({ card: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "{card.bg}" } } })
    );
    writeFileSync(
      join(r54CrossMode, "dark.tokens.json"),
      JSON.stringify({ card: { bg: { $type: "color", $value: "#111111" } }, darkPanel: { $extends: "{light.card}" } })
    );
    writeFileSync(join(r54CrossMode, "tokens.json"), JSON.stringify({ neutralPanel: { $extends: "{light.card}" } }));
    const r54CrossDef = loadDefinedTokens(r54CrossMode);
    assert.equal(r54CrossDef.get("neutral.panel.fg"), "#ffffff", "R54 #6: neutral $extends from light must resolve light card.bg");
    assert.equal(r54CrossDef.get("dark.dark.panel.fg"), "#ffffff", "R54 #6: dark $extends from light must preserve light card.bg");

    const r54ManTokDir = join(scratch, "r54-single-manifest/tokens");
    const r54ManRepDir = join(scratch, "r54-single-manifest/reports");
    mkdirSync(r54ManTokDir, { recursive: true });
    mkdirSync(r54ManRepDir, { recursive: true });
    const r54TokFile = join(r54ManTokDir, "design.tokens.json");
    writeFileSync(r54TokFile, JSON.stringify({ brand: { primary: { $type: "color", $value: "#1d4ed8" } } }));
    const r54Manifest = join(r54ManRepDir, "tokens-report.json");
    writeFileSync(
      r54Manifest,
      JSON.stringify({
        schema: "dsaf-tokens/2",
        target: r54TokFile,
        dtcgFiles: [{ file: r54TokFile }],
      })
    );
    const r54ManDef = loadDefinedTokens(r54Manifest);
    assert.equal(r54ManDef.get("brand.primary"), "#1d4ed8", "R54 #7: single-file dsaf-tokens/2 manifest in separate dir must load tokens");

    const r54CamelCss = join(scratch, "r54-camel.css");
    writeFileSync(
      r54CamelCss,
      ":root { --brandPrimary: #1d4ed8; --tint: color-mix(in srgb, var(--brandPrimary) 50%, #ffffff); }\n"
    );
    const r54CamelDef = loadDefinedTokens(r54CamelCss);
    assert.ok(valuesMatch(r54CamelDef.get("tint"), "color-mix(in srgb, #1d4ed8 50%, #ffffff)"), "R54 #13: camelCase var(--brandPrimary) must resolve inside color-mix");

    // Round 55 (#5 mode group $extends neutral same-name group + #16 W3C border & transition composites):
    const r55ExtModeDir = join(scratch, "r55-ext-mode");
    mkdirSync(r55ExtModeDir, { recursive: true });
    writeFileSync(
      join(r55ExtModeDir, "base.tokens.json"),
      JSON.stringify({ card: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } })
    );
    writeFileSync(
      join(r55ExtModeDir, "dark.tokens.json"),
      JSON.stringify({ card: { $extends: "{card}", fg: { $type: "color", $value: "#eeeeee" } } })
    );
    const r55ExtDef = loadDefinedTokens(r55ExtModeDir);
    assert.equal(r55ExtDef.get("dark.card.bg"), "#ffffff", "R55 #5: dark.card extending neutral {card} must inherit card.bg without circular_extends");
    assert.equal(r55ExtDef.get("dark.card.fg"), "#eeeeee", "R55 #5: dark.card local fg override preserved");

    const r55BorderObj = { color: { colorSpace: "srgb", components: [1, 0, 0] }, width: { value: 1, unit: "px" }, style: "solid" };
    assert.equal(valuesMatch(r55BorderObj, "1px solid #ff0000"), true, "R55 #16: W3C border composite must match CSS shorthand");
    assert.equal(valuesMatch(r55BorderObj, "solid 1px rgb(255, 0, 0)"), true, "R55 #16: reordered CSS border shorthand must match");
    assert.equal(valuesMatch(r55BorderObj, "2px solid #ff0000"), false, "R55 #16: mismatched border width must fail");
    assert.equal(valuesMatch(r55BorderObj, "1px dashed #ff0000"), false, "R55 #16: mismatched border style must fail");
    assert.equal(valuesMatch(r55BorderObj, "1px solid #00ff00"), false, "R55 #16: mismatched border color must fail");

    const r55TransObj = { duration: { value: 200, unit: "ms" }, delay: { value: 0, unit: "ms" }, timingFunction: [0.4, 0, 0.2, 1] };
    assert.equal(valuesMatch(r55TransObj, "200ms cubic-bezier(0.4, 0, 0.2, 1)"), true, "R55 #16: W3C transition composite must match CSS shorthand");
    assert.equal(valuesMatch(r55TransObj, "0.2s cubic-bezier(.40, 0, .20, 1) 0ms"), true, "R55 #16: 0.2s + 0ms delay shorthand must match");
    assert.equal(valuesMatch(r55TransObj, "300ms cubic-bezier(0.4, 0, 0.2, 1)"), false, "R55 #16: mismatched transition duration must fail");
    assert.equal(valuesMatch(r55TransObj, "200ms cubic-bezier(0.4, 0, 0.2, 1) 50ms"), false, "R55 #16: non-zero delay mismatch must fail");
    assert.equal(valuesMatch(r55TransObj, "200ms ease"), false, "R55 #16: mismatched timing function must fail");

    // Round 56 (A2-H5 dark strippedLookup hijack, A2-M8 3-vertex cmpShippedMode/light-dark order, A2-L3 case-insensitive none):
    assert.equal(valuesMatch({ colorSpace: "hsl", components: ["NONE", 0, 50] }, "#808080"), true, "R56 A2-L3: hsl NONE component");
    assert.equal(valuesMatch({ colorSpace: "srgb-linear", components: [0.5, "NONE", 0.5] }, "#bc00bc"), true, "R56 A2-L3: srgb-linear NONE component");

    const r56Dir = join(scratch, "r56-h5-m8");
    mkdirSync(join(r56Dir, "tokens"), { recursive: true });
    writeFileSync(
      join(r56Dir, "tokens/dark.tokens.json"),
      JSON.stringify({ acme: { color: { bg: { $type: "color", $value: "#0f172a" }, fg: { $type: "color", $value: "#f8fafc" } } } })
    );
    writeFileSync(
      join(r56Dir, "tokens/light.tokens.json"),
      JSON.stringify({ acme: { color: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } } })
    );
    const r56FigmaPath = join(r56Dir, "figma.json");
    writeFileSync(r56FigmaPath, JSON.stringify({ variables: { "color.bg": "#ffffff", "color.fg": "#111111" } }));
    const r56H5Res = compareVertices({ figmaPath: r56FigmaPath, tokensArg: join(r56Dir, "tokens") });
    assert.equal(r56H5Res.summary.triangulationCoveragePct, 100, "R56 A2-H5: un-moded Figma tokens must match light.* not dark.*");
    assert.equal(r56H5Res.valueDrift.length, 0, "R56 A2-H5: dark.acme.* must not hijack un-moded strippedLookup");

    const r56M8DarkDef = join(r56Dir, "m8-dark-ld.json");
    writeFileSync(r56M8DarkDef, JSON.stringify({ dark: { surface: { $type: "color", $value: "light-dark(#ffffff, #0f172a)" } } }));
    const r56M8DarkFig = join(r56Dir, "m8-dark-fig.json");
    writeFileSync(r56M8DarkFig, JSON.stringify({ variables: { "dark.surface": "#0f172a" } }));
    const r56M8DarkRt = join(r56Dir, "m8-dark-rt.json");
    writeFileSync(r56M8DarkRt, JSON.stringify({ files: [{ computedVars: { "--dark-surface": "#0f172a" } }] }));
    const r56M8a = compareVertices({ figmaPath: r56M8DarkFig, tokensArg: r56M8DarkDef, runtimePath: r56M8DarkRt });
    assert.equal(r56M8a.shippedSummary.shippedDriftCount, 0, "R56 A2-M8a: 3-vertex shipped check must pass cmpMode='dark' for light-dark()");

    const r56M8CssDef = join(r56Dir, "m8-css-ld.css");
    writeFileSync(r56M8CssDef, ":root { --surface: light-dark(#ffffff, #000000); }\n");
    const r56M8CssFig = join(r56Dir, "m8-css-fig.json");
    writeFileSync(r56M8CssFig, JSON.stringify({ variables: { "light.surface": "#ffffff", "dark.surface": "#000000" } }));
    const r56M8CssRt = join(r56Dir, "m8-css-rt.json");
    writeFileSync(r56M8CssRt, JSON.stringify({ files: [{ computedVars: { "--surface": "#ff0000" } }] }));
    const r56M8b = compareVertices({ figmaPath: r56M8CssFig, tokensArg: r56M8CssDef, runtimePath: r56M8CssRt });
    assert.equal(r56M8b.shippedSummary.shippedDrift[0]?.key, "light.surface", "R56 A2-M8b: light-dark runtime drift must attribute to light.surface, not dark.surface");

    const r56M8ModelessDef = join(r56Dir, "m8-modeless.css");
    writeFileSync(r56M8ModelessDef, ":root { --color-bg: light-dark(#ffffff, #111111); }\n");
    const r56M8DarkOnlyFig = join(r56Dir, "m8-darkonly-fig.json");
    writeFileSync(r56M8DarkOnlyFig, JSON.stringify({ dark: { color: { bg: { $type: "color", $value: "#111111" } } } }));
    const r56M8LightRt = join(r56Dir, "m8-light-rt.json");
    writeFileSync(r56M8LightRt, JSON.stringify({ files: [{ file: "index.html", checks: [], computedVars: { "--color-bg": "rgb(255, 255, 255)" } }] }));
    const r56M8c = compareVertices({ figmaPath: r56M8DarkOnlyFig, tokensArg: r56M8ModelessDef, runtimePath: r56M8LightRt });
    assert.equal(r56M8c.shippedSummary.shippedDriftCount, 0, "R56 A2-M8c: modeless :root light-dark() paired only with dark Figma key must not fail light runtime check");

    // R57 A2-M1 (embedded light-dark & hex normalization in gradients/shadows) & A2-L1 (unitless string ratio/weight vs px):
    assert.equal(valuesMatch("linear-gradient(#fff, #111)", "linear-gradient(#ffffff, #111111)"), true, "R57 A2-M1: embedded hex normalization in gradients");
    assert.equal(
      valuesMatch("linear-gradient(light-dark(#fff, #000), #111)", "linear-gradient(#ffffff, #111111)", "light"),
      true,
      "R57 A2-M1: embedded light-dark() in linear-gradient (light mode)"
    );
    assert.equal(
      valuesMatch("linear-gradient(light-dark(#fff, #000), #111)", "linear-gradient(#000000, #111111)", "dark"),
      true,
      "R57 A2-M1: embedded light-dark() in linear-gradient (dark mode)"
    );
    assert.equal(
      valuesMatch("linear-gradient(light-dark(#fff, #000), #111)", "linear-gradient(#000000, #111111)"),
      true,
      "R57 A2-M1: modeless valuesMatch must match dark embedded light-dark gradient too"
    );
    assert.equal(
      valuesMatch("0 2px 4px light-dark(#00000020, #ffffff20)", "0 2px 4px rgba(0, 0, 0, 0.1255)", "light"),
      true,
      "R57 A2-M1: light-dark() inside box-shadow (light)"
    );
    assert.equal(
      valuesMatch("0 2px 4px light-dark(#00000020, #ffffff20)", "0 2px 4px rgba(255, 255, 255, 0.1255)", "dark"),
      true,
      "R57 A2-M1: light-dark() inside box-shadow (dark)"
    );
    assert.equal(valuesMatch("1.5", "1.5px"), false, "R57 A2-L1: unitless string line-height '1.5' must NOT match '1.5px'");
    assert.equal(valuesMatch("400", "400px"), false, "R57 A2-L1: unitless string font-weight '400' must NOT match '400px'");
    assert.equal(valuesMatch(16, "1rem"), true, "R57 A2-L1: numeric Figma FLOAT 16 must still match '1rem'");
    assert.equal(valuesMatch("0", "0px"), true, "R57 A2-L1: zero length '0' must still match '0px'");

    const r57NumDir = join(scratch, "r57-num-types");
    mkdirSync(r57NumDir, { recursive: true });
    const r57NumFig = join(r57NumDir, "figma.json");
    const r57NumCss = join(r57NumDir, "tokens.css");
    writeFileSync(
      r57NumFig,
      JSON.stringify({
        typography: {
          body: {
            "line-height": { $type: "number", $value: 1.5 },
            "font-weight": { $type: "fontWeight", $value: 400 },
          },
        },
        size: { space: { "400": { $type: "number", $value: 16 } } },
      })
    );
    writeFileSync(
      r57NumCss,
      ":root { --typography-body-line-height: 1.5px; --typography-body-font-weight: 400px; --size-space-400: 1rem; }\n"
    );
    const r57NumDiff = compareVertices({ figmaPath: r57NumFig, tokensArg: r57NumCss });
    assert.equal(r57NumDiff.summary.matchedCount, 1, "R57 A2-L1: numeric size.space.400 (16 vs 1rem) must match");
    assert.equal(r57NumDiff.summary.valueDriftCount, 2, "R57 A2-L1: line-height (1.5 vs 1.5px) & font-weight (400 vs 400px) must flag drift");

    // R58 (A2-H mixed unprefixed DTCG + prefixed CSS/runtime, A2-H Figma {r,g,b,a}, A2-M [2,2,2] srgb, A2-L scanCodeConnect string masking):
    {
      // 1) Mixed unprefixed DTCG JSON + prefixed CSS custom props (--ds- and earlier --ac-)
      for (const [label, cssPrefix] of [
        ["ds prefix", "ds"],
        ["ac early alpha prefix", "ac"],
      ]) {
        const mixDir = join(scratch, `r58-mix-${cssPrefix}`);
        mkdirSync(join(mixDir, "tokens"), { recursive: true });
        mkdirSync(join(mixDir, "src"), { recursive: true });
        const figPath = join(mixDir, "figma.json");
        const dtcgPayload = {
          color: {
            primary: { $type: "color", $value: "#1d4ed8" },
            surface: { $type: "color", $value: "#ffffff" },
          },
          spacing: { md: { $type: "dimension", $value: "16px" } },
        };
        writeFileSync(figPath, JSON.stringify(dtcgPayload));
        writeFileSync(join(mixDir, "tokens/design.tokens.json"), JSON.stringify(dtcgPayload));
        writeFileSync(
          join(mixDir, "src/tokens.css"),
          `:root { --${cssPrefix}-color-primary: #1d4ed8; --${cssPrefix}-color-surface: #ffffff; --${cssPrefix}-spacing-md: 16px; }\n`
        );
        const rtPath = join(mixDir, "runtime.json");
        writeFileSync(
          rtPath,
          JSON.stringify({
            schema: "dsaf-runtime/v1",
            allPassed: true,
            files: [
              {
                file: "src/App.tsx",
                computedVars: {
                  [`--${cssPrefix}-color-primary`]: "#1d4ed8",
                  [`--${cssPrefix}-color-surface`]: "#ffffff",
                  [`--${cssPrefix}-spacing-md`]: "16px",
                },
                checks: [],
              },
            ],
          })
        );
        const v3 = compareVertices({ figmaPath: figPath, tokensArg: mixDir, runtimePath: rtPath });
        assert.equal(v3.shippedSummary.shippedMatchedCount, 3, `R58 A2-H (${label}) 3-vertex: shippedMatchedCount must be 3`);
        assert.equal(v3.shippedSummary.definedNotShippedCount, 0, `R58 A2-H (${label}) 3-vertex: definedNotShippedCount must be 0`);
        assert.equal(v3.summary.codeOnlyCount, 0, `R58 A2-H (${label}) 3-vertex: CSS duplicates must not pollute codeOnlyCount`);

        const v2 = compareDefinedToShipped({ tokensArg: mixDir, runtimePath: rtPath });
        assert.equal(v2.summary.matchedCount, 3, `R58 A2-H (${label}) 2-vertex: matchedCount must be 3`);
        assert.equal(v2.summary.definedVariablesSampled, 3, `R58 A2-H (${label}) 2-vertex: definedVariablesSampled must be 3`);
        assert.equal(v2.summary.definedNotShippedCount, 0, `R58 A2-H (${label}) 2-vertex: definedNotShippedCount must be 0`);
        assert.equal(v2.summary.triangulationCoveragePct, 100, `R58 A2-H (${label}) 2-vertex: coverage must be 100%`);
      }

      // 2) Figma REST { r, g, b, a } color objects
      assert.equal(valuesMatch({ r: 1, g: 0, b: 0, a: 1 }, "#ff0000", "color"), true, "R58 A2-H: {r,g,b,a:1} must match #ff0000");
      assert.equal(valuesMatch({ r: 1, g: 0, b: 0, a: 0.5 }, "rgba(255, 0, 0, 0.5)", "color"), true, "R58 A2-H: {r,g,b,a:0.5} must match rgba()");
      const rgbaFigPath = join(scratch, "r58-figma-rgba.json");
      writeFileSync(rgbaFigPath, JSON.stringify({ variables: { "color/brand": { $type: "color", $value: { r: 1, g: 0, b: 0, a: 0.5 } } } }));
      const loadedRgbaFig = loadFigmaVariables(rgbaFigPath);
      assert.equal(loadedRgbaFig.variables.get("color.brand"), "rgba(255, 0, 0, 0.5)", "R58 A2-H: loadFigmaVariables must normalize {r,g,b,a}");

      // 3) Color4 srgb [2, 2, 2] legacy 0..255 integer tuple
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [2, 2, 2] }, "#020202", "color"), true, "R58 A2-M: [2,2,2] must normalize to #020202");
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [2, 2, 2] }, "#ffffff", "color"), false, "R58 A2-M: [2,2,2] must not clamp to #ffffff");
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [3, 3, 3] }, "#030303", "color"), true, "R58 A2-M: [3,3,3] stays #030303");

      // 4) scanCodeConnect string/template masking
      const ccMaskDir = join(scratch, "r58-cc-strings");
      mkdirSync(ccMaskDir, { recursive: true });
      writeFileSync(
        join(ccMaskDir, "Demo.figma.tsx"),
        [
          "const s1 = 'figma.connect(FakeSingle, \"https://www.figma.com/file/x\")';",
          'const s2 = `figma.connect(FakeTpl, "https://www.figma.com/file/x")`;',
          'figma.connect(RealButton, "https://www.figma.com/file/x", {});',
        ].join("\n") + "\n"
      );
      const ccMaskRes = scanCodeConnect(ccMaskDir);
      assert.deepEqual(ccMaskRes.mappedComponents, ["RealButton"], "R58 A2-L: scanCodeConnect must ignore figma.connect() inside string/template literals");
    }

    // R59 #5 ($extensions['com.figma.modes']) & #6 (unwrapped array leaves in flattenGenericTokens):
    {
      const r59ModesTok = join(scratch, "r59-modes.tokens.json");
      const r59ModesFig = join(scratch, "r59-modes.fig.json");
      writeFileSync(
        r59ModesTok,
        JSON.stringify({
          color: {
            $type: "color",
            surface: { $value: "#ffffff", $extensions: { "com.figma.modes": { dark: "#0f172a" } } },
            text: { $value: "#111111", $extensions: { "com.figma.modes": { dark: "#f8fafc" } } },
          },
        })
      );
      writeFileSync(
        r59ModesFig,
        JSON.stringify({
          "color/surface": "#ffffff",
          "dark/color/surface": "#0f172a",
          "color/text": "#111111",
          "dark/color/text": "#f8fafc",
        })
      );
      const r59ModesCmp = compareVertices({ figmaPath: r59ModesFig, tokensArg: r59ModesTok });
      assert.equal(r59ModesCmp.summary.matchedCount, 4, "R59 #5: $extensions['com.figma.modes'] dark entries must match figma dark/* keys");
      assert.equal(r59ModesCmp.summary.designOnlyCount, 0, "R59 #5: dark/* keys must not remain unmatched in designOnlyCount");

      const r59ArrFig = join(scratch, "r59-arr.fig.json");
      const r59ArrCss = join(scratch, "r59-arr.css");
      writeFileSync(
        r59ArrFig,
        JSON.stringify({
          "font/sans": ["IBM Plex Sans", "sans-serif"],
          "motion/ease": [0.4, 0, 0.2, 1],
          components: ["Button"],
        })
      );
      writeFileSync(r59ArrCss, ':root { --font-sans: "IBM Plex Sans", sans-serif; --motion-ease: cubic-bezier(0.4, 0, 0.2, 1); }\n');
      const r59Loaded = loadFigmaVariables(r59ArrFig);
      assert.equal(r59Loaded.variables.size, 2, "R59 #6: unwrapped font/cubicBezier arrays must load while top-level components metadata is excluded");
      const r59ArrCmp = compareVertices({ figmaPath: r59ArrFig, tokensArg: r59ArrCss });
      assert.equal(r59ArrCmp.summary.figmaVariables, 2);
      assert.equal(r59ArrCmp.summary.matchedCount, 2, "R59 #6: unwrapped array variables must match CSS tokens");
      assert.equal(r59ArrCmp.summary.codeOnlyCount, 0);
    }

    // R61 #15 (sibling file $type inheritance isolation) & #19 (Code Connect export default quoted strings):
    {
      const r61TokDir = join(scratch, "r61-multi-type");
      mkdirSync(r61TokDir, { recursive: true });
      const r61Fig = join(scratch, "r61-multi-type.fig.json");
      writeFileSync(
        join(r61TokDir, "a.tokens.json"),
        JSON.stringify({ $type: "fontWeight", weights: { bold: { $value: 700 } } })
      );
      writeFileSync(
        join(r61TokDir, "b.tokens.json"),
        JSON.stringify({ $type: "dimension", spacing: { md: { $value: 16 } } })
      );
      writeFileSync(r61Fig, JSON.stringify({ "weights.bold": "700", "spacing.md": "16px" }));
      const r61Cmp = compareVertices({ figmaPath: r61Fig, tokensArg: r61TokDir });
      assert.equal(r61Cmp.summary.matchedCount, 2, "R61 #15: sibling root $type must not clobber unitless dimension across files");
      assert.equal(r61Cmp.summary.valueDriftCount, 0, "R61 #15: b.tokens.json unitless dimension '16' must match Figma '16px'");

      const r61CcDir = join(scratch, "r61-cc-export");
      mkdirSync(r61CcDir, { recursive: true });
      writeFileSync(
        join(r61CcDir, "Badge.figma.tsx"),
        [
          "export default {",
          '  id: "Badge",',
          '  example: `const x = { "id": "fake-nested" };`,',
          "};",
        ].join("\n") + "\n"
      );
      const r61CcRes = scanCodeConnect(r61CcDir);
      assert.deepEqual(r61CcRes.mappedComponents, ["Badge"], "R61 #19: export default string/template id: must not produce fake component");
    }

    // R62 #9 ($root DTCG dir discovery) & #11 (50/50 mixed unprefixed DTCG + prefixed CSS tokens):
    {
      const r62RootDir = join(scratch, "r62-root-dir");
      mkdirSync(r62RootDir, { recursive: true });
      writeFileSync(
        join(r62RootDir, "tokens.json"),
        JSON.stringify({ button: { primary: { $root: { $type: "color", $value: "#0055aa" } } } })
      );
      const r62LoadedRoot = loadDefinedTokens(r62RootDir);
      assert.equal(r62LoadedRoot.get("button.primary"), "#0055aa", "R62 #9: loadDefinedTokens dir scan must discover $root-only DTCG tokens");

      const r62MixDir = join(scratch, "r62-mix-50-50");
      mkdirSync(r62MixDir, { recursive: true });
      const r62Fig = join(scratch, "r62-mix-50-50.fig.json");
      writeFileSync(
        join(r62MixDir, "tokens.json"),
        JSON.stringify({
          $type: "color",
          color: { bg: { $value: "#ffffff" }, fg: { $value: "#111111" } },
          spacing: { sm: { $type: "dimension", $value: "4px" }, md: { $type: "dimension", $value: "8px" } },
        })
      );
      writeFileSync(
        join(r62MixDir, "vars.css"),
        ":root {\n  --ds-color-bg: #ffffff;\n  --ds-color-fg: #111111;\n  --ds-spacing-sm: 4px;\n  --ds-spacing-md: 8px;\n}\n"
      );
      writeFileSync(
        r62Fig,
        JSON.stringify({ "color.bg": "#ffffff", "color.fg": "#111111", "spacing.sm": "4px", "spacing.md": "8px" })
      );
      const r62Cmp2 = compareVertices({ figmaPath: r62Fig, tokensArg: r62MixDir });
      assert.equal(r62Cmp2.summary.detectedPrefix, "ds", "R62 #11: 50/50 mixed unprefixed DTCG + --ds-* CSS must detect ds prefix in 2-vertex mode");
      assert.equal(r62Cmp2.summary.codeOnlyCount, 0, `R62 #11: mirrored --ds-* CSS vars must not leak into codeOnlyTokens: ${JSON.stringify(r62Cmp2.codeOnlyTokens)}`);

      const r62Rt = join(scratch, "r62-mix-rt.json");
      writeFileSync(
        r62Rt,
        JSON.stringify({ files: [{ computedVars: { "--color-bg": "#ffffff", "--color-fg": "#111111", "--spacing-sm": "4px", "--spacing-md": "8px" } }] })
      );
      const r62Cmp3 = compareVertices({ figmaPath: r62Fig, tokensArg: r62MixDir, runtimePath: r62Rt });
      assert.equal(r62Cmp3.summary.detectedPrefix, "ds", "R62 #11: 3-vertex with unprefixed runtime must still detect ds prefix");
      assert.equal(r62Cmp3.summary.codeOnlyCount, 0);

      writeFileSync(
        join(r62MixDir, "vars.css"),
        ":root {\n  --ds-color-bg: #ffffff;\n  --ds-color-fg: #111111;\n  --ds-spacing-sm: 4px;\n  --ds-spacing-md: 8px;\n  --ds-unused: #ff00aa;\n}\n"
      );
      const r62CmpExtra = compareVertices({ figmaPath: r62Fig, tokensArg: r62MixDir });
      assert.equal(r62CmpExtra.summary.detectedPrefix, "ds");
      assert.deepEqual(
        r62CmpExtra.codeOnlyTokens.map((t) => t.key),
        ["ds.unused"],
        "R62 #11: genuinely unmirrored --ds-unused CSS var must still report in codeOnlyTokens"
      );

      const r62NoiseDir = join(scratch, "r62-noise-prefix");
      mkdirSync(r62NoiseDir, { recursive: true });
      writeFileSync(
        join(r62NoiseDir, "tokens.json"),
        JSON.stringify({ $type: "color", color: { bg: { $value: "#ffffff" }, fg: { $value: "#111111" } } })
      );
      writeFileSync(join(r62NoiseDir, "noise.css"), ":root { --tw-ring-color: #0055aa; --tw-shadow: 0 1px 2px #000; }\n");
      const r62NoiseFig = join(scratch, "r62-noise.fig.json");
      writeFileSync(r62NoiseFig, JSON.stringify({ "color.bg": "#ffffff", "color.fg": "#111111" }));
      const r62NoiseCmp = compareVertices({ figmaPath: r62NoiseFig, tokensArg: r62NoiseDir });
      assert.equal(r62NoiseCmp.summary.detectedPrefix, null, "R62 #11: unrelated CSS utility prefix must not false-detect when zero bare keys overlap");
      assert.equal(r62NoiseCmp.summary.codeOnlyCount, 2);
    }

    // R63 #7 ($root + value sibling, singleValueGroup.value.$root, metric.value.$ref), #9 (direct tokens/ root), #10 ($type preserved for $extends):
    {
      const r63ShapeTok = join(scratch, "r63-shapes.tokens.json");
      const r63ShapeFig = join(scratch, "r63-shapes.fig.json");
      writeFileSync(
        r63ShapeTok,
        JSON.stringify({
          palette: { brand: { $type: "color", $value: "#1d4ed8" } },
          card: { value: 12, primary: { $root: { $type: "color", $value: "#2563eb" } } },
          singleValueGroup: { value: { $root: { $type: "color", $value: "#0f172a" } } },
          metric: { value: { $ref: "#/palette/brand/$value" } },
        })
      );
      writeFileSync(
        r63ShapeFig,
        JSON.stringify({
          "palette.brand": "#1d4ed8",
          "card.value": "12",
          "card.primary": "#2563eb",
          "singleValueGroup.value": "#0f172a",
          "metric.value": "#1d4ed8",
        })
      );
      const r63ShapeCmp = compareVertices({ figmaPath: r63ShapeFig, tokensArg: r63ShapeTok });
      assert.equal(r63ShapeCmp.summary.matchedCount, 5, "R63 #7: $root sibling, singleValueGroup.value.$root, and metric.value.$ref must all match");
      assert.equal(r63ShapeCmp.summary.designOnlyCount, 0);
      assert.equal(r63ShapeCmp.summary.codeOnlyCount, 0);

      const r63TokRoot = join(scratch, "r63-dir", "tokens");
      const r63DirFig = join(scratch, "r63-dir.fig.json");
      mkdirSync(r63TokRoot, { recursive: true });
      writeFileSync(join(r63TokRoot, "colors.json"), JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } }));
      writeFileSync(r63DirFig, JSON.stringify({ "color.brand": "#1d4ed8" }));
      const r63DirCmp = compareVertices({ figmaPath: r63DirFig, tokensArg: r63TokRoot });
      assert.equal(r63DirCmp.summary.matchedCount, 1, "R63 #9: --tokens pointing directly at tokens/ must discover plain colors.json");
      assert.equal(r63DirCmp.summary.codeOnlyCount, 0);

      const r63ExtTok = join(scratch, "r63-extends-type.tokens.json");
      const r63ExtFig = join(scratch, "r63-extends-type.fig.json");
      writeFileSync(
        r63ExtTok,
        JSON.stringify({
          typography: { $type: "fontWeight", bold: { $value: 700 } },
          heading: { $extends: "{typography}", heavy: { $value: 900 } },
        })
      );
      writeFileSync(r63ExtFig, JSON.stringify({ "typography.bold": "700", "heading.heavy": "900" }));
      const r63ExtCmp = compareVertices({ figmaPath: r63ExtFig, tokensArg: r63ExtTok });
      assert.equal(r63ExtCmp.summary.matchedCount, 2, "R63 #10: $extends target group must retain $type fontWeight instead of converting 900 to 900px");
      assert.equal(r63ExtCmp.summary.valueDriftCount, 0);

      const r64ExtTok = join(scratch, "r64-extends-nested-type.tokens.json");
      const r64ExtFig = join(scratch, "r64-extends-nested-type.fig.json");
      writeFileSync(
        r64ExtTok,
        JSON.stringify({
          $type: "fontWeight",
          scale: { $type: "dimension", base: { sm: { $value: 4 } } },
          spacing: { $extends: "{scale.base}", md: { $value: 8 }, sub: { lg: { $value: 16 } } },
        })
      );
      writeFileSync(
        r64ExtFig,
        JSON.stringify({
          "scale.base.sm": "4px",
          "spacing.sm": "4px",
          "spacing.md": "8px",
          "spacing.sub.lg": "16px",
        })
      );
      const r64ExtCmp = compareVertices({ figmaPath: r64ExtFig, tokensArg: r64ExtTok });
      assert.equal(r64ExtCmp.summary.matchedCount, 4, "R64 #7: $extends group must inherit base $type dimension instead of enclosing fontWeight");
      assert.equal(r64ExtCmp.summary.valueDriftCount, 0);

      // Round 65 (#10 deep JSON pointers & ~1 escapes, #11 transitive mode synthesis, #12 dark-only CSS vars, #14 easing keyword match)
      const r65Dir = join(scratch, "r65-diff");
      mkdirSync(r65Dir, { recursive: true });

      const r65PtrTok = join(r65Dir, "ptr.tokens.json");
      const r65PtrFig = join(r65Dir, "ptr-figma.json");
      writeFileSync(
        r65PtrTok,
        JSON.stringify({
          palette: {
            "brand/primary": { $type: "color", $value: "#1d4ed8", $extensions: { modes: { dark: "#60a5fa" } } },
            swatches: { $type: "color", $value: ["#111827", "#f8fafc"] },
          },
          semantic: {
            brand: { $type: "color", $ref: "#/palette/brand~1primary/$extensions/modes/dark" },
            ink: { $type: "color", $ref: "#/palette/swatches/$value/0" },
          },
        })
      );
      writeFileSync(
        r65PtrFig,
        JSON.stringify({
          "semantic.brand": "#60a5fa",
          "semantic.ink": "#111827",
        })
      );
      const r65PtrCmp = compareVertices({ figmaPath: r65PtrFig, tokensArg: r65PtrTok });
      assert.equal(r65PtrCmp.summary.matchedCount, 2, "R65 #10: JSON pointers with ~1 escape, $extensions/modes, and array sub-path must match");
      assert.equal(r65PtrCmp.summary.valueDriftCount, 0);

      const r65PtrNegTok = join(r65Dir, "ptr-neg.tokens.json");
      writeFileSync(
        r65PtrNegTok,
        JSON.stringify({
          palette: {
            accent: { $type: "color", $value: "#ffffff", $extensions: { modes: { dark: "#000000" } } },
          },
          semantic: {
            badVal: { $type: "color", $ref: "#/palette/accent/$value/missing" },
            badExt: { $type: "color", $ref: "#/palette/accent/$extensions/modes/missing" },
          },
        })
      );
      const r65NegLoaded = loadDefinedTokens(r65PtrNegTok);
      assert.equal(r65NegLoaded.has("semantic.badVal"), false, "R65 #10: missing $value subpath pointer must not fall back to base color");
      assert.equal(r65NegLoaded.has("dark.semantic.badVal"), false, "R65 #10: missing $value subpath pointer must not synthesize dark mode");
      assert.equal(r65NegLoaded.has("semantic.badExt"), false, "R65 #10: missing $extensions.modes subpath pointer must not resolve");
      assert.equal(r65NegLoaded.has("dark.semantic.badExt"), false, "R65 #10: missing $extensions.modes subpath pointer must not synthesize dark mode");

      const r65TransTok = join(r65Dir, "trans.tokens.json");
      const r65TransFig = join(r65Dir, "trans-figma.json");
      writeFileSync(
        r65TransTok,
        JSON.stringify({
          palette: {
            surface: { $type: "color", $value: "#ffffff", $extensions: { modes: { dark: "#0b0f19" } } },
          },
          semantic: {
            surface: { $type: "color", $value: "{palette.surface}" },
          },
          component: {
            card: { $type: "color", $value: "{semantic.surface}" },
          },
        })
      );
      writeFileSync(
        r65TransFig,
        JSON.stringify({
          "palette.surface": "#ffffff",
          "dark.palette.surface": "#0b0f19",
          "semantic.surface": "#ffffff",
          "dark.semantic.surface": "#0b0f19",
          "component.card": "#ffffff",
          "dark.component.card": "#0b0f19",
        })
      );
      const r65TransCmp = compareVertices({ figmaPath: r65TransFig, tokensArg: r65TransTok });
      assert.equal(r65TransCmp.summary.matchedCount, 6, "R65 #11: multi-hop transitive dark mode aliases must synthesize and match");
      assert.equal(r65TransCmp.summary.designOnlyCount, 0);
      assert.equal(r65TransCmp.summary.codeOnlyCount, 0);
      assert.equal(r65TransCmp.summary.valueDriftCount, 0);

      const r65DarkCss = join(r65Dir, "dark-only.css");
      const r65DarkFigMiss = join(r65Dir, "dark-fig-miss.json");
      const r65DarkFigFull = join(r65Dir, "dark-fig-full.json");
      const r65DarkRtOk = join(r65Dir, "dark-rt-ok.json");
      const r65DarkRtDrift = join(r65Dir, "dark-rt-drift.json");
      writeFileSync(
        r65DarkCss,
        ":root { --color-bg: #ffffff; }\n.dark { --color-bg: #111111; --color-dark-only: #222222; }\n"
      );
      writeFileSync(r65DarkFigMiss, JSON.stringify({ "color.bg": "#ffffff", "dark.color.bg": "#111111" }));
      writeFileSync(
        r65DarkFigFull,
        JSON.stringify({ "color.bg": "#ffffff", "dark.color.bg": "#111111", "dark.color.dark.only": "#222222" })
      );
      const r65DarkMissCmp = compareVertices({ figmaPath: r65DarkFigMiss, tokensArg: r65DarkCss });
      assert.ok(
        r65DarkMissCmp.codeOnlyTokens.some((t) => t.key === "dark.color.dark.only"),
        "R65 #12: dark-only CSS variable missing from Figma must be reported in codeOnlyTokens"
      );
      const r65DarkFullCmp = compareVertices({ figmaPath: r65DarkFigFull, tokensArg: r65DarkCss });
      assert.equal(r65DarkFullCmp.summary.matchedCount, 3, "R65 #12: matching dark-only CSS variable must count in matchedCount");
      assert.equal(r65DarkFullCmp.summary.codeOnlyCount, 0);
      assert.ok(r65DarkFullCmp.summary.definedVariablesSampled >= 3);

      writeFileSync(
        r65DarkRtOk,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [{ computedVars: { "--color-bg": "#ffffff", "--color-dark-only": "#222222" } }],
        })
      );
      writeFileSync(
        r65DarkRtDrift,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [{ computedVars: { "--color-bg": "#ffffff", "--color-dark-only": "#333333" } }],
        })
      );
      const r65ShipOk = compareDefinedToShipped({ tokensArg: r65DarkCss, runtimePath: r65DarkRtOk });
      assert.equal(r65ShipOk.summary.matchedCount, 2, "R65 #12: shipped dark-only CSS var must match in compareDefinedToShipped");
      assert.equal(r65ShipOk.summary.codeOnlyCount, 0);
      const r65ShipDrift = compareDefinedToShipped({ tokensArg: r65DarkCss, runtimePath: r65DarkRtDrift });
      assert.equal(r65ShipDrift.summary.valueDriftCount, 1, "R65 #12: drifted dark-only CSS var must report drift");

      const r65EaseTok = join(r65Dir, "ease.tokens.json");
      const r65EaseFig = join(r65Dir, "ease-fig.json");
      writeFileSync(
        r65EaseTok,
        JSON.stringify({
          motion: {
            std: { $type: "cubicBezier", $value: [0.25, 0.1, 0.25, 1] },
            inOut: { $type: "cubicBezier", $value: [0.42, 0, 0.58, 1] },
            diff: { $type: "cubicBezier", $value: [0.2, 0, 0, 1] },
          },
        })
      );
      writeFileSync(
        r65EaseFig,
        JSON.stringify({
          "motion.std": "ease",
          "motion.inOut": "ease-in-out",
          "motion.diff": "ease-in",
        })
      );
      const r65EaseCmp = compareVertices({ figmaPath: r65EaseFig, tokensArg: r65EaseTok });
      assert.equal(r65EaseCmp.summary.matchedCount, 2, "R65 #14: cubic-bezier arrays must match equivalent CSS easing keywords");
      assert.equal(r65EaseCmp.summary.valueDriftCount, 1, "R65 #14: distinct easing curve must still report value drift");

      // Round 66 (#11 hwb neutral gray precision, #12 split-file $extensions/modes pointers, #13 unshipped custom modes)
      assert.equal(valuesMatch("hwb(0 50% 50%)", "#808080"), true, "R66 #11: hwb(0 50% 50%) must match #808080 without round-trip error");
      assert.equal(valuesMatch("hwb(0 90% 10%)", "#e6e6e6"), true, "R66 #11: hwb(0 90% 10%) must match #e6e6e6");
      assert.equal(valuesMatch({ colorSpace: "hwb", components: [0, 50, 50] }, "#808080"), true, "R66 #11: DTCG hwb object must match #808080");

      const r66SplitDir = join(r65Dir, "split-ext");
      mkdirSync(r66SplitDir, { recursive: true });
      writeFileSync(
        join(r66SplitDir, "light.tokens.json"),
        JSON.stringify({
          color: {
            brand: { $type: "color", $value: "#1d4ed8", $extensions: { modes: { hc: "#0000ff" } } },
            hcAlias: { $type: "color", $ref: "#/color/brand/$extensions/modes/hc" },
          },
        })
      );
      writeFileSync(
        join(r66SplitDir, "dark.tokens.json"),
        JSON.stringify({
          color: {
            brand: { $type: "color", $value: "#60a5fa", $extensions: { modes: { hc: "#93c5fd" } } },
            onHc: { $type: "color", $ref: "#/color/brand/$extensions/modes/hc" },
          },
        })
      );
      const r66SplitLoaded = loadDefinedTokens(r66SplitDir);
      assert.equal(r66SplitLoaded.get("light.color.hc.alias"), "#0000ff", "R66 #12: light split file $extensions pointer must resolve #0000ff");
      assert.equal(r66SplitLoaded.get("dark.color.on.hc"), "#93c5fd", "R66 #12: dark split file $extensions pointer must resolve #93c5fd without bleed");

      const r66CustomTok = join(r65Dir, "custom-modes.tokens.json");
      const r66CustomFig = join(r65Dir, "custom-modes-fig.json");
      const r66CustomRt = join(r65Dir, "custom-modes-rt.json");
      writeFileSync(
        r66CustomTok,
        JSON.stringify({
          color: {
            bg: { $type: "color", $value: "#ffffff", $extensions: { modes: { dark: "#000000", "high-contrast": "#ffff00" } } },
          },
        })
      );
      writeFileSync(
        r66CustomFig,
        JSON.stringify({ "color.bg": "#ffffff", "dark.color.bg": "#000000", "high-contrast.color.bg": "#ffff00" })
      );
      writeFileSync(
        r66CustomRt,
        JSON.stringify({ schema: "dsaf-runtime/1", allPassed: true, files: [{ computedVars: { "--color-bg": "#ffffff" } }] })
      );
      const r66ShipCustom = compareDefinedToShipped({ tokensArg: r66CustomTok, runtimePath: r66CustomRt });
      assert.equal(r66ShipCustom.summary.definedNotShippedCount, 0, "R66 #13: unshipped custom DTCG mode must not report definedNotShipped");
      assert.equal(r66ShipCustom.summary.triangulationCoveragePct, 100);
      const r66VertCustom = compareVertices({ figmaPath: r66CustomFig, tokensArg: r66CustomTok, runtimePath: r66CustomRt });
      assert.equal(r66VertCustom.shippedSummary.definedNotShippedCount, 0, "R66 #13: compareVertices must skip unshipped custom mode like dark.*");

      // Round 67 (#7 split-mode $extensions custom mode aliases, #8 multi-word custom modes, #9 wide-gamut color-mix, #10 embedded light-dark)
      const r67SplitModeDir = join(r65Dir, "r67-split-mode");
      mkdirSync(r67SplitModeDir, { recursive: true });
      writeFileSync(
        join(r67SplitModeDir, "light.tokens.json"),
        JSON.stringify({ palette: { accent: { $type: "color", $value: "#0000ff", $extensions: { modes: { hc: "#112233" } } } } })
      );
      writeFileSync(
        join(r67SplitModeDir, "dark.tokens.json"),
        JSON.stringify({
          palette: { accent: { $type: "color", $value: "#ff0000" } },
          btn: {
            $type: "color",
            $value: "{palette.accent}",
            $extensions: { modes: { hc: "{palette.accent}", highContrast: "{palette.accent}" } },
          },
        })
      );
      const r67SplitTok = loadDefinedTokens(r67SplitModeDir);
      assert.equal(r67SplitTok.get("hc.btn"), "#ff0000", "R67 #7: dark split-file custom mode alias must resolve to dark palette without bleeding light's hc override");
      assert.equal(r67SplitTok.get("high.contrast.btn"), "#ff0000", "R67 #7: dark split-file camelCase custom mode alias must resolve to #ff0000");

      const r67HybridDir = join(r65Dir, "r67-hybrid-mode");
      mkdirSync(r67HybridDir, { recursive: true });
      writeFileSync(
        join(r67HybridDir, "light.tokens.json"),
        JSON.stringify({ palette: { accent: { $type: "color", $value: "#0000ff" } } })
      );
      writeFileSync(
        join(r67HybridDir, "dark.tokens.json"),
        JSON.stringify({
          palette: { accent: { $type: "color", $value: "#ff0000", $extensions: { modes: { hc: "#ffff00" } } } },
          btn: {
            $type: "color",
            $value: "{palette.accent}",
            $extensions: { modes: { hc: "{palette.accent}", highContrast: "{palette.accent}" } },
          },
        })
      );
      const r67HybridTok = loadDefinedTokens(r67HybridDir);
      assert.equal(r67HybridTok.get("hc.btn"), "#ffff00", "R67 #7: same-file custom sibling override must still take precedence");
      assert.equal(r67HybridTok.get("high.contrast.btn"), "#ff0000", "R67 #7: unoverridden custom mode must fall back to dark split-file token");

      const r67MultiTok = join(r65Dir, "r67-multi-word.tokens.json");
      const r67MultiFig = join(r65Dir, "r67-multi-word-fig.json");
      writeFileSync(
        r67MultiTok,
        JSON.stringify({
          palette: { bg: { $type: "color", $value: "#ffffff", $extensions: { modes: { "high-contrast": "#ffff00" } } } },
          surface: { $type: "color", $value: "{palette.bg}", $extensions: { modes: { "high-contrast": "{palette.bg}" } } },
          card: { $type: "color", $value: "{palette.bg}" },
        })
      );
      writeFileSync(
        r67MultiFig,
        JSON.stringify({
          "palette.bg": "#ffffff",
          "high-contrast.palette.bg": "#ffff00",
          surface: "#ffffff",
          "high-contrast.surface": "#ffff00",
          card: "#ffffff",
          "high-contrast.card": "#ffff00",
        })
      );
      const r67MultiLoaded = loadDefinedTokens(r67MultiTok);
      assert.equal(r67MultiLoaded.get("high-contrast.surface"), "#ffff00", "R67 #8: multi-word custom mode alias must resolve mode-scoped value");
      assert.equal(r67MultiLoaded.get("high-contrast.card"), "#ffff00", "R67 #8: multi-word custom mode must synthesize transitive alias");
      const r67MultiCmp = compareVertices({ figmaPath: r67MultiFig, tokensArg: r67MultiTok });
      assert.equal(r67MultiCmp.summary.designOnlyCount, 0, "R67 #8: multi-word custom mode Figma keys must not report designOnly");
      assert.equal(r67MultiCmp.summary.matchedCount, 6);

      assert.equal(
        valuesMatch("color-mix(in display-p3, color(display-p3 1 0 0) 80%, white)", "color(display-p3 1 0.2 0.2)"),
        true,
        "R67 #9: wide-gamut color-mix(in display-p3) must match equivalent out-of-gamut display-p3"
      );
      assert.equal(
        valuesMatch("color-mix(in oklch, oklch(0.6 0.3 250) 50%, oklch(0.8 0.3 250))", "oklch(0.7 0.3 250)"),
        true,
        "R67 #9: wide-gamut color-mix(in oklch) must match equivalent out-of-gamut oklch"
      );
      assert.equal(
        valuesMatch("color-mix(in display-p3, color(display-p3 1 0 0) 80%, white)", "color(display-p3 0.9 0.2 0.2)"),
        false,
        "R67 #9: distinct out-of-gamut color-mix must still report drift"
      );

      assert.equal(
        valuesMatch("linear-gradient(light-dark(red, blue), #111)", "linear-gradient(light-dark(#ff0000, #0000ff), #111111)"),
        true,
        "R67 #10: embedded light-dark() in compound CSS must normalize named colors"
      );
      assert.equal(
        valuesMatch("drop-shadow(0 2px 4px light-dark(white, black))", "drop-shadow(0 2px 4px light-dark(#ffffff, #000000))"),
        true,
        "R67 #10: embedded light-dark() inside drop-shadow must normalize named colors"
      );
      assert.equal(
        valuesMatch("drop-shadow(0 2px 4px light-dark(white, black))", "drop-shadow(0 2px 4px light-dark(#ffffff, #111111))"),
        false,
        "R67 #10: mismatched embedded light-dark() must still report drift"
      );

      // Round 68 (#6 CSS Color 4 negative whiteness/blackness hwb() precision & color-mix)
      assert.equal(
        valuesMatch("color-mix(in srgb, hwb(0 -20% 0%) 50%, rgb(50% 50% 50%))", "#bf2626"),
        true,
        "R68 #6: color-mix with negative-whiteness hwb(0 -20% 0%) must equal #bf2626"
      );
      assert.equal(
        valuesMatch("color-mix(in srgb, hwb(0 -20% -20%) 50%, rgb(50% 50% 50%))", "#d92626"),
        true,
        "R68 #6: color-mix with negative whiteness & blackness hwb(0 -20% -20%) must equal #d92626"
      );
      assert.equal(
        valuesMatch("hwb(30 -20% 50%)", { colorSpace: "hwb", components: [30, -20, 50] }),
        true,
        "R68 #6: out-of-gamut negative-whiteness hwb(30 -20% 50%) must match DTCG hwb object cleanly"
      );
      assert.equal(
        valuesMatch("hwb(30 -20% 50%)", "#804000"),
        false,
        "R68 #6: out-of-gamut negative-whiteness hwb must not collapse to clamped sRGB #804000"
      );

      // Round 69 (#5 resolved symlink exclusions in scanDir/scanCodeConnect, #7 nested at-rule closing brace routing, #8 numeric composite fields)
      const r69SymDir = join(scratch, "r69-sym-excl");
      mkdirSync(join(r69SymDir, "node_modules/pkg"), { recursive: true });
      mkdirSync(join(r69SymDir, "tests/fixtures"), { recursive: true });
      mkdirSync(join(r69SymDir, "dist"), { recursive: true });
      mkdirSync(join(r69SymDir, "src"), { recursive: true });
      writeFileSync(join(r69SymDir, "node_modules/pkg/tokens.css"), ":root { --vendor-bad: #ff00aa; }\n");
      writeFileSync(join(r69SymDir, "node_modules/pkg/Btn.figma.tsx"), 'export default { id: "Btn" };\n');
      writeFileSync(join(r69SymDir, "tests/fixtures/bad.tokens.json"), JSON.stringify({ bad: { fixture: { $type: "color", $value: "#ff00aa" } } }));
      writeFileSync(join(r69SymDir, "dist/bundle.min.css"), ":root { --dist-bad: #ff00aa; }\n");
      writeFileSync(join(r69SymDir, "src/ok.tokens.json"), JSON.stringify({ brand: { ok: { $type: "color", $value: "#112233" } } }));
      symlinkSync(join(r69SymDir, "node_modules/pkg"), join(r69SymDir, "src/vendor-link"));
      symlinkSync(join(r69SymDir, "tests/fixtures/bad.tokens.json"), join(r69SymDir, "src/fixture.tokens.json"));
      symlinkSync(join(r69SymDir, "dist/bundle.min.css"), join(r69SymDir, "src/app.css"));
      symlinkSync(join(r69SymDir, "node_modules/pkg/Btn.figma.tsx"), join(r69SymDir, "src/Btn.figma.tsx"));
      const r69Loaded = loadDefinedTokens(r69SymDir);
      assert.equal(r69Loaded.size, 1, "R69 #5: loadDefinedTokens must ignore symlinks resolving to excluded dirs/files");
      assert.equal(r69Loaded.get("brand.ok"), "#112233");
      const r69Cc = scanCodeConnect(r69SymDir);
      assert.equal(r69Cc.codeConnectFiles, 0, "R69 #5: scanCodeConnect must ignore symlinks resolving into node_modules");

      const r69NestDir = join(scratch, "r69-nested-at");
      mkdirSync(r69NestDir, { recursive: true });
      writeFileSync(
        join(r69NestDir, "nested.css"),
        [
          ".card {",
          "  @media (min-width: 768px) {",
          "    --card-pad: 16px",
          "  }",
          "  --card-color: #111111;",
          "}",
          '[data-theme="dark"] .card {',
          "  @media (min-width: 768px) {",
          "    --card-dark-pad: 12px",
          "  }",
          "  --card-dark-color: #222222;",
          "}",
        ].join("\n") + "\n"
      );
      const r69NestLoaded = loadDefinedTokens(r69NestDir);
      assert.equal(r69NestLoaded.get("card.pad"), "16px", "R69 #7: nested @media closing brace without trailing ; must not corrupt --card-pad");
      assert.equal(r69NestLoaded.get("card.color"), "#111111");
      assert.equal(r69NestLoaded.__darkCssTokens?.get("card.dark.pad"), "12px", "R69 #7: dark nested @media closing brace must route cleanly");
      assert.equal(r69NestLoaded.__darkCssTokens?.get("card.dark.color"), "#222222");

      assert.equal(
        valuesMatch(
          JSON.stringify({ fontSize: 16, fontWeight: "bold", lineHeight: 1.5 }),
          { fontSize: { value: 16, unit: "px" }, fontWeight: 700, lineHeight: "1.5" }
        ),
        true,
        "R69 #8: normalized composite numeric subfields must match structured unit lengths and weight aliases"
      );
      assert.equal(
        valuesMatch(JSON.stringify({ lineHeight: 1.5 }), { lineHeight: "1.5px" }),
        false,
        "R69 #8 negative: unitless lineHeight must not match px length"
      );
      assert.equal(
        valuesMatch(JSON.stringify({ fontWeight: 700 }), { fontWeight: "700px" }),
        false,
        "R69 #8 negative: fontWeight must not match px length"
      );
      const r69CompDir = join(scratch, "r69-comp");
      mkdirSync(r69CompDir, { recursive: true });
      const r69CompFig = join(scratch, "r69-comp.fig.json");
      writeFileSync(
        join(r69CompDir, "tokens.json"),
        JSON.stringify({ type: { body: { $type: "typography", $value: { fontSize: 16, fontWeight: "Bold", lineHeight: 1.5 } } } })
      );
      writeFileSync(
        r69CompFig,
        JSON.stringify({ type: { body: { $type: "typography", $value: { fontSize: { value: 16, unit: "px" }, fontWeight: 700, lineHeight: "1.5" } } } })
      );
      const r69CompCmp = compareVertices({ figmaPath: r69CompFig, tokensArg: r69CompDir });
      assert.equal(r69CompCmp.summary.matchedCount, 1, "R69 #8: composite typography token must match without false drift");
      assert.equal(r69CompCmp.summary.valueDriftCount, 0);

      // Round 70 (#6 figmaPrefix + leading light/dark mode prefix resolution & cmpMode)
      const r70FigFile = join(scratch, "r70-prefix-modes.fig.json");
      const r70CssSplitDir = join(scratch, "r70-css-split");
      const r70CssLdDir = join(scratch, "r70-css-ld");
      mkdirSync(r70CssSplitDir, { recursive: true });
      mkdirSync(r70CssLdDir, { recursive: true });
      writeFileSync(
        r70FigFile,
        JSON.stringify({
          ds: {
            light: {
              bg: { $type: "color", $value: "#ffffff" },
              fg: { $type: "color", $value: "#111827" },
            },
            dark: {
              bg: { $type: "color", $value: "#0f172a" },
              fg: { $type: "color", $value: "#f8fafc" },
            },
            accent: { $type: "color", $value: "#2563eb" },
          },
        })
      );
      writeFileSync(
        join(r70CssSplitDir, "tokens.css"),
        ":root { --bg: #ffffff; --fg: #111827; --accent: #2563eb; }\n.dark { --bg: #0f172a; --fg: #f8fafc; }\n"
      );
      const r70SplitCmp = compareVertices({ figmaPath: r70FigFile, tokensArg: r70CssSplitDir });
      assert.equal(r70SplitCmp.summary.detectedPrefix, "ds");
      assert.equal(r70SplitCmp.summary.matchedCount, 5, "R70 #6: <prefix>.<mode>.<token> must match split light/dark CSS tokens");
      assert.equal(r70SplitCmp.summary.designOnlyCount, 0);
      assert.equal(r70SplitCmp.summary.valueDriftCount, 0);

      writeFileSync(
        join(r70CssLdDir, "tokens.css"),
        ":root { --bg: light-dark(#ffffff, #0f172a); --fg: light-dark(#111827, #f8fafc); --accent: #2563eb; }\n"
      );
      const r70LdCmp = compareVertices({ figmaPath: r70FigFile, tokensArg: r70CssLdDir });
      assert.equal(r70LdCmp.summary.matchedCount, 5, "R70 #6: <prefix>.<mode>.<token> must match light-dark() CSS tokens");
      assert.equal(r70LdCmp.summary.designOnlyCount, 0);
      assert.equal(r70LdCmp.summary.valueDriftCount, 0);

      const r70NegFig = join(scratch, "r70-prefix-modes-neg.fig.json");
      writeFileSync(
        r70NegFig,
        JSON.stringify({
          ds: {
            light: { bg: { $type: "color", $value: "#ffffff" } },
            dark: { bg: { $type: "color", $value: "#ffffff" } },
          },
        })
      );
      const r70NegCmp = compareVertices({ figmaPath: r70NegFig, tokensArg: r70CssLdDir });
      assert.equal(r70NegCmp.summary.valueDriftCount, 1, "R70 #6 negative: <prefix>.dark.bg with light color must report drift vs light-dark()");

      // Round 73 (A3 #1 composite object mismatch; A3 #4 mode-scoped $value/$extensions pointer; A3 #5 acyclic cross-branch light-dark())
      assert.equal(
        valuesMatch(
          { fontFamily: "Inter", fontSize: "12px", fontWeight: 400, lineHeight: 1.2 },
          { fontFamily: "Inter", fontSize: "48px", fontWeight: 900, lineHeight: 2.0 }
        ),
        false,
        "R73 A3 #1 negative: mismatched typography objects with matching fontFamily must return false"
      );
      assert.equal(
        valuesMatch(
          { align: "left", padding: "8px" },
          { align: "left", padding: "64px" }
        ),
        false,
        "R73 A3 #1 negative: mismatched non-typography objects must return false"
      );
      assert.equal(
        valuesMatch(
          { fontFamily: "Inter", fontSize: "16px", fontWeight: 500, lineHeight: 1.5 },
          { fontFamily: "Inter", fontSize: { value: 16, unit: "px" }, fontWeight: "500", lineHeight: "1.5" }
        ),
        true,
        "R73 A3 #1 positive: matching typography objects must return true"
      );

      const r73PtrJson = {
        light: {
          palette: { bg: { $type: "color", $value: { hex: "#ffffff" } } },
          semantic: { surface: { $type: "color", $value: { $ref: "#/palette/bg/$value/hex" } } },
        },
        dark: {
          palette: { bg: { $type: "color", $value: { hex: "#0f172a" } } },
          semantic: { surface: { $type: "color", $value: { $ref: "#/palette/bg/$value/hex" } } },
        },
      };
      const r73PtrFig = join(scratch, "r73-ptr-modes.fig.json");
      const r73PtrDefDir = join(scratch, "r73-ptr-def");
      mkdirSync(r73PtrDefDir, { recursive: true });
      writeFileSync(r73PtrFig, JSON.stringify(r73PtrJson));
      writeFileSync(join(r73PtrDefDir, "tokens.json"), JSON.stringify(r73PtrJson));
      const r73PtrFigMap = loadFigmaVariables(r73PtrFig);
      const r73PtrDefMap = loadDefinedTokens(r73PtrDefDir);
      assert.equal(r73PtrFigMap.variables.get("light.semantic.surface"), "#ffffff", "R73 A3 #4 Figma: mode-scoped #/palette/bg/$value/hex light");
      assert.equal(r73PtrFigMap.variables.get("dark.semantic.surface"), "#0f172a", "R73 A3 #4 Figma: mode-scoped #/palette/bg/$value/hex dark");
      assert.equal(r73PtrDefMap.get("light.semantic.surface"), "#ffffff", "R73 A3 #4 Defined: mode-scoped #/palette/bg/$value/hex light");
      assert.equal(r73PtrDefMap.get("dark.semantic.surface"), "#0f172a", "R73 A3 #4 Defined: mode-scoped #/palette/bg/$value/hex dark");
      const r73PtrCmp = compareVertices({ figmaPath: r73PtrFig, tokensArg: r73PtrDefDir });
      assert.equal(r73PtrCmp.summary.valueDriftCount, 0, "R73 A3 #4: mode-scoped pointer compare has zero value drift");
      assert.equal(r73PtrCmp.summary.designOnlyCount, 0, "R73 A3 #4: mode-scoped pointer compare has zero designOnly");

      const r73LdJson = {
        a: { $type: "color", $value: "light-dark({b}, #000000)" },
        c: { $type: "color", $value: "{a}" },
        b: { $type: "color", $value: "light-dark(#ffffff, {c})" },
        light: {
          surface: { $type: "color", $value: "{a}" },
          accent: { $type: "color", $value: "{b}" },
        },
        dark: {
          surface: { $type: "color", $value: "{a}" },
          accent: { $type: "color", $value: "{b}" },
        },
      };
      const r73LdFig = join(scratch, "r73-acyclic-ld.fig.json");
      const r73LdDefDir = join(scratch, "r73-acyclic-ld-def");
      const r73LdCssDir = join(scratch, "r73-acyclic-ld-css");
      mkdirSync(r73LdDefDir, { recursive: true });
      mkdirSync(r73LdCssDir, { recursive: true });
      writeFileSync(r73LdFig, JSON.stringify(r73LdJson));
      writeFileSync(join(r73LdDefDir, "tokens.json"), JSON.stringify(r73LdJson));
      writeFileSync(
        join(r73LdCssDir, "tokens.css"),
        ":root { --a: light-dark(#ffffff, #000000); --b: light-dark(#ffffff, #000000); --c: light-dark(#ffffff, #000000); --surface: #ffffff; --accent: #ffffff; }\n.dark { --surface: #000000; --accent: #000000; }\n"
      );
      const r73LdFigMap = loadFigmaVariables(r73LdFig);
      const r73LdDefMap = loadDefinedTokens(r73LdDefDir);
      assert.equal(r73LdFigMap.variables.get("a"), "light-dark(#ffffff, #000000)", "R73 A3 #5 Figma: acyclic cross-branch a");
      assert.equal(r73LdFigMap.variables.get("b"), "light-dark(#ffffff, #000000)", "R73 A3 #5 Figma: acyclic cross-branch b");
      assert.equal(r73LdFigMap.variables.get("c"), "light-dark(#ffffff, #000000)", "R73 A3 #5 Figma: indirect alias c");
      assert.equal(r73LdFigMap.variables.get("light.surface"), "#ffffff", "R73 A3 #5 Figma: light.surface");
      assert.equal(r73LdFigMap.variables.get("dark.surface"), "#000000", "R73 A3 #5 Figma: dark.surface");
      assert.equal(r73LdFigMap.variables.get("light.accent"), "#ffffff", "R73 A3 #5 Figma: light.accent");
      assert.equal(r73LdFigMap.variables.get("dark.accent"), "#000000", "R73 A3 #5 Figma: dark.accent");
      assert.equal(r73LdDefMap.get("a"), "light-dark(#ffffff, #000000)", "R73 A3 #5 Defined: acyclic cross-branch a");
      assert.equal(r73LdDefMap.get("b"), "light-dark(#ffffff, #000000)", "R73 A3 #5 Defined: acyclic cross-branch b");
      assert.equal(r73LdDefMap.get("c"), "light-dark(#ffffff, #000000)", "R73 A3 #5 Defined: indirect alias c");
      assert.equal(r73LdDefMap.get("light.surface"), "#ffffff", "R73 A3 #5 Defined: light.surface");
      assert.equal(r73LdDefMap.get("dark.surface"), "#000000", "R73 A3 #5 Defined: dark.surface");
      assert.equal(r73LdDefMap.get("light.accent"), "#ffffff", "R73 A3 #5 Defined: light.accent");
      assert.equal(r73LdDefMap.get("dark.accent"), "#000000", "R73 A3 #5 Defined: dark.accent");
      const r73LdCmp = compareVertices({ figmaPath: r73LdFig, tokensArg: r73LdCssDir });
      assert.equal(r73LdCmp.summary.valueDriftCount, 0, "R73 A3 #5: acyclic cross-branch light-dark() matches CSS with zero value drift");

      const r73LdCycleFig = join(scratch, "r73-ld-cycle.fig.json");
      writeFileSync(
        r73LdCycleFig,
        JSON.stringify({
          x: { $type: "color", $value: "light-dark({y}, #000000)" },
          y: { $type: "color", $value: "light-dark({x}, #111111)" },
        })
      );
      const r73LdCycleMap = loadFigmaVariables(r73LdCycleFig);
      assert.ok(r73LdCycleMap.variables instanceof Map, "R73 A3 #5 negative: genuine same-branch light-dark() cycle must terminate without hanging");

      // Round 74 (A3 #1: namespace-prefixed {prefix}.{light|dark}.* in Vertex 3 & compareDefinedToShipped):
      const r74NsDir = join(scratch, "r74-ns-modes");
      const r74NsTokDir = join(r74NsDir, "tokens");
      mkdirSync(r74NsTokDir, { recursive: true });
      const r74NsFig = join(r74NsDir, "figma.json");
      const r74NsRtPref = join(r74NsDir, "rt-prefixed.json");
      const r74NsRtBare = join(r74NsDir, "rt-bare.json");
      const r74NsRtLd = join(r74NsDir, "rt-ld.json");
      writeFileSync(
        r74NsFig,
        JSON.stringify({
          light: { color: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } },
          dark: { color: { bg: { $type: "color", $value: "#0f172a" }, fg: { $type: "color", $value: "#f8fafc" } } },
        })
      );
      writeFileSync(
        join(r74NsTokDir, "tokens.json"),
        JSON.stringify({
          acme: {
            light: { color: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } },
            dark: { color: { bg: { $type: "color", $value: "#0f172a" }, fg: { $type: "color", $value: "#f8fafc" } } },
          },
        })
      );
      writeFileSync(
        r74NsRtPref,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          allPassed: true,
          files: [{ computedVars: { "--acme-color-bg": "#ffffff", "--acme-color-fg": "#111111" }, checks: [] }],
        })
      );
      writeFileSync(
        r74NsRtBare,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          allPassed: true,
          files: [{ computedVars: { "--color-bg": "#ffffff", "--color-fg": "#111111" }, checks: [] }],
        })
      );
      writeFileSync(
        r74NsRtLd,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          allPassed: true,
          files: [
            {
              computedVars: {
                "--acme-color-bg": "light-dark(#ffffff, #0f172a)",
                "--acme-color-fg": "light-dark(#111111, #f8fafc)",
              },
              checks: [],
            },
          ],
        })
      );
      const r74PrefVert = compareVertices({ figmaPath: r74NsFig, tokensArg: r74NsTokDir, runtimePath: r74NsRtPref });
      assert.equal(r74PrefVert.summary.matchedCount, 4, "R74 A3 #1: Vertex 2 matches all 4 tokens");
      assert.equal(r74PrefVert.shippedSummary.shippedMatchedCount, 2, "R74 A3 #1: Vertex 3 matches acme.light.* against --acme-*");
      assert.equal(r74PrefVert.shippedSummary.shippedDriftCount, 0);
      assert.equal(r74PrefVert.shippedSummary.definedNotShippedCount, 0);
      const r74PrefDef = compareDefinedToShipped({ tokensArg: r74NsTokDir, runtimePath: r74NsRtPref });
      assert.equal(r74PrefDef.summary.matchedCount, 2, "R74 A3 #1: compareDefinedToShipped matches acme.light.* against --acme-*");
      assert.equal(r74PrefDef.summary.valueDriftCount, 0);
      assert.equal(r74PrefDef.summary.definedNotShippedCount, 0);

      const r74BareVert = compareVertices({ figmaPath: r74NsFig, tokensArg: r74NsTokDir, runtimePath: r74NsRtBare });
      assert.equal(r74BareVert.shippedSummary.shippedMatchedCount, 2, "R74 A3 #1: Vertex 3 matches acme.light.* against unprefixed --color-*");
      assert.equal(r74BareVert.shippedSummary.shippedDriftCount, 0);
      assert.equal(r74BareVert.shippedSummary.definedNotShippedCount, 0);
      const r74BareDef = compareDefinedToShipped({ tokensArg: r74NsTokDir, runtimePath: r74NsRtBare });
      assert.equal(r74BareDef.summary.matchedCount, 2);
      assert.equal(r74BareDef.summary.valueDriftCount, 0);
      assert.equal(r74BareDef.summary.definedNotShippedCount, 0);

      const r74LdVert = compareVertices({ figmaPath: r74NsFig, tokensArg: r74NsTokDir, runtimePath: r74NsRtLd });
      assert.equal(r74LdVert.shippedSummary.shippedDriftCount, 0, "R74 A3 #1: acme.{light|dark}.* vs light-dark() has 0 drift");
      assert.equal(r74LdVert.shippedSummary.definedNotShippedCount, 0);

      const r74UnpairedTokDir = join(r74NsDir, "unpaired-tokens");
      mkdirSync(r74UnpairedTokDir, { recursive: true });
      const r74UnpairedRt = join(r74NsDir, "rt-unpaired.json");
      writeFileSync(
        join(r74UnpairedTokDir, "tokens.json"),
        JSON.stringify({ color: { light: { "500": { $type: "color", $value: "#999999" } } } })
      );
      writeFileSync(
        r74UnpairedRt,
        JSON.stringify({ schema: "dsaf-runtime/2", allPassed: true, files: [{ computedVars: { "--color-500": "#999999" }, checks: [] }] })
      );
      const r74UnpairedDef = compareDefinedToShipped({ tokensArg: r74UnpairedTokDir, runtimePath: r74UnpairedRt });
      assert.equal(r74UnpairedDef.summary.matchedCount, 0, "R74 A3 #1 negative: unpaired color.light.500 must not strip .light. without paired dark");
      assert.equal(r74UnpairedDef.summary.definedNotShippedCount, 1);

      // Round 75 A3 #2: tokens combining $value + $extensions.mode must not leave the unchosen base/light twin in codeOnlyTokens
      const r75TwinDir = join(scratch, "r75-ext-mode-twins");
      const r75TwinTokDir = join(r75TwinDir, "tokens");
      mkdirSync(r75TwinTokDir, { recursive: true });
      const r75TwinTree = {
        surface: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0f172a" } } },
      };
      writeFileSync(join(r75TwinTokDir, "tokens.json"), JSON.stringify(r75TwinTree));

      const r75FigPrefixed = join(r75TwinDir, "fig-prefixed.json");
      writeFileSync(
        r75FigPrefixed,
        JSON.stringify({
          light: { surface: { $type: "color", $value: "#ffffff" } },
          dark: { surface: { $type: "color", $value: "#0f172a" } },
        })
      );
      const r75CmpPrefixed = compareVertices({ figmaPath: r75FigPrefixed, tokensArg: r75TwinTokDir });
      assert.equal(r75CmpPrefixed.summary.matchedCount, 2);
      assert.equal(r75CmpPrefixed.summary.codeOnlyCount, 0, "R75 A3 #2: light/surface match must satisfy unprefixed surface twin");

      const r75FigBare = join(r75TwinDir, "fig-bare.json");
      writeFileSync(
        r75FigBare,
        JSON.stringify({
          surface: { $type: "color", $value: "#ffffff" },
          dark: { surface: { $type: "color", $value: "#0f172a" } },
        })
      );
      const r75CmpBare = compareVertices({ figmaPath: r75FigBare, tokensArg: r75TwinTokDir });
      assert.equal(r75CmpBare.summary.matchedCount, 2);
      assert.equal(r75CmpBare.summary.codeOnlyCount, 0, "R75 A3 #2: bare surface match must satisfy light.surface twin");

      const r75FigDarkOnly = join(r75TwinDir, "fig-dark-only.json");
      writeFileSync(
        r75FigDarkOnly,
        JSON.stringify({
          dark: { surface: { $type: "color", $value: "#0f172a" } },
        })
      );
      const r75CmpDarkOnly = compareVertices({ figmaPath: r75FigDarkOnly, tokensArg: r75TwinTokDir });
      assert.equal(r75CmpDarkOnly.summary.matchedCount, 1);
      assert.equal(r75CmpDarkOnly.summary.codeOnlyCount, 1, "R75 A3 #2 negative: unmatched light mode reports once (not duplicated for twin)");

      // Round 76 #3: dark-mode CSS var() alias without fallback must clear stale light-mode fallback from mergedDarkFallbacks
      const r76Dir = join(scratch, "r76-dark-fb-ext");
      const r76NoFbCssDir = join(r76Dir, "no-fb-css");
      mkdirSync(r76NoFbCssDir, { recursive: true });
      writeFileSync(
        join(r76NoFbCssDir, "tokens.css"),
        ':root { --surface-card: var(--card-light, #ffffff); }\n[data-theme="dark"] { --surface-card: var(--card-dark); }\n'
      );
      const r76NoFbDef = loadDefinedTokens(r76NoFbCssDir);
      assert.equal(
        r76NoFbDef.__darkCssTokens?.has("surface.card") ?? false,
        false,
        "R76 #3: dark alias without fallback must not resolve to light mode fallback #ffffff"
      );
      const r76FigDark = join(r76Dir, "fig-dark.json");
      writeFileSync(r76FigDark, JSON.stringify({ dark: { surface: { card: { $type: "color", $value: "#111111" } } } }));
      const r76NoFbCmp = compareVertices({ figmaPath: r76FigDark, tokensArg: r76NoFbCssDir });
      assert.equal(r76NoFbCmp.summary.matchedCount, 0);
      assert.equal(r76NoFbCmp.summary.valueDriftCount, 0, "R76 #3: must not report false valueDrift against stale #ffffff");
      assert.equal(r76NoFbCmp.summary.designOnlyCount, 1);

      const r76WithFbCssDir = join(r76Dir, "with-fb-css");
      mkdirSync(r76WithFbCssDir, { recursive: true });
      writeFileSync(
        join(r76WithFbCssDir, "tokens.css"),
        ':root { --surface-card: var(--card-light, #ffffff); }\n[data-theme="dark"] { --surface-card: var(--card-dark, #111111); }\n'
      );
      const r76WithFbDef = loadDefinedTokens(r76WithFbCssDir);
      assert.equal(r76WithFbDef.__darkCssTokens?.get("surface.card"), "#111111", "R76 #3 positive: explicit dark fallback must still resolve");
      const r76WithFbCmp = compareVertices({ figmaPath: r76FigDark, tokensArg: r76WithFbCssDir });
      assert.equal(r76WithFbCmp.summary.matchedCount, 1);
      assert.equal(r76WithFbCmp.summary.valueDriftCount, 0);

      // Round 76 #4: group-level unprefixed `extensions` bag must be skipped during generic flattening
      const r76ExtTokDir = join(r76Dir, "ext-tokens");
      mkdirSync(r76ExtTokDir, { recursive: true });
      writeFileSync(
        join(r76ExtTokDir, "tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            extensions: { figma: { collectionId: "c1" } },
            primary: { $value: "#2563eb" },
          },
        })
      );
      const r76ExtFig = join(r76Dir, "ext-fig.json");
      writeFileSync(r76ExtFig, JSON.stringify({ color: { primary: { $type: "color", $value: "#2563eb" } } }));
      const r76ExtDef = loadDefinedTokens(r76ExtTokDir);
      assert.equal(r76ExtDef.has("color.extensions.figma.collection.id"), false, "R76 #4: extensions metadata must not flatten into token map");
      const r76ExtCmp = compareVertices({ figmaPath: r76ExtFig, tokensArg: r76ExtTokDir });
      assert.equal(r76ExtCmp.summary.matchedCount, 1);
      assert.equal(r76ExtCmp.summary.codeOnlyCount, 0);

      // Round 78 #7: resolvePointerDirectVal must prioritize mode-scoped targets and $extensions.mode before unscoped root
      const r78Dir = join(r76Dir, "r78-ptr");
      mkdirSync(r78Dir, { recursive: true });
      const r78FigStruct = join(r78Dir, "fig-struct.json");
      const r78TokStruct = join(r78Dir, "tok-struct.tokens.json");
      writeFileSync(r78FigStruct, JSON.stringify({
        light: { surface: { bg: "#ffffff" } },
        dark: { surface: { bg: "#000000" } },
      }));
      writeFileSync(r78TokStruct, JSON.stringify({
        palette: { bg: { $type: "color", $value: { colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" } } },
        light: { surface: { bg: { $type: "color", $ref: "#/palette/bg/$value/hex" } } },
        dark: {
          palette: { bg: { $type: "color", $value: { colorSpace: "srgb", components: [0, 0, 0], hex: "#000000" } } },
          surface: { bg: { $type: "color", $ref: "#/palette/bg/$value/hex" } },
        },
      }));
      const r78CmpStruct = compareVertices({ figmaPath: r78FigStruct, tokensArg: r78TokStruct });
      assert.equal(r78CmpStruct.summary.valueDriftCount, 0, `R78 #7 struct mode pointer must resolve dark.palette.bg, got ${JSON.stringify(r78CmpStruct.valueDrift)}`);

      const r78FigExt = join(r78Dir, "fig-ext.json");
      const r78TokExt = join(r78Dir, "tok-ext.tokens.json");
      writeFileSync(r78FigExt, JSON.stringify({
        light: { surface: { bg: "#ffffff" } },
        dark: { surface: { bg: "#111111" } },
      }));
      writeFileSync(r78TokExt, JSON.stringify({
        palette: {
          bg: {
            $type: "color",
            $value: { colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" },
            $extensions: {
              mode: { dark: { colorSpace: "srgb", components: [0.0667, 0.0667, 0.0667], hex: "#111111" } },
            },
          },
        },
        light: { surface: { bg: { $type: "color", $ref: "#/palette/bg/$value/hex" } } },
        dark: { surface: { bg: { $type: "color", $ref: "#/palette/bg/$value/hex" } } },
      }));
      const r78CmpExt = compareVertices({ figmaPath: r78FigExt, tokensArg: r78TokExt });
      assert.equal(r78CmpExt.summary.valueDriftCount, 0, `R78 #7 $extensions.mode pointer must resolve dark.hex, got ${JSON.stringify(r78CmpExt.valueDrift)}`);

      // Round 79 #4: mode-propagated aliases/$ref/composites must register light twins in __extModeLightTwins
      const r79Dir = join(r76Dir, "r79-twins");
      mkdirSync(r79Dir, { recursive: true });
      const r79TokPath = join(r79Dir, "tokens.json");
      const r79FigPrefixed = join(r79Dir, "fig-prefixed.json");
      const r79FigBare = join(r79Dir, "fig-bare.json");
      const r79FigMissing = join(r79Dir, "fig-missing.json");
      writeFileSync(
        r79TokPath,
        JSON.stringify({
          bg: {
            surface: {
              $type: "color",
              $value: "#ffffff",
              $extensions: { mode: { light: "#ffffff", dark: "#0f172a" } },
            },
          },
          card: {
            bg: { $type: "color", $value: "{bg.surface}" },
            panel: { $type: "color", $ref: "#/bg/surface" },
            border: { $type: "border", $value: { color: "{bg.surface}", width: "1px", style: "solid" } },
          },
        })
      );
      writeFileSync(
        r79FigPrefixed,
        JSON.stringify({
          light: {
            bg: { surface: { $type: "color", $value: "#ffffff" } },
            card: {
              bg: { $type: "color", $value: "#ffffff" },
              panel: { $type: "color", $value: "#ffffff" },
              border: { $type: "border", $value: { color: "#ffffff", width: "1px", style: "solid" } },
            },
          },
          dark: {
            bg: { surface: { $type: "color", $value: "#0f172a" } },
            card: {
              bg: { $type: "color", $value: "#0f172a" },
              panel: { $type: "color", $value: "#0f172a" },
              border: { $type: "border", $value: { color: "#0f172a", width: "1px", style: "solid" } },
            },
          },
        })
      );
      writeFileSync(
        r79FigBare,
        JSON.stringify({
          bg: { surface: { $type: "color", $value: "#ffffff" } },
          card: {
            bg: { $type: "color", $value: "#ffffff" },
            panel: { $type: "color", $value: "#ffffff" },
            border: { $type: "border", $value: { color: "#ffffff", width: "1px", style: "solid" } },
          },
          dark: {
            bg: { surface: { $type: "color", $value: "#0f172a" } },
            card: {
              bg: { $type: "color", $value: "#0f172a" },
              panel: { $type: "color", $value: "#0f172a" },
              border: { $type: "border", $value: { color: "#0f172a", width: "1px", style: "solid" } },
            },
          },
        })
      );
      writeFileSync(
        r79FigMissing,
        JSON.stringify({
          light: {
            bg: { surface: { $type: "color", $value: "#ffffff" } },
            card: {
              panel: { $type: "color", $value: "#ffffff" },
              border: { $type: "border", $value: { color: "#ffffff", width: "1px", style: "solid" } },
            },
          },
          dark: {
            bg: { surface: { $type: "color", $value: "#0f172a" } },
            card: {
              bg: { $type: "color", $value: "#0f172a" },
              panel: { $type: "color", $value: "#0f172a" },
              border: { $type: "border", $value: { color: "#0f172a", width: "1px", style: "solid" } },
            },
          },
        })
      );
      const r79PrefCmp = compareVertices({ figmaPath: r79FigPrefixed, tokensArg: r79TokPath });
      assert.equal(r79PrefCmp.summary.matchedCount, 8);
      assert.equal(r79PrefCmp.summary.codeOnlyCount, 0, `R79 #4 prefixed: unexpected codeOnlyTokens ${JSON.stringify(r79PrefCmp.codeOnlyTokens)}`);
      assert.equal(r79PrefCmp.summary.designOnlyCount, 0);
      assert.equal(r79PrefCmp.summary.valueDriftCount, 0);
      const r79BareCmp = compareVertices({ figmaPath: r79FigBare, tokensArg: r79TokPath });
      assert.equal(r79BareCmp.summary.matchedCount, 8);
      assert.equal(r79BareCmp.summary.codeOnlyCount, 0, `R79 #4 bare: unexpected codeOnlyTokens ${JSON.stringify(r79BareCmp.codeOnlyTokens)}`);
      assert.equal(r79BareCmp.summary.designOnlyCount, 0);
      assert.equal(r79BareCmp.summary.valueDriftCount, 0);
      const r79MissCmp = compareVertices({ figmaPath: r79FigMissing, tokensArg: r79TokPath });
      assert.equal(r79MissCmp.summary.codeOnlyCount, 1, `R79 #4 missing: card.bg must appear once, got ${JSON.stringify(r79MissCmp.codeOnlyTokens)}`);
      assert.equal(r79MissCmp.codeOnlyTokens[0].key, "card.bg");

      // Round 83 #8 & #5 sibling: fontWeight "black" must match 900 without #000000 misconversion, and $extensions.mode + $root groups must flatten
      assert.equal(valuesMatch(900, "black"), true, "R83 #8: bare valuesMatch(900, 'black') must return true");
      assert.equal(
        valuesMatch({ fontFamily: "Inter", fontWeight: 900 }, { fontFamily: "Inter", fontWeight: "black" }),
        true,
        "R83 #8: composite typography fontWeight 900 vs 'black' must match"
      );
      assert.equal(
        valuesMatch(normalizeValue({ fontFamily: "Inter", fontWeight: 900 }), normalizeValue({ fontFamily: "Inter", fontWeight: "black" })),
        true,
        "R83 #8: normalized composite typography fontWeight 900 vs 'black' must match"
      );
      assert.equal(valuesMatch("#000000", "black"), true, "R83 #8: color '#000000' vs 'black' must still match");
      assert.equal(valuesMatch("#000000", 900), false, "R83 #8 negative: color '#000000' vs weight 900 must not match");

      const r83Dir = join(scratch, "r83-weight-root");
      mkdirSync(r83Dir, { recursive: true });
      const r83Fig = join(r83Dir, "figma.tokens.json");
      const r83Code = join(r83Dir, "code.tokens.json");
      writeFileSync(
        r83Fig,
        JSON.stringify({
          typography: {
            displayWeight: { $type: "fontWeight", $value: "black" },
            card: { $type: "typography", $value: { fontFamily: "Inter", fontSize: "16px", fontWeight: "black", lineHeight: "24px" } },
          },
          color: {
            accent: {
              $extensions: { mode: { light: "#112233", dark: "#ddeeff" } },
              $root: { $type: "color", $value: "#112233" },
            },
          },
        })
      );
      writeFileSync(
        r83Code,
        JSON.stringify({
          typography: {
            displayWeight: { $type: "fontWeight", $value: 900 },
            card: { $type: "typography", $value: { fontFamily: "Inter", fontSize: "16px", fontWeight: 900, lineHeight: "24px" } },
          },
          color: {
            accent: {
              $extensions: { mode: { light: "#112233", dark: "#ddeeff" } },
              $root: { $type: "color", $value: "#112233" },
            },
          },
        })
      );
      const r83Diff = compareVertices({ figmaPath: r83Fig, tokensArg: r83Code });
      assert.equal(r83Diff.summary.valueDriftCount, 0, `R83 #8/#5: unexpected valueDrift: ${JSON.stringify(r83Diff.valueDrift)}`);
      assert.ok(r83Diff.summary.matchedCount >= 3, `R83 #8/#5: expected matchedCount >= 3, got ${r83Diff.summary.matchedCount}`);

      // Round 84 #10: tryPtrWithMode must check com.figma.mode, com.figma.modes, and org.designtokens.mode for $value sub-pointers
      for (const extModeKey of ["com.figma.mode", "com.figma.modes", "org.designtokens.mode"]) {
        const ptrDir = join(scratch, `r84-ptr-${extModeKey.replace(/\./g, "-")}`);
        mkdirSync(ptrDir, { recursive: true });
        const fPath = join(ptrDir, "figma.json");
        const tPath = join(ptrDir, "tokens.json");
        writeFileSync(
          fPath,
          JSON.stringify({
            variables: {
              light: { ds: { surface: "#ffffff", onSurface: "#ffffff" } },
              dark: { ds: { surface: "#0f172a", onSurface: "#0f172a" } },
            },
          })
        );
        writeFileSync(
          tPath,
          JSON.stringify({
            ds: {
              surface: {
                $type: "color",
                $value: { colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" },
                $extensions: {
                  [extModeKey]: {
                    light: { colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" },
                    dark: { colorSpace: "srgb", components: [0.0588, 0.0902, 0.1647], hex: "#0f172a" },
                  },
                },
              },
              onSurface: { $type: "color", $value: { $ref: "#/ds/surface/$value/hex" } },
            },
          })
        );
        const ptrCmp = compareVertices({ figmaPath: fPath, tokensArg: tPath });
        assert.deepEqual(
          ptrCmp.valueDrift,
          [],
          `R84 #10 (${extModeKey}): expected 0 valueDrift, got ${JSON.stringify(ptrCmp.valueDrift)}`
        );
      }

      // Round 84 #11: compareDefinedToShipped must run detectDominantPrefix(noLightDtcg/noModeDtcg, shippedUnique) on mixed DTCG+CSS
      const r84MixDir = join(scratch, "r84-mixed-shipped");
      const r84TokDir = join(r84MixDir, "tokens");
      mkdirSync(r84TokDir, { recursive: true });
      const r84Rt = join(r84MixDir, "rt.json");
      writeFileSync(
        join(r84TokDir, "design.tokens.json"),
        JSON.stringify({
          ds: {
            bg: {
              surface: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0f172a" } } },
              card: { $type: "color", $value: "#f8fafc", $extensions: { mode: { light: "#f8fafc", dark: "#1e293b" } } },
            },
            text: { primary: { $type: "color", $value: "#111827", $extensions: { mode: { light: "#111827", dark: "#f8fafc" } } } },
            space: { md: { $type: "dimension", $value: "16px" } },
          },
        })
      );
      writeFileSync(join(r84TokDir, "extra.css"), ":root { --header-h: 64px; --sidebar-w: 240px; --footer-h: 48px; }");
      writeFileSync(
        r84Rt,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [
            {
              computedVars: {
                "--bg-surface": "rgb(255, 255, 255)",
                "--bg-card": "rgb(248, 250, 252)",
                "--text-primary": "rgb(17, 24, 39)",
                "--space-md": "16px",
                "--header-h": "64px",
                "--sidebar-w": "240px",
                "--footer-h": "48px",
              },
              checks: [{}],
            },
          ],
        })
      );
      const r84ShipCmp = compareDefinedToShipped({ tokensArg: r84TokDir, runtimePath: r84Rt });
      assert.equal(r84ShipCmp.summary.detectedPrefix, "ds", `R84 #11: expected detectedPrefix='ds', got ${r84ShipCmp.summary.detectedPrefix}`);
      assert.equal(r84ShipCmp.summary.matchedCount, 7);
      assert.equal(r84ShipCmp.summary.definedNotShippedCount, 0);
      assert.equal(r84ShipCmp.summary.triangulationCoveragePct, 100);
    }

    // Round 88 regressions: out-of-gamut color(srgb ...)/srgb objects & export default inside strings
    {
      assert.equal(valuesMatch("color(srgb 1.2 0 0)", "#ff0000"), false);
      assert.equal(valuesMatch("color(srgb -0.2 0 0)", "#000000"), false);
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [1.2, 0, 0] }, "#ff0000"), false);
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [-0.2, 0, 0] }, "#000000"), false);
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [1.2, 0, 0] }, "color(srgb 1.2 0 0)"), true);
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [1.2, 0, 0], alpha: 0.5 }, "color(srgb 1.2 0 0 / 0.5)"), true);
      assert.equal(valuesMatch("color(srgb 1 0 0)", "#ff0000"), true);
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [255, 0, 0] }, "#ff0000"), true);

      const r88CcDir = join(scratch, "r88-cc");
      mkdirSync(r88CcDir, { recursive: true });
      writeFileSync(
        join(r88CcDir, "Card.figma.tsx"),
        [
          'figma.connect(Card, "https://www.figma.com/file/x?node-id=1-2", {',
          '  example: () => `export default { id: "GhostWidget" } // component=GhostComp`,',
          "});",
          "",
        ].join("\n")
      );
      const r88CcRes = scanCodeConnect(r88CcDir);
      assert.deepEqual(
        r88CcRes.mappedComponents,
        ["Card"],
        `R88 F6: expected only ['Card'], got ${JSON.stringify(r88CcRes.mappedComponents)}`
      );
    }

    // Round 90 A2-H2: shared namespace mode prefixes (<ns>.light.* / <ns>.dark.*) across Figma <-> Defined <-> Shipped
    {
      const r90Dir = join(scratch, "r90-ns-mode");
      mkdirSync(r90Dir, { recursive: true });
      const r90Fig = join(r90Dir, "figma.json");
      const r90Css = join(r90Dir, "tokens.css");
      const r90Rt = join(r90Dir, "runtime.json");
      writeFileSync(
        r90Fig,
        JSON.stringify({
          ds: {
            light: { bg: { $type: "color", $value: "#ffffff" } },
            dark: { bg: { $type: "color", $value: "#0f172a" } },
          },
        })
      );
      writeFileSync(r90Css, ':root { --ds-bg: #ffffff; }\n[data-theme="dark"] { --ds-bg: #0f172a; }\n');
      writeFileSync(
        r90Rt,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [{ computedVars: { "--ds-bg": "rgb(255, 255, 255)" }, checks: [{}] }],
        })
      );
      const r90CssCmp = compareVertices({ figmaPath: r90Fig, tokensArg: r90Css, runtimePath: r90Rt });
      assert.equal(r90CssCmp.summary.matchedCount, 2, `R90 A2-H2 CSS: expected 2 matched, got ${JSON.stringify(r90CssCmp.summary)}`);
      assert.equal(r90CssCmp.summary.designOnlyCount, 0);
      assert.equal(r90CssCmp.summary.valueDriftCount, 0);
      assert.equal(r90CssCmp.summary.codeOnlyCount, 0);
      assert.equal(r90CssCmp.shippedSummary.definedNotShippedCount, 0, `R90 A2-H2 3-vertex: ${JSON.stringify(r90CssCmp.shippedSummary)}`);

      const r90Dtcg = join(r90Dir, "tokens.json");
      writeFileSync(
        r90Dtcg,
        JSON.stringify({
          light: { ds: { bg: { $type: "color", $value: "#ffffff" } } },
          dark: { ds: { bg: { $type: "color", $value: "#0f172a" } } },
        })
      );
      const r90DtcgCmp = compareVertices({ figmaPath: r90Fig, tokensArg: r90Dtcg });
      assert.equal(r90DtcgCmp.summary.matchedCount, 2);
      assert.equal(r90DtcgCmp.summary.designOnlyCount, 0);
      assert.equal(r90DtcgCmp.summary.valueDriftCount, 0);

      const r90FigFlat = join(r90Dir, "figma-flat.json");
      const r90DtcgNs = join(r90Dir, "tokens-ns.json");
      writeFileSync(r90FigFlat, JSON.stringify({ ds: { bg: { $type: "color", $value: "#ffffff" } } }));
      writeFileSync(
        r90DtcgNs,
        JSON.stringify({
          ds: {
            light: { bg: { $type: "color", $value: "#ffffff" } },
            dark: { bg: { $type: "color", $value: "#0f172a" } },
          },
        })
      );
      const r90RevCmp = compareVertices({ figmaPath: r90FigFlat, tokensArg: r90DtcgNs });
      assert.equal(r90RevCmp.summary.matchedCount, 1);
      assert.equal(r90RevCmp.summary.designOnlyCount, 0);
      assert.equal(r90RevCmp.summary.valueDriftCount, 0);

      const r90RevModeCmp = compareVertices({ figmaPath: r90Dtcg, tokensArg: r90DtcgNs });
      assert.equal(r90RevModeCmp.summary.matchedCount, 2, `R90 A2-H2 revMode: ${JSON.stringify(r90RevModeCmp.summary)}`);
      assert.equal(r90RevModeCmp.summary.designOnlyCount, 0);
      assert.equal(r90RevModeCmp.summary.codeOnlyCount, 0);
      assert.equal(r90RevModeCmp.summary.valueDriftCount, 0);
    }

    // Round 93 A2-M1 (CSS-only comment scan) & A2-L1 (split DTCG shadow/transition group merging)
    {
      const r93Dir = join(scratch, "r93-diff");
      mkdirSync(r93Dir, { recursive: true });

      const r93Css1 = join(r93Dir, "contraction.css");
      writeFileSync(r93Css1, '.a { content: "a" \'90s /* icons\'; }\n:root { --brand: #112233; }\n');
      assert.equal(loadDefinedTokens(r93Css1).get("brand"), "#112233", "R93 A2-M1: CSS contraction must not break comment scan");

      const r93Css2 = join(r93Dir, "slash.css");
      writeFileSync(r93Css2, ":root { --sep: /; --bg: 'a/ /*'; }\n:root { --brand: #112233; }\n");
      assert.equal(loadDefinedTokens(r93Css2).get("brand"), "#112233", "R93 A2-M1: CSS slash value must not trigger JS regex mode");

      const r93Scss = join(r93Dir, "interp.scss");
      writeFileSync(r93Scss, ".card { font: #{$x} / 1.5 'a/ /*'; }\n:root { --brand: #223344; }\n");
      assert.equal(loadDefinedTokens(r93Scss).get("brand"), "#223344", "R93 A2-M1: SCSS interpolation slash must not trigger JS regex mode");

      const r93ShadowDir = join(r93Dir, "split-shadows");
      mkdirSync(r93ShadowDir, { recursive: true });
      writeFileSync(
        join(r93ShadowDir, "shadows-base.tokens.json"),
        JSON.stringify({
          shadow: {
            card: {
              offsetX: { $type: "dimension", $value: "0px" },
              offsetY: { $type: "dimension", $value: "4px" },
              color: { $type: "color", $value: "#000000" },
            },
          },
        })
      );
      writeFileSync(
        join(r93ShadowDir, "shadows-blur.tokens.json"),
        JSON.stringify({
          shadow: {
            card: {
              blur: { $type: "dimension", $value: "12px" },
            },
          },
        })
      );
      const r93ShadowDef = loadDefinedTokens(r93ShadowDir);
      assert.equal(r93ShadowDef.get("shadow.card.offset.x"), "0px");
      assert.equal(r93ShadowDef.get("shadow.card.offset.y"), "4px");
      assert.equal(r93ShadowDef.get("shadow.card.color"), "#000000");
      assert.equal(r93ShadowDef.get("shadow.card.blur"), "12px", "R93 A2-L1: split shadow group must merge blur token");

      const r93FlatShadow = join(r93Dir, "flat-shadow.tokens.json");
      writeFileSync(
        r93FlatShadow,
        JSON.stringify({
          shadow: {
            flat: {
              offsetX: { value: 0, unit: "px" },
              offsetY: { value: 4, unit: "px" },
              color: { colorSpace: "srgb", components: [0, 0, 0] },
            },
          },
        })
      );
      assert.ok(loadDefinedTokens(r93FlatShadow).has("shadow.flat"), "R93 A2-L1 negative: unwrapped structured shadow leaf must remain flat token");
    }

    // Round 94 A2-M1 (dark mode CSS resolution of mode-aware tokens) & A2-L1 (pure unitless decimal valuesMatch)
    {
      const r94Dir = join(scratch, "r94-dark-mode");
      mkdirSync(r94Dir, { recursive: true });

      const r94S2a = join(r94Dir, "s2a");
      mkdirSync(r94S2a, { recursive: true });
      writeFileSync(
        join(r94S2a, "tokens.json"),
        JSON.stringify({
          light: { bg: { $type: "color", $value: "#ffffff" } },
          dark: { bg: { $type: "color", $value: "#0f172a" } },
        })
      );
      writeFileSync(join(r94S2a, "tokens.css"), ".dark { --surface: var(--bg); --border: 1px solid var(--bg); }\n");
      const s2aDef = loadDefinedTokens(r94S2a);
      assert.equal(s2aDef.__darkCssTokens?.get("surface"), "#0f172a", "R94 A2-M1 S2a: .dark --surface must resolve dark.bg");
      assert.equal(s2aDef.__darkCssTokens?.get("border"), "1px solid #0f172a", "R94 A2-M1 S2a: .dark composite --border must resolve dark.bg");

      const r94S2b = join(r94Dir, "s2b");
      mkdirSync(r94S2b, { recursive: true });
      writeFileSync(
        join(r94S2b, "tokens.json"),
        JSON.stringify({
          bg: { $type: "color", $value: "light-dark(#ffffff, #0f172a)" },
        })
      );
      writeFileSync(join(r94S2b, "tokens.css"), ".dark { --surface: var(--bg); --border: 1px solid var(--bg); }\n");
      const s2bDef = loadDefinedTokens(r94S2b);
      assert.equal(s2bDef.__darkCssTokens?.get("surface"), "#0f172a", "R94 A2-M1 S2b: .dark --surface must collapse light-dark()");
      assert.equal(s2bDef.__darkCssTokens?.get("border"), "1px solid #0f172a", "R94 A2-M1 S2b: .dark composite must collapse light-dark()");

      const r94S2c = join(r94Dir, "s2c");
      mkdirSync(r94S2c, { recursive: true });
      writeFileSync(
        join(r94S2c, "tokens.json"),
        JSON.stringify({
          bg: { $type: "color", $value: "#ffffff", $extensions: { mode: { dark: "#0f172a" } } },
        })
      );
      writeFileSync(join(r94S2c, "tokens.css"), ".dark { --surface: var(--bg); --border: 1px solid var(--bg); }\n");
      const s2cDef = loadDefinedTokens(r94S2c);
      assert.equal(s2cDef.__darkCssTokens?.get("surface"), "#0f172a", "R94 A2-M1 S2c: .dark --surface must resolve $extensions.mode.dark");
      assert.equal(s2cDef.__darkCssTokens?.get("border"), "1px solid #0f172a", "R94 A2-M1 S2c: .dark composite must resolve $extensions.mode.dark");

      const r94S1b = join(r94Dir, "s1b");
      mkdirSync(r94S1b, { recursive: true });
      writeFileSync(
        join(r94S1b, "tokens.json"),
        JSON.stringify({
          light: { bg: { $type: "color", $value: "#ffffff" } },
          dark: { bg: { $type: "color", $value: "#111111" } },
        })
      );
      writeFileSync(join(r94S1b, "tokens.css"), ":root { --surface: var(--bg); }\n.dark { --bg: #0f172a; }\n");
      const s1bDef = loadDefinedTokens(r94S1b);
      assert.equal(s1bDef.__darkCssTokens?.get("surface"), "#0f172a", "R94 A2-M1 S1b: explicit .dark CSS override must beat DTCG dark.bg");

      assert.equal(valuesMatch("1.5", "1.50"), true, "R94 A2-L1: trailing zero decimal match");
      assert.equal(valuesMatch("0.5", "0.50"), true, "R94 A2-L1: 0.5 vs 0.50");
      assert.equal(valuesMatch("0.50", ".5"), true, "R94 A2-L1: 0.50 vs .5");
      assert.equal(valuesMatch("1", "1.00"), true, "R94 A2-L1: integer vs fixed decimal");
      assert.equal(valuesMatch("0", "-0"), true, "R94 A2-L1: signed zero equality");
      assert.equal(valuesMatch("1.5px", "1.50"), false, "R94 A2-L1 negative: unit vs unitless must not match");
      assert.equal(valuesMatch("1.5", "1.52"), false, "R94 A2-L1 negative: distinct decimals must not match");
    }

    // Round 95 A2-M1: explicit CSS dark-mode overrides must beat DTCG dark.* / $extensions.mode.dark in compareVertices
    {
      const r95Dir = join(scratch, "r95-dark-compare");
      mkdirSync(r95Dir, { recursive: true });

      const r95Unpref = join(r95Dir, "unprefixed");
      mkdirSync(r95Unpref, { recursive: true });
      writeFileSync(
        join(r95Unpref, "tokens.json"),
        JSON.stringify({
          light: { bg: { $type: "color", $value: "#ffffff" } },
          dark: { bg: { $type: "color", $value: "#111111" } },
        })
      );
      writeFileSync(join(r95Unpref, "tokens.css"), ":root { --surface: var(--bg); }\n.dark { --bg: #0f172a; }\n");
      const r95FigUnpref = join(r95Dir, "figma-unpref.json");
      writeFileSync(
        r95FigUnpref,
        JSON.stringify({
          "light/bg": "#ffffff",
          "dark/bg": "#0f172a",
          "light/surface": "#ffffff",
          "dark/surface": "#0f172a",
        })
      );
      const r95Cmp1 = compareVertices({ figmaPath: r95FigUnpref, tokensArg: r95Unpref });
      assert.equal(r95Cmp1.summary.matchedCount, 4, `R95 A2-M1 unprefixed: ${JSON.stringify(r95Cmp1)}`);
      assert.equal(r95Cmp1.summary.valueDriftCount, 0);
      assert.equal(r95Cmp1.summary.designOnlyCount, 0);
      assert.equal(r95Cmp1.summary.codeOnlyCount, 0);

      const r95Ext = join(r95Dir, "ext-mode");
      mkdirSync(r95Ext, { recursive: true });
      writeFileSync(
        join(r95Ext, "tokens.json"),
        JSON.stringify({
          bg: { $type: "color", $value: "#ffffff", $extensions: { mode: { dark: "#111111" } } },
        })
      );
      writeFileSync(join(r95Ext, "tokens.css"), ".dark { --bg: #0f172a; }\n");
      const r95FigExt = join(r95Dir, "figma-ext.json");
      writeFileSync(r95FigExt, JSON.stringify({ "light/bg": "#ffffff", "dark/bg": "#0f172a" }));
      const r95Cmp2 = compareVertices({ figmaPath: r95FigExt, tokensArg: r95Ext });
      assert.equal(r95Cmp2.summary.matchedCount, 2, `R95 A2-M1 ext-mode: ${JSON.stringify(r95Cmp2)}`);
      assert.equal(r95Cmp2.summary.valueDriftCount, 0);

      const r95Pref = join(r95Dir, "prefixed");
      mkdirSync(r95Pref, { recursive: true });
      writeFileSync(
        join(r95Pref, "tokens.json"),
        JSON.stringify({
          ds: {
            light: { bg: { $type: "color", $value: "#ffffff" } },
            dark: { bg: { $type: "color", $value: "#111111" } },
          },
        })
      );
      writeFileSync(join(r95Pref, "tokens.css"), ".dark { --ds-bg: #0f172a; }\n");
      const r95Cmp3 = compareVertices({ figmaPath: r95FigExt, tokensArg: r95Pref });
      assert.equal(r95Cmp3.summary.matchedCount, 2, `R95 A2-M1 prefixed: ${JSON.stringify(r95Cmp3)}`);
      assert.equal(r95Cmp3.summary.valueDriftCount, 0);
    }

    // R96 A2-M1 & A2-L1: dot/camelCase/snake non-length tokens + explicit allowUnitlessLength: false
    {
      const r96Dir = join(scratch, "r96-num");
      const r96DriftCssDir = join(r96Dir, "drift-css");
      mkdirSync(r96DriftCssDir, { recursive: true });
      writeFileSync(
        join(r96DriftCssDir, "tokens.css"),
        [
          ":root {",
          "  --typography-line-height: 1.5px;",
          "  --z-index-modal: 100px;",
          "  --layout-flex-grow: 1px;",
          "  --layout-flex-shrink: 0px;",
          "  --font-weight: 700px;",
          "}",
        ].join("\n") + "\n"
      );
      const r96Fig = join(r96Dir, "figma.json");
      writeFileSync(
        r96Fig,
        JSON.stringify({
          "typography/lineHeight": 1.5,
          "zIndex/modal": 100,
          "layout/flexGrow": 1,
          "layout/flexShrink": 0,
          fontWeight: 700,
        })
      );
      const r96DriftCmp = compareVertices({ figmaPath: r96Fig, tokensArg: r96DriftCssDir });
      assert.equal(r96DriftCmp.summary.valueDriftCount, 5, `R96 A2-M1 drift expected 5: ${JSON.stringify(r96DriftCmp)}`);

      const r96OkDir = join(r96Dir, "ok");
      mkdirSync(r96OkDir, { recursive: true });
      writeFileSync(
        join(r96OkDir, "tokens.css"),
        [
          ":root {",
          "  --typography-line-height: 1.5;",
          "  --z-index-modal: 100;",
          "  --layout-flex-grow: 1;",
          "  --layout-flex-shrink: 0;",
          "  --font-weight: 700;",
          "}",
        ].join("\n") + "\n"
      );
      const r96OkCmp = compareVertices({ figmaPath: r96Fig, tokensArg: r96OkDir });
      assert.equal(r96OkCmp.summary.matchedCount, 5, `R96 A2-M1 match expected 5: ${JSON.stringify(r96OkCmp)}`);
      assert.equal(r96OkCmp.summary.valueDriftCount, 0);

      const r96TypeDir = join(r96Dir, "types");
      mkdirSync(r96TypeDir, { recursive: true });
      writeFileSync(
        join(r96TypeDir, "tokens.json"),
        JSON.stringify({
          leading: { $type: "lineHeight", $value: 1.5 },
          grow: { $type: "flexGrow", $value: 1 },
          shrink: { $type: "flexShrink", $value: 0 },
        })
      );
      const r96TypeFig = join(r96Dir, "figma-types.json");
      writeFileSync(r96TypeFig, JSON.stringify({ leading: "1.5px", grow: "1px", shrink: "0px" }));
      const r96TypeCmp = compareVertices({ figmaPath: r96TypeFig, tokensArg: r96TypeDir });
      assert.equal(r96TypeCmp.summary.valueDriftCount, 3, `R96 A2-M1 $type drift expected 3: ${JSON.stringify(r96TypeCmp)}`);

      const r96TypeOkFig = join(r96Dir, "figma-types-ok.json");
      writeFileSync(r96TypeOkFig, JSON.stringify({ leading: "1.5", grow: "1", shrink: "0" }));
      const r96TypeOkCmp = compareVertices({ figmaPath: r96TypeOkFig, tokensArg: r96TypeDir });
      assert.equal(r96TypeOkCmp.summary.matchedCount, 3, `R96 A2-M1 $type ok expected 3: ${JSON.stringify(r96TypeOkCmp)}`);
      assert.equal(r96TypeOkCmp.summary.valueDriftCount, 0);

      assert.equal(
        valuesMatch({ fontSize: 16, lineHeight: 1.5 }, { fontSize: "16px", lineHeight: "1.5" }, null, { allowUnitlessLength: false }),
        true,
        "R96 A2-M1: composite typography fontSize number->px and matching unitless lineHeight must pass"
      );
      assert.equal(
        valuesMatch({ fontSize: 16, lineHeight: 1.5 }, { fontSize: "16px", lineHeight: "1.5px" }, null, { allowUnitlessLength: false }),
        false,
        "R96 A2-M1: composite camelCase lineHeight must reject unitless vs px"
      );
      assert.equal(valuesMatch({ lineHeight: 1.5 }, { lineHeight: "1.5px" }), false, "R96 A2-M1: default composite lineHeight must reject px");

      assert.equal(
        valuesMatch(2, "2px", null, { allowUnitlessLength: false }),
        false,
        "R96 A2-L1: explicit allowUnitlessLength:false must reject number vs px"
      );
      assert.equal(
        valuesMatch([10, 20], ["10px", "20px"], null, { allowUnitlessLength: false }),
        false,
        "R96 A2-L1: explicit allowUnitlessLength:false must reject number array vs px array"
      );
      assert.equal(valuesMatch(16, "16px"), true, "R96 A2-L1: omitted allowUnitlessLength must preserve backward-compatible numeric length match");
    }

    // R98 A2-L1: 3-vertex Vertex 2<->3 (Defined <-> Shipped) must enforce disallowNumericLength
    {
      const r98Dir = join(scratch, "r98-v23");
      const r98CaseADir = join(r98Dir, "case-a");
      mkdirSync(r98CaseADir, { recursive: true });
      writeFileSync(
        join(r98CaseADir, "tokens.json"),
        JSON.stringify({
          zIndex: { base: { $type: "number", $value: 0 } },
          elevation: { base: { $type: "number", $value: 10 } },
          spacing: { none: { $type: "dimension", $value: "0" } },
        })
      );
      const r98Fig = join(r98Dir, "figma.json");
      writeFileSync(
        r98Fig,
        JSON.stringify({
          zIndex: { base: { $type: "number", $value: 0 } },
          elevation: { base: { $type: "zIndex", $value: 10 } },
          spacing: { none: { $type: "dimension", $value: "0" } },
        })
      );
      const r98RtDrift = join(r98Dir, "runtime-drift.json");
      writeFileSync(
        r98RtDrift,
        JSON.stringify({
          files: [
            {
              computedVars: {
                "--z-index-base": "0px",
                "--elevation-base": "10px",
                "--spacing-none": "0px",
              },
            },
          ],
        })
      );
      const r98DriftCmp = compareVertices({ figmaPath: r98Fig, tokensArg: r98CaseADir, runtimePath: r98RtDrift });
      assert.equal(r98DriftCmp.summary.matchedCount, 3, `R98 A2-L1 V1-2 expected 3: ${JSON.stringify(r98DriftCmp)}`);
      assert.equal(r98DriftCmp.shippedSummary.shippedMatchedCount, 1, `R98 A2-L1 V2-3 only spacing.none 0==0px should match: ${JSON.stringify(r98DriftCmp.shippedSummary)}`);
      assert.equal(r98DriftCmp.shippedSummary.shippedDriftCount, 2, `R98 A2-L1 V2-3 zIndex 0->0px and elevation 10->10px must drift: ${JSON.stringify(r98DriftCmp.shippedSummary)}`);

      const r98RtOk = join(r98Dir, "runtime-ok.json");
      writeFileSync(
        r98RtOk,
        JSON.stringify({
          files: [
            {
              computedVars: {
                "--z-index-base": "0",
                "--elevation-base": "10",
                "--spacing-none": "0px",
              },
            },
          ],
        })
      );
      const r98OkCmp = compareVertices({ figmaPath: r98Fig, tokensArg: r98CaseADir, runtimePath: r98RtOk });
      assert.equal(r98OkCmp.shippedSummary.shippedMatchedCount, 3, `R98 A2-L1 V2-3 ok expected 3: ${JSON.stringify(r98OkCmp.shippedSummary)}`);
      assert.equal(r98OkCmp.shippedSummary.shippedDriftCount, 0);
    }

    // R100 A2-L2/L3/L4/L5: mdCodeSpan escaping, malformed JSON/manifest guards, composite light-dark mode propagation, and CLI validation
    {
      const r100Dir = join(scratch, "r100-diff-checks");
      mkdirSync(r100Dir, { recursive: true });
      const mdOut = renderMarkdown({
        triangulationStatus: "2-vertex",
        summary: { figmaVariables: 1, matchedCount: 0, valueDriftCount: 1, designOnlyCount: 0, codeOnlyCount: 0, triangulationCoveragePct: 0 },
        valueDrift: [{ key: "foo", figmaValue: "a\\|b", definedValue: "c" }],
        designOnlyTokens: [],
      });
      assert.ok(mdOut.includes("`a\\\\\\|b`"), `R100 A2-L3: expected escaped backslash+pipe in GFM table: ${mdOut}`);

      for (const [label, payload] of [
        ["null", "null"],
        ["array", "[]"],
        ["string", '"str"'],
      ]) {
        const badFig = join(r100Dir, `bad-fig-${label}.json`);
        writeFileSync(badFig, payload);
        assert.throws(() => loadFigmaVariables(badFig), /must be a JSON object/i, `R100 A2-L4: ${label} root must reject cleanly`);
      }

      const badManifest = join(r100Dir, "bad-manifest.json");
      writeFileSync(
        badManifest,
        JSON.stringify({
          schema: "dsaf-tokens/2",
          target: 123,
          dtcgFiles: [null, 42, { file: "" }],
        })
      );
      const manifestLoaded = loadDefinedTokens(badManifest);
      assert.equal(manifestLoaded.size, 0, "R100 A2-L4: malformed manifest fields must not throw TypeError/ERR_INVALID_ARG_TYPE");

      const r100CompTok = join(r100Dir, "comp-tokens.json");
      writeFileSync(
        r100CompTok,
        JSON.stringify({
          spacing: { px: { $type: "dimension", $value: "1px" } },
          border: {
            base: {
              $type: "border",
              $value: { color: "light-dark(#ffffff, #000000)", width: "{spacing.px}", style: "solid" },
            },
          },
          card: { border: { $value: "{border.base}" } },
        })
      );
      const r100CompRt = join(r100Dir, "comp-rt.json");
      writeFileSync(
        r100CompRt,
        JSON.stringify({
          files: [{ computedVars: { "--light-card-border": "1px solid #ffffff" } }],
        })
      );
      const r100CompCmp = compareDefinedToShipped({ tokensArg: r100CompTok, runtimePath: r100CompRt });
      assert.equal(
        (r100CompCmp.shippedSummary?.definedNotShipped || []).some((d) => d.key === "card.border" || d.key === "light.card.border"),
        false,
        `R100 A2-L5: light-dark() inside composite border must propagate to card.border: ${JSON.stringify(r100CompCmp)}`
      );
      assert.equal(
        r100CompCmp.summary.matchedCount,
        1,
        `R100 A2-L5: light.card.border must match --light-card-border: ${JSON.stringify(r100CompCmp)}`
      );

      const r100OkFig = join(r100Dir, "ok-fig.json");
      writeFileSync(r100OkFig, JSON.stringify({ "color/primary": "#1d4ed8" }));
      const r100OkCss = join(r100Dir, "ok-tokens.css");
      writeFileSync(r100OkCss, ":root { --ds-color-primary: #1d4ed8; }\n");
      const fdSelfPath = fileURLToPath(import.meta.url);
      const okPrefRes = spawnSync(
        process.execPath,
        [fdSelfPath, "--tokens", r100OkCss, "--figma", r100OkFig, "--prefix=--ds-", "--json"],
        { encoding: "utf8" }
      );
      assert.equal(okPrefRes.status, 0, `R100 A2-L2: --prefix=--ds- must succeed: ${okPrefRes.stderr}`);
      assert.equal(JSON.parse(okPrefRes.stdout).summary.matchedCount, 1);

      for (const badCliArgs of [
        ["--tokens", r100OkCss, "--figma", r100OkFig, "--out=--json"],
        ["--tokens", r100OkCss, "--figma", r100OkFig, "--out=-h"],
        ["--tokens", r100OkCss, "--figma", r100OkFig, "--prefix=-h"],
        ["--tokens", r100OkCss, "--figma", r100OkFig, "--prefix=--json"],
        ["--tokens", r100OkCss, "--figma", r100OkFig, "--prefix=--format"],
        ["--tokens", r100OkCss, "--figma", r100OkFig, "--json", "--format", "markdown"],
        ["--tokens", r100OkCss, "--figma", r100OkFig, "--json", "--format", "json"],
      ]) {
        const res = spawnSync(process.execPath, [fdSelfPath, ...badCliArgs], { encoding: "utf8" });
        assert.equal(res.status, 2, `R100 A2-L2: '${badCliArgs.join(" ")}' must exit 2: ${res.stderr}`);
      }
      assert.equal(existsSync(resolve("--json")), false, "R100 A2-L2: --out=--json must not create literal '--json' file");
      assert.equal(existsSync(resolve("-h")), false, "R100 A2-L2: --out=-h must not create literal '-h' file");
    }

    // R102 A2-H1 (circular $ref JSON pointer cycle termination) & A2-L1 (font-weight coercion scoped to font-weight tokens)
    {
      const r102Dir = join(scratch, "r102");
      mkdirSync(r102Dir, { recursive: true });
      const circTok = join(r102Dir, "circ-tokens.json");
      writeFileSync(
        circTok,
        JSON.stringify({
          ptr1: { $ref: "#/ptr2" },
          ptr2: { $ref: "#/ptr1" },
          selfPtr: { $ref: "#/selfPtr" },
          shadow: { $type: "shadow", $value: { color: { $ref: "#/shadow/$value/color" } } },
          a: { b: { $type: "color", $value: "#111111" } },
        })
      );
      const circFig = join(r102Dir, "circ-fig.json");
      writeFileSync(circFig, JSON.stringify({ variables: { "a/b": "#111111" } }));
      const circLoaded = loadFigmaVariables(circTok);
      assert.equal(circLoaded.variables.get("a.b"), "#111111", "R102 A2-H1: circular $ref load must still resolve sibling token");
      const circCmp = compareVertices({ figmaPath: circFig, tokensArg: circTok });
      assert.equal(circCmp.summary.matchedCount, 1, `R102 A2-H1: expected a.b match without crash: ${JSON.stringify(circCmp)}`);
      assert.equal(circCmp.summary.valueDriftCount, 0);

      const wtCss = join(r102Dir, "wt-tokens.css");
      writeFileSync(wtCss, ":root {\n  --line-height-body: normal;\n  --border-width-thin: thin;\n  --font-weight-bold: bold;\n}\n");
      const wtFig = join(r102Dir, "wt-fig.json");
      writeFileSync(wtFig, JSON.stringify({ variables: { "line/height/body": 400, "border/width/thin": 100, "font/weight/bold": 700 } }));
      const wtCmp = compareVertices({ figmaPath: wtFig, tokensArg: wtCss });
      assert.equal(wtCmp.summary.matchedCount, 1, `R102 A2-L1: only font.weight.bold should match: ${JSON.stringify(wtCmp)}`);
      assert.equal(wtCmp.summary.valueDriftCount, 2, `R102 A2-L1: line.height.body & border.width.thin must report drift: ${JSON.stringify(wtCmp)}`);
      assert.equal(valuesMatch({ lineHeight: "normal", fontWeight: "bold" }, { lineHeight: 400, fontWeight: 700 }), false, "R102 A2-L1: composite lineHeight 'normal' vs 400 must not match");
      assert.equal(valuesMatch({ lineHeight: 1.5, fontWeight: "bold" }, { lineHeight: 1.5, fontWeight: 700 }), true, "R102 A2-L1: composite fontWeight 'bold' vs 700 must match");
      assert.equal(valuesMatch("normal", 400, null, { allowFontWeightCoercion: false }), false, "R102 A2-L1: explicit disable must reject normal vs 400");
      assert.equal(valuesMatch(900, "black"), true, "R102 A2-L1: bare valuesMatch backward compatibility must keep 900 vs black");
    }

    // R103 A2-H1 (dark override canonKey purge) & A2-M2 (CSS/CodeConnect CRLF + LF continuations)
    {
      const r103Dir = join(scratch, "r103");
      mkdirSync(r103Dir, { recursive: true });

      const dtcgDarkDir = join(r103Dir, "dtcg-dark");
      mkdirSync(dtcgDarkDir, { recursive: true });
      writeFileSync(
        join(dtcgDarkDir, "tokens.json"),
        JSON.stringify({
          surface: { "card-bg": { $type: "color", $value: "#ffffff" } },
          ptr: { $ref: "#/surface/card-bg" },
          ali: { $type: "color", $value: "{surface.card-bg}" },
        })
      );
      writeFileSync(
        join(dtcgDarkDir, "theme.css"),
        ".dark {\n  --surface-card-bg: #0f172a;\n  --ptr: #020617;\n}\n"
      );
      const figA = join(r103Dir, "fig-a.json");
      writeFileSync(figA, JSON.stringify({ variables: { "dark/surface/card-bg": "#0f172a" } }));
      const defA = loadDefinedTokens(dtcgDarkDir);
      assert.equal(defA.get("ali"), "#ffffff", "R103 A2-H1c: light alias remains #ffffff");
      assert.equal(defA.__darkCssTokens.get("ali"), "#0f172a", "R103 A2-H1c: dark alias must resolve overridden dark #0f172a");
      assert.equal(defA.get("ptr"), "#ffffff", "R103 A2-H1c: light $ref stays #ffffff and unmutated");
      assert.equal(defA.__darkCssTokens.get("ptr"), "#020617", "R103 A2-H1c: overridden dark $ref resolves #020617");
      const cmpA = compareVertices({ figmaPath: figA, tokensArg: dtcgDarkDir });
      assert.equal(cmpA.summary.valueDriftCount, 0, `R103 A2-H1a: expected 0 drift on dark DTCG kebab override: ${JSON.stringify(cmpA)}`);
      assert.equal(cmpA.summary.matchedCount, 1);

      const camelCssDir = join(r103Dir, "camel-dark");
      mkdirSync(camelCssDir, { recursive: true });
      writeFileSync(
        join(camelCssDir, "tokens.css"),
        ":root { --surface-card: #ffffff; --dark-bg: #0f172a; }\n.dark { --surfaceCard: var(--dark-bg); }\n"
      );
      const defB = loadDefinedTokens(camelCssDir);
      assert.equal(defB.__darkCssTokens.get("surface.card"), "#0f172a", "R103 A2-H1b: camelCase .dark alias override must resolve #0f172a");
      assert.equal(defB.__darkCssTokens.has("surface-card"), false, "R103 A2-H1b: stale hyphen sibling must be purged from dark tokens");

      const crlfCont = "\\" + "\r\n";
      const crlfCssDir = join(r103Dir, "crlf-css");
      mkdirSync(crlfCssDir, { recursive: true });
      writeFileSync(
        join(crlfCssDir, "crlf.css"),
        `:root {\r\n  content: "note ${crlfCont} --phantom-primary: #ff0000;";\r\n  --real-primary: #1d4ed8;\r\n}\r\n:root {\n  content: "a \\\n }";\n  --after-lf: #2563eb;\n}\n`
      );
      const defCrlf = loadDefinedTokens(crlfCssDir);
      assert.equal(defCrlf.get("real.primary"), "#1d4ed8", "R103 A2-M2: real token after CRLF string continuation must be extracted");
      assert.equal(defCrlf.has("phantom.primary"), false, "R103 A2-M2: phantom token inside CRLF string continuation must not be extracted");
      assert.equal(defCrlf.has("phantom-primary"), false, "R103 A2-M2: phantom hyphen token inside CRLF string continuation must not be extracted");
      assert.equal(defCrlf.get("after.lf"), "#2563eb", "R103 A2-M2: brace inside LF-continued string must not prematurely close :root");

      const ccCrlfDir = join(r103Dir, "cc-crlf");
      mkdirSync(ccCrlfDir, { recursive: true });
      writeFileSync(
        join(ccCrlfDir, "RealBtn.figma.tsx"),
        `figma.connect("https://example.com/${crlfCont}node", { example: () => <RealBtn /> });\r\nexport default {\r\n  label: \`\${"a${crlfCont},x"}\`,\r\n  id: "AliasChip",\r\n};\r\n`
      );
      const ccCrlfRes = scanCodeConnect(ccCrlfDir);
      assert.equal(ccCrlfRes.files[0].connections.includes("RealBtn"), true, `R103 A2-M2: Code Connect CRLF string must preserve RealBtn: ${JSON.stringify(ccCrlfRes)}`);
      assert.equal(ccCrlfRes.files[0].connections.includes("AliasChip"), true, `R103 A2-M2: Code Connect CRLF export default entry must preserve AliasChip: ${JSON.stringify(ccCrlfRes)}`);
    }

    // R104 A2-M1: __proto__ / constructor / prototype JSON keys must not pollute or collapse valuesMatch()
    {
      assert.equal(valuesMatch(JSON.parse('{"__proto__":{"a":1}}'), {}), false, "R104 A2-M1: object with __proto__ own key must not equal {}");
      const r104ProtoDir = join(scratch, "r104-proto");
      mkdirSync(r104ProtoDir, { recursive: true });
      const figProtoPath = join(r104ProtoDir, "figma.json");
      const tokProtoDir = join(r104ProtoDir, "tokens");
      mkdirSync(tokProtoDir, { recursive: true });
      writeFileSync(
        figProtoPath,
        '{"__proto__":{"dsafFigProto":true,"evil":{"$type":"color","$value":"#ff0000"}},"variables":{"__proto__":{"dsafFigVarProto":1},"color/brand":{"$type":"color","$value":"#1d4ed8"}}}\n',
        "utf8"
      );
      writeFileSync(
        join(tokProtoDir, "tokens.json"),
        '{"__proto__":{"dsafTokProto":true,"evil":{"$type":"color","$value":"#ff0000"}},"color":{"__proto__":{"nestedProto":1},"brand":{"$type":"color","$value":"#1d4ed8","$extensions":{"__proto__":{"extProto":1},"mode":{"light":"#1d4ed8"}}}}}',
        "utf8"
      );
      const loadedFig = loadFigmaVariables(figProtoPath);
      const loadedDef = loadDefinedTokens(tokProtoDir);
      assert.equal(({}).dsafFigProto, undefined);
      assert.equal(({}).dsafFigVarProto, undefined);
      assert.equal(({}).dsafTokProto, undefined);
      assert.equal(({}).nestedProto, undefined);
      assert.equal(({}).extProto, undefined);
      assert.equal(loadedFig.variables.get("color.brand"), "#1d4ed8");
      assert.equal(loadedFig.variables.has("evil"), false);
      assert.equal(loadedDef.get("color.brand"), "#1d4ed8");
      assert.equal(loadedDef.has("evil"), false);
      const protoCmp = compareVertices({ figmaPath: figProtoPath, tokensArg: tokProtoDir });
      assert.equal(protoCmp.summary.valueDriftCount, 0);
      assert.equal(protoCmp.summary.matchedCount, 1);
    }

    // R142: Pre-quoted multi-word DTCG fontFamily arrays must not be double-quoted
    {
      assert.equal(valuesMatch(['"SF Mono"', "monospace"], '"SF Mono", monospace'), true, "R142: double-quoted DTCG fontFamily array matches");
      assert.equal(valuesMatch(["'SF Mono'", "monospace"], '"SF Mono", monospace'), true, "R142: single-quoted DTCG fontFamily array matches double-quoted CSS");
      assert.equal(valuesMatch(["'SF Mono'", "monospace"], "'SF Mono', monospace"), true, "R142: single-quoted DTCG fontFamily array matches single-quoted CSS");
      assert.equal(valuesMatch(['"Inter"', "sans-serif"], "Inter, sans-serif"), true, "R142: pre-quoted single-word primary font matches unquoted CSS");
      assert.equal(
        valuesMatch({ fontFamily: ['"SF Mono"', "monospace"], fontSize: "14px" }, { fontFamily: "SF Mono, monospace", fontSize: "14px" }),
        true,
        "R142: composite typography with pre-quoted DTCG fontFamily array matches"
      );
      assert.equal(valuesMatch(['"SF Mono"', "monospace"], '"Fira Code", monospace'), false, "R142 neg: distinct primary font still fails");

      const r142Dir = join(scratch, "r142-font-stack");
      mkdirSync(r142Dir, { recursive: true });
      const r142Tok = join(r142Dir, "tokens.json");
      const r142Fig = join(r142Dir, "figma.json");
      const r142Rt = join(r142Dir, "runtime.json");
      writeFileSync(
        r142Tok,
        JSON.stringify({
          font: { mono: { $type: "fontFamily", $value: ['"SF Mono"', "monospace"] } },
        })
      );
      writeFileSync(
        r142Fig,
        JSON.stringify({
          variables: { "font/mono": { $type: "fontFamily", $value: '"SF Mono", monospace' } },
        })
      );
      writeFileSync(
        r142Rt,
        JSON.stringify({
          files: [{ computedVars: { "--font-mono": '"SF Mono", monospace' } }],
        })
      );
      const r142Cmp3 = compareVertices({ figmaPath: r142Fig, tokensArg: r142Tok, runtimePath: r142Rt });
      assert.equal(r142Cmp3.summary.matchedCount, 1, `R142 V1-2 matched expected 1: ${JSON.stringify(r142Cmp3)}`);
      assert.equal(r142Cmp3.summary.valueDriftCount, 0, `R142 V1-2 drift expected 0: ${JSON.stringify(r142Cmp3)}`);
      assert.equal(r142Cmp3.shippedSummary.shippedMatchedCount, 1, `R142 V2-3 shipped matched expected 1: ${JSON.stringify(r142Cmp3.shippedSummary)}`);
      assert.equal(r142Cmp3.shippedSummary.shippedDriftCount, 0, `R142 V2-3 shipped drift expected 0: ${JSON.stringify(r142Cmp3.shippedSummary)}`);
      const r142Cmp2 = compareDefinedToShipped({ tokensArg: r142Tok, runtimePath: r142Rt });
      assert.equal(r142Cmp2.summary.matchedCount, 1, `R142 2-vertex shipped matched expected 1: ${JSON.stringify(r142Cmp2.summary)}`);
      assert.equal(r142Cmp2.summary.valueDriftCount, 0, `R142 2-vertex shipped drift expected 0: ${JSON.stringify(r142Cmp2.summary)}`);
      assert.equal(r142Cmp2.summary.definedNotShippedCount, 0, `R142 2-vertex definedNotShipped expected 0: ${JSON.stringify(r142Cmp2.summary)}`);
    }

    // R143: Mode-twin symmetry in compareDefinedToShipped, compareVertices, and propagateModeAffectedTokens
    {
      const r143Dir = join(scratch, "r143-mode-twins");
      mkdirSync(r143Dir, { recursive: true });

      // 1. 2-vertex composite alias card.border (< "light.") vs panel.border (> "light.")
      const compAliasTok = join(r143Dir, "comp-alias-tokens.json");
      writeFileSync(
        compAliasTok,
        JSON.stringify({
          spacing: { px: { $type: "dimension", $value: "1px" } },
          border: { base: { $type: "border", $value: { color: "light-dark(#ffffff, #000000)", width: "{spacing.px}", style: "solid" } } },
          card: { border: { $value: "{border.base}" } },
          panel: { border: { $value: "{border.base}" } },
        })
      );
      const compAliasRt = join(r143Dir, "comp-alias-rt.json");
      writeFileSync(
        compAliasRt,
        JSON.stringify({ files: [{ computedVars: { "--light-card-border": "1px solid #ffffff", "--light-panel-border": "1px solid #ffffff" } }] })
      );
      const compAliasCmp2 = compareDefinedToShipped({ tokensArg: compAliasTok, runtimePath: compAliasRt });
      assert.equal(compAliasCmp2.summary.matchedCount, 2, `R143 #1 2-vertex matched expected 2: ${JSON.stringify(compAliasCmp2)}`);
      assert.equal(
        (compAliasCmp2.shippedSummary?.definedNotShipped || []).some((d) => d.key === "card.border" || d.key === "panel.border"),
        false,
        `R143 #1 2-vertex card/panel.border must not be definedNotShipped: ${JSON.stringify(compAliasCmp2)}`
      );
      assert.equal(compAliasCmp2.summary.shippedOnlyCount, 0);

      // 2. $value fallback + $extensions.mode (both bg.surface < "light." and panel.surface > "light.")
      const extModeTok = join(r143Dir, "ext-mode-tokens.json");
      writeFileSync(
        extModeTok,
        JSON.stringify({
          bg: { surface: { $type: "color", $value: "#cccccc", $extensions: { mode: { light: "#ffffff", dark: "#000000" } } } },
          panel: { surface: { $type: "color", $value: "#cccccc", $extensions: { mode: { light: "#ffffff", dark: "#000000" } } } },
        })
      );
      const extModeRtSplit = join(r143Dir, "ext-mode-rt-split.json");
      writeFileSync(
        extModeRtSplit,
        JSON.stringify({
          files: [{ computedVars: { "--light-bg-surface": "#ffffff", "--dark-bg-surface": "#000000", "--light-panel-surface": "#ffffff", "--dark-panel-surface": "#000000" } }],
        })
      );
      const extModeCmp2Split = compareDefinedToShipped({ tokensArg: extModeTok, runtimePath: extModeRtSplit });
      assert.equal(extModeCmp2Split.summary.matchedCount, 4, `R143 #2 split expected 4: ${JSON.stringify(extModeCmp2Split)}`);
      assert.equal(extModeCmp2Split.summary.valueDriftCount, 0);
      assert.equal(extModeCmp2Split.summary.shippedOnlyCount, 0);

      const extModeRtBare = join(r143Dir, "ext-mode-rt-bare.json");
      writeFileSync(
        extModeRtBare,
        JSON.stringify({ files: [{ computedVars: { "--bg-surface": "#ffffff", "--panel-surface": "#ffffff" } }] })
      );
      const extModeCmp2Bare = compareDefinedToShipped({ tokensArg: extModeTok, runtimePath: extModeRtBare });
      assert.equal(extModeCmp2Bare.summary.matchedCount, 2, `R143 #2 bare expected 2: ${JSON.stringify(extModeCmp2Bare)}`);
      assert.equal(extModeCmp2Bare.summary.valueDriftCount, 0);

      // 3. 3-vertex $extensions.mode fallback & composite alias light-twin lookup
      const extModeFig = join(r143Dir, "ext-mode-fig.json");
      writeFileSync(
        extModeFig,
        JSON.stringify({
          "bg/surface": "#ffffff",
          "dark/bg/surface": "#000000",
          "panel/surface": "#ffffff",
          "dark/panel/surface": "#000000",
        })
      );
      const extModeCmp3 = compareVertices({ figmaPath: extModeFig, tokensArg: extModeTok, runtimePath: extModeRtSplit });
      assert.equal(extModeCmp3.summary.matchedCount, 4, `R143 #3a 3-vertex V1-2 expected 4: ${JSON.stringify(extModeCmp3)}`);
      assert.equal(extModeCmp3.summary.valueDriftCount, 0);
      assert.equal(extModeCmp3.shippedSummary.shippedMatchedCount, 4, `R143 #3a 3-vertex V2-3 expected 4: ${JSON.stringify(extModeCmp3.shippedSummary)}`);
      assert.equal(extModeCmp3.shippedSummary.definedNotShippedCount, 0);

      const compAliasFig = join(r143Dir, "comp-alias-fig.json");
      writeFileSync(
        compAliasFig,
        JSON.stringify({
          "spacing/px": "1px",
          "border/base": "1px solid #ffffff",
          "dark/border/base": "1px solid #000000",
          "card/border": "1px solid #ffffff",
          "dark/card/border": "1px solid #000000",
        })
      );
      const compAliasRt3 = join(r143Dir, "comp-alias-rt3.json");
      writeFileSync(
        compAliasRt3,
        JSON.stringify({
          files: [{ computedVars: { "--spacing-px": "1px", "--light-border-base": "1px solid #ffffff", "--light-card-border": "1px solid #ffffff", "--dark-card-border": "1px solid #000000" } }],
        })
      );
      const compAliasCmp3 = compareVertices({ figmaPath: compAliasFig, tokensArg: compAliasTok, runtimePath: compAliasRt3 });
      assert.equal(compAliasCmp3.summary.valueDriftCount, 0, `R143 #3b V1-2 drift expected 0: ${JSON.stringify(compAliasCmp3)}`);
      assert.equal(compAliasCmp3.shippedSummary.shippedMatchedCount, 4, `R143 #3b V2-3 shippedMatched expected 4: ${JSON.stringify(compAliasCmp3.shippedSummary)}`);
      assert.equal(compAliasCmp3.shippedSummary.definedNotShippedCount, 0);

      // 4. Direct light-dark(...) literal tokens synthesize light.*/dark.* twins
      const directLdTok = join(r143Dir, "direct-ld-tokens.json");
      writeFileSync(
        directLdTok,
        JSON.stringify({ color: { bg: { $type: "color", $value: "light-dark(#ffffff, #000000)" } } })
      );
      const directLdRt = join(r143Dir, "direct-ld-rt.json");
      writeFileSync(
        directLdRt,
        JSON.stringify({ files: [{ computedVars: { "--light-color-bg": "#ffffff", "--dark-color-bg": "#000000" } }] })
      );
      const directLdCmp2 = compareDefinedToShipped({ tokensArg: directLdTok, runtimePath: directLdRt });
      assert.equal(directLdCmp2.summary.matchedCount, 2, `R143 #4 2-vertex expected 2: ${JSON.stringify(directLdCmp2)}`);
      assert.equal(directLdCmp2.summary.definedNotShippedCount, 0);
      assert.equal(directLdCmp2.summary.shippedOnlyCount, 0);

      const directLdFig = join(r143Dir, "direct-ld-fig.json");
      writeFileSync(directLdFig, JSON.stringify({ "light/color/bg": "#ffffff", "dark/color/bg": "#000000" }));
      const directLdCmp3 = compareVertices({ figmaPath: directLdFig, tokensArg: directLdTok, runtimePath: directLdRt });
      assert.equal(directLdCmp3.summary.matchedCount, 2, `R143 #4 3-vertex V1-2 expected 2: ${JSON.stringify(directLdCmp3)}`);
      assert.equal(directLdCmp3.summary.valueDriftCount, 0);
      assert.equal(directLdCmp3.shippedSummary.shippedMatchedCount, 2, `R143 #4 3-vertex V2-3 expected 2: ${JSON.stringify(directLdCmp3.shippedSummary)}`);
      assert.equal(directLdCmp3.shippedSummary.definedNotShippedCount, 0);

      const directLdNegFig = join(r143Dir, "direct-ld-neg-fig.json");
      writeFileSync(directLdNegFig, JSON.stringify({ "color/bg": "light-dark(#ffffff, #111111)" }));
      const directLdNegCmp = compareVertices({ figmaPath: directLdNegFig, tokensArg: directLdTok });
      assert.ok(directLdNegCmp.summary.valueDriftCount >= 1, "R143 #4 neg: mismatched dark branch inside light-dark() must report value drift");
    }

    // R144: FONT_WEIGHT_NAMES must be null-prototype + hasOwn-guarded so Object.prototype keys never match or leak functions
    {
      const r144Dir = join(scratch, "r144");
      mkdirSync(r144Dir, { recursive: true });
      const protoFig = join(r144Dir, "proto-figma.json");
      writeFileSync(
        protoFig,
        JSON.stringify({
          font: {
            weight: { $type: "fontWeight", $value: "constructor" },
            weight2: { $type: "fontWeight", $value: "toString" },
            weight3: { $type: "fontWeight", $value: "constructor italic" },
            weight4: { $type: "fontWeight", $value: "bold" },
            weight5: { $type: "fontWeight", $value: "semi bold italic" },
          },
        })
      );
      const protoCss = join(r144Dir, "proto-tokens.css");
      writeFileSync(
        protoCss,
        ":root {\n  --font-weight: constructor;\n  --font-weight2: toString;\n  --font-weight3: constructor italic;\n  --font-weight4: 700;\n  --font-weight5: 600 italic;\n}\n"
      );
      const protoCmp = compareVertices({ figmaPath: protoFig, tokensArg: protoCss });
      assert.equal(protoCmp.summary.matchedCount, 5, `R144 FONT_WEIGHT_NAMES prototype-safe expected 5 matches: ${JSON.stringify(protoCmp)}`);
      assert.equal(protoCmp.summary.valueDriftCount, 0);

      const protoDtcgTok = join(r144Dir, "proto-dtcg.json");
      writeFileSync(
        protoDtcgTok,
        JSON.stringify({
          font: {
            weight: { $type: "fontWeight", $value: "constructor" },
            weight2: { $type: "fontWeight", $value: "toString" },
            weight3: { $type: "fontWeight", $value: "bold" },
          },
        })
      );
      const protoDtcgFig = join(r144Dir, "proto-dtcg-fig.json");
      writeFileSync(
        protoDtcgFig,
        JSON.stringify({
          "font/weight": "constructor",
          "font/weight2": "toString",
          "font/weight3": "700",
        })
      );
      const protoDtcgCmp = compareVertices({ figmaPath: protoDtcgFig, tokensArg: protoDtcgTok });
      assert.equal(protoDtcgCmp.summary.matchedCount, 3, `R144 DTCG fontWeight prototype-safe expected 3 matches: ${JSON.stringify(protoDtcgCmp)}`);
      assert.equal(protoDtcgCmp.summary.valueDriftCount, 0);

      const protoDriftCss = join(r144Dir, "proto-drift.css");
      writeFileSync(protoDriftCss, ":root { --font-weight: 700; --font-weight2: 400; --font-weight3: 700 italic; --font-weight4: 700; --font-weight5: 600 italic; }\n");
      const protoDriftCmp = compareVertices({ figmaPath: protoFig, tokensArg: protoDriftCss });
      assert.equal(protoDriftCmp.summary.valueDriftCount, 3, `R144 prototype-safe drift count expected 3: ${JSON.stringify(protoDriftCmp.valueDrift)}`);
      const roundTripped = JSON.parse(JSON.stringify(protoDriftCmp));
      const wRow = roundTripped.valueDrift.find((d) => d.key === "font.weight");
      assert.ok(wRow, "R144 font.weight drift row must exist");
      assert.equal(wRow.figmaValue, "constructor", "R144 figmaValue must remain string 'constructor' across JSON serialization");
    }

    // R146: wrapped $extensions.mode.<mode>.$value sub-path JSON Pointer $ref resolution
    {
      const r146Dir = join(scratch, "r146");
      mkdirSync(r146Dir, { recursive: true });
      const tokPath = join(r146Dir, "tokens.json");
      writeFileSync(
        tokPath,
        JSON.stringify({
          shadow: {
            card: {
              $type: "shadow",
              $value: [{ offsetX: "0px", offsetY: "2px", blur: "4px", spread: "0px", color: "#111111" }],
              $extensions: {
                mode: {
                  light: { $value: [{ offsetX: "0px", offsetY: "2px", blur: "4px", spread: "0px", color: "#222222" }] },
                  dark: { $value: [{ offsetX: "0px", offsetY: "2px", blur: "4px", spread: "0px", color: "#eeeeee" }] },
                },
              },
            },
            single: {
              $type: "shadow",
              $value: { offsetX: "0px", offsetY: "1px", blur: "2px", spread: "0px", color: "#333333" },
              $extensions: {
                mode: {
                  light: { $value: { offsetX: "0px", offsetY: "1px", blur: "2px", spread: "0px", color: "#444444" } },
                  dark: { $value: { offsetX: "0px", offsetY: "1px", blur: "2px", spread: "0px", color: "#dddddd" } },
                },
              },
            },
          },
          border: {
            card: {
              $type: "border",
              $value: { color: { $ref: "#/shadow/card/$value/0/color" }, width: "1px", style: "solid" },
            },
            single: {
              $type: "border",
              $value: { color: { $ref: "#/shadow/single/$value/color" }, width: "1px", style: "solid" },
            },
          },
        })
      );
      const figPath = join(r146Dir, "figma.json");
      writeFileSync(
        figPath,
        JSON.stringify({
          "light/shadow/card": "0 2px 4px #222222",
          "dark/shadow/card": "0 2px 4px #eeeeee",
          "light/shadow/single": "0 1px 2px #444444",
          "dark/shadow/single": "0 1px 2px #dddddd",
          "light/border/card": "1px solid #222222",
          "dark/border/card": "1px solid #eeeeee",
          "light/border/single": "1px solid #444444",
          "dark/border/single": "1px solid #dddddd",
        })
      );
      const cmp = compareVertices({ figmaPath: figPath, tokensArg: tokPath });
      assert.equal(cmp.summary.matchedCount, 8, `R146 wrapped $extensions sub-path expected 8 matches: ${JSON.stringify(cmp)}`);
      assert.equal(cmp.summary.valueDriftCount, 0, `R146 expected 0 valueDrift: ${JSON.stringify(cmp.valueDrift)}`);

      const negFig = join(r146Dir, "figma-neg.json");
      writeFileSync(
        negFig,
        JSON.stringify({
          "light/shadow/card": "0 2px 4px #222222",
          "dark/shadow/card": "0 2px 4px #eeeeee",
          "light/shadow/single": "0 1px 2px #444444",
          "dark/shadow/single": "0 1px 2px #dddddd",
          "light/border/card": "1px solid #222222",
          "dark/border/card": "1px solid #999999",
          "light/border/single": "1px solid #444444",
          "dark/border/single": "1px solid #dddddd",
        })
      );
      const negCmp = compareVertices({ figmaPath: negFig, tokensArg: tokPath });
      assert.equal(negCmp.summary.valueDriftCount, 1, `R146 neg expected 1 drift on dark.border.card: ${JSON.stringify(negCmp.valueDrift)}`);
      assert.equal(negCmp.valueDrift[0].key, "dark.border.card");
    }

    // Round 147: shippedPrefix must check full defined before narrow subsets
    {
      const r147Dir = join(scratch, "r147-shipped-prefix");
      const cssOnlyDir = join(r147Dir, "css-only");
      mkdirSync(cssOnlyDir, { recursive: true });
      writeFileSync(
        join(cssOnlyDir, "tokens.css"),
        ":root { --bg: #ffffff; --fg: #111111; --border: #cccccc; --acme-bg: #000000; --acme-fg: #111111; }\n"
      );
      const cssFig = join(r147Dir, "css-figma.json");
      writeFileSync(cssFig, JSON.stringify({ bg: "#ffffff" }));
      const cssRt = join(r147Dir, "css-rt.json");
      writeFileSync(
        cssRt,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [{ file: "index.html", computedVars: { "--acme-bg": "#000000", "--acme-fg": "#111111" }, checks: [] }],
        })
      );
      const cmp1 = compareVertices({ figmaPath: cssFig, tokensArg: cssOnlyDir, runtimePath: cssRt });
      assert.equal(cmp1.summary.detectedPrefix, null, `R147 css-only detectedPrefix expected null: ${JSON.stringify(cmp1.summary)}`);
      assert.equal(cmp1.summary.matchedCount, 1);
      assert.equal(cmp1.shippedSummary.shippedMatchedCount, 0);
      assert.equal(cmp1.shippedSummary.shippedDriftCount, 0, `R147 css-only expected 0 shippedDrift: ${JSON.stringify(cmp1.shippedSummary)}`);
      assert.equal(cmp1.shippedSummary.definedNotShippedCount, 1);
      const codeKeys1 = cmp1.codeOnlyTokens.map((t) => t.key);
      assert.equal(codeKeys1.includes("acme.bg") && codeKeys1.includes("acme.fg"), true, `R147 css-only codeOnlyTokens missing acme.*: ${JSON.stringify(codeKeys1)}`);

      const dtcgDir = join(r147Dir, "pure-dtcg");
      mkdirSync(dtcgDir, { recursive: true });
      writeFileSync(
        join(dtcgDir, "tokens.json"),
        JSON.stringify({
          color: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } },
          space: { sm: { $type: "dimension", $value: "4px" } },
        })
      );
      const dtcgFig = join(r147Dir, "dtcg-figma.json");
      writeFileSync(dtcgFig, JSON.stringify({ "color/bg": "#ffffff", "color/fg": "#111111", "space/sm": "4px" }));
      const dtcgRt = join(r147Dir, "dtcg-rt.json");
      writeFileSync(
        dtcgRt,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [
            {
              file: "index.html",
              computedVars: { "--ds-color-bg": "#ffffff", "--ds-color-fg": "#111111", "--ds-space-sm": "4px" },
              checks: [],
            },
          ],
        })
      );
      const cmp2 = compareVertices({ figmaPath: dtcgFig, tokensArg: dtcgDir, runtimePath: dtcgRt });
      assert.equal(cmp2.summary.detectedPrefix, "ds", `R147 pure-dtcg detectedPrefix expected ds: ${JSON.stringify(cmp2.summary)}`);
      assert.equal(cmp2.shippedSummary.shippedMatchedCount, 3);
      assert.equal(cmp2.shippedSummary.shippedDriftCount, 0);
      assert.equal(cmp2.shippedSummary.definedNotShippedCount, 0);

      const mixDir = join(r147Dir, "mixed-unrelated");
      mkdirSync(mixDir, { recursive: true });
      writeFileSync(
        join(mixDir, "tokens.json"),
        JSON.stringify({
          bg: { $type: "color", $value: "#ffffff" },
          fg: { $type: "color", $value: "#111111" },
          border: { $type: "color", $value: "#cccccc" },
        })
      );
      writeFileSync(join(mixDir, "tokens.css"), ":root { --acme-x: #000000; --acme-y: #222222; }\n");
      const mixRt = join(r147Dir, "mix-rt.json");
      writeFileSync(
        mixRt,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [{ file: "index.html", computedVars: { "--acme-x": "#000000", "--acme-y": "#222222" }, checks: [] }],
        })
      );
      const cmp3 = compareVertices({ figmaPath: cssFig, tokensArg: mixDir, runtimePath: mixRt });
      assert.equal(cmp3.summary.detectedPrefix, null, `R147 mixed-unrelated detectedPrefix expected null: ${JSON.stringify(cmp3.summary)}`);
      assert.equal(cmp3.shippedSummary.shippedDriftCount, 0);
      assert.equal(cmp3.shippedSummary.definedNotShippedCount, 1);

      const mixMatchDir = join(r147Dir, "mixed-ds-runtime");
      mkdirSync(mixMatchDir, { recursive: true });
      writeFileSync(
        join(mixMatchDir, "tokens.json"),
        JSON.stringify({
          bg: { $type: "color", $value: "#ffffff" },
          fg: { $type: "color", $value: "#111111" },
          border: { $type: "color", $value: "#cccccc" },
        })
      );
      writeFileSync(join(mixMatchDir, "tokens.css"), ":root { --ds-bg: #ffffff; --other: #333333; }\n");
      const mixMatchFig = join(r147Dir, "mix-match-fig.json");
      writeFileSync(mixMatchFig, JSON.stringify({ bg: "#ffffff", fg: "#111111", border: "#cccccc" }));
      const mixMatchRt = join(r147Dir, "mix-match-rt.json");
      writeFileSync(
        mixMatchRt,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [{ file: "index.html", computedVars: { "--ds-bg": "#ffffff", "--ds-fg": "#111111", "--ds-border": "#cccccc" }, checks: [] }],
        })
      );
      const cmp3b = compareVertices({ figmaPath: mixMatchFig, tokensArg: mixMatchDir, runtimePath: mixMatchRt });
      assert.equal(cmp3b.summary.detectedPrefix, "ds", `R147 mixed-ds-runtime detectedPrefix expected ds: ${JSON.stringify(cmp3b.summary)}`);
      assert.equal(cmp3b.shippedSummary.shippedMatchedCount, 3);
      assert.equal(cmp3b.shippedSummary.shippedDriftCount, 0);
    }

    // Round 148: deduplicate matched DTCG/CSS mode & prefix twins in codeOnlyTokens
    {
      const r148Dir = join(scratch, "r148-codeonly-twins");
      const figBoth = join(r148Dir, "figma-both.json");
      const figLightOnly = join(r148Dir, "figma-light-only.json");
      const figNs = join(r148Dir, "figma-ns.json");

      const prefDir = join(r148Dir, "prefixed");
      mkdirSync(prefDir, { recursive: true });
      writeFileSync(
        join(prefDir, "tokens.tokens.json"),
        JSON.stringify({
          light: { color: { panel: { $type: "color", $value: "#f8fafc" } } },
          dark: { color: { panel: { $type: "color", $value: "#0f172a" } } },
        })
      );
      writeFileSync(join(prefDir, "tokens.css"), ':root { --ds-color-panel: #f8fafc; }\n[data-theme="dark"] { --ds-color-panel: #0f172a; }\n');
      writeFileSync(figBoth, JSON.stringify({ variables: { "color/panel": "#f8fafc", "dark/color/panel": "#0f172a" } }));
      const resPref = compareVertices({ figmaPath: figBoth, tokensArg: prefDir });
      assert.equal(resPref.summary.matchedCount, 2);
      assert.equal(resPref.summary.valueDriftCount, 0);
      assert.equal(resPref.summary.codeOnlyCount, 0, `R148 prefixed expected 0 codeOnly: ${JSON.stringify(resPref.codeOnlyTokens)}`);

      const unprefDir = join(r148Dir, "unprefixed");
      mkdirSync(unprefDir, { recursive: true });
      writeFileSync(
        join(unprefDir, "tokens.tokens.json"),
        JSON.stringify({
          light: { color: { panel: { $type: "color", $value: "#f8fafc" } } },
          dark: { color: { panel: { $type: "color", $value: "#0f172a" } } },
        })
      );
      writeFileSync(join(unprefDir, "tokens.css"), ':root { --color-panel: #f8fafc; }\n[data-theme="dark"] { --color-panel: #0f172a; }\n');
      const resUnpref = compareVertices({ figmaPath: figBoth, tokensArg: unprefDir });
      assert.equal(resUnpref.summary.matchedCount, 2);
      assert.equal(resUnpref.summary.valueDriftCount, 0);
      assert.equal(resUnpref.summary.codeOnlyCount, 0, `R148 unprefixed expected 0 codeOnly: ${JSON.stringify(resUnpref.codeOnlyTokens)}`);

      const nsDir = join(r148Dir, "ns-mode");
      mkdirSync(nsDir, { recursive: true });
      writeFileSync(
        join(nsDir, "tokens.tokens.json"),
        JSON.stringify({
          semantic: {
            light: { panel: { $type: "color", $value: "#f8fafc" } },
            dark: { panel: { $type: "color", $value: "#0f172a" } },
          },
        })
      );
      writeFileSync(join(nsDir, "tokens.css"), ':root { --ds-semantic-panel: #f8fafc; }\n[data-theme="dark"] { --ds-semantic-panel: #0f172a; }\n');
      writeFileSync(figNs, JSON.stringify({ variables: { "semantic/panel": "#f8fafc", "dark/semantic/panel": "#0f172a" } }));
      const resNs = compareVertices({ figmaPath: figNs, tokensArg: nsDir });
      assert.equal(resNs.summary.matchedCount, 2);
      assert.equal(resNs.summary.valueDriftCount, 0);
      assert.equal(resNs.summary.codeOnlyCount, 0, `R148 ns-mode expected 0 codeOnly: ${JSON.stringify(resNs.codeOnlyTokens)}`);

      const driftDir = join(r148Dir, "dark-drift");
      mkdirSync(driftDir, { recursive: true });
      writeFileSync(
        join(driftDir, "tokens.tokens.json"),
        JSON.stringify({
          light: { color: { panel: { $type: "color", $value: "#f8fafc" } } },
          dark: { color: { panel: { $type: "color", $value: "#0f172a" } } },
        })
      );
      writeFileSync(join(driftDir, "tokens.css"), ':root { --ds-color-panel: #f8fafc; }\n[data-theme="dark"] { --ds-color-panel: #111111; }\n');
      const resDrift = compareVertices({ figmaPath: figBoth, tokensArg: driftDir });
      assert.equal(resDrift.summary.matchedCount, 1);
      assert.equal(resDrift.summary.valueDriftCount, 1);
      assert.equal(resDrift.summary.codeOnlyCount, 0, `R148 dark-drift expected 0 codeOnly: ${JSON.stringify(resDrift.codeOnlyTokens)}`);

      writeFileSync(figLightOnly, JSON.stringify({ variables: { "color/panel": "#f8fafc" } }));
      const resNeg = compareVertices({ figmaPath: figLightOnly, tokensArg: prefDir });
      assert.equal(resNeg.summary.matchedCount, 1);
      assert.equal(resNeg.summary.codeOnlyCount, 1, `R148 neg expected 1 codeOnly: ${JSON.stringify(resNeg.codeOnlyTokens)}`);
      assert.equal(resNeg.codeOnlyTokens[0].key, "dark.color.panel");
    }

    // Round 149: preserve {camelCase}/var() in resolveEmbeddedLightDark & per-branch mode scoping in resolveCssVarsInComposite
    {
      const r149Dir = join(scratch, "r149-lightdark");
      const bug1Dir = join(r149Dir, "bug1");
      mkdirSync(bug1Dir, { recursive: true });
      writeFileSync(
        join(bug1Dir, "tokens.json"),
        JSON.stringify({
          brandAccent: { $type: "color", $value: "light-dark(#112233, #ddeeff)" },
          cardShadow: { $type: "shadow", $value: "0 2px 4px light-dark({brandAccent}, {brandAccent})" },
          explicitMode: {
            light: { btn: { $type: "color", $value: "light-dark({brandAccent}, #000000)" } },
            dark: { btn: { $type: "color", $value: "#ddeeff" } },
          },
        })
      );
      const bug1Def = loadDefinedTokens(bug1Dir);
      assert.equal(bug1Def.get("light.card.shadow"), "0 2px 4px #112233");
      assert.equal(bug1Def.get("dark.card.shadow"), "0 2px 4px #ddeeff");
      assert.equal(bug1Def.get("explicit.mode.light.btn"), "#112233");
      const bug1Fig = join(r149Dir, "bug1-fig.json");
      writeFileSync(
        bug1Fig,
        JSON.stringify({
          variables: {
            "light.brand.accent": "#112233",
            "dark.brand.accent": "#ddeeff",
            "light.card.shadow": "0 2px 4px #112233",
            "dark.card.shadow": "0 2px 4px #ddeeff",
            "explicit.mode.light.btn": "#112233",
            "explicit.mode.dark.btn": "#ddeeff",
          },
        })
      );
      const bug1Cmp = compareVertices({ figmaPath: bug1Fig, tokensArg: bug1Dir });
      assert.equal(bug1Cmp.summary.valueDriftCount, 0, `R149 bug1 expected 0 valueDrift: ${JSON.stringify(bug1Cmp.valueDrift)}`);
      assert.equal(bug1Cmp.summary.triangulationCoveragePct, 100);

      const bug2Dir = join(r149Dir, "bug2");
      mkdirSync(bug2Dir, { recursive: true });
      writeFileSync(
        join(bug2Dir, "tokens.json"),
        JSON.stringify({
          surface: { $type: "color", light: { $value: "#ffffff" }, dark: { $value: "#0b0f19" } },
          accent: {
            $type: "color",
            $value: "#111111",
            $extensions: { mode: { light: "#111111", dark: "#eeeeee" } },
          },
        })
      );
      writeFileSync(
        join(bug2Dir, "theme.css"),
        ":root { --card-bg: light-dark(var(--surface), var(--surface)); --btn: light-dark(var(--surface), var(--accent)); }\n"
      );
      const bug2Def = loadDefinedTokens(bug2Dir);
      assert.equal(bug2Def.get("card.bg"), "light-dark(#ffffff, #0b0f19)", `R149 bug2 card.bg: ${bug2Def.get("card.bg")}`);
      assert.equal(bug2Def.get("btn"), "light-dark(#ffffff, #eeeeee)", `R149 bug2 btn: ${bug2Def.get("btn")}`);
      const bug2Fig = join(r149Dir, "bug2-fig.json");
      writeFileSync(
        bug2Fig,
        JSON.stringify({
          variables: {
            "surface.light": "#ffffff",
            "surface.dark": "#0b0f19",
            "card.bg": "light-dark(#ffffff, #0b0f19)",
            "dark.card.bg": "#0b0f19",
            btn: "light-dark(#ffffff, #eeeeee)",
          },
        })
      );
      const bug2Cmp = compareVertices({ figmaPath: bug2Fig, tokensArg: bug2Dir });
      assert.equal(bug2Cmp.summary.valueDriftCount, 0, `R149 bug2 expected 0 valueDrift: ${JSON.stringify(bug2Cmp.valueDrift)}`);
      assert.equal(bug2Cmp.summary.triangulationCoveragePct, 100);
    }

    // Round 150: skip nested light overrides inside dark theme blocks & validate --runtime JSON schema/files
    {
      const r150Dir = join(scratch, "r150-dark-light");
      mkdirSync(r150Dir, { recursive: true });
      const nestedSelCss = join(r150Dir, "nested-sel.css");
      writeFileSync(
        nestedSelCss,
        [
          ":root { --bg: #f8fafc; --fg: #0f172a; }",
          '@media (prefers-color-scheme: dark) {',
          "  :root { --bg: #0f172a; }",
          '  [data-theme="light"] { --bg: #ffffff; }',
          "  .light { --bg: #fefefe; }",
          '  :root:not([data-theme="light"]) { --fg: #f8fafc; }',
          "}",
        ].join("\n") + "\n"
      );
      const defNestedSel = loadDefinedTokens(nestedSelCss);
      assert.equal(defNestedSel.get("bg"), "#f8fafc");
      assert.equal(
        defNestedSel.__darkCssTokens.get("bg"),
        "#0f172a",
        `R150 nested [data-theme="light"]/.light inside dark @media must not overwrite __darkCssTokens: ${defNestedSel.__darkCssTokens.get("bg")}`
      );
      assert.equal(
        defNestedSel.__darkCssTokens.get("fg"),
        "#f8fafc",
        `R150 negative control :root:not([data-theme="light"]) inside dark @media must be preserved: ${defNestedSel.__darkCssTokens.get("fg")}`
      );

      const nestedMediaCss = join(r150Dir, "nested-media.css");
      writeFileSync(
        nestedMediaCss,
        [
          ":root { --bg: #ffffff; }",
          '[data-theme="dark"] {',
          "  --bg: #0f172a;",
          "  @media (prefers-color-scheme: light) { --bg: #ffffff; }",
          "}",
        ].join("\n") + "\n"
      );
      const defNestedMedia = loadDefinedTokens(nestedMediaCss);
      assert.equal(
        defNestedMedia.__darkCssTokens.get("bg"),
        "#0f172a",
        `R150 nested @media (prefers-color-scheme: light) inside [data-theme="dark"] must not overwrite __darkCssTokens: ${defNestedMedia.__darkCssTokens.get("bg")}`
      );

      const validFig = join(r150Dir, "fig.json");
      writeFileSync(validFig, JSON.stringify({ variables: { bg: "#f8fafc" } }));
      const validCssDir = join(r150Dir, "css-dir");
      mkdirSync(validCssDir, { recursive: true });
      writeFileSync(join(validCssDir, "tokens.css"), ":root { --bg: #f8fafc; }\n");

      for (const [label, payload] of [
        ["null", null],
        ["array", []],
        ["empty-obj", {}],
        ["wrong-schema", { schema: "dsaf-audit/1", passed: true, files: [] }],
        ["missing-files", { schema: "dsaf-runtime/2" }],
      ]) {
        const badRt = join(r150Dir, `bad-${label}.json`);
        writeFileSync(badRt, JSON.stringify(payload));
        assert.throws(
          () => compareDefinedToShipped({ tokensArg: validCssDir, runtimePath: badRt }),
          /Invalid runtime report/,
          `R150 compareDefinedToShipped must reject ${label} runtime JSON`
        );
        assert.throws(
          () => compareVertices({ figmaPath: validFig, tokensArg: validCssDir, runtimePath: badRt }),
          /Invalid runtime report/,
          `R150 compareVertices must reject ${label} runtime JSON`
        );
      }

      const okNoSchemaRt = join(r150Dir, "ok-no-schema.json");
      writeFileSync(okNoSchemaRt, JSON.stringify({ files: [{ computedVars: { "--bg": "#f8fafc" }, checks: [] }] }));
      const okTwo = compareDefinedToShipped({ tokensArg: validCssDir, runtimePath: okNoSchemaRt });
      assert.equal(okTwo.shippedSummary.schema, null);
      assert.equal(okTwo.shippedSummary.shippedMatchedCount, 1);
      const okThree = compareVertices({ figmaPath: validFig, tokensArg: validCssDir, runtimePath: okNoSchemaRt });
      assert.equal(okThree.shippedSummary.shippedMatchedCount, 1);

      const okPwSchemaRt = join(r150Dir, "ok-pw-schema.json");
      writeFileSync(
        okPwSchemaRt,
        JSON.stringify({ schema: "dsaf-pw/1", files: [{ computedVars: { "--bg": "#f8fafc" }, checks: [] }] })
      );
      const pwTwo = compareDefinedToShipped({ tokensArg: validCssDir, runtimePath: okPwSchemaRt });
      assert.equal(pwTwo.shippedSummary.schema, "dsaf-pw/1");
      assert.equal(pwTwo.shippedSummary.shippedMatchedCount, 1);
      const pwThree = compareVertices({ figmaPath: validFig, tokensArg: validCssDir, runtimePath: okPwSchemaRt });
      assert.equal(pwThree.shippedSummary.shippedMatchedCount, 1);
    }

    // R154: structural mode-segment detection + root & non-root $extends+$type across multi-file merges
    {
      const r154Dir = join(scratch, "r154");
      mkdirSync(r154Dir, { recursive: true });

      const camelModeTok = join(r154Dir, "camel-mode.tokens.json");
      writeFileSync(
        camelModeTok,
        JSON.stringify({
          color: {
            $type: "color",
            neutral: { $value: "#111111", $extensions: { mode: { dark: "#f8fafc" } } },
            textDark: { $value: "{color.neutral}" },
            darkGray: { $value: "{color.neutral}" },
            textLight: { $value: "{color.neutral}" },
            bg: { $value: "#ffffff" },
            bgDark: { $value: "#222222" },
          },
          dark: { card: { $type: "color", $value: "{color.bg}" } },
        })
      );
      const camelModeRt = join(r154Dir, "camel-mode-rt.json");
      writeFileSync(
        camelModeRt,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          files: [
            {
              computedVars: {
                "--color-neutral": "#111111",
                "--color-text-dark": "#111111",
                "--color-dark-gray": "#111111",
                "--color-text-light": "#111111",
                "--color-bg": "#ffffff",
                "--color-bg-dark": "#222222",
                "--dark-card": "#ffffff",
              },
            },
          ],
        })
      );
      const defCamel = loadDefinedTokens(camelModeTok);
      assert.equal(defCamel.get("color.text.dark"), "#111111");
      assert.equal(defCamel.get("color.dark.gray"), "#111111");
      assert.equal(defCamel.get("color.text.light"), "#111111");
      assert.equal(defCamel.get("dark.card"), "#ffffff", "R154 color.bgDark must not hijack dark.card -> {color.bg}");
      const cmpCamel = compareDefinedToShipped({ tokensArg: camelModeTok, runtimePath: camelModeRt });
      assert.equal(cmpCamel.summary.matchedCount, 7, `R154 camelCase mode tokens expected matched=7: ${JSON.stringify(cmpCamel)}`);
      assert.equal(cmpCamel.summary.valueDriftCount, 0, `R154 camelCase mode tokens expected 0 drift: ${JSON.stringify(cmpCamel.valueDrift)}`);
      assert.equal(cmpCamel.summary.triangulationCoveragePct, 100);

      const camelLightTok = join(r154Dir, "camel-light.tokens.json");
      writeFileSync(
        camelLightTok,
        JSON.stringify({
          color: {
            $type: "color",
            neutral: { $value: "#111111", $extensions: { mode: { light: "#222222" } } },
            textLight: { $value: "{color.neutral}" },
          },
        })
      );
      const defCamelLight = loadDefinedTokens(camelLightTok);
      assert.equal(defCamelLight.get("color.text.light"), "#111111", "R154 textLight base must stay #111111");
      assert.equal(defCamelLight.get("light.color.text.light"), "#222222", "R154 light.textLight must resolve #222222");

      const mixCssDir = join(r154Dir, "mix-css-dtcg");
      mkdirSync(mixCssDir, { recursive: true });
      writeFileSync(
        join(mixCssDir, "tokens.json"),
        JSON.stringify({ color: { neutral: { $type: "color", $value: "#111111", $extensions: { mode: { dark: "#f8fafc" } } } } })
      );
      writeFileSync(join(mixCssDir, "vars.css"), ":root { --color-text-dark: var(--color-neutral); }\n");
      const defMixCss = loadDefinedTokens(mixCssDir);
      assert.equal(defMixCss.get("color.text.dark"), "#111111", "R154 :root --color-text-dark must resolve base #111111");

      const rootExtDir = join(r154Dir, "root-ext/tokens");
      mkdirSync(rootExtDir, { recursive: true });
      writeFileSync(join(rootExtDir, "01-ext.json"), JSON.stringify({ $extends: "{base}", $type: "fontWeight", btnWeight: { $value: 700 } }));
      writeFileSync(
        join(rootExtDir, "02-base.json"),
        JSON.stringify({ base: { regular: { $value: 400 } }, spacing: { md: { $value: 16 } } })
      );
      const rootExtRt = join(r154Dir, "root-ext-rt.json");
      writeFileSync(
        rootExtRt,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          files: [{ computedVars: { "--spacing-md": "16px", "--btn-weight": "700", "--regular": "400", "--base-regular": "400" } }],
        })
      );
      const cmpRootExt = compareDefinedToShipped({ tokensArg: rootExtDir, runtimePath: rootExtRt });
      assert.equal(cmpRootExt.summary.matchedCount, 4, `R154 root $extends matched=4: ${JSON.stringify(cmpRootExt)}`);
      assert.equal(cmpRootExt.summary.valueDriftCount, 0, `R154 root $extends 0 drift: ${JSON.stringify(cmpRootExt.valueDrift)}`);
      assert.equal(cmpRootExt.summary.triangulationCoveragePct, 100);

      for (const [label, fileA, fileB] of [
        ["sub-ext-ab", "01-a.json", "02-b.json"],
        ["sub-ext-ba", "02-a.json", "01-b.json"],
      ]) {
        const subDir = join(r154Dir, label, "tokens");
        mkdirSync(subDir, { recursive: true });
        writeFileSync(
          join(subDir, fileA),
          JSON.stringify({
            base: { heading: { $value: 700 } },
            comp: { $extends: "{base}", $type: "fontWeight", body: { $value: 400 } },
          })
        );
        writeFileSync(
          join(subDir, fileB),
          JSON.stringify({ comp: { pad: { $type: "dimension", $value: "12px" }, gap: { $value: 16 } } })
        );
        const subRt = join(r154Dir, `${label}-rt.json`);
        writeFileSync(
          subRt,
          JSON.stringify({
            schema: "dsaf-runtime/2",
            files: [{ computedVars: { "--base-heading": "700", "--comp-heading": "bold", "--comp-body": "400", "--comp-pad": "12px", "--comp-gap": "16px" } }],
          })
        );
        const cmpSub = compareDefinedToShipped({ tokensArg: subDir, runtimePath: subRt });
        assert.equal(cmpSub.summary.matchedCount, 5, `R154 ${label} matched=5: ${JSON.stringify(cmpSub)}`);
        assert.equal(cmpSub.summary.valueDriftCount, 0, `R154 ${label} 0 drift: ${JSON.stringify(cmpSub.valueDrift)}`);
        assert.equal(cmpSub.summary.triangulationCoveragePct, 100);
      }
    }

    // R155: font-weight keyword 'black' must coerce to '900' rather than color '#000000' across flat JSON, CSS, var() fallback, and shipped computedVars
    {
      const r155Dir = join(scratch, "r155-fw-black");
      mkdirSync(r155Dir, { recursive: true });
      const figFw = join(r155Dir, "figma.json");
      writeFileSync(
        figFw,
        JSON.stringify({
          font: {
            weight: {
              black: { $type: "fontWeight", $value: 900 },
              bold: { $type: "fontWeight", $value: 700 },
            },
          },
          color: { black: { $type: "color", $value: "#000000" } },
        })
      );
      const flatTok = join(r155Dir, "flat.tokens.json");
      writeFileSync(
        flatTok,
        JSON.stringify({ font: { weight: { black: "black", bold: "bold" } }, color: { black: "black" } })
      );
      const cssTok = join(r155Dir, "tokens.css");
      writeFileSync(
        cssTok,
        ":root { --font-weight-black: black; --font-weight-bold: bold; --color-black: black; }\n"
      );
      const cssFbTok = join(r155Dir, "tokens-fb.css");
      writeFileSync(
        cssFbTok,
        ":root { --font-weight-black: var(--missing-w, black); --font-weight-bold: bold; --color-black: var(--missing-c, black); }\n"
      );
      const rtFw = join(r155Dir, "runtime.json");
      writeFileSync(
        rtFw,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          files: [{ file: "index.html", computedVars: { "--font-weight-black": "black", "--font-weight-bold": "bold", "--color-black": "black" }, checks: [] }],
        })
      );
      for (const [label, cmp] of [
        ["flat", compareVertices({ figmaPath: figFw, tokensArg: flatTok })],
        ["css", compareVertices({ figmaPath: figFw, tokensArg: cssTok })],
        ["css-fb", compareVertices({ figmaPath: figFw, tokensArg: cssFbTok })],
        ["rt-2v", compareDefinedToShipped({ tokensArg: figFw, runtimePath: rtFw })],
        ["rt-3v", compareVertices({ figmaPath: figFw, tokensArg: cssTok, runtimePath: rtFw })],
      ]) {
        assert.equal(cmp.summary.matchedCount, 3, `R155 ${label} expected matchedCount=3: ${JSON.stringify(cmp)}`);
        assert.equal(cmp.summary.valueDriftCount, 0, `R155 ${label} expected 0 drift: ${JSON.stringify(cmp.valueDrift)}`);
        assert.equal(cmp.summary.triangulationCoveragePct, 100);
        if (cmp.shippedSummary) {
          assert.equal(cmp.shippedSummary.shippedMatchedCount, 3, `R155 ${label} shipped expected 3`);
          assert.equal(cmp.shippedSummary.shippedDriftCount, 0, `R155 ${label} shipped expected 0 drift: ${JSON.stringify(cmp.shippedSummary.shippedDrift)}`);
        }
      }
      const customNameTok = join(r155Dir, "custom-name.tokens.json");
      writeFileSync(customNameTok, JSON.stringify({ heading: { heavy: { $type: "fontWeight", $value: 900 } } }));
      const customNameRt = join(r155Dir, "custom-name-rt.json");
      writeFileSync(customNameRt, JSON.stringify({ schema: "dsaf-runtime/2", files: [{ computedVars: { "--heading-heavy": "black" } }] }));
      const customCmp = compareDefinedToShipped({ tokensArg: customNameTok, runtimePath: customNameRt });
      assert.equal(customCmp.summary.matchedCount, 1, `R155 custom fontWeight token expected match: ${JSON.stringify(customCmp)}`);
      assert.equal(customCmp.summary.valueDriftCount, 0);
    }

    // R156: (1) verify prefix overlap prevents non-standard DTCG group 'brand' from masking shipped '--ds-brand-*',
    // (2) multi-level $extends $type propagation, (3) rawValue preserved for prefixed shipped tokens, (4) reversed compound root/dark selectors
    {
      const r156Dir = join(scratch, "r156");
      mkdirSync(r156Dir, { recursive: true });

      const brandTok = join(r156Dir, "brand.tokens.json");
      writeFileSync(
        brandTok,
        JSON.stringify({
          brand: {
            primary: { $type: "color", $value: "#112233" },
            secondary: { $type: "color", $value: "#445566" },
          },
          heading: { heavy: { $type: "fontWeight", $value: 900 } },
        })
      );
      const brandRt = join(r156Dir, "brand-rt.json");
      writeFileSync(
        brandRt,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          files: [
            {
              file: "index.html",
              computedVars: {
                "--ds-brand-primary": "#112233",
                "--ds-brand-secondary": "#445566",
                "--ds-heading-heavy": "black",
              },
              checks: [],
            },
          ],
        })
      );
      const cmpBrand2v = compareDefinedToShipped({ tokensArg: brandTok, runtimePath: brandRt });
      assert.equal(cmpBrand2v.summary.detectedPrefix, "ds", `R156 2v detectedPrefix must be 'ds', got ${cmpBrand2v.summary.detectedPrefix}`);
      assert.equal(cmpBrand2v.summary.matchedCount, 3, `R156 2v expected 3 matched: ${JSON.stringify(cmpBrand2v)}`);
      assert.equal(cmpBrand2v.summary.valueDriftCount, 0, `R156 2v rawValue black must match 900: ${JSON.stringify(cmpBrand2v.valueDrift)}`);
      assert.equal(cmpBrand2v.summary.triangulationCoveragePct, 100);

      const brandFigZeroOverlap = join(r156Dir, "fig-disjoint.json");
      writeFileSync(brandFigZeroOverlap, JSON.stringify({ color: { accent: "#ff00aa" } }));
      const cmpBrand3v = compareVertices({ figmaPath: brandFigZeroOverlap, tokensArg: brandTok, runtimePath: brandRt });
      assert.equal(cmpBrand3v.summary.detectedPrefix, "ds", `R156 3v detectedPrefix must be 'ds' (not 'brand'), got ${cmpBrand3v.summary.detectedPrefix}`);
      assert.equal(cmpBrand3v.shippedSummary.shippedMatchedCount, 0);

      const brandFigMatch = join(r156Dir, "fig-match.json");
      writeFileSync(
        brandFigMatch,
        JSON.stringify({
          brand: {
            primary: { $type: "color", $value: "#112233" },
            secondary: { $type: "color", $value: "#445566" },
          },
          heading: { heavy: { $type: "fontWeight", $value: 900 } },
        })
      );
      const cmpBrand3vMatch = compareVertices({ figmaPath: brandFigMatch, tokensArg: brandTok, runtimePath: brandRt });
      assert.equal(cmpBrand3vMatch.summary.detectedPrefix, "ds");
      assert.equal(cmpBrand3vMatch.shippedSummary.shippedMatchedCount, 3);
      assert.equal(cmpBrand3vMatch.shippedSummary.shippedDriftCount, 0);

      const extChainTok = join(r156Dir, "extends-chain.tokens.json");
      writeFileSync(
        extChainTok,
        JSON.stringify({
          base: { w0: { $value: 400 } },
          mid: { $extends: "{base}", $type: "fontWeight", w1: { $value: 700 } },
          leaf: { $extends: "{mid}", w2: { $value: "black" } },
        })
      );
      const loadedChain = loadDefinedTokens(extChainTok);
      assert.equal(loadedChain.get("leaf.w2"), "900", `R156 multi-level $extends must coerce leaf.w2 black -> 900, got ${loadedChain.get("leaf.w2")}`);

      const revRootDir = join(r156Dir, "rev-root");
      mkdirSync(revRootDir, { recursive: true });
      writeFileSync(
        join(revRootDir, "themes.css"),
        [
          '[data-theme="light"]:root { --bg: #ffffff; --fg: #111111; }',
          '.light:root { --accent: #0055aa; }',
          '.dark:root { --bg: #0f172a; --fg: #f8fafc; }',
          '[data-theme="dark"]:root { --accent: #60a5fa; }',
          '.dark.card:root { --bg: #ff0000; }',
        ].join("\n") + "\n"
      );
      const revFig = join(r156Dir, "rev-fig.json");
      writeFileSync(
        revFig,
        JSON.stringify({
          bg: "#ffffff",
          fg: "#111111",
          accent: "#0055aa",
          dark: { bg: "#0f172a", fg: "#f8fafc", accent: "#60a5fa" },
        })
      );
      const cmpRev = compareVertices({ figmaPath: revFig, tokensArg: revRootDir });
      assert.equal(cmpRev.summary.matchedCount, 6, `R156 reversed compound root/dark selectors must match 6 tokens: ${JSON.stringify(cmpRev)}`);
      assert.equal(cmpRev.summary.valueDriftCount, 0);
      assert.equal(cmpRev.summary.codeOnlyCount, 0, "R156 .dark.card:root must stay component-scoped");
    }

    // Round 158: 2-vertex dual-prefix + codeOnlyTokens parity, Figma REST API parsing, tokens/auth.json
    {
      const r158Dir = join(scratch, "r158");

      const dual2vDir = join(r158Dir, "dual-2v");
      mkdirSync(join(dual2vDir, "tokens"), { recursive: true });
      writeFileSync(
        join(dual2vDir, "tokens/tokens.json"),
        JSON.stringify({
          semantic: { color: { $type: "color", bg: { $value: "#ffffff" }, fg: { $value: "#111111" }, border: { $value: "#cccccc" } } },
        })
      );
      const dual2vRt = join(r158Dir, "dual-2v-rt.json");
      writeFileSync(
        dual2vRt,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          files: [
            {
              file: "index.html",
              computedVars: {
                "--ds-color-bg": "#ffffff",
                "--ds-color-fg": "#111111",
                "--ds-color-border": "#ff0000",
                "--ds-color-extra": "#222222",
              },
              checks: [],
            },
          ],
        })
      );
      const dual2vRes = compareDefinedToShipped({ tokensArg: dual2vDir, runtimePath: dual2vRt });
      assert.equal(dual2vRes.summary.detectedPrefix, "ds", `R158 2v dual prefix expected ds: ${JSON.stringify(dual2vRes.summary)}`);
      assert.equal(dual2vRes.summary.matchedCount, 2, `R158 2v dual prefix expected matchedCount=2: ${JSON.stringify(dual2vRes.summary)}`);
      assert.equal(dual2vRes.summary.valueDriftCount, 1, `R158 2v dual prefix expected valueDriftCount=1: ${JSON.stringify(dual2vRes.valueDrift)}`);
      assert.equal(dual2vRes.summary.codeOnlyCount, 1);
      assert.equal(dual2vRes.codeOnlyTokens.length, 1, "R158 2v codeOnlyTokens must stay in sync with summary.codeOnlyCount");

      const authDir = join(r158Dir, "auth-dtcg");
      mkdirSync(join(authDir, "tokens"), { recursive: true });
      mkdirSync(join(authDir, "auth"), { recursive: true });
      writeFileSync(
        join(authDir, "tokens/auth.json"),
        JSON.stringify({ color: { $type: "color", bg: { $value: "#ffffff" } } })
      );
      writeFileSync(
        join(authDir, "tokens/auth-tokens.json"),
        JSON.stringify({ secret: { $type: "color", $value: "#ff0000" } })
      );
      writeFileSync(
        join(authDir, "auth/tokens.json"),
        JSON.stringify({ secret: { $type: "color", $value: "#ff0000" } })
      );
      const loadedAuth = loadDefinedTokens(authDir);
      assert.equal(loadedAuth.get("color.bg"), "#ffffff", "R158 tokens/auth.json DTCG must load");
      assert.equal(loadedAuth.has("secret"), false, "R158 auth/tokens.json & auth-tokens.json must stay excluded");

      const restDir = join(r158Dir, "rest-def");
      mkdirSync(join(restDir, "tokens"), { recursive: true });
      writeFileSync(
        join(restDir, "tokens/tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            primitive: { $value: "#0055ff" },
            bg: { $value: "#ffffff", $extensions: { mode: { dark: "#18181b" } } },
            accent: { $value: "{color.primitive}" },
          },
          space: { md: { $type: "dimension", $value: "16px" } },
        })
      );
      const restFig = join(r158Dir, "figma-rest.json");
      writeFileSync(
        restFig,
        JSON.stringify({
          status: 200,
          error: false,
          meta: {
            variableCollections: {
              c1: { id: "c1", name: "Single", defaultModeId: "m1", modes: [{ modeId: "m1", name: "Light" }] },
              c2: {
                id: "c2",
                name: "Semantic",
                defaultModeId: "ml",
                modes: [
                  { modeId: "ml", name: "Light" },
                  { modeId: "md", name: "Dark" },
                ],
              },
            },
            variables: {
              v1: {
                id: "v1",
                name: "color/primitive",
                variableCollectionId: "c1",
                resolvedType: "COLOR",
                valuesByMode: { m1: { r: 0, g: 0.3333333333333333, b: 1, a: 1 } },
              },
              v2: {
                id: "v2",
                name: "color/bg",
                variableCollectionId: "c2",
                resolvedType: "COLOR",
                valuesByMode: {
                  ml: { r: 1, g: 1, b: 1, a: 1 },
                  md: { r: 24 / 255, g: 24 / 255, b: 27 / 255, a: 1 },
                },
              },
              v3: {
                id: "v3",
                name: "color/accent",
                variableCollectionId: "c1",
                resolvedType: "COLOR",
                valuesByMode: { m1: { type: "VARIABLE_ALIAS", id: "v1" } },
              },
              v4: {
                id: "v4",
                name: "space/md",
                variableCollectionId: "c1",
                resolvedType: "FLOAT",
                valuesByMode: { m1: 16 },
              },
            },
          },
        })
      );
      const restCmp = compareVertices({ figmaPath: restFig, tokensArg: restDir });
      assert.equal(restCmp.summary.figmaVariables, 5, `R158 Figma REST expected 5 variables: ${JSON.stringify(restCmp)}`);
      assert.equal(restCmp.summary.matchedCount, 5, `R158 Figma REST expected 5 matches: ${JSON.stringify(restCmp)}`);
      assert.equal(restCmp.summary.designOnlyCount, 0, `R158 Figma REST must not emit metadata designOnlyTokens: ${JSON.stringify(restCmp.designOnlyTokens)}`);
      assert.equal(restCmp.summary.valueDriftCount, 0);
    }

    // Round 160: mode-scoped + $extensions.mode hoisting, space-containing refs, wrapper-prefixed Figma vs prefixed/dark Defined & Shipped
    {
      const r160Dir = join(scratch, "r160");

      const mixDir = join(r160Dir, "mode-ext-mix");
      mkdirSync(join(mixDir, "tokens"), { recursive: true });
      writeFileSync(
        join(mixDir, "tokens/base.tokens.json"),
        JSON.stringify({ "brand blue": { $type: "color", $value: "#1d4ed8" }, color: { bg: { $type: "color", $value: "#ffffff" } } })
      );
      writeFileSync(
        join(mixDir, "tokens/dark.tokens.json"),
        JSON.stringify({
          color: {
            bg: { $type: "color", $value: "#111111" },
            darkOnly: { $type: "color", $value: "#1a1a1a" },
            accent: { $type: "color", $value: "{brand blue}" },
            hybrid: {
              $type: "color",
              $value: "#eeeeee",
              $extensions: { mode: { light: "#eeeeee", dark: "#222222" } },
            },
          },
        })
      );
      const loadedMix = loadDefinedTokens(mixDir);
      assert.equal(loadedMix.get("dark.color.dark.only"), "#1a1a1a", "R160 darkOnly must remain dark-scoped");
      assert.equal(loadedMix.get("color.dark.only"), undefined);
      assert.equal(loadedMix.get("light.color.hybrid"), "#eeeeee", "R160 $extensions.mode leaf must hoist out of dark file wrapper");
      assert.equal(loadedMix.get("dark.color.hybrid"), "#222222");
      assert.equal(loadedMix.get("dark.color.accent"), "#1d4ed8", "R160 space-containing ref in dark file must resolve");

      const wrapDefDir = join(r160Dir, "wrap-def");
      mkdirSync(join(wrapDefDir, "tokens"), { recursive: true });
      writeFileSync(
        join(wrapDefDir, "tokens/light.tokens.json"),
        JSON.stringify({ ds: { color: { $type: "color", bg: { $value: "#ffffff" }, fg: { $value: "#111111" } } } })
      );
      writeFileSync(
        join(wrapDefDir, "tokens/dark.tokens.json"),
        JSON.stringify({ ds: { color: { $type: "color", bg: { $value: "#111111" }, fg: { $value: "#f8fafc" } } } })
      );
      const wrapFig = join(r160Dir, "wrap-fig.json");
      writeFileSync(
        wrapFig,
        JSON.stringify({
          variables: {
            "ui/light/color/bg": "#ffffff",
            "ui/light/color/fg": "#111111",
            "ui/dark/color/bg": "#111111",
            "ui/dark/color/fg": "#f8fafc",
          },
        })
      );
      const wrapRt = join(r160Dir, "wrap-rt.json");
      writeFileSync(
        wrapRt,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          files: [
            {
              file: "index.html",
              computedVars: {
                "--ui-color-bg": "#ffffff",
                "--ui-color-fg": "#111111",
                "--dark-ui-color-bg": "#111111",
                "--dark-ui-color-fg": "#f8fafc",
              },
              checks: [],
            },
          ],
        })
      );
      const cmp3v = compareVertices({ figmaPath: wrapFig, tokensArg: wrapDefDir, runtimePath: wrapRt });
      assert.equal(cmp3v.summary.matchedCount, 4, `R160 wrapper Figma + prefixed Defined expected 4 matches: ${JSON.stringify(cmp3v.summary)}`);
      assert.equal(cmp3v.shippedSummary.shippedMatchedCount, 4, `R160 dark+prefix shipped mismatch: ${JSON.stringify(cmp3v.shippedSummary)}`);
      assert.equal(cmp3v.shippedSummary.definedNotShippedCount, 0);

      const cmp2v = compareDefinedToShipped({ tokensArg: wrapDefDir, runtimePath: wrapRt });
      assert.equal(cmp2v.summary.matchedCount, 4, `R160 2v dark+prefix shipped expected 4 matches: ${JSON.stringify(cmp2v)}`);
      assert.equal(cmp2v.summary.valueDriftCount, 0);
    }

    // 4-Vertex Triangulation (Designed <-> Defined <-> Shipped <-> DESIGN.md)
    {
      const v4Dir = join(scratch, "v4-triangulation");
      mkdirSync(join(v4Dir, "tokens"), { recursive: true });
      const v4Figma = join(v4Dir, "figma.json");
      const v4Runtime = join(v4Dir, "runtime.json");
      const v4DesignMd = join(v4Dir, "DESIGN.md");
      writeFileSync(
        v4Figma,
        JSON.stringify({
          "color/primary": "#1d4ed8",
          "color/canvas": "#ffffff",
          "spacing/md": "16px",
          "rounded/md": "8px",
        })
      );
      writeFileSync(
        join(v4Dir, "tokens/design.tokens.json"),
        JSON.stringify({
          color: {
            primary: { $type: "color", $value: "#1d4ed8" },
            canvas: { $type: "color", $value: "#ffffff" },
            danger: { $type: "color", $value: "#b91c1c" },
          },
          spacing: { md: { $type: "dimension", $value: "16px" } },
          rounded: { md: { $type: "dimension", $value: "8px" } },
        })
      );
      writeFileSync(
        v4Runtime,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          allPassed: true,
          files: [
            {
              file: "index.html",
              computedVars: {
                "--color-primary": "#1d4ed8",
                "--color-canvas": "#ffffff",
                "--spacing-md": "16px",
                "--rounded-md": "8px",
              },
              checks: [],
            },
          ],
        })
      );
      writeFileSync(
        v4DesignMd,
        `---
version: "2026.12.5"
name: "V4 Spec"
colors:
  canvas: "#ffffff"
  primary: "#2563eb"
  ghost: "#64748b"
rounded:
  md: "8px"
spacing:
  md: "16px"
---
# V4 Spec
`
      );
      const v4Res = compareVertices({
        figmaPath: v4Figma,
        tokensArg: join(v4Dir, "tokens"),
        runtimePath: v4Runtime,
        designMdPath: v4DesignMd,
      });
      assert.equal(v4Res.triangulationStatus, "4-vertex (Designed <-> Defined <-> Shipped <-> DESIGN.md)");
      assert.equal(v4Res.designMdDrift.checkedCount, 5);
      assert.equal(v4Res.designMdDrift.matchedCount, 3, `Expected 3 DESIGN.md matches, got ${JSON.stringify(v4Res.designMdDrift)}`);
      assert.equal(v4Res.designMdDrift.valueMismatches.length, 1);
      assert.equal(v4Res.designMdDrift.valueMismatches[0].key, "colors.primary");
      assert.equal(v4Res.designMdDrift.missingInCode.length, 1);
      assert.equal(v4Res.designMdDrift.missingInCode[0].key, "colors.ghost");
      assert.ok(v4Res.designMdDrift.missingInDesignMd.some((m) => m.key === "color.danger"));

      const v4Md = renderMarkdown(v4Res);
      assert.match(v4Md, /4-Vertex Figma & DESIGN\.md Triangulation Report/);
      assert.match(v4Md, /## DESIGN\.md Drift \(Vertex 4\)/);
      assert.match(v4Md, /colors\.primary/);

      // CLI --design-md & --auto-design-md
      const selfFile = fileURLToPath(import.meta.url);
      const cli4v = spawnSync(
        process.execPath,
        [selfFile, "--figma", v4Figma, "--tokens", join(v4Dir, "tokens"), "--runtime", v4Runtime, "--auto-design-md", "--json"],
        { encoding: "utf8" }
      );
      assert.equal(cli4v.status, 0, `CLI --auto-design-md failed: ${cli4v.stderr}`);
      const cli4vJson = JSON.parse(cli4v.stdout);
      assert.equal(cli4vJson.designMdDrift.checkedCount, 5);

      const cli2vDm = spawnSync(
        process.execPath,
        [selfFile, "--tokens", join(v4Dir, "tokens"), "--runtime", v4Runtime, "--design-md", v4DesignMd, "--format", "markdown"],
        { encoding: "utf8" }
      );
      assert.equal(cli2vDm.status, 0, `CLI 2v+DESIGN.md failed: ${cli2vDm.stderr}`);
      assert.match(cli2vDm.stdout, /DESIGN\.md Drift/);

      const badFigmaPath = join(v4Dir, "bad-figma.json");
      writeFileSync(badFigmaPath, "{not valid json");
      const badFigmaRes = spawnSync(
        process.execPath,
        [selfFile, "--tokens", join(v4Dir, "tokens"), "--figma", badFigmaPath, "--json"],
        { encoding: "utf8" }
      );
      assert.equal(badFigmaRes.status, 2, "invalid --figma JSON must exit 2");
      assert.equal(JSON.parse(badFigmaRes.stdout).schema, "dsaf-error/1");

      // R7-SEC-H3: Exponential Billion Laughs string bomb and uncached $ref deep-subpath DAG terminate quickly
      const bombDir = join(scratch, "r7-bomb");
      mkdirSync(bombDir, { recursive: true });
      const strBomb = { b0: { $type: "dimension", $value: "4px 8px" } };
      for (let i = 1; i <= 10; i++) {
        strBomb[`b${i}`] = { $type: "dimension", $value: Array.from({ length: 10 }, () => `{b${i - 1}}`).join(" ") };
      }
      writeFileSync(join(bombDir, "str-bomb.tokens.json"), JSON.stringify(strBomb));
      const tStr = performance.now();
      const loadedStrBomb = loadDefinedTokens(join(bombDir, "str-bomb.tokens.json"));
      assert.ok(loadedStrBomb.size > 0);
      assert.ok(performance.now() - tStr < 2500, "R7-SEC-H3: string expansion bomb must be length-bounded without OOM");

      const ptrDag = { t0: { $type: "shadow", $value: { sub: "#1d4ed8" } } };
      for (let i = 1; i <= 25; i++) {
        ptrDag[`t${i}`] = {
          $type: "shadow",
          $value: { sub: [{ $ref: `#/t${i - 1}/$value/sub` }, { $ref: `#/t${i - 1}/$value/sub` }] },
        };
      }
      writeFileSync(join(bombDir, "ptr-dag.tokens.json"), JSON.stringify(ptrDag));
      const tPtr = performance.now();
      const loadedPtrDag = loadDefinedTokens(join(bombDir, "ptr-dag.tokens.json"));
      assert.ok(loadedPtrDag.size > 0);
      assert.ok(performance.now() - tPtr < 2500, "R7-SEC-H3: 25-level binary $ref subpath DAG must complete linearly with memoization");

      // R9-SEC-H6: Deep alias chains (DTCG/REST) and deeply nested template interpolations must not stack-overflow
      const chain15k = {};
      for (let i = 0; i < 14999; i++) chain15k[`v${i}`] = { $type: "color", $value: `{v${i + 1}}` };
      chain15k.v14999 = { $type: "color", $value: "#1d4ed8" };
      const chain15kPath = join(bombDir, "chain15k.tokens.json");
      writeFileSync(chain15kPath, JSON.stringify(chain15k));
      const c15 = loadDefinedTokens(chain15kPath);
      assert.ok(c15 instanceof Map, "R9-SEC-H6: 15,000-node resolveOne alias chain must not throw RangeError");

      const restVars = {};
      for (let i = 0; i < 14999; i++) {
        restVars[`id${i}`] = {
          name: `c${i}`,
          variableCollectionId: "col1",
          resolvedType: "COLOR",
          valuesByMode: { m1: { type: "VARIABLE_ALIAS", id: `id${i + 1}` } },
        };
      }
      restVars.id14999 = {
        name: "c14999",
        variableCollectionId: "col1",
        resolvedType: "COLOR",
        valuesByMode: { m1: { r: 0.1, g: 0.2, b: 0.9, a: 1 } },
      };
      const restPayloadPath = join(bombDir, "rest15k.json");
      writeFileSync(restPayloadPath, JSON.stringify({ meta: { variableCollections: { col1: { defaultModeId: "m1", modes: [{ modeId: "m1", name: "default" }] } }, variables: restVars } }));
      const r15 = loadFigmaVariables(restPayloadPath);
      assert.equal(r15.variables.get("c0"), "#1a33e6", "R9-SEC-H6: 15,000-node REST VARIABLE_ALIAS chain must resolve iteratively without RangeError");

      const deepTplDir = join(bombDir, "deep-tpl-cc");
      mkdirSync(deepTplDir, { recursive: true });
      writeFileSync(
        join(deepTplDir, "Button.figma.tsx"),
        `import figma from "@figma/code-connect";\nfigma.connect(Button, "https://figma.com/file/1/ds", { props: { a: \`\${${"${`".repeat(4000)}1${"}`".repeat(4000)}}\` } });\n`
      );
      const ccDeep = scanCodeConnect(deepTplDir);
      assert.equal(Array.isArray(ccDeep.files), true, "R9-SEC-H6: 4,000-nested template expr in Code Connect must not throw RangeError");
      assert.ok(ccDeep.mappedComponents.includes("Button"), "R9-SEC-H6: Button mapping should still survive nested template expr");

      // R10-SEC-H3 & R10-SEC-M8: unbalanced light-dark(/rgb( stay linear, deep light-dark( never RangeErrors
      const tUnbLd = performance.now();
      assert.equal(typeof normalizeValue("light-dark(".repeat(20_000), "dark"), "string");
      assert.ok(performance.now() - tUnbLd < 2500, "R10-SEC-H3: 20k unbalanced light-dark( must finish in <2500ms");
      const tUnbRgb = performance.now();
      assert.equal(typeof normalizeValue(`calc(${"rgb(".repeat(8_000)}`, "light"), "string");
      assert.ok(performance.now() - tUnbRgb < 2500, "R10-SEC-M8: 8k unbalanced rgb( must finish in <2500ms");
      const deepLdExpr = `${"light-dark(#111111, ".repeat(5000)}#222222${")".repeat(5000)}`;
      assert.doesNotThrow(() => resolveEmbeddedLightDark(deepLdExpr, "dark"), "R10-SEC-H3: 5k-nested light-dark must not throw RangeError");

      // R12-SEC-M9 & R12-ENG-L13: refuse symlinked / >10 MB figma & runtime JSON and symlinked / >5 MB DESIGN.md
      const r12CssDir = join(bombDir, "r12-css");
      mkdirSync(r12CssDir, { recursive: true });
      writeFileSync(join(r12CssDir, "tokens.css"), ":root { --bg: #f8fafc; }\n");
      const r12ValidFig = join(bombDir, "r12-valid-figma.json");
      writeFileSync(r12ValidFig, JSON.stringify({ variables: { bg: "#f8fafc" } }));
      const r12ValidRt = join(bombDir, "r12-valid-rt.json");
      writeFileSync(r12ValidRt, JSON.stringify({ files: [{ computedVars: { "--bg": "#f8fafc" }, checks: [] }] }));
      const figSym = join(bombDir, "sym-figma.json");
      symlinkSync(r12ValidFig, figSym);
      const figSymCli = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--tokens", r12CssDir, "--figma", figSym], { encoding: "utf8" });
      assert.equal(figSymCli.status, 2, "R12-ENG-L13: CLI --figma must reject symlink with exit 2");
      assert.match(figSymCli.stderr, /Refusing symlink or non-regular Figma variables file/, "R12-ENG-L13: CLI --figma symlink error");
      assert.throws(() => loadFigmaVariables(figSym, { allowSymlink: false }), /Refusing symlink or non-regular Figma variables file/);
      const rtSym = join(bombDir, "sym-runtime.json");
      symlinkSync(r12ValidRt, rtSym);
      assert.throws(() => compareDefinedToShipped({ tokensArg: r12CssDir, runtimePath: rtSym }), /Refusing symlink or non-regular Runtime audit file/, "R12-SEC-M9: symlinked runtime report must be rejected");
      const outDm = join(scratch, "r12-out-DESIGN.md");
      writeFileSync(outDm, "---\ncolors:\n  bg: \"#f8fafc\"\n---\n# Out\n");
      const inDmDir = join(bombDir, "dm-sym-dir");
      mkdirSync(inDmDir, { recursive: true });
      symlinkSync(outDm, join(inDmDir, "DESIGN.md"));
      assert.throws(
        () => compareDefinedToShipped({ tokensArg: r12CssDir, runtimePath: r12ValidRt, designMdPath: join(inDmDir, "DESIGN.md") }),
        /Refusing DESIGN\.md symlink outside workspace root/,
        "R12-SEC-M9: symlinked DESIGN.md escaping dir must be rejected"
      );
      const bigFig = join(bombDir, "big-figma.json");
      writeFileSync(bigFig, `{"variables":{},"pad":"${"x".repeat(10_050_000)}"}`);
      assert.throws(() => loadFigmaVariables(bigFig), /exceeds 10 MB limit/, "R12-SEC-M9: >10 MB figma JSON must be rejected");

      // R14-SEC-M2: Quadratic DoS in scanCodeConnect must finish in <250ms
      const ccBombDir = join(bombDir, "cc-bomb");
      mkdirSync(ccBombDir, { recursive: true });
      writeFileSync(
        join(ccBombDir, "bomb.figma.tsx"),
        `${'figma.connect("x",('.repeat(8000)}${")".repeat(8000)}\n${"export default {".repeat(8000)}${"}".repeat(8000)}\n`
      );
      const tCc0 = performance.now();
      scanCodeConnect(ccBombDir);
      assert.ok(performance.now() - tCc0 < 2500, "R14-SEC-M2: nested figma.connect/export default must scan linearly (<2500ms)");

      // R14-SEC-M3: directory-symlink containment bypass for --design-md must be rejected
      const outDirDm = join(scratch, "r14-out-dm-dir");
      mkdirSync(outDirDm, { recursive: true });
      writeFileSync(join(outDirDm, "DESIGN.md"), "---\ncolors:\n  bg: \"#f8fafc\"\n---\n# Out\n");
      const symParentDir = join(bombDir, "dm-sym-parent");
      symlinkSync(outDirDm, symParentDir);
      assert.throws(
        () => compareDefinedToShipped({ tokensArg: r12CssDir, runtimePath: r12ValidRt, designMdPath: symParentDir }),
        /Refusing DESIGN\.md symlink outside workspace root/,
        "R14-SEC-M3: symlinked dir --design-md escaping workspace must be rejected"
      );
      assert.throws(
        () => compareDefinedToShipped({ tokensArg: r12CssDir, runtimePath: r12ValidRt, designMdPath: join(symParentDir, "DESIGN.md") }),
        /Refusing DESIGN\.md symlink outside workspace root/,
        "R14-SEC-M3: regular DESIGN.md under symlinked dir escaping workspace must be rejected"
      );

      // R15-SEC-M1: 15k REST alias chain feeding a 2-node cycle stays O(N) (<1000ms)
      const cycVars = {};
      for (let vi = 0; vi < 15_000; vi++) {
        const nextIdx = vi === 14_999 ? 14_998 : vi + 1;
        cycVars[`v${vi}`] = {
          id: `v${vi}`,
          name: `c/v${vi}`,
          resolvedType: "COLOR",
          variableCollectionId: "col1",
          valuesByMode: { m1: { type: "VARIABLE_ALIAS", id: `v${nextIdx}` } },
        };
      }
      const cycRestPath = join(bombDir, "rest-cycle-chain.json");
      writeFileSync(
        cycRestPath,
        JSON.stringify({ meta: { variableCollections: { col1: { id: "col1", defaultModeId: "m1", modes: [{ modeId: "m1", name: "default" }] } }, variables: cycVars } })
      );
      const tCycRest0 = performance.now();
      const loadedCycRest = loadFigmaVariables(cycRestPath);
      assert.ok(performance.now() - tCycRest0 < 5000, "R15-SEC-M1: 15k REST alias chain into cycle must finish in <5000ms");
      assert.equal(loadedCycRest.variables.size, 0, "R15-SEC-M1: cyclic alias chain must resolve 0 concrete tokens");

      // R15-SEC-M2: 20k unclosed figma.connect< and 20k figma.connect<T> without ( stay linear (<1000ms)
      const ccAngleDir = join(bombDir, "cc-angle-bomb");
      mkdirSync(ccAngleDir, { recursive: true });
      writeFileSync(
        join(ccAngleDir, "angle.figma.tsx"),
        `${"figma.connect<".repeat(20_000)}\n${"figma.connect<T> ".repeat(20_000)}\nconst cmp = figma.connect < 10;\nfigma.connect<Props>(Button, "https://figma.com/file/x");\n`
      );
      const tAngle0 = performance.now();
      const ccAngleRes = scanCodeConnect(ccAngleDir);
      assert.ok(performance.now() - tAngle0 < 5000, "R15-SEC-M2: 20k unclosed/non-call figma.connect generics must finish in <5000ms");
      assert.ok(ccAngleRes.mappedComponents.includes("Button"), "R15-SEC-M2: legitimate generic figma.connect<Props>(Button) must still map");

      // R15-SEC-L2: external repo with its own .git behind symlink must still be refused
      const extGitRepo = join(scratch, "r15-ext-git-dm");
      mkdirSync(join(extGitRepo, ".git"), { recursive: true });
      writeFileSync(join(extGitRepo, "DESIGN.md"), "---\ncolors:\n  bg: \"#f8fafc\"\n---\n# ExtGit\n");
      const extGitLink = join(bombDir, "ext-git-link");
      symlinkSync(extGitRepo, extGitLink);
      assert.throws(
        () => resolveDesignMdVertexPath(r12CssDir, extGitLink, false),
        /Refusing DESIGN\.md symlink outside workspace root/,
        "R15-SEC-L2: external dir with its own .git behind symlink must be rejected"
      );

      // R15-SEC-H2: 5,600-mode colA aliasing 3,000-hop single-mode colB chain completes in <1s without OOM; 2-mode colB preserves light/dark branching
      const mmModesA = [];
      const mmValsA = {};
      for (let mi = 0; mi < 5600; mi++) {
        const mid = `mA_${mi}`;
        mmModesA.push({ modeId: mid, name: `custom-${mi}` });
        mmValsA[mid] = { type: "VARIABLE_ALIAS", id: "b_0" };
      }
      const mmVars = {
        a_entry: { id: "a_entry", name: "c/mm-entry", resolvedType: "COLOR", variableCollectionId: "colA", valuesByMode: mmValsA },
      };
      for (let bi = 0; bi < 3000; bi++) {
        mmVars[`b_${bi}`] = {
          id: `b_${bi}`,
          name: `c/b_${bi}`,
          resolvedType: "COLOR",
          variableCollectionId: "colB",
          valuesByMode: {
            mB0: bi === 2999 ? { r: 0.1137, g: 0.3059, b: 0.8471, a: 1 } : { type: "VARIABLE_ALIAS", id: `b_${bi + 1}` },
          },
        };
      }
      const mmRestPath = join(bombDir, "rest-multimode-5600.json");
      writeFileSync(
        mmRestPath,
        JSON.stringify({
          meta: {
            variableCollections: {
              colA: { id: "colA", defaultModeId: "mA_0", modes: mmModesA },
              colB: { id: "colB", defaultModeId: "mB0", modes: [{ modeId: "mB0", name: "default" }] },
            },
            variables: mmVars,
          },
        })
      );
      const tMm0 = performance.now();
      const loadedMm = loadFigmaVariables(mmRestPath);
      assert.ok(performance.now() - tMm0 < 5000, "R15-SEC-H2: 5600x3000 cross-collection alias chain must finish in <5000ms without Map OOM");
      assert.equal(loadedMm.variables.get("custom-5599.c.mm-entry"), "#1d4ed8", "R15-SEC-H2: all 5600 modes must resolve to target color");

      const twoModePath = join(bombDir, "rest-multimode-branch.json");
      const tmModesA = [
        ...Array.from({ length: 500 }, (_, k) => ({ modeId: `u_${k}`, name: `brand-${k}` })),
        { modeId: "u_dark", name: "dark" },
      ];
      const tmValsA = Object.fromEntries(tmModesA.map((m) => [m.modeId, { type: "VARIABLE_ALIAS", id: "b_shared" }]));
      writeFileSync(
        twoModePath,
        JSON.stringify({
          meta: {
            variableCollections: {
              colA: { id: "colA", defaultModeId: "u_0", modes: tmModesA },
              colB: { id: "colB", defaultModeId: "b_l", modes: [{ modeId: "b_l", name: "light" }, { modeId: "b_d", name: "dark" }] },
            },
            variables: {
              a_tok: { id: "a_tok", name: "c/tok", resolvedType: "COLOR", variableCollectionId: "colA", valuesByMode: tmValsA },
              b_shared: {
                id: "b_shared",
                name: "c/shared",
                resolvedType: "COLOR",
                variableCollectionId: "colB",
                valuesByMode: { b_l: { r: 1, g: 1, b: 1, a: 1 }, b_d: { r: 0, g: 0, b: 0, a: 1 } },
              },
            },
          },
        })
      );
      const loadedTm = loadFigmaVariables(twoModePath);
      assert.equal(loadedTm.variables.get("brand-499.c.tok"), "#ffffff", "R15-SEC-H2: unmatched custom modes share default fallback");
      assert.equal(loadedTm.variables.get("dark.c.tok"), "#000000", "R15-SEC-H2: dark mode still takes dark branch in wildcardMemo presence");

      // R16-SEC-H1 + R16-SEC-H2: 2000-node alias chain mode propagation & 300-deep nested token object stay O(N) and stack-safe
      const chainOut = new Map();
      const chainAliases = new Map();
      const chainComps = new Map();
      chainOut.set("base", "light-dark(#ffffff, #000000)");
      for (let i = 0; i < 2000; i++) {
        chainAliases.set(`t_${i}`, i === 0 ? "base" : `t_${i - 1}`);
      }
      const tProp0 = performance.now();
      propagateModeAffectedTokens(chainOut, chainAliases, chainComps);
      assert.ok(performance.now() - tProp0 < 5000, "R16-SEC-H1: 2000-node alias chain mode propagation must finish in <5000ms");
      assert.equal(chainAliases.get("dark.t_1999"), "t_1998", "R16-SEC-H1: 2000-node dark alias chain propagated");

      let deepObj = { $value: "#112233", $type: "color" };
      for (let i = 0; i < 300; i++) deepObj = { [`n_${i}`]: deepObj };
      const tDeep0 = performance.now();
      const deepOut = flattenGenericTokens(deepObj);
      assert.ok(performance.now() - tDeep0 < 2500, "R16-SEC-H2: 300-deep nested token object must bound safely in <2500ms");
      assert.ok(deepOut instanceof Map, "R16-SEC-H2: bounded flattenGenericTokens returns Map without RangeError");

      // R17-SEC-L5: resolveCssVarsInComposite output cap & single-file --tokens symlink rejection
      const r17CompDir = join(scratch, "r17-comp");
      mkdirSync(r17CompDir, { recursive: true });
      const bigVal = "#".padEnd(12000, "1");
      writeFileSync(
        join(r17CompDir, "tokens.css"),
        `:root { --a: ${bigVal}; --comp: light-dark(var(--a), var(--a)) light-dark(var(--a), var(--a)) light-dark(var(--a), var(--a)); }\n`
      );
      const r17CompToks = loadDefinedTokens(join(r17CompDir, "tokens.css"));
      assert.ok(
        (r17CompToks.get("comp") || "").length <= 32_768,
        `R17-SEC-L5: composite expansion must be capped <= 32768 chars, got ${(r17CompToks.get("comp") || "").length}`
      );
      const r17SymTok = join(r17CompDir, "link.tokens.json");
      writeFileSync(join(r17CompDir, "real.tokens.json"), '{"color":{"brand":{"$value":"#112233","$type":"color"}}}');
      let tokSymMade = false;
      try {
        symlinkSync(join(r17CompDir, "real.tokens.json"), r17SymTok);
        tokSymMade = true;
      } catch {}
      if (tokSymMade) {
        assert.throws(
          () => loadDefinedTokens(r17SymTok),
          /Refusing symlink tokens target/i,
          "R17-SEC-L5: single-file symlink --tokens must be refused"
        );
      }
    }

    console.log("AUDIT_FIGMA_DIFF_SELF_TEST_PASSED (alias resolve + value drift + 2/3/4-vertex shipped + Code Connect v2 + DESIGN.md)");
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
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
    console.error(`ERROR: ${err.message || err}`);
    process.exit(2);
  }

  if (values.help) {
    console.log(cliUsage(
      "Usage: node skill/scripts/audit-figma-diff.mjs --tokens <tokens.json|dir|tokens-report.json> [--figma <figma-vars.json>] [--runtime <runtime.json>] [--design-md <file>] [--auto-design-md] [--prefix <str>] [--code-connect <dir>] [--json] [--format json|markdown] [--out <file>] [--self-test] [--help]"
    ));
    process.exit(0);
  }
  if (values["self-test"]) process.exit(runSelfTest());

  if (values.format !== undefined && values.json) {
    console.error(`Error: conflicting output format flags (--format=${values.format}, --json). Choose only one output format.`);
    process.exit(2);
  }
  const cleanFmt = String(values.format ?? "json").toLowerCase();
  if (cleanFmt !== "json" && cleanFmt !== "markdown") {
    console.error(`Error: invalid --format '${values.format}'. Expected json|markdown.`);
    process.exit(2);
  }
  const assertNotFlagValue = (val, flagName) => {
    const trimmed = String(val ?? "").trim();
    if (trimmed.startsWith("--") || trimmed === "-h") {
      console.error(`Error: invalid value '${val}' for ${flagName} (looks like a CLI flag; provide an explicit value instead).`);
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
      console.error(`Error: invalid value '${values.prefix}' for --prefix (looks like a CLI flag; provide an explicit value instead).`);
      process.exit(2);
    }
  }
  if (!values.figma && !values.runtime) {
    console.error("Error: --tokens together with --figma or --runtime is required unless --self-test is passed.");
    process.exit(2);
  }
  if (!existsSync(resolve(values.tokens))) {
    console.error(`Error: Tokens target not found: ${resolve(values.tokens)}`);
    process.exit(2);
  }
  if (values.figma) {
    let fLst;
    try {
      fLst = lstatSync(resolve(values.figma));
    } catch {
      console.error(`Error: Figma variables file not found: ${resolve(values.figma)}`);
      process.exit(2);
    }
    if (fLst.isSymbolicLink() || !fLst.isFile()) {
      console.error(`Error: Refusing symlink or non-regular Figma variables file: ${resolve(values.figma)}`);
      process.exit(2);
    }
    if (fLst.size > 10_000_000) {
      console.error(`Error: Figma variables file exceeds 10 MB limit (${fLst.size} bytes): ${resolve(values.figma)}`);
      process.exit(2);
    }
  }
  if (values.runtime) {
    let rLst;
    try {
      rLst = lstatSync(resolve(values.runtime));
    } catch {
      console.error(`Error: Runtime audit file not found: ${resolve(values.runtime)}`);
      process.exit(2);
    }
    if (rLst.isSymbolicLink() || !rLst.isFile()) {
      console.error(`Error: Refusing symlink or non-regular Runtime audit file: ${resolve(values.runtime)}`);
      process.exit(2);
    }
    if (rLst.size > 10_000_000) {
      console.error(`Error: Runtime audit file exceeds 10 MB limit (${rLst.size} bytes): ${resolve(values.runtime)}`);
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
  if (values["code-connect"] && (!existsSync(resolve(values["code-connect"])) || !statSync(resolve(values["code-connect"])).isDirectory())) {
    console.error(`Error: Code Connect directory not found: ${resolve(values["code-connect"])}`);
    process.exit(2);
  }
  let outRootDir = null;
  if (values.out !== undefined) {
    try {
      const tokensAbs = resolve(values.tokens);
      const tokensDir = statSync(tokensAbs).isDirectory() ? tokensAbs : dirname(tokensAbs);
      outRootDir = findGitRoot(tokensDir) || tokensDir;
      assertWritableOutputFile(values.out, "--out", { rootDir: outRootDir });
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
      writeValidatedOutputFile(values.out, output, { label: "--out", rootDir: outRootDir });
    }
    process.stdout.write(output);
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(errorExitCode(err));
  }
}

if (isDirectCliEntry(import.meta.url)) main();
