#!/usr/bin/env node
/**
 * DSAF — Single-Source Command & MCP Tool Manifest.
 * Pure lightweight metadata with ZERO imports of heavy audit/report/hook modules.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DSAF_VERSION } from "./version.mjs";

export const MANIFEST_VERSION = DSAF_VERSION;

function canonPathSimple(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

// pnpm runs DSAF from a directory that holds its version: `.pnpm/@cyberskill+dsaf@<version>/node_modules/@cyberskill/dsaf`
// (projects, and global installs up to pnpm 10), or `store/v11/links/@cyberskill/dsaf/<version>/<hash>/node_modules/…`
// (global installs since pnpm 11).
const PNPM_VIRTUAL_RE = /^(.*)[\\/]\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/]@cyberskill[\\/]dsaf[\\/](.*)$/;
const PNPM_STORE_RE = /^(.*)[\\/]store[\\/]v\d+[\\/]links[\\/]@cyberskill[\\/]dsaf[\\/].*[\\/]node_modules[\\/]@cyberskill[\\/]dsaf[\\/](.*)$/;

/** True for a path in pnpm's store, which no upgrade keeps. */
export const isPnpmStorePath = (path) => PNPM_STORE_RE.test(path);

/**
 * The path to write to a config for a file of this install. Under pnpm that is the link to the package: the directory it
 * points at is gone, or old, after the next upgrade. A link counts only when it leads to the same file.
 */
export function stableInstallPath(path, env = process.env) {
  const links = [];
  const virtual = PNPM_VIRTUAL_RE.exec(path);
  const stored = virtual ? null : PNPM_STORE_RE.exec(path);
  if (virtual) links.push(/[\\/]node_modules$/.test(virtual[1]) ? virtual[1] : join(virtual[1], "node_modules"));
  if (stored) {
    // `global/v11/<hash>` is a link to the directory of the current install and keeps its name.
    for (const home of new Set([stored[1], env.PNPM_HOME].filter(Boolean))) {
      for (const layout of dirEntries(join(home, "global"))) {
        for (const entry of dirEntries(join(home, "global", layout.name))) {
          if (entry.isSymbolicLink()) links.push(join(home, "global", layout.name, entry.name, "node_modules"));
        }
      }
    }
  }
  const found = links.map((dir) => join(dir, "@cyberskill", "dsaf", (virtual || stored)[2])).find((link) => canonPathSimple(link) === canonPathSimple(path));
  return found ?? path;
}

