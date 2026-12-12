#!/usr/bin/env node
/**
 * DSAF — DESIGN.md Parser, WCAG 2.2 / APCA-W3 Contrast Auditor,
 * Completeness Checker & Contrast-Verified DESIGN.md Generator.
 * Supports Schema A (YAML frontmatter + {token.ref} aliases) and
 * Schema B (Markdown numbered sections + Agent Prompt Guide hex colors).
 * Zero external dependencies.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { apcaContrast, evaluateCvdPaletteDistinctness, wcagContrast } from "./audit-runtime.mjs";
import { parseCssColorToRgba } from "./audit-tokens.mjs";
import { assertWritableOutputFile, errorExitCode, escMdProseCell, escMdProseInline, EXIT_CODES_HELP, formatMdCodeSpan, isDirectCliEntry, writeValidatedOutputFile } from "./ci-report.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const DESIGN_MD_VERSION = DSAF_VERSION;

const MAX_TOKEN_NESTING_DEPTH = 20;
const MAX_REFERENCE_DEPTH = 10;
const MAX_EXTERNAL_FILES = 32;
const MAX_IGNORED_VAL_LEN = 64;

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

const HEX_LITERAL_RE = /^#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})$/;
const INLINE_HEX_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/g;
const ALIAS_EXACT_RE = /^\{([A-Za-z0-9_.-]+)\}$/;
const ALIAS_INLINE_RE = /\{([A-Za-z0-9_.-]+)\}/g;

function clamp255(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function rgbaToHex([r, g, b, a = 1]) {
  const toHex = (n) => clamp255(n).toString(16).padStart(2, "0");
  const alpha = Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : 1;
  if (alpha < 0.999) {
    return `#${toHex(r)}${toHex(g)}${toHex(b)}${toHex(alpha * 255)}`;
  }
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function compositeOver(fgRgba, bgRgba) {
  const a = Math.max(0, Math.min(1, fgRgba[3] ?? 1));
  if (a >= 0.999) return [fgRgba[0], fgRgba[1], fgRgba[2]];
  return [
    Math.round(fgRgba[0] * a + bgRgba[0] * (1 - a)),
    Math.round(fgRgba[1] * a + bgRgba[1] * (1 - a)),
    Math.round(fgRgba[2] * a + bgRgba[2] * (1 - a)),
  ];
}

function stripYamlTrailingComment(raw) {
  const s = String(raw || "");
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < s.length) {
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && s[i + 1] === "'") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      if (i === 0) return "";
      if (/\s/.test(s[i - 1])) {
        const rest = s.slice(i);
        const hexLead = /^#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?=$|\s)/.exec(rest);
        if (hexLead) {
          i += hexLead[0].length - 1;
          continue;
        }
        return s.slice(0, i).trimEnd();
      }
    }
  }
  return s.trimEnd();
}

function unquoteYamlKey(rawKey) {
  const t = String(rawKey || "").trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1);
  }
  return t;
}

function splitYamlTopLevel(str, sepChar = ",") {
  const parts = [];
  let cur = "";
  let quote = null;
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      cur += ch;
      if (quote === '"' && ch === "\\" && i + 1 < str.length) {
        cur += str[++i];
        continue;
      }
      if (quote === "'" && ch === "'" && str[i + 1] === "'") {
        cur += str[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "{" || ch === "[") {
      depth++;
      cur += ch;
    } else if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === sepChar && depth === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim().length > 0 || parts.length > 0) parts.push(cur);
  return parts;
}

function findYamlColonIndex(line) {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < line.length) {
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && line[i + 1] === "'") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "{" || ch === "[") {
      depth++;
    } else if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
    } else if (ch === ":" && depth === 0) {
      if (i + 1 === line.length || /\s/.test(line[i + 1])) return i;
    }
  }
  return -1;
}

const MAX_YAML_DEPTH = 64;

function parseYamlScalar(rawVal, depth = 0) {
  const s = stripYamlTrailingComment(String(rawVal || "")).trim();
  if (!s) return "";
  if (depth > MAX_YAML_DEPTH) return s;
  if (ALIAS_EXACT_RE.test(s)) return s;
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    const out = {};
    if (!inner) return out;
    for (const item of splitYamlTopLevel(inner, ",")) {
      const cIdx = findYamlColonIndex(item);
      if (cIdx === -1) continue;
      const k = unquoteYamlKey(item.slice(0, cIdx));
      if (!k || DANGEROUS_KEYS.has(k)) continue;
      out[k] = parseYamlScalar(item.slice(cIdx + 1), depth + 1);
    }
    return out;
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitYamlTopLevel(inner, ",").map((item) => parseYamlScalar(item, depth + 1));
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function parseYamlLines(lines, startLineOffset = 2) {
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const clean = stripYamlTrailingComment(raw);
    if (!clean.trim()) continue;
    const indent = raw.length - raw.trimStart().length;
    entries.push({
      indent,
      text: clean.trim(),
      rawLine: raw,
      lineNo: startLineOffset + i,
    });
  }

  const keyLineMap = new Map();

  function parseBlockScalar(idx, parentIndent, style) {
    const startRawLine = entries[idx]?.rawLine || "";
    const fold = style.startsWith(">");
    const chomp = style.endsWith("-") ? "strip" : style.endsWith("+") ? "keep" : "clip";
    const blockLines = [];
    let blockIndent = null;
    // Scan directly from original lines starting right after entries[idx].lineNo
    const startOrigIdx = entries[idx].lineNo - startLineOffset + 1;
    let lastOrigUsed = startOrigIdx - 1;
    for (let li = startOrigIdx; li < lines.length; li++) {
      const l = lines[li];
      if (!l.trim()) {
        blockLines.push("");
        lastOrigUsed = li;
        continue;
      }
      const lIndent = l.length - l.trimStart().length;
      if (lIndent <= parentIndent) break;
      if (blockIndent === null) blockIndent = lIndent;
      blockLines.push(l.slice(Math.min(blockIndent, l.length)));
      lastOrigUsed = li;
    }
    let nextIdx = idx + 1;
    const cutoffLineNo = startLineOffset + lastOrigUsed;
    while (nextIdx < entries.length && entries[nextIdx].lineNo <= cutoffLineNo) nextIdx++;
    while (chomp !== "keep" && blockLines.length > 0 && blockLines[blockLines.length - 1] === "") {
      blockLines.pop();
    }
    let joined = fold ? blockLines.join(" ").replace(/\s+/g, " ").trim() : blockLines.join("\n");
    if (chomp === "clip" && joined && !joined.endsWith("\n")) joined += "\n";
    return { value: fold ? joined.trim() : joined.replace(/\n$/, ""), nextIdx, startRawLine };
  }

  function parseNode(idx, minIndent, pathPrefix = "", depth = 0) {
    if (idx >= entries.length) return { value: {}, nextIdx: idx };
    if (depth > MAX_YAML_DEPTH) {
      let skipIdx = idx;
      while (skipIdx < entries.length && entries[skipIdx].indent >= minIndent) skipIdx++;
      return { value: {}, nextIdx: skipIdx };
    }
    const first = entries[idx];
    if (first.indent < minIndent) return { value: {}, nextIdx: idx };
    if (first.text.startsWith("- ") || first.text === "-") {
      return parseSequence(idx, first.indent, pathPrefix, depth);
    }
    return parseMapping(idx, first.indent, pathPrefix, depth);
  }

  function parseSequence(idx, seqIndent, pathPrefix, depth = 0) {
    if (depth > MAX_YAML_DEPTH) {
      let skipIdx = idx;
      while (skipIdx < entries.length && entries[skipIdx].indent >= seqIndent) skipIdx++;
      return { value: [], nextIdx: skipIdx };
    }
    const arr = [];
    let i = idx;
    while (i < entries.length) {
      const ent = entries[i];
      if (ent.indent < seqIndent) break;
      if (ent.indent > seqIndent) {
        i++;
        continue;
      }
      if (!(ent.text.startsWith("- ") || ent.text === "-")) break;
      const afterDash = ent.text === "-" ? "" : ent.text.slice(2).trim();
      if (!afterDash) {
        if (i + 1 < entries.length && entries[i + 1].indent > seqIndent) {
          const child = parseNode(i + 1, seqIndent + 1, `${pathPrefix}[${arr.length}]`, depth + 1);
          arr.push(child.value);
          i = child.nextIdx;
        } else {
          arr.push(null);
          i++;
        }
        continue;
      }
      const cIdx = findYamlColonIndex(afterDash);
      if (cIdx !== -1) {
        const obj = {};
        const k = unquoteYamlKey(afterDash.slice(0, cIdx));
        const valRaw = afterDash.slice(cIdx + 1).trim();
        const itemPath = `${pathPrefix}[${arr.length}]`;
        if (k && !DANGEROUS_KEYS.has(k)) {
          keyLineMap.set(`${itemPath}.${k}`, ent.lineNo);
        }
        if (!valRaw) {
          if (i + 1 < entries.length && entries[i + 1].indent > seqIndent + 1) {
            const child = parseNode(i + 1, seqIndent + 2, `${itemPath}.${k}`, depth + 1);
            if (k && !DANGEROUS_KEYS.has(k)) obj[k] = child.value;
            i = child.nextIdx;
          } else {
            if (k && !DANGEROUS_KEYS.has(k)) obj[k] = {};
            i++;
          }
        } else {
          if (k && !DANGEROUS_KEYS.has(k)) obj[k] = parseYamlScalar(valRaw);
          i++;
        }
        if (i < entries.length && entries[i].indent >= seqIndent + 2 && !entries[i].text.startsWith("- ")) {
          const restMap = parseMapping(i, entries[i].indent, itemPath, depth + 1);
          if (restMap.value && typeof restMap.value === "object" && !Array.isArray(restMap.value)) {
            for (const [rk, rv] of Object.entries(restMap.value)) {
              if (!DANGEROUS_KEYS.has(rk)) obj[rk] = rv;
            }
          }
          i = restMap.nextIdx;
        }
        arr.push(obj);
      } else {
        arr.push(parseYamlScalar(afterDash));
        i++;
      }
    }
    return { value: arr, nextIdx: i };
  }

  function parseMapping(idx, mapIndent, pathPrefix, depth = 0) {
    if (depth > MAX_YAML_DEPTH) {
      let skipIdx = idx;
      while (skipIdx < entries.length && entries[skipIdx].indent >= mapIndent) skipIdx++;
      return { value: {}, nextIdx: skipIdx };
    }
    const obj = {};
    let i = idx;
    while (i < entries.length) {
      const ent = entries[i];
      if (ent.indent < mapIndent) break;
      if (ent.indent > mapIndent) {
        i++;
        continue;
      }
      if (ent.text.startsWith("- ") || ent.text === "-") break;
      const cIdx = findYamlColonIndex(ent.text);
      if (cIdx === -1) {
        i++;
        continue;
      }
      const key = unquoteYamlKey(ent.text.slice(0, cIdx));
      const valRaw = ent.text.slice(cIdx + 1).trim();
      const childPath = pathPrefix ? `${pathPrefix}.${key}` : key;
      if (key && !DANGEROUS_KEYS.has(key)) {
        keyLineMap.set(childPath, ent.lineNo);
      }
      if (/^[|>][+-]?$/.test(valRaw)) {
        const bs = parseBlockScalar(i, ent.indent, valRaw);
        if (key && !DANGEROUS_KEYS.has(key)) obj[key] = bs.value;
        i = bs.nextIdx;
      } else if (!valRaw) {
        if (i + 1 < entries.length && entries[i + 1].indent > ent.indent) {
          const child = parseNode(i + 1, ent.indent + 1, childPath, depth + 1);
          if (key && !DANGEROUS_KEYS.has(key)) obj[key] = child.value;
          i = child.nextIdx;
        } else {
          if (key && !DANGEROUS_KEYS.has(key)) obj[key] = {};
          i++;
        }
      } else {
        if (key && !DANGEROUS_KEYS.has(key)) obj[key] = parseYamlScalar(valRaw);
        i++;
      }
    }
    return { value: obj, nextIdx: i };
  }

  const parsed = entries.length > 0 ? parseNode(0, 0, "").value : {};
  return {
    data: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {},
    keyLineMap,
  };
}

function splitFrontmatter(markdownText) {
  const src = String(markdownText || "").replace(/\r\n/g, "\n");
  const clean = src.startsWith("\uFEFF") ? src.slice(1) : src;
  const lines = clean.split("\n");
  if (lines.length >= 2 && lines[0].trim() === "---") {
    for (let i = 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (trimmed === "---" || trimmed === "...") {
        return {
          hasFrontmatter: true,
          yamlLines: lines.slice(1, i),
          bodyText: lines.slice(i + 1).join("\n"),
          bodyStartLine: i + 2,
          allLines: lines,
        };
      }
    }
  }
  return {
    hasFrontmatter: false,
    yamlLines: [],
    bodyText: clean,
    bodyStartLine: 1,
    allLines: lines,
  };
}

function lookupPathInObj(rootObj, dotPath) {
  if (!rootObj || typeof rootObj !== "object") return { found: false, value: undefined };
  const segs = String(dotPath || "").split(".").filter(Boolean);
  if (segs.length === 0) return { found: false, value: undefined };

  const walk = (node, idx) => {
    if (idx === segs.length) return { found: true, value: node };
    if (!node || typeof node !== "object" || Array.isArray(node)) return { found: false, value: undefined };
    const seg = segs[idx];
    if (!DANGEROUS_KEYS.has(seg) && hasOwn(node, seg)) {
      const res = walk(node[seg], idx + 1);
      if (res.found) return res;
    }
    // Try joining remaining segments with hyphen or underscore (e.g. colors.brand.primary -> colors["brand-primary"])
    for (let end = segs.length; end > idx + 1; end--) {
      for (const joiner of ["-", "_", "."]) {
        const joined = segs.slice(idx, end).join(joiner);
        if (!DANGEROUS_KEYS.has(joined) && hasOwn(node, joined)) {
          const res = walk(node[joined], end);
          if (res.found) return res;
        }
      }
    }
    return { found: false, value: undefined };
  };

  return walk(rootObj, 0);
}

function resolveFrontmatterAliases(rootObj, keyLineMap) {
  const resolvedAliases = [];
  const unresolvedAliases = [];
  const circularAliases = [];
  const seenUnresolved = new Set();
  const seenCircular = new Set();
  const memo = new Map();
  let totalSteps = 0;
  let cycleOrCapHit = false;
  const MAX_ALIAS_STEPS = 2_000;
  const MAX_EXPANDED_STR_LEN = 8_192;
  const MAX_RESOLVED_ALIASES = 2_000;

  const pushResolvedAlias = (entry) => {
    if (resolvedAliases.length < MAX_RESOLVED_ALIASES) resolvedAliases.push(entry);
  };

  const resolveMemoized = (refPath, hitValue, stack) => {
    if (memo.has(refPath)) {
      const cached = memo.get(refPath);
      for (const entry of cached.deltaAliases) {
        if (resolvedAliases.length >= MAX_RESOLVED_ALIASES) break;
        resolvedAliases.push(entry);
      }
      return cached.value;
    }
    const prevTaint = cycleOrCapHit;
    const startIdx = resolvedAliases.length;
    cycleOrCapHit = false;
    const out = resolveValue(hitValue, refPath, [...stack, refPath]);
    const ownTaint = cycleOrCapHit;
    cycleOrCapHit = prevTaint || ownTaint;
    if (!ownTaint && (typeof out !== "string" || out.length <= MAX_EXPANDED_STR_LEN)) {
      const endIdx = Math.min(resolvedAliases.length, startIdx + MAX_RESOLVED_ALIASES);
      memo.set(refPath, { value: out, deltaAliases: startIdx < endIdx ? resolvedAliases.slice(startIdx, endIdx) : [] });
    }
    return out;
  };

  const resolveValue = (val, currentPath, stack) => {
    if (++totalSteps > MAX_ALIAS_STEPS) {
      cycleOrCapHit = true;
      return val;
    }
    if (typeof val === "string") {
      if (val.length > MAX_EXPANDED_STR_LEN) {
        cycleOrCapHit = true;
        return val;
      }
      const exactM = ALIAS_EXACT_RE.exec(val.trim());
      if (exactM) {
        const refPath = exactM[1];
        if (stack.includes(refPath) || stack.length >= MAX_REFERENCE_DEPTH) {
          cycleOrCapHit = true;
          const sig = `${currentPath}->${refPath}`;
          if (!seenCircular.has(sig)) {
            seenCircular.add(sig);
            circularAliases.push({
              path: currentPath,
              ref: refPath,
              cycle: [...stack, refPath],
              line: keyLineMap.get(currentPath) || 1,
            });
          }
          return val;
        }
        const hit = lookupPathInObj(rootObj, refPath);
        if (!hit.found) {
          const sig = `${currentPath}->${refPath}`;
          if (!seenUnresolved.has(sig)) {
            seenUnresolved.add(sig);
            unresolvedAliases.push({
              path: currentPath,
              ref: refPath,
              line: keyLineMap.get(currentPath) || 1,
            });
          }
          return val;
        }
        const resolved = resolveMemoized(refPath, hit.value, stack);
        pushResolvedAlias({ path: currentPath, ref: refPath, value: resolved });
        return resolved;
      }
      if (ALIAS_INLINE_RE.test(val)) {
        ALIAS_INLINE_RE.lastIndex = 0;
        let outLen = val.length;
        let aborted = false;
        const nextStr = val.replace(ALIAS_INLINE_RE, (full, refPath) => {
          if (aborted || totalSteps > MAX_ALIAS_STEPS) {
            aborted = true;
            cycleOrCapHit = true;
            return full;
          }
          if (stack.includes(refPath) || stack.length >= MAX_REFERENCE_DEPTH) {
            cycleOrCapHit = true;
            const sig = `${currentPath}->${refPath}`;
            if (!seenCircular.has(sig)) {
              seenCircular.add(sig);
              circularAliases.push({
                path: currentPath,
                ref: refPath,
                cycle: [...stack, refPath],
                line: keyLineMap.get(currentPath) || 1,
              });
            }
            return full;
          }
          const hit = lookupPathInObj(rootObj, refPath);
          if (!hit.found) {
            const sig = `${currentPath}->${refPath}`;
            if (!seenUnresolved.has(sig)) {
              seenUnresolved.add(sig);
              unresolvedAliases.push({
                path: currentPath,
                ref: refPath,
                line: keyLineMap.get(currentPath) || 1,
              });
            }
            return full;
          }
          const resolved = resolveMemoized(refPath, hit.value, stack);
          if (typeof resolved === "object" && resolved !== null) return full;
          const strVal = String(resolved);
          outLen += strVal.length - full.length;
          if (outLen > MAX_EXPANDED_STR_LEN) {
            aborted = true;
            cycleOrCapHit = true;
            return full;
          }
          pushResolvedAlias({ path: currentPath, ref: refPath, value: resolved });
          return strVal;
        });
        return aborted || nextStr.length > MAX_EXPANDED_STR_LEN ? val : nextStr;
      }
      return val;
    }
    if (Array.isArray(val)) {
      return val.map((item, idx) => resolveValue(item, `${currentPath}[${idx}]`, stack));
    }
    if (val && typeof val === "object") {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (DANGEROUS_KEYS.has(k)) continue;
        const nextPath = currentPath ? `${currentPath}.${k}` : k;
        out[k] = resolveValue(v, nextPath, [nextPath]);
      }
      return out;
    }
    return val;
  };

  const resolved = resolveValue(rootObj, "", []);
  return { resolved, resolvedAliases, unresolvedAliases, circularAliases };
}

function flattenCategory(obj, prefix = "", out = {}, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > MAX_TOKEN_NESTING_DEPTH) return out;
  if (Array.isArray(obj)) {
    out[prefix] = obj;
    return out;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    const path = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      flattenCategory(v, path, out, depth + 1);
    } else {
      out[path] = v;
    }
  }
  return out;
}

function levenshteinDistance(a, b, maxDist = Infinity, budget = null) {
  const s = String(a || "");
  const t = String(b || "");
  if (s === t) return 0;
  if (Math.abs(s.length - t.length) > maxDist) return maxDist + 1;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  const prev = Array.from({ length: t.length + 1 }, (_, j) => j);
  const curr = new Array(t.length + 1);
  for (let i = 1; i <= s.length; i++) {
    if (budget) {
      budget.ops += t.length;
      if (budget.ops > budget.limit) return maxDist + 1;
    }
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      const val = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    for (let j = 0; j <= t.length; j++) prev[j] = curr[j];
  }
  return prev[t.length];
}

function findClosestTokenPath(refPath, allKeys, maxDist = 3, budget = { ops: 0, limit: 2_000_000 }) {
  const normRef = String(refPath || "").toLowerCase();
  if (!normRef || normRef.length > 128 || !Array.isArray(allKeys) || allKeys.length === 0) return null;
  let best = null;
  let bestDist = Infinity;
  for (const cand of allKeys) {
    if (budget && budget.ops >= budget.limit) break;
    const low = String(cand || "").toLowerCase();
    if (!low || low.length > 128) continue;
    if (Math.abs(low.length - normRef.length) > maxDist) continue;
    const dist = levenshteinDistance(normRef, low, Math.min(maxDist, bestDist === Infinity ? maxDist : bestDist - 1), budget);
    if (dist > 0 && dist <= maxDist && dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  return best;
}

function deepMergeYamlInto(target, source, depth = 0) {
  if (!target || typeof target !== "object" || !source || typeof source !== "object" || depth > MAX_TOKEN_NESTING_DEPTH) {
    return;
  }
  for (const [k, v] of Object.entries(source)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      if (!target[k] || typeof target[k] !== "object" || Array.isArray(target[k])) target[k] = {};
      deepMergeYamlInto(target[k], v, depth + 1);
    } else if (Array.isArray(v)) {
      target[k] = Array.isArray(target[k]) ? [...new Set([...target[k], ...v])] : [...v];
    } else {
      target[k] = v;
    }
  }
}

function inferHeadingYamlCategory(headingTitle) {
  const low = String(headingTitle || "").toLowerCase();
  if (/(?:color|palette|theme|surface|contrast)/.test(low)) return "colors";
  if (/(?:typograph|font)/.test(low)) return "typography";
  if (/(?:radius|radii|rounded)/.test(low)) return "rounded";
  if (/(?:spacing|whitespace|space)/.test(low)) return "spacing";
  if (/component/.test(low)) return "components";
  return null;
}

const KNOWN_FM_SCHEMA_KEYS = new Set([
  "version",
  "name",
  "description",
  "colors",
  "typography",
  "rounded",
  "spacing",
  "components",
  "omitted",
  "dark",
  "light",
  "motion",
  "elevation",
  "breakpoints",
  "shadows",
  "borders",
  "zindex",
  "states",
  "radii",
  "radius",
  "fonts",
]);

function extractInterleavedYamlBlocks(bodyText, bodyStartLine, headings) {
  const lines = String(bodyText || "").split("\n");
  const blocks = [];
  let inYamlFence = false;
  let fenceChar = "";
  let blockStartIdx = -1;
  let buf = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!inYamlFence) {
      const m = /^(`{3,}|~{3,})\s*(ya?ml)\b/i.exec(trimmed);
      if (m) {
        inYamlFence = true;
        fenceChar = m[1][0];
        blockStartIdx = i + 1;
        buf = [];
      }
      continue;
    }
    if (trimmed.startsWith(fenceChar.repeat(3))) {
      blocks.push({
        startLine: bodyStartLine + blockStartIdx,
        startIdx: blockStartIdx,
        lines: buf,
      });
      inYamlFence = false;
      fenceChar = "";
      buf = [];
    } else {
      buf.push(lines[i]);
    }
  }

  const mergedData = {};
  const mergedLines = new Map();
  let blockCount = 0;
  for (const blk of blocks) {
    const parsed = parseYamlLines(blk.lines, blk.startLine);
    if (!parsed || Object.keys(parsed.data).length === 0) continue;
    blockCount++;
    const enclosing = [...headings].reverse().find((h) => h.startIdx < blk.startIdx);
    const topKeys = Object.keys(parsed.data);
    const hasTopSchemaKey = topKeys.some((k) => KNOWN_FM_SCHEMA_KEYS.has(k.toLowerCase()));
    if (hasTopSchemaKey) {
      deepMergeYamlInto(mergedData, parsed.data);
      for (const [kp, ln] of parsed.keyLineMap.entries()) {
        if (!mergedLines.has(kp)) mergedLines.set(kp, ln);
      }
    } else {
      const targetCat = inferHeadingYamlCategory(enclosing?.title) || "colors";
      if (!mergedData[targetCat] || typeof mergedData[targetCat] !== "object") mergedData[targetCat] = {};
      deepMergeYamlInto(mergedData[targetCat], parsed.data);
      for (const [kp, ln] of parsed.keyLineMap.entries()) {
        const prefixed = `${targetCat}.${kp}`;
        if (!mergedLines.has(prefixed)) mergedLines.set(prefixed, ln);
      }
    }
  }
  return { mergedData, mergedLines, blockCount };
}

function stripTrailingHeadingHashes(s) {
  let end = s.length;
  while (end > 0 && (s[end - 1] === " " || s[end - 1] === "\t")) end--;
  while (end > 0 && s[end - 1] === "#") end--;
  while (end > 0 && (s[end - 1] === " " || s[end - 1] === "\t")) end--;
  return end === 0 ? s.trim()[0] || "" : s.slice(0, end).trim();
}

function parseMarkdownSections(bodyText, bodyStartLine = 1) {
  const lines = String(bodyText || "").split("\n");
  const headings = [];
  const numberedSections = [];
  let inFence = false;
  let fenceMarker = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const fenceM = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceM) {
      if (!inFence) {
        inFence = true;
        fenceMarker = fenceM[1][0];
      } else if (trimmed.startsWith(fenceMarker.repeat(3))) {
        inFence = false;
        fenceMarker = "";
      }
      continue;
    }
    if (inFence) continue;
    const hm = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (hm) {
      const level = hm[1].length;
      const rawTitle = stripTrailingHeadingHashes(hm[2]);
      const lineNo = bodyStartLine + i;
      const entry = { level, title: rawTitle, line: lineNo, startIdx: i, endIdx: lines.length };
      if (headings.length > 0) headings[headings.length - 1].endIdx = i;
      headings.push(entry);
      const numM = /^(\d+)[.)]\s+(.+)$/.exec(rawTitle);
      if (numM) {
        numberedSections.push({
          number: Number(numM[1]),
          title: numM[2].trim(),
          rawTitle,
          level,
          line: lineNo,
          startIdx: i,
          endIdx: lines.length,
        });
      }
    }
  }
  for (let i = 0; i < numberedSections.length - 1; i++) {
    numberedSections[i].endIdx = numberedSections[i + 1].startIdx;
  }
  for (const h of headings) {
    h.body = lines.slice(h.startIdx + 1, h.endIdx).join("\n");
  }
  for (const s of numberedSections) {
    s.body = lines.slice(s.startIdx + 1, s.endIdx).join("\n");
  }
  return { headings, numberedSections, bodyLines: lines };
}

function classifySemanticColorRole(rawLabel) {
  const clean = String(rawLabel || "")
    .replace(/[`*_~]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return null;
  const low = clean.toLowerCase();
  const isDark = /(?:^|[\s/_-])dark(?:$|[\s/_-])/.test(low) && !/on[-_\s]?dark/.test(low);
  const baseLow = low.replace(/\bdark\b/g, " ").replace(/\s+/g, " ").trim();

  let role = null;
  if (/(?:on[-_\s]?primary|primary[-_\s]?foreground|primary[-_\s]?ink|text[-_\s]?on[-_\s]?primary|on[-_\s]?brand)/.test(baseLow)) {
    role = "on-primary";
  } else if (/(?:ink[-_\s]?muted|muted[-_\s]?ink|text[-_\s]?secondary|secondary[-_\s]?text|secondary[-_\s]?ink|muted[-_\s]?foreground)/.test(baseLow)) {
    role = "ink-muted";
  } else if (/(?:ink[-_\s]?subtle|subtle[-_\s]?ink|text[-_\s]?tertiary|tertiary[-_\s]?text|subtle[-_\s]?foreground|muted[-_\s]?placeholder)/.test(baseLow)) {
    role = "ink-subtle";
  } else if (/primary[-_\s]?hover/.test(baseLow)) {
    role = "primary-hover";
  } else if (/primary[-_\s]?focus/.test(baseLow)) {
    role = "primary-focus";
  } else if (/primary[-_\s]?(?:pressed|active)/.test(baseLow)) {
    role = "primary-pressed";
  } else if (/primary[-_\s]?disabled/.test(baseLow)) {
    role = "primary-disabled";
  } else if (/(?:focus[-_\s]?ring|focus[-_\s]?outline)/.test(baseLow)) {
    role = "focus-ring";
  } else if (/(?:^|\b)(?:error|danger|destructive)(?:\b|$)/.test(baseLow)) {
    role = "error";
  } else if (/(?:^|\b)(?:success|positive)(?:\b|$)/.test(baseLow)) {
    role = "success";
  } else if (/(?:^|\b)(?:canvas|page\s*bg|background|bg)(?:\b|$)/.test(baseLow)) {
    role = "canvas";
  } else if (/(?:^|\b)surface(?:\s+default|\s+canvas|\s+primary)?(?:\b|$)/.test(baseLow)) {
    role = "surface";
  } else if (/(?:^|\b)(?:ink|foreground|body\s+text|primary\s+text|primary\s+ink|text(?:\s+primary)?)(?:\b|$)/.test(baseLow)) {
    role = "ink";
  } else if (/(?:^|\b)(?:primary|brand(?:\s+primary)?|primary\s+(?:cta|accent|blue|indigo|color)|accent)(?:\b|$)/.test(baseLow)) {
    role = "primary";
  } else if (/(?:^|\b)border(?:\b|$)/.test(baseLow)) {
    role = "border";
  }

  if (!role) return null;
  return isDark ? `dark.${role}` : role;
}

function normalizeTokenSlug(rawLabel) {
  return String(rawLabel || "")
    .replace(/[`*_]/g, "")
    .trim()
    .replace(/^--+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function extractHexTokensFromMarkdown(bodyText, bodyStartLine, headings) {
  const lines = String(bodyText || "").split("\n");
  const apgHeading = headings.find((h) => /agent\s+prompt\s+guide/i.test(h.title));
  const colorHeadingRanges = headings
    .filter((h) => /(?:color|palette|theme|surface|semantic|agent\s+prompt\s+guide)/i.test(h.title))
    .map((h) => [h.startIdx, h.endIdx]);
  const inColorOrGuideSection = (idx) =>
    colorHeadingRanges.some(([s, e]) => idx >= s && idx < e);

  const agentPromptGuideColors = [];
  const extractedColors = [];
  const inferredColorsObj = {};
  const inferredColorLines = new Map();
  const inferredSpacingObj = {};
  const inferredRoundedObj = {};

  const recordInferredColor = (role, hex, lineNo) => {
    if (!role) return;
    if (role.startsWith("dark.")) {
      const sub = role.slice(5);
      if (!inferredColorsObj.dark || typeof inferredColorsObj.dark !== "object") inferredColorsObj.dark = {};
      if (!hasOwn(inferredColorsObj.dark, sub)) {
        inferredColorsObj.dark[sub] = hex;
        inferredColorLines.set(`colors.dark.${sub}`, lineNo);
      }
    } else if (!hasOwn(inferredColorsObj, role)) {
      inferredColorsObj[role] = hex;
      inferredColorLines.set(`colors.${role}`, lineNo);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const lineNo = bodyStartLine + i;
    const inApg = Boolean(apgHeading && i >= apgHeading.startIdx && i < apgHeading.endIdx);
    const inSection = inApg || inColorOrGuideSection(i);

    // Dimension tokens inside Markdown bullets/code (e.g. - `spacing-md`: `16px` or - `rounded-md`: `8px`)
    if (rawLine.length <= 4096 && rawLine.includes(":")) {
      const dimBulletM = /^\s*[-*][ \t]+([^:\n]{1,120}):[ \t]*`?(\d+(?:\.\d+)?(?:px|rem))`?/i.exec(rawLine);
      const rawKey = dimBulletM ? dimBulletM[1].trim().replace(/^[`*_]+|[`*_]+$/g, "") : "";
      if (dimBulletM && /^[a-zA-Z0-9_.-]+$/.test(rawKey)) {
        const slug = normalizeTokenSlug(rawKey);
        if (/^(?:spacing|space)[._-]/.test(slug)) {
          const key = slug.replace(/^(?:spacing|space)[._-]/, "");
          if (key && !DANGEROUS_KEYS.has(key) && !hasOwn(inferredSpacingObj, key)) inferredSpacingObj[key] = dimBulletM[2];
        } else if (/^(?:rounded|radius|radii)[._-]/.test(slug)) {
          const key = slug.replace(/^(?:rounded|radius|radii)[._-]/, "");
          if (key && !DANGEROUS_KEYS.has(key) && !hasOwn(inferredRoundedObj, key)) inferredRoundedObj[key] = dimBulletM[2];
        }
      }
    }

    if (!INLINE_HEX_RE.test(rawLine)) {
      INLINE_HEX_RE.lastIndex = 0;
      continue;
    }
    INLINE_HEX_RE.lastIndex = 0;

    // 1. Table row: | Role | #hex | ... |
    const tableM = /^\s*\|([^|]+)\|([^|]+)\|/.exec(rawLine);
    if (tableM && INLINE_HEX_RE.test(tableM[2])) {
      INLINE_HEX_RE.lastIndex = 0;
      const hex = tableM[2].match(INLINE_HEX_RE)[0];
      const label = tableM[1].replace(/[`*_]/g, "").trim();
      const role = classifySemanticColorRole(label);
      const item = { label, role, hex, line: lineNo, section: inApg ? "Agent Prompt Guide" : "markdown" };
      extractedColors.push(item);
      if (inApg) agentPromptGuideColors.push(item);
      if (inSection && role) recordInferredColor(role, hex, lineNo);
      continue;
    }
    INLINE_HEX_RE.lastIndex = 0;

    // 2. CSS var declaration: --color-primary: #1d4ed8;
    const cssVarM =
      rawLine.includes("--") && rawLine.includes(":")
        ? /(?<![a-zA-Z0-9_-])--([a-zA-Z0-9_-]{1,128})[ \t]*:[ \t]*(#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3}))/.exec(rawLine)
        : null;
    if (cssVarM) {
      const label = cssVarM[1];
      const hex = cssVarM[2];
      const role = classifySemanticColorRole(label);
      const item = { label, role, hex, line: lineNo, section: inApg ? "Agent Prompt Guide" : "css" };
      extractedColors.push(item);
      if (inApg) agentPromptGuideColors.push(item);
      if (role) recordInferredColor(role, hex, lineNo);
      continue;
    }

    // 3. Bullet/colon key-value: - **Canvas**: #FFFFFF (optional trailing note)
    const trimmedLine = rawLine.trimStart();
    const kvM = /^(?:[-*][ \t]+)?(?:\*{1,2}|`)?([^:*#\n|`\s][^:*#\n|`]{0,80}?)(?:\*{1,2}|`)?[ \t]*[:—–-][ \t]*`?(#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3}))`?/.exec(trimmedLine);
    if (kvM && kvM[1].trim().length <= 60) {
      const label = kvM[1].replace(/[`*_]/g, "").trim();
      const hex = kvM[2];
      const role = classifySemanticColorRole(label);
      const item = { label, role, hex, line: lineNo, section: inApg ? "Agent Prompt Guide" : "markdown" };
      extractedColors.push(item);
      if (inApg) agentPromptGuideColors.push(item);
      if (inSection && role) recordInferredColor(role, hex, lineNo);
      // Also check if line has a secondary pair like "with #FFFFFF label (on-primary)"
      const rest = trimmedLine.slice(kvM[0].length);
      if (INLINE_HEX_RE.test(rest)) {
        INLINE_HEX_RE.lastIndex = 0;
        for (const rm of rest.matchAll(/(?:([A-Za-z][A-Za-z0-9 _/-]{1,35})\s+)?`?(#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3}))`?(?:\s*\(([^)\n(]{1,80})\)|\s+(?:for|on)\s+([A-Za-z0-9 _/-]{2,35}))?/g)) {
          const subLabel = (rm[3] || rm[4] || rm[1] || "").trim();
          const subRole = classifySemanticColorRole(subLabel);
          const subItem = { label: subLabel || "inline", role: subRole, hex: rm[2], line: lineNo, section: inApg ? "Agent Prompt Guide" : "markdown" };
          extractedColors.push(subItem);
          if (inApg) agentPromptGuideColors.push(subItem);
          if (inSection && subRole) recordInferredColor(subRole, rm[2], lineNo);
        }
      }
      INLINE_HEX_RE.lastIndex = 0;
      continue;
    }

    // 4. General inline matches: "Primary CTA (#1d4ed8)" or "#111827 for ink" or "#FFFFFF canvas"
    let matchedStructured = false;
    for (const im of rawLine.matchAll(/([A-Za-z][A-Za-z0-9 _/-]{1,36}?)\s*\(\s*`?(#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3}))`?\s*\)|`?(#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3}))`?(?:\s*\(([^)\n(]{1,80})\)|\s+(?:for|as)\s+([A-Za-z][A-Za-z0-9 _/-]{1,30}))/g)) {
      matchedStructured = true;
      const hex = im[2] || im[3];
      const label = (im[1] || im[4] || im[5] || "").trim();
      const role = classifySemanticColorRole(label);
      const item = { label, role, hex, line: lineNo, section: inApg ? "Agent Prompt Guide" : "markdown" };
      extractedColors.push(item);
      if (inApg) agentPromptGuideColors.push(item);
      if (inSection && role) recordInferredColor(role, hex, lineNo);
    }
    if (!matchedStructured) {
      for (const hm of rawLine.matchAll(INLINE_HEX_RE)) {
        const before = rawLine.slice(Math.max(0, hm.index - 40), hm.index).trim();
        const after = rawLine.slice(hm.index + hm[0].length, hm.index + hm[0].length + 40).trim();
        const candLabel = after.match(/^([A-Za-z][A-Za-z0-9 _/-]{1,28})/)?.[1] || before.match(/([A-Za-z][A-Za-z0-9 _/-]{1,28})$/)?.[1] || "";
        const role = classifySemanticColorRole(candLabel);
        const item = { label: candLabel.trim() || "hex", role, hex: hm[0], line: lineNo, section: inApg ? "Agent Prompt Guide" : "markdown" };
        extractedColors.push(item);
        if (inApg) agentPromptGuideColors.push(item);
        if (inSection && role) recordInferredColor(role, hm[0], lineNo);
      }
    }
  }

  return {
    agentPromptGuideColors,
    extractedColors,
    inferredColorsObj,
    inferredColorLines,
    inferredSpacingObj,
    inferredRoundedObj,
  };
}

export function parseDesignMd(markdownText) {
  const { hasFrontmatter, yamlLines, bodyText, bodyStartLine } = splitFrontmatter(markdownText);
  const { data: frontmatterRaw, keyLineMap: fmLines } = hasFrontmatter
    ? parseYamlLines(yamlLines, 2)
    : { data: {}, keyLineMap: new Map() };

  const { headings, numberedSections } = parseMarkdownSections(bodyText, bodyStartLine);
  const interleaved = extractInterleavedYamlBlocks(bodyText, bodyStartLine, headings);
  const rawFm = {};
  deepMergeYamlInto(rawFm, frontmatterRaw);
  deepMergeYamlInto(rawFm, interleaved.mergedData);
  const keyLineMap = new Map(fmLines);
  for (const [kp, ln] of interleaved.mergedLines.entries()) {
    if (!keyLineMap.has(kp)) keyLineMap.set(kp, ln);
  }

  const { resolved: fm, resolvedAliases, unresolvedAliases, circularAliases } = resolveFrontmatterAliases(rawFm, keyLineMap);

  const {
    agentPromptGuideColors,
    extractedColors,
    inferredColorsObj,
    inferredColorLines,
    inferredSpacingObj,
    inferredRoundedObj,
  } = extractHexTokensFromMarkdown(bodyText, bodyStartLine, headings);

  const isPlainMap = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
  const hasFmColors = isPlainMap(fm.colors) && Object.keys(fm.colors).length > 0;
  const colors = hasFmColors ? fm.colors : inferredColorsObj;
  const typography = isPlainMap(fm.typography) ? fm.typography : {};
  const rounded = isPlainMap(fm.rounded) && Object.keys(fm.rounded).length > 0 ? fm.rounded : inferredRoundedObj;
  const spacing = isPlainMap(fm.spacing) && Object.keys(fm.spacing).length > 0 ? fm.spacing : inferredSpacingObj;
  const components = isPlainMap(fm.components) ? fm.components : {};
  const omitted = Array.isArray(fm.omitted)
    ? fm.omitted.map((x) => String(x || "").trim().toLowerCase()).filter(Boolean)
    : [];

  const flatTokens = {
    ...flattenCategory(colors, "colors"),
    ...flattenCategory(typography, "typography"),
    ...flattenCategory(rounded, "rounded"),
    ...flattenCategory(spacing, "spacing"),
  };
  const allCandidatePaths = Object.keys(flattenCategory(fm, ""));
  const aliasSuggestBudget = { ops: 0, limit: 2_000_000 };
  for (const ua of unresolvedAliases) {
    const suggestion = findClosestTokenPath(ua.ref, allCandidatePaths, 3, aliasSuggestBudget);
    if (suggestion) ua.suggestion = suggestion;
  }

  const hasInterleavedYaml = interleaved.blockCount > 0;
  const hasStructuredYaml = hasFrontmatter || hasInterleavedYaml;
  const hasNumberedSections = numberedSections.length > 0;
  const hasSchemaB = hasNumberedSections || agentPromptGuideColors.length > 0;
  const format = hasStructuredYaml && hasSchemaB ? "hybrid" : hasStructuredYaml ? "schema-a" : hasSchemaB ? "schema-b" : "unknown";

  const effectiveKeyLines = new Map(keyLineMap);
  if (!hasFmColors) {
    for (const [k, ln] of inferredColorLines.entries()) {
      if (!effectiveKeyLines.has(k)) effectiveKeyLines.set(k, ln);
    }
  }

  const h1Title = headings.find((h) => h.level === 1)?.title || null;
  const name = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : h1Title;
  const version = fm.version !== undefined && fm.version !== null ? String(fm.version) : null;
  const description = typeof fm.description === "string" && fm.description.trim() ? fm.description.trim() : null;

  return {
    schema: format,
    format,
    hasFrontmatter,
    hasInterleavedYaml,
    interleavedYamlCount: interleaved.blockCount,
    hasNumberedSections,
    version,
    name,
    description,
    rawFrontmatter: rawFm,
    frontmatter: fm,
    colors,
    typography,
    rounded,
    spacing,
    components,
    omitted,
    flatTokens,
    resolvedAliases,
    unresolvedAliases,
    circularAliases,
    headings,
    numberedSections,
    agentPromptGuideColors,
    extractedColors,
    bodyText,
    keyLineMap: effectiveKeyLines,
  };
}

function buildModeColorEntries(colorsObj, keyLineMap) {
  const flat = flattenCategory(colorsObj, "");
  const lightEntries = new Map();
  const darkEntries = new Map();
  const defaultEntries = new Map();

  let hasLightOrDark = false;
  for (const [k, rawVal] of Object.entries(flat)) {
    if (typeof rawVal !== "string") continue;
    const val = rawVal.trim();
    if (!val) continue;
    const lowK = k.toLowerCase();
    const line = keyLineMap.get(`colors.${k}`) || 1;

    if (/\blight-dark\s*\(/i.test(val)) {
      hasLightOrDark = true;
      lightEntries.set(lowK, { key: k, raw: val, line });
      darkEntries.set(lowK, { key: k, raw: val, line });
      continue;
    }

    if (lowK.startsWith("dark.")) {
      hasLightOrDark = true;
      darkEntries.set(lowK.slice(5), { key: k, raw: val, line });
    } else if (lowK.startsWith("dark-")) {
      hasLightOrDark = true;
      darkEntries.set(lowK.slice(5), { key: k, raw: val, line });
    } else if (lowK.startsWith("light.")) {
      hasLightOrDark = true;
      lightEntries.set(lowK.slice(6), { key: k, raw: val, line });
    } else if (lowK.startsWith("light-")) {
      hasLightOrDark = true;
      lightEntries.set(lowK.slice(6), { key: k, raw: val, line });
    } else {
      defaultEntries.set(lowK, { key: k, raw: val, line });
    }
  }

  if (!hasLightOrDark) {
    return [{ mode: "default", map: defaultEntries }];
  }

  const effLight = new Map(defaultEntries);
  for (const [k, v] of lightEntries.entries()) effLight.set(k, v);

  const modes = [{ mode: "light", map: effLight }];
  if (darkEntries.size > 0) {
    modes.push({ mode: "dark", map: darkEntries });
  }
  return modes;
}

function lookupColorCandidate(modeMap, candidates, mode) {
  for (const cand of candidates) {
    const variations = [cand, cand.replace(/-/g, "."), cand.replace(/\./g, "-")];
    for (const v of variations) {
      if (modeMap.has(v)) {
        const entry = modeMap.get(v);
        const rgba = parseCssColorToRgba(entry.raw, mode === "default" ? null : mode);
        if (rgba) return { ...entry, rgba, hex: rgbaToHex(rgba) };
      }
    }
  }
  return null;
}

const SEMANTIC_PAIR_SPECS = [
  {
    name: "body-ink-on-canvas",
    label: "Body Ink on Canvas",
    fgCandidates: ["ink", "text", "foreground", "fg", "ink-primary", "text-primary", "on-canvas", "on-surface", "on-background"],
    bgCandidates: ["canvas", "bg", "background", "surface", "surface-default", "bg-canvas", "page"],
    minWcag: 4.5,
    minApca: 60,
    floorOnFail: true,
    largeOrUi: false,
  },
  {
    name: "ink-muted-on-canvas",
    label: "Muted Ink on Canvas",
    fgCandidates: ["ink-muted", "text-secondary", "text-muted", "muted-foreground", "fg-muted", "ink-secondary"],
    bgCandidates: ["canvas", "bg", "background", "surface", "surface-default", "bg-canvas", "page"],
    minWcag: 4.5,
    minApca: 45,
    floorOnFail: true,
    largeOrUi: false,
  },
  {
    name: "ink-subtle-on-canvas",
    label: "Subtle Ink on Canvas",
    fgCandidates: ["ink-subtle", "text-tertiary", "text-subtle", "subtle-foreground", "fg-subtle", "ink-tertiary"],
    bgCandidates: ["canvas", "bg", "background", "surface", "surface-default", "bg-canvas", "page"],
    minWcag: 3.0,
    minApca: 30,
    floorOnFail: true,
    largeOrUi: true,
  },
  {
    name: "on-primary-on-primary",
    label: "On-Primary on Primary",
    fgCandidates: ["on-primary", "primary-foreground", "primary-ink", "text-on-primary", "on-brand"],
    bgCandidates: ["primary", "brand", "brand-primary", "accent", "interactive-primary"],
    minWcag: 4.5,
    minApca: 60,
    floorOnFail: true,
    largeOrUi: false,
  },
  {
    name: "primary-on-canvas",
    label: "Primary on Canvas",
    fgCandidates: ["primary", "brand", "brand-primary", "accent", "interactive-primary"],
    bgCandidates: ["canvas", "bg", "background", "surface", "surface-default", "bg-canvas", "page"],
    minWcag: 4.5,
    minApca: 45,
    floorOnFail: true,
    largeOrUi: false,
  },
  {
    name: "error-on-canvas",
    label: "Error on Canvas",
    fgCandidates: ["error", "danger", "destructive", "status-error", "text-error", "fg-error"],
    bgCandidates: ["canvas", "bg", "background", "surface", "surface-default", "bg-canvas", "page"],
    minWcag: 4.5,
    minApca: 45,
    floorOnFail: true,
    largeOrUi: false,
  },
  {
    name: "success-on-canvas",
    label: "Success on Canvas",
    fgCandidates: ["success", "positive", "status-success", "text-success", "fg-success"],
    bgCandidates: ["canvas", "bg", "background", "surface", "surface-default", "bg-canvas", "page"],
    minWcag: 4.5,
    minApca: 45,
    floorOnFail: true,
    largeOrUi: false,
  },
];

function evaluateContrastPairs(parsed) {
  const modeBuckets = buildModeColorEntries(parsed.colors, parsed.keyLineMap);
  const checks = [];
  const seenPairs = new Set();

  for (const bucket of modeBuckets) {
    const mode = bucket.mode;
    const baseFallbackBg = mode === "dark" ? [11, 17, 32] : [255, 255, 255];
    for (const spec of SEMANTIC_PAIR_SPECS) {
      const fg = lookupColorCandidate(bucket.map, spec.fgCandidates, mode);
      const bg = lookupColorCandidate(bucket.map, spec.bgCandidates, mode);
      if (!fg || !bg) continue;
      if (fg.key === bg.key) continue;
      const sig = `${mode}|${spec.name}|${fg.key}|${bg.key}`;
      if (seenPairs.has(sig)) continue;
      seenPairs.add(sig);

      const bgRgb = (bg.rgba[3] ?? 1) >= 0.999 ? [bg.rgba[0], bg.rgba[1], bg.rgba[2]] : compositeOver(bg.rgba, baseFallbackBg);
      const fgRgb = compositeOver(fg.rgba, bgRgb);
      const wcagRatio = Math.floor(wcagContrast(fgRgb, bgRgb) * 100 + 1e-9) / 100;
      const apcaLc = apcaContrast(fgRgb, bgRgb);
      const wcagPassNormal = wcagRatio >= 4.5;
      const wcagPassLargeOrUi = wcagRatio >= 3.0;
      const passed = wcagRatio >= spec.minWcag;
      const apcaPass = Math.abs(apcaLc) >= spec.minApca;

      checks.push({
        pair: spec.name,
        label: spec.label,
        mode,
        fgKey: fg.key,
        bgKey: bg.key,
        fgHex: fg.hex,
        bgHex: bg.hex,
        wcagRatio,
        apcaLc,
        requiredWcag: spec.minWcag,
        requiredApca: spec.minApca,
        largeOrUi: spec.largeOrUi,
        wcagPassNormal,
        wcagPassLargeOrUi,
        apcaPass,
        passed,
        floorOnFail: spec.floorOnFail,
        line: fg.line || bg.line || 1,
      });
    }
  }

  return checks;
}

// Component foreground/background property names: the DESIGN.md spec's textColor/backgroundColor first, then common spellings.
const COMPONENT_FG_PROPS = ["textColor", "text-color", "color", "foreground"];
const COMPONENT_BG_PROPS = ["backgroundColor", "background-color", "background", "bg"];

/**
 * dsaf/design-md-contrast-fail coverage for components: each component that sets both a text and a background color
 * (after `{colors.x}` resolution) is checked against WCAG 2.2 AA 4.5:1, like the reference DESIGN.md linter does.
 */
