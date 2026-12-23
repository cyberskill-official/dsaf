/**
 * Which findings does an edit add? The pre-edit gate of dsaf-hook.mjs holds only those against it, so every new finding needs an
 * answer to one question: which old finding does it continue? Each old finding continues once.
 *
 * A finding belongs to a unit of its file: an opening tag with what it starts with, a declaration with the blocks around it, a piece
 * of script, a comment. The rules, in this order:
 *   1. Unchanged: a unit that kept its text continues the one in the same order of the file.
 *   2. Fixed: a bad unit is fixed when a clean one in its place keeps all of it but the defect, and no bad one there keeps as much; it
 *      then excuses no other unit.
 *   3. Moved: a unit that kept its text, and a declaration also the blocks around it, continues one at any place of the edit.
 *   4. Selectors: a finding about a selector counts once for each branch of the list, and a branch continues the same branch of the
 *      same component, or one in its place that it renames: that one is gone from the edit, and the new one was not there before.
 *   5. Edited: a unit that is still bad continues a bad one in its place, unless a clean unit there keeps more of that one (it was
 *      fixed, and this one is added), or the unit itself keeps more of one that was clean (which is bad now).
 * "In its place" is between the same unchanged neighbours; elements with the same tag name, declarations in the same block. One keeps
 * more than another when it keeps all that the other one does and something else too, first of what tells elements apart (`id`,
 * `name`, `src`, `href`, a handler, the text), then of the rest. When neither keeps more, the edit is taken for the harmless one.
 *
 * A finding about two places of a file ("first declared at line 4") can also go from the one to the other when only their order
 * changed, and any finding when the edit changes nothing but the order. Past the time budget only the number of findings with the
 * same rule and message is compared.
 *
 * ponytail: a scanner, not a parser; what it cannot tell apart is a bad element that is replaced on the spot by a different one with
 * the same rule, which counts as an edit of the old one.
 */
import { buildFindingKey, normalizeSnippet } from "../audit-diff.mjs";
import { findBalancedCssParenEnd, splitTopLevelCommas } from "./css-core.mjs";

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const TIER_RANK = { finish: 1, reflex: 2, floor: 3 };
const MAX_TAG = 4000;
const MAX_CELLS = 500_000; // of the table that pairs two lists of units
const MAX_BRANCHES = 1024; // of one selector list
const CSS_LITERAL_RE = /\b(?:styled|css|keyframes|createGlobalStyle|injectGlobal)\b/;
const TOO_LONG = new Error("the time budget is over");
const DECLARED_RE = /\b(?:const|let|var|function|class)\s+([\w$]+)/g;
// The attributes that tell an element from the next one of its kind. Not `alt` or `aria-label`: they are what fixes a finding.
const TELLING_RE = /^(?:id|name|src(?:set)?|href|to|for|htmlFor|key|value|placeholder|action|data-.*|[:@].*|on.*)$/i;

/** The end of the tag that starts at `at`, or -1 when it is none (`a < b`, `Array<string>`). */
function tagEnd(text, at) {
  if (!/[A-Za-z]/.test(text[at + 1] ?? "") || /[\w)\]]/.test(text[at - 1] ?? "")) return -1;
  let depth = 0;
  let quote = "";
  for (let i = at + 2; i < text.length && i - at < MAX_TAG; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (depth <= 0 && c === ">") return i + 1;
    else if (depth <= 0 && c === "<") {
      // `<% … %>` and `<?php … ?>` can stand in a tag.
      const close = { "%": "%>", "?": "?>" }[text[i + 1]];
      const end = close ? text.indexOf(close, i + 2) : -1;
      if (end === -1) return -1;
      i = end + 1;
    }
  }
  return -1;
}

/**
 * The units of a file, by their start: `kind` ("tag", "comment", "head" of a block, "part" of anything else), `raw` text, and `chain`:
 * the selectors around it, in script after the start of the component or the object that they belong to. `inner` is the chain of
 * what stands in the block of a head.
 */