function dirEntries(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** The UTF-8 byte order mark of a file, or "": the decoders drop it. */
export const utf8Bom = (bytes) => (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? "\uFEFF" : "");

/** The decimal value of a JSON number, written one way only: `1.0`, `1` and `10e-1` give the same text. */
function decimalOf(number) {
  const [, sign, int, frac = "", exp = "0"] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(number);
  const digits = (int + frac).replace(/^0+/, "");
  const short = digits.replace(/0+$/, "");
  return short === "" ? "0" : `${sign}${short}e${Number(exp) - frac.length + digits.length - short.length}`;
}

/**
 * The text of a JSON config with its new content, in the layout of the file it replaces: indentation, line ends, final line
 * break and byte order mark. Throws when a number of the file would change: JavaScript cannot hold it, and it belongs to
 * another program. `before` is the current text (null: no file); a file without indented lines gets two spaces.
 */
export function jsonTextLike(before, value, label) {
  const old = (before ?? "").replace(/^\uFEFF/, "");
  for (const [token] of old.matchAll(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (token[0] === '"') continue;
    const read = Number(token);
    if (!Number.isFinite(read) || decimalOf(String(read)) !== decimalOf(token)) {
      throw new Error(`Refusing to rewrite ${label}: it holds the number ${token}, which DSAF would change to ${read}. Edit the file by hand, or write that number as a string.`);
    }
  }
  const eol = /\r\n/.test(old) ? "\r\n" : "\n";
  const indent = /^\s*\{[ \t]*\r?\n([ \t]+)"/.exec(old)?.[1] ?? "  ";
  const text = JSON.stringify(value, null, indent).replaceAll("\n", eol);
  return (before?.startsWith("\uFEFF") ? "\uFEFF" : "") + text + (old.trim() === "" || /\n\s*$/.test(old) ? eol : "");
}

export function isDirectCliEntry(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const direct = canonPathSimple(argv1) === canonPathSimple(fileURLToPath(metaUrl));
  // Every CLI enters through here. Piped stdout/stderr are asynchronous on macOS, so process.exit() right after a
  // large write cut the output at 8 KiB (seen in CI, Node 20). Blocking pipes make every write complete first.
  if (direct) for (const s of [process.stdout, process.stderr]) s?._handle?.setBlocking?.(true);
  return direct;
}

export const CLI_COMMANDS = {
  check: {
    script: "skill/scripts/audit-pipeline.mjs",
    defaultArgs: ["--compact"],
    defaultTarget: ".",
    desc: "Check a project and print a summary (takes the same flags as audit)",
  },
  setup: {
    script: "skill/scripts/setup.mjs",
    desc: "Install the agent skill and Model Context Protocol configuration; optional hooks, Continuous Integration workflow, and auto-update",
  },
  update: {
    script: "skill/scripts/update.mjs",
    desc: "Check for or apply updates to the command-line tool, skill, guardrails, and workflows",
  },
  upgrade: {
    script: "skill/scripts/update.mjs",
    desc: "Alias for `dsaf update`",
  },
  audit: {
    script: "skill/scripts/audit-pipeline.mjs",
    desc: "Run the full read-only audit pipeline (JSON, Markdown, HTML report, SARIF, dense)",
  },
  fix: {
    script: "skill/scripts/fix-floor.mjs",
    desc: "Preview safe blocking fixes, or apply them (--apply --backup)",
  },
  personas: {
    script: "skill/scripts/generate-personas.mjs",
    desc: "Generate user personas from repository signals (.dsaf/personas.json)",
  },
  adoption: {
    script: "skill/scripts/audit-adoption.mjs",
    desc: "Measure design system component adoption, property overrides, and Design System Mode story coverage",
  },
  "classify-diff": {
    script: "skill/scripts/classify-visual-diff.mjs",
    desc: "Classify a Git diff as logic-only, appearance-only, or interaction-affecting",
  },
  baseline: {
    script: "skill/scripts/audit-diff.mjs",
    desc: "Write or compare a finding baseline (`dsaf baseline write`)",
  },
  manifest: {
    script: "skill/scripts/command-manifest.mjs",
    desc: "Print the command-line interface and Model Context Protocol manifest (`--json`)",
  },
  "ds-manifest": {
    script: "skill/scripts/ds-manifest.mjs",
    desc: "Print the machine-readable design system contract (`dsaf-ds-manifest/1`)",
  },
  rules: {
    script: "skill/scripts/ds-manifest.mjs",
    defaultArgs: ["--mode", "rules"],
    desc: "List the rules, tokens, and DESIGN.md constraints that apply to changed paths (`--for` / `--diff`)",
  },
  mcp: {
    script: "skill/scripts/mcp-server.mjs",
    desc: "Run the stdio Model Context Protocol server (16 tools); `dsaf mcp install` writes the client configuration",
  },
  recon: {
    script: "skill/scripts/recon.mjs",
    desc: "Detect the project audit mode (Design System, Conformance, or Product) and Surface Mode, read-only",
  },
  tokens: {
    script: "skill/scripts/audit-tokens.mjs",
    desc: "Validate W3C Design Tokens (DTCG), light/dark contrast parity, and stylesheet or Tailwind drift",
  },
  "design-md": {
    script: "skill/scripts/audit-design-md.mjs",
    desc: "Validate DESIGN.md frontmatter tokens, accessibility contrast, and specification completeness",
  },
  "craft-slop": {
    script: "skill/scripts/audit-craft-slop.mjs",
    desc: "Check visual craft (concentric radius, control rhythm) and the advisory AI-slop score",
  },
  "figma-diff": {
    script: "skill/scripts/audit-figma-diff.mjs",
    desc: "Compare Figma variables, W3C Design Tokens, and DESIGN.md against shipped stylesheets",
  },
  runtime: {
    script: "skill/scripts/audit-runtime.mjs",
    desc: "Run live browser verification with Playwright: WCAG contrast, keyboard contracts, Storybook, screenshots, and interaction states",
  },
  inspect: {
    script: "skill/scripts/audit-runtime.mjs",
    defaultArgs: ["--inspect"],
    desc: "Inspect a live element: box model, WCAG contrast, CSS custom properties, and ARIA state",
  },
  scorecard: {
    script: "skill/scripts/compute-scorecard.mjs",
    desc: "Compute the deterministic weighted scorecard and hard blockers",
  },
  diff: {
    script: "skill/scripts/audit-diff.mjs",
    desc: "Compare two scorecards (dsaf-scores/2) or diff findings against a finding baseline and fail on regressions; overrides are logged",
  },
  guardrails: {
    script: "skill/scripts/generate-guardrails.mjs",
    desc: "Generate Continuous Integration checks, agent design guardrails, and an installable `--plugin` bundle",
  },
  "install-skill": {
    script: "skill/scripts/install-skill.mjs",
    desc: "Install the agent skill into Claude, Cursor, Codex, Antigravity, or generic .agents clients",
  },
  hook: {
    script: "skill/scripts/dsaf-hook.mjs",
    desc: "Check files at edit time for Floor and Reflex findings; `hook install` writes the client hook",
  },
  config: {
    script: "skill/scripts/config.mjs",
    desc: "Print the resolved dsaf.config.json (after inheritance) with its source path and hash",
  },
  waivers: {
    script: "skill/scripts/waivers.mjs",
    desc: "List .dsaf/waivers.json entries with their expiration state (`list [--expiring] [--days <n>] [--json]`)",
  },
  doctor: {
    script: "skill/scripts/doctor.mjs",
    desc: "Diagnose guardrail, token, hook, receipt, and waiver drift alongside runtime prerequisites",
  },
  integrity: {
    script: "skill/scripts/check-integrity.mjs",
    desc: "Run the skill integrity check and script self-tests",
  },
  verify: {
    script: "scripts/verify-repo.mjs",
    desc: "Run the repository isolation, JSON Schema, and version parity gate",
  },
};

/**
 * A script's usage text as the user invoked it. bin/dsaf.mjs sets DSAF_CLI_COMMAND; when this process is that command's
 * script, `node <script> [default args]` reads `dsaf <command>`. A direct `node skill/scripts/<file>.mjs` run, or a
 * script that only inherited the variable from a parent command, keeps the script form.
 */
export function cliUsage(text, env = process.env, argv1 = process.argv[1]) {
  const cmd = env.DSAF_CLI_COMMAND;
  const entry = cmd && Object.hasOwn(CLI_COMMANDS, cmd) ? CLI_COMMANDS[cmd] : null;
  if (!entry || !argv1 || !resolve(argv1).replace(/\\/g, "/").endsWith(`/${entry.script}`)) return String(text);
  const scriptForm = `node ${entry.script}`;
  const withDefaults = entry.defaultArgs?.length ? `${scriptForm} ${entry.defaultArgs.join(" ")}` : null;
  let out = String(text);
  if (withDefaults) out = out.split(withDefaults).join(`dsaf ${cmd}`);
  return out.split(scriptForm).join(`dsaf ${cmd}`);
}

export const CHECK_VALUE_FLAGS = new Set([
  "--scope",
  "--out",
  "--sarif",
  "--junit",
  "--gitlab-codequality",
  "--metrics",
  "--wcag-summary",
  "--fail-on",
  "--sarif-max-results",
  "--findings-ndjson",
  "--max-findings-in-summary",
  "--jobs",
  "--cache-dir",
  "--html",
  "--format",
  "--url",
  "--routes",
  "--cdp",
  "--target",
  "--figma",
  "--design-md",
  "--code-connect",
  "--prefix",
  "--storybook",
  "--baseline",
  "--current",
  "--axe",
  "--executable-path",
  "--theme-toggle",
  "--ds-css",
  "--preview-href",
  "--brand",
  "--mask",
  "--browser",
  "--max-accent-area",
  "--target-timeout",
  "--finding-baseline",
  "--ratchet-tolerance",
  "--changed",
  "--changed-lines",
  "--profile",
  "--rule-set",
  "--max-file-size",
  "--config",
]);

export function wantsJsonError(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i++) {
    const low = String(args[i] ?? "").toLowerCase();
    if (low === "--json" || low === "--format=json") return true;
    if (low === "--format" && String(args[i + 1] ?? "").toLowerCase() === "json") return true;
  }
  return false;
}

export function emitErrorJsonAndExit(code, message, argv = []) {
  const cleanMsg = String(message ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim() || "unknown error";
  console.error(`ERROR: ${cleanMsg}`);
  if (wantsJsonError(argv)) {
    const payload = {
      schema: "dsaf-error/1",
      error: {
        code: code === 3 ? "internal_error" : "usage_or_input_error",
        message: cleanMsg.replace(/^error:\s*/i, "").trim() || "unknown error",
        exitCode: code,
      },
    };
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  }
  process.exit(code);
}

export function shouldSuppressUpdateCheck({ command = "", argv = [], env = process.env } = {}) {
  if (env.DSAF_NO_UPDATE_CHECK === "1" || env.DSAF_NO_UPDATE_CHECK === "true") return true;
  if (env.DSAF_OFFLINE === "1" || env.DSAF_OFFLINE === "true") return true;
  if (env.CI === "true" || env.CI === "1") return true;
  const cmdLow = String(command || "").toLowerCase();
  if (["mcp", "hook", "integrity", "verify", "version", "update", "upgrade", "doctor", "help", "recon", "config", "manifest", "ds-manifest", "rules"].includes(cmdLow)) {
    return true;
  }
  const args = Array.isArray(argv) ? argv : [];
  let explicitFormat = null;
  for (let i = 0; i < args.length; i++) {
    const low = String(args[i]).toLowerCase();
    if (low === "--") break;
    if (
      low === "--help" ||
      low === "-h" ||
      low === "--json" ||
      low === "--sarif" ||
      low.startsWith("--sarif=") ||
      low === "--github" ||
      low === "--self-test" ||
      low === "--offline" ||
      low === "--format=json" ||
      low === "--format=sarif" ||
      low === "--format=dense"
    ) {
      return true;
    }
    if (low === "--format" && ["json", "sarif", "dense"].includes(String(args[i + 1] || "").toLowerCase())) return true;
    if (low.startsWith("--format=")) explicitFormat = low.slice(9);
    else if (low === "--format" && i + 1 < args.length) explicitFormat = String(args[i + 1] || "").toLowerCase();
  }
  return cmdLow === "figma-diff" && (!explicitFormat || ["json", "sarif", "dense"].includes(explicitFormat));
}

const FORMAT_SCHEMA_PROP = {
  type: "string",
  enum: ["json", "dense"],
  description: "Output format: 'json' (default) or 'dense' (lossless agent-compressed lines).",
};

const MAX_FINDINGS_SCHEMA_PROP = {
  type: "integer",
  minimum: 0,
  description: "Longest list in the result (default 50, findings Floor first; 0 = no limit). Counts and the verdict always cover everything, and `truncated` names each list that was cut.",
};

export const MCP_TOOL_DEFINITIONS = [
  {
    name: "dsaf_recon",
    description: "Read-only repository reconnaissance: detect audit mode (Design System Mode S, Conformance Mode C, or Product Mode P), Surface Mode (Persuade, Operate, Read, Experience), frameworks, and token files.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target directory path." },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      required: ["target"],
    },
  },
  {
    name: "dsaf_tokens",
    description: "Measure W3C Design Tokens (DTCG), CSS custom property parity, hardcoded colors, SVG/swatch separation, !important overrides, and spacing grid compliance.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target directory or file path." },
        scope: { type: "string", description: "Optional scope subpath." },
        includeDemos: { type: "boolean", description: "Include demo files." },
        reportUnusedIgnores: { type: "boolean", description: "Report unused dsaf-ignore annotations." },
        profile: { type: "string", enum: ["wcag22-aa", "wcag21-aa", "design-system", "strict"], description: "Gate profile." },
        ruleSet: { type: "string", description: "Rule set version pin (e.g. '2026.12')." },
        configPath: { type: "string", description: "Explicit path to dsaf.config.json." },
        maxFileSize: { type: "integer", minimum: 0, description: "Skip code files larger than N bytes (0 disables the limit)." },
        gateVendored: { type: "boolean", description: "Gate vendored/generated files like authored code." },
        maxFindings: { ...MAX_FINDINGS_SCHEMA_PROP },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      required: ["target"],
    },
  },
  {
    name: "dsaf_doctor",
    description: "Run setup health diagnostics for hooks, guardrails, tokens, receipts, command-line freshness, and DSAF prerequisites.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target workspace directory." },
        scope: { type: "string", description: "Optional subdirectory scope." },
        dsCss: { type: "array", items: { type: "string" }, description: "Optional external design system stylesheet paths." },
        offline: { type: "boolean", description: "Skip remote npm registry check (default: false)." },
        profile: { type: "string", enum: ["wcag22-aa", "wcag21-aa", "design-system", "strict"], description: "Gate profile." },
        ruleSet: { type: "string", description: "Rule set version pin (e.g. '2026.12')." },
        configPath: { type: "string", description: "Explicit path to dsaf.config.json." },
        maxFileSize: { type: "integer", minimum: 0, description: "Skip code files larger than N bytes (0 disables the limit)." },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      required: ["target"],
    },
  },
  {
    name: "dsaf_hook_check",
    description: "Run Floor and Reflex discipline scanner (removed focus outlines across selector branches, unnamed controls, ARIA mismatches, and drift).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target directory or file path." },
        tier: { type: "string", enum: ["floor", "reflex", "all"], description: "Severity gate tier ('floor', 'reflex', or 'all')." },
        dsCss: { type: "array", items: { type: "string" }, description: "Optional external design system stylesheet paths." },
        failOn: { type: "string", enum: ["floor", "reflex", "finish", "none"], description: "Highest severity tier that fails the gate ('floor', 'reflex', 'finish', or 'none')." },
        failOnUnanalysed: { type: "boolean", description: "true: fail when zero files are analysed or any in-scope file is skipped. false: never fail for unanalysed files. Unset: the config value, else fail only for supported files skipped for size or binary content." },
        gateVendored: { type: "boolean", description: "Gate findings in files that declare themselves vendored or generated (DO NOT EDIT, @generated, auto-generated marker, or config 'vendored' globs) like authored code. Default: they are reported at Finish and listed in files.vendored; a marker alone lowers Reflex findings only, its Floor findings move when the config lists the file under 'vendored' or sets 'trustVendoredMarkers'." },
        failOnUnusedIgnores: { type: "boolean", description: "Fail when unused dsaf-ignore annotations are present (implies reportUnusedIgnores)." },
        reportUnusedIgnores: { type: "boolean", description: "Report unused dsaf-ignore annotations." },
        profile: { type: "string", enum: ["wcag22-aa", "wcag21-aa", "design-system", "strict"], description: "Gate profile." },
        ruleSet: { type: "string", description: "Rule set version pin (e.g. '2026.12')." },
        configPath: { type: "string", description: "Explicit path to dsaf.config.json." },
        maxFileSize: { type: "integer", minimum: 0, description: "Skip code files larger than N bytes (0 disables the limit)." },
        changedLines: { type: "string", description: "Optional git ref (for example 'origin/main'). Only findings whose element or declaration was touched (lines added, modified or deleted) since the merge base of the ref and HEAD (working tree and untracked files included) gate; the others are reported with scope 'pre-existing'. Same rule as the CLI --changed-lines: non-empty, no leading '-', no whitespace." },
        maxFindings: { ...MAX_FINDINGS_SCHEMA_PROP },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      required: ["target"],
    },
  },
  {
    name: "dsaf_figma_diff",
    description: "Compare Defined design tokens against Shipped runtime variables (2-vertex) or Designed Figma variables plus Shipped runtime (3-vertex).",
    inputSchema: {
      type: "object",
      properties: {
        tokens: { type: "string", description: "Tokens directory, JSON, or report path." },
        figma: { type: "string", description: "Optional Figma variables JSON path for 3-vertex mode." },
        runtime: { type: "string", description: "Optional audit-runtime --json report path." },
        codeConnect: { type: "string", description: "Optional Code Connect directory." },
        prefix: { type: "string", description: "Optional CSS variable prefix override." },
        maxFindings: { ...MAX_FINDINGS_SCHEMA_PROP },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      required: ["tokens"],
      anyOf: [{ required: ["figma"] }, { required: ["runtime"] }],
    },
  },
  {
    name: "dsaf_audit",
    description: "Execute the unified DSAF static, triangulation, and scorecard audit pipeline and return JSON findings.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target directory path." },
        scope: { type: "string", description: "Optional scope subpath." },
        figmaPath: { type: "string", description: "Optional Figma variables JSON path." },
        outDir: { type: "string", description: "Optional output directory." },
        dsCss: { type: "array", items: { type: "string" }, description: "Optional external design system stylesheet paths." },
        profile: { type: "string", enum: ["wcag22-aa", "wcag21-aa", "design-system", "strict"], description: "Gate profile." },
        ruleSet: { type: "string", description: "Rule set version pin (e.g. '2026.12')." },
        configPath: { type: "string", description: "Explicit path to dsaf.config.json." },
        maxFileSize: { type: "integer", minimum: 0, description: "Skip code files larger than N bytes (0 disables the limit)." },
        failOnUnanalysed: { type: "boolean", description: "true: fail when zero files are analysed or any in-scope file is skipped. false: never fail for unanalysed files. Unset: the config value, else fail only for supported files skipped for size or binary content." },
        gateVendored: { type: "boolean", description: "Gate findings in files that declare themselves vendored or generated (DO NOT EDIT, @generated, auto-generated marker, or config 'vendored' globs) like authored code. Default: they are reported at Finish and listed in files.vendored; a marker alone lowers Reflex findings only, its Floor findings move when the config lists the file under 'vendored' or sets 'trustVendoredMarkers'." },
        changedLines: { type: "string", description: "Optional git ref (for example 'origin/main'). Only findings whose element or declaration was touched (lines added, modified or deleted) since the merge base of the ref and HEAD (working tree and untracked files included) gate; the others are reported with scope 'pre-existing'. Same rule as the CLI --changed-lines: non-empty, no leading '-', no whitespace." },
        failOn: { type: "string", enum: ["floor", "reflex", "finish", "none"], description: "Highest blocking tier." },
        failOnUnusedIgnores: { type: "boolean", description: "Fail on unused dsaf-ignore hints." },
        reportUnusedIgnores: { type: "boolean", description: "Report unused dsaf-ignore hints." },
        includeDemos: { type: "boolean", description: "Include demo files." },
        rtl: { type: "boolean", description: "Run static RTL layout checks." },
        designMdPath: { type: "string", description: "Explicit DESIGN.md path." },
        findingBaselinePath: { type: "string", description: "Finding baseline JSON path." },
        scopeNew: { type: "boolean", description: "Gate only new findings vs baseline." },
        failOnNew: { type: "boolean", description: "Fail on new/moved findings vs baseline." },
        jobs: { type: ["integer", "string"], description: "Worker threads (>=1 or 'auto')." },
        maxFindings: { ...MAX_FINDINGS_SCHEMA_PROP },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      required: ["target"],
    },
  },
  {
    name: "dsaf_fix_preview",
    description: "Read-only dry-run planner for deterministic Floor remediations (respects .dsaf/rules.json protectedFiles).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target directory or file path." },
        rule: { type: "array", items: { type: "string" }, description: "Optional Floor rule identifier filter." },
        maxFiles: { type: "integer", minimum: 1, description: "Optional maximum files budget." },
        ignoreProtected: { type: "boolean", description: "Include protectedFiles in preview." },
        allowNear: { type: "boolean", description: "Also plan near token matches for hardcoded colors (like `dsaf fix --allow-near`); they change the rendered color slightly. Default false: near matches are listed in manualSkipped." },
        lang: { type: "string", description: "BCP 47 language of the pages, such as en or pt-BR (like `dsaf fix --lang`): plans a missing <html lang>. Without it that finding is listed in manualSkipped." },
        dsCss: { type: "array", items: { type: "string" }, description: "Optional external design system stylesheet paths." },
        profile: { type: "string", enum: ["wcag22-aa", "wcag21-aa", "design-system", "strict"], description: "Gate profile." },
        ruleSet: { type: "string", description: "Rule set version pin (e.g. '2026.12')." },
        configPath: { type: "string", description: "Explicit path to dsaf.config.json." },
        maxFileSize: { type: "integer", minimum: 0, description: "Skip code files larger than N bytes (0 disables the limit)." },
        gateVendored: { type: "boolean", description: "Include vendored/generated files." },
        maxFindings: { ...MAX_FINDINGS_SCHEMA_PROP },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      required: ["target"],
    },
  },
  {
    name: "dsaf_personas",
    description: "Uncapped signal-driven Multi-Axis Persona Matrix generator seeded from repository topology, Surface Mode, and optional .dsaf/personas.custom.json.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target repository directory." },
        depth: { type: "string", enum: ["auto", "quick", "deep"], description: "Persona depth: auto (uncapped signal-driven), quick (5 baseline), or deep (full signal scan)." },
        customPath: { type: "string", description: "Optional custom personas JSON file overriding .dsaf/personas.custom.json." },
        max: { type: "integer", minimum: 1, description: "Optional ceiling if caller wants a cap (default uncapped)." },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      required: ["target"],
    },
  },
  {
    name: "dsaf_design_md",
    description: "Audit DESIGN.md YAML frontmatter tokens, alias resolution, WCAG 2.2 contrast pairs, and 7-section specification completeness.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Path to DESIGN.md file or workspace directory containing DESIGN.md." },
        rootDir: { type: "string", description: "Optional workspace root directory for path containment and relative reporting." },
        specOnly: { type: "boolean", description: "Skip DSAF extension checks beyond the DESIGN.md spec (dsaf/design-md-incomplete notes); same as --spec-only." },
        maxFindings: { ...MAX_FINDINGS_SCHEMA_PROP },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      required: ["target"],
    },
  },
  {
    name: "dsaf_adoption",
    description: "Scan React/JSX/Vue/Svelte files for design system component adoption percentage, property overrides, deprecated properties, and Mode S Storybook coverage. Also reports informational indirect adoption through local wrapper components (indirect, adoptionIncludingWrappers).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target directory or file path." },
        scope: { type: "string", description: "Optional subdirectory scope." },
        mode: { type: "string", enum: ["S", "C", "P"], description: "Optional DSAF mode override ('S', 'C', or 'P')." },
        profile: { type: "string", enum: ["wcag22-aa", "wcag21-aa", "design-system", "strict"], description: "Gate profile." },
        ruleSet: { type: "string", description: "Rule set version pin (e.g. '2026.12')." },
        configPath: { type: "string", description: "Explicit path to dsaf.config.json." },
        maxFileSize: { type: "integer", minimum: 0, description: "Skip code files larger than N bytes (0 disables the limit)." },
        maxFindings: { ...MAX_FINDINGS_SCHEMA_PROP },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      required: ["target"],
    },
  },
  {
    name: "dsaf_ds_manifest",
    description: "Build Tier 0 Read-Only machine-readable design system contract (topology, tokens, DESIGN.md summary, components, guardrails, active rules).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target workspace directory." },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      required: ["target"],
    },
  },
  {
    name: "dsaf_rules_for",
    description: "Route applicable DSAF rules, token prefixes, and DESIGN.md constraints specifically for changed or targeted file paths.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target workspace directory." },
        paths: { type: "array", items: { type: "string" }, description: "Target file paths to inspect." },
        diffBase: { type: "string", description: "Optional Git base reference (for example 'HEAD~1') to discover changed paths." },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      required: ["target"],
    },
  },
  {
    name: "dsaf_classify_diff",
    description: "Classify unified Git diff into logic-only, appearance-only, or interaction-affecting impact bucket to scope verification.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target Git repository directory (used when diffText is omitted)." },
        diffBase: { type: "string", description: "Optional Git base reference (default: 'HEAD')." },
        diffText: { type: "string", description: "Optional raw unified diff text to classify directly." },
        maxFindings: { ...MAX_FINDINGS_SCHEMA_PROP },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      anyOf: [{ required: ["target"] }, { required: ["diffText"] }],
    },
  },
  {
    name: "dsaf_design_md_export",
    description: "Compile DESIGN.md tokens into W3C Design Tokens (DTCG) JSON, CSS custom properties, or Tailwind v4 @theme.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Path to DESIGN.md file or workspace directory." },
        exportFormat: {
          type: "string",
          enum: ["dtcg", "css", "tailwind-v4"],
          description: "Output target format: 'dtcg' (default), 'css', or 'tailwind-v4'.",
        },
        rootDir: { type: "string", description: "Optional workspace root containment directory." },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      required: ["target"],
    },
  },
  {
    name: "dsaf_design_md_diff",
    description: "Semantically diff two DESIGN.md files (added/removed/modified tokens and Floor/contrast delta).",
    inputSchema: {
      type: "object",
      properties: {
        base: { type: "string", description: "Baseline DESIGN.md file or directory." },
        head: { type: "string", description: "Head/current DESIGN.md file or directory." },
        rootDir: { type: "string", description: "Optional workspace root containment directory." },
        maxFindings: { ...MAX_FINDINGS_SCHEMA_PROP },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      required: ["base", "head"],
    },
  },
  {
    name: "dsaf_inspect",
    description: "Live-inspect a DOM element (box model, typography, WCAG contrast, matched CSS custom properties, ARIA & focusability) from a sample snapshot or live target/Chrome DevTools Protocol endpoint.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "HTML file path, URL to inspect, or browser tab URL substring filter when 'cdp' is set." },
        selector: { type: "string", description: "CSS selector to inspect (pierces open Shadow DOM)." },
        cdp: { type: "string", description: "Optional Chrome DevTools Protocol port or WebSocket/HTTP endpoint." },
        url: { type: "string", description: "Optional source URL metadata when inspecting an offline 'sample'." },
        patch: { type: "string", description: "Optional non-destructive CSS declarations preview (for example 'color: #0f172a; background-color: #ffffff')." },
        patchSample: { type: "object", description: "Optional post-patch element sample object for offline patch-delta inspection." },
        sample: { type: "object", description: "Optional pre-captured element sample object (pure offline inspection)." },
        format: { ...FORMAT_SCHEMA_PROP },
      },
      anyOf: [{ required: ["target"] }, { required: ["cdp", "target"] }, { required: ["sample"] }],
    },
  },
];

