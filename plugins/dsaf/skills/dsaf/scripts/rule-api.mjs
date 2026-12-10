#!/usr/bin/env node
/**
 * DSAF rule interface (roadmap E5): `defineRule({ meta, create })` and the registry the static scanner consults.
 * New rules, and rules touched from 0.19 on, live one per file in skill/scripts/rules/ (docs/writing-a-rule.md).
 * The older rules are still inline branches in dsaf-hook.mjs and move here one at a time.
 *
 *   meta            the RULE_CATALOG + RULE_METADATA shape: id, tier, defaultLevel, shortDescription, help,
 *                   basis, standards, rationale, fixable, maturity, since
 *   create(context) returns handlers by scan surface. Surfaces wired today:
 *                     element(node)  once per native HTML element (HTML, JSX, Vue/Svelte templates), in document order
 *                                    (custom components and raw <script> contents are skipped).
 *                                    node: { tag, byBase: Map<attribute base name, attr>, start, isNative, hasSpread, notRendered }
 *   context         { filePath, report({ node?, offset?, message }) }  -- the finding takes id, tier and level from meta
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const META_KEYS = ["id", "tier", "defaultLevel", "shortDescription", "help", "basis", "standards", "rationale", "fixable", "maturity", "since"];
const SURFACES = ["element"];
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
  const defined = Object.freeze({ meta: Object.freeze({ ...meta }), create: rule.create });
  DEFINED_RULES.add(defined);
  return defined;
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

/**
 * Scanner side: one call per file. Returns `visit(node)` that runs every registered rule's `element` handler.
 * `host` is what only the scanner knows: { filePath, findings, lineOf(offset) }.
 */
export function elementVisitor(host) {
  const handlers = [];
  for (const rule of REGISTRY.values()) {
    const { id, tier, defaultLevel } = rule.meta;
    const created = rule.create({
      filePath: host.filePath,
      report(arg = {}) {
        const { node = null, offset, message } = arg && typeof arg === "object" ? arg : {};
        const resolvedOffset = offset ?? (node ? node.start : 0) ?? 0;
        host.findings.push({
          file: host.filePath,
          line: host.lineOf(resolvedOffset),
          ruleId: id,
          tier,
          severity: defaultLevel,
          message: String(message ?? id),
        });
      },
    }) || {};
    const unknown = Object.keys(created).filter((k) => !SURFACES.includes(k));
    if (unknown.length > 0) throw new Error(`rule ${id}: unknown handler '${unknown[0]}' (available: ${SURFACES.join(", ")})`);
    if (typeof created.element === "function") handlers.push(created.element);
  }
  return (node) => {
    for (const handle of handlers) handle(node);
  };
}

async function runSelfTest() {
  const assert = (await import("node:assert/strict")).default;
  const meta = { id: "acme/no-foo", tier: "reflex", defaultLevel: "warning", shortDescription: "s", help: "h", basis: "best-practice", standards: [], rationale: "r", fixable: false, maturity: "experimental", since: "2026.12.1" };
  assert.throws(() => defineRule({ meta }), /expected \{ meta, create/);
  assert.throws(() => defineRule({ meta: { ...meta, id: "NoNamespace" }, create() {} }), /invalid meta\.id/);
  assert.throws(() => defineRule({ meta: { ...meta, rationale: undefined }, create() {} }), /missing rationale/);
  assert.throws(() => defineRule({ meta: { ...meta, tier: "blocker" }, create() {} }), /meta\.tier/);

  // Built-in rules are registered by rules/index.mjs, and their meta must equal the catalogue entry (docs and SARIF read the catalogue).
  const { BUILTIN_RULES } = await import("./rules/index.mjs");
  const { RULE_CATALOG } = await import("./ci-report.mjs");
  assert.ok(BUILTIN_RULES.length >= 1);
  assert.deepEqual(registeredRules().map((r) => r.meta.id), BUILTIN_RULES.map((r) => r.meta.id));
  for (const rule of BUILTIN_RULES) {
    const entry = RULE_CATALOG[rule.meta.id];
    assert.ok(entry, `${rule.meta.id} is not in RULE_CATALOG`);
    for (const key of META_KEYS) assert.deepEqual(rule.meta[key], entry[key], `${rule.meta.id}: meta.${key} differs from RULE_CATALOG / RULE_METADATA`);
  }
  assert.throws(() => registerRule(BUILTIN_RULES[0]), /already registered/);

  // A rule registered from outside takes part in the same visit; findings carry meta's id, tier and level.
  registerRule({ meta, create: (ctx) => ({ element: (node) => node.tag === "foo" && ctx.report({ node, message: `no <foo> in ${ctx.filePath}` }) }) });
  const findings = [];
  const visit = elementVisitor({ filePath: "a.html", findings, lineOf: (offset) => offset + 1 });
  for (const node of [{ tag: "p", start: 0 }, { tag: "marquee", start: 4 }, { tag: "foo", start: 9 }]) visit(node);
  assert.deepEqual(findings, [
    { file: "a.html", line: 5, ruleId: "dsaf/a11y-no-distracting-elements", tier: "floor", severity: "error", message: "Avoid distracting `<marquee>` element." },
    { file: "a.html", line: 10, ruleId: "acme/no-foo", tier: "reflex", severity: "warning", message: "no <foo> in a.html" },
  ]);
  registerRule({ meta: { ...meta, id: "acme/no-bar" }, create: () => ({ declaration() {} }) });
  assert.throws(() => elementVisitor({ filePath: "a.html", findings: [], lineOf: () => 1 }), /unknown handler 'declaration'/);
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
  else console.log("Usage: node skill/scripts/rule-api.mjs --self-test\nLibrary: defineRule, registerRule, registeredRules, elementVisitor (docs/writing-a-rule.md).");
}
