/**
 * What a finding stands on in its source, for finding baselines (audit-diff.mjs): the declaration, selector, element,
 * text, statement or JSON token under it. Not part of it: comments of any kind, its neighbours, and how the code is
 * broken into lines. So the identity stays the same when a formatter or a minifier runs, when a comment or a waiver is
 * added at any place, and when the code around it changes.
 *
 * ponytail: a scanner on top of the comment lexer, not a parser. What it cannot tell apart gives a larger or a smaller
 * unit, the same one for the same code. Swap in real parsers if formatters start to move findings between units.
 */
import { scanCommentsPreservingLines } from "./source-lexer.mjs";

const STYLESHEET_RE = /\.(?:css|scss|sass|less|pcss|postcss|styl)$/i;
const INDENTED_RE = /\.(?:sass|styl)$/i;
const MARKUP_RE = /\.(?:html?|vue|svelte|astro|mdx)$/i;
const SCRIPT_RE = /\.[cm]?[jt]sx?$/i;
const JSON_RE = /\.json[c5]?$/i;
const VOID_TAG_RE = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;
const MAX_TAG_LENGTH = 4000;

const blank = (s) => s.replace(/[^\n]/g, " ");
const fill = (s) => "x".repeat(s.length); // for the scan only: a line break in a string ends nothing

export function normalizeValuePart(raw) {
  if (raw === undefined || raw === null) return "";
  let s = String(raw).trim();
  if (!s) return "";
  s = s.replace(/\r\n?/g, "\n").replace(/\s+/g, " ");
  s = s.replace(/\s*([:;{}(),=[\]])\s*/g, "$1");
  s = s.replace(/\s*\/>/g, "/>");
  s = s.replace(/[,;]+(?=[}\])]|$)/g, "");
  return s.trim();
}

/**
 * Snippet normalisation for identity v2. Every rule is a cosmetic edit that must not churn a baseline:
 * drop comments; trim + collapse whitespace (none around `:;{}(),=[]`, none before `>`/`/>`); `'` -> `"`;
 * lower-case hex colours; numbers `0.3` = `.3`, `1.50` = `1.5`, `0px|em|rem|pt` = `0`; strip trailing `;`/`,`.
 */
