#!/usr/bin/env node
/**
 * DSAF — DESIGN.md Parser, WCAG 2.2 Contrast Auditor,
 * Completeness Checker & Contrast-Verified DESIGN.md Generator.
 * Supports Schema A (YAML frontmatter + {token.ref} aliases) and
 * Schema B (Markdown numbered sections + Agent Prompt Guide hex colors).
 * Zero external dependencies.
 */

import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { cvdIndistinctMessage, evaluateCvdPaletteDistinctness } from "./audit-runtime.mjs";
import { blendOver, contrastRatio, cssFontFamily, dtcgColorValueProblem, dtcgDimensionValueProblem, dtcgFontWeightValueProblem, fontWeightNumber, parseCssColorToRgba } from "./audit-tokens.mjs";
import { decodeSourceBytes } from "./dsaf-hook.mjs";
import { RULE_METADATA } from "./rule-metadata.mjs";
import { assertWritableOutputFile, errorExitCode, escMdProseCell, escMdProseInline, EXIT_CODES_HELP, formatMdCodeSpan, isDirectCliEntry, writeValidatedOutputFile } from "./ci-report.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";
import { slashPath } from "./lib/fs-safe.mjs";

export const DESIGN_MD_VERSION = DSAF_VERSION;

const MAX_TOKEN_NESTING_DEPTH = 20;
const MAX_REFERENCE_DEPTH = 10;
const MAX_EXTERNAL_FILES = 32;
const MAX_IGNORED_VAL_LEN = 64;

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

function safeToString(v, depth = 0) {
  if (typeof v === "string") return v;
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  if (typeof v === "symbol") return v.toString();
  if (depth > 8) return "[...]";
  if (Array.isArray(v)) return v.map((item) => safeToString(item, depth + 1)).join(",");
  try {
    const s = JSON.stringify(v);
    return s === undefined ? "[object]" : s;
  } catch {
    return "[object]";
  }
}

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

const compositeOver = (fgRgba, bgRgb) => blendOver(fgRgba, fgRgba[3], bgRgb);

function isYamlQuoteStart(str, idx, opts = {}) {
  const allowLineStart = opts.allowLineStart !== false;
  const inFlow = Boolean(opts.inFlow);
  const mapColonIdx = typeof opts.mapColonIdx === "number" ? opts.mapColonIdx : -1;
  let p = idx - 1;
  while (p >= 0 && (str[p] === " " || str[p] === "\t")) p--;
  if (p < 0) return allowLineStart;
  const prev = str[p];
  if (prev === ":") {
    if (inFlow) return true;
    return p === mapColonIdx && (p + 1 < idx || (p > 0 && (str[p - 1] === '"' || str[p - 1] === "'")));
  }
  if (prev === "-") {
    if (inFlow || p + 1 >= idx) return false;
    // Linear-time form of /^(?:[ \t]*-[ \t]+)*[ \t]*$/ (same language; the nested form backtracks exponentially).
    return /^[ \t]*(?:-[ \t]+)*$/.test(str.slice(0, p));
  }
  if (inFlow && (prev === "," || prev === "[" || prev === "{")) return true;
  return false;
}

function stripYamlTrailingComment(raw, initialQuote = null, initialCanStartQuote = true, initialFlowDepth = 0) {
  const s = String(raw || "");
  let quote = initialQuote;
  let flowDepth = initialFlowDepth;
  let mapColonIdx = -1;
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
    if ((ch === '"' || ch === "'") && isYamlQuoteStart(s, i, { allowLineStart: initialCanStartQuote, inFlow: flowDepth > 0, mapColonIdx })) {
      quote = ch;
      continue;
    }
    if (
      (ch === "[" || ch === "{") &&
      (flowDepth > 0 || isYamlQuoteStart(s, i, { allowLineStart: initialCanStartQuote, inFlow: false, mapColonIdx }))
    ) {
      flowDepth++;
      continue;
    }
    if ((ch === "]" || ch === "}") && flowDepth > 0) {
      flowDepth--;
      continue;
    }
    if (
      ch === ":" &&
      flowDepth === 0 &&
      mapColonIdx === -1 &&
      (i + 1 === s.length || /\s/.test(s[i + 1]) || (i > 0 && (s[i - 1] === '"' || s[i - 1] === "'")))
    ) {
      mapColonIdx = i;
      continue;
    }
    if (ch === "#") {
      if (i === 0) return "";
      if (/\s/.test(s[i - 1])) {
        const rest = s.slice(i);
        const hexLead = /^#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?=$|[\s,}\]])/.exec(rest);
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
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      return JSON.parse(t);
    } catch {
      return t.slice(1, -1).replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1).replace(/''/g, "'");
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
    if ((ch === '"' || ch === "'") && isYamlQuoteStart(str, i, { allowLineStart: true, inFlow: true })) {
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
  if (cur.trim().length > 0) parts.push(cur);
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
    if ((ch === '"' || ch === "'") && isYamlQuoteStart(line, i, { allowLineStart: true, inFlow: depth > 0 })) {
      quote = ch;
    } else if (ch === "{" || ch === "[") {
      depth++;
    } else if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
    } else if (ch === ":" && depth === 0) {
      if (i + 1 === line.length || /\s/.test(line[i + 1]) || (i > 0 && (line[i - 1] === '"' || line[i - 1] === "'"))) return i;
    }
  }
  return -1;
}

const MAX_YAML_DEPTH = 64;
// A block mapping value that is only a hex color token, left in the line once a trailing ` # comment` is stripped.
const UNQUOTED_HEX_VALUE_RE = /^#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})$/;

// `dup` ({ path, line, out }) collects keys repeated inside a flow map such as `{ a: 1, a: 2 }` (dsaf/design-md-duplicate-key).
function parseYamlScalar(rawVal, depth = 0, dup = null) {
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
      const kPath = dup ? `${dup.path}.${k}` : "";
      const rawItemVal = item.slice(cIdx + 1).trim();
      if (dup && hasOwn(out, k)) dup.out.push({ path: kPath, key: k, line: dup.line, firstLine: dup.line });
      if (dup?.unquotedHex && UNQUOTED_HEX_VALUE_RE.test(rawItemVal)) {
        dup.unquotedHex.push({ path: kPath, pathParts: [...(dup.pathParts || []), k], line: dup.line, value: rawItemVal });
        out[k] = "";
      } else {
        out[k] = parseYamlScalar(item.slice(cIdx + 1), depth + 1, dup ? { ...dup, path: kPath, pathParts: [...(dup.pathParts || []), k] } : null);
      }
    }
    return out;
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitYamlTopLevel(inner, ",").map((item, i) => parseYamlScalar(item, depth + 1, dup ? { ...dup, path: `${dup.path}[${i}]` } : null));
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function parseYamlLines(lines, startLineOffset = 2) {
  const BLOCK_SCALAR_RE = /^[|>](?:[+-]?\d+|\d*[+-]?)$/;
  function advanceFlowState(str, state) {
    for (let k = 0; k < str.length; k++) {
      const ch = str[k];
      if (state.q) {
        if (state.q === '"' && ch === "\\" && k + 1 < str.length) {
          k++;
          continue;
        }
        if (state.q === "'" && ch === "'" && str[k + 1] === "'") {
          k++;
          continue;
        }
        if (ch === state.q) state.q = null;
        continue;
      }
      if ((ch === '"' || ch === "'") && isYamlQuoteStart(str, k, { allowLineStart: state.canStartQuote, inFlow: state.depth > 0 })) state.q = ch;
      else if (ch === "[" || ch === "{") state.depth++;
      else if (ch === "]" || ch === "}") state.depth--;
    }
    if (!state.q) {
      const t = str.trimEnd();
      const last = t.length > 0 ? t[t.length - 1] : "";
      state.canStartQuote = last === "," || last === "[" || last === "{" || last === ":";
    }
  }

  const entries = [];
  const flowState = { q: null, depth: 0, canStartQuote: true };
  let blockParentIndent = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const indent = raw.length - raw.trimStart().length;
    if (blockParentIndent !== null) {
      if (!raw.trim() || indent > blockParentIndent) {
        const cleanBlock = stripYamlTrailingComment(raw);
        if (cleanBlock.trim()) {
          entries.push({ indent, text: cleanBlock.trim(), rawLine: raw, lineNo: startLineOffset + i });
        }
        continue;
      }
      blockParentIndent = null;
    }
    const clean = stripYamlTrailingComment(raw, flowState.depth > 0 ? flowState.q : null, flowState.depth > 0 ? flowState.canStartQuote : true, flowState.depth);
    const trimmed = clean.trim();
    if (flowState.depth > 0) {
      if (!trimmed) continue;
      entries.push({ indent, text: trimmed, rawLine: raw, lineNo: startLineOffset + i });
      advanceFlowState(trimmed, flowState);
      if (flowState.depth <= 0) {
        flowState.q = null;
        flowState.depth = 0;
        flowState.canStartQuote = true;
      }
      continue;
    }
    if (!trimmed) continue;
    entries.push({ indent, text: trimmed, rawLine: raw, lineNo: startLineOffset + i });
    let valPart = trimmed;
    if (valPart === "-") valPart = "";
    else if (valPart.startsWith("- ")) valPart = valPart.slice(2).trim();
    const cIdx = findYamlColonIndex(valPart);
    const afterVal = cIdx !== -1 ? valPart.slice(cIdx + 1).trim() : valPart;
    if (BLOCK_SCALAR_RE.test(afterVal)) {
      if (cIdx !== -1 && trimmed.startsWith("- ")) {
        const dashRest = raw.slice(indent + 1);
        blockParentIndent = indent + 1 + (dashRest.length - dashRest.trimStart().length);
      } else {
        blockParentIndent = indent;
      }
    } else if (afterVal.startsWith("[") || afterVal.startsWith("{")) {
      flowState.q = null;
      flowState.depth = 0;
      flowState.canStartQuote = true;
      advanceFlowState(afterVal, flowState);
      if (flowState.depth <= 0) {
        flowState.q = null;
        flowState.depth = 0;
        flowState.canStartQuote = true;
      }
    }
  }

  const keyLineMap = new Map();
  // dsaf/design-md-duplicate-key: a key repeated within one mapping. Each mapping (and each list item's map) keeps its
  // own `seen` table, so the same key in sibling maps or in different list items is not a duplicate.
  const duplicateKeys = [];
  // dsaf/design-md-unquoted-hex: `key: #1b2a33` without quotes. Strict YAML reads ` #...` as a comment, so the value is
  // empty; the value stays empty here and parseDesignMd reads it as the color where a color is expected.
  const unquotedHex = [];

  function collectMultilineFlow(idx, valRaw) {
    const firstTrimmed = String(valRaw || "").trimStart();
    if (!firstTrimmed.startsWith("[") && !firstTrimmed.startsWith("{")) {
      return { val: valRaw, nextIdx: idx + 1 };
    }
    const state = { q: null, depth: 0, canStartQuote: true };
    advanceFlowState(firstTrimmed, state);
    if (state.depth <= 0) {
      return { val: valRaw, nextIdx: idx + 1 };
    }
    const parts = [valRaw];
    let nextIdx = idx + 1;
    while (state.depth > 0 && nextIdx < entries.length) {
      const seg = entries[nextIdx].text;
      parts.push(seg);
      advanceFlowState(seg, state);
      nextIdx++;
    }
    return { val: parts.join(" "), nextIdx };
  }
  function parseBlockScalar(idx, parentIndent, style) {
    const startRawLine = entries[idx]?.rawLine || "";
    const fold = style.startsWith(">");
    const chomp = style.includes("-") ? "strip" : style.includes("+") ? "keep" : "clip";
    const indMatch = /(\d+)/.exec(style);
    const explicitDelta = indMatch ? Number.parseInt(indMatch[1], 10) : 0;
    const blockLines = [];
    let blockIndent = explicitDelta > 0 ? parentIndent + explicitDelta : null;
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
      if (lIndent <= parentIndent || (blockIndent !== null && lIndent < blockIndent)) break;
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
    let joined;
    if (fold) {
      const paras = [];
      let curPara = [];
      for (const bl of blockLines) {
        if (bl === "") {
          if (curPara.length > 0) {
            paras.push(curPara.join(" ").replace(/[ \t]+/g, " ").trim());
            curPara = [];
          } else if (paras.length > 0) {
            paras.push("");
          }
        } else {
          curPara.push(bl.trim());
        }
      }
      if (curPara.length > 0) paras.push(curPara.join(" ").replace(/[ \t]+/g, " ").trim());
      joined = paras.join("\n\n");
    } else {
      joined = blockLines.join("\n");
    }
    if (chomp === "keep") return { value: joined ? joined + "\n" : "\n".repeat(Math.max(1, blockLines.length)), nextIdx, startRawLine };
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
        const dashRest = ent.rawLine.slice(ent.indent + 1);
        const keyIndent = ent.indent + 1 + (dashRest.length - dashRest.trimStart().length);
        const itemPath = `${pathPrefix}[${arr.length}]`;
        const itemSeen = new Map();
        if (k && !DANGEROUS_KEYS.has(k)) {
          keyLineMap.set(`${itemPath}.${k}`, ent.lineNo);
          itemSeen.set(k, ent.lineNo);
        }
        if (!valRaw) {
          const nextEnt = i + 1 < entries.length ? entries[i + 1] : null;
          const nextIsSeq = Boolean(nextEnt && (nextEnt.text.startsWith("- ") || nextEnt.text === "-"));
          if (nextEnt && (nextEnt.indent > keyIndent || (nextIsSeq && nextEnt.indent >= keyIndent))) {
            const child = nextIsSeq
              ? parseSequence(i + 1, nextEnt.indent, `${itemPath}.${k}`, depth + 1)
              : parseNode(i + 1, keyIndent + 1, `${itemPath}.${k}`, depth + 1);
            if (k && !DANGEROUS_KEYS.has(k)) obj[k] = child.value;
            i = child.nextIdx;
          } else {
            if (k && !DANGEROUS_KEYS.has(k)) obj[k] = {};
            i++;
          }
        } else if (BLOCK_SCALAR_RE.test(valRaw)) {
          const bs = parseBlockScalar(i, keyIndent, valRaw);
          if (k && !DANGEROUS_KEYS.has(k)) obj[k] = bs.value;
          i = bs.nextIdx;
        } else {
          const flow = collectMultilineFlow(i, valRaw);
          const scalarCtx = { path: `${itemPath}.${k}`, line: ent.lineNo, out: duplicateKeys, unquotedHex };
          if (k && !DANGEROUS_KEYS.has(k)) obj[k] = parseYamlScalar(flow.val, 0, scalarCtx);
          if (k && !DANGEROUS_KEYS.has(k) && UNQUOTED_HEX_VALUE_RE.test(flow.val)) {
            unquotedHex.push({ path: `${itemPath}.${k}`, line: ent.lineNo, value: flow.val });
          }
          i = flow.nextIdx;
        }
        if (i < entries.length && entries[i].indent >= seqIndent + 2 && !(entries[i].text.startsWith("- ") || entries[i].text === "-")) {
          const restMap = parseMapping(i, entries[i].indent, itemPath, depth + 1, itemSeen);
          if (restMap.value && typeof restMap.value === "object" && !Array.isArray(restMap.value)) {
            for (const [rk, rv] of Object.entries(restMap.value)) {
              if (!DANGEROUS_KEYS.has(rk)) obj[rk] = rv;
            }
          }
          i = restMap.nextIdx;
        }
        arr.push(obj);
      } else {
        const flow = collectMultilineFlow(i, afterDash);
        if (UNQUOTED_HEX_VALUE_RE.test(flow.val)) arr.push(flow.val);
        else arr.push(parseYamlScalar(flow.val, 0, { path: `${pathPrefix}[${arr.length}]`, line: ent.lineNo, out: duplicateKeys, unquotedHex }));
        i = flow.nextIdx;
      }
    }
    return { value: arr, nextIdx: i };
  }

  function parseMapping(idx, mapIndent, pathPrefix, depth = 0, seenInit = null, pathPartsInit = null) {
    if (depth > MAX_YAML_DEPTH) {
      let skipIdx = idx;
      while (skipIdx < entries.length && entries[skipIdx].indent >= mapIndent) skipIdx++;
      return { value: {}, nextIdx: skipIdx };
    }
    const obj = {};
    const seen = seenInit || new Map();
    const prefixParts = pathPartsInit || (pathPrefix ? pathPrefix.split(".") : []);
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
      const childParts = key ? [...prefixParts, key] : prefixParts;
      if (key && !DANGEROUS_KEYS.has(key)) {
        if (seen.has(key)) duplicateKeys.push({ path: childPath, key, line: ent.lineNo, firstLine: seen.get(key) });
        else seen.set(key, ent.lineNo);
        keyLineMap.set(childPath, ent.lineNo);
      }
      if (BLOCK_SCALAR_RE.test(valRaw)) {
        const bs = parseBlockScalar(i, ent.indent, valRaw);
        if (key && !DANGEROUS_KEYS.has(key)) obj[key] = bs.value;
        i = bs.nextIdx;
      } else if (!valRaw) {
        const nextEnt = i + 1 < entries.length ? entries[i + 1] : null;
        const nextIsSeq = Boolean(nextEnt && (nextEnt.text.startsWith("- ") || nextEnt.text === "-"));
        if (nextEnt && (nextEnt.indent > ent.indent || (nextIsSeq && nextEnt.indent >= ent.indent))) {
          const child = nextIsSeq
            ? parseSequence(i + 1, nextEnt.indent, childPath, depth + 1)
            : parseMapping(i + 1, nextEnt.indent, childPath, depth + 1, null, childParts);
          if (key && !DANGEROUS_KEYS.has(key)) obj[key] = child.value;
          i = child.nextIdx;
        } else {
          if (key && !DANGEROUS_KEYS.has(key)) obj[key] = {};
          i++;
        }
      } else {
        const flow = collectMultilineFlow(i, valRaw);
        const scalarCtx = { path: childPath, pathParts: childParts, line: ent.lineNo, out: duplicateKeys, unquotedHex };
        if (key && !DANGEROUS_KEYS.has(key)) obj[key] = parseYamlScalar(flow.val, 0, scalarCtx);
        if (key && !DANGEROUS_KEYS.has(key) && UNQUOTED_HEX_VALUE_RE.test(flow.val)) {
          unquotedHex.push({ path: childPath, pathParts: childParts, line: ent.lineNo, value: flow.val });
        }
        i = flow.nextIdx;
      }
    }
    return { value: obj, nextIdx: i };
  }

  const parsed = entries.length > 0 ? parseNode(0, 0, "").value : {};
  return {
    data: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {},
    keyLineMap,
    duplicateKeys,
    unquotedHex,
  };
}