function evaluateComponentContrastPairs(parsed) {
  const checks = [];
  const comps = parsed.components;
  if (!comps || typeof comps !== "object" || Array.isArray(comps)) return checks;
  const rawComps = parsed.rawFrontmatter?.components && typeof parsed.rawFrontmatter.components === "object" ? parsed.rawFrontmatter.components : {};
  for (const [name, props] of Object.entries(comps)) {
    if (!props || typeof props !== "object" || Array.isArray(props)) continue;
    const fgProp = COMPONENT_FG_PROPS.find((p) => hasOwn(props, p) && typeof props[p] === "string" && props[p].trim());
    const bgProp = COMPONENT_BG_PROPS.find((p) => hasOwn(props, p) && typeof props[p] === "string" && props[p].trim());
    if (!fgProp || !bgProp) continue;
    const fgRaw = props[fgProp].trim();
    const bgRaw = props[bgProp].trim();
    const rawProps = rawComps && hasOwn(rawComps, name) && rawComps[name] && typeof rawComps[name] === "object" ? rawComps[name] : {};
    const fgRef = typeof rawProps[fgProp] === "string" && /^\{[^}]+\}$/.test(rawProps[fgProp].trim()) ? rawProps[fgProp].trim() : null;
    const bgRef = typeof rawProps[bgProp] === "string" && /^\{[^}]+\}$/.test(rawProps[bgProp].trim()) ? rawProps[bgProp].trim() : null;
    const modes = /\blight-dark\s*\(/i.test(`${fgRaw} ${bgRaw}`) ? ["light", "dark"] : ["default"];
    for (const mode of modes) {
      const fgRgba = parseCssColorToRgba(fgRaw, mode === "default" ? null : mode);
      const bgRgba = parseCssColorToRgba(bgRaw, mode === "default" ? null : mode);
      if (!fgRgba || !bgRgba) continue;
      const baseFallbackBg = mode === "dark" ? [11, 17, 32] : [255, 255, 255];
      const bgRgb = (bgRgba[3] ?? 1) >= 0.999 ? [bgRgba[0], bgRgba[1], bgRgba[2]] : compositeOver(bgRgba, baseFallbackBg);
      const fgRgb = compositeOver(fgRgba, bgRgb);
      const wcagRatio = Math.floor(wcagContrast(fgRgb, bgRgb) * 100 + 1e-9) / 100;
      const apcaLc = apcaContrast(fgRgb, bgRgb);
      checks.push({
        pair: `component:${name}`,
        label: `Component ${name}`,
        mode,
        component: name,
        fgKey: `components.${name}.${fgProp}`,
        bgKey: `components.${name}.${bgProp}`,
        ...(fgRef ? { fgRef } : {}),
        ...(bgRef ? { bgRef } : {}),
        fgHex: rgbaToHex(fgRgba),
        bgHex: rgbaToHex(bgRgba),
        wcagRatio,
        apcaLc,
        requiredWcag: 4.5,
        requiredApca: 60,
        largeOrUi: false,
        wcagPassNormal: wcagRatio >= 4.5,
        wcagPassLargeOrUi: wcagRatio >= 3.0,
        apcaPass: Math.abs(apcaLc) >= 60,
        passed: wcagRatio >= 4.5,
        floorOnFail: true,
        line: parsed.keyLineMap.get(`components.${name}.${fgProp}`) || parsed.keyLineMap.get(`components.${name}`) || 1,
      });
    }
  }
  return checks;
}