export function normalizeSnippet(raw) {
  let s = normalizeValuePart(String(raw ?? "").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/'/g, '"'));
  s = s.replace(/\s+>/g, ">");
  s = s.replace(/#[0-9a-fA-F]{3,8}\b/g, (m) => m.toLowerCase());
  s = s.replace(/(?<![\w.#])(\d*)\.(\d+)/g, (_, i, f) => {
    const int = i.replace(/^0+/, "");
    const frac = f.replace(/0+$/, "");
    return frac ? `${int}.${frac}` : int || "0";
  });
  s = s.replace(/(?<![\w.#])0(?:px|r?em|pt)\b/g, "0");
  return s;
}

/** The template literals in `text`, from the string parts that the lexer found: `{ start, end, holes }`, holes: `${...}`. */
function templatesIn(text, spans) {
  const open = [];
  const out = [];
  for (const [start, end] of spans) {
    const isRest = open.length > 0 && text[start - 1] === "}";
    if (!isRest && text[start] !== "`") continue;
    if (!isRest) open.push({ start, end: 0, holes: [], to: end });
    const t = open.at(-1);
    if (isRest) t.holes.push([t.to, start]);
    t.to = end;
    if (text[end - 1] === "`" && (isRest || end - start > 1)) out.push(Object.assign(open.pop(), { end }));
  }
  return out;
}

/**
 * The parts of a stylesheet, a page or a script, `{ start, end, holes?, kind? }`: sorted by start, the outer one first.
 * `comments`: takes the comments in templates, which the lexer leaves in the text.
 */
function scanUnits(text, file, spans, comments) {
  const units = [];
  const codeTemplates = new Map(); // those that hold styles or elements: start -> end
  // `s`: the text that is scanned, `at`: where it starts in the file. `holes`: parts that are units of their own.
  const push = (at, s, start, end, holes, kind) => {
    while (start < end && s.charCodeAt(start) <= 32) start++;
    while (end > start && s.charCodeAt(end - 1) <= 32) end--;
    if (start < end) units.push({ start: at + start, end: at + end, ...(holes?.length > 0 ? { holes: holes.map(([a, b]) => [at + a, at + b]) } : {}), ...(kind ? { kind } : {}) });
  };
  const skipQuoted = (s, i) => {
    for (let j = i + 1; j < s.length; j++) {
      if (s[j] === "\\") j++;
      else if (s[j] === s[i]) return j;
      else if (s[j] === "\n") return j - 1;
    }
    return s.length;
  };

  /** Declarations, the selectors of a list, and the items of a map. */
  const css = (s, at, newlineEnds = false) => {
    let start = 0;
    let commas = [];
    let parens = []; // where the items of a map start, or -1 in any other bracket
    const next = (i) => {
      start = i;
      commas = [];
      parens = [];
    };
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '"' || c === "'") i = skipQuoted(s, i);
      else if (/[#@]/.test(c) && s[i + 1] === "{") i = Math.max(i, s.indexOf("}", i)); // an interpolation
      else if (c === "(" || c === "[") parens.push(c === "(" && /[:(,]\s*$/.test(s.slice(Math.max(start, i - 80), i)) ? i + 1 : -1);
      else if ((c === ")" || c === "]" || c === ",") && parens.length > 0) {
        if (parens.at(-1) >= 0) push(at, s, parens.at(-1), i);
        if (c !== ",") parens.pop();
        else if (parens.at(-1) >= 0) parens[parens.length - 1] = i + 1;
      } else if (c === ",") commas.push(i);
      else if (c === "}" || ((c === "{" || c === ";" || (newlineEnds && c === "\n")) && parens.length === 0)) {
        const isSelectors = c === "{" && commas.length > 0 && !/^\s*@/.test(s.slice(start, i));
        for (const end of isSelectors ? commas : []) {
          push(at, s, start, end, undefined, "selector");
          start = end + 1;
        }
        push(at, s, start, i, undefined, c === "{" ? "selector" : undefined);
        next(i + 1);
      }
    }
    push(at, s, start, s.length);
  };

  const bracesInText = !/\.(?:html?|vue)$/i.test(file);
  const isMarkup = MARKUP_RE.test(file);
  /** The index behind the opening tag at `i`, or -1 when `<` does not open one. */
  const tagEnd = (s, i) => {
    let depth = 0;
    for (let j = i + 1; j < s.length && j - i < MAX_TAG_LENGTH; j++) {
      const c = s[j];
      if (c === '"' || c === "'") {
        for (const q = j++; j < s.length && s[j] !== s[q]; ) j++;
      } else if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (depth === 0 && c === "<") return -1;
      else if (depth <= 0 && c === ">" && s[j - 1] !== "=") return j + 1;
    }
    return -1;
  };
  /** The tag at `i`, and `by`: whether it opens (1) or closes (-1) an element. null when there is no tag. */
  const tagAt = (s, at, i) => {
    if (s[i + 1] === "/") return { end: (s.indexOf(">", i) + 1 || s.length), by: -1 };
    if (s[i + 1] === ">") return { end: i + 2, by: 1 };
    if (!/[A-Za-z]/.test(s[i + 1] ?? "") || /[\w)\]]/.test(s[i - 1] ?? " ")) return null; // `a<b`, `Array<string>`
    const end = tagEnd(s, i);
    if (end < 0) return null;
    push(at, s, i, end, undefined, "tag");
    for (let j = i + 1; j < end; j++) if (s[j] === "<") j = Math.max(j, (tagAt(s, at, j)?.end ?? 0) - 1); // an element in an attribute
    const name = /^[\w.:-]+/.exec(s.slice(i + 1, i + 100))[0];
    return { end, name, by: s[end - 2] === "/" || VOID_TAG_RE.test(name) ? 0 : 1 };
  };

  /** Elements, and the text between them. */
  const page = (s, at) => {
    let start = 0;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "<") {
        const tag = tagAt(s, at, i);
        if (!tag) continue;
        push(at, s, start, i);
        start = tag.end;
        if (tag.by === 1 && /^(?:script|style)$/i.test(tag.name ?? "")) {
          const close = s.slice(start).search(new RegExp(`</${tag.name}`, "i"));
          const body = s.slice(start, close < 0 ? s.length : start + close);
          (/^style$/i.test(tag.name) ? css : code)(body, at + start);
          start += body.length;
        }
        i = start - 1;
      } else if (s[i] === "{" && bracesInText) {
        push(at, s, start, i);
        i = code(s, at, i + 1, "}");
        start = i + 1;
      }
    }
    push(at, s, start, s.length);
  };

  const hasTags = !/\.[cm]?ts$/i.test(file);
  const lastClosing = new Map();
  /** Whether an element ends somewhere behind `i`: `<T,>` of a generic function does not. */
  const isClosed = (name, i) => {
    if (!name) return true;
    if (!lastClosing.has(name)) lastClosing.set(name, text.lastIndexOf(`</${name}`));
    return lastClosing.get(name) > i;
  };
  /** Whether the line break at `i` ends a statement: a formatter breaks a line behind or in front of an operator. */
  const endsStatement = (s, start, i) => {
    let a = i - 1;
    while (a >= start && s.charCodeAt(a) <= 32) a--;
    let b = i + 1;
    while (b < s.length && s.charCodeAt(b) <= 32) b++;
    return a >= start && !/[=,:?+\-*/%&|^<>!~([{.]/.test(s[a]) && !/[.?:+\-*/%&|^=,)\]}]/.test(s[b] ?? "");
  };
  /** Statements, and the arguments, items and properties in them, up to `closer` (its index is returned) or the end. */
  function code(s, at, from = 0, closer = "") {
    // One frame for each open bracket. `holes`: the blocks and elements in the current part; `all`: those of every part.
    // `open`: how many elements are open, the first one from `openFrom`, with text from `textFrom`.
    const frame = (start, close) => ({ from: start, start, close, holes: [], all: [], open: 0, openFrom: 0, textFrom: 0 });
    const frames = [frame(from, closer)];
    const finish = (f, i) => {
      push(at, s, f.start, i, f.holes);
      f.all.push(...f.holes);
      f.holes = [];
      f.start = i + 1;
    };
    for (let i = from; i < s.length; i++) {
      const f = frames.at(-1);
      const c = s[i];
      if (c === "<" && (hasTags || f.open > 0)) {
        const tag = tagAt(s, at, i);
        if (!tag || (tag.by < 0 && f.open === 0)) continue;
        if (f.open > 0) push(at, s, f.textFrom, i);
        else f.openFrom = i;
        f.open += tag.by === 1 && !isClosed(tag.name, at + i) ? 0 : tag.by;
        if (f.open === 0) f.holes.push([f.openFrom, tag.end]);
        f.textFrom = tag.end;
        i = tag.end - 1;
      } else if (f.open > 0) {
        if (c !== "{") continue;
        push(at, s, f.textFrom, i);
        frames.push(frame(i + 1, "}"));
      } else if (c === "`" && codeTemplates.has(at + i)) f.holes.push([i + 1, codeTemplates.get(at + i) - at - 1]);
      else if (c === "{" || c === "(" || c === "[") frames.push(frame(i + 1, { "{": "}", "(": ")", "[": "]" }[c]));
      else if (c === "}" || c === ")" || c === "]") {
        if (!frames.some((x) => x.close === c)) continue;
        while (frames.at(-1).close !== c) frames.pop();
        const inner = frames.pop();
        finish(inner, i);
        if (frames.length === 0) return i;
        const outer = frames.at(-1);
        if (outer.open > 0) outer.textFrom = i + 1;
        else outer.holes.push(...(c === "}" ? [[inner.from, i]] : inner.all));
      } else if (c === ";" || c === "," || (c === "\n" && /^\}?$/.test(f.close) && endsStatement(s, f.start, i))) finish(f, i);
    }
    for (const f of frames) finish(f, s.length);
    return s.length;
  }

  if (STYLESHEET_RE.test(file)) css(text, 0, INDENTED_RE.test(file));
  else {
    // Strings and templates are part of what they stand in, except templates that hold styles or elements.
    const templates = templatesIn(text, spans);
    for (const { start, end, holes } of templates) {
      let body = "";
      let a = start + 1;
      for (const [x, y] of holes) {
        body += text.slice(a, x) + fill(text.slice(x, y));
        a = y;
      }
      body += text.slice(a, end - 1);
      const isPage = /<[A-Za-z][^]*>/.test(body);
      if (!isPage && !(/[\w-]\s*:/.test(body) && /[;{]/.test(body))) continue;
      body = body.replace(isPage ? /<!--[^]*?-->/g : /\/\*[^]*?\*\/|(?<=^|[\s;{}])\/\/[^\n]*/g, (m, i) => {
        comments.push([start + 1 + i, start + 1 + i + m.length]);
        return blank(m);
      });
      (isPage ? page : css)(body, start + 1);
      codeTemplates.set(start, end);
    }
    let masked = "";
    let to = 0;
    for (const [a, b] of [...templates.map((t) => [t.start, t.end]), ...spans].sort((x, y) => x[0] - y[0] || y[1] - x[1])) {
      if (a < to) continue; // in a template
      masked += text.slice(to, a + 1) + fill(text.slice(a + 1, b - 1));
      to = Math.max(a + 1, b - 1);
    }
    masked += text.slice(to);
    // The script at the top of an .astro file.
    const head = /\.astro$/i.test(file) ? /^\s*---\n[^]*?\n---/.exec(masked)?.[0].length ?? 0 : 0;
    if (head > 0) code(masked.slice(0, head - 3), 0, masked.indexOf("---") + 3);
    if (isMarkup) page(masked.slice(head), head);
    else code(masked, 0);
  }
  return units.sort((x, y) => x.start - y.start || y.end - x.end);
}

/** The tokens and groups of a JSON file: a token is its path and its value, so no key order and no line break matters. */
function scanJson(text) {
  const units = [];
  const frames = [];
  let key = null;
  const close = (unit, end) => {
    unit.end = end;
    const own = text.slice(unit.from, end);
    // The value of a token belongs to the token. Of a group only the path counts.
    unit.text = `${unit.path}:${unit.value ?? (unit.isGroup ? "" : own)}`;
    if (/(?:^|\.)\$?value$/.test(unit.path) && unit.outer) unit.outer.value = own;
  };
  for (const m of text.matchAll(/"(?:\\.|[^"\\])*"|[{}[\],]|[^\s{}[\],:"]+/g)) {
    const [word] = m;
    const top = frames.at(-1);
    if (word === ",") key = null;
    else if (word === "}" || word === "]") {
      const unit = frames.pop();
      if (unit?.start !== undefined) close(unit, m.index + 1);
      key = null;
    } else {
      const isOpen = word === "{" || word === "[";
      if (!isOpen && top && !top.isList && key === null) {
        key = m;
        continue;
      }
      const name = key ? key[0].replace(/^"|"$/g, "") : "";
      const unit = { start: (key ?? m).index, from: m.index, path: [top?.path, name || (top?.isList ? "[]" : "")].filter(Boolean).join("."), isGroup: word === "{" && !top?.isList, isList: word === "[", outer: top };
      units.push(unit);
      if (isOpen) frames.push(unit);
      else close(unit, m.index + word.length);
      key = null;
    }
  }
  for (const unit of frames) close(unit, text.length);
  return units;
}