export function renderCliHelp(version = MANIFEST_VERSION) {
  const lines = [
    `DSAF v${version} — Design System Audit Framework`,
    "",
    "Quick Start:",
    "  npx @cyberskill/dsaf check .                                        Audit a repository",
    "  npx @cyberskill/dsaf setup --agent claude                           Install the agent skill and Model Context Protocol configuration",
    "  npx @cyberskill/dsaf fix . --dry-run                                Preview safe accessibility and stylesheet fixes",
    "  npx @cyberskill/dsaf audit . --html audit-output/report.html --out ./audit-output  Write an offline HTML report",
    "",
    "Usage: dsaf <command|path> [args...] [--help|-h]",
    "",
    "All Commands:",
  ];
  for (const [name, info] of Object.entries(CLI_COMMANDS)) {
    lines.push(`  ${name.padEnd(14)} ${info.desc}`);
  }
  lines.push("  version        Print the installed DSAF version");
  lines.push("  help           Show this help message");
  return lines.join("\n");
}

export function getManifest(version = MANIFEST_VERSION) {
  return {
    schema: "dsaf-command-manifest/1",
    version,
    cli: {
      commands: Object.entries(CLI_COMMANDS).map(([name, info]) => ({
        name,
        script: info.script,
        desc: info.desc,
        ...(info.defaultArgs ? { defaultArgs: [...info.defaultArgs] } : {}),
        ...(info.defaultTarget ? { defaultTarget: info.defaultTarget } : {}),
      })),
      builtins: [
        { name: "version", desc: "Print installed DSAF CLI version" },
        { name: "help", desc: "Show this help message" },
      ],
      checkValueFlags: [...CHECK_VALUE_FLAGS],
    },
    mcp: {
      toolCount: MCP_TOOL_DEFINITIONS.length,
      tools: MCP_TOOL_DEFINITIONS,
    },
  };
}