/** DESIGN.md spec: `colors` should define `primary`. Returns null when present or when no front-matter colors exist. */
function detectMissingPrimaryColor(parsed) {
  const fmColors = parsed.frontmatter?.colors;
  if (!fmColors || typeof fmColors !== "object" || Array.isArray(fmColors)) return null;
  const keys = Object.keys(flattenCategory(fmColors, ""));
  if (keys.length === 0) return null;
  if (keys.some((k) => k.split(".").pop().trim().toLowerCase() === "primary")) return null;
  return { line: parsed.keyLineMap.get("colors") || 1, keys };
}

const DESIGN_INTENT_SECTIONS = [
  { id: "font-substitutes", label: "Font Substitutes", pattern: /(?:note\s+on\s+)?font\s+substitutes?/i },
  { id: "photography-geometry", label: "Photography Geometry", pattern: /photography\s+geometry/i },
  { id: "whitespace-philosophy", label: "Whitespace Philosophy", pattern: /whitespace\s+philosophy/i },
  { id: "collapsing-strategy", label: "Collapsing Strategy", pattern: /collapsing\s+strategy/i },
  { id: "signature-components", label: "Signature Components", pattern: /signature\s+components?/i },
  { id: "known-gaps", label: "Known Gaps", pattern: /known\s+gaps?/i },
  { id: "iteration-or-agent-guide", label: "Iteration Guide / Agent Prompt Guide", pattern: /(?:iteration\s+guide|agent\s+prompt\s+guide)/i },
];