/**
 * One spelling for what formatters and minifiers write in several ways: white space around punctuation, quotes, semicolons,
 * the last comma of a list, `/>`, `!important`, hex colours and numbers.
 */
export const normalizeUnit = (raw) =>
  normalizeSnippet(String(raw ?? "").replace(/["';]/g, " "))
    .replace(/\s*([>+~*/|<?!&%^])\s*/g, "$1")
    .replace(/,?\/?>/g, ">")
    .replace(/!important\b/gi, "!important")
    .replace(/#([0-9a-f])\1([0-9a-f])\2([0-9a-f])\3(?:([0-9a-f])\4)?\b/g, "#$1$2$3$4");

/** A source file, prepared for `standsOn`. `raw` has "\n" line breaks. */
export function readSource(raw, file) {
  let clean = raw;
  let units = [];
  if (JSON_RE.test(file)) {
    clean = scanCommentsPreservingLines(raw, false, false, { filePath: file }).cleaned;
    units = scanJson(clean);
  } else if (STYLESHEET_RE.test(file) || MARKUP_RE.test(file) || SCRIPT_RE.test(file)) {
    const { cleaned, stringSpans } = scanCommentsPreservingLines(raw, false, true, { filePath: file });
    const comments = [];
    units = scanUnits(cleaned, file, stringSpans ?? [], comments);
    clean = cleaned;
    for (const [a, b] of comments.sort((x, y) => y[0] - x[0])) clean = clean.slice(0, a) + blank(clean.slice(a, b)) + clean.slice(b);
  } else if (/\.md$/i.test(file)) clean = raw.replace(/<!--[^]*?-->/g, blank);
  let reach = 0;
  for (const u of units) u.reach = reach = Math.max(reach, u.end);
  const lineStarts = [0];
  for (let i = raw.indexOf("\n"); i !== -1; i = raw.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  return { file, raw, clean, units, lineStarts, lines: new Map() };
}

/** The units that overlap [a, b), in source order: `reach` is the furthest end up to a unit. */
export function unitsIn(units, a, b) {
  let lo = 0;
  let hi = units.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (units[mid].start < b) lo = mid + 1;
    else hi = mid;
  }
  const hit = [];
  for (let i = lo - 1; i >= 0 && units[i].reach > a; i--) if (units[i].end > a) hit.push(units[i]);
  return hit.reverse();
}

function textOf(src, unit) {
  if (unit.text === undefined) {
    unit.text = "";
    let a = unit.start;
    for (const [x, y] of unit.holes ?? []) {
      if (x < a) continue;
      unit.text += src.clean.slice(a, x);
      a = y;
    }
    unit.text += src.clean.slice(a, unit.end);
    if (!unit.kind) unit.text = unit.text.replace(/(?<=[\w)\]])\s*\n\s*(?=\??\.[A-Za-z_$])/g, ""); // a chain of calls
  }
  return unit.text;
}

// The part of a message that names what the finding is about: `color: red`, 'color.text'.
const EVIDENCE_RE = /`([^`]+)`|"([^"]+)"|'([^']+)'/g;
const ABOUT_COMMENTS_RE = /^dsaf\/(?:waiver-|unused-ignore$|floor-waiver-rejected$)/;

/** What the units of a line are, for a finding that does not say in which column it is. */
function lineAt(src, line) {
  if (src.lines.has(line)) return src.lines.get(line);
  const start = src.lineStarts[line - 1];
  let info = null;
  if (start !== undefined) {
    const end = line < src.lineStarts.length ? src.lineStarts[line] - 1 : src.raw.length;
    const clean = src.clean.slice(start, end);
    const from = start + clean.length - clean.trimStart().length;
    info = { start, end, from, text: clean.trim(), units: clean.trim() ? unitsIn(src.units, from, start + clean.trimEnd().length) : [] };
  }
  src.lines.set(line, info);
  return info;
}

/** The unit of a line with each text: a minified file has all its findings on one line. */
function textsOf(src, info) {
  if (info.byText) return info.byText;
  info.byText = new Map();
  for (const unit of info.units) {
    const text = normalizeUnit(textOf(src, unit));
    if (!info.byText.has(text)) info.byText.set(text, unit);
  }
  return info.byText;
}

/** Where `word` stands in a line, the `n`th time (or the last time before), or -1. */
function placeOf(src, info, word, n) {
  info.places ??= new Map();
  if (!info.places.has(word)) {
    const re = new RegExp(`(?<![\\w-])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "g");
    info.places.set(word, [...src.clean.slice(info.start, info.end).matchAll(re)].map((m) => info.start + m.index));
  }
  const places = info.places.get(word);
  return places[Math.min(n, places.length - 1)] ?? -1;
}

