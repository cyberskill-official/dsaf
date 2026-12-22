#!/usr/bin/env node
/**
 * The built-in rules as catalog entries (docs/writing-a-rule.md).
 *
 * Every rule has one record: the `meta` of a module in rules/ (defineRule(), listed in rules/index.mjs), or an entry of
 * legacy-rules.mjs for the rules that are still inline in a scanner. The catalogs are built from the records on load:
 *   RULE_CATALOG      (ci-report.mjs)      id, tier, defaultLevel, shortDescription, help
 *   RULE_METADATA     (rule-metadata.mjs)  basis, standards, rationale, fixable, maturity, since (and stableSince, when set)
 *   RULE_DOMAIN_META  (ds-manifest.mjs)    domains, requiresContext
 *   persona groups    (audit-pipeline.mjs) personaGroup
 *   evaluated rules   (dsaf-hook.mjs, audit-tokens.mjs)  evaluatedBy; for a module rule, its handlers (fileScanRuleIds in rule-api.mjs)
 * A rule without file domains or persona group, or with two records, stops the catalogs from loading.
 */
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LEGACY_RULES } from "./legacy-rules.mjs";
import { RULE_DOMAINS, RULE_PERSONA_GROUPS } from "./rule-api.mjs";
import { BUILTIN_RULES } from "./rules/index.mjs";

/** The registered built-in module rules, in registration order (the same array as rules/index.mjs exports). */
export const MODULE_RULES = BUILTIN_RULES;

export const CATALOG_FIELDS = Object.freeze(["id", "tier", "defaultLevel", "shortDescription", "help"]);
export const METADATA_FIELDS = Object.freeze(["basis", "standards", "rationale", "fixable", "maturity", "since"]);

const copy = (value) => (Array.isArray(value) ? value.map(copy) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copy(v)])) : value);
const pick = (meta, fields) => Object.fromEntries(fields.map((k) => [k, copy(meta[k])]));

/** RULE_CATALOG entry of a rule (a fresh, mutable object). */
export const catalogEntryOf = (rule) => pick(rule.meta, CATALOG_FIELDS);
/** RULE_METADATA entry of a rule: the required fields, plus `stableSince` when the rule declares it. */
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
/** RULE_DOMAIN_META entry of a rule. */
export function domainEntryOf(rule) {
  const { domains, requiresContext } = rule.meta;
  return { domains: [...domains], ...(requiresContext ? { requiresContext: { ...requiresContext } } : {}) };
}