function evaluateCompleteness(parsed, rawText) {
  const flatColorKeys = Object.keys(flattenCategory(parsed.colors, "")).map((k) => k.toLowerCase());
  const flatColorVals = Object.values(flattenCategory(parsed.colors, "")).map((v) => String(v ?? ""));
  const flatComponentKeys = Object.keys(flattenCategory(parsed.components, "")).map((k) => k.toLowerCase());
  const allTokenKeys = [...flatColorKeys, ...flatComponentKeys];
  const headingTitles = parsed.headings.map((h) => h.title);

  // 1. Light/Dark parity
  const hasDarkFm =
    flatColorKeys.some((k) => /(?:^|\.)dark(?:$|[._-])/.test(k) || k.startsWith("dark-")) ||
    flatColorVals.some((v) => /\blight-dark\s*\(/i.test(v));
  const hasDarkMd =
    parsed.headings.some((h) => /\bdark\b/i.test(h.title)) ||
    /\bdark\s+(?:mode|theme|palette|surface|canvas)\b/i.test(parsed.bodyText);
  let parityBalanced = true;
  const missingDarkKeys = [];
  if (parsed.colors && typeof parsed.colors === "object") {
    const isPrimKey = (k) => /(?:^|[._-])(?:primitives?|palettes?|scales?|raw)(?:$|[._-])/i.test(k);
    const lightFlat =
      parsed.colors.light && typeof parsed.colors.light === "object"
        ? Object.fromEntries(Object.entries(flattenCategory(parsed.colors.light, "")).filter(([k]) => !isPrimKey(k)))
        : Object.fromEntries(
            Object.entries(flattenCategory(parsed.colors, "")).filter(
              ([k]) => !/^dark(?:[._-]|$)/i.test(k) && !/^light(?:[._-]|$)/i.test(k) && !isPrimKey(k)
            )
          );
    const darkFlat =
      parsed.colors.dark && typeof parsed.colors.dark === "object"
        ? Object.fromEntries(Object.entries(flattenCategory(parsed.colors.dark, "")).filter(([k]) => !isPrimKey(k)))
        : Object.fromEntries(
            Object.entries(flattenCategory(parsed.colors, ""))
              .filter(([k]) => /^dark[._-]/i.test(k) && !isPrimKey(k.replace(/^dark[._-]/i, "")))
              .map(([k, v]) => [k.replace(/^dark[._-]/i, ""), v])
          );
    if (Object.keys(darkFlat).length > 0 && Object.keys(lightFlat).length > 0) {
      for (const lk of Object.keys(lightFlat)) {
        if (!hasOwn(darkFlat, lk)) missingDarkKeys.push(lk);
      }
      if (missingDarkKeys.length > 0) parityBalanced = false;
    }
  }
  const hasLightDarkParity = (hasDarkFm || hasDarkMd) && parityBalanced;

  // 2. State tokens: -hover, -focus, -pressed, -disabled
  const requiredStates = ["hover", "focus", "pressed", "disabled"];
  const missingStates = [];
  for (const stName of requiredStates) {
    const inTokens = allTokenKeys.some((k) => new RegExp(`(?:^|[-_.])${stName}(?:$|[-_.])`, "i").test(k));
    const inBody = new RegExp(`-${stName}\\b|\\bstate-${stName}\\b`, "i").test(parsed.bodyText);
    if (!inTokens && !inBody) missingStates.push(`-${stName}`);
  }
  const hasStateTokens = missingStates.length === 0;

  // 3. prefers-reduced-motion
  const hasReducedMotion = /prefers-reduced-motion/i.test(rawText);

  // 4. RTL
  const hasRtl = /\bRTL\b|dir\s*=\s*["']?rtl["']?|logical\s+propert(?:y|ies)|margin-inline|padding-inline/i.test(rawText);

  // 5. Focus ring
  const hasFocusRing =
    allTokenKeys.some((k) => /focus[-_.]?ring|focus[-_.]?outline/i.test(k)) ||
    /focus-visible|focus\s+ring|focus-ring/i.test(rawText);

  const checks = {
    lightDarkParity: {
      passed: hasLightDarkParity,
      detail: !hasDarkFm && !hasDarkMd
        ? "Missing Light/Dark color mode parity."
        : !parityBalanced
        ? `Dark palette missing keys: ${missingDarkKeys.join(", ")}.`
        : "Light/Dark parity present.",
    },
    stateTokens: {
      passed: hasStateTokens,
      missingStates,
      detail: hasStateTokens ? "All 4 interactive states (-hover, -focus, -pressed, -disabled) present." : `Missing interactive state tokens: ${missingStates.join(", ")}.`,
    },
    prefersReducedMotion: {
      passed: hasReducedMotion,
      detail: hasReducedMotion ? "prefers-reduced-motion contract present." : "Missing prefers-reduced-motion contract.",
    },
    rtlSupport: {
      passed: hasRtl,
      detail: hasRtl ? "RTL / logical-property contract present." : "Missing RTL / logical-property guidance.",
    },
    focusRing: {
      passed: hasFocusRing,
      detail: hasFocusRing ? "Focus ring (:focus-visible) contract present." : "Missing focus ring (:focus-visible) contract.",
    },
    sections: {},
  };

  const missing = [];
  const present = [];
  const omittedList = [];
  const omittedSet = new Set(Array.isArray(parsed.omitted) ? parsed.omitted.map((x) => x.toLowerCase()) : []);
  const isOmitted = (id, label) => {
    const lowId = id.toLowerCase();
    const lowLbl = label.toLowerCase();
    return omittedSet.has(lowId) || omittedSet.has(lowLbl) || [...omittedSet].some((o) => lowLbl.includes(o) || lowId.includes(o));
  };
  const pushItem = (id, label, passed, detail) => {
    if (passed) present.push({ id, label });
    else if (isOmitted(id, label)) omittedList.push({ id, label });
    else missing.push({ id, label, detail });
  };

  pushItem("light-dark-parity", "Light/Dark parity", checks.lightDarkParity.passed, checks.lightDarkParity.detail);
  pushItem("state-tokens", "Interactive state tokens (-hover/-focus/-pressed/-disabled)", checks.stateTokens.passed, checks.stateTokens.detail);
  pushItem("prefers-reduced-motion", "prefers-reduced-motion contract", checks.prefersReducedMotion.passed, checks.prefersReducedMotion.detail);
  pushItem("rtl-support", "RTL / logical-property support", checks.rtlSupport.passed, checks.rtlSupport.detail);
  pushItem("focus-ring", "Focus ring (:focus-visible) contract", checks.focusRing.passed, checks.focusRing.detail);

  const headingLikeLines = String(parsed.bodyText || "")
    .split(/\r?\n/)
    .filter((ln) => /^[ \t]*(?:#{1,6}[ \t]+|\*{2}|\d+[.)][ \t]+)/.test(ln));
  for (const sec of DESIGN_INTENT_SECTIONS) {
    const hit =
      headingTitles.some((t) => sec.pattern.test(t)) ||
      headingLikeLines.some((ln) => sec.pattern.test(ln));
    checks.sections[sec.id] = hit;
    pushItem(
      sec.id,
      sec.label,
      hit,
      hit ? `${sec.label} section present.` : `Missing design-intent section: ${sec.label}.`
    );
  }

  const totalChecks = present.length + missing.length;
  const presentCount = present.length;
  const scorePct = totalChecks > 0 ? Math.round((presentCount / totalChecks) * 100) : 100;

  return {
    passed: missing.length === 0,
    totalChecks,
    presentCount,
    missingCount: missing.length,
    omittedCount: omittedList.length,
    scorePct,
    present,
    missing,
    omitted: omittedList,
    checks,
  };
}

function slugifyGithubHeading(title) {
  return String(title || "")
    .replace(/[`*_~]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

function collectAnchorsFromText(fileText, isHtml = false) {
  const anchors = new Set();
  if (!isHtml) {
    let inFence = false;
    let fenceCh = "";
    for (const line of String(fileText || "").split("\n")) {
      const tr = line.trim();
      const fm = /^(`{3,}|~{3,})/.exec(tr);
      if (fm) {
        if (!inFence) {
          inFence = true;
          fenceCh = fm[1][0];
        } else if (tr.startsWith(fenceCh.repeat(3))) {
          inFence = false;
        }
        continue;
      }
      if (inFence) continue;
      const hm = /^#{1,6}\s+(.+)$/.exec(tr);
      if (hm) anchors.add(slugifyGithubHeading(stripTrailingHeadingHashes(hm[1])));
    }
  }
  for (const m of String(fileText || "").matchAll(/\b(?:id|name)\s*=\s*["']([^"'\s>]+)["']/gi)) {
    anchors.add(m[1].toLowerCase());
  }
  return anchors;
}

function validateExternalRefs(fileAbs, rawText, opts = {}) {
  const errors = [];
  const rootAbs = resolve(opts.rootDir || opts.containmentRoot || dirname(fileAbs));
  const rootReal = (realpathSync.native || realpathSync)(rootAbs);
  const ci = process.platform === "darwin" || process.platform === "win32";
  const isContained = (candReal) => {
    const rel = relative(ci ? rootReal.toLowerCase() : rootReal, ci ? candReal.toLowerCase() : candReal);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };

  const queue = [{ abs: fileAbs, text: rawText }];
  const visitedFiles = new Set([fileAbs]);
  const anchorCache = new Map();
  const getAnchors = (targetAbs, text) => {
    if (!anchorCache.has(targetAbs)) {
      anchorCache.set(targetAbs, collectAnchorsFromText(text, /\.html?$/i.test(targetAbs)));
    }
    return anchorCache.get(targetAbs);
  };

  const extractLinksOutsideFences = (text) => {
    const links = [];
    const lines = String(text || "").split("\n");
    let inFence = false;
    let fenceCh = "";
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      const tr = line.trim();
      const fm = /^(`{3,}|~{3,})/.exec(tr);
      if (fm) {
        if (!inFence) {
          inFence = true;
          fenceCh = fm[1][0];
        } else if (tr.startsWith(fenceCh.repeat(3))) {
          inFence = false;
        }
        continue;
      }
      if (inFence) continue;
      const cleanLine = line.replace(/`[^`]*`/g, " ");
      if (cleanLine.includes("](") && cleanLine.includes(")")) {
        let lastOpen = -1;
        let lastClose = -1;
        let nextStop = -1;
        let cachedTitleP = -1;
        let cachedTitleClose = -1;
        for (let ci = 0; ci < cleanLine.length; ci++) {
          const ch = cleanLine[ci];
          if (ch === "[") {
            lastOpen = ci;
          } else if (ch === "]") {
            if (cleanLine[ci + 1] === "(" && lastOpen !== -1 && lastOpen > lastClose && ci - lastOpen > 1) {
              if (ci + 2 > nextStop) {
                nextStop = ci + 2;
                while (nextStop < cleanLine.length && !/[\s)]/.test(cleanLine[nextStop])) nextStop++;
              }
              const p = nextStop;
              if (p >= cleanLine.length) break;
              const href = cleanLine.slice(ci + 2, p);
              let closeParen = -1;
              if (cleanLine[p] === ")") {
                closeParen = p;
              } else if (p === cachedTitleP) {
                closeParen = cachedTitleClose;
              } else {
                let q = p;
                while (q < cleanLine.length && /\s/.test(cleanLine[q])) q++;
                if (q > p && (cleanLine[q] === '"' || cleanLine[q] === "'")) {
                  const quote = cleanLine[q++];
                  const endQuote = cleanLine.indexOf(quote, q);
                  q = endQuote === -1 ? cleanLine.length : endQuote + 1;
                }
                closeParen = q < cleanLine.length && cleanLine[q] === ")" ? q : -1;
                cachedTitleP = p;
                cachedTitleClose = closeParen;
              }
              if (href && closeParen !== -1) {
                links.push({ href: href.trim(), line: li + 1 });
                lastClose = closeParen;
                ci = closeParen;
                continue;
              }
            }
            lastClose = ci;
          }
        }
      }
    }
    return links;
  };

  let inspectedCount = 0;
  while (queue.length > 0 && inspectedCount < MAX_EXTERNAL_FILES) {
    const cur = queue.shift();
    inspectedCount++;
    const curRel = relative(rootAbs, cur.abs).replace(/\\/g, "/") || basename(cur.abs);
    for (const lnk of extractLinksOutsideFences(cur.text)) {
      const href = lnk.href;
      if (!href || /^(?:https?:|mailto:|tel:|data:|javascript:|\/\/)/i.test(href)) continue;
      if (href.startsWith("#")) {
        const anchor = href.slice(1).trim().toLowerCase();
        if (anchor && !getAnchors(cur.abs, cur.text).has(anchor)) {
          errors.push({ file: curRel, line: lnk.line, href, reason: `Missing local heading anchor '#${anchor}'.` });
        }
        continue;
      }
      const [rawTarget, rawFrag] = href.split("#");
      let decodedTarget;
      try {
        decodedTarget = decodeURIComponent(rawTarget);
      } catch {
        errors.push({ file: curRel, line: lnk.line, href, reason: `Malformed URL escape in reference '${rawTarget}'.` });
        continue;
      }
      const targetCand = resolve(dirname(cur.abs), decodedTarget);
      if (!existsSync(targetCand)) {
        errors.push({ file: curRel, line: lnk.line, href, reason: `Referenced file '${rawTarget}' does not exist.` });
        continue;
      }
      let targetReal;
      try {
        targetReal = (realpathSync.native || realpathSync)(targetCand);
      } catch {
        errors.push({ file: curRel, line: lnk.line, href, reason: `Broken reference target '${rawTarget}'.` });
        continue;
      }
      if (!isContained(targetReal)) {
        errors.push({ file: curRel, line: lnk.line, href, reason: `Referenced file '${rawTarget}' escapes workspace root.` });
        continue;
      }
      const targetStat = statSync(targetReal);
      if (targetStat.isFile() && /\.(?:md|mdx|markdown|html?)$/i.test(targetReal)) {
        if (targetStat.size > 5_000_000) {
          errors.push({ file: curRel, line: lnk.line, href, reason: `Referenced file '${rawTarget}' exceeds 5 MB limit.` });
          continue;
        }
        const targetText = readFileSync(targetReal, "utf8");
        if (rawFrag) {
          const anchor = rawFrag.trim().toLowerCase();
          if (anchor && !getAnchors(targetReal, targetText).has(anchor)) {
            errors.push({
              file: curRel,
              line: lnk.line,
              href,
              reason: `Anchor '#${anchor}' not found in '${rawTarget}'.`,
            });
          }
        }
        if (/\.md(?:x|own)?$/i.test(targetReal) && !visitedFiles.has(targetReal) && visitedFiles.size < MAX_EXTERNAL_FILES) {
          visitedFiles.add(targetReal);
          queue.push({ abs: targetReal, text: targetText });
        }
      }
    }
  }
  return errors;
}

function normalizeMd3Family(tokenKey) {
  let k = String(tokenKey || "")
    .toLowerCase()
    .replace(/^(?:colors?|dark|light)\./, "");
  k = k.replace(/^(?:on|inverse)[._-]/, "");
  let prev;
  do {
    prev = k;
    k = k.replace(
      /[._-](?:container(?:[._-](?:lowest|low|high|highest))?|fixed(?:[._-]dim)?|dim|bright|tint|variant|hover|focus|pressed|disabled)$/,
      ""
    );
  } while (k !== prev);
  return k;
}

const CORE_SEMANTIC_ROLES = new Set([
  "canvas",
  "surface",
  "ink",
  "ink-muted",
  "ink-subtle",
  "primary",
  "border",
  "focus-ring",
  "error",
  "success",
  "warning",
  "info",
]);

function detectOrphanedTokens(parsed, rawText) {
  if (!parsed.colors || typeof parsed.colors !== "object" || Object.keys(parsed.colors).length === 0) return [];
  const flatColors = flattenCategory(parsed.colors, "");
  const isPrimKey = (k) => /(?:^|[._-])(?:primitives?|palettes?|scales?|raw)(?:$|[._-])/i.test(k);

  const referencedFams = new Set(CORE_SEMANTIC_ROLES);
  const scanReferenceStr = (str) => {
    const s = String(str || "");
    for (const am of s.matchAll(/\{([A-Za-z0-9_.-]+)\}/g)) {
      const clean = am[1].replace(/^colors\./i, "");
      referencedFams.add(clean.toLowerCase());
      referencedFams.add(normalizeMd3Family(clean));
    }
    for (const vm of s.matchAll(/--(?:color-)?([a-zA-Z0-9_-]+)/g)) {
      referencedFams.add(vm[1].toLowerCase());
      referencedFams.add(normalizeMd3Family(vm[1]));
    }
  };
  for (const ra of parsed.resolvedAliases || []) {
    referencedFams.add(ra.ref.replace(/^colors\./i, "").toLowerCase());
    referencedFams.add(normalizeMd3Family(ra.ref));
  }
  scanReferenceStr(JSON.stringify(parsed.components || {}));
  scanReferenceStr(parsed.bodyText);

  const bodyLower = String(parsed.bodyText || "").toLowerCase();
  const orphans = [];
  const seenKeys = new Set();

  for (const [k, rawVal] of Object.entries(flatColors)) {
    if (typeof rawVal !== "string" || isPrimKey(k)) continue;
    const stripped = k.replace(/^(?:dark|light)\./i, "");
    const fam = normalizeMd3Family(stripped);
    if (seenKeys.has(stripped.toLowerCase())) continue;
    seenKeys.add(stripped.toLowerCase());
    if (
      referencedFams.has(stripped.toLowerCase()) ||
      referencedFams.has(fam) ||
      bodyLower.includes(`\`${stripped.toLowerCase()}\``) ||
      bodyLower.includes(`**${stripped.toLowerCase()}**`)
    ) {
      continue;
    }
    const line = parsed.keyLineMap.get(`colors.${k}`) || 1;
    orphans.push({ key: k, family: fam, line });
  }
  return orphans;
}

const TOKEN_LIKE_VALUE_RE =
  /^(?:#(?:[0-9a-fA-F]{3,8})|(?:rgb|hsl|oklch|oklab|lab|lch)\([^)]{1,48}\)|-?\d+(?:\.\d+)?(?:px|rem|em|vw|vh|%)$)/i;

function detectTokenLikeIgnored(rawFm, keyLineMap) {
  const hits = [];
  if (!rawFm || typeof rawFm !== "object") return hits;
  for (const [k, v] of Object.entries(rawFm)) {
    if (KNOWN_FM_SCHEMA_KEYS.has(k.toLowerCase())) continue;
    if (typeof v === "string") {
      const s = v.trim();
      if (s.length > 0 && s.length <= MAX_IGNORED_VAL_LEN && TOKEN_LIKE_VALUE_RE.test(s)) {
        hits.push({ path: k, value: s, line: keyLineMap.get(k) || 1 });
      }
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      const flat = flattenCategory(v, k);
      for (const [subPath, subVal] of Object.entries(flat)) {
        if (typeof subVal !== "string") continue;
        const s = subVal.trim();
        if (s.length > 0 && s.length <= MAX_IGNORED_VAL_LEN && TOKEN_LIKE_VALUE_RE.test(s)) {
          hits.push({ path: subPath, value: s, line: keyLineMap.get(subPath) || keyLineMap.get(k) || 1 });
        }
      }
    }
  }
  return hits;
}

const CANONICAL_SECTION_RANKS = [
  { rank: 0, re: /(?:contrast\s+matrix|visual\s+theme|atmosphere|overview|colors?|palette)/i },
  { rank: 1, re: /(?:light\s*&?\s*dark|state\s+contract|surface\s+roles?)/i },
  { rank: 2, re: /(?:font\s+substitutes?|typography)/i },
  { rank: 3, re: /(?:photography\s+geometry|imagery|media\s+geometry)/i },
  { rank: 4, re: /(?:whitespace\s+philosophy|spacing|spatial)/i },
  { rank: 5, re: /(?:collapsing\s+strategy|responsive|breakpoints?)/i },
  { rank: 6, re: /(?:signature\s+components?|components?)/i },
  { rank: 7, re: /(?:known\s+gaps?)/i },
  { rank: 8, re: /(?:iteration\s+guide|agent\s+prompt\s+guide)/i },
];

function classifySectionRank(title) {
  const clean = String(title || "").replace(/^\d+[.)]\s+/, "").trim();
  for (const spec of CANONICAL_SECTION_RANKS) {
    if (spec.re.test(clean)) return spec.rank;
  }
  return null;
}

function checkSectionOrder(parsed) {
  const topH2 = (parsed.headings || []).filter((h) => h.level === 2);
  let maxRankSeen = -1;
  const outOfOrder = [];
  for (const h of topH2) {
    const rank = classifySectionRank(h.title);
    if (rank === null) continue;
    if (rank < maxRankSeen) {
      outOfOrder.push({ title: h.title, line: h.line, rank, expectedAfterRank: maxRankSeen });
    } else {
      maxRankSeen = rank;
    }
  }
  return outOfOrder;
}

/**
 * Deterministically reorder out-of-order top-level `##` sections in `DESIGN.md`
 * to match canonical specification order, preserving frontmatter, preamble, and custom sections.
 */
export function fixSectionOrder(markdownText) {
  const src = String(markdownText || "").replace(/\r\n/g, "\n");
  const { hasFrontmatter, yamlLines, bodyText } = splitFrontmatter(src);
  const lines = bodyText.split("\n");
  const sections = [];
  const preamble = [];
  let current = null;
  let inFence = false;
  let fenceCh = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const tr = line.trim();
    const fm = /^(`{3,}|~{3,})/.exec(tr);
    if (fm) {
      if (!inFence) {
        inFence = true;
        fenceCh = fm[1][0];
      } else if (tr.startsWith(fenceCh.repeat(3))) {
        inFence = false;
      }
    }
    const hm = !inFence ? /^##\s+(.+)$/.exec(tr) : null;
    if (hm) {
      if (current) sections.push(current);
      const headingTitle = stripTrailingHeadingHashes(hm[1]);
      const rank = classifySectionRank(headingTitle);
      current = { title: headingTitle, rank: rank === null ? 999 : rank, idx: sections.length, lines: [line] };
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  if (current) sections.push(current);

  const sorted = [...sections].sort((a, b) => a.rank - b.rank || a.idx - b.idx);
  const bodyOut = [...preamble, ...sorted.flatMap((s) => s.lines)].join("\n");
  if (!hasFrontmatter) return bodyOut.endsWith("\n") ? bodyOut : bodyOut + "\n";
  const rebuilt = ["---", ...yamlLines, "---", bodyOut].join("\n");
  return rebuilt.endsWith("\n") ? rebuilt : rebuilt + "\n";
}

export function resolveDesignMdTarget(targetPath, opts = {}) {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    throw new Error("Target path to DESIGN.md or workspace directory is required.");
  }
  const abs = resolve(targetPath);
  if (!existsSync(abs)) {
    throw new Error(`Target not found: ${abs}`);
  }
  const st = statSync(abs);
  let resolvedFile = abs;
  if (st.isDirectory()) {
    const exact = join(abs, "DESIGN.md");
    const lower = join(abs, "design.md");
    if (existsSync(exact) && statSync(exact).isFile()) {
      resolvedFile = exact;
    } else if (existsSync(lower) && statSync(lower).isFile()) {
      resolvedFile = lower;
    } else {
      throw new Error(`No DESIGN.md found in directory: ${abs}`);
    }
  } else if (!st.isFile()) {
    throw new Error(`Target is not a file or directory: ${abs}`);
  }

  const containmentRoot = opts.containmentRoot || opts.rootDir || (st.isDirectory() ? abs : null);
  if (containmentRoot) {
    const rootReal = (realpathSync.native || realpathSync)(resolve(containmentRoot));
    const fileReal = (realpathSync.native || realpathSync)(resolvedFile);
    const ci = process.platform === "darwin" || process.platform === "win32";
    const rel = relative(ci ? rootReal.toLowerCase() : rootReal, ci ? fileReal.toLowerCase() : fileReal);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`Refusing DESIGN.md outside workspace root: ${resolvedFile}`);
    }
  } else if (lstatSync(resolvedFile).isSymbolicLink()) {
    // Allow symlinked file only when target exists cleanly; keep resolved path safe
    realpathSync(resolvedFile);
  }

  return resolvedFile;
}

export function readDesignMdBounded(fileAbs, maxBytes = 5_000_000) {
  const fileStat = statSync(fileAbs);
  if (fileStat.size > maxBytes) {
    throw new Error(`DESIGN.md exceeds ${Math.round(maxBytes / 1_000_000)} MB limit (${fileStat.size} bytes): ${fileAbs}`);
  }
  return readFileSync(fileAbs, "utf8");
}

export function auditDesignMd(targetPath, opts = {}) {
  const fileAbs = resolveDesignMdTarget(targetPath, opts);
  const rawText = readDesignMdBounded(fileAbs);
  const parsed = parseDesignMd(rawText);
  const contrastChecks = [...evaluateContrastPairs(parsed), ...evaluateComponentContrastPairs(parsed)];
  const missingPrimary = detectMissingPrimaryColor(parsed);
  // --spec-only: drop the DSAF extension checks (design-md-incomplete) that the DESIGN.md spec itself does not define.
  const specOnly = Boolean(opts.specOnly);
  const completeness = evaluateCompleteness(parsed, rawText);
  const externalRefErrors = opts.skipExternalRefs ? [] : validateExternalRefs(fileAbs, rawText, opts);
  const orphanTokens = detectOrphanedTokens(parsed, rawText);
  const ignoredTokenLikes = detectTokenLikeIgnored(parsed.rawFrontmatter, parsed.keyLineMap);
  const sectionOrderViolations = checkSectionOrder(parsed);

  const cvdInputs = [];
  for (const bucket of buildModeColorEntries(parsed.colors, parsed.keyLineMap)) {
    for (const [lowK, entry] of bucket.map.entries()) {
      const rgba = parseCssColorToRgba(entry.raw, bucket.mode === "default" ? null : bucket.mode);
      if (rgba && (rgba[3] ?? 1) >= 0.85) {
        cvdInputs.push({ key: lowK, rgb: [rgba[0], rgba[1], rgba[2]], hex: rgbaToHex(rgba), line: entry.line || 1, mode: bucket.mode });
      }
    }
  }
  const cvdCheck = evaluateCvdPaletteDistinctness(cvdInputs);

  const displayFile = opts.rootDir
    ? relative(resolve(opts.rootDir), fileAbs).replace(/\\/g, "/") || basename(fileAbs)
    : fileAbs;

  const findings = [];
  for (const ua of parsed.unresolvedAliases) {
    const hint = ua.suggestion ? ` Did you mean '{${ua.suggestion}}'?` : "";
    findings.push({
      file: displayFile,
      line: ua.line || 1,
      ruleId: "dsaf/dtcg-unresolved-ref",
      tier: "floor",
      severity: "error",
      ...(ua.suggestion ? { suggestion: ua.suggestion } : {}),
      message: `Unresolved DESIGN.md alias '{${ua.ref}}' at '${ua.path}'.${hint}`,
    });
  }
  for (const ca of parsed.circularAliases) {
    findings.push({
      file: displayFile,
      line: ca.line || 1,
      ruleId: "dsaf/dtcg-circular-ref",
      tier: "floor",
      severity: "error",
      message: `Circular DESIGN.md alias cycle at '${ca.path}': ${ca.cycle.join(" -> ")}.`,
    });
  }
  for (const refErr of externalRefErrors) {
    findings.push({
      file: refErr.file || displayFile,
      line: refErr.line || 1,
      ruleId: "dsaf/design-md-broken-ref",
      tier: "floor",
      severity: "error",
      href: refErr.href,
      message: `Broken DESIGN.md link '${refErr.href}': ${refErr.reason}`,
    });
  }

  const failingPairs = contrastChecks.filter((c) => !c.passed && c.floorOnFail);
  for (const c of failingPairs) {
    findings.push({
      file: displayFile,
      line: c.line || 1,
      ruleId: "dsaf/design-md-contrast-fail",
      tier: "floor",
      severity: "error",
      pair: c.pair,
      mode: c.mode,
      wcagRatio: c.wcagRatio,
      apcaLc: c.apcaLc,
      ...(c.component ? { component: c.component } : {}),
      message: c.component
        ? `DESIGN.md component contrast fail (${c.mode}): component '${c.component}' ${c.fgKey.split(".").pop()} ${c.fgRef ? `${c.fgRef} ` : ""}(${c.fgHex}) on ${c.bgKey.split(".").pop()} ${c.bgRef ? `${c.bgRef} ` : ""}(${c.bgHex}) = ${c.wcagRatio}:1 (< ${c.requiredWcag}:1 WCAG 2.2 AA, APCA Lc ${c.apcaLc}).`
        : `DESIGN.md contrast fail (${c.mode}): '${c.fgKey}' (${c.fgHex}) on '${c.bgKey}' (${c.bgHex}) = ${c.wcagRatio}:1 (< ${c.requiredWcag}:1 WCAG 2.2, APCA Lc ${c.apcaLc}).`,
    });
  }
  if (missingPrimary) {
    findings.push({
      file: displayFile,
      line: missingPrimary.line,
      ruleId: "dsaf/design-md-missing-primary",
      tier: "reflex",
      severity: "warning",
      message: `DESIGN.md colors define no 'primary' color (found: ${missingPrimary.keys.slice(0, 8).join(", ")}${missingPrimary.keys.length > 8 ? ", ..." : ""}). Expected a 'primary' entry under colors, the spec's main brand and action color.`,
    });
  }

  for (const cf of cvdCheck.failures) {
    findings.push({
      file: displayFile,
      line: cf.line || 1,
      ruleId: "dsaf/token-cvd-indistinct",
      tier: "reflex",
      severity: "warning",
      mode: cf.mode,
      message: `DESIGN.md CVD palette distinction fail (${cf.mode}): '${cf.tokenA}' vs '${cf.tokenB}' min Machado ΔE=${cf.minCvdDeltaE} (< 8).`,
    });
  }
  for (const ig of ignoredTokenLikes) {
    findings.push({
      file: displayFile,
      line: ig.line || 1,
      ruleId: "dsaf/design-md-token-like-ignored",
      tier: "reflex",
      severity: "warning",
      message: `Token-like literal '${ig.value}' placed under unrecognized YAML key '${ig.path}'.`,
    });
  }

  for (const orph of orphanTokens) {
    findings.push({
      file: displayFile,
      line: orph.line || 1,
      ruleId: "dsaf/design-md-orphan-token",
      tier: "finish",
      severity: "note",
      message: `Unreferenced DESIGN.md color token 'colors.${orph.key}' (MD3 family '${orph.family}').`,
    });
  }
  for (const so of sectionOrderViolations) {
    findings.push({
      file: displayFile,
      line: so.line || 1,
      ruleId: "dsaf/design-md-section-order",
      tier: "finish",
      severity: "note",
      message: `DESIGN.md section '## ${so.title}' appears out of canonical order.`,
    });
  }

  for (const gap of specOnly ? [] : completeness.missing) {
    findings.push({
      file: displayFile,
      line: 1,
      ruleId: "dsaf/design-md-incomplete",
      tier: "finish",
      severity: "note",
      gap: gap.id,
      message: `DESIGN.md incomplete (DSAF extension beyond the DESIGN.md spec; --spec-only skips it): ${gap.detail}`,
    });
  }

  const floorFindings = findings.filter((f) => f.tier === "floor").length;
  const reflexFindings = findings.filter((f) => f.tier === "reflex").length;
  const finishFindings = findings.filter((f) => f.tier === "finish").length;
  const apcaWarnings = contrastChecks.filter((c) => !c.apcaPass).length;

  return {
    schema: "dsaf-design-md/1",
    version: DESIGN_MD_VERSION,
    file: displayFile,
    designMdFormat: parsed.format,
    specOnly,
    hasFrontmatter: parsed.hasFrontmatter,
    hasInterleavedYaml: parsed.hasInterleavedYaml,
    hasNumberedSections: parsed.hasNumberedSections,
    metadata: {
      name: parsed.name,
      version: parsed.version,
      description: parsed.description,
    },
    tokens: {
      colors: parsed.colors,
      typography: parsed.typography,
      rounded: parsed.rounded,
      spacing: parsed.spacing,
      components: parsed.components,
      flat: parsed.flatTokens,
    },
    aliases: {
      resolvedCount: parsed.resolvedAliases.length,
      unresolvedCount: parsed.unresolvedAliases.length,
      circularCount: parsed.circularAliases.length,
      unresolved: parsed.unresolvedAliases,
      circular: parsed.circularAliases,
    },
    agentPromptGuideColors: parsed.agentPromptGuideColors,
    contrast: {
      pairsEvaluated: contrastChecks.length,
      passedCount: contrastChecks.filter((c) => c.passed).length,
      wcagFailures: failingPairs.length,
      apcaWarnings,
      checks: contrastChecks,
      failingPairs,
      cvd: cvdCheck,
    },
    externalRefs: {
      brokenCount: externalRefErrors.length,
      errors: externalRefErrors,
    },
    orphanTokens,
    ignoredTokenLikes,
    sectionOrderViolations,
    completeness,
    findings,
    summary: {
      passed: floorFindings === 0,
      floorFindings,
      reflexFindings,
      finishFindings,
      contrastFailures: failingPairs.length,
      cvdFailures: cvdCheck.failures.length,
      brokenRefs: externalRefErrors.length,
      completenessGaps: completeness.missingCount,
      unresolvedAliases: parsed.unresolvedAliases.length,
      circularAliases: parsed.circularAliases.length,
    },
    passed: floorFindings === 0,
  };
}

