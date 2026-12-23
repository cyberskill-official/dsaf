#!/usr/bin/env node
/**
 * DSAF rule interface (roadmap E5): `defineRule({ meta, create })` and the registry the static scanner consults.
 * New rules, and rules touched from 0.19 on, live one per file in skill/scripts/rules/ (docs/writing-a-rule.md).
 * The older rules are still inline branches in dsaf-hook.mjs and move here one at a time.
 *
 *   meta            the RULE_CATALOG + RULE_METADATA shape: id, tier, defaultLevel, shortDescription, help,
 *                   basis, standards, rationale, fixable, maturity, since; plus routing (domains, required for built-in
 *                   rules; requiresContext) and personaGroup. Built-in rules' catalog entries derive from it (rule-registry.mjs).
 *   create(context) returns handlers by scan surface. Surfaces wired today:
 *                     element(node)  once per native HTML element (HTML, JSX, Vue/Svelte templates), in document order
 *                                    (custom components and raw <script> contents are skipped).
 *                                    node: { tag, byBase: Map<attribute base name, attr>, start, isNative, hasSpread, notRendered,
 *                                            isHidden (it or an element around it has `aria-hidden="true"`: no name is needed),
 *                                            isVoid, parent, children }  (parent: the enclosing element in the same file, native,
 *                                            custom component or fragment, or null; children: direct child elements of any kind;
 *                                            both carry isNative / isCustomComponent / tag / byBase)
 *                                    attr: { kind, isDynamic, staticVal, offset }; read it with attrValue / attrHasValue / attrIsTrue.
 *                                    `class` and `style` can be there twice, static and bound: read them with attrsOf(node, name).
 *                     declaration(decl)  once per CSS declaration the scanners extract (stylesheets, <style> blocks and, for
 *                                    rules that ask for it, CSS-in-JS tagged templates in the token scan; plain JS/TS style
 *                                    objects in the file scan), after the repo token scale is known.
 *                                    decl: { property (lowercase, kebab-case), value (trimmed, !important removed), important,
 *                                            line, column, source: "stylesheet" | "style-block" | "css-template" | "js-object", start? }
 *   context         { filePath, report({ node?, decl?, offset?, line?, message, scale?, defectCount? }) }  -- the finding takes id, tier and level from meta
 *                   defectCount: for how many things with the defect the one finding stands, when a later change can add one to it.
 *                   element rules also get hasTextContent(node): true when the element renders non-whitespace text or a template expression (`{x}`,
 *                   `{{ x }}`, `{@html x}`) outside `aria-hidden="true"` descendants (a scanner without it answers true).
 *                   hasOpenContent(node, closedTags?): true when an element of the content can come from a place the file does not show (a component,
 *                   a slot, an include, `{children}`): ask it before you report that something is missing in an element. What is in
 *                   the elements whose tag matches the pattern `closedTags` does not count.
 *                   declaration rules also get { scales, matchScale(kind, value) }: scales is { colors, spacing, radii,
 *                   fontSizes, zIndex } (arrays of { name, px | srgb ... }) or null when the scanner has no repo scale;
 *                   matchScale returns { scaleClass, nearestToken?, scaleCandidates?, scaleDistance? | scaleDistancePx? } or null.
 *   rule.properties optional array of lowercase property names: the declaration surface only collects those (memory bound).
 *   rule.sources    optional array of decl sources the rule reads (default: DEFAULT_DECLARATION_SOURCES, which leaves out the
 *                   opt-in `css-template`). A scanner only runs, and counts as having evaluated, the rules whose sources it
 *                   feeds, so `dsaf-ignore` bookkeeping stays per scanner.
 *   rule.components optional `true`: the element handler also sees custom components and other non-native elements
 *                   (`node.isNative === false`; read `node.rawTag` for the name as written). Default: native elements only.
 *   meta.source     "custom" for project rules compiled from dsaf.config.json `customRules` (custom-rules.mjs); their
 *                   findings carry `source: "custom"`.
 */