/** The innermost part of a file at `at`; in a script one that says something, not a bare word or number in brackets. */
const unitAt = (src, at) => unitsIn(src.units, at, at + 1).findLast((u) => /["':=]/.test(textOf(src, u)) || u.kind === "tag" || !SCRIPT_RE.test(src.file));

/** The texts of all that a finding of the file can stand on, normalised. */
export const unitTexts = (src) => new Set(src.units.map((unit) => normalizeUnit(textOf(src, unit))));

/**
 * The text of what `finding` (with a `line`) stands on in `src`, or "" when the line is blank or not in the file. The
 * same function names the findings of a run and the entries of a new baseline, as normalizeUnit writes it.
 */
export function standsOn(src, finding) {
  const info = lineAt(src, finding.line);
  if (!info || info.end === info.start) return "";
  const at = Number.isInteger(finding.column) && finding.column >= 1 ? Math.min(info.start + finding.column - 1, info.end) : -1;
  const isBlanked = (i) => src.raw[i] !== src.clean[i];
  if (!info.text || isBlanked(at) || ABOUT_COMMENTS_RE.test(finding.ruleId)) {
    // It is about a comment.
    let a = info.start;
    let b = info.end;
    while (a < b && !isBlanked(a)) a++;
    while (b > a && !isBlanked(b - 1)) b--;
    if (a < b || !info.text) return src.raw.slice(a < b ? a : info.start, a < b ? b : info.end).replace(/\/\*|\*\//g, " ");
  }
  if (info.units.length === 0) return info.text;
  let first = info.units.find((u) => u.start >= info.from && u.kind !== "selector") ?? info.units.at(-1);
  if (JSON_RE.test(src.file)) {
    // A token: the message gives its path. The line of a finding can be that of another token, or 1.
    src.byPath ??= new Map(src.units.map((u) => [u.path, u]).reverse());
    let word; // one that is a path by chance
    for (let path of String(finding.message ?? "").match(/[\w$][\w.$-]*/g) ?? []) {
      const isPath = path.includes(".");
      for (let rest = path; !src.byPath.has(path) && rest.includes("."); rest = rest.slice(rest.indexOf(".") + 1)) if (src.byPath.has(rest)) path = rest; // "light.color.text"
      while (path.includes(".") && !src.byPath.has(path)) path = path.slice(0, path.lastIndexOf(".")); // inherited: the group
      const unit = src.byPath.get(path);
      if (unit && isPath) return textOf(src, unit);
      if (unit && info.units.includes(unit)) word ??= unit;
    }
    if (/(?:^|\.)\$?value$/.test(first.path)) first = first.outer;
    return textOf(src, word ?? first);
  }
  const own = at < info.start ? undefined : unitAt(src, at);
  if (own && (at > info.from || own.kind === "tag")) return textOf(src, own);
  if (info.units.length === 1) return textOf(src, info.units[0]);
  // No column. The message names the declaration, a value in it, or its property.
  const prop = finding.prop ?? finding.property;
  const named = [prop && finding.value && `${prop}: ${finding.value}`, finding.value, ...[...String(finding.message ?? "").matchAll(EVIDENCE_RE)].map((m) => m[1] ?? m[2] ?? m[3])].filter((v) => typeof v === "string" && v.trim());
  const about = /^dsaf\/off-scale-([\w-]+)$/.exec(finding.ruleId)?.[1];
  const byText = textsOf(src, info);
  for (const text of named) {
    const norm = normalizeUnit(text);
    const unit = (about && byText.get(`${about}:${norm}`)) ?? byText.get(norm);
    if (unit) return textOf(src, unit);
  }
  // Two findings of a line with one message are about two places in it.
  info.told ??= new Map();
  const told = `${finding.ruleId}\0${finding.message}`;
  const n = info.told.get(told) ?? 0;
  info.told.set(told, n + 1);
  for (const word of [...named, ...named.filter((text) => text.includes(":")).map((text) => text.split(":")[0])]) {
    const place = placeOf(src, info, word, n);
    const unit = place < 0 ? undefined : unitAt(src, place);
    if (unit) return textOf(src, unit);
  }
  return textOf(src, own ?? first);
}
