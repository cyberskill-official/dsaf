#!/usr/bin/env node
/**
 * Project custom rules: `customRules` in dsaf.config.json (docs/custom-rules.md). Experimental.
 *
 * A custom rule is data, never code: a JSON object with an id, a message, a level and exactly one matcher
 * (`declaration`, `element` or `token`). Nothing in it is evaluated, imported or run. Patterns are literal strings in
 * which `*` stands for any run of characters (no regular expressions); every string is length-limited and every list is
 * capped, and the matcher runs in time linear in the pattern and the text. Unknown keys are rejected.
 *
 * validateCustomRules() checks a config file's array (config.mjs calls it for every file of an `extends` chain);
 * mergeCustomRules() merges parents and child by id; syncCustomRules(config) compiles the effective config's rules into
 * normal defineRule() rules and registers them (rule-api.mjs) and their catalog entries (rule-registry.mjs), replacing
 * whatever custom rules were active before. Scanners call it with the config they were given, so worker threads,
 * which receive the config as plain JSON, compile their own copy.
 */
import { realpathSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { attrsOf, attrValue, defineRule, registerRule, unregisterRule } from "./rule-api.mjs";
import { setCustomCatalogRules } from "./rule-registry.mjs";
import { anchorConfigGlob, compileLinearGlob, isAncestorBase } from "./config.mjs";
import { slashPath } from "./lib/fs-safe.mjs";

export const CUSTOM_RULES_DOCS_URL = "https://dsaf.cyberskill.world/custom-rules";

const RULE_KEYS = ["id", "message", "help", "level", "maturity", "files", "ignores", "declaration", "element", "token"];
const MATCHERS = ["declaration", "element", "token"];
const DECLARATION_KEYS = ["property", "value", "valueNot", "requireToken", "sources"];
const ELEMENT_KEYS = ["name", "attributes", "requireAnyAttribute", "fileKinds"];
const CONDITION_KEYS = ["name", "present", "absent", "equals", "oneOf"];
const CONDITION_TESTS = ["present", "absent", "equals", "oneOf"];
const TOKEN_KEYS = ["name", "replacement"];
const SOURCES = ["stylesheet", "style-block", "js-object"];
export const CUSTOM_RULE_FILE_KINDS = Object.freeze(["jsx", "html", "vue", "svelte", "astro", "mdx"]);
const LEVELS = { error: ["floor", "error"], warn: ["reflex", "warning"], note: ["finish", "note"] };
const MATURITIES = ["stable", "experimental"];
const RESERVED_NAMESPACES = new Set(["dsaf", "axe"]);
// Keys that ask for code: answered with the reason instead of a plain "unknown key".
const CODE_KEYS = new Set(["script", "module", "path", "require", "import", "create", "fn", "function", "code", "expression", "eval", "exec", "regex", "regexp", "pattern", "plugin", "handler", "visitor", "js"]);

export const CUSTOM_RULE_LIMITS = Object.freeze({ rules: 100, list: 32, id: 80, message: 300, help: 300, name: 100, value: 200, glob: 200, stars: 4 });
const ID_RE = /^[a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;
const PROPERTY_RE = /^[a-z*-][a-z0-9*-]*$/;
const ELEMENT_RE = /^[A-Za-z*][A-Za-z0-9_.:*-]*$/;
const ATTRIBUTE_RE = /^[A-Za-z_:@][A-Za-z0-9_:.@-]*$/;
const TOKEN_RE = /^(?:--|\$|@)[A-Za-z0-9_*-]+$/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

const plainObject = (x) => Boolean(x) && typeof x === "object" && !Array.isArray(x);
const listOf = (x) => (Array.isArray(x) ? x : [x]);
const stars = (s) => s.split("*").length - 1;

/**
 * Check a config file's `customRules` value. Returns a normalized deep copy (lists always arrays, property and token
 * names as written) or throws `fail(message)` naming the rule index, its id and the key.
 */
export function validateCustomRules(value, fail = (msg) => { throw new Error(msg); }) {
  if (!Array.isArray(value)) fail(`"customRules" must be an array of rule objects`);
  if (value.length > CUSTOM_RULE_LIMITS.rules) fail(`"customRules" has ${value.length} rules; at most ${CUSTOM_RULE_LIMITS.rules} are allowed`);
  const seen = new Set();
  const out = [];
  value.forEach((raw, i) => {
    const at = (key) => `customRules[${i}]${raw && typeof raw.id === "string" && ID_RE.test(raw.id) ? ` (${raw.id})` : ""}${key ? `.${key}` : ""}`;
    const bad = (key, why) => fail(`${at(key)}: ${why}`);
    if (typeof raw === "string") bad("", `must be a rule object, not a string; custom rules are declarative JSON and never a path to a script`);
    if (!plainObject(raw)) bad("", "must be a rule object");
    checkKeys(raw, RULE_KEYS, (k, why) => bad(k, why));
    const id = text(raw.id, "id", CUSTOM_RULE_LIMITS.id, bad);
    if (!ID_RE.test(id)) bad("id", `"${id}" must be "<namespace>/<kebab-name>" in lowercase, such as "custom/no-margin-left"`);
    const namespace = id.slice(0, id.indexOf("/"));
    if (RESERVED_NAMESPACES.has(namespace)) bad("id", `"${id}" uses the reserved "${namespace}/" namespace of built-in rules; use "custom/" or your organisation's name`);
    if (seen.has(id)) bad("id", `duplicate id "${id}" (each custom rule id must be unique within a config file)`);
    seen.add(id);
    const rule = { id, message: text(raw.message, "message", CUSTOM_RULE_LIMITS.message, bad) };
    if (raw.help !== undefined) {
      const help = text(raw.help, "help", CUSTOM_RULE_LIMITS.help, bad);
      if (!/^https?:\/\/[^\s]+$/.test(help)) bad("help", `must be an http(s) URL`);
      rule.help = help;
    }
    if (!Object.hasOwn(LEVELS, raw.level)) bad("level", `must be one of ${Object.keys(LEVELS).join(", ")}`);
    rule.level = raw.level;
    if (raw.maturity !== undefined) {
      if (!MATURITIES.includes(raw.maturity)) bad("maturity", `must be one of ${MATURITIES.join(", ")}`);
      rule.maturity = raw.maturity;
    }
    for (const k of ["files", "ignores"]) {
      if (raw[k] === undefined) continue;
      const globs = list(raw[k], k, bad, (g, key) => {
        const s = text(g, key, CUSTOM_RULE_LIMITS.glob, bad);
        if (s.includes("\0")) bad(key, "must not contain a NUL character");
        return s;
      });
      rule[k] = globs;
    }
    const kinds = MATCHERS.filter((m) => raw[m] !== undefined);
    if (kinds.length !== 1) bad("", `needs exactly one matcher: ${MATCHERS.map((m) => `"${m}"`).join(", ")}${kinds.length > 1 ? ` (found ${kinds.join(" and ")})` : ""}`);
    const kind = kinds[0];
    const m = raw[kind];
    if (!plainObject(m)) bad(kind, "must be an object");
    if (kind === "declaration") {
      checkKeys(m, DECLARATION_KEYS, (k, why) => bad(`declaration.${k}`, why));
      if (m.property === undefined) bad("declaration.property", "is required");
      const d = { property: list(m.property, "declaration.property", bad, (p, key) => pattern(p, key, PROPERTY_RE, "lowercase CSS property names, `-` and `*`", bad)) };
      for (const k of ["value", "valueNot"]) {
        if (m[k] !== undefined) d[k] = list(m[k], `declaration.${k}`, bad, (v, key) => valuePattern(v, key, bad));
      }
      if (m.requireToken !== undefined) {
        if (m.requireToken !== true && m.requireToken !== false) bad("declaration.requireToken", "must be true or false");
        if (m.requireToken) d.requireToken = true;
      }
      if (m.sources !== undefined) {
        d.sources = list(m.sources, "declaration.sources", bad, (s, key) => {
          if (!SOURCES.includes(s)) bad(key, `must be one of ${SOURCES.join(", ")}`);
          return s;
        });
      }
      rule.declaration = d;
    } else if (kind === "element") {
      checkKeys(m, ELEMENT_KEYS, (k, why) => bad(`element.${k}`, why));
      if (m.name === undefined) bad("element.name", "is required");
      const e = { name: list(m.name, "element.name", bad, (n, key) => pattern(n, key, ELEMENT_RE, "tag or component names (letters, digits, `_`, `.`, `:`, `-`) and `*`", bad)) };
      if (m.attributes !== undefined) {
        if (!Array.isArray(m.attributes) || m.attributes.length === 0) bad("element.attributes", "must be a non-empty array of conditions");
        if (m.attributes.length > CUSTOM_RULE_LIMITS.list) bad("element.attributes", `has more than ${CUSTOM_RULE_LIMITS.list} conditions`);
        e.attributes = m.attributes.map((c, j) => {
          const key = `element.attributes[${j}]`;
          if (!plainObject(c)) bad(key, `must be an object such as { "name": "aria-label", "absent": true }`);
          checkKeys(c, CONDITION_KEYS, (k, why) => bad(`${key}.${k}`, why));
          const cond = { name: attributeName(c.name, `${key}.name`, bad) };
          const tests = CONDITION_TESTS.filter((t) => c[t] !== undefined);
          if (tests.length !== 1) bad(key, `needs exactly one of ${CONDITION_TESTS.join(", ")}`);
          const t = tests[0];
          if (t === "present" || t === "absent") {
            if (c[t] !== true) bad(`${key}.${t}`, "must be true");
            cond[t] = true;
          } else if (t === "equals") {
            cond.equals = text(c.equals, `${key}.equals`, CUSTOM_RULE_LIMITS.value, bad, true);
          } else {
            if (!Array.isArray(c.oneOf) || c.oneOf.length === 0) bad(`${key}.oneOf`, "must be a non-empty array of strings");
            cond.oneOf = list(c.oneOf, `${key}.oneOf`, bad, (v, k2) => text(v, k2, CUSTOM_RULE_LIMITS.value, bad, true));
          }
          return cond;
        });
      }
      if (m.requireAnyAttribute !== undefined) {
        e.requireAnyAttribute = list(m.requireAnyAttribute, "element.requireAnyAttribute", bad, (a, key) => attributeName(a, key, bad));
      }
      if (m.fileKinds !== undefined) {
        e.fileKinds = list(m.fileKinds, "element.fileKinds", bad, (k, key) => {
          if (!CUSTOM_RULE_FILE_KINDS.includes(k)) bad(key, `must be one of ${CUSTOM_RULE_FILE_KINDS.join(", ")}`);
          return k;
        });
      }
      rule.element = e;
    } else {
      checkKeys(m, TOKEN_KEYS, (k, why) => bad(`token.${k}`, why));
      if (m.name === undefined) bad("token.name", "is required");
      const t = { name: list(m.name, "token.name", bad, (n, key) => pattern(n, key, TOKEN_RE, "a CSS custom property (`--name`) or a Sass/Less variable (`$name`, `@name`), with `*`", bad)) };
      if (m.replacement !== undefined) t.replacement = text(m.replacement, "token.replacement", CUSTOM_RULE_LIMITS.name, bad);
      rule.token = t;
    }
    out.push(rule);
  });
  return out;
}

function checkKeys(obj, allowed, bad) {
  for (const k of Object.keys(obj)) {
    if (allowed.includes(k)) continue;
    if (CODE_KEYS.has(k.toLowerCase())) bad(k, `is not supported: custom rules are declarative JSON and cannot load, import or evaluate code (allowed keys: ${allowed.join(", ")})`);
    bad(k, `unknown key (allowed: ${allowed.join(", ")})`);
  }
}

function text(v, key, max, bad, allowEmpty = false) {
  if (typeof v !== "string" || (!allowEmpty && !v.trim())) bad(key, allowEmpty ? "must be a string" : "must be a non-empty string");
  if (v.length > max) bad(key, `is ${v.length} characters long; the limit is ${max}`);
  if (CONTROL_RE.test(v)) bad(key, "must not contain control characters");
  return v;
}

function list(v, key, bad, each) {
  const arr = listOf(v);
  if (arr.length === 0) bad(key, "must not be an empty list");
  if (arr.length > CUSTOM_RULE_LIMITS.list) bad(key, `has ${arr.length} entries; at most ${CUSTOM_RULE_LIMITS.list} are allowed`);
  return arr.map((x, j) => each(x, Array.isArray(v) ? `${key}[${j}]` : key));
}

function starLimit(s, key, bad) {
  if (stars(s) > CUSTOM_RULE_LIMITS.stars) bad(key, `"${s}" has more than ${CUSTOM_RULE_LIMITS.stars} \`*\` wildcards`);
  if (s.includes("**")) bad(key, `"${s}" has \`**\`; one \`*\` already matches any run of characters`);
}

function pattern(v, key, re, what, bad) {
  const s = text(v, key, CUSTOM_RULE_LIMITS.name, bad);
  if (!re.test(s)) bad(key, `"${s}" is not allowed: only ${what} (patterns are literal text with \`*\` wildcards, not regular expressions)`);
  starLimit(s, key, bad);
  return s;
}

function valuePattern(v, key, bad) {
  const s = text(v, key, CUSTOM_RULE_LIMITS.value, bad);
  if (/^\/.+\/[a-z]*$/.test(s)) bad(key, `"${s}" looks like a regular expression; values are literal text with \`*\` wildcards`);
  starLimit(s, key, bad);
  return s;
}

function attributeName(v, key, bad) {
  const s = text(v, key, CUSTOM_RULE_LIMITS.name, bad);
  if (!ATTRIBUTE_RE.test(s)) bad(key, `"${s}" is not an attribute name (letters, digits, \`_\`, \`:\`, \`.\`, \`@\`, \`-\`; no wildcards)`);
  return s;
}

/**
 * Merge `own` (one config file's validated customRules) over `base` (what its parents merged): same id replaces,
 * new ids append. `locked` names (from the parents) protect a parent's rule: locking "customRules" protects all of
 * them, locking a rule id protects that one. Throws `fail(message)` on a protected redefinition.
 */
export function mergeCustomRules(base = [], own = [], locked = [], lockedBy = {}, fail = (msg) => { throw new Error(msg); }) {
  const out = [...base];
  for (const rule of own) {
    const at = out.findIndex((r) => r.id === rule.id);
    if (at < 0) {
      out.push(rule);
      continue;
    }
    if (JSON.stringify(out[at]) === JSON.stringify(rule)) continue;
    const lock = locked.includes(rule.id) ? rule.id : locked.includes("customRules") ? "customRules" : null;
    if (lock) fail(`custom rule "${rule.id}" is locked by ${Object.hasOwn(lockedBy, lock) ? lockedBy[lock] : "config"} and cannot be redefined`);
    out[at] = rule;
  }
  return out;
}

/** Star-only glob (`*` = any run of characters, never across nothing else): greedy leftmost search, no backtracking. */
export function compileStarGlob(pat) {
  const parts = String(pat).split("*");
  if (parts.length === 1) return (s) => s === pat;
  const head = parts[0];
  const tail = parts[parts.length - 1];
  const mid = parts.slice(1, -1).filter(Boolean);
  return (s) => {
    if (s.length < head.length + tail.length || !s.startsWith(head) || !s.endsWith(tail)) return false;
    let pos = head.length;
    const end = s.length - tail.length;
    for (const part of mid) {
      const at = s.indexOf(part, pos);
      if (at < 0 || at + part.length > end) return false;
      pos = at + part.length;
    }
    return true;
  };
}

const anyOf = (patterns, map = (x) => x) => {
  const fns = patterns.map((p) => compileStarGlob(map(p)));
  return (s) => fns.some((fn) => fn(s));
};

// A value refers to a token when it reads a custom property, a Sass/Less variable or a token function anywhere.
const TOKEN_REF_RE = /var\(\s*--|(?:^|[^\w$@.-])[$@][A-Za-z_]|\b(?:theme|token)\(/;
export const valueUsesToken = (value) => TOKEN_REF_RE.test(String(value));

const CSS_VAR_REF_RE = /var\(\s*(--[A-Za-z0-9_-]+)|-\((--[A-Za-z0-9_-]+)\)/g;
const SASS_VAR_REF_RE = /(?:^|[^\w$@.-])([$@][A-Za-z_][A-Za-z0-9_-]*)/g;

/** Token names a text refers to: `var(--x)` and Tailwind v4 `-(--x)` always, `$x` / `@x` when `sassToo`. */
export function tokenRefs(value, sassToo) {
  const s = String(value);
  const out = [];
  for (const m of s.matchAll(CSS_VAR_REF_RE)) out.push(m[1] || m[2]);
  if (sassToo && /[$@]/.test(s)) for (const m of s.matchAll(SASS_VAR_REF_RE)) out.push(m[1]);
  return out;
}

const FILE_KIND_BY_EXT = { ".jsx": "jsx", ".tsx": "jsx", ".js": "jsx", ".ts": "jsx", ".mjs": "jsx", ".cjs": "jsx", ".html": "html", ".htm": "html", ".vue": "vue", ".svelte": "svelte", ".astro": "astro", ".mdx": "mdx" };

function canonicalizePathWithAncestor(p) {
  const abs = resolve(p);
  const realOf = (x) => (realpathSync.native || realpathSync)(x);
  try {
    return realOf(abs);
  } catch {
    const tail = [];
    let cur = abs;
    for (;;) {
      const par = dirname(cur);
      if (!par || par === cur) return abs;
      tail.unshift(basename(cur));
      cur = par;
      try {
        return join(realOf(cur), ...tail);
      } catch {}
    }
  }
}

// The absolute path of the file being scanned, set by the scanners around one file (scanning is synchronous per thread).
let CURRENT_FILE = null;
export function withCustomRuleFile(absPath, fn) {
  const prev = CURRENT_FILE;
  CURRENT_FILE = absPath ? canonicalizePathWithAncestor(absPath) : null;
  try {
    return fn();
  } finally {
    CURRENT_FILE = prev;
  }
}

const stripDialectSuffix = (p) => {
  const f = String(p);
  if (/\.[cm]?[jt]sx?\.vue$/i.test(f)) return f.slice(0, -4);
  if (/\.mdx\.astro$/i.test(f)) return f.slice(0, -6);
  if (/\.less\.scss$/i.test(f)) return f.slice(0, -5);
  if (/\.(?:pcss|postcss)\.css$/i.test(f)) return f.slice(0, -4);
  return f;
};

const declDomains = (sources = SOURCES) => {
  const out = new Set();
  if (sources.includes("stylesheet")) out.add("css");
  if (sources.includes("style-block")) {
    out.add("html");
    out.add("jsx");
  }
  if (sources.includes("js-object")) out.add("jsx");
  return [...out].sort();
};

/** Compile one validated rule into a defineRule() object. `baseDir`: where `files` / `ignores` are relative to. */
export function compileCustomRule(def, { baseDir = null } = {}) {
  const canonBaseDir = baseDir ? canonicalizePathWithAncestor(baseDir) : null;
  const [tier, defaultLevel] = LEVELS[def.level];
  const kind = MATCHERS.find((m) => def[m] !== undefined);
  const includeFiles = def.files ? def.files.map((g) => compileLinearGlob(anchorConfigGlob(g), { dirPrefix: true })) : null;
  const excludeFiles = def.ignores ? def.ignores.map((g) => compileLinearGlob(anchorConfigGlob(g), { dirPrefix: true })) : null;
  const inScope = (displayPath) => {
    if (!includeFiles && !excludeFiles) return true;
    let rel = slashPath(stripDialectSuffix(displayPath));
    if (CURRENT_FILE && canonBaseDir) {
      const r = relative(canonBaseDir, CURRENT_FILE);
      rel = r && r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r) ? stripDialectSuffix(r).split(sep).join("/") : null;
    }
    if (rel === null) return !includeFiles;
    if (includeFiles && !includeFiles.some((fn) => fn(rel))) return false;
    return !(excludeFiles && excludeFiles.some((fn) => fn(rel)));
  };
  const message = def.message;
  const replacement = def.token?.replacement;
  const domains =
    kind === "declaration"
      ? declDomains(def.declaration.sources)
      : kind === "element"
      ? [...new Set((def.element.fileKinds || CUSTOM_RULE_FILE_KINDS).map((k) => (k === "html" ? "html" : "jsx")))].sort()
      : ["css", "html", "jsx", "tokens"];
  const meta = {
    id: def.id,
    tier,
    defaultLevel,
    shortDescription: message,
    help: replacement ? `${message} Use \`${replacement}\` instead.` : message,
    basis: "design-system",
    standards: [],
    rationale: "Project rule declared in dsaf.config.json (customRules).",
    fixable: false,
    maturity: def.maturity || "stable",
    since: "custom",
    domains,
    personaGroup: kind === "element" ? "adoption" : "token-drift",
    source: "custom",
    helpUri: def.help || CUSTOM_RULES_DOCS_URL,
  };
  const short = (v) => (v.length > 80 ? `${v.slice(0, 77)}...` : v);

  if (kind === "declaration") {
    const d = def.declaration;
    const propertyMatch = anyOf(d.property);
    const literalProps = d.property.every((p) => !p.includes("*"));
    const valueMatch = d.value ? anyOf(d.value, (p) => p.toLowerCase()) : null;
    const valueNotMatch = d.valueNot ? anyOf(d.valueNot, (p) => p.toLowerCase()) : null;
    return defineRule({
      meta,
      ...(literalProps ? { properties: [...d.property] } : {}),
      ...(d.sources ? { sources: [...d.sources] } : {}),
      create(ctx) {
        if (ctx.filePath !== "" && !inScope(ctx.filePath)) return {};
        return {
          declaration(decl) {
            if (!propertyMatch(decl.property)) return;
            const value = String(decl.value ?? "").trim();
            const lower = value.toLowerCase();
            if (valueMatch && !valueMatch(lower)) return;
            if (valueNotMatch && valueNotMatch(lower)) return;
            if (d.requireToken && valueUsesToken(value)) return;
            ctx.report({ decl, message: `${message} (\`${decl.property}: ${short(value)}\`)` });
          },
        };
      },
    });
  }

  if (kind === "element") {
    const e = def.element;
    // Native HTML tags are matched in lowercase; a pattern with an uppercase letter names components only (as written).
    const nameFns = e.name.map((p) => ({ native: p === p.toLowerCase() ? compileStarGlob(p) : () => false, component: compileStarGlob(p) }));
    const conditions = (e.attributes || []).map((c) => ({ ...c, name: c.name.toLowerCase() }));
    const requireAny = e.requireAnyAttribute ? e.requireAnyAttribute.map((a) => a.toLowerCase()) : null;
    const kinds = e.fileKinds ? new Set(e.fileKinds) : null;
    return defineRule({
      meta,
      components: true,
      create(ctx) {
        if (ctx.filePath !== "") {
          // Dialect scans (Lit `a.ts.vue`, MDX `Doc.mdx.astro`, Less `a.less.scss`, PostCSS `a.pcss.css`) append a target extension.
          const ext = extname(stripDialectSuffix(ctx.filePath)).toLowerCase();
          if (kinds && !kinds.has(FILE_KIND_BY_EXT[ext])) return {};
          if (!inScope(ctx.filePath)) return {};
        }
        return {
          element(node) {
            const native = node.isNative !== false;
            const name = native ? String(node.tag || "") : String(node.rawTag || node.tag || "");
            if (!name || !nameFns.some((fn) => (native ? fn.native(name) : fn.component(name)))) return;
            const byBase = node.byBase || new Map();
            for (const c of conditions) {
              const found = attrsOf(node, c.name);
              if (c.present) {
                if (found.length === 0) return;
              } else if (c.absent) {
                if (found.length > 0 || node.hasSpread) return; // a spread may pass it
              } else {
                const values = found.map(attrValue).filter((v) => v !== null);
                // absent, or only known at run time: stay silent
                if (!values.some((v) => (c.equals !== undefined ? v === c.equals : c.oneOf.includes(v)))) return;
              }
            }
            if (requireAny && (node.hasSpread || requireAny.some((a) => byBase.has(a)))) return;
            ctx.report({ node, message: `${message} (\`<${name}>\`)` });
          },
        };
      },
    });
  }

  const t = def.token;
  const cssFns = t.name.filter((n) => n.startsWith("--")).map((n) => compileStarGlob(n));
  // `$x` and `@x` are one variable written in Sass or Less spelling (Less is read through its SCSS projection).
  const sassFns = t.name.filter((n) => !n.startsWith("--")).map((n) => compileStarGlob(n.slice(1)));
  const hit = (ref) => (ref.startsWith("--") ? cssFns.some((fn) => fn(ref)) : sassFns.some((fn) => fn(ref.slice(1))));
  const hits = (text, sassToo) => new Set(tokenRefs(text, sassToo).filter(hit));
  const found = (name) => `${message} (\`${name}\`${replacement ? `; use \`${replacement}\`` : ""})`;
  return defineRule({
    meta,
    components: true,
    create(ctx) {
      if (ctx.filePath !== "" && !inScope(ctx.filePath)) return {};
      return {
        declaration(decl) {
          for (const ref of hits(decl.value, sassFns.length > 0)) ctx.report({ decl, message: found(ref) });
        },
        element(node) {
          if (cssFns.length === 0 || !node.byBase) return;
          for (const attr of [...node.byBase.keys()].flatMap((name) => attrsOf(node, name))) {
            const textValue = attr.isDynamic ? String(attr.expr ?? "") : attrValue(attr);
            if (!textValue || !textValue.includes("--")) continue;
            for (const ref of hits(textValue, false)) ctx.report({ offset: attr.offset ?? node.start, message: found(ref) });
          }
        },
      };
    },
  });
}

let ACTIVE = [];
let ACTIVE_KEY = "";
const LISTENERS = [];

/** Called with the active custom rules now and whenever they change (dsaf-hook.mjs keeps its evaluated-rule lists with it). */
export function onCustomRulesChange(fn) {
  LISTENERS.push(fn);
  fn([...ACTIVE]);
  return () => {
    const idx = LISTENERS.indexOf(fn);
    if (idx !== -1) LISTENERS.splice(idx, 1);
  };
}

/** The active custom rules (compiled rule objects), in declaration order. */
export function activeCustomRules() {
  return [...ACTIVE];
}

/**
 * Make the custom rules of `config` (an effective config from loadConfig, or any `{ path, customRules }`) the active
 * ones: registered for the scanners and present in the catalogs. `undefined` leaves the current set alone; `null` or a
 * config without customRules removes them. Validates again, so a config object built in code gets the same checks.
 */
export function syncCustomRules(config) {
  if (config === undefined) return ACTIVE;
  const raw = config && Array.isArray(config.customRules) ? config.customRules : [];
  const baseDir = config && typeof config.path === "string" && config.path ? canonicalizePathWithAncestor(dirname(config.path)) : null;
  // A rule inherited through `extends` from a config in another directory: `customRules.bases` (config.mjs loadConfig)
  // holds that directory relative to config.path's, and the rule's files / ignores are relative to it.
  const bases = baseDir && Array.isArray(raw.bases) && raw.bases.length === raw.length ? raw.bases.map((b) => (typeof b === "string" ? b : "")) : null;
  // Only an ancestor base (config.mjs isAncestorBase) moves a rule's globs; any other resolves from config.path's directory.
  const ruleBaseDir = (i) => (bases && bases[i] !== "" && isAncestorBase(bases[i]) ? canonicalizePathWithAncestor(resolve(baseDir, bases[i])) : baseDir);
  const key = raw.length === 0 ? "" : JSON.stringify([baseDir, raw, bases]);
  if (key === ACTIVE_KEY) return ACTIVE;
  const defs = raw.length === 0 ? [] : validateCustomRules(raw, (msg) => { throw new Error(`${config.path || "config"}: ${msg}`); });
  const compiled = defs.map((d, i) => compileCustomRule(d, { baseDir: ruleBaseDir(i) }));
  for (const r of ACTIVE) unregisterRule(r.meta.id);
  ACTIVE = [];
  ACTIVE_KEY = "";
  try {
    setCustomCatalogRules(compiled);
    for (const r of compiled) {
      registerRule(r);
      ACTIVE.push(r);
    }
  } catch (err) {
    for (const r of ACTIVE) unregisterRule(r.meta.id);
    ACTIVE = [];
    setCustomCatalogRules([]);
    for (const fn of LISTENERS) fn([]);
    throw err;
  }
  ACTIVE_KEY = key;
  for (const fn of LISTENERS) fn([...ACTIVE]);
  return ACTIVE;
}

/** One line per active rule for `dsaf doctor` and `dsaf config`: { id, level, tier, matcher, maturity }. */
export function describeCustomRules(defs = []) {
  return defs.map((d) => ({ id: d.id, level: d.level, tier: LEVELS[d.level][0], matcher: MATCHERS.find((m) => d[m] !== undefined), maturity: d.maturity || "stable" }));
}

const STYLE_SKIP_BLOCK_RE = /^@(?:-[a-z]+-)?(?:keyframes|font-face|property|theme)\b/i;
const MASK_JS_QUOTE_KEYWORDS = new Set([
  "return", "case", "default", "throw", "typeof", "void", "delete",
  "in", "of", "instanceof", "new", "yield", "await", "else", "do",
  "export", "import", "from", "extends", "is", "infer", "as", "satisfies", "keyof",
]);
const MASK_JS_REGEX_KEYWORDS = new Set([
  "return", "case", "default", "throw", "typeof", "void", "delete",
  "in", "of", "instanceof", "new", "yield", "await", "else", "do",
]);
const MASK_CTRL_PAREN_WORDS = new Set(["if", "while", "for", "with"]);
const MASK_JS_VAL_SIGS = new Set([
  "", "=>", "control)", "=", "(", "[", ",", ":", ";", "?", "+", "&", "|", "!", "{", "}", "~", "*", "%", "^", "-", "<", ">",
]);
const MASK_URL_SCHEME_RE =
  /(?:^|[^a-zA-Z0-9_$-])(?:https?|ftp|sftp|ftps|file|ws|wss|mailto|data|blob|chrome(?:-extension)?|moz-extension|edge|safari|about|app|vscode|capacitor|tauri|ionic):$/i;

function isUrlSchemeSlash(src, idx) {
  if (idx <= 0 || src[idx - 1] !== ":") return false;
  return MASK_URL_SCHEME_RE.test(src.slice(Math.max(0, idx - 32), idx));
}

const MASK_VOID_HTML_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

function canStartJsRegex(lastSig, lastWord) {
  return (
    lastSig === "" ||
    lastSig === "=>" ||
    lastSig === "control)" ||
    MASK_JS_VAL_SIGS.has(lastSig) ||
    MASK_JS_REGEX_KEYWORDS.has(lastWord)
  );
}

function canStartJsQuote(src, idx, q, lastSig, lastWord, inBrace, inMarkupText = false) {
  if (inMarkupText) return false;
  if (q === "'" && idx > 0 && /[A-Za-z0-9]/.test(src[idx - 1]) && !MASK_JS_QUOTE_KEYWORDS.has(lastWord)) {
    return false;
  }
  if (inBrace) return true;
  return MASK_JS_VAL_SIGS.has(lastSig) || MASK_JS_QUOTE_KEYWORDS.has(lastWord);
}

function canStartJsTemplate(src, idx, lastSig, lastWord, inBrace, inMarkupText = false) {
  if (inMarkupText) return false;
  if (inBrace) return true;
  if (MASK_JS_VAL_SIGS.has(lastSig) || MASK_JS_QUOTE_KEYWORDS.has(lastWord)) return true;
  return idx > 0 && /[A-Za-z0-9_$)\]]/.test(src[idx - 1]);
}

function skipCustomJsQuotedOrTpl(src, idx, stopEnd) {
  const qt = src[idx];
  let k = idx + 1;
  if (qt !== "`") {
    while (k < stopEnd && src[k] !== qt) {
      if (src[k] === "\\" && k + 1 < stopEnd) k += src[k + 1] === "\r" && src[k + 2] === "\n" ? 3 : 2;
      else k++;
    }
    return Math.min(stopEnd, k + 1);
  }
  const tplDepths = [0];
  while (k < stopEnd && tplDepths.length > 0) {
    const ch = src[k];
    if (tplDepths[tplDepths.length - 1] === 0) {
      if (ch === "\\" && k + 1 < stopEnd) {
        k += src[k + 1] === "\r" && src[k + 2] === "\n" ? 3 : 2;
        continue;
      }
      if (ch === "$" && src[k + 1] === "{") {
        tplDepths[tplDepths.length - 1] = 1;
        k += 2;
        continue;
      }
      if (ch === "`") {
        tplDepths.pop();
        k++;
        continue;
      }
      k++;
    } else {
      if (ch === "/" && src[k + 1] === "*") {
        const ce = src.indexOf("*/", k + 2);
        k = ce === -1 ? stopEnd : ce + 2;
        continue;
      }
      if (ch === "/" && src[k + 1] === "/" && !isUrlSchemeSlash(src, k)) {
        const nl = src.indexOf("\n", k + 2);
        k = nl === -1 ? stopEnd : nl + 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        k = skipCustomJsQuotedOrTpl(src, k, stopEnd);
        continue;
      }
      if (ch === "`") {
        tplDepths.push(0);
        k++;
        continue;
      }
      if (ch === "{") {
        tplDepths[tplDepths.length - 1]++;
        k++;
        continue;
      }
      if (ch === "}") {
        tplDepths[tplDepths.length - 1]--;
        k++;
        continue;
      }
      k++;
    }
  }
  return k;
}

function skipCustomWsAndComments(src, idx, maskSpans = null) {
  const n = src.length;
  let k = idx;
  while (k < n) {
    if (/\s/.test(src[k])) {
      k++;
      continue;
    }
    if (src[k] === "/" && src[k + 1] === "*") {
      const ce = src.indexOf("*/", k + 2);
      if (ce === -1) {
        if (maskSpans) maskSpans.push([k, n]);
        return { next: n, unclosed: true };
      }
      if (maskSpans) maskSpans.push([k, ce + 2]);
      k = ce + 2;
      continue;
    }
    if (src[k] === "/" && src[k + 1] === "/" && !isUrlSchemeSlash(src, k)) {
      const nl = src.indexOf("\n", k + 2);
      const stop = nl === -1 ? n : nl + 1;
      if (maskSpans) maskSpans.push([k, stop]);
      k = stop;
      continue;
    }
    break;
  }
  return { next: k, unclosed: false };
}

function isTsGenericArrowFollowup(src, afterGtIdx, unclosedParenCache = null) {
  const n = src.length;
  const openRes = skipCustomWsAndComments(src, afterGtIdx);
  if (openRes.unclosed) return false;
  const q = openRes.next;
  if (src[q] !== "(") return false;
  if (unclosedParenCache && unclosedParenCache.has(q)) return false;
  let p = q + 1;
  let paren = 1;
  let brace = 0;
  let bracket = 0;
  const openParens = [q];
  while (p < n && paren > 0) {
    const ch = src[p];
    if (ch === "/" && src[p + 1] === "*") {
      const ce = src.indexOf("*/", p + 2);
      if (ce === -1) {
        if (unclosedParenCache) for (const op of openParens) unclosedParenCache.add(op);
        return false;
      }
      p = ce + 2;
      continue;
    }
    if (ch === "/" && src[p + 1] === "/" && !isUrlSchemeSlash(src, p)) {
      const nl = src.indexOf("\n", p + 2);
      if (nl === -1) {
        if (unclosedParenCache) for (const op of openParens) unclosedParenCache.add(op);
        return false;
      }
      p = nl + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      p = skipCustomJsQuotedOrTpl(src, p, n);
      continue;
    }
    if (ch === "(") {
      paren++;
      openParens.push(p);
    } else if (ch === ")") {
      paren--;
      if (openParens.length > 0) openParens.pop();
    } else if (ch === "{") brace++;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    p++;
  }
  if (paren !== 0) {
    if (unclosedParenCache) for (const op of openParens) unclosedParenCache.add(op);
    return false;
  }
  const afterParen = skipCustomWsAndComments(src, p);
  if (afterParen.unclosed) return false;
  p = afterParen.next;
  if (src.startsWith("=>", p)) return true;
  if (src[p] !== ":") return false;
  p++;
  let angle = 0;
  brace = 0;
  bracket = 0;
  paren = 0;
  while (p < n) {
    const ch = src[p];
    if (ch === "/" && src[p + 1] === "*") {
      const ce = src.indexOf("*/", p + 2);
      if (ce === -1) return false;
      p = ce + 2;
      continue;
    }
    if (ch === "/" && src[p + 1] === "/" && !isUrlSchemeSlash(src, p)) {
      const nl = src.indexOf("\n", p + 2);
      if (nl === -1) return false;
      p = nl + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      p = skipCustomJsQuotedOrTpl(src, p, n);
      continue;
    }
    if (ch === "=" && src[p + 1] === ">") {
      if (paren === 0 && brace === 0 && bracket === 0 && angle === 0) return true;
      p += 2;
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "{") brace++;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "<") angle++;
    else if (ch === ">") angle = Math.max(0, angle - 1);
    else if (ch === ";" && paren === 0 && brace === 0 && bracket === 0 && angle === 0) return false;
    p++;
  }
  return false;
}

