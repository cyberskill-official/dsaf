/**
 * Which findings does an edit add? The pre-edit gate of dsaf-hook.mjs holds only those against it, so every new finding needs an
 * answer to one question: which old finding does it continue?
 *
 * A finding belongs to a unit of its file: an opening tag with what it starts with, a declaration with the selectors around it, a
 * piece of script, a comment. The units of a file before and after the edit are paired, and a finding is old when its unit
 * continues a unit that had one of the same rule. Units are paired in this order, each of them once:
 *   1. unchanged, in the order of the file (a longest common subsequence);
 *   2. changed where it stands, only with more or with less text, and clean now: that one was fixed, and excuses no copy of it;
 *   3. unchanged at another place: first in the same file, then in another file of the edit;
 *   4. between the same unchanged neighbours, by what the texts have in common. When a clean unit of the same name is new there too, it
 *      is taken for the old one, so that one that is fixed cannot hide one that is added beside it.
 * A finding about two places of a file ("first declared at line 4") can also go from the one to the other when only their order
 * changed, and any finding when the edit changes nothing but the order.
 *
 * ponytail: a scanner, not a parser; what it cannot tell apart is a bad element that is replaced on the spot by a different one with
 * the same rule, which counts as an edit of the old one.
 */
import { buildFindingKey, normalizeSnippet } from "../audit-diff.mjs";

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const TIER_RANK = { finish: 1, reflex: 2, floor: 3 };
const MAX_TAG = 4000;
const MAX_CELLS = 500_000; // of the table that pairs two lists of units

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
 * The units of a file, by their start: `kind` ("tag", "comment", "head" of a block, "part" of anything else), `raw` text, and `around`:
 * the selectors, or the start of the script block, that a part stands in.
 */
function unitsOf(text, isSheet) {
  const units = [];
  const blocks = []; // what opened each block that is open here
  const add = (kind, start, end, around = "") => units.push({ kind, start, end, raw: text.slice(start, end), around, text, findings: [] });
  const around = (sheet) => (sheet ? blocks.filter((b) => !/^@(?:media|layer|supports|container|scope)\b/.test(b)).join(" ") : (blocks.at(-1) ?? "").replace(/^(?:(?:export|default|const|let|var|async|return)\s+)+/, ""));
  let from = 0; // of the part that is being read
  let sheet = isSheet;
  let sheetEnd = Infinity;
  const endPart = (end, next, kind = "part") => {
    const part = text.slice(from, end);
    const start = from + part.length - part.trimStart().length;
    if (/\w/.test(part)) add(kind, start, from + part.trimEnd().length, around(sheet));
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
    } else if (c === "{") blocks.push(normalizeSnippet(endPart(i, i + 1, "head")));
    else if (c === "}") {
      endPart(i, i + 1);
      blocks.pop();
    } else if (c === "`" && !sheet) {
      const head = endPart(i, i + 1, "head");
      if (blocks.at(-1)?.startsWith("`")) blocks.pop();
      else blocks.push(`\`${normalizeSnippet(head)}`);
    } else if (c === ";" || (!sheet && (c === "\n" || c === ","))) endPart(i, i + 1);
  }
  endPart(text.length, text.length);
  return units;
}

