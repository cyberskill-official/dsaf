/**
 * DSAF public programmatic API (docs/api.md). Semver applies to exactly what this file exports, from 0.19.
 * Everything else under skill/scripts is internal. Importing this file runs nothing and prints nothing.
 */
import { runAuditPipeline } from "./audit-pipeline.mjs";
import { DEFAULT_GATE_PROFILE, loadWaivers } from "./ci-report.mjs";
import { loadConfig } from "./config.mjs";

export { formatSarif, RULE_CATALOG } from "./ci-report.mjs";
export { RULE_METADATA } from "./rule-metadata.mjs";
export { loadConfig };

/**
 * Run the engine behind `dsaf audit <dir>` with the CLI's defaults: dsaf.config.json and .dsaf/waivers.json are
 * discovered from the target, and the gate profile is options.profile, else the config's, else wcag22-aa.
 * Pass `config: null` / `waivers: null` to skip discovery. Throws on a bad target, config or option.
 */
export function audit(target = ".", options = {}) {
  const config = options.config === undefined ? loadConfig(target, { configPath: options.configPath }) : options.config;
  const waivers = options.waivers === undefined ? loadWaivers(target) : options.waivers;
  return runAuditPipeline({ ...options, target, config, waivers, profile: options.profile || config?.profile || DEFAULT_GATE_PROFILE });
}

/** Same engine and result as `audit`: on the CLI `dsaf check` is `dsaf audit --compact`, a rendering difference only. */
export const check = audit;