function tryFindTsGenericArrowGt(src, ltIdx, nameEnd, tsGenCache = null, unclosedParenCache = null) {
  if (tsGenCache && tsGenCache.has(ltIdx)) return tsGenCache.get(ltIdx);
  const rawTag = src.slice(ltIdx + 1, nameEnd);
  const isModStart = (rawTag === "const" || rawTag === "in" || rawTag === "out") && nameEnd < src.length && /\s/.test(src[nameEnd]);
  if (!/^[A-Z]/.test(rawTag) && !isModStart) return null;
  const n = src.length;
  let p = nameEnd;
  let angle = 1;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let state = isModStart ? "expectParam" : "afterParamName";
  const angleOpens = [ltIdx];
  const maskSpans = [];
  const cacheOpenFails = () => {
    if (tsGenCache) for (const openLt of angleOpens) tsGenCache.set(openLt, null);
    return null;
  };

  while (p < n) {
    const ch = src[p];
    if (/\s/.test(ch)) {
      p++;
      continue;
    }
    if (ch === "/" && src[p + 1] === "*") {
      const ce = src.indexOf("*/", p + 2);
      if (ce === -1) return cacheOpenFails();
      maskSpans.push([p, ce + 2]);
      p = ce + 2;
      continue;
    }
    if (ch === "/" && src[p + 1] === "/" && !isUrlSchemeSlash(src, p)) {
      const nl = src.indexOf("\n", p + 2);
      const stop = nl === -1 ? n : nl + 1;
      maskSpans.push([p, stop]);
      p = stop;
      if (nl === -1) return cacheOpenFails();
      continue;
    }
    const atTop = angle === 1 && paren === 0 && brace === 0 && bracket === 0;
    if (ch === '"' || ch === "'" || ch === "`") {
      if (atTop && state !== "inTypeExpr") return null;
      const qEnd = skipCustomJsQuotedOrTpl(src, p, n);
      maskSpans.push([p, qEnd]);
      p = qEnd;
      continue;
    }
    if (ch === "=" && src[p + 1] === ">") {
      if (atTop && state !== "inTypeExpr") return null;
      p += 2;
      continue;
    }
    if (ch === "(") {
      if (atTop && state !== "inTypeExpr") return null;
      paren++;
      p++;
      continue;
    }
    if (ch === ")") {
      if (paren === 0) return null;
      paren--;
      p++;
      continue;
    }
    if (ch === "{") {
      if (atTop && state !== "inTypeExpr") return null;
      brace++;
      p++;
      continue;
    }
    if (ch === "}") {
      if (brace === 0) return null;
      brace--;
      p++;
      continue;
    }
    if (ch === "[") {
      if (atTop && state !== "inTypeExpr") return null;
      bracket++;
      p++;
      continue;
    }
    if (ch === "]") {
      if (bracket === 0) return null;
      bracket--;
      p++;
      continue;
    }
    if (ch === "<") {
      if (atTop && state !== "inTypeExpr") return null;
      if (paren === 0 && brace === 0 && bracket === 0) {
        angle++;
        angleOpens.push(p);
      }
      p++;
      continue;
    }
    if (ch === ">") {
      if (paren === 0 && brace === 0 && bracket === 0) {
        angle--;
        if (angleOpens.length > 0) angleOpens.pop();
        if (angle === 0) {
          if (isTsGenericArrowFollowup(src, p + 1, unclosedParenCache)) {
            return { gtIdx: p, maskSpans };
          }
          if (tsGenCache) tsGenCache.set(ltIdx, null);
          return null;
        }
      }
      p++;
      continue;
    }
    if (atTop) {
      if (ch === ",") {
        state = "expectParam";
        p++;
        continue;
      }
      if (ch === "=") {
        if (src[p + 1] === "=" || state === "expectParam") return null;
        state = "inTypeExpr";
        p++;
        continue;
      }
      if (ch === ";" || ch === "+" || ch === "*" || ch === "%" || ch === "!") {
        return ch === ";" ? cacheOpenFails() : null;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let wEnd = p + 1;
        while (wEnd < n && /[A-Za-z0-9_$]/.test(src[wEnd])) wEnd++;
        const word = src.slice(p, wEnd);
        if (state === "expectParam") {
          if (word !== "const" && word !== "in" && word !== "out") state = "afterParamName";
        } else if (state === "afterParamName") {
          if (word === "extends") state = "inTypeExpr";
          else return null;
        }
        p = wEnd;
        continue;
      }
      if (state !== "inTypeExpr") return null;
    }
    p++;
  }
  return cacheOpenFails();
}

