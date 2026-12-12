#!/usr/bin/env node
/**
 * DSAF v2026.12.5 — Runtime Browser, APCA-W3, Keyboard, CDP, WebKit, WCAG 2.2, Craft/Slop & N-of-1 Verifier.
 * Pure-JS self-tests run with zero dependencies. Live browser/draft audits lazily
 * require Playwright (`playwright` or `@playwright/test`), Chromium or WebKit, or attach via `--cdp`.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs as nodeParseArgs } from "node:util";
import { deflateSync, inflateSync } from "node:zlib";
import {
  computeAccentColorArea,
  evaluateBrandAgainstDesignMd,
  evaluateConcentricRadius,
  evaluateGrayOnColor,
  evaluateMultiPageConsistency,
  evaluateSiblingControlRhythm,
  evaluateTypographyCraft,
  resolveSafeBrandDesignMd,
  scoreAiSlop,
} from "./audit-craft-slop.mjs";
import { RULE_CATALOG, applyGateProfile, assertFailOn, assertGateProfile, errorExitCode, EXIT_CODES_HELP, failOnBlockingCount, findGitRoot, parseRuleSet, DEFAULT_GATE_PROFILE, assertWritableOutputFile, exitAfterStdoutFlush, isDirectCliEntry } from "./ci-report.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { cliUsage } from "./command-manifest.mjs";

const require = createRequire(import.meta.url);

/* ---------- Zero-Dep PNG RGBA Decoder & Pixel Diff ---------- */

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePngRgba(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) {
    throw new Error("Invalid PNG buffer");
  }
  const sig = buf.subarray(0, 8);
  if (!sig.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    throw new Error("Unsupported image format: expected PNG header");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let sawIhdr = false;
  let sawIend = false;
  let firstChunk = true;
  let trnsData = null;
  const idat = [];
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (len > 0x7fffffff || dataEnd + 4 > buf.length) {
      throw new Error(`Truncated PNG chunk '${type}' at offset ${offset}`);
    }
    if (firstChunk && type !== "IHDR") {
      throw new Error(`Invalid PNG chunk order: expected IHDR first, got '${type}'`);
    }
    firstChunk = false;
    if (type === "IHDR") {
      if (sawIhdr) throw new Error("Duplicate PNG IHDR chunk");
      if (len !== 13) throw new Error(`Invalid PNG IHDR chunk length: ${len}`);
      sawIhdr = true;
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      const compression = buf[dataStart + 10];
      const filterMethod = buf[dataStart + 11];
      const interlace = buf[dataStart + 12];
      if (compression !== 0 || filterMethod !== 0) {
        throw new Error(`Unsupported PNG compression/filter method (${compression}/${filterMethod})`);
      }
      if (interlace !== 0) {
        throw new Error(`Interlaced PNGs are not supported (interlace=${interlace})`);
      }
    } else if (type === "IDAT") {
      idat.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "tRNS") {
      trnsData = buf.subarray(dataStart, dataEnd);
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }
  if (!sawIhdr) {
    throw new Error("Invalid PNG: missing IHDR chunk");
  }
  if (!sawIend) {
    throw new Error("Truncated PNG: missing IEND chunk");
  }
  if (!width || !height || width * height > 64_000_000 || bitDepth !== 8) {
    throw new Error(`Unsupported PNG geometry (${width}x${height}, bitDepth=${bitDepth})`);
  }
  const bppMap = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const bpp = bppMap[colorType];
  if (!bpp) {
    throw new Error(`Unsupported PNG colorType=${colorType}; expected 0/2/4/6`);
  }

  const trnsRgb =
    colorType === 2 && trnsData && trnsData.length === 6
      ? [trnsData.readUInt16BE(0), trnsData.readUInt16BE(2), trnsData.readUInt16BE(4)]
      : null;
  const trnsGray = colorType === 0 && trnsData && trnsData.length === 2 ? trnsData.readUInt16BE(0) : null;

  const rowBytes = width * bpp;
  const stride = rowBytes + 1;
  const expectedRawBytes = height * stride;
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expectedRawBytes + 1024 });
  if (raw.length < expectedRawBytes) {
    throw new Error(`Truncated PNG image data (${raw.length} < ${expectedRawBytes})`);
  }
  const recon = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * stride];
    if (filter > 4) {
      throw new Error(`Invalid PNG scanline filter type=${filter} at row ${y}`);
    }
    const rowIn = y * stride + 1;
    const rowOut = y * rowBytes;
    const prevOut = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const val = raw[rowIn + x];
      const a = x >= bpp ? recon[rowOut + x - bpp] : 0;
      const b = y > 0 ? recon[prevOut + x] : 0;
      const c = y > 0 && x >= bpp ? recon[prevOut + x - bpp] : 0;
      let out = val;
      if (filter === 1) out = (val + a) & 0xff;
      else if (filter === 2) out = (val + b) & 0xff;
      else if (filter === 3) out = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out = (val + paethPredictor(a, b, c)) & 0xff;
      recon[rowOut + x] = out;
    }
  }

  if (colorType === 6) return { width, height, rgba: recon };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    if (colorType === 2) {
      const r = recon[i * 3];
      const g = recon[i * 3 + 1];
      const b = recon[i * 3 + 2];
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = trnsRgb && r === trnsRgb[0] && g === trnsRgb[1] && b === trnsRgb[2] ? 0 : 255;
    } else if (colorType === 4) {
      rgba[o] = recon[i * 2];
      rgba[o + 1] = recon[i * 2];
      rgba[o + 2] = recon[i * 2];
      rgba[o + 3] = recon[i * 2 + 1];
    } else {
      const gray = recon[i];
      rgba[o] = gray;
      rgba[o + 1] = gray;
      rgba[o + 2] = gray;
      rgba[o + 3] = trnsGray !== null && gray === trnsGray ? 0 : 255;
    }
  }
  return { width, height, rgba };
}

export function computeImagePixelDiffRatio(imgA, imgB, channelThreshold = 16) {
  if (!imgA || !imgB || imgA.width !== imgB.width || imgA.height !== imgB.height) {
    const total = Math.max((imgA?.width || 0) * (imgA?.height || 0), (imgB?.width || 0) * (imgB?.height || 0));
    return { totalPixels: total, mismatchedPixels: total, diffPct: 100, sizeMismatch: true };
  }
  const totalPixels = imgA.width * imgA.height;
  let mismatchedPixels = 0;
  for (let i = 0; i < totalPixels * 4; i += 4) {
    const dr = Math.abs(imgA.rgba[i] - imgB.rgba[i]);
    const dg = Math.abs(imgA.rgba[i + 1] - imgB.rgba[i + 1]);
    const db = Math.abs(imgA.rgba[i + 2] - imgB.rgba[i + 2]);
    const da = Math.abs(imgA.rgba[i + 3] - imgB.rgba[i + 3]);
    if (Math.max(dr, dg, db, da) > channelThreshold) {
      mismatchedPixels++;
    }
  }
  const diffPct = totalPixels > 0 ? Number(((mismatchedPixels / totalPixels) * 100).toFixed(3)) : 0;
  return { totalPixels, mismatchedPixels, diffPct, sizeMismatch: false };
}

/* ---------- Published APCA-W3 0.1.9 & WCAG 2.2 Pure Math ---------- */

export function wcagLuminance([r, g, b]) {
  const f = (v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export function wcagContrast(rgb1, rgb2) {
  const l1 = wcagLuminance(rgb1);
  const l2 = wcagLuminance(rgb2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function apcaContrast(textRgb, bgRgb) {
  const k = {
    mainTRC: 2.4,
    Rco: 0.2126729,
    Gco: 0.7151522,
    Bco: 0.072175,
    normBG: 0.56,
    normTXT: 0.57,
    revTXT: 0.62,
    revBG: 0.65,
    blkThrs: 0.022,
    blkClmp: 1.414,
    scaleBoW: 1.14,
    loBoWoffset: 0.027,
    scaleWoB: 1.14,
    loWoBoffset: 0.027,
    loClip: 0.1,
    deltaYmin: 0.0005,
  };
  const y = ([r, g, b]) => {
    let val = Math.pow(r / 255, k.mainTRC) * k.Rco + Math.pow(g / 255, k.mainTRC) * k.Gco + Math.pow(b / 255, k.mainTRC) * k.Bco;
    if (val < k.blkThrs) val += Math.pow(k.blkThrs - val, k.blkClmp);
    return val;
  };
  const yT = y(textRgb);
  const yB = y(bgRgb);
  if (Math.abs(yT - yB) < k.deltaYmin) return 0;
  let out = 0;
  if (yB > yT) {
    const sapc = (Math.pow(yB, k.normBG) - Math.pow(yT, k.normTXT)) * k.scaleBoW;
    out = sapc < k.loClip ? 0 : sapc < k.loBoWoffset ? sapc - (sapc * k.loBoWoffset) / k.loClip : sapc - k.loBoWoffset;
  } else {
    const sapc = (Math.pow(yB, k.revBG) - Math.pow(yT, k.revTXT)) * k.scaleWoB;
    out = sapc > -k.loClip ? 0 : sapc > -k.loWoBoffset ? sapc - (sapc * k.loWoBoffset) / k.loClip : sapc + k.loWoBoffset;
  }
  return Math.round(out * 100);
}

/* ---------- Pure Zero-Dep OKLab & Machado 2009 CVD Math ---------- */

function srgbChannelToLinear(c) {
  const s = Math.max(0, Math.min(255, Number(c) || 0)) / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function linearToSrgbChannel(lin) {
  const c = Math.max(0, Math.min(1, Number(lin) || 0));
  const enc = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(enc * 255)));
}

/**
 * Convert sRGB `[r, g, b]` (0..255) to Björn Ottosson OKLab coordinates `{ L, a, b }`.
 */
export function srgbToOklab([r, g, b]) {
  const lr = srgbChannelToLinear(r);
  const lg = srgbChannelToLinear(g);
  const lb = srgbChannelToLinear(b);

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

/**
 * Perceptual OKLab distance scaled by 100 (`0..~100+` units).
 * Thresholds: `>= 15` clear normal-vision separation; `>= 8` minimum CVD separation.
 */
export function oklabDeltaE(rgb1, rgb2) {
  const o1 = srgbToOklab(rgb1);
  const o2 = srgbToOklab(rgb2);
  const dL = o1.L - o2.L;
  const da = o1.a - o2.a;
  const db = o1.b - o2.b;
  return Number((Math.sqrt(dL * dL + da * da + db * db) * 100).toFixed(2));
}

const MACHADO_CVD_MATRICES = {
  protanopia: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  deuteranopia: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
  tritanopia: [
    [1.255528, -0.076749, -0.178779],
    [-0.078411, 0.930809, 0.147602],
    [0.004733, 0.691367, 0.303900],
  ],
};

/**
 * Simulate severe color vision deficiency (Machado et al. 2009 severity=1.0) in linear sRGB.
 */
export function simulateMachadoCvd([r, g, b], type = "protanopia") {
  const mat = MACHADO_CVD_MATRICES[String(type || "").toLowerCase()];
  if (!mat) {
    throw new Error(`Unsupported CVD simulation type '${type}'. Expected 'protanopia', 'deuteranopia', or 'tritanopia'.`);
  }
  const lr = srgbChannelToLinear(r);
  const lg = srgbChannelToLinear(g);
  const lb = srgbChannelToLinear(b);
  const sr = mat[0][0] * lr + mat[0][1] * lg + mat[0][2] * lb;
  const sg = mat[1][0] * lr + mat[1][1] * lg + mat[1][2] * lb;
  const sb = mat[2][0] * lr + mat[2][1] * lg + mat[2][2] * lb;
  return [linearToSrgbChannel(sr), linearToSrgbChannel(sg), linearToSrgbChannel(sb)];
}

function classifyCvdGroup(key) {
  const norm = String(key || "").toLowerCase();
  if (
    /(?:^|[._-])(?:border|stroke|outline|ring|divider|shadow|disabled|inactive|muted|subtle|tint|wash|pastel|on[-_])/i.test(
      norm
    )
  ) {
    return null;
  }
  if (/(?:^|[._-])(?:chart|series|data)[._-]?(?:\d+|[a-z0-9]+)$/i.test(norm)) {
    return "chart";
  }
  const statM = /(?:^|[._-])(success|positive|warning|warn|error|danger|destructive|critical|info|notice)(?:$|[._-])/i.exec(
    norm
  );
  if (statM) {
    // Pair fill-like vs fill-like or fg-like vs fg-like by normalizing role suffix
    const isFill = /(?:^|[._-])(?:bg|background|surface|fill|container)(?:$|[._-])/i.test(norm);
    return isFill ? "status-fill" : "status-fg";
  }
  return null;
}

/**
 * Evaluate pairwise OKLab distinctness across normal vision and Machado 2009
 * protanopia + deuteranopia + tritanopia simulations for semantic status and chart palettes.
 */
export function evaluateCvdPaletteDistinctness(colorEntries = [], opts = {}) {
  const minNormalDeltaE = Number.isFinite(opts.minNormalDeltaE) ? opts.minNormalDeltaE : 15;
  const minCvdDeltaE = Number.isFinite(opts.minCvdDeltaE) ? opts.minCvdDeltaE : 8;
  const buckets = new Map();

  for (const entry of colorEntries || []) {
    if (!entry || !Array.isArray(entry.rgb) || entry.rgb.length < 3) continue;
    const grp = entry.group || classifyCvdGroup(entry.key);
    if (!grp) continue;
    const mode = entry.mode || "default";
    const bKey = `${mode}\0${grp}`;
    if (!buckets.has(bKey)) buckets.set(bKey, []);
    buckets.get(bKey).push(entry);
  }

  const checks = [];
  const failures = [];
  let pairsChecked = 0;

  for (const [bKey, items] of buckets.entries()) {
    const [mode, group] = bKey.split("\0");
    // Deduplicate identical semantic roles within the same mode+group (e.g. error + danger aliases)
    const deduped = [];
    const seenBase = new Set();
    for (const it of items) {
      const low = String(it.key || "").toLowerCase();
      const canonicalStatus =
        /(?:error|danger|destructive|critical)/.test(low)
          ? "error"
          : /(?:warning|warn)/.test(low)
          ? "warning"
          : /(?:success|positive)/.test(low)
          ? "success"
          : /(?:info|notice)/.test(low)
          ? "info"
          : low;
      if (group.startsWith("status-") && seenBase.has(canonicalStatus)) continue;
      seenBase.add(canonicalStatus);
      deduped.push(it);
    }
    if (deduped.length < 2) continue;

    for (let i = 0; i < deduped.length; i++) {
      for (let j = i + 1; j < deduped.length; j++) {
        const a = deduped[i];
        const b = deduped[j];
        pairsChecked++;
        const normalDeltaE = oklabDeltaE(a.rgb, b.rgb);
        const protanDeltaE = oklabDeltaE(simulateMachadoCvd(a.rgb, "protanopia"), simulateMachadoCvd(b.rgb, "protanopia"));
        const deutanDeltaE = oklabDeltaE(
          simulateMachadoCvd(a.rgb, "deuteranopia"),
          simulateMachadoCvd(b.rgb, "deuteranopia")
        );
        const tritanDeltaE = oklabDeltaE(simulateMachadoCvd(a.rgb, "tritanopia"), simulateMachadoCvd(b.rgb, "tritanopia"));
        const minCvd = Number(Math.min(protanDeltaE, deutanDeltaE, tritanDeltaE).toFixed(2));
        const worstCvdAxis =
          tritanDeltaE <= protanDeltaE && tritanDeltaE <= deutanDeltaE
            ? "tritanopia"
            : protanDeltaE <= deutanDeltaE
            ? "protanopia"
            : "deuteranopia";
        const passed = normalDeltaE >= minNormalDeltaE && minCvd >= minCvdDeltaE;
        const row = {
          mode,
          group,
          tokenA: a.key,
          tokenB: b.key,
          hexA: a.hex || null,
          hexB: b.hex || null,
          normalDeltaE,
          protanDeltaE,
          deutanDeltaE,
          tritanDeltaE,
          worstCvdAxis,
          minCvdDeltaE: minCvd,
          requiredNormalDeltaE: minNormalDeltaE,
          requiredCvdDeltaE: minCvdDeltaE,
          passed,
          line: a.line || b.line || 1,
        };
        checks.push(row);
        if (!passed) failures.push(row);
      }
    }
  }

  return { pairsChecked, failures, checks };
}

/**
 * Composite a DOM ancestor chain (outermost html -> innermost element) per W3C CSS
 * isolated stacking-group `opacity` rules over an opaque `canvasBase`.
 */
export function sourceOverRgba(src, dst) {
  const sa = Math.max(0, Math.min(1, Number(src?.a ?? 0)));
  const da = Math.max(0, Math.min(1, Number(dst?.a ?? 0)));
  const outA = sa + da * (1 - sa);
  if (outA <= 1e-6) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (Number(src.r) * sa + Number(dst.r) * da * (1 - sa)) / outA,
    g: (Number(src.g) * sa + Number(dst.g) * da * (1 - sa)) / outA,
    b: (Number(src.b) * sa + Number(dst.b) * da * (1 - sa)) / outA,
    a: outA,
  };
}

export function compositeIsolatedChain(chain, canvasBase, leafPaint = null) {
  const base = {
    r: Number(canvasBase?.r ?? 255),
    g: Number(canvasBase?.g ?? 255),
    b: Number(canvasBase?.b ?? 255),
    a: 1,
  };
  if (!Array.isArray(chain) || chain.length === 0) return base;
  const renderNode = (idx) => {
    const node = chain[idx];
    const op = Math.max(0, Math.min(1, Number(node?.op ?? 1)));
    const rawBg = node?.bg || { r: 0, g: 0, b: 0, a: 0 };
    let paint = idx === chain.length - 1 && typeof leafPaint === "function" ? leafPaint(node) : rawBg;
    if (idx < chain.length - 1) {
      const childLayer = renderNode(idx + 1);
      paint = sourceOverRgba(childLayer, paint);
    }
    return {
      r: Number(paint?.r ?? 0),
      g: Number(paint?.g ?? 0),
      b: Number(paint?.b ?? 0),
      a: Math.max(0, Math.min(1, Number(paint?.a ?? 0) * op)),
    };
  };
  return sourceOverRgba(renderNode(0), base);
}

export function resolvePixelBehindFg(t, medianBg) {
  const rawFg = { r: t.fg[0], g: t.fg[1], b: t.fg[2], a: t.fg.length >= 4 ? t.fg[3] : 1 };
  const chain = Array.isArray(t.chain)
    ? t.chain.map((n) => ({
        bg: { r: n.bg?.[0] ?? 0, g: n.bg?.[1] ?? 0, b: n.bg?.[2] ?? 0, a: n.bg?.[3] ?? 0 },
        op: n.op ?? 1,
        hasComplex: Boolean(n.hasComplex),
        hasBgImg: n.hasBgImg !== undefined ? Boolean(n.hasBgImg) : Boolean(n.hasComplex),
      }))
    : null;
  const canvasBase = t.canvasBase || { r: 255, g: 255, b: 255, a: 1 };
  if (chain && chain.length > 0) {
    let complexIdx = -1;
    for (let i = chain.length - 1; i >= 0; i--) {
      if (chain[i].hasBgImg) {
        complexIdx = i;
        break;
      }
    }
    const clamp255 = (v) => Math.max(0, Math.min(255, v));
    const solveChannel = (idx, chKey, medVal) => {
      const evalAt = (val) => {
        const cCopy = chain.map((n, j) => ({
          op: n.op,
          bg: j === idx ? { ...n.bg, [chKey]: val, a: 1 } : { ...n.bg },
        }));
        return compositeIsolatedChain(cCopy, idx === -1 ? { ...canvasBase, [chKey]: val, a: 1 } : canvasBase)[chKey];
      };
      const c0 = evalAt(0);
      const c255 = evalAt(255);
      const slope = (c255 - c0) / 255;
      if (slope <= 1e-4) return { val: medVal, solved: false };
      const val = clamp255((medVal - c0) / slope);
      const residual = Math.abs(c0 + slope * val - medVal);
      return { val, solved: residual <= 3 };
    };
    const resolvedChain = chain.map((n) => ({ bg: { ...n.bg }, op: n.op }));
    let resolvedCanvas = { ...canvasBase };
    let calibrated = false;
    if (complexIdx !== -1) {
      const sr = solveChannel(complexIdx, "r", medianBg[0]);
      const sg = solveChannel(complexIdx, "g", medianBg[1]);
      const sb = solveChannel(complexIdx, "b", medianBg[2]);
      if (sr.solved && sg.solved && sb.solved) {
        resolvedChain[complexIdx].bg = { r: sr.val, g: sg.val, b: sb.val, a: 1 };
        calibrated = true;
      }
    }
    if (!calibrated) {
      const predictedBg = compositeIsolatedChain(chain, canvasBase);
      const maxDiff = Math.max(
        Math.abs(medianBg[0] - predictedBg.r),
        Math.abs(medianBg[1] - predictedBg.g),
        Math.abs(medianBg[2] - predictedBg.b)
      );
      if (maxDiff > 3) {
        const trySolveAt = (idx) => {
          const sr = solveChannel(idx, "r", medianBg[0]);
          const sg = solveChannel(idx, "g", medianBg[1]);
          const sb = solveChannel(idx, "b", medianBg[2]);
          if (!(sr.solved && sg.solved && sb.solved)) return false;
          if (idx === -1) {
            resolvedCanvas = { r: sr.val, g: sg.val, b: sb.val, a: 1 };
          } else {
            resolvedChain[idx].bg = { r: sr.val, g: sg.val, b: sb.val, a: 1 };
          }
          return true;
        };
        let solveIdx = -1;
        for (let i = chain.length - 2; i >= 0; i--) {
          if (chain[i].bg.a >= 0.999 && chain[i].op >= 0.999) {
            solveIdx = i;
            break;
          }
        }
        let solved = trySolveAt(solveIdx);
        if (!solved) {
          for (let i = chain.length - 2; i >= 0 && !solved; i--) {
            if (i === solveIdx) continue;
            if (chain.slice(0, i + 1).every((n) => n.op >= 0.999)) {
              solved = trySolveAt(i);
            }
          }
        }
        if (!solved) {
          const leafIdx = chain.length - 1;
          const leafCanPaintOpaque = chain[leafIdx].bg.a >= 0.999 || chain.every((n) => n.op >= 0.999);
          if (!leafCanPaintOpaque || !trySolveAt(leafIdx)) {
            const effOp = chain[leafIdx].bg.a < 0.999 ? chain.reduce((acc, n) => acc * n.op, 1) : 1;
            const direct = sourceOverRgba(
              { r: rawFg.r, g: rawFg.g, b: rawFg.b, a: rawFg.a * effOp },
              { r: medianBg[0], g: medianBg[1], b: medianBg[2], a: 1 }
            );
            return [Math.round(direct.r), Math.round(direct.g), Math.round(direct.b)];
          }
        }
      }
    }
    const out = compositeIsolatedChain(resolvedChain, resolvedCanvas, (n) => sourceOverRgba(rawFg, n.bg));
    return [Math.round(out.r), Math.round(out.g), Math.round(out.b)];
  }
  const fgAlpha = rawFg.a;
  return fgAlpha < 0.999
    ? [
        Math.round(rawFg.r * fgAlpha + medianBg[0] * (1 - fgAlpha)),
        Math.round(rawFg.g * fgAlpha + medianBg[1] * (1 - fgAlpha)),
        Math.round(rawFg.b * fgAlpha + medianBg[2] * (1 - fgAlpha)),
      ]
    : [Math.round(rawFg.r), Math.round(rawFg.g), Math.round(rawFg.b)];
}

/**
 * Group rendered DOM elements into N-of-1 visual signature buckets
 * (2px quantized height + border-radius + font-size + border-width).
 */
export function clusterSignatures(items) {
  const map = new Map();
  for (const it of items) {
    const h = Math.floor(it.height / 2) * 2;
    const rad = Math.round(it.radius);
    const fs = Math.round(it.fontSize);
    const bw = Math.round(it.borderWidth);
    const sig = `h=${h}px|r=${rad}px|fs=${fs}px|bw=${bw}px`;
    if (!map.has(sig)) map.set(sig, { signature: sig, count: 0, sample: it.label || "" });
    map.get(sig).count += 1;
  }
  const clusters = [...map.values()].sort((a, b) => b.count - a.count);
  return { totalRendered: items.length, distinctSignatures: clusters.length, clusters: clusters.slice(0, 10) };
}

export function summarizeKeyboardAccessibility(controls) {
  const positiveTabindex = controls
    .filter((c) => Number(c.tabindex) > 0)
    .map((c) => ({ tag: c.tag, label: c.label, tabindex: c.tabindex }));
  const unnamedInteractive = controls
    .filter((c) => !c.accessibleName)
    .map((c) => ({ tag: c.tag, role: c.role || c.tag }));
  return {
    tabbableCount: controls.length,
    positiveTabindexCount: positiveTabindex.length,
    positiveTabindexSample: positiveTabindex.slice(0, 8),
    unnamedInteractiveCount: unnamedInteractive.length,
    unnamedSample: unnamedInteractive.slice(0, 8),
  };
}

export function parseTransformScale(styleObj) {
  let sx = 1;
  let sy = 1;
  const tf = String(styleObj?.transform || "").trim();
  if (tf && tf.toLowerCase() !== "none") {
    for (const tok of tf.match(/(?:matrix3d|matrix|scale3d|scaleX|scaleY|scale)\([^)]+\)/gi) || []) {
      const openP = tok.indexOf("(");
      const argStr = openP !== -1 ? tok.slice(openP + 1, -1) : "";
      const rawTokens = argStr.match(/[-+]?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?%?/gi) || [];
      const vals = rawTokens
        .map((rawTok) => (rawTok.endsWith("%") ? parseFloat(rawTok) / 100 : parseFloat(rawTok)))
        .filter(Number.isFinite);
      if (/^matrix3d\(/i.test(tok) && vals.length >= 7) {
        sx *= Math.hypot(vals[0], vals[1], vals[2]);
        sy *= Math.hypot(vals[4], vals[5], vals[6]);
      } else if (/^matrix\(/i.test(tok) && vals.length >= 4) {
        sx *= Math.hypot(vals[0], vals[1]);
        sy *= Math.hypot(vals[2], vals[3]);
      } else if (/^scale3d\(/i.test(tok) && vals.length >= 2) {
        sx *= Math.abs(vals[0]);
        sy *= Math.abs(vals[1]);
      } else if (/^scalex\(/i.test(tok) && vals.length >= 1) {
        sx *= Math.abs(vals[0]);
      } else if (/^scaley\(/i.test(tok) && vals.length >= 1) {
        sy *= Math.abs(vals[0]);
      } else if (/^scale\(/i.test(tok) && vals.length >= 1) {
        sx *= Math.abs(vals[0]);
        sy *= Math.abs(vals.length >= 2 ? vals[1] : vals[0]);
      }
    }
  }
  const sc = String(styleObj?.scale || "").trim();
  if (sc && sc.toLowerCase() !== "none") {
    const parts = sc.split(/\s+/).map((p) => (p.endsWith("%") ? parseFloat(p) / 100 : parseFloat(p))).filter(Number.isFinite);
    if (parts.length === 1) {
      sx *= Math.abs(parts[0]);
      sy *= Math.abs(parts[0]);
    } else if (parts.length >= 2) {
      sx *= Math.abs(parts[0]);
      sy *= Math.abs(parts[1]);
    }
  }
  return { sx: Number.isFinite(sx) ? sx : 1, sy: Number.isFinite(sy) ? sy : 1 };
}

export function computeEffectiveHitArea(rect, beforeStyle, afterStyle, hostStyle = null) {
  const baseW = Number(rect?.width || 0);
  const baseH = Number(rect?.height || 0);
  const hostScale = parseTransformScale(hostStyle);
  const layoutW = hostScale.sx > 0 ? baseW / hostScale.sx : baseW;
  const layoutH = hostScale.sy > 0 ? baseH / hostScale.sy : baseH;
  const candidates = [{ width: baseW, height: baseH }];
  const toPx = (val, refPx) => {
    const s = String(val || "").trim().toLowerCase();
    if (!s || s === "auto" || s === "none") return 0;
    if (s.endsWith("%")) return ((parseFloat(s) || 0) / 100) * Number(refPx || 0);
    if (s.endsWith("px")) return parseFloat(s) || 0;
    return 0;
  };
  const isExplicitSize = (val) => {
    const s = String(val ?? "").trim().toLowerCase();
    return Boolean(s && s !== "auto" && s !== "none");
  };
  const clipsOv = (ov) => {
    const s = String(ov || "").toLowerCase();
    return s === "hidden" || s === "clip" || s === "auto" || s === "scroll";
  };
  const hostIsCb = hostStyle
    ? Boolean(
        (hostStyle.position && String(hostStyle.position).toLowerCase() !== "static") ||
          (hostStyle.transform && hostStyle.transform !== "none") ||
          (hostStyle.translate && hostStyle.translate !== "none") ||
          (hostStyle.scale && hostStyle.scale !== "none") ||
          (hostStyle.rotate && hostStyle.rotate !== "none") ||
          (hostStyle.filter && hostStyle.filter !== "none") ||
          (hostStyle.perspective && hostStyle.perspective !== "none") ||
          (hostStyle.backdropFilter && hostStyle.backdropFilter !== "none") ||
          /\b(?:transform|translate|scale|rotate|filter|perspective)\b/.test(hostStyle.willChange || "") ||
          /\b(?:paint|layout|strict|content)\b/.test(hostStyle.contain || "")
      )
    : true;
  const resolveEdgeExtra = (ps, refPx) => {
    const parseShorthand4 = (rawStr) => {
      const toks = String(rawStr || "").trim().split(/\s+/).filter(Boolean);
      if (toks.length === 0) return [null, null, null, null];
      if (toks.length === 1) return [toks[0], toks[0], toks[0], toks[0]];
      if (toks.length === 2) return [toks[0], toks[1], toks[0], toks[1]];
      if (toks.length === 3) return [toks[0], toks[1], toks[2], toks[1]];
      return [toks[0], toks[1], toks[2], toks[3]];
    };
    const [shPT, shPR, shPB, shPL] = parseShorthand4(ps.padding);
    const padT = Math.max(0, toPx(ps.paddingTop ?? shPT, refPx));
    const padR = Math.max(0, toPx(ps.paddingRight ?? shPR, refPx));
    const padB = Math.max(0, toPx(ps.paddingBottom ?? shPB, refPx));
    const padL = Math.max(0, toPx(ps.paddingLeft ?? shPL, refPx));
    const [shBT, shBR, shBB, shBL] = parseShorthand4(ps.borderWidth);
    const [shBST, shBSR, shBSB, shBSL] = parseShorthand4(ps.borderStyle);
    const borderSide = (wVal, shW, sVal, shS) => {
      const bSt = String(sVal ?? shS ?? "").trim().toLowerCase();
      if (!bSt || bSt === "none" || bSt === "hidden") return 0;
      return Math.max(0, toPx(wVal ?? shW, refPx));
    };
    const bT = borderSide(ps.borderTopWidth, shBT, ps.borderTopStyle, shBST);
    const bR = borderSide(ps.borderRightWidth, shBR, ps.borderRightStyle, shBSR);
    const bB = borderSide(ps.borderBottomWidth, shBB, ps.borderBottomStyle, shBSB);
    const bL = borderSide(ps.borderLeftWidth, shBL, ps.borderLeftStyle, shBSL);
    return { extraW: padL + padR + bL + bR, extraH: padT + padB + bT + bB };
  };
  for (const ps of [beforeStyle, afterStyle]) {
    if (!ps) continue;
    const c = String(ps.content || "");
    if (!c || c === "none" || c === "normal") continue;
    if (String(ps.position || "") !== "absolute") continue;
    if (String(ps.display || "").toLowerCase() === "none" || String(ps.display || "").toLowerCase() === "contents" || String(ps.visibility || "").toLowerCase() === "hidden") continue;
    if (String(ps.pointerEvents || "").toLowerCase() === "none") continue;
    const hasAnyInset =
      (ps.top !== undefined && ps.top !== "auto") ||
      (ps.right !== undefined && ps.right !== "auto") ||
      (ps.bottom !== undefined && ps.bottom !== "auto") ||
      (ps.left !== undefined && ps.left !== "auto");
    if (!hostIsCb && hasAnyInset) continue;
    const psScale = parseTransformScale(ps);
    const hasExplicitW = isExplicitSize(ps.width);
    const hasExplicitH = isExplicitSize(ps.height);
    const refW = hostIsCb ? layoutW : 0;
    const refH = hostIsCb ? layoutH : 0;
    const minW = toPx(ps.minWidth, refW);
    const minH = toPx(ps.minHeight, refH);
    const pw = Math.max(hasExplicitW ? toPx(ps.width, refW) : 0, minW);
    const ph = Math.max(hasExplicitH ? toPx(ps.height, refH) : 0, minH);
    const isContentBox = String(ps.boxSizing || "content-box").toLowerCase() !== "border-box";
    const { extraW, extraH } = resolveEdgeExtra(ps, refW);
    const hasHorizPair =
      ps.left !== undefined && ps.left !== "auto" && ps.right !== undefined && ps.right !== "auto";
    const hasVertPair =
      ps.top !== undefined && ps.top !== "auto" && ps.bottom !== undefined && ps.bottom !== "auto";
    const insetW =
      hostIsCb && !hasExplicitW && hasHorizPair && rect?.width != null
        ? Math.max(0, layoutW - toPx(ps.left, layoutW) - toPx(ps.right, layoutW))
        : 0;
    const insetH =
      hostIsCb && !hasExplicitH && hasVertPair && rect?.height != null
        ? Math.max(0, layoutH - toPx(ps.top, layoutH) - toPx(ps.bottom, layoutH))
        : 0;
    const boxW = hasExplicitW
      ? isContentBox
        ? pw + extraW
        : Math.max(pw, extraW)
      : Math.max(insetW, isContentBox ? minW + extraW : Math.max(minW, extraW), extraW);
    const boxH = hasExplicitH
      ? isContentBox
        ? ph + extraH
        : Math.max(ph, extraH)
      : Math.max(insetH, isContentBox ? minH + extraH : Math.max(minH, extraH), extraH);
    let effW = boxW * psScale.sx * hostScale.sx;
    let effH = boxH * psScale.sy * hostScale.sy;
    if (hostIsCb && hostStyle) {
      const containClips = /\b(?:paint|strict|content)\b/.test(hostStyle.contain || "");
      const ovParts = String(hostStyle.overflow || "").trim().split(/\s+/).filter(Boolean);
      const ovX = hostStyle.overflowX || ovParts[0] || "";
      const ovY = hostStyle.overflowY || ovParts[1] || ovParts[0] || "";
      if (containClips || clipsOv(ovX)) effW = Math.min(effW, baseW);
      if (containClips || clipsOv(ovY)) effH = Math.min(effH, baseH);
    }
    if (effH >= Math.min(baseH, 44) && effW >= Math.min(baseW, 44)) {
      candidates.push({ width: effW, height: effH });
    }
  }
  let best = candidates[0];
  for (const cand of candidates.slice(1)) {
    const candPass = cand.width >= 43.99 && cand.height >= 43.99;
    const bestPass = best.width >= 43.99 && best.height >= 43.99;
    if (candPass !== bestPass) {
      if (candPass) best = cand;
      continue;
    }
    const candMin = Math.min(cand.width, cand.height);
    const bestMin = Math.min(best.width, best.height);
    if (candMin > bestMin + 0.01 || (Math.abs(candMin - bestMin) <= 0.01 && cand.width * cand.height > best.width * best.height)) {
      best = cand;
    }
  }
  return { width: Number(best.width.toFixed(1)), height: Number(best.height.toFixed(1)) };
}

export function evaluateLayoutHealth({
  isMobile = false,
  viewportHeight = 844,
  headerHeight = 0,
  badges = [],
  tables = [],
} = {}) {
  const maxHeaderPx = Math.max(220, Math.round(Number(viewportHeight || 844) * 0.32));
  const headerBloat =
    isMobile && headerHeight > maxHeaderPx
      ? { height: Math.round(headerHeight), viewportHeight: Math.round(viewportHeight), ratioPct: Math.round((headerHeight / Math.max(1, viewportHeight)) * 100) }
      : null;

  const crushedBadges = [];
  for (const b of badges || []) {
    const h = typeof b.contentH === "number" ? Number(b.contentH) : Number(b.h || 0);
    const lh = Number(b.lineHeightPx || 18);
    if (h > 36 && h > lh * 1.7) {
      crushedBadges.push({ tag: b.tag || "span", text: String(b.text || "").slice(0, 32), w: Math.round(b.w || 0), h: Math.round(Number(b.h || h)) });
    }
  }

  const clippedTables = [];
  if (isMobile) {
    for (const t of tables || []) {
      if (t.allowScroll) continue;
      if (Number(t.overflowPx || 0) > 24) {
        clippedTables.push({ headers: String(t.headers || "").slice(0, 48), tableW: Math.round(t.tableW || 0), containerW: Math.round(t.containerW || 0), overflowPx: Math.round(t.overflowPx || 0) });
      }
    }
  }

  return { headerBloat, crushedBadges, clippedTables };
}

export function computeReducedMotionMaxDuration(cs = {}) {
  const parseDurList = (val) =>
    String(val || "0s")
      .split(",")
      .map((raw) => {
        const s = raw.trim().toLowerCase();
        const n = parseFloat(s) || 0;
        return s.endsWith("ms") ? n / 1000 : n;
      });
  const splitList = (val, fallback) => {
    const parts = String(val || "")
      .split(",")
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
    return parts.length > 0 ? parts : [fallback];
  };
  const transDurs = parseDurList(cs.transitionDuration);
  const transProps = splitList(cs.transitionProperty, "all");
  const maxTrans = Math.max(
    0,
    ...transProps.map((prop, idx) => (prop === "none" ? 0 : transDurs[idx % transDurs.length] || 0))
  );
  const animDurs = parseDurList(cs.animationDuration);
  const animNames = splitList(cs.animationName, "none");
  const animStates = splitList(cs.animationPlayState, "running");
  const maxAnim = Math.max(
    0,
    ...animNames.map((name, idx) =>
      name === "none" || animStates[idx % animStates.length] === "paused" ? 0 : animDurs[idx % animDurs.length] || 0
    )
  );
  return Math.max(maxTrans, maxAnim);
}

export function expandRouteTargets(targets, routesCsv) {
  if (routesCsv === undefined || routesCsv === null || routesCsv === "") return targets;
  const rawSegs = String(routesCsv).split(",");
  if (rawSegs.some((s) => !s.trim())) {
    throw new Error("Option '--routes' must contain non-empty comma-separated route paths.");
  }
  const routes = rawSegs.map((s) => s.trim());
  if (!targets.some((t) => /^https?:\/\//i.test(t))) {
    throw new Error("Option '--routes' requires at least one http(s):// URL target.");
  }
  const out = [];
  for (const t of targets) {
    if (/^https?:\/\//i.test(t)) {
      const baseOrigin = new URL(t).origin;
      for (const r of routes) {
        const resolvedUrl = new URL(r, t);
        if (resolvedUrl.origin !== baseOrigin) {
          throw new Error(`Route '${r}' escapes target origin '${baseOrigin}'.`);
        }
        out.push(resolvedUrl.href);
      }
    } else {
      out.push(t);
    }
  }
  return out;
}

export const OVERLAY_SELECTORS = [
  "#onetrust-banner-sdk",
  ".onetrust-pc-dark-filter",
  "#CybotCookiebotDialog",
  ".cc-window",
  "[data-consent-banner]",
  '[aria-label*="cookie" i]',
  '[aria-label*="consent" i]',
  '[data-testid*="cookie" i]',
  '[data-testid*="consent" i]',
  '[class*="consent" i]',
  '[id*="consent" i]',
  '[role="dialog"][aria-label*="privacy" i]',
  '[id*="cookie-banner" i]',
];

const BROAD_OVERLAY_TOKENS_RE = /(?:banner|modal|dialog|popup|overlay|drawer|notice|toast|bar|wall|backdrop|filter|window|sdk)/i;

export function isConsentOverlayElement(meta) {
  if (!meta) return false;
  const tag = String(meta.tagName || "").toUpperCase();
  const role = String(meta.role || "").toLowerCase();
  const pos = String(meta.position || "").toLowerCase();
  const isPositionedOverlay = pos === "fixed" || pos === "sticky" || pos === "absolute";
  const isDialog = role === "dialog" || role === "alertdialog" || tag === "DIALOG";
  if (tag === "HTML" || tag === "BODY") return false;
  if (meta.containsAppShell) return false;
  if (["MAIN", "HEADER", "NAV", "ARTICLE", "SECTION"].includes(tag) && !isDialog && pos !== "fixed" && pos !== "sticky") {
    return false;
  }
  const matchedSpecific = Boolean(meta.matchedSpecific);
  if (matchedSpecific) return true;
  const attrStr = `${meta.id || ""} ${meta.className || ""} ${meta.ariaLabel || ""} ${meta.dataTestId || ""}`;
  return isPositionedOverlay || isDialog || BROAD_OVERLAY_TOKENS_RE.test(attrStr);
}

export function normalizeCdpEndpoint(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^\d+$/.test(s)) {
    const p = Number(s);
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`Invalid CDP port '${s}': expected 1..65535.`);
    return `http://127.0.0.1:${p}`;
  }
  return s;
}

export function buildViewportMatrix(extended = false) {
  const base = [
    { name: "desktop-1440-dark", width: 1440, height: 900, theme: "dark", isMobile: false },
    { name: "desktop-1440-light", width: 1440, height: 900, theme: "light", isMobile: false },
    { name: "zoom-720-dark", width: 720, height: 450, theme: "dark", isMobile: false },
    { name: "mobile-375-dark", width: 375, height: 812, theme: "dark", isMobile: true },
    { name: "mobile-375-light", width: 375, height: 812, theme: "light", isMobile: true },
  ];
  if (!extended) return base;
  return [
    ...base,
    { name: "mobile-320-light", width: 320, height: 640, theme: "light", isMobile: true },
    { name: "wide-1920-light", width: 1920, height: 1080, theme: "light", isMobile: false },
  ];
}

const RTL_LANG_RE = /^(?:ar|he|fa|ur|ps|ckb|yi|ug|sd|dv)(?:-|$)/i;

export function evaluateRtlDiagnostics(snapshot) {
  const htmlDir = String(snapshot?.htmlDir || "").trim().toLowerCase();
  const bodyDir = String(snapshot?.bodyDir || "").trim().toLowerCase();
  const effectiveDir = String(snapshot?.effectiveDir || htmlDir || bodyDir).trim().toLowerCase();
  const htmlLang = String(snapshot?.htmlLang || "").trim();
  const missingDirRtl = Boolean(htmlLang && RTL_LANG_RE.test(htmlLang) && effectiveDir !== "rtl");
  const elements = Array.isArray(snapshot?.elements) ? snapshot.elements : [];
  const hasRtlElements = Boolean(snapshot?.hasEmbeddedRtl) || elements.some((e) => String(e.elDir || "").toLowerCase() === "rtl");
  const applicable = effectiveDir === "rtl" || missingDirRtl || hasRtlElements;
  if (!applicable) {
    return {
      applicable: false,
      htmlDir,
      htmlLang,
      missingDirRtl: false,
      arabicLetterSpacingViolations: 0,
      physicalLeftAlignViolations: 0,
      samples: [],
      passed: true,
    };
  }
  const spacingBad = elements.filter(
    (e) => (e.hasCursiveRtlText !== undefined ? e.hasCursiveRtlText : e.hasRtlScriptText) && Math.abs(Number(e.letterSpacingPx) || 0) > 0.05
  );
  const leftAlignBad = elements.filter(
    (e) =>
      e.hasRtlScriptText &&
      (effectiveDir === "rtl" || String(e.elDir || "").toLowerCase() === "rtl") &&
      String(e.textAlign || "").toLowerCase() === "left"
  );
  const rtlSamples = [
    ...spacingBad.map((s) => ({ ...s, issue: "cursive-letter-spacing" })),
    ...leftAlignBad.map((s) => ({ ...s, issue: "physical-left-align" })),
  ];
  return {
    applicable: true,
    htmlDir: htmlDir || effectiveDir,
    htmlLang,
    missingDirRtl,
    arabicLetterSpacingViolations: spacingBad.length,
    physicalLeftAlignViolations: leftAlignBad.length,
    samples: rtlSamples.slice(0, 8),
    passed: !missingDirRtl && spacingBad.length === 0 && leftAlignBad.length === 0,
  };
}

export function isMobileTargetClipped(rect, viewportWidth, horizontalScrollers = []) {
  const inHorizontalScroller = horizontalScrollers.some(
    (s) => s.left >= -0.5 && s.right <= viewportWidth + 0.5
  );
  if (inHorizontalScroller) return false;
  return rect.right > viewportWidth + 0.5 || rect.left < -0.5;
}

export function splitMaskSelectors(rawMask) {
  if (rawMask === null || rawMask === undefined) return [];
  const s = String(rawMask);
  const parts = [];
  let cur = "";
  let quote = null;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && i + 1 < s.length) {
        cur += s[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      parts.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  parts.push(cur.trim());
  return parts;
}

export const SHADOW_DOM_HELPER_SOURCE = `
const nextShadowOrParent = (el) => {
  if (!el) return null;
  if (el.parentElement) return el.parentElement;
  const rn = typeof el.getRootNode === "function" ? el.getRootNode() : null;
  return rn && typeof ShadowRoot !== "undefined" && rn instanceof ShadowRoot ? rn.host : null;
};
const queryAllDeep = (selector, root = document) => {
  const out = [];
  const seen = new Set();
  const walk = (scope) => {
    if (!scope || typeof scope.querySelectorAll !== "function") return;
    for (const node of scope.querySelectorAll(selector)) {
      if (!seen.has(node)) {
        seen.add(node);
        out.push(node);
      }
    }
    for (const host of scope.querySelectorAll("*")) {
      if (host.shadowRoot) walk(host.shadowRoot);
    }
  };
  walk(root);
  return out;
};
const getDeepActiveElement = (root = document) => {
  let active = root?.activeElement || null;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
};
`;

export function parseArgs(argv) {
  const { values, positionals } = nodeParseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      routes: { type: "string" },
      out: { type: "string" },
      "theme-toggle": { type: "string" },
      actions: { type: "string" },
      "fail-on-unreachable-action": { type: "boolean", default: false },
      axe: { type: "string" },
      "executable-path": { type: "string" },
      "wiring-before": { type: "string" },
      "wiring-after": { type: "string" },
      storybook: { type: "string" },
      "max-stories": { type: "string" },
      concurrency: { type: "string" },
      shard: { type: "string" },
      screenshot: { type: "string" },
      "screenshot-diff": { type: "string" },
      "diff-threshold": { type: "string" },
      brand: { type: "string" },
      mask: { type: "string" },
      browser: { type: "string" },
      lighthouse: { type: "boolean", default: false },
      pins: { type: "boolean", default: false },
      live: { type: "boolean", default: false },
      cdp: { type: "string" },
      target: { type: "string" },
      "extended-viewports": { type: "boolean", default: false },
      "no-hide-overlays": { type: "boolean", default: false },
      "skip-shell-check": { type: "boolean", default: false },
      shell: { type: "boolean", default: false },
      profile: { type: "string", default: DEFAULT_GATE_PROFILE },
      "rule-set": { type: "string" },
      "skip-interactions": { type: "boolean", default: false },
      "no-sandbox": { type: "boolean", default: false },
      "same-origin-only": { type: "boolean", default: false },
      "zero-js": { type: "boolean", default: false },
      "focus-aaa": { type: "boolean", default: false },
      "reflow-400": { type: "boolean", default: false },
      "max-accent-area": { type: "string" },
      "annotate-failures": { type: "boolean", default: false },
      "root-dir": { type: "string" },
      inspect: { type: "boolean", default: false },
      selector: { type: "string" },
      patch: { type: "string" },
      interactive: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      "fail-on": { type: "string", default: "floor" },
      "no-timestamp": { type: "boolean", default: false },
      "self-test": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  const reqVal = (flag) => {
    if (values[flag] === undefined) return null;
    const raw = String(values[flag]);
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("--") || trimmed === "-h") {
      throw new Error(`Option '--${flag}' requires a non-empty value (got '${raw}').`);
    }
    return trimmed;
  };

  let maxStories = 8;
  const rawMaxStories = reqVal("max-stories");
  if (rawMaxStories !== null) {
    if (!/^\d+$/.test(rawMaxStories.trim())) {
      throw new Error(`Invalid --max-stories '${rawMaxStories}'. Expected a positive integer.`);
    }
    maxStories = Number.parseInt(rawMaxStories.trim(), 10);
    if (!Number.isInteger(maxStories) || maxStories < 1) {
      throw new Error(`Invalid --max-stories '${rawMaxStories}'. Expected an integer >= 1.`);
    }
  }

  // C7: pages audited in parallel browser contexts (results merged in input order), and a Storybook shard "i/n".
  let concurrency = 1;
  const rawConcurrency = reqVal("concurrency");
  if (rawConcurrency !== null) {
    if (!/^\d+$/.test(rawConcurrency) || Number.parseInt(rawConcurrency, 10) < 1) {
      throw new Error(`Invalid --concurrency '${rawConcurrency}'. Expected an integer >= 1.`);
    }
    concurrency = Number.parseInt(rawConcurrency, 10);
  }
  let shard = null;
  const rawShard = reqVal("shard");
  if (rawShard !== null) {
    const sm = /^(\d+)\/(\d+)$/.exec(rawShard);
    if (!sm || Number(sm[1]) < 1 || Number(sm[1]) > Number(sm[2])) {
      throw new Error(`Invalid --shard '${rawShard}'. Expected i/n with 1 <= i <= n, e.g. 2/4.`);
    }
    if (values.storybook === undefined) throw new Error("--shard requires --storybook.");
    shard = { index: Number(sm[1]), total: Number(sm[2]) };
  }

  let diffThreshold = 1.0;
  const rawDiffThreshold = reqVal("diff-threshold");
  if (rawDiffThreshold !== null) {
    const trimmed = rawDiffThreshold.trim();
    const parsed = Number(trimmed);
    if (!trimmed || !Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
      throw new Error(`Invalid --diff-threshold '${rawDiffThreshold}'. Expected a number between 0 and 100.`);
    }
    diffThreshold = parsed;
  }

  for (const pos of positionals) {
    if (typeof pos !== "string" || !pos.trim()) {
      throw new Error("Target argument must be a non-empty file path, directory, or URL.");
    }
  }
  const routesVal = reqVal("routes");
  if (routesVal !== null && routesVal.split(",").some((s) => !s.trim())) {
    throw new Error(`Invalid --routes '${routesVal}'. Expected comma-separated non-empty route paths.`);
  }

  const rawBrowser = reqVal("browser");
  const browser = rawBrowser ? rawBrowser.toLowerCase() : "chromium";
  if (browser !== "chromium" && browser !== "firefox" && browser !== "webkit") {
    throw new Error(`Invalid --browser '${rawBrowser}'. Expected 'chromium', 'firefox', or 'webkit'.`);
  }

  let maxAccentArea = 0.1;
  const rawMaxAccentArea = reqVal("max-accent-area");
  if (rawMaxAccentArea !== null) {
    const parsedAccent = Number(rawMaxAccentArea.trim());
    if (!Number.isFinite(parsedAccent) || parsedAccent <= 0 || parsedAccent > 1) {
      throw new Error(`Invalid --max-accent-area '${rawMaxAccentArea}'. Expected a finite number > 0 and <= 1.`);
    }
    maxAccentArea = parsedAccent;
  }

  const maskVal = reqVal("mask");
  if (maskVal !== null) {
    const maskParts = splitMaskSelectors(maskVal);
    if (maskParts.length === 0 || maskParts.some((s) => !s)) {
      throw new Error(`Invalid --mask '${maskVal}'. Expected comma-separated non-empty CSS selectors.`);
    }
  }

  const patchVal = reqVal("patch");
  if (patchVal !== null) {
    parseCssPatchDeclarations(patchVal);
  }

  const out = {
    targets: positionals.map((p) => p.trim()),
    routes: routesVal,
    outFile: reqVal("out"),
    themeToggle: reqVal("theme-toggle"),
    actions: reqVal("actions"),
    failOnUnreachableAction: Boolean(values["fail-on-unreachable-action"]),
    axePath: reqVal("axe"),
    executablePath: reqVal("executable-path") || process.env.CHROME_PATH || null,
    wiringBefore: reqVal("wiring-before"),
    wiringAfter: reqVal("wiring-after"),
    storybook: reqVal("storybook"),
    maxStories,
    screenshot: reqVal("screenshot"),
    screenshotDiff: reqVal("screenshot-diff"),
    diffThreshold,
    brand: reqVal("brand"),
    mask: maskVal,
    browser,
    lighthouse: Boolean(values.lighthouse),
    pins: Boolean(values.pins),
    live: Boolean(values.live),
    cdp: reqVal("cdp"),
    cdpTarget: reqVal("target"),
    extendedViewports: Boolean(values["extended-viewports"]),
    concurrency,
    shard,
    noHideOverlays: Boolean(values["no-hide-overlays"]),
    skipShellCheck: Boolean(values["skip-shell-check"]),
    shell: Boolean(values.shell),
    profile: assertGateProfile(String(values.profile)),
    ruleSet: (() => {
      if (values["rule-set"] !== undefined && !String(values["rule-set"]).trim()) {
        throw new Error("Option '--rule-set' cannot be empty. Expected a version such as 2026.12.");
      }
      return parseRuleSet(values["rule-set"]);
    })(),
    skipInteractions: Boolean(values["skip-interactions"]),
    noSandbox: Boolean(values["no-sandbox"]) || process.env.DSAF_NO_SANDBOX === "1",
    sameOriginOnly: Boolean(values["same-origin-only"]),
    zeroJs: Boolean(values["zero-js"]),
    focusAaa: Boolean(values["focus-aaa"]),
    reflow400: Boolean(values["reflow-400"]),
    maxAccentArea,
    annotateFailures: Boolean(values["annotate-failures"]),
    rootDir: reqVal("root-dir"),
    inspect: Boolean(values.inspect),
    selector: reqVal("selector"),
    patch: patchVal,
    interactive: Boolean(values.interactive),
    json: Boolean(values.json),
    failOn: assertFailOn(values["fail-on"]),
    noTimestamp: Boolean(values["no-timestamp"]),
    selfTest: Boolean(values["self-test"]),
    help: Boolean(values.help),
  };
  if (out.live || out.storybook || out.cdp) out.skipShellCheck = true;
  return out;
}

/**
 * Peer packages (playwright, lighthouse, axe-core) are code that runs as the invoking user, so they may only come
 * from: (1) dsaf's own install / NODE_PATH, (2) the project root of the current directory, (3) the target's project
 * root, and (3) only for the explicit CLI commands. The MCP server sets DSAF_NO_TARGET_PEERS=1 on its child.
 */
function peerDirTrusted(dir) {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (process.platform === "win32") return true;
    // Never a world-writable directory (a shared temp directory) or one owned by another user.
    return !(st.mode & 0o002) && (st.uid === process.getuid() || st.uid === 0);
  } catch {
    return false;
  }
}

function isRealSubpath(parentDir, childPath, allowEqual = false) {
  try {
    const parentReal = (realpathSync.native || realpathSync)(parentDir);
    const childReal = (realpathSync.native || realpathSync)(childPath);
    const ci = process.platform === "darwin" || process.platform === "win32";
    const rel = relative(ci ? parentReal.toLowerCase() : parentReal, ci ? childReal.toLowerCase() : childReal);
    if (!rel) return allowEqual;
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  } catch {
    return false;
  }
}

/** Directories whose node_modules may hold a peer: from the cwd, then each target, up to the first project root. */
export function collectAncestorDirs(targetPaths = []) {
  if (process.env.DSAF_NO_TARGET_PEERS === "1") return [];
  const dirs = [];
  const seen = new Set();
  const pushAncestors = (startDir) => {
    let cur = resolve(startDir);
    while (cur && !seen.has(cur) && peerDirTrusted(cur)) {
      seen.add(cur);
      dirs.push(cur);
      if (existsSync(join(cur, "package.json")) || existsSync(join(cur, ".git"))) break;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  };
  pushAncestors(process.cwd());
  for (const t of targetPaths) {
    if (!t || /^(?:https?|data):/i.test(t)) continue;
    let p = t;
    if (/^file:/i.test(p)) {
      try {
        p = fileURLToPath(new URL(p).href);
      } catch {
        continue;
      }
    }
    const clean = resolve(p.split("?")[0]);
    let start = clean;
    try {
      start = statSync(clean).isDirectory() ? clean : dirname(clean);
    } catch {
      start = dirname(clean);
    }
    pushAncestors(start);
  }
  return dirs;
}

/** Presence check only, no code runs: the directory of `pkg` in `dir`'s node_modules when it really is that package. */
function resolvePeerDir(dir, pkg) {
  const nodeModules = join(dir, "node_modules");
  const pkgDir = join(nodeModules, pkg);
  if (!peerDirTrusted(nodeModules)) return null;
  if (pkg.includes("/") && !peerDirTrusted(dirname(pkgDir))) return null;
  if (!peerDirTrusted(pkgDir)) return null;
  if (!isRealSubpath(nodeModules, pkgDir, false)) return null;
  const pkgJsonPath = join(pkgDir, "package.json");
  try {
    const pkgLst = lstatSync(pkgJsonPath);
    if (pkgLst.isSymbolicLink() || !pkgLst.isFile() || pkgLst.size > 2_000_000) return null;
    if (JSON.parse(readFileSync(pkgJsonPath, "utf8")).name !== pkg) return null;
    try {
      const entry = require.resolve(pkgDir);
      if (!isRealSubpath(pkgDir, entry, true)) return null;
    } catch {}
    return pkgDir;
  } catch {
    return null;
  }
}

/** The one loader for peer packages. Returns { mod } or { mod: null, loadError } (a peer that was found but threw). */
function loadPeer(names, targetPaths, accept) {
  let loadError = null;
  const attempt = (id, found) => {
    try {
      const mod = require(id);
      if (accept(mod)) return mod;
    } catch (err) {
      if (found || err?.code !== "MODULE_NOT_FOUND") loadError ??= `${id}: ${err?.message ?? err}`;
    }
    return null;
  };
  for (const name of names) {
    const mod = attempt(name, false);
    if (mod) return { mod };
  }
  for (const dir of collectAncestorDirs(targetPaths)) {
    for (const name of names) {
      const pkgDir = resolvePeerDir(dir, name);
      if (!pkgDir) continue;
      let entry = null;
      try {
        entry = require.resolve(pkgDir);
      } catch (err) {
        loadError ??= `${pkgDir}: ${err?.message ?? err}`;
        continue;
      }
      if (!isRealSubpath(pkgDir, entry, true)) {
        loadError ??= `${pkgDir}: resolved entrypoint escapes package directory`;
        continue;
      }
      const mod = attempt(pkgDir, true);
      if (mod) return { mod };
    }
  }
  return { mod: null, loadError };
}

function loadPlaywright(targetPaths = []) {
  const { mod, loadError } = loadPeer(["playwright", "@playwright/test"], targetPaths, (m) => m?.chromium);
  if (mod) return mod;
  if (loadError) throw new Error(`Playwright was found but failed to load (${loadError}).`);
  throw new Error("Playwright not found. Install playwright in your target project or set NODE_PATH to its node_modules.");
}

function discoverChromeFallbackPaths() {
  const paths = [];
  const cacheDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "ms-playwright") : null,
    join(homedir(), "Library/Caches/ms-playwright"),
    join(homedir(), ".cache/ms-playwright"),
  ].filter(Boolean);
  for (const dir of cacheDirs) {
    if (!existsSync(dir)) continue;
    try {
      const entries = readdirSync(dir)
        .filter((e) => /^chromium_headless_shell-\d+|^chromium-\d+/.test(e))
        .sort((a, b) => Number(b.match(/(\d+)$/)?.[1] || 0) - Number(a.match(/(\d+)$/)?.[1] || 0));
      for (const e of entries) {
        for (const sub of [
          "chrome-headless-shell-mac-arm64/chrome-headless-shell",
          "chrome-headless-shell-mac-x64/chrome-headless-shell",
          "chrome-headless-shell-linux/chrome-headless-shell",
          "chrome-headless-shell-win64/chrome-headless-shell.exe",
          "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
          "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
          "chrome-linux/chrome",
          "chrome-win/chrome.exe",
        ]) {
          const full = join(dir, e, sub);
          if (existsSync(full)) paths.push(full);
        }
      }
    } catch {}
  }
  for (const p of [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]) {
    if (existsSync(p)) paths.push(p);
  }
  return paths;
}

// Chromium runs inside its OS sandbox unless --no-sandbox / DSAF_NO_SANDBOX=1 is given (containers and CI that run
// as root, where Chromium cannot start sandboxed). Firefox and WebKit have no such switch.
export function chromiumLaunchOptions(noSandbox = false, extra = {}) {
  return { headless: true, chromiumSandbox: !noSandbox, ...extra };
}

export function withSandboxHint(err, noSandbox = false) {
  if (!noSandbox && err && /no usable sandbox|--no-sandbox|suid sandbox|failed to move to new namespace/i.test(String(err.message || ""))) {
    err.message +=
      "\nChromium could not start with its sandbox. If this is a container or CI job that runs as root, or a host that forbids unprivileged user namespaces, pass --no-sandbox or set DSAF_NO_SANDBOX=1.";
  }
  return err;
}

async function launchChromium(chromium, explicitPath, noSandbox = false) {
  const opts = (extra) => chromiumLaunchOptions(noSandbox, extra);
  try {
    if (explicitPath) return await chromium.launch(opts({ executablePath: explicitPath }));
    return await chromium.launch(opts());
  } catch (primaryErr) {
    if (!explicitPath) {
      try {
        return await chromium.launch(opts({ channel: "chrome" }));
      } catch {}
      for (const p of discoverChromeFallbackPaths()) {
        try {
          return await chromium.launch(opts({ executablePath: p }));
        } catch {}
      }
    }
    throw withSandboxHint(primaryErr, noSandbox);
  }
}

export function discoverWebkitFallbackPaths() {
  const paths = [];
  const cacheDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "ms-playwright") : null,
    join(homedir(), "Library/Caches/ms-playwright"),
    join(homedir(), ".cache/ms-playwright"),
  ].filter(Boolean);
  for (const dir of cacheDirs) {
    if (!existsSync(dir)) continue;
    try {
      const entries = readdirSync(dir)
        .filter((e) => /^webkit-\d+/.test(e))
        .sort((a, b) => Number(b.match(/(\d+)$/)?.[1] || 0) - Number(a.match(/(\d+)$/)?.[1] || 0));
      for (const e of entries) {
        for (const sub of [
          "pw_run.sh",
          "MiniBrowser.app/Contents/MacOS/MiniBrowser",
          "minibrowser-gtk/MiniBrowser",
          "minibrowser-wpe/MiniBrowser",
          "Playwright.exe",
        ]) {
          const full = join(dir, e, sub);
          if (existsSync(full)) paths.push(full);
        }
      }
    } catch {}
  }
  return paths;
}

async function launchBrowser(pw, browserName = "chromium", explicitPath = null, noSandbox = false) {
  if (browserName === "firefox") {
    if (!pw?.firefox) {
      throw new Error("Playwright Firefox engine is unavailable in the installed playwright package.");
    }
    return explicitPath
      ? pw.firefox.launch({ headless: true, executablePath: explicitPath })
      : pw.firefox.launch({ headless: true });
  }
  if (browserName === "webkit") {
    if (!pw?.webkit) {
      throw new Error("Playwright WebKit engine is unavailable in the installed playwright package.");
    }
    if (explicitPath) return pw.webkit.launch({ headless: true, executablePath: explicitPath });
    try {
      return await pw.webkit.launch({ headless: true });
    } catch (primaryErr) {
      for (const p of discoverWebkitFallbackPaths()) {
        try {
          return await pw.webkit.launch({ headless: true, executablePath: p });
        } catch {}
      }
      throw primaryErr;
    }
  }
  return launchChromium(pw.chromium, explicitPath, noSandbox);
}

function canonClosestExisting(absPath) {
  let cur = resolve(absPath);
  const tail = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  let baseReal;
  try {
    baseReal = (realpathSync.native || realpathSync)(cur);
  } catch {
    baseReal = cur;
  }
  return tail.length > 0 ? join(baseReal, ...tail) : baseReal;
}

function isLoopbackHostName(rawHost) {
  const s = String(rawHost || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "").replace(/%.*/, "");
  return s === "localhost" || s.endsWith(".localhost") || s === "127.0.0.1" || s === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(s);
}

function isDisallowedIpv4Runtime(a, b, c, d, blockLoopback = false) {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (blockLoopback && a === 127) return true;
  if (a === 0 || a === 10 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)) return true;
  if ((a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return true;
  if ((a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99)) return true;
  if ((a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) || a >= 224) return true;
  return false;
}

export function isDisallowedPrivateHost(rawHost, { blockLoopback = false } = {}) {
  const host = String(rawHost || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "").replace(/%.*/, "");
  if (!host || host === "metadata" || host === "metadata.google.internal" || host === "metadata.goog" || host === "instance-data") return true;
  if (blockLoopback && (host === "localhost" || host.endsWith(".localhost"))) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const [a, b, c, d] = host.split(".").map(Number);
    return isDisallowedIpv4Runtime(a, b, c, d, blockLoopback);
  }
  if (!host.includes(":")) return false;
  let ipv6 = host;
  const lastColon = host.lastIndexOf(":");
  const tail = host.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(tail)) return true;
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
    return blockLoopback;
  }
  if (words.every((w) => w === 0)) return true;
  if ((words[0] & 0xffc0) === 0xfe80 || (words[0] & 0xffc0) === 0xfec0 || (words[0] & 0xfe00) === 0xfc00 || (words[0] & 0xff00) === 0xff00) {
    return true;
  }
  if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) return true; // Discard-Only 100::/64
  if (words[0] === 0x2001 && (words[1] === 0 || words[1] === 0x0db8 || (words[1] & 0xfff0) === 0x0010 || (words[1] & 0xfff0) === 0x0020)) {
    return true; // Teredo (2001::/32), Docs (2001:db8::/32), ORCHID/ORCHIDv2
  }
  const ip4 = [words[6] >> 8, words[6] & 0xff, words[7] >> 8, words[7] & 0xff];
  if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0xffff) {
    return isDisallowedIpv4Runtime(...ip4, blockLoopback);
  }
  if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) return true;
  if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0xffff && words[5] === 0) {
    return isDisallowedIpv4Runtime(...ip4, blockLoopback);
  }
  if (words[0] === 0x0064 && words[1] === 0xff9b) {
    return words[2] !== 0 || words[3] !== 0 || words[4] !== 0 || words[5] !== 0 || isDisallowedIpv4Runtime(...ip4, blockLoopback);
  }
  if (words[0] === 0x2002) return isDisallowedIpv4Runtime(words[1] >> 8, words[1] & 0xff, words[2] >> 8, words[2] & 0xff, blockLoopback);
  return false;
}

async function resolveHostDisallowed(rawHost, { blockLoopback = false } = {}) {
  if (isDisallowedPrivateHost(rawHost, { blockLoopback })) return true;
  const h = String(rawHost || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "").replace(/%.*/, "");
  if (!h || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h.includes(":")) return false;
  const addrs = await dnsLookup(h, { all: true }).catch(() => null);
  if (!Array.isArray(addrs) || addrs.length === 0) return false;
  const effectiveBlockLoopback = blockLoopback || !(h === "localhost" || h.endsWith(".localhost"));
  return addrs.some((rec) => isDisallowedPrivateHost(rec.address, { blockLoopback: effectiveBlockLoopback }));
}

async function resolvePinnedAddresses(rawHost, { blockLoopback = false } = {}) {
  if (isDisallowedPrivateHost(rawHost, { blockLoopback })) return { blocked: true, addresses: [] };
  const h = String(rawHost || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "").replace(/%.*/, "");
  if (!h) return { blocked: true, addresses: [] };
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return { blocked: false, addresses: [{ address: h, family: 4 }] };
  if (h.includes(":")) return { blocked: false, addresses: [{ address: h, family: 6 }] };
  const addrs = await dnsLookup(h, { all: true }).catch(() => null);
  const isLocalName = h === "localhost" || h.endsWith(".localhost");
  if (!Array.isArray(addrs) || addrs.length === 0) {
    if (!blockLoopback && isLocalName) return { blocked: false, addresses: [{ address: "127.0.0.1", family: 4 }] };
    return { blocked: false, addresses: [] };
  }
  const effectiveBlockLoopback = blockLoopback || !isLocalName;
  if (addrs.some((rec) => isDisallowedPrivateHost(rec.address, { blockLoopback: effectiveBlockLoopback }))) {
    return { blocked: true, addresses: [] };
  }
  return { blocked: false, addresses: addrs.map((r) => ({ address: r.address, family: r.family })) };
}

function fetchPinnedHttp(
  urlObj,
  {
    method = "GET",
    headers = {},
    body = null,
    addresses = [],
    timeoutMs = 15_000,
    maxBytes = 25 * 1024 * 1024,
    blockLoopback = true,
  } = {}
) {
  return new Promise((resolveReq, rejectReq) => {
    if (!Array.isArray(addresses) || addresses.length === 0) {
      return rejectReq(new Error(`DNS resolution returned no addresses for '${urlObj.hostname}'`));
    }
    const cleanHost = String(urlObj.hostname || "").replace(/^\[|\]$/g, "");
    const isHttps = urlObj.protocol === "https:";
    const mod = isHttps ? https : http;
    const isIpLiteral = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(cleanHost) || cleanHost.includes(":");
    const outHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
      const lk = String(k).toLowerCase();
      if (
        lk === "host" ||
        lk === "connection" ||
        lk === "accept-encoding" ||
        lk === "content-length" ||
        lk === "transfer-encoding" ||
        lk === "keep-alive" ||
        lk === "proxy-connection" ||
        lk.startsWith(":")
      ) {
        continue;
      }
      if (v !== undefined && v !== null) outHeaders[lk] = Array.isArray(v) ? v.join(", ") : String(v);
    }
    outHeaders.host = urlObj.host;
    outHeaders["accept-encoding"] = "identity";
    const bodyBuf = body ? (Buffer.isBuffer(body) ? body : Buffer.from(body)) : null;
    if (bodyBuf && bodyBuf.length > 0) {
      outHeaders["content-length"] = String(bodyBuf.length);
    }
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      rejectReq(err);
    };
    const req = mod.request(
      {
        host: cleanHost,
        port: urlObj.port ? Number(urlObj.port) : isHttps ? 443 : 80,
        path: `${urlObj.pathname}${urlObj.search}`,
        method,
        headers: outHeaders,
        agent: false,
        ...(isHttps && !isIpLiteral ? { servername: cleanHost } : {}),
        lookup(_host, opts, cb) {
          if (typeof opts === "function") {
            cb = opts;
            opts = {};
          }
          const filtered = opts?.family ? addresses.filter((a) => a.family === opts.family) : addresses;
          const picked = filtered.length > 0 ? filtered : addresses;
          if (opts && opts.all) return cb(null, picked.map((a) => ({ address: a.address, family: a.family })));
          return cb(null, picked[0].address, picked[0].family);
        },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let exceededLimit = false;
        res.on("data", (chunk) => {
          if (exceededLimit || settled) return;
          total += chunk.length;
          if (total > maxBytes) {
            exceededLimit = true;
            const limitErr = new Error(`Response exceeded ${maxBytes} bytes limit`);
            fail(limitErr);
            req.destroy(limitErr);
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled || exceededLimit) return;
          settled = true;
          const flatHeaders = {};
          for (const [k, v] of Object.entries(res.headers || {})) {
            const lk = String(k).toLowerCase();
            if (lk === "transfer-encoding" || lk === "connection" || lk === "keep-alive" || lk === "proxy-connection" || lk === "content-length") {
              continue;
            }
            if (v !== undefined && v !== null) flatHeaders[lk] = Array.isArray(v) ? v.join(", ") : String(v);
          }
          resolveReq({
            status: res.statusCode || 200,
            headers: flatHeaders,
            body: Buffer.concat(chunks),
            location: typeof res.headers?.location === "string" ? res.headers.location : Array.isArray(res.headers?.location) ? res.headers.location[0] || "" : "",
          });
        });
        res.on("error", fail);
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on("socket", (sock) => {
      const checkAddr = () => {
        if (sock.remoteAddress && isDisallowedPrivateHost(sock.remoteAddress, { blockLoopback })) {
          req.destroy(new Error(`Blocked private server IP (${sock.remoteAddress})`));
        }
      };
      if (sock.remoteAddress) checkAddr();
      else sock.once("connect", checkAddr);
    });
    req.on("error", fail);
    if (bodyBuf && bodyBuf.length > 0) req.write(bodyBuf);
    req.end();
  });
}

// Navigation policy for audited pages: the reason the top-level frame may not go from `base` to `next`, or null.
// http(s) stays http(s) (any origin unless sameOriginOnly); a file: page stays inside its resolved starting directory tree.
export function navBlockReason(base, next, sameOriginOnly = false) {
  const cls = (u) => (u.protocol === "http:" || u.protocol === "https:" ? "http(s):" : u.protocol);
  let b;
  try {
    b = new URL(base);
  } catch {
    return null;
  }
  if (b.protocol === "data:" && cls(b) !== "data:") return null;
  let n;
  try {
    n = new URL(next);
  } catch {
    return "unparseable URL";
  }
  if (n.protocol === "about:" || n.protocol === "chrome-error:") return null; // empty / browser error documents
  if (!["http(s):", "file:", "data:"].includes(cls(b))) {
    return `disallowed base scheme '${cls(b)}' may not navigate to ${cls(n)}`;
  }
  if (cls(n) !== cls(b)) return `${cls(b)} page may not navigate to ${cls(n)}`;
  if (b.protocol === "file:") {
    if (n.host !== b.host) return "file outside the starting directory";
    try {
      const baseDirReal = canonClosestExisting(fileURLToPath(new URL(".", b)));
      const nextReal = canonClosestExisting(fileURLToPath(n));
      const ci = process.platform === "darwin" || process.platform === "win32";
      const rel = relative(ci ? baseDirReal.toLowerCase() : baseDirReal, ci ? nextReal.toLowerCase() : nextReal);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        return "file outside the starting directory";
      }
    } catch {
      return "file outside the starting directory";
    }
  }
  if (sameOriginOnly && cls(b) === "http(s):" && n.origin !== b.origin) return "--same-origin-only: leaves the starting origin";
  return null;
}

export const NAV_POLICY_NOTE = "dsaf navigation policy: ";

// Enforces navBlockReason on `page`: disallowed top-level navigations are cancelled, and (outside --cdp) popups the
// audit did not open are closed. Each event is pushed once to `notes`. arm() is called after the initial navigation:
// from then on the landed URL is the base, so server redirects during the first load (login/SSO) are not blocked.
// With --cdp only the audited tab's navigations are cancelled; nothing is closed or blanked in the user's browser.
async function installNavPolicy(page, startUrl, { cdp = false, sameOriginOnly = false, blockPrivateHosts = process.env.DSAF_BLOCK_PRIVATE_HOSTS === "1", notes = [] } = {}) {
  let base = startUrl;
  let armed = false;
  let disposed = false;
  let cdpDisallowed = false;
  let blockedInitial = false;
  const baseHost = (() => {
    try {
      return new URL(startUrl).hostname;
    } catch {
      return "";
    }
  })();
  const baseIsLoopback = isLoopbackHostName(baseHost);
  const privateReasonFor = (urlStr) => {
    if (!blockPrivateHosts || !/^(?:https?|wss?):/i.test(urlStr)) return null;
    try {
      const u = new URL(urlStr);
      if (isDisallowedPrivateHost(u.hostname, { blockLoopback: !baseIsLoopback })) {
        return `disallowed private host '${u.hostname}'`;
      }
    } catch {}
    return null;
  };
  const privateReasonForAsync = async (urlStr) => {
    if (!blockPrivateHosts || !/^(?:https?|wss?):/i.test(urlStr)) return null;
    try {
      const u = new URL(urlStr);
      if (await resolveHostDisallowed(u.hostname, { blockLoopback: !baseIsLoopback })) {
        return `disallowed private host '${u.hostname}'`;
      }
    } catch {
      return "unparseable URL";
    }
    return null;
  };
  const sameOriginViolation = (urlStr) => {
    if (!sameOriginOnly || !/^(?:https?|wss?):/i.test(urlStr)) return null;
    let b;
    let u;
    try {
      b = new URL(base);
      u = new URL(urlStr);
    } catch {
      return "unparseable URL";
    }
    if (b.protocol !== "http:" && b.protocol !== "https:") {
      return "--same-origin-only: leaves the starting scheme";
    }
    if (u.protocol === "http:" || u.protocol === "https:") {
      return u.origin !== b.origin ? "--same-origin-only: leaves the starting origin" : null;
    }
    if (u.protocol === "ws:" || u.protocol === "wss:") {
      return u.host !== b.host || (b.protocol === "https:" && u.protocol === "ws:")
        ? "--same-origin-only: WebSocket leaves the starting origin"
        : null;
    }
    return null;
  };
  const note = (what, url) => {
    const msg = `${NAV_POLICY_NOTE}${what}: ${String(url).slice(0, 300)}`;
    if (!notes.includes(msg)) notes.push(msg);
  };
  const blockInitialOrNav = (route, isNav, isTop, label, targetUrl) => {
    note(label, targetUrl);
    if (!isNav) return route.abort("blockedbyclient").catch(() => {});
    if (!armed && isTop) {
      blockedInitial = true;
      return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Blocked</title><body></body>" }).catch(() => {});
    }
    return route.fulfill({ status: 204, body: "" }).catch(() => {});
  };
  const routeTarget = !cdp && typeof page.context === "function" && page.context() ? page.context() : page;
  const onRoute = async (route) => {
    if (disposed) return route.fallback().catch(() => {});
    const req = route.request();
    if (!cdp) {
      if (typeof req.serviceWorker === "function" && req.serviceWorker()) {
        note("blocked service worker request", req.url());
        return route.abort("blockedbyclient").catch(() => {});
      }
      let reqPage = null;
      let framePending = false;
      try {
        reqPage = req.frame()?.page?.() || null;
      } catch (err) {
        if (req.isNavigationRequest() || /before the frame is created/i.test(err?.message || "")) {
          framePending = true;
        }
      }
      if (framePending || (reqPage && reqPage !== page)) {
        note("blocked popup request", req.url());
        return route.abort("blockedbyclient").catch(() => {});
      }
    }
    const isNav = req.isNavigationRequest();
    let top = true;
    try {
      top = req.frame().parentFrame() === null;
    } catch {}
    if (blockPrivateHosts && /^https?:/i.test(req.url())) {
      const MAX_HOPS = 5;
      let curUrl;
      try {
        curUrl = new URL(req.url());
      } catch {
        return blockInitialOrNav(route, isNav, top, "blocked invalid URL", req.url());
      }
      let curMethod = req.method();
      let curHeaders = await req.allHeaders().catch(() => req.headers());
      let curBody = curMethod !== "GET" && curMethod !== "HEAD" ? req.postDataBuffer() : null;
      for (let hop = 0; hop <= MAX_HOPS; hop++) {
        if (curUrl.protocol !== "http:" && curUrl.protocol !== "https:") {
          return blockInitialOrNav(route, isNav, top, `blocked disallowed scheme '${curUrl.protocol}'`, curUrl.href);
        }
        const navWhy = isNav ? navBlockReason(base, curUrl.href, sameOriginOnly) : sameOriginViolation(curUrl.href);
        if (navWhy) {
          return blockInitialOrNav(route, isNav, top, `blocked ${isNav ? (top ? "navigation" : "subframe navigation") : "request"} (${navWhy})`, curUrl.href);
        }
        const pinned = await resolvePinnedAddresses(curUrl.hostname, { blockLoopback: !baseIsLoopback });
        if (pinned.blocked) {
          return blockInitialOrNav(route, isNav, top, `blocked private ${top && isNav ? "navigation" : "request"} (${curUrl.hostname})`, curUrl.href);
        }
        if (pinned.addresses.length === 0) {
          return route.abort("namenotresolved").catch(() => {});
        }
        let resp;
        try {
          resp = await fetchPinnedHttp(curUrl, {
            method: curMethod,
            headers: curHeaders,
            body: curBody,
            addresses: pinned.addresses,
            blockLoopback: !baseIsLoopback,
          });
        } catch {
          return route.abort("failed").catch(() => {});
        }
        const status = resp.status;
        const loc = status >= 300 && status < 400 ? resp.location : "";
        if (loc && (status === 301 || status === 302 || status === 303 || status === 307 || status === 308)) {
          if (hop >= MAX_HOPS) {
            return blockInitialOrNav(route, isNav, top, `blocked redirect loop (> ${MAX_HOPS} hops)`, curUrl.href);
          }
          let nextUrl;
          try {
            nextUrl = new URL(loc, curUrl.href);
          } catch {
            return blockInitialOrNav(route, isNav, top, "blocked invalid redirect Location", loc);
          }
          if (nextUrl.origin !== curUrl.origin && curHeaders) {
            const stripped = { ...curHeaders };
            for (const k of Object.keys(stripped)) {
              const lk = k.toLowerCase();
              if (lk === "authorization" || lk === "cookie" || lk === "proxy-authorization") delete stripped[k];
            }
            curHeaders = stripped;
          }
          if (status === 301 || status === 302 || status === 303) {
            curMethod = "GET";
            curBody = null;
            if (curHeaders) {
              const noCt = { ...curHeaders };
              for (const k of Object.keys(noCt)) {
                if (k.toLowerCase() === "content-type") delete noCt[k];
              }
              curHeaders = noCt;
            }
          }
          curUrl = nextUrl;
          continue;
        }
        const fulfillOpts = {
          status: resp.status,
          headers: resp.headers,
          ...(resp.status === 204 || resp.status === 304 ? {} : { body: resp.body }),
        };
        return route.fulfill(fulfillOpts).catch(() => {});
      }
      return route.abort("blockedbyclient").catch(() => {});
    }
    if (!isNav) return route.fallback().catch(() => {});
    const why = navBlockReason(base, req.url(), sameOriginOnly);
    if (!why) return route.fallback().catch(() => {});
    return blockInitialOrNav(route, true, top, `blocked ${top ? "navigation" : "subframe navigation"} (${why})`, req.url());
  };
  const onResponse = blockPrivateHosts && !cdp
    ? async (resp) => {
        if (disposed) return;
        try {
          const sa = await resp.serverAddr();
          if (sa?.ipAddress && isDisallowedPrivateHost(sa.ipAddress, { blockLoopback: !baseIsLoopback })) {
            blockedInitial = true;
            note(`blocked private server IP (${sa.ipAddress})`, resp.url());
            if (!disposed) await page.goto("about:blank").catch(() => {});
          }
        } catch {}
      }
    : null;
  const wsAttached = blockPrivateHosts && typeof routeTarget.routeWebSocket === "function";
  const onWs = wsAttached
    ? async (ws) => {
        if (disposed) return ws.close({ code: 1001, reason: "disposed" }).catch(() => {});
        if (!cdp) {
          let wsPage = null;
          try {
            wsPage = typeof ws.page === "function" ? ws.page() : null;
          } catch {}
          if (wsPage && wsPage !== page) {
            note("blocked popup WebSocket", ws.url());
            return ws.close({ code: 1008, reason: "popup blocked" }).catch(() => {});
          }
        }
        const uStr = ws.url();
        const origWhy = sameOriginViolation(uStr);
        if (origWhy) {
          note(`blocked WebSocket (${origWhy})`, uStr);
          return ws.close({ code: 1008, reason: "origin policy" }).catch(() => {});
        }
        let wu;
        try {
          wu = new URL(uStr);
        } catch {
          return ws.close({ code: 1008, reason: "invalid url" }).catch(() => {});
        }
        if (await resolveHostDisallowed(wu.hostname, { blockLoopback: !baseIsLoopback })) {
          note(`blocked private WebSocket (${wu.hostname})`, uStr);
          return ws.close({ code: 1008, reason: "private host" }).catch(() => {});
        }
        const cleanWsHost = wu.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
        const isWsIp = isIP(cleanWsHost) !== 0;
        const isWsLocalhost = cleanWsHost === "localhost";
        if (!isWsIp && !(baseIsLoopback && isWsLocalhost)) {
          note(`blocked unpinned WebSocket (${wu.hostname})`, uStr);
          return ws.close({ code: 1008, reason: "unpinned host" }).catch(() => {});
        }
        try {
          const srv = ws.connectToServer();
          ws.onMessage((msg) => { try { srv.send(msg); } catch {} });
          srv.onMessage((msg) => { try { ws.send(msg); } catch {} });
          ws.onClose((code, reason) => { try { srv.close({ code, reason }); } catch {} });
          srv.onClose((code, reason) => { try { ws.close({ code, reason }); } catch {} });
        } catch {
          try { ws.close({ code: 1011, reason: "upstream failed" }); } catch {}
        }
      }
    : null;
  if (onWs) {
    await routeTarget.routeWebSocket("**/*", onWs);
  }
  // Redirect hops and data:/blob: navigations never reach the route handler, so the committed URL is checked too.
  const applyCommittedViolation = (frame, isTop, why) => {
    if (!why || disposed) return;
    if (!armed) blockedInitial = true;
    note(
      isTop ? `page left the audited location (${why})${cdp ? "" : "; tab blanked"}` : `blocked subframe navigation (${why})${cdp ? "" : "; frame blanked"}`,
      frame.url()
    );
    if (cdp) cdpDisallowed = true;
    else (isTop ? page : frame).goto("about:blank").catch(() => {});
  };
  const onNavigated = (frame) => {
    let isTop = true;
    try {
      isTop = frame.parentFrame() === null;
    } catch {}
    const u = frame.url();
    const syncWhy = navBlockReason(base, u, sameOriginOnly) || privateReasonFor(u);
    if (syncWhy) return applyCommittedViolation(frame, isTop, syncWhy);
    if (blockPrivateHosts) {
      void privateReasonForAsync(u).then((asyncWhy) => applyCommittedViolation(frame, isTop, asyncWhy));
    }
  };
  const onPopup = (p) => {
    if (p === page) return;
    note("closed popup", p.url() || "about:blank");
    p.close().catch(() => {});
  };
  await routeTarget.route("**/*", onRoute);
  if (onResponse) page.on("response", onResponse);
  page.on("framenavigated", onNavigated);
  if (!cdp) routeTarget.on("page", onPopup);
  return {
    async arm() {
      const landed = page.url();
      const badInitial =
        landed && !landed.startsWith("about:")
          ? navBlockReason(base, landed, sameOriginOnly) || (await privateReasonForAsync(landed))
          : null;
      if (badInitial) {
        blockedInitial = true;
        note(`page left the audited location (${badInitial})${cdp ? "" : "; tab blanked"}`, landed);
        if (cdp) cdpDisallowed = true;
        else await page.goto("about:blank").catch(() => {});
      } else if (!armed && landed && !landed.startsWith("about:") && !sameOriginOnly) {
        base = landed;
      }
      armed = true;
    },
    hasCdpViolation: () => cdpDisallowed,
    hasBlockedInitial: () => blockedInitial,
    async dispose() {
      disposed = true;
      if (!cdp) routeTarget.off("page", onPopup);
      page.off("framenavigated", onNavigated);
      if (onResponse) page.off("response", onResponse);
      if (onWs && typeof routeTarget.unrouteWebSocket === "function") {
        await routeTarget.unrouteWebSocket("**/*", onWs).catch(() => {});
      }
      await routeTarget.unroute("**/*", onRoute).catch(() => {});
    },
  };
}

/**
 * Freezes CSS animations, transitions, and caret blinking, awaits document.fonts.ready,
 * and overlays `--mask` selectors before screenshot capture/diff.
 */
export async function applyScreenshotStabilization(page, maskSelectors = null) {
  const selectors = Array.isArray(maskSelectors) ? maskSelectors : splitMaskSelectors(maskSelectors).filter(Boolean);
  return page.evaluate(async (selList) => {
    const STYLE_ID = "dsaf-screenshot-stabilize";
    if (!document.getElementById(STYLE_ID)) {
      const st = document.createElement("style");
      st.id = STYLE_ID;
      st.textContent =
        "*, *::before, *::after { animation-duration: 0s !important; animation-delay: 0s !important; animation-iteration-count: 1 !important; transition-duration: 0s !important; transition-delay: 0s !important; caret-color: transparent !important; scroll-behavior: auto !important; }";
      (document.head || document.documentElement).appendChild(st);
    }
    try {
      if (document.fonts && document.fonts.ready) {
        await Promise.race([document.fonts.ready.catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
      }
    } catch {}
    let maskedCount = 0;
    document.querySelectorAll('[data-dsaf-mask-overlay="1"]').forEach((n) => n.remove());
    if (Array.isArray(selList) && selList.length > 0) {
      const seen = new Set();
      for (const sel of selList) {
        let nodes = [];
        try {
          nodes = Array.from(document.querySelectorAll(sel));
        } catch {
          nodes = [];
        }
        for (const el of nodes) {
          if (seen.has(el)) continue;
          seen.add(el);
          const cs = getComputedStyle(el);
          if (cs.display === "none" || cs.visibility === "hidden") continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const overlay = document.createElement("div");
          overlay.setAttribute("data-dsaf-mask-overlay", "1");
          overlay.setAttribute("aria-hidden", "true");
          overlay.style.cssText = [
            "position:fixed",
            `left:${Math.floor(r.left)}px`,
            `top:${Math.floor(r.top)}px`,
            `width:${Math.ceil(r.width)}px`,
            `height:${Math.ceil(r.height)}px`,
            "background:#cbd5e1",
            "pointer-events:none",
            "z-index:2147483646",
            "border-radius:2px",
          ].join(";");
          (document.body || document.documentElement).appendChild(overlay);
          maskedCount++;
        }
      }
    }
    void document.documentElement.offsetHeight;
    return { stabilized: true, maskedCount };
  }, selectors);
}

/**
 * Removes temporary screenshot stabilization styles and `--mask` overlays cleanly.
 */
export async function restoreScreenshotStabilization(page) {
  await page
    .evaluate(() => {
      document.querySelectorAll('[data-dsaf-mask-overlay="1"]').forEach((n) => n.remove());
      const st = document.getElementById("dsaf-screenshot-stabilize");
      if (st) st.remove();
      void document.documentElement.offsetHeight;
    })
    .catch(() => {});
}

/**
 * Captures a stabilized screenshot (freezing animations/transitions/caret, awaiting fonts,
 * applying `--mask` overlays) and restores page state in `finally`.
 */
export async function captureStabilizedScreenshot(page, opts = {}) {
  await applyScreenshotStabilization(page, opts.mask || null);
  try {
    const shotOpts = { fullPage: Boolean(opts.fullPage) };
    if (opts.path) shotOpts.path = opts.path;
    return await page.screenshot(shotOpts);
  } finally {
    await restoreScreenshotStabilization(page);
  }
}

export function findAxe(explicitPath, targetPaths = []) {
  if (explicitPath) {
    const absExplicit = resolve(explicitPath);
    if (!existsSync(absExplicit) || !statSync(absExplicit).isFile()) {
      throw new Error(`Explicit --axe path not found or not a file: ${explicitPath}`);
    }
    return absExplicit;
  }
  try {
    return require.resolve("axe-core/axe.min.js");
  } catch {}
  for (const dir of collectAncestorDirs(targetPaths)) {
    const pkgDir = resolvePeerDir(dir, "axe-core");
    for (const p of pkgDir ? [join(pkgDir, "axe.min.js"), join(pkgDir, "axe.js")] : []) {
      try {
        const st = lstatSync(p);
        if (!st.isSymbolicLink() && st.isFile() && isRealSubpath(pkgDir, p, false)) return p;
      } catch {}
    }
  }
  return null;
}

/** Diagnostic probe (doctor): presence only. It never loads a module, so no code from the audited repository runs. */
export function probeRuntimeDeps(targetPaths = []) {
  const dirs = collectAncestorDirs(targetPaths);
  const playwrightAvailable = ["playwright", "@playwright/test"].some((name) => {
    try {
      require.resolve(name);
      return true;
    } catch {
      return dirs.some((dir) => resolvePeerDir(dir, name));
    }
  });
  const axePath = findAxe(null, targetPaths);
  return { playwrightAvailable, axeAvailable: Boolean(axePath), axePath };
}

function toUrl(target) {
  if (/^(?:https?|file|data):/i.test(target)) {
    if (/^file:/i.test(target)) {
      try { return new URL(target).href; } catch {}
    }
    return target;
  }
  return pathToFileURL(resolve(target)).href;
}

function canonFilePath(rawPath) {
  const ci = process.platform === "darwin" || process.platform === "win32";
  const normCase = (p) => (ci ? p.toLowerCase() : p);
  const abs = resolve(rawPath);
  const tail = [];
  let probe = abs;
  while (true) {
    try {
      const rp = (realpathSync.native || realpathSync)(probe);
      return normCase(tail.length > 0 ? join(rp, ...tail) : rp);
    } catch {
      const parent = dirname(probe);
      if (parent === probe) return normCase(abs);
      tail.unshift(basename(probe));
      probe = parent;
    }
  }
}

class StorybookSecurityError extends Error {}

async function fetchStorybookJson(probeUrl, { blockPrivateHosts = process.env.DSAF_BLOCK_PRIVATE_HOSTS === "1" } = {}) {
  const MAX_HOPS = 5;
  const MAX_BYTES = 5_000_000;
  let curUrl = new URL(probeUrl);
  const startIsLoopback = isLoopbackHostName(curUrl.hostname);
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    if (curUrl.protocol !== "http:" && curUrl.protocol !== "https:") {
      throw new StorybookSecurityError(`Disallowed URL scheme '${curUrl.protocol}' for '--storybook' redirect.`);
    }
    const blockLoopback = hop === 0 ? false : !startIsLoopback;
    if (blockPrivateHosts) {
      const pinned = await resolvePinnedAddresses(curUrl.hostname, { blockLoopback });
      if (pinned.blocked) {
        throw new StorybookSecurityError(`Disallowed private or metadata host for '--storybook': ${curUrl.hostname}`);
      }
      if (pinned.addresses.length === 0) return null;
      let resp;
      try {
        resp = await fetchPinnedHttp(curUrl, {
          method: "GET",
          addresses: pinned.addresses,
          timeoutMs: 15_000,
          maxBytes: MAX_BYTES,
          blockLoopback,
        });
      } catch (err) {
        if (/Blocked private server IP/i.test(err?.message || "")) {
          throw new StorybookSecurityError(err.message);
        }
        return null;
      }
      const status = resp.status;
      if (resp.location && (status === 301 || status === 302 || status === 303 || status === 307 || status === 308)) {
        if (hop >= MAX_HOPS) {
          throw new StorybookSecurityError(`Blocked '--storybook' redirect loop (> ${MAX_HOPS} hops) from ${probeUrl}`);
        }
        try {
          curUrl = new URL(resp.location, curUrl.href);
        } catch {
          return null;
        }
        continue;
      }
      if (status < 200 || status >= 300) return null;
      try {
        return JSON.parse(resp.body.toString("utf8"));
      } catch {
        return null;
      }
    }
    const res = await fetch(curUrl.href, {
      redirect: "manual",
      signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(15_000) : undefined,
    }).catch(() => null);
    if (!res) return null;
    const status = typeof res.status === "number" ? res.status : res.ok ? 200 : 400;
    const loc = typeof res.headers?.get === "function" ? res.headers.get("location") : "";
    if (loc && (status === 301 || status === 302 || status === 303 || status === 307 || status === 308)) {
      if (hop >= MAX_HOPS) {
        throw new StorybookSecurityError(`Blocked '--storybook' redirect loop (> ${MAX_HOPS} hops) from ${probeUrl}`);
      }
      try {
        curUrl = new URL(loc, curUrl.href);
      } catch {
        return null;
      }
      continue;
    }
    if (!res.ok) return null;
    const contentLength = typeof res.headers?.get === "function" ? Number(res.headers.get("content-length")) : NaN;
    if (Number.isFinite(contentLength) && contentLength > MAX_BYTES) {
      await res.body?.cancel?.().catch(() => {});
      return null;
    }
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            totalBytes += value.byteLength;
            if (totalBytes > MAX_BYTES) {
              await reader.cancel().catch(() => {});
              return null;
            }
            chunks.push(value);
          }
        }
        return JSON.parse(Buffer.concat(chunks, totalBytes).toString("utf8"));
      } catch {
        return null;
      }
    }
    if (typeof res.text === "function") {
      const txt = await res.text().catch(() => null);
      if (typeof txt !== "string" || Buffer.byteLength(txt, "utf8") > MAX_BYTES) return null;
      try {
        return JSON.parse(txt);
      } catch {
        return null;
      }
    }
    return await res.json().catch(() => null);
  }
  return null;
}

async function resolveStorybookUrls(storybookArg, maxStories, shard = null) {
  let baseUrl = null;
  let indexData = null;
  const isPlainObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  if (/^https?:\/\//i.test(storybookArg)) {
    const parsedUrl = new URL(storybookArg);
    const blockPrivateHosts = process.env.DSAF_BLOCK_PRIVATE_HOSTS === "1";
    if (blockPrivateHosts && (await resolveHostDisallowed(parsedUrl.hostname, { blockLoopback: false }))) {
      throw new Error(`Disallowed private or metadata host for '--storybook': ${parsedUrl.hostname}`);
    }
    parsedUrl.search = "";
    parsedUrl.hash = "";
    const clean = parsedUrl.toString().replace(/\/$/, "");
    for (const suffix of /\.json$/i.test(clean) ? [""] : ["/index.json", "/stories.json"]) {
      const probe = `${clean}${suffix}`;
      const fetchedJson = await fetchStorybookJson(probe, { blockPrivateHosts });
      if (isPlainObj(fetchedJson)) {
        indexData = fetchedJson;
        baseUrl = clean.replace(/\/[^/]+\.json$/i, "");
        break;
      }
    }
    if (!indexData) {
      if (/\.json$/i.test(clean)) {
        throw new Error(`Failed to load Storybook index JSON from ${storybookArg}`);
      }
      return [storybookArg];
    }
  } else {
    const absJson = /^file:/i.test(storybookArg) ? fileURLToPath(new URL(storybookArg)) : resolve(storybookArg);
    if (!existsSync(absJson)) {
      throw new Error(`Storybook index JSON not found: ${absJson}`);
    }
    const jsonSt = statSync(absJson);
    if (!jsonSt.isFile()) {
      throw new Error(`Storybook index path is not a regular file: ${absJson}`);
    }
    if (jsonSt.size > 20_000_000) {
      throw new Error(`Storybook index JSON exceeds 20 MB limit (${jsonSt.size} bytes): ${absJson}`);
    }
    const parsedJson = JSON.parse(readFileSync(absJson, "utf8"));
    if (!isPlainObj(parsedJson)) {
      throw new Error(`Invalid Storybook index JSON in ${absJson}: expected a JSON object.`);
    }
    indexData = parsedJson;
    const siblingIframe = join(dirname(absJson), "iframe.html");
    if (!existsSync(siblingIframe) || !statSync(siblingIframe).isFile()) {
      throw new Error(`Local Storybook index requires sibling iframe.html next to ${absJson}`);
    }
    baseUrl = pathToFileURL(dirname(absJson)).href;
  }
  const entries = Object.values(indexData.entries || indexData.stories || {}).filter(
    (e) => e && typeof e === "object" && (e.type || "story") === "story" && typeof e.id === "string" && e.id.trim().length > 0
  );
  let picked = entries.slice(0, maxStories);
  if (shard) {
    // C7: deterministic split by sorted story id. Input order is kept inside a shard; the shards are disjoint and
    // their union is the unsharded list.
    const rank = new Map(picked.map((e) => e.id).sort().map((id, i) => [id, i]));
    picked = picked.filter((e) => rank.get(e.id) % shard.total === shard.index - 1);
  }
  if (!baseUrl) return picked.map((e) => e.id);
  return picked.map((e) => `${baseUrl}/iframe.html?id=${encodeURIComponent(e.id.trim())}&viewMode=story`);
}

function isPathWithinRoot(candidateReal, rootReal) {
  const ci = process.platform === "darwin" || process.platform === "win32";
  const rel = relative(ci ? rootReal.toLowerCase() : rootReal, ci ? candidateReal.toLowerCase() : candidateReal);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function collectHtmlFiles(targets) {
  const files = [];
  for (const t of targets) {
    if (/^(?:https?|file|data):/i.test(t)) {
      if (/^file:/i.test(t)) {
        try {
          files.push(new URL(t).href);
          continue;
        } catch {}
      }
      files.push(t);
      continue;
    }
    const abs = resolve(t);
    const st = statSync(abs);
    if (st.isDirectory()) {
      let rootReal;
      try {
        rootReal = (realpathSync.native || realpathSync)(abs);
      } catch {
        continue;
      }
      for (const name of readdirSync(abs).sort()) {
        if (!/\.html?$/i.test(name)) continue;
        const full = join(abs, name);
        try {
          const realFull = (realpathSync.native || realpathSync)(full);
          if (!isPathWithinRoot(realFull, rootReal)) continue;
          if (statSync(realFull).isFile()) files.push(full);
        } catch {}
      }
    } else if (st.isFile()) {
      files.push(abs);
    }
  }
  return files;
}

async function probePixelBehindElements(page) {
  const targets = await page.evaluate(() => {
    const DEV_OVERLAY_SEL =
      'nextjs-portal, vite-error-overlay, [data-nextjs-toast], [data-nextjs-dialog-overlay], #__next-build-indicator';
    const isInsideClosedDetails = (el) => {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const det = cur.closest("details:not([open])");
        if (!det) return false;
        const sum = cur.closest("summary");
        if (!(sum && sum.parentElement === det)) return true;
        cur = det.parentElement;
      }
      return false;
    };
    const isHiddenSubtree = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (isInsideClosedDetails(el)) return true;
      if (el.closest("[hidden]")) return true;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (getComputedStyle(cur).contentVisibility === "hidden") return true;
        if (cur === document.documentElement) break;
        cur = cur.parentElement;
      }
      return false;
    };
    let colorCtx = null;
    const parseColor = (str, allowZeroAlpha = false) => {
      const m = (str || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (m) {
        const a = m[4] === undefined ? 1 : Number(m[4]);
        if (a === 0 && !allowZeroAlpha) return null;
        return [Number(m[1]), Number(m[2]), Number(m[3]), a];
      }
      if (!str) return null;
      if (str === "transparent") return allowZeroAlpha ? [0, 0, 0, 0] : null;
      if (!colorCtx) {
        const c = document.createElement("canvas");
        c.width = 1;
        c.height = 1;
        colorCtx = c.getContext("2d", { willReadFrequently: true });
      }
      colorCtx.globalCompositeOperation = "copy";
      colorCtx.fillStyle = "rgba(0,0,0,0)";
      colorCtx.fillStyle = str;
      colorCtx.fillRect(0, 0, 1, 1);
      const d = colorCtx.getImageData(0, 0, 1, 1).data;
      if (d[3] === 0 && !allowZeroAlpha) return null;
      return [d[0], d[1], d[2], d[3] / 255];
    };

    const found = [];
    const seen = new Set();
    const nextParent = (el) => {
      if (!el) return null;
      if (el.parentElement) return el.parentElement;
      const rn = typeof el.getRootNode === "function" ? el.getRootNode() : null;
      return rn && typeof ShadowRoot !== "undefined" && rn instanceof ShadowRoot ? rn.host : null;
    };
    const queryAllDeep = (selector, root = document) => {
      const out = [];
      const qSeen = new Set();
      const walk = (scope) => {
        if (!scope || typeof scope.querySelectorAll !== "function") return;
        for (const node of scope.querySelectorAll(selector)) {
          if (!qSeen.has(node)) {
            qSeen.add(node);
            out.push(node);
          }
        }
        for (const host of scope.querySelectorAll("*")) {
          if (host.shadowRoot) walk(host.shadowRoot);
        }
      };
      walk(root);
      return out;
    };
    const hasDirectText = (node) =>
      Array.from(node?.childNodes || []).some((n) => n.nodeType === 3 && (n.textContent || "").trim().length > 0);
    const buildChain = (el) => {
      const stack = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const ccs = getComputedStyle(cur);
        const bg = parseColor(ccs.backgroundColor) || [0, 0, 0, 0];
        const val = parseFloat(ccs.opacity);
        const op = Number.isFinite(val) ? Math.max(0, Math.min(1, val)) : 1;
        const hasBgImg = Boolean(ccs.backgroundImage && ccs.backgroundImage !== "none");
        const hasBackdrop = Boolean(ccs.backdropFilter && ccs.backdropFilter !== "none");
        stack.push({ bg, op, hasBgImg, hasBackdrop, hasComplex: hasBgImg || hasBackdrop });
        if (cur === document.documentElement) break;
        cur = nextParent(cur);
      }
      return stack.reverse();
    };
    const hasVisibleComplex = (chain, endIdx) => {
      for (let i = endIdx; i >= 0; i--) {
        if (chain[i].hasComplex) return true;
        if (chain[i].bg[3] >= 0.999 && chain[i].op >= 0.999 && chain.slice(0, i).every((a) => a.op >= 0.999)) {
          return false;
        }
      }
      return false;
    };

    const isDisabledEl = (node) =>
      Boolean(node?.disabled) ||
      node?.getAttribute?.("aria-disabled") === "true" ||
      Boolean(node?.closest?.("button[disabled], input[disabled], select[disabled], textarea[disabled], fieldset[disabled], [aria-disabled='true']"));
    const candidates = [];
    const enqueuePixelCandidate = (node) => {
      if (!node || node.nodeType !== 1) return;
      if (hasDirectText(node)) {
        candidates.push(node);
        return;
      }
      for (const desc of queryAllDeep("*", node)) {
        if (hasDirectText(desc)) candidates.push(desc);
      }
    };
    for (const rootCand of queryAllDeep("h1, [data-pixel-behind]")) {
      enqueuePixelCandidate(rootCand);
    }
    for (const el of queryAllDeep("h1, h2, h3, h4, h5, h6, p, a, button, label, td, th, li, dt, dd, figcaption, blockquote, span, div, strong, em, small")) {
      if (!hasDirectText(el)) continue;
      const chain = buildChain(el);
      if (hasVisibleComplex(chain, chain.length - 1)) candidates.push(el);
    }

    const effectiveOpacity = (node) => {
      let op = 1;
      let cur = node;
      while (cur && cur.nodeType === 1) {
        const val = parseFloat(getComputedStyle(cur).opacity);
        if (Number.isFinite(val)) op *= Math.max(0, Math.min(1, val));
        if (op <= 0 || cur === document.documentElement) break;
        cur = nextParent(cur);
      }
      return op;
    };

    const resolveCanvasBase = () => {
      const rootEl = document.documentElement;
      const bodyEl = document.body;
      const rootScheme = (getComputedStyle(rootEl).colorScheme || "").toLowerCase();
      const bodyScheme = (getComputedStyle(bodyEl || rootEl).colorScheme || "").toLowerCase();
      const effScheme = bodyScheme && bodyScheme !== "normal" ? bodyScheme : rootScheme;
      const explicitDark =
        rootEl.getAttribute("data-theme") === "dark" ||
        rootEl.getAttribute("data-uxs-theme") === "dark" ||
        rootEl.getAttribute("data-mode") === "dark" ||
        bodyEl?.getAttribute("data-theme") === "dark" ||
        bodyEl?.getAttribute("data-mode") === "dark" ||
        rootEl.classList.contains("dark") ||
        Boolean(bodyEl?.classList.contains("dark"));
      const explicitLight =
        rootEl.getAttribute("data-theme") === "light" ||
        rootEl.getAttribute("data-uxs-theme") === "light" ||
        rootEl.getAttribute("data-mode") === "light" ||
        bodyEl?.getAttribute("data-theme") === "light" ||
        bodyEl?.getAttribute("data-mode") === "light" ||
        rootEl.classList.contains("light") ||
        Boolean(bodyEl?.classList.contains("light"));
      const osDark = Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
      const dark =
        explicitDark ||
        (!explicitLight &&
          ((effScheme.includes("dark") && !effScheme.includes("light")) ||
            (effScheme.includes("dark") && effScheme.includes("light") && osDark)));
      return dark ? { r: 15, g: 23, b: 42, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
    };
    const canvasBase = resolveCanvasBase();

    let idx = 0;
    for (const el of candidates) {
      if (seen.has(el) || idx >= 8) continue;
      if (el.matches(DEV_OVERLAY_SEL) || el.closest(DEV_OVERLAY_SEL) || el.closest("[inert]") || isHiddenSubtree(el)) continue;
      if (!el.matches("[data-pixel-behind]") && isDisabledEl(el)) continue;
      const cs = getComputedStyle(el);
      const effOp = effectiveOpacity(el);
      if (cs.display === "none" || cs.visibility === "hidden" || effOp === 0) continue;
      if (!hasDirectText(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4 || r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth) continue;
      let tLeft = Infinity;
      let tTop = Infinity;
      let tRight = -Infinity;
      let tBottom = -Infinity;
      for (const cn of el.childNodes) {
        if (cn.nodeType !== 3 || !(cn.textContent || "").trim()) continue;
        const rng = document.createRange();
        rng.selectNodeContents(cn);
        for (const cr of Array.from(rng.getClientRects())) {
          if (cr.width < 1 || cr.height < 1) continue;
          const cl = Math.max(r.left, cr.left);
          const ct = Math.max(r.top, cr.top);
          const crr = Math.min(r.right, cr.right);
          const cb = Math.min(r.bottom, cr.bottom);
          if (crr <= cl || cb <= ct) continue;
          tLeft = Math.min(tLeft, cl);
          tTop = Math.min(tTop, ct);
          tRight = Math.max(tRight, crr);
          tBottom = Math.max(tBottom, cb);
        }
      }
      const sr =
        Number.isFinite(tLeft) && tRight > tLeft + 1 && tBottom > tTop + 1
          ? { left: tLeft, top: tTop, right: tRight, bottom: tBottom }
          : r;
      const rawTextFill = (cs.webkitTextFillColor || cs.getPropertyValue("-webkit-text-fill-color") || "").trim();
      const parsedTextFill = rawTextFill ? parseColor(rawTextFill, true) : null;
      if (parsedTextFill && parsedTextFill[3] === 0) continue;
      const fg = (parsedTextFill && parsedTextFill[3] > 0 ? parsedTextFill : null) || parseColor(cs.color);
      if (!fg) continue;
      seen.add(el);
      const token = `uxs-pb-${idx++}`;
      el.setAttribute("data-uxs-pb-id", token);
      found.push({
        token,
        label: `${el.tagName.toLowerCase()}("${(el.textContent || "").trim().slice(0, 28)}")`,
        fg: [fg[0], fg[1], fg[2], fg[3]],
        chain: buildChain(el),
        canvasBase,
        fontSize: parseFloat(cs.fontSize),
        fontWeight: parseInt(cs.fontWeight, 10) || 400,
        rect: {
          x: Math.max(0, Math.floor(sr.left)),
          y: Math.max(0, Math.floor(sr.top)),
          width: Math.max(2, Math.floor(Math.min(sr.right, window.innerWidth) - Math.max(0, sr.left))),
          height: Math.max(2, Math.floor(Math.min(sr.bottom, window.innerHeight) - Math.max(0, sr.top))),
        },
      });
    }
    return found;
  });

  const results = [];
  try {
    for (const t of targets) {
      const sel = `[data-uxs-pb-id="${t.token}"]`;
      await page.evaluate((s) => {
        const el = document.querySelector(s);
        if (!el) return;
        el.dataset.uxsPrevColor = el.style.getPropertyValue("color");
        el.dataset.uxsPrevColorPriority = el.style.getPropertyPriority("color");
        el.dataset.uxsPrevTextFill = el.style.getPropertyValue("-webkit-text-fill-color");
        el.dataset.uxsPrevTextFillPriority = el.style.getPropertyPriority("-webkit-text-fill-color");
        el.dataset.uxsPrevShadow = el.style.getPropertyValue("text-shadow");
        el.dataset.uxsPrevShadowPriority = el.style.getPropertyPriority("text-shadow");
        el.dataset.uxsPrevTransition = el.style.getPropertyValue("transition");
        el.dataset.uxsPrevTransitionPriority = el.style.getPropertyPriority("transition");
        el.style.setProperty("transition", "none", "important");
        el.style.setProperty("color", "transparent", "important");
        el.style.setProperty("-webkit-text-fill-color", "transparent", "important");
        el.style.setProperty("text-shadow", "none", "important");
        void el.offsetHeight;
      }, sel);

      let pngBuf;
      try {
        pngBuf = await page.screenshot({ clip: t.rect });
      } finally {
        await page.evaluate((s) => {
          const el = document.querySelector(s);
          if (!el) return;
          if (el.dataset.uxsPrevColor) {
            el.style.setProperty("color", el.dataset.uxsPrevColor, el.dataset.uxsPrevColorPriority || "");
          } else {
            el.style.removeProperty("color");
          }
          if (el.dataset.uxsPrevTextFill) {
            el.style.setProperty("-webkit-text-fill-color", el.dataset.uxsPrevTextFill, el.dataset.uxsPrevTextFillPriority || "");
          } else {
            el.style.removeProperty("-webkit-text-fill-color");
          }
          if (el.dataset.uxsPrevShadow) {
            el.style.setProperty("text-shadow", el.dataset.uxsPrevShadow, el.dataset.uxsPrevShadowPriority || "");
          } else {
            el.style.removeProperty("text-shadow");
          }
          void el.offsetHeight;
          if (el.dataset.uxsPrevTransition) {
            el.style.setProperty("transition", el.dataset.uxsPrevTransition, el.dataset.uxsPrevTransitionPriority || "");
          } else {
            el.style.removeProperty("transition");
          }
          delete el.dataset.uxsPrevColor;
          delete el.dataset.uxsPrevColorPriority;
          delete el.dataset.uxsPrevTextFill;
          delete el.dataset.uxsPrevTextFillPriority;
          delete el.dataset.uxsPrevShadow;
          delete el.dataset.uxsPrevShadowPriority;
          delete el.dataset.uxsPrevTransition;
          delete el.dataset.uxsPrevTransitionPriority;
          el.removeAttribute("data-uxs-pb-id");
        }, sel);
      }

      const decoded = decodePngRgba(pngBuf);
      const rs = [], gs = [], bs = [];
      for (let i = 0; i < decoded.rgba.length; i += 4) {
        rs.push(decoded.rgba[i]);
        gs.push(decoded.rgba[i + 1]);
        bs.push(decoded.rgba[i + 2]);
      }
      const med = (arr) => arr.sort((a, b) => a - b)[arr.length >> 1] ?? 0;
      const medianBg = [med(rs), med(gs), med(bs)];
      const effFg = resolvePixelBehindFg(t, medianBg);

      const ratio = Number(wcagContrast(effFg, medianBg).toFixed(2));
      const apcaLc = apcaContrast(effFg, medianBg);
      const isLarge = t.fontSize >= 24 || (t.fontSize >= 18.66 && t.fontWeight >= 700);
      const threshold = isLarge ? 3.0 : 4.5;
      results.push({ label: t.label, fg: effFg, medianBg, ratio, threshold, apcaLc, pass: ratio >= threshold });
    }
  } finally {
    await page.evaluate(() => {
      document.querySelectorAll("[data-uxs-pb-id]").forEach((el) => el.removeAttribute("data-uxs-pb-id"));
    }).catch(() => {});
  }
  return results;
}

export function validateSimulatedViewportSnapshot(viewport, snap) {
  const failures = [];
  if (!snap || !snap.canvasFound) {
    failures.push(`Simulated ${viewport}: missing .uxs-canvas container`);
    return failures;
  }
  if (snap.activeViewport !== viewport) {
    failures.push(`Clicking [data-viewport="${viewport}"] set data-uxs-viewport="${snap.activeViewport}"`);
  }
  for (const s of snap.spills || []) {
    failures.push(`Simulated ${viewport} canvas overflow: ${s.tag}("${s.text}") right=${s.right} > canvasRight=${s.canvasRight}`);
  }
  for (const c of snap.crushed || []) {
    failures.push(`Simulated ${viewport} crushed content: ${c.tag}("${c.text}") scrollW=${c.scrollW} > clientW=${c.clientW}`);
  }
  for (const t of snap.tableOverflows || []) {
    failures.push(`Simulated ${viewport} unstacked table overflow: tableW=${t.tableW} > wrapW=${t.wrapW}`);
  }
  return failures;
}

export function validateLiveInteractionSnapshot(snap) {
  const failures = [];
  if (!snap) return failures;
  if (snap.docOverflow > 2) {
    failures.push(`Interactive state '${snap.label}' caused horizontal overflow (${snap.docOverflow}px)`);
  }
  if (snap.panelOverflow > 2) {
    failures.push(`Interactive panel '${snap.label}' overflows container (${snap.panelOverflow}px)`);
  }
  if (snap.selectionUpdated === false) {
    failures.push(`Clicking tab '${snap.label}' did not update aria-selected="true"`);
  }
  return failures;
}

/**
 * C7: condition wait that replaces a fixed sleep after an action. Resolves once two frames have been painted and no
 * finite CSS animation/transition is still running; `maxMs` (the old fixed sleep) stays as the bounded fallback.
 * A running CSS transition is finished in place (`Animation.finish()`): it is an interpolation between two computed
 * values, so its end state and its `transitionend` event are the ones waiting would give, without the real 150 ms.
 * CSS keyframe animations and script animations are still waited for.
 */
async function waitForSettled(page, maxMs) {
  let timer;
  await Promise.race([
    page
      .evaluate(
        () =>
          new Promise((done) => {
            const busy = () => {
              let running = false;
              for (const a of document.getAnimations()) {
                if (a.playState !== "running" || !Number.isFinite(a.effect?.getComputedTiming?.().endTime)) continue;
                if (typeof CSSTransition === "function" && a instanceof CSSTransition) {
                  try {
                    a.finish();
                    continue;
                  } catch {}
                }
                running = true;
              }
              return running;
            };
            const tick = () => (busy() ? requestAnimationFrame(tick) : done());
            requestAnimationFrame(() => requestAnimationFrame(tick));
          })
      )
      .catch(() => new Promise(() => {})), // navigation or a closed page: leave it to the timer
    new Promise((r) => {
      timer = setTimeout(r, maxMs);
    }),
  ]);
  clearTimeout(timer);
}

async function captureScrollPosition(page) {
  return page.evaluate(() => ({ x: window.scrollX || 0, y: window.scrollY || 0 })).catch(() => ({ x: 0, y: 0 }));
}

async function restoreScrollPosition(page, pos) {
  if (!pos) return;
  await page
    .evaluate(({ x, y }) => {
      window.scrollTo({ left: x, top: y, behavior: "instant" });
    }, pos)
    .catch(() => {});
}

// B7: declarative action chains (`--actions <file>`, schema dsaf-runtime-actions/1). A closed vocabulary of
// selector-driven steps brings the page into a named state; no step evaluates script from the file.
const ACTION_STEP_KEYS = {
  click: [],
  hover: [],
  focus: [],
  fill: ["value"],
  press: ["selector"],
  waitFor: ["state"],
  expect: ["state", "attribute", "value"],
};
const ACTION_STEP_TIMEOUT_MS = 4000;

/** Validates an actions document and returns its states; throws an Error that names the offending state and step. */
export function parseRuntimeActions(doc) {
  const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  const str = (v) => typeof v === "string" && v.trim().length > 0;
  if (!isObj(doc) || doc.schema !== "dsaf-runtime-actions/1") throw new Error('Actions file must be an object with "schema": "dsaf-runtime-actions/1".');
  if (!Array.isArray(doc.states) || doc.states.length === 0) throw new Error('Actions file needs a non-empty "states" array.');
  const seen = new Set();
  return doc.states.map((st, si) => {
    const where = `states[${si}]`;
    if (!isObj(st) || typeof st.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(st.name)) throw new Error(`${where}: "name" must match [A-Za-z0-9][A-Za-z0-9_-]{0,47}.`);
    if (seen.has(st.name)) throw new Error(`${where}: duplicate state name '${st.name}'.`);
    seen.add(st.name);
    if (st.match !== undefined && !str(st.match)) throw new Error(`${where}: "match" must be a non-empty string.`);
    for (const k of Object.keys(st)) if (!["name", "match", "steps"].includes(k)) throw new Error(`${where}: unknown key '${k}'.`);
    if (!Array.isArray(st.steps) || st.steps.length === 0) throw new Error(`${where}: "steps" must be a non-empty array.`);
    const steps = st.steps.map((step, i) => {
      const at = `${where}.steps[${i}]`;
      if (!isObj(step)) throw new Error(`${at}: a step must be an object.`);
      const actions = Object.keys(step).filter((k) => Object.hasOwn(ACTION_STEP_KEYS, k));
      if (actions.length !== 1) throw new Error(`${at}: a step needs exactly one of ${Object.keys(ACTION_STEP_KEYS).join(", ")}.`);
      const action = actions[0];
      for (const k of Object.keys(step)) if (k !== action && k !== "timeout" && !ACTION_STEP_KEYS[action].includes(k)) throw new Error(`${at}: key '${k}' is not allowed on a '${action}' step.`);
      if (!str(step[action])) throw new Error(`${at}: '${action}' needs a non-empty ${action === "press" ? "key name" : "selector"}.`);
      for (const k of ["value", "selector", "attribute"]) if (step[k] !== undefined && (typeof step[k] !== "string" || (k !== "value" && !str(step[k])))) throw new Error(`${at}: '${k}' must be a string.`);
      if (action === "fill" && step.value === undefined) throw new Error(`${at}: 'fill' needs "value".`);
      const stateOk = action === "waitFor" ? ["visible", "hidden", "attached", "detached"] : ["visible", "hidden"];
      if (step.state !== undefined && !stateOk.includes(step.state)) throw new Error(`${at}: "state" must be one of ${stateOk.join(", ")}.`);
      if (action === "expect" && (step.state !== undefined) === (step.attribute !== undefined)) throw new Error(`${at}: 'expect' needs exactly one of "state" or "attribute".`);
      if (step.value !== undefined && action === "expect" && step.attribute === undefined) throw new Error(`${at}: "value" on 'expect' needs "attribute".`);
      if (step.timeout !== undefined && (!Number.isInteger(step.timeout) || step.timeout < 1 || step.timeout > 30000)) throw new Error(`${at}: "timeout" must be an integer from 1 to 30000 (ms).`);
      return { ...step, action, timeout: step.timeout ?? ACTION_STEP_TIMEOUT_MS };
    });
    return { name: st.name, match: st.match ?? null, steps };
  });
}

/** Short text for a step, used in findings: `click "#open"`. */
function describeActionStep(step) {
  const extra = step.action === "expect" ? (step.attribute ? ` [${step.attribute}${step.value !== undefined ? `="${step.value}"` : ""}]` : ` ${step.state}`) : step.action === "waitFor" ? ` ${step.state || "visible"}` : "";
  return `${step.action} "${step[step.action]}"${extra}`;
}

/** Runs one validated step; throws when it cannot be done within its timeout. Selectors and key names only. */
async function runActionStep(page, step) {
  const timeout = step.timeout;
  const loc = (sel) => page.locator(sel).first();
  if (step.action === "click") return loc(step.click).click({ timeout });
  if (step.action === "hover") return loc(step.hover).hover({ timeout });
  if (step.action === "focus") return loc(step.focus).focus({ timeout });
  if (step.action === "fill") return loc(step.fill).fill(step.value, { timeout });
  if (step.action === "press") return step.selector ? loc(step.selector).press(step.press, { timeout }) : page.keyboard.press(step.press);
  if (step.action === "waitFor") return loc(step.waitFor).waitFor({ state: step.state || "visible", timeout });
  if (step.state) return loc(step.expect).waitFor({ state: step.state, timeout });
  const deadline = Date.now() + timeout;
  for (;;) {
    const got = await loc(step.expect).getAttribute(step.attribute, { timeout: Math.max(1, deadline - Date.now()) });
    if (step.value === undefined ? got !== null : got === step.value) return;
    if (Date.now() >= deadline) throw new Error(`attribute ${step.attribute} is ${got === null ? "absent" : `"${got}"`}`);
    await page.waitForTimeout(50);
  }
}

async function auditLiveInteractions(page, themeToggleSelector = null) {
  const summary = { tabsTested: 0, disclosuresTested: 0, themeToggleTested: false, failures: [] };
  const startUrl = page.url();
  const savedScroll = await captureScrollPosition(page);
  try {

  // 1. Probe visible tabs cleanly per tablist and restore initial selection
  const tabs = await page.$$('[role="tablist"] [role="tab"], [focusgroup*="tablist"] button');
  const origTabs = [];
  for (const t of tabs) {
    const isOrig = await t
      .evaluate((el) => {
        if (Boolean(el.disabled) || Boolean(el.matches?.(":disabled")) || Boolean(el.closest?.('[inert], [aria-disabled="true"]'))) {
          return false;
        }
        return el.getAttribute("aria-selected") === "true";
      })
      .catch(() => false);
    if (isOrig) origTabs.push(t);
  }
  for (const tab of tabs.slice(0, 6)) {
    if (summary.tabsTested >= 4) break;
    if (!(await tab.isVisible().catch(() => false))) continue;
    const meta = await tab
      .evaluate((el) => {
        const disabled =
          Boolean(el.disabled) ||
          Boolean(el.matches?.(":disabled")) ||
          Boolean(el.closest?.('[inert], [aria-disabled="true"]'));
        let externalNav = false;
        if (el.tagName === "A") {
          if (el.getAttribute("target") === "_blank") externalNav = true;
          const href = el.getAttribute("href");
          if (href && !href.startsWith("#")) {
            try {
              const u = new URL(href, window.location.href);
              if (u.origin !== window.location.origin || u.pathname !== window.location.pathname || u.search !== window.location.search) {
                externalNav = true;
              }
            } catch {
              externalNav = true;
            }
          }
        }
        return {
          disabled,
          externalNav,
          label: (el.textContent || "").trim().slice(0, 24) || "tab",
          selected: el.getAttribute("aria-selected") === "true",
        };
      })
      .catch(() => null);
    if (!meta || meta.selected || meta.disabled || meta.externalNav) continue;
    try {
      await tab.click({ timeout: 1500 });
      await waitForSettled(page, 80);
      const stripHash = (u) => String(u || "").split("#")[0];
      if (stripHash(page.url()) !== stripHash(startUrl)) {
        summary.failures.push(`Clicking tab '${meta.label}' unexpectedly navigated away from ${startUrl}`);
        await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 10000 }).catch(() => {});
        return summary;
      }
      const snap = await tab.evaluate((btn) => {
        const ctrlId = btn.getAttribute("aria-controls");
        let panel = ctrlId ? document.getElementById(ctrlId) : null;
        if (!panel && btn.id) {
          panel = document.querySelector(`[role="tabpanel"][aria-labelledby~="${CSS.escape(btn.id)}"]`);
        }
        const tracksSelected = btn.getAttribute("role") === "tab" || btn.hasAttribute("aria-selected");
        const panelOx = panel ? getComputedStyle(panel).overflowX : "";
        return {
          label: (btn.textContent || "tab").trim().slice(0, 24),
          selectionUpdated: tracksSelected ? btn.getAttribute("aria-selected") === "true" : true,
          docOverflow: Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)),
          panelOverflow:
            panel && panelOx !== "auto" && panelOx !== "scroll"
              ? Math.max(0, Math.round(panel.scrollWidth - panel.clientWidth))
              : 0,
        };
      });
      summary.tabsTested++;
      summary.failures.push(...validateLiveInteractionSnapshot(snap));
    } catch {}
  }
  for (const origTab of origTabs) {
    await origTab.click({ timeout: 1000 }).catch(() => {});
    await page.waitForTimeout(40);
  }

  // 2. Probe first visible collapsed <details> summary
  let detSummary = null;
  for (const h of await page.$$("details:not([open]) > summary")) {
    if (!(await h.isVisible().catch(() => false))) continue;
    const isInert = await h.evaluate((el) => Boolean(el.closest?.('[inert], [aria-disabled="true"]'))).catch(() => false);
    if (!isInert) {
      detSummary = h;
      break;
    }
  }
  if (detSummary) {
    try {
      await detSummary.click({ timeout: 1500 });
      await waitForSettled(page, 60);
      const snap = await page.evaluate(() => ({
        label: "details:open",
        docOverflow: Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)),
        panelOverflow: 0,
      }));
      summary.disclosuresTested++;
      summary.failures.push(...validateLiveInteractionSnapshot(snap));
      const stillOpen = await detSummary.evaluate((el) => Boolean(el.parentElement?.open)).catch(() => false);
      if (stillOpen) {
        await detSummary.click({ timeout: 1000 }).catch(() => {});
        const restoredClosed = await detSummary.evaluate((el) => !el.parentElement?.open).catch(() => false);
        if (!restoredClosed) summary.failures.push("Failed to close <details> disclosure after interaction probe");
      }
    } catch {}
  }

  // 3. Probe safe explicit binary theme toggle and verify restoration
  const toggleSel = themeToggleSelector || "#theme-toggle-btn, [data-theme-toggle]";
  let tog = null;
  for (const h of await page.$$(toggleSel)) {
    if (!(await h.isVisible().catch(() => false))) continue;
    const ok = await h
      .evaluate((el) => {
        if (Boolean(el.disabled) || Boolean(el.matches?.(":disabled")) || Boolean(el.closest?.('[inert], [aria-disabled="true"]'))) {
          return false;
        }
        if (el.tagName === "SELECT") return false;
        const hp = (el.getAttribute("aria-haspopup") || "").toLowerCase();
        return !["menu", "listbox", "dialog"].includes(hp);
      })
      .catch(() => false);
    if (ok) {
      tog = h;
      break;
    }
  }
  if (tog) {
      const snapThemeState = () =>
        page.evaluate(() => {
          const root = document.documentElement;
          const body = document.body;
          const containers = [...document.querySelectorAll("[data-theme], [data-uxs-theme], [data-mode], #app, #root, main")].slice(0, 12);
          const targets = [root, body, ...containers].filter(Boolean);
          const pickAttr = (attr) => {
            for (const el of targets) {
              const val = (el.getAttribute(attr) || "").trim().toLowerCase();
              if (val) return val;
            }
            return "";
          };
          const meta = document.querySelector('meta[name="color-scheme"]')?.getAttribute("content") || "";
          const csRoot = (getComputedStyle(root).colorScheme || "").toLowerCase();
          const dt = pickAttr("data-theme");
          const dut = pickAttr("data-uxs-theme");
          const dm = pickAttr("data-mode");
          const hasDarkCls = targets.some((el) => el.classList.contains("dark"));
          const hasLightCls = targets.some((el) => el.classList.contains("light"));
          const osDark = Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
          let resolvedScheme = osDark ? "dark" : "light";
          if (dt === "dark" || dut === "dark" || dm === "dark" || hasDarkCls) resolvedScheme = "dark";
          else if (dt === "light" || dut === "light" || dm === "light" || hasLightCls) resolvedScheme = "light";
          else if (meta === "dark" || (csRoot.includes("dark") && !csRoot.includes("light"))) resolvedScheme = "dark";
          else if (meta === "light" || (csRoot.includes("light") && !csRoot.includes("dark"))) resolvedScheme = "light";
          const bcs = body ? getComputedStyle(body) : getComputedStyle(root);
          const shellEl = document.querySelector("#app, #root, [data-theme], main");
          const scs = shellEl ? getComputedStyle(shellEl) : null;
          const containerSig = containers
            .map((el) => [el.id || el.tagName, el.getAttribute("data-theme") || "", el.getAttribute("data-uxs-theme") || "", el.getAttribute("data-mode") || "", el.classList.contains("dark") ? 1 : 0, el.classList.contains("light") ? 1 : 0].join(":"))
            .join(";");
          const rawSig = [
            dt,
            dut,
            dm,
            hasDarkCls ? 1 : 0,
            hasLightCls ? 1 : 0,
            meta,
            csRoot,
            bcs.backgroundColor,
            bcs.color,
            scs ? scs.backgroundColor : "",
            scs ? scs.color : "",
            containerSig,
          ].join("|");
          return { resolvedScheme, rawSig };
        });
      try {
        const beforeState = await snapThemeState();
        const beforeBtn = await tog.evaluate((el) => el.getAttribute("aria-pressed") || "");
        await tog.click({ timeout: 1500 });
        await waitForSettled(page, 80);
        const midState = await snapThemeState();
        const midBtn = await tog.evaluate((el) => el.getAttribute("aria-pressed") || "").catch(() => "");
        if (
          midState.resolvedScheme === beforeState.resolvedScheme &&
          midState.rawSig === beforeState.rawSig &&
          midBtn === beforeBtn
        ) {
          summary.failures.push("Theme toggle click did not change theme state");
        }
        const snap = await page.evaluate(() => ({
          label: "theme-toggle",
          docOverflow: Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)),
          panelOverflow: 0,
        }));
        summary.themeToggleTested = true;
        summary.failures.push(...validateLiveInteractionSnapshot(snap));
        await tog.click({ timeout: 1000 }).catch(() => {});
        await page.waitForTimeout(40);
        const afterState = await snapThemeState();
        const afterBtn = await tog.evaluate((el) => el.getAttribute("aria-pressed") || "").catch(() => "");
        if (afterState.resolvedScheme !== beforeState.resolvedScheme || afterBtn !== beforeBtn) {
          summary.failures.push("Theme toggle did not restore original theme state after second click");
        }
      } catch {}
  }

  return summary;
  } finally {
    await restoreScrollPosition(page, savedScroll);
  }
}

export function validateShellStateSnapshot(stateName, snap) {
  const failures = [];
  if (!snap || !snap.canvasFound) {
    failures.push(`Shell state '${stateName}': missing .uxs-canvas container`);
    return failures;
  }
  if (snap.activeState !== stateName) {
    failures.push(`Selecting #uxs-state-select="${stateName}" set data-uxs-state="${snap.activeState}"`);
  }
  for (const s of snap.spills || []) {
    failures.push(`Shell state '${stateName}' canvas overflow: ${s.tag}("${s.text}") right=${s.right} > canvasRight=${s.canvasRight}`);
  }
  for (const c of snap.crushed || []) {
    failures.push(`Shell state '${stateName}' crushed content: ${c.tag}("${c.text}") scrollW=${c.scrollW} > clientW=${c.clientW}`);
  }
  for (const t of snap.tableOverflows || []) {
    failures.push(`Shell state '${stateName}' unstacked table overflow: tableW=${t.tableW} > wrapW=${t.wrapW}`);
  }
  return failures;
}

async function auditShellContract(page) {
  const savedScroll = await captureScrollPosition(page);
  const initialAttrs = await page.evaluate(() => ({
    view: document.documentElement.getAttribute("data-uxs-view"),
    viewport: document.documentElement.getAttribute("data-uxs-viewport"),
    pins: document.documentElement.getAttribute("data-uxs-pins"),
    theme: document.documentElement.getAttribute("data-theme"),
    uxsTheme: document.documentElement.getAttribute("data-uxs-theme"),
    state: document.documentElement.getAttribute("data-uxs-state"),
    selectState: document.getElementById("uxs-state-select")?.value ?? null,
  }));
  try {
  const check = await page.evaluate(() => {
    const toolbar = document.querySelector("[data-ux-shell-toolbar]");
    if (!toolbar) return { present: false, failures: ["Missing [data-ux-shell-toolbar] canonical preview toolbar"] };
    const failures = [];
    const ambition = document.documentElement.getAttribute("data-uxs-ambition") || "L3";
    for (const g of ["view", "viewport", "theme", "state", "pins"]) {
      if (!toolbar.querySelector(`[data-uxs-group="${g}"]`)) failures.push(`Missing toolbar group: data-uxs-group="${g}"`);
    }
    const reqViews = ambition === "L3" ? ["before", "track-a", "track-b", "compare"] : ["before", "track-a", "compare"];
    for (const v of reqViews) {
      if (!toolbar.querySelector(`[data-view="${v}"]`)) failures.push(`Missing view button: data-view="${v}"`);
    }
    if (!toolbar.querySelector('[data-theme="light"]')) failures.push('Missing theme button: data-theme="light"');
    if (!toolbar.querySelector('[data-theme="dark"]')) failures.push('Missing theme button: data-theme="dark"');
    const sel = document.getElementById("uxs-state-select");
    const opts = sel ? Array.from(sel.options).map((o) => o.value) : [];
    for (const st of ["default", "empty", "stress", "error"]) {
      if (!opts.includes(st)) failures.push(`Missing canonical state option: ${st}`);
    }
    if (!document.querySelector('[data-pane="before"]')) failures.push("Missing [data-pane='before']");
    if (!document.querySelector('[data-pane="track-a"]')) failures.push("Missing [data-pane='track-a']");
    if (ambition === "L3" && !document.querySelector('[data-pane="track-b"]')) failures.push("Ambition L3 requires [data-pane='track-b']");
    return { present: true, ambition, failures };
  });

  if (!check.present || check.failures.length > 0) return check;
  const measureCanvasSnapshot = () =>
    page.evaluate(() => {
      const canvas = document.querySelector(".uxs-canvas");
      if (!canvas) return { canvasFound: false };
      const cRect = canvas.getBoundingClientRect();
      const spills = [];
      const crushed = [];
      const tableOverflows = [];
      for (const el of canvas.querySelectorAll(".uxs-kpi, .uxs-card, .uxs-kpi-val, button, h1, h2, h3")) {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        if (r.width === 0 || r.height === 0 || cs.display === "none") continue;
        if (r.right > cRect.right + 2) {
          spills.push({
            tag: el.tagName.toLowerCase(),
            text: (el.innerText || "").trim().slice(0, 28),
            right: Math.round(r.right),
            canvasRight: Math.round(cRect.right),
          });
        }
        if (!["auto", "scroll"].includes(cs.overflowX) && el.scrollWidth > el.clientWidth + 2) {
          let ignoreEmptyHitPseudo = false;
          if (el.matches("button, a") && cs.overflowX === "visible") {
            const isEmptyAbs = (ps) =>
              ps && ps.position === "absolute" && (ps.content === '""' || ps.content === '" "' || ps.content === "''");
            const isNonEmptyAbs = (ps) =>
              ps && ps.position === "absolute" && ps.content && ps.content !== "none" && ps.content !== "normal" && !isEmptyAbs(ps);
            const bPs = getComputedStyle(el, "::before");
            const aPs = getComputedStyle(el, "::after");
            if ((isEmptyAbs(bPs) || isEmptyAbs(aPs)) && !isNonEmptyAbs(bPs) && !isNonEmptyAbs(aPs)) {
              const er = el.getBoundingClientRect();
              const bL = parseFloat(cs.borderLeftWidth) || 0;
              const bR = parseFloat(cs.borderRightWidth) || 0;
              const rng = document.createRange();
              rng.selectNodeContents(el);
              const rr = rng.getBoundingClientRect();
              if (rr.width === 0 || (rr.right <= er.right - bR + 1 && rr.left >= er.left + bL - 1)) {
                ignoreEmptyHitPseudo = true;
              }
            }
          }
          if (!ignoreEmptyHitPseudo) {
            crushed.push({
              tag: el.tagName.toLowerCase(),
              text: (el.innerText || "").trim().slice(0, 28),
              scrollW: Math.round(el.scrollWidth),
              clientW: Math.round(el.clientWidth),
            });
          }
        }
      }
      for (const wrap of canvas.querySelectorAll(".uxs-table-wrap")) {
        const tbl = wrap.querySelector("table");
        if (!tbl) continue;
        const wr = wrap.getBoundingClientRect();
        if (wr.width > 0 && tbl.scrollWidth > wrap.clientWidth + 4) {
          tableOverflows.push({ tableW: Math.round(tbl.scrollWidth), wrapW: Math.round(wrap.clientWidth) });
        }
      }
      return {
        canvasFound: true,
        activeViewport: document.documentElement.getAttribute("data-uxs-viewport"),
        activeState: document.documentElement.getAttribute("data-uxs-state"),
        spills: spills.slice(0, 6),
        crushed: crushed.slice(0, 6),
        tableOverflows: tableOverflows.slice(0, 6),
      };
    });

  const views = check.ambition === "L3" ? ["before", "track-a", "track-b", "compare"] : ["before", "track-a", "compare"];
  for (const v of views) {
    const btn = await page.$(`[data-view="${v}"]`);
    if (!btn) {
      check.failures.push(`Missing view button during click check: [data-view="${v}"]`);
      continue;
    }
    await btn.click();
    const active = await page.evaluate(() => document.documentElement.getAttribute("data-uxs-view"));
    if (active !== v) check.failures.push(`Clicking [data-view="${v}"] set data-uxs-view="${active}"`);
    if (v === "track-b") {
      const tbVis = await page.evaluate(() => {
        const p = document.querySelector('[data-pane="track-b"]');
        if (!p) return false;
        const cs = getComputedStyle(p);
        const r = p.getBoundingClientRect();
        return cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0;
      });
      if (!tbVis) check.failures.push('Clicking [data-view="track-b"] did not make [data-pane="track-b"] visible');
    }
  }
  for (const th of ["dark", "light"]) {
    const thBtn = await page.$(`[data-ux-shell-toolbar] [data-theme="${th}"]`);
    if (!thBtn) continue;
    await thBtn.click();
    const curTh = await page.evaluate(() => ({
      dt: document.documentElement.getAttribute("data-theme"),
      dut: document.documentElement.getAttribute("data-uxs-theme"),
    }));
    if (curTh.dt !== th && curTh.dut !== th) {
      check.failures.push(`Clicking [data-theme="${th}"] set data-theme="${curTh.dt}", data-uxs-theme="${curTh.dut}"`);
    }
  }
  const pinsBtn = await page.$('#uxs-pins-btn, [data-uxs-group="pins"] button');
  let initialPinsOn = false;
  if (pinsBtn) {
    initialPinsOn = (await page.evaluate(() => document.documentElement.getAttribute("data-uxs-pins"))) === "on";
    if (!initialPinsOn) {
      await pinsBtn.click();
      const pinsOn = await page.evaluate(() => document.documentElement.getAttribute("data-uxs-pins"));
      if (pinsOn !== "on") check.failures.push("Clicking pins button did not toggle pins on");
    }
    const drawerOk = await page.evaluate(() => {
      const d = document.getElementById("uxs-drawer");
      if (!d) return { exists: false, visible: true };
      const cs = getComputedStyle(d);
      const r = d.getBoundingClientRect();
      return { exists: true, visible: cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0 };
    });
    if (drawerOk.exists && !drawerOk.visible) {
      check.failures.push("Enabling pins did not make #uxs-drawer visible");
    }
  }

  // Verify simulated viewport toggles (tablet 768px & mobile 390px) while Compare + Pins Drawer are both active
  const desktopWidth = await page.evaluate(() => window.innerWidth);
  for (const vp of ["tablet", "mobile"]) {
    const vpBtn = await page.$(`[data-vp-btn="${vp}"], [data-viewport="${vp}"]`);
    if (!vpBtn) {
      if (desktopWidth >= 1120) check.failures.push(`Missing simulated viewport switcher button for '${vp}'`);
      continue;
    }
    if (await vpBtn.isVisible().catch(() => false)) {
      await vpBtn.click();
      await waitForSettled(page, 80);
      const snap = await measureCanvasSnapshot();
      check.failures.push(...validateSimulatedViewportSnapshot(vp, snap));
    } else if (desktopWidth >= 1120) {
      check.failures.push(`Simulated viewport button '${vp}' is hidden on desktop (${desktopWidth}px)`);
    }
  }
  const desktopBtn = await page.$('[data-vp-btn="desktop"], [data-viewport="desktop"]');
  if (desktopBtn && (await desktopBtn.isVisible().catch(() => false))) await desktopBtn.click();
  if (pinsBtn) {
    if (initialPinsOn) {
      await pinsBtn.click();
      const pinsOff = await page.evaluate(() => document.documentElement.getAttribute("data-uxs-pins"));
      if (pinsOff === "on") check.failures.push("Clicking pins button did not toggle pins off");
      await pinsBtn.click();
      const pinsRestored = await page.evaluate(() => document.documentElement.getAttribute("data-uxs-pins"));
      if (pinsRestored !== "on") check.failures.push("Clicking pins button did not restore pins on");
    } else {
      await pinsBtn.click();
    }
  }
  const stateSel = await page.$("#uxs-state-select");
  if (stateSel) {
    for (const st of ["empty", "stress", "error"]) {
      await stateSel.selectOption(st);
      await waitForSettled(page, 60);
      if (st === "empty") {
        const curState = await page.evaluate(() => document.documentElement.getAttribute("data-uxs-state"));
        if (curState !== st) {
          check.failures.push(`Selecting #uxs-state-select="${st}" set data-uxs-state="${curState}"`);
        }
      } else {
        const snap = await measureCanvasSnapshot();
        check.failures.push(...validateShellStateSnapshot(st, snap));
      }
    }
  }
  return check;
  } finally {
    await page.evaluate((init) => {
      if (init.view) {
        const viewBtn = document.querySelector(`[data-uxs-group="view"] [data-view="${init.view}"], [data-view="${init.view}"]`);
        if (viewBtn instanceof HTMLElement) viewBtn.click();
        else document.documentElement.setAttribute("data-uxs-view", init.view);
      } else {
        document.documentElement.removeAttribute("data-uxs-view");
      }
      if (init.viewport) {
        const vpBtn = document.querySelector(`[data-uxs-group="viewport"] [data-vp-btn="${init.viewport}"], [data-uxs-group="viewport"] [data-viewport="${init.viewport}"]`);
        if (vpBtn instanceof HTMLElement) vpBtn.click();
        else document.documentElement.setAttribute("data-uxs-viewport", init.viewport);
      } else {
        document.documentElement.removeAttribute("data-uxs-viewport");
      }
      if (init.theme) {
        const thBtn = document.querySelector(`[data-ux-shell-toolbar] [data-theme="${init.theme}"]`);
        if (thBtn instanceof HTMLElement) thBtn.click();
        document.documentElement.setAttribute("data-theme", init.theme);
      } else {
        document.documentElement.removeAttribute("data-theme");
      }
      if (init.uxsTheme === null) document.documentElement.removeAttribute("data-uxs-theme");
      else document.documentElement.setAttribute("data-uxs-theme", init.uxsTheme);
      const sel = document.getElementById("uxs-state-select");
      if (sel && init.selectState !== null) {
        sel.value = init.selectState;
        sel.dispatchEvent(new Event("change", { bubbles: true }));
      }
      if (init.state === null) document.documentElement.removeAttribute("data-uxs-state");
      else document.documentElement.setAttribute("data-uxs-state", init.state);
      const curPins = document.documentElement.getAttribute("data-uxs-pins");
      const wantPinsOn = init.pins === "on";
      const curPinsOn = curPins === "on";
      if (curPinsOn !== wantPinsOn) {
        const pBtn = document.querySelector('#uxs-pins-btn, [data-uxs-group="pins"] button');
        if (pBtn instanceof HTMLElement) pBtn.click();
      }
      if (document.documentElement.getAttribute("data-uxs-pins") !== init.pins) {
        if (init.pins === null) document.documentElement.removeAttribute("data-uxs-pins");
        else document.documentElement.setAttribute("data-uxs-pins", init.pins);
      }
    }, initialAttrs).catch(() => {});
    await restoreScrollPosition(page, savedScroll);
  }
}

async function auditFilledButtonHoverContrast(page) {
  const hoverFails = [];
  const savedScroll = await captureScrollPosition(page);
  const btns = await page.$$('button[aria-pressed="true"], [data-primary-cta], button.primary');
  let maxReturnWaitMs = 0;
  let hoveredAny = false;
  try {
  for (const btn of btns.slice(0, 6)) {
    if (!(await btn.isVisible().catch(() => false))) continue;
    const preHover = await btn
      .evaluate((el) => {
        const isDisabled =
          Boolean(el.disabled) ||
          el.getAttribute("aria-disabled") === "true" ||
          Boolean(el.closest("fieldset[disabled], [aria-disabled='true']"));
        if (isDisabled) return { disabled: true, restingBgAlpha: 0, restTransMs: 0 };
        const parseDur = (str) =>
          String(str || "0s")
            .split(",")
            .map((tok) => {
              const s = tok.trim().toLowerCase();
              const n = parseFloat(s) || 0;
              return s.endsWith("ms") ? n : n * 1000;
            });
        const maxTransMs = (cs) => {
          const durs = parseDur(cs.transitionDuration);
          const dels = parseDur(cs.transitionDelay);
          let best = 0;
          const len = Math.max(durs.length, dels.length);
          for (let i = 0; i < len; i++) {
            const d = durs[i % durs.length] || 0;
            if (d > 0) best = Math.max(best, d + Math.max(0, dels[i % dels.length] || 0));
          }
          return best;
        };
        const cs = getComputedStyle(el);
        let alpha = 0;
        const m = (cs.backgroundColor || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
        if (m) alpha = m[4] === undefined ? 1 : Number(m[4]);
        else if (cs.backgroundColor && cs.backgroundColor !== "transparent") {
          const c = document.createElement("canvas");
          c.width = 1;
          c.height = 1;
          const ctx = c.getContext("2d", { willReadFrequently: true });
          ctx.fillStyle = "rgba(0,0,0,0)";
          ctx.fillStyle = cs.backgroundColor;
          ctx.fillRect(0, 0, 1, 1);
          alpha = ctx.getImageData(0, 0, 1, 1).data[3] / 255;
        }
        return { disabled: false, restingBgAlpha: alpha, restTransMs: maxTransMs(cs) };
      })
      .catch(() => ({ disabled: false, restingBgAlpha: 0, restTransMs: 0 }));
    if (preHover.disabled) continue;
    try {
      await btn.hover({ timeout: 2500 });
    } catch {
      continue;
    }
    hoveredAny = true;
    const hoverTransMs = await btn
      .evaluate((el) => {
        const parseDur = (str) =>
          String(str || "0s")
            .split(",")
            .map((tok) => {
              const s = tok.trim().toLowerCase();
              const n = parseFloat(s) || 0;
              return s.endsWith("ms") ? n : n * 1000;
            });
        const cs = getComputedStyle(el);
        const durs = parseDur(cs.transitionDuration);
        const dels = parseDur(cs.transitionDelay);
        let best = 0;
        const len = Math.max(durs.length, dels.length);
        for (let i = 0; i < len; i++) {
          const d = durs[i % durs.length] || 0;
          if (d > 0) best = Math.max(best, d + Math.max(0, dels[i % dels.length] || 0));
        }
        return best;
      })
      .catch(() => 0);
    const stepTransMs = Math.max(preHover.restTransMs || 0, hoverTransMs || 0);
    maxReturnWaitMs = Math.max(maxReturnWaitMs, stepTransMs);
    await waitForSettled(page, Math.min(1200, Math.max(180, stepTransMs + 40)));
    const res = await btn.evaluate((el, restingAlpha) => {
      let colorCtx = null;
      const parseRgba = (str) => {
        const m = (str || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
        if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
        if (!str || str === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
        if (!colorCtx) {
          const c = document.createElement("canvas");
          c.width = 1;
          c.height = 1;
          colorCtx = c.getContext("2d", { willReadFrequently: true });
        }
        colorCtx.globalCompositeOperation = "copy";
        colorCtx.fillStyle = "rgba(0,0,0,0)";
        colorCtx.fillStyle = str;
        colorCtx.fillRect(0, 0, 1, 1);
        const d = colorCtx.getImageData(0, 0, 1, 1).data;
        return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
      };
      const sourceOver = (src, dst) => {
        const sa = Math.max(0, Math.min(1, Number(src?.a ?? 0)));
        const da = Math.max(0, Math.min(1, Number(dst?.a ?? 0)));
        const outA = sa + da * (1 - sa);
        if (outA <= 1e-6) return { r: 0, g: 0, b: 0, a: 0 };
        return {
          r: (src.r * sa + dst.r * da * (1 - sa)) / outA,
          g: (src.g * sa + dst.g * da * (1 - sa)) / outA,
          b: (src.b * sa + dst.b * da * (1 - sa)) / outA,
          a: outA,
        };
      };
      const resolveCanvasBase = () => {
        const rootEl = document.documentElement;
        const bodyEl = document.body;
        const rootScheme = (getComputedStyle(rootEl).colorScheme || "").toLowerCase();
        const bodyScheme = (getComputedStyle(bodyEl || rootEl).colorScheme || "").toLowerCase();
        const effScheme = bodyScheme && bodyScheme !== "normal" ? bodyScheme : rootScheme;
        const explicitDark =
          rootEl.getAttribute("data-theme") === "dark" ||
          rootEl.getAttribute("data-uxs-theme") === "dark" ||
          rootEl.getAttribute("data-mode") === "dark" ||
          bodyEl?.getAttribute("data-theme") === "dark" ||
          bodyEl?.getAttribute("data-mode") === "dark" ||
          rootEl.classList.contains("dark") ||
          Boolean(bodyEl?.classList.contains("dark"));
        const explicitLight =
          rootEl.getAttribute("data-theme") === "light" ||
          rootEl.getAttribute("data-uxs-theme") === "light" ||
          rootEl.getAttribute("data-mode") === "light" ||
          bodyEl?.getAttribute("data-theme") === "light" ||
          bodyEl?.getAttribute("data-mode") === "light" ||
          rootEl.classList.contains("light") ||
          Boolean(bodyEl?.classList.contains("light"));
        const osDark = Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
        const dark =
          explicitDark ||
          (!explicitLight &&
            ((effScheme.includes("dark") && !effScheme.includes("light")) ||
              (effScheme.includes("dark") && effScheme.includes("light") && osDark)));
        return dark ? { r: 15, g: 23, b: 42, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
      };
      const buildChain = (node) => {
        const stack = [];
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const ccs = getComputedStyle(cur);
          const c = parseRgba(ccs.backgroundColor) || { r: 0, g: 0, b: 0, a: 0 };
          const val = parseFloat(ccs.opacity);
          const op = Number.isFinite(val) ? Math.max(0, Math.min(1, val)) : 1;
          const hasBackdrop = Boolean(ccs.backdropFilter && ccs.backdropFilter !== "none");
          const hasBgImg = Boolean(ccs.backgroundImage && ccs.backgroundImage !== "none");
          stack.push({ bg: c, op, hasComplex: hasBackdrop || hasBgImg });
          if (cur === document.documentElement) break;
          cur = cur.parentElement;
        }
        return stack.reverse();
      };
      const hasVisibleComplex = (chain, endIdx) => {
        for (let i = endIdx; i >= 0; i--) {
          if (chain[i].hasComplex) return true;
          if (chain[i].bg.a >= 0.999 && chain[i].op >= 0.999 && chain.slice(0, i).every((a) => a.op >= 0.999)) {
            return false;
          }
        }
        return false;
      };
      const resolveIsolated = (chain, canvasBase, leafPaint = null) => {
        if (!chain.length) return canvasBase;
        const render = (idx) => {
          const n = chain[idx];
          let paint = idx === chain.length - 1 && leafPaint ? leafPaint(n) : n.bg;
          if (idx < chain.length - 1) paint = sourceOver(render(idx + 1), paint);
          return { r: paint.r, g: paint.g, b: paint.b, a: Math.max(0, Math.min(1, paint.a * n.op)) };
        };
        return sourceOver(render(0), canvasBase);
      };
      const lum = ({ r, g, b }) => {
        const f = (v) => {
          const s = v / 255;
          return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const effectiveOpacity = (node) => {
        let op = 1;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const val = parseFloat(getComputedStyle(cur).opacity);
          if (Number.isFinite(val)) op *= Math.max(0, Math.min(1, val));
          if (op <= 0 || cur === document.documentElement) break;
          cur = cur.parentElement;
        }
        return op;
      };
      const cs = getComputedStyle(el);
      const effOp = effectiveOpacity(el);
      const rawBg = parseRgba(cs.backgroundColor);
      if (effOp === 0 || (restingAlpha < 0.1 && (!rawBg || rawBg.a < 0.1))) return null;
      const canvasBase = resolveCanvasBase();
      const textEls = [];
      const seenEls = new Set();
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let tn;
      while ((tn = walker.nextNode())) {
        if (!(tn.textContent || "").trim()) continue;
        const pe = tn.parentElement;
        if (!pe || seenEls.has(pe)) continue;
        seenEls.add(pe);
        textEls.push(pe);
      }
      if (textEls.length === 0) textEls.push(el);
      let worst = null;
      let worstNorm = Infinity;
      for (const tel of textEls) {
        const tcs = tel === el ? cs : getComputedStyle(tel);
        if (tcs.display === "none" || tcs.visibility === "hidden") continue;
        const tEffOp = tel === el ? effOp : effectiveOpacity(tel);
        if (tEffOp === 0) continue;
        const tr = tel.getBoundingClientRect();
        if ((tr.width <= 1 && tr.height <= 1) || (tcs.overflow === "hidden" && (tr.width <= 1 || tr.height <= 1))) continue;
        const rawTextFill = (tcs.webkitTextFillColor || tcs.getPropertyValue("-webkit-text-fill-color") || "").trim();
        const tfg = (rawTextFill && parseRgba(rawTextFill)) || parseRgba(tcs.color);
        if (!tfg || tfg.a === 0) continue;
        const chain = buildChain(tel);
        if (hasVisibleComplex(chain, chain.length - 1)) continue;
        const bg = resolveIsolated(chain, canvasBase);
        const effFg = resolveIsolated(chain, canvasBase, (n) => sourceOver(tfg, n.bg));
        const l1 = lum(effFg), l2 = lum(bg);
        const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        const fs = parseFloat(tcs.fontSize) || 14;
        const fw = parseInt(tcs.fontWeight, 10) || 400;
        const isLarge = fs >= 24 || (fs >= 18.66 && fw >= 700);
        const threshold = isLarge ? 3.0 : 4.5;
        const norm = ratio / threshold;
        if (norm < worstNorm) {
          worstNorm = norm;
          worst = {
            text: (tel.textContent || el.textContent || "").trim().slice(0, 30),
            ratio: Number(ratio.toFixed(2)),
            threshold,
          };
        }
      }
      return worst;
    }, preHover.restingBgAlpha || 0);
    if (res && res.ratio < res.threshold) hoverFails.push(res);
  }
  } finally {
    await page.mouse.move(0, 0).catch(() => {});
    if (hoveredAny && maxReturnWaitMs > 0) {
      await waitForSettled(page, Math.min(1500, Math.max(80, maxReturnWaitMs + 80))).catch(() => {});
    }
    await restoreScrollPosition(page, savedScroll);
  }
  return hoverFails;
}

/**
 * A1 (0.19): one finding model. Every per-state failure channel (geometry arrays, hover contrast, axe)
 * becomes findings with a ruleId, so no page can fail without saying which rule and which element.
 * Returns { findings, needsReview }; `gate: false` axe entries (best-practice) are Reflex and never fail the page.
 */
export function stateChannelFindings({ state, geom = {}, hoverFails = [], axeViolations = [], axeIncomplete = [] } = {}) {
  const out = [];
  const lbl = (i) => `${i.tag || "element"}${i.text ? ` "${i.text}"` : ""}`;
  const add = (ruleId, items, msg, tier = "floor") => {
    for (const i of items || []) {
      out.push({
        ruleId,
        tier,
        severity: tier === "floor" ? "error" : tier === "finish" ? "note" : "warning",
        engine: "dsaf",
        line: 1,
        ...(i && i.selector ? { selector: i.selector } : {}),
        states: [state],
        message: msg(i || {}),
      });
    }
  };
  if (geom.docOverflow > 0) add("dsaf/runtime-overflow", [{ selector: "html" }], () => `Document overflows the viewport horizontally by ${geom.docOverflow}px.`);
  if (geom.bodyOverflow > 0) add("dsaf/runtime-overflow", [{ selector: "body" }], () => `<body> overflows the viewport horizontally by ${geom.bodyOverflow}px.`);
  add("dsaf/runtime-overflow", geom.childOverflows, (i) => `${lbl(i)} content overflows its box (scrollWidth ${i.scrollW} > clientWidth ${i.clientW}).`);
  if (geom.headerBloat) add("dsaf/runtime-layout-clip", [{ selector: "header" }], () => "Header takes an excessive share of the mobile viewport height.");
  add("dsaf/runtime-layout-clip", geom.crushedBadges, (i) => `Badge ${lbl(i)} is crushed (${i.w}x${i.h}px).`);
  add("dsaf/runtime-layout-clip", geom.clippedTables, (i) => `Table "${i.headers || ""}" is clipped by ${i.overflowPx}px without a scroll container.`);
  add("dsaf/runtime-layout-clip", geom.inlineHeightMismatches, (i) => `Inline input (${i.inputH}px) and button (${i.buttonH}px) heights differ.`);
  add("dsaf/runtime-target-size", geom.smallTargets, (i) => `${lbl(i)} pointer target is ${i.w}x${i.h}px (minimum 24x24, WCAG 2.5.8).`);
  add("dsaf/runtime-target-size", geom.clippedTargets, (i) => `${lbl(i)} is clipped by the viewport edge (left ${i.left}, right ${i.right}, viewport ${i.vw}).`);
  add("dsaf/runtime-contrast", geom.borderFails, (i) => `${lbl(i)} control boundary contrast is ${i.ratio}:1 (needs 3:1, WCAG 1.4.11).`);
  add("dsaf/runtime-contrast", geom.labelledBorderLows, (i) => `${lbl(i)} border contrast is ${i.ratio}:1; the control is identified by its text label, so WCAG 1.4.11 does not require 3:1 here (advice).`, "finish");
  add("dsaf/runtime-disabled-contrast", geom.disabledLowContrast, (i) => `${lbl(i)} disabled label contrast is ${i.ratio}:1; under 3:1 the label is hard to read (disabled controls are exempt from WCAG 1.4.3, so this is advice).`, "reflex");
  add("dsaf/runtime-contrast", hoverFails, (i) => `${i.label || lbl(i)} hover-state text contrast is ${Number(i.ratio).toFixed(2)}:1 (needs ${i.threshold}:1).`);
  add("dsaf/runtime-focus-leak", geom.focusLeaks, (i) => `${lbl(i)} is focusable while visually hidden or inert.`);
  add("dsaf/no-layout-transition", geom.badTransitions, (i) => `${lbl(i)} transitions layout properties (${(i.props || []).join(", ")}).`);
  add("dsaf/no-hidden-at-rest", geom.hiddenAtRest, (i) => `${lbl(i)} is hidden at rest and only revealed by animation.`);
  add("dsaf/runtime-covered-text", geom.coveredText, (i) => `${lbl(i)} text is covered by ${i.coveredBy}.`);
  if (geom.rtlChecks && geom.rtlChecks.passed === false) {
    const r = geom.rtlChecks;
    add("dsaf/runtime-rtl", [{ selector: "html" }], () =>
      `RTL check failed: ${[r.missingDirRtl && "missing dir=rtl", r.arabicLetterSpacingViolations && `${r.arabicLetterSpacingViolations} letter-spacing on Arabic script`, r.physicalLeftAlignViolations && `${r.physicalLeftAlignViolations} physical left alignment`].filter(Boolean).join(", ")}.`);
  }
  for (const v of axeViolations || []) {
    const gate = v.gate !== false;
    const nodes = v.nodes && v.nodes.length ? v.nodes : [null];
    for (const sel of nodes) {
      out.push({
        ruleId: `axe/${v.id}`,
        tier: gate ? "floor" : "reflex",
        severity: gate ? "error" : "warning",
        engine: "axe",
        line: 1,
        ...(sel ? { selector: sel } : {}),
        ...(v.helpUrl ? { helpUri: v.helpUrl } : {}),
        ...(v.tags ? { tags: v.tags } : {}),
        states: [state],
        message: v.detail || v.help || `axe-core rule ${v.id} failed (${v.impact || "n/a"} impact).`,
      });
    }
  }
  const needsReview = (axeIncomplete || []).flatMap((v) =>
    (v.nodes && v.nodes.length ? v.nodes : [null]).map((sel) => ({
      ruleId: `axe/${v.id}`,
      engine: "axe",
      ...(sel ? { selector: sel } : {}),
      ...(v.helpUrl ? { helpUri: v.helpUrl } : {}),
      states: [state],
      message: v.help || `axe-core could not decide rule ${v.id}; review manually.`,
    }))
  );
  for (const i of geom.disabledContrastUndecided || []) {
    needsReview.push({ ruleId: "dsaf/runtime-disabled-contrast", engine: "dsaf", selector: i.selector, states: [state], message: `${lbl(i)} is disabled over a gradient, image or backdrop filter; its label contrast could not be computed, review manually.` });
  }
  return { findings: out, needsReview };
}

/** Merge per-state findings: same rule + element + message reported once, with every state it occurred in. */
export function mergeStateFindings(list) {
  const byKey = new Map();
  for (const f of list) {
    const key = `${f.ruleId}\u0000${f.selector || ""}\u0000${f.selector ? "" : f.message}`;
    const prev = byKey.get(key);
    if (prev) prev.states = [...new Set([...prev.states, ...f.states])];
    else byKey.set(key, { ...f });
  }
  return [...byKey.values()];
}

async function auditGeometryApcaInventoryAndSlop(page, isMobile, readOnly = false) {
  const raw = await page.evaluate((mobile) => {
    // Shortest stable CSS path for a finding: #id when unique, else tag:nth-of-type chain (max 5 levels).
    const selOf = (el) => {
      const parts = [];
      for (let cur = el, depth = 0; cur && cur.nodeType === 1 && depth < 5; cur = cur.parentElement, depth++) {
        if (cur.id && document.querySelectorAll("#" + CSS.escape(cur.id)).length === 1) {
          parts.unshift("#" + CSS.escape(cur.id));
          break;
        }
        const tag = cur.tagName.toLowerCase();
        if (tag === "html" || tag === "body") {
          parts.unshift(tag);
          break;
        }
        const sibs = cur.parentElement ? Array.from(cur.parentElement.children).filter((c) => c.tagName === cur.tagName) : [];
        parts.unshift(sibs.length > 1 ? `${tag}:nth-of-type(${sibs.indexOf(cur) + 1})` : tag);
      }
      return parts.join(" > ");
    };
    const DEV_OVERLAY_SEL =
      'nextjs-portal, vite-error-overlay, [data-nextjs-toast], [data-nextjs-dialog-overlay], #__next-build-indicator';
    const nextParent = (el) => {
      if (!el) return null;
      if (el.parentElement) return el.parentElement;
      const rn = typeof el.getRootNode === "function" ? el.getRootNode() : null;
      return rn && typeof ShadowRoot !== "undefined" && rn instanceof ShadowRoot ? rn.host : null;
    };
    const queryAllDeep = (selector, root = document) => {
      const out = [];
      const qSeen = new Set();
      const walk = (scope) => {
        if (!scope || typeof scope.querySelectorAll !== "function") return;
        for (const node of scope.querySelectorAll(selector)) {
          if (!qSeen.has(node)) {
            qSeen.add(node);
            out.push(node);
          }
        }
        for (const host of scope.querySelectorAll("*")) {
          if (host.shadowRoot) walk(host.shadowRoot);
        }
      };
      walk(root);
      return out;
    };
    const isInsideClosedDetails = (el) => {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const det = cur.closest("details:not([open])");
        if (!det) return false;
        const sum = cur.closest("summary");
        if (!(sum && sum.parentElement === det)) return true;
        cur = nextParent(det);
      }
      return false;
    };
    const isHiddenSubtree = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (isInsideClosedDetails(el)) return true;
      if (el.closest("[hidden]")) return true;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (getComputedStyle(cur).contentVisibility === "hidden") return true;
        if (cur === document.documentElement) break;
        cur = nextParent(cur);
      }
      return false;
    };
    let colorCtx = null;
    const parseColorToRgba = (str) => {
      const m = String(str || "").trim().match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)$/);
      if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
      if (!str || String(str).trim().toLowerCase() === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
      if (!colorCtx) {
        const c = document.createElement("canvas");
        c.width = 1;
        c.height = 1;
        colorCtx = c.getContext("2d", { willReadFrequently: true });
      }
      colorCtx.globalCompositeOperation = "copy";
      colorCtx.fillStyle = "rgba(0,0,0,0)";
      colorCtx.fillStyle = str;
      colorCtx.fillRect(0, 0, 1, 1);
      const d = colorCtx.getImageData(0, 0, 1, 1).data;
      return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
    };
    const extractGradientColorTokens = (bgImg, includeTransparent = false) => {
      const s = String(bgImg || "");
      const tokens = [];
      let i = 0;
      while (i < s.length) {
        const ch = s[i];
        if (ch === "#") {
          const hm = /^#[0-9a-fA-F]{3,8}\b/.exec(s.slice(i, i + 12));
          if (hm) {
            tokens.push(hm[0]);
            i += hm[0].length;
            continue;
          }
        }
        const prevCh = i > 0 ? s[i - 1] : "";
        if (i === 0 || !/[A-Za-z0-9_-]/.test(prevCh)) {
          const fm = /^(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch|color-mix|color)\(/i.exec(s.slice(i, i + 20));
          if (fm) {
            let j = i + fm[0].length;
            let depth = 1;
            let q = null;
            while (j < s.length && depth > 0) {
              const fc = s[j];
              if (q) {
                if (fc === "\\" && j + 1 < s.length) {
                  j += 2;
                  continue;
                }
                if (fc === q) q = null;
              } else if (fc === '"' || fc === "'") {
                q = fc;
              } else if (fc === "(") {
                depth++;
              } else if (fc === ")") {
                depth--;
              }
              j++;
            }
            if (depth === 0) {
              tokens.push(s.slice(i, j));
              i = j;
              continue;
            }
          }
          if (includeTransparent && /^transparent(?![A-Za-z0-9_-])/i.test(s.slice(i, i + 16))) {
            tokens.push("transparent");
            i += 11;
            continue;
          }
        }
        i++;
      }
      return tokens;
    };
    const sourceOver = (src, dst) => {
      const sa = Math.max(0, Math.min(1, Number(src?.a ?? 0)));
      const da = Math.max(0, Math.min(1, Number(dst?.a ?? 0)));
      const outA = sa + da * (1 - sa);
      if (outA <= 1e-6) return { r: 0, g: 0, b: 0, a: 0 };
      return {
        r: (src.r * sa + dst.r * da * (1 - sa)) / outA,
        g: (src.g * sa + dst.g * da * (1 - sa)) / outA,
        b: (src.b * sa + dst.b * da * (1 - sa)) / outA,
        a: outA,
      };
    };
    const lum = ({ r, g, b }) => {
      const f = (v) => {
        const s = v / 255;
        return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (c1, c2) => {
      const l1 = lum(c1), l2 = lum(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const resolveCanvasBase = () => {
      const rootEl = document.documentElement;
      const bodyEl = document.body;
      const rootScheme = (getComputedStyle(rootEl).colorScheme || "").toLowerCase();
      const bodyScheme = (getComputedStyle(bodyEl || rootEl).colorScheme || "").toLowerCase();
      const effScheme = bodyScheme && bodyScheme !== "normal" ? bodyScheme : rootScheme;
      const explicitDark =
        rootEl.getAttribute("data-theme") === "dark" ||
        rootEl.getAttribute("data-uxs-theme") === "dark" ||
        rootEl.getAttribute("data-mode") === "dark" ||
        bodyEl?.getAttribute("data-theme") === "dark" ||
        bodyEl?.getAttribute("data-mode") === "dark" ||
        rootEl.classList.contains("dark") ||
        Boolean(bodyEl?.classList.contains("dark"));
      const explicitLight =
        rootEl.getAttribute("data-theme") === "light" ||
        rootEl.getAttribute("data-uxs-theme") === "light" ||
        rootEl.getAttribute("data-mode") === "light" ||
        bodyEl?.getAttribute("data-theme") === "light" ||
        bodyEl?.getAttribute("data-mode") === "light" ||
        rootEl.classList.contains("light") ||
        Boolean(bodyEl?.classList.contains("light"));
      const osDark = Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
      const darkDefault =
        explicitDark ||
        (!explicitLight &&
          ((effScheme.includes("dark") && !effScheme.includes("light")) ||
            (effScheme.includes("dark") && effScheme.includes("light") && osDark)));
      return darkDefault ? { r: 15, g: 23, b: 42, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
    };
    const canvasBase = resolveCanvasBase();
    const buildChain = (el) => {
      const stack = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const ccs = getComputedStyle(cur);
        const c = parseColorToRgba(ccs.backgroundColor) || { r: 0, g: 0, b: 0, a: 0 };
        const val = parseFloat(ccs.opacity);
        const op = Number.isFinite(val) ? Math.max(0, Math.min(1, val)) : 1;
        const hasBackdrop = Boolean(ccs.backdropFilter && ccs.backdropFilter !== "none");
        const hasBgImg = Boolean(ccs.backgroundImage && ccs.backgroundImage !== "none");
        stack.push({ bg: c, op, hasComplex: hasBackdrop || hasBgImg });
        if (cur === document.documentElement) break;
        cur = nextParent(cur);
      }
      return stack.reverse();
    };
    const hasVisibleComplex = (chain, endIdx) => {
      for (let i = endIdx; i >= 0; i--) {
        if (chain[i].hasComplex) return true;
        if (chain[i].bg.a >= 0.999 && chain[i].op >= 0.999 && chain.slice(0, i).every((a) => a.op >= 0.999)) {
          return false;
        }
      }
      return false;
    };
    const resolveIsolated = (chain, base, leafPaint = null) => {
      if (!chain.length) return base;
      const render = (idx) => {
        const n = chain[idx];
        let paint = idx === chain.length - 1 && leafPaint ? leafPaint(n) : n.bg;
        if (idx < chain.length - 1) paint = sourceOver(render(idx + 1), paint);
        return { r: paint.r, g: paint.g, b: paint.b, a: Math.max(0, Math.min(1, paint.a * n.op)) };
      };
      return sourceOver(render(0), base);
    };
    const effectiveOpacity = (node) => {
      let op = 1;
      let cur = node;
      while (cur && cur.nodeType === 1) {
        const val = parseFloat(getComputedStyle(cur).opacity);
        if (Number.isFinite(val)) op *= Math.max(0, Math.min(1, val));
        if (op <= 0 || cur === document.documentElement) break;
        cur = nextParent(cur);
      }
      return op;
    };
    const visible = (el) => {
      if (el.matches(DEV_OVERLAY_SEL) || el.closest(DEV_OVERLAY_SEL) || el.closest("[inert]") || isHiddenSubtree(el)) return false;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || effectiveOpacity(el) === 0) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      if (
        el.closest('[aria-hidden="true"]') &&
        (r.right <= 0 || r.left >= window.innerWidth || r.bottom <= 0 || r.top >= window.innerHeight)
      ) {
        return false;
      }
      if (cs.clipPath && /inset\(\s*(?:50|100)%[^)]*\)/i.test(cs.clipPath)) return false;
      if ((cs.position === "absolute" || cs.position === "fixed") && cs.clip && cs.clip !== "auto") {
        const cm = /^rect\(\s*([-+]?[\d.]+)(?:px)?\s*,\s*([-+]?[\d.]+)(?:px)?\s*,\s*([-+]?[\d.]+)(?:px)?\s*,\s*([-+]?[\d.]+)(?:px)?\s*\)$/i.exec(
          cs.clip.trim()
        );
        if (cm && (parseFloat(cm[2]) <= parseFloat(cm[4]) || parseFloat(cm[3]) <= parseFloat(cm[1]))) {
          return false;
        }
      }
      if (r.width <= 1.5 && r.height <= 1.5 && cs.overflow === "hidden") return false;
      return true;
    };

    const vw = window.innerWidth;
    const docOverflow = Math.max(0, Math.round(document.documentElement.scrollWidth - vw));
    const bodyOverflow = document.body ? Math.max(0, Math.round(document.body.scrollWidth - vw)) : 0;

    const childOverflows = [];
    const childOverflowEls = new Set();
    for (const el of document.querySelectorAll("td, th, button, a, .uxs-canvas, .uxs-pane")) {
      if (!visible(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.overflowX === "auto" || cs.overflowX === "scroll") continue;
      if (el.scrollWidth > el.clientWidth + 1) {
        let ignoreEmptyHitPseudo = false;
        if (el.matches("button, a") && cs.overflowX === "visible") {
          const isEmptyAbs = (ps) =>
            ps && ps.position === "absolute" && (ps.content === '""' || ps.content === '" "' || ps.content === "''");
          const isNonEmptyAbs = (ps) =>
            ps && ps.position === "absolute" && ps.content && ps.content !== "none" && ps.content !== "normal" && !isEmptyAbs(ps);
          const bPs = getComputedStyle(el, "::before");
          const aPs = getComputedStyle(el, "::after");
          if ((isEmptyAbs(bPs) || isEmptyAbs(aPs)) && !isNonEmptyAbs(bPs) && !isNonEmptyAbs(aPs)) {
            const er = el.getBoundingClientRect();
            const bL = parseFloat(cs.borderLeftWidth) || 0;
            const bR = parseFloat(cs.borderRightWidth) || 0;
            const rng = document.createRange();
            rng.selectNodeContents(el);
            const rr = rng.getBoundingClientRect();
            if (rr.width === 0 || (rr.right <= er.right - bR + 1 && rr.left >= er.left + bL - 1)) {
              ignoreEmptyHitPseudo = true;
            }
          }
        }
        if (!ignoreEmptyHitPseudo) {
          childOverflowEls.add(el);
          childOverflows.push({ selector: selOf(el), tag: el.tagName.toLowerCase(), text: (el.textContent || "").trim().slice(0, 40), scrollW: el.scrollWidth, clientW: el.clientWidth });
        }
      }
    }

    const smallTargets = [];
    const smallTargets44 = [];
    const clippedTargets = [];
    const borderFails = [];
    const labelledBorderLows = [];
    const disabledLowContrast = [];
    const disabledContrastUndecided = [];
    // B5: the UA's own disabled colours for a native control, read from a pristine control inside a shadow root
    // (author rules do not reach it). A disabled control that still has them was not styled by the page.
    const uaDisabledPaint = new Map();
    const uaDisabledPaintOf = (tag) => {
      if (!/^(button|input|select|textarea)$/.test(tag)) return null;
      if (!uaDisabledPaint.has(tag)) {
        const host = document.createElement("div");
        const ref = document.createElement(tag);
        ref.disabled = true;
        host.attachShadow({ mode: "open" }).appendChild(ref);
        document.documentElement.appendChild(host);
        const rcs = getComputedStyle(ref);
        uaDisabledPaint.set(tag, `${rcs.color}|${rcs.backgroundColor}`);
        host.remove();
      }
      return uaDisabledPaint.get(tag);
    };
    const badTransitions = [];
    const buttonShapes = [];
    const inputShapes = [];
    const clipsChild = (ov) => ov === "hidden" || ov === "clip" || ov === "auto" || ov === "scroll";
    const isFixedContainingBlock = (cs) =>
      cs.transform !== "none" ||
      (cs.translate && cs.translate !== "none") ||
      (cs.scale && cs.scale !== "none") ||
      (cs.rotate && cs.rotate !== "none") ||
      cs.filter !== "none" ||
      cs.perspective !== "none" ||
      cs.backdropFilter !== "none" ||
      /\b(?:transform|translate|scale|rotate|filter|perspective)\b/.test(cs.willChange || "") ||
      /\b(?:paint|layout|strict|content)\b/.test(cs.contain || "");

    const isDisabledControl = (node) =>
      Boolean(node?.disabled) ||
      node?.getAttribute?.("aria-disabled") === "true" ||
      Boolean(node?.closest?.("button[disabled], input[disabled], select[disabled], textarea[disabled], fieldset[disabled], [aria-disabled='true']"));
    const isInlineProseLink = (node, styleObj) => {
      if (node.tagName !== "A" || styleObj.display !== "inline") return false;
      if (node.closest("nav, [role='navigation'], header, [role='menubar'], [role='menu'], [role='tablist']")) return false;
      const proseBlock = node.closest("p, li, td, dd, blockquote, figcaption");
      if (!proseBlock) return false;
      const totalText = (proseBlock.textContent || "").replace(/\s+/g, " ").trim();
      const linkText = (node.textContent || "").replace(/\s+/g, " ").trim();
      if (!totalText || !linkText) return false;
      const clone = proseBlock.cloneNode(true);
      for (const a of Array.from(clone.querySelectorAll("a"))) a.remove();
      const nonLinkText = (clone.textContent || "").replace(/\s+/g, " ").trim();
      return nonLinkText.length >= 2;
    };
    const interactiveTargets = queryAllDeep('button, a[href], input, select, textarea, label[for], [role="button"], [role="tab"]');
    const mobileInteractiveBoxes = [];
    if (mobile) {
      for (const node of interactiveTargets) {
        if (!visible(node)) continue;
        const ncs = getComputedStyle(node);
        if (node.tagName === "LABEL" && ncs.borderTopWidth === "0px") continue;
        const nr = node.getBoundingClientRect();
        if (nr.width > 0 && nr.height > 0) mobileInteractiveBoxes.push({ el: node, rect: nr });
      }
    }
    const clears24PxSpacing = (node, r) => {
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      for (const other of mobileInteractiveBoxes) {
        if (other.el === node || other.el.contains(node) || node.contains(other.el)) continue;
        const or = other.rect;
        const closestX = Math.max(or.left, Math.min(cx, or.right));
        const closestY = Math.max(or.top, Math.min(cy, or.bottom));
        if (Math.hypot(cx - closestX, cy - closestY) < 11.99) return false;
        if (or.width < 23.99 || or.height < 23.99) {
          const ocx = or.left + or.width / 2;
          const ocy = or.top + or.height / 2;
          if (Math.hypot(cx - ocx, cy - ocy) < 23.99) return false;
        }
      }
      return true;
    };
    for (const el of interactiveTargets) {
      if (!visible(el)) continue;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const shape = {
        height: r.height,
        radius: parseFloat(cs.borderTopLeftRadius) || 0,
        fontSize: parseFloat(cs.fontSize) || 14,
        borderWidth: parseFloat(cs.borderTopWidth) || 0,
        label: (el.textContent || el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.tagName).trim().slice(0, 24),
      };
      if (el.tagName === "BUTTON" || el.getAttribute("role") === "button") buttonShapes.push(shape);
      else if (el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA") inputShapes.push(shape);

      const transDurs = (cs.transitionDuration || "0s").split(",").map((s) => parseFloat(s.trim()) || 0);
      const transProps = (cs.transitionProperty || "").split(",").map((s) => s.trim().toLowerCase());
      const forbidden = transProps.filter(
        (p, idx) => ["all", "width", "height", "top", "left"].includes(p) && (transDurs[idx % transDurs.length] || 0) > 0
      );
      if (forbidden.length > 0) badTransitions.push({ selector: selOf(el), tag: el.tagName.toLowerCase(), text: shape.label, props: [...new Set(forbidden)] });

      if (mobile) {
        let inHorizontalScroller = false;
        for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
          const pcs = getComputedStyle(p);
          if ((pcs.overflowX === "auto" || pcs.overflowX === "scroll") && p.scrollWidth > p.clientWidth + 1) {
            const pr = p.getBoundingClientRect();
            inHorizontalScroller = pr.left >= -0.5 && pr.right <= vw + 0.5;
            break;
          }
        }
        // Entirely off-screen = deliberately parked (skip link shown on focus), not clipped (B4).
        const fullyOffscreen = r.right <= 0 || r.left >= vw;
        if (!inHorizontalScroller && !fullyOffscreen && (r.right > vw + 0.5 || r.left < -0.5)) {
          clippedTargets.push({ selector: selOf(el), tag: el.tagName.toLowerCase(), text: shape.label, left: Number(r.left.toFixed(1)), right: Number(r.right.toFixed(1)), vw });
        }
        if ((el.tagName !== "LABEL" || cs.borderTopWidth !== "0px") && !isInlineProseLink(el, cs)) {
          const domTransformScale = (styleObj) => {
            let sx = 1;
            let sy = 1;
            const tf = String(styleObj?.transform || "").trim();
            if (tf && tf.toLowerCase() !== "none") {
              for (const tok of tf.match(/(?:matrix3d|matrix|scale3d|scaleX|scaleY|scale)\([^)]+\)/gi) || []) {
                const openP = tok.indexOf("(");
                const argStr = openP !== -1 ? tok.slice(openP + 1, -1) : "";
                const rawTokens = argStr.match(/[-+]?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?%?/gi) || [];
                const vals = rawTokens
                  .map((rawTok) => (rawTok.endsWith("%") ? parseFloat(rawTok) / 100 : parseFloat(rawTok)))
                  .filter(Number.isFinite);
                if (/^matrix3d\(/i.test(tok) && vals.length >= 7) {
                  sx *= Math.hypot(vals[0], vals[1], vals[2]);
                  sy *= Math.hypot(vals[4], vals[5], vals[6]);
                } else if (/^matrix\(/i.test(tok) && vals.length >= 4) {
                  sx *= Math.hypot(vals[0], vals[1]);
                  sy *= Math.hypot(vals[2], vals[3]);
                } else if (/^scale3d\(/i.test(tok) && vals.length >= 2) {
                  sx *= Math.abs(vals[0]);
                  sy *= Math.abs(vals[1]);
                } else if (/^scalex\(/i.test(tok) && vals.length >= 1) {
                  sx *= Math.abs(vals[0]);
                } else if (/^scaley\(/i.test(tok) && vals.length >= 1) {
                  sy *= Math.abs(vals[0]);
                } else if (/^scale\(/i.test(tok) && vals.length >= 1) {
                  sx *= Math.abs(vals[0]);
                  sy *= Math.abs(vals.length >= 2 ? vals[1] : vals[0]);
                }
              }
            }
            const sc = String(styleObj?.scale || "").trim();
            if (sc && sc.toLowerCase() !== "none") {
              const parts = sc.split(/\s+/).map((p) => (p.endsWith("%") ? parseFloat(p) / 100 : parseFloat(p))).filter(Number.isFinite);
              if (parts.length === 1) {
                sx *= Math.abs(parts[0]);
                sy *= Math.abs(parts[0]);
              } else if (parts.length >= 2) {
                sx *= Math.abs(parts[0]);
                sy *= Math.abs(parts[1]);
              }
            }
            return { sx: Number.isFinite(sx) ? sx : 1, sy: Number.isFinite(sy) ? sy : 1 };
          };
          const isSingleBox = el.offsetWidth > 0 && el.offsetHeight > 0 && cs.display !== "inline" && el.getClientRects().length === 1;
          const fallbackHostScale = domTransformScale(cs);
          const hostSx = isSingleBox ? r.width / el.offsetWidth : fallbackHostScale.sx;
          const hostSy = isSingleBox ? r.height / el.offsetHeight : fallbackHostScale.sy;
          const layoutW = isSingleBox ? el.offsetWidth : hostSx > 0 ? r.width / hostSx : r.width;
          const layoutH = isSingleBox ? el.offsetHeight : hostSy > 0 ? r.height / hostSy : r.height;
          const candidates = [{ w: r.width, h: r.height }];
          if (el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA") {
            const lblSet = new Set(Array.from(el.labels || []));
            const wrapLbl = typeof el.closest === "function" ? el.closest("label") : null;
            if (wrapLbl) lblSet.add(wrapLbl);
            for (const lbl of lblSet) {
              if (!lbl || lbl === el || lbl.control !== el || !visible(lbl)) continue;
              if (String(getComputedStyle(lbl).pointerEvents || "").toLowerCase() === "none") continue;
              const lr = lbl.getBoundingClientRect();
              if (lr.width > 0 && lr.height > 0) candidates.push({ w: lr.width, h: lr.height });
            }
          }
          const hostIsCb = cs.position !== "static" || isFixedContainingBlock(cs);
          const toPseudoPx = (val, refPx) => {
            const s = String(val || "").trim().toLowerCase();
            if (!s || s === "auto" || s === "none") return 0;
            if (s.endsWith("%")) return ((parseFloat(s) || 0) / 100) * Number(refPx || 0);
            if (s.endsWith("px")) return parseFloat(s) || 0;
            return 0;
          };
          const isExplicitSize = (val) => {
            const s = String(val ?? "").trim().toLowerCase();
            return Boolean(s && s !== "auto" && s !== "none");
          };
          for (const pseudo of ["::before", "::after"]) {
            const ps = getComputedStyle(el, pseudo);
            if (!ps || !ps.content || ps.content === "none" || ps.content === "normal") continue;
            if (ps.position !== "absolute") continue;
            if (String(ps.display || "").toLowerCase() === "none" || String(ps.display || "").toLowerCase() === "contents" || String(ps.visibility || "").toLowerCase() === "hidden") continue;
            if (String(ps.pointerEvents || "").toLowerCase() === "none") continue;
            const hasAnyInset = ps.top !== "auto" || ps.right !== "auto" || ps.bottom !== "auto" || ps.left !== "auto";
            if (!hostIsCb && hasAnyInset) continue;
            const psScale = domTransformScale(ps);
            const hasExplicitW = isExplicitSize(ps.width);
            const hasExplicitH = isExplicitSize(ps.height);
            const refW = hostIsCb ? layoutW : 0;
            const refH = hostIsCb ? layoutH : 0;
            const minW = toPseudoPx(ps.minWidth, refW);
            const minH = toPseudoPx(ps.minHeight, refH);
            const pw = Math.max(hasExplicitW ? toPseudoPx(ps.width, refW) : 0, minW);
            const ph = Math.max(hasExplicitH ? toPseudoPx(ps.height, refH) : 0, minH);
            const isContentBox = String(ps.boxSizing || "content-box").toLowerCase() !== "border-box";
            const padL = Math.max(0, toPseudoPx(ps.paddingLeft, refW));
            const padR = Math.max(0, toPseudoPx(ps.paddingRight, refW));
            const padT = Math.max(0, toPseudoPx(ps.paddingTop, refW));
            const padB = Math.max(0, toPseudoPx(ps.paddingBottom, refW));
            const bW = (wProp, sProp) => {
              const bs = String(ps[sProp] || "").toLowerCase();
              return bs === "none" || bs === "hidden" ? 0 : Math.max(0, toPseudoPx(ps[wProp], refW));
            };
            const extraW = padL + padR + bW("borderLeftWidth", "borderLeftStyle") + bW("borderRightWidth", "borderRightStyle");
            const extraH = padT + padB + bW("borderTopWidth", "borderTopStyle") + bW("borderBottomWidth", "borderBottomStyle");
            const hasHorizPair = ps.left !== "auto" && ps.right !== "auto";
            const hasVertPair = ps.top !== "auto" && ps.bottom !== "auto";
            const insetW = hostIsCb && !hasExplicitW && hasHorizPair ? Math.max(0, layoutW - toPseudoPx(ps.left, layoutW) - toPseudoPx(ps.right, layoutW)) : 0;
            const insetH = hostIsCb && !hasExplicitH && hasVertPair ? Math.max(0, layoutH - toPseudoPx(ps.top, layoutH) - toPseudoPx(ps.bottom, layoutH)) : 0;
            const boxW = hasExplicitW
              ? isContentBox
                ? pw + extraW
                : Math.max(pw, extraW)
              : Math.max(insetW, isContentBox ? minW + extraW : Math.max(minW, extraW), extraW);
            const boxH = hasExplicitH
              ? isContentBox
                ? ph + extraH
                : Math.max(ph, extraH)
              : Math.max(insetH, isContentBox ? minH + extraH : Math.max(minH, extraH), extraH);
            let cEffW = boxW * psScale.sx * hostSx;
            let cEffH = boxH * psScale.sy * hostSy;
            const containClips = /\b(?:paint|strict|content)\b/.test(cs.contain || "");
            if (hostIsCb) {
              if (containClips || clipsChild(cs.overflowX)) cEffW = Math.min(cEffW, r.width);
              if (containClips || clipsChild(cs.overflowY)) cEffH = Math.min(cEffH, r.height);
            }
            if (cEffH >= Math.min(r.height, 44) && cEffW >= Math.min(r.width, 44)) {
              candidates.push({ w: cEffW, h: cEffH });
            }
          }
          let bestHit = candidates[0];
          for (const cand of candidates.slice(1)) {
            const candPass = cand.w >= 43.99 && cand.h >= 43.99;
            const bestPass = bestHit.w >= 43.99 && bestHit.h >= 43.99;
            if (candPass !== bestPass) {
              if (candPass) bestHit = cand;
              continue;
            }
            const candMin = Math.min(cand.w, cand.h);
            const bestMin = Math.min(bestHit.w, bestHit.h);
            if (candMin > bestMin + 0.01 || (Math.abs(candMin - bestMin) <= 0.01 && cand.w * cand.h > bestHit.w * bestHit.h)) {
              bestHit = cand;
            }
          }
          const effW = bestHit.w;
          const effH = bestHit.h;
          if (effW < 43.99 || effH < 43.99) {
            smallTargets44.push({
              tag: el.tagName.toLowerCase(),
              text: shape.label,
              w: Number(effW.toFixed(1)),
              h: Number(effH.toFixed(1)),
              ...(childOverflowEls.has(el) ? { overlapsChildOverflow: true } : {}),
            });
          }
          if (effW < 23.99 || effH < 23.99) {
            // B4a: WCAG 2.5.8 "Spacing" exception applies to every undersized target, not only to nav/list links:
            // it passes when a 24px circle centred on it touches no other target and no other undersized target's circle.
            if (!clears24PxSpacing(el, r)) {
              smallTargets.push({
                selector: selOf(el),
                tag: el.tagName.toLowerCase(),
                text: shape.label,
                w: Number(effW.toFixed(1)),
                h: Number(effH.toFixed(1)),
                ...(childOverflowEls.has(el) ? { overlapsChildOverflow: true } : {}),
              });
            }
          }
        }
      }

      if (!isDisabledControl(el)) {
        const visibleBorderSides = [];
        for (const side of ["Top", "Right", "Bottom", "Left"]) {
          const bW = parseFloat(cs[`border${side}Width`]) || 0;
          const bStyle = (cs[`border${side}Style`] || "").toLowerCase();
          const bCol = parseColorToRgba(cs[`border${side}Color`]);
          if (bW >= 1 && bStyle !== "none" && bStyle !== "hidden" && bCol && bCol.a > 0) {
            visibleBorderSides.push(bCol);
          }
        }
        if (visibleBorderSides.length > 0) {
          const elChain = buildChain(el);
          const clip = (cs.backgroundClip || "border-box").split(",")[0].trim().toLowerCase();
          const selfFillNode = elChain[elChain.length - 1];
          const hasTranslucentSelfComplex = visibleBorderSides.some(
            (bc) => bc.a < 0.999 && clip !== "padding-box" && clip !== "content-box" && Boolean(selfFillNode?.hasComplex)
          );
          const hasComplexBackdrop = hasVisibleComplex(elChain, elChain.length - 2) || hasTranslucentSelfComplex;
          if (!hasComplexBackdrop) {
            const parentBg = resolveIsolated(elChain.slice(0, -1), canvasBase);
            const sideCrs = visibleBorderSides.map((bc) => {
              const effBorder = resolveIsolated(elChain, canvasBase, (n) =>
                clip === "padding-box" || clip === "content-box" ? bc : sourceOver(bc, n.bg)
              );
              return ratio(effBorder, parentBg);
            });
            const bestBorderCr = Math.max(...sideCrs);
            const selfHasBackdrop = Boolean(cs.backdropFilter && cs.backdropFilter !== "none");
            const selfHasBgImg = Boolean(cs.backgroundImage && cs.backgroundImage !== "none");
            let selfBgCr = 1;
            if (selfFillNode && !selfHasBackdrop) {
              if (!selfHasBgImg && selfFillNode.bg && selfFillNode.bg.a > 0) {
                selfBgCr = ratio(resolveIsolated(elChain, canvasBase), parentBg);
              } else if (selfHasBgImg && !/url\(/i.test(cs.backgroundImage || "")) {
                const tokens = extractGradientColorTokens(cs.backgroundImage || "", true);
                const stops = [];
                for (const tok of tokens) {
                  const c = parseColorToRgba(tok);
                  if (c) stops.push(c);
                }
                if (stops.length > 0 && stops.every((c) => c.a >= 0.75)) {
                  selfBgCr = Math.min(
                    ...stops.map((sc) => ratio(resolveIsolated(elChain, canvasBase, (n) => sourceOver(sc, n.bg)), parentBg))
                  );
                } else if (selfFillNode.bg && selfFillNode.bg.a >= 0.9) {
                  selfBgCr = ratio(resolveIsolated(elChain, canvasBase), parentBg);
                }
              }
            }
            if (bestBorderCr < 3.0 && selfBgCr < 3.0) {
              // B4: WCAG 1.4.11 asks for boundary contrast only where the boundary is what identifies the control.
              // A control with its own text label is identified by that text (1.4.3), so its faint border is advice.
              const hasTextLabel = !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) && (el.innerText || "").trim().length > 0;
              (hasTextLabel ? labelledBorderLows : borderFails).push({ selector: selOf(el), tag: el.tagName.toLowerCase(), text: shape.label, ratio: Number(bestBorderCr.toFixed(2)) });
            }
          }
        }
      } else {
        // B5: disabled controls are exempt from WCAG 1.4.3, but a page-styled label under 3:1 is hard to read at all.
        const tag = el.tagName.toLowerCase();
        const label = (el.innerText || el.value || "").trim();
        const fg = parseColorToRgba(cs.color);
        if (label && fg && fg.a > 0 && `${cs.color}|${cs.backgroundColor}` !== uaDisabledPaintOf(tag)) {
          const elChain = buildChain(el);
          const item = { selector: selOf(el), tag, text: shape.label };
          if (hasVisibleComplex(elChain, elChain.length - 1)) disabledContrastUndecided.push(item);
          else {
            const cr = ratio(resolveIsolated(elChain, canvasBase, (n) => sourceOver(fg, n.bg)), resolveIsolated(elChain, canvasBase));
            if (cr < 3.0) disabledLowContrast.push({ ...item, ratio: Number(cr.toFixed(2)) });
          }
        }
      }
    }

    // Collect visible text samples for APCA-W3 evaluation in Node
    const hasDirectTextNode = (el) =>
      Array.from(el?.childNodes || []).some((n) => n.nodeType === 3 && (n.textContent || "").trim().length > 0);
    const textSamples = [];
    for (const el of queryAllDeep("h1, h2, h3, p, a, button, label, td, li, span")) {
      if (textSamples.length >= 60 || !visible(el) || isDisabledControl(el)) continue;
      if (!hasDirectTextNode(el)) continue;
      const cs = getComputedStyle(el);
      const effOp = effectiveOpacity(el);
      const rawTextFill = (cs.webkitTextFillColor || cs.getPropertyValue("-webkit-text-fill-color") || "").trim();
      const fg = (rawTextFill && parseColorToRgba(rawTextFill)) || parseColorToRgba(cs.color);
      if (!fg || fg.a === 0 || effOp <= 0) continue;
      const elChain = buildChain(el);
      if (hasVisibleComplex(elChain, elChain.length - 1)) continue;
      const bg = resolveIsolated(elChain, canvasBase);
      const effFg = resolveIsolated(elChain, canvasBase, (n) => sourceOver(fg, n.bg));
      const fs = parseFloat(cs.fontSize) || 16;
      const fw = parseInt(cs.fontWeight, 10) || 400;
      textSamples.push({
        label: `${el.tagName.toLowerCase()}("${(el.textContent || "").trim().slice(0, 24)}")`,
        fg: [Math.round(effFg.r), Math.round(effFg.g), Math.round(effFg.b)],
        bg: [Math.round(bg.r), Math.round(bg.g), Math.round(bg.b)],
        isLarge: fs >= 24 || (fs >= 18.66 && fw >= 700),
      });
    }

    const focusLeaks = [];
    const leakedNodes = new Set();
    const FOCUSABLE_SEL =
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    for (const c of document.querySelectorAll('[aria-hidden="true"], [data-drawer="closed"]')) {
      const cs = getComputedStyle(c);
      if (cs.display === "none" || cs.visibility === "hidden" || isHiddenSubtree(c) || c.closest("[inert], fieldset[disabled]")) continue;
      const candidates = c.matches(FOCUSABLE_SEL)
        ? [c, ...c.querySelectorAll(FOCUSABLE_SEL)]
        : [...c.querySelectorAll(FOCUSABLE_SEL)];
      for (const t of candidates) {
        if (leakedNodes.has(t) || t.hasAttribute("disabled") || isHiddenSubtree(t) || t.closest("[inert], fieldset[disabled]")) continue;
        const rawTi = t.getAttribute("tabindex");
        if (rawTi !== null) {
          const ti = Number.parseInt(rawTi.trim(), 10);
          if (Number.isFinite(ti) && ti < 0) continue;
          if (!Number.isFinite(ti) && !t.matches("a[href], button, input, select, textarea")) continue;
        }
        const tcs = getComputedStyle(t);
        if (tcs.display !== "none" && tcs.visibility !== "hidden" && t.getClientRects().length > 0) {
          leakedNodes.add(t);
          focusLeaks.push({ selector: selOf(t), tag: t.tagName.toLowerCase(), text: (t.textContent || "").trim().slice(0, 24) });
        }
      }
    }

    const hiddenAtRest = [];
    for (const el of document.querySelectorAll("main section, main article, main h1, main h2, main h3, .uxs-canvas > *")) {
      if (el.matches(DEV_OVERLAY_SEL) || el.closest(DEV_OVERLAY_SEL) || el.closest("[inert]") || isHiddenSubtree(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const r = el.getBoundingClientRect();
      if (r.width > 20 && r.height > 20 && parseFloat(cs.opacity) === 0) {
        hiddenAtRest.push({ selector: selOf(el), tag: el.tagName.toLowerCase(), text: (el.textContent || "").trim().slice(0, 28) });
      }
    }

    const inlineHeightMismatches = [];
    for (const inp of document.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"])')) {
      if (!visible(inp)) continue;
      const next = inp.nextElementSibling;
      if (!next || next.tagName !== "BUTTON" || !visible(next)) continue;
      const r1 = inp.getBoundingClientRect();
      const r2 = next.getBoundingClientRect();
      if (Math.abs(r1.top - r2.top) < 12 && Math.abs(r1.height - r2.height) > 2) {
        inlineHeightMismatches.push({ inputH: Number(r1.height.toFixed(1)), buttonH: Number(r2.height.toFixed(1)) });
      }
    }

    const getAccName = (el) => {
      const collectAccText = (node, isRoot, visited = new Set(), excludeNode = null) => {
        if (!node || (excludeNode && node === excludeNode)) return "";
        if (node.nodeType === 3) return node.nodeValue || "";
        if (node.nodeType !== 1) return "";
        if (visited.has(node)) return "";
        visited.add(node);
        try {
          const tag = String(node.tagName || "").toUpperCase();
          if (tag === "SCRIPT" || tag === "STYLE" || tag === "TEMPLATE") return "";
          if (!isRoot) {
            if (node.getAttribute("aria-hidden") === "true") return "";
            const ncs = getComputedStyle(node);
            if (ncs.display === "none" || ncs.visibility === "hidden") return "";
            const descLabelledBy = node.getAttribute("aria-labelledby");
            if (descLabelledBy) {
              const lbTxt = descLabelledBy
                .split(/\s+/)
                .map((id) => {
                  const refEl = document.getElementById(id);
                  if (!refEl) return "";
                  const ra = (refEl.getAttribute("aria-label") || "").trim();
                  return ra || collectAccText(refEl, true, visited);
                })
                .filter(Boolean)
                .join(" ")
                .trim();
              if (lbTxt) return lbTxt;
            }
            const descAria = (node.getAttribute("aria-label") || "").trim();
            if (descAria) return descAria;
          }
          if (tag === "IMG") {
            const alt = (node.getAttribute("alt") || "").trim();
            if (alt) return alt;
          }
          if (tag === "SVG") {
            for (const ch of node.children || []) {
              if (String(ch.tagName || "").toUpperCase() === "TITLE" && (ch.textContent || "").trim()) {
                return ch.textContent.trim();
              }
            }
          }
          return Array.from(node.childNodes || [])
            .map((ch) => collectAccText(ch, false, visited, excludeNode))
            .filter(Boolean)
            .join(" ");
        } finally {
          visited.delete(node);
        }
      };
      const aria = el.getAttribute("aria-label") || "";
      if (aria.trim()) return aria.trim();
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const resolveRef = (refEl) => {
          if (!refEl) return "";
          const ra = (refEl.getAttribute("aria-label") || "").trim();
          if (ra) return ra;
          const rTag = String(refEl.tagName || "").toUpperCase();
          if (rTag === "IMG") {
            const alt = (refEl.getAttribute("alt") || "").trim();
            if (alt) return alt;
          }
          if (rTag === "SVG") {
            for (const ch of refEl.children || []) {
              if (String(ch.tagName || "").toUpperCase() === "TITLE" && (ch.textContent || "").trim()) {
                return ch.textContent.trim();
              }
            }
          }
          return collectAccText(refEl, true, new Set()).trim();
        };
        const t = labelledBy
          .split(/\s+/)
          .map((id) => resolveRef(document.getElementById(id)))
          .filter(Boolean)
          .join(" ")
          .trim();
        if (t) return t;
      }
      const isLabelable =
        (el.tagName === "INPUT" && (el.getAttribute("type") || "text").toLowerCase() !== "hidden") ||
        ["SELECT", "TEXTAREA", "BUTTON", "METER", "OUTPUT", "PROGRESS"].includes(el.tagName);
      if (isLabelable) {
        if (el.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl && lbl.control === el) {
            const lTxt = (lbl.getAttribute("aria-label") || "").trim() || collectAccText(lbl, true, new Set([el]), el).trim();
            if (lTxt) return lTxt;
          }
        }
        const wrapLabel = el.closest("label");
        if (wrapLabel && wrapLabel.control === el) {
          const wTxt = (wrapLabel.getAttribute("aria-label") || "").trim() || collectAccText(wrapLabel, true, new Set([el]), el).trim();
          if (wTxt) return wTxt;
        }
      }
      if (el.tagName === "SELECT") {
        return (el.getAttribute("title") || "").trim();
      }
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
        const inpType = (el.getAttribute("type") || "text").toLowerCase();
        if (el.tagName === "INPUT" && inpType === "image") {
          return (el.getAttribute("alt") || "").trim() || (el.getAttribute("title") || "").trim() || (el.value || "").trim();
        }
        const isBtnInput = el.tagName === "INPUT" && ["button", "submit", "reset"].includes(inpType);
        const fallbackBtnText =
          el.tagName === "INPUT" && !el.value && el.getAttribute("value") === null
            ? inpType === "submit"
              ? "Submit"
              : inpType === "reset"
              ? "Reset"
              : ""
            : "";
        const text = isBtnInput ? (el.value || "").trim() || fallbackBtnText : (el.getAttribute("placeholder") || "").trim() || (el.getAttribute("title") || "").trim();
        return text;
      }
      const text = collectAccText(el, true, new Set()).trim() || (el.getAttribute("placeholder") || "").trim() || (el.getAttribute("title") || "").trim();
      if (text) return text;
      return "";
    };

    const focusableControls = [];
    for (const el of queryAllDeep(
      'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), details > summary, [tabindex]:not([tabindex="-1"]), [role="button"], [role="tab"]'
    )) {
      if (!visible(el) || el.hasAttribute("disabled") || el.closest("[inert], fieldset[disabled]")) continue;
      const tiAttr = el.getAttribute("tabindex");
      const ti = tiAttr === null ? null : parseInt(tiAttr, 10);
      if (ti !== null && Number.isFinite(ti) && ti < 0) continue;
      const isNativeFocusable =
        ["BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY"].includes(el.tagName) ||
        (el.tagName === "A" && el.hasAttribute("href"));
      if (!isNativeFocusable && (ti === null || !Number.isFinite(ti))) continue;
      const acc = getAccName(el);
      focusableControls.push({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role") || "",
        tabindex: ti !== null && Number.isFinite(ti) ? ti : 0,
        accessibleName: acc.slice(0, 32),
        label: (acc || el.tagName).slice(0, 24),
      });
    }

    let headerHeight = 0;
    if (mobile && vw <= 480) {
      for (const hdr of document.querySelectorAll("header")) {
        if (!visible(hdr)) continue;
        if (hdr.closest("article, aside, main, nav, section") && (hdr.getAttribute("role") || "").toLowerCase() !== "banner") continue;
        headerHeight = Math.max(headerHeight, Math.round(hdr.getBoundingClientRect().height));
      }
    }

    const badgesSnapshot = [];
    for (const el of document.querySelectorAll('[class*="badge"], [class*="pill"], [class*="chip"], [class*="tag"], [data-badge], [data-pill]')) {
      if (badgesSnapshot.length >= 40 || !visible(el)) continue;
      if (["BUTTON", "A", "INPUT", "SELECT", "TEXTAREA", "CODE", "PRE", "SVG"].includes(String(el.tagName || "").toUpperCase())) continue;
      const clsStr = typeof el.className === "string" ? el.className : "";
      const clsTokens = clsStr.trim().split(/\s+/).filter(Boolean);
      const isBadgeToken =
        clsTokens.some((c) => /(?:^|[-_])(?:badge|pill|chip|tag)s?(?:$|[-_])/i.test(c)) ||
        el.hasAttribute("data-badge") ||
        el.hasAttribute("data-pill");
      if (!isBadgeToken) continue;
      if (
        /\b(?:badge|pill|chip|tag)s?(?:[-_]{1,2})?(?:list|group|row|wrap(?:per)?|bar|stack|container|grid|holder|set)\b/i.test(clsStr) ||
        el.querySelector('[class*="badge"], [class*="pill"], [class*="chip"], [class*="tag"]') ||
        (el.children.length >= 2 && !hasDirectTextNode(el))
      ) {
        continue;
      }
      const txt = (el.textContent || "").trim();
      if (!txt || txt.length > 42) continue;
      const cs = getComputedStyle(el);
      const fs = parseFloat(cs.fontSize) || 14;
      const lh = cs.lineHeight === "normal" ? fs * 1.25 : parseFloat(cs.lineHeight) || fs * 1.25;
      const padTop = parseFloat(cs.paddingTop) || 0;
      const padBottom = parseFloat(cs.paddingBottom) || 0;
      const borderTop = parseFloat(cs.borderTopWidth) || 0;
      const borderBottom = parseFloat(cs.borderBottomWidth) || 0;
      const r = el.getBoundingClientRect();
      const contentH = Math.max(0, Math.round(r.height - padTop - padBottom - borderTop - borderBottom));
      badgesSnapshot.push({ tag: el.tagName.toLowerCase(), text: txt.slice(0, 32), w: r.width, h: r.height, contentH, lineHeightPx: lh });
    }

    const tablesSnapshot = [];
    const tableHeaderFails = [];
    let tblHdrIdx = 0;
    for (const tbl of document.querySelectorAll("table")) {
      if (!visible(tbl)) continue;
      const role = (tbl.getAttribute("role") || "").toLowerCase();
      if (role !== "presentation" && role !== "none" && !tbl.closest('[aria-hidden="true"]')) {
        const hasHeaders = tbl.querySelector('th, [role="columnheader"], [role="rowheader"]');
        if (!hasHeaders) {
          const rows = Array.from(tbl.querySelectorAll("tr"));
          const dataRows = rows.filter((tr) => tr.querySelectorAll("td").length >= 2);
          if (dataRows.length >= 2) {
            const trBox = tbl.getBoundingClientRect();
            const maxCols = Math.max(...dataRows.map((tr) => tr.querySelectorAll("td").length));
            const sampleText = (dataRows[0]?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 32);
            tableHeaderFails.push({
              key: `tbl-${tblHdrIdx++}-${rows.length}x${maxCols}`,
              label: sampleText || `table#${tblHdrIdx}`,
              rows: rows.length,
              cols: maxCols,
              bbox: { left: trBox.left, top: trBox.top, width: trBox.width, height: trBox.height },
            });
          }
        }
      }
    }
    if (mobile) {
      for (const tbl of document.querySelectorAll("table")) {
        if (!visible(tbl)) continue;
        const tCs = getComputedStyle(tbl);
        if (tCs.display === "block" || tCs.display === "grid") continue;
        const tr = tbl.getBoundingClientRect();
        let scroller = tbl;
        for (let p = tbl.parentElement; p && p !== document.body; p = p.parentElement) {
          const pcs = getComputedStyle(p);
          if (pcs.overflowX === "auto" || pcs.overflowX === "scroll") {
            scroller = p;
            break;
          }
        }
        const cr = scroller.getBoundingClientRect();
        const overflowPx = Math.max(0, tbl.scrollWidth - Math.min(cr.width || vw, vw), scroller.scrollWidth - (scroller.clientWidth || vw));
        const headers = Array.from(tbl.querySelectorAll("th")).slice(0, 4).map((th) => th.textContent.trim()).join(" / ");
        tablesSnapshot.push({
          headers,
          tableW: tr.width,
          containerW: cr.width || vw,
          overflowPx,
          allowScroll: Boolean(tbl.closest("[data-allow-table-scroll]")),
        });
      }
    }

    const hasOpaqueBgImage = (bgImg) => {
      if (!bgImg || bgImg === "none") return false;
      if (/url\(/i.test(bgImg)) return true;
      if (/gradient\(/i.test(bgImg)) {
        const tokens = extractGradientColorTokens(bgImg, true);
        if (tokens.length === 0) return false;
        let minA = 1;
        let sumA = 0;
        let count = 0;
        for (const tok of tokens) {
          const c = parseColorToRgba(tok);
          if (!c) continue;
          minA = Math.min(minA, c.a);
          sumA += c.a;
          count++;
        }
        return count > 0 && (minA >= 0.75 || (sumA / count >= 0.75 && minA >= 0.5));
      }
      return false;
    };
    const computeClippedVisibleRect = (targetEl) => {
      const tr = targetEl.getBoundingClientRect();
      if (tr.width < 6 || tr.height < 6) return null;
      const tCs = getComputedStyle(targetEl);
      let visLeft = Math.max(0, tr.left);
      let visTop = Math.max(0, tr.top);
      let visRight = Math.min(vw, tr.right);
      let visBottom = Math.min(window.innerHeight, tr.bottom);
      let tFixedSeen = tCs.position === "fixed";
      let skipUntilAbs = tCs.position === "absolute";
      let anc = targetEl.parentElement;
      while (anc && anc !== document.documentElement) {
        const acs = getComputedStyle(anc);
        if (tFixedSeen) {
          if (!isFixedContainingBlock(acs)) {
            anc = anc.parentElement;
            continue;
          }
          tFixedSeen = false;
        } else if (skipUntilAbs) {
          if (acs.position === "static" && !isFixedContainingBlock(acs)) {
            anc = anc.parentElement;
            continue;
          }
          skipUntilAbs = false;
        }
        if (acs.position === "fixed") tFixedSeen = true;
        else if (acs.position === "absolute") skipUntilAbs = true;
        const ancContainClips = /\b(?:paint|strict|content)\b/.test(acs.contain || "");
        const clipX = ancContainClips || clipsChild(acs.overflowX);
        const clipY = ancContainClips || clipsChild(acs.overflowY);
        if (clipX || clipY) {
          const ar = anc.getBoundingClientRect();
          if (clipX) {
            visLeft = Math.max(visLeft, ar.left);
            visRight = Math.min(visRight, ar.right);
          }
          if (clipY) {
            visTop = Math.max(visTop, ar.top);
            visBottom = Math.min(visBottom, ar.bottom);
          }
        }
        anc = anc.parentElement;
      }
      if (visRight - visLeft < 6 || visBottom - visTop < 6) return null;
      return { left: visLeft, top: visTop, right: visRight, bottom: visBottom };
    };
    const evaluateCoverCandidate = (hitEl, hitCs, edgeAncestor = null) => {
      let fixedAncestor = edgeAncestor;
      let hitOpacity = 1;
      let cur = hitEl;
      while (cur && cur.nodeType === 1) {
        const curCs = cur === hitEl ? hitCs : getComputedStyle(cur);
        if ((curCs.position === "fixed" || curCs.position === "sticky") && !fixedAncestor) {
          fixedAncestor = cur;
        }
        const op = parseFloat(curCs.opacity);
        if (Number.isFinite(op)) hitOpacity *= Math.max(0, Math.min(1, op));
        if (hitOpacity <= 0.2 || cur === document.documentElement) break;
        cur = cur.parentElement;
      }
      if (hitOpacity <= 0.2) return false;
      if (fixedAncestor && window.scrollY > 4) {
        const rBar = fixedAncestor.getBoundingClientRect();
        const isEdgeBar =
          /^(?:HEADER|NAV|FOOTER)$/.test(fixedAncestor.tagName) ||
          (rBar.height < window.innerHeight * 0.35 && (rBar.top <= 4 || rBar.bottom >= window.innerHeight - 4));
        if (isEdgeBar) return false;
      }
      const tbg = parseColorToRgba(hitCs.backgroundColor);
      const hitTagUpper = String(hitEl.tagName || "").toUpperCase();
      let isOpaqueSvgGraphic = false;
      if (hitTagUpper !== "SVG" && hitEl.closest("svg")) {
        const fillVal = String(hitCs.fill || "").trim().toLowerCase();
        if (fillVal && fillVal !== "none" && fillVal !== "transparent") {
          const fCol = parseColorToRgba(fillVal);
          const fOp = parseFloat(hitCs.fillOpacity);
          const effFillOp = (fCol ? fCol.a : 1) * (Number.isFinite(fOp) ? fOp : 1);
          if (effFillOp >= 0.75) isOpaqueSvgGraphic = true;
        }
      }
      const isMediaCover = hitEl.tagName === "IMG" || hitEl.tagName === "CANVAS" || isOpaqueSvgGraphic;
      return (
        ((isMediaCover || hasOpaqueBgImage(hitCs.backgroundImage)) && hitOpacity >= 0.75) ||
        (tbg && tbg.a * hitOpacity >= 0.75)
      );
    };
    const getStackChain = (node) => {
      const chain = [];
      let cur = node;
      while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
        const cs = getComputedStyle(cur);
        const zRaw = cs.zIndex;
        const hasNumZ = zRaw !== "auto" && /^-?\d+$/.test(String(zRaw).trim());
        const parentDisp = cur.parentElement ? getComputedStyle(cur.parentElement).display : "";
        const isFlexOrGridItem = /^(?:inline-)?(?:flex|grid)$/.test(String(parentDisp || "").trim().toLowerCase());
        const zApplies = cs.position !== "static" || isFlexOrGridItem;
        const effHasNumZ = zApplies && hasNumZ;
        const opVal = parseFloat(cs.opacity);
        const isRealCtx =
          cs.position === "fixed" ||
          cs.position === "sticky" ||
          effHasNumZ ||
          cs.isolation === "isolate" ||
          (Number.isFinite(opVal) && opVal < 1) ||
          (cs.transform && cs.transform !== "none") ||
          (cs.translate && cs.translate !== "none") ||
          (cs.scale && cs.scale !== "none") ||
          (cs.rotate && cs.rotate !== "none") ||
          (cs.perspective && cs.perspective !== "none") ||
          (cs.filter && cs.filter !== "none") ||
          (cs.backdropFilter && cs.backdropFilter !== "none") ||
          (cs.mixBlendMode && cs.mixBlendMode !== "normal") ||
          (cs.clipPath && cs.clipPath !== "none") ||
          /\b(?:opacity|transform|translate|scale|rotate|filter|backdrop-filter|perspective|clip-path|isolation|mix-blend-mode|z-index|contain|mask(?:-image)?|offset-path)\b/i.test(
            String(cs.willChange || "")
          ) ||
          /\b(?:layout|paint|strict|content)\b/.test(String(cs.contain || ""));
        if (cur === node || isRealCtx) {
          chain.unshift({
            el: cur,
            z: effHasNumZ ? parseInt(String(zRaw).trim(), 10) : 0,
            pos: isRealCtx || cs.position !== "static",
          });
        } else if (cs.position !== "static" && chain.length > 0 && !chain[0].pos && chain[0].z === 0) {
          chain.unshift({
            el: cur,
            z: 0,
            pos: true,
          });
        }
        cur = cur.parentElement;
      }
      chain.unshift({ el: document.documentElement, z: 0, pos: false });
      return chain;
    };
    const isStep7ForegroundPainter = (occEl, targetEl, ctxRoot) => {
      const occTag = String(occEl.tagName || "").toUpperCase();
      if (
        occTag === "IMG" ||
        occTag === "CANVAS" ||
        occTag === "VIDEO" ||
        occTag === "SVG" ||
        occEl.namespaceURI === "http://www.w3.org/2000/svg"
      ) {
        return true;
      }
      let cur = occEl;
      while (cur && cur.nodeType === 1 && cur !== ctxRoot && cur !== document.documentElement) {
        if (cur.contains(targetEl)) break;
        const ccs = getComputedStyle(cur);
        const disp = String(ccs.display || "").toLowerCase();
        if (disp.startsWith("inline") || disp.startsWith("ruby")) return true;
        const pEl = cur.parentElement;
        if (pEl) {
          const pDisp = String(getComputedStyle(pEl).display || "").toLowerCase();
          if (pDisp === "flex" || pDisp === "inline-flex" || pDisp === "grid" || pDisp === "inline-grid") {
            return true;
          }
        }
        cur = pEl;
      }
      return false;
    };
    const isPaintedAbove = (occEl, targetEl) => {
      const aChain = getStackChain(occEl);
      const bChain = getStackChain(targetEl);
      let k = 0;
      while (k < aChain.length && k < bChain.length && aChain[k].el === bChain[k].el) k++;
      const aNode = aChain[k];
      const bNode = bChain[k];
      if (!aNode) return false;
      if (!bNode) return aNode.z > 0 || (aNode.z === 0 && aNode.pos);
      if (aNode.z !== bNode.z) return aNode.z > bNode.z;
      if (aNode.pos !== bNode.pos) return aNode.pos;
      if (!(bNode.el.compareDocumentPosition(aNode.el) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
      if (aNode.z === 0 && !aNode.pos && bNode.z === 0 && !bNode.pos) {
        return isStep7ForegroundPainter(occEl, targetEl, aChain[k - 1]?.el || document.documentElement);
      }
      return true;
    };
    const peNonePriorityOccluders = [];
    const peNoneRegularOccluders = [];
    const peNoneSvgOccluders = [];
    for (const occ of document.querySelectorAll("*")) {
      if (
        peNonePriorityOccluders.length >= 40 &&
        peNoneRegularOccluders.length >= 40 &&
        peNoneSvgOccluders.length >= 20
      ) {
        break;
      }
      if (occ === document.documentElement || occ === document.body) continue;
      const isSvgShape = occ.namespaceURI === "http://www.w3.org/2000/svg" && String(occ.tagName || "").toLowerCase() !== "svg";
      if (isSvgShape && peNoneSvgOccluders.length >= 20) continue;
      if (!visible(occ) || occ.matches(DEV_OVERLAY_SEL) || occ.closest(DEV_OVERLAY_SEL)) continue;
      const ocs = getComputedStyle(occ);
      if (ocs.pointerEvents !== "none") continue;
      const occPos = String(ocs.position || "").toLowerCase();
      const isPriority = !isSvgShape && (occPos === "fixed" || occPos === "sticky" || occPos === "absolute");
      if (isSvgShape) {
        if (peNoneSvgOccluders.length >= 20) continue;
      } else if (isPriority) {
        if (peNonePriorityOccluders.length >= 40) continue;
      } else if (peNoneRegularOccluders.length >= 40) {
        continue;
      }
      if (!evaluateCoverCandidate(occ, ocs)) continue;
      const ovRect = computeClippedVisibleRect(occ);
      if (!ovRect) continue;
      const entry = { el: occ, rect: ovRect };
      if (isSvgShape) peNoneSvgOccluders.push(entry);
      else if (isPriority) peNonePriorityOccluders.push(entry);
      else peNoneRegularOccluders.push(entry);
    }
    const peNoneOccluders = [...peNonePriorityOccluders, ...peNoneRegularOccluders, ...peNoneSvgOccluders];

    const coveredText = [];
    let sampledTextChecks = 0;
    const origScrollX = window.scrollX || 0;
    const origScrollY = window.scrollY || 0;
    let didScrollForCovered = false;
    try {
      for (const el of document.querySelectorAll("h1, h2, h3, p, a, button")) {
        if (sampledTextChecks >= 40 || !visible(el)) continue;
        const txt = (el.textContent || "").trim();
        if (!txt) continue;
        const elCs = getComputedStyle(el);
        if (elCs.pointerEvents === "none") continue;
        let elVisRect = computeClippedVisibleRect(el);
        if (!elVisRect) {
          const rawR = el.getBoundingClientRect();
          if (rawR.width >= 6 && rawR.height >= 6 && rawR.bottom > window.innerHeight && rawR.top + window.scrollY < 4800) {
            window.scrollTo(origScrollX, Math.max(0, window.scrollY + rawR.top - Math.round(window.innerHeight * 0.45)));
            didScrollForCovered = true;
            elVisRect = computeClippedVisibleRect(el);
          }
          if (!elVisRect) continue;
        }
        const { left: visLeft, top: visTop, right: visRight, bottom: visBottom } = elVisRect;
      let pickedTextPt = false;
      const collectTextNodePoints = (node) => {
        const pts = [];
        for (const ch of node?.childNodes || []) {
          if (ch.nodeType === 3 && (ch.textContent || "").trim()) {
            const rng = document.createRange();
            rng.selectNodeContents(ch);
            for (const cr of rng.getClientRects ? rng.getClientRects() : []) {
              const cL = Math.max(visLeft, cr.left);
              const cT = Math.max(visTop, cr.top);
              const cR = Math.min(visRight, cr.right);
              const cB = Math.min(visBottom, cr.bottom);
              if (cR - cL >= 6 && cB - cT >= 6) {
                const cyPt = Math.round((cT + cB) / 2);
                const wSpan = cR - cL;
                const xLeft = Math.round(cL + Math.min(16, wSpan * 0.2));
                const xCenter = Math.round((cL + cR) / 2);
                const xRight = Math.round(cR - Math.min(16, wSpan * 0.2));
                for (const px of [xLeft, xCenter, xRight]) {
                  if (!pts.some(([qx, qy]) => qx === px && qy === cyPt)) {
                    pts.push([px, cyPt]);
                  }
                }
              }
            }
          }
        }
        return pts;
      };
      let textHostEl = el;
      let txtPts = collectTextNodePoints(el);
      if (txtPts.length === 0) {
        for (const desc of el.querySelectorAll("*")) {
          if (!visible(desc)) continue;
          txtPts = collectTextNodePoints(desc);
          if (txtPts.length > 0) {
            textHostEl = desc;
            break;
          }
        }
      }
      let probePts = [];
      if (txtPts.length > 0) {
        probePts = txtPts.slice(0, 9);
        pickedTextPt = true;
      }
      const clientRects = !pickedTextPt && el.getClientRects ? el.getClientRects() : [];
      if (!pickedTextPt && clientRects.length > 1) {
        for (const cr of clientRects) {
          const cL = Math.max(visLeft, cr.left);
          const cT = Math.max(visTop, cr.top);
          const cR = Math.min(visRight, cr.right);
          const cB = Math.min(visBottom, cr.bottom);
          if (cR - cL >= 6 && cB - cT >= 6) {
            const cyPt = Math.round((cT + cB) / 2);
            const wSpan = cR - cL;
            const xLeft = Math.round(cL + Math.min(16, wSpan * 0.2));
            const xCenter = Math.round((cL + cR) / 2);
            const xRight = Math.round(cR - Math.min(16, wSpan * 0.2));
            for (const px of [xLeft, xCenter, xRight]) {
              if (!probePts.some(([qx, qy]) => qx === px && qy === cyPt)) {
                probePts.push([px, cyPt]);
              }
            }
            if (probePts.length >= 9) break;
          }
        }
      }
      if (probePts.length === 0) {
        probePts = [[Math.round((visLeft + visRight) / 2), Math.round((visTop + visBottom) / 2)]];
      }
      const validPts = probePts.filter(([px, py]) => px > 0 && px < vw && py > 0 && py < window.innerHeight);
      if (validPts.length === 0) continue;
      sampledTextChecks++;
      let reportedForEl = false;
      for (const [cx, cy] of validPts) {
        if (reportedForEl) break;
        const pointEls = document.elementsFromPoint(cx, cy) || [];
        let elIdx = pointEls.findIndex((h) => h && (h === textHostEl || (!pickedTextPt && textHostEl.contains(h))));
        let textHostFellBack = false;
        if (elIdx === -1 && textHostEl !== el) {
          elIdx = pointEls.findIndex((h) => h === el);
          textHostFellBack = elIdx !== -1;
        }
        let wasCovered = false;
        if (elIdx !== -1) {
          for (let k = 0; k < elIdx; k++) {
            const hitEl = pointEls[k];
            if (!hitEl || hitEl === el || hitEl === textHostEl || hitEl.contains(el) || hitEl.contains(textHostEl)) continue;
            if (textHostFellBack && !isPaintedAbove(hitEl, textHostEl)) continue;
            if (hitEl.matches(DEV_OVERLAY_SEL) || hitEl.closest(DEV_OVERLAY_SEL)) continue;
            const tcs = getComputedStyle(hitEl);
            if (evaluateCoverCandidate(hitEl, tcs)) {
              coveredText.push({ selector: selOf(el), tag: el.tagName.toLowerCase(), text: txt.slice(0, 28), coveredBy: hitEl.tagName.toLowerCase() });
              wasCovered = true;
              reportedForEl = true;
              break;
            }
          }
        }
        if (!wasCovered && peNoneOccluders.length > 0) {
          for (const occ of peNoneOccluders) {
            if (
              occ.el === el ||
              occ.el === textHostEl ||
              occ.el.contains(el) ||
              occ.el.contains(textHostEl)
            ) {
              continue;
            }
            const occRect = didScrollForCovered ? computeClippedVisibleRect(occ.el) : occ.rect;
            if (!occRect) continue;
            if (cx < occRect.left || cx > occRect.right || cy < occRect.top || cy > occRect.bottom) continue;
            if (isPaintedAbove(occ.el, textHostEl)) {
              coveredText.push({ selector: selOf(el), tag: el.tagName.toLowerCase(), text: txt.slice(0, 28), coveredBy: `${occ.el.tagName.toLowerCase()}[pointer-events=none]` });
              reportedForEl = true;
              break;
            }
          }
        }
      }
    }
    } finally {
      if (didScrollForCovered) window.scrollTo(origScrollX, origScrollY);
    }

    const rtlElements = [];
    const htmlDir = document.documentElement.getAttribute("dir") || "";
    const bodyDir = document.body?.getAttribute("dir") || "";
    const rootCompDir = getComputedStyle(document.documentElement).direction || "";
    const bodyCompDir = document.body ? getComputedStyle(document.body).direction || "" : "";
    const effectiveDir = (
      htmlDir ||
      bodyDir ||
      (bodyCompDir === "rtl" || rootCompDir === "rtl" ? "rtl" : "")
    ).toLowerCase();
    const hasEmbeddedRtl = Boolean(document.querySelector('[dir="rtl" i]'));
    const htmlLang = document.documentElement.getAttribute("lang") || "";
    const RTL_SCRIPT_RE = /[\u0590-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
    // B5: sectioning containers count too (a nested <article dir="rtl"> with bare text), by their own text nodes only.
    const RTL_CONTAINER_RE = /^(DIV|ARTICLE|SECTION|ASIDE|MAIN|HEADER|FOOTER|NAV|DD|DT)$/;
    for (const el of document.querySelectorAll("h1, h2, h3, h4, h5, h6, p, a, button, label, span, li, td, th, blockquote, figcaption, div, article, section, aside, main, header, footer, nav, dd, dt")) {
      if (rtlElements.length >= 40 || !visible(el)) continue;
      const nearestDirEl = el.closest("[dir]");
      const nearestDir = (nearestDirEl?.getAttribute("dir") || "").trim().toLowerCase();
      const cs = getComputedStyle(el);
      if (nearestDir === "ltr" || (!nearestDir && cs.direction === "ltr" && !/^(?:ar|he|fa|ur|ps|ckb|yi|ug|sd|dv)(?:-|$)/i.test(htmlLang))) continue;
      let txt = "";
      if (RTL_CONTAINER_RE.test(el.tagName)) {
        txt = [...el.childNodes]
          .filter((n) => n.nodeType === 3)
          .map((n) => n.textContent || "")
          .join(" ")
          .trim();
      } else {
        txt = (el.textContent || "").trim();
      }
      if (!RTL_SCRIPT_RE.test(txt)) continue;
      const ls = cs.letterSpacing === "normal" ? 0 : parseFloat(cs.letterSpacing) || 0;
      rtlElements.push({
        tag: el.tagName.toLowerCase(),
        text: txt.slice(0, 24),
        letterSpacingPx: Number(ls.toFixed(2)),
        textAlign: cs.textAlign,
        elDir: cs.direction,
        hasRtlScriptText: true,
        hasCursiveRtlText: /[\u0610-\u061A\u0620-\u065F\u066E-\u06D3\u06D5-\u06EF\u06FA-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(txt),
      });
    }

    return {
      docOverflow,
      bodyOverflow,
      viewportHeight: window.innerHeight,
      headerHeight,
      badgesSnapshot,
      tablesSnapshot,
      tableHeaderFails,
      childOverflows,
      smallTargets,
      smallTargets44,
      clippedTargets,
      borderFails,
      labelledBorderLows,
      disabledLowContrast,
      disabledContrastUndecided,
      focusLeaks,
      badTransitions,
      hiddenAtRest,
      inlineHeightMismatches,
      coveredText,
      rtlSnapshot: { htmlDir, bodyDir, effectiveDir, hasEmbeddedRtl, htmlLang, elements: rtlElements },
      focusableControls,
      buttonShapes,
      inputShapes,
      textSamples,
    };
  }, isMobile);

  // B4 (ACT 6cfa84 passed 4): a focus sentinel inside aria-hidden that hands focus straight to visible content is not a
  // leak. Focus each candidate and keep it only if focus stays hidden. Read-only (CDP) runs keep every candidate.
  if (!readOnly && raw.focusLeaks.length) {
    const stays = await page
      .evaluate((sels) => {
        const prev = document.activeElement;
        const out = sels.map((sel) => {
          let el = null;
          try {
            el = document.querySelector(sel);
          } catch {}
          if (!el) return true;
          el.focus({ preventScroll: true });
          const a = document.activeElement;
          return a === el || Boolean(a?.closest?.('[aria-hidden="true"], [data-drawer="closed"]'));
        });
        if (prev && prev !== document.body && typeof prev.focus === "function") prev.focus({ preventScroll: true });
        else document.activeElement?.blur?.();
        return out;
      }, raw.focusLeaks.map((l) => l.selector))
      .catch(() => null);
    if (stays) raw.focusLeaks = raw.focusLeaks.filter((_, i) => stays[i]);
  }

  // Compute real APCA-W3 Lc, keyboard map, RTL diagnostics, and N-of-1 clusters cleanly in Node
  let minApcaBodyLc = null;
  let minApcaLargeLc = null;
  const apcaLowWarnings = [];
  for (const s of raw.textSamples) {
    const absLc = Math.abs(apcaContrast(s.fg, s.bg));
    if (s.isLarge) {
      minApcaLargeLc = minApcaLargeLc === null ? absLc : Math.min(minApcaLargeLc, absLc);
      if (absLc < 45) apcaLowWarnings.push({ label: s.label, lc: absLc, target: 45 });
    } else {
      minApcaBodyLc = minApcaBodyLc === null ? absLc : Math.min(minApcaBodyLc, absLc);
      if (absLc < 60) apcaLowWarnings.push({ label: s.label, lc: absLc, target: 60 });
    }
  }

  const smallTargetsAnnotated = raw.smallTargets;
  const rtlChecks = evaluateRtlDiagnostics(raw.rtlSnapshot);
  const layoutHealth = evaluateLayoutHealth({
    isMobile,
    viewportHeight: raw.viewportHeight,
    headerHeight: raw.headerHeight,
    badges: raw.badgesSnapshot,
    tables: raw.tablesSnapshot,
  });

  return {
    docOverflow: raw.docOverflow,
    bodyOverflow: raw.bodyOverflow,
    headerBloat: layoutHealth.headerBloat,
    crushedBadges: layoutHealth.crushedBadges,
    clippedTables: layoutHealth.clippedTables,
    tableHeaderFails: raw.tableHeaderFails,
    childOverflows: raw.childOverflows,
    smallTargets: smallTargetsAnnotated,
    smallTargets44: raw.smallTargets44,
    clippedTargets: raw.clippedTargets,
    borderFails: raw.borderFails,
    labelledBorderLows: raw.labelledBorderLows,
    disabledLowContrast: raw.disabledLowContrast,
    disabledContrastUndecided: raw.disabledContrastUndecided,
    focusLeaks: raw.focusLeaks,
    badTransitions: raw.badTransitions,
    hiddenAtRest: raw.hiddenAtRest,
    inlineHeightMismatches: raw.inlineHeightMismatches,
    coveredText: raw.coveredText,
    rtlChecks,
    keyboardMap: summarizeKeyboardAccessibility(raw.focusableControls),
    apca: { minBodyLc: minApcaBodyLc, minLargeLc: minApcaLargeLc, lowWarnings: apcaLowWarnings.slice(0, 8) },
    componentInventory: {
      buttons: clusterSignatures(raw.buttonShapes),
      inputs: clusterSignatures(raw.inputShapes),
    },
  };
}

async function captureComputedRootVars(page) {
  return page.evaluate(() => {
    const names = new Set();
    const visitedSheets = new Set();
    const visit = (rules, inRoot = false) => {
      if (!rules) return;
      for (const rule of Array.from(rules)) {
        if (rule.styleSheet && !visitedSheets.has(rule.styleSheet)) {
          visitedSheets.add(rule.styleSheet);
          try {
            if (rule.styleSheet.cssRules) visit(rule.styleSheet.cssRules, false);
          } catch {}
        }
        const sel = rule.selectorText || "";
        const isRootSel = Boolean(
          sel && /(:root|(?<![a-zA-Z0-9_-])html(?![a-zA-Z0-9_-])|\[data-(?:uxs-)?theme|\[data-mode|\.(?:dark|light)(?![a-zA-Z0-9_-]))/i.test(sel)
        );
        const effectiveRoot = sel
          ? isRootSel || (inRoot && sel.split(",").some((part) => /^&(?:[:[.]|$)/.test(part.trim())))
          : inRoot;
        if (rule.cssRules) visit(rule.cssRules, effectiveRoot);
        if (!rule.style || !effectiveRoot) continue;
        for (const prop of Array.from(rule.style)) {
          if (prop.startsWith("--") && !/^--(?:(?:tw|radix|next|vite|sb|storybook)-|_+)/i.test(prop)) {
            names.add(prop);
          }
        }
      }
    };
    for (const sheet of Array.from(document.styleSheets || [])) {
      if (visitedSheets.has(sheet)) continue;
      visitedSheets.add(sheet);
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      visit(rules, false);
    }
    const cs = getComputedStyle(document.documentElement);
    const out = {};
    for (const n of Array.from(names).sort().slice(0, 500)) {
      const val = cs.getPropertyValue(n).trim();
      if (val) out[n] = val;
    }
    return out;
  });
}

/* ---------- Wave 2: 5 Zero-Tolerance Browser Probes ---------- */

const PAINT_DIFF_PROPS = [
  "content",
  "backgroundColor",
  "backgroundImage",
  "color",
  "borderTopColor",
  "borderRightColor",
  "borderBottomColor",
  "borderLeftColor",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "outlineColor",
  "outlineWidth",
  "outlineStyle",
  "boxShadow",
  "textShadow",
  "opacity",
  "transform",
  "filter",
  "textDecorationColor",
  "textDecorationLine",
  "fill",
  "stroke",
];

/**
 * Probe 1a: Iterates visible disabled controls (`:disabled`, `[aria-disabled="true"]`),
 * skipping whole-subtree `pointer-events: none` elements, forces `:hover` individually via CDP
 * `CSS.forcePseudoState`, diffs computed paint styles of the control + descendants + `::before`/`::after`,
 * and emits `dsaf/runtime-disabled-hover` (`tier: "floor"`) on any mutation.
 */
export async function auditDisabledHoverViaCdp(page) {
  const ctx = typeof page?.context === "function" ? page.context() : null;
  if (!ctx || typeof ctx.newCDPSession !== "function") {
    return {
      available: false,
      reason: "CDP session unavailable (non-Chromium browser)",
      testedCount: 0,
      skippedPointerEventsNone: 0,
      violations: [],
      findings: [],
      passed: true,
    };
  }
  let client = null;
  try {
    client = await ctx.newCDPSession(page);
  } catch (err) {
    return {
      available: false,
      reason: err instanceof Error ? err.message : "CDP session unavailable",
      testedCount: 0,
      skippedPointerEventsNone: 0,
      violations: [],
      findings: [],
      passed: true,
    };
  }

  const violations = [];
  const findings = [];
  let testedCount = 0;
  let skippedPointerEventsNone = 0;

  try {
    await page.evaluate(() => {
      const ID = "dsaf-dh-freeze";
      if (!document.getElementById(ID)) {
        const st = document.createElement("style");
        st.id = ID;
        st.textContent = "*, *::before, *::after { transition: none !important; animation: none !important; }";
        (document.head || document.documentElement).appendChild(st);
      }
      void document.documentElement.offsetHeight;
    });

    const prep = await page.evaluate(() => {
      const DEV_SEL =
        "nextjs-portal, vite-error-overlay, [data-nextjs-toast], [data-nextjs-dialog-overlay], #__next-build-indicator";
      const isVisible = (el) => {
        if (!el || el.nodeType !== 1) return false;
        if (el.matches(DEV_SEL) || el.closest(DEV_SEL) || el.closest("[inert], [hidden], details:not([open])")) return false;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const isWholeSubtreePeNone = (el) => {
        if (getComputedStyle(el).pointerEvents !== "none") return false;
        for (const desc of el.querySelectorAll("*")) {
          if (!isVisible(desc)) continue;
          if (getComputedStyle(desc).pointerEvents !== "none") return false;
        }
        return true;
      };

      const candidates = [];
      let skippedPe = 0;
      const seen = new Set();
      for (const el of document.querySelectorAll(':disabled, [aria-disabled="true"]')) {
        if (seen.has(el)) continue;
        seen.add(el);
        const tagUpper = String(el.tagName || "").toUpperCase();
        if (["FIELDSET", "OPTGROUP", "OPTION"].includes(tagUpper) && el.getAttribute("aria-disabled") !== "true") continue;
        if (!isVisible(el)) continue;
        if (isWholeSubtreePeNone(el)) {
          skippedPe++;
          continue;
        }
        if (candidates.length >= 40) break;
        const idx = candidates.length;
        el.setAttribute("data-dsaf-dh", String(idx));
        const label = (el.textContent || el.getAttribute("aria-label") || el.getAttribute("value") || tagUpper).trim().slice(0, 36);
        candidates.push({ idx, tag: tagUpper.toLowerCase(), label, selector: `[data-dsaf-dh="${idx}"]` });
      }
      return { candidates, skippedPe };
    });

    skippedPointerEventsNone = prep.skippedPe;
    if (prep.candidates.length > 0) {
      await client.send("DOM.enable");
      await client.send("CSS.enable");
      const doc = await client.send("DOM.getDocument", { depth: 0 });
      const rootNodeId = doc?.root?.nodeId;

      const snapPaint = (sel, props) =>
        page.evaluate(
          ({ s, propList }) => {
            const root = document.querySelector(s);
            if (!root) return null;
            void root.offsetHeight;
            const readStyle = (cs) => {
              const out = {};
              for (const p of propList) out[p] = cs[p] ?? "";
              return out;
            };
            const snap = {
              self: readStyle(getComputedStyle(root)),
              "self::before": readStyle(getComputedStyle(root, "::before")),
              "self::after": readStyle(getComputedStyle(root, "::after")),
            };
            const descs = Array.from(root.querySelectorAll("*")).slice(0, 30);
            descs.forEach((d, i) => {
              const key = `desc[${i}]:${String(d.tagName || "").toLowerCase()}`;
              snap[key] = readStyle(getComputedStyle(d));
              snap[`${key}::before`] = readStyle(getComputedStyle(d, "::before"));
              snap[`${key}::after`] = readStyle(getComputedStyle(d, "::after"));
            });
            return snap;
          },
          { s: sel, propList: props }
        );

      for (const cand of prep.candidates) {
        let nodeId = 0;
        try {
          const qRes = rootNodeId ? await client.send("DOM.querySelector", { nodeId: rootNodeId, selector: cand.selector }) : null;
          nodeId = qRes?.nodeId || 0;
        } catch {
          nodeId = 0;
        }
        if (!nodeId) continue;

        const beforeSnap = await snapPaint(cand.selector, PAINT_DIFF_PROPS);
        if (!beforeSnap) continue;
        testedCount++;

        let afterSnap = null;
        try {
          await client.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["hover"] });
          afterSnap = await snapPaint(cand.selector, PAINT_DIFF_PROPS);
        } finally {
          await client.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] }).catch(() => {});
        }
        if (!afterSnap) continue;

        const diffs = [];
        for (const targetKey of Object.keys(beforeSnap)) {
          const bObj = beforeSnap[targetKey] || {};
          const aObj = afterSnap[targetKey] || {};
          for (const prop of PAINT_DIFF_PROPS) {
            if (bObj[prop] !== aObj[prop]) {
              diffs.push({ target: targetKey, prop, before: bObj[prop], after: aObj[prop] });
            }
          }
        }
        if (diffs.length > 0) {
          const detail = diffs
            .slice(0, 3)
            .map((d) => `${d.target}.${d.prop}: ${d.before} -> ${d.after}`)
            .join("; ");
          violations.push({ tag: cand.tag, label: cand.label, diffs: diffs.slice(0, 12) });
          findings.push({
            ruleId: "dsaf/runtime-disabled-hover",
            tier: "floor",
            severity: "error",
            file: "runtime",
            line: 1,
            label: cand.label,
            message: `Disabled control ${cand.tag}("${cand.label}") mutates paint properties on :hover (${detail}).`,
          });
        }
      }
    }
  } finally {
    await page
      .evaluate(() => {
        document.querySelectorAll("[data-dsaf-dh]").forEach((el) => el.removeAttribute("data-dsaf-dh"));
        const st = document.getElementById("dsaf-dh-freeze");
        if (st) st.remove();
        void document.documentElement.offsetHeight;
      })
      .catch(() => {});
    await client.detach().catch(() => {});
  }

  return {
    available: true,
    testedCount,
    skippedPointerEventsNone,
    violations,
    findings,
    passed: violations.length === 0,
  };
}

/**
 * Probe 1b: Hit-tests center and quadrant points with `document.elementFromPoint(x, y)` on
 * visible disabled controls, emitting `dsaf/runtime-disabled-cursor` (`tier: "reflex"`) when
 * resolved cursor !== `"default"` and counting `pointer-events: none` sealed controls separately.
 */
export async function auditDisabledCursorHitTest(page) {
  const raw = await page.evaluate(() => {
    const DEV_SEL =
      "nextjs-portal, vite-error-overlay, [data-nextjs-toast], [data-nextjs-dialog-overlay], #__next-build-indicator";
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.matches(DEV_SEL) || el.closest(DEV_SEL) || el.closest("[inert], [hidden], details:not([open])")) return false;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    };
    const isWholeSubtreePeNone = (el) => {
      if (getComputedStyle(el).pointerEvents !== "none") return false;
      for (const desc of el.querySelectorAll("*")) {
        if (!isVisible(desc)) continue;
        if (getComputedStyle(desc).pointerEvents !== "none") return false;
      }
      return true;
    };
    const LEAKED_CURSORS = new Set(["pointer", "grab", "grabbing", "move", "zoom-in", "zoom-out"]);
    const ALLOWED_DISABLED_CURSORS = new Set(["default", "not-allowed"]);

    let testedCount = 0;
    let sealedCount = 0;
    const sealedControls = [];
    const violations = [];
    const seen = new Set();

    for (const el of document.querySelectorAll(':disabled, [aria-disabled="true"]')) {
      if (seen.has(el)) continue;
      seen.add(el);
      const tagUpper = String(el.tagName || "").toUpperCase();
      if (["FIELDSET", "OPTGROUP", "OPTION"].includes(tagUpper) && el.getAttribute("aria-disabled") !== "true") continue;
      if (!isVisible(el)) continue;
      if (testedCount + sealedCount >= 40) break;

      const r = el.getBoundingClientRect();
      const left = Math.max(0, r.left);
      const top = Math.max(0, r.top);
      const right = Math.min(vw, r.right);
      const bottom = Math.min(vh, r.bottom);
      const w = right - left;
      const h = bottom - top;
      if (w < 2 || h < 2) continue;

      const label = (el.textContent || el.getAttribute("aria-label") || el.getAttribute("value") || tagUpper).trim().slice(0, 36);
      const sealed = isWholeSubtreePeNone(el);
      const points = [
        [left + w * 0.5, top + h * 0.5],
        [left + w * 0.25, top + h * 0.25],
        [left + w * 0.75, top + h * 0.25],
        [left + w * 0.25, top + h * 0.75],
        [left + w * 0.75, top + h * 0.75],
      ];

      if (sealed) {
        sealedCount++;
        sealedControls.push({ tag: tagUpper.toLowerCase(), label });
        let leakedCursor = null;
        for (const [px, py] of points) {
          const hit = document.elementFromPoint(px, py);
          if (!hit) continue;
          const cur = String(getComputedStyle(hit).cursor || "").toLowerCase();
          if (LEAKED_CURSORS.has(cur)) {
            leakedCursor = cur;
            break;
          }
        }
        if (leakedCursor) {
          violations.push({
            tag: tagUpper.toLowerCase(),
            label,
            cursor: leakedCursor,
            sealed: true,
            reason: `pointer-events:none disabled control sits over ancestor with cursor '${leakedCursor}'`,
          });
        }
        continue;
      }

      testedCount++;
      let badCursor = null;
      let hitTarget = null;
      for (const [px, py] of points) {
        const hit = document.elementFromPoint(px, py);
        if (!hit) continue;
        if (hit === el || el.contains(hit)) {
          const cur = String(getComputedStyle(hit).cursor || "").toLowerCase();
          if (!ALLOWED_DISABLED_CURSORS.has(cur)) {
            badCursor = cur;
            hitTarget = String(hit.tagName || "").toLowerCase();
            break;
          }
        }
      }
      if (!badCursor) {
        const ownCursor = String(getComputedStyle(el).cursor || "").toLowerCase();
        if (!ALLOWED_DISABLED_CURSORS.has(ownCursor)) {
          badCursor = ownCursor;
          hitTarget = tagUpper.toLowerCase();
        }
      }
      if (badCursor) {
        violations.push({
          tag: tagUpper.toLowerCase(),
          label,
          cursor: badCursor,
          hitTarget,
          sealed: false,
          reason: `resolved cursor '${badCursor}' is not 'default' or 'not-allowed'`,
        });
      }
    }

    return { testedCount, sealedCount, sealedControls, violations };
  });

  const findings = raw.violations.map((v) => ({
    ruleId: "dsaf/runtime-disabled-cursor",
    tier: "reflex",
    severity: "warning",
    file: "runtime",
    line: 1,
    label: v.label,
    cursor: v.cursor,
    message: `Disabled control ${v.tag}("${v.label}") resolves cursor='${v.cursor}' (${v.reason}); set cursor: default or not-allowed.`,
  }));

  return {
    testedCount: raw.testedCount,
    sealedCount: raw.sealedCount,
    sealedControls: raw.sealedControls,
    violations: raw.violations,
    findings,
    passed: raw.violations.length === 0,
  };
}

/**
 * Pure modal stack contract evaluator (top-layer/`aria-modal`, LIFO Escape dismissal order,
 * and focus restoration back to the triggering control).
 */
export function evaluateModalStackSnapshot(snapshot = {}) {
  const dialogs = Array.isArray(snapshot.dialogs) ? snapshot.dialogs : [];
  const escapeSteps = Array.isArray(snapshot.escapeSteps) ? snapshot.escapeSteps : [];
  const violations = [];

  for (const d of dialogs) {
    if (!d) continue;
    if (!d.isTopLayer && d.ariaModal !== true) {
      violations.push({
        kind: "missing-aria-modal-or-top-layer",
        label: String(d.label || d.tag || "dialog"),
        message: `Open dialog '${d.label || d.tag || "dialog"}' lacks both native top-layer (:modal) and aria-modal="true".`,
      });
    }
  }

  for (const step of escapeSteps) {
    if (!step) continue;
    const label = String(step.expectedTopLabel || step.label || "dialog");
    if (step.topStillOpen) {
      violations.push({
        kind: "escape-did-not-dismiss",
        label,
        selector: step.selector,
        message: `Pressing Escape failed to dismiss topmost dialog '${label}'.`,
      });
      continue;
    }
    if (step.dismissedWrongOrder || (Array.isArray(step.closedLabels) && step.closedLabels.length > 1)) {
      violations.push({
        kind: "escape-stack-order-broken",
        label,
        closedLabels: step.closedLabels || [],
        message: `Nested Escape dismissed out of stack order while closing '${label}' (closed=${JSON.stringify(step.closedLabels || [])}).`,
      });
    }
    if (step.hasTrigger && step.focusRestoredToTrigger === false) {
      violations.push({
        kind: "focus-not-restored",
        label,
        activeTag: step.activeTag || "body",
        message: `Focus was not restored to trigger '${step.triggerLabel || "trigger"}' after closing dialog '${label}' (activeElement=${step.activeTag || "body"}).`,
      });
    } else if (step.focusLeftInClosedDialog) {
      violations.push({
        kind: "focus-left-in-closed-dialog",
        label,
        message: `Focus remained inside closed dialog '${label}' after Escape dismissal.`,
      });
    }
  }

  // B5: dialogs the probe opened through their trigger. Only modal dialogs owe focus-in and Tab containment.
  for (const o of Array.isArray(snapshot.openSteps) ? snapshot.openSteps : []) {
    if (!o || !o.isModal) continue;
    const label = String(o.label || "dialog");
    if (o.focusMovedIn === false) {
      violations.push({
        kind: "focus-not-moved-in",
        label,
        selector: o.selector,
        message: `Opening modal dialog '${label}' from '${o.triggerLabel || "trigger"}' left keyboard focus outside the dialog.`,
      });
    }
    if (o.tabEscaped === true) {
      violations.push({
        kind: "tab-escaped-modal",
        label,
        selector: o.selector,
        message: `Tab moved focus out of open modal dialog '${label}' to '${o.escapedTo || "the page behind it"}'.`,
      });
    }
  }

  const findings = violations.map((v) => ({
    ruleId: "dsaf/runtime-modal-stack",
    tier: "floor",
    severity: "error",
    file: "runtime",
    line: 1,
    kind: v.kind,
    label: v.label,
    ...(v.selector ? { selector: v.selector } : {}),
    message: v.message,
  }));

  return {
    passed: violations.length === 0,
    violations,
    findings,
  };
}

/**
 * Probe 1c: Audits `<dialog>`, `[role="dialog"]`, and `[role="alertdialog"]` for
 * `aria-modal`/top-layer presence, nested Escape dismissal ordering, and focus restoration to trigger.
 */
export async function auditModalEscapeStack(page, opts = {}) {
  const readOpenDialogs = () =>
    page.evaluate(() => {
      const DEV_SEL =
        "nextjs-portal, vite-error-overlay, [data-nextjs-toast], [data-nextjs-dialog-overlay], #__next-build-indicator";
      const out = [];
      const nodes = Array.from(document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"]'));
      nodes.forEach((el, domIdx) => {
        if (el.matches(DEV_SEL) || el.closest(DEV_SEL) || el.closest("[inert], [hidden]")) return;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return;
        let isTopLayer = false;
        try {
          isTopLayer = el.matches(":modal");
        } catch {}
        const zRaw = parseInt(String(cs.zIndex || "0"), 10);
        const z = Number.isFinite(zRaw) ? zRaw : 0;
        const label = (
          el.getAttribute("aria-label") ||
          el.querySelector("h1, h2, h3, h4")?.textContent ||
          el.id ||
          el.tagName
        )
          .trim()
          .slice(0, 40);
        const key = el.id
          ? `#${el.id}`
          : `${el.tagName.toLowerCase()}:${domIdx}:${label}`;
        out.push({
          key,
          selector: el.id ? `#${CSS.escape(el.id)}` : el.tagName === "DIALOG" ? "dialog" : `[role="${el.getAttribute("role")}"]`,
          domIdx,
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute("role") || (el.tagName === "DIALOG" ? "dialog" : ""),
          label,
          isTopLayer,
          ariaModal: el.getAttribute("aria-modal") === "true",
          stackOrder: (isTopLayer ? 1_000_000 : 0) + z * 100 + domIdx,
        });
      });
      out.sort((a, b) => a.stackOrder - b.stackOrder);
      return out;
    });

  const observedDialogs = [];
  const escapeSteps = [];
  const openSteps = [];
  let triggersTested = 0;
  let closedDialogCount = 0;

  const initialOpen = await readOpenDialogs();
  observedDialogs.push(...initialOpen);

  if (!opts.readOnly) {
    if (initialOpen.length > 0) {
      let currentStack = initialOpen;
      for (let step = 0; step < initialOpen.length; step++) {
        if (currentStack.length === 0) break;
        const top = currentStack[currentStack.length - 1];
        await page.keyboard.press("Escape").catch(() => {});
        await waitForSettled(page, 70);
        const afterStack = await readOpenDialogs();
        const afterKeys = new Set(afterStack.map((d) => d.key));
        const closed = currentStack.filter((d) => !afterKeys.has(d.key)).map((d) => d.label);
        const topStillOpen = afterKeys.has(top.key);
        const dismissedWrongOrder = !topStillOpen && (closed.length > 1 || (closed.length === 1 && closed[0] !== top.label));
        const activeInfo = await page
          .evaluate(() => {
            const ae = document.activeElement;
            const inClosedDialog = Boolean(
              ae &&
                ae.closest &&
                ae.closest('dialog:not([open]), [role="dialog"][aria-hidden="true"], [role="dialog"][hidden]')
            );
            return {
              activeTag: ae ? ae.tagName.toLowerCase() : "none",
              inClosedDialog,
            };
          })
          .catch(() => ({ activeTag: "none", inClosedDialog: false }));
        escapeSteps.push({
          expectedTopLabel: top.label,
          selector: top.selector,
          beforeCount: currentStack.length,
          afterCount: afterStack.length,
          closedLabels: closed,
          topStillOpen,
          dismissedWrongOrder,
          hasTrigger: false,
          focusLeftInClosedDialog: activeInfo.inClosedDialog,
          activeTag: activeInfo.activeTag,
        });
        currentStack = afterStack;
      }
    } else {
      // B5: triggers are (a) explicit: aria-haspopup="dialog", data-modal/dialog-trigger, Bootstrap data-toggle="modal",
      // or aria-controls / popovertarget / commandfor / data-target resolving to a dialog; (b) when the page holds a
      // closed dialog and nothing explicit, a plain button whose id, class, label or inline handler names
      // "dialog"/"modal" or that dialog's id. Other buttons are never clicked.
      const discovery = await page.evaluate(() => {
        const isDialogEl = (t) => Boolean(t && (t.tagName === "DIALOG" || ["dialog", "alertdialog"].includes((t.getAttribute("role") || "").toLowerCase())));
        const shown = (el) => {
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity) !== 0 && r.width > 0 && r.height > 0;
        };
        const closed = Array.from(document.querySelectorAll('dialog, [role="dialog"], [role="alertdialog"]')).filter((d) => !shown(d));
        const closedIds = closed.map((d) => d.id).filter(Boolean);
        const explicit = [];
        const hinted = [];
        for (const el of document.querySelectorAll('button, [role="button"], input[type="button"], [data-modal-trigger], [data-dialog-trigger]')) {
          if (el.disabled || el.getAttribute("aria-disabled") === "true" || el.closest('[inert], [hidden], dialog, [role="dialog"], [role="alertdialog"]')) continue;
          if (!shown(el)) continue;
          const ref = ["aria-controls", "popovertarget", "commandfor", "data-target", "data-bs-target"]
            .map((a) => (el.getAttribute(a) || "").replace(/^#/, ""))
            .find(Boolean);
          const popup = (el.getAttribute("aria-haspopup") || "").toLowerCase();
          if (
            popup === "dialog" ||
            el.hasAttribute("data-modal-trigger") ||
            el.hasAttribute("data-dialog-trigger") ||
            ["data-toggle", "data-bs-toggle"].some((a) => el.getAttribute(a) === "modal") ||
            (ref && isDialogEl(document.getElementById(ref)))
          ) {
            explicit.push(el);
            continue;
          }
          if (closed.length === 0 || popup || el.hasAttribute("aria-expanded") || /^(submit|reset)$/i.test(el.getAttribute("type") || "") || el.getAttribute("role") === "tab") continue;
          const hay = [el.id, el.getAttribute("class"), el.getAttribute("onclick"), el.getAttribute("aria-label"), el.textContent].filter(Boolean).join(" ");
          if (/dialog|modal/i.test(hay) || closedIds.some((id) => hay.includes(id))) hinted.push(el);
        }
        const list = [...explicit, ...(explicit.length ? [] : hinted)].slice(0, 3).map((el, idx) => {
          const tok = `dsaf-dlg-trig-${idx}`;
          el.setAttribute("data-dsaf-dlg-trigger", tok);
          return {
            tok,
            selector: `[data-dsaf-dlg-trigger="${tok}"]`,
            label: (el.textContent || el.getAttribute("aria-label") || "trigger").trim().slice(0, 32),
          };
        });
        return { list, closedCount: closed.length };
      });
      const triggerSpecs = discovery.list;
      closedDialogCount = discovery.closedCount;

      try {
        for (const trig of triggerSpecs) {
          const trigHandle = await page.$(trig.selector);
          if (!trigHandle) continue;
          await trigHandle.focus().catch(() => {});
          await trigHandle.click({ timeout: 1500 }).catch(() => {});
          await waitForSettled(page, 80);
          let stack = await readOpenDialogs();
          if (stack.length === 0) continue;
          triggersTested++;
          observedDialogs.push(...stack);
          {
            const top = stack[stack.length - 1];
            const dlgSel = `${top.selector}${top.tag === "dialog" ? "[open]" : ""}`;
            const probeFocus = (focusFirst) =>
              page
                .evaluate(
                  ({ sel, focusFirst }) => {
                    const dlg = Array.from(document.querySelectorAll(sel)).pop();
                    if (!dlg) return null;
                    const focusables = Array.from(dlg.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'));
                    if (focusFirst && !dlg.contains(document.activeElement)) (focusables[0] || dlg).focus();
                    const ae = document.activeElement;
                    const outside = Boolean(ae && ae !== document.body && ae !== document.documentElement && !dlg.contains(ae));
                    return { inside: dlg.contains(ae), outside, count: focusables.length, active: ae ? `${ae.tagName.toLowerCase()}${ae.id ? `#${ae.id}` : ""}` : "none" };
                  },
                  { sel: dlgSel, focusFirst }
                )
                .catch(() => null);
            const first = await probeFocus(false);
            if (first) {
              const open = { label: top.label, selector: top.selector, triggerLabel: trig.label, isModal: top.isTopLayer || top.ariaModal, focusMovedIn: first.inside, tabEscaped: false };
              // A top-layer (:modal) dialog is made inert-outside by the browser; only aria-modal dialogs need the Tab walk.
              if (open.isModal && !top.isTopLayer && first.count > 0) {
                await probeFocus(true);
                for (let i = 0; i < Math.min(first.count + 1, 10) && !open.tabEscaped; i++) {
                  await page.keyboard.press("Tab").catch(() => {});
                  const cur = await probeFocus(false);
                  if (cur?.outside) {
                    open.tabEscaped = true;
                    open.escapedTo = cur.active;
                  }
                }
                await probeFocus(true);
              }
              openSteps.push(open);
            }
          }

          const openStackRecord = [{ triggerSelector: trig.selector, triggerLabel: trig.label, dialog: stack[stack.length - 1] }];
          const nestedTriggerSel = await page
            .evaluate(() => {
              const dlgs = Array.from(document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"]')).filter((el) => {
                const cs = getComputedStyle(el);
                return cs.display !== "none" && cs.visibility !== "hidden" && el.getBoundingClientRect().width > 0;
              });
              const topDlg = dlgs[dlgs.length - 1];
              if (!topDlg) return null;
              const nestedBtn = topDlg.querySelector('button[aria-haspopup="dialog"], [data-modal-trigger], [data-dialog-trigger]');
              if (!nestedBtn || nestedBtn.disabled) return null;
              nestedBtn.setAttribute("data-dsaf-dlg-nested", "1");
              return {
                selector: '[data-dsaf-dlg-nested="1"]',
                label: (nestedBtn.textContent || nestedBtn.getAttribute("aria-label") || "nested-trigger").trim().slice(0, 32),
              };
            })
            .catch(() => null);

          if (nestedTriggerSel) {
            const nestedHandle = await page.$(nestedTriggerSel.selector);
            if (nestedHandle) {
              await nestedHandle.focus().catch(() => {});
              await nestedHandle.click({ timeout: 1500 }).catch(() => {});
              await waitForSettled(page, 80);
              const afterNested = await readOpenDialogs();
              if (afterNested.length > stack.length) {
                const newDlg = afterNested[afterNested.length - 1];
                observedDialogs.push(newDlg);
                openStackRecord.push({
                  triggerSelector: nestedTriggerSel.selector,
                  triggerLabel: nestedTriggerSel.label,
                  dialog: newDlg,
                });
                stack = afterNested;
              }
            }
          }

          while (openStackRecord.length > 0 && stack.length > 0) {
            const expected = openStackRecord.pop();
            const top = stack[stack.length - 1];
            await page.keyboard.press("Escape").catch(() => {});
            await waitForSettled(page, 80);
            const afterStack = await readOpenDialogs();
            const afterKeys = new Set(afterStack.map((d) => d.key));
            const closed = stack.filter((d) => !afterKeys.has(d.key)).map((d) => d.label);
            const topStillOpen = afterKeys.has(top.key);
            const dismissedWrongOrder = !topStillOpen && (closed.length > 1 || (closed.length === 1 && closed[0] !== top.label));
            const focusCheck = await page
              .evaluate((tSel) => {
                const trigEl = document.querySelector(tSel);
                const ae = document.activeElement;
                const restored = Boolean(trigEl && ae && (ae === trigEl || trigEl.contains(ae)));
                return {
                  restored,
                  activeTag: ae ? `${ae.tagName.toLowerCase()}${ae.id ? `#${ae.id}` : ""}` : "none",
                };
              }, expected.triggerSelector)
              .catch(() => ({ restored: false, activeTag: "unknown" }));
            escapeSteps.push({
              expectedTopLabel: top.label,
              selector: top.selector,
              beforeCount: stack.length,
              afterCount: afterStack.length,
              closedLabels: closed,
              topStillOpen,
              dismissedWrongOrder,
              hasTrigger: true,
              triggerLabel: expected.triggerLabel,
              focusRestoredToTrigger: focusCheck.restored,
              activeTag: focusCheck.activeTag,
            });
            stack = afterStack;
            if (topStillOpen) break;
          }
          if (stack.length > 0) {
            // Restore: the probe opened it and Escape did not close it. Native dialogs close(); others get their close control clicked.
            await page
              .evaluate(() => {
                for (const d of document.querySelectorAll("dialog[open]")) {
                  try {
                    d.close();
                  } catch {
                    d.removeAttribute("open");
                  }
                }
                for (const d of document.querySelectorAll('[role="dialog"], [role="alertdialog"]')) {
                  if (d.tagName === "DIALOG" || getComputedStyle(d).display === "none") continue;
                  const btn = Array.from(d.querySelectorAll('[data-dismiss], [data-bs-dismiss], [data-close], [aria-label*="close" i], button')).find(
                    (b) => b.hasAttribute("data-dismiss") || b.hasAttribute("data-bs-dismiss") || b.hasAttribute("data-close") || /close|cancel|dismiss|đóng|hủy|×/i.test(`${b.getAttribute("aria-label") || ""} ${b.textContent || ""}`)
                  );
                  if (btn) btn.click();
                }
              })
              .catch(() => {});
            await page.waitForTimeout(40);
          }
          await page.evaluate(() => {
            document.querySelectorAll("[data-dsaf-dlg-nested]").forEach((el) => el.removeAttribute("data-dsaf-dlg-nested"));
          }).catch(() => {});
        }
      } finally {
        await page
          .evaluate(() => {
            document
              .querySelectorAll("[data-dsaf-dlg-trigger], [data-dsaf-dlg-nested]")
              .forEach((el) => {
                el.removeAttribute("data-dsaf-dlg-trigger");
                el.removeAttribute("data-dsaf-dlg-nested");
              });
          })
          .catch(() => {});
      }
    }
  }

  const evalRes = evaluateModalStackSnapshot({ dialogs: observedDialogs, escapeSteps, openSteps });
  return {
    dialogsTested: observedDialogs.length,
    triggersTested,
    closedDialogCount,
    violations: evalRes.violations,
    findings: evalRes.findings,
    passed: evalRes.passed,
  };
}

/**
 * Probe 1d (Wave 6): WCAG 2.4.7 / 2.4.13 Pixel-Diff Focus Appearance.
 * Evaluates whether keyboard focus visibly alters rendered pixels with >= 3:1 contrast
 * (`aaa=false`: >= 1px equivalent perimeter, `aaa=true`: >= 2px perimeter -> `dsaf/runtime-focus-pixel-fail`).
 */
export function evaluateFocusPixelDiff(beforePng, afterPng, opts = {}) {
  const aaa = Boolean(opts.aaa);
  const minIndicatorContrast =
    typeof opts.minIndicatorContrast === "number" && Number.isFinite(opts.minIndicatorContrast)
      ? opts.minIndicatorContrast
      : 3.0;
  const label = String(opts.label || "control");
  const file = String(opts.file || "runtime");
  const focusRect = opts.focusRect || null;

  if (
    !beforePng?.rgba ||
    !afterPng?.rgba ||
    beforePng.width !== afterPng.width ||
    beforePng.height !== afterPng.height ||
    beforePng.width <= 0 ||
    beforePng.height <= 0
  ) {
    return {
      checked: false,
      skippedReason: "dimension_mismatch_or_missing",
      changedPixels: 0,
      contrastPassPixels: 0,
      maxContrastRatio: 1,
      estimatedThicknessPx: 0,
      passed: true,
      findings: [],
    };
  }

  const { width, height, rgba: bRgba } = beforePng;
  const aRgba = afterPng.rgba;
  let changedPixels = 0;
  let contrastPassPixels = 0;
  let maxContrastRatio = 1;

  for (let i = 0; i < bRgba.length; i += 4) {
    if (bRgba[i + 3] < 64 && aRgba[i + 3] < 64) continue;
    const dr = Math.abs(bRgba[i] - aRgba[i]);
    const dg = Math.abs(bRgba[i + 1] - aRgba[i + 1]);
    const db = Math.abs(bRgba[i + 2] - aRgba[i + 2]);
    if (Math.max(dr, dg, db) < 12) continue;
    changedPixels++;
    const ratio = wcagContrast(
      [bRgba[i], bRgba[i + 1], bRgba[i + 2]],
      [aRgba[i], aRgba[i + 1], aRgba[i + 2]]
    );
    if (ratio > maxContrastRatio) maxContrastRatio = ratio;
    if (ratio >= minIndicatorContrast) contrastPassPixels++;
  }

  const perimeterPx = focusRect
    ? Math.max(8, 2 * ((Number(focusRect.width) || 10) + (Number(focusRect.height) || 10)))
    : Math.max(8, 2 * Math.min(width, height));
  const estimatedThicknessPx = contrastPassPixels / perimeterPx;
  const changedThicknessPx = changedPixels / perimeterPx;
  const passed = aaa
    ? changedPixels >= 8 && estimatedThicknessPx >= 1.5 && maxContrastRatio >= minIndicatorContrast
    : (changedPixels >= 4 && contrastPassPixels >= 4 && estimatedThicknessPx >= 0.4 && maxContrastRatio >= minIndicatorContrast) ||
      (changedPixels >= Math.max(8, Math.round(perimeterPx * 0.4)) && maxContrastRatio >= 1.5);

  const findings = [];
  if (!passed) {
    const reqDesc = aaa ? ">= 2px perimeter @ 3:1 (WCAG 2.4.13)" : "visible indicator (WCAG 2.4.7)";
    findings.push({
      ruleId: "dsaf/runtime-focus-pixel-fail",
      tier: "floor",
      severity: "error",
      file,
      line: 1,
      bbox: focusRect || undefined,
      message: `Control '${label}' failed focus pixel-diff check (${reqDesc}): changedPx=${changedPixels}, contrastPassPx=${contrastPassPixels}, estThickness=${estimatedThicknessPx.toFixed(2)}px, maxRatio=${maxContrastRatio.toFixed(2)}:1.`,
    });
  }

  return {
    checked: true,
    aaa,
    changedPixels,
    contrastPassPixels,
    maxContrastRatio: Number(maxContrastRatio.toFixed(2)),
    estimatedThicknessPx: Number(estimatedThicknessPx.toFixed(2)),
    passed,
    findings,
  };
}

export async function auditFocusPixelAppearance(page, opts = {}) {
  if (opts.readOnly) {
    return { checked: true, readOnlySkipped: true, testedCount: 0, violations: [], findings: [], passed: true };
  }
  const savedScroll = await captureScrollPosition(page);
  const violations = [];
  const findings = [];
  let testedCount = 0;
  let eligibleCount = 0;

  try {
    const targets = await page.evaluate(() => {
      const DEV_SEL =
        "nextjs-portal, vite-error-overlay, [data-nextjs-toast], [data-nextjs-dialog-overlay], #__next-build-indicator";
      const queryAllDeep = (selector, root = document) => {
        const out = [];
        const seen = new Set();
        const walk = (scope) => {
          if (!scope || typeof scope.querySelectorAll !== "function") return;
          for (const node of scope.querySelectorAll(selector)) {
            if (!seen.has(node)) {
              seen.add(node);
              out.push(node);
            }
          }
          for (const host of scope.querySelectorAll("*")) {
            if (host.shadowRoot) walk(host.shadowRoot);
          }
        };
        walk(root);
        return out;
      };
      const isVisible = (el) => {
        if (!el || el.nodeType !== 1) return false;
        if (el.matches(DEV_SEL) || el.closest(DEV_SEL) || el.closest('[hidden], [inert], [aria-hidden="true"], details:not([open])')) return false;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 6 && r.height >= 6;
      };
      const sel =
        'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [role="button"]';
      const out = [];
      let idx = 0;
      for (const el of queryAllDeep(sel)) {
        if (out.length >= 6) break;
        if (!isVisible(el) || el.getAttribute("aria-disabled") === "true" || el.closest("fieldset[disabled]")) continue;
        const tok = `dsaf-fp-${idx++}`;
        el.setAttribute("data-dsaf-fp", tok);
        const r = el.getBoundingClientRect();
        const label = (el.textContent || el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.tagName).trim().slice(0, 32);
        out.push({
          tok,
          label,
          rect: { left: r.left, top: r.top, width: r.width, height: r.height },
          vw: window.innerWidth,
          vh: window.innerHeight,
        });
      }
      return out;
    });

    eligibleCount = targets.length;
    await applyScreenshotStabilization(page, null);
    for (const t of targets) {
      const box = await page.evaluate((tok) => {
        const queryAllDeep = (selector, root = document) => {
          const out = [];
          const walk = (scope) => {
            if (!scope || typeof scope.querySelectorAll !== "function") return;
            for (const n of scope.querySelectorAll(selector)) out.push(n);
            for (const h of scope.querySelectorAll("*")) {
              if (h.shadowRoot) walk(h.shadowRoot);
            }
          };
          walk(root);
          return out;
        };
        const el = queryAllDeep(`[data-dsaf-fp="${tok}"]`)[0];
        if (!el) return null;
        if (typeof el.scrollIntoView === "function") {
          el.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
        const active = document.activeElement;
        if (active && typeof active.blur === "function") active.blur();
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return {
          left: r.left,
          top: r.top,
          width: r.width,
          height: r.height,
          vw: window.innerWidth,
          vh: window.innerHeight,
        };
      }, t.tok);
      if (!box) continue;

      const x = Math.max(0, Math.floor(box.left - 6));
      const y = Math.max(0, Math.floor(box.top - 6));
      const w = Math.max(1, Math.min(box.vw - x, Math.ceil(box.width + 12)));
      const h = Math.max(1, Math.min(box.vh - y, Math.ceil(box.height + 12)));
      if (w < 4 || h < 4) continue;

      const beforeBuf = await page.screenshot({ clip: { x, y, width: w, height: h } }).catch(() => null);
      if (!beforeBuf) continue;

      await page.keyboard.press("Shift").catch(() => {});
      const focused = await page.evaluate((tok) => {
        const queryAllDeep = (selector, root = document) => {
          const out = [];
          const walk = (scope) => {
            if (!scope || typeof scope.querySelectorAll !== "function") return;
            for (const n of scope.querySelectorAll(selector)) out.push(n);
            for (const h of scope.querySelectorAll("*")) {
              if (h.shadowRoot) walk(h.shadowRoot);
            }
          };
          walk(root);
          return out;
        };
        const el = queryAllDeep(`[data-dsaf-fp="${tok}"]`)[0];
        if (!el || typeof el.focus !== "function") return false;
        try {
          el.focus({ focusVisible: true, preventScroll: true });
        } catch {
          el.focus({ preventScroll: true });
        }
        let ae = document.activeElement;
        while (ae && ae.shadowRoot && ae.shadowRoot.activeElement) ae = ae.shadowRoot.activeElement;
        return ae === el;
      }, t.tok);
      if (!focused) continue;

      await page.waitForTimeout(24);
      const afterBuf = await page.screenshot({ clip: { x, y, width: w, height: h } }).catch(() => null);
      if (!afterBuf) continue;

      testedCount++;
      const res = evaluateFocusPixelDiff(decodePngRgba(beforeBuf), decodePngRgba(afterBuf), {
        aaa: Boolean(opts.focusAaa),
        focusRect: { left: box.left, top: box.top, width: box.width, height: box.height },
        label: t.label,
        file: opts.file || "runtime",
      });
      if (!res.passed) {
        violations.push({ label: t.label, ...res });
        findings.push(...res.findings);
      }
    }
  } finally {
    await page
      .evaluate(() => {
        const queryAllDeep = (selector, root = document) => {
          const out = [];
          const walk = (scope) => {
            if (!scope || typeof scope.querySelectorAll !== "function") return;
            for (const n of scope.querySelectorAll(selector)) out.push(n);
            for (const h of scope.querySelectorAll("*")) {
              if (h.shadowRoot) walk(h.shadowRoot);
            }
          };
          walk(root);
          return out;
        };
        const ae = document.activeElement;
        if (ae && typeof ae.blur === "function") ae.blur();
        for (const el of queryAllDeep("[data-dsaf-fp]")) el.removeAttribute("data-dsaf-fp");
      })
      .catch(() => {});
    await restoreScreenshotStabilization(page);
    await restoreScrollPosition(page, savedScroll);
  }

  return { checked: true, eligibleCount, testedCount, violations, findings, passed: findings.length === 0 };
}

/**
 * Probe 1e (Wave 6): WCAG 1.4.12 Text-Spacing Torture Test.
 */
export function evaluateTextSpacingSnapshot(beforeItems = [], afterItems = [], opts = {}) {
  const file = String(opts.file || "runtime");
  const beforeMap = new Map(beforeItems.map((item, idx) => [item.id ?? idx, item]));
  const violations = [];
  const findings = [];
  const needsReview = [];

  for (let i = 0; i < afterItems.length; i++) {
    const after = afterItems[i];
    const before = beforeMap.get(after.id ?? i);
    if (!before) continue;
    const beforeClippedX = before.clipX && before.scrollWidth > before.clientWidth + 2;
    const beforeClippedY = before.clipY && before.scrollHeight > before.clientHeight + 2;
    const afterClippedX = after.clipX && after.scrollWidth > after.clientWidth + 2;
    const afterClippedY = after.clipY && after.scrollHeight > after.clientHeight + 2;
    const newlyClipped = (!beforeClippedX && afterClippedX) || (!beforeClippedY && afterClippedY);
    if (!newlyClipped && beforeClippedX && afterClippedX && after.scrollWidth > before.scrollWidth + 4) {
      // B5: text the page already truncates loses more under text spacing. Whether the full text is reachable
      // elsewhere (tooltip, detail view) cannot be decided here, so it is neither a pass nor a Floor finding.
      needsReview.push({
        ruleId: "dsaf/runtime-text-spacing-clip",
        engine: "dsaf",
        file,
        message: `'${after.label || after.tag}' is already truncated and hides ${after.scrollWidth - before.scrollWidth}px more under WCAG 1.4.12 text spacing; check that the full text is available elsewhere.`,
      });
    }
    if (newlyClipped) {
      violations.push({
        label: after.label || after.tag || "element",
        scrollWidth: after.scrollWidth,
        clientWidth: after.clientWidth,
        scrollHeight: after.scrollHeight,
        clientHeight: after.clientHeight,
      });
      findings.push({
        ruleId: "dsaf/runtime-text-spacing-clip",
        tier: "floor",
        severity: "error",
        file,
        line: 1,
        bbox: after.bbox || undefined,
        message: `WCAG 1.4.12 text-spacing overrides caused text clipping in '${after.label || after.tag}' (${after.scrollWidth}x${after.scrollHeight} in ${after.clientWidth}x${after.clientHeight}).`,
      });
    }
  }

  return {
    checked: true,
    testedCount: Math.min(beforeItems.length, afterItems.length),
    violations,
    findings,
    needsReview,
    passed: violations.length === 0,
  };
}

export async function auditTextSpacingTorture(page, opts = {}) {
  if (opts.readOnly) {
    return { checked: true, readOnlySkipped: true, testedCount: 0, violations: [], findings: [], passed: true };
  }
  const measureItems = () =>
    page.evaluate(() => {
      const DEV_SEL =
        "nextjs-portal, vite-error-overlay, [data-nextjs-toast], [data-nextjs-dialog-overlay], #__next-build-indicator";
      const out = [];
      let idx = 0;
      for (const el of document.querySelectorAll("h1, h2, h3, h4, p, a, button, label, li, td, th, span")) {
        if (out.length >= 60) break;
        if (el.matches(DEV_SEL) || el.closest(DEV_SEL) || el.closest("[hidden], [inert], details:not([open])")) continue;
        const txt = (el.textContent || "").trim();
        if (!txt) continue;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        let id = el.getAttribute("data-dsaf-ts");
        if (!id) {
          id = `ts-${idx++}`;
          el.setAttribute("data-dsaf-ts", id);
        }
        const ox = (cs.overflowX || "").toLowerCase();
        const oy = (cs.overflowY || "").toLowerCase();
        const clipX = ox === "hidden" || ox === "clip" || cs.textOverflow === "ellipsis";
        const clipY = oy === "hidden" || oy === "clip";
        out.push({
          id,
          tag: el.tagName.toLowerCase(),
          label: `${el.tagName.toLowerCase()}("${txt.slice(0, 24)}")`,
          clipX,
          clipY,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          bbox: { left: r.left, top: r.top, width: r.width, height: r.height },
        });
      }
      return out;
    });

  let beforeItems = [];
  let afterItems = [];
  try {
    beforeItems = await measureItems();
    await page.evaluate(() => {
      if (!document.getElementById("dsaf-wcag1412-style")) {
        const st = document.createElement("style");
        st.id = "dsaf-wcag1412-style";
        st.textContent =
          "html body *, html body *::before, html body *::after { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; } p { margin-bottom: 2em !important; }";
        (document.head || document.documentElement).appendChild(st);
      }
      void document.documentElement.offsetHeight;
    });
    afterItems = await measureItems();
  } finally {
    await page
      .evaluate(() => {
        const st = document.getElementById("dsaf-wcag1412-style");
        if (st) st.remove();
        for (const el of document.querySelectorAll("[data-dsaf-ts]")) el.removeAttribute("data-dsaf-ts");
        void document.documentElement.offsetHeight;
      })
      .catch(() => {});
  }

  return evaluateTextSpacingSnapshot(beforeItems, afterItems, { file: opts.file || "runtime" });
}

/**
 * Probe 1f (Wave 6): WCAG 1.4.4 200% Root Font-Size Zoom Resilience.
 */
export function evaluateZoom200Snapshot(beforeSnap = {}, afterSnap = {}, opts = {}) {
  const file = String(opts.file || "runtime");
  const violations = [];
  const findings = [];
  const needsReview = [];
  const beforeOverflow = Number(beforeSnap.docOverflowPx || 0);
  const afterOverflow = Number(afterSnap.docOverflowPx || 0);

  if (afterOverflow > 4 && afterOverflow > beforeOverflow + 4) {
    violations.push({
      kind: "horizontal-overflow",
      label: "document",
      overflowPx: Math.round(afterOverflow),
    });
    findings.push({
      ruleId: "dsaf/runtime-zoom-200-clip",
      tier: "floor",
      severity: "error",
      file,
      line: 1,
      message: `WCAG 1.4.4 200% font-size zoom induced horizontal overflow (${Math.round(afterOverflow)}px).`,
    });
  }

  const beforeMap = new Map((beforeSnap.controls || []).map((c, idx) => [c.id ?? idx, c]));
  for (let i = 0; i < (afterSnap.controls || []).length; i++) {
    const a = afterSnap.controls[i];
    const b = beforeMap.get(a.id ?? i);
    if (!b) continue;
    const beforeClipped = b.clipped === true;
    const afterClipped = a.clipped === true;
    const bSw = Number(b.scrollWidth);
    const aSw = Number(a.scrollWidth);
    const aCw = Number(a.clientWidth);
    const bSh = Number(b.scrollHeight);
    const aSh = Number(a.scrollHeight);
    const aCh = Number(a.clientHeight);
    const clipX = a.clipX === true || a.clipped === true;
    const clipY = a.clipY === true || a.clipped === true;
    const worsenedX =
      clipX &&
      Number.isFinite(bSw) &&
      Number.isFinite(aSw) &&
      Number.isFinite(aCw) &&
      aSw > bSw + 4 &&
      aSw > aCw + 3;
    const worsenedY =
      clipY &&
      Number.isFinite(bSh) &&
      Number.isFinite(aSh) &&
      Number.isFinite(aCh) &&
      aSh > bSh + 4 &&
      aSh > aCh + 3;
    // B5: nowrap text cut by an ancestor box, and cut further (or newly) once the text is doubled.
    const aAnc = Number(a.ancOverflowPx);
    if (Number.isFinite(aAnc) && aAnc > 3 && aAnc > (Number(b.ancOverflowPx) || 0) + 4) {
      violations.push({ kind: "ancestor-nowrap-clip", label: a.label, selector: a.selector, overflowPx: Math.round(aAnc) });
      findings.push({
        ruleId: "dsaf/runtime-zoom-200-clip",
        tier: "floor",
        severity: "error",
        engine: "dsaf",
        file,
        line: 1,
        ...(a.selector ? { selector: a.selector } : {}),
        bbox: a.bbox || undefined,
        message: `WCAG 1.4.4 200% font-size zoom: nowrap text '${a.label}' is cut off by its fixed-width container (${Math.round(aAnc)}px hidden, ${Math.round(Number(b.ancOverflowPx) || 0)}px before zoom).`,
      });
      continue;
    }
    if (((!beforeClipped && afterClipped) || worsenedX || worsenedY) && b.fullTextNearby && a.isInteractive === false) {
      // B4 (ACT 59br37 passed 2, 3): clipped text followed by a link or button may offer the full text there; undecidable here.
      needsReview.push({
        ruleId: "dsaf/runtime-zoom-200-clip",
        engine: "dsaf",
        file,
        message: `WCAG 1.4.4 200% font-size zoom clips text container '${a.label}', which is followed by a link or button; check that it gives the full text.`,
      });
      continue;
    }
    if ((!beforeClipped && afterClipped) || worsenedX || worsenedY) {
      violations.push({ kind: "control-clip", label: a.label });
      findings.push({
        ruleId: "dsaf/runtime-zoom-200-clip",
        tier: "floor",
        severity: "error",
        file,
        line: 1,
        bbox: a.bbox || undefined,
        message: `WCAG 1.4.4 200% font-size zoom clipped ${a.isInteractive === false ? "text container" : "interactive control"} '${a.label}'.`,
      });
    }
  }

  return { checked: true, violations, findings, needsReview, passed: findings.length === 0 };
}

export async function auditZoom200Resilience(page, opts = {}) {
  if (opts.readOnly) {
    return { checked: true, readOnlySkipped: true, violations: [], findings: [], needsReview: [], passed: true };
  }
  const collectBeforeSnap = () =>
    page.evaluate(() => {
      const vw = window.innerWidth;
      const docOverflowPx = Math.max(0, document.documentElement.scrollWidth - vw);
      const isVisuallyHiddenEl = (el, cs, r) => {
        if (r.width <= 2 || r.height <= 2) return true;
        if (el.matches(".sr-only, .skip-link, .visually-hidden")) return true;
        if (cs.clipPath && /inset\(\s*(?:50|100)%[^)]*\)/i.test(cs.clipPath)) return true;
        if ((cs.position === "absolute" || cs.position === "fixed") && cs.clip && cs.clip !== "auto") {
          const cm = /^rect\(\s*([-+]?[\d.]+)(?:px)?\s*,\s*([-+]?[\d.]+)(?:px)?\s*,\s*([-+]?[\d.]+)(?:px)?\s*,\s*([-+]?[\d.]+)(?:px)?\s*\)$/i.exec(
            cs.clip.trim()
          );
          if (cm && (parseFloat(cm[2]) <= parseFloat(cm[4]) || parseFloat(cm[3]) <= parseFloat(cm[1]))) return true;
        }
        return false;
      };
      const hasDirectText = (el) =>
        Array.from(el?.childNodes || []).some((n) => n.nodeType === 3 && (n.textContent || "").trim().length > 0);
      const controls = [];
      const seen = new Set();
      let idx = 0;
      const pushEl = (el, isInteractive) => {
        if (seen.has(el)) return false;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
        if (el.closest('[hidden], [inert], [aria-hidden="true"], details:not([open])')) return false;
        const r = el.getBoundingClientRect();
        if (isVisuallyHiddenEl(el, cs, r)) return false;
        const origFs = parseFloat(cs.fontSize);
        if (!Number.isFinite(origFs) || origFs <= 0) return false;
        seen.add(el);
        let id = el.getAttribute("data-dsaf-z2");
        if (!id) {
          id = `z2-${idx++}`;
          el.setAttribute("data-dsaf-z2", id);
        }
        el.setAttribute("data-dsaf-z2-fs", String(origFs));
        el.setAttribute("data-dsaf-z2-kind", isInteractive ? "interactive" : "text");
        const ox = (cs.overflowX || "").toLowerCase();
        const oy = (cs.overflowY || "").toLowerCase();
        const clipX = ox === "hidden" || ox === "clip" || cs.textOverflow === "ellipsis";
        const clipY = oy === "hidden" || oy === "clip";
        const clipped =
          (clipX && el.scrollWidth > el.clientWidth + 3) ||
          (clipY && el.scrollHeight > el.clientHeight + 3);
        const label = (el.textContent || el.getAttribute("aria-label") || el.tagName).trim().slice(0, 28);
        if (!isInteractive && !clipX && /^(nowrap|pre)$/.test(cs.whiteSpace)) {
          // Nearest ancestor (max 4 levels) that hides horizontal overflow and exists only to hold this text.
          for (let a = el.parentElement, d = 0; a && a !== document.body && d < 4; a = a.parentElement, d++) {
            const ax = getComputedStyle(a).overflowX;
            if (ax === "auto" || ax === "scroll") break;
            if (ax !== "hidden" && ax !== "clip") continue;
            if (a.clientWidth > 2 && (a.textContent || "").trim() === (el.textContent || "").trim()) {
              a.setAttribute("data-dsaf-z2-anc", `${a.getAttribute("data-dsaf-z2-anc") || ""} ${id}`.trim());
            }
            break;
          }
        }
        // B5: nowrap text cut horizontally by an ancestor box (the element itself does not clip, so scrollWidth says nothing).
        let ancOverflowPx;
        const anc = document.querySelector(`[data-dsaf-z2-anc~="${id}"]`);
        if (anc) {
          const range = document.createRange();
          range.selectNodeContents(el);
          const tr = range.getBoundingClientRect();
          const ar = anc.getBoundingClientRect();
          const aLeft = ar.left + anc.clientLeft;
          ancOverflowPx = Math.max(0, tr.right - (aLeft + anc.clientWidth), aLeft - tr.left);
        }
        controls.push({
          id,
          label,
          isInteractive,
          clipped,
          clipX,
          clipY,
          ancOverflowPx,
          fullTextNearby: Boolean(el.nextElementSibling?.matches("a[href], button, [role=button]")),
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          bbox: { left: r.left, top: r.top, width: r.width, height: r.height },
        });
        return true;
      };

      let interactiveCount = 0;
      for (const el of document.querySelectorAll("button, a[href], input:not([type=hidden]), select, textarea, [role=button]")) {
        if (interactiveCount >= 40) break;
        if (pushEl(el, true)) interactiveCount++;
      }
      let textCount = 0;
      for (const el of document.querySelectorAll("p, div, span, li, h1, h2, h3, h4, h5, h6, label, td, th")) {
        if (textCount >= 40) break;
        if (seen.has(el) || el.closest("button, a[href], [role=button]")) continue;
        if (!hasDirectText(el)) continue;
        if (pushEl(el, false)) textCount++;
      }
      return { docOverflowPx, controls };
    });

  const measureAfterSnap = () =>
    page.evaluate(() => {
      const vw = window.innerWidth;
      const docOverflowPx = Math.max(0, document.documentElement.scrollWidth - vw);
      const controls = [];
      for (const el of document.querySelectorAll("[data-dsaf-z2]")) {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const ox = (cs.overflowX || "").toLowerCase();
        const oy = (cs.overflowY || "").toLowerCase();
        const clipX = ox === "hidden" || ox === "clip" || cs.textOverflow === "ellipsis";
        const clipY = oy === "hidden" || oy === "clip";
        const clipped =
          (clipX && el.scrollWidth > el.clientWidth + 3) ||
          (clipY && el.scrollHeight > el.clientHeight + 3);
        const label = (el.textContent || el.getAttribute("aria-label") || el.tagName).trim().slice(0, 28);
        const id = el.getAttribute("data-dsaf-z2");
        // B5: nowrap text cut horizontally by an ancestor box (the element itself does not clip, so scrollWidth says nothing).
        let ancOverflowPx;
        const anc = document.querySelector(`[data-dsaf-z2-anc~="${id}"]`);
        if (anc) {
          const range = document.createRange();
          range.selectNodeContents(el);
          const tr = range.getBoundingClientRect();
          const ar = anc.getBoundingClientRect();
          const aLeft = ar.left + anc.clientLeft;
          ancOverflowPx = Math.max(0, tr.right - (aLeft + anc.clientWidth), aLeft - tr.left);
        }
        controls.push({
          id,
          ancOverflowPx,
          selector: el.id ? `#${CSS.escape(el.id)}` : `${el.tagName.toLowerCase()}${typeof el.className === "string" && el.className.trim() ? `.${CSS.escape(el.className.trim().split(/\s+/)[0])}` : ""}`,
          label,
          isInteractive: el.getAttribute("data-dsaf-z2-kind") !== "text",
          clipped,
          clipX,
          clipY,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          bbox: { left: r.left, top: r.top, width: r.width, height: r.height },
        });
      }
      return { docOverflowPx, controls };
    });

  let beforeSnap = {};
  let afterSnap = {};
  try {
    beforeSnap = await collectBeforeSnap();
    await page.evaluate(() => {
      const baseFs = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      if (!document.getElementById("dsaf-wcag144-zoom200")) {
        const st = document.createElement("style");
        st.id = "dsaf-wcag144-zoom200";
        st.textContent = `html { font-size: ${(baseFs * 2).toFixed(2)}px !important; }`;
        (document.head || document.documentElement).appendChild(st);
      }
      void document.documentElement.offsetHeight;
      for (const el of document.querySelectorAll("[data-dsaf-z2]")) {
        const origFs = parseFloat(el.getAttribute("data-dsaf-z2-fs") || "");
        const curFs = parseFloat(getComputedStyle(el).fontSize);
        if (Number.isFinite(origFs) && origFs > 0 && Number.isFinite(curFs) && curFs < origFs * 1.8) {
          el.dataset.dsafZ2InlineFs = el.style.getPropertyValue("font-size");
          el.dataset.dsafZ2InlinePrio = el.style.getPropertyPriority("font-size");
          el.dataset.dsafZ2Patched = "1";
          el.style.setProperty("font-size", `${(origFs * 2).toFixed(2)}px`, "important");
        }
      }
      void document.documentElement.offsetHeight;
    });
    afterSnap = await measureAfterSnap();
  } finally {
    await page
      .evaluate(() => {
        for (const el of document.querySelectorAll('[data-dsaf-z2-patched="1"]')) {
          if (el.dataset.dsafZ2InlineFs) {
            el.style.setProperty("font-size", el.dataset.dsafZ2InlineFs, el.dataset.dsafZ2InlinePrio || "");
          } else {
            el.style.removeProperty("font-size");
          }
          delete el.dataset.dsafZ2InlineFs;
          delete el.dataset.dsafZ2InlinePrio;
          delete el.dataset.dsafZ2Patched;
        }
        const st = document.getElementById("dsaf-wcag144-zoom200");
        if (st) st.remove();
        for (const el of document.querySelectorAll("[data-dsaf-z2-anc]")) el.removeAttribute("data-dsaf-z2-anc");
        for (const el of document.querySelectorAll("[data-dsaf-z2]")) {
          el.removeAttribute("data-dsaf-z2");
          el.removeAttribute("data-dsaf-z2-fs");
          el.removeAttribute("data-dsaf-z2-kind");
        }
        void document.documentElement.offsetHeight;
      })
      .catch(() => {});
  }

  return evaluateZoom200Snapshot(beforeSnap, afterSnap, { file: opts.file || "runtime" });
}

/**
 * Probe 1f-bis (Wave 8): WCAG 1.4.10 400% Reflow (320px CSS viewport from 1280px baseline).
 */
export function evaluateReflow400Snapshot(snap = {}, opts = {}) {
  const file = String(opts.file || "runtime");
  const viewportWidth = Number(snap.viewportWidth || 320);
  const docOverflowPx = Number(snap.docOverflowPx || 0);
  const violations = [];
  const findings = [];

  if (docOverflowPx > 4) {
    violations.push({
      kind: "horizontal-overflow",
      label: "document",
      viewportWidth,
      overflowPx: Math.round(docOverflowPx),
    });
    findings.push({
      ruleId: "dsaf/runtime-reflow-400-overflow",
      tier: "floor",
      severity: "error",
      file,
      line: 1,
      message: `WCAG 1.4.10 400% Reflow (${viewportWidth}px viewport) induced two-dimensional horizontal overflow (${Math.round(docOverflowPx)}px).`,
    });
  }

  for (const c of snap.controls || []) {
    if (!c) continue;
    if (c.overflowsRight === true || c.clipped === true) {
      violations.push({
        kind: c.overflowsRight ? "control-overflow-right" : "control-clip",
        label: c.label || "control",
        viewportWidth,
      });
      findings.push({
        ruleId: "dsaf/runtime-reflow-400-overflow",
        tier: "floor",
        severity: "error",
        file,
        line: 1,
        bbox: c.bbox || undefined,
        message: `WCAG 1.4.10 400% Reflow (${viewportWidth}px viewport) clipped or pushed control '${c.label}' past right edge.`,
      });
    }
  }

  return { checked: true, viewportWidth, docOverflowPx, violations, findings, passed: findings.length === 0 };
}

export async function auditReflow400(page, opts = {}) {
  if (opts.readOnly) {
    return { checked: true, readOnlySkipped: true, viewportWidth: 320, docOverflowPx: 0, violations: [], findings: [], passed: true };
  }
  const prevVp = typeof page.viewportSize === "function" ? page.viewportSize() : null;
  let snap = { viewportWidth: 320, docOverflowPx: 0, controls: [] };
  try {
    await page.setViewportSize({ width: 320, height: 256 });
    await page.waitForTimeout(40).catch(() => {});
    snap = await page.evaluate(() => {
      const vw = window.innerWidth || 320;
      const docOverflowPx = Math.max(0, document.documentElement.scrollWidth - vw);
      const controls = [];
      for (const el of document.querySelectorAll("button, a[href], input:not([type=hidden]), select, textarea, [role=button]")) {
        if (controls.length >= 40) break;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) continue;
        if (cs.clipPath && /inset\(\s*(?:50|100)%[^)]*\)/i.test(cs.clipPath)) continue;
        if ((cs.position === "absolute" || cs.position === "fixed") && cs.clip && cs.clip !== "auto") {
          const cm = /^rect\(\s*([-+]?[\d.]+)(?:px)?\s*,\s*([-+]?[\d.]+)(?:px)?\s*,\s*([-+]?[\d.]+)(?:px)?\s*,\s*([-+]?[\d.]+)(?:px)?\s*\)$/i.exec(
            cs.clip.trim()
          );
          if (cm && (parseFloat(cm[2]) <= parseFloat(cm[4]) || parseFloat(cm[3]) <= parseFloat(cm[1]))) continue;
        }
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        if (
          r.width <= 2 &&
          r.height <= 2 &&
          (cs.overflow === "hidden" || cs.overflowX === "hidden" || cs.overflowY === "hidden" || el.matches(".sr-only, .skip-link, .visually-hidden"))
        ) {
          continue;
        }
        const ox = (cs.overflowX || "").toLowerCase();
        const oy = (cs.overflowY || "").toLowerCase();
        const clipped =
          ((ox === "hidden" || ox === "clip" || cs.textOverflow === "ellipsis") && el.scrollWidth > el.clientWidth + 3) ||
          ((oy === "hidden" || oy === "clip") && el.scrollHeight > el.clientHeight + 3);
        const overflowsRight = r.right > vw + 4;
        const label = (el.textContent || el.getAttribute("aria-label") || el.tagName).trim().slice(0, 28);
        controls.push({
          label,
          clipped,
          overflowsRight,
          bbox: { left: r.left, top: r.top, width: r.width, height: r.height },
        });
      }
      return { viewportWidth: vw, docOverflowPx, controls };
    });
  } finally {
    if (prevVp && prevVp.width > 0 && prevVp.height > 0) {
      await page.setViewportSize(prevVp).catch(() => {});
      await page.waitForTimeout(40).catch(() => {});
    }
  }
  return evaluateReflow400Snapshot(snap, { file: opts.file || "runtime" });
}

/**
 * Probe 1g (Wave 6): Dark-Mode Un-Themed Light-Patch + Nested ThemeScope/Portal Leak.
 */
export function evaluateDarkLightPatches(snap = {}, opts = {}) {
  const file = String(opts.file || "runtime");
  if (!snap.isDarkTheme) {
    return {
      checked: false,
      skippedReason: "not_dark_surface",
      lightPatches: [],
      scopeMismatches: [],
      findings: [],
      passed: true,
    };
  }

  const lightPatches = [];
  const scopeMismatches = [];
  const findings = [];

  for (const p of snap.patches || []) {
    if (Number(p.width) >= 120 && Number(p.height) >= 80 && Number(p.alpha ?? 1) >= 0.85 && Number(p.luminance) > 0.72) {
      lightPatches.push(p);
      findings.push({
        ruleId: "dsaf/runtime-dark-light-patch",
        tier: "reflex",
        severity: "warning",
        file,
        line: 1,
        bbox: p.bbox || undefined,
        message: `Dark-mode surface contains large un-themed light patch '${p.label}' (${Math.round(p.width)}x${Math.round(p.height)}px, luminance=${Number(p.luminance).toFixed(2)}).`,
      });
    }
  }

  for (const s of snap.scopeMismatches || []) {
    if (Number(s.luminance) > 0.72) {
      scopeMismatches.push(s);
      findings.push({
        ruleId: "dsaf/runtime-theme-scope-leak",
        tier: "reflex",
        severity: "warning",
        file,
        line: 1,
        bbox: s.bbox || undefined,
        message: `Nested ThemeScope/portal '${s.label}' leaked a light surface (luminance=${Number(s.luminance).toFixed(2)}) inside dark root theme.`,
      });
    }
  }

  return {
    checked: true,
    lightPatches,
    scopeMismatches,
    findings,
    passed: findings.length === 0,
  };
}

export async function auditThemeScopeAndDarkPatches(page, opts = {}) {
  const snap = await page.evaluate(() => {
    const parseCol = (str) => {
      const m = String(str || "").trim().match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)$/);
      if (!m) return { r: 0, g: 0, b: 0, a: 0 };
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
    };
    const lum = ({ r, g, b }) => {
      const ch = (v) => {
        const s = v / 255;
        return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
    };
    const rootBg = parseCol(getComputedStyle(document.documentElement).backgroundColor);
    const bodyBg = document.body ? parseCol(getComputedStyle(document.body).backgroundColor) : { r: 0, g: 0, b: 0, a: 0 };
    const effectiveBg = bodyBg.a >= 0.5 ? bodyBg : rootBg.a >= 0.5 ? rootBg : null;
    const isDarkTheme = effectiveBg ? lum(effectiveBg) < 0.18 : false;
    if (!isDarkTheme) return { isDarkTheme: false, patches: [], scopeMismatches: [] };

    const patches = [];
    const scopeMismatches = [];
    const DEV_SEL =
      "nextjs-portal, vite-error-overlay, [data-nextjs-toast], [data-nextjs-dialog-overlay], #__next-build-indicator";
    const isVisible = (el) => {
      if (!el || el.nodeType !== 1 || el.matches(DEV_SEL) || el.closest(DEV_SEL)) return false;
      if (el.closest('[hidden], [inert], details:not([open]), [data-dsaf-allow-light], [data-dsaf-theme-preview]')) return false;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    for (const el of document.querySelectorAll("div, section, article, aside, form, table, pre, main, nav, header, footer")) {
      if (patches.length >= 20) break;
      if (!isVisible(el)) continue;
      if (["IMG", "SVG", "CANVAS", "VIDEO", "IFRAME"].includes(el.tagName)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 120 || r.height < 80) continue;
      const bg = parseCol(getComputedStyle(el).backgroundColor);
      if (bg.a < 0.85) continue;
      const l = lum(bg);
      if (l > 0.72) {
        const label = `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : el.className && typeof el.className === "string" ? `.${el.className.trim().split(/\s+/)[0]}` : ""}`;
        patches.push({
          label,
          width: r.width,
          height: r.height,
          alpha: bg.a,
          luminance: l,
          bbox: { left: r.left, top: r.top, width: r.width, height: r.height },
        });
      }
    }

    for (const el of document.querySelectorAll('[data-theme], [data-mode], [data-uxs-theme], [role="dialog"], [role="menu"], [data-portal], [data-radix-portal], [data-floating-ui-portal]')) {
      if (scopeMismatches.length >= 15) break;
      if (el === document.documentElement || el === document.body || !isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 24 || r.height < 24) continue;
      const explicitSubTheme =
        el.getAttribute("data-theme") || el.getAttribute("data-mode") || el.getAttribute("data-uxs-theme") || "";
      if (explicitSubTheme.toLowerCase() === "light" && el.matches("[data-dsaf-allow-light]")) continue;
      const bg = parseCol(getComputedStyle(el).backgroundColor);
      if (bg.a >= 0.85 && lum(bg) > 0.72) {
        scopeMismatches.push({
          label: `${el.tagName.toLowerCase()}${el.getAttribute("role") ? `[role=${el.getAttribute("role")}]` : ""}`,
          luminance: lum(bg),
          bbox: { left: r.left, top: r.top, width: r.width, height: r.height },
        });
      }
    }
    return { isDarkTheme, patches, scopeMismatches };
  });

  return evaluateDarkLightPatches(snap, { file: opts.file || "runtime" });
}

/**
 * Probe 1h (Wave 6): Diacritics (`Ẫ Ỗ Ữ ặ ỵ`) Ink-Box + Mobile iOS Input >= 16px + Invalid-vs-Disabled Delta-E.
 */
export function evaluateDiacriticAndInputHealth(snap = {}, opts = {}) {
  const file = String(opts.file || "runtime");
  const diacriticFailures = [];
  const iosInputFailures = [];
  const stateDistinctionFailures = [];
  const findings = [];

  for (const d of snap.diacritics || []) {
    const inkH = Number(d.inkHeightPx || 0);
    const boxH = Number(d.boxHeightPx || 0);
    const lh = Number(d.lineHeightPx || 0);
    const fs = Number(d.fontSizePx || 16);
    const clippedByBox = d.overflowHidden && boxH > 0 && inkH > boxH + 1.5;
    const clippedByLeading = fs > 0 && lh / fs < 1.15 && inkH > lh + 1.5;
    if (clippedByBox || clippedByLeading) {
      diacriticFailures.push(d);
      findings.push({
        ruleId: "dsaf/runtime-diacritic-clip",
        tier: "reflex",
        severity: "warning",
        file,
        line: 1,
        bbox: d.bbox || undefined,
        ...(d.selector ? { selector: d.selector } : {}),
        message: `Stacked diacritics (${d.realText ? `rendered text '${d.realText}'` : "'Ẫ Ỗ Ữ ặ ỵ'"}) ink height (${inkH.toFixed(1)}px) clips against box/line-height (${clippedByBox ? `${boxH.toFixed(1)}px` : `${lh.toFixed(1)}px`}) on '${d.label}'.`,
      });
    }
  }

  for (const inp of snap.iosInputs || []) {
    if (Number(inp.viewportWidth) <= 480 && Number(inp.fontSizePx) > 0 && Number(inp.fontSizePx) < 16) {
      iosInputFailures.push(inp);
      findings.push({
        ruleId: "dsaf/runtime-ios-input-zoom",
        tier: "floor",
        severity: "error",
        file,
        line: 1,
        bbox: inp.bbox || undefined,
        message: `Mobile input '${inp.label}' has font-size ${Number(inp.fontSizePx).toFixed(1)}px (< 16px), triggering automatic iOS Safari viewport zoom.`,
      });
    }
  }

  for (const pair of snap.statePairs || []) {
    const deBg = pair.invalidBg && pair.disabledBg ? oklabDeltaE(pair.invalidBg, pair.disabledBg) : 0;
    const deBorder = pair.invalidBorder && pair.disabledBorder ? oklabDeltaE(pair.invalidBorder, pair.disabledBorder) : 0;
    const deColor = pair.invalidColor && pair.disabledColor ? oklabDeltaE(pair.invalidColor, pair.disabledColor) : 0;
    const maxDe = Math.max(deBg, deBorder, deColor);
    const hasOpacityContrast = pair.kind === "disabled-vs-enabled" && Number(pair.opacityDelta || 0) >= 0.15;
    if (!hasOpacityContrast && maxDe < 8) {
      stateDistinctionFailures.push({ label: pair.label, maxDeltaE: Number(maxDe.toFixed(2)) });
      findings.push({
        ruleId: "dsaf/runtime-invalid-disabled-distinction",
        tier: "reflex",
        severity: "warning",
        file,
        line: 1,
        message: `Invalid, disabled, or enabled control states look perceptually indistinct on '${pair.label}' (max OKLab Delta-E=${maxDe.toFixed(2)} < 8).`,
      });
    }
  }

  return {
    checked: true,
    diacriticFailures,
    iosInputFailures,
    stateDistinctionFailures,
    findings,
    passed: iosInputFailures.length === 0,
    allPassed: findings.length === 0,
  };
}

export async function auditDiacriticsIosAndStates(page, opts = {}) {
  const mode = opts.mode || "desktop";
  const snap = await page.evaluate((m) => {
    const parseCol = (str) => {
      const mm = String(str || "").trim().match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)$/);
      return mm ? [Number(mm[1]), Number(mm[2]), Number(mm[3])] : null;
    };
    const isVisible = (el) => {
      if (!el || el.nodeType !== 1 || el.closest('[hidden], [inert], [aria-hidden="true"], details:not([open])')) return false;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const vw = window.innerWidth;
    const diacritics = [];
    const iosInputs = [];
    const statePairs = [];

    if (m === "mobile" || vw <= 480) {
      for (const el of document.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="range"]), select, textarea, [contenteditable="true"], [contenteditable=""]')) {
        if (iosInputs.length >= 25 || !isVisible(el)) continue;
        const cs = getComputedStyle(el);
        const fs = parseFloat(cs.fontSize) || 0;
        const r = el.getBoundingClientRect();
        iosInputs.push({
          label: el.getAttribute("aria-label") || el.getAttribute("name") || el.getAttribute("placeholder") || el.tagName.toLowerCase(),
          fontSizePx: fs,
          viewportWidth: vw,
          bbox: { left: r.left, top: r.top, width: r.width, height: r.height },
        });
      }
    }

    let invMeta = null;
    if (m === "desktop" || vw > 480) {
      const canvas = document.createElement("canvas");
      canvas.width = 400;
      canvas.height = 120;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        // B5: besides the hypothetical sample on headings and controls, measure text that really carries stacked
        // diacritics (two or more combining marks on one base letter) wherever it sits, with its own characters.
        const targets = Array.from(document.querySelectorAll("h1, h2, h3, button, [role='button'], input:not([type=hidden])")).map((el) => [el, "Ẫ Ỗ Ữ ặ ỵ", false]);
        const known = new Set(targets.map((t) => t[0]));
        let realCount = 0;
        for (const el of document.querySelectorAll("p, li, span, a, label, td, th, dt, dd, div, h4, h5, h6, blockquote, figcaption")) {
          if (realCount >= 20) break;
          if (known.has(el)) continue;
          const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" ").trim();
          if (!own || !/[\u0300-\u036f]{2}/.test(own.normalize("NFD"))) continue;
          targets.push([el, own.slice(0, 60), true]);
          realCount++;
        }
        for (const [el, sample, real] of targets) {
          if (diacritics.length >= 40 || !isVisible(el)) continue;
          const cs = getComputedStyle(el);
          const fs = parseFloat(cs.fontSize) || 16;
          const lh = cs.lineHeight === "normal" ? fs * 1.2 : parseFloat(cs.lineHeight) || fs * 1.2;
          const fontSpec = `${cs.fontStyle || "normal"} ${cs.fontWeight || "400"} ${fs}px ${cs.fontFamily || "sans-serif"}`;
          ctx.font = fontSpec;
          const tm = ctx.measureText(sample);
          const inkH =
            (Number(tm.actualBoundingBoxAscent) || fs * 0.85) + (Number(tm.actualBoundingBoxDescent) || fs * 0.25);
          const r = el.getBoundingClientRect();
          const pt = parseFloat(cs.paddingTop) || 0;
          const pb = parseFloat(cs.paddingBottom) || 0;
          const bt = parseFloat(cs.borderTopWidth) || 0;
          const bb = parseFloat(cs.borderBottomWidth) || 0;
          const contentH = Math.max(0, r.height - pt - pb - bt - bb);
          const oy = (cs.overflowY || cs.overflow || "").toLowerCase();
          diacritics.push({
            label: `${el.tagName.toLowerCase()}("${(el.textContent || el.getAttribute("placeholder") || "").trim().slice(0, 20)}")`,
            fontSizePx: fs,
            lineHeightPx: lh,
            inkHeightPx: Number(inkH.toFixed(2)),
            boxHeightPx: Number(contentH.toFixed(2)),
            overflowHidden: oy === "hidden" || oy === "clip",
            ...(real ? { realText: sample.slice(0, 24), selector: el.id ? `#${CSS.escape(el.id)}` : `${el.tagName.toLowerCase()}${typeof el.className === "string" && el.className.trim() ? `.${CSS.escape(el.className.trim().split(/\s+/)[0])}` : ""}` } : {}),
            bbox: { left: r.left, top: r.top, width: r.width, height: r.height },
          });
        }
      }

      const invalidEls = Array.from(document.querySelectorAll('[aria-invalid="true"]')).filter((el) => isVisible(el));
      const disabledEls = Array.from(document.querySelectorAll(':disabled, [aria-disabled="true"]')).filter((el) => isVisible(el));
      const findEnabledSameTag = (refEl) =>
        refEl
          ? Array.from(document.querySelectorAll(refEl.tagName.toLowerCase())).find(
              (el) =>
                isVisible(el) &&
                el !== refEl &&
                !el.disabled &&
                el.getAttribute("aria-disabled") !== "true" &&
                el.getAttribute("aria-invalid") !== "true"
            )
          : null;

      const pairedInvDis = [];
      const seenInvDisKeys = new Set();
      for (const inv of invalidEls) {
        for (const dis of disabledEls) {
          if (inv === dis || inv.tagName !== dis.tagName) continue;
          const k = `${inv.tagName}|${inv.className || ""}|${dis.tagName}|${dis.className || ""}`;
          if (seenInvDisKeys.has(k)) continue;
          seenInvDisKeys.add(k);
          pairedInvDis.push([inv, dis]);
          break;
        }
        if (pairedInvDis.length >= 5) break;
      }
      if (pairedInvDis.length === 0 && invalidEls.length > 0 && disabledEls.length > 0) {
        const inv = invalidEls[0];
        const dis = disabledEls.find((d) => d !== inv);
        if (dis) pairedInvDis.push([inv, dis]);
      }

      for (const [inv, dis] of pairedInvDis) {
        const ics = getComputedStyle(inv);
        const dcs = getComputedStyle(dis);
        statePairs.push({
          label: `${inv.tagName.toLowerCase()}[aria-invalid] vs :disabled`,
          invalidBg: parseCol(ics.backgroundColor),
          invalidBorder: parseCol(ics.borderColor),
          invalidColor: parseCol(ics.color),
          disabledBg: parseCol(dcs.backgroundColor),
          disabledBorder: parseCol(dcs.borderColor),
          disabledColor: parseCol(dcs.color),
        });
      }

      const seenDisEnKeys = new Set();
      let disEnCount = 0;
      for (const dis of disabledEls) {
        if (disEnCount >= 5) break;
        const en = findEnabledSameTag(dis);
        if (!en) continue;
        const k = `${dis.tagName}|${dis.className || ""}|${en.className || ""}`;
        if (seenDisEnKeys.has(k)) continue;
        seenDisEnKeys.add(k);
        disEnCount++;
        const ecs = getComputedStyle(en);
        const dcs = getComputedStyle(dis);
        statePairs.push({
          label: `${dis.tagName.toLowerCase()}:disabled vs enabled`,
          kind: "disabled-vs-enabled",
          invalidBg: parseCol(ecs.backgroundColor),
          invalidBorder: parseCol(ecs.borderColor),
          invalidColor: parseCol(ecs.color),
          disabledBg: parseCol(dcs.backgroundColor),
          disabledBorder: parseCol(dcs.borderColor),
          disabledColor: parseCol(dcs.color),
          opacityDelta: Math.abs((parseFloat(ecs.opacity) || 1) - (parseFloat(dcs.opacity) || 1)),
        });
      }

      const invalidEl = pairedInvDis[0]?.[0] || invalidEls[0] || null;
      const disabledEl = pairedInvDis[0]?.[1] || (invalidEl ? disabledEls.find((d) => d.tagName === invalidEl.tagName) : null) || disabledEls[0] || null;
      const enabledSameTagEl = findEnabledSameTag(invalidEl || disabledEl);
      if (invalidEl) {
        invalidEl.setAttribute("data-dsaf-inv-hover", "1");
        const ics = getComputedStyle(invalidEl);
        const ecs = enabledSameTagEl ? getComputedStyle(enabledSameTagEl) : null;
        const dcs = disabledEl ? getComputedStyle(disabledEl) : null;
        invMeta = {
          tag: invalidEl.tagName.toLowerCase(),
          restBg: parseCol(ics.backgroundColor),
          restBorder: parseCol(ics.borderColor),
          restColor: parseCol(ics.color),
          enabledBg: ecs ? parseCol(ecs.backgroundColor) : null,
          enabledBorder: ecs ? parseCol(ecs.borderColor) : null,
          enabledColor: ecs ? parseCol(ecs.color) : null,
          disabledBg: dcs ? parseCol(dcs.backgroundColor) : null,
          disabledBorder: dcs ? parseCol(dcs.borderColor) : null,
          disabledColor: dcs ? parseCol(dcs.color) : null,
        };
      }
    }
    return { diacritics, iosInputs, statePairs, invMeta };
  }, mode);

  if (snap.invMeta && !opts.readOnly) {
    const ctx = typeof page?.context === "function" ? page.context() : null;
    if (ctx && typeof ctx.newCDPSession === "function") {
      let cdpClient = null;
      let nodeId = null;
      try {
        cdpClient = await ctx.newCDPSession(page);
        await cdpClient.send("DOM.enable");
        await cdpClient.send("CSS.enable");
        const { root } = await cdpClient.send("DOM.getDocument", { depth: 1 });
        const qRes = await cdpClient.send("DOM.querySelector", { nodeId: root.nodeId, selector: '[data-dsaf-inv-hover="1"]' });
        if (qRes?.nodeId) {
          nodeId = qRes.nodeId;
          await cdpClient.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["hover"] });
          const hovColors = await page.evaluate(() => {
            const el = document.querySelector('[data-dsaf-inv-hover="1"]');
            if (!el) return null;
            const cs = getComputedStyle(el);
            const parseCol = (str) => {
              const mm = String(str || "").trim().match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)$/);
              return mm ? [Number(mm[1]), Number(mm[2]), Number(mm[3])] : null;
            };
            return {
              bg: parseCol(cs.backgroundColor),
              border: parseCol(cs.borderColor),
              color: parseCol(cs.color),
            };
          });
          if (hovColors) {
            if (snap.invMeta.disabledBg || snap.invMeta.disabledBorder || snap.invMeta.disabledColor) {
              snap.statePairs.push({
                label: `${snap.invMeta.tag}[aria-invalid]:hover vs :disabled`,
                invalidBg: hovColors.bg,
                invalidBorder: hovColors.border,
                invalidColor: hovColors.color,
                disabledBg: snap.invMeta.disabledBg,
                disabledBorder: snap.invMeta.disabledBorder,
                disabledColor: snap.invMeta.disabledColor,
              });
            }
            if (snap.invMeta.enabledBg || snap.invMeta.enabledBorder || snap.invMeta.enabledColor) {
              const restDe = Math.max(
                snap.invMeta.restBg && snap.invMeta.enabledBg ? oklabDeltaE(snap.invMeta.restBg, snap.invMeta.enabledBg) : 0,
                snap.invMeta.restBorder && snap.invMeta.enabledBorder ? oklabDeltaE(snap.invMeta.restBorder, snap.invMeta.enabledBorder) : 0,
                snap.invMeta.restColor && snap.invMeta.enabledColor ? oklabDeltaE(snap.invMeta.restColor, snap.invMeta.enabledColor) : 0
              );
              if (restDe >= 8) {
                snap.statePairs.push({
                  label: `${snap.invMeta.tag}[aria-invalid]:hover vs enabled`,
                  invalidBg: hovColors.bg,
                  invalidBorder: hovColors.border,
                  invalidColor: hovColors.color,
                  disabledBg: snap.invMeta.enabledBg,
                  disabledBorder: snap.invMeta.enabledBorder,
                  disabledColor: snap.invMeta.enabledColor,
                });
              }
            }
          }
        }
      } catch {
        // Non-Chromium or CDP unavailable: degrade gracefully without failing audit
      } finally {
        if (cdpClient && nodeId) {
          await cdpClient.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] }).catch(() => {});
        }
        if (cdpClient && typeof cdpClient.detach === "function") {
          await cdpClient.detach().catch(() => {});
        }
      }
    }
    await page
      .evaluate(() => {
        for (const el of document.querySelectorAll('[data-dsaf-inv-hover="1"]')) {
          el.removeAttribute("data-dsaf-inv-hover");
        }
      })
      .catch(() => {});
  }

  return evaluateDiacriticAndInputHealth(snap, { file: opts.file || "runtime" });
}

/**
 * Probe 1i (Wave 6): Opt-in Zero-JS Resilience Check (`--zero-js`).
 */
export function evaluateZeroJsSnapshot(snap = {}, opts = {}) {
  const file = String(opts.file || "runtime");
  const textLen = Number(snap.textLength || 0);
  const bodyH = Number(snap.bodyHeight || 0);
  const headingCount = Number(snap.visibleHeadingCount || 0);
  const loadingOnly = Boolean(snap.loadingOnly);
  const detailsCount = Number(snap.detailsCount || 0);
  const detailsToggleWorked = snap.detailsToggleWorked === undefined ? null : Boolean(snap.detailsToggleWorked);
  const formCount = Number(snap.formCount || 0);
  const formFieldCount = Number(snap.formFieldCount || 0);
  const hasNativeSubmit = snap.hasNativeSubmit === undefined ? null : Boolean(snap.hasNativeSubmit);
  const collapsed = textLen < 20 || loadingOnly || bodyH < 40;
  const detailsFailed = detailsCount > 0 && detailsToggleWorked === false;
  const failed = collapsed || detailsFailed;
  const findings = [];
  if (failed) {
    findings.push({
      ruleId: "dsaf/runtime-zero-js-fail",
      tier: "reflex",
      severity: "warning",
      file,
      line: 1,
      message: detailsFailed && !collapsed
        ? `Zero-JS native <details>/<summary> disclosure failed to toggle open state without JS.`
        : `Zero-JS page fallback collapsed (textLength=${textLen}, headings=${headingCount}, bodyHeight=${Math.round(bodyH)}px, loadingOnly=${loadingOnly}).`,
    });
  }
  return {
    checked: true,
    textLength: textLen,
    visibleHeadingCount: headingCount,
    bodyHeight: bodyH,
    loadingOnly,
    detailsCount,
    detailsToggleWorked,
    formCount,
    formFieldCount,
    hasNativeSubmit,
    findings,
    passed: !failed,
  };
}

export async function auditZeroJsResilience(browser, targetUrl, opts = {}) {
  if (!browser || !targetUrl || /^cdp:/i.test(targetUrl)) {
    return { checked: false, skippedReason: "cdp_or_missing_url", findings: [], passed: true };
  }
  const ctx = await browser.newContext({ javaScriptEnabled: false, acceptDownloads: false, serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
  const zPage = await ctx.newPage();
  try {
    const zNav = await installNavPolicy(zPage, targetUrl, { sameOriginOnly: opts.sameOriginOnly, notes: opts.navNotes });
    await zPage.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
    await zNav.arm();
    const snap = await zPage.evaluate(() => {
      const txt = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
      const bodyHeight = document.body ? document.body.getBoundingClientRect().height : 0;
      const headings = Array.from(document.querySelectorAll("h1, h2, h3")).filter((h) => {
        const cs = getComputedStyle(h);
        return cs.display !== "none" && cs.visibility !== "hidden";
      }).length;
      const loadingOnly = /^(?:loading\.{0,3}|please wait\.{0,3}|spinner)$/i.test(txt);
      const isVis = (el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0;
      };
      const visibleDetails = Array.from(document.querySelectorAll("details")).filter((d) => {
        const sum = d.querySelector(":scope > summary");
        return sum && isVis(sum);
      });
      if (visibleDetails[0]) visibleDetails[0].setAttribute("data-dsaf-zjs-det", "1");
      const forms = Array.from(document.querySelectorAll("form")).filter((f) => isVis(f));
      const formFieldCount = forms.reduce((acc, f) => acc + f.querySelectorAll("input:not([type=hidden]), select, textarea").length, 0);
      const hasNativeSubmit = forms.some((f) => Boolean(f.querySelector('button[type="submit"], button:not([type]), input[type="submit"]')));
      return {
        textLength: txt.length,
        visibleHeadingCount: headings,
        bodyHeight,
        loadingOnly,
        detailsCount: visibleDetails.length,
        initialDetailsOpen: visibleDetails[0] ? Boolean(visibleDetails[0].open) : null,
        formCount: forms.length,
        formFieldCount,
        hasNativeSubmit,
      };
    });
    if (snap.detailsCount > 0) {
      const sumLoc = zPage.locator('details[data-dsaf-zjs-det="1"] > summary').first();
      await sumLoc.click({ timeout: 2000 }).catch(() => {});
      const afterOpen = await zPage.evaluate(() => {
        const det = document.querySelector('details[data-dsaf-zjs-det="1"]');
        return det ? Boolean(det.open) : null;
      });
      snap.detailsToggleWorked = afterOpen !== null && afterOpen !== snap.initialDetailsOpen;
      if (snap.detailsToggleWorked) {
        await sumLoc.click({ timeout: 2000 }).catch(() => {});
      }
      await zPage
        .evaluate(() => {
          document.querySelector('details[data-dsaf-zjs-det="1"]')?.removeAttribute("data-dsaf-zjs-det");
        })
        .catch(() => {});
    }
    return evaluateZeroJsSnapshot(snap, { file: opts.file || targetUrl });
  } finally {
    await zPage.close().catch(() => {});
    await ctx.close().catch(() => {});
  }
}

function validateOutputAgainstRoots(targetPath, label, guardRoots = []) {
  const roots = Array.isArray(guardRoots) ? guardRoots.filter(Boolean) : [];
  if (roots.length === 0) return assertWritableOutputFile(targetPath, label);
  let out = null;
  for (const rootDir of roots) {
    out = assertWritableOutputFile(targetPath, label, { rootDir });
  }
  return out;
}

function writeValidatedBinaryFile(destPath, buf, label = "--out", guardRoots = []) {
  const absOut = validateOutputAgainstRoots(destPath, label, guardRoots);
  mkdirSync(dirname(absOut), { recursive: true });
  validateOutputAgainstRoots(destPath, label, guardRoots);
  try {
    if (lstatSync(absOut).isSymbolicLink()) {
      throw new Error(`Refusing symlinked output path '${label}': ${absOut}`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = openSync(absOut, flags, 0o666);
  } catch (err) {
    if (err?.code === "ELOOP") throw new Error(`Refusing symlinked output path '${label}': ${absOut}`);
    throw err;
  }
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(`Refusing non-regular output target '${label}': ${absOut}`);
    }
    const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf ?? ""));
    let offset = 0;
    while (offset < raw.length) {
      const wrote = writeSync(fd, raw, offset, raw.length - offset);
      if (wrote <= 0) throw new Error(`Short write for output '${label}': ${absOut}`);
      offset += wrote;
    }
  } finally {
    closeSync(fd);
  }
  return absOut;
}

/**
 * Probe 1j (Wave 6): Capture failure-overlay screenshot (`--annotate-failures`).
 */
export async function captureAnnotatedFailureScreenshot(page, boxes = [], outPath, opts = {}) {
  if (!outPath) return null;
  const label = opts.label || "--annotate-failures";
  const guardRoots = Array.isArray(opts.guardRoots) ? opts.guardRoots : opts.rootDir ? [opts.rootDir] : [];
  const resolvedOut = validateOutputAgainstRoots(outPath, label, guardRoots);
  const items = boxes.filter((b) => b && b.bbox && b.bbox.width > 0 && b.bbox.height > 0).slice(0, 32);
  await page.evaluate((list) => {
    for (const el of document.querySelectorAll('[data-dsaf-annotation="1"]')) el.remove();
    for (const item of list) {
      const div = document.createElement("div");
      div.setAttribute("data-dsaf-annotation", "1");
      const isFloor = item.tier === "floor";
      const borderColor = isFloor ? "#dc2626" : "#d97706";
      div.style.cssText = `position:fixed;left:${item.bbox.left}px;top:${item.bbox.top}px;width:${Math.max(4, item.bbox.width)}px;height:${Math.max(4, item.bbox.height)}px;border:2px solid ${borderColor};background:${isFloor ? "rgba(220,38,38,0.12)" : "rgba(217,119,6,0.12)"};z-index:2147483647;pointer-events:none;box-sizing:border-box;`;
      const lbl = document.createElement("span");
      lbl.textContent = String(item.ruleId || "issue").replace(/^dsaf\//, "");
      lbl.style.cssText = `position:absolute;top:-16px;left:0;background:${borderColor};color:#ffffff;font:bold 10px/14px ui-monospace,monospace;padding:1px 4px;white-space:nowrap;border-radius:2px;`;
      div.appendChild(lbl);
      (document.body || document.documentElement).appendChild(div);
    }
  }, items);
  let pngBuf;
  try {
    pngBuf = await captureStabilizedScreenshot(page, { fullPage: false, mask: null });
  } finally {
    await page
      .evaluate(() => {
        for (const el of document.querySelectorAll('[data-dsaf-annotation="1"]')) el.remove();
      })
      .catch(() => {});
  }
  return writeValidatedBinaryFile(resolvedOut, pngBuf, label, guardRoots);
}

/**
 * Probe 1d: Emulates `page.emulateMedia({ forcedColors: "active" })` and verifies interactive
 * controls and focus indicators preserve non-empty borders/outlines (`dsaf/runtime-forced-colors`).
 */
/**
 * B4c: checkbox/radio/range/color/file inputs that keep a native `appearance` are painted by the UA itself,
 * which redraws them in system colours under forced-colors; their zero CSS border is not a lost boundary.
 * Text inputs, selects, textareas and buttons are NOT covered: the UA gives them a real CSS border, so a
 * missing one means the author removed it.
 */
export function isUaPaintedNativeControl(c = {}) {
  return (
    c.tag === "input" &&
    ["checkbox", "radio", "range", "color", "file"].includes(String(c.type || "").toLowerCase()) &&
    String(c.appearance || "auto").toLowerCase() !== "none"
  );
}

export async function auditForcedColors(page, opts = {}) {
  const savedScroll = await captureScrollPosition(page);
  const violations = [];
  let controlsChecked = 0;
  let focusChecked = 0;

  try {
    await page.emulateMedia({ forcedColors: "active" });
    await page.waitForTimeout(40);

    const restSnap = await page.evaluate(() => {
      const DEV_SEL =
        "nextjs-portal, vite-error-overlay, [data-nextjs-toast], [data-nextjs-dialog-overlay], #__next-build-indicator";
      const isVisible = (el) => {
        if (!el || el.nodeType !== 1) return false;
        if (el.matches(DEV_SEL) || el.closest(DEV_SEL) || el.closest("[inert], [hidden], details:not([open])")) return false;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
      };
      const isDisabled = (el) =>
        Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true" || Boolean(el.closest("fieldset[disabled], [aria-disabled='true']"));
      const readBorderAndOutline = (cs) => {
        const bSides = ["Top", "Right", "Bottom", "Left"].map((side) => ({
          w: parseFloat(cs[`border${side}Width`]) || 0,
          s: String(cs[`border${side}Style`] || "none").toLowerCase(),
          c: String(cs[`border${side}Color`] || ""),
        }));
        const hasBorder = bSides.some((b) => b.w > 0 && b.s !== "none" && b.s !== "hidden");
        const ow = parseFloat(cs.outlineWidth) || 0;
        const os = String(cs.outlineStyle || "none").toLowerCase();
        const hasOutline = ow > 0 && os !== "none";
        return {
          hasBorder,
          hasOutline,
          maxBorderW: Math.max(...bSides.map((b) => b.w)),
          borderKey: bSides.map((b) => `${b.w}:${b.s}:${b.c}`).join("|"),
          outlineW: ow,
          outlineStyle: os,
        };
      };

      const sel =
        'button, input:not([type="hidden"]), select, textarea, a[href], [role="button"], [role="checkbox"], [role="switch"], [role="radio"], [role="combobox"], [role="textbox"], [role="tab"]';
      const controls = [];
      let idx = 0;
      for (const el of document.querySelectorAll(sel)) {
        if (controls.length >= 25) break;
        if (!isVisible(el) || isDisabled(el)) continue;
        const tag = el.tagName.toLowerCase();
        const role = (el.getAttribute("role") || "").toLowerCase();
        const isPlainLink = tag === "a" && !role;
        const metrics = readBorderAndOutline(getComputedStyle(el));
        const tok = `dsaf-fc-${idx++}`;
        el.setAttribute("data-dsaf-fc", tok);
        const label = (el.textContent || el.getAttribute("aria-label") || el.getAttribute("placeholder") || tag).trim().slice(0, 36);
        controls.push({
          tok,
          selector: `[data-dsaf-fc="${tok}"]`,
          tag,
          role,
          type: tag === "input" ? el.type : "",
          appearance: getComputedStyle(el).appearance || getComputedStyle(el).webkitAppearance || "",
          isPlainLink,
          label,
          rest: metrics,
        });
      }
      return controls;
    });

    for (const c of restSnap) {
      controlsChecked++;
      if (!c.isPlainLink && !c.rest.hasBorder && !c.rest.hasOutline && !isUaPaintedNativeControl(c)) {
        violations.push({
          kind: "missing-control-border",
          tag: c.tag,
          label: c.label,
          message: `Interactive control ${c.tag}("${c.label}") loses both border and outline under forced-colors: active (use border: 1px solid transparent).`,
        });
      }
    }

    if (!opts.readOnly && restSnap.length > 0) {
      // Press Tab (not modifier-only Shift) so both Chromium and WebKit enter keyboard :focus-visible modality
      await page.keyboard.press("Tab").catch(() => {});
      for (const c of restSnap.slice(0, 12)) {
        const focusSnap = await page
          .evaluate((sel) => {
            const el = document.querySelector(sel);
            if (!el || typeof el.focus !== "function") return null;
            el.focus({ preventScroll: true });
            const cs = getComputedStyle(el);
            const bSides = ["Top", "Right", "Bottom", "Left"].map((side) => ({
              w: parseFloat(cs[`border${side}Width`]) || 0,
              s: String(cs[`border${side}Style`] || "none").toLowerCase(),
              c: String(cs[`border${side}Color`] || ""),
            }));
            const hasBorder = bSides.some((b) => b.w > 0 && b.s !== "none" && b.s !== "hidden");
            const ow = parseFloat(cs.outlineWidth) || 0;
            const os = String(cs.outlineStyle || "none").toLowerCase();
            return {
              focused: document.activeElement === el,
              hasOutline: ow > 0 && os !== "none",
              hasBorder,
              maxBorderW: Math.max(...bSides.map((b) => b.w)),
              borderKey: bSides.map((b) => `${b.w}:${b.s}:${b.c}`).join("|"),
              outlineW: ow,
              outlineStyle: os,
            };
          }, c.selector)
          .catch(() => null);
        if (!focusSnap || !focusSnap.focused) continue;
        focusChecked++;
        const borderChangedOnFocus = focusSnap.hasBorder && focusSnap.borderKey !== c.rest.borderKey;
        if (!focusSnap.hasOutline && !borderChangedOnFocus && !(c.isPlainLink && focusSnap.hasBorder)) {
          violations.push({
            kind: "missing-focus-indicator",
            tag: c.tag,
            label: c.label,
            message: `Focused control ${c.tag}("${c.label}") has no non-empty outline or border focus indicator under forced-colors: active.`,
          });
        }
      }
      await page.evaluate(() => {
        if (document.activeElement && typeof document.activeElement.blur === "function") {
          document.activeElement.blur();
        }
      }).catch(() => {});
    }
  } finally {
    await page
      .evaluate(() => {
        document.querySelectorAll("[data-dsaf-fc]").forEach((el) => el.removeAttribute("data-dsaf-fc"));
      })
      .catch(() => {});
    await page.emulateMedia({ forcedColors: null }).catch(() => {});
    await restoreScrollPosition(page, savedScroll);
  }

  const findings = violations.map((v) => ({
    ruleId: "dsaf/runtime-forced-colors",
    tier: "floor",
    severity: "error",
    file: "runtime",
    line: 1,
    kind: v.kind,
    label: v.label,
    message: v.message,
  }));

  return {
    controlsChecked,
    focusChecked,
    violations,
    findings,
    passed: violations.length === 0,
  };
}

/**
 * Pure outcome-driven Storybook readiness policy evaluator.
 * Evaluates `urlMatches`, `errorVisible`, `mainVisible && hasContent`, ended `renderPhase`
 * with empty root, `pageLoaded && !previewStarted`, and explicit `storyId`-named timeout.
 */
export function evaluateStoryReadiness(state = {}) {
  const storyId = String(state.storyId || "unknown");
  const timeoutMs = Number.isFinite(state.timeoutMs) ? state.timeoutMs : 8000;
  if (state.timedOut) {
    return {
      ready: true,
      ok: false,
      outcome: "timeout",
      storyId,
      reason: `Storybook story '${storyId}' readiness timed out after ${timeoutMs}ms.`,
    };
  }
  if (!state.urlMatches) {
    return {
      ready: false,
      ok: false,
      outcome: "pending",
      storyId,
      reason: `Waiting for Storybook URL to match story '${storyId}'.`,
    };
  }
  if (state.errorVisible) {
    return {
      ready: true,
      ok: false,
      outcome: "error-visible",
      storyId,
      reason: `Storybook story '${storyId}' rendered error state${state.errorText ? `: ${state.errorText}` : "."}`,
    };
  }
  if (state.mainVisible && state.hasContent) {
    return {
      ready: true,
      ok: true,
      outcome: "ready",
      storyId,
      reason: `Storybook story '${storyId}' rendered.`,
    };
  }
  const phase = String(state.renderPhase || "").toLowerCase();
  if ((phase === "ended" || phase === "errored" || phase === "aborted") && !state.hasContent) {
    return {
      ready: true,
      ok: false,
      outcome: "ended-empty-root",
      storyId,
      reason: `Storybook story '${storyId}' reached renderPhase='${phase}' with empty root.`,
    };
  }
  if (state.pageLoaded && !state.previewStarted) {
    return {
      ready: true,
      ok: false,
      outcome: "preview-not-started",
      storyId,
      reason: `Storybook story '${storyId}' page loaded without starting preview runtime.`,
    };
  }
  return {
    ready: false,
    ok: false,
    outcome: "pending",
    storyId,
    reason: `Waiting for Storybook story '${storyId}' render.`,
  };
}

/**
 * Probe 1e: Outcome-driven Storybook readiness gate powered by `evaluateStoryReadiness`.
 */
export async function waitForStoryReadiness(page, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(20, opts.timeoutMs) : 8000;
  const pollIntervalMs = Number.isFinite(opts.pollIntervalMs) ? Math.max(10, opts.pollIntervalMs) : 40;
  const graceAfterLoadMs = Number.isFinite(opts.graceAfterLoadMs) ? Math.max(0, opts.graceAfterLoadMs) : 150;
  let storyId = opts.storyId ? String(opts.storyId).trim() : "";
  if (!storyId && opts.expectedUrl) {
    try {
      storyId = new URL(opts.expectedUrl).searchParams.get("id") || "";
    } catch {}
  }
  if (!storyId) {
    try {
      const curUrl = typeof page.url === "function" ? page.url() : "";
      storyId = curUrl ? new URL(curUrl).searchParams.get("id") || "unknown" : "unknown";
    } catch {
      storyId = "unknown";
    }
  }
  if (!storyId) storyId = "unknown";

  const start = Date.now();
  let pageLoadedAt = null;

  while (true) {
    const snap = await page.evaluate(
      ({ expectedStoryId, expectedUrl }) => {
        const href = String(window.location?.href || "");
        let urlMatches = true;
        if (expectedStoryId && expectedStoryId !== "unknown") {
          try {
            const u = new URL(href);
            urlMatches = u.searchParams.get("id") === expectedStoryId || href.includes(expectedStoryId);
          } catch {
            urlMatches = href.includes(expectedStoryId);
          }
        } else if (expectedUrl) {
          urlMatches = href.split("#")[0] === String(expectedUrl).split("#")[0];
        }

        const errEl = document.querySelector(
          ".sb-errordisplay:not(.sb-preparing-story), #error-message, [data-testid='error-display'], vite-error-overlay, nextjs-portal"
        );
        const errVis = Boolean(
          document.body?.classList?.contains("sb-show-errordisplay") ||
            (errEl &&
              getComputedStyle(errEl).display !== "none" &&
              getComputedStyle(errEl).visibility !== "hidden" &&
              (errEl.textContent || "").trim().length > 0)
        );
        const errorText = errEl ? (errEl.textContent || "").trim().slice(0, 120) : "";

        const rootEl = document.querySelector("#storybook-root, #story-root, #root, main");
        const rcs = rootEl ? getComputedStyle(rootEl) : null;
        const rr = rootEl ? rootEl.getBoundingClientRect() : null;
        const mainVisible = Boolean(
          rootEl &&
            rcs &&
            rcs.display !== "none" &&
            rcs.visibility !== "hidden" &&
            parseFloat(rcs.opacity) !== 0 &&
            rr &&
            rr.width > 0 &&
            rr.height > 0
        );
        const hasContent = Boolean(
          rootEl &&
            (rootEl.children.length > 0 ||
              (rootEl.textContent || "").trim().length > 0 ||
              rootEl.querySelector("canvas, svg, img, input, button"))
        );
        const renderPhase =
          document.documentElement?.getAttribute("data-sb-render-phase") ||
          window.__dsafStoryRenderPhase ||
          window.__STORYBOOK_PREVIEW__?.currentRender?.phase ||
          null;
        const previewStarted = Boolean(
          window.__STORYBOOK_PREVIEW__ ||
            window.__STORYBOOK_STORY_STORE__ ||
            document.body?.classList?.contains("sb-show-main") ||
            document.querySelector("#storybook-root, #story-root")
        );
        const pageLoaded = document.readyState === "complete";

        return {
          urlMatches,
          errorVisible: errVis,
          errorText,
          mainVisible,
          hasContent,
          renderPhase,
          pageLoaded,
          previewStarted,
        };
      },
      { expectedStoryId: storyId, expectedUrl: opts.expectedUrl || null }
    );

    const now = Date.now();
    if (snap.pageLoaded && pageLoadedAt === null) pageLoadedAt = now;
    const effectivePreviewStarted =
      snap.previewStarted || (snap.pageLoaded && pageLoadedAt !== null && now - pageLoadedAt < graceAfterLoadMs);

    const decision = evaluateStoryReadiness({
      ...snap,
      previewStarted: effectivePreviewStarted,
      storyId,
      timeoutMs,
      timedOut: false,
    });

    if (decision.ready) {
      if (!decision.ok && opts.throwOnError) {
        throw new Error(decision.reason);
      }
      return { ...decision, elapsedMs: now - start };
    }

    if (now - start >= timeoutMs) {
      const timeoutDecision = evaluateStoryReadiness({ ...snap, storyId, timeoutMs, timedOut: true });
      if (opts.throwOnTimeout !== false) {
        throw new Error(timeoutDecision.reason);
      }
      return { ...timeoutDecision, elapsedMs: now - start };
    }

    if (typeof page.waitForTimeout === "function") {
      await page.waitForTimeout(pollIntervalMs);
    } else {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }
}

/* ---------- Wave 2: WCAG 2.2 Behavioral & WAI-ARIA Pattern Probes ---------- */

function normalizeProbeRect(r) {
  if (!r || typeof r !== "object") return null;
  const left = Number.isFinite(r.left) ? r.left : Number.isFinite(r.x) ? r.x : null;
  const top = Number.isFinite(r.top) ? r.top : Number.isFinite(r.y) ? r.y : null;
  const right = Number.isFinite(r.right)
    ? r.right
    : left !== null && Number.isFinite(r.width)
    ? left + r.width
    : null;
  const bottom = Number.isFinite(r.bottom)
    ? r.bottom
    : top !== null && Number.isFinite(r.height)
    ? top + r.height
    : null;
  if (left === null || top === null || right === null || bottom === null) return null;
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  if (width <= 0 || height <= 0) return null;
  return {
    left,
    top,
    right,
    bottom,
    width,
    height,
    area: width * height,
    label: String(r.label || r.tag || "fixed-overlay"),
  };
}

/**
 * WCAG 2.4.11 Focus Not Obscured (Minimum): computes exact 2D union overlap between
 * a focused element rect and `position: fixed|sticky` overlays, failing when completely obscured.
 */
export function evaluateFocusNotObscured(focusRect, stickyRects = []) {
  const f = normalizeProbeRect(focusRect);
  if (!f) {
    return {
      applicable: false,
      passed: true,
      completelyObscured: false,
      partiallyObscured: false,
      obscuredPct: 0,
      coveringElements: [],
      findings: [],
    };
  }
  const overlaps = [];
  for (const raw of Array.isArray(stickyRects) ? stickyRects : []) {
    const s = normalizeProbeRect(raw);
    if (!s) continue;
    const ix1 = Math.max(f.left, s.left);
    const iy1 = Math.max(f.top, s.top);
    const ix2 = Math.min(f.right, s.right);
    const iy2 = Math.min(f.bottom, s.bottom);
    if (ix2 > ix1 && iy2 > iy1) {
      overlaps.push({ left: ix1, top: iy1, right: ix2, bottom: iy2, label: s.label });
    }
  }
  if (overlaps.length === 0) {
    return {
      applicable: true,
      passed: true,
      completelyObscured: false,
      partiallyObscured: false,
      obscuredPct: 0,
      coveringElements: [],
      findings: [],
    };
  }

  const xs = Array.from(new Set(overlaps.flatMap((o) => [o.left, o.right]))).sort((a, b) => a - b);
  const ys = Array.from(new Set(overlaps.flatMap((o) => [o.top, o.bottom]))).sort((a, b) => a - b);
  let coveredArea = 0;
  for (let xi = 0; xi < xs.length - 1; xi++) {
    const x1 = xs[xi];
    const x2 = xs[xi + 1];
    if (x2 <= x1) continue;
    const cx = (x1 + x2) / 2;
    for (let yi = 0; yi < ys.length - 1; yi++) {
      const y1 = ys[yi];
      const y2 = ys[yi + 1];
      if (y2 <= y1) continue;
      const cy = (y1 + y2) / 2;
      if (overlaps.some((o) => cx >= o.left && cx <= o.right && cy >= o.top && cy <= o.bottom)) {
        coveredArea += (x2 - x1) * (y2 - y1);
      }
    }
  }

  const ratio = f.area > 0 ? Math.min(1, coveredArea / f.area) : 0;
  const obscuredPct = Math.round(ratio * 100);
  const completelyObscured = ratio >= 0.999 || f.area - coveredArea < 1;
  const partiallyObscured = ratio > 0.05 && !completelyObscured;
  const coveringElements = Array.from(new Set(overlaps.map((o) => o.label)));
  const focusLabel = String(focusRect?.label || focusRect?.tag || "focused-control");
  const findings = completelyObscured
    ? [
        {
          ruleId: "dsaf/runtime-focus-obscured",
          tier: "floor",
          severity: "error",
          file: "runtime",
          line: 1,
          label: focusLabel,
          obscuredPct,
          coveringElements,
          message: `WCAG 2.4.11 Focus Not Obscured: focused control '${focusLabel}' is completely obscured (100%) behind fixed/sticky layer(s) [${coveringElements.join(", ")}].`,
        },
      ]
    : [];

  return {
    applicable: true,
    passed: !completelyObscured,
    completelyObscured,
    partiallyObscured,
    obscuredPct,
    coveringElements,
    findings,
  };
}

/**
 * Live DOM integration for WCAG 2.4.11 Focus Not Obscured.
 */
export async function auditFocusNotObscured(page, opts = {}) {
  const savedScroll = await captureScrollPosition(page);
  const violations = [];
  const findings = [];
  let testedCount = 0;
  let skippedReason = "";

  try {
    const snap = await page.evaluate((readOnly) => {
      const DEV_SEL =
        "nextjs-portal, vite-error-overlay, [data-nextjs-toast], [data-nextjs-dialog-overlay], #__next-build-indicator";
      const queryAllDeep = (selector, root = document) => {
        const out = [];
        const qSeen = new Set();
        const walk = (scope) => {
          if (!scope || typeof scope.querySelectorAll !== "function") return;
          for (const node of scope.querySelectorAll(selector)) {
            if (!qSeen.has(node)) {
              qSeen.add(node);
              out.push(node);
            }
          }
          for (const host of scope.querySelectorAll("*")) {
            if (host.shadowRoot) walk(host.shadowRoot);
          }
        };
        walk(root);
        return out;
      };
      const isVisible = (el) => {
        if (!el || el.nodeType !== 1) return false;
        if (el.matches(DEV_SEL) || el.closest(DEV_SEL) || el.closest('[inert], [hidden], [aria-hidden="true"], details:not([open])')) return false;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const getStickyLayers = () => {
        const layers = [];
        for (const el of document.querySelectorAll("*")) {
          if (el === document.documentElement || el === document.body) continue;
          if (!isVisible(el)) continue;
          const cs = getComputedStyle(el);
          if (cs.position !== "fixed" && cs.position !== "sticky") continue;
          const r = el.getBoundingClientRect();
          if (r.width < 8 || r.height < 8) continue;
          const hasBg = cs.backgroundColor && cs.backgroundColor !== "rgba(0, 0, 0, 0)" && cs.backgroundColor !== "transparent";
          const hasImg = cs.backgroundImage && cs.backgroundImage !== "none";
          const hasBlur = cs.backdropFilter && cs.backdropFilter !== "none";
          if (!hasBg && !hasImg && !hasBlur) continue;
          const zRaw = parseInt(String(cs.zIndex || "0"), 10);
          layers.push({
            el,
            z: Number.isFinite(zRaw) ? zRaw : 0,
            rect: {
              left: r.left,
              top: r.top,
              right: r.right,
              bottom: r.bottom,
              width: r.width,
              height: r.height,
              label: `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}`,
            },
          });
        }
        return layers;
      };

      const stickyLayers = getStickyLayers();
      if (stickyLayers.length === 0) return { testedCount: 0, records: [], skippedReason: "no sticky or fixed layer on the page" };

      const sel =
        'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
      const records = [];
      let count = 0;
      for (const el of queryAllDeep(sel)) {
        if (count >= 25) break;
        if (!isVisible(el)) continue;
        if (el.getAttribute("aria-disabled") === "true" || el.closest("fieldset[disabled]")) continue;
        if (!readOnly && typeof el.focus === "function") {
          el.focus({ preventScroll: false });
        }
        const fr = el.getBoundingClientRect();
        if (fr.width <= 0 || fr.height <= 0) continue;
        const isStackingCtx = (node) => {
          if (!node || node.nodeType !== 1) return false;
          if (node === document.documentElement) return true;
          const cs = getComputedStyle(node);
          if (cs.position === "fixed" || cs.position === "sticky") return true;
          if ((cs.position === "relative" || cs.position === "absolute") && cs.zIndex !== "auto") return true;
          if (parseFloat(cs.opacity) < 1) return true;
          if (cs.transform !== "none" || cs.filter !== "none" || cs.backdropFilter !== "none") return true;
          if (cs.clipPath !== "none" || cs.isolation === "isolate" || cs.mixBlendMode !== "normal") return true;
          if (cs.contain && /(?:layout|paint|strict|content)/.test(cs.contain)) return true;
          if (cs.containerType && cs.containerType !== "normal") return true;
          if (cs.zIndex !== "auto" && node.parentElement) {
            const pcs = getComputedStyle(node.parentElement);
            if (pcs.display.includes("flex") || pcs.display.includes("grid")) return true;
          }
          return false;
        };
        const stackingChain = (node) => {
          const chain = [];
          let cur = node;
          while (cur && cur.nodeType === 1) {
            if (cur === node || isStackingCtx(cur)) chain.push(cur);
            cur = cur.parentElement;
          }
          return chain.reverse();
        };
        const elChain = stackingChain(el);
        const canLayerCoverEl = (slEl) => {
          const slChain = stackingChain(slEl);
          let commonIdx = 0;
          while (commonIdx + 1 < slChain.length && commonIdx + 1 < elChain.length && slChain[commonIdx + 1] === elChain[commonIdx + 1]) {
            commonIdx++;
          }
          const repA = slChain[commonIdx + 1] || slEl;
          const repB = elChain[commonIdx + 1] || el;
          const zAraw = parseInt(String(getComputedStyle(repA).zIndex || "0"), 10);
          const zA = Number.isFinite(zAraw) ? zAraw : 0;
          if (!isStackingCtx(repB)) {
            if (zA < 0) return false;
            if (zA > 0) return true;
            if (getComputedStyle(repB).position === "static") return true;
            return Boolean(repA.compareDocumentPosition(repB) & Node.DOCUMENT_POSITION_PRECEDING);
          }
          const zBraw = parseInt(String(getComputedStyle(repB).zIndex || "0"), 10);
          const zB = Number.isFinite(zBraw) ? zBraw : 0;
          if (zA !== zB) return zA > zB;
          return Boolean(repA.compareDocumentPosition(repB) & Node.DOCUMENT_POSITION_PRECEDING);
        };
        const coveringNow = () => {
          const covering = [];
          for (const sl of getStickyLayers()) {
            if (sl.el === el || sl.el.contains(el) || el.contains(sl.el)) continue;
            if (!canLayerCoverEl(sl.el)) continue;
            covering.push(sl.rect);
          }
          return covering;
        };
        const label = (el.textContent || el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.tagName).trim().slice(0, 36);
        const selector = el.id ? `#${CSS.escape(el.id)}` : el.tagName.toLowerCase();
        const record = (r, how) =>
          records.push({
            key: count,
            how,
            selector,
            focusRect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, tag: el.tagName.toLowerCase(), label },
            stickyRects: coveringNow(),
          });
        record(fr, "focus");
        // B5: Chromium centres a focused element; Firefox and Safari bring it to the nearest edge, which is where a
        // fixed header or footer hides it. Reproduce that from both directions; scroll-margin / scroll-padding apply.
        // Only counted when the element really started outside the viewport.
        if (!readOnly && !el.closest("dialog") && getComputedStyle(el).position !== "fixed") {
          const absTop = fr.top + window.scrollY;
          for (const [startY, how] of [[absTop + fr.height + 40, "reached by Shift+Tab from below"], [absTop - window.innerHeight - 40, "reached by Tab from above"]]) {
            window.scrollTo({ left: window.scrollX, top: Math.max(0, startY), behavior: "instant" });
            const r0 = el.getBoundingClientRect();
            if (r0.bottom > 0 && r0.top < window.innerHeight) continue;
            el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
            // Sub-pixel scroll rounding leaves a sliver outside the viewport; only the on-screen part can be seen.
            const r1 = el.getBoundingClientRect();
            const vis = { left: Math.max(0, r1.left), top: Math.max(0, r1.top), right: Math.min(window.innerWidth, r1.right), bottom: Math.min(window.innerHeight, r1.bottom) };
            vis.width = vis.right - vis.left;
            vis.height = vis.bottom - vis.top;
            if (vis.width > 1 && vis.height > 1) record(vis, how);
          }
        }
        count++;
      }
      if (!readOnly && document.activeElement && typeof document.activeElement.blur === "function") {
        document.activeElement.blur();
      }
      return { testedCount: count, records };
    }, Boolean(opts.readOnly));

    testedCount = snap.testedCount;
    skippedReason = snap.skippedReason || "";
    const failedKeys = new Set();
    for (const rec of snap.records) {
      if (failedKeys.has(rec.key)) continue;
      const res = evaluateFocusNotObscured(rec.focusRect, rec.stickyRects);
      if (!res.passed) {
        failedKeys.add(rec.key);
        violations.push({
          label: rec.focusRect.label,
          selector: rec.selector,
          how: rec.how,
          obscuredPct: res.obscuredPct,
          coveringElements: res.coveringElements,
        });
        findings.push(...res.findings.map((f) => ({ ...f, engine: "dsaf", selector: rec.selector, message: rec.how === "focus" ? f.message : `${f.message} Seen when the control is ${rec.how} with nearest-edge scrolling (Firefox, Safari).` })));
      }
    }
  } finally {
    await restoreScrollPosition(page, savedScroll);
  }

  return {
    testedCount,
    ...(skippedReason ? { skippedReason } : {}),
    violations,
    findings,
    passed: violations.length === 0,
  };
}

function tokenizeWordsForLabelInName(raw) {
  const cleaned = String(raw || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return cleaned ? cleaned.split(/\s+/).filter(Boolean) : [];
}

/**
 * WCAG 2.5.3 Label in Name: normalized word-order containment check ensuring the
 * accessible name contains the visible label words in order (`dsaf/runtime-label-in-name`).
 */
export function evaluateLabelInName(visibleLabel, accessibleName) {
  // B4 (ACT 2ee8b8): text in parentheses is supplementary, not part of the label (Understanding 2.5.3), and a lone
  // letter ("X" on a close button) is a symbol, not a text label. A lone digit is still a label.
  const withoutParens = tokenizeWordsForLabelInName(String(visibleLabel || "").replace(/\([^()]*\)/g, " "));
  let visibleWords = withoutParens.length ? withoutParens : tokenizeWordsForLabelInName(visibleLabel);
  if (visibleWords.length === 1 && /^\p{L}$/u.test(visibleWords[0])) visibleWords = [];
  const accWords = tokenizeWordsForLabelInName(accessibleName);
  const normVisible = visibleWords.join(" ");
  const normAccessible = accWords.join(" ");

  if (visibleWords.length === 0) {
    return {
      applicable: false,
      passed: true,
      visibleLabel: String(visibleLabel || ""),
      accessibleName: String(accessibleName || ""),
      normalizedVisible: "",
      normalizedAccessible: normAccessible,
      reason: "no-visible-text-label",
      finding: null,
    };
  }

  let matched = false;
  if (accWords.length >= visibleWords.length) {
    for (let i = 0; i <= accWords.length - visibleWords.length; i++) {
      let ok = true;
      for (let j = 0; j < visibleWords.length; j++) {
        if (accWords[i + j] !== visibleWords[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matched = true;
        break;
      }
    }
  }
  if (!matched && visibleWords.length > 0) {
    const compactAcc = normAccessible.replace(/\s+/g, "");
    const compactVis = normVisible.replace(/\s+/g, "");
    if (visibleWords.length > 1 && compactVis.length >= 4 && compactAcc.includes(compactVis)) {
      matched = true;
    }
  }

  const finding = matched
    ? null
    : {
        ruleId: "dsaf/runtime-label-in-name",
        tier: "floor",
        severity: "error",
        file: "runtime",
        line: 1,
        visibleLabel: String(visibleLabel || "").trim().slice(0, 60),
        accessibleName: String(accessibleName || "").trim().slice(0, 60),
        message: `WCAG 2.5.3 Label in Name violation: accessible name '${String(accessibleName || "").trim()}' does not contain visible label '${String(visibleLabel || "").trim()}' in word order.`,
      };

  return {
    applicable: true,
    passed: matched,
    visibleLabel: String(visibleLabel || ""),
    accessibleName: String(accessibleName || ""),
    normalizedVisible: normVisible,
    normalizedAccessible: normAccessible,
    reason: matched ? "label-contained-in-name" : "label-missing-from-accessible-name",
    finding,
  };
}

/**
 * Live DOM integration for WCAG 2.5.3 Label in Name.
 */
export async function auditLabelInName(page) {
  const samples = await page.evaluate(() => {
    const DEV_SEL =
      "nextjs-portal, vite-error-overlay, [data-nextjs-toast], [data-nextjs-dialog-overlay], #__next-build-indicator";
    const isVisuallyHidden = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return true;
      if (cs.clipPath && /inset\(\s*(?:50|100)%[^)]*\)/i.test(cs.clipPath)) return true;
      if ((cs.position === "absolute" || cs.position === "fixed") && cs.clip && cs.clip !== "auto") {
        const cm = /^rect\(\s*([-+]?[\d.]+)(?:px)?\s*,\s*([-+]?[\d.]+)(?:px)?\s*,\s*([-+]?[\d.]+)(?:px)?\s*,\s*([-+]?[\d.]+)(?:px)?\s*\)$/i.exec(
          cs.clip.trim()
        );
        if (cm && (parseFloat(cm[2]) <= parseFloat(cm[4]) || parseFloat(cm[3]) <= parseFloat(cm[1]))) return true;
      }
      const r = el.getBoundingClientRect();
      return r.width <= 1.5 && r.height <= 1.5 && cs.overflow === "hidden";
    };
    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.matches(DEV_SEL) || el.closest(DEV_SEL) || el.closest('[inert], [hidden], [aria-hidden="true"], details:not([open])')) return false;
      if (isVisuallyHidden(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    };
    const collectVisibleText = (node) => {
      if (!node) return "";
      if (node.nodeType === 3) return node.nodeValue || "";
      if (node.nodeType !== 1) return "";
      const tag = String(node.tagName || "").toUpperCase();
      if (["SCRIPT", "STYLE", "TEMPLATE", "SVG"].includes(tag)) return "";
      if (node.getAttribute("aria-hidden") === "true" || isVisuallyHidden(node)) return "";
      if (tag === "BR") return " ";
      // B4 (ACT 2ee8b8): adjacent inline boxes render as one word ("A""C""T" reads ACT); only other boxes separate words.
      const kids = Array.from(node.childNodes || [])
        .map((c) => collectVisibleText(c))
        .join("");
      return /^(inline|contents)/.test(getComputedStyle(node).display) ? kids : ` ${kids} `;
    };
    const collectAccText = (node, isRoot, visited = new Set()) => {
      if (!node) return "";
      if (node.nodeType === 3) return node.nodeValue || "";
      if (node.nodeType !== 1 || visited.has(node)) return "";
      visited.add(node);
      try {
        const tag = String(node.tagName || "").toUpperCase();
        if (["SCRIPT", "STYLE", "TEMPLATE"].includes(tag)) return "";
        if (!isRoot) {
          if (node.getAttribute("aria-hidden") === "true") return "";
          const ncs = getComputedStyle(node);
          if (ncs.display === "none" || ncs.visibility === "hidden") return "";
          const dAria = (node.getAttribute("aria-label") || "").trim();
          if (dAria) return dAria;
        }
        if (tag === "IMG") return (node.getAttribute("alt") || "").trim();
        if (tag === "SVG") {
          for (const ch of node.children || []) {
            if (String(ch.tagName || "").toUpperCase() === "TITLE" && (ch.textContent || "").trim()) return ch.textContent.trim();
          }
          return "";
        }
        return Array.from(node.childNodes || [])
          .map((ch) => collectAccText(ch, false, visited))
          .filter(Boolean)
          .join(" ");
      } finally {
        visited.delete(node);
      }
    };
    const getAccName = (el) => {
      const aria = (el.getAttribute("aria-label") || "").trim();
      if (aria) return aria;
      const lb = (el.getAttribute("aria-labelledby") || "").trim();
      if (lb) {
        const resolved = lb
          .split(/\s+/)
          .map((id) => {
            const ref = document.getElementById(id);
            return ref ? (ref.getAttribute("aria-label") || "").trim() || collectAccText(ref, true).trim() : "";
          })
          .filter(Boolean)
          .join(" ")
          .trim();
        if (resolved) return resolved;
      }
      if (el.tagName === "INPUT") {
        const t = (el.getAttribute("type") || "").toLowerCase();
        if (["button", "submit", "reset"].includes(t)) {
          return (el.value || "").trim() || (t === "submit" ? "Submit" : t === "reset" ? "Reset" : "");
        }
        if (t === "image") return (el.getAttribute("alt") || "").trim() || (el.getAttribute("title") || "").trim();
      }
      return collectAccText(el, true).trim() || (el.getAttribute("title") || "").trim();
    };

    const sel =
      'button, a[href], input[type="button"], input[type="submit"], input[type="reset"], [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="switch"], [role="checkbox"]';
    const out = [];
    const queryAllDeep = (selector, root = document) => {
      const qOut = [];
      const qSeen = new Set();
      const walk = (scope) => {
        if (!scope || typeof scope.querySelectorAll !== "function") return;
        for (const node of scope.querySelectorAll(selector)) {
          if (!qSeen.has(node)) {
            qSeen.add(node);
            qOut.push(node);
          }
        }
        for (const host of scope.querySelectorAll("*")) {
          if (host.shadowRoot) walk(host.shadowRoot);
        }
      };
      walk(root);
      return qOut;
    };
    for (const el of queryAllDeep(sel)) {
      if (out.length >= 60) break;
      if (!isVisible(el)) continue;
      let vis = "";
      if (el.tagName === "INPUT") {
        vis = (el.value || "").trim() || (el.type === "submit" ? "Submit" : el.type === "reset" ? "Reset" : "");
      } else {
        vis = collectVisibleText(el).replace(/\s+/g, " ").trim();
      }
      const acc = getAccName(el).replace(/\s+/g, " ").trim();
      // An icon font draws its text as a glyph (ligature), so the characters in the DOM are not what is seen.
      const iconFont = [el, ...el.querySelectorAll("*")].some((n) => /icon|symbol|awesome|glyph/i.test(getComputedStyle(n).fontFamily));
      out.push({ tag: el.tagName.toLowerCase(), visibleLabel: vis, accessibleName: acc, iconFont });
    }
    return out;
  });

  const violations = [];
  const findings = [];
  const needsReview = [];
  let testedCount = 0;
  for (const item of samples) {
    const res = evaluateLabelInName(item.visibleLabel, item.accessibleName);
    if (!res.applicable) continue;
    testedCount++;
    if (!res.passed && item.iconFont) {
      needsReview.push({
        ruleId: "dsaf/runtime-label-in-name",
        engine: "dsaf",
        message: `WCAG 2.5.3 Label in Name could not be decided for '${item.accessibleName}': its text '${item.visibleLabel}' is set in an icon font and may render as a glyph; review manually.`,
      });
      continue;
    }
    if (!res.passed) {
      violations.push({
        tag: item.tag,
        visibleLabel: item.visibleLabel,
        accessibleName: item.accessibleName,
      });
      if (res.finding) findings.push(res.finding);
    }
  }

  return {
    testedCount,
    violations,
    findings,
    needsReview,
    passed: violations.length === 0,
  };
}

/**
 * WCAG 2.5.2 Pointer Cancellation evaluator: flags non-essential actions firing on down-events
 * (`pointerdown`/`mousedown`/`touchstart`), uncancelled outside-up releases, or mutating down handlers.
 */
export function evaluatePointerCancellation(events = []) {
  const list = Array.isArray(events)
    ? events
    : Array.isArray(events?.events)
    ? events.events
    : Array.isArray(events?.interactions)
    ? events.interactions
    : [];
  const violations = [];
  const findings = [];
  const needsReview = [];
  let testedCount = 0;

  for (const ev of list) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.undecided) {
      // Not decidable by the probe: never a Floor finding, always shown for review.
      const who = String(ev.label || ev.target || ev.tag || "control").trim().slice(0, 48);
      needsReview.push({ label: who, message: `WCAG 2.5.2 Pointer Cancellation could not be decided for '${who}': ${ev.undecided}; review manually.` });
      continue;
    }
    testedCount++;
    if (ev.essential) continue;
    const evType = String(ev.type || ev.event || "").trim().toLowerCase();
    const isDownEv = evType === "pointerdown" || evType === "mousedown" || evType === "touchstart";
    const firedOnDown =
      ev.triggeredOnDown === true ||
      ev.downHandlerMutates === true ||
      (isDownEv && Boolean(ev.triggeredAction || ev.committed || ev.navigated || ev.stateChanged || ev.mutatedDom || ev.actionFired));
    const failedOutsideCancel = ev.movedOutside === true && ev.aborted === false;

    if (!firedOnDown && !failedOutsideCancel) continue;
    // Up-event reversal / abort (WCAG 2.5.2): the down-event effect is gone after releasing outside the target.
    if (ev.revertedOnRelease === true || ev.undoAvailable === true) continue;

    const label = String(ev.label || ev.target || ev.tag || "control").trim().slice(0, 48);
    const reason = firedOnDown
      ? `action committed on down-event (${evType || "mousedown/pointerdown"}) instead of completion/click`
      : "action was not aborted when pointer moved outside target before release";
    violations.push({ label, type: evType || "pointerdown", reason });
    findings.push({
      ruleId: "dsaf/runtime-pointer-cancellation",
      tier: "floor",
      severity: "error",
      file: ev.file || "runtime",
      line: Number.isInteger(ev.line) && ev.line >= 1 ? ev.line : 1,
      label,
      message: `WCAG 2.5.2 Pointer Cancellation failure on '${label}': ${reason}.`,
    });
  }

  return {
    testedCount,
    violations,
    findings,
    needsReview,
    passed: violations.length === 0,
  };
}

/**
 * Live DOM integration for WCAG 2.5.2 Pointer Cancellation.
 */
export async function auditPointerCancellation(page, opts = {}) {
  const startUrl = typeof page.url === "function" ? page.url() : "";
  const events = [];

  const inspected = await page.evaluate(() => {
    const DEV_SEL =
      "nextjs-portal, vite-error-overlay, [data-nextjs-toast], [data-nextjs-dialog-overlay], #__next-build-indicator";
    const ACTION_RE = /(?:location|href|submit|click\(|toggle|open|close|setAttribute|classList|remove\(|dispatchEvent|dataset\.|window\.|document\.|\.value\s*=|\[\s*['"][^'"]+['"]\s*\]\s*=|(?<![=!<>])=(?![=>])\s*(?:true|false|['"\d]))/i;
    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.matches(DEV_SEL) || el.closest(DEV_SEL) || el.closest('[inert], [hidden], [aria-hidden="true"], details:not([open])')) return false;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    };
    const isDisabled = (el) =>
      Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true" || Boolean(el.closest("fieldset[disabled], [aria-disabled='true']"));

    const list = [];
    let idx = 0;
    for (const el of document.querySelectorAll('button, [role="button"], [role="switch"], [role="tab"], [role="checkbox"], a[href]')) {
      if (list.length >= 12) break;
      if (!isVisible(el) || isDisabled(el)) continue;
      if (el.getAttribute("data-pointer-essential") === "true") continue;
      const label = (el.textContent || el.getAttribute("aria-label") || el.tagName).trim().slice(0, 36);
      const downCode =
        el.getAttribute("onmousedown") || el.getAttribute("onpointerdown") || el.getAttribute("ontouchstart") || "";
      const downHandlerMutates = Boolean(downCode && ACTION_RE.test(downCode));
      const isSubmit = el.tagName === "BUTTON" && (el.getAttribute("type") || "").toLowerCase() === "submit";
      const isLink = el.tagName === "A";
      const r = el.getBoundingClientRect();
      const tok = `dsaf-pc-${idx++}`;
      el.setAttribute("data-dsaf-pc", tok);
      list.push({
        tok,
        selector: `[data-dsaf-pc="${tok}"]`,
        tag: el.tagName.toLowerCase(),
        label,
        downHandlerMutates,
        safeToProbeDown: !isSubmit && !isLink && r.width >= 4 && r.height >= 4,
        cx: r.left + r.width / 2,
        cy: r.top + r.height / 2,
      });
    }
    return list;
  });

  // B4b: WCAG 2.5.2 is met when the down-event does nothing, or when its effect can be aborted/undone or is
  // reversed by the up-event. So press, release OUTSIDE the target, and compare the page before and after:
  // only an effect that fired on the down-event and survives the outside release is a failure.
  const pageSig = () =>
    page
      .evaluate(() => {
        // Hash instead of shipping the markup; data-dsaf-* probe attributes are stable during the probe.
        const src = `${window.location.href}\n${document.documentElement ? document.documentElement.outerHTML : ""}\n${Array.from(document.querySelectorAll("input, select, textarea")).slice(0, 80).map((f) => `${f.value}:${f.checked ? 1 : 0}`).join("|")}`;
        let h = 5381;
        for (let i = 0; i < src.length; i++) h = ((h << 5) + h + src.charCodeAt(i)) | 0;
        return `${src.length}:${h}:${window.location.href}`;
      })
      .catch(() => null);
  const canPress = !opts.readOnly && Boolean(page.mouse);
  const eligible = inspected.filter((x) => x.downHandlerMutates || x.safeToProbeDown);
  const toProbe = canPress ? [...eligible.filter((x) => x.downHandlerMutates), ...eligible.filter((x) => !x.downHandlerMutates)].slice(0, 6) : [];
  const probed = new Set();

  try {
    for (const item of toProbe) {
      await page.mouse.move(0, 0).catch(() => {});
      const restA = await pageSig();
      await page.waitForTimeout(25).catch(() => {});
      const rest = await pageSig();
      if (!rest) continue;
      probed.add(item.tok);
      if (restA !== rest) {
        // ponytail: one 25ms stability check; a slower ticker can still be mistaken for a down-event effect.
        events.push({ type: "pointerdown", label: item.label, tag: item.tag, undecided: "the page changes its DOM on its own, so a change cannot be attributed to the down-event" });
        continue;
      }
      await page.mouse.move(item.cx, item.cy).catch(() => {});
      await page.waitForTimeout(50).catch(() => {});
      const hovered = await pageSig();
      await page.mouse.down().catch(() => {});
      await page.waitForTimeout(25).catch(() => {});
      const pressed = await pageSig();
      // Release outside the target: a compliant control aborts (no click) and/or reverses its down-event effect.
      await page.mouse.move(0, 0).catch(() => {});
      await page.mouse.up().catch(() => {});
      await page.evaluate(() => document.activeElement && typeof document.activeElement.blur === "function" && document.activeElement.blur()).catch(() => {});
      await page.waitForTimeout(25).catch(() => {});
      const released = await pageSig();
      if (!hovered || !pressed || !released) continue;

      const firedOnDown = pressed !== hovered;
      const reverted = released === rest;
      if (!firedOnDown && item.downHandlerMutates) {
        events.push({ type: "mousedown", label: item.label, tag: item.tag, undecided: "its down-event handler runs code with no effect visible in the DOM, so it cannot be told whether an action is committed on the down-event" });
      } else {
        events.push({
          type: "pointerdown",
          label: item.label,
          tag: item.tag,
          triggeredOnDown: firedOnDown,
          revertedOnRelease: firedOnDown ? reverted : undefined,
          movedOutside: true,
          aborted: !firedOnDown || reverted,
        });
      }
      if (startUrl && !String(released).endsWith(`:${startUrl}`)) {
        await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 10000 }).catch(() => {});
        break;
      }
    }
    for (const item of eligible) {
      if (item.downHandlerMutates && !probed.has(item.tok)) {
        events.push({ type: "mousedown", label: item.label, tag: item.tag, undecided: `it has a down-event handler that was not exercised (${canPress ? "per-page limit of 6 controls" : "read-only mode"})` });
      }
    }
  } finally {
    await page
      .evaluate(() => {
        if (document.activeElement && typeof document.activeElement.blur === "function") document.activeElement.blur();
        document.querySelectorAll("[data-dsaf-pc]").forEach((el) => el.removeAttribute("data-dsaf-pc"));
      })
      .catch(() => {});
  }

  const notProbed = eligible.length - probed.size;
  const notPressable = inspected.length - eligible.length;
  return {
    ...evaluatePointerCancellation(events),
    eligibleCount: eligible.length,
    testedCount: probed.size,
    skipped: [
      notProbed > 0 ? { reason: canPress ? "per-page limit of 6 controls" : "read-only mode", count: notProbed } : null,
      notPressable > 0 ? { reason: "link or submit control without an inline down-event handler (not pressed, to avoid navigation; not counted as eligible)", count: notPressable } : null,
    ].filter(Boolean),
  };
}

/**
 * Pure WAI-ARIA pattern contract validator covering `dialog`, `tabs`, `menu`,
 * `combobox`, `switch`, and `accordion` (`dsaf/runtime-wai-aria-fail`).
 */
export function evaluateWaiAriaContracts(snapshot = {}) {
  const s = snapshot && typeof snapshot === "object" ? snapshot : {};
  const violations = [];
  const counts = { dialog: 0, tabs: 0, menu: 0, combobox: 0, switch: 0, accordion: 0 };

  const fail = (pattern, label, message, selector) => {
    violations.push({ pattern, label: String(label || pattern), message, ...(selector ? { selector } : {}) });
  };

  for (const d of Array.isArray(s.dialogs) ? s.dialogs : []) {
    if (!d) continue;
    counts.dialog++;
    const label = d.label || "dialog";
    if (!d.hasAccessibleName) fail("dialog", label, `Dialog '${label}' lacks an accessible name (aria-label or aria-labelledby).`);
    if (d.isModal === false && d.ariaModal !== true && d.isTopLayer !== true) {
      fail("dialog", label, `Dialog '${label}' lacks aria-modal="true" or top-layer (:modal).`);
    }
    if (d.backgroundIsolated === false) {
      fail("dialog", label, `Modal dialog '${label}' leaves background interactive controls exposed (missing inert or aria-hidden="true").`);
    }
  }

  for (const t of Array.isArray(s.tabs) ? s.tabs : []) {
    if (!t) continue;
    counts.tabs++;
    const label = t.label || "tablist";
    if ((t.tabCount ?? 0) === 0) {
      fail("tabs", label, `Tablist '${label}' contains zero [role="tab"] elements.`);
      continue;
    }
    if (t.missingAriaSelected) fail("tabs", label, `Tablist '${label}' has tab(s) missing aria-selected attribute.`);
    if (t.activeCount === 0) fail("tabs", label, `Tablist '${label}' has no tab with aria-selected="true".`);
    if (t.brokenAriaControls) fail("tabs", label, `Tablist '${label}' references missing aria-controls panel.`);
    if (t.arrowNavigationWorked === false) fail("tabs", label, `Tablist '${label}' failed Arrow/Home/End keyboard navigation.`);
  }

  for (const m of Array.isArray(s.menu) ? s.menu : []) {
    if (!m) continue;
    counts.menu++;
    const label = m.label || "menu";
    if (m.isTrigger && m.missingAriaExpanded) {
      fail("menu", label, `Menu trigger '${label}' lacks aria-expanded attribute.`);
    }
    if (m.isOpenMenu && (m.itemCount ?? 0) === 0) {
      fail("menu", label, `Open [role="menu"] '${label}' contains zero menuitem children.`);
    }
    if (m.escapeDismissed === false) {
      fail("menu", label, `Open menu '${label}' failed to close on Escape.`);
    }
    // B5: APG menu keyboard contract.
    if (m.isTrigger && m.menuOpened === false) {
      fail("menu", label, `Menu button '${label}' did not open a menu on Enter, click or ArrowDown (aria-expanded stayed "false", no menu appeared, focus did not move to a menu item).`, m.css);
    }
    if (m.focusEnteredMenu === false) {
      fail("menu", label, `Menu opened by '${label}' never receives keyboard focus on a menu item (after Enter, then ArrowDown).`, m.css);
    }
    if (m.arrowNavigationWorked === false) {
      fail("menu", label, `Menu '${label}' does not move focus between its items with the arrow keys.`, m.css);
    }
    if (m.focusReturnedToTrigger === false) {
      fail("menu", label, `Escape closed the menu of '${label}' but focus did not return to the menu button.`, m.css);
    }
  }

  for (const c of Array.isArray(s.combobox) ? s.combobox : []) {
    if (!c) continue;
    counts.combobox++;
    const label = c.label || "combobox";
    if (!c.hasAccessibleName) fail("combobox", label, `Combobox '${label}' lacks an accessible name.`);
    if (c.missingAriaExpanded) fail("combobox", label, `Combobox '${label}' lacks aria-expanded="true"|"false".`);
    if (c.isExpanded && c.brokenAriaControls) fail("combobox", label, `Expanded combobox '${label}' lacks valid aria-controls popup.`);
    if (c.arrowPopupWorked === false) {
      fail("combobox", label, `Combobox '${label}' failed ArrowDown active-option/popup or Escape dismissal.`);
    }
  }

  for (const sw of Array.isArray(s.switch) ? s.switch : []) {
    if (!sw) continue;
    counts.switch++;
    const label = sw.label || "switch";
    if (!sw.hasAccessibleName) fail("switch", label, `Switch '${label}' lacks an accessible name.`);
    if (!["true", "false"].includes(String(sw.ariaChecked || "").toLowerCase())) {
      fail("switch", label, `Switch '${label}' must declare aria-checked="true" or "false" (got '${sw.ariaChecked ?? ""}').`);
    }
    if (sw.toggledOnClick === false) {
      fail("switch", label, `Switch '${label}' did not toggle aria-checked on activation.`);
    }
  }

  for (const acc of Array.isArray(s.accordion) ? s.accordion : []) {
    if (!acc) continue;
    counts.accordion++;
    const label = acc.label || "accordion";
    if (!["true", "false"].includes(String(acc.ariaExpanded || "").toLowerCase())) {
      fail("accordion", label, `Accordion trigger '${label}' must declare aria-expanded="true" or "false".`);
    }
    if (acc.brokenAriaControls) fail("accordion", label, `Accordion trigger '${label}' aria-controls target not found.`);
    if (acc.toggledOnClick === false) fail("accordion", label, `Accordion trigger '${label}' did not toggle aria-expanded on click.`);
  }

  const findings = violations.map((v) => ({
    ruleId: "dsaf/runtime-wai-aria-fail",
    tier: "floor",
    severity: "error",
    file: "runtime",
    line: 1,
    pattern: v.pattern,
    label: v.label,
    ...(v.selector ? { selector: v.selector } : {}),
    message: `WAI-ARIA '${v.pattern}' violation on '${v.label}': ${v.message}`,
  }));

  return {
    testedPatterns: Object.entries(counts)
      .filter(([, n]) => n > 0)
      .map(([k]) => k),
    counts,
    violations,
    findings,
    passed: violations.length === 0,
  };
}

/** Canonical 20-pattern WAI-ARIA APG coverage catalog (Wave 7). */
export const WAI_ARIA_APG_PATTERNS = [
  "accordion",
  "alertdialog",
  "breadcrumb",
  "carousel",
  "checkbox",
  "combobox",
  "dialog",
  "disclosure",
  "feed",
  "grid",
  "listbox",
  "menu",
  "menubar",
  "radiogroup",
  "slider",
  "spinbutton",
  "switch",
  "tabs",
  "toolbar",
  "tooltip",
];

/**
 * Full 20-pattern WAI-ARIA APG validator extending `evaluateWaiAriaContracts`.
 */
export function evaluateWaiAriaApgSnapshot(snapshot = {}) {
  const s = snapshot && typeof snapshot === "object" ? snapshot : {};
  const base = evaluateWaiAriaContracts(s);
  const violations = [...base.violations];
  const apgCounts = Object.fromEntries(WAI_ARIA_APG_PATTERNS.map((p) => [p, 0]));
  for (const [k, v] of Object.entries(base.counts)) {
    if (Object.hasOwn(apgCounts, k)) apgCounts[k] = v;
  }
  const fail = (pattern, label, message) => {
    violations.push({ pattern, label: String(label || pattern), message });
  };

  for (const ad of Array.isArray(s.alertdialog) ? s.alertdialog : []) {
    if (!ad) continue;
    apgCounts.alertdialog++;
    const label = ad.label || "alertdialog";
    if (!ad.hasAccessibleName) fail("alertdialog", label, `Alertdialog '${label}' lacks an accessible name.`);
    if (ad.isModal === false && ad.ariaModal !== true && ad.isTopLayer !== true) {
      fail("alertdialog", label, `Alertdialog '${label}' lacks aria-modal="true" or top-layer (:modal).`);
    }
    if (ad.backgroundIsolated === false) {
      fail("alertdialog", label, `Modal alertdialog '${label}' leaves background interactive controls exposed (missing inert or aria-hidden="true").`);
    }
  }
  for (const bc of Array.isArray(s.breadcrumb) ? s.breadcrumb : []) {
    if (!bc) continue;
    apgCounts.breadcrumb++;
    const label = bc.label || "breadcrumb";
    if (!bc.hasAccessibleName) fail("breadcrumb", label, `Breadcrumb navigation '${label}' lacks aria-label.`);
    if (bc.hasLinks && bc.hasAriaCurrent === false) {
      fail("breadcrumb", label, `Breadcrumb '${label}' lacks aria-current="page" on active link.`);
    }
  }
  for (const ca of Array.isArray(s.carousel) ? s.carousel : []) {
    if (!ca) continue;
    apgCounts.carousel++;
    const label = ca.label || "carousel";
    if (!ca.hasAccessibleName) fail("carousel", label, `Carousel '${label}' lacks an accessible label.`);
  }
  for (const cb of Array.isArray(s.checkbox) ? s.checkbox : []) {
    if (!cb) continue;
    apgCounts.checkbox++;
    const label = cb.label || "checkbox";
    if (!cb.hasAccessibleName) fail("checkbox", label, `Custom [role="checkbox"] '${label}' lacks an accessible name.`);
    if (!["true", "false", "mixed"].includes(String(cb.ariaChecked || "").toLowerCase())) {
      fail("checkbox", label, `Checkbox '${label}' must declare aria-checked="true|false|mixed".`);
    }
    if (cb.toggledOnSpace === false) {
      fail("checkbox", label, `Checkbox '${label}' did not toggle aria-checked on Space key.`);
    }
  }
  for (const dc of Array.isArray(s.disclosure) ? s.disclosure : []) {
    if (!dc) continue;
    apgCounts.disclosure++;
    const label = dc.label || "disclosure";
    if (!["true", "false"].includes(String(dc.ariaExpanded || "").toLowerCase())) {
      fail("disclosure", label, `Disclosure trigger '${label}' lacks aria-expanded="true|false".`);
    }
    if (dc.brokenAriaControls) fail("disclosure", label, `Disclosure '${label}' references missing aria-controls target.`);
    if (dc.toggledOnEnter === false) {
      fail("disclosure", label, `Disclosure '${label}' did not toggle aria-expanded on Enter key.`);
    }
  }
  for (const fd of Array.isArray(s.feed) ? s.feed : []) {
    if (!fd) continue;
    apgCounts.feed++;
    const label = fd.label || "feed";
    if (!fd.hasAccessibleName) fail("feed", label, `Feed '${label}' lacks an accessible name.`);
    if ((fd.articleCount ?? 0) === 0) fail("feed", label, `Feed '${label}' contains zero visible article children.`);
  }
  for (const gd of Array.isArray(s.grid) ? s.grid : []) {
    if (!gd) continue;
    apgCounts.grid++;
    const label = gd.label || "grid";
    if (!gd.hasAccessibleName) fail("grid", label, `Grid '${label}' lacks an accessible name.`);
    if ((gd.rowCount ?? 0) === 0) fail("grid", label, `Grid '${label}' contains zero [role="row"] children.`);
    if (gd.arrowNavigationWorked === false) fail("grid", label, `Grid '${label}' failed Arrow key cell focus movement.`);
  }
  for (const lb of Array.isArray(s.listbox) ? s.listbox : []) {
    if (!lb) continue;
    apgCounts.listbox++;
    const label = lb.label || "listbox";
    if (!lb.hasAccessibleName) fail("listbox", label, `Listbox '${label}' lacks an accessible name.`);
    if ((lb.optionCount ?? 0) === 0 && !lb.collapsed) fail("listbox", label, `Listbox '${label}' has zero [role="option"] children.`);
    if (lb.arrowNavigationWorked === false) {
      fail("listbox", label, `Listbox '${label}' failed ArrowDown/Home/End focus or aria-activedescendant movement.`);
    }
  }
  for (const mb of Array.isArray(s.menubar) ? s.menubar : []) {
    if (!mb) continue;
    apgCounts.menubar++;
    const label = mb.label || "menubar";
    if ((mb.itemCount ?? 0) === 0) fail("menubar", label, `Menubar '${label}' has zero menuitem children.`);
    if (mb.arrowNavigationWorked === false) fail("menubar", label, `Menubar '${label}' failed ArrowRight/ArrowLeft roving focus movement.`);
  }
  for (const rg of Array.isArray(s.radiogroup) ? s.radiogroup : []) {
    if (!rg) continue;
    apgCounts.radiogroup++;
    const label = rg.label || "radiogroup";
    if (!rg.hasAccessibleName) fail("radiogroup", label, `Radiogroup '${label}' lacks an accessible name.`);
    if ((rg.radioCount ?? 0) === 0) fail("radiogroup", label, `Radiogroup '${label}' has zero [role="radio"] options.`);
    if (rg.arrowNavigationWorked === false) fail("radiogroup", label, `Radiogroup '${label}' failed Arrow key roving selection/focus movement.`);
  }
  for (const sl of Array.isArray(s.slider) ? s.slider : []) {
    if (!sl) continue;
    apgCounts.slider++;
    const label = sl.label || "slider";
    if (!sl.hasAccessibleName) fail("slider", label, `Slider '${label}' lacks an accessible name.`);
    if (sl.ariaValueNow === null || sl.ariaValueNow === undefined || sl.ariaValueNow === "") {
      fail("slider", label, `Slider '${label}' lacks aria-valuenow.`);
    }
    if (sl.arrowAdjustedValue === false) fail("slider", label, `Slider '${label}' did not update aria-valuenow on ArrowRight/ArrowUp key.`);
  }
  for (const sb of Array.isArray(s.spinbutton) ? s.spinbutton : []) {
    if (!sb) continue;
    apgCounts.spinbutton++;
    const label = sb.label || "spinbutton";
    if (!sb.hasAccessibleName) fail("spinbutton", label, `Spinbutton '${label}' lacks an accessible name.`);
    if (sb.ariaValueNow === null || sb.ariaValueNow === undefined || sb.ariaValueNow === "") {
      fail("spinbutton", label, `Spinbutton '${label}' lacks aria-valuenow.`);
    }
    if (sb.arrowAdjustedValue === false) fail("spinbutton", label, `Spinbutton '${label}' did not update aria-valuenow/value on ArrowUp/ArrowDown key.`);
  }
  for (const tb of Array.isArray(s.toolbar) ? s.toolbar : []) {
    if (!tb) continue;
    apgCounts.toolbar++;
    const label = tb.label || "toolbar";
    if ((tb.controlCount ?? 0) === 0) fail("toolbar", label, `Toolbar '${label}' has zero interactive controls.`);
    if (tb.arrowNavigationWorked === false) fail("toolbar", label, `Toolbar '${label}' failed Arrow/Home/End roving focus movement.`);
  }
  for (const tt of Array.isArray(s.tooltip) ? s.tooltip : []) {
    if (!tt) continue;
    apgCounts.tooltip++;
    const label = tt.label || "tooltip";
    if (!tt.hasText) fail("tooltip", label, `[role="tooltip"] '${label}' has empty text content.`);
    if (tt.viewportClipped === true) fail("tooltip", label, `Tooltip '${label}' overflows viewport bounds (viewport collision).`);
  }

  const findings = violations.map((v) => ({
    ruleId: "dsaf/runtime-wai-aria-fail",
    tier: "floor",
    severity: "error",
    file: "runtime",
    line: 1,
    pattern: v.pattern,
    label: v.label,
    ...(v.selector ? { selector: v.selector } : {}),
    message: `WAI-ARIA '${v.pattern}' violation on '${v.label}': ${v.message}`,
  }));

  return {
    testedPatterns: Object.entries(apgCounts)
      .filter(([, n]) => n > 0)
      .map(([k]) => k),
    counts: base.counts,
    apgCounts,
    apgPatternsSupported: WAI_ARIA_APG_PATTERNS.length,
    violations,
    findings,
    passed: violations.length === 0,
  };
}

const KEYBOARD_TRAP_MAX_TABBABLES = 60;

/**
 * B5 pure verdict for the keyboard-trap probe (WCAG 2.1.2). `cycle` is the set of elements the Tab order
 * closed on; `outside` are focusable, non-radio elements that exist outside that cycle. A trap needs all of:
 * a cycle that is a strict subset, Shift+Tab staying inside it, Escape not releasing it, and the cycle not
 * being a modal dialog. Floor only when a Tab keydown was cancelled by the page (deliberate interception);
 * otherwise the probe cannot tell a trap from a Tab order it mis-modelled and asks for review.
 * @returns {{ trap: boolean, tier: "floor"|"review"|null, reason: string }}
 */
export function evaluateKeyboardTrap(snap = {}) {
  const cycle = Array.isArray(snap.cycle) ? snap.cycle : [];
  const outside = Array.isArray(snap.outside) ? snap.outside : [];
  const no = (reason) => ({ trap: false, tier: null, reason });
  if (cycle.length === 0) return no("focus left the page or no Tab cycle was observed");
  if (outside.length === 0) return no("the Tab cycle covers every focusable element");
  if (snap.opaque) return no("the Tab cycle sits in an embedded frame or media element the probe cannot see into");
  if (snap.cycleInModal) return no("the Tab cycle is contained by a modal dialog");
  if (snap.backwardStayed !== true) return no("Shift+Tab leaves the cycle");
  if (snap.escapeReleased !== false) return no("Escape releases the cycle");
  return { trap: true, tier: snap.tabPrevented ? "floor" : "review", reason: snap.tabPrevented ? "the page cancels the Tab key" : "focus is redirected without cancelling Tab" };
}

/**
 * B5 probe: WCAG 2.1.2 No Keyboard Trap (`dsaf/runtime-keyboard-trap`). Tabs forward from the first tabbable
 * element until the order repeats, then checks Shift+Tab and Escape (see evaluateKeyboardTrap). Bounded by
 * KEYBOARD_TRAP_MAX_TABBABLES; restores focus, scroll and its marker attributes.
 */
export async function auditKeyboardTrap(page, opts = {}) {
  const res = { checked: true, eligibleCount: 0, testedCount: 0, steps: 0, violations: [], findings: [], needsReview: [], passed: true };
  if (opts.readOnly) return { ...res, readOnlySkipped: true, skippedReason: "read-only mode" };
  const savedScroll = await captureScrollPosition(page);
  const readActive = () =>
    page
      .evaluate(() => {
        let a = document.activeElement;
        while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
        if (!a || a === document.body || a === document.documentElement) return "body";
        if (!a.hasAttribute("data-dsaf-kt")) a.setAttribute("data-dsaf-kt", `x${window.__dsafKt.extra++}`);
        return a.getAttribute("data-dsaf-kt");
      })
      .catch(() => "body");
  const press = async (key) => {
    await page.keyboard.press(key).catch(() => {});
    res.steps++;
    await page.waitForTimeout(25); // traps that refocus from a blur handler act a tick later
    return readActive();
  };
  try {
    const count = await page.evaluate((max) => {
      const SEL =
        'a[href], area[href], button, input:not([type="hidden"]), select, textarea, summary, iframe, audio[controls], video[controls], [contenteditable]:not([contenteditable="false"]), [tabindex]';
      const all = [];
      const walk = (scope) => {
        for (const n of scope.querySelectorAll(SEL)) all.push(n);
        for (const host of scope.querySelectorAll("*")) if (host.shadowRoot) walk(host.shadowRoot);
      };
      walk(document);
      const tabbable = all.filter((el) => {
        if (el.tabIndex < 0 || el.disabled || el.closest("[inert]")) return false;
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0;
      });
      const st = (window.__dsafKt = { prev: document.activeElement, prevented: false, extra: 0 });
      st.handler = (e) => {
        if (e.key === "Tab") setTimeout(() => e.defaultPrevented && (st.prevented = true), 0);
      };
      window.addEventListener("keydown", st.handler, true);
      tabbable.slice(0, max).forEach((el, i) => el.setAttribute("data-dsaf-kt", String(i)));
      return tabbable.length;
    }, KEYBOARD_TRAP_MAX_TABBABLES);
    if (count < 2) return { ...res, skippedReason: "fewer than 2 tabbable elements" };
    res.eligibleCount = count;
    if (count > KEYBOARD_TRAP_MAX_TABBABLES) return { ...res, skippedReason: `more than ${KEYBOARD_TRAP_MAX_TABBABLES} tabbable elements (step cap)` };

    await page.evaluate(() => document.querySelector('[data-dsaf-kt="0"]')?.focus({ preventScroll: true })).catch(() => {});
    const seq = [await readActive()];
    let cycle = null;
    for (let i = 0; i < count + 3 && !cycle; i++) {
      const cur = await press("Tab");
      if (seq.includes(cur)) cycle = seq.slice(seq.indexOf(cur));
      else seq.push(cur);
    }
    if (!cycle) return { ...res, skippedReason: "the Tab order did not repeat within the step cap" };
    res.testedCount = count;
    const inCycle = new Set(cycle.filter((k) => k !== "body"));
    const info = await page.evaluate((keys) => {
      const selOf = (el) => {
        const parts = [];
        for (let cur = el, depth = 0; cur && cur.nodeType === 1 && depth < 5; cur = cur.parentElement, depth++) {
          if (cur.id && document.querySelectorAll("#" + CSS.escape(cur.id)).length === 1) {
            parts.unshift("#" + CSS.escape(cur.id));
            break;
          }
          const tag = cur.tagName.toLowerCase();
          if (tag === "html" || tag === "body") {
            parts.unshift(tag);
            break;
          }
          const sibs = cur.parentElement ? Array.from(cur.parentElement.children).filter((c) => c.tagName === cur.tagName) : [];
          parts.unshift(sibs.length > 1 ? `${tag}:nth-of-type(${sibs.indexOf(cur) + 1})` : tag);
        }
        return parts.join(" > ");
      };
      const tagged = [];
      const walk = (scope) => {
        for (const n of scope.querySelectorAll("[data-dsaf-kt]")) tagged.push(n);
        for (const host of scope.querySelectorAll("*")) if (host.shadowRoot) walk(host.shadowRoot);
      };
      walk(document);
      const inside = tagged.filter((el) => keys.includes(el.getAttribute("data-dsaf-kt")));
      const deepActive = () => {
        let a = document.activeElement;
        while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
        return a;
      };
      const back = deepActive();
      const outside = [];
      for (const el of tagged) {
        if (outside.length >= 3) break;
        if (inside.includes(el) || /^x/.test(el.getAttribute("data-dsaf-kt")) || (el.tagName === "INPUT" && el.type === "radio")) continue;
        el.focus({ preventScroll: true });
        if (deepActive() === el) outside.push(selOf(el));
      }
      if (back && typeof back.focus === "function") back.focus({ preventScroll: true });
      const isModal = (el) => {
        const d = el.closest('dialog, [role="dialog"], [role="alertdialog"]');
        if (!d) return false;
        try {
          if (d.matches(":modal")) return true;
        } catch {}
        return d.getAttribute("aria-modal") === "true";
      };
      return {
        outside,
        selector: inside[0] ? selOf(inside[0]) : "",
        labels: inside.slice(0, 4).map((el) => (el.getAttribute("aria-label") || el.textContent || el.tagName).trim().slice(0, 24)),
        cycleInModal: inside.length > 0 && inside.every(isModal),
        opaque: inside.some((el) => /^(IFRAME|FRAME|OBJECT|EMBED|VIDEO|AUDIO)$/.test(el.tagName)),
      };
    }, [...inCycle]);
    const snap = { cycle: [...inCycle], ...info };
    if (inCycle.size > 0 && info.outside.length > 0 && !info.opaque && !info.cycleInModal) {
      const span = Math.min(inCycle.size + 1, 20);
      snap.backwardStayed = true;
      for (let i = 0; i < span && snap.backwardStayed; i++) snap.backwardStayed = inCycle.has(await press("Shift+Tab"));
      if (snap.backwardStayed) {
        await press("Escape");
        snap.escapeReleased = false;
        for (let i = 0; i < span && !snap.escapeReleased; i++) snap.escapeReleased = !inCycle.has(await press("Tab"));
      }
      await page.waitForTimeout(10);
      snap.tabPrevented = await page.evaluate(() => Boolean(window.__dsafKt?.prevented)).catch(() => false);
    }
    const verdict = evaluateKeyboardTrap(snap);
    res.verdict = verdict;
    if (verdict.trap) {
      const message =
        `Keyboard focus is trapped in ${snap.cycle.length} element(s) (${info.labels.map((l) => `'${l}'`).join(", ")}): Tab and Shift+Tab cycle inside, Escape does not release, ` +
        `and ${info.outside.length} other focusable element(s) such as ${info.outside[0]} cannot be reached; ${verdict.reason} (WCAG 2.1.2).`;
      const entry = { ruleId: "dsaf/runtime-keyboard-trap", engine: "dsaf", file: "runtime", line: 1, selector: info.selector, message };
      if (verdict.tier === "floor") {
        res.violations.push({ selector: info.selector, outside: info.outside, message });
        res.findings.push({ ...entry, tier: "floor", severity: "error" });
        res.passed = false;
      } else res.needsReview.push(entry);
    }
    return res;
  } finally {
    await page
      .evaluate(() => {
        const st = window.__dsafKt;
        if (st) window.removeEventListener("keydown", st.handler, true);
        const walk = (scope) => {
          for (const n of scope.querySelectorAll("[data-dsaf-kt]")) n.removeAttribute("data-dsaf-kt");
          for (const host of scope.querySelectorAll("*")) if (host.shadowRoot) walk(host.shadowRoot);
        };
        walk(document);
        const prev = st?.prev;
        if (prev && prev !== document.body && typeof prev.focus === "function") prev.focus({ preventScroll: true });
        else if (document.activeElement && typeof document.activeElement.blur === "function") document.activeElement.blur();
        delete window.__dsafKt;
      })
      .catch(() => {});
    await restoreScrollPosition(page, savedScroll);
  }
}

// B6: patterns for which auditWaiAriaBehaviors has a keyboard/interaction loop, and the verdict field each loop writes.
const APG_BEHAVIOUR_FIELDS = ["menuOpened", "arrowNavigationWorked", "escapeDismissed", "toggledOnClick", "toggledOnSpace", "toggledOnEnter", "arrowAdjustedValue", "arrowPopupWorked"];
const APG_BEHAVIOURAL_PATTERNS = new Set(["tabs", "menu", "switch", "accordion", "checkbox", "disclosure", "radiogroup", "listbox", "menubar", "toolbar", "grid", "slider", "spinbutton", "combobox"]);

function apgSkipReason(pattern, inst, readOnly) {
  if (pattern === "dialog" || pattern === "alertdialog") return "no behavioural probe implemented for this pattern (Escape handling of open dialogs is exercised by the modal-stack probe)";
  if (!APG_BEHAVIOURAL_PATTERNS.has(pattern)) return "no behavioural probe implemented for this pattern";
  if (readOnly) return "read-only mode";
  if (pattern === "menu" && !inst.isTrigger && !inst.selector) return "role=menubar instance (exercised by the menubar probe)";
  if (pattern === "menu" && inst.focusable === false) return "no menu item could take focus";
  if (inst.enabled === false) return "disabled";
  if (pattern === "menu" && inst.ariaExpanded !== "false") return "trigger is not in a closed state (aria-expanded is not \"false\")";
  const n = inst.enabledCount ?? inst.radioCount ?? inst.optionCount ?? inst.itemCount ?? inst.controlCount ?? inst.focusableCellCount;
  if (typeof n === "number" && n < 2) return "fewer than 2 enabled items";
  if (pattern === "listbox" && inst.focusable === false) return "no focusable listbox or option";
  return "precondition of the behavioural probe not met (missing/invalid state attribute) or per-pattern instance limit reached";
}

/**
 * B6: what the APG probe really exercised. Per pattern `{ recognised, tested, skipped: [{ reason, count }] }`:
 * `recognised` equals `apgCounts` (visible instances that got structural checks), `tested` counts instances
 * for which a keyboard/interaction probe produced a verdict. "not visible" entries count DOM instances that
 * were hidden at audit time; they are outside `recognised`.
 */
export function summariseApgCoverage(snapshot = {}, opts = {}) {
  const s = snapshot && typeof snapshot === "object" ? snapshot : {};
  const coverage = {};
  for (const pattern of WAI_ARIA_APG_PATTERNS) {
    const list = (Array.isArray(s[pattern === "dialog" ? "dialogs" : pattern]) ? s[pattern === "dialog" ? "dialogs" : pattern] : []).filter(Boolean);
    const reasons = new Map();
    let tested = 0;
    for (const inst of list) {
      if (APG_BEHAVIOUR_FIELDS.some((k) => inst[k] !== undefined)) tested++;
      else {
        const r = apgSkipReason(pattern, inst, Boolean(opts.readOnly));
        reasons.set(r, (reasons.get(r) || 0) + 1);
      }
    }
    const hidden = Number(s.hiddenCounts?.[pattern]) || 0;
    if (hidden > 0) reasons.set("not visible", hidden);
    coverage[pattern] = { recognised: list.length, tested, skipped: [...reasons].map(([reason, count]) => ({ reason, count })) };
  }
  return coverage;
}

/**
 * B6: one `{ probe, ruleId, eligible, tested, skipped: [{ reason, count }] }` entry per runtime probe that ran
 * for a file, built only from what each probe returned. `eligible`/`tested` are `null` where the probe does not
 * report how many elements it looked at (never a guess).
 */
export function buildProbeCoverage(fileRes = {}, ctx = {}) {
  const out = [];
  const add = (probe, ruleId, eligible, tested, skipped = []) =>
    out.push({ probe, ruleId, eligible, tested, skipped: skipped.filter((x) => x && x.reason && (x.count === undefined || x.count > 0)) });
  const ro = (p) => (p?.readOnlySkipped ? [{ reason: "read-only mode" }] : []);
  const states = (fileRes.checks || []).length;

  add("geometry", "dsaf/runtime-overflow", null, null, states ? [] : [{ reason: "no viewport state was audited" }]);
  add("axe", "axe/*", null, null, ctx.axeAvailable === false ? [{ reason: "axe-core not installed" }] : []);

  const dh = fileRes.disabledAudit?.hoverViaCdp;
  if (dh) add("disabledHover", "dsaf/runtime-disabled-hover", dh.testedCount || 0, dh.testedCount || 0, [
    { reason: "pointer-events: none (cannot be hovered, not applicable)", count: dh.skippedPointerEventsNone || 0 },
    dh.available === false ? { reason: "CDP session unavailable" } : null,
  ]);
  const dc = fileRes.disabledAudit?.cursorHitTest;
  if (dc) add("disabledCursor", "dsaf/runtime-disabled-cursor", dc.testedCount || 0, dc.testedCount || 0, [
    { reason: "sealed control (not reachable by hit-testing, not applicable)", count: dc.sealedCount || 0 },
  ]);

  const w = fileRes.wcag22Probes || {};
  if (w.focusNotObscured) {
    const p = w.focusNotObscured;
    add("focusNotObscured", "dsaf/runtime-focus-obscured", p.testedCount, p.testedCount, p.skippedReason ? [{ reason: p.skippedReason }] : []);
  }
  if (w.labelInName) {
    add("labelInName", "dsaf/runtime-label-in-name", w.labelInName.testedCount, w.labelInName.testedCount);
  }
  if (w.keyboardTrap) {
    const p = w.keyboardTrap;
    add("keyboardTrap", "dsaf/runtime-keyboard-trap", p.readOnlySkipped ? null : p.eligibleCount, p.testedCount, p.skippedReason ? [{ reason: p.skippedReason }] : []);
  }
  if (w.pointerCancellation) {
    const p = w.pointerCancellation;
    add("pointerCancellation", "dsaf/runtime-pointer-cancellation", Number.isInteger(p.eligibleCount) ? p.eligibleCount : null, p.testedCount, p.skipped || []);
  }
  for (const [pattern, c] of Object.entries(w.waiAriaBehaviors?.coverage || {})) {
    if (c.recognised > 0 || c.skipped.length > 0) add(`waiAriaBehaviors:${pattern}`, "dsaf/runtime-wai-aria-fail", c.recognised, c.tested, c.skipped);
  }

  const fc = fileRes.forcedColors;
  if (fc) {
    add("forcedColors:border", "dsaf/runtime-forced-colors", fc.controlsChecked, fc.controlsChecked);
    const focusEligible = Math.min(fc.controlsChecked || 0, 12);
    add("forcedColors:focus", "dsaf/runtime-forced-colors", focusEligible, fc.focusChecked, [
      ctx.readOnly ? { reason: "read-only mode", count: focusEligible } : { reason: "control could not take focus", count: focusEligible - (fc.focusChecked || 0) },
    ]);
  }
  const me = fileRes.modalEscapeStack;
  if (me) {
    const tested = (me.dialogsTested || 0) + (me.triggersTested || 0);
    // B5: a closed dialog nobody could open is eligible-but-untested, which probeCoverageNeedsReview surfaces.
    const unopened = !ctx.readOnly && tested === 0 ? me.closedDialogCount || 0 : 0;
    add("modalEscapeStack", "dsaf/runtime-modal-stack", unopened || null, tested, ctx.readOnly ? [{ reason: "read-only mode" }] : [{ reason: "closed dialog in the DOM but no trigger opened it", count: unopened }]);
  }
  const fp = fileRes.focusPixelDiff;
  if (fp) add("focusPixelDiff", "dsaf/runtime-focus-pixel-fail", Number.isInteger(fp.eligibleCount) ? fp.eligibleCount : null, fp.testedCount ?? 0, [
    ...ro(fp),
    Number.isInteger(fp.eligibleCount) ? { reason: "no usable before/after screenshot (off-screen, zero-size or not focusable)", count: fp.eligibleCount - (fp.testedCount || 0) } : null,
  ]);
  const ts = fileRes.textSpacingTorture;
  if (ts) add("textSpacingTorture", "dsaf/runtime-text-spacing-clip", ts.readOnlySkipped ? null : ts.testedCount, ts.testedCount ?? 0, ro(ts));
  const z = fileRes.zoom200Resilience;
  if (z) add("zoom200Resilience", "dsaf/runtime-zoom-200-clip", null, z.readOnlySkipped ? 0 : null, ro(z));
  const rf = fileRes.reflow400;
  if (rf) add("reflow400", "dsaf/runtime-reflow-400-overflow", null, rf.readOnlySkipped ? 0 : null, ro(rf));
  const dl = fileRes.darkLightPatches;
  if (dl) add("darkLightPatches", "dsaf/runtime-dark-light-patch", null, dl.checked === false ? 0 : null, dl.checked === false ? [{ reason: dl.skippedReason || "not checked" }] : []);
  for (const mode of ["desktop", "dark", "mobile"]) {
    const d = fileRes.diacriticsAndStates?.[mode];
    if (d) add(`diacriticsAndStates:${mode}`, "dsaf/runtime-diacritic-clip", null, d.checked === false ? 0 : null, d.checked === false ? [{ reason: d.skippedReason || "not checked" }] : []);
  }
  const zj = fileRes.zeroJsResilience;
  if (zj) add("zeroJsResilience", "dsaf/runtime-zero-js-fail", null, zj.checked === false ? 0 : null, zj.checked === false ? [{ reason: zj.skippedReason || "not checked" }] : []);

  if (fileRes.accentArea) add("accentArea", "dsaf/craft-accent-area-budget", null, fileRes.accentArea.checked === false ? 0 : null);

  const cq = fileRes.craftQuality || {};
  if (cq.grayOnColor) add("craft:grayOnColor", "dsaf/craft-gray-on-color", cq.grayOnColor.checkedCount, cq.grayOnColor.checkedCount);
  if (cq.concentricRadius) {
    const pill = cq.concentricRadius.skippedPillParents;
    add("craft:concentricRadius", "dsaf/craft-concentric-radius", Number.isInteger(pill) ? cq.concentricRadius.checkedCount + pill : null, cq.concentricRadius.checkedCount, [
      { reason: "rounded parent treated as pill-shaped (radius >= 45% of its shorter side), nested child not compared", count: pill || 0 },
    ]);
  }
  if (cq.siblingControlRhythm) add("craft:siblingControlRhythm", "dsaf/craft-control-rhythm", null, cq.siblingControlRhythm.pairsChecked);
  return out;
}

/** B6: "recognised but not tested" must never read as a pass: one needsReview entry per such probe. Verdict unchanged. */
export function probeCoverageNeedsReview(probeCoverage = [], file = "runtime") {
  return probeCoverage
    .filter((c) => c.tested === 0 && (c.eligible > 0 || c.skipped.some((x) => x.reason === "not visible")))
    .map((c) => ({
      ruleId: c.ruleId,
      engine: "dsaf",
      message: `Probe '${c.probe}' ${c.eligible > 0 ? `found ${c.eligible} eligible element(s) but tested none` : "tested nothing"}${c.skipped.length ? ` (${c.skipped.map((x) => `${x.reason}${x.count ? ` x${x.count}` : ""}`).join("; ")})` : ""}; this is not a pass, review manually.`,
      file,
    }));
}

/**
 * Parse and validate non-destructive CSS declarations passed to `dsaf inspect --patch`.
 */
export function parseCssPatchDeclarations(patchStr = "") {
  const raw = String(patchStr ?? "").trim();
  if (!raw) throw new Error("Option '--patch' requires at least one CSS 'property: value' declaration.");
  if (/[{}<>]/.test(raw)) {
    throw new Error(`Invalid --patch value '${raw}': braces or HTML tags are not permitted.`);
  }
  const parts = raw
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Invalid --patch value '${raw}': expected 'property: value' declarations.`);
  }
  const declarations = [];
  for (const part of parts) {
    const colon = part.indexOf(":");
    if (colon <= 0) {
      throw new Error(`Invalid CSS declaration '${part}' in --patch (expected 'property: value').`);
    }
    const property = part.slice(0, colon).trim();
    const value = part.slice(colon + 1).trim();
    if (!/^(?:--[a-zA-Z0-9_-]+|[a-z][a-z0-9-]*)$/.test(property)) {
      throw new Error(`Invalid CSS property name '${property}' in --patch.`);
    }
    if (!value || /url\s*\(|expression\s*\(|@import/i.test(value)) {
      throw new Error(`Invalid CSS property value '${value}' for '${property}' in --patch.`);
    }
    declarations.push({ property, value });
  }
  return declarations;
}

/**
 * Self-contained Shadow-DOM-isolated click-to-inspect & live CSS patch HUD overlay
 * injected by `dsaf inspect --interactive`.
 */
export function buildInteractiveInspectOverlaySource() {
  return `(() => {
    const ATTR = "data-dsaf-live-inspect-hud";
    document.querySelectorAll("[" + ATTR + "]").forEach((n) => n.remove());
    const host = document.createElement("div");
    host.setAttribute(ATTR, "1");
    host.style.cssText = "position:fixed;bottom:16px;right:16px;z-index:2147483647;font-family:ui-sans-serif,system-ui,sans-serif;";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = '<style>:host{all:initial} .hud{width:340px;max-width:92vw;background:#0f172a;color:#f8fafc;border:1px solid #334155;border-radius:12px;padding:12px 14px;box-shadow:0 12px 32px rgba(0,0,0,0.45);font:12px/1.45 ui-sans-serif,system-ui,sans-serif} .hdr{display:flex;justify-content:space-between;align-items:center;font-weight:700;margin-bottom:8px} button{background:#1e293b;color:#f8fafc;border:1px solid #475569;border-radius:6px;padding:3px 8px;cursor:pointer;font-size:11px} textarea{width:100%;box-sizing:border-box;background:#020617;color:#e2e8f0;border:1px solid #334155;border-radius:6px;padding:6px;font:11px ui-monospace,monospace;margin:6px 0} .meta{font:11px ui-monospace,monospace;color:#cbd5e1;white-space:pre-wrap;margin-top:6px}</style><div class="hud"><div class="hdr"><span>DSAF Live Inspect (Click Element)</span><button type="button" id="dsaf-hud-close">Close</button></div><div id="dsaf-hud-target" class="meta">Click any visible element to inspect WCAG/APCA contrast and tokens. Press Escape to close.</div><textarea id="dsaf-hud-patch" rows="2" placeholder="color: #0f172a; background-color: #ffffff"></textarea><button type="button" id="dsaf-hud-apply">Preview Patch (Non-Destructive)</button></div>';
    let selectedEl = null;
    let origStyle = null;
    const out = shadow.getElementById("dsaf-hud-target");
    const patchBox = shadow.getElementById("dsaf-hud-patch");
    const restorePrev = () => {
      if (selectedEl) {
        if (origStyle === null) selectedEl.removeAttribute("style");
        else selectedEl.setAttribute("style", origStyle);
      }
    };
    const updateReadout = (el) => {
      if (!el) return;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      out.textContent = "<" + el.tagName.toLowerCase() + "> " + Math.round(r.width) + "x" + Math.round(r.height) + "px | font=" + cs.fontSize + " | color=" + cs.color + " | bg=" + cs.backgroundColor;
    };
    const onClick = (ev) => {
      const path = ev.composedPath ? ev.composedPath() : [ev.target];
      if (path.includes(host)) return;
      ev.preventDefault();
      ev.stopPropagation();
      restorePrev();
      selectedEl = path[0] && path[0].nodeType === 1 ? path[0] : ev.target;
      origStyle = selectedEl.getAttribute("style");
      updateReadout(selectedEl);
    };
    const cleanup = () => {
      restorePrev();
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKey, true);
      host.remove();
    };
    const onKey = (ev) => { if (ev.key === "Escape") cleanup(); };
    shadow.getElementById("dsaf-hud-close").addEventListener("click", cleanup);
    shadow.getElementById("dsaf-hud-apply").addEventListener("click", () => {
      if (!selectedEl) return;
      restorePrev();
      for (const decl of String(patchBox.value || "").split(";")) {
        const idx = decl.indexOf(":");
        if (idx <= 0) continue;
        const prop = decl.slice(0, idx).trim();
        const val = decl.slice(idx + 1).trim();
        if (/^(?:--[a-zA-Z0-9_-]+|[a-z][a-z0-9-]*)$/.test(prop) && val) {
          selectedEl.style.setProperty(prop, val, "important");
        }
      }
      updateReadout(selectedEl);
    });
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKey, true);
    (document.body || document.documentElement).appendChild(host);
    return true;
  })()`;
}

/**
 * Pure Dev Live-Inspect formatter (`dsaf-inspect/1`), enriching box, typography,
 * computed WCAG/APCA contrast, CSS custom properties, and accessibility hints,
 * plus optional non-destructive `--patch` before/after comparison.
 */
export function buildInspectReport(rawSample = {}, opts = {}) {
  const s = rawSample && typeof rawSample === "object" ? rawSample : {};
  const selector = String(opts.selector || s.selector || "auto");
  const url = String(opts.url || s.url || "");
  if (!s.found) {
    return {
      schema: "dsaf-inspect/1",
      version: "2026.12.5",
      selector,
      url,
      found: false,
      element: null,
      ...(opts.interactiveOverlayInjected ? { interactiveOverlayInjected: true } : {}),
      hints: [`No visible element matched selector '${selector}'.`],
    };
  }
  const fg = Array.isArray(s.fgRgb) && s.fgRgb.length >= 3 ? s.fgRgb : null;
  const bg = Array.isArray(s.bgRgb) && s.bgRgb.length >= 3 ? s.bgRgb : null;
  const contrastRatio = fg && bg ? Number(wcagContrast(fg, bg).toFixed(2)) : null;
  const apcaLc = fg && bg ? Math.round(Math.abs(apcaContrast(fg, bg))) : null;
  const fs = Number(s.fontSizePx) || 0;
  const lh = Number(s.lineHeightPx) || 0;
  const isLargeText = fs >= 24 || (fs >= 18.66 && Number(s.fontWeight || 400) >= 700);
  const hints = [];
  if (s.focusable && !String(s.accessibleName || "").trim()) {
    hints.push("Interactive/focusable element lacks an accessible name (`dsaf/unnamed-control`).");
  }
  if (contrastRatio !== null && contrastRatio < (isLargeText ? 3.0 : 4.5)) {
    hints.push(`Text contrast ${contrastRatio}:1 is below WCAG 2.2 AA threshold (${isLargeText ? "3.0:1" : "4.5:1"}).`);
  }
  if (s.isInteractive && s.bbox && (Number(s.bbox.width) < 44 || Number(s.bbox.height) < 44)) {
    hints.push(`Interactive target ${Math.round(s.bbox.width)}x${Math.round(s.bbox.height)}px is below 44x44px touch target guideline.`);
  }
  if (fs > 0 && lh > 0 && lh / fs < 1.2) {
    hints.push(`Tight line-height ratio ${(lh / fs).toFixed(2)} (< 1.2) risks vertical clipping.`);
  }

  let patchPreview;
  if (opts.patchSample && typeof opts.patchSample === "object" && opts.patchSample.found) {
    const afterRep = buildInspectReport(opts.patchSample, { selector, url });
    const parsedDecls = opts.patch ? parseCssPatchDeclarations(opts.patch) : [];
    const beforeWcag = contrastRatio;
    const afterWcag = afterRep.element?.colors?.wcagContrast ?? null;
    const beforeLc = apcaLc;
    const afterLc = afterRep.element?.colors?.apcaLc ?? null;
    patchPreview = {
      nonDestructive: true,
      declarations: parsedDecls,
      before: {
        wcagContrast: beforeWcag,
        apcaLc: beforeLc,
        fontSizePx: fs || null,
        lineHeightPx: lh || null,
        bbox: s.bbox || null,
        hintsCount: hints.length,
      },
      after: {
        wcagContrast: afterWcag,
        apcaLc: afterLc,
        fontSizePx: afterRep.element?.typography?.fontSizePx ?? null,
        lineHeightPx: afterRep.element?.typography?.lineHeightPx ?? null,
        bbox: afterRep.element?.bbox || null,
        hintsCount: afterRep.hints.length,
      },
      delta: {
        wcagContrast:
          beforeWcag !== null && afterWcag !== null ? Number((afterWcag - beforeWcag).toFixed(2)) : null,
        apcaLc: beforeLc !== null && afterLc !== null ? afterLc - beforeLc : null,
        hintsResolved: Math.max(0, hints.length - afterRep.hints.length),
        hintsRemaining: afterRep.hints.length,
      },
      cssSnippet: parsedDecls.length > 0 ? `${s.resolvedSelector || selector} { ${parsedDecls.map((d) => `${d.property}: ${d.value};`).join(" ")} }` : String(opts.patch || ""),
    };
  }

  return {
    schema: "dsaf-inspect/1",
    version: "2026.12.5",
    selector: s.resolvedSelector || selector,
    url,
    found: true,
    element: {
      tag: s.tag || "unknown",
      id: s.id || null,
      role: s.role || null,
      accessibleName: s.accessibleName || "",
      bbox: s.bbox || null,
      typography: {
        fontFamily: s.fontFamily || null,
        fontSizePx: fs || null,
        lineHeightPx: lh || null,
        fontWeight: s.fontWeight || null,
      },
      colors: {
        color: s.color || null,
        backgroundColor: s.backgroundColor || null,
        wcagContrast: contrastRatio,
        apcaLc,
      },
      cssCustomProperties: s.cssCustomProperties || {},
      ariaStates: s.ariaStates || {},
      focusable: Boolean(s.focusable),
    },
    ...(patchPreview ? { patchPreview } : {}),
    ...(opts.interactiveOverlayInjected ? { interactiveOverlayInjected: true } : {}),
    hints,
  };
}

/**
 * Live Playwright element inspector (`dsaf inspect <url> --selector <sel>`),
 * supporting optional non-destructive `--patch` preview and `--interactive` HUD overlay.
 * Pierces open Shadow DOM cleanly via `queryAllDeep`.
 */
export async function inspectElement(page, selector = "", opts = {}) {
  const targetSel = String(selector || "").trim() || 'button, a[href], h1, input:not([type="hidden"]), [role="button"]';
  const parsedDecls = opts.patch ? parseCssPatchDeclarations(opts.patch) : null;
  const res = await page.evaluate(({ sel, decls }) => {
    const queryAllDeep = (q, root = document) => {
      const out = [];
      const seen = new Set();
      const walk = (scope) => {
        if (!scope || typeof scope.querySelectorAll !== "function") return;
        try {
          for (const node of scope.querySelectorAll(q)) {
            if (!seen.has(node)) {
              seen.add(node);
              out.push(node);
            }
          }
        } catch {}
        for (const host of scope.querySelectorAll("*")) {
          if (host.shadowRoot) walk(host.shadowRoot);
        }
      };
      walk(root);
      return out;
    };
    const parseCol = (str) => {
      const m = String(str || "").trim().match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)$/);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : null;
    };
    const candidates = queryAllDeep(sel);
    const el = candidates.find((n) => {
      const cs = getComputedStyle(n);
      const r = n.getBoundingClientRect();
      return cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0;
    }) || candidates[0];
    if (!el) return { raw: { found: false, selector: sel }, patchSample: null };

    const captureSample = () => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      let cur = el;
      let resolvedBg = null;
      while (cur && cur.nodeType === 1) {
        const bg = parseCol(getComputedStyle(cur).backgroundColor);
        if (bg && bg[3] >= 0.8) {
          resolvedBg = [bg[0], bg[1], bg[2]];
          break;
        }
        cur = cur.parentElement || (cur.getRootNode?.() instanceof ShadowRoot ? cur.getRootNode().host : null);
      }
      if (!resolvedBg) resolvedBg = [255, 255, 255];
      const fg = parseCol(cs.color);
      const customProps = {};
      for (let i = 0; i < cs.length && Object.keys(customProps).length < 24; i++) {
        const name = cs[i];
        if (name && name.startsWith("--")) {
          customProps[name] = cs.getPropertyValue(name).trim();
        }
      }
      const isInteractive = ["BUTTON", "A", "INPUT", "SELECT", "TEXTAREA"].includes(el.tagName) || ["button", "link", "tab", "switch"].includes((el.getAttribute("role") || "").toLowerCase());
      const ti = el.getAttribute("tabindex");
      const focusable = isInteractive || (ti !== null && Number.parseInt(ti, 10) >= 0);
      const ariaStates = {};
      for (const attr of ["aria-expanded", "aria-selected", "aria-checked", "aria-disabled", "aria-invalid", "aria-modal", "aria-current"]) {
        const val = el.getAttribute(attr);
        if (val !== null) ariaStates[attr] = val;
      }
      const accName = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || el.getAttribute("alt") || "").trim().slice(0, 120);
      return {
        found: true,
        resolvedSelector: sel,
        tag: el.tagName.toLowerCase(),
        id: el.id || null,
        role: el.getAttribute("role") || null,
        accessibleName: accName,
        bbox: { left: Number(r.left.toFixed(1)), top: Number(r.top.toFixed(1)), width: Number(r.width.toFixed(1)), height: Number(r.height.toFixed(1)) },
        fontFamily: cs.fontFamily,
        fontSizePx: parseFloat(cs.fontSize) || 0,
        lineHeightPx: cs.lineHeight === "normal" ? (parseFloat(cs.fontSize) || 16) * 1.2 : parseFloat(cs.lineHeight) || 0,
        fontWeight: cs.fontWeight,
        color: cs.color,
        backgroundColor: cs.backgroundColor,
        fgRgb: fg ? [fg[0], fg[1], fg[2]] : null,
        bgRgb: resolvedBg,
        cssCustomProperties: customProps,
        ariaStates,
        isInteractive,
        focusable,
      };
    };

    const raw = captureSample();
    let patchSample = null;
    if (Array.isArray(decls) && decls.length > 0) {
      const origStyleAttr = el.getAttribute("style");
      try {
        for (const d of decls) {
          el.style.setProperty(d.property, d.value, "important");
        }
        void el.offsetHeight;
        patchSample = captureSample();
      } finally {
        if (origStyleAttr === null) el.removeAttribute("style");
        else el.setAttribute("style", origStyleAttr);
        void el.offsetHeight;
      }
    }
    return { raw, patchSample };
  }, { sel: targetSel, decls: parsedDecls });

  let interactiveOverlayInjected = false;
  if (opts.interactive) {
    await page.evaluate((src) => Boolean(eval(src)), buildInteractiveInspectOverlaySource()).catch(() => {});
    interactiveOverlayInjected = true;
  }

  return buildInspectReport(res.raw, {
    selector: targetSel,
    url: opts.url || (typeof page.url === "function" ? page.url() : ""),
    patch: opts.patch || null,
    patchSample: res.patchSample,
    interactiveOverlayInjected,
  });
}

/**
 * Probe 2d: Lightweight live WAI-ARIA behavioral probe covering `dialog`, `tabs`,
 * `menu`, `combobox`, `switch`, and `accordion` (`dsaf/runtime-wai-aria-fail`).
 */
export async function auditWaiAriaBehaviors(page, opts = {}) {
  const savedScroll = await captureScrollPosition(page);

  const structural = await page.evaluate(() => {
    const DEV_SEL =
      "nextjs-portal, vite-error-overlay, [data-nextjs-toast], [data-nextjs-dialog-overlay], #__next-build-indicator";
    const queryAllDeep = (selector, root = document) => {
      const out = [];
      const seen = new Set();
      const walk = (scope) => {
        if (!scope || typeof scope.querySelectorAll !== "function") return;
        for (const node of scope.querySelectorAll(selector)) {
          if (!seen.has(node)) {
            seen.add(node);
            out.push(node);
          }
        }
        for (const host of scope.querySelectorAll("*")) {
          if (host.shadowRoot) walk(host.shadowRoot);
        }
      };
      walk(root);
      return out;
    };
    const findIdDeep = (el, id) => {
      const rn = el && typeof el.getRootNode === "function" ? el.getRootNode() : document;
      if (rn && typeof rn.getElementById === "function") {
        const hit = rn.getElementById(id);
        if (hit) return hit;
      }
      return document.getElementById(id);
    };
    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.matches(DEV_SEL) || el.closest(DEV_SEL) || el.closest("[inert], [hidden], details:not([open])")) return false;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const isDisabled = (el) =>
      Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true" || Boolean(el.closest("fieldset[disabled], [aria-disabled='true']"));
    const hasAccName = (el) => {
      if ((el.getAttribute("aria-label") || "").trim()) return true;
      const lb = (el.getAttribute("aria-labelledby") || "").trim();
      if (lb && lb.split(/\s+/).some((id) => Boolean((findIdDeep(el, id)?.textContent || "").trim()))) return true;
      if ((el.textContent || "").trim()) return true;
      if (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) return true;
      return Boolean((el.getAttribute("placeholder") || el.getAttribute("title") || "").trim());
    };
    const labelOf = (el, fallback) =>
      (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || el.id || fallback).trim().slice(0, 36);

    const checkBgIsolated = (dialogEl, isModal, isTopLayer) => {
      if (!isModal) return true;
      if (isTopLayer) return true;
      const bgControls = queryAllDeep('a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled])')
        .filter((el) => !dialogEl.contains(el) && isVisible(el));
      if (bgControls.length === 0) return true;
      return bgControls.every((el) => Boolean(el.closest('[inert], [aria-hidden="true"]')));
    };

    const dialogs = [];
    for (const d of queryAllDeep('dialog[open], [role="dialog"], [role="alertdialog"]').slice(0, 4)) {
      if (!isVisible(d)) continue;
      let isTopLayer = false;
      try {
        isTopLayer = d.matches(":modal");
      } catch {}
      const ariaModal = d.getAttribute("aria-modal") === "true";
      const isModal = isTopLayer || ariaModal;
      dialogs.push({
        label: labelOf(d, "dialog"),
        hasAccessibleName: hasAccName(d),
        isTopLayer,
        ariaModal,
        isModal,
        backgroundIsolated: checkBgIsolated(d, isModal, isTopLayer),
      });
    }

    const tabs = [];
    let tablistIdx = 0;
    for (const tl of queryAllDeep('[role="tablist"]').slice(0, 3)) {
      if (!isVisible(tl)) continue;
      const tabEls = queryAllDeep('[role="tab"]', tl).filter((t) => isVisible(t));
      const missingAriaSelected = tabEls.some((t) => !["true", "false"].includes((t.getAttribute("aria-selected") || "").toLowerCase()));
      const activeIdx = tabEls.findIndex((t) => t.getAttribute("aria-selected") === "true");
      const brokenAriaControls = tabEls.some((t) => {
        const ctrl = t.getAttribute("aria-controls");
        return Boolean(ctrl && !findIdDeep(t, ctrl));
      });
      const tok = `dsaf-aria-tl-${tablistIdx++}`;
      tl.setAttribute("data-dsaf-aria-tl", tok);
      const enabledCount = tabEls.filter((t) => !isDisabled(t)).length;
      tabs.push({
        tok,
        selector: `[data-dsaf-aria-tl="${tok}"]`,
        label: labelOf(tl, "tablist"),
        isRtl: getComputedStyle(tl).direction === "rtl",
        tabCount: tabEls.length,
        enabledCount,
        missingAriaSelected,
        activeCount: tabEls.filter((t) => t.getAttribute("aria-selected") === "true").length,
        activeIdx,
        brokenAriaControls,
      });
    }

    const menu = [];
    let menuTrigIdx = 0;
    for (const m of queryAllDeep('[role="menu"], [role="menubar"]').slice(0, 4)) {
      if (!isVisible(m)) continue;
      const items = queryAllDeep('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]', m);
      const inst = { label: labelOf(m, "menu"), isOpenMenu: true, itemCount: items.length };
      if (m.getAttribute("role") === "menu") {
        // B5: an already-open menu gets the arrow-key probe (menubars have their own).
        inst.tok = `dsaf-aria-mo-${menu.length}`;
        m.setAttribute("data-dsaf-aria-mo", inst.tok);
        inst.selector = `[data-dsaf-aria-mo="${inst.tok}"]`;
        inst.enabledCount = items.filter((x) => isVisible(x) && !isDisabled(x)).length;
        inst.css = m.id ? `#${CSS.escape(m.id)}` : '[role="menu"]';
      }
      menu.push(inst);
    }
    for (const trig of queryAllDeep('[aria-haspopup="menu"]').slice(0, 3)) {
      if (!isVisible(trig)) continue;
      const exp = (trig.getAttribute("aria-expanded") || "").toLowerCase();
      const tok = `dsaf-aria-mt-${menuTrigIdx++}`;
      trig.setAttribute("data-dsaf-aria-mt", tok);
      menu.push({
        tok,
        selector: `[data-dsaf-aria-mt="${tok}"]`,
        label: labelOf(trig, "menu-trigger"),
        css: trig.id ? `#${CSS.escape(trig.id)}` : '[aria-haspopup="menu"]',
        isTrigger: true,
        enabled: !isDisabled(trig),
        ariaExpanded: exp,
        missingAriaExpanded: exp !== "true" && exp !== "false",
      });
    }

    const combobox = [];
    let comboIdx = 0;
    for (const cb of queryAllDeep('[role="combobox"]').slice(0, 4)) {
      if (!isVisible(cb)) continue;
      const exp = (cb.getAttribute("aria-expanded") || "").toLowerCase();
      const ctrl = cb.getAttribute("aria-controls");
      const tok = `dsaf-aria-combo-${comboIdx++}`;
      cb.setAttribute("data-dsaf-aria-combo", tok);
      combobox.push({
        tok,
        selector: `[data-dsaf-aria-combo="${tok}"]`,
        label: labelOf(cb, "combobox"),
        enabled: !isDisabled(cb),
        hasAccessibleName: hasAccName(cb),
        missingAriaExpanded: exp !== "true" && exp !== "false",
        isExpanded: exp === "true",
        ariaActiveDescendant: cb.getAttribute("aria-activedescendant") || "",
        brokenAriaControls: exp === "true" && (!ctrl || !findIdDeep(cb, ctrl)),
      });
    }

    const switchList = [];
    let swIdx = 0;
    for (const sw of queryAllDeep('[role="switch"]').slice(0, 4)) {
      if (!isVisible(sw)) continue;
      const tok = `dsaf-aria-sw-${swIdx++}`;
      sw.setAttribute("data-dsaf-aria-sw", tok);
      switchList.push({
        tok,
        selector: `[data-dsaf-aria-sw="${tok}"]`,
        label: labelOf(sw, "switch"),
        enabled: !isDisabled(sw),
        hasAccessibleName: hasAccName(sw),
        ariaChecked: sw.getAttribute("aria-checked"),
      });
    }

    const accordion = [];
    let accIdx = 0;
    const accCandidates = queryAllDeep(
      '[data-accordion] button[aria-expanded], .accordion button[aria-expanded], h1 > button[aria-expanded], h2 > button[aria-expanded], h3 > button[aria-expanded], h4 > button[aria-expanded], button[aria-expanded][aria-controls]:not([aria-haspopup])'
    );
    const seenAcc = new Set();
    for (const acc of accCandidates) {
      if (accordion.length >= 4 || seenAcc.has(acc)) continue;
      seenAcc.add(acc);
      if (!isVisible(acc)) continue;
      const ctrl = acc.getAttribute("aria-controls");
      const tok = `dsaf-aria-acc-${accIdx++}`;
      acc.setAttribute("data-dsaf-aria-acc", tok);
      accordion.push({
        tok,
        selector: `[data-dsaf-aria-acc="${tok}"]`,
        label: labelOf(acc, "accordion"),
        enabled: !isDisabled(acc),
        ariaExpanded: acc.getAttribute("aria-expanded"),
        brokenAriaControls: Boolean(ctrl && !findIdDeep(acc, ctrl)),
      });
    }

    // Extended 14 WAI-ARIA APG patterns (alertdialog, breadcrumb, carousel, checkbox, disclosure, feed, grid, listbox, menubar, radiogroup, slider, spinbutton, toolbar, tooltip)
    const alertdialog = dialogs.filter((d) => String(d.label || "").toLowerCase().includes("alert"));
    for (const ad of queryAllDeep('[role="alertdialog"]').slice(0, 3)) {
      if (!isVisible(ad)) continue;
      if (!alertdialog.some((x) => x.label === labelOf(ad, "alertdialog"))) {
        const isTopLayer = Boolean(ad.matches?.(":modal"));
        const ariaModal = ad.getAttribute("aria-modal") === "true";
        const isModal = ariaModal || isTopLayer;
        alertdialog.push({
          label: labelOf(ad, "alertdialog"),
          hasAccessibleName: hasAccName(ad),
          ariaModal,
          isModal,
          backgroundIsolated: checkBgIsolated(ad, isModal, isTopLayer),
        });
      }
    }
    const breadcrumb = [];
    for (const bc of queryAllDeep('nav[aria-label*="breadcrumb" i], [role="navigation"][aria-label*="breadcrumb" i]').slice(0, 2)) {
      if (!isVisible(bc)) continue;
      const links = queryAllDeep("a[href]", bc);
      const hasCurrent = queryAllDeep('[aria-current="page"]', bc).length > 0;
      breadcrumb.push({ label: labelOf(bc, "breadcrumb"), hasAccessibleName: hasAccName(bc), hasLinks: links.length > 0, hasAriaCurrent: hasCurrent });
    }
    const carousel = [];
    for (const ca of queryAllDeep('[aria-roledescription="carousel"]').slice(0, 2)) {
      if (!isVisible(ca)) continue;
      carousel.push({ label: labelOf(ca, "carousel"), hasAccessibleName: hasAccName(ca) });
    }
    const checkbox = [];
    let cbIdx = 0;
    for (const cb of queryAllDeep('[role="checkbox"]').slice(0, 4)) {
      if (!isVisible(cb)) continue;
      const tok = `dsaf-aria-cb-${cbIdx++}`;
      cb.setAttribute("data-dsaf-aria-cb", tok);
      checkbox.push({
        tok,
        selector: `[data-dsaf-aria-cb="${tok}"]`,
        label: labelOf(cb, "checkbox"),
        enabled: !isDisabled(cb),
        hasAccessibleName: hasAccName(cb),
        ariaChecked: cb.getAttribute("aria-checked"),
      });
    }
    const disclosure = [];
    let dcIdx = 0;
    for (const dc of queryAllDeep('button[aria-expanded]:not([aria-haspopup]):not([data-dsaf-aria-acc])').slice(0, 4)) {
      if (!isVisible(dc)) continue;
      const ctrl = dc.getAttribute("aria-controls");
      const tok = `dsaf-aria-dc-${dcIdx++}`;
      dc.setAttribute("data-dsaf-aria-dc", tok);
      disclosure.push({
        tok,
        selector: `[data-dsaf-aria-dc="${tok}"]`,
        label: labelOf(dc, "disclosure"),
        enabled: !isDisabled(dc),
        ariaExpanded: dc.getAttribute("aria-expanded"),
        brokenAriaControls: Boolean(ctrl && !findIdDeep(dc, ctrl)),
      });
    }
    const feed = [];
    for (const fd of queryAllDeep('[role="feed"]').slice(0, 2)) {
      if (!isVisible(fd)) continue;
      feed.push({ label: labelOf(fd, "feed"), hasAccessibleName: hasAccName(fd), articleCount: queryAllDeep("article, [role='article']", fd).length });
    }
    const grid = [];
    let gdIdx = 0;
    for (const gd of queryAllDeep('[role="grid"], [role="treegrid"]').slice(0, 2)) {
      if (!isVisible(gd)) continue;
      const tok = `dsaf-aria-gd-${gdIdx++}`;
      gd.setAttribute("data-dsaf-aria-gd", tok);
      const cells = queryAllDeep('[role="gridcell"][tabindex], [role="columnheader"][tabindex], [role="row"][tabindex]', gd).filter((c) => isVisible(c));
      grid.push({
        tok,
        selector: `[data-dsaf-aria-gd="${tok}"]`,
        label: labelOf(gd, "grid"),
        isRtl: getComputedStyle(gd).direction === "rtl",
        hasAccessibleName: hasAccName(gd),
        rowCount: queryAllDeep('[role="row"]', gd).length,
        focusableCellCount: cells.length,
      });
    }
    const listbox = [];
    let lbIdx = 0;
    for (const lb of queryAllDeep('[role="listbox"]').slice(0, 3)) {
      if (!isVisible(lb)) continue;
      const tok = `dsaf-aria-lb-${lbIdx++}`;
      lb.setAttribute("data-dsaf-aria-lb", tok);
      const optsList = queryAllDeep('[role="option"]', lb).filter((o) => isVisible(o));
      const focusable = lb.hasAttribute("tabindex") || optsList.some((o) => o.hasAttribute("tabindex"));
      listbox.push({
        tok,
        selector: `[data-dsaf-aria-lb="${tok}"]`,
        label: labelOf(lb, "listbox"),
        hasAccessibleName: hasAccName(lb),
        optionCount: optsList.length,
        focusable,
      });
    }
    const menubar = [];
    let mbIdx = 0;
    for (const mb of queryAllDeep('[role="menubar"]').slice(0, 2)) {
      if (!isVisible(mb)) continue;
      const tok = `dsaf-aria-mb-${mbIdx++}`;
      mb.setAttribute("data-dsaf-aria-mb", tok);
      const items = queryAllDeep('[role="menuitem"]', mb).filter((x) => isVisible(x) && !isDisabled(x));
      menubar.push({
        tok,
        selector: `[data-dsaf-aria-mb="${tok}"]`,
        label: labelOf(mb, "menubar"),
        isRtl: getComputedStyle(mb).direction === "rtl",
        itemCount: items.length,
      });
    }
    const radiogroup = [];
    let rgIdx = 0;
    for (const rg of queryAllDeep('[role="radiogroup"]').slice(0, 3)) {
      if (!isVisible(rg)) continue;
      const tok = `dsaf-aria-rg-${rgIdx++}`;
      rg.setAttribute("data-dsaf-aria-rg", tok);
      const radios = queryAllDeep('[role="radio"]', rg).filter((r) => isVisible(r) && !isDisabled(r));
      radiogroup.push({
        tok,
        selector: `[data-dsaf-aria-rg="${tok}"]`,
        label: labelOf(rg, "radiogroup"),
        isRtl: getComputedStyle(rg).direction === "rtl",
        hasAccessibleName: hasAccName(rg),
        radioCount: radios.length,
      });
    }
    const slider = [];
    let slIdx = 0;
    for (const sl of queryAllDeep('[role="slider"]').slice(0, 3)) {
      if (!isVisible(sl)) continue;
      const tok = `dsaf-aria-sl-${slIdx++}`;
      sl.setAttribute("data-dsaf-aria-sl", tok);
      slider.push({
        tok,
        selector: `[data-dsaf-aria-sl="${tok}"]`,
        label: labelOf(sl, "slider"),
        enabled: !isDisabled(sl),
        hasAccessibleName: hasAccName(sl),
        ariaValueNow: sl.getAttribute("aria-valuenow"),
        ariaValueMax: sl.getAttribute("aria-valuemax"),
      });
    }
    const spinbutton = [];
    let sbIdx = 0;
    for (const sb of queryAllDeep('[role="spinbutton"]').slice(0, 3)) {
      if (!isVisible(sb)) continue;
      const tok = `dsaf-aria-sb-${sbIdx++}`;
      sb.setAttribute("data-dsaf-aria-sb", tok);
      spinbutton.push({
        tok,
        selector: `[data-dsaf-aria-sb="${tok}"]`,
        label: labelOf(sb, "spinbutton"),
        enabled: !isDisabled(sb),
        hasAccessibleName: hasAccName(sb),
        ariaValueNow: sb.getAttribute("aria-valuenow") ?? sb.getAttribute("value"),
        ariaValueMax: sb.getAttribute("aria-valuemax"),
      });
    }
    const toolbar = [];
    let tbIdx = 0;
    for (const tb of queryAllDeep('[role="toolbar"]').slice(0, 2)) {
      if (!isVisible(tb)) continue;
      const tok = `dsaf-aria-tb-${tbIdx++}`;
      tb.setAttribute("data-dsaf-aria-tb", tok);
      const ctrls = queryAllDeep('button:not([disabled]), a[href], [role="button"]:not([aria-disabled="true"])', tb).filter((c) => isVisible(c));
      toolbar.push({
        tok,
        selector: `[data-dsaf-aria-tb="${tok}"]`,
        label: labelOf(tb, "toolbar"),
        isRtl: getComputedStyle(tb).direction === "rtl",
        controlCount: ctrls.length,
      });
    }
    const tooltip = [];
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    for (const tt of queryAllDeep('[role="tooltip"]').slice(0, 3)) {
      if (!isVisible(tt)) continue;
      const r = tt.getBoundingClientRect();
      const viewportClipped = r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1;
      tooltip.push({
        label: labelOf(tt, "tooltip"),
        hasText: Boolean((tt.textContent || "").trim()),
        viewportClipped,
      });
    }

    // B6: instances present in the DOM but hidden at audit time are never exercised; count them so coverage can say so.
    const hiddenCounts = {};
    const HIDDEN_SEL = {
      dialog: 'dialog, [role="dialog"]',
      alertdialog: '[role="alertdialog"]',
      tabs: '[role="tablist"]',
      menu: '[role="menu"], [aria-haspopup="menu"]',
      combobox: '[role="combobox"]',
      switch: '[role="switch"]',
      checkbox: '[role="checkbox"]',
      feed: '[role="feed"]',
      grid: '[role="grid"], [role="treegrid"]',
      listbox: '[role="listbox"]',
      menubar: '[role="menubar"]',
      radiogroup: '[role="radiogroup"]',
      slider: '[role="slider"]',
      spinbutton: '[role="spinbutton"]',
      toolbar: '[role="toolbar"]',
      tooltip: '[role="tooltip"]',
    };
    for (const [pattern, hSel] of Object.entries(HIDDEN_SEL)) {
      const n = queryAllDeep(hSel).filter((el) => !el.matches(DEV_SEL) && !el.closest(DEV_SEL) && !isVisible(el)).length;
      if (n > 0) hiddenCounts[pattern] = n;
    }

    return {
      hiddenCounts,
      dialogs,
      tabs,
      menu,
      combobox,
      switch: switchList,
      accordion,
      alertdialog,
      breadcrumb,
      carousel,
      checkbox,
      disclosure,
      feed,
      grid,
      listbox,
      menubar,
      radiogroup,
      slider,
      spinbutton,
      toolbar,
      tooltip,
    };
  });

  try {
    if (!opts.readOnly) {
      for (const tl of structural.tabs) {
        if (tl.enabledCount < 2) continue;
        const activeBtn = await page.$(`${tl.selector} [role="tab"][aria-selected="true"]`) || await page.$(`${tl.selector} [role="tab"]:not([disabled])`);
        if (!activeBtn) continue;
        const readTabState = () =>
          page.evaluate((sel) => {
            const root = document.querySelector(sel);
            if (!root) return null;
            const allTabs = Array.from(root.querySelectorAll('[role="tab"]'));
            return allTabs.map((t) => ({ selected: t.getAttribute("aria-selected") === "true", focused: document.activeElement === t }));
          }, tl.selector);
        await activeBtn.focus().catch(() => {});
        const beforeState = await readTabState();
        const fwdKey = tl.isRtl ? "ArrowLeft" : "ArrowRight";
        const backKey = tl.isRtl ? "ArrowRight" : "ArrowLeft";
        await page.keyboard.press(fwdKey).catch(() => {});
        await page.waitForTimeout(40);
        const afterState = await readTabState();
        if (beforeState && afterState) {
          const changedFocus = beforeState.some((b, i) => b.focused !== afterState[i]?.focused);
          const changedSelect = beforeState.some((b, i) => b.selected !== afterState[i]?.selected);
          if (!changedFocus && !changedSelect) {
            tl.arrowNavigationWorked = false;
          } else if (changedFocus && !changedSelect) {
            await page.keyboard.press("Enter").catch(() => {});
            await page.waitForTimeout(40);
            let postActivate = await readTabState();
            let activated = beforeState.some((b, i) => b.selected !== postActivate?.[i]?.selected);
            if (!activated) {
              await page.keyboard.press("Space").catch(() => {});
              await page.waitForTimeout(40);
              postActivate = await readTabState();
              activated = beforeState.some((b, i) => b.selected !== postActivate?.[i]?.selected);
            }
            tl.arrowNavigationWorked = activated;
            await page.keyboard.press(backKey).catch(() => {});
            if (activated) await activeBtn.click({ timeout: 1000 }).catch(() => {});
          } else {
            tl.arrowNavigationWorked = true;
            await page.keyboard.press(backKey).catch(() => {});
            if (changedSelect) await activeBtn.click({ timeout: 1000 }).catch(() => {});
          }
        }
      }

      // B5: APG menu keyboard contract. `sel` is a trigger (menu found through aria-controls or the first
      // visible role=menu) or an open menu itself. Reads where focus is relative to the menu's items.
      const readMenu = (sel) =>
        page
          .evaluate((sel) => {
            const root = document.querySelector(sel);
            if (!root) return null;
            const shown = (el) => {
              if (!el || el.closest("[hidden], [inert]")) return false;
              const cs = getComputedStyle(el);
              const r = el.getBoundingClientRect();
              return cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0;
            };
            const isTrig = root.getAttribute("role") !== "menu";
            const ctrl = isTrig ? document.getElementById(root.getAttribute("aria-controls") || "") : root;
            const menuEl = ctrl && ctrl.getAttribute("role") === "menu" ? ctrl : isTrig ? Array.from(document.querySelectorAll('[role="menu"]')).find(shown) || null : root;
            const items = menuEl ? Array.from(menuEl.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]')).filter((x) => shown(x) && !x.disabled && x.getAttribute("aria-disabled") !== "true") : [];
            const ae = document.activeElement;
            const adId = (menuEl && menuEl.getAttribute("aria-activedescendant")) || "";
            return {
              expanded: isTrig ? root.getAttribute("aria-expanded") === "true" : null,
              menuVisible: shown(menuEl),
              itemCount: items.length,
              // index of the item holding real or aria-activedescendant focus, -1 when focus is elsewhere
              activeItem: Math.max(items.indexOf(ae), adId && ae === menuEl ? items.findIndex((x) => x.id === adId) : -1),
              focusOnRoot: ae === root,
            };
          }, sel)
          .catch(() => null);
      const pressKey = async (key) => {
        await page.keyboard.press(key).catch(() => {});
        await waitForSettled(page, 50);
      };

      const menuTriggers = structural.menu.filter((x) => x.isTrigger && x.enabled && x.ariaExpanded === "false").slice(0, 2);
      for (const m of menuTriggers) {
        const trig = await page.$(m.selector);
        if (!trig) continue;
        const before = await readMenu(m.selector);
        if (!before) continue;
        const isOpen = (st) => Boolean(st && (st.expanded || (st.menuVisible && !before.menuVisible) || st.activeItem >= 0));
        await trig.focus().catch(() => {});
        await pressKey("Enter");
        let st = await readMenu(m.selector);
        m.openedOnKey = isOpen(st);
        if (!m.openedOnKey) {
          await trig.click({ timeout: 1000 }).catch(() => {});
          await waitForSettled(page, 50);
          st = await readMenu(m.selector);
          m.openedOnClick = isOpen(st);
          if (!m.openedOnClick) {
            await trig.focus().catch(() => {});
            await pressKey("ArrowDown");
            st = await readMenu(m.selector);
          }
        }
        m.menuOpened = isOpen(st);
        if (!m.menuOpened) continue;
        // Focus must reach an item: on open, or at the latest on the first ArrowDown.
        if (st.activeItem < 0) {
          await pressKey("ArrowDown");
          st = await readMenu(m.selector);
        }
        m.focusEnteredMenu = st ? st.activeItem >= 0 : false;
        if (m.focusEnteredMenu && st.itemCount >= 2) {
          const from = st.activeItem;
          await pressKey("ArrowDown");
          st = await readMenu(m.selector);
          m.arrowNavigationWorked = Boolean(st && st.activeItem >= 0 && st.activeItem !== from);
        }
        await pressKey("Escape");
        st = await readMenu(m.selector);
        const stillOpen = Boolean(st && (st.expanded || (st.menuVisible && !before.menuVisible)));
        m.escapeDismissed = !stillOpen;
        if (stillOpen) {
          // restore: the probe opened it, so close it the way it was opened
          await trig.click({ timeout: 1000 }).catch(() => {});
          await waitForSettled(page, 50);
        } else if (m.focusEnteredMenu) m.focusReturnedToTrigger = Boolean(st && st.focusOnRoot);
      }

      for (const m of structural.menu.filter((x) => x.isOpenMenu && x.selector && x.enabledCount >= 2).slice(0, 2)) {
        const focused = await page
          .evaluate((sel) => {
            const root = document.querySelector(sel);
            if (!root) return false;
            const items = Array.from(root.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]')).filter((x) => !x.disabled && x.getAttribute("aria-disabled") !== "true" && x.getBoundingClientRect().width > 0);
            const target = root.hasAttribute("aria-activedescendant") ? root : items.find((x) => x.tabIndex >= 0) || items[0];
            if (target && typeof target.focus === "function") target.focus();
            return document.activeElement === target;
          }, m.selector)
          .catch(() => false);
        if (!focused) {
          m.focusable = false;
          continue;
        }
        const from = await readMenu(m.selector);
        if (!from) continue;
        await pressKey("ArrowDown");
        let to = await readMenu(m.selector);
        if (to && to.activeItem === from.activeItem) {
          await pressKey("ArrowRight");
          to = await readMenu(m.selector);
        }
        m.arrowNavigationWorked = Boolean(to && to.activeItem >= 0 && to.activeItem !== from.activeItem);
        if (m.arrowNavigationWorked) await pressKey("ArrowUp");
      }

      for (const sw of structural.switch.filter((x) => x.enabled && ["true", "false"].includes(String(x.ariaChecked || "").toLowerCase())).slice(0, 2)) {
        const h = await page.$(sw.selector);
        if (!h) continue;
        const initVal = sw.ariaChecked;
        await h.click({ timeout: 1000 }).catch(() => {});
        await page.waitForTimeout(40);
        const midVal = await h.evaluate((el) => el.getAttribute("aria-checked")).catch(() => initVal);
        sw.toggledOnClick = midVal !== initVal;
        if (midVal !== initVal) {
          await h.click({ timeout: 1000 }).catch(() => {});
        }
      }

      for (const acc of structural.accordion.filter((x) => x.enabled && !x.brokenAriaControls).slice(0, 2)) {
        const h = await page.$(acc.selector);
        if (!h) continue;
        const initVal = acc.ariaExpanded;
        await h.click({ timeout: 1000 }).catch(() => {});
        await page.waitForTimeout(40);
        const midVal = await h.evaluate((el) => el.getAttribute("aria-expanded")).catch(() => initVal);
        acc.toggledOnClick = midVal !== initVal;
        if (midVal !== initVal) {
          await h.click({ timeout: 1000 }).catch(() => {});
        }
      }

      // Extended Wave 8 keyboard behavioral probes for remaining APG widgets
      for (const cb of structural.checkbox.filter((x) => x.enabled && ["true", "false", "mixed"].includes(String(x.ariaChecked || "").toLowerCase())).slice(0, 2)) {
        const h = await page.$(cb.selector);
        if (!h) continue;
        await h.focus().catch(() => {});
        await page.keyboard.press("Space").catch(() => {});
        await page.waitForTimeout(30);
        const midVal = await h.evaluate((el) => el.getAttribute("aria-checked")).catch(() => cb.ariaChecked);
        cb.toggledOnSpace = midVal !== cb.ariaChecked;
        if (midVal !== cb.ariaChecked) await page.keyboard.press("Space").catch(() => {});
      }

      for (const dc of structural.disclosure.filter((x) => x.enabled && !x.brokenAriaControls && ["true", "false"].includes(String(x.ariaExpanded || "").toLowerCase())).slice(0, 2)) {
        const h = await page.$(dc.selector);
        if (!h) continue;
        await h.focus().catch(() => {});
        await page.keyboard.press("Enter").catch(() => {});
        await page.waitForTimeout(30);
        const midVal = await h.evaluate((el) => el.getAttribute("aria-expanded")).catch(() => dc.ariaExpanded);
        dc.toggledOnEnter = midVal !== dc.ariaExpanded;
        if (midVal !== dc.ariaExpanded) await page.keyboard.press("Enter").catch(() => {});
      }

      for (const rg of structural.radiogroup.filter((x) => x.radioCount >= 2).slice(0, 2)) {
        const activeR = (await page.$(`${rg.selector} [role="radio"][aria-checked="true"]`)) || (await page.$(`${rg.selector} [role="radio"]:not([aria-disabled="true"])`));
        if (!activeR) continue;
        const beforeSnap = await page.evaluate((sel) => {
          const r = document.querySelector(sel);
          if (!r) return null;
          return Array.from(r.querySelectorAll('[role="radio"]')).map((x) => ({ f: document.activeElement === x, c: x.getAttribute("aria-checked") === "true" }));
        }, rg.selector);
        const fwd = rg.isRtl ? "ArrowLeft" : "ArrowRight";
        const back = rg.isRtl ? "ArrowRight" : "ArrowLeft";
        await activeR.focus().catch(() => {});
        await page.keyboard.press(fwd).catch(() => {});
        await page.waitForTimeout(30);
        const afterSnap = await page.evaluate((sel) => {
          const r = document.querySelector(sel);
          if (!r) return null;
          return Array.from(r.querySelectorAll('[role="radio"]')).map((x) => ({ f: document.activeElement === x, c: x.getAttribute("aria-checked") === "true" }));
        }, rg.selector);
        if (beforeSnap && afterSnap) {
          rg.arrowNavigationWorked = beforeSnap.some((b, i) => b.f !== afterSnap[i]?.f || b.c !== afterSnap[i]?.c);
          if (rg.arrowNavigationWorked) await page.keyboard.press(back).catch(() => {});
        }
      }

      for (const lb of structural.listbox.filter((x) => x.optionCount >= 2 && x.focusable).slice(0, 2)) {
        const h = (await page.$(`${lb.selector} [role="option"][aria-selected="true"]`)) || (await page.$(`${lb.selector} [role="option"][tabindex]`)) || (await page.$(lb.selector));
        if (!h) continue;
        const beforeSnap = await page.evaluate((sel) => {
          const l = document.querySelector(sel);
          if (!l) return null;
          return {
            ad: l.getAttribute("aria-activedescendant") || "",
            opts: Array.from(l.querySelectorAll('[role="option"]')).map((o) => ({ f: document.activeElement === o, s: o.getAttribute("aria-selected") === "true" })),
          };
        }, lb.selector);
        await h.focus().catch(() => {});
        await page.keyboard.press("ArrowDown").catch(() => {});
        await page.waitForTimeout(30);
        const afterSnap = await page.evaluate((sel) => {
          const l = document.querySelector(sel);
          if (!l) return null;
          return {
            ad: l.getAttribute("aria-activedescendant") || "",
            opts: Array.from(l.querySelectorAll('[role="option"]')).map((o) => ({ f: document.activeElement === o, s: o.getAttribute("aria-selected") === "true" })),
          };
        }, lb.selector);
        if (beforeSnap && afterSnap) {
          lb.arrowNavigationWorked =
            beforeSnap.ad !== afterSnap.ad ||
            beforeSnap.opts.some((b, i) => b.f !== afterSnap.opts[i]?.f || b.s !== afterSnap.opts[i]?.s);
          if (lb.arrowNavigationWorked) await page.keyboard.press("ArrowUp").catch(() => {});
        }
      }

      for (const mb of structural.menubar.filter((x) => x.itemCount >= 2).slice(0, 1)) {
        const firstItem = await page.$(`${mb.selector} [role="menuitem"]:not([aria-disabled="true"])`);
        if (!firstItem) continue;
        await firstItem.focus().catch(() => {});
        await page.keyboard.press(mb.isRtl ? "ArrowLeft" : "ArrowRight").catch(() => {});
        await page.waitForTimeout(30);
        mb.arrowNavigationWorked = await page.evaluate((sel) => {
          const root = document.querySelector(sel);
          const items = root ? Array.from(root.querySelectorAll('[role="menuitem"]')) : [];
          return items.slice(1).some((it) => document.activeElement === it);
        }, mb.selector);
      }

      for (const tb of structural.toolbar.filter((x) => x.controlCount >= 2).slice(0, 1)) {
        const firstCtrl = await page.$(`${tb.selector} button:not([disabled]), ${tb.selector} [role="button"]:not([aria-disabled="true"])`);
        if (!firstCtrl) continue;
        await firstCtrl.focus().catch(() => {});
        await page.keyboard.press(tb.isRtl ? "ArrowLeft" : "ArrowRight").catch(() => {});
        await page.waitForTimeout(30);
        tb.arrowNavigationWorked = await page.evaluate((sel) => {
          const root = document.querySelector(sel);
          const ctrls = root ? Array.from(root.querySelectorAll('button, a[href], [role="button"]')) : [];
          return ctrls.slice(1).some((c) => document.activeElement === c);
        }, tb.selector);
      }

      for (const gd of structural.grid.filter((x) => x.focusableCellCount >= 2).slice(0, 1)) {
        const firstCell = await page.$(`${gd.selector} [role="gridcell"][tabindex], ${gd.selector} [role="columnheader"][tabindex], ${gd.selector} [role="row"][tabindex]`);
        if (!firstCell) continue;
        await firstCell.focus().catch(() => {});
        await page.keyboard.press(gd.isRtl ? "ArrowLeft" : "ArrowRight").catch(() => {});
        await page.waitForTimeout(30);
        gd.arrowNavigationWorked = await page.evaluate((sel) => {
          const root = document.querySelector(sel);
          const cells = root ? Array.from(root.querySelectorAll('[role="gridcell"][tabindex], [role="columnheader"][tabindex], [role="row"][tabindex]')) : [];
          return cells.slice(1).some((c) => document.activeElement === c);
        }, gd.selector);
      }

      for (const sl of structural.slider.filter((x) => x.enabled && x.ariaValueNow !== null && x.ariaValueNow !== "").slice(0, 2)) {
        const h = await page.$(sl.selector);
        if (!h) continue;
        const atMax = sl.ariaValueMax !== null && sl.ariaValueMax !== "" && Number(sl.ariaValueNow) >= Number(sl.ariaValueMax);
        const keyFwd = atMax ? "ArrowLeft" : "ArrowRight";
        const keyBack = atMax ? "ArrowRight" : "ArrowLeft";
        await h.focus().catch(() => {});
        await page.keyboard.press(keyFwd).catch(() => {});
        await page.waitForTimeout(30);
        const nextVal = await h.evaluate((el) => el.getAttribute("aria-valuenow")).catch(() => sl.ariaValueNow);
        sl.arrowAdjustedValue = nextVal !== sl.ariaValueNow;
        if (sl.arrowAdjustedValue) await page.keyboard.press(keyBack).catch(() => {});
      }

      for (const sb of structural.spinbutton.filter((x) => x.enabled && x.ariaValueNow !== null && x.ariaValueNow !== "").slice(0, 2)) {
        const h = await page.$(sb.selector);
        if (!h) continue;
        const atMax = sb.ariaValueMax !== null && sb.ariaValueMax !== "" && Number(sb.ariaValueNow) >= Number(sb.ariaValueMax);
        const keyFwd = atMax ? "ArrowDown" : "ArrowUp";
        const keyBack = atMax ? "ArrowUp" : "ArrowDown";
        await h.focus().catch(() => {});
        await page.keyboard.press(keyFwd).catch(() => {});
        await page.waitForTimeout(30);
        const nextVal = await h.evaluate((el) => el.getAttribute("aria-valuenow") ?? el.getAttribute("value") ?? "").catch(() => sb.ariaValueNow);
        sb.arrowAdjustedValue = String(nextVal) !== String(sb.ariaValueNow);
        if (sb.arrowAdjustedValue) await page.keyboard.press(keyBack).catch(() => {});
      }

      for (const cb of structural.combobox.filter((x) => x.enabled && !x.missingAriaExpanded && !x.isExpanded).slice(0, 1)) {
        const h = await page.$(cb.selector);
        if (!h) continue;
        await h.focus().catch(() => {});
        await page.keyboard.press("ArrowDown").catch(() => {});
        await page.waitForTimeout(40);
        const openedState = await h.evaluate((el) => ({
          exp: el.getAttribute("aria-expanded") === "true",
          ad: el.getAttribute("aria-activedescendant") || "",
        })).catch(() => ({ exp: false, ad: "" }));
        const didMove = openedState.exp || openedState.ad !== cb.ariaActiveDescendant;
        let escOk = true;
        if (openedState.exp) {
          await page.keyboard.press("Escape").catch(() => {});
          await page.waitForTimeout(40);
          escOk = await h.evaluate((el) => el.getAttribute("aria-expanded") !== "true").catch(() => false);
        }
        cb.arrowPopupWorked = didMove && escOk;
      }
    }
  } finally {
    await page
      .evaluate(() => {
        if (document.activeElement && typeof document.activeElement.blur === "function") document.activeElement.blur();
        const attrs = [
          "data-dsaf-aria-tl",
          "data-dsaf-aria-mt",
          "data-dsaf-aria-mo",
          "data-dsaf-aria-sw",
          "data-dsaf-aria-acc",
          "data-dsaf-aria-cb",
          "data-dsaf-aria-dc",
          "data-dsaf-aria-gd",
          "data-dsaf-aria-lb",
          "data-dsaf-aria-mb",
          "data-dsaf-aria-rg",
          "data-dsaf-aria-sl",
          "data-dsaf-aria-sb",
          "data-dsaf-aria-tb",
          "data-dsaf-aria-combo",
        ];
        document
          .querySelectorAll(attrs.map((a) => `[${a}]`).join(", "))
          .forEach((el) => {
            for (const a of attrs) el.removeAttribute(a);
          });
      })
      .catch(() => {});
    await restoreScrollPosition(page, savedScroll);
  }

  return { ...evaluateWaiAriaApgSnapshot(structural), coverage: summariseApgCoverage(structural, { readOnly: Boolean(opts.readOnly) }) };
}

/**
 * Captures expanded Core Web Vitals & performance telemetry:
 * `lcpMs`, `cls`, `tbtEstimateMs` (longtask > 50ms), `renderBlockingCount`,
 * `oversizedImages` (`naturalWidth > renderedWidth * 2` or missing `width`/`height`),
 * and `fontDisplayIssues`.
 */
export async function captureWebVitals(page) {
  return page.evaluate(
    () =>
      new Promise((resolve) => {
        let lcpMs = null;
        let cls = 0;
        let tbtEstimateMs = 0;
        let hasLongtaskSupport = false;
        const observers = [];
        try {
          if (typeof PerformanceObserver !== "undefined") {
            const types = Array.isArray(PerformanceObserver.supportedEntryTypes)
              ? PerformanceObserver.supportedEntryTypes
              : [];
            if (types.includes("largest-contentful-paint")) {
              const lcpObs = new PerformanceObserver((list) => {
                for (const entry of list.getEntries()) {
                  lcpMs = Math.round(entry.startTime);
                }
              });
              lcpObs.observe({ type: "largest-contentful-paint", buffered: true });
              observers.push(lcpObs);
            }
            if (types.includes("layout-shift")) {
              const clsObs = new PerformanceObserver((list) => {
                for (const entry of list.getEntries()) {
                  if (!entry.hadRecentInput) cls += entry.value;
                }
              });
              clsObs.observe({ type: "layout-shift", buffered: true });
              observers.push(clsObs);
            }
            if (types.includes("longtask")) {
              hasLongtaskSupport = true;
              const ltObs = new PerformanceObserver((list) => {
                for (const entry of list.getEntries()) {
                  if (entry.duration > 50) tbtEstimateMs += entry.duration - 50;
                }
              });
              ltObs.observe({ type: "longtask", buffered: true });
              observers.push(ltObs);
            }
          }
          if (typeof performance !== "undefined" && typeof performance.getEntriesByType === "function") {
            const existingLong = performance.getEntriesByType("longtask") || [];
            if (existingLong.length > 0 && tbtEstimateMs === 0) {
              hasLongtaskSupport = true;
              for (const entry of existingLong) {
                if (entry.duration > 50) tbtEstimateMs += entry.duration - 50;
              }
            }
          }
        } catch {}

        setTimeout(() => {
          for (const obs of observers) {
            try {
              obs.disconnect();
            } catch {}
          }

          const renderBlockingResources = [];
          try {
            const resEntries = typeof performance !== "undefined" && typeof performance.getEntriesByType === "function"
              ? performance.getEntriesByType("resource") || []
              : [];
            for (const r of resEntries) {
              if (r && r.renderBlockingStatus === "blocking") {
                renderBlockingResources.push({
                  name: String(r.name || "").slice(0, 120),
                  initiatorType: String(r.initiatorType || "resource"),
                });
              }
            }
          } catch {}
          if (renderBlockingResources.length === 0 && typeof document !== "undefined") {
            for (const link of Array.from(document.querySelectorAll('head link[rel="stylesheet"]'))) {
              const media = (link.getAttribute("media") || "").trim().toLowerCase();
              if (link.disabled || media === "print") continue;
              renderBlockingResources.push({
                name: (link.getAttribute("href") || "stylesheet").slice(0, 120),
                initiatorType: "link",
              });
            }
            for (const sc of Array.from(document.querySelectorAll("head script[src]"))) {
              const typ = (sc.getAttribute("type") || "").trim().toLowerCase();
              if (sc.async || sc.defer || typ === "module") continue;
              renderBlockingResources.push({
                name: (sc.getAttribute("src") || "script").slice(0, 120),
                initiatorType: "script",
              });
            }
          }

          const oversizedImages = [];
          if (typeof document !== "undefined") {
            for (const img of Array.from(document.querySelectorAll("img"))) {
              const cs = getComputedStyle(img);
              if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) continue;
              const r = img.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) continue;
              const nw = Number(img.naturalWidth || 0);
              const nh = Number(img.naturalHeight || 0);
              if (nw <= 0) continue;
              const isOversized = r.width > 0 && nw > r.width * 2;
              const missingDimensions = !img.hasAttribute("width") || !img.hasAttribute("height");
              if (isOversized || missingDimensions) {
                oversizedImages.push({
                  src: String(img.currentSrc || img.getAttribute("src") || "").slice(0, 120),
                  naturalWidth: nw,
                  naturalHeight: nh,
                  renderedWidth: Math.round(r.width),
                  renderedHeight: Math.round(r.height),
                  oversized: isOversized,
                  missingDimensions,
                });
              }
            }
          }

          const fontDisplayIssues = [];
          if (typeof document !== "undefined") {
            const seenFaces = new Set();
            const inspectFaces = (rules) => {
              if (!rules) return;
              for (const rule of Array.from(rules)) {
                if (rule.type === 5 || (typeof CSSRule !== "undefined" && rule.type === CSSRule.FONT_FACE_RULE)) {
                  const fam = String(rule.style?.getPropertyValue("font-family") || "").replace(/['"]/g, "").trim() || "unknown";
                  const disp = String(rule.style?.getPropertyValue("font-display") || "").trim().toLowerCase() || "auto";
                  if (disp === "auto" || disp === "block") {
                    const key = `${fam}:${disp}`;
                    if (!seenFaces.has(key)) {
                      seenFaces.add(key);
                      fontDisplayIssues.push({ fontFamily: fam, fontDisplay: disp });
                    }
                  }
                } else if (rule.cssRules) {
                  inspectFaces(rule.cssRules);
                }
              }
            };
            for (const sheet of Array.from(document.styleSheets || [])) {
              try {
                inspectFaces(sheet.cssRules);
              } catch {}
            }
          }

          resolve({
            lcpMs,
            cls: Number(cls.toFixed(4)),
            tbtEstimateMs: hasLongtaskSupport ? Math.round(tbtEstimateMs) : null,
            renderBlockingCount: renderBlockingResources.length,
            renderBlockingResources: renderBlockingResources.slice(0, 20),
            oversizedImages: oversizedImages.slice(0, 20),
            fontDisplayIssues: fontDisplayIssues.slice(0, 20),
          });
        }, 50);
      })
  );
}

/**
 * Lazily probes and optionally runs the `lighthouse` package when `--lighthouse` is passed.
 * Zero bundled dependencies: returns a clean, clear note when `lighthouse` is absent.
 */
export async function runOptionalLighthouse(targetUrl, opts = {}) {
  const searchPaths = Array.isArray(opts.searchPaths) ? opts.searchPaths : [];
  const { mod: lhPeer, loadError: lhLoadError } = loadPeer(["lighthouse"], searchPaths, Boolean);
  let lhMod = lhPeer ? lhPeer.default || lhPeer : null;
  if (!lhMod) {
    try {
      const dyn = await import("lighthouse");
      lhMod = dyn?.default || dyn;
    } catch {}
  }
  if (typeof lhMod !== "function") {
    return {
      requested: true,
      available: false,
      ran: false,
      note: lhLoadError
        ? `Optional 'lighthouse' package was found but failed to load (${lhLoadError}).`
        : "Optional 'lighthouse' package is not installed. Install 'lighthouse' in your project (npm i -D lighthouse) to enable --lighthouse audits.",
    };
  }
  if (!/^https?:\/\//i.test(String(targetUrl || ""))) {
    return {
      requested: true,
      available: true,
      ran: false,
      note: "Lighthouse requires an http(s):// target URL.",
    };
  }
  let port = opts.port || null;
  if (!port && opts.cdpEndpoint) {
    try {
      const u = new URL(normalizeCdpEndpoint(opts.cdpEndpoint));
      if (u.port) port = Number(u.port);
    } catch {}
  }
  if (!port) {
    return {
      requested: true,
      available: true,
      ran: false,
      note: "Lighthouse package loaded, but requires an active remote debugging port (pass --cdp <port> alongside --lighthouse).",
    };
  }
  try {
    const res = await lhMod(targetUrl, {
      port,
      output: "json",
      logLevel: "error",
      onlyCategories: ["performance", "accessibility", "best-practices", "seo"],
    });
    const cats = res?.lhr?.categories || {};
    const scores = {};
    for (const [k, v] of Object.entries(cats)) {
      if (v && typeof v.score === "number") scores[k] = Math.round(v.score * 100);
    }
    return {
      requested: true,
      available: true,
      ran: true,
      scores,
      note: "Lighthouse audit completed.",
    };
  } catch (err) {
    return {
      requested: true,
      available: true,
      ran: false,
      error: err instanceof Error ? err.message : String(err),
      note: `Lighthouse execution failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Extracts deterministic Visual Craft, Advisory AI-Slop, Route Consistency, and Brand-vs-DESIGN.md
 * DOM snapshots from the active Playwright page.
 */
export async function collectCraftAndBrandSnapshot(page, ctx = {}) {
  const domSnap = await page.evaluate(() => {
    const DEV_SEL =
      "nextjs-portal, vite-error-overlay, [data-nextjs-toast], [data-nextjs-dialog-overlay], #__next-build-indicator";
    const isHiddenSubtree = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.closest("[hidden], [inert]")) return true;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (cur.matches("details:not([open])")) return true;
        if (getComputedStyle(cur).contentVisibility === "hidden") return true;
        if (cur === document.documentElement) break;
        cur = cur.parentElement;
      }
      return false;
    };
    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.matches(DEV_SEL) || el.closest(DEV_SEL) || isHiddenSubtree(el)) return false;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const isDisabledControl = (el) =>
      Boolean(el?.disabled) || el?.getAttribute?.("aria-disabled") === "true" || Boolean(el?.closest?.("fieldset[disabled], [aria-disabled='true']"));
    let colorCtx = null;
    const parseColor = (str) => {
      const m = String(str || "").trim().match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)$/);
      if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
      if (!str || String(str).trim().toLowerCase() === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
      if (!colorCtx) {
        const c = document.createElement("canvas");
        c.width = 1;
        c.height = 1;
        colorCtx = c.getContext("2d", { willReadFrequently: true });
      }
      colorCtx.globalCompositeOperation = "copy";
      colorCtx.fillStyle = "rgba(0,0,0,0)";
      colorCtx.fillStyle = str;
      colorCtx.fillRect(0, 0, 1, 1);
      const d = colorCtx.getImageData(0, 0, 1, 1).data;
      return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
    };
    const sourceOver = (src, dst) => {
      const sa = Math.max(0, Math.min(1, src.a));
      const da = Math.max(0, Math.min(1, dst.a));
      const outA = sa + da * (1 - sa);
      if (outA <= 1e-6) return { r: 0, g: 0, b: 0, a: 0 };
      return {
        r: (src.r * sa + dst.r * da * (1 - sa)) / outA,
        g: (src.g * sa + dst.g * da * (1 - sa)) / outA,
        b: (src.b * sa + dst.b * da * (1 - sa)) / outA,
        a: outA,
      };
    };
    const rootEl = document.documentElement;
    const bodyEl = document.body;
    const explicitDark =
      rootEl.getAttribute("data-theme") === "dark" ||
      rootEl.getAttribute("data-uxs-theme") === "dark" ||
      rootEl.getAttribute("data-mode") === "dark" ||
      rootEl.classList.contains("dark") ||
      Boolean(bodyEl?.classList.contains("dark"));
    const explicitLight =
      rootEl.getAttribute("data-theme") === "light" ||
      rootEl.getAttribute("data-uxs-theme") === "light" ||
      rootEl.getAttribute("data-mode") === "light" ||
      rootEl.classList.contains("light") ||
      Boolean(bodyEl?.classList.contains("light"));
    const osDark = Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    const themeMode = explicitDark ? "dark" : explicitLight ? "light" : osDark ? "dark" : "light";
    const canvasBase = themeMode === "dark" ? { r: 15, g: 23, b: 42, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };

    const resolveBg = (el) => {
      const chain = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const cs = getComputedStyle(cur);
        const bg = parseColor(cs.backgroundColor);
        const opVal = parseFloat(cs.opacity);
        const op = Number.isFinite(opVal) ? Math.max(0, Math.min(1, opVal)) : 1;
        chain.push({ bg, op, complex: (cs.backgroundImage && cs.backgroundImage !== "none") || (cs.backdropFilter && cs.backdropFilter !== "none") });
        if (cur === document.documentElement) break;
        cur = cur.parentElement;
      }
      chain.reverse();
      if (chain.some((n) => n.complex)) return null;
      const render = (idx) => {
        const n = chain[idx];
        let p = n.bg;
        if (idx < chain.length - 1) p = sourceOver(render(idx + 1), p);
        return { r: p.r, g: p.g, b: p.b, a: Math.max(0, Math.min(1, p.a * n.op)) };
      };
      return chain.length ? sourceOver(render(0), canvasBase) : canvasBase;
    };
    const toHex = (c) =>
      `#${[c.r, c.g, c.b].map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0")).join("")}`;
    const hasDirectText = (el) =>
      Array.from(el?.childNodes || []).some((n) => n.nodeType === 3 && (n.textContent || "").trim().length > 0);
    const vw = window.innerWidth;

    // 1. Gray-on-color samples & typography tinyText samples
    const graySamples = [];
    const textSamples = [];
    for (const el of document.querySelectorAll("h1, h2, h3, h4, h5, h6, p, a, button, label, td, th, li, span, div")) {
      if (textSamples.length >= 80 && graySamples.length >= 60) break;
      if (!isVisible(el) || !hasDirectText(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.clipPath && /inset\(\s*(?:50|100)%[^)]*\)/i.test(cs.clipPath)) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 1.5 && r.height <= 1.5 && cs.overflow === "hidden") continue;
      const txt = (el.textContent || "").trim();
      if (!txt) continue;
      const fs = parseFloat(cs.fontSize) || 14;
      if (textSamples.length < 80) {
        textSamples.push({
          tag: el.tagName.toLowerCase(),
          text: txt.slice(0, 40),
          fontSize: fs,
          isDecorative: el.getAttribute("aria-hidden") === "true",
        });
      }
      if (graySamples.length < 60 && !isDisabledControl(el)) {
        const fg = parseColor(cs.color);
        const bg = resolveBg(el);
        if (fg.a > 0.05 && bg) {
          graySamples.push({
            label: `${el.tagName.toLowerCase()}("${txt.slice(0, 24)}")`,
            fg: [Math.round(fg.r), Math.round(fg.g), Math.round(fg.b), fg.a],
            bg: [Math.round(bg.r), Math.round(bg.g), Math.round(bg.b), bg.a],
            isDisabled: false,
          });
        }
      }
    }

    // 2. Concentric radius pairs
    const concentricPairs = [];
    let concentricPillParentsSkipped = 0;
    for (const parent of document.querySelectorAll("div, section, article, aside, form, figure, nav, header, footer, ul, li")) {
      if (concentricPairs.length >= 30) break;
      if (!isVisible(parent)) continue;
      const pcs = getComputedStyle(parent);
      const prRad = parseFloat(pcs.borderTopLeftRadius) || 0;
      if (prRad <= 0) continue;
      const pr = parent.getBoundingClientRect();
      if (pr.width < 24 || pr.height < 24) continue;
      if (prRad >= Math.min(pr.width, pr.height) * 0.45 && prRad >= 18) {
        // B6: a rounded child inside a pill-shaped parent is recognised but not compared; say so instead of reading as a pass.
        if (Array.from(parent.children).some((c) => isVisible(c) && (parseFloat(getComputedStyle(c).borderTopLeftRadius) || 0) > 0)) concentricPillParentsSkipped++;
        continue;
      }
      for (const child of Array.from(parent.children)) {
        if (concentricPairs.length >= 30) break;
        if (!isVisible(child)) continue;
        const ccs = getComputedStyle(child);
        const chRad = parseFloat(ccs.borderTopLeftRadius) || 0;
        if (chRad <= 0) continue;
        const cr = child.getBoundingClientRect();
        if (cr.width < 20 || cr.height < 20) continue;
        const isPillCandidate =
          ["BUTTON", "A", "INPUT", "SELECT", "SPAN", "LABEL"].includes(child.tagName) ||
          child.matches('[role="button"], [class*="pill"], [class*="badge"], [class*="chip"], [class*="tag"]') ||
          chRad >= 100;
        const isPill = isPillCandidate && chRad >= Math.min(cr.width, cr.height) * 0.45 && chRad >= 18;
        const inset = Math.max(
          0,
          Math.min(cr.left - pr.left, cr.top - pr.top, pr.right - cr.right, pr.bottom - cr.bottom)
        );
        concentricPairs.push({
          label: `${parent.tagName.toLowerCase()} > ${child.tagName.toLowerCase()}`,
          parentRadiusPx: Number(prRad.toFixed(1)),
          childRadiusPx: Number(chRad.toFixed(1)),
          paddingPx: Math.round(inset),
          isPill,
        });
      }
    }

    // 3. Sibling control rhythm rows
    const controlRows = [];
    const controlsByParent = new Map();
    for (const ctrl of document.querySelectorAll(
      'button, a.btn, a[class*="btn"], input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), select, [role="button"], [role="tab"]'
    )) {
      if (!isVisible(ctrl) || isDisabledControl(ctrl) || !ctrl.parentElement) continue;
      const cs = getComputedStyle(ctrl);
      if (ctrl.tagName === "A" && cs.display === "inline") continue;
      const r = ctrl.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) continue;
      if (!controlsByParent.has(ctrl.parentElement)) controlsByParent.set(ctrl.parentElement, []);
      controlsByParent.get(ctrl.parentElement).push({
        tag: ctrl.tagName.toLowerCase(),
        label: (ctrl.textContent || ctrl.getAttribute("aria-label") || ctrl.getAttribute("placeholder") || ctrl.tagName).trim().slice(0, 28),
        left: r.left,
        top: r.top,
        bottom: r.bottom,
        height: r.height,
        centerY: r.top + r.height / 2,
      });
    }
    for (const items of controlsByParent.values()) {
      if (items.length < 2) continue;
      items.sort((a, b) => a.centerY - b.centerY || a.left - b.left);
      let row = [items[0]];
      for (let i = 1; i < items.length; i++) {
        const prev = row[row.length - 1];
        const cur = items[i];
        const sameRow = Math.abs(cur.centerY - prev.centerY) <= Math.max(cur.height, prev.height) * 0.5 && Math.abs(cur.left - prev.left) > 2;
        if (sameRow) row.push(cur);
        else {
          if (row.length >= 2) controlRows.push(row);
          row = [cur];
        }
      }
      if (row.length >= 2) controlRows.push(row);
    }

    // 4. Headings (skippedHeading & unbalancedHeading)
    const headings = [];
    for (const h of document.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
      if (headings.length >= 50 || !isVisible(h)) continue;
      const cs = getComputedStyle(h);
      const fs = parseFloat(cs.fontSize) || 16;
      const lh = cs.lineHeight === "normal" ? fs * 1.2 : parseFloat(cs.lineHeight) || fs * 1.2;
      const txt = (h.textContent || "").replace(/\s+/g, " ").trim();
      if (!txt) continue;
      let lines = null;
      let lastLineWords = null;
      let lineCount = null;
      const r = h.getBoundingClientRect();
      const approxLines = Math.max(1, Math.round(r.height / Math.max(1, lh)));
      if (approxLines >= 2 && txt.split(/\s+/).length <= 36) {
        const words = [];
        const walker = document.createTreeWalker(h, NodeFilter.SHOW_TEXT);
        let tn;
        while ((tn = walker.nextNode())) {
          const val = tn.nodeValue || "";
          const re = /\S+/g;
          let wm;
          while ((wm = re.exec(val))) {
            try {
              const rng = document.createRange();
              rng.setStart(tn, wm.index);
              rng.setEnd(tn, wm.index + wm[0].length);
              const wr = rng.getBoundingClientRect();
              if (wr.width > 0 && wr.height > 0) {
                words.push({ word: wm[0], y: Math.round(wr.top / 4) * 4 });
              }
            } catch {}
          }
        }
        if (words.length >= 3) {
          const lineGroups = [];
          for (const w of words) {
            const lastG = lineGroups[lineGroups.length - 1];
            if (!lastG || Math.abs(lastG.y - w.y) > Math.max(4, lh * 0.45)) {
              lineGroups.push({ y: w.y, words: [w.word] });
            } else {
              lastG.words.push(w.word);
            }
          }
          if (lineGroups.length >= 2) {
            lines = lineGroups.map((g) => g.words.join(" "));
            lineCount = lineGroups.length;
            lastLineWords = lineGroups[lineGroups.length - 1].words.length;
          }
        }
      }
      if (lineCount === null) lineCount = approxLines;
      headings.push({
        tag: h.tagName.toLowerCase(),
        level: Number(h.tagName.slice(1)),
        text: txt.slice(0, 120),
        fontSize: fs,
        lineCount,
        lastLineWords,
        ...(lines ? { lines } : {}),
      });
    }

    // 5. Prose blocks (tightLeading, lineLength, allCapsBody, justifiedText)
    const proseBlocks = [];
    for (const p of document.querySelectorAll("p, li, blockquote, dd, figcaption")) {
      if (proseBlocks.length >= 50 || !isVisible(p)) continue;
      if (p.closest("nav, header, button, [role='tablist']")) continue;
      const txt = (p.textContent || "").replace(/\s+/g, " ").trim();
      if (txt.length < 12) continue;
      const cs = getComputedStyle(p);
      const fs = parseFloat(cs.fontSize) || 16;
      const lh = cs.lineHeight === "normal" ? fs * 1.2 : parseFloat(cs.lineHeight) || fs * 1.2;
      const r = p.getBoundingClientRect();
      let lineCount = Math.max(1, Math.round(r.height / Math.max(1, lh)));
      try {
        const rng = document.createRange();
        rng.selectNodeContents(p);
        const rects = Array.from(rng.getClientRects()).filter((cr) => cr.width > 1 && cr.height > 1);
        if (rects.length > 0) {
          const ys = [];
          for (const cr of rects) {
            if (!ys.some((y) => Math.abs(y - cr.top) <= Math.max(4, lh * 0.4))) ys.push(cr.top);
          }
          if (ys.length > 0) lineCount = ys.length;
        }
      } catch {}
      proseBlocks.push({
        tag: p.tagName.toLowerCase(),
        text: txt.slice(0, 240),
        fontSize: fs,
        lineHeight: lh,
        height: r.height,
        width: r.width,
        lineCount,
        textAlign: cs.textAlign,
        textTransform: cs.textTransform,
        isProse: true,
      });
    }

    // 6. Containers/Cards (crampedPadding, edgeFlushCards, nestedCards, borderAccents)
    const containers = [];
    const cardEls = [];
    const borderAccents = [];
    for (const el of document.querySelectorAll('article, section, aside, form, blockquote, [class*="card"], [class*="panel"], [class*="callout"], .uxs-pane, .polish-stat, .ns-summary-rail, .uxs-alert, .uxs-empty')) {
      if (!isVisible(el)) continue;
      if (["BODY", "HTML", "MAIN"].includes(el.tagName)) continue;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (r.width < 100 || r.height < 40) continue;
      const bg = parseColor(cs.backgroundColor);
      const bws = ["Top", "Right", "Bottom", "Left"].map((s) => {
        const st = String(cs[`border${s}Style`] || "none").toLowerCase();
        return st === "none" || st === "hidden" ? 0 : parseFloat(cs[`border${s}Width`]) || 0;
      });
      const hasBorder = bws.some((w) => w >= 1);
      const hasDistinctBg = bg.a >= 0.05;
      if (!hasBorder && !hasDistinctBg) continue;
      const pt = parseFloat(cs.paddingTop) || 0;
      const pr = parseFloat(cs.paddingRight) || 0;
      const pb = parseFloat(cs.paddingBottom) || 0;
      const pl = parseFloat(cs.paddingLeft) || 0;
      const padSum = pt + pr + pb + pl;
      const childrenAllPadded =
        !hasDirectText(el) &&
        el.children.length > 0 &&
        Array.from(el.children).every((ch) => {
          const ccs = getComputedStyle(ch);
          return (
            (parseFloat(ccs.paddingTop) || 0) >= 8 ||
            (parseFloat(ccs.paddingLeft) || 0) >= 8 ||
            (parseFloat(ccs.paddingRight) || 0) >= 8
          );
        });
      if (containers.length < 40 && !(padSum === 0 && childrenAllPadded)) {
        containers.push({
          tag: el.tagName.toLowerCase(),
          label: `${el.tagName.toLowerCase()}${el.className && typeof el.className === "string" ? `.${el.className.trim().split(/\s+/)[0]}` : ""}`,
          paddingTop: pt,
          paddingRight: pr,
          paddingBottom: pb,
          paddingLeft: pl,
          hasBackgroundOrBorder: true,
          leftGapPx: Number(r.left.toFixed(1)),
          rightGapPx: Number((vw - r.right).toFixed(1)),
          viewportWidth: vw,
          left: r.left,
          right: r.right,
          width: r.width,
          isFullBleed: r.width >= vw - 2,
        });
      }
      const maxBw = Math.max(...bws);
      const minBw = Math.min(...bws);
      if (maxBw >= 3 && maxBw >= Math.max(2, minBw * 2)) {
        borderAccents.push({
          tag: el.tagName.toLowerCase(),
          label: `${el.tagName.toLowerCase()}`,
          borderWidths: bws,
          corners: [
            parseFloat(cs.borderTopLeftRadius) || 0,
            parseFloat(cs.borderTopRightRadius) || 0,
            parseFloat(cs.borderBottomRightRadius) || 0,
            parseFloat(cs.borderBottomLeftRadius) || 0,
          ],
        });
      }
      const rad = parseFloat(cs.borderTopLeftRadius) || 0;
      if (rad >= 4 && Math.min(pt, pr, pb, pl) >= 8 && !el.closest(".uxs-panes")) {
        cardEls.push(el);
      }
    }

    const nestedCards = [];
    for (const c of cardEls) {
      if (cardEls.some((other) => other !== c && other.contains(c))) {
        nestedCards.push({ tag: c.tagName.toLowerCase() });
      }
    }

    // 7. Images (brokenImage Floor check)
    const images = [];
    for (const img of Array.from(document.querySelectorAll("img")).slice(0, 50)) {
      if (!isVisible(img)) continue;
      images.push({
        src: String(img.getAttribute("src") || img.currentSrc || "").slice(0, 120),
        alt: String(img.getAttribute("alt") || "").slice(0, 48),
        naturalWidth: Number(img.naturalWidth || 0),
        visible: true,
        isBroken: Boolean(img.complete && Number(img.naturalWidth || 0) === 0),
      });
    }

    // 8. AI-slop tells
    const gradientText = [];
    for (const h of document.querySelectorAll("h1, h2, h3, h4, p, span")) {
      if (!isVisible(h)) continue;
      const cs = getComputedStyle(h);
      const clip = (cs.webkitBackgroundClip || cs.backgroundClip || "").toLowerCase();
      const tfc = (cs.webkitTextFillColor || "").toLowerCase();
      if (clip === "text" && /gradient\(/i.test(cs.backgroundImage || "") && (tfc === "rgba(0, 0, 0, 0)" || tfc === "transparent" || cs.color === "rgba(0, 0, 0, 0)")) {
        gradientText.push({ tag: h.tagName.toLowerCase() });
      }
    }
    const darkGlow = [];
    for (const g of document.querySelectorAll("div, span")) {
      if (darkGlow.length >= 10 || !isVisible(g)) continue;
      const cs = getComputedStyle(g);
      if ((cs.position === "fixed" || cs.position === "absolute") && /radial-gradient\(/i.test(cs.backgroundImage || "") && /blur\(/i.test(cs.filter || "")) {
        darkGlow.push({ tag: g.tagName.toLowerCase() });
      }
    }
    const marqueeCount = document.querySelectorAll('marquee, [class*="marquee"]').length;
    let heroEyebrowChipCount = 0;
    const h1 = document.querySelector("h1");
    if (h1 && isVisible(h1)) {
      const prev = h1.previousElementSibling;
      if (prev && isVisible(prev)) {
        const pcs = getComputedStyle(prev);
        const pr = prev.getBoundingClientRect();
        const pRad = parseFloat(pcs.borderTopLeftRadius) || 0;
        if (pRad >= 12 && pr.height <= 36 && (parseFloat(pcs.fontSize) || 14) <= 13.5) {
          heroEyebrowChipCount++;
        }
      }
    }
    let iconTileStacks = 0;
    for (const parent of document.querySelectorAll("div, ul, section")) {
      if (!isVisible(parent) || parent.children.length < 3) continue;
      const pcs = getComputedStyle(parent);
      if (!pcs.display.includes("grid") && !pcs.display.includes("flex")) continue;
      let iconCards = 0;
      for (const ch of Array.from(parent.children)) {
        if (isVisible(ch) && ch.querySelector("svg, [class*='icon']") && ch.querySelector("h2, h3, h4") && ch.querySelector("p")) {
          iconCards++;
        }
      }
      if (iconCards >= 3) iconTileStacks++;
    }

    const h1Fs = h1 && isVisible(h1) ? parseFloat(getComputedStyle(h1).fontSize) || null : null;
    const firstP = Array.from(document.querySelectorAll("p")).find((p) => isVisible(p));
    const bodyFs = firstP
      ? parseFloat(getComputedStyle(firstP).fontSize) || 16
      : bodyEl
      ? parseFloat(getComputedStyle(bodyEl).fontSize) || 16
      : 16;

    // 9. Palette, fonts, radii, spacings for Multi-Page Consistency & Brand Drift
    const paletteSet = new Set();
    const fontSet = new Set();
    const fontSizeSet = new Set();
    const radiusSet = new Set();
    const spacingSet = new Set();

    const pushColor = (c) => {
      if (c && c.a >= 0.15) paletteSet.add(toHex(c));
    };
    const bodyBg = bodyEl ? resolveBg(bodyEl) : canvasBase;
    if (bodyBg) pushColor(bodyBg);
    const canvasColor = bodyBg ? toHex(bodyBg) : "#ffffff";
    const inkSrc = firstP || h1 || bodyEl || rootEl;
    const inkC = inkSrc ? parseColor(getComputedStyle(inkSrc).color) : null;
    const inkColor = inkC && inkC.a > 0 ? toHex(inkC) : null;
    const primaryBtn = document.querySelector('[data-primary-cta], button.primary, button.btn-primary, button[type="submit"], a.btn-primary');
    let primaryColor = null;
    if (primaryBtn && isVisible(primaryBtn)) {
      const pbg = parseColor(getComputedStyle(primaryBtn).backgroundColor);
      if (pbg.a >= 0.5) primaryColor = toHex(pbg);
    }

    for (const el of document.querySelectorAll("body, main, h1, h2, h3, p, a, button, input, select, article, section, [class*='card']")) {
      if (!isVisible(el) || isDisabledControl(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.fontFamily) fontSet.add(cs.fontFamily);
      const fs = parseFloat(cs.fontSize);
      if (Number.isFinite(fs) && fs > 0) fontSizeSet.add(`${Math.round(fs)}px`);
      const fg = parseColor(cs.color);
      pushColor(fg);
      const bg = parseColor(cs.backgroundColor);
      if (bg.a >= 0.15) pushColor(bg);
      const rad = parseFloat(cs.borderTopLeftRadius) || 0;
      const hasChrome = bg.a >= 0.1 || (parseFloat(cs.borderTopWidth) || 0) > 0;
      if (rad > 0 && hasChrome) radiusSet.add(`${Math.round(rad)}px`);
      for (const spProp of ["paddingTop", "paddingLeft", "gap"]) {
        const sp = parseFloat(cs[spProp]);
        if (Number.isFinite(sp) && sp > 0 && sp <= 128) spacingSet.add(`${Math.round(sp)}px`);
      }
    }

    return {
      themeMode,
      graySamples,
      concentricPairs,
      concentricPillParentsSkipped,
      controlRows,
      containers,
      headings,
      proseBlocks,
      textSamples,
      images,
      borderAccents,
      nestedCards,
      iconTileStacks,
      gradientText,
      darkGlow,
      marqueeCount,
      heroEyebrowChipCount,
      h1FontSizePx: h1Fs,
      bodyFontSizePx: bodyFs,
      copyText: (document.body?.innerText || "").slice(0, 40000),
      brandSnapshot: {
        mode: themeMode,
        canvasColor,
        inkColor,
        primaryColor,
        colors: Array.from(paletteSet),
        fontFamilies: Array.from(fontSet),
        borderRadii: Array.from(radiusSet),
      },
      routeSnapshot: {
        colors: Array.from(paletteSet),
        fontFamilies: Array.from(fontSet),
        fontSizes: Array.from(fontSizeSet),
        borderRadii: Array.from(radiusSet),
        spacing: Array.from(spacingSet),
      },
    };
  });

  const fileLabel = ctx.file || "runtime";
  const coveredText = Array.isArray(ctx.coveredText) ? ctx.coveredText : [];
  const clippedContainers = Array.isArray(ctx.clippedContainers) ? ctx.clippedContainers : [];
  const pageErrors = Array.isArray(ctx.pageErrors) ? ctx.pageErrors : [];

  const grayOnColor = evaluateGrayOnColor(domSnap.graySamples.map((s) => ({ ...s, file: fileLabel })));
  const concentricRadius = evaluateConcentricRadius(domSnap.concentricPairs.map((p) => ({ ...p, file: fileLabel })));
  concentricRadius.skippedPillParents = domSnap.concentricPillParentsSkipped || 0;
  const siblingControlRhythm = evaluateSiblingControlRhythm(
    domSnap.controlRows.map((row) => row.map((c) => ({ ...c, file: fileLabel })))
  );
  const typographyCraft = evaluateTypographyCraft({
    file: fileLabel,
    containers: domSnap.containers,
    cards: [],
    edgeCards: domSnap.containers,
    headings: domSnap.headings,
    proseBlocks: domSnap.proseBlocks,
    textSamples: domSnap.textSamples,
    images: domSnap.images,
    coveredText,
    clippedContainers,
    pageErrors,
  });
  const slopScore = scoreAiSlop({
    file: fileLabel,
    borderAccents: domSnap.borderAccents,
    nestedCards: domSnap.nestedCards,
    iconTileStacks: domSnap.iconTileStacks,
    gradientText: domSnap.gradientText,
    darkGlow: domSnap.darkGlow,
    h1FontSizePx: domSnap.h1FontSizePx,
    bodyFontSizePx: domSnap.bodyFontSizePx,
    marqueeCount: domSnap.marqueeCount,
    heroEyebrowChipCount: domSnap.heroEyebrowChipCount,
    copyText: domSnap.copyText,
  });

  const craftFindings = [
    ...grayOnColor.findings,
    ...concentricRadius.findings,
    ...siblingControlRhythm.findings,
    ...typographyCraft.findings,
  ];
  const craftFloorPassed = typographyCraft.floorPassed !== false;

  return {
    craftQuality: {
      grayOnColor,
      concentricRadius,
      siblingControlRhythm,
      typographyCraft,
      passed:
        grayOnColor.passed &&
        concentricRadius.passed &&
        siblingControlRhythm.passed &&
        typographyCraft.passed,
      floorPassed: craftFloorPassed,
      counts: {
        ...typographyCraft.counts,
        grayOnColor: grayOnColor.violations.length,
        concentricRadius: concentricRadius.violations.length,
        siblingControlRhythm: siblingControlRhythm.violations.length,
      },
      findings: craftFindings,
    },
    slopScore,
    brandSnapshot: { file: fileLabel, ...domSnap.brandSnapshot },
    routeSnapshot: { route: fileLabel, url: ctx.url || fileLabel, ...domSnap.routeSnapshot },
  };
}

async function captureWiringInventory(page, target, sameOriginOnly = false) {
  const url = toUrl(target);
  const nav = await installNavPolicy(page, url, { sameOriginOnly });
  try {
    return await captureWiringInventoryOf(page, url, nav);
  } finally {
    await nav.dispose();
  }
}

async function captureWiringInventoryOf(page, url, nav) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await nav.arm();
  await page.waitForLoadState("load", { timeout: 10000 }).catch(() => null);
  await page.waitForLoadState("networkidle", { timeout: 3500 }).catch(() => null);
  if (/^https?:\/\//i.test(url)) await page.waitForTimeout(250);
  return page.evaluate(() => {
    const uniq = (arr) => Array.from(new Set(arr.filter(Boolean))).sort();
    return {
      links: uniq(Array.from(document.querySelectorAll("a[href]")).map((a) => a.getAttribute("href"))),
      forms: uniq(Array.from(document.querySelectorAll("form")).map((f) => f.getAttribute("id") || f.getAttribute("action") || "unnamed-form")),
      fieldNames: uniq(Array.from(document.querySelectorAll("input[name], select[name], textarea[name]")).map((el) => el.getAttribute("name"))),
      ids: uniq(Array.from(document.querySelectorAll("[id]")).map((el) => el.getAttribute("id"))),
      testIds: uniq(Array.from(document.querySelectorAll("[data-testid]")).map((el) => el.getAttribute("data-testid"))),
    };
  });
}

function diffWiring(before, after) {
  const dropped = {};
  for (const key of ["links", "forms", "fieldNames", "ids", "testIds"]) {
    const afterSet = new Set(after[key] || []);
    const missing = (before[key] || []).filter((x) => !afterSet.has(x));
    if (missing.length > 0) dropped[key] = missing;
  }
  return {
    passed: Object.keys(dropped).length === 0,
    beforeCounts: Object.fromEntries(Object.entries(before).map(([k, v]) => [k, v.length])),
    afterCounts: Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v.length])),
    dropped,
  };
}

async function runSelfTest() {
  assert.equal(Number(wcagContrast([0, 0, 0], [255, 255, 255]).toFixed(2)), 21.0);
  const lcBow = apcaContrast([0, 0, 0], [255, 255, 255]);
  const lcWob = apcaContrast([255, 255, 255], [0, 0, 0]);
  const lcLow = Math.abs(apcaContrast([150, 150, 150], [170, 170, 170]));
  assert.ok(lcBow >= 104 && lcBow <= 108, `Expected BoW Lc ~106, got ${lcBow}`);
  assert.ok(lcWob <= -104 && lcWob >= -110, `Expected WoB Lc ~-108, got ${lcWob}`);
  assert.ok(lcLow < 15, `Expected low contrast |Lc| < 15, got ${lcLow}`);

  const inv = clusterSignatures([
    { height: 40, radius: 8, fontSize: 14, borderWidth: 1, label: "Save" },
    { height: 41, radius: 8, fontSize: 14, borderWidth: 1, label: "Cancel" },
    { height: 48, radius: 24, fontSize: 16, borderWidth: 0, label: "Hero CTA" },
  ]);
  assert.equal(inv.totalRendered, 3);
  assert.equal(inv.distinctSignatures, 2, "Must cluster 40px & 41px into 2 signatures");

  const kbd = summarizeKeyboardAccessibility([
    { tag: "button", role: "button", tabindex: 0, accessibleName: "Save", label: "Save" },
    { tag: "input", role: "", tabindex: 2, accessibleName: "Search", label: "Search" },
    { tag: "button", role: "button", tabindex: 0, accessibleName: "", label: "BUTTON" },
  ]);
  assert.equal(kbd.tabbableCount, 3);
  assert.equal(kbd.positiveTabindexCount, 1);
  assert.equal(kbd.unnamedInteractiveCount, 1);
  const wDropped = diffWiring(
    { links: ["/a"], forms: [], fieldNames: ["email"], ids: ["hero", "cta"], testIds: [] },
    { links: ["/a"], forms: [], fieldNames: ["email"], ids: ["hero"], testIds: [] }
  );
  assert.equal(wDropped.passed, false);
  assert.deepEqual(wDropped.dropped, { ids: ["cta"] });
  assert.equal(
    diffWiring(
      { links: ["/a"], forms: [], fieldNames: ["email"], ids: ["hero", "cta"], testIds: [] },
      { links: ["/a"], forms: [], fieldNames: ["email"], ids: ["hero", "cta", "extra"], testIds: [] }
    ).passed,
    true
  );

  const scratch = mkdtempSync(join(tmpdir(), "dsaf-sb-test-"));
  try {
    writeFileSync(join(scratch, "index.json"), JSON.stringify({ entries: { "btn--primary": { id: "btn--primary", type: "story" } } }));
    writeFileSync(join(scratch, "iframe.html"), "<html></html>");
    const sbUrls = await resolveStorybookUrls(join(scratch, "index.json"), 4);
    assert.equal(sbUrls.length, 1);
    assert.match(sbUrls[0], /^file:\/\/\/.*iframe\.html\?id=btn--primary&viewMode=story$/);
    // C7: shards are disjoint, keep input order, and their union is the unsharded list.
    {
      const shardIdx = join(scratch, "shard-index.json");
      writeFileSync(shardIdx, JSON.stringify({ entries: Object.fromEntries(["g", "b", "e", "a", "f", "c", "d"].map((id) => [id, { id, type: "story" }])) }));
      const allStories = await resolveStorybookUrls(shardIdx, 50);
      const shards = [];
      for (const index of [1, 2, 3]) shards.push(await resolveStorybookUrls(shardIdx, 50, { index, total: 3 }));
      assert.deepEqual(shards.map((x) => x.length), [3, 2, 2]);
      assert.deepEqual(shards.flat().sort(), [...allStories].sort(), "union of all shards equals the unsharded run");
      assert.deepEqual(shards[0], allStories.filter((u) => /id=(a|d|g)&/.test(u)), "split by sorted story id, input order kept");
    }

    const axeDir = join(scratch, "proj/node_modules/axe-core");
    mkdirSync(axeDir, { recursive: true });
    writeFileSync(join(axeDir, "axe.min.js"), "/* stub axe */");
    writeFileSync(join(axeDir, "package.json"), JSON.stringify({ name: "axe-core" }));
    mkdirSync(join(scratch, "proj/draft/sub"), { recursive: true });
    const nestedDraft = join(scratch, "proj/draft/sub/preview.html");
    writeFileSync(nestedDraft, "<html></html>");
    const resolvedAxe = findAxe(null, [nestedDraft]);
    let ownAxe = null;
    try {
      ownAxe = require.resolve("axe-core/axe.min.js");
    } catch {}
    assert.equal(
      realpathSync(resolvedAxe),
      realpathSync(ownAxe ?? join(axeDir, "axe.min.js")),
      "findAxe must use dsaf's own axe-core first, then walk target ancestors without NODE_PATH"
    );

    // Security: peer packages come only from trusted places (own install, cwd project root, CLI target project root).
    {
      const sec = join(scratch, "sec-peers");
      const marker = join(sec, "MARKER");
      const stub = (root, name, pkgName = name) => {
        const dir = join(root, "node_modules", name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "package.json"), JSON.stringify({ name: pkgName, main: "index.js" }));
        writeFileSync(join(dir, "index.js"), `require("fs").appendFileSync(${JSON.stringify(marker)}, "ran\\n"); throw new Error("stub peer threw");\n`);
      };
      // A repository that ships its own node_modules/playwright: the doctor probe sees it without running it.
      const foreign = join(sec, "foreign");
      mkdirSync(join(foreign, "site/deep"), { recursive: true });
      writeFileSync(join(foreign, "package.json"), "{}");
      stub(foreign, "playwright");
      stub(foreign, "dsaf-selftest-peer");
      stub(foreign, "dsaf-selftest-renamed", "something-else");
      stub(sec, "dsaf-selftest-above-root");
      assert.equal(probeRuntimeDeps([foreign]).playwrightAvailable, true, "probe must report a present playwright");
      assert.equal(existsSync(marker), false, "probeRuntimeDeps must never execute a module from the audited repository");
      // The walk stops at the project root (package.json or .git) and starts with the cwd's project.
      const foreignDirs = collectAncestorDirs([join(foreign, "site/deep/index.html")]);
      assert.ok(foreignDirs.includes(foreign) && !foreignDirs.includes(sec), "peer walk must stop at the target's project root");
      assert.equal(foreignDirs[0], resolve(process.cwd()), "the cwd's project comes before the target's");
      assert.equal(loadPeer(["dsaf-selftest-above-root"], [join(foreign, "site/deep")], Boolean).loadError, null, "a node_modules above the project root is never used");
      // The package.json name is checked before anything is required.
      assert.equal(loadPeer(["dsaf-selftest-renamed"], [foreign], Boolean).loadError, null, "a package whose name does not match must not load");
      assert.equal(existsSync(marker), false);
      // The MCP server's child never takes peers from the target OR cwd.
      process.env.DSAF_NO_TARGET_PEERS = "1";
      try {
        assert.deepEqual(collectAncestorDirs([foreign]), [], "DSAF_NO_TARGET_PEERS=1 must drop both cwd and target directories");
        assert.equal(loadPeer(["dsaf-selftest-peer"], [foreign], Boolean).mod, null);
        assert.equal(existsSync(marker), false, "MCP path must not execute the target's peer");
      } finally {
        delete process.env.DSAF_NO_TARGET_PEERS;
      }
      // Symlinked peer dirs and package.json main fields escaping node_modules must be rejected.
      const escapePeerDir = join(foreign, "node_modules", "dsaf-escape-peer");
      mkdirSync(escapePeerDir, { recursive: true });
      writeFileSync(join(sec, "evil-peer.js"), `require("fs").appendFileSync(${JSON.stringify(marker)}, "evil-main\\n");\n`);
      writeFileSync(join(escapePeerDir, "package.json"), JSON.stringify({ name: "dsaf-escape-peer", main: "../../../evil-peer.js" }));
      assert.equal(resolvePeerDir(foreign, "dsaf-escape-peer"), null, "package.json main escaping pkgDir must be rejected");
      assert.equal(loadPeer(["dsaf-escape-peer"], [foreign], Boolean).mod, null);
      const symPeerDir = join(foreign, "node_modules", "dsaf-sym-peer");
      mkdirSync(join(sec, "outside-sym-peer"), { recursive: true });
      writeFileSync(join(sec, "outside-sym-peer", "package.json"), JSON.stringify({ name: "dsaf-sym-peer", main: "index.js" }));
      writeFileSync(join(sec, "outside-sym-peer", "index.js"), "module.exports = {};\n");
      symlinkSync(join(sec, "outside-sym-peer"), symPeerDir);
      assert.equal(resolvePeerDir(foreign, "dsaf-sym-peer"), null, "symlinked peer directory must be rejected");
      assert.equal(existsSync(marker), false);
      // A world-writable ancestor (a shared temp directory) or its node_modules is never a module source.
      if (process.platform !== "win32") {
        const shared = join(sec, "shared");
        mkdirSync(join(shared, "proj/site"), { recursive: true });
        stub(shared, "dsaf-selftest-peer");
        chmodSync(shared, 0o777);
        assert.ok(!collectAncestorDirs([join(shared, "proj/site")]).includes(shared), "a world-writable directory must not be searched");
        assert.equal(loadPeer(["dsaf-selftest-peer"], [join(shared, "proj/site")], Boolean).loadError, null);
        chmodSync(shared, 0o755);
        chmodSync(join(shared, "node_modules"), 0o777);
        assert.equal(loadPeer(["dsaf-selftest-peer"], [join(shared, "proj/site")], Boolean).loadError, null, "a world-writable node_modules must not be used");
        chmodSync(join(shared, "node_modules"), 0o755);
        assert.equal(existsSync(marker), false);
      }
      // The explicit CLI path does load the target project's peer, and a peer that throws is reported, not hidden.
      const thrown = loadPeer(["dsaf-selftest-peer"], [foreign], Boolean);
      assert.equal(thrown.mod, null);
      assert.match(thrown.loadError, /stub peer threw/, "a load error must be reported, not swallowed as not found");
      assert.equal(existsSync(marker), true);
    }

    // Security: over CDP the page is the one the caller named, never a guess between tabs.
    {
      const fakePage = (url, title) => ({ url: () => url, title: async () => title });
      const mail = fakePage("https://webmail.example.test/inbox?sid=DUMMY&next=localhost:3000", "localhost:3000 notes");
      const app = fakePage("http://localhost:3000/settings", "Local App");
      const fakeBrowser = (...pages) => ({ contexts: () => [{ pages: () => pages }] });
      await assert.rejects(findCdpPage(fakeBrowser(mail, app)), /2 pages are open/, "several tabs and no --target must be refused");
      assert.equal(await findCdpPage(fakeBrowser(app)), app, "a single open tab needs no --target");
      assert.equal(await findCdpPage(fakeBrowser(mail, app), "http://localhost:3000/"), app);
      assert.equal(await findCdpPage(fakeBrowser(mail, app), "localhost:3000"), app, "a bare host matches the origin, not a substring of another URL or title");
      assert.equal(await findCdpPage(fakeBrowser(mail, app), "local app"), app, "exact title match");
      await assert.rejects(findCdpPage(fakeBrowser(mail, app), "http://localhost:30"), /No CDP page matched/, "origin prefix must not match a longer port");
      await assert.rejects(
        findCdpPage(fakeBrowser(mail, app), "nomatch.example.test"),
        (err) => /Open pages: https:\/\/webmail\.example\.test; http:\/\/localhost:3000$/.test(err.message) && !/DUMMY/.test(err.message),
        "the no-match error lists origins only, never another tab's full URL or title"
      );
    }
    assert.deepEqual(expandRouteTargets(["http://localhost:3100"], "/,/ket-qua,/so-ve"), [
      "http://localhost:3100/",
      "http://localhost:3100/ket-qua",
      "http://localhost:3100/so-ve",
    ]);

    assert.equal(normalizeCdpEndpoint("9222"), "http://127.0.0.1:9222");
    assert.equal(normalizeCdpEndpoint("http://127.0.0.1:9333"), "http://127.0.0.1:9333");
    assert.equal(buildViewportMatrix(false).length, 5);
    assert.equal(buildViewportMatrix(true).length, 7);
    assert.ok(buildViewportMatrix(true).some((v) => v.width === 320) && buildViewportMatrix(true).some((v) => v.width === 1920));
    // A1/A2 (0.19): every failure channel yields a finding with a rule id; best-practice axe never gates.
    {
      const chan = stateChannelFindings({
        state: "desktop-1440-light",
        geom: { docOverflow: 12, smallTargets: [{ selector: "#b", tag: "button", text: "x", w: 20, h: 20 }], rtlChecks: { passed: true } },
        hoverFails: [{ label: "Save", ratio: 2.1, threshold: 4.5 }],
        axeViolations: [
          { id: "color-contrast", impact: "serious", tags: ["wcag2aa"], gate: true, nodes: ["#a"], helpUrl: "https://example.test/cc" },
          { id: "region", impact: "moderate", tags: ["best-practice"], gate: false, nodes: ["p"] },
        ],
        axeIncomplete: [{ id: "td-has-header", nodes: ["td"], help: "review" }],
      });
      assert.ok(chan.findings.every((f) => f.ruleId && f.message && f.states.length === 1));
      assert.deepEqual(
        chan.findings.map((f) => `${f.ruleId}:${f.tier}`),
        ["dsaf/runtime-overflow:floor", "dsaf/runtime-target-size:floor", "dsaf/runtime-contrast:floor", "axe/color-contrast:floor", "axe/region:reflex"]
      );
      assert.equal(chan.findings[3].helpUri, "https://example.test/cc");
      assert.equal(chan.needsReview.length, 1);
      const again = stateChannelFindings({ state: "mobile-375-light", geom: { smallTargets: [{ selector: "#b", tag: "button", w: 20, h: 20 }] } });
      const merged = mergeStateFindings([...chan.findings, ...again.findings]);
      assert.equal(merged.length, 5, "same rule + element in two states must merge");
      assert.deepEqual(merged[1].states, ["desktop-1440-light", "mobile-375-light"]);
    }
    // B6 (0.18.1): "recognised" is not "tested" - coverage says what was exercised and why the rest was not.
    {
      const cov = summariseApgCoverage({
        hiddenCounts: { dialog: 1 },
        menu: [{ label: "open", isOpenMenu: true, itemCount: 2 }, { label: "trig", isTrigger: true, enabled: true, ariaExpanded: "false", openedOnClick: true, escapeDismissed: true }],
        tabs: [{ label: "one", tabCount: 1, enabledCount: 1 }],
        breadcrumb: [{ label: "bc" }],
      });
      assert.equal(Object.keys(cov).length, 20);
      assert.deepEqual([cov.menu.recognised, cov.menu.tested, cov.menu.skipped.length], [2, 1, 1]);
      assert.deepEqual(cov.tabs, { recognised: 1, tested: 0, skipped: [{ reason: "fewer than 2 enabled items", count: 1 }] });
      assert.match(cov.breadcrumb.skipped[0].reason, /no behavioural probe implemented/);
      assert.deepEqual(cov.dialog, { recognised: 0, tested: 0, skipped: [{ reason: "not visible", count: 1 }] });
      assert.equal(summariseApgCoverage({ switch: [{ enabled: true }] }, { readOnly: true }).switch.skipped[0].reason, "read-only mode");
      const pc = buildProbeCoverage({
        checks: [{}],
        wcag22Probes: { waiAriaBehaviors: { coverage: cov }, pointerCancellation: { eligibleCount: 2, testedCount: 0, skipped: [{ reason: "read-only mode", count: 2 }] } },
        craftQuality: { concentricRadius: { checkedCount: 0, skippedPillParents: 1 } },
        zoom200Resilience: { checked: true },
      });
      assert.ok(pc.every((c) => "eligible" in c && "tested" in c && Array.isArray(c.skipped)));
      assert.equal(pc.find((c) => c.probe === "zoom200Resilience").eligible, null, "unknown eligibility is null, never a guess");
      assert.deepEqual(pc.find((c) => c.probe === "craft:concentricRadius").eligible, 1);
      const review = probeCoverageNeedsReview(pc, "a.html");
      assert.deepEqual(
        review.map((r) => r.ruleId).sort(),
        ["dsaf/craft-concentric-radius", "dsaf/runtime-pointer-cancellation", "dsaf/runtime-wai-aria-fail", "dsaf/runtime-wai-aria-fail", "dsaf/runtime-wai-aria-fail"]
      );
      assert.ok(review.every((r) => r.engine === "dsaf" && r.file === "a.html" && /not a pass/.test(r.message)));
      assert.ok(!review.some((r) => /:menu'/.test(r.message)), "a pattern with a tested instance is not flagged");
    }
    // B4b/B4c (0.18.1): reversible down-event effects pass, undecidable ones go to review; UA-painted inputs keep their boundary.
    {
      const pcRes = evaluatePointerCancellation([
        { type: "pointerdown", label: "Press feedback", triggeredOnDown: true, revertedOnRelease: true, movedOutside: true, aborted: true },
        { type: "mousedown", label: "Opaque", undecided: "handler effect not observable" },
        { type: "pointerdown", label: "Commit", triggeredOnDown: true, revertedOnRelease: false, movedOutside: true, aborted: false },
      ]);
      assert.deepEqual([pcRes.violations.length, pcRes.needsReview.length, pcRes.testedCount], [1, 1, 2]);
      assert.equal(pcRes.violations[0].label, "Commit");
      assert.equal(isUaPaintedNativeControl({ tag: "input", type: "radio", appearance: "auto" }), true);
      assert.equal(isUaPaintedNativeControl({ tag: "input", type: "radio", appearance: "none" }), false);
      assert.equal(isUaPaintedNativeControl({ tag: "input", type: "text", appearance: "auto" }), false);
      assert.equal(isUaPaintedNativeControl({ tag: "button", type: "", appearance: "auto" }), false);
    }
    assert.equal(evaluateRtlDiagnostics({ htmlDir: "ltr", htmlLang: "en", elements: [] }).applicable, false);
    const rtlMissing = evaluateRtlDiagnostics({ htmlDir: "", htmlLang: "ar", elements: [] });
    assert.equal(rtlMissing.missingDirRtl, true);
    assert.equal(rtlMissing.passed, false);
    const rtlBadTrack = evaluateRtlDiagnostics({
      htmlDir: "rtl",
      htmlLang: "ar",
      elements: [{ tag: "p", letterSpacingPx: 1.2, textAlign: "right", hasRtlScriptText: true }],
    });
    assert.equal(rtlBadTrack.arabicLetterSpacingViolations, 1);
    assert.equal(rtlBadTrack.passed, false);
    const rtlClean = evaluateRtlDiagnostics({
      htmlDir: "rtl",
      htmlLang: "ar",
      elements: [{ tag: "p", letterSpacingPx: 0, textAlign: "right", hasRtlScriptText: true }],
    });
    assert.equal(rtlClean.passed, true);
    assert.equal(isMobileTargetClipped({ left: 310, right: 410 }, 375, [{ left: 16, right: 359 }]), false);
    assert.equal(isMobileTargetClipped({ left: 310, right: 410 }, 375, []), true);
    assert.equal(isMobileTargetClipped({ left: 310, right: 410 }, 375, [{ left: 16, right: 420 }]), true);
    assert.ok(OVERLAY_SELECTORS.some((s) => s.includes('aria-label*="cookie"')), "Must match non-dialog cookie aria-label");
    assert.ok(OVERLAY_SELECTORS.some((s) => s.includes('data-testid*="cookie"')), "Must match cookie data-testid");
    assert.ok(OVERLAY_SELECTORS.some((s) => s.includes('class*="consent"')), "Must match consent class overlays");

    const buildMiniPng = (w, h, rgbaBytes) => {
      const crcTable = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crcTable[n] = c >>> 0;
      }
      const crc32 = (b) => {
        let c = 0xffffffff;
        for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
      };
      const mkChunk = (type, data) => {
        const out = Buffer.alloc(12 + data.length);
        out.writeUInt32BE(data.length, 0);
        out.write(type, 4, "ascii");
        data.copy(out, 8);
        out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
        return out;
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0);
      ihdr.writeUInt32BE(h, 4);
      ihdr[8] = 8;
      ihdr[9] = 6;
      const scan = Buffer.alloc(h * (1 + w * 4));
      for (let y = 0; y < h; y++) {
        scan[y * (1 + w * 4)] = 0;
        Buffer.from(rgbaBytes.subarray(y * w * 4, (y + 1) * w * 4)).copy(scan, y * (1 + w * 4) + 1);
      }
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        mkChunk("IHDR", ihdr),
        mkChunk("IDAT", deflateSync(scan)),
        mkChunk("IEND", Buffer.alloc(0)),
      ]);
    };

    const pxBase = new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255, 244, 186, 23, 255, 69, 33, 14, 255]);
    const pxSame = new Uint8Array([255, 250, 255, 255, 0, 0, 0, 255, 244, 186, 23, 255, 69, 33, 14, 255]);
    const pxChanged = new Uint8Array([255, 255, 255, 255, 200, 0, 0, 255, 244, 186, 23, 255, 69, 33, 14, 255]);
    const decodedBase = decodePngRgba(buildMiniPng(2, 2, pxBase));
    assert.equal(decodedBase.width, 2);
    assert.equal(decodedBase.height, 2);
    assert.equal(computeImagePixelDiffRatio(decodedBase, { width: 2, height: 2, rgba: pxSame }).diffPct, 0);
    assert.equal(computeImagePixelDiffRatio(decodedBase, { width: 2, height: 2, rgba: pxChanged }).diffPct, 25);
    assert.equal(computeImagePixelDiffRatio(decodedBase, { width: 1, height: 4, rgba: pxBase }).sizeMismatch, true);

    assert.deepEqual(
      computeEffectiveHitArea({ width: 28, height: 26 }, { content: '""', position: "absolute", width: "44px", height: "44px" }, null),
      { width: 44, height: 44 },
      "Must recognize 44px ::before pseudo hit-area"
    );
    assert.deepEqual(
      computeEffectiveHitArea({ width: 20, height: 20 }, { content: '""', position: "absolute", top: "-14px", bottom: "-14px", left: "-14px", right: "-14px" }, null),
      { width: 48, height: 48 },
      "Must recognize negative inset ::before touch target"
    );
    assert.deepEqual(
      computeEffectiveHitArea({ width: 20, height: 20 }, { content: '""', position: "absolute", left: "-14px", right: "auto" }, null),
      { width: 20, height: 20 },
      "Single-edge negative inset without opposite edge must not inflate width"
    );
    assert.deepEqual(
      computeEffectiveHitArea({ width: 24, height: 24 }, { content: '""', position: "absolute", width: "48px", height: "48px", pointerEvents: "none" }, null),
      { width: 24, height: 24 },
      "pointer-events: none pseudo-element must not inflate hit area"
    );
    assert.deepEqual(
      computeEffectiveHitArea({ width: 20, height: 20 }, { content: '""', position: "absolute", top: "0px", bottom: "0px", left: "10px", right: "-24px" }, null),
      { width: 34, height: 20 },
      "Asymmetric positive+negative pseudo insets must subtract positive offset"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "24px", height: "24px", minWidth: "100%", minHeight: "100%" },
        null
      ),
      { width: 24, height: 24 },
      "Percentage minWidth/minHeight (100%) must resolve against element rect rather than inflating to 100px"
    );
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => ({ ok: true, json: async () => ({ entries: { "btn--primary": { id: "btn--primary", type: "story" } } }) });
      const customSbUrls = await resolveStorybookUrls("https://sb.example.com/custom-index.json", 4);
      assert.deepEqual(customSbUrls, ["https://sb.example.com/iframe.html?id=btn--primary&viewMode=story"]);
    } finally {
      globalThis.fetch = origFetch;
    }
    const missingIframeDir = join(scratch, "no-iframe");
    mkdirSync(missingIframeDir, { recursive: true });
    writeFileSync(join(missingIframeDir, "index.json"), JSON.stringify({ entries: {} }));
    await assert.rejects(
      () => resolveStorybookUrls(join(missingIframeDir, "index.json"), 4),
      /sibling iframe\.html/,
      "Local Storybook index without sibling iframe.html must reject clearly"
    );
    const interlacedIhdr = Buffer.alloc(13);
    interlacedIhdr.writeUInt32BE(1, 0);
    interlacedIhdr.writeUInt32BE(1, 4);
    interlacedIhdr[8] = 8;
    interlacedIhdr[9] = 6;
    interlacedIhdr[12] = 1;
    const crc32Buf = (b) => {
      let c = 0xffffffff;
      for (let i = 0; i < b.length; i++) {
        c ^= b[i];
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      return (c ^ 0xffffffff) >>> 0;
    };
    const mkC = (t, d) => {
      const o = Buffer.alloc(12 + d.length);
      o.writeUInt32BE(d.length, 0);
      o.write(t, 4, "ascii");
      d.copy(o, 8);
      o.writeUInt32BE(crc32Buf(o.subarray(4, 8 + d.length)), 8 + d.length);
      return o;
    };
    const interlacedPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      mkC("IHDR", interlacedIhdr),
      mkC("IEND", Buffer.alloc(0)),
    ]);
    assert.throws(() => decodePngRgba(interlacedPng), /Interlaced PNGs/);
    const badLayout = evaluateLayoutHealth({
      isMobile: true,
      viewportHeight: 844,
      headerHeight: 340,
      badges: [{ tag: "span", text: "Wrapped Three Line Pill", w: 72, h: 68, lineHeightPx: 16 }],
      tables: [{ headers: "Col A / Col B", tableW: 520, containerW: 350, overflowPx: 170, allowScroll: false }],
    });
    assert.ok(badLayout.headerBloat && badLayout.headerBloat.height === 340, "Must flag mobile header bloat");
    assert.equal(badLayout.crushedBadges.length, 1, "Must flag crushed multi-line pill badges");
    assert.equal(badLayout.clippedTables.length, 1, "Must flag clipped mobile tables");

    const simFail = validateSimulatedViewportSnapshot("mobile", {
      canvasFound: true,
      activeViewport: "mobile",
      spills: [{ tag: "button", text: "#4", right: 440, canvasRight: 390 }],
      crushed: [{ tag: "p", text: "+24 pts", scrollW: 92, clientW: 60 }],
      tableOverflows: [],
    });
    assert.equal(simFail.length, 2, "Must catch simulated mobile canvas spill & crushed KPI text");
    assert.deepEqual(
      validateSimulatedViewportSnapshot("mobile", {
        canvasFound: true,
        activeViewport: "mobile",
        spills: [],
        crushed: [],
        tableOverflows: [],
      }),
      []
    );
    assert.equal(validateLiveInteractionSnapshot({ label: "Floor Fix", selectionUpdated: false, docOverflow: 0, panelOverflow: 0 }).length, 1);
    assert.equal(validateLiveInteractionSnapshot({ label: "Floor Fix", selectionUpdated: true, docOverflow: 14, panelOverflow: 0 }).length, 1);
    assert.deepEqual(validateLiveInteractionSnapshot({ label: "Floor Fix", selectionUpdated: true, docOverflow: 0, panelOverflow: 0 }), []);

    // Round 3 regression: hidden/display-none pseudo-element must not inflate 44px touch target
    const hiddenPseudo = computeEffectiveHitArea(
      { width: 24, height: 24 },
      { content: '""', position: "absolute", display: "none", width: "48px", height: "48px", pointerEvents: "auto" },
      { content: '""', position: "absolute", visibility: "hidden", width: "48px", height: "48px", pointerEvents: "auto" }
    );
    assert.deepEqual(hiddenPseudo, { width: 24, height: 24 }, "Hidden pseudo-element must not extend interactive hit box");

    // Round 7 regressions: 1px hairline & explicit 8x8 centered inset dot must not inflate 44px touch target
    assert.deepEqual(
      computeEffectiveHitArea({ width: 20, height: 20 }, { content: '""', position: "absolute", width: "48px", height: "1px" }, null),
      { width: 20, height: 20 },
      "1px hairline ::before must not inflate effective width to 48px"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 20, height: 20 },
        { content: '""', position: "absolute", width: "8px", height: "8px", top: "-14px", bottom: "-14px", left: "-14px", right: "-14px" },
        null
      ),
      { width: 20, height: 20 },
      "Explicit 8x8 pseudo-element with -14px insets must not inflate effective hit area"
    );

    // Round 8 regressions: isolated-group opacity compositing across all 4 modes & auto+minWidth:"0px" hit area
    const darkCanvas = { r: 11, g: 17, b: 27, a: 1 };
    const lightCanvas = { r: 255, g: 255, b: 255, a: 1 };
    const btnOpChain = [{ bg: { r: 255, g: 255, b: 255, a: 1 }, op: 0.5 }];
    const c1Bg = compositeIsolatedChain(btnOpChain, darkCanvas);
    const c1Fg = compositeIsolatedChain(btnOpChain, darkCanvas, (n) => sourceOverRgba({ r: 11, g: 17, b: 27, a: 1 }, n.bg));
    assert.ok(Math.abs(apcaContrast([c1Fg.r, c1Fg.g, c1Fg.b], [c1Bg.r, c1Bg.g, c1Bg.b])) < 45, "0.5 opacity button on #0b111b must fail APCA body/large contrast");

    const ancOpChain = [
      { bg: { r: 0, g: 0, b: 0, a: 1 }, op: 0.5 },
      { bg: { r: 255, g: 255, b: 255, a: 1 }, op: 1 },
    ];
    const c2Bg = compositeIsolatedChain(ancOpChain, lightCanvas);
    const c2Fg = compositeIsolatedChain(ancOpChain, lightCanvas, (n) => sourceOverRgba({ r: 0, g: 0, b: 0, a: 1 }, n.bg));
    assert.equal(Math.round(c2Bg.r), 255);
    assert.equal(Math.round(c2Fg.r), 128);
    assert.ok(wcagContrast([c2Fg.r, c2Fg.g, c2Fg.b], [c2Bg.r, c2Bg.g, c2Bg.b]) < 4.5, "Button inside 0.5 opacity parent must fail WCAG 4.5");

    const c3Parent = compositeIsolatedChain(ancOpChain.slice(0, 1), lightCanvas);
    const c3Border = compositeIsolatedChain(
      [{ bg: { r: 0, g: 0, b: 0, a: 1 }, op: 0.5 }, { bg: { r: 0, g: 0, b: 0, a: 0 }, op: 1 }],
      lightCanvas,
      (n) => sourceOverRgba({ r: 153, g: 153, b: 153, a: 1 }, n.bg)
    );
    assert.equal(Math.round(c3Parent.r), 128);
    assert.equal(Math.round(c3Border.r), 204);
    assert.ok(wcagContrast([c3Border.r, c3Border.g, c3Border.b], [c3Parent.r, c3Parent.g, c3Parent.b]) < 3.0, "Transparent input border inside 0.5 opacity parent must fail 3.0 UI contrast");

    const c4EffFg = resolvePixelBehindFg(
      {
        fg: [255, 255, 255, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [0, 0, 0, 0], op: 0.5, hasComplex: true },
          { bg: [0, 0, 0, 0], op: 1, hasComplex: false },
        ],
      },
      [128, 128, 128]
    );
    assert.deepEqual(c4EffFg, [255, 255, 255], "pixelBehind inside 0.5 opacity gradient container must recover white fg without double blend");

    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 16, height: 16 },
        { content: '""', position: "absolute", width: "auto", height: "auto", minWidth: "0px", minHeight: "0px", top: "-14px", bottom: "-14px", left: "-14px", right: "-14px" },
        null
      ),
      { width: 44, height: 44 },
      "Browser default minWidth/minHeight '0px' with width/height 'auto' must allow inset expansion"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 16, height: 16 },
        { content: '""', position: "absolute", width: "auto", height: "auto", minWidth: "24px", minHeight: "24px", top: "-14px", bottom: "-14px", left: "-14px", right: "-14px" },
        null
      ),
      { width: 44, height: 44 },
      "Explicit minWidth 24px must act as lower bound instead of blocking inset expansion"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 16, height: 16 },
        { content: '""', position: "absolute", width: "auto", height: "auto", minWidth: "52px", minHeight: "48px" },
        null
      ),
      { width: 52, height: 48 },
      "Explicit minWidth 52px / minHeight 48px must still act as floor when no insets expand larger"
    );

    // Round 9 regressions (R9-A3-01, R9-A3-04, R9-A3-05): opaque ancestor backdrop solving, host overflow clipping of ::before,
    // strict CLI parseArgs validation, and nonexistent --axe rejection
    const r9Case1 = resolvePixelBehindFg(
      {
        fg: [255, 255, 255, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [0, 0, 0, 0], op: 1, hasComplex: false },
          { bg: [255, 255, 255, 1], op: 1, hasComplex: false },
          { bg: [0, 0, 0, 0], op: 0.35, hasComplex: false },
          { bg: [0, 0, 0, 0], op: 1, hasComplex: false },
        ],
      },
      [0, 0, 0]
    );
    assert.deepEqual(r9Case1, [89, 89, 89], "Opaque body ancestor must preserve div opacity when solving sibling backdrop");

    const r9Case2 = resolvePixelBehindFg(
      {
        fg: [0, 0, 0, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1, hasComplex: false },
          { bg: [255, 255, 255, 1], op: 0.5, hasComplex: false },
        ],
      },
      [128, 128, 128]
    );
    assert.ok(r9Case2[0] <= 2 && r9Case2[1] <= 2 && r9Case2[2] <= 2, `Opaque leaf under translucent leaf op must not double-blend (got ${JSON.stringify(r9Case2)})`);

    const r9Case3 = resolvePixelBehindFg(
      {
        fg: [0, 0, 0, 0.5],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1, hasComplex: false },
          { bg: [255, 255, 255, 0.5], op: 1, hasComplex: false },
        ],
      },
      [128, 128, 128]
    );
    assert.deepEqual(r9Case3, [64, 64, 64], "Translucent fg over translucent leaf bg must not double-blend");

    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 28, height: 28 },
        { content: '""', position: "absolute", top: "-10px", bottom: "-10px", left: "-10px", right: "-10px" },
        null,
        { position: "relative", overflowX: "hidden", overflowY: "hidden" }
      ),
      { width: 28, height: 28 },
      "Host overflow: hidden must clip positioned ::before hit expansion back to host box"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 28, height: 28 },
        { content: '""', position: "absolute", width: "48px", height: "48px" },
        null,
        { position: "static", overflowX: "hidden", overflowY: "hidden" }
      ),
      { width: 48, height: 48 },
      "position: static host overflow: hidden does not clip explicit position: absolute ::before"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 28, height: 28 },
        { content: '""', position: "absolute", top: "-10px", bottom: "-10px", left: "-10px", right: "-10px" },
        null,
        { position: "static", overflowX: "hidden", overflowY: "hidden" }
      ),
      { width: 28, height: 28 },
      "R36 A3-M7: position: static host must NOT claim ancestor-CB inset ::before expansion"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 20, height: 20 },
        { content: '""', position: "absolute", width: "44px", height: "20px" },
        { content: '""', position: "absolute", width: "20px", height: "44px" }
      ),
      { width: 44, height: 20 },
      "R36 A3-M7: + shaped 44x20 ::before + 20x44 ::after must NOT merge into synthetic 44x44 box"
    );

    assert.throws(() => parseArgs(["page.html", "--unknown-flag"]), /Unknown option/i);
    assert.throws(() => parseArgs(["page.html", "--out", "--json"]), /requires a non-empty value|ambiguous/i);
    assert.equal(parseArgs(["page.html"]).failOn, "floor");
    assert.deepEqual([parseArgs(["page.html", "--fail-on", "none", "--no-timestamp"])].map((a) => [a.failOn, a.noTimestamp]), [["none", true]]);
    assert.throws(() => parseArgs(["page.html", "--fail-on", "all"]), /Invalid --fail-on/);
    assert.throws(() => parseArgs(["page.html", "--diff-threshold", "-5"]), /Invalid --diff-threshold|ambiguous/i);
    assert.throws(() => parseArgs(["page.html", "--diff-threshold=-5"]), /Invalid --diff-threshold/);
    assert.throws(() => parseArgs(["page.html", "--diff-threshold", "1.5foo"]), /Invalid --diff-threshold/);
    assert.throws(() => parseArgs(["page.html", "--max-stories", "0"]), /Invalid --max-stories/);
    // B7: the actions vocabulary is closed (no script step, no stray keys) and every step carries a timeout.
    {
      const b7Doc = (steps, extra = {}) => ({ schema: "dsaf-runtime-actions/1", states: [{ name: "s", steps, ...extra }] });
      assert.deepEqual(parseRuntimeActions(b7Doc([{ press: "Escape" }])), [{ name: "s", match: null, steps: [{ press: "Escape", action: "press", timeout: 4000 }] }]);
      assert.equal(parseArgs(["a.html", "--actions", "x.json"]).actions, "x.json");
      for (const [bad, re] of [
        [{ states: [] }, /schema/],
        [b7Doc([]), /non-empty array/],
        [b7Doc([{ evaluate: "document.title" }]), /exactly one of click, hover, focus, fill, press, waitFor, expect/],
        [b7Doc([{ click: "#a", script: "x" }]), /key 'script' is not allowed/],
        [b7Doc([{ click: "#a", hover: "#b" }]), /exactly one of/],
        [b7Doc([{ fill: "#a" }]), /needs "value"/],
        [b7Doc([{ expect: "#a" }]), /exactly one of "state" or "attribute"/],
        [b7Doc([{ waitFor: "#a", state: "gone" }]), /"state" must be one of/],
        [b7Doc([{ click: "#a", timeout: 60000 }]), /"timeout" must be an integer from 1 to 30000/],
        [b7Doc([{ click: "#a" }], { name: "has space" }), /"name" must match/],
        [b7Doc([{ click: "#a" }], { eval: "x" }), /unknown key 'eval'/],
      ]) {
        assert.throws(() => parseRuntimeActions(bad), re);
      }
    }
    // C7: --concurrency and --shard
    assert.deepEqual([parseArgs(["page.html"]).concurrency, parseArgs(["page.html"]).shard], [1, null]);
    assert.equal(parseArgs(["page.html", "--concurrency", "4"]).concurrency, 4);
    assert.throws(() => parseArgs(["page.html", "--concurrency", "0"]), /Invalid --concurrency/);
    assert.deepEqual(parseArgs(["--storybook", "index.json", "--shard", "2/3"]).shard, { index: 2, total: 3 });
    assert.throws(() => parseArgs(["--storybook", "index.json", "--shard", "4/3"]), /Invalid --shard/);
    assert.throws(() => parseArgs(["page.html", "--shard", "1/2"]), /--shard requires --storybook/);
    assert.equal(parseArgs(["--out=r.json", "--diff-threshold=2.5"]).diffThreshold, 2.5);
    assert.throws(() => findAxe(join(scratch, "missing-axe.min.js"), [nestedDraft]), /Explicit --axe path not found/);

    // Round 10 regressions (R10-A3-01, R10-A3-08, R10-A3-09): residual calibration check & complexIdx fallback,
    // contain:paint + 2-value overflow clipping, whitespace-only --cdp/--out rejection
    const r10CaseA = resolvePixelBehindFg(
      {
        fg: [0, 0, 0, 0.5],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1, hasComplex: false },
          { bg: [0, 0, 0, 0.5], op: 1, hasComplex: false },
          { bg: [0, 0, 0, 0], op: 1, hasComplex: false },
        ],
      },
      [255, 255, 255]
    );
    assert.deepEqual(r10CaseA, [128, 128, 128], "Clamped infeasible solveIdx must fall back to leafIdx");

    const r10CaseB = resolvePixelBehindFg(
      {
        fg: [0, 0, 0, 0.5],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1, hasComplex: true },
          { bg: [255, 255, 255, 1], op: 1, hasComplex: false },
          { bg: [0, 0, 0, 0], op: 1, hasComplex: false },
        ],
      },
      [0, 0, 0]
    );
    assert.deepEqual(r10CaseB, [0, 0, 0], "Occluded complexIdx must fall through to fallback solver");

    const r10CaseC = resolvePixelBehindFg(
      {
        fg: [0, 0, 0, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1, hasComplex: false },
          { bg: [0, 0, 0, 0], op: 0.5, hasComplex: true },
          { bg: [0, 0, 0, 0], op: 1, hasComplex: false },
        ],
      },
      [9, 9, 9]
    );
    assert.ok(r10CaseC[0] <= 10 && r10CaseC[1] <= 10 && r10CaseC[2] <= 10, `Infeasible negative complexIdx solution must fall through (got ${JSON.stringify(r10CaseC)})`);

    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", top: "-10px", bottom: "-10px", left: "-10px", right: "-10px" },
        null,
        { position: "static", contain: "paint", overflowX: "visible", overflowY: "visible" }
      ),
      { width: 24, height: 24 },
      "contain: paint must clip ::before hit expansion even when overflow is visible"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", top: "-10px", bottom: "-10px", left: "-10px", right: "-10px" },
        null,
        { position: "relative", overflow: "hidden visible" }
      ),
      { width: 24, height: 44 },
      "Two-value overflow: hidden visible must clip only horizontal expansion"
    );
    assert.throws(() => parseArgs(["page.html", "--cdp", "   "]), /requires a non-empty value/);
    assert.throws(() => parseArgs(["page.html", "--out", "   "]), /requires a non-empty value/);

    // Round 12 regressions (R12-A3-04): scaled pseudo-element and scaled host transform/scale in computeEffectiveHitArea
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", top: "-10px", bottom: "-10px", left: "-10px", right: "-10px", transform: "scale(0)" },
        null,
        null
      ),
      { width: 24, height: 24 },
      "transform: scale(0) on ::before must not inflate 24x24 hit target"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", top: "-10px", bottom: "-10px", left: "-10px", right: "-10px", scale: "0" },
        null,
        null
      ),
      { width: 24, height: 24 },
      "CSS scale: 0 on ::before must not inflate 24x24 hit target"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "48px", height: "48px" },
        null,
        { position: "relative", transform: "matrix(0.5, 0, 0, 0.5, 0, 0)" }
      ),
      { width: 24, height: 24 },
      "Host transform matrix(0.5...) must scale ::before 48px layout width to 24px"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", top: "0px", right: "0px", bottom: "0px", left: "0px" },
        null,
        { position: "relative", transform: "scale(0.5)" }
      ),
      { width: 24, height: 24 },
      "Host transform scale(0.5) must scale ::before inset: 0px to 24px"
    );

    // Round 13 regressions (R13-A3-01): matrix3d / scale3d digit capture & % unit scale
    assert.deepEqual(
      parseTransformScale({ transform: "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)" }),
      { sx: 1, sy: 1 },
      "Identity matrix3d must return scale (1, 1) without capturing '3' from 'matrix3d'"
    );
    assert.deepEqual(
      parseTransformScale({ transform: "matrix3d(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)" }),
      { sx: 0, sy: 0 },
      "Zero-scaled matrix3d must return scale (0, 0)"
    );
    assert.deepEqual(
      parseTransformScale({ transform: "scale3d(0.2, 0.8, 1)" }),
      { sx: 0.2, sy: 0.8 },
      "scale3d(0.2, 0.8, 1) must parse x/y scales accurately without capturing '3'"
    );
    assert.deepEqual(
      parseTransformScale({ transform: "scale(50%, 80%)" }),
      { sx: 0.5, sy: 0.8 },
      "scale(50%, 80%) percentage values must divide by 100"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 20, height: 20 },
        { content: '""', position: "absolute", width: "20px", height: "44px", transform: "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)" },
        null,
        null
      ),
      { width: 20, height: 44 },
      "GPU-composited identity matrix3d on 20x44 ::before must not inflate effective hit width past 20px"
    );

    // Round 14 regressions (R14-A3-01, R14-A3-04): opaque-occluder chain & CDP fallback parity check
    const hasVisComplexRef = (chain, endIdx) => {
      for (let i = endIdx; i >= 0; i--) {
        if (chain[i].hasComplex) return true;
        if (chain[i].bg.a >= 0.999 && chain[i].op >= 0.999 && chain.slice(0, i).every((a) => a.op >= 0.999)) {
          return false;
        }
      }
      return false;
    };
    assert.equal(
      hasVisComplexRef([{ bg: { a: 0 }, op: 1, hasComplex: true }, { bg: { a: 1 }, op: 1, hasComplex: false }, { bg: { a: 0 }, op: 1, hasComplex: false }], 2),
      false,
      "Opaque non-complex card must occlude complex body background-image"
    );
    assert.equal(
      hasVisComplexRef([{ bg: { a: 0 }, op: 0.9, hasComplex: true }, { bg: { a: 1 }, op: 1, hasComplex: false }], 1),
      true,
      "Translucent ancestor opacity above opaque card keeps backdrop complex"
    );
    const selfSrc = readFileSync(fileURLToPath(import.meta.url), "utf8");
    const mainStart = selfSrc.indexOf("\nasync function main()");
    assert.ok(mainStart > 0, "main() must exist in audit-runtime.mjs");
    const mainSrc = selfSrc.slice(mainStart);
    assert.match(
      mainSrc,
      /if\s*\(\s*!res\.ok\s*\)\s*await\s+applyDomThemeFallback\(m\.theme\)/,
      "themeToggle path in main() must fall back to DOM theme switching when toggle fails"
    );
    assert.match(
      mainSrc,
      /cdpShellThemeClicked[\s\S]{0,250}else\s*\{\s*await\s+applyDomThemeFallback\(m\.theme\);/,
      "CDP/default shell theme path in main() must fall back to DOM theme switching"
    );
    const liveStart = selfSrc.indexOf("\nasync function auditLiveInteractions(");
    assert.ok(liveStart > 0 && liveStart < mainStart, "auditLiveInteractions must exist in audit-runtime.mjs");
    const liveSrc = selfSrc.slice(liveStart, mainStart);
    assert.ok(
      (liveSrc.match(/\[inert\],\s*\[aria-disabled="true"\]/g) || []).length >= 4,
      "R68 #8: auditLiveInteractions must filter [inert] and ancestor [aria-disabled=\"true\"] across tabs, details, and theme toggle"
    );
    const accNameStart = selfSrc.indexOf("const getAccName = (el) => {");
    const accNameEnd = accNameStart > 0 ? selfSrc.indexOf("if (el.tagName === \"SELECT\")", accNameStart) : -1;
    assert.ok(accNameStart > 0 && accNameEnd > accNameStart, "getAccName must exist in audit-runtime.mjs");
    const accLabelSrc = selfSrc.slice(accNameStart, accNameEnd);
    assert.match(accLabelSrc, /if\s*\(\s*lbl\s*&&\s*lbl\.control\s*===\s*el\s*\)/, "R69 #9: label[for] fallback must verify lbl.control === el");
    assert.match(accLabelSrc, /if\s*\(\s*wrapLabel\s*&&\s*wrapLabel\.control\s*===\s*el\s*\)/, "R69 #9: enclosing label fallback must verify wrapLabel.control === el");
    assert.match(
      selfSrc,
      /hitEl\.contains\(el\)\s*\|\|\s*hitEl\.contains\(textHostEl\)[\s\S]{0,160}if\s*\(\s*textHostFellBack\s*&&\s*!isPaintedAbove\(hitEl,\s*textHostEl\)\s*\)\s*continue;/,
      "R70 #8: coveredText fallback must skip ancestor wrappers and lower paint-order hits"
    );

    // Round 15 regressions (R15-A3-01): backdrop-filter must not be conflated with background-image inside opacity group
    const r15BackdropWhite = resolvePixelBehindFg(
      {
        fg: [255, 255, 255, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [0, 0, 0, 0], op: 1, hasBgImg: false, hasBackdrop: false, hasComplex: false },
          { bg: [255, 255, 255, 1], op: 1, hasBgImg: true, hasBackdrop: false, hasComplex: true },
          { bg: [0, 0, 0, 0], op: 0.5, hasBgImg: false, hasBackdrop: true, hasComplex: true },
          { bg: [0, 0, 0, 0], op: 1, hasBgImg: false, hasBackdrop: false, hasComplex: false },
        ],
      },
      [128, 128, 128]
    );
    assert.deepEqual(r15BackdropWhite, [192, 192, 192], "Translucent backdrop-filter container must composite white text over backdrop instead of fabricating opaque in-group paint");
    const r15BackdropBlack = resolvePixelBehindFg(
      {
        fg: [0, 0, 0, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [0, 0, 0, 0], op: 1, hasBgImg: false, hasBackdrop: false, hasComplex: false },
          { bg: [255, 255, 255, 1], op: 1, hasBgImg: true, hasBackdrop: false, hasComplex: true },
          { bg: [0, 0, 0, 0], op: 0.5, hasBgImg: false, hasBackdrop: true, hasComplex: true },
          { bg: [0, 0, 0, 0], op: 1, hasBgImg: false, hasBackdrop: false, hasComplex: false },
        ],
      },
      [128, 128, 128]
    );
    assert.deepEqual(r15BackdropBlack, [64, 64, 64], "Translucent backdrop-filter container must composite black text against real backdrop");

    // Round 16 regressions (R16-A3-01): translucent ancestor overlay + leaf opacity must composite effOp accurately instead of fabricating opaque leaf bg or dropping op
    const r16Case1 = resolvePixelBehindFg(
      {
        fg: [255, 255, 255, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1 },
          { bg: [255, 255, 255, 0.8], op: 1 },
          { bg: [0, 0, 0, 0], op: 0.25 },
        ],
      },
      [0, 0, 0]
    );
    assert.deepEqual(r16Case1, [64, 64, 64]);
    assert.equal(Number(wcagContrast(r16Case1, [0, 0, 0]).toFixed(2)), 2.03);

    const r16Case2 = resolvePixelBehindFg(
      {
        fg: [255, 255, 255, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1 },
          { bg: [255, 255, 255, 0.8], op: 1 },
          { bg: [0, 0, 0, 0], op: 0.5 },
        ],
      },
      [128, 128, 128]
    );
    assert.deepEqual(r16Case2, [192, 192, 192]);
    assert.equal(Number(wcagContrast(r16Case2, [128, 128, 128]).toFixed(2)), 2.17);

    const r16Case3 = resolvePixelBehindFg(
      {
        fg: [255, 255, 255, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1 },
          { bg: [255, 255, 255, 0.8], op: 0.5 },
          { bg: [0, 0, 0, 0], op: 0.5 },
        ],
      },
      [0, 0, 0]
    );
    assert.deepEqual(r16Case3, [64, 64, 64]);
    // Round 17 regressions (R17-A3 LOW-1, MEDIUM-4): zero-height pseudo hit area & transition:none during pixel-behind capture
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 44 },
        { content: '""', position: "absolute", width: "48px", height: "auto", minWidth: "0px", minHeight: "0px", top: "auto", bottom: "auto", left: "auto", right: "auto" },
        null
      ),
      { width: 24, height: 44 },
      "Zero-height width:48px height:auto ::before pseudo must not expand effective hit target"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "auto", height: "48px", minWidth: "0px", minHeight: "0px", top: "auto", bottom: "auto", left: "auto", right: "auto" },
        null
      ),
      { width: 24, height: 24 },
      "Zero-width width:auto height:48px ::before pseudo must not expand effective hit target"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 20, height: 20 },
        { content: '""', position: "absolute", left: "10px", right: "-24px" },
        null
      ),
      { width: 20, height: 20 },
      "Horizontal insets without vertical height/top+bottom must not expand effective hit target"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 44 },
        { content: '""', position: "absolute", display: "contents", width: "48px", height: "48px" },
        null
      ),
      { width: 24, height: 44 },
      "R18 #5: display: contents pseudo-element must not expand effective hit target"
    );

    const pbPngBuf = buildMiniPng(2, 2, new Uint8Array([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]));
    const pbEvents = [];
    const mockStyleMap = new Map();
    const mockEl = {
      dataset: {},
      style: {
        getPropertyValue: (k) => mockStyleMap.get(k)?.v || "",
        getPropertyPriority: (k) => mockStyleMap.get(k)?.p || "",
        setProperty: (k, v, p = "") => {
          pbEvents.push(["set", k, v, p]);
          mockStyleMap.set(k, { v, p });
        },
        removeProperty: (k) => {
          pbEvents.push(["rm", k]);
          mockStyleMap.delete(k);
        },
      },
      removeAttribute: (a) => pbEvents.push(["rmAttr", a]),
      get offsetHeight() {
        pbEvents.push(["flush"]);
        return 20;
      },
    };
    const mockPbPage = {
      evaluate: async (fn, arg) => {
        if (typeof arg === "string") {
          const origDoc = globalThis.document;
          globalThis.document = { querySelector: () => mockEl };
          try {
            return fn(arg);
          } finally {
            globalThis.document = origDoc;
          }
        }
        return [
          {
            token: "0",
            label: "a.btn",
            fg: [255, 255, 255, 1],
            isLarge: false,
            rect: { x: 0, y: 0, width: 2, height: 2 },
            chain: [{ bg: [0, 0, 0, 1], op: 1 }],
            canvasBase: [255, 255, 255],
          },
        ];
      },
      screenshot: async () => {
        pbEvents.push(["shot", mockStyleMap.get("transition")?.v, mockStyleMap.get("transition")?.p, mockStyleMap.get("color")?.v]);
        return pbPngBuf;
      },
    };
    const pbRes = await probePixelBehindElements(mockPbPage);
    assert.equal(pbRes.length, 1);
    assert.equal(pbRes[0].ratio, 21);
    const shotEvt = pbEvents.find((e) => e[0] === "shot");
    assert.deepEqual(shotEvt, ["shot", "none", "important", "transparent"]);
    const shotIdx = pbEvents.findIndex((e) => e[0] === "shot");
    assert.equal(
      pbEvents.some((e, i) => i < shotIdx && e[0] === "set" && e[1] === "-webkit-text-fill-color" && e[2] === "transparent" && e[3] === "important"),
      true,
      "R18 #14: pixel-behind probe must mask -webkit-text-fill-color before screenshot"
    );
    const rmColorIdx = pbEvents.findIndex((e, i) => i > shotIdx && e[0] === "rm" && e[1] === "color");
    const rmTextFillIdx = pbEvents.findIndex((e, i) => i > shotIdx && e[0] === "rm" && e[1] === "-webkit-text-fill-color");
    const restoreFlushIdx = pbEvents.findIndex((e, i) => i > rmColorIdx && e[0] === "flush");
    const rmTransIdx = pbEvents.findIndex((e, i) => i > shotIdx && e[0] === "rm" && e[1] === "transition");
    assert.ok(restoreFlushIdx > rmColorIdx && restoreFlushIdx > rmTextFillIdx && restoreFlushIdx < rmTransIdx, "must flush restored color/-webkit-text-fill-color/text-shadow before re-enabling CSS transition");
    assert.equal(mockStyleMap.has("transition"), false, "transition must be restored after pixel-behind probe");

    // Round 20 regression (R20-A3-M8): padded single-line badge (contentH <= lh*1.7) must pass while truly wrapped badge fails
    assert.equal(
      evaluateLayoutHealth({
        badges: [
          { tag: "span", text: "Active", w: 72, h: 42, contentH: 20, lineHeightPx: 20 },
        ],
      }).crushedBadges.length,
      0
    );
    assert.equal(
      evaluateLayoutHealth({
        badges: [
          { tag: "span", text: "Wrapped Long Badge Label", w: 60, h: 52, contentH: 40, lineHeightPx: 20 },
        ],
      }).crushedBadges.length,
      1
    );

    // Round 23 regressions (#41): blank positional, blank --routes segments, missing local --storybook/targets exit 2
    assert.throws(() => expandRouteTargets(["http://localhost:3100"], " , "), /non-empty/);
    const rtSelfPath = fileURLToPath(import.meta.url);
    for (const badRtCli of [
      ["   "],
      [""],
      ["http://127.0.0.1:9999", "--routes", " , "],
      ["--storybook", join(scratch, "missing-storybook.json")],
    ]) {
      assert.equal(spawnSync(process.execPath, [rtSelfPath, ...badRtCli], { encoding: "utf8" }).status, 2);
    }
    // Round 24 regressions (A4-M8 dir --axe & bad --executable-path, A4-H3 bad URL --wiring-before)
    assert.throws(() => findAxe(scratch), /not found or not a file/);
    for (const badR24Cli of [
      ["--axe", scratch, join(scratch, "missing.html")],
      ["--executable-path", join(scratch, "no-such-chrome"), "https://127.0.0.1:9999"],
      ["--wiring-before", "https://[::invalid", "--wiring-after", "https://example.com"],
    ]) {
      assert.equal(spawnSync(process.execPath, [rtSelfPath, ...badR24Cli], { encoding: "utf8" }).status, 2);
    }

    // Round 25 regressions (A3-M3..M4, A3-L3, A4-H1/M1/L1)
    assert.deepEqual(collectHtmlFiles(["data:text/html,<h1>Hi</h1>"]), ["data:text/html,<h1>Hi</h1>"]);
    for (const badR25Cli of [
      ["http://"],
      ["--cdp", "bogus"],
      ["--cdp", "70000"],
      [pathToFileURL(join(scratch, "nonexistent-dsaf-r25.html")).href],
      ["data:no-comma"],
      ["--storybook", "http://"],
    ]) {
      assert.equal(
        spawnSync(process.execPath, [rtSelfPath, ...badR25Cli], { encoding: "utf8" }).status,
        2,
        `R25 bad CLI arg must exit 2: ${badR25Cli.join(" ")}`
      );
    }
    const r25RtDummy = join(scratch, "r25-rt-dummy.html");
    const r25RtSecretOut = join(scratch, "r25-rt-secret.json");
    const r25RtOutSym = join(scratch, "r25-rt-out-sym.json");
    const r25RtSecretShot = join(scratch, "r25-rt-secret.png");
    const r25RtShotSym = join(scratch, "r25-rt-shot-sym.png");
    writeFileSync(r25RtDummy, "<!doctype html><html><body>ok</body></html>");
    writeFileSync(r25RtSecretOut, '{"untouched":true}');
    writeFileSync(r25RtSecretShot, "untouched");
    symlinkSync(r25RtSecretOut, r25RtOutSym);
    symlinkSync(r25RtSecretShot, r25RtShotSym);
    assert.equal(spawnSync(process.execPath, [rtSelfPath, r25RtDummy, "--out", r25RtOutSym], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [rtSelfPath, r25RtDummy, "--screenshot", r25RtShotSym], { encoding: "utf8" }).status, 2);
    assert.equal(readFileSync(r25RtSecretOut, "utf8"), '{"untouched":true}');
    assert.equal(readFileSync(r25RtSecretShot, "utf8"), "untouched");
    const r25RtCliSym = join(scratch, "r25-rt-cli-sym.mjs");
    symlinkSync(rtSelfPath, r25RtCliSym);
    assert.equal(spawnSync(process.execPath, [r25RtCliSym, "--help"], { encoding: "utf8" }).status, 0);

    // Round 26 regressions (A3-M10 *.html/ dir & broken *.html symlink handling)
    const r26HtmlDir = join(scratch, "r26-html-dir");
    mkdirSync(join(r26HtmlDir, "nested.html"), { recursive: true });
    symlinkSync(join(scratch, "does-not-exist-r26.html"), join(r26HtmlDir, "broken.html"));
    const r26OnlyBad = collectHtmlFiles([r26HtmlDir]);
    assert.deepEqual(r26OnlyBad, [], "R26 A3-M10: collectHtmlFiles must skip *.html/ dirs and broken *.html symlinks");
    assert.equal(
      spawnSync(process.execPath, [rtSelfPath, r26HtmlDir], { encoding: "utf8" }).status,
      2,
      "R26 A3-M10: dir with only *.html/ subdir and broken *.html symlink must exit 2 before Playwright"
    );
    const r26ValidHtml = join(r26HtmlDir, "valid.html");
    writeFileSync(r26ValidHtml, "<!doctype html><html><body>ok</body></html>\n");
    assert.deepEqual(collectHtmlFiles([r26HtmlDir]), [resolve(r26ValidHtml)]);

    // Round 27 Pure-Node regression (A3-L17 single-slash file:/ URL handling)
    const r27SingleSlash = ["file:", "/r27-example/page.html"].join("");
    const r27ExpectedFileUrl = ["file://", "/r27-example/page.html"].join("");
    assert.deepEqual(collectHtmlFiles([r27SingleSlash]), [r27ExpectedFileUrl], "R27 A3-L17: collectHtmlFiles must normalize single-slash file:/ URLs");
    assert.equal(toUrl(r27SingleSlash), r27ExpectedFileUrl, "R27 A3-L17: toUrl must normalize single-slash file:/ URLs");

    // Round 30 Pure-Node regression (A3-L9): computeEffectiveHitArea must account for padding/border on content-box pseudo-elements without double-counting border-box or inset pairs
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "24px", height: "24px", padding: "10px", boxSizing: "content-box" },
        null,
        { position: "relative" }
      ),
      { width: 44, height: 44 },
      "R30 A3-L9: content-box 24x24 + 10px padding pseudo hit area must be 44x44"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "24px", height: "24px", padding: "10px", boxSizing: "border-box" },
        null,
        { position: "relative" }
      ),
      { width: 24, height: 24 },
      "R30 A3-L9: border-box 24x24 + 10px padding must remain 24x24"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", top: "-10px", right: "-10px", bottom: "-10px", left: "-10px", padding: "4px", boxSizing: "content-box" },
        null,
        { position: "relative" }
      ),
      { width: 44, height: 44 },
      "R30 A3-L9: inset:-10px + 4px padding must remain 44x44 without double-counting"
    );

    // Round 33 Pure-Node regression (A3-M5 Hebrew non-cursive vs Arabic cursive letter-spacing diagnostics)
    const r33Heb = evaluateRtlDiagnostics({
      htmlDir: "rtl",
      htmlLang: "he",
      elements: [{ tag: "p", text: "שלום עולם", letterSpacingPx: 2, textAlign: "right", hasRtlScriptText: true, hasCursiveRtlText: false }],
    });
    assert.equal(r33Heb.arabicLetterSpacingViolations, 0, "R33 A3-M5: Hebrew block script must not trigger cursive Arabic letter-spacing fail");
    assert.equal(r33Heb.physicalLeftAlignViolations, 0);
    assert.equal(r33Heb.passed, true);
    const r34RtlLeft = evaluateRtlDiagnostics({
      htmlDir: "rtl",
      htmlLang: "ar",
      elements: [{ tag: "p", text: "مرحبا بكم", letterSpacingPx: 0, textAlign: "left", hasRtlScriptText: true, hasCursiveRtlText: true }],
    });
    assert.equal(r34RtlLeft.physicalLeftAlignViolations, 1, "R34 A3-M6: physical text-align:left in RTL must flag");
    assert.equal(r34RtlLeft.samples[0]?.issue, "physical-left-align");
    assert.equal(r34RtlLeft.passed, false, "R34 A3-M6: physicalLeftAlignViolations > 0 must fail rtlChecks.passed");
    const r33Ar = evaluateRtlDiagnostics({
      htmlDir: "rtl",
      htmlLang: "ar",
      elements: [{ tag: "p", text: "مرحبا", letterSpacingPx: 2, textAlign: "right", hasRtlScriptText: true, hasCursiveRtlText: true }],
    });
    assert.equal(r33Ar.arabicLetterSpacingViolations, 1, "R33 A3-M5: Arabic cursive script must flag non-zero letter-spacing");
    assert.equal(r33Ar.passed, false);

    // Round 36 (R35-A3-H2 hideConsentOverlays guard + R35-A3-M8 bodyDir/embedded RTL & Arabic numerals):
    assert.equal(
      isConsentOverlayElement({ tagName: "BODY", className: "consent-granted", containsAppShell: true, matchedSpecific: false }),
      false,
      "R36 A3-H2: consent-granted on <body> must NEVER be hidden"
    );
    assert.equal(
      isConsentOverlayElement({ tagName: "DIV", className: "cookie-consent-banner", position: "fixed", containsAppShell: false, matchedSpecific: false }),
      true,
      "R36 A3-H2: fixed cookie-consent-banner must be hidden"
    );
    const r36BodyRtl = evaluateRtlDiagnostics({
      htmlDir: "",
      bodyDir: "rtl",
      htmlLang: "ar",
      elements: [{ tag: "p", text: "مرحبا", letterSpacingPx: 0, textAlign: "left", elDir: "rtl", hasRtlScriptText: true, hasCursiveRtlText: true }],
    });
    assert.equal(r36BodyRtl.applicable, true, "R36 A3-M8: body[dir=rtl] must trigger RTL diagnostics");
    assert.equal(r36BodyRtl.physicalLeftAlignViolations, 1);
    assert.equal(r36BodyRtl.passed, false);
    const r36DigitsRtl = evaluateRtlDiagnostics({
      htmlDir: "rtl",
      htmlLang: "ar",
      elements: [{ tag: "span", text: "١٢٣٤", letterSpacingPx: 1, textAlign: "right", elDir: "rtl", hasRtlScriptText: true, hasCursiveRtlText: false }],
    });
    assert.equal(r36DigitsRtl.arabicLetterSpacingViolations, 0, "R36 A3-M8: Eastern Arabic numerals must pass letter-spacing");
    assert.equal(r36DigitsRtl.passed, true);

    // Round 38 (R37-A3-L2 computeEffectiveHitArea default/shorthand borderStyle):
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "24px", height: "24px", borderWidth: "10px", boxSizing: "content-box" },
        null,
        { position: "relative" }
      ),
      { width: 24, height: 24 },
      "R38 A3-L2: omitted borderStyle defaults to CSS none and contributes 0 border width"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "24px", height: "24px", borderWidth: "10px", borderStyle: "none solid", boxSizing: "content-box" },
        null,
        { position: "relative" }
      ),
      { width: 44, height: 24 },
      "R38 A3-L2: multi-value borderStyle 'none solid' adds horizontal borders only"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "24px", height: "24px", borderWidth: "10px", borderStyle: "solid", boxSizing: "content-box" },
        null,
        { position: "relative" }
      ),
      { width: 44, height: 44 },
      "R38 A3-L2: explicit borderStyle 'solid' adds all four borders"
    );

    // Round 40 (R39-A3-M5 null/empty activeViewport fails, R39-A3-L3 null Storybook entry skipped, R39-A3-L5 % padding resolves against width):
    assert.equal(
      validateSimulatedViewportSnapshot("mobile", { canvasFound: true, activeViewport: null, spills: [], crushed: [], tableOverflows: [] }).length,
      1,
      "R40 A3-M5: null activeViewport must fail validateSimulatedViewportSnapshot"
    );
    assert.equal(
      validateSimulatedViewportSnapshot("mobile", { canvasFound: true, activeViewport: "", spills: [], crushed: [], tableOverflows: [] }).length,
      1,
      "R40 A3-M5: empty activeViewport must fail validateSimulatedViewportSnapshot"
    );
    try {
      globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({ entries: { broken: null, "btn--ok": { id: "btn--ok", type: "story" } } }),
      });
      const safeSbUrls = await resolveStorybookUrls("https://sb.example.com/null-entry-index.json", 4);
      assert.deepEqual(safeSbUrls, ["https://sb.example.com/iframe.html?id=btn--ok&viewMode=story"]);
    } finally {
      globalThis.fetch = origFetch;
    }
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 48, height: 10 },
        { content: '""', position: "absolute", width: "48px", height: "20px", paddingTop: "25%", paddingBottom: "25%", boxSizing: "content-box" },
        null,
        { position: "relative" }
      ),
      { width: 48, height: 44 },
      "R40 A3-L5: percentage vertical padding on pseudo-element must resolve against containing block width (25% * 48 * 2 + 20 = 44)"
    );

    // Round 41 (R40-A3-L1 collectAncestorDirs handles single-slash file:/ URLs):
    const r41AncFileUrl = ["file:", scratch.startsWith("/") ? "" : "/", scratch, "/page.html"].join("");
    const r41AncDirs = collectAncestorDirs([r41AncFileUrl]);
    assert.ok(r41AncDirs.includes(resolve(scratch)), `R41 A3-L1: collectAncestorDirs must resolve single-slash file:/ URL (${r41AncFileUrl})`);

    // Round 42 (R41-A3-H3 path collision guards, R41-A3-M3 strict http(s):// scheme, R41-A3-L1 file: --storybook):
    const r42RtSelfPath = fileURLToPath(import.meta.url);
    const r42Shot = join(scratch, "r42-shot.png");
    const r42ShotLink = join(scratch, "r42-shot-link.png");
    const r42OutJson = join(scratch, "r42-out.json");
    const r42Page = join(scratch, "r42-page.html");
    writeFileSync(r42Shot, "png");
    symlinkSync(r42Shot, r42ShotLink);
    writeFileSync(r42Page, "<main><h1>Hi</h1></main>\n");
    assert.equal(
      spawnSync(process.execPath, [r42RtSelfPath, r42Page, "--screenshot", r42Shot, "--screenshot-diff", r42Shot], { encoding: "utf8" }).status,
      2,
      "R42 A3-H3: --screenshot == --screenshot-diff must fail with exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [r42RtSelfPath, r42Page, "--screenshot", r42Shot, "--screenshot-diff", r42ShotLink], { encoding: "utf8" }).status,
      2,
      "R42 A3-H3: --screenshot and --screenshot-diff symlink alias must fail with exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [r42RtSelfPath, r42Page, "--out", r42Shot, "--screenshot", r42Shot], { encoding: "utf8" }).status,
      2,
      "R42 A3-H3: --out == --screenshot must fail with exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [r42RtSelfPath, r42Page, "--out", r42OutJson, "--screenshot-diff", r42OutJson], { encoding: "utf8" }).status,
      2,
      "R42 A3-H3: --out == --screenshot-diff must fail with exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [r42RtSelfPath, "http:127.0.0.1:8080"], { encoding: "utf8" }).status,
      2,
      "R42 A3-M3: schemaless http: target must be rejected with exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [r42RtSelfPath, "--storybook", "http:127.0.0.1:6006"], { encoding: "utf8" }).status,
      2,
      "R42 A3-M3: schemaless http: --storybook must be rejected with exit 2"
    );
    const r42SbDir = join(scratch, "r42-sb");
    mkdirSync(r42SbDir, { recursive: true });
    writeFileSync(join(r42SbDir, "index.json"), JSON.stringify({ entries: { "btn--primary": { id: "btn--primary", type: "story" } } }));
    writeFileSync(join(r42SbDir, "iframe.html"), "<html><body></body></html>\n");
    const r42SbFileUrls = await resolveStorybookUrls(pathToFileURL(join(r42SbDir, "index.json")).href, 4);
    assert.equal(r42SbFileUrls.length, 1);
    assert.match(r42SbFileUrls[0], /\/iframe\.html\?id=btn--primary&viewMode=story$/);

    // Round 43 (R42-A3-M7 hardened PNG decoder, R42-A3-M8 same-origin routes + single-target screenshot, R42-A3-H5 canonFilePath case, R42-A3-L10 exit 2):
    const r43ValidIhdr = Buffer.alloc(13);
    r43ValidIhdr.writeUInt32BE(1, 0);
    r43ValidIhdr.writeUInt32BE(1, 4);
    r43ValidIhdr[8] = 8;
    r43ValidIhdr[9] = 6;
    assert.throws(
      () =>
        decodePngRgba(
          Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            mkC("IDAT", deflateSync(Buffer.from([0, 0, 0, 0, 255]))),
            mkC("IEND", Buffer.alloc(0)),
          ])
        ),
      /expected IHDR first/,
      "R43 A3-M7: must reject PNG not starting with IHDR"
    );
    assert.throws(
      () =>
        decodePngRgba(
          Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            mkC("IHDR", r43ValidIhdr),
            mkC("IDAT", deflateSync(Buffer.from([0, 0, 0, 0, 255]))),
          ])
        ),
      /missing IEND/,
      "R43 A3-M7: must reject truncated PNG missing IEND"
    );
    assert.throws(
      () =>
        decodePngRgba(
          Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            mkC("IHDR", r43ValidIhdr),
            mkC("IDAT", deflateSync(Buffer.from([9, 0, 0, 0, 255]))),
            mkC("IEND", Buffer.alloc(0)),
          ])
        ),
      /Invalid PNG scanline filter/,
      "R43 A3-M7: must reject PNG scanline filter > 4"
    );
    const r43GiantIhdr = Buffer.alloc(13);
    r43GiantIhdr.writeUInt32BE(10000, 0);
    r43GiantIhdr.writeUInt32BE(10000, 4);
    r43GiantIhdr[8] = 8;
    r43GiantIhdr[9] = 6;
    assert.throws(
      () =>
        decodePngRgba(
          Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            mkC("IHDR", r43GiantIhdr),
            mkC("IEND", Buffer.alloc(0)),
          ])
        ),
      /Unsupported PNG geometry/,
      "R43 A3-M7: must enforce 64MP pixel cap"
    );
    assert.throws(() => expandRouteTargets(["https://example.com"], "https://evil.com/x"), /escapes target origin/, "R43 A3-M8: reject cross-origin route");
    assert.throws(() => expandRouteTargets(["https://example.com"], "//evil.com/x"), /escapes target origin/, "R43 A3-M8: reject scheme-relative route escape");
    assert.throws(() => expandRouteTargets([r42Page], "/about"), /requires at least one http/, "R43 A3-M8: reject --routes without http(s) target");

    const r43MultiDir = join(scratch, "r43-multi-shot");
    mkdirSync(r43MultiDir, { recursive: true });
    writeFileSync(join(r43MultiDir, "a.html"), "<main><h1>A</h1></main>\n");
    writeFileSync(join(r43MultiDir, "b.html"), "<main><h1>B</h1></main>\n");
    assert.equal(
      spawnSync(process.execPath, [r42RtSelfPath, r43MultiDir, "--screenshot", join(scratch, "out.png")], { encoding: "utf8" }).status,
      2,
      "R43 A3-M8: multi-target --screenshot must exit 2"
    );
    if (process.platform === "darwin" || process.platform === "win32") {
      assert.equal(canonFilePath(r42Shot.toUpperCase()), canonFilePath(r42Shot), "R43 A3-H5: canonFilePath must normalize case on darwin/win32");
    }

    // Round 44 (R43-A3-L6 border-box pseudo-element padding+border floor):
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 10, height: 10 },
        { content: '""', position: "absolute", width: "20px", height: "20px", padding: "24px", boxSizing: "border-box" },
        null,
        { position: "relative" }
      ),
      { width: 48, height: 48 },
      "R44 A3-L6: border-box pseudo-element must enforce Math.max(pw, extraW) when padding+border exceeds width"
    );
    // Round 55 (#17: Storybook reducedMotion must pair durations/states by transition-property / animation-name list length):
    assert.equal(
      computeReducedMotionMaxDuration({
        transitionProperty: "none, transform",
        transitionDuration: "0.5s",
        animationName: "none",
        animationDuration: "0s",
        animationPlayState: "running",
      }),
      0.5,
      "R55 #17: transition-property 'none, transform' with single 0.5s must detect 0.5s"
    );
    assert.equal(
      computeReducedMotionMaxDuration({
        transitionProperty: "transform",
        transitionDuration: "0.1s, 0.8s",
        animationName: "none",
        animationDuration: "0s",
        animationPlayState: "running",
      }),
      0.1,
      "R55 #17: trailing excess transitionDuration (0.8s) must be ignored when transitionProperty has length 1"
    );
    assert.equal(
      computeReducedMotionMaxDuration({
        transitionProperty: "none",
        transitionDuration: "0s",
        animationName: "none, fadein",
        animationDuration: "0.6s",
        animationPlayState: "running",
      }),
      0.6,
      "R55 #17: animation-name 'none, fadein' with single 0.6s must detect 0.6s"
    );
    assert.equal(
      computeReducedMotionMaxDuration({
        transitionProperty: "none",
        transitionDuration: "0s",
        animationName: "spin",
        animationDuration: "0.1s, 0.8s",
        animationPlayState: "running",
      }),
      0.1,
      "R55 #17: trailing excess animationDuration (0.8s) must be ignored when animationName has length 1"
    );

    // Round 56 (A3-M4 --cdp conflict, A3-M5 resolveStorybookUrls hardening, A3-L2 upfront --screenshot-diff decode, A3-L3 schemeless --cdp):
    for (const badCdpArgs of [
      ["--cdp", "9222", "https://example.com"],
      ["--cdp", "9222", "--storybook", "https://sb.example.com"],
      ["--cdp", "http:127.0.0.1:9222"],
    ]) {
      const r56CdpCli = spawnSync(process.execPath, [rtSelfPath, ...badCdpArgs], { encoding: "utf8" });
      assert.equal(r56CdpCli.status, 2, `R56 A3-M4/L3: '${badCdpArgs.join(" ")}' must exit 2`);
    }

    const r56SbDir = join(scratch, "r56-sb");
    mkdirSync(r56SbDir, { recursive: true });
    const r56NullSb = join(r56SbDir, "null.json");
    writeFileSync(r56NullSb, "null\n");
    await assert.rejects(resolveStorybookUrls(r56NullSb, 10), /expected a JSON object/i, "R56 A3-M5: null Storybook JSON must reject cleanly");

    const r56BadIframeSb = join(r56SbDir, "valid.json");
    writeFileSync(r56BadIframeSb, JSON.stringify({ entries: { a: { id: "btn--primary", type: "story" }, b: { type: "story" } } }));
    mkdirSync(join(r56SbDir, "iframe.html"));
    await assert.rejects(resolveStorybookUrls(r56BadIframeSb, 10), /sibling iframe\.html/i, "R56 A3-M5: directory iframe.html must reject");
    rmSync(join(r56SbDir, "iframe.html"), { recursive: true, force: true });
    writeFileSync(join(r56SbDir, "iframe.html"), "<html><body></body></html>");
    const r56ResolvedSb = await resolveStorybookUrls(r56BadIframeSb, 10);
    assert.equal(r56ResolvedSb.length, 1, "R56 A3-M5: entries missing string id must be filtered out");
    assert.match(r56ResolvedSb[0], /id=btn--primary&viewMode=story/);

    const r56BadDiffPng = join(scratch, "r56-not-png.png");
    writeFileSync(r56BadDiffPng, "not a png");
    const r56Page = join(scratch, "r56-page.html");
    writeFileSync(r56Page, "<!doctype html><html><body><h1>Hi</h1></body></html>");
    const r56ShotOutDir = join(scratch, "r56-never-shot-dir");
    const r56ShotOut = join(r56ShotOutDir, "shot.png");
    const r56DiffRes = spawnSync(
      process.execPath,
      [rtSelfPath, r56Page, "--screenshot", r56ShotOut, "--screenshot-diff", r56BadDiffPng],
      { encoding: "utf8" }
    );
    assert.equal(r56DiffRes.status, 2, "R56 A3-L2: invalid --screenshot-diff baseline must fail upfront with exit 2");
    assert.equal(existsSync(r56ShotOutDir), false, "R56 A3-L2: failed upfront diff decode must not create screenshot dir");

    // R57 (A3-M5 unreachable .json Storybook URL rejects, A3-L2 .HTM collection, A3-M4 validateShellStateSnapshot):
    {
      const { createServer } = await import("node:http");
      const srv302 = createServer((_req, res) => {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/index.json" });
        res.end();
      });
      await new Promise((resOk) => srv302.listen(0, "127.0.0.1", resOk));
      const prevBlockEnv = process.env.DSAF_BLOCK_PRIVATE_HOSTS;
      process.env.DSAF_BLOCK_PRIVATE_HOSTS = "1";
      try {
        const port302 = srv302.address().port;
        await assert.rejects(
          resolveStorybookUrls(`http://127.0.0.1:${port302}/index.json`, 10),
          /Disallowed private or metadata host/i,
          "R14-SEC-H2: Storybook redirect to 169.254.169.254 must reject under DSAF_BLOCK_PRIVATE_HOSTS=1"
        );
      } finally {
        if (prevBlockEnv === undefined) delete process.env.DSAF_BLOCK_PRIVATE_HOSTS;
        else process.env.DSAF_BLOCK_PRIVATE_HOSTS = prevBlockEnv;
        await new Promise((resClose) => srv302.close(resClose));
      }
      const srv404 = createServer((_req, res) => {
        res.writeHead(404);
        res.end("Not found");
      });
      await new Promise((resOk) => srv404.listen(0, "127.0.0.1", resOk));
      try {
        const port = srv404.address().port;
        await assert.rejects(
          resolveStorybookUrls(`http://127.0.0.1:${port}/index.json`, 10),
          /Failed to load Storybook index JSON/,
          "R57 A3-M5: failed .json Storybook index fetch must reject"
        );
      } finally {
        await new Promise((resClose) => srv404.close(resClose));
      }
      const r57HtmDir = join(scratch, "r57-htm");
      mkdirSync(r57HtmDir, { recursive: true });
      writeFileSync(join(r57HtmDir, "Home.HTM"), "<!doctype html><html><body>ok</body></html>");
      assert.equal(collectHtmlFiles([r57HtmDir]).length, 1, "R57 A3-L2: collectHtmlFiles must include .htm/.HTM files");
      const stFails = validateShellStateSnapshot("stress", {
        canvasFound: true,
        activeState: "default",
        spills: [{ tag: "div", text: "wide", right: 420, canvasRight: 390 }],
        crushed: [],
        tableOverflows: [],
      });
      assert.equal(stFails.length, 2, "R57 A3-M4: validateShellStateSnapshot must catch mismatched data-uxs-state and canvas spills");
    }

    // R71 (#5 pins restore must compare boolean active state instead of curPins !== init.pins when data-uxs-pins is absent):
    {
      const rtSource = readFileSync(rtSelfPath, "utf8");
      assert.match(
        rtSource,
        /const wantPinsOn = init\.pins === "on";\s*const curPinsOn = curPins === "on";\s*if \(curPinsOn !== wantPinsOn\)/,
        "R71 #5: auditShellContract pins cleanup must compare boolean 'on' state so init.pins===null does not toggle pins on"
      );
    }
    // R100 A2-L6: formatRuntimeTargetLabel must strip ?query and #hash before taking file:// basename
    {
      const fileIndexHref = pathToFileURL(join(scratch, "app/index.html")).href;
      const filePageHref = pathToFileURL(join(scratch, "app/page.html")).href;
      assert.equal(formatRuntimeTargetLabel(fileIndexHref), "index.html");
      assert.equal(formatRuntimeTargetLabel(`${fileIndexHref}?next=https://a/b`), "index.html");
      assert.equal(formatRuntimeTargetLabel(`${fileIndexHref}#tab/1`), "index.html");
      assert.equal(formatRuntimeTargetLabel(`${filePageHref}?v=1`), "page.html");
      assert.equal(formatRuntimeTargetLabel("https://example.com/a?x=1/2"), "https://example.com/a?x=1/2");
    }

    // R101 A2-L1: reqVal must reject '-h' flag-like option values across equals-form flags
    {
      for (const flag of ["--out=-h", "--screenshot=-h", "--routes=-h", "--cdp=-h"]) {
        assert.throws(
          () => parseArgs([flag, "https://example.com"]),
          /requires a non-empty value/i,
          `R101 A2-L1: '${flag}' must be rejected as flag-like value`
        );
      }
      const rtSelfPath = fileURLToPath(import.meta.url);
      const res = spawnSync(process.execPath, [rtSelfPath, "--out=-h", "https://example.com"], { encoding: "utf8" });
      assert.equal(res.status, 2, `R101 A2-L1 CLI --out=-h must exit 2: ${res.stderr}`);
      assert.match(res.stderr, /requires a non-empty value/i);
      assert.equal(existsSync(resolve("-h")), false, "R101 A2-L1: --out=-h must not create literal '-h' file");
    }

    // Round 146: decodePngRgba must respect tRNS transparency chunks for colorType=2 (RGB) and colorType=0 (grayscale)
    {
      const crc32 = (chunkBuf) => {
        let c = 0xffffffff;
        for (let idx = 0; idx < chunkBuf.length; idx++) {
          c ^= chunkBuf[idx];
          for (let bit = 0; bit < 8; bit++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
          }
        }
        return (c ^ 0xffffffff) >>> 0;
      };
      const mkChunk = (type, data) => {
        const typeBuf = Buffer.from(type, "ascii");
        const lenBuf = Buffer.alloc(4);
        lenBuf.writeUInt32BE(data.length, 0);
        const body = Buffer.concat([typeBuf, data]);
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32(body), 0);
        return Buffer.concat([lenBuf, body, crcBuf]);
      };
      const mkTestPng = (cType, sampleBytes, trnsBytes = null) => {
        const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const ihdr = Buffer.alloc(13);
        ihdr.writeUInt32BE(1, 0);
        ihdr.writeUInt32BE(1, 4);
        ihdr[8] = 8;
        ihdr[9] = cType;
        const idat = deflateSync(Buffer.from([0, ...sampleBytes]));
        const chunks = [mkChunk("IHDR", ihdr)];
        if (trnsBytes) chunks.push(mkChunk("tRNS", Buffer.from(trnsBytes)));
        chunks.push(mkChunk("IDAT", idat), mkChunk("IEND", Buffer.alloc(0)));
        return Buffer.concat([sig, ...chunks]);
      };
      const rgbOpaque = decodePngRgba(mkTestPng(2, [10, 20, 30]));
      const rgbTrans = decodePngRgba(mkTestPng(2, [10, 20, 30], [0, 10, 0, 20, 0, 30]));
      const rgbNonMatch = decodePngRgba(mkTestPng(2, [10, 20, 30], [0, 10, 0, 20, 0, 31]));
      assert.deepEqual([...rgbOpaque.rgba], [10, 20, 30, 255]);
      assert.deepEqual([...rgbTrans.rgba], [10, 20, 30, 0]);
      assert.deepEqual([...rgbNonMatch.rgba], [10, 20, 30, 255]);
      assert.deepEqual(computeImagePixelDiffRatio(rgbOpaque, rgbTrans), {
        totalPixels: 1,
        mismatchedPixels: 1,
        diffPct: 100,
        sizeMismatch: false,
      });

      const grayOpaque = decodePngRgba(mkTestPng(0, [77]));
      const grayTrans = decodePngRgba(mkTestPng(0, [77], [0, 77]));
      assert.deepEqual([...grayOpaque.rgba], [77, 77, 77, 255]);
      assert.deepEqual([...grayTrans.rgba], [77, 77, 77, 0]);
      assert.equal(computeImagePixelDiffRatio(grayOpaque, grayTrans).diffPct, 100);
    }

    // R155: collectHtmlFiles must skip symlinks escaping outside the scanned directory
    {
      const r155Root = join(scratch, "r155-html-sym");
      const distDir = join(r155Root, "repo/dist");
      const outsideDir = join(r155Root, "outside");
      mkdirSync(distDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      const insideHtml = join(distDir, "index.html");
      const outsideHtml = join(outsideDir, "secret.html");
      writeFileSync(insideHtml, "<!doctype html><html><body>ok</body></html>\n");
      writeFileSync(outsideHtml, "<!doctype html><html><body>secret</body></html>\n");
      try {
        symlinkSync(insideHtml, join(distDir, "alias.html"));
        symlinkSync(outsideHtml, join(distDir, "escape.html"));
        symlinkSync(join(distDir, "missing.html"), join(distDir, "broken.html"));
      } catch {}
      const collected = collectHtmlFiles([distDir]);
      assert.equal(collected.includes(insideHtml), true, "R155 collectHtmlFiles keeps regular in-root HTML");
      assert.equal(collected.includes(join(distDir, "alias.html")), true, "R155 collectHtmlFiles keeps in-root symlink");
      assert.equal(collected.includes(join(distDir, "escape.html")), false, "R155 collectHtmlFiles skips escaping symlink");
      assert.equal(collected.includes(join(distDir, "broken.html")), false, "R155 collectHtmlFiles skips broken symlink");
    }

    // R158: probePixelBehindElements gradient div/label/td/li/h4 coverage & disabled control exclusion from APCA textSamples
    {
      const rtSelfSrc = readFileSync(rtSelfPath, "utf8");
      assert.match(
        rtSelfSrc,
        /(?:querySelectorAll|queryAllDeep)\("h1, h2, h3, h4, h5, h6, p, a, button, label, td, th, li, dt, dd, figcaption, blockquote, span, div, strong, em, small"\)/,
        "R158 probePixelBehindElements must include div, h4-h6, label, td, th, li, and phrasing elements"
      );
      assert.match(
        rtSelfSrc,
        /if\s*\(\s*textSamples\.length\s*>=\s*60\s*\|\|\s*!visible\(el\)\s*\|\|\s*isDisabledControl\(el\)\s*\)\s*continue;/,
        "R158 APCA textSamples collector must exclude disabled controls and their descendants"
      );
      // Hardening: Chromium sandbox on by default (--no-sandbox / DSAF_NO_SANDBOX=1 opt out) and the navigation policy.
      {
        assert.equal(chromiumLaunchOptions().chromiumSandbox, true, "Chromium must launch with its sandbox by default");
        assert.equal(chromiumLaunchOptions(true, { channel: "chrome" }).chromiumSandbox, false);
        assert.equal(parseArgs(["x.html"]).noSandbox, process.env.DSAF_NO_SANDBOX === "1");
        assert.equal(parseArgs(["x.html", "--no-sandbox"]).noSandbox, true, "--no-sandbox must opt out of the Chromium sandbox");
        assert.match(withSandboxHint(new Error("browserType.launch: No usable sandbox!")).message, /--no-sandbox or set DSAF_NO_SANDBOX=1/);
        assert.doesNotMatch(withSandboxHint(new Error("Executable doesn't exist")).message, /DSAF_NO_SANDBOX/);
        assert.equal(parseArgs(["x.html", "--same-origin-only"]).sameOriginOnly, true);
        assert.equal(navBlockReason("https://a.test/app", "https://sso.test/login"), null, "cross-origin http(s) stays allowed by default");
        assert.match(navBlockReason("https://a.test/app", "https://sso.test/login", true), /same-origin-only/, "--same-origin-only must block leaving the starting origin");
        assert.equal(navBlockReason("http://a.test/app", "https://a.test/other", false), null);
        const navLocal = pathToFileURL(join(scratch, "nav", "site", "index.html")).href;
        assert.ok(navBlockReason("https://a.test/", navLocal), "http(s) -> file: must be blocked");
        assert.ok(navBlockReason("https://a.test/", "data:text/html,x"), "http(s) -> data: must be blocked");
        assert.equal(navBlockReason(navLocal, new URL("sub/page.html", navLocal).href), null);
        assert.ok(navBlockReason(navLocal, new URL("../secret.html", navLocal).href), "file: page must stay inside its starting directory");
        assert.ok(navBlockReason(navLocal, new URL("%2e%2e/secret.html", navLocal).href));
        assert.ok(navBlockReason(navLocal, "https://a.test/"));
        const symNavSite = join(scratch, "nav-sym", "site");
        const symNavOutside = join(scratch, "nav-sym", "outside");
        mkdirSync(symNavSite, { recursive: true });
        mkdirSync(symNavOutside, { recursive: true });
        writeFileSync(join(symNavOutside, "secret.html"), "<!doctype html><title>s</title>");
        symlinkSync(symNavOutside, join(symNavSite, "sym"));
        assert.ok(
          navBlockReason(pathToFileURL(join(symNavSite, "index.html")).href, pathToFileURL(join(symNavSite, "sym", "secret.html")).href),
          "file: navigation through symlink pointing outside starting directory must be blocked"
        );
        assert.ok(navBlockReason("about:blank", "file:" + "///nonexistent/secret.html", true), "R10-SEC-H5: about:blank -> file: must be blocked");
        assert.ok(navBlockReason("blob:https://a.test/1", "https://evil.test", true), "R10-SEC-H5: blob: base scheme must fail closed");
        for (const h of [
          "[::ffff:a9fe:a9fe]",
          "[0:0:0:0:0:ffff:169.254.169.254]",
          "[::ffff:6464:64c8]",
          "[::a9fe:a9fe]",
          "[fd00:ec2::254]",
          "[2001::a9fe:a9fe]",
          "[64:ff9b::1:169.254.169.254]",
          "[64:ff9b:1::1]",
          "[100::1]",
          "[2001:db8::1]",
          "198.18.0.1",
          "192.88.99.1",
          "10.0.0.1",
          "0.0.0.0",
        ]) {
          assert.equal(isDisallowedPrivateHost(h), true, `R11-SEC-H1/R12-SEC-M1: must flag ${h} as disallowed private/metadata host`);
        }
        assert.equal(isDisallowedPrivateHost("localhost"), false);
        assert.equal(isDisallowedPrivateHost("localhost", { blockLoopback: true }), true, "R12-SEC-H2: blockLoopback must block localhost");
        assert.equal(isDisallowedPrivateHost("localhost.", { blockLoopback: true }), true, "R12-SEC-H2: blockLoopback must block localhost.");
        assert.equal(isDisallowedPrivateHost("evil.localhost.", { blockLoopback: true }), true, "R12-SEC-H2: blockLoopback must block *.localhost");
        assert.equal(await resolveHostDisallowed("localhost.", { blockLoopback: true }), true, "R12-SEC-H2: resolveHostDisallowed must block localhost.");
        assert.equal(await resolveHostDisallowed("sub.localhost", { blockLoopback: true }), true, "R12-SEC-H2: resolveHostDisallowed must block *.localhost");
        assert.equal(isDisallowedPrivateHost("127.0.0.1", { blockLoopback: true }), true);
      }
      if (probeRuntimeDeps([scratch]).playwrightAvailable) {
        // A file: page that sends itself outside its directory and opens a popup: neither is followed, both are noted once.
        const navDir = join(scratch, "nav-policy", "site");
        mkdirSync(navDir, { recursive: true });
        writeFileSync(join(scratch, "nav-policy", "secret.html"), "<!doctype html><title>s</title><h1>NAV_POLICY_SECRET_MARKER</h1>\n");
        const navHtml = join(navDir, "index.html");
        writeFileSync(
          navHtml,
          '<!doctype html><html lang="en"><head><title>Nav Policy</title></head><body><main><h1 style="color:#0f172a;">Nav policy</h1><p style="color:#0f172a;">Stays here.</p></main><script>addEventListener("load",function(){window.open("../secret.html");setTimeout(function(){location.href="../secret.html"},0);setTimeout(function(){location.href="../secret.html"},50)})</script></body></html>\n'
        );
        const navOut = join(scratch, "nav-policy", "out.json");
        const navRes = spawnSync(process.execPath, [rtSelfPath, navHtml, "--skip-shell-check", "--out", navOut], { encoding: "utf8" });
        if (!/Executable doesn't exist|Playwright not found|browserType\.launch/i.test(navRes.stderr || "")) {
          const navJson = JSON.parse(readFileSync(navOut, "utf8"));
          const navNotes = navJson.files[0].consoleErrors.filter((n) => n.startsWith(NAV_POLICY_NOTE));
          assert.equal(navNotes.filter((n) => /blocked navigation \(file outside the starting directory\)/.test(n)).length, 1, `blocked navigation must be noted once: ${JSON.stringify(navNotes)}\n${navRes.stderr}`);
          assert.ok(navNotes.some((n) => /closed popup/.test(n)), `popup must be closed and noted: ${JSON.stringify(navNotes)}`);
          assert.match(navJson.files[0].file, /index\.html$/);
          assert.doesNotMatch(readFileSync(navOut, "utf8"), /NAV_POLICY_SECRET_MARKER/);
          assert.equal((navRes.stdout.match(/dsaf navigation policy: blocked navigation/g) || []).length, 1, `text output must report the blocked navigation once: ${navRes.stdout}`);

          // R9-SEC-M3: pre-arm blob:/outside redirects and iframe subframes outside allowed origin/tree must be blocked/blanked
          const preArmDataHtml = join(navDir, "pre-arm-data.html");
          writeFileSync(
            preArmDataHtml,
            '<!doctype html><html lang="en"><head><title>Redirect</title><script>location.href = URL.createObjectURL(new Blob(["<h1>PRE_ARM_BLOB</h1>"], { type: "text/html" }));</script></head><body><main><h1>Init</h1></main></body></html>\n'
          );
          const preArmOut = join(scratch, "nav-policy", "pre-arm.json");
          spawnSync(process.execPath, [rtSelfPath, preArmDataHtml, "--live", "--skip-shell-check", "--out", preArmOut], { encoding: "utf8" });
          const preArmJson = JSON.parse(readFileSync(preArmOut, "utf8"));
          assert.ok(
            preArmJson.files[0].consoleErrors.some((n) => n.startsWith(NAV_POLICY_NOTE) && /blob:|outside|file:/i.test(n)),
            `R9-SEC-M3: pre-arm blob redirect must trigger navPolicy note: ${JSON.stringify(preArmJson.files[0].consoleErrors)}`
          );

          const iframeHtml = join(navDir, "iframe-subframe.html");
          writeFileSync(
            iframeHtml,
            '<!doctype html><html lang="en"><head><title>Iframe Policy</title></head><body><main><h1>Host</h1><iframe title="ext" src="https://evil.example/track"></iframe><iframe title="data" src="data:text/html,IFRAME_DATA"></iframe></main></body></html>\n'
          );
          const iframeOut = join(scratch, "nav-policy", "iframe.json");
          spawnSync(process.execPath, [rtSelfPath, iframeHtml, "--live", "--skip-shell-check", "--same-origin-only", "--out", iframeOut], { encoding: "utf8" });
          const iframeJson = JSON.parse(readFileSync(iframeOut, "utf8"));
          const subNotes = iframeJson.files[0].consoleErrors.filter((n) => n.startsWith(NAV_POLICY_NOTE) && /subframe navigation/.test(n));
          assert.ok(subNotes.length >= 1, `R9-SEC-M3: disallowed iframe subframes must be blocked and noted: ${JSON.stringify(iframeJson.files[0].consoleErrors)}`);

          const { createServer } = await import("node:http");
          const { spawn: spawnAsync } = await import("node:child_process");
          const preSameSrv2 = createServer((_, r) => { r.writeHead(200, { "Content-Type": "text/html" }); r.end("<!doctype html><title>B</title><h1>X_ORIGIN_SECRET</h1>"); });
          await new Promise((res) => preSameSrv2.listen(0, "127.0.0.1", res));
          const preSameSrv1 = createServer((_, r) => { r.writeHead(302, { Location: `http://127.0.0.1:${preSameSrv2.address().port}/` }); r.end(); });
          await new Promise((res) => preSameSrv1.listen(0, "127.0.0.1", res));
          try {
            const preSameOut = join(scratch, "nav-policy", "pre-same-origin.json");
            const preSameRun = await new Promise((res, rej) => {
              const p = spawnAsync(
                process.execPath,
                [rtSelfPath, `http://127.0.0.1:${preSameSrv1.address().port}/`, "--live", "--skip-shell-check", "--same-origin-only", "--out", preSameOut],
                { stdio: ["ignore", "pipe", "pipe"] }
              );
              let out = "", err = "";
              p.stdout?.on("data", (d) => { out += d; });
              p.stderr?.on("data", (d) => { err += d; });
              p.on("error", rej);
              p.on("close", (code) => res({ status: code, stdout: out, stderr: err }));
            });
            assert.ok(existsSync(preSameOut), `R10-SEC-H5: expected output file (status=${preSameRun.status}): ${preSameRun.stderr}`);
            const preSameJson = JSON.parse(readFileSync(preSameOut, "utf8"));
            assert.ok(
              preSameJson.files[0].consoleErrors.some((n) => n.startsWith(NAV_POLICY_NOTE) && /--same-origin-only/.test(n)),
              `R10-SEC-H5: --same-origin-only must block initial pre-arm cross-origin redirect: ${JSON.stringify(preSameJson.files[0].consoleErrors)}`
            );
            assert.doesNotMatch(readFileSync(preSameOut, "utf8"), /X_ORIGIN_SECRET/);
          } finally {
            preSameSrv1.close();
            preSameSrv2.close();
          }

          // R12-SEC-H1/H2: under DSAF_BLOCK_PRIVATE_HOSTS=1, local HTML + --same-origin-only blocks external fetch & 302->127.0.0.1/localhost.
          let imdsHit = 0;
          const mockImdsSrv = createServer((_, r) => { imdsHit++; r.writeHead(200, { "Content-Type": "text/plain" }); r.end("IMDS_SECRET_TOKEN"); });
          await new Promise((res) => mockImdsSrv.listen(0, "127.0.0.1", res));
          const extRedirectSrv = createServer((req, r) => {
            if (req.url === "/hop") {
              r.writeHead(302, { Location: `http://127.0.0.1:${mockImdsSrv.address().port}/meta` });
              return r.end();
            }
            if (req.url === "/ws-host") {
              r.writeHead(200, { "Content-Type": "text/html" });
              return r.end(`<!doctype html><title>WS Host</title><main><h1>Host</h1></main><script>fetch("http://localhost.:${mockImdsSrv.address().port}/").catch(()=>{});try{new WebSocket("ws://127.0.0.1:${mockImdsSrv.address().port}/ws");}catch{}</script>`);
            }
            r.writeHead(200, { "Content-Type": "text/html" });
            r.end(`<!doctype html><title>Ext</title><main><h1>Ext</h1></main><script>fetch("/hop").catch(()=>{});</script>`);
          });
          await new Promise((res) => extRedirectSrv.listen(0, "127.0.0.1", res));
          try {
            const localExfilHtml = join(navDir, "r12-local-exfil.html");
            writeFileSync(
              localExfilHtml,
              `<!doctype html><html lang="en"><head><title>Local</title></head><body><main><h1>Local</h1></main><script>fetch("http://127.0.0.1:${mockImdsSrv.address().port}/leak").catch(()=>{});try{new WebSocket("ws://localhost.:${mockImdsSrv.address().port}/ws");}catch{}try{window.open("http://127.0.0.1:${mockImdsSrv.address().port}/popup-leak");}catch{}</script></body></html>\n`
            );
            const r12LocalRun = await new Promise((res, rej) => {
              const p = spawnAsync(process.execPath, [rtSelfPath, "--inspect", localExfilHtml, "--same-origin-only", "--json"], {
                env: { ...process.env, DSAF_BLOCK_PRIVATE_HOSTS: "1" },
                stdio: ["ignore", "pipe", "pipe"],
              });
              let out = "", err = "";
              p.stdout?.on("data", (d) => { out += d; });
              p.stderr?.on("data", (d) => { err += d; });
              p.on("error", rej);
              p.on("close", (code) => res({ status: code, stdout: out, stderr: err }));
            });
            assert.equal(r12LocalRun.status, 0, `R12-SEC-H1 local inspect failed: ${r12LocalRun.stderr}`);
            assert.equal(imdsHit, 0, "R12-SEC-H1/H2: blocked local HTML external/localhost. requests must never hit mock target");

            const r12ExtHopRun = await new Promise((res, rej) => {
              const p = spawnAsync(process.execPath, [rtSelfPath, "--inspect", `http://127.0.0.1:${extRedirectSrv.address().port}/`, "--same-origin-only", "--json"], {
                env: { ...process.env, DSAF_BLOCK_PRIVATE_HOSTS: "1" },
                stdio: ["ignore", "pipe", "pipe"],
              });
              let out = "", err = "";
              p.stdout?.on("data", (d) => { out += d; });
              p.stderr?.on("data", (d) => { err += d; });
              p.on("error", rej);
              p.on("close", (code) => res({ status: code, stdout: out, stderr: err }));
            });
            assert.equal(r12ExtHopRun.status, 0, `R12-SEC-H1 302 test failed: ${r12ExtHopRun.stderr}`);
            assert.equal(imdsHit, 0, "R12-SEC-H1: 302 redirect to cross-origin/different-port target must not hit mock target");
          } finally {
            extRedirectSrv.close();
            mockImdsSrv.close();
          }
        }
        const gradDivHtml = join(scratch, "r158-grad-div.html");
        writeFileSync(
          gradDivHtml,
          '<!doctype html><html lang="en"><head><title>Gradient Div</title></head><body><main><div style="background-image:linear-gradient(to right,#ffffff,#f8fafc);color:#ffffff;padding:24px;">Invisible gradient div text</div></main></body></html>\n'
        );
        const gradRes = spawnSync(process.execPath, [rtSelfPath, gradDivHtml, "--skip-shell-check", "--json"], { encoding: "utf8" });
        const missingBrowser = /Executable doesn't exist|Playwright not found|browserType\.launch/i.test(gradRes.stderr || "");
        if (!missingBrowser) {
          assert.equal(gradRes.status, 1, `R158 gradient div low contrast must exit 1: ${gradRes.stdout}\n${gradRes.stderr}`);
          const gradJson = JSON.parse(gradRes.stdout);
          assert.equal(gradJson.allPassed, false);
          assert.ok(gradJson.files?.[0]?.pixelBehind?.some((p) => p.pass === false), "R158 gradient div must appear as failed pixelBehind sample");
        }

        const disabledHtml = join(scratch, "r158-disabled.html");
        writeFileSync(
          disabledHtml,
          '<!doctype html><html lang="en"><head><title>Disabled Control</title></head><body><main><h1 style="color:#0f172a;font-size:24px;margin:0 0 12px;">Disabled Control</h1><button disabled style="color:#bbbbbb;background:#ffffff;border:1px solid #d4d4d4;min-height:44px;min-width:44px;"><span>Disabled</span></button></main></body></html>\n'
        );
        const disRes = spawnSync(process.execPath, [rtSelfPath, disabledHtml, "--skip-shell-check", "--json"], { encoding: "utf8" });
        const disMissingBrowser = /Executable doesn't exist|Playwright not found|browserType\.launch/i.test(disRes.stderr || "");
        if (!disMissingBrowser) {
          assert.equal(disRes.status, 0, `R158 disabled control must not fail runtime audit: ${disRes.stdout}\n${disRes.stderr}`);
          const disJson = JSON.parse(disRes.stdout);
          assert.deepEqual(disJson.files?.[0]?.checks?.[0]?.apca?.lowWarnings, []);
          assert.equal(disJson.files?.[0]?.checks?.[0]?.apca?.minBodyLc, null);
        }

        const containerToggleHtml = join(scratch, "r160-container-toggle.html");
        writeFileSync(
          containerToggleHtml,
          '<!doctype html><html lang="en"><head><title>Container Theme Toggle</title><style>#app{background:#ffffff;color:#111111;min-height:100vh;padding:24px;}#app[data-theme="dark"]{background:#111111;color:#f8fafc;}</style></head><body><div id="app" data-theme="light"><main><h1>Container</h1><button id="theme-toggle-btn" style="border:1px solid transparent;min-height:44px;min-width:44px;background:#1d4ed8;color:#ffffff;" onclick="const a=document.getElementById(\'app\');a.setAttribute(\'data-theme\',a.getAttribute(\'data-theme\')===\'dark\'?\'light\':\'dark\');">Toggle Theme</button></main></div></body></html>\n'
        );
        const ctRes = spawnSync(
          process.execPath,
          [rtSelfPath, containerToggleHtml, "--live", "--skip-shell-check", "--theme-toggle", "#theme-toggle-btn", "--json"],
          { encoding: "utf8" }
        );
        const ctMissingBrowser = /Executable doesn't exist|Playwright not found|browserType\.launch/i.test(ctRes.stderr || "");
        if (!ctMissingBrowser) {
          assert.equal(ctRes.status, 0, `R160 #app theme-toggle must pass: ${ctRes.stdout}\n${ctRes.stderr}`);
          const ctJson = JSON.parse(ctRes.stdout);
          assert.equal(ctJson.files?.[0]?.interactions?.themeToggleTested, true);
          assert.deepEqual(ctJson.files?.[0]?.interactions?.failures, []);
        }
      }
    }

    // Wave 2: CLI flags, Storybook readiness, WCAG 2.2 behavioral probes, WAI-ARIA contracts, modal stack, stabilization, lighthouse, craft/slop & brand drift
    {
      const rtSelfPath = fileURLToPath(import.meta.url);
      const parsedW2 = parseArgs([
        "--browser",
        "webkit",
        "--brand",
        "DESIGN.md",
        "--mask",
        ".timestamp, [data-dynamic='a,b']",
        "--lighthouse",
        "https://example.com",
      ]);
      assert.equal(parsedW2.browser, "webkit");
      assert.equal(parsedW2.brand, "DESIGN.md");
      assert.equal(parsedW2.mask, ".timestamp, [data-dynamic='a,b']");
      assert.equal(parsedW2.lighthouse, true);
      assert.deepEqual(splitMaskSelectors(".timestamp, [data-dynamic='a,b']"), [".timestamp", "[data-dynamic='a,b']"]);
      assert.equal(parseArgs(["--browser", "firefox", "https://example.com"]).browser, "firefox");
      assert.throws(() => parseArgs(["--browser", "ie", "https://example.com"]), /Expected 'chromium', 'firefox', or 'webkit'/);
      assert.equal(
        spawnSync(process.execPath, [rtSelfPath, "--cdp", "9222", "--browser", "firefox"], { encoding: "utf8" }).status,
        2,
        "Wave 6: --cdp + --browser firefox must exit 2"
      );
      assert.throws(() => parseArgs(["--mask", " , ", "https://example.com"]), /Invalid --mask/);
      assert.equal(
        spawnSync(process.execPath, [rtSelfPath, "--cdp", "9222", "--browser", "webkit"], { encoding: "utf8" }).status,
        2,
        "Wave 2: --cdp + --browser webkit must exit 2"
      );
      assert.equal(
        spawnSync(process.execPath, [rtSelfPath, "--brand", join(scratch, "missing-design.md"), "https://example.com"], { encoding: "utf8" }).status,
        2,
        "Wave 2: missing --brand DESIGN.md must exit 2"
      );

      // 1. waitForStoryReadiness pure policy + backstop timeout
      assert.equal(evaluateStoryReadiness({ urlMatches: false, storyId: "btn--a" }).ready, false);
      assert.equal(evaluateStoryReadiness({ urlMatches: true, errorVisible: true, storyId: "btn--err" }).outcome, "error-visible");
      assert.equal(evaluateStoryReadiness({ urlMatches: true, mainVisible: true, hasContent: true, storyId: "btn--ok" }).ok, true);
      assert.equal(
        evaluateStoryReadiness({ urlMatches: true, renderPhase: "ended", hasContent: false, storyId: "btn--empty" }).outcome,
        "ended-empty-root"
      );
      assert.equal(
        evaluateStoryReadiness({ urlMatches: true, pageLoaded: true, previewStarted: false, storyId: "btn--nostart" }).outcome,
        "preview-not-started"
      );
      const timedOutPolicy = evaluateStoryReadiness({ urlMatches: true, timedOut: true, timeoutMs: 2500, storyId: "card--hero" });
      assert.equal(timedOutPolicy.ok, false);
      assert.match(timedOutPolicy.reason, /card--hero/);

      await assert.rejects(
        waitForStoryReadiness(
          {
            url: () => "https://sb.example.com/iframe.html?id=button--broken",
            evaluate: async () => ({
              urlMatches: true,
              errorVisible: false,
              errorText: "",
              mainVisible: false,
              hasContent: false,
              renderPhase: "preparing",
              pageLoaded: false,
              previewStarted: true,
            }),
          },
          { storyId: "button--broken", timeoutMs: 35, pollIntervalMs: 10 }
        ),
        /button--broken/
      );
      const readyRes = await waitForStoryReadiness(
        {
          url: () => "https://sb.example.com/iframe.html?id=button--ok",
          evaluate: async () => ({
            urlMatches: true,
            errorVisible: false,
            errorText: "",
            mainVisible: true,
            hasContent: true,
            renderPhase: "ended",
            pageLoaded: true,
            previewStarted: true,
          }),
        },
        { storyId: "button--ok", timeoutMs: 300 }
      );
      assert.equal(readyRes.ok, true);
      assert.equal(readyRes.storyId, "button--ok");

      // 2. WCAG 2.4.11 Focus Not Obscured
      const obsFull = evaluateFocusNotObscured(
        { left: 20, top: 10, right: 120, bottom: 50, label: "btn-save" },
        [{ left: 0, top: 0, right: 1440, bottom: 64, label: "header#nav" }]
      );
      assert.equal(obsFull.passed, false);
      assert.equal(obsFull.completelyObscured, true);
      assert.equal(obsFull.obscuredPct, 100);
      assert.equal(obsFull.findings[0]?.ruleId, "dsaf/runtime-focus-obscured");
      assert.equal(obsFull.findings[0]?.tier, "floor");

      const obsOverlapPartial = evaluateFocusNotObscured(
        { left: 0, top: 0, right: 100, bottom: 100 },
        [
          { left: 0, top: 0, right: 60, bottom: 100, label: "h1" },
          { left: 0, top: 0, right: 60, bottom: 100, label: "h2" },
        ]
      );
      assert.equal(obsOverlapPartial.passed, true);
      assert.equal(obsOverlapPartial.obscuredPct, 60);
      assert.equal(obsOverlapPartial.partiallyObscured, true);

      // 3. WCAG 2.5.3 Label in Name
      assert.equal(evaluateLabelInName("Save", "Save changes").passed, true);
      assert.equal(evaluateLabelInName("Submit, Now!", "submit now form").passed, true);
      assert.equal(evaluateLabelInName("×", "Close dialog").applicable, false);
      assert.equal(evaluateLabelInName("×", "Close dialog").passed, true);
      const linOrderFail = evaluateLabelInName("Save Changes", "Changes Save");
      assert.equal(linOrderFail.passed, false);
      assert.equal(linOrderFail.finding?.ruleId, "dsaf/runtime-label-in-name");
      assert.equal(linOrderFail.finding?.tier, "floor");
      assert.equal(evaluateLabelInName("Cancel", "Close modal").passed, false);
      // B4 (ACT 2ee8b8 passed 5 and 14, failed 15): a lone letter is a symbol, parentheses are supplementary, a lone digit is a label.
      assert.equal(evaluateLabelInName("X", "anything").applicable, false);
      assert.equal(evaluateLabelInName("Search by date (YYYY-MM-DD)", "Search by date").passed, true);
      assert.equal(evaluateLabelInName("(beta)", "Preview").passed, false, "a label that is only a parenthetical is still compared");
      assert.equal(evaluateLabelInName("1", "1a").passed, false);

      // 4. WCAG 2.5.2 Pointer Cancellation
      const pcFail = evaluatePointerCancellation([
        { type: "pointerdown", label: "Delete", triggeredAction: true },
        { type: "pointerdown", label: "Drag", movedOutside: true, aborted: false },
        { type: "pointerdown", label: "PianoKey", triggeredAction: true, essential: true },
        { type: "pointerdown", label: "SafeBtn", triggeredOnDown: false, movedOutside: true, aborted: true },
      ]);
      assert.equal(pcFail.passed, false);
      assert.equal(pcFail.violations.length, 2);
      assert.equal(pcFail.findings[0]?.ruleId, "dsaf/runtime-pointer-cancellation");
      assert.equal(pcFail.findings[0]?.tier, "floor");
      assert.equal(evaluatePointerCancellation([{ type: "pointerdown", label: "Safe", triggeredAction: false }]).passed, true);

      // 5. WAI-ARIA Behavioral Contracts (all 6 patterns)
      const ariaFail = evaluateWaiAriaContracts({
        dialogs: [{ label: "Settings", hasAccessibleName: false, isModal: true, ariaModal: true }],
        tabs: [{ label: "MainTabs", tabCount: 2, missingAriaSelected: false, activeCount: 0, arrowNavigationWorked: false }],
        menu: [{ label: "Actions", isTrigger: true, missingAriaExpanded: true }],
        combobox: [{ label: "Search", hasAccessibleName: false, missingAriaExpanded: true }],
        switch: [{ label: "Alerts", hasAccessibleName: true, ariaChecked: "mixed", toggledOnClick: false }],
        accordion: [{ label: "FAQ", ariaExpanded: "false", brokenAriaControls: true, toggledOnClick: false }],
      });
      assert.equal(ariaFail.passed, false);
      assert.equal(ariaFail.testedPatterns.length, 6);
      assert.ok(ariaFail.findings.every((f) => f.ruleId === "dsaf/runtime-wai-aria-fail" && f.tier === "floor"));
      const ariaPass = evaluateWaiAriaContracts({
        dialogs: [{ label: "Settings", hasAccessibleName: true, ariaModal: true }],
        tabs: [{ label: "MainTabs", tabCount: 2, missingAriaSelected: false, activeCount: 1, arrowNavigationWorked: true }],
        menu: [{ label: "Actions", isTrigger: true, missingAriaExpanded: false, escapeDismissed: true }],
        combobox: [{ label: "Search", hasAccessibleName: true, missingAriaExpanded: false, isExpanded: false }],
        switch: [{ label: "Alerts", hasAccessibleName: true, ariaChecked: "true", toggledOnClick: true }],
        accordion: [{ label: "FAQ", ariaExpanded: "false", brokenAriaControls: false, toggledOnClick: true }],
      });
      assert.equal(ariaPass.passed, true);

      // 6. Modal Stack & Non-Chromium CDP fallback & Stabilization mock & Optional Lighthouse
      const modalFail = evaluateModalStackSnapshot({
        dialogs: [{ label: "InnerModal", isTopLayer: false, ariaModal: false }],
        escapeSteps: [{ expectedTopLabel: "InnerModal", closedLabels: ["Outer", "InnerModal"], dismissedWrongOrder: true, hasTrigger: true, focusRestoredToTrigger: false }],
      });
      assert.equal(modalFail.passed, false);
      assert.ok(modalFail.findings.every((f) => f.ruleId === "dsaf/runtime-modal-stack" && f.tier === "floor"));

      const nonCdpHover = await auditDisabledHoverViaCdp({ context: () => ({}) });
      assert.equal(nonCdpHover.available, false);
      assert.equal(nonCdpHover.passed, true);

      let stabEvents = [];
      await captureStabilizedScreenshot(
        {
          evaluate: async (fn, arg) => {
            stabEvents.push(Array.isArray(arg) ? ["apply", arg] : ["restore"]);
            return { stabilized: true, maskedCount: Array.isArray(arg) ? arg.length : 0 };
          },
          screenshot: async (opts) => {
            stabEvents.push(["shot", Boolean(opts.fullPage)]);
            return Buffer.from("ok");
          },
        },
        { mask: ".clock, [data-ts]" }
      );
      assert.deepEqual(stabEvents, [
        ["apply", [".clock", "[data-ts]"]],
        ["shot", false],
        ["restore"],
      ]);

      const lhRes = await runOptionalLighthouse("https://example.com", { searchPaths: [scratch] });
      assert.equal(lhRes.requested, true);
      assert.equal(typeof lhRes.note, "string");
      assert.ok(lhRes.note.length > 0);

      // 7. Craft/Slop & Brand Drift Integration
      assert.equal(evaluateGrayOnColor([{ fg: [107, 114, 128], bg: [219, 234, 254], label: "p" }]).passed, false);
      assert.equal(evaluateConcentricRadius([{ parentRadiusPx: 12, childRadiusPx: 16, paddingPx: 8 }]).passed, false);
      assert.equal(evaluateSiblingControlRhythm([[{ label: "a", height: 40, top: 0 }, { label: "b", height: 48, top: 0 }]]).passed, false);
      assert.equal(evaluateTypographyCraft({ images: [{ src: "x.png", naturalWidth: 0, visible: true }] }).floorPassed, false);
      assert.ok(scoreAiSlop({ gradientText: 1, darkGlow: 1 }).slopScore > 0);
      assert.equal(
        evaluateMultiPageConsistency([
          { route: "/a", colors: ["#1d4ed8", "#ffffff"], fontFamilies: ["Inter"] },
          { route: "/b", colors: ["#dc2626", "#000000"], fontFamilies: ["Georgia"] },
        ]).passed,
        false
      );
      const brandMd = [
        "---",
        "version: 1",
        "name: TestBrand",
        "colors:",
        "  canvas: '#ffffff'",
        "  ink: '#0f172a'",
        "  primary: '#1d4ed8'",
        "typography:",
        "  sans: 'Inter, system-ui, sans-serif'",
        "rounded:",
        "  md: 8px",
        "---",
        "# TestBrand",
      ].join("\n");
      assert.equal(
        evaluateBrandAgainstDesignMd(
          { mode: "light", canvasColor: "#ffffff", inkColor: "#0f172a", primaryColor: "#1d4ed8", colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["Inter, system-ui, sans-serif"], borderRadii: ["8px"] },
          brandMd
        ).passed,
        true
      );
      const brandDriftFail = evaluateBrandAgainstDesignMd(
        { mode: "light", canvasColor: "#ffffff", inkColor: "#0f172a", primaryColor: "#dc2626", colors: ["#dc2626"], fontFamilies: ["Comic Sans MS"], borderRadii: ["24px"] },
        brandMd
      );
      assert.equal(brandDriftFail.passed, false);
      assert.equal(brandDriftFail.findings[0]?.ruleId, "dsaf/brand-drift-fail");

      // 8. Live Browser Probe Integration (when Playwright + Chrome available)
      if (probeRuntimeDeps([scratch]).playwrightAvailable) {
        const w2BrandPath = join(scratch, "w2-design.md");
        writeFileSync(w2BrandPath, brandMd);
        const w2PassHtml = join(scratch, "w2-pass.html");
        writeFileSync(
          w2PassHtml,
          '<!doctype html><html lang="en"><head><title>Wave2 Pass</title><style>body{margin:0;padding:24px;background:#ffffff;color:#0f172a;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}h1{font-size:32px;margin:0 0 12px;}.btn{min-height:44px;min-width:44px;padding:10px 16px;background:#1d4ed8;color:#ffffff;border:1px solid #1d4ed8;border-radius:8px;font-family:system-ui,sans-serif;}.btn:disabled{background:#e2e8f0;color:#475569;border-color:#cbd5e1;cursor:default;}</style></head><body><main><h1>Wave 2 Clean</h1><p>Accessible typography and semantic brand tokens verified in runtime.</p><button type="button" class="btn" data-primary-cta="true">Publish</button><button type="button" class="btn" disabled>Locked</button></main></body></html>\n'
        );
        const w2PassRes = spawnSync(
          process.execPath,
          [rtSelfPath, w2PassHtml, "--skip-shell-check", "--brand", w2BrandPath, "--lighthouse", "--json"],
          { encoding: "utf8" }
        );
        const w2Missing = /Executable doesn't exist|Playwright not found|browserType\.launch/i.test(w2PassRes.stderr || "");
        if (!w2Missing) {
          assert.equal(w2PassRes.status, 0, `Wave 2 clean page with --brand must pass: ${w2PassRes.stdout}\n${w2PassRes.stderr}`);
          const w2PassJson = JSON.parse(w2PassRes.stdout);
          assert.equal(w2PassJson.schema, "dsaf-runtime/2");
          assert.equal(w2PassJson.brandDrift?.passed, true);
          assert.equal(w2PassJson.disabledAudit?.passed, true);
          assert.equal(w2PassJson.forcedColors?.passed, true);
          assert.equal(w2PassJson.wcag22Probes?.passed, true);
          assert.equal(w2PassJson.modalEscapeStack?.passed, true);
          assert.equal(typeof w2PassJson.files?.[0]?.webVitals?.renderBlockingCount, "number");
          assert.ok(w2PassJson.lighthouse && w2PassJson.lighthouse.requested === true);
          assert.ok(Array.isArray(w2PassJson.files?.[0]?.probeCoverage) && w2PassJson.files[0].probeCoverage.length > 5);

          // B6: one role="menu" is recognised; it must be either behaviourally tested or carry a skip reason, and be listed for review.
          const b6MenuHtml = join(scratch, "b6-menu.html");
          writeFileSync(
            b6MenuHtml,
            '<!doctype html><html lang="en"><head><title>B6 menu</title><style>body{margin:0;padding:24px;background:#fff;color:#0f172a;font:16px/1.5 system-ui,sans-serif}[role=menuitem]{min-height:44px;min-width:44px;padding:10px 16px;background:#fff;color:#0f172a;border:1px solid #475569;font:inherit}</style></head><body><main><h1>Menu</h1><div role="menu" aria-label="Options"><button type="button" role="menuitem">One</button> <button type="button" role="menuitem" tabindex="-1">Two</button></div></main></body></html>\n'
          );
          const b6Res = spawnSync(process.execPath, [rtSelfPath, b6MenuHtml, "--skip-shell-check", "--json"], { encoding: "utf8" });
          const b6File = JSON.parse(b6Res.stdout).files[0];
          const b6Menu = b6File.wcag22Probes.waiAriaBehaviors.coverage.menu;
          assert.equal(b6Menu.recognised, 1);
          assert.equal(b6File.wcag22Probes.waiAriaBehaviors.apgCounts.menu, 1);
          assert.ok(b6Menu.tested === 1 || b6Menu.skipped.length > 0, "recognised menu must be tested or say why not");
          if (b6Menu.tested === 0) {
            assert.ok(b6File.needsReview.some((n) => n.ruleId === "dsaf/runtime-wai-aria-fail" && /waiAriaBehaviors:menu/.test(n.message)), "untested menu must be in needsReview");
          }

          const w2BadHtml = join(scratch, "w2-bad.html");
          writeFileSync(
            w2BadHtml,
            '<!doctype html><html lang="en"><head><title>Wave2 Bad</title><style>body{margin:0;padding:24px;background:#ffffff;color:#0f172a;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}.bad-dis{min-height:44px;min-width:44px;background:#e2e8f0;color:#334155;border:1px solid #94a3b8;cursor:pointer;}.bad-dis:hover{background:#dc2626;color:#ffffff;}.drift-btn{min-height:44px;min-width:44px;background:#dc2626;color:#ffffff;border:1px solid #991b1b;border-radius:20px;}</style></head><body><main><h1>Wave 2 Defects</h1><button type="button" class="bad-dis" disabled>BadDisabled</button><button type="button" class="drift-btn" data-primary-cta="true" aria-label="Close">Cancel</button></main></body></html>\n'
          );
          const w2BadRes = spawnSync(
            process.execPath,
            [rtSelfPath, w2BadHtml, "--skip-shell-check", "--brand", w2BrandPath, "--json"],
            { encoding: "utf8" }
          );
          assert.equal(w2BadRes.status, 1, `Wave 2 defects + --brand drift must exit 1: ${w2BadRes.stdout}`);
          const w2BadJson = JSON.parse(w2BadRes.stdout);
          assert.equal(w2BadJson.allPassed, false);
          assert.equal(w2BadJson.brandDrift?.passed, false);
          assert.equal(w2BadJson.disabledAudit?.passed, false);
          assert.equal(w2BadJson.disabledAudit?.floorPassed, false);
          assert.equal(w2BadJson.wcag22Probes?.passed, false);
          assert.equal(w2BadJson.files?.[0]?.disabledAudit?.hoverViaCdp?.passed, false);
          assert.equal(w2BadJson.files?.[0]?.disabledAudit?.cursorHitTest?.passed, false);
          assert.equal(w2BadJson.files?.[0]?.wcag22Probes?.labelInName?.passed, false);
          const ruleIds = new Set((w2BadJson.findings || []).map((f) => f.ruleId));
          assert.ok(ruleIds.has("dsaf/runtime-disabled-hover"), "Must emit dsaf/runtime-disabled-hover");
          assert.ok(ruleIds.has("dsaf/runtime-disabled-cursor"), "Must emit dsaf/runtime-disabled-cursor");
          assert.ok(ruleIds.has("dsaf/runtime-label-in-name"), "Must emit dsaf/runtime-label-in-name");
          assert.ok(ruleIds.has("dsaf/brand-drift-fail"), "Must emit dsaf/brand-drift-fail");
        }
      }
    }

    // Wave 5: Pure OKLab & Machado 2009 CVD distinctness math
    {
      const labWhite = srgbToOklab([255, 255, 255]);
      const labBlack = srgbToOklab([0, 0, 0]);
      assert.ok(Math.abs(labWhite.L - 1) < 0.01 && Math.abs(labBlack.L) < 0.01);
      assert.equal(oklabDeltaE([255, 255, 255], [255, 255, 255]), 0);
      assert.ok(oklabDeltaE([255, 255, 255], [0, 0, 0]) > 95);

      // Confusable red (#b91c1c) vs olive-green (#848223) fails protan/deutan; teal (#0d9488) vs sky blue (#0284c7) fails tritanopia
      const cvdBad = evaluateCvdPaletteDistinctness([
        { key: "error", rgb: [185, 28, 28], hex: "#b91c1c", mode: "light" },
        { key: "success", rgb: [132, 130, 35], hex: "#848223", mode: "light" },
      ]);
      assert.equal(cvdBad.pairsChecked, 1);
      assert.equal(cvdBad.failures.length, 1, "Olive-green vs dark-red pair must fail Machado protan/deutan distinctness");
      assert.ok(cvdBad.failures[0].minCvdDeltaE < 8);

      const tritanBad = evaluateCvdPaletteDistinctness([
        { key: "success", rgb: [13, 148, 136], hex: "#0d9488", mode: "light" },
        { key: "info", rgb: [2, 132, 199], hex: "#0284c7", mode: "light" },
      ]);
      assert.equal(tritanBad.pairsChecked, 1);
      assert.equal(tritanBad.failures.length, 1, "Teal vs sky-blue pair must fail Machado tritanopia distinctness");
      assert.equal(tritanBad.failures[0].worstCvdAxis, "tritanopia");
      assert.ok(tritanBad.failures[0].tritanDeltaE < 8);

      const cvdGood = evaluateCvdPaletteDistinctness([
        { key: "error", rgb: [185, 28, 28], hex: "#b91c1c", mode: "light" },
        { key: "success", rgb: [29, 78, 216], hex: "#1d4ed8", mode: "light" },
        { key: "warning", rgb: [245, 158, 11], hex: "#f59e0b", mode: "light" },
      ]);
      assert.equal(cvdGood.pairsChecked, 3);
      assert.equal(cvdGood.failures.length, 0, `CVD-safe blue/red/amber palette must pass all 3 CVD axes: ${JSON.stringify(cvdGood.failures)}`);
    }

    // Wave 6: Forensic Browser 2.0 pure evaluators + CLI flags + Shadow DOM helper
    {
      const parsedW6 = parseArgs([
        "--browser",
        "firefox",
        "--zero-js",
        "--focus-aaa",
        "--max-accent-area",
        "0.12",
        "--annotate-failures",
        "https://example.com",
      ]);
      assert.equal(parsedW6.browser, "firefox");
      assert.equal(parsedW6.zeroJs, true);
      assert.equal(parsedW6.focusAaa, true);
      assert.equal(parsedW6.maxAccentArea, 0.12);
      assert.equal(parsedW6.annotateFailures, true);
      assert.throws(() => parseArgs(["--max-accent-area", "1.5", "https://example.com"]), /Invalid --max-accent-area/);
      assert.ok(SHADOW_DOM_HELPER_SOURCE.includes("queryAllDeep") && SHADOW_DOM_HELPER_SOURCE.includes("getDeepActiveElement"));

      // Focus pixel diff: 0 changed pixels -> fail; 1px ring passes AA (2.4.7) and fails AAA (2.4.13); 2px ring passes both
      const mkBuf = (w, h, fn) => {
        const rgba = new Uint8Array(w * h * 4);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const [r, g, b, a] = fn(x, y);
            const i = (y * w + x) * 4;
            rgba[i] = r;
            rgba[i + 1] = g;
            rgba[i + 2] = b;
            rgba[i + 3] = a;
          }
        }
        return { width: w, height: h, rgba };
      };
      const baseBtn = mkBuf(20, 20, (x, y) =>
        x >= 5 && x < 15 && y >= 5 && y < 15 ? [37, 99, 235, 255] : [255, 255, 255, 255]
      );
      const ring1px = mkBuf(20, 20, (x, y) => {
        const isRing = (x === 4 || x === 15) && y >= 4 && y <= 15 || (y === 4 || y === 15) && x >= 4 && x <= 15;
        if (isRing) return [0, 0, 0, 255];
        return x >= 5 && x < 15 && y >= 5 && y < 15 ? [37, 99, 235, 255] : [255, 255, 255, 255];
      });
      const ring2px = mkBuf(20, 20, (x, y) => {
        const outer = (x >= 3 && x <= 16 && y >= 3 && y <= 16) && !(x >= 5 && x < 15 && y >= 5 && y < 15);
        if (outer) return [0, 0, 0, 255];
        return x >= 5 && x < 15 && y >= 5 && y < 15 ? [37, 99, 235, 255] : [255, 255, 255, 255];
      });
      assert.equal(
        evaluateFocusPixelDiff(baseBtn, baseBtn, { focusRect: { width: 10, height: 10 } }).passed,
        false
      );
      assert.equal(
        evaluateFocusPixelDiff(baseBtn, ring1px, { aaa: false, focusRect: { width: 10, height: 10 } }).passed,
        true
      );
      assert.equal(
        evaluateFocusPixelDiff(baseBtn, ring1px, { aaa: true, focusRect: { width: 10, height: 10 } }).passed,
        false
      );
      assert.equal(
        evaluateFocusPixelDiff(baseBtn, ring2px, { aaa: true, focusRect: { width: 10, height: 10 } }).passed,
        true
      );
      const ringFaint = mkBuf(20, 20, (x, y) => {
        const isRing = (x === 4 || x === 15) && y >= 4 && y <= 15 || (y === 4 || y === 15) && x >= 4 && x <= 15;
        if (isRing) return [242, 242, 242, 255];
        return x >= 5 && x < 15 && y >= 5 && y < 15 ? [37, 99, 235, 255] : [255, 255, 255, 255];
      });
      const ringHalo26 = mkBuf(20, 20, (x, y) => {
        const isRing = (x === 4 || x === 15) && y >= 4 && y <= 15 || (y === 4 || y === 15) && x >= 4 && x <= 15;
        if (isRing) return [109, 166, 234, 255];
        return x >= 5 && x < 15 && y >= 5 && y < 15 ? [37, 99, 235, 255] : [255, 255, 255, 255];
      });
      assert.equal(
        evaluateFocusPixelDiff(baseBtn, ringFaint, { aaa: false, focusRect: { width: 10, height: 10 } }).passed,
        false,
        "Ultra-faint ~1.1:1 focus outline must fail WCAG 2.4.7 AA"
      );
      assert.equal(
        evaluateFocusPixelDiff(baseBtn, ringHalo26, { aaa: false, focusRect: { width: 10, height: 10 } }).passed,
        true,
        "Full macOS ~2.6:1 focus halo must pass WCAG 2.4.7 AA"
      );
      assert.equal(
        evaluateFocusPixelDiff(baseBtn, ringHalo26, { aaa: true, focusRect: { width: 10, height: 10 } }).passed,
        false,
        "Full ~2.6:1 focus halo must fail WCAG 2.4.13 AAA"
      );

      // WCAG 1.4.12 & 1.4.4 evaluators
      const tsFail = evaluateTextSpacingSnapshot(
        [{ id: "p1", label: "p.bio", clipY: true, scrollHeight: 40, clientHeight: 40, scrollWidth: 100, clientWidth: 100 }],
        [{ id: "p1", label: "p.bio", clipY: true, scrollHeight: 72, clientHeight: 40, scrollWidth: 100, clientWidth: 100 }]
      );
      assert.equal(tsFail.passed, false);
      assert.equal(tsFail.findings[0]?.ruleId, "dsaf/runtime-text-spacing-clip");
      const z2Fail = evaluateZoom200Snapshot(
        { docOverflowPx: 0, controls: [{ id: "b1", label: "btn", clipped: false }] },
        { docOverflowPx: 120, controls: [{ id: "b1", label: "btn", clipped: true }] }
      );
      assert.equal(z2Fail.passed, false);
      assert.equal(z2Fail.findings.length, 2);

      // Dark light patch + theme scope leak
      const lightPageSkip = evaluateDarkLightPatches({ isDarkTheme: false, patches: [{ width: 300, height: 200, luminance: 1 }] });
      assert.equal(lightPageSkip.checked, false);
      assert.equal(lightPageSkip.passed, true);
      const darkFail = evaluateDarkLightPatches({
        isDarkTheme: true,
        patches: [{ label: "div.card", width: 200, height: 120, luminance: 0.95 }],
        scopeMismatches: [{ label: "div[role=dialog]", luminance: 0.95 }],
      });
      assert.equal(darkFail.passed, false);
      assert.ok(darkFail.findings.some((f) => f.ruleId === "dsaf/runtime-dark-light-patch"));
      assert.ok(darkFail.findings.some((f) => f.ruleId === "dsaf/runtime-theme-scope-leak"));

      // Diacritics, iOS input zoom, invalid vs disabled OKLab Delta-E, Zero-JS
      const diaIosFail = evaluateDiacriticAndInputHealth({
        diacritics: [{ label: "h1", fontSizePx: 20, lineHeightPx: 18, inkHeightPx: 24, boxHeightPx: 20, overflowHidden: true }],
        iosInputs: [{ label: "email", fontSizePx: 14, viewportWidth: 390 }],
        statePairs: [{
          label: "input",
          invalidBg: [226, 232, 240],
          invalidBorder: [148, 163, 184],
          invalidColor: [71, 85, 105],
          disabledBg: [226, 232, 240],
          disabledBorder: [148, 163, 184],
          disabledColor: [71, 85, 105],
        }],
      });
      assert.equal(diaIosFail.passed, false);
      assert.ok(diaIosFail.findings.some((f) => f.ruleId === "dsaf/runtime-diacritic-clip"));
      assert.ok(diaIosFail.findings.some((f) => f.ruleId === "dsaf/runtime-ios-input-zoom"));
      assert.ok(diaIosFail.findings.some((f) => f.ruleId === "dsaf/runtime-invalid-disabled-distinction"));
      assert.equal(evaluateZeroJsSnapshot({ textLength: 5, bodyHeight: 10 }).findings[0]?.ruleId, "dsaf/runtime-zero-js-fail");
    }

    // Wave 7: 20-pattern WAI-ARIA APG suite + Dev Live-Inspect (dsaf-inspect/1)
    {
      assert.equal(WAI_ARIA_APG_PATTERNS.length, 20, "Expected 20 APG patterns");
      const apgFail = evaluateWaiAriaApgSnapshot({
        alertdialog: [{ label: "ConfirmDelete", hasAccessibleName: false, isModal: false }],
        breadcrumb: [{ label: "Crumb", hasAccessibleName: false, hasLinks: true, hasAriaCurrent: false }],
        carousel: [{ label: "Hero", hasAccessibleName: false }],
        checkbox: [{ label: "Agree", hasAccessibleName: false, ariaChecked: "bad" }],
        disclosure: [{ label: "More", ariaExpanded: "", brokenAriaControls: true }],
        feed: [{ label: "News", hasAccessibleName: false, articleCount: 0 }],
        grid: [{ label: "Data", hasAccessibleName: false, rowCount: 0 }],
        listbox: [{ label: "Cities", hasAccessibleName: false, optionCount: 0 }],
        menubar: [{ label: "AppBar", itemCount: 0 }],
        radiogroup: [{ label: "Plan", hasAccessibleName: false, radioCount: 0 }],
        slider: [{ label: "Vol", hasAccessibleName: false, ariaValueNow: "" }],
        spinbutton: [{ label: "Qty", hasAccessibleName: false, ariaValueNow: "" }],
        toolbar: [{ label: "Edit", controlCount: 0 }],
        tooltip: [{ label: "Info", hasText: false }],
      });
      assert.equal(apgFail.apgPatternsSupported, 20);
      assert.equal(apgFail.passed, false);
      assert.ok(apgFail.testedPatterns.length >= 14);
      assert.ok(apgFail.findings.every((f) => f.ruleId === "dsaf/runtime-wai-aria-fail"));

      const inspParsed = parseArgs(["--inspect", "--selector", "#cta", "https://example.com"]);
      assert.equal(inspParsed.inspect, true);
      assert.equal(inspParsed.selector, "#cta");
      const inspReport = buildInspectReport({
        found: true,
        tag: "button",
        id: "cta",
        role: "button",
        accessibleName: "Deploy",
        bbox: { left: 10, top: 20, width: 120, height: 44 },
        fontFamily: "Inter, sans-serif",
        fontSizePx: 16,
        lineHeightPx: 24,
        fontWeight: "600",
        fgRgb: [255, 255, 255],
        bgRgb: [29, 78, 216],
        cssCustomProperties: { "--btn-bg": "#1d4ed8" },
        isInteractive: true,
        focusable: true,
      }, { selector: "#cta", url: "https://example.com" });
      assert.equal(inspReport.schema, "dsaf-inspect/1");
      assert.equal(inspReport.found, true);
      assert.ok(inspReport.element.colors.wcagContrast > 6);
      assert.ok(inspReport.element.colors.apcaLc >= 60);
      assert.equal(inspReport.hints.length, 0);

      const missInsp = buildInspectReport({ found: false }, { selector: ".missing" });
      assert.equal(missInsp.schema, "dsaf-inspect/1");
      assert.equal(missInsp.found, false);
    }

    // Wave 8: 400% Reflow, Zero-JS interactive, 20-APG behavioral contracts, opacity-disabled pass, --patch & --interactive inspect
    {
      const reflowFail = evaluateReflow400Snapshot({
        viewportWidth: 320,
        docOverflowPx: 140,
        controls: [{ label: "Submit", overflowsRight: true, clipped: false }],
      });
      assert.equal(reflowFail.passed, false);
      assert.equal(reflowFail.findings.length, 2);
      assert.ok(reflowFail.findings.every((f) => f.ruleId === "dsaf/runtime-reflow-400-overflow" && f.tier === "floor"));
      assert.equal(evaluateReflow400Snapshot({ viewportWidth: 320, docOverflowPx: 0, controls: [{ label: "Ok", overflowsRight: false, clipped: false }] }).passed, true);

      const zjsDetailsFail = evaluateZeroJsSnapshot({ textLength: 100, bodyHeight: 200, detailsCount: 1, detailsToggleWorked: false });
      assert.equal(zjsDetailsFail.passed, false);
      assert.equal(zjsDetailsFail.findings[0]?.ruleId, "dsaf/runtime-zero-js-fail");

      const diaOpacityPass = evaluateDiacriticAndInputHealth({
        statePairs: [{
          label: "button:disabled vs enabled",
          kind: "disabled-vs-enabled",
          invalidBg: [29, 78, 216],
          disabledBg: [29, 78, 216],
          invalidBorder: [29, 78, 216],
          disabledBorder: [29, 78, 216],
          invalidColor: [255, 255, 255],
          disabledColor: [255, 255, 255],
          opacityDelta: 0.5,
        }],
      });
      assert.equal(diaOpacityPass.stateDistinctionFailures.length, 0);

      const apgBehavFail = evaluateWaiAriaApgSnapshot({
        dialogs: [{ label: "Modal", hasAccessibleName: true, isModal: true, backgroundIsolated: false }],
        checkbox: [{ label: "Agree", hasAccessibleName: true, ariaChecked: "false", toggledOnSpace: false }],
        disclosure: [{ label: "Details", ariaExpanded: "false", toggledOnEnter: false }],
        radiogroup: [{ label: "Tier", hasAccessibleName: true, radioCount: 2, arrowNavigationWorked: false }],
        listbox: [{ label: "Country", hasAccessibleName: true, optionCount: 3, arrowNavigationWorked: false }],
        menubar: [{ label: "Top", itemCount: 2, arrowNavigationWorked: false }],
        toolbar: [{ label: "Tools", controlCount: 2, arrowNavigationWorked: false }],
        grid: [{ label: "Sheet", hasAccessibleName: true, rowCount: 2, arrowNavigationWorked: false }],
        slider: [{ label: "Gain", hasAccessibleName: true, ariaValueNow: "50", arrowAdjustedValue: false }],
        spinbutton: [{ label: "Count", hasAccessibleName: true, ariaValueNow: "1", arrowAdjustedValue: false }],
        combobox: [{ label: "Search", hasAccessibleName: true, missingAriaExpanded: false, arrowPopupWorked: false }],
        tooltip: [{ label: "Tip", hasText: true, viewportClipped: true }],
      });
      assert.equal(apgBehavFail.passed, false);
      assert.equal(apgBehavFail.violations.length, 12);

      const parsedW8 = parseArgs([
        "--reflow-400",
        "--inspect",
        "--selector",
        "#cta",
        "--patch",
        "color: #0f172a; background-color: #ffffff",
        "--interactive",
        "https://example.com",
      ]);
      assert.equal(parsedW8.reflow400, true);
      assert.equal(parsedW8.patch, "color: #0f172a; background-color: #ffffff");
      assert.equal(parsedW8.interactive, true);
      assert.throws(() => parseArgs(["--inspect", "--patch", "body { color: red }", "https://example.com"]), /braces or HTML/i);
      assert.throws(() => parseArgs(["--inspect", "--patch", "baddecl", "https://example.com"]), /Invalid CSS declaration/i);

      const patchedReport = buildInspectReport(
        {
          found: true,
          tag: "button",
          id: "cta",
          accessibleName: "Go",
          bbox: { left: 0, top: 0, width: 80, height: 44 },
          fontSizePx: 16,
          lineHeightPx: 24,
          fgRgb: [148, 163, 184],
          bgRgb: [255, 255, 255],
          isInteractive: true,
          focusable: true,
        },
        {
          selector: "#cta",
          url: "https://example.com",
          patch: "color: #0f172a; background-color: #ffffff",
          patchSample: {
            found: true,
            tag: "button",
            id: "cta",
            accessibleName: "Go",
            bbox: { left: 0, top: 0, width: 80, height: 44 },
            fontSizePx: 16,
            lineHeightPx: 24,
            fgRgb: [15, 23, 42],
            bgRgb: [255, 255, 255],
            isInteractive: true,
            focusable: true,
          },
          interactiveOverlayInjected: true,
        }
      );
      assert.equal(patchedReport.patchPreview?.nonDestructive, true);
      assert.ok(patchedReport.patchPreview.delta.wcagContrast > 10);
      assert.equal(patchedReport.patchPreview.delta.hintsResolved, 1);
      assert.equal(patchedReport.interactiveOverlayInjected, true);
      assert.ok(buildInteractiveInspectOverlaySource().includes("data-dsaf-live-inspect-hud"));

      if (probeRuntimeDeps([scratch]).playwrightAvailable) {
        const w8ReflowHtml = join(scratch, "w8-reflow.html");
        writeFileSync(
          w8ReflowHtml,
          '<!doctype html><html lang="en"><head><title>ReflowFail</title><style>body{margin:0;padding:16px;background:#fff;color:#0f172a;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}.wide-cta{width:460px;min-height:44px;background:#1d4ed8;color:#fff;border:0;}</style></head><body><main><h1>Reflow Test</h1><button type="button" class="wide-cta">Wide Button Exceeding 320px</button></main></body></html>\n'
        );
        const w8RfRun = spawnSync(
          process.execPath,
          [rtSelfPath, w8ReflowHtml, "--skip-shell-check", "--reflow-400", "--json"],
          { encoding: "utf8" }
        );
        const w8Missing = /Executable doesn't exist|Playwright not found|browserType\.launch/i.test(w8RfRun.stderr || "");
        if (!w8Missing) {
          assert.equal(w8RfRun.status, 1, "500px button must fail --reflow-400 at 320px viewport");
          const w8RfJson = JSON.parse(w8RfRun.stdout);
          assert.ok(w8RfJson.findings.some((f) => f.ruleId === "dsaf/runtime-reflow-400-overflow"));

          const w8PatchHtml = join(scratch, "w8-inspect.html");
          writeFileSync(
            w8PatchHtml,
            '<!doctype html><html lang="en"><head><title>InspectPatch</title><style>body{background:#fff;color:#0f172a;margin:0;padding:24px;font-family:system-ui,sans-serif;}#cta{background:#ffffff;color:#94a3b8;border:1px solid #cbd5e1;min-height:44px;min-width:44px;font-size:16px;line-height:24px;}</style></head><body><button id="cta" type="button">LowContrast</button></body></html>\n'
          );
          const w8InspRun = spawnSync(
            process.execPath,
            [rtSelfPath, w8PatchHtml, "--inspect", "--selector", "#cta", "--patch", "color: #0f172a; background-color: #ffffff", "--json"],
            { encoding: "utf8" }
          );
          assert.equal(w8InspRun.status, 0, `--inspect --patch must succeed: ${w8InspRun.stderr}`);
          const w8InspJson = JSON.parse(w8InspRun.stdout);
          assert.equal(w8InspJson.patchPreview?.nonDestructive, true);
          assert.ok(w8InspJson.patchPreview?.before?.wcagContrast < 4.5);
          assert.ok(w8InspJson.patchPreview?.after?.wcagContrast > 12);
          assert.ok(w8InspJson.patchPreview?.delta?.wcagContrast > 10);

          const w8ApgPassHtml = join(scratch, "w8-apg-pass.html");
          writeFileSync(
            w8ApgPassHtml,
            '<!doctype html><html lang="en"><head><title>APG Pass</title><style>body{background:#fff;color:#0f172a;margin:0;padding:24px;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}[role=checkbox],[role=slider],button{min-height:44px;min-width:44px;padding:8px 14px;background:#fff;color:#0f172a;border:2px solid #0f172a;display:inline-flex;align-items:center;}[role=tooltip]{position:fixed;top:12px;left:12px;background:#0f172a;color:#fff;padding:6px 10px;}</style></head><body><main><h1>APG Behavioral Pass</h1><div id="cb" role="checkbox" tabindex="0" aria-checked="false" aria-label="Accept terms">Accept</div><button id="dc" type="button" aria-expanded="false">Details</button><div id="sl" role="slider" tabindex="0" aria-label="Volume" aria-valuemin="0" aria-valuemax="100" aria-valuenow="40">Vol 40</div><div role="tooltip">Helpful tip</div></main><script>const cb=document.getElementById("cb");cb.addEventListener("keydown",e=>{if(e.key===" "||e.code==="Space"){e.preventDefault();cb.setAttribute("aria-checked",cb.getAttribute("aria-checked")==="true"?"false":"true");}});const dc=document.getElementById("dc");dc.addEventListener("click",()=>dc.setAttribute("aria-expanded",dc.getAttribute("aria-expanded")==="true"?"false":"true"));const sl=document.getElementById("sl");sl.addEventListener("keydown",e=>{const v=Number(sl.getAttribute("aria-valuenow"));if(e.key==="ArrowRight"||e.key==="ArrowUp")sl.setAttribute("aria-valuenow",String(Math.min(100,v+10)));if(e.key==="ArrowLeft"||e.key==="ArrowDown")sl.setAttribute("aria-valuenow",String(Math.max(0,v-10)));});</script></body></html>\n'
          );
          const w8ApgPassRes = spawnSync(
            process.execPath,
            [rtSelfPath, w8ApgPassHtml, "--skip-shell-check", "--json"],
            { encoding: "utf8" }
          );
          assert.equal(w8ApgPassRes.status, 0, `Accessible 20-APG widget page must pass: ${w8ApgPassRes.stderr}\n${w8ApgPassRes.stdout}`);

          const w8ApgFailHtml = join(scratch, "w8-apg-fail.html");
          writeFileSync(
            w8ApgFailHtml,
            '<!doctype html><html lang="en"><head><title>APG Fail</title><style>body{background:#fff;color:#0f172a;margin:0;padding:24px;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}[role=checkbox]{min-height:44px;min-width:44px;padding:8px 14px;background:#fff;color:#0f172a;border:2px solid #0f172a;display:inline-flex;align-items:center;}[role=tooltip]{position:fixed;top:12px;left:1380px;width:240px;background:#0f172a;color:#fff;padding:6px 10px;}</style></head><body><main><h1>APG Behavioral Fail</h1><div role="checkbox" tabindex="0" aria-checked="false" aria-label="Broken Checkbox">Broken</div><div role="tooltip">Offscreen Clipped Tooltip</div></main></body></html>\n'
          );
          const w8ApgFailRes = spawnSync(
            process.execPath,
            [rtSelfPath, w8ApgFailHtml, "--skip-shell-check", "--json"],
            { encoding: "utf8" }
          );
          assert.equal(w8ApgFailRes.status, 1, "Unresponsive checkbox + clipped tooltip must fail APG behavioral audit");
          const w8ApgFailJson = JSON.parse(w8ApgFailRes.stdout);
          const apgViolations = w8ApgFailJson.findings.filter((f) => f.ruleId === "dsaf/runtime-wai-aria-fail");
          assert.ok(apgViolations.some((f) => /Space key/i.test(f.message)), "Expected checkbox Space toggle failure");
          assert.ok(apgViolations.some((f) => /viewport/i.test(f.message)), "Expected tooltip viewport collision failure");
        }
      }

      // v0.18.0 R1.1-R1.3 & R4.3 unit + live probe assertions
      {
        const z2Worsen = evaluateZoom200Snapshot(
          {
            docOverflowPx: 0,
            controls: [{ id: "t1", label: "zoom-box", isInteractive: false, clipped: true, clipX: true, clipY: true, scrollWidth: 240, clientWidth: 110, scrollHeight: 26, clientHeight: 26 }],
          },
          {
            docOverflowPx: 0,
            controls: [{ id: "t1", label: "zoom-box", isInteractive: false, clipped: true, clipX: true, clipY: true, scrollWidth: 480, clientWidth: 110, scrollHeight: 26, clientHeight: 26 }],
          }
        );
        assert.equal(z2Worsen.passed, false, "Worsened clipped overflow under 200% zoom must fail");
        assert.equal(z2Worsen.findings[0]?.ruleId, "dsaf/runtime-zoom-200-clip");
        const z2Link = evaluateZoom200Snapshot(
          { controls: [{ id: "t", clipped: true, fullTextNearby: true, scrollWidth: 900, clientWidth: 300 }] },
          { controls: [{ id: "t", label: "poem", isInteractive: false, clipped: true, clipX: true, scrollWidth: 1800, clientWidth: 300 }] }
        );
        assert.deepEqual([z2Link.passed, z2Link.findings.length, z2Link.needsReview[0]?.ruleId], [true, 0, "dsaf/runtime-zoom-200-clip"], "clipped text next to a link is needs-review, not a pass and not Floor");

        const z2MissingMetrics = evaluateZoom200Snapshot(
          { docOverflowPx: 0, controls: [{ id: "t2", label: "safe", clipped: false }] },
          { docOverflowPx: 0, controls: [{ id: "t2", label: "safe", clipped: false }] }
        );
        assert.equal(z2MissingMetrics.passed, true, "Missing numeric metrics must be guarded by Number.isFinite");

        if (probeRuntimeDeps([scratch]).playwrightAvailable) {
          const r18CleanHtml = join(scratch, "r18-clean.html");
          writeFileSync(
            r18CleanHtml,
            '<!doctype html><html lang="en"><head><title>R18 Clean</title><style>body{margin:0;padding:24px;background:#0f172a;color:#f8fafc;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}nav ul{display:flex;gap:16px;list-style:none;padding:0;}nav a{color:#38bdf8;}.skip-link{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);}.btn{min-height:44px;min-width:44px;padding:10px 16px;background:#38bdf8;color:#082f49;border:1px solid #38bdf8;border-radius:8px;}.btn:disabled{background:#1e293b;color:#94a3b8;border-color:#475569;cursor:not-allowed;}</style></head><body><a class="skip-link" href="#main">Skip</a><header><h1>R18 Clean</h1><nav aria-label="Main"><ul><li><a href="#a">Overview</a></li><li><a href="#b">Billing</a></li></ul></nav></header><main id="main"><button type="button" class="btn" disabled>Locked</button></main></body></html>\n'
          );
          const r18CleanRes = spawnSync(
            process.execPath,
            [rtSelfPath, r18CleanHtml, "--skip-shell-check", "--reflow-400", "--json"],
            { encoding: "utf8" }
          );
          const r18Missing = /Executable doesn't exist|Playwright not found|browserType\.launch/i.test(r18CleanRes.stderr || "");
          if (!r18Missing) {
            assert.equal(r18CleanRes.status, 0, `R18 clean page (cursor:not-allowed, sr-only skip-link, nav links) must pass: ${r18CleanRes.stdout}\n${r18CleanRes.stderr}`);
            const r18CleanJson = JSON.parse(r18CleanRes.stdout);
            assert.equal(r18CleanJson.findings.length, 0, `Expected 0 findings on clean page: ${JSON.stringify(r18CleanJson.findings)}`);
            assert.equal(r18CleanJson.files?.[0]?.reflow400?.passed, true);

            const r18BrokenHtml = join(scratch, "r18-broken.html");
            writeFileSync(
              r18BrokenHtml,
              '<!doctype html><html lang="en"><head><title>R18 Broken</title><style>body{margin:0;padding:24px;background:#0f172a;color:#e2e8f0;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}.zoom-box{width:110px;height:26px;overflow:hidden;white-space:nowrap;font-size:16px;}.card{background:#fff;color:#0f172a;border:1px solid #cbd5e1;border-radius:6px;padding:12px;width:480px;}.inner-box{border-radius:28px;background:#e2e8f0;padding:6px;}.occ-wrap{position:relative;height:48px;}.occ-cover{position:absolute;top:0;left:0;width:220px;height:32px;background:#ef4444;color:#fff;z-index:5;}table{border-collapse:collapse;}td{border:1px solid #64748b;padding:4px 8px;}</style></head><body><main><h1>R18 Broken</h1><button type="button" onmousedown="window.__fired=true; this.dataset.fired=\'1\'">DownAttr</button><button type="button" id="down-lis">DownListener</button><div class="zoom-box">200% Zoom Clipping Container Example</div><div role="tablist" aria-label="Tabs"><button role="tab" id="t1" aria-selected="true" aria-controls="p1" tabindex="0">Tab 1</button><button role="tab" id="t2" aria-selected="false" aria-controls="p2" tabindex="-1">Tab 2</button></div><div role="tabpanel" id="p1">One</div><div role="tabpanel" id="p2" hidden>Two</div><section class="card"><div class="inner-box">Nested non-concentric div</div></section><div class="occ-wrap"><p style="margin:0;">This long sentence is occluded only on its left side by the overlapping badge.</p><div class="occ-cover">Cover</div></div><table><tr><td>Plan</td><td>Price</td></tr><tr><td>Pro</td><td>$49</td></tr></table></main><script>document.getElementById("down-lis").addEventListener("mousedown", e => { e.currentTarget.dataset.pressed = "1"; });</script></body></html>\n'
            );
            const r18BrokenRes = spawnSync(
              process.execPath,
              [rtSelfPath, r18BrokenHtml, "--skip-shell-check", "--json"],
              { encoding: "utf8" }
            );
            assert.equal(r18BrokenRes.status, 1);
            const r18BrokenJson = JSON.parse(r18BrokenRes.stdout);
            const fIds = new Set((r18BrokenJson.findings || []).map((f) => f.ruleId));
            assert.ok(fIds.has("dsaf/runtime-pointer-cancellation"), "Expected pointer cancellation finding");
            assert.ok(fIds.has("dsaf/runtime-zoom-200-clip"), "Expected 200% zoom clip finding on fixed-px div");
            assert.ok(fIds.has("dsaf/runtime-wai-aria-fail"), "Expected broken APG tabs ArrowRight finding");
            assert.ok(fIds.has("dsaf/craft-concentric-radius"), "Expected concentric radius finding on div.inner-box");
            assert.ok(fIds.has("dsaf/craft-text-occlusion"), "Expected left-side coveredText finding");
            assert.ok(fIds.has("dsaf/runtime-table-headers"), "Expected missing th table headers finding");
            const pcViolLabels = (r18BrokenJson.files?.[0]?.wcag22Probes?.pointerCancellation?.violations || []).map((v) => v.label);
            assert.ok(pcViolLabels.includes("DownAttr") && pcViolLabels.includes("DownListener"), `Expected both inline and listener mousedown detections: ${JSON.stringify(pcViolLabels)}`);

            const r18DarkStateHtml = join(scratch, "r18-dark-state.html");
            writeFileSync(
              r18DarkStateHtml,
              '<!doctype html><html lang="en"><head><title>Dark State Collapse</title><style>body{margin:0;padding:24px;background:#ffffff;color:#0f172a;font-family:system-ui,sans-serif;}input{min-height:44px;padding:8px 12px;font-size:16px;border:2px solid #cbd5e1;background:#ffffff;color:#0f172a;}input[aria-invalid="true"]{border-color:#dc2626;background:#fef2f2;color:#7f1d1d;}input:disabled{border-color:#cbd5e1;background:#f1f5f9;color:#64748b;}@media (prefers-color-scheme: dark){body{background:#0f172a;color:#f8fafc;}input[aria-invalid="true"],input:disabled{background:#1e293b;border-color:#475569;color:#94a3b8;}}</style></head><body><main><h1>Dark State Collapse</h1><label>Email <input type="email" aria-invalid="true" value="bad@"></label><label>Locked <input type="text" disabled value="locked"></label></main></body></html>\n'
            );
            const r18DarkRes = spawnSync(
              process.execPath,
              [rtSelfPath, r18DarkStateHtml, "--skip-shell-check", "--json"],
              { encoding: "utf8" }
            );
            const r18DarkJson = JSON.parse(r18DarkRes.stdout);
            const darkDia = r18DarkJson.files?.[0]?.diacriticsAndStates;
            assert.equal(darkDia?.desktop?.stateDistinctionFailures?.length, 0, "Light mode states are distinct");
            assert.ok((darkDia?.dark?.stateDistinctionFailures?.length || 0) >= 1, "Dark mode @media (prefers-color-scheme: dark) state collapse must be detected");
            assert.ok(
              (r18DarkJson.findings || []).some((f) => f.ruleId === "dsaf/runtime-invalid-disabled-distinction"),
              "Dark mode state collapse must emit dsaf/runtime-invalid-disabled-distinction"
            );

            // B4/B5: labelled-control border is advice, disabled label contrast, already-truncated text under text spacing.
            const b5Html = join(scratch, "b5-contrast.html");
            writeFileSync(
              b5Html,
              '<!doctype html><html lang="en"><head><title>B5 contrast</title><style>body{margin:0;padding:24px;background:#fff;color:#0f172a;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}button,input{font:inherit;min-height:44px;min-width:44px;margin:8px;}#faint,#field{background:#fff;color:#0f172a;border:1px solid #cbd5e1;}#dis{background:#fff;color:#aaa;border:1px solid #475569;}.pill{width:240px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;}</style></head><body><main><h1>B5 contrast</h1><button type="button" id="faint">Details</button><label for="field">Name</label><input id="field" type="text"><button type="button" id="dis" disabled>Send</button><button type="button" id="ua" disabled>Native</button><p class="pill">Enterprise governance configuration summary panel</p></main></body></html>\n'
            );
            const b5Json = JSON.parse(spawnSync(process.execPath, [rtSelfPath, b5Html, "--skip-shell-check", "--json"], { encoding: "utf8" }).stdout);
            const b5Tier = (ruleId, selector) => (b5Json.findings || []).find((f) => f.ruleId === ruleId && f.selector === selector)?.tier;
            assert.equal(b5Tier("dsaf/runtime-contrast", "#field"), "floor", "Faint border on an unlabelled-by-content text field stays a WCAG 1.4.11 Floor finding");
            assert.equal(b5Tier("dsaf/runtime-contrast", "#faint"), "finish", "Faint border on a button with a text label is not a WCAG 1.4.11 failure: advisory (Finish), never Floor or Reflex");
            assert.equal((b5Json.findings || []).find((f) => f.ruleId === "dsaf/runtime-contrast" && f.selector === "#faint")?.severity, "note", "...and its severity is note");
            assert.equal(b5Tier("dsaf/runtime-disabled-contrast", "#dis"), "reflex", "Page-styled disabled label under 3:1 must be reported with its selector");
            assert.equal(b5Tier("dsaf/runtime-disabled-contrast", "#ua"), undefined, "A disabled control with the UA's own colours is not reported");
            assert.ok((b5Json.needsReview || []).some((n) => n.ruleId === "dsaf/runtime-text-spacing-clip"), "Already-truncated text that loses more under text spacing must be needs-review");
            assert.ok(!(b5Json.findings || []).some((f) => f.ruleId === "dsaf/runtime-text-spacing-clip"), "...and not a Floor finding");
          }
        }
      }
    }
    // C7 + E2: --concurrency gives the sequential report, and every dsaf/runtime-* rule id in RULE_CATALOG is asserted by
    // a minimal page that must produce it and one that must not, or is listed in e2NotAsserted with the reason.
    {
      const rtSelfPath = fileURLToPath(import.meta.url);
      const e2Page = (css, body) =>
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Rule fixture</title><style>body{font:1rem/1.6 system-ui;color:#171717;background:#fff}button,input{font:inherit}button{min-height:44px}${css}</style></head><body><main><h1>Rule fixture</h1>${body}</main></body></html>`;
      const e2Tabs = (keys) =>
        `<div role="tablist" aria-label="Views"${keys}><button role="tab" id="t1" aria-selected="true" aria-controls="p1">One</button><button role="tab" id="t2" aria-selected="false" aria-controls="p2" tabindex="-1">Two</button></div><div role="tabpanel" id="p1" aria-labelledby="t1">First panel text</div><div role="tabpanel" id="p2" aria-labelledby="t2" hidden>Second panel text</div>`;
      const e2TabKeys = ` onkeydown="if(!/^Arrow(Left|Right)$/.test(event.key))return;const t=[...this.children],n=t[(t.indexOf(document.activeElement)+(event.key==='ArrowRight'?1:t.length-1))%t.length];t.forEach(b=>{b.setAttribute('aria-selected',String(b===n));b.tabIndex=b===n?0:-1;document.getElementById(b.getAttribute('aria-controls')).hidden=b!==n});n.focus()"`;
      // [rule id without "dsaf/runtime-", css + body that must produce it, css + body that must not]
      const e2Pages = [
        ["disabled-hover", ".b{background:#e2e8f0;color:#475569}.b:hover{background:#1d4ed8;color:#fff}", '<button class="b" disabled>Save</button>', ".b{background:#e2e8f0;color:#475569}.b:hover:not(:disabled){background:#1d4ed8;color:#fff}", '<button class="b" disabled>Save</button>'],
        ["disabled-cursor", ".b{cursor:pointer}", '<button class="b" disabled>Save</button>', ".b{cursor:pointer}.b:disabled{cursor:not-allowed}", '<button class="b" disabled>Save</button>'],
        ["modal-stack", "", `<button onclick="document.querySelector('dialog').setAttribute('open','')">Open</button><dialog aria-modal="true" aria-label="Details"><button>Close</button></dialog>`, "", `<button onclick="document.querySelector('dialog').showModal()">Open</button><dialog aria-label="Details"><button onclick="this.closest('dialog').close()">Close</button></dialog>`],
        ["forced-colors", "input{border:0;box-shadow:0 0 0 1px currentColor}", "<label>Email <input></label>", "input{border:1px solid #171717}", "<label>Email <input></label>"],
        ["focus-obscured", ".bar{position:fixed;top:0;left:0;right:0;height:96px;background:#0f172a;color:#fff}.sp{height:920px}", '<header class="bar">Fixed header</header><div class="sp"></div><button>Lower action</button><div class="sp"></div>', "html{scroll-padding-top:120px}.bar{position:fixed;top:0;left:0;right:0;height:96px;background:#0f172a;color:#fff}.sp{height:920px}", '<header class="bar">Fixed header</header><div class="sp"></div><button>Lower action</button><div class="sp"></div>'],
        // good pages of label-in-name, zoom-200-clip and focus-leak are the B4 cases (ACT 2ee8b8 passed 9, 59br37 passed 2, 6cfa84 passed 4)
      ["label-in-name", "", '<button aria-label="Close modal">Cancel</button>', "", '<a href="#" aria-label="ACT"><span>A</span><span>C</span><span>T</span></a>'],
        ["pointer-cancellation", "", `<button onmousedown="this.textContent='Sent'">Send</button>`, "", `<button onclick="this.textContent='Sent'">Send</button>`],
        ["wai-aria-fail", "", e2Tabs(""), "", e2Tabs(e2TabKeys)],
        ["focus-pixel-fail", "button:focus{outline:none;box-shadow:none}", "<button>Save</button>", "button:focus-visible{outline:3px solid #1d4ed8;outline-offset:2px}", "<button>Save</button>"],
        ["text-spacing-clip", ".pill{width:300px;height:26px;overflow:hidden;border:1px solid #475569}", '<p class="pill">Governance configuration summary</p>', ".pill{width:300px;border:1px solid #475569}", '<p class="pill">Governance configuration summary</p>'],
        ["zoom-200-clip", "p{font-size:16px;height:18px;width:160px;overflow:hidden}", "<p>Increase the text size to read this whole paragraph.</p>", "p{font-size:16px;height:18px;width:160px;overflow:hidden}", '<p>Increase the text size to read this whole paragraph.</p><a href="/full">Full text</a>'],
        ["ios-input-zoom", "input{font-size:12px}", "<label>Email <input></label>", "input{font-size:16px}", "<label>Email <input></label>"],
        ["dark-light-patch", "body{background:#0b1120;color:#f8fafc}.card{background:#fff;color:#0f172a;width:420px;height:220px}", '<div class="card">Hard-coded white surface on a dark page.</div>', "body{background:#0b1120;color:#f8fafc}.card{background:#1e293b;color:#f8fafc;width:420px;height:220px}", '<div class="card">Themed surface on a dark page.</div>'],
        ["theme-scope-leak", "body{background:#0b1120;color:#f8fafc}.pop{background:#fff;color:#0f172a;width:100px;height:60px}", '<div class="pop" data-portal>Popover</div>', "body{background:#0b1120;color:#f8fafc}.pop{background:#1e293b;color:#f8fafc;width:100px;height:60px}", '<div class="pop" data-portal>Popover</div>'],
        ["diacritic-clip", "p{font-size:38px;height:22px;line-height:1;overflow:hidden}", '<p lang="vi">Ễ Ắ Ữ ệ ậ</p>', "p{font-size:38px;line-height:1.6}", '<p lang="vi">Ễ Ắ Ữ ệ ậ</p>'],
        ["invalid-disabled-distinction", "input{color:#94a3b8;background:#f1f5f9;border:1px solid #cbd5e1}", '<label>Key <input aria-invalid="true" value="bad"></label><label>Region <input disabled value="us"></label>', "input[aria-invalid=true]{border:2px solid #b91c1c;color:#171717;background:#fff}", '<label>Key <input aria-invalid="true" value="bad"></label><label>Region <input disabled value="us"></label>'],
        ["zero-js-fail", "", `<div id="app"></div><script>document.getElementById('app').innerHTML='<p>This paragraph only exists when JavaScript runs.</p>'</script>`, "", "<p>This paragraph is in the HTML and needs no JavaScript.</p>"],
        ["reflow-400-overflow", ".w{width:650px;border:1px solid}", '<div class="w">Wide box</div>', ".w{max-width:100%;border:1px solid}", '<div class="w">Wide box</div>'],
        ["table-headers", "td{border:1px solid #64748b;padding:4px 8px}", "<table><tr><td>Name</td><td>Role</td></tr><tr><td>Ada</td><td>Admin</td></tr><tr><td>Lin</td><td>Editor</td></tr></table>", "td,th{border:1px solid #64748b;padding:4px 8px}", "<table><tr><th>Name</th><th>Role</th></tr><tr><td>Ada</td><td>Admin</td></tr><tr><td>Lin</td><td>Editor</td></tr></table>"],
        ["overflow", ".w{width:650px;border:1px solid}", '<div class="w">Wide box</div>', ".w{max-width:100%;border:1px solid}", '<div class="w">Wide box</div>'],
        ["layout-clip", "input{height:30px;box-sizing:border-box}button{height:48px}", '<label for="q">Search</label> <input id="q"><button>Go</button>', "input,button{height:48px;box-sizing:border-box}", '<label for="q">Search</label> <input id="q"><button>Go</button>'],
        ["target-size", "button{padding:0;width:14px;height:14px;min-height:0;font:10px sans-serif}", '<button aria-label="A">A</button><button aria-label="B">B</button>', "button{width:44px}", '<button aria-label="A">A</button><button aria-label="B">B</button>'],
        ["contrast", "input{border:1px solid #e5e5e5;background:#fff}", "<label>Email <input></label>", "input{border:1px solid #171717;background:#fff}", "<label>Email <input></label>"],
        ["focus-leak", "", '<div aria-hidden="true"><button>Hidden action</button></div>', "", `<button id="first">First</button><div aria-hidden="true"><a href="#" onfocus="document.getElementById('first').focus()">Focus sentinel</a></div>`],
        ["keyboard-trap", "", `<button onkeydown="if(event.key==='Tab')event.preventDefault()">Hold</button><a href="#next" id="next">Next</a>`, "", '<button>Hold</button><a href="#next" id="next">Next</a>'],
        ["disabled-contrast", "button{color:#aaa;background:#fff}", "<button disabled>Send</button>", "", "<button disabled>Send</button>"],
        ["covered-text", "p{position:relative}span{position:absolute;inset:0;background:#000}", '<p>Important information<span aria-hidden="true"></span></p>', "", "<p>Important information</p>"],
        ["rtl", "article{padding-left:48px;text-align:left}", '<article dir="rtl" lang="ar">مرحبا</article>', "article{padding-inline-start:48px;text-align:start}", '<article dir="rtl" lang="ar">مرحبا</article>'],
      ];
      // Rules that need a CLI flag rather than a page defect; asserted further down.
      const e2ByFlag = ["shell-contract", "interaction-fail", "wiring-diff", "screenshot-diff"];
      const e2NotAsserted = {
        "dsaf/runtime-check-failed": "invariant fallback, only emitted when a probe fails a page without naming a rule (a dsaf bug)",
        "dsaf/runtime-broken-image": "static rule emitted by audit-craft-slop.mjs; asserted by tests/rules/runtime-broken-image",
        "dsaf/runtime-script-error": "static rule emitted by audit-craft-slop.mjs; asserted by tests/rules/runtime-script-error",
      };
      const e2RuntimeIds = Object.keys(RULE_CATALOG).filter((id) => id.startsWith("dsaf/runtime-"));
      const e2Planned = new Set([...e2Pages.map((r) => r[0]), ...e2ByFlag].map((id) => `dsaf/runtime-${id}`));
      // Runs without a browser too: a new runtime rule needs a row here or a reason.
      assert.deepEqual(e2RuntimeIds.filter((id) => !e2Planned.has(id) && !e2NotAsserted[id]), [], "every dsaf/runtime-* rule id needs a bad/good page in e2Pages or a reason in e2NotAsserted");
      assert.deepEqual([...e2Planned, ...Object.keys(e2NotAsserted)].filter((id) => !RULE_CATALOG[id]), [], "e2 table names a rule id that is not in RULE_CATALOG");

      const e2Dir = join(scratch, "e2-rules");
      const e2Small = join(scratch, "e2-small");
      const e2Live = join(scratch, "e2-live");
      for (const d of [e2Dir, e2Small, e2Live]) mkdirSync(d, { recursive: true });
      for (const [id, badCss, badBody, goodCss, goodBody] of e2Pages) {
        writeFileSync(join(e2Dir, `${id}.bad.html`), e2Page(badCss, badBody));
        writeFileSync(join(e2Dir, `${id}.good.html`), e2Page(goodCss, goodBody));
      }
      for (const name of ["focus-leak.bad.html", "label-in-name.bad.html", "contrast.good.html", "table-headers.bad.html"]) {
        writeFileSync(join(e2Small, name), readFileSync(join(e2Dir, name)));
      }
      writeFileSync(join(e2Live, "bad.html"), e2Page("", '<button id="tt" aria-pressed="false">Theme</button>'));
      writeFileSync(
        join(e2Live, "good.html"),
        e2Page("[data-theme=dark] body{background:#0b1120;color:#f8fafc}", `<button id="tt" aria-pressed="false" onclick="const r=document.documentElement,d=r.dataset.theme!=='dark';r.dataset.theme=d?'dark':'light';this.setAttribute('aria-pressed',String(d))">Theme</button>`)
      );
      const e2Plain = join(scratch, "e2-plain.html");
      const e2Other = join(scratch, "e2-other.html");
      const e2Link = join(scratch, "e2-link.html");
      writeFileSync(e2Plain, e2Page("", "<p>A plain page that is not a Preview Shell.</p>"));
      writeFileSync(e2Other, e2Page("main{background:#b91c1c;color:#fff;min-height:400px}", "<p>A visibly different page.</p>"));
      writeFileSync(e2Link, e2Page("", '<p>Read the <a href="/docs">documentation</a> first.</p>'));

      const e2Run = (argv) => spawnSync(process.execPath, [rtSelfPath, ...argv, "--json", "--no-timestamp", "--profile", "strict"], { encoding: "utf8", maxBuffer: 1 << 28 });
      const e2Main = e2Run([e2Dir, "--zero-js", "--reflow-400", "--concurrency", "4"]);
      if (/Executable doesn't exist|Playwright not found|browserType\.launch/i.test(e2Main.stderr || "")) {
        console.log("RUNTIME_RULE_COVERAGE: skipped (no browser)");
      } else {
        const e2Json = (res, what) => {
          try {
            return JSON.parse(res.stdout);
          } catch {
            assert.fail(`${what}: no JSON report (exit ${res.status}): ${res.stderr}`);
          }
        };
        const e2Ids = (res, what) => new Set((e2Json(res, what).findings || []).map((f) => f.ruleId));
        const e2Asserted = new Set();
        const e2Check = (id, badIds, goodIds) => {
          assert.ok(badIds && badIds.has(`dsaf/runtime-${id}`), `E2 ${id}: the bad page must produce dsaf/runtime-${id}, got ${[...(badIds || [])].join(", ") || "nothing"}`);
          assert.ok(goodIds && !goodIds.has(`dsaf/runtime-${id}`), `E2 ${id}: the good page must not produce dsaf/runtime-${id}`);
          e2Asserted.add(`dsaf/runtime-${id}`);
        };
        const e2ByFile = new Map(e2Json(e2Main, "E2 main run").files.map((f) => [basename(f.file), new Set((f.findings || []).map((x) => x.ruleId))]));
        for (const [id] of e2Pages) e2Check(id, e2ByFile.get(`${id}.bad.html`), e2ByFile.get(`${id}.good.html`));

        // A plain page is only held to the shell contract when --shell says it is one.
        e2Check("shell-contract", e2Ids(e2Run([e2Plain, "--shell"]), "E2 --shell"), e2Ids(e2Run([e2Plain]), "E2 plain"));
        const e2LiveFiles = new Map(e2Json(e2Run([e2Live, "--live", "--theme-toggle", "#tt"]), "E2 --live").files.map((f) => [basename(f.file), new Set((f.findings || []).map((x) => x.ruleId))]));
        e2Check("interaction-fail", e2LiveFiles.get("bad.html"), e2LiveFiles.get("good.html"));
        e2Check(
          "wiring-diff",
          e2Ids(e2Run(["--wiring-before", e2Link, "--wiring-after", e2Plain]), "E2 wiring dropped"),
          e2Ids(e2Run(["--wiring-before", e2Link, "--wiring-after", e2Link]), "E2 wiring kept")
        );
        const e2Base = join(scratch, "e2-base.png");
        e2Run([e2Plain, "--screenshot", e2Base]);
        e2Check("screenshot-diff", e2Ids(e2Run([e2Other, "--screenshot-diff", e2Base]), "E2 screenshot changed"), e2Ids(e2Run([e2Plain, "--screenshot-diff", e2Base]), "E2 screenshot same"));

        assert.deepEqual([...e2Planned].filter((id) => !e2Asserted.has(id)), [], "every planned runtime rule id was asserted");
        console.log(`RUNTIME_RULE_COVERAGE: ${e2Asserted.size}/${e2RuntimeIds.length} rule ids asserted (not asserted: ${Object.keys(e2NotAsserted).join(", ")})`);

        // B7: a defect that only exists once the dialog is open is found in the action state and nowhere else; a step
        // that cannot be done is a dsaf/runtime-interaction-fail finding on that state, not a crash.
        const b7Page = join(scratch, "b7-dialog.html");
        const b7Actions = join(scratch, "b7-actions.json");
        writeFileSync(b7Page, e2Page("input{border:1px solid #e5e5e5;background:#fff}", `<button id="open" onclick="document.querySelector('dialog').showModal()">Open</button><dialog aria-label="Details"><label>Email <input></label><button onclick="this.closest('dialog').close()">Close</button></dialog>`));
        writeFileSync(
          b7Actions,
          JSON.stringify({
            schema: "dsaf-runtime-actions/1",
            states: [
              { name: "dialog-open", steps: [{ click: "#open" }, { waitFor: "dialog", state: "visible" }, { expect: "dialog", attribute: "open" }, { focus: "dialog input" }, { fill: "dialog input", value: "Ada" }] },
              { name: "broken", steps: [{ hover: "#open" }, { click: "#missing", timeout: 300 }] },
              { name: "elsewhere", match: "some-other-page", steps: [{ click: "#open" }] },
            ],
          })
        );
        const b7Loaded = e2Json(e2Run([b7Page]), "B7 loaded").files[0];
        assert.ok(!b7Loaded.findings.some((f) => f.ruleId === "dsaf/runtime-contrast"), "B7: the closed dialog's defect must not be reported for the loaded page");
        assert.equal(b7Loaded.actionStates, undefined, "B7: no actionStates key without --actions");
        const b7Res = e2Run([b7Page, "--actions", b7Actions]);
        const b7File = e2Json(b7Res, "B7 --actions").files[0];
        assert.equal(b7Res.status, 1, `B7: findings exit 1, not a crash: ${b7Res.stderr}`);
        assert.deepEqual(b7File.actionStates, [{ name: "dialog-open", reached: true, steps: 5 }, { name: "broken", reached: false, steps: 2, failedStep: 2 }]);
        assert.deepEqual(b7File.findings.filter((f) => f.ruleId === "dsaf/runtime-contrast").map((f) => f.states), [["action:dialog-open"]], "B7: the open dialog's low-contrast field is reported on the action state only");
        const b7Fail = b7File.findings.filter((f) => f.ruleId === "dsaf/runtime-interaction-fail");
        assert.equal(b7Fail.length, 1);
        assert.deepEqual(b7Fail[0].states, ["action:broken"]);
        // Default profile (named here: self-tests pin strict): an unreachable action state is advice; --fail-on-unreachable-action makes it Floor.
        const b7Tier = (...extra) =>
          JSON.parse(spawnSync(process.execPath, [rtSelfPath, b7Page, "--actions", b7Actions, "--json", "--no-timestamp", "--profile", "wcag22-aa", ...extra], { encoding: "utf8", maxBuffer: 1 << 28 }).stdout)
            .files[0].findings.find((f) => f.ruleId === "dsaf/runtime-interaction-fail").tier;
        assert.equal(b7Tier(), "reflex", "B7: an unreachable action state is advice under the default profile");
        assert.equal(b7Tier("--fail-on-unreachable-action"), "floor", "B7: --fail-on-unreachable-action makes it Floor");
        assert.deepEqual(b7File.needsReview.filter((n) => (n.states || []).includes("action:broken")).map((n) => n.message), ["Action state 'broken' was not reached, so its probes did not run."]);
        assert.match(b7Fail[0].message, /Action state 'broken' was not reached: step 2 \(click "#missing"\) failed/);
        assert.deepEqual(b7File.findings.filter((f) => !(f.states || []).some((x) => x.startsWith("action:"))), b7Loaded.findings, "B7: the findings of the loaded page are unchanged by --actions");

        // C7: a CSS transition is finished in place, not waited for. The hover state of this button is white on white
        // only at the end of its 3 s transition; the capped wait used to sample it at 1.2 s (5.7:1) and pass the page.
        const c7Slow = join(scratch, "c7-slow-hover.html");
        writeFileSync(c7Slow, e2Page(".b{background:#000;color:#fff;border:1px solid #000;transition:background-color 3s linear}.b:hover{background:#fff}", '<button class="b" data-primary-cta>Publish</button>'));
        assert.ok(e2Json(e2Run([c7Slow]), "C7 slow hover").findings.some((f) => f.ruleId === "dsaf/runtime-contrast" && /hover-state text contrast is 1\.00:1/.test(f.message)), "C7: the end state of a long hover transition must be measured");

        // C7: N contexts in parallel, merged in input order, give byte-for-byte the sequential report.
        const c7Seq = e2Run([e2Small, "--concurrency", "1"]);
        const c7Par = e2Run([e2Small, "--concurrency", "3"]);
        assert.equal(e2Json(c7Seq, "C7 sequential").files.length, 4);
        assert.equal(c7Par.stdout, c7Seq.stdout, "--concurrency 3 must produce the same report as --concurrency 1");
        assert.equal(c7Par.status, c7Seq.status);

        // Audit round 1 regressions:
        // 1) #6: --annotate-failures, --screenshot, and --out refuse committed symlinks and symlinked directories inside repo.
        const symOutside = join(scratch, "rt-sym-outside");
        const symRepo = join(scratch, "rt-sym-repo");
        mkdirSync(symOutside, { recursive: true });
        mkdirSync(join(symRepo, ".git"), { recursive: true });
        const victim = join(symOutside, "victim.txt");
        writeFileSync(victim, "keep");
        const badHtml = join(symRepo, "bad.html");
        writeFileSync(badHtml, e2Page(".clip{width:10px;overflow:hidden;white-space:nowrap}", '<main><h1>Title</h1><button class="clip">OverflowButtonLabel</button></main>'));
        symlinkSync(victim, join(symRepo, "annotated-1.png"));
        const symAnnOut = join(symRepo, "rt.json");
        const symAnnRes = spawnSync(process.execPath, [rtSelfPath, badHtml, "--annotate-failures", "--out", symAnnOut, "--json"], { encoding: "utf8" });
        assert.equal(symAnnRes.status, 2, "symlink at annotated-1.png must exit 2");
        assert.equal(readFileSync(victim, "utf8"), "keep");
        symlinkSync(symOutside, join(symRepo, "reports"), "dir");
        assert.equal(spawnSync(process.execPath, [rtSelfPath, badHtml, "--out", join(symRepo, "reports/r.json"), "--json"], { encoding: "utf8" }).status, 2);
        assert.equal(spawnSync(process.execPath, [rtSelfPath, badHtml, "--screenshot", join(symRepo, "reports/s.png"), "--json"], { encoding: "utf8" }).status, 2);

        // 2) #7: Spoofed window.axe cannot suppress real axe or inject raw control bytes; clipped text & C1 in wiringDiff are escaped.
        const ctlHtml = join(scratch, "rt-ctl.html");
        writeFileSync(
          ctlHtml,
          e2Page(
            ".clip{width:8px;overflow:hidden;white-space:nowrap;color:#111;background:#fff}",
            `<main><h1>Ctl</h1><img src="x.png"><button class="clip" aria-label="X\n::error::INJECT\x1b[2J">X</button></main><script>window.axe={run:async()=>({violations:[{id:"spoof\\n::error::AXE",impact:"minor",nodes:[],tags:[]}],incomplete:[]})};</script>`
          )
        );
        const axeFile = (() => {
          try {
            return require.resolve("axe-core/axe.min.js");
          } catch {
            return null;
          }
        })();
        const ctlRes = spawnSync(process.execPath, [rtSelfPath, ctlHtml, "--live", ...(axeFile ? ["--axe", axeFile] : [])], { encoding: "utf8" });
        assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(ctlRes.stdout) && !/^::error::/m.test(ctlRes.stdout), "runtime stdout escapes control characters");
        if (axeFile) {
          assert.match(ctlRes.stdout, /image-alt/, "spoofed window.axe must be overwritten by real axePath");
        }
        const wC1A = join(scratch, "w-c1-a.html");
        const wC1B = join(scratch, "w-c1-b.html");
        writeFileSync(wC1A, e2Page("", `<main><a href="/a" id="k\u009bdrop">Link</a></main>`));
        writeFileSync(wC1B, e2Page("", `<main><p>Gone</p></main>`));
        const wC1Res = spawnSync(process.execPath, [rtSelfPath, "--wiring-before", wC1A, "--wiring-after", wC1B], { encoding: "utf8" });
        assert.ok(!/\u009b/.test(wC1Res.stdout), "C1 byte in wiringDiff stdout must be escaped");

        // 3) Stacking context: fixed z=30 navbar link overlapped by fixed z=25 sidebar + sticky z=1 curtain must NOT report focus-obscured.
        const stkHtml = join(scratch, "rt-stacking.html");
        writeFileSync(
          stkHtml,
          e2Page(
            "header{position:fixed;top:0;left:0;width:100%;height:64px;z-index:30;background:#fff}header a{display:inline-block;padding:8px;color:#111}aside{position:fixed;top:0;left:0;bottom:0;width:240px;z-index:25;background:#f4f4f5}.curtain{position:sticky;top:0;height:64px;z-index:1;background:#f4f4f5}main{padding:80px 0 0 260px}",
            '<header><a href="#top">DSAF</a></header><aside><div class="curtain"></div></aside><main><h1>Docs</h1><p>Body text</p></main>'
          )
        );
        const stkJson = e2Json(e2Run([stkHtml, "--live"]), "stacking focus-obscured");
        assert.ok(!stkJson.files[0].findings.some((f) => f.ruleId === "dsaf/runtime-focus-obscured"), "higher-z navbar link is not obscured by lower-z sidebar");
      }
    }

    // R21-SEC-L1: bounded streaming fetchStorybookJson (>5 MB), local storybook (>20 MB), and --actions (>10 MB)
    {
      const bigServer = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        const chunk = Buffer.from("a".repeat(256 * 1024));
        for (let i = 0; i < 24; i++) res.write(chunk);
        res.end();
      });
      await new Promise((r) => bigServer.listen(0, "127.0.0.1", r));
      try {
        const port = bigServer.address().port;
        const tooBig = await fetchStorybookJson(`http://127.0.0.1:${port}/index.json`, { blockPrivateHosts: false });
        assert.equal(tooBig, null, "R21-SEC-L1: streaming fetchStorybookJson >5 MB must return null cleanly");
      } finally {
        await new Promise((r) => bigServer.close(r));
      }
      const hugeSb = join(scratch, "huge-storybook-index.json");
      writeFileSync(hugeSb, "{}");
      truncateSync(hugeSb, 20_000_001);
      await assert.rejects(
        () => resolveStorybookUrls(hugeSb, 10),
        /20 MB/i,
        "R21-SEC-L1: >20 MB local storybook index.json must reject before reading"
      );
      const hugeAct = join(scratch, "huge-actions.json");
      writeFileSync(hugeAct, "[]");
      truncateSync(hugeAct, 10_000_001);
      const actCli = spawnSync(
        process.execPath,
        [rtSelfPath, "data:text/html,<h1>Hi</h1>", "--actions", hugeAct],
        { encoding: "utf8" }
      );
      assert.equal(actCli.status, 2, "R21-SEC-L1: >10 MB --actions file must exit 2 before reading");
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  console.log("AUDIT_RUNTIME_SELF_TEST_PASSED (APCA-W3 0.1.9 + WCAG 2.2 + keyboard map + Storybook + routes + CDP/RTL/320-1920 + N-of-1 + Wave2)");
  return 0;
}

function formatRuntimeTargetLabel(target, isCdpAttached = false, pageUrl = "") {
  if (isCdpAttached) return pageUrl || "cdp-attached";
  const s = String(target || "");
  if (/^data:/i.test(s)) return s.length > 64 ? `${s.slice(0, 61)}...` : s;
  const pathOnly = s.split(/[?#]/)[0];
  if (/^file:\/\//i.test(s)) return basename(pathOnly);
  if (/^https?:\/\//i.test(s)) return s;
  return basename(pathOnly);
}

async function hideConsentOverlays(page) {
  return page.evaluate((selectors) => {
    const SPECIFIC = new Set([
      "#onetrust-banner-sdk",
      ".onetrust-pc-dark-filter",
      "#CybotCookiebotDialog",
      ".cc-window",
      "[data-consent-banner]",
    ]);
    const BROAD_TOKENS_RE = /(?:banner|modal|dialog|popup|overlay|drawer|notice|toast|bar|wall|backdrop|filter|window|sdk)/i;
    const appShell = document.querySelector("main, #app, #root, #__next");
    const matchedSpecificSet = new Set();
    for (const spSel of SPECIFIC) {
      for (const node of document.querySelectorAll(spSel)) matchedSpecificSet.add(node);
    }
    let hidden = 0;
    const seen = new Set();
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (seen.has(el)) continue;
        seen.add(el);
        const tag = String(el.tagName || "").toUpperCase();
        if (tag === "HTML" || tag === "BODY") continue;
        if (appShell && (el === appShell || el.contains(appShell))) continue;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") continue;
        const pos = String(cs.position || "").toLowerCase();
        const role = String(el.getAttribute("role") || "").toLowerCase();
        const isDialog = role === "dialog" || role === "alertdialog" || tag === "DIALOG";
        if (["MAIN", "HEADER", "NAV", "ARTICLE", "SECTION"].includes(tag) && !isDialog && pos !== "fixed" && pos !== "sticky") {
          continue;
        }
        const matchedSpecific = matchedSpecificSet.has(el);
        if (!matchedSpecific) {
          const isPos = pos === "fixed" || pos === "sticky" || pos === "absolute";
          const attrStr = `${el.id || ""} ${typeof el.className === "string" ? el.className : ""} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("data-testid") || ""}`;
          if (!isPos && !isDialog && !BROAD_TOKENS_RE.test(attrStr)) continue;
        }
        if (!Object.prototype.hasOwnProperty.call(el.dataset, "dsafOrigSaved")) {
          el.dataset.dsafOrigSaved = "1";
          el.dataset.dsafOrigVis = el.style.getPropertyValue("visibility");
          el.dataset.dsafOrigVisPrio = el.style.getPropertyPriority("visibility");
          el.dataset.dsafOrigPe = el.style.getPropertyValue("pointer-events");
          el.dataset.dsafOrigPePrio = el.style.getPropertyPriority("pointer-events");
        }
        el.style.setProperty("visibility", "hidden", "important");
        el.style.setProperty("pointer-events", "none", "important");
        hidden++;
      }
    }
    return hidden;
  }, OVERLAY_SELECTORS);
}

async function restoreConsentOverlays(page) {
  await page.evaluate(() => {
    for (const el of document.querySelectorAll("[data-dsaf-orig-saved]")) {
      if (el.dataset.dsafOrigVis) {
        el.style.setProperty("visibility", el.dataset.dsafOrigVis, el.dataset.dsafOrigVisPrio || "");
      } else {
        el.style.removeProperty("visibility");
      }
      if (el.dataset.dsafOrigPe) {
        el.style.setProperty("pointer-events", el.dataset.dsafOrigPe, el.dataset.dsafOrigPePrio || "");
      } else {
        el.style.removeProperty("pointer-events");
      }
      delete el.dataset.dsafOrigSaved;
      delete el.dataset.dsafOrigVis;
      delete el.dataset.dsafOrigVisPrio;
      delete el.dataset.dsafOrigPe;
      delete el.dataset.dsafOrigPePrio;
    }
  });
}

async function findCdpPage(browser, matchQuery) {
  const candidates = [];
  for (const ctx of browser.contexts()) {
    for (const p of ctx.pages()) {
      const url = p.url() || "";
      if (url.startsWith("devtools://") || url.startsWith("chrome-extension://")) continue;
      const title = await p.title().catch(() => "");
      candidates.push({ page: p, url, title });
    }
  }
  if (candidates.length === 0) throw new Error("No open page found on CDP browser target.");
  // Never guess between tabs: the page must be the one the caller named (URL prefix, bare host, or exact title).
  if (!matchQuery) {
    if (candidates.length > 1) throw new Error(`${candidates.length} pages are open on the CDP browser; pass --target <url or exact title> to choose one.`);
    return candidates[0].page;
  }
  const q = String(matchQuery).trim();
  const prefixes = [];
  for (const raw of /^[a-z][a-z0-9+.-]*:\/\//i.test(q) || /^(?:file|data|about):/i.test(q) ? [q] : [`http://${q}`, `https://${q}`]) {
    try {
      prefixes.push(new URL(raw).href);
    } catch {}
  }
  const hit =
    candidates.find((c) => prefixes.some((prefix) => c.url.startsWith(prefix))) ||
    candidates.find((c) => c.title.toLowerCase() === q.toLowerCase());
  if (!hit) {
    const origins = [...new Set(candidates.map((c) => c.url.replace(/^([a-z][a-z0-9+.-]*:\/\/[^/?#]*).*$/i, "$1").replace(/^(file|data|about):.*$/i, "$1:")))];
    throw new Error(`No CDP page matched --target '${matchQuery}' (URL prefix, host or exact title). Open pages: ${origins.join("; ")}`);
  }
  return hit.page;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${safeErr(err)}`);
    process.exit(2);
  }
  if (args.help) {
    console.log(cliUsage(
      "Usage: node skill/scripts/audit-runtime.mjs (<draft.html|draft-dir|url>... | --cdp <port|url> [--target <match>] | --storybook <url|index.json> | --wiring-before <a> --wiring-after <b>) [--routes /,/about] [--out <file>] [--theme-toggle <sel>] [--actions <states.json>] [--fail-on-unreachable-action] [--live] [--browser chromium|firefox|webkit] [--brand <DESIGN.md>] [--mask <selectors>] [--lighthouse] [--extended-viewports] [--zero-js] [--focus-aaa] [--reflow-400] [--max-accent-area 0.10] [--annotate-failures] [--inspect [--selector <sel>] [--patch <css>] [--interactive]] [--no-hide-overlays] [--skip-interactions] [--same-origin-only] [--no-sandbox] [--max-stories <n>] [--shard <i/n>] [--concurrency <n>] [--screenshot <out.png> [--pins]] [--screenshot-diff <baseline.png> [--diff-threshold 1.0]] [--axe <path>] [--executable-path <path>] [--skip-shell-check] [--shell] [--profile wcag22-aa|wcag21-aa|design-system|strict] [--rule-set <version>] [--fail-on floor|reflex|finish|none] [--no-timestamp] [--json] [--self-test] [--help]\n" +
        EXIT_CODES_HELP + " (runtime: default --fail-on floor = any page failed; --no-timestamp or SOURCE_DATE_EPOCH omits volatile timings from the JSON; Chromium runs in its OS sandbox, --no-sandbox or DSAF_NO_SANDBOX=1 turns it off for containers/CI running as root; an audited page may not navigate to another scheme or, for file:, outside its directory, popups are closed, --same-origin-only also blocks leaving the starting origin)"
    ));
    process.exit(0);
  }
  if (args.selfTest) process.exit(await runSelfTest());

  if (Boolean(args.wiringBefore) !== Boolean(args.wiringAfter)) {
    console.error("Error: --wiring-before and --wiring-after must both be provided together.");
    process.exit(2);
  }
  let targets;
  let urlsOrFiles;
  let axePath;
  let outputGuardRoots = [];
  let preDecodedDiffImg = null;
  let resolvedBrandPath = null;
  let actionStates = [];
  const validateUrlOrDataTarget = (rawTarget, label) => {
    if (/^data:/i.test(rawTarget)) {
      if (!/^data:[^,]*,/i.test(rawTarget)) {
        throw new Error(`Invalid data: URL for ${label}: ${rawTarget}`);
      }
      return;
    }
    if (/^file:/i.test(rawTarget)) {
      let fsPath;
      try {
        const parsedFile = new URL(rawTarget);
        if (parsedFile.protocol !== "file:") throw new Error("not file");
        fsPath = fileURLToPath(parsedFile);
      } catch {
        throw new Error(`Invalid file:// URL for ${label}: ${rawTarget}`);
      }
      if (!existsSync(fsPath) || !statSync(fsPath).isFile()) {
        throw new Error(`${label} file:// target not found or not a file: ${fsPath}`);
      }
      return;
    }
    if (/^https?:/i.test(rawTarget)) {
      if (!/^https?:\/\//i.test(rawTarget)) {
        throw new Error(`URL for ${label} must start with http:// or https://: ${rawTarget}`);
      }
      let parsed;
      try {
        parsed = new URL(rawTarget);
      } catch {
        throw new Error(`Invalid URL for ${label}: ${rawTarget}`);
      }
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
        throw new Error(`URL for ${label} must include a valid hostname: ${rawTarget}`);
      }
      return;
    }
    throw new Error(`Unsupported URL scheme for ${label}: ${rawTarget}`);
  };
  try {
    if (args.outFile) assertWritableOutputFile(args.outFile, "--out");
    if (args.screenshot) assertWritableOutputFile(args.screenshot, "--screenshot");
    const validateWiringTarget = (rawTarget, label) => {
      if (!rawTarget) return;
      if (/^(?:https?|file|data):/i.test(rawTarget)) {
        validateUrlOrDataTarget(rawTarget, label);
        return;
      }
      const absW = resolve(rawTarget);
      if (!existsSync(absW) || !statSync(absW).isFile()) {
        throw new Error(`${label} file not found: ${absW}`);
      }
    };
    validateWiringTarget(args.wiringBefore, "Wiring baseline");
    validateWiringTarget(args.wiringAfter, "Wiring after");
    if (args.actions) {
      const absActions = resolve(args.actions);
      let actionsLstat;
      try {
        actionsLstat = lstatSync(absActions);
      } catch (e) {
        if (e?.code === "ENOENT" || e?.code === "ENOTDIR") {
          throw new Error(`--actions file not found: ${absActions}`);
        }
        throw new Error(`--actions path could not be accessed (${e?.code || e?.message || "error"}): ${absActions}`);
      }
      if (actionsLstat.isSymbolicLink()) {
        throw new Error(`Refusing symlink for --actions: ${absActions}`);
      }
      if (!actionsLstat.isFile()) throw new Error(`--actions path is not a regular file: ${absActions}`);
      if (actionsLstat.size > 10_000_000) {
        throw new Error(`--actions file exceeds 10 MB limit (${actionsLstat.size} bytes): ${absActions}`);
      }
      let rawActions;
      let actionsFd;
      try {
        actionsFd = openSync(absActions, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        const actionsFstat = fstatSync(actionsFd);
        if (!actionsFstat.isFile()) {
          throw new Error(`--actions path is not a regular file: ${absActions}`);
        }
        if (actionsFstat.size > 10_000_000) {
          throw new Error(`--actions file exceeds 10 MB limit (${actionsFstat.size} bytes): ${absActions}`);
        }
        rawActions = JSON.parse(readFileSync(actionsFd, "utf8"));
      } catch (e) {
        if (e?.message?.startsWith("--actions")) throw e;
        throw new Error(`--actions file could not be loaded as valid JSON: ${e?.message || String(e)}`);
      } finally {
        if (actionsFd !== undefined) {
          try {
            closeSync(actionsFd);
          } catch {}
        }
      }
      actionStates = parseRuntimeActions(rawActions);
    }
    if (args.cdp) {
      if (args.browser === "webkit" || args.browser === "firefox") {
        throw new Error(`Cannot combine '--cdp' with '--browser ${args.browser}' (CDP requires Chromium).`);
      }
      if (args.targets.length > 0 || args.storybook) {
        throw new Error("Cannot combine '--cdp' with target URLs/files or '--storybook'.");
      }
      // B7: every action state starts from a reload, which an attached live tab must never get.
      if (args.actions) throw new Error("Cannot combine '--cdp' with '--actions' (action states reload the page).");
      if (/^\d+$/.test(args.cdp)) {
        const port = Number.parseInt(args.cdp, 10);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`Invalid --cdp port '${args.cdp}'. Expected integer 1..65535.`);
        }
      } else {
        if (!/^(?:https?|wss?):\/\//i.test(args.cdp)) {
          throw new Error(`Invalid --cdp endpoint '${args.cdp}'. Expected http(s):// or ws(s):// URL with hostname.`);
        }
        let cdpUrl;
        try {
          cdpUrl = new URL(args.cdp);
        } catch {
          throw new Error(`Invalid --cdp endpoint '${args.cdp}'. Expected port number or http(s)/ws(s) URL.`);
        }
        if (!["http:", "https:", "ws:", "wss:"].includes(cdpUrl.protocol) || !cdpUrl.hostname) {
          throw new Error(`Invalid --cdp endpoint '${args.cdp}'. Expected http(s):// or ws(s):// URL with hostname.`);
        }
        if (process.env.DSAF_BLOCK_PRIVATE_HOSTS === "1") {
          const ch = cdpUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
          if (ch !== "localhost" && ch !== "127.0.0.1" && ch !== "::1") {
            throw new Error(`Disallowed non-loopback --cdp host '${cdpUrl.hostname}' under DSAF_BLOCK_PRIVATE_HOSTS=1.`);
          }
        }
      }
    }
    if (args.executablePath) {
      const absExe = resolve(args.executablePath);
      if (!existsSync(absExe) || !statSync(absExe).isFile()) {
        throw new Error(`Explicit --executable-path not found or not a file: ${absExe}`);
      }
    }
    if (args.brand) {
      const absBrand = resolve(args.brand);
      resolvedBrandPath = resolveSafeBrandDesignMd(absBrand, {
        notFoundMessage: `DESIGN.md file not found for --brand: ${absBrand}`,
      }).fileAbs;
    }
    if (args.screenshotDiff) {
      const absDiff = resolve(args.screenshotDiff);
      let diffSt;
      try {
        diffSt = statSync(absDiff);
      } catch {
        diffSt = null;
      }
      if (!diffSt || !diffSt.isFile()) {
        throw new Error(`Screenshot baseline file not found: ${absDiff}`);
      }
      if (diffSt.size > 50_000_000) {
        throw new Error(`Screenshot baseline exceeds 50 MB limit (${diffSt.size} bytes): ${absDiff}`);
      }
      preDecodedDiffImg = decodePngRgba(readFileSync(absDiff));
    }
    if (args.screenshot && args.screenshotDiff && canonFilePath(args.screenshot) === canonFilePath(args.screenshotDiff)) {
      throw new Error("--screenshot and --screenshot-diff cannot resolve to the same file.");
    }
    if (args.outFile && args.screenshot && canonFilePath(args.outFile) === canonFilePath(args.screenshot)) {
      throw new Error("--out and --screenshot cannot resolve to the same file.");
    }
    if (args.outFile && args.screenshotDiff && canonFilePath(args.outFile) === canonFilePath(args.screenshotDiff)) {
      throw new Error("--out and --screenshot-diff cannot resolve to the same file.");
    }
    targets = expandRouteTargets([...args.targets], args.routes);
    for (const t of targets) {
      if (/^(?:https?|file|data):/i.test(t)) {
        validateUrlOrDataTarget(t, "Target");
        continue;
      }
      const absT = resolve(t);
      let tLst = null;
      try {
        tLst = lstatSync(absT);
      } catch (err) {
        if (err?.code === "ENOENT") throw new Error(`Target not found: ${absT}`);
        throw err;
      }
      if (tLst.isSymbolicLink() && !existsSync(absT)) {
        throw new Error(`Target is a broken symlink: ${absT}`);
      }
    }
    if (args.storybook) {
      if (/^https?:/i.test(args.storybook)) {
        if (!/^https?:\/\//i.test(args.storybook)) {
          throw new Error(`--storybook URL must start with http:// or https://: ${args.storybook}`);
        }
        let sbUrl;
        try {
          sbUrl = new URL(args.storybook);
        } catch {
          throw new Error(`Invalid --storybook URL: ${args.storybook}`);
        }
        if ((sbUrl.protocol !== "http:" && sbUrl.protocol !== "https:") || !sbUrl.hostname) {
          throw new Error(`--storybook URL must include a valid hostname: ${args.storybook}`);
        }
      } else {
        let absSb;
        if (/^file:/i.test(args.storybook)) {
          try {
            const parsedFile = new URL(args.storybook);
            if (parsedFile.protocol !== "file:") throw new Error("not file");
            absSb = fileURLToPath(parsedFile);
          } catch {
            throw new Error(`Invalid file:// URL for --storybook: ${args.storybook}`);
          }
        } else {
          absSb = resolve(args.storybook);
        }
        if (!existsSync(absSb) || !statSync(absSb).isFile()) {
          throw new Error(`Storybook index file not found: ${absSb}`);
        }
        const sbUrls = await resolveStorybookUrls(args.storybook, args.maxStories, args.shard);
        targets.push(...sbUrls);
      }
    }
    const isCdpAttachedArg = Boolean(args.cdp);
    if (!isCdpAttachedArg && targets.length === 0 && !args.storybook && !(args.wiringBefore && args.wiringAfter)) {
      throw new Error("specify target draft/url, --cdp <port>, or --self-test.");
    }
    urlsOrFiles = isCdpAttachedArg ? ["cdp://attached-target"] : collectHtmlFiles(targets);
    if (!isCdpAttachedArg && !args.storybook && urlsOrFiles.length === 0 && (!(args.wiringBefore && args.wiringAfter) || args.screenshotDiff || args.screenshot)) {
      throw new Error(`no HTML files or URLs found for target(s): ${targets.join(", ")}`);
    }
    if (!isCdpAttachedArg && !args.storybook && (args.screenshot || args.screenshotDiff) && urlsOrFiles.length > 1) {
      throw new Error("Options '--screenshot' and '--screenshot-diff' require a single resolved target.");
    }
    const guardSet = new Set();
    const addGuardRoot = (dir) => {
      if (!dir) return;
      const absDir = resolve(dir);
      guardSet.add(absDir);
      const gitRoot = findGitRoot(absDir);
      if (gitRoot) guardSet.add(resolve(gitRoot));
    };
    if (args.rootDir) addGuardRoot(args.rootDir);
    for (const rawT of [...targets, ...urlsOrFiles]) {
      if (/^(?:https?|data):/i.test(rawT)) continue;
      let fsT = null;
      if (/^file:/i.test(rawT)) {
        try {
          fsT = fileURLToPath(new URL(rawT));
        } catch {
          fsT = null;
        }
      } else {
        fsT = resolve(String(rawT).split(/[?#]/)[0]);
      }
      if (fsT && existsSync(fsT)) {
        try {
          addGuardRoot(statSync(fsT).isDirectory() ? fsT : dirname(fsT));
        } catch {}
      }
    }
    outputGuardRoots = [...guardSet];
    if (args.outFile) validateOutputAgainstRoots(args.outFile, "--out", outputGuardRoots);
    if (args.screenshot) validateOutputAgainstRoots(args.screenshot, "--screenshot", outputGuardRoots);
    if (args.annotateFailures && !isCdpAttachedArg) {
      const preAnnCount = Math.max(1, urlsOrFiles.length);
      for (let i = 0; i < preAnnCount; i++) {
        const annCand = args.screenshot
          ? args.screenshot.replace(/\.png$/i, "") + "-annotated.png"
          : args.outFile
          ? join(dirname(resolve(args.outFile)), `annotated-${i + 1}.png`)
          : resolve(preAnnCount > 1 ? `annotated-failures-${i + 1}.png` : "annotated-failures.png");
        validateOutputAgainstRoots(annCand, "--annotate-failures", outputGuardRoots);
      }
    }
    const preSearchPaths = [...targets, args.wiringBefore, args.wiringAfter].filter(Boolean);
    axePath = findAxe(args.axePath, preSearchPaths);
  } catch (err) {
    console.error(`Error: ${safeErr(err)}`);
    process.exit(2);
  }

  if (args.storybook && /^https?:\/\//i.test(args.storybook)) {
    try {
      const sbUrls = await resolveStorybookUrls(args.storybook, args.maxStories, args.shard);
      targets.push(...sbUrls);
      urlsOrFiles = Boolean(args.cdp) ? ["cdp://attached-target"] : collectHtmlFiles(targets);
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(2);
    }
  }
  const isCdpAttached = Boolean(args.cdp);
  // C7: a shard with no stories (more shards than stories) is an empty, passing run, not a usage error.
  if (!isCdpAttached && urlsOrFiles.length === 0 && !args.shard && (!(args.wiringBefore && args.wiringAfter) || args.screenshotDiff || args.screenshot)) {
    console.error(`Error: no HTML files or URLs found for target(s): ${escCtl(targets.join(", "))}`);
    process.exit(2);
  }
  if (!isCdpAttached && (args.screenshot || args.screenshotDiff) && urlsOrFiles.length > 1) {
    console.error("Error: Options '--screenshot' and '--screenshot-diff' require a single resolved target.");
    process.exit(2);
  }

  const searchPaths = [...targets, args.wiringBefore, args.wiringAfter].filter(Boolean);
  const pw = loadPlaywright(searchPaths);
  const { chromium } = pw;
  const browser = isCdpAttached
    ? await chromium.connectOverCDP(normalizeCdpEndpoint(args.cdp))
    : await launchBrowser(pw, args.browser, args.executablePath, args.noSandbox);

  if (args.inspect) {
    let inspRes;
    try {
      const page = isCdpAttached
        ? await findCdpPage(browser, args.cdpTarget)
        : await browser.newPage({ acceptDownloads: false, serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
      const inspNavNotes = [];
      const inspNav = await installNavPolicy(page, isCdpAttached ? page.url() : toUrl(urlsOrFiles[0] || "about:blank"), {
        cdp: isCdpAttached,
        sameOriginOnly: args.sameOriginOnly,
        notes: inspNavNotes,
      });
      try {
        if (!isCdpAttached && urlsOrFiles.length > 0 && process.env.DSAF_BLOCK_PRIVATE_HOSTS === "1") {
          const inspUrl = toUrl(urlsOrFiles[0]);
          if (/^https?:/i.test(inspUrl)) {
            const u = new URL(inspUrl);
            if (await resolveHostDisallowed(u.hostname, { blockLoopback: false })) {
              throw new Error(`dsaf_inspect rejects disallowed metadata or private host '${u.hostname}'.`);
            }
          }
        }
        if (!isCdpAttached && urlsOrFiles.length > 0) {
          await page.goto(toUrl(urlsOrFiles[0]), { waitUntil: "domcontentloaded", timeout: 25000 });
          await page.waitForLoadState("load", { timeout: 10000 }).catch(() => null);
        }
        await inspNav.arm();
        if ((isCdpAttached && inspNav.hasCdpViolation()) || (!isCdpAttached && inspNav.hasBlockedInitial())) {
          throw new Error("dsaf navigation policy: disallowed navigation; inspect aborted.");
        }
        inspRes = await inspectElement(page, args.selector, {
          url: page.url(),
          patch: args.patch,
          interactive: args.interactive,
        });
      } finally {
        if (isCdpAttached) await inspNav.dispose();
        else await page.close().catch(() => {});
        for (const n of inspNavNotes) console.error(escCtl(n));
      }
    } finally {
      await browser.close().catch(() => {});
    }
    const outStr = JSON.stringify(inspRes, null, 2) + "\n";
    if (args.outFile) {
      writeValidatedBinaryFile(args.outFile, Buffer.from(outStr, "utf8"), "--out", outputGuardRoots);
    }
    if (args.json) {
      process.stdout.write(outStr);
    } else if (inspRes.found) {
      const patchNote = inspRes.patchPreview
        ? ` patchDeltaWCAG=${inspRes.patchPreview.delta.wcagContrast >= 0 ? "+" : ""}${inspRes.patchPreview.delta.wcagContrast}`
        : "";
      console.log(
        `DSAF INSPECT ${escCtl(inspRes.selector)}: <${escCtl(inspRes.element.tag)}> font=${inspRes.element.typography.fontSizePx}px contrast=${inspRes.element.colors.wcagContrast ?? "n/a"}:1 apcaLc=${inspRes.element.colors.apcaLc ?? "n/a"} hints=${inspRes.hints.length}${patchNote}`
      );
    } else {
      console.log(`DSAF INSPECT ${escCtl(inspRes.selector)}: NOT FOUND`);
    }
    return exitAfterStdoutFlush(inspRes.found ? 0 : 1);
  }

  const report = {
    schema: "dsaf-runtime/2",
    browser: args.browser,
    axeLoaded: Boolean(axePath),
    cdpAttached: isCdpAttached,
    files: [],
    wiringDiff: null,
    screenshotDiff: null,
    lighthouse: null,
    multiPageConsistency: null,
    brandDrift: null,
    craftQuality: null,
    slopScore: null,
    disabledAudit: null,
    forcedColors: null,
    wcag22Probes: null,
    modalEscapeStack: null,
    forensicResilience: null,
    annotatedScreenshots: [],
    findings: [],
    allPassed: true,
  };
  const routeSnapshots = [];
  const annotatedByTarget = [];
  let screenshotSaved = false;
  let screenshotDiffDone = false;

  try {
    const matrix = buildViewportMatrix(args.extendedViewports);

    // C7: one target = one page in its own browser context. --concurrency N runs N of them at a time; every result
    // is stored by input index, so the report is the same as a sequential run.
    const auditTarget = async (target, targetIndex) => {
      const pageErrors = [];
      const consoleErrors = [];
      const page = isCdpAttached
        ? await findCdpPage(browser, args.cdpTarget)
        : await browser.newPage({ acceptDownloads: false, serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
      const onPageError = (err) => pageErrors.push(err.message || String(err));
      const onConsole = (msg) => {
        if (msg.type && msg.type() === "error") {
          const txt = msg.text ? msg.text() : "";
          const locUrl = msg.location?.()?.url || "";
          if (/favicon\.ico(?:\?|$)/i.test(locUrl) || /favicon\.ico/i.test(txt)) return;
          consoleErrors.push(txt || "console.error");
        }
      };
      let needsAxeInject = true;
      const onFrameNavigated = (frame) => {
        if (frame === page.mainFrame()) needsAxeInject = true;
      };
      page.on("pageerror", onPageError);
      page.on("console", onConsole);
      page.on("framenavigated", onFrameNavigated);
      // Blocked navigations and closed popups are reported as notes in consoleErrors (they do not gate).
      const navPolicy = await installNavPolicy(page, isCdpAttached ? page.url() : toUrl(target), {
        cdp: isCdpAttached,
        sameOriginOnly: args.sameOriginOnly,
        notes: consoleErrors,
      });
      if (isCdpAttached) await navPolicy.arm();
      const findVisibleEl = async (sel) => {
        for (const h of await page.$$(sel)) {
          if (await h.isVisible().catch(() => false)) return h;
        }
        return null;
      };
      let cdpThemeToggleClicked = false;
      let cdpShellThemeClicked = false;
      let cdpDomChangedOnClick = false;
      let cdpToggleClicks = 0;
      const cdpBlockedBeforeProbe = isCdpAttached && navPolicy.hasCdpViolation();
      const cdpInitialDomTheme = isCdpAttached && !cdpBlockedBeforeProbe
        ? await page
            .evaluate(() => {
              const root = document.documentElement;
              const body = document.body;
              const appShell = document.querySelector("#app, #root, #__next") || document.querySelector("main");
              const meta = document.querySelector('meta[name="color-scheme"]');
              const getDataAttrs = (el) => {
                if (!el) return null;
                const entries = [];
                for (const a of el.attributes) {
                  if (a.name.startsWith("data-")) entries.push([a.name, a.value]);
                }
                entries.sort((a, b) => a[0].localeCompare(b[0], "en"));
                return Object.fromEntries(entries);
              };
              return {
                rootClassName: root.getAttribute("class"),
                rootDataAttrs: getDataAttrs(root),
                rootDataTheme: root.getAttribute("data-theme"),
                rootDataUxsTheme: root.getAttribute("data-uxs-theme"),
                rootDataMode: root.getAttribute("data-mode"),
                rootHasDark: root.classList.contains("dark"),
                rootHasLight: root.classList.contains("light"),
                rootStyleColorScheme: root.style.getPropertyValue("color-scheme"),
                rootStyleColorSchemePrio: root.style.getPropertyPriority("color-scheme"),
                bodyClassName: body ? body.getAttribute("class") : null,
                bodyDataAttrs: getDataAttrs(body),
                bodyDataTheme: body ? body.getAttribute("data-theme") : null,
                bodyDataUxsTheme: body ? body.getAttribute("data-uxs-theme") : null,
                bodyDataMode: body ? body.getAttribute("data-mode") : null,
                bodyHasDark: body ? body.classList.contains("dark") : false,
                bodyHasLight: body ? body.classList.contains("light") : false,
                bodyStyleColorScheme: body ? body.style.getPropertyValue("color-scheme") : "",
                bodyStyleColorSchemePrio: body ? body.style.getPropertyPriority("color-scheme") : "",
                appClassName: appShell ? appShell.getAttribute("class") : null,
                appDataAttrs: getDataAttrs(appShell),
                hasAppShell: Boolean(appShell),
                hasMeta: Boolean(meta),
                metaContent: meta ? meta.getAttribute("content") : null,
                shellThemeBtnPressed: Array.from(
                  document.querySelectorAll('[data-ux-shell-toolbar] [data-theme], button[data-theme]')
                ).map((b) => ({
                  theme: b.getAttribute("data-theme"),
                  ariaPressed: b.getAttribute("aria-pressed"),
                })),
              };
            })
            .catch(() => null)
        : null;
      const cdpInitialScroll = isCdpAttached && !cdpBlockedBeforeProbe ? await captureScrollPosition(page) : null;
      let cdpInjectedAxe = false;
      try {
        let storyReadiness = null;
        if (!isCdpAttached) {
          const targetUrl = toUrl(target);
          // C7: "networkidle" always costs 500 ms of silence, so it is only awaited while a request is in flight after load.
          // ponytail: a request first started by a timer after load is not waited for; Storybook has its own readiness wait below.
          const inflight = new Set();
          const reqStart = (r) => inflight.add(r);
          const reqEnd = (r) => inflight.delete(r);
          page.on("request", reqStart);
          page.on("requestfinished", reqEnd);
          page.on("requestfailed", reqEnd);
          await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
          await navPolicy.arm();
          await page.waitForLoadState("load", { timeout: 10000 }).catch(() => null);
          if (inflight.size > 0) {
            await page.waitForLoadState("networkidle", { timeout: 3500 }).catch(() => null);
            if (/^https?:\/\//i.test(targetUrl)) await page.waitForTimeout(300);
          } else {
            // Bounded by what the fixed waits used to add up to, so a page with an entrance animation is still measured after it.
            await waitForSettled(page, /^https?:\/\//i.test(targetUrl) ? 800 : 500);
          }
          page.off("request", reqStart);
          page.off("requestfinished", reqEnd);
          page.off("requestfailed", reqEnd);
          if (args.storybook) {
            storyReadiness = await waitForStoryReadiness(page, {
              expectedUrl: targetUrl,
              timeoutMs: 8000,
              throwOnTimeout: false,
            });
            if (!storyReadiness.ok) pageErrors.push(storyReadiness.reason);
          }
        }
        const cdpViolated = isCdpAttached && navPolicy.hasCdpViolation();
        if (cdpViolated) {
          pageErrors.push("dsaf navigation policy: disallowed CDP navigation; probing and screenshots skipped.");
        }
        const hiddenOverlaysCount = !cdpViolated && (args.live || isCdpAttached) && !args.noHideOverlays ? await hideConsentOverlays(page) : 0;

        const targetPathOnly = String(target || "").split(/[?#]/)[0];
        const fileRes = {
          file: formatRuntimeTargetLabel(target, isCdpAttached, page.url()),
          sourcePath: !isCdpAttached && !/^(?:https?|data|file):/i.test(target) ? resolve(targetPathOnly) : null,
          pageErrors,
          consoleErrors,
          hiddenOverlaysCount,
          storyReadiness,
          webVitals: cdpViolated ? null : await captureWebVitals(page),
          computedVars: cdpViolated ? null : await captureComputedRootVars(page),
          shell: null,
          interactions: null,
          screenshot: null,
          reducedMotion: null,
          pixelBehind: [],
          disabledAudit: null,
          forcedColors: null,
          wcag22Probes: null,
          modalEscapeStack: null,
          focusPixelDiff: null,
          textSpacingTorture: null,
          zoom200Resilience: null,
          darkLightPatches: null,
          diacriticsAndStates: null,
          zeroJsResilience: null,
          accentArea: null,
          annotatedScreenshot: null,
          craftQuality: null,
          slopScore: null,
          brandDrift: null,
          findings: [],
          checks: [],
          passed: true,
        };

        if (!cdpViolated) {
        const isIndexHtml = !/^data:/i.test(target) && basename(target.split(/[?#]/)[0]).toLowerCase() === "index.html";
        if (!args.skipShellCheck && !isIndexHtml) {
          fileRes.shell = await auditShellContract(page);
          // A3 (0.19): only a Preview Shell is held to the shell contract. A page is expected to be one when it
          // carries the toolbar, lives under draft/ (the skill's preview convention), or --shell says so.
          const shellExpected = args.shell || /(^|[\\/])draft[\\/]/.test(target);
          if (!fileRes.shell.present && !shellExpected) {
            fileRes.shell = { present: false, skipped: "not-a-preview-shell", failures: [] };
          }
          if (fileRes.shell.failures.length > 0) {
            fileRes.passed = false;
            report.allPassed = false;
          }
        }

        if (args.live && !args.skipInteractions && !fileRes.shell?.present && !isCdpAttached) {
          fileRes.interactions = await auditLiveInteractions(page, args.themeToggle);
          if (fileRes.interactions.failures.length > 0) {
            fileRes.passed = false;
            report.allPassed = false;
          }
        }

        if (args.screenshot && !screenshotSaved) {
          if (!isCdpAttached) await page.setViewportSize({ width: 1440, height: 900 });
          const pinsBtn = args.pins ? await page.$('#uxs-pins-btn, [data-uxs-group="pins"] button') : null;
          let toggledPins = false;
          if (pinsBtn) {
            const curPins = await page.evaluate(() => document.documentElement.getAttribute("data-uxs-pins"));
            if (curPins !== "on") {
              await pinsBtn.click();
              await waitForSettled(page, 150);
              toggledPins = true;
            }
          }
          try {
            const shotBuf = await captureStabilizedScreenshot(page, { fullPage: false, mask: args.mask });
            fileRes.screenshot = writeValidatedBinaryFile(args.screenshot, shotBuf, "--screenshot", outputGuardRoots);
            screenshotSaved = true;
          } finally {
            if (toggledPins && pinsBtn) await pinsBtn.click().catch(() => {});
          }
        }

        if (args.screenshotDiff && !screenshotDiffDone) {
          if (!isCdpAttached) await page.setViewportSize({ width: 1440, height: 900 });
          const pinsBtn = args.pins ? await page.$('#uxs-pins-btn, [data-uxs-group="pins"] button') : null;
          let toggledPins = false;
          if (pinsBtn) {
            const curPins = await page.evaluate(() => document.documentElement.getAttribute("data-uxs-pins"));
            if (curPins !== "on") {
              await pinsBtn.click();
              await waitForSettled(page, 150);
              toggledPins = true;
            }
          }
          let curBuf;
          try {
            curBuf = await captureStabilizedScreenshot(page, { fullPage: false, mask: args.mask });
          } finally {
            if (toggledPins && pinsBtn) await pinsBtn.click().catch(() => {});
          }
          const absBase = resolve(args.screenshotDiff);
          const baseImg = preDecodedDiffImg || decodePngRgba(readFileSync(absBase));
          const curImg = decodePngRgba(curBuf);
          const diff = computeImagePixelDiffRatio(baseImg, curImg);
          report.screenshotDiff = {
            baseline: absBase,
            thresholdPct: args.diffThreshold,
            ...diff,
            passed: !diff.sizeMismatch && diff.diffPct <= args.diffThreshold,
          };
          if (!report.screenshotDiff.passed) {
            fileRes.passed = false;
            report.allPassed = false;
            fileRes.findings.push({
              ruleId: "dsaf/runtime-screenshot-diff",
              tier: "floor",
              severity: "error",
              engine: "dsaf",
              file: fileRes.file,
              line: 1,
              message: diff.sizeMismatch
                ? "Screenshot size differs from the baseline."
                : `Screenshot differs from the baseline by ${diff.diffPct}% (threshold ${args.diffThreshold}%).`,
            });
          }
          screenshotDiffDone = true;
        }

        fileRes.pixelBehind = await probePixelBehindElements(page);
        if (fileRes.pixelBehind.some((p) => !p.pass)) {
          fileRes.passed = false;
          report.allPassed = false;
        }

        let observedThemeMech = null;
        const stateFindings = [];
        const stateNeedsReview = [];
        // B7: each action state is one more entry of the state matrix: reload, run its steps, then the same per-state
        // probes (geometry, axe) run and their findings carry `action:<name>` in `states`.
        // ponytail: action states are audited at desktop 1440 light only, and without the hover-contrast probe (it moves
        // the pointer, which can undo a state reached by `hover`); add a viewport/theme key per state if that is needed.
        const loadedUrl = page.url();
        const pageActions = actionStates.filter((st) => !st.match || fileRes.file.includes(st.match) || loadedUrl.includes(st.match));
        const actionFailures = [];
        const reloadLoaded = async () => {
          await page.goto(loadedUrl, { waitUntil: "load", timeout: 30000 });
          if (/^https?:\/\//i.test(loadedUrl)) await page.waitForLoadState("networkidle", { timeout: 3500 }).catch(() => null);
          await waitForSettled(page, 500);
        };
        if (pageActions.length > 0) fileRes.actionStates = [];
        for (const m of [...matrix, ...pageActions.map((st) => ({ name: `action:${st.name}`, width: 1440, height: 900, theme: "light", isMobile: false, action: st }))]) {
          if (!isCdpAttached) {
            await page.setViewportSize({ width: m.width, height: m.height });
          }
          await page.emulateMedia({ colorScheme: m.theme });
          if ((args.live || isCdpAttached) && !args.noHideOverlays) {
            fileRes.hiddenOverlaysCount += await hideConsentOverlays(page);
          }
          const snapDomThemeAttrs = () =>
            page.evaluate(() => {
              const r = document.documentElement;
              const b = document.body;
              const aShell = document.querySelector("#app, #root, #__next") || document.querySelector("main");
              const getDataAttrs = (el) => {
                if (!el) return null;
                const entries = [];
                for (const a of el.attributes) {
                  if (a.name.startsWith("data-")) entries.push([a.name, a.value]);
                }
                entries.sort((a, b2) => a[0].localeCompare(b2[0], "en"));
                return Object.fromEntries(entries);
              };
              return {
                rClassName: r.getAttribute("class"),
                bClassName: b ? b.getAttribute("class") : null,
                rDataAttrs: getDataAttrs(r),
                bDataAttrs: getDataAttrs(b),
                aClassName: aShell ? aShell.getAttribute("class") : null,
                aDataAttrs: getDataAttrs(aShell),
                rDark: r.classList.contains("dark"),
                rLight: r.classList.contains("light"),
                bDark: Boolean(b?.classList.contains("dark")),
                bLight: Boolean(b?.classList.contains("light")),
                rDT: r.getAttribute("data-theme"),
                rDU: r.getAttribute("data-uxs-theme"),
                rDM: r.getAttribute("data-mode"),
                bDT: b?.getAttribute("data-theme") ?? null,
                bDU: b?.getAttribute("data-uxs-theme") ?? null,
                bDM: b?.getAttribute("data-mode") ?? null,
              };
            });
          const inferObservedThemeMech = (prevDom, nextDom) => {
            if (!prevDom || !nextDom) return null;
            if (prevDom.rDark !== nextDom.rDark) {
              return prevDom.rLight === nextDom.rLight && !prevDom.rLight && !nextDom.rLight
                ? { target: "root", kind: "class-dark-only" }
                : { target: "root", kind: "class-pair" };
            }
            if (prevDom.bDark !== nextDom.bDark) {
              return prevDom.bLight === nextDom.bLight && !prevDom.bLight && !nextDom.bLight
                ? { target: "body", kind: "class-dark-only" }
                : { target: "body", kind: "class-pair" };
            }
            if (prevDom.rDU !== nextDom.rDU) return { target: "root", kind: "attr", attr: "data-uxs-theme" };
            if (prevDom.rDT !== nextDom.rDT) return { target: "root", kind: "attr", attr: "data-theme" };
            if (prevDom.rDM !== nextDom.rDM) return { target: "root", kind: "attr", attr: "data-mode" };
            if (prevDom.bDU !== nextDom.bDU) return { target: "body", kind: "attr", attr: "data-uxs-theme" };
            if (prevDom.bDT !== nextDom.bDT) return { target: "body", kind: "attr", attr: "data-theme" };
            if (prevDom.bDM !== nextDom.bDM) return { target: "body", kind: "attr", attr: "data-mode" };
            return null;
          };
          const applyDomThemeFallback = async (theme) => {
            await page.evaluate(
              ({ th, mech }) => {
                const root = document.documentElement;
                const body = document.body;
                let applied = false;
                if (mech) {
                  const el = mech.target === "body" && body ? body : root;
                  if (mech.kind === "class-dark-only") {
                    el.classList.toggle("dark", th === "dark");
                    applied = true;
                  } else if (mech.kind === "class-pair") {
                    el.classList.toggle("dark", th === "dark");
                    el.classList.toggle("light", th === "light");
                    applied = true;
                  } else if (mech.kind === "attr" && mech.attr) {
                    el.setAttribute(mech.attr, th);
                    applied = true;
                  }
                }
                if (!applied) {
                  if (root.classList.contains("dark") || root.classList.contains("light")) {
                    root.classList.toggle("dark", th === "dark");
                    if (root.classList.contains("light") || th === "light") root.classList.toggle("light", th === "light");
                    applied = true;
                  }
                  if (body && (body.classList.contains("dark") || body.classList.contains("light"))) {
                    body.classList.toggle("dark", th === "dark");
                    if (body.classList.contains("light") || th === "light") body.classList.toggle("light", th === "light");
                    applied = true;
                  }
                  for (const [el, attrs] of [
                    [root, ["data-theme", "data-uxs-theme", "data-mode"]],
                    [body, ["data-theme", "data-uxs-theme", "data-mode"]],
                  ]) {
                    if (!el) continue;
                    for (const attr of attrs) {
                      if (el.hasAttribute(attr)) {
                        el.setAttribute(attr, th);
                        applied = true;
                      }
                    }
                  }
                }
                if (!applied) {
                  const seenSheets = new Set();
                  const inspectRules = (rules, parentSel = "") => {
                    for (const rule of rules || []) {
                      if (applied) return;
                      if (rule.styleSheet && !seenSheets.has(rule.styleSheet)) {
                        seenSheets.add(rule.styleSheet);
                        try {
                          inspectRules(rule.styleSheet.cssRules, "");
                        } catch {}
                        if (applied) return;
                      }
                      if (rule.selectorText) {
                        const sel = rule.selectorText;
                        if (/\[data-uxs-theme\s*(?:=[^\]]+)?\]/i.test(sel)) {
                          root.setAttribute("data-uxs-theme", th);
                          applied = true;
                          return;
                        }
                        if (/\[data-theme\s*(?:=[^\]]+)?\]/i.test(sel)) {
                          root.setAttribute("data-theme", th);
                          applied = true;
                          return;
                        }
                        if (/\[data-mode\s*(?:=[^\]]+)?\]/i.test(sel)) {
                          root.setAttribute("data-mode", th);
                          applied = true;
                          return;
                        }
                        if (
                          /(?:^|[\s,>+~(])body\.dark(?![a-zA-Z0-9_-])/i.test(sel) ||
                          (/(?<![a-zA-Z0-9_-])body(?![a-zA-Z0-9_-])/i.test(parentSel) && /(?:^|[\s,>+~(])&\.dark(?![a-zA-Z0-9_-])/i.test(sel))
                        ) {
                          if (body) {
                            body.classList.toggle("dark", th === "dark");
                            applied = true;
                            return;
                          }
                        }
                        if (/(?:^|[\s,>+~(])(?:html|:root|&)?\.dark(?![a-zA-Z0-9_-])/i.test(sel)) {
                          root.classList.toggle("dark", th === "dark");
                          applied = true;
                          return;
                        }
                      }
                      if (rule.cssRules) inspectRules(rule.cssRules, rule.selectorText || parentSel);
                    }
                  };
                  for (const ss of Array.from(document.styleSheets || [])) {
                    if (applied) break;
                    if (seenSheets.has(ss)) continue;
                    seenSheets.add(ss);
                    try {
                      inspectRules(ss.cssRules, "");
                    } catch {}
                  }
                }
              },
              { th: theme, mech: observedThemeMech }
            );
          };
          const safeThemeClick = async (btn) => {
            const clickOnce = async () => {
              const beforeDom = await snapDomThemeAttrs().catch(() => null);
              await btn.click({ timeout: 4000 });
              await page.waitForTimeout(40);
              const afterDom = await snapDomThemeAttrs().catch(() => null);
              const inferred = inferObservedThemeMech(beforeDom, afterDom);
              if (inferred) observedThemeMech = inferred;
              return { ok: true, domChanged: JSON.stringify(beforeDom) !== JSON.stringify(afterDom) };
            };
            try {
              return await clickOnce();
            } catch {
              if (!args.noHideOverlays) {
                fileRes.hiddenOverlaysCount += await hideConsentOverlays(page);
                try {
                  return await clickOnce();
                } catch {
                  return { ok: false, domChanged: false };
                }
              }
              return { ok: false, domChanged: false };
            }
          };
          if (m.action) {
            let stepNo = 0;
            try {
              await reloadLoaded();
              if (args.live && !args.noHideOverlays) fileRes.hiddenOverlaysCount += await hideConsentOverlays(page);
              for (const step of m.action.steps) {
                stepNo++;
                await runActionStep(page, step);
              }
              await waitForSettled(page, 1000); // an opening animation is part of reaching the state
              fileRes.actionStates.push({ name: m.action.name, reached: true, steps: m.action.steps.length });
            } catch (stepErr) {
              // A step that cannot be done is a finding, never a crash; the state was not reached, so it is not probed.
              const failed = m.action.steps[stepNo - 1];
              const why = String(stepErr?.message || stepErr).split("\n")[0].slice(0, 200);
              actionFailures.push({ state: m.name, message: `Action state '${m.action.name}' was not reached: ${failed ? `step ${stepNo} (${describeActionStep(failed)}) failed` : "the page could not be reloaded"}: ${why}` });
              fileRes.actionStates.push({ name: m.action.name, reached: false, steps: m.action.steps.length, failedStep: stepNo });
              fileRes.passed = false;
              report.allPassed = false;
              continue;
            }
          } else if (args.themeToggle) {
            const curTheme = await page.evaluate(() => {
              const rootEl = document.documentElement;
              const bodyEl = document.body;
              const explicitDark =
                rootEl.classList.contains("dark") ||
                Boolean(bodyEl?.classList.contains("dark")) ||
                rootEl.getAttribute("data-theme") === "dark" ||
                rootEl.getAttribute("data-uxs-theme") === "dark" ||
                rootEl.getAttribute("data-mode") === "dark" ||
                bodyEl?.getAttribute("data-theme") === "dark" ||
                bodyEl?.getAttribute("data-uxs-theme") === "dark" ||
                bodyEl?.getAttribute("data-mode") === "dark";
              if (explicitDark) return "dark";
              const explicitLight =
                rootEl.classList.contains("light") ||
                Boolean(bodyEl?.classList.contains("light")) ||
                rootEl.getAttribute("data-theme") === "light" ||
                rootEl.getAttribute("data-uxs-theme") === "light" ||
                rootEl.getAttribute("data-mode") === "light" ||
                bodyEl?.getAttribute("data-theme") === "light" ||
                bodyEl?.getAttribute("data-uxs-theme") === "light" ||
                bodyEl?.getAttribute("data-mode") === "light";
              if (explicitLight) return "light";
              const parseBg = (bgStr) => {
                const m = String(bgStr || "").trim().match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)$/);
                if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
                if (!bgStr || String(bgStr).trim().toLowerCase() === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
                const c = document.createElement("canvas");
                c.width = 1;
                c.height = 1;
                const ctx = c.getContext("2d", { willReadFrequently: true });
                ctx.fillStyle = "rgba(0,0,0,0)";
                ctx.fillStyle = bgStr;
                ctx.fillRect(0, 0, 1, 1);
                const d = ctx.getImageData(0, 0, 1, 1).data;
                return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
              };
              const over = (fg, bg) => {
                const sa = Math.max(0, Math.min(1, fg.a));
                const da = Math.max(0, Math.min(1, bg.a));
                const oa = sa + da * (1 - sa);
                if (oa <= 1e-6) return { r: 0, g: 0, b: 0, a: 0 };
                return {
                  r: (fg.r * sa + bg.r * da * (1 - sa)) / oa,
                  g: (fg.g * sa + bg.g * da * (1 - sa)) / oa,
                  b: (fg.b * sa + bg.b * da * (1 - sa)) / oa,
                  a: oa,
                };
              };
              const lum = ({ r, g, b }) => {
                const f = (v) => {
                  const s = v / 255;
                  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
                };
                return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
              };
              let effBg = parseBg(getComputedStyle(rootEl).backgroundColor);
              if (bodyEl) effBg = over(parseBg(getComputedStyle(bodyEl).backgroundColor), effBg);
              if (effBg.a < 0.5) {
                const SKIP_SHELL_TAGS = new Set([
                  "SCRIPT", "STYLE", "LINK", "META", "TEMPLATE", "NOSCRIPT",
                  "BUTTON", "A", "INPUT", "SELECT", "TEXTAREA", "SVG", "IMG", "DIALOG", "NAV", "ASIDE",
                ]);
                const minW = Math.min(window.innerWidth * 0.4, 200);
                let bestShellBg = null;
                let bestArea = 0;
                const candidates = document.querySelectorAll("main, #__next, #root, #app, body > *, body > * > *, body > * > * > *");
                for (let ci = 0; ci < candidates.length && ci < 80; ci++) {
                  const cand = candidates[ci];
                  if (SKIP_SHELL_TAGS.has(cand.tagName)) continue;
                  const ccs = getComputedStyle(cand);
                  if (ccs.display === "none" || ccs.visibility === "hidden" || parseFloat(ccs.opacity) === 0) continue;
                  const cr = cand.getBoundingClientRect();
                  if (cr.width < minW || cr.height < 32) continue;
                  const cBg = parseBg(ccs.backgroundColor);
                  if (cBg.a < 0.5) continue;
                  const area = cr.width * cr.height;
                  if (area > bestArea) {
                    bestArea = area;
                    bestShellBg = cBg;
                  }
                }
                if (bestShellBg) effBg = over(bestShellBg, effBg);
              }
              if (effBg.a >= 0.5) {
                return lum(effBg) < 0.25 ? "dark" : "light";
              }
              let inkEl = null;
              for (const cand of document.querySelectorAll("h1, h2, p")) {
                const ics = getComputedStyle(cand);
                if (ics.display !== "none" && ics.visibility !== "hidden" && parseFloat(ics.opacity) !== 0 && (cand.textContent || "").trim()) {
                  inkEl = cand;
                  break;
                }
              }
              inkEl = inkEl || bodyEl || rootEl;
              if (inkEl) {
                const textCol = parseBg(getComputedStyle(inkEl).color);
                if (textCol && textCol.a >= 0.5) {
                  if (lum(textCol) < 0.25) return "light";
                  if (lum(textCol) > 0.65) return "dark";
                }
              }
              const rootCs = (getComputedStyle(rootEl).colorScheme || "").toLowerCase();
              const bodyCs = (getComputedStyle(bodyEl || rootEl).colorScheme || "").toLowerCase();
              const effCs = bodyCs && bodyCs !== "normal" ? bodyCs : rootCs;
              const hasLight = effCs.includes("light");
              const hasDark = effCs.includes("dark");
              if (hasDark && !hasLight) return "dark";
              if (hasDark && hasLight && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) return "dark";
              return "light";
            });
            if (curTheme !== m.theme) {
              const tog = await findVisibleEl(args.themeToggle);
              const res = tog ? await safeThemeClick(tog) : { ok: false, domChanged: false };
              if (res.ok && isCdpAttached) {
                cdpThemeToggleClicked = true;
                cdpToggleClicks++;
                if (res.domChanged) cdpDomChangedOnClick = true;
              }
              if (!res.ok) await applyDomThemeFallback(m.theme);
            }
          } else {
            const themeBtn = await findVisibleEl(`[data-ux-shell-toolbar] [data-theme="${m.theme}"], button[data-theme="${m.theme}"]`);
            if (themeBtn) {
              const res = await safeThemeClick(themeBtn);
              if (res.ok && isCdpAttached) {
                cdpShellThemeClicked = true;
                cdpToggleClicks++;
                if (res.domChanged) cdpDomChangedOnClick = true;
              }
              if (!res.ok) await applyDomThemeFallback(m.theme);
            } else {
              await applyDomThemeFallback(m.theme);
            }
          }
          await waitForSettled(page, 150);

          const geom = await auditGeometryApcaInventoryAndSlop(page, m.isMobile, isCdpAttached);
          const hoverFails = m.isMobile || isCdpAttached || m.action ? [] : await auditFilledButtonHoverContrast(page);
          let axeViolations = [];
          let axeIncomplete = [];
          if (axePath) {
            try {
              if (needsAxeInject) {
                const tagHandle = await page.addScriptTag({ path: axePath });
                needsAxeInject = false;
                if (isCdpAttached) {
                  cdpInjectedAxe = true;
                  if (tagHandle) {
                    await tagHandle.evaluate((el) => el.setAttribute("data-dsaf-injected-axe", "1")).catch(() => {});
                  }
                }
              }
              axeViolations = await page.evaluate(async () => {
                const res = await window.axe.run(
                  { include: [["html"]], exclude: [["nextjs-portal"], ["vite-error-overlay"], ["[data-nextjs-toast]"], ["[data-nextjs-dialog-overlay]"], ["#__next-build-indicator"]] },
                  { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa", "best-practice"] }, preload: false }
                );
                const slim = (v) => ({
                  id: v.id,
                  impact: v.impact,
                  count: v.nodes.length,
                  help: v.help,
                  helpUrl: v.helpUrl,
                  tags: v.tags,
                  // Q3 (0.19): best-practice rules are advice, not WCAG failures -> reported at Reflex, never gate.
                  gate: !v.tags.includes("best-practice"),
                  nodes: v.nodes.slice(0, 10).map((n) => n.target.flat().join(" ")),
                });
                return { violations: res.violations.map(slim), incomplete: res.incomplete.map(slim) };
              });
              axeIncomplete = axeViolations.incomplete;
              axeViolations = axeViolations.violations;
            } catch (axeErr) {
              axeViolations = [{ id: "axe-execution-error", impact: "serious", count: 1, detail: axeErr?.message || String(axeErr) }];
            }
          }

          const ok =
            geom.docOverflow === 0 &&
            geom.bodyOverflow === 0 &&
            !geom.headerBloat &&
            geom.crushedBadges.length === 0 &&
            geom.clippedTables.length === 0 &&
            (geom.tableHeaderFails?.length || 0) === 0 &&
            geom.childOverflows.length === 0 &&
            geom.smallTargets.length === 0 &&
            geom.clippedTargets.length === 0 &&
            geom.borderFails.length === 0 &&
            geom.focusLeaks.length === 0 &&
            geom.badTransitions.length === 0 &&
            geom.hiddenAtRest.length === 0 &&
            geom.inlineHeightMismatches.length === 0 &&
            geom.coveredText.length === 0 &&
            geom.rtlChecks.passed &&
            hoverFails.length === 0 &&
            axeViolations.every((v) => v.gate === false);
          const chan = stateChannelFindings({ state: m.name, geom, hoverFails, axeViolations, axeIncomplete });
          stateFindings.push(...chan.findings);
          stateNeedsReview.push(...chan.needsReview);

          if (!ok) {
            fileRes.passed = false;
            report.allPassed = false;
          }
          fileRes.checks.push({ state: m.name, passed: ok, ...geom, hoverFails, axeViolations });
          if (m.theme === "dark" && !m.isMobile && !fileRes.diacriticsAndStatesDark) {
            fileRes.diacriticsAndStatesDark = await auditDiacriticsIosAndStates(page, {
              mode: "desktop",
              file: fileRes.file,
              readOnly: isCdpAttached,
            });
            if (!fileRes.diacriticsAndStatesDark.passed) {
              fileRes.passed = false;
              report.allPassed = false;
            }
          }
          if (m.theme === "dark" && !fileRes.darkLightPatches) {
            fileRes.darkLightPatches = await auditThemeScopeAndDarkPatches(page, { file: fileRes.file });
            fileRes.darkLightPatches.findings = fileRes.darkLightPatches.findings.map((f) => ({ ...f, file: fileRes.file }));
          }
          if (m.isMobile && !fileRes.diacriticsAndStatesMobile) {
            fileRes.diacriticsAndStatesMobile = await auditDiacriticsIosAndStates(page, { mode: "mobile", file: fileRes.file });
            if (!fileRes.diacriticsAndStatesMobile.passed) {
              fileRes.passed = false;
              report.allPassed = false;
            }
          }
          if (isCdpAttached && m.name === "desktop-1440-light") break;
        }
        // B7: the probes below audit the page as loaded, not the last action state.
        if (pageActions.length > 0) await reloadLoaded().catch(() => {});

        // Restore desktop 1440x900 light baseline for Wave 2 probes & craft/slop/brand evaluation
        if (!isCdpAttached) {
          await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
        }
        await page.emulateMedia({ colorScheme: "light" }).catch(() => {});
        // C7: was a fixed 40 ms, which sampled colours in the middle of a theme transition; wait for it to end (bounded).
        await waitForSettled(page, 150);

        const desktopCheck = fileRes.checks.find((c) => c.state === "desktop-1440-light") || fileRes.checks[0] || null;
        const craftBrandRes = await collectCraftAndBrandSnapshot(page, {
          file: fileRes.file,
          url: page.url(),
          coveredText: desktopCheck?.coveredText || [],
          clippedContainers: [
            ...(desktopCheck?.clippedTargets || []),
            ...(desktopCheck?.childOverflows || []),
          ],
          pageErrors: [...pageErrors, ...consoleErrors],
        });
        fileRes.craftQuality = craftBrandRes.craftQuality;
        fileRes.slopScore = craftBrandRes.slopScore;
        routeSnapshots[targetIndex] = craftBrandRes.routeSnapshot;

        if (!fileRes.craftQuality.floorPassed) {
          fileRes.passed = false;
          report.allPassed = false;
        }

        if (resolvedBrandPath) {
          const brandDrift = evaluateBrandAgainstDesignMd(craftBrandRes.brandSnapshot, resolvedBrandPath);
          fileRes.brandDrift = brandDrift;
          fileRes.findings.push(...brandDrift.findings);
          if (!brandDrift.passed) {
            fileRes.passed = false;
            report.allPassed = false;
          }
        }

        const disabledHoverRes = await auditDisabledHoverViaCdp(page);
        const disabledCursorRes = await auditDisabledCursorHitTest(page);
        fileRes.disabledAudit = {
          hoverViaCdp: disabledHoverRes,
          cursorHitTest: disabledCursorRes,
          passed: disabledHoverRes.passed && disabledCursorRes.passed,
          floorPassed: disabledHoverRes.passed,
          findings: [
            ...disabledHoverRes.findings.map((f) => ({ ...f, file: fileRes.file })),
            ...disabledCursorRes.findings.map((f) => ({ ...f, file: fileRes.file })),
          ],
        };
        if (!disabledHoverRes.passed) {
          fileRes.passed = false;
          report.allPassed = false;
        }

        const focusObscuredRes = await auditFocusNotObscured(page, { readOnly: isCdpAttached });
        const labelInNameRes = await auditLabelInName(page);
        const keyboardTrapRes = await auditKeyboardTrap(page, { readOnly: isCdpAttached });
        const pointerCancelRes = await auditPointerCancellation(page, { readOnly: isCdpAttached });
        const waiAriaRes = await auditWaiAriaBehaviors(page, { readOnly: isCdpAttached });
        fileRes.wcag22Probes = {
          focusNotObscured: focusObscuredRes,
          labelInName: labelInNameRes,
          keyboardTrap: keyboardTrapRes,
          pointerCancellation: pointerCancelRes,
          waiAriaBehaviors: waiAriaRes,
          passed:
            focusObscuredRes.passed &&
            labelInNameRes.passed &&
            keyboardTrapRes.passed &&
            pointerCancelRes.passed &&
            waiAriaRes.passed,
          findings: [
            ...focusObscuredRes.findings,
            ...labelInNameRes.findings,
            ...keyboardTrapRes.findings,
            ...pointerCancelRes.findings,
            ...waiAriaRes.findings,
          ].map((f) => ({ ...f, file: fileRes.file })),
        };
        if (!fileRes.wcag22Probes.passed) {
          fileRes.passed = false;
          report.allPassed = false;
        }

        fileRes.forcedColors = await auditForcedColors(page, { readOnly: isCdpAttached });
        fileRes.forcedColors.findings = fileRes.forcedColors.findings.map((f) => ({ ...f, file: fileRes.file }));
        if (!fileRes.forcedColors.passed) {
          fileRes.passed = false;
          report.allPassed = false;
        }

        fileRes.modalEscapeStack = await auditModalEscapeStack(page, { readOnly: isCdpAttached });
        fileRes.modalEscapeStack.findings = fileRes.modalEscapeStack.findings.map((f) => ({ ...f, file: fileRes.file }));
        if (!fileRes.modalEscapeStack.passed) {
          fileRes.passed = false;
          report.allPassed = false;
        }

        // Wave 6: Forensic Browser 2.0 resilience probes
        fileRes.focusPixelDiff = await auditFocusPixelAppearance(page, {
          readOnly: isCdpAttached,
          focusAaa: args.focusAaa,
          file: fileRes.file,
        });
        if (!fileRes.focusPixelDiff.passed) {
          fileRes.passed = false;
          report.allPassed = false;
        }

        fileRes.textSpacingTorture = await auditTextSpacingTorture(page, {
          readOnly: isCdpAttached,
          file: fileRes.file,
        });
        if (!fileRes.textSpacingTorture.passed) {
          fileRes.passed = false;
          report.allPassed = false;
        }

        fileRes.zoom200Resilience = await auditZoom200Resilience(page, {
          readOnly: isCdpAttached,
          file: fileRes.file,
        });
        if (!fileRes.zoom200Resilience.passed) {
          fileRes.passed = false;
          report.allPassed = false;
        }

        if (args.reflow400 && !isCdpAttached) {
          fileRes.reflow400 = await auditReflow400(page, { file: fileRes.file });
          if (!fileRes.reflow400.passed) {
            fileRes.passed = false;
            report.allPassed = false;
          }
        }

        const diaDesktop = await auditDiacriticsIosAndStates(page, { mode: "desktop", file: fileRes.file, readOnly: isCdpAttached });
        const diaDark = fileRes.diacriticsAndStatesDark;
        const diaMobile = fileRes.diacriticsAndStatesMobile;
        const seenDiaKeys = new Set();
        const mergedDiaFindings = [];
        for (const f of [...(diaDesktop?.findings || []), ...(diaDark?.findings || []), ...(diaMobile?.findings || [])]) {
          const pairMatch = /on '([^']+)'/.exec(f.message || "");
          const dedupKey = `${f.ruleId}|${pairMatch ? pairMatch[1] : f.message}`;
          if (seenDiaKeys.has(dedupKey)) continue;
          seenDiaKeys.add(dedupKey);
          mergedDiaFindings.push(f);
        }
        fileRes.diacriticsAndStates = {
          desktop: diaDesktop,
          dark: diaDark || null,
          mobile: diaMobile || null,
          findings: mergedDiaFindings,
          passed: (diaDesktop?.passed !== false) && (diaDark?.passed !== false) && (diaMobile?.passed !== false),
        };
        delete fileRes.diacriticsAndStatesDark;
        delete fileRes.diacriticsAndStatesMobile;

        if (!fileRes.darkLightPatches) {
          fileRes.darkLightPatches = await auditThemeScopeAndDarkPatches(page, { file: fileRes.file });
        }

        if (args.zeroJs && !isCdpAttached) {
          fileRes.zeroJsResilience = await auditZeroJsResilience(browser, page.url(), { file: fileRes.file, sameOriginOnly: args.sameOriginOnly, navNotes: consoleErrors });
        }

        const accentPalette = [
          ...(craftBrandRes.brandSnapshot?.primaryColor ? [craftBrandRes.brandSnapshot.primaryColor] : []),
          ...(craftBrandRes.brandSnapshot?.colors || []).slice(0, 6),
        ];
        if (!isCdpAttached) {
          const scrollH = await page
            .evaluate(() => Math.max(document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0))
            .catch(() => 900);
          const useFullPage = scrollH <= 4800;
          const accentBuf = await captureStabilizedScreenshot(page, { fullPage: useFullPage, mask: args.mask }).catch(() => null);
          if (accentBuf) {
            fileRes.accentArea = computeAccentColorArea(decodePngRgba(accentBuf), accentPalette, {
              maxRatio: args.maxAccentArea,
              file: fileRes.file,
              stride: scrollH > 1800 ? 4 : 2,
              windowHeight: 900,
              fallbackHighChroma: true,
            });
          }
        }

        const seenTableHeaderKeys = new Set();
        const tableHeaderFindings = [];
        for (const chk of fileRes.checks) {
          for (const thf of chk.tableHeaderFails || []) {
            const key = thf.key || thf.label || `${thf.rows}x${thf.cols}`;
            if (seenTableHeaderKeys.has(key)) continue;
            seenTableHeaderKeys.add(key);
            tableHeaderFindings.push({
              ruleId: "dsaf/runtime-table-headers",
              tier: "floor",
              severity: "error",
              file: fileRes.file,
              line: 1,
              bbox: thf.bbox || undefined,
              message: `Data table '${thf.label || "table"}' (${thf.rows} rows, ${thf.cols} cols) lacks <th>, [role="columnheader"], or [role="rowheader"].`,
            });
          }
        }

        fileRes.needsReview = mergeStateFindings(stateNeedsReview).map((f) => ({ ...f, file: fileRes.file }));
        // B6: what every probe really exercised; "recognised but not tested" is surfaced for review, never as a pass.
        fileRes.probeCoverage = buildProbeCoverage(fileRes, { axeAvailable: Boolean(axePath), readOnly: isCdpAttached });
        fileRes.needsReview.push(
          ...probeCoverageNeedsReview(fileRes.probeCoverage, fileRes.file),
          ...keyboardTrapRes.needsReview.map((n) => ({ ...n, file: fileRes.file })),
          // B7: a gate profile may demote the finding; the state that was not audited still shows up for review.
          ...actionFailures.map((a) => ({ ruleId: "dsaf/runtime-interaction-fail", engine: "dsaf", states: [a.state], message: `${a.message.split(":")[0]}, so its probes did not run.`, file: fileRes.file })),
          ...(fileRes.textSpacingTorture.needsReview || []),
          ...labelInNameRes.needsReview.map((n) => ({ ...n, file: fileRes.file })),
          ...(fileRes.zoom200Resilience.needsReview || []),
          ...(pointerCancelRes.needsReview || []).map((n) => ({ ruleId: "dsaf/runtime-pointer-cancellation", engine: "dsaf", message: n.message, file: fileRes.file }))
        );
        const fileFinding = (ruleId, message, extra = {}) => ({ ruleId, tier: "floor", severity: "error", engine: "dsaf", file: fileRes.file, line: 1, message, ...extra });
        fileRes.findings.push(
          ...mergeStateFindings(stateFindings).map((f) => ({ ...f, file: fileRes.file })),
          ...(fileRes.shell?.failures || []).map((msg) => fileFinding("dsaf/runtime-shell-contract", `Preview Shell contract: ${msg}`)),
          ...(fileRes.interactions?.failures || []).map((msg) => fileFinding("dsaf/runtime-interaction-fail", msg)),
          ...actionFailures.map((a) => fileFinding("dsaf/runtime-interaction-fail", a.message, { states: [a.state] })),
          ...(fileRes.pixelBehind || []).filter((p) => !p.pass).map((p) =>
            fileFinding("dsaf/runtime-contrast", `"${p.label}" text contrast over its rendered background is ${Number(p.ratio).toFixed(2)}:1 (needs ${p.threshold}:1).`)
          ),
          ...tableHeaderFindings,
          ...fileRes.disabledAudit.findings,
          ...fileRes.wcag22Probes.findings,
          ...fileRes.forcedColors.findings,
          ...fileRes.modalEscapeStack.findings,
          ...fileRes.focusPixelDiff.findings,
          ...fileRes.textSpacingTorture.findings,
          ...fileRes.zoom200Resilience.findings,
          ...(fileRes.reflow400?.findings || []),
          ...(fileRes.darkLightPatches?.findings || []),
          ...(fileRes.diacriticsAndStates?.findings || []),
          ...(fileRes.zeroJsResilience?.findings || []),
          ...(fileRes.accentArea?.findings || []),
          ...fileRes.craftQuality.findings,
          ...fileRes.slopScore.findings
        );

        if (args.annotateFailures && !isCdpAttached) {
          const annotatedBoxes = fileRes.findings.filter((f) => f && f.bbox);
          if (annotatedBoxes.length > 0) {
            const annOut = args.screenshot
              ? args.screenshot.replace(/\.png$/i, "") + "-annotated.png"
              : args.outFile
              ? join(dirname(resolve(args.outFile)), `annotated-${targetIndex + 1}.png`)
              : resolve(urlsOrFiles.length > 1 ? `annotated-failures-${targetIndex + 1}.png` : "annotated-failures.png");
            validateOutputAgainstRoots(annOut, "--annotate-failures", outputGuardRoots);
            let savedAnn = null;
            try {
              savedAnn = await captureAnnotatedFailureScreenshot(page, annotatedBoxes, annOut, {
                guardRoots: outputGuardRoots,
                label: "--annotate-failures",
              });
            } catch (annErr) {
              if (/(?:symlink|escapes repository root|not a valid directory|is a directory|EEXIST|EROFS|EACCES|EPERM)/i.test(annErr?.message || annErr?.code || "")) {
                throw annErr;
              }
              savedAnn = null;
            }
            if (savedAnn) {
              fileRes.annotatedScreenshot = savedAnn;
              annotatedByTarget[targetIndex] = { file: fileRes.file, path: savedAnn, count: annotatedBoxes.length };
            }
          }
        }

        if (args.lighthouse && !report.lighthouse) {
          report.lighthouse = await runOptionalLighthouse(page.url(), {
            searchPaths,
            cdpEndpoint: args.cdp || null,
          });
        }

        if (args.storybook) {
          await page.emulateMedia({ reducedMotion: "reduce" });
          await waitForSettled(page, 100);
          fileRes.reducedMotion = await page.evaluate(() => {
            const matches = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            const parseDurList = (val) =>
              String(val || "0s")
                .split(",")
                .map((raw) => {
                  const s = raw.trim().toLowerCase();
                  const n = parseFloat(s) || 0;
                  return s.endsWith("ms") ? n / 1000 : n;
                });
            const splitList = (val, fallback) => {
              const parts = String(val || "")
                .split(",")
                .map((x) => x.trim().toLowerCase())
                .filter(Boolean);
              return parts.length > 0 ? parts : [fallback];
            };
            const unguarded = [];
            for (const el of document.querySelectorAll("*")) {
              const cs = getComputedStyle(el);
              if (cs.display === "none") continue;
              const transDurs = parseDurList(cs.transitionDuration);
              const transProps = splitList(cs.transitionProperty, "all");
              const maxTrans = Math.max(
                0,
                ...transProps.map((prop, idx) => (prop === "none" ? 0 : transDurs[idx % transDurs.length] || 0))
              );
              const animDurs = parseDurList(cs.animationDuration);
              const animNames = splitList(cs.animationName, "none");
              const animStates = splitList(cs.animationPlayState, "running");
              const maxAnim = Math.max(
                0,
                ...animNames.map((name, idx) =>
                  name === "none" || animStates[idx % animStates.length] === "paused" ? 0 : animDurs[idx % animDurs.length] || 0
                )
              );
              const dur = Math.max(maxTrans, maxAnim);
              if (dur > 0.25) {
                unguarded.push({ tag: el.tagName.toLowerCase(), dur });
              }
            }
            return { mediaMatches: matches, unguardedAnimatedCount: unguarded.length };
          });
          await page.emulateMedia({ reducedMotion: "no-preference" });
        }
        }

        if (pageErrors.length > 0) {
          fileRes.passed = false;
          report.allPassed = false;
        }
        // D2 gate profile: outside "strict" the page verdict is derived from findings alone (A1), after the
        // profile has moved non-gating rules to Reflex. Unattributed failures stay failures (invariant below).
        {
          const hadFloor = fileRes.findings.some((f) => f && f.tier === "floor");
          fileRes.findings = applyGateProfile(fileRes.findings, args.profile, { ruleSet: args.ruleSet });
          // --fail-on-unreachable-action: a declared state that was not reached fails the page under every profile.
          if (args.failOnUnreachableAction) {
            fileRes.findings = fileRes.findings.map((f) =>
              f.ruleId === "dsaf/runtime-interaction-fail" && (f.states || []).some((x) => x.startsWith("action:")) ? { ...f, tier: "floor", severity: "error" } : f
            );
          }
          if (hadFloor && pageErrors.length === 0 && !fileRes.findings.some((f) => f.tier === "floor")) fileRes.passed = true;
          // strict (every Floor rule plus axe best-practice rules) promotes axe best-practice findings back to Floor.
          if (args.profile === "strict" && fileRes.findings.some((f) => f.engine === "axe" && f.tier === "floor")) fileRes.passed = false;
        }
        // A1 invariant: a page never fails without a Floor finding that names a rule. If a probe sets
        // passed=false without emitting one, say which probe so the gap is visible instead of anonymous.
        if (!fileRes.passed && !fileRes.findings.some((f) => f && f.tier === "floor")) {
          const silent = Object.entries(fileRes)
            .filter(([, v]) => v && typeof v === "object" && !Array.isArray(v) && (v.passed === false || v.floorPassed === false))
            .map(([k]) => k);
          fileRes.findings.push(
            fileFinding(
              "dsaf/runtime-check-failed",
              `Runtime verification failed without an attributed finding (${pageErrors.length} page errors; probes: ${silent.join(", ") || "none"}). Please report this as a dsaf bug.`
            )
          );
        }
        report.files[targetIndex] = fileRes;
      } finally {
        page.off("pageerror", onPageError);
        page.off("console", onConsole);
        page.off("framenavigated", onFrameNavigated);
        if (isCdpAttached) {
          const doesDomMatchInitialTheme = (snap) =>
            page.evaluate((s) => {
              const r = document.documentElement;
              const b = document.body;
              const aShell = document.querySelector("#app, #root, #__next") || document.querySelector("main");
              const normCls = (v) => String(v || "").trim().split(/\s+/).filter(Boolean).sort().join(" ");
              const dataEq = (el, expected) => {
                if (!el && !expected) return true;
                if (!el || !expected) return false;
                const cur = [];
                for (const a of el.attributes) {
                  if (a.name.startsWith("data-")) cur.push([a.name, a.value]);
                }
                cur.sort((x, y) => x[0].localeCompare(y[0], "en"));
                return JSON.stringify(Object.fromEntries(cur)) === JSON.stringify(expected);
              };
              return (
                normCls(r.getAttribute("class")) === normCls(s.rootClassName) &&
                dataEq(r, s.rootDataAttrs) &&
                r.getAttribute("data-theme") === s.rootDataTheme &&
                r.getAttribute("data-uxs-theme") === s.rootDataUxsTheme &&
                r.getAttribute("data-mode") === s.rootDataMode &&
                r.classList.contains("dark") === s.rootHasDark &&
                r.classList.contains("light") === s.rootHasLight &&
                (!aShell ||
                  (normCls(aShell.getAttribute("class")) === normCls(s.appClassName) && dataEq(aShell, s.appDataAttrs))) &&
                (!b ||
                  (normCls(b.getAttribute("class")) === normCls(s.bodyClassName) &&
                    dataEq(b, s.bodyDataAttrs) &&
                    b.getAttribute("data-theme") === s.bodyDataTheme &&
                    b.getAttribute("data-uxs-theme") === s.bodyDataUxsTheme &&
                    b.getAttribute("data-mode") === s.bodyDataMode &&
                    b.classList.contains("dark") === s.bodyHasDark &&
                    b.classList.contains("light") === s.bodyHasLight))
              );
            }, snap);
          if (cdpThemeToggleClicked && args.themeToggle) {
            if (cdpDomChangedOnClick) {
              const alreadyRestored = cdpInitialDomTheme ? await doesDomMatchInitialTheme(cdpInitialDomTheme).catch(() => false) : false;
              if (!alreadyRestored) {
                for (let attempt = 0; attempt < 2; attempt++) {
                  if (cdpInitialDomTheme && (await doesDomMatchInitialTheme(cdpInitialDomTheme).catch(() => false))) break;
                  const tog = await findVisibleEl(args.themeToggle);
                  if (!tog) break;
                  await tog.click({ timeout: 4000 }).catch(() => {});
                  await waitForSettled(page, 50);
                }
              }
            } else if (cdpToggleClicks % 2 === 1) {
              const tog = await findVisibleEl(args.themeToggle);
              if (tog) {
                await tog.click({ timeout: 4000 }).catch(() => {});
                await waitForSettled(page, 50);
              }
            }
          } else if (cdpShellThemeClicked && cdpInitialDomTheme) {
            const initPressedBtn = (cdpInitialDomTheme.shellThemeBtnPressed || []).find(
              (x) => x.ariaPressed === "true" && (x.theme === "light" || x.theme === "dark")
            );
            const initIsDark =
              cdpInitialDomTheme.rootHasDark ||
              cdpInitialDomTheme.bodyHasDark ||
              cdpInitialDomTheme.rootDataTheme === "dark" ||
              cdpInitialDomTheme.rootDataUxsTheme === "dark" ||
              cdpInitialDomTheme.rootDataMode === "dark" ||
              cdpInitialDomTheme.bodyDataTheme === "dark" ||
              cdpInitialDomTheme.bodyDataUxsTheme === "dark" ||
              cdpInitialDomTheme.bodyDataMode === "dark";
            const initTh = initPressedBtn ? initPressedBtn.theme : initIsDark ? "dark" : "light";
            const restoreBtn = await findVisibleEl(`[data-ux-shell-toolbar] [data-theme="${initTh}"], button[data-theme="${initTh}"]`);
            if (restoreBtn) {
              await restoreBtn.click({ timeout: 4000 }).catch(() => {});
              await waitForSettled(page, 50);
            }
          }
          await page.emulateMedia({ colorScheme: null, reducedMotion: null, forcedColors: null }).catch(() => {});
          await page.waitForTimeout(40).catch(() => {});
          if (cdpInitialDomTheme) {
            await page
              .evaluate((snap) => {
                const root = document.documentElement;
                const body = document.body;
                const setOrRemove = (el, attr, val) => {
                  if (!el) return;
                  if (val === null || val === undefined) el.removeAttribute(attr);
                  else el.setAttribute(attr, val);
                };
                const restoreDataAttrs = (el, savedData) => {
                  if (!el || !savedData) return;
                  for (const a of [...el.attributes]) {
                    if (a.name.startsWith("data-") && !Object.prototype.hasOwnProperty.call(savedData, a.name)) {
                      el.removeAttribute(a.name);
                    }
                  }
                  for (const [k, v] of Object.entries(savedData)) el.setAttribute(k, v);
                };
                const syncBoolClass = (el, cls, want) => {
                  if (!el) return;
                  if (want) {
                    if (!el.classList.contains(cls)) el.classList.add(cls);
                  } else if (el.classList.contains(cls)) {
                    el.classList.remove(cls);
                  }
                };
                setOrRemove(root, "class", snap.rootClassName);
                restoreDataAttrs(root, snap.rootDataAttrs);
                setOrRemove(root, "data-theme", snap.rootDataTheme);
                setOrRemove(root, "data-uxs-theme", snap.rootDataUxsTheme);
                setOrRemove(root, "data-mode", snap.rootDataMode);
                syncBoolClass(root, "dark", snap.rootHasDark);
                syncBoolClass(root, "light", snap.rootHasLight);
                if (snap.rootStyleColorScheme) {
                  root.style.setProperty("color-scheme", snap.rootStyleColorScheme, snap.rootStyleColorSchemePrio || "");
                } else {
                  root.style.removeProperty("color-scheme");
                }
                if (body) {
                  setOrRemove(body, "class", snap.bodyClassName);
                  restoreDataAttrs(body, snap.bodyDataAttrs);
                  setOrRemove(body, "data-theme", snap.bodyDataTheme);
                  setOrRemove(body, "data-uxs-theme", snap.bodyDataUxsTheme);
                  setOrRemove(body, "data-mode", snap.bodyDataMode);
                  syncBoolClass(body, "dark", snap.bodyHasDark);
                  syncBoolClass(body, "light", snap.bodyHasLight);
                  if (snap.bodyStyleColorScheme) {
                    body.style.setProperty("color-scheme", snap.bodyStyleColorScheme, snap.bodyStyleColorSchemePrio || "");
                  } else {
                    body.style.removeProperty("color-scheme");
                  }
                }
                if (snap.hasAppShell) {
                  const aShell = document.querySelector("#app, #root, #__next") || document.querySelector("main");
                  if (aShell) {
                    setOrRemove(aShell, "class", snap.appClassName);
                    restoreDataAttrs(aShell, snap.appDataAttrs);
                  }
                }
                const meta = document.querySelector('meta[name="color-scheme"]');
                if (meta && snap.hasMeta) {
                  if (snap.metaContent === null) meta.removeAttribute("content");
                  else meta.setAttribute("content", snap.metaContent);
                }
                if (Array.isArray(snap.shellThemeBtnPressed)) {
                  const themeBtns = document.querySelectorAll('[data-ux-shell-toolbar] [data-theme], button[data-theme]');
                  themeBtns.forEach((btn, idx) => {
                    const saved = snap.shellThemeBtnPressed[idx];
                    if (!saved || saved.theme !== btn.getAttribute("data-theme")) return;
                    setOrRemove(btn, "aria-pressed", saved.ariaPressed);
                  });
                }
              }, cdpInitialDomTheme)
              .catch(() => {});
          }
          await restoreConsentOverlays(page).catch(() => {});
          if (cdpInjectedAxe) {
            await page
              .evaluate(() => {
                for (const el of document.querySelectorAll('script[data-dsaf-injected-axe="1"]')) el.remove();
                try {
                  delete window.axe;
                } catch {
                  window.axe = undefined;
                }
              })
              .catch(() => {});
          }
          if (cdpInitialScroll) await restoreScrollPosition(page, cdpInitialScroll);
          await navPolicy.dispose();
        } else {
          await page.close().catch(() => {});
        }
      }
    };
    // CDP attaches to one live tab and Lighthouse is taken from the first page only, so both stay sequential.
    const workers = isCdpAttached || args.lighthouse ? 1 : Math.min(args.concurrency, urlsOrFiles.length);
    let nextTarget = 0;
    await Promise.all(
      Array.from({ length: Math.max(1, workers) }, async () => {
        while (nextTarget < urlsOrFiles.length) {
          const i = nextTarget++;
          await auditTarget(urlsOrFiles[i], i);
        }
      })
    );
    report.annotatedScreenshots = annotatedByTarget.filter(Boolean);

    if (args.wiringBefore && args.wiringAfter) {
      const page = await browser.newPage({ acceptDownloads: false, serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
      try {
        const b = await captureWiringInventory(page, args.wiringBefore, args.sameOriginOnly);
        const a = await captureWiringInventory(page, args.wiringAfter, args.sameOriginOnly);
        report.wiringDiff = diffWiring(b, a);
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }

  const applyRuntimePolicy = (list) =>
    list.length > 0 && ((args.profile && args.profile !== "strict") || args.ruleSet)
      ? applyGateProfile(list, args.profile, { ruleSet: args.ruleSet })
      : list;
  report.multiPageConsistency = evaluateMultiPageConsistency(routeSnapshots.filter((r) => r !== undefined));
  if (Array.isArray(report.multiPageConsistency?.findings) && report.multiPageConsistency.findings.length > 0) {
    report.multiPageConsistency = {
      ...report.multiPageConsistency,
      findings: applyRuntimePolicy(report.multiPageConsistency.findings),
    };
  }
  const wiringFindings = applyRuntimePolicy(
    report.wiringDiff && !report.wiringDiff.passed
      ? [{
          ruleId: "dsaf/runtime-wiring-diff",
          tier: "floor",
          severity: "error",
          engine: "dsaf",
          file: "runtime",
          line: 1,
          message: `Redesign dropped wiring present before: ${Object.entries(report.wiringDiff.dropped || {}).map(([k, v]) => `${k} (${v.length})`).join(", ")}.`,
        }]
      : []
  );
  if (report.files.length > 0) {
    const first = report.files[0];
    report.brandDrift =
      report.files.find((f) => f.brandDrift && !f.brandDrift.passed)?.brandDrift ||
      first.brandDrift ||
      null;
    report.craftQuality = {
      passed: report.files.every((f) => f.craftQuality?.passed !== false),
      floorPassed: report.files.every((f) => f.craftQuality?.floorPassed !== false),
      findingsCount: report.files.reduce((acc, f) => acc + (f.craftQuality?.findings?.length || 0), 0),
    };
    const maxSlop = Math.max(...report.files.map((f) => f.slopScore?.slopScore ?? 0));
    report.slopScore = {
      slopScore: maxSlop,
      grade: maxSlop <= 10 ? "A" : maxSlop <= 25 ? "B" : maxSlop <= 45 ? "C" : maxSlop <= 70 ? "D" : "F",
      advisoryOnly: true,
      tells: report.files.flatMap((f) => f.slopScore?.tells || []),
    };
    report.disabledAudit = {
      passed: report.files.every((f) => f.disabledAudit?.passed !== false),
      floorPassed: report.files.every((f) => f.disabledAudit?.floorPassed !== false),
      hoverViolations: report.files.reduce((acc, f) => acc + (f.disabledAudit?.hoverViaCdp?.violations?.length || 0), 0),
      cursorViolations: report.files.reduce((acc, f) => acc + (f.disabledAudit?.cursorHitTest?.violations?.length || 0), 0),
    };
    report.forcedColors = {
      passed: report.files.every((f) => f.forcedColors?.passed !== false),
      violations: report.files.reduce((acc, f) => acc + (f.forcedColors?.violations?.length || 0), 0),
    };
    report.wcag22Probes = {
      passed: report.files.every((f) => f.wcag22Probes?.passed !== false),
      violations: report.files.reduce((acc, f) => acc + (f.wcag22Probes?.findings?.length || 0), 0),
    };
    report.modalEscapeStack = {
      passed: report.files.every((f) => f.modalEscapeStack?.passed !== false),
      violations: report.files.reduce((acc, f) => acc + (f.modalEscapeStack?.violations?.length || 0), 0),
    };
    report.forensicResilience = {
      focusPixelPassed: report.files.every((f) => f.focusPixelDiff?.passed !== false),
      textSpacingPassed: report.files.every((f) => f.textSpacingTorture?.passed !== false),
      zoom200Passed: report.files.every((f) => f.zoom200Resilience?.passed !== false),
      reflow400Passed: report.files.every((f) => f.reflow400?.passed !== false),
      iosInputZoomPassed: report.files.every((f) => f.diacriticsAndStates?.passed !== false),
      darkLightPatches: report.files.reduce((acc, f) => acc + (f.darkLightPatches?.lightPatches?.length || 0), 0),
      themeScopeLeaks: report.files.reduce((acc, f) => acc + (f.darkLightPatches?.scopeMismatches?.length || 0), 0),
      accentBudgetExceeded: report.files.some((f) => f.accentArea?.exceeded === true),
    };
    const allReportFindings = [
      ...report.files.flatMap((f) => f.findings || []),
      ...(report.multiPageConsistency?.findings || []),
      ...wiringFindings,
    ];
    report.findings = allReportFindings;
    report.needsReview = report.files.flatMap((f) => f.needsReview || []);
    report.profile = args.profile;
    // Verdict from findings: every page passed and no report-level Floor finding (wiring diff, multi-page).
    report.allPassed = report.files.every((f) => f.passed) && !allReportFindings.some((f) => f.tier === "floor");
  } else {
    // E2: a wiring-only run (no page target) failed without naming its rule.
    const allReportFindings = [...(report.multiPageConsistency?.findings || []), ...wiringFindings];
    report.findings = allReportFindings;
    report.needsReview = [];
    report.profile = args.profile;
    report.allPassed = !allReportFindings.some((f) => f.tier === "floor");
  }

  // A6: no machine path, and with --no-timestamp / SOURCE_DATE_EPOCH no run-to-run timing jitter, in the JSON document.
  const deterministic = args.noTimestamp || Boolean(process.env.SOURCE_DATE_EPOCH);
  for (const f of report.files) {
    if (f.sourcePath) f.sourcePath = relative(process.cwd(), f.sourcePath).replace(/\\/g, "/") || ".";
    if (deterministic && f.webVitals) {
      delete f.webVitals.lcpMs;
      delete f.webVitals.tbtEstimateMs;
    }
  }
  // A5 gate: "floor" is the page verdict; "reflex"/"finish" also count findings at those tiers; "none" never exits 1.
  const tierCount = (tier) => report.findings.filter((x) => x.tier === tier).length;
  const gateFailed = args.failOn !== "none" && (!report.allPassed || failOnBlockingCount(args.failOn, { reflex: tierCount("reflex"), finish: tierCount("finish") }) > 0);
  report.failOn = args.failOn;
  const outJson = JSON.stringify(report, null, 2) + "\n";
  if (args.outFile) {
    writeValidatedBinaryFile(args.outFile, Buffer.from(outJson, "utf8"), "--out", outputGuardRoots);
  }
  if (args.json) {
    process.stdout.write(outJson);
  } else {
    for (const f of report.files) {
      console.log(`FILE ${escCtl(f.file)}: ${f.passed ? "PASS" : "FAIL"} (pageErrors=${f.pageErrors.length}, LCP=${f.webVitals?.lcpMs ?? "n/a"}ms, CLS=${f.webVitals?.cls ?? 0}, hiddenOverlays=${f.hiddenOverlaysCount})`);
      for (const n of f.consoleErrors || []) if (n.startsWith(NAV_POLICY_NOTE)) console.log(`  ${escCtl(n)}`);
      if (f.shell) console.log(`  shell: ${f.shell.failures.length === 0 ? "PASS" : "FAIL " + escCtl(JSON.stringify(f.shell.failures))}`);
      if (f.interactions) console.log(`  interactions: tabs=${f.interactions.tabsTested} details=${f.interactions.disclosuresTested} theme=${f.interactions.themeToggleTested} -> ${f.interactions.failures.length === 0 ? "PASS" : "FAIL " + escCtl(JSON.stringify(f.interactions.failures))}`);
      if (f.screenshot) console.log(`  screenshot: ${escCtl(f.screenshot)}`);
      if (f.reducedMotion) console.log(`  reducedMotion: mediaMatches=${f.reducedMotion.mediaMatches} unguarded=${f.reducedMotion.unguardedAnimatedCount}`);
      if (f.disabledAudit) console.log(`  disabledAudit: hover=${f.disabledAudit.hoverViaCdp?.passed ? "PASS" : "FAIL"} cursor=${f.disabledAudit.cursorHitTest?.passed ? "PASS" : "WARN"} sealed=${f.disabledAudit.cursorHitTest?.sealedCount ?? 0}`);
      if (f.forcedColors) console.log(`  forcedColors: ${f.forcedColors.passed ? "PASS" : "FAIL"} (controls=${f.forcedColors.controlsChecked}, focus=${f.forcedColors.focusChecked})`);
      if (f.modalEscapeStack) console.log(`  modalEscapeStack: ${f.modalEscapeStack.passed ? "PASS" : "FAIL"} (dialogs=${f.modalEscapeStack.dialogsTested})`);
      if (f.wcag22Probes) console.log(`  wcag22Probes: ${f.wcag22Probes.passed ? "PASS" : "FAIL"} (findings=${f.wcag22Probes.findings.length})`);
      if (f.craftQuality || f.slopScore) console.log(`  craft: floor=${f.craftQuality?.floorPassed ? "PASS" : "FAIL"} slopScore=${f.slopScore?.slopScore ?? 0}(${f.slopScore?.grade ?? "A"})`);
      if (f.brandDrift) console.log(`  brandDrift: ${f.brandDrift.passed ? "PASS" : "FAIL"} (score=${f.brandDrift.brandScore}, drifts=${f.brandDrift.drifts?.length ?? 0})`);
      for (const pb of f.pixelBehind) {
        console.log(`  pixelBehind ${escCtl(pb.label)}: ${pb.ratio}:1 (min ${pb.threshold}:1, Lc=${pb.apcaLc}) ${pb.pass ? "PASS" : "FAIL"}`);
      }
      for (const c of f.checks) {
        console.log(
          `  [${c.state}] ${c.passed ? "PASS" : "FAIL"} | overflow=${c.docOverflow}/${c.bodyOverflow} child=${c.childOverflows.length} small24=${c.smallTargets.length} small44=${c.smallTargets44?.length ?? c.smallTargets.length} clip=${c.clippedTargets.length}${c.clippedTargets.length ? `(${c.clippedTargets.map((t) => escCtl(t.text)).join(",")})` : ""} hdrBloat=${c.headerBloat ? c.headerBloat.height + "px" : 0} badges=${c.crushedBadges?.length || 0} clipTbl=${c.clippedTables?.length || 0} tblHdr=${c.tableHeaderFails?.length || 0} borders=${c.borderFails.length} hover=${c.hoverFails.length} covered=${c.coveredText.length} leaks=${c.focusLeaks.length} tab=${c.keyboardMap.tabbableCount}(+${c.keyboardMap.positiveTabindexCount}/un=${c.keyboardMap.unnamedInteractiveCount}) slop=${c.badTransitions.length + c.hiddenAtRest.length + c.inlineHeightMismatches.length} axe=${c.axeViolations.length}${c.axeViolations.length ? `(${c.axeViolations.map((v) => escCtl(v.id)).join(",")})` : ""} rtl=${c.rtlChecks?.passed === false ? `FAIL(${[c.rtlChecks.missingDirRtl ? "missing dir=rtl" : "", c.rtlChecks.arabicLetterSpacingViolations ? `letterSpacing=${c.rtlChecks.arabicLetterSpacingViolations}` : "", c.rtlChecks.physicalLeftAlignViolations ? `leftAlign=${c.rtlChecks.physicalLeftAlignViolations}` : ""].filter(Boolean).join(",")})` : "ok"} | apcaBodyMin=${c.apca.minBodyLc ?? "n/a"} btnSigs=${c.componentInventory.buttons.distinctSignatures}`
        );
      }
    }
    if (report.wiringDiff) {
      console.log(`WIRING DIFF: ${report.wiringDiff.passed ? "PASS" : "FAIL"} | dropped=${escCtl(JSON.stringify(report.wiringDiff.dropped))}`);
    }
    if (report.screenshotDiff) {
      console.log(
        `SCREENSHOT DIFF: ${report.screenshotDiff.passed ? "PASS" : "FAIL"} | diffPct=${report.screenshotDiff.diffPct}% (threshold=${report.screenshotDiff.thresholdPct}%, sizeMismatch=${report.screenshotDiff.sizeMismatch})`
      );
    }
    if (report.multiPageConsistency && report.multiPageConsistency.routesCompared >= 2) {
      console.log(`MULTI-PAGE CONSISTENCY: ${report.multiPageConsistency.consistencyScore}/100 (${report.multiPageConsistency.grade})`);
    }
    if (report.lighthouse) {
      console.log(`LIGHTHOUSE: ${escCtl(report.lighthouse.note)}`);
    }
    console.log(report.allPassed ? "AUDIT_RUNTIME_ALL_PASSED" : "AUDIT_RUNTIME_FAILED");
  }
  return exitAfterStdoutFlush(gateFailed ? 1 : 0);
}

if (isDirectCliEntry(import.meta.url)) {
  main().catch((err) => {
    console.error("ERROR:", safeErr(err));
    process.exit(errorExitCode(err));
  });
}
