/**
 * Can two conditions of a page hold at the same time? `a && b` and `!a` cannot, `a` and `b` can. A condition is read as facts
 * about values, so that `x === null`, `!x`, `x === "a"` and `items.length > 0` are compared by what they say, not by how they
 * are written. What cannot be read counts as true or false as a whole: `f(x)` and `!f(x)` exclude each other.
 */
const TOKEN_RE = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[!=]==?|[<>]=|=>|->|::|&&|\|\||\?\?|\?\.(?!\d)|\d[\w.]*|[@$#]?[A-Za-z_][\w$]*|\$|\S/g;
const MAX_LENGTH = 5000;
const MAX_TOKENS = 600;
const MAX_ALTERNATIVES = 32;
// Words of the template languages, as the operators of JavaScript.
const WORD_OPERATORS = { and: "&&", or: "||", eq: "===", ne: "!==", neq: "!==", gt: ">", lt: "<", ge: ">=", gte: ">=", le: "<=", lte: "<=" };
const LITERALS = { true: true, false: false, null: null, undefined };
const TEMPLATE_LITERALS = { ...LITERALS, True: true, False: false, None: null, none: null, nil: null, NULL: null, TRUE: true, FALSE: false };
const NOT_A_NAME = new Set(["typeof", "instanceof", "in", "is", "as", "new", "not", "true", "false", "null", "undefined", "empty", "len", "isset", "defined"]);
const OPPOSITE = { "!==": "===", "!=": "==", ">=": "<", "<=": ">", "is not": "is" };
const MIRRORED = { "<": ">", ">": "<", ">=": "<=", "<=": ">=" };
const OTHER_TEXT = "\u0001";
const ENUM_MARK = "\u0002";

function tokenize(text, isTemplate) {
  const tokens = [];
  let end = 0;
  for (const m of text.matchAll(TOKEN_RE)) {
    if (tokens.length >= MAX_TOKENS) return null;
    let t = m[0];
    if (t === "?." || (isTemplate && (t === "->" || t === "::"))) t = ".";
    tokens.push({ t, gap: m.index > end });
    end = m.index + t.length;
  }
  // TypeScript's `a!.b` and `f(a!)` say nothing about `a`.
  return tokens.filter(({ t, gap }, i) => !(t === "!" && !gap && /[\w$)\]]$/.test(tokens[i - 1]?.t || "") && /^[.)\]]?$/.test(tokens[i + 1]?.t || "")));
}

/** The parts of a list of tokens between the separators that are outside brackets, and those separators. */
function split(tokens, isSeparator) {
  const parts = [[]];
  const seps = [];
  let depth = 0;
  tokens.forEach((token, i) => {
    if (/^[([{]$/.test(token.t)) depth++;
    else if (/^[)\]}]$/.test(token.t)) depth--;
    if (depth === 0 && isSeparator(token, i)) {
      seps.push(token.t);
      parts.push([]);
    } else parts[parts.length - 1].push(token);
  });
  return { parts, seps };
}
const isOneGroup = (tokens) => tokens.length > 2 && tokens[0].t === "(" && closesAtEnd(tokens);
function closesAtEnd(tokens) {
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (/^[([{]$/.test(tokens[i].t)) depth++;
    else if (/^[)\]}]$/.test(tokens[i].t) && --depth === 0) return i === tokens.length - 1;
  }
  return false;
}
const textOf = (tokens) => tokens.map(({ t, gap }, i) => (i > 0 && /[\w$]$/.test(tokens[i - 1].t) && (/^[\w$@]/.test(t) || (t === "." && gap)) ? ` ${t}` : t)).join("");