export const DECLARATION_SOURCES = Object.freeze(["stylesheet", "style-block", "css-template", "js-object"]);
/** Sources of a declaration rule that does not list `sources`. `css-template` (CSS-in-JS tagged templates) is opt-in. */
export const DEFAULT_DECLARATION_SOURCES = Object.freeze(["stylesheet", "style-block", "js-object"]);
const ruleSourcesOf = (rule) => rule.sources || DEFAULT_DECLARATION_SOURCES;
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const META_KEYS = ["id", "tier", "defaultLevel", "shortDescription", "help", "basis", "standards", "rationale", "fixable", "maturity", "since"];
/** File domains a rule applies to (`meta.domains`, routed by `dsaf rules --for`; RULE_DOMAIN_META in ds-manifest.mjs). */
export const RULE_DOMAINS = Object.freeze(["tokens", "design-md", "css", "jsx", "html", "config"]);
/** Repository context a rule needs before `dsaf rules` lists it (`meta.requiresContext`, each flag `true`). */
export const RULE_CONTEXT_FLAGS = Object.freeze(["rtl", "semanticTokens", "dsComponents", "dsComponentsOrConfig", "modeS", "designMdOrDomain"]);
/**
 * Persona groups of mapFindingToPersonas (audit-pipeline.mjs), the values of `personaGroup`. A module rule that sets none is
 * routed by the start of its name (PERSONA_GROUP_BY_PREFIX in rule-registry.mjs).
 */
export const RULE_PERSONA_GROUPS = Object.freeze([
  "runtime", "tables", "language", "motion-media", "zoom", "forms", "a11y", "theme-runtime", "i18n-text", "regression", "brand",
  "craft", "design-md-contract", "keyboard", "overflow", "rtl", "color-token", "adoption", "stories", "governance", "token-drift", "motion",
]);
const SURFACES = ["element", "declaration"];
const REGISTRY = new Map();
const DEFINED_RULES = new WeakSet();