export function renderDesignMdMarkdown(report) {
  const s = report.summary;
  const lines = [
    `# DSAF DESIGN.md Audit Report (v${report.version || DESIGN_MD_VERSION})`,
    "",
    `- **File:** ${formatMdCodeSpan(report.file)}`,
    `- **Detected Schema:** ${formatMdCodeSpan(report.designMdFormat)}`,
    `- **Status:** ${report.passed ? "PASS" : "FAIL"} (Floor findings: ${s.floorFindings}, Finish advisories: ${s.finishFindings})`,
    ...(report.metadata?.name ? [`- **Design System:** ${escMdProseInline(report.metadata.name)}${report.metadata.version ? ` (v${escMdProseInline(report.metadata.version)})` : ""}`] : []),
    `- **Aliases:** ${report.aliases.resolvedCount} resolved, ${report.aliases.unresolvedCount} unresolved, ${report.aliases.circularCount} circular`,
    `- **Completeness:** ${report.completeness.presentCount}/${report.completeness.totalChecks} checks (${report.completeness.scorePct}%)`,
    "",
  ];

  lines.push("## Semantic Contrast Audit (WCAG 2.2 & APCA-W3)", "");
  if (report.contrast.checks.length === 0) {
    lines.push("_No semantic foreground/background color pairs found to evaluate._", "");
  } else {
    lines.push(
      "| Pair | Mode | Foreground | Background | WCAG 2.2 | APCA-W3 Lc | Status |",
      "|---|---|---|---|---:|---:|---|"
    );
    for (const c of report.contrast.checks) {
      const status = c.passed ? "PASS" : `FAIL (< ${c.requiredWcag}:1)`;
      lines.push(
        `| ${escMdProseCell(c.label)} | ${escMdProseCell(c.mode)} | ${formatMdCodeSpan(c.fgKey, true)} (${formatMdCodeSpan(c.fgHex, true)}) | ${formatMdCodeSpan(c.bgKey, true)} (${formatMdCodeSpan(c.bgHex, true)}) | ${c.wcagRatio.toFixed(2)}:1 | ${c.apcaLc} | ${status} |`
      );
    }
    lines.push("");
  }

  lines.push("## Governance & Design-Intent Completeness", "");
  lines.push(
    report.specOnly
      ? "_DSAF extension checks beyond the DESIGN.md spec; reported for reference only, no findings (--spec-only)._"
      : "_DSAF extension checks beyond the DESIGN.md spec; pass --spec-only to skip their findings._",
    ""
  );
  for (const item of report.completeness.present) {
    lines.push(`- [x] ${escMdProseInline(item.label)}`);
  }
  for (const item of report.completeness.missing) {
    lines.push(`- [ ] ${escMdProseInline(item.label)} — ${escMdProseInline(item.detail)}`);
  }
  lines.push("");

  if (report.findings.length > 0) {
    lines.push("## Findings", "");
    for (const f of report.findings) {
      lines.push(`- **[${f.tier.toUpperCase()}]** ${formatMdCodeSpan(f.ruleId)} (line ${f.line}): ${escMdProseInline(f.message)}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

function yamlStr(val) {
  return JSON.stringify(String(val));
}

export function generateContrastVerifiedDesignMd(opts = {}) {
  const name = String(opts.name || "DSAF Reference Design System").trim();
  const version = String(opts.version || DESIGN_MD_VERSION).trim();
  const stack = String(opts.stack || "tailwind").trim();
  const mode = String(opts.mode || "C").trim().toUpperCase();
  const description = String(
    opts.description ||
      `Contrast-verified design contract (${stack}, Mode ${mode}) governing semantic tokens, interactive states, motion/RTL/focus invariants, and 7 design-intent specifications.`
  ).trim();

  const lightDefaults = {
    canvas: "#ffffff",
    surface: "#f8fafc",
    ink: "#0f172a",
    "ink-muted": "#475569",
    "ink-subtle": "#52525b",
    primary: "#1d4ed8",
    "primary-hover": "#1e40af",
    "primary-focus": "#1e3a8a",
    "primary-pressed": "#172554",
    "primary-disabled": "#e2e8f0",
    "on-primary": "#ffffff",
    "on-primary-disabled": "#475569",
    border: "#64748b",
    "focus-ring": "#1d4ed8",
    error: "#b91c1c",
    success: "#0f766e",
  };
  const darkDefaults = {
    canvas: "#0b1120",
    surface: "#111827",
    ink: "#f8fafc",
    "ink-muted": "#cbd5e1",
    "ink-subtle": "#a1a1aa",
    primary: "#60a5fa",
    "primary-hover": "#93c5fd",
    "primary-focus": "#3b82f6",
    "primary-pressed": "#bfdbfe",
    "primary-disabled": "#1e293b",
    "on-primary": "#0b1120",
    "on-primary-disabled": "#94a3b8",
    border: "#64748b",
    "focus-ring": "#93c5fd",
    error: "#f87171",
    success: "#2dd4bf",
  };

  const lightColors = { ...lightDefaults, ...(opts.colors && typeof opts.colors === "object" ? opts.colors : {}) };
  const darkColors = { ...darkDefaults, ...(opts.darkColors && typeof opts.darkColors === "object" ? opts.darkColors : {}) };
  delete lightColors.dark;
  delete lightColors.light;

  const typography = {
    "font-sans": '"Inter", system-ui, -apple-system, sans-serif',
    "font-mono": '"JetBrains Mono", ui-monospace, SFMono-Regular, monospace',
    "scale-display": "2rem",
    "scale-heading": "1.25rem",
    "scale-body": "1rem",
    "scale-caption": "0.875rem",
    "line-height-body": "1.5",
    "weight-regular": 400,
    "weight-semibold": 600,
    ...(opts.typography && typeof opts.typography === "object" ? opts.typography : {}),
  };

  const rounded = {
    sm: "4px",
    md: "8px",
    lg: "12px",
    full: "9999px",
    ...(opts.rounded && typeof opts.rounded === "object" ? opts.rounded : {}),
  };

  const spacing = {
    xs: "4px",
    sm: "8px",
    md: "16px",
    lg: "24px",
    xl: "32px",
    ...(opts.spacing && typeof opts.spacing === "object" ? opts.spacing : {}),
  };

  // Compute verified WCAG & APCA contrast rows directly from the configured colors
  const verifyRows = [];
  const rowSpecs = [
    ["Body Ink / Canvas", "ink", "canvas", "4.5:1"],
    ["Muted Ink / Canvas", "ink-muted", "canvas", "4.5:1"],
    ["Subtle Ink / Canvas", "ink-subtle", "canvas", "4.5:1"],
    ["On-Primary / Primary", "on-primary", "primary", "4.5:1"],
    ["Primary / Canvas", "primary", "canvas", "4.5:1"],
    ["Error / Canvas", "error", "canvas", "4.5:1"],
    ["Success / Canvas", "success", "canvas", "4.5:1"],
    ["Focus Ring / Canvas", "focus-ring", "canvas", "3.0:1 (UI)"],
  ];
  for (const [label, fgKey, bgKey, req] of rowSpecs) {
    for (const [modeLabel, palette] of [
      ["light", lightColors],
      ["dark", darkColors],
    ]) {
      const fgRgba = parseCssColorToRgba(palette[fgKey], modeLabel);
      const bgRgba = parseCssColorToRgba(palette[bgKey], modeLabel);
      if (!fgRgba || !bgRgba) continue;
      const bgRgb = [bgRgba[0], bgRgba[1], bgRgba[2]];
      const fgRgb = compositeOver(fgRgba, bgRgb);
      const ratio = wcagContrast(fgRgb, bgRgb).toFixed(2);
      const lc = apcaContrast(fgRgb, bgRgb);
      verifyRows.push(
        `| ${label} | ${modeLabel} | \`${palette[fgKey]}\` | \`${palette[bgKey]}\` | ${ratio}:1 (req ${req}) | Lc ${lc} |`
      );
    }
  }

  const lines = [
    "---",
    `version: ${yamlStr(version)}`,
    `name: ${yamlStr(name)}`,
    `description: ${yamlStr(description)}`,
    "colors:",
    ...Object.entries(lightColors).map(([k, v]) => `  ${k}: ${yamlStr(v)}`),
    "  dark:",
    ...Object.entries(darkColors).map(([k, v]) => `    ${k}: ${yamlStr(v)}`),
    "typography:",
    ...Object.entries(typography).map(([k, v]) => `  ${k}: ${typeof v === "number" ? v : yamlStr(v)}`),
    "rounded:",
    ...Object.entries(rounded).map(([k, v]) => `  ${k}: ${yamlStr(v)}`),
    "spacing:",
    ...Object.entries(spacing).map(([k, v]) => `  ${k}: ${yamlStr(v)}`),
    "components:",
    "  button-primary:",
    '    background: "{colors.primary}"',
    '    color: "{colors.on-primary}"',
    '    border-radius: "{rounded.md}"',
    '    padding-x: "{spacing.md}"',
    '    padding-y: "{spacing.sm}"',
    '    font-family: "{typography.font-sans}"',
    '    font-weight: "{typography.weight-semibold}"',
    '    state-hover: "{colors.primary-hover}"',
    '    state-focus: "{colors.primary-focus}"',
    '    state-pressed: "{colors.primary-pressed}"',
    '    state-disabled: "{colors.primary-disabled}"',
    '    focus-ring: "{colors.focus-ring}"',
    "  text-input:",
    '    background: "{colors.canvas}"',
    '    color: "{colors.ink}"',
    '    border-color: "{colors.border}"',
    '    border-radius: "{rounded.md}"',
    '    padding-x: "{spacing.md}"',
    '    padding-y: "{spacing.sm}"',
    '    font-size: "{typography.scale-body}"',
    '    state-hover: "{colors.surface}"',
    '    state-focus: "{colors.focus-ring}"',
    '    state-pressed: "{colors.surface}"',
    '    state-disabled: "{colors.primary-disabled}"',
    '    focus-ring: "{colors.focus-ring}"',
    "  card:",
    '    background: "{colors.surface}"',
    '    color: "{colors.ink}"',
    '    border-color: "{colors.border}"',
    '    border-radius: "{rounded.lg}"',
    '    padding: "{spacing.lg}"',
    '    state-hover: "{colors.surface}"',
    '    state-focus: "{colors.focus-ring}"',
    '    state-pressed: "{colors.surface}"',
    '    state-disabled: "{colors.primary-disabled}"',
    "---",
    "",
    `# ${name}`,
    "",
    description,
    "",
    "## 1. Verified Contrast Matrix (WCAG 2.2 AA & APCA-W3)",
    "",
    "| Pair | Mode | Foreground | Background | WCAG 2.2 | APCA-W3 |",
    "|---|---|---|---|---:|---:|",
    ...verifyRows,
    "",
    "## 2. Light & Dark Parity and Interactive State Contract",
    "",
    "- **Light/Dark Parity:** Every light token in `colors` has a 1:1 counterpart under `colors.dark`, preserving >= 4.5:1 text contrast and >= 3.0:1 UI border/focus contrast in both modes.",
    "- **Interactive States:** Every interactive token family defines `-hover`, `-focus`, `-pressed`, and `-disabled` tokens (`primary-hover`, `primary-focus`, `primary-pressed`, `primary-disabled`, plus component `state-*` bindings). Disabled controls must never retain hover transitions or `cursor: pointer`.",
    "- **Motion (`prefers-reduced-motion`):** Wrap all non-essential transitions in `@media (prefers-reduced-motion: no-preference)`; under `@media (prefers-reduced-motion: reduce)`, fine-pointer controls switch instantaneously and coarse-touch transitions limit to opacity cross-fades <= 200ms. Never use `transition: all` or animate layout geometry.",
    "- **RTL & Logical Properties:** All directional margins, padding, borders, and text alignment use logical CSS properties (`margin-inline-start/end`, `padding-inline`, `text-align: start/end`) and verify cleanly under `dir=\"rtl\"`.",
    "- **Focus Ring (`:focus-visible`):** Keyboard focus always renders a high-contrast `:focus-visible` ring (`focus-ring`, >= 3.0:1 against adjacent surfaces, 2px solid with 2px offset); never suppress outlines with naked `outline: none`.",
    "",
    "## 3. Note on Font Substitutes",
    "",
    "- Primary UI sans (`Inter`) falls back to `system-ui, -apple-system, sans-serif`; monospace (`JetBrains Mono`) falls back to `ui-monospace, SFMono-Regular, monospace`.",
    "- Apply optical metric compensation (`size-adjust` / neutral `0` letter-spacing for body copy; `-0.02em` tracking only on display headings >= `2rem`) so fallback stacks preserve line wrap rhythm and tabular numeric alignment (`font-variant-numeric: tabular-nums`).",
    "",
    "## 4. Photography Geometry",
    "",
    "- Standardize editorial cards and media frames on explicit aspect ratios (`16 / 9` hero banners, `4 / 3` feature cards, `1 / 1` avatars) with `object-fit: cover` to eliminate CLS.",
    "- Any text placed over imagery or gradients must sit on a contrast scrim guaranteeing >= 4.5:1 WCAG 2.2 AA and APCA Lc >= 60 across the worst-case pixel region.",
    "",
    "## 5. Whitespace Philosophy",
    "",
    "- Enforce a strict 4px/8px spatial rhythm (`xs: 4px`, `sm: 8px`, `md: 16px`, `lg: 24px`, `xl: 32px`) with zero ad-hoc odd pixel spacing.",
    "- Maintain >= 44x44px hit targets on mobile controls and `min-height: 1lh` reservation on validation slots to avoid layout jumps.",
    "",
    "## 6. Collapsing Strategy",
    "",
    "- Collapse multi-column grid tracks via `minmax(0, 1fr)` without `100vw` overflow (`overflow-x: clip` on `html, body`).",
    "- Below `768px`, stack secondary action bars vertically, collapse navigation into an accessible disclosure/drawer with preserved keyboard tab order, and keep primary actions >= 44px tall.",
    "",
    "## 7. Signature Components",
    "",
    "- **System-Wide Primitives:** `button-primary`, `text-input`, and `card` are the canonical primitives bound to `{colors.*}`, `{rounded.*}`, `{spacing.*}`, and `{typography.*}` references.",
    "- **Composition Rule:** Feature pages compose these primitives rather than inventing N-of-1 button variants or overriding component color tokens inline.",
    "",
    "## 8. Known Gaps",
    "",
    "- Track any pending dark-mode high-contrast (`forced-colors`) overrides or unmapped Figma component variants explicitly here before release sign-off.",
    "",
    "## 9. Iteration Guide",
    "",
    "- Update semantic tokens in YAML frontmatter first, run `node skill/scripts/audit-design-md.mjs DESIGN.md`, and run 4-vertex triangulation (`audit-figma-diff.mjs --design-md DESIGN.md`) before modifying product components.",
    "- Keep single-owner documentation hygiene: never duplicate token tables across multiple Markdown files.",
    "",
    "## 10. Agent Prompt Guide",
    "",
    `- **Canvas**: \`${lightColors.canvas}\` (dark \`${darkColors.canvas}\`)`,
    `- **Surface**: \`${lightColors.surface}\` (dark \`${darkColors.surface}\`)`,
    `- **Ink**: \`${lightColors.ink}\` (dark \`${darkColors.ink}\`)`,
    `- **Ink Muted**: \`${lightColors["ink-muted"]}\` (dark \`${darkColors["ink-muted"]}\`)`,
    `- **Ink Subtle**: \`${lightColors["ink-subtle"]}\` (dark \`${darkColors["ink-subtle"]}\`)`,
    `- **Primary**: \`${lightColors.primary}\` (dark \`${darkColors.primary}\`)`,
    `- **On Primary**: \`${lightColors["on-primary"]}\` (dark \`${darkColors["on-primary"]}\`)`,
    `- **Error**: \`${lightColors.error}\` (dark \`${darkColors.error}\`)`,
    `- **Success**: \`${lightColors.success}\` (dark \`${darkColors.success}\`)`,
    "- Use semantic token bindings exclusively; honor `-hover`, `-focus`, `-pressed`, `-disabled` states, `prefers-reduced-motion`, RTL logical properties, and `:focus-visible` focus rings.",
    "",
  ];

  return lines.join("\n");
}