/** What a value is when it is a literal: { lit }, `lit` being a text with a mark for a member of an enum (`Step.One`). */
function literalOf(tokens, literals) {
  const text = textOf(tokens);
  if (tokens.length === 1) {
    if (/^["'`]/.test(text)) return text.includes("${") ? null : { lit: text.slice(1, -1) };
    if (Object.hasOwn(literals, text)) return { lit: literals[text] };
  }
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return { lit: Number(text) };
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(text)) return { lit: ENUM_MARK + text.replace(/_(?=[^_]*$)/, ".") }; // STATUS_OPEN, STATUS_DONE
  return /^(?:[A-Z][\w$]*\.)+[A-Za-z_$][\w$]*$/.test(text) ? { lit: ENUM_MARK + text } : null;
}

/** The condition as a tree: { all: [...] }, { any: [...] }, { not }, { fact } or { value } for a constant. */
function parse(tokens, ctx) {
  while (isOneGroup(tokens)) tokens = tokens.slice(1, -1);
  if (tokens.length === 0) return { fact: { of: "", op: "unknown" } };
  if (ctx.isTemplate) {
    // Go and Handlebars put the operator first: `eq .A "x"`, `not .A`, `and .A (gt .B 1)`.
    const head = tokens[0].t;
    if (tokens.length > 2 && (Object.hasOwn(WORD_OPERATORS, head) || (head === "not" && tokens[1].t !== "(")) && tokens[1].gap) {
      const args = [];
      let depth = 0;
      for (const token of tokens.slice(1)) {
        if (depth === 0 && (token.gap || args.length === 0)) args.push([]);
        if (/^[([{]$/.test(token.t)) depth++;
        else if (/^[)\]}]$/.test(token.t)) depth--;
        args[args.length - 1].push(token);
      }
      if (head === "and") return { all: args.map((a) => parse(a, ctx)) };
      if (head === "or") return { any: args.map((a) => parse(a, ctx)) };
      // Go: `eq .A "x" "y"` is one of them.
      if (head === "eq" && args.length > 2) return { any: args.slice(1).map((a) => compare(args[0], "===", a, ctx)) };
      if (head !== "not" && args.length === 2) return compare(args[0], WORD_OPERATORS[head], args[1], ctx);
    }
    tokens = tokens.map((token, i) => (i > 0 && Object.hasOwn(WORD_OPERATORS, token.t) && !/^[.(]$/.test(tokens[i - 1].t) ? { ...token, t: WORD_OPERATORS[token.t] } : token));
  }
  // `a ? b : c`, `a ?? b`, `(x) => y` and lists: one value that is true or false. `a??` and `a?has_content` are FreeMarker, `a.nil?` Ruby.
  const { seps: marks } = split(tokens, ({ t }, i) => /^(?:[?:,;=]|=>)$/.test(t) || (t === "??" && i < tokens.length - 1));
  if (marks.some((t) => t !== "?") && (marks.includes("?") || marks.some((t) => t !== ":"))) return atom(tokens, ctx);
  const or = split(tokens, ({ t }) => t === "||").parts;
  if (or.length > 1) return { any: or.map((p) => parse(p, ctx)) };
  const and = split(tokens, ({ t }) => t === "&&").parts;
  if (and.length > 1) return { all: and.map((p) => parse(p, ctx)) };
  if (ctx.isTemplate && tokens[0].t === "not") return { not: parse(tokens.slice(1), ctx) };
  if (ctx.isTemplate && tokens[0].t === "empty" && tokens.length > 1) return { not: parse(tokens.slice(1), ctx) };
  const { parts, seps } = split(tokens, ({ t }) => /^(?:[!=]==?|[<>]=?)$/.test(t) || (ctx.isTemplate && /^(?:is|in)$/.test(t)));
  if (seps.length === 1 && parts[0].length > 0 && parts[1].length > 0) {
    let op = seps[0];
    if (op === "is" && parts[1][0].t === "not" && parts[1].length > 1) return compare(parts[0], "is not", parts[1].slice(1), ctx);
    if (op === "in") {
      const isNot = parts[0].at(-1).t === "not";
      const left = isNot ? parts[0].slice(0, -1) : parts[0];
      // `a in ["x", "y"]`: one of the texts. `("x",)` and `()` are lists too, `("x")` is a text.
      let right = parts[1];
      while (isOneGroup(right) && /^[[(]$/.test(right[1].t) && closesAtEnd(right.slice(1, -1))) right = right.slice(1, -1);
      const { parts: items, seps: commas } = split(right.slice(1, -1), ({ t }) => t === ",");
      const list = items.filter((p) => p.length > 0).map((p) => bare(p, ctx));
      const isList = /^[[(]$/.test(right[0].t) && closesAtEnd(right) && (right[0].t === "[" || commas.length > 0 || list.length === 0) && list.every((p) => literalOf(p, ctx.literals));
      const isOne = !isList ? compare(left, "in", right, ctx) : list.length > 0 ? { any: list.map((p) => compare(left, "==", p, ctx)) } : { value: false };
      return isNot ? { not: isOne } : isOne;
    }
    return compare(parts[0], op, parts[1], ctx);
  }
  // `!a`, `!(a && b)`, `!f(a)`; in `!a + b` the `!` is a part of a value.
  if (seps.length === 0 && tokens[0].t === "!" && split(tokens.slice(1), ({ t }) => /^[-+*/%|&^]$/.test(t)).seps.length === 0) return { not: parse(tokens.slice(1), ctx) };
  if (tokens[0].t === "Boolean" && tokens[1]?.t === "(" && closesAtEnd(tokens.slice(1))) return parse(tokens.slice(1), ctx);
  return atom(tokens, ctx);
}

/** The value in `(a)` and, in TypeScript, `(a as string)`. */
function bare(tokens, ctx) {
  for (;;) {
    let next = isOneGroup(tokens) ? tokens.slice(1, -1) : tokens;
    if (!ctx.isTemplate && next.some(({ t }, i) => i > 0 && t === "as")) next = split(next, ({ t }, i) => i > 0 && t === "as").parts[0];
    if (next.length === tokens.length) return tokens;
    tokens = next;
  }
}
const namesIn = (tokens) => tokens.flatMap(({ t, gap }, i) => {
  if (t === "." && (i === 0 || gap)) return ["."]; // Go: `.Title` is a field of the current item
  return /^[@$#A-Za-z_]/.test(t) && !NOT_A_NAME.has(t) && tokens[i - 1]?.t !== "." ? [t] : [];
});
/** A name is the same value only where the same declaration, loop or callback gives it. */
function subject(tokens, ctx) {
  return `${textOf(tokens)}${[...new Set(namesIn(tokens))].map((n) => `@${ctx.scopeOf(n)}`).join("")}`;
}
function atom(tokens, ctx) {
  tokens = bare(tokens, ctx);
  const literal = literalOf(tokens, ctx.literals);
  if (literal && !(typeof literal.lit === "string" && literal.lit.startsWith(ENUM_MARK))) return { value: Boolean(literal.lit) };
  return { fact: { of: subject(tokens, ctx), op: "truth", path: textOf(tokens) } };
}
function compare(left, op, right, ctx) {
  if (OPPOSITE[op]) return { not: compare(left, OPPOSITE[op], right, ctx) };
  left = bare(left, ctx);
  right = bare(right, ctx);
  let literal = literalOf(right, ctx.literals);
  if (!literal && literalOf(left, ctx.literals)) return compare(right, MIRRORED[op] || op, left, ctx);
  if (op === "is") {
    if (literal && right.length === 1 && !/^["'`]/.test(right[0].t)) op = "==";
    else return { fact: { of: `${subject(left, ctx)} is ${textOf(right)}`, op: "truth" } };
  }
  if (literal && (op !== "<" && op !== ">" ? op !== "in" : typeof literal.lit === "number")) {
    return { fact: { of: subject(left, ctx), op, lit: literal.lit, path: textOf(left) } };
  }
  const sides = [subject(left, ctx), subject(right, ctx)];
  if (op === "===" || op === "==") return { fact: { of: sides.sort().join("==="), op: "truth" } };
  return { fact: { of: sides.join(op), op: "truth" } };
}

/** The ways in which the tree can be `is`: a list of lists of facts, or null when there are too many. */
function waysTo(tree, is) {
  if (tree.not) return waysTo(tree.not, !is);
  if ("value" in tree) return tree.value === is ? [[]] : [];
  if (tree.fact) {
    if (tree.fact.op === "unknown") return [[]];
    const fact = { ...tree.fact, is };
    const facts = [fact];
    // `user?.name` is there, so `user` is. The length of an empty text can be 0.
    const isThere = is && (fact.op === "truth" || (fact.lit != null && (!/\.length$/.test(fact.path) || (fact.op === ">" ? fact.lit >= 0 : fact.op !== "<" && fact.lit > 0))));
    if (isThere && /^[@$\w]+(?:\.[\w$]+)+$/.test(fact.path || "")) {
      const key = fact.of.slice(fact.path.length);
      for (let p = fact.path.lastIndexOf("."); p > 0; p = fact.path.lastIndexOf(".", p - 1)) facts.push({ of: fact.path.slice(0, p) + key, op: "truth", is: true });
    }
    return [facts];
  }
  const parts = (tree.all || tree.any).map((t) => waysTo(t, is));
  if (parts.includes(null)) return null;
  if (Boolean(tree.all) !== is) {
    const ways = parts.flat();
    return ways.length > MAX_ALTERNATIVES ? null : ways;
  }
  let ways = [[]];
  for (const part of parts) {
    if (ways.length * part.length > MAX_ALTERNATIVES) return null;
    ways = ways.flatMap((w) => part.map((p) => [...w, ...p]));
  }
  return ways;
}

const isEnum = (v) => typeof v === "string" && v.startsWith(ENUM_MARK);
const enumOf = (v) => v.slice(0, v.lastIndexOf("."));
export function holds({ op, lit, is }, v) {
  if (op === "truth") return isEnum(v) || Boolean(v) === is; // a member of an enum can be 0
  if (op === ">") return v > lit === is;
  if (op === "<") return v < lit === is;
  // eslint-disable-next-line eqeqeq
  return (op === "==" ? v == lit : v === lit) === is;
}
function contradict(a, b) {
  if (a.of !== b.of) return false;
  const lits = [a, b].filter((f) => f.op !== "truth").map((f) => f.lit);
  if (lits.length === 2 && isEnum(lits[0]) !== isEnum(lits[1]) && !lits.includes(null) && !lits.includes(undefined)) return false;
  if (lits.length === 2 && isEnum(lits[0]) && isEnum(lits[1]) && enumOf(lits[0]) !== enumOf(lits[1])) return false;
  return !valuesToTry(a.of, lits).some((v) => holds(a, v) && holds(b, v));
}
/** The values of `of` that are worth a try when it is compared with `lits`: those, and others of their types. */
export function valuesToTry(of, lits) {
  const isCount = /(?:length|size|count)(?=@|$)/i.test(of);
  const values = lits.length === 0 ? [true, false] : [];
  for (const lit of lits) {
    values.push(lit);
    if (isEnum(lit)) values.push(`${enumOf(lit)}.${OTHER_TEXT}`);
    else if (typeof lit === "string") values.push("", OTHER_TEXT);
    else if (typeof lit === "number") values.push(...[0, lit - 1, lit + 1].filter((n) => !isCount || n >= 0), ...(isCount ? [] : [lit - 0.5, lit + 0.5]));
    else if (typeof lit === "boolean") values.push(true, false, null, undefined);
    else values.push(null, undefined, "", 0, false, OTHER_TEXT);
  }
  return values;
}

/**
 * Reads a condition that is true (or, with `is` false, not true) where an element is. `scopeOf(name)` says which declaration,
 * loop or callback gives the name. `isTemplate`: the words of the server templates (`and`, `not`, `eq .A "x"`, `is none`).
 */
export function readCondition(text, is, { isTemplate = false, scopeOf = () => "" } = {}) {
  const tokens = text.length > MAX_LENGTH ? null : tokenize(text, isTemplate);
  if (!tokens || tokens.length === 0) return null;
  return waysTo(parse(tokens, { isTemplate, scopeOf, literals: isTemplate ? TEMPLATE_LITERALS : LITERALS }), is);
}
/** The condition of a server template as a tree of { all }, { any }, { not }, { fact } and { value }; one fact when it cannot be read. */
export function parseCondition(text) {
  const tokens = text.length > MAX_LENGTH ? null : tokenize(text, true);
  if (!tokens || tokens.length === 0) return { fact: { of: text.replace(/\s+/g, " ").trim(), op: "truth" } };
  return parse(tokens, { isTemplate: true, scopeOf: () => "", literals: TEMPLATE_LITERALS });
}
/** Conditions that hold together (what readCondition gave, nulls left out), ready for `neverBoth`. */
export function allOf(conditions) {
  const facts = new Map(); // what is compared -> the facts about it
  const choices = []; // the conditions with more than one way to hold
  for (const ways of conditions) {
    if (ways?.length === 1) {
      for (const f of ways[0]) {
        const known = facts.get(f.of);
        if (!known) facts.set(f.of, [f]);
        else if (!known.some((k) => k.op === f.op && k.lit === f.lit && k.is === f.is)) known.push(f);
      }
    }
    if (ways && ways.length !== 1) choices.push(ways);
  }
  return { facts, choices };
}
/** Is there no way for both sets of conditions to hold? */
export function neverBoth(a, b) {
  const against = (f, { facts }) => (facts.get(f.of) || []).some((g) => contradict(f, g));
  const [few, many] = a.facts.size < b.facts.size ? [a, b] : [b, a];
  for (const list of few.facts.values()) if (list.some((f) => against(f, many))) return true;
  const fails = (ways, set) => ways.every((way) => way.some((f) => against(f, set)));
  return (
    a.choices.some((ways) => fails(ways, b)) ||
    b.choices.some((ways) => fails(ways, a)) ||
    a.choices.some((x) => b.choices.some((y) => x.every((way) => y.every((other) => way.some((f) => other.some((g) => contradict(f, g)))))))
  );
}