export function defineRule(rule) {
  const meta = rule && rule.meta;
  if (!meta || typeof rule.create !== "function") throw new Error("defineRule: expected { meta, create(context) }");
  if (!/^[a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/.test(String(meta.id))) throw new Error(`defineRule: invalid meta.id '${meta.id}' (expected '<namespace>/<kebab-name>')`);
  const missing = META_KEYS.filter((k) => meta[k] === undefined);
  if (missing.length > 0) throw new Error(`defineRule(${meta.id}): meta is missing ${missing.join(", ")}`);
  if (!["floor", "reflex", "finish"].includes(meta.tier)) throw new Error(`defineRule(${meta.id}): meta.tier must be floor, reflex or finish`);
  if (!["error", "warning", "note"].includes(meta.defaultLevel)) throw new Error(`defineRule(${meta.id}): meta.defaultLevel must be error, warning or note`);
  if (meta.domains !== undefined && (!Array.isArray(meta.domains) || meta.domains.length === 0 || meta.domains.some((d) => !RULE_DOMAINS.includes(d)) || new Set(meta.domains).size !== meta.domains.length)) {
    throw new Error(`defineRule(${meta.id}): meta.domains must be a non-empty array of distinct ${RULE_DOMAINS.join(", ")}`);
  }
  if (meta.requiresContext !== undefined) {
    const ctx = meta.requiresContext;
    if (!ctx || typeof ctx !== "object" || Array.isArray(ctx) || Object.keys(ctx).length === 0 || Object.entries(ctx).some(([k, v]) => !RULE_CONTEXT_FLAGS.includes(k) || v !== true)) {
      throw new Error(`defineRule(${meta.id}): meta.requiresContext must be an object of ${RULE_CONTEXT_FLAGS.join(", ")} set to true`);
    }
  }
  if (meta.personaGroup !== undefined && !RULE_PERSONA_GROUPS.includes(meta.personaGroup)) {
    throw new Error(`defineRule(${meta.id}): meta.personaGroup must be one of ${RULE_PERSONA_GROUPS.join(", ")}`);
  }
  if (rule.properties !== undefined && (!Array.isArray(rule.properties) || rule.properties.some((p) => typeof p !== "string" || p !== p.toLowerCase()))) {
    throw new Error(`defineRule(${meta.id}): properties must be an array of lowercase CSS property names`);
  }
  if (rule.sources !== undefined && (!Array.isArray(rule.sources) || rule.sources.some((x) => !DECLARATION_SOURCES.includes(x)))) {
    throw new Error(`defineRule(${meta.id}): sources must be an array of ${DECLARATION_SOURCES.join(", ")}`);
  }
  if (rule.components !== undefined && typeof rule.components !== "boolean") throw new Error(`defineRule(${meta.id}): components must be true or false`);
  const defined = Object.freeze({
    meta: Object.freeze({ ...meta }),
    create: rule.create,
    ...(rule.properties ? { properties: Object.freeze([...rule.properties]) } : {}),
    ...(rule.sources ? { sources: Object.freeze([...rule.sources]) } : {}),
    ...(rule.components ? { components: true } : {}),
  });
  DEFINED_RULES.add(defined);
  return defined;
}

/**
 * Every attribute of `node` with this base name. `class` and `style` can stand on one element twice, static and bound
 * (`class="card" :class="{ active }"`, also Angular), and both apply; `byBase` has only the bound one. Read them here.
 */
export function attrsOf(node, name) {
  if (/^(?:class|classname|style)$/.test(name) && node.attrs) return node.attrs.filter((a) => a.baseName === name);
  return node.byBase?.has(name) ? [node.byBase.get(name)] : [];
}

/** Static string value of a parsed attribute (`""` for a bare boolean attribute), or null when absent or dynamic. */
export function attrValue(attr) {
  if (!attr || attr.isDynamic) return null;
  if (attr.kind === "boolean") return "";
  if (attr.staticType === "string" || attr.staticType === "number" || attr.staticType === "boolean") return String(attr.staticVal);
  return null;
}

/** True when the attribute is dynamic or has a non-empty static value. */
export function attrHasValue(attr) {
  if (!attr) return false;
  if (attr.isDynamic) return true;
  if (attr.kind === "boolean" || attr.staticType === "nullish" || attr.staticVal === false) return false;
  return String(attr.staticVal ?? "").trim().length > 0;
}

/** True when the attribute is statically `true` (bare boolean attribute, `"true"`, or `{true}`). */
export function attrIsTrue(attr) {
  if (!attr) return false;
  if (attr.kind === "boolean") return true;
  if (attr.isDynamic) return false;
  if (attr.staticVal === true) return true;
  return typeof attr.staticVal === "string" && attr.staticVal.trim().toLowerCase() === "true";
}

export function registerRule(rule) {
  const defined = DEFINED_RULES.has(rule) ? rule : defineRule(rule);
  if (REGISTRY.has(defined.meta.id)) throw new Error(`registerRule: '${defined.meta.id}' is already registered`);
  REGISTRY.set(defined.meta.id, defined);
  return defined;
}

export function registeredRules() {
  return [...REGISTRY.values()];
}

/** Remove a registered rule by id (custom-rules.mjs swaps a project's custom rules in and out); true when it was registered. */
export function unregisterRule(id) {
  return REGISTRY.delete(id);
}

/**
 * Scanner side: one call per file. Returns `visit(node)` that runs every registered rule's `element` handler.
 * `host` is what only the scanner knows: { filePath, findings, lineOf(offset) }.
 */
export function elementVisitor(host) {
  const handlers = createHandlers("element", host);
  // A non-native node (custom component) reaches only the rules that opt in with `components: true`.
  return (node) => {
    const component = Boolean(node) && node.isNative === false;
    for (const handle of handlers) if (!component || handle.components) handle(node);
  };
}

/**
 * Scanner side of the declaration surface: one call per file. Returns `visit(decl)` that runs every registered rule's
 * `declaration` handler; `visit.ruleIds` lists the rules that have one (for unused-ignore bookkeeping).
 * `host` is { filePath, findings, lineOf(offset), sources?, scales?, matchScale?(kind, value), ruleFilter?(rule) }; `sources`
 * (default: all) names what this scanner feeds, and rules reading none of them are left out; `ruleFilter` narrows the run
 * to the rules it accepts (the edit-time stylesheet pass runs project custom rules only).
 */
export function declarationVisitor(host) {
  const ruleIds = [];
  const handlers = createHandlers("declaration", host, ruleIds);
  const visit = (decl) => {
    for (const handle of handlers) handle(decl);
  };
  visit.ruleIds = ruleIds;
  return visit;
}

/**
 * Union of `properties` of the rules that handle declarations (the scanner collects only those);
 * null when a declaration rule declares no `properties` (it wants every property).
 */
export function declarationPropertyFilter(sources = DECLARATION_SOURCES) {
  const out = new Set();
  const probe = { filePath: "", scales: null, matchScale: () => null, hasTextContent: () => true, hasOpenContent: () => true, report() {} };
  for (const rule of REGISTRY.values()) {
    if (!ruleSourcesOf(rule).some((x) => sources.includes(x))) continue;
    const created = rule.create(probe) || {};
    if (typeof created.declaration !== "function") continue;
    if (!rule.properties) return null;
    for (const p of rule.properties) out.add(p);
  }
  return out;
}

/**
 * Ids of the `rules` (default: registered) of `tier` that the per-file scan of `dsaf check` and `dsaf hook check` evaluates:
 * element rules, and declaration rules that read `js-object` (the token scan feeds the other sources). dsaf-hook.mjs adds
 * them to its evaluated-rule lists, so a `dsaf-ignore` of such a rule that waives nothing is reported as unused.
 */
export function fileScanRuleIds(tier, rules = registeredRules()) {
  const probe = { filePath: "", scales: null, matchScale: () => null, hasTextContent: () => true, hasOpenContent: () => true, report() {} };
  const out = [];
  for (const rule of rules) {
    if (rule.meta.tier !== tier) continue;
    const created = rule.create(probe) || {};
    const readsJsObjects = typeof created.declaration === "function" && (!rule.sources || rule.sources.includes("js-object"));
    if (typeof created.element === "function" || readsJsObjects) out.push(rule.meta.id);
  }
  return out;
}

const SCALE_FIELDS = ["scaleClass", "nearestToken", "scaleCandidates", "scaleDistance", "scaleDistancePx"];

function createHandlers(surface, host, ruleIds = []) {
  const handlers = [];
  const scales = host.scales ?? null;
  const matchScale = typeof host.matchScale === "function" ? host.matchScale : () => null;
  const hostSources = Array.isArray(host.sources) ? host.sources : DECLARATION_SOURCES;
  for (const rule of REGISTRY.values()) {
    const { id, tier, defaultLevel } = rule.meta;
    if (surface === "declaration" && !ruleSourcesOf(rule).some((x) => hostSources.includes(x))) continue;
    if (typeof host.ruleFilter === "function" && !host.ruleFilter(rule)) continue;
    const created = rule.create({
      filePath: host.filePath,
      scales,
      matchScale,
      hasTextContent: typeof host.hasTextContent === "function" ? host.hasTextContent : () => true,
      hasOpenContent: typeof host.hasOpenContent === "function" ? host.hasOpenContent : () => true,
      report(arg = {}) {
        const { node = null, decl = null, offset, line, message, scale, defectCount } = arg && typeof arg === "object" ? arg : {};
        const resolvedLine = Number.isInteger(line) && line >= 1
          ? line
          : decl && Number.isInteger(decl.line) && offset === undefined
          ? decl.line
          : host.lineOf(offset ?? (node ? node.start : decl ? decl.start ?? 0 : 0) ?? 0);
        const column = decl && line === undefined && offset === undefined ? decl.column : undefined;
        const finding = {
          file: host.filePath,
          line: resolvedLine,
          ...(column === undefined ? {} : { column }),
          ruleId: id,
          tier,
          severity: defaultLevel,
          message: String(message ?? id),
          ...(defectCount === undefined ? {} : { defectCount }),
          ...(rule.meta.source === "custom" ? { source: "custom" } : {}),
        };
        if (scale && typeof scale === "object") {
          for (const k of SCALE_FIELDS) if (scale[k] !== undefined) finding[k] = Array.isArray(scale[k]) ? [...scale[k]] : scale[k];
        }
        host.findings.push(finding);
      },
    }) || {};
    const unknown = Object.keys(created).filter((k) => !SURFACES.includes(k));
    if (unknown.length > 0) throw new Error(`rule ${id}: unknown handler '${unknown[0]}' (available: ${SURFACES.join(", ")})`);
    if (typeof created[surface] === "function") {
      const handle = created[surface];
      // A declaration rule only sees its own `properties` and `sources`: the scanner collects the union for all rules.
      const props = surface === "declaration" && rule.properties ? new Set(rule.properties) : null;
      const srcs = surface === "declaration" ? ruleSourcesOf(rule) : null;
      const wrapped = props || srcs ? (decl) => (!props || props.has(decl.property)) && (!srcs || srcs.includes(decl.source)) && handle(decl) : (x) => handle(x);
      if (surface === "element" && rule.components) wrapped.components = true;
      handlers.push(wrapped);
      ruleIds.push(id);
    }
  }
  return handlers;
}

async function runSelfTest() {
  const assert = (await import("node:assert/strict")).default;
  const meta = { id: "acme/no-foo", tier: "reflex", defaultLevel: "warning", shortDescription: "s", help: "h", basis: "best-practice", standards: [], rationale: "r", fixable: false, maturity: "experimental", since: "2026.12.1" };
  assert.throws(() => defineRule({ meta }), /expected \{ meta, create/);
  assert.throws(() => defineRule({ meta: { ...meta, id: "NoNamespace" }, create() {} }), /invalid meta\.id/);
  assert.throws(() => defineRule({ meta: { ...meta, rationale: undefined }, create() {} }), /missing rationale/);
  assert.throws(() => defineRule({ meta: { ...meta, tier: "blocker" }, create() {} }), /meta\.tier/);

  // Routing and persona fields are optional for defineRule and validated when present.
  assert.throws(() => defineRule({ meta: { ...meta, domains: [] }, create() {} }), /meta\.domains/);
  assert.throws(() => defineRule({ meta: { ...meta, domains: ["css", "scss"] }, create() {} }), /meta\.domains/);
  assert.throws(() => defineRule({ meta: { ...meta, domains: ["css", "css"] }, create() {} }), /meta\.domains/);
  assert.throws(() => defineRule({ meta: { ...meta, requiresContext: { rtl: false } }, create() {} }), /meta\.requiresContext/);
  assert.throws(() => defineRule({ meta: { ...meta, requiresContext: { darkMode: true } }, create() {} }), /meta\.requiresContext/);
  assert.throws(() => defineRule({ meta: { ...meta, personaGroup: "everyone" }, create() {} }), /meta\.personaGroup/);
  assert.equal(defineRule({ meta: { ...meta, domains: ["css"], requiresContext: { rtl: true }, personaGroup: "rtl" }, create() {} }).meta.personaGroup, "rtl");

  // Built-in rules are registered by rules/index.mjs. Their catalog entries are derived from meta (rule-registry.mjs --self-test).
  const { BUILTIN_RULES } = await import("./rules/index.mjs");
  assert.ok(BUILTIN_RULES.length >= 1);
  assert.deepEqual(registeredRules().map((r) => r.meta.id), BUILTIN_RULES.map((r) => r.meta.id));
  for (const rule of BUILTIN_RULES) assert.ok(Array.isArray(rule.meta.domains), `${rule.meta.id}: built-in rules declare meta.domains`);
  assert.throws(() => registerRule(BUILTIN_RULES[0]), /already registered/);
  assert.ok(fileScanRuleIds("floor").includes("dsaf/a11y-no-distracting-elements"));
  assert.deepEqual(fileScanRuleIds("reflex"), ["dsaf/style-object-color"], "only js-object declaration rules join the file scan's Reflex list");

  // A rule registered from outside takes part in the same visit; findings carry meta's id, tier and level.
  registerRule({ meta, create: (ctx) => ({ element: (node) => node.tag === "foo" && ctx.report({ node, message: `no <foo> in ${ctx.filePath}` }) }) });
  const findings = [];
  const visit = elementVisitor({ filePath: "a.html", findings, lineOf: (offset) => offset + 1 });
  for (const node of [{ tag: "p", start: 0 }, { tag: "marquee", start: 4 }, { tag: "foo", start: 9 }]) visit(node);
  assert.deepEqual(findings, [
    { file: "a.html", line: 5, ruleId: "dsaf/a11y-no-distracting-elements", tier: "floor", severity: "error", message: "Avoid distracting `<marquee>` element." },
    { file: "a.html", line: 10, ruleId: "acme/no-foo", tier: "reflex", severity: "warning", message: "no <foo> in a.html" },
  ]);
  registerRule({ meta: { ...meta, id: "acme/no-bar" }, create: () => ({ selector() {} }) });
  assert.throws(() => elementVisitor({ filePath: "a.html", findings: [], lineOf: () => 1 }), /unknown handler 'selector'/);
  REGISTRY.delete("acme/no-bar");
  assert.throws(() => defineRule({ meta, properties: ["Color"], create() {} }), /lowercase CSS property names/);

  // Declaration surface: handlers get the decl and the scale; report() takes the decl's line and copies scale fields.
  const declFindings = [];
  REGISTRY.set("acme/no-red", defineRule({
    meta: { ...meta, id: "acme/no-red" },
    properties: ["color"],
    create: (ctx) => ({
      declaration(decl) {
        if (decl.property !== "color" || decl.value !== "red") return;
        ctx.report({ decl, message: `red in ${ctx.filePath} (${ctx.scales ? ctx.scales.colors.length : "no"} colors)`, scale: ctx.matchScale("color", decl.value) });
      },
    }),
  }));
  assert.ok(declarationPropertyFilter().has("color"), "the filter is the union of the declaration rules' properties");
  REGISTRY.set("acme/any-prop", defineRule({ meta: { ...meta, id: "acme/any-prop" }, create: () => ({ declaration() {} }) }));
  assert.equal(declarationPropertyFilter(), null, "a declaration rule without properties widens the filter to every property");
  REGISTRY.delete("acme/any-prop");
  const visitDecl = declarationVisitor({
    filePath: "a.css",
    findings: declFindings,
    lineOf: () => 99,
    scales: { colors: [{ name: "--red" }] },
    matchScale: (kind, value) => ({ scaleClass: "exact", nearestToken: `--${value}`, scaleCandidates: ["--red"], ignored: 1 }),
  });
  assert.ok(visitDecl.ruleIds.includes("acme/no-red"));
  assert.ok(!visitDecl.ruleIds.includes("acme/no-foo"), "element-only rules are not declaration rules");
  visitDecl({ property: "color", value: "blue", line: 3, source: "stylesheet" });
  visitDecl({ property: "color", value: "red", line: 4, source: "stylesheet" });
  const mine = declFindings.filter((f) => f.ruleId === "acme/no-red");
  assert.deepEqual(mine, [{ file: "a.css", line: 4, ruleId: "acme/no-red", tier: "reflex", severity: "warning", message: "red in a.css (1 colors)", scaleClass: "exact", nearestToken: "--red", scaleCandidates: ["--red"] }]);
  const noScale = [];
  declarationVisitor({ filePath: "b.ts", findings: noScale, lineOf: (o) => o + 1 })({ property: "color", value: "red", start: 6, source: "js-object" });
  // Without a scale (the file scan) the context says so, matchScale returns null, and a decl without a line uses lineOf(start).
  assert.deepEqual(noScale.filter((f) => f.ruleId === "acme/no-red").map((f) => [f.line, f.message, f.scaleClass]), [[7, "red in b.ts (no colors)", undefined]]);
  REGISTRY.delete("acme/no-red");
  assert.throws(() => defineRule({ meta, sources: ["css"], create() {} }), /sources must be/);
  REGISTRY.set("acme/js-only", defineRule({ meta: { ...meta, id: "acme/js-only" }, properties: ["mask-type"], sources: ["js-object"], create: (ctx) => ({ declaration: (d) => ctx.report({ decl: d, message: d.source }) }) }));
  assert.ok(!declarationPropertyFilter(["stylesheet"]).has("mask-type"), "a stylesheet scanner does not collect properties only js-object rules read");
  const jsOnly = [];
  const cssVisit = declarationVisitor({ filePath: "a.css", findings: jsOnly, lineOf: () => 1, sources: ["stylesheet", "style-block"] });
  assert.ok(!cssVisit.ruleIds.includes("acme/js-only"), "a scanner that does not feed a rule's sources has not evaluated it");
  const jsVisit = declarationVisitor({ filePath: "a.ts", findings: jsOnly, lineOf: () => 1 });
  jsVisit({ property: "mask-type", value: "x", line: 2, source: "stylesheet" });
  jsVisit({ property: "color", value: "x", line: 4, source: "js-object" }); // not in the rule's properties
  jsVisit({ property: "mask-type", value: "x", line: 3, source: "js-object" });
  assert.deepEqual(jsOnly.filter((f) => f.ruleId === "acme/js-only").map((f) => [f.line, f.message]), [[3, "js-object"]]);
  // css-template is opt-in: a rule without `sources` is not fed CSS-in-JS template declarations; one that lists it is.
  REGISTRY.set("acme/any-source", defineRule({ meta: { ...meta, id: "acme/any-source" }, properties: ["mask-type"], create: (ctx) => ({ declaration: (d) => ctx.report({ decl: d, message: d.source }) }) }));
  REGISTRY.set("acme/tpl", defineRule({ meta: { ...meta, id: "acme/tpl" }, properties: ["mask-type"], sources: ["css-template"], create: (ctx) => ({ declaration: (d) => ctx.report({ decl: d, message: d.source }) }) }));
  const tplFindings = [];
  const tplVisit = declarationVisitor({ filePath: "s.tsx", findings: tplFindings, lineOf: () => 1, sources: ["css-template"] });
  assert.ok(tplVisit.ruleIds.includes("acme/tpl") && !tplVisit.ruleIds.includes("acme/any-source"), "only rules that list css-template are run on templates");
  tplVisit({ property: "mask-type", value: "x", line: 2, source: "css-template" });
  assert.deepEqual(tplFindings.map((f) => f.ruleId), ["acme/tpl"]);
  assert.ok(declarationPropertyFilter(["css-template"]).has("mask-type"));
  REGISTRY.delete("acme/any-source");
  REGISTRY.delete("acme/tpl");
  REGISTRY.delete("acme/js-only");
  assert.throws(
    () => registerRule(Object.freeze({ meta: Object.freeze({ ...meta, id: "InvalidRuleId", tier: "bogus" }), create: () => ({}) })),
    /invalid meta\.id/,
    "Arbitrary frozen objects must not bypass defineRule validation"
  );

  // End to end through the real scanner: the migrated rule still fires from its own file.
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  REGISTRY.delete("acme/no-bar");
  REGISTRY.set("acme/report-default", defineRule({ meta: { ...meta, id: "acme/report-default" }, create: (ctx) => ({ element: () => ctx.report() }) }));
  const defFindings = [];
  elementVisitor({ filePath: "a.html", findings: defFindings, lineOf: (o) => o + 1 })({ tag: "div", start: 7 });
  assert.equal(defFindings.find((f) => f.ruleId === "acme/report-default")?.line, 1);
  REGISTRY.delete("acme/report-default");

  // Attribute helpers and the element context's hasTextContent (the scanner's answer, or true without one).
  const str = (v) => ({ kind: "string", isDynamic: false, isStatic: true, staticType: "string", staticVal: v, offset: 0 });
  const dyn = { kind: "expr", isDynamic: true, isStatic: false, expr: "x", offset: 0 };
  assert.deepEqual([attrValue(str(" en ")), attrValue({ kind: "boolean", staticVal: true }), attrValue(dyn), attrValue(undefined)], [" en ", "", null, null]);
  assert.deepEqual([attrHasValue(str("  ")), attrHasValue(str("x")), attrHasValue(dyn), attrHasValue(null)], [false, true, true, false]);
  assert.deepEqual([attrIsTrue(str("TRUE")), attrIsTrue(str("false")), attrIsTrue({ kind: "boolean" }), attrIsTrue(dyn)], [true, false, true, false]);
  const seenText = [];
  REGISTRY.set("acme/text", defineRule({ meta: { ...meta, id: "acme/text" }, create: (ctx) => ({ element: (n) => seenText.push(ctx.hasTextContent(n)) }) }));
  elementVisitor({ filePath: "a.html", findings: [], lineOf: () => 1, hasTextContent: (n) => n.tag === "p" })({ tag: "h2", start: 0 });
  elementVisitor({ filePath: "a.html", findings: [], lineOf: () => 1 })({ tag: "h2", start: 0 });
  assert.deepEqual(seenText, [false, true]);
  REGISTRY.delete("acme/text");

  // components: true lets a rule see non-native elements; source "custom" marks findings; ruleFilter narrows a run.
  const compSeen = [];
  REGISTRY.set("acme/comp", defineRule({ meta: { ...meta, id: "acme/comp", source: "custom" }, components: true, create: (ctx) => ({ element: (n) => { compSeen.push(`comp:${n.rawTag || n.tag}`); ctx.report({ node: n, message: "c" }); } }) }));
  REGISTRY.set("acme/native", defineRule({ meta: { ...meta, id: "acme/native" }, create: () => ({ element: (n) => compSeen.push(`native:${n.rawTag || n.tag}`) }) }));
  const compFindings = [];
  const visitComp = elementVisitor({ filePath: "a.tsx", findings: compFindings, lineOf: () => 1, ruleFilter: (r) => r.meta.id.startsWith("acme/") });
  visitComp({ tag: "icon", rawTag: "Icon", isNative: false, start: 0 });
  visitComp({ tag: "p", isNative: true, start: 0 });
  assert.deepEqual(compSeen, ["comp:Icon", "comp:p", "native:p"], "only components: true rules see custom components");
  assert.ok(compFindings.filter((f) => f.ruleId === "acme/comp").every((f) => f.source === "custom"));
  assert.ok(!findings.some((f) => "source" in f), "findings of other rules carry no source");
  assert.throws(() => defineRule({ meta, components: "yes", create() {} }), /components must be true or false/);
  const filtered = elementVisitor({ filePath: "a.tsx", findings: [], lineOf: () => 1, ruleFilter: (r) => r.meta.id === "acme/native" });
  compSeen.length = 0;
  filtered({ tag: "p", isNative: true, start: 0 });
  assert.deepEqual(compSeen, ["native:p"], "ruleFilter runs only the accepted rules");
  assert.equal(unregisterRule("acme/comp"), true);
  assert.equal(unregisterRule("acme/comp"), false);
  REGISTRY.delete("acme/native");
  const { checkFile } = await import("./dsaf-hook.mjs");
  const dir = mkdtempSync(join(tmpdir(), "dsaf-rule-api-"));
  try {
    const file = join(dir, "a.html");
    writeFileSync(file, '<!doctype html>\n<html lang="en"><head><title>t</title></head><body><main>\n<marquee>hi</marquee>\n<foo>x</foo></main></body></html>\n');
    const got = checkFile(file, { tier: "all" }).active.filter((f) => /no-distracting|acme\//.test(f.ruleId)).map((f) => `${f.ruleId}:${f.line}:${f.tier}`);
    assert.deepEqual(got.sort(), ["acme/no-foo:4:reflex", "dsaf/a11y-no-distracting-elements:3:floor"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`RULE_API_SELF_TEST_PASSED (${BUILTIN_RULES.length} rule file(s), surfaces: ${SURFACES.join(", ")})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // No top-level await: the self-test imports modules that import this one.
  if (process.argv.includes("--self-test")) {
    runSelfTest().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  }
  else console.log("Usage: node skill/scripts/rule-api.mjs --self-test\nLibrary: defineRule, registerRule, registeredRules, fileScanRuleIds, elementVisitor, declarationVisitor, declarationPropertyFilter, attrValue, attrHasValue, attrIsTrue (docs/writing-a-rule.md).");
}
