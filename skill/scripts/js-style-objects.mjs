#!/usr/bin/env node
/**
 * Plain JS/TS style objects as CSS declarations, for the `declaration` surface of rule-api.mjs.
 *
 *   export const styles = { root: { backgroundColor: "#f1f5f9", borderRadius: 8 } } as const;
 *
 * An object literal counts as a style object only when every key is a CSS property (camelCase, vendor-prefixed or a quoted
 * kebab-case name), a nested selector or at-rule key ("&:hover", ":focus", "@media ..."), or a key whose value is another
 * object; and it holds at least two CSS property keys, or one CSS property key next to a nested selector. Spreads are
 * neutral. Anything else (`id`, `label`, `status`, `type`, `x`, methods, TS optional members) disqualifies the object, so
 * data objects such as `{ label: "red" }`, `{ status: "green" }` or element records stay out.
 *
 * Only literal values are emitted: strings (a template literal without `${}` counts) and plain decimal numbers
 * (`zIndex: 9999`, `marginLeft: -4`, `opacity: 0.5`), the number as written, with no unit added. The caller decides which
 * properties and values matter. Offsets are into the text given, which must have comments blanked with offsets kept.
 *
 * With `{ jsxAttrs: true }` the object of an inline JSX `style={{ ... }}`, `sx={{ ... }}` or `css={{ ... }}` attribute is read
 * too. The attribute says it is a style object, so one CSS property is enough and other keys (`"--gap"`, sx shorthands such
 * as `p`) are passed over instead of disqualifying it. Those declarations carry `inline: true`.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CSS_PROPERTY_KEYS = new Set(
  (
    "accentColor alignContent alignItems alignSelf all anchorName animation animationDelay animationDirection animationDuration " +
    "animationFillMode animationIterationCount animationName animationPlayState animationTimingFunction appearance aspectRatio " +
    "backdropFilter backfaceVisibility background backgroundAttachment backgroundBlendMode backgroundClip backgroundColor " +
    "backgroundImage backgroundOrigin backgroundPosition backgroundRepeat backgroundSize blockSize border borderBlock " +
    "borderBlockColor borderBlockEnd borderBlockEndColor borderBlockEndStyle borderBlockEndWidth borderBlockStart " +
    "borderBlockStartColor borderBlockStartStyle borderBlockStartWidth borderBottom borderBottomColor borderBottomLeftRadius " +
    "borderBottomRightRadius borderBottomStyle borderBottomWidth borderCollapse borderColor borderEndEndRadius " +
    "borderEndStartRadius borderInline borderInlineColor borderInlineEnd borderInlineEndColor borderInlineEndStyle " +
    "borderInlineEndWidth borderInlineStart borderInlineStartColor borderInlineStartStyle borderInlineStartWidth borderLeft " +
    "borderLeftColor borderLeftStyle borderLeftWidth borderRadius borderRight borderRightColor borderRightStyle " +
    "borderRightWidth borderSpacing borderStartEndRadius borderStartStartRadius borderStyle borderTop borderTopColor " +
    "borderTopLeftRadius borderTopRightRadius borderTopStyle borderTopWidth borderWidth bottom boxShadow boxSizing caretColor " +
    "clear clip clipPath color colorScheme columnGap columnRule columnRuleColor columns contain container containerName " +
    "containerType content contentVisibility cursor direction display fieldSizing fill fillOpacity filter flex flexBasis " +
    "flexDirection flexFlow flexGrow flexShrink flexWrap float floodColor font fontFamily fontFeatureSettings fontSize " +
    "fontStyle fontVariant fontWeight gap grid gridArea gridAutoColumns gridAutoFlow gridAutoRows gridColumn gridColumnEnd " +
    "gridColumnGap gridColumnStart gridGap gridRow gridRowEnd gridRowGap gridRowStart gridTemplate gridTemplateAreas " +
    "gridTemplateColumns gridTemplateRows height hyphens inlineSize inset insetBlock insetInline interpolateSize isolation " +
    "justifyContent justifyItems justifySelf left letterSpacing lightingColor lineClamp lineHeight listStyle listStyleType margin " +
    "marginBlock marginBlockEnd marginBlockStart marginBottom marginInline marginInlineEnd marginInlineStart marginLeft " +
    "marginRight marginTop mask maskImage maxBlockSize maxHeight maxInlineSize maxWidth minBlockSize minHeight " +
    "minInlineSize minWidth mixBlendMode objectFit objectPosition opacity order outline outlineColor outlineOffset " +
    "outlineStyle outlineWidth overflow overflowWrap overflowX overflowY overscrollBehavior overscrollBehaviorX " +
    "overscrollBehaviorY padding paddingBlock paddingBlockEnd paddingBlockStart paddingBottom paddingInline paddingInlineEnd " +
    "paddingInlineStart paddingLeft paddingRight paddingTop placeContent placeItems placeSelf pointerEvents position " +
    "positionAnchor resize right rotate rowGap scale scrollBehavior scrollMargin scrollMarginBlock scrollMarginInline " +
    "scrollPadding scrollPaddingBlock scrollPaddingInline scrollSnapAlign scrollSnapType scrollbarColor scrollbarGutter " +
    "scrollbarWidth stopColor stroke strokeDasharray strokeLinecap strokeOpacity strokeWidth tableLayout textAlign " +
    "textDecoration textDecorationColor textDecorationLine textEmphasisColor textIndent textOverflow textShadow " +
    "textTransform textUnderlineOffset textWrap top touchAction transform transformOrigin transition transitionDelay " +
    "transitionDuration transitionProperty transitionTimingFunction translate userSelect verticalAlign viewTransitionName " +
    "visibility whiteSpace width willChange wordBreak wordSpacing wordWrap writingMode zIndex"
  ).split(" ")
);

export const toKebabProperty = (key) =>
  String(key)
    .replace(/^(Webkit|Moz|O)(?=[A-Z])/, (m) => `-${m.toLowerCase()}`)
    .replace(/^ms(?=[A-Z])/, "-ms")
    .replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

const toCamel = (key) => String(key).replace(/-([a-z])/g, (_, c) => c.toUpperCase());

function isCssPropertyKey(key, quoted) {
  if (/^(?:Webkit|Moz|O|ms)[A-Z][a-zA-Z]+$/.test(key)) return true;
  if (quoted && /^-(?:webkit|moz|o|ms)-[a-z]+(?:-[a-z]+)*$/.test(key)) {
    const stripped = toCamel(key.replace(/^-(?:webkit|moz|o|ms)-/, ""));
    return CSS_PROPERTY_KEYS.has(stripped) || /^(?:text(?:Fill|Stroke)(?:Color|Width)|boxOrient|fontSmoothing)$/.test(stripped);
  }
  if (quoted && /^[a-z]+(?:-[a-z]+)+$/.test(key)) return CSS_PROPERTY_KEYS.has(toCamel(key));
  return CSS_PROPERTY_KEYS.has(key);
}

const isNestedSelectorKey = (key) => /^\s*(?:[&:@>+~*[.#]|.*&)/.test(key);

function isCtrlParenOpen(src, openIdx) {
  let p = openIdx - 1;
  while (p >= 0 && /\s/.test(src[p])) p--;
  if (p < 0 || !/[A-Za-z0-9_$]/.test(src[p])) return false;
  let ks = p;
  while (ks > 0 && /[A-Za-z0-9_$]/.test(src[ks - 1])) ks--;
  const kw = src.slice(ks, p + 1);
  const hasDotOrHash = (start) => {
    let d = start - 1;
    while (d >= 0 && /\s/.test(src[d])) d--;
    return d >= 0 && (src[d] === "." || src[d] === "#");
  };
  if (kw === "if" || kw === "while" || kw === "with" || kw === "for") return !hasDotOrHash(ks);
  if (kw === "await") {
    let pe = ks - 1;
    while (pe >= 0 && /\s/.test(src[pe])) pe--;
    if (pe < 0 || !/[A-Za-z0-9_$]/.test(src[pe])) return false;
    let ps = pe;
    while (ps > 0 && /[A-Za-z0-9_$]/.test(src[ps - 1])) ps--;
    return src.slice(ps, pe + 1) === "for" && !hasDotOrHash(ps);
  }
  return false;
}

/** Spans of string, template and regex literals, and every balanced `{}` pair in code with depth-0 entry spans. */
function scanJs(src) {
  const braces = [];
  const stack = []; // { kind: "brace", open, commas } | { kind: "tpl-expr" }
  const modes = ["code"];
  const brackets = []; // open ( [ { in code, to tell parameter defaults and depth-0 commas
  const parenCtrlStack = [];
  let lastSig = "";
  let lastWord = "";
  let sawNl = false;
  let i = 0;
  const n = src.length;
  const strEnd = (start, q) => {
    for (let k = start + 1; k < n; k++) {
      const c = src[k];
      if (c === "\\") k += src[k + 1] === "\r" && src[k + 2] === "\n" ? 2 : 1;
      else if (c === q) return k;
      else if (c === "\n") return k - 1; // an unterminated quote is JSX prose or broken input: stop at the line end
    }
    return n - 1;
  };
  const regexEnd = (start) => {
    let inClass = false;
    for (let k = start + 1; k < n; k++) {
      const c = src[k];
      if (c === "\\") k++;
      else if (c === "\n") return -1;
      else if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) return k;
    }
    return -1;
  };
  while (i < n) {
    const ch = src[i];
    if (modes[modes.length - 1] === "tpl") {
      if (ch === "\\") { i += src[i + 1] === "\r" && src[i + 2] === "\n" ? 3 : 2; continue; }
      if (ch === "`") { modes.pop(); lastSig = "`"; lastWord = ""; sawNl = false; i++; continue; }
      if (ch === "$" && src[i + 1] === "{") { modes.push("code"); stack.push({ kind: "tpl-expr" }); brackets.push("{"); i += 2; lastSig = "{"; lastWord = ""; sawNl = false; continue; }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") { i = strEnd(i, ch) + 1; lastSig = ch; lastWord = ""; sawNl = false; continue; }
    if (ch === "`") { modes.push("tpl"); i++; continue; }
    if (
      ch === "/" &&
      src[i - 1] !== "<" &&
      src[i + 1] !== ">" &&
      src[i + 1] !== "/" &&
      src[i + 1] !== "*" &&
      (lastSig === "" ||
        lastSig === "=>" ||
        lastSig === "control)" ||
        (lastSig.length === 1 && /[(,=:[!&|?{};+\-*%~^]/.test(lastSig)) ||
        /^(?:return|typeof|case|in|of|delete|void|throw|new|yield|await|else|do|default)$/.test(lastWord))
    ) {
      const e = regexEnd(i);
      if (e !== -1) { i = e + 1; lastSig = "/"; lastWord = ""; sawNl = false; continue; }
    }
    if (ch === "{") {
      stack.push({ kind: "brace", open: i, commas: [], prevSig: lastSig, prevWord: lastWord, inParen: brackets[brackets.length - 1] === "(", jsxAttr: lastSig === "{" && stack[stack.length - 1]?.prevSig === "=", outerOpen: stack[stack.length - 1]?.open });
      brackets.push("{");
      lastSig = "{";
      lastWord = "";
      sawNl = false;
      i++;
      continue;
    }
    if (ch === "}") {
      const top = stack.pop();
      while (brackets.length > 0 && brackets.pop() !== "{") {}
      if (top && top.kind === "tpl-expr") {
        modes.pop();
        i++;
        continue;
      }
      if (top) {
        const entries = [];
        let start = top.open + 1;
        for (const c of top.commas) {
          entries.push({ start, end: c });
          start = c + 1;
        }
        entries.push({ start, end: i });
        braces.push({ open: top.open, close: i, prevSig: top.prevSig, prevWord: top.prevWord, inParen: top.inParen, jsxAttr: top.jsxAttr, outerOpen: top.outerOpen, entries });
      }
      lastSig = "}";
      lastWord = "";
      sawNl = false;
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let k = i + 1;
      while (k < n && /[\w$]/.test(src[k])) k++;
      lastWord = lastSig === "." || lastSig === "#" ? "" : src.slice(i, k);
      lastSig = "w";
      sawNl = false;
      i = k;
      continue;
    }
    if (ch === "(") {
      parenCtrlStack.push(isCtrlParenOpen(src, i));
      brackets.push("(");
      lastSig = "(";
      lastWord = "";
      sawNl = false;
      i++;
      continue;
    }
    if (ch === "[") {
      brackets.push("[");
      lastSig = "[";
      lastWord = "";
      sawNl = false;
      i++;
      continue;
    }
    if (ch === ")") {
      if (brackets.length > 0 && brackets[brackets.length - 1] !== "{") brackets.pop();
      lastSig = parenCtrlStack.length > 0 && parenCtrlStack.pop() ? "control)" : ")";
      lastWord = "";
      sawNl = false;
      i++;
      continue;
    }
    if (ch === "]") {
      if (brackets.length > 0 && brackets[brackets.length - 1] !== "{") brackets.pop();
      lastSig = "]";
      lastWord = "";
      sawNl = false;
      i++;
      continue;
    }
    if (ch === "," && brackets[brackets.length - 1] === "{") {
      const top = stack[stack.length - 1];
      if (top && top.kind === "brace") top.commas.push(i);
    }
    if (ch === "\n") {
      sawNl = true;
    } else if (!/\s/.test(ch)) {
      if (ch === "=" && src[i + 1] === ">") {
        lastSig = "=>";
        i++;
      } else if ((ch === "+" || ch === "-") && src[i + 1] === ch) {
        lastSig = ch + ch;
        i++;
      } else if (
        ch === "!" &&
        src[i + 1] !== "=" &&
        !sawNl &&
        (lastSig === ")" ||
          lastSig === "]" ||
          lastSig === "'" ||
          lastSig === '"' ||
          lastSig === "`" ||
          lastSig === "/" ||
          lastSig === "++" ||
          lastSig === "--" ||
          lastSig === "postfix!" ||
          (lastSig === "w" &&
            !/^(?:return|typeof|case|in|of|delete|void|throw|new|yield|await|else|do|default)$/.test(lastWord)))
      ) {
        lastSig = "postfix!";
      } else {
        lastSig = ch;
      }
      sawNl = false;
      lastWord = "";
    }
    i++;
  }
  return braces;
}

function consumeOptionalAndColon(entry, startPos) {
  let pos = startPos;
  while (pos < entry.length && /\s/.test(entry[pos])) pos++;
  let opt = "";
  if (entry[pos] === "?") {
    opt = "?";
    pos++;
    while (pos < entry.length && /\s/.test(entry[pos])) pos++;
  }
  if (entry[pos] !== ":") return null;
  pos++;
  while (pos < entry.length && /\s/.test(entry[pos])) pos++;
  return { end: pos, opt };
}

function matchEntryHeader(entry) {
  let k = 0;
  while (k < entry.length && /\s/.test(entry[k])) k++;
  if (entry[k] !== "[") {
    const m = ENTRY_KEY_RE.exec(entry);
    if (!m) return null;
    const colon = consumeOptionalAndColon(entry, m[0].length);
    if (!colon) return null;
    return [entry.slice(0, colon.end), m[1], m[2], m[3], undefined, colon.opt];
  }
  let depth = 0;
  let q = null;
  let i = k;
  for (; i < entry.length; i++) {
    const ch = entry[i];
    if (q) {
      if (ch === "\\" && i + 1 < entry.length) {
        i += entry[i + 1] === "\r" && entry[i + 2] === "\n" ? 2 : 1;
        continue;
      }
      if (ch === q || (q !== "`" && ch === "\n")) q = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      q = ch;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) break;
  }
  if (depth !== 0) return null;
  const computed = entry.slice(k, i + 1);
  const colon = consumeOptionalAndColon(entry, i + 1);
  if (!colon) return null;
  return [entry.slice(0, colon.end), undefined, undefined, undefined, computed, colon.opt];
}

const ENTRY_KEY_RE = /^\s*(?:([A-Za-z_$][\w$]*)|"((?:\\(?:\r\n|[\s\S])|[^"\\\n])*)"|'((?:\\(?:\r\n|[\s\S])|[^'\\\n])*)')/;

