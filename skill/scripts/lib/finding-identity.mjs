/**
 * What a finding is about, for finding baselines (audit-diff.mjs): by its rule (`KINDS`), the part of the source that it
 * stands on (declaration, selector, element, text, statement or JSON token), the names in its message, or its file. When
 * that is not certain, there is no answer, and never a guess from the rest of the line.
 *
 * Not part of the source text: comments of any kind, its neighbours, how the code is broken into lines, and what
 * `normalizeUnit` lists. So the identity stays the same when a formatter or a minifier runs, when a comment or a waiver is
 * added at any place, and when the code around it changes. docs/concepts.md section 7 says what is covered.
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
export const VOID_TAG_RE = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;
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

const STYLE_TAG_RE = /^(?:styled|css|keyframes|createGlobalStyle|injectGlobal)$/;
/**
 * Whether the template at `at` holds styles by its name: `css`, `keyframes`, `styled.a`, `styled(A).attrs({...})<Props>`, or
 * the value of a `css`, `sx` or `style` attribute. `s`: the script without the text of its strings.
 */
function holdsStyles(s, at) {
  const least = Math.max(0, at - MAX_TAG_LENGTH);
  let i = at;
  const back = () => {
    while (i > least && s.charCodeAt(i - 1) <= 32) i--;
    return s[i - 1];
  };
  if (back() === "{") return /(?<![\w$-])(?:css|sx|style)\s*=\s*$/.test(s.slice(Math.max(0, i - 40), i - 1));
  while (i > least) {
    const close = back();
    if (close === ")" || (close === ">" && s[i - 2] !== "=")) {
      const open = close === ")" ? "(" : "<";
      let depth = 0;
      do {
        i--;
        if (s[i] === close && (close === ")" || s[i - 1] !== "=")) depth++;
        else if (s[i] === open) depth--;
      } while (depth > 0 && i > least);
      if (depth > 0) return false;
      continue;
    }
    const end = i;
    while (i > least && /[\w$]/.test(s[i - 1])) i--;
    if (i === end) return false;
    if (STYLE_TAG_RE.test(s.slice(i, end))) return true;
    if (back() !== ".") return false;
    i--;
  }
  return false;
}

/**
 * The parts of a stylesheet, a page or a script, `{ start, end, holes?, kind? }`: sorted by start, the outer one first.
 * `comments`: takes the comments in templates, which the lexer leaves in the text. `blocks`: takes the blocks of the styles,
 * from the selector to the end, `{ start, open, end }`. `tags`: takes the tags, `{ start, end, name, by }`, see tagAt.
 * `holeEnds`: takes the `${...}` of templates, start -> end.
 */
