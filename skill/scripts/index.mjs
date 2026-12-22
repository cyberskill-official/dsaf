/**
 * DSAF public programmatic API (docs/api.md). Semver applies to exactly what this file exports, from 2026.12.1.
 * Everything else under skill/scripts is internal. Importing this file runs nothing and prints nothing.
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { resolveScopedDir, runAuditPipeline } from "./audit-pipeline.mjs";
import { assertFailOn, assertGateProfile, collectWaiverCustomRules, DEFAULT_GATE_PROFILE, loadWaivers, parseRuleSet, parseSarifMaxResults } from "./ci-report.mjs";
import { assertConfigRespectsLocks, effectiveConfigHash, EXTERNAL_VAR_PREFIXES_EXPECTED, isExternalVarPrefixList, loadConfig, loadEffectiveConfig, withLockSources } from "./config.mjs";
import { syncCustomRules, validateCustomRules } from "./custom-rules.mjs";
import { resolveJobs } from "./worker-pool.mjs";

export { formatSarif, RULE_CATALOG } from "./ci-report.mjs";
export { RULE_METADATA } from "./rule-metadata.mjs";
export { loadConfig };

/**
 * Run the engine behind `dsaf audit <dir>` with the CLI's defaults: dsaf.config.json and .dsaf/waivers.json are
 * discovered from the target, and the gate profile is options.profile, else the config's, else wcag22-aa.
 * Pass `config: null` / `waivers: null` to skip discovery. Throws on a bad target, config or option.
 */