function splitFrontmatter(markdownText) {
  const src = String(markdownText || "").replace(/\r\n/g, "\n");
  const clean = src.startsWith("\uFEFF") ? src.slice(1) : src;
  const lines = clean.split("\n");
  if (lines.length >= 2 && lines[0].trimEnd() === "---") {
    for (let i = 1; i < lines.length; i++) {
      const noTrail = lines[i].trimEnd();
      if (noTrail === "---" || noTrail === "...") {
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

/** The node a `{ref}` names. A token stands for its value and metadata, not for stray roles beside its `$value`. */
function lookupTokenInObj(rootObj, dotPath) {
  const hit = lookupPathInObj(rootObj, dotPath);
  const strays = hit.found ? classifyTokenNode(hit.value).strays.filter((s) => s.keys.length === 1).map((s) => s.keys[0]) : [];
  return strays.length ? { found: true, value: Object.fromEntries(Object.entries(hit.value).filter(([k]) => !strays.includes(k))) } : hit;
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

  const resolveMemoized = (refPath, hitValue, refStack) => {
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
    const out = resolveValue(hitValue, refPath, [...refStack, refPath], 0);
    const ownTaint = cycleOrCapHit;
    cycleOrCapHit = prevTaint || ownTaint;
    if (!ownTaint && (typeof out !== "string" || out.length <= MAX_EXPANDED_STR_LEN)) {
      const endIdx = Math.min(resolvedAliases.length, startIdx + MAX_RESOLVED_ALIASES);
      memo.set(refPath, { value: out, deltaAliases: startIdx < endIdx ? resolvedAliases.slice(startIdx, endIdx) : [] });
    }
    return out;
  };

  const resolveValue = (val, currentPath, refStack, depth = 0) => {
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
        if (refStack.includes(refPath) || refStack.length >= MAX_REFERENCE_DEPTH) {
          cycleOrCapHit = true;
          const sig = `${currentPath}->${refPath}`;
          if (!seenCircular.has(sig)) {
            seenCircular.add(sig);
            circularAliases.push({
              path: currentPath,
              ref: refPath,
              cycle: [...refStack, refPath],
              line: keyLineMap.get(currentPath) || 1,
            });
          }
          return val;
        }
        const hit = lookupTokenInObj(rootObj, refPath);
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
        const resolved = resolveMemoized(refPath, hit.value, refStack);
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
          if (refStack.includes(refPath) || refStack.length >= MAX_REFERENCE_DEPTH) {
            cycleOrCapHit = true;
            const sig = `${currentPath}->${refPath}`;
            if (!seenCircular.has(sig)) {
              seenCircular.add(sig);
              circularAliases.push({
                path: currentPath,
                ref: refPath,
                cycle: [...refStack, refPath],
                line: keyLineMap.get(currentPath) || 1,
              });
            }
            return full;
          }
          const hit = lookupTokenInObj(rootObj, refPath);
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
          const token = unwrapDtcgLeaf(resolveMemoized(refPath, hit.value, refStack)).value;
          const resolved = dtcgColorObjectToCssString(token) ?? token;
          if (typeof resolved === "object" && resolved !== null) return full;
          const strVal = safeToString(resolved);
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
      if (depth > MAX_TOKEN_NESTING_DEPTH) return val;
      return val.map((item, idx) => resolveValue(item, `${currentPath}[${idx}]`, refStack, depth + 1));
    }
    if (val && typeof val === "object") {
      if (depth > MAX_TOKEN_NESTING_DEPTH) return val;
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (DANGEROUS_KEYS.has(k)) continue;
        const nextPath = currentPath ? `${currentPath}.${k}` : k;
        out[k] = resolveValue(v, nextPath, refStack, depth + 1);
      }
      return out;
    }
    return val;
  };

  const resolved = resolveValue(rootObj, "", [], 0);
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
      if (depth >= MAX_TOKEN_NESTING_DEPTH) {
        target[k] = v; // Deeper than any reader goes: kept whole, so that walkTokenNodes can report it.
        continue;
      }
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
  let fenceMode = null; // null | "yaml" | "other"
  let fenceChar = "";
  let fenceLen = 0;
  let blockStartIdx = -1;
  let buf = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!fenceMode) {
      const fenceM = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fenceM) {
        const candChar = fenceM[1][0];
        const candLen = fenceM[1].length;
        const info = trimmed.slice(candLen).trim();
        // CommonMark: info strings for backtick code blocks cannot contain backticks.
        if (candChar === "`" && info.includes("`")) continue;
        fenceChar = candChar;
        fenceLen = candLen;
        if (/^(?:ya?ml)(?=$|\s)/i.test(info)) {
          fenceMode = "yaml";
          blockStartIdx = i + 1;
          buf = [];
        } else {
          fenceMode = "other";
        }
      }
      continue;
    }
    const closeM = /^(`{3,}|~{3,})/.exec(trimmed);
    const isClose = Boolean(
      closeM &&
        closeM[1][0] === fenceChar &&
        closeM[1].length >= fenceLen &&
        trimmed.slice(closeM[1].length).trim() === ""
    );
    if (isClose) {
      if (fenceMode === "yaml") {
        blocks.push({
          startLine: bodyStartLine + blockStartIdx,
          startIdx: blockStartIdx,
          lines: buf,
        });
      }
      fenceMode = null;
      fenceChar = "";
      fenceLen = 0;
      buf = [];
    } else if (fenceMode === "yaml") {
      buf.push(lines[i]);
    }
  }

  const mergedData = {};
  const mergedLines = new Map();
  const duplicateKeys = [];
  const unquotedHex = [];
  const guessedColorRanges = [];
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
      for (const item of parsed.duplicateKeys) duplicateKeys.push(item);
      for (const item of parsed.unquotedHex) unquotedHex.push(item);
    } else {
      const headingCat = inferHeadingYamlCategory(enclosing?.title);
      const targetCat = headingCat || "colors";
      // A block filed under colors only by default (no schema key, no color heading) may be any YAML, such as a CI file.
      if (!headingCat) guessedColorRanges.push([blk.startLine, blk.startLine + blk.lines.length]);
      if (!mergedData[targetCat] || typeof mergedData[targetCat] !== "object") mergedData[targetCat] = {};
      deepMergeYamlInto(mergedData[targetCat], parsed.data);
      for (const [kp, ln] of parsed.keyLineMap.entries()) {
        const prefixed = `${targetCat}.${kp}`;
        if (!mergedLines.has(prefixed)) mergedLines.set(prefixed, ln);
      }
      for (const d of parsed.duplicateKeys) duplicateKeys.push({ ...d, path: `${targetCat}.${d.path}` });
      for (const u of parsed.unquotedHex) {
        unquotedHex.push({
          ...u,
          path: `${targetCat}.${u.path}`,
          pathParts: u.pathParts ? [targetCat, ...u.pathParts] : undefined,
        });
      }
    }
  }
  return { mergedData, mergedLines, blockCount, duplicateKeys, unquotedHex, guessedColorRanges };
}

function stripTrailingHeadingHashes(s) {
  let end = s.length;
  while (end > 0 && (s[end - 1] === " " || s[end - 1] === "\t")) end--;
  while (end > 0 && s[end - 1] === "#") end--;
  while (end > 0 && (s[end - 1] === " " || s[end - 1] === "\t")) end--;
  return end === 0 ? s.trim()[0] || "" : s.slice(0, end).trim();
}

// Classifies each Markdown line as an ATX heading or not. A heading has at most 3 leading spaces (4+ is indented
// code), and lines inside a fenced code block or an HTML comment block (a line starting `<!--`, up to the line
// holding `-->`) are never headings. Reports a comment or fence left open at the end, which swallows the rest.
function scanMarkdownHeadingLines(lines) {
  const headingAt = new Array(lines.length).fill(null);
  let inFence = false;
  let fenceMarker = "";
  let fenceLen = 0;
  let inComment = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    const trimmed = line.trim();
    const fenceM = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceM) {
      if (!inFence) {
        if (!(fenceM[1][0] === "`" && trimmed.slice(fenceM[1].length).includes("`"))) {
          inFence = true;
          fenceMarker = fenceM[1][0];
          fenceLen = fenceM[1].length;
          continue;
        }
      } else if (fenceM[1][0] === fenceMarker && fenceM[1].length >= fenceLen && trimmed.slice(fenceM[1].length).trim() === "") {
        inFence = false;
        fenceMarker = "";
        fenceLen = 0;
        continue;
      } else {
        continue;
      }
    }
    if (inFence) continue;
    const cm = /^ {0,3}<!--/.exec(line);
    if (cm) {
      // The dashes of the opener can close it too: "<!-->" and "<!--->" are complete (empty) comments in CommonMark.
      if (!line.slice(cm[0].length - 2).includes("-->")) inComment = true;
      continue;
    }
    const hm = /^ {0,3}(#{1,6})[ \t]+(\S.*)$/.exec(line);
    if (hm) headingAt[i] = { level: hm[1].length, text: hm[2] };
  }
  return { headingAt, unterminatedComment: inComment, unterminatedFence: inFence };
}

function parseMarkdownSections(bodyText, bodyStartLine = 1) {
  const lines = String(bodyText || "").split("\n");
  const headings = [];
  const numberedSections = [];
  const { headingAt } = scanMarkdownHeadingLines(lines);

  for (let i = 0; i < lines.length; i++) {
    const hm = headingAt[i];
    if (hm) {
      const level = hm.level;
      const rawTitle = stripTrailingHeadingHashes(hm.text);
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

function cleanMarkdownLabel(raw) {
  return String(raw || "")
    .replace(/[`*]/g, "")
    .replace(/(?:^|\s)_+|_+(?=\s|$)/g, " ")
    .trim();
}

