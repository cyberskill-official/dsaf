#!/usr/bin/env node
/**
 * DSAF — CI & AI-Agent Design Guardrail Generator (+SG) & Standalone DS Plugin Compiler.
 * Emits zero-dependency discipline checker script, GitHub Actions workflow template,
 * concise AI agent coding rules, or installable standalone DS Agent Plugins (`--plugin`).
 */

import { execFileSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { assertPathWithinRoot, assertWritableOutputDir, assertWritableOutputFile, computeJsOuterStringSpans, findBalancedDelimEndSimple, findGitRoot, HARDCODED_COLOR_EXEMPTION_SRC, imageResponseSpans, isBoilerplateReason, BOILERPLATE_REASON_RE, FILLER_REASON_WORD_RE, isDirectCliEntry, OG_TEMPLATE_FILE_RE, RULE_CATALOG, stripCommentsPreservingLines, writeValidatedOutputFile } from "./ci-report.mjs";
import { SINGLE_TOKEN_SELECTOR_RE, NESTED_THEME_ANCESTOR_RE, NESTED_TOKEN_MODIFIER_RE, splitTopLevelCommas, areValidNestedThemePseudos, isTokenDefinitionHeader, isNestedTokenModifierHeader } from "./lib/css-core.mjs";
import { extractTwArbitraryBracket, scanTwHashVariantSpans } from "./lib/tailwind-core.mjs";
import { generateContrastVerifiedDesignMd, parseDesignMd } from "./audit-design-md.mjs";
import { buildDsManifest } from "./ds-manifest.mjs";
import { decodeSourceBytes } from "./dsaf-hook.mjs";
import { escCtl, escCtlKeepNewlines, safeErr } from "./term-safe.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const GENERATOR_VERSION = DSAF_VERSION;

// Weak-reason test of the generated checker: the scanner's own code (ci-report.mjs), printed into the standalone file.
const WEAK_WAIVER_REASON_SRC = `const BOILERPLATE_REASON_RE = ${BOILERPLATE_REASON_RE};
const FILLER_REASON_WORD_RE = ${FILLER_REASON_WORD_RE};
${isBoilerplateReason}
const WEAK_WAIVER_REASON_RE = BOILERPLATE_REASON_RE;
const isWeakWaiverReason = isBoilerplateReason;`;

const TOKEN_HEADER_SRC = `const splitTopLevelCommas = ${splitTopLevelCommas};
const SINGLE_TOKEN_SELECTOR_RE = ${SINGLE_TOKEN_SELECTOR_RE};
const isTokenDefinitionHeader = ${isTokenDefinitionHeader};
const NESTED_THEME_ANCESTOR_RE = ${NESTED_THEME_ANCESTOR_RE};
const NESTED_TOKEN_MODIFIER_RE = ${NESTED_TOKEN_MODIFIER_RE};
const areValidNestedThemePseudos = ${areValidNestedThemePseudos};
const isNestedTokenModifierHeader = ${isNestedTokenModifierHeader};`;

const TW_CORE_SRC = `${extractTwArbitraryBracket}
${scanTwHashVariantSpans}`;

const LESS_AT_RULE_NAMES = new Set([
  "media", "import", "supports", "font-face", "keyframes", "-webkit-keyframes", "-moz-keyframes", "-o-keyframes",
  "plugin", "namespace", "charset", "page", "layer", "container",
]);
const MDX_VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

function stripCssLineCommentsKeepingOffsets(src) {
  const chars = String(src || "").split("");
  stripComments(src, true, true, false, false, (_kind, s0, e0) => {
    for (let p = s0; p < e0; p++) if (chars[p] !== "\n" && chars[p] !== "\r") chars[p] = " ";
  });
  return chars.join("");
}

function projectLessAsScss(raw, { blankVarDefs = false } = {}) {
  const src = String(raw || "");
  const c = stripCssLineCommentsKeepingOffsets(src);
  const out = src.split("");
  const n = c.length;
  const blank = (a, b) => {
    for (let k = Math.max(0, a); k < b && k < n; k++) if (c[k] === src[k] && c[k] !== "\n" && c[k] !== "\r") out[k] = " ";
  };
  const atKeyword = new Set();
  const atRefs = [];
  const varNames = new Set();
  const blocks = [];
  let maskedDepth = 0;
  const skipSpace = (k, end) => {
    while (k < end && /\s/.test(c[k])) k++;
    return k;
  };
  let parenCloseMap = null;
  const ensureParenCloseMap = () => {
    if (parenCloseMap) return parenCloseMap;
    parenCloseMap = new Map();
    const st = [];
    let pq = null;
    for (let k = 0; k < n; k++) {
      const ch = c[k];
      if (pq) {
        if (ch === "\\") k++;
        else if (ch === pq || ch === "\n") pq = null;
        continue;
      }
      if (ch === '"' || ch === "'") pq = ch;
      else if (ch === "(") st.push(k);
      else if (ch === ")" && st.length > 0) parenCloseMap.set(st.pop(), k);
    }
    return parenCloseMap;
  };
  const closeParen = (open, end) => {
    const k = ensureParenCloseMap().get(open);
    return k !== undefined && k < end ? k : -1;
  };
  const handleStmt = (s, e, term) => {
    if (maskedDepth > 0) return false;
    const f = skipSpace(s, e);
    if (f >= e) return false;
    const txt = c.slice(f, e);
    const withTerm = term === ";" ? e + 1 : e;
    if (txt[0] === "@" && txt[1] !== "{" && txt[1] !== "@") {
      const m = /^@([A-Za-z_-][\w-]*)/.exec(txt);
      if (!m) return false;
      const name = m[1].toLowerCase();
      const after = txt.slice(m[0].length);
      if (!LESS_AT_RULE_NAMES.has(name) && /^\s*:/.test(after)) {
        if (term === "{") return true;
        varNames.add(m[1]);
        atKeyword.add(f);
        out[f] = "$";
        if (blankVarDefs) blank(f, withTerm);
        return false;
      }
      if (!LESS_AT_RULE_NAMES.has(name) && /^\s*\(/.test(after) && term !== "{") {
        blank(f, withTerm);
        return false;
      }
      atKeyword.add(f);
      if (name === "import") {
        const p = skipSpace(f + m[0].length, e);
        if (c[p] === "(") {
          const pe = closeParen(p, e);
          if (pe !== -1) blank(p, pe + 1);
        }
      }
      return false;
    }
    if (term !== "{") {
      if (/^[.#&]/.test(txt) || /^[A-Za-z_-][\w-]*\s*\(/.test(txt)) blank(f, withTerm);
      return false;
    }
    let depth = 0;
    let q = null;
    for (let k = f; k < e; k++) {
      const ch = c[k];
      if (q) {
        if (ch === "\\") k++;
        else if (ch === q) q = null;
        continue;
      }
      if (ch === '"' || ch === "'") q = ch;
      else if (ch === "(") depth++;
      else if (ch === ")") depth = Math.max(0, depth - 1);
      else if (depth === 0 && /\s/.test(ch) && /^\s+when\b/.test(c.slice(k, k + 8))) {
        blank(k, e);
        e = k;
        break;
      }
    }
    let blankedUntil = f;
    for (const pm of c.slice(f, e).matchAll(/(?<!:)[.#][A-Za-z_-][\w-]*\s*\(/g)) {
      const open = f + pm.index + pm[0].length - 1;
      const close = closeParen(open, e);
      if (close !== -1) {
        if (close + 1 > blankedUntil) {
          blank(Math.max(open, blankedUntil), close + 1);
          blankedUntil = close + 1;
        }
        if (blocks.length > 0) blocks[blocks.length - 1].hasMixinDef = true;
      }
    }
    return false;
  };
  let stmtStart = 0;
  let paren = 0;
  let q = null;
  let closeBraceAt = 0;
  for (let i = 0; i < n; i++) {
    const ch = c[i];
    if (q) {
      if (ch === "\\") i++;
      else if (ch === q || (ch === "\n" && q !== "`")) q = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      if (i > 0 && c[i - 1] === "~") out[i - 1] = " ";
      q = ch;
      continue;
    }
    if (ch === "@") {
      atRefs.push(i);
      if (c[i + 1] === "{") {
        if (closeBraceAt !== -1 && closeBraceAt < i + 2) closeBraceAt = c.indexOf("}", i + 2);
        const close = closeBraceAt;
        if (close !== -1 && close - i < 256 && !/[;{\n]/.test(c.slice(i + 2, close))) i = close;
      }
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (paren === 0 && (ch === ";" || ch === "{" || ch === "}")) {
      if (ch === "}") {
        handleStmt(stmtStart, i, "}");
        const blk = blocks.pop();
        if (blk && blk.masked) {
          maskedDepth--;
          if (maskedDepth === 0) blank(blk.start, i + 1);
        } else if (blk && blk.hasMixinDef && /^#[A-Za-z_-][\w-]*\s*$/.test(c.slice(blk.start, blk.headerEnd))) {
          out[blk.start] = "%";
        }
      } else if (ch === "{") {
        const masked = handleStmt(stmtStart, i, "{");
        blocks.push({ masked: masked || maskedDepth > 0, start: skipSpace(stmtStart, i), headerEnd: i, hasMixinDef: false });
        if (masked || maskedDepth > 0) maskedDepth++;
      } else {
        handleStmt(stmtStart, i, ";");
      }
      stmtStart = i + 1;
    }
  }
  if (q === null) handleStmt(stmtStart, n, "");
  for (const i of atRefs) {
    if (atKeyword.has(i) || out[i] !== "@") continue;
    const next = c[i + 1];
    if (next === "{") out[i] = "#";
    else if (next === "@") out[i] = " ";
    else if (next && /[A-Za-z_-]/.test(next)) {
      out[i] = "$";
      const m = /^[A-Za-z_-][\w-]*/.exec(c.slice(i + 1, i + 200));
      if (m) varNames.add(m[0]);
    }
  }
  const text = out.join("");
  const restoreNames = (msg) =>
    String(msg).replace(/\$([A-Za-z_-][\w-]*)|#\{([A-Za-z_-][\w-]*)\}/g, (all, v, interp) =>
      v !== undefined ? (varNames.has(v) ? `@${v}` : all) : `@{${interp}}`
    );
  return { text, restoreNames };
}

function projectMdxAsAstro(raw) {
  const s = String(raw || "");
  const n = s.length;
  const out = s.split("");
  const fill = (a, b, ch = " ") => {
    for (let k = Math.max(0, a); k < b && k < n; k++) if (out[k] !== "\n" && out[k] !== "\r") out[k] = ch;
  };
  const lineEnd = (k) => {
    const e = s.indexOf("\n", k);
    return e === -1 ? n : e;
  };
  let exprBudget = 32 * n + 100_000;
  const exprEnd = (open) => {
    let d = 0;
    const stack = [];
    const parenStack = [];
    let q = null;
    let lastSig = "";
    for (let k = open; k < n; k++) {
      if (--exprBudget < 0) return -1;
      const ch = s[k];
      if (q) {
        if (ch === "\\") k++;
        else if (q === "`" && ch === "$" && s[k + 1] === "{") {
          stack.push(d);
          d++;
          q = null;
          lastSig = "{";
          k++;
        } else if (ch === q) {
          q = null;
          lastSig = ch;
        }
        continue;
      }
      if (ch === "/" && s[k + 1] === "*") {
        const e = s.indexOf("*/", k + 2);
        if (e === -1) return -1;
        k = e + 1;
        continue;
      }
      if (ch === "/" && s[k + 1] === "/") {
        k = lineEnd(k) - 1;
        continue;
      }
      if (ch === "<") {
        if (s[k + 1] === "/") {
          const cm = /^<\/(?:[A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(k, k + 80));
          if (cm) {
            lastSig = "jsx>";
            k += cm[0].length - 1;
            continue;
          }
        } else if (lastSig === "jsx>" || isJsxStartAllowedAt(s, k, lastSig, open)) {
          const jsxEnd = skipJsxElementInExpr(s, k, n, "", open);
          if (jsxEnd !== -1 && jsxEnd <= n) {
            exprBudget -= Math.max(0, jsxEnd - k - 1);
            lastSig = "jsx>";
            k = jsxEnd - 1;
            continue;
          }
          if (s.startsWith("<>", k)) {
            lastSig = "jsx>";
            k++;
            continue;
          }
          const openTag = parseJsxOpenTagAt(s, k);
          if (openTag) {
            exprBudget -= Math.max(0, openTag.end - k - 1);
            lastSig = "jsx>";
            k = openTag.end - 1;
            continue;
          }
        }
      }
      const reEnd = skipJsRegexLiteral(s, k, lastSig, open, true);
      if (reEnd !== -1 && reEnd <= n) {
        exprBudget -= Math.max(0, reEnd - k - 1);
        lastSig = "/";
        k = reEnd - 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") q = ch;
      else if (ch === "{") {
        d++;
        lastSig = "{";
      } else if (ch === "}") {
        d--;
        if (stack.length > 0 && d === stack[stack.length - 1]) {
          stack.pop();
          q = "`";
        } else if (d === 0) return k + 1;
        lastSig = "}";
      } else if (ch === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(s.slice(Math.max(open, k - 16), k)));
        lastSig = "(";
      } else if (ch === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      } else if (ch === "=" && s[k + 1] === ">") {
        lastSig = "=>";
        k++;
      } else if (!/\s/.test(ch)) {
        lastSig = ch;
      }
    }
    return -1;
  };
  const tagEnd = (open) => {
    let q = null;
    for (let k = open + 1; k < n; k++) {
      const ch = s[k];
      if (q) {
        if (ch === q) q = null;
        continue;
      }
      if (ch === '"' || ch === "'") q = ch;
      else if (ch === "{") {
        const e = exprEnd(k);
        if (e === -1) return -1;
        k = e - 1;
      } else if (ch === ">") return k + 1;
      else if (ch === "<") return -1;
      else if (ch === "\n" && /^\n[ \t]*\r?\n/.test(s.slice(k, k + 64))) return -1;
    }
    return -1;
  };
  const breaks = [];
  for (const m of s.matchAll(/\n[ \t]*\r?(?=\n)/g)) breaks.push(m.index);
  let breakIdx = 0;
  const paragraphEnd = (k) => {
    while (breakIdx < breaks.length && breaks[breakIdx] < k) breakIdx++;
    return breakIdx < breaks.length ? breaks[breakIdx] : n;
  };
  const runCache = new Map();
  const nextRun = (run, k) => {
    const c0 = runCache.get(run);
    if (c0 && k >= c0.from && (c0.at === -1 || k <= c0.at)) return c0.at;
    const at = s.indexOf(run, k);
    runCache.set(run, { from: k, at });
    return at;
  };
  const closeCodeRe = /<\/code\s*>/g;
  let noCloseCodeFrom = n;
  let codeCloseMap = null;
  let i = 0;
  const fm = /^\uFEFF?---[ \t]*\r?\n/.exec(s);
  if (fm) {
    const close = /\r?\n---[ \t]*(?=\r?\n|$)/.exec(s.slice(fm[0].length));
    if (close) {
      i = fm[0].length + close.index + close[0].length;
      fill(0, i);
    }
  }
  let atLineStart = i === 0 || s[i - 1] === "\n";
  let depth = 0;
  while (i < n) {
    const ch = s[i];
    if (ch === "\n") {
      atLineStart = true;
      i++;
      continue;
    }
    if (atLineStart) {
      atLineStart = false;
      let j = i;
      while (j < n && (s[j] === " " || s[j] === "\t")) j++;
      const fence = /^(`{3,}|~{3,})/.exec(s.slice(j, j + 256));
      if (fence) {
        const mark = fence[1];
        const closeRe = new RegExp(`^[ \\t]*${mark[0] === "`" ? "`" : "~"}{${mark.length},}[ \\t]*$`);
        let k = lineEnd(j);
        let end = n;
        while (k < n) {
          const ls = k + 1;
          const le = lineEnd(ls);
          const line = s.slice(ls, le).replace(/\r$/, "");
          if (closeRe.test(line)) {
            end = le;
            break;
          }
          k = le;
        }
        fill(i, end);
        i = end;
        continue;
      }
      if (depth === 0 && j === i && /^(?:import|export)[\s{*]/.test(s.slice(i, i + 7))) {
        let brace = 0;
        let paren = 0;
        let brack = 0;
        const tplStack = [];
        const parenStack = [];
        let q = null;
        let lastSig = "";
        let end = n;
        let p = i;
        while (p < n) {
          const c = s[p];
          if (q) {
            if (c === "\\" && p + 1 < n) {
              p += 2;
              continue;
            }
            if (q === "`" && c === "$" && s[p + 1] === "{") {
              tplStack.push(brace);
              brace++;
              q = null;
              lastSig = "{";
              p += 2;
              continue;
            }
            if (c === q || (q !== "`" && c === "\n")) {
              q = null;
              lastSig = c;
            }
            p++;
            continue;
          }
          if (c === "/" && s[p + 1] === "/") {
            p = lineEnd(p);
            continue;
          }
          if (c === "/" && s[p + 1] === "*") {
            const ce = s.indexOf("*/", p + 2);
            p = ce === -1 ? n : ce + 2;
            continue;
          }
          if (c === "<") {
            if (s[p + 1] === "/") {
              const cm = /^<\/(?:[A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(p, p + 80));
              if (cm) {
                lastSig = "jsx>";
                p += cm[0].length;
                continue;
              }
            } else if (lastSig === "jsx>" || isJsxStartAllowedAt(s, p, lastSig, i)) {
              const jsxEnd = skipJsxElementInExpr(s, p, n, "", i);
              if (jsxEnd !== -1 && jsxEnd <= n) {
                lastSig = "jsx>";
                p = jsxEnd;
                continue;
              }
              if (s.startsWith("<>", p)) {
                lastSig = "jsx>";
                p += 2;
                continue;
              }
              const openTag = parseJsxOpenTagAt(s, p);
              if (openTag) {
                lastSig = "jsx>";
                p = openTag.end;
                continue;
              }
            }
          }
          const reEnd = skipJsRegexLiteral(s, p, lastSig, i, true);
          if (reEnd !== -1 && reEnd <= n) {
            lastSig = "/";
            p = reEnd;
            continue;
          }
          if (c === '"' || c === "'" || c === "`") {
            q = c;
            p++;
            continue;
          }
          if (c === "{") {
            brace++;
            lastSig = "{";
          } else if (c === "}") {
            if (tplStack.length > 0 && brace - 1 === tplStack[tplStack.length - 1]) {
              brace--;
              tplStack.pop();
              q = "`";
              p++;
              continue;
            }
            if (brace > 0) brace--;
            lastSig = "}";
          } else if (c === "(") {
            parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(s.slice(Math.max(i, p - 16), p)));
            paren++;
            lastSig = "(";
          } else if (c === ")") {
            if (paren > 0) paren--;
            lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
          } else if (c === "[") {
            brack++;
            lastSig = "[";
          } else if (c === "]") {
            if (brack > 0) brack--;
            lastSig = "]";
          } else if (brace === 0 && paren === 0 && brack === 0 && tplStack.length === 0) {
            if (c === ";") {
              end = lineEnd(p);
              break;
            }
            if (c === "\n") {
              const stmt = s.slice(i, p).trimEnd();
              const nextLs = p + 1;
              const nextLine = s.slice(nextLs, lineEnd(nextLs));
              const nextTrim = nextLine.trimStart();
              if (
                nextTrim === "" ||
                /^[<#*+>`~]/.test(nextTrim) ||
                /^(?:import|export)[\s{*]/.test(nextTrim) ||
                /^(?:import\s+(?:["']|[^;\n]*\bfrom\s+["'])|export\s+(?:\*|\{[^}]*\})\s+from\s+["'])/.test(stmt)
              ) {
                end = p;
                break;
              }
            }
            if (c === "=" && s[p + 1] === ">") {
              lastSig = "=>";
              p++;
            } else if (!/\s/.test(c)) {
              lastSig = c;
            }
          } else if (c === "=" && s[p + 1] === ">") {
            lastSig = "=>";
            p++;
          } else if (!/\s/.test(c)) {
            lastSig = c;
          }
          p++;
        }
        fill(i, end);
        i = end;
        continue;
      }
      if (depth === 0 && (j - i >= 4 || s.slice(i, j).includes("\t")) && j < lineEnd(j) && /(?:^|\n)[ \t]*\r?\n$/.test(s.slice(Math.max(0, i - 256), i))) {
        let end = lineEnd(j);
        while (end < n) {
          const nl = /^\n((?:    |\t)[^\n]*|[ \t]*\r?)(?=\n|$)/.exec(s.slice(end, end + 4096));
          if (!nl) break;
          end += nl[0].length;
        }
        fill(i, end);
        i = end;
        continue;
      }
      if (/^(?:-{3,}|\*{3,}|_{3,}|={3,})[ \t]*\r?$/.test(s.slice(j, lineEnd(j)))) {
        fill(j, lineEnd(j));
        i = lineEnd(j);
        continue;
      }
      i = j;
      continue;
    }
    if (ch === "\\" && i + 1 < n && /[!-/:-@[-`{-~]/.test(s[i + 1])) {
      fill(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "`") {
      let L = 1;
      while (s[i + L] === "`") L++;
      const run = "`".repeat(L);
      let k = i + L;
      let close = -1;
      const paraEnd = paragraphEnd(i + L);
      while (k < paraEnd) {
        const at = nextRun(run, k);
        if (at === -1 || at >= paraEnd) break;
        if (s[at + L] !== "`" && s[at - 1] !== "`") {
          close = at;
          break;
        }
        k = at + L;
        while (s[k] === "`") k++;
      }
      if (close === -1) {
        i += L;
        continue;
      }
      fill(i, i + L);
      fill(i + L, close, "x");
      fill(close, close + L);
      i = close + L;
      continue;
    }
    if (ch === "{") {
      const e = exprEnd(i);
      if (e === -1) fill(i, i + 1);
      i = e === -1 ? i + 1 : e;
      continue;
    }
    if (ch === "<") {
      if (s.startsWith("<!--", i)) {
        const e = s.indexOf("-->", i + 4);
        i = e === -1 ? n : e + 3;
        continue;
      }
      const head = s.slice(i, i + 512);
      const auto = /^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@/]+@[^\s<>]+)>/.exec(head);
      if (auto) {
        fill(i, i + auto[0].length);
        i += auto[0].length;
        continue;
      }
      const tm = /^<(\/?)([A-Za-z][\w.:-]*)?/.exec(head);
      const prev = i > 0 ? s[i - 1] : "";
      const isTagStart = tm && (tm[2] || s[i + tm[0].length] === ">");
      if (!isTagStart || (/[\w$]/.test(prev) && tm[1] !== "/" && !/^w?br$/i.test(tm[2] || ""))) {
        fill(i, i + 1);
        i++;
        continue;
      }
      const e = tagEnd(i);
      if (e === -1) {
        fill(i, i + 1);
        i++;
        continue;
      }
      const rawName = tm[2] || "";
      const isLowerTag = /^[a-z]/.test(rawName);
      const name = rawName.toLowerCase();
      const closing = tm[1] === "/";
      const selfClosing = /\/\s*>$/.test(s.slice(i, e)) || (isLowerTag && MDX_VOID_TAGS.has(name));
      if (closing) depth = Math.max(0, depth - 1);
      else if (!selfClosing) depth++;
      i = e;
      if (isLowerTag && name === "code" && !closing && !selfClosing) {
        if (i < noCloseCodeFrom) {
          if (!codeCloseMap) {
            closeCodeRe.lastIndex = i;
            if (!closeCodeRe.test(s)) {
              noCloseCodeFrom = i;
            } else {
              codeCloseMap = new Map();
              const codeStack = [i];
              const ctRe = /<\/code\s*>|<code(?=[\s/>])/g;
              ctRe.lastIndex = i;
              let cm;
              while ((cm = ctRe.exec(s)) !== null) {
                if (cm[0][1] === "/") {
                  if (codeStack.length > 0) codeCloseMap.set(codeStack.pop(), cm.index);
                } else {
                  const te = tagEnd(cm.index);
                  if (te !== -1) {
                    if (!/\/\s*>$/.test(s.slice(cm.index, te))) codeStack.push(te);
                    ctRe.lastIndex = te;
                  }
                }
              }
            }
          }
          const closeIdx = codeCloseMap ? codeCloseMap.get(i) : undefined;
          if (closeIdx !== undefined) {
            fill(i, closeIdx);
            i = closeIdx;
          }
        }
      }
      continue;
    }
    i++;
  }
  return out.join("");
}

const DIALECT_HELPERS_SRC = `const LESS_AT_RULE_NAMES = new Set(${JSON.stringify([...LESS_AT_RULE_NAMES])});
const MDX_VOID_TAGS = new Set(${JSON.stringify([...MDX_VOID_TAGS])});
${stripCssLineCommentsKeepingOffsets}
${projectLessAsScss}
${projectMdxAsAstro}`;

function buildDisciplineChecker(stack) {
  const checkTailwind = stack === "tailwind" || stack === "react";
  return `#!/usr/bin/env node
/**
 * Generated by DSAF v${GENERATOR_VERSION} (+SG). Zero-dependency Design Discipline Gate.
 * Separates CSS/inline-style hex drift and Tailwind arbitrary brackets from
 * declarative SVG presentation hexes and quoted swatch/palette constants.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

const SKIP = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "storybook-static",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".vite",
  "coverage",
  "draft",
  "audit-output",
  "dsaf-audit-output",
  "playwright-report",
  "test-results",
  "_site",
  "src-tauri",
  ".vercel-static",
  ".storybook-public",
  "__pycache__",
  ".venv",
]);
const EXTS = new Set([".css", ".scss", ".less", ".pcss", ".postcss", ".tsx", ".jsx", ".ts", ".js", ".mjs", ".cjs", ".mdx", ".vue", ".svelte", ".html", ".htm", ".astro"]);
const HEX_RE = /(?<![&\\\\#.])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/g;
const QUOTED_HEX_RE = /["']#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})["']/g;
const SVG_PROP_HEX_RE =
  /(?<![-\\w])(?:fill|stroke|stopColor|stop-color|floodColor|flood-color|lightingColor|lighting-color)\\s*(?:=|:)\\s*(?:\\{\\s*)?["']#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})["'](?:\\s*\\})?/gi;
const TW_ARB_COLOR_RE =
  /(?<=^|[\\s"'\`:!])(!?(?:bg|text|border(?:-(?:inline-start|inline-end|block-start|block-end|top|right|bottom|left|inline|block|[trblxyse]))?|divide(?:-[xy])?|(?:drop-|inset-|text-)?shadow|caret|(?:inset-)?ring(?:-offset)?|placeholder|fill|stroke|from|to|via|accent|outline|decoration)-\\[(?:[^\\[\\]\\s]|\\[[^\\[\\]\\s]*\\])+\\]!?|!?\\[(?:color|background(?:-color|-image)?|border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-color)?|outline(?:-color)?|(?:box|text)-shadow|fill|stroke|accent-color|caret-color):(?:[^\\[\\]\\s]|\\[[^\\[\\]\\s]*\\])+\\]!?)/gi;
const TW_ARB_SPACE_RE =
  /(?<=^|[\\s"'\`:!])(!?-?(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y|rounded(?:-[a-z]+)?|(?:min-|max-)?(?:w|h|size)|inset(?:-[xy])?|top|right|bottom|left|start|end)-\\[-?\\d+(?:\\.\\d+)?px\\]!?|!?\\[(?:padding|margin|gap|row-gap|column-gap|width|height|min-width|max-width|min-height|max-height|inset|top|right|bottom|left|border-radius)(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?:[\\s_]*-?\\d+(?:\\.\\d+)?px\\]!?)/gi;
// Copy of TW_ARB_FONT_SIZE_RE in dsaf-hook.mjs: arbitrary px font sizes (text-[11px], [font-size:11px]).
const TW_ARB_FONT_SIZE_RE =
  /(?<=^|[\\s"'\`:!])(!?text-\\[(?:length:)?(?:\\d+(?:\\.\\d+)?|\\.\\d+)px\\](?:\\/[^\\s"'\`;\\]]+\\]?)?!?|!?\\[font-size:[\\s_]*(?:\\d+(?:\\.\\d+)?|\\.\\d+)px\\]!?)/gi;
const TW_ARB_RE = new RegExp(TW_ARB_COLOR_RE.source + "|" + TW_ARB_SPACE_RE.source + "|" + TW_ARB_FONT_SIZE_RE.source, "gi");

function decodeSourceBytes(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.indexOf(0, 3) !== -1 ? null : buf.toString("utf8", 3);
  }
  const be = (b) => Buffer.from(b).swap16().toString("utf16le");
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2, buf.length - (buf.length % 2)).toString("utf16le");
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return be(buf.subarray(2, buf.length - (buf.length % 2)));
  const head = buf.subarray(0, 8192);
  if (!head.includes(0)) return buf.indexOf(0, head.length) !== -1 ? null : buf.toString("utf8");
  if (head.length < 4) return null;
  let evenNul = 0;
  let oddNul = 0;
  for (let i = 0; i < head.length; i++) if (head[i] === 0) i % 2 === 0 ? evenNul++ : oddNul++;
  const half = head.length / 2;
  if (oddNul >= 2 && oddNul > half * 0.6 && evenNul < half * 0.1) return buf.subarray(0, buf.length - (buf.length % 2)).toString("utf16le");
  if (evenNul >= 2 && evenNul > half * 0.6 && oddNul < half * 0.1) return be(buf.subarray(0, buf.length - (buf.length % 2)));
  return null;
}

function findHtmlCommentClose(str, openIdx) {
  if (!str || !str.startsWith("<!--", openIdx)) return -1;
  const bodyStart = openIdx + 4;
  if (str[bodyStart] === ">") return bodyStart + 1;
  if (str[bodyStart] === "-" && str[bodyStart + 1] === ">") return bodyStart + 2;
  const endStd = str.indexOf("-->", bodyStart);
  const endBang = str.indexOf("--!>", bodyStart);
  if (endStd === -1 && endBang === -1) return -1;
  if (endStd === -1) return endBang + 4;
  if (endBang === -1) return endStd + 3;
  return endStd <= endBang ? endStd + 3 : endBang + 4;
}

function mergeSortedSpansLocal(spans) {
  if (!Array.isArray(spans) || spans.length === 0) return [];
  const pairs = [];
  for (const sp of spans) {
    if (!sp) continue;
    const s = Array.isArray(sp) ? sp[0] : sp.start;
    const e = Array.isArray(sp) ? sp[1] : sp.end;
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) pairs.push([s, e]);
  }
  if (pairs.length <= 1) return pairs;
  let sorted = true;
  for (let k = 1; k < pairs.length; k++) {
    if (pairs[k][0] < pairs[k - 1][1] || (pairs[k][0] === pairs[k - 1][0] && pairs[k][1] < pairs[k - 1][1])) {
      sorted = false;
      break;
    }
  }
  if (!sorted) pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [[pairs[0][0], pairs[0][1]]];
  for (let k = 1; k < pairs.length; k++) {
    const last = merged[merged.length - 1];
    if (pairs[k][0] <= last[1]) {
      if (pairs[k][1] > last[1]) last[1] = pairs[k][1];
    } else {
      merged.push([pairs[k][0], pairs[k][1]]);
    }
  }
  return merged;
}

function hasSpanAtLocal(sortedSpans, idx) {
  let lo = 0;
  let hi = sortedSpans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const sp = sortedSpans[mid];
    if (idx < sp[0]) hi = mid - 1;
    else if (idx >= sp[1]) lo = mid + 1;
    else return true;
  }
  return false;
}

function getOpenTagAttrValue(tagStr, attrName) {
  const s = String(tagStr || "");
  const want = String(attrName || "").toLowerCase();
  if (!s || !want) return "";
  let k = 0;
  if (s[0] === "<") {
    k = 1;
    while (k < s.length && !/[\\s/>]/.test(s[k])) k++;
  }
  while (k < s.length) {
    while (k < s.length && /\\s/.test(s[k])) k++;
    if (k >= s.length || s[k] === ">" || (s[k] === "/" && s[k + 1] === ">")) break;
    if (s[k] === "/") { k++; continue; }
    if (s[k] === "{") {
      const be = findBalancedBraceEnd(s, k, false);
      k = be !== -1 ? be + 1 : k + 1;
      continue;
    }
    const nameStart = k;
    while (k < s.length && !/[\\s=/>"'\\x60{]/.test(s[k])) k++;
    if (k === nameStart) { k++; continue; }
    const name = s.slice(nameStart, k).toLowerCase();
    while (k < s.length && /\\s/.test(s[k])) k++;
    if (k < s.length && s[k] === "=") {
      k++;
      while (k < s.length && /\\s/.test(s[k])) k++;
      let val = "";
      if (k < s.length && (s[k] === '"' || s[k] === "'")) {
        const q = s[k++];
        const valStart = k;
        while (k < s.length && s[k] !== q) k++;
        val = s.slice(valStart, k);
        if (k < s.length && s[k] === q) k++;
      } else if (k < s.length && s[k] === "{") {
        const be = findBalancedBraceEnd(s, k, false);
        k = be !== -1 ? be + 1 : k + 1;
      } else {
        const valStart = k;
        while (k < s.length && !/[\\s>]/.test(s[k]) && !(s[k] === "/" && s[k + 1] === ">")) k++;
        val = s.slice(valStart, k);
      }
      if (name === want) return val.trim();
    }
  }
  return "";
}
const isScssStyleLang = (v) => /^(?:s[ca]ss|less|stylus)$/i.test(String(v || "").trim());
const isJsxScriptLang = (v) => /^(?:jsx|tsx)$/i.test(String(v || "").trim());

function findSvgBlockRanges(src, isMarkupSfc = false, ext = "") {
  const s = String(src || "");
  const BT = String.fromCharCode(96);
  const ranges = [];
  const regions = computeMarkupRegions(s, isMarkupSfc, ext);
  const strSpansMerged = mergeSortedSpansLocal(regions.strSpans);
  const proseSpansMerged = mergeSortedSpansLocal(regions.proseSpans);
  const inJsStr = (idx) => hasSpanAtLocal(strSpansMerged, idx);
  const inProse = (idx) => hasSpanAtLocal(proseSpansMerged, idx);
  const lowerExtSvg = String(ext || "").toLowerCase();
  const allowSvgBraceExpr = !isMarkupSfc || lowerExtSvg === ".astro" || lowerExtSvg === ".svelte";
  const allowSvgMustache = lowerExtSvg === ".vue";
  const allowSvgJsx = !isMarkupSfc || lowerExtSvg === ".astro";
  const skipExprBraces = (openIdx) => {
    if (!allowSvgBraceExpr) return -1;
    const endIdx = findBalancedBraceEnd(s, openIdx, allowSvgJsx);
    return endIdx === -1 ? -1 : endIdx + 1;
  };
  let failMask = null;
  let lastDblBrace = -2;
  const stateBitOf = (mq) => (mq === null ? 1 : mq === '"' ? 2 : mq === "'" ? 4 : 8);
  const skipVueMustache = (openIdx) => {
    if (lastDblBrace === -2) lastDblBrace = s.lastIndexOf("}}");
    if (lastDblBrace === -1 || openIdx + 2 > lastDblBrace) return -1;
    if (failMask && (failMask[openIdx + 2] & 1)) return -1;
    const runScan = (mark) => {
      let k = openIdx + 2;
      let mq = null;
      while (k < s.length) {
        const bit = stateBitOf(mq);
        if (failMask) {
          if (failMask[k] & bit) return -1;
          if (mark) failMask[k] |= bit;
        }
        const c = s[k];
        if (mq) {
          if (c === "\\\\" && k + 1 < s.length) {
            k += 2;
            continue;
          }
          if (c === mq || (mq !== BT && c === "\\n")) mq = null;
          k++;
          continue;
        }
        if (c === '"' || c === "'" || c === BT) {
          mq = c;
          k++;
          continue;
        }
        if (c === "}" && s[k + 1] === "}") return k + 2;
        k++;
      }
      return -1;
    };
    const res = runScan(false);
    if (res !== -1) return res;
    if (!failMask) failMask = new Uint8Array(s.length);
    runScan(true);
    return -1;
  };
  const scanOpenSvgEnd = (openStart) => {
    let i = openStart + 4;
    let q = null;
    let brackDepth = 0;
    let inBrackQ = false;
    while (i < s.length) {
      const ch = s[i];
      if (q) {
        if ((inBrackQ || q === BT) && ch === "\\\\" && i + 1 < s.length) i += 2;
        else {
          if (q === BT && ch === "$" && s[i + 1] === "{") {
            const bEnd = skipExprBraces(i + 1);
            if (bEnd !== -1) { i = bEnd; continue; }
          }
          if (lowerExtSvg === ".svelte" && !inBrackQ && (q === '"' || q === "'") && ch === "{") {
            const bEnd = skipExprBraces(i);
            if (bEnd !== -1) { i = bEnd; continue; }
          }
          if (ch === q) {
            q = null;
            inBrackQ = false;
          }
          i++;
        }
        continue;
      }
      if (ch === "[" ) {
        brackDepth++;
        i++;
        continue;
      }
      if (ch === "]") {
        brackDepth = Math.max(0, brackDepth - 1);
        i++;
        continue;
      }
      if (allowSvgBraceExpr && brackDepth === 0 && ch === "{") {
        const bEnd = skipExprBraces(i);
        if (bEnd !== -1) { i = bEnd; continue; }
        i++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === BT) {
        q = ch;
        inBrackQ = brackDepth > 0;
      } else if (ch === "<" && brackDepth === 0) {
        return { abortedAt: i };
      } else if (ch === ">" && brackDepth === 0) {
        let p = i - 1;
        while (p >= openStart && /\\s/.test(s[p])) p--;
        return { end: i + 1, selfClosing: s[p] === "/" };
      }
      i++;
    }
    return null;
  };
  let noCloseHtmlCmtFrom = Infinity;
  const noStyleCloseFrom = [Infinity, Infinity, Infinity, Infinity];
  let noScriptCloseFrom = Infinity;
  let lastStyleClosePos = -2;
  let lastScriptClosePos = -2;
  const scanTagClose = (tagStart) => {
    if (s.startsWith("<!--", tagStart)) {
      if (tagStart + 4 >= noCloseHtmlCmtFrom) {
        if (s[tagStart + 4] === ">") return tagStart + 5;
        if (s[tagStart + 4] === "-" && s[tagStart + 5] === ">") return tagStart + 6;
        return -1;
      }
      const cEnd = findHtmlCommentClose(s, tagStart);
      if (cEnd === -1) noCloseHtmlCmtFrom = tagStart + 4;
      return cEnd;
    }
    let i = tagStart + 1;
    if (i >= s.length || !/[A-Za-z]/.test(s[i])) return -1;
    while (i < s.length && /[A-Za-z0-9_.:-]/.test(s[i])) i++;
    if (i >= s.length || !/[\\s/>]/.test(s[i])) return -1;
    let q = null;
    let sawEq = false;
    let brack = 0;
    while (i < s.length) {
      const ch = s[i];
      if (q) {
        if (ch === q) { q = null; sawEq = false; }
        i++;
        continue;
      }
      if (allowSvgBraceExpr && ch === "{") {
        const bEnd = skipExprBraces(i);
        if (bEnd !== -1) { sawEq = false; i = bEnd; continue; }
      }
      if (brack > 0) {
        if (ch === '"' || ch === "'") { q = ch; sawEq = false; i++; continue; }
        if (ch === "[") { brack++; i++; continue; }
        if (ch === "]") { brack--; sawEq = false; i++; continue; }
        i++;
        continue;
      }
      if (ch === "[") { brack++; sawEq = false; i++; continue; }
      if (ch === "=") { sawEq = true; i++; continue; }
      if (ch === '"' || ch === "'") {
        if (!sawEq) return -1;
        q = ch;
        sawEq = false;
      } else if (ch === "<") {
        return -1;
      } else if (ch === ">") {
        return i + 1;
      } else if (!/\\s/.test(ch)) {
        sawEq = false;
      }
      i++;
    }
    return -1;
  };
  const svgOpenRe = /<svg(?=[\\s/>])/gi;
  let cursor = 0;
  while (cursor < s.length) {
    svgOpenRe.lastIndex = cursor;
    const om = svgOpenRe.exec(s);
    if (!om) break;
    const start = om.index;
    if (inJsStr(start) || inProse(start)) { cursor = start + 4; continue; }
    const openInfo = scanOpenSvgEnd(start);
    if (!openInfo) { cursor = s.length; break; }
    if (openInfo.abortedAt !== undefined) {
      cursor = Math.max(start + 4, openInfo.abortedAt);
      continue;
    }
    if (openInfo.selfClosing) {
      ranges.push({ start, end: openInfo.end });
      cursor = openInfo.end;
      continue;
    }
    const svgOpenStack = [start];
    const closedSpans = [];
    let scan = openInfo.end;
    let matchedEnd = -1;
    while (scan < s.length && svgOpenStack.length > 0) {
      const sc = s[scan];
      if (allowSvgMustache && sc === "{" && s[scan + 1] === "{") {
        const mEnd = skipVueMustache(scan);
        if (mEnd !== -1) { scan = mEnd; continue; }
        scan++;
        continue;
      }
      if (allowSvgBraceExpr && sc === "{") {
        const bEnd = skipExprBraces(scan);
        if (bEnd !== -1) { scan = bEnd; continue; }
        scan++;
        continue;
      }
      if (sc === "<" && !inJsStr(scan)) {
        if (/^<\\/svg(?=[\\s/>])/i.test(s.slice(scan, scan + 8))) {
          const gt = s.indexOf(">", scan + 5);
          if (gt === -1) { scan = s.length; break; }
          const matchedStart = svgOpenStack.pop();
          scan = gt + 1;
          if (svgOpenStack.length === 0) {
            matchedEnd = scan;
            break;
          }
          while (closedSpans.length > 0 && closedSpans[closedSpans.length - 1].start >= matchedStart) closedSpans.pop();
          closedSpans.push({ start: matchedStart, end: scan });
          continue;
        }
        if (/^<svg(?=[\\s/>])/i.test(s.slice(scan, scan + 8))) {
          const innerOpen = scanOpenSvgEnd(scan);
          if (!innerOpen) { scan = s.length; break; }
          if (innerOpen.abortedAt !== undefined) {
            scan = Math.max(scan + 4, innerOpen.abortedAt);
            continue;
          }
          if (innerOpen.selfClosing) {
            while (closedSpans.length > 0 && closedSpans[closedSpans.length - 1].start >= scan) closedSpans.pop();
            closedSpans.push({ start: scan, end: innerOpen.end });
          } else {
            svgOpenStack.push(scan);
          }
          scan = innerOpen.end;
          continue;
        }
        if (/^<style(?=[\\s/>])/i.test(s.slice(scan, scan + 7))) {
          const openStyle = findOpenStyleTagEnd(s, scan, true);
          if (openStyle) {
            if (openStyle.selfClosing) { scan = openStyle.tagEnd; continue; }
            const styleTagStr = s.slice(scan, openStyle.tagEnd);
            const isScssStyle = isScssStyleLang(getOpenTagAttrValue(styleTagStr, "lang"));
            let isJsxStyleBody = false;
            if (!isMarkupSfc) {
              let sb = openStyle.tagEnd;
              while (sb < s.length && /\\s/.test(s[sb])) sb++;
              isJsxStyleBody = s[sb] === "{";
            }
            const stKey = (isScssStyle ? 1 : 0) | (isJsxStyleBody ? 2 : 0);
            let closeStyle = null;
            if (openStyle.tagEnd < noStyleCloseFrom[stKey]) {
              if (lastStyleClosePos === -2) {
                const reCloseStyle = /<\\/style\\s*>/gi;
                let cmSt;
                lastStyleClosePos = -1;
                while ((cmSt = reCloseStyle.exec(s)) !== null) lastStyleClosePos = cmSt.index;
              }
              if (lastStyleClosePos !== -1 && openStyle.tagEnd <= lastStyleClosePos) {
                closeStyle = findStyleTagClose(s, openStyle.tagEnd, isScssStyle, isJsxStyleBody, false);
              }
              if (!closeStyle) noStyleCloseFrom[stKey] = openStyle.tagEnd;
            }
            scan = closeStyle ? closeStyle.closeEnd : openStyle.tagEnd;
            continue;
          }
        }
        if (/^<script(?=[\\s/>])/i.test(s.slice(scan, scan + 8))) {
          const openScript = findOpenStyleTagEnd(s, scan, allowSvgBraceExpr);
          if (openScript) {
            if (openScript.selfClosing) { scan = openScript.tagEnd; continue; }
            let closeScript = null;
            if (openScript.tagEnd < noScriptCloseFrom) {
              if (lastScriptClosePos === -2) {
                const reCloseScript = /<\\/script\\s*>/gi;
                let cmSc;
                lastScriptClosePos = -1;
                while ((cmSc = reCloseScript.exec(s)) !== null) lastScriptClosePos = cmSc.index;
              }
              if (lastScriptClosePos !== -1 && openScript.tagEnd <= lastScriptClosePos) {
                closeScript = findScriptCloseRaw(s, openScript.tagEnd);
              }
              if (!closeScript) noScriptCloseFrom = openScript.tagEnd;
            }
            scan = closeScript ? closeScript.closeEnd : openScript.tagEnd;
            continue;
          }
        }
        if (/^<[A-Za-z!]/.test(s.slice(scan, scan + 2))) {
          const tEnd = scanTagClose(scan);
          if (tEnd !== -1) { scan = tEnd; continue; }
        }
      }
      scan++;
    }
    if (matchedEnd !== -1) {
      ranges.push({ start, end: matchedEnd });
      cursor = matchedEnd;
    } else {
      for (const cs of closedSpans) ranges.push(cs);
      cursor = s.length;
    }
  }
  return ranges;
}

function endsWithCssTag(src, btIdx) {
  const BT = String.fromCharCode(96);
  let pos = btIdx - 1;
  while (pos >= 0 && /\\s/.test(src[pos])) pos--;
  if (pos >= 0 && src[pos] === ">") {
    let angle = 1;
    let q = null;
    pos--;
    while (pos >= 0 && angle > 0) {
      const c = src[pos];
      if (q) {
        let bs = 0;
        for (let b = pos - 1; b >= 0 && src[b] === "\\\\"; b--) bs++;
        if (c === q && bs % 2 === 0) q = null;
      } else if (c === '"' || c === "'" || c === BT) {
        q = c;
      } else if (c === ">" && !(pos > 0 && src[pos - 1] === "=")) {
        angle++;
      } else if (c === "<") {
        angle--;
      }
      pos--;
    }
    if (angle !== 0) return false;
    while (pos >= 0 && /\\s/.test(src[pos])) pos--;
  }
  const pre = src.slice(Math.max(0, pos - 24), pos + 1);
  return /(?:^|[^a-zA-Z0-9_$])(?:css|createGlobalStyle|keyframes)$/.test(pre);
}

function classifyAfterReturnType(str, startAfterRp) {
  const BT = String.fromCharCode(96);
  let k = startAfterRp;
  while (k < str.length && /\\s/.test(str[k])) k++;
  if (str[k] !== ":") return null;
  k++;
  let hasTypeToken = false;
  let paren = 0;
  let brack = 0;
  let brace = 0;
  let angle = 0;
  let q = null;
  const limit = Math.min(str.length, k + 512);
  while (k < limit) {
    const ch = str[k];
    if (q) {
      hasTypeToken = true;
      if (ch === "\\\\" && k + 1 < limit) {
        k += 2;
        continue;
      }
      if (ch === q || (q !== BT && ch === "\\n")) q = null;
      k++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === BT) {
      q = ch;
      hasTypeToken = true;
    } else if (ch === "(") {
      paren++;
      hasTypeToken = true;
    } else if (ch === ")") {
      if (paren === 0) return null;
      paren--;
    } else if (ch === "[") {
      brack++;
      hasTypeToken = true;
    } else if (ch === "]") {
      brack = Math.max(0, brack - 1);
    } else if (ch === "{") {
      brace++;
      hasTypeToken = true;
    } else if (ch === "}") {
      if (brace === 0) return paren === 0 && brack === 0 && angle === 0 && hasTypeToken ? "call-sig" : null;
      brace--;
    } else if (ch === "<") {
      if (paren === 0 && brack === 0 && brace === 0 && str[k + 1] === "/") return null;
      angle++;
      hasTypeToken = true;
    } else if (ch === ">" && str[k - 1] !== "=") {
      angle = Math.max(0, angle - 1);
    } else if (ch === "=" && str[k + 1] === ">" && paren === 0 && brack === 0 && brace === 0 && angle === 0) {
      return "arrow";
    } else if ((ch === ";" || ch === ",") && paren === 0 && brack === 0 && brace === 0 && angle === 0) {
      return hasTypeToken ? "call-sig" : null;
    } else if (!/\\s/.test(ch)) {
      hasTypeToken = true;
    }
    k++;
  }
  return null;
}

function isJsxStartAllowedAt(src, ltIdx, lastSig, minStart = 0) {
  if (lastSig === "" || lastSig === "control)" || lastSig === "=>" || /[=([,:;?&|{}]/.test(lastSig)) return true;
  const prevEnd = skipWsAndJsCommentsBack(src, ltIdx - 1, minStart, true);
  const pre96 = prevEnd >= minStart ? src.slice(Math.max(minStart, prevEnd - 95), prevEnd + 1) : "";
  if (lastSig === ">" || lastSig === "jsx>") {
    return /(?:=>|(?:^|[^*])\\/>|<\\/[A-Za-z0-9_.:-]*\\s*>)\\s*$/.test(pre96);
  }
  if (lastSig === "+" || lastSig === "-") {
    if (pre96.endsWith("++") || pre96.endsWith("--")) return false;
    return lastSig === "+";
  }
  if (lastSig === "!") {
    if (isTsNonNullBang(src, ltIdx, minStart, true, true)) return false;
    let b = skipWsAndBlockCommentsBack(src, prevEnd - 1, minStart, false);
    while (b >= minStart && src[b] === "!") {
      b = skipWsAndBlockCommentsBack(src, b - 1, minStart, false);
    }
    if (b >= minStart && /['"\\x60]/.test(src[b])) return false;
    return true;
  }
  return /(?:^|[^\\w$.])(?:return|case|throw|else|default|yield|await|void)\\s*$|=>\\s*$/.test(pre96.slice(-24));
}

function scanNonRecursiveJsxOpenTag(src, ltIdx, maxEnd, isInsideJsxChildren = false, allowIncomplete = false) {
  if (src.startsWith("<>", ltIdx)) {
    return { start: ltIdx, end: ltIdx + 2, tag: "", selfClosing: false, exprSpans: [], attrStrSpans: [] };
  }
  const om = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\\s/><])/.exec(src.slice(ltIdx, Math.min(maxEnd, ltIdx + 64)));
  if (!om) return null;
  const rawTag = om[1];
  let j = ltIdx + 1 + rawTag.length;
  const BT = String.fromCharCode(96);
  if (j < maxEnd && src[j] === "<") {
    if (!/^[A-Z]/.test(rawTag) && !rawTag.includes(".")) return null;
    let gq = null;
    let gAngle = 1;
    let gParen = 0;
    let gBrack = 0;
    let gBrace = 0;
    let gk = j + 1;
    const gLimit = Math.min(maxEnd, gk + 1200);
    while (gk < gLimit && gAngle > 0) {
      const gc = src[gk];
      if (gq) {
        if (gc === "\\\\" && gk + 1 < gLimit) { gk += 2; continue; }
        if (gc === gq || (gq !== BT && gc === "\\n")) gq = null;
        gk++;
        continue;
      }
      if (gc === '"' || gc === "'" || gc === BT) gq = gc;
      else if (gc === "(") gParen++;
      else if (gc === ")") gParen = Math.max(0, gParen - 1);
      else if (gc === "[") gBrack++;
      else if (gc === "]") gBrack = Math.max(0, gBrack - 1);
      else if (gc === "{") gBrace++;
      else if (gc === "}") gBrace = Math.max(0, gBrace - 1);
      else if (gParen === 0 && gBrack === 0 && gBrace === 0) {
        if (gc === "<") gAngle++;
        else if (gc === ">" && src[gk - 1] !== "=") {
          gAngle--;
          if (gAngle === 0) { gk++; break; }
        } else if (gc === ";") return null;
      }
      gk++;
    }
    if (gAngle !== 0) return allowIncomplete && gk === maxEnd && maxEnd - ltIdx < 512 ? { incomplete: true } : null;
    if (gk >= maxEnd) return allowIncomplete && maxEnd - ltIdx < 512 ? { incomplete: true } : null;
    if (!/[\\s/>]/.test(src[gk])) return null;
    j = gk;
  }
  if (/^\\s*=/.test(src.slice(j, Math.min(maxEnd, j + 16)))) return null;
  let q = null;
  let qIsJsxAttr = false;
  let qStart = -1;
  let lastNonWs = "";
  const nonExprParts = [];
  const exprSpans = [];
  const attrStrSpans = [];
  while (j < maxEnd) {
    const c = src[j];
    if (q) {
      if (!qIsJsxAttr && c === "\\\\" && j + 1 < maxEnd) {
        nonExprParts.push(c);
        if (j + 2 < maxEnd && src[j + 1] === "\\r" && src[j + 2] === "\\n") {
          nonExprParts.push("\\r", "\\n");
          j += 3;
        } else {
          nonExprParts.push(src[j + 1]);
          j += 2;
        }
        continue;
      }
      if (q === BT && c === "$" && j + 1 < maxEnd && src[j + 1] === "{") {
        const se = findBalancedDelimEnd(src, j + 1, "{", "}", false, maxEnd);
        if (se !== -1 && se < maxEnd) {
          nonExprParts.push(src.slice(j, se + 1));
          j = se + 1;
          continue;
        }
      }
      if (!qIsJsxAttr) nonExprParts.push(c);
      if (c === q || (q !== BT && !qIsJsxAttr && c === "\\n")) {
        if (qStart !== -1 && c === q) attrStrSpans.push([qStart, j + 1]);
        q = null;
        qIsJsxAttr = false;
        qStart = -1;
        lastNonWs = "";
      }
      j++;
      continue;
    }
    if (c === '"' || c === "'") {
      if (lastNonWs !== "=") return null;
      const prefixBody = nonExprParts.join("").trim();
      const isExtendsPrefix = /(?:^|\\s)extends(?:\\s+[^\\s=/>]|\\s*\\{)/.test(prefixBody);
      const isTsQuote = isExtendsPrefix || isTsModDefaultEqPrefix(rawTag, prefixBody);
      q = c;
      qIsJsxAttr = !isTsQuote;
      qStart = isTsQuote ? -1 : j;
      nonExprParts.push(isTsQuote ? c : " ");
      lastNonWs = "";
      j++;
      continue;
    }
    if (c === BT) {
      if (lastNonWs !== "=") return null;
      const prefixBody = nonExprParts.join("").trim();
      const isExtendsPrefix = /(?:^|\\s)extends(?:\\s+[^\\s=/>]|\\s*\\{)/.test(prefixBody);
      const isTsBt = isExtendsPrefix || isTsModDefaultEqPrefix(rawTag, prefixBody);
      if (!isTsBt) return null;
      q = BT;
      qIsJsxAttr = false;
      qStart = -1;
      nonExprParts.push(BT);
      lastNonWs = "";
      j++;
      continue;
    }
    if (c === "{") {
      const be = findBalancedDelimEnd(src, j, "{", "}", false, maxEnd);
      if (be === -1 || be >= maxEnd) {
        return allowIncomplete && maxEnd - ltIdx < 512 ? { incomplete: true } : null;
      }
      exprSpans.push([j + 1, be]);
      nonExprParts.push("{}");
      lastNonWs = "";
      j = be + 1;
      continue;
    }
    if (c === "," || c === ";" || c === "<" || c === "&" || c === "|" || c === "?" || c === "(" || c === ")" || c === "[" || c === "}") return null;
    if (c === "=" && j + 1 < maxEnd && src[j + 1] === ">") return null;
    if (c === ">") {
      if (!isInsideJsxChildren) {
        const nonExpr = nonExprParts.join("");
        if (/(?:^|\\s)extends(?:\\s+(?![=/>\\s])|\\s*\\{)/.test(nonExpr)) return null;
        const trimNonExpr = nonExpr.trim();
        const isTsModifierGeneric = isTsModifierGenericBody(rawTag, trimNonExpr);
        if (trimNonExpr === "" || isTsModifierGeneric) {
          const preCtx = src.slice(Math.max(0, ltIdx - 32), ltIdx);
          const isAsyncGeneric = /\\basync\\s*$/.test(preCtx);
          if (/(?:^|[=:({[,;&|?]|=>|\\b(?:default|return|export|type|interface|class|function|const|let|var|new|as|satisfies|async))\\s*$/.test(preCtx)) {
            let afterGt = j + 1;
            while (afterGt < maxEnd && /\\s/.test(src[afterGt])) afterGt++;
            if (allowIncomplete && afterGt >= maxEnd && maxEnd - ltIdx < 512) return { incomplete: true };
            if (afterGt < maxEnd && src[afterGt] === "(") {
              const rpEnd = findBalancedDelimEnd(src, afterGt, "(", ")", false, maxEnd);
              if (rpEnd === -1) {
                return allowIncomplete && maxEnd - ltIdx < 512 ? { incomplete: true } : null;
              }
              const afterRp = src.slice(rpEnd + 1, Math.min(maxEnd, rpEnd + 17));
              const isArrowAfter = /^\\s*=>/.test(afterRp);
              const isColonAfter = /^\\s*:/.test(afterRp);
              if (allowIncomplete && !isArrowAfter && !isColonAfter && maxEnd - rpEnd < 16) {
                return { incomplete: true };
              }
              if (isArrowAfter || isColonAfter) {
                const paramInner = src.slice(afterGt + 1, rpEnd).trim();
                const hasRawCloseBeforeStmtEnd = () => {
                  const safeTag = rawTag.replace(/[.*+?^$(){}|[\\]\\\\]/g, "\\\\$&");
                  const closeRe = new RegExp("</" + safeTag + "\\\\s*>", "i");
                  const lookLim = Math.min(maxEnd, rpEnd + 1024);
                  const lookSlice = src.slice(rpEnd + 1, lookLim);
                  const cm = closeRe.exec(lookSlice);
                  if (!cm) return false;
                  const semiIdx = lookSlice.indexOf(";");
                  return semiIdx === -1 || cm.index < semiIdx;
                };
                if (isArrowAfter) {
                  if (isAsyncGeneric || /[:?=]|^\\s*$|^\\.\\.\\./.test(paramInner) || !hasRawCloseBeforeStmtEnd()) return null;
                } else {
                  const rtKind = classifyAfterReturnType(src, rpEnd + 1);
                  if (allowIncomplete && rtKind === null && maxEnd - rpEnd < 512) {
                    return { incomplete: true };
                  }
                  if (
                    rtKind === "arrow" ||
                    isAsyncGeneric ||
                    /[:?=]|^\\s*$|^\\.\\.\\./.test(paramInner) ||
                    (rtKind === "call-sig" && !hasRawCloseBeforeStmtEnd()) ||
                    (!hasRawCloseBeforeStmtEnd())
                  ) {
                    return null;
                  }
                }
              }
            } else if (isTsModifierGeneric && afterGt < maxEnd && (src[afterGt] === "{" || /=/.test(trimNonExpr))) {
              const safeTag = rawTag.replace(/[.*+?^$(){}|[\\]\\\\]/g, "\\\\$&");
              if (!new RegExp("</" + safeTag + "\\\\s*>", "i").test(src.slice(j + 1, Math.min(maxEnd, j + 1024)))) return null;
            }
          }
        }
      }
      let p = j - 1;
      while (p >= ltIdx && /\\s/.test(src[p])) p--;
      return { start: ltIdx, end: j + 1, tag: rawTag.toLowerCase(), selfClosing: src[p] === "/", exprSpans, attrStrSpans };
    }
    nonExprParts.push(c);
    if (!/\\s/.test(c)) lastNonWs = c;
    j++;
  }
  return allowIncomplete && maxEnd - ltIdx < 512 ? { incomplete: true } : { eofUnclosed: true };
}

const JS_NON_CODE_SPANS_CACHE = new Map();
function getJsNonCodeSpans(src) {
  if (!src) return { cmtMerged: [], strMerged: [] };
  let cached = JS_NON_CODE_SPANS_CACHE.get(src);
  if (cached) {
    JS_NON_CODE_SPANS_CACHE.delete(src);
    JS_NON_CODE_SPANS_CACHE.set(src, cached);
    return cached;
  }
  const BT = String.fromCharCode(96);
  const cmtSpans = [];
  const strSpans = [];
  const len = src.length;
  const unclosedBtSet = new Set();
  const work = [[0, len]];
  while (work.length > 0) {
    const [rStart, rEnd] = work.pop();
    let noJsxOpenTagFrom = Infinity;
    let i = rStart;
    let lastSig = "";
    const jsxStack = [];
    const jsxTagPositions = new Map();
    const nonJsxIndices = [];
    const topJsx = () => (jsxStack.length > 0 ? jsxStack[jsxStack.length - 1] : null);
    const pushJsxTag = (tag) => {
      let arr = jsxTagPositions.get(tag);
      if (!arr) {
        arr = [];
        jsxTagPositions.set(tag, arr);
      }
      arr.push(jsxStack.length);
      jsxStack.push({ kind: "jsx", tag });
    };
    const pushNonJsx = (entry) => {
      nonJsxIndices.push(jsxStack.length);
      jsxStack.push(entry);
    };
    const popNonJsx = () => {
      nonJsxIndices.pop();
      jsxStack.pop();
    };
    const closeJsxTag = (tag) => {
      const barrier = nonJsxIndices.length > 0 ? nonJsxIndices[nonJsxIndices.length - 1] : -1;
      const arr = jsxTagPositions.get(tag);
      if (arr && arr.length > 0 && arr[arr.length - 1] > barrier) {
        const si = arr[arr.length - 1];
        while (jsxStack.length > si) {
          const rem = jsxStack.pop();
          jsxTagPositions.get(rem.tag).pop();
        }
      }
    };
    while (i < rEnd) {
      const ch = src[i];
      const curJsx = topJsx();
      if (curJsx && curJsx.kind === "jsx") {
        if (ch === "<") {
          if (src.startsWith("<!--", i)) {
            const ce = findHtmlCommentClose(src, i);
            if (ce !== -1 && ce <= rEnd) { i = ce; continue; }
          }
          if (i + 2 < rEnd && src.startsWith("</>", i)) {
            closeJsxTag("");
            i += 3;
            lastSig = ">";
            continue;
          }
          const cm = /^<\\/([A-Za-z][A-Za-z0-9_.:-]*)\\s*>/.exec(src.slice(i, Math.min(rEnd, i + 64)));
          if (cm) {
            closeJsxTag(cm[1].toLowerCase());
            i += cm[0].length;
            lastSig = ">";
            continue;
          }
          if (i < noJsxOpenTagFrom) {
            const openTag = scanNonRecursiveJsxOpenTag(src, i, rEnd, true, false);
            if (openTag && openTag.eofUnclosed) {
              noJsxOpenTagFrom = i;
            } else if (openTag) {
              for (const sp of openTag.attrStrSpans) strSpans.push(sp);
              for (let ei = openTag.exprSpans.length - 1; ei >= 0; ei--) {
                const [es, ee] = openTag.exprSpans[ei];
                if (es < ee) work.push([es, ee]);
              }
              const isVoidHtml = /^[a-z]/.test(src[i + 1] || "") && GUARDRAIL_VOID_HTML_TAGS.has(openTag.tag);
              if (!openTag.selfClosing && !isVoidHtml) pushJsxTag(openTag.tag);
              i = openTag.end;
              lastSig = ">";
              continue;
            }
          }
        } else if (ch === "{") {
          pushNonJsx({ kind: "expr", braceDepth: 1 });
          lastSig = "{";
        }
        i++;
        continue;
      }
      if (ch === "/" && i + 1 < rEnd) {
        if (src[i + 1] === "*") {
          const ce = src.indexOf("*/", i + 2);
          if (ce !== -1 && ce + 2 <= rEnd) {
            cmtSpans.push([i, ce + 2]);
            i = ce + 2;
            continue;
          }
        } else if (src[i + 1] === "/") {
          const isUrl =
            i > rStart &&
            src[i - 1] === ":" &&
            /(?:^|[^\\w$-])(?:https?|wss?|ftps?|file|blob|chrome|about|capacitor|ionic|s3|gs|git|ssh):$/i.test(
              src.slice(Math.max(rStart, i - 24), i)
            );
          if (!isUrl) {
            const nl = src.indexOf("\\n", i + 2);
            const end = nl === -1 || nl > rEnd ? rEnd : nl;
            const ls = Math.max(rStart, src.lastIndexOf("\\n", i - 1) + 1);
            const beforeLine = src.slice(ls, i);
            const isStandalone = /^\\s*$/.test(beforeLine);
            const tail = src.slice(i + 2, end);
            const looksLikeJsxProse =
              !isStandalone &&
              !beforeLine.includes(";") &&
              /<\\/[A-Za-z][A-Za-z0-9_.:-]*\\s*>\\s*[,;)\\]}<]/.test(tail);
            if (!looksLikeJsxProse) {
              cmtSpans.push([i, end]);
              i = end;
              continue;
            }
          }
        } else if (
          src[i + 1] !== ">" &&
          !(i > rStart && src[i - 1] === "<" && (!src[i + 1] || /[A-Za-z>\\s]/.test(src[i + 1])))
        ) {
          const preTail = src.slice(Math.max(rStart, i - 24), i);
          const kwOk = /(?:^|[^\\w$.])(?:return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)\\s*$/.test(preTail);
          if (
            lastSig === "" ||
            lastSig === "=>" ||
            /[=([,:;&|?{}~!+\\-*%^<>]/.test(lastSig) ||
            kwOk
          ) {
            let rj = i + 1;
            let inCls = false;
            let closedRe = false;
            while (rj < rEnd && src[rj] !== "\\n") {
              const rc = src[rj];
              if (rc === "\\\\" && rj + 1 < rEnd && src[rj + 1] !== "\\n") { rj += 2; continue; }
              if (rc === "[") inCls = true;
              else if (rc === "]" && inCls) inCls = false;
              else if (!inCls && (/^<\\/[A-Za-z][A-Za-z0-9_.:-]*\\s*>/.test(src.slice(rj, Math.min(rEnd, rj + 64))) || src.startsWith("</>", rj))) break;
              else if (rc === "/" && !inCls) {
                if (rj + 1 < rEnd && (src[rj + 1] === "*" || src[rj + 1] === "/")) break;
                rj++;
                let badFlags = false;
                const seenF = new Set();
                while (rj < rEnd && /[A-Za-z0-9_$]/.test(src[rj])) {
                  if (!/[dgimsuvy]/.test(src[rj]) || seenF.has(src[rj])) { badFlags = true; break; }
                  seenF.add(src[rj]);
                  rj++;
                }
                if (!badFlags && !(rj < rEnd && (/["'\\x60>]/.test(src[rj]) || src.startsWith("/>", rj)))) {
                  closedRe = true;
                }
                break;
              }
              rj++;
            }
            if (closedRe) {
              strSpans.push([i, rj]);
              lastSig = "/";
              i = rj;
              continue;
            }
          }
        }
      } else if (ch === "<" && i + 1 < rEnd && src[i + 1] !== "/" && i < noJsxOpenTagFrom && isJsxStartAllowedAt(src, i, lastSig, rStart)) {
        if (src.startsWith("<!--", i)) {
          const ce = findHtmlCommentClose(src, i);
          if (ce !== -1 && ce <= rEnd) { i = ce; continue; }
        }
        const openTag = scanNonRecursiveJsxOpenTag(src, i, rEnd, false, false);
        if (openTag && openTag.eofUnclosed) {
          noJsxOpenTagFrom = i;
        } else if (openTag) {
          for (const sp of openTag.attrStrSpans) strSpans.push(sp);
          for (let ei = openTag.exprSpans.length - 1; ei >= 0; ei--) {
            const [es, ee] = openTag.exprSpans[ei];
            if (es < ee) work.push([es, ee]);
          }
          const isVoidHtml = /^[a-z]/.test(src[i + 1] || "") && GUARDRAIL_VOID_HTML_TAGS.has(openTag.tag);
          if (!openTag.selfClosing && !isVoidHtml) pushJsxTag(openTag.tag);
          i = openTag.end;
          lastSig = ">";
          continue;
        }
      } else if (ch === '"' || ch === "'") {
        const prev = i > rStart ? src[i - 1] : "";
        const nxt = i + 1 < rEnd ? src[i + 1] : "";
        const isContraction =
          ch === "'" &&
          /[A-Za-z0-9]/.test(prev) &&
          /[A-Za-z]/.test(nxt) &&
          !/(?:^|[^\\w$])(?:return|in|of|case|throw|typeof|void|delete|else|do|await|yield|as|from|import|export|extends|satisfies|new|default|keyof)$/.test(
            src.slice(Math.max(rStart, i - 24), i)
          );
        if (!isContraction) {
          let k = i + 1;
          let closed = false;
          while (k < rEnd && src[k] !== "\\n") {
            if (src[k] === "\\\\" && k + 1 < rEnd) { k += 2; continue; }
            if (src[k] === ch) { closed = true; k++; break; }
            k++;
          }
          if (closed) {
            strSpans.push([i, k]);
            lastSig = ch;
            i = k;
            continue;
          }
        }
      } else if (ch === BT) {
        if (unclosedBtSet.has(i)) {
          lastSig = BT;
          i++;
          continue;
        }
        const tplFrames = [{ start: i, braceD: 0 }];
        let k = i + 1;
        let closed = false;
        let hitUnclosedBlockCmt = false;
        while (k < rEnd && tplFrames.length > 0) {
          const tc = src[k];
          const topF = tplFrames[tplFrames.length - 1];
          if (topF.braceD === 0) {
            if (tc === "\\\\" && k + 1 < rEnd) { k += 2; continue; }
            if (tc === "$" && k + 1 < rEnd && src[k + 1] === "{") {
              topF.braceD = 1;
              k += 2;
              continue;
            }
            if (tc === BT) {
              tplFrames.pop();
              k++;
              if (tplFrames.length === 0) { closed = true; break; }
              continue;
            }
            k++;
          } else {
            if (tc === "/" && k + 1 < rEnd && src[k + 1] === "*") {
              const ce = src.indexOf("*/", k + 2);
              if (ce === -1 || ce + 2 > rEnd) { hitUnclosedBlockCmt = true; break; }
              k = ce + 2;
              continue;
            }
            if (tc === "/" && k + 1 < rEnd && src[k + 1] === "/") {
              const nl = src.indexOf("\\n", k + 2);
              k = nl === -1 || nl + 1 > rEnd ? rEnd : nl + 1;
              continue;
            }
            if (tc === '"' || tc === "'") {
              const qc = tc;
              k++;
              while (k < rEnd && src[k] !== "\\n") {
                if (src[k] === "\\\\" && k + 1 < rEnd) { k += 2; continue; }
                if (src[k] === qc) { k++; break; }
                k++;
              }
              continue;
            }
            if (tc === BT) {
              if (unclosedBtSet.has(k)) { hitUnclosedBlockCmt = true; break; }
              tplFrames.push({ start: k, braceD: 0 });
              k++;
              continue;
            }
            if (tc === "{") topF.braceD++;
            else if (tc === "}") topF.braceD--;
            k++;
          }
        }
        if (closed) {
          strSpans.push([i, k]);
          lastSig = BT;
          i = k;
          continue;
        }
        if (rEnd === len || hitUnclosedBlockCmt) {
          for (let fi = 0; fi < tplFrames.length; fi++) unclosedBtSet.add(tplFrames[fi].start);
        }
      } else if (curJsx && curJsx.kind === "expr") {
        if (ch === "{") {
          curJsx.braceDepth++;
          lastSig = "{";
          i++;
          continue;
        }
        if (ch === "}") {
          curJsx.braceDepth--;
          if (curJsx.braceDepth === 0) popNonJsx();
          lastSig = "}";
          i++;
          continue;
        }
      }
      if (!/\\s/.test(ch)) lastSig = ch === ">" && i > rStart && src[i - 1] === "=" ? "=>" : ch;
      i++;
    }
  }
  const res = {
    cmtMerged: mergeSortedSpansLocal(cmtSpans),
    strMerged: mergeSortedSpansLocal(strSpans),
  };
  if (JS_NON_CODE_SPANS_CACHE.size >= 8) {
    JS_NON_CODE_SPANS_CACHE.delete(JS_NON_CODE_SPANS_CACHE.keys().next().value);
  }
  JS_NON_CODE_SPANS_CACHE.set(src, res);
  return res;
}

const CLOSE_TAG_MAX_INDEX_CACHE = new Map();
function hasCloseTagAfter(src, rawTag, afterPos, nonCodeSpans = null) {
  if (!src || afterPos >= src.length || !src.includes("</")) return false;
  const tagKey = String(rawTag || "").toLowerCase();
  if (!tagKey) return false;
  const { cmtMerged, strMerged } = nonCodeSpans || getJsNonCodeSpans(src);
  const inNonCode = (idx) => hasSpanAtLocal(cmtMerged, idx) || hasSpanAtLocal(strMerged, idx);
  if (nonCodeSpans || src.length < 2048 || src.length - afterPos < 2048) {
    const safe = tagKey.replace(/[.*+?^$(){}|[\\]\\\\]/g, "\\\\$&");
    const re = new RegExp("</" + safe + "\\\\s*>", "gi");
    re.lastIndex = Math.max(0, afterPos);
    let m;
    while ((m = re.exec(src)) !== null) {
      if (!inNonCode(m.index)) return true;
    }
    return false;
  }
  let tagMaxMap = CLOSE_TAG_MAX_INDEX_CACHE.get(src);
  if (!tagMaxMap) {
    tagMaxMap = new Map();
    const re = /<\\/([A-Za-z][A-Za-z0-9_.:-]*)\\s*>/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      if (!inNonCode(m.index)) tagMaxMap.set(m[1].toLowerCase(), m.index);
    }
    if (CLOSE_TAG_MAX_INDEX_CACHE.size >= 8) {
      CLOSE_TAG_MAX_INDEX_CACHE.delete(CLOSE_TAG_MAX_INDEX_CACHE.keys().next().value);
    }
    CLOSE_TAG_MAX_INDEX_CACHE.set(src, tagMaxMap);
  } else {
    CLOSE_TAG_MAX_INDEX_CACHE.delete(src);
    CLOSE_TAG_MAX_INDEX_CACHE.set(src, tagMaxMap);
  }
  const maxIdx = tagMaxMap.get(tagKey);
  return maxIdx !== undefined && maxIdx >= afterPos;
}

function scanOpenTagEndForBalance(src, ltIdx, rawTag, maxEnd) {
  let j = ltIdx + 1 + rawTag.length;
  if (j < maxEnd && src[j] === "<") {
    if (!/^[A-Z]/.test(rawTag) && !rawTag.includes(".")) {
      return { ok: false, incompleteAtEof: false, end: ltIdx + 1 + rawTag.length };
    }
    const BT = String.fromCharCode(96);
    let gq = null;
    let gAngle = 1;
    let gParen = 0;
    let gBrack = 0;
    let gBrace = 0;
    let gk = j + 1;
    const gLimit = Math.min(maxEnd, gk + 1200);
    while (gk < gLimit && gAngle > 0) {
      const gc = src[gk];
      if (gq) {
        if (gc === "\\\\" && gk + 1 < gLimit) {
          gk += 2;
          continue;
        }
        if (gc === gq || (gq !== BT && gc === "\\n")) gq = null;
        gk++;
        continue;
      }
      if (gc === '"' || gc === "'" || gc === BT) gq = gc;
      else if (gc === "(") gParen++;
      else if (gc === ")") gParen = Math.max(0, gParen - 1);
      else if (gc === "[") gBrack++;
      else if (gc === "]") gBrack = Math.max(0, gBrack - 1);
      else if (gc === "{") gBrace++;
      else if (gc === "}") gBrace = Math.max(0, gBrace - 1);
      else if (gParen === 0 && gBrack === 0 && gBrace === 0) {
        if (gc === "<") gAngle++;
        else if (gc === ">" && src[gk - 1] !== "=") {
          gAngle--;
          if (gAngle === 0) {
            gk++;
            break;
          }
        } else if (gc === ";") {
          return { ok: false, incompleteAtEof: false, end: ltIdx + 1 + rawTag.length };
        }
      }
      gk++;
    }
    if (gk >= maxEnd && gAngle > 0) {
      return { ok: false, incompleteAtEof: maxEnd === src.length, end: maxEnd };
    }
    if (gAngle !== 0 || gk >= maxEnd || !/[\\s/>]/.test(src[gk])) {
      return { ok: false, incompleteAtEof: false, end: ltIdx + 1 + rawTag.length };
    }
    j = gk;
  }
  const nonExprParts = [];
  let q = null;
  while (j < maxEnd) {
    const c = src[j];
    if (q) {
      if (c === q) q = null;
      j++;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      nonExprParts.push(" ");
      j++;
      continue;
    }
    if (c === "{") {
      const be = findBalancedDelimEnd(src, j, "{", "}", true, maxEnd);
      if (be === -1) {
        return { ok: false, incompleteAtEof: maxEnd === src.length, end: ltIdx + 1 + rawTag.length };
      }
      nonExprParts.push("{}");
      j = be + 1;
      continue;
    }
    if (
      c === "," ||
      c === ";" ||
      c === "<" ||
      c === "&" ||
      c === "|" ||
      c === "?" ||
      c === "(" ||
      c === ")" ||
      c === "[" ||
      c === "}" ||
      (c === "=" && src[j + 1] === ">")
    ) {
      return { ok: false, incompleteAtEof: false, end: ltIdx + 1 + rawTag.length };
    }
    if (c === ">") {
      let p = j - 1;
      while (p > ltIdx && /\\s/.test(src[p])) p--;
      const selfClosing = src[p] === "/";
      const nonExpr = nonExprParts.join("");
      const isExtends = /(?:^|\\s)extends(?:\\s+(?![=/>\\s])|\\s*\\{)/.test(nonExpr);
      return { ok: true, isGeneric: isExtends, selfClosing, end: j + 1 };
    }
    nonExprParts.push(c);
    j++;
  }
  return { ok: false, incompleteAtEof: maxEnd === src.length, end: maxEnd };
}

function updateTagBalanceEntry(entry, str, rawTag, allowPartial = false, nonCodeSpans = null) {
  if (entry.scannedTo >= str.length) return;
  const { cmtMerged, strMerged } = nonCodeSpans || getJsNonCodeSpans(str);
  const inNonCode = (idx) => hasSpanAtLocal(cmtMerged, idx) || hasSpanAtLocal(strMerged, idx);
  const safeTag = rawTag.replace(/[.*+?^$(){}|[\\]\\\\]/g, "\\\\$&");
  const re = new RegExp("<(/?)" + safeTag + "(?=[\\\\s/>])", "g");
  re.lastIndex = entry.scannedTo;
  const isVoidHtmlTag = /^[a-z]/.test(rawTag) && GUARDRAIL_VOID_HTML_TAGS.has(rawTag);
  let pausedAt = -1;
  let m;
  while ((m = re.exec(str)) !== null) {
    if (inNonCode(m.index)) {
      re.lastIndex = m.index + m[0].length;
      continue;
    }
    if (m[1] === "/") {
      const afterName = m.index + m[0].length;
      const gt = str.indexOf(">", afterName);
      if (gt === -1) {
        if (allowPartial && str.length - m.index <= 128) pausedAt = m.index;
        break;
      }
      if (!/^\\s*$/.test(str.slice(afterName, gt))) {
        re.lastIndex = afterName;
        continue;
      }
      entry.pos.push(m.index);
      entry.end.push(gt + 1);
      entry.curBal -= 1;
      entry.bal.push(entry.curBal);
      entry.lastPosByBal.set(entry.curBal, m.index);
      re.lastIndex = gt + 1;
      continue;
    }
    if (m.index > 0 && /[A-Za-z0-9_$]/.test(str[m.index - 1])) {
      re.lastIndex = m.index + m[0].length;
      continue;
    }
    const maxEnd = allowPartial ? Math.min(str.length, m.index + 2048) : str.length;
    const res = scanOpenTagEndForBalance(str, m.index, rawTag, maxEnd);
    if (!res.ok) {
      if (allowPartial && res.incompleteAtEof && str.length - m.index <= 2048) {
        pausedAt = m.index;
        break;
      }
      re.lastIndex = Math.max(m.index + m[0].length, res.end);
      continue;
    }
    re.lastIndex = res.end;
    if (!res.selfClosing && !res.isGeneric && !isVoidHtmlTag) {
      entry.pos.push(m.index);
      entry.end.push(res.end);
      entry.curBal += 1;
      entry.bal.push(entry.curBal);
      entry.lastPosByBal.set(entry.curBal, m.index);
    }
  }
  entry.scannedTo = pausedAt !== -1 ? pausedAt : str.length;
}

function queryTagBalance(entry, afterPos, initDepth = 1) {
  let lo = 0;
  let hi = entry.pos.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (entry.pos[mid] < afterPos) lo = mid + 1;
    else hi = mid;
  }
  const k0 = lo;
  const B0 = k0 > 0 ? entry.bal[k0 - 1] : 0;
  const target = B0 - initDepth;
  const lastMatchPos = entry.lastPosByBal.get(target);
  const hit = lastMatchPos !== undefined && lastMatchPos >= afterPos;
  const depthAfter = initDepth + (entry.curBal - B0);
  return { hit, depthAfter };
}

const BALANCED_TAG_INDEX_CACHE = new Map();
function getSrcTagBalanceEntry(src, rawTag) {
  let tagMap = BALANCED_TAG_INDEX_CACHE.get(src);
  if (!tagMap) {
    tagMap = new Map();
    if (BALANCED_TAG_INDEX_CACHE.size >= 8) {
      BALANCED_TAG_INDEX_CACHE.delete(BALANCED_TAG_INDEX_CACHE.keys().next().value);
    }
    BALANCED_TAG_INDEX_CACHE.set(src, tagMap);
  } else {
    BALANCED_TAG_INDEX_CACHE.delete(src);
    BALANCED_TAG_INDEX_CACHE.set(src, tagMap);
  }
  let entry = tagMap.get(rawTag);
  if (!entry) {
    entry = { pos: [], end: [], bal: [], curBal: 0, lastPosByBal: new Map(), scannedTo: 0 };
    updateTagBalanceEntry(entry, src, rawTag, false);
    tagMap.set(rawTag, entry);
  }
  return entry;
}

function hasMatchedCloseTagAfter(src, rawTag, afterPos) {
  if (!hasCloseTagAfter(src, rawTag, afterPos)) return false;
  return queryTagBalance(getSrcTagBalanceEntry(src, rawTag), afterPos, 1).hit;
}

function isTsModDefaultEqPrefix(rawTag, prefixBody) {
  return (
    ((rawTag === "const" || rawTag === "out") && /^[A-Za-z_$][\\w$]*\\s*=$/.test(prefixBody)) ||
    (rawTag === "in" && /^(?:out\\s+)?[A-Za-z_$][\\w$]*\\s*=$/.test(prefixBody))
  );
}

function isTsModifierGenericBody(rawTag, trimNonExpr) {
  if (rawTag !== "const" && rawTag !== "in" && rawTag !== "out") return false;
  const modRe = rawTag === "in" ? /^(?:out\\s+)?([A-Za-z_$][\\w$]*)(.*)$/s : /^([A-Za-z_$][\\w$]*)(.*)$/s;
  const m = modRe.exec(trimNonExpr);
  if (!m) return false;
  const rest = m[2].trim();
  if (!rest || /^extends\\b/.test(rest)) return true;
  if (!rest.startsWith("=")) return false;
  const rhs = rest.slice(1).trim();
  if (!rhs) return false;
  const BT = String.fromCharCode(96);
  if (rhs[0] === '"' || rhs[0] === "'" || rhs[0] === BT) {
    let rk = 1;
    while (rk < rhs.length && (rhs[rk] !== "\\n" || rhs[0] === BT)) {
      if (rhs[rk] === "\\\\" && rk + 1 < rhs.length) {
        rk += rk + 2 < rhs.length && rhs[rk + 1] === "\\r" && rhs[rk + 2] === "\\n" ? 3 : 2;
        continue;
      }
      if (rhs[0] === BT && rhs[rk] === "$" && rk + 1 < rhs.length && rhs[rk + 1] === "{") {
        const se = findBalancedDelimEnd(rhs, rk + 1, "{", "}", false);
        if (se === -1) return false;
        rk = se + 1;
        continue;
      }
      if (rhs[rk] === rhs[0]) return rk === rhs.length - 1;
      rk++;
    }
    return false;
  }
  if (rhs[0] === "{") {
    return findBalancedDelimEnd(rhs, 0, "{", "}", true) === rhs.length - 1;
  }
  return /^[^"'\\x60<>=/]+$/.test(rhs);
}

function parseJsxOpenTagAt(s, ltIdx, jsxDepth = 0, maxEnd = s.length) {
  if (jsxDepth > 64) return null;
  const lim = Math.min(s.length, maxEnd);
  if (ltIdx >= lim) return null;
  if (ltIdx + 2 <= lim && s.startsWith("<>", ltIdx)) return { start: ltIdx, end: ltIdx + 2, tag: "", selfClosing: false, exprSpans: [], attrStrSpans: [] };
  const om = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\\s/><])/.exec(s.slice(ltIdx, Math.min(lim, ltIdx + 64)));
  if (!om) return null;
  const rawTag = om[1];
  let j = ltIdx + 1 + rawTag.length;
  if (j < lim && s[j] === "<") {
    if (!/^[A-Z]/.test(rawTag) && !rawTag.includes(".")) return null;
    const BT = String.fromCharCode(96);
    let gq = null;
    let gAngle = 1;
    let gParen = 0;
    let gBrack = 0;
    let gBrace = 0;
    let gk = j + 1;
    const gLimit = Math.min(lim, gk + 1200);
    while (gk < gLimit && gAngle > 0) {
      const gc = s[gk];
      if (gq) {
        if (gc === "\\\\" && gk + 1 < gLimit) {
          gk += 2;
          continue;
        }
        if (gc === gq || (gq !== BT && gc === "\\n")) gq = null;
        gk++;
        continue;
      }
      if (gc === '"' || gc === "'" || gc === BT) gq = gc;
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
    if (gAngle !== 0 || gk >= lim || !/[\\s/>]/.test(s[gk])) return null;
    j = gk;
  }
  if (/^\\s*=/.test(s.slice(j, Math.min(lim, j + 16)))) return null;
  const BT = String.fromCharCode(96);
  let q = null;
  let qIsJsxAttr = false;
  let qStart = -1;
  let lastNonWs = "";
  const nonExprParts = [];
  const exprSpans = [];
  const attrStrSpans = [];
  while (j < lim) {
    const c = s[j];
    if (q) {
      if (!qIsJsxAttr && c === "\\\\" && j + 1 < lim) {
        nonExprParts.push(c);
        if (j + 2 < lim && s[j + 1] === "\\r" && s[j + 2] === "\\n") {
          nonExprParts.push("\\r", "\\n");
          j += 3;
        } else {
          nonExprParts.push(s[j + 1]);
          j += 2;
        }
        continue;
      }
      if (q === BT && c === "$" && j + 1 < lim && s[j + 1] === "{") {
        const se = findBalancedDelimEnd(s, j + 1, "{", "}", true, lim, jsxDepth);
        if (se !== -1 && se < lim) {
          nonExprParts.push(s.slice(j, se + 1));
          j = se + 1;
          continue;
        }
      }
      if (!qIsJsxAttr) nonExprParts.push(c);
      if (c === q || (q !== BT && !qIsJsxAttr && c === "\\n")) {
        if (qStart !== -1 && c === q) attrStrSpans.push([qStart, j + 1]);
        q = null;
        qIsJsxAttr = false;
        qStart = -1;
        lastNonWs = "";
      }
      j++;
      continue;
    }
    if (c === '"' || c === "'") {
      if (lastNonWs !== "=") return null;
      const prefixBody = nonExprParts.join("").trim();
      const isExtendsPrefix = /(?:^|\\s)extends(?:\\s+[^\\s=/>]|\\s*\\{)/.test(prefixBody);
      const isTsQuote = isExtendsPrefix || (isTsModDefaultEqPrefix(rawTag, prefixBody) && !hasCloseTagAfter(s, rawTag, j + 1));
      q = c;
      qIsJsxAttr = !isTsQuote;
      qStart = isTsQuote ? -1 : j;
      nonExprParts.push(isTsQuote ? c : " ");
      lastNonWs = "";
      j++;
      continue;
    }
    if (c === BT) {
      if (lastNonWs !== "=") return null;
      const prefixBody = nonExprParts.join("").trim();
      const isExtendsPrefix = /(?:^|\\s)extends(?:\\s+[^\\s=/>]|\\s*\\{)/.test(prefixBody);
      const isTsBt = isExtendsPrefix || (isTsModDefaultEqPrefix(rawTag, prefixBody) && !hasCloseTagAfter(s, rawTag, j + 1));
      if (!isTsBt) return null;
      q = BT;
      qIsJsxAttr = false;
      qStart = -1;
      nonExprParts.push(BT);
      lastNonWs = "";
      j++;
      continue;
    }
    if (c === "{") {
      const be = findBalancedDelimEnd(s, j, "{", "}", true, lim, jsxDepth);
      if (be === -1 || be >= lim) return null;
      exprSpans.push([j + 1, be]);
      nonExprParts.push("{}");
      lastNonWs = "";
      j = be + 1;
      continue;
    }
    if (c === "," || c === ";" || c === "<" || c === "&" || c === "|" || c === "?" || c === "(" || c === ")" || c === "[" || c === "}") return null;
    if (c === "=" && j + 1 < lim && s[j + 1] === ">") return null;
    if (c === ">") {
      const nonExpr = nonExprParts.join("");
      if (/(?:^|\\s)extends(?:\\s+(?![=/>\\s])|\\s*\\{)/.test(nonExpr)) return null;
      const trimNonExpr = nonExpr.trim();
      const isTsModifierGeneric = isTsModifierGenericBody(rawTag, trimNonExpr);
      if (trimNonExpr === "" || isTsModifierGeneric) {
        const preCtx = s.slice(Math.max(0, ltIdx - 32), ltIdx);
        const isAsyncGeneric = /\\basync\\s*$/.test(preCtx);
        if (/(?:^|[=:({[,;&|?]|=>|\\b(?:default|return|export|type|interface|class|function|const|let|var|new|as|satisfies|async))\\s*$/.test(preCtx)) {
          let afterGt = j + 1;
          while (afterGt < lim && /\\s/.test(s[afterGt])) afterGt++;
          if (afterGt < lim && s[afterGt] === "(") {
            const rpEnd = findBalancedDelimEnd(s, afterGt, "(", ")", false, lim);
            if (rpEnd !== -1 && rpEnd < lim) {
              const afterRpFull = s.slice(rpEnd + 1, Math.min(lim, rpEnd + 256));
              const afterRp = afterRpFull.slice(0, 16);
              const isArrowAfter = /^\\s*=>/.test(afterRp);
              const isColonAfter = /^\\s*:/.test(afterRp);
              if (isArrowAfter || isColonAfter) {
                const paramInner = s.slice(afterGt + 1, rpEnd).trim();
                const hasCloseTag = hasCloseTagAfter(s, rawTag, rpEnd + 1);
                const rtKind = isColonAfter ? classifyAfterReturnType(s, rpEnd + 1) : null;
                const hasCallSigCloseTag = rtKind === "call-sig" ? hasMatchedCloseTagAfter(s, rawTag, rpEnd + 1) : hasCloseTag;
                if (
                  (isArrowAfter && (!hasCloseTag || isAsyncGeneric || /[:?=]|^\\s*$|^\\.\\.\\./.test(paramInner))) ||
                  (isColonAfter &&
                    (rtKind === "arrow" ||
                      (rtKind === "call-sig" &&
                        (paramInner === "" ||
                          (!hasCallSigCloseTag && /^[A-Za-z_$][\\w$]*(?:\\s*,\\s*[A-Za-z_$][\\w$]*)*$/.test(paramInner)) ||
                          /[:?=]|^\\.\\.\\./.test(paramInner))) ||
                      ((!hasCloseTag || isAsyncGeneric) &&
                        (paramInner === "" || /[:?]|^\\.\\.\\./.test(paramInner)))))
                ) {
                  return null;
                }
              }
            }
          } else if (isTsModifierGeneric && afterGt < lim && (s[afterGt] === "{" || /=/.test(trimNonExpr))) {
            if (!hasCloseTagAfter(s, rawTag, j + 1)) return null;
          }
        }
      }
      let p = j - 1;
      while (p >= ltIdx && /\\s/.test(s[p])) p--;
      return { start: ltIdx, end: j + 1, tag: rawTag.toLowerCase(), selfClosing: s[p] === "/", exprSpans, attrStrSpans };
    }
    nonExprParts.push(c);
    if (!/\\s/.test(c)) lastNonWs = c;
    j++;
  }
  return null;
}

function inspectUnclosedJsxOpenTag(s, ltIdx) {
  const om = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\\s/<]|$)/.exec(s.slice(ltIdx, ltIdx + 64));
  if (!om) return null;
  const rawTag = om[1];
  const BT = String.fromCharCode(96);
  let j = ltIdx + 1 + rawTag.length;
  if (s[j] === "<") {
    if (!/^[A-Z]/.test(rawTag) && !rawTag.includes(".")) return null;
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
        if (gc === "\\\\" && gk + 1 < gLimit) { gk += 2; continue; }
        if (gc === gq || (gq !== BT && gc === "\\n")) gq = null;
        gk++;
        continue;
      }
      if (gc === '"' || gc === "'" || gc === BT) gq = gc;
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
    if (gAngle > 0) return { exprStart: -1 };
    if (gk < s.length && !/[\\s/>]/.test(s[gk])) return null;
    j = gk;
  }
  if (/^\\s*=/.test(s.slice(j, j + 16))) return null;
  let q = null;
  let lastNonWs = "";
  while (j < s.length) {
    const ch = s[j];
    if (q) {
      if (ch === q) {
        q = null;
        lastNonWs = "";
      }
      j++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (lastNonWs !== "=") return null;
      q = ch;
      lastNonWs = "";
      j++;
      continue;
    }
    if (ch === "{") {
      const be = findBalancedDelimEnd(s, j, "{", "}", true);
      if (be === -1) return { exprStart: j + 1 };
      lastNonWs = "";
      j = be + 1;
      continue;
    }
    if (ch === ">" || ch === "<" || ch === ";" || ch === "," || ch === "&" || ch === "?" || ch === "(" || ch === ")" || ch === "[" || ch === "|" || ch === "}") {
      return null;
    }
    if (ch === "=" && s[j + 1] === ">") return null;
    if (!/\\s/.test(ch)) lastNonWs = ch;
    j++;
  }
  return { exprStart: -1 };
}

function isInOpenJsxChildren(priorSrc, startOffset = 0, depth = 0) {
  if (depth >= 32) return false;
  const s = String(priorSrc || "");
  const BT = String.fromCharCode(96);
  const stack = [];
  const top = () => (stack.length > 0 ? stack[stack.length - 1] : null);
  let i = startOffset;
  let lastSig = "";
  const parenStack = [];
  const scanJsxOpenTag = (ltIdx) => parseJsxOpenTagAt(s, ltIdx);
  while (i < s.length) {
    const t = top();
    if (t && t.kind === "jsx") {
      if (s[i] === "<") {
        if (s.startsWith("</>", i)) {
          if (t.kind === "jsx") stack.pop();
          i += 3;
          lastSig = ">";
          continue;
        }
        const cm = /^<\\/([A-Za-z][A-Za-z0-9_.:-]*)\\s*>/.exec(s.slice(i, i + 64));
        if (cm) {
          const closeTag = cm[1].toLowerCase();
          for (let si = stack.length - 1; si >= 0; si--) {
            if (stack[si].kind !== "jsx") break;
            if (stack[si].tag === closeTag) {
              stack.splice(si);
              break;
            }
          }
          i += cm[0].length;
          lastSig = ">";
          continue;
        }
        const openTag = scanJsxOpenTag(i);
        if (openTag) {
          if (!openTag.selfClosing) stack.push({ kind: "jsx", tag: openTag.tag });
          i = openTag.end;
          lastSig = ">";
          continue;
        }
        const inc = inspectUnclosedJsxOpenTag(s, i);
        if (inc) {
          return inc.exprStart === -1 ? false : isInOpenJsxChildren(s, inc.exprStart, depth + 1);
        }
      } else if (s[i] === "{") {
        stack.push({ kind: "brace", isTpl: false });
        lastSig = "{";
        i++;
        continue;
      }
      i++;
      continue;
    }
    const ch = s[i];
    if (ch === "/") {
      const reEnd = skipJsRegexLiteral(s, i, lastSig, startOffset);
      if (reEnd !== -1) { lastSig = "/"; i = reEnd; continue; }
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < s.length) {
        if (s[i] === "\\\\" && i + 1 < s.length) { i += 2; continue; }
        if (s[i] === q || s[i] === "\\n") break;
        i++;
      }
      lastSig = q;
      i++;
      continue;
    }
    if (ch === BT) {
      const btEnd = findTemplateLiteralEnd(s, i);
      if (btEnd === -1) break;
      lastSig = BT;
      i = btEnd + 1;
      continue;
    }
    if (ch === "<") {
      if (isJsxStartAllowedAt(s, i, lastSig, startOffset)) {
        const openTag = scanJsxOpenTag(i);
        if (openTag) {
          if (!openTag.selfClosing) stack.push({ kind: "jsx", tag: openTag.tag });
          i = openTag.end;
          lastSig = ">";
          continue;
        }
        const inc = inspectUnclosedJsxOpenTag(s, i);
        if (inc) {
          return inc.exprStart === -1 ? false : isInOpenJsxChildren(s, inc.exprStart, depth + 1);
        }
      }
      lastSig = "<";
      i++;
      continue;
    }
    if (ch === "{") { stack.push({ kind: "brace", isTpl: false }); lastSig = "{"; }
    else if (ch === "}") {
      if (t && t.kind === "brace") stack.pop();
      lastSig = "}";
    } else if (ch === "(") {
      parenStack.push(isCtrlParenBefore(s.slice(Math.max(startOffset, i - 512), i)));
      stack.push({ kind: "paren" });
      lastSig = "(";
    } else if (ch === ")") {
      if (t && t.kind === "paren") stack.pop();
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
    } else if (!/\\s/.test(ch)) {
      lastSig = ch === ">" && i > startOffset && s[i - 1] === "=" ? "=>" : ch;
    }
    i++;
  }
  const tEnd = top();
  return Boolean(tEnd && tEnd.kind === "jsx");
}

function createJsxChildrenCursor(outArr, onJsxChildBrace = null, fullSrc = null, getFullSrcPos = null) {
  const BT = String.fromCharCode(96);
  const stack = [];
  const top = () => (stack.length > 0 ? stack[stack.length - 1] : null);
  let outIdx = 0;
  let buf = "";
  let curPos = 0;
  let quote = null;
  let lastSig = "";
  const parenStack = [];
  const closeParenCtrl = new Map();
  const bufTagBalances = new Map();
  const bufStrState = { pos: 0, q: null, qStart: -1, lastSig: "", tplFrames: [], spans: [], jsxStack: [], jsxTagPos: new Map(), nonJsxIdx: [] };
  const syncBufNonCode = () => {
    if (!fullSrc) return getJsNonCodeSpans(buf);
    const s = buf;
    const len = s.length;
    let p = bufStrState.pos;
    const jStack = bufStrState.jsxStack;
    const jTagPos = bufStrState.jsxTagPos;
    const jNonJsx = bufStrState.nonJsxIdx;
    const topB = () => (jStack.length > 0 ? jStack[jStack.length - 1] : null);
    const pushBJsx = (tag) => {
      let arr = jTagPos.get(tag);
      if (!arr) { arr = []; jTagPos.set(tag, arr); }
      arr.push(jStack.length);
      jStack.push({ kind: "jsx", tag });
    };
    const closeBJsx = (tag) => {
      const barrier = jNonJsx.length > 0 ? jNonJsx[jNonJsx.length - 1] : -1;
      const arr = jTagPos.get(tag);
      if (arr && arr.length > 0 && arr[arr.length - 1] > barrier) {
        const si = arr[arr.length - 1];
        while (jStack.length > si) {
          const rem = jStack.pop();
          jTagPos.get(rem.tag).pop();
        }
      }
    };
    while (p < len) {
      const ch = s[p];
      if (bufStrState.q === '"' || bufStrState.q === "'") {
        if (ch === "\\\\" && p + 1 < len) { p += 2; continue; }
        if (ch === bufStrState.q) {
          bufStrState.spans.push([bufStrState.qStart, p + 1]);
          bufStrState.lastSig = bufStrState.q;
          bufStrState.q = null;
          bufStrState.qStart = -1;
          p++;
          continue;
        }
        if (ch === "\\n") {
          bufStrState.q = null;
          bufStrState.qStart = -1;
          p++;
          continue;
        }
        p++;
        continue;
      }
      if (bufStrState.q === BT) {
        const frames = bufStrState.tplFrames;
        const topF = frames[frames.length - 1];
        if (topF.braceD === 0) {
          if (ch === "\\\\" && p + 1 < len) { p += 2; continue; }
          if (ch === "$" && p + 1 < len && s[p + 1] === "{") {
            topF.braceD = 1;
            p += 2;
            continue;
          }
          if (ch === BT) {
            frames.pop();
            p++;
            if (frames.length === 0) {
              bufStrState.spans.push([bufStrState.qStart, p]);
              bufStrState.lastSig = BT;
              bufStrState.q = null;
              bufStrState.qStart = -1;
            }
            continue;
          }
          p++;
          continue;
        } else {
          if (topF.innerQ) {
            if (ch === "\\\\" && p + 1 < len) { p += 2; continue; }
            if (ch === topF.innerQ || ch === "\\n") topF.innerQ = null;
            p++;
            continue;
          }
          if (ch === '"' || ch === "'") { topF.innerQ = ch; p++; continue; }
          if (ch === BT) { frames.push({ braceD: 0, innerQ: null }); p++; continue; }
          if (ch === "{") topF.braceD++;
          else if (ch === "}") topF.braceD--;
          p++;
          continue;
        }
      }
      const bTop = topB();
      if (bTop && bTop.kind === "jsx") {
        if (ch === "<") {
          if (p + 2 < len && s.startsWith("</>", p)) {
            closeBJsx("");
            p += 3;
            bufStrState.lastSig = ">";
            continue;
          }
          const cm = /^<\\/([A-Za-z][A-Za-z0-9_.:-]*)\\s*>/.exec(s.slice(p, Math.min(len, p + 64)));
          if (cm) {
            closeBJsx(cm[1].toLowerCase());
            p += cm[0].length;
            bufStrState.lastSig = ">";
            continue;
          }
          const openTag = scanNonRecursiveJsxOpenTag(s, p, len, true, true);
          if (openTag && openTag.incomplete) break;
          if (openTag && !openTag.eofUnclosed) {
            for (const sp of openTag.attrStrSpans) bufStrState.spans.push(sp);
            const isVoidHtml = /^[a-z]/.test(s[p + 1] || "") && GUARDRAIL_VOID_HTML_TAGS.has(openTag.tag);
            if (!openTag.selfClosing && !isVoidHtml) pushBJsx(openTag.tag);
            p = openTag.end;
            bufStrState.lastSig = ">";
            continue;
          }
        } else if (ch === "{") {
          jNonJsx.push(jStack.length);
          jStack.push({ kind: "expr", braceDepth: 1 });
          bufStrState.lastSig = "{";
        }
        p++;
        continue;
      }
      if (ch === "<" && p + 1 < len && s[p + 1] !== "/" && isJsxStartAllowedAt(s, p, bufStrState.lastSig, 0)) {
        const openTag = scanNonRecursiveJsxOpenTag(s, p, len, false, true);
        if (openTag && openTag.incomplete) break;
        if (openTag && !openTag.eofUnclosed) {
          for (const sp of openTag.attrStrSpans) bufStrState.spans.push(sp);
          const isVoidHtml = /^[a-z]/.test(s[p + 1] || "") && GUARDRAIL_VOID_HTML_TAGS.has(openTag.tag);
          if (!openTag.selfClosing && !isVoidHtml) pushBJsx(openTag.tag);
          p = openTag.end;
          bufStrState.lastSig = ">";
          continue;
        }
      }
      if (ch === '"' || ch === "'") {
        const prev = p > 0 ? s[p - 1] : "";
        const nxt = p + 1 < len ? s[p + 1] : "";
        const isContraction =
          ch === "'" &&
          /[A-Za-z0-9]/.test(prev) &&
          /[A-Za-z]/.test(nxt) &&
          !/(?:^|[^\\w$])(?:return|in|of|case|throw|typeof|void|delete|else|do|await|yield|as|from|import|export|extends|satisfies|new|default|keyof)$/.test(
            s.slice(Math.max(0, p - 24), p)
          );
        if (!isContraction) {
          bufStrState.q = ch;
          bufStrState.qStart = p;
          p++;
          continue;
        }
      } else if (ch === BT) {
        bufStrState.q = BT;
        bufStrState.qStart = p;
        bufStrState.tplFrames = [{ braceD: 0, innerQ: null }];
        p++;
        continue;
      } else if (bTop && bTop.kind === "expr") {
        if (ch === "{") {
          bTop.braceDepth++;
          bufStrState.lastSig = "{";
          p++;
          continue;
        }
        if (ch === "}") {
          bTop.braceDepth--;
          if (bTop.braceDepth === 0) {
            jNonJsx.pop();
            jStack.pop();
          }
          bufStrState.lastSig = "}";
          p++;
          continue;
        }
      }
      if (!/\\s/.test(ch)) bufStrState.lastSig = ch === ">" && p > 0 && s[p - 1] === "=" ? "=>" : ch;
      p++;
    }
    bufStrState.pos = p;
    return { cmtMerged: [], strMerged: mergeSortedSpansLocal(bufStrState.spans) };
  };
  const hasCloseTagFromCur = (rawTagName, afterBufPos) => {
    const bufNonCode = syncBufNonCode();
    if (hasCloseTagAfter(buf, rawTagName, afterBufPos, bufNonCode)) return true;
    return fullSrc ? hasCloseTagAfter(fullSrc, rawTagName, getFullSrcPos ? getFullSrcPos() : afterBufPos) : false;
  };
  const hasMatchedCloseTagFromCur = (rawTagName, afterBufPos) => {
    if (!hasCloseTagFromCur(rawTagName, afterBufPos)) return false;
    const bufNonCode = syncBufNonCode();
    let bufEntry = bufTagBalances.get(rawTagName);
    if (!bufEntry) {
      bufEntry = { pos: [], end: [], bal: [], curBal: 0, lastPosByBal: new Map(), scannedTo: 0 };
      bufTagBalances.set(rawTagName, bufEntry);
    }
    if (!fullSrc) {
      updateTagBalanceEntry(bufEntry, buf, rawTagName, false, bufNonCode);
      return queryTagBalance(bufEntry, afterBufPos, 1).hit;
    }
    updateTagBalanceEntry(bufEntry, buf, rawTagName, true, bufNonCode);
    const br = queryTagBalance(bufEntry, afterBufPos, 1);
    if (br.hit) return true;
    if (br.depthAfter <= 0) return false;
    let fullPos = getFullSrcPos ? getFullSrcPos() : buf.length;
    const fullEntry = getSrcTagBalanceEntry(fullSrc, rawTagName);
    const fPos = fullEntry.pos;
    const fEnd = fullEntry.end;
    let lo = 0;
    let hi = fEnd.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (fEnd[mid] <= fullPos) lo = mid + 1;
      else hi = mid;
    }
    if (lo < fPos.length && fPos[lo] < fullPos) {
      fullPos = fPos[lo];
    }
    return queryTagBalance(fullEntry, fullPos, br.depthAfter).hit;
  };

  const advance = () => {
    while (outIdx < outArr.length) buf += outArr[outIdx++];
    while (curPos < buf.length) {
      const ch = buf[curPos];
      if (quote) {
        if (ch === "\\\\") {
          if (curPos + 1 >= buf.length) break;
          if (buf[curPos + 1] === "\\r" && buf[curPos + 2] === "\\n") {
            curPos += 3;
            continue;
          }
          curPos += 2;
          continue;
        }
        if (quote === BT && ch === "$") {
          if (curPos + 1 >= buf.length) break;
          if (buf[curPos + 1] === "{") {
            stack.push({ kind: "brace", isTpl: true });
            quote = null;
            lastSig = "{";
            curPos += 2;
            continue;
          }
        }
        if (ch === quote || (quote !== BT && ch === "\\n")) {
          lastSig = quote;
          quote = null;
        }
        curPos++;
        continue;
      }
      const t = top();
      if (t && t.kind === "tag") {
        if (t.phase === "generic") {
          if (t.gq) {
            if (ch === "\\\\" && curPos + 1 >= buf.length) break;
            if (ch === "\\\\") {
              curPos += 2;
              continue;
            }
            if (ch === t.gq || (t.gq !== BT && ch === "\\n")) t.gq = null;
            curPos++;
            continue;
          }
          if (ch === '"' || ch === "'" || ch === BT) t.gq = ch;
          else if (ch === "(") t.gParen++;
          else if (ch === ")") t.gParen = Math.max(0, t.gParen - 1);
          else if (ch === "[") t.gBrack++;
          else if (ch === "]") t.gBrack = Math.max(0, t.gBrack - 1);
          else if (ch === "{") t.gBrace++;
          else if (ch === "}") t.gBrace = Math.max(0, t.gBrace - 1);
          else if (t.gParen === 0 && t.gBrack === 0 && t.gBrace === 0) {
            if (ch === "<") t.gAngle++;
            else if (ch === ">" && buf[curPos - 1] !== "=") {
              t.gAngle--;
              if (t.gAngle === 0) {
                if (curPos + 1 >= buf.length) break;
                if (!/[\\s/>]/.test(buf[curPos + 1])) {
                  stack.pop();
                  lastSig = ">";
                  curPos++;
                  continue;
                }
                t.phase = "attrs";
                curPos++;
                continue;
              }
            } else if (ch === ";") {
              stack.pop();
              lastSig = "<";
              continue;
            }
          }
          if (curPos - t.start > 1200) {
            stack.pop();
            continue;
          }
          curPos++;
          continue;
        }
        if (t.q) {
          if (!t.qIsJsxAttr && ch === "\\\\") {
            if (curPos + 1 >= buf.length) break;
            t.nonExprParts.push(ch);
            if (buf[curPos + 1] === "\\r" && curPos + 2 < buf.length && buf[curPos + 2] === "\\n") {
              t.nonExprParts.push("\\r", "\\n");
              curPos += 3;
            } else {
              t.nonExprParts.push(buf[curPos + 1]);
              curPos += 2;
            }
            continue;
          }
          if (t.q === BT && ch === "$") {
            if (curPos + 1 >= buf.length) break;
            if (buf[curPos + 1] === "{") {
              t.nonExprParts.push("$" + "{");
              stack.push({ kind: "brace", isTpl: true, inTagAttr: true, inTagBt: true });
              t.q = null;
              t.qIsJsxAttr = false;
              lastSig = "{";
              curPos += 2;
              continue;
            }
          }
          if (!t.qIsJsxAttr) t.nonExprParts.push(ch);
          if (ch === t.q || (t.q !== BT && !t.qIsJsxAttr && ch === "\\n")) {
            t.q = null;
            t.qIsJsxAttr = false;
            t.lastNonWs = "";
          }
          curPos++;
          continue;
        }
        if (ch === '"' || ch === "'") {
          if (t.lastNonWs !== "=") {
            stack.pop();
            lastSig = "<";
            continue;
          }
          const prefixBody = t.nonExprParts.join("").trim();
          const isExtendsPrefix = /(?:^|\\s)extends(?:\\s+[^\\s=/>]|\\s*\\{)/.test(prefixBody);
          const isTsQuote = isExtendsPrefix || (isTsModDefaultEqPrefix(t.rawTag, prefixBody) && !hasCloseTagFromCur(t.rawTag, curPos + 1));
          t.q = ch;
          t.qIsJsxAttr = !isTsQuote;
          t.lastNonWs = "";
          t.nonExprParts.push(isTsQuote ? ch : " ");
          curPos++;
          continue;
        }
        if (ch === BT) {
          const prefixBody = t.nonExprParts.join("").trim();
          const isExtendsPrefix = /(?:^|\\s)extends(?:\\s+[^\\s=/>]|\\s*\\{)/.test(prefixBody);
          const isTsBt =
            t.lastNonWs === "=" &&
            (isExtendsPrefix || (isTsModDefaultEqPrefix(t.rawTag, prefixBody) && !hasCloseTagFromCur(t.rawTag, curPos + 1)));
          if (!isTsBt) {
            stack.pop();
            lastSig = "<";
            continue;
          }
          t.q = BT;
          t.qIsJsxAttr = false;
          t.lastNonWs = "";
          t.nonExprParts.push(BT);
          curPos++;
          continue;
        }
        if (ch === "{") {
          if (t.lastNonWs !== "=" && /(?:^|\\s)extends\\s*$/.test(t.nonExprParts.slice(-16).join(""))) {
            stack.pop();
            lastSig = "<";
            continue;
          }
          t.lastNonWs = "";
          t.nonExprParts.push("{}");
          stack.push({ kind: "brace", isTpl: false, inTagAttr: true });
          lastSig = "{";
          curPos++;
          continue;
        }
        if (ch === ">") {
          const nonExpr = t.nonExprParts.join("");
          const trimNonExpr = nonExpr.trim();
          const isSelf = t.lastNonWs === "/";
          const isExtendsBad = /(?:^|\\s)extends(?:\\s+(?![=/>\\s])|\\s*\\{)/.test(nonExpr);
          const isTsModifierGeneric = isTsModifierGenericBody(t.rawTag, trimNonExpr);
          let isTsGeneric = isExtendsBad;
          if (!isTsGeneric && (trimNonExpr === "" || isTsModifierGeneric)) {
            const preCtx = buf.slice(Math.max(0, t.start - 32), t.start);
            const isAsyncGeneric = /\\basync\\s*$/.test(preCtx);
            if (/(?:^|[=:({[,;&|?]|=>|\\b(?:default|return|export|type|interface|class|function|const|let|var|new|as|satisfies|async))\\s*$/.test(preCtx)) {
              let afterGt = curPos + 1;
              while (afterGt < buf.length && /\\s/.test(buf[afterGt])) afterGt++;
              if (buf[afterGt] === "(") {
                const rpEnd = findBalancedDelimEnd(buf, afterGt, "(", ")");
                if (rpEnd !== -1) {
                  const afterRpFull = buf.slice(rpEnd + 1, rpEnd + 256);
                  const afterRp = afterRpFull.slice(0, 16);
                  const isArrowAfter = /^\\s*=>/.test(afterRp);
                  const isColonAfter = /^\\s*:/.test(afterRp);
                  if (isArrowAfter || isColonAfter) {
                    const paramInner = buf.slice(afterGt + 1, rpEnd).trim();
                    const hasCloseTag = hasCloseTagFromCur(t.rawTag, rpEnd + 1);
                    const rtKind = isColonAfter ? classifyAfterReturnType(buf, rpEnd + 1) : null;
                    const hasCallSigCloseTag = rtKind === "call-sig" ? hasMatchedCloseTagFromCur(t.rawTag, rpEnd + 1) : hasCloseTag;
                    if (
                      (isArrowAfter && (!hasCloseTag || isAsyncGeneric || /[:?=]|^\\s*$|^\\.\\.\\./.test(paramInner))) ||
                      (isColonAfter &&
                        (rtKind === "arrow" ||
                          (rtKind === "call-sig" &&
                            (paramInner === "" ||
                              (!hasCallSigCloseTag && /^[A-Za-z_$][\\w$]*(?:\\s*,\\s*[A-Za-z_$][\\w$]*)*$/.test(paramInner)) ||
                              /[:?=]|^\\.\\.\\./.test(paramInner))) ||
                          ((!hasCloseTag || isAsyncGeneric) &&
                            (paramInner === "" || /[:?]|^\\.\\.\\./.test(paramInner)))))
                    ) {
                      isTsGeneric = true;
                    }
                  }
                }
              } else if (isTsModifierGeneric && (buf[afterGt] === "{" || /=/.test(trimNonExpr))) {
                if (!hasCloseTagFromCur(t.rawTag, curPos + 1)) isTsGeneric = true;
              }
            }
          }
          const isVoidHtml = /^[a-z]/.test(t.rawTag) && GUARDRAIL_VOID_HTML_TAGS.has(t.tagLower);
          stack.pop();
          if (!isTsGeneric && !isSelf && !isVoidHtml) {
            stack.push({ kind: "jsx", tag: t.tagLower });
          }
          lastSig = ">";
          curPos++;
          continue;
        }
        if (
          ch === "," ||
          ch === ";" ||
          ch === "<" ||
          ch === "&" ||
          ch === "|" ||
          ch === "?" ||
          ch === "(" ||
          ch === ")" ||
          ch === "[" ||
          (ch === "=" && (buf[curPos + 1] === ">" || !t.sawNonWs))
        ) {
          stack.pop();
          lastSig = "<";
          continue;
        }
        t.nonExprParts.push(ch);
        if (!/\\s/.test(ch)) {
          t.sawNonWs = true;
          t.lastNonWs = ch;
        }
        curPos++;
        continue;
      }
      if (t && t.kind === "jsx") {
        if (ch === "<") {
          if (curPos + 1 >= buf.length) break;
          if (buf[curPos + 1] === "/" && buf.indexOf(">", curPos + 2) === -1 && curPos + 80 >= buf.length) break;
          if (buf.startsWith("</>", curPos)) {
            stack.pop();
            curPos += 3;
            lastSig = ">";
            continue;
          }
          const cm = /^<\\/([A-Za-z][A-Za-z0-9_.:-]*)\\s*>/.exec(buf.slice(curPos, curPos + 64));
          if (cm) {
            const closeTag = cm[1].toLowerCase();
            for (let si = stack.length - 1; si >= 0; si--) {
              if (stack[si].kind !== "jsx") break;
              if (stack[si].tag === closeTag) {
                stack.splice(si);
                break;
              }
            }
            curPos += cm[0].length;
            lastSig = ">";
            continue;
          }
          if (buf.startsWith("<>", curPos)) {
            stack.push({ kind: "jsx", tag: "" });
            curPos += 2;
            lastSig = ">";
            continue;
          }
          const om = /^<([A-Za-z][A-Za-z0-9_.:-]*)/.exec(buf.slice(curPos, curPos + 64));
          if (om) {
            const rawTag = om[1];
            const afterTag = curPos + 1 + rawTag.length;
            if (afterTag >= buf.length) break;
            const nextC = buf[afterTag];
            if (nextC === "<") {
              if (/^[A-Z]/.test(rawTag) || rawTag.includes(".")) {
                stack.push({
                  kind: "tag",
                  start: curPos,
                  rawTag,
                  tagLower: rawTag.toLowerCase(),
                  phase: "generic",
                  gAngle: 1,
                  gParen: 0,
                  gBrack: 0,
                  gBrace: 0,
                  gq: null,
                  q: null,
                  qIsJsxAttr: false,
                  sawNonWs: false,
                  lastNonWs: "",
                  nonExprParts: [],
                });
                curPos = afterTag + 1;
                continue;
              }
            } else if (/[\\s/>]/.test(nextC)) {
              stack.push({
                kind: "tag",
                start: curPos,
                rawTag,
                tagLower: rawTag.toLowerCase(),
                phase: "attrs",
                gAngle: 0,
                gParen: 0,
                gBrack: 0,
                gBrace: 0,
                gq: null,
                q: null,
                qIsJsxAttr: false,
                sawNonWs: false,
                lastNonWs: "",
                nonExprParts: [],
              });
              curPos = afterTag;
              continue;
            }
          }
        } else if (ch === "{") {
          if (onJsxChildBrace) onJsxChildBrace(curPos);
          stack.push({ kind: "brace", isTpl: false });
          lastSig = "{";
          curPos++;
          continue;
        }
        curPos++;
        continue;
      }
      if (ch === "/") {
        const nx = (curPos + 1 < buf.length && buf[curPos + 1]) || "";
        if (
          nx !== "/" &&
          nx !== "*" &&
          nx !== ">" &&
          !(curPos > 0 && buf[curPos - 1] === "<" && (!nx || /[A-Za-z>\\s]/.test(nx)))
        ) {
          const lbStart = Math.max(0, curPos - 8192);
          const reEnd = skipJsRegexLiteral(buf, curPos, lastSig, lbStart, false, false, closeParenCtrl);
          if (reEnd !== -1 && reEnd <= buf.length) {
            lastSig = "/";
            curPos = reEnd;
            continue;
          }
        }
      }
      if (ch === '"' || ch === "'" || ch === BT) {
        const isJsKwBefore =
          ch === "'" &&
          /(?:^|[^\\w$])(?:import|from|export|return|case|throw|typeof|void|delete|else|do|await|yield|as|extends|satisfies|new|default|keyof|in|of)$/.test(
            buf.slice(Math.max(0, curPos - 24), curPos)
          );
        const isContract =
          ch === "'" &&
          !isJsKwBefore &&
          curPos > 0 &&
          /[A-Za-z0-9]/.test(buf[curPos - 1]) &&
          curPos + 1 < buf.length &&
          /[A-Za-z]/.test(buf[curPos + 1]);
        if (!isContract) quote = ch;
        curPos++;
        continue;
      }
      if (ch === "<") {
        if (curPos + 1 >= buf.length) break;
        if (isJsxStartAllowedAt(buf, curPos, lastSig, 0)) {
          if (buf.startsWith("<>", curPos)) {
            stack.push({ kind: "jsx", tag: "" });
            curPos += 2;
            lastSig = ">";
            continue;
          }
          const om = /^<([A-Za-z][A-Za-z0-9_.:-]*)/.exec(buf.slice(curPos, curPos + 64));
          if (om) {
            const rawTag = om[1];
            const afterTag = curPos + 1 + rawTag.length;
            if (afterTag >= buf.length) break;
            const nextC = buf[afterTag];
            if (nextC === "<") {
              if (/^[A-Z]/.test(rawTag) || rawTag.includes(".")) {
                stack.push({
                  kind: "tag",
                  start: curPos,
                  rawTag,
                  tagLower: rawTag.toLowerCase(),
                  phase: "generic",
                  gAngle: 1,
                  gParen: 0,
                  gBrack: 0,
                  gBrace: 0,
                  gq: null,
                  q: null,
                  qIsJsxAttr: false,
                  sawNonWs: false,
                  lastNonWs: "",
                  nonExprParts: [],
                });
                curPos = afterTag + 1;
                continue;
              }
            } else if (/[\\s/>]/.test(nextC)) {
              stack.push({
                kind: "tag",
                start: curPos,
                rawTag,
                tagLower: rawTag.toLowerCase(),
                phase: "attrs",
                gAngle: 0,
                gParen: 0,
                gBrack: 0,
                gBrace: 0,
                gq: null,
                q: null,
                qIsJsxAttr: false,
                sawNonWs: false,
                lastNonWs: "",
                nonExprParts: [],
              });
              curPos = afterTag;
              continue;
            }
          }
        }
        lastSig = "<";
        curPos++;
        continue;
      }
      if (ch === "{") {
        stack.push({ kind: "brace", isTpl: false });
        lastSig = "{";
      } else if (ch === "}") {
        if (t && t.kind === "brace") {
          const popped = stack.pop();
          if (popped.isTpl) {
            if (popped.inTagBt) {
              const tagTop = top();
              if (tagTop && tagTop.kind === "tag") {
                tagTop.q = BT;
                tagTop.qIsJsxAttr = false;
                tagTop.nonExprParts.push("_}");
              }
            } else {
              quote = BT;
            }
            curPos++;
            continue;
          }
        }
        lastSig = "}";
      } else if (ch === "(") {
        parenStack.push(isCtrlParenBefore(buf.slice(Math.max(0, curPos - 512), curPos)));
        stack.push({ kind: "paren" });
        lastSig = "(";
      } else if (ch === ")") {
        if (t && t.kind === "paren") stack.pop();
        const isCtrl = parenStack.length > 0 && parenStack.pop();
        closeParenCtrl.set(curPos, isCtrl);
        lastSig = isCtrl ? "control)" : ")";
      } else if (!/\\s/.test(ch)) {
        lastSig = ch === ">" && curPos > 0 && buf[curPos - 1] === "=" ? "=>" : ch;
      }
      curPos++;
    }
  };
  const cursor = () => {
    advance();
    const tEnd = top();
    return Boolean(tEnd && tEnd.kind === "jsx");
  };
  cursor.inOpenTagAttrAssign = () => {
    advance();
    const tEnd = top();
    if (!(tEnd && tEnd.kind === "tag" && tEnd.phase === "attrs" && tEnd.q === null && tEnd.lastNonWs === "=")) return false;
    const prefixBody = tEnd.nonExprParts.join("").trim();
    if (prefixBody === "=" || /(?:^|\\s)extends(?:\\s+[^\\s=/>]|\\s*\\{)/.test(prefixBody)) return false;
    if (isTsModDefaultEqPrefix(tEnd.rawTag, prefixBody) && !hasCloseTagFromCur(tEnd.rawTag, curPos + 1)) return false;
    return true;
  };
  cursor.inOpenTagAttr = () => {
    advance();
    const tEnd = top();
    return Boolean(tEnd && tEnd.kind === "tag" && tEnd.phase === "attrs" && tEnd.q === null);
  };
  return cursor;
}

function skipWsAndBlockCommentsBack(str, pos, minStart = 0, allowNewlines = true) {
  let cur = pos;
  while (cur >= minStart) {
    while (
      cur >= minStart &&
      (allowNewlines ? /\\s/.test(str[cur]) : str[cur] === " " || str[cur] === "\\t" || str[cur] === "\\r")
    ) {
      cur--;
    }
    if (cur >= minStart + 1 && str[cur] === "/" && str[cur - 1] === "*") {
      const openC = str.lastIndexOf("/*", cur - 2);
      if (openC !== -1 && openC >= minStart) {
        if (!allowNewlines && str.slice(openC, cur + 1).includes("\\n")) break;
        cur = openC - 1;
        continue;
      }
    }
    break;
  }
  return cur;
}

const SRC_LINE_SLASH_CACHE = new Map();
function getLineSlashIndex(s) {
  if (!s || s.length < 2048) return null;
  let cached = SRC_LINE_SLASH_CACHE.get(s);
  if (cached) {
    SRC_LINE_SLASH_CACHE.delete(s);
    SRC_LINE_SLASH_CACHE.set(s, cached);
    return cached;
  }
  const nlOffsets = [];
  for (let p = s.indexOf("\\n"); p !== -1; p = s.indexOf("\\n", p + 1)) nlOffsets.push(p);
  const ssOffsets = [];
  for (let p = s.indexOf("//"); p !== -1; p = s.indexOf("//", p + 2)) ssOffsets.push(p);
  cached = { nlOffsets, ssOffsets, lcCache: new Map() };
  if (SRC_LINE_SLASH_CACHE.size >= 8) {
    SRC_LINE_SLASH_CACHE.delete(SRC_LINE_SLASH_CACHE.keys().next().value);
  }
  SRC_LINE_SLASH_CACHE.set(s, cached);
  return cached;
}

function runLineCommentScan(str, scanStart, endLimit, allowJsx, lineStart, fullCache = null) {
  const BT = String.fromCharCode(96);
  const lineComments = fullCache ? fullCache.lineComments : null;
  const blockSpans = fullCache ? fullCache.blockSpans : null;
  const nlOffsets = fullCache ? fullCache.nlOffsets : null;
  const ssOffsets = fullCache ? fullCache.ssOffsets : null;
  let nlIdx = 0;
  let curLineStart = scanStart;
  if (nlOffsets) {
    while (nlIdx < nlOffsets.length && nlOffsets[nlIdx] < scanStart) nlIdx++;
  }
  let ssIdx = 0;
  if (ssOffsets) {
    while (ssIdx < ssOffsets.length && ssOffsets[ssIdx] < scanStart) ssIdx++;
  }
  const syncLine = (pos) => {
    if (!nlOffsets) return;
    while (nlIdx < nlOffsets.length && nlOffsets[nlIdx] < pos) {
      curLineStart = nlOffsets[nlIdx] + 1;
      nlIdx++;
    }
  };
  const nextNlFrom = (pos) => {
    if (!nlOffsets) return str.indexOf("\\n", pos);
    while (nlIdx < nlOffsets.length && nlOffsets[nlIdx] < pos) {
      curLineStart = nlOffsets[nlIdx] + 1;
      nlIdx++;
    }
    return nlIdx < nlOffsets.length ? nlOffsets[nlIdx] : -1;
  };
  const hasSsInRange = (from, to) => {
    if (!ssOffsets) return false;
    while (ssIdx < ssOffsets.length && ssOffsets[ssIdx] < from) ssIdx++;
    return ssIdx < ssOffsets.length && ssOffsets[ssIdx] < to;
  };
  let q = null;
  let qInJsxAttr = false;
  let lastSig = "";
  const pStack = [];
  const stack = [];
  let lastIdent = "";
  let prevIdent = "";
  let lastIdentIsMember = false;
  let sawNewline = false;
  const resetIdent = () => { lastIdent = ""; prevIdent = ""; lastIdentIsMember = false; };
  for (let k = scanStart; k < endLimit; k++) {
    if (lineComments) syncLine(k);
    const ch = str[k];
    if (q) {
      if (!qInJsxAttr && ch === "\\\\" && k + 1 < endLimit) {
        sawNewline = str[k + 1] === "\\n";
        k++;
        continue;
      }
      if (q === BT && ch === "$" && k + 1 < endLimit && str[k + 1] === "{") {
        stack.push({ kind: "tpl", braceDepth: 0 });
        q = null;
        qInJsxAttr = false;
        lastSig = "{";
        resetIdent();
        sawNewline = false;
        k++;
        continue;
      }
      if (ch === q || (!qInJsxAttr && q !== BT && ch === "\\n")) {
        const closedQuote = ch === q;
        q = null;
        qInJsxAttr = false;
        lastSig = ch;
        resetIdent();
        sawNewline = !closedQuote && ch === "\\n";
      } else if (ch === "\\n") {
        sawNewline = true;
      }
      continue;
    }
    const top = stack.length > 0 ? stack[stack.length - 1] : null;
    if (top && top.kind === "jsxTag") {
      if (ch === '"' || ch === "'" || (top.gDepth > 0 && ch === BT)) {
        q = ch;
        qInJsxAttr = ch !== BT;
        lastSig = ch;
        resetIdent();
        sawNewline = false;
        continue;
      }
      if (ch === "{") { stack.push({ kind: "expr", braceDepth: 0 }); lastSig = "{"; resetIdent(); sawNewline = false; continue; }
      if (ch === "/" && k + 1 < endLimit && str[k + 1] === "/") {
        if (lineComments) {
          lineComments.set(curLineStart, k);
          const nl = nextNlFrom(k + 2);
          if (nl === -1 || nl >= endLimit) break;
          sawNewline = true;
          k = nl;
          continue;
        }
        if (k >= lineStart) return k;
        const nl = str.indexOf("\\n", k + 2);
        if (nl === -1 || nl >= endLimit) return -1;
        sawNewline = true;
        k = nl;
        continue;
      }
      if (ch === "/" && k + 1 < endLimit && str[k + 1] === "*") {
        const ce = str.indexOf("*/", k + 2);
        if (lineComments) {
          if (ce === -1 || ce + 2 > endLimit) {
            blockSpans.push([k, endLimit]);
            break;
          }
          blockSpans.push([k, ce + 2]);
          if (str.slice(k, ce + 2).includes("\\n")) sawNewline = true;
          k = ce + 1;
          continue;
        }
        if (ce === -1 || ce + 2 > endLimit) return -1;
        if (str.slice(k, ce + 2).includes("\\n")) sawNewline = true;
        k = ce + 1;
        continue;
      }
      if (ch === "<") {
        top.gDepth++;
        lastSig = "<";
        resetIdent();
        sawNewline = false;
      } else if (ch === ">" && str[k - 1] !== "=") {
        if (top.gDepth > 0) {
          top.gDepth--;
          lastSig = ">";
          resetIdent();
          sawNewline = false;
        } else {
          const isSelf = lastSig === "/";
          const isVoid = top.isLower && GUARDRAIL_VOID_HTML_TAGS.has(top.tag);
          stack.pop();
          if (!isSelf && !isVoid) stack.push({ kind: "jsx", tag: top.tag });
          lastSig = "jsx>";
          resetIdent();
          sawNewline = false;
        }
      } else if (ch === "\\n") {
        sawNewline = true;
      } else if (!/\\s/.test(ch)) {
        lastSig = ch;
        resetIdent();
        sawNewline = false;
      }
      continue;
    }
    if (top && top.kind === "jsx") {
      if (ch === "{") { stack.push({ kind: "expr", braceDepth: 0 }); lastSig = "{"; resetIdent(); sawNewline = false; continue; }
      if (ch === "<") {
        if (str.startsWith("<!--", k)) {
          const ce = findHtmlCommentClose(str, k);
          if (ce === -1 || ce > endLimit) {
            if (lineComments) break;
            return -1;
          }
          k = ce - 1;
          continue;
        }
        if (str[k + 1] === "/") {
          const closeM = /^<\\/\\s*([A-Za-z][A-Za-z0-9_.:-]*)?\\s*>/.exec(str.slice(k, Math.min(endLimit, k + 80)));
          if (closeM) {
            const ct = (closeM[1] || "").toLowerCase();
            if (!ct) stack.pop();
            else {
              for (let si = stack.length - 1; si >= 0; si--) {
                if (stack[si].kind !== "jsx") break;
                if (stack[si].tag === ct) { stack.length = si; break; }
              }
            }
            lastSig = "jsx>";
            resetIdent();
            sawNewline = false;
            k += closeM[0].length - 1;
            continue;
          }
        }
        if (str[k + 1] === ">") {
          stack.push({ kind: "jsx", tag: "" });
          lastSig = "jsx>";
          resetIdent();
          sawNewline = false;
          k++;
          continue;
        }
        if (/[A-Za-z]/.test(str[k + 1] || "")) {
          const openRes = parseJsxOpenTagAt(str, k);
          if (openRes) {
            let fastJump = openRes.end <= endLimit;
            if (fastJump && lineComments) {
              const tagNl = nextNlFrom(k);
              fastJump = tagNl === -1 || tagNl >= openRes.end || !hasSsInRange(k, openRes.end);
            }
            if (fastJump) {
              const isVoid = /^[a-z]/.test(str[k + 1] || "") && GUARDRAIL_VOID_HTML_TAGS.has(openRes.tag);
              if (!openRes.selfClosing && !isVoid) stack.push({ kind: "jsx", tag: openRes.tag });
              lastSig = "jsx>";
              resetIdent();
              sawNewline = false;
              k = openRes.end - 1;
              continue;
            }
            const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)/.exec(str.slice(k, Math.min(endLimit, k + 64)));
            if (tm) {
              stack.push({ kind: "jsxTag", tag: tm[1].toLowerCase(), isLower: /^[a-z]/.test(tm[1]), gDepth: 0 });
              lastSig = "";
              resetIdent();
              sawNewline = false;
              k += tm[0].length - 1;
              continue;
            }
          }
        }
      }
      continue;
    }
    if (top && (top.kind === "tpl" || top.kind === "expr")) {
      if (ch === "{") { top.braceDepth++; lastSig = "{"; resetIdent(); sawNewline = false; continue; }
      if (ch === "}") {
        if (top.braceDepth === 0) {
          stack.pop();
          if (top.kind === "tpl") { q = BT; qInJsxAttr = false; resetIdent(); sawNewline = false; continue; }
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
          stack.push({ kind: "jsx", tag: "" });
          lastSig = "jsx>";
          resetIdent();
          sawNewline = false;
          k++;
          continue;
        }
        const openRes = parseJsxOpenTagAt(str, k);
        if (openRes) {
          let fastJump = openRes.end <= endLimit;
          if (fastJump && lineComments) {
            const tagNl = nextNlFrom(k);
            fastJump = tagNl === -1 || tagNl >= openRes.end || !hasSsInRange(k, openRes.end);
          }
          if (fastJump) {
            const isVoid = /^[a-z]/.test(str[k + 1] || "") && GUARDRAIL_VOID_HTML_TAGS.has(openRes.tag);
            if (!openRes.selfClosing && !isVoid) stack.push({ kind: "jsx", tag: openRes.tag });
            lastSig = "jsx>";
            resetIdent();
            sawNewline = false;
            k = openRes.end - 1;
            continue;
          }
          const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)/.exec(str.slice(k, Math.min(endLimit, k + 64)));
          if (tm) {
            stack.push({ kind: "jsxTag", tag: tm[1].toLowerCase(), isLower: /^[a-z]/.test(tm[1]), gDepth: 0 });
            lastSig = "";
            resetIdent();
            sawNewline = false;
            k += tm[0].length - 1;
            continue;
          }
        }
      }
    }
    if (ch === "/" && k + 1 < endLimit && str[k + 1] === "/") {
      if (lineComments) {
        lineComments.set(curLineStart, k);
        const nl = nextNlFrom(k + 2);
        if (nl === -1 || nl >= endLimit) break;
        sawNewline = true;
        k = nl;
        continue;
      }
      if (k >= lineStart) return k;
      const nl = str.indexOf("\\n", k + 2);
      if (nl === -1 || nl >= endLimit) return -1;
      sawNewline = true;
      k = nl;
      continue;
    }
    if (ch === "/" && k + 1 < endLimit && str[k + 1] === "*") {
      const ce = str.indexOf("*/", k + 2);
      if (lineComments) {
        if (ce === -1 || ce + 2 > endLimit) {
          blockSpans.push([k, endLimit]);
          break;
        }
        blockSpans.push([k, ce + 2]);
        if (str.slice(k, ce + 2).includes("\\n")) sawNewline = true;
        k = ce + 1;
        continue;
      }
      if (ce === -1 || ce + 2 > endLimit) return -1;
      if (str.slice(k, ce + 2).includes("\\n")) sawNewline = true;
      k = ce + 1;
      continue;
    }
    if (ch === "/") {
      const canRegex =
        !(k > scanStart && str[k - 1] === "<" && (!str[k + 1] || /[A-Za-z>\\s]/.test(str[k + 1]))) &&
        (lastSig === "" ||
          lastSig === "control)" ||
          lastSig === "=>" ||
          lastSig === "kw" ||
          (lastSig.length === 1 && /[=([,:;!&|?{}~+\\-*%^<>]/.test(lastSig)));
      if (canRegex) {
        const reEnd = skipJsRegexLiteral(str, k, "=", k, allowJsx, false);
        if (reEnd !== -1 && reEnd <= endLimit) {
          lastSig = "/";
          resetIdent();
          sawNewline = false;
          k = reEnd - 1;
          continue;
        }
      }
    }
    if (ch === '"' || ch === "'" || ch === BT) {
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
      while (wEnd < endLimit && /[A-Za-z0-9_$]/.test(str[wEnd])) wEnd++;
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
      const isCtrl = !lastIdentIsMember && (/^(?:if|while|for|with|catch|switch)$/.test(lastIdent) || (lastIdent === "await" && prevIdent === "for"));
      pStack.push(isCtrl);
      lastSig = "(";
      resetIdent();
      sawNewline = false;
    } else if (ch === ")") {
      lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      resetIdent();
      sawNewline = false;
    } else if (ch === "=" && k + 1 < endLimit && str[k + 1] === ">") {
      lastSig = "=>";
      resetIdent();
      sawNewline = false;
      k++;
    } else if ((ch === "+" || ch === "-") && k + 1 < endLimit && str[k + 1] === ch) {
      const isPost = !sawNewline && (lastSig === "id" || lastSig === ")" || lastSig === "]" || lastSig === "tsNonNull");
      lastSig = isPost ? "postIncDec" : ch;
      resetIdent();
      sawNewline = false;
      k++;
    } else if (ch === "!") {
      if (k + 1 < endLimit && str[k + 1] === "=") {
        lastSig = "=";
        k += k + 2 < endLimit && str[k + 2] === "=" ? 2 : 1;
      } else if (!sawNewline && (lastSig === "id" || lastSig === ")" || lastSig === "]" || lastSig === "tsNonNull")) {
        lastSig = "tsNonNull";
      } else {
        lastSig = "!";
      }
      resetIdent();
      sawNewline = false;
    } else if (ch === "\\n") {
      sawNewline = true;
    } else if (!/\\s/.test(ch)) {
      lastSig = ch;
      resetIdent();
      sawNewline = false;
    }
  }
  return -1;
}

function getLineCommentState(str, minStart, allowJsx, lsMeta) {
  const key = minStart + ":" + (allowJsx ? 1 : 0);
  let state = lsMeta.lcCache.get(key);
  if (state) return state;
  if (minStart !== 0 && lsMeta.lcCache.size >= 16) return null;
  const lineComments = new Map();
  const blockSpans = [];
  runLineCommentScan(str, minStart, str.length, allowJsx, -1, {
    lineComments,
    blockSpans,
    nlOffsets: lsMeta.nlOffsets,
    ssOffsets: lsMeta.ssOffsets,
  });
  state = { lineComments, blockSpans };
  lsMeta.lcCache.set(key, state);
  return state;
}

function findLineCommentStartOnLine(str, lineStart, lineEnd, minStart = lineStart, allowJsx = true) {
  const lsStart = Math.max(0, lineStart);
  const firstRel = str.slice(lsStart, lineEnd).indexOf("//");
  if (firstRel === -1) return -1;
  const firstSlash = lsStart + firstRel;
  if (firstSlash >= lineEnd) return -1;
  const lsMeta = getLineSlashIndex(str);
  if (lsMeta && (minStart === 0 || lineEnd - minStart > 4096)) {
    const state = getLineCommentState(str, minStart, allowJsx, lsMeta);
    if (state) {
      const hit = state.lineComments.get(lineStart);
      return hit !== undefined && hit < lineEnd ? hit : -1;
    }
  }
  let anchor = Math.max(minStart, lineStart - 4096);
  if (lsMeta) {
    const baseState = getLineCommentState(str, 0, allowJsx, lsMeta);
    const spans = baseState ? baseState.blockSpans : null;
    if (spans && spans.length > 0) {
      let lo = 0;
      let hi = spans.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (spans[mid][0] < lineStart) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0) {
        const [bs, be] = spans[lo - 1];
        if (bs >= minStart && be > lineStart) {
          if (be > lineEnd) return -1;
          if (bs < anchor) anchor = bs;
        }
      }
    }
  } else {
    const prevBlockOpen = str.lastIndexOf("/*", lineStart);
    const prevBlockClose = str.lastIndexOf("*/", lineStart);
    const maybeInBlock = prevBlockOpen >= minStart && prevBlockOpen > prevBlockClose;
    if (maybeInBlock && prevBlockOpen < anchor) anchor = prevBlockOpen;
  }
  let scanStart = minStart;
  if (anchor > minStart) {
    const prevNl = str.lastIndexOf("\\n", anchor);
    scanStart = prevNl !== -1 && prevNl + 1 >= minStart ? prevNl + 1 : minStart;
  }
  while (scanStart > minStart) {
    let prevEnd = scanStart - 1;
    if (str[prevEnd] === "\\n") prevEnd--;
    if (prevEnd >= minStart && str[prevEnd] === "\\r") prevEnd--;
    if (prevEnd >= minStart && str[prevEnd] === "\\\\") {
      const prevNl = str.lastIndexOf("\\n", prevEnd);
      scanStart = prevNl !== -1 && prevNl + 1 >= minStart ? prevNl + 1 : minStart;
    } else {
      break;
    }
  }
  return runLineCommentScan(str, scanStart, lineEnd, allowJsx, lineStart, null);
}

function skipWsAndJsCommentsBack(str, pos, minStart = 0, allowJsx = true) {
  let lsMeta = str && str.length >= 2048 ? SRC_LINE_SLASH_CACHE.get(str) || null : null;
  let cur = pos;
  while (cur >= minStart) {
    while (cur >= minStart && /\\s/.test(str[cur])) cur--;
    if (cur < minStart) break;
    let lineStart;
    let hasSlashSlash = false;
    if (lsMeta) {
      const nl = lsMeta.nlOffsets;
      let lo = 0;
      let hi = nl.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (nl[mid] <= cur) lo = mid + 1;
        else hi = mid;
      }
      const prevNl = lo > 0 ? nl[lo - 1] : -1;
      lineStart = Math.max(minStart, prevNl + 1);
      const ss = lsMeta.ssOffsets;
      let sLo = 0;
      let sHi = ss.length;
      while (sLo < sHi) {
        const mid = (sLo + sHi) >>> 1;
        if (ss[mid] < lineStart) sLo = mid + 1;
        else sHi = mid;
      }
      hasSlashSlash = sLo < ss.length && ss[sLo] < cur + 1;
    } else {
      lineStart = Math.max(minStart, str.lastIndexOf("\\n", cur) + 1);
      hasSlashSlash = str.slice(lineStart, cur + 1).includes("//");
      if (str.length >= 2048 && (hasSlashSlash || cur - lineStart >= 2048)) {
        lsMeta = getLineSlashIndex(str);
      }
    }
    if (hasSlashSlash) {
      const lc = findLineCommentStartOnLine(str, lineStart, cur + 1, minStart, allowJsx);
      if (lc !== -1) {
        cur = lc - 1;
        continue;
      }
    }
    if (cur >= minStart + 1 && str[cur] === "/" && str[cur - 1] === "*") {
      const openC = str.lastIndexOf("/*", cur - 2);
      if (openC !== -1 && openC >= minStart) {
        cur = openC - 1;
        continue;
      }
    }
    break;
  }
  return cur;
}

function isCtrlParenBefore(prefix, includeSwitchCatch = false) {
  const s = String(prefix || "");
  const end = skipWsAndBlockCommentsBack(s, s.length - 1, 0, true);
  if (end < 0) return false;
  const trimmed = s.slice(0, end + 1);
  const kwRe = includeSwitchCatch
    ? /(?:^|[^\\w$])(if|while|with|switch|catch|await|for)$/
    : /(?:^|[^\\w$])(if|while|with|await|for)$/;
  const m = kwRe.exec(trimmed);
  if (!m) return false;
  let kwStart = trimmed.length - m[1].length;
  if (m[1] === "await") {
    const beforeAwait = skipWsAndBlockCommentsBack(trimmed, kwStart - 1, 0, true);
    if (beforeAwait < 0) return false;
    const fm = /(?:^|[^\\w$])(for)$/.exec(trimmed.slice(0, beforeAwait + 1));
    if (!fm) return false;
    kwStart = beforeAwait + 1 - fm[1].length;
  }
  const beforeKw = skipWsAndBlockCommentsBack(trimmed, kwStart - 1, 0, true);
  return !(beforeKw >= 0 && trimmed[beforeKw] === ".");
}

function advanceTemplateEscapeOutsideQuote(s, idx, end) {
  let bs = 0;
  while (idx + bs < end && s[idx + bs] === "\\\\") bs++;
  if (bs === 0) return idx;
  const afterBs = idx + bs < end ? s[idx + bs] : "";
  if (afterBs === "'" || afterBs === '"') {
    return idx + (bs % 4 === 0 ? bs : bs + 1);
  }
  return idx + (bs % 2 === 1 && idx + bs < end ? bs + 1 : bs);
}

function advanceTemplateEscapeInsideQuote(s, idx, end, quoteChar) {
  let bs = 0;
  while (idx + bs < end && s[idx + bs] === "\\\\") bs++;
  if (bs === 0) return { nextIdx: idx, escapedQuote: false };
  const afterBs = idx + bs < end ? s[idx + bs] : "";
  if (afterBs === quoteChar) {
    if (bs % 4 === 2 || bs % 4 === 3) {
      return { nextIdx: idx + bs + 1, escapedQuote: true };
    }
    return { nextIdx: idx + bs, escapedQuote: false };
  }
  return { nextIdx: idx + (bs % 2 === 1 && idx + bs < end ? bs + 1 : bs), escapedQuote: false };
}

const COLOR_FN_PAREN_CACHE = new Map();

function findColorFnParenEnd(s, openIdx) {
  if (!s || openIdx < 0 || openIdx >= s.length) return -1;
  let cache = s.length >= 256 ? COLOR_FN_PAREN_CACHE.get(s) : null;
  if (cache) {
    COLOR_FN_PAREN_CACHE.delete(s);
    COLOR_FN_PAREN_CACHE.set(s, cache);
    if (openIdx >= cache.from && cache.map) {
      return cache.map.get(openIdx) ?? -1;
    }
  }
  let d = 1;
  let q = null;
  let i = openIdx + 1;
  while (i < s.length && d > 0) {
    const ch = s[i];
    if (q) {
      if (ch === "\\\\" && i + 1 < s.length) { i += 2; continue; }
      if (ch === q || ch === "\\n") q = null;
    } else if (ch === '"' || ch === "'") q = ch;
    else if (ch === "(") d++;
    else if (ch === ")") d--;
    i++;
  }
  if (d === 0) return i - 1;
  if (s.length >= 256) {
    const map = new Map();
    const stack = [openIdx];
    let cq = null;
    for (let j = openIdx + 1; j < s.length; j++) {
      const ch = s[j];
      if (cq) {
        if (ch === "\\\\" && j + 1 < s.length) { j++; continue; }
        if (ch === cq || ch === "\\n") cq = null;
        continue;
      }
      if (ch === '"' || ch === "'") { cq = ch; continue; }
      if (ch === "(") stack.push(j);
      else if (ch === ")" && stack.length > 0) map.set(stack.pop(), j);
    }
    const nextCache = { from: openIdx, map };
    if (COLOR_FN_PAREN_CACHE.size >= 8) {
      COLOR_FN_PAREN_CACHE.delete(COLOR_FN_PAREN_CACHE.keys().next().value);
    }
    COLOR_FN_PAREN_CACHE.set(s, nextCache);
  }
  return -1;
}

function findCssUrlParenClose(str, openP, cache, allowBackticks = false) {
  if (cache && cache.map && openP >= cache.from) return cache.map.get(openP) ?? -1;
  const BT = String.fromCharCode(96);
  let uj = openP + 1;
  let ud = 1;
  let uq = null;
  while (uj < str.length && ud > 0) {
    const uc = str[uj];
    if (uq) {
      if (uc === "\\\\" && uj + 1 < str.length) {
        uj += 2;
        continue;
      }
      if (uc === uq || (uq !== BT && uc === "\\n")) uq = null;
      uj++;
      continue;
    }
    if (uc === "\\\\" && uj + 1 < str.length) {
      uj += 2;
      continue;
    }
    if (uc === '"' || uc === "'" || (allowBackticks && uc === BT)) {
      uq = uc;
      uj++;
      continue;
    }
    if (uc === "(") ud++;
    else if (uc === ")") ud--;
    uj++;
  }
  if (ud === 0) return uj;
  if (cache) {
    const map = new Map();
    const stack = [openP];
    let q = null;
    for (let j = openP + 1; j < str.length; j++) {
      const uc = str[j];
      if (q) {
        if (uc === "\\\\" && j + 1 < str.length) {
          j++;
          continue;
        }
        if (uc === q || (q !== BT && uc === "\\n")) q = null;
        continue;
      }
      if (uc === "\\\\" && j + 1 < str.length) {
        j++;
        continue;
      }
      if (uc === '"' || uc === "'" || (allowBackticks && uc === BT)) {
        q = uc;
        continue;
      }
      if (uc === "(") stack.push(j);
      else if (uc === ")" && stack.length > 0) map.set(stack.pop(), j + 1);
    }
    cache.from = openP;
    cache.map = map;
  }
  return -1;
}

function replaceBalancedVarCalls(str) {
  const s = String(str || "");
  let out = "";
  let pos = 0;
  const re = /\\bvar\\s*\\(\\s*--/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m.index < pos) continue;
    if (m.index > 0 && /[a-zA-Z0-9_-]/.test(s[m.index - 1])) continue;
    const openIdx = s.indexOf("(", m.index);
    const closeIdx = findColorFnParenEnd(s, openIdx);
    if (closeIdx !== -1) {
      out += s.slice(pos, m.index) + "var(--_)";
      pos = closeIdx + 1;
      re.lastIndex = pos;
    }
  }
  return out + s.slice(pos);
}

function collectBalancedVarSpans(str) {
  const s = String(str || "");
  const spans = [];
  let pos = 0;
  const re = /\\bvar\\s*\\(\\s*--/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m.index < pos) continue;
    if (m.index > 0 && /[a-zA-Z0-9_-]/.test(s[m.index - 1])) continue;
    const openIdx = s.indexOf("(", m.index);
    const closeIdx = findColorFnParenEnd(s, openIdx);
    if (closeIdx !== -1) {
      spans.push([m.index, closeIdx + 1]);
      pos = closeIdx + 1;
      re.lastIndex = pos;
    }
  }
  return spans;
}

function splitTopLevelCssCommas(inner) {
  const s = String(inner || "");
  const parts = [];
  let start = 0;
  let d = 0;
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\\\" && i + 1 < s.length) i++;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === "(") d++;
    else if (c === ")" && d > 0) d--;
    else if (c === "," && d === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

function splitFirstTopLevelSlash(inner) {
  const s = String(inner || "");
  let d = 0;
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\\\" && i + 1 < s.length) i++;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === "(") d++;
    else if (c === ")" && d > 0) d--;
    else if (c === "/" && d === 0) return [s.slice(0, i), s.slice(i + 1)];
  }
  return null;
}

function buildColorFnScanIndex(rawStr) {
  const s = String(rawStr || "");
  const n = s.length;
  const parenClose = new Int32Array(n).fill(-1);
  const pStack = [];
  let pq = null;
  for (let j = 0; j < n; j++) {
    const ch = s[j];
    if (pq) {
      if (ch === "\\\\" && j + 1 < n) { j++; continue; }
      if (ch === pq || ch === "\\n") pq = null;
      continue;
    }
    if (ch === '"' || ch === "'") { pq = ch; continue; }
    if (ch === "(") pStack.push(j);
    else if (ch === ")" && pStack.length > 0) parenClose[pStack.pop()] = j;
  }

  const varSpans = [];
  const varRe = /\\bvar\\s*\\(\\s*--/gi;
  let varPos = 0;
  let vm;
  while ((vm = varRe.exec(s)) !== null) {
    if (vm.index < varPos) continue;
    if (vm.index > 0 && /[a-zA-Z0-9_-]/.test(s[vm.index - 1])) continue;
    const openIdx = s.indexOf("(", vm.index);
    const closeIdx = parenClose[openIdx];
    if (closeIdx !== -1) {
      varSpans.push([vm.index, closeIdx + 1]);
      varPos = closeIdx + 1;
      varRe.lastIndex = varPos;
    }
  }

  const strictVarOffsets = [];
  const strictVarRe = /\\bvar\\(\\s*--/gi;
  let svm;
  while ((svm = strictVarRe.exec(s)) !== null) {
    strictVarOffsets.push([svm.index, svm.index + svm[0].length]);
  }

  const noUrl = maskCssUrls(s, false);
  const bareChars = noUrl.split("");
  for (let vi = 0; vi < varSpans.length; vi++) {
    const [vs, ve] = varSpans[vi];
    for (let k = vs; k < ve; k++) {
      if (bareChars[k] !== "\\n") bareChars[k] = " ";
    }
  }
  const bareStr = bareChars.join("");
  const hexSpans = [];
  const hexRe = /(?<![&\\\\#.])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/g;
  let hm;
  while ((hm = hexRe.exec(bareStr)) !== null) {
    hexSpans.push([hm.index, hm.index + hm[0].length]);
  }

  const fnMatches = [];
  const fnRe = /\\b(rgba?|hsla?|hwb|lch|oklch|lab|oklab|color-mix|color|light-dark)(\\s*)\\(/gi;
  let fm;
  while ((fm = fnRe.exec(s)) !== null) {
    const openIdx = fm.index + fm[0].length - 1;
    fnMatches.push({
      idx: fm.index,
      fnName: fm[1].toLowerCase(),
      hasWsBeforeParen: fm[2].length > 0,
      openIdx,
      closeIdx: parenClose[openIdx],
    });
  }

  const triggerSpans = [];
  const trigRe = /(?:\\d|from\\s+|none\\b|calc\\(|var\\()/gi;
  let tm;
  while ((tm = trigRe.exec(s)) !== null) {
    triggerSpans.push([tm.index, tm.index + tm[0].length]);
  }

  const colorSpaceHits = [];
  const csRe = /\\s(?:srgb|srgb-linear|display-p3(?:-linear)?|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?|--[a-z0-9_-]+)(?=\\s|$)/gi;
  let csm;
  while ((csm = csRe.exec(s)) !== null) {
    colorSpaceHits.push([csm.index, csm.index + csm[0].length]);
  }

  return { s, n, parenClose, varSpans, strictVarOffsets, hexSpans, fnMatches, triggerSpans, colorSpaceHits, urlMasked: noUrl !== s ? noUrl : null };
}

function hasColorFnSpanInRange(spans, lo, hi) {
  let a = 0;
  let b = spans.length;
  while (a < b) {
    const mid = (a + b) >>> 1;
    if (spans[mid][0] < lo) a = mid + 1;
    else b = mid;
  }
  return a < spans.length && spans[a][1] <= hi;
}

function findColorFnVarSpanEndAt(varSpans, pos) {
  let a = 0;
  let b = varSpans.length - 1;
  while (a <= b) {
    const mid = (a + b) >>> 1;
    const sp = varSpans[mid];
    if (pos < sp[0]) b = mid - 1;
    else if (pos >= sp[1]) a = mid + 1;
    else return sp[0] === pos ? sp[1] : -1;
  }
  return -1;
}

function isInsideColorFnVarSpan(varSpans, pos) {
  let a = 0;
  let b = varSpans.length - 1;
  while (a <= b) {
    const mid = (a + b) >>> 1;
    const sp = varSpans[mid];
    if (pos < sp[0]) b = mid - 1;
    else if (pos >= sp[1]) a = mid + 1;
    else return pos > sp[0];
  }
  return false;
}

function lowerBoundColorFnMatches(fnMatches, pos) {
  let a = 0;
  let b = fnMatches.length;
  while (a < b) {
    const mid = (a + b) >>> 1;
    if (fnMatches[mid].idx < pos) a = mid + 1;
    else b = mid;
  }
  return a;
}

function splitTopLevelCssCommaSpans(idxObj, lo, hi) {
  const { s, parenClose, varSpans } = idxObj;
  const parts = [];
  let start = lo;
  let k = lo;
  let q = null;
  while (k < hi) {
    const c = s[k];
    if (q) {
      if (c === "\\\\" && k + 1 < hi) { k += 2; continue; }
      if (c === q) q = null;
      k++;
      continue;
    }
    if (c === '"' || c === "'") { q = c; k++; continue; }
    const vsEnd = findColorFnVarSpanEndAt(varSpans, k);
    if (vsEnd !== -1 && vsEnd <= hi) { k = vsEnd; continue; }
    if (c === "(") {
      const pc = parenClose[k];
      if (pc !== -1 && pc < hi) { k = pc + 1; continue; }
      let d = 1;
      k++;
      while (k < hi && d > 0) {
        const sc = s[k];
        if (q) {
          if (sc === "\\\\" && k + 1 < hi) { k += 2; continue; }
          if (sc === q) q = null;
        } else if (sc === '"' || sc === "'") {
          q = sc;
        } else if (sc === "(") {
          d++;
        } else if (sc === ")") {
          d--;
        }
        k++;
      }
      continue;
    }
    if (c === ",") {
      parts.push([start, k]);
      start = k + 1;
    }
    k++;
  }
  parts.push([start, hi]);
  return parts;
}

function isColorSpaceFnInnerValid(idxObj, innerLo, innerHi) {
  const { s, colorSpaceHits } = idxObj;
  const head = s.slice(innerLo, Math.min(innerHi, innerLo + 96));
  if (
    /^(?:srgb|srgb-linear|display-p3(?:-linear)?|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?|--[a-z0-9_-]+)\\s+(?=[\\d.+-]|none\\b|(?:calc|min|max|clamp|var)\\()/i.test(
      head
    )
  ) {
    return true;
  }
  const fm = /^from\\s+\\S/i.exec(head);
  if (!fm) return false;
  const afterFirst = innerLo + fm[0].length;
  if (innerHi - innerLo <= 512) {
    return /^from\\s+\\S[\\s\\S]*\\s+(?:srgb|srgb-linear|display-p3(?:-linear)?|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?|--[a-z0-9_-]+)(?:\\s+|$)/i.test(
      s.slice(innerLo, innerHi)
    );
  }
  let a = 0;
  let b = colorSpaceHits.length;
  while (a < b) {
    const mid = (a + b) >>> 1;
    if (colorSpaceHits[mid][0] < afterFirst) a = mid + 1;
    else b = mid;
  }
  if (a < colorSpaceHits.length && colorSpaceHits[a][1] <= innerHi) return true;
  return /\\s(?:srgb|srgb-linear|display-p3(?:-linear)?|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?|--[a-z0-9_-]+)$/i.test(
    s.slice(Math.max(afterFirst, innerHi - 96), innerHi)
  );
}

function checkSingleColorFnSpan(idxObj, fnName, rawLo, rawHi) {
  const { s, parenClose, varSpans, strictVarOffsets } = idxObj;
  let lo = rawLo;
  let hi = rawHi;
  while (lo < hi && /\\s/.test(s[lo])) lo++;
  while (hi > lo && /\\s/.test(s[hi - 1])) hi--;
  if (lo >= hi || !hasColorFnSpanInRange(strictVarOffsets, lo, hi)) {
    return { ok: false, subSpan: null };
  }
  if (/^from\\s+/i.test(s.slice(lo, Math.min(hi, lo + 16)))) {
    let p = lo + 4;
    while (p < hi && /\\s/.test(s[p])) p++;
    const vsEnd = findColorFnVarSpanEndAt(varSpans, p);
    if ((vsEnd !== -1 && vsEnd <= hi) || /^var\\(\\s*--/i.test(s.slice(p, Math.min(hi, p + 16)))) {
      return { ok: true, subSpan: null };
    }
    if (/^currentcolor(?=$|[\\s/])/i.test(s.slice(p, Math.min(hi, p + 16)))) {
      return { ok: true, subSpan: null };
    }
    const fm = /^([a-z-]+)\\(/i.exec(s.slice(p, Math.min(hi, p + 64)));
    if (fm) {
      const subOpen = p + fm[0].length - 1;
      const subClose = parenClose[subOpen];
      if (subClose !== -1 && subClose < hi) {
        return { ok: true, subSpan: [p, subClose + 1] };
      }
    }
    return { ok: false, subSpan: null };
  }

  let sawSlash = false;
  let firstSlashHasVar = false;
  let commaCount = 0;
  let anyPrevArgHasVar = false;
  let curArgHasVar = false;
  let k = lo;
  let q = null;
  while (k < hi) {
    const c = s[k];
    if (q) {
      if (c === "\\\\" && k + 1 < hi) { k += 2; continue; }
      if (c === q) q = null;
      k++;
      continue;
    }
    if (c === '"' || c === "'") { q = c; k++; continue; }
    const vsEnd = findColorFnVarSpanEndAt(varSpans, k);
    if (vsEnd !== -1 && vsEnd <= hi) {
      if (hasColorFnSpanInRange(strictVarOffsets, k, vsEnd)) curArgHasVar = true;
      k = vsEnd;
      continue;
    }
    if (c === "(") {
      const pc = parenClose[k];
      if (pc !== -1 && pc < hi) {
        if (hasColorFnSpanInRange(strictVarOffsets, k, pc + 1)) curArgHasVar = true;
        k = pc + 1;
        continue;
      }
      let d = 1;
      k++;
      while (k < hi && d > 0) {
        const sc = s[k];
        if (q) {
          if (sc === "\\\\" && k + 1 < hi) { k += 2; continue; }
          if (sc === q) q = null;
        } else if (sc === '"' || sc === "'") {
          q = sc;
        } else if (sc === "(") {
          d++;
        } else if (sc === ")") {
          d--;
        }
        k++;
      }
      continue;
    }
    if (c === "/") {
      sawSlash = true;
      firstSlashHasVar = curArgHasVar;
      break;
    }
    if (c === ",") {
      commaCount++;
      if (curArgHasVar) anyPrevArgHasVar = true;
      curArgHasVar = false;
    }
    k++;
  }
  if (sawSlash) return { ok: firstSlashHasVar, subSpan: null };
  if (commaCount === 1 || commaCount === 3) return { ok: anyPrevArgHasVar, subSpan: null };
  return { ok: true, subSpan: null };
}

function evalColorFnIterativeFailure(rawStr, startWithUntokenized) {
  const s = String(rawStr || "");
  if (!s) return !startWithUntokenized;
  if (!startWithUntokenized && !/\\bvar\\(\\s*--/i.test(s)) return true;
  const idxObj = buildColorFnScanIndex(s);
  if (!startWithUntokenized && idxObj.hexSpans.length > 0) return true;
  const MAX_ITERS = Math.max(65536, idxObj.n * 8 + 4096);
  const work = [{ kind: startWithUntokenized ? "hasUntokenized" : "tokenized", lo: 0, hi: idxObj.n }];
  let iters = 0;
  while (work.length > 0) {
    if (++iters > MAX_ITERS) return true;
    const task = work.pop();
    const { kind, lo, hi } = task;
    if (kind === "tokenized") {
      if (!hasColorFnSpanInRange(idxObj.strictVarOffsets, lo, hi)) return true;
      if (hasColorFnSpanInRange(idxObj.hexSpans, lo, hi)) return true;
      let cur = lo;
      let mi = lowerBoundColorFnMatches(idxObj.fnMatches, cur);
      while (mi < idxObj.fnMatches.length) {
        if (++iters > MAX_ITERS) return true;
        const m = idxObj.fnMatches[mi++];
        if (m.idx >= hi) break;
        if (m.idx < cur) continue;
        if (isInsideColorFnVarSpan(idxObj.varSpans, m.idx)) continue;
        const prev = m.idx > lo ? s[m.idx - 1] : "";
        if (m.fnName === "color-mix" || m.fnName === "light-dark") {
          if (m.idx > lo && /[a-zA-Z0-9_-]/.test(prev)) continue;
          if (m.closeIdx === -1 || m.closeIdx >= hi) {
            cur = m.openIdx + 1;
            continue;
          }
          const argSpans = splitTopLevelCssCommaSpans(idxObj, m.openIdx + 1, m.closeIdx);
          const branches = m.fnName === "color-mix" ? argSpans.slice(1) : argSpans;
          for (let bi = branches.length - 1; bi >= 0; bi--) {
            const [bLo, bHi] = branches[bi];
            if (hasColorFnSpanInRange(idxObj.hexSpans, bLo, bHi)) return true;
            work.push({ kind: "hasUntokenized", lo: bLo, hi: bHi });
          }
          cur = m.closeIdx + 1;
          mi = lowerBoundColorFnMatches(idxObj.fnMatches, cur);
          continue;
        }
        if (m.hasWsBeforeParen) continue;
        if (prev === "." || prev === "$" || prev === "-") continue;
        if (m.closeIdx === -1 || m.closeIdx >= hi) {
          cur = m.openIdx + 1;
          continue;
        }
        cur = m.closeIdx + 1;
        mi = lowerBoundColorFnMatches(idxObj.fnMatches, cur);
        const res = checkSingleColorFnSpan(idxObj, m.fnName, m.openIdx + 1, m.closeIdx);
        if (!res.ok) return true;
        if (res.subSpan) {
          work.push({ kind: "tokenized", lo: res.subSpan[0], hi: res.subSpan[1] });
        }
      }
    } else {
      let cur = lo;
      let mi = lowerBoundColorFnMatches(idxObj.fnMatches, cur);
      while (mi < idxObj.fnMatches.length) {
        if (++iters > MAX_ITERS) return true;
        const m = idxObj.fnMatches[mi++];
        if (m.idx >= hi) break;
        if (m.idx < cur) continue;
        if (m.hasWsBeforeParen) continue;
        if (isInsideColorFnVarSpan(idxObj.varSpans, m.idx)) continue;
        const prev = m.idx > lo ? s[m.idx - 1] : "";
        if (prev === "." || prev === "$" || prev === "-") continue;
        if (m.closeIdx === -1 || m.closeIdx >= hi) {
          cur = m.openIdx + 1;
          continue;
        }
        cur = m.openIdx + 1;
        let innerLo = m.openIdx + 1;
        let innerHi = m.closeIdx;
        while (innerLo < innerHi && /\\s/.test(s[innerLo])) innerLo++;
        while (innerHi > innerLo && /\\s/.test(s[innerHi - 1])) innerHi--;
        if (innerLo >= innerHi || s[innerLo] === '"' || s[innerLo] === "'") continue;
        if (m.fnName === "color" && !isColorSpaceFnInnerValid(idxObj, innerLo, innerHi)) continue;
        if (m.fnName === "color-mix") {
          const headMix = s.slice(innerLo, Math.min(innerHi, innerLo + 64));
          const commaIdx = s.indexOf(",", innerLo);
          if (!/^in\\s+[a-z0-9-]+\\b/i.test(headMix) || commaIdx === -1 || commaIdx >= innerHi) continue;
        }
        if (
          m.fnName !== "color" &&
          m.fnName !== "color-mix" &&
          m.fnName !== "light-dark" &&
          !hasColorFnSpanInRange(idxObj.triggerSpans, innerLo, innerHi)
        ) {
          continue;
        }
        cur = m.closeIdx + 1;
        mi = lowerBoundColorFnMatches(idxObj.fnMatches, cur);
        work.push({ kind: "tokenized", lo: m.idx, hi: m.closeIdx + 1 });
      }
    }
  }
  return false;
}

function findCommaInColorFnBounds(s, lo, cache) {
  if (cache && lo >= cache.from) {
    if (cache.pos === -1 || lo <= cache.pos) return cache.pos;
  }
  const idx = s.indexOf(",", lo);
  if (cache) {
    cache.from = lo;
    cache.pos = idx;
  }
  return idx;
}

function hasNonWsFnMatchInRange(fnMatches, lo, hi) {
  let mi = lowerBoundColorFnMatches(fnMatches, lo);
  while (mi < fnMatches.length) {
    const m = fnMatches[mi++];
    if (m.idx >= hi) break;
    if (!m.hasWsBeforeParen) return true;
  }
  return false;
}

function isColorFnSpanTokenizedInIdx(idxObj, rootIdx) {
  const { s, n, varSpans, strictVarOffsets, hexSpans, fnMatches, triggerSpans } = idxObj;
  if (!idxObj.tokMemo) idxObj.tokMemo = new Int8Array(n);
  const memo = idxObj.tokMemo;
  if (memo[rootIdx] !== 0) return memo[rootIdx] === 1;
  const rootMi = lowerBoundColorFnMatches(fnMatches, rootIdx);
  if (rootMi >= fnMatches.length || fnMatches[rootMi].idx !== rootIdx || fnMatches[rootMi].closeIdx === -1) return false;
  if (!idxObj.commaCache) idxObj.commaCache = { from: Infinity, pos: -1 };
  const commaCache = idxObj.commaCache;
  const collectBranchDeps = (bLo, bHi) => {
    const deps = [];
    let cur = bLo;
    let mi = lowerBoundColorFnMatches(fnMatches, cur);
    while (mi < fnMatches.length) {
      const m = fnMatches[mi++];
      if (m.idx >= bHi) break;
      if (m.idx < cur || m.hasWsBeforeParen) continue;
      if (isInsideColorFnVarSpan(varSpans, m.idx)) continue;
      const prev = m.idx > bLo ? s[m.idx - 1] : "";
      if (prev === "." || prev === "$" || prev === "-") continue;
      if (m.closeIdx === -1 || m.closeIdx >= bHi) {
        cur = m.openIdx + 1;
        continue;
      }
      cur = m.openIdx + 1;
      let innerLo = m.openIdx + 1;
      let innerHi = m.closeIdx;
      while (innerLo < innerHi && /\\s/.test(s[innerLo])) innerLo++;
      while (innerHi > innerLo && /\\s/.test(s[innerHi - 1])) innerHi--;
      if (innerLo >= innerHi || s[innerLo] === '"' || s[innerLo] === "'") continue;
      if (m.fnName === "color" && !isColorSpaceFnInnerValid(idxObj, innerLo, innerHi)) continue;
      if (m.fnName === "color-mix") {
        const headMix = s.slice(innerLo, Math.min(innerHi, innerLo + 64));
        const commaIdx = findCommaInColorFnBounds(s, innerLo, commaCache);
        if (!/^in\\s+[a-z0-9-]+\\b/i.test(headMix) || commaIdx === -1 || commaIdx >= innerHi) continue;
      }
      if (
        m.fnName !== "color" &&
        m.fnName !== "color-mix" &&
        m.fnName !== "light-dark" &&
        !hasColorFnSpanInRange(triggerSpans, innerLo, innerHi)
      ) {
        continue;
      }
      cur = m.closeIdx + 1;
      mi = lowerBoundColorFnMatches(fnMatches, cur);
      deps.push(m);
    }
    return deps;
  };
  const collectSubSpanDeps = (subLo, subHi) => {
    if (!hasColorFnSpanInRange(strictVarOffsets, subLo, subHi)) return null;
    if (hasColorFnSpanInRange(hexSpans, subLo, subHi)) return null;
    const deps = [];
    let cur = subLo;
    let mi = lowerBoundColorFnMatches(fnMatches, cur);
    while (mi < fnMatches.length) {
      const m = fnMatches[mi++];
      if (m.idx >= subHi) break;
      if (m.idx < cur) continue;
      if (isInsideColorFnVarSpan(varSpans, m.idx)) continue;
      const prev = m.idx > subLo ? s[m.idx - 1] : "";
      if (m.fnName === "color-mix" || m.fnName === "light-dark") {
        if (m.idx > subLo && /[a-zA-Z0-9_-]/.test(prev)) continue;
        if (m.closeIdx === -1 || m.closeIdx >= subHi) { cur = m.openIdx + 1; continue; }
        cur = m.closeIdx + 1;
        mi = lowerBoundColorFnMatches(fnMatches, cur);
        deps.push(m);
        continue;
      }
      if (m.hasWsBeforeParen) continue;
      if (prev === "." || prev === "$" || prev === "-") continue;
      if (m.closeIdx === -1 || m.closeIdx >= subHi) { cur = m.openIdx + 1; continue; }
      cur = m.closeIdx + 1;
      mi = lowerBoundColorFnMatches(fnMatches, cur);
      deps.push(m);
    }
    return deps;
  };
  const work = [{ kind: "call", m: fnMatches[rootMi] }];
  while (work.length > 0) {
    const task = work.pop();
    if (task.kind === "commit") {
      let ok = true;
      for (let i = 0; i < task.deps.length; i++) {
        if (memo[task.deps[i].idx] !== 1) {
          ok = false;
          break;
        }
      }
      memo[task.m.idx] = ok ? 1 : 2;
      continue;
    }
    const m = task.m;
    if (memo[m.idx] !== 0) continue;
    const lo = m.idx;
    const hi = m.closeIdx + 1;
    if (!hasColorFnSpanInRange(strictVarOffsets, lo, hi) || hasColorFnSpanInRange(hexSpans, lo, hi)) {
      memo[lo] = 2;
      continue;
    }
    if (m.fnName === "color-mix" || m.fnName === "light-dark") {
      const argSpans = splitTopLevelCssCommaSpans(idxObj, m.openIdx + 1, m.closeIdx);
      const branches = m.fnName === "color-mix" ? argSpans.slice(1) : argSpans;
      const deps = [];
      let failed = false;
      for (let bi = 0; bi < branches.length; bi++) {
        const bDeps = collectBranchDeps(branches[bi][0], branches[bi][1]);
        for (let di = 0; di < bDeps.length; di++) {
          const d = bDeps[di];
          if (memo[d.idx] === 2) { failed = true; break; }
          deps.push(d);
        }
        if (failed) break;
      }
      if (failed) { memo[lo] = 2; continue; }
      if (deps.length === 0) { memo[lo] = 1; continue; }
      work.push({ kind: "commit", m, deps });
      for (let i = deps.length - 1; i >= 0; i--) {
        if (memo[deps[i].idx] === 0) work.push({ kind: "call", m: deps[i] });
      }
      continue;
    }
    const res = checkSingleColorFnSpan(idxObj, m.fnName, m.openIdx + 1, m.closeIdx);
    if (!res.ok) { memo[lo] = 2; continue; }
    if (!res.subSpan) { memo[lo] = 1; continue; }
    const deps = collectSubSpanDeps(res.subSpan[0], res.subSpan[1]);
    if (deps === null) { memo[lo] = 2; continue; }
    let failed = false;
    for (let i = 0; i < deps.length; i++) {
      if (memo[deps[i].idx] === 2) { failed = true; break; }
    }
    if (failed) { memo[lo] = 2; continue; }
    if (deps.length === 0) { memo[lo] = 1; continue; }
    work.push({ kind: "commit", m, deps });
    for (let i = deps.length - 1; i >= 0; i--) {
      if (memo[deps[i].idx] === 0) work.push({ kind: "call", m: deps[i] });
    }
  }
  return memo[rootIdx] === 1;
}

function isSingleColorFnTokenized(fnName, inner) {
  const s = String(inner || "");
  if (!/\\bvar\\(\\s*--/i.test(replaceBalancedVarCalls(s))) return false;
  const idxObj = buildColorFnScanIndex(s);
  const res = checkSingleColorFnSpan(idxObj, String(fnName || "").toLowerCase(), 0, idxObj.n);
  if (!res.ok) return false;
  if (!res.subSpan) return true;
  return isTokenizedColorFnExpr(s.slice(res.subSpan[0], res.subSpan[1]));
}

function isTokenizedColorFnExpr(fnText) {
  return !evalColorFnIterativeFailure(fnText, false);
}

function hasUntokenizedColorFnExpr(norm) {
  return evalColorFnIterativeFailure(norm, true);
}

${TW_CORE_SRC.includes("extractTwArbitraryBracket") ? `// Embedded canonical extractTwArbitraryBracket\n${extractTwArbitraryBracket}` : ""}

function isHardcodedTwArbitraryColor(tok) {
  if (isTokenizedTwArbitraryColor(tok)) return false;
  const innerBracket = extractTwArbitraryBracket(tok);
  if (!innerBracket) return false;
  const rawInner = innerBracket
    .replace(
      /^(?:color|background(?:-color|-image)?|border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-color)?|outline(?:-color)?|(?:box|text)-shadow|fill|stroke|accent-color|caret-color|shadow|image|length):/i,
      ""
    )
    .trim();
  if (!rawInner) return false;
  const noUrl = maskCssUrls(rawInner, false);
  const norm = noUrl.replace(/--[a-zA-Z0-9_-]+|_/g, (m) => (m === "_" ? " " : m));
  if (/(?<![&\\\\#.])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/.test(norm)) {
    return true;
  }
  return hasUntokenizedColorFnExpr(norm);
}

function isTwArbitraryViolation(tok) {
  const spRe = new RegExp(TW_ARB_SPACE_RE.source, "i");
  if (spRe.test(String(tok || ""))) return true;
  if (new RegExp(TW_ARB_FONT_SIZE_RE.source, "i").test(String(tok || ""))) return true;
  return isHardcodedTwArbitraryColor(tok);
}

function isTokenizedTwArbitraryColor(tok) {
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
  return isTokenizedColorFnExpr(normFn);
}

const TS_BANG_PARENS_CACHE = new Map();
const GUARDRAIL_BANG_REGEX_EOL_CACHE = new Map();

function findRegexNlOffsets(str) {
  const existingMeta = getLineSlashIndex(str);
  if (existingMeta) return existingMeta.nlOffsets;
  const nlOffsets = [];
  for (let p = str.indexOf("\\n"); p !== -1; p = str.indexOf("\\n", p + 1)) nlOffsets.push(p);
  return nlOffsets;
}

function findRegexLineBounds(nlOffsets, pos, strLen) {
  let lo = 0;
  let hi = nlOffsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (nlOffsets[mid] < pos) lo = mid + 1;
    else hi = mid;
  }
  const lineStart = lo > 0 ? nlOffsets[lo - 1] + 1 : 0;
  const eol = lo < nlOffsets.length ? nlOffsets[lo] : strLen;
  return [lineStart, eol];
}

function getRegexFailLineEntry(cache, str, allowKey, pos) {
  const rxState = str.length >= 256 ? cache.get(str) || null : null;
  if (!rxState) return { rxState: null, lineEntry: null };
  pushGuardrailLru(cache, str, rxState, 8);
  const byAllow = rxState.byAllow[allowKey];
  if (!byAllow) return { rxState, lineEntry: null };
  if (byAllow.last && byAllow.last.lineStart <= pos && pos < byAllow.last.eol) {
    return { rxState, lineEntry: byAllow.last };
  }
  if (byAllow.byEol.size > 0) {
    const [, eol] = findRegexLineBounds(rxState.nlOffsets, pos, str.length);
    const lineEntry = byAllow.byEol.get(eol) || null;
    if (lineEntry) byAllow.last = lineEntry;
    return { rxState, lineEntry };
  }
  return { rxState, lineEntry: null };
}

function markRegexFailSpan(lineEntry, str, startPos, limitPos) {
  let fk = startPos;
  let fInClass = false;
  while (fk < limitPos) {
    lineEntry.arr[fk - lineEntry.base] |= fInClass ? 2 : 1;
    const fc = str[fk];
    if (fc === "\\\\" && fk + 1 < limitPos && str[fk + 1] !== "\\n") {
      fk += 2;
      continue;
    }
    if (fc === "[") fInClass = true;
    else if (fc === "]" && fInClass) fInClass = false;
    fk++;
  }
}

function recordRegexFailLineSpan(cache, rxState, lineEntry, str, allowKey, startPos, rawFailEnd, hitFailCache, scanEnd) {
  if (!rxState) {
    rxState = { nlOffsets: findRegexNlOffsets(str), byAllow: [null, null] };
    pushGuardrailLru(cache, str, rxState, 8);
  }
  let byAllow = rxState.byAllow[allowKey];
  if (!byAllow) {
    byAllow = { last: null, byEol: new Map() };
    rxState.byAllow[allowKey] = byAllow;
  }
  if (!lineEntry) {
    const [lineStart, eol] = findRegexLineBounds(rxState.nlOffsets, startPos, str.length);
    lineEntry = { lineStart, eol, base: lineStart, arr: new Uint8Array(eol - lineStart) };
    byAllow.byEol.set(eol, lineEntry);
  }
  byAllow.last = lineEntry;
  const fLimit = hitFailCache ? scanEnd : rawFailEnd !== -1 ? Math.min(lineEntry.eol, rawFailEnd) : lineEntry.eol;
  markRegexFailSpan(lineEntry, str, startPos + 1, fLimit);
}

function isTsNonNullBang(str, idx, minStart = 0, skipLineComments = true, allowJsx = true, closeParenCtrl = null) {
  const skipBack = (pos) =>
    skipLineComments ? skipWsAndJsCommentsBack(str, pos, minStart, allowJsx) : skipWsAndBlockCommentsBack(str, pos, minStart, true);
  const b = skipBack(idx - 1);
  if (b < minStart || str[b] !== "!") return false;
  let p = skipWsAndBlockCommentsBack(str, b - 1, minStart, false);
  while (p >= minStart && str[p] === "!") {
    p = skipWsAndBlockCommentsBack(str, p - 1, minStart, false);
  }
  if (p < minStart) return false;
  const prevC = str[p];
  if (!/[A-Za-z0-9_$\\])\\]]/.test(prevC)) return false;
  if (prevC === ")") {
    if (closeParenCtrl && closeParenCtrl.has(p)) return !closeParenCtrl.get(p);
    const BT = String.fromCharCode(96);
    const cacheKey = str.length >= 256 ? minStart + "|" + (skipLineComments ? 1 : 0) + "|" + (allowJsx ? 1 : 0) : "";
    let state = null;
    if (cacheKey) {
      const byOpts = TS_BANG_PARENS_CACHE.get(str);
      if (byOpts) {
        TS_BANG_PARENS_CACHE.delete(str);
        TS_BANG_PARENS_CACHE.set(str, byOpts);
        if (byOpts.has(cacheKey)) {
          state = byOpts.get(cacheKey);
          if (state.closeMap.has(p)) return !state.closeMap.get(p);
          if (p < state.fk) state = null;
        }
      }
    }
    const scanStart = minStart;
    if (!state) {
      state = {
        fk: scanStart,
        openParens: [],
        qF: null,
        qIsJsxAttr: false,
        ctxStackF: [],
        lastSigF: "",
        lastPoppedCtrl: false,
        lastBangIsNonNull: false,
        closeMap: new Map(),
      };
      if (cacheKey) {
        let byOpts = TS_BANG_PARENS_CACHE.get(str);
        if (!byOpts) {
          if (TS_BANG_PARENS_CACHE.size >= 8) {
            TS_BANG_PARENS_CACHE.delete(TS_BANG_PARENS_CACHE.keys().next().value);
          }
          byOpts = new Map();
          TS_BANG_PARENS_CACHE.set(str, byOpts);
        }
        byOpts.set(cacheKey, state);
      }
    }
    const skipScanBack = (pos) =>
      skipLineComments ? skipWsAndJsCommentsBack(str, pos, scanStart, allowJsx) : skipWsAndBlockCommentsBack(str, pos, scanStart, true);
    const skipJsWsAndCommentsFwd = (pos, limit = str.length) => {
      let cur = pos;
      while (cur < limit) {
        if (/\\s/.test(str[cur])) {
          cur++;
          continue;
        }
        if (str[cur] === "/" && cur + 1 < limit && str[cur + 1] === "/") {
          const nl = str.indexOf("\\n", cur + 2);
          cur = nl === -1 || nl >= limit ? limit : nl + 1;
          continue;
        }
        if (str[cur] === "/" && cur + 1 < limit && str[cur + 1] === "*") {
          const ce = str.indexOf("*/", cur + 2);
          cur = ce === -1 || ce + 2 > limit ? limit : ce + 2;
          continue;
        }
        break;
      }
      return cur;
    };
    const openParens = state.openParens;
    let matchedOpenIsCtrl = false;
    let matchedFound = false;
    let qF = state.qF;
    let qIsJsxAttr = Boolean(state.qIsJsxAttr);
    const ctxStackF = state.ctxStackF;
    let lastSigF = state.lastSigF;
    let lastPoppedCtrl = state.lastPoppedCtrl;
    let lastBangIsNonNull = state.lastBangIsNonNull;
    let softRegexFailEntry = null;
    const isCtrlWord = (pos) => {
      const kwEnd = skipScanBack(pos - 1);
      if (kwEnd >= scanStart && /[A-Za-z0-9_$]/.test(str[kwEnd])) {
        let kwStart = kwEnd;
        while (kwStart > scanStart && /[A-Za-z0-9_$]/.test(str[kwStart - 1])) kwStart--;
        const hasPrecedingDot = (startIdx) => {
          const d = skipScanBack(startIdx - 1);
          return d >= scanStart && (str[d] === "." || str[d] === "#");
        };
        const kw = str.slice(kwStart, kwEnd + 1);
        if (/^(?:if|while|for|with|catch|switch)$/.test(kw)) return !hasPrecedingDot(kwStart);
        if (kw === "await") {
          const prevEnd = skipScanBack(kwStart - 1);
          if (prevEnd >= scanStart && /[A-Za-z0-9_$]/.test(str[prevEnd])) {
            let prevStart = prevEnd;
            while (prevStart > scanStart && /[A-Za-z0-9_$]/.test(str[prevStart - 1])) prevStart--;
            return str.slice(prevStart, prevEnd + 1) === "for" && !hasPrecedingDot(prevStart);
          }
        }
      }
      return false;
    };
    const evalBangAt = (bangIdx) => {
      const qB = skipWsAndBlockCommentsBack(str, bangIdx - 1, scanStart, false);
      if (qB < scanStart) return false;
      const pc = str[qB];
      if (pc === ")") return !lastPoppedCtrl;
      if (pc === "]") return true;
      if (pc === "!") return lastSigF === "!" && lastBangIsNonNull;
      if (!/[A-Za-z0-9_$]/.test(pc)) return false;
      let ks = qB;
      while (ks > scanStart && /[A-Za-z0-9_$]/.test(str[ks - 1])) ks--;
      const w = str.slice(ks, qB + 1);
      const bKs = skipScanBack(ks - 1);
      const isMem = bKs >= scanStart && (str[bKs] === "." || str[bKs] === "#");
      return isMem || !/^(?:return|case|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do|default)$/.test(w);
    };
    const skipFwdRegex = (rxStart) => {
      const nextC = str[rxStart + 1] || "";
      if (str[rxStart] !== "/" || nextC === "/" || nextC === "*" || nextC === ">") return -1;
      if (rxStart > scanStart && str[rxStart - 1] === "<" && (!nextC || /[A-Za-z>\\s]/.test(nextC))) return -1;
      const preEndF = skipScanBack(rxStart - 1);
      const preTailF = preEndF >= scanStart ? str.slice(Math.max(scanStart, preEndF - 24), preEndF + 1) : "";
      const isPost = (lastSigF === "+" || lastSigF === "-") && /(?:\\+\\+|--)\\s*$/.test(preTailF);
      if (isPost) return -1;
      const isJsxGtF = allowJsx && lastSigF === ">" && preEndF >= scanStart && isJsxTagCloseGt(str, preEndF, scanStart);
      const kwMatchF = /(?:^|[^\\w$.])(return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.exec(preTailF);
      let hasDotF = false;
      if (kwMatchF) {
        const kwStartF = preEndF - kwMatchF[1].length + 1;
        const df = skipScanBack(kwStartF - 1);
        hasDotF = df >= scanStart && (str[df] === "." || str[df] === "#");
      }
      const okS =
        lastSigF === "" ||
        lastSigF === "control)" ||
        lastSigF === "=>" ||
        lastSigF === "kw" ||
        (lastSigF === "!" && !lastBangIsNonNull) ||
        (!isJsxGtF && lastSigF.length === 1 && /[=([,:;&|?{}~+\\-*%^<>]/.test(lastSigF)) ||
        (Boolean(kwMatchF) && !hasDotF) ||
        /=>$/.test(preTailF);
      if (!okS) return -1;
      const allowKey = allowJsx ? 1 : 0;
      const { rxState: hardState, lineEntry: hardEntry } = getRegexFailLineEntry(GUARDRAIL_BANG_REGEX_EOL_CACHE, str, allowKey, rxStart);
      const hArr = hardEntry ? hardEntry.arr : null;
      const hBase = hardEntry ? hardEntry.base : 0;
      const sArr =
        softRegexFailEntry && softRegexFailEntry.lineStart <= rxStart && rxStart < softRegexFailEntry.eol
          ? softRegexFailEntry.arr
          : null;
      const sBase = softRegexFailEntry ? softRegexFailEntry.base : 0;
      let rj = rxStart + 1;
      let inCls = false;
      let okClose = false;
      let hitHard = false;
      let hitSoft = false;
      let hardFailEnd = -1;
      while (rj <= p && str[rj] !== "\\n") {
        const bit = inCls ? 2 : 1;
        if (hArr && rj >= hBase && (hArr[rj - hBase] & bit)) {
          hitHard = true;
          break;
        }
        if (sArr && rj >= sBase && (sArr[rj - sBase] & bit)) {
          hitSoft = true;
          break;
        }
        const rc = str[rj];
        if (rc === "\\\\" && rj + 1 <= p && str[rj + 1] !== "\\n") {
          rj += 2;
          continue;
        }
        if (rc === "[") inCls = true;
        else if (rc === "]" && inCls) inCls = false;
        else if (
          allowJsx &&
          !inCls &&
          (/^<\\/[A-Za-z][A-Za-z0-9_.:-]*\\s*>/.test(str.slice(rj, Math.min(p + 1, rj + 64))) || str.startsWith("</>", rj))
        ) {
          hardFailEnd = rj + 1;
          break;
        } else if (rc === "/" && !inCls) {
          const slashPos = rj;
          if (rj + 1 <= p && (str[rj + 1] === "*" || str[rj + 1] === "/")) {
            hardFailEnd = rj + 1;
            break;
          }
          okClose = true;
          rj++;
          const seenFlags = new Set();
          let badFlags = false;
          while (rj <= p && /[A-Za-z0-9_$]/.test(str[rj])) {
            if (!/[dgimsuvy]/.test(str[rj]) || seenFlags.has(str[rj])) {
              badFlags = true;
              break;
            }
            seenFlags.add(str[rj]);
            rj++;
          }
          if (badFlags || (allowJsx && rj <= p && (/["'\\x60>]/.test(str[rj]) || str.startsWith("/>", rj)))) {
            okClose = false;
            hardFailEnd = slashPos + 1;
          }
          break;
        }
        rj++;
      }
      if (!okClose && str.length >= 256) {
        const hitEol = rj <= p && str[rj] === "\\n";
        if (hitHard || hitEol || hardFailEnd !== -1) {
          if (hitHard || rj - rxStart >= 128) {
            recordRegexFailLineSpan(GUARDRAIL_BANG_REGEX_EOL_CACHE, hardState, hardEntry, str, allowKey, rxStart, hardFailEnd, hitHard, rj);
          }
        } else if (hitSoft || rj - rxStart >= 128) {
          if (!softRegexFailEntry || rxStart >= softRegexFailEntry.eol || rxStart < softRegexFailEntry.lineStart) {
            const nlOffsets = hardState ? hardState.nlOffsets : findRegexNlOffsets(str);
            const [lineStart, lineEol] = findRegexLineBounds(nlOffsets, rxStart, str.length);
            const effEol = Math.min(lineEol, p + 1);
            const softBase = Math.max(lineStart, state.fk);
            softRegexFailEntry = {
              lineStart,
              eol: effEol,
              base: softBase,
              arr: new Uint8Array(Math.max(0, effEol - softBase)),
            };
          }
          markRegexFailSpan(softRegexFailEntry, str, rxStart + 1, Math.min(softRegexFailEntry.eol, rj));
        }
      }
      return okClose ? rj : -1;
    };
    let fk = state.fk;
    while (fk <= p) {
      const fc = str[fk];
      const topF = ctxStackF.length > 0 ? ctxStackF[ctxStackF.length - 1] : null;
      if (qF) {
        const isJsxAttrQ = qIsJsxAttr;
        if (!isJsxAttrQ && fc === "\\\\" && fk + 1 <= p) {
          fk += fk + 2 <= p && str[fk + 1] === "\\r" && str[fk + 2] === "\\n" ? 3 : 2;
          continue;
        }
        if (qF === BT && fc === "$" && fk + 1 <= p && str[fk + 1] === "{") {
          ctxStackF.push({ kind: "brace", isTpl: true });
          qF = null;
          qIsJsxAttr = false;
          lastSigF = "{";
          fk += 2;
          continue;
        }
        if (fc === qF || (qF !== BT && !isJsxAttrQ && fc === "\\n")) {
          if (topF && topF.kind === "tag") {
            topF.lastSigChar = qF;
            if (!isJsxAttrQ) topF.nonExprParts.push(qF);
          }
          lastSigF = qF;
          qF = null;
          qIsJsxAttr = false;
        }
        fk++;
        continue;
      }
      if (topF && topF.kind === "tag") {
        if (fc === "/" && fk + 1 <= p && str[fk + 1] === "/") {
          const eol = str.indexOf("\\n", fk + 2);
          if (topF.gDepth === 0) topF.nonExprParts.push("\\n");
          fk = eol === -1 ? str.length : eol + 1;
          continue;
        }
        if (fc === "/" && fk + 1 <= p && str[fk + 1] === "*") {
          const ce = str.indexOf("*/", fk + 2);
          if (topF.gDepth === 0) topF.nonExprParts.push(" ");
          fk = ce === -1 ? str.length : ce + 2;
          continue;
        }
        if (fc === '"' || fc === "'" || fc === BT) {
          const rawTagName = topF.rawTag || topF.name;
          const prefixBody = topF.nonExprParts.join("").trim();
          const isDefaultEq = prefixBody === "=";
          const isExtendsPrefix = /(?:^|\\s)extends(?:\\s+[^\\s=/>]|\\s*\\{)/.test(prefixBody);
          const isExtendsKwEnd = /(?:^|\\s)extends\\s*$/.test(prefixBody);
          const isModDefaultEq = isTsModDefaultEqPrefix(rawTagName, prefixBody);
          if (
            fc === BT &&
            topF.gDepth === 0 &&
            !(topF.lastSigChar === "=" && (isDefaultEq || isExtendsPrefix || (isModDefaultEq && !hasCloseTagAfter(str, rawTagName, fk + 1)))) &&
            !isExtendsKwEnd
          ) {
            ctxStackF.pop();
            qF = BT;
            qIsJsxAttr = false;
            lastSigF = BT;
            fk++;
            continue;
          }
          let isAttrQ = false;
          if (topF.gDepth === 0 && (fc === '"' || fc === "'") && topF.lastSigChar === "=") {
            isAttrQ = !isDefaultEq && !isExtendsPrefix && !(isModDefaultEq && !hasCloseTagAfter(str, rawTagName, fk + 1));
          }
          qF = fc;
          qIsJsxAttr = isAttrQ;
          topF.hasNonEmpty = true;
          topF.lastSigChar = fc;
          if (topF.gDepth === 0) topF.nonExprParts.push(isAttrQ ? " " : fc);
          fk++;
          continue;
        }
        if (fc === "{") {
          topF.hasNonEmpty = true;
          topF.lastSigChar = "{";
          if (topF.gDepth === 0) topF.nonExprParts.push("{}");
          ctxStackF.push({ kind: "brace", isTpl: false });
          lastSigF = "{";
          fk++;
          continue;
        }
        if (fc === "<") {
          if (topF.gDepth === 0) topF.nonExprParts.push("<");
          topF.lastSigChar = "<";
          topF.gDepth++;
          fk++;
          continue;
        }
        if (topF.gDepth > 0 && fc === "=" && fk + 1 <= p && str[fk + 1] === ">") {
          topF.lastSigChar = ">";
          fk += 2;
          continue;
        }
        if (fc === ";" || (fc === "," && topF.gDepth === 0) || (fc === "=" && fk + 1 <= p && str[fk + 1] === ">")) {
          ctxStackF.pop();
          lastSigF = fc === "=" ? "=>" : fc;
          fk += fc === "=" ? 2 : 1;
          continue;
        }
        if (fc === ">") {
          if (topF.gDepth > 0) {
            topF.lastSigChar = ">";
            topF.gDepth--;
            if (topF.gDepth === 0) topF.nonExprParts.push(">");
            fk++;
            continue;
          }
          const isSelf = topF.lastSigChar === "/";
          const isVoid = topF.isLower && GUARDRAIL_VOID_HTML_TAGS.has(topF.name);
          const tagInner = str.slice(topF.start + 1, fk);
          const rawTagName = topF.rawTag || topF.name;
          const tagBody = tagInner.slice(rawTagName.length).trim();
          const nonExpr = topF.nonExprParts.join("");
          const hasComponentTypeArgs = tagBody.startsWith("<");
          const isDefaultGeneric = tagBody.startsWith("=");
          const isExtendsGeneric = /(?:^|\\s)extends(?:\\s+[^\\s=/>]|\\s*\\{)/.test(nonExpr);
          const isTsModifierDefaultBody = isTsModifierGenericBody(rawTagName, tagBody);
          const hasModifierCloseTag = isTsModifierDefaultBody && hasCloseTagAfter(str, topF.name, fk + 1);
          const isTsModifierGeneric = isTsModifierDefaultBody && !hasModifierCloseTag;
          let isGenericAfterParen = false;
          const preCtx = str.slice(Math.max(scanStart, topF.start - 32), topF.start);
          const isAsyncGeneric = /\\basync\\s*$/.test(preCtx);
          const hasGenericPreCtx = /(?:^|[=:({[,;&|?]|=>|\\b(?:default|return|export|type|interface|class|function|const|let|var|new|as|satisfies|async))\\s*$/.test(preCtx);
          if (hasGenericPreCtx && (!topF.hasNonEmpty || isTsModifierGeneric || isDefaultGeneric || /^(?:const|in|out)$/.test(rawTagName))) {
            const afterGt = skipJsWsAndCommentsFwd(fk + 1);
            if (afterGt < str.length && str[afterGt] === "(") {
              const rp = findBalancedDelimEnd(str, afterGt, "(", ")");
              if (rp !== -1) {
                const afterRp = skipJsWsAndCommentsFwd(rp + 1);
                const paramInner = str.slice(afterGt + 1, rp).trim();
                const hasCloseTag = hasCloseTagAfter(str, rawTagName, rp + 1);
                if (afterRp < str.length && str.startsWith("=>", afterRp)) {
                  isGenericAfterParen = !hasCloseTag || isAsyncGeneric || /[:?=]|^\\s*$|^\\.\\.\\./.test(paramInner);
                } else if (afterRp < str.length && str[afterRp] === ":") {
                  const rtKind = classifyAfterReturnType(str, afterRp);
                  const hasCallSigCloseTag = rtKind === "call-sig" ? hasMatchedCloseTagAfter(str, rawTagName, rp + 1) : hasCloseTag;
                  isGenericAfterParen =
                    rtKind === "arrow" ||
                    (rtKind === "call-sig" &&
                      (paramInner === "" ||
                        (!hasCallSigCloseTag && /^[A-Za-z_$][\\w$]*(?:\\s*,\\s*[A-Za-z_$][\\w$]*)*$/.test(paramInner)) ||
                        /[:?=]|^\\.\\.\\./.test(paramInner))) ||
                    ((!hasCloseTag || isAsyncGeneric) &&
                      (paramInner === "" || /[:?]|^\\.\\.\\./.test(paramInner)));
                } else if (afterRp < str.length && str[afterRp] === "{") {
                  isGenericAfterParen = !hasCloseTagAfter(str, topF.name, rp + 1);
                }
              }
            }
          }
          const isGeneric = !hasComponentTypeArgs && (isDefaultGeneric || isExtendsGeneric || (hasGenericPreCtx && isTsModifierGeneric) || isGenericAfterParen);
          ctxStackF.pop();
          const isRawLowerTag = topF.isLower && (topF.name === "script" || topF.name === "style");
          if (!isSelf && !isVoid && !isRawLowerTag && !isGeneric) {
            ctxStackF.push({ kind: "markup", tag: topF.name });
          }
          lastSigF = "jsx>";
          fk++;
          continue;
        }
        if (topF.gDepth === 0) topF.nonExprParts.push(fc);
        if (!/\\s/.test(fc)) {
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
          if (str.startsWith("<!--", fk)) {
            const ce = findHtmlCommentClose(str, fk);
            fk = ce === -1 ? str.length : ce;
            continue;
          }
          if (fk + 1 <= p && str[fk + 1] === "/") {
            const cm = /^<\\/([A-Za-z][A-Za-z0-9_.:-]*)?\\s*>/.exec(str.slice(fk, Math.min(p + 1, fk + 80)));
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
          if (fk + 1 <= p && str[fk + 1] === ">") {
            ctxStackF.push({ kind: "markup", tag: "" });
            fk += 2;
            lastSigF = "jsx>";
            continue;
          }
          const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\\s/><])/.exec(str.slice(fk, Math.min(p + 1, fk + 64)));
          if (tm && (str[fk + tm[0].length] !== "<" || /^[A-Z]/.test(tm[1]) || tm[1].includes("."))) {
            ctxStackF.push({
              kind: "tag",
              name: tm[1].toLowerCase(),
              rawTag: tm[1],
              start: fk,
              isLower: /^[a-z]/.test(tm[1]),
              hasNonEmpty: false,
              gDepth: 0,
              lastSigChar: "",
              nonExprParts: [],
            });
            fk += tm[0].length;
            continue;
          }
        }
        fk++;
        continue;
      }
      if (fc === "/" && fk + 1 < str.length && str[fk + 1] === "/") {
        const eol = str.indexOf("\\n", fk + 2);
        fk = eol === -1 ? str.length : eol + 1;
        continue;
      }
      if (fc === "/" && fk + 1 < str.length && str[fk + 1] === "*") {
        const ce = str.indexOf("*/", fk + 2);
        fk = ce === -1 ? str.length : ce + 2;
        continue;
      }
      const rxEnd = skipFwdRegex(fk);
      if (rxEnd !== -1 && rxEnd <= p + 1) {
        lastSigF = "/";
        fk = rxEnd;
        continue;
      }
      if (fc === '"' || fc === "'" || fc === BT) {
        qF = fc;
        qIsJsxAttr = false;
        fk++;
        continue;
      }
      if (allowJsx && fc === "<" && !(lastSigF === "!" && lastBangIsNonNull) && isJsxStartAllowedAt(str, fk, lastSigF, scanStart)) {
        if (fk + 1 <= p && str[fk + 1] === ">") {
          ctxStackF.push({ kind: "markup", tag: "" });
          fk += 2;
          lastSigF = "jsx>";
          continue;
        }
        const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\\s/><])/.exec(str.slice(fk, Math.min(p + 1, fk + 64)));
        if (tm && (str[fk + tm[0].length] !== "<" || /^[A-Z]/.test(tm[1]) || tm[1].includes("."))) {
          ctxStackF.push({
            kind: "tag",
            name: tm[1].toLowerCase(),
            rawTag: tm[1],
            start: fk,
            isLower: /^[a-z]/.test(tm[1]),
            hasNonEmpty: false,
            gDepth: 0,
            lastSigChar: "",
            nonExprParts: [],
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
            qIsJsxAttr = false;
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
        state.closeMap.set(fk, lastPoppedCtrl);
        if (fk === p) {
          matchedOpenIsCtrl = lastPoppedCtrl;
          matchedFound = true;
          lastSigF = lastPoppedCtrl ? "control)" : ")";
          fk++;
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
      if (/[A-Za-z0-9_$]/.test(fc)) {
        const isMemF = lastSigF === "." || lastSigF === "#";
        let wEnd = fk + 1;
        while (wEnd <= p && /[A-Za-z0-9_$]/.test(str[wEnd])) wEnd++;
        const w = str.slice(fk, wEnd);
        lastSigF =
          !isMemF && /^(?:return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.test(w)
            ? "kw"
            : "id";
        fk = wEnd;
        continue;
      }
      if (!/\\s/.test(fc)) {
        lastSigF = fc === ">" && fk > scanStart && str[fk - 1] === "=" ? "=>" : fc;
      }
      fk++;
    }
    state.fk = fk;
    state.qF = qF;
    state.qIsJsxAttr = qIsJsxAttr;
    state.lastSigF = lastSigF;
    state.lastPoppedCtrl = lastPoppedCtrl;
    state.lastBangIsNonNull = lastBangIsNonNull;
    if (matchedFound) return !matchedOpenIsCtrl;
    if (state.closeMap.has(p)) return !state.closeMap.get(p);
    return true;
  }
  if (/[A-Za-z0-9_$]/.test(prevC)) {
    let ks = p;
    while (ks > minStart && /[A-Za-z0-9_$]/.test(str[ks - 1])) ks--;
    const word = str.slice(ks, p + 1);
    const beforeKs = skipBack(ks - 1);
    const isMemberAccess = beforeKs >= minStart && (str[beforeKs] === "." || str[beforeKs] === "#");
    if (
      !isMemberAccess &&
      /^(?:return|case|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do|default)$/.test(word)
    ) {
      return false;
    }
  }
  return true;
}

const GUARDRAIL_VOID_HTML_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

const GUARDRAIL_JSX_SKIP_CACHE = new Map();

function pushGuardrailLru(map, key, val, limit = 8) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) map.delete(map.keys().next().value);
  map.set(key, val);
}

function skipJsxElementInExpr(str, ltIdx, endLimit = str.length, lastSig = "", minStart = 0) {
  if (str[ltIdx] !== "<" || !isJsxStartAllowedAt(str, ltIdx, lastSig, minStart)) return -1;
  let limitMap = null;
  if (str.length >= 256) {
    let byLim = GUARDRAIL_JSX_SKIP_CACHE.get(str);
    if (!byLim) byLim = new Map();
    pushGuardrailLru(GUARDRAIL_JSX_SKIP_CACHE, str, byLim, 8);
    limitMap = byLim.get(endLimit);
    if (!limitMap) limitMap = new Map();
    pushGuardrailLru(byLim, endLimit, limitMap, 32);
    const hit = limitMap.get(ltIdx);
    if (hit !== undefined) return hit;
  }
  const jsxStack = [];
  const openLtPositions = [ltIdx];
  const failJsx = () => {
    if (limitMap) {
      for (const pos of openLtPositions) limitMap.set(pos, -1);
    }
    return -1;
  };
  let i = ltIdx;
  if (str.startsWith("<>", ltIdx)) {
    jsxStack.push("");
    i = ltIdx + 2;
  } else {
    const firstTag = parseJsxOpenTagAt(str, ltIdx);
    if (!firstTag || firstTag.end > endLimit) return failJsx();
    const tagLower = String(firstTag.tag || "").toLowerCase();
    const isVoidHtml = /^[a-z]/.test(str[ltIdx + 1] || "") && GUARDRAIL_VOID_HTML_TAGS.has(tagLower);
    if (firstTag.selfClosing || isVoidHtml) return firstTag.end;
    jsxStack.push(tagLower);
    i = firstTag.end;
  }
  while (i < endLimit && jsxStack.length > 0) {
    const ch = str[i];
    if (ch === "{") {
      const sub = findBalancedDelimEnd(str, i, "{", "}", true);
      if (sub === -1 || sub >= endLimit) return failJsx();
      i = sub + 1;
      continue;
    }
    if (ch === "<" && str[i + 1] === "/") {
      const closeM = /^<\\/([A-Za-z][A-Za-z0-9_.:-]*)?\\s*>/.exec(str.slice(i, Math.min(endLimit, i + 80)));
      if (closeM) {
        const cTag = (closeM[1] || "").toLowerCase();
        if (!cTag) {
          jsxStack.pop();
          openLtPositions.pop();
        } else {
          for (let k = jsxStack.length - 1; k >= 0; k--) {
            if (jsxStack[k] === cTag) {
              jsxStack.length = k;
              openLtPositions.length = k;
              break;
            }
          }
        }
        i += closeM[0].length;
        continue;
      }
    }
    if (ch === "<" && str.startsWith("<!--", i)) {
      const ce = findHtmlCommentClose(str, i);
      if (ce === -1 || ce > endLimit) return failJsx();
      i = ce;
      continue;
    }
    if (ch === "<") {
      if (str.startsWith("<>", i)) {
        jsxStack.push("");
        openLtPositions.push(i);
        i += 2;
        continue;
      }
      const tagObj = parseJsxOpenTagAt(str, i);
      if (tagObj && tagObj.end <= endLimit) {
        const tagLower = String(tagObj.tag || "").toLowerCase();
        const isVoidHtml = /^[a-z]/.test(str[i + 1] || "") && GUARDRAIL_VOID_HTML_TAGS.has(tagLower);
        if (!tagObj.selfClosing && !isVoidHtml) {
          jsxStack.push(tagLower);
          openLtPositions.push(i);
        }
        i = tagObj.end;
        continue;
      }
    }
    i++;
  }
  if (jsxStack.length === 0) {
    if (limitMap && i - ltIdx >= 16) limitMap.set(ltIdx, i);
    return i;
  }
  return failJsx();
}

function isJsxTagCloseGt(src, gtIdx, minStart = 0) {
  if (!src || gtIdx < minStart || src[gtIdx] !== ">") return false;
  if (gtIdx > minStart && src[gtIdx - 1] === "<") return true;
  if (gtIdx > minStart && src[gtIdx - 1] === "/") {
    return !(gtIdx - 1 > minStart && src[gtIdx - 2] === "*");
  }
  const win = src.slice(Math.max(minStart, gtIdx - 127), gtIdx + 1);
  return /(?:<\\/(?:[A-Za-z][A-Za-z0-9_.:-]*\\s*)?|(?:^|[^A-Za-z0-9_$])<(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)(?:\\s+[^>{}(\\n;&|?,]*)?)>$/.test(
    win
  );
}

const GUARDRAIL_REGEX_EOL_CACHE = new Map();

function skipJsRegexLiteral(str, i, lastSig, minStart = 0, allowJsx = false, skipLineComments = true, closeParenCtrl = null) {
  const ch = str[i];
  const next = str[i + 1] || "";
  if (ch !== "/" || next === "/" || next === "*" || next === ">") return -1;
  if (i > minStart && str[i - 1] === "<" && (!next || /[A-Za-z>\\s]/.test(next))) return -1;
  const skipBack = (pos) =>
    skipLineComments ? skipWsAndJsCommentsBack(str, pos, minStart, allowJsx) : skipWsAndBlockCommentsBack(str, pos, minStart, true);
  const preEnd = skipBack(i - 1);
  const preTail = preEnd >= minStart ? str.slice(Math.max(minStart, preEnd - 24), preEnd + 1) : "";
  const isPost = (lastSig === "+" || lastSig === "-") && /(?:\\+\\+|--)\\s*$/.test(preTail);
  if (isPost) return -1;
  const isJsxGt = allowJsx && lastSig === ">" && preEnd >= minStart && isJsxTagCloseGt(str, preEnd, minStart);
  const kwMatch = /(?:^|[^\\w$.])(return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.exec(preTail);
  let hasDotBeforeKw = false;
  if (kwMatch) {
    const kwAbsStart = preEnd - kwMatch[1].length + 1;
    const d = skipBack(kwAbsStart - 1);
    hasDotBeforeKw = d >= minStart && (str[d] === "." || str[d] === "#");
  }
  const okSig =
    lastSig === "" ||
    lastSig === "control)" ||
    lastSig === "=>" ||
    lastSig === "kw" ||
    (lastSig === "!" && !isTsNonNullBang(str, i, minStart, skipLineComments, allowJsx, closeParenCtrl)) ||
    (!isJsxGt && lastSig.length === 1 && /[=([,:;&|?{}~+\\-*%^<>]/.test(lastSig)) ||
    (Boolean(kwMatch) && !hasDotBeforeKw) ||
    /=>$/.test(preTail);
  if (!okSig) return -1;
  const allowKey = allowJsx ? 1 : 0;
  const { rxState, lineEntry } = getRegexFailLineEntry(GUARDRAIL_REGEX_EOL_CACHE, str, allowKey, i);
  let j = i + 1;
  let inClass = false;
  let closed = false;
  let hitFailCache = false;
  let failEnd = -1;
  const fArr = lineEntry ? lineEntry.arr : null;
  const fBase = lineEntry ? lineEntry.base : 0;
  while (j < str.length && str[j] !== "\\n") {
    if (fArr && j >= fBase && (fArr[j - fBase] & (inClass ? 2 : 1))) {
      hitFailCache = true;
      break;
    }
    const rc = str[j];
    if (rc === "\\\\" && j + 1 < str.length && str[j + 1] !== "\\n") {
      j += 2;
      continue;
    }
    if (rc === "[") inClass = true;
    else if (rc === "]" && inClass) inClass = false;
    else if (allowJsx && !inClass && (/^<\\/[A-Za-z][A-Za-z0-9_.:-]*\\s*>/.test(str.slice(j, j + 64)) || str.startsWith("</>", j))) {
      closed = false;
      failEnd = j + 1;
      break;
    } else if (rc === "/" && !inClass) {
      const slashPos = j;
      closed = true;
      j++;
      const seenFlags = new Set();
      let badFlags = false;
      while (j < str.length && /[A-Za-z0-9_$]/.test(str[j])) {
        if (!/[dgimsuvy]/.test(str[j]) || seenFlags.has(str[j])) {
          badFlags = true;
          break;
        }
        seenFlags.add(str[j]);
        j++;
      }
      if (badFlags || (allowJsx && j < str.length && (/["'\\x60>]/.test(str[j]) || str.startsWith("/>", j)))) {
        closed = false;
        failEnd = slashPos + 1;
      }
      break;
    }
    j++;
  }
  if (!closed && str.length >= 256 && (hitFailCache || j - i >= 128)) {
    recordRegexFailLineSpan(GUARDRAIL_REGEX_EOL_CACHE, rxState, lineEntry, str, allowKey, i, failEnd, hitFailCache, j);
  }
  return closed ? j : -1;
}

function isHtmlAttrAssign(outArr) {
  const fullTail = outArr.slice(-2048).join("");
  const near = fullTail.slice(-64);
  if (!/[A-Za-z0-9_:-]\\s*=\\s*$/.test(near)) return false;
  const tail = fullTail.slice(-2048);
  const BT = String.fromCharCode(96);
  let brace = 0;
  let q = null;
  let qIsJs = false;
  const tplBraces = [];
  let lastLt = -1;
  let lastGt = -1;
  let genericDepth = 0;
  let dirBrack = 0;
  let tagParen = 0;
  let lastSig = "";
  const parenStack = [];
  for (let k = 0; k < tail.length; k++) {
    const c = tail[k];
    if (q) {
      if ((brace > 0 || qIsJs) && c === "\\\\" && k + 1 < tail.length) {
        k++;
        continue;
      }
      if (q === BT && c === "$" && k + 1 < tail.length && tail[k + 1] === "{") {
        tplBraces.push(brace);
        brace++;
        q = null;
        qIsJs = false;
        lastSig = "{";
        k++;
        continue;
      }
      if (c === q || (qIsJs && q !== BT && c === "\\n")) {
        q = null;
        qIsJs = false;
        lastSig = c;
      }
      continue;
    }
    if (brace === 0 && c === "\\n" && dirBrack > 0) {
      dirBrack = 0;
    }
    if (brace > 0 || !(lastLt > lastGt)) {
      if (c === "/" && tail[k + 1] === "*") {
        const ce = tail.indexOf("*/", k + 2);
        k = ce === -1 ? tail.length : ce + 1;
        continue;
      }
      if (c === "/" && tail[k + 1] === "/") {
        const nl = tail.indexOf("\\n", k + 2);
        k = nl === -1 ? tail.length : nl;
        lastSig = "";
        continue;
      }
      const reEnd = skipJsRegexLiteral(tail, k, lastSig, 0);
      if (reEnd !== -1 && reEnd <= tail.length) {
        lastSig = "/";
        k = reEnd - 1;
        continue;
      }
    }
    if (c === '"' || c === "'" || c === BT) {
      if (brace > 0) {
        q = c;
        qIsJs = true;
      } else if (lastLt > lastGt && (c === '"' || c === "'")) {
        q = c;
        qIsJs = false;
      } else {
        const canStartJsStr =
          lastSig === "" ||
          lastSig === "control)" ||
          /[=([,:;?+&|!~{}]/.test(lastSig) ||
          /(?:^|[^\\w$.])(?:return|case|throw|in|of|typeof|void|delete|else|do|await|yield|as|from|import|export|extends|satisfies|new|keyof)\\s*$|=>\\s*$/.test(
            tail.slice(Math.max(0, k - 24), k)
          );
        if (canStartJsStr) {
          q = c;
          qIsJs = true;
        }
      }
      lastSig = c;
    } else if (c === "{") {
      if (brace > 0 || lastLt > lastGt) brace++;
      lastSig = "{";
    } else if (c === "}") {
      if (tplBraces.length > 0 && brace - 1 === tplBraces[tplBraces.length - 1]) {
        tplBraces.pop();
        brace--;
        q = BT;
        lastSig = "}";
      } else if (brace > 0) {
        brace--;
        lastSig = "}";
      }
    } else if (c === "(" && (brace > 0 || !(lastLt > lastGt))) {
      parenStack.push(isCtrlParenBefore(tail.slice(Math.max(0, k - 64), k)));
      lastSig = "(";
    } else if (c === ")" && (brace > 0 || !(lastLt > lastGt))) {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
    } else if (brace === 0 && dirBrack === 0 && lastLt > lastGt && c === "(") {
      tagParen++;
      lastSig = "(";
    } else if (brace === 0 && dirBrack === 0 && lastLt > lastGt && c === ")") {
      if (tagParen > 0) {
        tagParen--;
      } else {
        lastLt = -1;
        genericDepth = 0;
        dirBrack = 0;
        tagParen = 0;
      }
      lastSig = ")";
    } else if (
      c === "[" &&
      brace === 0 &&
      lastLt > lastGt &&
      genericDepth === 0 &&
      (dirBrack > 0 ||
        (/\\s/.test(tail.slice(lastLt + 1, k)) &&
          /(?:^|\\s)(?:[:@]|[A-Za-z][A-Za-z0-9_.-]*:)[^\\s=<>]*$/.test(tail.slice(lastLt + 1, k))))
    ) {
      dirBrack++;
      lastSig = "[";
    } else if (c === "]" && brace === 0 && dirBrack > 0) {
      dirBrack--;
      lastSig = "]";
    } else if (c === "<" && brace === 0) {
      if (dirBrack > 0) {
        lastSig = "<";
      } else {
        const immediatePrevCh = k > 0 ? tail[k - 1] : "";
        let pIdx = k - 1;
        while (pIdx >= 0 && (tail[pIdx] === " " || tail[pIdx] === "\\t")) pIdx--;
        const prevCh = pIdx >= 0 ? tail[pIdx] : "";
        const isJsKw =
          /[A-Za-z]/.test(prevCh) &&
          /(?:^|[^\\w$.])(?:return|case|throw|else|default|yield|await|void)$/.test(tail.slice(Math.max(0, pIdx - 15), pIdx + 1));
        const blockedByOperand = !isJsKw && /[A-Za-z0-9_$\\]\\])]/.test(prevCh);
        if (
          lastLt > lastGt &&
          (genericDepth > 0 || (/[A-Za-z0-9_$.]/.test(immediatePrevCh) && !/\\s/.test(tail.slice(lastLt + 1, k))))
        ) {
          genericDepth++;
        } else if (!blockedByOperand && /[A-Za-z]/.test(tail[k + 1] || "")) {
          lastLt = k;
          genericDepth = 0;
          dirBrack = 0;
          tagParen = 0;
        }
        lastSig = "<";
      }
    } else if (c === ">" && brace === 0 && !(k > 0 && tail[k - 1] === "=")) {
      if (dirBrack === 0) {
        if (genericDepth > 0) genericDepth--;
        else lastGt = k;
      }
      lastSig = ">";
    } else if (
      brace === 0 &&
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
        (c === "?" && /\\s/.test(tail[k - 1] || "") && /\\s/.test(tail[k + 1] || "")))
    ) {
      lastLt = -1;
      genericDepth = 0;
      dirBrack = 0;
      tagParen = 0;
      lastSig = c === "=" && tail[k + 1] === ">" ? "=>" : c;
    } else if (!/\\s/.test(c)) {
      lastSig = c === ">" && k > 0 && tail[k - 1] === "=" ? "=>" : c;
    }
  }
  if (!(brace === 0 && lastLt !== -1 && lastLt > lastGt)) return false;
  const assignLine = tail.slice(tail.lastIndexOf("\\n") + 1).trim();
  if (/^(?:export\\s+)?(?:const|let|var|return)\\s+[A-Za-z_$][\\w$]*\\s*=$/.test(assignLine)) return false;
  return true;
}

function findStripCssUrlEnd(text, openP, allowBackticks, isDataUrl, cache) {
  if (cache && cache.map && openP >= cache.from && openP < cache.until) {
    return cache.map.get(openP) ?? -1;
  }
  let uk = openP + 1;
  let uDepth = 1;
  let uq = null;
  let uEsc = false;
  let uValid = true;
  let uScss = 0;
  while (uk < text.length && uDepth > 0) {
    const uc = text[uk];
    if (uEsc) { uEsc = false; uk++; continue; }
    if (uc === "\\\\") { uEsc = true; uk++; continue; }
    if (uq) {
      if (uc === uq || uc === "\\n") {
        if (uc === "\\n") { uValid = false; break; }
        uq = null;
      }
      uk++;
      continue;
    }
    if (uc === '"' || uc === "'") { uq = uc; uk++; continue; }
    if (uScss > 0) {
      if (uc === "{") uScss++;
      else if (uc === "}") uScss--;
      uk++;
      continue;
    }
    if ((uc === "#" || (allowBackticks && uc === "$")) && text[uk + 1] === "{") {
      uScss = 1;
      uk += 2;
      continue;
    }
    if (uc === "{" || uc === "}" || (uc === ";" && !isDataUrl) || uc === "\\n") { uValid = false; break; }
    if (uc === "(") uDepth++;
    else if (uc === ")") uDepth--;
    uk++;
  }
  if (uValid && uDepth === 0) return uk;
  if (cache) {
    const map = new Map();
    const stack = [openP];
    let q = null;
    let esc = false;
    let scss = 0;
    let k = openP + 1;
    while (k < text.length) {
      const uc = text[k];
      if (esc) { esc = false; k++; continue; }
      if (uc === "\\\\") { esc = true; k++; continue; }
      if (q) {
        if (uc === "\\n") break;
        if (uc === q) q = null;
        k++;
        continue;
      }
      if (uc === '"' || uc === "'") { q = uc; k++; continue; }
      if (scss > 0) {
        if (uc === "{") scss++;
        else if (uc === "}") scss--;
        k++;
        continue;
      }
      if ((uc === "#" || (allowBackticks && uc === "$")) && text[k + 1] === "{") {
        scss = 1;
        k += 2;
        continue;
      }
      if (uc === "{" || uc === "}" || (uc === ";" && !isDataUrl) || uc === "\\n") break;
      if (uc === "(") stack.push(k);
      else if (uc === ")" && stack.length > 0) map.set(stack.pop(), k + 1);
      k++;
    }
    cache.from = openP;
    cache.until = k;
    cache.map = map;
  }
  return -1;
}

function stripComments(text, isCss = true, allowLineComments = !isCss, allowBacktickStrings = !isCss, allowJsx = !isCss, onComment = null, baseOffset = 0) {
  const out = [];
  let inSingle = false;
  let inDouble = false;
  let quoteMultiline = false;
  let escaped = false;
  let lastSig = "";
  const tplModes = [];
  const parenStack = [];
  const BT = String.fromCharCode(96);
  const stripUrlCache = { from: Infinity, until: -1, map: null };
  const stripDataUrlCache = { from: Infinity, until: -1, map: null };
  let rxFailLine = null;
  let noSingleQuoteCandUntil = -1;
  let noSingleQuoteCandLineEnd = -1;
  let noSingleQuoteCandValCtx = false;
  let yesSingleQuoteCandPos = -1;
  let yesSingleQuoteCandLineEnd = -1;
  const topMode = () => (tplModes.length > 0 ? tplModes[tplModes.length - 1] : null);
  const inCssTpl = () => isCss && allowBacktickStrings && (!topMode() || topMode().kind === "css-tpl");
  const allowJsxRoot = !isCss && allowJsx;
  let curTextIdx = 0;
  const isInOpenJsxCursor = allowJsxRoot ? createJsxChildrenCursor(out, null, text, () => curTextIdx) : null;
  const isInOpenJsxNow = isInOpenJsxCursor ? () => isInOpenJsxCursor() : () => false;
  const isOpenTagAttrNow = () => (isInOpenJsxCursor ? isInOpenJsxCursor.inOpenTagAttr() : false);
  const isOpenTagAttrAssignNow = () => (isInOpenJsxCursor ? isInOpenJsxCursor.inOpenTagAttrAssign() : isHtmlAttrAssign(out));

  for (let i = 0; i < text.length; i++) {
    curTextIdx = i;
    const ch = text[i];
    const next = text[i + 1];
    const mode = topMode();

    if (mode && mode.kind === "opaque-tpl") {
      out.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === "\\\\") {
        escaped = true;
      } else if (ch === "$" && next === "{") {
        out.push("{");
        i++;
        tplModes.push({ kind: "expr", braceDepth: 0 });
        lastSig = "{";
      } else if (ch === BT) {
        tplModes.pop();
        lastSig = BT;
      }
      continue;
    }

    if (inSingle || inDouble) {
      if (!escaped && inCssTpl() && ch === "$" && next === "{") {
        const endE = findBalancedDelimEnd(text, i + 1, "{", "}", allowJsx);
        if (endE !== -1) {
          out.push(text.slice(i, endE + 1));
          i = endE;
          continue;
        }
      }
      if (!escaped && inCssTpl() && ch === "\\\\") {
        const qChar = inSingle ? "'" : '"';
        const escRes = advanceTemplateEscapeInsideQuote(text, i, text.length, qChar);
        if (escRes.nextIdx > i) {
          for (let ek = i; ek < escRes.nextIdx; ek++) out.push(text[ek]);
          i = escRes.nextIdx - 1;
          continue;
        }
      }
      out.push(ch);
      if (escaped) {
        escaped = false;
      } else if (!quoteMultiline && ch === "\\\\") {
        escaped = true;
      } else if (!quoteMultiline && ch === "\\n") {
        inSingle = false;
        inDouble = false;
        quoteMultiline = false;
      } else if (inSingle && ch === "'") {
        inSingle = false;
        quoteMultiline = false;
        lastSig = "'";
      } else if (inDouble && ch === '"') {
        inDouble = false;
        quoteMultiline = false;
        lastSig = '"';
      }
      continue;
    }

    if (isCss && (!mode || mode.kind === "css-tpl") && ch === "\\\\" && i + 1 < text.length) {
      if (allowBacktickStrings) {
        const advEnd = advanceTemplateEscapeOutsideQuote(text, i, text.length);
        for (let ek = i; ek < advEnd; ek++) out.push(text[ek]);
        i = advEnd - 1;
      } else {
        out.push(ch, text[i + 1]);
        i += 1;
      }
      continue;
    }

    let isUnquotedUrlStart = false;
    if (isCss && (!mode || mode.kind === "css-tpl") && (ch === "u" || ch === "U") && (i === 0 || !/[A-Za-z0-9_$-]/.test(text[i - 1])) && /^url\\(/i.test(text.slice(i, i + 4))) {
      let uWs = i + 4;
      while (uWs < text.length && /[ \\t\\r\\n]/.test(text[uWs])) uWs++;
      isUnquotedUrlStart = text[uWs] !== '"' && text[uWs] !== "'" && !(text[uWs] === "/" && text[uWs + 1] === "*");
    }
    if (isUnquotedUrlStart) {
      const isDataUrl = /^url\\(\\s*data:/i.test(text.slice(i, i + 20));
      const uk = findStripCssUrlEnd(text, i + 3, allowBacktickStrings, isDataUrl, isDataUrl ? stripDataUrlCache : stripUrlCache);
      if (uk !== -1) {
        out.push(text.slice(i, uk));
        i = uk - 1;
        continue;
      }
    }

    if (isCss && allowJsx && mode && mode.kind === "expr") {
      const je = skipJsxElementInExpr(text, i, text.length, lastSig, 0);
      if (je !== -1) {
        out.push(text.slice(i, je));
        lastSig = ">";
        i = je - 1;
        continue;
      }
    }

    if (ch === "/" && next === "*") {
      const closeIdx = text.indexOf("*/", i + 2);
      if (closeIdx !== -1 || isCss) {
        const chBefore = i > 0 ? text[i - 1] : "";
        const inOpenJsx = allowJsxRoot && chBefore !== "{" && isInOpenJsxNow();
        if (!inOpenJsx) {
          const bStart = i;
          i += 2;
          while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
            if (text[i] === "\\n") out.push("\\n");
            i++;
          }
          const foundClose = i + 1 < text.length && text[i] === "*" && text[i + 1] === "/";
          if (foundClose) i += 1;
          if (onComment && foundClose) onComment("block", baseOffset + bStart, baseOffset + i + 1, text.slice(bStart, i + 1));
          out.push(" ");
          continue;
        }
      }
    }

    if (!isCss && ch === "<" && text.startsWith("<!--", i)) {
      const hEnd = findHtmlCommentClose(text, i);
      const isJsOperandBefore = /[A-Za-z0-9_$)\\]]/.test(lastSig);
      if (hEnd !== -1 && (!isJsOperandBefore || isInOpenJsxNow())) {
        if (onComment) onComment("html", baseOffset + i, baseOffset + hEnd, text.slice(i, hEnd));
        for (let k = i; k < hEnd; k++) {
          if (text[k] === "\\n") out.push("\\n");
        }
        i = hEnd - 1;
        out.push(" ");
        continue;
      }
    }

    if (allowLineComments && ch === "/" && next === "/") {
      const prev = text[i - 1] || "";
      const schemeMatch =
        prev === ":"
          ? /(?:^|[^\\w$-])((?:https?|wss?|ftps?|file|blob|chrome|about|capacitor|ionic|s3|gs|git|ssh)):$/i.exec(
              text.slice(Math.max(0, i - 24), i)
            )
          : null;
      let inSchemeUrlCtx = false;
      if (schemeMatch) {
        const schemeStart = i - (schemeMatch[1].length + 1);
        const tailStr = out.slice(-2048).join("");
        const mTailScheme = /([ \\t]*[a-zA-Z][a-zA-Z0-9+.-]*:)$/.exec(tailStr);
        const beforeSchemeStr = mTailScheme ? tailStr.slice(0, tailStr.length - mTailScheme[1].length) : tailStr;
        const inHtmlAttrScheme =
          beforeSchemeStr.endsWith("=") &&
          (isInOpenJsxCursor ? isOpenTagAttrNow() : isHtmlAttrAssign([beforeSchemeStr]));
        const inCssCustomPropScheme = /--[a-zA-Z0-9_-]+\\s*:\\s*$/.test(text.slice(Math.max(0, schemeStart - 64), schemeStart));
        inSchemeUrlCtx = inHtmlAttrScheme || (isCss && (!mode || mode.kind === "css-tpl")) || inCssCustomPropScheme;
      }
      const isUrlSchemeBefore =
        Boolean(schemeMatch) &&
        inSchemeUrlCtx &&
        /^\\/\\/[A-Za-z0-9._~[\\]-]/.test(text.slice(i, i + 32));
      const isProtoUrlAfterEq = prev === "=" && /^\\/\\/[A-Za-z0-9._-]+\\//.test(text.slice(i, i + 64)) && isOpenTagAttrAssignNow();
      const recentOut = out.slice(-64).join("");
      const inCssUrlCtx = isCss && (!mode || mode.kind === "css-tpl") && /(?:^|[^A-Za-z0-9_$-])url\\(\\s*$/i.test(recentOut);
      const inOpenJsxLine = allowJsxRoot && isInOpenJsxNow();
      if (!isUrlSchemeBefore && !isProtoUrlAfterEq && !inCssUrlCtx && !inOpenJsxLine) {
        const lStart = i;
        while (i < text.length && text[i] !== "\\n") i++;
        if (onComment) onComment("line", baseOffset + lStart, baseOffset + i, text.slice(lStart, i));
        out.push("\\n");
        continue;
      }
    }

    if (!isCss || (mode && mode.kind === "expr")) {
      let recentNonWsOut = "";
      let recentTail160 = "";
      let isPostfixIncDec = false;
      let inOpenJsxForRx = false;
      let isJsxGt = false;
      let kwStripM = null;
      let hasDotBeforeKw = false;
      const slashPreOk =
        ch === "/" &&
        next !== "/" &&
        next !== "*" &&
        next !== ">" &&
        (i === 0 || text[i - 1] !== "<" || (next !== "" && !/[A-Za-z>\\s]/.test(next)));
      if (slashPreOk) {
        let ok = out.length - 1;
        while (ok >= 0 && /^\\s*$/.test(out[ok])) ok--;
        while (ok >= 0 && recentTail160.length < 160) {
          recentTail160 = out[ok] + recentTail160;
          ok--;
        }
        recentTail160 = recentTail160.trimEnd();
        if (recentTail160.length > 160) recentTail160 = recentTail160.slice(-160);
        recentNonWsOut = recentTail160.slice(-24);
        isPostfixIncDec = (lastSig === "+" || lastSig === "-") && /(?:\\+\\+|--)$/.test(recentNonWsOut);
        inOpenJsxForRx = allowJsxRoot && !(mode && mode.kind === "expr") && isInOpenJsxNow();
        isJsxGt =
          allowJsx &&
          lastSig === ">" &&
          recentTail160.length > 0 &&
          isJsxTagCloseGt(recentTail160, recentTail160.length - 1, 0);
        kwStripM = /(?:^|[^\\w$.])(return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.exec(
          recentNonWsOut
        );
        if (kwStripM) {
          const beforeKwOut = recentTail160.slice(0, recentTail160.length - kwStripM[1].length).trimEnd();
          hasDotBeforeKw = beforeKwOut.endsWith(".") || beforeKwOut.endsWith("#");
        }
      }
      if (
        slashPreOk &&
        !inOpenJsxForRx &&
        !isPostfixIncDec &&
        (lastSig === "" ||
          lastSig === "control)" ||
          lastSig === "=>" ||
          (lastSig === "!" && !isTsNonNullBang(text, i, 0, allowLineComments, allowJsx)) ||
          (!isJsxGt && /[=([,:;&|?{}~+\\-*%^<>]/.test(lastSig)) ||
          (Boolean(kwStripM) && !hasDotBeforeKw) ||
          /=>$/.test(recentNonWsOut))
      ) {
        if (rxFailLine && i >= rxFailLine.eol) rxFailLine = null;
        let j = i + 1;
        let inClass = false;
        let closed = false;
        let hitFailCache = false;
        let failEnd = -1;
        const rfArr = rxFailLine ? rxFailLine.arr : null;
        const rfBase = rxFailLine ? rxFailLine.base : 0;
        while (j < text.length && text[j] !== "\\n") {
          if (rfArr && j >= rfBase && (rfArr[j - rfBase] & (inClass ? 2 : 1))) {
            hitFailCache = true;
            break;
          }
          const rc = text[j];
          if (rc === "\\\\" && j + 1 < text.length && text[j + 1] !== "\\n") {
            j += 2;
            continue;
          }
          if (rc === "[") inClass = true;
          else if (rc === "]" && inClass) inClass = false;
          else if (!inClass && /^<\\/[A-Za-z][A-Za-z0-9_.:-]*\\s*>/.test(text.slice(j, j + 64))) {
            closed = false;
            failEnd = j + 1;
            break;
          } else if (rc === "/" && !inClass) {
            const slashPos = j;
            const eol = text.indexOf("\\n", j + 1);
            const lineEnd = eol === -1 ? text.length : eol;
            const candBody = text.slice(i + 1, j);
            const restAfterSlash = text.slice(j + 1, lineEnd);
            let tagIdx = -1;
            for (let p = candBody.length - 1; p >= 0; p--) {
              if (candBody[p] === "<" && /^[A-Za-z][A-Za-z0-9_.:-]*(?=[\\s/]|$)/.test(candBody.slice(p + 1, p + 48))) {
                tagIdx = p;
                break;
              }
            }
            let isHtmlAttrUrlSlash = false;
            if (tagIdx !== -1) {
              let k2 = tagIdx + 1;
              while (k2 < candBody.length && /[A-Za-z0-9_.:-]/.test(candBody[k2])) k2++;
              let q2 = null;
              let brace2 = 0;
              let paren2 = 0;
              let sawEq2 = false;
              let attrClosedEarly = false;
              while (k2 < candBody.length) {
                const c2 = candBody[k2];
                if (q2) {
                  if (c2 === "\\\\" && k2 + 1 < candBody.length) { k2 += 2; continue; }
                  if (c2 === q2 || c2 === "\\n") q2 = null;
                  k2++;
                  continue;
                }
                if (c2 === '"' || c2 === "'") {
                  if (brace2 === 0 && !sawEq2) { attrClosedEarly = true; break; }
                  q2 = c2;
                  sawEq2 = false;
                } else if (c2 === "{") {
                  brace2++;
                  sawEq2 = false;
                } else if (c2 === "}") {
                  if (brace2 === 0) { attrClosedEarly = true; break; }
                  brace2--;
                  sawEq2 = false;
                } else if (c2 === "(") paren2++;
                else if (c2 === ")") paren2 = Math.max(0, paren2 - 1);
                else if (c2 === "=" && brace2 === 0 && paren2 === 0 && candBody[k2 + 1] !== ">") sawEq2 = true;
                else if ((c2 === ">" || c2 === "<") && brace2 === 0 && paren2 === 0) { attrClosedEarly = true; break; }
                k2++;
              }
              if (!attrClosedEarly && q2) {
                const qClose = restAfterSlash.indexOf(q2);
                if (qClose !== -1 && (restAfterSlash.indexOf(">", qClose + 1) !== -1 || /^\\s*(?:\\}\\s*)?$/.test(restAfterSlash.slice(qClose + 1)))) {
                  isHtmlAttrUrlSlash = true;
                }
              }
            }
            if (isHtmlAttrUrlSlash || text[j + 1] === "*" || text[j + 1] === "/") {
              closed = false;
              failEnd = text[j + 1] === "*" || text[j + 1] === "/" ? slashPos + 1 : i + 1 + tagIdx;
              break;
            }
            closed = true;
            j++;
            const seenFlags = new Set();
            let badFlags = false;
            while (j < text.length && /[A-Za-z0-9_$]/.test(text[j])) {
              if (!/[dgimsuvy]/.test(text[j]) || seenFlags.has(text[j])) {
                badFlags = true;
                break;
              }
              seenFlags.add(text[j]);
              j++;
            }
            if (badFlags || (j < text.length && (/["'\`>]/.test(text[j]) || text.startsWith("/>", j)))) {
              closed = false;
              failEnd = slashPos + 1;
            }
            break;
          }
          j++;
        }
        if (!closed && text.length >= 256 && (hitFailCache || j - i >= 128)) {
          if (!rxFailLine) {
            const nlPos = text.indexOf("\\n", i + 1);
            const lineEnd = nlPos === -1 ? text.length : nlPos;
            rxFailLine = { eol: lineEnd, base: i, arr: new Uint8Array(lineEnd - i) };
          }
          const rawFailEnd = failEnd !== -1 ? Math.min(rxFailLine.eol, failEnd) : rxFailLine.eol;
          const fLimit = hitFailCache ? j : rawFailEnd;
          let fk = i + 1;
          let fInClass = false;
          while (fk < fLimit) {
            rxFailLine.arr[fk - rxFailLine.base] |= fInClass ? 2 : 1;
            const fc = text[fk];
            if (fc === "\\\\" && fk + 1 < fLimit && text[fk + 1] !== "\\n") {
              fk += 2;
              continue;
            }
            if (fc === "[") fInClass = true;
            else if (fc === "]" && fInClass) fInClass = false;
            fk++;
          }
        }
        if (closed) {
          out.push(text.slice(i, j));
          lastSig = "/";
          i = j - 1;
          continue;
        }
      }

      if (ch === "(") {
        parenStack.push(isCtrlParenBefore(text.slice(Math.max(0, i - 512), i)));
        lastSig = "(";
        out.push(ch);
        continue;
      }
      if (ch === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        out.push(ch);
        continue;
      }
    }

    if (inCssTpl() && ch === "$" && next === "{") {
      out.push("$" + "{");
      tplModes.push({ kind: "expr", braceDepth: 0 });
      lastSig = "{";
      i++;
      continue;
    }

    if (allowBacktickStrings && mode && mode.kind === "expr") {
      if (ch === "{") {
        mode.braceDepth++;
        lastSig = "{";
        out.push(ch);
        continue;
      }
      if (ch === "}") {
        if (mode.braceDepth === 0) {
          tplModes.pop();
          lastSig = "}";
          out.push(ch);
          continue;
        }
        mode.braceDepth--;
        lastSig = "}";
        out.push(ch);
        continue;
      }
    }

    const isOpenJsxProseQuote = () => {
      if (!allowJsxRoot || (mode && mode.kind !== "expr") || out.length === 0) return false;
      if (lastSig === "=" && isOpenTagAttrAssignNow()) return false;
      return isInOpenJsxNow();
    };
    if (ch === "'") {
      if (isOpenJsxProseQuote()) {
        lastSig = ch;
        out.push(ch);
        continue;
      }
      if (!allowJsxRoot) {
        inSingle = true;
        quoteMultiline = false;
        out.push(ch);
        continue;
      }
      const prev = text[i - 1] || "";
      const prev2 = text[i - 2] || "";
      const nxt = text[i + 1] || "";
      let ok = out.length - 1;
      while (ok >= 0 && /^\\s*$/.test(out[ok])) ok--;
      let recentOut = "";
      while (ok >= 0 && recentOut.length < 48) {
        const part = recentOut.length === 0 ? out[ok].trimEnd() : out[ok];
        recentOut = part + recentOut;
        ok--;
      }
      if (recentOut.length > 48) recentOut = recentOut.slice(-48);
      const isJsKeywordBefore =
        /(?:^|[^A-Za-z0-9_$])(?:return|in|of|case|throw|typeof|void|delete|else|do|await|yield|as|from|import|export|extends|satisfies|new|default|keyof)$/.test(
          recentOut
        );
      if (
        !isJsKeywordBefore &&
        ((/[A-Za-z0-9]/.test(prev) && /[A-Za-z]/.test(nxt)) ||
          (((/[sSnN]/.test(prev) && /[A-Za-z0-9]/.test(prev2)) || ((prev === "n" || prev === "N") && prev2 === "'")) &&
            (nxt === "" || /[\\s<.,;:!?)\\]}\\"-]/.test(nxt))))
      ) {
        lastSig = ch;
        out.push(ch);
        continue;
      }
      const prevCtx = recentOut.slice(-24);
      let isRelGtCtx = false;
      if (/>\\s*$/.test(prevCtx) && !/=>\\s*$/.test(prevCtx)) {
        let okGt = out.length - 1;
        let tail160 = "";
        while (okGt >= 0 && /^\\s*$/.test(out[okGt])) okGt--;
        while (okGt >= 0 && tail160.length < 160) {
          tail160 = out[okGt] + tail160;
          okGt--;
        }
        tail160 = tail160.trimEnd();
        if (tail160.length > 160) tail160 = tail160.slice(-160);
        if (tail160.endsWith(">") && !isJsxTagCloseGt(tail160, tail160.length - 1, 0)) {
          isRelGtCtx = true;
        }
      }
      const isJsValCtx =
        isRelGtCtx ||
        /[=([,:+?{&|!]\\s*$|(?:^|[^\\w$])(?:return|case|default|throw|typeof|void|delete|in|of|else|await|yield|do|extends|import|from|as|satisfies|keyof)\\s*$|=>\\s*$/.test(
          prevCtx
        );
      const isProseLeadShape =
        (prev === "" || /[\\s>([]/.test(prev)) &&
        /^'(?:\\d{2}s|tis|twas|twere|twill|twould|em|cause|til|bout|round|neath|gainst|mid|mongst|n)(?![A-Za-z0-9_$])/i.test(text.slice(i, i + 16));
      if (isProseLeadShape && !isJsValCtx && !isJsKeywordBefore) {
        lastSig = ch;
        out.push(ch);
        continue;
      }
      let hasClosingSingleQuoteOnLine = false;
      if (isJsKeywordBefore || (isProseLeadShape && isJsValCtx)) {
        const eolIdx = text.indexOf("\\n", i + 1);
        const lineEnd = eolIdx === -1 ? text.length : eolIdx;
        if (isJsValCtx && lineEnd === yesSingleQuoteCandLineEnd && i + 1 < yesSingleQuoteCandPos) {
          hasClosingSingleQuoteOnLine = true;
        } else if (i >= noSingleQuoteCandUntil || lineEnd !== noSingleQuoteCandLineEnd || isJsValCtx !== noSingleQuoteCandValCtx) {
          let lineBeforeQ = "";
          for (let okLine = out.length - 1; okLine >= 0 && lineBeforeQ.length < 48; okLine--) {
            const chunk = out[okLine];
            const nlPos = chunk.lastIndexOf("\\n");
            if (nlPos !== -1) {
              lineBeforeQ = chunk.slice(nlPos + 1) + lineBeforeQ;
              break;
            }
            lineBeforeQ = chunk + lineBeforeQ;
          }
          if (lineBeforeQ.length > 48) lineBeforeQ = lineBeforeQ.slice(-48);
          for (let rq = i + 1; rq < lineEnd; rq++) {
            if (text[rq] === "\\\\" && rq + 1 < lineEnd) { rq++; continue; }
            if (text[rq] === "'") {
              const rPrev = rq > i + 1 ? text[rq - 1] : "";
              const rPrev2 = rq > i + 2 ? text[rq - 2] : "";
              const rNext = rq + 1 < lineEnd ? text[rq + 1] : "";
              if (/[A-Za-z]/.test(rPrev) && /[A-Za-z]/.test(rNext)) continue;
              const afterQ = text.slice(rq + 1, Math.min(lineEnd, rq + 16));
              const isOtherLead =
                (rq === i + 1 || /[\\s>([]/.test(rPrev)) &&
                /^(?:\\d{2}s\\b|(?:tis|twas|twill|twere|em|til|bout|round|cause)\\b)/i.test(afterQ) &&
                !/^(?:\\d{2}s|[a-z]+)'/i.test(afterQ);
              if (isOtherLead) continue;
              const isTailPos =
                !isJsValCtx &&
                !/[=([,:;?+&|!{]\\s*$/.test(lineBeforeQ) &&
                ((/[sSnN]/.test(rPrev) && /[A-Za-z0-9]/.test(rPrev2)) || ((rPrev === "n" || rPrev === "N") && rPrev2 === "'")) &&
                (rNext === "" || /[\\s<.,;:!?)\\]}\\"-]/.test(rNext));
              if (isTailPos) continue;
              const between = text.slice(i + 1, rq);
              if (
                !(/[<>]/.test(between) && !isJsValCtx) &&
                !(/=\\s*$/.test(between) && (!isJsValCtx || /<\\/?[A-Za-z][A-Za-z0-9_.:-]*[\\s>\\/]/.test(between)))
              ) {
                hasClosingSingleQuoteOnLine = true;
                if (isJsValCtx) {
                  yesSingleQuoteCandPos = rq;
                  yesSingleQuoteCandLineEnd = lineEnd;
                }
                break;
              }
            }
          }
          if (!hasClosingSingleQuoteOnLine) {
            noSingleQuoteCandUntil = lineEnd;
            noSingleQuoteCandLineEnd = lineEnd;
            noSingleQuoteCandValCtx = isJsValCtx;
          }
        }
      }
      const isProseLeadingApostrophe = (!isJsValCtx || !hasClosingSingleQuoteOnLine) && isProseLeadShape;
      const inOpenJsxForQuote = isInOpenJsxNow();
      const blockProseForJsKw =
        isJsKeywordBefore &&
        (!inOpenJsxForQuote || (hasClosingSingleQuoteOnLine && !/^'s(?![A-Za-z0-9_$])/i.test(text.slice(i, i + 4))));
      if (
        isProseLeadingApostrophe ||
        (!blockProseForJsKw && /[A-Za-z0-9]/.test(prev) && /[A-Za-z]/.test(nxt))
      ) {
        lastSig = ch;
        out.push(ch);
        continue;
      }
      inSingle = true;
      quoteMultiline = lastSig === "=" && isOpenTagAttrAssignNow();
    } else if (ch === '"') {
      if (isOpenJsxProseQuote()) {
        lastSig = ch;
        out.push(ch);
        continue;
      }
      inDouble = true;
      quoteMultiline = allowJsxRoot && lastSig === "=" && isOpenTagAttrAssignNow();
    } else if (allowBacktickStrings && ch === BT) {
      if (isOpenJsxProseQuote()) {
        lastSig = BT;
        out.push(ch);
        continue;
      }
      if (isCss && mode && mode.kind === "css-tpl") {
        tplModes.pop();
      } else if (isCss && mode && mode.kind === "expr" && endsWithCssTag(text, i)) {
        tplModes.push({ kind: "css-tpl" });
      } else {
        tplModes.push({ kind: "opaque-tpl" });
      }
      quoteMultiline = true;
      lastSig = BT;
    } else if (!/\\s/.test(ch)) lastSig = ch;
    out.push(ch);
  }
  return out.join("");
}

${TOKEN_HEADER_SRC}

function isFullSkipTokenHeader(hdr) {
  if (!hdr) return false;
  return /^(?:@property\\s+--[a-zA-Z0-9_-]+|@theme(?:\\s+(?:inline|static|reference|default))*)$/i.test(
    String(hdr).trim().replace(/\\s+/g, " ")
  );
}

function stripTokenBlocks(css, allowLineComments = false, allowBacktickStrings = false, onComment = null, allowJsx = false) {
  const BT = String.fromCharCode(96);
  const stripped = stripComments(css, true, allowLineComments, allowBacktickStrings, allowJsx, onComment, 0);
  const out = [];
  let idx = 0;
  const skipStack = [];
  const modeStack = [];
  let curHeader = "";
  let headerOutStart = 0;
  let quote = null;
  let scssInterpDepth = 0;
  const urlCache = { from: Infinity, map: null };
  const skipMode = () => (skipStack.length > 0 ? skipStack[skipStack.length - 1] : false);
  const isSkipped = () => skipMode() === "full";
  const pushChar = (c) => {
    if (!isSkipped()) out.push(c);
    else if (c === "\\n") out.push("\\n");
  };

  while (idx < stripped.length) {
    const ch = stripped[idx];
    const top = modeStack.length > 0 ? modeStack[modeStack.length - 1] : null;
    if (top && top.kind === "opaque-tpl") {
      pushChar(ch);
      if (ch === "\\\\" && idx + 1 < stripped.length) {
        idx++;
        pushChar(stripped[idx]);
      } else if (ch === "$" && stripped[idx + 1] === "{") {
        idx++;
        pushChar("{");
        modeStack.push({ kind: "expr", braceDepth: 0, quote: null, lastSig: "{", parenStack: [] });
      } else if (ch === BT) {
        modeStack.pop();
      }
      idx++;
      continue;
    }
    if (top && top.kind === "expr") {
      if (top.quote) {
        pushChar(ch);
        if (ch === "\\\\" && idx + 1 < stripped.length) {
          idx++;
          pushChar(stripped[idx]);
        } else if (ch === top.quote || ch === "\\n") {
          top.quote = null;
          top.lastSig = ch;
        }
        idx++;
        continue;
      }
      const reEnd = skipJsRegexLiteral(stripped, idx, top.lastSig || "", 0, allowJsx);
      if (reEnd !== -1) {
        for (let k = idx; k < reEnd; k++) pushChar(stripped[k]);
        top.lastSig = "/";
        idx = reEnd;
        continue;
      }
      if (allowJsx) {
        const je = skipJsxElementInExpr(stripped, idx, stripped.length, top.lastSig || "", 0);
        if (je !== -1) {
          for (let k = idx; k < je; k++) pushChar(stripped[k]);
          top.lastSig = ">";
          idx = je;
          continue;
        }
      }
      pushChar(ch);
      if (ch === "'" || ch === '"') {
        top.quote = ch;
      } else if (ch === BT) {
        const tplKind = endsWithCssTag(stripped, idx) ? "css-tpl" : "opaque-tpl";
        if (tplKind === "css-tpl") {
          modeStack.push({ kind: "css-tpl", savedHeader: curHeader, savedHeaderOutStart: headerOutStart });
          curHeader = "";
          headerOutStart = out.length;
        } else {
          modeStack.push({ kind: "opaque-tpl" });
        }
        top.lastSig = BT;
      } else if (ch === "(") {
        top.parenStack.push(isCtrlParenBefore(stripped.slice(Math.max(0, idx - 512), idx)));
        top.lastSig = "(";
      } else if (ch === ")") {
        top.lastSig = top.parenStack.length > 0 && top.parenStack.pop() ? "control)" : ")";
      } else if (ch === "{") {
        top.braceDepth++;
        top.lastSig = "{";
      } else if (ch === "}") {
        if (top.braceDepth === 0) modeStack.pop();
        else {
          top.braceDepth--;
          top.lastSig = "}";
        }
      } else if (!/\\s/.test(ch)) {
        top.lastSig = ch;
      }
      idx++;
      continue;
    }
    if (quote) {
      if (allowBacktickStrings && (!top || top.kind === "css-tpl") && ch === "$" && stripped[idx + 1] === "{") {
        const endE = findBalancedDelimEnd(stripped, idx + 1, "{", "}", allowJsx);
        if (endE !== -1) {
          for (let k = idx; k <= endE; k++) {
            pushChar(stripped[k]);
            curHeader += stripped[k];
          }
          idx = endE + 1;
          continue;
        }
      }
      if (allowBacktickStrings && (!top || top.kind === "css-tpl") && ch === "\\\\") {
        const escRes = advanceTemplateEscapeInsideQuote(stripped, idx, stripped.length, quote);
        if (escRes.nextIdx > idx) {
          for (let k = idx; k < escRes.nextIdx; k++) {
            pushChar(stripped[k]);
            curHeader += stripped[k];
          }
          idx = escRes.nextIdx;
          continue;
        }
      }
      pushChar(ch);
      curHeader += ch;
      if (ch === "\\\\" && idx + 1 < stripped.length) {
        idx++;
        pushChar(stripped[idx]);
        curHeader += stripped[idx];
      } else if (ch === quote || ch === "\\n") {
        quote = null;
      }
      idx++;
      continue;
    }
    if (allowBacktickStrings && top && top.kind === "css-tpl" && ch === BT) {
      pushChar(ch);
      curHeader = top.savedHeader || "";
      headerOutStart = top.savedHeaderOutStart ?? out.length;
      modeStack.pop();
      idx++;
      continue;
    }
    if (allowBacktickStrings && ch === "$" && stripped[idx + 1] === "{") {
      pushChar("$");
      pushChar("{");
      curHeader += "$" + "{}";
      modeStack.push({ kind: "expr", braceDepth: 0, quote: null, lastSig: "{", parenStack: [] });
      idx += 2;
      continue;
    }
    if (allowBacktickStrings && ch === BT) {
      pushChar(ch);
      modeStack.push({ kind: "opaque-tpl" });
      idx++;
      continue;
    }
    if (ch === "\\\\" && idx + 1 < stripped.length) {
      const advEnd = allowBacktickStrings && (!top || top.kind === "css-tpl")
        ? advanceTemplateEscapeOutsideQuote(stripped, idx, stripped.length)
        : idx + 2;
      for (let k = idx; k < advEnd; k++) {
        pushChar(stripped[k]);
        curHeader += stripped[k];
      }
      idx = advEnd;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      if (!isSkipped()) out.push(ch);
      curHeader += ch;
      idx++;
      continue;
    }
    if (
      scssInterpDepth === 0 &&
      (ch === "u" || ch === "U") &&
      (idx === 0 || !/[A-Za-z0-9_$-]/.test(stripped[idx - 1])) &&
      /^url\\s*\\(/i.test(stripped.slice(idx, idx + 16))
    ) {
      const openP = stripped.indexOf("(", idx + 3);
      const uj = findCssUrlParenClose(stripped, openP, urlCache, false);
      if (uj !== -1) {
        const urlSeg = stripped.slice(idx, uj);
        for (let uk = 0; uk < urlSeg.length; uk++) pushChar(urlSeg[uk]);
        curHeader += urlSeg;
        idx = uj;
        continue;
      }
    }
    if ((ch === "#" || ch === "@") && stripped[idx + 1] === "{") {
      scssInterpDepth++;
      pushChar(ch);
      pushChar("{");
      curHeader += ch + "{";
      idx += 2;
      continue;
    }
    if (scssInterpDepth > 0) {
      if (ch === "{") scssInterpDepth++;
      else if (ch === "}") scssInterpDepth--;
      pushChar(ch);
      curHeader += ch;
      idx++;
      continue;
    }
    if (ch === "{") {
      const hdr = curHeader.trim();
      curHeader = "";
      const hdrOut0 = headerOutStart;
      const parentMode = skipMode();
      let nextMode = parentMode;
      if (isFullSkipTokenHeader(hdr)) nextMode = "full";
      else if (parentMode === "full") nextMode = "full";
      else if (isTokenDefinitionHeader(hdr)) nextMode = "vars-only";
      else if (parentMode === "vars-only" && isNestedTokenModifierHeader(hdr)) nextMode = "vars-only";
      else if (!/^@(?:media|supports|layer|container|document|scope|keyframes|-webkit-keyframes|-moz-keyframes|starting-style)\\b/i.test(hdr)) nextMode = false;
      skipStack.push(nextMode);
      if (nextMode === "full" && parentMode !== "full") {
        for (let k = hdrOut0; k < out.length; k++) {
          if (out[k] !== "\\n") out[k] = " ";
        }
      }
      if (nextMode !== "full") out.push(parentMode === "full" ? " {" : ch);
      headerOutStart = out.length;
    } else if (ch === "}") {
      curHeader = "";
      const popped = skipStack.pop();
      if (popped !== "full") out.push(ch);
      headerOutStart = out.length;
    } else {
      pushChar(ch);
      if (ch === ";") {
        curHeader = "";
        headerOutStart = out.length;
      } else {
        curHeader += ch;
      }
    }
    idx++;
  }
  return out.join("");
}

function stripCssCustomPropDefs(text, isJsx = false, allowBackticks = isJsx, allowJsx = isJsx) {
  const BT = String.fromCharCode(96);
  const out = [];
  let i = 0;
  let inS = false;
  let inD = false;
  let esc = false;
  let rootLastSig = "";
  const rootParenStack = [];
  const modeStack = [];
  const urlCache = { from: Infinity, map: null };

  while (i < text.length) {
    const ch = text[i];
    const top = modeStack.length > 0 ? modeStack[modeStack.length - 1] : null;
    if (inS || inD) {
      if (!esc && !isJsx && allowBackticks && (!top || top.kind === "css-tpl") && ch === "$" && text[i + 1] === "{") {
        const endE = findBalancedDelimEnd(text, i + 1, "{", "}", allowJsx);
        if (endE !== -1) {
          out.push(text.slice(i, endE + 1));
          i = endE + 1;
          continue;
        }
      }
      if (!esc && !isJsx && allowBackticks && (!top || top.kind === "css-tpl") && ch === "\\\\") {
        const qChar = inS ? "'" : '"';
        const escRes = advanceTemplateEscapeInsideQuote(text, i, text.length, qChar);
        if (escRes.nextIdx > i) {
          for (let ek = i; ek < escRes.nextIdx; ek++) out.push(text[ek]);
          i = escRes.nextIdx;
          continue;
        }
      }
      out.push(ch);
      if (esc) esc = false;
      else if (ch === "\\\\") esc = true;
      else if (ch === "\\n") {
        inS = false;
        inD = false;
      } else if (inS && ch === "'") {
        inS = false;
        if (top && top.kind === "expr") top.lastSig = "'";
        else if (!top) rootLastSig = "'";
      } else if (inD && ch === '"') {
        inD = false;
        if (top && top.kind === "expr") top.lastSig = '"';
        else if (!top) rootLastSig = '"';
      }
      i++;
      continue;
    }
    if (top && top.kind === "opaque-tpl") {
      out.push(ch);
      if (esc) esc = false;
      else if (ch === "\\\\") esc = true;
      else if (ch === "$" && text[i + 1] === "{") {
        out.push("{");
        i++;
        modeStack.push({ kind: "expr", braceDepth: 0, lastSig: "{", parenStack: [] });
      } else if (ch === BT) {
        modeStack.pop();
        const outer = modeStack.length > 0 ? modeStack[modeStack.length - 1] : null;
        if (outer && outer.kind === "expr") outer.lastSig = BT;
        else if (!outer) rootLastSig = BT;
      }
      i++;
      continue;
    }
    if ((top && top.kind === "expr") || (!top && isJsx)) {
      const lastSigCur = top ? top.lastSig || "" : rootLastSig;
      const reEnd = skipJsRegexLiteral(text, i, lastSigCur, 0, allowJsx);
      if (reEnd !== -1) {
        out.push(text.slice(i, reEnd));
        if (top) top.lastSig = "/";
        else rootLastSig = "/";
        i = reEnd;
        continue;
      }
      if (allowJsx) {
        const je = skipJsxElementInExpr(text, i, text.length, lastSigCur, 0);
        if (je !== -1) {
          out.push(text.slice(i, je));
          if (top) top.lastSig = ">";
          else rootLastSig = ">";
          i = je;
          continue;
        }
      }
    }
    if (top && top.kind === "expr") {
      if (ch === "'") {
        inS = true;
        out.push(ch);
        top.lastSig = "'";
        i++;
        continue;
      }
      if (ch === '"') {
        inD = true;
        out.push(ch);
        top.lastSig = '"';
        i++;
        continue;
      }
      if (allowBackticks && ch === BT) {
        const isCssTpl = !isJsx && endsWithCssTag(text, i);
        modeStack.push({ kind: isCssTpl ? "css-tpl" : "opaque-tpl" });
        top.lastSig = BT;
        out.push(ch);
        i++;
        continue;
      }
      if (ch === "(") {
        top.parenStack.push(isCtrlParenBefore(text.slice(Math.max(0, i - 512), i)));
        top.lastSig = "(";
        out.push(ch);
        i++;
        continue;
      }
      if (ch === ")") {
        top.lastSig = top.parenStack.length > 0 && top.parenStack.pop() ? "control)" : ")";
        out.push(ch);
        i++;
        continue;
      }
      if (ch === "{") {
        top.braceDepth++;
        top.lastSig = "{";
        out.push(ch);
        i++;
        continue;
      }
      if (ch === "}") {
        if (top.braceDepth === 0) modeStack.pop();
        else {
          top.braceDepth--;
          top.lastSig = "}";
        }
        out.push(ch);
        i++;
        continue;
      }
      if (!/\\s/.test(ch)) top.lastSig = ch;
      if (!isJsx) {
        out.push(ch);
        i++;
        continue;
      }
    }

    if (allowBackticks && (!top || top.kind === "css-tpl")) {
      if (top && top.kind === "css-tpl" && ch === BT) {
        modeStack.pop();
        const outer = modeStack.length > 0 ? modeStack[modeStack.length - 1] : null;
        if (outer && outer.kind === "expr") outer.lastSig = BT;
        else if (!outer) rootLastSig = BT;
        out.push(ch);
        i++;
        continue;
      }
      if (ch === "$" && text[i + 1] === "{") {
        out.push("$" + "{");
        modeStack.push({ kind: "expr", braceDepth: 0, lastSig: "{", parenStack: [] });
        i += 2;
        continue;
      }
    }

    let matchLen = 0;
    let matchIsBracketBound = false;
    if (isJsx && (ch === "'" || ch === '"')) {
      let p = i - 1;
      while (p >= 0 && /\\s/.test(text[p])) p--;
      const prevSig = p >= 0 ? text[p] : "";
      if (prevSig === "" || prevSig === "{" || prevSig === "," || prevSig === ";") {
        const m = /^["']--[a-zA-Z0-9_-]+["']\\s*:/.exec(text.slice(i, i + 128));
        if (m) matchLen = m[0].length;
      }
    } else if (isJsx && ch === "[") {
      let p = i - 1;
      while (p >= 0 && /\\s/.test(text[p])) p--;
      const prevSig = p >= 0 ? text[p] : "";
      if (prevSig === "" || prevSig === "{" || prevSig === "," || prevSig === ";") {
        const m = /^\\[\\s*(?:["']--[a-zA-Z0-9_-]+["']|\\x60--[a-zA-Z0-9_-]+\\x60)(?:\\s+(?:as|satisfies)\\s+[^\\]]+)?\\s*\\]\\s*:/.exec(text.slice(i, i + 128));
        if (m) matchLen = m[0].length;
      }
    } else if (!isJsx && ch === "-" && text[i + 1] === "-") {
      const prev = i > 0 ? text[i - 1] : "";
      if (!/[a-zA-Z0-9_.&#:-]/.test(prev)) {
        const m = /^--[a-zA-Z0-9_-]+\\s*:(?!:)/.exec(text.slice(i, i + 128));
        if (m) {
          matchLen = m[0].length;
          let bp = i - 1;
          while (bp >= 0 && (text[bp] === " " || text[bp] === "\\t")) bp--;
          matchIsBracketBound = bp >= 0 && text[bp] === "[";
        }
      }
    }

    if (matchLen > 0) {
      for (let mIdx = i; mIdx < i + matchLen; mIdx++) {
        if (text[mIdx] === "\\n") out.push("\\n");
      }
      let j = i + matchLen;
      let pDepth = 0;
      let bDepth = 0;
      let brDepth = 0;
      let vInS = false;
      let vInD = false;
      let vInT = false;
      let vEsc = false;
      let vRootLastSig = ":";
      const vRootParenStack = [];
      const vTpl = [];
      while (j < text.length) {
        const vc = text[j];
        if (vInS || vInD || vInT) {
          if (!vEsc && (vInS || vInD) && !isJsx && allowBackticks && vTpl.length === 0 && vc === "$" && text[j + 1] === "{") {
            const endE = findBalancedDelimEnd(text, j + 1, "{", "}", allowJsx);
            if (endE !== -1) {
              for (let k = j; k <= endE; k++) {
                if (text[k] === "\\n") out.push("\\n");
              }
              j = endE + 1;
              continue;
            }
          }
          if (!isJsx && vc === "\\\\" && j + 1 < text.length) {
          if (text[j + 1] === "\\n") out.push("\\n");
          j += 2;
          continue;
        }
        if (vc === "\\n") out.push("\\n");
          if (vEsc) vEsc = false;
          else if (vc === "\\\\") vEsc = true;
          else if (vInT && vc === "$" && text[j + 1] === "{") {
            vTpl.push({ braceDepth: 0, fromBacktick: true, lastSig: "{", parenStack: [] });
            vInT = false;
            j += 2;
            continue;
          } else if ((vInS || vInD) && vc === "\\n") {
            vInS = false;
            vInD = false;
          } else if (vInS && vc === "'") {
            vInS = false;
            if (vTpl.length > 0) vTpl[vTpl.length - 1].lastSig = "'";
            else vRootLastSig = "'";
          } else if (vInD && vc === '"') {
            vInD = false;
            if (vTpl.length > 0) vTpl[vTpl.length - 1].lastSig = '"';
            else vRootLastSig = '"';
          } else if (vInT && vc === BT) {
            vInT = false;
            if (vTpl.length > 0) vTpl[vTpl.length - 1].lastSig = BT;
            else vRootLastSig = BT;
          }
          j++;
          continue;
        }
        if (vTpl.length > 0) {
          const vf = vTpl[vTpl.length - 1];
          const reVEnd = skipJsRegexLiteral(text, j, vf.lastSig, 0, allowJsx);
          if (reVEnd !== -1) {
            for (let rk = j; rk < reVEnd; rk++) {
              if (text[rk] === "\\n") out.push("\\n");
            }
            vf.lastSig = "/";
            j = reVEnd;
            continue;
          }
          if (allowJsx) {
            const jeV = skipJsxElementInExpr(text, j, text.length, vf.lastSig, 0);
            if (jeV !== -1) {
              for (let rk = j; rk < jeV; rk++) {
                if (text[rk] === "\\n") out.push("\\n");
              }
              vf.lastSig = ">";
              j = jeV;
              continue;
            }
          }
          if (!isJsx && vc === "\\\\" && j + 1 < text.length) {
          if (text[j + 1] === "\\n") out.push("\\n");
          j += 2;
          continue;
        }
        if (vc === "\\n") out.push("\\n");
          if (vc === "'") {
            vInS = true;
            vf.lastSig = "'";
            j++;
            continue;
          }
          if (vc === '"') {
            vInD = true;
            vf.lastSig = '"';
            j++;
            continue;
          }
          if (allowBackticks && vc === BT) {
            vInT = true;
            vf.lastSig = BT;
            j++;
            continue;
          }
          if (vc === "(") {
            vf.parenStack.push(isCtrlParenBefore(text.slice(Math.max(0, j - 512), j)));
            vf.lastSig = "(";
            j++;
            continue;
          }
          if (vc === ")") {
            vf.lastSig = vf.parenStack.length > 0 && vf.parenStack.pop() ? "control)" : ")";
            j++;
            continue;
          }
          if (vc === "{") {
            vf.braceDepth++;
            vf.lastSig = "{";
            j++;
            continue;
          }
          if (vc === "}") {
            if (vf.braceDepth === 0) {
              const frame = vTpl.pop();
              vInT = frame.fromBacktick;
              if (vTpl.length > 0) vTpl[vTpl.length - 1].lastSig = frame.fromBacktick ? BT : "}";
              else vRootLastSig = frame.fromBacktick ? BT : "}";
              j++;
              continue;
            }
            vf.braceDepth--;
            vf.lastSig = "}";
            j++;
            continue;
          }
          if (!/\\s/.test(vc)) vf.lastSig = vc;
          j++;
          continue;
        }
        if (isJsx) {
          const reTopEnd = skipJsRegexLiteral(text, j, vRootLastSig, 0, allowJsx);
          if (reTopEnd !== -1) {
            for (let rk = j; rk < reTopEnd; rk++) {
              if (text[rk] === "\\n") out.push("\\n");
            }
            vRootLastSig = "/";
            j = reTopEnd;
            continue;
          }
          if (allowJsx) {
            const jeTop = skipJsxElementInExpr(text, j, text.length, vRootLastSig, 0);
            if (jeTop !== -1) {
              for (let rk = j; rk < jeTop; rk++) {
                if (text[rk] === "\\n") out.push("\\n");
              }
              vRootLastSig = ">";
              j = jeTop;
              continue;
            }
          }
        }
        if (!isJsx && allowBackticks && vc === "$" && text[j + 1] === "{") {
          vTpl.push({ braceDepth: 0, fromBacktick: false, lastSig: "{", parenStack: [] });
          j += 2;
          continue;
        }
        if (!isJsx && top && top.kind === "css-tpl" && vc === BT) {
          break;
        }
        if (!isJsx && vc === "\\\\" && j + 1 < text.length) {
          const advEnd = allowBackticks ? advanceTemplateEscapeOutsideQuote(text, j, text.length) : j + 2;
          for (let k = j; k < advEnd; k++) if (text[k] === "\\n") out.push("\\n");
          j = advEnd;
          continue;
        }
        if (vc === "\\n") out.push("\\n");
        if (
          (vc === "u" || vc === "U") &&
          (j === 0 || !/[A-Za-z0-9_$-]/.test(text[j - 1])) &&
          /^url\\s*\\(/i.test(text.slice(j, j + 16))
        ) {
          const openP = text.indexOf("(", j + 3);
          const uj = findCssUrlParenClose(text, openP, urlCache, allowBackticks && isJsx);
          if (uj !== -1) {
            for (let uk = j + 1; uk < uj; uk++) if (text[uk] === "\\n") out.push("\\n");
            vRootLastSig = ")";
            j = uj;
            continue;
          }
        }
        if (vc === "'") {
          vInS = true;
          vRootLastSig = "'";
        } else if (vc === '"') {
          vInD = true;
          vRootLastSig = '"';
        } else if (allowBackticks && isJsx && vc === BT) {
          vInT = true;
          vRootLastSig = BT;
        } else if (vc === "(") {
          vRootParenStack.push(isCtrlParenBefore(text.slice(Math.max(0, j - 512), j)));
          vRootLastSig = "(";
          pDepth++;
        } else if (vc === ")") {
          if (pDepth === 0 && bDepth === 0 && brDepth === 0) break;
          vRootLastSig = vRootParenStack.length > 0 && vRootParenStack.pop() ? "control)" : ")";
          pDepth = Math.max(0, pDepth - 1);
        } else if (vc === "[") {
          brDepth++;
          vRootLastSig = "[";
        } else if (vc === "]") {
          if (matchIsBracketBound && brDepth === 0 && pDepth === 0 && bDepth === 0) break;
          brDepth = Math.max(0, brDepth - 1);
          vRootLastSig = "]";
        } else if (vc === "{") {
          bDepth++;
          vRootLastSig = "{";
        } else if (vc === "}") {
          if (pDepth === 0 && bDepth === 0 && brDepth === 0) break;
          bDepth = Math.max(0, bDepth - 1);
          vRootLastSig = "}";
        } else if (pDepth === 0 && bDepth === 0 && brDepth === 0) {
          if (vc === ";" || (isJsx && vc === ",")) {
            vRootLastSig = vc;
            j++;
            break;
          }
          if (!/\\s/.test(vc)) vRootLastSig = vc;
        } else if (!/\\s/.test(vc)) {
          vRootLastSig = vc;
        }
        j++;
      }
      if (!top) rootLastSig = j > i ? text[j - 1] : ";";
      i = j;
      continue;
    }

    if (!isJsx && (!top || top.kind === "css-tpl") && ch === "\\\\" && i + 1 < text.length) {
      const advEnd = allowBackticks ? advanceTemplateEscapeOutsideQuote(text, i, text.length) : i + 2;
      for (let k = i; k < advEnd; k++) out.push(text[k]);
      i = advEnd;
      continue;
    }
    if (ch === "'") inS = true;
    else if (ch === '"') inD = true;
    else if (allowBackticks && ch === BT) modeStack.push({ kind: "opaque-tpl" });
    else if (!top && isJsx) {
      if (ch === "(") {
        rootParenStack.push(isCtrlParenBefore(text.slice(Math.max(0, i - 512), i)));
        rootLastSig = "(";
      } else if (ch === ")") {
        rootLastSig = rootParenStack.length > 0 && rootParenStack.pop() ? "control)" : ")";
      } else if (!/\\s/.test(ch)) {
        rootLastSig = ch;
      }
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

function maskRange(chars, start, end) {
  for (let i = start; i < end; i++) {
    if (chars[i] !== "\\n") chars[i] = " ";
  }
}

function findMaskCssUrlParenClose(str, openP, allowBackticks, allowJsx, cache) {
  if (cache && cache.map && openP >= cache.from) return cache.map.get(openP) ?? -1;
  const BT = String.fromCharCode(96);
  let j = openP + 1;
  let depth = 1;
  let uq = null;
  while (j < str.length && depth > 0) {
    const c = str[j];
    if (uq) {
      if (c === "\\\\" && j + 1 < str.length) { j += 2; continue; }
      if (uq === BT && c === "$" && str[j + 1] === "{") {
        const endE = findBalancedDelimEnd(str, j + 1, "{", "}", allowJsx);
        if (endE !== -1) { j = endE + 1; continue; }
      }
      if (c === uq || (uq !== BT && c === "\\n")) uq = null;
      j++;
      continue;
    }
    if (c === "\\\\" && j + 1 < str.length) { j += 2; continue; }
    if (c === "$" && str[j + 1] === "{") {
      const endE = findBalancedDelimEnd(str, j + 1, "{", "}", allowJsx);
      if (endE !== -1) { j = endE + 1; continue; }
    }
    if (c === '"' || c === "'" || (allowBackticks && c === BT)) { uq = c; j++; continue; }
    if (c === "(") depth++;
    else if (c === ")") depth--;
    j++;
  }
  if (depth === 0) return j;
  if (cache) {
    const map = new Map();
    const stack = [openP];
    let q = null;
    let k = openP + 1;
    while (k < str.length) {
      const c = str[k];
      if (q) {
        if (c === "\\\\" && k + 1 < str.length) { k += 2; continue; }
        if (q === BT && c === "$" && str[k + 1] === "{") {
          const endE = findBalancedDelimEnd(str, k + 1, "{", "}", allowJsx);
          if (endE !== -1) { k = endE + 1; continue; }
        }
        if (c === q || (q !== BT && c === "\\n")) q = null;
        k++;
        continue;
      }
      if (c === "\\\\" && k + 1 < str.length) { k += 2; continue; }
      if (c === "$" && str[k + 1] === "{") {
        const endE = findBalancedDelimEnd(str, k + 1, "{", "}", allowJsx);
        if (endE !== -1) { k = endE + 1; continue; }
      }
      if (c === '"' || c === "'" || (allowBackticks && c === BT)) { q = c; k++; continue; }
      if (c === "(") stack.push(k);
      else if (c === ")" && stack.length > 0) map.set(stack.pop(), k + 1);
      k++;
    }
    cache.from = openP;
    cache.map = map;
  }
  return -1;
}

function maskCssUrls(src, allowBackticks = false, allowJsx = false) {
  const BT = String.fromCharCode(96);
  const s = String(src || "");
  const out = [];
  const outerUrlCache = { from: Infinity, map: null };
  let i = 0;
  let brDepth = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "\\n") {
      brDepth = 0;
      out.push(ch);
      i++;
      continue;
    }
    if (ch === "\\\\" && i + 1 < s.length) {
      out.push(ch, s[i + 1]);
      i += 2;
      continue;
    }
    if (ch === "[") {
      brDepth++;
      out.push(ch);
      i++;
      continue;
    }
    if (ch === "]") {
      brDepth = Math.max(0, brDepth - 1);
      out.push(ch);
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (ch === "'" && i > 0 && /[A-Za-z0-9]/.test(s[i - 1]) && /[A-Za-z]/.test(s[i + 1] || "")) {
        out.push(ch);
        i++;
        continue;
      }
      const q = ch;
      let k = i + 1;
      while (k < s.length) {
        if (s[k] === "\\\\" && k + 1 < s.length) { k += 2; continue; }
        if (s[k] === q) { k++; break; }
        if (s[k] === "\\n") break;
        k++;
      }
      const lit = s.slice(i, k);
      if (lit.length < 2 || lit[lit.length - 1] !== q) {
        out.push(ch);
        i++;
        continue;
      }
      if (/url\\(/i.test(lit)) {
        const inner = lit.slice(1, -1);
        const maskedInner = [];
        const innerUrlCache = { from: Infinity, map: null };
        let ui = 0;
        let innerBr = 0;
        while (ui < inner.length) {
          if ((inner[ui] === "u" || inner[ui] === "U") && (ui === 0 || !/[A-Za-z0-9_$-]/.test(inner[ui - 1])) && /^url\\(/i.test(inner.slice(ui, ui + 4))) {
            const uj = findMaskCssUrlParenClose(inner, ui + 3, allowBackticks, allowJsx, innerUrlCache);
            if (uj !== -1) {
              const seg = inner.slice(ui, uj);
              maskedInner.push(seg.replace(/[^\\n]/g, innerBr > 0 ? "_" : " "));
              ui = uj;
              continue;
            }
          }
          if (inner[ui] === "[") innerBr++;
          else if (inner[ui] === "]") innerBr = Math.max(0, innerBr - 1);
          maskedInner.push(inner[ui]);
          ui++;
        }
        out.push(q + maskedInner.join("") + q);
      } else {
        out.push(lit);
      }
      i = k;
      continue;
    }
    if ((ch === "u" || ch === "U") && (i === 0 || !/[A-Za-z0-9_$-]/.test(s[i - 1])) && /^url\\s*\\(/i.test(s.slice(i, i + 16))) {
      const openP = s.indexOf("(", i + 3);
      const j = findMaskCssUrlParenClose(s, openP, allowBackticks, allowJsx, outerUrlCache);
      if (j !== -1) {
        const seg = s.slice(i, j);
        out.push(seg.replace(/[^\\n]/g, brDepth > 0 ? "_" : " "));
        i = j;
        continue;
      }
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

function maskCssNonColorHashes(cssSrc, allowBackticks = false, allowJsx = false) {
  const BT = String.fromCharCode(96);
  const noUrls = maskCssUrls(cssSrc, allowBackticks, allowJsx);
  const chars = noUrls.split("");
  let headerStart = 0;
  let quote = null;
  let parenDepth = 0;
  let interpDepth = 0;
  let interpStart = -1;
  const tplStack = [];
  const isInterp = new Uint8Array(noUrls.length);
  const interpNext = new Int32Array(noUrls.length);
  const markInterpSpan = (s0, e0) => {
    let p = s0;
    while (p <= e0) {
      const jmp = interpNext[p];
      if (jmp > 0) {
        if (e0 + 1 > jmp) interpNext[p] = e0 + 1;
        p = jmp;
        continue;
      }
      isInterp[p] = 1;
      interpNext[p] = e0 + 1;
      p++;
    }
  };
  const topTpl = () => (tplStack.length > 0 ? tplStack[tplStack.length - 1] : null);
  const maskHeader = (hdrStart, idx) => {
    const hdrTrim = noUrls.slice(hdrStart, idx).trimStart();
    if (/^@(?:mixin|function|include|each|if|else\\s+if|while|for|container)\\b/i.test(hdrTrim)) return;
    if (/^@supports\\b/i.test(hdrTrim)) {
      for (let k = hdrStart; k < idx; k++) {
        if (chars[k] !== "\\n" && !isInterp[k]) chars[k] = " ";
      }
      return;
    }
    let outsideHash = false;
    for (let k = hdrStart; k < idx; k++) {
      if (chars[k] === "#" && !isInterp[k]) {
        outsideHash = true;
        break;
      }
    }
    if (!outsideHash) return;
    for (let k = hdrStart; k < idx; k++) {
      if (chars[k] !== "\\n" && !isInterp[k]) chars[k] = " ";
    }
  };
  for (let i = 0; i < noUrls.length; i++) {
    const ch = noUrls[i];
    const top = topTpl();
    if (top && top.kind === "opaque-tpl") {
      if (ch === "\\\\" && i + 1 < noUrls.length) {
        i++;
        continue;
      }
      if (ch === "$" && noUrls[i + 1] === "{") {
        tplStack.push({ kind: "expr", braceDepth: 0, start: i, savedHeaderStart: headerStart, lastSig: "{", parenStack: [] });
        i++;
        continue;
      }
      if (ch === BT) tplStack.pop();
      continue;
    }
    if (quote) {
      if (allowBackticks && (!top || top.kind === "css-tpl") && ch === "\\\\") {
        const escRes = advanceTemplateEscapeInsideQuote(noUrls, i, noUrls.length, quote);
        if (escRes.nextIdx > i) {
          i = escRes.nextIdx - 1;
          continue;
        }
      }
      if (ch === "\\\\" && i + 1 < noUrls.length) {
        i++;
        continue;
      }
      if (allowBackticks && ch === "$" && noUrls[i + 1] === "{") {
        const endE = findBalancedDelimEnd(noUrls, i + 1, "{", "}", allowJsx);
        if (endE !== -1) {
          i = endE;
          continue;
        }
      }
      if (ch === quote || ch === "\\n") {
        if (top && top.kind === "expr") top.lastSig = ch;
        quote = null;
      }
      continue;
    }
    if ((!top || top.kind === "css-tpl") && ch === "\\\\" && i + 1 < noUrls.length) {
      i = (allowBackticks ? advanceTemplateEscapeOutsideQuote(noUrls, i, noUrls.length) : i + 2) - 1;
      continue;
    }
    if (allowBackticks && top && top.kind === "expr") {
      const reEnd = skipJsRegexLiteral(noUrls, i, top.lastSig || "", top.start + 2, allowJsx);
      if (reEnd !== -1) {
        top.lastSig = "/";
        i = reEnd - 1;
        continue;
      }
      if (allowJsx) {
        const je = skipJsxElementInExpr(noUrls, i, noUrls.length, top.lastSig || "", top.start + 2);
        if (je !== -1) {
          top.lastSig = ">";
          i = je - 1;
          continue;
        }
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        top.lastSig = ch;
        continue;
      }
      if (ch === BT) {
        if (endsWithCssTag(noUrls, i)) {
          tplStack.push({ kind: "css-tpl", savedHeaderStart: headerStart });
          headerStart = i + 1;
        } else {
          tplStack.push({ kind: "opaque-tpl" });
        }
        top.lastSig = BT;
        continue;
      }
      if (ch === "(") {
        top.parenStack.push(isCtrlParenBefore(noUrls.slice(Math.max(0, i - 512), i)));
        top.lastSig = "(";
        continue;
      }
      if (ch === ")") {
        top.lastSig = top.parenStack.length > 0 && top.parenStack.pop() ? "control)" : ")";
        continue;
      }
      if (ch === "{") {
        top.braceDepth++;
        top.lastSig = "{";
        continue;
      }
      if (ch === "}") {
        if (top.braceDepth === 0) {
          tplStack.pop();
          markInterpSpan(top.start, i);
          headerStart = top.savedHeaderStart;
          const pTop = topTpl();
          if (pTop && pTop.kind === "expr") pTop.lastSig = "}";
        } else {
          top.braceDepth--;
          top.lastSig = "}";
        }
        continue;
      }
      if (!/\\s/.test(ch)) top.lastSig = ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (allowBackticks && ch === "$" && noUrls[i + 1] === "{") {
      tplStack.push({ kind: "expr", braceDepth: 0, start: i, savedHeaderStart: headerStart, lastSig: "{", parenStack: [] });
      i++;
      continue;
    }
    if (allowBackticks && ch === BT) {
      if (top && top.kind === "css-tpl") {
        headerStart = top.savedHeaderStart;
        tplStack.pop();
      } else {
        tplStack.push({ kind: "opaque-tpl" });
      }
      continue;
    }
    if (ch === "{") {
      if (interpDepth > 0 || (i > 0 && (noUrls[i - 1] === "#" || noUrls[i - 1] === "$"))) {
        if (interpDepth === 0) interpStart = i;
        interpDepth++;
      } else {
        maskHeader(headerStart, i);
        headerStart = i + 1;
        parenDepth = 0;
      }
    } else if (interpDepth === 0 && ch === "(") {
      parenDepth++;
    } else if (interpDepth === 0 && ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === ";" && interpDepth === 0 && parenDepth === 0) {
      const stmtTrim = noUrls.slice(headerStart, i).trimStart();
      if (/^@(?:import|charset|namespace)\\b/i.test(stmtTrim)) {
        for (let k = headerStart; k < i; k++) {
          if (chars[k] !== "\\n" && !isInterp[k]) chars[k] = " ";
        }
      }
      headerStart = i + 1;
    } else if (ch === "}") {
      if (interpDepth > 0) {
        interpDepth--;
        if (interpDepth === 0 && interpStart !== -1) {
          markInterpSpan(interpStart, i);
          interpStart = -1;
        }
      } else {
        headerStart = i + 1;
        parenDepth = 0;
      }
    }
  }
  return chars.join("");
}

const GUARDRAIL_DELIM_CACHE = new Map();
function findBalancedDelimEnd(str, openIdx, openCh, closeCh, allowJsx = false, endLimit = str.length, jsxDepth = 0) {
  const limit = typeof endLimit === "number" && endLimit >= 0 && endLimit < str.length ? endLimit : str.length;
  const hasCustomLimit = limit < str.length;
  const canUseCache = typeof str === "string" && str.length >= 256 && openCh !== closeCh;
  const canWriteCache = canUseCache && (!hasCustomLimit || limit - openIdx >= 64);
  let modeMap = null;
  if (canUseCache) {
    const modeKey = openCh + closeCh + (allowJsx ? 1 : 0);
    let srcEntry = GUARDRAIL_DELIM_CACHE.get(str);
    if (srcEntry) {
      GUARDRAIL_DELIM_CACHE.delete(str);
      GUARDRAIL_DELIM_CACHE.set(str, srcEntry);
      const cachedMap = srcEntry.get(modeKey) || null;
      if (cachedMap) {
        const hit = cachedMap.get(openIdx);
        if (hit !== undefined) return hit !== -1 && hit < limit ? hit : -1;
      }
      if (canWriteCache) modeMap = cachedMap;
    }
    if (canWriteCache && !modeMap) {
      if (!srcEntry) {
        srcEntry = new Map();
        if (GUARDRAIL_DELIM_CACHE.size >= 8) {
          GUARDRAIL_DELIM_CACHE.delete(GUARDRAIL_DELIM_CACHE.keys().next().value);
        }
        GUARDRAIL_DELIM_CACHE.set(str, srcEntry);
      }
      modeMap = new Map();
      srcEntry.set(modeKey, modeMap);
    }
  }
  const scanLimit = modeMap ? str.length : limit;
  const BT = String.fromCharCode(96);
  let depth = 0;
  let inS = false;
  let inD = false;
  let inT = false;
  let esc = false;
  let lastSig = "";
  let curQuoteStart = -1;
  let curQuoteKind = 0;
  let failMask = !allowJsx && modeMap ? modeMap._failMask || null : null;
  const parenStack = [];
  const jsxCtxStack = [];
  const jsxTagPositions = new Map();
  const nonJsxIndices = [];
  const topJsxCtx = () => (jsxCtxStack.length > 0 ? jsxCtxStack[jsxCtxStack.length - 1] : null);
  const openStack = modeMap ? [] : null;
  const skippedExprSpans = modeMap && allowJsx && (openCh === "(" || openCh === "[") ? [] : null;
  const discardUnclosedJsxOpenStack = () => {
    if (!openStack) return;
    while (openStack.length > 0 && openStack[openStack.length - 1].ctxLen > jsxCtxStack.length) {
      const o = openStack.pop();
      if (modeMap && str[o.pos] === openCh) modeMap.set(o.pos, -1);
    }
  };
  const pushJsxCtx = (tag) => {
    let arr = jsxTagPositions.get(tag);
    if (!arr) {
      arr = [];
      jsxTagPositions.set(tag, arr);
    }
    arr.push(jsxCtxStack.length);
    jsxCtxStack.push({ kind: "jsx", tag, innerOpenCount: 0 });
  };
  const pushNonJsxCtx = (entry) => {
    nonJsxIndices.push(jsxCtxStack.length);
    entry.innerOpenCount = 0;
    jsxCtxStack.push(entry);
  };
  const popNonJsxCtx = () => {
    nonJsxIndices.pop();
    const rem = jsxCtxStack.pop();
    if (rem && rem.innerOpenCount) depth -= rem.innerOpenCount;
    discardUnclosedJsxOpenStack();
  };
  const closeJsxCtxTag = (tag) => {
    const barrier = nonJsxIndices.length > 0 ? nonJsxIndices[nonJsxIndices.length - 1] : -1;
    const arr = jsxTagPositions.get(tag);
    if (arr && arr.length > 0 && arr[arr.length - 1] > barrier) {
      const si = arr[arr.length - 1];
      let poppedOpens = 0;
      while (jsxCtxStack.length > si) {
        const rem = jsxCtxStack.pop();
        jsxTagPositions.get(rem.tag).pop();
        poppedOpens += rem.innerOpenCount || 0;
      }
      if (poppedOpens > 0) depth -= poppedOpens;
      discardUnclosedJsxOpenStack();
    }
  };
  const failAll = () => {
    if (modeMap && openStack) {
      for (const o of openStack) modeMap.set(o.pos, -1);
    }
    if (!allowJsx && modeMap && scanLimit === str.length && curQuoteStart !== -1 && (inS || inD || inT) && depth === 1) {
      if (!failMask) {
        failMask = new Uint8Array(str.length);
        modeMap._failMask = failMask;
      }
      const qChar = curQuoteKind === 1 ? "'" : curQuoteKind === 2 ? '"' : BT;
      let qk = curQuoteStart + 1;
      while (qk < scanLimit) {
        if (failMask[qk] & curQuoteKind) break;
        failMask[qk] |= curQuoteKind;
        const qc = str[qk];
        if (qc === "\\\\" && qk + 1 < scanLimit) {
          qk += 2;
          continue;
        }
        if (curQuoteKind === 4 && qc === "$" && str[qk + 1] === "{") break;
        if (qc === qChar || (curQuoteKind !== 4 && qc === "\\n")) break;
        qk++;
      }
    }
    if (modeMap && skippedExprSpans && skippedExprSpans.length > 0) {
      const lastClose = str.lastIndexOf(closeCh, scanLimit - 1);
      for (const [es, ee] of skippedExprSpans) {
        if (ee <= lastClose + 1) continue;
        let k = Math.max(es, lastClose + 1);
        while (k < ee) {
          const idx = str.indexOf(openCh, k);
          if (idx === -1 || idx >= ee) break;
          modeMap.set(idx, -1);
          k = idx + 1;
        }
      }
    }
    return -1;
  };
  for (let i = openIdx; i < scanLimit; i++) {
    const ch = str[i];
    const next = i + 1 < scanLimit ? str[i + 1] : "";
    if (allowJsx && !inS && !inD && !inT && topJsxCtx()?.kind === "jsx") {
      if (ch === "<") {
        if (str.startsWith("<!--", i)) {
          const ce = findHtmlCommentClose(str, i);
          if (ce === -1 || ce > scanLimit) return failAll();
          i = ce - 1;
          continue;
        }
        if (i + 1 < scanLimit && str.startsWith("<>", i)) {
          pushJsxCtx("");
          i++;
          lastSig = ">";
          continue;
        }
        if (i + 2 < scanLimit && str.startsWith("</>", i)) {
          closeJsxCtxTag("");
          i += 2;
          lastSig = ">";
          continue;
        }
        const cm = /^<\\/([A-Za-z][A-Za-z0-9_.:-]*)\\s*>/.exec(str.slice(i, Math.min(scanLimit, i + 64)));
        if (cm) {
          closeJsxCtxTag(cm[1].toLowerCase());
          i += cm[0].length - 1;
          lastSig = ">";
          continue;
        }
        const openTag = parseJsxOpenTagAt(str, i, jsxDepth + 1, scanLimit);
        if (openTag && openTag.end <= scanLimit) {
          if (skippedExprSpans && openTag.exprSpans.length > 0) {
            for (const es of openTag.exprSpans) skippedExprSpans.push(es);
          }
          const isVoidHtml = /^[a-z]/.test(str[i + 1] || "") && GUARDRAIL_VOID_HTML_TAGS.has(openTag.tag.toLowerCase());
          if (!openTag.selfClosing && !isVoidHtml) {
            pushJsxCtx(openTag.tag);
          }
          i = openTag.end - 1;
          lastSig = ">";
          continue;
        }
      } else if (ch === "{") {
        if (openCh === "{" && openStack) openStack.push({ pos: i, ctxLen: jsxCtxStack.length });
        pushNonJsxCtx({ kind: "expr", braceDepth: 1 });
        lastSig = "{";
      }
      continue;
    }
    if (inS || inD || inT) {
      if (esc) esc = false;
      else {
        if (failMask && depth === 1 && (failMask[i] & (inS ? 1 : inD ? 2 : 4))) return failAll();
        if (ch === "\\\\") esc = true;
        else if (inT && ch === "$" && next === "{") {
          pushNonJsxCtx({ kind: "tpl_expr", braceDepth: 0 });
          if (openCh === "{" && openStack) {
            openStack.push({ pos: i + 1, ctxLen: jsxCtxStack.length - 1 });
          }
          inT = false;
          curQuoteStart = -1;
          curQuoteKind = 0;
          lastSig = "{";
          i++;
        } else if ((inS || inD) && ch === "\\n") {
          inS = false;
          inD = false;
          curQuoteStart = -1;
          curQuoteKind = 0;
        } else if (inS && ch === "'") {
          inS = false;
          curQuoteStart = -1;
          curQuoteKind = 0;
          lastSig = "'";
        } else if (inD && ch === '"') {
          inD = false;
          curQuoteStart = -1;
          curQuoteKind = 0;
          lastSig = '"';
        } else if (inT && ch === BT) {
          inT = false;
          curQuoteStart = -1;
          curQuoteKind = 0;
          lastSig = BT;
        }
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      if (!allowJsx && modeMap && modeMap._noBlockCmtFrom !== undefined && i + 2 >= modeMap._noBlockCmtFrom) return failAll();
      const endC = str.indexOf("*/", i + 2);
      if (endC === -1 || endC + 1 >= scanLimit) {
        if (!allowJsx && modeMap && endC === -1 && scanLimit === str.length) {
          modeMap._noBlockCmtFrom = Math.min(modeMap._noBlockCmtFrom ?? Infinity, i + 2);
        }
        return failAll();
      }
      i = endC + 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      if (!allowJsx && modeMap && modeMap._noLineCmtFrom !== undefined && i + 2 >= modeMap._noLineCmtFrom) return failAll();
      const endL = str.indexOf("\\n", i + 2);
      if (endL === -1 || endL >= scanLimit) {
        if (!allowJsx && modeMap && endL === -1 && scanLimit === str.length) {
          modeMap._noLineCmtFrom = Math.min(modeMap._noLineCmtFrom ?? Infinity, i + 2);
        }
        return failAll();
      }
      i = endL;
      continue;
    }
    const reEnd = skipJsRegexLiteral(str, i, lastSig, openIdx, allowJsx);
    if (reEnd !== -1 && reEnd <= scanLimit) {
      lastSig = "/";
      i = reEnd - 1;
      continue;
    }
    if (allowJsx && ch === "<" && str.startsWith("<!--", i) && isJsxStartAllowedAt(str, i, lastSig, openIdx)) {
      const ce = findHtmlCommentClose(str, i);
      if (ce === -1 || ce > scanLimit) return failAll();
      i = ce - 1;
      continue;
    }
    if (allowJsx && ch === "<" && next !== "/") {
      if (isJsxStartAllowedAt(str, i, lastSig, openIdx)) {
        if (i + 1 < scanLimit && str.startsWith("<>", i)) {
          pushJsxCtx("");
          i++;
          lastSig = ">";
          continue;
        }
        const openTag = parseJsxOpenTagAt(str, i, jsxDepth + 1, scanLimit);
        if (openTag && openTag.end <= scanLimit) {
          if (skippedExprSpans && openTag.exprSpans.length > 0) {
            for (const es of openTag.exprSpans) skippedExprSpans.push(es);
          }
          const isVoidHtml = /^[a-z]/.test(str[i + 1] || "") && GUARDRAIL_VOID_HTML_TAGS.has(openTag.tag.toLowerCase());
          if (!openTag.selfClosing && !isVoidHtml) {
            pushJsxCtx(openTag.tag);
          }
          i = openTag.end - 1;
          lastSig = ">";
          continue;
        }
      }
    }
    if (ch === "(") {
      parenStack.push(isCtrlParenBefore(str.slice(Math.max(openIdx, i - 512), i)));
      lastSig = "(";
      if (openCh === "(") {
        depth++;
        if (jsxCtxStack.length > 0) topJsxCtx().innerOpenCount++;
        if (openStack) openStack.push({ pos: i, ctxLen: jsxCtxStack.length });
      }
      continue;
    }
    if (ch === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      if (closeCh === ")") {
        if (jsxCtxStack.length === 0 || topJsxCtx().innerOpenCount > 0) {
          depth--;
          if (jsxCtxStack.length > 0) topJsxCtx().innerOpenCount--;
          if (openStack && openStack.length > 0) {
            const o = openStack.pop();
            modeMap.set(o.pos, i);
          }
          if (depth === 0) return i < limit ? i : -1;
        }
      }
      continue;
    }
    if (ch === "'") {
      inS = true;
      if (depth === 1) { curQuoteStart = i; curQuoteKind = 1; }
      continue;
    }
    if (ch === '"') {
      inD = true;
      if (depth === 1) { curQuoteStart = i; curQuoteKind = 2; }
      continue;
    }
    if (ch === BT) {
      inT = true;
      if (depth === 1) { curQuoteStart = i; curQuoteKind = 4; }
      continue;
    }
    const curCtx = topJsxCtx();
    if (curCtx && (curCtx.kind === "tpl_expr" || curCtx.kind === "expr")) {
      if (ch === "{") {
        curCtx.braceDepth++;
        if (openCh === "{" && openStack) {
          openStack.push({ pos: i, ctxLen: jsxCtxStack.length });
        }
        lastSig = "{";
        continue;
      }
      if (ch === "}") {
        if (curCtx.kind === "tpl_expr" && curCtx.braceDepth === 0) {
          popNonJsxCtx();
          discardUnclosedJsxOpenStack();
          if (
            openCh === "{" &&
            openStack &&
            openStack.length > 0 &&
            openStack[openStack.length - 1].ctxLen === jsxCtxStack.length
          ) {
            const o = openStack.pop();
            modeMap.set(o.pos, i);
          }
          inT = true;
          if (depth === 1) { curQuoteStart = i; curQuoteKind = 4; }
          lastSig = BT;
          continue;
        }
        curCtx.braceDepth--;
        if (curCtx.kind === "expr" && curCtx.braceDepth === 0) {
          popNonJsxCtx();
          discardUnclosedJsxOpenStack();
        }
        if (
          openCh === "{" &&
          openStack &&
          openStack.length > 0 &&
          openStack[openStack.length - 1].ctxLen === jsxCtxStack.length
        ) {
          const o = openStack.pop();
          modeMap.set(o.pos, i);
        }
        lastSig = "}";
        continue;
      }
    }
    if (ch === openCh) {
      if (!allowJsx && openCh !== "(" && modeMap && modeMap.get(i) === -1) return failAll();
      depth++;
      if (jsxCtxStack.length > 0) topJsxCtx().innerOpenCount++;
      if (openStack) openStack.push({ pos: i, ctxLen: jsxCtxStack.length });
    } else if (ch === closeCh) {
      if (jsxCtxStack.length === 0 || topJsxCtx().innerOpenCount > 0) {
        depth--;
        if (jsxCtxStack.length > 0) topJsxCtx().innerOpenCount--;
        if (openStack && openStack.length > 0) {
          const o = openStack.pop();
          modeMap.set(o.pos, i);
        }
        if (depth === 0) return i < limit ? i : -1;
      }
    }
    if (!/\\s/.test(ch)) lastSig = ch === ">" && i > openIdx && str[i - 1] === "=" ? "=>" : ch;
  }
  return failAll();
}

function findBalancedBraceEnd(str, openBraceIdx, allowJsx = false, endLimit = str.length) {
  return findBalancedDelimEnd(str, openBraceIdx, "{", "}", allowJsx, endLimit);
}

function skipOptionalTsGeneric(str, idx) {
  const BT = String.fromCharCode(96);
  let i = idx;
  while (i < str.length && /\\s/.test(str[i])) i++;
  if (str[i] !== "<") return i;
  let angle = 1;
  let quote = null;
  let gParen = 0;
  let gBrack = 0;
  let gBrace = 0;
  const limit = Math.min(str.length, i + 2000);
  i++;
  while (i < limit && angle > 0) {
    const ch = str[i];
    if (quote) {
      if (ch === "\\\\" && i + 1 < limit) {
        i += i + 2 < limit && str[i + 1] === "\\r" && str[i + 2] === "\\n" ? 3 : 2;
        continue;
      }
      if (ch === quote || (quote !== BT && ch === "\\n")) quote = null;
      i++;
      continue;
    }
    if (ch === "/" && str[i + 1] === "*") {
      const ce = str.indexOf("*/", i + 2);
      if (ce === -1 || ce + 2 > limit) return -1;
      i = ce + 2;
      continue;
    }
    if (ch === "/" && str[i + 1] === "/") {
      const nl = str.indexOf("\\n", i + 2);
      if (nl === -1 || nl >= limit) return -1;
      i = nl + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === BT) quote = ch;
    else if (ch === "(") gParen++;
    else if (ch === ")") gParen = Math.max(0, gParen - 1);
    else if (ch === "[") gBrack++;
    else if (ch === "]") gBrack = Math.max(0, gBrack - 1);
    else if (ch === "{") gBrace++;
    else if (ch === "}") gBrace = Math.max(0, gBrace - 1);
    else if (gParen === 0 && gBrack === 0 && gBrace === 0) {
      if (ch === "<") angle++;
      else if (ch === ">" && str[i - 1] !== "=") angle--;
      else if (ch === ";") return -1;
    }
    i++;
  }
  if (angle !== 0) return -1;
  while (i < str.length && /\\s/.test(str[i])) i++;
  return i;
}

function findTemplateLiteralEnd(str, openBtIdx, allowJsx = false, endLimit = str.length) {
  const BT = String.fromCharCode(96);
  const limit = typeof endLimit === "number" && endLimit >= 0 && endLimit < str.length ? endLimit : str.length;
  let i = openBtIdx + 1;
  while (i < limit) {
    const ch = str[i];
    if (ch === "\\\\" && i + 1 < limit) {
      i += 2;
      continue;
    }
    if (ch === "$" && i + 1 < limit && str[i + 1] === "{") {
      const exprEnd = findBalancedBraceEnd(str, i + 1, allowJsx, limit);
      if (exprEnd !== -1 && exprEnd < limit) {
        i = exprEnd + 1;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === BT) return i;
    i++;
  }
  return -1;
}

function findBalancedParenEnd(str, openParenIdx, allowJsx = false, endLimit = str.length) {
  return findBalancedDelimEnd(str, openParenIdx, "(", ")", allowJsx, endLimit);
}

function isNonCallHelperDecl(src, matchIndex, openParen, closeParen) {
  const BT = String.fromCharCode(96);
  const s = String(src || "");
  const pre = s.slice(Math.max(0, matchIndex - 48), matchIndex);
  if (/\\bfunction\\s*\\*?\\s*$/.test(pre)) return true;
  if (/(?:^|[{;,\\n])[ \\t]*\\*\\s*$/.test(pre)) return true;
  if (/(?:^|[^\\w$.])(?:async|static|public|private|protected|readonly|abstract|override|get|set)\\s*\\*?\\s*$/.test(pre)) return true;
  let pos = closeParen + 1;
  while (pos < s.length && /\\s/.test(s[pos])) pos++;
  if (pos >= s.length) return false;
  if (s[pos] === "{") return true;
  if (s[pos] !== ":") return false;
  let p = pos + 1;
  const limit = Math.min(s.length, pos + 1024);
  while (p < limit) {
    while (p < limit && (s[p] === " " || s[p] === "\\t" || s[p] === "\\r")) p++;
    if (p >= limit) break;
    const c = s[p];
    if (c === '"' || c === "'" || c === BT) {
      const q = c;
      p++;
      while (p < limit) {
        if (s[p] === "\\\\" && p + 1 < limit) { p += 2; continue; }
        if (s[p] === q || (q !== BT && s[p] === "\\n")) { p++; break; }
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
              if (gq) { if (gc === "\\\\" && k + 1 < limit) { k += 2; continue; } if (gc === gq) gq = null; k++; continue; }
              if (gc === '"' || gc === "'" || gc === BT) gq = gc;
              else if (gc === "<") d++;
              else if (gc === ">" && s[k - 1] !== "=") d--;
              k++;
            }
            return d === 0 ? k - 1 : -1;
          })()
        : findBalancedDelimEnd(s, p, c, cc, false);
      if (endD === -1 || endD >= limit) return false;
      p = endD + 1;
      continue;
    }
    if (c === "{") {
      const beforeBrace = s.slice(pos + 1, p).trim();
      if (beforeBrace.length > 0 && !/[|&(?=,]$/.test(beforeBrace) && !/=>$/.test(beforeBrace)) {
        return true;
      }
      const endB = findBalancedDelimEnd(s, p, "{", "}", false);
      if (endB === -1 || endB >= limit) return false;
      let afterB = endB + 1;
      while (afterB < limit && /\\s/.test(s[afterB])) afterB++;
      if (afterB < limit && s[afterB] === "{") return true;
      p = endB + 1;
      continue;
    }
    if (c === ";" || c === "," || c === "}" || c === "\\n") {
      const isMemberBoundary = /(?:^|[{;,\\n])[ \\t]*$/.test(pre);
      const argInner = s.slice(openParen + 1, closeParen).trim();
      const looksLikeParamList = argInner === "" || /^(?:\\.\\.\\.|[A-Za-z_$][\\w$]*\\s*[?:,=)]|this\\s*:)/.test(argInner);
      return isMemberBoundary && looksLikeParamList;
    }
    p++;
  }
  return false;
}

const GUARDRAIL_TS_CAST_CACHE = new Map();

function stripTsCastTailLocal(str, start = 0, end = str.length) {
  const BT = String.fromCharCode(96);
  let l = start;
  let r = end;
  while (l < r && /\\s/.test(str[l])) l++;
  while (r > l && /\\s/.test(str[r - 1])) r--;
  if (l >= r) return r;
  let hasCastHint = false;
  if (str.length >= 256) {
    let hints = GUARDRAIL_TS_CAST_CACHE.get(str);
    if (!hints) {
      hints = [];
      const kwHintRe = /(?<![A-Za-z0-9_\\$])(?:as|satisfies)(?![A-Za-z0-9_\\$])/g;
      for (let hm; (hm = kwHintRe.exec(str)) !== null; ) hints.push(hm.index);
    }
    pushGuardrailLru(GUARDRAIL_TS_CAST_CACHE, str, hints, 8);
    let hLo = 0;
    let hHi = hints.length;
    while (hLo < hHi) {
      const mid = (hLo + hHi) >>> 1;
      if (hints[mid] < l) hLo = mid + 1;
      else hHi = mid;
    }
    hasCastHint = hLo < hints.length && hints[hLo] < r;
  } else {
    const asIdx = str.indexOf("as", l);
    const satIdx = str.indexOf("satisfies", l);
    hasCastHint = (asIdx !== -1 && asIdx < r) || (satIdx !== -1 && satIdx < r);
  }
  let firstCastPos = -1;
  let hasOuterSwitch = false;
  if (hasCastHint) {
  let p = 0;
  let b = 0;
  let br = 0;
  let q = null;
  let lastSig = "";
  const parenStack = [];
  for (let k = l; k < r; k++) {
    const c = str[k];
    if (q) {
      if (c === "\\\\" && k + 1 < r) { k++; continue; }
      if (q === BT && c === "$" && k + 1 < r && str[k + 1] === "{") {
        const se = findBalancedDelimEnd(str, k + 1, "{", "}", false);
        if (se === -1 || se >= r) break;
        k = se;
        lastSig = "}";
        continue;
      }
      if (c === q || (q !== BT && c === "\\n")) { q = null; lastSig = c; }
      continue;
    }
    const reEnd = skipJsRegexLiteral(str, k, lastSig, l);
    if (reEnd !== -1 && reEnd <= r) {
      k = reEnd - 1;
      lastSig = "/";
      continue;
    }
    if (c === '"' || c === "'" || c === BT) { q = c; continue; }
    if (c === "(") {
      if (p === 0 && b === 0 && br === 0) {
        const closeP = findBalancedDelimEnd(str, k, "(", ")", false);
        if (closeP !== -1 && closeP < r) {
          lastSig = /(?:^|[^\\w$.])(?:if|while|for(?:\\s+await)?)\\s*$/.test(str.slice(Math.max(l, k - 24), k)) ? "control)" : ")";
          k = closeP;
          continue;
        }
      }
      parenStack.push(/(?:^|[^\\w$.])(?:if|while|for(?:\\s+await)?)\\s*$/.test(str.slice(Math.max(l, k - 24), k)));
      p++;
      lastSig = "(";
    } else if (c === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      p = Math.max(0, p - 1);
    } else if (c === "[") {
      if (p === 0 && b === 0 && br === 0) {
        const closeB = findBalancedDelimEnd(str, k, "[", "]", false);
        if (closeB !== -1 && closeB < r) {
          lastSig = "]";
          k = closeB;
          continue;
        }
      }
      b++;
      lastSig = "[";
    } else if (c === "]") { b = Math.max(0, b - 1); lastSig = "]"; }
    else if (c === "{") {
      if (p === 0 && b === 0 && br === 0) {
        const closeBr = findBalancedDelimEnd(str, k, "{", "}", false);
        if (closeBr !== -1 && closeBr < r) {
          lastSig = "}";
          k = closeBr;
          continue;
        }
      }
      br++;
      lastSig = "{";
    } else if (c === "}") { br = Math.max(0, br - 1); lastSig = "}"; }
    else if (p === 0 && b === 0 && br === 0) {
      if (
        (c === "?" && str[k + 1] !== "." && str[k + 1] !== "?") ||
        (c === "&" && str[k + 1] === "&") ||
        (c === "|" && str[k + 1] === "|") ||
        (c === "?" && str[k + 1] === "?")
      ) {
        hasOuterSwitch = true;
        break;
      }
      if (
        firstCastPos === -1 &&
        lastSig &&
        lastSig !== "." &&
        (c === "a" || c === "s") &&
        (k === l || !/[A-Za-z0-9_$]/.test(str[k - 1]))
      ) {
        const kwMatch = /^(?:as|satisfies)(?=\\s)/.exec(str.slice(k, Math.min(r, k + 12)));
        if (kwMatch) {
          firstCastPos = k;
          k += kwMatch[0].length - 1;
          lastSig = kwMatch[0][kwMatch[0].length - 1];
          continue;
        }
      }
      if (!/\\s/.test(c)) lastSig = c;
    } else if (!/\\s/.test(c)) {
      lastSig = c;
    }
  }
  if (hasOuterSwitch) return r;
  if (firstCastPos !== -1) {
    let nr = firstCastPos;
    while (nr > l && /\\s/.test(str[nr - 1])) nr--;
    if (nr > l) return nr;
  }
  }
  if (
    r > l + 1 &&
    str[r - 1] === "!" &&
    str[r - 2] !== "!" &&
    str[r - 2] !== "=" &&
    (str[r - 2] === ")" || str[r - 2] === "}" || str[r - 2] === "]" || /[A-Za-z0-9_$'"]/.test(str[r - 2]))
  ) {
    return r - 1;
  }
  return r;
}

function unwrapStaticJsPropKey(rawKey) {
  const BT = String.fromCharCode(96);
  const k = String(rawKey || "").trim();
  if (!k) return "";
  const trimWs = (a, b) => {
    while (a < b && /\\s/.test(k[a])) a++;
    while (b > a && /\\s/.test(k[b - 1])) b--;
    return [a, b];
  };
  if (k.startsWith("[") && findBalancedDelimEnd(k, 0, "[", "]", false) === k.length - 1) {
    let [l, r] = trimWs(1, k.length - 1);
    while (l < r) {
      while (l < r && k[l] === "(" && k[r - 1] === ")" && findBalancedDelimEnd(k, l, "(", ")", false) === r - 1) {
        [l, r] = trimWs(l + 1, r - 1);
      }
      if (l >= r) break;
      const cut = stripTsCastTailLocal(k, l, r);
      if (cut !== r) {
        [l, r] = trimWs(l, cut);
        continue;
      }
      break;
    }
    const innerKey = k.slice(l, r);
    const litM = /^(?:"((?:\\\\.|[^"\\\\\\n])*)"|'((?:\\\\.|[^'\\\\\\n])*)')$/.exec(innerKey);
    if (litM) {
      return (litM[1] ?? litM[2] ?? "").replace(/\\\\(.)/g, "$1");
    }
    if (innerKey.startsWith(BT) && innerKey.endsWith(BT) && innerKey.length >= 2) {
      let okTpl = true;
      let tplOut = "";
      for (let ti = 1; ti < innerKey.length - 1; ti++) {
        if (innerKey[ti] === "\\\\" && ti + 1 < innerKey.length - 1) { tplOut += innerKey[++ti]; continue; }
        if (innerKey[ti] === BT || (innerKey[ti] === "$" && innerKey[ti + 1] === "{")) { okTpl = false; break; }
        tplOut += innerKey[ti];
      }
      if (okTpl) return tplOut;
    }
    return k;
  }
  const bareLitM = /^(?:"((?:\\\\.|[^"\\\\\\n])*)"|'((?:\\\\.|[^'\\\\\\n])*)')$/.exec(k);
  if (bareLitM) {
    return (bareLitM[1] ?? bareLitM[2] ?? "").replace(/\\\\(.)/g, "$1");
  }
  return k;
}

function isStaticallyFalsySvelteExpr(rawExpr, depth = 0) {
  if (depth > 48) return false;
  const BT = String.fromCharCode(96);
  const s0 = String(rawExpr || "").trim();
  const trimWs = (a, b) => {
    while (a < b && /\\s/.test(s0[a])) a++;
    while (b > a && /\\s/.test(s0[b - 1])) b--;
    return [a, b];
  };
  let [l, r] = [0, s0.length];
  while (l < r) {
    while (l < r && s0[l] === "(" && s0[r - 1] === ")" && findBalancedParenEnd(s0, l) === r - 1) {
      [l, r] = trimWs(l + 1, r - 1);
    }
    if (l >= r) break;
    const cut = stripTsCastTailLocal(s0, l, r);
    if (cut !== r) {
      [l, r] = trimWs(l, cut);
      continue;
    }
    break;
  }
  const e0 = s0.slice(l, r);
  if (!e0) return false;
  if (new RegExp("^(?:false|null|undefined|0|\\"\\"|''|" + BT + BT + "|!true|!1|!\\\\s*\\\\[\\\\s*\\\\])$").test(e0)) return true;
  const topOrs = [];
  const topAnds = [];
  let q = null;
  let p = 0;
  let b = 0;
  let br = 0;
  let qPos = -1;
  let colPos = -1;
  let td = 0;
  let lastSig = "";
  let orStart = 0;
  let partStart = 0;
  for (let k = 0; k < e0.length; k++) {
    const c = e0[k];
    if (q) {
      if (c === "\\\\" && k + 1 < e0.length) { k++; continue; }
      if (q === BT && c === "$" && k + 1 < e0.length && e0[k + 1] === "{") {
        const se = findBalancedDelimEnd(e0, k + 1, "{", "}", false);
        if (se === -1) break;
        k = se;
        continue;
      }
      if (c === q || (q !== BT && c === "\\n")) { q = null; lastSig = c; }
      continue;
    }
    const reEnd = skipJsRegexLiteral(e0, k, lastSig, 0);
    if (reEnd !== -1) { k = reEnd - 1; lastSig = "/"; continue; }
    if (c === '"' || c === "'" || c === BT) q = c;
    else if (c === "(") { p++; lastSig = c; }
    else if (c === ")") { p = Math.max(0, p - 1); lastSig = c; }
    else if (c === "[") { b++; lastSig = c; }
    else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
    else if (c === "{") { br++; lastSig = c; }
    else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
    else if (p === 0 && b === 0 && br === 0) {
      if (c === "?" && e0[k + 1] !== "?" && e0[k + 1] !== ".") { if (qPos === -1) qPos = k; td++; }
      else if (c === ":" && td > 0) { td--; if (td === 0) colPos = k; }
      else if (((c === "|" && e0[k + 1] === "|") || (c === "?" && e0[k + 1] === "?")) && td === 0) {
        topOrs.push(e0.slice(orStart, k));
        orStart = k + 2;
        k++;
      } else if (c === "&" && e0[k + 1] === "&" && td === 0) {
        topAnds.push(e0.slice(partStart, k));
        partStart = k + 2;
        k++;
      }
      if (!/\\s/.test(c)) lastSig = c;
    } else if (!/\\s/.test(c)) {
      lastSig = c;
    }
  }
  if (qPos !== -1 && colPos !== -1) {
    return isStaticallyFalsySvelteExpr(e0.slice(qPos + 1, colPos), depth + 1) && isStaticallyFalsySvelteExpr(e0.slice(colPos + 1), depth + 1);
  }
  if (topOrs.length > 0) {
    topOrs.push(e0.slice(orStart));
    return topOrs.every((seg) => isStaticallyFalsySvelteExpr(seg, depth + 1));
  }
  if (topAnds.length > 0) {
    topAnds.push(e0.slice(partStart));
    return topAnds.some((seg) => isStaticallyFalsySvelteExpr(seg, depth + 1));
  }
  return false;
}

function stripSvelteCssPropDecls(jsExpr) {
  const BT = String.fromCharCode(96);
  const s = stripComments(jsExpr, false, true, true, false);
  const chars = s.split("");
  const stack = [];
  let lastSig = "";
  const parenStack = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const top = stack.length > 0 ? stack[stack.length - 1] : null;
    if (top && (top.kind === "q" || top.kind === "tpl")) {
      if (ch === "\\\\" && i + 1 < s.length) {
        const escCh = s[i + 1];
        if (top.kind === "q") {
          if (escCh === top.quote) {
            top.cssQ = top.cssQ === escCh ? null : (!top.cssQ ? escCh : top.cssQ);
          } else if (escCh === "\\\\" && top.cssQ && i + 2 < s.length && s[i + 2] !== top.quote) {
            if (top.cssQ === top.quote && s[i + 2] === "\\\\" && i + 3 < s.length && s[i + 3] === top.quote) {
              i += 4;
              continue;
            }
            if (s[i + 2] === top.cssQ) {
              i += 3;
              continue;
            }
          }
        }
        i += 2;
        continue;
      }
      if (top.kind === "tpl" && ch === "$" && s[i + 1] === "{") {
        stack.push({ kind: "expr", braceDepth: 0 });
        lastSig = "{";
        i += 2;
        continue;
      }
      if ((top.kind === "q" && ch === top.quote) || (top.kind === "tpl" && ch === BT)) {
        stack.pop();
        lastSig = top.quote || BT;
        i++;
        continue;
      }
      if (top.cssQ) {
        if (ch === top.cssQ || ch === "\\n") top.cssQ = null;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        top.cssQ = ch;
        i++;
        continue;
      }
      if (ch === "/" && s[i + 1] === "*") {
        const outerQ = top.kind === "tpl" ? BT : top.quote;
        let cEnd = i + 2;
        while (cEnd < s.length) {
          if (s[cEnd] === "\\\\" && cEnd + 1 < s.length) { cEnd += 2; continue; }
          if (top.kind === "tpl" && s[cEnd] === "$" && s[cEnd + 1] === "{") {
            const bEnd = findBalancedBraceEnd(s, cEnd + 1);
            if (bEnd !== -1) { cEnd = bEnd + 1; continue; }
          }
          if (s[cEnd] === outerQ) break;
          if (s[cEnd] === "*" && s[cEnd + 1] === "/") { cEnd += 2; break; }
          cEnd++;
        }
        i = cEnd;
        continue;
      }
      if (ch === "-" && s[i + 1] === "-") {
        const prev = i > 0 ? s[i - 1] : "";
        if (!/[a-zA-Z0-9_.&#:(-]/.test(prev)) {
          const m = /^--[a-zA-Z0-9_-]+\\s*:(?!:)/.exec(s.slice(i, i + 128));
          if (m) {
            const outerQ = top.kind === "tpl" ? BT : top.quote;
            let j = i + m[0].length;
            let pD = 0;
            let cssQ = null;
            let inCssComment = false;
            const eStack = [];
            while (j < s.length) {
              const vc = s[j];
              if (eStack.length > 0) {
                const eTop = eStack[eStack.length - 1];
                if (eTop.mode === "q") {
                  if (vc === "\\\\" && j + 1 < s.length) { j += 2; continue; }
                  if (vc === eTop.quote || vc === "\\n") {
                    const popped = eStack.pop();
                    if (eStack.length > 0 && eStack[eStack.length - 1].mode === "expr") {
                      eStack[eStack.length - 1].lastSig = popped.quote;
                    }
                  }
                  j++;
                  continue;
                }
                if (eTop.mode === "tpl") {
                  if (vc === "\\\\" && j + 1 < s.length) { j += 2; continue; }
                  if (vc === "$" && s[j + 1] === "{") {
                    eStack.push({ mode: "expr", braceDepth: 0, lastSig: "{", parenStack: [] });
                    j += 2;
                    continue;
                  }
                  if (vc === BT) {
                    eStack.pop();
                    if (eStack.length > 0 && eStack[eStack.length - 1].mode === "expr") {
                      eStack[eStack.length - 1].lastSig = BT;
                    }
                  }
                  j++;
                  continue;
                }
                const reE = skipJsRegexLiteral(s, j, eTop.lastSig, i);
                if (reE !== -1) { eTop.lastSig = "/"; j = reE; continue; }
                if (vc === "'" || vc === '"') { eStack.push({ mode: "q", quote: vc }); j++; continue; }
                if (vc === BT) { eStack.push({ mode: "tpl" }); j++; continue; }
                if (vc === "(") {
                  eTop.parenStack.push(isCtrlParenBefore(s.slice(Math.max(0, j - 512), j)));
                  eTop.lastSig = "(";
                  j++;
                  continue;
                }
                if (vc === ")") {
                  eTop.lastSig = eTop.parenStack.length > 0 && eTop.parenStack.pop() ? "control)" : ")";
                  j++;
                  continue;
                }
                if (vc === "{") { eTop.braceDepth++; eTop.lastSig = "{"; j++; continue; }
                if (vc === "}") {
                  if (eTop.braceDepth === 0) {
                    eStack.pop();
                    if (eStack.length > 0 && eStack[eStack.length - 1].mode === "expr") {
                      eStack[eStack.length - 1].lastSig = "}";
                    }
                  } else {
                    eTop.braceDepth--;
                    eTop.lastSig = "}";
                  }
                  j++;
                  continue;
                }
                if (!/\\s/.test(vc)) eTop.lastSig = vc;
                j++;
                continue;
              }
              if (inCssComment) {
                if (vc === "\\\\" && j + 1 < s.length) { j += 2; continue; }
                if (outerQ === BT && vc === "$" && s[j + 1] === "{") {
                  eStack.push({ mode: "expr", braceDepth: 0, lastSig: "{", parenStack: [] });
                  j += 2;
                  continue;
                }
                if (vc === outerQ) break;
                if (vc === "*" && s[j + 1] === "/") {
                  inCssComment = false;
                  j += 2;
                  continue;
                }
                j++;
                continue;
              }
              if (cssQ) {
                if (vc === "\\\\" && j + 1 < s.length) {
                  const vEsc = s[j + 1];
                  if (top.kind === "q") {
                    if (vEsc === outerQ) {
                      cssQ = cssQ === vEsc ? null : cssQ;
                      j += 2;
                      continue;
                    }
                    if (vEsc === "\\\\" && j + 2 < s.length && s[j + 2] !== outerQ) {
                      if (cssQ === outerQ && s[j + 2] === "\\\\" && j + 3 < s.length && s[j + 3] === outerQ) {
                        j += 4;
                        continue;
                      }
                      if (s[j + 2] === cssQ) {
                        j += 3;
                        continue;
                      }
                    }
                  }
                  j += 2;
                  continue;
                }
                if (outerQ === BT && vc === "$" && s[j + 1] === "{") {
                  eStack.push({ mode: "expr", braceDepth: 0, lastSig: "{", parenStack: [] });
                  j += 2;
                  continue;
                }
                if (vc === outerQ) break;
                if (vc === cssQ || vc === "\\n") cssQ = null;
                j++;
                continue;
              }
              if (vc === "\\\\" && j + 1 < s.length) {
                const vEsc = s[j + 1];
                if (top.kind === "q" && vEsc === outerQ) {
                  cssQ = outerQ;
                  j += 2;
                  continue;
                }
                j += 2;
                continue;
              }
              if (outerQ === BT && vc === "$" && s[j + 1] === "{") {
                eStack.push({ mode: "expr", braceDepth: 0, lastSig: "{", parenStack: [] });
                j += 2;
                continue;
              }
              if (vc === outerQ) break;
              if (vc === "/" && s[j + 1] === "*") {
                inCssComment = true;
                j += 2;
                continue;
              }
              if (vc === '"' || vc === "'") { cssQ = vc; j++; continue; }
              if (vc === "(") pD++;
              else if (vc === ")") pD = Math.max(0, pD - 1);
              else if (vc === ";" && pD === 0) { j++; break; }
              j++;
            }
            maskRange(chars, i, j);
            i = j;
            continue;
          }
        }
      }
      i++;
      continue;
    }
    const reEnd = skipJsRegexLiteral(s, i, lastSig, 0);
    if (reEnd !== -1) {
      lastSig = "/";
      i = reEnd;
      continue;
    }
    if (ch === "'" || ch === '"') {
      stack.push({ kind: "q", quote: ch, cssQ: null });
      lastSig = ch;
      i++;
      continue;
    }
    if (ch === BT) {
      stack.push({ kind: "tpl", cssQ: null });
      lastSig = BT;
      i++;
      continue;
    }
    if (top && top.kind === "expr") {
      if (ch === "{") { top.braceDepth++; lastSig = "{"; i++; continue; }
      if (ch === "}") {
        if (top.braceDepth === 0) { stack.pop(); lastSig = "}"; i++; continue; }
        top.braceDepth--;
        lastSig = "}";
        i++;
        continue;
      }
    }
    if (ch === "(") { parenStack.push(isCtrlParenBefore(s.slice(Math.max(0, i - 512), i))); lastSig = "("; }
    else if (ch === ")") lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
    else if (!/\\s/.test(ch)) lastSig = ch;
    i++;
  }
  return chars.join("");
}

function parseJsHexEscapeAt(str, idx) {
  if (idx < 0 || idx + 1 >= str.length || str[idx] !== "\\\\") return null;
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
    if (hi >= 0xd800 && hi <= 0xdbff && str[idx + 6] === "\\\\" && str[idx + 7] === "u") {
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

function decodeJsCssTemplateEscapes(tplCss, allowJsx = false) {
  const s = String(tplCss || "");
  if (!s.includes("\\\\")) return s;
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === "$" && s[i + 1] === "{") {
      const endE = findBalancedDelimEnd(s, i + 1, "{", "}", allowJsx);
      if (endE !== -1) {
        out += s.slice(i, endE + 1);
        i = endE + 1;
        continue;
      }
    }
    if (s[i] !== "\\\\") {
      out += s[i];
      i++;
      continue;
    }
    const runStart = i;
    while (i < s.length && s[i] === "\\\\") i++;
    const bs = i - runStart;
    if (bs % 2 === 1 && i < s.length) {
      const escPos = i - 1;
      const hexEsc = parseJsHexEscapeAt(s, escPos);
      if (hexEsc) {
        out += "\\\\".repeat(bs - 1) + (/\\s/.test(hexEsc.ch) ? " " : hexEsc.ch);
        i = escPos + hexEsc.len;
        continue;
      }
    }
    out += s.slice(runStart, i);
  }
  return out;
}

function extractJsStringChunks(jsSrc, decodeJsEscapes = false, onCssChunk = null, skipObjPropWaivers = false, opts = {}) {
  const s = String(jsSrc || "");
  const BT = String.fromCharCode(96);
  const allowJsx = Boolean(opts?.allowJsx);
  const allowObjPropTemplates = Boolean(opts?.allowObjPropTemplates);
  const rootOut = [];
  const stripChunkCss = (rawChunk, ld, pendingWaivers, allowWaivers = true, hasTrailingExpr = false) => {
    const cmts = [];
    const onCmt = onCssChunk && allowWaivers ? (k, s0, e0, t0) => cmts.push({ kind: k, start: s0, end: e0, text: t0 }) : null;
    const stripped = stripComments(rawChunk, true, false, false, false, onCmt, 0);
    if (onCssChunk && allowWaivers && cmts.length > 0 && pendingWaivers) {
      pendingWaivers.push({ rawCss: hasTrailingExpr ? rawChunk + " _" : rawChunk, cssCmts: cmts, lineDelta: ld });
    }
    return stripped;
  };
  let nlOffs = null;
  const countNlBefore = (pos) => {
    const limit = pos < s.length ? pos : s.length;
    if (limit <= 0) return 0;
    if (s.length < 256) {
      let n = 0;
      for (let idx2 = 0; idx2 < limit; idx2++) {
        if (s[idx2] === "\\n") n++;
      }
      return n;
    }
    if (!nlOffs) {
      nlOffs = [];
      for (let idx2 = 0; idx2 < s.length; idx2++) {
        if (s[idx2] === "\\n") nlOffs.push(idx2);
      }
    }
    let lo = 0;
    let hi = nlOffs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (nlOffs[mid] < limit) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const skipBeforeWsAndComments = (str, pos, minStart = 0) => {
    let p = pos - 1;
    while (p >= minStart) {
      if (/\\s/.test(str[p])) { p--; continue; }
      if (p >= minStart + 1 && str[p] === "/" && str[p - 1] === "*") {
        const open = str.lastIndexOf("/*", p - 2);
        if (open !== -1 && open >= minStart) { p = open - 1; continue; }
      }
      break;
    }
    return p + 1;
  };
  const skipAfterWsAndComments = (str, pos, maxEnd = str.length) => {
    let p = pos;
    while (p < maxEnd) {
      if (/\\s/.test(str[p])) { p++; continue; }
      if (p + 1 < maxEnd && str[p] === "/" && str[p + 1] === "*") {
        const close = str.indexOf("*/", p + 2);
        if (close !== -1 && close + 2 <= maxEnd) { p = close + 2; continue; }
      }
      break;
    }
    return p;
  };
  const isComparisonOperand = (str, startIdx, endIdx, minStart = 0, maxEnd = str.length) => {
    const bEnd = skipBeforeWsAndComments(str, startIdx, minStart);
    if (/(?:===|!==|==|!=)$/.test(str.slice(Math.max(minStart, bEnd - 4), bEnd))) return true;
    const aStart = skipAfterWsAndComments(str, endIdx, maxEnd);
    if (/^(?:===|!==|==|!=)/.test(str.slice(aStart, Math.min(maxEnd, aStart + 4)))) return true;
    return false;
  };
  const readQuotedSpan = (startIdx, rangeEnd) => {
    const qChar = s[startIdx];
    let pos = startIdx + 1;
    let text = "";
    let deferredQNl = 0;
    const flushQNl = () => {
      if (deferredQNl > 0) {
        text += "\\n".repeat(deferredQNl);
        deferredQNl = 0;
      }
    };
    while (pos < rangeEnd) {
      const c = s[pos];
      if (c === "\\\\" && pos + 1 < rangeEnd) {
        if (pos + 2 < rangeEnd && s[pos + 1] === "\\r" && s[pos + 2] === "\\n") {
          deferredQNl++;
          pos += 3;
          continue;
        }
        const nc = s[pos + 1];
        if (nc === "\\n") {
          deferredQNl++;
          pos += 2;
          continue;
        }
        if (decodeJsEscapes) {
          const hexEsc = parseJsHexEscapeAt(s, pos);
          if (hexEsc && pos + hexEsc.len <= rangeEnd) {
            if (/\\s/.test(hexEsc.ch)) {
              flushQNl();
              text += " ";
            } else {
              text += hexEsc.ch;
            }
            pos += hexEsc.len;
            continue;
          }
          if (nc === "n" || nc === "t" || nc === "f" || nc === "v") flushQNl();
          text += nc === "n" || nc === "f" || nc === "v" ? " " : nc === "r" ? "" : nc === "t" ? "\\t" : nc;
        } else {
          text += c + nc;
        }
        pos += 2;
        continue;
      }
      if (c === qChar || c === "\\n") break;
      if (c === " " || c === "\\t" || c === ";") flushQNl();
      text += c;
      pos++;
    }
    flushQNl();
    return { text, endIdx: pos < rangeEnd ? pos + 1 : rangeEnd, quote: qChar, closed: pos < rangeEnd && s[pos] === qChar };
  };
  const hasInvalidWsInOp = (opText) => {
    let masked = "";
    let hasQuote = false;
    let qk = 0;
    while (qk < opText.length) {
      const qc = opText[qk];
      if (qc === '"' || qc === "'") {
        hasQuote = true;
        qk++;
        while (qk < opText.length) {
          if (opText[qk] === "\\\\" && qk + 1 < opText.length) { qk += 2; continue; }
          if (opText[qk] === qc) { qk++; break; }
          qk++;
        }
        masked += "q";
        continue;
      }
      if (qc === BT) {
        hasQuote = true;
        const btE = findTemplateLiteralEnd(opText, qk, allowJsx);
        if (btE === -1) return true;
        masked += "q";
        qk = btE + 1;
        continue;
      }
      masked += qc;
      qk++;
    }
    if (!hasQuote) {
      return /\\s/.test(opText.replace(/\\([^)]*\\)/g, "").replace(/\\[[^\\]]*\\]/g, ""));
    }
    const stack = [];
    let topWs = false;
    for (let mk = 0; mk < masked.length; mk++) {
      const mc = masked[mk];
      if (mc === "(" || mc === "[" || mc === "{") {
        stack.push({ open: mc, ws: false });
      } else if (mc === ")" || mc === "]" || mc === "}") {
        const want = mc === ")" ? "(" : mc === "]" ? "[" : "{";
        let foundIdx = -1;
        for (let si = stack.length - 1; si >= 0; si--) {
          if (stack[si].open === want) {
            foundIdx = si;
            break;
          }
        }
        if (foundIdx !== -1) stack.length = foundIdx;
      } else if (/\\s/.test(mc)) {
        if (stack.length > 0) stack[stack.length - 1].ws = true;
        else topWs = true;
      }
    }
    return topWs || stack.some((f) => f.ws);
  };
  const makeJsFrame = (start, end, frameSkipObjProp, framePreserveRaw, frameAllowRawLit, targetOut, requireNonEmpty = false) => ({
    kind: "js",
    start,
    end,
    i: start,
    lastSig: "",
    parenStack: [],
    scopeStack: [{ kind: "root", ternary: 0, inObjProp: false, inAssign: false, inNestedCall: false }],
    skipObjPropWaivers: frameSkipObjProp,
    preserveRawTemplates: framePreserveRaw,
    allowRawLitWaivers: frameAllowRawLit,
    targetOut,
    requireNonEmpty,
    pendingConcat: null,
  });
  const frames = [
    makeJsFrame(
      0,
      s.length,
      skipObjPropWaivers,
      Boolean(opts?.preserveRawTemplates),
      opts?.allowRawLitWaivers !== undefined ? Boolean(opts.allowRawLitWaivers) : true,
      rootOut,
      false
    ),
  ];
  while (frames.length > 0) {
    const frame = frames[frames.length - 1];
    if (frame.kind === "tpl") {
      const flushDeferred = () => {
        if (frame.deferredNl > 0) {
          frame.buf += "\\n".repeat(frame.deferredNl);
          frame.deferredNl = 0;
        }
      };
      const rangeEnd = frame.rangeEnd;
      let tplDone = false;
      let tplEnd = rangeEnd;
      let yieldedChild = false;
      while (frame.k < rangeEnd) {
        const k = frame.k;
        const c = s[k];
        if (frame.esc) {
          if (c === "\\n" || (c === "\\r" && k + 1 < rangeEnd && s[k + 1] === "\\n")) {
            frame.deferredNl++;
            frame.esc = false;
            frame.k += c === "\\r" ? 2 : 1;
            continue;
          }
          let app = "";
          if (decodeJsEscapes) {
            const hexEsc = parseJsHexEscapeAt(s, k - 1);
            if (hexEsc && k - 1 + hexEsc.len <= rangeEnd) {
              if (/\\s/.test(hexEsc.ch)) {
                flushDeferred();
                app = " ";
              } else {
                app = hexEsc.ch;
              }
              frame.buf += app;
              frame.esc = false;
              frame.k = k - 1 + hexEsc.len;
              continue;
            }
            if (c === "n" || c === "t" || c === "f" || c === "v") flushDeferred();
            app = c === "n" || c === "f" || c === "v" ? " " : c === "r" ? "" : c === "t" ? "\\t" : c;
          } else {
            app = "\\\\" + c;
            if ((frame.brDepth > 0 || frame.parDepth > 0) && (c === '"' || c === "'")) {
              if (!frame.cssQ) frame.cssQ = c;
              else if (frame.cssQ === c) frame.cssQ = null;
            }
          }
          frame.buf += app;
          frame.esc = false;
          frame.k++;
          continue;
        }
        if (c === "\\\\") {
          frame.esc = true;
          frame.k++;
          continue;
        }
        if (!frame.cssQ && c === "/" && k + 1 < rangeEnd && s[k + 1] === "*") {
          const cEnd = s.indexOf("*/", k + 2);
          const btBeforeC = s.indexOf(BT, k + 2);
          if (cEnd !== -1 && cEnd + 2 <= rangeEnd && (btBeforeC === -1 || btBeforeC >= rangeEnd || cEnd < btBeforeC)) {
            flushDeferred();
            frame.buf += s.slice(k, cEnd + 2);
            frame.k = cEnd + 2;
            continue;
          }
        }
        if (c === "$" && k + 1 < rangeEnd && s[k + 1] === "{") {
          const endE = findBalancedDelimEnd(s, k + 1, "{", "}", allowJsx, rangeEnd);
          if (endE === -1 || endE >= rangeEnd) {
            tplDone = true;
            tplEnd = rangeEnd;
            break;
          }
          if (!decodeJsEscapes && (frame.brDepth > 0 || frame.parDepth > 0 || frame.cssQ !== null)) {
            const interpSeg = s.slice(k, endE + 1);
            frame.buf += interpSeg.includes("\\n") ? "_" + interpSeg.replace(/[^\\n]/g, "") : "_";
            frame.k = endE + 1;
            continue;
          }
          if (frame.cssQ !== null) {
            flushDeferred();
            frame.buf += " ";
            frame.k = endE + 1;
            continue;
          }
          flushDeferred();
          if (frame.buf.trim()) {
            const ld = countNlBefore(frame.bufStart);
            frame.tplChunks.push({ text: stripChunkCss(frame.buf, ld, frame.tplWaivers, frame.allowLitWaiver, true), lineDelta: ld, srcOff: frame.bufStart });
          }
          frame.buf = "";
          frame.bufStart = endE + 1;
          frame.k = endE + 1;
          if (k + 2 < endE) {
            frames.push(makeJsFrame(k + 2, endE, true, false, false, frame.tplChunks, false));
            yieldedChild = true;
            break;
          }
          continue;
        }
        if (c === BT) {
          tplDone = true;
          tplEnd = k + 1;
          break;
        }
        if (frame.cssQ) {
          if (c === frame.cssQ || c === "\\n") {
            frame.cssQ = null;
            if (c === "\\n") {
              frame.brDepth = 0;
              frame.parDepth = 0;
            }
          }
        } else if (c === "\\n") {
          frame.brDepth = 0;
          frame.parDepth = 0;
        } else if (c === "[") {
          frame.brDepth++;
        } else if (c === "]") {
          frame.brDepth = Math.max(0, frame.brDepth - 1);
        } else if (c === "(") {
          frame.parDepth++;
        } else if (c === ")") {
          frame.parDepth = Math.max(0, frame.parDepth - 1);
        } else if ((c === '"' || c === "'") && (decodeJsEscapes || frame.brDepth > 0 || frame.parDepth > 0)) {
          frame.cssQ = c;
        }
        if (c === " " || c === "\\t" || c === "\\n" || c === ";") flushDeferred();
        frame.buf += c;
        frame.k++;
      }
      if (yieldedChild) continue;
      if (!tplDone) tplEnd = rangeEnd;
      flushDeferred();
      if (frame.buf.trim()) {
        const ld = countNlBefore(frame.bufStart);
        frame.tplChunks.push({ text: stripChunkCss(frame.buf, ld, frame.tplWaivers, frame.allowLitWaiver, false), lineDelta: ld, srcOff: frame.bufStart });
      }
      if (!isComparisonOperand(s, frame.openBtIdx, tplEnd, frame.rangeStart, frame.rangeEnd)) {
        const pOut = frame.parentFrame.targetOut;
        const reqNonEmpty = frame.parentFrame.requireNonEmpty;
        for (let ci = 0; ci < frame.tplChunks.length; ci++) {
          const tc = frame.tplChunks[ci];
          if (!reqNonEmpty || (tc && tc.text && tc.text.trim())) pOut.push(tc);
        }
        if (onCssChunk && frame.allowLitWaiver) {
          for (let wi = 0; wi < frame.tplWaivers.length; wi++) {
            const w = frame.tplWaivers[wi];
            onCssChunk(w.rawCss, w.cssCmts, w.lineDelta);
          }
        }
      }
      frame.parentFrame.i = tplEnd;
      frame.parentFrame.lastSig = BT;
      frames.pop();
      continue;
    }

    const curScope = () => frame.scopeStack[frame.scopeStack.length - 1];
    const isInBlockedStmt = () =>
      frame.skipObjPropWaivers && frame.scopeStack.some((f) => f.inObjProp || f.inAssign || f.inNestedCall);
    const isBlockedRawTpl = (isCssTagged = false) =>
      frame.skipObjPropWaivers &&
      frame.scopeStack.some((f) => ((!allowObjPropTemplates || !isCssTagged) && f.inObjProp) || f.inAssign || f.inNestedCall);

    let yielded = false;
    while (frame.i < frame.end) {
      if (frame.pendingConcat) {
        const pc = frame.pendingConcat;
        frame.pendingConcat = null;
        let litStart = pc.litStart;
        let buf = pc.buf + pc.gapNl + " var(--_) ";
        let curEnd = pc.scanPos;
        let endSig = "a";
        let pausedConcat = false;
        while (frame.preserveRawTemplates && curEnd < frame.end) {
          const plusIdx = skipAfterWsAndComments(s, curEnd, frame.end);
          if (plusIdx >= frame.end || s[plusIdx] !== "+" || s[plusIdx + 1] === "+" || s[plusIdx + 1] === "=") break;
          const opStart = skipAfterWsAndComments(s, plusIdx + 1, frame.end);
          if (opStart >= frame.end) break;
          if (s[opStart] === "'" || s[opStart] === '"') {
            buf += s.slice(curEnd, opStart).replace(/[^\\n]/g, "");
            const nextLit = readQuotedSpan(opStart, frame.end);
            buf += nextLit.text;
            curEnd = nextLit.endIdx;
            endSig = nextLit.quote;
            continue;
          }
          const numM = /^(?:[+-]\\s*)?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?![A-Za-z0-9_$])/.exec(
            s.slice(opStart, Math.min(frame.end, opStart + 64))
          );
          if (numM) {
            const numEnd = opStart + numM[0].length;
            const afterNum = skipAfterWsAndComments(s, numEnd, frame.end);
            const nc = afterNum < frame.end ? s[afterNum] : "";
            if (!nc || (nc === "+" && s[afterNum + 1] !== "+" && s[afterNum + 1] !== "=") || /[,;})\\]?:]/.test(nc)) {
              buf += s.slice(curEnd, opStart).replace(/[^\\n]/g, "") + numM[0].replace(/\\s+/g, "");
              curEnd = numEnd;
              endSig = "0";
              continue;
            }
          }
          let scanPos = opStart;
          let pd = 0;
          let bd = 0;
          let cd = 0;
          let hasQuoteInOp = false;
          let stopOk = false;
          while (scanPos < frame.end) {
            const oc = s[scanPos];
            const onext = scanPos + 1 < frame.end ? s[scanPos + 1] : "";
            if (oc === "/" && onext === "*") {
              const ce = s.indexOf("*/", scanPos + 2);
              if (ce === -1 || ce + 2 > frame.end) break;
              scanPos = ce + 2;
              continue;
            }
            if (oc === "/" && onext === "/") {
              while (scanPos < frame.end && s[scanPos] !== "\\n") scanPos++;
              continue;
            }
            if (oc === '"' || oc === "'") {
              hasQuoteInOp = true;
              const rqOp = readQuotedSpan(scanPos, frame.end);
              if (!rqOp.closed) { stopOk = false; break; }
              scanPos = rqOp.endIdx;
              continue;
            }
            if (oc === BT) {
              hasQuoteInOp = true;
              const btEndOp = findTemplateLiteralEnd(s, scanPos, allowJsx, frame.end);
              if (btEndOp === -1) { stopOk = false; break; }
              scanPos = btEndOp + 1;
              continue;
            }
            if (pd === 0 && bd === 0 && cd === 0) {
              if (oc === "+" && onext !== "+" && onext !== "=") { stopOk = true; break; }
              if (/[,;})\\]?:]/.test(oc) || s.startsWith("&&", scanPos) || s.startsWith("||", scanPos) || s.startsWith("??", scanPos) || oc === "=" || oc === "<" || oc === ">" || (oc === "!" && onext === "=")) {
                stopOk = true;
                break;
              }
            }
            if (oc === "(") pd++;
            else if (oc === ")") { if (pd === 0) { stopOk = true; break; } pd--; }
            else if (oc === "[") bd++;
            else if (oc === "]") { if (bd === 0) { stopOk = true; break; } bd--; }
            else if (oc === "{") cd++;
            else if (oc === "}") { if (cd === 0) { stopOk = true; break; } cd--; }
            scanPos++;
          }
          if (scanPos === frame.end && pd === 0 && bd === 0 && cd === 0) stopOk = true;
          const rawOp = s.slice(opStart, scanPos).trim();
          if (!stopOk || !rawOp || pd !== 0 || bd !== 0 || cd !== 0 || hasInvalidWsInOp(rawOp)) break;
          if (hasQuoteInOp) {
            const gapNl = s.slice(curEnd, scanPos).replace(/[^\\n]/g, "");
            const { isConditional, branches, truncated } = extractJsValueBranches(rawOp, allowJsx);
            const untokenizedParts = [];
            const tokenizedParts = [];
            let allStatic = branches.length > 0 && !truncated;
            for (const br of branches) {
              const lit = parseStaticJsBranchLiteral(br.text);
              if (!lit) { allStatic = false; continue; }
              if (lit.kind === "str" && isBranchTextTokenized(lit.text)) tokenizedParts.push(lit.text);
              else untokenizedParts.push(lit.text);
            }
            if (untokenizedParts.length > 0) {
              buf += gapNl + " " + untokenizedParts.join(" ") + " ";
              curEnd = scanPos;
              endSig = "a";
              continue;
            } else if (!truncated && tokenizedParts.length > 0 && (isConditional || allStatic)) {
              buf += gapNl + " " + tokenizedParts[0] + " ";
              curEnd = scanPos;
              endSig = "a";
              continue;
            } else {
              let subS = opStart;
              while (subS < scanPos && /\\s/.test(s[subS])) subS++;
              let subE = scanPos;
              while (subE > subS && /\\s/.test(s[subE - 1])) subE--;
              frame.pendingConcat = { litStart, buf, scanPos, gapNl };
              if (subS < subE) {
                frames.push(makeJsFrame(subS, subE, false, false, false, frame.targetOut, true));
                pausedConcat = true;
                yielded = true;
                break;
              }
              frame.pendingConcat = null;
              buf += gapNl + " var(--_) ";
              curEnd = scanPos;
              endSig = "a";
              continue;
            }
          }
          buf += s.slice(curEnd, scanPos).replace(/[^\\n]/g, "") + " var(--_) ";
          curEnd = scanPos;
          endSig = "a";
        }
        if (pausedConcat) break;
        if (buf.trim() && !isComparisonOperand(s, litStart, curEnd, frame.start, frame.end)) {
          const litDelta = countNlBefore(litStart);
          const litWaivers = [];
          const allowLitWaiver = frame.allowRawLitWaivers && !isInBlockedStmt();
          const txtOut = stripChunkCss(buf, litDelta, litWaivers, allowLitWaiver);
          if (!frame.requireNonEmpty || (txtOut && txtOut.trim())) {
            frame.targetOut.push({ text: txtOut, lineDelta: litDelta, srcOff: litStart });
          }
          if (onCssChunk && allowLitWaiver) {
            for (const w of litWaivers) onCssChunk(w.rawCss, w.cssCmts, w.lineDelta);
          }
        }
        frame.lastSig = endSig;
        frame.i = curEnd;
        continue;
      }

      const i = frame.i;
      const ch = s[i];
      if (ch === "/" && i + 1 < frame.end && s[i + 1] === "*") {
        const cEnd = s.indexOf("*/", i + 2);
        if (cEnd === -1 || cEnd + 2 > frame.end) { frame.i = frame.end; break; }
        frame.i = cEnd + 2;
        continue;
      }
      if (ch === "/" && i + 1 < frame.end && s[i + 1] === "/") {
        let p = i + 2;
        while (p < frame.end && s[p] !== "\\n") p++;
        frame.i = p;
        continue;
      }
      const reEnd = skipJsRegexLiteral(s, i, frame.lastSig, frame.start, allowJsx);
      if (reEnd !== -1 && reEnd <= frame.end) {
        frame.lastSig = "/";
        frame.i = reEnd;
        continue;
      }
      if (allowJsx) {
        const jsxEnd = skipJsxElementInExpr(s, i, frame.end, frame.lastSig, frame.start);
        if (jsxEnd !== -1 && jsxEnd <= frame.end) {
          frame.lastSig = ">";
          frame.i = jsxEnd;
          continue;
        }
      }
      if (ch === "'" || ch === '"') {
        const firstLit = readQuotedSpan(i, frame.end);
        let litStart = i;
        let buf = firstLit.text;
        let curEnd = firstLit.endIdx;
        let endSig = firstLit.quote;
        let pausedConcat = false;
        if (frame.preserveRawTemplates) {
          while (curEnd < frame.end) {
            const plusIdx = skipAfterWsAndComments(s, curEnd, frame.end);
            if (plusIdx >= frame.end || s[plusIdx] !== "+" || s[plusIdx + 1] === "+" || s[plusIdx + 1] === "=") break;
            const opStart = skipAfterWsAndComments(s, plusIdx + 1, frame.end);
            if (opStart >= frame.end) break;
            if (s[opStart] === "'" || s[opStart] === '"') {
              buf += s.slice(curEnd, opStart).replace(/[^\\n]/g, "");
              const nextLit = readQuotedSpan(opStart, frame.end);
              buf += nextLit.text;
              curEnd = nextLit.endIdx;
              endSig = nextLit.quote;
              continue;
            }
            const numM = /^(?:[+-]\\s*)?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?![A-Za-z0-9_$])/.exec(
              s.slice(opStart, Math.min(frame.end, opStart + 64))
            );
            if (numM) {
              const numEnd = opStart + numM[0].length;
              const afterNum = skipAfterWsAndComments(s, numEnd, frame.end);
              const nc = afterNum < frame.end ? s[afterNum] : "";
              if (!nc || (nc === "+" && s[afterNum + 1] !== "+" && s[afterNum + 1] !== "=") || /[,;})\\]?:]/.test(nc)) {
                buf += s.slice(curEnd, opStart).replace(/[^\\n]/g, "") + numM[0].replace(/\\s+/g, "");
                curEnd = numEnd;
                endSig = "0";
                continue;
              }
            }
            let scanPos = opStart;
            let pd = 0;
            let bd = 0;
            let cd = 0;
            let hasQuoteInOp = false;
            let stopOk = false;
            while (scanPos < frame.end) {
              const oc = s[scanPos];
              const onext = scanPos + 1 < frame.end ? s[scanPos + 1] : "";
              if (oc === "/" && onext === "*") {
                const ce = s.indexOf("*/", scanPos + 2);
                if (ce === -1 || ce + 2 > frame.end) break;
                scanPos = ce + 2;
                continue;
              }
              if (oc === "/" && onext === "/") {
                while (scanPos < frame.end && s[scanPos] !== "\\n") scanPos++;
                continue;
              }
              if (oc === '"' || oc === "'") {
                hasQuoteInOp = true;
                const rqOp = readQuotedSpan(scanPos, frame.end);
                if (!rqOp.closed) { stopOk = false; break; }
                scanPos = rqOp.endIdx;
                continue;
              }
              if (oc === BT) {
                hasQuoteInOp = true;
                const btEndOp = findTemplateLiteralEnd(s, scanPos, allowJsx, frame.end);
                if (btEndOp === -1) { stopOk = false; break; }
                scanPos = btEndOp + 1;
                continue;
              }
              if (pd === 0 && bd === 0 && cd === 0) {
                if (oc === "+" && onext !== "+" && onext !== "=") { stopOk = true; break; }
                if (/[,;})\\]?:]/.test(oc) || s.startsWith("&&", scanPos) || s.startsWith("||", scanPos) || s.startsWith("??", scanPos) || oc === "=" || oc === "<" || oc === ">" || (oc === "!" && onext === "=")) {
                  stopOk = true;
                  break;
                }
              }
              if (oc === "(") pd++;
              else if (oc === ")") { if (pd === 0) { stopOk = true; break; } pd--; }
              else if (oc === "[") bd++;
              else if (oc === "]") { if (bd === 0) { stopOk = true; break; } bd--; }
              else if (oc === "{") cd++;
              else if (oc === "}") { if (cd === 0) { stopOk = true; break; } cd--; }
              scanPos++;
            }
            if (scanPos === frame.end && pd === 0 && bd === 0 && cd === 0) stopOk = true;
            const rawOp = s.slice(opStart, scanPos).trim();
            if (!stopOk || !rawOp || pd !== 0 || bd !== 0 || cd !== 0 || hasInvalidWsInOp(rawOp)) break;
            if (hasQuoteInOp) {
              const gapNl = s.slice(curEnd, scanPos).replace(/[^\\n]/g, "");
              const { isConditional, branches, truncated } = extractJsValueBranches(rawOp, allowJsx);
              const untokenizedParts = [];
              const tokenizedParts = [];
              let allStatic = branches.length > 0 && !truncated;
              for (const br of branches) {
                const lit = parseStaticJsBranchLiteral(br.text);
                if (!lit) { allStatic = false; continue; }
                if (lit.kind === "str" && isBranchTextTokenized(lit.text)) tokenizedParts.push(lit.text);
                else untokenizedParts.push(lit.text);
              }
              if (untokenizedParts.length > 0) {
                buf += gapNl + " " + untokenizedParts.join(" ") + " ";
                curEnd = scanPos;
                endSig = "a";
                continue;
              } else if (!truncated && tokenizedParts.length > 0 && (isConditional || allStatic)) {
                buf += gapNl + " " + tokenizedParts[0] + " ";
                curEnd = scanPos;
                endSig = "a";
                continue;
              } else {
                let subS = opStart;
                while (subS < scanPos && /\\s/.test(s[subS])) subS++;
                let subE = scanPos;
                while (subE > subS && /\\s/.test(s[subE - 1])) subE--;
                frame.pendingConcat = { litStart, buf, scanPos, gapNl };
                if (subS < subE) {
                  frames.push(makeJsFrame(subS, subE, false, false, false, frame.targetOut, true));
                  pausedConcat = true;
                  yielded = true;
                  break;
                }
                frame.pendingConcat = null;
                buf += gapNl + " var(--_) ";
                curEnd = scanPos;
                endSig = "a";
                continue;
              }
            }
            buf += s.slice(curEnd, scanPos).replace(/[^\\n]/g, "") + " var(--_) ";
            curEnd = scanPos;
            endSig = "a";
          }
        }
        if (pausedConcat) break;
        if (buf.trim() && !isComparisonOperand(s, litStart, curEnd, frame.start, frame.end)) {
          const litDelta = countNlBefore(litStart);
          const litWaivers = [];
          const allowLitWaiver = frame.allowRawLitWaivers && !isInBlockedStmt();
          const txtOut = stripChunkCss(buf, litDelta, litWaivers, allowLitWaiver);
          if (!frame.requireNonEmpty || (txtOut && txtOut.trim())) {
            frame.targetOut.push({ text: txtOut, lineDelta: litDelta, srcOff: litStart });
          }
          if (onCssChunk && allowLitWaiver) {
            for (const w of litWaivers) onCssChunk(w.rawCss, w.cssCmts, w.lineDelta);
          }
        }
        frame.lastSig = endSig;
        frame.i = curEnd;
        continue;
      }
      if (ch === BT) {
        if (frame.preserveRawTemplates) {
          const btEnd = findTemplateLiteralEnd(s, i, allowJsx, frame.end);
          const tplEnd = btEnd === -1 ? frame.end : btEnd + 1;
          const rawTplBody = s.slice(i + 1, btEnd === -1 ? frame.end : btEnd);
          const preBt = s.slice(Math.max(frame.start, i - 64), i);
          const isCssTaggedTpl = /(?:^|[^\\w$.])(?:css|keyframes|createGlobalStyle)(?:\\s*<[^\\n>]*>)?\\s*$/.test(preBt);
          const allowTplWaiver = !isBlockedRawTpl(isCssTaggedTpl);
          if (rawTplBody.trim() && !isComparisonOperand(s, i, tplEnd, frame.start, frame.end)) {
            frame.targetOut.push({ text: rawTplBody, lineDelta: countNlBefore(i + 1), srcOff: i + 1, isRawTpl: true, allowTplWaiver });
          }
          frame.i = tplEnd;
          frame.lastSig = BT;
          continue;
        }
        frames.push({
          kind: "tpl",
          openBtIdx: i,
          rangeStart: frame.start,
          rangeEnd: frame.end,
          k: i + 1,
          buf: "",
          bufStart: i + 1,
          esc: false,
          cssQ: null,
          brDepth: 0,
          parDepth: 0,
          deferredNl: 0,
          tplChunks: [],
          tplWaivers: [],
          allowLitWaiver: !isInBlockedStmt(),
          parentFrame: frame,
        });
        yielded = true;
        break;
      }
      if (ch === "(") {
        const preParen = s.slice(Math.max(frame.start, i - 512), i);
        const isCtrlParen = isCtrlParenBefore(preParen, true);
        frame.parenStack.push(isCtrlParen);
        const preCallEnd = skipWsAndBlockCommentsBack(s, i - 1, frame.start, true);
        const preCall = preCallEnd >= frame.start ? s.slice(Math.max(frame.start, preCallEnd - 24), preCallEnd + 1) : "";
        const looksLikeCall =
          !isCtrlParen &&
          /[a-zA-Z0-9_$)\\]]$/.test(preCall) &&
          !/(?:^|[^\\w$.])(?:return|typeof|void|delete|throw|await|yield|case|else)$/.test(preCall);
        frame.scopeStack.push({ kind: "(", ternary: 0, inObjProp: false, inAssign: false, inNestedCall: looksLikeCall });
        frame.lastSig = "(";
      } else if (ch === "[") {
        frame.scopeStack.push({ kind: "[", ternary: 0, inObjProp: false, inAssign: false, inNestedCall: false });
        frame.lastSig = "[";
      } else if (ch === "{") {
        frame.scopeStack.push({ kind: "{", ternary: 0, inObjProp: false, inAssign: false, inNestedCall: false });
        frame.lastSig = "{";
      } else if (ch === ")") {
        if (frame.scopeStack.length > 1) frame.scopeStack.pop();
        frame.lastSig = frame.parenStack.length > 0 && frame.parenStack.pop() ? "control)" : ")";
      } else if (ch === "]" || ch === "}") {
        if (frame.scopeStack.length > 1) frame.scopeStack.pop();
        frame.lastSig = ch;
      } else if (ch === "," || ch === ";") {
        curScope().ternary = 0;
        curScope().inObjProp = false;
        curScope().inAssign = false;
        frame.lastSig = ch;
      } else if (ch === "?" && s[i - 1] !== "?" && s[i + 1] !== "?" && s[i + 1] !== ".") {
        curScope().ternary++;
        frame.lastSig = "?";
      } else if (ch === ":") {
        if (curScope().ternary > 0) {
          curScope().ternary--;
          frame.lastSig = "ternary:";
        } else {
          curScope().inObjProp = true;
          frame.lastSig = ":";
        }
      } else if (
        ch === "=" &&
        s[i - 1] !== "=" &&
        s[i - 1] !== "!" &&
        s[i - 1] !== "<" &&
        s[i - 1] !== ">" &&
        s[i + 1] !== "=" &&
        s[i + 1] !== ">"
      ) {
        curScope().inAssign = true;
        frame.lastSig = "=";
      } else if (!/\\s/.test(ch)) {
        frame.lastSig = ch;
      }
      frame.i++;
    }
    if (!yielded) {
      frames.pop();
    }
  }
  return rootOut;
}

function extractJsStringLiterals(jsSrc, decodeJsEscapes = false) {
  return extractJsStringChunks(jsSrc, decodeJsEscapes)
    .map((c) => c.text)
    .join("\\n");
}

function maskCssQuotedStrings(cssSrc) {
  const s = String(cssSrc || "");
  const chars = s.split("");
  let q = null;
  let brDepth = 0;
  let inBrQuote = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\\\" && i + 1 < s.length) {
        if (chars[i] !== "\\n") chars[i] = inBrQuote ? "_" : " ";
        if (chars[i + 1] !== "\\n") chars[i + 1] = inBrQuote ? "_" : " ";
        i++;
        continue;
      }
      if (c === q || c === "\\n") {
        if (inBrQuote && c !== "\\n") chars[i] = "_";
        if (c === "\\n") brDepth = 0;
        q = null;
        inBrQuote = false;
        continue;
      }
      if (chars[i] !== "\\n") chars[i] = inBrQuote ? "_" : " ";
      continue;
    }
    if (c === "\\n") {
      brDepth = 0;
      continue;
    }
    if (c === "\\\\" && i + 1 < s.length) { i++; continue; }
    if (c === "[") { brDepth++; continue; }
    if (c === "]") { brDepth = Math.max(0, brDepth - 1); continue; }
    if (c === '"' || c === "'") {
      q = c;
      inBrQuote = brDepth > 0;
      if (inBrQuote) chars[i] = "_";
    }
  }
  return chars.join("");
}

function extractAtApplyStatements(cssStr) {
  const s = String(cssStr || "");
  if (!/@apply\\b/i.test(s)) return [];
  const out = [];
  let i = 0;
  let quote = null;
  let interpDepth = 0;
  let brDepth = 0;
  let parenDepth = 0;
  const urlCache = { from: Infinity, map: null };
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\\\" && i + 1 < s.length) { i += 2; continue; }
      if (ch === quote || ch === "\\n") quote = null;
      i++;
      continue;
    }
    if (ch === "\\\\" && i + 1 < s.length) { i += 2; continue; }
    if (ch === "/" && s[i + 1] === "*") {
      const ce = s.indexOf("*/", i + 2);
      i = ce === -1 ? s.length : ce + 2;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; i++; continue; }
    if ((ch === "#" || ch === "@") && s[i + 1] === "{") { interpDepth++; i += 2; continue; }
    if (interpDepth > 0) {
      if (ch === "{") interpDepth++;
      else if (ch === "}") interpDepth--;
      i++;
      continue;
    }
    if ((ch === "u" || ch === "U") && (i === 0 || !/[A-Za-z0-9_$-]/.test(s[i - 1])) && /^url\\s*\\(/i.test(s.slice(i, i + 16))) {
      const openP = s.indexOf("(", i + 3);
      const uj = findCssUrlParenClose(s, openP, urlCache, false);
      if (uj !== -1) { i = uj; continue; }
    }
    if (ch === "[") { brDepth++; i++; continue; }
    if (ch === "]") { brDepth = Math.max(0, brDepth - 1); i++; continue; }
    if (ch === "(") { parenDepth++; i++; continue; }
    if (ch === ")") { parenDepth = Math.max(0, parenDepth - 1); i++; continue; }
    if (brDepth === 0 && parenDepth === 0 && ch === "@" && (i === 0 || !/[a-zA-Z0-9_$-]/.test(s[i - 1]))) {
      const m = /^@apply(?=\\s)/i.exec(s.slice(i, i + 12));
      if (m) {
        let wsEnd = i + 6;
        while (wsEnd < s.length && /\\s/.test(s[wsEnd])) wsEnd++;
        const stmtStart = i;
        const bodyStart = wsEnd;
        let k = wsEnd;
        let sq = null;
        let sInterp = 0;
        let sBr = 0;
        let sPar = 0;
        let bodyEnd = s.length;
        let stmtEnd = s.length;
        while (k < s.length) {
          const kc = s[k];
          if (sq) {
            if (kc === "\\\\" && k + 1 < s.length) { k += 2; continue; }
            if (kc === sq || kc === "\\n") sq = null;
            k++;
            continue;
          }
          if (kc === "\\\\" && k + 1 < s.length) { k += 2; continue; }
          if (kc === "/" && s[k + 1] === "*") {
            const ce = s.indexOf("*/", k + 2);
            k = ce === -1 ? s.length : ce + 2;
            continue;
          }
          if (kc === '"' || kc === "'") { sq = kc; k++; continue; }
          if ((kc === "#" || kc === "@") && s[k + 1] === "{") { sInterp++; k += 2; continue; }
          if (sInterp > 0) {
            if (kc === "{") sInterp++;
            else if (kc === "}") sInterp--;
            k++;
            continue;
          }
          if ((kc === "u" || kc === "U") && (k === 0 || !/[A-Za-z0-9_$-]/.test(s[k - 1])) && /^url\\s*\\(/i.test(s.slice(k, k + 16))) {
            const openP = s.indexOf("(", k + 3);
            const uj = findCssUrlParenClose(s, openP, urlCache, false);
            if (uj !== -1) { k = uj; continue; }
          }
          if (kc === "[") { sBr++; k++; continue; }
          if (kc === "]") { sBr = Math.max(0, sBr - 1); k++; continue; }
          if (kc === "(") { sPar++; k++; continue; }
          if (kc === ")") { sPar = Math.max(0, sPar - 1); k++; continue; }
          if (sBr === 0 && sPar === 0 && (kc === ";" || kc === "{" || kc === "}")) {
            bodyEnd = k;
            stmtEnd = kc === ";" ? k + 1 : k;
            break;
          }
          k++;
        }
        if (bodyEnd > bodyStart) {
          out.push({ start: stmtStart, end: stmtEnd, bodyStart, bodyEnd, body: s.slice(bodyStart, bodyEnd) });
        }
        i = stmtEnd;
        continue;
      }
    }
    i++;
  }
  return out;
}

function parseStaticJsBranchLiteral(branchText) {
  const t = String(branchText || "").trim();
  if (!t) return null;
  const BT = String.fromCharCode(96);
  const decodeJsBranchLitBody = (body, q) => {
    let inner = "";
    for (let i = 0; i < body.length; i++) {
      if (body[i] === "\\\\") {
        if (i + 1 >= body.length) return q !== BT ? null : inner + "\\\\";
        const nc = body[i + 1];
        if (nc === "\\r" && body[i + 2] === "\\n") {
          inner += "\\n";
          i += 2;
          continue;
        }
        if (nc === "\\n") {
          inner += "\\n";
          i++;
          continue;
        }
        const hexEsc = parseJsHexEscapeAt(body, i);
        if (hexEsc) {
          inner += /\\s/.test(hexEsc.ch) ? " " : hexEsc.ch;
          i += hexEsc.len - 1;
          continue;
        }
        inner += nc === "n" || nc === "f" || nc === "v" ? " " : nc === "r" ? "" : nc === "t" ? "\\t" : nc;
        i++;
        continue;
      }
      if (q !== BT && body[i] === q) return null;
      inner += body[i];
    }
    return inner;
  };
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    const inner = decodeJsBranchLitBody(t.slice(1, -1), t[0]);
    return inner === null ? null : { kind: "str", text: inner };
  }
  if (t.startsWith(BT) && t.endsWith(BT) && findTemplateLiteralEnd(t, 0, false) === t.length - 1) {
    let hasInterp = false;
    for (let i = 1; i < t.length - 1; i++) {
      if (t[i] === "\\\\" && i + 1 < t.length - 1) { i++; continue; }
      if (t[i] === "$" && t[i + 1] === "{") { hasInterp = true; break; }
    }
    if (!hasInterp) {
      return { kind: "str", text: decodeJsBranchLitBody(t.slice(1, -1), BT) };
    }
  }
  if (/^[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)%?$/.test(t)) {
    return { kind: "num", text: t };
  }
  return null;
}

function isBranchTextTokenized(unq) {
  const txt = String(unq || "").trim();
  if (!/\\bvar\\(\\s*--/i.test(txt)) return false;
  const bare = replaceBalancedVarCalls(maskCssUrls(txt, false));
  if (/(?<![&\\\\#.])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/.test(bare)) {
    return false;
  }
  return !hasUntokenizedColorFnExpr(txt);
}

function extractJsValueBranches(expr, allowJsx = false) {
  const src = String(expr || "");
  const BT = String.fromCharCode(96);
  const hasCmt = src.includes("/*") || src.includes("//");
  const cmtSpans = [];
  if (hasCmt) {
    let ci = 0;
    let cq = null;
    let cLastSig = "";
    while (ci < src.length) {
      const ch = src[ci];
      if (cq) {
        if (ch === "\\\\" && ci + 1 < src.length) { ci += 2; continue; }
        if (cq === BT && ch === "$" && src[ci + 1] === "{") {
          const be = findBalancedDelimEnd(src, ci + 1, "{", "}", allowJsx);
          if (be !== -1) { ci = be + 1; continue; }
        }
        if (ch === cq || (cq !== BT && ch === "\\n")) {
          cq = null;
          cLastSig = ch;
        }
        ci++;
        continue;
      }
      if (ch === "/" && ci + 1 < src.length && src[ci + 1] === "*") {
        const ce = src.indexOf("*/", ci + 2);
        const endC = ce === -1 ? src.length : ce + 2;
        cmtSpans.push([ci, endC]);
        ci = endC;
        continue;
      }
      if (ch === "/" && ci + 1 < src.length && src[ci + 1] === "/") {
        const nl = src.indexOf("\\n", ci + 2);
        const endL = nl === -1 ? src.length : nl + 1;
        cmtSpans.push([ci, endL]);
        ci = endL;
        continue;
      }
      const reEnd = skipJsRegexLiteral(src, ci, cLastSig, 0, allowJsx);
      if (reEnd !== -1) {
        cLastSig = "/";
        ci = reEnd;
        continue;
      }
      if (allowJsx) {
        const jsxEnd = skipJsxElementInExpr(src, ci, src.length, cLastSig, 0);
        if (jsxEnd !== -1) {
          cLastSig = ">";
          ci = jsxEnd;
          continue;
        }
      }
      if (ch === '"' || ch === "'" || ch === BT) { cq = ch; ci++; continue; }
      if (!/\\s/.test(ch)) cLastSig = ch;
      ci++;
    }
  }
  const findCmtAt = (idx) => {
    let lo = 0;
    let hi = cmtSpans.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const sp = cmtSpans[mid];
      if (idx < sp[0]) hi = mid - 1;
      else if (idx >= sp[1]) lo = mid + 1;
      else return sp;
    }
    return null;
  };
  const skipWsCmtFwd = (fromIdx, limit) => {
    let k = fromIdx;
    while (k < limit) {
      if (/\\s/.test(src[k])) { k++; continue; }
      if (cmtSpans.length > 0) {
        const sp = findCmtAt(k);
        if (sp) { k = Math.min(limit, sp[1]); continue; }
      }
      break;
    }
    return k;
  };
  const trimRightWsAndCmts = (sIdx, eIdx) => {
    let k = eIdx;
    while (k > sIdx) {
      if (/\\s/.test(src[k - 1])) { k--; continue; }
      if (cmtSpans.length > 0) {
        const sp = findCmtAt(k - 1);
        if (sp) { k = Math.max(sIdx, sp[0]); continue; }
      }
      break;
    }
    return k;
  };
  const unwrapRange = (rawS, rawE) => {
    let s0 = skipWsCmtFwd(rawS, rawE);
    let e0 = trimRightWsAndCmts(s0, rawE);
    while (s0 < e0 && src[s0] === "(") {
      const endP = findBalancedDelimEnd(src, s0, "(", ")", allowJsx);
      if (endP === e0 - 1) {
        s0 = skipWsCmtFwd(s0 + 1, endP);
        e0 = trimRightWsAndCmts(s0, endP);
        continue;
      }
      break;
    }
    return [s0, e0];
  };
  const res = { isConditional: false, branches: [], truncated: false };
  const MAX_BRANCH_ITERS = 32768;
  const MAX_BRANCHES = 16384;
  const work = [[0, src.length]];
  let iters = 0;
  while (work.length > 0 && iters < MAX_BRANCH_ITERS && res.branches.length < MAX_BRANCHES) {
    iters++;
    const [rawS, rawE] = work.pop();
    const [s0, e0] = unwrapRange(rawS, rawE);
    if (s0 >= e0) continue;
    let p = 0;
    let b = 0;
    let c = 0;
    let q = null;
    let lastSig = "";
    let ternDepth = 0;
    let firstQ = -1;
    let matchColon = -1;
    const orPositions = [];
    let lastAnd = -1;
    let i = s0;
    while (i < e0) {
      const ch = src[i];
      if (q) {
        if (ch === "\\\\" && i + 1 < e0) { i += 2; continue; }
        if (q === BT && ch === "$" && src[i + 1] === "{") {
          const be = findBalancedDelimEnd(src, i + 1, "{", "}", allowJsx);
          if (be !== -1 && be < e0) { i = be + 1; continue; }
        }
        if (ch === q || (q !== BT && ch === "\\n")) {
          q = null;
          lastSig = ch;
        }
        i++;
        continue;
      }
      if (ch === "/" && i + 1 < e0 && src[i + 1] === "*") {
        const ce = src.indexOf("*/", i + 2);
        i = ce === -1 || ce + 2 > e0 ? e0 : ce + 2;
        continue;
      }
      if (ch === "/" && i + 1 < e0 && src[i + 1] === "/") {
        const nl = src.indexOf("\\n", i + 2);
        i = nl === -1 || nl + 1 > e0 ? e0 : nl + 1;
        continue;
      }
      const reEnd = skipJsRegexLiteral(src, i, lastSig, s0, allowJsx);
      if (reEnd !== -1 && reEnd <= e0) {
        lastSig = "/";
        i = reEnd;
        continue;
      }
      if (allowJsx) {
        const jsxEnd = skipJsxElementInExpr(src, i, e0, lastSig, s0);
        if (jsxEnd !== -1 && jsxEnd <= e0) {
          lastSig = ">";
          i = jsxEnd;
          continue;
        }
      }
      if (ch === '"' || ch === "'" || ch === BT) { q = ch; i++; continue; }
      if (ch === "(") { p++; lastSig = "("; i++; continue; }
      if (ch === ")") { p = Math.max(0, p - 1); lastSig = ")"; i++; continue; }
      if (ch === "[") { b++; lastSig = "["; i++; continue; }
      if (ch === "]") { b = Math.max(0, b - 1); lastSig = "]"; i++; continue; }
      if (ch === "{") { c++; lastSig = "{"; i++; continue; }
      if (ch === "}") { c = Math.max(0, c - 1); lastSig = "}"; i++; continue; }
      if (p === 0 && b === 0 && c === 0) {
        if (ch === "?" && src[i + 1] === "?" && src[i + 2] !== "=") {
          if (ternDepth === 0) orPositions.push(i);
          lastSig = "?";
          i += 2;
          continue;
        }
        if (ch === "?" && src[i + 1] === ".") {
          i += 2;
          continue;
        }
        if (ch === "?") {
          if (firstQ === -1) firstQ = i;
          ternDepth++;
          lastSig = "?";
          i++;
          continue;
        }
        if (ch === ":" && ternDepth > 0) {
          if (ternDepth === 1 && matchColon === -1) {
            matchColon = i;
            break;
          }
          ternDepth--;
          lastSig = ":";
          i++;
          continue;
        }
        if (ternDepth === 0) {
          if (ch === "|" && src[i + 1] === "|" && src[i + 2] !== "=") {
            orPositions.push(i);
            lastSig = "|";
            i += 2;
            continue;
          }
          if (ch === "&" && src[i + 1] === "&" && src[i + 2] !== "=") {
            lastAnd = i;
            lastSig = "&";
            i += 2;
            continue;
          }
        }
      }
      if (!/\\s/.test(ch)) lastSig = ch;
      i++;
    }
    if (firstQ !== -1 && matchColon !== -1) {
      res.isConditional = true;
      work.push([matchColon + 1, e0]);
      work.push([firstQ + 1, matchColon]);
      continue;
    }
    if (orPositions.length > 0) {
      res.isConditional = true;
      let prevEnd = e0;
      for (let oi = orPositions.length - 1; oi >= 0; oi--) {
        const op = orPositions[oi];
        work.push([op + 2, prevEnd]);
        prevEnd = op;
      }
      work.push([s0, prevEnd]);
      continue;
    }
    if (lastAnd !== -1) {
      res.isConditional = true;
      work.push([lastAnd + 2, e0]);
      continue;
    }
    res.branches.push({ text: src.slice(s0, e0), startIdx: s0 });
  }
  if (work.length > 0) {
    res.truncated = true;
    while (work.length > 0) {
      const [rawS, rawE] = work.pop();
      const [s0, e0] = unwrapRange(rawS, rawE);
      if (s0 < e0) res.branches.push({ text: src.slice(s0, e0), startIdx: s0 });
    }
  }
  return res;
}

function resolveDynamicColorFallback(exprSlice) {
  const trimmed = String(exprSlice || "").trim();
  if (!trimmed) return " ";
  if (/^[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)%?$/.test(trimmed)) return " " + trimmed + " ";
  return " var(--_) ";
}
function projectExprChunksPreservingLines(rawSpan, exprSlice, transformChunk, fallbackToken = " ", onCssChunk = null, transformRawTpl = null, allowJsx = false, dropTokenizedBranchesWhenMixed = false) {
  const countNl = (str) => {
    let n = 0;
    for (let ni = 0; ni < str.length; ni++) if (str[ni] === "\\n") n++;
    return n;
  };
  const totalNl = countNl(rawSpan);
  let chunks = extractJsStringChunks(exprSlice, true, onCssChunk, Boolean(transformRawTpl), {
    allowRawLitWaivers: false,
    preserveRawTemplates: Boolean(transformRawTpl),
    allowObjPropTemplates: Boolean(transformRawTpl),
    allowJsx,
  });
  let fallbackTok = fallbackToken;
  if (dropTokenizedBranchesWhenMixed) {
    const branchInfo = extractJsValueBranches(exprSlice, allowJsx);
    if (branchInfo.isConditional && branchInfo.branches.length >= 2) {
      let hasTokenizedStatic = false;
      const keptBranches = [];
      const keptNumerics = [];
      for (const br of branchInfo.branches) {
        const lit = parseStaticJsBranchLiteral(br.text);
        if (lit && lit.kind === "str" && isBranchTextTokenized(lit.text)) {
          hasTokenizedStatic = true;
        } else {
          keptBranches.push(br);
          if (lit && lit.kind === "num") keptNumerics.push(lit.text);
        }
      }
      if (hasTokenizedStatic && keptBranches.length > 0) {
        const rawPrefixNl = rawSpan.slice(0, 2) === "$" + "{" ? countNl(rawSpan.slice(2, rawSpan.indexOf(exprSlice) !== -1 ? rawSpan.indexOf(exprSlice) : 2)) : 0;
        const filteredChunks = [];
        const exprStr = String(exprSlice || "");
        let exprNlOffs = null;
        if (keptBranches.length > 16) {
          exprNlOffs = [];
          for (let ni = 0; ni < exprStr.length; ni++) if (exprStr[ni] === "\\n") exprNlOffs.push(ni);
        }
        const countExprNlBefore = (pos) => {
          if (!exprNlOffs) return countNl(exprStr.slice(0, pos));
          let lo = 0;
          let hi = exprNlOffs.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (exprNlOffs[mid] < pos) lo = mid + 1;
            else hi = mid;
          }
          return lo;
        };
        for (const kb of keptBranches) {
          const brLineDelta = rawPrefixNl + countExprNlBefore(kb.startIdx);
          for (const subCh of extractJsStringChunks(kb.text, true, null, Boolean(transformRawTpl), {
            allowRawLitWaivers: false,
            preserveRawTemplates: Boolean(transformRawTpl),
            allowObjPropTemplates: Boolean(transformRawTpl),
            allowJsx,
          })) {
            filteredChunks.push({ ...subCh, lineDelta: brLineDelta + subCh.lineDelta, srcOff: kb.startIdx + (typeof subCh.srcOff === "number" ? subCh.srcOff : 0) });
          }
        }
        if (filteredChunks.length > 0) {
          chunks = filteredChunks;
        } else if (keptNumerics.length > 0) {
          chunks = [];
          fallbackTok = " " + keptNumerics[0] + " ";
        }
      }
    }
  }
  if (chunks.length === 0) return fallbackTok + "\\n".repeat(totalNl);
  const parts = [];
  let curNl = 0;
  let hasNonWs = false;
  for (const ch of chunks) {
    if (ch.lineDelta > curNl) {
      parts.push("\\n".repeat(ch.lineDelta - curNl));
      curNl = ch.lineDelta;
    }
    const t = ch.isRawTpl && transformRawTpl ? transformRawTpl(ch.text, ch.lineDelta, ch.allowTplWaiver) : transformChunk(ch.text);
    if (t) {
      parts.push(" " + t + " ");
      curNl += countNl(t);
      if (t.trim()) hasNonWs = true;
    }
  }
  if (!hasNonWs) parts.unshift(fallbackTok);
  if (totalNl > curNl) parts.push("\\n".repeat(totalNl - curNl));
  return parts.join("");
}

const maskHexSelectorKeys = (str) =>
  String(str || "").replace(
    /(^|[{,;]\\s*)(\\[\\s*)?(["'\\x60])((?:\\\\.|(?!\\3)[^\\\\\\n])*)\\3(\\s*\\])?(?=\\s*:\\s*(?:\\{|\\[|\\(|(?:async\\s+)?(?:function\\b|[A-Za-z_$][\\w$]*\\s*=>)|[A-Za-z_$][\\w$.]*(?:\\s*<[^\\n>]*>)?\\s*(?:\\x60|\\()|(?:(?:typeof\\s+|!\\s*)*[A-Za-z_$][\\w$.?()\\[\\]]*(?:\\s*(?:===?|!==?|<=?|>=?)\\s*[^,;}\\n?]+)?\\s*(?:\\?|&&|\\|\\||\\?\\?))))/g,
    (full, pre, ob, q, body, cb) => {
      if (Boolean(ob) !== Boolean(cb)) return full;
      return pre + (ob || "") + q + body.replace(/#[0-9a-fA-F]{3,8}\\b/g, (h) => " ".repeat(h.length)) + q + (cb || "");
    }
  );

function extractImportantFromTplCss(innerCss, onNestedCss = null, depth = 0, allowJsx = false) {
  const s = String(innerCss || "");
  const out = [];
  let i = 0;
  let cssQuote = null;
  let srcNl = 0;
  while (i < s.length) {
    const ch = s[i];
    if (cssQuote) {
      if (ch === "\\\\") {
        const escRes = advanceTemplateEscapeInsideQuote(s, i, s.length, cssQuote);
        if (escRes.nextIdx > i) {
          for (let ek = i; ek < escRes.nextIdx; ek++) {
            const ec = s[ek];
            if (ec === "\\n") { srcNl++; out.push("\\n"); }
            else out.push(" ");
          }
          i = escRes.nextIdx;
          continue;
        }
      }
      if (ch === "$" && s[i + 1] === "{") {
        const endE = findBalancedDelimEnd(s, i + 1, "{", "}", allowJsx);
        if (endE !== -1) {
          for (let k = i; k <= endE; k++) {
            if (s[k] === "\\n") { srcNl++; out.push("\\n"); }
            else out.push(" ");
          }
          i = endE + 1;
          continue;
        }
      }
      if (ch === cssQuote || ch === "\\n") {
        cssQuote = null;
        if (ch === "\\n") srcNl++;
        out.push(ch);
      } else {
        out.push(" ");
      }
      i++;
      continue;
    }
    if (ch === "\\\\" && i + 1 < s.length) {
      const advEnd = advanceTemplateEscapeOutsideQuote(s, i, s.length);
      for (let k = i; k < advEnd; k++) {
        if (s[k] === "\\n") srcNl++;
        out.push(s[k]);
      }
      i = advEnd;
      continue;
    }
    if (ch === '"' || ch === "'") {
      cssQuote = ch;
      out.push(ch);
      i++;
      continue;
    }
    if (ch === "$" && s[i + 1] === "{") {
      const endE = findBalancedDelimEnd(s, i + 1, "{", "}", allowJsx);
      if (endE === -1) {
        out.push("$" + "{");
        i += 2;
        continue;
      }
      const nlAtExpr = srcNl;
      const nestedCb = onNestedCss ? (rc, cc, ld) => onNestedCss(rc, cc, nlAtExpr + ld) : null;
      const spanSlice = s.slice(i, endE + 1);
      for (let k = i; k <= endE; k++) if (s[k] === "\\n") srcNl++;
      out.push(
        projectExprChunksPreservingLines(
          spanSlice,
          stripCssCustomPropDefs(s.slice(i + 2, endE), true, true, allowJsx),
          (rawLit) => maskCssQuotedStrings(stripCssCustomPropDefs(stripTokenBlocks(rawLit, true, false), false, false)),
          " var(--_) ",
          nestedCb,
          (rawTplBody, tplDelta, allowW) => {
            const tplBaseDelta = nlAtExpr + tplDelta;
            const decodedTplBody = decodeJsCssTemplateEscapes(rawTplBody, allowJsx);
            const tplCmts = [];
            const onTplCmt = onNestedCss && allowW ? (k, s0, e0, t0) => tplCmts.push({ kind: k, start: s0, end: e0, text: t0 }) : null;
            const stripped = stripTokenBlocks(decodedTplBody, true, true, onTplCmt, allowJsx);
            if (onNestedCss && allowW && tplCmts.length > 0) onNestedCss(decodedTplBody, tplCmts, tplBaseDelta);
            const nonVar = stripCssCustomPropDefs(stripped, false, true, allowJsx);
            const nextCb = onNestedCss && allowW ? (rc, cc, ld) => onNestedCss(rc, cc, tplBaseDelta + ld) : null;
            return depth < 6 ? extractImportantFromTplCss(nonVar, nextCb, depth + 1, allowJsx) : maskCssQuotedStrings(nonVar);
          },
          allowJsx
        )
      );
      i = endE + 1;
      continue;
    }
    if (ch === "\\n") srcNl++;
    out.push(ch);
    i++;
  }
  return out.join("");
}

function extractColorsFromTplCss(innerCss, onNestedCss = null, depth = 0, allowJsx = false) {
  const s = String(innerCss || "");
  const out = [];
  let i = 0;
  let cssQuote = null;
  let brDepth = 0;
  let inBrQuote = false;
  let srcNl = 0;
  while (i < s.length) {
    const ch = s[i];
    if (cssQuote) {
      const qFill = inBrQuote ? "_" : " ";
      if (ch === "\\\\") {
        const escRes = advanceTemplateEscapeInsideQuote(s, i, s.length, cssQuote);
        if (escRes.nextIdx > i) {
          for (let ek = i; ek < escRes.nextIdx; ek++) {
            const ec = s[ek];
            if (ec === "\\n") { srcNl++; brDepth = 0; out.push("\\n"); }
            else out.push(qFill);
          }
          i = escRes.nextIdx;
          continue;
        }
      }
      if (ch === "$" && s[i + 1] === "{") {
        const endE = findBalancedDelimEnd(s, i + 1, "{", "}", allowJsx);
        if (endE !== -1) {
          for (let k = i; k <= endE; k++) {
            if (s[k] === "\\n") { srcNl++; brDepth = 0; out.push("\\n"); }
            else out.push(qFill);
          }
          i = endE + 1;
          continue;
        }
      }
      if (ch === cssQuote || ch === "\\n") {
        if (ch === "\\n") { srcNl++; brDepth = 0; out.push("\\n"); }
        else out.push(inBrQuote ? "_" : ch);
        cssQuote = null;
        inBrQuote = false;
      } else {
        out.push(qFill);
      }
      i++;
      continue;
    }
    if (ch === "\\\\" && i + 1 < s.length) {
      const advEnd = advanceTemplateEscapeOutsideQuote(s, i, s.length);
      for (let k = i; k < advEnd; k++) {
        if (s[k] === "\\n") { srcNl++; brDepth = 0; }
        out.push(s[k]);
      }
      i = advEnd;
      continue;
    }
    if (ch === "[") {
      brDepth++;
      out.push(ch);
      i++;
      continue;
    }
    if (ch === "]") {
      brDepth = Math.max(0, brDepth - 1);
      out.push(ch);
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      cssQuote = ch;
      inBrQuote = brDepth > 0;
      out.push(inBrQuote ? "_" : ch);
      i++;
      continue;
    }
    if (ch === "$" && s[i + 1] === "{") {
      const endE = findBalancedDelimEnd(s, i + 1, "{", "}", allowJsx);
      if (endE === -1) {
        out.push("$" + "{");
        i += 2;
        continue;
      }
      const nlAtExpr = srcNl;
      const nestedCb = onNestedCss ? (rc, cc, ld) => onNestedCss(rc, cc, nlAtExpr + ld) : null;
      const spanSlice = s.slice(i, endE + 1);
      for (let k = i; k <= endE; k++) if (s[k] === "\\n") srcNl++;
      const colorExprSlice = maskHexSelectorKeys(stripCssCustomPropDefs(s.slice(i + 2, endE), true, true, allowJsx));
      out.push(
        projectExprChunksPreservingLines(
          spanSlice,
          colorExprSlice,
          (lit) =>
            maskCssNonColorHashes(
              maskCssQuotedStrings(stripCssCustomPropDefs(stripTokenBlocks(lit, true, false), false, false)),
              false
            ),
          resolveDynamicColorFallback(colorExprSlice),
          nestedCb,
          (rawTplBody, tplDelta, allowW) => {
            const tplBaseDelta = nlAtExpr + tplDelta;
            const decodedTplBody = decodeJsCssTemplateEscapes(rawTplBody, allowJsx);
            const tplCmts = [];
            const onTplCmt = onNestedCss && allowW ? (k, s0, e0, t0) => tplCmts.push({ kind: k, start: s0, end: e0, text: t0 }) : null;
            const stripped = stripTokenBlocks(decodedTplBody, true, true, onTplCmt, allowJsx);
            if (onNestedCss && allowW && tplCmts.length > 0) onNestedCss(decodedTplBody, tplCmts, tplBaseDelta);
            const nonVar = stripCssCustomPropDefs(stripped, false, true, allowJsx);
            const nextCb = onNestedCss && allowW ? (rc, cc, ld) => onNestedCss(rc, cc, tplBaseDelta + ld) : null;
            return depth < 6
              ? maskCssUrls(extractColorsFromTplCss(maskCssNonColorHashes(nonVar, true, allowJsx), nextCb, depth + 1, allowJsx), true, allowJsx)
              : maskCssNonColorHashes(maskCssUrls(nonVar, true, allowJsx), true, allowJsx);
          },
          allowJsx,
          true
        )
      );
      i = endE + 1;
      continue;
    }
    if (ch === "\\n") srcNl++;
    out.push(ch);
    i++;
  }
  return out.join("");
}

function stripSvelteQuotedStyleForColors(attrCss) {
  const s = String(attrCss || "");
  const out = [];
  let i = 0;
  let cssQuote = null;
  while (i < s.length) {
    const ch = s[i];
    if (cssQuote) {
      if (ch === "\\\\" && i + 1 < s.length) {
        out.push(s[i + 1] === "\\n" ? "\\n" : "  ");
        i += 2;
        continue;
      }
      if (ch === "{") {
        const endB = findBalancedDelimEnd(s, i, "{", "}");
        if (endB !== -1) {
          for (let k = i; k <= endB; k++) out.push(s[k] === "\\n" ? "\\n" : " ");
          i = endB + 1;
          continue;
        }
      }
      if (ch === cssQuote || ch === "\\n") {
        cssQuote = null;
        out.push(ch);
      } else {
        out.push(" ");
      }
      i++;
      continue;
    }
    if (ch === "\\\\" && i + 1 < s.length) {
      out.push(ch, s[i + 1]);
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      cssQuote = ch;
      out.push(ch);
      i++;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const cEnd = s.indexOf("*/", i + 2);
      const stop = cEnd === -1 ? s.length : cEnd + 2;
      out.push(" ");
      for (let k = i; k < stop; k++) if (s[k] === "\\n") out.push("\\n");
      i = stop;
      continue;
    }
    if (ch === "{") {
      const endB = findBalancedDelimEnd(s, i, "{", "}");
      if (endB !== -1) {
        out.push("{" + stripComments(s.slice(i + 1, endB), false, true, true, false) + "}");
        i = endB + 1;
        continue;
      }
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

function stripStaticCssInSvelteQuoted(attrCss) {
  const s = stripSvelteQuotedStyleForColors(attrCss);
  const chars = s.split("");
  let i = 0;
  let cssQuote = null;
  while (i < s.length) {
    const ch = s[i];
    if (cssQuote) {
      if (ch === "\\\\" && i + 1 < s.length) { i += 2; continue; }
      if (ch === "{") {
        const endB = findBalancedDelimEnd(s, i, "{", "}");
        if (endB !== -1) { i = endB + 1; continue; }
      }
      if (ch === cssQuote || ch === "\\n") cssQuote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") { cssQuote = ch; i++; continue; }
    if (ch === "{") {
      const endB = findBalancedDelimEnd(s, i, "{", "}");
      if (endB !== -1) { i = endB + 1; continue; }
    }
    if (ch === "-" && s[i + 1] === "-") {
      const prev = i > 0 ? s[i - 1] : "";
      if (!/[a-zA-Z0-9_.&#:-]/.test(prev)) {
        const dm = /^--[a-zA-Z0-9_-]+\\s*:(?!:)/.exec(s.slice(i, i + 128));
        if (dm) {
          let j = i + dm[0].length;
          let pD = 0;
          let declQ = null;
          let stop = s.length;
          while (j < s.length) {
            const dc = s[j];
            if (declQ) {
              if (dc === "\\\\" && j + 1 < s.length) { j += 2; continue; }
              if (dc === "{") {
                const endB = findBalancedDelimEnd(s, j, "{", "}");
                if (endB !== -1) { j = endB + 1; continue; }
              }
              if (dc === declQ || dc === "\\n") declQ = null;
              j++;
              continue;
            }
            if (dc === "{") {
              const endB = findBalancedDelimEnd(s, j, "{", "}");
              if (endB !== -1) { j = endB + 1; continue; }
            }
            if (dc === '"' || dc === "'") { declQ = dc; j++; continue; }
            if (dc === "(") pD++;
            else if (dc === ")") pD = Math.max(0, pD - 1);
            else if (dc === ";" && pD === 0) { stop = j + 1; break; }
            j++;
          }
          maskRange(chars, i, stop);
          i = stop;
          continue;
        }
      }
    }
    i++;
  }
  return chars.join("");
}

function extractImportantFromSvelteQuoted(attrCss) {
  const s = String(attrCss || "");
  const out = [];
  let i = 0;
  let last = 0;
  while (i < s.length) {
    if (s[i] === "{") {
      const endB = findBalancedDelimEnd(s, i, "{", "}");
      if (endB === -1) break;
      out.push(s.slice(last, i));
      out.push(
        projectExprChunksPreservingLines(
          s.slice(i, endB + 1),
          s.slice(i + 1, endB),
          (txt) => maskCssQuotedStrings(stripCssCustomPropDefs(txt, false, false)),
          " "
        )
      );
      i = endB + 1;
      last = i;
      continue;
    }
    i++;
  }
  out.push(s.slice(last));
  return out.join("");
}

function extractColorsFromSvelteQuoted(attrCss) {
  const s = String(attrCss || "");
  const out = [];
  let i = 0;
  let cssQuote = null;
  while (i < s.length) {
    const ch = s[i];
    if (cssQuote) {
      if (ch === "\\\\" && i + 1 < s.length) {
        out.push(s[i + 1] === "\\n" ? "\\n" : "  ");
        i += 2;
        continue;
      }
      if (ch === "{") {
        const endB = findBalancedDelimEnd(s, i, "{", "}");
        if (endB !== -1) {
          for (let k = i; k <= endB; k++) out.push(s[k] === "\\n" ? "\\n" : " ");
          i = endB + 1;
          continue;
        }
      }
      if (ch === cssQuote || ch === "\\n") {
        cssQuote = null;
        out.push(ch);
      } else {
        out.push(" ");
      }
      i++;
      continue;
    }
    if (ch === "\\\\" && i + 1 < s.length) {
      out.push(ch, s[i + 1]);
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      cssQuote = ch;
      out.push(ch);
      i++;
      continue;
    }
    if (ch === "{") {
      const endB = findBalancedDelimEnd(s, i, "{", "}");
      if (endB !== -1) {
        const svelteExprSlice = s.slice(i + 1, endB);
        out.push(
          projectExprChunksPreservingLines(
            s.slice(i, endB + 1),
            svelteExprSlice,
            (txt) => maskCssQuotedStrings(stripCssCustomPropDefs(txt, false, false)),
            resolveDynamicColorFallback(svelteExprSlice)
          )
        );
        i = endB + 1;
        continue;
      }
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

function findStyleTagClose(src, bodyStart, isScss = false, isJsxStyle = false, caseSensitive = false) {
  const s = String(src || "");
  const BT = String.fromCharCode(96);
  const closeRe = caseSensitive ? /^<\\/style\\s*>/ : /^<\\/style\\s*>/i;
  let i = bodyStart;
  let q = null;
  let fallbackClose = null;
  let tailBuf = "";
  const pushTail = (ch) => {
    tailBuf = tailBuf.length >= 64 ? tailBuf.slice(-48) + ch : tailBuf + ch;
  };
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (q) {
      if (ch === "\\\\" && i + 1 < s.length) { pushTail("  "); i += 2; continue; }
      if (ch === q || ch === "\\n") q = null;
      pushTail(ch);
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      const cEnd = s.indexOf("*/", i + 2);
      if (!isJsxStyle) {
        const closeAnyRe = caseSensitive ? /<\\/style\\s*>/ : /<\\/style\\s*>/i;
        const limit = cEnd === -1 ? s.length : cEnd;
        const cm = closeAnyRe.exec(s.slice(i + 2, limit));
        if (cm) {
          const closeStart = i + 2 + cm.index;
          const hit = { closeStart, closeEnd: closeStart + cm[0].length, closeText: cm[0] };
          if (cEnd === -1 || /<style(?=[\\s/>])|\\/\\*/i.test(s.slice(hit.closeEnd, cEnd))) return hit;
          if (!fallbackClose) fallbackClose = hit;
        }
      }
      if (cEnd === -1) return fallbackClose;
      pushTail(" ");
      i = cEnd + 2;
      continue;
    }
    if (isScss && ch === "/" && next === "/") {
      const prev = i > bodyStart ? s[i - 1] : "";
      const isUrlSchemeBefore =
        prev === ":" &&
        /(?:^|[^\\w$-])(?:https?|wss?|ftps?|blob|data|s3|gs|git|ssh):$/i.test(s.slice(Math.max(bodyStart, i - 24), i)) &&
        /^\\/\\/[A-Za-z0-9._~[\\]-]/.test(s.slice(i, i + 32));
      const isProtoUrl = /(?:^|[^A-Za-z0-9_$-])url\\(\\s*$/i.test(tailBuf);
      if (!isUrlSchemeBefore && !isProtoUrl) {
        const eol = s.indexOf("\\n", i + 2);
        const lineEnd = eol === -1 ? s.length : eol;
        const closeLineRe = caseSensitive ? /<\\/style\\s*>/ : /<\\/style\\s*>/i;
        const closeInLine = closeLineRe.exec(s.slice(i + 2, lineEnd));
        if (closeInLine) {
          const closeStart = i + 2 + closeInLine.index;
          return { closeStart, closeEnd: closeStart + closeInLine[0].length, closeText: closeInLine[0] };
        }
        if (eol === -1) return fallbackClose;
        pushTail("\\n");
        i = eol + 1;
        continue;
      }
    }
    if (isJsxStyle && ch === "{") {
      const bEnd = findBalancedBraceEnd(s, i);
      if (bEnd !== -1) { pushTail(" "); i = bEnd + 1; continue; }
    }
    if (isJsxStyle && ch === BT) {
      const btEnd = findTemplateLiteralEnd(s, i);
      if (btEnd !== -1) { pushTail(" "); i = btEnd + 1; continue; }
    }
    if (ch === "\\\\" && i + 1 < s.length) { pushTail("  "); i += 2; continue; }
    if (ch === '"' || ch === "'") { q = ch; pushTail(ch); i++; continue; }
    if (ch === "<" && next === "/") {
      const cm = closeRe.exec(s.slice(i, i + 20));
      if (cm) return { closeStart: i, closeEnd: i + cm[0].length, closeText: cm[0] };
    }
    pushTail(ch);
    i++;
  }
  return fallbackClose;
}

function findOpenStyleTagEnd(src, tagStart, allowStyleTagBraceExprs = true) {
  let k = tagStart + 6;
  let q = null;
  while (k < src.length) {
    const c = src[k];
    if (q) {
      if (c === q) q = null;
      k++;
      continue;
    }
    if (c === '"' || c === "'") { q = c; k++; continue; }
    if (allowStyleTagBraceExprs && c === "{") {
      const be = findBalancedBraceEnd(src, k);
      if (be !== -1) { k = be + 1; continue; }
    }
    if (c === ">") {
      let p = k - 1;
      while (p > tagStart && /\\s/.test(src[p])) p--;
      return { tagEnd: k + 1, selfClosing: src[p] === "/" };
    }
    if (c === "<") return null;
    k++;
  }
  return null;
}

function stripCommentsInSvgStyleTags(svgSeg, isSvelte, isMarkupSfc, ext) {
  const s = String(svgSeg || "");
  const BT = String.fromCharCode(96);
  const lowerExt = String(ext || "").toLowerCase();
  const isHtmlOnly = lowerExt === ".html" || lowerExt === ".htm";
  const allowBraces = isSvelte || lowerExt === ".astro" || !isMarkupSfc;
  const isJsxStyle = !isMarkupSfc;
  const openStyleRe = isHtmlOnly ? /<style(?=[\\s>/])/gi : /<style(?=[\\s>/])/g;
  const out = [];
  let lastOut = 0;
  let osm;
  while ((osm = openStyleRe.exec(s)) !== null) {
    const openInfo = findOpenStyleTagEnd(s, osm.index, allowBraces);
    if (!openInfo || openInfo.selfClosing) {
      openStyleRe.lastIndex = openInfo ? openInfo.tagEnd : osm.index + 6;
      continue;
    }
    const oTag = s.slice(osm.index, openInfo.tagEnd);
    const isScssSvg = isScssStyleLang(getOpenTagAttrValue(oTag, "lang"));
    const closeInfo = findStyleTagClose(s, openInfo.tagEnd, isScssSvg, isJsxStyle, !isHtmlOnly);
    if (!closeInfo) {
      openStyleRe.lastIndex = s.length;
      break;
    }
    const body = s.slice(openInfo.tagEnd, closeInfo.closeStart);
    let cleanBody;
    if (!isJsxStyle || !body.trim().startsWith("{")) {
      cleanBody = maskCssNonColorHashes(stripComments(body, true, isScssSvg, false, false), false);
    } else {
      const jsCleaned = stripComments(body, false, true, true, false);
      const chunks = [];
      let ki = 0;
      let segStart = 0;
      let lastSig = "";
      const parenStack = [];
      while (ki < jsCleaned.length) {
        const ch = jsCleaned[ki];
        if (ch === "/") {
          const reEnd = skipJsRegexLiteral(jsCleaned, ki, lastSig, 0);
          if (reEnd !== -1) {
            lastSig = "/";
            ki = reEnd;
            continue;
          }
        }
        if (ch === '"' || ch === "'") {
          let qe = ki + 1;
          while (qe < jsCleaned.length) {
            if (jsCleaned[qe] === "\\\\" && qe + 1 < jsCleaned.length) { qe += 2; continue; }
            if (jsCleaned[qe] === ch || jsCleaned[qe] === "\\n") break;
            qe++;
          }
          if (qe < jsCleaned.length && jsCleaned[qe] === ch) {
            chunks.push(jsCleaned.slice(segStart, ki + 1));
            chunks.push(maskCssNonColorHashes(stripComments(jsCleaned.slice(ki + 1, qe), true, isScssSvg, false, false), false));
            chunks.push(ch);
            ki = qe + 1;
            segStart = ki;
            lastSig = ch;
            continue;
          }
        }
        if (ch === BT) {
          const btEnd = findTemplateLiteralEnd(jsCleaned, ki);
          if (btEnd !== -1) {
            chunks.push(jsCleaned.slice(segStart, ki + 1));
            chunks.push(maskCssNonColorHashes(stripComments(jsCleaned.slice(ki + 1, btEnd), true, isScssSvg, true, false), true));
            chunks.push(BT);
            ki = btEnd + 1;
            segStart = ki;
            lastSig = BT;
            continue;
          }
        }
        if (ch === "(") {
          parenStack.push(isCtrlParenBefore(jsCleaned.slice(Math.max(0, ki - 512), ki)));
          lastSig = "(";
        } else if (ch === ")") {
          lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        } else if (!/\\s/.test(ch)) {
          lastSig = ch === ">" && ki > 0 && jsCleaned[ki - 1] === "=" ? "=>" : ch;
        }
        ki++;
      }
      if (segStart < jsCleaned.length) chunks.push(jsCleaned.slice(segStart));
      cleanBody = chunks.join("");
    }
    out.push(s.slice(lastOut, openInfo.tagEnd), cleanBody, closeInfo.closeText);
    lastOut = closeInfo.closeEnd;
    openStyleRe.lastIndex = closeInfo.closeEnd;
  }
  if (lastOut === 0) return s;
  out.push(s.slice(lastOut));
  return out.join("");
}

function findScriptCloseRaw(src, bodyStart) {
  const s = String(src || "");
  const BT = String.fromCharCode(96);
  let i = bodyStart;
  let q = null;
  let lastSig = "";
  const tplExprStack = [];
  const parenStack = [];
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (q) {
      if (ch === "\\\\" && i + 1 < s.length) {
        i += 2;
        continue;
      }
      if (q === BT && ch === "$" && next === "{") {
        tplExprStack.push(0);
        q = null;
        lastSig = "{";
        i += 2;
        continue;
      }
      if (ch === q || (q !== BT && ch === "\\n")) {
        q = null;
        lastSig = ch;
      }
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      const ce = s.indexOf("*/", i + 2);
      if (ce === -1) return null;
      i = ce + 2;
      continue;
    }
    if (ch === "/" && next === "/") {
      const eol = s.indexOf("\\n", i + 2);
      const lineEnd = eol === -1 ? s.length : eol;
      const closeInLine = /<\\/script\\s*>/i.exec(s.slice(i + 2, lineEnd));
      if (closeInLine) {
        const closeStart = i + 2 + closeInLine.index;
        return { closeStart, closeEnd: closeStart + closeInLine[0].length, closeText: closeInLine[0] };
      }
      if (eol === -1) return null;
      i = eol + 1;
      lastSig = "";
      continue;
    }
    if (ch === "/") {
      const reEnd = skipJsRegexLiteral(s, i, lastSig, bodyStart);
      if (reEnd !== -1) {
        i = reEnd;
        lastSig = "/";
        continue;
      }
    }
    if (ch === '"' || ch === "'" || ch === BT) {
      q = ch;
      lastSig = ch;
      i++;
      continue;
    }
    if (ch === "(") {
      parenStack.push(isCtrlParenBefore(s.slice(Math.max(bodyStart, i - 512), i)));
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
      if (tplExprStack.length > 0) tplExprStack[tplExprStack.length - 1]++;
      lastSig = "{";
      i++;
      continue;
    }
    if (ch === "}") {
      if (tplExprStack.length > 0) {
        if (tplExprStack[tplExprStack.length - 1] === 0) {
          tplExprStack.pop();
          q = BT;
          i++;
          continue;
        }
        tplExprStack[tplExprStack.length - 1]--;
      }
      lastSig = "}";
      i++;
      continue;
    }
    if (ch === "<" && next === "/") {
      const cm = /^<\\/script\\s*>/i.exec(s.slice(i, i + 20));
      if (cm) return { closeStart: i, closeEnd: i + cm[0].length, closeText: cm[0] };
    }
    if (!/\\s/.test(ch)) {
      lastSig = ch === ">" && i > bodyStart && s[i - 1] === "=" ? "=>" : ch;
    }
    i++;
  }
  return null;
}

function findRcdataTagClose(src, bodyStart, tagLower, caseInsensitive = true) {
  const s = String(src || "");
  const cleanTag = String(tagLower || "").toLowerCase();
  if (cleanTag !== "title" && cleanTag !== "textarea") return null;
  const re = new RegExp("</" + cleanTag + "(?:[\\\\s/][^>]*)?>", caseInsensitive ? "gi" : "g");
  re.lastIndex = Math.max(0, bodyStart);
  const m = re.exec(s);
  if (!m) return null;
  return { closeStart: m.index, closeEnd: m.index + m[0].length, closeText: m[0] };
}

function splitAstroFrontmatter(src) {
  const s = String(src || "");
  const BT = String.fromCharCode(96);
  const m = /^(\\s*---[ \\t]*(?:\\n|$))/.exec(s);
  if (!m) return null;
  const openEnd = m[0].length;
  let i = openEnd;
  let q = null;
  let lastSig = "";
  const parenStack = [];
  while (i < s.length) {
    const ch = s[i];
    if (q) {
      if (ch === "\\\\" && i + 1 < s.length) { i += 2; continue; }
      if (q === BT && ch === "$" && s[i + 1] === "{") {
        const be = findBalancedBraceEnd(s, i + 1);
        if (be !== -1) { i = be + 1; continue; }
      }
      if (ch === q || (q !== BT && ch === "\\n")) {
        q = null;
        lastSig = ch;
      }
      i++;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const cEnd = s.indexOf("*/", i + 2);
      i = cEnd === -1 ? s.length : cEnd + 2;
      continue;
    }
    if (ch === "/" && s[i + 1] === "/") {
      const eol = s.indexOf("\\n", i + 2);
      i = eol === -1 ? s.length : eol + 1;
      continue;
    }
    const reEnd = skipJsRegexLiteral(s, i, lastSig, openEnd);
    if (reEnd !== -1) {
      lastSig = "/";
      i = reEnd;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === BT) { q = ch; i++; continue; }
    if ((i === openEnd || s[i - 1] === "\\n") && s.startsWith("---", i)) {
      const rest = s.slice(i + 3, i + 32);
      if (/^[ \\t]*(?:\\n|$)/.test(rest)) {
        const nl = /^[ \\t]*\\n/.exec(rest);
        return { openEnd, closeStart: i, closeEnd: i + 3 + (nl ? nl[0].length : 0) };
      }
    }
    if (ch === "(") {
      parenStack.push(isCtrlParenBefore(s.slice(Math.max(openEnd, i - 512), i)));
      lastSig = "(";
    } else if (ch === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
    } else if (!/\\s/.test(ch)) {
      lastSig = ch;
    }
    i++;
  }
  return null;
}

function computeMarkupRegions(src, isMarkupSfc = false, ext = "") {
  const s = String(src || "");
  const BT = String.fromCharCode(96);
  const spans = [];
  const openTags = [];
  const proseSpans = [];
  const scanRange = (initStart, initEnd, initSig = "", initTrackJsx = false) => {
    const work = [];
    if (initStart < initEnd) work.push([initStart, initEnd, initSig, initTrackJsx]);
    while (work.length > 0) {
      const [startIdx, endIdx, rangeInitSig, trackJsx] = work.pop();
      let i = startIdx;
      let lastSig = rangeInitSig;
      const parenStack = [];
      const stack = [];
      const braceIndices = [];
      const parenIndices = [];
      const jsxTagIndices = new Map();
      let proseStart = -1;
      const trimDeadTop = () => {
        while (stack.length > 0 && !stack[stack.length - 1].alive) stack.pop();
      };
      const top = () => {
        trimDeadTop();
        return stack.length > 0 ? stack[stack.length - 1] : null;
      };
      const topAliveIdx = (idxList) => {
        while (idxList && idxList.length > 0) {
          const idx = idxList[idxList.length - 1];
          if (idx < stack.length && stack[idx].alive) return idx;
          idxList.pop();
        }
        return -1;
      };
      const pushBrace = () => {
        trimDeadTop();
        const idx = stack.length;
        stack.push({ kind: "brace", tag: "", alive: true });
        braceIndices.push(idx);
      };
      const pushParen = () => {
        trimDeadTop();
        const idx = stack.length;
        stack.push({ kind: "paren", tag: "", alive: true });
        parenIndices.push(idx);
      };
      const pushJsx = (tag) => {
        trimDeadTop();
        const idx = stack.length;
        stack.push({ kind: "jsx", tag, alive: true });
        let arr = jsxTagIndices.get(tag);
        if (!arr) {
          arr = [];
          jsxTagIndices.set(tag, arr);
        }
        arr.push(idx);
      };
      const popKindIndex = (idxList) => {
        const idx = topAliveIdx(idxList);
        if (idx !== -1) {
          stack[idx].alive = false;
          idxList.pop();
          trimDeadTop();
        }
      };
      const flushProse = (pos) => {
        if (proseStart !== -1 && pos > proseStart) proseSpans.push([proseStart, pos]);
        proseStart = -1;
      };
      while (i < endIdx) {
        const t = top();
        if (trackJsx && t && t.kind === "jsx") {
          if (s[i] === "<") {
            if (s.startsWith("</>", i)) {
              flushProse(i);
              const barrier = Math.max(topAliveIdx(braceIndices), topAliveIdx(parenIndices));
              const fragList = jsxTagIndices.get("");
              const fragIdx = topAliveIdx(fragList);
              if (fragIdx > barrier) {
                stack[fragIdx].alive = false;
                fragList.pop();
                trimDeadTop();
              }
              i += 3;
              lastSig = ">";
              proseStart = top()?.kind === "jsx" ? i : -1;
              continue;
            }
            const cm = /^<\\/([A-Za-z][A-Za-z0-9_.:-]*)\\s*>/.exec(s.slice(i, Math.min(endIdx, i + 64)));
            if (cm) {
              flushProse(i);
              const closeTag = cm[1].toLowerCase();
              const barrier = Math.max(topAliveIdx(braceIndices), topAliveIdx(parenIndices));
              const ti = topAliveIdx(jsxTagIndices.get(closeTag));
              if (ti > barrier) {
                while (stack.length > ti) {
                  const popped = stack.pop();
                  popped.alive = false;
                }
              }
              i += cm[0].length;
              lastSig = ">";
              proseStart = top()?.kind === "jsx" ? i : -1;
              continue;
            }
            const openTag = parseJsxOpenTagAt(s, i, 0, endIdx);
            if (openTag && openTag.end <= endIdx) {
              flushProse(i);
              openTags.push(openTag);
              for (const as of openTag.attrStrSpans) spans.push(as);
              for (let ei = openTag.exprSpans.length - 1; ei >= 0; ei--) {
                const [es, ee] = openTag.exprSpans[ei];
                if (es < ee) work.push([es, ee, "{", true]);
              }
              const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && GUARDRAIL_VOID_HTML_TAGS.has(openTag.tag);
              if (!openTag.selfClosing && !isVoidHtml) pushJsx(openTag.tag);
              i = openTag.end;
              lastSig = ">";
              proseStart = i;
              continue;
            }
          } else if (s[i] === "{") {
            flushProse(i);
            pushBrace();
            lastSig = "{";
            i++;
            continue;
          }
          i++;
          continue;
        }
        const ch = s[i];
        const next = i + 1 < endIdx ? s[i + 1] : "";
        if (ch === "/" && next === "*") {
          const cEnd = s.indexOf("*/", i + 2);
          if (cEnd === -1 || cEnd >= endIdx) break;
          i = cEnd + 2;
          continue;
        }
        if (ch === "/" && next === "/") {
          while (i < endIdx && s[i] !== "\\n") i++;
          continue;
        }
        const reEnd = skipJsRegexLiteral(s, i, lastSig, startIdx);
        if (reEnd !== -1 && reEnd <= endIdx) { spans.push([i, reEnd]); lastSig = "/"; i = reEnd; continue; }
        if (trackJsx && ch === "<") {
          if (isJsxStartAllowedAt(s, i, lastSig, startIdx)) {
            const openTag = parseJsxOpenTagAt(s, i, 0, endIdx);
            if (openTag && openTag.end <= endIdx) {
              openTags.push(openTag);
              for (const as of openTag.attrStrSpans) spans.push(as);
              for (let ei = openTag.exprSpans.length - 1; ei >= 0; ei--) {
                const [es, ee] = openTag.exprSpans[ei];
                if (es < ee) work.push([es, ee, "{", true]);
              }
              const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && GUARDRAIL_VOID_HTML_TAGS.has(openTag.tag);
              if (!openTag.selfClosing && !isVoidHtml) {
                pushJsx(openTag.tag);
                proseStart = openTag.end;
              }
              i = openTag.end;
              lastSig = ">";
              continue;
            }
          }
        }
        if (ch === BT) {
          const isCssTag = /\\b(?:css|createGlobalStyle|keyframes|styled(?:\\.[A-Za-z0-9_]+|\\s*\\[\\s*(?:"[^"]*"|'[^']*')\\s*\\])?)$/.test(
            s.slice(Math.max(startIdx, i - 48), i).trimEnd()
          );
          let tk = i + 1;
          let segStart = tk;
          let closedBt = false;
          const localBtSpans = [];
          const localInterpRanges = [];
          while (tk < endIdx) {
            if (s[tk] === "\\\\" && tk + 1 < endIdx) { tk += 2; continue; }
            if (s[tk] === "$" && tk + 1 < endIdx && s[tk + 1] === "{") {
              if (!isCssTag && tk > segStart) localBtSpans.push([segStart - 1, tk]);
              const be = findBalancedBraceEnd(s, tk + 1, trackJsx);
              if (be === -1 || be >= endIdx) {
                tk += 2;
                segStart = tk;
                continue;
              }
              if (tk + 2 < be) localInterpRanges.push([tk + 2, be]);
              tk = be + 1;
              segStart = tk;
              continue;
            }
            if (s[tk] === BT) {
              if (!isCssTag && tk > segStart) localBtSpans.push([segStart - 1, tk + 1]);
              tk++;
              closedBt = true;
              break;
            }
            tk++;
          }
          if (closedBt) {
            for (const sp of localBtSpans) spans.push(sp);
            for (let li = localInterpRanges.length - 1; li >= 0; li--) {
              const [ls0, le0] = localInterpRanges[li];
              work.push([ls0, le0, "{", trackJsx]);
            }
            lastSig = BT;
            i = tk;
          } else {
            lastSig = BT;
            i++;
          }
          continue;
        }
        if (ch === '"' || ch === "'") {
          const prev = i > 0 ? s[i - 1] : "";
          const nxt = i + 1 < endIdx ? s[i + 1] : "";
          const isJsKwBefore =
            ch === "'" &&
            /(?:^|[^A-Za-z0-9_$])(?:return|in|of|case|throw|typeof|void|delete|else|do|await|yield|as|from|import|export|extends|satisfies|new|default|keyof)$/.test(
              s.slice(Math.max(startIdx, i - 24), i)
            );
          if (ch === "'" && !isJsKwBefore && /[A-Za-z0-9]/.test(prev) && /[A-Za-z]/.test(nxt)) {
            lastSig = ch;
            i++;
            continue;
          }
          let k = i + 1;
          let closedSameLine = false;
          while (k < endIdx) {
            if (s[k] === "\\\\" && k + 1 < endIdx) { k += 2; continue; }
            if (s[k] === "\\n") break;
            if (s[k] === ch) { closedSameLine = true; k++; break; }
            k++;
          }
          if (closedSameLine) {
            spans.push([i, k]);
            lastSig = ch;
            i = k;
            continue;
          }
        }
        if (ch === "{") {
          if (trackJsx) pushBrace();
          lastSig = "{";
        } else if (ch === "}") {
          if (trackJsx) {
            popKindIndex(braceIndices);
            proseStart = top()?.kind === "jsx" ? i + 1 : -1;
          }
          lastSig = "}";
        } else if (ch === "(") {
          parenStack.push(isCtrlParenBefore(s.slice(Math.max(startIdx, i - 512), i)));
          if (trackJsx) pushParen();
          lastSig = "(";
        } else if (ch === ")") {
          if (trackJsx) popKindIndex(parenIndices);
          lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        } else if (!/\\s/.test(ch)) {
          lastSig = ch === ">" && i > startIdx && s[i - 1] === "=" ? "=>" : ch;
        }
        i++;
      }
      if (trackJsx && top()?.kind === "jsx") flushProse(endIdx);
    }
  };
  if (isMarkupSfc) {
    const lowerExt = String(ext || "").toLowerCase();
    const isHtmlOnlyExt = lowerExt === ".html" || lowerExt === ".htm" || lowerExt === "";
    const isVueMarkup = lowerExt === ".vue";
    const isAstroMarkup = lowerExt === ".astro";
    const isBraceMarkup = lowerExt === ".svelte" || isAstroMarkup;
    const isQuotedAttrBraceMarkup = lowerExt === ".svelte";
    let i = 0;
    let proseStart = 0;
    if (isAstroMarkup) {
      const fm = splitAstroFrontmatter(s);
      if (fm) {
        scanRange(fm.openEnd, fm.closeStart, "", false);
        i = fm.closeEnd;
        proseStart = fm.closeEnd;
      }
    }
    const flushProse = (pos) => {
      if (proseStart !== -1 && pos > proseStart) proseSpans.push([proseStart, pos]);
      proseStart = -1;
    };
    while (i < s.length) {
      if (s.startsWith("<!--", i)) {
        flushProse(i);
        const end = findHtmlCommentClose(s, i);
        i = end === -1 ? s.length : end;
        proseStart = i;
        continue;
      }
      if (isVueMarkup && s.startsWith("{{", i)) {
        const innerEnd = findBalancedBraceEnd(s, i + 1);
        if (innerEnd !== -1 && s[innerEnd + 1] === "}") {
          flushProse(i);
          scanRange(i + 2, innerEnd, "{", false);
          i = innerEnd + 2;
          proseStart = i;
          continue;
        }
      }
      if (isBraceMarkup && s[i] === "{") {
        const bEnd = findBalancedBraceEnd(s, i, isAstroMarkup);
        if (bEnd !== -1) {
          flushProse(i);
          scanRange(i + 1, bEnd, "{", isAstroMarkup);
          i = bEnd + 1;
          proseStart = i;
          continue;
        }
      }
      if (s[i] === "<" && s[i + 1] === "/") {
        const cm = /^<\\/[A-Za-z][A-Za-z0-9_.:-]*\\s*>/.exec(s.slice(i, i + 80));
        if (cm) {
          flushProse(i);
          i += cm[0].length;
          proseStart = i;
          continue;
        }
      }
      if (s[i] === "<" && /[A-Za-z]/.test(s[i + 1] || "")) {
        const om = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\\s/>])/.exec(s.slice(i, i + 64));
        if (om) {
          const tagName = om[1];
          const tagLower = tagName.toLowerCase();
          let j = i + om[0].length;
          let q = null;
          let qStart = -1;
          let inBrackQ = false;
          let brackDepth = 0;
          let sawEq = false;
          let validTag = false;
          const localSpans = [];
          const localExprs = [];
          while (j < s.length) {
            const c = s[j];
            if (q) {
              if (inBrackQ && c === "\\\\" && j + 1 < s.length) { j += 2; continue; }
              if (isQuotedAttrBraceMarkup && !inBrackQ && c === "{") {
                const bEnd = findBalancedBraceEnd(s, j);
                if (bEnd !== -1) { j = bEnd + 1; continue; }
              }
              if (c === q) {
                if (!inBrackQ && qStart !== -1) localSpans.push([qStart, j + 1]);
                q = null;
                qStart = -1;
                inBrackQ = false;
              }
              j++;
              continue;
            }
            if (c === "[") {
              brackDepth++;
              sawEq = false;
            } else if (c === "]") {
              brackDepth = Math.max(0, brackDepth - 1);
              sawEq = false;
            } else if (c === "=" && brackDepth === 0) {
              sawEq = true;
            } else if (c === '"' || c === "'") {
              if (brackDepth > 0) {
                q = c;
                inBrackQ = true;
                sawEq = false;
              } else if (!sawEq) {
                validTag = false;
                break;
              } else {
                q = c;
                qStart = j;
                inBrackQ = false;
                sawEq = false;
              }
            } else if (isBraceMarkup && brackDepth === 0 && c === "{") {
              const bEnd = findBalancedBraceEnd(s, j, isAstroMarkup);
              if (bEnd !== -1) {
                localExprs.push([j + 1, bEnd]);
                sawEq = false;
                j = bEnd + 1;
                continue;
              }
            } else if (c === "<" && brackDepth === 0) {
              validTag = false;
              break;
            } else if (c === ">" && brackDepth === 0) {
              validTag = true;
              break;
            } else if (!/\\s/.test(c)) {
              sawEq = false;
            }
            j++;
          }
          if (validTag) {
            flushProse(i);
            for (const sp of localSpans) spans.push(sp);
            for (const [es, ee] of localExprs) scanRange(es, ee, "{", isAstroMarkup);
            let p = j - 1;
            while (p > i && /\\s/.test(s[p])) p--;
            const selfClose = s[p] === "/";
            const tagEnd = j + 1;
            openTags.push({ start: i, end: tagEnd, attrStrSpans: localSpans, exprSpans: localExprs });
            const isRealStyleTag = isHtmlOnlyExt ? tagLower === "style" : tagName === "style";
            const isRealScriptTag = isHtmlOnlyExt ? tagLower === "script" : tagName === "script";
            const isRealRcdataTag = isHtmlOnlyExt
              ? tagLower === "title" || tagLower === "textarea"
              : tagName === "title" || tagName === "textarea";
            if (!selfClose && isRealScriptTag) {
              const allowScriptJsx = isJsxScriptLang(getOpenTagAttrValue(s.slice(i, tagEnd), "lang"));
              const closeInfo = findScriptCloseRaw(s, tagEnd);
              if (closeInfo) {
                scanRange(tagEnd, closeInfo.closeStart, "", allowScriptJsx);
                i = closeInfo.closeEnd;
              } else {
                scanRange(tagEnd, s.length, "", allowScriptJsx);
                i = s.length;
              }
            } else if (!selfClose && isRealStyleTag) {
              const isScssTag = isScssStyleLang(getOpenTagAttrValue(s.slice(i, tagEnd), "lang"));
              const closeInfo = findStyleTagClose(s, tagEnd, isScssTag, false, !isHtmlOnlyExt);
              i = closeInfo ? closeInfo.closeEnd : s.length;
            } else if (!selfClose && isRealRcdataTag) {
              const closeInfo = findRcdataTagClose(s, tagEnd, tagLower, isHtmlOnlyExt);
              const bodyEnd = closeInfo ? closeInfo.closeStart : s.length;
              if (bodyEnd > tagEnd) proseSpans.push([tagEnd, bodyEnd]);
              i = closeInfo ? closeInfo.closeEnd : s.length;
            } else {
              i = tagEnd;
            }
            proseStart = i;
            continue;
          }
        }
      }
      i++;
    }
    if (proseStart !== -1 && s.length > proseStart) flushProse(s.length);
  } else {
    scanRange(0, s.length, "", !ext || ext === ".tsx" || ext === ".jsx" || ext === ".js" || ext === ".mjs" || ext === ".cjs");
  }
  openTags.sort((a, b) => a.start - b.start || a.end - b.end);
  return { strSpans: spans, openTags, proseSpans };
}

function createAttrExprEndFinder(openTags, defaultEnd) {
  const spans = [];
  for (const t of openTags || []) {
    if (t.exprSpans && t.exprSpans.length > 0) {
      for (const es of t.exprSpans) spans.push(es);
    }
  }
  if (spans.length === 0) return () => defaultEnd;
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const active = [];
  let nextIdx = 0;
  return (pos) => {
    while (active.length > 0 && active[active.length - 1][1] <= pos) active.pop();
    while (nextIdx < spans.length && spans[nextIdx][0] <= pos) {
      const cand = spans[nextIdx++];
      if (cand[1] > pos) active.push(cand);
    }
    return active.length > 0 ? active[active.length - 1][1] : defaultEnd;
  };
}

function computeJsStringLiteralSpans(src, isMarkupSfc = false, ext = "") {
  return computeMarkupRegions(src, isMarkupSfc, ext).strSpans;
}

function extractStyleRegions(raw, isSvelte = false, isMarkupSfc = false, ext = "", preSvgRanges = [], depth = 0) {
  const preSvgMerged = mergeSortedSpansLocal(preSvgRanges.map((r) => [r.start, r.end]));
  const inPreSvg = (idx) => hasSpanAtLocal(preSvgMerged, idx);
  const BT = String.fromCharCode(96);
  const chars = raw.split("");
  const styleChunks = [];
  const impChunks = [];
  const deferredCssWaivers = [];
  const mergeWaivedFromCss = (srcCss, cssCmts, baseLine = 1) => {
    if (!cssCmts || cssCmts.length === 0) return;
    deferredCssWaivers.push({ src: srcCss, comments: cssCmts, baseLine });
  };
  let cachedNlSrc = null;
  let cachedNlOffsets = [];
  const lineAtSrc = (srcText, off) => {
    if (srcText !== cachedNlSrc) {
      cachedNlSrc = srcText;
      cachedNlOffsets = [];
      for (let li = 0; li < srcText.length; li++) if (srcText[li] === "\\n") cachedNlOffsets.push(li);
    }
    const limit = off < srcText.length ? off : srcText.length;
    let lo = 0;
    let hi = cachedNlOffsets.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cachedNlOffsets[mid] < limit) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
  const pushStyleChunk = (text, baseLine) => {
    if (text) styleChunks.push({ text, baseLine });
  };
  const pushImpChunk = (text, baseLine) => {
    if (text) impChunks.push({ text, baseLine });
  };
  const lowerExt = String(ext || "").toLowerCase();
  const isHtmlOnly = lowerExt === ".html" || lowerExt === ".htm";
  const isSingleQuotedJsLit = (str) => {
    const q = str[0];
    if (q !== '"' && q !== "'") return false;
    let k = 1;
    while (k < str.length) {
      if (str[k] === "\\\\" && k + 1 < str.length) { k += 2; continue; }
      if (str[k] === q) return k === str.length - 1;
      k++;
    }
    return false;
  };
  const decodeSingleQuotedJsLit = (str) => {
    const inner = str.slice(1, -1);
    if (!inner.includes("\\\\")) return inner;
    let out = "";
    let deferredNl = 0;
    const flushNl = () => {
      if (deferredNl > 0) {
        out += "\\n".repeat(deferredNl);
        deferredNl = 0;
      }
    };
    for (let k = 0; k < inner.length; ) {
      const ch = inner[k];
      if (ch === "\\\\" && k + 1 < inner.length) {
        if (inner[k + 1] === "\\r" && inner[k + 2] === "\\n") {
          deferredNl++;
          k += 3;
          continue;
        }
        if (inner[k + 1] === "\\n") {
          deferredNl++;
          k += 2;
          continue;
        }
        const hexEsc = parseJsHexEscapeAt(inner, k);
        if (hexEsc) {
          if (/\\s/.test(hexEsc.ch)) {
            flushNl();
            out += " ";
          } else {
            out += hexEsc.ch;
          }
          k += hexEsc.len;
          continue;
        }
        const nc = inner[k + 1];
        if (nc === "n" || nc === "t" || nc === "f" || nc === "v") flushNl();
        out += nc === "n" || nc === "f" || nc === "v" ? " " : nc === "r" ? "" : nc === "t" ? "\\t" : nc;
        k += 2;
        continue;
      }
      if (ch === " " || ch === "\\t" || ch === ";") flushNl();
      out += ch;
      k++;
    }
    flushNl();
    return out;
  };

  const rawRegions = computeMarkupRegions(raw, isMarkupSfc, ext);
  const rawStrMerged = mergeSortedSpansLocal(rawRegions.strSpans);
  const rawProseMerged = mergeSortedSpansLocal(rawRegions.proseSpans);
  const inRawJsStr = (idx) => hasSpanAtLocal(rawStrMerged, idx);
  const inRawProse = (idx) => hasSpanAtLocal(rawProseMerged, idx);
  const allowStyleTagBraceExprs = isSvelte || lowerExt === ".astro" || !isMarkupSfc;
  const extractDangerouslySetInnerHtml = (openTagStr) => {
    const srcTag = String(openTagStr || "");
    let idx = 0;
    let q = null;
    while (idx < srcTag.length) {
      const ch = srcTag[idx];
      if (q) {
        if (ch === q) q = null;
        idx++;
        continue;
      }
      if (ch === '"' || ch === "'") { q = ch; idx++; continue; }
      if (ch === "{") {
        const be = findBalancedBraceEnd(srcTag, idx);
        if (be !== -1) { idx = be + 1; continue; }
      }
      const dm = /^dangerouslySetInnerHTML\\s*=\\s*\\{/.exec(srcTag.slice(idx));
      if (dm && (idx === 0 || !/[A-Za-z0-9_$-]/.test(srcTag[idx - 1]))) {
        const outerStart = idx + dm[0].length - 1;
        const outerEnd = findBalancedBraceEnd(srcTag, outerStart);
        if (outerEnd === -1) return null;
        const rawOuterInner = srcTag.slice(outerStart + 1, outerEnd);
        const outerLeadWs = rawOuterInner.length - rawOuterInner.trimStart().length;
        let expr = rawOuterInner.trim();
        let exprOffInTag = outerStart + 1 + outerLeadWs;
        if (expr.startsWith("{") && findBalancedBraceEnd(expr, 0) === expr.length - 1) {
          const objStartInTag = exprOffInTag + 1;
          const objInner = expr.slice(1, -1);
          let oi = 0;
          let oq = null;
          let od = 0;
          let oLastSig = "{";
          const oParenStack = [];
          while (oi < objInner.length) {
            const oc = objInner[oi];
            if (oq) {
              if (oc === "\\\\" && oi + 1 < objInner.length) { oi += 2; continue; }
              if (oq === BT && oc === "$" && objInner[oi + 1] === "{") {
                const be = findBalancedDelimEnd(objInner, oi + 1, "{", "}");
                if (be !== -1) { oi = be + 1; continue; }
              }
              if (oc === oq || (oq !== BT && oc === "\\n")) {
                oLastSig = oc;
                oq = null;
              }
              oi++;
              continue;
            }
            if (oc === "/" && objInner[oi + 1] === "*") {
              const ce = objInner.indexOf("*/", oi + 2);
              oi = ce === -1 ? objInner.length : ce + 2;
              continue;
            }
            if (oc === "/" && objInner[oi + 1] === "/") {
              const nl = objInner.indexOf("\\n", oi + 2);
              oi = nl === -1 ? objInner.length : nl + 1;
              continue;
            }
            const oReEnd = skipJsRegexLiteral(objInner, oi, oLastSig, 0);
            if (oReEnd !== -1) {
              oLastSig = "/";
              oi = oReEnd;
              continue;
            }
            if (od === 0) {
              const km = /^(?:__html|["']__html["'])\\s*:\\s*/.exec(objInner.slice(oi));
              if (km && (oi === 0 || /[\\s,{]/.test(objInner[oi - 1]))) {
                const vj = oi + km[0].length;
                const vStart = vj;
                let vk = vj;
                let vq = null;
                let vd = 0;
                let vLastSig = ":";
                const vParenStack = [];
                while (vk < objInner.length) {
                  const vc = objInner[vk];
                  if (vq) {
                    if (vc === "\\\\" && vk + 1 < objInner.length) { vk += 2; continue; }
                    if (vq === BT && vc === "$" && objInner[vk + 1] === "{") {
                      const be = findBalancedDelimEnd(objInner, vk + 1, "{", "}");
                      if (be !== -1) { vk = be + 1; continue; }
                    }
                    if (vc === vq || (vq !== BT && vc === "\\n")) {
                      vLastSig = vc;
                      vq = null;
                    }
                    vk++;
                    continue;
                  }
                  if (vc === "/" && objInner[vk + 1] === "*") {
                    const ce = objInner.indexOf("*/", vk + 2);
                    vk = ce === -1 ? objInner.length : ce + 2;
                    continue;
                  }
                  if (vc === "/" && objInner[vk + 1] === "/") {
                    const nl = objInner.indexOf("\\n", vk + 2);
                    vk = nl === -1 ? objInner.length : nl + 1;
                    continue;
                  }
                  const vReEnd = skipJsRegexLiteral(objInner, vk, vLastSig, vj);
                  if (vReEnd !== -1) {
                    vLastSig = "/";
                    vk = vReEnd;
                    continue;
                  }
                  if (vc === '"' || vc === "'" || vc === BT) { vq = vc; vLastSig = vc; vk++; continue; }
                  if (vc === "(") {
                    vParenStack.push(isCtrlParenBefore(objInner.slice(Math.max(vj, vk - 512), vk)));
                    vLastSig = "(";
                    vd++; vk++; continue;
                  }
                  if (vc === "{" || vc === "[") { vLastSig = vc; vd++; vk++; continue; }
                  if (vc === ")") {
                    if (vd === 0) break;
                    vLastSig = vParenStack.length > 0 && vParenStack.pop() ? "control)" : ")";
                    vd--; vk++; continue;
                  }
                  if (vc === "}" || vc === "]") {
                    if (vd === 0) break;
                    vLastSig = vc;
                    vd--; vk++; continue;
                  }
                  if (vc === "," && vd === 0) break;
                  if (!/\\s/.test(vc)) vLastSig = vc === ">" && vk > vj && objInner[vk - 1] === "=" ? "=>" : vc;
                  vk++;
                }
                const rawValSlice = objInner.slice(vStart, vk);
                const valLeadWs = rawValSlice.length - rawValSlice.trimStart().length;
                expr = rawValSlice.trim();
                exprOffInTag = objStartInTag + vStart + valLeadWs;
                break;
              }
            }
            if (oc === '"' || oc === "'" || oc === BT) { oq = oc; oLastSig = oc; oi++; continue; }
            if (oc === "(") {
              oParenStack.push(isCtrlParenBefore(objInner.slice(Math.max(0, oi - 512), oi)));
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
            } else if (!/\\s/.test(oc)) {
              oLastSig = oc === ">" && oi > 0 && objInner[oi - 1] === "=" ? "=>" : oc;
            }
            oi++;
          }
        }
        if (!expr) return null;
        const baseDelta = lineAtSrc(srcTag, exprOffInTag) - 1;
        if (expr.startsWith(BT) && findTemplateLiteralEnd(expr, 0) === expr.length - 1) {
          return { chunks: [{ css: expr.slice(1, -1), fromTpl: true, lineDelta: baseDelta, collectCssWaivers: true }], cssWaivers: [] };
        }
        if (isSingleQuotedJsLit(expr)) {
          return { chunks: [{ css: decodeSingleQuotedJsLit(expr), fromTpl: false, lineDelta: baseDelta, collectCssWaivers: true }], cssWaivers: [] };
        }
        const cssWaivers = [];
        const onDangerCssChunk = (rc, cc, ld) => cssWaivers.push({ rawCss: rc, cssCmts: cc, lineDelta: baseDelta + ld });
        const dChunks = extractJsStringChunks(expr, true, onDangerCssChunk, true, { preserveRawTemplates: true, allowRawLitWaivers: true });
        return dChunks.length > 0
          ? { chunks: dChunks.map((ch) => ({ css: ch.text, fromTpl: Boolean(ch.isRawTpl), lineDelta: baseDelta + ch.lineDelta, collectCssWaivers: Boolean(ch.isRawTpl && ch.allowTplWaiver) })), cssWaivers }
          : null;
      }
      idx++;
    }
    return null;
  };
  const allowJsxInFile = !isMarkupSfc && (!lowerExt || lowerExt === ".tsx" || lowerExt === ".jsx" || lowerExt === ".js" || lowerExt === ".mjs" || lowerExt === ".cjs");
  const pushStyleTagCss = (cssText, isScssTag, fromTpl, baseLine = 1, collectCssWaivers = false) => {
    if (!cssText) return;
    const workCss = fromTpl ? decodeJsCssTemplateEscapes(cssText, allowJsxInFile) : cssText;
    const cssCmts = [];
    const onCssCmt = collectCssWaivers ? (k, s0, e0, t0) => cssCmts.push({ kind: k, start: s0, end: e0, text: t0 }) : null;
    const strippedBlk = stripTokenBlocks(workCss, isScssTag || fromTpl, fromTpl, onCssCmt, fromTpl && allowJsxInFile);
    if (collectCssWaivers && cssCmts.length > 0) mergeWaivedFromCss(workCss, cssCmts, baseLine);
    const nonVarBlk = stripCssCustomPropDefs(strippedBlk, false, fromTpl, fromTpl && allowJsxInFile);
    const maskedBlk = fromTpl
      ? extractColorsFromTplCss(maskCssNonColorHashes(nonVarBlk, true, allowJsxInFile), null, 0, allowJsxInFile)
      : maskCssNonColorHashes(maskCssQuotedStrings(nonVarBlk), false);
    pushStyleChunk(maskedBlk, baseLine);
    const onImpNested = collectCssWaivers ? (rc, cc, ld) => mergeWaivedFromCss(rc, cc, baseLine + ld) : null;
    pushImpChunk(fromTpl ? extractImportantFromTplCss(nonVarBlk, onImpNested, 0, allowJsxInFile) : maskCssQuotedStrings(nonVarBlk), baseLine);
  };
  const openStyleRe = isHtmlOnly ? /<style(?=[\\s>/])/gi : /<style(?=[\\s>/])/g;
  let osm;
  while ((osm = openStyleRe.exec(raw)) !== null) {
    if (inRawJsStr(osm.index) || inRawProse(osm.index) || inPreSvg(osm.index)) {
      openStyleRe.lastIndex = osm.index + 6;
      continue;
    }
    const openInfo = findOpenStyleTagEnd(raw, osm.index, allowStyleTagBraceExprs);
    if (!openInfo) continue;
    const openTagRaw = raw.slice(osm.index, openInfo.tagEnd);
    const isScssTag = isScssStyleLang(getOpenTagAttrValue(openTagRaw, "lang"));
    if (openInfo.selfClosing) {
      if (!isMarkupSfc) {
        const dHtml = extractDangerouslySetInnerHtml(openTagRaw);
        if (dHtml) {
          const tagBaseLine = lineAtSrc(raw, osm.index);
          for (const w of dHtml.cssWaivers || []) {
            mergeWaivedFromCss(w.rawCss, w.cssCmts, tagBaseLine + w.lineDelta);
          }
          for (const item of dHtml.chunks) {
            pushStyleTagCss(item.css, isScssTag, item.fromTpl, tagBaseLine + item.lineDelta, Boolean(item.collectCssWaivers));
          }
        }
      }
      maskRange(chars, osm.index, openInfo.tagEnd);
      openStyleRe.lastIndex = openInfo.tagEnd;
      continue;
    }
    const bodyStart = openInfo.tagEnd;
    const isJsxTag = !isMarkupSfc && /\\sjsx(?=[\\s=/>])/.test(openTagRaw);
    let firstStyleNonWs = bodyStart;
    while (firstStyleNonWs < raw.length && /\\s/.test(raw[firstStyleNonWs])) firstStyleNonWs++;
    const isJsxStyleExpr = isJsxTag || (!isMarkupSfc && raw[firstStyleNonWs] === "{");
    const closeInfo = findStyleTagClose(raw, bodyStart, isScssTag, isJsxStyleExpr, !isHtmlOnly);
    if (!closeInfo) {
      openStyleRe.lastIndex = raw.length;
      break;
    }
    let inner = raw.slice(bodyStart, closeInfo.closeStart);
    let fromTpl = false;
    let collectSingleLitWaiver = false;
    let chunkBaseLine = lineAtSrc(raw, bodyStart);
    let handledCustomChunks = false;
    if (isJsxStyleExpr) {
      const trimmed = inner.trim();
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        const unwrapped = trimmed.slice(1, -1).trim();
        if (unwrapped.startsWith(BT) && findTemplateLiteralEnd(unwrapped, 0) === unwrapped.length - 1) {
          fromTpl = true;
          inner = unwrapped.slice(1, -1);
          chunkBaseLine = lineAtSrc(raw, raw.indexOf(BT, bodyStart) + 1);
          pushStyleTagCss(inner, isScssTag, true, chunkBaseLine, true);
          handledCustomChunks = true;
        } else if (isSingleQuotedJsLit(unwrapped)) {
          const qPos = Math.max(bodyStart, raw.indexOf(unwrapped[0], bodyStart));
          inner = decodeSingleQuotedJsLit(unwrapped);
          chunkBaseLine = lineAtSrc(raw, qPos);
          collectSingleLitWaiver = true;
        } else {
          const openBracePos = raw.indexOf("{", bodyStart);
          const closeBracePos = raw.lastIndexOf("}", closeInfo.closeStart);
          if (openBracePos !== -1 && closeBracePos > openBracePos) {
            const exprSlice = raw.slice(openBracePos + 1, closeBracePos);
            const exprBaseLine = lineAtSrc(raw, openBracePos + 1);
            const exprCmts = [];
            const exprClean = stripComments(exprSlice, false, true, true, allowJsxInFile, (k, s0, e0, t0) => exprCmts.push({ kind: k, start: s0, end: e0, text: t0 }), 0);
            if (exprCmts.length > 0) mergeWaivedFromCss(exprSlice, exprCmts, exprBaseLine);
            const onExprCssChunk = (rc, cc, ld) => mergeWaivedFromCss(rc, cc, exprBaseLine + ld);
            for (const ch of extractJsStringChunks(exprClean, true, onExprCssChunk, true, { preserveRawTemplates: true, allowRawLitWaivers: true, allowJsx: allowJsxInFile })) {
              const chLine = exprBaseLine + ch.lineDelta;
              pushStyleTagCss(ch.text, isScssTag, Boolean(ch.isRawTpl), chLine, Boolean(ch.isRawTpl && ch.allowTplWaiver));
            }
            handledCustomChunks = true;
          }
        }
      }
    } else if (!isMarkupSfc && !inner.trim()) {
      const dHtml = extractDangerouslySetInnerHtml(openTagRaw);
      if (dHtml) {
        const tagBaseLine = lineAtSrc(raw, osm.index);
        for (const w of dHtml.cssWaivers || []) {
          mergeWaivedFromCss(w.rawCss, w.cssCmts, tagBaseLine + w.lineDelta);
        }
        for (const item of dHtml.chunks) {
          pushStyleTagCss(item.css, isScssTag, item.fromTpl, tagBaseLine + item.lineDelta, Boolean(item.collectCssWaivers));
        }
        handledCustomChunks = true;
      }
    }
    if (!handledCustomChunks) pushStyleTagCss(inner, isScssTag, fromTpl, chunkBaseLine, fromTpl || collectSingleLitWaiver);
    maskRange(chars, osm.index, closeInfo.closeEnd);
    openStyleRe.lastIndex = closeInfo.closeEnd;
  }

  const afterStyleTags = chars.join("");
  const markupRegions = computeMarkupRegions(afterStyleTags, isMarkupSfc, ext);
  const styleStrMerged = mergeSortedSpansLocal(markupRegions.strSpans);
  const styleProseMerged = mergeSortedSpansLocal(markupRegions.proseSpans);
  const inJsStr = (idx) => hasSpanAtLocal(styleStrMerged, idx);
  const inProse = (idx) => hasSpanAtLocal(styleProseMerged, idx);
  const sortedOpenTags = [...markupRegions.openTags].sort((a, b) => a.start - b.start || a.end - b.end);
  const findStyleAttrExprEnd = createAttrExprEndFinder(sortedOpenTags, afterStyleTags.length);
  const openTagSegStarts = [];
  const openTagSegTags = [];
  if (sortedOpenTags.length > 0) {
    const ivTag = [];
    const events = [];
    for (let ti = 0; ti < sortedOpenTags.length; ti++) {
      const t = sortedOpenTags[ti];
      const lim = t.end;
      let cur = t.start + 1;
      if (cur >= lim) continue;
      const subs = mergeSortedSpansLocal([...(t.attrStrSpans || []), ...(t.exprSpans || [])]);
      for (const [s, e] of subs) {
        if (e <= cur) continue;
        if (s >= lim) break;
        if (s > cur) {
          const ivId = ivTag.length;
          ivTag.push(ti);
          events.push({ pos: cur, add: true, id: ivId });
          events.push({ pos: s, add: false, id: ivId });
        }
        if (e > cur) cur = e;
      }
      if (cur < lim) {
        const ivId = ivTag.length;
        ivTag.push(ti);
        events.push({ pos: cur, add: true, id: ivId });
        events.push({ pos: lim, add: false, id: ivId });
      }
    }
    events.sort((a, b) => a.pos - b.pos);
    const closed = new Uint8Array(ivTag.length);
    const heap = [];
    const heapPush = (id) => {
      let i = heap.length;
      heap.push(id);
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (ivTag[heap[p]] >= ivTag[heap[i]]) break;
        const tmp = heap[p];
        heap[p] = heap[i];
        heap[i] = tmp;
        i = p;
      }
    };
    const heapPop = () => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length > 0) {
        heap[0] = last;
        let i = 0;
        const n = heap.length;
        for (;;) {
          let best = i;
          const l = (i << 1) + 1;
          const r = l + 1;
          if (l < n && ivTag[heap[l]] > ivTag[heap[best]]) best = l;
          if (r < n && ivTag[heap[r]] > ivTag[heap[best]]) best = r;
          if (best === i) break;
          const tmp = heap[i];
          heap[i] = heap[best];
          heap[best] = tmp;
          i = best;
        }
      }
      return top;
    };
    let ei = 0;
    let prevTop = null;
    while (ei < events.length) {
      const pos = events[ei].pos;
      while (ei < events.length && events[ei].pos === pos) {
        const ev = events[ei++];
        if (ev.add) heapPush(ev.id);
        else closed[ev.id] = 1;
      }
      while (heap.length > 0 && closed[heap[0]]) heapPop();
      const top = heap.length > 0 ? sortedOpenTags[ivTag[heap[0]]] : null;
      if (top !== prevTop) {
        openTagSegStarts.push(pos);
        openTagSegTags.push(top);
        prevTop = top;
      }
    }
  }
  const findContainingOpenTag = (idx) => {
    if (openTagSegStarts.length === 0) return null;
    let lo = 0;
    let hi = openTagSegStarts.length - 1;
    let hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (openTagSegStarts[mid] <= idx) {
        hit = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return hit >= 0 ? openTagSegTags[hit] : null;
  };
  const inRealOpenTagAttrPos = (idx) => Boolean(findContainingOpenTag(idx));
  const extraTwSlices = [];
  const extraSvgSlices = [];
  const scanEmbeddedJsxInSlice = (jsSlice, sliceBaseLine = 1) => {
    if (!allowJsxInFile || depth >= 6 || !jsSlice || !jsSlice.includes("<")) return;
    const s = String(jsSlice);
    const scanJsExpr = (s0, e0, initSig = "", exprDepth = 0) => {
      if (exprDepth > 48) return;
      let k = s0;
      let lastSig = initSig;
      const pStack = [];
      while (k < e0) {
        const ch = s[k];
        if (ch === "/" && s[k + 1] === "*") {
          const ce = s.indexOf("*/", k + 2);
          k = ce === -1 || ce + 2 > e0 ? e0 : ce + 2;
          continue;
        }
        if (ch === "/" && s[k + 1] === "/") {
          while (k < e0 && s[k] !== "\\n") k++;
          continue;
        }
        const reEnd = skipJsRegexLiteral(s, k, lastSig, s0, true);
        if (reEnd !== -1 && reEnd <= e0) {
          lastSig = "/";
          k = reEnd;
          continue;
        }
        if (ch === "<") {
          const je = skipJsxElementInExpr(s, k, e0, lastSig, s0);
          if (je !== -1) {
            const jsxText = s.slice(k, je);
            const jsxBaseLine = sliceBaseLine + lineAtSrc(s, k) - 1;
            const subPreSvg = findSvgBlockRanges(jsxText, false, ext);
            const sub = extractStyleRegions(jsxText, false, false, ext, subPreSvg, depth + 1);
            const lineOff = jsxBaseLine - 1;
            for (const c of sub.styleChunks) pushStyleChunk(c.text, (c.baseLine || 1) + lineOff);
            for (const c of sub.importantChunks) pushImpChunk(c.text, (c.baseLine || 1) + lineOff);
            for (const dw of sub.deferredCssWaivers) {
              mergeWaivedFromCss(dw.src, dw.comments, (dw.baseLine || 1) + lineOff);
            }
            if (subPreSvg.length > 0 && sub.remainder) {
              extraSvgSlices.push({ text: sub.remainder, baseLine: jsxBaseLine });
            }
            for (const es of sub.extraSvgSlices || []) {
              extraSvgSlices.push({ text: es.text, baseLine: (es.baseLine || 1) + lineOff });
            }
            lastSig = ">";
            k = je;
            continue;
          }
        }
        if (ch === BT) {
          let tk = k + 1;
          while (tk < e0) {
            if (s[tk] === "\\\\" && tk + 1 < e0) {
              tk += 2;
              continue;
            }
            if (s[tk] === "$" && tk + 1 < e0 && s[tk + 1] === "{") {
              const se = findBalancedDelimEnd(s, tk + 1, "{", "}", true);
              if (se !== -1 && se < e0) {
                scanJsExpr(tk + 2, se, "{", exprDepth + 1);
                tk = se + 1;
                continue;
              }
            }
            if (s[tk] === BT) {
              tk++;
              break;
            }
            tk++;
          }
          lastSig = BT;
          k = tk;
          continue;
        }
        if (ch === '"' || ch === "'") {
          const q = ch;
          k++;
          while (k < e0) {
            if (s[k] === "\\\\" && k + 1 < e0) {
              k += 2;
              continue;
            }
            if (s[k] === q || s[k] === "\\n") {
              k++;
              break;
            }
            k++;
          }
          lastSig = q;
          continue;
        }
        if (ch === "(") {
          pStack.push(isCtrlParenBefore(s.slice(Math.max(s0, k - 32), k)));
          lastSig = "(";
        } else if (ch === ")") {
          lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
        } else if (ch === "=" && s[k + 1] === ">") {
          lastSig = "=>";
          k += 2;
          continue;
        } else if (!/\\s/.test(ch)) {
          lastSig = ch;
        }
        k++;
      }
    };
    scanJsExpr(0, s.length, "");
  };
  let taggedCursor = 0;
  for (const m of afterStyleTags.matchAll(/(?<![a-zA-Z0-9_$.])(?:styled|css|createGlobalStyle|keyframes)(?![a-zA-Z0-9_$])/g)) {
    if (m.index < taggedCursor || inJsStr(m.index) || inProse(m.index) || inPreSvg(m.index)) continue;
    const styledAttrEnd = findStyleAttrExprEnd(m.index);
    let pos = m.index + m[0].length;
    let styledTargetSpan = null;
    if (m[0] === "styled") {
      pos = skipOptionalTsGeneric(afterStyleTags, pos);
      if (pos === -1) continue;
      while (pos < afterStyleTags.length && /\\s/.test(afterStyleTags[pos])) pos++;
      if (afterStyleTags[pos] === ".") {
        const memM = /^\\.\\s*[a-zA-Z0-9_$]+/.exec(afterStyleTags.slice(pos, pos + 128));
        if (!memM) continue;
        pos += memM[0].length;
      } else if (afterStyleTags[pos] === "[") {
        const brkM = /^\\[\\s*(?:"[^"\\n]*"|'[^'\\n]*')\\s*\\]/.exec(afterStyleTags.slice(pos, pos + 128));
        if (!brkM) continue;
        pos += brkM[0].length;
      } else if (afterStyleTags[pos] === "(") {
        const pEnd = findBalancedParenEnd(afterStyleTags, pos, allowJsxInFile, styledAttrEnd);
        if (pEnd === -1) continue;
        styledTargetSpan = [pos + 1, pEnd];
        pos = pEnd + 1;
      } else {
        continue;
      }
    }
    const extractAttrsStyleValueSpans = (src, argsStart, argsEnd, allowJsx = false) => {
      const spans = [];
      const trimSpan = (s0, e0) => {
        let l = s0;
        let r = e0;
        while (true) {
          while (l < r && /\\s/.test(src[l])) l++;
          while (r > l && /\\s/.test(src[r - 1])) r--;
          if (l < r && src[l] === "(" && findBalancedDelimEnd(src, l, "(", ")", allowJsx) === r - 1) {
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
        let p = 0, b = 0, br = 0, q = null, ls = "";
        const pStack = [];
        for (let k = s0; k < e0; k++) {
          const kc = src[k];
          if (q) {
            if (kc === "\\\\" && k + 1 < e0) { k++; continue; }
            if (q === BT && kc === "$" && k + 1 < e0 && src[k + 1] === "{") {
              const se = findBalancedDelimEnd(src, k + 1, "{", "}", allowJsx);
              if (se !== -1 && se < e0) { ls = "}"; k = se; continue; }
            }
            if (kc === q || (q !== BT && kc === "\\n")) { q = null; ls = kc; }
            continue;
          }
          const reEnd = skipJsRegexLiteral(src, k, ls, s0, allowJsx);
          if (reEnd !== -1 && reEnd <= e0) { ls = "/"; k = reEnd - 1; continue; }
          if (allowJsx) {
            const je = skipJsxElementInExpr(src, k, e0, ls, s0);
            if (je !== -1) { ls = ">"; k = je - 1; continue; }
          }
          if (kc === '"' || kc === "'" || kc === BT) q = kc;
          else if (kc === "(") { pStack.push(isCtrlParenBefore(src.slice(Math.max(s0, k - 32), k))); p++; ls = kc; }
          else if (kc === ")") { p = Math.max(0, p - 1); ls = pStack.length > 0 && pStack.pop() ? "control)" : kc; }
          else if (kc === "[") { b++; ls = kc; }
          else if (kc === "]") { b = Math.max(0, b - 1); ls = kc; }
          else if (kc === "{") { br++; ls = kc; }
          else if (kc === "}") { br = Math.max(0, br - 1); ls = kc; }
          else if (kc === sepChar && p === 0 && b === 0 && br === 0) {
            parts.push([curS, k]);
            curS = k + 1;
            ls = kc;
          } else if (!/\\s/.test(kc)) {
            ls = kc;
          }
        }
        parts.push([curS, e0]);
        return parts;
      };
      const findArrow = (s0, e0) => {
        let p = 0, b = 0, br = 0, q = null, ls = "";
        const pStack = [];
        for (let k = s0; k < e0 - 1; k++) {
          const kc = src[k];
          if (q) {
            if (kc === "\\\\" && k + 1 < e0) { k++; continue; }
            if (q === BT && kc === "$" && k + 1 < e0 && src[k + 1] === "{") {
              const se = findBalancedDelimEnd(src, k + 1, "{", "}", allowJsx);
              if (se !== -1 && se < e0) { ls = "}"; k = se; continue; }
            }
            if (kc === q || (q !== BT && kc === "\\n")) { q = null; ls = kc; }
            continue;
          }
          const reEnd = skipJsRegexLiteral(src, k, ls, s0, allowJsx);
          if (reEnd !== -1 && reEnd <= e0) { ls = "/"; k = reEnd - 1; continue; }
          if (allowJsx) {
            const je = skipJsxElementInExpr(src, k, e0, ls, s0);
            if (je !== -1) { ls = ">"; k = je - 1; continue; }
          }
          if (kc === '"' || kc === "'" || kc === BT) q = kc;
          else if (kc === "(") { pStack.push(isCtrlParenBefore(src.slice(Math.max(s0, k - 32), k))); p++; ls = kc; }
          else if (kc === ")") { p = Math.max(0, p - 1); ls = pStack.length > 0 && pStack.pop() ? "control)" : kc; }
          else if (kc === "[") { b++; ls = kc; }
          else if (kc === "]") { b = Math.max(0, b - 1); ls = kc; }
          else if (kc === "{") { br++; ls = kc; }
          else if (kc === "}") { br = Math.max(0, br - 1); ls = kc; }
          else if (kc === "=" && src[k + 1] === ">" && p === 0 && b === 0 && br === 0) return k;
          else if (!/\\s/.test(kc)) ls = kc;
        }
        return -1;
      };
      const collectBlockReturns = (bs0, be0) => {
        const ret = [];
        let p = 0, b = 0, br = 0, q = null, ls = "";
        const pStack = [];
        for (let k = bs0; k < be0; k++) {
          const kc = src[k];
          if (q) {
            if (kc === "\\\\" && k + 1 < be0) { k++; continue; }
            if (q === BT && kc === "$" && k + 1 < be0 && src[k + 1] === "{") {
              const se = findBalancedDelimEnd(src, k + 1, "{", "}", allowJsx);
              if (se !== -1 && se < be0) { ls = "}"; k = se; continue; }
            }
            if (kc === q || (q !== BT && kc === "\\n")) { q = null; ls = kc; }
            continue;
          }
          const reEnd = skipJsRegexLiteral(src, k, ls, bs0, allowJsx);
          if (reEnd !== -1 && reEnd <= be0) { ls = "/"; k = reEnd - 1; continue; }
          if (allowJsx) {
            const je = skipJsxElementInExpr(src, k, be0, ls, bs0);
            if (je !== -1) { ls = ">"; k = je - 1; continue; }
          }
          if (kc === '"' || kc === "'" || kc === BT) q = kc;
          else if (kc === "(") { pStack.push(isCtrlParenBefore(src.slice(Math.max(bs0, k - 32), k))); p++; ls = kc; }
          else if (kc === ")") { p = Math.max(0, p - 1); ls = pStack.length > 0 && pStack.pop() ? "control)" : kc; }
          else if (kc === "[") { b++; ls = kc; }
          else if (kc === "]") { b = Math.max(0, b - 1); ls = kc; }
          else if (kc === "{") { br++; ls = kc; }
          else if (kc === "}") { br = Math.max(0, br - 1); ls = kc; }
          else if (
            p === 0 && b === 0 && br === 0 &&
            kc === "r" &&
            (k === bs0 || !/[A-Za-z0-9_$]/.test(src[k - 1])) &&
            /^return(?![A-Za-z0-9_$])/.test(src.slice(k, Math.min(be0, k + 8)))
          ) {
            let rs = k + 6;
            let rp = 0, rb = 0, rbr = 0, rq = null, rls = "return";
            const rpStack = [];
            let ek = rs;
            while (ek < be0) {
              const rc = src[ek];
              if (rq) {
                if (rc === "\\\\" && ek + 1 < be0) { ek += 2; continue; }
                if (rq === BT && rc === "$" && ek + 1 < be0 && src[ek + 1] === "{") {
                  const se = findBalancedDelimEnd(src, ek + 1, "{", "}", allowJsx);
                  if (se !== -1 && se < be0) { rls = "}"; ek = se + 1; continue; }
                }
                if (rc === rq || (rq !== BT && rc === "\\n")) { rq = null; rls = rc; }
                ek++;
                continue;
              }
              const rre = skipJsRegexLiteral(src, ek, rls, rs, allowJsx);
              if (rre !== -1 && rre <= be0) { rls = "/"; ek = rre; continue; }
              if (allowJsx) {
                const rje = skipJsxElementInExpr(src, ek, be0, rls, rs);
                if (rje !== -1) { rls = ">"; ek = rje; continue; }
              }
              if (rc === '"' || rc === "'" || rc === BT) rq = rc;
              else if (rc === "(") { rpStack.push(isCtrlParenBefore(src.slice(Math.max(rs, ek - 32), ek))); rp++; rls = rc; }
              else if (rc === ")") { if (rp === 0 && rb === 0 && rbr === 0) break; rp--; rls = rpStack.length > 0 && rpStack.pop() ? "control)" : rc; }
              else if (rc === "[") { rb++; rls = rc; }
              else if (rc === "]") { if (rb === 0 && rp === 0 && rbr === 0) break; rb--; rls = rc; }
              else if (rc === "{") { rbr++; rls = rc; }
              else if (rc === "}") { if (rbr === 0 && rp === 0 && rb === 0) break; rbr--; rls = rc; }
              else if (rc === ";" && rp === 0 && rb === 0 && rbr === 0) break;
              else if (!/\\s/.test(rc)) rls = rc;
              ek++;
            }
            ret.push([rs, ek]);
            k = ek;
            ls = ";";
            continue;
          } else if (!/\\s/.test(kc)) {
            ls = kc;
          }
        }
        return ret;
      };
      const visit = (s0, e0, depth = 0) => {
        if (depth > 64) return;
        const [l, r] = trimSpan(s0, e0);
        if (l >= r) return;
        const arr = findArrow(l, r);
        if (arr !== -1) {
          let bl = arr + 2;
          let br = r;
          let bodyWrapped = false;
          while (true) {
            while (bl < br && /\\s/.test(src[bl])) bl++;
            while (br > bl && /\\s/.test(src[br - 1])) br--;
            if (bl < br && src[bl] === "(" && findBalancedDelimEnd(src, bl, "(", ")", allowJsx) === br - 1) {
              bl++;
              br--;
              bodyWrapped = true;
              continue;
            }
            break;
          }
          if (!bodyWrapped && bl < br && src[bl] === "{" && findBalancedDelimEnd(src, bl, "{", "}", allowJsx) === br - 1) {
            for (const [rs, re] of collectBlockReturns(bl + 1, br - 1)) visit(rs, re, depth + 1);
          } else {
            visit(bl, br, depth + 1);
          }
          return;
        }
        if (src[l] === "{" && findBalancedDelimEnd(src, l, "{", "}", allowJsx) === r - 1) {
          for (const [ps, pe] of splitTop(l + 1, r - 1, ",")) {
            const colParts = splitTop(ps, pe, ":");
            if (colParts.length < 2) continue;
            let rawK = src.slice(colParts[0][0], colParts[0][1]).trim();
            if (rawK.startsWith("[") && rawK.endsWith("]")) rawK = rawK.slice(1, -1).trim();
            if ((rawK.startsWith('"') && rawK.endsWith('"')) || (rawK.startsWith("'") && rawK.endsWith("'")) || (rawK.startsWith(BT) && rawK.endsWith(BT))) {
              rawK = rawK.slice(1, -1).trim();
            }
            if (/^(?:style|sx|css)$/i.test(rawK)) {
              spans.push([colParts[0][1] + 1, pe]);
            }
          }
          return;
        }
        let p = 0, b = 0, br = 0, q = null, ls = "", qPos = -1, qd = 0;
        const pStack = [];
        const tArms = [];
        let curT = l;
        const splits = [];
        for (let k = l; k < r; k++) {
          const kc = src[k];
          if (q) {
            if (kc === "\\\\" && k + 1 < r) { k++; continue; }
            if (q === BT && kc === "$" && k + 1 < r && src[k + 1] === "{") {
              const se = findBalancedDelimEnd(src, k + 1, "{", "}", allowJsx);
              if (se !== -1 && se < r) { ls = "}"; k = se; continue; }
            }
            if (kc === q || (q !== BT && kc === "\\n")) { q = null; ls = kc; }
            continue;
          }
          const reEnd = skipJsRegexLiteral(src, k, ls, l, allowJsx);
          if (reEnd !== -1 && reEnd <= r) { ls = "/"; k = reEnd - 1; continue; }
          if (allowJsx) {
            const je = skipJsxElementInExpr(src, k, r, ls, l);
            if (je !== -1) { ls = ">"; k = je - 1; continue; }
          }
          if (kc === '"' || kc === "'" || kc === BT) q = kc;
          else if (kc === "(") { pStack.push(isCtrlParenBefore(src.slice(Math.max(l, k - 32), k))); p++; ls = kc; }
          else if (kc === ")") { p = Math.max(0, p - 1); ls = pStack.length > 0 && pStack.pop() ? "control)" : kc; }
          else if (kc === "[") { b++; ls = kc; }
          else if (kc === "]") { b = Math.max(0, b - 1); ls = kc; }
          else if (kc === "{") { br++; ls = kc; }
          else if (kc === "}") { br = Math.max(0, br - 1); ls = kc; }
          else if (p === 0 && b === 0 && br === 0) {
            if (kc === "?" && src[k + 1] === "?" && k + 1 < r) { splits.push(k); k++; ls = "?"; }
            else if (kc === "?" && src[k + 1] !== "?" && src[k + 1] !== ".") { if (qPos === -1) qPos = k; qd++; ls = "?"; }
            else if (kc === ":" && qd > 0) {
              qd--;
              if (qd === 0 && qPos !== -1) {
                tArms.push([qPos + 1, k]);
                curT = k + 1;
                qPos = -1;
              }
              ls = ":";
            }
            else if (((kc === "&" && src[k + 1] === "&") || (kc === "|" && src[k + 1] === "|")) && k + 1 < r) { splits.push(k); k++; ls = kc; }
            else if (!/\\s/.test(kc)) ls = kc;
          } else if (!/\\s/.test(kc)) ls = kc;
        }
        if (tArms.length > 0) {
          tArms.push([curT, r]);
          for (const [ts, te] of tArms) visit(ts, te, depth + 1);
        } else if (splits.length > 0) {
          let cs = l;
          for (const op of splits) { visit(cs, op, depth + 1); cs = op + 2; }
          visit(cs, r, depth + 1);
        }
      };
      for (const [as0, ae0] of splitTop(argsStart, argsEnd, ",")) visit(as0, ae0, 0);
      return spans;
    };
    const chainCallSpans = [];
    const attrsTwSpans = [];
    while (true) {
      const saved = pos;
      while (pos < afterStyleTags.length && /\\s/.test(afterStyleTags[pos])) pos++;
      const afterInterGen = skipOptionalTsGeneric(afterStyleTags, pos);
      if (afterInterGen === -1) {
        pos = saved;
        break;
      }
      pos = afterInterGen;
      const cm = /^\\.(?:attrs|withConfig)\\b/.exec(afterStyleTags.slice(pos, pos + 20));
      if (!cm) {
        pos = saved;
        break;
      }
      const isAttrsChain = /^\\.attrs\\b/.test(cm[0]);
      pos += cm[0].length;
      const afterCGen = skipOptionalTsGeneric(afterStyleTags, pos);
      if (afterCGen === -1) {
        pos = saved;
        break;
      }
      pos = afterCGen;
      if (afterStyleTags[pos] !== "(") {
        pos = saved;
        break;
      }
      const cpEnd = findBalancedParenEnd(afterStyleTags, pos, allowJsxInFile, styledAttrEnd);
      if (cpEnd === -1) {
        pos = saved;
        break;
      }
      if (isAttrsChain) {
        attrsTwSpans.push([pos + 1, cpEnd]);
        for (const [vs, ve] of extractAttrsStyleValueSpans(afterStyleTags, pos + 1, cpEnd, allowJsxInFile)) {
          chainCallSpans.push([vs, ve]);
        }
      }
      pos = cpEnd + 1;
    }
    const pushAttrsTwSlices = () => {
      for (const [as, ae] of attrsTwSpans) {
        const rawAttrsText = afterStyleTags.slice(as, ae);
        const attrsBaseLine = lineAtSrc(afterStyleTags, as);
        const aChars = rawAttrsText.split("");
        for (const [cs, ce] of chainCallSpans) {
          if (ce <= as || cs >= ae) continue;
          maskRange(aChars, Math.max(0, cs - as), Math.min(aChars.length, ce - as));
        }
        extraTwSlices.push({ text: aChars.join(""), baseLine: attrsBaseLine });
        scanEmbeddedJsxInSlice(rawAttrsText, attrsBaseLine);
      }
    };
    const pushStyledTargetSlices = () => {
      if (!styledTargetSpan) return;
      const [ts, te] = styledTargetSpan;
      const tText = afterStyleTags.slice(ts, te);
      if (!tText || !tText.includes("<")) return;
      const tBaseLine = lineAtSrc(afterStyleTags, ts);
      extraTwSlices.push({ text: tText, baseLine: tBaseLine });
      scanEmbeddedJsxInSlice(tText, tBaseLine);
    };
    const afterGen = skipOptionalTsGeneric(afterStyleTags, pos);
    if (afterGen === -1) continue;
    const preCall = afterStyleTags.slice(Math.max(0, m.index - 24), m.index);
    if (/\\.\\s*$/.test(preCall) || /\\bfunction\\s*\\*?\\s*$/.test(preCall)) continue;
    const isBareHelper = m[0] === "css" || m[0] === "createGlobalStyle" || m[0] === "keyframes";
    const scanStyleCallArg = (argStart, argEnd) => {
      if (argEnd <= argStart) return;
      const callInner = afterStyleTags.slice(argStart, argEnd);
      const callBaseLine = lineAtSrc(afterStyleTags, argStart);
      const cleanedCall = stripComments(callInner, false, true, true, allowJsxInFile);
      const cleanedCallNoId = maskHexSelectorKeys(stripCssCustomPropDefs(cleanedCall, true, true, allowJsxInFile));
      const onCallCssChunk = (rc, cc, ld) => mergeWaivedFromCss(rc, cc, callBaseLine + ld);
      for (const ch of extractJsStringChunks(
        cleanedCallNoId,
        true,
        onCallCssChunk,
        true,
        { preserveRawTemplates: true, allowRawLitWaivers: true, allowObjPropTemplates: true, allowJsx: allowJsxInFile }
      )) {
        const chLine = callBaseLine + ch.lineDelta;
        if (ch.isRawTpl) {
          const decodedTpl2 = decodeJsCssTemplateEscapes(ch.text, allowJsxInFile);
          const tplCmts2 = [];
          const onTplCmt2 = ch.allowTplWaiver
            ? (k, s0, e0, t0) => tplCmts2.push({ kind: k, start: s0, end: e0, text: t0 })
            : null;
          const strippedTpl2 = stripTokenBlocks(decodedTpl2, true, true, onTplCmt2, allowJsxInFile);
          if (ch.allowTplWaiver && tplCmts2.length > 0) mergeWaivedFromCss(decodedTpl2, tplCmts2, chLine);
          const nonVarTpl2 = stripCssCustomPropDefs(strippedTpl2, false, true, allowJsxInFile);
          pushStyleChunk(maskCssUrls(extractColorsFromTplCss(maskCssNonColorHashes(nonVarTpl2, true, allowJsxInFile), null, 0, allowJsxInFile), true, allowJsxInFile), chLine);
          const onImpNested2 = ch.allowTplWaiver ? (rc, cc, ld) => mergeWaivedFromCss(rc, cc, chLine + ld) : null;
          pushImpChunk(extractImportantFromTplCss(nonVarTpl2, onImpNested2, 0, allowJsxInFile), chLine);
        } else {
          const extractedCh = stripCssCustomPropDefs(stripTokenBlocks(ch.text, true, false), false, false);
          if (extractedCh) {
            pushStyleChunk(maskCssUrls(maskCssQuotedStrings(maskCssNonColorHashes(extractedCh, false))), chLine);
            pushImpChunk(maskCssQuotedStrings(extractedCh), chLine);
          }
        }
      }
    };
    if (afterStyleTags[afterGen] === BT) {
      const btEnd = findTemplateLiteralEnd(afterStyleTags, afterGen, allowJsxInFile);
      if (btEnd === -1) continue;
      pushStyledTargetSlices();
      pushAttrsTwSlices();
      for (let tk = afterGen + 1; tk < btEnd; tk++) {
        if (afterStyleTags[tk] === "\\\\" && tk + 1 < btEnd) {
          tk++;
          continue;
        }
        if (afterStyleTags[tk] === "$" && tk + 1 < btEnd && afterStyleTags[tk + 1] === "{") {
          const eEnd = findBalancedBraceEnd(afterStyleTags, tk + 1, allowJsxInFile);
          if (eEnd === -1 || eEnd >= btEnd) break;
          const exprText = afterStyleTags.slice(tk + 2, eEnd);
          const exprBaseLine = lineAtSrc(afterStyleTags, tk + 2);
          extraTwSlices.push({ text: exprText, baseLine: exprBaseLine });
          scanEmbeddedJsxInSlice(exprText, exprBaseLine);
          tk = eEnd;
        }
      }
      for (const [cs, ce] of chainCallSpans) scanStyleCallArg(cs, ce);
      const innerCss = decodeJsCssTemplateEscapes(afterStyleTags.slice(afterGen + 1, btEnd), allowJsxInFile);
      const tplCmts = [];
      const strippedTpl = stripTokenBlocks(innerCss, true, true, (k, s0, e0, t0) => tplCmts.push({ kind: k, start: s0, end: e0, text: t0 }), allowJsxInFile);
      const tplBaseLine = lineAtSrc(afterStyleTags, afterGen + 1);
      if (tplCmts.length > 0) mergeWaivedFromCss(innerCss, tplCmts, tplBaseLine);
      const nonVarTpl = stripCssCustomPropDefs(strippedTpl, false, true, allowJsxInFile);
      pushStyleChunk(
        extractColorsFromTplCss(maskCssNonColorHashes(nonVarTpl, true, allowJsxInFile), null, 0, allowJsxInFile),
        tplBaseLine
      );
      pushImpChunk(
        extractImportantFromTplCss(nonVarTpl, (rc, cc, ld) => mergeWaivedFromCss(rc, cc, tplBaseLine + ld), 0, allowJsxInFile),
        tplBaseLine
      );
      maskRange(chars, m.index, btEnd + 1);
      taggedCursor = btEnd + 1;
      continue;
    }
    if (afterStyleTags[afterGen] === "(") {
      const callEnd = findBalancedParenEnd(afterStyleTags, afterGen, allowJsxInFile, styledAttrEnd);
      if (callEnd === -1) continue;
      if (isBareHelper && isNonCallHelperDecl(afterStyleTags, m.index, afterGen, callEnd)) continue;
      pushStyledTargetSlices();
      pushAttrsTwSlices();
      const callArgText = afterStyleTags.slice(afterGen + 1, callEnd);
      const callArgBaseLine = lineAtSrc(afterStyleTags, afterGen + 1);
      extraTwSlices.push({ text: callArgText, baseLine: callArgBaseLine });
      scanEmbeddedJsxInSlice(callArgText, callArgBaseLine);
      for (const [cs, ce] of chainCallSpans) scanStyleCallArg(cs, ce);
      scanStyleCallArg(afterGen + 1, callEnd);
      maskRange(chars, m.index, callEnd + 1);
      taggedCursor = callEnd + 1;
    }
  }

  const afterStyled = chars.join("");
  for (const m of afterStyled.matchAll(/(?<![-\\w])(style|css|sx)\\s*=\\s*\\{/g)) {
    if (inJsStr(m.index) || !inRealOpenTagAttrPos(m.index) || inPreSvg(m.index)) continue;
    const attrName = m[1];
    const firstBrace = afterStyled.indexOf("{", m.index);
    const endBrace = findBalancedBraceEnd(afterStyled, firstBrace, allowJsxInFile);
    if (firstBrace !== -1 && endBrace !== -1) {
      const innerRaw = afterStyled.slice(firstBrace + 1, endBrace);
      const attrBaseLine = lineAtSrc(afterStyled, firstBrace + 1);
      const attrJsCmts = [];
      const cleanedAttrJs = stripComments(innerRaw, false, true, true, allowJsxInFile, (kd, s0, e0, t0) => attrJsCmts.push({ kind: kd, start: s0, end: e0, text: t0 }), 0);
      if (attrJsCmts.length > 0) mergeWaivedFromCss(innerRaw, attrJsCmts, attrBaseLine);
      const strippedStyle =
        isSvelte && attrName === "style"
          ? stripSvelteCssPropDecls(cleanedAttrJs)
          : lowerExt === ".astro" && attrName === "style"
          ? stripCssCustomPropDefs(stripSvelteCssPropDecls(cleanedAttrJs), true, true, allowJsxInFile)
          : stripCssCustomPropDefs(cleanedAttrJs, true, true, allowJsxInFile);
      const onAttrCssChunk = (rawCss, cssCmts, ld) => mergeWaivedFromCss(rawCss, cssCmts, attrBaseLine + ld);
      for (const ch of extractJsStringChunks(maskHexSelectorKeys(strippedStyle), true, onAttrCssChunk, true, { preserveRawTemplates: true, allowRawLitWaivers: true, allowObjPropTemplates: true, allowJsx: allowJsxInFile })) {
        const chLine = attrBaseLine + ch.lineDelta;
        if (ch.isRawTpl) {
          const decodedTplAttr = decodeJsCssTemplateEscapes(ch.text, allowJsxInFile);
          const tplCmtsAttr = [];
          const onTplCmtAttr = ch.allowTplWaiver ? (k, s0, e0, t0) => tplCmtsAttr.push({ kind: k, start: s0, end: e0, text: t0 }) : null;
          const strippedTplAttr = stripTokenBlocks(decodedTplAttr, true, true, onTplCmtAttr, allowJsxInFile);
          if (ch.allowTplWaiver && tplCmtsAttr.length > 0) mergeWaivedFromCss(decodedTplAttr, tplCmtsAttr, chLine);
          const nonVarTplAttr = stripCssCustomPropDefs(strippedTplAttr, false, true, allowJsxInFile);
          pushStyleChunk(maskCssUrls(extractColorsFromTplCss(maskCssNonColorHashes(nonVarTplAttr, true, allowJsxInFile), null, 0, allowJsxInFile), true, allowJsxInFile), chLine);
          const onImpNestedAttr = ch.allowTplWaiver ? (rc, cc, ld) => mergeWaivedFromCss(rc, cc, chLine + ld) : null;
          pushImpChunk(extractImportantFromTplCss(nonVarTplAttr, onImpNestedAttr, 0, allowJsxInFile), chLine);
        } else {
          const styleClean = stripCssCustomPropDefs(stripTokenBlocks(ch.text, false), false, false);
          pushStyleChunk(maskCssNonColorHashes(maskCssUrls(maskCssQuotedStrings(styleClean)), false), chLine);
          pushImpChunk(maskCssQuotedStrings(styleClean), chLine);
        }
      }
      maskRange(chars, m.index, endBrace + 1);
    }
  }

  const collectSvelteQuotedWaivers = (attrStr, baseLn) => {
    const s = String(attrStr || "");
    const combinedCmts = [];
    let cssQ = null;
    let inCmt = false;
    let cmtStart = -1;
    let k = 0;
    while (k < s.length) {
      const ch = s[k];
      if (inCmt) {
        if (ch === "{") {
          const eb = findBalancedBraceEnd(s, k);
          if (eb !== -1) {
            k = eb + 1;
            continue;
          }
        }
        if (ch === "*" && s[k + 1] === "/") {
          combinedCmts.push({ kind: "block", start: cmtStart, end: k + 2, text: s.slice(cmtStart, k + 2) });
          inCmt = false;
          cmtStart = -1;
          k += 2;
          continue;
        }
        k++;
        continue;
      }
      if (cssQ) {
        if (ch === "\\\\" && k + 1 < s.length) {
          k += 2;
          continue;
        }
        if (ch === "{") {
          const eb = findBalancedBraceEnd(s, k);
          if (eb !== -1) {
            k = eb + 1;
            continue;
          }
        }
        if (ch === cssQ || ch === "\\n") cssQ = null;
        k++;
        continue;
      }
      if (ch === "\\\\" && k + 1 < s.length) {
        k += 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        cssQ = ch;
        k++;
        continue;
      }
      if (ch === "/" && s[k + 1] === "*") {
        inCmt = true;
        cmtStart = k;
        k += 2;
        continue;
      }
      if (ch === "{") {
        const eb = findBalancedBraceEnd(s, k);
        if (eb !== -1) {
          const jsSeg = s.slice(k + 1, eb);
          const jsCmts = [];
          stripComments(jsSeg, false, true, true, false, (kd, s0, e0, t0) => jsCmts.push({ kind: kd, start: s0, end: e0, text: t0 }), 0);
          for (const jc of jsCmts) {
            combinedCmts.push({ kind: jc.kind, start: k + 1 + jc.start, end: k + 1 + jc.end, text: jc.text });
          }
          k = eb + 1;
          continue;
        }
      }
      k++;
    }
    if (combinedCmts.length > 0) mergeWaivedFromCss(s, combinedCmts, baseLn);
  };

  if (isSvelte) {
    const afterStyledSvelte = chars.join("");
    const svelteDirRe = /(?<![-\\w])style:([-\\w]+)(\\|important)?(?:\\s*=\\s*)?/g;
    let m;
    while ((m = svelteDirRe.exec(afterStyledSvelte)) !== null) {
      if (inJsStr(m.index) || inPreSvg(m.index)) continue;
      const propName = m[1];
      const hasImpMod = Boolean(m[2]);
      const hasAssign = m[0].includes("=");
      const tag = findContainingOpenTag(m.index);
      if (!tag) {
        svelteDirRe.lastIndex = m.index + 6;
        continue;
      }
      let endIdx = m.index + m[0].length;
      let rawVal = "";
      let isQuoted = false;
      let valStartPos = -1;
      if (hasAssign) {
        const valPos = m.index + m[0].length;
        const nextCh = afterStyledSvelte[valPos];
        if (nextCh === '"' || nextCh === "'") {
          const sp = tag.attrStrSpans.find(([as]) => as === valPos);
          if (!sp) {
            svelteDirRe.lastIndex = m.index + 6;
            continue;
          }
          isQuoted = true;
          rawVal = afterStyledSvelte.slice(sp[0] + 1, sp[1] - 1);
          valStartPos = sp[0] + 1;
          endIdx = sp[1];
        } else if (nextCh === "{") {
          const endBrace = findBalancedBraceEnd(afterStyledSvelte, valPos);
          if (endBrace === -1) continue;
          endIdx = endBrace + 1;
          rawVal = afterStyledSvelte.slice(valPos + 1, endBrace);
          valStartPos = valPos + 1;
        } else {
          svelteDirRe.lastIndex = m.index + 6;
          continue;
        }
      }
      if (!propName.startsWith("--")) {
        const dirBaseLine = lineAtSrc(afterStyledSvelte, m.index);
        if (!hasAssign) {
          if (hasImpMod) pushImpChunk(propName + ": var(--_) !important;", dirBaseLine);
        } else if (!isQuoted) {
          const dirValBaseLine = valStartPos !== -1 ? lineAtSrc(afterStyledSvelte, valStartPos) : dirBaseLine;
          const dirCmts = [];
          const dirClean = stripComments(rawVal, false, true, true, false, (kd, s0, e0, t0) => dirCmts.push({ kind: kd, start: s0, end: e0, text: t0 }), 0);
          if (dirCmts.length > 0) mergeWaivedFromCss(rawVal, dirCmts, dirValBaseLine);
          const onDirCssChunk = (rawCss, cssCmts, ld) => mergeWaivedFromCss(rawCss, cssCmts, dirValBaseLine + ld);
          const dirChunks = extractJsStringChunks(dirClean, true, onDirCssChunk, true, {
            preserveRawTemplates: true,
            allowRawLitWaivers: true,
            allowObjPropTemplates: true,
          });
          let emittedImp = false;
          for (const ch of dirChunks) {
            const chLine = dirValBaseLine + ch.lineDelta;
            if (ch.isRawTpl) {
              const decodedTplDir = decodeJsCssTemplateEscapes(ch.text, false);
              const tplCmtsDir = [];
              const onTplCmtDir = ch.allowTplWaiver
                ? (k, s0, e0, t0) => tplCmtsDir.push({ kind: k, start: s0, end: e0, text: t0 })
                : null;
              const strippedTplDir = stripTokenBlocks(decodedTplDir, true, true, onTplCmtDir);
              if (ch.allowTplWaiver && tplCmtsDir.length > 0) mergeWaivedFromCss(decodedTplDir, tplCmtsDir, chLine);
              pushStyleChunk(
                propName + ": " + maskCssUrls(extractColorsFromTplCss(maskCssNonColorHashes(strippedTplDir, true), null)) + ";",
                chLine
              );
              const onImpNestedDir = ch.allowTplWaiver ? (rc, cc, ld) => mergeWaivedFromCss(rc, cc, chLine + ld) : null;
              const impTplDir = extractImportantFromTplCss(strippedTplDir, onImpNestedDir);
              pushImpChunk(propName + ": " + impTplDir + (hasImpMod && !emittedImp ? " !important" : "") + ";", chLine);
              if (hasImpMod && !emittedImp) emittedImp = true;
            } else {
              const dirCssClean = stripTokenBlocks(ch.text, false);
              pushStyleChunk(
                propName + ": " + maskCssNonColorHashes(maskCssUrls(maskCssQuotedStrings(dirCssClean)), false) + ";",
                chLine
              );
              const impText =
                propName + ": " + maskCssQuotedStrings(dirCssClean) + (hasImpMod && !emittedImp ? " !important" : "") + ";";
              if (hasImpMod && !emittedImp) emittedImp = true;
              pushImpChunk(impText, chLine);
            }
          }
          if (hasImpMod && !emittedImp) {
            pushImpChunk(propName + ": var(--_) !important;", dirBaseLine);
          }
        } else {
          const dirValBaseLine = valStartPos !== -1 ? lineAtSrc(afterStyledSvelte, valStartPos) : dirBaseLine;
          if (rawVal.includes("{")) {
            collectSvelteQuotedWaivers(rawVal, dirValBaseLine);
          } else {
            const dirCssCmts = [];
            stripComments(rawVal, true, false, false, false, (kd, s0, e0, t0) => dirCssCmts.push({ kind: kd, start: s0, end: e0, text: t0 }), 0);
            if (dirCssCmts.length > 0) mergeWaivedFromCss(rawVal, dirCssCmts, dirValBaseLine);
          }
          const strippedDir = rawVal.includes("{")
            ? extractColorsFromSvelteQuoted(stripSvelteQuotedStyleForColors(rawVal))
            : maskCssQuotedStrings(stripComments(rawVal, true, false, false));
          pushStyleChunk(propName + ": " + maskCssUrls(strippedDir) + ";", dirValBaseLine);
          const impDir = rawVal.includes("{")
            ? extractImportantFromSvelteQuoted(stripSvelteQuotedStyleForColors(rawVal))
            : strippedDir;
          pushImpChunk(propName + ": " + impDir + (hasImpMod ? " !important" : "") + ";", dirValBaseLine);
        }
      }
      maskRange(chars, m.index, endIdx);
      svelteDirRe.lastIndex = endIdx;
    }
  }

  const afterJsx = chars.join("");
  const styleAttrRe =
    isHtmlOnly || lowerExt === ".vue"
      ? /(?<![-\\w])style\\s*=\\s*(?=["'])/gi
      : /(?<![-\\w])style\\s*=\\s*(?=["'])/g;
  let sm;
  while ((sm = styleAttrRe.exec(afterJsx)) !== null) {
    const valPos = sm.index + sm[0].length;
    const tag = findContainingOpenTag(sm.index);
    const sp = tag ? tag.attrStrSpans.find(([as]) => as === valPos) : null;
    if (inJsStr(sm.index) || !sp || inPreSvg(sm.index)) {
      styleAttrRe.lastIndex = sm.index + 5;
      continue;
    }
    const matchEnd = sp[1];
    const attrCss = afterJsx.slice(sp[0] + 1, sp[1] - 1);
    const isColonBound = sm.index > 0 && afterJsx[sm.index - 1] === ":";
    const trimmedAttr = attrCss.trim();
    const isSingleBracedObj =
      trimmedAttr.startsWith("{") && findBalancedBraceEnd(trimmedAttr, 0) === trimmedAttr.length - 1;
    const isBoundObj = isColonBound || (!isSvelte && isSingleBracedObj);
    const attrBaseLine = lineAtSrc(afterJsx, sp[0] + 1);
    let strippedAttr;
    if (isBoundObj) {
      const boundCmts = [];
      const noBoundCmts = stripComments(attrCss, false, true, true, false, (kd, s0, e0, t0) => boundCmts.push({ kind: kd, start: s0, end: e0, text: t0 }), 0);
      if (boundCmts.length > 0) mergeWaivedFromCss(attrCss, boundCmts, attrBaseLine);
      strippedAttr = stripSvelteCssPropDecls(stripCssCustomPropDefs(noBoundCmts, true, true));
    } else if (isSvelte && attrCss.includes("{")) {
      collectSvelteQuotedWaivers(attrCss, attrBaseLine);
      strippedAttr = stripStaticCssInSvelteQuoted(attrCss);
    } else {
      const staticCmts = [];
      const noStaticCmts = stripComments(attrCss, true, false, false, false, (kd, s0, e0, t0) => staticCmts.push({ kind: kd, start: s0, end: e0, text: t0 }), 0);
      if (staticCmts.length > 0) mergeWaivedFromCss(attrCss, staticCmts, attrBaseLine);
      strippedAttr = stripCssCustomPropDefs(maskCssQuotedStrings(noStaticCmts), false, false);
    }
    if (isBoundObj) {
      const onBoundCssChunk = (rawCss, cssCmts, ld) => mergeWaivedFromCss(rawCss, cssCmts, attrBaseLine + ld);
      for (const ch of extractJsStringChunks(maskHexSelectorKeys(strippedAttr), true, onBoundCssChunk, true, { preserveRawTemplates: true, allowRawLitWaivers: true, allowObjPropTemplates: true })) {
        const chLine = attrBaseLine + ch.lineDelta;
        if (ch.isRawTpl) {
          const decodedTplBound = decodeJsCssTemplateEscapes(ch.text, false);
          const tplCmtsBound = [];
          const onTplCmtBound = ch.allowTplWaiver ? (k, s0, e0, t0) => tplCmtsBound.push({ kind: k, start: s0, end: e0, text: t0 }) : null;
          const strippedTplBound = stripTokenBlocks(decodedTplBound, true, true, onTplCmtBound);
          if (ch.allowTplWaiver && tplCmtsBound.length > 0) mergeWaivedFromCss(decodedTplBound, tplCmtsBound, chLine);
          const nonVarTplBound = stripCssCustomPropDefs(strippedTplBound, false, true);
          pushStyleChunk(maskCssUrls(extractColorsFromTplCss(maskCssNonColorHashes(nonVarTplBound, true), null)), chLine);
          const onImpNestedBound = ch.allowTplWaiver ? (rc, cc, ld) => mergeWaivedFromCss(rc, cc, chLine + ld) : null;
          pushImpChunk(extractImportantFromTplCss(nonVarTplBound, onImpNestedBound), chLine);
        } else {
          const styleClean = stripCssCustomPropDefs(stripTokenBlocks(ch.text, false), false, false);
          pushStyleChunk(maskCssNonColorHashes(maskCssUrls(maskCssQuotedStrings(styleClean)), false), chLine);
          pushImpChunk(maskCssQuotedStrings(styleClean), chLine);
        }
      }
    } else {
      const colorAttr = isSvelte && attrCss.includes("{") ? extractColorsFromSvelteQuoted(strippedAttr) : strippedAttr;
      pushStyleChunk(maskCssUrls(colorAttr), attrBaseLine);
      pushImpChunk(isSvelte && attrCss.includes("{") ? extractImportantFromSvelteQuoted(strippedAttr) : strippedAttr, attrBaseLine);
    }
    maskRange(chars, sm.index, matchEnd);
    styleAttrRe.lastIndex = matchEnd;
  }

  const afterStyleAttrs = chars.join("");
  const cssAttrRe = /(?<![:-\\w])css\\s*=\\s*(?=["'])/g;
  let cm;
  while ((cm = cssAttrRe.exec(afterStyleAttrs)) !== null) {
    const valPos = cm.index + cm[0].length;
    const tag = findContainingOpenTag(cm.index);
    const sp = tag ? tag.attrStrSpans.find(([as]) => as === valPos) : null;
    if (inJsStr(cm.index) || !sp || inPreSvg(cm.index)) {
      cssAttrRe.lastIndex = cm.index + 3;
      continue;
    }
    const matchEnd = sp[1];
    const attrCss = afterStyleAttrs.slice(sp[0] + 1, sp[1] - 1);
    const attrBaseLine = lineAtSrc(afterStyleAttrs, sp[0] + 1);
    if (isSvelte && attrCss.includes("{")) {
      collectSvelteQuotedWaivers(attrCss, attrBaseLine);
      const strippedAttr = stripStaticCssInSvelteQuoted(attrCss);
      const colorAttr = stripTokenBlocks(extractColorsFromSvelteQuoted(strippedAttr), false);
      pushStyleChunk(maskCssNonColorHashes(maskCssUrls(colorAttr), false), attrBaseLine);
      pushImpChunk(stripTokenBlocks(extractImportantFromSvelteQuoted(strippedAttr), false), attrBaseLine);
    } else {
      const staticCmts = [];
      const noStaticCmts = stripComments(attrCss, true, false, false, false, (kd, s0, e0, t0) => staticCmts.push({ kind: kd, start: s0, end: e0, text: t0 }), 0);
      if (staticCmts.length > 0) mergeWaivedFromCss(attrCss, staticCmts, attrBaseLine);
      const cleanCssAttr = maskCssQuotedStrings(stripCssCustomPropDefs(stripTokenBlocks(noStaticCmts, false), false, false));
      pushStyleChunk(maskCssNonColorHashes(maskCssUrls(cleanCssAttr), false), attrBaseLine);
      pushImpChunk(cleanCssAttr, attrBaseLine);
    }
    maskRange(chars, cm.index, matchEnd);
    cssAttrRe.lastIndex = matchEnd;
  }

  return {
    styleSurface: styleChunks.map((c) => c.text).join("\\n"),
    styleChunks,
    importantSurface: impChunks.map((c) => c.text).join("\\n"),
    importantChunks: impChunks,
    deferredCssWaivers,
    extraTwSlices,
    extraSvgSlices,
    remainder: chars.join(""),
  };
}

const EXCLUDED_REL_RE =
  /(\\.test\\.|\\.spec\\.|__tests__\\/|(^|\\/)(?:\\.git|node_modules|dist|build|\\.next|\\.nuxt|\\.svelte-kit|\\.turbo|\\.vite|coverage|draft|demos?|demo\\d+|examples?|samples?|docs\\/status|audit-output|dsaf-audit-output|playwright-report|test-results|_site|src-tauri|\\.vercel-static|\\.storybook-public|__pycache__|\\.venv|tests?|fixtures|__fixtures__|_audit|_vendor|storybook-static)\\/|\\.min\\.(?:css|js)$|\\.bundle\\.(?:css|js|mjs)$|(^|\\/)(?:public\\/assets|static\\/chunks|vendor|ios\\/App\\/App\\/public|android\\/app\\/src\\/main\\/assets\\/public)\\/)/i;

const hasSkippedDirSegment = (p) =>
  String(p || "")
    .split(/[\\\\/]+/)
    .filter(Boolean)
    .some((seg) => SKIP.has(seg) || (seg !== "." && seg !== ".." && seg.startsWith(".")));

function safeReal(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function findNearestRepoRoot(startDir) {
  let cur = resolve(startDir);
  while (true) {
    if (existsSync(join(cur, ".git")) || existsSync(join(cur, "package.json"))) return safeReal(cur);
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function isRelWithin(relPath) {
  return relPath === "" || (relPath !== ".." && !relPath.startsWith("../") && !isAbsolute(relPath));
}

function walk(dir, root, out = [], seenDirs = new Set(), realRootDir = safeReal(root), seenFiles = new Set()) {
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  const normKey = (p) => (ciFs ? p.toLowerCase() : p);
  const queue = [dir];
  const symQueue = [];
  const symFiles = [];
  while (queue.length > 0 || symQueue.length > 0) {
    const curDir = queue.length > 0 ? queue.shift() : symQueue.shift();
    const realDir = safeReal(curDir);
    const dirKey = normKey(realDir);
    if (seenDirs.has(dirKey)) continue;
    seenDirs.add(dirKey);
    let entries;
    try {
      entries = readdirSync(curDir, { withFileTypes: true }).sort(
        (a, b) => Number(a.isSymbolicLink()) - Number(b.isSymbolicLink()) || a.name.localeCompare(b.name, "en")
      );
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) continue;
      const relDir = relative(root, curDir).replace(/\\\\/g, "/") || ".";
      console.error("ERROR: Failed to read directory " + escLog(relDir) + ": " + escLog(err && err.message ? err.message : String(err)));
      process.exit(2);
    }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      const full = join(curDir, e.name);
      const isSym = e.isSymbolicLink();
      let st;
      let realT;
      if (isSym) {
        try {
          st = statSync(full);
          realT = realpathSync(full);
        } catch {
          continue;
        }
      } else {
        st = e.isDirectory() ? { isDirectory: () => true, isFile: () => false } : e.isFile() ? { isDirectory: () => false, isFile: () => true } : null;
        if (!st) {
          try {
            st = statSync(full);
          } catch {
            continue;
          }
        }
        realT = safeReal(full);
      }
      const isDir = st.isDirectory();
      if (isDir && e.name.startsWith(".")) continue;
      const entryRel = relative(root, full).replace(/\\\\/g, "/");
      if (isDir) {
        if (entryRel && (hasSkippedDirSegment(entryRel) || EXCLUDED_REL_RE.test(entryRel + "/"))) continue;
      } else if (entryRel && EXCLUDED_REL_RE.test(entryRel)) {
        continue;
      }
      if (SKIP.has(basename(realT)) || (isDir && basename(realT).startsWith("."))) continue;
      const realRel = relative(realRootDir, realT).replace(/\\\\/g, "/");
      if (!isRelWithin(realRel)) continue;
      if (isDir) {
        if (realRel && (hasSkippedDirSegment(realRel) || EXCLUDED_REL_RE.test(realRel + "/"))) continue;
      } else {
        const dirPart = dirname(realRel);
        if (EXCLUDED_REL_RE.test(realRel) || (dirPart !== "." && hasSkippedDirSegment(dirPart))) continue;
      }
      if (isDir) {
        if (seenDirs.has(normKey(realT))) continue;
        if (isSym) symQueue.push(full);
        else queue.push(full);
      } else if (st.isFile() && EXTS.has(extname(e.name).toLowerCase())) {
        const rel = entryRel;
        if (!EXCLUDED_REL_RE.test(rel)) {
          const fileKey = normKey(realT);
          if (isSym) {
            symFiles.push({ rel, full, fileKey });
          } else if (!seenFiles.has(fileKey)) {
            seenFiles.add(fileKey);
            out.push({ rel, full });
          }
        }
      }
    }
  }
  for (const sf of symFiles.sort((a, b) => a.rel.localeCompare(b.rel, "en"))) {
    if (seenFiles.has(sf.fileKey)) continue;
    seenFiles.add(sf.fileKey);
    out.push({ rel: sf.rel, full: sf.full });
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel, "en"));
}

function stripHtmlSource(rawHtml, isSvelte = false, isVue = false, isAstro = false, onComment = null) {
  const out = [];
  let i = 0;
  const len = rawHtml.length;
  const isBraceMarkup = isSvelte || isAstro;
  const isHtmlOnlySrc = !isSvelte && !isVue && !isAstro;
  if (isAstro) {
    const fm = splitAstroFrontmatter(rawHtml);
    if (fm) {
      out.push(rawHtml.slice(0, fm.openEnd));
      out.push(stripComments(rawHtml.slice(fm.openEnd, fm.closeStart), false, true, true, false, onComment, fm.openEnd));
      out.push(rawHtml.slice(fm.closeStart, fm.closeEnd));
      i = fm.closeEnd;
    }
  }
  while (i < len) {
    if (isBraceMarkup && rawHtml[i] === "{") {
      const bEnd = findBalancedBraceEnd(rawHtml, i, isAstro);
      if (bEnd !== -1) {
        out.push("{" + stripComments(rawHtml.slice(i + 1, bEnd), false, true, true, isAstro, onComment, i + 1) + "}");
        i = bEnd + 1;
        continue;
      }
    }
    if (isVue && rawHtml.startsWith("{{", i)) {
      const bEnd = findBalancedBraceEnd(rawHtml, i);
      if (bEnd >= i + 3 && rawHtml[bEnd - 1] === "}") {
        out.push("{{" + stripComments(rawHtml.slice(i + 2, bEnd - 1), false, true, true, false, onComment, i + 2) + "}}");
        i = bEnd + 1;
        continue;
      }
    }
    if (rawHtml.startsWith("<!--", i)) {
      const end = findHtmlCommentClose(rawHtml, i);
      const stop = end === -1 ? len : end;
      if (onComment) onComment("html", i, stop, rawHtml.slice(i, stop));
      for (let k = i; k < stop; k++) out.push(rawHtml[k] === "\\n" ? "\\n" : " ");
      i = stop;
      continue;
    }
    if (rawHtml[i] === "<" && rawHtml[i + 1] === "/") {
      const closeM = /^<\\/[A-Za-z][A-Za-z0-9_.:-]*\\s*>/.exec(rawHtml.slice(i, i + 80));
      if (closeM) {
        out.push(closeM[0]);
        i += closeM[0].length;
        continue;
      }
      out.push("<");
      i++;
      continue;
    }
    if (rawHtml[i] === "<" && /[A-Za-z]/.test(rawHtml[i + 1] || "")) {
      const candOpenM = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\\s/>])/.exec(rawHtml.slice(i, i + 64));
      if (!candOpenM) {
        out.push("<");
        i++;
        continue;
      }
      const isScript = isHtmlOnlySrc ? candOpenM[1].toLowerCase() === "script" : candOpenM[1] === "script";
      const isStyleTag = isHtmlOnlySrc ? candOpenM[1].toLowerCase() === "style" : candOpenM[1] === "style";
      const isRcdataTag = isHtmlOnlySrc
        ? candOpenM[1].toLowerCase() === "title" || candOpenM[1].toLowerCase() === "textarea"
        : candOpenM[1] === "title" || candOpenM[1] === "textarea";
      let j = i + candOpenM[0].length;
      let q = null;
      let inBrackQ = false;
      let brackDepth = 0;
      let sawEq = false;
      let validTag = false;
      const tagParts = [candOpenM[0]];
      let segStart = j;
      while (j < len) {
        const c = rawHtml[j];
        if (q) {
          if (inBrackQ && c === "\\\\" && j + 1 < len) { j += 2; continue; }
          if (isSvelte && !inBrackQ && c === "{") {
            const bEnd = findBalancedBraceEnd(rawHtml, j, false);
            if (bEnd !== -1) {
              tagParts.push(rawHtml.slice(segStart, j));
              tagParts.push("{" + stripComments(rawHtml.slice(j + 1, bEnd), false, true, true, false, onComment, j + 1) + "}");
              j = bEnd + 1;
              segStart = j;
              continue;
            }
          }
          if (c === q) {
            q = null;
            inBrackQ = false;
          }
        } else if (c === "[") {
          brackDepth++;
          sawEq = false;
        } else if (c === "]") {
          brackDepth = Math.max(0, brackDepth - 1);
          sawEq = false;
        } else if (c === "=" && brackDepth === 0) {
          sawEq = true;
        } else if (c === '"' || c === "'") {
          if (brackDepth > 0) {
            q = c;
            inBrackQ = true;
            sawEq = false;
          } else if (!sawEq) {
            validTag = false;
            break;
          } else {
            q = c;
            inBrackQ = false;
            sawEq = false;
          }
        } else if (isBraceMarkup && brackDepth === 0 && c === "{") {
          const bEnd = findBalancedBraceEnd(rawHtml, j, isAstro);
          if (bEnd !== -1) {
            tagParts.push(rawHtml.slice(segStart, j));
            tagParts.push("{" + stripComments(rawHtml.slice(j + 1, bEnd), false, true, true, isAstro, onComment, j + 1) + "}");
            sawEq = false;
            j = bEnd + 1;
            segStart = j;
            continue;
          }
        } else if (c === "<" && brackDepth === 0) {
          validTag = false;
          break;
        } else if (c === ">" && brackDepth === 0) {
          validTag = true;
          j++;
          break;
        } else if (!/\\s/.test(c)) {
          sawEq = false;
        }
        j++;
      }
      if (!validTag) {
        out.push("<");
        i++;
        continue;
      }
      tagParts.push(rawHtml.slice(segStart, j));
      const openTag = tagParts.join("");
      const isSelfClosing = /\\/\\s*>$/.test(openTag);
      out.push(openTag);
      i = j;
      if (!isSelfClosing && (isScript || isStyleTag || isRcdataTag)) {
        let bodyEnd = len;
        let closeText = "";
        let nextPos = len;
        if (isScript) {
          const closeInfo = findScriptCloseRaw(rawHtml, i);
          if (closeInfo) {
            bodyEnd = closeInfo.closeStart;
            closeText = closeInfo.closeText;
            nextPos = closeInfo.closeEnd;
          }
        } else if (isStyleTag) {
          const isScssTag = isScssStyleLang(getOpenTagAttrValue(openTag, "lang"));
          const closeInfo = findStyleTagClose(rawHtml, i, isScssTag, false, !isHtmlOnlySrc);
          if (closeInfo) {
            bodyEnd = closeInfo.closeStart;
            closeText = closeInfo.closeText;
            nextPos = closeInfo.closeEnd;
          }
        } else {
          const closeInfo = findRcdataTagClose(rawHtml, i, candOpenM[1].toLowerCase(), isHtmlOnlySrc);
          if (closeInfo) {
            bodyEnd = closeInfo.closeStart;
            closeText = closeInfo.closeText;
            nextPos = closeInfo.closeEnd;
          }
        }
        const body = rawHtml.slice(i, bodyEnd);
        if (isScript) {
          if (/^(?:application\\/(?:ld\\+)?json|importmap)$/i.test(getOpenTagAttrValue(openTag, "type"))) {
            out.push(body);
          } else {
            out.push(stripComments(body, false, true, true, isJsxScriptLang(getOpenTagAttrValue(openTag, "lang")), onComment, i));
          }
        } else if (isStyleTag) {
          if (onComment) {
            const isScssTag2 = isScssStyleLang(getOpenTagAttrValue(openTag, "lang"));
            stripComments(body, true, isScssTag2, false, false, onComment, i);
          }
          out.push(body);
        } else {
          out.push(body);
        }
        if (closeText) {
          out.push(closeText);
        }
        i = nextPos;
      }
      continue;
    }
    out.push(rawHtml[i]);
    i++;
  }
  return out.join("");
}

${DIALECT_HELPERS_SRC}

const escLog = (v) =>
  String(v ?? "").replace(/[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]/g, (c) => {
    const code = c.charCodeAt(0);
    return code <= 0xff ? "\\\\x" + code.toString(16).padStart(2, "0") : "\\\\u" + code.toString(16).padStart(4, "0");
  });

const root = resolve(process.argv[2] || ".");
if (!existsSync(root)) {
  console.error("Path not found:", escLog(root));
  process.exit(2);
}

function parseNumCap(name, fallback = null) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    console.error("Invalid numeric cap for " + name + ": " + escLog(raw));
    process.exit(2);
  }
  return n;
}

const maxColors = parseNumCap("DSAF_MAX_HARDCODED_COLORS", 0);
const maxImportant = parseNumCap("DSAF_MAX_IMPORTANT", 0);
const maxTwArbitrary = parseNumCap("DSAF_MAX_TW_ARBITRARY", 0);
const maxSvgColors = parseNumCap("DSAF_MAX_SVG_COLORS", null);
const maxSwatchColors = parseNumCap("DSAF_MAX_SWATCH_COLORS", null);

// Open Graph image templates (ci-report.mjs OG_TEMPLATE_FILE_RE): satori or takumi rasterise them to a PNG, so their
// colors and arbitrary Tailwind values are out of scope, as in dsaf-hook.mjs.
const OG_TEMPLATE_FILE_RE = ${OG_TEMPLATE_FILE_RE};
let styleColors = 0;
let important = 0;
let twArbitrary = 0;
let svgColors = 0;
let swatchColors = 0;
const findings = [];
// Files in scope that were not analysed: always listed, and a gate failure with DSAF_FAIL_ON_SKIPPED=1.
const skippedFiles = [];
const weakWaivers = new Map();
let scanRel = "";

let targets = [];
{
  const realRoot = safeReal(root);
  const realCwd = safeReal(process.cwd());
  const rawArgRel = relative(realCwd, realRoot).replace(/\\\\/g, "/");
  const insideCwd = isRelWithin(rawArgRel);
  const rootSt = statSync(root);
  if (rootSt.isFile()) {
    const bName = basename(root);
    let skipFile = !EXTS.has(extname(bName).toLowerCase());
    if (!skipFile) {
      if (insideCwd && rawArgRel) {
        const dPart = dirname(rawArgRel);
        skipFile = EXCLUDED_REL_RE.test(rawArgRel) || (dPart !== "." && hasSkippedDirSegment(dPart));
      } else {
        const repoR = findNearestRepoRoot(dirname(realRoot));
        const relR = repoR ? relative(repoR, realRoot).replace(/\\\\/g, "/") : "";
        if (repoR && relR && isRelWithin(relR)) {
          const dPart = dirname(relR);
          skipFile = EXCLUDED_REL_RE.test(relR) || (dPart !== "." && hasSkippedDirSegment(dPart));
        } else {
          const parentB = basename(dirname(realRoot));
          skipFile = EXCLUDED_REL_RE.test(bName) || SKIP.has(parentB) || EXCLUDED_REL_RE.test(parentB + "/");
        }
      }
    }
    if (!skipFile) {
      targets = [{ rel: bName, full: root }];
    }
  } else if (rootSt.isDirectory()) {
    let skipDir = false;
    if (insideCwd) {
      skipDir = Boolean(rawArgRel) && (hasSkippedDirSegment(rawArgRel) || EXCLUDED_REL_RE.test(rawArgRel + "/"));
    } else {
      const repoR = findNearestRepoRoot(realRoot);
      const relR = repoR ? relative(repoR, realRoot).replace(/\\\\/g, "/") : "";
      if (repoR && relR && isRelWithin(relR)) {
        skipDir = hasSkippedDirSegment(relR) || EXCLUDED_REL_RE.test(relR + "/");
      } else {
        const bReal = basename(realRoot);
        skipDir = SKIP.has(bReal) || (!repoR && EXCLUDED_REL_RE.test(bReal + "/"));
      }
    }
    if (!skipDir) {
      targets = walk(root, root);
    }
  }
}

const rawMaxFileBytes = parseNumCap("DSAF_MAX_FILE_BYTES", 1_000_000);
const maxFileBytes = rawMaxFileBytes === 0 ? Infinity : rawMaxFileBytes;
const mergeSpanIntervals = (spans) => {
  if (!Array.isArray(spans) || spans.length === 0) return [];
  const sorted = spans.filter((sp) => Array.isArray(sp) && sp[1] > sp[0]).slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (sorted.length === 0) return [];
  const merged = [[sorted[0][0], sorted[0][1]]];
  for (let k = 1; k < sorted.length; k++) {
    const prev = merged[merged.length - 1];
    if (sorted[k][0] <= prev[1]) {
      if (sorted[k][1] > prev[1]) prev[1] = sorted[k][1];
    } else {
      merged.push([sorted[k][0], sorted[k][1]]);
    }
  }
  return merged;
};
const hasMergedSpanAt = (merged, idx) => {
  let lo = 0;
  let hi = merged.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [a, b] = merged[mid];
    if (idx < a) hi = mid - 1;
    else if (idx >= b) lo = mid + 1;
    else return true;
  }
  return false;
};

for (const { rel, full } of targets) {
  scanRel = rel;
  let fileSt;
  try {
    fileSt = statSync(full);
  } catch (err) {
    skippedFiles.push({ file: rel, reason: "unreadable (" + ((err && err.code) || "error") + ")" });
    continue;
  }
  if (!fileSt.isFile()) {
    skippedFiles.push({ file: rel, reason: "not a regular file" });
    continue;
  }
  if (fileSt.size > maxFileBytes) {
    skippedFiles.push({ file: rel, reason: "too-large (" + fileSt.size + " bytes > " + maxFileBytes + ", DSAF_MAX_FILE_BYTES)" });
    continue;
  }
  let rawSrc;
  try {
    const decoded = decodeSourceBytes(readFileSync(full));
    if (decoded === null) {
      skippedFiles.push({ file: rel, reason: "binary-content" });
      continue;
    }
    rawSrc = (decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded).replace(/\\r\\n?/g, "\\n");
  } catch (err) {
    console.error("ERROR: Failed to read " + escLog(rel) + ": " + escLog(err && err.message ? err.message : String(err)));
    process.exit(2);
  }
  if (rawSrc.length > 100_000 && rawSrc.split("\\n").length < 5) {
    skippedFiles.push({ file: rel, reason: "minified (over 100000 characters on fewer than 5 lines)" });
    continue;
  }
  const origLowerRel = rel.toLowerCase();
  const origExt = extname(origLowerRel);
  const raw =
    origExt === ".less"
      ? projectLessAsScss(rawSrc, { blankVarDefs: true }).text
      : origExt === ".mdx"
      ? projectMdxAsAstro(rawSrc)
      : rawSrc;
  const dialectAliasExt =
    origExt === ".less"
      ? ".scss"
      : origExt === ".pcss" || origExt === ".postcss"
      ? ".css"
      : origExt === ".mdx"
      ? ".astro"
      : "";
  const lowerRel = dialectAliasExt ? origLowerRel + dialectAliasExt : origLowerRel;
  const fileExt = dialectAliasExt || origExt;
  const isStyle = lowerRel.endsWith(".css") || lowerRel.endsWith(".scss");

  let sHits = 0;
  let iHits = 0;
  let svgHits = 0;
  let swHits = 0;

${scanTwHashVariantSpans}

function maskTwHashVariants(src) {
  const spans = scanTwHashVariantSpans(src);
  if (spans.length === 0) return String(src || "");
  const chars = String(src || "").split("");
  for (const [vs, ve] of spans) maskRange(chars, vs, ve);
  return chars.join("");
}

function extractTailwindClassAnalysis(remainder, styleChunksOrSurface, isMarkupSfc = false, ext = "", extraTwSlices = []) {
  const s = String(remainder || "");
  const regions = computeMarkupRegions(s, isMarkupSfc, ext);
  const proseMerged = mergeSortedSpansLocal(regions.proseSpans);
  const strMerged = mergeSortedSpansLocal(regions.strSpans);
  const inProse = (idx) => hasSpanAtLocal(proseMerged, idx);
  const inJsStr = (idx) => hasSpanAtLocal(strMerged, idx);
  const lowerExt = String(ext || "").toLowerCase();
  const isSvelte = lowerExt === ".svelte";
  const isHtmlOnly = lowerExt === ".html" || lowerExt === ".htm";
  const isAstro = lowerExt === ".astro";
  const allowExprJsx = isMarkupSfc
    ? isAstro
    : !lowerExt || lowerExt === ".tsx" || lowerExt === ".jsx" || lowerExt === ".js" || lowerExt === ".mjs" || lowerExt === ".cjs";
  const collectNonJsxSubspans = (str, startIdx, endIdx) => {
    if (!allowExprJsx || endIdx <= startIdx || !str.slice(startIdx, endIdx).includes("<")) {
      return startIdx < endIdx ? [[startIdx, endIdx]] : [];
    }
    const BT = String.fromCharCode(96);
    const exclusions = [];
    const scanExcl = (a, b, initLs = "", exclDepth = 0) => {
      if (exclDepth > 48) return;
      let k = a;
      let ls = initLs;
      const pSt = [];
      while (k < b) {
        const c = str[k];
        const nxt = k + 1 < b ? str[k + 1] : "";
        if (c === "/" && nxt === "*") {
          const ce = str.indexOf("*/", k + 2);
          k = ce === -1 || ce + 2 > b ? b : ce + 2;
          continue;
        }
        if (c === "/" && nxt === "/") {
          const nl = str.indexOf("\\n", k + 2);
          k = nl === -1 || nl + 1 > b ? b : nl + 1;
          continue;
        }
        const reEnd = skipJsRegexLiteral(str, k, ls, a, allowExprJsx);
        if (reEnd !== -1 && reEnd <= b) {
          ls = "/";
          k = reEnd;
          continue;
        }
        if (c === '"' || c === "'") {
          let qk = k + 1;
          while (qk < b) {
            if (str[qk] === "\\\\" && qk + 1 < b) { qk += 2; continue; }
            if (str[qk] === c || str[qk] === "\\n") break;
            qk++;
          }
          ls = c;
          k = qk < b && str[qk] === c ? qk + 1 : qk;
          continue;
        }
        if (c === BT) {
          let tk = k + 1;
          while (tk < b) {
            if (str[tk] === "\\\\" && tk + 1 < b) { tk += 2; continue; }
            if (str[tk] === "$" && tk + 1 < b && str[tk + 1] === "{") {
              const be = findBalancedDelimEnd(str, tk + 1, "{", "}", allowExprJsx);
              if (be !== -1 && be < b) {
                scanExcl(tk + 2, be, "{", exclDepth + 1);
                tk = be + 1;
                continue;
              }
            }
            if (str[tk] === BT) { tk++; break; }
            tk++;
          }
          ls = BT;
          k = tk;
          continue;
        }
        if (c === "<") {
          const jsxEnd = skipJsxElementInExpr(str, k, b, ls, a);
          if (jsxEnd !== -1 && jsxEnd <= b) {
            exclusions.push([k, jsxEnd]);
            ls = ">";
            k = jsxEnd;
            continue;
          }
        }
        if (c === "(") {
          pSt.push(isCtrlParenBefore(str.slice(Math.max(a, k - 512), k)));
          ls = "(";
        } else if (c === ")") {
          ls = pSt.length > 0 && pSt.pop() ? "control)" : ")";
        } else if (!/\\s/.test(c)) {
          ls = c === ">" && k > a && str[k - 1] === "=" ? "=>" : c;
        }
        k++;
      }
    };
    scanExcl(startIdx, endIdx, "");
    if (exclusions.length === 0) return [[startIdx, endIdx]];
    exclusions.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const out = [];
    let cur = startIdx;
    for (const [es, ee] of exclusions) {
      if (es > cur) out.push([cur, Math.min(es, endIdx)]);
      if (ee > cur) cur = Math.min(ee, endIdx);
    }
    if (cur < endIdx) out.push([cur, endIdx]);
    return out;
  };
  let cachedTwNlSrc = null;
  let cachedTwNlOffsets = [];
  const lineAtOff = (srcText, off) => {
    if (srcText !== cachedTwNlSrc) {
      cachedTwNlSrc = srcText;
      cachedTwNlOffsets = [];
      for (let li = 0; li < srcText.length; li++) if (srcText[li] === "\\n") cachedTwNlOffsets.push(li);
    }
    const limit = off < srcText.length ? off : srcText.length;
    let lo = 0;
    let hi = cachedTwNlOffsets.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cachedTwNlOffsets[mid] < limit) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
  const unescapeJsTwChunk = (str) => {
    const raw = String(str || "");
    if (!raw.includes("\\\\")) return raw;
    let out = "";
    let deferredNl = 0;
    let inToken = false;
    const flushNl = () => {
      if (deferredNl > 0) {
        out += "\\n".repeat(deferredNl);
        deferredNl = 0;
      }
    };
    for (let i = 0; i < raw.length; ) {
      if (raw[i] === "\\\\" && i + 1 < raw.length) {
        if (raw[i + 1] === "\\n") {
          if (!inToken) {
            flushNl();
            out += "\\n";
          } else {
            deferredNl++;
          }
          i += 2;
          continue;
        }
        if (raw[i + 1] === "\\r" && raw[i + 2] === "\\n") {
          if (!inToken) {
            flushNl();
            out += "\\n";
          } else {
            deferredNl++;
          }
          i += 3;
          continue;
        }
        const hexEsc = parseJsHexEscapeAt(raw, i);
        if (hexEsc) {
          if (/\\s/.test(hexEsc.ch)) {
            flushNl();
            inToken = false;
            out += " ";
          } else {
            inToken = true;
            out += hexEsc.ch;
          }
          i += hexEsc.len;
          continue;
        }
        const nc = raw[i + 1];
        if (/[nrtfv]/.test(nc)) {
          flushNl();
          inToken = false;
          out += " ";
        } else {
          inToken = true;
          out += nc === "b" ? "\\b" : nc === "0" ? "\\0" : nc;
        }
        i += 2;
        continue;
      }
      if (raw[i] === " " || raw[i] === "\\t" || raw[i] === "\\n" || raw[i] === "\\r") {
        flushNl();
        inToken = false;
      } else {
        inToken = true;
      }
      out += raw[i];
      i++;
    }
    flushNl();
    return out;
  };
  const stripTwContentVal = (str) => {
    const raw = String(str || "");
    if (!raw || (!raw.includes("content-[") && !raw.includes('"') && !raw.includes("'"))) return raw;
    const chars = raw.split("");
    let q = null;
    let qStart = -1;
    let brDepth = 0;
    for (let qi = 0; qi < raw.length; qi++) {
      const ch = raw[qi];
      if (q) {
        if (ch === "\\\\" && qi + 1 < raw.length) {
          qi++;
          continue;
        }
        if (ch === q) {
          for (let p = qStart; p <= qi; p++) if (chars[p] !== "\\n") chars[p] = "_";
          q = null;
          qStart = -1;
        } else if (ch === "\\n") {
          for (let p = qStart; p < qi; p++) if (chars[p] !== "\\n") chars[p] = "_";
          q = null;
          qStart = -1;
          brDepth = 0;
        }
        continue;
      }
      if (ch === "\\n") {
        brDepth = 0;
      } else if (ch === "[") {
        brDepth++;
      } else if (ch === "]") {
        brDepth = Math.max(0, brDepth - 1);
      } else if (brDepth > 0 && (ch === '"' || ch === "'")) {
        q = ch;
        qStart = qi;
      }
    }
    if (q && qStart !== -1) {
      for (let p = qStart; p < raw.length; p++) if (chars[p] !== "\\n") chars[p] = "_";
    }
    if (!raw.includes("content-[")) return chars.join("");
    const re = /(?<=^|[\\s"'\`:])!?content-\\[/g;
    let searchPos = 0;
    let cm;
    while ((cm = re.exec(raw)) !== null) {
      if (cm.index < searchPos) continue;
      const openB = cm.index + cm[0].length - 1;
      let br = 1;
      let cq = null;
      let j = openB + 1;
      while (j < raw.length && br > 0) {
        const c = raw[j];
        if (cq) {
          if (c === "\\\\" && j + 1 < raw.length) {
            j += 2;
            continue;
          }
          if (c === cq || c === "\\n") cq = null;
          j++;
          continue;
        }
        if (c === '"' || c === "'") {
          cq = c;
          j++;
          continue;
        }
        if (c === "[") br++;
        else if (c === "]") br--;
        j++;
      }
      if (br === 0) {
        for (let k = cm.index; k < j; k++) if (chars[k] !== "\\n") chars[k] = " ";
        searchPos = j;
        re.lastIndex = j;
      }
    }
    return chars.join("");
  };
  const twChunksRaw = [];
  const pushTwChunk = (text, baseLine = 1) => {
    if (text) twChunksRaw.push({ text, baseLine });
  };
  const deferredTwWaivers = [];
  const splitTwTopLevel = (str, startI, endI, sep = ",") => {
    const parts = [];
    let cur = startI;
    let p = 0;
    let b = 0;
    let br = 0;
    let q = null;
    let ls = "";
    const BT = String.fromCharCode(96);
    for (let k = startI; k < endI; k++) {
      const kc = str[k];
      if (q) {
        if (kc === "\\\\" && k + 1 < endI) { k++; continue; }
        if (q === BT && kc === "$" && k + 1 < endI && str[k + 1] === "{") {
          const se = findBalancedDelimEnd(str, k + 1, "{", "}", allowExprJsx);
          if (se !== -1 && se < endI) { ls = "}"; k = se; continue; }
        }
        if (kc === q || (q !== BT && kc === "\\n")) { q = null; ls = kc; }
        continue;
      }
      const reEnd = skipJsRegexLiteral(str, k, ls, startI, allowExprJsx);
      if (reEnd !== -1 && reEnd <= endI) { ls = "/"; k = reEnd - 1; continue; }
      if (allowExprJsx && kc === "<") {
        const jsxEnd = skipJsxElementInExpr(str, k, endI, ls, startI);
        if (jsxEnd !== -1 && jsxEnd <= endI) { ls = ">"; k = jsxEnd - 1; continue; }
      }
      if (kc === '"' || kc === "'" || kc === BT) q = kc;
      else if (kc === "(") { p++; ls = kc; }
      else if (kc === ")") { p = Math.max(0, p - 1); ls = kc; }
      else if (kc === "[") { b++; ls = kc; }
      else if (kc === "]") { b = Math.max(0, b - 1); ls = kc; }
      else if (kc === "{") { br++; ls = kc; }
      else if (kc === "}") { br = Math.max(0, br - 1); ls = kc; }
      else if (sep === "," && kc === "," && p === 0 && b === 0 && br === 0) {
        parts.push([cur, k]);
        cur = k + 1;
        ls = ",";
      } else if (!/\\s/.test(kc)) {
        ls = kc;
      }
    }
    parts.push([cur, endI]);
    return parts;
  };
  const findTwTopColon = (str, startI, endI) => {
    let p = 0;
    let b = 0;
    let br = 0;
    let q = null;
    let ls = "";
    const BT = String.fromCharCode(96);
    for (let k = startI; k < endI; k++) {
      const kc = str[k];
      if (q) {
        if (kc === "\\\\" && k + 1 < endI) { k++; continue; }
        if (q === BT && kc === "$" && k + 1 < endI && str[k + 1] === "{") {
          const se = findBalancedDelimEnd(str, k + 1, "{", "}", allowExprJsx);
          if (se !== -1 && se < endI) { ls = "}"; k = se; continue; }
        }
        if (kc === q || (q !== BT && kc === "\\n")) { q = null; ls = kc; }
        continue;
      }
      const reEnd = skipJsRegexLiteral(str, k, ls, startI, allowExprJsx);
      if (reEnd !== -1 && reEnd <= endI) { ls = "/"; k = reEnd - 1; continue; }
      if (allowExprJsx && kc === "<") {
        const jsxEnd = skipJsxElementInExpr(str, k, endI, ls, startI);
        if (jsxEnd !== -1 && jsxEnd <= endI) { ls = ">"; k = jsxEnd - 1; continue; }
      }
      if (kc === '"' || kc === "'" || kc === BT) q = kc;
      else if (kc === "(") { p++; ls = kc; }
      else if (kc === ")") { p = Math.max(0, p - 1); ls = kc; }
      else if (kc === "[") { b++; ls = kc; }
      else if (kc === "]") { b = Math.max(0, b - 1); ls = kc; }
      else if (kc === "{") { br++; ls = kc; }
      else if (kc === "}") { br = Math.max(0, br - 1); ls = kc; }
      else if (kc === ":" && p === 0 && b === 0 && br === 0) {
        return k;
      } else if (!/\\s/.test(kc)) {
        ls = kc;
      }
    }
    return -1;
  };
  const maskFalsyClassObjKeys = (exprStr) => {
    const srcStr = String(exprStr || "");
    const outChars = srcStr.split("");
    const BT = String.fromCharCode(96);
    const walkSpan = (sIdx, eIdx, walkDepth = 0) => {
      if (walkDepth > 48) return;
      let k = sIdx;
      let q = null;
      let ls = "";
      while (k < eIdx) {
        const ch = srcStr[k];
        if (q) {
          if (ch === "\\\\" && k + 1 < eIdx) { k += 2; continue; }
          if (q === BT && ch === "$" && k + 1 < eIdx && srcStr[k + 1] === "{") {
            const se = findBalancedDelimEnd(srcStr, k + 1, "{", "}", allowExprJsx);
            if (se !== -1 && se < eIdx) {
              walkSpan(k + 2, se, walkDepth + 1);
              k = se + 1;
              ls = "}";
              continue;
            }
          }
          if (ch === q || (q !== BT && ch === "\\n")) { q = null; ls = ch; }
          k++;
          continue;
        }
        const reEnd = skipJsRegexLiteral(srcStr, k, ls, sIdx, allowExprJsx);
        if (reEnd !== -1 && reEnd <= eIdx) { ls = "/"; k = reEnd; continue; }
        if (ch === '"' || ch === "'" || ch === BT) { q = ch; k++; continue; }
        if (allowExprJsx && ch === "<") {
          const jsxEnd = skipJsxElementInExpr(srcStr, k, eIdx, ls, sIdx);
          if (jsxEnd !== -1 && jsxEnd <= eIdx) {
            ls = ">";
            k = jsxEnd;
            continue;
          }
        }
        if (ch === "{") {
          const objEnd = findBalancedDelimEnd(srcStr, k, "{", "}", allowExprJsx);
          if (objEnd !== -1 && objEnd < eIdx) {
            const prevSlice = srcStr.slice(Math.max(sIdx, k - 24), k);
            const isObjExpr =
              ls === "" ||
              /[(\\[,:;?=+&|!~*%^<>]/.test(ls) ||
              ls === "=>" ||
              /(?:^|[^\\w$.])(?:return|throw|yield|await|typeof|void|delete|in|of|else|case|default)$/.test(prevSlice.trimEnd());
            if (isObjExpr) {
              for (const [es, ee] of splitTwTopLevel(srcStr, k + 1, objEnd, ",")) {
                let eL = es;
                let eR = ee;
                while (eL < eR && /\\s/.test(srcStr[eL])) eL++;
                while (eR > eL && /\\s/.test(srcStr[eR - 1])) eR--;
                if (eL >= eR || srcStr.startsWith("...", eL)) {
                  walkSpan(eL, eR, walkDepth + 1);
                  continue;
                }
                const cIdx = findTwTopColon(srcStr, eL, eR);
                if (cIdx === -1) {
                  walkSpan(eL, eR, walkDepth + 1);
                  continue;
                }
                const rhs = srcStr.slice(cIdx + 1, eR).trim();
                if (isStaticallyFalsySvelteExpr(rhs)) {
                  for (let mi = eL; mi < eR; mi++) if (outChars[mi] !== "\\n") outChars[mi] = " ";
                } else {
                  walkSpan(cIdx + 1, eR, walkDepth + 1);
                }
              }
              k = objEnd + 1;
              ls = "}";
              continue;
            }
            walkSpan(k + 1, objEnd, walkDepth + 1);
            k = objEnd + 1;
            ls = "}";
            continue;
          }
        }
        if (!/\\s/.test(ch)) {
          ls = ch === ">" && k > sIdx && srcStr[k - 1] === "=" ? "=>" : ch;
        }
        k++;
      }
    };
    walkSpan(0, srcStr.length);
    return outChars.join("");
  };
  const scanTwExprWithWaivers = (exprSrc, baseLn) => {
    const cmts = [];
    const clean = stripComments(exprSrc, false, true, true, allowExprJsx, (kd, s0, e0, t0) => cmts.push({ kind: kd, start: s0, end: e0, text: t0 }), 0);
    if (cmts.length > 0) deferredTwWaivers.push({ src: exprSrc, comments: cmts, baseLine: baseLn });
    for (const ch of extractJsStringChunks(maskFalsyClassObjKeys(clean), false, null, false, { allowJsx: allowExprJsx })) {
      pushTwChunk(unescapeJsTwChunk(ch.text), baseLn + ch.lineDelta);
    }
  };
  const maskRanges = [];
  const coveredRanges = [];
  const pushMaskedCoveredExpr = (rs, re, addCovered = true) => {
    const subs = collectNonJsxSubspans(s, rs, re);
    for (const [subS, subE] of subs) {
      maskRanges.push([subS, subE, true]);
      if (addCovered) coveredRanges.push([subS, subE]);
    }
    return subs;
  };

  const styleChunkList = Array.isArray(styleChunksOrSurface)
    ? styleChunksOrSurface
    : [{ text: String(styleChunksOrSurface || ""), baseLine: 1 }];
  for (const sc of styleChunkList) {
    for (const st of extractAtApplyStatements(sc.text)) {
      pushTwChunk(maskCssQuotedStrings(sc.text.slice(st.start, st.bodyEnd)), (sc.baseLine || 1) + lineAtOff(sc.text, st.start) - 1);
    }
  }

  for (const t of regions.openTags) {
    const tagSlice = s.slice(t.start, t.end);
    const tAttrMerged = mergeSortedSpansLocal(t.attrStrSpans);
    const tExprMerged = mergeSortedSpansLocal(t.exprSpans);
    const tAttrByStart = new Map(t.attrStrSpans.map((sp) => [sp[0], sp]));
    const tExprByStart = new Map(t.exprSpans.map((ex) => [ex[0], ex]));
    const inTop = (absIdx) =>
      !hasSpanAtLocal(tAttrMerged, absIdx) &&
      !hasSpanAtLocal(tExprMerged, absIdx);

    const classAttrRe = isHtmlOnly
      ? /(?<=[\\s}"'\\/])(className|class|:class|v-bind:class|class:list)\\s*=\\s*/gi
      : /(?<=[\\s}"'\\/])(className|class|:class|v-bind:class|class:list)\\s*=\\s*/g;
    for (const m of tagSlice.matchAll(classAttrRe)) {
      const absIdx = t.start + m.index;
      if (!inTop(absIdx)) continue;
      const attrName = m[1];
      const attrLower = attrName.toLowerCase();
      const valPos = absIdx + m[0].length;
      const sp = tAttrByStart.get(valPos);
      if (sp) {
        const inner = s.slice(sp[0] + 1, sp[1] - 1);
        const isJsAttrSpan = attrLower === ":class" || attrLower === "v-bind:class" || (isSvelte && inner.includes("{"));
        maskRanges.push([sp[0] + 1, sp[1] - 1, isJsAttrSpan]);
        coveredRanges.push([sp[0], sp[1]]);
        const spBaseLine = lineAtOff(s, sp[0] + 1);
        if (attrLower === ":class" || attrLower === "v-bind:class") {
          scanTwExprWithWaivers(inner, spBaseLine);
        } else if (isSvelte && inner.includes("{")) {
          let p = 0;
          let brDepth = 0;
          let parDepth = 0;
          let cssQ = null;
          let segBuf = "";
          let segBaseLine = spBaseLine;
          while (p < inner.length) {
            const ic = inner[p];
            if (ic === "\\n") {
              cssQ = null;
              brDepth = 0;
              parDepth = 0;
              segBuf += ic;
              p++;
              continue;
            }
            if (cssQ) {
              segBuf += ic;
              if (ic === "\\\\" && p + 1 < inner.length) {
                segBuf += inner[p + 1];
                p += 2;
                continue;
              }
              if (ic === cssQ) cssQ = null;
              p++;
              continue;
            }
            if (ic === "\\\\" && p + 1 < inner.length) {
              segBuf += ic + inner[p + 1];
              if ((brDepth > 0 || parDepth > 0) && (inner[p + 1] === '"' || inner[p + 1] === "'")) {
                cssQ = inner[p + 1];
              }
              p += 2;
              continue;
            }
            if (ic === "{") {
              const eb = findBalancedBraceEnd(inner, p);
              if (eb !== -1) {
                if (brDepth > 0 || parDepth > 0) {
                  const interpSeg = inner.slice(p, eb + 1);
                  segBuf += interpSeg.includes("\\n") ? "_" + interpSeg.replace(/[^\\n]/g, "") : "_";
                  p = eb + 1;
                  continue;
                }
                if (segBuf) pushTwChunk(segBuf, segBaseLine);
                segBuf = "";
                const exBase = lineAtOff(s, sp[0] + 1 + p + 1);
                scanTwExprWithWaivers(inner.slice(p + 1, eb), exBase);
                p = eb + 1;
                segBaseLine = lineAtOff(s, sp[0] + 1 + p);
                continue;
              }
            }
            if ((ic === '"' || ic === "'") && (brDepth > 0 || parDepth > 0)) cssQ = ic;
            else if (ic === "[") brDepth++;
            else if (ic === "]") brDepth = Math.max(0, brDepth - 1);
            else if (ic === "(") parDepth++;
            else if (ic === ")") parDepth = Math.max(0, parDepth - 1);
            segBuf += ic;
            p++;
          }
          if (segBuf) pushTwChunk(segBuf, segBaseLine);
        } else {
          pushTwChunk(inner, spBaseLine);
        }
        continue;
      }
      const ex = tExprByStart.get(valPos + 1);
      if (ex) {
        for (const [subS, subE] of pushMaskedCoveredExpr(ex[0], ex[1], true)) {
          scanTwExprWithWaivers(s.slice(subS, subE), lineAtOff(s, subS));
        }
      }
    }

    if (isSvelte) {
      for (const m of tagSlice.matchAll(/(?<=[\\s}"'\\/])class:/g)) {
        const absIdx = t.start + m.index;
        if (!inTop(absIdx)) continue;
        let p = m.index + m[0].length;
        let bd = 0;
        let q = null;
        while (p < tagSlice.length) {
          const ch = tagSlice[p];
          if (q) {
            if (ch === "\\\\" && p + 1 < tagSlice.length) { p += 2; continue; }
            if (ch === q) q = null;
            p++;
            continue;
          }
          if (ch === '"' || ch === "'") { q = ch; p++; continue; }
          if (ch === "[") { bd++; p++; continue; }
          if (ch === "]") { bd = Math.max(0, bd - 1); p++; continue; }
          if (bd === 0 && (/\\s/.test(ch) || ch === "=" || ch === ">" || (ch === "/" && tagSlice[p + 1] === ">"))) break;
          p++;
        }
        const clsName = tagSlice.slice(m.index + m[0].length, p);
        let isFalsyDirective = false;
        let eqPos = p;
        while (eqPos < tagSlice.length && /\\s/.test(tagSlice[eqPos])) eqPos++;
        if (eqPos < tagSlice.length && tagSlice[eqPos] === "=") {
          let valPos = eqPos + 1;
          while (valPos < tagSlice.length && /\\s/.test(tagSlice[valPos])) valPos++;
          if (valPos < tagSlice.length && tagSlice[valPos] === "{") {
            const ex = t.exprSpans.find(([es]) => es === t.start + valPos + 1);
            let exprTxt = "";
            if (ex) {
              exprTxt = s.slice(ex[0], ex[1]);
            } else {
              const localClose = findBalancedDelimEnd(tagSlice, valPos, "{", "}", false);
              if (localClose !== -1) exprTxt = tagSlice.slice(valPos + 1, localClose);
            }
            if (exprTxt && isStaticallyFalsySvelteExpr(exprTxt)) isFalsyDirective = true;
          }
        }
        if (clsName && clsName !== "list") {
          if (!isFalsyDirective) pushTwChunk(clsName, lineAtOff(s, absIdx));
          maskRanges.push([absIdx + 6, absIdx + 6 + clsName.length, false]);
        }
      }
    }
  }

  const CVA_CONFIG_KEYS = new Set(["base", "variants", "defaultVariants", "compoundVariants", "compoundSlots", "slots"]);
  let cvaNlStr = null;
  let cvaNlOffs = [];
  const countCvaNlRange = (str, fromIdx, toIdx) => {
    if (toIdx <= fromIdx) return 0;
    if (str !== cvaNlStr) {
      cvaNlStr = str;
      cvaNlOffs = [];
      for (let ni = 0; ni < str.length; ni++) if (str[ni] === "\\n") cvaNlOffs.push(ni);
    }
    const lowerB = (val) => {
      let lo = 0;
      let hi = cvaNlOffs.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (cvaNlOffs[mid] < val) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    return lowerB(toIdx) - lowerB(fromIdx);
  };
  const buildCvaSegMapper = (rawStr, cmts) => {
    if (!cmts || cmts.length === 0) return null;
    const runs = [];
    let rPos = 0;
    let cPos = 0;
    for (const c of cmts) {
      if (c.start > rPos) {
        const len = c.start - rPos;
        runs.push({ cStart: cPos, cEnd: cPos + len, rStart: rPos, rEnd: c.start, isCmt: false });
        cPos += len;
      }
      if (c.kind === "line") {
        if (c.end < rawStr.length) {
          rPos = c.end;
        } else {
          runs.push({ cStart: cPos, cEnd: cPos + 1, rStart: c.start, rEnd: c.end, isCmt: true });
          cPos += 1;
          rPos = c.end;
        }
      } else {
        let nl = 0;
        for (let k = 0; k < c.text.length; k++) if (c.text[k] === "\\n") nl++;
        const cLen = nl + 1;
        runs.push({ cStart: cPos, cEnd: cPos + cLen, rStart: c.start, rEnd: c.end, isCmt: true });
        cPos += cLen;
        rPos = c.end;
      }
    }
    if (rPos < rawStr.length) {
      const len = rawStr.length - rPos;
      runs.push({ cStart: cPos, cEnd: cPos + len, rStart: rPos, rEnd: rawStr.length, isCmt: false });
      cPos += len;
    }
    return (off, isEnd) => {
      if (off <= 0) return 0;
      if (off >= cPos) return rawStr.length;
      let lo = 0;
      let hi = runs.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const run = runs[mid];
        if (isEnd) {
          if (off <= run.cStart) hi = mid - 1;
          else if (off > run.cEnd) lo = mid + 1;
          else return run.isCmt ? run.rStart : run.rStart + (off - run.cStart);
        } else {
          if (off < run.cStart) hi = mid - 1;
          else if (off >= run.cEnd) lo = mid + 1;
          else return run.isCmt ? run.rEnd : run.rStart + (off - run.cStart);
        }
      }
      return isEnd ? rawStr.length : 0;
    };
  };
  const scanCvaClassExpr = (str, l, r, baseLn, absBase, segMeta = null) => {
    if (l >= r) return;
    if (!segMeta) {
      maskRanges.push([absBase + l, absBase + r, true]);
      const valBaseLine = lineAtOff(s, absBase + l);
      for (const ch of extractJsStringChunks(maskFalsyClassObjKeys(str.slice(l, r)), false, null, false, { allowJsx: false })) {
        pushTwChunk(unescapeJsTwChunk(ch.text), valBaseLine + ch.lineDelta);
      }
      return;
    }
    let sLo = 0;
    let sHi = segMeta.length;
    while (sLo < sHi) {
      const mid = (sLo + sHi) >>> 1;
      if (segMeta[mid].jEnd <= l) sLo = mid + 1;
      else sHi = mid;
    }
    let lastSegIdx = -1;
    for (let si = sLo; si < segMeta.length && segMeta[si].jStart < r; si++) {
      const seg = segMeta[si];
      const ol = Math.max(l, seg.jStart) - seg.jStart;
      const or = Math.min(r, seg.jEnd) - seg.jStart;
      const rawOl = seg.mapOff ? seg.mapOff(ol, false) : ol;
      const rawOr = seg.mapOff ? seg.mapOff(or, true) : or;
      const segRawLen = seg.sEnd - seg.sStart;
      const clampedOr = Math.min(rawOr, segRawLen);
      const clampedOl = Math.min(rawOl, clampedOr);
      if (clampedOr > clampedOl) {
        maskRanges.push([seg.sStart + clampedOl, seg.sStart + (or >= seg.jEnd - seg.jStart ? segRawLen : clampedOr), true]);
      }
      lastSegIdx = si;
    }
    let nlBeforeL = 0;
    let firstSegIdx = Math.min(sLo, segMeta.length - 1);
    let firstSeg = segMeta[firstSegIdx];
    let fLo = 0;
    let fHi = segMeta.length;
    while (fLo < fHi) {
      const mid = (fLo + fHi) >>> 1;
      if (segMeta[mid].jEnd < l) fLo = mid + 1;
      else fHi = mid;
    }
    if (fLo < segMeta.length && l >= segMeta[fLo].jStart && l <= segMeta[fLo].jEnd) {
      firstSegIdx = fLo;
      firstSeg = segMeta[fLo];
      nlBeforeL = firstSeg.nlCumulBefore + countCvaNlRange(str, firstSeg.jStart, l);
    } else {
      nlBeforeL = firstSeg.nlCumulBefore;
    }
    const overlapEnd = Math.min(segMeta.length, Math.max(firstSegIdx, lastSegIdx) + 1);
    const mapLineDelta = (ld) => {
      const targetNl = nlBeforeL + ld;
      let lo = firstSegIdx;
      let hi = overlapEnd;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (segMeta[mid].nlCumulBefore < targetNl) lo = mid + 1;
        else hi = mid;
      }
      if (lo < overlapEnd && segMeta[lo].nlCumulBefore === targetNl) {
        return segMeta[lo].baseLine;
      }
      const hit = lo > firstSegIdx ? segMeta[lo - 1] : firstSeg;
      return hit.baseLine + (targetNl - hit.nlCumulBefore);
    };
    const mapChunkLine = (ch) => {
      if (typeof ch.srcOff === "number") {
        const absOff = l + ch.srcOff;
        let lo = firstSegIdx;
        let hi = overlapEnd;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (segMeta[mid].jEnd <= absOff) lo = mid + 1;
          else hi = mid;
        }
        const hit =
          lo < overlapEnd && segMeta[lo].jStart <= absOff
            ? segMeta[lo]
            : lo > firstSegIdx
              ? segMeta[lo - 1]
              : firstSeg;
        return hit.baseLine + countCvaNlRange(str, hit.jStart, Math.min(hit.jEnd, Math.max(hit.jStart, absOff)));
      }
      return mapLineDelta(ch.lineDelta);
    };
    for (const ch of extractJsStringChunks(maskFalsyClassObjKeys(str.slice(l, r)), false, null, false, { allowJsx: false })) {
      pushTwChunk(unescapeJsTwChunk(ch.text), mapChunkLine(ch));
    }
  };
  const unwrapCvaSpan = (str, ns, ne) => {
    let l = ns;
    let r = ne;
    while (l < r) {
      while (l < r && /\\s/.test(str[l])) l++;
      while (r > l && /\\s/.test(str[r - 1])) r--;
      if (l >= r) break;
      const pair = str[l] === "(" ? ")" : str[l] === "{" ? "}" : str[l] === "[" ? "]" : null;
      if (!pair) break;
      const bEnd = findBalancedDelimEnd(str, l, str[l], pair);
      if (bEnd !== -1 && bEnd < r - 1 && /^\\s*(?:as|satisfies)\\b/.test(str.slice(bEnd + 1, Math.min(r, bEnd + 32)))) {
        r = bEnd + 1;
        continue;
      }
      if (str[l] === "(" && bEnd === r - 1) {
        l++;
        r--;
        continue;
      }
      break;
    }
    return [l, r];
  };
  const collectCvaObjEntries = (str, ol, or) => {
    const ents = [];
    for (const [es, ee] of splitTwTopLevel(str, ol + 1, or - 1, ",")) {
      let eL = es;
      let eR = ee;
      while (eL < eR && /\\s/.test(str[eL])) eL++;
      while (eR > eL && /\\s/.test(str[eR - 1])) eR--;
      if (eL >= eR || str.startsWith("...", eL)) continue;
      const cIdx = findTwTopColon(str, eL, eR);
      if (cIdx === -1) continue;
      ents.push({ rawKey: unwrapStaticJsPropKey(str.slice(eL, cIdx)), cIdx, eR });
    }
    return ents;
  };
  const extractTvSlotNames = (str, slotsEnt) => {
    const slotNames = new Set();
    if (!slotsEnt) return slotNames;
    const [sl, sr] = unwrapCvaSpan(str, slotsEnt.cIdx + 1, slotsEnt.eR);
    if (sl < sr && str[sl] === "{" && findBalancedDelimEnd(str, sl, "{", "}") === sr - 1) {
      for (const se of collectCvaObjEntries(str, sl, sr)) {
        if (se.rawKey) slotNames.add(se.rawKey);
      }
    }
    return slotNames;
  };
  const scanCvaCompoundArr = (str, ns, ne, baseLn, absBase, segMeta = null) => {
    const [cl, cr] = unwrapCvaSpan(str, ns, ne);
    if (cl >= cr || str[cl] !== "[" || findBalancedDelimEnd(str, cl, "[", "]") !== cr - 1) return;
    for (const [as0, ae0] of splitTwTopLevel(str, cl + 1, cr - 1, ",")) {
      const [al, ar] = unwrapCvaSpan(str, as0, ae0);
      if (al >= ar || str[al] !== "{" || findBalancedDelimEnd(str, al, "{", "}") !== ar - 1) continue;
      for (const ent of collectCvaObjEntries(str, al, ar)) {
        if (ent.rawKey === "class" || ent.rawKey === "className") {
          scanCvaClassExpr(str, ent.cIdx + 1, ent.eR, baseLn, absBase, segMeta);
        }
      }
    }
  };
  const scanCvaConfigVal = (str, ns, ne, baseLn, isTopConfig, absBase, isTv = false, mapDepth = 0, tvSlotInfo = null, segMeta = null) => {
    const [l, r] = unwrapCvaSpan(str, ns, ne);
    if (l >= r) return;
    if (str[l] === "[" && findBalancedDelimEnd(str, l, "[", "]") === r - 1) {
      scanCvaClassExpr(str, l, r, baseLn, absBase, segMeta);
      return;
    }
    if (str[l] === "{" && findBalancedDelimEnd(str, l, "{", "}") === r - 1) {
      const ents = collectCvaObjEntries(str, l, r);
      if (isTopConfig) {
        const slotNames = extractTvSlotNames(str, ents.find((e) => e.rawKey === "slots"));
        const hasExtend = ents.some((e) => e.rawKey === "extend");
        const nextSlotInfo = tvSlotInfo || (isTv && (slotNames.size > 0 || hasExtend) ? { slotNames, hasExtend } : null);
        for (const ent of ents) {
          if (ent.rawKey === "defaultVariants" || ent.rawKey === "extend") continue;
          if (ent.rawKey === "base") {
            scanCvaClassExpr(str, ent.cIdx + 1, ent.eR, baseLn, absBase, segMeta);
          } else if (ent.rawKey === "compoundVariants" || ent.rawKey === "compoundSlots") {
            scanCvaCompoundArr(str, ent.cIdx + 1, ent.eR, baseLn, absBase, segMeta);
          } else if (ent.rawKey === "slots") {
            scanCvaConfigVal(str, ent.cIdx + 1, ent.eR, baseLn, false, absBase, isTv, 1, null, segMeta);
          } else if (ent.rawKey === "variants") {
            scanCvaConfigVal(str, ent.cIdx + 1, ent.eR, baseLn, false, absBase, isTv, 2, nextSlotInfo, segMeta);
          } else {
            scanCvaClassExpr(str, ent.cIdx + 1, ent.eR, baseLn, absBase, segMeta);
          }
        }
        return;
      }
      if (mapDepth > 0) {
        for (const ent of ents) {
          scanCvaConfigVal(str, ent.cIdx + 1, ent.eR, baseLn, false, absBase, isTv, mapDepth - 1, tvSlotInfo, segMeta);
        }
        return;
      }
      if (tvSlotInfo) {
        const CVA_BT = String.fromCharCode(96);
        const looksLikeSlotMap =
          (tvSlotInfo.slotNames.size > 0 && ents.some((e) => tvSlotInfo.slotNames.has(e.rawKey))) ||
          (tvSlotInfo.hasExtend &&
            ents.some((e) => {
              const v = str.slice(e.cIdx + 1, e.eR).trim();
              return (
                v.startsWith('"') ||
                v.startsWith("'") ||
                v.startsWith(CVA_BT) ||
                v.startsWith("[") ||
                /^(?:cn|clsx|cx|twMerge|twJoin|classNames|classnames)\\b/.test(v)
              );
            }));
        if (looksLikeSlotMap) {
          for (const ent of ents) {
            scanCvaClassExpr(str, ent.cIdx + 1, ent.eR, baseLn, absBase, segMeta);
          }
          return;
        }
      }
    }
    scanCvaClassExpr(str, l, r, baseLn, absBase, segMeta);
  };
  const runCvaOrTvScan = (helperName, clean, baseLn, absBase, segMeta = null) => {
    const args = splitTwTopLevel(clean, 0, clean.length, ",");
    if (helperName === "tv") {
      if (args.length > 0) scanCvaConfigVal(clean, args[0][0], args[0][1], baseLn, true, absBase, true, 0, null, segMeta);
    } else if (args.length === 1) {
      const [tl, tr] = unwrapCvaSpan(clean, args[0][0], args[0][1]);
      const topEnts =
        tl < tr && clean[tl] === "{" && findBalancedDelimEnd(clean, tl, "{", "}", false) === tr - 1
          ? collectCvaObjEntries(clean, tl, tr)
          : [];
      if (topEnts.some((e) => CVA_CONFIG_KEYS.has(e.rawKey))) {
        scanCvaConfigVal(clean, args[0][0], args[0][1], baseLn, true, absBase, false, 0, null, segMeta);
      } else {
        scanCvaClassExpr(clean, args[0][0], args[0][1], baseLn, absBase, segMeta);
      }
    } else {
      if (args.length > 0) scanCvaClassExpr(clean, args[0][0], args[0][1], baseLn, absBase, segMeta);
      for (const [as0, ae0] of args.slice(1)) {
        scanCvaConfigVal(clean, as0, ae0, baseLn, true, absBase, false, 0, null, segMeta);
      }
    }
  };

  const sortedAttrCov = coveredRanges.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const attrCov = [];
  for (const [cs, ce] of sortedAttrCov) {
    if (ce <= cs) continue;
    if (attrCov.length === 0 || cs > attrCov[attrCov.length - 1][1]) attrCov.push([cs, ce]);
    else if (ce > attrCov[attrCov.length - 1][1]) attrCov[attrCov.length - 1][1] = ce;
  }
  let attrCovIdx = 0;
  const covRuns = [];
  const mergeCovRuns = (a, b) => {
    const out = new Array(a.length + b.length);
    let i = 0;
    let j = 0;
    let k = 0;
    while (i < a.length && j < b.length) {
      out[k++] = a[i][0] < b[j][0] || (a[i][0] === b[j][0] && a[i][1] >= b[j][1]) ? a[i++] : b[j++];
    }
    while (i < a.length) out[k++] = a[i++];
    while (j < b.length) out[k++] = b[j++];
    return out;
  };
  const pushHelperCovered = (spans) => {
    let cur = spans.filter(([ss, se]) => se > ss);
    if (cur.length === 0) return;
    while (covRuns.length > 0 && covRuns[covRuns.length - 1].length <= cur.length) {
      cur = mergeCovRuns(covRuns.pop(), cur);
    }
    covRuns.push(cur);
  };
  const isIdxCovered = (idx) => {
    while (attrCovIdx < attrCov.length && attrCov[attrCovIdx][1] <= idx) attrCovIdx++;
    if (attrCovIdx < attrCov.length && idx >= attrCov[attrCovIdx][0]) return true;
    for (const run of covRuns) {
      let lo = 0;
      let hi = run.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const sp = run[mid];
        if (idx < sp[0]) hi = mid - 1;
        else if (idx >= sp[1]) lo = mid + 1;
        else return true;
      }
    }
    return false;
  };
  const findTwAttrExprEnd = createAttrExprEndFinder(regions.openTags, s.length);
  for (const m of s.matchAll(/(?<![a-zA-Z0-9_$.])(cn|clsx|classNames|classnames|cx|twMerge|twJoin|cva|tv)\\b/g)) {
    if (inProse(m.index) || inJsStr(m.index)) continue;
    if (isIdxCovered(m.index)) continue;
    if (/\\bfunction\\s*\\*?\\s*$/.test(s.slice(Math.max(0, m.index - 24), m.index))) continue;
    const helperName = m[1];
    let pos = m.index + m[0].length;
    while (pos < s.length && /\\s/.test(s[pos])) pos++;
    pos = skipOptionalTsGeneric(s, pos);
    if (pos === -1) continue;
    while (pos < s.length && /\\s/.test(s[pos])) pos++;
    if (s[pos] !== "(") continue;
    const openP = pos;
    const attrExprEnd = findTwAttrExprEnd(m.index);
    const closeP = findBalancedParenEnd(s, openP, allowExprJsx, attrExprEnd);
    if (closeP !== -1) {
      if (isNonCallHelperDecl(s, m.index, openP, closeP)) continue;
      const covSegs = collectNonJsxSubspans(s, openP, closeP + 1);
      pushHelperCovered(covSegs);
      const nonJsxSegs = [];
      for (const [ss, se] of covSegs) {
        const as0 = Math.max(ss, openP + 1);
        const ae0 = Math.min(se, closeP);
        if (ae0 > as0) nonJsxSegs.push([as0, ae0]);
      }
      if (helperName === "cva" || helperName === "tv") {
        if (nonJsxSegs.length === 1) {
          const [segS, segE] = nonJsxSegs[0];
          const segBase = lineAtOff(s, segS);
          const innerRaw = s.slice(segS, segE);
          const cmts = [];
          const clean = stripComments(innerRaw, false, true, true, false, (kd, s0, e0, t0) => cmts.push({ kind: kd, start: s0, end: e0, text: t0 }), 0);
          let singleMeta = null;
          if (cmts.length > 0) {
            deferredTwWaivers.push({ src: innerRaw, comments: cmts, baseLine: segBase });
            singleMeta = [{ jStart: 0, jEnd: clean.length, sStart: segS, sEnd: segE, baseLine: segBase, nlCumulBefore: 0, mapOff: buildCvaSegMapper(innerRaw, cmts) }];
          }
          runCvaOrTvScan(helperName, clean, segBase, segS, singleMeta);
        } else if (nonJsxSegs.length > 1) {
          const segMeta = [];
          const parts = [];
          let jOff = 0;
          let nlTotal = 0;
          for (let si = 0; si < nonJsxSegs.length; si++) {
            if (si > 0) {
              parts.push("_");
              jOff += 1;
            }
            const [segS, segE] = nonJsxSegs[si];
            const segRaw = s.slice(segS, segE);
            const segBase = lineAtOff(s, segS);
            let segClean = segRaw;
            let mapOff = null;
            if (segRaw.includes("/") || segRaw.includes("<!--")) {
              const segCmts = [];
              segClean = stripComments(segRaw, false, true, true, false, (kd, s0, e0, t0) => segCmts.push({ kind: kd, start: s0, end: e0, text: t0 }), 0);
              if (segCmts.length > 0) {
                deferredTwWaivers.push({ src: segRaw, comments: segCmts, baseLine: segBase });
                mapOff = buildCvaSegMapper(segRaw, segCmts);
              }
            }
            let segNls = 0;
            for (let ni = 0; ni < segClean.length; ni++) if (segClean[ni] === "\\n") segNls++;
            segMeta.push({ jStart: jOff, jEnd: jOff + segClean.length, sStart: segS, sEnd: segE, baseLine: segBase, nlCumulBefore: nlTotal, mapOff });
            nlTotal += segNls;
            parts.push(segClean);
            jOff += segClean.length;
          }
          const clean = parts.join("");
          runCvaOrTvScan(helperName, clean, 1, 0, segMeta);
        }
      } else {
        for (const [segS, segE] of nonJsxSegs) {
          maskRanges.push([segS, segE, true]);
          scanTwExprWithWaivers(s.slice(segS, segE), lineAtOff(s, segS));
        }
      }
    }
  }

  const twChunks = twChunksRaw.map((c) => ({ text: stripTwContentVal(c.text), baseLine: c.baseLine }));
  if (Array.isArray(extraTwSlices) && extraTwSlices.length > 0) {
    const subExt = isMarkupSfc ? ".js" : ext;
    for (const ex of extraTwSlices) {
      if (!ex || !ex.text) continue;
      const sub = extractTailwindClassAnalysis(ex.text, [], false, subExt, []);
      const lineOff = (ex.baseLine || 1) - 1;
      for (const c of sub.twChunks) {
        twChunks.push({ text: c.text, baseLine: (c.baseLine || 1) + lineOff });
      }
      for (const dw of sub.deferredTwWaivers) {
        deferredTwWaivers.push({ ...dw, baseLine: (dw.baseLine || 1) + lineOff });
      }
    }
  }
  const twSurface = twChunks.map((c) => c.text).join("\\n");
  const normalizeJsTwMaskSeg = (seg) => {
    const hasDollarInterp = seg.includes("$" + "{");
    if (!seg.includes("\\\\") && !hasDollarInterp && !(isSvelte && seg.includes("{"))) return seg;
    const chars = seg.split("");
    let i = 0;
    let brDepth = 0;
    let parDepth = 0;
    let cssQ = null;
    while (i < seg.length) {
      const ch = seg[i];
      if (ch === "\\n") {
        brDepth = 0;
        parDepth = 0;
        cssQ = null;
        i++;
        continue;
      }
      if (ch === "\\\\") {
        const runStart = i;
        while (i < seg.length && seg[i] === "\\\\") i++;
        const bs = i - runStart;
        const nextCh = i < seg.length ? seg[i] : "";
        if (bs % 2 === 1 && nextCh) {
          const hexEsc = parseJsHexEscapeAt(seg, i - 1);
          if (hexEsc) {
            if (/\\s/.test(hexEsc.ch)) {
              for (let ek = i - 1; ek < i - 1 + hexEsc.len; ek++) chars[ek] = " ";
              if (cssQ === null) {
                brDepth = 0;
                parDepth = 0;
              }
            } else if (hexEsc.ch === '"' || hexEsc.ch === "'" || hexEsc.ch.charCodeAt(0) === 96) {
              for (let ek = i - 1; ek < i - 1 + hexEsc.len - 1; ek++) chars[ek] = " ";
              chars[i - 1 + hexEsc.len - 1] = hexEsc.ch;
              if (brDepth > 0 || parDepth > 0) {
                if (!cssQ) cssQ = hexEsc.ch;
                else if (cssQ === hexEsc.ch) cssQ = null;
              }
            }
            i = i - 1 + hexEsc.len;
          } else if (nextCh === "n" || nextCh === "r" || nextCh === "t" || nextCh === "f" || nextCh === "v") {
            chars[i - 1] = " ";
            chars[i] = " ";
            if (cssQ === null) {
              brDepth = 0;
              parDepth = 0;
            }
            i++;
          } else if (nextCh === '"' || nextCh === "'" || nextCh.charCodeAt(0) === 96) {
            chars[i - 1] = " ";
            if (brDepth > 0 || parDepth > 0) {
              if (!cssQ) cssQ = nextCh;
              else if (cssQ === nextCh) cssQ = null;
            }
            i++;
          }
        }
        continue;
      }
      if (cssQ) {
        if (ch === "$" && seg[i + 1] === "{") {
          const endE = findBalancedDelimEnd(seg, i + 1, "{", "}", allowExprJsx);
          if (endE !== -1) {
            for (let k = i; k <= endE; k++) if (chars[k] !== "\\n") chars[k] = "_";
            i = endE + 1;
            continue;
          }
        }
        if (ch === cssQ) cssQ = null;
        i++;
        continue;
      }
      if ((brDepth > 0 || parDepth > 0) && ch === "$" && seg[i + 1] === "{") {
        const endE = findBalancedDelimEnd(seg, i + 1, "{", "}", allowExprJsx);
        if (endE !== -1) {
          for (let k = i; k <= endE; k++) if (chars[k] !== "\\n") chars[k] = "_";
          i = endE + 1;
          continue;
        }
      }
      if ((brDepth > 0 || parDepth > 0) && isSvelte && ch === "{") {
        const endE = findBalancedBraceEnd(seg, i);
        if (endE !== -1) {
          for (let k = i; k <= endE; k++) if (chars[k] !== "\\n") chars[k] = "_";
          i = endE + 1;
          continue;
        }
      }
      if ((ch === '"' || ch === "'") && (brDepth > 0 || parDepth > 0)) cssQ = ch;
      else if (ch === "[") brDepth++;
      else if (ch === "]") brDepth = Math.max(0, brDepth - 1);
      else if (ch === "(") parDepth++;
      else if (ch === ")") parDepth = Math.max(0, parDepth - 1);
      i++;
    }
    return chars.join("");
  };
  const maskTwInRemainder = (enabled) => {
    if (!enabled || maskRanges.length === 0) return s;
    const out = s.split("");
    for (const [rs, re, isJs] of maskRanges) {
      const rawSeg = s.slice(rs, re);
      const seg = isJs ? normalizeJsTwMaskSeg(rawSeg) : rawSeg;
      let arbSrc = seg;
      let mapStarts = null;
      let mapEnds = null;
      if (isJs && seg.includes("\\\\")) {
        let decText = "";
        mapStarts = [];
        mapEnds = [];
        for (let si = 0; si < seg.length; ) {
          if (seg[si] === "\\\\" && si + 1 < seg.length) {
            if (seg[si + 1] === "\\n") {
              si += 2;
              continue;
            }
            if (seg[si + 1] === "\\r" && seg[si + 2] === "\\n") {
              si += 3;
              continue;
            }
            const hexEsc = parseJsHexEscapeAt(seg, si);
            if (hexEsc) {
              const decCh = /\\s/.test(hexEsc.ch) ? " " : hexEsc.ch;
              for (let dc = 0; dc < decCh.length; dc++) {
                decText += decCh[dc];
                mapStarts.push(si);
                mapEnds.push(si + hexEsc.len);
              }
              si += hexEsc.len;
              continue;
            }
            const nc = seg[si + 1];
            const decCh = /[nrtfv]/.test(nc) ? " " : nc === "b" ? "\\b" : nc === "0" ? "\\0" : nc;
            decText += decCh;
            mapStarts.push(si);
            mapEnds.push(si + 2);
            si += 2;
            continue;
          }
          decText += seg[si];
          mapStarts.push(si);
          mapEnds.push(si + 1);
          si++;
        }
        arbSrc = decText;
      }
      for (const tm of arbSrc.matchAll(TW_ARB_RE)) {
        if (!isTwArbitraryViolation(tm[0]) && !isTokenizedTwArbitraryColor(tm[0])) continue;
        const gStart = rs + (mapStarts ? mapStarts[tm.index] : tm.index);
        const gEnd = rs + (mapEnds ? mapEnds[tm.index + tm[0].length - 1] : tm.index + tm[0].length);
        maskRange(out, gStart, gEnd);
      }
      const strippedSeg = stripTwContentVal(arbSrc);
      for (let k = 0; k < strippedSeg.length; k++) {
        if (strippedSeg[k] !== arbSrc[k]) {
          const sOff = mapStarts ? mapStarts[k] : k;
          const eOff = mapEnds ? mapEnds[k] : k + 1;
          for (let p = sOff; p < eOff; p++) {
            if (out[rs + p] !== "\\n") out[rs + p] = " ";
          }
          if (isJs) {
            let b = sOff - 1;
            while (b >= 0 && rawSeg[b] === "\\\\") {
              if (out[rs + b] !== "\\n") out[rs + b] = " ";
              b--;
            }
          }
        }
      }
      for (const [vs, ve] of scanTwHashVariantSpans(strippedSeg)) {
        const gStart = rs + (mapStarts ? mapStarts[vs] : vs);
        const gEnd = rs + (mapEnds ? mapEnds[ve - 1] : ve);
        maskRange(out, gStart, gEnd);
      }
    }
    return out.join("");
  };
  return { twSurface, twChunks, deferredTwWaivers, maskTwInRemainder };
}

const WAIVABLE_REFLEX_RULES = new Set([
  "dsaf/hardcoded-color",
  "dsaf/important-override",
  "dsaf/tailwind-arbitrary",
]);
${WEAK_WAIVER_REASON_SRC}
// dsaf/hardcoded-color exemptions (var() fallback, mask stop, alpha 0, Sass variable, colour-picker spectrum), as in dsaf hook.
${HARDCODED_COLOR_EXEMPTION_SRC}
let cachedWaiverNlSrc = null;
let cachedWaiverNlOffs = [];
const lineAtOff = (str, off) => {
  if (str !== cachedWaiverNlSrc) {
    cachedWaiverNlSrc = str;
    cachedWaiverNlOffs = [];
    for (let k = 0; k < str.length; k++) {
      if (str[k] === "\\n") cachedWaiverNlOffs.push(k);
    }
  }
  const limit = off < str.length ? off : str.length;
  let lo = 0;
  let hi = cachedWaiverNlOffs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cachedWaiverNlOffs[mid] < limit) lo = mid + 1;
    else hi = mid;
  }
  return lo + 1;
};
function collectWaivedReflexLines(rawSrc, commentsList, allowJsxBrace = false, isAstroSfc = false, { strictTargetHasCode = false } = {}) {
  const waivedByRule = new Map();
  if (!commentsList || commentsList.length === 0) return waivedByRule;
  const cleanChars = rawSrc.split("");
  for (const tok of commentsList) {
    for (let k = tok.start; k < tok.end && k < cleanChars.length; k++) {
      if (cleanChars[k] !== "\\n") cleanChars[k] = " ";
    }
  }
  const cleanStr = cleanChars.join("");
  const cleanLines = cleanStr.split("\\n");
  const sortedTokens = [...commentsList].sort((a, b) => a.start - b.start);
  const jsxCleanChars = [...cleanChars];
  const singleLineContainers = [];
  const multiLineContainers = [];
  const tokenToMultiContainer = new Map();
  const multiContainerLineSet = new Set();
  const singleContainerLineSet = new Set();

  if (allowJsxBrace && sortedTokens.length > 0) {
    const nClean = cleanStr.length;
    const prevNonWs = new Int32Array(nClean);
    const nextNonWs = new Int32Array(nClean);
    let lastNw = -1;
    for (let i = 0; i < nClean; i++) {
      if (!/\\s/.test(cleanStr[i])) lastNw = i;
      prevNonWs[i] = lastNw;
    }
    let nextNw = nClean;
    for (let i = nClean - 1; i >= 0; i--) {
      if (!/\\s/.test(cleanStr[i])) nextNw = i;
      nextNonWs[i] = nextNw;
    }
    const seenPairs = new Set();
    for (const tok of sortedTokens) {
      if (tok.kind !== "block" && tok.kind !== "line") continue;
      const oPos = tok.start > 0 ? prevNonWs[tok.start - 1] : -1;
      const cPos = tok.end < nClean ? nextNonWs[tok.end] : nClean;
      if (oPos < 0 || cPos >= nClean || cleanStr[oPos] !== "{" || cleanStr[cPos] !== "}") continue;
      const pairKey = oPos + ":" + cPos;
      const openLineIdx = lineAtOff(rawSrc, oPos) - 1;
      const closeLineIdx = lineAtOff(rawSrc, cPos) - 1;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      const enclosed = [];
      let tLo = 0;
      let tHi = sortedTokens.length;
      while (tLo < tHi) {
        const mid = (tLo + tHi) >>> 1;
        if (sortedTokens[mid].start <= oPos) tLo = mid + 1;
        else tHi = mid;
      }
      for (let ti = tLo; ti < sortedTokens.length && sortedTokens[ti].start < cPos; ti++) {
        if (sortedTokens[ti].end <= cPos) enclosed.push(sortedTokens[ti]);
      }
      if (enclosed.length === 0) continue;
      const container = { openPos: oPos, closePos: cPos, openLineIdx, closeLineIdx, enclosed, isSingle: openLineIdx === closeLineIdx, validJsx: false, targetIdx: -1 };
      if (openLineIdx === closeLineIdx) {
        if (enclosed.every((t) => t.kind === "block")) singleLineContainers.push(container);
      } else {
        multiLineContainers.push(container);
      }
    }
  }

  const preJsxCleanLines = jsxCleanChars.join("").split("\\n");
  const blockRe = /^\\/\\*\\s*dsaf-ignore\\s+([a-z0-9/_-]+)(?:\\s+--\\s*([\\s\\S]*?))?\\s*\\*\\/$/i;
  const htmlRe = /^<!--\\s*dsaf-ignore\\s+([a-z0-9/_-]+)(?:\\s+--\\s*([\\s\\S]*?))?\\s*--!?>$/i;
  const lineRe = /^\\/\\/\\s*dsaf-ignore\\s+([a-z0-9/_-]+)(?:\\s+--\\s*([^\\r\\n]*?))?\\s*$/i;
  const anyCommentLineSet = new Set();
  for (const tok of sortedTokens) {
    const ts = lineAtOff(rawSrc, tok.start) - 1;
    const te = lineAtOff(rawSrc, Math.max(tok.start, tok.end - 1)) - 1;
    for (let li = ts; li <= te; li++) anyCommentLineSet.add(li);
  }
  const standaloneLines = new Set();
  const isBareConnectorLine = (ln) => String(ln || "").replace(/&&|\\|\\||[{?:(]/g, "").trim().length === 0;
  const preBareCache = new Uint8Array(preJsxCleanLines.length);
  const isPreBare = (li) => {
    if (li < 0 || li >= preBareCache.length) return true;
    let v = preBareCache[li];
    if (v === 0) {
      v = isBareConnectorLine(preJsxCleanLines[li]) ? 1 : 2;
      preBareCache[li] = v;
    }
    return v === 1;
  };
  const parsedToks = [];

  for (const tok of sortedTokens) {
    const trimmed = tok.text.trim();
    const m = tok.kind === "block" ? blockRe.exec(trimmed) : tok.kind === "html" ? htmlRe.exec(trimmed) : lineRe.exec(trimmed);
    if (!m) continue;
    let ruleId = m[1].trim().toLowerCase();
    if (!ruleId.includes("/")) ruleId = "dsaf/" + ruleId;
    const reason = (m[2] ?? "").replace(/\\s+/g, " ").trim();
    const startIdx = lineAtOff(rawSrc, tok.start) - 1;
    const endIdx = lineAtOff(rawSrc, Math.max(tok.start, tok.end - 1)) - 1;
    parsedToks.push({ tok, ruleId, reason, startIdx, endIdx });
    const prelimStartHasCode = !isPreBare(startIdx);
    const prelimEndHasCode = endIdx !== startIdx && !isPreBare(endIdx);
    if (!prelimStartHasCode && !prelimEndHasCode) {
      for (let li = startIdx; li <= endIdx; li++) standaloneLines.add(li);
    }
  }

  if (allowJsxBrace) {
    const allContainers = [...singleLineContainers, ...multiLineContainers];
    const jsxChildBraceStarts = new Set();
    if (allContainers.length > 0) {
      if (!isAstroSfc) {
        createJsxChildrenCursor([cleanStr], (pos) => jsxChildBraceStarts.add(pos))();
      } else {
        const BT = String.fromCharCode(96);
        let bodyStart = 0;
        const fmOpenM = /^(?:\\uFEFF)?[ \\t\\r\\n]*---(?=[ \\t]*(?:\\r?\\n|$))/.exec(cleanStr);
        if (fmOpenM) {
          const afterOpenNl = cleanStr.indexOf("\\n", fmOpenM[0].length);
          if (afterOpenNl !== -1) {
            let fq = null;
            let fk = afterOpenNl + 1;
            const fmTplDepth = [];
            while (fk < cleanStr.length) {
              const fc = cleanStr[fk];
              if (fq) {
                if (fc === "\\\\" && fk + 1 < cleanStr.length) { fk += 2; continue; }
                if (fq === BT && fc === "$" && cleanStr[fk + 1] === "{") { fmTplDepth.push(1); fq = null; fk += 2; continue; }
                if (fc === fq || (fq !== BT && fc === "\\n")) fq = null;
                fk++;
                continue;
              }
              if (fmTplDepth.length === 0 && (fk === afterOpenNl + 1 || cleanStr[fk - 1] === "\\n")) {
                if (cleanStr.startsWith("---", fk) && /^[ \\t]*(?:\\r?\\n|$)/.test(cleanStr.slice(fk + 3, fk + 32))) {
                  bodyStart = fk + 3;
                  break;
                }
              }
              if (fc === '"' || fc === "'" || fc === BT) { fq = fc; fk++; continue; }
              if (fmTplDepth.length > 0) {
                if (fc === "{") fmTplDepth[fmTplDepth.length - 1]++;
                else if (fc === "}") {
                  fmTplDepth[fmTplDepth.length - 1]--;
                  if (fmTplDepth[fmTplDepth.length - 1] === 0) { fmTplDepth.pop(); fq = BT; }
                }
              }
              fk++;
            }
          }
        }
        const rawTail = cleanStr.slice(bodyStart);
        const tailChars = rawTail.split("");
        let ti = 0;
        while (ti < rawTail.length) {
          if (rawTail[ti] === "{") {
            const bEnd = findBalancedBraceEnd(rawTail, ti, true);
            if (bEnd !== -1) { ti = bEnd + 1; continue; }
          }
          if (rawTail[ti] === "<") {
            const isScriptTag = /^<script(?=[\\s/>])/.test(rawTail.slice(ti, ti + 8));
            const isStyleTag = !isScriptTag && /^<style(?=[\\s/>])/.test(rawTail.slice(ti, ti + 7));
            if (isScriptTag || isStyleTag) {
              const openInfo = findOpenStyleTagEnd(rawTail, ti, true);
              if (openInfo) {
                if (openInfo.selfClosing) { ti = openInfo.tagEnd; continue; }
                let closeInfo = null;
                if (isScriptTag) {
                  closeInfo = findScriptCloseRaw(rawTail, openInfo.tagEnd);
                } else {
                  const isScssTag = isScssStyleLang(getOpenTagAttrValue(rawTail.slice(ti, openInfo.tagEnd), "lang"));
                  closeInfo = findStyleTagClose(rawTail, openInfo.tagEnd, isScssTag, false, true);
                }
                if (!closeInfo) break;
                for (let k = ti; k < closeInfo.closeEnd; k++) {
                  if (tailChars[k] !== "\\n") tailChars[k] = " ";
                }
                ti = closeInfo.closeEnd;
                continue;
              }
            }
          }
          ti++;
        }
        const astroTail = tailChars.join("");
        createJsxChildrenCursor(["<>" + astroTail], (pos) => {
          if (pos >= 2) jsxChildBraceStarts.add(bodyStart + pos - 2);
        })();
      }
    }
    const lineRanges = [];
    let lrStart = 0;
    for (let k = 0; k < rawSrc.length; k++) {
      if (rawSrc[k] === "\\n") {
        lineRanges.push({ start: lrStart, end: k });
        lrStart = k + 1;
      }
    }
    lineRanges.push({ start: lrStart, end: rawSrc.length });
    const firstNonWsInSpan = (a, b) => {
      for (let p = a; p < b; p++) {
        if (!/\\s/.test(jsxCleanChars[p])) return p;
      }
      return -1;
    };
    const isBlankLineLive = (idx) =>
      idx < 0 || idx >= lineRanges.length || firstNonWsInSpan(lineRanges[idx].start, lineRanges[idx].end) === -1;
    const isCommentOnlySingleLine = (idx) => singleContainerLineSet.has(idx) && isBlankLineLive(idx);
    const mergedBeforeOk = [];
    const pushBeforeOk = (c) => {
      const s = c.openPos;
      const e = c.closePos;
      if (mergedBeforeOk.length === 0) {
        let lead = s;
        while (lead > 0 && /\\s/.test(jsxCleanChars[lead - 1])) lead--;
        mergedBeforeOk.push([lead, e]);
        return;
      }
      const last = mergedBeforeOk[mergedBeforeOk.length - 1];
      if (s <= last[1] + 1) {
        if (e > last[1]) last[1] = e;
        return;
      }
      let lead = s;
      const stopAt = last[1] + 1;
      while (lead > stopAt && /\\s/.test(jsxCleanChars[lead - 1])) lead--;
      if (lead === stopAt) {
        if (e > last[1]) last[1] = e;
      } else {
        mergedBeforeOk.push([lead, e]);
      }
    };
    const findBeforeOk = (pos) => {
      let lo = 0;
      let hi = mergedBeforeOk.length - 1;
      let hit = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (mergedBeforeOk[mid][0] <= pos) {
          hit = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return hit >= 0 && pos <= mergedBeforeOk[hit][1] ? mergedBeforeOk[hit] : null;
    };
    allContainers.sort((a, b) => a.openPos - b.openPos);
    for (const c of allContainers) {
      if (jsxChildBraceStarts.has(c.openPos)) {
        c.beforeOk = true;
        pushBeforeOk(c);
        continue;
      }
      let bPos = c.openPos - 1;
      while (bPos >= 0) {
        while (bPos >= 0 && /\\s/.test(jsxCleanChars[bPos])) bPos--;
        if (bPos < 0) break;
        const pc = findBeforeOk(bPos);
        if (pc) {
          bPos = pc[0] - 1;
          continue;
        }
        break;
      }
      if (bPos < 0) {
        c.beforeOk = true;
        pushBeforeOk(c);
        continue;
      }
      const prevLineBegin = rawSrc.lastIndexOf("\\n", bPos) + 1;
      const firstTokIdx = firstNonWsInSpan(prevLineBegin, bPos + 1);
      if (firstTokIdx === -1) {
        c.beforeOk = true;
        pushBeforeOk(c);
        continue;
      }
      const isFrontmatterSep =
        bPos - firstTokIdx === 2 &&
        jsxCleanChars[firstTokIdx] === "-" &&
        jsxCleanChars[firstTokIdx + 1] === "-" &&
        jsxCleanChars[firstTokIdx + 2] === "-";
      const tailSlice = jsxCleanChars.slice(Math.max(firstTokIdx, bPos - 10), bPos + 1).join("");
      if (isFrontmatterSep || /(?:&&|\\|\\||[>({[?:,;]|=>|\\breturn)$/.test(tailSlice)) {
        c.beforeOk = true;
        pushBeforeOk(c);
      }
    }
    const nPreLines = preJsxCleanLines.length;
    const nextAfterJump = new Int32Array(nPreLines);
    for (let i = 0; i < nPreLines; i++) nextAfterJump[i] = i;
    const findNextAfter = (startIdx) => {
      let cur = startIdx;
      const path = [];
      while (cur < nPreLines) {
        const j = nextAfterJump[cur];
        if (j !== cur) {
          path.push(cur);
          cur = j;
          continue;
        }
        if (
          standaloneLines.has(cur) ||
          multiContainerLineSet.has(cur) ||
          isCommentOnlySingleLine(cur) ||
          isBlankLineLive(cur)
        ) {
          path.push(cur);
          cur++;
          continue;
        }
        break;
      }
      for (let p = 0; p < path.length; p++) nextAfterJump[path[p]] = cur;
      return cur;
    };
    allContainers.sort((a, b) => b.openPos - a.openPos);
    for (const c of allContainers) {
      if (!c.beforeOk) continue;
      const closeLineEnd = c.closeLineIdx < lineRanges.length ? lineRanges[c.closeLineIdx].end : rawSrc.length;
      const afterPos = firstNonWsInSpan(c.closePos + 1, closeLineEnd);
      if (afterPos !== -1) {
        const firstAfterCh = jsxCleanChars[afterPos];
        if (firstAfterCh === "<" || firstAfterCh === "{" || jsxChildBraceStarts.has(c.openPos)) {
          jsxCleanChars[c.openPos] = " ";
          jsxCleanChars[c.closePos] = " ";
          if (c.isSingle) {
            singleContainerLineSet.add(c.openLineIdx);
          } else {
            c.validJsx = true;
            c.targetIdx = c.closeLineIdx;
            for (let li = c.openLineIdx; li <= c.closeLineIdx; li++) {
              if (!multiContainerLineSet.has(li) && isBlankLineLive(li)) multiContainerLineSet.add(li);
            }
            for (const t of c.enclosed) tokenToMultiContainer.set(t, c);
          }
        }
        continue;
      }
      const afterIdx = findNextAfter(c.closeLineIdx + 1);
      const afterClosePos = afterIdx < lineRanges.length ? firstNonWsInSpan(lineRanges[afterIdx].start, lineRanges[afterIdx].end) : -1;
      if (afterClosePos !== -1 && (jsxCleanChars[afterClosePos] === "<" || jsxCleanChars[afterClosePos] === "{" || jsxChildBraceStarts.has(c.openPos))) {
        jsxCleanChars[c.openPos] = " ";
        jsxCleanChars[c.closePos] = " ";
        c.validJsx = true;
        c.targetIdx = afterIdx;
        if (c.isSingle) {
          singleContainerLineSet.add(c.openLineIdx);
        } else {
          for (let li = c.openLineIdx; li <= c.closeLineIdx; li++) {
            if (!multiContainerLineSet.has(li) && isBlankLineLive(li)) multiContainerLineSet.add(li);
          }
        }
        for (const t of c.enclosed) tokenToMultiContainer.set(t, c);
      }
    }
  }

  const finalCleanLines = jsxCleanChars.join("").split("\\n");
  standaloneLines.clear();
  const commentOnlyLines = new Set();
  for (let li = 0; li < finalCleanLines.length; li++) {
    if ((anyCommentLineSet.has(li) || singleContainerLineSet.has(li) || multiContainerLineSet.has(li)) && (finalCleanLines[li] || "").trim() === "") {
      commentOnlyLines.add(li);
    }
  }

  const finalBareCache = new Uint8Array(finalCleanLines.length);
  const isFinalBare = (li) => {
    if (li < 0 || li >= finalBareCache.length) return true;
    let v = finalBareCache[li];
    if (v === 0) {
      v = isBareConnectorLine(finalCleanLines[li]) ? 1 : 2;
      finalBareCache[li] = v;
    }
    return v === 1;
  };
  const dirs = [];
  for (const pt of parsedToks) {
    const { tok, ruleId, reason, startIdx, endIdx } = pt;
    const multiC = tokenToMultiContainer.get(tok) || null;
    const startHasCode = !isFinalBare(startIdx);
    const endHasCode = endIdx !== startIdx && !isFinalBare(endIdx);
    const isInline = startHasCode || endHasCode;
    if (!isInline) {
      for (let li = startIdx; li <= endIdx; li++) standaloneLines.add(li);
    }
    if (!WAIVABLE_REFLEX_RULES.has(ruleId)) continue;
    if (isWeakWaiverReason(reason)) {
      // Embedded CSS is parsed a second time with local line numbers: report the waiver once, with the file line when known.
      const wk = scanRel + " " + ruleId + " " + reason;
      if (!weakWaivers.has(wk)) weakWaivers.set(wk, { file: scanRel, line: strictTargetHasCode ? 0 : startIdx + 1, ruleId });
      continue;
    }
    dirs.push({
      ruleId,
      line: startIdx + 1,
      endLine: endIdx + 1,
      isInline,
      multiContainer: multiC,
      targetLine: isInline ? (!startHasCode && endHasCode ? endIdx + 1 : startIdx + 1) : endIdx + 2,
    });
  }
  const nFinalLines = finalCleanLines.length;
  const nextTargetLineIdx = new Int32Array(nFinalLines + 1);
  nextTargetLineIdx[nFinalLines] = nFinalLines;
  for (let li = nFinalLines - 1; li >= 0; li--) {
    nextTargetLineIdx[li] = standaloneLines.has(li) || commentOnlyLines.has(li) ? nextTargetLineIdx[li + 1] : li;
  }
  for (const d of dirs) {
    if (!d.isInline) {
      if (d.multiContainer?.validJsx && d.multiContainer.targetIdx >= 0) {
        d.targetLine = d.multiContainer.targetIdx + 1;
      } else {
        const nextIdx = d.endLine < nFinalLines ? nextTargetLineIdx[d.endLine] : d.endLine;
        d.targetLine = nextIdx + 1;
      }
    }
    let set = waivedByRule.get(d.ruleId);
    if (!set) {
      set = new Set();
      waivedByRule.set(d.ruleId, set);
    }
    if (!strictTargetHasCode) {
      for (let ln = d.line; ln <= d.endLine; ln++) set.add(ln);
      set.add(d.targetLine);
    } else if (d.isInline) {
      for (let ln = d.line; ln <= d.endLine; ln++) {
        if (ln >= 1 && ln <= finalCleanLines.length && !isBareConnectorLine(finalCleanLines[ln - 1])) set.add(ln);
      }
      if (d.targetLine >= 1 && d.targetLine <= finalCleanLines.length && !isBareConnectorLine(finalCleanLines[d.targetLine - 1])) {
        set.add(d.targetLine);
      }
    } else if (d.targetLine >= 1 && d.targetLine <= finalCleanLines.length && (finalCleanLines[d.targetLine - 1] || "").trim() !== "") {
      set.add(d.targetLine);
    }
  }
  return waivedByRule;
}
function countChunksUnwaived(chunks, re, ruleId, waivedByRule) {
  const waivedSet = waivedByRule.get(ruleId);
  const gRe = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  let count = 0;
  for (const ch of chunks) {
    if (!ch || !ch.text) continue;
    gRe.lastIndex = 0;
    let m;
    while ((m = gRe.exec(ch.text)) !== null) {
      if (ruleId === "dsaf/tailwind-arbitrary" && !isTwArbitraryViolation(m[0])) continue;
      const ln = (ch.baseLine || 1) + lineAtOff(ch.text, m.index) - 1;
      if (!waivedSet || !waivedSet.has(ln)) count++;
    }
  }
  return count;
}
function countStyleColorsUnwaived(chunks, waivedByRule, filePath = "") {
  const waivedSet = waivedByRule.get("dsaf/hardcoded-color");
  const gHex = new RegExp(HEX_RE.source, HEX_RE.flags.includes("g") ? HEX_RE.flags : HEX_RE.flags + "g");
  const fnHeadRe = /\\b(rgba?|hsla?|hwb|lch|oklch|lab|oklab|color-mix|light-dark|color)\\(/gi;
  const maskSupportsPreludesForFn = (str) => {
    const chars = str.split("");
    const intervals = [];
    const buckets = [];
    let d = 0;
    let q = null;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (q) {
        if (ch === "\\\\" && i + 1 < str.length) { i++; continue; }
        if (ch === q || ch === "\\n") q = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        q = ch;
        continue;
      }
      if (ch === "(") {
        d++;
        continue;
      }
      if (ch === ")") {
        if (d > 0) {
          d--;
          while (buckets.length > 0 && buckets[buckets.length - 1].depth > d) {
            const topB = buckets.pop();
            if (buckets.length > 0 && buckets[buckets.length - 1].depth === d) {
              if (topB.minStart < buckets[buckets.length - 1].minStart) {
                buckets[buckets.length - 1].minStart = topB.minStart;
              }
            } else {
              topB.depth = d;
              buckets.push(topB);
              break;
            }
          }
        }
        continue;
      }
      if ((ch === "{" || ch === ";" || ch === "}") && buckets.length > 0 && buckets[buckets.length - 1].depth === d) {
        const b = buckets.pop();
        if (ch === "{") intervals.push([b.minStart, i]);
        continue;
      }
      if (ch === "@" && /^@supports(?![A-Za-z0-9_])/i.test(str.slice(i, i + 10))) {
        if (!(buckets.length > 0 && buckets[buckets.length - 1].depth === d)) {
          buckets.push({ depth: d, minStart: i });
        }
        i += 8;
      }
    }
    if (intervals.length === 0) return str;
    intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let cur = 0;
    for (const [s0, e0] of intervals) {
      let p = Math.max(cur, s0);
      while (p < e0) {
        if (chars[p] !== "\\n") chars[p] = " ";
        p++;
      }
      if (e0 > cur) cur = e0;
    }
    return chars.join("");
  };
  const maskVarCallsPreservingLines = (str) => {
    const spans = collectBalancedVarSpans(str);
    if (spans.length === 0) return str;
    const chars = str.split("");
    for (const [vs, ve] of spans) {
      const openIdx = str.indexOf("(", vs);
      const closeIdx = ve - 1;
      if (openIdx === -1 || closeIdx <= openIdx) continue;
      let d = 0;
      let q = null;
      let commaIdx = -1;
      for (let k = openIdx + 1; k < closeIdx; k++) {
        const ch = str[k];
        if (q) {
          if (ch === "\\\\" && k + 1 < closeIdx) k++;
          else if (ch === q) q = null;
          continue;
        }
        if (ch === '"' || ch === "'") { q = ch; continue; }
        if (ch === "(") d++;
        else if (ch === ")" && d > 0) d--;
        else if (ch === "," && d === 0) { commaIdx = k; break; }
      }
      if (commaIdx !== -1) {
        for (let k = commaIdx; k < closeIdx; k++) {
          if (chars[k] !== "\\n") chars[k] = " ";
        }
      }
    }
    return chars.join("");
  };
  let count = 0;
  for (const ch of chunks) {
    if (!ch || !ch.text) continue;
    const hexSpans = [];
    gHex.lastIndex = 0;
    let hm;
    while ((hm = gHex.exec(ch.text)) !== null) {
      hexSpans.push([hm.index, hm.index + hm[0].length]);
      if (hardcodedColorExemption(ch.text, hm.index, hm.index + hm[0].length, { filePath })) continue;
      const ln = (ch.baseLine || 1) + lineAtOff(ch.text, hm.index) - 1;
      if (!waivedSet || !waivedSet.has(ln)) count++;
    }
    const hasSpanInArr = (spans, loBound, hiBound) => {
      if (spans.length === 0) return false;
      let lo = 0;
      let hi = spans.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (spans[mid][0] < loBound) lo = mid + 1;
        else hi = mid;
      }
      return lo < spans.length && spans[lo][0] >= loBound && spans[lo][1] <= hiBound;
    };
    const fnText = /@supports\\b/i.test(ch.text) ? maskSupportsPreludesForFn(ch.text) : ch.text;
    fnHeadRe.lastIndex = 0;
    if (!fnText.includes("(") || !fnHeadRe.test(fnText)) continue;
    const topIdxObj = buildColorFnScanIndex(fnText);
    if (topIdxObj.fnMatches.length === 0) continue;
    const fnWork = [{ sliceText: fnText, baseOff: 0, lo: 0, hi: fnText.length, idxObj: topIdxObj, bareHexSpans: null, varsMasked: false }];
    while (fnWork.length > 0) {
      const task = fnWork.pop();
      const { sliceText, baseOff, lo, hi, idxObj, bareHexSpans, varsMasked } = task;
      if (!sliceText || lo >= hi) continue;
      if (!idxObj.commaCache) idxObj.commaCache = { from: Infinity, pos: -1 };
      const commaCache = idxObj.commaCache;
      const fnMatches = idxObj.fnMatches;
      let cur = lo;
      let mi = lowerBoundColorFnMatches(fnMatches, cur);
      while (mi < fnMatches.length) {
        const m = fnMatches[mi++];
        if (m.idx >= hi) break;
        if (m.idx < cur || m.hasWsBeforeParen) continue;
        const prev = m.idx > 0 ? sliceText[m.idx - 1] : "";
        if (prev === "." || prev === "$" || prev === "-") continue;
        const fnName = m.fnName;
        const openIdx = m.openIdx;
        const closeIdx = m.closeIdx;
        if (closeIdx === -1 || closeIdx >= hi) {
          cur = openIdx + 1;
          continue;
        }
        const endPos = closeIdx + 1;
        cur = openIdx + 1;
        let inLo = openIdx + 1;
        let inHi = closeIdx;
        while (inLo < inHi && /\\s/.test(sliceText[inLo])) inLo++;
        while (inHi > inLo && /\\s/.test(sliceText[inHi - 1])) inHi--;
        if (inLo >= inHi || sliceText[inLo] === '"' || sliceText[inLo] === "'") continue;
        if (fnName === "color") {
          if (!isColorSpaceFnInnerValid(idxObj, inLo, inHi)) continue;
        } else if (fnName === "color-mix") {
          const headMix = sliceText.slice(inLo, Math.min(inHi, inLo + 64));
          const commaIdx = findCommaInColorFnBounds(sliceText, inLo, commaCache);
          if (!/^in\\s+[a-z0-9-]+\\b/i.test(headMix) || commaIdx === -1 || commaIdx >= inHi) continue;
        } else if (fnName === "light-dark") {
          const commaIdx = findCommaInColorFnBounds(sliceText, inLo, commaCache);
          if (commaIdx === -1 || commaIdx >= inHi) continue;
          let hasColorArg = hasSpanInArr(hexSpans, baseOff + inLo, baseOff + inHi);
          if (!hasColorArg) hasColorArg = hasNonWsFnMatchInRange(fnMatches, inLo, inHi);
          if (!hasColorArg) continue;
        } else if (!hasColorFnSpanInRange(idxObj.triggerSpans, inLo, inHi)) {
          continue;
        }
        cur = endPos;
        mi = lowerBoundColorFnMatches(fnMatches, cur);
        const absIdx = baseOff + m.idx;
        const absEnd = baseOff + endPos;
        const skipTokenizedCheck = Boolean(bareHexSpans && hasSpanInArr(bareHexSpans, m.idx, endPos));
        if (!skipTokenizedCheck) {
          const isTok =
            !varsMasked && (isInsideColorFnVarSpan(idxObj.varSpans, m.idx) || (idxObj.urlMasked && idxObj.urlMasked[m.idx] !== sliceText[m.idx]))
              ? isTokenizedColorFnExpr(sliceText.slice(m.idx, endPos))
              : isColorFnSpanTokenizedInIdx(idxObj, m.idx);
          if (isTok) continue;
        }
        if (hasSpanInArr(hexSpans, absIdx, absEnd)) {
          if (fnName === "color-mix" || fnName === "light-dark") {
            if (varsMasked) {
              fnWork.push({ sliceText, baseOff, lo: openIdx + 1, hi: closeIdx, idxObj, bareHexSpans, varsMasked: true });
            } else {
              const maskedSub = maskVarCallsPreservingLines(sliceText.slice(openIdx + 1, closeIdx));
              const subIdxObj = buildColorFnScanIndex(maskedSub);
              fnWork.push({
                sliceText: maskedSub,
                baseOff: baseOff + openIdx + 1,
                lo: 0,
                hi: maskedSub.length,
                idxObj: subIdxObj,
                bareHexSpans: subIdxObj.hexSpans,
                varsMasked: true,
              });
            }
          }
          continue;
        }
        if (hardcodedColorExemption(fnText, absIdx, absEnd, { filePath })) continue;
        const ln = (ch.baseLine || 1) + lineAtOff(fnText, absIdx) - 1;
        if (!waivedSet || !waivedSet.has(ln)) count++;
      }
    }
  }
  return count;
}

if (isStyle) {
    const rawComments = [];
    stripComments(raw, true, lowerRel.endsWith(".scss"), false, false, (kind, s0, e0, text0) =>
      rawComments.push({ kind, start: s0, end: e0, text: text0 })
    );
    const waivedByRule = collectWaivedReflexLines(raw, rawComments);
    const surface = stripTokenBlocks(raw, lowerRel.endsWith(".scss"));
    const nonVars = stripCssCustomPropDefs(surface, false);
    const nonVarsNoQ = maskCssQuotedStrings(nonVars);
    const cssApplies = extractAtApplyStatements(nonVarsNoQ);
    const applyChunks = cssApplies.map((st) => ({
      text: nonVarsNoQ.slice(st.start, st.bodyEnd),
      baseLine: lineAtOff(nonVarsNoQ, st.start),
    }));
    let nonTwCss = nonVarsNoQ;
    if (cssApplies.length > 0) {
      const twChars = nonVarsNoQ.split("");
      for (const st of cssApplies) {
        const seg = nonVarsNoQ.slice(st.start, st.bodyEnd);
        const cleanSeg = maskTwHashVariants(
          seg.replace(TW_ARB_RE, (t) => (isTwArbitraryViolation(t) || isTokenizedTwArbitraryColor(t) ? t.replace(/[^\\n]/g, " ") : t))
        );
        for (let k = 0; k < cleanSeg.length && st.start + k < twChars.length; k++) twChars[st.start + k] = cleanSeg[k];
      }
      nonTwCss = twChars.join("");
    }
    sHits = countStyleColorsUnwaived([{ text: maskCssNonColorHashes(nonTwCss), baseLine: 1 }], waivedByRule, rel);
    iHits = countChunksUnwaived([{ text: maskCssUrls(nonVarsNoQ, false), baseLine: 1 }], /!\\s*important\\b/gi, "dsaf/important-override", waivedByRule);
    var twHits = ${checkTailwind} ? countChunksUnwaived(applyChunks, TW_ARB_RE, "dsaf/tailwind-arbitrary", waivedByRule) : 0;
  } else {
    const isMarkupSfc =
      lowerRel.endsWith(".html") ||
      lowerRel.endsWith(".htm") ||
      lowerRel.endsWith(".vue") ||
      lowerRel.endsWith(".svelte") ||
      lowerRel.endsWith(".astro");
    const rawComments = [];
    const onRawCmt = (kind, s0, e0, text0) => rawComments.push({ kind, start: s0, end: e0, text: text0 });
    const cleanRaw = isMarkupSfc
      ? stripHtmlSource(raw, lowerRel.endsWith(".svelte"), lowerRel.endsWith(".vue"), lowerRel.endsWith(".astro"), onRawCmt)
      : stripComments(raw, false, true, true, fileExt === ".tsx" || fileExt === ".jsx" || fileExt === ".js" || fileExt === ".mjs" || fileExt === ".cjs", onRawCmt, 0);
    const waivedByRule = collectWaivedReflexLines(
      raw,
      rawComments,
      fileExt === ".tsx" || fileExt === ".jsx" || fileExt === ".js" || fileExt === ".mjs" || fileExt === ".cjs" || fileExt === ".astro" || fileExt === ".svelte",
      fileExt === ".astro"
    );
    // Open Graph image templates: the whole file, or in a script file the lines of each \`new ImageResponse(...)\` call,
    // are out of scope for colors and arbitrary Tailwind values (ci-report.mjs dropOgTemplateStyleFindings).
    {
      const ogLines = [];
      if (OG_TEMPLATE_FILE_RE.test(rel)) {
        const n = raw.split("\\n").length;
        for (let k = 1; k <= n; k++) ogLines.push(k);
      } else if (/\\.[cm]?[jt]sx?$/i.test(rel) && cleanRaw.includes("ImageResponse")) {
        const maskChars = cleanRaw.split("");
        for (const [spS, spE] of computeJsStringLiteralSpans(cleanRaw, false, fileExt)) {
          maskRange(maskChars, spS, spE);
        }
        const ogMasked = maskChars.join("");
        const ogRe = /\\bnew\\s+ImageResponse\\s*\\(/g;
        let om;
        while ((om = ogRe.exec(ogMasked)) !== null) {
          const open = om.index + om[0].length - 1;
          const close = findBalancedDelimEnd(cleanRaw, open, "(", ")", true);
          if (close === -1) continue;
          const b = lineAtOff(cleanRaw, close);
          for (let k = lineAtOff(cleanRaw, open); k <= b; k++) ogLines.push(k);
        }
      }
      if (ogLines.length > 0) {
        for (const rid of ["dsaf/hardcoded-color", "dsaf/tailwind-arbitrary"]) {
          let tgt = waivedByRule.get(rid);
          if (!tgt) {
            tgt = new Set();
            waivedByRule.set(rid, tgt);
          }
          for (const k of ogLines) tgt.add(k);
        }
      }
    }
    const preSvgRanges = findSvgBlockRanges(cleanRaw, isMarkupSfc, fileExt);
    const { styleSurface, styleChunks, importantChunks, deferredCssWaivers, extraTwSlices, extraSvgSlices, remainder } = extractStyleRegions(
      cleanRaw,
      lowerRel.endsWith(".svelte"),
      isMarkupSfc,
      fileExt,
      preSvgRanges
    );
    for (const dw of deferredCssWaivers || []) {
      const localWaived = collectWaivedReflexLines(dw.src, dw.comments, false, false, { strictTargetHasCode: true });
      const maxLocalLine = dw.src.split("\\n").length;
      for (const [rid, lns] of localWaived) {
        let tgt = waivedByRule.get(rid);
        if (!tgt) {
          tgt = new Set();
          waivedByRule.set(rid, tgt);
        }
        for (const ln of lns) {
          if (ln >= 1 && ln <= maxLocalLine) tgt.add(ln + (dw.baseLine || 1) - 1);
        }
      }
    }
    const nonTwStyleChunks = styleChunks.map((ch) => {
      const aps = extractAtApplyStatements(ch.text);
      if (aps.length === 0) return ch;
      const chChars = ch.text.split("");
      for (const st of aps) {
        const seg = ch.text.slice(st.start, st.bodyEnd);
        const cleanSeg = maskTwHashVariants(
          seg.replace(TW_ARB_RE, (t) => (isTwArbitraryViolation(t) || isTokenizedTwArbitraryColor(t) ? t.replace(/[^\\n]/g, " ") : t))
        );
        for (let k = 0; k < cleanSeg.length && st.start + k < chChars.length; k++) chChars[st.start + k] = cleanSeg[k];
      }
      return { text: chChars.join(""), baseLine: ch.baseLine };
    });
    sHits = countStyleColorsUnwaived(nonTwStyleChunks, waivedByRule, rel);
    iHits = countChunksUnwaived(
      importantChunks.map((ch) => ({ ...ch, text: maskCssUrls(ch.text, false) })),
      /!\\s*important\\b/gi,
      "dsaf/important-override",
      waivedByRule
    );

    const twAnalysis = ${checkTailwind}
      ? extractTailwindClassAnalysis(remainder, styleChunks, isMarkupSfc, fileExt, extraTwSlices)
      : { twSurface: "", twChunks: [], deferredTwWaivers: [], maskTwInRemainder: () => remainder };
    for (const dw of twAnalysis.deferredTwWaivers || []) {
      const localWaived = collectWaivedReflexLines(dw.src, dw.comments, false, false, { strictTargetHasCode: true });
      const maxLocalLine = dw.src.split("\\n").length;
      for (const [rid, lns] of localWaived) {
        let tgt = waivedByRule.get(rid);
        if (!tgt) {
          tgt = new Set();
          waivedByRule.set(rid, tgt);
        }
        for (const ln of lns) {
          if (ln >= 1 && ln <= maxLocalLine) tgt.add(ln + (dw.baseLine || 1) - 1);
        }
      }
    }
    const noTwRemainder = twAnalysis.maskTwInRemainder(${checkTailwind});
    const scanSvgText = (svgSrc) => {
      const svgChars = svgSrc.split("");
      for (const r of findSvgBlockRanges(svgSrc, isMarkupSfc, fileExt)) {
        const seg = svgSrc.slice(r.start, r.end);
        const cleanSvgSeg = stripCommentsInSvgStyleTags(seg, lowerRel.endsWith(".svelte"), isMarkupSfc, fileExt);
        const svgNoUrls = maskCssUrls(cleanSvgSeg, !/^\\.(?:html?|vue)$/i.test(fileExt)).replace(
          /(?<![-\\w])(?:(?:xlink:)?href|xlinkHref|src)\\s*=\\s*(?:["']#[0-9a-fA-F]{3,8}["']|\\{\\s*["']#[0-9a-fA-F]{3,8}["']\\s*\\})/gi,
          (m) => m.replace(/[^\\n]/g, " ")
        );
        svgHits += (svgNoUrls.match(HEX_RE) || []).length;
        maskRange(svgChars, r.start, r.end);
      }
      return svgChars;
    };
    const remChars = scanSvgText(noTwRemainder);
    for (const es of extraSvgSlices || []) {
      const esText = ${checkTailwind}
        ? extractTailwindClassAnalysis(es.text, [], false, isMarkupSfc ? ".js" : fileExt, []).maskTwInRemainder(true)
        : es.text;
      scanSvgText(esText);
    }
    const afterSvgBlocks = remChars.join("");
    const remRegions = computeMarkupRegions(afterSvgBlocks, isMarkupSfc, fileExt);
    const remStrMerged = mergeSpanIntervals(remRegions.strSpans);
    const remProseMerged = mergeSpanIntervals(remRegions.proseSpans);
    const remAttrMerged = mergeSpanIntervals(remRegions.openTags.flatMap((t) => t.attrStrSpans || []));
    const inRemJsStr = (idx) => hasMergedSpanAt(remStrMerged, idx);
    const inRemProse = (idx) => hasMergedSpanAt(remProseMerged, idx);
    const inRemAttrStr = (idx) => hasMergedSpanAt(remAttrMerged, idx);
    for (const m of afterSvgBlocks.matchAll(SVG_PROP_HEX_RE)) {
      if (inRemJsStr(m.index) || inRemProse(m.index) || inRemAttrStr(m.index)) continue;
      svgHits += 1;
      maskRange(remChars, m.index, m.index + m[0].length);
    }
    const afterUrlChars = remChars.slice();
    const afterSvgStr = remChars.join("");
    const urlAttrRe =
      /(?<![-\\w])(?:xlink:)?(?:href|action|formaction|src)\\s*=\\s*(?:["']#[0-9a-fA-F]{3,8}["']|["']\\s*["']#[0-9a-fA-F]{3,8}["']\\s*["']|\\{\\s*["']#[0-9a-fA-F]{3,8}["']\\s*\\})/gi;
    for (const um of afterSvgStr.matchAll(urlAttrRe)) {
      if (!inRemJsStr(um.index) && !inRemProse(um.index) && !inRemAttrStr(um.index)) {
        maskRange(afterUrlChars, um.index, um.index + um[0].length);
      }
    }
    const afterSvg = afterUrlChars.join("");
    const swRegions = computeMarkupRegions(afterSvg, isMarkupSfc, fileExt);
    const swProseMerged = mergeSpanIntervals(swRegions.proseSpans);
    const swStrMerged = mergeSpanIntervals(swRegions.strSpans);
    const swAttrMerged = mergeSpanIntervals(swRegions.openTags.flatMap((t) => t.attrStrSpans || []));
    const findMergedSpanContaining = (merged, idx) => {
      let lo = 0;
      let hi = merged.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const sp = merged[mid];
        if (idx < sp[0]) hi = mid - 1;
        else if (idx >= sp[1]) lo = mid + 1;
        else return sp;
      }
      return null;
    };
    const swAttrSorted = swRegions.openTags
      .flatMap((t) => t.attrStrSpans || [])
      .filter((sp) => Array.isArray(sp) && sp[1] > sp[0])
      .sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const swAttrMaxEnd = new Array(swAttrSorted.length);
    {
      let curMax = 0;
      for (let k = 0; k < swAttrSorted.length; k++) {
        if (swAttrSorted[k][1] > curMax) curMax = swAttrSorted[k][1];
        swAttrMaxEnd[k] = curMax;
      }
    }
    const swAttrCoveringStrict = (mStart, mEnd) => {
      if (!hasMergedSpanAt(swAttrMerged, mStart)) return false;
      let lo = 0;
      let hi = swAttrSorted.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (swAttrSorted[mid][0] < mStart) lo = mid + 1;
        else hi = mid;
      }
      for (let k = lo - 1; k >= 0; k--) {
        if (swAttrMaxEnd[k] <= mEnd) break;
        const [as, ae] = swAttrSorted[k];
        if (ae <= mStart) continue;
        if (mEnd < ae && (afterSvg.slice(as + 1, mStart).trim() !== "" || afterSvg.slice(mEnd, ae - 1).trim() !== "")) {
          return true;
        }
      }
      return false;
    };
    for (const qm of afterSvg.matchAll(QUOTED_HEX_RE)) {
      const mStart = qm.index;
      const mEnd = mStart + qm[0].length;
      const proseCov = findMergedSpanContaining(swProseMerged, mStart);
      if (proseCov && mEnd <= proseCov[1]) continue;
      const strCov = findMergedSpanContaining(swStrMerged, mStart);
      if (strCov && mStart > strCov[0] && mEnd < strCov[1]) continue;
      if (swAttrCoveringStrict(mStart, mEnd)) continue;
      swHits += 1;
    }
    var twHits = ${checkTailwind} ? countChunksUnwaived(twAnalysis.twChunks, TW_ARB_RE, "dsaf/tailwind-arbitrary", waivedByRule) : 0;
  }

  styleColors += sHits;
  important += iHits;
  twArbitrary += twHits;
  svgColors += svgHits;
  swatchColors += swHits;

  if (
    sHits ||
    iHits ||
    twHits ||
    (maxSvgColors !== null && svgHits > 0) ||
    (maxSwatchColors !== null && swHits > 0)
  ) {
    findings.push({
      file: rel,
      styleColors: sHits,
      important: iHits,
      twArbitrary: twHits,
      svgColors: svgHits,
      swatchColors: swHits,
    });
  }
}

console.log(
  \`DSAF_DISCIPLINE_SCAN: styleColors=\${styleColors} (max \${maxColors}), important=\${important} (max \${maxImportant}), twArbitrary=\${twArbitrary} (max \${maxTwArbitrary}) | info: svgColors=\${svgColors}, swatchColors=\${swatchColors}\`
);
for (const f of findings.slice(0, 20)) {
  console.log(
    \`  - \${escLog(f.file)}: styleColors=\${f.styleColors} important=\${f.important} twArbitrary=\${f.twArbitrary} (svg=\${f.svgColors}, swatch=\${f.swatchColors})\`
  );
}
for (const w of [...weakWaivers.values()].slice(0, 20)) {
  console.log(
    \`  ! \${escLog(w.file)}\${w.line ? ":" + w.line : ""}: dsaf-ignore \${escLog(w.ruleId)} not honoured, the finding stays active: the reason must be a concrete justification (at least 12 characters, not boilerplate)\`
  );
}

if (skippedFiles.length > 0) {
  console.log("DSAF_DISCIPLINE_SKIPPED: " + skippedFiles.length + " file(s) not analysed");
  for (const sk of skippedFiles) console.log("  ~ " + escLog(sk.file) + ": " + escLog(sk.reason));
}
const failOnSkipped = String(process.env.DSAF_FAIL_ON_SKIPPED ?? "").trim() === "1";

const failed =
  (failOnSkipped && skippedFiles.length > 0) ||
  styleColors > maxColors ||
  important > maxImportant ||
  ${checkTailwind ? "twArbitrary > maxTwArbitrary ||" : ""}
  (maxSvgColors !== null && svgColors > maxSvgColors) ||
  (maxSwatchColors !== null && swatchColors > maxSwatchColors);

// Set the exit code and let the process end by itself: process.exit() right after a long listing loses what a pipe
// has not taken yet (on macOS the listing was cut at 8192 bytes), so a CI log would show part of the files only.
if (failed) {
  console.error("DSAF_DISCIPLINE_GATE_FAILED");
  process.exitCode = 1;
} else {
  console.log("DSAF_DISCIPLINE_GATE_PASSED");
}
`;
}

const DEFAULT_GUARDRAILS_REL_DIR = ".dsaf-guardrails";

/**
 * Where the generated workflow and rules call the checker: the --out directory relative to the target, with POSIX
 * separators. An --out outside the target (a temporary directory that a caller copies from, or another tree) keeps
 * the default `.dsaf-guardrails`, the location `dsaf setup` and `dsaf update` install to.
 */
function guardrailsRelDir(absTarget, absOut) {
  const rel = relative(absTarget, absOut);
  if (rel === "") return ".";
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return DEFAULT_GUARDRAILS_REL_DIR;
  return rel.split(sep).join("/");
}

/** The checker invocation as a POSIX shell word: bare when it is plain, single-quoted otherwise. */
function checkerShellWord(relDir) {
  const p0 = relDir === "." ? "check-design-discipline.mjs" : `${relDir}/check-design-discipline.mjs`;
  const p = p0.startsWith("-") ? `./${p0}` : p0; // never read as a node option
  return /^[A-Za-z0-9._\/@+-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}

/**
 * Actions the generated workflows use, by commit (a tag can be moved). The one list for `dsaf setup`, `dsaf guardrails`
 * and the examples in README.md and docs/; setup-selftest.mjs fails when one of them, or this repository's own workflows
 * and action.yml, differs.
 */
export const WORKFLOW_ACTIONS = {
  checkout: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
  setupNode: "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0",
  uploadSarif: "github/codeql-action/upload-sarif@915412ff23e8b7659517e607487dbeae018f2934 # v4",
  uploadArtifact: "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2",
};

function buildWorkflowYml(mode, relDir = DEFAULT_GUARDRAILS_REL_DIR) {
  const word = checkerShellWord(relDir);
  // A plain word is safe as a YAML plain scalar; anything quoted goes in a literal block so YAML leaves it alone.
  const runLine = /^'/.test(word) ? `run: |\n          node ${word} .` : `run: node ${word} .`;
  return `# Generated by DSAF v${GENERATOR_VERSION} (+SG, Mode ${mode})
name: DSAF Design Discipline Gate

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  design-discipline:
    runs-on: ubuntu-latest
    steps:
      - uses: ${WORKFLOW_ACTIONS.checkout}
        with:
          persist-credentials: false
      - uses: ${WORKFLOW_ACTIONS.setupNode}
        with:
          node-version: 22
      - name: Run zero-dep DSAF discipline scanner
        env:
          DSAF_MAX_HARDCODED_COLORS: "0"
          DSAF_MAX_IMPORTANT: "0"
          DSAF_MAX_TW_ARBITRARY: "0"
        ${runLine}
      # Optional native GitHub Code Scanning SARIF & unused waiver audit:
      # - name: Run DSAF SARIF token & hook audit
      #   env:
      #     npm_config_ignore_scripts: "true"
      #   run: |
      #     npx -y @cyberskill/dsaf@${GENERATOR_VERSION} tokens . --sarif dsaf.sarif --report-unused-ignores
      # - name: Upload SARIF to GitHub Code Scanning
      #   if: always()
      #   uses: ${WORKFLOW_ACTIONS.uploadSarif}
      #   with:
      #     sarif_file: dsaf.sarif
`;
}

function buildAgentsRules(stack, mode, relDir = DEFAULT_GUARDRAILS_REL_DIR) {
  const word = checkerShellWord(relDir);
  const checkerCode = word.includes("`") ? `\`\` node ${word} \`\`` : `\`node ${word}\``;
  const twNote =
    stack === "tailwind" || stack === "react"
      ? "\n- Never use arbitrary bracket utilities (`bg-[#...]`, `p-[13px]`) or raw Tailwind primitives (`bg-blue-500`) in feature code; bind to semantic design tokens."
      : "";
  return `# DSAF Design System Discipline Rules (v${GENERATOR_VERSION}, Mode ${mode}, Stack: ${stack})

- Define design tokens solely inside \`:root\`, \`[data-theme]\`, or \`@theme\` (or W3C DTCG \`.tokens.json\`).
- Never introduce hardcoded hex/rgb colors or off-grid spacing (use 4px/8px grid tokens) in feature CSS, \`<style>\`, or inline \`style\` props.
- Declarative SVG presentation \`fill\`/\`stroke\` brand marks and data-visualization swatch constants are reported separately (\`info: svgColors, swatchColors\`) while CSS/inline-style hex literals and Tailwind arbitrary brackets are blocked.${twNote}
- **Three-tier gates (\`Floor\` / \`Reflex\` / \`Finish\`):** Floor rules (\`transition: all\`, layout transitions, \`100vw\`, naked \`outline: none\`, unmuted \`<video autoplay>\`, hidden \`.reveal\` at rest, invalid DTCG) can never be waived via inline comments; non-\`meta\` Floor findings require \`"allowFloorWaivers": true\` in \`dsaf.config.json\` plus a central \`.dsaf/waivers.json\` entry with \`owner\`, \`approvedBy\`, non-expired \`expires\`, concrete \`reason >= 12\` chars, and \`files\` or \`file\` + \`snippetHash\`. Waive Reflex rules with \`/* dsaf-ignore <rule-id> -- <concrete reason >= 12 chars> */\` (or centrally with \`owner\` + \`reason >= 12\` chars) and verify with \`dsaf doctor\`.
- Never add \`!important\` overrides in component CSS (keep spec-level \`[hidden]\` and \`prefers-reduced-motion\` overrides budgeted via \`DSAF_MAX_IMPORTANT\`).
- Maintain >= 44x44px hit targets on mobile controls and WCAG 2.2 AA contrast (>= 4.5:1 text, >= 3:1 UI borders/icons).
- Enable edit-time agent enforcement via \`npx @cyberskill/dsaf@${GENERATOR_VERSION} hook install\` and verify before merging with ${checkerCode} + \`dsaf audit\`.
`;
}

function sanitizePluginSlug(rawName) {
  const cleaned = String(rawName || "")
    .trim()
    .replace(/^@[^/]+\//, (m) => `${m.slice(1, -1)}-`)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-design$/, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return cleaned || "dsaf";
}

function sanitizeInlineText(raw) {
  return String(raw || "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function safeCodeToken(raw) {
  return sanitizeInlineText(raw).replace(/`/g, "");
}

function escMdInlineText(raw) {
  return sanitizeInlineText(raw)
    .replace(/\\/g, "\\\\")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[`[\]|*_]/g, "\\$&");
}

function guardRootsFor(absTarget) {
  const cwd = process.cwd();
  return [...new Set([absTarget, findGitRoot(absTarget), cwd, findGitRoot(cwd)].filter(Boolean))];
}

const VALID_GUARDRAIL_STACKS = new Set(["css", "tailwind", "react"]);
const VALID_GUARDRAIL_MODES = new Set(["S", "C", "P"]);

function assertGuardrailStack(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!VALID_GUARDRAIL_STACKS.has(s)) {
    throw new Error(`Unsupported guardrail stack '${String(raw || "").replace(/[\r\n]/g, " ")}'. Expected css, tailwind, or react.`);
  }
  return s;
}

function assertGuardrailMode(raw) {
  const m = String(raw || "").trim().toUpperCase();
  if (!VALID_GUARDRAIL_MODES.has(m)) {
    throw new Error(`Unsupported guardrail mode '${String(raw || "").replace(/[\r\n]/g, " ")}'. Expected S, C, or P.`);
  }
  return m;
}

function parseHexToRgbForContrast(rawHex) {
  const s = String(rawHex || "").trim();
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
  if (!m) return null;
  let hex = m[1];
  if (hex.length === 3) {
    hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
  }
  return [
    Number.parseInt(hex.slice(0, 2), 16),
    Number.parseInt(hex.slice(2, 4), 16),
    Number.parseInt(hex.slice(4, 6), 16),
  ];
}

function hexContrastRatio(fgHex, bgHex) {
  const fg = parseHexToRgbForContrast(fgHex);
  const bg = parseHexToRgbForContrast(bgHex);
  if (!fg || !bg) return null;
  const lum = (rgb) => {
    const ch = rgb.map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const l1 = lum(fg);
  const l2 = lum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function safeReadRepoFile(absRoot, relPath, maxBytes = 250_000) {
  try {
    const cand = resolve(absRoot, relPath);
    const canonRoot = (realpathSync.native || realpathSync)(absRoot);
    const canonFile = (realpathSync.native || realpathSync)(cand);
    const ci = process.platform === "darwin" || process.platform === "win32";
    const rel = relative(ci ? canonRoot.toLowerCase() : canonRoot, ci ? canonFile.toLowerCase() : canonFile);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    const st = statSync(canonFile);
    if (!st.isFile() || st.size > maxBytes) return null;
    return decodeSourceBytes(readFileSync(canonFile));
  } catch {
    return null;
  }
}

function extractRepoCssVars(absRoot, candidateFiles) {
  const out = [];
  const seen = new Set();
  for (const rel of candidateFiles.slice(0, 12)) {
    if (!/\.(css|scss)$/i.test(rel)) continue;
    const raw = safeReadRepoFile(absRoot, rel, 180_000);
    if (!raw) continue;
    const clean = stripCommentsPreservingLines(raw, { filePath: rel, allowJsx: false });
    for (const m of clean.matchAll(/(?<![a-zA-Z0-9_.&-])(--[a-zA-Z0-9_-]+)\s*:\s*([^;{}\n]+?)\s*;/g)) {
      const name = m[1];
      const val = m[2].trim();
      if (!val || /[{}/*<>]/.test(val) || /\/Users\/|file:\/\//i.test(val)) continue;
      if (!seen.has(name)) {
        seen.add(name);
        out.push({ name, value: val });
        if (out.length >= 40) return out;
      }
    }
  }
  return out;
}

const DESIGN_MD_LIGHT_DEFAULTS = {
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

const DESIGN_MD_DARK_DEFAULTS = {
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

function hexRelLuminance(rawHex) {
  const rgb = parseHexToRgbForContrast(rawHex);
  if (!rgb) return null;
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

function wcag2DecContrast(fg, bg) {
  const r = hexContrastRatio(fg, bg);
  return r === null ? 0 : Math.floor(r * 100 + 1e-9) / 100;
}

function hasMergedPaletteContrastIssues(pal) {
  const pairs = [
    [pal.ink, pal.canvas, 4.5],
    [pal.ink, pal.surface, 4.5],
    [pal["ink-muted"], pal.canvas, 4.5],
    [pal["ink-muted"], pal.surface, 4.5],
    [pal["ink-subtle"], pal.canvas, 3.0],
    [pal["ink-subtle"], pal.surface, 3.0],
    [pal["on-primary"], pal.primary, 4.5],
    [pal.primary, pal.canvas, 4.5],
    [pal.error, pal.canvas, 4.5],
    [pal.success, pal.canvas, 4.5],
    [pal["focus-ring"], pal.canvas, 3.0],
  ];
  for (const [fg, bg, min] of pairs) {
    if (wcag2DecContrast(fg, bg) < min) return true;
  }
  return false;
}

function selectContrastSafePalette(targetColorsObj, isDark) {
  if (!targetColorsObj || typeof targetColorsObj !== "object") return {};
  const slotDefaults = isDark ? DESIGN_MD_DARK_DEFAULTS : DESIGN_MD_LIGHT_DEFAULTS;
  const canonicalKeys = new Set(Object.keys(DESIGN_MD_LIGHT_DEFAULTS));
  const dangerousKeys = new Set(["__proto__", "constructor", "prototype"]);
  const provided = Object.create(null);
  const modePrefixed = new Set();
  const addEntry = (rawKey, rawVal, forcePrefixed = false) => {
    if (typeof rawVal !== "string") return;
    const trimmed = rawVal.trim();
    if (!parseHexToRgbForContrast(trimmed)) return;
    let k = String(rawKey || "").trim().toLowerCase();
    if (!k || k === "dark" || k === "light") return;
    let prefixed = forcePrefixed;
    if (!isDark) {
      if (k.startsWith("dark.") || k.startsWith("dark-")) return;
      if (k.startsWith("light.") || k.startsWith("light-")) {
        k = k.slice(6);
        prefixed = true;
      }
    } else {
      if (k.startsWith("light.") || k.startsWith("light-")) return;
      if (k.startsWith("dark.") || k.startsWith("dark-")) {
        k = k.slice(5);
        prefixed = true;
      }
    }
    const dashed = k.replace(/\./g, "-");
    if (canonicalKeys.has(dashed)) k = dashed;
    if (!k || dangerousKeys.has(k)) return;
    if (prefixed || !modePrefixed.has(k)) {
      provided[k] = trimmed;
      if (prefixed) modePrefixed.add(k);
    }
  };
  for (const [k, raw] of Object.entries(targetColorsObj)) {
    if (k === "dark") continue;
    if (k === "light") {
      if (!isDark && raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [lk, lv] of Object.entries(raw)) addEntry(lk, lv, true);
      }
      continue;
    }
    addEntry(k, raw, false);
  }
  if (Object.keys(provided).length === 0) return {};

  const canvasLum = provided.canvas ? hexRelLuminance(provided.canvas) : null;
  const polarityBase =
    canvasLum !== null ? (canvasLum < 0.18 ? DESIGN_MD_DARK_DEFAULTS : DESIGN_MD_LIGHT_DEFAULTS) : slotDefaults;

  const formatOut = (resolved, baseUsed) => {
    const out = {};
    for (const [k, v] of Object.entries(resolved)) {
      if (Object.hasOwn(provided, k) || baseUsed[k] !== slotDefaults[k]) {
        out[k] = v;
      }
    }
    return out;
  };

  const direct = { ...polarityBase, ...provided };
  if (!hasMergedPaletteContrastIssues(direct)) {
    return formatOut(direct, polarityBase);
  }

  const candidateBases = polarityBase === slotDefaults ? [slotDefaults] : [polarityBase, slotDefaults];
  for (const base of candidateBases) {
    const resolved = { ...base };
    if (provided.canvas) {
      const checkKeys = [
        ["ink", 4.5],
        ["ink-muted", 4.5],
        ["ink-subtle", 3.0],
        ["primary", 4.5],
        ["error", 4.5],
        ["success", 4.5],
        ["focus-ring", 3.0],
      ];
      let canvasOk = true;
      for (const [k, min] of checkKeys) {
        const fgCand = provided[k] && wcag2DecContrast(provided[k], provided.canvas) >= min ? provided[k] : base[k];
        if (wcag2DecContrast(fgCand, provided.canvas) < min) {
          canvasOk = false;
          break;
        }
      }
      if (canvasOk) resolved.canvas = provided.canvas;
    }

    for (const [k, min] of [
      ["ink", 4.5],
      ["ink-muted", 4.5],
      ["ink-subtle", 3.0],
      ["error", 4.5],
      ["success", 4.5],
      ["focus-ring", 3.0],
    ]) {
      if (provided[k] && wcag2DecContrast(provided[k], resolved.canvas) >= min) {
        resolved[k] = provided[k];
      }
    }

    const pCand = provided.primary && wcag2DecContrast(provided.primary, resolved.canvas) >= 4.5 ? provided.primary : base.primary;
    const opCand = provided["on-primary"] && wcag2DecContrast(provided["on-primary"], pCand) >= 4.5
      ? provided["on-primary"]
      : wcag2DecContrast(base["on-primary"], pCand) >= 4.5
      ? base["on-primary"]
      : null;
    if (opCand !== null) {
      resolved.primary = pCand;
      resolved["on-primary"] = opCand;
    } else if (provided["on-primary"] && wcag2DecContrast(provided["on-primary"], base.primary) >= 4.5) {
      resolved["on-primary"] = provided["on-primary"];
    }

    if (provided.surface) {
      const s = provided.surface;
      if (
        wcag2DecContrast(resolved.ink, s) >= 4.5 &&
        wcag2DecContrast(resolved["ink-muted"], s) >= 4.5 &&
        wcag2DecContrast(resolved["ink-subtle"], s) >= 3.0
      ) {
        resolved.surface = s;
      }
    }
    for (const [k, min] of [
      ["ink", 4.5],
      ["ink-muted", 4.5],
      ["ink-subtle", 3.0],
    ]) {
      if (wcag2DecContrast(resolved[k], resolved.surface) < min) {
        resolved[k] = base[k];
      }
    }

    for (const [k, val] of Object.entries(provided)) {
      if (
        k === "canvas" ||
        k === "surface" ||
        k === "ink" ||
        k === "ink-muted" ||
        k === "ink-subtle" ||
        k === "primary" ||
        k === "on-primary" ||
        k === "error" ||
        k === "success" ||
        k === "focus-ring"
      ) {
        continue;
      }
      resolved[k] = val;
    }

    if (!hasMergedPaletteContrastIssues(resolved)) {
      return formatOut(resolved, base);
    }
  }
  return {};
}

function buildPluginTokensCss({ parsedDesignMd, displayName, extractedCssVars = [] }) {
  const lightEntries = [];
  const darkEntries = [];
  const seenNames = new Set();

  const pushVar = (bucket, cssName, val) => {
    const safeVal = sanitizeInlineText(val);
    if (!safeVal || /[;{}/*<>\\]/.test(safeVal)) return;
    if (bucket === lightEntries) {
      if (seenNames.has(cssName)) return;
      seenNames.add(cssName);
    }
    bucket.push(`  ${cssName}: ${safeVal};`);
  };

  if (parsedDesignMd?.colors && typeof parsedDesignMd.colors === "object") {
    for (const [k, v] of Object.entries(parsedDesignMd.colors)) {
      if (k === "dark" || k === "light") continue;
      if (typeof v === "string") {
        pushVar(lightEntries, `--color-${k.replace(/[^a-zA-Z0-9_-]/g, "-")}`, v);
      }
    }
    if (parsedDesignMd.colors.dark && typeof parsedDesignMd.colors.dark === "object") {
      for (const [k, v] of Object.entries(parsedDesignMd.colors.dark)) {
        if (typeof v === "string") {
          pushVar(darkEntries, `--color-${k.replace(/[^a-zA-Z0-9_-]/g, "-")}`, v);
        }
      }
    }
  }

  if (parsedDesignMd?.spacing && typeof parsedDesignMd.spacing === "object") {
    for (const [k, v] of Object.entries(parsedDesignMd.spacing)) {
      if (typeof v === "string" || typeof v === "number") {
        pushVar(lightEntries, `--space-${k.replace(/[^a-zA-Z0-9_-]/g, "-")}`, String(v));
      }
    }
  }

  if (parsedDesignMd?.rounded && typeof parsedDesignMd.rounded === "object") {
    for (const [k, v] of Object.entries(parsedDesignMd.rounded)) {
      if (typeof v === "string" || typeof v === "number") {
        pushVar(lightEntries, `--radius-${k.replace(/[^a-zA-Z0-9_-]/g, "-")}`, String(v));
      }
    }
  }

  if (parsedDesignMd?.typography && typeof parsedDesignMd.typography === "object") {
    for (const [k, v] of Object.entries(parsedDesignMd.typography)) {
      if (typeof v === "string" || typeof v === "number") {
        const cleanK = k.replace(/[^a-zA-Z0-9_-]/g, "-");
        const varName = cleanK.startsWith("font-") || cleanK.startsWith("scale-") || cleanK.startsWith("line-") || cleanK.startsWith("weight-")
          ? `--${cleanK}`
          : `--type-${cleanK}`;
        pushVar(lightEntries, varName, String(v));
      }
    }
  }

  const repoExtraEntries = [];
  for (const item of extractedCssVars) {
    if (typeof item?.name !== "string" || !/^--[a-zA-Z0-9_-]+$/.test(item.name)) continue;
    const safeExtraVal = sanitizeInlineText(item.value);
    if (!safeExtraVal || escCtl(safeExtraVal) !== safeExtraVal || /[;{}<>\\]|\*\/|\/\*/.test(safeExtraVal)) continue;
    if (!seenNames.has(item.name)) {
      seenNames.add(item.name);
      repoExtraEntries.push(`  ${item.name}: ${safeExtraVal};`);
    }
  }

  const rawCommentDisplay = sanitizeInlineText(displayName).slice(0, 200);
  const cmtChars = [];
  for (const ch of rawCommentDisplay) {
    cmtChars.push(ch);
    while (
      cmtChars.length >= 2 &&
      ((cmtChars[cmtChars.length - 2] === "/" && cmtChars[cmtChars.length - 1] === "*") ||
        (cmtChars[cmtChars.length - 2] === "*" && cmtChars[cmtChars.length - 1] === "/"))
    ) {
      cmtChars.pop();
      cmtChars.pop();
    }
  }
  const safeCommentDisplay = cmtChars.join("");
  const sections = [
    `/* Generated by DSAF v${GENERATOR_VERSION} — Semantic Design Tokens for ${safeCommentDisplay} */`,
    `:root {`,
    ...lightEntries,
    ...(repoExtraEntries.length > 0 ? ["", "  /* Repository Extracted Tokens */", ...repoExtraEntries] : []),
    `}`,
  ];

  if (darkEntries.length > 0) {
    sections.push(
      "",
      `[data-theme="dark"] {`,
      ...darkEntries,
      `}`,
      "",
      `@media (prefers-color-scheme: dark) {`,
      `  :root:not([data-theme="light"]) {`,
      ...darkEntries.map((line) => `  ${line}`),
      `  }`,
      `}`
    );
  }

  return sections.join("\n") + "\n";
}

function buildPluginSkillMd({ skillName, displayName, stack, mode, surfaceMode, componentNames = [], cssPrefixes = [] }) {
  const safeDisplay = sanitizeInlineText(displayName);
  const safeMdDisplay = escMdInlineText(displayName);
  const compList = componentNames.slice(0, 15).map((n) => safeCodeToken(n)).filter(Boolean);
  const prefixList = cssPrefixes.slice(0, 10).map((p) => safeCodeToken(p)).filter(Boolean);
  const compLine = compList.length > 0
    ? `- **Discovered Components:** ${compList.map((n) => `\`${n}\``).join(", ")}`
    : "- **Signature Primitives:** `button-primary`, `text-input`, `card`";
  const prefixLine = prefixList.length > 0
    ? `- **Token Prefixes:** ${prefixList.map((p) => `\`${p}\``).join(", ")}`
    : "- **Token Prefixes:** `--color-`, `--space-`, `--radius-`";

  const skillDescription = JSON.stringify(
    `${safeDisplay.replace(/</g, "&lt;").replace(/>/g, "&gt;")} design system contract (DSAF v${GENERATOR_VERSION}): semantic CSS tokens, contrast-verified DESIGN.md invariants, interactive states, accessibility rules, and zero-dep discipline check.`
  );
  return `---
name: ${skillName}
description: ${skillDescription}
---

# ${safeMdDisplay} — Design System Agent Skill

Standalone design system guide compiled by DSAF v${GENERATOR_VERSION} (Mode \`${mode}\`, Surface Mode \`${surfaceMode}\`, Stack \`${stack}\`).

## Reference Assets

1. **[references/DESIGN.md](./references/DESIGN.md)** — Canonical contrast-verified token table, Light/Dark parity, interactive state contract (\`-hover\`, \`-focus\`, \`-pressed\`, \`-disabled\`), \`prefers-reduced-motion\`, RTL logical properties, \`:focus-visible\` ring rules, and component specs.
2. **[references/tokens.css](./references/tokens.css)** — Semantic CSS custom properties (\`--color-*\`, \`--space-*\`, \`--radius-*\`, typography tokens) synchronized 1:1 with \`DESIGN.md\`.
3. **\`scripts/check-design-discipline.mjs\`** — Zero-dependency discipline gate checking CSS/inline hex literals, \`!important\` overrides, and Tailwind arbitrary brackets.

## Design Discipline Invariants

${compLine}
${prefixLine}
- **Zero Hardcoded Drift:** Bind UI surfaces, ink, borders, spacing, and radii to semantic CSS variables in \`references/tokens.css\` (\`var(--color-*)\`, \`var(--space-*)\`, \`var(--radius-*)\`); never introduce ad-hoc hex/rgb literals or arbitrary Tailwind brackets in feature code.
- **Floor Guards (No Inline Waivers):** Ban \`transition: all\`, layout-geometry transitions (\`width\`, \`height\`, \`top\`, \`left\`), \`100vw\` overflow, naked \`outline: none\`, unmuted \`<video autoplay>\`, hidden \`.reveal\` (\`opacity: 0\`) at rest, and hover effects on disabled controls.
- **Verify Before Finishing:** Run \`node scripts/check-design-discipline.mjs .\` from the plugin root (or pass your target repository path) to confirm \`DSAF_DISCIPLINE_GATE_PASSED\`.
`;
}

function compileDsPlugin({ targetDir = ".", outDir = null, stack = null, mode = null, pluginName = null, designMdOptions = null }) {
  const absTarget = resolve(targetDir || ".");
  let manifest = null;
  let targetPkg = null;
  let targetDesignMd = null;
  let extractedCssVars = [];

  if (existsSync(absTarget) && statSync(absTarget).isDirectory()) {
    try {
      manifest = buildDsManifest(absTarget);
    } catch {
      manifest = null;
    }
    const pkgRaw = safeReadRepoFile(absTarget, "package.json", 128_000);
    if (pkgRaw) {
      try {
        targetPkg = JSON.parse(pkgRaw.replace(/^\uFEFF/, ""));
      } catch {}
    }
    if (manifest?.designMd?.present && manifest.designMd.file) {
      const dmRaw = safeReadRepoFile(absTarget, manifest.designMd.file, 512_000);
      if (dmRaw) {
        try {
          targetDesignMd = parseDesignMd(dmRaw);
        } catch {}
      }
    }
    if (manifest?.tokens) {
      const cssCands = [
        ...(manifest.tokens.cssTokenFiles || []),
        ...(manifest.tokens.files || []).filter((f) => /\.(css|scss)$/i.test(f)),
      ];
      extractedCssVars = extractRepoCssVars(absTarget, cssCands);
    }
  } else if (targetDir !== "." && targetDir !== undefined && targetDir !== null) {
    throw new Error(`Target repository directory does not exist: ${absTarget}`);
  }

  const inferredFrameworks = manifest?.topology?.frameworks || [];
  const inferredStack =
    inferredFrameworks.some((f) => String(f).toLowerCase().includes("tailwind")) || manifest?.topology?.hasTailwindTheme
      ? "tailwind"
      : inferredFrameworks.some((f) => f === "react" || f === "next")
      ? "react"
      : "css";
  const effStack = assertGuardrailStack(stack ?? inferredStack);
  const effMode = assertGuardrailMode(mode ?? manifest?.topology?.mode ?? "C");
  const effSurface = manifest?.topology?.surfaceMode || "operate";

  const rawNameSource =
    (typeof pluginName === "string" && pluginName.trim()) ||
    targetDesignMd?.name ||
    (typeof targetPkg?.name === "string" ? targetPkg.name : null) ||
    basename(absTarget) ||
    "DSAF Design System";
  const displayName = sanitizeInlineText(rawNameSource) || "DSAF Design System";
  const slug = sanitizePluginSlug(typeof pluginName === "string" && pluginName.trim() ? pluginName : rawNameSource);
  const pluginPkgName = typeof pluginName === "string" && pluginName.trim() ? slug : `${slug}-ds-plugin`;
  const skillName = `${slug}-design`;

  const rawOutDir = outDir || join(absTarget, ".dsaf-plugin");
  const roots = guardRootsFor(absTarget);
  const absOut = assertWritableOutputDir(rawOutDir, "--out", { rootDirs: roots, allowEqualRoot: true });

  // Prepare contrast-verified DESIGN.md options
  const safeTargetLight = selectContrastSafePalette(targetDesignMd?.colors, false);
  const safeTargetDark = selectContrastSafePalette(targetDesignMd?.colors?.dark, true);
  const mergedDesignOpts = {
    name: displayName,
    version: GENERATOR_VERSION,
    stack: effStack,
    mode: effMode,
    ...(Object.keys(safeTargetLight).length > 0 ? { colors: safeTargetLight } : {}),
    ...(Object.keys(safeTargetDark).length > 0 ? { darkColors: safeTargetDark } : {}),
    ...(targetDesignMd?.typography && Object.keys(targetDesignMd.typography).length > 0
      ? { typography: targetDesignMd.typography }
      : {}),
    ...(targetDesignMd?.spacing && Object.keys(targetDesignMd.spacing).length > 0
      ? { spacing: targetDesignMd.spacing }
      : {}),
    ...(targetDesignMd?.rounded && Object.keys(targetDesignMd.rounded).length > 0
      ? { rounded: targetDesignMd.rounded }
      : {}),
    ...(designMdOptions && typeof designMdOptions === "object" ? designMdOptions : {}),
  };

  const designMdContent = generateContrastVerifiedDesignMd(mergedDesignOpts);
  const parsedGeneratedDm = parseDesignMd(designMdContent);
  const tokensCssContent = buildPluginTokensCss({
    parsedDesignMd: parsedGeneratedDm,
    displayName,
    extractedCssVars,
  });
  const skillMdContent = buildPluginSkillMd({
    skillName,
    displayName,
    stack: effStack,
    mode: effMode,
    surfaceMode: effSurface,
    componentNames: manifest?.components?.names || [],
    cssPrefixes: manifest?.tokens?.cssPrefixes || ["--color-", "--space-", "--radius-"],
  });
  const pluginJsonObj = {
    name: pluginPkgName,
    version: GENERATOR_VERSION,
    description: `Standalone design system agent plugin for ${displayName} (DSAF v${GENERATOR_VERSION}, Mode ${effMode}, Stack ${effStack}).`,
    skills: [`skills/${skillName}`],
    scripts: ["scripts/check-design-discipline.mjs"],
  };

  const files = [
    { name: "plugin.json", content: JSON.stringify(pluginJsonObj, null, 2) + "\n" },
    { name: `skills/${skillName}/SKILL.md`, content: skillMdContent },
    { name: `skills/${skillName}/references/DESIGN.md`, content: designMdContent },
    { name: `skills/${skillName}/references/tokens.css`, content: tokensCssContent },
    { name: "scripts/check-design-discipline.mjs", content: buildDisciplineChecker(effStack) },
  ];

  // Ensure intermediate dirs and output files stay strictly within absOut (and target root if inside it) and are never symlinks
  for (const subDir of ["skills", `skills/${skillName}`, `skills/${skillName}/references`, "scripts"]) {
    assertWritableOutputDir(join(absOut, subDir), subDir, { rootDirs: [absOut, ...roots] });
  }
  for (const f of files) {
    const dest = join(absOut, f.name);
    assertWritableOutputFile(dest, f.name, { rootDirs: [absOut, ...roots] });
    assertNoHardlinkTarget(dest);
  }
  mkdirSync(join(absOut, `skills/${skillName}/references`), { recursive: true });
  mkdirSync(join(absOut, "scripts"), { recursive: true });
  for (const f of files) {
    const dest = join(absOut, f.name);
    assertPathWithinRoot(absOut, dest, f.name, { allowEqual: false });
    writeValidatedOutputFile(dest, f.content, { label: f.name, rootDirs: [absOut, ...roots] });
  }
  return files.map((f) => join(absOut, f.name));
}

export function compileLlmsTxt(opts = {}) {
  const targetDir = resolve(opts.targetDir || ".");
  const manifest = buildDsManifest(targetDir);
  const name = safeCodeToken(manifest.designMd?.name || manifest.topology?.designSystemPackages?.[0] || basename(targetDir) || "Design System") || "Design System";
  const safeMdName = escMdInlineText(name);
  const frameworksList = (manifest.topology?.frameworks || []).map((f) => escMdInlineText(f)).filter(Boolean);
  const tokenFilesList = (manifest.tokens?.files || []).slice(0, 10).map((f) => escMdInlineText(f)).filter(Boolean);
  const prefixList = (manifest.tokens?.cssPrefixes || []).slice(0, 10).map((p) => escMdInlineText(p)).filter(Boolean);
  const compNamesList = (manifest.components?.names || []).slice(0, 30).map((c) => escMdInlineText(c)).filter(Boolean);
  const lines = [
    `# ${safeMdName}`,
    "",
    `> Generated by DSAF v${GENERATOR_VERSION} — Agent Index for Design Tokens, Components & Guardrails`,
    "",
    "## Architecture & Topology",
    `- Mode: ${manifest.topology?.mode || "C"} (${escMdInlineText(manifest.topology?.label || "Design System")})`,
    `- Surface Mode: ${escMdInlineText(manifest.topology?.surfaceMode || "persuade")}`,
    `- Frameworks: ${frameworksList.join(", ") || "none detected"}`,
    "",
    "## Tokens & DESIGN.md",
    `- Token files (${manifest.tokens?.count || 0}): ${tokenFilesList.join(", ") || "none"}`,
    `- CSS custom property prefixes: ${prefixList.join(", ") || "none"}`,
    manifest.designMd?.present
      ? `- DESIGN.md: ${escMdInlineText(manifest.designMd.file)} (${manifest.designMd.colors?.count || 0} color tokens, darkParity=${Boolean(manifest.designMd.colors?.hasDarkParity)})`
      : "- DESIGN.md: not yet generated (run `dsaf guardrails --design-md`)",
    "",
    "## Components",
    `- Discovered components (${manifest.components?.count || 0}): ${compNamesList.join(", ") || "none"}`,
    "",
    "## Verification & Live-Inspect Commands",
    "- `dsaf rules --for <changed-files> --format dense` — route applicable Floor/Reflex/Finish rules before editing",
    "- `dsaf hook check <file> --tier all --format dense` — pre/post-edit Floor/Reflex + motion-token check",
    "- `dsaf inspect <url> --selector <sel>` — live DOM box, WCAG contrast, CSS variables & ARIA state",
    "",
  ];
  const content = lines.join("\n");
  if (opts.outFile || opts.write) {
    const outPath = opts.outFile ? resolve(opts.outFile) : join(targetDir, "llms.txt");
    const roots = guardRootsFor(targetDir);
    const writeOpts = opts.outFile ? { label: "--out", rootDirs: roots } : { label: "llms.txt", rootDir: targetDir, rootDirs: roots };
    const written = writeValidatedOutputFile(outPath, content, writeOpts);
    return { path: written, content };
  }
  return { path: null, content };
}

export function compileLlmsFullTxt(opts = {}) {
  const targetDir = resolve(opts.targetDir || ".");
  const manifest = buildDsManifest(targetDir);
  const name = safeCodeToken(manifest.designMd?.name || manifest.topology?.designSystemPackages?.[0] || basename(targetDir) || "Design System") || "Design System";
  const safeMdName = escMdInlineText(name);
  const allComponents = (manifest.components?.names || []).map((c) => escMdInlineText(c)).filter(Boolean);
  let inlineDesignMd = "";
  if (manifest.designMd?.present && manifest.designMd.file) {
    try {
      const dmAbs = resolve(targetDir, manifest.designMd.file);
      const dmLst = lstatSync(dmAbs);
      if (!dmLst.isSymbolicLink() && dmLst.isFile()) {
        const realRoot = (realpathSync.native || realpathSync)(targetDir);
        const realDm = (realpathSync.native || realpathSync)(dmAbs);
        const ci = process.platform === "darwin" || process.platform === "win32";
        const relDm = relative(ci ? realRoot.toLowerCase() : realRoot, ci ? realDm.toLowerCase() : realDm);
        if (relDm && relDm !== ".." && !relDm.startsWith(`..${sep}`) && !isAbsolute(relDm)) {
          const dmFd = openSync(realDm, "r");
          try {
            const cap = Math.min(fstatSync(dmFd).size, 98_304);
            const buf = Buffer.allocUnsafe(cap);
            let off = 0;
            while (off < cap) {
              const n = readSync(dmFd, buf, off, cap - off, off);
              if (n <= 0) break;
              off += n;
            }
            const dmDecoded = decodeSourceBytes(buf.subarray(0, off));
            if (dmDecoded !== null) {
              inlineDesignMd = escCtlKeepNewlines(
                dmDecoded.replace(/^\uFEFF/, "").replace(/\uFFFD+$/, "").replace(/\r\n?/g, "\n").slice(0, 24_000).trim()
              );
            }
          } finally {
            closeSync(dmFd);
          }
        }
      }
    } catch {}
  }

  const byTier = { floor: [], reflex: [], finish: [] };
  for (const r of Object.values(RULE_CATALOG)) {
    const t = String(r.tier || "reflex").toLowerCase();
    if (byTier[t]) byTier[t].push(r);
  }

  const frameworksList = (manifest.topology?.frameworks || []).map((f) => escMdInlineText(f)).filter(Boolean);
  const dsPackagesList = (manifest.topology?.designSystemPackages || []).map((p) => escMdInlineText(p)).filter(Boolean);
  const tokenFilesList = (manifest.tokens?.files || []).slice(0, 30).map((f) => escMdInlineText(f)).filter(Boolean);
  const prefixList = (manifest.tokens?.cssPrefixes || []).slice(0, 20).map((p) => escMdInlineText(p)).filter(Boolean);

  const lines = [
    `# ${safeMdName} — Full Design System & Agent Reference (llms-full.txt)`,
    "",
    `> Generated by DSAF v${GENERATOR_VERSION} — Complete Architecture, DESIGN.md, Component Inventory & Rule Catalog`,
    "",
    "## 1. Architecture & Topology",
    `- Mode: ${manifest.topology?.mode || "C"} (${escMdInlineText(manifest.topology?.label || "Design System")})`,
    `- Surface Mode: ${escMdInlineText(manifest.topology?.surfaceMode || "persuade")}`,
    `- Maturity: ${escMdInlineText(manifest.topology?.estimatedMaturity || "unknown")}`,
    `- Frameworks: ${frameworksList.join(", ") || "none detected"}`,
    `- DS Packages: ${dsPackagesList.join(", ") || "none detected"}`,
    "",
    "## 2. Tokens & Design Contract",
    `- Token files (${manifest.tokens?.count || 0}): ${tokenFilesList.join(", ") || "none"}`,
    `- CSS custom property prefixes: ${prefixList.join(", ") || "none"}`,
    "",
    inlineDesignMd
      ? `### Embedded DESIGN.md (${escMdInlineText(manifest.designMd.file)})\n\n${inlineDesignMd}\n`
      : "- DESIGN.md: not yet generated (run `dsaf guardrails --design-md`)",
    "## 3. Components",
    `- Total discovered: ${manifest.components?.count || 0}`,
    ...(allComponents.length > 0 ? allComponents.slice(0, 200).map((c) => `- ${c}`) : ["- (none discovered)"]),
    "",
    `## 4. Active Rule Catalog (${Object.keys(RULE_CATALOG).length} Rules)`,
    "",
    `### Floor (${byTier.floor.length} Blocking Rules)`,
    ...byTier.floor.map((r) => `- \`${r.id}\`: ${r.shortDescription}`),
    "",
    `### Reflex (${byTier.reflex.length} Hygiene & Drift Rules)`,
    ...byTier.reflex.map((r) => `- \`${r.id}\`: ${r.shortDescription}`),
    "",
    `### Finish (${byTier.finish.length} Polish & Parity Rules)`,
    ...byTier.finish.map((r) => `- \`${r.id}\`: ${r.shortDescription}`),
    "",
    "## 5. Verification, Patch-Preview Inspect & MCP Commands",
    "- `dsaf rules --for <changed-files> --format dense` — route applicable Floor/Reflex/Finish rules before editing",
    "- `dsaf hook check <file> --tier all --format dense` — pre/post-edit Floor/Reflex + Shadow `::part()` + motion-token check",
    "- `dsaf inspect <url> --selector <sel> --patch \"color: #0f172a\"` — live DOM contrast/box inspect & non-destructive patch preview",
    "- `dsaf inspect --cdp 9222 [--target <match>] --interactive` — click-to-inspect + live CSS-patch HUD overlay on an open browser tab",
    "- `dsaf check <target> --url <url> --reflow-400 --annotate-failures --html report.html --inline-screenshots` — full 3-tier audit with WCAG 1.4.10 reflow & standalone inline failure gallery",
    "",
  ];
  const content = lines.join("\n");
  if (opts.outFile || opts.write) {
    const outPath = opts.outFile ? resolve(opts.outFile) : join(targetDir, "llms-full.txt");
    const roots = guardRootsFor(targetDir);
    const writeOpts = opts.outFile ? { label: "--out", rootDirs: roots } : { label: "llms-full.txt", rootDir: targetDir, rootDirs: roots };
    const written = writeValidatedOutputFile(outPath, content, writeOpts);
    return { path: written, content };
  }
  return { path: null, content };
}

function assertNoHardlinkTarget(dest) {
  let lst;
  try {
    lst = lstatSync(dest);
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }
  if (lst.nlink > 1) {
    throw new Error(`Refusing to overwrite hardlinked file: ${dest}`);
  }
}

export function generateGuardrails(arg1 = {}, arg2 = {}) {
  const isStringFirst = typeof arg1 === "string";
  const opts = isStringFirst ? { ...(arg2 && typeof arg2 === "object" ? arg2 : {}), targetDir: arg1 } : (arg1 || {});
  const {
    outDir = null,
    targetDir = ".",
    stack = null,
    mode = null,
    emitDesignMd = false,
    designMd = false,
    designMdOptions = null,
    plugin = false,
    pluginName = null,
    llmsTxt = false,
    llmsFull = false,
  } = opts;

  if (plugin && (llmsTxt || llmsFull)) {
    throw new Error("--plugin cannot be combined with --llms-txt or --llms-full.");
  }

  if (llmsTxt || llmsFull) {
    const absTarget = resolve(targetDir || ".");
    const roots = guardRootsFor(absTarget);
    const plans = [];
    if (llmsTxt) {
      const txtOut = opts.outFile
        ? opts.outFile
        : outDir
        ? join(resolve(outDir), "llms.txt")
        : null;
      const dest = txtOut ? resolve(txtOut) : join(absTarget, "llms.txt");
      const writeOpts = txtOut ? { label: "--out", rootDirs: roots } : { label: "llms.txt", rootDir: absTarget, rootDirs: roots };
      const { content } = compileLlmsTxt({ targetDir: targetDir || ".", write: false });
      plans.push({ dest, content, label: writeOpts.label, writeOpts });
    }
    if (llmsFull) {
      const fullOut =
        opts.outFullFile ||
        (opts.outFile && !llmsTxt
          ? opts.outFile
          : opts.outFile && llmsTxt
          ? join(dirname(resolve(opts.outFile)), "llms-full.txt")
          : outDir
          ? join(resolve(outDir), "llms-full.txt")
          : null);
      const dest = fullOut ? resolve(fullOut) : join(absTarget, "llms-full.txt");
      const writeOpts = fullOut ? { label: "--out", rootDirs: roots } : { label: "llms-full.txt", rootDir: absTarget, rootDirs: roots };
      const { content } = compileLlmsFullTxt({ targetDir: targetDir || ".", write: false });
      plans.push({ dest, content, label: writeOpts.label, writeOpts });
    }
    const normOutDest = (p) => {
      const resolved = resolve(p);
      const tail = [];
      let cur = resolved;
      let canon = resolved;
      while (true) {
        try {
          const real = (realpathSync.native || realpathSync)(cur);
          canon = tail.length ? join(real, ...tail.reverse()) : real;
          break;
        } catch {
          const parent = dirname(cur);
          if (parent === cur) break;
          tail.push(basename(cur));
          cur = parent;
        }
      }
      return process.platform === "darwin" || process.platform === "win32" ? canon.toLowerCase() : canon;
    };
    if (plans.length === 2 && normOutDest(plans[0].dest) === normOutDest(plans[1].dest)) {
      throw new Error(`Output paths for --llms-txt and --llms-full collide: ${plans[0].dest}`);
    }
    for (const p of plans) {
      assertWritableOutputFile(p.dest, p.label, p.writeOpts);
      assertNoHardlinkTarget(p.dest);
    }
    const outFiles = [];
    for (const p of plans) {
      outFiles.push(writeValidatedOutputFile(p.dest, p.content, p.writeOpts));
    }
    return outFiles;
  }

  if (plugin) {
    return compileDsPlugin({
      targetDir: targetDir || ".",
      outDir,
      stack,
      mode,
      pluginName,
      designMdOptions,
    });
  }

  const effStack = assertGuardrailStack(stack ?? "tailwind");
  const effMode = assertGuardrailMode(mode ?? "C");
  const absTarget = resolve(targetDir || ".");
  const roots = guardRootsFor(absTarget);
  const absOut = assertWritableOutputDir(outDir, "--out", { rootDirs: roots, allowEqualRoot: true });
  const relDir = guardrailsRelDir(absTarget, resolve(absOut));
  const files = [
    { name: "check-design-discipline.mjs", content: buildDisciplineChecker(effStack) },
    { name: "dsaf-regression-gate.yml", content: buildWorkflowYml(effMode, relDir) },
    { name: "AGENTS-dsaf-rules.md", content: buildAgentsRules(effStack, effMode, relDir) },
  ];
  if (emitDesignMd || designMd) {
    files.push({
      name: "DESIGN.md",
      content: generateContrastVerifiedDesignMd({
        stack: effStack,
        mode: effMode,
        ...(designMdOptions && typeof designMdOptions === "object" ? designMdOptions : {}),
      }),
    });
  }
  const writeOpts = { rootDirs: [absOut, ...roots] };
  for (const f of files) {
    const dest = join(absOut, f.name);
    assertWritableOutputFile(dest, f.name, writeOpts);
    assertNoHardlinkTarget(dest);
  }
  for (const f of files) {
    writeValidatedOutputFile(join(absOut, f.name), f.content, { label: f.name, ...writeOpts });
  }
  return files.map((f) => join(absOut, f.name));
}

function runGate(checker, dir, extraEnv = {}) {
  try {
    const stdout = execFileSync(process.execPath, [checker, dir], {
      encoding: "utf8",
      stdio: "pipe",
      env: { ...process.env, ...extraEnv },
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout ? String(err.stdout) : "",
      stderr: err.stderr ? String(err.stderr) : "",
    };
  }
}

// The self-test suite lives in generate-guardrails-selftest.mjs and is loaded only for --self-test, so normal guardrails runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./generate-guardrails-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("generate-guardrails-selftest.mjs")) throw err;
    console.error("ERROR: dsaf guardrails --self-test needs generate-guardrails-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    GUARDRAILS_MODULE_URL: import.meta.url,
    compileLlmsTxt,
    generateGuardrails,
    GENERATOR_VERSION,
    runGate,
    WEAK_WAIVER_REASON_SRC,
  });
}

function assertNonFlagStr(val, flagName) {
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
        out: { type: "string" },
        target: { type: "string" },
        stack: { type: "string" },
        mode: { type: "string" },
        "design-md": { type: "boolean", default: false },
        plugin: { type: "boolean", default: false },
        "plugin-name": { type: "string" },
        "llms-txt": { type: "boolean", default: false },
        "llms-full": { type: "boolean", default: false },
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
    console.log(cliUsage(
      "Usage: node skill/scripts/generate-guardrails.mjs [target] [--out <dir>] [--stack css|tailwind|react] [--mode S|C|P] [--design-md] [--llms-txt] [--llms-full] [--plugin [--plugin-name <slug>]] [--json] [--self-test] [--help]"
    ));
    process.exit(0);
  }
  if (values["self-test"]) {
    // A failing assertion is rethrown outside the promise chain so it surfaces as an uncaught exception, as before.
    runSelfTest().then((code) => process.exit(code), (err) => process.nextTick(() => { throw err; }));
    return;
  }

  let targetDir = ".";
  let cleanStack = null;
  let cleanMode = null;
  let outDir = null;
  let pluginName = null;
  const anyLlms = Boolean(values["llms-txt"] || values["llms-full"]);
  try {
    if (values.plugin && anyLlms) {
      throw new Error("--plugin cannot be combined with --llms-txt or --llms-full.");
    }
    // Flags the selected output would ignore are refused rather than dropped without a word.
    if (anyLlms) {
      const ignored = ["stack", "mode", "design-md", "plugin-name"].filter((k) => (k === "design-md" ? values[k] : values[k] !== undefined));
      if (ignored.length > 0) {
        throw new Error(`${ignored.map((k) => `--${k}`).join(", ")} cannot be combined with --llms-txt or --llms-full.`);
      }
    }
    if (values.plugin && values["design-md"]) {
      throw new Error("--design-md cannot be combined with --plugin (the plugin always includes references/DESIGN.md).");
    }
    if (!values.plugin && values["plugin-name"] !== undefined) {
      throw new Error("--plugin-name requires --plugin.");
    }
    if (positionals.length > 1) {
      throw new Error(`Unexpected extra positional argument '${positionals[1]}'.`);
    }
    if (positionals.length === 1 && values.target !== undefined) {
      throw new Error("Pass target either as a positional argument or via --target, not both.");
    }
    if (values.target !== undefined) {
      targetDir = assertNonFlagStr(values.target, "--target");
    } else if (positionals.length === 1) {
      targetDir = assertNonFlagStr(positionals[0], "<target>");
    }
    if (targetDir) {
      const absTargetArg = resolve(targetDir);
      if (!existsSync(absTargetArg)) {
        throw new Error(`Target not found: ${absTargetArg}`);
      }
      if (!statSync(absTargetArg).isDirectory()) {
        throw new Error(`Target is not a directory: ${absTargetArg}`);
      }
    }

    if (values.out !== undefined) {
      outDir = assertNonFlagStr(values.out, "--out");
    } else if (!values.plugin && !anyLlms) {
      throw new Error("Non-empty --out <dir> is required unless --plugin, --llms-txt, --llms-full, or --self-test is passed.");
    }

    if (values.stack !== undefined) {
      cleanStack = assertNonFlagStr(values.stack, "--stack").toLowerCase();
      if (!["css", "tailwind", "react"].includes(cleanStack)) {
        throw new Error(`Invalid --stack '${values.stack}'. Expected css|tailwind|react.`);
      }
    } else if (!values.plugin && !anyLlms) {
      cleanStack = "tailwind";
    }

    if (values.mode !== undefined) {
      cleanMode = assertNonFlagStr(values.mode, "--mode").toUpperCase();
      if (!["S", "C", "P"].includes(cleanMode)) {
        throw new Error(`Invalid --mode '${values.mode}'. Expected S|C|P.`);
      }
    } else if (!values.plugin && !anyLlms) {
      cleanMode = "C";
    }

    if (values["plugin-name"] !== undefined) {
      pluginName = assertNonFlagStr(values["plugin-name"], "--plugin-name");
    }
  } catch (err) {
    console.error(`Error: ${safeErr(err)}`);
    process.exit(2);
  }

  let written;
  try {
    written = generateGuardrails({
      targetDir,
      outDir: anyLlms ? undefined : outDir,
      outFile: anyLlms ? outDir : undefined,
      stack: cleanStack,
      mode: cleanMode,
      emitDesignMd: Boolean(values["design-md"]),
      plugin: Boolean(values.plugin),
      pluginName,
      llmsTxt: Boolean(values["llms-txt"]),
      llmsFull: Boolean(values["llms-full"]),
    });
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }
  const kind = anyLlms ? "llms" : values.plugin ? "plugin" : "guardrails";
  if (values.json) {
    console.log(JSON.stringify({ schema: "dsaf-guardrails/1", kind, files: written }, null, 2));
    return;
  }
  console.log(`DSAF ${anyLlms ? "llms index" : values.plugin ? "plugin" : "guardrails"} generated (${written.length} files):`);
  for (const w of written) console.log(`  - ${escCtl(w)}`);
}

if (isDirectCliEntry(import.meta.url)) main();