export function audit(target = ".", options = {}) {
  if (typeof target !== "string" || !target.trim()) {
    throw new Error("Audit target directory must be a non-empty string.");
  }
  const absTarget = resolve(target);
  if (!existsSync(absTarget)) {
    throw new Error(`Audit target not found: ${absTarget}`);
  }
  if (!statSync(absTarget).isDirectory()) {
    throw new Error(`Audit target is not a directory: ${absTarget}`);
  }
  if (options !== undefined && options !== null && (typeof options !== "object" || Array.isArray(options))) {
    throw new Error("Audit options must be an object or null.");
  }
  const opts = options ?? {};
  if (opts.profile !== undefined && opts.profile !== null) assertGateProfile(String(opts.profile));
  const failOn = opts.failOn !== undefined && opts.failOn !== null ? assertFailOn(String(opts.failOn)) : undefined;
  if (opts.ruleSet !== undefined && opts.ruleSet !== null) {
    if (typeof opts.ruleSet === "string" && !opts.ruleSet.trim()) {
      throw new Error("Option 'ruleSet' cannot be an empty string. Omit it or pass a version such as 2026.12.");
    }
    parseRuleSet(opts.ruleSet);
  }
  if (opts.jobs !== undefined && opts.jobs !== null) resolveJobs(opts.jobs);
  if (opts.sarifMaxResults !== undefined && opts.sarifMaxResults !== null) parseSarifMaxResults(opts.sarifMaxResults);

  if (opts.config !== undefined && opts.configPath !== undefined && opts.configPath !== null) {
    throw new Error("Options 'config' and 'configPath' are alternatives: pass one of them, not both.");
  }
  if (opts.config !== undefined && opts.config !== null) {
    if (typeof opts.config !== "object" || Array.isArray(opts.config)) {
      throw new Error("Audit option 'config' must be null or a loaded config object.");
    }
    if (opts.config.path !== undefined && (typeof opts.config.path !== "string" || !opts.config.path.trim())) {
      throw new Error("Audit option 'config.path' must be a non-empty string when provided.");
    }
    if (opts.config.profile !== undefined && opts.config.profile !== null) {
      assertGateProfile(String(opts.config.profile));
    }
    if (opts.config.ruleSet !== undefined && opts.config.ruleSet !== null) {
      if (typeof opts.config.ruleSet === "string" && !opts.config.ruleSet.trim()) {
        throw new Error("Audit option 'config.ruleSet' cannot be an empty string.");
      }
      parseRuleSet(opts.config.ruleSet);
    }
    if (opts.config.ignores !== undefined && (!Array.isArray(opts.config.ignores) || opts.config.ignores.some((x) => typeof x !== "string" || !x))) {
      throw new Error("Audit option 'config.ignores' must be an array of non-empty strings when provided.");
    }
    if (opts.config.rules !== undefined) {
      if (opts.config.rules === null || typeof opts.config.rules !== "object" || Array.isArray(opts.config.rules)) {
        throw new Error("Audit option 'config.rules' must be a plain object when provided.");
      }
      for (const [rid, lvl] of Object.entries(opts.config.rules)) {
        if (lvl !== "off" && lvl !== "warn" && lvl !== "error") {
          throw new Error(`Audit option 'config.rules["${rid}"]' must be 'off', 'warn', or 'error'.`);
        }
      }
    }
    if (opts.config.locked !== undefined && (!Array.isArray(opts.config.locked) || opts.config.locked.some((x) => typeof x !== "string" || !x))) {
      throw new Error("Audit option 'config.locked' must be an array of non-empty strings when provided.");
    }
    if (opts.config.failOnUnanalysed !== undefined && typeof opts.config.failOnUnanalysed !== "boolean") {
      throw new Error("Audit option 'config.failOnUnanalysed' must be a boolean when provided.");
    }
    if (opts.config.allowFloorWaivers !== undefined && typeof opts.config.allowFloorWaivers !== "boolean") {
      throw new Error("Audit option 'config.allowFloorWaivers' must be a boolean when provided.");
    }
    if (opts.config.vendored !== undefined && (!Array.isArray(opts.config.vendored) || opts.config.vendored.some((x) => typeof x !== "string" || !x))) {
      throw new Error("Audit option 'config.vendored' must be an array of non-empty strings when provided.");
    }
    if (opts.config.gateVendored !== undefined && typeof opts.config.gateVendored !== "boolean") {
      throw new Error("Audit option 'config.gateVendored' must be a boolean when provided.");
    }
    if (opts.config.trustVendoredMarkers !== undefined && typeof opts.config.trustVendoredMarkers !== "boolean") {
      throw new Error("Audit option 'config.trustVendoredMarkers' must be a boolean when provided.");
    }
    if (opts.config.externalVarPrefixes !== undefined && !isExternalVarPrefixList(opts.config.externalVarPrefixes)) {
      throw new Error(`Audit option 'config.externalVarPrefixes' ${EXTERNAL_VAR_PREFIXES_EXPECTED} when provided.`);
    }
    if (opts.config.lowerStoryFloor !== undefined && typeof opts.config.lowerStoryFloor !== "boolean") {
      throw new Error("Audit option 'config.lowerStoryFloor' must be a boolean when provided.");
    }
    if (opts.config.maxFileSize !== undefined && (!Number.isInteger(opts.config.maxFileSize) || opts.config.maxFileSize < 0)) {
      throw new Error("Audit option 'config.maxFileSize' must be a non-negative integer when provided.");
    }
    let candidateConfig = opts.config;
    if (opts.config.customRules !== undefined) {
      const normalizedCustom = validateCustomRules(opts.config.customRules, (msg) => {
        throw new Error(`Audit option 'config': ${msg}`);
      });
      // A config from loadConfig() carries, per inherited rule, its declaring directory as an array property (`bases`,
      // config.mjs) that validation does not copy: keep it, or the rule's files / ignores globs would resolve from here.
      const rawBases = opts.config.customRules?.bases;
      if (Array.isArray(rawBases) && rawBases.length === normalizedCustom.length && rawBases.every((b) => typeof b === "string")) {
        normalizedCustom.bases = [...rawBases];
      }
      candidateConfig = { ...opts.config, customRules: normalizedCustom };
      if (Object.prototype.hasOwnProperty.call(opts.config, "lockSources") && opts.config.lockSources && typeof opts.config.lockSources === "object") {
        Object.defineProperty(candidateConfig, "lockSources", { value: opts.config.lockSources, enumerable: false, configurable: true, writable: true });
      }
    }
    // A config passed in carries the hash loadConfig computed, which covers its glob bases. A copy that lost them (a JSON
    // round trip drops array properties) applies its globs without them, so report the hash of what is applied.
    if (typeof opts.config.hash === "string") {
      const withHash = { ...candidateConfig, hash: effectiveConfigHash(opts.config) };
      const ls = Object.getOwnPropertyDescriptor(candidateConfig, "lockSources");
      if (ls && !ls.enumerable) Object.defineProperty(withHash, "lockSources", ls);
      candidateConfig = withHash;
    }
    var _candCfg = candidateConfig;
  }
  const effectiveCandidateConfig = opts.config && typeof opts.config === "object" && !Array.isArray(opts.config) ? _candCfg : opts.config;
  const cfgLookupDir =
    typeof opts.scope === "string" && opts.scope.trim() && opts.scope.trim().toLowerCase() !== "new"
      ? resolveScopedDir(absTarget, opts.scope).scopedDir
      : absTarget;
  let config;
  if (effectiveCandidateConfig === undefined) {
    config = loadEffectiveConfig(cfgLookupDir, { configPath: opts.configPath, fallbackDir: absTarget });
  } else {
    const wsCfg = loadEffectiveConfig(cfgLookupDir, cfgLookupDir !== absTarget ? { fallbackDir: absTarget } : undefined);
    if (wsCfg?.locked?.length) {
      if (effectiveCandidateConfig === null) {
        throw new Error(`Cannot bypass locked workspace config (${wsCfg.path || "dsaf.config.json"}) with config: null.`);
      }
      assertConfigRespectsLocks(effectiveCandidateConfig, wsCfg);
      const needsWsPath =
        !effectiveCandidateConfig.path &&
        Boolean(wsCfg.path) &&
        wsCfg.locked.some(
          (k) =>
            (k === "ignores" && Array.isArray(wsCfg.ignores) && wsCfg.ignores.length > 0) ||
            (k === "vendored" && Array.isArray(wsCfg.vendored) && wsCfg.vendored.length > 0) ||
            ((k === "customRules" || k.startsWith("custom/") || wsCfg.customRules?.some((r) => k === r?.id)) &&
              Array.isArray(wsCfg.customRules) &&
              wsCfg.customRules.length > 0)
        );
      let candForLocks = effectiveCandidateConfig;
      if (!Array.isArray(effectiveCandidateConfig.locked)) {
        candForLocks = { locked: [], ...effectiveCandidateConfig };
        if (
          Object.prototype.hasOwnProperty.call(effectiveCandidateConfig, "lockSources") &&
          effectiveCandidateConfig.lockSources &&
          typeof effectiveCandidateConfig.lockSources === "object"
        ) {
          Object.defineProperty(candForLocks, "lockSources", {
            value: effectiveCandidateConfig.lockSources,
            enumerable: false,
            configurable: true,
            writable: true,
          });
        }
      }
      config = withLockSources(
        {
          ...effectiveCandidateConfig,
          ...(needsWsPath ? { path: wsCfg.path } : {}),
          locked: [...new Set([...(effectiveCandidateConfig.locked || []), ...wsCfg.locked])],
          ...(wsCfg.path ? { lockedBy: wsCfg.path } : {}),
        },
        candForLocks,
        wsCfg
      );
    } else {
      config = effectiveCandidateConfig;
    }
  }
  if (config?.locked?.includes("profile") && opts.profile && opts.profile !== config.profile) {
    throw new Error(`profile '${opts.profile}' conflicts with "profile": "${config.profile ?? "unset"}", locked by ${config.path || config.lockedBy || "config"}`);
  }
  if (config?.locked?.includes("ruleSet") && opts.ruleSet !== undefined && opts.ruleSet !== null) {
    const reqRs = parseRuleSet(opts.ruleSet)?.join(".");
    const cfgRs = config.ruleSet !== undefined && config.ruleSet !== null ? parseRuleSet(config.ruleSet)?.join(".") : null;
    if (reqRs && reqRs !== cfgRs) {
      throw new Error(`ruleSet '${reqRs}' conflicts with "ruleSet": "${cfgRs ?? "unset"}", locked by ${config.path || config.lockedBy || "config"}`);
    }
  }
  const reqMaxBytes = opts.maxFileBytes ?? opts.maxFileSize;
  if (reqMaxBytes !== undefined && reqMaxBytes !== null) {
    if (!Number.isInteger(reqMaxBytes) || reqMaxBytes < 0) {
      throw new Error("Audit option 'maxFileSize' / 'maxFileBytes' must be a non-negative integer when provided.");
    }
  }
  if (config?.locked?.includes("maxFileSize") && reqMaxBytes !== undefined && reqMaxBytes !== null && reqMaxBytes !== config.maxFileSize) {
    throw new Error(`maxFileSize '${reqMaxBytes}' conflicts with "maxFileSize": ${config.maxFileSize ?? "unset"}, locked by ${config.path || config.lockedBy || "config"}`);
  }
  if (opts.failOnUnanalysed !== undefined && opts.failOnUnanalysed !== null && typeof opts.failOnUnanalysed !== "boolean") {
    throw new Error("Audit option 'failOnUnanalysed' must be a boolean when provided.");
  }
  if (config?.locked?.includes("failOnUnanalysed") && opts.failOnUnanalysed !== undefined && opts.failOnUnanalysed !== null && opts.failOnUnanalysed !== Boolean(config.failOnUnanalysed)) {
    throw new Error(`failOnUnanalysed '${opts.failOnUnanalysed}' conflicts with "failOnUnanalysed": ${Boolean(config.failOnUnanalysed)}, locked by ${config.path || config.lockedBy || "config"}`);
  }
  if (opts.gateVendored !== undefined && opts.gateVendored !== null && typeof opts.gateVendored !== "boolean") {
    throw new Error("Audit option 'gateVendored' must be a boolean when provided.");
  }
  if (config?.locked?.includes("gateVendored") && opts.gateVendored !== undefined && opts.gateVendored !== null && Boolean(opts.gateVendored) !== Boolean(config.gateVendored)) {
    throw new Error(`gateVendored '${Boolean(opts.gateVendored)}' conflicts with "gateVendored": ${Boolean(config.gateVendored)}, locked by ${config.path || config.lockedBy || "config"}`);
  }
  if (opts.waivers !== undefined && opts.waivers !== null) {
    if (
      typeof opts.waivers !== "object" ||
      Array.isArray(opts.waivers) ||
      typeof opts.waivers.dir !== "string" ||
      !opts.waivers.dir.trim() ||
      !Array.isArray(opts.waivers.entries)
    ) {
      throw new Error("Audit option 'waivers' must be null or a loaded waivers object with a non-empty 'dir' string and 'entries' array.");
    }
  }
  syncCustomRules(config ?? null);
  let waivers;
  if (opts.waivers === undefined) {
    const waiverCustomRules = collectWaiverCustomRules([cfgLookupDir, absTarget], config?.customRules);
    const waiverOpts = waiverCustomRules.length > 0 ? { customRules: waiverCustomRules } : {};
    waivers = loadWaivers(cfgLookupDir, waiverOpts) || (cfgLookupDir !== absTarget ? loadWaivers(absTarget, waiverOpts) : null);
  } else {
    waivers = opts.waivers;
  }
  return runAuditPipeline({
    ...opts,
    ...(failOn !== undefined ? { failOn } : {}),
    target: absTarget,
    config,
    waivers,
    profile: opts.profile,
    defaultProfile: DEFAULT_GATE_PROFILE,
    ...(opts.ruleSet === undefined ? { ruleSet: config?.ruleSet } : {}),
  });
}

/** Same engine and result as `audit`: on the CLI `dsaf check` is `dsaf audit --compact`, a rendering difference only. */
export const check = audit;