const NUMBER_VALUE_RE = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:\s+as\s+const)?$/;
const INLINE_STYLE_ATTR_RE = /(?<![\w$.:-])(?:style|sx|css)\s*=\s*$/;

/**
 * Returns [{ property, rawProperty, value, valueStart, quote, inline? }] for string-literal and number-literal values of
 * CSS property keys in style objects. `property` is kebab-case lowercase; `valueStart` is the offset of the first character
 * inside the quotes, or of the number, whose `quote` is "" and whose `value` is its text as written (`"9999"`, `"-1"`).
 * `jsxAttrs: true` adds the objects of inline JSX `style` / `sx` / `css` attributes, marked `inline: true`.
 */
export function extractJsStyleObjectDeclarations(src, { jsxAttrs = false } = {}) {
  const text = String(src || "");
  const out = [];
  for (const b of scanJs(text)) {
    // `) {` and `=> {` open function bodies; a word other than these keywords before `{` is a statement block or a type.
    // `(opts = { ... })` is a parameter default: configuration passed in, not a style applied here.
    // `attr={{ ... }}` is a JSX prop: style={{}}, sx={{}} and css={{}} belong to dsaf/hardcoded-color (the caller asks for
    // them with `jsxAttrs`), other props are not styles.
    const inline = b.jsxAttr && jsxAttrs && INLINE_STYLE_ATTR_RE.test(text.slice(Math.max(0, b.outerOpen - 40), b.outerOpen));
    if (b.jsxAttr && !inline) continue;
    // `expect(el).toHaveStyle({ ... })`: the expected value of an assertion, not a style applied to UI (any file name).
    if (/\.\s*toHaveStyle(?:Rule)?\s*\(\s*(?:[^(){};]*,\s*)?$/.test(text.slice(Math.max(0, b.open - 300), b.open))) continue;
    if (b.prevSig === ")" || b.prevSig === "control)" || b.prevSig === ">" || b.prevSig === "=>" || (b.prevSig === "=" && b.inParen) || (b.prevSig === "w" && !/^(?:return|default|of|in|yield|await|as|satisfies)$/.test(b.prevWord))) {
      continue;
    }
    let cssKeys = 0;
    let nestedKeys = 0;
    let ok = true;
    const emitted = [];
    for (const e of b.entries) {
      const entry = text.slice(e.start, e.end);
      if (!entry.trim()) continue;
      if (/^\s*\.\.\./.test(entry)) continue;
      const m = matchEntryHeader(entry);
      if (!m) {
        // shorthand `{ color }` keeps the object a style object; anything else (methods, statements) does not
        const sh = /^\s*([A-Za-z_$][\w$]*)\s*$/.exec(entry);
        if (sh && isCssPropertyKey(sh[1], false)) { cssKeys++; continue; }
        if (inline) continue;
        ok = false;
        break;
      }
      if (m[5] === "?") { ok = false; break; }
      const valueOff = e.start + m[0].length;
      const value = text.slice(valueOff, e.end).trim();
      const quoted = m[2] !== undefined || m[3] !== undefined;
      const key = m[1] ?? m[2] ?? m[3] ?? m[4];
      if (m[4] !== undefined || (quoted && isNestedSelectorKey(key))) {
        if (value.startsWith("{") || inline) { nestedKeys++; continue; }
        ok = false;
        break;
      }
      if (!isCssPropertyKey(key, quoted)) {
        if ((value.startsWith("{") && !quoted) || inline) continue; // `root: { ... }`: a named style group, judged on its own
        ok = false;
        break;
      }
      cssKeys++;
      const lit = value.startsWith("`")
        ? /^(`)((?:\\[\s\S]|[^\\`])*)\1(?:\s+as\s+const)?$/.exec(value)
        : /^(["'])((?:\\(?:\r\n|[\s\S])|(?!\1)[^\\\n])*)\1(?:\s+as\s+const)?$/.exec(value);
      const flag = inline ? { inline: true } : {};
      if (lit && !(lit[1] === "`" && lit[2].includes("${"))) {
        const rel = text.indexOf(lit[0], valueOff);
        emitted.push({
          property: toKebabProperty(key).toLowerCase(),
          rawProperty: key,
          value: lit[2],
          valueStart: rel + 1,
          quote: lit[1],
          ...flag,
        });
      } else if (NUMBER_VALUE_RE.test(value)) {
        // The number as written: React reads a bare number as px for lengths and as a plain number for zIndex, opacity,
        // flex, lineHeight or fontWeight, so no unit is added here.
        emitted.push({ property: toKebabProperty(key).toLowerCase(), rawProperty: key, value: /^\S+/.exec(value)[0], valueStart: text.indexOf(value, valueOff), quote: "", ...flag });
      }
    }
    if (!ok || !(inline || cssKeys >= 2 || (cssKeys >= 1 && nestedKeys >= 1))) continue;
    for (const item of emitted) out.push(item);
  }
  return out.sort((a, b) => a.valueStart - b.valueStart);
}

async function runSelfTest() {
  const assert = (await import("node:assert/strict")).default;
  // `props`: the string-literal declarations, which is what every assertion written before numbers were emitted is about.
  const props = (src) => extractJsStyleObjectDeclarations(src).filter((d) => d.quote).map((d) => `${d.property}=${d.value}`);
  const all = (src, opts) => extractJsStyleObjectDeclarations(src, opts).map((d) => `${d.property}=${d.value}${d.inline ? " inline" : ""}`);
  assert.deepEqual(props('export const styles = { root: { backgroundColor: "#f1f5f9", borderRadius: 8 } } as const;'), ["background-color=#f1f5f9"]);
  assert.deepEqual(props("const s = { color: '#fff', '&:hover': { color: 'red', opacity: 1 } };"), ["color=#fff", "color=red"]);
  assert.deepEqual(props('const s = { WebkitTextFillColor: "#000", "border-top-color": "#111" };'), ["-webkit-text-fill-color=#000", "border-top-color=#111"]);
  assert.deepEqual(props("const s = { ...base, color: `#123456`, margin: 0 };"), ["color=#123456"]);
  assert.deepEqual(props('<Custom Style={{ color: "#dead00", background: "#bad123" }} />'), [], "a JSX prop object is left to the JSX rules");
  assert.deepEqual(props('function css(opts = { outline: "none", color: "#f0a" }) { return opts; }'), [], "a parameter default is not a style object");
  assert.deepEqual(props('const s = [fn(), { color: "#f0a", margin: 0 }];'), ["color=#f0a"], "brackets balance across calls");
  assert.deepEqual(props('expect(el).toHaveStyle({ color: "rgb(250, 128, 114)", background: "olive" });'), [], "an assertion's expected value is not a style object");
  assert.deepEqual(props('expect(el).not.toHaveStyle({ color: "#f0a", margin: 0 });'), []);
  // not style objects
  assert.deepEqual(props('const id = "#main"; const a = { label: "red" }; const b = { status: "green", color: "#0f0" };'), []);
  assert.deepEqual(props('const el = { type: "rectangle", x: 0, strokeColor: "#1e1e1e", backgroundColor: "#ffffff" };'), []);
  assert.deepEqual(props('const one = { color: "#ff0000" };'), [], "a single property is not enough evidence");
  assert.deepEqual(props('interface P { color?: string; background?: string }\ntype Q = { color: "#fff"; width: "1px" };'), []);
  assert.deepEqual(props('function f() { color: "#fff", width; }\nconst g = () => { return 1; };'), []);
  assert.deepEqual(props("const s = { color: `${theme.fg}`, background: tokens.bg };"), [], "interpolations and identifiers are not literals");
  // strings, templates and regexes do not open braces
  assert.deepEqual(props('const r = /[{]/; const t = `{ color: "#fff", width: 1 }`; const s = "{ color: \'#fff\', width: 1 }";'), []);
  const off = extractJsStyleObjectDeclarations('x = { color: "#abc", width: "1px" }')[0];
  assert.equal('x = { color: "#abc", width: "1px" }'.slice(off.valueStart, off.valueStart + 4), "#abc");
  // S-09: linear time on large whitespace before ":" without ReDoS backtracking
  const t0 = Date.now();
  assert.deepEqual(props(`const s = { a${" ".repeat(50000)} };`), []);
  assert.deepEqual(props(`const s = { [k]${" ".repeat(50000)} };`), []);
  assert.ok(Date.now() - t0 < 500, "whitespace without colon does not backtrack");
  // S-47: regex after arrow =>, yield, and await does not eat the rest of the file
  assert.deepEqual(props('const f = () => /[{]/; const s = { color: "#fff", margin: 0 };'), ["color=#fff"]);
  assert.deepEqual(props('function* g() { yield /[{]/; } const s = { color: "#fff", margin: 0 };'), ["color=#fff"]);
  assert.deepEqual(props('async function h(x) { await /[{]/; } const s = { color: "#fff", margin: 0 };'), ["color=#fff"]);
  // S-48: static multiline backtick literals work; interpolated ones do not
  assert.deepEqual(props("const s = { color: `#123\n456`, margin: 0 };"), ["color=#123\n456"]);
  assert.deepEqual(props("const s = { color: `${x}\n#123`, margin: 0 };"), []);
  // S-49: quoted hyphenated vendor CSS properties are accepted; unknown ones rejected
  assert.deepEqual(
    props('const s = { "-webkit-text-fill-color": "#000", "-webkit-text-stroke-color": "#111" };'),
    ["-webkit-text-fill-color=#000", "-webkit-text-stroke-color=#111"]
  );
  assert.deepEqual(props('const s = { "-webkit-bogus-prop": "#000", color: "#fff" };'), []);
  // S2-03: regex literals inside object entries and after control) parens
  assert.deepEqual(
    props('const s = { color: /"/.test(x) ? "#ff0000" : "#000000", paddingLeft: "13px", backgroundColor: "#112233" };'),
    ["padding-left=13px", "background-color=#112233"]
  );
  assert.deepEqual(
    props('const s = { color: /[,}]/.test(x) ? "#ff0000" : "#000000", backgroundColor: "#112233" };'),
    ["background-color=#112233"]
  );
  assert.deepEqual(
    props('<div style={(() => { if (c) /"/; return { paddingLeft: "13px", color: "#000" }; })()} />'),
    ["padding-left=13px", "color=#000"]
  );
  assert.deepEqual(props('if (c) { color: "#ff0000", margin: 0 }'), [], "control statement block stays rejected");
  assert.deepEqual(props('const s = { background: `${/"/}`, color: "#ff0000", margin: 0 };'), ["color=#ff0000"]);
  // S6-09: postfix ++ / -- divides instead of starting a regex, while unary + / - still allow regex
  assert.deepEqual(
    props('const x = [a++ / 2, { color: "#fff", margin: 0 }, b-- / 2];'),
    ["color=#fff"],
    "S6-09: postfix ++ / and -- / divide cleanly without swallowing style object"
  );
  assert.deepEqual(
    props('const r = + /[{]/; const r2 = - /[{]/; const s = { color: "#123456", margin: 0 };'),
    ["color=#123456"],
    "S6-09: unary + /re/ and - /re/ still parse as regex"
  );
  assert.deepEqual(
    props('const r = a + + /[{]/; const r2 = a+++/[{]/; const r3 = a---/[{]/; const s = { color: "#abcdef", margin: 0 };'),
    ["color=#abcdef"],
    "S6-09: spaced + + and postfix ++ followed by binary + / -- followed by binary - still allow regex"
  );
  // S7-07: CRLF line continuation \\\r\n inside strings and computed keys
  assert.deepEqual(
    props('const s = "x\\\r\n{ color: \'#ff0000\', margin: 0 }";'),
    [],
    "S7-07: CRLF continuation keeps string closed across line break"
  );
  assert.deepEqual(
    props('const s = { ["&:h\\\r\nover"]: { color: "#ff0000", margin: 0 }, opacity: 1 };'),
    ["color=#ff0000"],
    "S7-07: CRLF continuation inside computed key keeps key intact"
  );
  assert.deepEqual(
    props('const s = { color: "#ff0000\\\r\n", margin: 0 };'),
    ["color=#ff0000\\\r\n"],
    "S7-07: CRLF continuation inside style string literal value still matches"
  );
  // S7-14: member-property access (obj.return / 2) and postfix TS non-null (a! / 2) do not start a regex literal
  assert.deepEqual(
    props('const x = obj.return / 2 + fn({ color: "#ff0000", margin: 0 }) / 3;'),
    ["color=#ff0000"],
    "S7-14: obj.return / 2 divides cleanly"
  );
  assert.deepEqual(
    props('const x = obj?.return / 2 + fn({ color: "#00ff00", margin: 0 }) / 3;'),
    ["color=#00ff00"],
    "S7-14: obj?.return / 2 divides cleanly"
  );
  assert.deepEqual(
    props('const x = a! / 2 + (a)! / 2 + fn()[0]! / 2 + "s"! / 2 + a!! / 2 + fn({ color: "#112233", margin: 0 }) / 3;'),
    ["color=#112233"],
    "S7-14: postfix TS non-null assertion ! / 2 divides cleanly"
  );
  assert.deepEqual(
    props('const x = ! /[{]/; const y = !! /[{]/; function f() { return ! /[{]/; } if (c) ! /[{]/; const z = a\n! /[{]/; const s = { color: "#445566", margin: 0 };'),
    ["color=#445566"],
    "S7-14 clean control: unary ! /re/ (including !!, after keyword/control)/newline) still parses as regex"
  );
  // S8-11: `export default /[`]/` parses regex without eating style object, and quoted keys support `\` escapes
  assert.deepEqual(
    props('export default /[`]/;\nconst s = { color: "#123456", margin: 0 };'),
    ["color=#123456"],
    "S8-11: export default /[`]/ parses as regex"
  );
  assert.deepEqual(
    props('const d = obj.default / 2 + fn({ color: "#654321", margin: 0 }) / 3;'),
    ["color=#654321"],
    "S8-11 clean control: obj.default / 2 divides cleanly"
  );
  assert.deepEqual(
    props('const s = { "[data-x=\\"a\\"]": { color: "#aa00bb", margin: 0 }, opacity: 1 };'),
    ["color=#aa00bb"],
    "S8-11: escaped double quote inside quoted nested selector key"
  );
  assert.deepEqual(
    props("const s = { '[data-x=\\'a\\']': { color: '#bb00aa', margin: 0 }, opacity: 1 };"),
    ["color=#bb00aa"],
    "S8-11: escaped single quote inside quoted nested selector key"
  );
  assert.deepEqual(
    props('const s = { "&:h\\\r\nover": { color: "#cc00dd", margin: 0 }, opacity: 1 };'),
    ["color=#cc00dd"],
    "S8-11: CRLF line continuation inside quoted nested selector key"
  );
  // R14-scanner-9a: number literals are emitted as written, with no unit; anything computed is not
  assert.deepEqual(all('const s = { position: "fixed", zIndex: 9999 };'), ["position=fixed", "z-index=9999"], "R14-scanner-9a: a numeric value is a declaration");
  assert.deepEqual(
    all("const s = StyleSheet.create({ box: { marginLeft: 11, padding: 4 }, off: { zIndex: -1, opacity: .5, lineHeight: 1.25 as const, flex: 1. } });"),
    ["margin-left=11", "padding=4", "z-index=-1", "opacity=.5", "line-height=1.25", "flex=1."],
    "R14-scanner-9a: negative numbers, decimals and `as const`; no px is appended"
  );
  assert.deepEqual(
    all("const s = { zIndex: 10 + 1, margin: -x, top: 1e3, width: 0x10, height: 1_000, opacity: NaN, order: 1n, padding: 4 };"),
    ["padding=4"],
    "R14-scanner-9a clean control: expressions and non-decimal number forms are not literals"
  );
  assert.deepEqual(all("const one = { zIndex: 9999 };"), [], "R14-scanner-9a clean control: a single property is still not enough evidence");
  assert.deepEqual(all('const el = { type: "rectangle", x: 0, width: 10, height: 20 };'), [], "R14-scanner-9a clean control: a data object stays out");
  const num = "x = { zIndex:   -42, width: 1 }";
  const numDecl = extractJsStyleObjectDeclarations(num)[0];
  assert.deepEqual([num.slice(numDecl.valueStart, numDecl.valueStart + 3), numDecl.quote], ["-42", ""], "R14-scanner-9a: valueStart is the offset of the number");
  // R14-scanner-9b: inline JSX style / sx / css objects are read on request only, flagged, and need no second property
  const jsx = '<div style={{ zIndex: 9999 }} /><Box sx={{ p: 2, "--gap": "4px", marginLeft: "11px", "&:hover": { color: "#abc", opacity: 1 } }} css={{ top: 0 }} />';
  assert.deepEqual(all(jsx), ["color=#abc", "opacity=1"], "R14-scanner-9b clean control: by default only the nested object is read, as before");
  assert.deepEqual(
    all(jsx, { jsxAttrs: true }),
    ["z-index=9999 inline", "margin-left=11px inline", "color=#abc", "opacity=1", "top=0 inline"],
    "R14-scanner-9b: a one-property inline object counts, and non-CSS keys are passed over"
  );
  assert.deepEqual(
    all('<Custom Style={{ color: "#dead00", background: "#bad123" }} data-style={{ color: "red", top: 0 }} options={{ color: "red", width: 2 }} />', { jsxAttrs: true }),
    [],
    "R14-scanner-9b clean control: only the style, sx and css attributes are style objects"
  );
  assert.deepEqual(all("<div style={cond ? { zIndex: 5 } : { zIndex: 6, top: 0 }} />", { jsxAttrs: true }), ["z-index=6", "top=0"], "R14-scanner-9b clean control: an object in a style expression is judged as a plain object");
  console.log("JS_STYLE_OBJECTS_SELF_TEST_PASSED");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--self-test")) {
    runSelfTest().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  } else console.log("Usage: node skill/scripts/js-style-objects.mjs --self-test");
}