function scanUnits(text, file, spans, comments, blocks, tags, holeEnds) {
  const units = [];
  const codeTemplates = new Map(); // those that hold styles or elements: start -> end
  // `s`: the text that is scanned, `at`: where it starts in the file. `holes`: parts that are units of their own.
  const push = (at, s, start, end, holes, kind, former) => {
    while (start < end && s.charCodeAt(start) <= 32) start++;
    while (end > start && s.charCodeAt(end - 1) <= 32) end--;
    if (start < end) units.push({ start: at + start, end: at + end, ...(holes?.length > 0 ? { holes: holes.map(([a, b]) => [at + a, at + b]) } : {}), ...(kind ? { kind } : {}), ...(former ? { former } : {}) });
  };
  /**
   * Where the declaration or selector in [start, end) begins: behind each `${mixin}` that has a line of its own, which is a part of
   * its own. `former`: both as one part, as an entry of a baseline can have it that was written before this.
   */
  const pushMixins = (at, s, start, end, former) => {
    let line = [];
    for (let i = start; ; ) {
      const from = i;
      while (i < end && s.charCodeAt(i) <= 32) i++;
      if (i >= end || s[i] === ",") return start;
      if (line.length > 0 && s.slice(from, i).includes("\n")) {
        for (const [a, b] of line) push(at, s, a, b, undefined, undefined, former);
        line = [];
        start = i;
      }
      const to = holeEnds.get(at + i);
      if (to === undefined) return start;
      line.push([i, to - at]);
      i = to - at;
    }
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
    const open = [];
    /** The part up to `i`: `isHead`, that of a block. Its start. */
    const finish = (i, isHead) => {
      const endOf = (from) => (isHead && commas.length > 0 && !/^\s*@/.test(s.slice(from, i)) ? commas : [i]);
      const former = { start: at + start, end: at + endOf(start)[0], kind: isHead ? "selector" : undefined };
      const head = pushMixins(at, s, start, i, former);
      let from = head;
      for (const end of new Set([...endOf(head), i])) {
        push(at, s, from, end, undefined, isHead ? "selector" : undefined, from === head && head !== start ? former : undefined);
        from = end + 1;
      }
      start = i + 1;
      commas = [];
      parens = [];
      return head;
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
        const head = finish(i, c === "{");
        if (c === "{") blocks.push(open[open.push({ start: at + head, open: at + i, end: at + s.length }) - 1]);
        else if (c === "}" && open.length > 0) open.pop().end = at + i;
      }
    }
    finish(s.length, false);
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
      else if (c === "<" && /[?%]/.test(s[j + 1] ?? "")) { // `<?php … ?>`, `<% … %>`
        const close = s.indexOf(`${s[j + 1]}>`, j + 2);
        if (close === -1) return -1;
        j = close + 1;
      } else if (depth === 0 && c === "<") return -1;
      else if (depth <= 0 && c === ">" && s[j - 1] !== "=") return j + 1;
    }
    return -1;
  };
  /** Whether the `<` stands right behind a name: `a<b` and `Array<string>` in code, but `Hello<img>` in a text. */
  const isJoined = (s, i) => /[\w)\]]/.test(s[i - 1] ?? " ") && !/(?<![\w$.])(?:return|default|yield|await|case|else)$/.test(s.slice(Math.max(0, i - 9), i));
  const hasTemplateCode = (s, i, end) => /<[?%]/.test(s.slice(i, end));
  /** The tag at `i`, and `by`: whether it opens (1) or closes (-1) an element. null when there is no tag. `isText`: `i` is in a text. */
  const tagAt = (s, at, i, isText = false) => {
    const known = (tag, by = tag.by) => {
      tags.push({ start: at + i, end: at + tag.end, name: tag.name ?? "", by });
      return tag;
    };
    if (s[i + 1] === "/") return known({ end: s.indexOf(">", i) + 1 || s.length, name: /^[\w.:-]*/.exec(s.slice(i + 2, i + 100))[0], by: -1 });
    if (s[i + 1] === ">") return known({ end: i + 2, by: 1 });
    if (!/[A-Za-z]/.test(s[i + 1] ?? "")) return null;
    if (!isText && isJoined(s, i)) return null;
    const end = tagEnd(s, i);
    if (end < 0) return null;
    push(at, s, i, end, undefined, "tag");
    for (let j = i + 1; j < end; j++) if (s[j] === "<") j = Math.max(j, (tagAt(s, at, j)?.end ?? 0) - 1); // an element in an attribute
    const name = /^[\w.:-]+/.exec(s.slice(i + 1, i + 100))[0];
    const isClosedHere = s[end - 2] === "/";
    return known({ end, name, by: isClosedHere || VOID_TAG_RE.test(name) ? 0 : 1 }, isClosedHere || (VOID_TAG_RE.test(name) && !/^[A-Z][a-z]/.test(name)) ? 0 : 1); // `<Link>` is a component
  };

  /**
   * The text from `start` on, and the tag at `i`, `units[n]`. An entry of a baseline can have both, and more such tags, as one part:
   * those with template code and those right behind a word were once a part of the text.
   */
  let former = { end: -1 };
  const pushText = (s, at, start, i, tag, n) => {
    if (tag.by >= 0 && units[n] && (isJoined(s, i) || hasTemplateCode(s, i, tag.end))) {
      if (at + i >= former.end) {
        const isEnd = (c, j) => (c === "<" ? /[/>]/.test(s[j + 1] ?? "") || (/[A-Za-z]/.test(s[j + 1] ?? "") && !isJoined(s, j) && !hasTemplateCode(s, j, tagEnd(s, j))) : c === "{" && bracesInText);
        let end = i + 1;
        while (end < s.length && !isEnd(s[end], end)) end++;
        former = { start: at + start, end: at + end };
      }
      units[n].former = former;
    }
    push(at, s, start, i);
  };

  /** Elements, and the text between them. */
  const page = (s, at) => {
    let start = 0;
    let codeEnd = 0; // of `{{ a<b }}`, `{% %}`, `<% %>` or `<? ?>` in the text
    for (let i = 0; i < s.length; i++) {
      if (i >= codeEnd && ((s[i] === "{" && /[{%]/.test(s[i + 1] ?? "")) || (s[i] === "<" && /[?%]/.test(s[i + 1] ?? "")))) {
        const close = s.indexOf(`${s[i + 1] === "{" ? "}" : s[i + 1]}${s[i] === "{" ? "}" : ">"}`, i + 2);
        codeEnd = close === -1 ? s.length : close;
      }
      if (s[i] === "<") {
        const known = units.length;
        const tag = tagAt(s, at, i, i >= codeEnd);
        if (!tag) continue;
        pushText(s, at, start, i, tag, known);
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
        const known = units.length;
        const tag = tagAt(s, at, i, f.open > 0);
        if (!tag || (tag.by < 0 && f.open === 0)) continue;
        if (f.open > 0) pushText(s, at, f.textFrom, i, tag, known);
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
    let bare = ""; // without the text of strings and templates, but with the code in `${...}`
    for (const [a, b] of spans) {
      const from = a + (/["'`]/.test(text[a]) ? 1 : 0);
      if (from >= bare.length && b > from) bare += text.slice(bare.length, from) + fill(text.slice(from, b - 1));
    }
    bare += text.slice(bare.length);
    for (const { start, end, holes } of templates) {
      let body = "";
      let a = start + 1;
      for (const [x, y] of holes) {
        holeEnds.set(x, y);
        body += text.slice(a, x) + fill(text.slice(x, y));
        a = y;
      }
      body += text.slice(a, end - 1);
      const isStyles = holdsStyles(bare, start);
      const isPage = !isStyles && /<[A-Za-z][^]*>/.test(body);
      // Without a name that tells: two declarations or a block. The last `;` says nothing, as a formatter adds it.
      if (!isPage && !isStyles && !(/[\w-]\s*:/.test(body) && /[;{]/.test(body.replace(/[;\s]+$/, "")))) continue;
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

/** The text without the brackets that change nothing: around a whole expression, an element, or `a && b` in an `||`. */
function unwrap(s) {
  if (!s.includes("(")) return s;
  const open = [];
  const drop = new Set();
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") open.push(i);
    else if (s[i] === ")" && open.length > 0) {
      const from = open.pop();
      const [before, after] = [s.slice(Math.max(0, from - 2), from), s.slice(i + 1, i + 3)];
      const isInOr = (before === "||" || after === "||") && !/\|\||\?|=>|,/.test(s.slice(from, i));
      const starts = /(?:^|[{([,:?=]|=>)$/.test(before) || (isInOr && before === "||") || (s[from + 1] === "<" && /[&|]$/.test(before));
      if (starts && (/^(?:$|[})\],:])/.test(after) || (isInOr && after === "||"))) drop.add(from).add(i);
    }
  }
  return drop.size > 0 ? s.split("").filter((_, i) => !drop.has(i)).join("") : s;
}

/**
 * One spelling for what formatters and minifiers write in several ways: white space around punctuation, quotes and their
 * escapes, semicolons, the last comma of a list, `/>`, `!important`, hex colours, numbers and the case of their units; in a
 * script also braces around the text of an attribute, and brackets around the one parameter of an arrow function and those
 * of `unwrap`.
 */
export const normalizeUnit = (raw) =>
  unwrap(
    normalizeSnippet(
      String(raw ?? "")
        .replace(/=\s*\{\s*("[^"\\]*"|'[^'\\]*')\s*\}/g, "=$1")
        .replace(/\(\s*([\w$]+)\s*,?\s*\)\s*=>/g, " $1 =>")
        .replace(/\\(?=["'])/g, "")
        .replace(/["';]/g, " ")
        .replace(/(?<![\w#.-])[-+]?\.?\d[\w.]*/g, (number) => number.toLowerCase())
    )
      .replace(/\s*([>+~*/|<?!&%^`])\s*/g, "$1")
      .replace(/,?\/?>/g, ">")
      .replace(/!important\b/gi, "!important")
      .replace(/#([0-9a-f])\1([0-9a-f])\2([0-9a-f])\3(?:([0-9a-f])\4)?\b/g, "#$1$2$3$4")
  );

/** A source file, prepared for `aboutOf`. `raw` has "\n" line breaks. `blocks`, `tags`, `holes`: see scanUnits. */
export function readSource(raw, file) {
  let clean = raw;
  let units = [];
  const blocks = [];
  const tags = [];
  const holes = new Map();
  if (JSON_RE.test(file)) {
    clean = scanCommentsPreservingLines(raw, false, false, { filePath: file }).cleaned;
    units = scanJson(clean);
  } else if (STYLESHEET_RE.test(file) || MARKUP_RE.test(file) || SCRIPT_RE.test(file)) {
    const { cleaned, stringSpans } = scanCommentsPreservingLines(raw, false, true, { filePath: file });
    const comments = [];
    units = scanUnits(cleaned, file, stringSpans ?? [], comments, blocks, tags, holes);
    clean = cleaned;
    for (const [a, b] of comments.sort((x, y) => y[0] - x[0])) clean = clean.slice(0, a) + blank(clean.slice(a, b)) + clean.slice(b);
  } else if (/\.md$/i.test(file)) clean = raw.replace(/<!--[^]*?-->/g, blank);
  blocks.sort((x, y) => x.start - y.start || y.end - x.end);
  for (const list of [units, blocks]) {
    let reach = 0;
    for (const u of list) u.reach = reach = Math.max(reach, u.end);
  }
  const lineStarts = [0];
  for (let i = raw.indexOf("\n"); i !== -1; i = raw.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  return { file, raw, clean, units, blocks, tags: tags.sort((x, y) => x.start - y.start), holes, lineStarts };
}

// The elements whose end tag HTML lets out: what ends one when it starts.
const ENDED_BY = Object.entries({
  p: /^(?:address|article|aside|blockquote|center|details|dialog|dir|div|dl|dd|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hgroup|hr|li|main|menu|nav|ol|p|pre|search|section|table|ul)$/,
  li: /^li$/,
  "dt|dd": /^d[dt]$/,
  option: /^opt(?:ion|group)$/,
  optgroup: /^optgroup$/,
  "td|th": /^(?:t[dhr]|tbody|tfoot|thead)$/,
  tr: /^(?:tr|tbody|tfoot|thead)$/,
  "thead|tbody|tfoot|colgroup|caption": /^(?:tbody|tfoot|thead)$/,
}).reduce((map, [names, by]) => names.split("|").reduce((all, name) => all.set(name, by), map), new Map());
const ENDS_INSIDE_RE = /^(?:ul|ol|menu|dl|table|td|th|caption|select|template|button|object|svg|html|body)$/;
/**
 * The elements of the file, start of the tag -> `{ name, from, to }`: its content. Without an end tag that is the content up to
 * where HTML ends the element, or for one that HTML does not end the text up to the next tag.
 */
export function elementsOf(src) {
  if (src.elements) return src.elements;
  src.elements = new Map();
  const isHtml = MARKUP_RE.test(src.file) && !/\.mdx$/i.test(src.file);
  const open = [];
  const same = (name) => (isHtml ? name.toLowerCase() : name);
  /** Ends the elements from `open[i]` on. */
  const endFrom = (i, to, hasEndTag) => {
    for (const [n, one] of open.splice(i).entries()) {
      const isEnded = (n === 0 && hasEndTag) || (isHtml && ENDED_BY.has(one.key));
      while (!isEnded && src.tags[one.next]?.start < one.from) one.next++;
      src.elements.set(one.start, { name: one.name, from: one.from, to: isEnded ? to : Math.min(to, src.tags[one.next]?.start ?? to) });
    }
  };
  for (const [i, { start, end, name, by }] of src.tags.entries()) {
    const key = same(name);
    if (by < 0) {
      const at = open.findLastIndex((one) => one.key === key);
      if (at !== -1) endFrom(at, start, true);
      continue;
    }
    for (let n = open.length - 1; isHtml && n >= 0; n--) {
      if (ENDED_BY.get(open[n].key)?.test(key)) endFrom(n, start, false);
      else if (ENDS_INSIDE_RE.test(open[n].key)) break;
    }
    if (by === 0) src.elements.set(start, { name, from: end, to: end });
    else open.push({ key, name, start, from: end, next: i + 1 });
  }
  endFrom(0, src.clean.length, false);
  return src.elements;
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

// What a finding is about, by rule. A finding of the file scan or the token scan (custom rules too) has its place in the
// source, line and column: "place". For the other rules, one kind each:
//   "token"    a token in a JSON file with its value, or a line of a Markdown file, and the names in the message (`namesIn`)
//   "comment"  the comment on the line, and the rule that it names
//   "file"     the file, and the subject that the expression finds in the message; at most one finding for each subject. `former`:
//              the one that an entry can have from before
//   "project"  the scanned directory; at most one finding in a run
//   "browser"  the element that the browser audit names (audit-diff.mjs)
//   "message"  its message and its file (`messageText`). tests/rules/identity.mjs has the reason for each: a message with a count
//              or a list in it changes when a part of the finding is fixed.
const of = (kind, ids, extra) => ids.split(" ").map((id) => [`dsaf/${id}`, { kind, ...extra }]);
const KINDS = new Map([
  ...of("token", "dtcg-circular-ref dtcg-unresolved-ref dtcg-contrast-fail dtcg-contrast-possible dtcg-invalid-color dtcg-invalid-dimension dtcg-type-mismatch dtcg-invalid-font-weight dtcg-invalid-composite dtcg-missing-type dtcg-legacy-key dtcg-invalid-name token-syntax-contrast token-skeleton-contrast token-cvd-indistinct token-grade-contrast"),
  ...of("token", "design-md-contrast-fail design-md-broken-ref design-md-token-like-ignored design-md-missing-primary design-md-invalid-color design-md-duplicate-key design-md-unquoted-hex design-md-orphan-token design-md-section-order"),
  ...of("comment", "waiver-malformed waiver-reason-weak floor-waiver-rejected unused-ignore"),
  ...of("place", "motion-raw-timing deprecated-prop-used"),
  ...of("file", "component-parity-gap bilingual-parity-gap", { subject: /^(?:Component|Locale) '([^']+)'/ }),
  ...of("file", "optional-peer-leak", { subject: /peerDependency '([^']+)'/ }),
  ...of("file", "design-md-incomplete", { subject: /skips it\): (Missing design-intent section: .+?|.+?)(?:: |\.$)/, worse: ["Dark palette missing keys", "Missing Light/Dark color mode parity"] }),
  ...of("file", "duplicate-animation-lib", { former: /\(([^()]+)\)/ }),
  ...of("file", "waiver-expired", { subject: /^Waiver for (.+? expired on \S+)/ }),
  ...of("file", "ci-soft-skip", { subject: /^Skipped check '(.+?)':/ }),
  ...of("file", "regression-detected rsc-barrel-use-client bundle-gzip-budget llms-txt-missing manifest-coverage-gap a11y-document-title a11y-landmark-main"),
  ...of("project", "adoption-low story-coverage-gap"),
  ...of("browser", "runtime-check-failed runtime-disabled-hover runtime-modal-stack runtime-forced-colors runtime-focus-obscured runtime-label-in-name runtime-pointer-cancellation runtime-wai-aria-fail runtime-broken-image runtime-script-error runtime-disabled-cursor runtime-focus-pixel-fail runtime-text-spacing-clip runtime-zoom-200-clip runtime-ios-input-zoom runtime-dark-light-patch runtime-theme-scope-leak runtime-diacritic-clip runtime-invalid-disabled-distinction runtime-zero-js-fail runtime-reflow-400-overflow runtime-table-headers runtime-overflow runtime-layout-clip runtime-target-size runtime-contrast runtime-focus-leak runtime-keyboard-trap runtime-disabled-contrast runtime-covered-text runtime-rtl runtime-shell-contract runtime-interaction-fail runtime-screenshot-diff runtime-wiring-diff"),
  ...of("browser", "brand-drift-fail multipage-inconsistency slop-ai-tell craft-gray-on-color craft-concentric-radius craft-control-rhythm craft-cramped-padding craft-tight-leading craft-line-length craft-heading-skip craft-tiny-text craft-text-occlusion craft-clipped-overflow craft-heading-orphan craft-justified-text craft-all-caps-body craft-edge-flush craft-accent-area-budget"),
  ...of("message", "registry-schema-invalid waiver-receipt-drift provenance-stale new-drift-finding policy-changed"),
]);
/** The kind of a rule. `isScanRule`: a rule of the file or token scan, or a custom rule. undefined: nobody has decided. */
export const identityKindOf = (ruleId, isScanRule) => KINDS.get(ruleId) ?? (isScanRule ? { kind: "place" } : undefined);

// dsaf/css-proliferation counts the values of a project, and names the place of the first one.
const TOTAL_RE = /^High (.+?) proliferation:/;

/**
 * What the message of a token finding names, never a ratio: `names`, both tokens of a pair, or a token and its target;
 * `mode`, the theme; `sub`, the part of a typography value. `all`: these in one list.
 */
function namesIn(message) {
  const pair = /\(([^()]*)\): (\S.*?) on (\S.*?) = [\d.]+:1/.exec(message);
  if (pair) {
    const [fg, bg, mode] = [pair[2], pair[3], pair[1]].map((name) => name.replace(/\s*\(#[^)]*\)/g, "").replace(/'/g, ""));
    return { names: [fg, bg], mode, sub: "", all: [fg, bg, mode] };
  }
  const possible = /^Possible contrast pair: (.+?) is below /.exec(message);
  if (possible) return { names: [possible[1]], mode: "", sub: "", all: [possible[1]] };
  const names = [...message.matchAll(/'([^']+)'/g)].slice(0, 2).map((m) => m[1]);
  const inMode = /\(mode ([^()]*)\)|\(([^()]*)\): '| in (\S+) mode\b/.exec(message);
  const mode = inMode?.[1] ?? inMode?.[2] ?? inMode?.[3] ?? "";
  const sub = /\(typography ([^()]*)\)/.exec(message)?.[1] ?? "";
  return { names, mode, sub, all: names.length > 0 ? [...names, mode, sub] : [] };
}

/** The message, without where in a list or a text something is: a fix or a new entry above it changes that. */
export const messageText = (message) =>
  message.replace(/\b(items|files|waivers)\[\d+\]/g, "$1[]").replace(/\(\d+ bytes\)/g, "").replace(/(\bInvalid (?:JSON\b|provenance comment header)[^:]*): .*/s, "$1");

/** Where a line starts and ends in the file, or null. */
function lineAt(src, line) {
  const start = src.lineStarts[line - 1];
  return start === undefined ? null : { start, end: line < src.lineStarts.length ? src.lineStarts[line] - 1 : src.raw.length };
}

/**
 * The waiver comments on a line, by the rule that they name ("" for one that names none or several), and `all` comments, for a
 * finding that names no rule of these. The same text counts once. `former`: the line from its first to its last comment.
 */
function commentsOn(src, { start, end }) {
  src.comments ??= new Map(); // one line can hold all findings of a minified file
  if (src.comments.has(start)) return src.comments.get(start);
  const isComment = (i) => src.raw[i] !== src.clean[i];
  const textOf = (raw) => normalizeUnit(raw.replace(/\/\*|\*\//g, " "));
  const [all, byRule, abouts] = [new Set(), new Map(), new Map()];
  let [first, last] = [-1, start];
  for (let i = start; i < end; i++) {
    if (!isComment(i)) continue;
    const from = i;
    for (; i < end && (isComment(i) || /\s/.test(src.raw[i])); i++) if (isComment(i)) last = i + 1;
    if (first < 0) first = from;
    for (const raw of src.raw.slice(from, last).split(/(?<=\*\/|-->)/)) {
      const text = textOf(raw);
      if (!text) continue;
      all.add(text);
      if (!/dsaf-ignore/i.test(raw)) continue;
      const rule = (/dsaf-ignore\s+(?:dsaf\/)?([a-z0-9/_-]+)(?=\s*(?:--|\*\/|$))/i.exec(raw)?.[1] ?? "").toLowerCase();
      if (!byRule.has(rule)) byRule.set(rule, new Set());
      byRule.get(rule).add(text);
    }
  }
  const comments = { all, byRule, abouts, former: first < 0 ? "" : textOf(src.raw.slice(first, last)) };
  src.comments.set(start, comments);
  return comments;
}

/**
 * The part of the file that a finding stands on: the innermost one at its column, in a script one that says something, not
 * a bare word or number in brackets. Without a column only a line with a single part tells. null when it is in a comment or
 * in a part of its own that says nothing: then nobody knows what the finding stands on.
 */
function unitUnder(src, finding, line) {
  if (!Number.isInteger(finding.column) || finding.column < 1) {
    src.single ??= new Map(); // one line can hold all findings of a minified file
    if (!src.single.has(line.start)) {
      const text = src.clean.slice(line.start, line.end);
      const from = line.start + text.length - text.trimStart().length;
      const units = text.trim() ? unitsIn(src.units, from, line.start + text.trimEnd().length) : [];
      src.single.set(line.start, units.length === 1 ? units[0] : null);
    }
    return src.single.get(line.start);
  }
  const at = line.start + finding.column - 1;
  if (at >= line.end || src.raw[at] !== src.clean[at]) return null;
  const unit = unitsIn(src.units, at, at + 1).findLast((u) => /["':=]/.test(textOf(src, u)) || u.kind === "tag" || !SCRIPT_RE.test(src.file));
  return unit && !unit.holes?.some(([a, b]) => at >= a && at < b) ? unit : null;
}

/** The path of a token in a message: `space > md` for an invalid name, and an opacity behind it in "color.text @ 0.9 pulse". */
const pathOf = (name) => name.replaceAll(" > ", ".").replace(/ @ .*/, "");

/**
 * The token of a JSON file that a finding names first, when it stands on the line of the finding; for one that the file does not
 * write out (`$extends`) the group that it is in. A finding can name the theme in front of the path: "light.color.text".
 */
function tokenOf(src, names, line) {
  src.byPath ??= new Map(src.units.map((u) => [u.path, u]).reverse());
  const path = pathOf(names[0]);
  const isHere = (unit) => unit && unit.start < line.end && unit.end > line.start;
  const own = src.byPath.get(path) ?? src.byPath.get(path.slice(path.indexOf(".") + 1));
  if (own) return isHere(own) ? own : null;
  for (const start of [path, path.replace(THEME_RE, "")]) {
    for (let at = start; at.includes("."); ) {
      at = at.slice(0, at.lastIndexOf("."));
      if (isHere(src.byPath.get(at))) return src.byPath.get(at);
    }
  }
  return null;
}

// The scan puts the theme of a file named light or dark in front of its tokens, and calls the light theme "default" while there
// is no dark one. So neither is a part of what a finding is about: the name of a file, or a new theme, would change it.
const THEME_RE = /^(?:light|dark)\./i;
const EXTENSION_MODE_RE = /^(.+)\.\$?extensions\.(?:(?:com\.figma|org\.designtokens)\.)?modes?\.([^.]+)$/i;

/** What a finding of a JSON token is about: the token with the value that is wrong, and the other names in the message. */
function tokenAbout(src, finding, message, line) {
  const { names, mode, sub, all } = namesIn(message);
  const isNamed = /^dark$/i.test(mode) && /^dark\./i.test(names[0]);
  const theme = isNamed || /^(?:default|light)$/i.test(mode) ? "" : mode;
  const others = names.map((name) => name.replace(THEME_RE, ""));
  const unit = tokenOf(src, names, line);
  if (!unit) {
    const told = names.reduce((text, name, i) => text.replaceAll(name, others[i]), messageText(message).replace(`(${mode})`, `(${theme})`));
    return { text: ["token", "", normalizeUnit(told)].join("\0") };
  }
  const own = normalizeUnit(textOf(src, unit));
  const former = pathOf(names[0]).endsWith(unit.path) ? ["token", own, ...all].join("\0") : undefined; // not the group of the token
  // One finding for all that is wrong in the value: the number is in `defectCount`.
  if (/^Invalid \S+ composite on /.test(message)) return { text: ["token", unit.path, others[0], theme].join("\0"), unit: own, former };
  // An alias is known by its target. The value can have several.
  if (/^dsaf\/dtcg-(?:unresolved|circular)-ref$/.test(finding.ruleId)) return { text: ["token", unit.path, ...others].join("\0"), unit: own, former };
  if (!src.byMode) {
    src.byMode = new Map();
    for (const u of src.units) {
      const [, path, name] = EXTENSION_MODE_RE.exec(u.path ?? "") ?? [];
      if (path) src.byMode.set(`${path}\0${name.toLowerCase()}`, u);
    }
  }
  const inMode = src.byMode.get(`${unit.path}\0${mode.toLowerCase()}`);
  const value = (inMode ? [`${inMode.path}.${sub}`, inMode.path] : [`${unit.path}.$value.${sub}`, `${unit.path}.value.${sub}`, `${unit.path}.$root`]).map((path) => src.byPath.get(path)).find(Boolean) ?? unit;
  return { text: ["token", normalizeUnit(textOf(src, value)), ...others, theme, sub].join("\0"), unit: own, former };
}

/**
 * What a finding is about: `text`, and `unit`, the part of its file that it stands on (normalised), when it has one. null
 * when that is not certain, so that the finding is known by its message and file alone. `part`: the entry of `src.units` for
 * `unit`. `former`: the `text` that a baseline can have from before a `${mixin}` in front of it, or a tag with
 * template code in it, was a part of its own, or from before a token was told from its theme, or a comment from the others. `worse`: the `text` of what the
 * finding was when it was worse; that entry answers for it, and not the other way round.
 * `src`: its file, or null.
 */
export function aboutOf(src, finding, { kind, subject, worse, former: wasSubject } = {}) {
  const message = String(finding.message ?? "");
  const known = (unit, ...names) => ({ text: [kind, unit, ...names].join("\0"), unit });
  if (kind === "project") return { text: kind };
  if (kind === "file") {
    const name = subject ? subject.exec(message)?.[1] : "";
    const formerName = wasSubject?.exec(message)?.[1];
    return name === undefined ? null : { text: `${kind}\0${name}`, ...(formerName ? { former: `${kind}\0${formerName}` } : {}), ...(worse?.[0] === name ? { worse: `${kind}\0${worse[1]}` } : {}) };
  }
  const total = finding.ruleId === "dsaf/css-proliferation" && TOTAL_RE.exec(message);
  if (total) return { text: `total\0${total[1]}`, isTotal: true };
  const line = src && Number.isInteger(finding.line) ? lineAt(src, finding.line) : null;
  if (!line) return null;
  if (kind === "comment") {
    const { all, byRule, abouts, former } = commentsOn(src, line);
    if (!former) return null;
    const name = namesIn(message).all[0] ?? "";
    if (!abouts.has(name)) {
      const comment = [...(byRule.get(name.replace(/^dsaf\//, "").toLowerCase()) ?? all)].join(" ");
      abouts.set(name, { text: [kind, comment, name].join("\0"), former: [kind, former, name].join("\0") });
    }
    return abouts.get(name);
  }
  if (kind === "token") {
    const { all, names, mode, sub } = namesIn(message);
    if (names.length === 0) return null;
    if (JSON_RE.test(src.file)) return tokenAbout(src, finding, message, line);
    const text = normalizeUnit(src.clean.slice(line.start, line.end));
    const theme = /^(?:default|light)$/i.test(mode) ? "" : mode;
    return text ? { text: [kind, text, ...names, theme, sub].join("\0"), former: [kind, text, ...all].join("\0") } : null;
  }
  if (kind !== "place") return null;
  const unit = unitUnder(src, finding, line);
  // One attribute can hold many utilities, and the theme decides which of them work.
  const names = finding.ruleId === "dsaf/tailwind-theme-contract" ? [/`([^`]+)`/.exec(message)?.[1] ?? ""] : [];
  const former = unit?.former && known((unit.former.known ??= normalizeUnit(textOf(src, unit.former))), ...names).text;
  return unit && { ...known(normalizeUnit(textOf(src, unit)), ...names), part: unit, ...(former ? { former } : {}) };
}

/** What `aboutOf` says of a place with this text alone. */
export const placeText = (unit) => `place\0${unit}`;

/** The parts of the file, by their normalised text. */
export function unitsByText(src) {
  if (!src.byText) {
    src.byText = new Map();
    for (const unit of src.units) {
      const text = normalizeUnit(textOf(src, unit));
      if (!src.byText.has(text)) src.byText.set(text, []);
      src.byText.get(text).push(unit);
    }
  }
  return src.byText;
}