function runSelfTest() {
  assert.equal(MANIFEST_VERSION, DSAF_VERSION);
  assert.equal(isDirectCliEntry(import.meta.url, resolve(fileURLToPath(import.meta.url))), true);
  assert.equal(isDirectCliEntry(import.meta.url, "/nonexistent/dsaf-other.mjs"), false);

  const selfSrc = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const staticImports = [...selfSrc.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.ok(staticImports.length > 0, "Expected Node built-in static imports");
  assert.ok(
    staticImports.every((spec) => spec.startsWith("node:") || spec === "./version.mjs"),
    `command-manifest.mjs must import ONLY Node built-ins and ./version.mjs; found: ${staticImports.join(", ")}`
  );
  // version.mjs stays a leaf (one constant, no imports), so importing it here keeps CLI and MCP start-up cheap.
  const versionSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "version.mjs"), "utf8");
  assert.equal(/^\s*(?:import|export\s[^\n]*\sfrom)\s/m.test(versionSrc), false, "version.mjs must not import anything");

  assert.equal(MCP_TOOL_DEFINITIONS.length, 16, "Expected exactly 16 MCP tool definitions");
  const expectedTools = [
    "dsaf_recon",
    "dsaf_tokens",
    "dsaf_doctor",
    "dsaf_hook_check",
    "dsaf_figma_diff",
    "dsaf_audit",
    "dsaf_fix_preview",
    "dsaf_personas",
    "dsaf_design_md",
    "dsaf_adoption",
    "dsaf_ds_manifest",
    "dsaf_rules_for",
    "dsaf_classify_diff",
    "dsaf_design_md_export",
    "dsaf_design_md_diff",
    "dsaf_inspect",
  ];
  assert.deepEqual(
    MCP_TOOL_DEFINITIONS.map((t) => t.name),
    expectedTools
  );
  for (const tool of MCP_TOOL_DEFINITIONS) {
    assert.deepEqual(tool.inputSchema?.properties?.format?.enum, ["json", "dense"], `${tool.name} must support format=json|dense`);
  }

  for (const requiredCmd of ["check", "audit", "manifest", "ds-manifest", "rules", "mcp", "tokens", "hook", "doctor", "inspect", "integrity", "verify"]) {
    assert.ok(Object.hasOwn(CLI_COMMANDS, requiredCmd), `Missing CLI command '${requiredCmd}'`);
  }
  assert.deepEqual(CLI_COMMANDS.rules.defaultArgs, ["--mode", "rules"]);
  assert.deepEqual(CLI_COMMANDS.inspect.defaultArgs, ["--inspect"]);
  // The overlay is CLI only (dsaf inspect --interactive); the MCP tool must not offer it to a model.
  assert.equal(Object.hasOwn(MCP_TOOL_DEFINITIONS.find((t) => t.name === "dsaf_inspect").inputSchema.properties, "interactive"), false);
  // Boolean runtime flags must not be listed as value flags, or `dsaf check` would swallow the argument after them.
  for (const boolFlag of ["--no-sandbox", "--same-origin-only"]) assert.equal(CHECK_VALUE_FLAGS.has(boolFlag), false);

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, "../..");
  const hasRepoScriptsDir = existsSync(join(repoRoot, "bin/dsaf.mjs")) && existsSync(join(repoRoot, "scripts"));
  for (const [name, info] of Object.entries(CLI_COMMANDS)) {
    if (name === "verify" && !hasRepoScriptsDir) continue;
    const absScript = info.script.startsWith("skill/scripts/")
      ? join(scriptDir, info.script.slice("skill/scripts/".length))
      : join(repoRoot, info.script);
    assert.equal(existsSync(absScript), true, `CLI command '${name}' target missing: ${info.script}`);
  }

  const manifest = getManifest(MANIFEST_VERSION);
  assert.equal(manifest.schema, "dsaf-command-manifest/1");
  assert.equal(manifest.version, MANIFEST_VERSION);
  assert.equal(manifest.mcp.toolCount, 16);
  const inspectTool = manifest.mcp.tools.find((t) => t.name === "dsaf_inspect");
  assert.ok(inspectTool?.inputSchema?.anyOf?.some((r) => Array.isArray(r.required) && r.required.includes("cdp") && r.required.includes("target")), "R-18: dsaf_inspect schema must require target alongside cdp");
  assert.ok(manifest.cli.commands.length >= 29);
  assert.ok(manifest.cli.checkValueFlags.includes("--finding-baseline"));
  assert.ok(manifest.cli.checkValueFlags.includes("--ratchet-tolerance"));
  assert.ok(manifest.cli.checkValueFlags.includes("--max-accent-area"));
  assert.ok(manifest.cli.checkValueFlags.includes("--changed"));
  assert.ok(manifest.cli.checkValueFlags.includes("--changed-lines"));
  assert.ok(manifest.cli.checkValueFlags.includes("--profile"));
  assert.ok(manifest.cli.checkValueFlags.includes("--rule-set"));
  assert.ok(manifest.cli.checkValueFlags.includes("--config"));
  assert.equal(wantsJsonError(["--json"]), true);
  assert.equal(wantsJsonError(["--format", "json"]), true);
  assert.equal(wantsJsonError(["--format=json"]), true);
  assert.equal(wantsJsonError(["--format", "dense"]), false);

  const helpText = renderCliHelp(MANIFEST_VERSION);
  assert.match(helpText, new RegExp(`DSAF v${MANIFEST_VERSION.replace(/\./g, "\\.")}`));
  assert.match(helpText, /Usage: dsaf/);
  assert.match(helpText, /\bmanifest\b/);
  assert.match(helpText, /\bds-manifest\b/);
  assert.match(helpText, /\brules\b/);
  assert.match(helpText, /\binspect\b/);

  // Usage text names `dsaf <command>` only inside that command's own script process.
  const REPO_ROOT_FOR_TEST = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const pipeUsage = "Usage: node skill/scripts/audit-pipeline.mjs <target> [--json]";
  const pipeArgv1 = join(REPO_ROOT_FOR_TEST, "skill/scripts/audit-pipeline.mjs");
  assert.equal(cliUsage(pipeUsage, { DSAF_CLI_COMMAND: "check" }, pipeArgv1), "Usage: dsaf check <target> [--json]");
  assert.equal(cliUsage(pipeUsage, {}, pipeArgv1), pipeUsage, "direct node run keeps the script form");
  assert.equal(cliUsage(pipeUsage, { DSAF_CLI_COMMAND: "tokens" }, pipeArgv1), pipeUsage, "an inherited command of another script changes nothing");
  assert.equal(
    cliUsage("  node skill/scripts/ds-manifest.mjs --mode rules [--for <p>]\n  node skill/scripts/ds-manifest.mjs [target]", { DSAF_CLI_COMMAND: "rules" }, join(REPO_ROOT_FOR_TEST, "skill/scripts/ds-manifest.mjs")),
    "  dsaf rules [--for <p>]\n  dsaf rules [target]",
    "a command's default arguments are folded into its name"
  );

  const selfPath = fileURLToPath(import.meta.url);
  const jsonRun = spawnSync(process.execPath, [selfPath, "--json"], { encoding: "utf8" });
  assert.equal(jsonRun.status, 0, `--json must exit 0: ${jsonRun.stderr}`);
  const parsedJson = JSON.parse(jsonRun.stdout);
  assert.equal(parsedJson.schema, "dsaf-command-manifest/1");
  assert.equal(parsedJson.mcp.toolCount, 16);

  const badRun = spawnSync(process.execPath, [selfPath, "--bogus-flag"], { encoding: "utf8" });
  assert.equal(badRun.status, 2, "Unknown flag must exit 2");

  console.log(`COMMAND_MANIFEST_SELF_TEST_PASSED (v${MANIFEST_VERSION} ${manifest.cli.commands.length} CLI commands + ${manifest.mcp.toolCount} MCP tools)`);
  return 0;
}

