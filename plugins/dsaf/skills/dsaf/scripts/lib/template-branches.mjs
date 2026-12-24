/**
 * The branches of a server template (Jinja, Django, Twig, Liquid, Handlebars, Mustache, Go, ERB, EJS, PHP) and the ways through
 * a page. A way is one answer to every condition of the page: a chain of branches (`if`, `elif`, `else`; `case`; `a ? 'x' : 'y'`)
 * takes the first one whose condition holds, and a condition has the same answer wherever it is written.
 */
import { CODE_PART_RE, TEMPLATE_TAG_RE } from "./source-lexer.mjs";
import { holds, parseCondition, valuesToTry } from "./render-conditions.mjs";

/** With more ways than this, not each one is read: see readWays. */
const MAX_WAYS = 16;
const MAX_TRIES = 512; // of a search for answers
const MAX_ARMS = 100; // of a chain before a branch that is searched for
const MAX_READS = 5000; // of answers in one search: a try at the end of a long chain reads all of it
const MAX_WORK = 100_000; // searches for the ways of a page
const MAX_LEFT_READS = 2_000_000; // of answers, for the branches that the first MAX_WAYS texts do not show
const MAX_LEFT_CHARS = 1_000_000; // in the texts for these, when they are more than MAX_WAYS
const MAX_DEPTH = 50;
const MAX_WRITER_LENGTH = 2000;

const TAG_START_RE = /^(?:\{%|\{\{\{?|<%|<\?(?:php\b|=)?)[-+~_=]?/i;
const TAG_END_RE = /[-+~_]?(?:%\}|\}\}\}?|[%?]>)$/;
const blank = (text) => text.replace(/[^\n]/g, " ");

// What a tag does, as a list of steps: { open, word, tests, isLoose, subject, labels }, { arm, tests, labels, canFall }, { close }
// or { leave }. `tests` is a list of [condition, is it true or false]; none means always. `isLoose`: a loop or a section, which
// counts as there unless its place, what is around it, or a style sheet also asks whether it is. `isInLoop`: the statement of a loop
// without braces.
const iterableOf = (text) => (text.includes(";") ? text : text.replace(/^[\s\S]*?(?:\sin\s|:=)|\s+as\s[\s\S]*$/g, "")).trim();
/** `'a', 'b' or 'c'` of a `when`. */
const labelsOf = (text) => {
  const labels = [""];
  for (const [part] of text.matchAll(/"[^"]*"|'[^']*'|\([^()]*\)|[\w$.]+|[\s\S]/g)) {
    if (part === "," || part === "or") labels.push("");
    else labels[labels.length - 1] += part;
  }
  return labels.map((label) => label.trim()).filter(Boolean);
};
const testsOf = (word, text) => [[/^ifn?(?:ot)?equal$/.test(word) ? `eq ${text}` : text, word !== "unless" && word !== "ifnotequal"]];