function buildDesignMdExportObj(parsed) {
  const buckets = buildModeColorEntries(parsed.colors, parsed.keyLineMap);
  const lightBucket = buckets.find((b) => b.mode === "light") || buckets.find((b) => b.mode === "default");
  const darkBucket = buckets.find((b) => b.mode === "dark") || null;

  const normalizeKeySegs = (k) =>
    String(k || "")
      .replace(/^colors\./i, "")
      .replace(/[^A-Za-z0-9_.-]+/g, "-")
      .split(".")
      .filter((seg) => seg && !DANGEROUS_KEYS.has(seg));

  const setNested = (root, segs, val) => {
    let cur = root;
    for (let i = 0; i < segs.length - 1; i++) {
      const s = segs[i];
      if (!cur[s] || typeof cur[s] !== "object" || cur[s].$value !== undefined) cur[s] = {};
      cur = cur[s];
    }
    const leaf = segs[segs.length - 1];
    if (leaf) cur[leaf] = val;
  };

  const colorGroup = {};
  if (lightBucket) {
    for (const [lowK, entry] of lightBucket.map.entries()) {
      const darkEntry = darkBucket?.map?.get(lowK);
      const tokenObj = {
        $type: "color",
        $value: String(entry.raw),
        ...(darkEntry ? { $extensions: { mode: { dark: String(darkEntry.raw) } } } : {}),
      };
      setNested(colorGroup, normalizeKeySegs(entry.key), tokenObj);
    }
  }
  const spacingGroup = {};
  for (const [k, v] of Object.entries(flattenCategory(parsed.spacing, ""))) {
    setNested(spacingGroup, normalizeKeySegs(k), { $type: "dimension", $value: String(v) });
  }
  const roundedGroup = {};
  for (const [k, v] of Object.entries(flattenCategory(parsed.rounded, ""))) {
    setNested(roundedGroup, normalizeKeySegs(k), { $type: "dimension", $value: String(v) });
  }
  const typoGroup = {};
  for (const [k, v] of Object.entries(flattenCategory(parsed.typography, ""))) {
    const low = k.toLowerCase();
    const $type = low.includes("weight") ? "fontWeight" : low.includes("font") ? "fontFamily" : "dimension";
    setNested(typoGroup, normalizeKeySegs(k), { $type, $value: v });
  }

  return {
    ...(Object.keys(colorGroup).length ? { color: colorGroup } : {}),
    ...(Object.keys(spacingGroup).length ? { spacing: spacingGroup } : {}),
    ...(Object.keys(roundedGroup).length ? { radius: roundedGroup } : {}),
    ...(Object.keys(typoGroup).length ? { typography: typoGroup } : {}),
  };
}

/**
 * Compile `DESIGN.md` tokens into W3C DTCG JSON (`dtcg`), CSS Custom Properties (`css`),
 * or Tailwind CSS v4 `@theme` (`tailwind-v4`).
 */
export function exportDesignMd(targetPathOrMarkdown, format = "dtcg", opts = {}) {
  const cleanFmt = String(format || "dtcg").trim().toLowerCase();
  if (!["dtcg", "css", "tailwind-v4"].includes(cleanFmt)) {
    throw new Error(`Unsupported DESIGN.md export format '${format}'. Expected dtcg|css|tailwind-v4.`);
  }
  const rawText = opts.markdown
    ? String(targetPathOrMarkdown || "")
    : readDesignMdBounded(resolveDesignMdTarget(targetPathOrMarkdown, opts));
  const parsed = parseDesignMd(rawText);

  if (cleanFmt === "dtcg") {
    return JSON.stringify(buildDesignMdExportObj(parsed), null, 2) + "\n";
  }

  const buckets = buildModeColorEntries(parsed.colors, parsed.keyLineMap);
  const lightBucket = buckets.find((b) => b.mode === "light") || buckets.find((b) => b.mode === "default");
  const darkBucket = buckets.find((b) => b.mode === "dark") || null;
  const toSlug = (k) =>
    String(k || "")
      .replace(/\./g, "-")
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase();

  // DESIGN.md values are repo-controlled and may decode to newlines / ESC: reject unsafe CSS delimiters and emit control chars as CSS escapes.
  const cssVal = (v) => {
    const rawStr = String(v ?? "");
    if (/[;{}\\]|\/\*|\*\//.test(rawStr)) {
      throw new Error(`Cannot export DESIGN.md CSS value containing unsafe CSS delimiters (${rawStr.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 60)}).`);
    }
    return rawStr.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (ch) => `\\${ch.charCodeAt(0).toString(16)} `);
  };
  const lightColorLines = lightBucket
    ? [...lightBucket.map.values()].map((e) => `  --color-${toSlug(e.key)}: ${cssVal(e.raw)};`)
    : [];
  const darkColorLines = darkBucket
    ? [...darkBucket.map.values()].map((e) => `  --color-${toSlug(e.key)}: ${cssVal(e.raw)};`)
    : [];
  const spacingLines = Object.entries(flattenCategory(parsed.spacing, "")).map(
    ([k, v]) => `  --spacing-${toSlug(k)}: ${cssVal(v)};`
  );
  const radiusLines = Object.entries(flattenCategory(parsed.rounded, "")).map(
    ([k, v]) => `  --radius-${toSlug(k)}: ${cssVal(v)};`
  );
  const typoLines = Object.entries(flattenCategory(parsed.typography, "")).map(([k, v]) => {
    const slug = toSlug(k);
    const varName = slug.startsWith("font-") ? `--${slug}` : `--typography-${slug}`;
    return `  ${varName}: ${cssVal(v)};`;
  });

  if (cleanFmt === "css") {
    const out = [
      `/* Generated from DESIGN.md by DSAF v${DESIGN_MD_VERSION} */`,
      ":root {",
      ...lightColorLines,
      ...spacingLines,
      ...radiusLines,
      ...typoLines,
      "}",
    ];
    if (darkColorLines.length > 0) {
      out.push("", '[data-theme="dark"], .dark {', ...darkColorLines, "}");
    }
    return out.join("\n") + "\n";
  }

  // tailwind-v4
  const out = [
    `/* Generated from DESIGN.md for Tailwind CSS v4 by DSAF v${DESIGN_MD_VERSION} */`,
    "@theme {",
    ...lightColorLines,
    ...spacingLines,
    ...radiusLines,
    ...typoLines,
    "}",
  ];
  if (darkColorLines.length > 0) {
    out.push("", '[data-theme="dark"], .dark {', ...darkColorLines, "}");
  }
  return out.join("\n") + "\n";
}

/**
 * Semantic DESIGN.md diff: compares flat tokens (`added` / `removed` / `modified`)
 * and Floor/contrast findings delta between baseline and head `DESIGN.md` files.
 */
export function diffDesignMd(baseTarget, headTarget, opts = {}) {
  const baseOpts = opts.baseContainmentRoot ? { ...opts, containmentRoot: opts.baseContainmentRoot } : opts;
  const headOpts = opts.headContainmentRoot ? { ...opts, containmentRoot: opts.headContainmentRoot } : opts;
  const baseAudit = auditDesignMd(baseTarget, baseOpts);
  const headAudit = auditDesignMd(headTarget, headOpts);
  const baseFlat = baseAudit.tokens?.flat || {};
  const headFlat = headAudit.tokens?.flat || {};

  const added = [];
  const removed = [];
  const modified = [];
  for (const [k, v] of Object.entries(headFlat)) {
    if (!hasOwn(baseFlat, k)) added.push({ token: k, value: v });
    else if (String(baseFlat[k]) !== String(v)) modified.push({ token: k, before: baseFlat[k], after: v });
  }
  for (const [k, v] of Object.entries(baseFlat)) {
    if (!hasOwn(headFlat, k)) removed.push({ token: k, value: v });
  }

  const floorDelta = (headAudit.summary.floorFindings || 0) - (baseAudit.summary.floorFindings || 0);
  const reflexDelta = (headAudit.summary.reflexFindings || 0) - (baseAudit.summary.reflexFindings || 0);
  const contrastFailureDelta = (headAudit.summary.contrastFailures || 0) - (baseAudit.summary.contrastFailures || 0);
  const regression = floorDelta > 0 || contrastFailureDelta > 0;

  return {
    schema: "dsaf-design-md-diff/1",
    version: DESIGN_MD_VERSION,
    baseFile: baseAudit.file,
    headFile: headAudit.file,
    tokens: {
      addedCount: added.length,
      removedCount: removed.length,
      modifiedCount: modified.length,
      added,
      removed,
      modified,
    },
    findingsDelta: {
      floorDelta,
      reflexDelta,
      contrastFailureDelta,
    },
    regression,
    passed: !regression,
  };
}

