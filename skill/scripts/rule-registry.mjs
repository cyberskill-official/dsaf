#!/usr/bin/env node
/**
 * Built-in module rules as catalog entries (docs/writing-a-rule.md).
 *
 * A rule written with defineRule() in skill/scripts/rules/ and listed in rules/index.mjs is the single source of its
 * catalog entries. The catalogs build them from `meta` when they load:
 *   RULE_CATALOG      (ci-report.mjs)      id, tier, defaultLevel, shortDescription, help
 *   RULE_METADATA     (rule-metadata.mjs)  basis, standards, rationale, fixable, maturity, since (and stableSince, when set)
 *   RULE_DOMAIN_META  (ds-manifest.mjs)    domains, requiresContext
 *   persona groups    (audit-pipeline.mjs) personaGroup, when no rule-id pattern decides it
 *   evaluated rules   (dsaf-hook.mjs)      element rules and js-object declaration rules (fileScanRuleIds in rule-api.mjs)
 * Legacy inline rules keep their hand-written entries in those catalogs; a module rule must not have one
 * (mergeModuleEntries throws, so the catalogs fail to load).
 */
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BUILTIN_RULES } from "./rules/index.mjs";

/** The registered built-in module rules, in registration order (the same array as rules/index.mjs exports). */
export const MODULE_RULES = BUILTIN_RULES;

export const CATALOG_FIELDS = Object.freeze(["id", "tier", "defaultLevel", "shortDescription", "help"]);
export const METADATA_FIELDS = Object.freeze(["basis", "standards", "rationale", "fixable", "maturity", "since"]);

const copy = (value) => (Array.isArray(value) ? value.map(copy) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copy(v)])) : value);
const pick = (meta, fields) => Object.fromEntries(fields.map((k) => [k, copy(meta[k])]));

/** RULE_CATALOG entry of a module rule (a fresh, mutable object). */
export const catalogEntryOf = (rule) => pick(rule.meta, CATALOG_FIELDS);
/** RULE_METADATA entry of a module rule: the required fields, plus `stableSince` when the rule declares it. */
export const metadataEntryOf = (rule) => ({ ...pick(rule.meta, METADATA_FIELDS), ...(rule.meta.stableSince !== undefined ? { stableSince: rule.meta.stableSince } : {}) });

/**
 * `stableSince` is the release that made a rule stable, for a rule that shipped as experimental in `since`. It is what
 * `--rule-set` compares (ruleIsNewerThan in ci-report.mjs), so a rule that could not block in the pinned release does
 * not start to block when a later release promotes it. A rule that was stable in its first release has none.
 * Throws on a value that would make a pin compare the wrong release; rule-metadata.mjs calls it for every entry on load.
 */
export function checkStableSince(id, meta) {
  if (meta.stableSince === undefined) return;
  const release = /^(\d+)\.(\d+)\.(\d+)$/;
  const stable = release.exec(String(meta.stableSince));
  const since = release.exec(String(meta.since));
  if (!stable || !since) throw new Error(`${id}: stableSince '${meta.stableSince}' and since '${meta.since}' must both be a release such as 2026.12.1`);
  if (meta.maturity !== "stable") throw new Error(`${id}: stableSince is set but maturity is '${meta.maturity}'; set it in the release that changes maturity to "stable"`);
  const later = [1, 2, 3].map((i) => Number(stable[i]) - Number(since[i])).find((d) => d !== 0) ?? 0;
  if (later <= 0) throw new Error(`${id}: stableSince ${meta.stableSince} must be a later release than since ${meta.since} (a rule that was stable in its first release has no stableSince)`);
}
/** RULE_DOMAIN_META entry of a module rule; built-in rules must declare meta.domains. */
export function domainEntryOf(rule) {
  const { id, domains, requiresContext } = rule.meta;
  if (!Array.isArray(domains)) throw new Error(`${id}: built-in rules must declare meta.domains (docs/writing-a-rule.md)`);
  return { domains: [...domains], ...(requiresContext ? { requiresContext: { ...requiresContext } } : {}) };
}

/**
 * Where the module rules that predate this registry sit among the legacy entries, as [id, id it follows]. The catalogs
 * keep insertion order (llms-full.txt and the exported RULE_CATALOG list rules in it), so this frozen history keeps
 * that order stable. A new module rule needs no entry here: it follows the legacy entries, in registration order.
 */