function stepsOfMarkup(tag, at) {
  const [, mark, word, rest] = /^([#^/]?)\s*([^\s"'(]*)([\s\S]*)$/.exec(tag.replace(TAG_START_RE, "").replace(TAG_END_RE, "").trim());
  const text = rest.replace(/\s+as\s*\|[^|]*\|\s*$/, "").trim();
  const open = (tests, more) => [{ open: true, word, tests, ...more }];
  const arm = (tests, labels) => [{ arm: true, tests, labels }];
  if (mark === "/") return [{ close: true }];
  if (mark === "^" && word) return open([[word === "if" ? text : `${word} ${text}`, false]]);
  if (word === "else" || mark === "^") {
    const [, test = "", args = text] = /^(if|unless|with)\s+([\s\S]*)$/.exec(text) ?? [];
    return arm(args ? testsOf(test, args) : []);
  }
  if (/^(?:if|unless|ifequal|ifnotequal)$/.test(word)) return open(testsOf(word, text));
  if (/^(?:for|foreach|each|range|while|tablerow)$/.test(word)) return open([[iterableOf(text), true]], { isLoose: true });
  if (tag[1] === "%") {
    if (/^(?:elif|elsif|elseif)$/.test(word)) return arm(testsOf("if", text));
    if (word === "empty" || word === "default") return arm([]);
    if (word === "when") return arm([], labelsOf(text));
    // `{% case x %}` opens the block in Liquid, and is a branch of `{% switch x %}` in Nunjucks.
    if (word === "case" || word === "switch") return open([], { word: "switch", subject: text, hasCases: word === "switch", labels: word === "case" ? [text] : undefined });
    if (word === "ifchanged") return open([[`ifchanged ${at}`, true]]);
    if (word === "with") return open([]);
    return /^end(?:if|ifequal|ifnotequal|ifchanged|unless|for|foreach|while|case|switch|with|tablerow)?$/.test(word) ? [{ close: true }] : [];
  }
  if (word === "end") return [{ close: true }];
  if (word === "define" || word === "block") return open([]);
  if (word === "with") return open([[text.replace(/^\$\w+\s*:=/, "").trim(), true]]);
  if (mark !== "#") return [];
  if (word === "switch") return open([], { word: "", subject: text });
  if (word === "case") return open([], { isCase: true, labels: text.match(/"[^"]*"|'[^']*'|\([^()]*\)|[^\s"'(]+/g) ?? [text] });
  // `{{#user}}` can be a condition or a loop; `{{#eq a "b"}}` and `{{#ifCond a b}}` are conditions.
  return open([[`${word} ${text}`, true]], { isLoose: !(text && /^(?:if\w+|eq|neq?|[gl]te?|and|or|not)$/i.test(word)) });
}

/** The code of a tag at the same offsets: `text` without comments, `mask` with nothing in the strings, `pairs` of brackets. */
function readCode(tag) {
  const start = TAG_START_RE.exec(tag)[0].length;
  const code = " ".repeat(start) + tag.slice(start).replace(TAG_END_RE, (end) => " ".repeat(end.length));
  const text = code.replace(CODE_PART_RE, (part) => (/^["']/.test(part) ? part : blank(part)));
  const mask = text.replace(CODE_PART_RE, (part) => part[0] + "\u0001".repeat(part.length - 2) + part[0]);
  const pairs = new Map(); // place of a bracket -> place of the other one
  const open = [];
  for (let k = 0; k < mask.length; k++) {
    if (/[([{]/.test(mask[k])) open.push(k);
    else if (open.length > 0 && /[)\]}]/.test(mask[k]) && ")]}"["([{".indexOf(mask[open.at(-1)])] === mask[k]) pairs.set(open.pop(), k);
  }
  return { text, mask, pairs };
}

/**
 * The steps of a PHP, ERB or EJS tag, statement by statement. What the tag opens and closes itself is not among them. A step that
 * opens a block has the place `at` of its statement in the tag and its `head`, the code up to the block without its strings.
 */
function stepsOfCode(tag) {
  const isPhp = tag[1] === "?";
  const { text, mask, pairs } = readCode(tag);
  const isRuby = !isPhp && (!mask.includes(";") || /\bend\b/.test(mask));
  const steps = [];
  let from = 0; // the start of the statement
  let loopBefore = -1; // the end of a loop without braces: `foreach ($a as $b) if ($b) {`
  const open = (to, step) => {
    steps.push({ open: true, at: from, head: mask.slice(from, to), ...(loopBefore !== -1 && skip(loopBefore) === from ? { isInLoop: true } : {}), ...step });
    loopBefore = -1;
  };
  const close = () => {
    const own = steps.findLastIndex((s) => s.open);
    if (own === -1) steps.push({ close: true });
    else steps.length = own;
  };
  const skip = (at) => at + /^\s*/.exec(mask.slice(at))[0].length;
  // The end of a line of Ruby. `if a &&` goes on in the next one.
  const lineEnd = (at) => {
    const re = /;|\n|\bthen\b/g;
    re.lastIndex = at;
    let m = re.exec(mask);
    while (m?.[0] === "\n" && /(?:&&|\|\||,|\band|\bor|\bnot)\s*$/.test(mask.slice(Math.max(at, m.index - 40), m.index))) m = re.exec(mask);
    return m ? m.index + m[0].length : mask.length;
  };
  // `if (a) {`, `if ($a):`, `if a then`, `while a do`: returns where to go on.
  const head = (word, end) => {
    const add = (cond, to) => {
      if (/^els/.test(word)) steps.push({ arm: true, tests: [[cond, true]] });
      else if (word === "switch") open(to, { word, tests: [], subject: cond });
      else if (word === "if" || word === "unless") open(to, { word, tests: [[cond, word === "if"]] });
      else open(to, { word, tests: [[iterableOf(cond), word !== "until"]], isLoose: true });
    };
    const start = skip(end);
    if (pairs.has(start)) {
      const stop = pairs.get(start);
      const after = skip(stop + 1);
      if (mask[after] === "{" || (isPhp && mask[after] === ":")) {
        add(text.slice(start + 1, stop), after);
        return after + 1;
      }
      // One statement without braces, there or in the next line. Ruby goes on with an operator: `if (a) && b`.
      if (isPhp || /^[^\S\n]*(?!(?:and|or|then|do)\b)[$@\w]/.test(mask.slice(stop + 1)) || (!isRuby && after < mask.length && mask.slice(stop, after).includes("\n"))) {
        if (/^(?:for|foreach|while)$/.test(word)) loopBefore = stop + 1;
        return stop + 1;
      }
    }
    if (isPhp) return end;
    const stop = lineEnd(end);
    add(text.slice(start, stop).replace(/(?:\b(?:then|do)|;)\s*$/, "").trim(), stop);
    return stop;
  };
  const statement = (word, end) => {
    const after = skip(end);
    if (word === "else" && /^if\b/i.test(mask.slice(after, after + 3))) return head("elseif", after + 2);
    if (/^(?:if|unless|elsif|elseif|while|until|for|foreach|switch)$/.test(word)) return head(word, end);
    if (word === "else") {
      if (after === mask.length || /[:{;]/.test(mask[after]) || mask.slice(end, after).includes("\n")) steps.push({ arm: true, tests: [] });
      return /[:{]/.test(mask[after] ?? "") ? after + 1 : end;
    }
    if (word === "default" && mask[after] === ":") {
      steps.push({ arm: true, tests: [], canFall: true });
      return after + 1;
    }
    const label = word === "case" ? /^(?:[^:;{}\n?]|::|\?(?!\s*:)[^:;{}\n]*:)*(?:(?<![\s(,[]):(?!:)|:(?![:\w]))/.exec(mask.slice(end))?.[0].length : 0;
    if (label) {
      steps.push({ arm: true, tests: [], labels: [text.slice(end, end + label - 1).trim()], canFall: true });
      return end + label;
    }
    if (!isPhp && (/^(?:case|when|begin)$/.test(word) || (word === "def" && /^\s+\w[^=\n]*(?:$|\n)/.test(mask.slice(end))))) {
      const when = word === "case" ? /\bwhen\b/.exec(mask.slice(end, lineEnd(end))) : null;
      const stop = when ? end + when.index : lineEnd(end);
      const rest = text.slice(end, stop).replace(/(?:\bthen|;)\s*$/, "").trim();
      if (word === "when") steps.push({ arm: true, tests: [], labels: labelsOf(rest) });
      else open(stop, { word: word === "case" ? "switch" : "{", tests: [], subject: rest });
      return stop;
    }
    if (/^end(?:if|for|foreach|while|switch|declare)?$/.test(word) && !/[(=:]/.test(mask[after] ?? "")) close();
    else if (/^(?:break|return|continue|exit|die)$/.test(word)) steps.push({ leave: true });
    return end;
  };
  // Ruby: `x = if a`, and the `end` of `x = if a then 1 else 2 end`.
  const isStatementInside = (word, at) => {
    const before = mask.slice(Math.max(0, at - 20), at);
    if (word === "end") return steps.some((s) => s.open) && !/(?:[-+*/%=<>&?:,!.]|\b(?:let|var|const|return))\s*$/.test(before);
    return /^(?:if|unless|case|begin)$/.test(word) && /=\s*$/.test(before);
  };
  const wordRe = /[$@]?[A-Za-z_][\w$]*/y;
  let isStart = true;
  for (let pos = skip(0), at = 0; pos < mask.length; at = pos, pos = skip(pos), isStart ||= mask.slice(at, pos).includes("\n")) {
    const c = mask[pos];
    const wasStart = isStart;
    if (wasStart) from = pos;
    wordRe.lastIndex = pos;
    const word = wordRe.exec(mask)?.[0].toLowerCase();
    isStart = c === ";" || c === "}" || c === "{";
    if (c === "}") {
      // The `}` of `} else {` belongs to the branch.
      if (!/^\s*else/i.test(mask.slice(pos + 1, pos + 200))) close();
      pos++;
    } else if (c === "{" || (word === "do" && !isPhp && /^do\s*(?:\|[^|\n]*\|)?\s*(?:$|[;\n])/.test(mask.slice(pos, pos + 500)))) {
      const [, items] = /([@$\w.]+)\.(?:each\w*|forEach|map|flatMap)\b/.exec(text.slice(from, pos)) ?? [];
      pos += /^(?:\{|do)\s*(?:\|[^|\n]*\|)?/.exec(mask.slice(pos, pos + 500))[0].length;
      open(pos, { word: "{", tests: items ? [[items, true]] : [], isLoose: true });
      isStart = true;
    } else if (pairs.has(pos)) pos = pairs.get(pos) + 1;
    else if (!word) pos++;
    else if (!wasStart && !(!isPhp && isStatementInside(word, pos))) pos += word.length;
    else {
      const end = statement(word, pos + word.length);
      isStart = end > pos + word.length || word === "end";
      pos = end;
    }
  }
  return steps;
}

// A string that a tag writes: alone, in a branch of `a ? 'x' : 'y'` or `'x' if a else 'y'`. Not the default in `c ?: 'x'`.
const WRITTEN_STRING_RE = /(?<=(?:^|(?<!\?)[?:]|\b(?:else|then|echo|return))\s*)(?:"([^"\\]*)"|'([^'\\]*)')(?=\s*(?:$|[:;)]|(?:if|else)\b))/g;
const WRITER_MARK_RE = /\?(?!\s*[?:.])|[:;()[\]{}]|(?<![\w$.])(?:if|else|then|end)(?![\w$])/gi;
/** The strings that a tag writes, as chains with a branch for each: `a ? 'x' : 'y'`, `'x' if a else 'y'`, `if (a) echo 'x';`. */
function writtenStrings(tag, at) {
  const from = /^(?:\{\{|\{%|<%[=-]?|<\?(?:php\b|=)?)[-~]?/i.exec(tag)[0].length;
  const strings = new Map(); // place of the opening quote -> the branch
  for (const m of tag.slice(from).replace(/[-~]?(?:\}\}|[%?]>|%\})$/, "").matchAll(WRITTEN_STRING_RE)) {
    strings.set(from + m.index, { from: at + from + m.index + 1, to: at + from + m.index + m[0].length - 1, nodes: [], tests: [] });
  }
  const chains = [];
  if (strings.size === 0) return { strings: [], chains, isAlways: !/["'\x60]/.test(tag) };
  const all = [...strings.values()];
  if (tag.length <= MAX_WRITER_LENGTH) readWriter(tag, strings, chains);
  // What could not be read: one of the strings at a time.
  const rest = [...strings.values()];
  const of = tag.replace(/\s+/g, " ");
  if (rest.length > 0) chains.push({ arms: rest.map((arm, i) => (i < rest.length - 1 ? { ...arm, choice: { of, op: "===", lit: i } } : arm)) });
  return { strings: all, chains, isAlways: rest.length === 0 && chains.every(({ arms }) => arms.every((arm) => arm.tests.length === 0)) };
}
/** Moves the strings whose conditions it can read from `strings` to `chains`. */
function readWriter(tag, strings, chains) {
  const { text, mask, pairs } = readCode(tag);
  const marks = []; // { k, t, depth }
  let depth = 0;
  for (const { 0: t, index: k } of mask.matchAll(WRITER_MARK_RE)) {
    if (/[)\]}]/.test(t)) depth = Math.max(0, depth - 1);
    else marks.push({ k, t: t.toLowerCase(), depth });
    if (/[([{]/.test(t)) depth++;
  }
  // The marks from `a` to `b` that are not in brackets there.
  const marksIn = (a, b, t) => {
    const found = marks.filter((m) => m.k >= a && m.k < b);
    const least = Math.min(...found.map((m) => m.depth));
    return found.filter((m) => m.depth === least && t.includes(m.t));
  };
  const skip = (k) => k + /^[\s;]*/.exec(mask.slice(k))[0].length;
  const newChain = () => chains[chains.push({ arms: [] }) - 1];
  const value = (a, b, tests, chain) => {
    while (a < b && /\s/.test(mask[a])) a++;
    while (b > a && /\s/.test(mask[b - 1])) b--;
    if (a >= b) return;
    if (pairs.get(a) === b - 1) return value(a + 1, b - 1, tests, chain);
    if (strings.has(a) && mask.indexOf(mask[a], a + 1) === b - 1) {
      (chain ?? newChain()).arms.push({ ...strings.get(a), tests });
      strings.delete(a);
      return;
    }
    const split = (cond, yes, no) => {
      const own = chain ?? newChain();
      value(...yes, [...tests, [cond, true]], own);
      if (no) value(...no, [...tests, [cond, false]], own);
    };
    const open = [];
    let ternary = null;
    for (const m of marksIn(a, b, "?:")) {
      if (m.t === "?") open.push(m.k);
      else if (open.length > 0 && open[0] === (ternary = [open.pop(), m.k])[0]) break;
    }
    if (ternary) return split(text.slice(a, ternary[0]).trim(), [ternary[0] + 1, ternary[1]], [ternary[1] + 1, b]);
    const test = marksIn(a, b, ["if"]).find((m) => m.k > a)?.k;
    if (test) {
      const no = marksIn(test, b, ["else"])[0]?.k;
      return split(text.slice(test + 2, no ?? b).trim(), [a, test], no && [no + 4, b]);
    }
    for (const m of marksIn(a, b, "(")) if (pairs.has(m.k)) value(m.k + 1, pairs.get(m.k), tests);
  };
  // `echo a;`, `if (a) echo b; else echo c;`, `if a then b else c end`
  const statements = (from, b, tests, chain) => {
    for (let a = skip(from); a < b; a = skip(a)) {
      if (!/^if\b/i.test(mask.slice(a, a + 3))) {
        const end = marksIn(a, b, ";")[0]?.k ?? b;
        value(a + (/^(?:echo|print|return)\b/i.exec(mask.slice(a, a + 8))?.[0].length ?? 0), end, tests, chain);
        a = end + 1;
        continue;
      }
      const then = marksIn(a, b, ["then"])[0]?.k;
      const start = skip(a + 2);
      if (!then && !pairs.has(start)) return;
      const cond = text.slice(start, then ?? pairs.get(start) + 1).trim();
      // The statement or the block from `k`, and where it ends.
      const body = (k) => {
        k += /^\s*:?\s*/.exec(mask.slice(k))[0].length;
        if (mask[k] === "{" && pairs.has(k)) return [k + 1, pairs.get(k), pairs.get(k) + 1];
        const end = /^if\b/i.test(mask.slice(k, k + 3)) ? b : (marksIn(k, b, then ? ["else", "end"] : ";")[0]?.k ?? b);
        return [k, end, end];
      };
      const own = chain ?? newChain();
      const [yes, yesEnd, rest] = body(then ? then + 4 : pairs.get(start) + 1);
      statements(yes, yesEnd, [...tests, [cond, true]], own);
      a = skip(rest);
      if (/^else/i.test(mask.slice(a, a + 4))) {
        const [no, noEnd, end] = body(a + 4);
        statements(no, noEnd, [...tests, [cond, false]], own);
        a = end;
      }
      if (/^end\b/i.test(mask.slice(a, a + 4))) a += 3;
    }
  };
  statements(0, mask.length, []);
  for (let k = chains.length - 1; k >= 0; k--) if (chains[k].arms.length === 0) chains.splice(k, 1);
}

/** The steps of the tag at `at`; `isSilent`: it writes nothing. */
export const stepsOfTag = (tag, at, isSilent) =>
  tag[0] === "<" ? stepsOfCode(tag) : isSilent || /^\{\{[-~]?\s*block\s+["\x60]/.test(tag) ? stepsOfMarkup(tag, at) : [];

/**
 * Reads the template tags of a text. `isControl(tag)` says whether a tag writes nothing.
 * `tags`: those that write nothing, with their `kind` ("open", "else" or "close" a branch, or ""), and those that write one of
 * their own `strings`. `nodes`: the chains, each with its `arms`, ranges with the chains in them (`up` is the way back).
 * `ranges`: what is in the text only under a condition or in a loop, as `[start, end]`, in order.
 */
export function readTemplate(src, isControl) {
  const tags = [];
  const nodes = [];
  const ranges = [];
  const open = [];
  const add = (node) => {
    const up = open.at(-1)?.arms.at(-1) ?? null;
    node.arms.forEach((arm, index) => Object.assign(arm, { node, index, up }));
    if (open.length < MAX_DEPTH) (up ? up.nodes : nodes).push(node);
  };
  const addArm = (node, arm) => node.arms.push({ nodes: [], tests: [], ...arm, node, index: node.arms.length, up: node.arms[0].up });
  const endArm = (node, at) => {
    const arm = node.arms.at(-1);
    arm.to = Math.max(arm.from, at);
    return arm;
  };
  for (const m of src.matchAll(TEMPLATE_TAG_RE)) {
    const [text] = m;
    const at = m.index;
    const end = at + text.length;
    const isSilent = isControl(text);
    const steps = stepsOfTag(text, at, isSilent);
    if (isSilent) {
      const has = (what) => steps.some((step) => step[what]);
      tags.push({ at, end, text, kind: has("arm") || (has("open") && has("close")) ? "else" : has("open") ? "open" : has("close") ? "close" : "" });
    } else {
      const written = writtenStrings(text, at);
      if (!written.isAlways && open.length === 0) ranges.push([at, end]);
      if (written.strings.length > 0 && !/[\w.#%-]/.test(src[at - 1] || "") && !/[\w.#%-]/.test(src[end] || "")) {
        tags.push({ at, end, text, strings: written.strings });
        for (const { arms } of written.chains) {
          const node = { at, end, isClosed: true, arms };
          add(node);
          addArm(node, { from: end, to: end });
        }
      }
    }
    for (const step of steps) {
      const top = open.at(-1);
      if (step.leave) {
        const block = open.findLast((node) => node.word !== "{");
        if (block?.word === "switch") block.arms.at(-1).canFall = false;
      } else if (step.open && !(step.labels && top?.hasCases)) {
        const { word, tests, isLoose, hasCases, isCase } = step;
        const subject = (isCase ? open.findLast((node) => node.subject)?.subject : step.subject) ?? "";
        const node = { at, tag: text.slice(0, 2), end: src.length, word, isLoose, hasCases, subject, arms: [{ from: end, to: src.length, nodes: [], tests, labels: isCase ? step.labels : undefined }] };
        add(node);
        open.push(node);
      } else if ((step.arm || step.open) && top) {
        const last = endArm(top, at);
        // A `{% case %}` of Nunjucks without content goes on to the next one.
        if (top.hasCases) last.canFall = !src.slice(last.from, last.to).trim();
        top.isLoose = false;
        addArm(top, { from: end, to: src.length, tests: step.tests, labels: step.labels, canFall: step.canFall });
      } else if (step.close && top?.tag === text.slice(0, 2)) {
        endArm(top, at);
        addArm(top, { from: at, to: at });
        Object.assign(top, { end, isClosed: true });
        open.pop();
        if (open.length === 0) ranges.push([top.at, at]);
      }
    }
  }
  if (open.length > 0) ranges.push([open[0].at, src.length]);
  return { tags, nodes, ranges };
}

/** The condition of a branch as a tree (parseCondition). */
function treeOf(arm) {
  if (arm.tree) return arm.tree;
  const { node, choice, labels } = arm;
  const parsed = ([text, is]) => (is ? parseCondition(text) : { not: parseCondition(text) });
  let tree = { all: arm.tests.map(parsed) };
  if (choice) tree = { fact: choice };
  else if (labels) tree = { any: labels.map((label) => parseCondition(!node.subject || node.subject === "true" ? label : `(${node.subject}) == (${label})`)) };
  else if (node.word === "switch") tree = { all: [{ value: arm.index > 0 }, ...node.arms.filter((other) => other.labels).map((other) => ({ not: treeOf(other) }))] };
  return (arm.tree = tree);
}
const factsOf = (tree) => (tree.fact ? [tree.fact] : tree.not ? factsOf(tree.not) : (tree.all ?? tree.any ?? []).flatMap(factsOf));
const isTrue = (tree, read) => {
  if (tree.fact) return holds({ ...tree.fact, is: true }, read(tree.fact.of));
  if (tree.not) return !isTrue(tree.not, read);
  return tree.all ? tree.all.every((t) => isTrue(t, read)) : tree.any ? tree.any.some((t) => isTrue(t, read)) : tree.value;
};

/** Gives each place the chains in it (`nodes`) and the branch that it stands in (`up`). */
function fillPlaces(places, nodes) {
  let next = 0;
  const settle = (end, up) => {
    for (; next < places.length && places[next].from < end; next++) Object.assign(places[next], { nodes: [], up });
  };
  const walk = (list, up) => {
    for (const node of list) {
      settle(node.at + 1, up);
      const place = places[next - 1];
      if (place && node.at >= place.from && node.end <= place.to && node.isClosed) place.nodes.push(node);
      else {
        for (const arm of node.arms) {
          walk(arm.nodes, arm);
          settle(arm.to, arm);
        }
      }
    }
  };
  walk(nodes, null);
  settle(Infinity, null);
}

/**
 * The ways to read a page. `places` are the parts of the text that count, in order, as { from, to, isSheet }: opening tags, and
 * the content of `<style>` blocks (`isPlain`: no two styles in it are compared); `nodes` is what readTemplate gave for the
 * text. In `src`, spaces stand for what does not count. The result has a list for each way, with
 * { place, key, gone } for each place that differs between them: `gone` is null when the place is not on the page, otherwise the
 * ranges in it that are not there, and `key` is the same for the same ranges. No way: the page has one text.
 *
 * Ways count when their texts differ. Up to MAX_WAYS of them are all read. With more, up to MAX_WAYS are chosen, in which each
 * opening tag has each of its own ways, with each way of the style sheets, when these are MAX_WAYS or fewer. Then come ways with
 * the branches that are not in one of these. Only what is left when there are too many of those is read together, in one more text.
 */
export function readWays(src, allPlaces, nodes) {
  fillPlaces(allPlaces, nodes);
  const places = allPlaces.filter((place) => !place.isPlain || place.nodes.length > 0);
  // What chains ask, by name: { path, facts, values }. `asked` has the names that decide more than whether a loop or a section
  // has something in it. The questions of the chains around a place are in `up`: the places in one chain share them.
  const newQuestions = (up = null) => ({ names: new Map(), asked: new Set(), up, both: new Map() });
  const addFact = ({ names }, of, path, key, fact) => {
    if (!names.has(of)) names.set(of, { path, facts: new Map() });
    names.get(of).facts.set(key, fact);
  };
  const learn = (node, questions, isDeep) => {
    for (const arm of node.arms) {
      for (const fact of factsOf(treeOf(arm))) {
        addFact(questions, fact.of, fact.path, `${fact.op} ${typeof fact.lit} ${fact.lit}`, { ...fact, is: true });
        if (!node.isLoose) questions.asked.add(fact.of);
      }
      if (isDeep) for (const inner of arm.nodes) learn(inner, questions, true);
    }
    return questions;
  };
  const merge = (to, from) => {
    for (const [of, { path, facts }] of from.names) for (const [key, fact] of facts) addFact(to, of, path, key, fact);
    for (const of of from.asked) to.asked.add(of);
  };
  const isAsked = (questions, of) => {
    for (let q = questions; q; q = q.up) if (q.asked.has(of)) return true;
    return false;
  };
  /** What is asked about a name, by a place and by the chains around it. */
  const knownOf = (of, questions) => {
    const own = questions.names.get(of);
    const outer = questions.up && knownOf(of, questions.up);
    if (!own || !outer) return own ?? outer;
    if (!questions.both.has(of)) questions.both.set(of, { path: own.path, facts: new Map([...own.facts, ...[...outer.facts].filter(([key]) => !own.facts.has(key))]) });
    return questions.both.get(of);
  };
  const around = new Map(); // a chain around places -> its questions
  const aroundOf = (arm) => {
    if (!arm) return null;
    if (!around.has(arm.node)) around.set(arm.node, learn(arm.node, newQuestions(aroundOf(arm.up)), false));
    return around.get(arm.node);
  };
  const page = newQuestions();
  const inSheets = newQuestions();
  const merged = new Map([[page, new Set()], [inSheets, new Set()]]);
  for (const place of places) {
    place.questions = newQuestions(aroundOf(place.up));
    for (const node of place.nodes) learn(node, place.questions, true);
    for (const all of place.isSheet && !place.isPlain ? [page, inSheets] : [page]) {
      for (let q = place.questions; q && !merged.get(all).has(q); q = q.up) {
        merged.get(all).add(q);
        merge(all, q);
      }
    }
  }

  // Answers. A name has one value for each combination of answers to what is asked about it, by the page or by one place.
  const variable = (of, questions) => {
    const known = knownOf(of, questions) ?? questions.rest?.names.get(of) ?? page.names.get(of);
    if (known.values) return known;
    const facts = [...known.facts.values()];
    const values = new Map();
    for (const v of valuesToTry(of, facts.filter((f) => f.op !== "truth").map((f) => f.lit))) {
      const key = facts.length > 100 ? v : facts.map((f) => holds(f, v)).join();
      if (!values.has(key)) values.set(key, v);
    }
    known.values = [...values.values()];
    // `user.name` is nothing when `user` is.
    const { path = "" } = known;
    const partOf = (p) => path.slice(0, p) + of.slice(path.length);
    for (let p = path.lastIndexOf("."); p > 0 && !known.up; p = path.lastIndexOf(".", p - 1)) if (page.names.has(partOf(p))) known.up = partOf(p);
    return known;
  };
  // Tries the answers that `base` leaves open, only those that `visit(read, answers)` asks for, until it returns true. Gives these
  // answers, null when there are none, undefined when there are too many to try. What `guess` answers is not tried otherwise.
  const search = (base, visit, questions = page, guess = null) => {
    const picks = []; // [name, the number of its value]
    let reads = 0;
    for (let n = 0; n < MAX_TRIES && reads < MAX_READS; n++) {
      const answers = new Map(picks.map(([of, i]) => [of, variable(of, questions).values[i]]));
      const read = (of) => {
        reads++;
        const { values, up } = variable(of, questions);
        if (up && !read(up)) return undefined;
        if (answers.has(of) || base.has(of)) return answers.has(of) ? answers.get(of) : base.get(of);
        if (guess?.has(of)) return answers.set(of, guess.get(of)).get(of);
        picks.push([of, 0]);
        answers.set(of, values[0]);
        return values[0];
      };
      if (visit(read, answers)) return answers;
      while (picks.length > 0 && picks.at(-1)[1] === variable(picks.at(-1)[0], questions).values.length - 1) picks.pop();
      if (picks.length === 0) return null;
      picks.at(-1)[1]++;
    }
    return undefined;
  };

  const isAlways = (node, { questions }) => node.isLoose && !factsOf(treeOf(node.arms[0])).some(({ of }) => isAsked(questions, of) || inSheets.asked.has(of));
  /** The first and the last branch that a chain takes, seen from a place; more than one only in a `switch` without a `break`. */
  const takenOf = (node, read, place) => {
    if (isAlways(node, place)) return [0, 0];
    const first = node.arms.findIndex((arm) => isTrue(treeOf(arm), read));
    let last = first;
    while (node.arms[last]?.canFall) last++;
    return [first, last];
  };
  const isOn = (arm, read, place) => {
    for (; arm; arm = arm.up) {
      const [first, last] = arm.node.isClosed ? takenOf(arm.node, read, place) : [0, Infinity];
      if (arm.index < first || arm.index > last) return false;
    }
    return true;
  };
  const isBlank = (arm) => (arm.isBlank ??= !src.slice(arm.from, arm.to).trim());
  /** Is nothing in a branch but its own chains? When they give nothing, the text is the same without it. */
  const isShell = (arm) => {
    if (arm.isShell !== undefined) return arm.isShell;
    let own = "";
    let at = arm.from;
    for (const node of arm.nodes) {
      own += src.slice(at, node.at).trim();
      at = node.end;
    }
    return (arm.isShell = !own && !src.slice(at, arm.to).trim());
  };
  const keyOf = (list, read, place, seen) =>
    list.map((node) => {
      const [first, last] = takenOf(node, read, place);
      return node.arms.slice(first, last + 1).map((arm) => {
        seen?.add(arm);
        const inner = keyOf(arm.nodes, read, place, seen);
        return isShell(arm) && /^,*$/.test(inner) ? "" : `${arm.index}(${inner})`;
      }).join("");
    }).join();
  const keyAt = (place, read, seen) => (isOn(place.up, read, place) ? keyOf(place.nodes, read, place, seen) : "-");
  const keysAt = (list, read, seen) => list.map((place) => keyAt(place, read, seen)).join("|");
  const armsIn = (list) => list.flatMap((node) => node.arms.flatMap((arm) => [arm, ...armsIn(arm.nodes)]));
  const branchesOf = (place) => armsIn(place.nodes).filter((arm) => !isBlank(arm));
  /** The answers that a branch and the ones around it ask for: a guess that saves the search in a long chain. */
  const wantedBy = (arm) => {
    const wanted = new Map();
    const want = (tree, is) => {
      if (tree.not) return want(tree.not, !is);
      if (!tree.fact) return (tree.all ?? tree.any ?? []).forEach((t) => want(t, is));
      const { of, lit, op } = tree.fact;
      if (!wanted.has(of)) for (const v of valuesToTry(of, op === "truth" ? [] : [lit])) if (holds({ ...tree.fact, is }, v)) return wanted.set(of, v);
    };
    for (; arm; arm = arm.up) want(treeOf(arm), true);
    return wanted;
  };
  const canBeOn = (arm, place) => {
    // So far down a chain every answer costs a read of all branches before it: taken as possible, like a search that gives up.
    for (let a = arm; a; a = a.up) if (a.index > MAX_ARMS) return true;
    const test = (read) => isOn(arm, read, place);
    return Boolean(search(new Map(), test, place.questions, wantedBy(arm))) || search(new Map(), test, place.questions) !== null;
  };

  // Under conditions that never hold together, as far as they could be read: judged as if it was there.
  for (const place of places) {
    if (!place.up || canBeOn(place.up, place)) continue;
    place.up = null;
    for (const node of place.nodes) for (const arm of node.arms) arm.up = null;
  }
  const varies = (place) => branchesOf(place).some(({ node }) => !isAlways(node, place));
  const hasSheetWays = places.some((place) => place.isSheet && !place.isPlain && (place.up || varies(place)));
  const kept = places.filter((place) => !place.isPlain && (varies(place) || (place.up && hasSheetWays)));
  // Of a place in which no two styles are compared, only the branches that cannot be there are taken out.
  const plain = places.filter((place) => place.isPlain).flatMap((place) => {
    const gone = branchesOf(place).filter((arm) => !canBeOn(arm, place)).map((arm) => [arm.from, arm.to]);
    return gone.length > 0 ? [{ place, key: "", gone }] : [];
  });
  if (kept.length === 0) return plain.length > 0 ? [plain] : [];

  /**
   * Answers for each text of some places, as { id, answers } with an `id` for each text, or null when there are too many texts.
   * Chain after chain: two sets of answers that gave the same text so far are one, unless a later chain, or the caller (`keep`),
   * asks for an answer in which they differ. So only the texts count, not how many combinations of conditions give them. With
   * `start`, the texts go on from those of other places.
   */
  let lastId = 0;
  let work = 0;
  const statesOf = (list, questions, { start = [{ id: 0, answers: new Map() }], keep = [] } = {}) => {
    // The places and the chains in them that show something, in order: `at` and `end` are the first and the last number in each.
    const steps = [];
    const addStep = (step, fill) => {
      step.at = steps.push(step) - 1;
      step.inner = fill();
      step.end = steps.length - 1;
      return step;
    };
    const stepsIn = (nodes, place) => nodes.filter((node) => !node.arms.every(isBlank)).map((node) => addStep({ node, place }, () => node.arms.map((arm) => stepsIn(arm.nodes, place))));
    const all = list.map((place) => addStep({ place }, () => [stepsIn(place.nodes, place)]));
    const lastUse = new Map(keep.map((of) => [of, Infinity])); // a name -> the last step that asks for it
    const seenAround = new Set();
    for (const { node, place, at } of steps.toReversed()) {
      const use = (of) => {
        for (let name = of; name && !lastUse.has(name); name = variable(name, questions).up) lastUse.set(name, at);
      };
      if (node) for (const arm of node.arms) factsOf(treeOf(arm)).forEach((fact) => use(fact.of));
      else {
        for (let q = aroundOf(place.up); q && !seenAround.has(q); q = q.up) {
          seenAround.add(q);
          for (const of of q.names.keys()) use(of);
        }
      }
    }

    const ids = new Map(); // a text so far and what comes next -> the number of the longer text
    const longer = (state, next) => {
      const key = `${state.id} ${next}`;
      if (!ids.has(key)) ids.set(key, ++lastId);
      return { ...state, id: ids.get(key) };
    };
    const latest = [...lastUse.keys()].sort((a, b) => lastUse.get(b) - lastUse.get(a));
    const openAfter = steps.map(() => 0); // how many of them a later step asks for
    for (let k = steps.length - 1, n = 0; k >= 0; k--) {
      while (n < latest.length && lastUse.get(latest[n]) > k) n++;
      openAfter[k] = n;
    }
    /** Adds a state, once for each text and set of answers that a step after `at` asks for. `more`: answers not in it yet. */
    const addState = (found, state, at, more) => {
      let key = `${state.id}`;
      for (let n = 0; n < openAfter[at]; n++) {
        const from = more?.has(latest[n]) ? more : state.answers;
        if (from.has(latest[n])) key += `\u0001${n} ${typeof from.get(latest[n])} ${from.get(latest[n])}`;
      }
      if (!found.has(key)) found.set(key, more?.size > 0 ? { ...state, answers: new Map([...state.answers, ...more]) } : state);
    };
    work = 0;
    const through = (some, states) => some.reduce((now, step) => now && pass(step, now), states);
    const pass = ({ node, place, at, end, inner }, states) => {
      const byBranch = new Map();
      for (const state of states) {
        const done = search(state.answers, (read, more) => {
          const taken = node ? takenOf(node, read, place).join() : `${isOn(place.up, read, place)}`;
          if (!byBranch.has(taken)) byBranch.set(taken, new Map());
          addState(byBranch.get(taken), state, at, more);
        }, questions);
        if (done !== null || ++work > MAX_WORK) return null;
      }
      const left = new Map();
      for (const [taken, own] of byBranch) {
        let next = [...own.values()];
        if (taken === "false") next = next.map((state) => longer(state, `-${at}`));
        else {
          const [first, last] = node ? taken.split(",").map(Number) : [0, 0];
          for (let i = Math.max(first, 0); i <= last && next; i++) {
            if (node && !isShell(node.arms[i])) next = next.map((state) => longer(state, `${at}.${i}`));
            next = through(inner[i], next);
          }
        }
        if (!next) return null;
        for (const state of next) addState(left, state, end);
      }
      const after = [...left.values()];
      return after.length > MAX_TRIES || new Set(after.map(({ id }) => id)).size > MAX_WAYS ? null : after;
    };
    return through(all, start);
  };
  /** The ways of some places, by key, or null when there are too many. */
  const waysOf = (list) => {
    const states = statesOf(list, list.length === 1 ? list[0].questions : page);
    if (!states) return null;
    const found = new Map();
    for (const { answers } of states) search(answers, (read) => found.set(keysAt(list, read), answers));
    return found;
  };

  const chosen = []; // of each way: its answers
  const all = waysOf(kept);
  if (all) {
    // Without an opening tag, a way says nothing that the same one with it does not say.
    const keys = [...all.keys()].map((key) => key.split("|"));
    const isIn = (a, b) => a !== b && a.every((key, i) => key === b[i] || (key === "-" && !kept[i].isSheet));
    [...all.values()].forEach((answers, i) => keys.some((other) => isIn(keys[i], other)) || chosen.push(answers));
  } else {
    const sheets = kept.filter((place) => place.isSheet);
    const sheetIds = new Map(); // the key of the sheets -> a number for it
    const sheetIdOf = (read) => {
      const key = keysAt(sheets, read);
      if (!sheetIds.has(key)) sheetIds.set(key, sheetIds.size);
      return sheetIds.get(key);
    };
    const upOf = (of, questions) => variable(of, questions).up;
    const withUps = (names, questions) => {
      const out = new Set();
      for (let of of names) for (; of && !out.has(of); of = upOf(of, questions)) out.add(of);
      return out;
    };
    const sheetNames = withUps(inSheets.names.keys(), inSheets);
    const askedBy = new Map(); // the questions of a place or a chain -> the names of the sheets in them
    const askedIn = (questions) => {
      if (!questions || sheetNames.size === 0) return [];
      if (!askedBy.has(questions)) askedBy.set(questions, [...new Set([...withUps(questions.names.keys(), questions)].filter((of) => sheetNames.has(of)).concat(askedIn(questions.up)))]);
      return askedBy.get(questions);
    };
    // The ways of the sheets, apart also for each answer to what a tag asks too: "not dark" is "light" for one tag and "sepia" for
    // the next. Tags that ask the same share them.
    const shared = new Map();
    let sheetWork = 0;
    const sheetStates = (names, questions) => {
      const key = names.map((of) => `${of}\u0001${variable(of, questions).values.join("\u0001")}`).join("\u0002");
      if (!shared.has(key)) {
        const states = sheetWork > MAX_WORK ? null : statesOf(sheets, questions, { keep: names });
        sheetWork += work;
        for (const state of states ?? []) search(state.answers, (read) => (state.sheet = sheetIdOf(read), true), questions);
        shared.set(key, states);
      }
      return shared.get(key);
    };
    const sheetWays = sheetStates([], inSheets);
    let units = sheets.length > 0 && sheetWays ? [{ places: sheets, todo: new Map(sheetWays.map(({ sheet, answers }) => [sheet, answers])) }] : [];
    for (const tag of kept.filter((place) => !place.isSheet)) {
      const names = askedIn(tag.questions);
      const questions = { ...newQuestions(tag.questions), rest: inSheets };
      for (const of of names) if (inSheets.names.has(of)) questions.names.set(of, inSheets.names.get(of));
      const start = sheetWays && sheetStates(names, questions);
      const states = start && statesOf([tag], questions, { start });
      const todo = new Map();
      if (states) {
        for (const { sheet, answers } of states) search(answers, (read) => todo.set(`${sheet}|${keyAt(tag, read)}`, answers), questions);
      } else for (const [key, answers] of waysOf([tag]) ?? []) todo.set(key, answers);
      for (const key of todo.keys()) if (/^(?:\d+\|)?-$/.test(key)) todo.delete(key);
      units.push({ places: [tag], isWithSheets: Boolean(states), todo });
    }
    while (chosen.length < MAX_WAYS && (units = units.filter((unit) => unit.todo.size > 0)).length > 0) {
      // One way of each that fits those before it; what found none is first the next time.
      const answers = new Map();
      const late = [];
      const rest = [];
      for (const unit of units) {
        const way = [...unit.todo.values()].find((w) => [...w].every(([of, value]) => !answers.has(of) || Object.is(answers.get(of), value)));
        way?.forEach((value, of) => answers.set(of, value));
        (way ? rest : late).push(unit);
      }
      const more = search(answers, (read) => {
        const sheet = sheetIdOf(read);
        for (const { places: [place], isWithSheets, todo } of units) todo.delete(place.isSheet ? sheet : isWithSheets ? `${sheet}|${keyAt(place, read)}` : keyAt(place, read));
        return true;
      });
      chosen.push(new Map([...answers, ...more]));
      units = [...late, ...rest];
    }
  }

  const seen = new Set(); // the branches that a text shows, and the places that are in one
  const goneIn = (list, read, place, isLeft) =>
    list.flatMap((node) => {
      const isOpen = isLeft && node.arms.some(isLeft); // then not what is taken: that is in another text
      const [first, last] = read && !isOpen ? takenOf(node, read, place) : [-1, -1];
      return node.arms.flatMap((arm, i) => {
        const isTaken = i >= first && i <= last;
        // In a branch that is there only because it was left, so are the others.
        if (isTaken || isLeft?.(arm)) return goneIn(arm.nodes, isTaken ? read : null, place, isLeft);
        return isBlank(arm) ? [] : [[arm.from, arm.to]];
      });
    });
  const out = [];
  const addWay = (answers) =>
    search(answers, (read) => out.push(kept.map((place) => {
      const key = keyAt(place, read, seen);
      if (key !== "-") seen.add(place);
      return { place, key, gone: key === "-" ? null : goneIn(place.nodes, read, place) };
    })));
  chosen.forEach(addWay);
  if (!all) {
    // What to show: { arm, place }, a branch in a place or the one around it.
    let left = kept.flatMap((place) => [...(place.up ? [{ arm: place.up, place, shows: place }] : []), ...branchesOf(place).map((arm) => ({ arm, place, shows: arm }))]);
    const stuck = [];
    const isLeftOver = ({ shows }) => !seen.has(shows);
    const maxTexts = out.length + Math.max(MAX_WAYS, Math.floor(MAX_LEFT_CHARS / src.length));
    let reads = 0;
    while ((left = left.filter(isLeftOver)).length > 0 && out.length < maxTexts && reads < MAX_LEFT_READS) {
      const answers = new Map();
      const taken = new Map(); // a chain -> its branch in this text
      for (const item of left) {
        const { arm, place } = item;
        let isFree = true;
        for (let a = arm; a && isFree; a = a.up) isFree = !taken.has(a.node) || taken.get(a.node) === a;
        if (!isFree) continue;
        const test = (read) => isOn(arm, (of) => (reads++, read(of)), place);
        const more = search(answers, test, place.questions, wantedBy(arm)) || search(answers, test, place.questions);
        if (more) {
          for (const [of, value] of more) answers.set(of, value);
          for (let a = arm; a; a = a.up) taken.set(a.node, a);
        } else if (answers.size === 0) {
          item.isDone = true;
          if (more === undefined) stuck.push(item);
        }
        if (reads > MAX_LEFT_READS) break;
      }
      if (answers.size > 0) addWay(answers);
      left = left.filter(({ isDone }) => !isDone);
    }
    left = [...left, ...stuck].filter(isLeftOver);
    if (left.length > 0) {
      const set = new Set(left.map(({ shows }) => shows));
      const isLeft = (arm) => set.has(arm) || arm.nodes.some((node) => node.arms.some(isLeft));
      out.push(kept.map((place) => {
        let gone;
        search(new Map(), (read) => isOn(place.up, read, place) && (gone = goneIn(place.nodes, read, place, isLeft)), place.questions);
        return { place, key: "*", gone: gone ?? [] };
      }));
    }
  }
  return plain.length === 0 ? out : out.map((way) => [...way, ...plain].sort((a, b) => a.place.from - b.place.from));
}