/** What a unit is known by at any place: its text without layout, and what an element starts with, as many buttons are only `<button>`. */
function idOf(unit) {
  if (unit.id !== undefined) return unit.id;
  const { kind, raw, text, end } = unit;
  if (kind === "comment") return (unit.id = `comment ${raw.replace(/\s+/g, " ")}`);
  if (kind !== "tag") return (unit.id = `${kind} ${unit.around} | ${normalizeSnippet(raw)}`);
  let content = "";
  if (!raw.endsWith("/>") && !VOID_TAGS.has(nameOf(unit))) {
    const next = text.indexOf("<", end);
    const nextEnd = next === -1 ? end + 200 : Math.max(next, tagEnd(text, next));
    content = text.slice(end, Math.min(nextEnd, end + 400));
  }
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
const wordsOf = (unit) => (unit.words ??= new Set(idOf(unit).match(/[\w$]+/g)));
const shapeOf = (f) => String(f.message ?? "").replace(/`[^`]*`|"[^"]*"|'[^']*'|[\d.]+/g, "_");

/**
 * Pairs two lists in order, for the highest sum of `score(a, b)`; 0 is no pair. Far from the diagonal of a long table nothing is
 * tried, and what moved there is found by its text.
 */
function pairInOrder(a, b, score) {
  const [n, m] = [a.length, b.length];
  if (n === 0 || m === 0) return [];
  const half = Math.max(16, Math.min(m, Math.floor(MAX_CELLS / n / 2)));
  const width = 2 * half + 2;
  const first = (i) => Math.max(0, Math.round((i * m) / n) - half);
  const taken = new Uint8Array((n + 1) * width); // 1: the pair, 2: b is left out, 0: a is left out
  let [row, below] = [new Float64Array(m + 2), new Float64Array(m + 2)];
  for (let i = n - 1; i >= 0; i--) {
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
  for (const f of findings ?? []) (Number.isInteger(f.line) && !/^HTML document /.test(f.message) ? unitAt(f.line, f.column) : whole).findings.push({ f, key: buildFindingKey({ ...f, file: "x" }), used: false });
  return { origin, units: byStart, whole };
}

/**
 * The findings of an edit that were not there before, as a Set. `after` and `before`: `{ origin, text, findings }` for each file, with
 * the file that it was before the edit in `origin`. `isSheet(origin)`: is it a stylesheet?
 */
export function addedFindings(after, before, isSheet) {
  const added = new Set(after.flatMap(({ findings }) => findings ?? []));
  if (added.size === 0 || !before.some(({ findings }) => findings?.length > 0)) return added;
  const was = before.map((file) => readFile(file, isSheet(file.origin)));
  const now = after.map((file) => readFile(file, isSheet(file.origin)));

  const isBad = (unit) => unit.findings.length > 0;
  const continues = (o, n) => !o.used && o.f.ruleId === n.f.ruleId && (TIER_RANK[o.f.tier] ?? 3) >= (TIER_RANK[n.f.tier] ?? 3);
  const pair = (old, unit) => {
    [old.paired, unit.paired] = [true, true];
    // An unchanged message first; another one only of the same form: `outline: none` on another selector, not another defect.
    for (const same of [(o, n) => o.key === n.key, (o, n) => shapeOf(o.f) === shapeOf(n.f)]) {
      for (const n of unit.findings.filter(({ f }) => added.has(f))) {
        const o = old.findings.find((x) => continues(x, n) && same(x, n));
        if (!o) continue;
        o.used = true;
        added.delete(n.f);
      }
    }
  };

  // 1. Unchanged, in order. A file that the edit splits is compared with each of its parts.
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
    const anchors = pairInOrder(oldPart, newPart, (x, y) => (idOf(x) !== idOf(y) ? 0 : isBad(x) !== isBad(y) ? 0.05 : isBad(x) ? 0.1 : carried.has(x) ? 0.2 : 1));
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
  const hasRuleOf = (unit, old) => unit.findings.some((n) => old.findings.some((o) => o.f.ruleId === n.f.ruleId));
  // 2. Fixed where it stands.
  for (const [olds, news] of gaps) {
    for (const old of olds.filter(isBad)) {
      const said = new Set(old.findings.flatMap(({ f }) => String(f.message ?? "").match(/[\w$]+/g) ?? []));
      const isIn = (a, b) => {
        let shared = 0;
        for (const w of a) {
          if (said.has(w) || w === old.kind) continue;
          if (!b.has(w)) return false;
          shared++;
        }
        return shared > 0;
      };
      const holds = (unit) => {
        if (unit.kind === "part") return unit.around === old.around;
        const [a, b] = [wordsOf(old), wordsOf(unit)];
        return isIn(a, b) || (b.size * 2 >= a.size && isIn(b, a));
      };
      const fixed = news.find((unit) => isOpen(unit) && unit.kind === old.kind && nameOf(unit) === nameOf(old) && !hasRuleOf(unit, old) && holds(unit));
      if (fixed) pair(old, fixed);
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
  // 4. Changed where it stands. A block that is still there got no other name.
  const [blocksWere, blocksAre] = [was, now].map((files) => new Set(files.flatMap(({ units }) => units.flatMap((u) => (u.kind === "head" ? [normalizeSnippet(u.raw), idOf(u)] : [])))));
  const isRenamed = (old, unit) => !blocksAre.has(old.around) && !blocksWere.has(unit.around);
  for (const [allOlds, allNews] of gaps) {
    const [olds, news] = [allOlds.filter(isOpen), allNews.filter(isOpen)];
    if (!olds.some(isBad) || !news.some(isBad)) continue;
    const count = new Map();
    for (const unit of news) for (const w of wordsOf(unit)) count.set(w, (count.get(w) ?? 0) + 1);
    const likeness = (old, unit) => {
      if (old.kind !== unit.kind) return 0;
      const isStillBad = hasRuleOf(unit, old);
      // The words of the message are in every unit with the defect, and a word that many units have says little.
      const said = isBad(old) ? (old.said ??= new Set(old.findings.flatMap(({ f }) => String(f.message ?? "").match(/[\w$]+/g) ?? []))) : null;
      let [shared, all] = [0, 0];
      for (const w of wordsOf(old)) {
        if (said?.has(w)) continue;
        const weight = 1 / (count.get(w) ?? 1);
        all += weight;
        if (wordsOf(unit).has(w)) shared += weight;
      }
      const words = all > 0 ? shared / all : 0;
      const [sameName, sameAround] = [nameOf(old) === nameOf(unit), old.around === unit.around];
      if (old.kind === "part" && !sameAround && !isRenamed(old, unit)) return 0;
      const base = old.kind === "part" ? 0.3 * sameName + 0.5 * sameAround : 0.4 * sameName;
      if (base === 0 && words < 0.5 && !isStillBad) return 0;
      return 0.1 + base + 0.4 * words + (isBad(old) && !isStillBad && sameName ? 0.45 : 0);
    };
    for (const [old, unit] of pairInOrder(olds, news, likeness)) pair(old, unit);
  }

  if (added.size > 0 && was.some(({ units }) => units.some((u) => u.findings.some((o) => !o.used)))) {
    const countOf = (files) => files.flatMap(({ units }) => units.map(idOf)).reduce((all, id) => all.set(id, (all.get(id) ?? 0) + 1), new Map());
    const [had, has] = [countOf(was), countOf(now)];
    const isReorder = had.size === has.size && [...had].every(([id, n]) => has.get(id) === n);
    const others = [...added].filter((f) => isReorder || /\bat line \d/.test(f.message));
    const isThere = (unit) => (has.get(idOf(unit)) ?? 0) > 0 && has.get(idOf(unit)) <= (had.get(idOf(unit)) ?? 0);
    const left = was.flatMap(({ units }) => units.filter((u) => isBad(u) && isThere(u)).flatMap((u) => u.findings));
    for (const unit of now.flatMap(({ units }) => units.filter((u) => isBad(u) && isThere(u)))) {
      for (const n of unit.findings.filter(({ f }) => others.includes(f))) {
        const o = left.find((x) => continues(x, n) && shapeOf(x.f) === shapeOf(n.f));
        if (!o) continue;
        o.used = true;
        added.delete(n.f);
      }
    }
  }
  return added;
}