/** Throws when a built-in rule lacks what routes it. */
function checkRouting(meta) {
  const { id, domains } = meta;
  if (!Array.isArray(domains) || domains.length === 0 || domains.some((d) => !RULE_DOMAINS.includes(d))) throw new Error(`${id}: a built-in rule must declare domains, from ${RULE_DOMAINS.join(", ")} (docs/writing-a-rule.md)`);
  if (!RULE_PERSONA_GROUPS.includes(personaGroupOfMeta(meta))) throw new Error(`${id}: a built-in rule must declare personaGroup, one of ${RULE_PERSONA_GROUPS.join(", ")} (docs/writing-a-rule.md)`);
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

/** Where a catalog lists legacy rules in another place than legacy-rules.mjs does, as [id, ids that follow it]: only the order. */
const LEGACY_ORDER = {
  RULE_METADATA: [
    ["dsaf/tailwind-theme-contract", "dsaf/waiver-expired"],
    ["dsaf/waiver-malformed", "dsaf/waiver-reason-weak"],
  ],
  RULE_DOMAIN_META: [
    ["dsaf/dtcg-type-mismatch", "dsaf/dtcg-missing-type", "dsaf/dtcg-legacy-key"],
    ["dsaf/dtcg-invalid-composite", "dsaf/dtcg-invalid-name"],
    ["dsaf/runtime-check-failed", "dsaf/runtime-overflow", "dsaf/runtime-layout-clip", "dsaf/runtime-target-size", "dsaf/runtime-contrast", "dsaf/runtime-focus-leak", "dsaf/runtime-keyboard-trap", "dsaf/runtime-disabled-contrast", "dsaf/runtime-covered-text", "dsaf/runtime-rtl", "dsaf/runtime-shell-contract", "dsaf/runtime-interaction-fail", "dsaf/runtime-screenshot-diff", "dsaf/runtime-wiring-diff"],
    ["dsaf/waiver-reason-weak", "dsaf/waiver-expired"],
    ["dsaf/story-coverage-gap", "dsaf/design-md-broken-ref"],
    ["dsaf/design-md-orphan-token", "dsaf/design-md-token-like-ignored", "dsaf/design-md-missing-primary", "dsaf/design-md-invalid-color", "dsaf/design-md-duplicate-key", "dsaf/design-md-unquoted-hex"],
    ["dsaf/design-md-section-order", "dsaf/token-cvd-indistinct"],
    ["dsaf/token-grade-contrast", "dsaf/ci-soft-skip", "dsaf/provenance-stale"],
  ],
};

/** Every built-in rule as `{ meta }`, by id: the legacy records, then the module rules. Throws on a rule with two records. */
function builtInRules(legacy = LEGACY_RULES, modules = MODULE_RULES) {
  const byId = new Map();
  for (const rule of [...legacy.map((meta) => ({ meta })), ...modules]) {
    if (byId.has(rule.meta.id)) throw new Error(`${rule.meta.id} has two records (legacy-rules.mjs, rules/index.mjs); a rule has one`);
    checkRouting(rule.meta);
    byId.set(rule.meta.id, rule);
  }
  return byId;
}

/** The catalog `name`: `entryOf(rule)` by rule id, for every built-in rule. */
export function buildCatalog(name, entryOf) {
  const byId = builtInRules();
  const order = LEGACY_RULES.map((r) => r.id);
  for (const [after, ...ids] of LEGACY_ORDER[name] || []) {
    for (const id of ids) order.splice(order.indexOf(id), 1);
    order.splice(order.indexOf(after) + 1, 0, ...ids);
  }
  for (const [id, after] of PLACEMENT) order.splice(order.indexOf(after) + 1, 0, id);
  return Object.fromEntries([...new Set([...order, ...byId.keys()])].map((id) => [id, entryOf(byId.get(id))]));
}

/** Ids of the legacy rules that `scan` ("file-scan" or "token-scan") always looks for, of one tier or of all. */
export function legacyRuleIds(scan, tier) {
  return LEGACY_RULES.filter((r) => r.evaluatedBy?.includes(scan) && (!tier || r.tier === tier)).map((r) => r.id);
}

// The group of a module rule that sets no `meta.personaGroup`, by the start of its name.
const PERSONA_GROUP_BY_PREFIX = [["a11y-", "a11y"], ["off-scale-", "token-drift"]];
const personaGroupOfMeta = (meta) => meta.personaGroup ?? PERSONA_GROUP_BY_PREFIX.find(([prefix]) => meta.id.startsWith(`dsaf/${prefix}`))?.[1];

/** Persona group by rule name without the namespace, so `dsaf/<name>` and the same name from another engine route alike. */
export function personaGroupsByRuleName() {
  return new Map([...builtInRules().values()].map(({ meta }) => [meta.id.slice(meta.id.indexOf("/") + 1), personaGroupOfMeta(meta)]));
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
 * (and the consumers that read them) picks it up exactly once, and that a rule with two records, no domains or no persona group is refused.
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
    meta: { ...synthetic.meta, id: "dsaf/zz-synthetic-decl", tier: "reflex", defaultLevel: "warning", basis: "design-system", standards: [], domains: ["jsx"], requiresContext: undefined, personaGroup: "token-drift" },
    properties: ["color"],
    sources: ["js-object"],
    create: () => ({ declaration() {} }),
  });
  for (const rule of [synthetic, syntheticDecl]) {
    MODULE_RULES.push(rule);
    registerRule(rule);
  }
  const ids = MODULE_RULES.map((r) => r.meta.id);

  const { RULE_CATALOG, applyGateProfile, formatSarif, parseRuleSet, ruleIsNewerThan } = await import("./ci-report.mjs");
  const { RULE_METADATA, ruleHelpUri } = await import("./rule-metadata.mjs");
  const { RULE_DOMAIN_META } = await import("./ds-manifest.mjs");
  const { mapFindingToPersonas } = await import("./audit-pipeline.mjs");

  for (const [name, catalog] of [["RULE_CATALOG", RULE_CATALOG], ["RULE_METADATA", RULE_METADATA], ["RULE_DOMAIN_META", RULE_DOMAIN_META]]) {
    const keys = Object.keys(catalog);
    assert.deepEqual([...keys].sort(), [...LEGACY_RULES.map((r) => r.id), ...ids].sort(), `${name}: every legacy record and every module rule once`);
    assert.deepEqual(keys.slice(-2), ["dsaf/zz-synthetic-floor", "dsaf/zz-synthetic-decl"], `${name}: new module rules follow the legacy entries`);
  }
  // R14-checker-6: one complete record per rule.
  const [first] = LEGACY_RULES;
  assert.throws(() => builtInRules([...LEGACY_RULES, { ...first, id: ids[0] }]), /has two records/);
  assert.throws(() => builtInRules([first, first], []), /has two records/);
  assert.throws(() => builtInRules([], [synthetic, synthetic]), /has two records/);
  for (const domains of [undefined, [], ["everywhere"]]) assert.throws(() => builtInRules([{ ...first, domains }], []), /must declare domains/);
  // R14-checker-7: a rule no persona is routed to.
  for (const personaGroup of [undefined, "everyone"]) assert.throws(() => builtInRules([{ ...first, personaGroup }], []), /must declare personaGroup/);
  assert.throws(() => builtInRules([], [{ meta: { ...synthetic.meta, personaGroup: undefined } }]), /must declare personaGroup/);

  // Every rule: the catalog entry is its record (plus the derived helpUri), field for field and in catalog key order.
  for (const rule of builtInRules().values()) {
    const { id } = rule.meta;
    const entry = RULE_CATALOG[id];
    assert.deepEqual(Object.keys(entry), [...CATALOG_FIELDS, ...METADATA_FIELDS, ...(rule.meta.stableSince ? ["stableSince"] : []), "helpUri"], `${id}: catalog key order`);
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

  // Persona routing: personaGroup decides the group.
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
    assert.equal(ruleCounts().total, LEGACY_RULES.length + ids.length);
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

  console.log(`RULE_REGISTRY_SELF_TEST_PASSED (${realIds.length} module rules, ${LEGACY_RULES.length} legacy records)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--self-test")) {
    runSelfTest().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  } else console.log("Usage: node skill/scripts/rule-registry.mjs --self-test");
}