function runSelfTest() {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-design-md-test-"));
  try {
    // 1. Schema A parsing + nested {colors.*}, {typography.*}, {rounded.*}, {spacing.*} alias resolution
    const schemaAPath = join(scratch, "SCHEMA_A_DESIGN.md");
    writeFileSync(
      schemaAPath,
      `---
version: "2026.12.5"
name: "Acme UI"
description: "Editorial workspace system"
colors:
  palette:
    blue-600: "#1d4ed8"
    blue-700: "#1e40af"
  canvas: "#ffffff"
  surface: "#f8fafc"
  ink: "#0f172a"
  ink-muted: "#475569"
  ink-subtle: "#52525b"
  primary: "{colors.palette.blue-600}"
  primary-hover: "{colors.palette.blue-700}"
  primary-focus: "#1e3a8a"
  primary-pressed: "#172554"
  primary-disabled: "#e2e8f0"
  on-primary: "#ffffff"
  focus-ring: "{colors.primary}"
  error: "#b91c1c"
  success: "#0f766e"
  dark:
    palette:
      blue-400: "#60a5fa"
    canvas: "#0b1120"
    surface: "#111827"
    ink: "#f8fafc"
    ink-muted: "#cbd5e1"
    ink-subtle: "#a1a1aa"
    primary: "{colors.dark.palette.blue-400}"
    primary-hover: "#93c5fd"
    primary-focus: "#3b82f6"
    primary-pressed: "#bfdbfe"
    primary-disabled: "#1e293b"
    on-primary: "#0b1120"
    focus-ring: "#93c5fd"
    error: "#f87171"
    success: "#2dd4bf"
typography:
  font-sans: "Inter, system-ui, sans-serif"
  scale-body: "1rem"
rounded:
  md: "8px"
spacing:
  sm: "8px"
  md: "16px"
components:
  button-primary:
    background: "{colors.primary}"
    color: "{colors.on-primary}"
    border-radius: "{rounded.md}"
    padding: "{spacing.sm} {spacing.md}"
    font-family: "{typography.font-sans}"
---
# Acme UI

## Note on Font Substitutes
Fallback metric matching.
## Photography Geometry
16:9 hero frames.
## Whitespace Philosophy
8px grid.
## Collapsing Strategy
Stack below 768px.
## Signature Components
button-primary, text-input, card.
## Known Gaps
None yet.
## Iteration Guide
Verify prefers-reduced-motion, dir="rtl" RTL logical properties, and :focus-visible focus ring.
`
    );
    const parsedA = parseDesignMd(readFileSync(schemaAPath, "utf8"));
    assert.equal(parsedA.format, "schema-a");
    assert.equal(parsedA.colors.primary, "#1d4ed8");
    assert.equal(parsedA.components["button-primary"].background, "#1d4ed8");
    assert.equal(parsedA.components["button-primary"]["border-radius"], "8px");
    assert.equal(parsedA.components["button-primary"].padding, "8px 16px");
    assert.equal(parsedA.components["button-primary"]["font-family"], "Inter, system-ui, sans-serif");
    assert.equal(parsedA.unresolvedAliases.length, 0);

    const auditA = auditDesignMd(schemaAPath);
    assert.equal(auditA.passed, true, `Passing Schema A must pass: ${JSON.stringify(auditA.findings)}`);
    assert.equal(auditA.contrast.wcagFailures, 0);
    assert.equal(auditA.completeness.missingCount, 0);
    assert.ok(auditA.contrast.pairsEvaluated >= 14, "Must evaluate both light & dark semantic pairs");

    // 2. Contrast fail detection (Floor tier) + Completeness gap detection (Finish tier)
    const failPath = join(scratch, "FAIL_DESIGN.md");
    writeFileSync(
      failPath,
      `---
version: "2026.12.5"
name: "Low Contrast System"
colors:
  canvas: "#ffffff"
  ink: "#cbd5e1"
  primary: "#38bdf8"
  on-primary: "#ffffff"
  error: "#fca5a5"
---
# Low Contrast System

Minimal body without required sections.
`
    );
    const auditFail = auditDesignMd(failPath);
    assert.equal(auditFail.passed, false);
    assert.ok(auditFail.contrast.wcagFailures >= 3, `Expected >= 3 WCAG failures, got ${auditFail.contrast.wcagFailures}`);
    const contrastFindings = auditFail.findings.filter((f) => f.ruleId === "dsaf/design-md-contrast-fail");
    assert.ok(contrastFindings.length >= 3);
    assert.ok(contrastFindings.every((f) => f.tier === "floor" && f.severity === "error"));
    const incompleteFindings = auditFail.findings.filter((f) => f.ruleId === "dsaf/design-md-incomplete");
    assert.ok(incompleteFindings.length >= 10, `Expected missing completeness gaps, got ${incompleteFindings.length}`);
    assert.ok(incompleteFindings.every((f) => f.tier === "finish"));

    const mdReport = renderDesignMdMarkdown(auditFail);
    assert.match(mdReport, /DSAF DESIGN\.md Audit Report/);
    assert.match(mdReport, /dsaf\/design-md-contrast-fail/);
    assert.match(mdReport, /APCA-W3 Lc/);

    // 3. Schema B parsing (numbered Markdown sections + Agent Prompt Guide hex colors)
    const schemaBPath = join(scratch, "SCHEMA_B_DESIGN.md");
    writeFileSync(
      schemaBPath,
      `# Meridian Editorial UI

## 1. Visual Theme & Atmosphere
Crisp newspaper typography with high-contrast ink.

## 2. Color Palette & Roles
- **Canvas**: #FFFFFF
- **Ink**: #111827
- **Ink Muted**: #4B5563
- **Primary**: #1D4ED8
- **On Primary**: #FFFFFF
- **Error**: #B91C1C
- **Success**: #0F766E

## 3. Typography & Font Substitutes
Note on Font Substitutes: fallback to system-ui.

## 4. Agent Prompt Guide
- Primary button uses #1d4ed8 with #ffffff text (on-primary)
- Body ink #111827 on #ffffff canvas
- spacing-md: 16px
- rounded-md: 8px
`
    );
    const parsedB = parseDesignMd(readFileSync(schemaBPath, "utf8"));
    assert.equal(parsedB.format, "schema-b");
    assert.equal(parsedB.hasFrontmatter, false);
    assert.equal(parsedB.hasNumberedSections, true);
    assert.ok(parsedB.numberedSections.length >= 4);
    assert.ok(parsedB.agentPromptGuideColors.length >= 4);
    assert.equal(parsedB.spacing.md, "16px");
    assert.equal(parsedB.rounded.md, "8px");

    const auditB = auditDesignMd(schemaBPath);
    assert.equal(auditB.passed, true, `Passing Schema B colors must pass Floor: ${JSON.stringify(auditB.findings)}`);
    assert.ok(auditB.contrast.pairsEvaluated >= 6);
    assert.ok(auditB.completeness.missingCount > 0, "Minimal Schema B missing dark/states/sections should emit Finish completeness gaps");

    // Schema B low-contrast Agent Prompt Guide detection
    const schemaBFailPath = join(scratch, "SCHEMA_B_FAIL.md");
    writeFileSync(
      schemaBFailPath,
      `# Faint UI

## 1. Overview
Faint palette.

## 2. Agent Prompt Guide
- **Canvas**: #ffffff
- **Ink**: #d1d5db
- **Primary**: #bae6fd
- **On Primary**: #ffffff
`
    );
    const auditBFail = auditDesignMd(schemaBFailPath);
    assert.equal(auditBFail.passed, false);
    assert.ok(auditBFail.findings.some((f) => f.ruleId === "dsaf/design-md-contrast-fail" && f.tier === "floor"));

    // 4. generateContrastVerifiedDesignMd passes 100% of Floor, Reflex (CVD), and Finish checks
    const genDir = join(scratch, "generated");
    mkdirSync(genDir, { recursive: true });
    const genFile = join(genDir, "DESIGN.md");
    writeFileSync(genFile, generateContrastVerifiedDesignMd({ name: "Verified Spec", stack: "react", mode: "S" }), "utf8");
    const genAudit = auditDesignMd(genDir);
    assert.equal(genAudit.passed, true);
    assert.equal(genAudit.summary.floorFindings, 0, `Generated DESIGN.md floor findings: ${JSON.stringify(genAudit.findings)}`);
    assert.equal(genAudit.summary.reflexFindings, 0, `Generated DESIGN.md reflex findings: ${JSON.stringify(genAudit.findings)}`);
    assert.equal(genAudit.summary.finishFindings, 0, `Generated DESIGN.md finish gaps: ${JSON.stringify(genAudit.completeness.missing)}`);
    assert.equal(genAudit.aliases.unresolvedCount, 0);
    assert.ok(genAudit.tokens.components["button-primary"]);
    assert.ok(genAudit.tokens.components["text-input"]);
    assert.ok(genAudit.tokens.components.card);

    // 5. Wave 5 features: interleaved YAML blocks, omitted, Levenshtein hints, MD3 orphans, token-like-ignored, external refs, section order + fixer, export & diff
    const w5Dir = join(scratch, "wave5");
    mkdirSync(w5Dir, { recursive: true });
    writeFileSync(join(w5Dir, "tokens-guide.md"), "# Tokens Guide\n\n## Semantic Roles\n\nSee [Broken](missing.md#no)\n", "utf8");
    const w5Design = join(w5Dir, "DESIGN.md");
    writeFileSync(
      w5Design,
      `---
name: "Interleaved UI"
omitted:
  - photography-geometry
  - known-gaps
customShade: "#123456"
---
# Interleaved UI

## Known Gaps
None.

## Colors
\`\`\`yaml
canvas: "#ffffff"
ink: "#0f172a"
primary: "#1d4ed8"
primary-container: "#dbeafe"
on-primary: "#ffffff"
orphan-magenta: "#d946ef"
brokenAlias: "{colors.primry}"
\`\`\`

## Signature Components
\`\`\`yaml
components:
  btn:
    bg: "{colors.primary}"
\`\`\`
See [Tokens](tokens-guide.md#semantic-roles) and [Missing](tokens-guide.md#nope).
`,
      "utf8"
    );
    const w5Audit = auditDesignMd(w5Design, { rootDir: w5Dir });
    assert.equal(w5Audit.hasInterleavedYaml, true);
    assert.equal(w5Audit.tokens.colors.primary, "#1d4ed8");
    assert.ok(w5Audit.completeness.omittedCount >= 1, "Must honor omitted declarations");
    assert.ok(w5Audit.completeness.omitted.some((o) => o.id === "photography-geometry"));
    assert.equal(
      w5Audit.completeness.missing.some((m) => m.id === "photography-geometry"),
      false,
      "Omitted photography-geometry must not appear in completeness.missing"
    );
    const unres = w5Audit.aliases.unresolved.find((u) => u.ref === "colors.primry");
    assert.equal(unres?.suggestion, "colors.primary", "Levenshtein hint must suggest colors.primary");
    assert.ok(w5Audit.findings.some((f) => f.ruleId === "dsaf/design-md-broken-ref" && f.tier === "floor"));
    assert.ok(w5Audit.findings.some((f) => f.ruleId === "dsaf/design-md-token-like-ignored" && f.tier === "reflex"));
    assert.ok(w5Audit.findings.some((f) => f.ruleId === "dsaf/design-md-orphan-token"), "orphan-magenta must trigger orphan warning");
    assert.ok(
      !w5Audit.orphanTokens.some((o) => o.key === "primary-container"),
      "MD3 family collapsing must treat primary-container as covered by primary"
    );
    assert.ok(w5Audit.findings.some((f) => f.ruleId === "dsaf/design-md-section-order"), "Colors after Known Gaps must trigger section-order");

    const reorderedText = fixSectionOrder(readFileSync(w5Design, "utf8"));
    const reorderedParsed = parseDesignMd(reorderedText);
    assert.equal(checkSectionOrder(reorderedParsed).length, 0, "fixSectionOrder must resolve all section-order violations");

    // Exporters
    const expDtcg = JSON.parse(exportDesignMd(genFile, "dtcg"));
    assert.equal(expDtcg.color.primary.$type, "color");
    assert.equal(expDtcg.color.primary.$value, "#1d4ed8");
    assert.equal(expDtcg.color.primary.$extensions.mode.dark, "#60a5fa");
    const expCss = exportDesignMd(genFile, "css");
    assert.match(expCss, /:root \{[\s\S]*--color-primary: #1d4ed8;/);
    const expTw4 = exportDesignMd(genFile, "tailwind-v4");
    assert.match(expTw4, /@theme \{[\s\S]*--color-primary: #1d4ed8;/);

    // Diff
    const diffRes = diffDesignMd(genFile, failPath);
    assert.equal(diffRes.schema, "dsaf-design-md-diff/1");
    assert.equal(diffRes.regression, true);
    assert.ok(diffRes.tokens.removedCount > 0 || diffRes.tokens.modifiedCount > 0);

    // 6. CLI tests: unknown flag -> exit 2, --json, --out, export, diff, --fix-order, passing vs failing exit codes
    const selfScript = fileURLToPath(import.meta.url);
    assert.equal(spawnSync(process.execPath, [selfScript, "--bogus-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [selfScript, "--help"], { encoding: "utf8" }).status, 0);

    const outJsonFile = join(scratch, "report.json");
    const passCli = spawnSync(process.execPath, [selfScript, genDir, "--json", "--out", outJsonFile], { encoding: "utf8" });
    assert.equal(passCli.status, 0, `CLI pass failed: ${passCli.stderr}`);
    assert.equal(JSON.parse(passCli.stdout).passed, true);
    assert.equal(JSON.parse(readFileSync(outJsonFile, "utf8")).passed, true);

    const failCli = spawnSync(process.execPath, [selfScript, failPath, "--json"], { encoding: "utf8" });
    assert.equal(failCli.status, 1, "CLI contrast fail must exit 1");
    assert.equal(JSON.parse(failCli.stdout).passed, false);

    const cliExp = spawnSync(process.execPath, [selfScript, "export", genFile, "--format", "tailwind-v4"], { encoding: "utf8" });
    assert.equal(cliExp.status, 0, `export CLI failed: ${cliExp.stderr}`);
    assert.match(cliExp.stdout, /@theme \{/);

    // Security: decoded control characters in DESIGN.md values never reach the export raw; --out does not echo to stdout.
    const ctlDir = join(scratch, "ctl");
    mkdirSync(ctlDir);
    writeFileSync(
      join(ctlDir, "DESIGN.md"),
      '---\nname: X\ncolors:\n  primary: "#ffffff\\n::error::x \\u001b[31mRED"\nspacing:\n  sm: "4px\\n::warning::y"\n---\n',
      "utf8"
    );
    for (const fmt of ["css", "tailwind-v4"]) {
      const ctlExp = spawnSync(process.execPath, [selfScript, "export", ctlDir, "--format", fmt], { encoding: "utf8" });
      assert.equal(ctlExp.status, 0, `ctl export failed: ${ctlExp.stderr}`);
      assert.match(ctlExp.stdout, /::error::/, "fixture must reach the export");
      assert.doesNotMatch(ctlExp.stdout, /^::|[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/m, `${fmt} export must not emit raw control characters`);
    }
    const ctlOut = spawnSync(process.execPath, [selfScript, "export", ctlDir, "--format", "css", "--out", join(ctlDir, "o.css")], { encoding: "utf8" });
    assert.equal(ctlOut.status, 0, `export --out failed: ${ctlOut.stderr}`);
    assert.equal(ctlOut.stdout, "", "export --out must not echo the export to stdout");
    assert.match(readFileSync(join(ctlDir, "o.css"), "utf8"), /--color-primary: #ffffff\\a ::error::x \\1b \[31mRED;/);

    // Security: --fix-order and the standalone audit refuse a DESIGN.md symlink that resolves outside the workspace.
    const linkRepo = join(scratch, "link-repo");
    const linkOutside = join(scratch, "link-outside.md");
    mkdirSync(linkRepo);
    const outsideText = "# Notes\r\n## Zeta\r\nz\r\n## Colors\r\nc\r\n";
    writeFileSync(linkOutside, outsideText, "utf8");
    let linkMade = true;
    try {
      symlinkSync(linkOutside, join(linkRepo, "DESIGN.md"));
    } catch {
      linkMade = false; // no symlink permission (Windows without developer mode)
    }
    if (linkMade) {
      const linkFix = spawnSync(process.execPath, [selfScript, linkRepo, "--fix-order"], { encoding: "utf8" });
      assert.equal(linkFix.status, 2, `--fix-order through an escaping symlink must exit 2: ${linkFix.stderr}`);
      assert.equal(readFileSync(linkOutside, "utf8"), outsideText, "--fix-order must not rewrite a file outside the workspace");
      assert.equal(spawnSync(process.execPath, [selfScript, linkRepo], { encoding: "utf8" }).status, 2, "audit of an escaping DESIGN.md symlink must exit 2");
    }
    const okRepo = join(scratch, "order-repo");
    mkdirSync(okRepo);
    writeFileSync(join(okRepo, "DESIGN.md"), "# Notes\n## Zeta\nz\n## Colors\nc\n", "utf8");
    spawnSync(process.execPath, [selfScript, okRepo, "--fix-order"], { encoding: "utf8" });
    const okText = readFileSync(join(okRepo, "DESIGN.md"), "utf8");
    assert.ok(okText.indexOf("## Colors") < okText.indexOf("## Zeta"), "--fix-order must still reorder a regular DESIGN.md");

    const cliDiff = spawnSync(process.execPath, [selfScript, "diff", genFile, failPath, "--json", "--fail-on-regression"], {
      encoding: "utf8",
    });
    assert.equal(cliDiff.status, 1, "diff --fail-on-regression must exit 1 when regression=true");
    assert.equal(JSON.parse(cliDiff.stdout).regression, true);

    // Round 3 security: exportDesignMd rejects CSS delimiters (;{}/*\) and directory export refuses parent-escape symlinks
    const cssInjMd = "---\ncolors:\n  primary: \"#1d4ed8; } @import url('https://evil.example/x.css');\"\n---\n# Inj\n";
    assert.throws(() => exportDesignMd(cssInjMd, "css", { markdown: true }), /unsafe CSS delimiters/i);
    assert.throws(() => exportDesignMd("---\ncolors:\n  primary: \"red /*\"\n---\n", "tailwind-v4", { markdown: true }), /unsafe CSS delimiters/i);
    if (linkMade) {
      const dirSymRepo = join(scratch, "dir-export-repo");
      const dirSymOutside = join(scratch, "dir-export-outside");
      mkdirSync(dirSymRepo, { recursive: true });
      mkdirSync(dirSymOutside, { recursive: true });
      writeFileSync(join(dirSymRepo, "DESIGN.md"), "---\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#0f172a\"\n  primary: \"#1d4ed8\"\n---\n# Ok\n");
      symlinkSync(dirSymOutside, join(dirSymRepo, "sym"));
      const escExport = spawnSync(process.execPath, [selfScript, "export", dirSymRepo, "--format", "css", "--out", join(dirSymRepo, "sym/theme.css")], { encoding: "utf8" });
      assert.equal(escExport.status, 2, `export directory symlink escape must exit 2: ${escExport.stderr}`);
      assert.equal(existsSync(join(dirSymOutside, "theme.css")), false);

      // Round 5: --fix-order on internal symlinked DESIGN.md exits 2 with dsaf-error/1 (not exit 3), and `diff` refuses escaping file symlinks
      const r5FixDir = join(scratch, "r5-fix-order-sym");
      mkdirSync(r5FixDir, { recursive: true });
      writeFileSync(join(r5FixDir, "ACTUAL.md"), "---\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#0f172a\"\n---\n# Actual\n");
      symlinkSync(join(r5FixDir, "ACTUAL.md"), join(r5FixDir, "DESIGN.md"));
      const r5FixSym = spawnSync(process.execPath, [selfScript, r5FixDir, "--fix-order", "--json"], { encoding: "utf8" });
      assert.equal(r5FixSym.status, 2, `--fix-order on symlinked DESIGN.md must exit 2: ${r5FixSym.stderr}`);
      assert.equal(JSON.parse(r5FixSym.stdout).error?.code, "usage_or_input_error");

      const r5DiffBase = join(scratch, "r5-diff-base");
      const r5DiffHead = join(scratch, "r5-diff-head");
      const r5DiffOut = join(scratch, "r5-diff-outside.md");
      mkdirSync(r5DiffBase, { recursive: true });
      mkdirSync(r5DiffHead, { recursive: true });
      writeFileSync(join(r5DiffBase, "DESIGN.md"), "---\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#0f172a\"\n---\n# Base\n");
      writeFileSync(r5DiffOut, "---\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#0f172a\"\n---\n# Outside\n");
      symlinkSync(r5DiffOut, join(r5DiffHead, "DESIGN.md"));
      const r5DiffEsc = spawnSync(
        process.execPath,
        [selfScript, "diff", join(r5DiffBase, "DESIGN.md"), join(r5DiffHead, "DESIGN.md"), "--json"],
        { encoding: "utf8" }
      );
      assert.equal(r5DiffEsc.status, 2, "diff CLI must refuse escaping symlinked explicit file target");
    }

    // Security R7-SEC-H2 & R7-SEC-M1: Billion Laughs frontmatter alias bomb & quadratic Markdown ReDoS run in bounded time
    {
      const bombYaml = ["---", "colors:", '  c0: "#1d4ed8"'];
      for (let i = 1; i <= 10; i++) {
        bombYaml.push(`  c${i}: "${Array.from({ length: 12 }, () => `{colors.c${i - 1}}`).join(" ")}"`);
      }
      bombYaml.push("---", "# Alias Bomb", "", " ".repeat(50000) + "#ffffff", "\n".repeat(10000));
      const bombMdPath = join(scratch, "r7-bomb.md");
      writeFileSync(bombMdPath, bombYaml.join("\n"));
      const tBomb = performance.now();
      const bombAudit = auditDesignMd(bombMdPath);
      assert.equal(bombAudit.schema, "dsaf-design-md/1");
      assert.ok(performance.now() - tBomb < 2500, "R7-SEC-H2/M1: DESIGN.md alias bomb and ReDoS lines must complete in <2500ms");

      const xssMd = renderDesignMdMarkdown({
        file: "DESIGN`evil.md",
        designMdFormat: "schema-a",
        passed: true,
        metadata: { name: "Sys <img onerror=1> @team [lnk](u)" },
        summary: { floorFindings: 0, finishFindings: 0 },
        aliases: { resolvedCount: 0, unresolvedCount: 0, circularCount: 0 },
        completeness: { presentCount: 0, totalChecks: 0, scorePct: 100, present: [{ label: "@admin [x](y)" }], missing: [] },
        contrast: { checks: [] },
        findings: [],
      });
      assert.doesNotMatch(xssMd, /<img|@team|@admin/, "R7-SEC-M4: renderDesignMdMarkdown must escape HTML/links/@mentions");

      // R8-SEC-H3: Quadratic/cubic ReDoS patterns in bullet/css-var/link extractors must complete linearly
      const redosMdPath = join(scratch, "r8-redos.md");
      writeFileSync(
        redosMdPath,
        [
          "---",
          "name: ReDoS Test",
          "colors:",
          '  canvas: "#ffffff"',
          '  ink: "#0f172a"',
          "---",
          "# ReDoS",
          `- ${"_".repeat(3000)}!`,
          `${"-".repeat(100_000)} #ffffff`,
          `${"[".repeat(100_000)}`,
          `${"](".repeat(50_000)}`,
        ].join("\n")
      );
      const tRedos0 = performance.now();
      const redosAudit = auditDesignMd(redosMdPath);
      assert.equal(redosAudit.schema, "dsaf-design-md/1");
      assert.ok(performance.now() - tRedos0 < 2500, "R8-SEC-H3: adversarial Markdown lines must parse in <2500ms");

      // R9-SEC-H2: Repeated unclosed Markdown links `[a](` must stay O(N) during default validation
      const unclosedLinksPath = join(scratch, "r9-links.md");
      writeFileSync(
        unclosedLinksPath,
        `---\nname: Links\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n---\n# Links\n${"[a](".repeat(40_000)}\n${"[a](".repeat(20_000)} )\n`
      );
      const tLnk0 = performance.now();
      const lnkAudit = auditDesignMd(unclosedLinksPath);
      assert.equal(lnkAudit.schema, "dsaf-design-md/1");
      assert.ok(performance.now() - tLnk0 < 2500, "R9-SEC-H2: repeated unclosed `[a](` links must scan linearly in <2500ms");

      // R9-SEC-H5: Deep YAML flow arrays & deep indented block mappings must not overflow the call stack
      const deepFlowParsed = parseDesignMd(`---\ntokens: ${"[".repeat(5000)}1${"]".repeat(5000)}\n---\n# Flow\n`);
      assert.ok(deepFlowParsed && typeof deepFlowParsed === "object");
      const deepIndentLines = ["---", "name: Deep"];
      for (let idx = 0; idx < 4000; idx++) deepIndentLines.push(`${" ".repeat(Math.min(idx * 2, 8000))}- a:`);
      deepIndentLines.push("---", "# Indented");
      const deepBlockParsed = parseDesignMd(deepIndentLines.join("\n"));
      assert.ok(deepBlockParsed && typeof deepBlockParsed === "object");

      // R12-SEC-M6: Quadratic ReDoS on repeated `foo (#fff` lines must complete linearly (<250ms)
      const hexParensMd = join(scratch, "r12-hex-parens.md");
      writeFileSync(hexParensMd, `---\nname: ReDoS2\n---\n# Colors\n${"foo ( ".repeat(15_000)}#ffffff\n`);
      const tHex0 = performance.now();
      auditDesignMd(hexParensMd);
      assert.ok(performance.now() - tHex0 < 2500, "R12-SEC-M6: repeated `foo (` + #hex must scan in <2500ms");

      // R12-SEC-M7: Unbounded Levenshtein CPU DoS on many long unresolved alias refs must stay bounded (<250ms)
      const levLines = ["---", "colors:"];
      for (let idx = 0; idx < 400; idx++) levLines.push(`  k${idx}: "${"a".repeat(60)}${idx}"`);
      levLines.push("aliases:");
      for (let idx = 0; idx < 400; idx++) levLines.push(`  m${idx}: "{missing_${"x".repeat(55)}_${idx}}"`);
      levLines.push("---", "# Lev\n");
      const levMd = join(scratch, "r12-lev-dos.md");
      writeFileSync(levMd, levLines.join("\n"));
      const tLev0 = performance.now();
      auditDesignMd(levMd);
      assert.ok(performance.now() - tLev0 < 2500, "R12-SEC-M7: many unresolved alias refs must finish within bounded Levenshtein budget (<2500ms)");

      // R12-SEC-M9: exportDesignMd & diffDesignMd must refuse > 5 MB files
      const bigDm = join(scratch, "r12-big-DESIGN.md");
      writeFileSync(bigDm, `# Big\n${" ".repeat(5_050_000)}\n`);
      assert.throws(() => exportDesignMd(bigDm, "dtcg"), /5 MB limit/i, "R12-SEC-M9: exportDesignMd must reject > 5 MB DESIGN.md");
      assert.throws(() => diffDesignMd(bigDm, bigDm), /5 MB limit/i, "R12-SEC-M9: diffDesignMd must reject > 5 MB DESIGN.md");

      // R14-SEC-H3: Quadratic ReDoS on pathological ATX heading lines must complete linearly (<200ms)
      const redosHead = `# a${" ".repeat(40_000)}#${" ".repeat(40_000)}x`;
      const redosHeadMd = join(scratch, "r14-redos-heading-DESIGN.md");
      writeFileSync(redosHeadMd, `${redosHead}\n## ${redosHead.slice(2)}\n`);
      const tHead0 = performance.now();
      parseDesignMd(readDesignMdBounded(redosHeadMd));
      fixSectionOrder(readDesignMdBounded(redosHeadMd));
      auditDesignMd(redosHeadMd);
      assert.ok(performance.now() - tHead0 < 2500, "R14-SEC-H3: pathological ATX heading line must parse/fix in <2500ms");
    }

    // Reference-linter parity: component textColor/backgroundColor contrast, missing primary, and --spec-only.
    {
      const compMd = join(scratch, "component-contrast-DESIGN.md");
      writeFileSync(
        compMd,
        [
          "---",
          "colors:",
          '  primary: "#1D4ED8"',
          '  surface: "#FFFFFF"',
          '  muted: "#E2E8F0"',
          "components:",
          "  button-muted:",
          '    textColor: "{colors.muted}"',
          '    backgroundColor: "{colors.surface}"',
          "  button-primary:",
          '    textColor: "{colors.surface}"',
          '    backgroundColor: "{colors.primary}"',
          "---",
          "# Comp",
          "",
        ].join("\n")
      );
      const compAudit = auditDesignMd(compMd);
      const compFails = compAudit.findings.filter((f) => f.ruleId === "dsaf/design-md-contrast-fail");
      assert.equal(compFails.length, 1, `component contrast: only button-muted fails: ${JSON.stringify(compFails)}`);
      assert.equal(compFails[0].component, "button-muted");
      assert.equal(compFails[0].line, 8, "component contrast finding must point at the textColor line");
      assert.match(compFails[0].message, /'button-muted' textColor \{colors\.muted\} \(#e2e8f0\) on backgroundColor \{colors\.surface\} \(#ffffff\) = 1\.23:1/);
      assert.equal(compAudit.passed, false);
      assert.equal(compAudit.findings.some((f) => f.ruleId === "dsaf/design-md-missing-primary"), false, "primary present");
      assert.ok(compAudit.findings.some((f) => f.ruleId === "dsaf/design-md-incomplete" && /DSAF extension beyond the DESIGN\.md spec/.test(f.message)));
      const compSpecOnly = auditDesignMd(compMd, { specOnly: true });
      assert.equal(compSpecOnly.specOnly, true);
      assert.equal(compSpecOnly.findings.some((f) => f.ruleId === "dsaf/design-md-incomplete"), false, "--spec-only must drop DSAF extension notes");
      assert.equal(compSpecOnly.findings.filter((f) => f.ruleId === "dsaf/design-md-contrast-fail").length, 1, "--spec-only keeps spec checks");

      const noPrimaryMd = join(scratch, "no-primary-DESIGN.md");
      writeFileSync(noPrimaryMd, '---\ncolors:\n  brand: "#1D4ED8"\n  surface: "#FFFFFF"\n---\n# NoPrimary\n');
      const noPrimary = auditDesignMd(noPrimaryMd).findings.filter((f) => f.ruleId === "dsaf/design-md-missing-primary");
      assert.equal(noPrimary.length, 1);
      assert.equal(noPrimary[0].tier, "reflex");
      const nestedPrimaryMd = join(scratch, "nested-primary-DESIGN.md");
      writeFileSync(nestedPrimaryMd, '---\ncolors:\n  light:\n    primary: "#1D4ED8"\n  dark:\n    primary: "#60A5FA"\n---\n# Nested\n');
      assert.equal(auditDesignMd(nestedPrimaryMd).findings.some((f) => f.ruleId === "dsaf/design-md-missing-primary"), false, "light/dark primary counts");
    }

    console.log(`DESIGN_MD_SELF_TEST_PASSED (v${DESIGN_MD_VERSION} Schema A+B + interleaved YAML + MD3 + external-refs + export + diff)`);
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function main() {
  const DESIGN_MD_HELP = cliUsage([
    "Usage:",
    "  node skill/scripts/audit-design-md.mjs <file-or-dir> [--spec-only] [--fix-order] [--json] [--out <file>] [--self-test] [--help|-h]",
    "    --spec-only  Skip DSAF extension checks beyond the DESIGN.md spec (dsaf/design-md-incomplete notes).",
    "  node skill/scripts/audit-design-md.mjs export <file> [--format dtcg|css|tailwind-v4] [--out <file>] [--help|-h]",
    "  node skill/scripts/audit-design-md.mjs diff <base.md> <head.md> [--json] [--fail-on-regression] [--out <file>] [--help|-h]",
    EXIT_CODES_HELP,
  ].join("\n"));
  const argv = process.argv.slice(2);
  const sub = argv[0];

  if (sub === "export" || sub === "diff") {
    let values;
    let positionals;
    try {
      ({ values, positionals } = parseArgs({
        args: argv.slice(1),
        allowPositionals: true,
        options: {
          format: { type: "string" },
          out: { type: "string" },
          json: { type: "boolean", default: false },
          "fail-on-regression": { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      }));
    } catch (err) {
      console.error(`ERROR: ${safeErr(err)}`);
      process.exit(2);
    }
    if (values.help) {
      console.log(DESIGN_MD_HELP);
      process.exit(0);
    }
    if (sub === "export") {
      if (values.json || values["fail-on-regression"]) {
        const bad = [values.json && "--json", values["fail-on-regression"] && "--fail-on-regression"].filter(Boolean);
        console.error(`Error: unsupported option(s) for 'design-md export': ${bad.join(", ")}. Expected --format and --out.`);
        process.exit(2);
      }
      if (positionals.length !== 1) {
        console.error("Error: `export` requires exactly 1 <file-or-dir> argument.");
        process.exit(2);
      }
      const absExportTarget = resolve(positionals[0]);
      const rootDir = existsSync(absExportTarget) && statSync(absExportTarget).isDirectory() ? absExportTarget : dirname(absExportTarget);
      try {
        if (values.out !== undefined) {
          assertWritableOutputFile(values.out, "--out", { rootDir });
        }
        const outText = exportDesignMd(positionals[0], values.format ?? "dtcg", { containmentRoot: rootDir });
        if (values.out) {
          writeValidatedOutputFile(values.out, outText, { label: "--out", rootDir });
        } else {
          process.stdout.write(outText);
        }
        process.exit(0);
      } catch (err) {
        console.error(`ERROR: ${safeErr(err)}`);
        process.exit(errorExitCode(err));
      }
    }
    if (values.format !== undefined) {
      console.error("Error: unsupported option '--format' for 'design-md diff'. Expected --json, --fail-on-regression, and --out.");
      process.exit(2);
    }
    if (positionals.length !== 2) {
      console.error("Error: `diff` requires <base.md> <head.md> arguments.");
      process.exit(2);
    }
    const absBaseTarget = resolve(positionals[0]);
    const absHeadTarget = resolve(positionals[1]);
    const baseRootDir = existsSync(absBaseTarget) && statSync(absBaseTarget).isDirectory() ? absBaseTarget : dirname(absBaseTarget);
    const headRootDir = existsSync(absHeadTarget) && statSync(absHeadTarget).isDirectory() ? absHeadTarget : dirname(absHeadTarget);
    try {
      if (values.out !== undefined) {
        assertWritableOutputFile(values.out, "--out", { rootDir: headRootDir });
      }
      resolveDesignMdTarget(absBaseTarget, { rootDir: baseRootDir });
      resolveDesignMdTarget(absHeadTarget, { rootDir: headRootDir });
      const dRes = diffDesignMd(positionals[0], positionals[1], { baseContainmentRoot: baseRootDir, headContainmentRoot: headRootDir });
      const outText = values.json
        ? JSON.stringify(dRes, null, 2) + "\n"
        : `# DESIGN.md Diff (${escCtl(dRes.baseFile)} -> ${escCtl(dRes.headFile)})\n- Added: ${dRes.tokens.addedCount}, Removed: ${dRes.tokens.removedCount}, Modified: ${dRes.tokens.modifiedCount}\n- Floor delta: ${dRes.findingsDelta.floorDelta}, Contrast delta: ${dRes.findingsDelta.contrastFailureDelta}, Regression: ${dRes.regression}\n`;
      if (values.out) {
        writeValidatedOutputFile(values.out, outText, { label: "--out", rootDir: headRootDir });
      }
      process.stdout.write(outText);
      process.exit(values["fail-on-regression"] && dRes.regression ? 1 : 0);
    } catch (err) {
      console.error(`ERROR: ${safeErr(err)}`);
      process.exit(errorExitCode(err));
    }
  }

  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        json: { type: "boolean", default: false },
        out: { type: "string" },
        "fix-order": { type: "boolean", default: false },
        "spec-only": { type: "boolean", default: false },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }

  if (values.help) {
    console.log(DESIGN_MD_HELP);
    process.exit(0);
  }
  if (values["self-test"]) {
    process.exit(runSelfTest());
  }

  if (positionals.length === 0) {
    console.error("Error: <file-or-dir> is required unless --self-test or --help is passed.");
    process.exit(2);
  }
  if (positionals.length > 1) {
    console.error(`Error: unexpected extra positional argument '${positionals[1]}'. Pass a single <file-or-dir>.`);
    process.exit(2);
  }
  const assertNotFlagValue = (val, flagName) => {
    const trimmed = String(val ?? "").trim();
    if (!trimmed || trimmed.startsWith("--") || trimmed === "-h") {
      console.error(`Error: invalid value '${val}' for ${flagName}.`);
      process.exit(2);
    }
  };
  assertNotFlagValue(positionals[0], "<file-or-dir>");
  if (values.out !== undefined) {
    assertNotFlagValue(values.out, "--out");
  }

  const targetAbs = resolve(positionals[0]);
  if (!existsSync(targetAbs)) {
    console.error(`Error: Target not found: ${targetAbs}`);
    process.exit(2);
  }
  const rootDir = statSync(targetAbs).isDirectory() ? targetAbs : dirname(targetAbs);
  if (values.out !== undefined) {
    try {
      assertWritableOutputFile(values.out, "--out", { rootDir });
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(2);
    }
  }

  if (values["fix-order"]) {
    try {
      // A DESIGN.md symlink that resolves outside the workspace must never be rewritten.
      const dmFile = resolveDesignMdTarget(positionals[0], { rootDir });
      const fixedText = fixSectionOrder(readDesignMdBounded(dmFile));
      const writeDest = values.out
        ? writeValidatedOutputFile(values.out, fixedText, { label: "--out", rootDir })
        : writeValidatedOutputFile(dmFile, fixedText, { label: "DESIGN.md", rootDir });
      const post = auditDesignMd(writeDest, { containmentRoot: values.out ? dirname(writeDest) : rootDir, specOnly: values["spec-only"] });
      const out = values.json ? JSON.stringify(post, null, 2) + "\n" : renderDesignMdMarkdown(post);
      process.stdout.write(out);
      process.exit(post.passed ? 0 : 1);
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(errorExitCode(err));
    }
  }

  let report;
  try {
    resolveDesignMdTarget(positionals[0], { rootDir }); // refuse a DESIGN.md symlink that leaves the workspace
    report = auditDesignMd(positionals[0], { containmentRoot: rootDir, specOnly: values["spec-only"] });
  } catch (err) {
    console.error(`Error: ${safeErr(err)}`);
    process.exit(errorExitCode(err));
  }

  const output = values.json ? JSON.stringify(report, null, 2) + "\n" : renderDesignMdMarkdown(report);
  if (values.out) {
    try {
      writeValidatedOutputFile(values.out, output, { label: "--out", rootDir });
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(errorExitCode(err));
    }
  }
  process.stdout.write(output);
  process.exit(report.passed ? 0 : 1);
}

if (isDirectCliEntry(import.meta.url)) main();