const PLACEMENT = [
  ["dsaf/named-color", "dsaf/tailwind-theme-contract"],
  ["dsaf/off-scale-font-size", "dsaf/named-color"],
  ["dsaf/off-scale-spacing", "dsaf/off-scale-font-size"],
  ["dsaf/off-scale-z-index", "dsaf/off-scale-spacing"],
  ["dsaf/style-object-color", "dsaf/off-scale-z-index"],
  ["dsaf/a11y-no-distracting-elements", "dsaf/a11y-aria-hidden-focus"],
  ["dsaf/a11y-html-lang-valid", "dsaf/a11y-heading-order"],
  ["dsaf/a11y-meta-viewport", "dsaf/a11y-html-lang-valid"],
  ["dsaf/a11y-meta-refresh", "dsaf/a11y-meta-viewport"],
  ["dsaf/a11y-heading-has-content", "dsaf/a11y-meta-refresh"],
  ["dsaf/a11y-mouse-events-have-key-events", "dsaf/a11y-heading-has-content"],
  ["dsaf/a11y-area-alt", "dsaf/a11y-mouse-events-have-key-events"],
  ["dsaf/a11y-role-img-name", "dsaf/a11y-area-alt"],
  ["dsaf/a11y-aria-allowed-attr", "dsaf/a11y-role-img-name"],
  ["dsaf/a11y-object-alt", "dsaf/a11y-aria-allowed-attr"],
  ["dsaf/a11y-listitem", "dsaf/a11y-object-alt"],
  ["dsaf/a11y-td-headers-attr", "dsaf/a11y-listitem"],
  ["dsaf/a11y-aria-hidden-body", "dsaf/a11y-td-headers-attr"],
];

/**
 * `legacy` (hand-written entries keyed by rule id) plus `entryOf(rule)` for every module rule, as a new object.
 * Throws when a module rule also has a hand-written entry or two module rules share an id.
 */
export function mergeModuleEntries(legacy, rules, entryOf, catalogName) {
  const byId = new Map();
  for (const rule of rules) {
    const id = rule.meta.id;
    if (Object.hasOwn(legacy, id)) throw new Error(`${catalogName}: ${id} is a module rule and also has a hand-written entry; delete the hand-written entry (the module's meta is the source)`);
    if (byId.has(id)) throw new Error(`${catalogName}: module rule ${id} is registered twice`);
    byId.set(id, rule);
  }
  const order = Object.keys(legacy);
  const placed = new Set();
  for (const [id, after] of PLACEMENT) {
    if (!byId.has(id)) continue;
    const at = order.indexOf(after);
    order.splice(at < 0 ? order.length : at + 1, 0, id);
    placed.add(id);
  }
  for (const id of byId.keys()) if (!placed.has(id)) order.push(id);
  return Object.fromEntries(order.map((id) => [id, byId.has(id) ? entryOf(byId.get(id)) : legacy[id]]));
}

/**
 * Project custom rules (custom-rules.mjs, `customRules` in dsaf.config.json) join the loaded catalogs at run time, so SARIF,
 * the gate profile, waivers, `dsaf rules` and personas treat them like built-in rules. Each catalog module attaches its
 * catalog object once at load with the function that builds a custom rule's entry; setCustomCatalogRules() then adds the
 * active custom rules' entries and removes the ones it added before. With no custom rule active nothing is added, so the
 * catalogs (and everything generated from them) are exactly the built-in ones.
 */
const CUSTOM_SINKS = [];
let ACTIVE_CUSTOM = [];

export function attachCustomCatalog(catalog, entryOf) {
  CUSTOM_SINKS.push({ catalog, entryOf });
  for (const rule of ACTIVE_CUSTOM) catalog[rule.meta.id] = entryOf(rule);
}

/** Replace the active custom rules in every attached catalog. Custom ids never shadow a catalog entry they did not add. */
export function setCustomCatalogRules(rules) {
  const previous = new Set(ACTIVE_CUSTOM.map((r) => r.meta.id));
  for (const { catalog } of CUSTOM_SINKS) for (const id of previous) delete catalog[id];
  for (const rule of rules) {
    for (const { catalog } of CUSTOM_SINKS) {
      if (Object.hasOwn(catalog, rule.meta.id)) throw new Error(`custom rule ${rule.meta.id} collides with a built-in rule id`);
    }
  }
  ACTIVE_CUSTOM = [...rules];
  for (const { catalog, entryOf } of CUSTOM_SINKS) for (const rule of ACTIVE_CUSTOM) catalog[rule.meta.id] = entryOf(rule);
}

/** The active custom rules (defined rule objects), in declaration order. */
export function activeCustomCatalogRules() {
  return [...ACTIVE_CUSTOM];
}