function main() {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      strict: true,
      allowPositionals: true,
      options: {
        json: { type: "boolean", default: false },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    emitErrorJsonAndExit(2, err instanceof Error ? err.message : String(err), process.argv.slice(2));
  }
  if (values.help) {
    console.log(
      [
        `DSAF v${MANIFEST_VERSION} — Single-Source Command & MCP Tool Manifest`,
        "Usage:",
        "  dsaf manifest [--json] [--self-test] [--help]",
      ].join("\n")
    );
    process.exit(0);
  }
  if (values["self-test"]) {
    process.exit(runSelfTest());
  }
  if (positionals.length > 0) {
    emitErrorJsonAndExit(2, `unexpected argument '${positionals[0]}'.`, process.argv.slice(2));
  }
  const manifest = getManifest(MANIFEST_VERSION);
  if (values.json) {
    process.stdout.write(JSON.stringify(manifest, null, 2) + "\n");
    return; // no process.exit here: it can cut a piped stdout at 8 KiB (seen on macOS, Node 20)
  }
  console.log(`DSAF Command Manifest (v${manifest.version}): ${manifest.cli.commands.length} CLI commands, ${manifest.mcp.toolCount} MCP tools`);
  console.log("Pass --json for machine-readable manifest or `dsaf help` for CLI usage.");
}

if (isDirectCliEntry(import.meta.url)) main();