function unitsOf(text, isSheet) {
  const units = [];
  const blocks = []; // that are open here: `head`, `isInner` (a part of the block around it) and `css` (its text is CSS)
  const add = (kind, start, end, chain = []) => units.push({ kind, start, end, raw: text.slice(start, end), chain, around: chain.join(" "), isSheet: sheet, text, findings: [] });
  const chainOf = () => {
    if (sheet) return blocks.map(({ head }) => head).filter((h) => !/^@(?:media|layer|supports|container|scope)\b/.test(h));
    let i = blocks.length - 1;
    while (i > 0 && blocks[i].isInner) i--;
    return blocks.slice(Math.max(i, 0)).map(({ head }) => head);
  };
  const isCss = () => sheet || blocks.at(-1)?.css === true;
  /** Opens a block at `at`. One without a name (`) => ({`, `})` + a template) gets that of the declaration before it. */
  const open = (raw, at, isLiteral) => {
    const up = blocks.at(-1);
    const isHole = up?.head.endsWith("$") === true;
    let head = normalizeSnippet(raw).replace(/^(?:(?:export|default|const|let|var|async|return)\s+)+/, "");
    const isInner = isLiteral ? isHole : isCss() || /[:$]$/.test(head);
    const lead = sheet ? "" : text.slice(Math.max(0, at - 300), at);
    const declared = [...lead.matchAll(DECLARED_RE)].at(-1);
    if (!sheet && !isInner && !/\w/.test(head)) head = `${declared?.[1] ?? ""} ${head}`;
    const css = isLiteral ? CSS_LITERAL_RE.test(lead.slice(declared?.index ?? 0).split("`").at(-1)) || (isHole && blocks.at(-2)?.css === true) : up?.css === true && !head.endsWith("$");
    blocks.push({ head: isLiteral ? `\`${head}` : head, isInner, css });
    if (units.at(-1)?.kind === "head" && units.at(-1).end <= at) units.at(-1).inner = chainOf();
  };
  let from = 0; // of the part that is being read
  let sheet = isSheet;
  let sheetEnd = Infinity;
  const endPart = (end, next, kind = "part") => {
    const part = text.slice(from, end);
    const start = from + part.length - part.trimStart().length;
    if (/\w/.test(part)) add(kind, start, from + part.trimEnd().length, chainOf());
    from = next;
    return part.trim();
  };
  for (let i = 0; i < text.length; i++) {
    if (i >= sheetEnd) [sheet, sheetEnd, blocks.length] = [false, Infinity, 0];
    const c = text[i];
    const close = c === "/" && text[i + 1] === "*" ? "*/" : c === "<" && text.startsWith("<!--", i) ? "-->" : c === "/" && text[i + 1] === "/" && text[i - 1] !== ":" ? "\n" : "";
    if (close) {
      const at = text.indexOf(close, i + 2);
      const end = at === -1 ? text.length : at + (close === "\n" ? 0 : close.length);
      if (/\S/.test(text.slice(from, i)) || close === "\n") endPart(i, end);
      else from = end;
      add("comment", i, end);
      i = end - 1;
    } else if (c === '"' || c === "'") {
      // Only a string of code: `don't` in the text of a page starts none.
      const string = /[\s=(:,[{]/.test(text[i - 1] ?? " ") ? /^(["'])(?:\\.|(?!\1)[^\\\n<])*\1/.exec(text.slice(i, i + MAX_TAG)) : null;
      if (string) i += string[0].length - 1;
    } else if (/[#$@]/.test(c) && text[i + 1] === "{" && isCss() && /^.\{(?:[^{}`]|\{[^{}`]*\})*\}/.test(text.slice(i, i + MAX_TAG))) {
      i += /^.\{(?:[^{}`]|\{[^{}`]*\})*\}/.exec(text.slice(i, i + MAX_TAG))[0].length - 1; // a value that is filled in
    } else if (c === "<" && !sheet) {
      const end = tagEnd(text, i);
      if (end === -1) {
        if (text[i + 1] === "/") endPart(i, i + 1);
        continue;
      }
      endPart(i, end);
      add("tag", i, end);
      for (let k = text.indexOf("<", i + 1); k !== -1 && k < end; k = text.indexOf("<", k + 1)) {
        const inner = tagEnd(text, k);
        if (inner !== -1 && inner < end) add("tag", k, inner);
      }
      if (/^<style\b/i.test(units.at(-1).raw)) {
        const at = text.slice(end).search(/<\/style/i);
        [sheet, sheetEnd, blocks.length] = [true, at === -1 ? Infinity : end + at, 0];
      }
      i = end - 1;
    } else if (c === "{") open(endPart(i, i + 1, "head"), i, false);
    else if (c === "}") {
      endPart(i, i + 1);
      blocks.pop();
    } else if (c === "`" && !sheet) {
      const isEnd = blocks.at(-1)?.head.startsWith("`");
      const head = endPart(i, i + 1, isEnd ? "part" : "head");
      if (isEnd) blocks.pop();
      else open(head, i, true);
    } else if (c === ";" || (!isCss() && (c === "\n" || c === ","))) endPart(i, i + 1);
  }
  endPart(text.length, text.length);
  return units;
}

/** The opening tag of each closing tag (a "part" such as `/button>`) that has one among these units. */
function openersOf(units) {
  const openers = new Map();
  const open = [];
  for (const unit of units) {
    const name = unit.kind === "part" ? /^\/([\w.:-]*)>/.exec(unit.raw)?.[1].toLowerCase() : undefined;
    if (unit.kind === "tag" && !unit.raw.endsWith("/>") && !VOID_TAGS.has(nameOf(unit))) open.push(unit);
    const at = name === undefined ? -1 : open.findLastIndex((u) => nameOf(u) === name);
    if (at !== -1) openers.set(unit, open.splice(at)[0]);
  }
  return openers;
}

/** What an element starts with: its text up to the next tag, and that tag. */
function contentOf(unit) {
  const { raw, text, end } = unit;
  if (raw.endsWith("/>") || VOID_TAGS.has(nameOf(unit))) return "";
  const next = text.indexOf("<", end);
  const nextEnd = next === -1 ? end + 200 : Math.max(next, tagEnd(text, next));
  return text.slice(end, Math.min(nextEnd, end + 400));
}

/** What a unit is known by at any place: its text without layout, and what an element starts with, as many buttons are only `<button>`. */
function idOf(unit) {
  if (unit.id !== undefined) return unit.id;
  const { kind, raw } = unit;
  if (kind === "comment") return (unit.id = `comment ${raw.replace(/\s+/g, " ")}`);
  if (kind !== "tag") return (unit.id = `${kind} ${unit.around} | ${normalizeSnippet(raw)}`);
  const content = contentOf(unit);
  // The same element in HTML and in JSX.
  const plain = (s) => normalizeSnippet(s).replace(/\s*\/>/g, ">").replace(/\bclassName=/g, "class=");
  return (unit.id = `tag ${plain(raw)}${plain(content)}`);
}

/** Where the element of a tag ends, or the line of any other unit. */
function elementEnd({ kind, raw, text, end }) {
  const name = kind === "tag" && !raw.endsWith("/>") ? /^<([\w.:-]*)/.exec(raw)[1] : "";
  if (name && !VOID_TAGS.has(name.toLowerCase())) {
    const tag = new RegExp(`<(/?)${name.replace(/\W/g, "\\$&")}(?![\\w.:-])`, "g");
    tag.lastIndex = end;
    for (let depth = 1, m; (m = tag.exec(text)) && m.index - end < 5 * MAX_TAG; ) if ((depth += m[1] ? -1 : 1) === 0) return tag.lastIndex;
  }
  const lineEnd = text.indexOf("\n", end);
  return lineEnd === -1 ? text.length : lineEnd;
}

const nameOf = (unit) => (unit.name ??= (unit.kind === "tag" ? /^<([\w.:-]*)/.exec(unit.raw)[1] : unit.kind === "part" ? /^[^:]*/.exec(unit.raw)[0].trim() : "").toLowerCase());

/** The words of a unit: `telling` which one it is, with a file name also without its extension, and `all` of them. */
function wordsOf(unit) {
  if (unit.words) return unit.words;
  const split = (s) => (s.match(/[^\s"'`{}()<>=,;|&?!]+/g) ?? []).filter((w) => /\w/.test(w));
  const { kind, raw } = unit;
  const said = new Set(); // that tell one from another
  const rest = new Set();
  if (kind === "tag") {
    for (const w of split(contentOf(unit).replace(/<\/[^>]*>?/g, ""))) said.add(w);
    for (const [, name, value = name] of raw.replace(/^<[\w.:-]*|\/?>$/g, "").matchAll(/([@:\w.-]+)(?:\s*=\s*("[^"]*"|'[^']*'|\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}|[^\s"'{>]+))?/g)) {
      for (const w of split(value)) (TELLING_RE.test(name) ? said : rest).add(w);
    }
    for (const w of [...said]) if (/\w\.\w+$/.test(w)) said.add(w.replace(/\.\w+$/, ""));
  } else {
    const name = kind === "part" ? (/^[^:=]*(?=[:=])/.exec(raw)?.[0] ?? "") : "";
    for (const w of split(name)) said.add(w);
    for (const w of split(raw.slice(name.length))) rest.add(w);
  }
  return (unit.words = { telling: said, all: new Set([...said, ...rest]) });
}
/** What two units have in common, and whether the first of two such answers says more than the second. */
const keptIn = (a, b) => {
  const [x, y] = [wordsOf(a), wordsOf(b)];
  return { telling: [...x.telling].filter((w) => y.telling.has(w)), all: [...x.all].filter((w) => y.all.has(w)) };
};
const hasAll = (a, b) => a.length >= b.length && b.every((w) => a.includes(w));
const keepsMore = (a, b) => hasAll(a.telling, b.telling) && (a.telling.length > b.telling.length || (a.all.length > b.all.length && hasAll(a.all, b.all)));
const shapeOf = (f) => String(f.message ?? "").replace(/`[^`]*`|"[^"]*"|'[^']*'|[\d.]+/g, "_");

/** The branches of a selector list, with those of a first `:is(…)` or `:where(…)` of each as branches of their own. */
function branchesOf(list, depth = 0) {
  return splitTopLevelCommas(list).flatMap((branch) => {
    const at = /:(?:is|where|matches)\(/i.exec(branch);
    const end = at ? findBalancedCssParenEnd(branch, at.index + at[0].length - 1) : -1;
    const inner = end === -1 || depth > 8 ? [] : splitTopLevelCommas(branch.slice(at.index + at[0].length, end));
    if (inner.length > 1) return branchesOf(inner.map((x) => branch.slice(0, at.index) + x + branch.slice(end + 1)).slice(0, MAX_BRANCHES).join(","), depth + 1);
    return [branch.replace(/\/\*[^]*?\*\//g, "").replace(/\s+/g, " ").replace(/ ?([>+~]) ?/g, "$1").trim()];
  });
}
/** The branches that a chain of blocks selects, written out as in a flat stylesheet. */
function selectorsOf(chain, isSheet) {
  let all = isSheet ? [""] : ["&"];
  for (const level of isSheet ? chain : chain.slice(1)) {
    const list = level.replace(/:$/, "").replace(/^(["'])(.*)\1$/, "$2");
    if (/^[@`]|\$$/.test(list) || !list) continue;
    const parts = branchesOf(list);
    all = all.length * parts.length > MAX_BRANCHES ? all.map((up) => `${up} ${list}`) : all.flatMap((up) => parts.map((x) => (x.includes("&") ? x.replaceAll("&", up) : `${up} ${x}`.trim())));
  }
  return all;
}
/** The component of a chain in script, with the keys of an object that are no selector. */
const ownerOf = ({ isSheet }, chain) => (isSheet ? "" : [chain[0], ...chain.slice(1).filter((x) => /^[\w$]+:$/.test(x))].join(" "));
/** The branches of the selector that a message names. */
const listOf = (f) => branchesOf((/(?:^Focus `[^`]*` on|styling on|^Selector|override in) `([^`]+)`/.exec(f.message)?.[1] ?? "").replaceAll(".dsaf-styled-root", "&"));
/** The branches that a finding is about, each with its component; null when it is not about a selector. */
function selectorsOfFinding(f, unit) {
  if (unit.kind === "tag" || unit.kind === "comment" || unit.kind === "file") return null;
  const list = listOf(f);
  const all = list.length > 0 ? list : f.ruleId === "dsaf/no-outline-none-naked" && /^@apply\b/.test(unit.raw) ? selectorsOf(unit.chain, unit.isSheet) : null;
  return all && [...new Set(all)].map((branch) => `${ownerOf(unit, unit.chain)}\n${branch}`);
}

/**
 * Pairs two lists in order, for the highest sum of `score(a, b)`; 0 is no pair. Far from the diagonal of a long table nothing is
 * tried, and what moved there is found by its text.
 */
function pairInOrder(a, b, score, tick) {
  const [n, m] = [a.length, b.length];
  if (n === 0 || m === 0) return [];
  const half = Math.max(16, Math.min(m, Math.floor(MAX_CELLS / n / 2)));
  const width = 2 * half + 2;
  const first = (i) => Math.max(0, Math.round((i * m) / n) - half);
  const taken = new Uint8Array((n + 1) * width); // 1: the pair, 2: b is left out, 0: a is left out
  let [row, below] = [new Float64Array(m + 2), new Float64Array(m + 2)];
  for (let i = n - 1; i >= 0; i--) {
    tick();
    const lo = first(i);
    const hi = Math.min(m, lo + width - 1);
    row[hi] = below[hi];
    for (let j = hi - 1; j >= lo; j--) {
      const s = score(a[i], b[j]);
      const both = s > 0 ? s + below[j + 1] : -1;
      row[j] = Math.max(both, below[j], row[j + 1]);
      taken[i * width + j - lo] = row[j] === both ? 1 : row[j] === below[j] ? 0 : 2;
    }
    for (let j = lo - 1; j >= 0 && j >= first(i - 1); j--) row[j] = row[lo];
    [row, below] = [below, row];
  }
  const pairs = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    const lo = first(i);
    if (j < lo) j = lo;
    else if (j >= lo + width - 1) i++;
    else {
      const step = taken[i * width + j - lo];
      if (step === 1) pairs.push([a[i++], b[j++]]);
      else if (step === 2) j++;
      else i++;
    }
  }
  return pairs;
}

/** The units of a text with their findings in them, and `whole`: one for the findings about the document, or without a line. */
function readFile({ origin, text, findings }, isSheet) {
  const units = unitsOf(text, isSheet);
  const lineStarts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const whole = { kind: "file", id: `file ${text}`, findings: [] };
  const byStart = units.sort((a, b) => a.start - b.start || b.end - a.end);
  const unitAt = (line, column) => {
    const start = lineStarts[line - 1];
    if (start === undefined || byStart.length === 0) return whole;
    const lineEnd = lineStarts[line] ?? text.length + 1;
    const blank = /^\s*/.exec(text.slice(start, lineEnd))[0].length;
    const at = Math.min(start + (Number.isInteger(column) && column > 0 ? column - 1 : blank), lineEnd - 1);
    let [lo, hi] = [0, byStart.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (byStart[mid].start <= at) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo - 1; i >= 0 && at - byStart[i].start < MAX_TAG; i--) if (byStart[i].end > at) return byStart[i];
    const next = byStart[lo];
    return next && next.start < lineEnd ? next : byStart[Math.max(0, lo - 1)];
  };
  for (const f of findings ?? []) {
    const unit = Number.isInteger(f.line) && !/^HTML document /.test(f.message) ? unitAt(f.line, f.column) : whole;
    const selectors = selectorsOfFinding(f, unit);
    unit.findings.push({ f, key: buildFindingKey({ ...f, file: "x" }), used: false, selectors, left: new Set(selectors) });
  }
  return { origin, units: byStart, whole };
}

/** The findings past the number that the old files had with the same rule, tier and message. */
function moreThanBefore(after, before) {
  const had = new Map();
  const key = (f) => `${f.ruleId} ${f.tier} ${f.message}`;
  for (const f of before.flatMap(({ findings }) => findings ?? [])) had.set(key(f), (had.get(key(f)) ?? 0) + 1);
  return new Set(after.flatMap(({ findings }) => findings ?? []).filter((f) => {
    had.set(key(f), (had.get(key(f)) ?? 0) - 1);
    return had.get(key(f)) < 0;
  }));
}

/**
 * The findings of an edit that were not there before, as a Set. `after` and `before`: `{ origin, text, findings }` for each file, with
 * the file that it was before the edit in `origin`. `isSheet(origin)`: is it a stylesheet? `budgetMs`: the time that this may take.
 */
export function addedFindings(after, before, isSheet, budgetMs = Infinity) {
  const end = performance.now() + budgetMs;
  try {
    return pairFindings(after, before, isSheet, () => {
      if (performance.now() > end) throw TOO_LONG;
    });
  } catch (err) {
    if (err !== TOO_LONG) throw err;
    return moreThanBefore(after, before);
  }
}

function pairFindings(after, before, isSheet, tick) {
  const added = new Set(after.flatMap(({ findings }) => findings ?? []));
  if (added.size === 0 || !before.some(({ findings }) => findings?.length > 0)) return added;
  const read = (file) => {
    tick();
    return readFile(file, isSheet(file.origin));
  };
  const [was, now] = [before.map(read), after.map(read)];

  const isBad = (unit) => unit.findings.length > 0;
  const continues = (o, n) => !o.used && o.f.ruleId === n.f.ruleId && (TIER_RANK[o.f.tier] ?? 3) >= (TIER_RANK[n.f.tier] ?? 3);
  const pair = (old, unit) => {
    [old.paired, unit.paired] = [true, true];
    // An unchanged message first; another one only of the same form, as the text that it quotes can change.
    for (const same of [(o, n) => o.key === n.key, (o, n) => !o.selectors && !n.selectors && shapeOf(o.f) === shapeOf(n.f) && listOf(n.f).length <= listOf(o.f).length]) {
      for (const n of unit.findings.filter(({ f }) => added.has(f))) {
        const o = old.findings.find((x) => continues(x, n) && same(x, n));
        if (!o) continue;
        [o.used, n.used] = [true, true];
        added.delete(n.f);
      }
    }
  };

  // 1. Unchanged. A file that the edit splits is compared with each of its parts.
  const gaps = [];
  for (const file of now) {
    const old = was.find(({ origin }) => origin === file.origin);
    if (!old) continue;
    pair(old.whole, file.whole);
    const same = (a, b) => a.raw === b.raw && a.around === b.around && isBad(a) === isBad(b) && (!isBad(a) || idOf(a) === idOf(b));
    const [a, b] = [old.units.filter((u) => !u.paired), file.units];
    let [from, aEnd, bEnd] = [0, a.length, b.length];
    while (from < aEnd && from < bEnd && same(a[from], b[from])) pair(a[from], b[from++]);
    while (aEnd > from && bEnd > from && same(a[aEnd - 1], b[bEnd - 1])) pair(a[--aEnd], b[--bEnd]);
    const [oldPart, newPart] = [a.slice(from, aEnd), b.slice(from, bEnd)];
    // A bad unit, and what goes with it when it moves, says less about the place than the units around it.
    const carried = new Set();
    let end = -1;
    for (const unit of oldPart) {
      if (isBad(unit)) end = Math.max(end, elementEnd(unit));
      if (unit.start < end) carried.add(unit);
    }
    for (let k = oldPart.length - 1, start = Infinity; k >= 0; k--) {
      if (isBad(oldPart[k])) start = oldPart[k].text.lastIndexOf("\n", oldPart[k].start);
      if (oldPart[k].start > start) carried.add(oldPart[k]);
    }
    const unchanged = pairInOrder(oldPart, newPart, (x, y) => (idOf(x) !== idOf(y) ? 0 : isBad(x) !== isBad(y) ? 0.05 : isBad(x) ? 0.1 : carried.has(x) ? 0.2 : 1), tick);
    // A closing tag stands for its element: `</button>` is not the same when `<button …>` is not.
    const [oldOpeners, newOpeners, to] = [openersOf(oldPart), openersOf(newPart), new Map(unchanged)];
    const anchors = unchanged.filter(([x, y]) => (oldOpeners.has(x) ? to.get(oldOpeners.get(x)) === newOpeners.get(y) : !newOpeners.has(y)));
    const [atOld, atNew] = [new Map(oldPart.map((u, i) => [u, i])), new Map(newPart.map((u, i) => [u, i]))];
    let [i, j] = [0, 0];
    for (const [x, y] of [...anchors, [null, null]]) {
      const [endI, endJ] = x ? [atOld.get(x), atNew.get(y)] : [oldPart.length, newPart.length];
      gaps.push([oldPart.slice(i, endI), newPart.slice(j, endJ)]);
      if (x) pair(x, y);
      [i, j] = [endI + 1, endJ + 1];
    }
  }

  const isOpen = (unit) => !unit.paired;
  const isOpenBad = (unit) => isOpen(unit) && unit.findings.some((x) => !x.selectors);
  const hasRuleOf = (unit, other) => unit.findings.some((n) => other.findings.some((o) => o.f.ruleId === n.f.ruleId));

  // The names in the old and in the new files: of each block, of each component, and of each selector in a component.
  const namesOf = (files) => {
    const names = new Set();
    for (const unit of files.flatMap(({ units }) => units)) {
      if (!unit.inner) continue;
      const owner = ownerOf(unit, unit.inner);
      names.add(unit.inner.join(" ")).add(`${owner}\n`);
      for (const branch of selectorsOf(unit.inner, unit.isSheet)) names.add(`${owner}\n${branch}`);
    }
    return names;
  };
  let names = null;
  /** Is `b` a new name of `a`: gone from the edit and not there before, also without the end that both have in common? */
  const isRenamed = (a, b) => {
    names ??= [namesOf(was), namesOf(now)];
    const [had, has] = names;
    if (has.has(a) || had.has(b)) return false;
    const [x, y] = [a, b].map((s) => s.split(/(?=[\s.:#[>+~&])/));
    if (x.every((w) => y.includes(w))) return true; // a narrower one
    while (x.length > 1 && y.length > 1 && x.at(-1) === y.at(-1)) [x.length, y.length] = [x.length - 1, y.length - 1];
    return !had.has(y.join(""));
  };
  const isOwnerRenamed = (a, b) => a === b || isRenamed(`${a}\n`, `${b}\n`);
  const isPlaceOf = (old, unit) => {
    if (old.kind !== unit.kind) return false;
    if (old.kind === "tag") return nameOf(old) === nameOf(unit);
    return old.around === unit.around || (isOwnerRenamed(ownerOf(old, old.chain), ownerOf(unit, unit.chain)) && isRenamed(old.around, unit.around));
  };
  /** The units of a gap by their place: the elements with one tag name, the declarations in one block. */
  const byPlace = (units) => {
    const places = new Map();
    for (const unit of units) {
      const key = `${unit.kind} ${unit.kind === "tag" ? nameOf(unit) : unit.around}`;
      if (places.has(key)) places.get(key).push(unit);
      else places.set(key, [unit]);
    }
    return (unit) => places.get(`${unit.kind} ${unit.kind === "tag" ? nameOf(unit) : unit.around}`) ?? [];
  };
  /**
   * What the clean units in the place of `unit` keep of it, each only when `unit` is the best answer for that one too: no clean unit of
   * `rivals`, which are on the side of `unit`, has as much in common with it. Those at about the same height are asked first.
   */
  const claimsOn = (unit, units, rivals) => {
    const claims = new Map();
    const isClean = (u) => isOpen(u) && !hasRuleOf(u, unit);
    const [others, against] = [units(unit).filter(isClean), rivals(unit).filter(isClean)];
    others.forEach((other, i) => {
      if (i % 64 === 0) tick();
      const kept = keptIn(unit, other);
      if (kept.all.length === 0) return;
      const middle = Math.round((i * against.length) / others.length);
      for (let k = 0; k <= against.length; k++) {
        for (const rival of k === 0 ? [against[middle]] : [against[middle - k], against[middle + k]]) {
          if (rival && !keepsMore(kept, keptIn(rival, other))) return;
        }
      }
      claims.set(JSON.stringify(kept), { kept, other });
    });
    return [...claims.values()];
  };

  // 2. Fixed.
  const changed = gaps.filter(([olds, news]) => olds.some(isOpenBad) && news.some(isOpen)).map(([olds, news]) => ({ olds, news, oldAt: byPlace(olds), newAt: byPlace(news) }));
  for (const { olds, oldAt, newAt } of changed) {
    for (const old of olds.filter(isOpenBad)) {
      const said = new Set(old.findings.flatMap(({ f }) => String(f.message ?? "").match(/[^\s"'`{}()<>=,;|&?!/]+/g) ?? []));
      const own = [...wordsOf(old).all].filter((w) => !said.has(w));
      const isFix = ({ kept, other }) => hasAll(kept.telling, [...wordsOf(old).telling].filter((w) => !said.has(w))) && ((own.length > 0 && hasAll(kept.all, own)) || (wordsOf(other).all.size === kept.all.length && kept.all.length * 2 >= own.length));
      const fix = claimsOn(old, newAt, oldAt).find(isFix);
      // A bad one beside it that keeps as much is the old one, and the clean one is new.
      if (fix && !newAt(old).some((u) => isOpenBad(u) && hasRuleOf(u, old) && !keepsMore(fix.kept, keptIn(old, u)))) pair(old, fix.other);
    }
  }

  // 3. Moved.
  const openOf = (files) => files.flatMap(({ origin, units, whole }) => [...units, whole].filter((u) => isOpen(u) && isBad(u)).map((unit) => ({ unit, origin })));
  const moved = new Map();
  for (const old of openOf(was)) {
    const id = idOf(old.unit);
    if (moved.has(id)) moved.get(id).push(old);
    else moved.set(id, [old]);
  }
  const news = openOf(now);
  for (const isNear of [true, false]) {
    for (const { unit, origin } of news.filter((x) => isOpen(x.unit))) {
      const found = moved.get(idOf(unit))?.find((old) => isOpen(old.unit) && (old.origin === origin) === isNear && old.unit.findings.some((o) => unit.findings.some((n) => o.key === n.key && continues(o, n))));
      if (found) pair(found.unit, unit);
    }
  }

  // 4. Selectors.
  const aboutSelectors = (units) => units.flatMap((u) => u.findings.filter((x) => x.selectors && !x.used));
  const byBranch = new Map();
  for (const { origin, units } of was) {
    for (const o of aboutSelectors(units)) {
      for (const branch of o.left) {
        const key = `${o.f.ruleId} ${branch}`;
        if (!byBranch.has(key)) byBranch.set(key, []);
        byBranch.get(key).push({ o, origin });
      }
    }
  }
  for (const isNear of [true, false]) {
    for (const { origin, units } of now) {
      for (const n of aboutSelectors(units)) {
        for (const branch of n.left) {
          const found = byBranch.get(`${n.f.ruleId} ${branch}`)?.find((x) => (x.origin === origin) === isNear && x.o.left.has(branch) && continues(x.o, n));
          if (found && found.o.left.delete(branch)) n.left.delete(branch);
        }
      }
    }
  }
  for (const [olds, news] of gaps) {
    const open = aboutSelectors(olds).flatMap((o) => [...o.left].map((branch) => ({ o, branch })));
    for (const n of open.length > 0 ? aboutSelectors(news) : []) {
      tick();
      const taken = [];
      for (const branch of n.left) {
        const isNameFor = (x) => !taken.includes(x) && continues(x.o, n) && isOwnerRenamed(x.branch.split("\n")[0], branch.split("\n")[0]) && isRenamed(x.branch, branch);
        const found = open.find(isNameFor);
        if (found) taken.push(found);
      }
      if (taken.length < n.left.size) continue;
      n.left.clear();
      for (const x of taken) open.splice(open.indexOf(x), 1);
    }
  }
  for (const n of now.flatMap(({ units }) => aboutSelectors(units))) if (n.left.size === 0) added.delete(n.f);

  // 5. Edited.
  for (const { olds: allOlds, news: allNews, oldAt, newAt } of changed) {
    const [olds, news] = [allOlds.filter(isOpenBad), allNews.filter(isOpenBad)];
    if (olds.length === 0 || news.length === 0) continue;
    const claims = new Map();
    const claimed = (unit, others, rivals) => {
      if (!claims.has(unit)) claims.set(unit, claimsOn(unit, others, rivals));
      return claims.get(unit);
    };
    const isEdited = (old, unit) => {
      if (!hasRuleOf(unit, old)) return 0;
      const kept = keptIn(old, unit);
      if (!isPlaceOf(old, unit) && !(old.kind === "tag" && unit.kind === "tag" && kept.all.length > 0) && old.kind !== "comment") return 0;
      if (claimed(old, newAt, oldAt).some((x) => keepsMore(x.kept, kept)) || claimed(unit, oldAt, newAt).some((x) => keepsMore(x.kept, kept))) return 0;
      return 1 + Math.min(kept.telling.length * 10 + kept.all.length, 999) / 1e6;
    };
    for (const [old, unit] of pairInOrder(olds, news, isEdited, tick)) pair(old, unit);
  }

  if (added.size > 0 && was.some(({ units }) => units.some((u) => u.findings.some((o) => !o.used)))) {
    const countOf = (files) => files.flatMap(({ units }) => units.map(idOf)).reduce((all, id) => all.set(id, (all.get(id) ?? 0) + 1), new Map());
    const [had, has] = [countOf(was), countOf(now)];
    const isReorder = had.size === has.size && [...had].every(([id, n]) => has.get(id) === n);
    const others = new Set([...added].filter((f) => isReorder || /\bat line \d/.test(f.message)));
    const isThere = (unit) => (has.get(idOf(unit)) ?? 0) > 0 && has.get(idOf(unit)) <= (had.get(idOf(unit)) ?? 0);
    const left = was.flatMap(({ units }) => units.filter((u) => isBad(u) && isThere(u)).flatMap((u) => u.findings.filter((x) => !x.selectors)));
    for (const unit of now.flatMap(({ units }) => units.filter((u) => isBad(u) && isThere(u)))) {
      for (const n of unit.findings.filter(({ f, selectors }) => !selectors && others.has(f))) {
        const o = left.find((x) => continues(x, n) && shapeOf(x.f) === shapeOf(n.f));
        if (!o) continue;
        o.used = true;
        added.delete(n.f);
      }
    }
  }
  return added;
}