function classifySemanticColorRole(rawLabel) {
  const clean = String(rawLabel || "")
    .replace(/[`*~]/g, " ")
    .replace(/(?:^|\s)_+|_+(?=\s|$)/g, " ")
    .replace(/_/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return null;
  const low = clean.toLowerCase();
  const isDark = /(?:^|[\s/_-])dark(?:$|[\s/_-])/.test(low) && !/on[-_\s]?dark/.test(low);
  const baseLow = low
    .replace(/(?:^|[\s/_-])dark(?:$|[\s/_-])/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const isPrimaryVariantSubrole = /primary[-_\s]?(?:container|border|bg|background|surface)\b/.test(baseLow);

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
  } else if (!isPrimaryVariantSubrole && /(?:^|\b)(?:canvas|page\s*bg|background|bg)(?:\b|$)/.test(baseLow)) {
    role = "canvas";
  } else if (!isPrimaryVariantSubrole && /(?:^|\b)surface(?:\s+default|\s+canvas|\s+primary)?(?:\b|$)/.test(baseLow)) {
    role = "surface";
  } else if (/(?:^|\b)(?:ink|foreground|body\s+text|primary\s+text|primary\s+ink|text(?:\s+primary)?)(?:\b|$)/.test(baseLow)) {
    role = "ink";
  } else if (!isPrimaryVariantSubrole && /(?:^|\b)(?:primary|brand(?:\s+primary)?|primary\s+(?:cta|accent|blue|indigo|color)|accent)(?:\b|$)/.test(baseLow)) {
    role = "primary";
  } else if (!isPrimaryVariantSubrole && /(?:^|\b)border(?:\b|$)/.test(baseLow)) {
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

/** The cells of a table row. An escaped pipe is text of its cell. */
const tableCells = (line) => line.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.replaceAll("\\|", "|"));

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
  // Schema B counterpart of dsaf/design-md-duplicate-key: one token name given two different hex values in the same
  // table of a color section. The table ends at the first line that is not a `|` row.
  const tableDuplicates = [];
  const tableSeen = new Map();
  // The column of a table that has the dark value, when its first row names one ("| Role | Light | Dark |").
  let darkColumn = -1;
  let isInTable = false;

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
    if (!/^\s*\|/.test(rawLine)) {
      tableSeen.clear();
      isInTable = false;
      darkColumn = -1;
    } else if (!isInTable) {
      isInTable = true;
      darkColumn = tableCells(rawLine).findIndex((cell, at) => at > 0 && /^dark(?:[ _-]?(?:mode|theme|value|hex))?$/i.test(cleanMarkdownLabel(cell)));
    }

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

    // 1. Table row: | Role | #hex | ... |, and | Role | #hex | #hex | with a "Dark" column
    const hexOf = (cell) => String(cell ?? "").match(INLINE_HEX_RE)?.[0];
    const cells = darkColumn === -1 ? (/^\s*\|([^|]+)\|([^|]+)\|/.exec(rawLine) ?? []).slice(1) : tableCells(rawLine);
    const lightHex = darkColumn === -1 ? hexOf(cells[1]) : cells.slice(1).filter((_, at) => at + 1 !== darkColumn).map(hexOf).find(Boolean);
    const darkHex = darkColumn === -1 ? undefined : hexOf(cells[darkColumn]);
    if (lightHex || darkHex) {
      const name = cleanMarkdownLabel(cells[0]);
      for (const [hex, isDark] of [[lightHex, false], [darkHex, true]]) {
        if (!hex) continue;
        const label = isDark ? `${name} (dark)` : name;
        const ownRole = classifySemanticColorRole(name);
        const role = isDark && ownRole && !ownRole.startsWith("dark.") ? `dark.${ownRole}` : ownRole;
        const item = { label, role, hex, line: lineNo, section: inApg ? "Agent Prompt Guide" : "markdown" };
        extractedColors.push(item);
        if (inApg) agentPromptGuideColors.push(item);
        if (inSection && role) recordInferredColor(role, hex, lineNo);
        const tableKey = label.toLowerCase();
        if (inSection && name) {
          const first = tableSeen.get(tableKey);
          if (!first) tableSeen.set(tableKey, { line: lineNo, hex });
          else if (first.hex.toLowerCase() !== hex.toLowerCase()) tableDuplicates.push({ label, line: lineNo, hex, firstLine: first.line, firstHex: first.hex });
        }
      }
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
      const label = cleanMarkdownLabel(kvM[1]);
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
    tableDuplicates,
  };
}

export function parseDesignMd(markdownText) {
  const { hasFrontmatter, yamlLines, bodyText, bodyStartLine } = splitFrontmatter(markdownText);
  const { data: frontmatterRaw, keyLineMap: fmLines, duplicateKeys: fmDuplicateKeys, unquotedHex: fmUnquotedHex } = hasFrontmatter
    ? parseYamlLines(yamlLines, 2)
    : { data: {}, keyLineMap: new Map(), duplicateKeys: [], unquotedHex: [] };

  const { headings, numberedSections } = parseMarkdownSections(bodyText, bodyStartLine);
  const interleaved = extractInterleavedYamlBlocks(bodyText, bodyStartLine, headings);
  const rawFm = {};
  deepMergeYamlInto(rawFm, frontmatterRaw);
  deepMergeYamlInto(rawFm, interleaved.mergedData);
  const keyLineMap = new Map(fmLines);
  for (const [kp, ln] of interleaved.mergedLines.entries()) {
    if (!keyLineMap.has(kp)) keyLineMap.set(kp, ln);
  }
  // dsaf/design-md-unquoted-hex: where a color is expected (a `colors` entry, a color-typed component property), an
  // unquoted hex that strict YAML reads as a comment is read as the color it spells. Every occurrence is reported; the
  // last one of a key gives the value, as the last duplicate does elsewhere in this parser.
  const keysOf = (u) => (Array.isArray(u.pathParts) && u.pathParts.length > 0 ? u.pathParts : u.path.split("."));
  const parentOf = (u) => {
    let node = rawFm;
    for (const k of keysOf(u).slice(0, -1)) node = node && typeof node === "object" && !Array.isArray(node) && hasOwn(node, k) ? node[k] : undefined;
    return node && typeof node === "object" && !Array.isArray(node) ? node : null;
  };
  // In a token, `label: #0f172a` is metadata; in a group it is a role (walkTokenNodes).
  const isTokenPath = (u) => keysOf(u).length > 2 && isDtcgLeaf(parentOf(u));
  const unquotedHexColors = [];
  const unquotedHexLast = new Map();
  for (const u of [...fmUnquotedHex, ...interleaved.unquotedHex]) {
    const last = keysOf(u).at(-1);
    const isColorPath = /^colors\./.test(u.path) ? !(TOKEN_META_KEY_RE.test(last) && (last.startsWith("$") || isTokenPath(u))) : /^components\./.test(u.path) && COMPONENT_COLOR_PROPS.has(last);
    if (!isColorPath) continue;
    unquotedHexColors.push(u);
    unquotedHexLast.set(u.path, u);
  }
  for (const u of unquotedHexLast.values()) {
    const node = parentOf(u);
    const leaf = keysOf(u).at(-1);
    if (node && node[leaf] === "") node[leaf] = u.value;
  }

  const { resolved: fm, resolvedAliases, unresolvedAliases, circularAliases } = resolveFrontmatterAliases(rawFm, keyLineMap);

  const {
    agentPromptGuideColors,
    extractedColors,
    inferredColorsObj,
    inferredColorLines,
    inferredSpacingObj,
    inferredRoundedObj,
    tableDuplicates,
  } = extractHexTokensFromMarkdown(bodyText, bodyStartLine, headings);

  const isPlainMap = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
  const hasFmColors = isPlainMap(fm.colors) && Object.keys(fm.colors).length > 0;
  const colors = hasFmColors ? fm.colors : inferredColorsObj;
  const typography = isPlainMap(fm.typography) ? fm.typography : {};
  const rounded = isPlainMap(fm.rounded) && Object.keys(fm.rounded).length > 0 ? fm.rounded : inferredRoundedObj;
  const spacing = isPlainMap(fm.spacing) && Object.keys(fm.spacing).length > 0 ? fm.spacing : inferredSpacingObj;
  const components = isPlainMap(fm.components) ? fm.components : {};
  const omitted = Array.isArray(fm.omitted)
    ? fm.omitted
        .map((x) => (typeof x === "string" || typeof x === "number" ? String(x).trim().toLowerCase() : ""))
        .filter(Boolean)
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
  const version = typeof fm.version === "string" || typeof fm.version === "number" ? String(fm.version) : null;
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
    duplicateKeys: [...fmDuplicateKeys, ...interleaved.duplicateKeys],
    unquotedHexColors,
    tableDuplicates,
    guessedColorRanges: interleaved.guessedColorRanges,
  };
}

export function isDtcgDimensionObject(val) {
  return Boolean(
    val &&
      typeof val === "object" &&
      !Array.isArray(val) &&
      !hasOwn(val, "$value") &&
      typeof val.value === "number" &&
      Number.isFinite(val.value) &&
      typeof val.unit === "string" &&
      val.unit.trim() !== ""
  );
}

// Names that can describe a token rather than be one (`primary: { value: "#...", title: "..." }`). See walkTokenNodes for
// where they do.
const TOKEN_META_KEY_RE = /^\$?(?:description|desc|notes?|comment|usage|label|name|title|type|role|deprecated|extensions|alias(?:es)?)$/i;
const TOKEN_VALUE_RE =
  /^(?:#[\w-]*|\{[^{}]+\}|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark|var|calc|clamp|min|max)\((?:.*\)|[^)]*)|[-+]?(?:\d+\.?\d*|\.\d+)(?:px|r?em|%|pt|vh|vw|ch|ex|ms|s)?)$/i;

/** True when a value is a design value (color, size, reference, or a map holding one) and not prose about a token. */
function holdsTokenValue(v, depth = 0) {
  if (typeof v === "number") return true;
  if (typeof v === "string") return TOKEN_VALUE_RE.test(v.trim()) || Boolean(parseCssColorToRgba(v.trim()));
  if (Array.isArray(v)) return v.some((x) => holdsTokenValue(x, depth + 1));
  if (!v || typeof v !== "object" || depth > MAX_TOKEN_NESTING_DEPTH) return false;
  // An empty map is `label: #zzzzzz` unquoted: YAML read the value as a comment, so the source line decides.
  const entries = Object.entries(v);
  return entries.length === 0 || entries.some(([k, x]) => /^font/i.test(k) || holdsTokenValue(x, depth + 1));
}

/**
 * The one decision, for every reader of a DESIGN.md token map (validation, palette, contrast, export, alias
 * resolution, audit-figma-diff), of what a node is:
 * - `leaf`: a token. `value` is unwrapped from `$value`, or from `value` next to nothing but metadata; `suffix` is the
 *   path of that value under the node.
 * - `group`: a map of roles, in `value`.
 * - `empty`: a map without keys.
 * `strays` are the keys next to `$value` that are neither metadata nor `$`-prefixed: a token cannot hold roles.
 */
export function classifyTokenNode(node) {
  const isMap = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
  const strays = [];
  let cur = node;
  let suffix = "";
  // Where a run of plain `value` keys began: when it ends in a map of roles, `value` was the name of a group.
  let valueRun = null;
  while (isMap(cur)) {
    if (hasOwn(cur, "$value")) {
      for (const k of Object.keys(cur)) {
        if (!k.startsWith("$") && !DANGEROUS_KEYS.has(k) && !TOKEN_META_KEY_RE.test(k)) strays.push({ keys: [...suffix.split(".").slice(1), k], value: cur[k] });
      }
      suffix += ".$value";
      cur = cur.$value;
      valueRun = null;
      continue;
    }
    // Under a value key a map with `components` is a (malformed) color; elsewhere it can be a group with that role.
    if (isDtcgDimensionObject(cur) || (suffix ? isDtcgColorObject(cur) : isDtcgColorInGroup(cur))) break;
    if (!hasOwn(cur, "value") || Object.keys(cur).some((k) => k !== "value" && !TOKEN_META_KEY_RE.test(k))) break;
    valueRun ||= { value: cur, suffix };
    suffix += ".value";
    cur = cur.value;
  }
  const isValue = !isMap(cur) || isDtcgDimensionObject(cur) || (suffix ? isDtcgColorObject(cur) : isDtcgColorInGroup(cur));
  if (isValue) return { kind: "leaf", value: cur, suffix, strays };
  if (Object.keys(cur).length === 0) return { kind: "empty", value: cur, suffix, strays };
  return { kind: "group", value: cur, suffix, ...valueRun, strays };
}

export function isDtcgLeaf(val) {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  return hasOwn(val, "$value") || classifyTokenNode(val).kind === "leaf";
}

export function unwrapDtcgLeaf(val) {
  const { value, suffix } = classifyTokenNode(val);
  return { value, suffix };
}

export function dtcgColorObjectToCssString(val) {
  if (!isDtcgColorObject(val)) return null;
  if (dtcgColorValueProblem(val)) return null;
  const alpha = hasOwn(val, "alpha") && typeof val.alpha === "number" ? val.alpha : 1;
  if (typeof val.hex === "string") {
    const hexTrim = val.hex.trim();
    const hexHasAlpha = /^#(?:[0-9a-fA-F]{4}|[0-9a-fA-F]{8})$/.test(hexTrim);
    if (HEX_LITERAL_RE.test(hexTrim) && (alpha >= 0.999999 || (hexHasAlpha && !hasOwn(val, "alpha")))) {
      return hexTrim;
    }
  }
  const cs = String(val.colorSpace || "").trim().toLowerCase();
  const comps = Array.isArray(val.components) ? val.components : [];
  if (comps.length !== 3) return null;
  const fmtComp = (c) => (c === "none" ? "none" : String(c));
  const fmtPct = (c) => (c === "none" ? "none" : `${c}%`);
  const alphaSuffix = alpha < 0.999999 ? ` / ${alpha}` : "";
  if (cs === "oklch" || cs === "oklab" || cs === "lab" || cs === "lch") {
    return `${cs}(${fmtComp(comps[0])} ${fmtComp(comps[1])} ${fmtComp(comps[2])}${alphaSuffix})`;
  }
  if (cs === "hsl" || cs === "hwb") {
    return `${cs}(${fmtComp(comps[0])} ${fmtPct(comps[1])} ${fmtPct(comps[2])}${alphaSuffix})`;
  }
  const cssSpace =
    cs === "srgb-linear" ||
    cs === "display-p3" ||
    cs === "a98-rgb" ||
    cs === "prophoto-rgb" ||
    cs === "rec2020" ||
    cs === "xyz-d65" ||
    cs === "xyz-d50" ||
    cs === "srgb"
      ? cs
      : cs === "xyz"
      ? "xyz-d65"
      : null;
  if (!cssSpace) return null;
  return `color(${cssSpace} ${fmtComp(comps[0])} ${fmtComp(comps[1])} ${fmtComp(comps[2])}${alphaSuffix})`;
}

/**
 * Every node of a token map that is not a group, as `{ kind, key, keys, value }`: `key` is the token's name, `keys` are
 * the source keys down to its value (with `$value` / `value`), `kind` is `leaf`, `empty` or `invalid` (with a
 * `reason`). In a group, metadata is a `$`-prefixed name, `extensions`, or a metadata name that holds prose; a role
 * called `title` or `label` that holds a color is a role. The map itself is always a group.
 */
export function walkTokenNodes(obj, key = "", keys = [], out = [], depth = 0) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  if (depth > MAX_TOKEN_NESTING_DEPTH) {
    out.push({ kind: "invalid", key, keys, value: obj, reason: `nested deeper than ${MAX_TOKEN_NESTING_DEPTH} levels, which DSAF does not read` });
    return out;
  }
  for (const [k, raw] of Object.entries(obj)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    if (TOKEN_META_KEY_RE.test(k) && (k.startsWith("$") || /^extensions$/i.test(k) || !holdsTokenValue(raw))) continue;
    const name = key ? `${key}.${k}` : k;
    const node = classifyTokenNode(raw);
    const valueKeys = [...keys, k, ...node.suffix.split(".").slice(1)];
    if (node.kind === "group") walkTokenNodes(node.value, name, valueKeys, out, depth + 1);
    else out.push({ kind: node.kind, key: name, keys: valueKeys, value: node.value });
    for (const s of node.strays) {
      out.push({
        kind: "invalid",
        key: `${name}.${s.keys.join(".")}`,
        keys: [...keys, k, ...s.keys],
        value: s.value,
        reason: `next to $value, where only metadata can stand, so no token is read from it; move it out of ${name}`,
      });
    }
  }
  return out;
}

export const flattenTokenLeaves = (obj) => walkTokenNodes(obj).filter((n) => n.kind === "leaf");

function buildModeColorEntries(colorsObj, keyLineMap) {
  const flatEntries = flattenTokenLeaves(colorsObj);
  const lightEntries = new Map();
  const darkEntries = new Map();
  const defaultEntries = new Map();

  let hasLightOrDark = false;
  for (const { key: k, value: rawItem, keys } of flatEntries) {
    const rawVal = isDtcgColorObject(rawItem) ? dtcgColorObjectToCssString(rawItem) : rawItem;
    if (typeof rawVal !== "string") continue;
    const raw = rawVal.trim();
    if (!raw) continue;
    const lowK = k.toLowerCase();
    const line = keyLineMap.get(["colors", ...keys].join(".")) || keyLineMap.get(`colors.${k}`) || 1;
    const entry = { key: k, raw, line, problem: designMdColorProblem(raw) };

    if (/\blight-dark\s*\(/i.test(raw)) {
      hasLightOrDark = true;
      lightEntries.set(lowK, entry);
      darkEntries.set(lowK, entry);
      continue;
    }

    if (lowK.startsWith("dark.")) {
      hasLightOrDark = true;
      darkEntries.set(lowK.slice(5), entry);
    } else if (lowK.startsWith("dark-")) {
      hasLightOrDark = true;
      darkEntries.set(lowK.slice(5), entry);
    } else if (lowK.startsWith("light.")) {
      hasLightOrDark = true;
      lightEntries.set(lowK.slice(6), entry);
    } else if (lowK.startsWith("light-")) {
      hasLightOrDark = true;
      lightEntries.set(lowK.slice(6), entry);
    } else {
      defaultEntries.set(lowK, entry);
    }
  }

  if (!hasLightOrDark) {
    return [{ mode: "default", map: defaultEntries }];
  }

  const effLight = new Map(defaultEntries);
  for (const [k, v] of lightEntries.entries()) effLight.set(k, v);

  const modes = [{ mode: "light", map: effLight }];
  if (darkEntries.size > 0) {
    // What dark does not set, it takes from the entries without a mode, as the exports write it.
    modes.push({ mode: "dark", map: darkEntries, inherited: defaultEntries });
  }
  return modes;
}

function lookupColorCandidate(modeMap, candidates, mode) {
  for (const cand of candidates) {
    const variations = [cand, cand.replace(/-/g, "."), cand.replace(/\./g, "-")];
    for (const v of variations) {
      if (modeMap.has(v)) {
        const entry = modeMap.get(v);
        // An invalid color (dsaf/design-md-invalid-color) holds this role: skip the pair rather than measure garbage or
        // silently fall through to another candidate the author did not mean.
        if (entry.problem) return { ...entry, invalid: true };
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
    floorOnFail: true,
    largeOrUi: false,
  },
  {
    name: "ink-muted-on-canvas",
    label: "Muted Ink on Canvas",
    fgCandidates: ["ink-muted", "text-secondary", "text-muted", "muted-foreground", "fg-muted", "ink-secondary"],
    bgCandidates: ["canvas", "bg", "background", "surface", "surface-default", "bg-canvas", "page"],
    minWcag: 4.5,
    floorOnFail: true,
    largeOrUi: false,
  },
  {
    name: "ink-subtle-on-canvas",
    label: "Subtle Ink on Canvas",
    fgCandidates: ["ink-subtle", "text-tertiary", "text-subtle", "subtle-foreground", "fg-subtle", "ink-tertiary"],
    bgCandidates: ["canvas", "bg", "background", "surface", "surface-default", "bg-canvas", "page"],
    minWcag: 3.0,
    floorOnFail: true,
    largeOrUi: true,
  },
  {
    name: "on-primary-on-primary",
    label: "On-Primary on Primary",
    fgCandidates: ["on-primary", "primary-foreground", "primary-ink", "text-on-primary", "on-brand"],
    bgCandidates: ["primary", "brand", "brand-primary", "accent", "interactive-primary"],
    minWcag: 4.5,
    floorOnFail: true,
    largeOrUi: false,
  },
  {
    name: "primary-on-canvas",
    label: "Primary on Canvas",
    fgCandidates: ["primary", "brand", "brand-primary", "accent", "interactive-primary"],
    bgCandidates: ["canvas", "bg", "background", "surface", "surface-default", "bg-canvas", "page"],
    minWcag: 4.5,
    floorOnFail: true,
    largeOrUi: false,
  },
  {
    name: "error-on-canvas",
    label: "Error on Canvas",
    fgCandidates: ["error", "danger", "destructive", "status-error", "text-error", "fg-error"],
    bgCandidates: ["canvas", "bg", "background", "surface", "surface-default", "bg-canvas", "page"],
    minWcag: 4.5,
    floorOnFail: true,
    largeOrUi: false,
  },
  {
    name: "success-on-canvas",
    label: "Success on Canvas",
    fgCandidates: ["success", "positive", "status-success", "text-success", "fg-success"],
    bgCandidates: ["canvas", "bg", "background", "surface", "surface-default", "bg-canvas", "page"],
    minWcag: 4.5,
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
      const [ownFg, ownBg] = [spec.fgCandidates, spec.bgCandidates].map((candidates) => lookupColorCandidate(bucket.map, candidates, mode));
      if (!ownFg && !ownBg) continue; // Two inherited colors are a pair of the light mode.
      const fg = ownFg ?? lookupColorCandidate(bucket.inherited ?? new Map(), spec.fgCandidates, mode);
      const bg = ownBg ?? lookupColorCandidate(bucket.inherited ?? new Map(), spec.bgCandidates, mode);
      if (!fg || !bg || fg.invalid || bg.invalid) continue;
      if (fg.key === bg.key) continue;
      const sig = `${mode}|${spec.name}|${fg.key}|${bg.key}`;
      if (seenPairs.has(sig)) continue;
      seenPairs.add(sig);

      const bgRgb = compositeOver(bg.rgba, baseFallbackBg);
      const fgRgb = compositeOver(fg.rgba, bgRgb);
      const wcagRatio = contrastRatio(fgRgb, bgRgb);
      const wcagPassNormal = wcagRatio >= 4.5;
      const wcagPassLargeOrUi = wcagRatio >= 3.0;
      const passed = wcagRatio >= spec.minWcag;

      checks.push({
        pair: spec.name,
        label: spec.label,
        mode,
        fgKey: fg.key,
        bgKey: bg.key,
        fgHex: fg.hex,
        bgHex: bg.hex,
        wcagRatio,
        requiredWcag: spec.minWcag,
        largeOrUi: spec.largeOrUi,
        wcagPassNormal,
        wcagPassLargeOrUi,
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
  const darkColors = buildModeColorEntries(parsed.colors, parsed.keyLineMap).find((b) => b.mode === "dark")?.map;
  for (const [name, props] of Object.entries(comps)) {
    if (!props || typeof props !== "object" || Array.isArray(props)) continue;
    const unwrapPropColor = (p) => {
      if (!hasOwn(props, p)) return "";
      const unwrapped = unwrapDtcgLeaf(props[p]).value;
      const str = isDtcgColorObject(unwrapped) ? dtcgColorObjectToCssString(unwrapped) : unwrapped;
      return typeof str === "string" ? str.trim() : "";
    };
    const fgProp = COMPONENT_FG_PROPS.find((p) => Boolean(unwrapPropColor(p)));
    const bgProp = COMPONENT_BG_PROPS.find((p) => Boolean(unwrapPropColor(p)));
    if (!fgProp || !bgProp) continue;
    const fgRaw = unwrapPropColor(fgProp);
    const bgRaw = unwrapPropColor(bgProp);
    // Values are already alias-resolved, so this also skips a component whose {colors.x} points at an invalid color.
    if (designMdColorProblem(fgRaw) || designMdColorProblem(bgRaw)) continue;
    const rawProps = rawComps && hasOwn(rawComps, name) && rawComps[name] && typeof rawComps[name] === "object" ? rawComps[name] : {};
    const fgRef = typeof rawProps[fgProp] === "string" && /^\{[^}]+\}$/.test(rawProps[fgProp].trim()) ? rawProps[fgProp].trim() : null;
    const bgRef = typeof rawProps[bgProp] === "string" && /^\{[^}]+\}$/.test(rawProps[bgProp].trim()) ? rawProps[bgProp].trim() : null;
    // `{colors.primary}` is `dark.primary` in dark mode; a color that dark does not set stays.
    const darkOf = (ref) => darkColors?.get(/^\{colors\.([^}]+)\}$/.exec(ref ?? "")?.[1].trim().toLowerCase());
    const [darkFg, darkBg] = [fgRef, bgRef].map(darkOf);
    const modes = [/\blight-dark\s*\(/i.test(`${fgRaw} ${bgRaw}`) ? "light" : "default"];
    if ((modes[0] === "light" || darkFg || darkBg) && !darkFg?.problem && !darkBg?.problem) modes.push("dark");
    for (const mode of modes) {
      const isDark = mode === "dark";
      const fgRgba = parseCssColorToRgba((isDark && darkFg?.raw) || fgRaw, mode === "default" ? null : mode);
      const bgRgba = parseCssColorToRgba((isDark && darkBg?.raw) || bgRaw, mode === "default" ? null : mode);
      if (!fgRgba || !bgRgba) continue;
      const baseFallbackBg = mode === "dark" ? [11, 17, 32] : [255, 255, 255];
      const bgRgb = compositeOver(bgRgba, baseFallbackBg);
      const fgRgb = compositeOver(fgRgba, bgRgb);
      const wcagRatio = contrastRatio(fgRgb, bgRgb);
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
        requiredWcag: 4.5,
        largeOrUi: false,
        wcagPassNormal: wcagRatio >= 4.5,
        wcagPassLargeOrUi: wcagRatio >= 3.0,
        passed: wcagRatio >= 4.5,
        floorOnFail: true,
        line: parsed.keyLineMap.get(`components.${name}.${fgProp}`) || parsed.keyLineMap.get(`components.${name}`) || 1,
      });
    }
  }
  return checks;
}

// CSS-wide keywords and currentColor are valid wherever a color is (a component `color: inherit`), though not colors.
const CSS_COLOR_KEYWORDS_OK = new Set(["currentcolor", "inherit", "initial", "unset", "revert", "revert-layer", "none"]);

/**
 * dsaf/design-md-invalid-color: null when `val` is a usable color value, otherwise a short reason. Reuses the DTCG
 * string validator of dsaf/dtcg-invalid-color (hex of 3/4/6/8 digits, CSS color functions, named colors; values that
 * embed a `{ref}` or var() are left to the alias rules). Non-string, non-number values are the caller's business.
 */
export function isDtcgColorObject(val) {
  return Boolean(val && typeof val === "object" && !Array.isArray(val) && (hasOwn(val, "colorSpace") || hasOwn(val, "components")));
}

// Where a map could be a group of roles (not under $value), it is a DTCG color only with a colorSpace or a
// components array: a role named `components` holding a color string keeps its group a group of roles.
export function isDtcgColorInGroup(val) {
  return isDtcgColorObject(val) && (hasOwn(val, "colorSpace") || Array.isArray(val.components));
}

function designMdColorProblem(val) {
  if (typeof val === "number") return `the number ${val} is not a color; quote a hex value and give it a leading #`;
  if (typeof val === "boolean") return `${val} is not a color`;
  if (val === null) return "it has no value";
  if (Array.isArray(val)) return "a list is not a color; give the role one value, or one role for each color";
  if (isDtcgColorObject(val)) return dtcgColorValueProblem(val);
  if (typeof val !== "string") return null;
  const s = val.trim();
  if (CSS_COLOR_KEYWORDS_OK.has(s.toLowerCase())) return null;
  return dtcgColorValueProblem(s);
}

// Color-typed component properties: the contrast pair props plus border colors.
const COMPONENT_COLOR_PROPS = new Set([...COMPONENT_FG_PROPS, ...COMPONENT_BG_PROPS, "borderColor", "border-color"]);
// `background` / `bg` are shorthands: an image, a gradient or several layers are valid CSS but not a single color.
const BG_SHORTHAND_PROPS = new Set(["background", "bg"]);
const NON_COLOR_BG_RE = /\b(?:url|image|image-set|cross-fade|element|(?:repeating-)?(?:linear|radial|conic)-gradient)\s*\(/i;
const hasTopLevelSpace = (s) => {
  let depth = 0;
  for (const ch of s) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && /\s/.test(ch)) return true;
  }
  return false;
};

/**
 * dsaf/design-md-invalid-color: entries of the front-matter `colors` map, and color-typed component properties, whose
 * value is neither a color nor a reference. A `{colors.x}` reference is never reported here (the target is checked
 * itself, and an unresolved one is dsaf/dtcg-unresolved-ref); a reference outside `colors` is reported when it
 * resolves to a value that is not a color. An unquoted `#f7f9fag` is a YAML comment, so the key has no value: that
 * is reported too, from the source line.
 */
function detectInvalidColors(parsed, allLines) {
  const out = [];
  const raw = parsed.rawFrontmatter || {};
  const resolvedRoot = parsed.frontmatter || {};
  const isMap = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
  const lookupLine = (p) => {
    let cur = p;
    while (cur) {
      const hit = parsed.keyLineMap.get(cur);
      if (hit) return hit;
      const dot = cur.lastIndexOf(".");
      if (dot <= 0) break;
      cur = cur.slice(0, dot);
    }
    return null;
  };
  const lineOf = (path, altPath = null) =>
    parsed.keyLineMap.get(path) || (altPath && parsed.keyLineMap.get(altPath)) || lookupLine(path) || (altPath && lookupLine(altPath)) || 1;
  const check = (path, rawVal, resolvedVal, prop, linePath = path) => {
    if (isMap(rawVal) && Object.keys(rawVal).length === 0) {
      // `key: #f7f9fag` unquoted: the parser (like YAML) read the value as a comment.
      const ln = parsed.keyLineMap.get(linePath) || parsed.keyLineMap.get(path);
      const src = ln ? String(allLines[ln - 1] || "") : "";
      const m = /:\s+(#[0-9a-z_-]+)(?:\s+#.*)?\s*$/i.exec(src);
      if (m && !UNQUOTED_HEX_VALUE_RE.test(m[1]) && m[1].length <= 24) {
        out.push({ path, line: ln, value: m[1], reason: "unquoted and not a valid hex color, so YAML reads it as a comment and the key has no value" });
      }
      return;
    }
    if (typeof rawVal === "string") {
      const s = rawVal.trim();
      if (!s) {
        // An unquoted valid hex (`ink: #0f172a`) reaches here as "" (the scalar parser drops it as a comment): not ours.
        const ln = parsed.keyLineMap.get(linePath) || parsed.keyLineMap.get(path);
        if (ln && /:\s+#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})(?:\s+#.*)?\s*$/i.test(String(allLines[ln - 1] || ""))) return;
      }
      const exact = ALIAS_EXACT_RE.exec(s);
      if (exact) {
        // A color is judged where it is defined; prose about one (`{colors.description}`) is not judged anywhere else.
        if (/^colors\./.test(exact[1]) && !(TOKEN_META_KEY_RE.test(exact[1].split(".").pop()) && !holdsTokenValue(resolvedVal))) return;
        if (typeof resolvedVal === "string" && resolvedVal.trim() === s) return; // unresolved: dsaf/dtcg-unresolved-ref
        const unwrappedResolved = unwrapDtcgLeaf(resolvedVal).value;
        const reason =
          typeof unwrappedResolved === "string" ||
          typeof unwrappedResolved === "number" ||
          typeof unwrappedResolved === "boolean" ||
          isDtcgColorObject(unwrappedResolved)
            ? designMdColorProblem(unwrappedResolved)
            : null;
        if (reason) out.push({ path, line: lineOf(linePath, path), value: s, resolved: unwrappedResolved, reason });
        return;
      }
      if (/\{[^{}]+\}/.test(s)) return;
      if (prop && BG_SHORTHAND_PROPS.has(prop) && (NON_COLOR_BG_RE.test(s) || hasTopLevelSpace(s))) return;
    }
    const reason = designMdColorProblem(rawVal);
    if (reason) out.push({ path, line: lineOf(linePath, path), value: rawVal, reason });
  };

  for (const n of isMap(raw.colors) ? walkTokenNodes(raw.colors) : []) {
    const path = ["colors", ...n.keys].join(".");
    if (n.kind === "invalid") {
      out.push({ path, line: lineOf(path), value: n.value, reason: n.reason });
      continue;
    }
    const resolved = classifyTokenNode(n.keys.reduce((node, k) => (isMap(node) && hasOwn(node, k) ? node[k] : undefined), resolvedRoot.colors)).value;
    check(path, n.value, resolved, null);
  }

  const walkComponent = (rawNode, resNode, prefix, depth) => {
    if (depth > 4) return;
    for (const [k, v] of Object.entries(rawNode)) {
      if (DANGEROUS_KEYS.has(k) || v === null || (Array.isArray(v) && !COMPONENT_COLOR_PROPS.has(k))) continue;
      const path = `${prefix}.${k}`;
      const resV = isMap(resNode) ? resNode[k] : undefined;
      if (COMPONENT_COLOR_PROPS.has(k)) {
        const { value: unwrappedRaw, suffix: rawSuffix } = unwrapDtcgLeaf(v);
        const { value: unwrappedRes } = unwrapDtcgLeaf(resV);
        check(path, unwrappedRaw, unwrappedRes, k, rawSuffix ? `${path}${rawSuffix}` : path);
      } else if (isMap(v)) {
        walkComponent(v, resV, path, depth + 1);
      }
    }
  };
  if (isMap(raw.components)) {
    for (const [name, props] of Object.entries(raw.components)) {
      if (!DANGEROUS_KEYS.has(name) && isMap(props)) walkComponent(props, resolvedRoot.components?.[name], `components.${name}`, 0);
    }
  }
  const guessed = parsed.guessedColorRanges || [];
  return out.filter((ic) => !guessed.some(([from, to]) => ic.line >= from && ic.line < to));
}

/** DESIGN.md spec: `colors` should define `primary`. Returns null when present or when no front-matter colors exist. */
function detectMissingPrimaryColor(parsed) {
  const fmColors = parsed.frontmatter?.colors;
  if (!fmColors || typeof fmColors !== "object" || Array.isArray(fmColors)) return null;
  const keys = flattenTokenLeaves(fmColors).map((e) => e.key);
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

const normOmitToken = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const OMITTED_ALIASES = {
  "light-dark-parity": ["light-dark-parity", "light-dark", "dark-mode", "light-dark-mode"],
  "state-tokens": ["state-tokens", "interactive-state-tokens", "states"],
  "prefers-reduced-motion": ["prefers-reduced-motion", "prefers-reduced-motion-contract", "reduced-motion", "motion"],
  "rtl-support": ["rtl-support", "rtl", "rtl-logical-property-support"],
  "focus-ring": ["focus-ring", "focus-ring-focus-visible-contract", "focus-visible"],
  "font-substitutes": ["font-substitutes", "note-on-font-substitutes"],
  "photography-geometry": ["photography-geometry"],
  "whitespace-philosophy": ["whitespace-philosophy"],
  "collapsing-strategy": ["collapsing-strategy"],
  "signature-components": ["signature-components"],
  "known-gaps": ["known-gaps"],
  "iteration-or-agent-guide": ["iteration-or-agent-guide", "iteration-guide", "agent-prompt-guide", "iteration-guide-agent-prompt-guide"],
};

function evaluateCompleteness(parsed, rawText) {
  const flatColorEntries = flattenTokenLeaves(parsed.colors);
  const flatColorKeys = flatColorEntries.map((e) => e.key.toLowerCase());
  const flatColorVals = flatColorEntries.map((e) => {
    const v = isDtcgColorObject(e.value) ? dtcgColorObjectToCssString(e.value) : e.value;
    return v == null ? "" : safeToString(v);
  });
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
  if (parsed.colors && typeof parsed.colors === "object" && !Array.isArray(parsed.colors)) {
    const isPrimKey = (k) => /(?:^|[._-])(?:primitives?|palettes?|scales?|raw)(?:$|[._-])/i.test(k);
    const hasLightObj = Boolean(
      parsed.colors.light &&
        typeof parsed.colors.light === "object" &&
        !Array.isArray(parsed.colors.light) &&
        !isDtcgLeaf(parsed.colors.light)
    );
    const hasDarkObj = Boolean(
      parsed.colors.dark &&
        typeof parsed.colors.dark === "object" &&
        !Array.isArray(parsed.colors.dark) &&
        !isDtcgLeaf(parsed.colors.dark)
    );
    const lightFlat = hasLightObj
      ? Object.fromEntries(flattenTokenLeaves(parsed.colors.light).filter((e) => !isPrimKey(e.key)).map((e) => [e.key, e.value]))
      : Object.fromEntries(
          flatColorEntries
            .filter((e) => !/^dark(?:[._-]|$)/i.test(e.key) && !/^light(?:[._-]|$)/i.test(e.key) && !isPrimKey(e.key))
            .map((e) => [e.key, e.value])
        );
    const darkFlat = hasDarkObj
      ? Object.fromEntries(flattenTokenLeaves(parsed.colors.dark).filter((e) => !isPrimKey(e.key)).map((e) => [e.key, e.value]))
      : Object.fromEntries(
          flatColorEntries
            .filter((e) => /^dark[._-]/i.test(e.key) && !isPrimKey(e.key.replace(/^dark[._-]/i, "")))
            .map((e) => [e.key.replace(/^dark[._-]/i, ""), e.value])
        );
    if (Object.keys(darkFlat).length > 0 && Object.keys(lightFlat).length > 0) {
      for (const [lk, lv] of Object.entries(lightFlat)) {
        if (typeof lv === "string" && /\blight-dark\s*\(/i.test(lv)) continue;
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
  const omittedExact = new Set(Array.isArray(parsed.omitted) ? parsed.omitted.map((x) => safeToString(x).toLowerCase()) : []);
  const omittedNorm = new Set(Array.isArray(parsed.omitted) ? parsed.omitted.map(normOmitToken).filter(Boolean) : []);
  const isOmitted = (id, label) => {
    const lowId = id.toLowerCase();
    const lowLbl = label.toLowerCase();
    if (omittedExact.has(lowId) || omittedExact.has(lowLbl)) return true;
    const normId = normOmitToken(id);
    const normLbl = normOmitToken(label);
    if (omittedNorm.has(normId) || omittedNorm.has(normLbl)) return true;
    const aliases = OMITTED_ALIASES[lowId];
    return Array.isArray(aliases) && aliases.some((a) => omittedNorm.has(a));
  };
  const pushItem = (id, label, passed, detail, count) => {
    if (passed) present.push({ id, label });
    else if (isOmitted(id, label)) omittedList.push({ id, label });
    else missing.push({ id, label, detail, ...(count > 0 ? { count } : {}) });
  };

  pushItem("light-dark-parity", "Light/Dark parity", checks.lightDarkParity.passed, checks.lightDarkParity.detail, missingDarkKeys.length);
  pushItem("state-tokens", "Interactive state tokens (-hover/-focus/-pressed/-disabled)", checks.stateTokens.passed, checks.stateTokens.detail, missingStates.length);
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
    let fenceLen = 0;
    for (const line of String(fileText || "").split("\n")) {
      const tr = line.trim();
      const fm = /^(`{3,}|~{3,})/.exec(tr);
      if (fm) {
        if (!inFence) {
          if (!(fm[1][0] === "`" && tr.slice(fm[1].length).includes("`"))) {
            inFence = true;
            fenceCh = fm[1][0];
            fenceLen = fm[1].length;
            continue;
          }
        } else if (fm[1][0] === fenceCh && fm[1].length >= fenceLen && tr.slice(fm[1].length).trim() === "") {
          inFence = false;
          fenceCh = "";
          fenceLen = 0;
          continue;
        } else {
          continue;
        }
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

function stripInlineCodeSpans(line) {
  if (!line.includes("`")) return line;
  const runs = [];
  const byLen = new Map();
  for (let i = 0; i < line.length; ) {
    if (line[i] === "`") {
      let j = i + 1;
      while (j < line.length && line[j] === "`") j++;
      const len = j - i;
      const idx = runs.length;
      runs.push({ start: i, len });
      if (!byLen.has(len)) byLen.set(len, []);
      byLen.get(len).push(idx);
      i = j;
    } else {
      i++;
    }
  }
  if (runs.length < 2) return line;
  const ptr = new Map();
  let out = "";
  let cursor = 0;
  for (let r = 0; r < runs.length; r++) {
    const open = runs[r];
    if (open.start < cursor) continue;
    const list = byLen.get(open.len);
    let p = ptr.get(open.len) || 0;
    while (p < list.length && list[p] <= r) p++;
    ptr.set(open.len, p);
    if (p < list.length) {
      const closeIdx = list[p];
      const close = runs[closeIdx];
      ptr.set(open.len, p + 1);
      out += line.slice(cursor, open.start) + " ";
      cursor = close.start + close.len;
      r = closeIdx;
    }
  }
  return cursor === 0 ? line : out + line.slice(cursor);
}

function extractMarkdownLinksFromLine(cleanLine) {
  const links = [];
  if (!cleanLine.includes("](") || !cleanLine.includes(")")) return links;
  const len = cleanLine.length;
  const nextWs = new Int32Array(len + 1);
  nextWs[len] = len;
  for (let k = len - 1; k >= 0; k--) {
    nextWs[k] = /\s/.test(cleanLine[k]) ? k : nextWs[k + 1];
  }
  const closeOfOpen = new Int32Array(len);
  closeOfOpen.fill(-1);
  const depthArr = new Int32Array(len + 1);
  const openStack = [];
  let depth = 0;
  for (let k = 0; k < len; k++) {
    depthArr[k] = depth;
    const ch = cleanLine[k];
    if (ch === "(") {
      openStack.push(k);
      depth++;
    } else if (ch === ")") {
      depth--;
      if (openStack.length > 0) {
        closeOfOpen[openStack.pop()] = k;
      }
    }
  }
  depthArr[len] = depth;

  let lastOpen = -1;
  let lastClose = -1;
  let cachedTitleP = -1;
  let cachedTitleClose = -1;
  for (let ci = 0; ci < len; ci++) {
    const ch = cleanLine[ci];
    if (ch === "[") {
      lastOpen = ci;
    } else if (ch === "]") {
      if (cleanLine[ci + 1] === "(" && lastOpen !== -1 && lastOpen > lastClose && ci - lastOpen > 1) {
        const openPos = ci + 1;
        const ws = nextWs[ci + 2];
        const directClose = closeOfOpen[openPos];
        let href = "";
        let closeParen = -1;
        if (directClose !== -1 && directClose < ws) {
          href = cleanLine.slice(ci + 2, directClose);
          closeParen = directClose;
        } else if (ws < len && depthArr[ws] === depthArr[openPos] + 1) {
          href = cleanLine.slice(ci + 2, ws);
          if (ws === cachedTitleP) {
            closeParen = cachedTitleClose;
          } else {
            let q = ws;
            while (q < len && /\s/.test(cleanLine[q])) q++;
            if (q > ws && (cleanLine[q] === '"' || cleanLine[q] === "'")) {
              const quote = cleanLine[q++];
              const endQuote = cleanLine.indexOf(quote, q);
              q = endQuote === -1 ? len : endQuote + 1;
            }
            closeParen = q < len && cleanLine[q] === ")" ? q : -1;
            cachedTitleP = ws;
            cachedTitleClose = closeParen;
          }
        }
        if (href && closeParen !== -1) {
          links.push({ href: href.trim(), closeParen });
          lastClose = closeParen;
          ci = closeParen;
          continue;
        }
      }
      lastClose = ci;
    }
  }
  return links;
}

function validateExternalRefs(fileAbs, rawText, opts = {}) {
  const errors = [];
  const realFn = realpathSync.native || realpathSync;
  const rootAbs = resolve(opts.rootDir || opts.containmentRoot || dirname(fileAbs));
  const rootReal = realFn(rootAbs);
  let fileReal = fileAbs;
  try {
    fileReal = realFn(fileAbs);
  } catch {
    fileReal = resolve(fileAbs);
  }
  const ci = process.platform === "darwin" || process.platform === "win32";
  const visitKey = (p) => (ci ? p.toLowerCase() : p);
  const isContained = (candReal) => {
    const rel = relative(ci ? rootReal.toLowerCase() : rootReal, ci ? candReal.toLowerCase() : candReal);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };

  const queue = [{ abs: fileReal, text: rawText }];
  const visitedFiles = new Set([visitKey(fileReal)]);
  const anchorCache = new Map();
  const getAnchors = (targetAbs, text) => {
    const key = visitKey(targetAbs);
    if (!anchorCache.has(key)) {
      anchorCache.set(key, collectAnchorsFromText(text, /\.html?$/i.test(targetAbs)));
    }
    return anchorCache.get(key);
  };

  const extractLinksOutsideFences = (text) => {
    const links = [];
    const lines = String(text || "").split("\n");
    let inFence = false;
    let fenceCh = "";
    let fenceLen = 0;
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      const tr = line.trim();
      const fm = /^(`{3,}|~{3,})/.exec(tr);
      if (fm) {
        if (!inFence) {
          if (!(fm[1][0] === "`" && tr.slice(fm[1].length).includes("`"))) {
            inFence = true;
            fenceCh = fm[1][0];
            fenceLen = fm[1].length;
            continue;
          }
        } else if (fm[1][0] === fenceCh && fm[1].length >= fenceLen && tr.slice(fm[1].length).trim() === "") {
          inFence = false;
          fenceCh = "";
          fenceLen = 0;
          continue;
        } else {
          continue;
        }
      }
      if (inFence) continue;
      const cleanLine = stripInlineCodeSpans(line);
      for (const lnk of extractMarkdownLinksFromLine(cleanLine)) {
        links.push({ href: lnk.href, line: li + 1 });
      }
    }
    return links;
  };

  let inspectedCount = 0;
  while (queue.length > 0 && inspectedCount < MAX_EXTERNAL_FILES) {
    const cur = queue.shift();
    inspectedCount++;
    const curRel = slashPath(relative(rootReal, cur.abs)) || basename(cur.abs);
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
      const [rawTargetWithQuery, rawFrag] = href.split("#");
      const rawTarget = rawTargetWithQuery.split("?")[0];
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
      let targetStat;
      try {
        targetStat = statSync(targetReal);
      } catch {
        errors.push({ file: curRel, line: lnk.line, href, reason: `Cannot stat referenced file '${rawTarget}'.` });
        continue;
      }
      if (targetStat.isFile() && /\.(?:md|mdx|mdown|markdown|html?)$/i.test(targetReal)) {
        if (targetStat.size > 5_000_000) {
          errors.push({ file: curRel, line: lnk.line, href, reason: `Referenced file '${rawTarget}' exceeds 5 MB limit.` });
          continue;
        }
        let targetText;
        try {
          const decoded = decodeSourceBytes(readFileSync(targetReal));
          if (typeof decoded !== "string") {
            errors.push({ file: curRel, line: lnk.line, href, reason: `Cannot read referenced file '${rawTarget}'.` });
            continue;
          }
          targetText = decoded.replace(/^\uFEFF/, "");
        } catch {
          errors.push({ file: curRel, line: lnk.line, href, reason: `Cannot read referenced file '${rawTarget}'.` });
          continue;
        }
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
        const targetVisitKey = visitKey(targetReal);
        if (/\.(?:md|mdx|mdown|markdown)$/i.test(targetReal) && !visitedFiles.has(targetVisitKey) && visitedFiles.size < MAX_EXTERNAL_FILES) {
          visitedFiles.add(targetVisitKey);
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
  const flatColors = flattenTokenLeaves(parsed.colors);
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

  for (const { key: k, value: rawVal, keys } of flatColors) {
    const isColorLeaf = typeof rawVal === "string" || (isDtcgColorObject(rawVal) && !dtcgColorValueProblem(rawVal));
    if (!isColorLeaf || isPrimKey(k)) continue;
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
    const line = parsed.keyLineMap.get(["colors", ...keys].join(".")) || parsed.keyLineMap.get(`colors.${k}`) || 1;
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

// The canonical subject opens the title, after words that only qualify it: `## Discolored print proofs` and
// `## Migrating old components` are custom sections, which must not be moved as if they were Colors or Components.
const canonicalTitleRe = (subject) =>
  new RegExp(`^(?:(?:a|the|our|note|on|core|base|brand|design|global|semantic|verified|visual|light|dark|mode|theme|ui|system|product)\\s+)*(?:${subject})\\b`, "i");
const CANONICAL_SECTION_RANKS = [
  { rank: 0, re: canonicalTitleRe("contrast\\s+(?:matrix|audit)|visual\\s+theme|atmosphere|overview|colors?|palette") },
  { rank: 1, re: canonicalTitleRe("light\\s*&?\\s*dark|(?:interactive\\s+)?state\\s+contract|surface\\s+roles?") },
  { rank: 2, re: canonicalTitleRe("font\\s+substitutes?|typography") },
  { rank: 3, re: canonicalTitleRe("photography\\s+geometry|imagery|media\\s+geometry") },
  { rank: 4, re: canonicalTitleRe("whitespace\\s+philosophy|spacing|spatial") },
  { rank: 5, re: canonicalTitleRe("collapsing\\s+strategy|responsive|breakpoints?") },
  { rank: 6, re: canonicalTitleRe("signature\\s+components?|components?") },
  { rank: 7, re: canonicalTitleRe("known\\s+gaps?") },
  { rank: 8, re: canonicalTitleRe("iteration\\s+guide|agent\\s+prompt\\s+guide") },
];

function classifySectionRank(title) {
  // Numbering, emoji or other decoration before the first letter is not part of the subject.
  const clean = String(title || "").replace(/^[^\p{L}]+/u, "");
  return CANONICAL_SECTION_RANKS.find((spec) => spec.re.test(clean))?.rank ?? null;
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
 * A custom (non-canonical) section travels with the canonical section before it. Returns `refused: true`
 * and the text unchanged when an HTML comment or code fence is left open and sections would move, since moving
 * the section that opens it would hide or swallow the sections after it. Sections already in order are not refused
 * and come back byte-identical.
 */
export function fixSectionOrderDetailed(markdownText) {
  const rawText = String(markdownText || "");
  const eol = rawText.includes("\r\n") ? "\r\n" : "\n";
  // A leading BOM is kept through a reorder (and must not hide frontmatter from splitFrontmatter).
  const bom = rawText.startsWith("\uFEFF") ? "\uFEFF" : "";
  const src = rawText.slice(bom.length).replace(/\r\n/g, "\n");
  const { bodyText } = splitFrontmatter(src);
  const lines = bodyText.split("\n");
  const { headingAt, unterminatedComment, unterminatedFence } = scanMarkdownHeadingLines(lines);
  const groups = [];
  const preamble = [];
  let current = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const hm = headingAt[i];
    if (hm && hm.level === 2) {
      const rank = classifySectionRank(stripTrailingHeadingHashes(hm.text));
      if (rank !== null || !current) {
        // A custom section before any canonical one keeps its place at the front (rank -1).
        current = { rank: rank === null ? -1 : rank, idx: groups.length, lines: [line] };
        groups.push(current);
        continue;
      }
    }
    if (current) current.lines.push(line);
    else preamble.push(line);
  }

  const sorted = [...groups].sort((a, b) => a.rank - b.rank || a.idx - b.idx);
  // Sections already in order: nothing moves, so the text stays byte-identical (no refusal, no newline or
  // frontmatter normalisation) and an in-order DESIGN.md is never rewritten.
  if (sorted.every((g, k) => g.idx === k)) return { text: rawText, refused: false, reason: null };
  if (unterminatedComment || unterminatedFence) {
    return {
      text: rawText,
      refused: true,
      reason: unterminatedComment ? "unterminated HTML comment" : "unterminated code fence",
    };
  }
  const bodyOut = [...preamble, ...sorted.flatMap((s) => s.lines)].join("\n");
  const finish = (txt) => {
    const out = txt.endsWith("\n") ? txt : txt + "\n";
    return bom + (eol === "\r\n" ? out.replace(/\n/g, "\r\n") : out);
  };
  // The frontmatter is copied as written, with its own terminator (`---` or `...`).
  return { text: finish(src.slice(0, src.length - bodyText.length) + bodyOut), refused: false, reason: null };
}

export function fixSectionOrder(markdownText) {
  return fixSectionOrderDetailed(markdownText).text;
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
  const decoded = decodeSourceBytes(readFileSync(fileAbs));
  if (typeof decoded !== "string") {
    throw new Error(`DESIGN.md contains binary or unreadable content: ${fileAbs}`);
  }
  return decoded.replace(/^\uFEFF/, "");
}

/**
 * Audit r13-9: the text a --fix-order rewrite may write back, or a thrown Error (exit 2) when the bytes are not valid
 * UTF-8. A leading UTF-8 BOM is kept as "\uFEFF"; a UTF-16 BOM or any invalid sequence is refused, since writing the
 * decoded text back as UTF-8 would re-encode the file or replace bytes with U+FFFD.
 */
function decodeStrictUtf8ForRewrite(bytes, fileAbs) {
  const buf = Buffer.from(bytes);
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    throw new Error(`Section reorder refused: ${fileAbs} is UTF-16 encoded; --fix-order rewrites UTF-8 files only. Convert it to UTF-8, or reorder the sections by hand.`);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    throw new Error(`Section reorder refused: ${fileAbs} is not valid UTF-8; --fix-order rewrites UTF-8 files only. Convert it to UTF-8, or reorder the sections by hand.`);
  }
  if (text.includes("\u0000")) {
    throw new Error(`Section reorder refused: ${fileAbs} contains NUL bytes (binary or UTF-16 without a BOM); --fix-order rewrites UTF-8 text files only.`);
  }
  return text;
}

export function auditDesignMd(targetPath, opts = {}) {
  const fileAbs = resolveDesignMdTarget(targetPath, opts);
  const rawText = readDesignMdBounded(fileAbs);
  const parsed = parseDesignMd(rawText);
  const contrastChecks = [...evaluateContrastPairs(parsed), ...evaluateComponentContrastPairs(parsed)];
  const missingPrimary = detectMissingPrimaryColor(parsed);
  const invalidColors = detectInvalidColors(parsed, String(rawText || "").replace(/\r\n/g, "\n").replace(/^﻿/, "").split("\n"));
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
      if (entry.problem) continue;
      const rgba = parseCssColorToRgba(entry.raw, bucket.mode === "default" ? null : bucket.mode);
      if (rgba && (rgba[3] ?? 1) >= 0.85) {
        cvdInputs.push({ key: lowK, rgb: [rgba[0], rgba[1], rgba[2]], hex: rgbaToHex(rgba), line: entry.line || 1, mode: bucket.mode });
      }
    }
  }
  const cvdCheck = evaluateCvdPaletteDistinctness(cvdInputs);

  const canonForDisplay = (p) => {
    const absP = resolve(p);
    try {
      return (realpathSync.native || realpathSync)(absP);
    } catch {
      return absP;
    }
  };
  const displayFile = opts.rootDir
    ? slashPath(relative(canonForDisplay(opts.rootDir), canonForDisplay(fileAbs))) || basename(fileAbs)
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
  const showVal = (v) => {
    if (typeof v === "string") return JSON.stringify(v.length > 80 ? `${v.slice(0, 77)}...` : v);
    const s = Array.isArray(v) ? `[${v.map(showVal).join(", ")}]` : safeToString(v);
    return s.length > 80 ? `${s.slice(0, 77)}...` : s;
  };
  for (const ic of invalidColors) {
    const via = ic.resolved !== undefined ? `, which resolves to ${showVal(ic.resolved)}` : "";
    findings.push({
      file: displayFile,
      line: ic.line || 1,
      ruleId: "dsaf/design-md-invalid-color",
      tier: "floor",
      severity: "error",
      path: ic.path,
      message: `Invalid color at '${ic.path}': ${showVal(ic.value)}${via} (${ic.reason}). Expected a hex color such as "#1d4ed8" (3, 4, 6 or 8 digits), a CSS color function such as rgb(), hsl() or oklch(), a named color, or a {colors.x} reference. Contrast checks that use it are skipped.`,
    });
  }
  for (const dk of parsed.duplicateKeys) {
    const parent = dk.path.includes(".") ? dk.path.slice(0, dk.path.lastIndexOf(".")) : "";
    const where = dk.firstLine === dk.line ? "earlier on the same line" : `first defined at line ${dk.firstLine}`;
    findings.push({
      file: displayFile,
      line: dk.line || 1,
      ruleId: "dsaf/design-md-duplicate-key",
      tier: "reflex",
      severity: "warning",
      path: dk.path,
      message: `Duplicate key '${dk.key}' in ${parent ? `'${parent}'` : "the YAML root"} (${where}). YAML forbids a key twice in one mapping and parsers disagree on which value wins (this audit keeps the last); remove or rename one of them.`,
    });
  }
  for (const td of parsed.tableDuplicates) {
    findings.push({
      file: displayFile,
      line: td.line || 1,
      ruleId: "dsaf/design-md-duplicate-key",
      tier: "reflex",
      severity: "warning",
      message: `Color '${td.label}' is defined twice in the same table: ${td.hex} here and ${td.firstHex} at line ${td.firstLine}. Keep one value or give the second row its own name.`,
    });
  }
  for (const uh of parsed.unquotedHexColors) {
    findings.push({
      file: displayFile,
      line: uh.line || 1,
      ruleId: "dsaf/design-md-unquoted-hex",
      tier: "reflex",
      severity: "warning",
      path: uh.path,
      message: `Unquoted hex color at '${uh.path}': ${uh.value}. YAML reads an unquoted ' #' as the start of a comment, so other DESIGN.md tools see no value here; DSAF reads it as ${uh.value}. Write it quoted: "${uh.value}".`,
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
      ...(c.component ? { component: c.component } : {}),
      message: c.component
        ? `DESIGN.md component contrast fail (${c.mode}): component '${c.component}' ${c.fgKey.split(".").pop()} ${c.fgRef ? `${c.fgRef} ` : ""}(${c.fgHex}) on ${c.bgKey.split(".").pop()} ${c.bgRef ? `${c.bgRef} ` : ""}(${c.bgHex}) = ${c.wcagRatio}:1 (< ${c.requiredWcag}:1 WCAG 2.2 AA).`
        : `DESIGN.md contrast fail (${c.mode}): '${c.fgKey}' (${c.fgHex}) on '${c.bgKey}' (${c.bgHex}) = ${c.wcagRatio}:1 (< ${c.requiredWcag}:1 WCAG 2.2).`,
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
      message: cvdIndistinctMessage(cf),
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
      ...(gap.count > 0 ? { defectCount: gap.count } : {}),
      message: `DESIGN.md incomplete (DSAF extension beyond the DESIGN.md spec; --spec-only skips it): ${gap.detail}`,
    });
  }

  const floorFindings = findings.filter((f) => f.tier === "floor").length;
  const reflexFindings = findings.filter((f) => f.tier === "reflex").length;
  const finishFindings = findings.filter((f) => f.tier === "finish").length;
  // An experimental rule reports at its tier but does not fail the audit (dsaf/design-md-invalid-color for now).
  const blockingFloor = findings.filter((f) => f.tier === "floor" && RULE_METADATA[f.ruleId]?.maturity !== "experimental").length;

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
      // Deprecated in dsaf-design-md/1: APCA is no longer computed; kept at 0 until the next schema major removes the key.
      apcaWarnings: 0,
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
      passed: blockingFloor === 0,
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
    passed: blockingFloor === 0,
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

  lines.push("## Semantic Contrast Audit (WCAG 2.2)", "");
  if (report.contrast.checks.length === 0) {
    lines.push("_No semantic foreground/background color pairs found to evaluate._", "");
  } else {
    lines.push(
      "| Pair | Mode | Foreground | Background | WCAG 2.2 | Status |",
      "|---|---|---|---|---:|---|"
    );
    for (const c of report.contrast.checks) {
      const status = c.passed ? "PASS" : `FAIL (< ${c.requiredWcag}:1)`;
      lines.push(
        `| ${escMdProseCell(c.label)} | ${escMdProseCell(c.mode)} | ${formatMdCodeSpan(c.fgKey, true)} (${formatMdCodeSpan(c.fgHex, true)}) | ${formatMdCodeSpan(c.bgKey, true)} (${formatMdCodeSpan(c.bgHex, true)}) | ${c.wcagRatio.toFixed(2)}:1 | ${status} |`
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
  return JSON.stringify(safeToString(val));
}

export function generateContrastVerifiedDesignMd(opts = {}) {
  const optStr = (v, fallback) => {
    const s = (v == null ? "" : safeToString(v)).trim();
    return s || fallback;
  };
  const name = optStr(opts.name, "DSAF Reference Design System");
  const version = optStr(opts.version, DESIGN_MD_VERSION);
  const stack = optStr(opts.stack, "tailwind");
  const mode = optStr(opts.mode, "C").toUpperCase();
  const description = optStr(
    opts.description,
    `Contrast-verified design contract (${stack}, Mode ${mode}) governing semantic tokens, interactive states, motion/RTL/focus invariants, and 7 design-intent specifications.`
  );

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

  // Compute verified WCAG contrast rows directly from the configured colors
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
      const ratio = contrastRatio(compositeOver(fgRgba, bgRgba), bgRgba).toFixed(2);
      verifyRows.push(
        `| ${label} | ${modeLabel} | \`${palette[fgKey]}\` | \`${palette[bgKey]}\` | ${ratio}:1 (req ${req}) |`
      );
    }
  }

  const safeYamlKey = (k) => (/^[A-Za-z0-9_.-]+$/.test(safeToString(k)) ? safeToString(k) : yamlStr(k));
  const flatPrim = (obj) =>
    Object.entries(flattenCategory(obj, ""))
      .filter(([, v]) => v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean");
  const safeMdHeadingName = String(name || "Design System").replace(/[\r\n\u0000-\u001f\u007f-\u009f]+/g, " ").trim() || "Design System";
  const safeMdDesc = String(description || "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]+/g, " ").replace(/^(---|\.\.\.)(?=\s|$)/gm, "\\$1");
  const lines = [
    "---",
    `version: ${yamlStr(version)}`,
    `name: ${yamlStr(name)}`,
    `description: ${yamlStr(description)}`,
    "colors:",
    ...flatPrim(lightColors).map(([k, v]) => `  ${safeYamlKey(k)}: ${yamlStr(v)}`),
    "  dark:",
    ...flatPrim(darkColors).map(([k, v]) => `    ${safeYamlKey(k)}: ${yamlStr(v)}`),
    "typography:",
    ...flatPrim(typography).map(([k, v]) => `  ${safeYamlKey(k)}: ${typeof v === "number" ? v : yamlStr(v)}`),
    "rounded:",
    ...flatPrim(rounded).map(([k, v]) => `  ${safeYamlKey(k)}: ${yamlStr(v)}`),
    "spacing:",
    ...flatPrim(spacing).map(([k, v]) => `  ${safeYamlKey(k)}: ${yamlStr(v)}`),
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
    `# ${safeMdHeadingName}`,
    "",
    safeMdDesc,
    "",
    "## 1. Verified Contrast Matrix (WCAG 2.2 AA)",
    "",
    "| Pair | Mode | Foreground | Background | WCAG 2.2 |",
    "|---|---|---|---|---:|",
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
    "- Any text placed over imagery or gradients must sit on a contrast scrim guaranteeing >= 4.5:1 WCAG 2.2 AA across the worst-case pixel region.",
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
    `- **Canvas**: \`${safeToString(lightColors.canvas)}\` (dark \`${safeToString(darkColors.canvas)}\`)`,
    `- **Surface**: \`${safeToString(lightColors.surface)}\` (dark \`${safeToString(darkColors.surface)}\`)`,
    `- **Ink**: \`${safeToString(lightColors.ink)}\` (dark \`${safeToString(darkColors.ink)}\`)`,
    `- **Ink Muted**: \`${safeToString(lightColors["ink-muted"])}\` (dark \`${safeToString(darkColors["ink-muted"])}\`)`,
    `- **Ink Subtle**: \`${safeToString(lightColors["ink-subtle"])}\` (dark \`${safeToString(darkColors["ink-subtle"])}\`)`,
    `- **Primary**: \`${safeToString(lightColors.primary)}\` (dark \`${safeToString(darkColors.primary)}\`)`,
    `- **On Primary**: \`${safeToString(lightColors["on-primary"])}\` (dark \`${safeToString(darkColors["on-primary"])}\`)`,
    `- **Error**: \`${safeToString(lightColors.error)}\` (dark \`${safeToString(darkColors.error)}\`)`,
    `- **Success**: \`${safeToString(lightColors.success)}\` (dark \`${safeToString(darkColors.success)}\`)`,
    "- Use semantic token bindings exclusively; honor `-hover`, `-focus`, `-pressed`, `-disabled` states, `prefers-reduced-motion`, RTL logical properties, and `:focus-visible` focus rings.",
    "",
  ];

  return lines.join("\n");
}

const UNRESOLVED_REF_RE = /\{[^{};\\]+\}/g;
const hasUnresolvedRef = (v) => (Array.isArray(v) ? v : [v]).some((x) => typeof x === "string" && x.search(UNRESOLVED_REF_RE) !== -1);
/** Why an entry of buildModeColorEntries cannot be exported, or null. */
const colorExportProblem = (entry) => entry.problem || (hasUnresolvedRef(entry.raw) ? "a reference that does not resolve" : null);

/** The leaves of `spacing`, `rounded` or `typography` that an export writes. */
const exportableLeaves = (category) => flattenTokenLeaves(category).filter((e) => !hasUnresolvedRef(e.value));
/** The entries of those that it leaves out. */
const listUnexportedLeaves = (parsed) =>
  ["spacing", "rounded", "typography"].flatMap((name) =>
    flattenTokenLeaves(parsed[name])
      .filter((e) => hasUnresolvedRef(e.value))
      .map((e) => ({ path: `${name}.${e.key}`, value: safeToString(e.value).slice(0, 80), reason: "a reference that does not resolve" }))
  );

/** The `colors` entries an export leaves out, with the reason: a build must not ship them, nor lose them unnoticed. */
function listUnexportedColors(parsed, rawText) {
  const sourceReasons = new Map(detectInvalidColors(parsed, String(rawText).replace(/\r\n/g, "\n").split("\n")).map((ic) => [ic.path, ic.reason]));
  const out = [];
  for (const n of walkTokenNodes(parsed.colors)) {
    const path = ["colors", ...n.keys].join(".");
    const isColor = typeof n.value === "string" || isDtcgColorObject(n.value);
    const raw = typeof n.value === "string" ? n.value.trim() : "";
    const reason =
      n.kind === "invalid"
        ? n.reason
        : n.kind === "empty"
        ? sourceReasons.get(path) || (TOKEN_META_KEY_RE.test(n.key.split(".").pop()) ? null : "it has no value")
        : isColor
        ? colorExportProblem({ raw, problem: designMdColorProblem(n.value) })
        : designMdColorProblem(n.value) || "not a single color value";
    if (reason) out.push({ path, value: safeToString(n.value).slice(0, 80), reason });
  }
  return out;
}

// What a typography key holds, by the nearest part of its name that says so (`h1.fontSize`, `weights.medium`, `font-sans`).
const TYPOGRAPHY_KINDS = [
  ["fontWeight", /weight/i],
  ["lineHeight", /line[-_]?height|leading/i],
  ["size", /size|scale|spacing|tracking/i],
  ["other", /style|stretch|variant|variation|feature|kerning|transform|decoration/i],
  ["fontFamily", /family|typeface|^[Ff]onts?(?![a-z])/],
];
function typographyKind(key) {
  for (const seg of key.split(".").reverse()) {
    const hit = TYPOGRAPHY_KINDS.find(([, re]) => re.test(seg));
    if (hit) return hit[0];
  }
  return "other";
}

/** A `spacing`, `rounded` or `typography` value as a DTCG token of the type that the value has. DTCG has no type for a keyword (`letterSpacing: normal`): that is a "string". */
function dtcgTokenOf(v, kind = "size") {
  if (isDtcgDimensionObject(v)) return { $type: "dimension", $value: { value: v.value, unit: v.unit.trim() } };
  if (kind === "fontWeight" && dtcgFontWeightValueProblem(v) === null) return { $type: "fontWeight", $value: v };
  if (kind === "fontWeight" && dtcgFontWeightValueProblem(fontWeightNumber(v)) === null) return { $type: "fontWeight", $value: fontWeightNumber(v) };
  if (kind === "fontFamily" && (typeof v === "string" || Array.isArray(v))) return { $type: "fontFamily", $value: v };
  const text = safeToString(v).trim();
  const number = text === "" ? NaN : Number(text);
  if (Number.isFinite(number) && (number !== 0 || kind === "lineHeight")) return { $type: "number", $value: number };
  return { $type: dtcgDimensionValueProblem(text) === null ? "dimension" : "string", $value: text };
}

function buildDesignMdExportObj(parsed, sameName = []) {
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
    if (leaf && hasOwn(cur, leaf)) sameName.push(segs.join("."));
    if (leaf) cur[leaf] = val;
  };

  const colorGroup = {};
  if (lightBucket) {
    for (const [lowK, entry] of lightBucket.map.entries()) {
      if (colorExportProblem(entry)) continue;
      const darkCand = darkBucket?.map?.get(lowK);
      const darkEntry = darkCand && !colorExportProblem(darkCand) ? darkCand : null;
      const tokenObj = {
        $type: "color",
        $value: safeToString(entry.raw),
        ...(darkEntry ? { $extensions: { mode: { dark: safeToString(darkEntry.raw) } } } : {}),
      };
      setNested(colorGroup, normalizeKeySegs(lowK), tokenObj);
    }
  }
  if (darkBucket) {
    for (const [lowK, darkEntry] of darkBucket.map.entries()) {
      if (colorExportProblem(darkEntry) || lightBucket?.map?.has(lowK)) continue;
      setNested(colorGroup, normalizeKeySegs(lowK), {
        $type: "color",
        $value: safeToString(darkEntry.raw),
        $extensions: { mode: { dark: safeToString(darkEntry.raw) } },
      });
    }
  }
  const spacingGroup = {};
  for (const { key: k, value: v } of exportableLeaves(parsed.spacing)) {
    setNested(spacingGroup, normalizeKeySegs(k), dtcgTokenOf(v));
  }
  const roundedGroup = {};
  for (const { key: k, value: v } of exportableLeaves(parsed.rounded)) {
    setNested(roundedGroup, normalizeKeySegs(k), dtcgTokenOf(v));
  }
  const typoGroup = {};
  for (const { key: k, value: v } of exportableLeaves(parsed.typography)) {
    setNested(typoGroup, normalizeKeySegs(k), dtcgTokenOf(v, typographyKind(k)));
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
 * or Tailwind CSS v4 `@theme` (`tailwind-v4`). Colors that are not usable and references that do not resolve are left out; exportDesignMdDetailed names them.
 */
export function exportDesignMd(targetPathOrMarkdown, format = "dtcg", opts = {}) {
  return exportDesignMdDetailed(targetPathOrMarkdown, format, opts).content;
}

/**
 * `exportDesignMd` as `{ content, skipped, sameName }`: `skipped` lists each value left out as `{ path, value, reason }`, and
 * `sameName` the names in this format that more than one key gives.
 */
export function exportDesignMdDetailed(targetPathOrMarkdown, format = "dtcg", opts = {}) {
  const effFormat = format === undefined || format === null ? "dtcg" : format;
  const cleanFmt = String(effFormat).trim().toLowerCase();
  if (!["dtcg", "css", "tailwind-v4"].includes(cleanFmt)) {
    throw new Error(`Unsupported DESIGN.md export format '${format}'. Expected dtcg|css|tailwind-v4.`);
  }
  const rawText = opts.markdown
    ? String(targetPathOrMarkdown || "")
    : readDesignMdBounded(resolveDesignMdTarget(targetPathOrMarkdown, opts));
  const parsed = parseDesignMd(rawText);
  const skipped = [...listUnexportedColors(parsed, rawText), ...listUnexportedLeaves(parsed)];

  const sameName = [];

  if (cleanFmt === "dtcg") {
    return { content: JSON.stringify(buildDesignMdExportObj(parsed, sameName), null, 2) + "\n", skipped, sameName };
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

  const formatCssExportScalar = (v) => (isDtcgDimensionObject(v) ? `${v.value}${v.unit.trim()}` : v);
  const isCssExportScalar = (v) =>
    v == null ||
    typeof v !== "object" ||
    isDtcgDimensionObject(v) ||
    (Array.isArray(v) && v.every((item) => item == null || typeof item !== "object"));
  // DESIGN.md values are repo-controlled and may decode to newlines / ESC: reject unsafe CSS delimiters and emit control chars as CSS escapes.
  const cssVal = (v) => {
    const formatted = formatCssExportScalar(v);
    const rawStr = formatted == null ? "" : safeToString(formatted);
    if (/[;{}\\]|\/\*|\*\//.test(rawStr)) {
      throw new Error(`Cannot export DESIGN.md CSS value containing unsafe CSS delimiters (${rawStr.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 60)}).`);
    }
    return rawStr.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (ch) => `\\${ch.charCodeAt(0).toString(16)} `);
  };
  // cssVal runs on every value first, also on one that is left out, so an unsafe value still stops the export.
  const checkSkipped = (v) => hasUnresolvedRef(v) && cssVal(safeToString(v).replace(UNRESOLVED_REF_RE, ""));
  for (const name of ["spacing", "rounded", "typography"]) for (const e of flattenTokenLeaves(parsed[name])) checkSkipped(e.value);
  const colorLines = (bucket) =>
    [...(bucket?.map.entries() || [])]
      .filter(([, e]) => checkSkipped(e.raw) === false)
      .map(([lowK, e]) => [e, `  --color-${toSlug(lowK)}: ${cssVal(e.raw)};`])
      .filter(([e]) => !colorExportProblem(e))
      .map(([, line]) => line);
  const lightColorLines = colorLines(lightBucket);
  const darkColorLines = colorLines(darkBucket);
  const spacingLines = exportableLeaves(parsed.spacing)
    .filter((e) => isCssExportScalar(e.value))
    .map((e) => `  --spacing-${toSlug(e.key)}: ${cssVal(e.value)};`);
  const radiusLines = exportableLeaves(parsed.rounded)
    .filter((e) => isCssExportScalar(e.value))
    .map((e) => `  --radius-${toSlug(e.key)}: ${cssVal(e.value)};`);
  const typoLines = exportableLeaves(parsed.typography)
    .filter((e) => isCssExportScalar(e.value))
    .map((e) => {
      const slug = toSlug(e.key);
      const varName = slug.startsWith("font-") ? `--${slug}` : `--typography-${slug}`;
      const kind = typographyKind(e.key);
      const value = kind === "fontWeight" ? fontWeightNumber(e.value) ?? e.value : kind === "fontFamily" ? cssFontFamily(e.value) : e.value;
      return `  ${varName}: ${cssVal(value)};`;
    });

  for (const lines of [[...lightColorLines, ...spacingLines, ...radiusLines, ...typoLines], darkColorLines]) {
    const names = new Set();
    for (const name of lines.map((line) => line.slice(2, line.indexOf(":")))) names.has(name) ? sameName.push(name) : names.add(name);
  }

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
    return { content: out.join("\n") + "\n", skipped, sameName };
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
  return { content: out.join("\n") + "\n", skipped, sameName };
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

  const sameDiffVal = (a, b) => {
    if (a === b) return true;
    if ((a !== null && typeof a === "object") || (b !== null && typeof b === "object")) {
      try {
        return JSON.stringify(a) === JSON.stringify(b);
      } catch {
        return false;
      }
    }
    return String(a) === String(b);
  };
  const added = [];
  const removed = [];
  const modified = [];
  for (const [k, v] of Object.entries(headFlat)) {
    if (!hasOwn(baseFlat, k)) added.push({ token: k, value: v });
    else if (!sameDiffVal(baseFlat[k], v)) modified.push({ token: k, before: baseFlat[k], after: v });
  }
  for (const [k, v] of Object.entries(baseFlat)) {
    if (!hasOwn(headFlat, k)) removed.push({ token: k, value: v });
  }

  const countBlockingFloor = (audit) =>
    Array.isArray(audit.findings)
      ? audit.findings.filter((f) => f.tier === "floor" && RULE_METADATA[f.ruleId]?.maturity !== "experimental").length
      : audit.summary?.floorFindings || 0;
  const blockingFloorDelta = countBlockingFloor(headAudit) - countBlockingFloor(baseAudit);
  const floorDelta = (headAudit.summary.floorFindings || 0) - (baseAudit.summary.floorFindings || 0);
  const reflexDelta = (headAudit.summary.reflexFindings || 0) - (baseAudit.summary.reflexFindings || 0);
  const contrastFailureDelta = (headAudit.summary.contrastFailures || 0) - (baseAudit.summary.contrastFailures || 0);
  const regression = blockingFloorDelta > 0 || contrastFailureDelta > 0 || (Boolean(baseAudit.passed) && !headAudit.passed);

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

// The self-test suite lives in audit-design-md-selftest.mjs and is loaded only for --self-test, so normal design-md runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./audit-design-md-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("audit-design-md-selftest.mjs")) throw err;
    console.error("ERROR: dsaf design-md --self-test needs audit-design-md-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    DESIGN_MD_MODULE_URL: import.meta.url,
    auditDesignMd,
    checkSectionOrder,
    classifyTokenNode,
    DESIGN_MD_VERSION,
    diffDesignMd,
    dtcgColorObjectToCssString,
    exportDesignMd,
    exportDesignMdDetailed,
    fixSectionOrder,
    fixSectionOrderDetailed,
    generateContrastVerifiedDesignMd,
    isDtcgLeaf,
    parseDesignMd,
    readDesignMdBounded,
    renderDesignMdMarkdown,
  });
}

function main() {
  const DESIGN_MD_HELP = cliUsage([
    "Usage:",
    "  node skill/scripts/audit-design-md.mjs <file-or-dir> [--spec-only] [--fix-order] [--json] [--out <file>] [--self-test] [--help|-h]",
    "    --spec-only  Skip DSAF extension checks beyond the DESIGN.md spec (dsaf/design-md-incomplete notes).",
    "  node skill/scripts/audit-design-md.mjs export <file> [--format dtcg|css|tailwind-v4] [--out <file>] [--help|-h]",
    "    Colors that are not usable are left out of the export, named on stderr, and make it exit 1.",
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
        const { content: outText, skipped, sameName } = exportDesignMdDetailed(positionals[0], values.format ?? "dtcg", { containmentRoot: rootDir });
        if (values.out) {
          writeValidatedOutputFile(values.out, outText, { label: "--out", rootDir });
        } else {
          process.stdout.write(outText);
        }
        if (sameName.length > 0) console.error(`Note: more than one key gives this name, and the last one counts: ${[...new Set(sameName)].map((n) => escCtl(n)).join(", ")}.`);
        for (const sk of skipped) console.error(`Error: not exported: ${escCtl(sk.path)} = ${escCtl(sk.value)} (${escCtl(sk.reason)}).`);
        process.exit(skipped.length > 0 ? 1 : 0);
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
    // Asynchronous only because the suite file is imported on demand; main() stays synchronous (no top-level await).
    runSelfTest().then((code) => process.exit(code), (err) => process.nextTick(() => { throw err; }));
    return;
  }

  if (positionals.length === 0) {
    console.error("Error: <file-or-dir> is required unless --self-test or --help is passed.");
    process.exit(2);
  }
  if (positionals.length > 1) {
    console.error(`Error: unexpected extra positional argument '${escCtl(positionals[1])}'. Pass a single <file-or-dir>.`);
    process.exit(2);
  }
  const assertNotFlagValue = (val, flagName) => {
    const trimmed = String(val ?? "").trim();
    if (!trimmed || trimmed.startsWith("--") || trimmed === "-h") {
      console.error(`Error: invalid value '${escCtl(val)}' for ${escCtl(flagName)}.`);
      process.exit(2);
    }
  };
  assertNotFlagValue(positionals[0], "<file-or-dir>");
  if (values.out !== undefined) {
    assertNotFlagValue(values.out, "--out");
  }

  const targetAbs = resolve(positionals[0]);
  if (!existsSync(targetAbs)) {
    console.error(`Error: Target not found: ${escCtl(targetAbs)}`);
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
      // readDesignMdBounded enforces the size cap; the rewrite itself works only on bytes that are valid UTF-8 (with or
      // without a BOM, which is kept), so a UTF-16, Latin-1 or otherwise non-UTF-8 file is never re-encoded or lossily
      // replaced on disk (audit r13-9): it is refused as an input error (exit 2) and left byte-identical.
      readDesignMdBounded(dmFile);
      const rawBytes = readFileSync(dmFile);
      const originalText = decodeStrictUtf8ForRewrite(rawBytes, dmFile);
      const reorder = fixSectionOrderDetailed(originalText);
      // An unterminated HTML comment or code fence: moving sections would hide or swallow the ones after it, so the
      // file is left as it is and the run fails as an input error (exit 2).
      if (reorder.refused) throw new Error(`Section reorder refused: ${reorder.reason} in ${dmFile}. Close it, or reorder the sections by hand.`);
      const fixedText = reorder.text;
      // Nothing to move: DESIGN.md is not rewritten (an --out copy is still written), but the target must still be one
      // --fix-order may write, so a symlinked DESIGN.md is refused either way.
      const writeDest = values.out
        ? writeValidatedOutputFile(values.out, fixedText, { label: "--out", rootDir })
        : fixedText === originalText
          ? assertWritableOutputFile(dmFile, "DESIGN.md", { rootDir })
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