/** Catalog entry fields of a custom rule: the module entry plus `source: "custom"` and its own help URI. */
export function customCatalogEntryOf(rule) {
  return { ...catalogEntryOf(rule), ...metadataEntryOf(rule), helpUri: rule.meta.helpUri, source: "custom" };
}

/**
 * Self-test: registers a synthetic module rule before the catalogs load and checks that every derived catalog
 * (and the consumers that read them) picks it up exactly once, with no hand-written entry for any module rule.
 */
async function runSelfTest() {
  const assert = (await import("node:assert/strict")).default;
  const { defineRule, fileScanRuleIds, registerRule, registeredRules } = await import("./rule-api.mjs");
  const realIds = MODULE_RULES.map((r) => r.meta.id);
  assert.ok(realIds.length >= 1);
  assert.deepEqual(registeredRules().map((r) => r.meta.id), realIds, "rules/index.mjs registers exactly BUILTIN_RULES");
  assert.deepEqual(PLACEMENT.map(([id]) => id).filter((id) => !realIds.includes(id)), [], "PLACEMENT names a rule that is not registered");

  // A synthetic Floor element rule and a Reflex js-object declaration rule, registered like rules/index.mjs does.
  const synthetic = defineRule({
    meta: {
      id: "dsaf/zz-synthetic-floor",
      tier: "floor",
      defaultLevel: "error",
      shortDescription: "Synthetic <kbd> element.",
      help: "Remove <kbd>.",
      basis: "wcag-failure",
      standards: [{ spec: "WCAG 2.2", sc: "2.2.2", level: "A" }],
      rationale: "Self-test rule.",
      fixable: false,
      maturity: "experimental",
      since: "2026.12.5",
      domains: ["jsx", "html"],
      requiresContext: { modeS: true },
      personaGroup: "zoom",
    },
    create: (ctx) => ({ element: (node) => node.tag === "kbd" && ctx.report({ node, message: "synthetic" }) }),
  });
  const syntheticDecl = defineRule({
    meta: { ...synthetic.meta, id: "dsaf/zz-synthetic-decl", tier: "reflex", defaultLevel: "warning", basis: "design-system", standards: [], domains: ["jsx"], requiresContext: undefined, personaGroup: undefined },
    properties: ["color"],
    sources: ["js-object"],
    create: () => ({ declaration() {} }),
  });
  for (const rule of [synthetic, syntheticDecl]) {
    MODULE_RULES.push(rule);
    registerRule(rule);
  }
  const ids = MODULE_RULES.map((r) => r.meta.id);

  const { LEGACY_RULE_CATALOG, RULE_CATALOG, applyGateProfile, formatSarif, parseRuleSet, ruleIsNewerThan } = await import("./ci-report.mjs");
  const { LEGACY_RULE_METADATA, RULE_METADATA, ruleHelpUri } = await import("./rule-metadata.mjs");
  const { LEGACY_RULE_DOMAIN_META, RULE_DOMAIN_META } = await import("./ds-manifest.mjs");
  const { mapFindingToPersonas } = await import("./audit-pipeline.mjs");

  for (const [name, legacy, merged] of [["RULE_CATALOG", LEGACY_RULE_CATALOG, RULE_CATALOG], ["RULE_METADATA", LEGACY_RULE_METADATA, RULE_METADATA], ["RULE_DOMAIN_META", LEGACY_RULE_DOMAIN_META, RULE_DOMAIN_META]]) {
    assert.deepEqual(ids.filter((id) => Object.hasOwn(legacy, id)), [], `${name}: module rules with a hand-written entry`);
    const keys = Object.keys(merged);
    assert.equal(keys.length, new Set(keys).size);
    assert.equal(keys.length, Object.keys(legacy).length + ids.length, `${name}: legacy entries plus each module rule once`);
    assert.deepEqual(keys.slice(-2), ["dsaf/zz-synthetic-floor", "dsaf/zz-synthetic-decl"], `${name}: new module rules follow the legacy entries`);
    assert.throws(() => mergeModuleEntries({ ...legacy, [ids[0]]: {} }, MODULE_RULES, () => ({}), name), /also has a hand-written entry/);
  }
  assert.throws(() => mergeModuleEntries({}, [synthetic, synthetic], catalogEntryOf, "X"), /registered twice/);
  assert.throws(() => domainEntryOf({ meta: { id: "dsaf/x" } }), /must declare meta\.domains/);

  // Every module rule: the catalog entry is its meta (plus the derived helpUri), field for field and in catalog key order.
  for (const rule of MODULE_RULES) {
    const { id } = rule.meta;
    const entry = RULE_CATALOG[id];
    assert.deepEqual(Object.keys(entry), [...CATALOG_FIELDS, ...METADATA_FIELDS, "helpUri"], `${id}: catalog key order`);
    for (const k of [...CATALOG_FIELDS, ...METADATA_FIELDS]) assert.deepEqual(entry[k], rule.meta[k], `${id}: RULE_CATALOG.${k}`);
    assert.equal(entry.helpUri, ruleHelpUri(id));
    assert.deepEqual(RULE_METADATA[id], metadataEntryOf(rule));
    assert.deepEqual(RULE_DOMAIN_META[id], domainEntryOf(rule));
  }
  assert.deepEqual(RULE_DOMAIN_META["dsaf/zz-synthetic-floor"], { domains: ["jsx", "html"], requiresContext: { modeS: true } });
  assert.notEqual(RULE_CATALOG["dsaf/zz-synthetic-floor"].standards, synthetic.meta.standards, "catalog entries are copies, not the frozen meta");

  // R14-release-3: stableSince. Far-future releases: scripts/bump-version.mjs rewrites the current version wherever it appears.
  const base = { maturity: "stable", since: "2031.5.3" };
  assert.doesNotThrow(() => checkStableSince("dsaf/x", base));
  assert.doesNotThrow(() => checkStableSince("dsaf/x", { ...base, stableSince: "2031.7.1" }));
  assert.doesNotThrow(() => checkStableSince("dsaf/x", { ...base, stableSince: "2031.5.10" }), "releases compare as numbers, part by part");
  assert.throws(() => checkStableSince("dsaf/x", { ...base, maturity: "experimental", stableSince: "2031.7.1" }), /maturity is 'experimental'/);
  assert.throws(() => checkStableSince("dsaf/x", { ...base, stableSince: "2031.7" }), /must both be a release/);
  assert.throws(() => checkStableSince("dsaf/x", { ...base, stableSince: "2031.5.3" }), /must be a later release/);
  assert.throws(() => checkStableSince("dsaf/x", { ...base, stableSince: "2031.4.9" }), /must be a later release/);
  for (const [id, meta] of Object.entries(RULE_METADATA)) assert.doesNotThrow(() => checkStableSince(id, meta), `${id}: stableSince`);
  assert.deepEqual(Object.keys(metadataEntryOf({ meta: { ...synthetic.meta, ...base, stableSince: "2031.7.1" } })), [...METADATA_FIELDS, "stableSince"]);
  // A rule that shipped experimental in 2031.5.3 and became stable in 2031.7.1 could not block under a 2031.6 pin when
  // that pin was written (outside --profile strict), so the release that promotes it must not make it block there.
  const promoted = RULE_CATALOG["dsaf/zz-synthetic-floor"];
  const promotedBefore = { maturity: promoted.maturity, since: promoted.since };
  try {
    Object.assign(promoted, base, { stableSince: "2031.7.1" });
    const finding = { ruleId: promoted.id, tier: "floor", severity: "error", file: "a.html", line: 1, message: "synthetic" };
    const tierUnder = (profile, ruleSet) => applyGateProfile([finding], profile, { ruleSet })[0].tier;
    for (const pin of ["2031.5", "2031.6", "2031.7.0"]) assert.equal(tierUnder("wcag22-aa", pin), "finish", `promoted in 2031.7.1: must not block under --rule-set ${pin}`);
    for (const pin of ["2031.7", "2031.7.1", "2031.8"]) assert.equal(tierUnder("wcag22-aa", pin), "floor", `promoted in 2031.7.1: blocks under --rule-set ${pin}`);
    // --profile strict blocked on the rule from 2031.5.3, while it was experimental: a pin keeps that too.
    for (const pin of ["2031.5", "2031.6"]) assert.equal(tierUnder("strict", pin), "floor", `strict blocked on it since 2031.5.3: still blocks under --rule-set ${pin}`);
    assert.equal(tierUnder("strict", "2031.5.2"), "finish");
    assert.equal(ruleIsNewerThan(promoted.id, parseRuleSet("2031.6")), true);
    assert.equal(ruleIsNewerThan(promoted.id, parseRuleSet("2031.6"), "strict"), false);
    delete promoted.stableSince;
    assert.equal(tierUnder("wcag22-aa", "2031.6"), "floor", "without stableSince the pin compares since, as before");
  } finally {
    delete promoted.stableSince;
    Object.assign(promoted, promotedBefore);
  }

  // SARIF reads the derived catalog: the rule descriptor carries the module's text and help URI.
  const sarif = formatSarif([{ ruleId: "dsaf/zz-synthetic-floor", tier: "floor", severity: "error", file: "a.html", line: 1, message: "synthetic" }]);
  const descriptor = sarif.runs[0].tool.driver.rules.find((r) => r.id === "dsaf/zz-synthetic-floor");
  assert.equal(descriptor?.shortDescription?.text, "Synthetic <kbd> element.");
  assert.equal(descriptor?.helpUri, ruleHelpUri("dsaf/zz-synthetic-floor"));

  // Persona routing: meta.personaGroup decides the group ("zoom" has no rule-id pattern of its own).
  const personas = [{ id: "P-zoom", axis: "low-vision" }, { id: "P-token", axis: "token drift" }];
  assert.deepEqual(mapFindingToPersonas({ ruleId: "dsaf/zz-synthetic-floor" }, personas), ["P-zoom"]);
  assert.deepEqual(mapFindingToPersonas({ ruleId: "dsaf/a11y-meta-viewport" }, personas), ["P-zoom"]);

  // The edit-time scan runs it and reports it at its tier.
  const { checkFile } = await import("./dsaf-hook.mjs");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "dsaf-rule-registry-"));
  try {
    const file = join(dir, "a.html");
    writeFileSync(file, '<!doctype html>\n<html lang="en"><head><title>t</title></head><body><main>\n<p>Press <kbd>K</kbd></p></main></body></html>\n');
    const got = checkFile(file, { tier: "all" }).active.filter((f) => f.ruleId.startsWith("dsaf/zz-")).map((f) => `${f.ruleId}:${f.line}:${f.tier}`);
    assert.deepEqual(got, ["dsaf/zz-synthetic-floor:3:floor"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Edit-time evaluation lists: the element rule is a Floor rule of the file scan, the js-object rule a Reflex one.
  assert.ok(fileScanRuleIds("floor").includes("dsaf/zz-synthetic-floor"));
  assert.ok(fileScanRuleIds("reflex").includes("dsaf/zz-synthetic-decl"));
  assert.ok(!fileScanRuleIds("reflex").includes("dsaf/named-color"), "stylesheet-only declaration rules belong to the token scan");

  // The rule reference and the documented counts are generated from the same catalog (repository checkout only).
  const docsGen = resolve(fileURLToPath(import.meta.url), "../../../scripts/generate-rule-docs.mjs");
  const { existsSync } = await import("node:fs");
  if (existsSync(docsGen)) {
    const { renderRuleDocsMarkdown, ruleCounts } = await import(pathToFileURL(docsGen).href); // a bare absolute path is not importable on Windows
    const md = renderRuleDocsMarkdown();
    assert.ok(md.includes('<a id="zz-synthetic-floor"></a>') && md.includes("Synthetic &lt;kbd> element."), "rules reference lists the synthetic rule");
    assert.equal(ruleCounts().total, Object.keys(LEGACY_RULE_CATALOG).length + ids.length);
  }
  // Custom rules join the attached catalogs at run time and leave them again; a built-in id is never shadowed.
  const customRule = defineRule({ meta: { ...syntheticDecl.meta, id: "custom/zz-house", source: "custom", helpUri: "https://example.invalid/house" }, create: () => ({}) });
  const sizes = () => [RULE_CATALOG, RULE_METADATA, RULE_DOMAIN_META].map((c) => Object.keys(c).length);
  const before = sizes();
  setCustomCatalogRules([customRule]);
  assert.deepEqual(sizes(), before.map((n) => n + 1));
  assert.equal(RULE_CATALOG["custom/zz-house"].source, "custom");
  assert.equal(RULE_CATALOG["custom/zz-house"].helpUri, "https://example.invalid/house");
  assert.deepEqual(activeCustomCatalogRules().map((r) => r.meta.id), ["custom/zz-house"]);
  setCustomCatalogRules([]);
  assert.deepEqual(sizes(), before);
  assert.throws(() => setCustomCatalogRules([defineRule({ meta: { ...customRule.meta, id: "dsaf/named-color" }, create: () => ({}) })]), /collides with a built-in rule id/);
  assert.ok(Object.hasOwn(RULE_CATALOG, "dsaf/named-color"), "a rejected custom rule leaves the built-in entry alone");

  console.log(`RULE_REGISTRY_SELF_TEST_PASSED (${realIds.length} module rules, ${Object.keys(LEGACY_RULE_CATALOG).length} legacy catalog entries)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--self-test")) {
    runSelfTest().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  } else console.log("Usage: node skill/scripts/rule-registry.mjs --self-test");
}