function scanJsStringEnd(src, startIdx) {
  const n = src.length;
  const q = src[startIdx];
  let p = startIdx + 1;
  while (p < n) {
    const ch = src[p];
    if (ch === "\\" && p + 1 < n) {
      p += src[p + 1] === "\r" && src[p + 2] === "\n" ? 3 : 2;
      continue;
    }
    if (ch === q) return p + 1;
    if (ch === "\n") return p;
    p++;
  }
  return n;
}

function scanJsRegexEnd(src, startIdx) {
  const n = src.length;
  let j = startIdx + 1;
  let inClass = false;
  while (j < n && src[j] !== "\n") {
    const ch = src[j];
    if (ch === "\\" && j + 1 < n && src[j + 1] !== "\n") {
      j += 2;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]" && inClass) inClass = false;
    else if (!inClass && ch === "<" && src[j + 1] === "/" && /^<\/(?:[A-Za-z][A-Za-z0-9_.:-]*\s*>|>)/.test(src.slice(j, j + 48))) {
      return { end: -1, failUntil: -1 };
    } else if (ch === "/" && !inClass) {
      if (src[j + 1] === "*" || src[j + 1] === "/") return { end: -1, failUntil: -1 };
      j++;
      const seen = new Set();
      while (j < n && /[A-Za-z0-9_$]/.test(src[j])) {
        if (!/[dgimsuvy]/.test(src[j]) || seen.has(src[j])) return { end: -1, failUntil: -1 };
        seen.add(src[j]);
        j++;
      }
      if (j < n && (/["'`>]/.test(src[j]) || src.startsWith("/>", j))) return { end: -1, failUntil: -1 };
      return { end: j, failUntil: -1 };
    }
    j++;
  }
  return { end: -1, failUntil: j };
}

function scanAttrBraceExpr(src, openIdx, braceCloseCache, tsGenCache = null, unclosedParenCache = null) {
  if (braceCloseCache.has(openIdx)) return braceCloseCache.get(openIdx);
  const n = src.length;
  let braceDepth = 1;
  let inTpl = false;
  const tplReturnDepths = [];
  const openStack = [openIdx];
  const jsxStack = [];
  const openTagStack = [];
  let openTag = null;
  let lastSig = "{";
  let lastWord = "";
  const parenStack = [];
  let noRegexBefore = -1;
  let p = openIdx + 1;

  const failEof = () => {
    for (const o of openStack) if (o >= 0) braceCloseCache.set(o, -1);
    return -1;
  };
  const abortOpenTag = () => {
    p = openTag.nameEnd;
    lastSig = "<";
    lastWord = "";
    openTag = null;
  };
  const closeOpenTagAt = (gtIdx) => {
    const ot = openTag;
    openTag = null;
    const selfClosing = src.slice(ot.nameEnd, gtIdx).trimEnd().endsWith("/");
    const isVoid = /^[a-z]/.test(ot.rawTag) && MASK_VOID_HTML_TAGS.has(ot.tagLow);
    const isTsGen =
      ot.sawBareExtends ||
      (!selfClosing && !ot.hasAttrOrSpread && /^[A-Z]/.test(ot.rawTag) && isTsGenericArrowFollowup(src, gtIdx + 1, unclosedParenCache));
    if (isTsGen) {
      p = ot.nameEnd;
      lastSig = "<";
      lastWord = "";
      return;
    }
    if (!selfClosing && !isVoid) jsxStack.push({ tag: ot.tagLow, braceDepth });
    lastSig = "tag>";
    lastWord = "";
    p = gtIdx + 1;
  };
  const startOpenTagAt = (ltIdx, tagM, allowNewline = false) => {
    openTag = {
      nameEnd: ltIdx + tagM[0].length,
      tagLow: tagM[1].toLowerCase(),
      rawTag: tagM[1],
      allowNewline,
      awaitingAttrVal: false,
      inUnquotedAttrVal: false,
      lastNonWs: "",
      hasAttrOrSpread: false,
      sawBareExtends: false,
    };
    p = ltIdx + tagM[0].length;
  };

  while (p < n) {
    const ch = src[p];
    if (inTpl) {
      if (ch === "\\" && p + 1 < n) {
        p += src[p + 1] === "\r" && src[p + 2] === "\n" ? 3 : 2;
        continue;
      }
      if (ch === "$" && src[p + 1] === "{") {
        tplReturnDepths.push(braceDepth);
        openStack.push(-1);
        braceDepth++;
        inTpl = false;
        lastSig = "{";
        lastWord = "";
        p += 2;
        continue;
      }
      if (ch === "`") {
        inTpl = false;
        lastSig = "`";
        lastWord = "";
      }
      p++;
      continue;
    }
    if (openTag) {
      if (!openTag.inUnquotedAttrVal && !openTag.awaitingAttrVal) {
        if (ch === "/" && src[p + 1] === "*") {
          const ce = src.indexOf("*/", p + 2);
          if (ce === -1) return failEof();
          p = ce + 2;
          continue;
        }
        if (ch === "/" && src[p + 1] === "/" && !isUrlSchemeSlash(src, p)) {
          const nl = src.indexOf("\n", p + 2);
          if (nl === -1) return failEof();
          p = nl + 1;
          continue;
        }
      }
      if (ch === '"' || ch === "'") {
        openTag.awaitingAttrVal = false;
        openTag.inUnquotedAttrVal = false;
        const closeIdx = src.indexOf(ch, p + 1);
        if (closeIdx === -1) return failEof();
        openTag.lastNonWs = ch;
        p = closeIdx + 1;
        continue;
      }
      if (ch === "{") {
        openTag.awaitingAttrVal = false;
        openTag.inUnquotedAttrVal = false;
        openTag.hasAttrOrSpread = true;
        if (braceCloseCache.has(p)) {
          const cachedEnd = braceCloseCache.get(p);
          if (cachedEnd === -1) return failEof();
          openTag.lastNonWs = "}";
          p = cachedEnd;
          continue;
        }
        openTagStack.push({ openTag, returnBraceDepth: braceDepth });
        openTag = null;
        openStack.push(p);
        braceDepth++;
        lastSig = "{";
        lastWord = "";
        p++;
        continue;
      }
      if (ch === ">") {
        closeOpenTagAt(p);
        continue;
      }
      if (openTag.inUnquotedAttrVal) {
        if (/\s/.test(ch)) {
          openTag.inUnquotedAttrVal = false;
          p++;
          continue;
        }
        if (ch === "<" || ch === "`" || ch === "}") {
          abortOpenTag();
          continue;
        }
        openTag.lastNonWs = ch;
        p++;
        continue;
      }
      if (openTag.awaitingAttrVal) {
        if (/\s/.test(ch)) {
          p++;
          continue;
        }
        if (ch === "<" || ch === ";" || ch === "`" || ch === "}") {
          abortOpenTag();
          continue;
        }
        openTag.awaitingAttrVal = false;
        openTag.inUnquotedAttrVal = true;
        openTag.lastNonWs = ch;
        p++;
        continue;
      }
      if (
        ch === "<" ||
        ch === ";" ||
        ch === "`" ||
        ch === "(" ||
        ch === ")" ||
        ch === "," ||
        ch === "&" ||
        ch === "?" ||
        ch === "}" ||
        ch === "+" ||
        ch === "*" ||
        ch === "%" ||
        ch === "!" ||
        ((ch === "\n" || ch === "\r") && !openTag.allowNewline) ||
        (ch === "=" && src[p + 1] === ">")
      ) {
        abortOpenTag();
        continue;
      }
      if (ch === "=" && /[A-Za-z0-9_:-]/.test(openTag.lastNonWs) && src[p + 1] !== "=") {
        openTag.awaitingAttrVal = true;
        openTag.hasAttrOrSpread = true;
      }
      if (
        ch === "e" &&
        (p === openTag.nameEnd || /\s/.test(src[p - 1])) &&
        src.startsWith("extends", p) &&
        (p + 7 >= n || /[\s<{]/.test(src[p + 7]))
      ) {
        openTag.sawBareExtends = true;
      }
      if (!/\s/.test(ch)) openTag.lastNonWs = ch;
      p++;
      continue;
    }

    const inJsxText = jsxStack.length > 0 && jsxStack[jsxStack.length - 1].braceDepth === braceDepth;
    if (inJsxText) {
      if (ch === "<" && src.startsWith("<!--", p)) {
        const ce = src.indexOf("-->", p + 4);
        if (ce === -1) return failEof();
        p = ce + 3;
        continue;
      }
      if (ch === "{") {
        if (braceCloseCache.has(p)) {
          const cachedEnd = braceCloseCache.get(p);
          if (cachedEnd === -1) return failEof();
          p = cachedEnd;
          continue;
        }
        openStack.push(p);
        braceDepth++;
        lastSig = "{";
        lastWord = "";
        p++;
        continue;
      }
      if (ch === "}") {
        while (jsxStack.length > 0 && jsxStack[jsxStack.length - 1].braceDepth === braceDepth) {
          jsxStack.pop();
        }
      } else if (ch === "<" && src[p + 1] === "/") {
        if (src.startsWith("</>", p)) {
          for (let k = jsxStack.length - 1; k >= 0 && jsxStack[k].braceDepth === braceDepth; k--) {
            if (jsxStack[k].tag === "") {
              jsxStack.length = k;
              break;
            }
          }
          p += 3;
          lastSig = "tag>";
          lastWord = "";
          continue;
        }
        const closeM = /^<\/([A-Za-z][A-Za-z0-9:._-]*)\s*>/.exec(src.slice(p, p + 128));
        if (closeM) {
          const closeLow = closeM[1].toLowerCase();
          for (let k = jsxStack.length - 1; k >= 0 && jsxStack[k].braceDepth === braceDepth; k--) {
            if (jsxStack[k].tag === closeLow) {
              jsxStack.length = k;
              break;
            }
          }
          p += closeM[0].length;
          lastSig = "tag>";
          lastWord = "";
          continue;
        }
        p++;
        continue;
      } else if (ch === "<") {
        if (src.startsWith("<>", p)) {
          jsxStack.push({ tag: "", braceDepth });
          p += 2;
          lastSig = "tag>";
          lastWord = "";
          continue;
        }
        const tagM = /^<(script|style|[A-Za-z][A-Za-z0-9:._-]*)(?=[\s>/])/i.exec(src.slice(p, p + 128));
        if (tagM) {
          startOpenTagAt(p, tagM, true);
          continue;
        }
        p++;
        continue;
      } else {
        p++;
        continue;
      }
    }

    if (/\s/.test(ch)) {
      p++;
      continue;
    }
    if (ch === "/" && src[p + 1] === "*") {
      const ce = src.indexOf("*/", p + 2);
      if (ce === -1) return failEof();
      p = ce + 2;
      continue;
    }
    if (ch === "/" && src[p + 1] === "/" && !isUrlSchemeSlash(src, p)) {
      const nl = src.indexOf("\n", p + 2);
      if (nl === -1) return failEof();
      p = nl + 1;
      continue;
    }
    if (ch === "/") {
      if (p >= noRegexBefore && canStartJsRegex(lastSig, lastWord)) {
        const r = scanJsRegexEnd(src, p);
        if (r.end !== -1) {
          lastSig = "/";
          lastWord = "";
          p = r.end;
          continue;
        }
        if (r.failUntil !== -1) noRegexBefore = r.failUntil;
      }
      lastSig = "/";
      lastWord = "";
      p++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (ch === "'" && p > 0 && /[A-Za-z0-9]/.test(src[p - 1]) && !MASK_JS_QUOTE_KEYWORDS.has(lastWord)) {
        lastSig = ch;
        lastWord = "";
        p++;
        continue;
      }
      p = scanJsStringEnd(src, p);
      lastSig = ch;
      lastWord = "";
      continue;
    }
    if (ch === "`") {
      inTpl = true;
      lastSig = "`";
      lastWord = "";
      p++;
      continue;
    }
    if (ch === "<" && (p === openIdx + 1 || !/[A-Za-z0-9_$]/.test(src[p - 1])) && canStartJsRegex(lastSig, lastWord)) {
      if (src.startsWith("<>", p)) {
        jsxStack.push({ tag: "", braceDepth });
        p += 2;
        lastSig = "tag>";
        lastWord = "";
        continue;
      }
      const tagM = /^<(script|style|[A-Za-z][A-Za-z0-9:._-]*)(?=[\s>,=/*(])/i.exec(src.slice(p, p + 128));
      if (tagM) {
        const tsGen = tryFindTsGenericArrowGt(src, p, p + tagM[0].length, tsGenCache, unclosedParenCache);
        if (tsGen) {
          lastSig = ">";
          lastWord = "";
          p = tsGen.gtIdx + 1;
          continue;
        }
        if (/^[\s>/]$/.test(src[p + tagM[0].length] || "")) {
          startOpenTagAt(p, tagM, false);
          continue;
        }
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let wEnd = p + 1;
      while (wEnd < n && /[A-Za-z0-9_$]/.test(src[wEnd])) wEnd++;
      lastWord = src.slice(p, wEnd);
      lastSig = "id";
      p = wEnd;
      continue;
    }
    if (ch === "(") {
      parenStack.push(MASK_CTRL_PAREN_WORDS.has(lastWord));
      lastSig = "(";
      lastWord = "";
      p++;
      continue;
    }
    if (ch === ")") {
      const isCtrl = parenStack.length > 0 ? parenStack.pop() : false;
      lastSig = isCtrl ? "control)" : ")";
      lastWord = "";
      p++;
      continue;
    }
    if (ch === "{") {
      if (braceCloseCache.has(p)) {
        const cachedEnd = braceCloseCache.get(p);
        if (cachedEnd === -1) return failEof();
        lastSig = "}";
        lastWord = "";
        p = cachedEnd;
        continue;
      }
      braceDepth++;
      openStack.push(p);
      lastSig = "{";
      lastWord = "";
      p++;
      continue;
    }
    if (ch === "}") {
      braceDepth--;
      const poppedOpen = openStack.length > 0 ? openStack.pop() : -1;
      if (poppedOpen >= 0) braceCloseCache.set(poppedOpen, p + 1);
      if (tplReturnDepths.length > 0 && braceDepth === tplReturnDepths[tplReturnDepths.length - 1]) {
        tplReturnDepths.pop();
        inTpl = true;
        lastSig = "}";
        lastWord = "";
        p++;
        continue;
      }
      if (openTagStack.length > 0 && braceDepth === openTagStack[openTagStack.length - 1].returnBraceDepth) {
        openTag = openTagStack.pop().openTag;
        openTag.lastNonWs = "}";
        p++;
        continue;
      }
      if (braceDepth === 0) return p + 1;
      lastSig = "}";
      lastWord = "";
      p++;
      continue;
    }
    lastWord = "";
    if (ch === ">" && p > openIdx && src[p - 1] === "=") lastSig = "=>";
    else if ((ch === "+" || ch === "-") && p > openIdx && src[p - 1] === ch) lastSig = ch + ch;
    else lastSig = ch;
    p++;
  }
  return failEof();
}

function scanOpenTagForMask(src, startIdx, nameLen, braceCloseCache, options = {}) {
  const n = src.length;
  let p = startIdx + nameLen;
  const quoteSpans = [];
  const braceSpans = [];
  let awaitingAttrVal = false;
  let inUnquotedAttrVal = false;
  let hasAttrOrSpread = false;
  let sawBareExtends = false;
  let lastNonWs = "";
  const rawTag = src.slice(startIdx + 1, startIdx + nameLen);
  const tagLow = rawTag.toLowerCase();
  const allowNewline = Boolean(options.allowNewline) || tagLow === "style" || tagLow === "script";
  const tsGenCache = options.tsGenCache || null;
  const unclosedParenCache = options.unclosedParenCache || null;
  const finish = () => {
    const selfClosing = src.slice(startIdx + nameLen, p).trimEnd().endsWith("/");
    if (
      sawBareExtends ||
      (!selfClosing && !hasAttrOrSpread && /^[A-Z]/.test(rawTag) && isTsGenericArrowFollowup(src, p + 1, unclosedParenCache))
    ) {
      return { openEnd: -1, eof: false, aborted: true, quoteSpans, braceSpans };
    }
    return { openEnd: p, eof: false, aborted: false, quoteSpans, braceSpans };
  };
  while (p < n) {
    const ch = src[p];
    if (!inUnquotedAttrVal && !awaitingAttrVal) {
      if (ch === "/" && src[p + 1] === "*") {
        const ce = src.indexOf("*/", p + 2);
        if (ce === -1) return { openEnd: -1, eof: true, aborted: false, quoteSpans, braceSpans };
        p = ce + 2;
        continue;
      }
      if (ch === "/" && src[p + 1] === "/" && !isUrlSchemeSlash(src, p)) {
        const nl = src.indexOf("\n", p + 2);
        if (nl === -1) return { openEnd: -1, eof: true, aborted: false, quoteSpans, braceSpans };
        p = nl + 1;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      awaitingAttrVal = false;
      inUnquotedAttrVal = false;
      const qStart = p;
      const closeIdx = src.indexOf(ch, p + 1);
      if (closeIdx === -1) return { openEnd: -1, eof: true, aborted: false, quoteSpans, braceSpans };
      quoteSpans.push([qStart, closeIdx + 1]);
      lastNonWs = ch;
      p = closeIdx + 1;
      continue;
    }
    if (ch === "{") {
      awaitingAttrVal = false;
      inUnquotedAttrVal = false;
      hasAttrOrSpread = true;
      const braceEnd = scanAttrBraceExpr(src, p, braceCloseCache, tsGenCache, unclosedParenCache);
      if (braceEnd === -1) return { openEnd: -1, eof: true, aborted: false, quoteSpans, braceSpans };
      braceSpans.push([p, braceEnd]);
      lastNonWs = "}";
      p = braceEnd;
      continue;
    }
    if (ch === ">") return finish();
    if (inUnquotedAttrVal) {
      if (/\s/.test(ch)) {
        inUnquotedAttrVal = false;
        p++;
        continue;
      }
      if (ch === "<" || ch === "`" || ch === "}") return { openEnd: -1, eof: false, aborted: true, quoteSpans, braceSpans };
      lastNonWs = ch;
      p++;
      continue;
    }
    if (awaitingAttrVal) {
      if (/\s/.test(ch)) {
        p++;
        continue;
      }
      if (ch === "<" || ch === ";" || ch === "`" || ch === "}") return { openEnd: -1, eof: false, aborted: true, quoteSpans, braceSpans };
      awaitingAttrVal = false;
      inUnquotedAttrVal = true;
      lastNonWs = ch;
      p++;
      continue;
    }
    if (
      ch === "<" ||
      ch === ";" ||
      ch === "`" ||
      ch === "(" ||
      ch === ")" ||
      ch === "," ||
      ch === "&" ||
      ch === "?" ||
      ch === "}" ||
      ch === "+" ||
      ch === "*" ||
      ch === "%" ||
      ch === "!" ||
      ((ch === "\n" || ch === "\r") && !allowNewline) ||
      (ch === "=" && src[p + 1] === ">")
    ) {
      return { openEnd: -1, eof: false, aborted: true, quoteSpans, braceSpans };
    }
    if (ch === "=" && /[A-Za-z0-9_:-]/.test(lastNonWs) && src[p + 1] !== "=") {
      awaitingAttrVal = true;
      hasAttrOrSpread = true;
    }
    if (
      ch === "e" &&
      (p === startIdx + nameLen || /\s/.test(src[p - 1])) &&
      src.startsWith("extends", p) &&
      (p + 7 >= n || /[\s<{]/.test(src[p + 7]))
    ) {
      sawBareExtends = true;
    }
    if (!/\s/.test(ch)) lastNonWs = ch;
    p++;
  }
  return { openEnd: -1, eof: true, aborted: false, quoteSpans, braceSpans };
}

function maskStyleBlockNonTargets(src) {
  const chars = src.split("");
  const n = src.length;
  const maskSpan = (a, b) => {
    for (let k = a; k < b && k < n; k++) if (chars[k] !== "\n") chars[k] = " ";
  };
  let i = 0;
  let braceDepth = 0;
  let inTpl = false;
  let inProseBacktick = false;
  let tplStart = -1;
  const ctxStack = []; // { kind: "brace", tplReturn: boolean } | { kind: "jsx", tag: string }
  let lastSig = "";
  let lastWord = "";
  const parenStack = [];
  let noRegexBefore = -1;
  const braceCloseCache = new Map();
  const tsGenCache = new Map();
  const unclosedParenCache = new Set();
  const scriptCloseRe = /<\/script\s*>/gi;
  const styleCloseRe = /<\/style\s*>/gi;

  const popJsxToNearestBrace = () => {
    while (ctxStack.length > 0 && ctxStack[ctxStack.length - 1].kind === "jsx") {
      ctxStack.pop();
    }
  };
  const popJsxTag = (tagLow) => {
    for (let k = ctxStack.length - 1; k >= 0; k--) {
      if (ctxStack[k].kind === "brace") return false;
      if (ctxStack[k].tag === tagLow) {
        ctxStack.length = k;
        return true;
      }
    }
    return false;
  };
  const handleHtmlComment = () => {
    const endStd = src.indexOf("-->", i + 4);
    const endBang = src.indexOf("--!>", i + 4);
    const empty = /^<!---?>/.exec(src.slice(i, i + 6)); // `<!-->` and `<!--->` are whole comments
    const closeEnd = empty
      ? i + empty[0].length
      : endStd !== -1 && endBang !== -1
        ? Math.min(endStd + 3, endBang + 4)
        : endStd !== -1
        ? endStd + 3
        : endBang !== -1
        ? endBang + 4
        : n;
    maskSpan(i, closeEnd);
    i = closeEnd;
  };
  const handleOpenTagOrFragment = (inMarkup = false) => {
    if (src.startsWith("<>", i)) {
      inProseBacktick = false;
      ctxStack.push({ kind: "jsx", tag: "" });
      i += 2;
      lastSig = "tag>";
      lastWord = "";
      return true;
    }
    const tagM = /^<(script|style|[A-Za-z][A-Za-z0-9:._-]*)(?=[\s>,=/*(])/i.exec(src.slice(i, i + 128));
    if (!tagM) return false;
    if (!inMarkup) {
      const tsGen = tryFindTsGenericArrowGt(src, i, i + tagM[0].length, tsGenCache, unclosedParenCache);
      if (tsGen) {
        for (const [ms, me] of tsGen.maskSpans) maskSpan(ms, me);
        i = tsGen.gtIdx + 1;
        lastSig = ">";
        lastWord = "";
        return true;
      }
    }
    if (!/^[\s>/]$/.test(src[i + tagM[0].length] || "")) return false;
    inProseBacktick = false;
    const rawTag = tagM[1];
    const tagLow = rawTag.toLowerCase();
    const res = scanOpenTagForMask(src, i, tagM[0].length, braceCloseCache, {
      allowNewline: inMarkup,
      tsGenCache,
      unclosedParenCache,
    });
    if (res.eof) {
      for (const [qs, qe] of res.quoteSpans) maskSpan(qs + 1, qe - 1);
      for (const [bs, be] of res.braceSpans) maskSpan(bs + 1, be - 1);
      i = n;
      return "eof";
    }
    if (res.aborted) {
      i += tagM[0].length;
      lastSig = "<";
      lastWord = "";
      return true;
    }
    for (const [qs, qe] of res.quoteSpans) maskSpan(qs + 1, qe - 1);
    for (const [bs, be] of res.braceSpans) maskSpan(bs + 1, be - 1);
    lastSig = "tag>";
    lastWord = "";
    const selfClosing = src.slice(i + tagM[0].length, res.openEnd).trimEnd().endsWith("/");
    if (tagLow === "script" && !selfClosing) {
      scriptCloseRe.lastIndex = res.openEnd + 1;
      const cm = scriptCloseRe.exec(src);
      const bodyEnd = cm ? cm.index : n;
      maskSpan(res.openEnd + 1, bodyEnd);
      i = cm ? cm.index + cm[0].length : n;
      return true;
    }
    if (tagLow === "style" && !selfClosing) {
      styleCloseRe.lastIndex = res.openEnd + 1;
      const cm = styleCloseRe.exec(src);
      i = cm ? cm.index + cm[0].length : n;
      return true;
    }
    const isVoidHtml = /^[a-z]/.test(rawTag) && MASK_VOID_HTML_TAGS.has(tagLow);
    if (!selfClosing && !isVoidHtml) {
      ctxStack.push({ kind: "jsx", tag: tagLow });
    }
    i = res.openEnd + 1;
    return true;
  };

  while (i < n) {
    const ch = src[i];
    if (inTpl) {
      if (ch === "\\" && i + 1 < n) {
        i += src[i + 1] === "\r" && src[i + 2] === "\n" ? 3 : 2;
        continue;
      }
      if (ch === "$" && src[i + 1] === "{") {
        maskSpan(tplStart, i);
        ctxStack.push({ kind: "brace", tplReturn: true });
        braceDepth++;
        inTpl = false;
        lastSig = "{";
        lastWord = "";
        i += 2;
        continue;
      }
      if (ch === "`") {
        maskSpan(tplStart, i + 1);
        inTpl = false;
        lastSig = "`";
        lastWord = "";
      }
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      if (ch === "\n") inProseBacktick = false;
      i++;
      continue;
    }
    if (ch === "<" && src.startsWith("<!--", i)) {
      handleHtmlComment();
      continue;
    }

    const inMarkupText = ctxStack.length > 0 && ctxStack[ctxStack.length - 1].kind === "jsx";
    if (inMarkupText) {
      if (ch === "{") {
        inProseBacktick = false;
        const svelteCloseM = src[i + 1] === "/" ? /^\{\/[A-Za-z][A-Za-z0-9_-]*\s*\}/.exec(src.slice(i, i + 128)) : null;
        if (svelteCloseM) {
          lastSig = "tag>";
          lastWord = "";
          i += svelteCloseM[0].length;
          continue;
        }
        ctxStack.push({ kind: "brace", tplReturn: false });
        braceDepth++;
        if (src[i + 1] === "#" || src[i + 1] === ":") {
          lastSig = "";
          lastWord = "";
          i += 2;
          continue;
        }
        lastSig = "{";
        lastWord = "";
        i++;
        continue;
      }
      if (ch === "}") {
        if (braceDepth > 0) {
          popJsxToNearestBrace();
          const popped = ctxStack.pop();
          braceDepth--;
          if (popped?.tplReturn) {
            inTpl = true;
            tplStart = i + 1;
            i++;
            continue;
          }
          lastSig = "}";
          lastWord = "";
        }
        i++;
        continue;
      }
      if (ch === "<" && src[i + 1] === "/") {
        if (src.startsWith("</>", i)) {
          if (popJsxTag("")) {
            inProseBacktick = false;
            lastSig = "tag>";
            lastWord = "";
            i += 3;
            continue;
          }
        } else {
          const closeM = /^<\/([A-Za-z][A-Za-z0-9:._-]*)\s*>/.exec(src.slice(i, i + 128));
          if (closeM && popJsxTag(closeM[1].toLowerCase())) {
            inProseBacktick = false;
            lastSig = "tag>";
            lastWord = "";
            i += closeM[0].length;
            continue;
          }
        }
        i++;
        continue;
      }
      if (ch === "<") {
        const tagRes = handleOpenTagOrFragment(true);
        if (tagRes === "eof") break;
        if (tagRes) continue;
      }
      i++;
      continue;
    }

    if (ch === "/" && src[i + 1] === "*") {
      const ce = src.indexOf("*/", i + 2);
      const closeEnd = ce === -1 ? n : ce + 2;
      maskSpan(i, closeEnd);
      i = closeEnd;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/" && !isUrlSchemeSlash(src, i)) {
      const nl = src.indexOf("\n", i + 2);
      const closeEnd = nl === -1 ? n : nl + 1;
      maskSpan(i, closeEnd);
      i = closeEnd;
      continue;
    }
    if (ch === "/") {
      if (i >= noRegexBefore && canStartJsRegex(lastSig, lastWord)) {
        const r = scanJsRegexEnd(src, i);
        if (r.end !== -1) {
          maskSpan(i, r.end);
          lastSig = "/";
          lastWord = "";
          i = r.end;
          continue;
        }
        if (r.failUntil !== -1) noRegexBefore = r.failUntil;
      }
      lastSig = "/";
      lastWord = "";
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (canStartJsQuote(src, i, ch, lastSig, lastWord, braceDepth > 0, inMarkupText)) {
        const end = scanJsStringEnd(src, i);
        maskSpan(i, end);
        lastSig = ch;
        lastWord = "";
        i = end;
        continue;
      }
      lastSig = ch;
      lastWord = "";
      i++;
      continue;
    }
    if (ch === "`") {
      if (inProseBacktick) {
        inProseBacktick = false;
        lastSig = ch;
        lastWord = "";
        i++;
        continue;
      }
      if (canStartJsTemplate(src, i, lastSig, lastWord, braceDepth > 0, inMarkupText)) {
        inTpl = true;
        tplStart = i;
        i++;
        continue;
      }
      inProseBacktick = true;
      lastSig = ch;
      lastWord = "";
      i++;
      continue;
    }
    if (ch === "<" && (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1])) && (braceDepth === 0 || canStartJsRegex(lastSig, lastWord))) {
      const tagRes = handleOpenTagOrFragment();
      if (tagRes === "eof") break;
      if (tagRes) continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let wEnd = i + 1;
      while (wEnd < n && /[A-Za-z0-9_$]/.test(src[wEnd])) wEnd++;
      lastWord = src.slice(i, wEnd);
      lastSig = "id";
      i = wEnd;
      continue;
    }
    if (ch === "(") {
      parenStack.push(MASK_CTRL_PAREN_WORDS.has(lastWord));
      lastSig = "(";
      lastWord = "";
      i++;
      continue;
    }
    if (ch === ")") {
      const isCtrl = parenStack.length > 0 ? parenStack.pop() : false;
      lastSig = isCtrl ? "control)" : ")";
      lastWord = "";
      i++;
      continue;
    }
    if (ch === "{") {
      if (braceDepth === 0) {
        const svelteCloseM = src[i + 1] === "/" ? /^\{\/[A-Za-z][A-Za-z0-9_-]*\s*\}/.exec(src.slice(i, i + 128)) : null;
        if (svelteCloseM) {
          lastSig = "tag>";
          lastWord = "";
          i += svelteCloseM[0].length;
          continue;
        }
        if (src[i + 1] === "#" || src[i + 1] === ":") {
          ctxStack.push({ kind: "brace", tplReturn: false });
          braceDepth++;
          lastSig = "";
          lastWord = "";
          i += 2;
          continue;
        }
      }
      ctxStack.push({ kind: "brace", tplReturn: false });
      braceDepth++;
      lastSig = "{";
      lastWord = "";
      i++;
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) {
        popJsxToNearestBrace();
        const popped = ctxStack.pop();
        braceDepth--;
        if (popped?.tplReturn) {
          inTpl = true;
          tplStart = i + 1;
          i++;
          continue;
        }
      }
      lastSig = "}";
      lastWord = "";
      i++;
      continue;
    }
    lastWord = "";
    if (ch === ">" && i > 0 && src[i - 1] === "=") lastSig = "=>";
    else if ((ch === "+" || ch === "-") && i > 0 && src[i - 1] === ch) lastSig = ch + ch;
    else lastSig = ch;
    i++;
  }
  if (inTpl && tplStart !== -1) maskSpan(tplStart, n);
  return chars.join("");
}

export const CSS_WIDE_KEYWORD_RE = /^(?:inherit|initial|unset|revert(?:-layer)?)$/i;
/**
 * CSS declarations of a stylesheet (or of the `<style>` blocks of a markup file when `styleBlocks`), for the custom
 * declaration rules of `dsaf hook check`: { property, value, important, line, start (offset), source }. Comments are blanked, strings and
 * parentheses keep their `;`, custom properties, `$`/`@` variable definitions, CSS-wide keywords, at-rule headers and the bodies of
 * keyframes, font-face, @property and @theme are left out, as in the token scan.
 */
export function extractStylesheetDeclarations(raw, { styleBlocks = false } = {}) {
  const src = String(raw);
  const out = [];
  if (styleBlocks) {
    const scanSrc = maskStyleBlockNonTargets(src);
    let i = 0;
    const styleTagRe = /<style(?=[\s>/])/gi;
    while (i < scanSrc.length) {
      styleTagRe.lastIndex = i;
      const sm = styleTagRe.exec(scanSrc);
      if (!sm) break;
      const sIdx = sm.index;
      const openEnd = scanSrc.indexOf(">", sIdx + 6);
      if (openEnd === -1) break;
      if (scanSrc.slice(sIdx + 6, openEnd).trimEnd().endsWith("/")) {
        i = openEnd + 1;
        continue;
      }
      const closeRe = /<\/style\s*>/gi;
      closeRe.lastIndex = openEnd + 1;
      const cm = closeRe.exec(scanSrc);
      const bodyEnd = cm ? cm.index : scanSrc.length;
      const bodyStart = openEnd + 1;
      const lineOffset = src.slice(0, bodyStart).split("\n").length - 1;
      for (const d of extractStylesheetDeclarations(src.slice(bodyStart, bodyEnd))) {
        out.push({ ...d, line: d.line + lineOffset, start: d.start + bodyStart, source: "style-block" });
      }
      i = cm ? cm.index + cm[0].length : scanSrc.length;
    }
    return out;
  }
  // Blank comments (keep newlines) so offsets and lines stay put.
  let s = "";
  for (let i = 0; i < src.length; ) {
    if (src[i] === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      for (let k = i; k < stop; k++) s += src[k] === "\n" ? "\n" : " ";
      i = stop;
    } else if (src[i] === "/" && src[i + 1] === "/" && (i === 0 || /[\s;{}]/.test(src[i - 1]))) {
      const end = src.indexOf("\n", i);
      const stop = end < 0 ? src.length : end;
      s += " ".repeat(stop - i);
      i = stop;
    } else if (src[i] === '"' || src[i] === "'") {
      const q = src[i];
      let k = i + 1;
      while (k < src.length && src[k] !== q && src[k] !== "\n") {
        if (src[k] === "\\") k += src[k + 1] === "\r" && src[k + 2] === "\n" ? 3 : 2;
        else k++;
      }
      s += src.slice(i, k + 1);
      i = k + 1;
    } else {
      s += src[i];
      i++;
    }
  }
  const stack = []; // true for a block whose declarations are skipped
  let start = 0;
  let paren = 0;
  let quote = null;
  let line = 1;
  let startLine = 1;
  const take = (endIdx) => {
    const chunk = s.slice(start, endIdx);
    const lead = chunk.length - chunk.trimStart().length;
    const declLine = startLine + (chunk.slice(0, lead).split("\n").length - 1);
    const decl = chunk.trim();
    if (!decl || stack.length === 0 || stack[stack.length - 1]) return;
    if (decl.startsWith("@") || decl.startsWith("$") || decl.startsWith("--")) return;
    const colon = decl.indexOf(":");
    if (colon < 1) return;
    const prop = decl.slice(0, colon).trim();
    if (!/^-?[a-zA-Z][a-zA-Z-]*$/.test(prop)) return;
    const rawVal = decl.slice(colon + 1).trim();
    const val = rawVal.replace(/!\s*important\s*$/i, "").trim();
    if (!val || CSS_WIDE_KEYWORD_RE.test(val)) return;
    out.push({ property: prop.toLowerCase(), value: val.replace(/\s+/g, " "), important: val !== rawVal, line: declLine, start: start + lead, source: "stylesheet" });
  };
  let interp = 0; // depth inside Sass `#{...}` / Less `@{...}` interpolation, whose braces neither open nor close a block
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\n") line++;
    if (quote) {
      if (ch === "\\") {
        if (s[i + 1] === "\n") line++;
        else if (s[i + 1] === "\r" && s[i + 2] === "\n") {
          line++;
          i++;
        }
        i++;
      } else if (ch === quote || ch === "\n") quote = null;
      continue;
    }
    if (ch === "{" && (interp > 0 || s[i - 1] === "#" || s[i - 1] === "@")) {
      interp++;
      continue;
    }
    if (interp > 0) {
      if (ch === "}") interp--;
      else if (ch === '"' || ch === "'") quote = ch;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (paren === 0 && (ch === ";" || ch === "{" || ch === "}")) {
      if (ch === "{") {
        const header = s.slice(start, i).trim();
        stack.push((stack.length > 0 && stack[stack.length - 1]) || STYLE_SKIP_BLOCK_RE.test(header));
      } else {
        take(i);
        if (ch === "}") stack.pop();
      }
      start = i + 1;
      startLine = line;
    }
  }
  return out;
}

async function runSelfTest() {
  const assert = (await import("node:assert/strict")).default;
  const fail = (msg) => {
    throw new Error(msg);
  };
  const ok = (rules) => validateCustomRules(rules, fail);
  const rejects = (rules, re) => assert.throws(() => ok(rules), re);
  const base = { id: "custom/no-margin-left", message: "Use margin-inline-start.", level: "warn", declaration: { property: "margin-left" } };

  // Validation: precise, declarative only.
  assert.deepEqual(ok([base])[0].declaration.property, ["margin-left"]);
  rejects([{ ...base, script: "./rule.js" }], /customRules\[0\] \(custom\/no-margin-left\)\.script: is not supported: custom rules are declarative JSON/);
  rejects(["./rules/no-margin.mjs"], /customRules\[0\]: must be a rule object, not a string; .*never a path to a script/);
  rejects([{ ...base, colour: 1 }], /customRules\[0\] \(custom\/no-margin-left\)\.colour: unknown key/);
  rejects([{ ...base, declaration: { property: "margin-left", regex: "x" } }], /declaration\.regex: is not supported/);
  rejects([{ ...base, id: "dsaf/named-color" }], /reserved "dsaf\/" namespace/);
  rejects([{ ...base, id: "NoNamespace" }], /must be "<namespace>\/<kebab-name>"/);
  rejects([base, { ...base }], /customRules\[1\] \(custom\/no-margin-left\)\.id: duplicate id/);
  rejects([{ ...base, declaration: { property: "(a+)+$" } }], /declaration\.property: "\(a\+\)\+\$" is not allowed: .*not regular expressions/);
  rejects([{ ...base, declaration: { property: "a".repeat(101) } }], /declaration\.property: is 101 characters long; the limit is 100/);
  rejects([{ ...base, declaration: { property: "m*a*r*g*i*n" } }], /more than 4 `\*` wildcards/);
  rejects([{ ...base, declaration: { property: "margin-left", value: "/^1px$/" } }], /looks like a regular expression/);
  rejects([{ ...base, level: "fatal" }], /\.level: must be one of error, warn, note/);
  rejects([{ ...base, element: { name: "Icon" } }], /needs exactly one matcher: .*found declaration and element/);
  rejects([{ id: "custom/x", message: "m", level: "warn" }], /needs exactly one matcher/);
  rejects([{ ...base, help: "javascript:alert(1)" }], /\.help: must be an http\(s\) URL/);
  rejects([{ ...base, message: "a\u001bb" }], /control characters/);
  rejects(Array.from({ length: 101 }, (_, i) => ({ ...base, id: `custom/r${i}` })), /at most 100/);
  rejects([{ id: "custom/e", message: "m", level: "error", element: { name: "Icon", attributes: [{ name: "x", present: true, absent: true }] } }], /attributes\[0\]: needs exactly one of present, absent, equals, oneOf/);

  // Star globs: anchored, literal otherwise, linear on adversarial input.
  const g = compileStarGlob("margin-*");
  assert.deepEqual(["margin-left", "margin", "margin-", "xmargin-left"].map(g), [true, false, true, false]);
  assert.deepEqual(["UI.Button", "UI.", "Button"].map(compileStarGlob("UI.*")), [true, true, false]);
  assert.deepEqual(["a.b", "aXb"].map(compileStarGlob("a.b")), [true, false], "`.` is literal");
  assert.deepEqual(["abcabd", "abd", "abcab"].map(compileStarGlob("*ab*d")), [true, true, false]);
  const t0 = Date.now();
  assert.equal(compileStarGlob("*a*a*a*b")("a".repeat(200000)), false);
  assert.ok(Date.now() - t0 < 1000, "star globs never backtrack");

  // Merging along extends: same id replaces, locks protect.
  const parent = ok([base]);
  const child = ok([{ ...base, level: "error" }, { ...base, id: "custom/b" }]);
  assert.deepEqual(mergeCustomRules(parent, child).map((r) => `${r.id}:${r.level}`), ["custom/no-margin-left:error", "custom/b:warn"]);
  assert.throws(() => mergeCustomRules(parent, child, ["customRules"], { customRules: "org.json" }), /custom rule "custom\/no-margin-left" is locked by org\.json/);
  assert.throws(() => mergeCustomRules(parent, child, ["custom/no-margin-left"], {}), /locked/);
  assert.doesNotThrow(() => mergeCustomRules(parent, parent, ["customRules"]), "an identical redefinition is not a change");

  // Token references and token-function detection.
  assert.deepEqual(tokenRefs("bg-[var(--brand-old)] text-(--fg) calc($gap + 1px)", true), ["--brand-old", "--fg", "$gap"]);
  assert.deepEqual([valueUsesToken("var(--z-modal)"), valueUsesToken("$z-top"), valueUsesToken("theme(spacing.2)"), valueUsesToken("10"), valueUsesToken("user@example")], [true, true, true, false, false]);

  // Declaration extraction for the edit-time scan.
  const css = "/* a; b */\n.a {\n  margin-left: 4px;\n  --x: 1px;\n  background: url(data:a;b) !important;\n  &:hover { color: red }\n}\n@font-face { font-family: X; }\n$v: 1px;\n";
  assert.deepEqual(extractStylesheetDeclarations(css).map((d) => `${d.line}:${d.property}:${d.value}:${d.important}`), ["3:margin-left:4px:false", "5:background:url(data:a;b):true", "6:color:red:false"]);
  const vue = "<template><p/></template>\n<style scoped>\n.a { z-index: 10; }\n</style>\n";
  assert.deepEqual(extractStylesheetDeclarations(vue, { styleBlocks: true }).map((d) => `${d.line}:${d.property}:${d.source}`), ["3:z-index:style-block"]);
  const jsxCommentStyle = "{/* <style>.fake { color: magenta; }</style> */}\n<style>\n.real { color: blue; }\n</style>\n";
  assert.deepEqual(extractStylesheetDeclarations(jsxCommentStyle, { styleBlocks: true }).map((d) => `${d.line}:${d.value}`), ["3:blue"]);
  // S9-15: <script>...</script> bodies and quoted HTML attribute values never emit bogus style-block declarations.
  const s915ScriptAndAttrs = [
    '<script>const s = "<style>.fake1 { color: red; }</style>";</script>',
    '<div data-x="<style>.fake2 { color: green; }</style>" data-y=\'<style>.fake3 { color: orange; }</style>\'></div>',
    '<div data-gt=">" data-z="<style>.fake4 { color: pink; }</style>"></div>',
    '<style data-x=">" scoped>',
    '.real { color: blue; }',
    '</style>',
  ].join("\n");
  assert.deepEqual(
    extractStylesheetDeclarations(s915ScriptAndAttrs, { styleBlocks: true }).map((d) => `${d.line}:${d.property}:${d.value}:${d.source}`),
    ["5:color:blue:style-block"],
    "S9-15: <script> bodies and HTML attribute quoted values emit 0 bogus declarations while real <style> still extracts"
  );
  assert.deepEqual(
    extractStylesheetDeclarations('<script>const s="<style>.a{color:red}</style>"</script><div data-x="<style>.b{color:green}</style>">', { styleBlocks: true }),
    [],
    "S9-15: markup with only <script> and quoted attribute fake <style> blocks emits 0 declarations"
  );
  // S10-09: linear O(N) maskStyleBlockNonTargets covers JSX exprs, top-level JS strings, regexes, nested template literals & unclosed EOF
  const s1009Repros = [
    '<div>{"<style>.fake1 { color: red; }</style>"}</div>',
    'const s = "<style>.fake2 { color: red; }</style>";',
    '<div re={/"/} data-y="<style>.fake3 { color: red; }</style>" />',
    '<div data-x={`a ${x} b`} data-y="<style>.fake4 { color: red; }</style>" />',
    '<div data-x={`a ${`b`} <style>.fake5 { color: red; }</style>"`} />',
  ];
  for (let ri = 0; ri < s1009Repros.length; ri++) {
    assert.deepEqual(
      extractStylesheetDeclarations(s1009Repros[ri], { styleBlocks: true }),
      [],
      `S10-09 repro ${ri + 1} must emit 0 bogus style-block declarations`
    );
  }
  assert.deepEqual(
    extractStylesheetDeclarations([...s1009Repros, "<style>", ".real { color: blue; }", "</style>"].join("\n"), { styleBlocks: true }).map(
      (d) => `${d.line}:${d.property}:${d.value}:${d.source}`
    ),
    ["7:color:blue:style-block"],
    "S10-09 control: real <style> after all 5 repros still extracts cleanly"
  );
  assert.deepEqual(
    extractStylesheetDeclarations("<template><p>Don't use `code` or https://example.com</p></template>\n<style>.real { color: blue; }</style>", { styleBlocks: true }).map(
      (d) => `${d.line}:${d.property}:${d.value}:${d.source}`
    ),
    ["2:color:blue:style-block"],
    "S10-09 control: HTML prose apostrophe/backtick/URL does not swallow following <style>"
  );
  const tS1009 = performance.now();
  assert.deepEqual(
    extractStylesheetDeclarations("<div a={".repeat(8000), { styleBlocks: true }),
    [],
    "S10-09 perf: 8k unclosed <div a={ emits 0 declarations"
  );
  assert.ok(performance.now() - tS1009 < 5000, "S10-09 perf: 8k unclosed <div a={ must finish <= 5000ms without O(N^2) rescan");
  // S11-01: open-tag EOF masks collected quoteSpans & braceSpans before breaking
  assert.deepEqual(
    extractStylesheetDeclarations('const ok = a <b\nconst s = "<style>.fake { color: red; }</style>"\n', { styleBlocks: true }),
    [],
    "S11-01: open-tag EOF masks collected quoteSpans"
  );
  assert.deepEqual(
    extractStylesheetDeclarations('const ok = a <b\nconst x = { s: "<style>.fake { color: red; }</style>" }\n', { styleBlocks: true }),
    [],
    "S11-01: open-tag EOF masks collected braceSpans"
  );
  assert.deepEqual(
    extractStylesheetDeclarations("const ok = a <b\n<style>.real { color: blue; }</style>\n", { styleBlocks: true }).map((d) => `${d.line}:${d.value}`),
    ["2:blue"],
    "S11-01 control: real <style> after aborted comparison tag still extracts"
  );
  // S11-02: markup child text ignores prose backticks & apostrophes without swallowing <style>
  const s1102Top = [
    "<p>Press ` key</p>",
    "<p>Use (`) for code</p>",
    "<p>Sign in 'user</p><style>.real { color: blue; }</style>",
  ].join("\n");
  assert.deepEqual(
    extractStylesheetDeclarations(s1102Top, { styleBlocks: true }).map((d) => `${d.line}:${d.value}:${d.source}`),
    ["3:blue:style-block"],
    "S11-02: top-level markup child-text backticks & apostrophes do not swallow <style>"
  );
  const s1102Jsx = [
    "export function App() {",
    "  return (",
    "    <>",
    "      <p>Press ` key</p>",
    "      <p>Use (`) for code</p>",
    "      <p>Sign in 'user</p>",
    '      {"<style>.fake1 { color: red; }</style>"}',
    "      {`<style>.fake2 { color: green; }</style>`}",
    "    </>",
    "  );",
    "}",
    'const fn = <T extends { a: number }>(x: T) => "<style>.fake3 { color: pink; }</style>";',
    "<style>.real { color: blue; }</style>",
  ].join("\n");
  assert.deepEqual(
    extractStylesheetDeclarations(s1102Jsx, { styleBlocks: true }).map((d) => `${d.line}:${d.value}:${d.source}`),
    ["13:blue:style-block"],
    "S11-02 control: JSX child text + child {expr} strings/templates + TS generic arrow keep only real <style>"
  );
  // S11-03: scanAttrBraceExpr tracks JSX tag/child-text mode so child quotes/backticks do not leak subsequent attrs
  assert.deepEqual(
    extractStylesheetDeclarations('<div render={() => <span>"</span>} data-y="<style>.fake { color: red; }</style>" />', { styleBlocks: true }),
    [],
    "S11-03: JSX child double-quote inside attribute brace expr does not eat } or leak data-y"
  );
  assert.deepEqual(
    extractStylesheetDeclarations('<div render={() => <span>`</span>} data-y="<style>.fake { color: red; }</style>" />', { styleBlocks: true }),
    [],
    "S11-03: JSX child backtick inside attribute brace expr does not eat } or leak data-y"
  );
  assert.deepEqual(
    extractStylesheetDeclarations("<div render={() => <span>'</span>} data-y=\"<style>.fake { color: red; }</style>\" />", { styleBlocks: true }),
    [],
    "S11-03: JSX child apostrophe inside attribute brace expr does not eat } or leak data-y"
  );
  assert.deepEqual(
    extractStylesheetDeclarations('<div render={() => <span title="}">{"}"}"</span>} data-y="ok" />\n<style>.real { color: blue; }</style>', { styleBlocks: true }).map((d) => `${d.line}:${d.value}:${d.source}`),
    ["2:blue:style-block"],
    "S11-03 control: real <style> after JSX-in-attr-brace extracts cleanly"
  );
  const tS11Perf = performance.now();
  assert.deepEqual(extractStylesheetDeclarations("<div>{".repeat(8000), { styleBlocks: true }), []);
  assert.deepEqual(extractStylesheetDeclarations("<p>Press ` key</p>".repeat(4000), { styleBlocks: true }), []);
  assert.ok(performance.now() - tS11Perf < 5000, "S11-02/S11-03 perf: linear scaling on 8k nested brace/markup inputs");
  // Interpolation braces (Sass `#{...}`, Less `@{...}`, nested, inside parentheses) never open or close a block.
  const ml = (src) => extractStylesheetDeclarations(src).filter((d) => d.property === "margin-left").map((d) => d.line);
  assert.deepEqual(ml(".a {\n  .b-#{$n} {\n    color: var(--x);\n  }\n  margin-left: 1px;\n}\n.c {\n  #{$prop}: 3px;\n  margin-left: 2px;\n}\n.d {\n  margin-left: 3px;\n}\n"), [5, 9, 12]);
  assert.deepEqual(ml(".e {\n  width: #{map-get($m, #{$k})}px;\n  margin-left: 4px;\n  .f-#{$a}-#{$b} { margin-left: 5px; }\n}\n.g { content: \"#{$s}}\"; margin-left: 8px; }\n.h { margin-left: if($c, #{$a}, 9px); }\n"), [3, 4, 6, 7]);
  assert.deepEqual(ml(".@{name} {\n  @{prop}: 1px;\n  margin-left: 1px;\n  .x-@{name} { margin-left: 2px; }\n}\n.j { background: url(\"@{base}/i.png\"); margin-left: 3px; }\n"), [3, 4, 6]);
  // S7-08: CRLF line continuation \\\r\n inside CSS strings does not break comment stripping.
  assert.deepEqual(
    extractStylesheetDeclarations('.a {\r\n  content: "x\\\r\n  /* ";\r\n  margin-left: 8px;\r\n}\r\n/* */').map((d) => `${d.line}:${d.property}:${d.value}`),
    ['2:content:"x\\ /* "', "4:margin-left:8px"],
    "S7-08: CRLF escape inside CSS string preserves subsequent declarations"
  );
  // S8-12: Pass 2 clears quote = null on unescaped \n (matching Pass 1).
  assert.deepEqual(
    extractStylesheetDeclarations('.a {\n  content: "unclosed\n}\n.b { margin-left: 8px; }\n').map((d) => `${d.line}:${d.property}:${d.value}`),
    ['2:content:"unclosed', "4:margin-left:8px"],
    "S8-12: unclosed quote on previous line does not swallow subsequent rules"
  );
  assert.deepEqual(
    extractStylesheetDeclarations('.a {\n  content: "x\\\nstill";\n  margin-left: 12px;\n}\n').map((d) => `${d.line}:${d.property}:${d.value}`),
    ['2:content:"x\\ still"', "4:margin-left:12px"],
    "S8-12 clean control: escaped newline inside string keeps string intact"
  );

  // Compiled rules: meta, scope and each matcher.
  const [decl, elem, tok] = ok([
    { id: "custom/z", message: "z-index through tokens.", level: "error", files: ["src/**"], ignores: ["src/legacy/**"], declaration: { property: "z-index", valueNot: ["auto", "0"], requireToken: true } },
    { id: "custom/icon-name", message: "Icon needs a name.", level: "warn", element: { name: ["Icon", "*Icon"], requireAnyAttribute: ["aria-label", "aria-hidden"], fileKinds: ["jsx"] } },
    { id: "custom/old-brand", message: "Deprecated token.", level: "note", token: { name: ["--color-brand-old", "$brand-old"], replacement: "--color-brand" } },
  ]).map((d) => compileCustomRule(d, { baseDir: "/repo" }));
  assert.deepEqual([decl.meta.tier, elem.meta.tier, tok.meta.tier], ["floor", "reflex", "finish"]);
  assert.deepEqual([decl.meta.source, decl.properties, elem.components], ["custom", ["z-index"], true]);
  const run = (rule, file, visit) => {
    const findings = [];
    const handlers = withCustomRuleFile(`/repo/${file}`, () => rule.create({ filePath: file, report: (r) => findings.push(r.message) })) || {};
    visit(handlers);
    return findings;
  };
  const z = (file, value) => run(decl, file, (h) => h.declaration && h.declaration({ property: "z-index", value }));
  assert.deepEqual([z("src/a.css", "10").length, z("src/a.css", "var(--z)").length, z("src/a.css", "auto").length, z("src/legacy/a.css", "10").length, z("lib/a.css", "10").length], [1, 0, 0, 0, 0]);
  const str = (v) => ({ kind: "string", isDynamic: false, staticType: "string", staticVal: v, offset: 0 });
  const el = (file, node) => run(elem, file, (h) => h.element && h.element({ start: 0, byBase: new Map(), ...node }));
  assert.equal(el("a.tsx", { isNative: false, rawTag: "Icon", tag: "icon" }).length, 1);
  assert.equal(el("a.tsx", { isNative: false, rawTag: "StarIcon", tag: "staricon" }).length, 1);
  assert.equal(el("a.tsx", { isNative: false, rawTag: "Icon", tag: "icon", byBase: new Map([["aria-hidden", str("true")]]) }).length, 0);
  assert.equal(el("a.tsx", { isNative: false, rawTag: "Icon", tag: "icon", hasSpread: true }).length, 0, "a spread may carry the attribute");
  assert.equal(el("a.tsx", { isNative: true, tag: "icon" }).length, 0, "component names are case-sensitive; a native <icon> is not <Icon>");
  assert.equal(el("a.html", { isNative: false, rawTag: "Icon", tag: "icon" }).length, 0, "fileKinds");
  const tk = (h) => {
    h.declaration({ property: "color", value: "var(--color-brand-old)" });
    h.declaration({ property: "color", value: "@brand-old" });
    h.element({ start: 0, byBase: new Map([["class", str("bg-[var(--color-brand-old)]")]]) });
  };
  assert.deepEqual(run(tok, "a.vue", tk), [
    "Deprecated token. (`--color-brand-old`; use `--color-brand`)",
    "Deprecated token. (`@brand-old`; use `--color-brand`)",
    "Deprecated token. (`--color-brand-old`; use `--color-brand`)",
  ]);

  // Activation: registered, in the catalogs, swapped and removed again.
  const { registeredRules } = await import("./rule-api.mjs");
  const { RULE_CATALOG } = await import("./ci-report.mjs");
  const before = Object.keys(RULE_CATALOG).length;
  syncCustomRules({ path: "/repo/dsaf.config.json", customRules: [base] });
  assert.ok(registeredRules().some((r) => r.meta.id === "custom/no-margin-left"));
  assert.equal(RULE_CATALOG["custom/no-margin-left"].source, "custom");
  assert.equal(RULE_CATALOG["custom/no-margin-left"].helpUri, CUSTOM_RULES_DOCS_URL);
  syncCustomRules({ path: "/repo/dsaf.config.json", customRules: [{ ...base, id: "custom/other" }] });
  assert.ok(!Object.hasOwn(RULE_CATALOG, "custom/no-margin-left") && Object.hasOwn(RULE_CATALOG, "custom/other"));
  syncCustomRules(undefined);
  assert.ok(Object.hasOwn(RULE_CATALOG, "custom/other"), "undefined keeps the active set");
  syncCustomRules(null);
  assert.equal(Object.keys(RULE_CATALOG).length, before, "no custom rules: the built-in catalog only");
  assert.ok(!registeredRules().some((r) => r.meta.source === "custom"));
  assert.throws(() => syncCustomRules({ path: "x.json", customRules: [{ ...base, id: "dsaf/x" }] }), /x\.json: customRules\[0\].*reserved/);
  // S-50: custom declaration rule domains follow configured sources
  const [sbRule, jsRule, ssRule, mdxRule] = ok([
    { id: "custom/sb", message: "m", level: "warn", declaration: { property: "margin-left", sources: ["style-block"] } },
    { id: "custom/js", message: "m", level: "warn", declaration: { property: "margin-left", sources: ["js-object"] } },
    { id: "custom/ss", message: "m", level: "warn", declaration: { property: "margin-left", sources: ["stylesheet"] } },
    { id: "custom/mdx-scoped", message: "m", level: "error", files: ["docs/*.mdx"], element: { name: "Badge", attributes: [{ name: "title", absent: true }] } },
  ]).map((d) => compileCustomRule(d, { baseDir: "/repo" }));
  assert.deepEqual(sbRule.meta.domains, ["html", "jsx"]);
  assert.deepEqual(jsRule.meta.domains, ["jsx"]);
  assert.deepEqual(ssRule.meta.domains, ["css"]);
  // S-51: dialect projection extensions (.mdx.astro, .less.scss, .pcss.css) are stripped before matching globs & fileKinds
  const mdxPass = [];
  withCustomRuleFile("/repo/docs/Guide.mdx.astro", () => {
    const h = mdxRule.create({ filePath: "docs/Guide.mdx.astro", report: (r) => mdxPass.push(r.message) });
    if (h?.element) h.element({ isNative: false, rawTag: "Badge", tag: "badge", byBase: new Map() });
  });
  assert.equal(mdxPass.length, 1, "stripped .mdx.astro matches docs/*.mdx");
  const mdxSkip = [];
  withCustomRuleFile("/repo/src/Guide.mdx.astro", () => {
    const h = mdxRule.create({ filePath: "src/Guide.mdx.astro", report: (r) => mdxSkip.push(r.message) });
    if (h?.element) h.element({ isNative: false, rawTag: "Badge", tag: "badge", byBase: new Map() });
  });
  assert.equal(mdxSkip.length, 0, "stripped .mdx.astro respects non-matching dir globs");
  // S-52: failed syncCustomRules notifies listeners after clearing stale rules
  const { registerRule: rawRegRule, unregisterRule: rawUnregRule } = await import("./rule-api.mjs");
  syncCustomRules({ path: "/repo/dsaf.config.json", customRules: [base] });
  let listenerSaw = null;
  const unsub = onCustomRulesChange((rules) => { listenerSaw = rules.map((r) => r.meta.id); });
  rawRegRule({ meta: { id: "custom/pre-existing", tier: "reflex", defaultLevel: "warning", shortDescription: "x", help: "x", basis: "design-system", standards: [], rationale: "x", fixable: false, maturity: "stable", since: "custom", domains: ["css"] }, create: () => ({}) });
  try {
    assert.throws(() => syncCustomRules({ path: "/repo/dsaf.config.json", customRules: [{ ...base, id: "custom/pre-existing" }] }));
  } finally {
    rawUnregRule("custom/pre-existing");
  }
  assert.deepEqual(listenerSaw, [], "failed syncCustomRules notifies listeners with empty active set");
  unsub();
  syncCustomRules(null);
  assert.ok(!registeredRules().some((r) => r.meta.source === "custom"));

  // Round 12 regressions: S12-01, S12-02, S12-03
  // S12-01: TS generic arrows with braced defaults, nested <>, function types, comments, >256 chars, and JSX attr exprs
  for (const [label, code] of [
    ["braced-default", 'const fn = <T = { a: string }>(x: T) => "<style>.fake { color: red; }</style>";\n<style>.real { color: blue; }</style>'],
    ["nested-generic", 'const fn = <T extends Foo<Bar>>(x: T) => "<style>.fake { color: red; }</style>";\n<style>.real { color: blue; }</style>'],
    ["multi-param-default", 'const fn = <T, U = { a: string }>(x: T, y: U) => "<style>.fake { color: red; }</style>";\n<style>.real { color: blue; }</style>'],
    ["const-modifier", 'const fn = <const T = { a: string }>(x: T) => "<style>.fake { color: red; }</style>";\n<style>.real { color: blue; }</style>'],
    ["fn-type-constraint", 'const fn = <T extends (a: string) => number>(x: T) => "<style>.fake { color: red; }</style>";\n<style>.real { color: blue; }</style>'],
    ["comments-gt-256", `const fn = <T /* > ) => */ = { a: "${"x".repeat(300)}" }>(/* ) => */ x: T) => "<style>.fake { color: red; }</style>";\n<style>.real { color: blue; }</style>`],
    ["jsx-attr-generic", '<div render={<T = { a: string }>(x: T) => "<style>.fake { color: red; }</style>"} />\n<style>.real { color: blue; }</style>'],
  ]) {
    assert.deepEqual(
      extractStylesheetDeclarations(code, { styleBlocks: true }).map((d) => `${d.line}:${d.value}:${d.source}`),
      ["2:blue:style-block"],
      `S12-01 (${label}): must skip TS generic arrow body fake <style> and keep real <style>`
    );
  }
  const tS12Perf = performance.now();
  assert.deepEqual(extractStylesheetDeclarations("<T extends A<".repeat(4000), { styleBlocks: true }), []);
  assert.deepEqual(extractStylesheetDeclarations("<T>(".repeat(4000), { styleBlocks: true }), []);
  assert.ok(performance.now() - tS12Perf < 3000, "S12-01 perf: O(N) scaling on repeated unclosed generic prefixes");

  // S12-02: comparison `<` aborts open-tag scan on newlines or +, *, %, ! unless valid attr `=` precedes them
  for (const [label, code, expected] of [
    ["plus-gt", 'const ok = a < b + 1 > 0;\nconst s = "<style>.fake { color: red; }</style>";\n<style>.real { color: blue; }</style>', ["3:blue:style-block"]],
    ["newline-lt", 'const ok = a <b\nconst c = d > 0\nconst s = "<style>.fake { color: red; }</style>";\n<style>.real { color: blue; }</style>', ["4:blue:style-block"]],
    ["mul-gt", 'const ok = a < b * 2 > 0; const s = "<style>.fake { color: red; }</style>";\n<style>.real { color: blue; }</style>', ["2:blue:style-block"]],
    ["mod-gt", 'const ok = a < b % 2 > 0; const s = "<style>.fake { color: red; }</style>";\n<style>.real { color: blue; }</style>', ["2:blue:style-block"]],
    ["not-gt", 'const ok = a < !b > 0; const s = "<style>.fake { color: red; }</style>";\n<style>.real { color: blue; }</style>', ["2:blue:style-block"]],
    ["control-unquoted-attr-plus", '<div data-x=1+2><style>.real { color: blue; }</style></div>', ["1:blue:style-block"]],
    ["control-quoted-attr-nl-plus", '<div data-x="a\nb + 1"><style>.real { color: blue; }</style></div>', ["2:blue:style-block"]],
    ["control-multiline-tag", '<div>\n  <span\n    data-x="<style>.fake { color: red; }</style>"\n  >ok</span>\n</div>\n<style>.real { color: blue; }</style>', ["6:blue:style-block"]],
    ["control-multiline-style-tag", '<style\n  data-x=">"\n>\n  .real { color: blue; }\n</style>', ["4:blue:style-block"]],
  ]) {
    assert.deepEqual(
      extractStylesheetDeclarations(code, { styleBlocks: true }).map((d) => `${d.line}:${d.value}:${d.source}`),
      expected,
      `S12-02 (${label})`
    );
  }

  // S12-03: Svelte {#...}/{:...}/{/...} markup block tags must not trigger JS regex mode
  assert.deepEqual(
    extractStylesheetDeclarations('<div>{#if cond}<p>x</p>{:else}<p>y</p>{/if}<a href="/foo">z</a></div>\n<style>.real { color: blue; }</style>', { styleBlocks: true }).map((d) => `${d.line}:${d.value}:${d.source}`),
    ["2:blue:style-block"],
    "S12-03: nested Svelte {#if}...{:else}...{/if} + /foo does not trigger JS regex"
  );
  assert.deepEqual(
    extractStylesheetDeclarations('{#if cond}<p>x</p>{:else}<p>y</p>{/if}<a href="/foo">z</a>\n<style>.real { color: blue; }</style>', { styleBlocks: true }).map((d) => `${d.line}:${d.value}:${d.source}`),
    ["2:blue:style-block"],
    "S12-03: top-level Svelte {#if}...{/if} + /foo keeps <style> intact"
  );
  assert.deepEqual(
    extractStylesheetDeclarations('<div>{/foo/.test("<style>.fake { color: red; }</style>") ? "<style>.fake2 { color: green; }</style>" : "ok"}</div>\n<div>{/"/.test(x) ? "<style>.fake3 { color: pink; }</style>" : "ok"}</div>\n<style>.real { color: blue; }</style>', { styleBlocks: true }).map((d) => `${d.line}:${d.value}:${d.source}`),
    ["3:blue:style-block"],
    "S12-03 control: JSX regex literal inside { ... } still parses cleanly"
  );

  // A rule inherited through `extends` keeps the directory of the config that declared it: its files globs are relative
  // to that directory, not to the extending config's. A leading "/" anchors a glob there, like gitignore.
  {
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { loadConfig } = await import("./config.mjs");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "dsaf-custom-rule-bases-")));
    try {
      mkdirSync(join(root, ".git"));
      mkdirSync(join(root, "packages", "web", "src"), { recursive: true });
      writeFileSync(
        join(root, "dsaf.config.json"),
        JSON.stringify({ customRules: [{ ...base, files: ["packages/web/src/**"] }, { ...base, id: "custom/anchored", files: ["/packages/web/src/**"] }] })
      );
      writeFileSync(join(root, "packages", "web", "dsaf.config.json"), JSON.stringify({ extends: "../.." }));
      const leaf = loadConfig(join(root, "packages", "web"));
      assert.deepEqual(leaf.customRules.bases, [join("..", ".."), join("..", "..")], "inherited rules carry their config's directory");
      assert.ok(!JSON.stringify(leaf).includes("\"bases\""), "the bases never reach serialized config");
      assert.equal(structuredClone(leaf.customRules).bases.length, 2, "worker payloads keep the bases");
      syncCustomRules(leaf);
      const inScopeIds = (abs) =>
        activeCustomRules()
          .filter((r) => withCustomRuleFile(abs, () => typeof r.create({ filePath: "a.css", report() {} }).declaration === "function"))
          .map((r) => r.meta.id);
      assert.deepEqual(inScopeIds(join(root, "packages", "web", "src", "a.css")), ["custom/no-margin-left", "custom/anchored"], "parent globs resolve from the parent's directory");
      assert.deepEqual(inScopeIds(join(root, "packages", "web", "a.css")), [], "control: a file outside the parent's glob stays out of scope");
      const rootCfg = loadConfig(root);
      assert.equal(rootCfg.customRules.bases, undefined, "a single config file gets no bases");
      syncCustomRules(rootCfg);
      assert.deepEqual(inScopeIds(join(root, "packages", "web", "src", "a.css")), ["custom/no-margin-left", "custom/anchored"]);
      // An npm preset's rules are not in an ancestor directory: their files globs apply from the project, as before.
      const proj = join(root, "proj");
      mkdirSync(join(proj, ".git"), { recursive: true });
      mkdirSync(join(proj, "node_modules", "@org", "cfg"), { recursive: true });
      writeFileSync(join(proj, "node_modules", "@org", "cfg", "dsaf.config.json"), JSON.stringify({ customRules: [{ ...base, files: ["src/**"] }] }));
      writeFileSync(join(proj, "dsaf.config.json"), JSON.stringify({ extends: "@org/cfg" }));
      const preset = loadConfig(proj);
      assert.equal(preset.customRules.bases, undefined, "an npm preset's rules get no base");
      syncCustomRules(preset);
      assert.deepEqual(inScopeIds(join(proj, "src", "a.css")), ["custom/no-margin-left"], "an npm preset's files globs apply to the project");
      assert.deepEqual(inScopeIds(join(proj, "lib", "a.css")), [], "control");
      // A non-ancestor base passed in by hand is not honoured either.
      const handRules = Object.assign([{ ...base, files: ["src/**"] }], { bases: [join("node_modules", "@org", "cfg")] });
      syncCustomRules({ path: join(proj, "dsaf.config.json"), customRules: handRules });
      assert.deepEqual(inScopeIds(join(proj, "src", "a.css")), ["custom/no-margin-left"]);
    } finally {
      syncCustomRules(null);
      rmSync(root, { recursive: true, force: true });
    }
  }

  // R14-scanner-9: number values and inline JSX style objects reach a declaration rule through the file scan, and the
  // docs' z-index example works as written (docs/custom-rules.md).
  {
    const { scanUiContent } = await import("./dsaf-hook.mjs");
    const zRule = { id: "custom/z-index-token", message: "Take z-index from the --z-* scale.", level: "warn", declaration: { property: "z-index", valueNot: ["auto", "0", "-1"], requireToken: true } };
    const config = { customRules: [zRule, base, { id: "custom/no-color", message: "No literal color.", level: "warn", declaration: { property: "color", sources: ["js-object"] } }] };
    const scan = (code, file = "a.tsx", opts = {}) => scanUiContent(code, file, { tier: "all", config, ...opts }).active;
    const hits = (code, file, opts) => scan(code, file, opts).filter((f) => f.source === "custom").map((f) => `${f.line}:${f.column}:${f.ruleId}:${/\(`(.*)`\)$/.exec(f.message)?.[1]}`);
    // "line:column" of the nth occurrence of `needle`: a finding points at its own value.
    const at = (code, needle, nth = 1) => {
      let i = -1;
      for (let k = 0; k < nth; k++) i = code.indexOf(needle, i + 1);
      return `${code.slice(0, i).split("\n").length}:${i - code.lastIndexOf("\n", i - 1)}`;
    };
    try {
      const numeric = 'export const modal = { position: "fixed", zIndex: 9999 };\n';
      assert.deepEqual(hits(numeric, "a.ts"), [`${at(numeric, "9999")}:custom/z-index-token:z-index: 9999`], "R14-scanner-9c: a numeric value is matched");
      const quotedZ = 'export const modal = { position: "fixed", zIndex: "9999" };\n';
      assert.deepEqual(hits(quotedZ, "a.ts"), [`${at(quotedZ, "9999")}:custom/z-index-token:z-index: 9999`], "R14-scanner-9c control: a string value still is");
      const rn = "export const s = StyleSheet.create({ box: { marginLeft: 11, padding: 4 } });\n";
      assert.deepEqual(hits(rn, "a.ts"), [`${at(rn, "11")}:custom/no-margin-left:margin-left: 11`], "R14-scanner-9c: a unitless number is passed as written, without px");
      assert.deepEqual(
        hits('const a = { position: "fixed", zIndex: 0 };\nconst b = { position: "fixed", zIndex: -1 };\nconst c = { position: "fixed", zIndex: "var(--z-modal)" };\nconst d = { position: "fixed", zIndex: tokens.z };\n', "a.ts"),
        [],
        "R14-scanner-9c clean control: valueNot and requireToken apply to numbers, and a computed value is not read"
      );
      assert.deepEqual(hits("export const layer = { zIndex: 9999 };\n", "a.ts"), [], "R14-scanner-9c clean control: one property does not make a plain object a style object");
      const jsx = 'export const M = () => (\n  <div style={{ position: "fixed", zIndex: "9999" }}>\n    <i style={{ zIndex: 9999 }} />\n    <Box sx={{ p: 2, zIndex: 7 }} css={{ marginLeft: 11 }} />\n  </div>\n);\n';
      assert.deepEqual(
        hits(jsx),
        [`${at(jsx, "9999")}:custom/z-index-token:z-index: 9999`, `${at(jsx, "9999", 2)}:custom/z-index-token:z-index: 9999`, `${at(jsx, "7")}:custom/z-index-token:z-index: 7`, `${at(jsx, "11")}:custom/no-margin-left:margin-left: 11`],
        "R14-scanner-9d: inline JSX style, sx and css objects are js-object declarations, also with a single property"
      );
      assert.deepEqual(hits(jsx).map((h) => h.split(":")[0]), ["2", "3", "4", "4"]);
      assert.deepEqual(hits('export const M = () => <Chart options={{ zIndex: 9999, top: 1 }} data-style={{ zIndex: 9999 }} />;\n'), [], "R14-scanner-9d clean control: other JSX props are not style objects");
      assert.deepEqual(
        hits('export const M = () => (\n  <div>\n    {/* dsaf-ignore custom/z-index-token -- reason: the modal layer is set by the host page */}\n    <i style={{ zIndex: 9999 }} />\n  </div>\n);\n'),
        [],
        "R14-scanner-9d: a dsaf-ignore comment waives an inline finding"
      );
      assert.deepEqual(
        hits('export const M = () => <i style={{ zIndex: 9999 }} />;\n', "a.tsx", { tier: "floor", profile: "design-system", config: { customRules: [{ ...zRule, level: "error" }] } }).map((h) => h.replace(/^1:\d+:/, "")),
        ["custom/z-index-token:z-index: 9999"],
        "R14-scanner-9d: an error-level rule reads inline objects in a Floor-only scan"
      );
      // R14-scanner-20: `<!-->` and `<!--->` are whole comments, and what follows them is markup.
      for (const open of ["<!-->", "<!--->", "<!-- a --!>", "<!-- a -->"]) {
        assert.deepEqual(extractStylesheetDeclarations(`${open}<style>.a { margin-left: 3px; }</style>\n`, { styleBlocks: true }).map((d) => d.property), ["margin-left"], `R14-scanner-20: ${open}`);
      }
      // R14-scanner-9e: inline objects go to custom rules only; dsaf/style-object-color still reads plain objects alone.
      const inlineColors = scan('export const M = () => (\n  <div style={{ color: "red" }}>\n    <i style={{ color: "#ff0000", top: 0 }} />\n  </div>\n);\nconst plain = { color: "#00ff00", top: 0 };\n');
      assert.deepEqual(
        inlineColors.filter((f) => f.ruleId === "dsaf/style-object-color" || f.ruleId === "custom/no-color").map((f) => `${f.line}:${f.ruleId}`).sort(),
        ["2:custom/no-color", "3:custom/no-color", "6:custom/no-color", "6:dsaf/style-object-color"],
        "R14-scanner-9e: dsaf/style-object-color does not fire on an inline style object"
      );
      // The line-level dedupe against dsaf/hardcoded-color would hide a leak on line 3, so prove the routing with a rule
      // that is not a custom rule: it must see the plain object's declarations and none of the inline ones.
      const seenByBuiltIn = [];
      rawRegRule({
        meta: { id: "probe/any-js-object", tier: "reflex", defaultLevel: "warning", shortDescription: "x", help: "x", basis: "design-system", standards: [], rationale: "x", fixable: false, maturity: "stable", since: "custom", domains: ["jsx"] },
        sources: ["js-object"],
        create: () => ({ declaration: (d) => seenByBuiltIn.push(`${d.line}:${d.property}=${d.value}`) }),
      });
      try {
        scan('const plain = { color: "#00ff00", top: 0 };\nexport const M = () => <i style={{ color: "#ff0000", top: 0 }} sx={{ zIndex: 2 }} />;\n');
      } finally {
        rawUnregRule("probe/any-js-object");
      }
      assert.deepEqual(seenByBuiltIn, ["1:color=#00ff00", "1:top=0"], "R14-scanner-9e: a rule that is not a custom rule is not fed inline style objects");
    } finally {
      syncCustomRules(null);
    }
  }

  console.log("CUSTOM_RULES_SELF_TEST_PASSED (validation, globs, merge, matchers, extraction, activation)");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--self-test")) {
    runSelfTest().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  } else console.log(`Usage: node skill/scripts/${basename(fileURLToPath(import.meta.url))} --self-test\nProject custom rules (customRules in dsaf.config.json): docs/custom-rules.md.`);
}
