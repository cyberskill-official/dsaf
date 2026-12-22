#!/usr/bin/env node
/**
 * DSAF — Shared CI Formatter (SARIF 2.1.0, GitHub Annotations, Dense Agent Output) &
 * 3-Tier Gate / Inline Waiver Engine (`Floor` / `Reflex` / `Finish`).
 * Zero external dependencies.
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readlinkSync, realpathSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { RULE_METADATA, ruleHelpUri } from "./rule-metadata.mjs";
import { MODULE_RULES, attachCustomCatalog, catalogEntryOf, customCatalogEntryOf, mergeModuleEntries } from "./rule-registry.mjs";
import { applyConfigRules, ignoreMatcher, isAncestorBase, loadConfig, lockSourcesOf } from "./config.mjs";
import { isNestedTokenModifierHeader as sharedIsNestedTokenModifierHeader, isTokenDefinitionHeader as sharedIsTokenDefinitionHeader, splitTopLevelCommas as sharedSplitTopLevelCommas } from "./lib/css-core.mjs";
import { canonPathSimple as sharedCanonPathSimple, decodeSourceBytes, writeFileAtomicSafe } from "./lib/fs-safe.mjs";
import { extractTwArbitraryBracket as sharedExtractTwArbitraryBracket } from "./lib/tailwind-core.mjs";
import { openTagSelfCloses } from "./lib/markup-core.mjs";
import { escCtl } from "./term-safe.mjs";
import { DSAF_VERSION } from "./version.mjs";

/** One line of a text log: control characters in it come from repository strings (file names, messages) and are made visible. TAB is kept. */
const escLogLine = (line) => String(line).split("\t").map(escCtl).join("\t");

const GIT_NULL_DEV = process.platform === "win32" ? "NUL" : "/dev/null";
const GIT_SCRUB_ENV_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_EXTERNAL_DIFF",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_EXEC_PATH",
  "GIT_ATTR_SOURCE",
  "GIT_NAMESPACE",
  "GIT_CONFIG_SYSTEM",
];

// Command-line config outranks every config file, including the audited repository's own `.git/config` (or the
// `config` of a bare repository it carries). Each key below names a command git could run, or the switch that allows
// it, for the read-only commands DSAF issues (rev-parse, merge-base, diff, diff-tree, status, ls-files, show, config).
// An older git that does not know a key ignores it.
const GIT_SAFE_CONFIG = [
  "safe.bareRepository=explicit", // a directory shaped like a bare repository is never used unless named with --git-dir
  "core.fsmonitor=false", // runs the configured hook command on diff, status and ls-files
  "core.useBuiltinFSMonitor=false", // the older Git for Windows spelling of the same switch
  `core.hooksPath=${GIT_NULL_DEV}`, // post-index-change and other hooks, also those in .git/hooks
  "core.sshCommand=false",
  "core.pager=cat",
  "diff.external=",
  "diff.ignoreSubmodules=all", // a submodule's own config (filters, fsmonitor) is read by a child git
  "diff.submodule=short", // "diff" or "log" starts a git inside a moved submodule, which runs that submodule's diff drivers
  "log.showSignature=false", // gpg.program on a commit shown with its signature
  "protocol.ext.allow=never",
  "protocol.file.allow=user",
];
// Subcommands that read work-tree files (or may invoke filters/textconv), which runs `filter=<driver>` or `diff.<driver>`.
const GIT_WORKTREE_READERS = new Set(["diff", "diff-files", "diff-index", "status", "show"]);
const GIT_DIFF_READERS = new Set(["diff", "diff-files", "diff-index", "diff-tree", "show", "log", "whatchanged"]);

const gitSafeDirCache = new Map();
/**
 * `safe.directory` entries from the user's system and global config, passed on as command-line config (git honours the
 * setting only from those scopes and the command line). runSafeGit does not read those files, and without this a
 * checkout the user marked safe (a container mount, a CI workspace owned by another user) would be refused.
 */
function inheritedSafeDirectories(env) {
  const key = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_SYSTEM", "PATH"].map((k) => env[k] ?? "").join("\0");
  if (gitSafeDirCache.has(key)) return gitSafeDirCache.get(key);
  const probeEnv = { ...env };
  for (const k of GIT_SCRUB_ENV_KEYS) if (k !== "GIT_CONFIG_SYSTEM") delete probeEnv[k];
  const out = [];
  for (const scope of env.GIT_CONFIG_NOSYSTEM ? ["--global"] : ["--system", "--global"]) {
    const res = spawnSync("git", ["config", scope, "--includes", "-z", "--get-all", "safe.directory"], { encoding: "utf8", env: probeEnv, cwd: tmpdir() });
    if (res.error || res.status !== 0) continue;
    for (const v of String(res.stdout || "").split("\0").slice(0, -1)) if (!/[\r\n]/.test(v)) out.push(v);
  }
  gitSafeDirCache.set(key, out);
  return out;
}

/**
 * Hardened git invocation for untrusted targets. The user's system and global config are not read (GIT_CONFIG_NOSYSTEM,
 * GIT_CONFIG_GLOBAL), except their `safe.directory` entries; inherited repository variables (GIT_DIR, GIT_WORK_TREE,
 * GIT_CONFIG_*) are dropped; GIT_SAFE_CONFIG neutralises every command the repository's own config could make git run;
 * `diff` gets --no-ext-diff, --no-textconv and --ignore-submodules=all, `status` --ignore-submodules=all (the flag, unlike
 * the config key, outranks a `submodule.<name>.ignore` in the repository's config); and for subcommands that read
 * work-tree files, every filter driver the repository configures is emptied. `diff` runs only inside a work tree, never
 * as an implicit `--no-index` comparison of two paths. GIT_OPTIONAL_LOCKS=0 keeps `status` from
 * rewriting the audited repository's index. Leading `-c key=value` pairs in `subArgs` are allowed before the subcommand.
 */
export function runSafeGit(dir, subArgs = [], opts = {}) {
  const absDir = resolve(String(dir || "."));
  const args = Array.isArray(subArgs) ? [...subArgs] : [];
  let subIdx = 0;
  while (args[subIdx] === "-c" && subIdx + 1 < args.length) subIdx += 2;
  const subCmd = String(args[subIdx] || "");
  if (GIT_DIFF_READERS.has(subCmd)) {
    const dashDash = args.indexOf("--", subIdx + 1);
    const flagEnd = dashDash === -1 ? args.length : dashDash;
    for (let k = flagEnd - 1; k > subIdx; k--) {
      if (args[k] === "--textconv" || args[k] === "--ext-diff") args.splice(k, 1);
    }
  }
  const inject = [];
  if (GIT_DIFF_READERS.has(subCmd)) {
    if (!args.includes("--no-ext-diff")) inject.push("--no-ext-diff");
    if (!args.includes("--no-textconv")) inject.push("--no-textconv");
  }
  if ((subCmd === "diff" || subCmd === "diff-files" || subCmd === "diff-index" || subCmd === "status") && !args.some((a) => String(a).startsWith("--ignore-submodules"))) inject.push("--ignore-submodules=all");
  if (inject.length > 0) args.splice(subIdx + 1, 0, ...inject);
  const callerEnv = opts.env || process.env;
  const childEnv = { ...callerEnv };
  for (const k of GIT_SCRUB_ENV_KEYS) delete childEnv[k];
  for (const k of Object.keys(childEnv)) if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(k)) delete childEnv[k];
  childEnv.GIT_CONFIG_NOSYSTEM = "1";
  childEnv.GIT_CONFIG_GLOBAL = GIT_NULL_DEV;
  childEnv.GIT_TERMINAL_PROMPT = "0";
  childEnv.GIT_OPTIONAL_LOCKS = "0";
  const base = ["-C", absDir, "--no-pager"];
  for (const kv of GIT_SAFE_CONFIG) base.push("-c", kv);
  for (const sd of inheritedSafeDirectories(callerEnv)) base.push("-c", `safe.directory=${sd}`);
  const spawnOpts = { encoding: "utf8", maxBuffer: opts.maxBuffer ?? 50 * 1024 * 1024, env: childEnv };
  if (subCmd === "diff") {
    // Outside a work tree (including a bare-shaped directory git refused to use) `git diff a b` silently turns into
    // `git diff --no-index`, comparing two paths on disk: never that.
    const wt = spawnSync("git", [...base, "rev-parse", "--is-inside-work-tree"], spawnOpts);
    if (wt.error) return wt;
    if (wt.status !== 0 || String(wt.stdout).trim() !== "true") {
      return { status: 128, signal: null, stdout: "", stderr: String(wt.stderr || "").trim() || "fatal: not inside a git work tree", error: undefined };
    }
  }
  if (GIT_WORKTREE_READERS.has(subCmd)) {
    // The driver names come from the repository, so they cannot be listed in advance: read them (reading config runs
    // nothing) and empty each one. A name git cannot take as `-c` (it contains "=") stops the command instead.
    const cfg = spawnSync("git", [...base, "config", "-z", "--get-regexp", "^filter\\."], spawnOpts);
    if (cfg.error) return cfg;
    if (cfg.signal || (cfg.status !== 0 && cfg.status !== 1)) {
      return {
        status: cfg.status ?? 128,
        signal: cfg.signal ?? null,
        stdout: "",
        stderr: String(cfg.stderr || "").trim() || `fatal: refusing to run git: failed to read filter configuration (status ${cfg.status ?? "signal"})`,
        error: undefined,
      };
    }
    const names = new Set();
    for (const entry of String(cfg.stdout || "").split("\0")) {
      // -z: "key\nvalue" (or just "key" for a key without a value); the name is what lies between "filter." and the last ".".
      const nl = entry.indexOf("\n");
      const m = /^filter\.(.+)\.[^.]+$/s.exec(nl === -1 ? entry : entry.slice(0, nl));
      if (m) names.add(m[1]);
    }
    for (const name of names) {
      if (/[=\n\r\0]/.test(name)) {
        return { status: 128, signal: null, stdout: "", stderr: `fatal: refusing to run git: the repository configures a filter driver whose name git cannot override (${escCtl(name)})`, error: undefined };
      }
      base.push("-c", `filter.${name}.clean=`, "-c", `filter.${name}.smudge=`, "-c", `filter.${name}.process=`, "-c", `filter.${name}.required=false`);
    }
  }
  if (GIT_DIFF_READERS.has(subCmd)) {
    const dcfg = spawnSync("git", [...base, "config", "-z", "--get-regexp", "^diff\\."], spawnOpts);
    if (dcfg.error) return dcfg;
    if (dcfg.signal || (dcfg.status !== 0 && dcfg.status !== 1)) {
      return {
        status: dcfg.status ?? 128,
        signal: dcfg.signal ?? null,
        stdout: "",
        stderr: String(dcfg.stderr || "").trim() || `fatal: refusing to run git: failed to read diff configuration (status ${dcfg.status ?? "signal"})`,
        error: undefined,
      };
    }
    const diffDrivers = new Set();
    for (const entry of String(dcfg.stdout || "").split("\0")) {
      const nl = entry.indexOf("\n");
      const m = /^diff\.(.+)\.(?:textconv|command|external)$/s.exec(nl === -1 ? entry : entry.slice(0, nl));
      if (m) diffDrivers.add(m[1]);
    }
    for (const name of diffDrivers) {
      if (/[=\n\r\0]/.test(name)) {
        return { status: 128, signal: null, stdout: "", stderr: `fatal: refusing to run git: the repository configures a diff driver whose name git cannot override (${escCtl(name)})`, error: undefined };
      }
      base.push("-c", `diff.${name}.textconv=`, "-c", `diff.${name}.command=`, "-c", `diff.${name}.external=`);
    }
  }
  const finalSpawnOpts = opts.encoding !== undefined ? { ...spawnOpts, encoding: opts.encoding } : spawnOpts;
  return spawnSync("git", [...base, ...args], finalSpawnOpts);
}

export const CI_REPORT_VERSION = DSAF_VERSION;
export const CTRL_PAREN_BEFORE_RE = /(?:^|[^\w$.])(?:if|while|with|for(?:\s+await)?)\s*$/;
export function classifyCtrlParenAt(
  src,
  openParenIdx,
  minStart = 0,
  allowJsx = true,
  skipLineComments = true
) {
  if (!src || openParenIdx <= minStart) return 0;
  if (Array.isArray(src)) {
    let p = openParenIdx - 1;
    while (p >= minStart && /\s/.test(src[p])) p--;
    if (p < minStart || !/[A-Za-z0-9_$]/.test(src[p])) return 0;
    let ks = p;
    while (ks > minStart && /[A-Za-z0-9_$]/.test(src[ks - 1])) ks--;
    let kw = "";
    for (let k = ks; k <= p; k++) kw += src[k];
    const hasDotOrHash = (startIdx) => {
      let d = startIdx - 1;
      while (d >= minStart && /\s/.test(src[d])) d--;
      return d >= minStart && (src[d] === "." || src[d] === "#");
    };
    if (kw === "if" || kw === "while" || kw === "with" || kw === "for") {
      return hasDotOrHash(ks) ? 0 : 1;
    }
    if (kw === "catch" || kw === "switch") {
      return hasDotOrHash(ks) ? 0 : 2;
    }
    if (kw === "await") {
      let prevEnd = ks - 1;
      while (prevEnd >= minStart && /\s/.test(src[prevEnd])) prevEnd--;
      if (prevEnd >= minStart && /[A-Za-z0-9_$]/.test(src[prevEnd])) {
        let prevStart = prevEnd;
        while (prevStart > minStart && /[A-Za-z0-9_$]/.test(src[prevStart - 1])) prevStart--;
        let prevKw = "";
        for (let k = prevStart; k <= prevEnd; k++) prevKw += src[k];
        return prevKw === "for" && !hasDotOrHash(prevStart) ? 1 : 0;
      }
    }
    return 0;
  }
  const s = String(src);
  const skipBack = (pos) =>
    skipLineComments
      ? skipWsAndJsCommentsBack(s, pos, minStart, allowJsx)
      : skipWsAndBlockCommentsBack(s, pos, minStart, true, allowJsx);
  const kwEnd = skipBack(openParenIdx - 1);
  if (kwEnd < minStart || !/[A-Za-z0-9_$]/.test(s[kwEnd])) return 0;
  let kwStart = kwEnd;
  while (kwStart > minStart && /[A-Za-z0-9_$]/.test(s[kwStart - 1])) kwStart--;
  const kw = s.slice(kwStart, kwEnd + 1);
  const hasDotOrHash = (startIdx) => {
    const d = skipBack(startIdx - 1);
    return d >= minStart && (s[d] === "." || s[d] === "#");
  };
  if (kw === "if" || kw === "while" || kw === "with" || kw === "for") {
    return hasDotOrHash(kwStart) ? 0 : 1;
  }
  if (kw === "catch" || kw === "switch") {
    return hasDotOrHash(kwStart) ? 0 : 2;
  }
  if (kw === "await") {
    const prevEnd = skipBack(kwStart - 1);
    if (prevEnd >= minStart && /[A-Za-z0-9_$]/.test(s[prevEnd])) {
      let prevStart = prevEnd;
      while (prevStart > minStart && /[A-Za-z0-9_$]/.test(s[prevStart - 1])) prevStart--;
      return s.slice(prevStart, prevEnd + 1) === "for" && !hasDotOrHash(prevStart) ? 1 : 0;
    }
  }
  return 0;
}

export function isCtrlParenAt(
  src,
  openParenIdx,
  minStart = 0,
  allowJsx = true,
  skipLineComments = true,
  includeCatchSwitch = false
) {
  const code = classifyCtrlParenAt(src, openParenIdx, minStart, allowJsx, skipLineComments);
  return includeCatchSwitch ? code !== 0 : code === 1;
}
export function isCtrlParenBefore(prefix) {
  const s = String(prefix || "");
  return isCtrlParenAt(s, s.length, 0, true, true, false);
}

export function quotedEscLen(str, idx, limit = str.length) {
  return idx + 2 < limit && str[idx + 1] === "\r" && str[idx + 2] === "\n" ? 3 : 2;
}

/** Hand-written entries of the legacy inline rules; module rules (skill/scripts/rules/) are added from their `meta` below. */
export const LEGACY_RULE_CATALOG = {
  // Floor tier — blocking (no inline dsaf-ignore; central waivers require allowFloorWaivers: true), severity: error
  "dsaf/dtcg-circular-ref": {
    id: "dsaf/dtcg-circular-ref",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Circular DTCG token reference detected.",
    help: "Break alias/$ref cycles in your W3C DTCG token graph.",
  },
  "dsaf/dtcg-unresolved-ref": {
    id: "dsaf/dtcg-unresolved-ref",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Unresolved DTCG token alias or $ref.",
    help: "Point token aliases to an existing token path in the token set.",
  },
  "dsaf/dtcg-contrast-fail": {
    id: "dsaf/dtcg-contrast-fail",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Semantic text/surface token pair fails WCAG 2.2 AA (4.5:1).",
    help: "Adjust light/dark semantic token contrast to >= 4.5:1. A pair counts when its names or a declaration show it is used: on-<role> text on that role, the same component, text for the page on the page or a plain surface, or $extensions \"world.cyberskill.dsaf\".contrastWith.",
  },
  "dsaf/dtcg-contrast-possible": {
    id: "dsaf/dtcg-contrast-possible",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Text token is below 4.5:1 on surface tokens that nothing shows it is used on.",
    help: "Check whether the text is drawn on the listed surfaces. Declare a pair that is: name the text on-<role>, or list the surface under $extensions \"world.cyberskill.dsaf\".contrastWith; it is then checked as dsaf/dtcg-contrast-fail.",
  },
  "dsaf/dtcg-invalid-color": {
    id: "dsaf/dtcg-invalid-color",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "DTCG color token value cannot be parsed as a color.",
    help: "Use a 3/4/6/8-digit hex or valid CSS color string, or a DTCG color object with a known colorSpace, 3 numeric components, alpha 0-1 and an optional 6-digit hex.",
  },
  "dsaf/dtcg-invalid-dimension": {
    id: "dsaf/dtcg-invalid-dimension",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "DTCG dimension token value is not a dimension.",
    help: "Use a number with a unit (\"16px\", \"1rem\"), 0, or a DTCG dimension object { value: <number>, unit: \"px\" | \"rem\" }.",
  },
  "dsaf/dtcg-type-mismatch": {
    id: "dsaf/dtcg-type-mismatch",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "DTCG alias points at a token of a different $type.",
    help: "Point the alias at a token of the same $type, or change the token's $type to match its target.",
  },
  "dsaf/dtcg-invalid-font-weight": {
    id: "dsaf/dtcg-invalid-font-weight",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "DTCG font weight is outside 1-1000 or not a DTCG weight keyword.",
    help: "Use a number from 1 to 1000 or a lowercase DTCG keyword (thin, light, regular, medium, semi-bold, bold, black, ...), in a fontWeight token or a typography fontWeight.",
  },
  "dsaf/dtcg-invalid-composite": {
    id: "dsaf/dtcg-invalid-composite",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "DTCG composite, duration, cubicBezier, number or fontFamily token has a missing or wrongly typed value.",
    help: "Give duration tokens a number with the unit ms or s, cubicBezier tokens four numbers (the first and third from 0 to 1), number tokens a JSON number. Give shadow, border, transition, typography, gradient and strokeStyle tokens every required sub-value, each a valid value of its type or an alias to a token of that type.",
  },
  "dsaf/no-transition-all": {
    id: "dsaf/no-transition-all",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Disallowed transition: all / transition-all.",
    help: "Transition explicit GPU-composited properties (opacity, transform, colors) instead of all.",
  },
  "dsaf/no-layout-transition": {
    id: "dsaf/no-layout-transition",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Animating layout geometry property (width, height, top, left).",
    help: "Animate transform or opacity instead of layout-reflow properties.",
  },
  "dsaf/no-100vw": {
    id: "dsaf/no-100vw",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Horizontal overflow risk from 100vw width.",
    help: "Use width: 100% (or w-full) with overflow-x: clip on html, body.",
  },
  "dsaf/no-outline-none-naked": {
    id: "dsaf/no-outline-none-naked",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Focus outline removed without visible replacement ring.",
    help: "Provide a :focus-visible outline (>= 3:1 contrast) or another visible focus indicator: a ring, border, box shadow, underline or background change on focus.",
  },
  "dsaf/no-autoplay-unmuted": {
    id: "dsaf/no-autoplay-unmuted",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Autoplaying <video> missing muted attribute.",
    help: "Add muted (and playsinline) on autoplaying media, or remove autoplay.",
  },
  "dsaf/no-hidden-at-rest": {
    id: "dsaf/no-hidden-at-rest",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Reveal container ships invisible (opacity: 0) at rest.",
    help: "Render visible by default and gate reveal hiding behind .js or @starting-style.",
  },
  "dsaf/floor-waiver-rejected": {
    id: "dsaf/floor-waiver-rejected",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Attempted inline waiver on a Floor rule (inline dsaf-ignore cannot waive Floor rules).",
    help: "Fix the Floor defect directly; inline dsaf-ignore cannot waive Floor rules. Central waivers in .dsaf/waivers.json require allowFloorWaivers: true in dsaf.config.json, owner, approvedBy, and a non-expired expires date.",
  },
  "dsaf/waiver-expired": {
    id: "dsaf/waiver-expired",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "A .dsaf/waivers.json entry is past its `expires` date and no longer waives anything.",
    help: "Fix the waived finding, or have the owner renew the entry with a new `expires` date, or delete the entry.",
  },
  "dsaf/runtime-check-failed": {
    id: "dsaf/runtime-check-failed",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Live runtime accessibility, layout, or contrast check failed.",
    help: "Inspect Playwright runtime output (WCAG contrast, overflow, hit areas, axe-core) and fix Floor failures.",
  },
  "dsaf/regression-detected": {
    id: "dsaf/regression-detected",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Audit scorecard regressed against baseline.",
    help: "Resolve scorecard or floor regressions reported in audit-diff before merging.",
  },
  "dsaf/design-md-contrast-fail": {
    id: "dsaf/design-md-contrast-fail",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "DESIGN.md semantic color pair fails WCAG 2.2 AA contrast.",
    help: "Fix DESIGN.md token contrast pairs so body text >= 4.5:1 and large/UI pairs >= 3.0:1 in Light and Dark modes.",
  },
  "dsaf/token-syntax-contrast": {
    id: "dsaf/token-syntax-contrast",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Syntax punctuation token fails WCAG 2.2 AA (4.5:1) contrast.",
    help: "Raise syntax-punctuation / code-punctuation contrast against code and page surfaces to >= 4.5:1 in Light and Dark.",
  },
  "dsaf/no-hover-on-disabled": {
    id: "dsaf/no-hover-on-disabled",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Hover styles apply to disabled interactive controls.",
    help: "Guard :hover rules with :not(:disabled):not([aria-disabled='true']) or use Tailwind enabled:hover:*.",
  },
  "dsaf/runtime-disabled-hover": {
    id: "dsaf/runtime-disabled-hover",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Disabled interactive control mutates painted styles under forced :hover.",
    help: "Ensure disabled controls emit zero visual paint changes on hover via :not(:disabled):not([aria-disabled='true']).",
  },
  "dsaf/runtime-modal-stack": {
    id: "dsaf/runtime-modal-stack",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Dialog/modal fails top-layer, Escape dismissal ordering, or trigger focus restoration.",
    help: "Use native <dialog>.showModal() or aria-modal='true', dismiss top-most modal first on Escape, and restore focus to trigger.",
  },
  "dsaf/runtime-forced-colors": {
    id: "dsaf/runtime-forced-colors",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Interactive control or focus indicator disappears under forced-colors: active.",
    help: "Preserve >= 1px transparent/SystemColor borders and visible focus outlines in Windows High Contrast / forced-colors mode.",
  },
  "dsaf/runtime-focus-obscured": {
    id: "dsaf/runtime-focus-obscured",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Keyboard-focused element is obscured by sticky/fixed header, footer, or banner (WCAG 2.4.11).",
    help: "Set scroll-padding-top/bottom or adjust sticky/fixed overlay z-index/layout so focused elements stay unobscured.",
  },
  "dsaf/runtime-label-in-name": {
    id: "dsaf/runtime-label-in-name",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Accessible name omits or reorders visible label text (WCAG 2.5.3).",
    help: "Ensure aria-label / aria-labelledby contains the visible label words in order.",
  },
  "dsaf/runtime-pointer-cancellation": {
    id: "dsaf/runtime-pointer-cancellation",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Control triggers irreversible action on down-event instead of up-event (WCAG 2.5.2).",
    help: "Trigger activation on click/pointerup rather than mousedown/pointerdown/touchstart unless abortable or essential.",
  },
  "dsaf/runtime-wai-aria-fail": {
    id: "dsaf/runtime-wai-aria-fail",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Interactive widget fails WAI-ARIA APG keyboard or state contract.",
    help: "Implement standard WAI-ARIA role/aria-selected/aria-expanded/aria-checked attributes and arrow/Escape/Tab keyboard contracts.",
  },
  "dsaf/runtime-broken-image": {
    id: "dsaf/runtime-broken-image",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Visible image failed to load (naturalWidth === 0).",
    help: "Fix broken asset path/URL or provide valid fallback media so naturalWidth > 0.",
  },
  "dsaf/runtime-script-error": {
    id: "dsaf/runtime-script-error",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Uncaught runtime pageerror or console.error detected.",
    help: "Resolve runtime JavaScript exceptions before shipping.",
  },
  "dsaf/brand-drift-fail": {
    id: "dsaf/brand-drift-fail",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Live rendered colors, fonts, or radii drift from DESIGN.md tokens.",
    help: "Align rendered UI styles to DESIGN.md semantic colors, typography stacks, and rounded scale tokens.",
  },
  "dsaf/design-md-broken-ref": {
    id: "dsaf/design-md-broken-ref",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "DESIGN.md links to a missing local file or nonexistent heading/HTML anchor.",
    help: "Fix broken relative paths or #anchor fragments referenced inside DESIGN.md.",
  },

  // Reflex tier — waivable on the record with concrete reason >= 12 chars
  "dsaf/hardcoded-color": {
    id: "dsaf/hardcoded-color",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Hardcoded color literal outside token definitions.",
    help: "Bind to a semantic CSS var() / DTCG token, or waive reflex with dsaf-ignore. `dsaf fix` replaces the literal with var(--token) only for an exact match to exactly one CSS custom property that is defined once, at :root or in Tailwind @theme, to a static color, and only where the literal is a plain property value in a stylesheet or a .vue, .svelte or .html <style> block (not a string, comment, url(), var() fallback, token or theme block, or Sass or Less function argument); near matches need --allow-near, and every other finding is listed as skipped with the reason.",
  },
  "dsaf/important-override": {
    id: "dsaf/important-override",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "!important specificity override detected.",
    help: "Resolve specificity via layers/tokens or document concrete waiver reason.",
  },
  "dsaf/off-grid-spacing": {
    id: "dsaf/off-grid-spacing",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Off-grid px spacing outside 4px/8px rhythm.",
    help: "Use spacing scale tokens or add explicit reflex optical-nudge reason.",
  },
  "dsaf/tailwind-arbitrary": {
    id: "dsaf/tailwind-arbitrary",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Tailwind arbitrary hex/px bracket utility.",
    help: "Promote repeated values into @theme tokens instead of arbitrary brackets.",
  },
  "dsaf/tailwind-theme-contract": {
    id: "dsaf/tailwind-theme-contract",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Tailwind v4 utility has no @theme variable in the namespace that generates it.",
    help: "Declare the value under its Tailwind v4 namespace in @theme (--color-*, --spacing-*, --radius-*, --text-*) or use a utility the theme defines.",
  },
  "dsaf/waiver-reason-weak": {
    id: "dsaf/waiver-reason-weak",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "dsaf-ignore waiver missing concrete justification (>= 12 chars).",
    help: "Add `-- <project-specific rationale>` (at least 12 characters, non-boilerplate).",
  },
  "dsaf/waiver-malformed": {
    id: "dsaf/waiver-malformed",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "dsaf-ignore comment is malformed or names an unknown rule, so it waives nothing.",
    help: "Write `dsaf-ignore dsaf/<rule-id> -- <reason>` with exactly one rule id from the catalog (`dsaf rules --for <paths>` or `docs/rules-reference.md`).",
  },
  "dsaf/token-skeleton-contrast": {
    id: "dsaf/token-skeleton-contrast",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Skeleton loader token contrast below 1.2:1 at 0.925 pulse peak.",
    help: "Adjust skeleton token lightness so 0.925 alpha over surface clears >= 1.2:1 in Light and Dark.",
  },
  "dsaf/no-unguarded-ime-keydown": {
    id: "dsaf/no-unguarded-ime-keydown",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Keydown handler for Enter/Escape/Tab lacks IME composition guard.",
    help: "Check event.isComposing or event.keyCode === 229 before acting on Enter, Escape, or Tab.",
  },
  "dsaf/disabled-cursor": {
    id: "dsaf/disabled-cursor",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Disabled control displays cursor: pointer.",
    help: "Use cursor: default or cursor: not-allowed on :disabled / [aria-disabled='true'] controls.",
  },
  "dsaf/no-physical-properties": {
    id: "dsaf/no-physical-properties",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Physical directional CSS/Tailwind property used in RTL-aware context.",
    help: "Replace left/right physical properties with logical inline-start/end equivalents (ms-/me-/ps-/pe-/start-/end-).",
  },
  "dsaf/focus-outline-keyboard-only": {
    id: "dsaf/focus-outline-keyboard-only",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Focus ring triggers on pointer :focus without :focus-visible.",
    help: "Pair or replace :focus / focus:ring-* with :focus-visible / focus-visible:ring-* for keyboard-only rings.",
  },
  "dsaf/no-classname-clobber": {
    id: "dsaf/no-classname-clobber",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Component accepts className prop but renders static className.",
    help: "Merge incoming className with component defaults instead of overwriting caller classes.",
  },
  "dsaf/no-dark-variant-override": {
    id: "dsaf/no-dark-variant-override",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Tailwind dark:* color utility set to a raw palette color or literal.",
    help: "Replace dark:bg-*/dark:text-*/dark:border-* utilities whose value is a default-palette color (dark:bg-zinc-900, dark:text-white) or an arbitrary literal (dark:bg-[#111]) with a semantic token that already switches in dark mode. Token names (dark:bg-muted), var() values, palette names the project theme defines itself and the transparent/current/inherit keywords are not reported.",
  },
  "dsaf/no-spectral-tailwind-color": {
    id: "dsaf/no-spectral-tailwind-color",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Raw Tailwind spectral palette utility used where semantic tokens exist.",
    help: "Replace raw spectral utilities (e.g., bg-red-500, text-slate-600) with semantic design tokens.",
  },
  "dsaf/token-role-mismatch": {
    id: "dsaf/token-role-mismatch",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Semantic token utility applied to mismatched CSS property role.",
    help: "Match surface/background tokens to bg-* and foreground/ink tokens to text-* utilities. The role comes from the last role segment of the name (surface-foreground is a text token). Not reported: a background or border tint at 50% opacity or less (text is reported at any opacity), an inverted pair on the same element (bg-foreground text-background), and a foreground-token background on a small mark (dot, thumb, caret, hairline) sized in the same class list.",
  },
  "dsaf/no-useless-hover": {
    id: "dsaf/no-useless-hover",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "hover:* utility applied to non-interactive element.",
    help: "Remove hover:* from static elements or use an interactive element/group trigger.",
  },
  "dsaf/no-component-color-override": {
    id: "dsaf/no-component-color-override",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Direct color class or inline style overrides imported DS component.",
    help: "Use documented DS component variants/props rather than overriding colors externally.",
  },
  "dsaf/runtime-disabled-cursor": {
    id: "dsaf/runtime-disabled-cursor",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Hit-tested disabled control resolves non-default cursor at runtime.",
    help: "Set cursor: default or not-allowed on disabled controls (or seal pointer-events consistently).",
  },
  "dsaf/craft-gray-on-color": {
    id: "dsaf/craft-gray-on-color",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Low-chroma neutral gray text rendered over a chromatic surface.",
    help: "Tint text toward the chromatic surface hue or use crisp high-contrast ink.",
  },
  "dsaf/craft-concentric-radius": {
    id: "dsaf/craft-concentric-radius",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Nested container border-radius breaks concentric geometry (R_inner = max(0, R_outer - padding)).",
    help: "Set child radius <= max(0, parentRadius - padding) within 6px tolerance.",
  },
  "dsaf/craft-control-rhythm": {
    id: "dsaf/craft-control-rhythm",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Adjacent sibling controls on a horizontal row differ in height (> 2px) or centerline (> 3px).",
    help: "Match control heights and vertical alignment across sibling buttons/inputs in the same row.",
  },
  "dsaf/craft-cramped-padding": {
    id: "dsaf/craft-cramped-padding",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Bordered or filled container has cramped internal padding.",
    help: "Give panels/cards >= 8px internal padding so text never crowds container borders.",
  },
  "dsaf/craft-tight-leading": {
    id: "dsaf/craft-tight-leading",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Multi-line prose line-height/font-size ratio is below 1.35.",
    help: "Increase multi-line body copy line-height to >= 1.4..1.65 for comfortable vertical tracking.",
  },
  "dsaf/craft-line-length": {
    id: "dsaf/craft-line-length",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Prose line measure falls outside the 35ch..80ch reading band.",
    help: "Constrain prose blocks with max-width around 60ch..72ch and widen overly narrow columns.",
  },
  "dsaf/craft-heading-skip": {
    id: "dsaf/craft-heading-skip",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Heading hierarchy skips one or more levels (e.g. h1 -> h3).",
    help: "Step heading tags sequentially (h1 -> h2 -> h3) without skipping outline levels.",
  },
  "dsaf/craft-tiny-text": {
    id: "dsaf/craft-tiny-text",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Visible UI or body text renders smaller than 11px.",
    help: "Raise readable text sizes to >= 12px (and >= 16px on coarse mobile inputs/body).",
  },
  "dsaf/craft-text-occlusion": {
    id: "dsaf/craft-text-occlusion",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Visible text is occluded or covered by an overlapping layer.",
    help: "Resolve overlapping fixed/absolute layers or z-index collisions obscuring readable text.",
  },
  "dsaf/craft-clipped-overflow": {
    id: "dsaf/craft-clipped-overflow",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Container clips overflowing child content without scrolling or intentional ellipsis.",
    help: "Allow wrapping, expand container track sizing (minmax(0, 1fr)), or provide explicit horizontal scroll.",
  },
  "dsaf/multipage-inconsistency": {
    id: "dsaf/multipage-inconsistency",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Color palette, typography scale, radius, or spacing diverges across audited routes.",
    help: "Share canonical semantic tokens and typography/spacing scales uniformly across routes.",
  },
  "dsaf/deprecated-prop-used": {
    id: "dsaf/deprecated-prop-used",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Deprecated design system component prop usage detected.",
    help: "Migrate deprecated component props configured in .dsaf/rules.json to supported API props.",
  },
  "dsaf/waiver-receipt-drift": {
    id: "dsaf/waiver-receipt-drift",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "SHA-256 waiver or N/A evidence receipt drifted from source bytes.",
    help: "Re-verify the waived/N/A target file and refresh evidence receipts (`dsaf doctor --refresh-receipts`) or resolve the finding.",
  },
  "dsaf/new-drift-finding": {
    id: "dsaf/new-drift-finding",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "New unbaselined design system or UI drift finding introduced relative to baseline.",
    help: "Resolve the newly introduced drift finding or review and update the finding baseline.",
  },
  "dsaf/policy-changed": {
    id: "dsaf/policy-changed",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "The gate's own policy (config, waivers or finding baseline) changed in the same diff (--changed-lines).",
    help: "Review the change to the policy file on its own merits. To keep policy out of a pull request's reach, run with --config <file outside the checkout>.",
  },
  "dsaf/token-cvd-indistinct": {
    id: "dsaf/token-cvd-indistinct",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Semantic status or chart colors collapse under Machado 2009 color-vision deficiency simulation (ΔE < 8).",
    help: "Change the lightness or hue of one colour of the pair (e.g. emerald-teal vs red, brighter yellow/amber) so every simulated deficiency keeps ΔE >= 8, or make sure the two never rely on colour alone (an icon or a text label).",
  },
  "dsaf/design-md-token-like-ignored": {
    id: "dsaf/design-md-token-like-ignored",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Token-like hex or CSS dimension literal placed under an unrecognized DESIGN.md YAML key.",
    help: "Move color/dimension values into colors, spacing, rounded, or typography token groups.",
  },
  "dsaf/dtcg-missing-type": {
    id: "dsaf/dtcg-missing-type",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "DTCG token has no $type on itself or any ancestor group.",
    help: "Add \"$type\" to the token or to its group so tools know how to validate and transform the value.",
  },
  "dsaf/dtcg-legacy-key": {
    id: "dsaf/dtcg-legacy-key",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Legacy un-prefixed value/type key mixed into a DTCG token file.",
    help: "Rename \"value\" to \"$value\" and \"type\" to \"$type\"; DTCG tools ignore keys without the $ prefix.",
  },
  "dsaf/dtcg-invalid-name": {
    id: "dsaf/dtcg-invalid-name",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "DTCG token or group name contains \".\", \"{\" or \"}\", or is an undefined $-property.",
    help: "Rename the token or group without \".\", \"{\" or \"}\", and keep $-prefixed keys to the properties the format defines ($value, $type, $description, $extensions, $deprecated, $ref, $extends, $schema); put tool data in $extensions.",
  },
  "dsaf/design-md-missing-primary": {
    id: "dsaf/design-md-missing-primary",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "DESIGN.md colors define no primary color.",
    help: "Add a `primary` entry under `colors:` (the DESIGN.md spec's main brand/action color), or name the existing brand color `primary`.",
  },
  "dsaf/design-md-invalid-color": {
    id: "dsaf/design-md-invalid-color",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "DESIGN.md color value cannot be parsed as a color.",
    help: "Use a quoted 3/4/6/8-digit hex such as \"#1d4ed8\", a CSS color function (rgb(), hsl(), oklch() ...), a named color, or a {colors.x} reference.",
  },
  "dsaf/design-md-duplicate-key": {
    id: "dsaf/design-md-duplicate-key",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "DESIGN.md key defined twice in the same YAML mapping or color table.",
    help: "Keep one definition of the key, or rename the second one; YAML parsers disagree on which duplicate wins.",
  },
  "dsaf/design-md-unquoted-hex": {
    id: "dsaf/design-md-unquoted-hex",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "DESIGN.md hex color written without quotes, which YAML reads as a comment.",
    help: "Quote the value (`primary: \"#1b2a33\"`); DSAF reads the unquoted hex as the color, but YAML and other DESIGN.md tools see an empty value.",
  },
  "dsaf/ci-soft-skip": {
    id: "dsaf/ci-soft-skip",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Requested optional audit stage was soft-skipped (e.g., missing browser dependency or logic-only PR skip).",
    help: "Install runtime dependencies or disable soft-skip bypasses before merging to protected branches.",
  },
  "dsaf/provenance-stale": {
    id: "dsaf/provenance-stale",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Compiled token/CSS/JS bundle SHA-256 provenance does not match current source tokens.",
    help: "Rebuild design token outputs and refresh provenance hashes before release.",
  },

  // Finish tier — non-blocking advisories & hygiene
  "dsaf/semantic-orphan-var": {
    id: "dsaf/semantic-orphan-var",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Unused semantic CSS custom property.",
    help: "Consume the token in components or prune dead semantic tokens.",
  },
  "dsaf/unused-ignore": {
    id: "dsaf/unused-ignore",
    tier: "finish",
    defaultLevel: "warning",
    shortDescription: "Stale dsaf-ignore comment did not match any finding.",
    help: "Remove obsolete dsaf-ignore directives to keep waivers honest.",
  },
  "dsaf/design-md-incomplete": {
    id: "dsaf/design-md-incomplete",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "DESIGN.md omits required state parity, accessibility, or design-intent sections.",
    help: "Complete Light/Dark parity, state tokens, motion/RTL/focus contracts, and all 7 design-intent sections in DESIGN.md.",
  },
  "dsaf/css-proliferation": {
    id: "dsaf/css-proliferation",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Stylesheet complexity or proliferation threshold exceeded.",
    help: "Consolidate duplicate z-index/shadow/radius/duration values and reduce selector specificity depth.",
  },
  "dsaf/craft-heading-orphan": {
    id: "dsaf/craft-heading-orphan",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Multi-line heading leaves a single-word orphan straggler on the final line.",
    help: "Apply text-wrap: balance or refine headline phrasing to eliminate 1-word orphan lines.",
  },
  "dsaf/craft-justified-text": {
    id: "dsaf/craft-justified-text",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Full-justified text alignment introduces uneven inter-word spacing rivers.",
    help: "Use text-align: start for clean rag and consistent word spacing.",
  },
  "dsaf/craft-all-caps-body": {
    id: "dsaf/craft-all-caps-body",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Long body prose rendered in all-uppercase reduces reading speed.",
    help: "Reserve uppercase for brief micro-labels/eyebrows and keep body copy in sentence case.",
  },
  "dsaf/craft-edge-flush": {
    id: "dsaf/craft-edge-flush",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Card container sits flush against the viewport edge without horizontal padding.",
    help: "Add horizontal page gutter padding around non-full-bleed cards on mobile and desktop.",
  },
  "dsaf/slop-ai-tell": {
    id: "dsaf/slop-ai-tell",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Advisory AI-slop aesthetic tell detected (non-Floor guidance).",
    help: "Replace generic template tells (rounded-box accent borders, nested cards, gradient text, dark glows, marquee, em-dash overuse) with domain-authentic craft.",
  },
  "dsaf/adoption-low": {
    id: "dsaf/adoption-low",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Design system component adoption is below target threshold (< 50%).",
    help: "Replace raw native HTML controls (<button>, <input>, <select>, <textarea>, <dialog>, <table>) with canonical DS components.",
  },
  "dsaf/story-coverage-gap": {
    id: "dsaf/story-coverage-gap",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Storybook story coverage for exported DS components is below 80%.",
    help: "Add *.stories.(js|jsx|ts|tsx|mdx) coverage for exported design system components.",
  },
  "dsaf/design-md-orphan-token": {
    id: "dsaf/design-md-orphan-token",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Color token defined in DESIGN.md has zero references across components, aliases, or prose.",
    help: "Bind the token in components/aliases or prune unused non-MD3-family tokens.",
  },
  "dsaf/design-md-section-order": {
    id: "dsaf/design-md-section-order",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "DESIGN.md top-level sections appear out of canonical specification order.",
    help: "Run `dsaf fix <target> --rule design-md-section-order --apply` or `dsaf design-md <target> --fix-order` to reorder deterministically. When sections would move while an HTML comment or code fence is left open, both refuse and leave the file unchanged: close it first.",
  },
  "dsaf/token-grade-contrast": {
    id: "dsaf/token-grade-contrast",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Numbered tonal color scale fails grade-difference contrast invariant (diff >= 500/50 -> 4.5:1).",
    help: "Recalibrate luminance steps across numbered scale grades (e.g., 50..950) so magic-number contrast holds.",
  },
  "dsaf/manifest-coverage-gap": {
    id: "dsaf/manifest-coverage-gap",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Shipped component or template file is omitted from _ds_manifest.json / .dsaf/ds-manifest.json.",
    help: "Register shipped UI files in the DS manifest or add a documented allowlist entry.",
  },
  // Wave 6 (v0.17.0): Forensic Browser 2.0
  "dsaf/runtime-focus-pixel-fail": {
    id: "dsaf/runtime-focus-pixel-fail",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Keyboard focus indicator fails WCAG 2.4.7 / 2.4.13 pixel-diff visibility threshold.",
    help: "Ensure focused interactive elements render a visible >= 1px (>= 2px for --focus-aaa) outline or border change with >= 3:1 contrast against adjacent pixels.",
  },
  "dsaf/runtime-text-spacing-clip": {
    id: "dsaf/runtime-text-spacing-clip",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Text clips or overflows under WCAG 1.4.12 text-spacing overrides.",
    help: "Replace fixed pixel heights/line-clamp on text containers with min-height and fluid spacing so line-height 1.5, letter-spacing 0.12em, word-spacing 0.16em, and paragraph spacing 2em do not clip content.",
  },
  "dsaf/runtime-zoom-200-clip": {
    id: "dsaf/runtime-zoom-200-clip",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Page overflows horizontally or clips interactive controls at WCAG 1.4.4 200% font-size zoom.",
    help: "Use rem/em fluid layouts instead of fixed px widths/heights so content reflows cleanly when root font size doubles to 32px.",
  },
  "dsaf/runtime-ios-input-zoom": {
    id: "dsaf/runtime-ios-input-zoom",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Form input font-size is below 16px on mobile viewports, triggering automatic iOS Safari zoom.",
    help: "Set mobile input, select, and textarea font-size to at least 16px (1rem) to prevent disorienting viewport zoom on iOS Safari.",
  },
  "dsaf/runtime-dark-light-patch": {
    id: "dsaf/runtime-dark-light-patch",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Bright un-themed light patch detected on dark-mode page surface.",
    help: "Bind container and widget backgrounds to semantic dark-mode surface tokens rather than inheriting white defaults.",
  },
  "dsaf/runtime-theme-scope-leak": {
    id: "dsaf/runtime-theme-scope-leak",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Nested theme scope or portal fails to inherit the active light/dark theme tokens.",
    help: "Mirror active data-theme/class attributes or CSS custom properties into nested ThemeScope wrappers and portal roots.",
  },
  "dsaf/runtime-diacritic-clip": {
    id: "dsaf/runtime-diacritic-clip",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Accented uppercase/lowercase diacritics clip vertically or overflow button/heading ink-box.",
    help: "Increase line-height (>= 1.25) and avoid tight overflow: hidden boxes so Vietnamese/Unicode stacked diacritics render without clipping.",
  },
  "dsaf/runtime-invalid-disabled-distinction": {
    id: "dsaf/runtime-invalid-disabled-distinction",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Invalid and disabled form states are perceptually indistinguishable (OKLab Delta-E < 8).",
    help: "Differentiate aria-invalid and disabled controls by hue/border/iconography (OKLab Delta-E >= 8) so validation errors cannot be mistaken for disabled states.",
  },
  "dsaf/runtime-zero-js-fail": {
    id: "dsaf/runtime-zero-js-fail",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Primary content or above-the-fold layout collapses when JavaScript execution is disabled.",
    help: "Ensure SSR/progressive-enhancement fallback renders legible primary content even when client JavaScript is disabled or slow to hydrate.",
  },
  "dsaf/craft-accent-area-budget": {
    id: "dsaf/craft-accent-area-budget",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "High-saturation accent color exceeds screen-area budget (default <= 10%).",
    help: "Reserve brand accent hues for primary actions and focal highlights (keep total screen-area coverage within --max-accent-area budget, default 10%).",
  },
  // Wave 7 (v0.17.0): Mode S Enterprise, Motion Recipe, 20-APG Parity & Spec-from-Config
  "dsaf/rsc-barrel-use-client": {
    id: "dsaf/rsc-barrel-use-client",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Mode S barrel index re-exports multiple modules with a blanket 'use client' directive, breaking RSC tree-shaking.",
    help: "Move 'use client' directives into individual client leaf components instead of package/folder index barrels.",
  },
  "dsaf/registry-schema-invalid": {
    id: "dsaf/registry-schema-invalid",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Component registry.json fails schema invariants or references unsafe file paths.",
    help: "Ensure registry.json defines name and items[] with name/type/files[] using safe repo-relative paths.",
  },
  "dsaf/optional-peer-leak": {
    id: "dsaf/optional-peer-leak",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Core DS entrypoint statically imports a peerDependenciesMeta optional package without isolation.",
    help: "Lazy-import or isolate optional peer dependencies in dedicated sub-path adapters so core consumers never bundle unused peers.",
  },
  "dsaf/duplicate-animation-lib": {
    id: "dsaf/duplicate-animation-lib",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Multiple competing runtime animation libraries declared in the same design system package.",
    help: "Standardize on a single motion library (or CSS motion tokens) to keep bundle weight and timing consistent.",
  },
  "dsaf/motion-raw-timing": {
    id: "dsaf/motion-raw-timing",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Raw transition/animation duration or cubic-bezier timing literal used where motion tokens exist.",
    help: "Replace hardcoded transition/animation durations and easings with semantic var(--motion-*) / var(--duration-*) tokens.",
  },
  "dsaf/bundle-gzip-budget": {
    id: "dsaf/bundle-gzip-budget",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Built CSS or JS bundle exceeds Mode S gzip size budget (30 KB CSS / 150 KB JS default).",
    help: "Tree-shake, split entrypoints, or trim unused CSS/runtime dependencies so compressed first-load assets fit budget.",
  },
  "dsaf/component-parity-gap": {
    id: "dsaf/component-parity-gap",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Exported DS component is missing one or more required parity artifacts (Story, Test, Docs, or AI manifest).",
    help: "Maintain 5-way parity (Component, Story, Test, Docs/MDX, AI manifest entry) across every shipped DS component.",
  },
  "dsaf/bilingual-parity-gap": {
    id: "dsaf/bilingual-parity-gap",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Locale translation files diverge on keys relative to the primary locale dictionary.",
    help: "Sync missing locale keys across locales/*.json / i18n/*.json before shipping.",
  },
  "dsaf/llms-txt-missing": {
    id: "dsaf/llms-txt-missing",
    tier: "finish",
    defaultLevel: "note",
    shortDescription: "Design system repository lacks a root llms.txt or docs/llms.txt agent index.",
    help: "Generate llms.txt with `dsaf guardrails --llms-txt` to index DESIGN.md, tokens, and components for coding agents.",
  },
  // Wave 8 (v0.17.0): WCAG 1.4.10 400% Reflow & Shadow DOM ::part() Styling Guard
  "dsaf/runtime-reflow-400-overflow": {
    id: "dsaf/runtime-reflow-400-overflow",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Page overflows horizontally or clips interactive controls at WCAG 1.4.10 400% Reflow (320px CSS viewport).",
    help: "Use fluid grid/flex wrapping and relative widths so vertical-scrolling layouts reflow cleanly at 320px (400% zoom from 1280px) without two-dimensional scrolling.",
  },
  "dsaf/shadow-part-drift": {
    id: "dsaf/shadow-part-drift",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Shadow DOM ::part() selector overrides Web Component styling with hardcoded colors, !important, or un-tokenized values.",
    help: "Style Web Component ::part() surfaces using semantic CSS custom properties (var(--*)) without !important overrides.",
  },
  // Wave 9 (v0.18.0): Runtime Table Headers & Static HTML/JSX Accessibility (R1.3 / R2)
  "dsaf/runtime-table-headers": {
    id: "dsaf/runtime-table-headers",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Data <table> lacks semantic header cells (<th>, role='columnheader', or role='rowheader').",
    help: "Add semantic <th> header cells (with scope='col'/'row' where appropriate) to data tables, or role='presentation' for layout tables.",
  },
  "dsaf/runtime-overflow": {
    id: "dsaf/runtime-overflow",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Rendered content overflows the viewport or its own box horizontally.",
    help: "Remove fixed widths or add wrapping/scroll containers so nothing overflows at the audited viewports.",
  },
  "dsaf/runtime-layout-clip": {
    id: "dsaf/runtime-layout-clip",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Rendered header, badge, table or inline control is crushed or clipped.",
    help: "Give the element room (wrap, min-width, scroll container) so its content is fully visible.",
  },
  "dsaf/runtime-target-size": {
    id: "dsaf/runtime-target-size",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Rendered pointer target is smaller than 24x24 CSS px or clipped by the viewport.",
    help: "Make the target at least 24x24 CSS px (or give it 24px of clear spacing) and keep it inside the viewport.",
  },
  "dsaf/runtime-contrast": {
    id: "dsaf/runtime-contrast",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Rendered text or control boundary fails WCAG contrast.",
    help: "Raise text contrast to 4.5:1 (3:1 large text) and form control boundaries (input, select, textarea) to 3:1 against their rendered background (low-contrast borders on text-labeled buttons and links are reported at Finish tier as non-blocking advice).",
  },
  "dsaf/runtime-focus-leak": {
    id: "dsaf/runtime-focus-leak",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Element is focusable while visually hidden or inert.",
    help: "Remove hidden elements from the tab order (hidden, inert, or tabindex=-1) until they are shown.",
  },
  "dsaf/runtime-keyboard-trap": {
    id: "dsaf/runtime-keyboard-trap",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Keyboard focus cannot leave a component with Tab.",
    help: "Let Tab and Shift+Tab move focus out of the component, or document a standard exit key (WCAG 2.1.2).",
  },
  "dsaf/runtime-disabled-contrast": {
    id: "dsaf/runtime-disabled-contrast",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Page-styled disabled control label is below 3:1 contrast.",
    help: "Keep disabled labels readable (about 3:1 or more); disabled controls are exempt from WCAG 1.4.3, so this is advice.",
  },
  "dsaf/runtime-covered-text": {
    id: "dsaf/runtime-covered-text",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Rendered text is covered by another element.",
    help: "Fix stacking or layout so no element paints over readable text.",
  },
  "dsaf/runtime-rtl": {
    id: "dsaf/runtime-rtl",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Right-to-left page fails direction or alignment checks.",
    help: "Set dir='rtl' on right-to-left content, avoid letter-spacing on Arabic script and use logical alignment.",
  },
  "dsaf/runtime-shell-contract": {
    id: "dsaf/runtime-shell-contract",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Preview Shell draft does not meet the canonical shell contract.",
    help: "Clone skill/resources/preview-shell.html and keep its toolbar, panes, states and theme controls intact.",
  },
  "dsaf/runtime-interaction-fail": {
    id: "dsaf/runtime-interaction-fail",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "An interaction (live probe of tabs, disclosure, theme toggle, or a declared `--actions` step) failed or left the page in a broken state.",
    help: "Make the control keep the page on the same URL, restore its state and avoid overflow after interaction.",
  },
  "dsaf/runtime-screenshot-diff": {
    id: "dsaf/runtime-screenshot-diff",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Screenshot differs from the baseline beyond the allowed threshold.",
    help: "Review the visual change; update the baseline if it is intended.",
  },
  "dsaf/runtime-wiring-diff": {
    id: "dsaf/runtime-wiring-diff",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Redesign dropped links, forms, field names, ids or test ids that existed before.",
    help: "Restore the dropped wiring or confirm each removal is intended.",
  },
  "dsaf/a11y-image-alt": {
    id: "dsaf/a11y-image-alt",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<img> element is missing an alt attribute.",
    help: "Provide descriptive alt text on <img>, or alt='' / aria-hidden='true' / role='presentation' for decorative images.",
  },
  "dsaf/a11y-html-has-lang": {
    id: "dsaf/a11y-html-has-lang",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<html> document element is missing a non-empty lang attribute.",
    help: "Set a valid BCP 47 language code on <html> (e.g. <html lang='en'>).",
  },
  "dsaf/a11y-document-title": {
    id: "dsaf/a11y-document-title",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "HTML document is missing a non-empty <title> element.",
    help: "Add a descriptive, non-empty <title> inside <head>.",
  },
  "dsaf/a11y-label": {
    id: "dsaf/a11y-label",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Form control (<input>/<textarea>) lacks an accessible label, or <label> is unassociated.",
    help: "Associate a <label for/htmlFor='id'>, wrap the control in <label>, or add aria-label / aria-labelledby.",
  },
  "dsaf/a11y-select-name": {
    id: "dsaf/a11y-select-name",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<select> element is missing an accessible label or name.",
    help: "Associate a <label for/htmlFor='id'>, wrap <select> in <label>, or provide aria-label / aria-labelledby.",
  },
  "dsaf/a11y-click-events-have-key-events": {
    id: "dsaf/a11y-click-events-have-key-events",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Clickable non-interactive element lacks a keyboard event handler.",
    help: "Use a native <button>/<a> element, or pair onClick with onKeyDown/onKeyUp/onKeyPress.",
  },
  "dsaf/a11y-interactive-supports-focus": {
    id: "dsaf/a11y-interactive-supports-focus",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Element with an interactive ARIA role is not focusable (missing tabindex).",
    help: "Use a natively focusable HTML element or add tabIndex={0} / tabindex='0' alongside keyboard handlers.",
  },
  "dsaf/a11y-positive-tabindex": {
    id: "dsaf/a11y-positive-tabindex",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Positive tabindex (> 0) disrupts natural keyboard focus order.",
    help: "Use tabindex='0' or tabindex='-1' and rely on DOM order instead of positive tabindex values.",
  },
  "dsaf/a11y-no-autofocus": {
    id: "dsaf/a11y-no-autofocus",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "autoFocus / autofocus attribute unexpectedly moves user focus on mount.",
    help: "Remove autofocus / autoFocus unless focus transfer is explicitly triggered by user action in a modal/dialog.",
  },
  "dsaf/a11y-aria-roles": {
    id: "dsaf/a11y-aria-roles",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Invalid or non-standard WAI-ARIA role value.",
    help: "Use a valid WAI-ARIA 1.2 role name.",
  },
  "dsaf/a11y-aria-props": {
    id: "dsaf/a11y-aria-props",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Invalid or misspelled aria-* attribute name.",
    help: "Replace with a valid WAI-ARIA 1.2 aria-* attribute name.",
  },
  "dsaf/a11y-aria-valid-attr-value": {
    id: "dsaf/a11y-aria-valid-attr-value",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Invalid literal value for a WAI-ARIA attribute.",
    help: "Provide a valid value matching the WAI-ARIA attribute type (e.g. 'true'/'false' for boolean ARIA attributes).",
  },
  "dsaf/a11y-aria-required-attr": {
    id: "dsaf/a11y-aria-required-attr",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Element with ARIA role is missing one or more required ARIA attributes.",
    help: "Add the required ARIA state/property attributes for the declared role (e.g. aria-checked for checkbox/switch, aria-expanded for combobox).",
  },
  "dsaf/a11y-aria-hidden-focus": {
    id: "dsaf/a11y-aria-hidden-focus",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Focusable element is nested inside an aria-hidden='true' container.",
    help: "Remove focusable controls from aria-hidden='true' subtrees or set tabindex='-1' and inert.",
  },
  "dsaf/a11y-media-has-caption": {
    id: "dsaf/a11y-media-has-caption",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Unmuted <video> element is missing a captions/subtitles <track>.",
    help: "Add <track kind='captions' src='...' /> (or mark decorative/ambient video as muted).",
  },
  "dsaf/a11y-frame-title": {
    id: "dsaf/a11y-frame-title",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<iframe> element is missing a non-empty title or accessible name.",
    help: "Add a descriptive title attribute (or aria-label / aria-labelledby) to every non-hidden <iframe>.",
  },
  "dsaf/a11y-no-duplicate-id": {
    id: "dsaf/a11y-no-duplicate-id",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Duplicate static id attribute detected within the same file.",
    help: "Ensure every id attribute in a document/template is unique so label/ARIA references resolve unambiguously.",
  },
  "dsaf/a11y-nested-interactive": {
    id: "dsaf/a11y-nested-interactive",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Interactive element nested inside another interactive <a> or <button>.",
    help: "Flatten nested interactive controls so buttons, links, and inputs are siblings rather than ancestors/descendants.",
  },
  "dsaf/a11y-button-name": {
    id: "dsaf/a11y-button-name",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<button> element lacks discernible text or an accessible name.",
    help: "Provide visible button text, aria-label, aria-labelledby, title, or an accessible child (<img alt> / <svg aria-label>).",
  },
  "dsaf/a11y-link-name": {
    id: "dsaf/a11y-link-name",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<a href> link lacks discernible text or an accessible name.",
    help: "Provide descriptive link text, aria-label, aria-labelledby, or an accessible image/icon label inside <a>.",
  },
  "dsaf/a11y-anchor-is-valid": {
    id: "dsaf/a11y-anchor-is-valid",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Anchor <a> uses an invalid or placeholder href ('', '#', or 'javascript:').",
    help: "Provide a valid destination URL on <a href>, or use a <button type='button'> for in-page actions.",
  },
  "dsaf/a11y-autocomplete-valid": {
    id: "dsaf/a11y-autocomplete-valid",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Form field uses an invalid HTML autocomplete token.",
    help: "Use a valid WHATWG HTML autofill token (e.g. 'email', 'given-name', 'off', 'on') on autocomplete.",
  },
  "dsaf/a11y-table-headers": {
    id: "dsaf/a11y-table-headers",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Data <table> contains <td> cells without any <th> or header role.",
    help: "Add <th> header cells (or role='columnheader'/'rowheader') to data tables, or role='presentation' for layout tables.",
  },
  "dsaf/a11y-landmark-unique": {
    id: "dsaf/a11y-landmark-unique",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Multiple <nav> landmarks without unique accessible names.",
    help: "Give each <nav> a distinct aria-label / aria-labelledby when more than one exists.",
  },
  "dsaf/a11y-landmark-main": {
    id: "dsaf/a11y-landmark-main",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "HTML document has no <main> landmark.",
    help: "Wrap the primary content of the document in <main> (or role='main').",
  },
  "dsaf/a11y-heading-order": {
    id: "dsaf/a11y-heading-order",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Heading level skips one or more outline levels (e.g. <h1> to <h4>).",
    help: "Increment heading levels sequentially (h1 -> h2 -> h3) without skipping levels.",
  },
};

export const RULE_CATALOG = mergeModuleEntries(LEGACY_RULE_CATALOG, MODULE_RULES, catalogEntryOf, "RULE_CATALOG");

// Merge rule-metadata.mjs (basis, standards, rationale, fixable, maturity, since) + derived helpUri into every entry.
for (const rule of Object.values(RULE_CATALOG)) {
  Object.assign(rule, RULE_METADATA[rule.id], { helpUri: ruleHelpUri(rule.id) });
}
// Project custom rules (dsaf.config.json `customRules`) join at run time and leave again; none are added without one.
attachCustomCatalog(RULE_CATALOG, customCatalogEntryOf);

/**
 * Self-test guard against losing rules by accident: lower bounds of the catalog size, in total and per tier. Adding a rule
 * needs no change here; lower a bound only together with an intended removal or tier move.
 */
const RULE_COUNT_FLOOR = Object.freeze({ total: 164, floor: 87, reflex: 59, finish: 18 });
function assertCatalogFloor(catalog) {
  const counts = { total: 0, floor: 0, reflex: 0, finish: 0 };
  for (const rule of Object.values(catalog)) {
    counts.total += 1;
    if (Object.hasOwn(counts, rule.tier)) counts[rule.tier] += 1;
  }
  for (const [key, min] of Object.entries(RULE_COUNT_FLOOR)) {
    if (counts[key] < min) throw new Error(`RULE_CATALOG has ${counts[key]} ${key === "total" ? "rules" : `${key} rules`}, below the floor of ${min}: a rule was lost (or lower RULE_COUNT_FLOOR in ci-report.mjs with an intended removal)`);
  }
}

/**
 * A5: the one gate rule shared by `check`, `audit`, `hook check`, `tokens` and `runtime`. `--fail-on <tier>` exits 1
 * when a finding at that tier or a more severe one is active; "none" never exits 1 because of findings.
 */
export const FAIL_ON_VALUES = ["floor", "reflex", "finish", "none"];
export function assertFailOn(value) {
  const v = String(value ?? "").trim().toLowerCase();
  if (!FAIL_ON_VALUES.includes(v)) throw new Error(`Invalid --fail-on '${value}'. Expected ${FAIL_ON_VALUES.join("|")}.`);
  return v;
}
export function failOnBlockingCount(failOn, { floor = 0, reflex = 0, finish = 0 } = {}) {
  return failOn === "none" ? 0 : floor + (failOn === "reflex" || failOn === "finish" ? reflex : 0) + (failOn === "finish" ? finish : 0);
}
export const EXIT_CODES_HELP = "Exit codes: 0 pass | 1 gate failed (--fail-on floor|reflex|finish|none) | 2 usage, config or input error | 3 the tool could not finish";

/**
 * A skipped file that DSAF supports and should have judged: left out for its size or its bytes. These fail the gate
 * unless the policy accepts them; `unsupported-extension`, `dsaf-output` and `symlink-outside-target` do not.
 */
export const isUnjudgedSkip = (reason) => /^(?:too-large|binary-content)\b/.test(String(reason || ""));

/**
 * The "failOnUnanalysed" policy of a run: true (zero files analysed or any skipped file fails the gate), false (no
 * unanalysed file does), undefined (the default: files skipped for size or content fail). `requested` is the flag or
 * API option, `config` the loaded dsaf.config.json. Throws when the request would change a locked config value.
 */
export function resolveUnanalysedMode(requested, config = null, label = "failOnUnanalysed") {
  const cfgVal = typeof config?.failOnUnanalysed === "boolean" ? config.failOnUnanalysed : undefined;
  if (requested === undefined || requested === null) return cfgVal;
  if (config?.locked?.includes("failOnUnanalysed") && Boolean(requested) !== cfgVal) {
    throw new Error(`${label} conflicts with "failOnUnanalysed": ${cfgVal ?? "unset"}, locked by ${config.path || config.lockedBy || "config"}`);
  }
  return Boolean(requested);
}

/** Whether the files a run left unanalysed fail its gate under `mode` (resolveUnanalysedMode). `cov` is the `files` block. */
export function unanalysedGateFails(cov, mode) {
  if (!cov || mode === false) return false;
  if (mode === true) return cov.analysed === 0 || cov.skippedCount > 0;
  return (cov.unjudgedCount || 0) > 0;
}

/** Lines for a text report that name the way out for each kind of unanalysed file that fails or stops the run. */
export function unanalysedWayOut(cov, mode) {
  const out = [];
  if (!cov) return out;
  if ((cov.failed || []).some((x) => /^timeout\b/.test(String(x?.reason || "")))) {
    out.push('A file ran past the per-file time limit, so the run is incomplete (exit 3): raise DSAF_FILE_TIMEOUT_MS (milliseconds) or leave the file out with "ignores" in dsaf.config.json.');
  }
  if (mode !== false && (cov.unjudgedCount || 0) > 0) {
    out.push(
      `${cov.unjudgedCount} supported file${cov.unjudgedCount === 1 ? " was" : "s were"} skipped for size or content, which fails the gate (exit 1): ${
        (cov.skipped || []).some((x) => /^too-large\b/.test(String(x?.reason || ""))) ? 'raise --max-file-size ("maxFileSize"), ' : ""
      }leave the file out with "ignores" in dsaf.config.json, or accept unanalysed files with --no-fail-on-unanalysed ("failOnUnanalysed": false).`
    );
  }
  return out;
}

/** "12 excluded by default patterns, 3 by config \"ignores\"": who left the files.excluded paths out. */
export const formatExcluded = (files) => {
  const ignored = files.ignoredCount || 0;
  return `${files.excludedCount - ignored} excluded by default patterns${ignored > 0 ? `, ${ignored} by config "ignores"` : ""}`;
};

/**
 * The word a report heads its result with. "PASS" only when the gate passed and every file in scope was judged.
 * `passed` is the run's own result when it covers more than the verdict (the `passed` of a dsaf-audit/1 summary).
 */
export function verdictLabel(verdict, passed = verdict?.passed) {
  const v = verdict || {};
  if (v.status === "incomplete") return "INCOMPLETE";
  if (passed === false) return "FAIL";
  if (v.coverageStatus === "no_files") return "NO FILES";
  if (v.coverageStatus === "partial") return "PARTIAL";
  return "PASS";
}

/**
 * Compute CI Honesty Verdict (`dsaf-ci-verdict/1`), preventing soft-skipped checks
 * from silently masquerading as green passes on protected branches.
 */
export function computeCiVerdict({
  floorCount = 0,
  reflexCount = 0,
  finishCount = 0,
  skippedChecks = [],
  dryRun = false,
  isProtectedBranch = false,
  failOnSoftSkip = false,
  gateFailures = [],
  files = null,
  failOnUnanalysed = undefined, // true | false | undefined: see resolveUnanalysedMode
  failOn = "floor",
} = {}) {
  const blockingFindings = failOnBlockingCount(failOn, { floor: floorCount, reflex: reflexCount, finish: finishCount });
  // Coverage (A4): "0 findings" is only a pass for files that were actually analysed.
  const cov = files && typeof files === "object" ? files : null;
  const otherFails = Array.isArray(gateFailures) ? gateFailures.filter(Boolean) : [];
  const unanalysedFails = unanalysedGateFails(cov, failOnUnanalysed);
  const gateFails = unanalysedFails ? [...otherFails, "unanalysed-files"] : otherFails;
  const coverageStatus = !cov
    ? null
    : cov.failedCount > 0
    ? "incomplete"
    : cov.analysed === 0
    ? "no_files"
    : cov.skippedCount > 0
    ? "partial"
    : "complete";
  const skipped = Array.isArray(skippedChecks) ? skippedChecks.filter(Boolean) : [];
  const protectedPolicy = Boolean(isProtectedBranch || failOnSoftSkip);
  let status = "success";
  let exitCode = 0;
  let softSkipOnProtected = false;

  if (dryRun) {
    status = "dry_run";
    exitCode = 0;
  } else if (blockingFindings > 0 || otherFails.length > 0) {
    status = "hard_fail";
    exitCode = 1;
  } else if (coverageStatus === "incomplete") {
    // An in-scope file could not be read or crashed the analyser: fail closed, with its own exit code.
    status = "incomplete";
    exitCode = 3;
  } else if (unanalysedFails) {
    // Ahead of the soft skip: an accepted missing browser does not accept files that were never judged.
    status = coverageStatus;
    exitCode = 1;
  } else if (skipped.length > 0) {
    if (protectedPolicy) {
      status = "hard_fail";
      exitCode = 1;
      softSkipOnProtected = true;
    } else {
      status = "soft_skip";
      exitCode = 0;
    }
  } else if (coverageStatus === "no_files" || coverageStatus === "partial") {
    status = coverageStatus;
  }

  return {
    schema: "dsaf-ci-verdict/1",
    version: CI_REPORT_VERSION,
    status,
    exitCode,
    passed: exitCode === 0,
    failOn,
    floorCount,
    reflexCount,
    finishCount,
    skippedCount: skipped.length,
    skippedChecks: skipped,
    isProtectedBranch: Boolean(isProtectedBranch),
    failOnSoftSkip: Boolean(failOnSoftSkip),
    softSkipOnProtected,
    gateFailures: gateFails,
    // What unanalysed files do to the gate: "strict" (any skipped file or zero files fails), "off" (none does),
    // "default" (supported files skipped for size or content fail).
    ...(cov ? { unanalysedPolicy: failOnUnanalysed === true ? "strict" : failOnUnanalysed === false ? "off" : "default" } : {}),
    ...(cov
      ? { coverageStatus, files: { discovered: cov.discovered, analysed: cov.analysed, excluded: cov.excludedCount, skipped: cov.skippedCount, ...(cov.unjudgedCount > 0 ? { unjudged: cov.unjudgedCount } : {}), failed: cov.failedCount } }
      : {}),
  };
}

const GATE_FAILURE_TEXT = {
  runtime: "The browser audit failed.",
  regression: "The scorecard regressed against the baseline (dsaf/regression-detected).",
  "fail-on-new": "New findings are not in the finding baseline (--fail-on-new).",
  "unused-ignores": "Unused or malformed dsaf-ignore directives (--fail-on-unused-ignores).",
};

/**
 * What stopped or failed a run besides its blocking findings: [{ id, kind: "error" | "failure", message }]. JUnit and
 * SARIF carry only findings otherwise, so a run that exits 3, or 1 for one of these reasons, would read as clean.
 * `files` is the run's coverage block, `unanalysedTargets` the runtime targets that could not be loaded.
 */
export function gateNotices(verdict, { files = null, unanalysedTargets = [] } = {}) {
  const v = verdict || {};
  const cov = files || {};
  const list = (items) => items.slice(0, 5).map((x) => `${x.path ?? x.target} (${x.reason})`).join(", ");
  const out = [];
  if (v.exitCode === 3 || v.coverageStatus === "incomplete") {
    const bad = [...(cov.failed || []), ...(unanalysedTargets || [])];
    const total = (cov.failedCount || 0) + (unanalysedTargets?.length || 0);
    out.push({ id: "analysis-incomplete", kind: "error", message: `Analysis incomplete: ${total} file(s) or page(s) could not be analysed${bad.length ? `: ${list(bad)}${total > 5 ? ` and ${total - 5} more` : ""}` : ""}. The findings do not cover them.` });
  }
  for (const id of v.gateFailures || []) {
    const message =
      id === "unanalysed-files"
        ? cov.analysed === 0 && !cov.skippedCount
          ? "No file was analysed (--fail-on-unanalysed)."
          : `${cov.skippedCount || 0} file(s) in scope were not analysed${cov.skipped?.length ? `: ${list(cov.skipped)}${cov.skippedCount > 5 ? ` and ${cov.skippedCount - 5} more` : ""}` : ""}.`
        : GATE_FAILURE_TEXT[id] || `The ${id} gate failed.`;
    out.push({ id, kind: "failure", message });
  }
  if (v.softSkipOnProtected) out.push({ id: "soft-skip", kind: "failure", message: `Skipped checks are not accepted here: ${(v.skippedChecks || []).map((s) => (typeof s === "string" ? s : s.check || "unknown")).join(", ")}.` });
  return out;
}

/**
 * D2 (2026.12.1) gate profiles. A profile decides which Floor findings may block the gate; the rest are reported at Reflex.
 *  - "wcag22-aa" (CLI default): WCAG 2.2 Level A/AA failures + meta rules (tool integrity: waivers, regressions).
 *  - "wcag21-aa": the same without the success criteria that are new in WCAG 2.2.
 *  - "design-system": wcag22-aa + design-system and engineering rules.
 *  - "strict": every Floor rule plus axe best-practice rules.
 */
export const GATE_PROFILES = ["wcag22-aa", "wcag21-aa", "design-system", "strict"];
// Self-tests pin "strict" (every Floor rule plus axe best-practice rules) for themselves and the CLIs they spawn; DSAF_PROFILE sets an org-wide default.
if (process.argv.includes("--self-test") && !process.env.DSAF_PROFILE) process.env.DSAF_PROFILE = "strict";
// Same for the result-cache key (dsaf-hook.mjs cacheSecret): a self-test must not create the per-user key file in the home directory.
if (process.argv.includes("--self-test") && !process.env.DSAF_CACHE_KEY) process.env.DSAF_CACHE_KEY = "self-test-cache-key";
export const DEFAULT_GATE_PROFILE = GATE_PROFILES.includes(process.env.DSAF_PROFILE) ? process.env.DSAF_PROFILE : "wcag22-aa";

/**
 * The DSAF_* variables that set gate policy: DSAF_PROFILE, DSAF_MAX_FILE_BYTES, DSAF_FILE_TIMEOUT_MS. A value that is set
 * but not valid throws (CLI: exit 2). It used to fall back to the default without a word, so DSAF_PROFILE=STRICT gated
 * with wcag22-aa. Unset and empty mean "not set". Every dsaf CLI checks this at start; runAuditPipeline and checkTarget
 * check it for API callers.
 */
export function assertEnvPolicy(env = process.env) {
  const profile = env.DSAF_PROFILE;
  if (profile !== undefined && profile !== "" && !GATE_PROFILES.includes(profile)) {
    throw new Error(`Invalid DSAF_PROFILE '${escCtl(String(profile))}'. Expected one of: ${GATE_PROFILES.join(", ")} (or unset it).`);
  }
  for (const [name, unit] of [["DSAF_MAX_FILE_BYTES", "bytes"], ["DSAF_FILE_TIMEOUT_MS", "milliseconds"], ["DSAF_RUNTIME_TIMEOUT_MS", "milliseconds"]]) {
    const raw = String(env[name] ?? "").trim();
    if (raw !== "" && !(Number.isFinite(Number(raw)) && Number(raw) >= 0)) {
      throw new Error(`Invalid ${name} '${escCtl(raw)}'. Expected a number of ${unit}, 0 or more (or unset it).`);
    }
  }
}
const WCAG22_ONLY_SC = new Set(["2.4.11", "2.4.12", "2.4.13", "2.5.7", "2.5.8", "3.2.6", "3.3.7", "3.3.8", "3.3.9"]);

export function assertGateProfile(profile) {
  if (!GATE_PROFILES.includes(profile)) throw new Error(`Unknown --profile '${profile}'. Expected one of: ${GATE_PROFILES.join(", ")}.`);
  return profile;
}

export function ruleGatesInProfile(ruleId, profile, finding = null) {
  if (profile === "strict") return true;
  const normId = normalizeRuleId(typeof ruleId === "string" ? ruleId : "");
  if (normId.startsWith("axe/")) {
    const tags = finding?.tags || [];
    if (tags.includes("best-practice")) return false;
    return profile === "wcag21-aa" ? tags.some((t) => /^wcag2a{1,2}$|^wcag21a{1,2}$/.test(t)) || tags.length === 0 : true;
  }
  const rule = Object.prototype.hasOwnProperty.call(RULE_CATALOG, normId) ? RULE_CATALOG[normId] : null;
  if (!rule || !rule.basis) return true; // unknown rule: never silently demote
  if (rule.basis === "meta") return true;
  if (rule.maturity === "experimental") return false; // D3: a new rule cannot block for its first minor, except under strict
  if (rule.basis === "wcag-failure") {
    const aa = (rule.standards || []).filter((s) => s.level === "A" || s.level === "AA");
    return profile === "wcag21-aa" ? aa.some((s) => !WCAG22_ONLY_SC.has(s.sc)) : aa.length > 0;
  }
  return profile === "design-system" && (rule.basis === "design-system" || rule.basis === "engineering");
}

/**
 * D3: `--rule-set 2026.12` -> [2026, 12], `--rule-set 2026.12.1` -> [2026, 12, 1]; rules introduced after that version
 * do not gate. A two-part pin covers every release of that month.
 */
export function parseRuleSet(value) {
  if (value === undefined || value === null || value === "") return null;
  if (Array.isArray(value)) {
    if ((value.length === 2 || value.length === 3) && value.every((n) => Number.isInteger(n) && n >= 0)) {
      return value.slice();
    }
    throw new Error(`Invalid --rule-set '${value}'. Expected a version such as 2026.12.`);
  }
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(String(value).trim());
  if (!m) throw new Error(`Invalid --rule-set '${value}'. Expected a version such as 2026.12.`);
  return m.slice(1).filter((p) => p !== undefined).map(Number);
}

/**
 * True when the rule could not block in the pinned release. That is the release that introduced it (`since`), or for a
 * rule that shipped as experimental the release that made it stable (`stableSince`): an experimental rule blocks only
 * under --profile strict, so strict compares `since`.
 */
export function ruleIsNewerThan(ruleId, ruleSet, profile = null) {
  const normId = normalizeRuleId(typeof ruleId === "string" ? ruleId : "");
  const entry = Object.prototype.hasOwnProperty.call(RULE_CATALOG, normId) ? RULE_CATALOG[normId] : null;
  const since = entry ? (profile !== "strict" && entry.stableSince) || entry.since : null;
  const m = since ? /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(since) : null;
  if (!m) return false;
  // Numeric, part by part; a part the pin leaves out matches any value (pin 2026.12 includes since 2026.12.5).
  for (let i = 0; i < ruleSet.length; i++) {
    const d = Number(m[i + 1] ?? 0) - ruleSet[i];
    if (d !== 0) return d > 0;
  }
  return false;
}

/**
 * Re-tier findings for a gate profile and an optional pinned rule set. Demoted findings keep their rule id and
 * gain `demotedBy`. With `ruleSet`, findings of rules newer than that version are reported at Finish (never gate),
 * so upgrading dsaf cannot turn a green build red until the team moves the pin.
 */
export function applyGateProfile(findings, profile = "strict", { ruleSet = null } = {}) {
  if (!Array.isArray(findings)) return findings;
  const parsedRuleSet = parseRuleSet(ruleSet);
  const tierLow = (f) => String(f?.tier || "").trim().toLowerCase();
  // A finding lowered for its file kind (applyFileKindDemotion) already went through the profile: leave it as it is.
  if (parsedRuleSet) {
    findings = findings.map((f) =>
      f && !f.fileKind && tierLow(f) !== "finish" && ruleIsNewerThan(f.ruleId, parsedRuleSet, profile)
        ? { ...f, tier: "finish", severity: "note", demotedBy: `rule-set:${parsedRuleSet.join(".")}` }
        : f
    );
  }
  if (profile === "strict") {
    // strict: axe best-practice rules block the gate too.
    return findings.map((f) =>
      f && !f.fileKind && f.engine === "axe" && tierLow(f) === "reflex" && (f.tags || []).includes("best-practice") ? { ...f, tier: "floor", severity: "error" } : f
    );
  }
  return findings.map((f) =>
    f && !f.fileKind && tierLow(f) === "floor" && !ruleGatesInProfile(f.ruleId, profile, f) ? { ...f, tier: "reflex", severity: "warning", demotedBy: `profile:${profile}` } : f
  );
}

/**
 * Vendored and generated files. A file declares itself vendored or generated with a marker in a comment of its own
 * language within its first VENDORED_HEAD_MAX_LINES lines (and first VENDORED_HEAD_MAX_BYTES bytes), or the project
 * lists it in the config key `vendored` (globs, matched like `ignores`). Findings in such a file are still produced and
 * listed, at Finish (`demotedBy: "vendored:<marker>"`), and the file is listed in `files.vendored`. `--gate-vendored`
 * (config `gateVendored: true`) turns this off. A marker in a string literal or in prose is never read.
 *
 * A marker is text in the scanned file, so by itself it lowers Reflex findings only: a Floor finding keeps its tier
 * unless the reviewed config vouches for the file, with a `vendored` glob or with `trustVendoredMarkers: true`.
 */
export const VENDORED_HEAD_MAX_LINES = 10;
export const VENDORED_HEAD_MAX_BYTES = 2048;
// Order matters: the first marker that matches names the file's marker. A marker is a statement about the file, so
// each form is anchored: it starts a comment line (after the comment's own punctuation) or a sentence, and what
// follows must end the statement. Prose that only contains the words does not count: "please do not edit the shadow
// values", "the types in ./api are @generated by a tool", "Auto-generated ids are used when no id is passed".
const VENDORED_MARKERS = [
  { id: "code-generated", re: /^[\s*!#=<\-\/]*code generated\b[^\n]*\bdo not edit\b/im },
  { id: "@generated", re: /^[\s*!#=<\-\/]*@generated\b/im },
  {
    id: "do-not-edit",
    re: /(?:^[\s*!#=<\-\/]*|[.!?:;,)\-]\s+)do not edit(?:\s+(?:this\s+file|this|it|manually|by\s+hand|directly))*\s*(?:[.!,;:)\]]|-{1,2}(?:\s|$)|$)/im
  },
  {
    id: "auto-generated",
    re: /\bthis (?:file|code|module|component|stylesheet|page) (?:is|was|has been) (?:auto-?generated|auto generated|automatically generated|generated)\b|^[\s*!#=<\-\/]*(?:auto-?generated|auto generated|automatically generated)(?:\s+(?:file|code|content|by|from|with|using|via)\b|\s*[.!,;:)\-]|\s*$)/im
  },
];
const VENDORED_STYLE_BY_EXT = {
  css: "css",
  scss: "code", sass: "code", less: "code", styl: "code",
  js: "code", jsx: "code", mjs: "code", cjs: "code", ts: "code", tsx: "code", mts: "code", cts: "code", json: "code", jsonc: "code", json5: "code",
  html: "markup", htm: "markup", md: "markup", markdown: "markup", xml: "markup", svg: "markup",
  vue: "mixed", svelte: "mixed", astro: "mixed", mdx: "mixed",
  py: "hash", rb: "hash", sh: "hash", yml: "hash", yaml: "hash", toml: "hash",
};

/** The comments in `head` (the file's first lines) for the comment syntax of `filePath`: [{ text, start }]. */
function vendoredHeadComments(head, filePath) {
  const ext = (/\.([A-Za-z0-9]+)$/.exec(String(filePath || "")) || [])[1]?.toLowerCase() || "";
  const style = VENDORED_STYLE_BY_EXT[ext] || "code";
  const out = [];
  const n = head.length;
  if (style === "code" || style === "css") {
    // Strings are skipped, so a marker inside a string literal is not a comment. Plain CSS has no `//` comments.
    for (let i = 0; i < n; i++) {
      const c = head[i];
      if (c === '"' || c === "'" || (c === "`" && style === "code")) {
        for (i++; i < n && head[i] !== c; i++) {
          if (head[i] === "\\") i++;
          else if (head[i] === "\n" && c !== "`") break;
        }
      } else if (c === "/" && head[i + 1] === "*") {
        const end = head.indexOf("*/", i + 2);
        out.push({ text: head.slice(i + 2, end === -1 ? n : end), start: i + 2 });
        i = end === -1 ? n : end + 1;
      } else if (c === "/" && head[i + 1] === "/" && style === "code") {
        const end = head.indexOf("\n", i);
        out.push({ text: head.slice(i + 2, end === -1 ? n : end), start: i + 2 });
        i = end === -1 ? n : end;
      }
    }
    return out;
  }
  if (style === "markup" || style === "mixed") {
    for (let i = head.indexOf("<!--"); i !== -1; i = head.indexOf("<!--", i)) {
      const end = htmlCommentCloseAt(head, i);
      out.push({ text: head.slice(i + 4, end === -1 ? n : end), start: i + 4 });
      if (end === -1) break;
      i = end + 3;
    }
    if (style === "markup") return out;
  }
  // `#` comments (style "hash"), or script comments in a component or MDX file: only an opener that starts its line
  // (after blanks, and an optional `{` in MDX) counts there, since quotes in markup prose cannot be lexed as strings.
  const opener = style === "hash" ? /^[ \t]*#/gm : /^[ \t]*\{?[ \t]*(\/\/|\/\*)/gm;
  for (let m = opener.exec(head); m; m = opener.exec(head)) {
    const at = m.index + m[0].length;
    if (style !== "hash" && m[1] === "/*") {
      const end = head.indexOf("*/", at);
      out.push({ text: head.slice(at, end === -1 ? n : end), start: at });
      if (end !== -1) opener.lastIndex = end + 2;
      else break;
    } else {
      const end = head.indexOf("\n", at);
      out.push({ text: head.slice(at, end === -1 ? n : end), start: at });
    }
  }
  return out;
}

/** The first VENDORED_HEAD_MAX_LINES lines of `text`, at most VENDORED_HEAD_MAX_BYTES bytes, without a BOM. */
export function vendoredHead(text) {
  let s = String(text ?? "");
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  if (s.length > VENDORED_HEAD_MAX_BYTES) s = Buffer.from(s, "utf8").subarray(0, VENDORED_HEAD_MAX_BYTES).toString("utf8");
  let at = -1;
  for (let k = 0; k < VENDORED_HEAD_MAX_LINES; k++) {
    at = s.indexOf("\n", at + 1);
    if (at === -1) return s;
  }
  return s.slice(0, at);
}

/**
 * The vendored or generated marker a file declares in a comment of its first lines: `{ marker, line }` (marker id
 * `code-generated`, `@generated`, `do-not-edit` or `auto-generated`; 1-based line of the marker), or null.
 */
export function detectVendoredMarker(text, filePath = "") {
  const head = vendoredHead(text);
  if (!/edit|generated/i.test(head)) return null;
  for (const comment of vendoredHeadComments(head, filePath)) {
    for (const { id, re } of VENDORED_MARKERS) {
      const m = re.exec(comment.text);
      if (!m) continue;
      const lead = m[0].length - m[0].replace(/^[^A-Za-z@]+/, "").length; // the match may start with the comment's own punctuation
      const at = comment.start + m.index + lead;
      let line = 1;
      for (let i = head.indexOf("\n"); i !== -1 && i < at; i = head.indexOf("\n", i + 1)) line++;
      return { marker: id, line };
    }
  }
  return null;
}

/** Read the head of `absPath` (VENDORED_HEAD_MAX_BYTES bytes) without reading the whole file; null when unreadable. */
export function readVendoredHead(absPath) {
  let fd;
  try {
    fd = openSync(absPath, "r");
    const buf = Buffer.alloc(VENDORED_HEAD_MAX_BYTES);
    const len = readSync(fd, buf, 0, buf.length, 0);
    return decodeSourceBytes(buf.subarray(0, len));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Which of `files` ([{ rel, full }]) are vendored: Map<rel, { path, marker, line?, pattern? }>. `config.vendored` globs
 * are matched against the path relative to the config file's directory (or `configBaseDir`), like `ignores`; a file that
 * matches none is read for a marker (`readHead(full)`, default readVendoredHead). With `changedLines` (gitChangedLines
 * output, paths relative to the same directory as `rel`), a changed file that did not already carry a marker at the
 * merge base, or that is new, is listed with `gated: true` and is not demoted (markVendoredInDiff): a marker cannot
 * exempt the change that adds it.
 */
function canonicalizePathWithAncestor(targetP) {
  const abs = resolve(targetP);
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

export function detectVendoredFiles(files, { config = null, configBaseDir = null, readHead = readVendoredHead, changedLines = null } = {}) {
  const out = new Map();
  if (!Array.isArray(files) || config?.gateVendored === true) return out;
  const globs = Array.isArray(config?.vendored) ? config.vendored : [];
  const cfgDir = config?.path ? dirname(config.path) : configBaseDir ? resolve(configBaseDir) : null;
  const canonCfgDir = globs.length > 0 && cfgDir ? canonicalizePathWithAncestor(cfgDir) : null;
  // A glob inherited through `extends` from a config in another directory (`vendored.bases`, config.mjs loadConfig) is
  // matched relative to that config's directory, like `ignores` (ignoreMatcher).
  const bases = config?.path && canonCfgDir && Array.isArray(globs.bases) && globs.bases.length === globs.length ? globs.bases : null;
  const byGlob = globs.map((g, i) => {
    const one = [g];
    if (bases && bases[i] !== "" && isAncestorBase(bases[i])) one.bases = [bases[i]];
    return { g, match: ignoreMatcher(one.bases ? { ignores: one, path: join(canonCfgDir, "dsaf.config.json") } : { ignores: one }) };
  });
  for (const f of files) {
    const rel = String(f?.rel ?? "").replace(/\\/g, "/");
    if (!rel || out.has(rel)) continue;
    if (byGlob.length > 0 && f.full) {
      const relCfg = canonCfgDir ? relative(canonCfgDir, canonicalizePathWithAncestor(f.full)).replace(/\\/g, "/") : rel;
      if (relCfg && relCfg !== ".." && !relCfg.startsWith("../") && !isAbsolute(relCfg)) {
        const hit = byGlob.find((x) => x.match(relCfg));
        if (hit) {
          out.set(rel, { path: rel, marker: "config", pattern: hit.g });
          continue;
        }
      }
    }
    // Markers are read only in files of a known comment syntax (VENDORED_STYLE_BY_EXT): never in images or binaries.
    const ext = (/\.([A-Za-z0-9]+)$/.exec(rel) || [])[1]?.toLowerCase() || "";
    if (!f.full || !Object.prototype.hasOwnProperty.call(VENDORED_STYLE_BY_EXT, ext)) continue;
    const head = readHead(f.full);
    const found = head ? detectVendoredMarker(head, rel) : null;
    if (found) out.set(rel, { path: rel, marker: found.marker, line: found.line });
  }
  return changedLines ? markVendoredInDiff(out, changedLines) : out;
}

/**
 * `--changed-lines`: mark with `gated: true` each marker entry of `vendored` whose file is part of the diff
 * (`changedLines.files`, keyed like `vendored`) and was not already vendored before it. A new, copied or untracked
 * file is always marked. A modified or renamed file keeps its marker only when the file as it was at the merge base
 * (`readBaseHead(path)`, default `changedLines.readBaseHead` from gitChangedLines) already carried a marker in a
 * comment of its head. Reading the base, and not which lines the diff touched, is what closes the indirect routes:
 * lines deleted above an old "DO NOT EDIT" so that it enters the head window, or a comment opened around it, leave
 * the marker line itself untouched. Without a base reader a changed file is marked: the check fails closed. Config
 * entries are never marked: the config file is reviewed (and can be `locked`). Returns `vendored`.
 */
export function markVendoredInDiff(vendored, changedLines, { readBaseHead = changedLines?.readBaseHead } = {}) {
  for (const [key, entry] of vendored || []) {
    if (entry.marker === "config") continue;
    const ch = changedLines?.files?.get?.(key);
    if (!ch) continue; // not in the diff: the file, marker included, is as it was at the merge base
    let vendoredAtBase = false;
    if (ch.lines !== "all" && typeof readBaseHead === "function") {
      const basePath = typeof ch.from === "string" && ch.from ? ch.from : key;
      let baseHead = null;
      try {
        baseHead = readBaseHead(basePath, VENDORED_HEAD_MAX_BYTES);
      } catch {
        baseHead = null;
      }
      vendoredAtBase = typeof baseHead === "string" && detectVendoredMarker(baseHead, basePath) !== null;
    }
    if (!vendoredAtBase) entry.gated = true;
  }
  return vendored;
}

/**
 * Whether a locked config setting covers `finding`, so that a vendored entry may not lower it. `locked` names what a
 * config that extends this one may not weaken; the scanned code may not weaken it either. A lock on `profile`, on
 * `allowFloorWaivers` or on the finding's own rule holds the finding at its tier, unless the same locked policy also
 * fixes the vendored decision in question: for a marker a file puts on itself `gateVendored`, or
 * `trustVendoredMarkers` when the finding is at Floor (the switch that lets a marker lower it); `vendored` for the
 * globs (which a config below the lock could otherwise extend). "The same policy" is read from the lock sources
 * (config.mjs lockSourcesOf): every config file that locks a setting covering the finding must lock the vendored
 * decision too. A config that extends a locked one and adds `gateVendored` to its own `locked` therefore releases
 * nothing, and neither does re-locking the covering setting itself. Unknown sources hold the finding.
 */
function lockCoveringNames(finding, locked) {
  const rawIds = Array.isArray(finding?.lockedRuleIds) ? finding.lockedRuleIds : [finding?.ruleId];
  const candidateRuleIds = [];
  let hasCustom = false;
  for (const id of rawIds) {
    if (typeof id !== "string" || !id.trim()) continue;
    const norm = normalizeRuleId(id);
    candidateRuleIds.push(id, norm);
    if (norm.startsWith("custom/")) hasCustom = true;
  }
  return [...new Set(["profile", "allowFloorWaivers", ...candidateRuleIds, ...(hasCustom ? ["customRules"] : [])])].filter(
    (n) => typeof n === "string" && locked.includes(n)
  );
}

export function vendoredHeldByLock(finding, entry, config) {
  const locked = Array.isArray(config?.locked) ? config.locked : [];
  if (locked.length === 0) return false;
  const covering = lockCoveringNames(finding, locked);
  if (covering.length === 0) return false;
  const tierLow = String(finding?.tier || "").trim().toLowerCase();
  const decision = entry?.marker === "config" ? "vendored" : tierLow === "floor" ? "trustVendoredMarkers" : "gateVendored";
  if (!locked.includes(decision)) return true;
  const sources = lockSourcesOf(config);
  if (!sources) return true;
  const decisionSources = new Set(sources[decision] || []);
  return !covering.every((n) => Array.isArray(sources[n]) && sources[n].length > 0 && sources[n].every((src) => decisionSources.has(src)));
}

/**
 * Report findings in vendored files (detectVendoredFiles) at Finish: tier "finish", severity "note", `demotedBy`
 * "vendored:<marker>". Findings already at Finish, rules about the tool or waivers themselves (basis "meta") and files
 * listed with `gated: true` are left as they are, and so is a finding that a locked setting of `config` covers
 * (vendoredHeldByLock). A Floor finding in a file that only carries a marker is left at Floor unless `config` sets
 * `trustVendoredMarkers: true`: the marker is part of the scanned code, the config is not. `fileOf(f)` maps a finding
 * to the key of `vendored`. Returns `{ findings, moved }`; each entry of `vendored` gains `findings` (how many of its
 * findings were moved) and, when some were not, `floorKept` (Floor findings a marker alone does not lower) and
 * `heldByLock`.
 */
export function applyVendoredDemotion(findings, vendored, { fileOf = (f) => f.file, config = null } = {}) {
  if (!Array.isArray(findings) || !vendored || vendored.size === 0) return { findings, moved: 0 };
  let moved = 0;
  const out = findings.map((f) => {
    const v = f && typeof f.file === "string" ? vendored.get(fileOf(f)) : undefined;
    const normRule = normalizeRuleId(typeof f?.ruleId === "string" ? f.ruleId : "");
    const normTier = String(f?.tier || "").trim().toLowerCase();
    if (!v || v.gated || normTier === "finish") return f;
    const cat = Object.prototype.hasOwnProperty.call(RULE_CATALOG, normRule) ? RULE_CATALOG[normRule] : null;
    const isEslintFloorRejection = normRule === "dsaf/floor-waiver-rejected" && f.waiverSource === "eslint-disable";
    if (cat?.basis === "meta" && !isEslintFloorRejection) return f;
    const lockProbe =
      isEslintFloorRejection && f.targetRuleId
        ? { ...f, ruleId: f.targetRuleId, tier: "floor", lockedRuleIds: [f.targetRuleId, normRule] }
        : { ...f, ruleId: normRule, tier: normTier };
    if (lockProbe.tier === "floor" && v.marker !== "config" && config?.trustVendoredMarkers !== true) {
      v.floorKept = (v.floorKept || 0) + 1;
      return f;
    }
    if (vendoredHeldByLock(lockProbe, v, config)) {
      v.heldByLock = (v.heldByLock || 0) + 1;
      return f;
    }
    moved++;
    v.findings = (v.findings || 0) + 1;
    return { ...f, tier: "finish", severity: "note", demotedBy: `vendored:${v.marker}` };
  });
  return { findings: out, moved };
}

/** The additive `files` fields for vendored files (first 200 listed, sorted by path); {} when there are none. */
export function vendoredFilesSection(vendored, moved) {
  if (!vendored || vendored.size === 0) return {};
  const list = [...vendored.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { vendoredCount: list.length, vendoredFindingsCount: moved, vendored: list.slice(0, 200).map((e) => ({ ...e, findings: e.findings || 0 })) };
}

/** The one summary line for vendored files, or "" when there are none. */
export function formatVendoredSummary(files) {
  if (!files || !(files.vendoredCount > 0)) return "";
  const gated = (files.vendored || []).filter((e) => e.gated).length;
  const held = (files.vendored || []).reduce((n, e) => n + (e.heldByLock || 0), 0);
  const floorKept = (files.vendored || []).reduce((n, e) => n + (e.floorKept || 0), 0);
  return (
    `Vendored: ${files.vendoredCount} file(s) declare themselves vendored or generated; ${files.vendoredFindingsCount || 0} finding(s) moved to Finish` +
    (gated > 0 ? `; ${gated} file(s) gate as authored code because they are new or had no marker before this change` : "") +
    (floorKept > 0 ? `; ${floorKept} Floor finding(s) still gate, since a marker in a file lowers Reflex findings only (list the files under "vendored" in dsaf.config.json, or set "trustVendoredMarkers": true)` : "") +
    (held > 0 ? `; ${held} finding(s) keep their tier under a locked config setting` : "") +
    " (pass --gate-vendored to gate them; list in --json files.vendored)"
  );
}

/**
 * Story and example files. A file is a story file when its name has a `.stories.` or `.story.` part
 * (`Button.stories.tsx`, `Button.story.svelte`) or it sits under a `stories/` or `__stories__/` directory; it is an
 * example file when its name has an `.example.` or `.examples.` part (`Button.examples.tsx`) or it sits under an
 * `examples/`, `demo/` or `demos/` directory. Directory names are whole path segments, matched without regard to case,
 * in the path as the finding reports it (relative to the scanned directory; a single-file target by its path in its
 * repository). Page URLs and routes of the runtime audit are not files. Nothing else counts: not `*.demo.*`, not
 * `sample/`, not `playground/`.
 */
const STORY_FILE_KIND_RE = /\.(?:stories|story)\.[^\\/]+$|(?:^|[\\/])(?:stories|__stories__)[\\/]/i;
const EXAMPLE_FILE_KIND_RE = /\.examples?\.[^\\/]+$|(?:^|[\\/])(?:examples|demos?)[\\/]/i;

/** "story", "example" or null for a file path (see STORY_FILE_KIND_RE and EXAMPLE_FILE_KIND_RE). */
export function fileKindOf(filePath) {
  const p = typeof filePath === "string" ? filePath : "";
  // Only source files: not a page URL or route of the runtime audit.
  if (!p || p === "." || p.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(p)) return null;
  if (STORY_FILE_KIND_RE.test(p)) return "story";
  if (EXAMPLE_FILE_KIND_RE.test(p)) return "example";
  return null;
}

/** One level lower: Floor (error) to Reflex (warning), Reflex (warning) to Finish (note); Finish is the lowest level. */
export function lowerFindingLevel(tier, severity) {
  if (tier === "floor") return { tier: "reflex", severity: "warning" };
  if (tier === "reflex") return { tier: "finish", severity: "note" };
  return { tier, severity };
}

/**
 * Whether a locked config setting covers `finding`, so that its file kind may not lower it (as vendoredHeldByLock): a lock
 * on `profile`, `allowFloorWaivers` or the finding's own rule holds it, unless, for a Floor finding, every config file that
 * locks the covering setting also locks `lowerStoryFloor`. Reflex findings have no such switch: a covering lock holds them.
 */
export function fileKindHeldByLock(finding, config) {
  const locked = Array.isArray(config?.locked) ? config.locked : [];
  if (locked.length === 0) return false;
  const covering = lockCoveringNames(finding, locked);
  if (covering.length === 0) return false;
  const tierLow = String(finding?.tier || "").trim().toLowerCase();
  if (tierLow !== "floor" || !locked.includes("lowerStoryFloor")) return true;
  const sources = lockSourcesOf(config);
  if (!sources) return true;
  const decisionSources = new Set(sources.lowerStoryFloor || []);
  return !covering.every((n) => Array.isArray(sources[n]) && sources[n].length > 0 && sources[n].every((src) => decisionSources.has(src)));
}

/**
 * Story and example files stay in scope, and their Reflex findings are reported one level lower, at Finish, after the
 * gate profile, the config levels and the vendored demotion, and before central waivers. A file's name or place is part
 * of the scanned change, so it does not lower a Floor finding by itself: Floor findings keep gating unless the reviewed
 * config sets `lowerStoryFloor: true` (then Floor to Reflex). A finding a locked setting covers keeps its tier
 * (fileKindHeldByLock). A lowered finding gains `fileKind` ("story" or "example") and `fileKindFrom` (its tier before),
 * and `demotedBy: "file-kind:<kind>"` when no earlier step set `demotedBy`; a finding that keeps its tier only gains
 * `fileKind`. Rules about the tool or waivers themselves (basis "meta") are left as they are. A finding that carries
 * `fileKind` has had the whole policy applied: applyGateProfile and applyConfigRules leave it as it is, and this function
 * does not lower it twice. `fileOf(f)` gives the path to classify. Returns `{ findings, moved, floorKept, heldByLock }`.
 */
export function applyFileKindDemotion(findings, { fileOf = (f) => f?.file, config = null } = {}) {
  if (!Array.isArray(findings)) return { findings, moved: 0, floorKept: 0, heldByLock: 0 };
  let moved = 0;
  let floorKept = 0;
  let heldByLock = 0;
  const out = findings.map((f) => {
    if (!f || typeof f !== "object" || f.fileKind) return f;
    const kind = fileKindOf(fileOf(f));
    if (!kind) return f;
    const normRule = normalizeRuleId(typeof f.ruleId === "string" ? f.ruleId : "");
    const normTier = String(f.tier || "").trim().toLowerCase();
    const cat = Object.prototype.hasOwnProperty.call(RULE_CATALOG, normRule) ? RULE_CATALOG[normRule] : null;
    const isEslintFloorRejection = normRule === "dsaf/floor-waiver-rejected" && f.waiverSource === "eslint-disable";
    if (cat?.basis === "meta" && !isEslintFloorRejection) return f;
    if (normTier === "finish") return { ...f, fileKind: kind };
    if (normTier === "floor" && config?.lowerStoryFloor !== true) {
      floorKept++;
      return { ...f, fileKind: kind };
    }
    const lockProbe =
      isEslintFloorRejection && f.targetRuleId
        ? { ...f, ruleId: f.targetRuleId, tier: "floor", lockedRuleIds: [f.targetRuleId, normRule] }
        : { ...f, ruleId: normRule, tier: normTier };
    if (fileKindHeldByLock(lockProbe, config)) {
      heldByLock++;
      return { ...f, fileKind: kind };
    }
    const lowered = lowerFindingLevel(normTier, f.severity);
    if (lowered.tier === normTier) return { ...f, fileKind: kind };
    moved++;
    return { ...f, ...lowered, fileKind: kind, fileKindFrom: normTier, ...(f.demotedBy ? {} : { demotedBy: `file-kind:${kind}` }) };
  });
  return { findings: out, moved, floorKept, heldByLock };
}

/** The additive `files` fields for story and example files; {} when nothing was lowered or kept. */
export function fileKindFilesSection(res) {
  return {
    ...(res?.moved > 0 ? { fileKindLoweredCount: res.moved } : {}),
    ...(res?.floorKept > 0 ? { fileKindFloorKept: res.floorKept } : {}),
    ...(res?.heldByLock > 0 ? { fileKindHeldByLock: res.heldByLock } : {}),
  };
}

/** The one summary line for story and example files (from a `files` section), or "" when there is nothing to say. */
export function formatFileKindSummary(files) {
  const moved = files?.fileKindLoweredCount || 0;
  const kept = files?.fileKindFloorKept || 0;
  const held = files?.fileKindHeldByLock || 0;
  if (!(moved > 0 || kept > 0 || held > 0)) return "";
  return (
    `Story and example files: ${moved} finding(s) reported one level lower; see fileKind in --json` +
    (kept > 0 ? `; ${kept} Floor finding(s) still gate, since a file's name or place lowers Reflex findings only (set "lowerStoryFloor": true in dsaf.config.json to report them at Reflex)` : "") +
    (held > 0 ? `; ${held} finding(s) keep their tier under a locked config setting` : "") +
    "."
  );
}

/**
 * Open Graph image templates: markup handed to satori / takumi (`new ImageResponse(...)`, Next.js `opengraph-image.tsx`
 * / `twitter-image.tsx`, `og-image.*`, `open-graph-image.*`, `*.satori.*` / `*.takumi.*`, Nuxt OG Image `OgImage/*.vue`
 * components) is rasterised to a fixed-size PNG and never reaches a browser DOM. DOM accessibility rules do not apply to
 * it (dsaf-hook.mjs), and neither do the token, spacing, typography and scale rules (OG_TEMPLATE_STYLE_RULES): the
 * renderer has no access to the page's design tokens, so the literals are the template's own.
 */
export const OG_TEMPLATE_FILE_RE = /(?:^|[\\/])(?:(?:opengraph|twitter|open-graph|og)-image(?:\.[\w-]+)*\.[cm]?[jt]sx?|[^\\/]+\.(?:satori|takumi)\.(?:vue|[cm]?[jt]sx?))$|(?:^|[\\/])OgImage[\\/][^\\/]+\.vue$/i;

export function isOgTemplateFile(filePath) {
  return OG_TEMPLATE_FILE_RE.test(typeof filePath === "string" ? filePath : "");
}

export function hasOgRasterizerEvidence(raw, filePath = "") {
  const s = typeof raw === "string" ? raw : "";
  if (!s.trim()) return /\.(?:satori|takumi)\.|(?:^|[\\/])OgImage[\\/]/i.test(String(filePath || ""));
  const clean = stripCommentsPreservingLines(s, { allowJsx: true });
  return /\b(?:ImageResponse|defineOgImage)\b|\bsatori\b|\btakumi\b|next\/og|@vercel\/og|nuxt-og-image/i.test(clean);
}

/** [start, end) spans of the argument lists of `new ImageResponse(...)` in `src`. */
export function imageResponseSpans(src) {
  const spans = [];
  const s = typeof src === "string" ? src : "";
  if (!s.includes("ImageResponse")) return spans;
  const clean = stripCommentsPreservingLines(s, { allowJsx: true });
  const strSpans = computeJsOuterStringSpans(clean, { isMarkupSfc: false, braceExprs: true });
  let masked = clean;
  if (strSpans.length > 0) {
    const chars = clean.split("");
    for (const [a, b] of strSpans) maskRangePreservingLines(chars, a, b);
    masked = chars.join("");
  }
  const re = /\bnew\s+ImageResponse\s*\(/g;
  let m;
  while ((m = re.exec(masked)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = findBalancedDelimEndSimple(s, open, "(", ")", true);
    if (close === -1) continue;
    spans.push([open, close]);
  }
  return spans;
}

// Rules whose fix is "use a design token or a scale value": out of scope in Open Graph image templates.
export const OG_TEMPLATE_STYLE_RULES = new Set([
  "dsaf/hardcoded-color",
  "dsaf/named-color",
  "dsaf/style-object-color",
  "dsaf/no-spectral-tailwind-color",
  "dsaf/tailwind-arbitrary",
  "dsaf/off-grid-spacing",
  "dsaf/off-scale-spacing",
  "dsaf/off-scale-font-size",
  "dsaf/off-scale-radius",
  "dsaf/off-scale-z-index",
  "dsaf/css-proliferation",
]);

/**
 * Drop findings of OG_TEMPLATE_STYLE_RULES that sit in an Open Graph image template: every such finding of a template
 * file (isOgTemplateFile), and in other script files the ones on the lines of a `new ImageResponse(...)` call. `raw` is
 * the file's text (for the ImageResponse lines). When `opts.lockedRules` is non-empty, filename-only OG exemptions require
 * rasterizer import/API evidence in `raw` before waiving any locked rule (or any rule when `"profile"`/`"ruleSet"` is locked).
 */
export function dropOgTemplateStyleFindings(findings, raw, filePath, opts = {}) {
  if (!Array.isArray(findings) || findings.length === 0) return findings;
  if (!findings.some((f) => f && OG_TEMPLATE_STYLE_RULES.has(f.ruleId))) return findings;
  const lockedRules = opts?.lockedRules instanceof Set ? opts.lockedRules : Array.isArray(opts?.lockedRules) ? new Set(opts.lockedRules) : null;
  if (isOgTemplateFile(filePath)) {
    const requireEvidence = Boolean(lockedRules && lockedRules.size > 0);
    const hasEvidence = !requireEvidence || hasOgRasterizerEvidence(raw, filePath);
    return findings.filter((f) => {
      if (!f || !OG_TEMPLATE_STYLE_RULES.has(f.ruleId)) return true;
      if (!hasEvidence && (lockedRules.has(f.ruleId) || lockedRules.has("profile") || lockedRules.has("ruleSet"))) return true;
      return false;
    });
  }
  if (!/\.[cm]?[jt]sx?$/i.test(String(filePath || ""))) return findings;
  const spans = imageResponseSpans(raw);
  if (spans.length === 0) return findings;
  const lineAt = (offset) => {
    let line = 1;
    for (let i = raw.indexOf("\n"); i !== -1 && i < offset; i = raw.indexOf("\n", i + 1)) line++;
    return line;
  };
  const ranges = spans.map(([a, b]) => [lineAt(a), lineAt(b)]);
  const kept = findings.filter((f) => !(f && OG_TEMPLATE_STYLE_RULES.has(f.ruleId) && ranges.some(([a, b]) => f.line >= a && f.line <= b)));
  return kept.length === findings.length ? findings : kept;
}

/**
 * Render an honest GitHub Actions `$GITHUB_STEP_SUMMARY` Markdown block from a CI verdict.
 */
export function formatGithubStepSummary(verdict, opts = {}) {
  const v = verdict || computeCiVerdict();
  const title = opts.title || "DSAF CI Honesty Verdict";
  const badge =
    v.status === "success"
      ? "PASS (success)"
      : v.status === "dry_run"
      ? "INFO (dry_run)"
      : v.status === "soft_skip"
      ? "WARN (soft_skip — checks skipped)"
      : v.softSkipOnProtected
      ? "FAIL (hard_fail — soft_skip forbidden on protected branch)"
      : v.status === "incomplete"
      ? "INCOMPLETE (the tool could not analyse every file or page)"
      : v.status === "partial" || v.status === "no_files"
      ? `${verdictLabel(v)} (${v.status === "partial" ? "some files in scope were not analysed" : "no file was analysed"})`
      : "FAIL (hard_fail)";
  const skippedText =
    v.skippedChecks.length > 0
      ? v.skippedChecks.map((s) => (typeof s === "string" ? s : `${s.check || "check"}: ${s.reason || "skipped"}`)).join("; ")
      : "none";
  return [
    `## ${escMdProseInline(title)}`,
    "",
    "| Field | Value |",
    "|---|---|",
    `| Verdict | ${escMdCell(badge)} |`,
    `| Floor Findings | ${v.floorCount} |`,
    `| Reflex Warnings | ${v.reflexCount} |`,
    `| Finish Notes | ${v.finishCount} |`,
    `| Skipped Checks | ${escMdProseCell(skippedText)} |`,
    `| Protected Branch Policy | ${v.isProtectedBranch || v.failOnSoftSkip ? "fail-closed" : "advisory"} |`,
    "",
  ].join("\n");
}

export const BOILERPLATE_REASON_RE =
  /^(?:ok|okay|fine|ignore|ignored|skip|temp|temporary|todo|fixme|later|needed|legacy|hack|workaround|test|testing|wip|na|n\/a|none|unknown|misc|other|placeholder|because|reason|fix|disable|disabled|suppressed|waive|waived|lgtm|required|intentional|exception|needed\s+here|temporary\s+fix|fix\s*later|will\s+fix\s+later)\.?$/i;

const JS_TIGHT_SQ_KW_RE =
  /(?:^|[^\w$.])(?:return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do|export|import|from|extends|is|infer|as|satisfies|keyof|get|set|static|async|readonly|accessor|override|abstract|declare|public|private|protected)$/;

function isProseContractionQuote(s, quoteIdx, minStart = 0, maxLen = s.length) {
  if (s[quoteIdx] !== "'" || quoteIdx <= minStart || quoteIdx + 1 >= maxLen) return false;
  if (!/[A-Za-z0-9]/.test(s[quoteIdx - 1]) || !/[A-Za-z]/.test(s[quoteIdx + 1])) return false;
  const prefix = s.slice(Math.max(minStart, quoteIdx - 24), quoteIdx);
  return !JS_TIGHT_SQ_KW_RE.test(prefix);
}

function findBlockCommentOpenBack(s, closeSlashIdx, minStart = 0, allowJsx = true) {
  if (!s || closeSlashIdx < minStart + 3 || s[closeSlashIdx] !== "/" || s[closeSlashIdx - 1] !== "*") return -1;
  const nearest = s.lastIndexOf("/*", closeSlashIdx - 3);
  if (nearest === -1 || nearest < minStart) return -1;
  if (s.indexOf("*/", nearest + 2) + 1 !== closeSlashIdx) return -1;
  if (!(allowJsx ? /["'`/<]/ : /["'`/]/).test(s.slice(minStart, nearest))) return nearest;
  const skipLocalWsAndCmt = (pos, limit) => {
    let cur = pos;
    while (cur < limit) {
      if (/\s/.test(s[cur])) {
        cur++;
        continue;
      }
      if (cur + 1 < limit && s[cur] === "/" && s[cur + 1] === "/") {
        const nl = s.indexOf("\n", cur + 2);
        if (nl === -1 || nl >= limit) return limit;
        cur = nl + 1;
        continue;
      }
      if (cur + 1 < limit && s[cur] === "/" && s[cur + 1] === "*") {
        const ce = s.indexOf("*/", cur + 2);
        if (ce === -1 || ce + 2 > limit) return limit;
        cur = ce + 2;
        continue;
      }
      break;
    }
    return cur;
  };
  const findLocalParenClose = (openP, limit) => {
    let depth = 1;
    let pq = null;
    for (let pk = openP + 1; pk < limit; pk++) {
      const pc = s[pk];
      if (pq) {
        if (pc === "\\" && pk + 1 < limit) {
          pk += quotedEscLen(s, pk, limit) - 1;
          continue;
        }
        if (pc === pq || (pq !== "`" && pc === "\n")) pq = null;
        continue;
      }
      if (pc === "/" && pk + 1 < limit && s[pk + 1] === "/") {
        const nl = s.indexOf("\n", pk + 2);
        if (nl === -1 || nl >= limit) return -1;
        pk = nl;
        continue;
      }
      if (pc === "/" && pk + 1 < limit && s[pk + 1] === "*") {
        const ce = s.indexOf("*/", pk + 2);
        if (ce === -1 || ce + 2 > limit) return -1;
        pk = ce + 1;
        continue;
      }
      if (pc === '"' || pc === "'" || pc === "`") pq = pc;
      else if (pc === "(") depth++;
      else if (pc === ")") {
        depth--;
        if (depth === 0) return pk;
      }
    }
    return -1;
  };
  let q = null;
  let lastSig = "";
  let sawNewline = false;
  let lastIdent = "";
  let prevIdent = "";
  let lastIdentIsMember = false;
  const pStack = [];
  const ctxStack = [];
  const resetIdent = () => {
    lastIdent = "";
    prevIdent = "";
    lastIdentIsMember = false;
  };
  let k = minStart;
  while (k < closeSlashIdx) {
    const ch = s[k];
    const top = ctxStack.length > 0 ? ctxStack[ctxStack.length - 1] : null;
    if (q) {
      const isJsxAttrQ = top?.kind === "tag" && top.gDepth === 0;
      if (!isJsxAttrQ && ch === "\\" && k + 1 < closeSlashIdx) {
        k += quotedEscLen(s, k, closeSlashIdx);
        continue;
      }
      if (q === "`" && ch === "$" && k + 1 < closeSlashIdx && s[k + 1] === "{") {
        ctxStack.push({ kind: "brace", isTpl: true });
        q = null;
        lastSig = "{";
        resetIdent();
        sawNewline = false;
        k += 2;
        continue;
      }
      if (ch === q || (q !== "`" && !isJsxAttrQ && ch === "\n")) {
        const closedByQuote = ch === q;
        if (top && top.kind === "tag") top.lastSigChar = closedByQuote ? q : top.lastSigChar;
        lastSig = closedByQuote ? q : lastSig;
        q = null;
        resetIdent();
        sawNewline = !closedByQuote;
      }
      k++;
      continue;
    }
    if (top && top.kind === "tag") {
      if (ch === "/" && k + 1 < closeSlashIdx && s[k + 1] === "*") {
        const ce = s.indexOf("*/", k + 2);
        if (ce === -1) break;
        if (ce + 1 === closeSlashIdx) return k;
        if (ce + 1 > closeSlashIdx) break;
        k = ce + 2;
        continue;
      }
      if (ch === "/" && k + 1 < closeSlashIdx && s[k + 1] === "/") {
        const nl = s.indexOf("\n", k + 2);
        if (nl === -1) break;
        k = nl + 1;
        continue;
      }
      if (ch === '"' || ch === "'" || (ch === "`" && top.gDepth > 0)) {
        q = ch;
        top.hasNonEmpty = true;
        top.lastSigChar = ch;
        sawNewline = false;
        k++;
        continue;
      }
      if (ch === "`" && top.gDepth === 0) {
        ctxStack.pop();
        q = "`";
        lastSig = "`";
        resetIdent();
        sawNewline = false;
        k++;
        continue;
      }
      if (ch === "{") {
        top.hasNonEmpty = true;
        top.lastSigChar = "{";
        ctxStack.push({ kind: "brace", isTpl: false });
        lastSig = "{";
        resetIdent();
        sawNewline = false;
        k++;
        continue;
      }
      if (ch === "<") {
        top.lastSigChar = "<";
        top.gDepth++;
        k++;
        continue;
      }
      if (top.gDepth > 0 && ch === "=" && k + 1 < closeSlashIdx && s[k + 1] === ">") {
        top.lastSigChar = ">";
        k += 2;
        continue;
      }
      if (ch === ";" || (ch === "," && top.gDepth === 0) || (ch === "=" && k + 1 < closeSlashIdx && s[k + 1] === ">")) {
        ctxStack.pop();
        lastSig = ch === "=" ? "=>" : ch;
        resetIdent();
        sawNewline = false;
        k += ch === "=" ? 2 : 1;
        continue;
      }
      if (ch === ">") {
        if (top.gDepth > 0) {
          top.gDepth--;
          top.lastSigChar = ">";
          k++;
          continue;
        }
        const isSelf = top.lastSigChar === "/";
        const isVoid = top.isLower && VOID_HTML_TAGS.has(top.name);
        const isRawLowerTag = top.isLower && (top.name === "script" || top.name === "style");
        const tagBody = s.slice(top.start + 1 + top.rawTag.length, k).trim();
        const hasCompArgs = tagBody.startsWith("<");
        const isDefGen = tagBody.startsWith("=");
        const isExtGen = /(?:^|\s)extends(?:\s+[^\s=/>]|\s*\{)/.test(tagBody);
        const closeTagRe = new RegExp("</" + top.name.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&") + "\\s*>", "i");
        const isModGen =
          /^(?:const|in|out)$/.test(top.rawTag) &&
          /^[A-Za-z_$][\w$]*(?:\s+out\s+[A-Za-z_$][\w$]*)?(?:\s*=\s*[\s\S]*)?$/.test(tagBody) &&
          !closeTagRe.test(s.slice(k + 1));
        let isGenAfterParen = false;
        if (!hasCompArgs && (!top.hasNonEmpty || isModGen || isDefGen || /^(?:const|in|out)$/.test(top.rawTag))) {
          const lookLimit = Math.min(s.length, Math.max(closeSlashIdx + 512, k + 2048));
          const ag = skipLocalWsAndCmt(k + 1, lookLimit);
          if (ag < lookLimit && s[ag] === "(") {
            const rp = findLocalParenClose(ag, lookLimit);
            if (rp !== -1 && rp < lookLimit) {
              const ar = skipLocalWsAndCmt(rp + 1, lookLimit);
              if (ar < lookLimit && (s.startsWith("=>", ar) || s[ar] === ":")) {
                isGenAfterParen = true;
              } else if (ar < lookLimit && s[ar] === "{") {
                isGenAfterParen = !closeTagRe.test(s.slice(rp + 1));
              }
            }
          }
        }
        const isGeneric = !hasCompArgs && (isDefGen || isExtGen || isModGen || isGenAfterParen);
        ctxStack.pop();
        if (!isSelf && !isVoid && !isGeneric) {
          if (top.isLower && top.name === "style") {
            let aw = k + 1;
            while (aw < closeSlashIdx && /\s/.test(s[aw])) aw++;
            if (aw < closeSlashIdx && s[aw] !== "{") {
              const scRe = /<\/style\s*>/gi;
              scRe.lastIndex = k + 1;
              const scHit = scRe.exec(s);
              if (!scHit || scHit.index + scHit[0].length > closeSlashIdx) break;
              lastSig = "jsx>";
              resetIdent();
              sawNewline = false;
              k = scHit.index + scHit[0].length;
              continue;
            }
          } else if (!isRawLowerTag) {
            ctxStack.push({ kind: "markup", tag: top.name });
          }
        }
        lastSig = "jsx>";
        resetIdent();
        sawNewline = false;
        k++;
        continue;
      }
      if (!/\s/.test(ch)) {
        top.lastSigChar = ch;
        if (ch !== "/") top.hasNonEmpty = true;
      }
      k++;
      continue;
    }
    if (top && top.kind === "markup") {
      if (ch === "{") {
        ctxStack.push({ kind: "brace", isTpl: false });
        lastSig = "{";
        resetIdent();
        sawNewline = false;
        k++;
        continue;
      }
      if (ch === "<") {
        if (s.startsWith("<!--", k)) {
          const ce = htmlCommentCloseAt(s, k);
          if (ce === -1 || ce + 3 > closeSlashIdx) break;
          k = ce + 3;
          continue;
        }
        if (k + 1 < closeSlashIdx && s[k + 1] === "/") {
          const cm = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(k, Math.min(closeSlashIdx + 1, k + 80)));
          if (cm) {
            const ct = (cm[1] || "").toLowerCase();
            if (!ct) {
              ctxStack.pop();
            } else {
              for (let mk = ctxStack.length - 1; mk >= 0; mk--) {
                if (ctxStack[mk].kind !== "markup") break;
                if (ctxStack[mk].tag === ct) {
                  ctxStack.length = mk;
                  break;
                }
              }
            }
            k += cm[0].length;
            lastSig = "jsx>";
            resetIdent();
            sawNewline = false;
            continue;
          }
        }
        if (k + 1 < closeSlashIdx && s[k + 1] === ">") {
          ctxStack.push({ kind: "markup", tag: "" });
          k += 2;
          lastSig = "jsx>";
          resetIdent();
          sawNewline = false;
          continue;
        }
        const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/><])/.exec(s.slice(k, Math.min(closeSlashIdx + 1, k + 64)));
        if (tm && (s[k + tm[0].length] !== "<" || /^[A-Z]/.test(tm[1]) || tm[1].includes("."))) {
          ctxStack.push({
            kind: "tag",
            name: tm[1].toLowerCase(),
            rawTag: tm[1],
            start: k,
            isLower: /^[a-z]/.test(tm[1]),
            hasNonEmpty: false,
            gDepth: 0,
            lastSigChar: "",
          });
          k += tm[0].length;
          continue;
        }
      }
      k++;
      continue;
    }
    if (ch === "/" && k + 1 < closeSlashIdx && s[k + 1] === "*") {
      const ce = s.indexOf("*/", k + 2);
      if (ce === -1) break;
      if (ce + 1 === closeSlashIdx) return k;
      if (ce + 1 > closeSlashIdx) break;
      if (s.slice(k, ce + 2).includes("\n")) sawNewline = true;
      k = ce + 2;
      continue;
    }
    if (ch === "/" && k + 1 < closeSlashIdx && s[k + 1] === "/") {
      const nl = s.indexOf("\n", k + 2);
      if (nl === -1) break;
      sawNewline = true;
      k = nl + 1;
      continue;
    }
    if (ch === "/") {
      const canRx =
        !(k > minStart && s[k - 1] === "<" && (!s[k + 1] || /[A-Za-z>\s]/.test(s[k + 1]))) &&
        (lastSig === "" ||
          lastSig === "control)" ||
          lastSig === "=>" ||
          lastSig === "kw" ||
          (lastSig.length === 1 && /[=([,:;!&|?{}~+\-*%^<>]/.test(lastSig)));
      if (canRx && k + 1 < closeSlashIdx && s[k + 1] !== "/") {
        const reEnd = skipJsRegexInExpr(s, k, "=", k, false, allowJsx);
        if (reEnd !== -1) {
          if (reEnd > closeSlashIdx) return -1;
          lastSig = "/";
          resetIdent();
          sawNewline = false;
          k = reEnd;
          continue;
        }
      }
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const isContract = isProseContractionQuote(s, k, minStart, closeSlashIdx);
      if (!isContract) {
        q = ch;
        lastSig = ch;
        resetIdent();
        sawNewline = false;
      }
      k++;
      continue;
    }
    if (allowJsx && ch === "<") {
      const canJsx =
        lastSig === "" ||
        lastSig === "control)" ||
        lastSig === "=>" ||
        lastSig === "kw" ||
        (lastSig.length === 1 && /[=([,:;?&|{}~+\-*%^!]/.test(lastSig));
      if (canJsx) {
        if (k + 1 < closeSlashIdx && s[k + 1] === ">") {
          ctxStack.push({ kind: "markup", tag: "" });
          k += 2;
          lastSig = "jsx>";
          resetIdent();
          sawNewline = false;
          continue;
        }
        const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/><])/.exec(s.slice(k, Math.min(closeSlashIdx + 1, k + 64)));
        if (tm && (s[k + tm[0].length] !== "<" || /^[A-Z]/.test(tm[1]) || tm[1].includes("."))) {
          ctxStack.push({
            kind: "tag",
            name: tm[1].toLowerCase(),
            rawTag: tm[1],
            start: k,
            isLower: /^[a-z]/.test(tm[1]),
            hasNonEmpty: false,
            gDepth: 0,
            lastSigChar: "",
          });
          k += tm[0].length;
          continue;
        }
      }
    }
    if (ch === "{") {
      ctxStack.push({ kind: "brace", isTpl: false });
      lastSig = "{";
      resetIdent();
      sawNewline = false;
    } else if (ch === "}") {
      if (top && top.kind === "brace") {
        const popped = ctxStack.pop();
        if (popped.isTpl) {
          q = "`";
          lastSig = "}";
          resetIdent();
          sawNewline = false;
          k++;
          continue;
        }
      }
      lastSig = "}";
      resetIdent();
      sawNewline = false;
    } else if (/[A-Za-z0-9_$]/.test(ch)) {
      const isMember = lastSig === "." || lastSig === "#";
      let wEnd = k + 1;
      while (wEnd < closeSlashIdx && /[A-Za-z0-9_$]/.test(s[wEnd])) wEnd++;
      const word = s.slice(k, wEnd);
      prevIdent = lastIdentIsMember ? "" : lastIdent;
      lastIdent = word;
      lastIdentIsMember = isMember;
      lastSig =
        !isMember && /^(?:return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.test(word)
          ? "kw"
          : "id";
      sawNewline = false;
      k = wEnd;
      continue;
    } else if (ch === "(") {
      const isCtrl =
        !lastIdentIsMember &&
        (/^(?:if|while|for|with|catch|switch)$/.test(lastIdent) || (lastIdent === "await" && prevIdent === "for"));
      pStack.push(isCtrl);
      lastSig = "(";
      resetIdent();
      sawNewline = false;
    } else if (ch === ")") {
      lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      resetIdent();
      sawNewline = false;
    } else if (ch === "=" && k + 1 < closeSlashIdx && s[k + 1] === ">") {
      lastSig = "=>";
      resetIdent();
      sawNewline = false;
      k += 2;
      continue;
    } else if ((ch === "+" || ch === "-") && k + 1 < closeSlashIdx && s[k + 1] === ch) {
      const isPost =
        !sawNewline && (lastSig === "id" || lastSig === ")" || lastSig === "]" || lastSig === "tsNonNull");
      lastSig = isPost ? "postIncDec" : ch;
      resetIdent();
      sawNewline = false;
      k += 2;
      continue;
    } else if (ch === "!") {
      if (k + 1 < closeSlashIdx && s[k + 1] === "=") {
        lastSig = "=";
        resetIdent();
        sawNewline = false;
        k += k + 2 < closeSlashIdx && s[k + 2] === "=" ? 3 : 2;
        continue;
      }
      if (!sawNewline && (lastSig === "id" || lastSig === ")" || lastSig === "]" || lastSig === "tsNonNull")) {
        lastSig = "tsNonNull";
      } else {
        lastSig = "!";
      }
      resetIdent();
      sawNewline = false;
    } else if (ch === "\n" || ch === "\r") {
      sawNewline = true;
    } else if (!/\s/.test(ch)) {
      lastSig = ch;
      resetIdent();
      sawNewline = false;
    }
    k++;
  }
  return -1;
}

function skipWsAndBlockCommentsBack(s, pos, minStart = 0, allowNewlines = true, allowJsx = true) {
  let cur = pos;
  while (cur >= minStart) {
    while (cur >= minStart && (allowNewlines ? /\s/.test(s[cur]) : s[cur] === " " || s[cur] === "\t")) cur--;
    if (cur >= minStart + 1 && s[cur] === "/" && s[cur - 1] === "*") {
      const openC = findBlockCommentOpenBack(s, cur, minStart, allowJsx);
      if (openC !== -1 && openC >= minStart) {
        if (!allowNewlines && s.slice(openC, cur + 1).includes("\n")) break;
        cur = openC - 1;
        continue;
      }
    }
    break;
  }
  return cur;
}

const VOID_HTML_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

function findLineCommentStartOnLine(str, lineStart, lineEnd, minStart = lineStart, allowJsx = true) {
  // C4: only a `//` that starts before lineEnd counts, so search the line, not the rest of the string.
  const fsFrom = Math.max(0, lineStart);
  const fsRel = str.slice(fsFrom, Math.max(0, lineEnd + 1)).indexOf("//");
  const firstSlash = fsRel === -1 ? -1 : fsFrom + fsRel;
  if (firstSlash === -1 || firstSlash >= lineEnd) return -1;
  const btIdx = str.indexOf("`", lineStart);
  const hasBt = btIdx !== -1 && btIdx < lineEnd;
  const bcCloseIdx = str.indexOf("*/", lineStart);
  const hasBlockClose = bcCloseIdx !== -1 && bcCloseIdx < lineEnd;
  const prevBlockOpen = str.lastIndexOf("/*", lineStart);
  const prevBlockClose = str.lastIndexOf("*/", lineStart);
  const maybeInBlock = prevBlockOpen >= minStart && prevBlockOpen > prevBlockClose;
  const hasStyleClose = allowJsx && /<\/style\s*>/i.test(str.slice(lineStart, lineEnd));
  const prevStyleOpen = hasStyleClose ? str.slice(minStart, lineStart).toLowerCase().lastIndexOf("<style") : -1;
  const prevStyleOpenAbs = prevStyleOpen !== -1 ? minStart + prevStyleOpen : -1;
  const hasPriorBt = lineStart > minStart && str.lastIndexOf("`", lineStart - 1) >= minStart;
  const hasPriorJsx = allowJsx && lineStart > minStart && str.lastIndexOf("<", lineStart - 1) >= minStart;
  const singleSlashIdx = lineStart > minStart ? str.indexOf("/", lineStart) : -1;
  const hasSlashBeforeComment = singleSlashIdx !== -1 && singleSlashIdx < firstSlash;
  let scanStart = lineStart;
  if (hasBt || hasBlockClose || maybeInBlock || prevStyleOpenAbs !== -1 || hasPriorBt || hasPriorJsx || hasSlashBeforeComment) {
    if (hasPriorBt || hasPriorJsx || hasSlashBeforeComment) {
      scanStart = minStart;
    } else {
      let anchor = Math.max(minStart, lineStart - 4096);
      if (maybeInBlock && prevBlockOpen < anchor) {
        anchor = prevBlockOpen;
      }
      if (prevStyleOpenAbs !== -1 && prevStyleOpenAbs < anchor) {
        anchor = prevStyleOpenAbs;
      }
      if (anchor > minStart) {
        const prevNl = str.lastIndexOf("\n", anchor);
        scanStart = prevNl !== -1 && prevNl + 1 >= minStart ? prevNl + 1 : minStart;
      } else {
        scanStart = minStart;
      }
    }
  }
  while (scanStart > minStart) {
    let prevEnd = scanStart - 1;
    if (str[prevEnd] === "\n") prevEnd--;
    if (prevEnd >= minStart && str[prevEnd] === "\r") prevEnd--;
    if (prevEnd >= minStart && str[prevEnd] === "\\") {
      const prevNl = str.lastIndexOf("\n", prevEnd);
      scanStart = prevNl !== -1 && prevNl + 1 >= minStart ? prevNl + 1 : minStart;
    } else {
      break;
    }
  }
  let q = null;
  let qInJsxAttr = false;
  let lastSig = "";
  const pStack = [];
  const stack = [];
  let lastIdent = "";
  let prevIdent = "";
  let lastIdentIsMember = false;
  let sawNewline = false;
  const resetIdent = () => {
    lastIdent = "";
    prevIdent = "";
    lastIdentIsMember = false;
  };
  const tryScanJsxOpenAt = (ltPos) => {
    let curMin = scanStart;
    for (let si = stack.length - 1; si >= 0; si--) {
      if (stack[si].kind === "expr" || stack[si].kind === "tpl") {
        curMin = stack[si].minOffset;
        break;
      }
    }
    const tagRes = parseMarkupOpenTagCore(str, ltPos, true, false, {
      fullSrc: str,
      fullOffset: 0,
      minOffset: curMin,
    });
    if (!tagRes) return null;
    return {
      end: tagRes.end - 1,
      attrStart: tagRes.attrStart,
      tagLower: tagRes.tag,
      isLower: /^[a-z]/.test(tagRes.rawTag),
      selfClosing: tagRes.selfClosing,
    };
  };
  const pushJsxOpenTag = (openRes) => {
    if (!openRes.selfClosing && !(openRes.isLower && VOID_HTML_TAGS.has(openRes.tagLower))) {
      let afterOpen = openRes.end + 1;
      while (afterOpen < lineEnd && /\s/.test(str[afterOpen])) afterOpen++;
      const isRawStyleTag = openRes.isLower && openRes.tagLower === "style" && str[afterOpen] !== "{";
      stack.push({ kind: "jsx", tag: openRes.tagLower, rawText: isRawStyleTag });
    }
    lastSig = "jsx>";
    resetIdent();
    sawNewline = false;
  };
  for (let k = scanStart; k < lineEnd; k++) {
    const ch = str[k];
    if (q) {
      if (!qInJsxAttr && ch === "\\" && k + 1 < lineEnd) {
        const escLen = quotedEscLen(str, k, lineEnd);
        if (str.slice(k, k + escLen).includes("\n")) sawNewline = true;
        else sawNewline = false;
        k += escLen - 1;
        continue;
      }
      if (q === "`" && ch === "$" && k + 1 < lineEnd && str[k + 1] === "{") {
        stack.push({ kind: "tpl", braceDepth: 0, minOffset: k + 2 });
        q = null;
        qInJsxAttr = false;
        lastSig = "{";
        resetIdent();
        sawNewline = false;
        k++;
        continue;
      }
      if (ch === q || (!qInJsxAttr && q !== "`" && ch === "\n")) {
        const closedQuote = ch === q;
        q = null;
        qInJsxAttr = false;
        lastSig = ch;
        resetIdent();
        sawNewline = !closedQuote && ch === "\n";
      } else if (ch === "\n") {
        sawNewline = true;
      }
      continue;
    }
    const top = stack.length > 0 ? stack[stack.length - 1] : null;
    if (top && top.kind === "jsxTag") {
      if (ch === '"' || ch === "'") {
        q = ch;
        qInJsxAttr = true;
        lastSig = ch;
        resetIdent();
        sawNewline = false;
        continue;
      }
      if (ch === "{") {
        stack.push({ kind: "expr", braceDepth: 0, minOffset: k + 1 });
        lastSig = "{";
        resetIdent();
        sawNewline = false;
        continue;
      }
      if (ch === "/" && k + 1 < lineEnd && str[k + 1] === "/") {
        if (k >= lineStart) return k;
        const nl = str.indexOf("\n", k + 2);
        if (nl === -1 || nl >= lineEnd) return -1;
        sawNewline = true;
        k = nl;
        continue;
      }
      if (ch === "/" && k + 1 < lineEnd && str[k + 1] === "*") {
        const ce = str.indexOf("*/", k + 2);
        if (ce === -1 || ce + 2 > lineEnd) return -1;
        if (str.slice(k, ce + 2).includes("\n")) sawNewline = true;
        k = ce + 1;
        continue;
      }
      continue;
    }
    if (top && top.kind === "jsx") {
      if (!top.rawText && ch === "{") {
        stack.push({ kind: "expr", braceDepth: 0, minOffset: k + 1 });
        lastSig = "{";
        resetIdent();
        sawNewline = false;
        continue;
      }
      if (ch === "<") {
        if (str[k + 1] === "/") {
          const closeM = /^<\/\s*([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(str.slice(k, Math.min(lineEnd, k + 80)));
          if (closeM) {
            const ct = (closeM[1] || "").toLowerCase();
            if (!top.rawText) {
              if (!ct) {
                stack.pop();
              } else {
                for (let sIdx = stack.length - 1; sIdx >= 0; sIdx--) {
                  if (stack[sIdx].kind !== "jsx") break;
                  if (stack[sIdx].tag === ct) {
                    stack.length = sIdx;
                    break;
                  }
                }
              }
              lastSig = "jsx>";
              resetIdent();
              sawNewline = false;
              k += closeM[0].length - 1;
              continue;
            }
            if (ct === top.tag) {
              stack.pop();
              lastSig = "jsx>";
              resetIdent();
              sawNewline = false;
              k += closeM[0].length - 1;
              continue;
            }
          }
        }
        if (top.rawText) continue;
        if (str[k + 1] === ">") {
          stack.push({ kind: "jsx", tag: "", rawText: false });
          lastSig = "jsx>";
          resetIdent();
          sawNewline = false;
          k++;
          continue;
        }
        if (/[A-Za-z]/.test(str[k + 1] || "")) {
          const openRes = tryScanJsxOpenAt(k);
          if (openRes) {
            if (openRes.end < lineEnd) {
              pushJsxOpenTag(openRes);
              k = openRes.end;
              continue;
            }
            if (openRes.attrStart <= lineEnd) {
              stack.push({ kind: "jsxTag", tag: openRes.tagLower });
              k = openRes.attrStart - 1;
              continue;
            }
          }
        }
      }
      continue;
    }
    if (top && (top.kind === "tpl" || top.kind === "expr")) {
      if (ch === "{") {
        top.braceDepth++;
        lastSig = "{";
        resetIdent();
        sawNewline = false;
        continue;
      }
      if (ch === "}") {
        if (top.braceDepth === 0) {
          stack.pop();
          if (top.kind === "tpl") {
            q = "`";
            qInJsxAttr = false;
            resetIdent();
            sawNewline = false;
            continue;
          }
          lastSig = "}";
          resetIdent();
          sawNewline = false;
          continue;
        }
        top.braceDepth--;
        lastSig = "}";
        resetIdent();
        sawNewline = false;
        continue;
      }
    }
    if (allowJsx && ch === "<" && (str[k + 1] === ">" || /[A-Za-z]/.test(str[k + 1] || ""))) {
      const canJsxHere =
        lastSig === "" ||
        lastSig === "control)" ||
        lastSig === "=>" ||
        lastSig === "jsx>" ||
        (!lastIdentIsMember && /^(?:return|throw|case|default|yield|await|else|do|void)$/.test(lastIdent)) ||
        (lastSig.length === 1 && /[=([,{}:?+&|!~;><*/%^+-]/.test(lastSig));
      if (canJsxHere) {
        if (str[k + 1] === ">") {
          stack.push({ kind: "jsx", tag: "", rawText: false });
          lastSig = "jsx>";
          resetIdent();
          sawNewline = false;
          k++;
          continue;
        }
        const openRes = tryScanJsxOpenAt(k);
        if (openRes) {
          if (openRes.end < lineEnd) {
            pushJsxOpenTag(openRes);
            k = openRes.end;
            continue;
          }
          if (openRes.attrStart <= lineEnd) {
            stack.push({ kind: "jsxTag", tag: openRes.tagLower });
            k = openRes.attrStart - 1;
            continue;
          }
        }
      }
    }
    if (ch === "/" && k + 1 < lineEnd && str[k + 1] === "/") {
      if (k >= lineStart) return k;
      const nl = str.indexOf("\n", k + 2);
      if (nl === -1 || nl >= lineEnd) return -1;
      sawNewline = true;
      k = nl;
      continue;
    }
    if (ch === "/" && k + 1 < lineEnd && str[k + 1] === "*") {
      const ce = str.indexOf("*/", k + 2);
      if (ce === -1 || ce + 2 > lineEnd) return -1;
      if (str.slice(k, ce + 2).includes("\n")) sawNewline = true;
      k = ce + 1;
      continue;
    }
    if (ch === "/") {
      const canRegex =
        !(k > scanStart && str[k - 1] === "<" && (!str[k + 1] || /[A-Za-z>\s]/.test(str[k + 1]))) &&
        (lastSig === "" ||
          lastSig === "control)" ||
          lastSig === "=>" ||
          lastSig === "kw" ||
          (lastSig.length === 1 && /[=([,:;!&|?{}~+\-*%^<>]/.test(lastSig)));
      if (canRegex) {
        const reEnd = skipJsRegexInExpr(str, k, "=", k, false, allowJsx);
        if (reEnd !== -1 && reEnd <= lineEnd) {
          lastSig = "/";
          resetIdent();
          sawNewline = false;
          k = reEnd - 1;
          continue;
        }
      }
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      q = ch;
      qInJsxAttr = false;
      lastSig = ch;
      resetIdent();
      sawNewline = false;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      const isMember = lastSig === "." || lastSig === "#";
      let wEnd = k + 1;
      while (wEnd < lineEnd && /[A-Za-z0-9_$]/.test(str[wEnd])) wEnd++;
      const word = str.slice(k, wEnd);
      prevIdent = lastIdentIsMember ? "" : lastIdent;
      lastIdent = word;
      lastIdentIsMember = isMember;
      lastSig =
        !isMember && /^(?:return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.test(word)
          ? "kw"
          : "id";
      sawNewline = false;
      k = wEnd - 1;
      continue;
    }
    if (ch === "(") {
      const isCtrl =
        !lastIdentIsMember &&
        (/^(?:if|while|for|with|catch|switch)$/.test(lastIdent) || (lastIdent === "await" && prevIdent === "for"));
      pStack.push(isCtrl);
      lastSig = "(";
      resetIdent();
      sawNewline = false;
    } else if (ch === ")") {
      lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      resetIdent();
      sawNewline = false;
    } else if (ch === "=" && k + 1 < lineEnd && str[k + 1] === ">") {
      lastSig = "=>";
      resetIdent();
      sawNewline = false;
      k++;
    } else if ((ch === "+" || ch === "-") && k + 1 < lineEnd && str[k + 1] === ch) {
      const isPost = !sawNewline && (lastSig === "id" || lastSig === ")" || lastSig === "]" || lastSig === "tsNonNull");
      lastSig = isPost ? "postIncDec" : ch;
      resetIdent();
      sawNewline = false;
      k++;
    } else if (ch === "!") {
      if (k + 1 < lineEnd && str[k + 1] === "=") {
        lastSig = "=";
        k += k + 2 < lineEnd && str[k + 2] === "=" ? 2 : 1;
      } else if (!sawNewline && (lastSig === "id" || lastSig === ")" || lastSig === "]" || lastSig === "tsNonNull")) {
        lastSig = "tsNonNull";
      } else {
        lastSig = "!";
      }
      resetIdent();
      sawNewline = false;
    } else if (ch === "\n") {
      sawNewline = true;
    } else if (!/\s/.test(ch)) {
      lastSig = ch;
      resetIdent();
      sawNewline = false;
    }
  }
  return -1;
}

// R14-scanner-4: the index pays off for a source that is asked about many times. The backtick checks ask once about a
// fresh window of up to 8192 characters before each backtick, and building and caching an index for every window was
// most of the scan of a file of backticks; such a string takes the direct path of skipWsAndJsCommentsBack (same result).
const SRC_LINE_SLASH_CACHE = new Map();
function getLineSlashIndex(s) {
  if (!s || s.length <= 8192) return null;
  let cached = SRC_LINE_SLASH_CACHE.get(s);
  if (cached) {
    SRC_LINE_SLASH_CACHE.delete(s);
    SRC_LINE_SLASH_CACHE.set(s, cached);
    return cached;
  }
  const nlOffsets = [];
  for (let p = s.indexOf("\n"); p !== -1; p = s.indexOf("\n", p + 1)) nlOffsets.push(p);
  const ssOffsets = [];
  for (let p = s.indexOf("//"); p !== -1; p = s.indexOf("//", p + 2)) ssOffsets.push(p);
  cached = { nlOffsets, ssOffsets };
  if (SRC_LINE_SLASH_CACHE.size >= 8) {
    SRC_LINE_SLASH_CACHE.delete(SRC_LINE_SLASH_CACHE.keys().next().value);
  }
  SRC_LINE_SLASH_CACHE.set(s, cached);
  return cached;
}

// R14-scanner-4: `s.lastIndexOf("\n", pos)`. lastIndexOf reads backwards one character at a time, about ten times slower
// than the forward search, and the backtick checks ask it about a window of up to 8192 characters that, in a minified
// file, has no newline at all: ask the forward search first.
function lastNewlineAtOrBefore(s, pos) {
  const first = s.indexOf("\n");
  return first === -1 || first > pos ? -1 : s.lastIndexOf("\n", pos);
}

function skipWsAndJsCommentsBack(s, pos, minStart = 0, allowJsx = true) {
  const lsMeta = getLineSlashIndex(s);
  let cur = pos;
  while (cur >= minStart) {
    cur = skipWsAndBlockCommentsBack(s, cur, minStart, true, allowJsx);
    if (cur < minStart) break;
    let lineStart;
    if (lsMeta) {
      const nl = lsMeta.nlOffsets;
      let lo = 0;
      let hi = nl.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (nl[mid] <= cur) lo = mid + 1;
        else hi = mid;
      }
      const prevNl = lo > 0 ? nl[lo - 1] : -1;
      lineStart = Math.max(minStart, prevNl + 1);
      const ss = lsMeta.ssOffsets;
      let sLo = 0;
      let sHi = ss.length;
      while (sLo < sHi) {
        const mid = (sLo + sHi) >>> 1;
        if (ss[mid] < lineStart) sLo = mid + 1;
        else sHi = mid;
      }
      const lc =
        sLo < ss.length && ss[sLo] < cur + 1
          ? findLineCommentStartOnLine(s, lineStart, cur + 1, minStart, allowJsx)
          : -1;
      if (lc !== -1) {
        cur = lc - 1;
        continue;
      }
      break;
    }
    lineStart = Math.max(minStart, lastNewlineAtOrBefore(s, cur) + 1);
    const lc = findLineCommentStartOnLine(s, lineStart, cur + 1, minStart, allowJsx);
    if (lc !== -1) {
      cur = lc - 1;
      continue;
    }
    break;
  }
  return cur;
}

function isRawHtmlTag(tagObjOrRaw, expectedLower, caseSensitive = false) {
  const raw =
    typeof tagObjOrRaw === "string"
      ? tagObjOrRaw
      : tagObjOrRaw?.rawTag || tagObjOrRaw?.tag || "";
  return caseSensitive ? raw === expectedLower : raw.toLowerCase() === expectedLower;
}

function isRcdataHtmlTag(tagObjOrRaw, caseSensitive = false) {
  return isRawHtmlTag(tagObjOrRaw, "title", caseSensitive) || isRawHtmlTag(tagObjOrRaw, "textarea", caseSensitive);
}

function findRcdataCloseRaw(src, bodyStart, tagName) {
  const s = String(src || "");
  const safe = String(tagName || "").toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!safe) return null;
  const re = new RegExp(`</${safe}(?:[\\s/][^>]*)?>`, "gi");
  re.lastIndex = Math.max(0, bodyStart);
  const m = re.exec(s);
  if (!m) return null;
  return { closeStart: m.index, closeEnd: m.index + m[0].length };
}

const TS_BANG_PARENS_CACHE = new Map();

function skipTsBangBack(s, pos, minStart, skipLineComments, allowNewlines, allowJsx) {
  if (!Array.isArray(s)) {
    return skipLineComments
      ? skipWsAndJsCommentsBack(s, pos, minStart, allowJsx)
      : skipWsAndBlockCommentsBack(s, pos, minStart, allowNewlines, allowJsx);
  }
  let cur = pos;
  while (cur >= minStart && (allowNewlines ? /\s/.test(s[cur]) : s[cur] === " " || s[cur] === "\t")) {
    cur--;
  }
  return cur;
}

function isTsNonNullBang(s, idx, minStart = 0, skipLineComments = true, allowJsx = true, closeParenCtrl = null) {
  const isArr = Array.isArray(s);
  const p = skipLineComments
    ? skipTsBangBack(s, idx - 1, minStart, true, true, allowJsx)
    : skipTsBangBack(s, idx - 1, minStart, false, true, allowJsx);
  if (p < minStart || s[p] !== "!") return false;
  let q = skipTsBangBack(s, p - 1, minStart, false, false, allowJsx);
  while (q >= minStart && s[q] === "!") {
    q = skipTsBangBack(s, q - 1, minStart, false, false, allowJsx);
  }
  if (q < minStart) return false;
  const ch = s[q];
  if (ch === "]") return true;
  if (ch === ")") {
    if (closeParenCtrl && closeParenCtrl.has(q)) return !closeParenCtrl.get(q);
    if (isArr) {
      s = s.slice(minStart, q + 1).join("");
      q -= minStart;
      minStart = 0;
    }
    const BT = "`";
    const scanStart = minStart;
    let state = null;
    const cacheKey = s.length >= 2048 ? `${minStart}|${skipLineComments ? 1 : 0}|${allowJsx ? 1 : 0}` : "";
    if (cacheKey) {
      let byOpts = TS_BANG_PARENS_CACHE.get(s);
      if (byOpts && byOpts.has(cacheKey)) {
        state = byOpts.get(cacheKey);
        if (state.closeMap.has(q)) return !state.closeMap.get(q);
        if (q < state.fk) state = null;
      }
    }
    if (!state) {
      state = {
        fk: scanStart,
        openParens: [],
        qF: null,
        ctxStackF: [],
        lastSigF: "",
        lastPoppedCtrl: false,
        lastBangIsNonNull: false,
        closeMap: new Map(),
      };
      if (cacheKey) {
        let byOpts = TS_BANG_PARENS_CACHE.get(s);
        if (!byOpts) {
          if (TS_BANG_PARENS_CACHE.size >= 4) {
            TS_BANG_PARENS_CACHE.delete(TS_BANG_PARENS_CACHE.keys().next().value);
          }
          byOpts = new Map();
          TS_BANG_PARENS_CACHE.set(s, byOpts);
        }
        byOpts.set(cacheKey, state);
      }
    }
    const openParens = state.openParens;
    let matchedOpen = -1;
    let qF = state.qF;
    const ctxStackF = state.ctxStackF;
    let lastSigF = state.lastSigF;
    let lastPoppedCtrl = state.lastPoppedCtrl;
    let lastBangIsNonNull = state.lastBangIsNonNull;
    const isCtrlWord = (pos) => isCtrlParenAt(s, pos, scanStart, allowJsx, skipLineComments, true);
    const evalBangAt = (bangIdx) => {
      const qB = skipWsAndBlockCommentsBack(s, bangIdx - 1, scanStart, false, allowJsx);
      if (qB < scanStart) return false;
      const pc = s[qB];
      if (pc === ")") return !lastPoppedCtrl;
      if (pc === "]") return true;
      if (pc === "!") return lastSigF === "!" && lastBangIsNonNull;
      if (!/[A-Za-z0-9_$]/.test(pc)) return false;
      let ks = qB;
      while (ks > scanStart && /[A-Za-z0-9_$]/.test(s[ks - 1])) ks--;
      const w = s.slice(ks, qB + 1);
      const bKs = skipLineComments
        ? skipWsAndJsCommentsBack(s, ks - 1, scanStart, allowJsx)
        : skipWsAndBlockCommentsBack(s, ks - 1, scanStart, true, allowJsx);
      const isMem = bKs >= scanStart && (s[bKs] === "." || s[bKs] === "#");
      return isMem || !/^(?:return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.test(w);
    };
    const skipFwdRegex = (rxStart) => {
      const nextC = s[rxStart + 1] || "";
      if (s[rxStart] !== "/" || nextC === "/" || nextC === "*" || nextC === ">") return -1;
      if (rxStart > scanStart && s[rxStart - 1] === "<" && (!nextC || /[A-Za-z>\s]/.test(nextC))) return -1;
      const kwEndF = skipLineComments ? skipWsAndJsCommentsBack(s, rxStart - 1, scanStart, allowJsx) : skipWsAndBlockCommentsBack(s, rxStart - 1, scanStart, true, allowJsx);
      const winStartF = Math.max(scanStart, kwEndF - 23);
      const cleanBeforeF = kwEndF >= scanStart ? s.slice(winStartF, kwEndF + 1) : "";
      const isPost = (lastSigF === "+" || lastSigF === "-") && /(?:\+\+|--)$/.test(cleanBeforeF);
      if (isPost) return -1;
      const kwMatchF = /(?:^|[^\w$.])(return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.exec(cleanBeforeF);
      let hasDotF = false;
      if (kwMatchF) {
        const kwStartF = kwEndF - kwMatchF[1].length + 1;
        const df = skipLineComments ? skipWsAndJsCommentsBack(s, kwStartF - 1, scanStart, allowJsx) : skipWsAndBlockCommentsBack(s, kwStartF - 1, scanStart, true, allowJsx);
        hasDotF = df >= scanStart && (s[df] === "." || s[df] === "#");
      }
      const okS =
        lastSigF === "" ||
        lastSigF === "control)" ||
        lastSigF === "=>" ||
        (lastSigF === "!" && !lastBangIsNonNull) ||
        (lastSigF.length === 1 && /[=([,:;&|?{}~+\-*%^<>]/.test(lastSigF)) ||
        (Boolean(kwMatchF) && !hasDotF) ||
        /=>$/.test(cleanBeforeF);
      if (!okS) return -1;
      let rj = rxStart + 1;
      let inCls = false;
      let okClose = false;
      while (rj <= q && s[rj] !== "\n") {
        const rc = s[rj];
        if (rc === "\\" && rj + 1 <= q && s[rj + 1] !== "\n") {
          rj += 2;
          continue;
        }
        if (rc === "[") inCls = true;
        else if (rc === "]" && inCls) inCls = false;
        else if (!inCls && /^<\/(?:[A-Za-z][A-Za-z0-9_.:-]*\s*>|>)/.test(s.slice(rj, rj + 48))) return -1;
        else if (rc === "/" && !inCls) {
          if (s[rj + 1] === "*" || s[rj + 1] === "/") return -1;
          okClose = true;
          rj++;
          const seenFlags = new Set();
          while (rj <= q && /[A-Za-z0-9_$]/.test(s[rj])) {
            if (!/[dgimsuvy]/.test(s[rj]) || seenFlags.has(s[rj])) return -1;
            seenFlags.add(s[rj]);
            rj++;
          }
          if (rj <= q && (/["'`>]/.test(s[rj]) || s.startsWith("/>", rj))) return -1;
          break;
        }
        rj++;
      }
      return okClose ? rj : -1;
    };
    let fk = state.fk;
    while (fk <= q) {
      const fc = s[fk];
      const topF = ctxStackF.length > 0 ? ctxStackF[ctxStackF.length - 1] : null;
      if (qF) {
        const isJsxAttrQ = topF?.kind === "tag" && topF.gDepth === 0;
        if (!isJsxAttrQ && fc === "\\" && fk + 1 <= q) {
          fk += quotedEscLen(s, fk, q + 1);
          continue;
        }
        if (qF === BT && fc === "$" && fk + 1 <= q && s[fk + 1] === "{") {
          ctxStackF.push({ kind: "brace", isTpl: true });
          qF = null;
          lastSigF = "{";
          fk += 2;
          continue;
        }
        if (fc === qF || (qF !== BT && !isJsxAttrQ && fc === "\n")) {
          if (topF && topF.kind === "tag") topF.lastSigChar = qF;
          lastSigF = qF;
          qF = null;
        }
        fk++;
        continue;
      }
      if (topF && topF.kind === "tag") {
        if (fc === "/" && fk + 1 <= q && s[fk + 1] === "/") {
          const eol = s.indexOf("\n", fk + 2);
          fk = eol === -1 || eol > q ? q + 1 : eol + 1;
          continue;
        }
        if (fc === "/" && fk + 1 <= q && s[fk + 1] === "*") {
          const ce = s.indexOf("*/", fk + 2);
          fk = ce === -1 || ce + 2 > q ? q + 1 : ce + 2;
          continue;
        }
        if (fc === '"' || fc === "'" || (fc === BT && topF.gDepth > 0)) {
          qF = fc;
          topF.hasNonEmpty = true;
          topF.lastSigChar = fc;
          fk++;
          continue;
        }
        if (fc === BT && topF.gDepth === 0) {
          ctxStackF.pop();
          qF = BT;
          lastSigF = BT;
          fk++;
          continue;
        }
        if (fc === "{") {
          topF.hasNonEmpty = true;
          topF.lastSigChar = "{";
          ctxStackF.push({ kind: "brace", isTpl: false });
          lastSigF = "{";
          fk++;
          continue;
        }
        if (fc === "<") {
          topF.lastSigChar = "<";
          topF.gDepth++;
          fk++;
          continue;
        }
        if (topF.gDepth > 0 && fc === "=" && fk + 1 <= q && s[fk + 1] === ">") {
          topF.lastSigChar = ">";
          fk += 2;
          continue;
        }
        if (fc === ";" || (fc === "," && topF.gDepth === 0) || (fc === "=" && fk + 1 <= q && s[fk + 1] === ">")) {
          ctxStackF.pop();
          lastSigF = fc === "=" ? "=>" : fc;
          fk += fc === "=" ? 2 : 1;
          continue;
        }
        if (fc === ">") {
          if (topF.gDepth > 0) {
            topF.lastSigChar = ">";
            topF.gDepth--;
            fk++;
            continue;
          }
          const isSelf = topF.lastSigChar === "/";
          const isVoid = topF.isLower && VOID_HTML_TAGS.has(topF.name);
          const tagInner = s.slice(topF.start + 1, fk);
          const rawTagName = topF.rawTag || topF.name;
          const tagBody = tagInner.slice(rawTagName.length).trim();
          const hasComponentTypeArgs = tagBody.startsWith("<");
          const isDefaultGeneric = tagBody.startsWith("=");
          const isExtendsGeneric = /(?:^|\s)extends(?:\s+[^\s=/>]|\s*\{)/.test(tagBody);
          const isTsModifierDefaultBody = (() => {
            if (rawTagName !== "const" && rawTagName !== "in" && rawTagName !== "out") return false;
            const modRe = rawTagName === "in" ? /^(?:out\s+)?([A-Za-z_$][\w$]*)(.*)$/s : /^([A-Za-z_$][\w$]*)(.*)$/s;
            const m = modRe.exec(tagBody);
            if (!m) return false;
            const rest = m[2].trim();
            if (!rest || /^extends\b/.test(rest)) return true;
            if (!rest.startsWith("=")) return false;
            const rhs = rest.slice(1).trim();
            if (!rhs) return false;
            if (rhs[0] === '"' || rhs[0] === "'") {
              let rk = 1;
              while (rk < rhs.length && rhs[rk] !== "\n") {
                if (rhs[rk] === "\\" && rk + 1 < rhs.length) {
                  rk += quotedEscLen(rhs, rk, rhs.length);
                  continue;
                }
                if (rhs[rk] === rhs[0]) return rk === rhs.length - 1;
                rk++;
              }
              return false;
            }
            if (rhs[0] === "{") {
              return findBalancedDelimEndSimple(rhs, 0, "{", "}", true) === rhs.length - 1;
            }
            return /^[^"'`<>=/]+$/.test(rhs);
          })();
          const hasModifierCloseTag =
            isTsModifierDefaultBody &&
            new RegExp("</" + topF.name.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&") + "\\s*>", "i").test(s.slice(fk + 1));
          const isTsModifierGeneric = isTsModifierDefaultBody && !hasModifierCloseTag;
          let isGenericAfterParen = false;
          if (!topF.hasNonEmpty || isTsModifierGeneric || isDefaultGeneric || /^(?:const|in|out)$/.test(rawTagName)) {
            const afterGt = skipJsWsAndComments(s, fk + 1);
            if (afterGt < s.length && s[afterGt] === "(") {
              const rp = findBalancedDelimEndSimple(s, afterGt, "(", ")");
              if (rp !== -1) {
                const afterRp = skipJsWsAndComments(s, rp + 1);
                if (afterRp < s.length && (s.startsWith("=>", afterRp) || s[afterRp] === ":")) {
                  isGenericAfterParen = true;
                } else if (afterRp < s.length && s[afterRp] === "{") {
                  const safeName = topF.name.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
                  isGenericAfterParen = !new RegExp("</" + safeName + "\\s*>", "i").test(s.slice(rp + 1));
                }
              }
            }
          }
          const isGeneric = !hasComponentTypeArgs && (isDefaultGeneric || isExtendsGeneric || isTsModifierGeneric || isGenericAfterParen);
          ctxStackF.pop();
          const isRawLowerTag = topF.isLower && (topF.name === "script" || topF.name === "style");
          if (!isSelf && !isVoid && !isRawLowerTag && !isGeneric) {
            ctxStackF.push({ kind: "markup", tag: topF.name });
          }
          lastSigF = "jsx>";
          fk++;
          continue;
        }
        if (!/\s/.test(fc)) {
          topF.lastSigChar = fc;
          if (fc !== "/") topF.hasNonEmpty = true;
        }
        fk++;
        continue;
      }
      if (topF && topF.kind === "markup") {
        if (fc === "{") {
          ctxStackF.push({ kind: "brace", isTpl: false });
          lastSigF = "{";
          fk++;
          continue;
        }
        if (fc === "<") {
          if (s.startsWith("<!--", fk)) {
            const ce = htmlCommentCloseAt(s, fk);
            fk = ce === -1 || ce + 3 > q ? q + 1 : ce + 3;
            continue;
          }
          if (fk + 1 <= q && s[fk + 1] === "/") {
            const cm = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(fk, Math.min(q + 1, fk + 80)));
            if (cm) {
              const ct = (cm[1] || "").toLowerCase();
              if (!ct) {
                ctxStackF.pop();
              } else {
                for (let mk = ctxStackF.length - 1; mk >= 0; mk--) {
                  if (ctxStackF[mk].kind !== "markup") break;
                  if (ctxStackF[mk].tag === ct) {
                    ctxStackF.length = mk;
                    break;
                  }
                }
              }
              fk += cm[0].length;
              lastSigF = "jsx>";
              continue;
            }
          }
          if (fk + 1 <= q && s[fk + 1] === ">") {
            ctxStackF.push({ kind: "markup", tag: "" });
            fk += 2;
            lastSigF = "jsx>";
            continue;
          }
          const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/><])/.exec(s.slice(fk, Math.min(q + 1, fk + 64)));
          if (tm && (s[fk + tm[0].length] !== "<" || /^[A-Z]/.test(tm[1]) || tm[1].includes("."))) {
            ctxStackF.push({
              kind: "tag",
              name: tm[1].toLowerCase(),
              rawTag: tm[1],
              start: fk,
              isLower: /^[a-z]/.test(tm[1]),
              hasNonEmpty: false,
              gDepth: 0,
              lastSigChar: "",
            });
            fk += tm[0].length;
            continue;
          }
        }
        fk++;
        continue;
      }
      if (fc === "/" && fk + 1 <= q && s[fk + 1] === "/") {
        const eol = s.indexOf("\n", fk + 2);
        fk = eol === -1 || eol > q ? q + 1 : eol + 1;
        continue;
      }
      if (fc === "/" && fk + 1 <= q && s[fk + 1] === "*") {
        const ce = s.indexOf("*/", fk + 2);
        fk = ce === -1 || ce + 2 > q ? q + 1 : ce + 2;
        continue;
      }
      const rxEnd = skipFwdRegex(fk);
      if (rxEnd !== -1 && rxEnd <= q + 1) {
        lastSigF = "/";
        fk = rxEnd;
        continue;
      }
      if (fc === '"' || fc === "'" || fc === BT) {
        qF = fc;
        fk++;
        continue;
      }
      if (allowJsx && fc === "<" && isJsxStartAllowedAt(s, fk, lastSigF, scanStart)) {
        if (fk + 1 <= q && s[fk + 1] === ">") {
          ctxStackF.push({ kind: "markup", tag: "" });
          fk += 2;
          lastSigF = "jsx>";
          continue;
        }
        const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/><])/.exec(s.slice(fk, Math.min(q + 1, fk + 64)));
        if (tm && (s[fk + tm[0].length] !== "<" || /^[A-Z]/.test(tm[1]) || tm[1].includes("."))) {
          ctxStackF.push({
            kind: "tag",
            name: tm[1].toLowerCase(),
            rawTag: tm[1],
            start: fk,
            isLower: /^[a-z]/.test(tm[1]),
            hasNonEmpty: false,
            gDepth: 0,
            lastSigChar: "",
          });
          fk += tm[0].length;
          continue;
        }
      }
      if (fc === "{") {
        ctxStackF.push({ kind: "brace", isTpl: false });
        lastSigF = "{";
        fk++;
        continue;
      }
      if (fc === "}") {
        if (topF && topF.kind === "brace") {
          const pF = ctxStackF.pop();
          if (pF.isTpl) {
            qF = BT;
            lastSigF = "}";
            fk++;
            continue;
          }
        }
        const outerTagTop = ctxStackF.length > 0 ? ctxStackF[ctxStackF.length - 1] : null;
        if (outerTagTop && outerTagTop.kind === "tag") outerTagTop.lastSigChar = "}";
        lastSigF = "}";
        fk++;
        continue;
      }
      if (fc === "(") {
        openParens.push({ pos: fk, isCtrl: isCtrlWord(fk) });
        lastSigF = "(";
        fk++;
        continue;
      }
      if (fc === ")") {
        const popped = openParens.length > 0 ? openParens.pop() : null;
        lastPoppedCtrl = Boolean(popped && popped.isCtrl);
        const isCtrlClose = Boolean(popped && isCtrlWord(popped.pos));
        state.closeMap.set(fk, isCtrlClose);
        if (fk === q) {
          matchedOpen = popped ? popped.pos : -1;
          state.fk = fk + 1;
          state.qF = qF;
          state.lastSigF = lastPoppedCtrl ? "control)" : ")";
          state.lastPoppedCtrl = lastPoppedCtrl;
          state.lastBangIsNonNull = lastBangIsNonNull;
          break;
        }
        lastSigF = lastPoppedCtrl ? "control)" : ")";
        fk++;
        continue;
      }
      if (fc === "!") {
        lastBangIsNonNull = evalBangAt(fk);
        lastSigF = "!";
        fk++;
        continue;
      }
      if (!/\s/.test(fc)) {
        lastSigF = fc === ">" && fk > scanStart && s[fk - 1] === "=" ? "=>" : fc;
      }
      fk++;
    }
    state.fk = fk;
    state.qF = qF;
    state.lastSigF = lastSigF;
    state.lastPoppedCtrl = lastPoppedCtrl;
    state.lastBangIsNonNull = lastBangIsNonNull;
    if (state.closeMap.has(q)) return !state.closeMap.get(q);
    return !(matchedOpen !== -1 && isCtrlWord(matchedOpen));
  }
  if (!/[\w$]/.test(ch)) return false;
  let wStart = q;
  while (wStart > minStart && /[\w$]/.test(s[wStart - 1])) wStart--;
  const dotPos = skipTsBangBack(s, wStart - 1, minStart, skipLineComments, true, allowJsx);
  if (dotPos >= minStart && (s[dotPos] === "." || s[dotPos] === "#")) return true;
  const word = isArr ? s.slice(wStart, q + 1).join("") : s.slice(wStart, q + 1);
  return !/^(?:return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.test(word);
}

function isJsxTagCloseGt(src, gtIdx, minStart = 0) {
  if (!src || gtIdx < minStart || src[gtIdx] !== ">") return false;
  if (gtIdx > minStart && src[gtIdx - 1] === "<") return true;
  if (gtIdx > minStart && src[gtIdx - 1] === "/") {
    return !(gtIdx - 1 > minStart && src[gtIdx - 2] === "*");
  }
  const win = src.slice(Math.max(minStart, gtIdx - 127), gtIdx + 1);
  return /(?:<\/(?:[A-Za-z][A-Za-z0-9_.:-]*\s*)?|(?:^|[^A-Za-z0-9_$])<(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)(?:\s+[^>{}(\n;&|?,]*)?)>$/.test(
    win
  );
}

const JS_REGEX_FAIL_CACHE = new Map();

function getJsRegexLineFailContext(s, idx, allowJsx) {
  if (typeof s !== "string" || s.length < 128) {
    const nl = typeof s === "string" ? s.indexOf("\n", idx + 1) : -1;
    const lineEnd = nl === -1 ? (s ? s.length : 0) : nl;
    return { lineStart: 0, lineEnd, failState: null, ensureFailState: null };
  }
  let entry = JS_REGEX_FAIL_CACHE.get(s);
  if (!entry) {
    const nlOffsets = [];
    for (let p = s.indexOf("\n"); p !== -1; p = s.indexOf("\n", p + 1)) nlOffsets.push(p);
    entry = { nlOffsets, lastStart: -1, lastEnd: -1, lastAllow: -1, lastState: null, lineStates: new Map() };
  }
  pushLru(JS_REGEX_FAIL_CACHE, s, entry, 8);
  let lineStart;
  let lineEnd;
  if (idx >= entry.lastStart && idx < entry.lastEnd) {
    lineStart = entry.lastStart;
    lineEnd = entry.lastEnd;
  } else {
    const nl = entry.nlOffsets;
    if (nl.length === 0) {
      lineStart = 0;
      lineEnd = s.length;
    } else {
      let lo = 0;
      let hi = nl.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (nl[mid] < idx) lo = mid + 1;
        else hi = mid;
      }
      lineStart = lo > 0 ? nl[lo - 1] + 1 : 0;
      lineEnd = lo < nl.length ? nl[lo] : s.length;
    }
  }
  const allowBit = allowJsx ? 1 : 0;
  const stateKey = lineStart * 2 + allowBit;
  let failState;
  if (entry.lastStart === lineStart && entry.lastAllow === allowBit) {
    failState = entry.lastState;
  } else {
    failState = entry.lineStates.get(stateKey) || null;
    entry.lastStart = lineStart;
    entry.lastEnd = lineEnd;
    entry.lastAllow = allowBit;
    entry.lastState = failState;
  }
  const ensureFailState = () => {
    if (failState) return failState;
    failState = { lineStart, lineEnd, failArr: null };
    entry.lineStates.set(stateKey, failState);
    if (entry.lastStart === lineStart && entry.lastAllow === allowBit) entry.lastState = failState;
    return failState;
  };
  return { lineStart, lineEnd, failState, ensureFailState };
}

function scanJsRegexBodyMemoized(s, idx, allowJsx = true, trackHtmlComments = false) {
  const ctx = getJsRegexLineFailContext(s, idx, allowJsx);
  const { lineStart, lineEnd, failState, ensureFailState } = ctx;
  const failArr = failState?.failArr || null;
  let j = idx + 1;
  let inClass = false;
  let sawHtmlCommentStart = false;
  let sawHtmlCommentEnd = false;
  while (j < lineEnd) {
    if (failArr && (failArr[j - lineStart] & (inClass ? 2 : 1))) break;
    const rc = s[j];
    if (rc === "\\" && j + 1 < lineEnd) {
      j += 2;
      continue;
    }
    if (rc === "[") inClass = true;
    else if (rc === "]" && inClass) inClass = false;
    else if (!inClass && /^<\/(?:[A-Za-z][A-Za-z0-9_.:-]*\s*>|>)/.test(s.slice(j, j + 48))) {
      break;
    } else if (trackHtmlComments && !inClass && s.startsWith("<!--", j)) {
      sawHtmlCommentStart = true;
    } else if (trackHtmlComments && !inClass && sawHtmlCommentStart && s.startsWith("-->", j)) {
      sawHtmlCommentEnd = true;
    } else if (rc === "/" && !inClass) {
      if (s[j + 1] === "*" || s[j + 1] === "/") break;
      const closeSlash = j;
      j++;
      const seenFlags = new Set();
      let badFlags = false;
      while (j < lineEnd && /[A-Za-z0-9_$]/.test(s[j])) {
        if (!/[dgimsuvy]/.test(s[j]) || seenFlags.has(s[j])) {
          badFlags = true;
          break;
        }
        seenFlags.add(s[j]);
        j++;
      }
      if (badFlags || (j < s.length && (/["'`>]/.test(s[j]) || s.startsWith("/>", j)))) break;
      return { end: j, closeSlash, lineEnd, sawHtmlCommentStart, sawHtmlCommentEnd };
    }
    j++;
  }
  if (ensureFailState) {
    const fs = ensureFailState();
    if (!fs.failArr) fs.failArr = new Uint8Array(Math.max(0, lineEnd - lineStart));
    const arr = fs.failArr;
    let k = idx + 1;
    let fInClass = false;
    while (k < lineEnd) {
      const bit = fInClass ? 2 : 1;
      if (arr[k - lineStart] & bit) break;
      arr[k - lineStart] |= bit;
      const rc = s[k];
      if (rc === "\\" && k + 1 < lineEnd) {
        k += 2;
        continue;
      }
      if (rc === "[") fInClass = true;
      else if (rc === "]" && fInClass) fInClass = false;
      else if (!fInClass && (rc === "/" || (rc === "<" && /^<\/(?:[A-Za-z][A-Za-z0-9_.:-]*\s*>|>)/.test(s.slice(k, k + 48))))) {
        break;
      }
      k++;
    }
  }
  return null;
}

export function skipJsRegexInExpr(s, idx, lastSig, minStart = 0, skipLineComments = true, allowJsx = true, bangOpt = null) {
  if (!s || idx < minStart || idx >= s.length || s[idx] !== "/") return -1;
  const next = idx + 1 < s.length ? s[idx + 1] : "";
  if (next === "/" || next === "*" || next === ">") return -1;
  if (idx > minStart && s[idx - 1] === "<" && (!next || /[A-Za-z>\s]/.test(next))) return -1;
  const skipBack = (pos) =>
    skipLineComments ? skipWsAndJsCommentsBack(s, pos, minStart, allowJsx) : skipWsAndBlockCommentsBack(s, pos, minStart, true, allowJsx);
  const kwEnd = skipBack(idx - 1);
  const winStart = Math.max(minStart, kwEnd - 23);
  const cleanBefore = kwEnd >= minStart ? s.slice(winStart, kwEnd + 1) : "";
  const isPostfixIncDec = (lastSig === "+" || lastSig === "-") && /(?:\+\+|--)$/.test(cleanBefore);
  if (isPostfixIncDec) return -1;
  let isTsBang = false;
  if (lastSig === "!") {
    if (bangOpt && typeof bangOpt.tsBangOverride === "boolean") {
      isTsBang = bangOpt.tsBangOverride;
    } else {
      isTsBang = isTsNonNullBang(s, idx, minStart, skipLineComments, allowJsx, bangOpt?.closeParenCtrl || null);
    }
  }
  const isJsxGt = allowJsx && lastSig === ">" && kwEnd >= minStart && isJsxTagCloseGt(s, kwEnd, minStart);
  const kwMatch = /(?:^|[^\w$.])(return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.exec(cleanBefore);
  let hasDotBeforeKw = false;
  if (kwMatch) {
    const kwAbsStart = kwEnd - kwMatch[1].length + 1;
    const d = skipBack(kwAbsStart - 1);
    hasDotBeforeKw = d >= minStart && (s[d] === "." || s[d] === "#");
  }
  const allowedStart =
    lastSig === "" ||
    lastSig === "control)" ||
    lastSig === "=>" ||
    (!isTsBang && !isJsxGt && lastSig.length === 1 && /[=([,:;!&|?{}~+\-*%^<>]/.test(lastSig)) ||
    (Boolean(kwMatch) && !hasDotBeforeKw) ||
    /=>$/.test(cleanBefore);
  if (!allowedStart) return -1;
  return scanJsRegexBodyMemoized(s, idx, allowJsx, false)?.end ?? -1;
}

function resolveMarkupSfcFlags(options = {}) {
  const fp = String(options?.filePath || "");
  const isAstroPath = /\.astro$/i.test(fp);
  const isSveltePath = /\.svelte$/i.test(fp);
  const isVuePath = /\.vue$/i.test(fp);
  const isHtmlPath = /\.html?$/i.test(fp);
  const inferredMarkupSfc = isAstroPath || isSveltePath || isVuePath || isHtmlPath;
  const isMarkupSfc =
    options?.isMarkupSfc !== undefined ? Boolean(options.isMarkupSfc) : inferredMarkupSfc;
  const braceExprs =
    options?.braceExprs !== undefined
      ? Boolean(options.braceExprs)
      : isMarkupSfc
      ? isAstroPath || isSveltePath
      : true;
  const mustacheExprs =
    options?.mustacheExprs !== undefined ? Boolean(options.mustacheExprs) : isVuePath;
  const allowJsx =
    options?.allowJsx !== undefined ? Boolean(options.allowJsx) : !isMarkupSfc && !isNonJsxPath(fp);
  return { fp, isAstroPath, isSveltePath, isVuePath, isHtmlPath, isMarkupSfc, braceExprs, mustacheExprs, allowJsx };
}

export function findSvgBlockRanges(src, options = {}) {
  const s = String(src || "");
  if (!/<svg(?=[\s/>])/i.test(s)) return [];
  const BT = "`";
  const ranges = [];
  const sfcFlags = resolveMarkupSfcFlags(options);
  const allowBraceExprs = sfcFlags.braceExprs;
  const allowMustacheExprs = sfcFlags.mustacheExprs;
  const allowSvgJsx = !sfcFlags.isMarkupSfc || allowBraceExprs;
  const findBraceEnd = (openIdx) => findBalancedDelimEndSimple(s, openIdx, "{", "}", allowSvgJsx);
  const scanOpenSvgEnd = (openStart) => {
    let i = openStart + 4;
    let q = null;
    let brace = 0;
    let lastSig = "";
    const parenStack = [];
    while (i < s.length) {
      const ch = s[i];
      if (q) {
        if (ch === "\\" && i + 1 < s.length) i += quotedEscLen(s, i, s.length);
        else {
          if (allowBraceExprs && q === BT && ch === "$" && s[i + 1] === "{") {
            const bEnd = findBraceEnd(i + 1);
            if (bEnd !== -1) { i = bEnd + 1; lastSig = "}"; continue; }
          }
          if (ch === q) {
            q = null;
            lastSig = ch;
          }
          i++;
        }
        continue;
      }
      if (brace > 0) {
        const reEnd = skipJsRegexInExpr(s, i, lastSig, openStart + 4, true, allowSvgJsx);
        if (reEnd !== -1) {
          i = reEnd;
          lastSig = "/";
          continue;
        }
      }
      if (ch === '"' || ch === "'" || ch === BT) q = ch;
      else if (ch === "(") {
        parenStack.push(isCtrlParenAt(s, i, openStart + 4, allowSvgJsx));
        lastSig = "(";
      } else if (ch === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      } else if (allowBraceExprs && ch === "{") {
        brace++;
        lastSig = "{";
      } else if (allowBraceExprs && ch === "}") {
        brace = Math.max(0, brace - 1);
        lastSig = "}";
      } else if (ch === ">" && brace === 0) {
        let p = i - 1;
        while (p >= openStart && /\s/.test(s[p])) p--;
        // A "/" that ends an unquoted attribute value (`<svg data-x=/a/>`) does not close the tag.
        return { end: i + 1, selfClosing: s[p] === "/" && openTagSelfCloses(s.slice(openStart, i + 1), { svelte: sfcFlags.isSveltePath }) };
      } else if (!/\s/.test(ch)) {
        lastSig = ch;
      }
      i++;
    }
    return null;
  };
  const ctx = options.markupCtx || scanMarkupContexts(s, options);
  const jsStrMerged = mergeSortedSpans(ctx.jsStringSpans);
  const inJsStr = (idx) => hasSortedSpanAt(jsStrMerged, idx);
  const realOpenTagsByStart = new Map(ctx.openTags.map((t) => [t.start, t]));
  const svgRawHtmlCaseSens = Boolean(allowBraceExprs || allowMustacheExprs || allowSvgJsx);
  const svgOpenTags = ctx.openTags.filter((t) => isRawHtmlTag(t, "svg", svgRawHtmlCaseSens)).sort((a, b) => a.start - b.start);
  const svgCloseRe = svgRawHtmlCaseSens ? /^<\/svg(?=[\s/>])/ : /^<\/svg(?=[\s/>])/i;
  const svgOpenRe = svgRawHtmlCaseSens ? /^<svg(?=[\s/>])/ : /^<svg(?=[\s/>])/i;
  let cursor = 0;
  // Start of an <svg> inside a scan that reached the end of the file unclosed -> its own end, or -1. The scan of that tag
  // would read the same text again, so a file of unclosed tags is read once.
  const innerEnds = new Map();
  for (const tag of svgOpenTags) {
    if (tag.start < cursor) continue;
    if (innerEnds.has(tag.start)) {
      const end = innerEnds.get(tag.start);
      if (end !== -1) ranges.push({ start: tag.start, end });
      cursor = end === -1 ? tag.end : end;
      continue;
    }
    if (tag.selfClosing) {
      ranges.push({ start: tag.start, end: tag.end });
      cursor = tag.end;
      continue;
    }
    let depth = 1;
    const open = [tag.start];
    let scan = tag.end;
    let matchedEnd = -1;
    while (scan < s.length && depth > 0) {
      if (inJsStr(scan)) {
        scan++;
        continue;
      }
      if (allowMustacheExprs && s[scan] === "{" && s[scan + 1] === "{") {
        const mEnd = findBalancedDelimEndSimple(s, scan, "{", "}", false, true);
        if (mEnd !== -1) {
          scan = mEnd + 1;
          continue;
        }
      }
      if (allowBraceExprs && s[scan] === "{") {
        const bEnd = findBalancedDelimEndSimple(s, scan, "{", "}", allowSvgJsx, true);
        if (bEnd !== -1) {
          scan = bEnd + 1;
          continue;
        }
      }
      if (s[scan] === "<") {
        if (s.startsWith("<!--", scan)) {
          const ce = htmlCommentCloseAt(s, scan);
          scan = ce === -1 ? s.length : ce + 3;
          continue;
        }
        if (svgCloseRe.test(s.slice(scan, scan + 6))) {
          const gt = s.indexOf(">", scan + 5);
          if (gt === -1) break;
          depth--;
          scan = gt + 1;
          innerEnds.set(open.pop(), scan);
          if (depth === 0) {
            matchedEnd = scan;
            break;
          }
          continue;
        }
        const knownTag = realOpenTagsByStart.get(scan);
        if (knownTag) {
          if (isRawHtmlTag(knownTag, "svg", svgRawHtmlCaseSens) && !knownTag.selfClosing) {
            depth++;
            open.push(scan);
          } else if (!knownTag.selfClosing && isRawHtmlTag(knownTag, "style", svgRawHtmlCaseSens)) {
            const isScssTag = RAW_TAG_SCSS_RE.test(rawTagLang(s.slice(knownTag.start, knownTag.end)));
            const ci = findStyleCloseRaw(s, knownTag.end, isScssTag);
            scan = ci ? ci.closeEnd : knownTag.end;
            continue;
          } else if (!knownTag.selfClosing && isRawHtmlTag(knownTag, "script", svgRawHtmlCaseSens)) {
            const allowScriptJsx = RAW_TAG_JSX_RE.test(rawTagLang(s.slice(knownTag.start, knownTag.end)));
            const ci = findScriptCloseRaw(s, knownTag.end, allowScriptJsx);
            scan = ci ? ci.closeEnd : knownTag.end;
            continue;
          } else if (sfcFlags.isMarkupSfc && !knownTag.selfClosing && isRcdataHtmlTag(knownTag, svgRawHtmlCaseSens)) {
            const ci = findRcdataCloseRaw(s, knownTag.end, knownTag.tag);
            scan = ci ? ci.closeEnd : s.length;
            continue;
          }
          scan = knownTag.end;
          continue;
        }
        if (svgOpenRe.test(s.slice(scan, scan + 5))) {
          const innerOpen = scanOpenSvgEnd(scan);
          if (!innerOpen) {
            scan += 4;
            continue;
          }
          if (!innerOpen.selfClosing) {
            depth++;
            open.push(scan);
          }
          scan = innerOpen.end;
          continue;
        }
        const innerTag = parseMarkupOpenTagCore(s, scan, allowBraceExprs, !allowBraceExprs);
        if (innerTag) {
          if (!innerTag.selfClosing && isRawHtmlTag(innerTag, "style", svgRawHtmlCaseSens)) {
            const isScssTag = RAW_TAG_SCSS_RE.test(rawTagLang(s.slice(innerTag.start, innerTag.end)));
            const ci = findStyleCloseRaw(s, innerTag.end, isScssTag);
            scan = ci ? ci.closeEnd : innerTag.end;
            continue;
          }
          if (!innerTag.selfClosing && isRawHtmlTag(innerTag, "script", svgRawHtmlCaseSens)) {
            const allowScriptJsx = RAW_TAG_JSX_RE.test(rawTagLang(s.slice(innerTag.start, innerTag.end)));
            const ci = findScriptCloseRaw(s, innerTag.end, allowScriptJsx);
            scan = ci ? ci.closeEnd : innerTag.end;
            continue;
          }
          if (sfcFlags.isMarkupSfc && !innerTag.selfClosing && isRcdataHtmlTag(innerTag, svgRawHtmlCaseSens)) {
            const ci = findRcdataCloseRaw(s, innerTag.end, innerTag.tag);
            scan = ci ? ci.closeEnd : s.length;
            continue;
          }
          scan = innerTag.end;
          continue;
        }
      }
      scan++;
    }
    if (matchedEnd !== -1) {
      ranges.push({ start: tag.start, end: matchedEnd });
      cursor = matchedEnd;
    } else {
      for (const start of open) innerEnds.set(start, -1);
      cursor = tag.end;
    }
  }
  return ranges;
}

export function maskRangePreservingLines(chars, start, end) {
  for (let i = start; i < end && i < chars.length; i++) {
    if (chars[i] !== "\n") chars[i] = " ";
  }
}

export const splitTopLevelCommas = sharedSplitTopLevelCommas;
export const isTokenDefinitionHeader = sharedIsTokenDefinitionHeader;
const isNestedTokenModifierHeader = sharedIsNestedTokenModifierHeader;

// ponytail: replays a 2048-character window for every `="` the open-markup cursor does not claim, i.e. on every
// attribute when markup is scanned as plain CSS text (hasCssSemanticTokensText in dsaf-hook.mjs, reached only when the
// file names a theme selector; .html files now pass only their `<style>` blocks, so this is left for Vue/Svelte/Astro/JSX
// sources). It was 60 % of a 10 s scan of a 50k-line themed HTML. The result
// depends on where the window starts, so it cannot be made incremental without changing answers; the fix is one
// forward tokenizer that this and createOpenMarkupCursor both query.
function isHtmlAttrAssign(chars, quoteIdx) {
  const near = chars.slice(Math.max(0, quoteIdx - 64), quoteIdx).join("");
  if (!/[A-Za-z0-9_:\]\)-]\s*=\s*$/.test(near)) return false;
  const tail = chars.slice(Math.max(0, quoteIdx - 2048), quoteIdx).join("");
  const braceStack = [];
  const markupStack = [];
  let q = null;
  let qIsJs = false;
  let lastLt = -1;
  let lastGt = -1;
  let curTagName = "";
  let curTagIsLower = false;
  let curTagHasContent = false;
  let genericDepth = 0;
  let dirBrack = 0;
  let tagParen = 0;
  let lastSig = "";
  const parenStack = [];
  const curMarkupBase = () => (braceStack.length > 0 ? braceStack[braceStack.length - 1].markupBase : 0);
  const inMarkupProse = () => !(lastLt > lastGt) && markupStack.length > curMarkupBase();
  const pushBraceFrame = (kind) => {
    braceStack.push({
      kind,
      markupBase: markupStack.length,
      savedLt: lastLt,
      savedGt: lastGt,
      savedTag: curTagName,
      savedLower: curTagIsLower,
      savedHas: curTagHasContent,
      savedGen: genericDepth,
      savedDir: dirBrack,
      savedParen: tagParen,
    });
    lastLt = -1;
    lastGt = -1;
    curTagName = "";
    curTagIsLower = false;
    curTagHasContent = false;
    genericDepth = 0;
    dirBrack = 0;
    tagParen = 0;
  };
  for (let k = 0; k < tail.length; k++) {
    const c = tail[k];
    if (q) {
      if ((braceStack.length > 0 || dirBrack > 0 || qIsJs) && c === "\\" && k + 1 < tail.length) {
        k += quotedEscLen(tail, k, tail.length) - 1;
        continue;
      }
      if (q === "`" && c === "$" && k + 1 < tail.length && tail[k + 1] === "{") {
        pushBraceFrame("tpl");
        q = null;
        qIsJs = false;
        lastSig = "{";
        k++;
        continue;
      }
      if (c === q || (qIsJs && q !== "`" && c === "\n")) {
        q = null;
        qIsJs = false;
        lastSig = c;
      }
      continue;
    }
    if (braceStack.length === 0 && c === "\n" && dirBrack > 0) {
      dirBrack = 0;
    }
    if (inMarkupProse()) {
      if (c === "{") {
        pushBraceFrame("child");
        lastSig = "{";
      } else if (c === "<") {
        if (tail.startsWith("<!--", k)) {
          const ce = htmlCommentCloseAt(tail, k);
          k = ce === -1 ? tail.length : ce + 2;
          lastSig = ">";
        } else if (tail[k + 1] === "/") {
          const cm = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(tail.slice(k, Math.min(tail.length, k + 80)));
          if (cm) {
            const ct = (cm[1] || "").toLowerCase();
            const minBase = curMarkupBase();
            if (!ct) {
              if (markupStack.length > minBase) markupStack.pop();
            } else {
              for (let mk = markupStack.length - 1; mk >= minBase; mk--) {
                if (markupStack[mk] === ct) {
                  markupStack.length = mk;
                  break;
                }
              }
            }
            k += cm[0].length - 1;
            lastSig = ">";
          }
        } else if (tail[k + 1] === ">") {
          markupStack.push("");
          k++;
          lastSig = ">";
        } else if (/[A-Za-z]/.test(tail[k + 1] || "")) {
          const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/>])/.exec(tail.slice(k, Math.min(tail.length, k + 64)));
          if (tm) {
            lastLt = k;
            curTagName = tm[1].toLowerCase();
            curTagIsLower = /^[a-z]/.test(tm[1]);
            curTagHasContent = false;
            genericDepth = 0;
            dirBrack = 0;
            tagParen = 0;
            lastSig = "<";
          }
        }
      }
      continue;
    }
    if (lastLt > lastGt && k > lastLt + curTagName.length + 1 && !/[\s/>]/.test(c)) {
      curTagHasContent = true;
    }
    if (braceStack.length > 0 || !(lastLt > lastGt)) {
      if (c === "/" && tail[k + 1] === "*") {
        const ce = tail.indexOf("*/", k + 2);
        k = ce === -1 ? tail.length : ce + 1;
        continue;
      }
      if (c === "/" && tail[k + 1] === "/") {
        const nl = tail.indexOf("\n", k + 2);
        k = nl === -1 ? tail.length : nl;
        lastSig = "";
        continue;
      }
      const reEnd = skipJsRegexInExpr(tail, k, lastSig, 0);
      if (reEnd !== -1 && reEnd <= tail.length) {
        lastSig = "/";
        k = reEnd - 1;
        continue;
      }
    }
    if (c === '"' || c === "'" || c === "`") {
      if (braceStack.length > 0) {
        q = c;
        qIsJs = true;
      } else if (lastLt > lastGt && (c === '"' || c === "'")) {
        q = c;
        qIsJs = false;
      } else {
        const isContract = isProseContractionQuote(tail, k, 0);
        const canStartJsStr =
          !isContract &&
          (lastSig === "" ||
            lastSig === "control)" ||
            /[=([,:;?+&|!~{}]/.test(lastSig) ||
            /(?:^|[^\w$.])(?:return|case|default|throw|in|of|instanceof|typeof|void|delete|else|do|await|yield|as|from|import|export|extends|is|infer|satisfies|keyof|new|get|set|static|async|readonly|accessor|override|abstract|declare|public|private|protected)\s*$|=>\s*$/.test(
              tail.slice(Math.max(0, k - 24), k)
            ));
        if (canStartJsStr) {
          q = c;
          qIsJs = true;
        }
      }
      lastSig = c;
    } else if (c === "{") {
      if (braceStack.length > 0 || lastLt > lastGt || markupStack.length > 0) {
        pushBraceFrame(lastLt > lastGt ? "attr" : markupStack.length > curMarkupBase() ? "child" : "js");
      }
      lastSig = "{";
    } else if (c === "}") {
      if (braceStack.length > 0) {
        const bf = braceStack.pop();
        markupStack.length = bf.markupBase;
        lastLt = bf.savedLt;
        lastGt = bf.savedGt;
        curTagName = bf.savedTag;
        curTagIsLower = bf.savedLower;
        curTagHasContent = bf.savedHas;
        genericDepth = bf.savedGen;
        dirBrack = bf.savedDir;
        tagParen = bf.savedParen;
        if (bf.kind === "tpl") {
          q = "`";
          qIsJs = true;
        }
      }
      lastSig = "}";
    } else if (c === "(" && (braceStack.length > 0 || !(lastLt > lastGt))) {
      parenStack.push(isCtrlParenAt(tail, k, 0, true));
      lastSig = "(";
    } else if (c === ")" && (braceStack.length > 0 || !(lastLt > lastGt))) {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
    } else if (dirBrack === 0 && lastLt > lastGt && c === "(") {
      tagParen++;
      lastSig = "(";
    } else if (dirBrack === 0 && lastLt > lastGt && c === ")") {
      if (tagParen > 0) {
        tagParen--;
      } else {
        lastLt = -1;
        curTagName = "";
        curTagIsLower = false;
        curTagHasContent = false;
        genericDepth = 0;
        dirBrack = 0;
        tagParen = 0;
      }
      lastSig = ")";
    } else if (
      c === "[" &&
      lastLt > lastGt &&
      genericDepth === 0 &&
      canOpenTagDirectiveBracket(true, dirBrack, tail.slice(lastLt + 1, k))
    ) {
      dirBrack++;
      lastSig = "[";
    } else if (c === "]" && dirBrack > 0) {
      dirBrack--;
      lastSig = "]";
    } else if (c === "<") {
      if (dirBrack > 0) {
        lastSig = "<";
      } else if (!(lastLt > lastGt) && tail[k + 1] === ">" && isJsxStartAllowedAt(tail, k, lastSig, 0)) {
        markupStack.push("");
        k++;
        lastSig = ">";
      } else if (!(lastLt > lastGt) && tail[k + 1] === "/") {
        const cm = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(tail.slice(k, Math.min(tail.length, k + 80)));
        if (cm) {
          k += cm[0].length - 1;
          lastSig = ">";
        } else {
          lastSig = "<";
        }
      } else {
        const immediatePrevCh = k > 0 ? tail[k - 1] : "";
        let pIdx = k - 1;
        while (pIdx >= 0 && (tail[pIdx] === " " || tail[pIdx] === "\t")) pIdx--;
        const prevCh = pIdx >= 0 ? tail[pIdx] : "";
        const isJsKw =
          /[A-Za-z]/.test(prevCh) &&
          /(?:^|[^\w$.])(?:return|case|throw|else|default|yield|await|void)$/.test(tail.slice(Math.max(0, pIdx - 15), pIdx + 1));
        const blockedByOperand = !isJsKw && /[A-Za-z0-9_$\]\])]/.test(prevCh);
        if (
          lastLt > lastGt &&
          (genericDepth > 0 || (/[A-Za-z0-9_$.]/.test(immediatePrevCh) && !/\s/.test(tail.slice(lastLt + 1, k))))
        ) {
          genericDepth++;
        } else if (!blockedByOperand && /[A-Za-z]/.test(tail[k + 1] || "")) {
          const tm = /^<([A-Za-z][A-Za-z0-9_.:-]*)/.exec(tail.slice(k, Math.min(tail.length, k + 64)));
          lastLt = k;
          curTagName = tm ? tm[1].toLowerCase() : "";
          curTagIsLower = /^[a-z]/.test(tail[k + 1] || "");
          curTagHasContent = false;
          genericDepth = 0;
          dirBrack = 0;
          tagParen = 0;
        }
        lastSig = "<";
      }
    } else if (c === ">" && !(k > 0 && tail[k - 1] === "=")) {
      if (dirBrack === 0) {
        if (genericDepth > 0) genericDepth--;
        else {
          if (lastLt > lastGt && curTagName) {
            let pEnd = k - 1;
            while (pEnd > lastLt && /\s/.test(tail[pEnd])) pEnd--;
            const isSelf = pEnd > lastLt && tail[pEnd] === "/";
            const isVoid = curTagIsLower && VOID_HTML_TAGS.has(curTagName);
            const tagInner = tail.slice(lastLt + 1, k);
            const isGeneric =
              /(?:^|\s)extends(?:\s|$)/.test(tagInner) ||
              (!curTagHasContent && /^\s*\([^)]*\)\s*(?:=>|:)/.test(tail.slice(k + 1, Math.min(tail.length, k + 256))));
            const isRawLowerTag = curTagIsLower && (curTagName === "script" || curTagName === "style");
            if (!isSelf && !isVoid && !isRawLowerTag && !isGeneric) {
              markupStack.push(curTagName);
            }
          }
          lastGt = k;
          curTagName = "";
          curTagIsLower = false;
          curTagHasContent = false;
        }
      }
      lastSig = ">";
    } else if (
      dirBrack === 0 &&
      genericDepth === 0 &&
      lastLt > lastGt &&
      (c === ";" ||
        (c === "=" && tail[k + 1] === ">") ||
        c === "," ||
        (c === "&" && tail[k + 1] === "&") ||
        (c === "|" && tail[k + 1] === "|") ||
        (c === "=" && tail[k + 1] === "=" && (k === 0 || tail[k - 1] !== "=")) ||
        (c === "!" && tail[k + 1] === "=") ||
        (c === "?" && /\s/.test(tail[k - 1] || "") && /\s/.test(tail[k + 1] || "")))
    ) {
      lastLt = -1;
      curTagName = "";
      curTagIsLower = false;
      curTagHasContent = false;
      genericDepth = 0;
      dirBrack = 0;
      tagParen = 0;
      lastSig = c === "=" && tail[k + 1] === ">" ? "=>" : c;
    } else if (!/\s/.test(c)) {
      lastSig = c === ">" && k > 0 && tail[k - 1] === "=" ? "=>" : c;
    }
  }
  if (!(lastLt !== -1 && lastLt > lastGt && braceStack.length === 0 && dirBrack === 0 && tagParen === 0)) return false;
  const assignLine = tail.slice(tail.lastIndexOf("\n") + 1).trim();
  if (/^(?:export\s+)?(?:const|let|var|return)\s+[A-Za-z_$][\w$]*\s*=$/.test(assignLine)) return false;
  return true;
}

function findOpenHtmlAttrQuote(candBody) {
  let inTag = false;
  let sawEq = false;
  let brace = 0;
  let exprFromEq = false;
  let attrQ = null;
  const tplBraces = [];
  for (let k = 0; k < candBody.length; k++) {
    const c = candBody[k];
    if (attrQ) {
      if (brace > 0 && c === "\\" && k + 1 < candBody.length) {
        k++;
        continue;
      }
      if (attrQ === "`" && c === "$" && k + 1 < candBody.length && candBody[k + 1] === "{") {
        tplBraces.push(brace);
        brace++;
        attrQ = null;
        k++;
        continue;
      }
      if (c === attrQ) {
        attrQ = null;
        sawEq = false;
      }
      continue;
    }
    if (brace > 0) {
      if (c === '"' || c === "'" || c === "`") attrQ = c;
      else if (c === "{") brace++;
      else if (c === "}") {
        if (tplBraces.length > 0 && brace - 1 === tplBraces[tplBraces.length - 1]) {
          tplBraces.pop();
          brace--;
          attrQ = "`";
        } else {
          brace--;
          if (brace === 0) {
            sawEq = false;
            exprFromEq = false;
          }
        }
      }
      continue;
    }
    if (c === "<" && /[A-Za-z]/.test(candBody[k + 1] || "")) {
      inTag = true;
      sawEq = false;
      exprFromEq = false;
    } else if (c === ">" && !(k > 0 && candBody[k - 1] === "=")) {
      inTag = false;
      sawEq = false;
      exprFromEq = false;
    } else if (inTag) {
      if (c === "=") sawEq = true;
      else if (c === "{") {
        if (sawEq) exprFromEq = true;
        brace++;
      } else if ((c === '"' || c === "'" || c === "`") && sawEq) {
        attrQ = c;
      } else if (!/\s/.test(c) && sawEq) {
        sawEq = false;
      }
    }
  }
  return inTag && attrQ && (brace === 0 || (brace === 1 && exprFromEq)) ? attrQ : null;
}

const RAW_TAG_SCSS_RE = /^s[ca]ss$/;
const RAW_TAG_JSX_RE = /^(?:jsx|tsx)$/;
/** The `lang` attribute of an open tag, quoted or not, in lower case; "" without one. `data-note='lang="scss"'` is no `lang`. */
function rawTagLang(openTagText) {
  const attrs = String(openTagText).replace(/^<[^\s/>]+/, "");
  if (!/lang/i.test(attrs)) return "";
  for (const m of attrs.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    if (m[1].toLowerCase() === "lang") return (m[2] ?? m[3] ?? m[4] ?? "").trim().toLowerCase();
  }
  return "";
}
/** Whether a markup file holds a `<script lang="tsx">` (or `jsx`). */
export function hasJsxScriptTag(src) {
  return /<script\b[^>]*\blang\s*=\s*["']?(?:jsx|tsx)(?![\w-])/i.test(src);
}

const HTML_COMMENT_CLOSE_RE = /--!?>/g;
/**
 * Where the HTML comment that opens at `i` ends: the index of the last three characters of its end, or -1. HTML5 also
 * ends a comment at `--!>`, and `<!-->` and `<!--->` are whole comments; a browser renders what follows them.
 */
export function htmlCommentCloseAt(s, i) {
  if (s[i + 4] === ">") return i + 2;
  if (s.startsWith("->", i + 4)) return i + 3;
  HTML_COMMENT_CLOSE_RE.lastIndex = i + 4;
  const m = HTML_COMMENT_CLOSE_RE.exec(s);
  return m ? m.index + m[0].length - 3 : -1;
}

/**
 * Length of an Angular event binding name at `j` (`(click)`, `(keydown.enter)`, `(@fade.done)`), or 0. Elsewhere in an
 * open tag `(` means the text is an expression, not a tag, so the name counts only after whitespace and before `="` or
 * `='`: `a <b (c)="x"` is not an expression any language accepts.
 */
const NG_EVENT_ATTR_NAME_RE = /^\([@A-Za-z][\w.:$-]*\)(?==["'])/;
function ngEventAttrNameLen(s, j) {
  if (s[j] !== "(" || !/\s/.test(s[j - 1] || "")) return 0;
  const m = NG_EVENT_ATTR_NAME_RE.exec(s.slice(j, j + 96));
  return m ? m[0].length : 0;
}

/**
 * Strip block comments (`/* ... *\/`), HTML comments (`<!-- ... -->`), and JS line
 * comments (`// ...` outside strings, regex literals, and CSS `url(...)`) while preserving exact lines.
 */
function canOpenTagDirectiveBracket(allowGenerics, brack, nonExpr) {
  if (!allowGenerics || brack > 0) return true;
  let d = 0;
  let q = null;
  let k = nonExpr.length - 1;
  const minK = Math.max(0, nonExpr.length - 256);
  while (k >= minK) {
    const ch = nonExpr[k];
    if (q) {
      if (ch === q && !(k > 0 && nonExpr[k - 1] === "\\")) q = null;
      k--;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      k--;
      continue;
    }
    if (ch === "]") {
      d++;
      k--;
      continue;
    }
    if (ch === "[") {
      d--;
      if (d < 0) return false;
      k--;
      continue;
    }
    if (d === 0) {
      if (/\s/.test(ch)) break;
      if (ch === "=" || ch === "<" || ch === ">") return false;
    }
    k--;
  }
  if (d !== 0 || q !== null || k < 0 || (k < minK && minK > 0 && !/\s/.test(nonExpr[k + 1] || ""))) return false;
  return /^(?:[:@]|[A-Za-z][A-Za-z0-9_.-]*:)/.test(nonExpr.slice(k + 1));
}

function inspectIncompleteOpenTagRange(s, ltIdx = 0, allowGenerics = true, allowUnquotedAttr = !allowGenerics) {
  const om = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/<]|$)/.exec(s.slice(ltIdx, ltIdx + 64));
  if (!om) return null;
  const rawTag = om[1];
  let j = ltIdx + 1 + rawTag.length;
  const exprSpans = [];
  if (s[j] === "<") {
    if (!allowGenerics || (!/^[A-Z]/.test(rawTag) && !rawTag.includes("."))) return null;
    let gq = null;
    let gAngle = 1;
    let gParen = 0;
    let gBrack = 0;
    let gBrace = 0;
    let gk = j + 1;
    const gLimit = Math.min(s.length, gk + 1200);
    while (gk < gLimit && gAngle > 0) {
      const gc = s[gk];
      if (gq) {
        if (gc === "\\" && gk + 1 < gLimit) {
          gk += quotedEscLen(s, gk, gLimit);
          continue;
        }
        if (gc === gq || (gq !== "`" && gc === "\n")) gq = null;
        gk++;
        continue;
      }
      if (gc === "/" && s[gk + 1] === "*") {
        const ce = s.indexOf("*/", gk + 2);
        if (ce === -1) return { failPos: s.length, exprSpans };
        gk = ce + 2;
        continue;
      }
      if (gc === "/" && s[gk + 1] === "/") {
        const nl = s.indexOf("\n", gk + 2);
        if (nl === -1) return { failPos: s.length, exprSpans };
        gk = nl + 1;
        continue;
      }
      if (gc === '"' || gc === "'" || gc === "`") gq = gc;
      else if (gc === "(") gParen++;
      else if (gc === ")") gParen = Math.max(0, gParen - 1);
      else if (gc === "[") gBrack++;
      else if (gc === "]") gBrack = Math.max(0, gBrack - 1);
      else if (gc === "{") gBrace++;
      else if (gc === "}") gBrace = Math.max(0, gBrace - 1);
      else if (gParen === 0 && gBrack === 0 && gBrace === 0) {
        if (gc === "<") gAngle++;
        else if (gc === ">" && s[gk - 1] !== "=") gAngle--;
        else if (gc === ";") return { failPos: gk, exprSpans };
      }
      gk++;
    }
    if (gAngle > 0) return { failPos: gk >= gLimit ? gLimit : s.length, exprSpans };
    if (gk < s.length && !/[\s/>]/.test(s[gk])) return { failPos: gk, exprSpans };
    j = gk;
  }
  let afterTagNameIdx = j;
  if (!allowUnquotedAttr) {
    afterTagNameIdx = skipJsWsAndComments(s, j);
  } else {
    while (afterTagNameIdx < s.length && /\s/.test(s[afterTagNameIdx])) afterTagNameIdx++;
  }
  if (s[afterTagNameIdx] === "=") return { failPos: afterTagNameIdx, exprSpans };
  let q = null;
  let qInBracket = false;
  let nonExpr = "";
  let lastNonWsChar = "";
  let brack = 0;
  let awaitingAttrVal = false;
  let inUnquotedAttrVal = false;
  const pushNonExpr = (str) => {
    nonExpr += str;
    if (str !== " " && str !== "\n" && str !== "\r" && str !== "\t" && !/\s/.test(str)) {
      lastNonWsChar = str[str.length - 1];
    }
  };
  while (j < s.length) {
    const c = s[j];
    if (q) {
      if (qInBracket && c === "\\" && j + 1 < s.length) {
        j += 2;
        continue;
      }
      if (c === q) {
        q = null;
        qInBracket = false;
        awaitingAttrVal = false;
        inUnquotedAttrVal = false;
      }
      j++;
      continue;
    }
    const inSfcBracket = brack > 0;
    if (c === "\n" && inSfcBracket) return { failPos: j, exprSpans };
    if (allowGenerics && !allowUnquotedAttr && !inSfcBracket && !inUnquotedAttrVal && !awaitingAttrVal) {
      if (c === "/" && s[j + 1] === "*") {
        const ce = s.indexOf("*/", j + 2);
        if (ce === -1) return { failPos: s.length, exprSpans };
        pushNonExpr(" ");
        j = ce + 2;
        continue;
      }
      if (c === "/" && s[j + 1] === "/") {
        const nl = s.indexOf("\n", j + 2);
        if (nl === -1) return { failPos: s.length, exprSpans };
        pushNonExpr("\n");
        j = nl + 1;
        continue;
      }
    }
    if (c === '"' || c === "'") {
      if (inUnquotedAttrVal || (!inSfcBracket && lastNonWsChar !== "=")) return { failPos: j, exprSpans };
      awaitingAttrVal = false;
      q = c;
      qInBracket = inSfcBracket;
      pushNonExpr(" ");
      j++;
      continue;
    }
    if (c === "{") {
      awaitingAttrVal = false;
      inUnquotedAttrVal = false;
      const be = findBalancedDelimEndSimple(s, j, "{", "}", allowGenerics);
      if (be === -1) {
        exprSpans.push({ start: j, end: s.length + 1, innerStart: j + 1, innerEnd: s.length, inSfcBracket });
        return { failPos: s.length, exprSpans };
      }
      exprSpans.push({ start: j, end: be + 1, innerStart: j + 1, innerEnd: be, inSfcBracket });
      pushNonExpr(" ");
      j = be + 1;
      continue;
    }
    if (!inSfcBracket && inUnquotedAttrVal) {
      if (/\s/.test(c)) {
        inUnquotedAttrVal = false;
        pushNonExpr(c);
        j++;
        continue;
      }
      if (c === "<" || c === ">" || c === "`") return { failPos: j, exprSpans };
      pushNonExpr(c);
      j++;
      continue;
    }
    if (!inSfcBracket && awaitingAttrVal) {
      if (/\s/.test(c)) {
        pushNonExpr(c);
        j++;
        continue;
      }
      if (c === "<" || c === ">" || c === ";" || c === "`") return { failPos: j, exprSpans };
      awaitingAttrVal = false;
      inUnquotedAttrVal = true;
      pushNonExpr(c);
      j++;
      continue;
    }
    if (c === "[" && canOpenTagDirectiveBracket(allowGenerics, brack, nonExpr)) {
      brack++;
      pushNonExpr(c);
      j++;
      continue;
    }
    if (c === "]" && brack > 0) {
      brack--;
      pushNonExpr(c);
      j++;
      continue;
    }
    if (c === "<" || c === ";") {
      return { failPos: j, exprSpans };
    }
    const ngEventLen = c === "(" && !inSfcBracket ? ngEventAttrNameLen(s, j) : 0;
    if (ngEventLen > 0) {
      pushNonExpr(s.slice(j, j + ngEventLen));
      j += ngEventLen;
      continue;
    }
    if (!inSfcBracket && (c === ">" || c === "," || c === "&" || c === "?" || c === "(" || c === ")" || c === "[" || c === "`")) {
      return { failPos: j, exprSpans };
    }
    if (!inSfcBracket && c === "=" && s[j + 1] === ">") return { failPos: j, exprSpans };
    const isSvelteModifierPipe =
      c === "|" &&
      s[j + 1] !== "|" &&
      /(?:^|\s)[A-Za-z][A-Za-z0-9_-]*:(?:--)?[A-Za-z0-9_-]+(?:\|[A-Za-z0-9_-]+)*$/.test(nonExpr.slice(-96)) &&
      /^(?:[A-Za-z0-9_-]*(?:\s*(?:=|\/?>|\s)|\|)|[A-Za-z0-9_-]*$)/.test(s.slice(j + 1, j + 48));
    if (c === "|" && !inSfcBracket && !isSvelteModifierPipe) return { failPos: j, exprSpans };
    if (
      !inSfcBracket &&
      allowUnquotedAttr &&
      c === "=" &&
      lastNonWsChar !== "" &&
      /[A-Za-z0-9_:-]/.test(lastNonWsChar) &&
      s[j + 1] !== "=" &&
      s[j + 1] !== ">"
    ) {
      awaitingAttrVal = true;
    }
    pushNonExpr(c);
    j++;
  }
  return { failPos: s.length, exprSpans };
}

function findAstroFrontmatterEnd(srcText, fmBodyStart) {
  let q = null;
  let lastSig = "";
  const parenStack = [];
  const tplBraceDepths = [];
  let k = fmBodyStart;
  while (k < srcText.length) {
    const ch = srcText[k];
    if (q) {
      if (ch === "\\" && k + 1 < srcText.length) {
        k += quotedEscLen(srcText, k, srcText.length);
        continue;
      }
      if (q === "`" && ch === "$" && k + 1 < srcText.length && srcText[k + 1] === "{") {
        tplBraceDepths.push(1);
        q = null;
        lastSig = "{";
        k += 2;
        continue;
      }
      if (ch === q || (q !== "`" && ch === "\n")) {
        q = null;
        lastSig = ch;
      }
      k++;
      continue;
    }
    if (tplBraceDepths.length === 0 && (k === fmBodyStart || srcText[k - 1] === "\n")) {
      const closeM = /^---(?=[ \t]*(?:\r?\n|$))/.exec(srcText.slice(k));
      if (closeM) {
        const lineEnd = srcText[k - 1] === "\n" ? (k >= 2 && srcText[k - 2] === "\r" ? k - 2 : k - 1) : k;
        return { lineEnd, fenceEnd: k + 3 };
      }
    }
    if (ch === "/" && srcText[k + 1] === "/") {
      const nl = srcText.indexOf("\n", k + 2);
      k = nl === -1 ? srcText.length : nl + 1;
      continue;
    }
    if (ch === "/" && srcText[k + 1] === "*") {
      const closeC = srcText.indexOf("*/", k + 2);
      k = closeC === -1 ? srcText.length : closeC + 2;
      continue;
    }
    const reEnd = skipJsRegexInExpr(srcText, k, lastSig, fmBodyStart, true, false);
    if (reEnd !== -1 && reEnd <= srcText.length) {
      lastSig = "/";
      k = reEnd;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      k++;
      continue;
    }
    if (ch === "`" && canStartJsTemplateLiteral(srcText, k, srcText.slice(Math.max(fmBodyStart, k - 4096), k), false, false)) {
      q = "`";
      k++;
      continue;
    }
    if (tplBraceDepths.length > 0) {
      if (ch === "{") {
        tplBraceDepths[tplBraceDepths.length - 1]++;
        lastSig = "{";
        k++;
        continue;
      }
      if (ch === "}") {
        tplBraceDepths[tplBraceDepths.length - 1]--;
        if (tplBraceDepths[tplBraceDepths.length - 1] === 0) {
          tplBraceDepths.pop();
          q = "`";
          lastSig = "}";
        } else {
          lastSig = "}";
        }
        k++;
        continue;
      }
    }
    if (ch === "(") {
      parenStack.push(isCtrlParenAt(srcText, k, fmBodyStart, false));
      lastSig = "(";
    } else if (ch === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
    } else if (!/\s/.test(ch)) {
      lastSig = ch === ">" && k > fmBodyStart && srcText[k - 1] === "=" ? "=>" : ch;
    }
    k++;
  }
  return null;
}

function isNonJsxTypeScriptPath(filePath) {
  return /\.(?:[cm]?ts)$/i.test(String(filePath || "").trim());
}

export function isNonJsxPath(filePath) {
  return /\.(?:[cm]?ts|css|scss|sass|less)$/i.test(String(filePath || "").trim());
}

function findBalancedOpenBack(str, closeIdx, openCh, closeCh, minStart = 0, allowJsx = true) {
  if (!str || closeIdx < minStart || closeIdx >= str.length || str[closeIdx] !== closeCh) return -1;
  let q = null;
  let lastSig = "";
  const tplBraceDepths = [];
  const pStack = [];
  const openStack = [];
  let k = minStart;
  while (k <= closeIdx) {
    const ch = str[k];
    if (q) {
      if (ch === "\\" && k + 1 <= closeIdx) {
        k += quotedEscLen(str, k, closeIdx + 1);
        continue;
      }
      if (q === "`" && ch === "$" && k + 1 <= closeIdx && str[k + 1] === "{") {
        tplBraceDepths.push(0);
        q = null;
        lastSig = "{";
        k += 2;
        continue;
      }
      if (ch === q || (q !== "`" && ch === "\n")) {
        q = null;
        lastSig = ch === "\n" ? "" : ch;
      }
      k++;
      continue;
    }
    if (ch === "/" && k + 1 <= closeIdx && str[k + 1] === "/") {
      const nl = str.indexOf("\n", k + 2);
      if (nl === -1 || nl >= closeIdx) return -1;
      k = nl + 1;
      continue;
    }
    if (ch === "/" && k + 1 <= closeIdx && str[k + 1] === "*") {
      const ce = str.indexOf("*/", k + 2);
      if (ce === -1 || ce + 2 > closeIdx) return -1;
      k = ce + 2;
      continue;
    }
    if (ch === "/") {
      const reEnd = skipJsRegexInExpr(str, k, lastSig, minStart, true, allowJsx);
      if (reEnd !== -1) {
        if (reEnd > closeIdx) return -1;
        lastSig = "/";
        k = reEnd;
        continue;
      }
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      if (ch === "'" && isProseContractionQuote(str, k, minStart, closeIdx + 1)) {
        k++;
        continue;
      }
      q = ch;
      lastSig = ch;
      k++;
      continue;
    }
    if (ch === "=" && k + 1 <= closeIdx && str[k + 1] === ">") {
      lastSig = "=>";
      k += 2;
      continue;
    }
    if (tplBraceDepths.length > 0) {
      if (ch === "{") {
        tplBraceDepths[tplBraceDepths.length - 1]++;
        if (openCh === "{") openStack.push(k);
        lastSig = "{";
        k++;
        continue;
      }
      if (ch === "}") {
        if (tplBraceDepths[tplBraceDepths.length - 1] === 0) {
          tplBraceDepths.pop();
          q = "`";
          lastSig = "`";
          k++;
          continue;
        }
        tplBraceDepths[tplBraceDepths.length - 1]--;
        if (closeCh === "}") {
          if (k === closeIdx) return openStack.length > 0 ? openStack.pop() : -1;
          if (openStack.length > 0) openStack.pop();
        }
        lastSig = "}";
        k++;
        continue;
      }
    }
    if (ch === openCh) {
      openStack.push(k);
      if (ch === "(") {
        pStack.push(isCtrlParenAt(str, k, minStart, allowJsx));
      }
      lastSig = ch;
      k++;
      continue;
    }
    if (ch === closeCh) {
      if (k === closeIdx) {
        return openStack.length > 0 ? openStack.pop() : -1;
      }
      if (openStack.length > 0) openStack.pop();
      if (ch === ")") {
        lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      } else {
        lastSig = ch;
      }
      k++;
      continue;
    }
    if (ch === "(") {
      pStack.push(isCtrlParenAt(str, k, minStart, allowJsx));
      lastSig = "(";
    } else if (ch === ")") {
      lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
    } else if (!/\s/.test(ch)) {
      lastSig = ch;
    }
    k++;
  }
  return -1;
}

const TEMPLATE_PREFIX_OP_RE =
  /(?:[=([,{}:?+&|!~;<*/%^+-]|=>|\b(?:return|throw|case|yield|await|of|in|instanceof|typeof|void|delete|default|else|do|new|extends|is|infer|as|satisfies))$/;
const isTemplatePrefixOp = (str, allowJsx = true) => {
  const trimmed = String(str || "").trimEnd();
  if (!trimmed) return false;
  if (trimmed.endsWith("...")) return true;
  if (TEMPLATE_PREFIX_OP_RE.test(trimmed)) return true;
  if (trimmed.endsWith(">")) {
    if (trimmed.endsWith("-->")) return false;
    if (!allowJsx) return true;
    return !isJsxTagCloseGt(trimmed, trimmed.length - 1, 0);
  }
  return false;
};

function canStartTemplateAfterPrefix(s, backtickIdx, effCtx, cleanCtxEnd, ctxLen, hasTrimmedNewline = false, allowJsx = true) {
  const effLsIdx = lastNewlineAtOrBefore(effCtx, effCtx.length) + 1;
  const lPfx = effCtx.slice(effLsIdx);
  const rawLineIsWsOnly = (() => {
    for (let rk = backtickIdx - 1; rk >= 0; rk--) {
      const rc = s[rk];
      if (rc === "\n") return true;
      if (!isWsChar(rc)) return false;
    }
    return true;
  })();
  const rawLineNoTrailingWs = backtickIdx === 0 || s[backtickIdx - 1] === "\n" || !isWsChar(s[backtickIdx - 1]);
  const isJsOpPfx = isTemplatePrefixOp(lPfx, allowJsx);
  const isGenericTpl = !isJsOpPfx && endsWithGenericTaggedTemplate(effCtx, effCtx.length, allowJsx);
  const isCtrlHeaderParenEnd = (ctxStr, closeParenIdx) => {
    const oIdx = findBalancedOpenBack(ctxStr, closeParenIdx, "(", ")", 0, allowJsx);
    if (oIdx === -1) return false;
    return isCtrlParenAt(ctxStr, oIdx, 0, allowJsx);
  };
  const findTrailingClosedJsxStart = (t) => {
    if (!allowJsx || !t.endsWith(">") || t.endsWith("-->") || !/(?:(?:^|[^*])\/|<\/[A-Za-z][A-Za-z0-9_.:-]*\s*|<\/)>$/.test(t)) return -1;
    const stack = [];
    let q = null;
    let lastSig = "";
    const pStack = [];
    let lastClosedStart = -1;
    let i = 0;
    while (i < t.length) {
      const ch = t[i];
      if (q) {
        if (ch === "\\" && i + 1 < t.length) {
          i += quotedEscLen(t, i, t.length);
          continue;
        }
        if (q === "`" && ch === "$" && i + 1 < t.length && t[i + 1] === "{") {
          stack.push({ kind: "brace", isTpl: true });
          q = null;
          lastSig = "{";
          i += 2;
          continue;
        }
        if (ch === q || (q !== "`" && ch === "\n")) {
          q = null;
          lastSig = ch;
        }
        i++;
        continue;
      }
      const top = stack.length > 0 ? stack[stack.length - 1] : null;
      if (top && top.kind === "markup") {
        if (ch === "{") {
          stack.push({ kind: "brace", isTpl: false });
          lastSig = "{";
          i++;
          continue;
        }
        if (ch === "<") {
          if (t.startsWith("<!--", i)) {
            const ce = htmlCommentCloseAt(t, i);
            if (ce === -1) return -1;
            i = ce + 3;
            continue;
          }
          if (t.startsWith("</>", i)) {
            if (top.tag === "") {
              const closed = stack.pop();
              if (i + 3 === t.length && (stack.length === 0 || stack[stack.length - 1].kind !== "markup")) {
                lastClosedStart = closed.start;
              }
            }
            lastSig = ">";
            i += 3;
            continue;
          }
          const closeM = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)\s*>/.exec(t.slice(i, i + 80));
          if (closeM) {
            const ct = closeM[1].toLowerCase();
            let poppedStart = -1;
            for (let mk = stack.length - 1; mk >= 0; mk--) {
              if (stack[mk].kind !== "markup") break;
              if (stack[mk].tag === ct) {
                poppedStart = stack[mk].start;
                stack.length = mk;
                break;
              }
            }
            const closeEnd = i + closeM[0].length;
            if (poppedStart !== -1 && closeEnd === t.length && (stack.length === 0 || stack[stack.length - 1].kind !== "markup")) {
              lastClosedStart = poppedStart;
            }
            lastSig = ">";
            i = closeEnd;
            continue;
          }
          if (t.startsWith("<>", i)) {
            stack.push({ kind: "markup", tag: "", start: i });
            lastSig = ">";
            i += 2;
            continue;
          }
          const tagRes = parseMarkupOpenTagCore(t, i, true, false, {
            inCloseScan: true,
            preCtx: t.slice(Math.max(0, i - 32), i),
          });
          if (tagRes) {
            if (!tagRes.selfClosing) {
              const isLower = /^[a-z]/.test(tagRes.rawTag);
              if (tagRes.tag === "script" && isLower) {
                const closeInfo = findScriptCloseRaw(t, tagRes.end, false);
                if (!closeInfo) return -1;
                i = closeInfo.closeEnd;
                lastSig = ">";
                continue;
              }
              if (tagRes.tag === "style" && isLower) {
                let afterOpen = tagRes.end;
                while (afterOpen < t.length && /\s/.test(t[afterOpen])) afterOpen++;
                if (t[afterOpen] !== "{") {
                  const openTagText = t.slice(i, tagRes.end);
                  const isScss = RAW_TAG_SCSS_RE.test(rawTagLang(openTagText));
                  const closeInfo = findStyleCloseRaw(t, tagRes.end, isScss, false);
                  if (!closeInfo) return -1;
                  i = closeInfo.closeEnd;
                  lastSig = ">";
                  continue;
                }
              }
              if (!(isLower && VOID_HTML_TAGS.has(tagRes.tag))) {
                stack.push({ kind: "markup", tag: tagRes.tag, start: i });
              }
            }
            i = tagRes.end;
            lastSig = ">";
            continue;
          }
        }
        i++;
        continue;
      }
      if (ch === "/" && t[i + 1] === "/") {
        const nl = t.indexOf("\n", i + 2);
        i = nl === -1 ? t.length : nl + 1;
        continue;
      }
      if (ch === "/" && t[i + 1] === "*") {
        const ce = t.indexOf("*/", i + 2);
        i = ce === -1 ? t.length : ce + 2;
        continue;
      }
      if (ch === "/") {
        const reEnd = skipJsRegexInExpr(t, i, lastSig, 0);
        if (reEnd !== -1) {
          lastSig = "/";
          i = reEnd;
          continue;
        }
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        if (ch === "`") {
          if (t.indexOf("`", i + 1) !== -1) q = "`";
        } else {
          q = ch;
        }
        lastSig = ch;
        i++;
        continue;
      }
      if (ch === "<") {
        const canJsxHere =
          lastSig === "" ||
          lastSig === "control)" ||
          lastSig === "=>" ||
          lastSig === "kw" ||
          (lastSig.length === 1 && /[=([,{}:?+&|!~;><*/%^+-]/.test(lastSig));
        if (canJsxHere) {
          if (t.startsWith("<!--", i)) {
            const ce = htmlCommentCloseAt(t, i);
            if (ce !== -1) {
              i = ce + 3;
              continue;
            }
          }
          if (t.startsWith("<>", i)) {
            stack.push({ kind: "markup", tag: "", start: i });
            lastSig = ">";
            i += 2;
            continue;
          }
          const tagRes = parseMarkupOpenTagCore(t, i, true, false, {
            inCloseScan: true,
            preCtx: t.slice(Math.max(0, i - 32), i),
          });
          if (tagRes) {
            const isLower = /^[a-z]/.test(tagRes.rawTag);
            if (!tagRes.selfClosing && tagRes.tag === "script" && isLower) {
              const closeInfo = findScriptCloseRaw(t, tagRes.end, false);
              if (!closeInfo) return -1;
              if (closeInfo.closeEnd === t.length) lastClosedStart = i;
              lastSig = ">";
              i = closeInfo.closeEnd;
              continue;
            }
            if (!tagRes.selfClosing && tagRes.tag === "style" && isLower) {
              let afterOpen = tagRes.end;
              while (afterOpen < t.length && /\s/.test(t[afterOpen])) afterOpen++;
              if (t[afterOpen] !== "{") {
                const openTagText = t.slice(i, tagRes.end);
                const isScss = RAW_TAG_SCSS_RE.test(rawTagLang(openTagText));
                const closeInfo = findStyleCloseRaw(t, tagRes.end, isScss, false);
                if (!closeInfo) return -1;
                if (closeInfo.closeEnd === t.length) lastClosedStart = i;
                lastSig = ">";
                i = closeInfo.closeEnd;
                continue;
              }
            }
            if (tagRes.selfClosing || (isLower && VOID_HTML_TAGS.has(tagRes.tag))) {
              if (tagRes.end === t.length) lastClosedStart = i;
            } else {
              stack.push({ kind: "markup", tag: tagRes.tag, start: i });
            }
            lastSig = ">";
            i = tagRes.end;
            continue;
          }
        }
      }
      if (/[A-Za-z_$]/.test(ch)) {
        const beforeKw = skipWsAndJsCommentsBack(t, i - 1, 0, allowJsx);
        const isMem = beforeKw >= 0 && (t[beforeKw] === "." || t[beforeKw] === "#");
        let wEnd = i + 1;
        while (wEnd < t.length && /[\w$]/.test(t[wEnd])) wEnd++;
        const word = t.slice(i, wEnd);
        lastSig =
          !isMem && /^(?:return|throw|case|default|yield|await|else|do|void)$/.test(word)
            ? "kw"
            : "id";
        i = wEnd;
        continue;
      }
      if (ch === "(") {
        pStack.push(isCtrlParenAt(t, i, 0, true));
        lastSig = "(";
      } else if (ch === ")") {
        lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      } else if (ch === "{") {
        stack.push({ kind: "brace", isTpl: false });
        lastSig = "{";
      } else if (ch === "}") {
        if (top && top.kind === "brace") {
          stack.pop();
          if (top.isTpl) {
            q = "`";
            lastSig = "{";
            i++;
            continue;
          }
        }
        lastSig = "}";
      } else if (ch === "=" && t[i + 1] === ">") {
        lastSig = "=>";
        i += 2;
        continue;
      } else if (!/\s/.test(ch)) {
        lastSig = ch;
      }
      i++;
    }
    return lastClosedStart;
  };
  const isAsiStmtEnd = (str) => {
    const t = String(str || "").trimEnd();
    if (!t || isTemplatePrefixOp(t, allowJsx)) return true;
    if (/["'`)\]\d]$/.test(t)) return true;
    const jsxStart = findTrailingClosedJsxStart(t);
    if (jsxStart !== -1) {
      const prevEnd = skipWsAndJsCommentsBack(t, jsxStart - 1, 0, allowJsx);
      const beforeElem = prevEnd >= 0 ? t.slice(0, prevEnd + 1).trimEnd() : "";
      if (
        beforeElem !== "" &&
        (isTemplatePrefixOp(beforeElem, allowJsx) ||
          (beforeElem.endsWith(")") && isCtrlHeaderParenEnd(beforeElem, beforeElem.length - 1)))
      ) {
        return true;
      }
    }
    const idM = /(?:^|[^\w$])([A-Za-z_$][\w$]*)$/.exec(t);
    if (!idM) return false;
    if (!/^(?:if|for|while|with|catch|function|class|interface|type|enum|import|export)$/.test(idM[1])) return true;
    const beforeId = skipWsAndJsCommentsBack(t, t.length - idM[1].length - 1, 0, allowJsx);
    if (beforeId < 0) return false;
    if (t[beforeId] === "#") return true;
    return t[beforeId] === "." && !(beforeId >= 2 && t[beforeId - 1] === "." && t[beforeId - 2] === ".");
  };
  const prevStmtBeforeLine = () => {
    if (effLsIdx <= 0) return "";
    const prevEnd = skipWsAndJsCommentsBack(effCtx, effLsIdx - 1, 0, allowJsx);
    return prevEnd >= 0 ? effCtx.slice(0, prevEnd + 1).trimEnd() : "";
  };
  const walkCalleeChainFrom = (startPos, refIdx) => {
    let cp = startPos;
    while (cp >= 0) {
      while (cp >= 0 && /\s/.test(effCtx[cp])) cp--;
      if (cp < 0) break;
      if (effCtx[cp] === "]") {
        const po = findBalancedOpenBack(effCtx, cp, "[", "]", 0, allowJsx);
        if (po === -1) break;
        cp = po - 1;
      } else if (effCtx[cp] === ")") {
        if (isCtrlHeaderParenEnd(effCtx, cp)) break;
        const po = findBalancedOpenBack(effCtx, cp, "(", ")", 0, allowJsx);
        if (po === -1) break;
        cp = po - 1;
      } else if (effCtx[cp] === ">" && cp > 0 && effCtx[cp - 1] !== "=") {
        const po = findBalancedOpenBack(effCtx, cp, "<", ">", 0, allowJsx);
        if (po === -1) break;
        cp = po - 1;
      } else if (/[\w$]/.test(effCtx[cp])) {
        while (cp >= 0 && /[\w$]/.test(effCtx[cp])) cp--;
        if (cp >= 0 && effCtx[cp] === "#") cp--;
        let dotPos = cp;
        while (dotPos >= 0 && /\s/.test(effCtx[dotPos])) dotPos--;
        if (dotPos >= 0 && effCtx[dotPos] === ".") {
          if (dotPos > 0 && effCtx[dotPos - 1] === "?") dotPos--;
          cp = dotPos - 1;
          continue;
        }
        break;
      } else {
        break;
      }
    }
    const cleanChainEnd = skipWsAndJsCommentsBack(effCtx, cp, 0, allowJsx);
    const beforeChain = cleanChainEnd >= 0 ? effCtx.slice(0, cleanChainEnd + 1).trimEnd() : "";
    if (effLsIdx > 0 && /\n/.test(effCtx.slice(Math.max(0, cleanChainEnd + 1), refIdx))) {
      return isAsiStmtEnd(beforeChain);
    }
    return (
      beforeChain === "" ||
      isTemplatePrefixOp(beforeChain, allowJsx) ||
      (beforeChain.endsWith(")") && isCtrlHeaderParenEnd(beforeChain, beforeChain.length - 1))
    );
  };
  if (lPfx.trim() === "" || (hasTrimmedNewline && rawLineIsWsOnly)) {
    const before = effCtx.trimEnd();
    if (before === "") return true;
    if (isGenericTpl) return true;
    if (hasTrimmedNewline && rawLineIsWsOnly) return isAsiStmtEnd(before);
    if (effLsIdx > 0) return isAsiStmtEnd(prevStmtBeforeLine());
    return isTemplatePrefixOp(before, allowJsx);
  }
  if (isJsOpPfx || isGenericTpl) return true;
  // `/[\])][ \t]*$/.test(lPfx)`, read from the end (the regex tried every `]` and `)` of the line)
  let lPfxLast = lPfx.length - 1;
  while (lPfxLast >= 0 && (lPfx[lPfxLast] === " " || lPfx[lPfxLast] === "\t")) lPfxLast--;
  if (lPfxLast >= 0 && (lPfx[lPfxLast] === "]" || lPfx[lPfxLast] === ")")) {
    const trailLen = lPfx.length - lPfx.trimEnd().length;
    const bEnd = effCtx.length - 1 - trailLen;
    const closeCh = effCtx[bEnd];
    const openCh = closeCh === "]" ? "[" : "(";
    const openIdx = findBalancedOpenBack(effCtx, bEnd, openCh, closeCh, 0, allowJsx);
    if (openIdx !== -1) {
      if (closeCh === ")") {
        if (isCtrlParenAt(effCtx, openIdx, 0, allowJsx)) return true;
      }
      const preOpen = skipWsAndJsCommentsBack(effCtx, openIdx - 1, 0, allowJsx);
      if (preOpen >= 0 && effCtx[preOpen] === ")" && isCtrlHeaderParenEnd(effCtx, preOpen)) return true;
      if (preOpen >= 0 && /[\w$)\]>]/.test(effCtx[preOpen])) {
        if (trailLen === 0 && cleanCtxEnd === ctxLen && rawLineNoTrailingWs) return true;
        return walkCalleeChainFrom(preOpen, openIdx);
      }
      if (closeCh === ")") {
        const beforeOpen = preOpen >= 0 ? effCtx.slice(0, preOpen + 1).trimEnd() : "";
        if (beforeOpen === "" || isTemplatePrefixOp(beforeOpen, allowJsx)) return true;
        if (effLsIdx > 0 && /\n/.test(effCtx.slice(Math.max(0, preOpen + 1), openIdx))) {
          return isAsiStmtEnd(beforeOpen);
        }
      }
    }
  }
  // R14-scanner-4: the two tag regexes are anchored at the end of the line prefix, and were tried from every character of
  // it (once per backtick of a long line). After its first character a match holds only [\w$#?.)\s], so none starts
  // before the last character outside that set, and that character can only be the `[^\w$<>#]` in front of a tag.
  let tagTailStart = lPfx.length - 1;
  while (tagTailStart >= 0 && /[\w$#?.)\s]/.test(lPfx[tagTailStart])) tagTailStart--;
  if (tagTailStart < 0) tagTailStart = 0;
  const lPfxTagTail = lPfx.slice(tagTailStart);
  const tagM = /(?:(?:^|[^\w$<>#])#?[A-Za-z_$][\w$]*(?:\??\.\s*#?[A-Za-z_$][\w$]*)*|\))([ \t]*)$/.exec(lPfxTagTail);
  if (!tagM) return false;
  const lPfxTrim = lPfx.trimEnd();
  const kwTagM = /(?:^|[^\w$])(if|else|for|while|with|do|try|finally)$/.exec(lPfxTrim);
  if (kwTagM) {
    const kwStartInEff = effLsIdx + lPfxTrim.length - kwTagM[1].length;
    const beforeKwIdx = skipWsAndJsCommentsBack(effCtx, kwStartInEff - 1, 0, allowJsx);
    const isMemberTag =
      beforeKwIdx >= 0 &&
      (effCtx[beforeKwIdx] === "#" ||
        (effCtx[beforeKwIdx] === "." &&
          !(beforeKwIdx >= 2 && effCtx[beforeKwIdx - 1] === "." && effCtx[beforeKwIdx - 2] === ".")));
    if (!isMemberTag) return false;
  }
  if (tagM[1].length === 0 && cleanCtxEnd === ctxLen && rawLineNoTrailingWs) return true;
  const rawStrippedTag = lPfx.slice(0, tagTailStart) + lPfxTagTail.replace(/(?:#?[A-Za-z_$][\w$]*(?:\??\.\s*#?[A-Za-z_$][\w$]*)*|\))[ \t]*$/, "");
  const strippedTagEnd = skipWsAndJsCommentsBack(rawStrippedTag, rawStrippedTag.length - 1, 0, allowJsx);
  const strippedTag = strippedTagEnd >= 0 ? rawStrippedTag.slice(0, strippedTagEnd + 1).trimEnd() : "";
  if (strippedTag.endsWith(".") && !strippedTag.endsWith("...")) {
    const preDotOffset = strippedTag.length >= 2 && strippedTag[strippedTag.length - 2] === "?" ? 3 : 2;
    return walkCalleeChainFrom(effLsIdx + strippedTag.length - preDotOffset, effLsIdx + strippedTag.length);
  }
  if (strippedTag === "") {
    if (effLsIdx > 0) {
      const prev = prevStmtBeforeLine();
      if (prev.endsWith(".") && !prev.endsWith("...")) {
        const prevDotIdx = skipWsAndJsCommentsBack(effCtx, effLsIdx - 1, 0, allowJsx);
        const preDotIdx = prevDotIdx >= 1 && effCtx[prevDotIdx - 1] === "?" ? prevDotIdx - 2 : prevDotIdx - 1;
        return walkCalleeChainFrom(preDotIdx, prevDotIdx);
      }
      return isAsiStmtEnd(prev);
    }
    return effCtx.slice(0, effLsIdx).trimEnd() === "";
  }
  return (
    isTemplatePrefixOp(strippedTag, allowJsx) ||
    (strippedTag.endsWith(")") && isCtrlHeaderParenEnd(strippedTag, strippedTag.length - 1))
  );
}

function canStartBacktickAfterJsContext(s, backtickIdx, ctx, allowJsx = true) {
  const cleanCtxEnd = skipWsAndJsCommentsBack(ctx, ctx.length - 1, 0, allowJsx) + 1;
  const effCtx = ctx.slice(0, cleanCtxEnd);
  return canStartTemplateAfterPrefix(s, backtickIdx, effCtx, cleanCtxEnd, ctx.length, /\n/.test(ctx.slice(cleanCtxEnd)), allowJsx);
}

// C4: ASCII characters the comment scan has a branch for; every other character only updates lastSig.
const SCAN_COMMENTS_SPECIAL = new Uint8Array(128);
for (const ch of "\\'\"`/<>uU(){}") SCAN_COMMENTS_SPECIAL[ch.charCodeAt(0)] = 1;

// C4: `/\s/.test(ch)` for a one-code-unit string without running the regex on ASCII.
function isWsChar(ch) {
  const c = ch.charCodeAt(0);
  return c < 128 ? c === 32 || (c >= 9 && c <= 13) : /\s/.test(ch);
}

// C4: same text as `chars.slice(a, b).join("")`, read from the source string instead of copied char by char. `masks` lists the
// ascending, disjoint [start, end, maskedText] ranges where `chars` no longer equals `src`.
function maskedCharsStr(src, chars, masks, a, b) {
  if (!masks || a < 0 || b < 0) return chars.slice(a, b).join("");
  if (b > src.length) b = src.length;
  if (a >= b) return "";
  let hi = masks.length - 1;
  while (hi >= 0 && masks[hi][0] >= b) hi--;
  if (hi < 0 || masks[hi][1] <= a) return src.slice(a, b);
  const parts = [];
  let cur = b;
  for (let k = hi; k >= 0 && masks[k][1] > a; k--) {
    const m = masks[k];
    const ms = Math.max(a, m[0]);
    const me = Math.min(b, m[1]);
    if (me < cur) parts.push(src.slice(me, cur));
    parts.push(m[2].slice(ms - m[0], me - m[0]));
    cur = ms;
  }
  if (a < cur) parts.push(src.slice(a, cur));
  return parts.reverse().join("");
}

function findEnclosingExprSpan(exprSpans, pos, halfOpenInner = false) {
  if (!exprSpans || exprSpans.length === 0) return null;
  let lo = 0;
  let hi = exprSpans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const sp = exprSpans[mid];
    if (pos < sp.innerStart) hi = mid - 1;
    else if (halfOpenInner ? pos >= sp.innerEnd : pos > sp.innerEnd) lo = mid + 1;
    else return sp;
  }
  return null;
}

function createOpenMarkupCursor(rawSrc, chars, options = {}, strAt = (a, b) => chars.slice(a, b).join("")) {
  const { isAstroPath, isMarkupSfc, braceExprs, mustacheExprs, allowJsx } = resolveMarkupSfcFlags(options);
  const hasExplicitNonAstroFile = Boolean(options?.filePath) && !isAstroPath;
  const ctxStack = [];
  let quote = null;
  let lastSig = "";
  const parenStack = [];
  const closeParenCtrl = new Map();
  let inRawTag = null;
  let rawTagCloseStart = -1;
  let rawTagCloseEnd = -1;
  let i = 0;
  let cachedOpenTag = null;
  let fmFenceEnd = -1;
  const allowFrontmatter = isAstroPath || !hasExplicitNonAstroFile;
  if (allowFrontmatter) {
    const fmOpenM = /^(?:\uFEFF)?[ \t\r\n]*---(?=[ \t]*(?:\r?\n|$))/.exec(rawSrc);
    if (fmOpenM) {
      const afterOpenLine = rawSrc.indexOf("\n", fmOpenM[0].length);
      if (afterOpenLine !== -1) {
        const fmClose = findAstroFrontmatterEnd(rawSrc, afterOpenLine + 1);
        if (fmClose) fmFenceEnd = fmClose.fenceEnd;
      }
    }
  }
  let sfcEntered = false;
  if (isMarkupSfc && fmFenceEnd === -1) {
    ctxStack.push({ kind: "markup", tag: "__sfc_root__" });
    sfcEntered = true;
  }

  const topFrame = () => (ctxStack.length > 0 ? ctxStack[ctxStack.length - 1] : null);
  const activeScriptJsx = () => {
    for (let k = ctxStack.length - 1; k >= 0; k--) {
      if (ctxStack[k].kind === "script_jsx") return { frame: ctxStack[k], idx: k };
    }
    return null;
  };
  const enteredScriptBodies = new Set();
  let scriptJsxDepth = 0;
  const enterScriptOrStyleTag = (tagRes, openTagText, bodyStartPos, allowJsxStyle = !isMarkupSfc) => {
    if (tagRes.tag === "script") enteredScriptBodies.add(bodyStartPos);
    if (tagRes.tag === "script" && RAW_TAG_JSX_RE.test(rawTagLang(openTagText))) {
      const closeInfo = findScriptCloseRaw(rawSrc, bodyStartPos, true);
      scriptJsxDepth++;
      ctxStack.push({
        kind: "script_jsx",
        bodyStart: bodyStartPos,
        closeStart: closeInfo ? closeInfo.closeStart : -1,
        closeEnd: closeInfo ? closeInfo.closeEnd : -1,
      });
      return true;
    }
    inRawTag = tagRes.tag;
    const isScssRaw = tagRes.tag === "style" && RAW_TAG_SCSS_RE.test(rawTagLang(openTagText));
    const closeInfo =
      tagRes.tag === "script"
        ? findScriptCloseRaw(rawSrc, bodyStartPos)
        : findStyleCloseRaw(rawSrc, bodyStartPos, isScssRaw, allowJsxStyle);
    rawTagCloseStart = closeInfo ? closeInfo.closeStart : -1;
    rawTagCloseEnd = closeInfo ? closeInfo.closeEnd : -1;
    return false;
  };
  const isRcdataRaw = () => inRawTag === "title" || inRawTag === "textarea";
  const enterRcdataTag = (tagRes, bodyStartPos) => {
    inRawTag = tagRes.tag;
    const closeInfo = findRcdataCloseRaw(rawSrc, bodyStartPos, tagRes.tag);
    rawTagCloseStart = closeInfo ? closeInfo.closeStart : -1;
    rawTagCloseEnd = closeInfo ? closeInfo.closeEnd : -1;
  };
  const canOpenTagAt = (lt, pos) => {
    const c1 = (lt + 1 < pos && chars[lt + 1]) || "";
    return c1 === ">" || /[A-Za-z]/.test(c1);
  };
  const advanceTo = (pos) => {
    if (fmFenceEnd !== -1 && i < fmFenceEnd) {
      if (pos <= fmFenceEnd) return null;
      i = fmFenceEnd;
      lastSig = "";
      if (isMarkupSfc && !sfcEntered) {
        ctxStack.push({ kind: "markup", tag: "__sfc_root__" });
        sfcEntered = true;
      }
    }
    let partialOpenExprStart = -1;
    while (i < pos && i < chars.length) {
      if (inRawTag) {
        if (rawTagCloseEnd === -1) {
          i = pos;
          break;
        }
        if (pos < rawTagCloseEnd) {
          i = pos;
          break;
        }
        i = rawTagCloseEnd;
        inRawTag = null;
        rawTagCloseStart = -1;
        rawTagCloseEnd = -1;
        lastSig = ">";
        continue;
      }
      const sjInfo = scriptJsxDepth > 0 ? activeScriptJsx() : null;
      if (sjInfo && sjInfo.frame.closeStart !== -1 && i >= sjInfo.frame.closeStart) {
        if (pos < sjInfo.frame.closeEnd) {
          i = pos;
          return { inOpenTag: true, exprStart: -1 };
        }
        ctxStack.length = sjInfo.idx;
        scriptJsxDepth--;
        quote = null;
        i = sjInfo.frame.closeEnd;
        lastSig = ">";
        continue;
      }
      const inScriptJsx = Boolean(sjInfo);
      const inAstroFm = fmFenceEnd !== -1 && i < fmFenceEnd;
      const effBraceExprs = inScriptJsx ? true : braceExprs;
      const effIsMarkupSfc = inScriptJsx ? false : isMarkupSfc;
      const effAllowJsx = inAstroFm ? false : (inScriptJsx ? true : (isMarkupSfc ? braceExprs : allowJsx));
      const ch = chars[i];
      if (quote) {
        if (ch === "\\") {
          if (i + 1 >= pos) break;
          const step = quotedEscLen(chars, i, rawSrc.length);
          if (i + step > pos) {
            i = pos;
            break;
          }
          i += step;
          continue;
        }
        if (quote === "`" && ch === "$") {
          if (i + 1 >= pos) break;
          if (chars[i + 1] === "{") {
            ctxStack.push({ kind: "brace", isTpl: true });
            quote = null;
            lastSig = "{";
            i += 2;
            continue;
          }
        }
        if (ch === quote || (quote !== "`" && ch === "\n")) {
          quote = null;
          lastSig = ch === "\n" ? "" : ch;
        }
        i++;
        continue;
      }
      const top = topFrame();
      if (top && top.kind === "markup") {
        if (!inScriptJsx && mustacheExprs && ch === "{" && chars[i + 1] === "{") {
          const exprClose = findBalancedDelimEndSimple(rawSrc, i, "{", "}", braceExprs, true);
          if (exprClose !== -1) {
            ctxStack.push({ kind: "brace", isTpl: false });
            lastSig = "{";
            i++;
            continue;
          }
        }
        if (effBraceExprs && ch === "{") {
          const exprClose = findBalancedDelimEndSimple(rawSrc, i, "{", "}", true, true);
          if (exprClose !== -1) {
            ctxStack.push({ kind: "brace", isTpl: false });
            lastSig = "{";
            i++;
            continue;
          }
        }
        if (ch === "<") {
          if (i + 1 === pos && i + 1 < rawSrc.length && (rawSrc[i + 1] === "/" || rawSrc[i + 1] === "!" || /[A-Za-z]/.test(rawSrc[i + 1]))) {
            return { inOpenTag: true, isAttrTag: false, exprStart: -1 };
          }
          if (rawSrc.startsWith("<!--", i)) {
            const ce = htmlCommentCloseAt(rawSrc, i);
            const cEnd = ce === -1 ? rawSrc.length : ce + 3;
            if (pos < cEnd) {
              i = pos;
              return { inOpenTag: true, exprStart: -1 };
            }
            i = cEnd;
            lastSig = ">";
            continue;
          }
          if (rawSrc[i + 1] === "!") {
            const dm = /^<![A-Za-z][^>]*>/.exec(strAt(i, Math.min(pos, i + 256)));
            if (dm && i + dm[0].length <= pos) {
              i += dm[0].length;
              lastSig = ">";
              continue;
            }
            if (/^<![A-Za-z][^>]*>/.test(rawSrc.slice(i, i + 256))) {
              return { inOpenTag: true, exprStart: -1 };
            }
          }
          const slice80 = strAt(i, Math.min(pos, i + 80));
          const closeM = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(slice80);
          if (closeM && i + closeM[0].length <= pos) {
            const ct = (closeM[1] || "").toLowerCase();
            if (!ct) {
              if (top.kind === "markup" && top.tag !== "__sfc_root__") ctxStack.pop();
            } else {
              for (let k = ctxStack.length - 1; k >= 0; k--) {
                if (ctxStack[k].kind !== "markup") break;
                if (ctxStack[k].tag === ct) {
                  ctxStack.length = k;
                  break;
                }
              }
            }
            i += closeM[0].length;
            lastSig = ">";
            continue;
          }
          if (rawSrc[i + 1] === "/" && /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.test(rawSrc.slice(i, i + 80))) {
            return { inOpenTag: true, exprStart: -1 };
          }
          // C2+R15-SEC-H1: cache the single-pass tag parse at ltIdx across sequential queries while pos advances inside the same tag.
          if (canOpenTagAt(i, pos)) {
            const tagMode = `m:${effBraceExprs ? 1 : 0}:${effIsMarkupSfc ? 1 : 0}`;
            if (!cachedOpenTag || cachedOpenTag.ltIdx !== i || cachedOpenTag.mode !== tagMode) {
              const tagRes = parseMarkupOpenTagCore(rawSrc, i, effBraceExprs, effIsMarkupSfc, {
                fullSrc: rawSrc,
                fullOffset: 0,
                preChars: chars,
                preCtx: strAt(Math.max(0, i - 32), i),
              });
              const incRange = tagRes ? null : inspectIncompleteOpenTagRange(rawSrc, i, effBraceExprs, effIsMarkupSfc);
              cachedOpenTag = { ltIdx: i, mode: tagMode, tagRes, incRange };
            }
            const tagRes = cachedOpenTag.tagRes;
            if (tagRes) {
              if (tagRes.end <= pos) {
                let enteredScriptJsx = false;
                if (!tagRes.selfClosing) {
                  const rawHtmlCaseSens = effAllowJsx || effBraceExprs || mustacheExprs;
                  if (isRawHtmlTag(tagRes, "script", rawHtmlCaseSens) || isRawHtmlTag(tagRes, "style", rawHtmlCaseSens)) {
                    enteredScriptJsx = enterScriptOrStyleTag(tagRes, rawSrc.slice(i, tagRes.end), tagRes.end, !effIsMarkupSfc);
                  } else if (effIsMarkupSfc && isRcdataHtmlTag(tagRes, rawHtmlCaseSens)) {
                    enterRcdataTag(tagRes, tagRes.end);
                  } else if (!(/^[a-z]/.test(rawSrc[i + 1] || "") && VOID_HTML_TAGS.has(tagRes.tag))) ctxStack.push({ kind: "markup", tag: tagRes.tag });
                }
                i = tagRes.end;
                cachedOpenTag = null;
                lastSig = enteredScriptJsx ? "" : ">";
                continue;
              }
              const esp = findEnclosingExprSpan(tagRes.exprSpans, pos);
              partialOpenExprStart = esp ? esp.innerStart : -1;
              return {
                inOpenTag: true,
                isAttrTag: true,
                exprStart: partialOpenExprStart,
                isMarkupSfcNonExpr: Boolean(effIsMarkupSfc && partialOpenExprStart === -1),
              };
            }
            const incRange = cachedOpenTag.incRange;
            if (incRange && pos <= incRange.failPos) {
              const esp = findEnclosingExprSpan(incRange.exprSpans, pos);
              partialOpenExprStart = esp && !esp.inSfcBracket ? esp.innerStart : -1;
              return {
                inOpenTag: true,
                isAttrTag: true,
                exprStart: partialOpenExprStart,
                isMarkupSfcNonExpr: Boolean(effIsMarkupSfc && partialOpenExprStart === -1),
              };
            }
            cachedOpenTag = null;
          } else {
            cachedOpenTag = null;
          }
        }
        i++;
        continue;
      }
      const effMinStart = sjInfo ? sjInfo.frame.bodyStart : 0;
      if (ch === "/") {
        const lbStart = Math.max(effMinStart, i - 8192);
        // C2: skipJsRegexInExpr rejects `//`, `/*`, `/>` and `</tag` from the two neighbouring characters alone; apply the
        // same test here so a closing tag does not cost a 12k-character window copy.
        const nx = (i + 1 < pos && chars[i + 1]) || "";
        const cannotBeRegex =
          i < lbStart ||
          nx === "/" ||
          nx === "*" ||
          nx === ">" ||
          (i > lbStart && chars[i - 1] === "<" && (!nx || /[A-Za-z>\s]/.test(nx)));
        let reEnd = -1;
        if (!cannotBeRegex) {
          const tsBangOpt =
            lastSig === "!"
              ? { tsBangOverride: isTsNonNullBang(chars, i, effMinStart, true, effAllowJsx, closeParenCtrl) }
              : null;
          const win = strAt(lbStart, Math.min(pos, i + 4096));
          reEnd = skipJsRegexInExpr(win, i - lbStart, lastSig, 0, true, effAllowJsx, tsBangOpt);
        }
        if (reEnd !== -1 && lbStart + reEnd <= pos) {
          i = lbStart + reEnd;
          lastSig = "/";
          continue;
        }
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        const isContract =
          ch === "'" &&
          i > effMinStart &&
          /[A-Za-z0-9]/.test(chars[i - 1]) &&
          i + 1 < pos &&
          /[A-Za-z]/.test(chars[i + 1]) &&
          !JS_TIGHT_SQ_KW_RE.test(strAt(Math.max(effMinStart, i - 24), i));
        const okTpl =
          ch !== "`" ||
          canStartBacktickAfterJsContext(rawSrc, i, strAt(Math.max(effMinStart, i - 8192), i), effAllowJsx);
        if (!isContract && okTpl) {
          quote = ch;
        }
        i++;
        continue;
      }
      if (ch === "(") {
        parenStack.push(classifyCtrlParenAt(chars, i, effMinStart, effAllowJsx, true));
        lastSig = "(";
      } else if (ch === ")") {
        const pCode = parenStack.length > 0 ? parenStack.pop() : 0;
        closeParenCtrl.set(i, pCode !== 0);
        lastSig = pCode === 1 ? "control)" : ")";
      } else if (ch === "{") {
        ctxStack.push({ kind: "brace", isTpl: false });
        lastSig = "{";
      } else if (ch === "}") {
        if (top && top.kind === "brace") {
          const popped = ctxStack.pop();
          if (popped.isTpl) {
            quote = "`";
            i++;
            continue;
          }
        }
        lastSig = "}";
      } else if (effAllowJsx && ch === "<") {
        const preSlice = strAt(Math.max(effMinStart, i - 512), i);
        if (isJsxStartAllowedAt(preSlice, preSlice.length, lastSig, 0)) {
          if (i + 1 === pos && i + 1 < rawSrc.length && (rawSrc[i + 1] === ">" || /[A-Za-z]/.test(rawSrc[i + 1]))) {
            return { inOpenTag: true, isAttrTag: false, exprStart: -1 };
          }
          if (canOpenTagAt(i, pos)) {
            const tagMode = `j:${effBraceExprs ? 1 : 0}:${effIsMarkupSfc ? 1 : 0}:${effMinStart}`;
            if (!cachedOpenTag || cachedOpenTag.ltIdx !== i || cachedOpenTag.mode !== tagMode) {
              const tagRes = parseMarkupOpenTagCore(rawSrc, i, effBraceExprs, false, {
                fullSrc: rawSrc,
                fullOffset: 0,
                minOffset: effMinStart,
                preChars: chars,
                preCtx: strAt(Math.max(effMinStart, i - 32), i),
              });
              const incRange = tagRes ? null : inspectIncompleteOpenTagRange(rawSrc, i, effBraceExprs, effIsMarkupSfc);
              cachedOpenTag = { ltIdx: i, mode: tagMode, tagRes, incRange };
            }
            const tagRes = cachedOpenTag.tagRes;
            if (tagRes) {
              if (tagRes.end <= pos) {
                let enteredScriptJsx = false;
                if (!tagRes.selfClosing) {
                  const rawHtmlCaseSens = effAllowJsx || effBraceExprs || mustacheExprs;
                  if (isRawHtmlTag(tagRes, "script", rawHtmlCaseSens) || isRawHtmlTag(tagRes, "style", rawHtmlCaseSens)) {
                    enteredScriptJsx = enterScriptOrStyleTag(tagRes, rawSrc.slice(i, tagRes.end), tagRes.end, !effIsMarkupSfc);
                  } else if (!(/^[a-z]/.test(rawSrc[i + 1] || "") && VOID_HTML_TAGS.has(tagRes.tag))) ctxStack.push({ kind: "markup", tag: tagRes.tag });
                }
                i = tagRes.end;
                cachedOpenTag = null;
                lastSig = enteredScriptJsx ? "" : ">";
                continue;
              }
              const esp = findEnclosingExprSpan(tagRes.exprSpans, pos);
              partialOpenExprStart = esp ? esp.innerStart : -1;
              return {
                inOpenTag: true,
                isAttrTag: true,
                exprStart: partialOpenExprStart,
                isMarkupSfcNonExpr: Boolean(effIsMarkupSfc && partialOpenExprStart === -1),
              };
            }
            const incRange = cachedOpenTag.incRange;
            if (incRange && pos <= incRange.failPos) {
              const esp = findEnclosingExprSpan(incRange.exprSpans, pos);
              partialOpenExprStart = esp && !esp.inSfcBracket ? esp.innerStart : -1;
              return {
                inOpenTag: true,
                isAttrTag: true,
                exprStart: partialOpenExprStart,
                isMarkupSfcNonExpr: Boolean(effIsMarkupSfc && partialOpenExprStart === -1),
              };
            }
            cachedOpenTag = null;
          } else {
            cachedOpenTag = null;
          }
        }
        lastSig = "<";
      } else if (!isWsChar(ch)) {
        lastSig = ch === ">" && i > 0 && chars[i - 1] === "=" ? "=>" : ch;
      }
      i++;
    }
    return null;
  };

  let lastPos = -1;
  let lastPartial = null;
  let classifyExprStart = -1;
  let classifyCursor = null;
  let lastClassifyPos = -1;
  let lastClassifyExpr = -1;
  let lastClassifyRes = null;
  let cachedLineStart = -1;
  let cachedAssignInfo = null;
  const classifyPartialAt = (exprStart, pos) => {
    if (exprStart === -1) return { inChildren: false, inOpenTagAttr: false };
    if (pos === lastClassifyPos && exprStart === lastClassifyExpr && lastClassifyRes) return lastClassifyRes;
    if (classifyExprStart !== exprStart || !classifyCursor || pos < classifyCursor.curPos()) {
      classifyExprStart = exprStart;
      classifyCursor = createClassifyOpenMarkupCursor(rawSrc, exprStart, rawSrc, 0, 0);
    }
    const res = classifyCursor.classifyAt(pos);
    lastClassifyExpr = exprStart;
    lastClassifyPos = pos;
    lastClassifyRes = res;
    return res;
  };
  const getLineAssignInfo = (lineStart) => {
    if (cachedLineStart === lineStart && cachedAssignInfo) return cachedAssignInfo;
    cachedLineStart = lineStart;
    let p = lineStart;
    const len = chars.length;
    while (p < len && (chars[p] === " " || chars[p] === "\t" || chars[p] === "\r" || chars[p] === "\v" || chars[p] === "\f")) p++;
    let assignEqPos = -1;
    let afterEqFirstNonWs = -1;
    const c0 = p < len ? chars[p] : "";
    if (c0 === "e" || c0 === "c" || c0 === "l" || c0 === "v" || c0 === "r") {
      const readWord = (at) => {
        if (at >= len || !/[A-Za-z_$]/.test(chars[at])) return null;
        let q = at + 1;
        while (q < len && /[A-Za-z0-9_$]/.test(chars[q])) q++;
        return { word: strAt(at, q), end: q };
      };
      const skipWs = (at) => {
        let q = at;
        while (q < len && chars[q] !== "\n" && /\s/.test(chars[q])) q++;
        return q;
      };
      let w = readWord(p);
      if (w && w.word === "export") {
        const afterExp = skipWs(w.end);
        w = afterExp > w.end ? readWord(afterExp) : null;
      }
      if (w && (w.word === "const" || w.word === "let" || w.word === "var" || w.word === "return")) {
        const afterDecl = skipWs(w.end);
        if (afterDecl > w.end) {
          const idW = readWord(afterDecl);
          if (idW) {
            const afterId = skipWs(idW.end);
            if (afterId < len && chars[afterId] === "=" && chars[afterId + 1] !== "=" && chars[afterId + 1] !== ">") {
              assignEqPos = afterId;
              afterEqFirstNonWs = skipWs(afterId + 1);
            }
          }
        }
      }
    }
    cachedAssignInfo = { assignEqPos, afterEqFirstNonWs };
    return cachedAssignInfo;
  };
  const getPartialAt = (pos) => {
    if (pos === lastPos) return lastPartial;
    if (i > pos) return null;
    lastPos = pos;
    lastPartial = advanceTo(pos);
    return lastPartial;
  };
  const isInOpenMarkup = (pos) => {
    const partial = getPartialAt(pos);
    if (partial) {
      return partial.exprStart === -1 ? false : classifyPartialAt(partial.exprStart, pos).inChildren;
    }
    const top = topFrame();
    return Boolean(!inRawTag && top && top.kind === "markup");
  };
  isInOpenMarkup.inOpenTagAttr = (pos) => {
    if (!/[A-Za-z0-9_:\]\)-]\s*=\s*$/.test(strAt(Math.max(0, pos - 64), pos))) return false;
    const partial = getPartialAt(pos);
    if (!partial || !partial.isAttrTag) return false;
    if (partial.exprStart !== -1) {
      if (!classifyPartialAt(partial.exprStart, pos).inOpenTagAttr) return false;
    }
    const { column } = offsetToLineAndColumn(rawSrc, pos);
    const lineStart = pos - (column - 1);
    const assignInfo = getLineAssignInfo(lineStart);
    return !(assignInfo.assignEqPos !== -1 && pos > assignInfo.assignEqPos && pos <= assignInfo.afterEqFirstNonWs);
  };
  isInOpenMarkup.inMarkupSfcAttrTag = (pos) => {
    const partial = getPartialAt(pos);
    return Boolean(partial && partial.isAttrTag && partial.exprStart === -1 && partial.isMarkupSfcNonExpr);
  };
  isInOpenMarkup.inCodeContext = (pos) => {
    getPartialAt(pos);
    return Boolean((inRawTag && !isRcdataRaw()) || (fmFenceEnd !== -1 && pos < fmFenceEnd) || activeScriptJsx());
  };
  isInOpenMarkup.inStyleTag = (pos) => {
    getPartialAt(pos);
    return inRawTag === "style";
  };
  isInOpenMarkup.rawTagCloseStartAt = (pos) => {
    getPartialAt(pos);
    if (inRawTag && rawTagCloseStart !== -1 && pos < rawTagCloseStart) return rawTagCloseStart;
    const sjInfo = activeScriptJsx();
    if (sjInfo && sjInfo.frame.closeStart !== -1 && pos < sjInfo.frame.closeStart) return sjInfo.frame.closeStart;
    return -1;
  };
  isInOpenMarkup.allowJsxAt = (pos) => {
    getPartialAt(pos);
    if (fmFenceEnd !== -1 && pos < fmFenceEnd) return false;
    if (inRawTag === "script") return false;
    return Boolean(activeScriptJsx()) || (!isMarkupSfc && allowJsx);
  };
  isInOpenMarkup.inJsExpr = (pos) => {
    const partial = getPartialAt(pos);
    if (partial) return partial.exprStart !== -1;
    if (inRawTag === "script" || (fmFenceEnd !== -1 && pos < fmFenceEnd) || Boolean(activeScriptJsx())) return true;
    const top = topFrame();
    return Boolean(!inRawTag && top && top.kind === "brace");
  };
  isInOpenMarkup.isScriptBodyStart = (pos) => {
    getPartialAt(pos);
    return enteredScriptBodies.has(pos);
  };
  isInOpenMarkup.rcdataCloseEndAt = (pos) => {
    getPartialAt(pos);
    if (!isRcdataRaw()) return -1;
    return rawTagCloseEnd === -1 ? rawSrc.length : rawTagCloseEnd;
  };
  return isInOpenMarkup;
}

// C4: neighbouring passes over one file (strip, string spans, inline ignores) scan the same text with the same flags; keep the
// last few results. The key holds every input the scan reads (resolved SFC flags, the raw allowJsx/isCssOnly/filePath options,
// the string-span switch); callers get copies, so a cached result is never mutated.
// ponytail: 12 most recent texts per process; a per-file context object shared by all passes would also cover repeats across passes.
const SCAN_COMMENTS_CACHE = [];
function scanCommentsPreservingLines(raw, collectTokens = false, collectStringSpans = false, options = {}) {
  const s = String(raw || "");
  if (s.length < 256 || s.length > 8_000_000) return scanCommentsPreservingLinesCore(s, collectTokens, collectStringSpans, options);
  const spansArgIsObj = Boolean(collectStringSpans) && typeof collectStringSpans === "object";
  const o = options && typeof options === "object" ? options : spansArgIsObj ? collectStringSpans : {};
  const wantSpans = spansArgIsObj ? Boolean(collectStringSpans.collectStringSpans ?? true) : Boolean(collectStringSpans);
  const f = resolveMarkupSfcFlags(o);
  const jsxArg = o.allowJsx === undefined ? "u" : o.allowJsx ? 1 : 0;
  const key = `${wantSpans ? 1 : 0}${o.isCssOnly ? 1 : 0}${f.isMarkupSfc ? 1 : 0}${f.braceExprs ? 1 : 0}${f.mustacheExprs ? 1 : 0}${jsxArg}|${String(o.filePath || "")}`;
  const hit = SCAN_COMMENTS_CACHE.findIndex((e) => e.key === key && e.s === s);
  if (hit === -1) {
    // Comment tokens never change the mask, so collect them once for the pass that asks next.
    SCAN_COMMENTS_CACHE.unshift({ key, s, res: scanCommentsPreservingLinesCore(s, true, collectStringSpans, options) });
    if (SCAN_COMMENTS_CACHE.length > 12) SCAN_COMMENTS_CACHE.pop();
  } else if (hit > 0) SCAN_COMMENTS_CACHE.unshift(SCAN_COMMENTS_CACHE.splice(hit, 1)[0]);
  const res = SCAN_COMMENTS_CACHE[0].res;
  return {
    cleaned: res.cleaned,
    tokens: collectTokens ? res.tokens.map((t) => ({ ...t })) : null,
    stringSpans: res.stringSpans ? res.stringSpans.map((p) => [p[0], p[1]]) : null,
  };
}

function scanCommentsPreservingLinesCore(raw, collectTokens = false, collectStringSpans = false, options = {}) {
  const optObj =
    options && typeof options === "object"
      ? options
      : collectStringSpans && typeof collectStringSpans === "object"
      ? collectStringSpans
      : {};
  const wantStringSpans =
    collectStringSpans && typeof collectStringSpans === "object"
      ? Boolean(collectStringSpans.collectStringSpans ?? true)
      : Boolean(collectStringSpans);
  const s = String(raw || "");
  const lowerFp = String(optObj.filePath || "").toLowerCase();
  const isCssOnlyScan = Boolean(optObj.isCssOnly) || /\.(?:css|scss|sass|less|styl|stylus)$/i.test(lowerFp);
  const sfcFlags = resolveMarkupSfcFlags(optObj);
  const isMarkupSfc = !isCssOnlyScan && sfcFlags.isMarkupSfc;
  const sfcBraceExprs = sfcFlags.braceExprs;
  const sfcMustacheExprs = sfcFlags.mustacheExprs;
  const allowFrontmatter = sfcFlags.isAstroPath || !sfcFlags.fp;
  const chars = s.split("");
  // C4: every write to `chars` goes through maskRange, so windows are sliced from `s` (maskedCharsStr) instead of re-joined.
  let masks = [];
  const strAt = (a, b) => maskedCharsStr(s, chars, masks, a, b);
  const maskRange = (a, b) => {
    maskRangePreservingLines(chars, a, b);
    const e = Math.min(b, chars.length);
    if (!masks || e <= a) return;
    if (a < 0 || (masks.length > 0 && a < masks[masks.length - 1][1])) masks = null;
    else masks.push([a, e, s.slice(a, e).replace(/[^\n]/g, " ")]);
  };
  const tokens = collectTokens ? [] : null;
  const stringSpans = wantStringSpans ? [] : null;
  let i = 0;
  let jsBoundaryStart = 0;
  const scriptBodyStarts = new Set();
  if (isMarkupSfc && allowFrontmatter) {
    const fmOpenM = /^(?:\uFEFF)?[ \t\r\n]*---(?=[ \t]*(?:\r?\n|$))/.exec(s);
    if (fmOpenM) {
      const afterOpenLine = s.indexOf("\n", fmOpenM[0].length);
      if (afterOpenLine !== -1 && findAstroFrontmatterEnd(s, afterOpenLine + 1)) {
        i = afterOpenLine + 1;
        jsBoundaryStart = i;
      }
    }
  }
  let quote = null;
  let quoteMultiline = false;
  let quoteSpanStart = -1;
  let lastSig = "";
  const templateBraceStack = [];
  const parenStack = [];
  const scanCloseParenCtrl = new Map();
  let failedCssUrlTop = null;
  let interpCloseCache = null;
  const isInOpenMarkupAt = createOpenMarkupCursor(s, chars, optObj, strAt);
  while (i < s.length) {
    if (!quote && (scriptBodyStarts.has(i) || (!isCssOnlyScan && i > 0 && s[i - 1] === ">" && isInOpenMarkupAt.isScriptBodyStart(i)))) {
      jsBoundaryStart = i;
      parenStack.length = 0;
      lastSig = "";
    }
    if (!quote && isMarkupSfc && i > 0 && s[i - 1] === ">") {
      const rcEnd = isInOpenMarkupAt.rcdataCloseEndAt(i);
      if (rcEnd !== -1) {
        i = rcEnd;
        lastSig = ">";
        continue;
      }
    }
    const ch = s[i];
    if (!quote) {
      // C4: a plain character matches none of the branches below; it only updates lastSig.
      const cc = s.charCodeAt(i);
      if (cc >= 128 || SCAN_COMMENTS_SPECIAL[cc] === 0) {
        if (!isWsChar(ch)) lastSig = ch;
        i++;
        continue;
      }
    }
    const next = i + 1 < s.length ? s[i + 1] : "";
    if (quote) {
      if ((!quoteMultiline || quote === "`") && ch === "\\" && i + 1 < s.length) {
        i += quotedEscLen(s, i, s.length);
        continue;
      }
      if (quote === "`" && ch === "$" && next === "{") {
        if (stringSpans && quoteSpanStart !== -1) {
          stringSpans.push([quoteSpanStart, i]);
        }
        quoteSpanStart = -1;
        templateBraceStack.push(0);
        quote = null;
        quoteMultiline = false;
        lastSig = "{";
        i += 2;
        continue;
      }
      if (ch === quote || (!quoteMultiline && ch === "\n")) {
        if (stringSpans && quoteSpanStart !== -1 && ch === quote) {
          stringSpans.push([quoteSpanStart, i + 1]);
        }
        quote = null;
        quoteMultiline = false;
        quoteSpanStart = -1;
        if (ch !== "\n") lastSig = ch;
      }
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length && (next === "'" || next === '"' || next === "`" || next === "\\" || next === "/")) {
      lastSig = next;
      i += 2;
      continue;
    }
    if (ch === "'") {
      if (isInOpenMarkupAt(i)) {
        lastSig = ch;
        i++;
        continue;
      }
      // Avoid treating contractions/apostrophes in prose (e.g., "Don't", "Users' settings", "The '90s") as single-quoted strings.
      const prev = i > 0 ? s[i - 1] : "";
      const prevWord = s.slice(Math.max(0, i - 24), i);
      const kwM =
        /(?:^|[^\w$])(return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do|export|import|from|extends|is|infer|as|satisfies|keyof)\s*$/.exec(
          prevWord
        );
      const isJsKeywordBefore = Boolean(kwM);
      const eolIdx = s.indexOf("\n", i + 1);
      const lineStartIdx = s.lastIndexOf("\n", i - 1) + 1;
      const lineBeforeQuote = s.slice(lineStartIdx, i);
      const restOfLine = s.slice(i + 1, eolIdx === -1 ? s.length : eolIdx);
      const hasTagTextEqBefore = () => {
        if (lastSig !== "=") return false;
        let k = i - 1;
        while (k >= 0 && /\s/.test(s[k])) k--;
        if (k < 0 || s[k] !== "=") return false;
        k--;
        let bDepth = 0;
        let declBuf = "";
        while (k >= 0 && k >= i - 600) {
          const c = s[k];
          if (c === "}") { bDepth++; k--; continue; }
          if (c === "{") {
            if (bDepth === 0) return false;
            bDepth--;
            k--;
            continue;
          }
          if (bDepth === 0) {
            if (c === "<" || c === ";") return false;
            if (c === "=") return false;
            if (c === ">") {
              if (k > 0 && (s[k - 1] === "=" || s[k - 1] === "-")) {
                return false;
              }
              return !/\b(?:const|let|var)\b/.test(declBuf);
            }
            declBuf = c + declBuf;
          }
          k--;
        }
        return false;
      };
      const inTagTextEq = hasTagTextEqBefore();
      const isStrictJsKw =
        Boolean(kwM) &&
        /^(?:return|throw|typeof|void|delete|yield|await|export|import)$/.test(kwM[1]);
      const isInMarkupProse = isInOpenMarkupAt(i);
      const isPureCodeOrCss =
        isCssOnlyScan ||
        /\.(?:css|scss|sass|less|js|mjs|cjs|ts|mts|cts|jsx|tsx)$/i.test(lowerFp) ||
        Boolean(isInOpenMarkupAt.inCodeContext?.(i)) ||
        (wantStringSpans && !isInMarkupProse);
      const isJsGtOp =
        lastSig === ">" &&
        !isInMarkupProse &&
        !isCssOnlyScan &&
        !(isMarkupSfc && isInOpenMarkupAt.inStyleTag?.(i)) &&
        (!isMarkupSfc || jsBoundaryStart > 0 || Boolean(isInOpenMarkupAt.inJsExpr?.(i))) &&
        !/<\/?[A-Za-z][^>\n]*>\s*$|<>\s*$/.test(lineBeforeQuote);
      const isJsValueContext =
        isJsKeywordBefore ||
        lastSig === "" ||
        isJsGtOp ||
        /[([,:;?+&|!{<]/.test(lastSig) ||
        /=>\s*$/.test(prevWord) ||
        (lastSig === "=" && !inTagTextEq);
      const findJsQuoteCloseWithCont = (srcText, startIdx, qCh) => {
        for (let k = startIdx + 1; k < srcText.length; k++) {
          if (srcText[k] === "\\" && k + 1 < srcText.length) {
            k += quotedEscLen(srcText, k, srcText.length) - 1;
            continue;
          }
          if (srcText[k] === qCh) return k;
          if (srcText[k] === "\n") return -1;
        }
        return -1;
      };
      let hasClosingQuoteOnLine = false;
      for (let rq = 0; rq < restOfLine.length; rq++) {
        if (restOfLine[rq] === "\\" && rq + 1 < restOfLine.length) {
          rq++;
          continue;
        }
        if (restOfLine[rq] === "'") {
          const rPrev = rq > 0 ? restOfLine[rq - 1] : "";
          const rPrev2 = rq > 1 ? restOfLine[rq - 2] : "";
          const rNext = restOfLine[rq + 1] || "";
          const between = restOfLine.slice(0, rq);
          const afterQ = restOfLine.slice(rq + 1, rq + 16);
          const isOtherLeadingContraction =
            !isPureCodeOrCss &&
            (rq === 0 || /[\s>([]/.test(rPrev)) &&
            /^(?:\d{2}s?\b|(?:tis|twas|twill|twere|em|til|bout|round|cause)\b)/i.test(afterQ) &&
            !/^(?:\d{2}s?|[a-z]+)'/i.test(afterQ);
          const isProseTailApostrophe =
            !isPureCodeOrCss &&
            !isJsValueContext &&
            !/[=([,:;?+&|!{]\s*$/.test(lineBeforeQuote) &&
            (/[sSnN]/.test(rPrev) && /[A-Za-z0-9]/.test(rPrev2) || ((rPrev === "n" || rPrev === "N") && rPrev2 === "'")) &&
            (rNext === "" || /[\s<.,;:!?)\]}"]/.test(rNext));
          const allowMarkupCharsInQuote =
            !isInMarkupProse &&
            (isPureCodeOrCss ||
              isStrictJsKw ||
              (isJsKeywordBefore && !/=\s*$/.test(between) && !/<\s*\/?[A-Za-z][^>]*$/.test(between)) ||
              isJsGtOp ||
              /[([,:;?+&|!{<]/.test(lastSig) ||
              /=>\s*$/.test(prevWord) ||
              (lastSig === "=" && !inTagTextEq));
          if (
            (isPureCodeOrCss || !(/[A-Za-z]/.test(rPrev) && /[A-Za-z]/.test(rNext))) &&
            !isOtherLeadingContraction &&
            !isProseTailApostrophe &&
            (allowMarkupCharsInQuote || (!/[<>]/.test(between) && !/=\s*$/.test(between)))
          ) {
            hasClosingQuoteOnLine = true;
            break;
          }
        }
      }
      if (!hasClosingQuoteOnLine && (isPureCodeOrCss || isJsValueContext) && /(?<!\\)(?:\\\\)*\\\r?$/.test(restOfLine)) {
        hasClosingQuoteOnLine = findJsQuoteCloseWithCont(s, i, "'") !== -1;
      }
      const inTagTextEqFinal =
        inTagTextEq && !hasClosingQuoteOnLine;
      const effJsValueContext =
        isPureCodeOrCss ||
        (isJsKeywordBefore && hasClosingQuoteOnLine) ||
        lastSig === "" ||
        isJsGtOp ||
        /[([,:;?+&|!{<]/.test(lastSig) ||
        /=>\s*$/.test(prevWord) ||
        (lastSig === "=" && !inTagTextEqFinal);
      const nextWordSlice = s.slice(i + 1, i + 16);
      const isLeadingContraction =
        !isPureCodeOrCss &&
        !effJsValueContext &&
        !hasClosingQuoteOnLine &&
        (prev === "" || /[\s>([]/.test(prev)) &&
        /^(?:\d{2}s?\b|(?:tis|twas|twill|twere|em|til|bout|round|cause)\b)/i.test(nextWordSlice) &&
        !/^(?:\d{2}s?|[a-z]+)'/i.test(nextWordSlice);
      if (
        (!isPureCodeOrCss &&
          !isJsKeywordBefore &&
          /[A-Za-z0-9]/.test(prev) &&
          (/[A-Za-z]/.test(next) || /[\s<.,!?;:)\]}]/.test(next) || next === "")) ||
        isLeadingContraction
      ) {
        lastSig = ch;
        i++;
        continue;
      }
      quote = ch;
      quoteMultiline = lastSig === "=" && (isInOpenMarkupAt.inOpenTagAttr(i) || isHtmlAttrAssign(chars, i));
      quoteSpanStart = !wantStringSpans || quoteMultiline || hasClosingQuoteOnLine ? i : -1;
      i++;
      continue;
    }
    if (ch === '"') {
      if (isInOpenMarkupAt(i)) {
        lastSig = ch;
        i++;
        continue;
      }
      quote = ch;
      quoteMultiline = lastSig === "=" && (isInOpenMarkupAt.inOpenTagAttr(i) || isHtmlAttrAssign(chars, i));
      if (wantStringSpans) {
        let closesSoon = quoteMultiline;
        if (!closesSoon) {
          for (let k = i + 1; k < s.length; k++) {
            if (s[k] === "\\" && k + 1 < s.length) {
              k += quotedEscLen(s, k, s.length) - 1;
              continue;
            }
            if (s[k] === '"') { closesSoon = true; break; }
            if (s[k] === "\n") break;
          }
        }
        quoteSpanStart = closesSoon ? i : -1;
      }
      i++;
      continue;
    }
    if (ch === "`") {
      const allowJsxAtBt =
        optObj.allowJsx !== undefined
          ? Boolean(optObj.allowJsx)
          : typeof isInOpenMarkupAt.allowJsxAt === "function"
          ? isInOpenMarkupAt.allowJsxAt(i)
          : !isNonJsxPath(optObj.filePath);
      if (canStartJsTemplateLiteral(s, i, strAt(Math.max(jsBoundaryStart, i - 8192), i), isInOpenMarkupAt(i), allowJsxAtBt)) {
        quote = ch;
        quoteMultiline = true;
        quoteSpanStart = wantStringSpans ? i : -1;
      } else {
        lastSig = ch;
      }
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      if (isInOpenMarkupAt(i) || isInOpenMarkupAt.inMarkupSfcAttrTag(i)) {
        lastSig = "*";
        i += 2;
        continue;
      }
      const rawLimit = isInOpenMarkupAt.rawTagCloseStartAt ? isInOpenMarkupAt.rawTagCloseStartAt(i) : -1;
      const end = s.indexOf("*/", i + 2);
      const closedInRange = end !== -1 && (rawLimit === -1 || end + 2 <= rawLimit);
      const stop = closedInRange ? end + 2 : rawLimit !== -1 ? rawLimit : s.length;
      if (collectTokens && closedInRange) {
        tokens.push({ kind: "block", text: s.slice(i, stop), start: i, end: stop });
      }
      maskRange(i, stop);
      i = stop;
      continue;
    }
    if (ch === "<" && s.startsWith("<!--", i)) {
      const isNonMarkupCodeFile = isCssOnlyScan || /\.(?:[cm]?[jt]s)$/i.test(lowerFp);
      const looksLikeJsLtNotDec =
        /[A-Za-z0-9_$)\]]/.test(lastSig) &&
        (/^\s*[A-Za-z_$]/.test(s.slice(i + 4, i + 24)) || htmlCommentCloseAt(s, i) === -1);
      const canStartHtmlComment =
        !isNonMarkupCodeFile &&
        (isInOpenMarkupAt(i) ||
          (!isMarkupSfc &&
            !lowerFp &&
            !isInOpenMarkupAt.inCodeContext(i) &&
            (lastSig === "" || lastSig === ">" || !looksLikeJsLtNotDec)));
      if (canStartHtmlComment) {
        const end = htmlCommentCloseAt(s, i);
        const stop = end === -1 ? s.length : end + 3;
        if (collectTokens && end !== -1) {
          tokens.push({ kind: "html", text: s.slice(i, stop), start: i, end: stop });
        }
        maskRange(i, stop);
        i = stop;
        continue;
      }
    }
    if (isMarkupSfc && ch === "<" && /^<script(?=[\s/>])/i.test(s.slice(i, i + 10)) && isInOpenMarkupAt(i)) {
      const scTag = parseMarkupOpenTagCore(s, i, sfcBraceExprs, true);
      const isRealRawScript =
        Boolean(scTag && !scTag.selfClosing) &&
        (sfcBraceExprs || sfcMustacheExprs ? scTag.rawTag === "script" : scTag.tag === "script");
      if (isRealRawScript) {
        if (scTag.exprSpans.length === 0) {
          i = scTag.end;
          jsBoundaryStart = scTag.end;
          lastSig = "";
          continue;
        }
        scriptBodyStarts.add(scTag.end);
      }
    }
    if ((ch === "u" || ch === "U") && /^url\(/i.test(s.slice(i, i + 4)) && (i === 0 || /[:\s,([\n]/.test(s[i - 1]))) {
      const beforeUrl = s.slice(Math.max(0, i - 16), i);
      if (!/(?:^|[^\w$])new\s+$/.test(beforeUrl)) {
        let k = i + 4;
        while (k < s.length && /\s/.test(s[k])) k++;
        if (k < s.length && s[k] !== '"' && s[k] !== "'" && s[k] !== ")") {
          let j = k;
          let validCssUrl = true;
          let segStart = k;
          let topRanges = null;
          let scannedTopChars = 0;
          while (j < s.length && s[j] !== ")" && !/\s/.test(s[j])) {
            if (failedCssUrlTop && failedCssUrlTop[j]) {
              validCssUrl = false;
              break;
            }
            if ((s[j] === "#" || s[j] === "$") && s[j + 1] === "{") {
              scannedTopChars += j - segStart + 1;
              if (!topRanges) topRanges = [];
              topRanges.push(segStart, j + 1);
              const openBraceIdx = j + 1;
              let nextJp = interpCloseCache ? interpCloseCache.get(openBraceIdx) : undefined;
              if (nextJp === undefined) {
                const stack = [openBraceIdx];
                const popped = [];
                let iq = null;
                let jp = j + 2;
                while (jp < s.length && stack.length > 0) {
                  const uc = s[jp];
                  if (iq) {
                    if (uc === "\\" && jp + 1 < s.length) jp += quotedEscLen(s, jp, s.length);
                    else {
                      if (uc === iq || (iq !== "`" && uc === "\n")) iq = null;
                      jp++;
                    }
                    continue;
                  }
                  if (uc === '"' || uc === "'" || uc === "`") iq = uc;
                  else if (uc === "{") stack.push(jp);
                  else if (uc === "}") {
                    const matchedOpen = stack.pop();
                    popped.push(matchedOpen, jp + 1);
                  }
                  jp++;
                }
                nextJp = stack.length === 0 ? jp : -1;
                if (nextJp === -1 || jp - (j + 2) > 64) {
                  if (!interpCloseCache) interpCloseCache = new Map();
                  for (let pi = 0; pi < popped.length; pi += 2) {
                    interpCloseCache.set(popped[pi], popped[pi + 1]);
                  }
                  for (const unclosedOpen of stack) {
                    interpCloseCache.set(unclosedOpen, -1);
                  }
                }
              }
              if (nextJp === -1) {
                validCssUrl = false;
                break;
              }
              j = nextJp;
              segStart = j;
              continue;
            }
            if (s.startsWith("/*", j) || s[j] === "{" || s[j] === "}" || s[j] === '"' || s[j] === "'") {
              validCssUrl = false;
              break;
            }
            j++;
          }
          const topEnd = j;
          if (topEnd > segStart) {
            scannedTopChars += topEnd - segStart;
          }
          while (validCssUrl && j < s.length && /\s/.test(s[j])) j++;
          if (validCssUrl && j < s.length && s[j] === ")") {
            i = j + 1;
            lastSig = ")";
            continue;
          }
          // In a stylesheet, white space or a comment opener inside an unquoted url() starts no comment: the browser reads on
          // to the ")", so the `//` of `url(/* note */ //cdn…)` must not hide the rest of the line.
          const badUrl = isCssOnlyScan ? /^[^"'(){};\\\n]*\)/.exec(s.slice(k, k + 2048)) : null;
          if (badUrl) {
            i = k + badUrl[0].length;
            lastSig = ")";
            continue;
          }
          if (scannedTopChars > 0 && (failedCssUrlTop || scannedTopChars >= 64)) {
            if (!failedCssUrlTop) failedCssUrlTop = new Uint8Array(s.length);
            if (topRanges) {
              for (let ri = 0; ri < topRanges.length; ri += 2) {
                failedCssUrlTop.fill(1, topRanges[ri], topRanges[ri + 1]);
              }
            }
            if (topEnd > segStart) {
              failedCssUrlTop.fill(1, segStart, topEnd);
            }
          }
        }
      }
    }
    if (ch === "/" && next === "/") {
      const prev = i === 0 ? "\n" : s[i - 1];
      const beforeColon = s.slice(Math.max(0, i - 32), i);
      const isStyleFile = isCssOnlyScan || /\.(?:css|scss|sass|less|styl|stylus)$/i.test(String(optObj.filePath || ""));
      const schemeMatch =
        prev === ":"
          ? /(?:^|[^a-zA-Z0-9_$-])((?:https?|ftp|sftp|ftps|file|ws|wss|mailto|data|blob|chrome(?:-extension)?|moz-extension|edge|safari|about|app|vscode|capacitor|tauri|ionic|s3|gs|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|ssh|git|npm|yarn|pnpm|docker|oci|ircs?|ldaps?)):$/i.exec(
              beforeColon
            )
          : null;
      let inSchemeUrlCtx = false;
      if (schemeMatch) {
        const schemeStart = i - (schemeMatch[1].length + 1);
        let eqIdx = schemeStart - 1;
        while (eqIdx >= 0 && (chars[eqIdx] === " " || chars[eqIdx] === "\t")) eqIdx--;
        const inHtmlAttrScheme =
          eqIdx >= 0 && chars[eqIdx] === "=" && (isInOpenMarkupAt.inOpenTagAttr(eqIdx + 1) || isHtmlAttrAssign(chars, eqIdx + 1));
        const inCssCustomPropScheme = /--[a-zA-Z0-9_-]+\s*:\s*$/.test(s.slice(Math.max(0, schemeStart - 64), schemeStart));
        inSchemeUrlCtx = inHtmlAttrScheme || isStyleFile || inCssCustomPropScheme;
      }
      const isSchemeUrl = Boolean(schemeMatch) && inSchemeUrlCtx && i + 2 < s.length && /[A-Za-z0-9/[._~-]/.test(s[i + 2]);
      const isProtoUrlAfterEq =
        prev === "=" &&
        /^\/\/(?:[A-Za-z0-9._-]+\/|(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+|localhost)(?::\d+)?(?=[/?#\s>]|$))/i.test(
          s.slice(i, i + 96)
        ) &&
        (isInOpenMarkupAt.inOpenTagAttr(i) || isHtmlAttrAssign(chars, i));
      if (!isSchemeUrl && !isProtoUrlAfterEq) {
        if (isInOpenMarkupAt(i) || isInOpenMarkupAt.inMarkupSfcAttrTag(i)) {
          lastSig = "/";
          i += 2;
          continue;
        }
        const end = s.indexOf("\n", i + 2);
        let stop = end === -1 ? s.length : end;
        const rawCloseStart = isInOpenMarkupAt.rawTagCloseStartAt?.(i) ?? -1;
        if (rawCloseStart !== -1 && rawCloseStart < stop) {
          stop = rawCloseStart;
        }
        if (collectTokens) {
          tokens.push({ kind: "line", text: s.slice(i, stop).replace(/\r$/, ""), start: i, end: stop });
        }
        maskRange(i, stop);
        i = stop;
        continue;
      }
    }
    const isCandidateSlash =
      ch === "/" &&
      next !== "/" &&
      next !== "*" &&
      next !== ">" &&
      (i === 0 || s[i - 1] !== "<" || (next !== "" && !/[A-Za-z>\s]/.test(next))) &&
      !isCssOnlyScan;
    let inSfcStyleBlock = false;
    let isUnambiguousJsRegexStart = false;
    let shouldScanJsRegex = false;
    let allowJsxAtSlash = true;
    if (isCandidateSlash) {
      inSfcStyleBlock = Boolean(isMarkupSfc && isInOpenMarkupAt.inStyleTag?.(i));
      if (!inSfcStyleBlock && !isInOpenMarkupAt(i) && !isInOpenMarkupAt.inMarkupSfcAttrTag(i)) {
        let kwEnd = i - 1;
        while (kwEnd >= jsBoundaryStart && /\s/.test(chars[kwEnd])) kwEnd--;
        const cleanLookback =
          kwEnd >= jsBoundaryStart ? strAt(Math.max(jsBoundaryStart, kwEnd - 32), kwEnd + 1) : "";
        const isPostfixIncDec = (lastSig === "+" || lastSig === "-") && /(?:\+\+|--)$/.test(cleanLookback);
        const isCssColorAlpha =
          lastSig === "%" &&
          (/(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix)\s*\([^;{}]*$/i.test(s.slice(Math.max(0, i - 64), i)) ||
            /\d(?:\.\d+)?%\s*$/.test(s.slice(Math.max(0, i - 32), i)));
        allowJsxAtSlash =
          lastSig === "!" || lastSig === ">"
            ? optObj.allowJsx !== undefined
              ? Boolean(optObj.allowJsx)
              : typeof isInOpenMarkupAt.allowJsxAt === "function"
              ? isInOpenMarkupAt.allowJsxAt(i)
              : !isNonJsxPath(optObj.filePath)
            : true;
        const isTsBang =
          lastSig === "!" &&
          isTsNonNullBang(chars, i, jsBoundaryStart, true, allowJsxAtSlash, scanCloseParenCtrl);
        const isJsxGt = (() => {
          if (!allowJsxAtSlash || lastSig !== ">" || kwEnd < jsBoundaryStart) return false;
          const gtSlice = strAt(Math.max(jsBoundaryStart, kwEnd - 127), kwEnd + 1);
          return isJsxTagCloseGt(gtSlice, gtSlice.length - 1, 0);
        })();
        const isJsColonRegexStart =
          lastSig === ":" &&
          (!isMarkupSfc || jsBoundaryStart > 0 || Boolean(isInOpenMarkupAt.inJsExpr?.(i)));
        const kwRegexStartM =
          /(?:^|[^\w$.])(return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.exec(cleanLookback);
        let hasDotBeforeKw = false;
        if (kwRegexStartM) {
          let dotChk = kwEnd - kwRegexStartM[1].length;
          while (dotChk >= jsBoundaryStart && /\s/.test(chars[dotChk])) dotChk--;
          hasDotBeforeKw = dotChk >= jsBoundaryStart && (chars[dotChk] === "." || chars[dotChk] === "#");
        }
        isUnambiguousJsRegexStart =
          lastSig === "control)" ||
          lastSig === "=>" ||
          isJsColonRegexStart ||
          (!isTsBang && !isJsxGt && lastSig.length === 1 && /[=([,?+&|!~*%^<>]/.test(lastSig)) ||
          ((lastSig === "+" || lastSig === "-") && !isPostfixIncDec) ||
          (Boolean(kwRegexStartM) && !hasDotBeforeKw) ||
          /=>$/.test(cleanLookback);
        shouldScanJsRegex =
          !isPostfixIncDec &&
          !isCssColorAlpha &&
          (isUnambiguousJsRegexStart || lastSig === "" || /[;:{}]/.test(lastSig));
      }
    }
    if (shouldScanJsRegex) {
      // Scan single-line JS regex literals so `/\`/` or `/'/` do not open multiline string state.
      const regexCand = scanJsRegexBodyMemoized(s, i, allowJsxAtSlash, true);
      if (regexCand) {
        const j = regexCand.closeSlash;
        const lineEnd = regexCand.lineEnd;
        const sawHtmlCommentStart = regexCand.sawHtmlCommentStart;
        const sawHtmlCommentEnd = regexCand.sawHtmlCommentEnd;
        const candBody = s.slice(i + 1, j);
        const restAfterSlash = s.slice(j + 1, lineEnd);
        const isKnownJsCodeCtx =
          !isCssOnlyScan &&
          !inSfcStyleBlock &&
          !isInOpenMarkupAt.inStyleTag?.(i) &&
          (/\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i.test(lowerFp) ||
            Boolean(isInOpenMarkupAt.inCodeContext?.(i)) ||
            (isMarkupSfc && Boolean(isInOpenMarkupAt.inJsExpr?.(i))));
        let hasUnclosedJsInCand = false;
        {
          let cbBrace = 0;
          let cbQuote = null;
          let cbTopQuote = null;
          let sawCssDelim = false;
          let cbInClass = false;
          for (let cp = 0; cp < candBody.length; cp++) {
            const cc = candBody[cp];
            if (cbQuote) {
              if (cc === "\\" && cp + 1 < candBody.length) {
                cp++;
                continue;
              }
              if (cc === cbQuote) cbQuote = null;
              continue;
            }
            if (cbTopQuote) {
              if (cc === "\\" && cp + 1 < candBody.length) {
                cp++;
                continue;
              }
              if (cc === cbTopQuote) cbTopQuote = null;
              continue;
            }
            if (cc === "\\" && cp + 1 < candBody.length) {
              cp++;
              continue;
            }
            if (cbBrace === 0) {
              if (cc === "[") cbInClass = true;
              else if (cc === "]" && cbInClass) cbInClass = false;
              else if (!isUnambiguousJsRegexStart && !isKnownJsCodeCtx && !cbInClass && (cc === ";" || cc === ":")) sawCssDelim = true;
              else if (!isUnambiguousJsRegexStart && !isKnownJsCodeCtx && !cbInClass && sawCssDelim && (cc === '"' || cc === "'")) cbTopQuote = cc;
              else if (!isUnambiguousJsRegexStart && !isKnownJsCodeCtx && !cbInClass && cc === "{" && !/^\{\d+(?:,\d*)?\}/.test(candBody.slice(cp))) {
                cbBrace++;
              }
            } else {
              if (cc === '"' || cc === "'" || cc === "`") cbQuote = cc;
              else if (cc === "{") cbBrace++;
              else if (cc === "}") cbBrace--;
            }
          }
          let isLikelyUnclosedCssQuote = false;
          if (cbTopQuote !== null && restAfterSlash.includes(cbTopQuote)) {
            const afterFlagsRest = restAfterSlash.replace(/^[dgimsuvy]+(?![A-Za-z0-9_$])/, "");
            const looksLikeJsRegexCont = /^\s*(?:\.[A-Za-z_$]|&&|\|\||\?\?|[;,)\]}]|\/\/|\/\*|$)/.test(afterFlagsRest);
            let qCount = 0;
            for (let ri = 0; ri < afterFlagsRest.length; ri++) {
              const rc2 = afterFlagsRest[ri];
              if (rc2 === "\\" && ri + 1 < afterFlagsRest.length) {
                ri++;
                continue;
              }
              if (qCount % 2 === 0 && rc2 === "/" && (afterFlagsRest[ri + 1] === "/" || afterFlagsRest[ri + 1] === "*")) break;
              if (rc2 === cbTopQuote) qCount++;
            }
            isLikelyUnclosedCssQuote = !(looksLikeJsRegexCont && qCount % 2 === 0);
          }
          if (
            cbQuote !== null ||
            isLikelyUnclosedCssQuote ||
            (cbBrace > 0 && restAfterSlash.indexOf("}") !== -1 && (lastSig === "}" || (i > 0 && s[i - 1] === ">")))
          ) {
            hasUnclosedJsInCand = true;
          }
        }
        const openAttrQ = !isUnambiguousJsRegexStart ? findOpenHtmlAttrQuote(candBody) : null;
        const attrQClose = openAttrQ ? restAfterSlash.indexOf(openAttrQ) : -1;
        let isHtmlAttrUrlSlash = false;
        if (
          openAttrQ !== null &&
          attrQClose !== -1 &&
          (restAfterSlash.indexOf(">", attrQClose + 1) !== -1 ||
            /^\s*\}?(?:\s+[A-Za-z_:]|\s*$)/.test(restAfterSlash.slice(attrQClose + 1)))
        ) {
          const afterFlagsAttr = restAfterSlash.replace(/^[dgimsuvy]+(?![A-Za-z0-9_$])/, "");
          const looksLikeJsRegexTail = /^\s*(?:\.[A-Za-z_$]|&&|\|\||\?\?|[;,)\]}]|\/\/|\/\*|$)/.test(afterFlagsAttr);
          let aqCount = 0;
          for (let ri = 0; ri < afterFlagsAttr.length; ri++) {
            const rc2 = afterFlagsAttr[ri];
            if (rc2 === "\\" && ri + 1 < afterFlagsAttr.length) {
              ri++;
              continue;
            }
            if (aqCount % 2 === 0 && rc2 === "/" && (afterFlagsAttr[ri + 1] === "/" || afterFlagsAttr[ri + 1] === "*")) break;
            if (rc2 === openAttrQ) aqCount++;
          }
          isHtmlAttrUrlSlash = !(looksLikeJsRegexTail && aqCount % 2 === 0);
        }
        const allHtmlComments = sawHtmlCommentStart && sawHtmlCommentEnd ? [...candBody.matchAll(/<!--([\s\S]*?)-->/g)] : [];
        const looksLikeHtmlCommentRegex =
          allHtmlComments.length > 0 &&
          allHtmlComments.every((cm) => /(?:\.[*+?]|\\[sSwWdDbB]|\[\^)/.test(cm[1]) && !/<[A-Za-z]/.test(cm[1]));
        const isEnclosedHtmlComment = sawHtmlCommentStart && sawHtmlCommentEnd && !looksLikeHtmlCommentRegex;
        const remCommentEnd =
          !isUnambiguousJsRegexStart && sawHtmlCommentStart && !sawHtmlCommentEnd ? s.indexOf("-->", j + 1) : -1;
        const rejectedByContext =
          hasUnclosedJsInCand ||
          isHtmlAttrUrlSlash ||
          (!isUnambiguousJsRegexStart &&
            (isEnclosedHtmlComment ||
              (sawHtmlCommentStart &&
                !sawHtmlCommentEnd &&
                remCommentEnd !== -1 &&
                remCommentEnd < lineEnd &&
                !s.slice(j + 1, remCommentEnd).includes("<!--"))));
        if (!rejectedByContext) {
          i = regexCand.end;
          lastSig = "/";
          continue;
        }
      }
    }
    if (ch === "(" && !isCssOnlyScan && !isInOpenMarkupAt(i) && !isInOpenMarkupAt.inMarkupSfcAttrTag(i) && !isInOpenMarkupAt.inStyleTag?.(i)) {
      parenStack.push(classifyCtrlParenAt(chars, i, jsBoundaryStart, true, true));
      lastSig = "(";
      i++;
      continue;
    }
    if (ch === ")" && !isCssOnlyScan && !isInOpenMarkupAt(i) && !isInOpenMarkupAt.inMarkupSfcAttrTag(i) && !isInOpenMarkupAt.inStyleTag?.(i)) {
      const pCode = parenStack.length > 0 ? parenStack.pop() : 0;
      scanCloseParenCtrl.set(i, pCode !== 0);
      lastSig = pCode === 1 ? "control)" : ")";
      i++;
      continue;
    }
    if (ch === "{" && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1]++;
    } else if (ch === "}" && templateBraceStack.length > 0) {
      if (templateBraceStack[templateBraceStack.length - 1] === 0) {
        templateBraceStack.pop();
        quote = "`";
        quoteMultiline = true;
        quoteSpanStart = i + 1;
        lastSig = "`";
        i++;
        continue;
      }
      templateBraceStack[templateBraceStack.length - 1]--;
    }
    if (!isWsChar(ch)) {
      lastSig = ch === ">" && i > 0 && chars[i - 1] === "=" ? "=>" : ch;
    }
    i++;
  }
  return { cleaned: strAt(0, s.length), tokens, stringSpans };
}

export function stripCommentsPreservingLines(raw, options = {}) {
  return scanCommentsPreservingLines(raw, false, false, options).cleaned;
}

export function computeJsOuterStringSpans(raw, options = {}) {
  return scanCommentsPreservingLines(raw, false, true, options).stringSpans || [];
}

export function hasSortedSpanAt(spans, idx) {
  if (!spans || spans.length === 0) return false;
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const sp = spans[mid];
    const ss = Array.isArray(sp) ? sp[0] : sp.start;
    const se = Array.isArray(sp) ? sp[1] : sp.end;
    if (idx < ss) hi = mid - 1;
    else if (idx >= se) lo = mid + 1;
    else return true;
  }
  return false;
}

export function mergeSortedSpans(spans) {
  if (!Array.isArray(spans) || spans.length === 0) return [];
  const pairs = [];
  for (const sp of spans) {
    if (!sp) continue;
    const s = Array.isArray(sp) ? sp[0] : sp.start;
    const e = Array.isArray(sp) ? sp[1] : sp.end;
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) pairs.push([s, e]);
  }
  if (pairs.length <= 1) return pairs;
  let alreadySorted = true;
  for (let k = 1; k < pairs.length; k++) {
    if (pairs[k][0] < pairs[k - 1][1] || (pairs[k][0] === pairs[k - 1][0] && pairs[k][1] < pairs[k - 1][1])) {
      alreadySorted = false;
      break;
    }
  }
  if (!alreadySorted) pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [pairs[0].slice()];
  for (let k = 1; k < pairs.length; k++) {
    const cur = pairs[k];
    const prev = merged[merged.length - 1];
    if (cur[0] <= prev[1]) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

function _getOpenTagLookup(markupCtx) {
  if (!markupCtx || !Array.isArray(markupCtx.openTags) || markupCtx.openTags.length === 0) return null;
  let cache = markupCtx.__openTagLookup;
  if (!cache || cache.len !== markupCtx.openTags.length) {
    const sorted = [...markupCtx.openTags].sort((a, b) => a.start - b.start || b.end - a.end);
    const parent = new Int32Array(sorted.length);
    const stk = [];
    let partialOverlap = false;
    for (let k = 0; k < sorted.length; k++) {
      const t = sorted[k];
      while (stk.length > 0 && sorted[stk[stk.length - 1]].end <= t.start) stk.pop();
      const pIdx = stk.length > 0 ? stk[stk.length - 1] : -1;
      if (pIdx !== -1 && t.end > sorted[pIdx].end) partialOverlap = true;
      parent[k] = pIdx;
      stk.push(k);
    }
    cache = { len: markupCtx.openTags.length, sorted, parent, partialOverlap };
    markupCtx.__openTagLookup = cache;
  }
  return cache;
}

function findInnermostOpenTagAt(markupCtx, idx) {
  const cache = _getOpenTagLookup(markupCtx);
  if (!cache) return null;
  if (cache.partialOverlap) {
    let best = null;
    for (const t of cache.sorted) {
      if (t.start < idx && idx < t.end && (!best || t.end - t.start < best.end - best.start)) best = t;
    }
    return best ? { cache, k: -1, tag: best } : null;
  }
  const { sorted, parent } = cache;
  let lo = 0;
  let hi = sorted.length - 1;
  let k = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].start < idx) {
      k = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  while (k !== -1 && idx >= sorted[k].end) k = parent[k];
  return k !== -1 ? { cache, k, tag: sorted[k] } : null;
}

const CLOSE_SCOPE_CACHE = new Map();
const MAX_CLOSE_SCAN_STEPS = 200_000;

const CLOSE_TAG_MAX_INDEX_CACHE = new Map();
function hasCloseTagAfter(src, rawTag, afterPos) {
  if (!src || afterPos >= src.length) return false;
  const tagKey = String(rawTag || "").toLowerCase();
  if (!tagKey) return false;
  if (src.length < 2048) {
    const safe = String(rawTag || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp("</" + safe + "\\s*>", "gi");
    re.lastIndex = Math.max(0, afterPos);
    return re.test(src);
  }
  let tagMaxMap = CLOSE_TAG_MAX_INDEX_CACHE.get(src);
  if (!tagMaxMap) {
    tagMaxMap = new Map();
    const re = /<\/([A-Za-z][A-Za-z0-9_.:-]*)\s*>/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      tagMaxMap.set(m[1].toLowerCase(), m.index);
    }
    if (CLOSE_TAG_MAX_INDEX_CACHE.size >= 8) {
      CLOSE_TAG_MAX_INDEX_CACHE.delete(CLOSE_TAG_MAX_INDEX_CACHE.keys().next().value);
    }
    CLOSE_TAG_MAX_INDEX_CACHE.set(src, tagMaxMap);
  } else {
    CLOSE_TAG_MAX_INDEX_CACHE.delete(src);
    CLOSE_TAG_MAX_INDEX_CACHE.set(src, tagMaxMap);
  }
  const maxIdx = tagMaxMap.get(tagKey);
  return maxIdx !== undefined && maxIdx >= afterPos;
}

export function isRealOpenTagAttrPos(markupCtx, idx) {
  const hit = findInnermostOpenTagAt(markupCtx, idx);
  if (!hit) return false;
  const tag = hit.tag;
  if (hasSortedSpanAt(tag.attrValueSpans, idx)) return false;
  const exprs = tag.exprSpans;
  if (exprs && exprs.length > 0) {
    let lo = 0;
    let hi = exprs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const ex = exprs[mid];
      if (idx < ex.start) hi = mid - 1;
      else if (idx >= ex.end) lo = mid + 1;
      else return false;
    }
  }
  return true;
}

export function computeMarkupJsOuterStringSpans(raw, scanOptions = null, markupCtx = null) {
  const s = String(raw || "");
  if (!scanOptions) return computeJsOuterStringSpans(s);
  const ctx = markupCtx || scanMarkupContexts(s, scanOptions);
  const baseSpans = computeJsOuterStringSpans(s, scanOptions || {});
  const styleAttrSpans = [];
  for (const m of s.matchAll(/(?<![a-zA-Z0-9_-])(?::|v-bind:)style\s*=\s*(["'])/gi)) {
    const hit = findInnermostOpenTagAt(ctx, m.index);
    if (!hit) continue;
    const tag = hit.tag;
    if (hasSortedSpanAt(tag.attrValueSpans, m.index)) continue;
    if (hasSortedSpanAt(tag.exprSpans, m.index)) continue;
    const qIdx = m.index + m[0].length - 1;
    const attrs = tag.attrValueSpans;
    if (attrs && attrs.length > 0) {
      let lo = 0;
      let hi = attrs.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const [qs, qe] = attrs[mid];
        if (qIdx < qs) hi = mid - 1;
        else if (qIdx > qs) lo = mid + 1;
        else {
          if (qe > qs + 1) styleAttrSpans.push(attrs[mid]);
          break;
        }
      }
    }
  }
  if (styleAttrSpans.length === 0) return baseSpans;
  const styleAttrKeys = new Set(styleAttrSpans.map(([qs, qe]) => `${qs}:${qe}`));
  const filteredSpans = baseSpans.filter(([a, b]) => !styleAttrKeys.has(`${a}:${b}`));
  for (const [qs, qe] of styleAttrSpans) {
    const inner = s.slice(qs + 1, qe - 1);
    const innerSpans = computeJsOuterStringSpans(inner, { isMarkupSfc: false, braceExprs: false });
    for (const [a, b] of innerSpans) {
      filteredSpans.push([qs + 1 + a, qs + 1 + b]);
    }
  }
  return filteredSpans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

function advanceTemplateEscapeInsideQuote(s, idx, end, quoteChar) {
  let cur = idx;
  let cookedBs = 0;
  while (cur < end && s[cur] === "\\") {
    let bs = 0;
    while (cur + bs < end && s[cur + bs] === "\\") bs++;
    cookedBs += Math.floor(bs / 2);
    cur += bs;
    if (bs % 2 === 1) {
      if (cur >= end) return { nextIdx: cur, escapedQuote: false };
      const ch = s[cur];
      if (ch === "\r" || ch === "\n") {
        cur += ch === "\r" && cur + 1 < end && s[cur + 1] === "\n" ? 2 : 1;
        continue;
      }
      if (ch === quoteChar) {
        return cookedBs % 2 === 1
          ? { nextIdx: cur + 1, escapedQuote: true }
          : { nextIdx: cur, escapedQuote: false };
      }
      return { nextIdx: cur + 1, escapedQuote: false };
    }
    break;
  }
  if (cur >= end) return { nextIdx: cur, escapedQuote: false };
  const after = s[cur];
  if (cookedBs % 2 === 1) {
    if (after === quoteChar) {
      return { nextIdx: cur + 1, escapedQuote: true };
    }
    if (after === "\r" || after === "\n") {
      const nlLen = after === "\r" && cur + 1 < end && s[cur + 1] === "\n" ? 2 : 1;
      return { nextIdx: cur + nlLen, escapedQuote: false };
    }
  }
  return { nextIdx: cur, escapedQuote: false };
}

function skipTsGenericArgsInSrc(str, startCur) {
  let cur = startCur;
  while (cur < str.length && /\s/.test(str[cur])) cur++;
  if (cur >= str.length || str[cur] !== "<") return { cur, ok: true };
  let angle = 0;
  let brace = 0;
  let q = null;
  const limit = Math.min(str.length, cur + 800);
  while (cur < limit) {
    const c = str[cur];
    if (q) {
      if (c === "\\" && cur + 1 < limit) {
        cur += quotedEscLen(str, cur, limit);
        continue;
      }
      if (c === q || (q !== "`" && c === "\n")) q = null;
      cur++;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") q = c;
    else if (c === "{") brace++;
    else if (c === "}") brace = Math.max(0, brace - 1);
    else if (c === "<" && brace === 0) angle++;
    else if (c === ">" && str[cur - 1] !== "=" && brace === 0) {
      angle--;
      if (angle === 0) {
        cur++;
        break;
      }
    } else if (c === ";" && brace === 0) {
      break;
    }
    cur++;
  }
  if (angle !== 0) return { cur: startCur, ok: false };
  while (cur < str.length && /\s/.test(str[cur])) cur++;
  return { cur, ok: true };
}

function findRawNonJsxStyleSpans(srcText, ctx, scanOptions = {}) {
  if (!/<style\b/i.test(srcText)) return [];
  return extractRealStyleBlocks(srcText, ctx, scanOptions)
    .filter((blk) => !blk.isJsxStyle)
    .map((blk) => [blk.openStart, blk.closeEnd]);
}

export function blankStyledTemplateCustomPropsPreservingLines(src, markupCtx = null, scanOptions = {}) {
  const s = String(src || "");
  const tagRe = /(?<![a-zA-Z0-9_$.])(?:styled\b|\bcss\b|\bcreateGlobalStyle\b|\bkeyframes\b)\s*/g;
  if (!tagRe.test(s)) return s;
  tagRe.lastIndex = 0;
  const sForCtx = markupCtx ? s : stripCommentsPreservingLines(s, scanOptions);
  const ctx = markupCtx || scanMarkupContexts(sForCtx, scanOptions);
  const rawStyleSpans = findRawNonJsxStyleSpans(sForCtx, ctx, scanOptions);
  const nonCodeSpans = mergeSortedSpans([
    ...(ctx.proseSpans || []),
    ...(ctx.jsStringSpans || []),
    ...rawStyleSpans,
    ...(ctx.openTags || []).flatMap((t) => t.attrValueSpans || []),
  ]);
  const chars = s.split("");
  const allowJsx = resolveMarkupSfcFlags(scanOptions).allowJsx;
  const skipTsGen = (startCur) => skipTsGenericArgsInSrc(sForCtx, startCur);
  for (const m of sForCtx.matchAll(tagRe)) {
    if (sForCtx[m.index] !== s[m.index] || hasSortedSpanAt(nonCodeSpans, m.index)) {
      continue;
    }
    const isBareHelper = !/^styled(?:\s|$)/.test(m[0]);
    if (isBareHelper && /\bfunction\s*\*?\s*$/.test(sForCtx.slice(Math.max(0, m.index - 24), m.index))) continue;
    let cur = m.index + m[0].length;
    if (/^styled(?:\s|$)/.test(m[0])) {
      const gPre = skipTsGen(cur);
      if (!gPre.ok) continue;
      cur = gPre.cur;
      if (sForCtx[cur] === ".") {
        const memM = /^\.\s*[a-zA-Z0-9_$]+\b\s*/.exec(sForCtx.slice(cur, cur + 128));
        if (!memM) continue;
        cur += memM[0].length;
        while (cur < sForCtx.length && /\s/.test(sForCtx[cur])) cur++;
      } else if (sForCtx[cur] === "[") {
        const brkM = /^\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\]\s*/.exec(sForCtx.slice(cur, cur + 128));
        if (!brkM) continue;
        cur += brkM[0].length;
        while (cur < sForCtx.length && /\s/.test(sForCtx[cur])) cur++;
      } else if (sForCtx[cur] === "(") {
        const endP = findBalancedDelimEndSimple(sForCtx, cur, "(", ")", allowJsx);
        if (endP === -1) continue;
        cur = endP + 1;
        while (cur < sForCtx.length && /\s/.test(sForCtx[cur])) cur++;
      } else {
        continue;
      }
    }
    while (cur < sForCtx.length) {
      const gInter = skipTsGen(cur);
      if (!gInter.ok) { cur = -1; break; }
      cur = gInter.cur;
      const chainM = /^\s*\.(?:attrs|withConfig)\b\s*/.exec(sForCtx.slice(cur, cur + 64));
      if (!chainM) break;
      cur += chainM[0].length;
      while (cur < sForCtx.length && /\s/.test(sForCtx[cur])) cur++;
      const gC = skipTsGen(cur);
      if (!gC.ok) { cur = -1; break; }
      cur = gC.cur;
      if (sForCtx[cur] === "(") {
        const endC = findBalancedDelimEndSimple(sForCtx, cur, "(", ")", allowJsx);
        if (endC === -1) { cur = -1; break; }
        cur = endC + 1;
        while (cur < sForCtx.length && /\s/.test(sForCtx[cur])) cur++;
      }
    }
    if (cur === -1) continue;
    const gT = skipTsGen(cur);
    if (!gT.ok) continue;
    cur = gT.cur;
    if (sForCtx[cur] === "(") {
      const endCall = findBalancedDelimEndSimple(sForCtx, cur, "(", ")", allowJsx);
      if (endCall !== -1 && !(isBareHelper && isNonCallHelperDecl(sForCtx, m.index, cur, endCall))) {
        blankCssCustomPropsInTemplateExprPreservingLines(
          (a, b) => maskRangePreservingLines(chars, a, b),
          sForCtx,
          cur + 1,
          endCall,
          allowJsx,
          0
        );
      }
      continue;
    }
    if (sForCtx[cur] !== "`") continue;
    let tEnd = -1;
    let ti = cur + 1;
    while (ti < s.length) {
      const ch = s[ti];
      if (ch === "\\" && ti + 1 < s.length) { ti += 2; continue; }
      if (ch === "$" && s[ti + 1] === "{") {
        const endE = findBalancedDelimEndSimple(sForCtx, ti + 1, "{", "}", allowJsx);
        if (endE === -1) break;
        ti = endE + 1;
        continue;
      }
      if (ch === "`") { tEnd = ti; break; }
      ti++;
    }
    if (tEnd === -1) continue;
    const findCssCommentEnd = (cmtStart) => {
      let p = cmtStart + 2;
      while (p < tEnd) {
        if (s[p] === "\\") {
          let bs = 0;
          while (p + bs < tEnd && s[p + bs] === "\\") bs++;
          const afterBs = p + bs < tEnd ? s[p + bs] : "";
          if (bs % 2 === 1 && (afterBs === "`" || (afterBs === "$" && s[p + bs + 1] === "{"))) {
            p += bs + 1;
          } else {
            p += bs;
          }
          continue;
        }
        if (s[p] === "$" && s[p + 1] === "{") {
          const endE = findBalancedDelimEndSimple(sForCtx, p + 1, "{", "}", allowJsx);
          if (endE === -1 || endE >= tEnd) return tEnd;
          p = endE + 1;
          continue;
        }
        if (s[p] === "*") {
          if (s[p + 1] === "/") return p + 2;
          if (s[p + 1] === "\\" && p + 2 < tEnd && s[p + 2] === "/") return p + 3;
        }
        p++;
      }
      return tEnd;
    };
    let k = cur + 1;
    let cssQ = null;
    let urlEnd = -1;
    while (k < tEnd) {
      const ch = s[k];
      if (cssQ) {
        if (ch === "\\") {
          const esc = advanceTemplateEscapeInsideQuote(s, k, tEnd, cssQ);
          k = esc.nextIdx;
          continue;
        }
        if (ch === "$" && s[k + 1] === "{") {
          const endE = findBalancedDelimEndSimple(sForCtx, k + 1, "{", "}", allowJsx);
          if (endE === -1 || endE >= tEnd) break;
          k = endE + 1;
          continue;
        }
        if (ch === cssQ || ch === "\n") cssQ = null;
        k++;
        continue;
      }
      if (ch === "\\") {
        k = advanceTemplateEscapeOutsideQuote(s, k, tEnd);
        continue;
      }
      if (ch === "$" && s[k + 1] === "{") {
        const endE = findBalancedDelimEndSimple(sForCtx, k + 1, "{", "}", allowJsx);
        if (endE === -1 || endE >= tEnd) break;
        blankCssCustomPropsInTemplateExprPreservingLines(
          (a, b) => maskRangePreservingLines(chars, a, b),
          sForCtx,
          k + 2,
          endE,
          allowJsx,
          0
        );
        k = endE + 1;
        continue;
      }
      if (ch === "/" && s[k + 1] === "*") {
        k = findCssCommentEnd(k);
        continue;
      }
      if (k >= urlEnd) {
        const uEnd = skipTemplateCssUnquotedUrl(s, k, cur + 1, tEnd, allowJsx);
        if (uEnd !== -1) {
          if (!s.slice(k, uEnd).includes("${")) {
            k = uEnd;
            continue;
          }
          urlEnd = uEnd;
        }
      }
      if (k >= urlEnd && isTemplateCssLineCommentStart(s, k, cur + 1, tEnd)) {
        k = findTemplateLineCommentEnd(s, k, tEnd, false, allowJsx);
        continue;
      }
      if (ch === '"' || ch === "'") { cssQ = ch; k++; continue; }
      if (k >= urlEnd && ch === "-" && s[k + 1] === "-") {
        const prev = k > cur + 1 ? s[k - 1] : "";
        if (!/[a-zA-Z0-9_.&$-]/.test(prev)) {
          const dm = /^--[a-zA-Z0-9_-]+\s*:(?!:)/.exec(s.slice(k, Math.min(tEnd, k + 128)));
          if (dm) {
            let bp = k - 1;
            while (bp >= cur + 1 && (s[bp] === " " || s[bp] === "\t")) bp--;
            const isBracketBound = bp >= cur + 1 && s[bp] === "[";
            let j = k + dm[0].length;
            let parenDepth = 0;
            let bracketDepth = 0;
            let interpDepth = 0;
            let declQuote = null;
            let stop = tEnd;
            while (j < tEnd) {
              const dc = s[j];
              if (declQuote) {
                if (dc === "\\") {
                  const esc = advanceTemplateEscapeInsideQuote(s, j, tEnd, declQuote);
                  j = esc.nextIdx;
                  continue;
                }
                if (dc === "$" && s[j + 1] === "{") {
                  const endE = findBalancedDelimEndSimple(sForCtx, j + 1, "{", "}", allowJsx);
                  if (endE !== -1 && endE < tEnd) { j = endE + 1; continue; }
                }
                if (dc === declQuote || dc === "\n") declQuote = null;
                j++;
                continue;
              }
              if (dc === "\\") {
                j = advanceTemplateEscapeOutsideQuote(s, j, tEnd);
                continue;
              }
              if (dc === "$" && s[j + 1] === "{") {
                const endE = findBalancedDelimEndSimple(sForCtx, j + 1, "{", "}", allowJsx);
                if (endE !== -1 && endE < tEnd) { j = endE + 1; continue; }
              }
              if (dc === "/" && s[j + 1] === "*") {
                j = findCssCommentEnd(j);
                continue;
              }
              {
                const uEnd = skipTemplateCssUnquotedUrl(s, j, cur + 1, tEnd, allowJsx);
                if (uEnd !== -1) {
                  j = uEnd;
                  continue;
                }
              }
              if (isTemplateCssLineCommentStart(s, j, cur + 1, tEnd)) {
                j = findTemplateLineCommentEnd(s, j, tEnd, false, allowJsx);
                continue;
              }
              if (dc === '"' || dc === "'") { declQuote = dc; j++; continue; }
              if (dc === "(") parenDepth++;
              else if (dc === ")") {
                if (parenDepth === 0 && interpDepth === 0) {
                  stop = j;
                  break;
                }
                parenDepth = Math.max(0, parenDepth - 1);
              } else if (dc === "#" && s[j + 1] === "{") { interpDepth++; j += 2; continue; }
              else if (interpDepth > 0) {
                if (dc === "{") interpDepth++;
                else if (dc === "}") interpDepth--;
              } else if (dc === "[") {
                bracketDepth++;
              } else if (dc === "]") {
                if (isBracketBound && bracketDepth === 0 && parenDepth === 0) {
                  stop = j;
                  break;
                }
                if (bracketDepth > 0) bracketDepth--;
              } else if (dc === ";" && parenDepth === 0) {
                stop = j + 1;
                break;
              } else if ((dc === "{" || dc === "}") && parenDepth === 0) {
                stop = j;
                break;
              }
              j++;
            }
            maskRangePreservingLines(chars, k, stop);
            k = Math.max(k + 1, stop);
            continue;
          }
        }
      }
      k++;
    }
  }
  return chars.join("");
}

const OBJ_KEY_POS_CACHE = new Map();

function pushLru(map, key, val, limit = 8) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) map.delete(map.keys().next().value);
  map.set(key, val);
}

export function isValidJsObjKeyPos(str, idx, scanOptions = null, markupCtx = null) {
  const s = String(str || "");
  let entry = null;
  if (s.length >= 256) {
    entry = OBJ_KEY_POS_CACHE.get(s) || null;
    if (!entry) {
      entry = {
        ctxRef: null,
        hasCtx: false,
        ctxWasAuto: false,
        scanKey: "",
        proseSpans: null,
        openTagWraps: null,
        prefixMaxEnd: null,
        cursor: null,
        openMarkupCursors: new Map(),
      };
    }
    pushLru(OBJ_KEY_POS_CACHE, s, entry);
  }
  const scanKey = !markupCtx && scanOptions ? JSON.stringify(scanOptions) : "";
  const reuseAutoCtx = Boolean(entry && entry.hasCtx && !markupCtx && scanOptions && entry.ctxWasAuto && entry.scanKey === scanKey);
  const ctx = reuseAutoCtx
    ? entry.ctxRef
    : scanOptions || markupCtx
    ? markupCtx || scanMarkupContexts(s, scanOptions || {})
    : null;
  if (entry && (!entry.hasCtx || entry.ctxRef !== ctx || (!markupCtx && scanOptions && entry.scanKey !== scanKey))) {
    entry.ctxRef = ctx;
    entry.hasCtx = true;
    entry.ctxWasAuto = Boolean(!markupCtx && scanOptions);
    entry.scanKey = scanKey;
    entry.proseSpans = null;
    entry.openTagWraps = null;
    entry.prefixMaxEnd = null;
    entry.cursor = null;
    entry.openMarkupCursors.clear();
  }
  const proseSpans = ctx?.proseSpans?.length
    ? entry
      ? (entry.proseSpans ||= mergeSortedSpans(ctx.proseSpans))
      : ctx.proseSpans
    : null;
  if (ctx) {
    if (proseSpans && (entry ? hasSortedSpanAt(proseSpans, idx) : proseSpans.some(([ps, pe]) => idx >= ps && idx < pe))) return false;
    let bestSpan = null;
    if (ctx.openTags?.length) {
      let tagsIter = ctx.openTags;
      let startIdx = 0;
      if (entry) {
        if (!entry.openTagWraps) {
          const wraps = ctx.openTags.map((tag) => {
            let maxE = tag.end || 0;
            for (const ex of tag.exprSpans || []) if (ex.end > maxE) maxE = ex.end;
            for (const [, qe] of tag.attrValueSpans || []) if (qe > maxE) maxE = qe;
            return { tag, start: tag.start || 0, maxE };
          });
          wraps.sort((a, b) => a.start - b.start);
          const pMax = new Array(wraps.length);
          let running = 0;
          for (let wi = 0; wi < wraps.length; wi++) {
            if (wraps[wi].maxE > running) running = wraps[wi].maxE;
            pMax[wi] = running;
          }
          entry.openTagWraps = wraps;
          entry.prefixMaxEnd = pMax;
        }
        const wraps = entry.openTagWraps;
        const pMax = entry.prefixMaxEnd;
        let lo = 0;
        let hi = wraps.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (wraps[mid].start <= idx) lo = mid + 1;
          else hi = mid;
        }
        const matched = [];
        for (let wi = lo - 1; wi >= 0; wi--) {
          if (pMax[wi] <= idx) break;
          if (wraps[wi].maxE > idx) matched.push(wraps[wi].tag);
        }
        tagsIter = matched;
      }
      for (let ti = startIdx; ti < tagsIter.length; ti++) {
        const tag = tagsIter[ti];
        for (const ex of tag.exprSpans || []) {
          if (idx > ex.start && idx < ex.end - 1) {
            const cand = { start: ex.start + 1, end: ex.end - 1 };
            if (!bestSpan || cand.end - cand.start < bestSpan.end - bestSpan.start) bestSpan = cand;
          }
        }
        for (const [qs, qe] of tag.attrValueSpans || []) {
          if (
            idx > qs &&
            idx < qe - 1 &&
            /(?<![a-zA-Z0-9_-])(?::|v-bind:)[a-zA-Z0-9_.:-]+\s*=\s*$/.test(s.slice(Math.max(tag.start, qs - 64), qs))
          ) {
            const cand = { start: qs + 1, end: qe - 1 };
            if (!bestSpan || cand.end - cand.start < bestSpan.end - bestSpan.start) bestSpan = cand;
          }
        }
      }
    }
    if (bestSpan) {
      return isValidJsObjKeyPos(s.slice(bestSpan.start, bestSpan.end), idx - bestSpan.start);
    }
  }
  let b = idx - 1;
  while (b >= 0 && /[ \t\r\n]/.test(s[b])) b--;
  if (b < 0 || (s[b] !== "{" && s[b] !== ",")) return false;
  let openBrace = b;
  if (s[b] === ",") {
    let cur = entry?.cursor;
    if (!cur || b < cur.k) {
      cur = { k: 0, q: null, lastSig: "", pStack: [], delimStack: [], proseIdx: 0 };
      if (entry) entry.cursor = cur;
    }
    const { pStack, delimStack } = cur;
    while (cur.k < b) {
      if (!cur.q && proseSpans?.length) {
        if (entry) {
          while (cur.proseIdx < proseSpans.length && proseSpans[cur.proseIdx][1] <= cur.k) cur.proseIdx++;
          if (cur.proseIdx < proseSpans.length && cur.k >= proseSpans[cur.proseIdx][0] && cur.k < proseSpans[cur.proseIdx][1]) {
            cur.k = Math.min(b, proseSpans[cur.proseIdx][1]);
            continue;
          }
        } else {
          const pSpan = proseSpans.find(([ps, pe]) => cur.k >= ps && cur.k < pe);
          if (pSpan) {
            cur.k = Math.min(b, pSpan[1]);
            continue;
          }
        }
      }
      const k = cur.k;
      const c = s[k];
      if (cur.q) {
        if (c === "\\") {
          const elen = k + 1 < b ? quotedEscLen(s, k, b) : 2;
          if (k + 1 >= b || k + elen > b) return false;
          cur.k = k + elen;
          continue;
        }
        if (cur.q === "`" && c === "$" && k + 1 < b && s[k + 1] === "{") {
          delimStack.push({ ch: "${", pos: k });
          cur.q = null;
          cur.lastSig = "{";
          cur.k = k + 2;
          continue;
        }
        if (c === cur.q || (cur.q !== "`" && c === "\n")) {
          cur.q = null;
          cur.lastSig = c === "\n" ? "" : c;
        }
        cur.k = k + 1;
        continue;
      }
      if (c === "/" && k + 1 < b && s[k + 1] === "/") {
        const nl = s.indexOf("\n", k + 2);
        if (nl === -1 || nl >= b) return false;
        cur.k = nl + 1;
        continue;
      }
      if (c === "/" && k + 1 < b && s[k + 1] === "*") {
        const ce = s.indexOf("*/", k + 2);
        if (ce === -1 || ce + 2 > b) return false;
        cur.k = ce + 2;
        continue;
      }
      if (c === "/") {
        const reEnd = skipJsRegexInExpr(s, k, cur.lastSig, 0, true, true);
        if (reEnd !== -1) {
          if (reEnd > b) return false;
          cur.lastSig = "/";
          cur.k = reEnd;
          continue;
        }
      }
      if (c === '"' || c === "'" || c === "`") {
        if (c === "'" && isProseContractionQuote(s, k, 0, s.length)) {
          cur.k = k + 1;
          continue;
        }
        cur.q = c;
        cur.lastSig = c;
        cur.k = k + 1;
        continue;
      }
      if (c === "=" && k + 1 < b && s[k + 1] === ">") {
        cur.lastSig = "=>";
        cur.k = k + 2;
        continue;
      }
      if (c === "{" || c === "(" || c === "[") {
        delimStack.push({ ch: c, pos: k });
        if (c === "(") pStack.push(isCtrlParenAt(s, k, 0, true));
        cur.lastSig = c;
      } else if (c === "}") {
        if (delimStack.length > 0) {
          const top = delimStack[delimStack.length - 1];
          if (top.ch === "${") {
            delimStack.pop();
            cur.q = "`";
            cur.lastSig = "`";
            cur.k = k + 1;
            continue;
          }
          if (top.ch === "{") delimStack.pop();
        }
        cur.lastSig = "}";
      } else if (c === ")") {
        if (delimStack.length > 0 && delimStack[delimStack.length - 1].ch === "(") delimStack.pop();
        cur.lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      } else if (c === "]") {
        if (delimStack.length > 0 && delimStack[delimStack.length - 1].ch === "[") delimStack.pop();
        cur.lastSig = "]";
      } else if (!/\s/.test(c)) {
        cur.lastSig = c;
      }
      cur.k = k + 1;
    }
    if (cur.q || delimStack.length === 0) return false;
    const topDelim = delimStack[delimStack.length - 1];
    if (topDelim.ch !== "{") return false;
    openBrace = topDelim.pos;
  }
  const before = s.slice(Math.max(0, openBrace - 28), openBrace).trimEnd();
  if (
    before !== "" &&
    (!/(?:[=([,{:?+&|!"']|\b(?:return|default|yield|await|throw|case))$/.test(before) || /=>$/.test(before))
  ) {
    return false;
  }
  if (s[b] === ",") {
    const lt = s.indexOf("<", openBrace + 1);
    if (lt !== -1 && lt < b) {
      if (entry) {
        let omCur = entry.openMarkupCursors.get(openBrace);
        if (!omCur || b < omCur.curPos()) {
          omCur = createClassifyOpenMarkupCursor(s, openBrace + 1, s, 0);
          pushLru(entry.openMarkupCursors, openBrace, omCur, 64);
        } else {
          pushLru(entry.openMarkupCursors, openBrace, omCur, 64);
        }
        if (omCur.classifyAt(b).inChildren) return false;
      } else if (isInsideOpenMarkupChildren(s.slice(openBrace + 1, b), s, openBrace + 1)) {
        return false;
      }
    }
  }
  return true;
}

export function canStartJsTemplateLiteral(src, backtickIdx, prevContextSrc = null, openMarkupOverride = null, allowJsx = null) {
  const s = String(src || "");
  const ctx =
    prevContextSrc !== null ? String(prevContextSrc) : s.slice(Math.max(0, backtickIdx - 4096), backtickIdx);
  const ctxStart = prevContextSrc !== null ? backtickIdx - ctx.length : Math.max(0, backtickIdx - 4096);
  if (
    openMarkupOverride !== null
      ? openMarkupOverride
      : isInsideOpenMarkupChildren(ctx, ctxStart >= 0 ? s : null, Math.max(0, ctxStart))
  ) {
    return false;
  }
  const effAllowJsx = allowJsx !== null ? Boolean(allowJsx) : openMarkupOverride !== false;
  return canStartBacktickAfterJsContext(s, backtickIdx, ctx, effAllowJsx);
}

const MAX_CLASSIFY_OPEN_MARKUP_DEPTH = 32;

function createClassifyOpenMarkupCursor(src, startIdx = 0, fullSrc = null, baseOffset = 0, depth = 0) {
  const s = typeof src === "string" ? src : String(src || "");
  if (depth >= MAX_CLASSIFY_OPEN_MARKUP_DEPTH) {
    return {
      curPos: () => startIdx,
      classifyAt: () => ({ inChildren: false, inOpenTagAttr: false }),
    };
  }
  const ctxStack = [];
  let quote = null;
  let lastSig = "";
  const parenStack = [];
  const closeParenCtrl = new Map();
  let i = startIdx;
  let cachedOpenTag = null;
  let pausedRaw = null;
  const topFrame = () => (ctxStack.length > 0 ? ctxStack[ctxStack.length - 1] : null);
  const finishState = () => {
    const t = topFrame();
    return { inChildren: Boolean(t && t.kind === "markup"), inOpenTagAttr: false };
  };
  const handleOpenTagAt = (pos, tagStart) => {
    if (pos <= tagStart + 1) return { paused: true, res: finishState() };
    if (!cachedOpenTag || cachedOpenTag.ltIdx !== tagStart) {
      const fullCtxOpts = fullSrc
        ? {
            fullSrc,
            fullOffset: baseOffset,
            minOffset: baseOffset + startIdx,
            preCtx: s.slice(Math.max(startIdx, tagStart - 32), tagStart),
          }
        : null;
      const tagRes = parseMarkupOpenTagCore(s, tagStart, true, false, fullCtxOpts);
      const incRange = tagRes ? null : inspectIncompleteOpenTagRange(s, tagStart, true, false);
      cachedOpenTag = { ltIdx: tagStart, tagRes, incRange, subExprStart: -1, subCursor: null };
    }
    const tagRes = cachedOpenTag.tagRes;
    if (tagRes) {
      if (tagRes.end <= pos) {
        if (!tagRes.selfClosing) {
          if (isRawHtmlTag(tagRes, "script", true)) {
            const cm = /<\/script\s*>/gi;
            cm.lastIndex = tagRes.end;
            const hit = cm.exec(s);
            const hitEnd = hit ? hit.index + hit[0].length : -1;
            if (hitEnd === -1 || hitEnd > pos) {
              pausedRaw = { resumeAt: hitEnd, nextSig: ">", res: { inChildren: false, inOpenTagAttr: false } };
              i = tagRes.end;
              cachedOpenTag = null;
              return { paused: true, res: pausedRaw.res };
            }
            i = hitEnd;
            cachedOpenTag = null;
            lastSig = ">";
            return { advanced: true };
          }
          if (isRawHtmlTag(tagRes, "style", true)) {
            const cm = /<\/style\s*>/gi;
            cm.lastIndex = tagRes.end;
            const hit = cm.exec(s);
            const hitEnd = hit ? hit.index + hit[0].length : -1;
            if (hitEnd === -1 || hitEnd > pos) {
              pausedRaw = { resumeAt: hitEnd, nextSig: ">", res: { inChildren: false, inOpenTagAttr: false } };
              i = tagRes.end;
              cachedOpenTag = null;
              return { paused: true, res: pausedRaw.res };
            }
            i = hitEnd;
            cachedOpenTag = null;
            lastSig = ">";
            return { advanced: true };
          }
          if (!(/^[a-z]/.test(s[tagStart + 1] || "") && VOID_HTML_TAGS.has(tagRes.tag))) {
            ctxStack.push({ kind: "markup", tag: tagRes.tag });
          }
        }
        i = tagRes.end;
        cachedOpenTag = null;
        lastSig = ">";
        return { advanced: true };
      }
      const esp = findEnclosingExprSpan(tagRes.exprSpans, pos);
      if (!esp) return { paused: true, res: { inChildren: false, inOpenTagAttr: true } };
      if (!cachedOpenTag.subCursor || cachedOpenTag.subExprStart !== esp.innerStart || pos < cachedOpenTag.subCursor.curPos()) {
        cachedOpenTag.subExprStart = esp.innerStart;
        cachedOpenTag.subCursor = createClassifyOpenMarkupCursor(s, esp.innerStart, fullSrc, baseOffset, depth + 1);
      }
      return { paused: true, res: cachedOpenTag.subCursor.classifyAt(pos) };
    }
    const incRange = cachedOpenTag.incRange;
    if (incRange && pos <= incRange.failPos) {
      const esp = findEnclosingExprSpan(incRange.exprSpans, pos);
      if (!esp || esp.inSfcBracket) return { paused: true, res: { inChildren: false, inOpenTagAttr: true } };
      if (!cachedOpenTag.subCursor || cachedOpenTag.subExprStart !== esp.innerStart || pos < cachedOpenTag.subCursor.curPos()) {
        cachedOpenTag.subExprStart = esp.innerStart;
        cachedOpenTag.subCursor = createClassifyOpenMarkupCursor(s, esp.innerStart, fullSrc, baseOffset, depth + 1);
      }
      return { paused: true, res: cachedOpenTag.subCursor.classifyAt(pos) };
    }
    cachedOpenTag = null;
    return null;
  };
  return {
    curPos: () => i,
    classifyAt: (rawPos) => {
      const pos = Math.max(startIdx, Math.min(rawPos, s.length));
      if (pausedRaw) {
        if (pausedRaw.resumeAt === -1 || pos < pausedRaw.resumeAt) return pausedRaw.res;
        i = pausedRaw.resumeAt;
        if (pausedRaw.nextSig !== undefined) lastSig = pausedRaw.nextSig;
        pausedRaw = null;
      }
      while (i < pos) {
        const ch = s[i];
        if (quote) {
          if (ch === "\\") {
            if (i + 1 >= pos) return finishState();
            i += quotedEscLen(s, i, pos);
            continue;
          }
          if (quote === "`" && ch === "$") {
            if (i + 1 >= pos) return finishState();
            if (s[i + 1] === "{") {
              ctxStack.push({ kind: "brace", isTpl: true });
              quote = null;
              lastSig = "{";
              i += 2;
              continue;
            }
          }
          if (ch === quote || (quote !== "`" && ch === "\n")) {
            quote = null;
            lastSig = ch;
          }
          i++;
          continue;
        }
        const top = topFrame();
        if (top && top.kind === "markup") {
          if (ch === "{") {
            ctxStack.push({ kind: "brace", isTpl: false });
            lastSig = "{";
            i++;
            continue;
          }
          if (ch === "<") {
            if (i + 1 >= pos) return finishState();
            if (s.startsWith("<!--", i) && i + 3 < pos) {
              const ce = htmlCommentCloseAt(s, i);
              const cEnd = ce === -1 ? -1 : ce + 3;
              if (cEnd === -1 || cEnd > pos) {
                pausedRaw = { resumeAt: cEnd, res: { inChildren: true, inOpenTagAttr: false } };
                return pausedRaw.res;
              }
              i = cEnd;
              continue;
            }
            if (s[i + 1] === "/") {
              const closeM = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(i, i + 80));
              if (closeM) {
                if (i + closeM[0].length > pos) return { inChildren: true, inOpenTagAttr: false };
                const ct = (closeM[1] || "").toLowerCase();
                if (!ct) {
                  if (top.kind === "markup") ctxStack.pop();
                } else {
                  for (let k = ctxStack.length - 1; k >= 0; k--) {
                    if (ctxStack[k].kind !== "markup") break;
                    if (ctxStack[k].tag === ct) {
                      ctxStack.length = k;
                      break;
                    }
                  }
                }
                i += closeM[0].length;
                lastSig = ">";
                continue;
              }
              if (/^<\/(?:[A-Za-z][A-Za-z0-9_.:-]*)?\s*$/.test(s.slice(i, pos))) {
                return { inChildren: true, inOpenTagAttr: false };
              }
            }
            const tagStep = handleOpenTagAt(pos, i);
            if (tagStep) {
              if (tagStep.paused) return tagStep.res;
              if (tagStep.advanced) continue;
            }
          }
          i++;
          continue;
        }
        if (ch === "/" && i + 1 < pos && s[i + 1] === "/") {
          const nl = s.indexOf("\n", i + 2);
          const nlEnd = nl === -1 ? -1 : nl + 1;
          if (nlEnd === -1 || nlEnd > pos) {
            pausedRaw = { resumeAt: nlEnd, res: finishState() };
            return pausedRaw.res;
          }
          i = nlEnd;
          continue;
        }
        if (ch === "/" && i + 1 < pos && s[i + 1] === "*") {
          const ce = s.indexOf("*/", i + 2);
          const cEnd = ce === -1 ? -1 : ce + 2;
          if (cEnd === -1 || cEnd > pos) {
            pausedRaw = { resumeAt: cEnd, res: finishState() };
            return pausedRaw.res;
          }
          i = cEnd;
          continue;
        }
        if (ch === "/") {
          const reEnd = skipJsRegexInExpr(s, i, lastSig, startIdx, true, true, { closeParenCtrl });
          if (reEnd !== -1 && reEnd <= pos) {
            i = reEnd;
            lastSig = "/";
            continue;
          }
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          const isContract = isProseContractionQuote(s, i, startIdx);
          if (
            !isContract &&
            (ch !== "`" || canStartBacktickAfterJsContext(s, i, s.slice(Math.max(startIdx, i - 8192), i)))
          ) {
            quote = ch;
          }
          i++;
          continue;
        }
        if (ch === "(") {
          parenStack.push(classifyCtrlParenAt(s, i, startIdx, true, true));
          lastSig = "(";
        } else if (ch === ")") {
          const pCode = parenStack.length > 0 ? parenStack.pop() : 0;
          closeParenCtrl.set(i, pCode !== 0);
          lastSig = pCode === 1 ? "control)" : ")";
        } else if (ch === "{") {
          ctxStack.push({ kind: "brace", isTpl: false });
          lastSig = "{";
        } else if (ch === "}") {
          if (top && top.kind === "brace") {
            const popped = ctxStack.pop();
            if (popped.isTpl) {
              quote = "`";
              i++;
              continue;
            }
          }
          lastSig = "}";
        } else if (ch === "<") {
          const prevChar = i > startIdx ? s[i - 1] : "";
          const isJsKw =
            prevChar &&
            /[A-Za-z]/.test(prevChar) &&
            /(?:^|[^\w$.#])(?:return|case|throw|else|default|yield|await|void)$/.test(s.slice(Math.max(startIdx, i - 16), i));
          const blockedById = !isJsKw && /[A-Za-z0-9_$\]\])]/.test(prevChar);
          if (!blockedById) {
            if (i + 1 >= pos) return finishState();
            const tagStep = handleOpenTagAt(pos, i);
            if (tagStep) {
              if (tagStep.paused) return tagStep.res;
              if (tagStep.advanced) continue;
            }
          }
          lastSig = "<";
        } else if (!/\s/.test(ch)) {
          lastSig = ch === ">" && i > startIdx && s[i - 1] === "=" ? "=>" : ch;
        }
        i++;
      }
      return finishState();
    },
  };
}

function classifyOpenMarkupEnd(ctx, fullSrc = null, baseOffset = 0, depth = 0) {
  const s = String(ctx || "");
  if (!s.includes("<")) return { inChildren: false, inOpenTagAttr: false };
  return createClassifyOpenMarkupCursor(s, 0, fullSrc, baseOffset, depth).classifyAt(s.length);
}

function isInsideOpenMarkupChildren(ctx, fullSrc = null, baseOffset = 0) {
  return classifyOpenMarkupEnd(ctx, fullSrc, baseOffset).inChildren;
}

export function findSvelteStyleDirectives(src) {
  const s = String(src || "");
  const out = [];
  const re = /(?<![a-zA-Z0-9_-])style:(--[a-zA-Z0-9_-]+|[a-z][a-z0-9-]*)(?:\|important)?\s*=\s*/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    const prop = m[1];
    const isCustomProp = prop.startsWith("--");
    const valPos = m.index + m[0].length;
    const ch = s[valPos];
    if (ch === '"' || ch === "'") {
      let k = valPos + 1;
      while (k < s.length && s[k] !== ch) {
        if (s[k] === "{") {
          const eb = findBalancedDelimEndSimple(s, k, "{", "}");
          if (eb !== -1) {
            k = eb + 1;
            continue;
          }
        }
        k++;
      }
      if (k < s.length && s[k] === ch) {
        out.push({
          prop,
          isCustomProp,
          isExpr: false,
          start: m.index,
          end: k + 1,
          valStart: valPos + 1,
          valEnd: k,
          value: s.slice(valPos + 1, k),
        });
        re.lastIndex = k + 1;
      }
    } else if (ch === "{") {
      const endBrace = findBalancedDelimEndSimple(s, valPos, "{", "}");
      if (endBrace !== -1) {
        out.push({
          prop,
          isCustomProp,
          isExpr: true,
          start: m.index,
          end: endBrace + 1,
          valStart: valPos + 1,
          valEnd: endBrace,
          value: s.slice(valPos + 1, endBrace),
        });
        re.lastIndex = endBrace + 1;
      }
    }
  }
  return out;
}

export function endsWithGenericTaggedTemplate(src, backtickIdx, allowJsx = true) {
  const s = String(src || "");
  let gk = skipWsAndJsCommentsBack(s, backtickIdx - 1, 0, allowJsx);
  const isClosedBlockCmtBeforeGt =
    gk >= 4 && s[gk - 1] === "/" && s[gk - 2] === "*" && findBlockCommentOpenBack(s, gk - 1, 0, allowJsx) !== -1;
  if (gk < 0 || s[gk] !== ">" || s[gk - 1] === "=" || (s[gk - 1] === "/" && !isClosedBlockCmtBeforeGt)) return false;
  gk--;
  let angle = 1;
  let brace = 0;
  let paren = 0;
  let brack = 0;
  let gnl = 0;
  let checkedLineStart = -1;
  while (gk >= 0 && angle > 0) {
    const curLineStart = s.lastIndexOf("\n", gk) + 1;
    if (curLineStart !== checkedLineStart) {
      checkedLineStart = curLineStart;
      const lc = findLineCommentStartOnLine(s, curLineStart, gk + 1, 0, allowJsx);
      if (lc !== -1) {
        gk = lc - 1;
        continue;
      }
    }
    const gc = s[gk];
    if (gc === "\n") {
      gnl++;
      if (gnl > 40) return false;
      gk--;
      continue;
    }
    if (gc === "/" && gk >= 3 && s[gk - 1] === "*") {
      const openIdx = findBlockCommentOpenBack(s, gk, 0, allowJsx);
      if (openIdx === -1) return false;
      gnl += (s.slice(openIdx, gk + 1).match(/\n/g) || []).length;
      if (gnl > 40) return false;
      gk = openIdx - 1;
      continue;
    }
    if (gc === "`") {
      const winStart = Math.max(0, gk - 800);
      let matchedOpen = -1;
      let scanQ = null;
      for (let cand = winStart; cand < gk; cand++) {
        const sc = s[cand];
        if (scanQ) {
          if (sc === "\\" && cand + 1 < gk) {
            cand++;
            continue;
          }
          if (sc === scanQ || sc === "\n") scanQ = null;
          continue;
        }
        if (sc === '"' || sc === "'") {
          scanQ = sc;
          continue;
        }
        if (sc !== "`") continue;
        let f = cand + 1;
        let ok = true;
        while (f < gk) {
          if (s[f] === "\\" && f + 1 < gk) {
            f += 2;
            continue;
          }
          if (s[f] === "$" && s[f + 1] === "{") {
            const be = findBalancedDelimEndSimple(s, f + 1, "{", "}");
            if (be === -1 || be >= gk) {
              ok = false;
              break;
            }
            f = be + 1;
            continue;
          }
          if (s[f] === "`") {
            ok = false;
            break;
          }
          f++;
        }
        if (ok && f === gk) {
          matchedOpen = cand;
          break;
        }
      }
      if (matchedOpen === -1) return false;
      gnl += (s.slice(matchedOpen, gk).match(/\n/g) || []).length;
      if (gnl > 40) return false;
      gk = matchedOpen - 1;
      continue;
    }
    if (gc === '"' || gc === "'") {
      gk--;
      while (gk >= 0) {
        if (s[gk] === "\n") return false;
        if (s[gk] === gc) {
          let bs = 0;
          while (gk - 1 - bs >= 0 && s[gk - 1 - bs] === "\\") bs++;
          if (bs % 2 === 0) break;
        }
        gk--;
      }
      if (gk < 0) return false;
      gk--;
      continue;
    }
    if (gc === "}") brace++;
    else if (gc === "{") { if (brace > 0) brace--; else return false; }
    else if (gc === ")") paren++;
    else if (gc === "(") { if (paren > 0) paren--; else return false; }
    else if (gc === "]") brack++;
    else if (gc === "[") { if (brack > 0) brack--; else return false; }
    else if (brace === 0 && paren === 0 && brack === 0) {
      if (gc === ">" && gk > 0 && s[gk - 1] === "=") { gk -= 2; continue; }
      if (gc === ";") return false;
      if (gc === ">") angle++;
      else if (gc === "<") {
        angle--;
        if (angle === 0) break;
      }
    }
    gk--;
  }
  if (angle !== 0 || gk < 1 || s[gk] !== "<" || (s[gk + 1] === "/" && s[gk + 2] !== "*" && s[gk + 2] !== "/")) return false;
  const bk = skipWsAndJsCommentsBack(s, gk - 1, 0, allowJsx);
  if (bk < 0 || !/[A-Za-z0-9_$)\]]/.test(s[bk])) return false;
  let idS = bk;
  while (idS > 0 && /[A-Za-z0-9_$]/.test(s[idS - 1])) idS--;
  const ident = s.slice(idS, bk + 1);
  return !/^(?:if|else|for|while|with|do|try|finally|return|case|throw)$/.test(ident);
}

function blankCssCustomPropsInTemplateExprPreservingLines(maskFn, src, exprStart, exprEnd, allowJsx = true, depth = 0) {
  if (depth > 6 || exprEnd <= exprStart) return;
  let k = exprStart;
  let lastSig = "";
  const parenStack = [];
  while (k < exprEnd) {
    const ch = src[k];
    if (ch === "/" && k + 1 < exprEnd && src[k + 1] === "*") {
      const ce = src.indexOf("*/", k + 2);
      k = ce === -1 || ce + 2 > exprEnd ? exprEnd : ce + 2;
      continue;
    }
    if (ch === "/" && k + 1 < exprEnd && src[k + 1] === "/") {
      const nl = src.indexOf("\n", k + 2);
      k = nl === -1 || nl + 1 > exprEnd ? exprEnd : nl + 1;
      continue;
    }
    const reEnd = skipJsRegexInExpr(src, k, lastSig, exprStart, false, allowJsx);
    if (reEnd !== -1 && reEnd <= exprEnd) {
      k = reEnd;
      lastSig = "/";
      continue;
    }
    if (allowJsx) {
      const jsxEnd = skipJsxElementIfAllowed(src, k, exprEnd, lastSig, exprStart);
      if (jsxEnd !== -1) {
        k = jsxEnd;
        lastSig = ">";
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      let ek = k + 1;
      let closed = false;
      while (ek < exprEnd) {
        if (src[ek] === "\\" && ek + 1 < exprEnd) { ek += quotedEscLen(src, ek, exprEnd); continue; }
        if (src[ek] === ch) { closed = true; break; }
        if (src[ek] === "\n") break;
        ek++;
      }
      if (closed) {
        const isObjKey =
          /^\s*:/.test(src.slice(ek + 1, Math.min(exprEnd, ek + 9))) &&
          isValidJsObjKeyPos(src.slice(exprStart, exprEnd), k - exprStart);
        const isComp =
          /(?:===?|!==?)\s*$/.test(src.slice(Math.max(exprStart, k - 12), k)) ||
          /^\s*(?:===?|!==?)/.test(src.slice(ek + 1, Math.min(exprEnd, ek + 12)));
        if (!isObjKey && !isComp) {
          const rawSlice = src.slice(k + 1, ek);
          if (rawSlice.includes("--")) {
            const cleanCss = stripRawCssCommentsPreservingLines(normalizeJsCssQuoteEscapesPreservingOffsets(rawSlice));
            blankCssCustomPropDeclsPreservingLines(cleanCss, {
              allowTemplateExpr: false,
              onBlank: (bs, be) => maskFn(k + 1 + bs, k + 1 + be),
            });
          }
        }
        k = ek + 1;
        lastSig = ch;
        continue;
      }
    } else if (ch === "`") {
      let ti = k + 1;
      let tEnd = -1;
      while (ti < exprEnd) {
        const tc = src[ti];
        if (tc === "\\" && ti + 1 < exprEnd) { ti += 2; continue; }
        if (tc === "$" && ti + 1 < exprEnd && src[ti + 1] === "{") {
          const eEnd = findBalancedDelimEndSimple(src, ti + 1, "{", "}", allowJsx);
          if (eEnd === -1 || eEnd >= exprEnd) break;
          ti = eEnd + 1;
          continue;
        }
        if (tc === "`") { tEnd = ti; break; }
        ti++;
      }
      if (tEnd !== -1) {
        const isObjKey =
          /^\s*:/.test(src.slice(tEnd + 1, Math.min(exprEnd, tEnd + 9))) &&
          isValidJsObjKeyPos(src.slice(exprStart, exprEnd), k - exprStart);
        const isComp =
          /(?:===?|!==?)\s*$/.test(src.slice(Math.max(exprStart, k - 12), k)) ||
          /^\s*(?:===?|!==?)/.test(src.slice(tEnd + 1, Math.min(exprEnd, tEnd + 12)));
        if (!isObjKey && !isComp) {
          const rawSlice = src.slice(k + 1, tEnd);
          if (rawSlice.includes("--") || rawSlice.includes("${")) {
            blankCssCustomPropDeclsPreservingLines(stripCssCommentsInTemplatePreservingLines(rawSlice, allowJsx), {
              allowTemplateExpr: true,
              allowJsx,
              depth: depth + 1,
              onBlank: (bs, be) => maskFn(k + 1 + bs, k + 1 + be),
            });
          }
        }
        k = tEnd + 1;
        lastSig = "`";
        continue;
      }
    } else if (ch === "(") {
      parenStack.push(isCtrlParenAt(src, k, exprStart, allowJsx));
      lastSig = "(";
    } else if (ch === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
    } else if (!/\s/.test(ch)) {
      lastSig = ch === ">" && k > exprStart && src[k - 1] === "=" ? "=>" : ch;
    }
    k++;
  }
}

/**
 * Blank CSS custom property declarations (`--name: ...;`) while preserving newlines,
 * skipping quoted `--var:` substrings and respecting nested parentheses (e.g. `color-mix(..., var(..., rgb(...)))`).
 */
export function blankCssCustomPropDeclsPreservingLines(cssSlice, opts = {}) {
  const allowBracedExpr = Boolean(opts?.allowBracedExpr);
  const allowTemplateExpr = Boolean(opts?.allowTemplateExpr);
  const allowJsx = opts?.allowJsx !== undefined ? Boolean(opts.allowJsx) : allowTemplateExpr;
  const depth = Number(opts?.depth || 0);
  const onBlank = typeof opts?.onBlank === "function" ? opts.onBlank : null;
  const s = String(cssSlice || "");
  const chars = s.split("");
  const maskAndNotify = (startIdx, stopIdx) => {
    maskRangePreservingLines(chars, startIdx, stopIdx);
    if (onBlank) onBlank(startIdx, stopIdx);
  };
  let i = 0;
  let quote = null;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        if (allowTemplateExpr) {
          const esc = advanceTemplateEscapeInsideQuote(s, i, s.length, quote);
          i = esc.nextIdx;
          continue;
        }
        i += quotedEscLen(s, i, s.length);
        continue;
      }
      if (allowTemplateExpr && ch === "$" && s[i + 1] === "{") {
        const openB = i + 1;
        const endB = findBalancedDelimEndSimple(s, openB, "{", "}", allowJsx);
        if (endB !== -1) {
          i = endB + 1;
          continue;
        }
      }
      if (ch === quote || ch === "\n") quote = null;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      i = allowTemplateExpr ? advanceTemplateEscapeOutsideQuote(s, i, s.length) : i + 2;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const ce = allowTemplateExpr
        ? findTemplateBlockCommentEnd(s, i, s.length, false, allowJsx)
        : (() => {
            const idx = s.indexOf("*/", i + 2);
            return idx === -1 ? -1 : idx + 2;
          })();
      i = ce === -1 ? s.length : ce;
      continue;
    }
    if ((allowBracedExpr && ch === "{") || (allowTemplateExpr && ch === "$" && s[i + 1] === "{")) {
      const openB = ch === "$" ? i + 1 : i;
      const endB = findBalancedDelimEndSimple(s, openB, "{", "}", allowJsx);
      if (endB !== -1) {
        if (allowTemplateExpr && ch === "$") {
          blankCssCustomPropsInTemplateExprPreservingLines(maskAndNotify, s, openB + 1, endB, allowJsx, depth + 1);
        }
        i = endB + 1;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "-" && s[i + 1] === "-") {
      const prev = i > 0 ? s[i - 1] : "";
      if (!/[a-zA-Z0-9_.&$-]/.test(prev)) {
        const m = /^--[a-zA-Z0-9_-]+\s*:(?!:)/.exec(s.slice(i, i + 128));
        if (m) {
          let bp = i - 1;
          while (bp >= 0 && (s[bp] === " " || s[bp] === "\t")) bp--;
          const isBracketBound = bp >= 0 && s[bp] === "[";
          let j = i + m[0].length;
          let parenDepth = 0;
          let bracketDepth = 0;
          let interpDepth = 0;
          let declQuote = null;
          let stop = s.length;
          while (j < s.length) {
            const dc = s[j];
            if (declQuote) {
              if (dc === "\\" && j + 1 < s.length) {
                if (allowTemplateExpr) {
                  const esc = advanceTemplateEscapeInsideQuote(s, j, s.length, declQuote);
                  j = esc.nextIdx;
                  continue;
                }
                j += quotedEscLen(s, j, s.length);
                continue;
              }
              if (allowTemplateExpr && dc === "$" && s[j + 1] === "{") {
                const openB = j + 1;
                const endB = findBalancedDelimEndSimple(s, openB, "{", "}", allowJsx);
                if (endB !== -1) {
                  j = endB + 1;
                  continue;
                }
              }
              if (dc === declQuote || dc === "\n") declQuote = null;
              j++;
              continue;
            }
            if (dc === "\\" && j + 1 < s.length) {
              j = allowTemplateExpr ? advanceTemplateEscapeOutsideQuote(s, j, s.length) : j + 2;
              continue;
            }
            if (dc === "/" && s[j + 1] === "*") {
              const ce = allowTemplateExpr
                ? findTemplateBlockCommentEnd(s, j, s.length, false, allowJsx)
                : (() => {
                    const idx = s.indexOf("*/", j + 2);
                    return idx === -1 ? -1 : idx + 2;
                  })();
              j = ce === -1 ? s.length : ce;
              continue;
            }
            if (((allowBracedExpr && dc === "{") || (allowTemplateExpr && dc === "$" && s[j + 1] === "{")) && interpDepth === 0) {
              const openB = dc === "$" ? j + 1 : j;
              const endB = findBalancedDelimEndSimple(s, openB, "{", "}", allowJsx);
              if (endB !== -1) {
                j = endB + 1;
                continue;
              }
            }
            if (dc === '"' || dc === "'") {
              declQuote = dc;
              j++;
              continue;
            }
            if (dc === "#" && s[j + 1] === "{") {
              interpDepth++;
              j += 2;
              continue;
            }
            if (dc === "(") {
              parenDepth++;
              j++;
              continue;
            }
            if (dc === ")") {
              if (parenDepth === 0 && interpDepth === 0) {
                stop = j;
                break;
              }
              parenDepth--;
              j++;
              continue;
            }
            if (dc === "[") {
              bracketDepth++;
              j++;
              continue;
            }
            if (dc === "]") {
              if (isBracketBound && bracketDepth === 0 && parenDepth === 0 && interpDepth === 0) {
                stop = j;
                break;
              }
              if (bracketDepth > 0) bracketDepth--;
              j++;
              continue;
            }
            if (dc === "}" && interpDepth > 0) {
              interpDepth--;
              j++;
              continue;
            }
            if ((dc === ";" || dc === "}" || dc === "{") && parenDepth === 0 && interpDepth === 0) {
              stop = dc === ";" ? j + 1 : j;
              break;
            }
            j++;
          }
          maskAndNotify(i, stop);
          i = stop;
          continue;
        }
      }
    }
    i++;
  }
  return chars.join("");
}

// dsaf/hardcoded-color: colour literals in a place where they are not a theme colour. `text` is the source with the
// same offsets as the scan surface (comments blanked), [start, end) the literal. Returns the reason, or null:
//   "alpha-zero"     fully transparent (`rgba(0,0,0,0)`, `#0000`): the keyword `transparent`, which is never reported
//   "var-fallback"   the fallback argument of `var(--token, <literal>)`: the token is the value, the literal a safety net
//   "mask"           a stop in `mask` / `mask-image` / `mask-border*` (and `-webkit-`): only its alpha is used
//   "sass-variable"  a top-level Sass variable definition (`$red-1: #ffe3e3;`): a token definition, like `--x:` in :root
//   "color-picker"   a hue spectrum or saturation/value plane in a colour-picker rule: content, not theme
const HC_PURE_HUES = new Set(["255,0,0", "255,255,0", "0,255,0", "0,255,255", "0,0,255", "255,0,255"]);
const HC_NAMED_RGB = { red: "255,0,0", yellow: "255,255,0", lime: "0,255,0", aqua: "0,255,255", cyan: "0,255,255", blue: "0,0,255", fuchsia: "255,0,255", magenta: "255,0,255", black: "0,0,0", white: "255,255,255" };
const HC_PICKER_CONTEXT_RE = /colou?r[-_ ]?(?:picker|wheel|area|plane|slider|spectrum|input)|saturation|\bhue\b|[-_]hue|hue[-_]/i;
function hcNumber(t) {
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+))(%?)\s*$/.exec(String(t));
  if (!m) return NaN;
  return m[2] ? Number(m[1]) / 100 : Number(m[1]);
}
/** Alpha of a colour literal (hex or functional), or NaN when it is not written as a number. */
export function colorLiteralAlpha(lit) {
  const s = String(lit || "").trim();
  const hex = /^#([0-9a-f]{3,8})$/i.exec(s);
  if (hex) {
    const h = hex[1];
    if (h.length === 4) return parseInt(h[3] + h[3], 16) / 255;
    if (h.length === 8) return parseInt(h.slice(6), 16) / 255;
    return h.length === 3 || h.length === 6 ? 1 : NaN;
  }
  const fn = /^([a-z-]+)\(([\s\S]*)\)$/i.exec(s);
  if (!fn || !/^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)$/i.test(fn[1])) return NaN;
  const inner = fn[2];
  if (/\bvar\s*\(|\$|@|calc\s*\(/i.test(inner)) return NaN;
  if (inner.includes("/")) return hcNumber(inner.slice(inner.lastIndexOf("/") + 1));
  const parts = inner.split(",");
  if (parts.length === 4) return hcNumber(parts[3]);
  return 1;
}
function hcRgbKey(lit) {
  const s = String(lit || "").trim().toLowerCase();
  if (HC_NAMED_RGB[s]) return HC_NAMED_RGB[s];
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s);
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].replace(/./g, "$&$&") : hex[1];
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).join(",");
  }
  const fn = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(s);
  return fn ? `${fn[1]},${fn[2]},${fn[3]}` : null;
}
// The declaration around `start`: scans back to the `;`, `{` or `}` that opens it (outside parentheses).
function hcDeclarationAt(text, start) {
  let depth = 0;
  let k = start - 1;
  for (; k >= 0 && start - k < 6000; k--) {
    const c = text[k];
    if (c === ")") depth++;
    else if (c === "(") depth = Math.max(0, depth - 1);
    else if ((c === ";" || c === "{" || c === "}") && depth === 0) break;
  }
  const segStart = k + 1;
  const seg = text.slice(segStart, start);
  let property = null;
  let colonAt = -1;
  for (const m of seg.matchAll(/([A-Za-z_-][\w-]*)["']?\s*:(?!:)/g)) {
    const before = seg.slice(0, m.index);
    const d = (before.match(/\(/g) || []).length - (before.match(/\)/g) || []).length;
    if (d === 0) {
      property = m[1];
      colonAt = segStart + m.index + m[0].length;
    }
  }
  if (property) property = property.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`).replace(/^webkit-/, "-webkit-").toLowerCase();
  // the value runs to the next `;` / `}` / `,"` outside parentheses
  let end = colonAt === -1 ? start : colonAt;
  for (let d = 0; end < text.length && end - start < 6000; end++) {
    const c = text[end];
    if (c === "(") d++;
    else if (c === ")") d = Math.max(0, d - 1);
    else if ((c === ";" || c === "}" || c === "{" || c === "\n") && d === 0) break;
  }
  const openBrace = k >= 0 && text[k] === "{" ? k : text.lastIndexOf("{", k);
  const selectorStart = Math.max(text.lastIndexOf("}", openBrace - 1), text.lastIndexOf(";", openBrace - 1)) + 1;
  return {
    segStart,
    statement: seg,
    property,
    value: colonAt === -1 ? "" : text.slice(colonAt, end),
    selector: openBrace > 0 ? text.slice(selectorStart, openBrace) : "",
  };
}
function hcInVarFallback(text, start) {
  let depth = 0;
  for (let k = start - 1; k >= 0 && start - k < 4000; k--) {
    const c = text[k];
    if (c === ")") depth++;
    else if (c === "(") {
      if (depth > 0) {
        depth--;
        continue;
      }
      if (/\bvar\s*$/i.test(text.slice(Math.max(0, k - 8), k))) {
        let d = 0;
        for (let j = k + 1; j < start; j++) {
          if (text[j] === "(") d++;
          else if (text[j] === ")") d--;
          else if (text[j] === "," && d === 0) return true;
        }
        return false;
      }
    } else if ((c === ";" || c === "{" || c === "}") && depth === 0) return false;
  }
  return false;
}
function hcBraceDepthAt(text, pos) {
  const t = text.slice(0, pos).replace(/#\{[^{}]*\}/g, "");
  return (t.match(/\{/g) || []).length - (t.match(/\}/g) || []).length;
}
function hcColorLiterals(value) {
  const out = [];
  for (const m of String(value).matchAll(/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\([^()]*\)|\b(?:transparent|red|yellow|lime|aqua|cyan|blue|fuchsia|magenta|black|white)\b|\b[a-z]{3,}\b/gi)) out.push(m[0]);
  return out;
}
function hcIsPickerSpectrum(value) {
  if (!/gradient\s*\(/i.test(value)) return false;
  const lits = hcColorLiterals(value.replace(/\b(?:repeating-)?(?:linear|radial|conic)-gradient\b|\b(?:to|top|bottom|left|right|from|at|in|deg|turn|circle|ellipse|closest|farthest|side|corner)\b/gi, " "));
  const hues = new Set();
  let plane = true;
  for (const lit of lits) {
    if (/^transparent$/i.test(lit)) continue;
    const key = hcRgbKey(lit);
    if (key && HC_PURE_HUES.has(key)) hues.add(key);
    if (key !== "0,0,0" && key !== "255,255,255") plane = false;
  }
  return hues.size >= 5 || (plane && lits.some((l) => !/^transparent$/i.test(l)));
}
export function hardcodedColorExemption(text, start, end, options = {}) {
  const src = String(text || "");
  if (!(start >= 0 && end <= src.length)) return null;
  const lit = src.slice(start, end);
  if (colorLiteralAlpha(lit) === 0) return "alpha-zero";
  if (hcInVarFallback(src, start)) return "var-fallback";
  const decl = hcDeclarationAt(src, start);
  if (decl.property === "initial-value") return "registered-property"; // only valid in @property, which defines a token
  if (decl.property && /^(?:-webkit-)?mask(?:-image|-border(?:-source)?)?$/.test(decl.property)) return "mask";
  if (/\.(?:scss|sass)$/i.test(options.filePath || "") && /^\s*\$[\w-]+\s*:/.test(decl.statement) && hcBraceDepthAt(src, decl.segStart) === 0) return "sass-variable";
  if (decl.property && /^background(?:-image)?$/.test(decl.property) && HC_PICKER_CONTEXT_RE.test(`${options.filePath || ""} ${decl.selector}`) && hcIsPickerSpectrum(decl.value)) {
    return "color-picker";
  }
  return null;
}

export function findHardcodedColorFunctions(src) {
  const s = String(src || "");
  const out = [];
  const headRe = /\b(rgba?|hsla?|hwb|lch|oklch|lab|oklab|color-mix|light-dark|color)\(/gi;
  let cursor = 0;
  let m;
  while ((m = headRe.exec(s)) !== null) {
    if (m.index < cursor) continue;
    const prev = m.index > 0 ? s[m.index - 1] : "";
    if (prev === "." || prev === "$" || prev === "-") continue;
    const fnName = m[1].toLowerCase();
    const openIdx = m.index + m[0].length - 1;
    let depth = 1;
    let q = null;
    let i = openIdx + 1;
    let aborted = false;
    const hardStop = Math.min(s.length, openIdx + 512);
    while (i < hardStop && depth > 0) {
      const ch = s[i];
      if (q) {
        if (ch === "\\" && i + 1 < hardStop) {
          i += quotedEscLen(s, i, hardStop);
          continue;
        }
        if (ch === q || ch === "\n") q = null;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        q = ch;
        i++;
        continue;
      }
      if (ch === ";" || ch === "{" || ch === "}" || ch === "<" || ch === ">") {
        aborted = true;
        break;
      }
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      i++;
    }
    if (aborted || depth !== 0) {
      cursor = openIdx + 1;
      headRe.lastIndex = cursor;
      continue;
    }
    const full = s.slice(m.index, i);
    const inner = s.slice(openIdx + 1, i - 1).trim();
    cursor = openIdx + 1;
    headRe.lastIndex = cursor;
    if (!inner || /^["']/.test(inner)) continue;
    if (fnName === "color") {
      const isStdColorSpace = /^(?:srgb|srgb-linear|display-p3(?:-linear)?|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?|--[a-z0-9_-]+)\s+(?=[\d.+-]|none\b|(?:calc|min|max|clamp|var)\()/i;
      const isRelColorSpace = /^from\s+\S[\s\S]*\s+(?:srgb|srgb-linear|display-p3(?:-linear)?|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?|--[a-z0-9_-]+)(?:\s+|$)/i;
      if (!isStdColorSpace.test(inner) && !isRelColorSpace.test(inner)) {
        continue;
      }
    } else if (fnName === "color-mix") {
      if (!/^in\s+[a-z0-9-]+\b/i.test(inner) || !inner.includes(",")) {
        continue;
      }
    } else if (fnName === "light-dark") {
      if (
        !inner.includes(",") ||
        (!/(?<![&\\#.])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})(?![0-9a-f_-])/i.test(inner) &&
          !/\b(?:rgba?|hsla?|hwb|lch|oklch|lab|oklab|color-mix|light-dark|color)\(/i.test(inner))
      ) {
        continue;
      }
    } else if (!/(?:\d|from\s+|none\b|calc\(|var\()/i.test(inner)) {
      continue;
    }
    cursor = i;
    headRe.lastIndex = cursor;
    out.push({ index: m.index, text: full });
  }
  return out;
}

function replaceBalancedCssVarCalls(str) {
  const s = String(str || "");
  let out = "";
  let pos = 0;
  const re = /\bvar\s*\(\s*--/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m.index < pos) continue;
    if (m.index > 0 && /[a-zA-Z0-9_-]/.test(s[m.index - 1])) continue;
    const openIdx = s.indexOf("(", m.index);
    const closeIdx = findBalancedDelimEndSimple(s, openIdx, "(", ")", false, false, true);
    if (closeIdx !== -1) {
      out += s.slice(pos, m.index) + "var(--_)";
      pos = closeIdx + 1;
      re.lastIndex = pos;
    }
  }
  return out + s.slice(pos);
}

function collectBalancedCssVarSpans(str) {
  const s = String(str || "");
  const spans = [];
  let pos = 0;
  const re = /\bvar\s*\(\s*--/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m.index < pos) continue;
    if (m.index > 0 && /[a-zA-Z0-9_-]/.test(s[m.index - 1])) continue;
    const openIdx = s.indexOf("(", m.index);
    const closeIdx = findBalancedDelimEndSimple(s, openIdx, "(", ")", false, false, true);
    if (closeIdx !== -1) {
      spans.push([m.index, closeIdx + 1]);
      pos = closeIdx + 1;
      re.lastIndex = pos;
    }
  }
  return spans;
}

function splitTopLevelCssCommaArgs(inner) {
  const s = String(inner || "");
  const parts = [];
  let start = 0;
  let depth = 0;
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\" && i + 1 < s.length) i++;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === "(") depth++;
    else if (c === ")" && depth > 0) depth--;
    else if (c === "," && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

function splitFirstTopLevelSlash(inner) {
  const s = String(inner || "");
  let depth = 0;
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\" && i + 1 < s.length) i++;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === "(") depth++;
    else if (c === ")" && depth > 0) depth--;
    else if (c === "/" && depth === 0) return [s.slice(0, i), s.slice(i + 1)];
  }
  return null;
}

function isSingleColorFnTokenized(fnName, inner) {
  const normInner = replaceBalancedCssVarCalls(inner).trim();
  if (!/\bvar\(\s*--/i.test(normInner)) return false;
  if (/^from\s+/i.test(normInner)) {
    const rest = normInner.replace(/^from\s+/i, "").trimStart();
    if (/^var\(\s*--/i.test(rest) || /^currentcolor(?=$|[\s/])/i.test(rest)) return true;
    const fm = /^([a-z-]+)\(/i.exec(rest);
    if (fm) {
      const closeIdx = findBalancedDelimEndSimple(rest, fm[0].length - 1, "(", ")", false, false, true);
      if (closeIdx !== -1) return isTokenizedColorFn(rest.slice(0, closeIdx + 1));
    }
    return false;
  }
  const slashParts = splitFirstTopLevelSlash(normInner);
  if (slashParts) {
    let basePart = slashParts[0];
    if (fnName === "color") {
      basePart = basePart.replace(/^\s*(?:srgb|srgb-linear|display-p3(?:-linear)?|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?|--[a-z0-9_-]+)\s+/i, "");
    }
    return /\bvar\(\s*--/i.test(basePart);
  }
  const commaArgs = splitTopLevelCssCommaArgs(normInner);
  if (commaArgs.length === 4 || commaArgs.length === 2) {
    return /\bvar\(\s*--/i.test(commaArgs.slice(0, -1).join(","));
  }
  return /\bvar\(\s*--/i.test(normInner);
}

export function isTokenizedColorFn(fnText) {
  const s = String(fnText || "");
  if (!/\bvar\(\s*--/i.test(s)) return false;
  const topBare = replaceBalancedCssVarCalls(maskCssUrlsPreservingLines(s, { onlyWithHash: false }));
  if (/(?<![&\\#.])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/.test(topBare)) {
    return false;
  }
  const varSpans = collectBalancedCssVarSpans(s);
  const checkedCompositeSpans = [];
  const re = /\b(color-mix|light-dark)\s*\(/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (varSpans.some(([vs, ve]) => m.index > vs && m.index < ve)) continue;
    if (m.index > 0 && /[a-zA-Z0-9_-]/.test(s[m.index - 1])) continue;
    const openIdx = s.indexOf("(", m.index);
    const closeIdx = findBalancedDelimEndSimple(s, openIdx, "(", ")", false, false, true);
    if (closeIdx === -1) continue;
    const inner = s.slice(openIdx + 1, closeIdx);
    const args = splitTopLevelCssCommaArgs(inner);
    const fnName = m[1].toLowerCase();
    const branches = fnName === "color-mix" ? args.slice(1) : args;
    for (const branch of branches) {
      const replaced = replaceBalancedCssVarCalls(branch);
      if (/(?<![&\\#.])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/.test(replaced)) {
        return false;
      }
      if (findHardcodedColorFunctions(replaced).some((sub) => !isTokenizedColorFn(sub.text))) {
        return false;
      }
      const subLdRe = /\blight-dark\s*\(/gi;
      let ldm;
      while ((ldm = subLdRe.exec(replaced)) !== null) {
        if (ldm.index > 0 && /[a-zA-Z0-9_-]/.test(replaced[ldm.index - 1])) continue;
        const ldOpen = replaced.indexOf("(", ldm.index);
        const ldClose = findBalancedDelimEndSimple(replaced, ldOpen, "(", ")", false, false, true);
        if (ldClose !== -1 && !isTokenizedColorFn(replaced.slice(ldm.index, ldClose + 1))) {
          return false;
        }
      }
    }
    checkedCompositeSpans.push([m.index, closeIdx + 1]);
    re.lastIndex = closeIdx + 1;
  }
  for (const fn of findHardcodedColorFunctions(s)) {
    if (varSpans.some(([vs, ve]) => fn.index > vs && fn.index < ve)) continue;
    if (checkedCompositeSpans.some(([cs, ce]) => fn.index >= cs && fn.index < ce)) continue;
    const fm = /^([a-z-]+)\s*\(/i.exec(fn.text);
    if (!fm) continue;
    const fnName = fm[1].toLowerCase();
    if (fnName === "color-mix" || fnName === "light-dark") continue;
    const openIdx = fn.text.indexOf("(");
    const closeIdx = findBalancedDelimEndSimple(fn.text, openIdx, "(", ")", false, false, true);
    if (closeIdx !== -1 && !isSingleColorFnTokenized(fnName, fn.text.slice(openIdx + 1, closeIdx))) {
      return false;
    }
  }
  return true;
}

export const extractTwArbitraryBracket = sharedExtractTwArbitraryBracket;

export function isTokenizedTwArbitraryColor(tok) {
  const innerBracket = extractTwArbitraryBracket(tok);
  if (!innerBracket) return false;
  const inner = innerBracket
    .replace(
      /^(?:color|background(?:-color|-image)?|border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-color)?|outline(?:-color)?|(?:box|text)-shadow|fill|stroke|accent-color|caret-color|shadow|image|length):/i,
      ""
    )
    .trim();
  if (!inner || inner.startsWith("#")) return false;
  const normFn = inner.replace(/--[a-zA-Z0-9_-]+|_/g, (m) => (m === "_" ? " " : m));
  return isTokenizedColorFn(normFn);
}

function isJsxStartAllowedAt(src, ltIdx, lastSig, minStart = 0) {
  if (lastSig === "" || lastSig === "control)" || lastSig === "=>" || /[=([,:;?&|{}]/.test(lastSig)) return true;
  const prevEnd = skipWsAndJsCommentsBack(src, ltIdx - 1, minStart, true);
  const pre96 = prevEnd >= minStart ? src.slice(Math.max(minStart, prevEnd - 95), prevEnd + 1) : "";
  if (lastSig === ">" || lastSig === "jsx>") {
    return /(?:=>|(?:^|[^*])\/>|<\/[A-Za-z0-9_.:-]*\s*>)\s*$/.test(pre96);
  }
  if (lastSig === "+" || lastSig === "-") {
    if (pre96.endsWith("++") || pre96.endsWith("--")) return false;
    return lastSig === "+";
  }
  if (lastSig === "!") {
    if (isTsNonNullBang(src, ltIdx, minStart, true, true)) return false;
    let b = skipWsAndBlockCommentsBack(src, prevEnd - 1, minStart, false, true);
    while (b >= minStart && src[b] === "!") {
      b = skipWsAndBlockCommentsBack(src, b - 1, minStart, false, true);
    }
    if (b >= minStart && /['"`]/.test(src[b])) return false;
    return true;
  }
  return /(?:^|[^\w$.])(?:return|case|throw|else|default|yield|await|void)\s*$|=>\s*$/.test(pre96.slice(-24));
}

/**
 * How many levels of real call-stack nesting the markup scanners accept (a JSX attribute expression inside a JSX
 * attribute expression, a `${…}` / `{…}` range inside another in `scanMarkupContexts`). Beyond it they throw
 * `DSAF_TOO_DEEP` instead of running into "Maximum call stack size exceeded" at a depth that depends on the platform.
 */
export const MAX_MARKUP_NEST_DEPTH = 256;
export const tooDeeplyNestedError = () =>
  Object.assign(new Error(`too-deeply-nested (> ${MAX_MARKUP_NEST_DEPTH} levels)`), { code: "DSAF_TOO_DEEP" });

// A JSX attribute expression that holds a tag is matched again by each enclosing attribute, which doubled the work per
// level (24 levels did not finish). Nested calls (nestDepth > 0) remember their result for the string being scanned;
// top-level calls, which is every call in ordinary code, skip the cache.
const BALANCED_DELIM_CACHE = new Map();
export function findBalancedDelimEndSimple(s, openIdx, openCh, closeCh, allowJsx = false, stopOnUnmatchedCloseTag = false, isCss = false, nestDepth = 0) {
  let srcEntry = null;
  let modeMap = null;
  if (typeof s === "string" && s.length >= 256 && openCh !== closeCh && nestDepth <= 32) {
    srcEntry = BALANCED_DELIM_CACHE.get(s);
    if (!srcEntry) {
      srcEntry = new Map();
      if (BALANCED_DELIM_CACHE.size >= 8) {
        BALANCED_DELIM_CACHE.delete(BALANCED_DELIM_CACHE.keys().next().value);
      }
      BALANCED_DELIM_CACHE.set(s, srcEntry);
    } else {
      BALANCED_DELIM_CACHE.delete(s);
      BALANCED_DELIM_CACHE.set(s, srcEntry);
    }
    const modeKey = `${openCh}${closeCh}${allowJsx ? 1 : 0}${stopOnUnmatchedCloseTag ? 1 : 0}${isCss ? 1 : 0}`;
    modeMap = srcEntry.get(modeKey);
    if (!modeMap) {
      modeMap = new Map();
      srcEntry.set(modeKey, modeMap);
    }
    const hit = modeMap.get(openIdx);
    if (hit !== undefined) return hit;
  }
  return findBalancedDelimEndCore(s, openIdx, openCh, closeCh, allowJsx, stopOnUnmatchedCloseTag, isCss, nestDepth, srcEntry, modeMap);
}
function findBalancedDelimEndCore(s, openIdx, openCh, closeCh, allowJsx, stopOnUnmatchedCloseTag, isCss, nestDepth, srcEntry = null, modeMap = null) {
  // Iterative on purpose: `${…}` inside a template literal and `{…}` inside JSX used to be self-calls, and a file with a
  // few thousand nested template literals overflowed the call stack. A nested scan now saves the outer scan's state in
  // `frames` and restarts the loop; when it finds its closer the outer state is restored and the loop goes on after it.
  // Every `return -1` of a nested scan made each outer scan return -1 as well, so those stay plain returns.
  let depth = 1;
  let quote = null;
  let lastSig = openCh;
  let parenStack = [];
  let jsxStack = [];
  let frames = null;
  const getModeMap = (oCh, cCh, aJsx, sClose, css) => {
    if (!srcEntry) return null;
    const k = `${oCh}${cCh}${aJsx ? 1 : 0}${sClose ? 1 : 0}${css ? 1 : 0}`;
    let m = srcEntry.get(k);
    if (!m) {
      m = new Map();
      srcEntry.set(k, m);
    }
    return m;
  };
  let frameModeMap = modeMap || getModeMap(openCh, closeCh, allowJsx, stopOnUnmatchedCloseTag, isCss);
  const openStack = srcEntry ? [[frameModeMap, openIdx]] : null;
  const failAll = () => {
    if (srcEntry) {
      if (openStack) {
        for (const [m, o] of openStack) {
          if (m) m.set(o, -1);
        }
      }
      const markParens = (pStack, aJsx, css) => {
        if (!pStack || pStack.length === 0) return;
        const pm = getModeMap("(", ")", aJsx, stopOnUnmatchedCloseTag, css);
        if (!pm) return;
        for (const p of pStack) pm.set(p.idx, -1);
      };
      markParens(parenStack, allowJsx, isCss);
      if (frames) {
        for (let f = 0; f < frames.length; f += 10) {
          markParens(frames[f + 7], frames[f + 3], frames[f + 4]);
        }
      }
    }
    return -1;
  };
  for (let i = openIdx + 1; i < s.length; i++) {
    const ch = s[i];
    if (jsxStack.length > 0) {
      if (ch === "{") {
        const subMap = getModeMap("{", "}", true, stopOnUnmatchedCloseTag, false);
        const cached = subMap?.get(i);
        if (cached !== undefined) {
          if (cached === -1) return failAll();
          i = cached;
          lastSig = "}";
          continue;
        }
        (frames ||= []).push(openIdx, openCh, closeCh, allowJsx, isCss, depth, quote, parenStack, jsxStack, frameModeMap);
        frameModeMap = subMap;
        if (openStack && frameModeMap) openStack.push([frameModeMap, i]);
        openIdx = i;
        openCh = "{";
        closeCh = "}";
        allowJsx = true;
        isCss = false;
        depth = 1;
        quote = null;
        lastSig = "{";
        parenStack = [];
        jsxStack = [];
        continue;
      }
      if (ch === "<" && s[i + 1] === "/") {
        const closeM = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(i, Math.min(s.length, i + 80)));
        if (closeM) {
          const cTag = (closeM[1] || "").toLowerCase();
          if (!cTag) jsxStack.pop();
          else {
            for (let k = jsxStack.length - 1; k >= 0; k--) {
              if (jsxStack[k] === cTag) {
                jsxStack.length = k;
                break;
              }
            }
          }
          i += closeM[0].length - 1;
          if (jsxStack.length === 0) lastSig = ">";
          continue;
        }
      }
      if (ch === "<" && s.startsWith("<!--", i)) {
        const ce = htmlCommentCloseAt(s, i);
        if (ce === -1) return failAll();
        i = ce + 2;
        continue;
      }
      if (ch === "<") {
        if (s.startsWith("<>", i)) {
          jsxStack.push("");
          i += 1;
          continue;
        }
        const tagObj = parseMarkupOpenTagCore(s, i, true, false, { fullSrc: s, fullOffset: 0, minOffset: openIdx + 1, nestDepth: nestDepth + 1 });
        if (tagObj) {
          const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagObj.tag);
          if (!tagObj.selfClosing && !isVoidHtml) jsxStack.push(tagObj.tag);
          i = tagObj.end - 1;
          continue;
        }
      }
      continue;
    }
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        i += quotedEscLen(s, i, s.length) - 1;
        continue;
      }
      if (quote === "`" && ch === "$" && s[i + 1] === "{") {
        const subMap = getModeMap("{", "}", allowJsx, stopOnUnmatchedCloseTag, false);
        const cached = subMap?.get(i + 1);
        if (cached !== undefined) {
          if (cached === -1) return failAll();
          i = cached;
          lastSig = "}";
          continue;
        }
        (frames ||= []).push(openIdx, openCh, closeCh, allowJsx, isCss, depth, quote, parenStack, jsxStack, frameModeMap);
        i += 1;
        frameModeMap = subMap;
        if (openStack && frameModeMap) openStack.push([frameModeMap, i]);
        openIdx = i;
        openCh = "{";
        closeCh = "}";
        isCss = false;
        depth = 1;
        quote = null;
        lastSig = "{";
        parenStack = [];
        jsxStack = [];
        continue;
      }
      if (ch === quote || (quote !== "`" && ch === "\n")) {
        if (ch !== "\n") lastSig = ch;
        quote = null;
      }
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const ce = s.indexOf("*/", i + 2);
      if (ce === -1) return failAll();
      i = ce + 1;
      continue;
    }
    if (!isCss && ch === "/" && s[i + 1] === "/") {
      const nl = s.indexOf("\n", i + 2);
      if (nl === -1) return failAll();
      i = nl;
      continue;
    }
    const reEnd = isCss ? -1 : skipJsRegexInExpr(s, i, lastSig, openIdx + 1, true, allowJsx);
    if (reEnd !== -1) {
      i = reEnd - 1;
      lastSig = "/";
      continue;
    }
    if (
      (allowJsx || stopOnUnmatchedCloseTag) &&
      ch === "<" &&
      s.startsWith("<!--", i) &&
      isJsxStartAllowedAt(s, i, lastSig, openIdx + 1)
    ) {
      const ce = htmlCommentCloseAt(s, i);
      if (ce === -1) return failAll();
      i = ce + 2;
      continue;
    }
    if (
      stopOnUnmatchedCloseTag &&
      ch === "<" &&
      s[i + 1] === "/" &&
      /^<\/(?:[A-Za-z][A-Za-z0-9_.:-]*\s*>|>)/.test(s.slice(i, Math.min(s.length, i + 80)))
    ) {
      return failAll();
    }
    if (allowJsx && ch === "<" && isJsxStartAllowedAt(s, i, lastSig, openIdx + 1)) {
      if (s.startsWith("<>", i)) {
        jsxStack.push("");
        i += 1;
        continue;
      }
      const tagObj = parseMarkupOpenTagCore(s, i, true, false, { fullSrc: s, fullOffset: 0, minOffset: openIdx + 1, nestDepth: nestDepth + 1 });
      if (tagObj) {
        const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagObj.tag);
        if (!tagObj.selfClosing && !isVoidHtml) jsxStack.push(tagObj.tag);
        else lastSig = ">";
        i = tagObj.end - 1;
        continue;
      }
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(") {
      const isCtrl = isCtrlParenAt(s, i, openIdx + 1, allowJsx);
      if (openCh === "(") {
        const cached = frameModeMap?.get(i);
        if (cached !== undefined) {
          if (cached === -1) return failAll();
          i = cached;
          lastSig = isCtrl ? "control)" : ")";
          continue;
        }
        depth++;
        if (openStack && frameModeMap) openStack.push([frameModeMap, i]);
      }
      parenStack.push({ isCtrl, idx: i });
      lastSig = "(";
    } else if (ch === ")") {
      const pEntry = parenStack.length > 0 ? parenStack.pop() : null;
      lastSig = pEntry && pEntry.isCtrl ? "control)" : ")";
      if (closeCh === ")") {
        depth--;
        if (openStack && openStack.length > 0) {
          const [m, o] = openStack.pop();
          if (m && i - o >= 16) m.set(o, i);
        }
        if (depth === 0) return i;
      }
    } else if (ch === openCh) {
      const cached = frameModeMap?.get(i);
      if (cached !== undefined) {
        if (cached === -1) return failAll();
        i = cached;
        lastSig = closeCh;
        continue;
      }
      depth++;
      if (openStack && frameModeMap) openStack.push([frameModeMap, i]);
      lastSig = ch;
    } else if (ch === closeCh) {
      depth--;
      if (openStack && openStack.length > 0) {
        const [m, o] = openStack.pop();
        if (m && i - o >= 16) m.set(o, i);
      }
      if (depth === 0) {
        if (!frames || frames.length === 0) return i;
        frameModeMap = frames.pop();
        jsxStack = frames.pop();
        parenStack = frames.pop();
        quote = frames.pop();
        depth = frames.pop();
        isCss = frames.pop();
        allowJsx = frames.pop();
        closeCh = frames.pop();
        openCh = frames.pop();
        openIdx = frames.pop();
        lastSig = "}";
        continue;
      }
      lastSig = ch;
    } else if (!/\s/.test(ch)) {
      lastSig = ch === ">" && i > openIdx + 1 && s[i - 1] === "=" ? "=>" : ch;
    }
  }
  return failAll();
}

const JSX_SKIP_CACHE = new Map();

export function skipJsxElementIfAllowed(s, ltIdx, endLimit = s.length, lastSig = "", minStart = 0) {
  if (s[ltIdx] !== "<" || !isJsxStartAllowedAt(s, ltIdx, lastSig, minStart)) return -1;
  let limitMap = null;
  if (s.length >= 256) {
    let byLim = JSX_SKIP_CACHE.get(s);
    if (!byLim) byLim = new Map();
    pushLru(JSX_SKIP_CACHE, s, byLim);
    limitMap = byLim.get(endLimit);
    if (!limitMap) limitMap = new Map();
    pushLru(byLim, endLimit, limitMap, 32);
    const hit = limitMap.get(ltIdx);
    if (hit !== undefined) return hit;
  }
  const jsxStack = [];
  const openLtPositions = [ltIdx];
  const failJsx = () => {
    if (limitMap) {
      for (const pos of openLtPositions) limitMap.set(pos, -1);
    }
    return -1;
  };
  let i = ltIdx;
  if (s.startsWith("<>", ltIdx)) {
    jsxStack.push("");
    i = ltIdx + 2;
  } else {
    const firstTag = parseMarkupOpenTagCore(s, ltIdx, true);
    if (!firstTag || firstTag.end > endLimit) return failJsx();
    const tagLower = String(firstTag.tag || "").toLowerCase();
    const isVoidHtml = /^[a-z]/.test(s[ltIdx + 1] || "") && VOID_HTML_TAGS.has(tagLower);
    if (firstTag.selfClosing || isVoidHtml) return firstTag.end;
    jsxStack.push(tagLower);
    i = firstTag.end;
  }
  while (i < endLimit && jsxStack.length > 0) {
    const ch = s[i];
    if (ch === "{") {
      const sub = findBalancedDelimEndSimple(s, i, "{", "}", true);
      if (sub === -1 || sub >= endLimit) return failJsx();
      i = sub + 1;
      continue;
    }
    if (ch === "<" && s[i + 1] === "/") {
      const closeM = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(i, Math.min(endLimit, i + 80)));
      if (closeM) {
        const cTag = (closeM[1] || "").toLowerCase();
        if (!cTag) {
          jsxStack.pop();
          openLtPositions.pop();
        } else {
          for (let k = jsxStack.length - 1; k >= 0; k--) {
            if (jsxStack[k] === cTag) {
              jsxStack.length = k;
              openLtPositions.length = k;
              break;
            }
          }
        }
        i += closeM[0].length;
        continue;
      }
    }
    if (ch === "<" && s.startsWith("<!--", i)) {
      const ce = htmlCommentCloseAt(s, i);
      if (ce === -1 || ce + 3 > endLimit) return failJsx();
      i = ce + 3;
      continue;
    }
    if (ch === "<") {
      if (s.startsWith("<>", i)) {
        jsxStack.push("");
        openLtPositions.push(i);
        i += 2;
        continue;
      }
      const tagObj = parseMarkupOpenTagCore(s, i, true);
      if (tagObj && tagObj.end <= endLimit) {
        const tagLower = String(tagObj.tag || "").toLowerCase();
        const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagLower);
        if (!tagObj.selfClosing && !isVoidHtml) {
          jsxStack.push(tagLower);
          openLtPositions.push(i);
        }
        i = tagObj.end;
        continue;
      }
    }
    i++;
  }
  if (jsxStack.length === 0) {
    if (limitMap && i - ltIdx >= 16) limitMap.set(ltIdx, i);
    return i;
  }
  return failJsx();
}

function isCssTaggedTemplateAt(s, btIdx, minStart) {
  let gk = btIdx - 1;
  while (gk >= minStart && /\s/.test(s[gk])) gk--;
  if (gk < minStart) return false;
  if (s[gk] === ">" && s[gk - 1] !== "=" && s[gk - 1] !== "/") {
    if (!endsWithGenericTaggedTemplate(s, btIdx)) return false;
    gk--;
    let angle = 1;
    let brace = 0;
    let paren = 0;
    let brack = 0;
    while (gk >= minStart && angle > 0) {
      const c = s[gk];
      if (c === "}") brace++;
      else if (c === "{") brace = Math.max(0, brace - 1);
      else if (c === ")") paren++;
      else if (c === "(") paren = Math.max(0, paren - 1);
      else if (c === "]") brack++;
      else if (c === "[") brack = Math.max(0, brack - 1);
      else if (brace === 0 && paren === 0 && brack === 0) {
        if (c === ">") angle++;
        else if (c === "<") {
          angle--;
          if (angle === 0) break;
        }
      }
      gk--;
    }
    if (angle !== 0 || gk <= minStart) return false;
    gk--;
    while (gk >= minStart && /\s/.test(s[gk])) gk--;
  }
  while (gk >= minStart && s[gk] === ")") {
    let p = 1;
    let k = gk - 1;
    while (k >= minStart && p > 0) {
      if (s[k] === ")") p++;
      else if (s[k] === "(") p--;
      k--;
    }
    if (p !== 0) break;
    const prefix = s.slice(Math.max(minStart, k - 48), k + 1);
    let preP = k;
    while (preP >= minStart && /\s/.test(s[preP])) preP--;
    if (preP >= minStart && s[preP] === ">" && preP - 1 >= minStart && s[preP - 1] !== "=") {
      const genOpen = findBalancedOpenBack(s, preP, "<", ">", minStart);
      if (genOpen !== -1) {
        preP = genOpen - 1;
        while (preP >= minStart && /\s/.test(s[preP])) preP--;
      }
    }
    const preGenHead = s.slice(Math.max(minStart, preP - 48), preP + 1);
    if (/(?:^|[^A-Za-z0-9_$.])styled$/.test(preGenHead)) return true;
    if (/\.(?:attrs|withConfig)\s*$/.test(preGenHead)) {
      gk = preP;
      while (gk >= minStart && /\s/.test(s[gk])) gk--;
      const chainCut = s.slice(minStart, gk + 1).replace(/\s*\.(?:attrs|withConfig)\s*$/, "");
      gk = minStart + chainCut.length - 1;
      while (gk >= minStart && /\s/.test(s[gk])) gk--;
      if (gk >= minStart && s[gk] === ">" && gk - 1 >= minStart && s[gk - 1] !== "=") {
        const genOpen = findBalancedOpenBack(s, gk, "<", ">", minStart);
        if (genOpen !== -1) {
          gk = genOpen - 1;
          while (gk >= minStart && /\s/.test(s[gk])) gk--;
        }
      }
      continue;
    }
    break;
  }
  if (gk >= minStart && s[gk] === "]") {
    const openBr = findBalancedOpenBack(s, gk, "[", "]", minStart);
    if (openBr !== -1) {
      let preBr = openBr - 1;
      while (preBr >= minStart && /\s/.test(s[preBr])) preBr--;
      if (preBr >= minStart && s[preBr] === ">" && preBr - 1 >= minStart && s[preBr - 1] !== "=") {
        const genOpen = findBalancedOpenBack(s, preBr, "<", ">", minStart);
        if (genOpen !== -1) {
          preBr = genOpen - 1;
          while (preBr >= minStart && /\s/.test(s[preBr])) preBr--;
        }
      }
      const brHead = s.slice(Math.max(minStart, preBr - 32), preBr + 1);
      if (/(?:^|[^A-Za-z0-9_$.])styled$/.test(brHead)) return true;
    }
  }
  const head = s.slice(Math.max(minStart, gk - 64), gk + 1);
  return /(?:^|[^A-Za-z0-9_$.])(?:styled(?:\.[a-zA-Z0-9_$]+)?|css|createGlobalStyle|keyframes)$/.test(head);
}

function copyStringLiteralsPreservingLines(s, start, end, copySpan, opts = {}) {
  const allowJsx = opts?.allowJsx !== undefined ? Boolean(opts.allowJsx) : true;
  let i = start;
  let quote = null;
  let quoteState = null;
  let skipQuote = false;
  let isObjKeyQuote = false;
  let segStart = start;
  let lastSig = "{";
  const parenStack = [];
  const tplBraces = [];
  const tplSkips = [];
  const tplQuoteStates = [];
  const braceEntries = [{ entryStart: start, p: 0, b: 0 }];
  const findTrailingCompEq = (posAfterQuote) =>
    /^[ \t\r\n]*(?:===?|!==?)/.test(s.slice(posAfterQuote, Math.min(end, posAfterQuote + 16)));
  const isInsideComputedObjKey = (entryStart, quotePos) => {
    const ks = skipJsWsAndComments(s, entryStart, end);
    if (ks >= end || s[ks] !== "[" || quotePos <= ks) return false;
    const closeBr = findBalancedDelimEndSimple(s, ks, "[", "]", allowJsx);
    if (closeBr === -1 || closeBr >= end || quotePos >= closeBr) return false;
    const afterBr = skipJsWsAndComments(s, closeBr + 1, end);
    return afterBr < end && s[afterBr] === ":" && s[afterBr + 1] !== ":";
  };
  const isContentPropPrefix = (entryPfx) => {
    const ks = skipJsWsAndComments(entryPfx, 0, entryPfx.length);
    if (ks >= entryPfx.length) return false;
    if (entryPfx[ks] === "[") {
      const closeBr = findBalancedDelimEndSimple(entryPfx, ks, "[", "]", allowJsx);
      if (closeBr === -1) return false;
      const afterBr = skipJsWsAndComments(entryPfx, closeBr + 1, entryPfx.length);
      if (afterBr >= entryPfx.length || entryPfx[afterBr] !== ":" || entryPfx[afterBr + 1] === ":") return false;
      const rawBracketKey = entryPfx.slice(ks, closeBr + 1);
      const unwrapped = unwrapStaticJsPropKey(rawBracketKey);
      return unwrapped !== rawBracketKey && unwrapped.toLowerCase() === "content";
    }
    const rest = entryPfx.slice(ks);
    const keyM = /^(?:["']content["']|content)(?=$|[\s/:])/i.exec(rest);
    if (!keyM) return false;
    const afterKey = skipJsWsAndComments(rest, keyM[0].length, rest.length);
    return afterKey < rest.length && rest[afterKey] === ":" && rest[afterKey + 1] !== ":";
  };
  while (i < end) {
    const ch = s[i];
    const next = i + 1 < end ? s[i + 1] : "";
    const topEntry = braceEntries[braceEntries.length - 1];
    if (quote) {
      if (ch === "\\" && i + 1 < end) {
        i += quotedEscLen(s, i, end);
        continue;
      }
      if (quote === "`" && ch === "$" && next === "{") {
        if (!skipQuote) copySpan(segStart, i, quoteState, true);
        tplBraces.push(0);
        tplSkips.push(skipQuote);
        tplQuoteStates.push(quoteState);
        braceEntries.push({ entryStart: i + 2, p: 0, b: 0 });
        quote = null;
        quoteState = null;
        skipQuote = false;
        isObjKeyQuote = false;
        lastSig = "{";
        i += 2;
        continue;
      }
      if (ch === quote || (quote !== "`" && ch === "\n")) {
        const isCompRhsCompare = ch === quote && findTrailingCompEq(i + 1);
        const afterQ = ch === quote && isObjKeyQuote ? skipJsWsAndComments(s, i + 1, end) : end;
        const isObjKey = ch === quote && isObjKeyQuote && afterQ < end && s[afterQ] === ":" && s[afterQ + 1] !== ":";
        if (!skipQuote && !isCompRhsCompare && !isObjKey) copySpan(segStart, i, quoteState, true);
        if (ch !== "\n") lastSig = ch;
        quote = null;
        quoteState = null;
        skipQuote = false;
        isObjKeyQuote = false;
      }
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      const ce = s.indexOf("*/", i + 2);
      i = ce === -1 || ce + 2 > end ? end : ce + 2;
      continue;
    }
    if (ch === "/" && next === "/") {
      const nl = s.indexOf("\n", i + 2);
      i = nl === -1 || nl + 1 > end ? end : nl + 1;
      continue;
    }
    const reEnd = skipJsRegexInExpr(s, i, lastSig, start, true, allowJsx);
    if (reEnd !== -1 && reEnd <= end) {
      i = reEnd;
      lastSig = "/";
      continue;
    }
    if (allowJsx) {
      const jsxEnd = skipJsxElementIfAllowed(s, i, end, lastSig, start);
      if (jsxEnd !== -1) {
        i = jsxEnd;
        lastSig = ">";
        continue;
      }
    }
    if (ch === "`" && isCssTaggedTemplateAt(s, i, start)) {
      let tk = i + 1;
      while (tk < end) {
        if (s[tk] === "\\" && tk + 1 < end) {
          tk += quotedEscLen(s, tk, end);
          continue;
        }
        if (s[tk] === "$" && s[tk + 1] === "{") {
          const be = findBalancedDelimEndSimple(s, tk + 1, "{", "}", allowJsx);
          if (be === -1 || be >= end) {
            tk = end;
            break;
          }
          tk = be + 1;
          continue;
        }
        if (s[tk] === "`") {
          tk++;
          break;
        }
        tk++;
      }
      lastSig = "`";
      i = tk;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const entryPfx = s.slice(topEntry.entryStart, i);
      const beforeQuote = s.slice(Math.max(start, i - 16), i).replace(/[ \t\r\n]+$/, "");
      const isCompLhsCompare = /(?:===?|!==?)$/.test(beforeQuote);
      isObjKeyQuote = topEntry.p === 0 && topEntry.b === 0 && skipJsWsAndComments(s, topEntry.entryStart, end) === i;
      skipQuote =
        tplSkips.some(Boolean) ||
        tplQuoteStates.some((qs) => Boolean(qs && (qs.inCssComment || qs.inLineComment || qs.cssQuote))) ||
        isInsideComputedObjKey(topEntry.entryStart, i) ||
        isContentPropPrefix(entryPfx) ||
        isCompLhsCompare;
      quote = ch;
      quoteState =
        opts.statefulCssQuotes && ch === "`"
          ? { cssQuote: null, inCssComment: false, inLineComment: false, urlParenDepth: 0, urlIsData: false, isTemplate: true }
          : null;
      segStart = i + 1;
      i++;
      continue;
    }
    if (ch === "(") {
      parenStack.push(isCtrlParenAt(s, i, start, allowJsx));
      topEntry.p++;
      lastSig = "(";
    } else if (ch === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      topEntry.p = Math.max(0, topEntry.p - 1);
    } else if (ch === "[") {
      topEntry.b++;
      lastSig = "[";
    } else if (ch === "]") {
      topEntry.b = Math.max(0, topEntry.b - 1);
      lastSig = "]";
    } else if (ch === "{" && tplBraces.length > 0 && tplBraces[tplBraces.length - 1] >= 0) {
      tplBraces[tplBraces.length - 1]++;
      braceEntries.push({ entryStart: i + 1, p: 0, b: 0 });
      lastSig = "{";
    } else if (ch === "{" ) {
      braceEntries.push({ entryStart: i + 1, p: 0, b: 0 });
      lastSig = "{";
    } else if (ch === "}" && tplBraces.length > 0 && tplBraces[tplBraces.length - 1] === 0) {
      if (braceEntries.length > 1) braceEntries.pop();
      tplBraces.pop();
      skipQuote = Boolean(tplSkips.pop());
      quoteState = tplQuoteStates.pop() || null;
      isObjKeyQuote = false;
      quote = "`";
      segStart = i + 1;
      i++;
      continue;
    } else if (ch === "}") {
      if (braceEntries.length > 1) braceEntries.pop();
      if (tplBraces.length > 0) tplBraces[tplBraces.length - 1]--;
      lastSig = "}";
    } else if (ch === "," && topEntry.p === 0 && topEntry.b === 0) {
      topEntry.entryStart = i + 1;
      lastSig = ",";
    } else if (!/\s/.test(ch)) {
      lastSig = ch;
    }
    i++;
  }
  if (quote && !skipQuote) copySpan(segStart, end, quoteState, true);
}

export function parseJsHexEscapeAt(str, idx) {
  if (idx < 0 || idx + 1 >= str.length || str[idx] !== "\\") return null;
  const kind = str[idx + 1];
  if (kind === "x") {
    const hex = str.slice(idx + 2, idx + 4);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
    return { ch: String.fromCodePoint(Number.parseInt(hex, 16)), len: 4 };
  }
  if (kind === "u") {
    if (str[idx + 2] === "{") {
      const closeB = str.indexOf("}", idx + 3);
      if (closeB === -1 || closeB === idx + 3 || closeB - (idx + 3) > 6) return null;
      const hex = str.slice(idx + 3, closeB);
      if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
      const cp = Number.parseInt(hex, 16);
      if (cp > 0x10ffff) return null;
      return { ch: String.fromCodePoint(cp), len: closeB - idx + 1 };
    }
    const hex = str.slice(idx + 2, idx + 6);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
    const hi = Number.parseInt(hex, 16);
    if (hi >= 0xd800 && hi <= 0xdbff && str[idx + 6] === "\\" && str[idx + 7] === "u") {
      const loHex = str.slice(idx + 8, idx + 12);
      if (/^[0-9a-fA-F]{4}$/.test(loHex)) {
        const lo = Number.parseInt(loHex, 16);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          const cp = 0x10000 + ((hi - 0xd800) << 10) + (lo - 0xdc00);
          return { ch: String.fromCodePoint(cp), len: 12 };
        }
      }
    }
    return { ch: String.fromCodePoint(hi), len: 6 };
  }
  return null;
}

export function normalizeJsCssQuoteEscapesWithMap(src, options = {}) {
  const s = String(src || "");
  if (!s.includes("\\")) {
    return { text: s, rawStarts: null, rawEnds: null };
  }
  const templateMode = Boolean(options?.templateMode);
  const decodeQuoteEscapes = options?.decodeQuoteEscapes !== undefined ? Boolean(options.decodeQuoteEscapes) : !templateMode;
  const decodeSimpleWsEscapes = options?.decodeSimpleWsEscapes !== undefined ? Boolean(options.decodeSimpleWsEscapes) : !templateMode;
  let out = "";
  const rawStarts = [];
  const rawEnds = [];
  let deferredSp = 0;
  let hasNonTrivialMap = false;
  const emitChar = (ch, r0, r1) => {
    out += ch;
    rawStarts.push(r0);
    rawEnds.push(r1);
  };
  const flushDeferred = (rawPos) => {
    while (deferredSp > 0) {
      emitChar(" ", rawPos, rawPos);
      deferredSp--;
    }
  };
  let i = 0;
  while (i < s.length) {
    if (s[i] === "$" && s[i + 1] === "{") {
      flushDeferred(i);
      emitChar("$", i, i + 1);
      emitChar("{", i + 1, i + 2);
      i += 2;
      continue;
    }
    if (s[i] !== "\\") {
      const ch = s[i];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ";" || ch === "{" || ch === "}") {
        flushDeferred(i);
      }
      emitChar(ch, i, i + 1);
      i++;
      continue;
    }
    const runStart = i;
    while (i < s.length && s[i] === "\\") i++;
    const bs = i - runStart;
    const nextCh = i < s.length ? s[i] : "";
    if (decodeQuoteEscapes && (nextCh === '"' || nextCh === "'") && (bs % 4 === 1 || bs % 4 === 2)) {
      emitChar(" ", runStart, runStart + 1);
      for (let p = runStart + 1; p < i; p++) emitChar("\\", p, p + 1);
      emitChar(nextCh, i, i + 1);
      i++;
      continue;
    }
    if (decodeSimpleWsEscapes && bs % 2 === 1 && (nextCh === "n" || nextCh === "t" || nextCh === "r" || nextCh === "f" || nextCh === "v")) {
      const leadEnd = i - 1;
      for (let p = runStart; p < leadEnd; p++) emitChar("\\", p, p + 1);
      flushDeferred(leadEnd);
      emitChar(" ", leadEnd, i + 1);
      emitChar(" ", leadEnd, i + 1);
      i++;
      continue;
    }
    if (bs % 2 === 1 && i < s.length) {
      const escPos = i - 1;
      const hexEsc = parseJsHexEscapeAt(s, escPos);
      if (hexEsc) {
        hasNonTrivialMap = true;
        for (let p = runStart; p < escPos; p++) emitChar("\\", p, p + 1);
        if (/\s/.test(hexEsc.ch)) {
          flushDeferred(escPos);
          for (let u = 0; u < hexEsc.len; u++) emitChar(" ", escPos, escPos + hexEsc.len);
        } else {
          for (let u = 0; u < hexEsc.ch.length; u++) emitChar(hexEsc.ch[u], escPos, escPos + hexEsc.len);
          deferredSp += hexEsc.len - hexEsc.ch.length;
        }
        i = escPos + hexEsc.len;
        continue;
      }
    }
    for (let p = runStart; p < i; p++) emitChar("\\", p, p + 1);
    if (bs % 2 === 1 && i < s.length) {
      if (s[i] === "\r" && s[i + 1] === "\n") {
        flushDeferred(i);
        emitChar("\r", i, i + 1);
        emitChar("\n", i + 1, i + 2);
        i += 2;
      } else {
        if (s[i] === "\n") flushDeferred(i);
        emitChar(s[i], i, i + 1);
        i++;
      }
    }
  }
  flushDeferred(s.length);
  return {
    text: out,
    rawStarts: hasNonTrivialMap ? rawStarts : null,
    rawEnds: hasNonTrivialMap ? rawEnds : null,
  };
}

export function normalizeJsCssQuoteEscapesPreservingOffsets(src, options = {}) {
  return normalizeJsCssQuoteEscapesWithMap(src, options).text;
}

export function stripRawCssCommentsPreservingLines(cssStr) {
  const s = String(cssStr || "");
  if (!s.includes("/*")) return s;
  const chars = s.split("");
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) {
        i += quotedEscLen(s, i, s.length) - 1;
        continue;
      }
      if (ch === q || ch === "\n") q = null;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      i += quotedEscLen(s, i, s.length) - 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const ce = s.indexOf("*/", i + 2);
      const stop = ce === -1 ? s.length : ce + 2;
      maskRangePreservingLines(chars, i, stop);
      i = stop - 1;
    }
  }
  return chars.join("");
}

function maskCssQuotedStringsWithStatePreservingLines(src, fillChar = " ", initialQuote = null, opts = {}) {
  const s = String(src || "");
  const chars = s.split("");
  const fill = String(fillChar || " ")[0] || " ";
  const stripCssComments = Boolean(opts?.stripCssComments);
  const stripLineComments = Boolean(opts?.stripLineComments);
  let quote = initialQuote;
  let inComment = Boolean(opts?.initialInComment);
  let inLineComment = Boolean(opts?.initialInLineComment);
  let urlParenDepth = stripLineComments ? Math.max(0, Number(opts?.initialUrlParenDepth || 0)) : 0;
  let urlIsData = stripLineComments && urlParenDepth > 0 && Boolean(opts?.initialUrlIsData);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inComment) {
      if (ch === "*" && s[i + 1] === "/") {
        if (chars[i] !== "\n") chars[i] = fill;
        if (chars[i + 1] !== "\n") chars[i + 1] = fill;
        inComment = false;
        i++;
        continue;
      }
      if (chars[i] !== "\n") chars[i] = fill;
      continue;
    }
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
      } else {
        chars[i] = fill;
      }
      continue;
    }
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        const step = quotedEscLen(s, i, s.length);
        for (let m = 0; m < step && i + m < s.length; m++) {
          if (chars[i + m] !== "\n" && chars[i + m] !== "\r") chars[i + m] = fill;
        }
        i += step - 1;
        continue;
      }
      if (ch === quote || ch === "\n") {
        if (chars[i] !== "\n") chars[i] = fill;
        quote = null;
        if (ch === "\n") {
          urlParenDepth = 0;
          urlIsData = false;
        }
        continue;
      }
      if (chars[i] !== "\n") chars[i] = fill;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      i++;
      continue;
    }
    if (urlParenDepth > 0) {
      if (ch === "\n" || ch === "{" || ch === "}" || (ch === ";" && !urlIsData) || (ch === "/" && s[i + 1] === "*")) {
        urlParenDepth = 0;
        urlIsData = false;
      } else {
        if (ch === '"' || ch === "'") {
          quote = ch;
          chars[i] = fill;
        } else if (ch === "(") {
          urlParenDepth++;
        } else if (ch === ")") {
          urlParenDepth--;
          if (urlParenDepth === 0) urlIsData = false;
        }
        continue;
      }
    }
    if (stripLineComments) {
      const uEnd = skipTemplateCssUnquotedUrl(s, i, 0, s.length, false);
      if (uEnd !== -1) {
        i = uEnd - 1;
        continue;
      }
      if (
        (ch === "u" || ch === "U") &&
        (i === 0 || !/[A-Za-z0-9_$-]/.test(s[i - 1])) &&
        /^url\(/i.test(s.slice(i, i + 4))
      ) {
        let uk = i + 4;
        while (uk < s.length && (s[uk] === " " || s[uk] === "\t" || s[uk] === "\r")) uk++;
        if (uk === s.length || (s[uk] !== '"' && s[uk] !== "'" && s[uk] !== "\n" && !(s[uk] === "/" && s[uk + 1] === "*"))) {
          urlParenDepth = 1;
          urlIsData = /^data:/i.test(s.slice(uk, Math.min(s.length, uk + 5)));
          i = uk - 1;
          continue;
        }
      }
    }
    if (stripCssComments && ch === "/" && s[i + 1] === "*") {
      if (chars[i] !== "\n") chars[i] = fill;
      if (chars[i + 1] !== "\n") chars[i + 1] = fill;
      inComment = true;
      i++;
      continue;
    }
    if (stripLineComments && isTemplateCssLineCommentStart(s, i, 0, s.length)) {
      if (chars[i] !== "\n") chars[i] = fill;
      if (chars[i + 1] !== "\n") chars[i + 1] = fill;
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      chars[i] = fill;
    }
  }
  return {
    masked: chars.join(""),
    endQuote: quote,
    endInComment: inComment,
    endInLineComment: inLineComment,
    endUrlParenDepth: urlParenDepth,
    endUrlIsData: urlIsData,
  };
}

export function maskCssQuotedStringsPreservingLines(src, fillChar = " ") {
  return maskCssQuotedStringsWithStatePreservingLines(src, fillChar, null).masked;
}

export function maskCssUrlsPreservingLines(src, options = {}) {
  const s = String(src || "");
  const onlyWithHash = Boolean(options?.onlyWithHash);
  const chars = s.split("");
  let quote = null;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        i += quotedEscLen(s, i, s.length);
        continue;
      }
      if (ch === quote || ch === "\n") quote = null;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const ce = s.indexOf("*/", i + 2);
      i = ce === -1 ? s.length : ce + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if ((ch === "u" || ch === "U") && (i === 0 || !/[A-Za-z0-9_$-]/.test(s[i - 1])) && /^url\s*\(/i.test(s.slice(i, i + 16))) {
      const openP = s.indexOf("(", i + 3);
      let j = openP + 1;
      let depth = 1;
      let uq = null;
      while (j < s.length && depth > 0) {
        const c = s[j];
        if (uq) {
          if (c === "\\" && j + 1 < s.length) {
            j += quotedEscLen(s, j, s.length);
            continue;
          }
          if (c === uq || c === "\n") uq = null;
          j++;
          continue;
        }
        if (c === "\\" && j + 1 < s.length) {
          j += 2;
          continue;
        }
        if (c === '"' || c === "'") {
          uq = c;
          j++;
          continue;
        }
        if (c === "(") depth++;
        else if (c === ")") depth--;
        j++;
      }
      if (depth === 0) {
        if (!onlyWithHash || s.slice(i, j).includes("#")) {
          maskRangePreservingLines(chars, i, j);
        }
      }
      i = j;
      continue;
    }
    i++;
  }
  return chars.join("");
}

/**
 * Extract only CSS/style contexts from non-style UI files (`<style>`, HTML `style="..."`,
 * JSX `style={{ ... }}` / Vue `:style="..."` string literals, and `styled`/`css` template literals
 * excluding `${...}` JS expressions) while preserving exact character offsets and newlines.
 */
function matchInlineRawCloseInLineComment(s, slashIdx, closeRe) {
  const eol = s.indexOf("\n", slashIdx + 2);
  const lineEnd = eol === -1 ? s.length : eol;
  const closeInLine = closeRe.exec(s.slice(slashIdx + 2, lineEnd));
  let immediate = null;
  let fallback = null;
  if (closeInLine) {
    const closeStart = slashIdx + 2 + closeInLine.index;
    const closeEnd = closeStart + closeInLine[0].length;
    const afterClose = s.slice(closeEnd, lineEnd);
    const hit = { closeStart, closeEnd };
    if (/^\s*(?:$|<!--|<[A-Za-z/!])/.test(afterClose)) immediate = hit;
    else fallback = hit;
  }
  return { immediate, fallback, eol };
}

export function findScriptCloseRaw(src, bodyStart, allowJsx = false) {
  const s = String(src || "");
  let i = bodyStart;
  let q = null;
  let lastSig = "";
  let fallbackClose = null;
  const ctxStack = [];
  const parenStack = [];
  const closeParenCtrl = new Map();
  const topFrame = () => (ctxStack.length > 0 ? ctxStack[ctxStack.length - 1] : null);
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) {
        i += quotedEscLen(s, i, s.length);
        continue;
      }
      if (q === "`" && ch === "$" && next === "{") {
        ctxStack.push({ kind: "brace", isTpl: true });
        q = null;
        lastSig = "{";
        i += 2;
        continue;
      }
      if (ch === q || (q !== "`" && ch === "\n")) {
        q = null;
        lastSig = ch;
      }
      i++;
      continue;
    }
    const top = topFrame();
    if (allowJsx && top && top.kind === "markup") {
      if (ch === "<" && next === "/") {
        const sm = /^<\/script\s*>/i.exec(s.slice(i, i + 20));
        if (sm) return { closeStart: i, closeEnd: i + sm[0].length };
        const cm = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(i, i + 80));
        if (cm) {
          const ct = (cm[1] || "").toLowerCase();
          if (!ct) {
            ctxStack.pop();
          } else {
            for (let k = ctxStack.length - 1; k >= 0; k--) {
              if (ctxStack[k].kind !== "markup") break;
              if (ctxStack[k].tag === ct) {
                ctxStack.length = k;
                break;
              }
            }
          }
          i += cm[0].length;
          lastSig = ">";
          continue;
        }
      }
      if (ch === "<" && s.startsWith("<!--", i)) {
        const ce = htmlCommentCloseAt(s, i);
        if (ce === -1) return fallbackClose;
        i = ce + 3;
        lastSig = ">";
        continue;
      }
      if (ch === "{") {
        ctxStack.push({ kind: "brace", isTpl: false });
        lastSig = "{";
        i++;
        continue;
      }
      if (ch === "<") {
        if (next === ">") {
          ctxStack.push({ kind: "markup", tag: "" });
          i += 2;
          lastSig = ">";
          continue;
        }
        const tagObj = parseMarkupOpenTagCore(s, i, true, false);
        if (tagObj) {
          const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagObj.tag);
          if (!tagObj.selfClosing && !isVoidHtml) {
            ctxStack.push({ kind: "markup", tag: tagObj.tag });
          }
          i = tagObj.end;
          lastSig = ">";
          continue;
        }
      }
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      const ce = s.indexOf("*/", i + 2);
      if (ce === -1) return fallbackClose;
      i = ce + 2;
      continue;
    }
    if (ch === "/" && next === "/") {
      const lcHit = matchInlineRawCloseInLineComment(s, i, /<\/script\s*>/i);
      if (lcHit.immediate) return lcHit.immediate;
      if (lcHit.fallback && !fallbackClose) fallbackClose = lcHit.fallback;
      if (lcHit.eol === -1) return fallbackClose;
      i = lcHit.eol + 1;
      continue;
    }
    if (ch === "/") {
      const reEnd = skipJsRegexInExpr(s, i, lastSig, bodyStart, true, allowJsx, { closeParenCtrl });
      if (reEnd !== -1) {
        i = reEnd;
        lastSig = "/";
        continue;
      }
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      q = ch;
      lastSig = ch;
      i++;
      continue;
    }
    if (ch === "(") {
      parenStack.push(classifyCtrlParenAt(s, i, bodyStart, allowJsx, true));
      lastSig = "(";
      i++;
      continue;
    }
    if (ch === ")") {
      const pCode = parenStack.length > 0 ? parenStack.pop() : 0;
      closeParenCtrl.set(i, pCode !== 0);
      lastSig = pCode === 1 ? "control)" : ")";
      i++;
      continue;
    }
    if (ch === "{") {
      ctxStack.push({ kind: "brace", isTpl: false });
      lastSig = "{";
      i++;
      continue;
    }
    if (ch === "}") {
      if (top && top.kind === "brace") {
        const popped = ctxStack.pop();
        if (popped.isTpl) {
          q = "`";
          i++;
          continue;
        }
      }
      lastSig = "}";
      i++;
      continue;
    }
    if (ch === "<" && next === "/") {
      const cm = /^<\/script\s*>/i.exec(s.slice(i, i + 20));
      if (cm) return { closeStart: i, closeEnd: i + cm[0].length };
    }
    if (allowJsx && ch === "<" && isJsxStartAllowedAt(s, i, lastSig, bodyStart)) {
      if (next === ">") {
        ctxStack.push({ kind: "markup", tag: "" });
        i += 2;
        lastSig = ">";
        continue;
      }
      const tagObj = parseMarkupOpenTagCore(s, i, true, false, {
        fullSrc: s,
        fullOffset: 0,
        minOffset: bodyStart,
        preCtx: s.slice(Math.max(bodyStart, i - 32), i),
      });
      if (tagObj) {
        const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagObj.tag);
        if (!tagObj.selfClosing && !isVoidHtml) {
          ctxStack.push({ kind: "markup", tag: tagObj.tag });
        }
        i = tagObj.end;
        lastSig = ">";
        continue;
      }
    }
    if (!/\s/.test(ch)) {
      lastSig = ch === ">" && i > bodyStart && s[i - 1] === "=" ? "=>" : ch;
    }
    i++;
  }
  return fallbackClose;
}

// R14-scanner-4: with no close tag ahead, every unclosed `<style>` made findStyleCloseRaw read to the end of the source
// (quadratic for a run of them). Every result it returns starts at a `</style`, so the offset of the last one in the
// source says when there is nothing left to find. Remembered for the last few sources, most recent first. `===` is a
// pointer check for the same string object and a text comparison for an equal copy, so a hit keeps the object it was
// asked with: the next call from the same loop is the pointer check again.
const STYLE_CLOSE_MRU = [];
function lastStyleCloseIndex(s) {
  for (let k = 0; k < STYLE_CLOSE_MRU.length; k++) {
    const hit = STYLE_CLOSE_MRU[k];
    if (hit.src !== s) continue;
    hit.src = s;
    if (k > 0) {
      STYLE_CLOSE_MRU.splice(k, 1);
      STYLE_CLOSE_MRU.unshift(hit);
    }
    return hit.last;
  }
  let last = -1;
  const re = /<\/style/gi;
  for (let m = re.exec(s); m; m = re.exec(s)) last = m.index;
  STYLE_CLOSE_MRU.unshift({ src: s, last });
  if (STYLE_CLOSE_MRU.length > 4) STYLE_CLOSE_MRU.pop();
  return last;
}

export function findStyleCloseRaw(src, bodyStart, isScss = false, isJsxStyle = undefined) {
  const s = String(src || "");
  let firstNonWs = bodyStart;
  while (firstNonWs < s.length && /\s/.test(s[firstNonWs])) firstNonWs++;
  const effJsxStyle = (isJsxStyle === undefined || Boolean(isJsxStyle)) && s[firstNonWs] === "{";
  let i = bodyStart;
  let q = null;
  let fallbackClose = null;
  // Asked once, after 256 characters without a close (a nearby close never pays for the lookup): see lastStyleCloseIndex.
  // Not for a JSX `<style>{…}` body, whose brace matching can throw DSAF_TOO_DEEP further on.
  let askLastCloseAt = !effJsxStyle && s.length >= 2048 ? bodyStart + 256 : Infinity;
  while (i < s.length) {
    if (i >= askLastCloseAt) {
      if (lastStyleCloseIndex(s) < i) return fallbackClose;
      askLastCloseAt = Infinity;
    }
    const ch = s[i];
    const next = s[i + 1];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) {
        i += quotedEscLen(s, i, s.length);
        continue;
      }
      if (ch === q || ch === "\n") q = null;
      i++;
      continue;
    }
    if (effJsxStyle && ch === "{") {
      const bEnd = findBalancedDelimEndSimple(s, i, "{", "}", true);
      if (bEnd !== -1) {
        i = bEnd + 1;
        continue;
      }
    }
    if (ch === "/" && next === "*") {
      const ce = s.indexOf("*/", i + 2);
      if (!effJsxStyle) {
        const limit = ce === -1 ? s.length : ce;
        const cm = /<\/style\s*>/i.exec(s.slice(i + 2, limit));
        if (cm) {
          const closeStart = i + 2 + cm.index;
          const hit = { closeStart, closeEnd: closeStart + cm[0].length };
          if (ce === -1 || /<style(?=[\s/>])|\/\*/i.test(s.slice(hit.closeEnd, ce))) return hit;
          if (!fallbackClose) fallbackClose = hit;
        }
      }
      if (ce === -1) return fallbackClose;
      i = ce + 2;
      continue;
    }
    if (isScss && (ch === "u" || ch === "U") && (i === bodyStart || !/[a-zA-Z0-9_-]/.test(s[i - 1]))) {
      const um = /^url\s*\(/i.exec(s.slice(i, i + 16));
      if (um) {
        let uj = i + um[0].length;
        while (uj < s.length && /\s/.test(s[uj])) uj++;
        if (uj < s.length && s[uj] !== '"' && s[uj] !== "'") {
          let validUrl = true;
          while (uj < s.length && s[uj] !== ")") {
            if (s[uj] === "\\" && uj + 1 < s.length) {
              uj += 2;
              continue;
            }
            if (s[uj] === "#" && s[uj + 1] === "{") {
              let ib = 1;
              let iq = null;
              let ip = uj + 2;
              while (ip < s.length && ib > 0) {
                const uc = s[ip];
                if (iq) {
                  if (uc === "\\" && ip + 1 < s.length) ip += quotedEscLen(s, ip, s.length);
                  else {
                    if (uc === iq || uc === "\n") iq = null;
                    ip++;
                  }
                  continue;
                }
                if (uc === '"' || uc === "'") iq = uc;
                else if (uc === "{") ib++;
                else if (uc === "}") ib--;
                ip++;
              }
              if (ib !== 0) {
                validUrl = false;
                break;
              }
              uj = ip;
              continue;
            }
            if (s[uj] === "\n" || s[uj] === "{" || s[uj] === "}" || s.startsWith("/*", uj)) {
              validUrl = false;
              break;
            }
            uj++;
          }
          if (validUrl && uj < s.length && s[uj] === ")") {
            i = uj + 1;
            continue;
          }
        }
      }
    }
    if (isScss && ch === "/" && next === "/") {
      const prev = i === bodyStart ? "\n" : s[i - 1];
      const beforeColon = s.slice(Math.max(bodyStart, i - 32), i);
      const isSchemeUrl =
        prev === ":" &&
        /(?:^|[^a-zA-Z0-9_$-])(?:https?|ftp|sftp|ftps|file|ws|wss|mailto|data|blob|chrome(?:-extension)?|moz-extension|edge|safari|about|app|vscode|capacitor|tauri|ionic|s3|gs|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|ssh|git|npm|yarn|pnpm|docker|oci|ircs?|ldaps?):$/i.test(
          beforeColon
        ) &&
        i + 2 < s.length &&
        /[A-Za-z0-9/[._~-]/.test(s[i + 2]);
      const isProtoUrlAfterEq = prev === "=" && /^\/\/[A-Za-z0-9._-]+\//.test(s.slice(i, i + 64));
      if (isSchemeUrl || isProtoUrlAfterEq) {
        i += 2;
        continue;
      }
      const lcHit = matchInlineRawCloseInLineComment(s, i, /<\/style\s*>/i);
      if (lcHit.immediate) return lcHit.immediate;
      if (lcHit.fallback && !fallbackClose) fallbackClose = lcHit.fallback;
      if (lcHit.eol === -1) return fallbackClose;
      i = lcHit.eol + 1;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      i++;
      continue;
    }
    if (ch === "<" && next === "/") {
      const cm = /^<\/style\s*>/i.exec(s.slice(i, i + 20));
      if (cm) return { closeStart: i, closeEnd: i + cm[0].length };
    }
    i++;
  }
  return fallbackClose;
}

function collectHtmlPropValSpansFromObj(objBody, baseOff) {
  const out = [];
  let oi = 0;
  let oq = null;
  let od = 0;
  let oLastSig = "{";
  const oParenStack = [];
  while (oi < objBody.length) {
    const oc = objBody[oi];
    if (oq) {
      if (oc === "\\" && oi + 1 < objBody.length) {
        oi += quotedEscLen(objBody, oi, objBody.length);
        continue;
      }
      if (oq === "`" && oc === "$" && objBody[oi + 1] === "{") {
        const be = findBalancedDelimEndSimple(objBody, oi + 1, "{", "}");
        if (be !== -1) {
          oi = be + 1;
          continue;
        }
      }
      if (oc === oq || (oq !== "`" && oc === "\n")) {
        oLastSig = oc;
        oq = null;
      }
      oi++;
      continue;
    }
    if (oc === "/" && objBody[oi + 1] === "*") {
      const ce = objBody.indexOf("*/", oi + 2);
      oi = ce === -1 ? objBody.length : ce + 2;
      continue;
    }
    if (oc === "/" && objBody[oi + 1] === "/") {
      const nl = objBody.indexOf("\n", oi + 2);
      oi = nl === -1 ? objBody.length : nl + 1;
      continue;
    }
    const oReEnd = skipJsRegexInExpr(objBody, oi, oLastSig, 0);
    if (oReEnd !== -1) {
      oLastSig = "/";
      oi = oReEnd;
      continue;
    }
    if (od === 0 && (oLastSig === "{" || oLastSig === ",")) {
      const km = /^(?:__html|["']__html["'])\s*:\s*/.exec(objBody.slice(oi, oi + 40));
      if (km && (oi === 0 || !/[A-Za-z0-9_$.]/.test(objBody[oi - 1]))) {
        const vStart = oi + km[0].length;
        let vk = vStart;
        let vq = null;
        let vd = 0;
        let vLastSig = ":";
        const vParenStack = [];
        while (vk < objBody.length) {
          const vc = objBody[vk];
          if (vq) {
            if (vc === "\\" && vk + 1 < objBody.length) {
              vk += quotedEscLen(objBody, vk, objBody.length);
              continue;
            }
            if (vq === "`" && vc === "$" && objBody[vk + 1] === "{") {
              const be = findBalancedDelimEndSimple(objBody, vk + 1, "{", "}");
              if (be !== -1) {
                vk = be + 1;
                continue;
              }
            }
            if (vc === vq || (vq !== "`" && vc === "\n")) {
              vLastSig = vc;
              vq = null;
            }
            vk++;
            continue;
          }
          if (vc === "/" && objBody[vk + 1] === "*") {
            const ce = objBody.indexOf("*/", vk + 2);
            vk = ce === -1 ? objBody.length : ce + 2;
            continue;
          }
          if (vc === "/" && objBody[vk + 1] === "/") {
            const nl = objBody.indexOf("\n", vk + 2);
            vk = nl === -1 ? objBody.length : nl + 1;
            continue;
          }
          const vReEnd = skipJsRegexInExpr(objBody, vk, vLastSig, vStart);
          if (vReEnd !== -1) {
            vLastSig = "/";
            vk = vReEnd;
            continue;
          }
          if (vc === '"' || vc === "'" || vc === "`") {
            vq = vc;
            vLastSig = vc;
            vk++;
            continue;
          }
          if (vc === "(") {
            vParenStack.push(isCtrlParenAt(objBody, vk, vStart, true));
            vLastSig = "(";
            vd++;
            vk++;
            continue;
          }
          if (vc === "{" || vc === "[") {
            vLastSig = vc;
            vd++;
            vk++;
            continue;
          }
          if (vc === ")") {
            if (vd === 0) break;
            vLastSig = vParenStack.length > 0 && vParenStack.pop() ? "control)" : ")";
            vd--;
            vk++;
            continue;
          }
          if (vc === "}" || vc === "]") {
            if (vd === 0) break;
            vLastSig = vc;
            vd--;
            vk++;
            continue;
          }
          if (vc === "," && vd === 0) break;
          if (!/\s/.test(vc)) vLastSig = vc === ">" && vk > vStart && objBody[vk - 1] === "=" ? "=>" : vc;
          vk++;
        }
        const rawValSlice = objBody.slice(vStart, vk);
        const leadWs = rawValSlice.length - rawValSlice.trimStart().length;
        const trailWs = rawValSlice.length - rawValSlice.trimEnd().length;
        const absStart = baseOff + vStart + leadWs;
        const absEnd = baseOff + vk - trailWs;
        if (absEnd > absStart) out.push([absStart, absEnd]);
        oLastSig = ",";
        oi = vk + (vk < objBody.length && objBody[vk] === "," ? 1 : 0);
        continue;
      }
    }
    if (oc === '"' || oc === "'" || oc === "`") {
      oq = oc;
      oLastSig = oc;
      oi++;
      continue;
    }
    if (oc === "(") {
      oParenStack.push(isCtrlParenAt(objBody, oi, 0, true));
      oLastSig = "(";
      od++;
    } else if (oc === "{" || oc === "[") {
      oLastSig = oc;
      od++;
    } else if (oc === ")") {
      oLastSig = oParenStack.length > 0 && oParenStack.pop() ? "control)" : ")";
      od = Math.max(0, od - 1);
    } else if (oc === "}" || oc === "]") {
      oLastSig = oc;
      od = Math.max(0, od - 1);
    } else if (!/\s/.test(oc)) {
      oLastSig = oc === ">" && oi > 0 && objBody[oi - 1] === "=" ? "=>" : oc;
    }
    oi++;
  }
  return out;
}

function extractDangerouslySetInnerHtmlExprSpans(openTagStr) {
  const srcTag = String(openTagStr || "");
  const outSpans = [];
  let idx = 0;
  let q = null;
  while (idx < srcTag.length) {
    const ch = srcTag[idx];
    if (q) {
      if (ch === q) q = null;
      idx++;
      continue;
    }
    const dm = /^dangerouslySetInnerHTML\s*=\s*\{/.exec(srcTag.slice(idx));
    if (dm && (idx === 0 || !/[A-Za-z0-9_$-]/.test(srcTag[idx - 1]))) {
      const outerStart = idx + dm[0].length - 1;
      const outerEnd = findBalancedDelimEndSimple(srcTag, outerStart, "{", "}", true);
      if (outerEnd === -1) break;
      let ei = outerStart + 1;
      let eq = null;
      let eLastSig = "";
      const eParenStack = [];
      while (ei < outerEnd) {
        const ec = srcTag[ei];
        if (eq) {
          if (ec === "\\" && ei + 1 < outerEnd) {
            ei += quotedEscLen(srcTag, ei, outerEnd);
            continue;
          }
          if (eq === "`" && ec === "$" && srcTag[ei + 1] === "{") {
            const be = findBalancedDelimEndSimple(srcTag, ei + 1, "{", "}");
            if (be !== -1 && be < outerEnd) {
              ei = be + 1;
              continue;
            }
          }
          if (ec === eq || (eq !== "`" && ec === "\n")) {
            eLastSig = ec;
            eq = null;
          }
          ei++;
          continue;
        }
        if (ec === "/" && srcTag[ei + 1] === "*") {
          const ce = srcTag.indexOf("*/", ei + 2);
          ei = ce === -1 || ce + 2 > outerEnd ? outerEnd : ce + 2;
          continue;
        }
        if (ec === "/" && srcTag[ei + 1] === "/") {
          const nl = srcTag.indexOf("\n", ei + 2);
          ei = nl === -1 || nl >= outerEnd ? outerEnd : nl + 1;
          continue;
        }
        const eReEnd = skipJsRegexInExpr(srcTag, ei, eLastSig, outerStart + 1);
        if (eReEnd !== -1 && eReEnd <= outerEnd) {
          eLastSig = "/";
          ei = eReEnd;
          continue;
        }
        if (ec === "{") {
          const be = findBalancedDelimEndSimple(srcTag, ei, "{", "}", true);
          if (be === -1 || be >= outerEnd) break;
          outSpans.push(...collectHtmlPropValSpansFromObj(srcTag.slice(ei + 1, be), ei + 1));
          eLastSig = "}";
          ei = be + 1;
          continue;
        }
        if (ec === '"' || ec === "'" || ec === "`") {
          eq = ec;
          eLastSig = ec;
        } else if (ec === "(") {
          eParenStack.push(isCtrlParenAt(srcTag, ei, outerStart + 1, true));
          eLastSig = "(";
        } else if (ec === ")") {
          eLastSig = eParenStack.length > 0 && eParenStack.pop() ? "control)" : ")";
        } else if (!/\s/.test(ec)) {
          eLastSig = ec === ">" && ei > outerStart + 1 && srcTag[ei - 1] === "=" ? "=>" : ec;
        }
        ei++;
      }
      idx = outerEnd + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      idx++;
      continue;
    }
    if (ch === "{") {
      const be = findBalancedDelimEndSimple(srcTag, idx, "{", "}", true);
      if (be !== -1) {
        idx = be + 1;
        continue;
      }
    }
    idx++;
  }
  return outSpans;
}

export function extractRealStyleBlocks(src, markupCtx = null, scanOptions = {}) {
  const s = String(src || "");
  const ctx = markupCtx || scanMarkupContexts(s, scanOptions);
  const blocks = [];
  const sfcFlags = resolveMarkupSfcFlags(scanOptions);
  const allowJsx = sfcFlags.allowJsx;
  const styleCaseSens = allowJsx || sfcFlags.braceExprs || sfcFlags.mustacheExprs;
  for (const tag of ctx.openTags) {
    if (!isRawHtmlTag(tag, "style", styleCaseSens)) continue;
    const openTagRaw = s.slice(tag.start, tag.end);
    const isScss = RAW_TAG_SCSS_RE.test(rawTagLang(openTagRaw));
    const isScoped = /\bscoped\b/i.test(openTagRaw);
    const isJsxTagAttr = /(?<![a-zA-Z0-9_-])jsx(?![a-zA-Z0-9_-])(?:\s*=\s*(?:\{\s*true\s*\}|["']true["']))?(?!\s*=\s*(?:\{\s*false\s*\}|["']false["']))/i.test(openTagRaw);
    const isGlobalAttr = /(?<![a-zA-Z0-9_-])global(?![a-zA-Z0-9_-])(?:\s*=\s*(?:\{\s*true\s*\}|["']true["']))?(?!\s*=\s*(?:\{\s*false\s*\}|["']false["']))/i.test(openTagRaw);
    const closeInfo = tag.selfClosing ? null : findStyleCloseRaw(s, tag.end, isScss, !sfcFlags.isMarkupSfc);
    const dSpans = !sfcFlags.isMarkupSfc ? extractDangerouslySetInnerHtmlExprSpans(openTagRaw) : [];
    for (const [es, ee] of dSpans) {
      const bodyStart = tag.start + es;
      const bodyEnd = tag.start + ee;
      blocks.push({
        openStart: tag.start,
        openEnd: tag.end,
        bodyStart,
        bodyEnd,
        closeEnd: closeInfo ? closeInfo.closeEnd : tag.end,
        text: s.slice(bodyStart, bodyEnd),
        isScss,
        isScoped,
        isBlockIsolatedScope: false,
        isJsxStyle: true,
        isDangerousHtml: true,
      });
    }
    if (tag.selfClosing || !closeInfo) continue;
    const text = s.slice(tag.end, closeInfo.closeStart);
    if (dSpans.length > 0 && text.trim().length === 0) continue;
    const isJsxStyle = !sfcFlags.isMarkupSfc && /^\s*\{/.test(text);
    blocks.push({
      openStart: tag.start,
      openEnd: tag.end,
      bodyStart: tag.end,
      bodyEnd: closeInfo.closeStart,
      closeEnd: closeInfo.closeEnd,
      text,
      isScss,
      isScoped,
      isBlockIsolatedScope: Boolean(isJsxStyle && isJsxTagAttr && !isGlobalAttr),
      isJsxStyle,
      isDangerousHtml: false,
    });
  }
  return blocks;
}

function walkStyleJsxJsRange(str, rangeStart, rangeEnd, onTemplate, onString, inCssQuote = false, allowJsx = true) {
  let i = rangeStart;
  let lastSig = "{";
  const parenStack = [];
  while (i < rangeEnd) {
    const ch = str[i];
    if (ch === "/" && str[i + 1] === "/") {
      const nl = str.indexOf("\n", i + 2);
      i = nl === -1 || nl >= rangeEnd ? rangeEnd : nl + 1;
      continue;
    }
    if (ch === "/" && str[i + 1] === "*") {
      const ce = str.indexOf("*/", i + 2);
      i = ce === -1 || ce + 2 > rangeEnd ? rangeEnd : ce + 2;
      continue;
    }
    const reEnd = skipJsRegexInExpr(str, i, lastSig, rangeStart, false, allowJsx);
    if (reEnd !== -1 && reEnd <= rangeEnd) {
      lastSig = "/";
      i = reEnd;
      continue;
    }
    if (allowJsx) {
      const jsxEnd = skipJsxElementIfAllowed(str, i, rangeEnd, lastSig, rangeStart);
      if (jsxEnd !== -1) {
        lastSig = ">";
        i = jsxEnd;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      const innerStart = i + 1;
      let k = innerStart;
      while (k < rangeEnd) {
        if (str[k] === "\\" && k + 1 < rangeEnd) { k += quotedEscLen(str, k, rangeEnd); continue; }
        if (str[k] === ch || str[k] === "\n") break;
        k++;
      }
      const closeIdx = k < rangeEnd && str[k] === ch ? k + 1 : k;
      const beforeComp = /(?:===?|!==?)\s*$/.test(str.slice(Math.max(rangeStart, i - 8), i));
      const afterComp = /^\s*(?:===?|!==?)/.test(str.slice(closeIdx, Math.min(rangeEnd, closeIdx + 8)));
      if (!beforeComp && !afterComp && k > innerStart) {
        onString(innerStart, k, inCssQuote);
      }
      lastSig = ch;
      i = closeIdx;
      continue;
    }
    if (ch === "`") {
      const btStart = i;
      const chunks = [];
      const urlSpans = [];
      let segStart = btStart + 1;
      let k = segStart;
      let cssQ = null;
      let urlEnd = -1;
      while (k < rangeEnd) {
        const tc = str[k];
        if (cssQ) {
          if (tc === "\\") {
            const esc = advanceTemplateEscapeInsideQuote(str, k, rangeEnd, cssQ);
            k = esc.nextIdx;
            continue;
          }
          if (tc === "$" && str[k + 1] === "{") {
            const endE = findBalancedDelimEndSimple(str, k + 1, "{", "}", allowJsx);
            if (endE !== -1 && endE < rangeEnd) {
              if (k > segStart) chunks.push([segStart, k]);
              walkStyleJsxJsRange(str, k + 2, endE, onTemplate, onString, true, allowJsx);
              k = endE + 1;
              segStart = k;
              continue;
            }
          }
          if (tc === cssQ || tc === "\n") cssQ = null;
          k++;
          continue;
        }
        if (tc === "\\") {
          k = advanceTemplateEscapeOutsideQuote(str, k, rangeEnd);
          continue;
        }
        if (tc === "$" && str[k + 1] === "{") {
          const endE = findBalancedDelimEndSimple(str, k + 1, "{", "}", allowJsx);
          if (endE !== -1 && endE < rangeEnd) {
            if (k > segStart) chunks.push([segStart, k]);
            walkStyleJsxJsRange(str, k + 2, endE, onTemplate, onString, inCssQuote, allowJsx);
            k = endE + 1;
            segStart = k;
            continue;
          }
        }
        if (tc === "`") {
          if (k > segStart) chunks.push([segStart, k]);
          onTemplate(btStart, k + 1, chunks, urlSpans);
          k++;
          break;
        }
        if (tc === "/" && str[k + 1] === "*") {
          const endC = findTemplateBlockCommentEnd(str, k, rangeEnd, true, allowJsx);
          k = endC === -1 ? rangeEnd : endC;
          continue;
        }
        if (k >= urlEnd) {
          const uEnd = skipTemplateCssUnquotedUrl(str, k, btStart + 1, rangeEnd, allowJsx);
          if (uEnd !== -1) {
            if (!str.slice(k, uEnd).includes("${")) {
              k = uEnd;
              continue;
            }
            urlEnd = uEnd;
            urlSpans.push([k, uEnd]);
          }
        }
        if (k >= urlEnd && isTemplateCssLineCommentStart(str, k, btStart + 1, rangeEnd)) {
          k = findTemplateLineCommentEnd(str, k, rangeEnd, true, allowJsx);
          continue;
        }
        if (tc === '"' || tc === "'") cssQ = tc;
        k++;
      }
      lastSig = "`";
      i = k;
      continue;
    }
    if (ch === "(") {
      parenStack.push(isCtrlParenAt(str, i, rangeStart, allowJsx));
      lastSig = "(";
    } else if (ch === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
    } else if (!/\s/.test(ch)) {
      lastSig = ch === ">" && i > rangeStart && str[i - 1] === "=" ? "=>" : ch;
    }
    i++;
  }
}

export function findStyleJsxTemplateRanges(src, markupCtx = null, scanOptions = {}) {
  const s = String(src || "");
  const out = [];
  const allowJsx = resolveMarkupSfcFlags(scanOptions).allowJsx;
  for (const blk of extractRealStyleBlocks(s, markupCtx, scanOptions)) {
    if (!blk.isJsxStyle) continue;
    walkStyleJsxJsRange(
      s,
      blk.bodyStart,
      blk.bodyEnd,
      (btStart, btEnd) => {
        out.push({ start: btStart, end: btEnd, contentStart: btStart + 1, contentEnd: btEnd - 1 });
      },
      () => {},
      false,
      allowJsx
    );
  }
  return out;
}

export function findStyleJsxCssStringSpans(src, markupCtx = null, scanOptions = {}) {
  const s = String(src || "");
  const out = [];
  const allowJsx = resolveMarkupSfcFlags(scanOptions).allowJsx;
  for (const blk of extractRealStyleBlocks(s, markupCtx, scanOptions)) {
    if (!blk.isJsxStyle) continue;
    walkStyleJsxJsRange(
      s,
      blk.bodyStart,
      blk.bodyEnd,
      () => {},
      (innerStart, innerEnd, inCssQuote) => {
        if (!inCssQuote) out.push({ start: innerStart, end: innerEnd });
      },
      false,
      allowJsx
    );
  }
  return out;
}

export function findStyleJsxSingleLineStringSpans(blkText) {
  const s = String(blkText || "");
  const spans = [];
  walkStyleJsxJsRange(
    s,
    0,
    s.length,
    () => {},
    (innerStart, innerEnd, inCssQuote) => {
      if (!inCssQuote) spans.push([innerStart, innerEnd]);
    }
  );
  return spans;
}

export function cleanStyleBlockTextWithMapPreservingLines(blkText, isJsxStyle = false, maskCssStrings = false) {
  const s = String(blkText || "");
  if (!isJsxStyle) return { text: s, rawStarts: null, rawEnds: null };
  const out = s.split("").map((c) => (c === "\n" ? "\n" : " "));
  const rawStarts = new Array(s.length).fill(null);
  const rawEnds = new Array(s.length).fill(null);
  let hasMap = false;
  const mergeChunkMap = (baseOff, cs, ce, resMap, preFilterStr = null) => {
    for (let k = cs; k < ce; k++) {
      const ch = resMap.text[k - baseOff];
      if (ch !== undefined && out[k] !== "\n") out[k] = ch;
      if (resMap.rawStarts && resMap.rawEnds && resMap.rawStarts[k - baseOff] != null) {
        if (!preFilterStr || out[k] !== "\n") {
          rawStarts[k] = baseOff + resMap.rawStarts[k - baseOff];
          rawEnds[k] = baseOff + resMap.rawEnds[k - baseOff];
          hasMap = true;
        }
      }
    }
  };
  walkStyleJsxJsRange(
    s,
    0,
    s.length,
    (btStart, btEnd, chunks, urlSpans = []) => {
      const baseOff = btStart + 1;
      const tplChars = s.slice(baseOff, btEnd - 1).split("");
      const maskInterpGap = (gsAbs, geAbs) => {
        if (geAbs <= gsAbs) return;
        const gs = Math.max(0, gsAbs - baseOff);
        const ge = Math.min(tplChars.length, geAbs - baseOff);
        const hasBraceWrap = ge - gs >= 3 && tplChars[gs] === "$" && tplChars[gs + 1] === "{" && tplChars[ge - 1] === "}";
        const innerS = hasBraceWrap ? gs + 2 : gs;
        const innerE = hasBraceWrap ? ge - 1 : ge;
        for (let k = innerS; k < innerE; k++) {
          if (tplChars[k] === "\n") continue;
          const absK = baseOff + k;
          const inUrl = urlSpans.some(([us, ue]) => absK >= us && absK < ue);
          tplChars[k] = inUrl ? "_" : " ";
        }
      };
      let pos = baseOff;
      for (const [cs, ce] of chunks) {
        if (cs > pos) maskInterpGap(pos, cs);
        pos = Math.max(pos, ce);
      }
      if (btEnd - 1 > pos) maskInterpGap(pos, btEnd - 1);
      const noCmt = stripCssCommentsInTemplatePreservingLines(tplChars.join(""));
      const normRes = normalizeJsCssQuoteEscapesWithMap(noCmt, { templateMode: maskCssStrings });
      const maskedText = maskCssStrings ? maskCssQuotedStringsInTemplatePreservingLines(normRes.text) : normRes.text;
      for (const [cs, ce] of chunks) {
        mergeChunkMap(baseOff, cs, ce, { text: maskedText, rawStarts: normRes.rawStarts, rawEnds: normRes.rawEnds });
      }
    },
    (strStart, strEnd, inCssQuote) => {
      if (inCssQuote) return;
      const normRes = normalizeJsCssQuoteEscapesWithMap(s.slice(strStart, strEnd));
      let innerStripped = stripRawCssCommentsPreservingLines(normRes.text);
      if (maskCssStrings) innerStripped = maskCssQuotedStringsPreservingLines(innerStripped);
      mergeChunkMap(strStart, strStart, strEnd, { text: innerStripped, rawStarts: normRes.rawStarts, rawEnds: normRes.rawEnds });
    }
  );
  return {
    text: out.join(""),
    rawStarts: hasMap ? rawStarts : null,
    rawEnds: hasMap ? rawEnds : null,
  };
}

export function cleanStyleBlockTextPreservingLines(blkText, isJsxStyle = false, maskCssStrings = false) {
  const text = cleanStyleBlockTextWithMapPreservingLines(blkText, isJsxStyle, maskCssStrings).text;
  // Text from a nested template literal is no close tag, and must not end the block when the cleaned file is read again.
  return isJsxStyle ? text.replace(/<\/style\s*>/gi, (m) => m.replace(/[^\n]/g, " ")) : text;
}
/**
 * Svelte allows `class="p-4 {ok ? "a" : ""}"`: the quote of the attribute inside its own `{…}`. Every reader here ends an
 * attribute at its quote, so the strings of such an expression get the other quote. `style="{…}"` is `style={…}`, and is
 * read as that. Offsets and lines stay the same.
 */
export function normalizeSvelteAttrQuotes(src) {
  const s = String(src || "");
  if (!/=["'][^"'{]*\{/.test(s)) return s;
  const raw = [...s.matchAll(/<(script|style)(?=[\s>])[\s\S]*?<\/\1\s*>|<!---?>|<!--[\s\S]*?--!?>/gi)].map((m) => [m.index, m.index + m[0].length]);
  const parts = [];
  let at = 0;
  const re = /(?<=\s[\w:|.-]+=)["']/g;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (hasSortedSpanAt(raw, m.index)) continue;
    const q = m[0];
    const other = q === '"' ? "'" : '"';
    let k = m.index + 1;
    const wholeEnd = s[k] === "{" && s.endsWith(" style=", k - 1) ? findBalancedDelimEndSimple(s, k, "{", "}") : -1;
    if (wholeEnd !== -1 && s[wholeEnd + 1] === q) {
      parts.push(s.slice(at, m.index), " ", s.slice(k, wholeEnd + 1), " ");
      at = wholeEnd + 2;
      re.lastIndex = at;
      continue;
    }
    while (k < s.length && s[k] !== q) {
      const end = s[k] === "{" ? findBalancedDelimEndSimple(s, k, "{", "}") : -1;
      if (end !== -1 && s.slice(k, end).includes(q)) {
        const expr = s.slice(k, end).replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, (lit) =>
          lit[0] === q ? other + lit.slice(1, -1).replaceAll(other, "_") + other : lit.replaceAll(q, "_")
        );
        parts.push(s.slice(at, k), expr);
        at = end;
      }
      k = end === -1 ? k + 1 : end + 1;
    }
    re.lastIndex = k + 1;
  }
  return parts.length > 0 ? parts.join("") + s.slice(at) : s;
}

export function transformStyleJsxCssSpansPreservingJs(blkText, transformCssFn) {
  const s = String(blkText || "");
  const cleanedRes = cleanStyleBlockTextWithMapPreservingLines(s, true, false);
  const cleaned = cleanedRes.text;
  const tplEntries = [];
  const strEntries = [];
  walkStyleJsxJsRange(
    s,
    0,
    s.length,
    (btStart, btEnd, chunks, urlSpans) => {
      tplEntries.push({ btStart, btEnd, chunks, urlSpans: urlSpans || [] });
    },
    (strStart, strEnd, inCssQuote) => {
      if (!inCssQuote) strEntries.push({ strStart, strEnd });
    }
  );
  let workCss = cleaned;
  if (tplEntries.some((entry) => entry.urlSpans.length > 0)) {
    const workChars = cleaned.split("");
    const fillUrlGap = (gs, ge, urlSpans) => {
      if (ge <= gs) return;
      for (const [us, ue] of urlSpans) {
        const fs = Math.max(gs, us);
        const fe = Math.min(ge, ue);
        for (let k = fs; k < fe; k++) {
          if (workChars[k] !== "\n") workChars[k] = "_";
        }
      }
    };
    for (const { btStart, btEnd, chunks, urlSpans } of tplEntries) {
      if (urlSpans.length === 0) continue;
      let pos = btStart + 1;
      for (const [cs, ce] of chunks) {
        fillUrlGap(pos, cs, urlSpans);
        pos = ce;
      }
      fillUrlGap(pos, btEnd - 1, urlSpans);
    }
    workCss = workChars.join("");
  }
  const transformed = String((typeof transformCssFn === "function" ? transformCssFn(workCss) : workCss) ?? workCss);
  const out = s.split("");
  const applyTransformedSpan = (rangeStart, rangeEnd, outerQ = null) => {
    const isEscRunAt = (idx) => {
      if (!cleanedRes.rawStarts || !cleanedRes.rawEnds) return false;
      const rs = cleanedRes.rawStarts[idx];
      const re = cleanedRes.rawEnds[idx];
      return rs != null && re != null && (rs !== idx || re !== idx + 1);
    };
    const clearOddQuoteBackslash = (idx) => {
      if (!outerQ || idx <= rangeStart || s[idx - 1] !== "\\" || (s[idx] !== outerQ && s[idx] !== "\\")) return;
      let bs = 0;
      for (let b = idx - 1; b >= rangeStart && s[b] === "\\"; b--) bs++;
      if (bs % 2 === 1 && out[idx - 1] === "\\") out[idx - 1] = " ";
    };
    let k = rangeStart;
    while (k < rangeEnd) {
      if (isEscRunAt(k)) {
        const runS = k;
        while (k < rangeEnd && isEscRunAt(k)) k++;
        let anyDiff = false;
        for (let j = runS; j < k; j++) {
          if (out[j] !== "\n" && transformed[j] !== undefined && transformed[j] !== workCss[j]) {
            anyDiff = true;
            break;
          }
        }
        if (anyDiff) {
          for (let j = runS; j < k; j++) {
            if (out[j] === "\n" || transformed[j] === undefined) continue;
            out[j] = transformed[j];
            clearOddQuoteBackslash(j);
          }
        }
        continue;
      }
      if (out[k] !== "\n" && transformed[k] !== undefined && transformed[k] !== workCss[k]) {
        clearOddQuoteBackslash(k);
        out[k] = transformed[k];
      }
      k++;
    }
  };
  for (const { btStart, btEnd, chunks } of tplEntries) {
    for (let ci = 0; ci < chunks.length; ci++) {
      const [cs, ce] = chunks[ci];
      applyTransformedSpan(cs, ce, null);
      const nextCs = ci + 1 < chunks.length ? chunks[ci + 1][0] : btEnd - 1;
      if (ce < nextCs) {
        let pk = ce - 1;
        while (pk >= btStart + 1 && /\s/.test(cleaned[pk])) pk--;
        let nk = nextCs;
        while (nk < btEnd - 1 && /\s/.test(cleaned[nk])) nk++;
        const prevBlanked = pk >= btStart + 1 && workCss[pk] !== transformed[pk];
        const nextBlanked = nk < btEnd - 1 && workCss[nk] !== transformed[nk];
        const isBlankedDeclTail = (() => {
          if (!prevBlanked) return false;
          if (cleaned[pk] === ";" || cleaned[pk] === "{" || cleaned[pk] === "}") return false;
          if (!(nk >= btEnd - 1 || cleaned[nk] === "}")) return false;
          for (let sk = pk; sk >= btStart + 1; sk--) {
            const ch = cleaned[sk];
            if (/\s/.test(ch)) continue;
            if ((ch === ";" || ch === "{" || ch === "}") && workCss[sk] === transformed[sk]) break;
            if (workCss[sk] === transformed[sk]) return false;
          }
          return true;
        })();
        if ((prevBlanked && nextBlanked) || isBlankedDeclTail) {
          maskRangePreservingLines(out, ce, nextCs);
        }
      }
    }
  }
  for (const { strStart, strEnd } of strEntries) {
    const outerQ = strStart > 0 ? s[strStart - 1] : "";
    applyTransformedSpan(strStart, strEnd, outerQ);
  }
  return out.join("");
}

export function isNonCallHelperDecl(src, matchIndex, openParen, closeParen, findBalFn = null) {
  const s = String(src || "");
  const pre = s.slice(Math.max(0, matchIndex - 48), matchIndex);
  if (/\bfunction\s*\*?\s*$/.test(pre)) return true;
  if (/(?:^|[{;,\n])[ \t]*\*\s*$/.test(pre)) return true;
  if (/(?:^|[^\w$.])(?:async|static|public|private|protected|readonly|abstract|override|get|set)\s*\*?\s*$/.test(pre)) return true;
  let pos = closeParen + 1;
  while (pos < s.length && /\s/.test(s[pos])) pos++;
  if (pos >= s.length) return false;
  if (s[pos] === "{") return true;
  if (s[pos] !== ":") return false;
  const prevNonWsIdx = skipWsAndJsCommentsBack(s, matchIndex - 1, 0);
  const prevCh = prevNonWsIdx >= 0 ? s[prevNonWsIdx] : "";
  const hasNewlineBefore = prevNonWsIdx >= 0 && s.slice(prevNonWsIdx + 1, matchIndex).includes("\n");
  const prevIsExprOp =
    prevNonWsIdx >= 0 &&
    (/[?:=([+&|!~^*/%-]/.test(prevCh) || (prevCh === ">" && prevNonWsIdx > 0 && s[prevNonWsIdx - 1] === "="));
  let prevIsPrefixKw = false;
  if (prevNonWsIdx >= 0 && /[A-Za-z0-9_$]/.test(prevCh)) {
    let ks = prevNonWsIdx;
    while (ks > 0 && /[A-Za-z0-9_$]/.test(s[ks - 1])) ks--;
    const w = s.slice(ks, prevNonWsIdx + 1);
    const bKs = skipWsAndJsCommentsBack(s, ks - 1, 0);
    const isMem = bKs >= 0 && (s[bKs] === "." || s[bKs] === "#");
    prevIsPrefixKw =
      !isMem && /^(?:return|throw|yield|await|void|typeof|delete|new|in|of|instanceof|case|else|do)$/.test(w);
  }
  const isDeclStartBoundary =
    prevNonWsIdx < 0 ||
    prevCh === "{" ||
    prevCh === ";" ||
    prevCh === "," ||
    prevCh === "}" ||
    (hasNewlineBefore && !prevIsExprOp && !prevIsPrefixKw && prevCh !== "." && prevCh !== "#");
  if (!isDeclStartBoundary) return false;
  const bal = findBalFn || ((str, oi, oc, cc) => findBalancedDelimEndSimple(str, oi, oc, cc, false));
  let p = pos + 1;
  const limit = Math.min(s.length, pos + 1024);
  while (p < limit) {
    while (p < limit && (s[p] === " " || s[p] === "\t" || s[p] === "\r")) p++;
    if (p >= limit) break;
    const c = s[p];
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      p++;
      while (p < limit) {
        if (s[p] === "\\" && p + 1 < limit) { p += quotedEscLen(s, p, limit); continue; }
        if (s[p] === q || (q !== "`" && s[p] === "\n")) { p++; break; }
        p++;
      }
      continue;
    }
    if (c === "(" || c === "[" || c === "<") {
      const cc = c === "(" ? ")" : c === "[" ? "]" : ">";
      const endD = c === "<"
        ? (() => {
            let d = 1;
            let k = p + 1;
            let gq = null;
            while (k < limit && d > 0) {
              const gc = s[k];
              if (gq) { if (gc === "\\" && k + 1 < limit) { k += quotedEscLen(s, k, limit); continue; } if (gc === gq) gq = null; k++; continue; }
              if (gc === '"' || gc === "'" || gc === "`") gq = gc;
              else if (gc === "<") d++;
              else if (gc === ">" && s[k - 1] !== "=") d--;
              k++;
            }
            return d === 0 ? k - 1 : -1;
          })()
        : bal(s, p, c, cc);
      if (endD === -1 || endD >= limit) return false;
      p = endD + 1;
      continue;
    }
    if (c === "{") {
      const beforeBrace = s.slice(pos + 1, p).trim();
      if (
        beforeBrace.length > 0 &&
        !/[|&(?=,]$/.test(beforeBrace) &&
        !/=>$/.test(beforeBrace) &&
        !/\b(?:as|satisfies)$/.test(beforeBrace) &&
        !/^<(?:[A-Za-z][^>]*)?>$/.test(beforeBrace)
      ) {
        return true;
      }
      const endB = bal(s, p, "{", "}");
      if (endB === -1 || endB >= limit) return false;
      let afterB = endB + 1;
      while (afterB < limit && /\s/.test(s[afterB])) afterB++;
      if (afterB < limit && s[afterB] === "{") return true;
      p = endB + 1;
      continue;
    }
    if (c === ";" || c === "," || c === "}" || c === "\n") {
      const argInner = s.slice(openParen + 1, closeParen).trim();
      const looksLikeParamList = argInner === "" || /^(?:\.\.\.|[A-Za-z_$][\w$]*\s*[?:,=)]|this\s*:)/.test(argInner);
      return isDeclStartBoundary && looksLikeParamList;
    }
    p++;
  }
  return false;
}

export function extractStyledAttrsStyleValueSpans(src, argsStart, argsEnd, allowJsx = true) {
  const s = String(src || "");
  const spans = [];
  const trimSpan = (s0, e0) => {
    let l = s0;
    let r = e0;
    while (true) {
      while (l < r && /\s/.test(s[l])) l++;
      while (r > l && /\s/.test(s[r - 1])) r--;
      const nextR = typeof stripTrailingTsCastEnd === "function" ? stripTrailingTsCastEnd(s, l, r) : r;
      if (nextR !== r) {
        r = nextR;
        continue;
      }
      let peeled = false;
      while (l < r && s[l] === "(" && s[r - 1] === ")") {
        if (findBalancedDelimEndSimple(s, l, "(", ")", allowJsx) !== r - 1) break;
        l++;
        r--;
        while (l < r && /\s/.test(s[l])) l++;
        while (r > l && /\s/.test(s[r - 1])) r--;
        peeled = true;
      }
      if (peeled) continue;
      break;
    }
    return [l, r];
  };
  const splitTop = (s0, e0, sepChar) => {
    const parts = [];
    let curS = s0;
    let p = 0;
    let b = 0;
    let br = 0;
    let q = null;
    let ls = "";
    const pStack = [];
    for (let k = s0; k < e0; k++) {
      const kc = s[k];
      if (q) {
        if (kc === "\\" && k + 1 < e0) { k += quotedEscLen(s, k, e0) - 1; continue; }
        if (q === "`" && kc === "$" && k + 1 < e0 && s[k + 1] === "{") {
          const se = findBalancedDelimEndSimple(s, k + 1, "{", "}", allowJsx);
          if (se !== -1 && se < e0) { ls = "}"; k = se; continue; }
        }
        if (kc === q || (q !== "`" && kc === "\n")) { q = null; ls = kc; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(s, k, ls, s0, false, allowJsx);
      if (reEnd !== -1 && reEnd <= e0) { ls = "/"; k = reEnd - 1; continue; }
      if (allowJsx) {
        const je = skipJsxElementIfAllowed(s, k, e0, ls, s0);
        if (je !== -1) { ls = ">"; k = je - 1; continue; }
      }
      if (kc === '"' || kc === "'" || kc === "`") q = kc;
      else if (kc === "(") {
        pStack.push(isCtrlParenAt(s, k, s0, allowJsx));
        p++;
        ls = "(";
      } else if (kc === ")") {
        p = Math.max(0, p - 1);
        ls = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      } else if (kc === "[") { b++; ls = "["; }
      else if (kc === "]") { b = Math.max(0, b - 1); ls = "]"; }
      else if (kc === "{") { br++; ls = "{"; }
      else if (kc === "}") { br = Math.max(0, br - 1); ls = "}"; }
      else if (kc === sepChar && p === 0 && b === 0 && br === 0) {
        parts.push([curS, k]);
        curS = k + 1;
        ls = kc;
      } else if (!/\s/.test(kc)) {
        ls = kc;
      }
    }
    parts.push([curS, e0]);
    return parts;
  };
  const findArrow = (s0, e0) => {
    let p = 0;
    let b = 0;
    let br = 0;
    let q = null;
    let ls = "";
    for (let k = s0; k < e0 - 1; k++) {
      const kc = s[k];
      if (q) {
        if (kc === "\\" && k + 1 < e0) { k += quotedEscLen(s, k, e0) - 1; continue; }
        if (q === "`" && kc === "$" && k + 1 < e0 && s[k + 1] === "{") {
          const se = findBalancedDelimEndSimple(s, k + 1, "{", "}", allowJsx);
          if (se !== -1 && se < e0) { ls = "}"; k = se; continue; }
        }
        if (kc === q || (q !== "`" && kc === "\n")) { q = null; ls = kc; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(s, k, ls, s0, false, allowJsx);
      if (reEnd !== -1 && reEnd <= e0) { ls = "/"; k = reEnd - 1; continue; }
      if (allowJsx) {
        const je = skipJsxElementIfAllowed(s, k, e0, ls, s0);
        if (je !== -1) { ls = ">"; k = je - 1; continue; }
      }
      if (kc === '"' || kc === "'" || kc === "`") q = kc;
      else if (kc === "(") { p++; ls = "("; }
      else if (kc === ")") { p = Math.max(0, p - 1); ls = ")"; }
      else if (kc === "[") { b++; ls = "["; }
      else if (kc === "]") { b = Math.max(0, b - 1); ls = "]"; }
      else if (kc === "{") { br++; ls = "{"; }
      else if (kc === "}") { br = Math.max(0, br - 1); ls = "}"; }
      else if (kc === "=" && s[k + 1] === ">" && p === 0 && b === 0 && br === 0) return k;
      else if (!/\s/.test(kc)) ls = kc;
    }
    return -1;
  };
  const collectBlockReturns = (bs0, be0) => {
    const ret = [];
    let p = 0;
    let b = 0;
    let br = 0;
    let q = null;
    let ls = "";
    for (let k = bs0; k < be0; k++) {
      const kc = s[k];
      if (q) {
        if (kc === "\\" && k + 1 < be0) { k += quotedEscLen(s, k, be0) - 1; continue; }
        if (q === "`" && kc === "$" && k + 1 < be0 && s[k + 1] === "{") {
          const se = findBalancedDelimEndSimple(s, k + 1, "{", "}", allowJsx);
          if (se !== -1 && se < be0) { ls = "}"; k = se; continue; }
        }
        if (kc === q || (q !== "`" && kc === "\n")) { q = null; ls = kc; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(s, k, ls, bs0, false, allowJsx);
      if (reEnd !== -1 && reEnd <= be0) { ls = "/"; k = reEnd - 1; continue; }
      if (allowJsx) {
        const je = skipJsxElementIfAllowed(s, k, be0, ls, bs0);
        if (je !== -1) { ls = ">"; k = je - 1; continue; }
      }
      if (kc === '"' || kc === "'" || kc === "`") q = kc;
      else if (kc === "(") { p++; ls = "("; }
      else if (kc === ")") { p = Math.max(0, p - 1); ls = ")"; }
      else if (kc === "[") { b++; ls = "["; }
      else if (kc === "]") { b = Math.max(0, b - 1); ls = "]"; }
      else if (kc === "{") { br++; ls = "{"; }
      else if (kc === "}") { br = Math.max(0, br - 1); ls = "}"; }
      else if (
        p === 0 && b === 0 && br === 0 &&
        kc === "r" &&
        (k === bs0 || !/[A-Za-z0-9_$]/.test(s[k - 1])) &&
        /^return(?![A-Za-z0-9_$])/.test(s.slice(k, Math.min(be0, k + 8)))
      ) {
        const rs = k + 6;
        let rp = 0;
        let rb = 0;
        let rbr = 0;
        let rq = null;
        let rls = "return";
        let ek = rs;
        while (ek < be0) {
          const rc = s[ek];
          if (rq) {
            if (rc === "\\" && ek + 1 < be0) { ek += quotedEscLen(s, ek, be0); continue; }
            if (rq === "`" && rc === "$" && ek + 1 < be0 && s[ek + 1] === "{") {
              const se = findBalancedDelimEndSimple(s, ek + 1, "{", "}", allowJsx);
              if (se !== -1 && se < be0) { rls = "}"; ek = se + 1; continue; }
            }
            if (rc === rq || (rq !== "`" && rc === "\n")) { rq = null; rls = rc; }
            ek++;
            continue;
          }
          const rre = skipJsRegexInExpr(s, ek, rls, rs, false, allowJsx);
          if (rre !== -1 && rre <= be0) { rls = "/"; ek = rre; continue; }
          if (allowJsx) {
            const je = skipJsxElementIfAllowed(s, ek, be0, rls, rs);
            if (je !== -1) { rls = ">"; ek = je; continue; }
          }
          if (rc === '"' || rc === "'" || rc === "`") rq = rc;
          else if (rc === "(") { rp++; rls = "("; }
          else if (rc === ")") { if (rp === 0 && rb === 0 && rbr === 0) break; rp--; rls = ")"; }
          else if (rc === "[") { rb++; rls = "["; }
          else if (rc === "]") { if (rb === 0 && rp === 0 && rbr === 0) break; rb--; rls = "]"; }
          else if (rc === "{") { rbr++; rls = "{"; }
          else if (rc === "}") { if (rbr === 0 && rp === 0 && rb === 0) break; rbr--; rls = "}"; }
          else if (rc === ";" && rp === 0 && rb === 0 && rbr === 0) break;
          else if (!/\s/.test(rc)) rls = rc;
          ek++;
        }
        ret.push([rs, ek]);
        k = ek;
        ls = ";";
        continue;
      } else if (!/\s/.test(kc)) {
        ls = kc;
      }
    }
    return ret;
  };
  const visit = (s0, e0, depth = 0) => {
    if (depth > 64) return;
    const [l, r] = trimSpan(s0, e0);
    if (l >= r) return;
    const arr = findArrow(l, r);
    if (arr !== -1) {
      let bl = arr + 2;
      let br = r;
      let bodyWrapped = false;
      while (true) {
        while (bl < br && /\s/.test(s[bl])) bl++;
        while (br > bl && /\s/.test(s[br - 1])) br--;
        const nextR = typeof stripTrailingTsCastEnd === "function" ? stripTrailingTsCastEnd(s, bl, br) : br;
        if (nextR !== br) {
          br = nextR;
          continue;
        }
        let peeled = false;
        while (bl < br && s[bl] === "(" && s[br - 1] === ")") {
          if (findBalancedDelimEndSimple(s, bl, "(", ")", allowJsx) !== br - 1) break;
          bl++;
          br--;
          while (bl < br && /\s/.test(s[bl])) bl++;
          while (br > bl && /\s/.test(s[br - 1])) br--;
          bodyWrapped = true;
          peeled = true;
        }
        if (peeled) continue;
        break;
      }
      if (!bodyWrapped && bl < br && s[bl] === "{" && findBalancedDelimEndSimple(s, bl, "{", "}", allowJsx) === br - 1) {
        for (const [rs, re] of collectBlockReturns(bl + 1, br - 1)) visit(rs, re, depth + 1);
      } else {
        visit(bl, br, depth + 1);
      }
      return;
    }
    if (s[l] === "{" && findBalancedDelimEndSimple(s, l, "{", "}", allowJsx) === r - 1) {
      for (const [ps, pe] of splitTop(l + 1, r - 1, ",")) {
        const colParts = splitTop(ps, pe, ":");
        if (colParts.length < 2) continue;
        let rawK = s.slice(colParts[0][0], colParts[0][1]).trim();
        if (rawK.startsWith("[") && rawK.endsWith("]")) rawK = rawK.slice(1, -1).trim();
        if ((rawK.startsWith('"') && rawK.endsWith('"')) || (rawK.startsWith("'") && rawK.endsWith("'")) || (rawK.startsWith("`") && rawK.endsWith("`"))) {
          rawK = rawK.slice(1, -1).trim();
        }
        if (/^(?:style|sx|css)$/i.test(rawK)) {
          spans.push([colParts[0][1] + 1, pe]);
        }
      }
      return;
    }
    let p = 0;
    let b = 0;
    let br = 0;
    let q = null;
    let ls = "";
    let qPos = -1;
    let qd = 0;
    const tArms = [];
    let curT = l;
    const splits = [];
    for (let k = l; k < r; k++) {
      const kc = s[k];
      if (q) {
        if (kc === "\\" && k + 1 < r) { k += quotedEscLen(s, k, r) - 1; continue; }
        if (q === "`" && kc === "$" && k + 1 < r && s[k + 1] === "{") {
          const se = findBalancedDelimEndSimple(s, k + 1, "{", "}", allowJsx);
          if (se !== -1 && se < r) { ls = "}"; k = se; continue; }
        }
        if (kc === q || (q !== "`" && kc === "\n")) { q = null; ls = kc; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(s, k, ls, l, false, allowJsx);
      if (reEnd !== -1 && reEnd <= r) { ls = "/"; k = reEnd - 1; continue; }
      if (allowJsx) {
        const je = skipJsxElementIfAllowed(s, k, r, ls, l);
        if (je !== -1) { ls = ">"; k = je - 1; continue; }
      }
      if (kc === '"' || kc === "'" || kc === "`") q = kc;
      else if (kc === "(") { p++; ls = "("; }
      else if (kc === ")") { p = Math.max(0, p - 1); ls = ")"; }
      else if (kc === "[") { b++; ls = "["; }
      else if (kc === "]") { b = Math.max(0, b - 1); ls = "]"; }
      else if (kc === "{") { br++; ls = "{"; }
      else if (kc === "}") { br = Math.max(0, br - 1); ls = "}"; }
      else if (p === 0 && b === 0 && br === 0) {
        if (kc === "?" && s[k + 1] === "?" && k + 1 < r) { splits.push(k); k++; ls = "?"; }
        else if (kc === "?" && s[k + 1] !== "?" && s[k + 1] !== ".") { if (qPos === -1) qPos = k; qd++; ls = "?"; }
        else if (kc === ":" && qd > 0) {
          qd--;
          if (qd === 0 && qPos !== -1) {
            tArms.push([qPos + 1, k]);
            curT = k + 1;
            qPos = -1;
          }
          ls = ":";
        }
        else if (((kc === "&" && s[k + 1] === "&") || (kc === "|" && s[k + 1] === "|")) && k + 1 < r) { splits.push(k); k++; ls = kc; }
        else if (!/\s/.test(kc)) ls = kc;
      } else if (!/\s/.test(kc)) ls = kc;
    }
    if (tArms.length > 0) {
      tArms.push([curT, r]);
      for (const [ts, te] of tArms) visit(ts, te, depth + 1);
    } else if (splits.length > 0) {
      let cs = l;
      for (const op of splits) { visit(cs, op, depth + 1); cs = op + 2; }
      visit(cs, r, depth + 1);
    }
  };
  for (const [as0, ae0] of splitTop(argsStart, argsEnd, ",")) visit(as0, ae0, 0);
  return spans;
}

export function extractImportantStyleSurfacePreservingLines(surface, isStyle, options = {}) {
  const s = String(surface || "");
  if (isStyle) {
    const fp = String(options?.filePath || "");
    const preStyle = /\.(?:scss|sass|less|styl|stylus)$/i.test(fp)
      ? stripCommentsPreservingLines(s, { ...options, allowJsx: false, isCssOnly: true })
      : s;
    return maskCssQuotedStringsWithStatePreservingLines(preStyle, " ", null, { stripCssComments: true }).masked;
  }
  const sForCtx = options.markupCtx ? s : stripCommentsPreservingLines(s, options);
  const ctx = options.markupCtx || scanMarkupContexts(sForCtx, options);
  const chars = sForCtx.split("").map((c) => (c === "\n" ? "\n" : " "));
  const copySpan = (start, end) => {
    for (let k = start; k < end && k < sForCtx.length; k++) chars[k] = sForCtx[k];
  };
  const copyCssSpanMasked = (start, end, quoteState = null, isJsString = false) => {
    const rawSeg = sForCtx.slice(start, end);
    const normSeg = isJsString ? normalizeJsCssQuoteEscapesPreservingOffsets(rawSeg) : rawSeg;
    const res = maskCssQuotedStringsWithStatePreservingLines(
      normSeg,
      " ",
      quoteState ? quoteState.cssQuote : null,
      {
        stripCssComments: true,
        initialInComment: Boolean(quoteState && quoteState.inCssComment),
        stripLineComments: Boolean(quoteState && quoteState.isTemplate),
        initialInLineComment: Boolean(quoteState && quoteState.inLineComment),
        initialUrlParenDepth: Number(quoteState?.urlParenDepth || 0),
        initialUrlIsData: Boolean(quoteState?.urlIsData),
      }
    );
    if (quoteState) {
      quoteState.cssQuote = res.endQuote;
      quoteState.inCssComment = res.endInComment;
      quoteState.inLineComment = res.endInLineComment;
      quoteState.urlParenDepth = res.endUrlParenDepth;
      quoteState.urlIsData = res.endUrlIsData;
    }
    for (let k = 0; k < res.masked.length && start + k < sForCtx.length; k++) chars[start + k] = res.masked[k];
  };
  const proseMerged = mergeSortedSpans(ctx.proseSpans);
  const jsStrMerged = mergeSortedSpans(ctx.jsStringSpans);
  const attrValMerged = mergeSortedSpans(ctx.openTags.flatMap((t) => t.attrValueSpans || []));
  const inSpans = (idx, spans) => hasSortedSpanAt(spans, idx);
  const inAttrValueSpan = (idx) => hasSortedSpanAt(attrValMerged, idx);
  const inRealTagAttrNamePos = (idx) => {
    const hit = findInnermostOpenTagAt(ctx, idx);
    if (!hit) return false;
    const { cache, k, tag } = hit;
    if (!cache.partialOverlap && k !== -1) {
      let cur = k;
      while (cur !== -1) {
        const t = cache.sorted[cur];
        if (!hasSortedSpanAt(t.attrValueSpans, idx) && !findEnclosingExprSpan(t.exprSpans, idx, true)) return true;
        cur = cache.parent[cur];
      }
      return false;
    }
    for (const t of cache.sorted) {
      if (
        idx > t.start &&
        idx < t.end &&
        !hasSortedSpanAt(t.attrValueSpans, idx) &&
        !findEnclosingExprSpan(t.exprSpans, idx, true)
      ) {
        return true;
      }
    }
    return false;
  };

  const rawStyleSpans = [];
  for (const blk of extractRealStyleBlocks(sForCtx, ctx, options)) {
    if (blk.isJsxStyle) {
      const cleaned = cleanStyleBlockTextPreservingLines(blk.text, true, true);
      for (let k = 0; k < cleaned.length && blk.bodyStart + k < blk.bodyEnd; k++) {
        chars[blk.bodyStart + k] = cleaned[k];
      }
    } else {
      rawStyleSpans.push([blk.openStart, blk.closeEnd]);
      copyCssSpanMasked(blk.bodyStart, blk.bodyEnd);
    }
  }
  const copyDirectiveImportant = (m) => {
    const impMod = m.groups?.imp;
    if (!impMod) return;
    const rel = m[0].indexOf(impMod);
    if (rel === -1) return;
    const abs = m.index + rel;
    const rep = "!important";
    for (let i = 0; i < rep.length; i++) chars[abs + i] = rep[i];
  };
  const lowerSurfaceFp = String(options?.filePath || "").toLowerCase();
  const sfcFlags = resolveMarkupSfcFlags(options);
  const isHtmlOrVueStyleAttr = sfcFlags.isHtmlPath || sfcFlags.isVuePath || (!options?.filePath && sfcFlags.isMarkupSfc);
  const quotedStyleAttrRe = isHtmlOrVueStyleAttr
    ? /(?<![a-zA-Z0-9_-])style(?::(?:--[a-zA-Z0-9_-]+|[a-z][a-z0-9-]*)(?<imp>\|important)?)?\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
    : /(?<![a-zA-Z0-9_-])style(?::(?:--[a-zA-Z0-9_-]+|[a-z][a-z0-9-]*)(?<imp>\|important)?)?\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const m of sForCtx.matchAll(quotedStyleAttrRe)) {
    if (!inRealTagAttrNamePos(m.index)) continue;
    copyDirectiveImportant(m);
    const val = m[2] !== undefined ? m[2] : m[3];
    const qChar = m[2] !== undefined ? '"' : "'";
    const innerStart = m.index + m[0].indexOf(qChar) + 1;
    const innerEnd = innerStart + val.length;
    const isBoundStyle = m.index > 0 && sForCtx[m.index - 1] === ":";
    if (isBoundStyle) {
      copyStringLiteralsPreservingLines(sForCtx, innerStart, innerEnd, copyCssSpanMasked, { statefulCssQuotes: true });
    } else if (!val.includes("{")) {
      copyCssSpanMasked(innerStart, innerEnd);
    } else {
      const inlineState = { cssQuote: null, inCssComment: false };
      let k = innerStart;
      let segStart = innerStart;
      let cssQuote = null;
      while (k < innerEnd) {
        const kc = sForCtx[k];
        if (cssQuote) {
          if (kc === "\\" && k + 1 < innerEnd) { k += quotedEscLen(sForCtx, k, innerEnd); continue; }
          if (kc === cssQuote || kc === "\n") cssQuote = null;
          k++;
          continue;
        }
        if (kc === "/" && k + 1 < innerEnd && sForCtx[k + 1] === "*") {
          const ce = sForCtx.indexOf("*/", k + 2);
          k = ce === -1 || ce + 2 > innerEnd ? innerEnd : ce + 2;
          continue;
        }
        if (kc === "\\" && k + 1 < innerEnd) { k += 2; continue; }
        if (kc === '"' || kc === "'") {
          cssQuote = kc;
          k++;
          continue;
        }
        if (kc === "{") {
          const braceEnd = findBalancedDelimEndSimple(sForCtx, k, "{", "}");
          if (braceEnd !== -1 && braceEnd < innerEnd) {
            copyCssSpanMasked(segStart, k, inlineState);
            copyStringLiteralsPreservingLines(sForCtx, k + 1, braceEnd, copyCssSpanMasked, { statefulCssQuotes: true });
            k = braceEnd + 1;
            segStart = k;
            continue;
          }
        }
        k++;
      }
      copyCssSpanMasked(segStart, innerEnd, inlineState);
    }
  }
  for (const m of sForCtx.matchAll(/(?<![a-zA-Z0-9_:-])css\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    if (!inRealTagAttrNamePos(m.index)) continue;
    const val = m[1] !== undefined ? m[1] : m[2];
    const qChar = m[1] !== undefined ? '"' : "'";
    const innerStart = m.index + m[0].indexOf(qChar) + 1;
    const innerEnd = innerStart + val.length;
    copyCssSpanMasked(innerStart, innerEnd);
  }
  const allowJsxInSurface = sfcFlags.allowJsx;
  const tplCopyOpts = { statefulCssQuotes: true, allowJsx: allowJsxInSurface };
  for (const m of sForCtx.matchAll(/(?<![a-zA-Z0-9_-])(?:style(?::(?:--[a-zA-Z0-9_-]+|[a-z][a-z0-9-]*)(?<imp>\|important)?)?|sx|css)\s*=\s*\{/gi)) {
    const propHead = m[0].slice(0, m[0].search(/[\s=:]/));
    if (/^(?:style|sx|css)$/i.test(propHead) && propHead !== propHead.toLowerCase()) continue;
    if (!inRealTagAttrNamePos(m.index)) continue;
    copyDirectiveImportant(m);
    const openOuter = sForCtx.indexOf("{", m.index);
    const closeOuter = findBalancedDelimEndSimple(sForCtx, openOuter, "{", "}", allowJsxInSurface);
    if (closeOuter !== -1) {
      copyStringLiteralsPreservingLines(sForCtx, openOuter + 1, closeOuter, copyCssSpanMasked, tplCopyOpts);
    }
  }
  for (const m of sForCtx.matchAll(/(?<![a-zA-Z0-9_-])style:(?:--[a-zA-Z0-9_-]+|[a-z][a-z0-9-]*)(?<imp>\|important)(?=\s*(?:[\s/>]|$))/gi)) {
    if (!inRealTagAttrNamePos(m.index)) continue;
    copyDirectiveImportant(m);
  }
  const rawStyleMerged = mergeSortedSpans(rawStyleSpans);
  const skipTsGenericArgs = (startCur) => {
    return skipTsGenericArgsInSrc(sForCtx, startCur);
  };
  for (const m of sForCtx.matchAll(/(?<![a-zA-Z0-9_$.])(?:styled\b|\bcss\b|\bcreateGlobalStyle\b|\bkeyframes\b)\s*/g)) {
    if (
      inSpans(m.index, proseMerged) ||
      inSpans(m.index, jsStrMerged) ||
      inSpans(m.index, rawStyleMerged) ||
      inAttrValueSpan(m.index)
    ) {
      continue;
    }
    const isBareHelper = !/^styled(?:\s|$)/.test(m[0]);
    if (isBareHelper && /\bfunction\s*\*?\s*$/.test(sForCtx.slice(Math.max(0, m.index - 24), m.index))) continue;
    let cur = m.index + m[0].length;
    if (/^styled(?:\s|$)/.test(m[0])) {
      const gPre = skipTsGenericArgs(cur);
      if (!gPre.ok) continue;
      cur = gPre.cur;
      if (sForCtx[cur] === ".") {
        const memM = /^\.\s*[a-zA-Z0-9_$]+\b\s*/.exec(sForCtx.slice(cur, cur + 128));
        if (!memM) continue;
        cur += memM[0].length;
      } else if (sForCtx[cur] === "[") {
        const brkM = /^\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\]\s*/.exec(sForCtx.slice(cur, cur + 128));
        if (!brkM) continue;
        cur += brkM[0].length;
      } else if (sForCtx[cur] === "(") {
        const endStyledArg = findBalancedDelimEndSimple(sForCtx, cur, "(", ")", allowJsxInSurface);
        if (endStyledArg === -1) continue;
        cur = endStyledArg + 1;
        while (cur < sForCtx.length && /\s/.test(sForCtx[cur])) cur++;
      } else {
        continue;
      }
    }
    while (cur < sForCtx.length) {
      const gInter = skipTsGenericArgs(cur);
      if (!gInter.ok) { cur = -1; break; }
      cur = gInter.cur;
      const chainM = /^\s*\.(?:attrs|withConfig)\b\s*/.exec(sForCtx.slice(cur, cur + 64));
      if (!chainM) break;
      const isAttrsChain = /^\s*\.attrs\b/.test(chainM[0]);
      cur += chainM[0].length;
      const gRes = skipTsGenericArgs(cur);
      if (!gRes.ok) {
        cur = -1;
        break;
      }
      cur = gRes.cur;
      if (sForCtx[cur] === "(") {
        const endChainParen = findBalancedDelimEndSimple(sForCtx, cur, "(", ")", allowJsxInSurface);
        if (endChainParen === -1) {
          cur = -1;
          break;
        }
        if (isAttrsChain) {
          for (const [vs, ve] of extractStyledAttrsStyleValueSpans(sForCtx, cur + 1, endChainParen, allowJsxInSurface)) {
            copyStringLiteralsPreservingLines(sForCtx, vs, ve, copyCssSpanMasked, tplCopyOpts);
          }
        }
        cur = endChainParen + 1;
        while (cur < sForCtx.length && /\s/.test(sForCtx[cur])) cur++;
      }
    }
    if (cur === -1) continue;
    const gRes = skipTsGenericArgs(cur);
    if (!gRes.ok) continue;
    cur = gRes.cur;
    if (sForCtx[cur] === "(") {
      const endObjCall = findBalancedDelimEndSimple(sForCtx, cur, "(", ")", allowJsxInSurface);
      if (endObjCall !== -1 && !(isBareHelper && isNonCallHelperDecl(sForCtx, m.index, cur, endObjCall))) {
        copyStringLiteralsPreservingLines(sForCtx, cur + 1, endObjCall, copyCssSpanMasked, tplCopyOpts);
      }
      continue;
    }
    if (sForCtx[cur] !== "`") continue;
    const tplOpen = cur;
    let tplEnd = tplOpen + 1;
    while (tplEnd < sForCtx.length) {
      const tc = sForCtx[tplEnd];
      if (tc === "\\") {
        tplEnd += 2;
        continue;
      }
      if (tc === "$" && sForCtx[tplEnd + 1] === "{") {
        const endE = findBalancedDelimEndSimple(sForCtx, tplEnd + 1, "{", "}", allowJsxInSurface);
        if (endE === -1) break;
        tplEnd = endE + 1;
        continue;
      }
      if (tc === "`") break;
      tplEnd++;
    }
    if (tplEnd <= tplOpen + 1) continue;
    const tplChars = sForCtx.slice(tplOpen + 1, tplEnd).split("");
    {
      let ti = 0;
      let segS = 0;
      while (ti < tplChars.length) {
        if (tplChars[ti] === "\\") {
          ti += 2;
          continue;
        }
        if (tplChars[ti] === "$" && tplChars[ti + 1] === "{") {
          if (ti > segS) {
            const dec = normalizeJsCssQuoteEscapesPreservingOffsets(tplChars.slice(segS, ti).join(""), { templateMode: true });
            for (let dk = 0; dk < dec.length && segS + dk < ti; dk++) tplChars[segS + dk] = dec[dk];
          }
          const absInterp = tplOpen + 1 + ti;
          const endE = findBalancedDelimEndSimple(sForCtx, absInterp + 1, "{", "}", allowJsxInSurface);
          if (endE === -1) {
            segS = tplChars.length;
            break;
          }
          ti = endE + 1 - (tplOpen + 1);
          segS = ti;
          continue;
        }
        ti++;
      }
      if (segS < tplChars.length) {
        const dec = normalizeJsCssQuoteEscapesPreservingOffsets(tplChars.slice(segS).join(""), { templateMode: true });
        for (let dk = 0; dk < dec.length && segS + dk < tplChars.length; dk++) tplChars[segS + dk] = dec[dk];
      }
    }
    const tplWork = tplChars.join("");
    let ri = 0;
    let cssQuote = null;
    let urlEnd = -1;
    while (ri < tplWork.length) {
      const ch = tplWork[ri];
      const absI = tplOpen + 1 + ri;
      if (ch === "\\") {
        if (cssQuote) {
          const esc = advanceTemplateEscapeInsideQuote(tplWork, ri, tplWork.length, cssQuote);
          ri = esc.nextIdx;
        } else {
          const nextRi = advanceTemplateEscapeOutsideQuote(tplWork, ri, tplWork.length);
          for (let ek = ri; ek < nextRi && ek < tplWork.length; ek++) {
            const absEk = tplOpen + 1 + ek;
            if (chars[absEk] !== "\n") chars[absEk] = tplWork[ek];
          }
          ri = nextRi;
        }
        continue;
      }
      if (ch === "$" && tplWork[ri + 1] === "{") {
        const endExpr = findBalancedDelimEndSimple(sForCtx, absI + 1, "{", "}", allowJsxInSurface);
        if (endExpr === -1) break;
        if (!cssQuote) {
          copyStringLiteralsPreservingLines(sForCtx, absI + 2, endExpr, copyCssSpanMasked, tplCopyOpts);
        }
        ri = endExpr + 1 - (tplOpen + 1);
        continue;
      }
      if (cssQuote) {
        if (ch === cssQuote || ch === "\n") cssQuote = null;
      } else {
        if (absI >= urlEnd) {
          const uEnd = skipTemplateCssUnquotedUrl(sForCtx, absI, tplOpen + 1, sForCtx.length, allowJsxInSurface);
          if (uEnd !== -1) {
            if (!sForCtx.slice(absI, uEnd).includes("${")) {
              const uRelEnd = Math.min(tplWork.length, uEnd - (tplOpen + 1));
              for (let uk = ri; uk < uRelEnd; uk++) {
                const absUk = tplOpen + 1 + uk;
                if (chars[absUk] !== "\n") chars[absUk] = tplWork[uk];
              }
              ri = uRelEnd;
              continue;
            }
            urlEnd = uEnd;
          }
        }
        if (absI >= urlEnd && ch === "/" && tplWork[ri + 1] === "*") {
          const endC = findTemplateBlockCommentEnd(tplWork, ri, tplWork.length, true, allowJsxInSurface);
          ri = endC === -1 ? tplWork.length : endC;
          continue;
        }
        if (absI >= urlEnd && isTemplateCssLineCommentStart(tplWork, ri, 0, tplWork.length)) {
          ri = findTemplateLineCommentEnd(tplWork, ri, tplWork.length, true, allowJsxInSurface);
          continue;
        }
        if (ch === '"' || ch === "'") {
          cssQuote = ch;
        } else if (chars[absI] !== "\n") {
          chars[absI] = ch;
        }
      }
      ri++;
    }
  }
  return chars.join("");
}

function advanceTemplateEscapeOutsideQuote(s, idx, end) {
  let cur = idx;
  let cookedBs = 0;
  while (cur < end && s[cur] === "\\") {
    let bs = 0;
    while (cur + bs < end && s[cur + bs] === "\\") bs++;
    cookedBs += Math.floor(bs / 2);
    cur += bs;
    if (bs % 2 === 1) {
      if (cur >= end) return cur;
      const ch = s[cur];
      if (ch === "\r" || ch === "\n") {
        cur += ch === "\r" && cur + 1 < end && s[cur + 1] === "\n" ? 2 : 1;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "/") {
        return cookedBs % 2 === 1 ? cur + 1 : cur;
      }
      return cur + 1;
    }
    break;
  }
  if (cur >= end) return cur;
  const after = s[cur];
  if (cookedBs % 2 === 1 && (after === "'" || after === '"' || after === "/")) {
    return cur + 1;
  }
  return cur;
}

function findTemplateBlockCommentEnd(s, startIdx, endLimit = s.length, stopAtBacktick = false, allowJsx = true) {
  let ci = startIdx + 2;
  while (ci < endLimit) {
    if (s[ci] === "\\") {
      let bs = 0;
      while (ci + bs < endLimit && s[ci + bs] === "\\") bs++;
      const afterBs = ci + bs < endLimit ? s[ci + bs] : "";
      if (bs % 2 === 1 && (afterBs === "`" || (afterBs === "$" && s[ci + bs + 1] === "{"))) {
        ci += bs + 1;
      } else {
        ci += bs;
      }
      continue;
    }
    if (s[ci] === "$" && s[ci + 1] === "{") {
      const endE = findBalancedDelimEndSimple(s, ci + 1, "{", "}", allowJsx);
      if (endE === -1 || endE >= endLimit) return -1;
      ci = endE + 1;
      continue;
    }
    if (stopAtBacktick && s[ci] === "`") return ci;
    if (s[ci] === "*") {
      if (s[ci + 1] === "/") return ci + 2;
      if (s[ci + 1] === "\\" && ci + 2 < endLimit && s[ci + 2] === "/") return ci + 3;
    }
    ci++;
  }
  return -1;
}

function skipTemplateCssUnquotedUrl(s, i, startBound = 0, endLimit = s.length, allowJsx = true) {
  if ((s[i] !== "u" && s[i] !== "U") || (i > startBound && /[A-Za-z0-9_$-]/.test(s[i - 1]))) return -1;
  if (!/^url\(/i.test(s.slice(i, Math.min(endLimit, i + 4)))) return -1;
  let uk = i + 4;
  while (uk < endLimit && /[ \t\r\n]/.test(s[uk])) uk++;
  if (uk >= endLimit || s[uk] === '"' || s[uk] === "'" || (s[uk] === "/" && s[uk + 1] === "*")) return -1;
  let uDepth = 1;
  let uq = null;
  const isDataUrl = /^data:/i.test(s.slice(uk, Math.min(endLimit, uk + 5)));
  while (uk < endLimit && uDepth > 0) {
    const uc = s[uk];
    if (uq) {
      if (uc === "\\") {
        const esc = advanceTemplateEscapeInsideQuote(s, uk, endLimit, uq);
        uk = esc.nextIdx;
        continue;
      }
      if (uc === "$" && s[uk + 1] === "{") {
        const endE = findBalancedDelimEndSimple(s, uk + 1, "{", "}", allowJsx);
        if (endE === -1 || endE >= endLimit) return -1;
        uk = endE + 1;
        continue;
      }
      if (uc === "\n") return -1;
      if (uc === uq) uq = null;
      uk++;
      continue;
    }
    if (uc === "\\") {
      uk = advanceTemplateEscapeOutsideQuote(s, uk, endLimit);
      continue;
    }
    if (uc === "$" && s[uk + 1] === "{") {
      const endE = findBalancedDelimEndSimple(s, uk + 1, "{", "}", allowJsx);
      if (endE === -1 || endE >= endLimit) return -1;
      uk = endE + 1;
      continue;
    }
    if (uc === "#" && s[uk + 1] === "{") {
      const endE = findBalancedDelimEndSimple(s, uk + 1, "{", "}", false);
      if (endE === -1 || endE >= endLimit) return -1;
      uk = endE + 1;
      continue;
    }
    if (uc === '"' || uc === "'") {
      uq = uc;
      uk++;
      continue;
    }
    if (uc === "`" || uc === "{" || uc === "}" || uc === "\n" || (uc === ";" && !isDataUrl) || (uc === "/" && s[uk + 1] === "*")) {
      return -1;
    }
    if (uc === "(") uDepth++;
    else if (uc === ")") uDepth--;
    uk++;
  }
  return uDepth === 0 ? uk : -1;
}

function isTemplateCssLineCommentStart(s, idx, startBound = 0, endLimit = s.length) {
  if (idx + 1 >= endLimit || s[idx] !== "/" || s[idx + 1] !== "/") return false;
  const prev = idx > startBound ? s[idx - 1] : "";
  if (prev === ":") {
    const beforeColon = s.slice(Math.max(startBound, idx - 32), idx);
    if (
      /(?:^|[^a-zA-Z0-9_$-])(?:https?|ftp|sftp|ftps|file|ws|wss|mailto|data|blob|chrome(?:-extension)?|moz-extension|edge|safari|about|app|vscode|capacitor|tauri|ionic|s3|gs|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|ssh|git|npm|yarn|pnpm|docker|oci|ircs?|ldaps?):$/i.test(
        beforeColon
      ) &&
      idx + 2 < endLimit &&
      /[A-Za-z0-9/[._~$-]/.test(s[idx + 2])
    ) {
      return false;
    }
  }
  if (/(?:^|[^A-Za-z0-9_$-])url\(\s*$/i.test(s.slice(Math.max(startBound, idx - 32), idx))) {
    return false;
  }
  return true;
}

function findTemplateLineCommentEnd(s, startIdx, endLimit = s.length, stopAtBacktick = false, allowJsx = true) {
  let ci = startIdx + 2;
  while (ci < endLimit) {
    const c = s[ci];
    if (c === "\n") return ci;
    if (stopAtBacktick && c === "`") return ci;
    if (c === "\\") {
      let bs = 0;
      while (ci + bs < endLimit && s[ci + bs] === "\\") bs++;
      const afterBs = ci + bs < endLimit ? s[ci + bs] : "";
      if (bs % 2 === 1 && (afterBs === "`" || (afterBs === "$" && s[ci + bs + 1] === "{"))) {
        ci += bs + 1;
      } else {
        ci += bs;
      }
      continue;
    }
    if (c === "$" && s[ci + 1] === "{") {
      const endE = findBalancedDelimEndSimple(s, ci + 1, "{", "}", allowJsx);
      if (endE === -1 || endE >= endLimit) return endLimit;
      ci = endE + 1;
      continue;
    }
    ci++;
  }
  return endLimit;
}

export function stripCssCommentsInTemplatePreservingLines(tplText, allowJsx = true) {
  const s = String(tplText || "");
  const chars = s.split("");
  let cssQ = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (cssQ) {
      if (ch === "\\") {
        const esc = advanceTemplateEscapeInsideQuote(s, i, s.length, cssQ);
        i = esc.nextIdx - 1;
        continue;
      }
      if (ch === "$" && s[i + 1] === "{") {
        const endE = findBalancedDelimEndSimple(s, i + 1, "{", "}", allowJsx);
        if (endE !== -1) {
          i = endE;
          continue;
        }
      }
      if (ch === cssQ || ch === "\n") cssQ = null;
      continue;
    }
    if (ch === "\\") {
      i = advanceTemplateEscapeOutsideQuote(s, i, s.length) - 1;
      continue;
    }
    if (ch === "$" && s[i + 1] === "{") {
      const endE = findBalancedDelimEndSimple(s, i + 1, "{", "}", allowJsx);
      if (endE !== -1) {
        i = endE;
        continue;
      }
    }
    {
      const uEnd = skipTemplateCssUnquotedUrl(s, i, 0, s.length, allowJsx);
      if (uEnd !== -1) {
        i = uEnd - 1;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      cssQ = ch;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const endC = findTemplateBlockCommentEnd(s, i, s.length, false, allowJsx);
      const stopC = endC === -1 ? s.length : endC;
      maskRangePreservingLines(chars, i, stopC);
      i = stopC - 1;
      continue;
    }
    if (isTemplateCssLineCommentStart(s, i, 0, s.length)) {
      const stopL = findTemplateLineCommentEnd(s, i, s.length, false, allowJsx);
      maskRangePreservingLines(chars, i, stopL);
      i = stopL - 1;
    }
  }
  return chars.join("");
}

export function maskCssQuotedStringsInTemplatePreservingLines(tplText, fillChar = " ", allowJsx = true) {
  const s = String(tplText || "");
  const chars = s.split("");
  const fill = String(fillChar || " ")[0] || " ";
  let cssQ = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (cssQ) {
      if (ch === "\\") {
        const esc = advanceTemplateEscapeInsideQuote(s, i, s.length, cssQ);
        for (let k = i; k < esc.nextIdx; k++) {
          if (chars[k] !== "\n") chars[k] = fill;
        }
        i = esc.nextIdx - 1;
        continue;
      }
      if (ch === "$" && s[i + 1] === "{") {
        const endE = findBalancedDelimEndSimple(s, i + 1, "{", "}", allowJsx);
        if (endE !== -1) {
          i = endE;
          continue;
        }
      }
      if (ch === cssQ || ch === "\n") {
        if (chars[i] !== "\n") chars[i] = fill;
        cssQ = null;
        continue;
      }
      if (chars[i] !== "\n") chars[i] = fill;
      continue;
    }
    if (ch === "\\") {
      i = advanceTemplateEscapeOutsideQuote(s, i, s.length) - 1;
      continue;
    }
    if (ch === "$" && s[i + 1] === "{") {
      const endE = findBalancedDelimEndSimple(s, i + 1, "{", "}", allowJsx);
      if (endE !== -1) {
        i = endE;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      cssQ = ch;
      chars[i] = fill;
    }
  }
  return chars.join("");
}

export function findCssInJsTemplateRanges(src, markupCtx = null, scanOptions = {}) {
  const rawS = String(src || "");
  const s = markupCtx ? rawS : stripCommentsPreservingLines(rawS, scanOptions || {});
  const ctx = markupCtx || scanMarkupContexts(s, scanOptions);
  const allowJsx = resolveMarkupSfcFlags(scanOptions).allowJsx;
  const rawStyleSpans = findRawNonJsxStyleSpans(s, ctx, scanOptions);
  const nonCodeSpans = mergeSortedSpans([
    ...(ctx.proseSpans || []),
    ...(ctx.jsStringSpans || []),
    ...rawStyleSpans,
    ...(ctx.openTags || []).flatMap((t) => t.attrValueSpans || []),
  ]);
  const skipTsGen = (startCur) => skipTsGenericArgsInSrc(s, startCur);
  const ranges = [];
  const seenStarts = new Set();
  const pushTpl = (cs, ce) => {
    if (ce > cs && !seenStarts.has(cs)) {
      seenStarts.add(cs);
      ranges.push({ contentStart: cs, contentEnd: ce });
    }
  };
  const collectCallTpls = (cStart, cEnd) => {
    let k = cStart;
    let lastSig = "";
    const parenStack = [];
    const hasTrailingComp = (posAfter) => /^[ \t\r\n]*(?:===?|!==?)/.test(s.slice(posAfter, Math.min(cEnd, posAfter + 16)));
    const hasLeadingComp = (posBefore) => /(?:===?|!==?)\s*$/.test(s.slice(Math.max(cStart, posBefore - 12), posBefore));
    while (k < cEnd) {
      const ch = s[k];
      if (ch === "/" && s[k + 1] === "*") {
        const ce = s.indexOf("*/", k + 2);
        k = ce === -1 || ce + 2 > cEnd ? cEnd : ce + 2;
        continue;
      }
      if (ch === "/" && s[k + 1] === "/") {
        const nl = s.indexOf("\n", k + 2);
        k = nl === -1 || nl + 1 > cEnd ? cEnd : nl + 1;
        continue;
      }
      const reEnd = skipJsRegexInExpr(s, k, lastSig, cStart, false, allowJsx);
      if (reEnd !== -1 && reEnd <= cEnd) {
        k = reEnd;
        lastSig = "/";
        continue;
      }
      if (allowJsx) {
        const je = skipJsxElementIfAllowed(s, k, cEnd, lastSig, cStart);
        if (je !== -1) {
          k = je;
          lastSig = ">";
          continue;
        }
      }
      if (ch === '"' || ch === "'") {
        let ek = k + 1;
        while (ek < cEnd) {
          if (s[ek] === "\\" && ek + 1 < cEnd) { ek += quotedEscLen(s, ek, cEnd); continue; }
          if (s[ek] === ch || s[ek] === "\n") { if (s[ek] === ch) ek++; break; }
          ek++;
        }
        k = ek;
        lastSig = ch;
        continue;
      }
      if (ch === "`") {
        let ti = k + 1;
        let tEnd = -1;
        const exprSpans = [];
        while (ti < cEnd) {
          const tc = s[ti];
          if (tc === "\\" && ti + 1 < cEnd) { ti += quotedEscLen(s, ti, cEnd); continue; }
          if (tc === "$" && ti + 1 < cEnd && s[ti + 1] === "{") {
            const eEnd = findBalancedDelimEndSimple(s, ti + 1, "{", "}", allowJsx);
            if (eEnd === -1 || eEnd >= cEnd) break;
            exprSpans.push([ti + 2, eEnd]);
            ti = eEnd + 1;
            continue;
          }
          if (tc === "`") { tEnd = ti; break; }
          ti++;
        }
        if (tEnd !== -1) {
          if (!hasLeadingComp(k) && !hasTrailingComp(tEnd + 1)) {
            pushTpl(k + 1, tEnd);
          }
          for (const [es, ee] of exprSpans) collectCallTpls(es, ee);
          k = tEnd + 1;
          lastSig = "`";
          continue;
        }
      } else if (ch === "{") {
        const endB = findBalancedDelimEndSimple(s, k, "{", "}", allowJsx);
        if (endB !== -1 && endB < cEnd) {
          const isBlock =
            lastSig === "=>" ||
            lastSig === ")" ||
            lastSig === "control)" ||
            /(?:^|[^\w$])(?:else|try|finally|do)\s*$/.test(s.slice(Math.max(cStart, k - 16), k));
          if (isBlock) collectCallTpls(k + 1, endB);
          k = endB + 1;
          lastSig = "}";
          continue;
        }
      } else if (ch === "(") {
        parenStack.push(isCtrlParenAt(s, k, cStart, true));
        lastSig = "(";
      } else if (ch === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      } else if (ch === "=" && s[k + 1] === ">") {
        lastSig = "=>";
        k += 2;
        continue;
      } else if (!/\s/.test(ch)) {
        lastSig = ch;
      }
      k++;
    }
  };
  for (const m of s.matchAll(/(?<![a-zA-Z0-9_$.])(?:styled\b|\bcss\b|\bcreateGlobalStyle\b|\bkeyframes\b)\s*/g)) {
    if (hasSortedSpanAt(nonCodeSpans, m.index)) {
      continue;
    }
    const isBareHelper = !/^styled(?:\s|$)/.test(m[0]);
    if (isBareHelper && /\bfunction\s*\*?\s*$/.test(s.slice(Math.max(0, m.index - 24), m.index))) continue;
    let cur = m.index + m[0].length;
    if (/^styled(?:\s|$)/.test(m[0])) {
      const gPre = skipTsGen(cur);
      if (!gPre.ok) continue;
      cur = gPre.cur;
      if (s[cur] === ".") {
        const memM = /^\.\s*[a-zA-Z0-9_$]+\b\s*/.exec(s.slice(cur, cur + 128));
        if (!memM) continue;
        cur += memM[0].length;
      } else if (s[cur] === "[") {
        const brkM = /^\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\]\s*/.exec(s.slice(cur, cur + 128));
        if (!brkM) continue;
        cur += brkM[0].length;
      } else if (s[cur] === "(") {
        const endP = findBalancedDelimEndSimple(s, cur, "(", ")", allowJsx);
        if (endP === -1) continue;
        cur = endP + 1;
        while (cur < s.length && /\s/.test(s[cur])) cur++;
      } else {
        continue;
      }
    }
    while (cur < s.length) {
      const gInter = skipTsGen(cur);
      if (!gInter.ok) { cur = -1; break; }
      cur = gInter.cur;
      const chainM = /^\s*\.(?:attrs|withConfig)\b\s*/.exec(s.slice(cur, cur + 64));
      if (!chainM) break;
      cur += chainM[0].length;
      const gC = skipTsGen(cur);
      if (!gC.ok) { cur = -1; break; }
      cur = gC.cur;
      if (s[cur] === "(") {
        const endC = findBalancedDelimEndSimple(s, cur, "(", ")", allowJsx);
        if (endC === -1) { cur = -1; break; }
        cur = endC + 1;
        while (cur < s.length && /\s/.test(s[cur])) cur++;
      }
    }
    if (cur === -1) continue;
    const gT = skipTsGen(cur);
    if (!gT.ok) continue;
    cur = gT.cur;
    if (s[cur] === "(") {
      const endCall = findBalancedDelimEndSimple(s, cur, "(", ")", allowJsx);
      if (endCall !== -1 && !(isBareHelper && isNonCallHelperDecl(s, m.index, cur, endCall))) {
        collectCallTpls(cur + 1, endCall);
      }
      continue;
    }
    if (s[cur] !== "`") continue;
    let tEnd = -1;
    let ti = cur + 1;
    while (ti < s.length) {
      const ch = s[ti];
      if (ch === "\\" && ti + 1 < s.length) { ti += 2; continue; }
      if (ch === "$" && s[ti + 1] === "{") {
        const endE = findBalancedDelimEndSimple(s, ti + 1, "{", "}", allowJsx);
        if (endE === -1) break;
        ti = endE + 1;
        continue;
      }
      if (ch === "`") { tEnd = ti; break; }
      ti++;
    }
    if (tEnd !== -1) pushTpl(cur + 1, tEnd);
  }
  return ranges;
}

const canonPathSimple = sharedCanonPathSimple;

export function resolvePathFollowingSymlinks(startBase, rawSpec, label = String(rawSpec || ""), maxHops = 40) {
  const spec = String(rawSpec || "");
  let root;
  let curSegs;
  let queue;
  let hops = 0;

  const pathSepRe = process.platform === "win32" ? /[\\/]+/ : /\/+/;
  const baseInput = startBase ? String(startBase) : process.cwd();
  if (isAbsolute(spec)) {
    root = parse(spec).root;
    curSegs = [];
    queue = spec.slice(root.length).split(pathSepRe).filter(Boolean);
  } else if (isAbsolute(baseInput)) {
    root = parse(baseInput).root;
    curSegs = [];
    queue = [
      ...baseInput.slice(root.length).split(pathSepRe).filter(Boolean),
      ...spec.split(pathSepRe).filter(Boolean),
    ];
  } else {
    const cwd = process.cwd();
    root = parse(cwd).root;
    curSegs = [];
    queue = [
      ...cwd.slice(root.length).split(pathSepRe).filter(Boolean),
      ...baseInput.split(pathSepRe).filter(Boolean),
      ...spec.split(pathSepRe).filter(Boolean),
    ];
  }

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (curSegs.length > 0) curSegs.pop();
      continue;
    }
    const probe = curSegs.length > 0 ? join(root, ...curSegs, seg) : join(root, seg);
    let lst = null;
    try {
      lst = lstatSync(probe);
    } catch {
      lst = null;
    }
    if (lst && lst.isSymbolicLink()) {
      hops++;
      if (hops > maxHops) {
        throw new Error(`Too many symbolic link hops while resolving path '${label}': ${rawSpec}`);
      }
      const linkTarget = readlinkSync(probe);
      if (isAbsolute(linkTarget)) {
        root = parse(linkTarget).root;
        curSegs = [];
        queue = [...linkTarget.slice(root.length).split(pathSepRe).filter(Boolean), ...queue];
      } else {
        queue = [...linkTarget.split(pathSepRe).filter(Boolean), ...queue];
      }
      continue;
    }
    if (lst) {
      const cp = canonPathSimple(probe);
      root = parse(cp).root;
      curSegs = cp.slice(root.length).split(pathSepRe).filter(Boolean);
    } else {
      curSegs.push(seg);
    }
  }
  return curSegs.length > 0 ? join(root, ...curSegs) : root;
}

export function assertPathWithinRoot(rootDir, targetPath, label = String(targetPath || ""), opts = {}) {
  const allowEqual = opts.allowEqual !== undefined ? Boolean(opts.allowEqual) : false;
  const canonRootRaw = resolvePathFollowingSymlinks(null, rootDir, "root");
  const canonFullRaw = resolvePathFollowingSymlinks(null, targetPath, label);
  const ci = process.platform === "darwin" || process.platform === "win32";
  const canonRoot = ci ? canonRootRaw.toLowerCase() : canonRootRaw;
  const canonFull = ci ? canonFullRaw.toLowerCase() : canonFullRaw;
  const rel = relative(canonRoot, canonFull);
  if ((!allowEqual && !rel) || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Destination path '${label}' escapes repository root: ${targetPath}`);
  }
  return canonFullRaw;
}

/**
 * A5 exit contract for everything a script does not handle itself: a closed pipe is not an error; a file-system
 * error on an input or output path is a usage/input error (2); anything else is an internal error (3), never 1,
 * so a pipeline can tell "the code has violations" from "the tool broke". Self-tests keep Node's default.
 */
/** Exit code for a caught fatal error: programming errors are "tool broke" (3); everything else is bad input or usage (2). */
export function errorExitCode(err) {
  if (typeof err?.code === "string" && (err.code.startsWith("ERR_PARSE_ARGS_") || err.code === "ERR_INVALID_ARG_VALUE")) return 2;
  return err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError ? 3 : 2;
}

/** Linear O(|P|*|S|) `*`-wildcard string match without regex backtracking; non-`*` characters match literally. */
export function matchStarWildcard(pattern, text) {
  const p = String(pattern ?? "");
  const s = String(text ?? "");
  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < s.length) {
    if (pi < p.length && p[pi] === s[si]) {
      pi++;
      si++;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi++;
      matchIdx = si;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      si = ++matchIdx;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}

/** A5: what a failed `--json` run prints on stdout (the human text stays on stderr). */
export function cliErrorEnvelope(message, exitCode) {
  return {
    schema: "dsaf-error/1",
    error: { code: exitCode === 3 ? "internal_error" : "usage_or_input_error", message: String(message || "").replace(/^error:\s*/i, "").trim() || "unknown error", exitCode },
  };
}

function installCliErrorContract() {
  // Under --json a run that ends with 2 or 3 before printing its result still answers on stdout, with the envelope.
  // Every script reports errors as text on stderr and then exits, so the envelope is built at exit from that text.
  let fatalMsg = "";
  const argv = process.argv.slice(2).map((a) => a.toLowerCase());
  if (argv.includes("--json") || argv.includes("--format=json") || argv.some((a, i) => a === "--format" && argv[i + 1] === "json")) {
    let wroteStdout = false;
    let errLine = "";
    const outWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, ...rest) => {
      if (chunk && chunk.length) wroteStdout = true;
      return outWrite(chunk, ...rest);
    };
    const errWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, ...rest) => {
      const lines = String(chunk).split("\n").map((l) => l.trim()).filter(Boolean);
      errLine = lines.find((l) => /^error\b/i.test(l)) || (/^error\b/i.test(errLine) ? errLine : lines[lines.length - 1] || errLine);
      return errWrite(chunk, ...rest);
    };
    process.on("exit", (code) => {
      if ((code !== 2 && code !== 3) || wroteStdout) return;
      try {
        writeSync(1, JSON.stringify(cliErrorEnvelope(fatalMsg || errLine, code), null, 2) + "\n");
      } catch {}
    });
  }
  const onFatal = (err) => {
    const code = err && err.code;
    if (code === "EPIPE") process.exit(0);
    const ioCodes = ["EACCES", "EPERM", "ENOENT", "ENOTDIR", "EISDIR", "EROFS", "ENOSPC", "EEXIST", "EMFILE"];
    const io = ioCodes.includes(code);
    const rawMsg = err instanceof Error ? err.message : String(err);
    const msg = escCtl(rawMsg);
    fatalMsg = io ? msg : `internal error: ${msg}`;
    try {
      process.stderr.write(`ERROR: ${io ? "" : "internal error: "}${msg}\n`);
      if (!io && err instanceof Error && process.env.DSAF_DEBUG) process.stderr.write(`${escCtl(err.stack)}\n`);
      else if (!io) process.stderr.write("(set DSAF_DEBUG=1 for the stack trace)\n");
    } catch {}
    process.exit(io ? 2 : 3);
  };
  process.on("uncaughtException", onFatal);
  process.on("unhandledRejection", onFatal);
  process.stdout.on("error", (err) => (err && err.code === "EPIPE" ? process.exit(0) : onFatal(err)));
}
// Only when a dsaf script is the program being run (not when this module is imported as a library).
if (process.argv[1] && !process.argv.includes("--self-test") && canonPathSimple(dirname(process.argv[1])) === canonPathSimple(dirname(fileURLToPath(import.meta.url)))) {
  installCliErrorContract();
  try {
    assertEnvPolicy();
  } catch (err) {
    process.stderr.write(`ERROR: ${err.message}\n`);
    process.exit(2);
  }
}

export function isDirectCliEntry(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const direct = canonPathSimple(argv1) === canonPathSimple(fileURLToPath(metaUrl));
  // Every CLI enters through here. Piped stdout/stderr are asynchronous on macOS, so process.exit() right after a
  // large write cut the output at 8 KiB (seen in CI, Node 20). Blocking pipes make every write complete first.
  if (direct) for (const s of [process.stdout, process.stderr]) s?._handle?.setBlocking?.(true);
  return direct;
}

export function exitAfterStdoutFlush(code = 0) {
  const exitCode = Number.isInteger(code) ? code : code ? 1 : 0;
  process.exitCode = exitCode;
  if (!process.stdout || process.stdout.destroyed || !process.stdout.writable) {
    process.exit(exitCode);
    return;
  }
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    process.exit(exitCode);
  };
  process.stdout.once("error", finish);
  process.stdout.write("", finish);
}

function assertWritableOutputTarget(targetPath, kind, label = "--out", opts = {}) {
  const raw = String(targetPath ?? "");
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Parameter '${label}' must be a non-empty path.`);
  }
  if (String(label || "").startsWith("--") && (trimmed.startsWith("--") || trimmed === "-h")) {
    throw new Error(`Invalid value '${raw}' for '${label}' (looks like a CLI flag; provide an explicit path instead).`);
  }
  const absOut = resolve(raw);
  let lst = null;
  try {
    lst = lstatSync(absOut);
  } catch (err) {
    if (err?.code === "ENOTDIR") {
      throw new Error(`Output path '${label}' parent is not a directory: ${dirname(absOut)}`);
    }
    if (err?.code !== "ENOENT") throw err;
  }
  if (lst?.isSymbolicLink()) {
    throw new Error(`Refusing symlinked output path '${label}': ${absOut}`);
  }
  if (lst) {
    if (kind === "dir" && !lst.isDirectory()) {
      throw new Error(`Output path '${label}' is not a directory: ${absOut}`);
    }
    if (kind === "file" && lst.isDirectory()) {
      throw new Error(`Output path '${label}' is a directory: ${absOut}`);
    }
  } else {
    let anc = dirname(absOut);
    while (true) {
      let aLst = null;
      try {
        aLst = lstatSync(anc);
      } catch (err) {
        if (err?.code === "ENOTDIR") {
          throw new Error(`Output path '${label}' parent is not a directory: ${dirname(anc)}`);
        }
        if (err?.code !== "ENOENT") throw err;
      }
      if (aLst) {
        if ((aLst.isSymbolicLink() && (!existsSync(anc) || !statSync(anc).isDirectory())) || (!aLst.isSymbolicLink() && !aLst.isDirectory())) {
          throw new Error(`Output path '${label}' parent is not a valid directory: ${anc}`);
        }
        break;
      }
      const p = dirname(anc);
      if (p === anc) break;
      anc = p;
    }
  }
  if (opts.rootDir || (Array.isArray(opts.rootDirs) && opts.rootDirs.length > 0)) {
    const ci = process.platform === "darwin" || process.platform === "win32";
    const normCmp = (p) => (ci ? p.toLowerCase() : p);
    const isLexWithin = (baseDir, candPath) => {
      const rel = relative(normCmp(baseDir), normCmp(candPath));
      return !rel || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
    };
    const roots = [];
    const pushRoot = (r) => {
      if (!r) return;
      const absR = resolve(r);
      if (!roots.some((x) => normCmp(x.abs) === normCmp(absR))) {
        roots.push({ abs: absR, real: canonPathSimple(absR) });
      }
    };
    pushRoot(opts.rootDir);
    for (const r of Array.isArray(opts.rootDirs) ? opts.rootDirs : []) pushRoot(r);
    if (opts.rootDir) pushRoot(findGitRoot(opts.rootDir));

    const canonChain = [];
    let cur = absOut;
    while (true) {
      canonChain.push(canonPathSimple(cur));
      const par = dirname(cur);
      if (par === cur) break;
      cur = par;
    }
    for (const r of roots) {
      const touchesRoot =
        isLexWithin(r.abs, absOut) ||
        isLexWithin(r.real, absOut) ||
        canonChain.some((cp) => isLexWithin(r.real, cp) || isLexWithin(r.abs, cp));
      if (touchesRoot) {
        assertPathWithinRoot(r.abs, absOut, label, { allowEqual: kind === "dir" && Boolean(opts.allowEqualRoot) });
      }
    }
  }
  return absOut;
}

export function assertWritableOutputFile(targetPath, label = "--out", opts = {}) {
  return assertWritableOutputTarget(targetPath, "file", label, opts);
}

export function assertWritableOutputDir(targetPath, label = "--out", opts = {}) {
  return assertWritableOutputTarget(targetPath, "dir", label, opts);
}

export function writeValidatedOutputFile(targetPath, content, opts = {}) {
  const label = opts.label || "--out";
  const abs = assertWritableOutputFile(targetPath, label, opts);
  return writeFileAtomicSafe(abs, content, {
    label,
    encoding: opts.encoding || "utf8",
    mode: opts.mode,
    rejectHardlink: opts.rejectHardlink !== false,
    assertPathFn: (dest) => assertWritableOutputFile(dest, label, opts),
  });
}

export function unwrapStaticJsPropKey(rawKey, findBalFn = null) {
  const k = String(rawKey || "").trim();
  if (!k) return "";
  const bal = findBalFn || ((str, oi, oc, cc) => findBalancedDelimEndSimple(str, oi, oc, cc, false));
  const hasComments = k.includes("//") || k.includes("/*");
  const trimRange = (a, b) => {
    if (!hasComments) {
      while (a < b && /\s/.test(k[a])) a++;
      while (b > a && /\s/.test(k[b - 1])) b--;
      return [a, b];
    }
    const st = skipJsWsAndComments(k, a, b);
    if (st >= b) return [b, b];
    const en = skipWsAndJsCommentsBack(k, b - 1, st, false);
    return en >= st ? [st, en + 1] : [b, b];
  };
  if (k.startsWith("[") && bal(k, 0, "[", "]") === k.length - 1) {
    let [l, r] = trimRange(1, k.length - 1);
    while (l < r) {
      while (l < r && k[l] === "(" && k[r - 1] === ")" && bal(k, l, "(", ")") === r - 1) {
        [l, r] = trimRange(l + 1, r - 1);
      }
      if (l >= r) break;
      const cut = stripTrailingTsCastEnd(k, l, r, bal);
      if (cut !== r) {
        [l, r] = trimRange(l, cut);
        continue;
      }
      break;
    }
    const innerKey = k.slice(l, r);
    const staticStrM = /^(?:"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'|`((?:\\.|[^`\\$]|\$(?!\{))*)`)$/.exec(innerKey);
    if (staticStrM) {
      return (staticStrM[1] ?? staticStrM[2] ?? staticStrM[3] ?? "").replace(/\\(.)/g, "$1");
    }
    return k;
  }
  const litM = /^(?:"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)')$/.exec(k);
  if (litM) {
    return (litM[1] ?? litM[2] ?? "").replace(/\\(.)/g, "$1");
  }
  return k;
}

const TS_CAST_HINT_CACHE = new Map();

export function stripTrailingTsCastEnd(str, start, end, findBalFn = null) {
  let l = start;
  let r = end;
  while (l < r && /\s/.test(str[l])) l++;
  while (r > l && /\s/.test(str[r - 1])) r--;
  if (l >= r) return r;
  let hasCastHint = false;
  if (str.length >= 256) {
    let hints = TS_CAST_HINT_CACHE.get(str);
    if (!hints) {
      hints = [];
      const kwHintRe = /(?<![A-Za-z0-9_$])(?:as|satisfies)(?![A-Za-z0-9_$])/g;
      for (let hm; (hm = kwHintRe.exec(str)) !== null; ) hints.push(hm.index);
    }
    pushLru(TS_CAST_HINT_CACHE, str, hints);
    let hLo = 0;
    let hHi = hints.length;
    while (hLo < hHi) {
      const mid = (hLo + hHi) >>> 1;
      if (hints[mid] < l) hLo = mid + 1;
      else hHi = mid;
    }
    hasCastHint = hLo < hints.length && hints[hLo] < r;
  } else {
    const asIdx = str.indexOf("as", l);
    const satIdx = str.indexOf("satisfies", l);
    hasCastHint = (asIdx !== -1 && asIdx < r) || (satIdx !== -1 && satIdx < r);
  }
  let firstCastPos = -1;
  let hasOuterSwitch = false;
  if (hasCastHint) {
  const findCloseDelim = (idx, openCh, closeCh) =>
    findBalFn ? findBalFn(str, idx, openCh, closeCh) : findBalancedDelimEndSimple(str, idx, openCh, closeCh);
  const findCloseBrace = (idx) => findCloseDelim(idx, "{", "}");
  const skipWsAndCommentsTo = (pos) => {
    let pt = pos;
    while (pt < r) {
      if (/\s/.test(str[pt])) {
        pt++;
        continue;
      }
      if (str[pt] === "/" && pt + 1 < r && str[pt + 1] === "/") {
        const nl = str.indexOf("\n", pt + 2);
        pt = nl === -1 || nl >= r ? r : nl + 1;
        continue;
      }
      if (str[pt] === "/" && pt + 1 < r && str[pt + 1] === "*") {
        const ce = str.indexOf("*/", pt + 2);
        pt = ce === -1 || ce + 2 > r ? r : ce + 2;
        continue;
      }
      break;
    }
    return pt;
  };
  const skipBalancedGenericTypeArgs = (ltIdx) => {
    if (str[ltIdx] !== "<") return -1;
    let gq = null;
    let gAngle = 1;
    let gp = 0;
    let gb = 0;
    let gbr = 0;
    let gk = ltIdx + 1;
    while (gk < r && gAngle > 0) {
      const gc = str[gk];
      if (gq) {
        if (gc === "\\" && gk + 1 < r) {
          gk += quotedEscLen(str, gk, r);
          continue;
        }
        if (gq === "`" && gc === "$" && gk + 1 < r && str[gk + 1] === "{") {
          const gse = findCloseBrace(gk + 1);
          if (gse === -1 || gse >= r) return -1;
          gk = gse + 1;
          continue;
        }
        if (gc === gq || (gq !== "`" && gc === "\n")) gq = null;
        gk++;
        continue;
      }
      if (gc === "/" && gk + 1 < r && str[gk + 1] === "/") {
        const nl = str.indexOf("\n", gk + 2);
        if (nl === -1 || nl >= r) return -1;
        gk = nl + 1;
        continue;
      }
      if (gc === "/" && gk + 1 < r && str[gk + 1] === "*") {
        const ce = str.indexOf("*/", gk + 2);
        if (ce === -1 || ce + 2 > r) return -1;
        gk = ce + 2;
        continue;
      }
      if (gc === '"' || gc === "'" || gc === "`") gq = gc;
      else if (gc === "(") gp++;
      else if (gc === ")") gp = Math.max(0, gp - 1);
      else if (gc === "[") gb++;
      else if (gc === "]") gb = Math.max(0, gb - 1);
      else if (gc === "{") gbr++;
      else if (gc === "}") gbr = Math.max(0, gbr - 1);
      else if (gc === "<") gAngle++;
      else if (gc === ">" && str[gk - 1] !== "=") {
        gAngle--;
        if (gAngle === 0) {
          gk++;
          break;
        }
      } else if (gc === ";" && gAngle === 1 && gp === 0 && gb === 0 && gbr === 0) {
        return -1;
      }
      gk++;
    }
    if (gAngle !== 0) return -1;
    const afterG = skipWsAndCommentsTo(gk);
    if (afterG >= r) return gk;
    const nextCh = str[afterG];
    if (nextCh === "[" || nextCh === "|" || nextCh === "&" || nextCh === ".") return gk;
    if (str.startsWith("=>", afterG)) return gk;
    if (/^(?:as|satisfies|extends)(?=$|[\s/[({`"'])/.test(str.slice(afterG, Math.min(r, afterG + 12)))) return gk;
    return -1;
  };
  let p = 0;
  let b = 0;
  let br = 0;
  let q = null;
  let lastSig = "";
  const parenStack = [];
  for (let k = l; k < r; k++) {
    const c = str[k];
    if (q) {
      if (c === "\\" && k + 1 < r) {
        k += quotedEscLen(str, k, r) - 1;
        continue;
      }
      if (q === "`" && c === "$" && k + 1 < r && str[k + 1] === "{") {
        const se = findCloseBrace(k + 1);
        if (se === -1 || se >= r) break;
        k = se;
        lastSig = "}";
        continue;
      }
      if (c === q || (q !== "`" && c === "\n")) {
        q = null;
        lastSig = c;
      }
      continue;
    }
    if (c === "/" && k + 1 < r && str[k + 1] === "/") {
      const nl = str.indexOf("\n", k + 2);
      k = nl === -1 || nl >= r ? r - 1 : nl;
      continue;
    }
    if (c === "/" && k + 1 < r && str[k + 1] === "*") {
      const ce = str.indexOf("*/", k + 2);
      k = ce === -1 || ce + 2 > r ? r - 1 : ce + 1;
      continue;
    }
    const reEnd = skipJsRegexInExpr(str, k, lastSig, l);
    if (reEnd !== -1 && reEnd <= r) {
      k = reEnd - 1;
      lastSig = "/";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      q = c;
      continue;
    }
    if (c === "(") {
      if (p === 0 && b === 0 && br === 0) {
        const closeP = findCloseDelim(k, "(", ")");
        if (closeP !== -1 && closeP < r) {
          lastSig = isCtrlParenAt(str, k, l, true) ? "control)" : ")";
          k = closeP;
          continue;
        }
      }
      parenStack.push(isCtrlParenAt(str, k, l, true));
      p++;
      lastSig = "(";
    } else if (c === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      p = Math.max(0, p - 1);
    } else if (c === "[") {
      if (p === 0 && b === 0 && br === 0) {
        const closeB = findCloseDelim(k, "[", "]");
        if (closeB !== -1 && closeB < r) {
          lastSig = "]";
          k = closeB;
          continue;
        }
      }
      b++;
      lastSig = "[";
    } else if (c === "]") {
      b = Math.max(0, b - 1);
      lastSig = "]";
    } else if (c === "{") {
      if (p === 0 && b === 0 && br === 0) {
        const closeBr = findCloseDelim(k, "{", "}");
        if (closeBr !== -1 && closeBr < r) {
          lastSig = "}";
          k = closeBr;
          continue;
        }
      }
      br++;
      lastSig = "{";
    } else if (c === "}") {
      br = Math.max(0, br - 1);
      lastSig = "}";
    } else if (p === 0 && b === 0 && br === 0) {
      if (
        (c === "?" && str[k + 1] !== "." && str[k + 1] !== "?") ||
        (c === "&" && str[k + 1] === "&") ||
        (c === "|" && str[k + 1] === "|") ||
        (c === "?" && str[k + 1] === "?")
      ) {
        hasOuterSwitch = true;
        break;
      }
      if (firstCastPos !== -1) {
        if (c === "=" && k + 1 < r && str[k + 1] === ">") {
          lastSig = "=>";
          k++;
          continue;
        }
        if (c === "<") {
          if (str[k + 1] !== "=" && str[k + 1] !== "<" && lastSig === "id") {
            const gEnd = skipBalancedGenericTypeArgs(k);
            if (gEnd !== -1) {
              k = gEnd - 1;
              lastSig = ">";
              continue;
            }
          }
          hasOuterSwitch = true;
          break;
        }
        if (c === ">") {
          hasOuterSwitch = true;
          break;
        }
        if (
          c === "+" ||
          c === "*" ||
          c === "/" ||
          c === "%" ||
          c === "^" ||
          c === "," ||
          c === ";" ||
          c === "=" ||
          (c === "!" && str[k + 1] === "=")
        ) {
          hasOuterSwitch = true;
          break;
        }
        if (c === "-") {
          const afterDash = skipWsAndCommentsTo(k + 1);
          const isNegNumType =
            str[k + 1] !== "-" &&
            str[k + 1] !== "=" &&
            (lastSig === "castKw" || lastSig === "|" || lastSig === "&" || lastSig === "=>") &&
            afterDash < r &&
            /[0-9]/.test(str[afterDash]);
          if (!isNegNumType) {
            hasOuterSwitch = true;
            break;
          }
          lastSig = "-";
          continue;
        }
        if (/[A-Za-z0-9_$]/.test(c)) {
          let wEnd = k + 1;
          while (wEnd < r && /[A-Za-z0-9_$]/.test(str[wEnd])) wEnd++;
          const w = str.slice(k, wEnd);
          if (lastSig !== "." && /^(?:in|instanceof)$/.test(w)) {
            hasOuterSwitch = true;
            break;
          }
          lastSig = lastSig !== "." && /^(?:as|satisfies)$/.test(w) ? "castKw" : "id";
          k = wEnd - 1;
          continue;
        }
      } else {
        if (
          lastSig &&
          lastSig !== "." &&
          (c === "a" || c === "s") &&
          (k === l || !/[A-Za-z0-9_$]/.test(str[k - 1]))
        ) {
          const kwMatch = /^(?:as|satisfies)(?=\s|\/[/*])/.exec(str.slice(k, Math.min(r, k + 12)));
          if (kwMatch) {
            firstCastPos = k;
            k += kwMatch[0].length - 1;
            lastSig = "castKw";
            continue;
          }
        }
        if (/[A-Za-z0-9_$]/.test(c)) {
          let wEnd = k + 1;
          while (wEnd < r && /[A-Za-z0-9_$]/.test(str[wEnd])) wEnd++;
          lastSig = "id";
          k = wEnd - 1;
          continue;
        }
      }
      if (!/\s/.test(c)) lastSig = c;
    } else if (!/\s/.test(c)) {
      lastSig = c;
    }
  }
  if (hasOuterSwitch) return r;
  if (firstCastPos !== -1) {
    const cut = skipWsAndJsCommentsBack(str, firstCastPos - 1, l, false) + 1;
    if (cut > l) return cut;
  }
  }
  if (r > l + 1 && str[r - 1] === "!") {
    let b = skipWsAndBlockCommentsBack(str, r - 2, l, false, true);
    while (b >= l && str[b] === "!") {
      b = skipWsAndBlockCommentsBack(str, b - 1, l, false, true);
    }
    if (
      b >= l &&
      str[b] !== "=" &&
      (str[b] === ")" ||
        str[b] === "}" ||
        str[b] === "]" ||
        (str[b] === "/" && !(b > l && str[b - 1] === "/")) ||
        /[A-Za-z0-9_$'"`]/.test(str[b]))
    ) {
      return b + 1;
    }
  }
  return r;
}

function skipJsWsAndComments(str, pos, limit = str.length) {
  let p = pos;
  while (p < limit) {
    if (/\s/.test(str[p])) {
      p++;
      continue;
    }
    if (str[p] === "/" && p + 1 < limit && str[p + 1] === "/") {
      const nl = str.indexOf("\n", p + 2);
      p = nl === -1 || nl >= limit ? limit : nl + 1;
      continue;
    }
    if (str[p] === "/" && p + 1 < limit && str[p + 1] === "*") {
      const ce = str.indexOf("*/", p + 2);
      p = ce === -1 || ce + 2 > limit ? limit : ce + 2;
      continue;
    }
    break;
  }
  return p;
}

function classifyAfterReturnType(str, startAfterRp) {
  let k = skipJsWsAndComments(str, startAfterRp);
  if (str[k] !== ":") return null;
  k++;
  const typeStart = k;
  let paren = 0;
  let brack = 0;
  let brace = 0;
  let angle = 0;
  let q = null;
  const limit = Math.min(str.length, k + 512);
  while (k < limit) {
    const ch = str[k];
    if (q) {
      if (ch === "\\" && k + 1 < limit) {
        k += quotedEscLen(str, k, limit);
        continue;
      }
      if (ch === q || (q !== "`" && ch === "\n")) q = null;
      k++;
      continue;
    }
    if (ch === "/" && str[k + 1] === "/") {
      const nl = str.indexOf("\n", k + 2);
      k = nl === -1 ? limit : nl + 1;
      continue;
    }
    if (ch === "/" && str[k + 1] === "*") {
      const ce = str.indexOf("*/", k + 2);
      k = ce === -1 ? limit : ce + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") q = ch;
    else if (ch === "(") paren++;
    else if (ch === ")") {
      if (paren === 0) return null;
      paren--;
    } else if (ch === "[") brack++;
    else if (ch === "]") brack = Math.max(0, brack - 1);
    else if (ch === "{") brace++;
    else if (ch === "}") {
      if (brace === 0) {
        if (paren === 0 && brack === 0 && angle === 0 && str.slice(typeStart, k).trim().length > 0) return "call-sig";
        return null;
      }
      brace--;
    } else if (ch === "<") {
      if (paren === 0 && brack === 0 && brace === 0 && str[k + 1] === "/") return null;
      angle++;
    } else if (ch === ">" && str[k - 1] !== "=") {
      angle = Math.max(0, angle - 1);
    } else if (paren === 0 && brack === 0 && brace === 0 && angle === 0) {
      if (ch === "=" && str[k + 1] === ">") return "arrow";
      if ((ch === ";" || ch === ",") && str.slice(typeStart, k).trim().length > 0) return "call-sig";
    }
    k++;
  }
  return null;
}

function hasArrowAfterReturnType(str, startAfterRp) {
  return classifyAfterReturnType(str, startAfterRp) === "arrow";
}

function parseMarkupOpenTagCore(s, ltIdx, allowGenerics = true, allowUnquotedAttr = !allowGenerics, fullCtx = null) {
  // Every way back into this function from itself goes through a call that hands `nestDepth` on (see MAX_MARKUP_NEST_DEPTH).
  const nestDepth = fullCtx?.nestDepth || 0;
  if (nestDepth > MAX_MARKUP_NEST_DEPTH) throw tooDeeplyNestedError();
  if (s.startsWith("<>", ltIdx)) {
    return { start: ltIdx, end: ltIdx + 2, tag: "", rawTag: "", selfClosing: false, attrValueSpans: [], exprSpans: [] };
  }
  const om = /^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/><])/.exec(s.slice(ltIdx, ltIdx + 64));
  if (!om) return null;
  const rawTag = om[1];
  const tagLower = rawTag.toLowerCase();
  let j = ltIdx + 1 + rawTag.length;
  if (s[j] === "<") {
    if (!allowGenerics || (!/^[A-Z]/.test(rawTag) && !rawTag.includes("."))) return null;
    let gq = null;
    let gAngle = 1;
    let gParen = 0;
    let gBrack = 0;
    let gBrace = 0;
    let gk = j + 1;
    const gLimit = Math.min(s.length, gk + 1200);
    while (gk < gLimit && gAngle > 0) {
      const gc = s[gk];
      if (gq) {
        if (gc === "\\" && gk + 1 < gLimit) {
          gk += quotedEscLen(s, gk, gLimit);
          continue;
        }
        if (gc === gq || (gq !== "`" && gc === "\n")) gq = null;
        gk++;
        continue;
      }
      if (gc === "/" && s[gk + 1] === "*") {
        const ce = s.indexOf("*/", gk + 2);
        if (ce === -1) return null;
        gk = ce + 2;
        continue;
      }
      if (gc === "/" && s[gk + 1] === "/") {
        const nl = s.indexOf("\n", gk + 2);
        if (nl === -1) return null;
        gk = nl + 1;
        continue;
      }
      if (gc === '"' || gc === "'" || gc === "`") gq = gc;
      else if (gc === "(") gParen++;
      else if (gc === ")") gParen = Math.max(0, gParen - 1);
      else if (gc === "[") gBrack++;
      else if (gc === "]") gBrack = Math.max(0, gBrack - 1);
      else if (gc === "{") gBrace++;
      else if (gc === "}") gBrace = Math.max(0, gBrace - 1);
      else if (gParen === 0 && gBrack === 0 && gBrace === 0) {
        if (gc === "<") gAngle++;
        else if (gc === ">" && s[gk - 1] !== "=") {
          gAngle--;
          if (gAngle === 0) {
            gk++;
            break;
          }
        } else if (gc === ";") {
          return null;
        }
      }
      gk++;
    }
    if (gAngle !== 0 || gk >= s.length || !/[\s/>]/.test(s[gk])) return null;
    j = gk;
  }
  const attrStart = j;
  let afterTagNameIdx = j;
  if (!allowUnquotedAttr) {
    afterTagNameIdx = skipJsWsAndComments(s, j);
  } else {
    while (afterTagNameIdx < s.length && /\s/.test(s[afterTagNameIdx])) afterTagNameIdx++;
  }
  if (s[afterTagNameIdx] === "=") return null;
  let q = null;
  let qInBracket = false;
  let qStart = -1;
  let awaitingAttrVal = false;
  let inUnquotedAttrVal = false;
  let unquotedStart = -1;
  let nonExpr = "";
  let lastNonWsChar = "";
  let lastNonWsEnd = 0;
  let lastSigTagChar = "";
  let hasExtendsTypeArg = false;
  const attrValueSpans = [];
  const exprSpans = [];
  let brack = 0;
  const pushNonExpr = (str) => {
    nonExpr += str;
    if (str !== " " && str !== "\n" && str !== "\r" && str !== "\t" && !/\s/.test(str)) {
      lastNonWsChar = str[str.length - 1];
      lastNonWsEnd = nonExpr.length;
    }
  };
  while (j < s.length) {
    const c = s[j];
    if (q) {
      if (qInBracket && c === "\\" && j + 1 < s.length) {
        j += 2;
        continue;
      }
      if (c === q) {
        if (qStart !== -1) attrValueSpans.push([qStart, j + 1]);
        lastSigTagChar = q;
        q = null;
        qInBracket = false;
        qStart = -1;
        awaitingAttrVal = false;
        inUnquotedAttrVal = false;
      }
      j++;
      continue;
    }
    const inSfcBracket = brack > 0;
    if (c === "\n" && inSfcBracket) return null;
    if (allowGenerics && !allowUnquotedAttr && !inSfcBracket && !inUnquotedAttrVal && !awaitingAttrVal) {
      if (c === "/" && s[j + 1] === "*") {
        const ce = s.indexOf("*/", j + 2);
        if (ce === -1) return null;
        pushNonExpr(" ");
        j = ce + 2;
        continue;
      }
      if (c === "/" && s[j + 1] === "/") {
        const nl = s.indexOf("\n", j + 2);
        if (nl === -1) return null;
        pushNonExpr("\n");
        j = nl + 1;
        continue;
      }
    }
    if (c === '"' || c === "'") {
      if (inUnquotedAttrVal || (!inSfcBracket && lastNonWsChar !== "=")) return null;
      awaitingAttrVal = false;
      q = c;
      qInBracket = inSfcBracket;
      qStart = inSfcBracket ? -1 : j;
      pushNonExpr(" ");
      j++;
      continue;
    }
    if (c === "{") {
      awaitingAttrVal = false;
      if (inUnquotedAttrVal && unquotedStart !== -1) attrValueSpans.push([unquotedStart, j]);
      inUnquotedAttrVal = false;
      unquotedStart = -1;
      const be = findBalancedDelimEndSimple(s, j, "{", "}", allowGenerics, false, false, nestDepth);
      if (be === -1) return null;
      if (!inSfcBracket) {
        if (
          lastNonWsEnd < nonExpr.length &&
          lastNonWsEnd >= 7 &&
          nonExpr.slice(lastNonWsEnd - 7, lastNonWsEnd) === "extends" &&
          (lastNonWsEnd === 7 || /\s/.test(nonExpr[lastNonWsEnd - 8]))
        ) {
          hasExtendsTypeArg = true;
        }
        exprSpans.push({ start: j, end: be + 1, innerStart: j + 1, innerEnd: be });
      }
      pushNonExpr(" ");
      lastSigTagChar = "}";
      j = be + 1;
      continue;
    }
    if (!inSfcBracket && inUnquotedAttrVal) {
      if (/\s/.test(c)) {
        if (unquotedStart !== -1) attrValueSpans.push([unquotedStart, j]);
        inUnquotedAttrVal = false;
        unquotedStart = -1;
        pushNonExpr(c);
        j++;
        continue;
      }
      if (c === "<" || c === "`") return null;
      if (c !== ">") {
        pushNonExpr(c);
        lastSigTagChar = c;
        j++;
        continue;
      }
      if (unquotedStart !== -1) attrValueSpans.push([unquotedStart, j]);
      inUnquotedAttrVal = false;
      unquotedStart = -1;
    }
    if (!inSfcBracket && awaitingAttrVal) {
      if (/\s/.test(c)) {
        pushNonExpr(c);
        j++;
        continue;
      }
      if (c === "<" || c === ";" || c === "`") return null;
      if (c === ">") {
        awaitingAttrVal = false;
      } else {
        awaitingAttrVal = false;
        inUnquotedAttrVal = true;
        unquotedStart = j;
        pushNonExpr(c);
        lastSigTagChar = c;
        j++;
        continue;
      }
    }
    if (c === "[" && canOpenTagDirectiveBracket(allowGenerics, brack, nonExpr)) {
      brack++;
      pushNonExpr(c);
      lastSigTagChar = c;
      j++;
      continue;
    }
    if (c === "]" && brack > 0) {
      brack--;
      pushNonExpr(c);
      lastSigTagChar = c;
      j++;
      continue;
    }
    if (c === "<" || c === ";") return null;
    if (c === "`" && !inSfcBracket) return null;
    const ngEventLen = c === "(" && !inSfcBracket ? ngEventAttrNameLen(s, j) : 0;
    if (ngEventLen > 0) {
      pushNonExpr(s.slice(j, j + ngEventLen));
      lastSigTagChar = ")";
      j += ngEventLen;
      continue;
    }
    if (!inSfcBracket && (c === "," || c === "&" || c === "?" || c === "(" || c === ")" || c === "[")) return null;
    const isSvelteModifierPipe =
      c === "|" &&
      s[j + 1] !== "|" &&
      /(?:^|\s)[A-Za-z][A-Za-z0-9_-]*:(?:--)?[A-Za-z0-9_-]+(?:\|[A-Za-z0-9_-]+)*$/.test(nonExpr.slice(-96)) &&
      /^[A-Za-z0-9_-]+(?:\s*(?:=|\/?>|\s)|\|)/.test(s.slice(j + 1, j + 48));
    if (c === "|" && !inSfcBracket && !isSvelteModifierPipe) return null;
    if (!inSfcBracket && c === "=" && s[j + 1] === ">") return null;
    if (
      !inSfcBracket &&
      allowUnquotedAttr &&
      c === "=" &&
      lastNonWsChar !== "" &&
      /[A-Za-z0-9_:-]/.test(lastNonWsChar) &&
      s[j + 1] !== "=" &&
      s[j + 1] !== ">"
    ) {
      awaitingAttrVal = true;
    }
    if (c === ">" && !inSfcBracket) {
      if (hasExtendsTypeArg || /(?:^|\s)extends\s+(?![=/>\s])/.test(nonExpr)) return null;
      const trimNonExpr = nonExpr.trim();
      const isTsModifierGeneric =
        allowGenerics &&
        ((rawTag === "const" && /^[A-Za-z_$][\w$]*(?:\s*=\s*[^="'`<>/]*)?$/.test(trimNonExpr)) ||
          (rawTag === "in" && /^(?:out\s+)?[A-Za-z_$][\w$]*(?:\s*=\s*[^="'`<>/]*)?$/.test(trimNonExpr)) ||
          (rawTag === "out" && /^[A-Za-z_$][\w$]*(?:\s*=\s*[^="'`<>/]*)?$/.test(trimNonExpr)));
      if (!allowUnquotedAttr && (trimNonExpr === "" || isTsModifierGeneric)) {
        const isSelf = lastSigTagChar === "/";
        const disambSrc = fullCtx?.fullSrc ?? s;
        const disambLt = fullCtx?.fullSrc ? fullCtx.fullOffset + ltIdx : ltIdx;
        const disambGt = fullCtx?.fullSrc ? fullCtx.fullOffset + j : j;
        const minLookback = Math.max(fullCtx?.minOffset ?? 0, disambLt - 4096);
        let preCtx;
        if (fullCtx?.preChars) {
          const pc = fullCtx.preChars;
          let prevEnd = disambLt - 1;
          while (prevEnd >= minLookback && /\s/.test(pc[prevEnd])) prevEnd--;
          const rawGap = pc.slice(prevEnd + 1, disambLt).join("");
          const tail = prevEnd >= minLookback ? pc.slice(Math.max(minLookback, prevEnd - 31), prevEnd + 1).join("") : "";
          preCtx = tail + (/\r?\n/.test(rawGap) ? "\n" : rawGap.length > 0 ? " " : "");
        } else if (fullCtx?.fullSrc) {
          const prevEnd = skipWsAndJsCommentsBack(disambSrc, disambLt - 1, fullCtx?.minOffset ?? 0, allowGenerics);
          const rawGap = disambSrc.slice(prevEnd + 1, disambLt);
          const tail = prevEnd >= minLookback ? disambSrc.slice(Math.max(minLookback, prevEnd - 31), prevEnd + 1) : "";
          preCtx = tail + (/\r?\n/.test(rawGap) ? "\n" : rawGap.length > 0 ? " " : "");
        } else if (fullCtx?.preCtx !== undefined) {
          const pc = fullCtx.preCtx;
          const prevEnd = skipWsAndJsCommentsBack(pc, pc.length - 1, 0, allowGenerics);
          const rawGap = pc.slice(prevEnd + 1);
          preCtx = pc.slice(0, prevEnd + 1) + (/\r?\n/.test(rawGap) ? "\n" : rawGap.length > 0 ? " " : "");
        } else {
          const prevEnd = skipWsAndJsCommentsBack(s, ltIdx - 1, fullCtx?.minOffset ?? 0, allowGenerics);
          const rawGap = s.slice(prevEnd + 1, ltIdx);
          const tail = prevEnd >= minLookback ? s.slice(Math.max(minLookback, prevEnd - 31), prevEnd + 1) : "";
          preCtx = tail + (/\r?\n/.test(rawGap) ? "\n" : rawGap.length > 0 ? " " : "");
        }
        const afterGt = skipJsWsAndComments(disambSrc, disambGt + 1);
        if (!isSelf && disambSrc[afterGt] === "(") {
          const rpEnd = findBalancedDelimEndSimple(disambSrc, afterGt, "(", ")");
          if (rpEnd !== -1) {
            const afterRpIdx = skipJsWsAndComments(disambSrc, rpEnd + 1);
            const isArrowAfter = disambSrc.startsWith("=>", afterRpIdx);
            const isColonAfter = disambSrc[afterRpIdx] === ":";
            const isBraceAfter = disambSrc[afterRpIdx] === "{";
            const paramInner = disambSrc.slice(afterGt + 1, rpEnd).trim();
            const hasCloseTag = hasCloseTagAfter(disambSrc, rawTag, rpEnd + 1);
            if (!hasCloseTag && /(?:^|\b(?:new|await|return)|[A-Za-z0-9_$.])\s*$/.test(preCtx)) {
              return null;
            }
            const isAsyncGeneric = /\basync\s*$/.test(preCtx);
            const isCallSigPreCtx = /(?:^|[{;,]|(?:\bnew))\s*$/.test(preCtx);
            let closeInSameScopeCache = null;
            const hasCloseTagInSameScope = () => {
              if (closeInSameScopeCache !== null) return closeInSameScopeCache;
              if (fullCtx?.inCloseScan || !hasCloseTag) return (closeInSameScopeCache = false);
              let scopeEntry = CLOSE_SCOPE_CACHE.get(disambSrc);
              if (!scopeEntry) {
                scopeEntry = { steps: 0, byTag: new Map() };
                if (CLOSE_SCOPE_CACHE.size >= 16) {
                  CLOSE_SCOPE_CACHE.delete(CLOSE_SCOPE_CACHE.keys().next().value);
                }
                CLOSE_SCOPE_CACHE.set(disambSrc, scopeEntry);
              } else {
                CLOSE_SCOPE_CACHE.delete(disambSrc);
                CLOSE_SCOPE_CACHE.set(disambSrc, scopeEntry);
              }
              let tagPosMap = scopeEntry.byTag.get(tagLower);
              if (!tagPosMap) {
                tagPosMap = new Map();
                scopeEntry.byTag.set(tagLower, tagPosMap);
              }
              const cachedRes = tagPosMap.get(rpEnd + 1);
              if (cachedRes !== undefined) return (closeInSameScopeCache = cachedRes);
              if (scopeEntry.steps >= MAX_CLOSE_SCAN_STEPS) return (closeInSameScopeCache = false);

              const safeTag = rawTag.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
              const closeTagRe = new RegExp("</" + safeTag + "\\s*>", "i");
              const tagStack = [tagLower];
              const visitedOuterRParens = [];
              let sawScopeRelativeQuirk = false;
              let kD = 0;
              let sq = null;
              let lastSig = ")";
              const pStack = [];
              const finishScopeScan = (result, exhausted = false) => {
                if (!exhausted) {
                  tagPosMap.set(rpEnd + 1, result);
                  if (!sawScopeRelativeQuirk) {
                    for (const vp of visitedOuterRParens) tagPosMap.set(vp, result);
                  }
                }
                return (closeInSameScopeCache = result);
              };
              for (let si = rpEnd + 1; si < disambSrc.length; si++) {
                if (++scopeEntry.steps > MAX_CLOSE_SCAN_STEPS) {
                  return finishScopeScan(false, true);
                }
                const sc = disambSrc[si];
                if (sq) {
                  if (sc === "\\" && si + 1 < disambSrc.length) {
                    const escL = quotedEscLen(disambSrc, si, disambSrc.length);
                    scopeEntry.steps += Math.max(0, escL - 1);
                    si += escL - 1;
                    continue;
                  }
                  if (sq === "`" && sc === "$" && disambSrc[si + 1] === "{") {
                    const bEnd = findBalancedDelimEndSimple(disambSrc, si + 1, "{", "}", true, false, false, nestDepth);
                    if (bEnd !== -1) {
                      scopeEntry.steps += Math.max(0, bEnd - si);
                      si = bEnd;
                      continue;
                    }
                  }
                  if (sc === sq || (sq !== "`" && sc === "\n")) {
                    if (sc === sq) lastSig = sc;
                    sq = null;
                  }
                  continue;
                }
                const inChildTagProse = kD === 0 && tagStack.length > 1;
                const atOuterLevel = kD === 0 && tagStack.length === 1;
                if (!inChildTagProse) {
                  if (sc === "/" && disambSrc[si + 1] === "/") {
                    const nl = disambSrc.indexOf("\n", si + 2);
                    const lineTailEnd = nl === -1 ? disambSrc.length : nl;
                    if (atOuterLevel) {
                      if (si > rpEnd + 1 && disambSrc[si - 1] === ":") continue;
                      const tail = disambSrc.slice(si + 2, lineTailEnd);
                      const cm = closeTagRe.exec(tail);
                      if (cm) {
                        sawScopeRelativeQuirk = true;
                        const afterClose = tail.slice(cm.index + cm[0].length);
                        const before = disambSrc.slice(rpEnd + 1, si);
                        const lineStartOfSi = disambSrc.lastIndexOf("\n", si) + 1;
                        const isStandaloneLineCmt = /^\s*$/.test(disambSrc.slice(lineStartOfSi, si));
                        if (/^\s*[,;)\]}<]/.test(afterClose) || (!before.includes(";") && !isStandaloneLineCmt)) {
                          continue;
                        }
                      }
                    }
                    const nextSi = nl === -1 ? disambSrc.length : nl;
                    scopeEntry.steps += Math.max(0, nextSi - si);
                    si = nextSi;
                    continue;
                  }
                  if (sc === "/" && disambSrc[si + 1] === "*") {
                    const ce = disambSrc.indexOf("*/", si + 2);
                    if (atOuterLevel) {
                      if (ce !== -1) {
                        const insideCmt = disambSrc.slice(si + 2, ce);
                        const cm = closeTagRe.exec(insideCmt);
                        const afterClose = cm ? insideCmt.slice(cm.index + cm[0].length) : "";
                        const afterEndCh = ce + 2 < disambSrc.length ? disambSrc[ce + 2] : "";
                        const crossesOut =
                          Boolean(cm) &&
                          (/^\s*[,;)\]}<]/.test(afterClose) || afterEndCh === '"' || afterEndCh === "'" || afterEndCh === "`");
                        if (!crossesOut) {
                          scopeEntry.steps += Math.max(0, ce + 1 - si);
                          si = ce + 1;
                        }
                      }
                      continue;
                    }
                    const nextSi = ce === -1 ? disambSrc.length : ce + 1;
                    scopeEntry.steps += Math.max(0, nextSi - si);
                    si = nextSi;
                    continue;
                  }
                  if (sc === "/") {
                    const rxEnd = skipJsRegexInExpr(disambSrc, si, lastSig, rpEnd + 1, true, true);
                    if (rxEnd !== -1) {
                      const rxBody = disambSrc.slice(si + 1, rxEnd);
                      if (!atOuterLevel || !closeTagRe.test(rxBody)) {
                        lastSig = "/";
                        scopeEntry.steps += Math.max(0, rxEnd - 1 - si);
                        si = rxEnd - 1;
                        continue;
                      }
                    }
                  }
                  if (sc === '"' || sc === "`" || (sc === "'" && (si === 0 || !/[A-Za-z0-9_]/.test(disambSrc[si - 1])))) {
                    if (atOuterLevel) {
                      const quoteCrossesCloseTag = (quoteChar, closeIdx) => {
                        const insideStr = disambSrc.slice(si + 1, closeIdx);
                        const cm = closeTagRe.exec(insideStr);
                        if (!cm) return false;
                        const afterCloseInStr = insideStr.slice(cm.index + cm[0].length);
                        const afterCh = closeIdx + 1 < disambSrc.length ? disambSrc[closeIdx + 1] : "";
                        if (/[A-Za-z0-9_$"'`\\]/.test(afterCh) || /^\s*[,;)\]}<]/.test(afterCloseInStr)) return true;
                        if (quoteChar !== "`") {
                          let remQuotes = 0;
                          for (let rk = closeIdx + 1; rk < disambSrc.length && disambSrc[rk] !== "\n"; rk++) {
                            if (disambSrc[rk] === "\\" && rk + 1 < disambSrc.length) {
                              rk += quotedEscLen(disambSrc, rk, disambSrc.length) - 1;
                              continue;
                            }
                            if (remQuotes % 2 === 0 && disambSrc[rk] === "/" && disambSrc[rk + 1] === "/") break;
                            if (disambSrc[rk] === quoteChar) remQuotes++;
                          }
                          if (remQuotes % 2 === 1) return true;
                        }
                        return false;
                      };
                      if (sc === "`") {
                        let hasCloseBt = false;
                        let closeBtIdx = -1;
                        let qk = si + 1;
                        while (qk < disambSrc.length) {
                          if (disambSrc[qk] === "\\" && qk + 1 < disambSrc.length) {
                            qk += quotedEscLen(disambSrc, qk, disambSrc.length);
                            continue;
                          }
                          if (disambSrc[qk] === "$" && disambSrc[qk + 1] === "{") {
                            const btExprEnd = findBalancedDelimEndSimple(disambSrc, qk + 1, "{", "}", true, false, false, nestDepth);
                            if (btExprEnd === -1) break;
                            qk = btExprEnd + 1;
                            continue;
                          }
                          if (disambSrc[qk] === "`") {
                            hasCloseBt = true;
                            closeBtIdx = qk;
                            break;
                          }
                          qk++;
                        }
                        if (hasCloseBt && closeTagRe.test(disambSrc.slice(si + 1, closeBtIdx))) sawScopeRelativeQuirk = true;
                        const minCtxOff = Math.max(fullCtx?.minOffset ?? 0, rpEnd + 1);
                        const btCanStart =
                          hasCloseBt &&
                          !quoteCrossesCloseTag("`", closeBtIdx) &&
                          canStartBacktickAfterJsContext(
                            disambSrc,
                            si,
                            disambSrc.slice(Math.max(minCtxOff, si - 128), si)
                          );
                        if (!btCanStart) continue;
                      } else if (sc === '"' || sc === "'") {
                        let hasCloseOnLine = false;
                        let closeQIdx = -1;
                        let qk = si + 1;
                        while (qk < disambSrc.length && disambSrc[qk] !== "\n") {
                          if (disambSrc[qk] === "\\" && qk + 1 < disambSrc.length) {
                            qk += quotedEscLen(disambSrc, qk, disambSrc.length);
                            continue;
                          }
                          if (disambSrc[qk] === sc) {
                            hasCloseOnLine = true;
                            closeQIdx = qk;
                            break;
                          }
                          qk++;
                        }
                        if (!hasCloseOnLine || quoteCrossesCloseTag(sc, closeQIdx)) continue;
                      }
                    }
                    lastSig = sc;
                    sq = sc;
                    continue;
                  }
                }
                if (kD === 0 && sc === "<") {
                  if (disambSrc.startsWith("</>", si) && tagStack[tagStack.length - 1] === "") {
                    tagStack.pop();
                    lastSig = ">";
                    scopeEntry.steps += 2;
                    si += 2;
                    continue;
                  }
                  const closeM = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)\s*>/.exec(disambSrc.slice(si, si + 96));
                  if (closeM && closeM[1].toLowerCase() === tagStack[tagStack.length - 1]) {
                    tagStack.pop();
                    if (tagStack.length === 0) return finishScopeScan(true);
                    lastSig = ">";
                    scopeEntry.steps += closeM[0].length - 1;
                    si += closeM[0].length - 1;
                    continue;
                  }
                  if (disambSrc.startsWith("<>", si) && disambSrc.indexOf("</>", si + 2) !== -1) {
                    tagStack.push("");
                    lastSig = ">";
                    scopeEntry.steps += 1;
                    si += 1;
                    continue;
                  }
                  if (si + 1 < disambSrc.length && /[A-Za-z]/.test(disambSrc[si + 1])) {
                    const innerOpen = parseMarkupOpenTagCore(disambSrc, si, true, false, {
                      fullSrc: disambSrc,
                      fullOffset: 0,
                      minOffset: Math.max(fullCtx?.minOffset ?? 0, rpEnd + 1),
                      inCloseScan: true,
                      nestDepth: nestDepth + 1,
                    });
                    if (innerOpen) {
                      const isTsTypeArg =
                        innerOpen.attrValueSpans.length === 0 &&
                        innerOpen.exprSpans.length === 0 &&
                        si > 0 &&
                        /[A-Za-z0-9_$.]/.test(disambSrc[si - 1]) &&
                        /^\s*[;,)\]|&.?=:]/.test(disambSrc.slice(innerOpen.end, innerOpen.end + 8));
                      if (!isTsTypeArg) {
                        if (!innerOpen.selfClosing) {
                          if (
                            innerOpen.tag === tagLower ||
                            hasCloseTagAfter(disambSrc, innerOpen.rawTag, innerOpen.end)
                          ) {
                            tagStack.push(innerOpen.tag);
                          }
                        }
                        lastSig = ">";
                        scopeEntry.steps += Math.max(0, innerOpen.end - 1 - si);
                        si = innerOpen.end - 1;
                        continue;
                      }
                    }
                  }
                }
                if (sc === "{") {
                  kD++;
                  lastSig = "{";
                } else if (sc === "}") {
                  if (kD === 0) return finishScopeScan(false);
                  kD--;
                  lastSig = "}";
                } else if (sc === "(") {
                  pStack.push(isCtrlParenAt(disambSrc, si, rpEnd + 1, true));
                  lastSig = "(";
                } else if (sc === ")") {
                  lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
                  if (kD === 0 && tagStack.length === 1 && pStack.length === 0 && lastSig === ")") {
                    visitedOuterRParens.push(si + 1);
                  }
                } else if (sc === "=" && disambSrc[si + 1] === ">") {
                  lastSig = "=>";
                  scopeEntry.steps += 1;
                  si++;
                } else if (!/\s/.test(sc)) {
                  lastSig = sc;
                }
              }
              return finishScopeScan(false);
            };
            if (
              /(?:^|[=:({[,;&|?]|=>|\b(?:default|return|export|type|interface|class|function|const|let|var|new|as|satisfies|async))\s*$/.test(
                preCtx
              )
            ) {
              const rtKind = isColonAfter ? classifyAfterReturnType(disambSrc, afterRpIdx) : null;
              if (
                (isArrowAfter && (!hasCloseTagInSameScope() || isAsyncGeneric)) ||
                (isColonAfter &&
                  ((rtKind === "arrow" && (!hasCloseTagInSameScope() || isAsyncGeneric)) ||
                    (rtKind === "call-sig" &&
                      isCallSigPreCtx &&
                      !hasCloseTagInSameScope() &&
                      (paramInner === "" ||
                        /^[A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*$/.test(paramInner) ||
                        /[:?=]|^\.\.\./.test(paramInner))) ||
                    ((!hasCloseTagInSameScope() || isAsyncGeneric) &&
                      (paramInner === "" || /[:?]|^\.\.\./.test(paramInner)))))
              ) {
                return null;
              }
            }
            const isMethodPreCtx =
              /(?:^|[{};,\]*]\s*|\b(?:async|static|public|private|protected|override|abstract|declare|export|default)\s+)$/.test(
                preCtx
              );
            const looksLikeGenericParamList =
              paramInner === "" ||
              /[:?=]|^\.\.\.|^[{[]/.test(paramInner) ||
              /^[A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*$/.test(paramInner);
            if (isBraceAfter && isMethodPreCtx && !hasCloseTagInSameScope() && (isAsyncGeneric || looksLikeGenericParamList)) {
              return null;
            }
          }
        } else if (!isSelf && isTsModifierGeneric && (disambSrc[afterGt] === "{" || /=/.test(trimNonExpr))) {
          if (!hasCloseTagAfter(disambSrc, rawTag, disambGt + 1)) return null;
        }
      }
      return {
        start: ltIdx,
        end: j + 1,
        attrStart,
        tag: tagLower,
        rawTag,
        // A "/" that ends an unquoted attribute value (`<a href=/x/>`) keeps the element open (JSX has no unquoted
        // values, so this never changes a JSX tag).
        selfClosing: lastSigTagChar === "/" && openTagSelfCloses(s.slice(ltIdx, j + 1), { svelte: Boolean(fullCtx?.svelte) }),
        attrValueSpans,
        exprSpans,
      };
    }
    pushNonExpr(c);
    if (!/\s/.test(c)) lastSigTagChar = c;
    j++;
  }
  return null;
}

export function scanMarkupContexts(src, options = {}) {
  const s = String(src || "");
  const { fp, isAstroPath, isSveltePath, isMarkupSfc, braceExprs, mustacheExprs, allowJsx: allowJsxDefault } =
    resolveMarkupSfcFlags(options);
  const openTags = [];
  const proseSpans = [];
  const jsStringSpans = [];
  const jsxChildBraceStarts = new Set();

  let jsRangeDepth = 0;
  const scanJsRange = (startIdx, endIdx, initSig = "", allowJsx = allowJsxDefault) => {
    if (++jsRangeDepth > MAX_MARKUP_NEST_DEPTH) throw tooDeeplyNestedError();
    const jsxStack = [];
    let i = startIdx;
    let lastSig = initSig;
    let proseStart = -1;
    const parenStack = [];
    const closeParenCtrl = new Map();
    const flushProse = (endPos) => {
      if (proseStart !== -1 && endPos > proseStart) {
        proseSpans.push([proseStart, endPos]);
      }
      proseStart = -1;
    };
    while (i < endIdx) {
      const ch = s[i];
      const next = i + 1 < endIdx ? s[i + 1] : "";
      if (jsxStack.length > 0) {
        if (ch === "<" && s.startsWith("<!--", i)) {
          flushProse(i);
          const endC = htmlCommentCloseAt(s, i);
          i = endC === -1 || endC + 3 > endIdx ? endIdx : endC + 3;
          proseStart = i;
          continue;
        }
        if (ch === "{") {
          flushProse(i);
          const closeB = findBalancedDelimEndSimple(s, i, "{", "}", allowJsx, true);
          if (closeB !== -1 && closeB < endIdx) {
            jsxChildBraceStarts.add(i);
            scanJsRange(i + 1, closeB, "{", allowJsx);
            i = closeB + 1;
            proseStart = i;
            continue;
          }
          i++;
          proseStart = i;
          continue;
        }
        if (ch === "<" && next === "/") {
          const closeM = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/.exec(s.slice(i, Math.min(endIdx, i + 80)));
          if (closeM) {
            flushProse(i);
            const cTag = (closeM[1] || "").toLowerCase();
            if (!cTag) jsxStack.pop();
            else {
              for (let k = jsxStack.length - 1; k >= 0; k--) {
                if (jsxStack[k] === cTag) {
                  jsxStack.length = k;
                  break;
                }
              }
            }
            i += closeM[0].length;
            if (jsxStack.length > 0) proseStart = i;
            else lastSig = ">";
            continue;
          }
        }
        if (ch === "<") {
          const tagObj = parseMarkupOpenTagCore(s, i, true, false, { fullSrc: s, fullOffset: 0, minOffset: startIdx });
          if (tagObj && tagObj.end <= endIdx) {
            flushProse(i);
            openTags.push(tagObj);
            for (const ex of tagObj.exprSpans) {
              scanJsRange(ex.innerStart, ex.innerEnd, "{", allowJsx);
            }
            const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagObj.tag);
            if (!tagObj.selfClosing && !isVoidHtml) {
              const jsRawCaseSens = allowJsx || braceExprs || mustacheExprs;
              if (isRawHtmlTag(tagObj, "script", jsRawCaseSens)) {
                const allowScriptJsx = RAW_TAG_JSX_RE.test(rawTagLang(s.slice(tagObj.start, tagObj.end)));
                const closeInfo = findScriptCloseRaw(s, tagObj.end, allowScriptJsx);
                const scrEnd = closeInfo && closeInfo.closeStart <= endIdx ? closeInfo.closeStart : endIdx;
                scanJsRange(tagObj.end, scrEnd, "", allowScriptJsx);
                i = closeInfo && closeInfo.closeEnd <= endIdx ? closeInfo.closeEnd : endIdx;
                if (jsxStack.length > 0) proseStart = i;
                continue;
              }
              if (isRawHtmlTag(tagObj, "style", jsRawCaseSens)) {
                const isScssTag = RAW_TAG_SCSS_RE.test(rawTagLang(s.slice(tagObj.start, tagObj.end)));
                const closeInfo = findStyleCloseRaw(s, tagObj.end, isScssTag);
                i = closeInfo && closeInfo.closeEnd <= endIdx ? closeInfo.closeEnd : endIdx;
                if (jsxStack.length > 0) proseStart = i;
                continue;
              }
              jsxStack.push(tagObj.tag);
            }
            i = tagObj.end;
            if (jsxStack.length > 0) proseStart = i;
            continue;
          }
        }
        i++;
        continue;
      }

      if (ch === "/" && next === "*") {
        const ce = s.indexOf("*/", i + 2);
        i = ce === -1 || ce + 2 > endIdx ? endIdx : ce + 2;
        continue;
      }
      if (ch === "/" && next === "/") {
        const nl = s.indexOf("\n", i + 2);
        i = nl === -1 || nl + 1 > endIdx ? endIdx : nl + 1;
        continue;
      }
      const reEnd = skipJsRegexInExpr(s, i, lastSig, startIdx, true, allowJsx, { closeParenCtrl });
      if (reEnd !== -1 && reEnd <= endIdx) {
        i = reEnd;
        lastSig = "/";
        continue;
      }
      if (ch === '"' || ch === "'") {
        let k = i + 1;
        let closed = false;
        while (k < endIdx) {
          if (s[k] === "\\" && k + 1 < endIdx) {
            k += quotedEscLen(s, k, endIdx);
            continue;
          }
          if (s[k] === "\n") break;
          if (s[k] === ch) {
            closed = true;
            k++;
            break;
          }
          k++;
        }
        if (closed) {
          jsStringSpans.push([i, k]);
          lastSig = ch;
          i = k;
          continue;
        }
      }
      if (ch === "`" && canStartJsTemplateLiteral(s, i, s.slice(Math.max(startIdx, i - 4096), i), false, allowJsx)) {
        let tk = i + 1;
        let segS = i;
        while (tk < endIdx) {
          if (s[tk] === "\\" && tk + 1 < endIdx) {
            tk += 2;
            continue;
          }
          if (s[tk] === "$" && tk + 1 < endIdx && s[tk + 1] === "{") {
            const be = findBalancedDelimEndSimple(s, tk + 1, "{", "}", allowJsx);
            if (be === -1 || be >= endIdx) {
              tk = endIdx;
              break;
            }
            jsStringSpans.push([segS, tk]);
            scanJsRange(tk + 2, be, "{", allowJsx);
            tk = be + 1;
            segS = tk;
            continue;
          }
          if (s[tk] === "`") {
            tk++;
            jsStringSpans.push([segS, tk]);
            break;
          }
          tk++;
        }
        lastSig = "`";
        i = tk;
        continue;
      }
      if (allowJsx && ch === "<") {
        if (isJsxStartAllowedAt(s, i, lastSig, startIdx)) {
          const tagObj = parseMarkupOpenTagCore(s, i, allowJsx, false, { fullSrc: s, fullOffset: 0, minOffset: startIdx });
          if (tagObj && tagObj.end <= endIdx) {
            openTags.push(tagObj);
            for (const ex of tagObj.exprSpans) {
              scanJsRange(ex.innerStart, ex.innerEnd, "{", allowJsx);
            }
            const isVoidHtml = /^[a-z]/.test(s[i + 1] || "") && VOID_HTML_TAGS.has(tagObj.tag);
            if (!tagObj.selfClosing && !isVoidHtml) {
              const jsRawCaseSens = allowJsx || braceExprs || mustacheExprs;
              if (isRawHtmlTag(tagObj, "script", jsRawCaseSens)) {
                const allowScriptJsx = RAW_TAG_JSX_RE.test(rawTagLang(s.slice(tagObj.start, tagObj.end)));
                const closeInfo = findScriptCloseRaw(s, tagObj.end, allowScriptJsx);
                const scrEnd = closeInfo && closeInfo.closeStart <= endIdx ? closeInfo.closeStart : endIdx;
                scanJsRange(tagObj.end, scrEnd, "", allowScriptJsx);
                i = closeInfo && closeInfo.closeEnd <= endIdx ? closeInfo.closeEnd : endIdx;
                lastSig = ">";
                continue;
              }
              if (isRawHtmlTag(tagObj, "style", jsRawCaseSens)) {
                const isScssTag = RAW_TAG_SCSS_RE.test(rawTagLang(s.slice(tagObj.start, tagObj.end)));
                const closeInfo = findStyleCloseRaw(s, tagObj.end, isScssTag);
                i = closeInfo && closeInfo.closeEnd <= endIdx ? closeInfo.closeEnd : endIdx;
                lastSig = ">";
                continue;
              }
              jsxStack.push(tagObj.tag);
              proseStart = tagObj.end;
            } else {
              lastSig = ">";
            }
            i = tagObj.end;
            continue;
          }
        }
      }
      if (ch === "(") {
        parenStack.push(classifyCtrlParenAt(s, i, startIdx, allowJsx, true));
        lastSig = "(";
      } else if (ch === ")") {
        const pCode = parenStack.length > 0 ? parenStack.pop() : 0;
        closeParenCtrl.set(i, pCode !== 0);
        lastSig = pCode === 1 ? "control)" : ")";
      } else if (!/\s/.test(ch)) {
        lastSig = ch === ">" && i > startIdx && s[i - 1] === "=" ? "=>" : ch;
      }
      i++;
    }
    flushProse(endIdx);
    jsRangeDepth--;
  };

  if (isMarkupSfc) {
    let i = 0;
    let textStart = 0;
    const flushText = (endPos) => {
      if (textStart !== -1 && endPos > textStart) proseSpans.push([textStart, endPos]);
      textStart = -1;
    };
    if (isAstroPath || !fp) {
      const fmOpenM = /^(?:\uFEFF)?[ \t\r\n]*---(?=[ \t]*(?:\r?\n|$))/.exec(s);
      if (fmOpenM) {
        const afterOpenLine = s.indexOf("\n", fmOpenM[0].length);
        if (afterOpenLine !== -1) {
          const fmClose = findAstroFrontmatterEnd(s, afterOpenLine + 1);
          if (fmClose) {
            scanJsRange(afterOpenLine + 1, fmClose.lineEnd, "", false);
            i = fmClose.fenceEnd;
            textStart = i;
          }
        }
      }
    }
    while (i < s.length) {
      if (s.startsWith("<!--", i)) {
        flushText(i);
        const end = htmlCommentCloseAt(s, i);
        i = end === -1 ? s.length : end + 3;
        textStart = i;
        continue;
      }
      if (mustacheExprs && s.startsWith("{{", i)) {
        const be = findBalancedDelimEndSimple(s, i, "{", "}", false, true);
        if (be !== -1) {
          flushText(i);
          const innerEnd = s[be - 1] === "}" ? be - 1 : be;
          scanJsRange(i + 2, innerEnd, "{", false);
          i = be + 1;
          textStart = i;
          continue;
        }
      }
      if (braceExprs && s[i] === "{") {
        const be = findBalancedDelimEndSimple(s, i, "{", "}", true, true);
        if (be !== -1) {
          flushText(i);
          jsxChildBraceStarts.add(i);
          scanJsRange(i + 1, be, "{", true);
          i = be + 1;
          textStart = i;
          continue;
        }
      }
      if (s[i] === "<") {
        if (s.startsWith("<!", i)) {
          const dm = /^<![A-Za-z][^>]*>/.exec(s.slice(i, i + 256));
          if (dm) {
            flushText(i);
            i += dm[0].length;
            textStart = i;
            continue;
          }
        }
        if (s[i + 1] === "/") {
          const cm = /^<\/[A-Za-z][A-Za-z0-9_.:-]*\s*>/.exec(s.slice(i, i + 80));
          if (cm) {
            flushText(i);
            i += cm[0].length;
            textStart = i;
            continue;
          }
        }
        // Svelte ends an unquoted attribute value at "/>" (`<Comp prop=foo/>` closes itself).
        const tagObj = parseMarkupOpenTagCore(s, i, braceExprs, true, isSveltePath ? { svelte: true } : null);
        if (tagObj) {
          flushText(i);
          openTags.push(tagObj);
          for (const ex of tagObj.exprSpans) {
            scanJsRange(ex.innerStart, ex.innerEnd, "{", braceExprs);
          }
          const sfcCaseSens = Boolean(braceExprs || mustacheExprs);
          if (!tagObj.selfClosing && isRawHtmlTag(tagObj, "script", sfcCaseSens)) {
            const allowScriptJsx = RAW_TAG_JSX_RE.test(rawTagLang(s.slice(tagObj.start, tagObj.end)));
            const closeInfo = findScriptCloseRaw(s, tagObj.end, allowScriptJsx);
            if (closeInfo) {
              scanJsRange(tagObj.end, closeInfo.closeStart, "", allowScriptJsx);
              i = closeInfo.closeEnd;
            } else {
              scanJsRange(tagObj.end, s.length, "", allowScriptJsx);
              i = s.length;
            }
          } else if (!tagObj.selfClosing && isRawHtmlTag(tagObj, "style", sfcCaseSens)) {
            const isScssTag = RAW_TAG_SCSS_RE.test(rawTagLang(s.slice(tagObj.start, tagObj.end)));
            const closeInfo = findStyleCloseRaw(s, tagObj.end, isScssTag, false);
            i = closeInfo ? closeInfo.closeEnd : tagObj.end;
          } else if (!tagObj.selfClosing && isRcdataHtmlTag(tagObj, sfcCaseSens)) {
            const closeInfo = findRcdataCloseRaw(s, tagObj.end, tagObj.tag);
            if (closeInfo) {
              if (closeInfo.closeStart > tagObj.end) proseSpans.push([tagObj.end, closeInfo.closeStart]);
              i = closeInfo.closeEnd;
            } else {
              if (s.length > tagObj.end) proseSpans.push([tagObj.end, s.length]);
              i = s.length;
            }
          } else {
            i = tagObj.end;
          }
          textStart = i;
          continue;
        }
      }
      i++;
    }
    flushText(s.length);
  } else {
    scanJsRange(0, s.length, "", allowJsxDefault);
  }

  return { openTags, proseSpans, jsStringSpans, jsxChildBraceStarts };
}

export function maskMarkupProsePreservingLines(src, options = {}) {
  const s = String(src || "");
  const ctx = options.markupCtx || scanMarkupContexts(s, options);
  if (ctx.proseSpans.length === 0) return s;
  const chars = s.split("");
  for (const [ps, pe] of ctx.proseSpans) {
    maskRangePreservingLines(chars, ps, pe);
  }
  return chars.join("");
}

/**
 * Mask markup text nodes plus documentation/non-styling JS string literals
 * (preserving standalone color literals like "#ff00aa" unless inside non-styling attributes).
 */
export function maskProseAndDocStringsPreservingLines(src, options = {}) {
  const s = String(src || "");
  const sForCtx = options.markupCtx ? s : stripCommentsPreservingLines(s, options);
  const ctx = options.markupCtx || scanMarkupContexts(sForCtx, options);
  const chars = s.split("");
  for (const [ps, pe] of ctx.proseSpans) {
    maskRangePreservingLines(chars, ps, pe);
  }
  const excludeMerged = mergeSortedSpans(Array.isArray(options.excludeSpans) ? options.excludeSpans : []);
  const DOC_ATTR_RE = /^(?:title|alt|placeholder|aria-label|aria-description|aria-placeholder|aria-valuetext|label|helpertext|description|tooltip|summary|caption)$/i;
  const STYLE_OR_CLASS_ATTR_RE = /^(?:class(?:Name|:list)?|:class|v-bind:class|style|sx|:style|v-bind:style)$/i;
  const matchAttrNameBeforeEq = (srcStr, minBound, pos) => {
    let k = pos - 1;
    while (k >= minBound && /\s/.test(srcStr[k])) k--;
    if (k < minBound || srcStr[k] !== "=") return null;
    k--;
    while (k >= minBound && /\s/.test(srcStr[k])) k--;
    const nameEnd = k + 1;
    while (k >= minBound && /[A-Za-z0-9_:-]/.test(srcStr[k])) k--;
    const nameStart = k + 1;
    return nameStart < nameEnd ? srcStr.slice(nameStart, nameEnd) : null;
  };
  for (const tag of ctx.openTags) {
    for (const [as, ae] of tag.attrValueSpans) {
      if (hasSortedSpanAt(excludeMerged, as)) continue;
      const attrName = matchAttrNameBeforeEq(sForCtx, tag.start, as);
      if (attrName && DOC_ATTR_RE.test(attrName)) {
        maskRangePreservingLines(chars, as, ae);
      }
    }
  }
  const classifyAttrExpr = (ss) => {
    const hit = findInnermostOpenTagAt(ctx, ss);
    if (!hit) return "other";
    let bestSpanLen = Infinity;
    let bestRole = "other";
    const checkTag = (tag) => {
      const ex = findEnclosingExprSpan(tag.exprSpans, ss, true);
      if (!ex) return;
      const spanLen = ex.innerEnd - ex.innerStart;
      if (spanLen < bestSpanLen) {
        bestSpanLen = spanLen;
        const attrName = matchAttrNameBeforeEq(sForCtx, tag.start, ex.start);
        if (attrName) {
          if (DOC_ATTR_RE.test(attrName)) bestRole = "doc-attr";
          else if (STYLE_OR_CLASS_ATTR_RE.test(attrName)) bestRole = "style-attr";
          else bestRole = "other";
        } else {
          bestRole = "other";
        }
      }
    };
    const { cache, k } = hit;
    if (!cache.partialOverlap && k !== -1) {
      let cur = k;
      while (cur !== -1) {
        checkTag(cache.sorted[cur]);
        cur = cache.parent[cur];
      }
    } else {
      for (const t of cache.sorted) {
        if (ss > t.start && ss < t.end) checkTag(t);
      }
    }
    return bestRole;
  };
  for (const [ss, se] of ctx.jsStringSpans) {
    if (hasSortedSpanAt(excludeMerged, ss)) continue;
    const attrRole = classifyAttrExpr(ss);
    if (attrRole === "style-attr") continue;
    if (attrRole === "doc-attr") {
      maskRangePreservingLines(chars, ss, se);
      continue;
    }
    const rawLit = s.slice(ss, se);
    const inner = (rawLit.startsWith('"') || rawLit.startsWith("'") || rawLit.startsWith("`")) && rawLit.length >= 2 && rawLit.endsWith(rawLit[0])
      ? rawLit.slice(1, -1)
      : rawLit.replace(/^["'`]/, "");
    const hasHtmlTag = /<[A-Za-z][A-Za-z0-9_.:-]*(?:\s|\/?>)|<\/[A-Za-z][A-Za-z0-9_.:-]*\s*>/.test(inner);
    const hasAttrSnippet = /(?:^|[\s(>])(?:class(?:Name)?|style(?::--[a-z0-9_-]+)?)\s*=\s*["'{]/i.test(inner);
    const hasProseMarker =
      /\b(?:Issue|Order|Ticket|Bug|Step|Note|Example|Avoid|Instead|Warning|Error|Deprecated|Use)\b\s+(?:#\d+|[a-zA-Z0-9_-]*[\[:#])/i.test(inner) ||
      /^\s*(?:Example|Note|Tip|Warning|Avoid|Instead|Deprecated)\s*:/i.test(inner) ||
      /(?:^|\s)(?:Do\s+not|Don't|Never)\s+[a-z]/i.test(inner) ||
      /\b(?:use|avoid|prefer|instead\s+of|example|note|warning|deprecated)\b[\s:]+(?:var\(--|[a-z0-9-]+-\(--|style:--)/i.test(inner) ||
      /(?:^|\s)[A-Z][a-z]{2,}\s+(?:is|are|was|the|a|an|for|to|of|with|on|in|and|or)\b/.test(inner);
    if (hasHtmlTag || hasAttrSnippet || hasProseMarker) {
      maskRangePreservingLines(chars, ss, se);
    }
  }
  return chars.join("");
}

/**
 * Mask custom property declarations inside `@theme`, `@property`, `:root`, `:host`,
 * `[data-theme]`, `.dark`, `.light` token blocks while keeping regular declarations
 * (`color: ... !important`, `padding: 13px`) visible outside `@theme`/`@property`.
 */
export function stripTokenBlocksPreservingLines(cssText) {
  const cleaned = stripCommentsPreservingLines(cssText, { allowJsx: false, isCssOnly: true });
  const out = [];
  let idx = 0;
  const skipStack = [];
  let curHeader = "";
  let quote = null;
  let interpDepth = 0;
  let inCustomPropDecl = false;
  let varParenDepth = 0;
  let stmtOutStart = 0;
  // A brace inside an unquoted `url(/api?a={)` opens no block.
  const urlMasked = /url\(/i.test(cleaned) ? maskCssUrlsPreservingLines(cleaned) : cleaned;
  const topMode = () => (skipStack.length > 0 ? skipStack[skipStack.length - 1].mode : "none");
  const isBlanking = () => {
    const mode = topMode();
    return mode === "all" || (mode === "vars-only" && inCustomPropDecl);
  };
  const blankRangeInOut = (fromIdx) => {
    for (let k = fromIdx; k < out.length; k++) {
      if (out[k] !== "\n") out[k] = " ";
    }
  };
  const resetStmt = (nextStart = out.length) => {
    curHeader = "";
    inCustomPropDecl = false;
    varParenDepth = 0;
    stmtOutStart = nextStart;
  };

  while (idx < cleaned.length) {
    const ch = cleaned[idx];
    if (quote) {
      if (ch === "\\" && idx + 1 < cleaned.length) {
        const escLen = quotedEscLen(cleaned, idx, cleaned.length);
        for (let ek = 0; ek < escLen; ek++) {
          const ec = cleaned[idx + ek];
          out.push(isBlanking() && ec !== "\n" ? " " : ec);
          curHeader += ec;
        }
        idx += escLen;
        continue;
      }
      out.push(isBlanking() && ch !== "\n" ? " " : ch);
      curHeader += ch;
      if (ch === quote || ch === "\n") {
        quote = null;
      }
      idx++;
      continue;
    }
    if (ch === "\\" && idx + 1 < cleaned.length) {
      const nextCh = cleaned[idx + 1];
      out.push(isBlanking() && ch !== "\n" ? " " : ch);
      out.push(isBlanking() && nextCh !== "\n" ? " " : nextCh);
      curHeader += ch + nextCh;
      idx += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out.push(isBlanking() ? " " : ch);
      curHeader += ch;
      idx++;
      continue;
    }
    if (ch === "#" && cleaned[idx + 1] === "{") {
      interpDepth++;
      out.push(isBlanking() ? "  " : "#{");
      curHeader += "#{";
      idx += 2;
      continue;
    }
    if (interpDepth > 0) {
      if (ch === "{") interpDepth++;
      else if (ch === "}") interpDepth--;
      out.push(isBlanking() && ch !== "\n" ? " " : ch);
      curHeader += ch;
      idx++;
      continue;
    }
    if (urlMasked[idx] === "{") {
      const hdr = curHeader.trim();
      const topFrame = skipStack.length > 0 ? skipStack[skipStack.length - 1] : null;
      const parentMode = topFrame ? topFrame.mode : "none";
      const parentKeepNested = Boolean(topFrame?.keepNestedAll);
      let nextMode = parentMode;
      let nextKeepNested = parentKeepNested;
      if (isTokenDefinitionHeader(hdr)) {
        if (/^@(?:theme|property)\b/i.test(hdr)) {
          nextMode = "all";
          nextKeepNested = true;
        } else {
          nextMode = "vars-only";
        }
      } else if (parentMode === "vars-only" && isNestedTokenModifierHeader(hdr)) {
        nextMode = "vars-only";
      } else if (!parentKeepNested && !/^@(?:media|supports|layer|container|document|scope)\b/i.test(hdr)) {
        nextMode = "none";
      }
      skipStack.push({ mode: nextMode, keepNestedAll: nextKeepNested });
      out.push(ch);
      resetStmt(out.length);
    } else if (urlMasked[idx] === "}") {
      skipStack.pop();
      out.push(ch);
      resetStmt(out.length);
    } else if (inCustomPropDecl) {
      if (ch === "(") varParenDepth++;
      else if (ch === ")") varParenDepth = Math.max(0, varParenDepth - 1);
      if (ch === ";" && varParenDepth === 0) {
        out.push(" ");
        resetStmt(out.length);
      } else {
        out.push(ch === "\n" ? "\n" : " ");
      }
    } else if (topMode() === "vars-only" && ch === ":" && cleaned[idx + 1] !== ":" && /^--[a-zA-Z0-9_-]+$/.test(curHeader.trim())) {
      blankRangeInOut(stmtOutStart);
      inCustomPropDecl = true;
      varParenDepth = 0;
      out.push(" ");
    } else {
      if (isBlanking() && ch !== "\n") out.push(" ");
      else out.push(ch);
      if (ch === ";") {
        resetStmt(out.length);
      } else {
        curHeader += ch;
      }
    }
    idx++;
  }
  return out.join("");
}

export function escMdInline(v) {
  return escCtl(String(v ?? "").replace(/[\r\n]+/g, " "));
}

export function escMdCell(v) {
  return escCtl(
    String(v ?? "")
      .replace(/[\r\n]+/g, " ")
      .replace(/\\/g, "\\\\")
      .replace(/\|/g, "\\|")
  );
}

/** Escape untrusted prose inside Markdown table cells (GitHub PR comments) to neutralize HTML, links/images, backticks, and @mentions. */
export function escMdProseCell(v) {
  return escMdCell(v)
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\[/g, "&#91;")
    .replace(/\]/g, "&#93;")
    .replace(/`/g, "&#96;")
    .replace(/@/g, "&#64;");
}

/** Escape untrusted prose outside Markdown tables to neutralize HTML, links/images, backticks, and @mentions. */
export function escMdProseInline(v) {
  return escMdInline(v)
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\[/g, "&#91;")
    .replace(/\]/g, "&#93;")
    .replace(/`/g, "&#96;")
    .replace(/@/g, "&#64;");
}

export function formatMdCodeSpan(raw, inTableCell = false) {
  let s = escMdInline(raw);
  if (s === "") return "—";
  if (inTableCell) {
    s = s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
  }
  let maxRun = 0;
  for (const m of s.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  const needsPad =
    s.startsWith("`") ||
    s.endsWith("`") ||
    (s.length > 0 && s.startsWith(" ") && s.endsWith(" ") && /[^ ]/.test(s));
  return needsPad ? `${fence} ${s} ${fence}` : `${fence}${s}${fence}`;
}

// C2: callers ask once per finding/rule, so counting newlines from offset 0 each time was quadratic on big files.
// Large texts get a newline-offset index (kept for the last few texts) and a binary search.
const LINE_INDEX_CACHE = new Map();
export function offsetToLineAndColumn(text, offset) {
  const s = typeof text === "string" ? text : String(text || "");
  const limit = Math.max(0, Math.min(offset, s.length));
  if (limit === 0) return { line: 1, column: 1 };
  if (s.length < 8192) {
    let line = 1;
    let lastNl = -1;
    for (let i = 0; i < limit; i++) {
      if (s.charCodeAt(i) === 10) {
        line++;
        lastNl = i;
      }
    }
    return { line, column: limit - lastNl };
  }
  let nl = LINE_INDEX_CACHE.get(s);
  if (!nl) {
    const offs = [];
    for (let i = s.indexOf("\n"); i !== -1; i = s.indexOf("\n", i + 1)) offs.push(i);
    nl = Int32Array.from(offs);
    if (LINE_INDEX_CACHE.size >= 6) LINE_INDEX_CACHE.clear();
    LINE_INDEX_CACHE.set(s, nl);
  }
  // number of newlines at an offset < limit
  let lo = 0;
  let hi = nl.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (nl[mid] < limit) lo = mid + 1;
    else hi = mid;
  }
  const line = lo + 1;
  const lineStart = lo > 0 ? nl[lo - 1] + 1 : 0;
  return { line, column: limit - lineStart + 1 };
}

export function offsetToLine(text, offset) {
  return offsetToLineAndColumn(text, offset).line;
}

export const FILLER_REASON_WORD_RE = /^(?:please|pls|now|soon|asap|just|this|that|it|is|for|me|we|us|i|to|be|the|a|an|will|here|and|or|so|bc|cause|stuff|thing|things)$/i;
export function isBoilerplateReason(reason) {
  const trimmed = String(reason || "").trim();
  if (trimmed.length < 12) return true;
  if (BOILERPLATE_REASON_RE.test(trimmed)) return true;
  // R-06: "TODO fix later please" (every word is boilerplate or filler) and "xxxxxxxxxxxxxxxx" (no real words) are not reasons.
  const words = trimmed.split(/[^\p{L}\p{N}/]+/u).filter(Boolean);
  if (words.every((w) => BOILERPLATE_REASON_RE.test(w) || FILLER_REASON_WORD_RE.test(w))) return true;
  return new Set(trimmed.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")).size < 4;
}

export function parseInlineIgnores(raw, options = {}) {
  const s = String(raw || "");
  const filePathStr = String(options?.filePath || "");
  const hasScriptJsxTag = hasJsxScriptTag(s);
  const allowJsxBraces =
    (!/\.(?:css|scss|sass|less|html?|vue)$/i.test(filePathStr) ||
      (/\.(?:vue|html?)$/i.test(filePathStr) && hasScriptJsxTag)) &&
    !isNonJsxTypeScriptPath(filePathStr);
  const directives = [];
  const lowerFp = filePathStr.toLowerCase();
  const isCssOnlyFile = /\.(?:css|scss|sass|less|pcss|postcss)$/i.test(lowerFp);
  const sfcScanOpts = /\.(?:html?|htm)$/i.test(lowerFp)
    ? { isMarkupSfc: true, braceExprs: false, filePath: filePathStr }
    : /\.vue$/i.test(lowerFp)
    ? { isMarkupSfc: true, braceExprs: false, mustacheExprs: true, filePath: filePathStr }
    : /\.(?:svelte|astro)$/i.test(lowerFp)
    ? { isMarkupSfc: true, braceExprs: true, filePath: filePathStr }
    : isCssOnlyFile
    ? { allowJsx: false, filePath: filePathStr }
    : {
        ...(options?.isMarkupSfc !== undefined ? { isMarkupSfc: Boolean(options.isMarkupSfc) } : {}),
        ...(options?.braceExprs !== undefined ? { braceExprs: Boolean(options.braceExprs) } : {}),
        ...(options?.mustacheExprs !== undefined ? { mustacheExprs: Boolean(options.mustacheExprs) } : {}),
        ...(options?.allowJsx !== undefined ? { allowJsx: Boolean(options.allowJsx) } : {}),
        filePath: filePathStr,
      };
  const { cleaned, tokens } = scanCommentsPreservingLines(s, true, false, sfcScanOpts);
  const allTokens = [...(tokens || [])];
  const seenStarts = new Set(allTokens.map((t) => t.start));
  const cleanChars = cleaned.split("");
  const parsedMarkupCtx = isCssOnlyFile ? null : (options?.markupCtx || scanMarkupContexts(cleaned, sfcScanOpts));
  const tplRanges = isCssOnlyFile
    ? []
    : [...findCssInJsTemplateRanges(cleaned, parsedMarkupCtx, sfcScanOpts), ...findStyleJsxTemplateRanges(cleaned, parsedMarkupCtx, sfcScanOpts)];
  const seenTplStarts = new Set(tplRanges.map((tr) => tr.contentStart));
  const cssStrRanges = [];
  const seenStrStarts = new Set();
  const addTplRange = (contentStart, contentEnd) => {
    if (contentEnd <= contentStart || seenTplStarts.has(contentStart)) return;
    seenTplStarts.add(contentStart);
    tplRanges.push({ contentStart, contentEnd });
  };
  const addStrRange = (start, end, { isSvelte = false, isJsString = false } = {}) => {
    if (end <= start || seenStrStarts.has(start)) return;
    seenStrStarts.add(start);
    cssStrRanges.push({ start, end, isSvelte, isJsString });
  };
  if (!isCssOnlyFile) {
    for (const sr of findStyleJsxCssStringSpans(cleaned, parsedMarkupCtx, sfcScanOpts)) {
      addStrRange(sr.start, sr.end, { isSvelte: false, isJsString: true });
    }
  }
  const collectCssStyleRangesInJsExpr = (exprSrc, exprStart, exprEnd, baseOffset = 0, allowJsxSub = allowJsxBraces) => {
    const scanSpan = (s0, e0, depth = 0) => {
      if (depth > 48) return;
      let k = s0;
      let lastSig = "";
      const parenStack = [];
      const findTrailingComp = (posAfter) =>
        /^[ \t\r\n]*(?:===?|!==?)/.test(exprSrc.slice(posAfter, Math.min(e0, posAfter + 16)));
      const findLeadingComp = (posBefore) =>
        /(?:===?|!==?)\s*$/.test(exprSrc.slice(Math.max(s0, posBefore - 12), posBefore));
      while (k < e0) {
        const ch = exprSrc[k];
        const reEnd = skipJsRegexInExpr(exprSrc, k, lastSig, s0, false, allowJsxSub);
        if (reEnd !== -1 && reEnd <= e0) {
          k = reEnd;
          lastSig = "/";
          continue;
        }
        if (allowJsxSub) {
          const jsxEnd = skipJsxElementIfAllowed(exprSrc, k, e0, lastSig, s0);
          if (jsxEnd !== -1) {
            k = jsxEnd;
            lastSig = ">";
            continue;
          }
        }
        if (ch === '"' || ch === "'") {
          let ek = k + 1;
          let closed = false;
          while (ek < e0) {
            if (exprSrc[ek] === "\\" && ek + 1 < e0) { ek += quotedEscLen(exprSrc, ek, e0); continue; }
            if (exprSrc[ek] === ch) { closed = true; break; }
            if (exprSrc[ek] === "\n") break;
            ek++;
          }
          if (closed) {
            const isObjKey =
              /^\s*:/.test(exprSrc.slice(ek + 1, Math.min(e0, ek + 9))) && isValidJsObjKeyPos(exprSrc, k);
            if (!isObjKey && !findLeadingComp(k) && !findTrailingComp(ek + 1)) {
              addStrRange(baseOffset + k + 1, baseOffset + ek, { isSvelte: false, isJsString: true });
            }
            k = ek + 1;
            lastSig = ch;
            continue;
          }
        } else if (ch === "`") {
          let ti = k + 1;
          let tEnd = -1;
          const exprSpans = [];
          while (ti < e0) {
            const tc = exprSrc[ti];
            if (tc === "\\" && ti + 1 < e0) { ti += quotedEscLen(exprSrc, ti, e0); continue; }
            if (tc === "$" && ti + 1 < e0 && exprSrc[ti + 1] === "{") {
              const eEnd = findBalancedDelimEndSimple(exprSrc, ti + 1, "{", "}", allowJsxSub);
              if (eEnd === -1 || eEnd >= e0) break;
              exprSpans.push([ti + 2, eEnd]);
              ti = eEnd + 1;
              continue;
            }
            if (tc === "`") { tEnd = ti; break; }
            ti++;
          }
          if (tEnd !== -1) {
            if (!findLeadingComp(k) && !findTrailingComp(tEnd + 1)) {
              addTplRange(baseOffset + k + 1, baseOffset + tEnd);
            }
            for (const [es, ee] of exprSpans) scanSpan(es, ee, depth + 1);
            k = tEnd + 1;
            lastSig = "`";
            continue;
          }
        } else if (ch === "{") {
          const endB = findBalancedDelimEndSimple(exprSrc, k, "{", "}", allowJsxSub);
          if (endB !== -1 && endB < e0) {
            const isBlock =
              lastSig === "=>" ||
              lastSig === ")" ||
              lastSig === "control)" ||
              /(?:^|[^\w$])(?:else|try|finally|do)\s*$/.test(exprSrc.slice(Math.max(s0, k - 16), k));
            // Intentionally skip JS object literals: style objects use real JS comments (scanned by
            // scanCommentsPreservingLines / scanJsCommentsInSpan) rather than spoofable CSS comments
            // inside property value strings (see R79 anti-spoof tests).
            if (isBlock) scanSpan(k + 1, endB, depth + 1);
            k = endB + 1;
            lastSig = "}";
            continue;
          }
        } else if (ch === "(") {
          parenStack.push(isCtrlParenAt(exprSrc, k, s0, allowJsxSub));
          lastSig = "(";
        } else if (ch === ")") {
          lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        } else if (ch === "=" && exprSrc[k + 1] === ">") {
          lastSig = "=>";
          k += 2;
          continue;
        } else if (!/\s/.test(ch)) {
          lastSig = ch;
        }
        k++;
      }
    };
    scanSpan(exprStart, exprEnd);
  };
  const scanJsCommentsInSpan = (absExprS, absExprE) => {
    if (absExprE <= absExprS) return null;
    const subScan = scanCommentsPreservingLines(cleaned.slice(absExprS, absExprE), true, false, { allowJsx: false });
    for (const subTok of subScan.tokens || []) {
      const absS = absExprS + subTok.start;
      const subEnd = typeof subTok.end === "number" ? subTok.end : subTok.start + subTok.text.length;
      const absE = absExprS + subEnd;
      if (!seenStarts.has(absS)) {
        seenStarts.add(absS);
        allTokens.push({ ...subTok, text: s.slice(absS, absE), start: absS, end: absE, scopeStart: absExprS, scopeEnd: absExprE });
      }
      maskRangePreservingLines(cleanChars, absS, absE);
    }
    return subScan;
  };
  if (parsedMarkupCtx) {
    const proseMerged = mergeSortedSpans(parsedMarkupCtx.proseSpans);
    const jsStrMerged = mergeSortedSpans(parsedMarkupCtx.jsStringSpans);
    const rawStyleSpans = findRawNonJsxStyleSpans(cleaned, parsedMarkupCtx, sfcScanOpts);
    const rawStyleMerged = mergeSortedSpans(rawStyleSpans);
    const openTagAttrMerged = mergeSortedSpans(parsedMarkupCtx.openTags.flatMap((t) => t.attrValueSpans || []));
    for (const m of cleaned.matchAll(/(?<![a-zA-Z0-9_$.])(?:styled\b|\bcss\b|\bcreateGlobalStyle\b|\bkeyframes\b)\s*/g)) {
      if (
        hasSortedSpanAt(proseMerged, m.index) ||
        hasSortedSpanAt(jsStrMerged, m.index) ||
        hasSortedSpanAt(rawStyleMerged, m.index) ||
        hasSortedSpanAt(openTagAttrMerged, m.index)
      ) {
        continue;
      }
      const isBareHelper = !/^styled(?:\s|$)/.test(m[0]);
      if (isBareHelper && /\bfunction\s*\*?\s*$/.test(cleaned.slice(Math.max(0, m.index - 24), m.index))) continue;
      let cur = m.index + m[0].length;
      if (!isBareHelper) {
        const gPre = skipTsGenericArgsInSrc(cleaned, cur);
        if (!gPre.ok) continue;
        cur = gPre.cur;
        if (cleaned[cur] === ".") {
          const memM = /^\.\s*[a-zA-Z0-9_$]+\b\s*/.exec(cleaned.slice(cur, cur + 128));
          if (!memM) continue;
          cur += memM[0].length;
        } else if (cleaned[cur] === "[") {
          const brkM = /^\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\]\s*/.exec(cleaned.slice(cur, cur + 128));
          if (!brkM) continue;
          cur += brkM[0].length;
        } else if (cleaned[cur] === "(") {
          const endP = findBalancedDelimEndSimple(cleaned, cur, "(", ")", allowJsxBraces);
          if (endP === -1) continue;
          cur = endP + 1;
          while (cur < cleaned.length && /\s/.test(cleaned[cur])) cur++;
        } else {
          continue;
        }
      }
      while (cur < cleaned.length) {
        const gInter = skipTsGenericArgsInSrc(cleaned, cur);
        if (!gInter.ok) { cur = -1; break; }
        cur = gInter.cur;
        const chainM = /^\s*\.(?:attrs|withConfig)\b\s*/.exec(cleaned.slice(cur, cur + 64));
        if (!chainM) break;
        const isAttrsChain = /^\s*\.attrs\b/.test(chainM[0]);
        cur += chainM[0].length;
        const gC = skipTsGenericArgsInSrc(cleaned, cur);
        if (!gC.ok) { cur = -1; break; }
        cur = gC.cur;
        if (cleaned[cur] === "(") {
          const endC = findBalancedDelimEndSimple(cleaned, cur, "(", ")", allowJsxBraces);
          if (endC === -1) { cur = -1; break; }
          if (isAttrsChain) {
            for (const [vs, ve] of extractStyledAttrsStyleValueSpans(cleaned, cur + 1, endC, allowJsxBraces)) {
              collectCssStyleRangesInJsExpr(cleaned, vs, ve, 0);
            }
          }
          cur = endC + 1;
          while (cur < cleaned.length && /\s/.test(cleaned[cur])) cur++;
        }
      }
      if (cur === -1) continue;
      const gT = skipTsGenericArgsInSrc(cleaned, cur);
      if (!gT.ok) continue;
      cur = gT.cur;
      if (cleaned[cur] === "(") {
        const endObjCall = findBalancedDelimEndSimple(cleaned, cur, "(", ")", allowJsxBraces);
        if (endObjCall !== -1 && !(isBareHelper && isNonCallHelperDecl(cleaned, m.index, cur, endObjCall))) {
          collectCssStyleRangesInJsExpr(cleaned, cur + 1, endObjCall, 0);
        }
      }
    }
    const isHtmlOrVue = /\.(?:html?|htm|vue)$/i.test(lowerFp);
    const isVueFile = /\.vue$/i.test(lowerFp) || Boolean(sfcScanOpts.mustacheExprs);
    const isSvelteFile =
      /\.svelte$/i.test(lowerFp) || (Boolean(sfcScanOpts.isMarkupSfc) && Boolean(sfcScanOpts.braceExprs) && !/\.astro$/i.test(lowerFp));
    const styleAttrRe = isHtmlOrVue
      ? /(?<=[\s}"'/])style\s*=\s*/gi
      : isSvelteFile
      ? /(?<=[\s}"'/])style(?::[a-zA-Z0-9_-]+(?:\|important)?)?\s*=\s*/g
      : /(?<=[\s}"'/])style\s*=\s*/g;
    const rawCssAttrRe = /(?<=[\s}"'/])css\s*=\s*/g;
    const bracedStyleAttrRe = /(?<=[\s}"'/])(?:style(?::(?:--[a-zA-Z0-9_-]+|[a-z][a-z0-9-]*)(?:\|important)?)?|sx|css)\s*=\s*\{/gi;
    const vueBoundStyleAttrRe = /(?<=[\s}"'/])(?::|v-bind:)style\s*=\s*/gi;
    const vueBoundClassAttrRe = /(?<=[\s}"'/])(?::|v-bind:)class\s*=\s*/gi;
    for (const tag of parsedMarkupCtx.openTags) {
      const tagSlice = cleaned.slice(tag.start, tag.end);
      const tagAttrMerged = mergeSortedSpans(tag.attrValueSpans);
      const tagExprMerged = mergeSortedSpans((tag.exprSpans || []).map((ex) => [ex.start, ex.end]));
      const tagAttrByStart = new Map((tag.attrValueSpans || []).map((sp) => [sp[0], sp]));
      const inTagSub = (absIdx) => hasSortedSpanAt(tagAttrMerged, absIdx) || hasSortedSpanAt(tagExprMerged, absIdx);
      for (const am of tagSlice.matchAll(styleAttrRe)) {
        const absIdx = tag.start + am.index;
        if (inTagSub(absIdx)) continue;
        const valPos = absIdx + am[0].length;
        const sp = tagAttrByStart.get(valPos);
        if (!sp || sp[1] - sp[0] < 2) continue;
        const qCh = cleaned[sp[0]];
        if (qCh !== '"' && qCh !== "'") continue;
        addStrRange(sp[0] + 1, sp[1] - 1, { isSvelte: isSvelteFile, isJsString: false });
      }
      for (const cm of tagSlice.matchAll(rawCssAttrRe)) {
        const absIdx = tag.start + cm.index;
        if (inTagSub(absIdx)) continue;
        const valPos = absIdx + cm[0].length;
        const sp = tagAttrByStart.get(valPos);
        if (!sp || sp[1] - sp[0] < 2) continue;
        const qCh = cleaned[sp[0]];
        if (qCh !== '"' && qCh !== "'") continue;
        addStrRange(sp[0] + 1, sp[1] - 1, { isSvelte: false, isJsString: false });
      }
      for (const bm of tagSlice.matchAll(bracedStyleAttrRe)) {
        const propHead = bm[0].slice(0, bm[0].search(/[\s=:]/));
        if (/^(?:style|sx|css)$/i.test(propHead) && propHead !== propHead.toLowerCase()) continue;
        const absIdx = tag.start + bm.index;
        if (inTagSub(absIdx)) continue;
        const openBrace = absIdx + bm[0].length - 1;
        const closeBrace = findBalancedDelimEndSimple(cleaned, openBrace, "{", "}", true);
        if (closeBrace !== -1) {
          collectCssStyleRangesInJsExpr(cleaned, openBrace + 1, closeBrace, 0);
        }
      }
      if (isVueFile) {
        const scanVueBoundExpr = (attrRe, scanCssExprs = false) => {
          for (const vm of tagSlice.matchAll(attrRe)) {
            const absIdx = tag.start + vm.index;
            if (inTagSub(absIdx)) continue;
            const valPos = absIdx + vm[0].length;
            const sp = tagAttrByStart.get(valPos);
            if (!sp || sp[1] - sp[0] < 2) continue;
            const qCh = cleaned[sp[0]];
            if (qCh !== '"' && qCh !== "'") continue;
            const aStart = sp[0] + 1;
            const aEnd = sp[1] - 1;
            const subScan = scanJsCommentsInSpan(aStart, aEnd);
            if (scanCssExprs && subScan) {
              collectCssStyleRangesInJsExpr(subScan.cleaned, 0, subScan.cleaned.length, aStart, false);
            }
          }
        };
        scanVueBoundExpr(vueBoundStyleAttrRe, true);
        scanVueBoundExpr(vueBoundClassAttrRe, false);
      }
      if (isSvelteFile) {
        const svelteClassAttrRe = /(?<=[\s}"'/])class\s*=\s*/g;
        for (const scm of tagSlice.matchAll(svelteClassAttrRe)) {
          const absIdx = tag.start + scm.index;
          if (inTagSub(absIdx)) continue;
          const valPos = absIdx + scm[0].length;
          const sp = tagAttrByStart.get(valPos);
          if (!sp || sp[1] - sp[0] < 2) continue;
          const qCh = cleaned[sp[0]];
          if (qCh !== '"' && qCh !== "'") continue;
          const aStart = sp[0] + 1;
          const aEnd = sp[1] - 1;
          const valSlice = cleaned.slice(aStart, aEnd);
          let p = 0;
          while (p < valSlice.length) {
            if (valSlice[p] === "{") {
              const eb = findBalancedDelimEndSimple(valSlice, p, "{", "}", true);
              if (eb !== -1 && eb < valSlice.length) {
                scanJsCommentsInSpan(aStart + p + 1, aStart + eb);
                p = eb + 1;
                continue;
              }
            }
            p++;
          }
        }
      }
    }
  }
  for (let trIdx = 0; trIdx < tplRanges.length; trIdx++) {
    const tr = tplRanges[trIdx];
    let p = tr.contentStart;
    let cssQ = null;
    let urlEnd = -1;
    while (p < tr.contentEnd) {
      const ch = cleaned[p];
      if (cssQ) {
        if (ch === "\\") {
          const esc = advanceTemplateEscapeInsideQuote(cleaned, p, tr.contentEnd, cssQ);
          p = esc.nextIdx;
          continue;
        }
        if (ch === "$" && cleaned[p + 1] === "{") {
          const endE = findBalancedDelimEndSimple(cleaned, p + 1, "{", "}", allowJsxBraces);
          if (endE !== -1 && endE < tr.contentEnd) {
            p = endE + 1;
            continue;
          }
        }
        if (ch === cssQ || ch === "\n") cssQ = null;
        p++;
        continue;
      }
      if (ch === "\\") {
        p = advanceTemplateEscapeOutsideQuote(cleaned, p, tr.contentEnd);
        continue;
      }
      if (ch === "$" && cleaned[p + 1] === "{") {
        const endE = findBalancedDelimEndSimple(cleaned, p + 1, "{", "}", allowJsxBraces);
        if (endE !== -1 && endE < tr.contentEnd) {
          collectCssStyleRangesInJsExpr(cleaned, p + 2, endE, 0, allowJsxBraces);
          p = endE + 1;
          continue;
        }
      }
      if (p >= urlEnd) {
        const uEnd = skipTemplateCssUnquotedUrl(cleaned, p, tr.contentStart, tr.contentEnd, allowJsxBraces);
        if (uEnd !== -1) {
          if (!cleaned.slice(p, uEnd).includes("${")) {
            p = uEnd;
            continue;
          }
          urlEnd = uEnd;
        }
      }
      if (ch === '"' || ch === "'") {
        cssQ = ch;
        p++;
        continue;
      }
      if (p >= urlEnd && ch === "/" && cleaned[p + 1] === "*") {
        const cStop = findTemplateBlockCommentEnd(cleaned, p, tr.contentEnd, false, allowJsxBraces);
        if (cStop !== -1) {
          if (!seenStarts.has(p)) {
            seenStarts.add(p);
            allTokens.push({ kind: "block", text: s.slice(p, cStop), start: p, end: cStop, scopeStart: tr.contentStart, scopeEnd: tr.contentEnd });
          }
          maskRangePreservingLines(cleanChars, p, cStop);
          p = cStop;
          continue;
        }
      }
      if (p >= urlEnd && isTemplateCssLineCommentStart(cleaned, p, tr.contentStart, tr.contentEnd)) {
        const cStop = findTemplateLineCommentEnd(cleaned, p, tr.contentEnd, false, allowJsxBraces);
        if (!seenStarts.has(p)) {
          seenStarts.add(p);
          allTokens.push({
            kind: "line",
            text: s.slice(p, cStop).replace(/\r$/, ""),
            start: p,
            end: cStop,
            scopeStart: tr.contentStart,
            scopeEnd: tr.contentEnd,
          });
        }
        maskRangePreservingLines(cleanChars, p, cStop);
        p = cStop;
        continue;
      }
      p++;
    }
  }
  for (const sr of cssStrRanges) {
    const aStart = sr.start;
    const aEnd = sr.end;
    const normRes = sr.isJsString
      ? normalizeJsCssQuoteEscapesWithMap(cleaned.slice(aStart, aEnd))
      : null;
    const workSlice = normRes ? normRes.text : cleaned.slice(aStart, aEnd);
    let p = 0;
    let cssQ = null;
    while (p < workSlice.length) {
      const ch = workSlice[p];
      if (cssQ) {
        if (ch === "\\" && p + 1 < workSlice.length) {
          p += quotedEscLen(workSlice, p, workSlice.length);
          continue;
        }
        if (ch === cssQ || ch === "\n") cssQ = null;
        p++;
        continue;
      }
      if (sr.isSvelte && ch === "{") {
        const eb = findBalancedDelimEndSimple(workSlice, p, "{", "}", true);
        if (eb !== -1 && eb < workSlice.length) {
          scanJsCommentsInSpan(aStart + p + 1, aStart + eb);
          p = eb + 1;
          continue;
        }
      }
      if (ch === '"' || ch === "'") {
        cssQ = ch;
        p++;
        continue;
      }
      if (ch === "/" && p + 1 < workSlice.length && workSlice[p + 1] === "*") {
        const ce = workSlice.indexOf("*/", p + 2);
        if (ce !== -1 && ce + 2 <= workSlice.length) {
          const cStop = ce + 2;
          const rawP = normRes?.rawStarts && normRes.rawStarts[p] != null ? normRes.rawStarts[p] : p;
          const rawStop =
            normRes?.rawEnds && cStop > 0 && normRes.rawEnds[cStop - 1] != null ? normRes.rawEnds[cStop - 1] : cStop;
          const absP = aStart + rawP;
          const absStop = aStart + rawStop;
          if (!seenStarts.has(absP)) {
            seenStarts.add(absP);
            allTokens.push({ kind: "block", text: workSlice.slice(p, cStop), start: absP, end: absStop, scopeStart: aStart, scopeEnd: aEnd });
          }
          maskRangePreservingLines(cleanChars, absP, absStop);
          p = cStop;
          continue;
        }
      }
      p++;
    }
  }
  allTokens.sort((a, b) => a.start - b.start);
  const cleanStr = cleanChars.join("");
  const jsxCleanChars = [...cleanChars];
  const singleLineContainers = [];
  const multiLineContainers = [];
  const tokenToMultiContainer = new Map();
  const multiContainerLineSet = new Set();
  const singleContainerLineSet = new Set();

  if (allowJsxBraces && allTokens.length > 0) {
    const nClean = cleanStr.length;
    const prevNonWs = new Int32Array(nClean);
    const nextNonWs = new Int32Array(nClean);
    let lastNw = -1;
    for (let i = 0; i < nClean; i++) {
      if (!/\s/.test(cleanStr[i])) lastNw = i;
      prevNonWs[i] = lastNw;
    }
    let nextNw = nClean;
    for (let i = nClean - 1; i >= 0; i--) {
      if (!/\s/.test(cleanStr[i])) nextNw = i;
      nextNonWs[i] = nextNw;
    }
    const seenPairs = new Set();
    for (const tok of allTokens) {
      if ((tok.kind !== "block" && tok.kind !== "line") || tok.scopeStart !== undefined) continue;
      const oPos = tok.start > 0 ? prevNonWs[tok.start - 1] : -1;
      const endOffsetTok = typeof tok.end === "number" ? tok.end : tok.start + tok.text.length;
      const cPos = endOffsetTok < nClean ? nextNonWs[endOffsetTok] : nClean;
      if (oPos < 0 || cPos >= nClean || cleanStr[oPos] !== "{" || cleanStr[cPos] !== "}") continue;
      const pairKey = `${oPos}:${cPos}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      let loT = 0;
      let hiT = allTokens.length;
      while (loT < hiT) {
        const midT = (loT + hiT) >>> 1;
        if (allTokens[midT].start <= oPos) loT = midT + 1;
        else hiT = midT;
      }
      const enclosed = [];
      for (let ti = loT; ti < allTokens.length; ti++) {
        const t = allTokens[ti];
        if (t.start >= cPos) break;
        const tEnd = typeof t.end === "number" ? t.end : t.start + t.text.length;
        if (tEnd <= cPos) enclosed.push(t);
      }
      if (enclosed.length === 0) continue;
      const openLineIdx = offsetToLine(s, oPos) - 1;
      const closeLineIdx = offsetToLine(s, cPos) - 1;
      const container = { openPos: oPos, closePos: cPos, openLineIdx, closeLineIdx, enclosed, isSingle: openLineIdx === closeLineIdx, validJsx: false, targetIdx: -1 };
      if (openLineIdx === closeLineIdx) {
        if (enclosed.every((t) => t.kind === "block")) singleLineContainers.push(container);
      } else {
        multiLineContainers.push(container);
      }
    }
  }

  const lineRanges = [];
  let lrStart = 0;
  for (let k = 0; k < s.length; k++) {
    if (s[k] === "\n") {
      const lineEnd = k > 0 && s[k - 1] === "\r" ? k - 1 : k;
      lineRanges.push({ start: lrStart, end: lineEnd });
      lrStart = k + 1;
    }
  }
  lineRanges.push({ start: lrStart, end: s.length });
  const liveLine = (idx) =>
    idx >= 0 && idx < lineRanges.length ? jsxCleanChars.slice(lineRanges[idx].start, lineRanges[idx].end).join("") : "";
  const sliceInScope = (scopeStart, scopeEnd, idx) => {
    if (idx < 0 || idx >= lineRanges.length) return "";
    const a = Math.max(lineRanges[idx].start, scopeStart);
    const b = Math.min(lineRanges[idx].end, scopeEnd);
    return a < b ? jsxCleanChars.slice(a, b).join("") : "";
  };
  const scopeBlankCache = new Map();
  const isScopeBlank = (scopeStart, scopeEnd, idx) => {
    if (idx < 0 || idx >= lineRanges.length) return true;
    const k = `${scopeStart}:${scopeEnd}:${idx}`;
    const cached = scopeBlankCache.get(k);
    if (cached !== undefined) return cached;
    const a = Math.max(lineRanges[idx].start, scopeStart);
    const b = Math.min(lineRanges[idx].end, scopeEnd);
    let blank = true;
    for (let p = a; p < b; p++) {
      if (!/\s/.test(jsxCleanChars[p])) {
        blank = false;
        break;
      }
    }
    scopeBlankCache.set(k, blank);
    return blank;
  };
  const scopeBareCache = new Map();
  const isScopeBare = (scopeStart, scopeEnd, idx) => {
    if (idx < 0 || idx >= lineRanges.length) return true;
    const k = `${scopeStart}:${scopeEnd}:${idx}`;
    const cached = scopeBareCache.get(k);
    if (cached !== undefined) return cached;
    const a = Math.max(lineRanges[idx].start, scopeStart);
    const b = Math.min(lineRanges[idx].end, scopeEnd);
    let bare = true;
    for (let p = a; p < b; p++) {
      const ch = jsxCleanChars[p];
      if (/\s/.test(ch) || ch === "{" || ch === "?" || ch === ":" || ch === "(") continue;
      if (ch === "&" && p + 1 < b && jsxCleanChars[p + 1] === "&") {
        p++;
        continue;
      }
      if (ch === "|" && p + 1 < b && jsxCleanChars[p + 1] === "|") {
        p++;
        continue;
      }
      bare = false;
      break;
    }
    scopeBareCache.set(k, bare);
    return bare;
  };

  const preJsxCleanLines = jsxCleanChars.join("").split(/\r?\n/);
  const blockRe = /^\/\*\s*dsaf-ignore\s+([a-z0-9/_-]+)(?:\s+--\s*([\s\S]*?))?\s*\*\/$/i;
  const htmlRe = /^<!--\s*dsaf-ignore\s+([a-z0-9/_-]+)(?:\s+--\s*([\s\S]*?))?\s*--!?>$/i;
  const lineRe = /^\/\/\s*dsaf-ignore\s+([a-z0-9/_-]+)(?:\s+--\s*([^\r\n]*?))?\s*$/i;
  const anyCommentLineSet = new Set();
  const scopeTokensByLine = new Map();
  const scopeLineHasToken = new Set();
  for (const tok of allTokens) {
    const endOffset = typeof tok.end === "number" ? tok.end : tok.start + tok.text.length;
    const ts = offsetToLine(s, tok.start) - 1;
    const te = offsetToLine(s, Math.max(tok.start, endOffset - 1)) - 1;
    for (let li = ts; li <= te; li++) {
      anyCommentLineSet.add(li);
      if (tok.scopeStart !== undefined) {
        let lst = scopeTokensByLine.get(li);
        if (!lst) {
          lst = [];
          scopeTokensByLine.set(li, lst);
        }
        lst.push(tok);
        scopeLineHasToken.add(`${tok.scopeStart}:${tok.scopeEnd}:${li}`);
      }
    }
  }
  const standaloneLineIndices = new Set();
  const isBareConnectorLine = (ln) => String(ln || "").replace(/&&|\|\||[{?:(]/g, "").trim().length === 0;
  const preBareCache = new Uint8Array(preJsxCleanLines.length);
  const isPreBare = (li) => {
    if (li < 0 || li >= preBareCache.length) return true;
    let v = preBareCache[li];
    if (v === 0) {
      v = isBareConnectorLine(preJsxCleanLines[li]) ? 1 : 2;
      preBareCache[li] = v;
    }
    return v === 1;
  };
  const parsedToks = [];
  const malformed = [];
  Object.defineProperty(directives, "malformed", { value: malformed }); // non-enumerable: callers compare the array itself

  for (const tok of allTokens) {
    const trimmed = tok.text.trim();
    const m = tok.kind === "block" ? blockRe.exec(trimmed) : tok.kind === "html" ? htmlRe.exec(trimmed) : lineRe.exec(trimmed);
    if (!m) {
      // D5: a comment that starts with dsaf-ignore but does not parse (no rule, several rules, stray text) is reported, not dropped.
      if (/^(?:\/\*|<!--|\/\/)\s*dsaf-ignore(?![\w-])/i.test(trimmed)) malformed.push({ line: offsetToLine(s, tok.start) });
      continue;
    }
    const startLineIdx = offsetToLine(s, tok.start) - 1;
    const endOffset = typeof tok.end === "number" ? tok.end : tok.start + tok.text.length;
    const endLineIdx = offsetToLine(s, Math.max(tok.start, endOffset - 1)) - 1;
    parsedToks.push({ tok, m, startLineIdx, endLineIdx });
    if (tok.scopeStart === undefined) {
      const prelimStartHasCode = !isPreBare(startLineIdx);
      const prelimEndHasCode = endLineIdx !== startLineIdx && !isPreBare(endLineIdx);
      if (!prelimStartHasCode && !prelimEndHasCode) {
        for (let li = startLineIdx; li <= endLineIdx; li++) standaloneLineIndices.add(li);
      }
    }
  }

  if (allowJsxBraces) {
    const allContainers = [...singleLineContainers, ...multiLineContainers];
    const jsxChildBraceStarts =
      parsedMarkupCtx?.jsxChildBraceStarts ||
      (allContainers.length > 0 ? scanMarkupContexts(cleaned, sfcScanOpts).jsxChildBraceStarts : new Set());
    const firstNonWsInSpan = (a, b) => {
      for (let p = a; p < b; p++) {
        if (!/\s/.test(jsxCleanChars[p])) return p;
      }
      return -1;
    };
    const isBlankLineLive = (idx) =>
      idx < 0 || idx >= lineRanges.length || firstNonWsInSpan(lineRanges[idx].start, lineRanges[idx].end) === -1;
    const isCommentOnlySingleLine = (idx) => singleContainerLineSet.has(idx) && isBlankLineLive(idx);
    const mergedBeforeOk = [];
    const pushBeforeOk = (c) => {
      const sPos = c.openPos;
      const ePos = c.closePos;
      if (mergedBeforeOk.length === 0) {
        let lead = sPos;
        while (lead > 0 && /\s/.test(jsxCleanChars[lead - 1])) lead--;
        mergedBeforeOk.push([lead, ePos]);
        return;
      }
      const last = mergedBeforeOk[mergedBeforeOk.length - 1];
      if (sPos <= last[1] + 1) {
        if (ePos > last[1]) last[1] = ePos;
        return;
      }
      let lead = sPos;
      const stopAt = last[1] + 1;
      while (lead > stopAt && /\s/.test(jsxCleanChars[lead - 1])) lead--;
      if (lead === stopAt) {
        if (ePos > last[1]) last[1] = ePos;
      } else {
        mergedBeforeOk.push([lead, ePos]);
      }
    };
    const findBeforeOk = (pos) => {
      let lo = 0;
      let hi = mergedBeforeOk.length - 1;
      let hit = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (mergedBeforeOk[mid][0] <= pos) {
          hit = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return hit >= 0 && pos <= mergedBeforeOk[hit][1] ? mergedBeforeOk[hit] : null;
    };
    allContainers.sort((a, b) => a.openPos - b.openPos);
    for (const c of allContainers) {
      if (jsxChildBraceStarts.has(c.openPos)) {
        c.beforeOk = true;
        pushBeforeOk(c);
        continue;
      }
      let bPos = c.openPos - 1;
      while (bPos >= 0) {
        while (bPos >= 0 && /\s/.test(jsxCleanChars[bPos])) bPos--;
        if (bPos < 0) break;
        const pc = findBeforeOk(bPos);
        if (pc) {
          bPos = pc[0] - 1;
          continue;
        }
        break;
      }
      if (bPos < 0) {
        c.beforeOk = true;
        pushBeforeOk(c);
        continue;
      }
      const prevLineBegin = s.lastIndexOf("\n", bPos) + 1;
      const firstTokIdx = firstNonWsInSpan(prevLineBegin, bPos + 1);
      if (firstTokIdx === -1) {
        c.beforeOk = true;
        pushBeforeOk(c);
        continue;
      }
      const isFrontmatterSep =
        bPos - firstTokIdx === 2 &&
        jsxCleanChars[firstTokIdx] === "-" &&
        jsxCleanChars[firstTokIdx + 1] === "-" &&
        jsxCleanChars[firstTokIdx + 2] === "-";
      const tailSlice = jsxCleanChars.slice(Math.max(firstTokIdx, bPos - 10), bPos + 1).join("");
      if (isFrontmatterSep || /(?:&&|\|\||[>({[?:,;]|=>|\breturn)$/.test(tailSlice)) {
        c.beforeOk = true;
        pushBeforeOk(c);
      }
    }
    const nPreLines = preJsxCleanLines.length;
    const nextAfterJump = new Int32Array(nPreLines);
    for (let i = 0; i < nPreLines; i++) nextAfterJump[i] = i;
    const findNextAfter = (startIdx) => {
      let cur = startIdx;
      const path = [];
      while (cur < nPreLines) {
        const j = nextAfterJump[cur];
        if (j !== cur) {
          path.push(cur);
          cur = j;
          continue;
        }
        if (
          standaloneLineIndices.has(cur) ||
          multiContainerLineSet.has(cur) ||
          isCommentOnlySingleLine(cur) ||
          isBlankLineLive(cur)
        ) {
          path.push(cur);
          cur++;
          continue;
        }
        break;
      }
      for (let p = 0; p < path.length; p++) nextAfterJump[path[p]] = cur;
      return cur;
    };
    allContainers.sort((a, b) => b.openPos - a.openPos);
    for (const c of allContainers) {
      if (!c.beforeOk) continue;
      const closeLineEnd = c.closeLineIdx < lineRanges.length ? lineRanges[c.closeLineIdx].end : s.length;
      const afterPos = firstNonWsInSpan(c.closePos + 1, closeLineEnd);
      if (afterPos !== -1) {
        const firstAfterCh = jsxCleanChars[afterPos];
        if (firstAfterCh === "<" || firstAfterCh === "{" || jsxChildBraceStarts.has(c.openPos)) {
          jsxCleanChars[c.openPos] = " ";
          jsxCleanChars[c.closePos] = " ";
          if (c.isSingle) {
            singleContainerLineSet.add(c.openLineIdx);
          } else {
            c.validJsx = true;
            c.targetIdx = c.closeLineIdx;
            for (let li = c.openLineIdx; li <= c.closeLineIdx; li++) {
              if (!multiContainerLineSet.has(li) && isBlankLineLive(li)) multiContainerLineSet.add(li);
            }
            for (const t of c.enclosed) tokenToMultiContainer.set(t, c);
          }
        }
        continue;
      }
      const afterCloseIdx = findNextAfter(c.closeLineIdx + 1);
      const afterClosePos = afterCloseIdx < lineRanges.length ? firstNonWsInSpan(lineRanges[afterCloseIdx].start, lineRanges[afterCloseIdx].end) : -1;
      if (afterClosePos !== -1 && (jsxCleanChars[afterClosePos] === "<" || jsxCleanChars[afterClosePos] === "{" || jsxChildBraceStarts.has(c.openPos))) {
        jsxCleanChars[c.openPos] = " ";
        jsxCleanChars[c.closePos] = " ";
        c.validJsx = true;
        c.targetIdx = afterCloseIdx;
        if (c.isSingle) {
          singleContainerLineSet.add(c.openLineIdx);
        } else {
          for (let li = c.openLineIdx; li <= c.closeLineIdx; li++) {
            if (!multiContainerLineSet.has(li) && isBlankLineLive(li)) multiContainerLineSet.add(li);
          }
        }
        for (const t of c.enclosed) tokenToMultiContainer.set(t, c);
      }
    }
  }

  const finalCleanLines = jsxCleanChars.join("").split(/\r?\n/);
  standaloneLineIndices.clear();
  const commentOnlyLines = new Set();
  for (let li = 0; li < finalCleanLines.length; li++) {
    if ((anyCommentLineSet.has(li) || singleContainerLineSet.has(li) || multiContainerLineSet.has(li)) && (finalCleanLines[li] || "").trim() === "") {
      commentOnlyLines.add(li);
    }
  }

  const finalBareCache = new Uint8Array(finalCleanLines.length);
  const isFinalBare = (li) => {
    if (li < 0 || li >= finalBareCache.length) return true;
    let v = finalBareCache[li];
    if (v === 0) {
      v = isBareConnectorLine(finalCleanLines[li]) ? 1 : 2;
      finalBareCache[li] = v;
    }
    return v === 1;
  };
  for (const pt of parsedToks) {
    const { tok, m, startLineIdx, endLineIdx } = pt;
    const hasScope = tok.scopeStart !== undefined;
    const startHasCode = hasScope
      ? !isScopeBare(tok.scopeStart, tok.scopeEnd, startLineIdx)
      : !isFinalBare(startLineIdx);
    const endHasCode =
      endLineIdx !== startLineIdx &&
      (hasScope
        ? !isScopeBare(tok.scopeStart, tok.scopeEnd, endLineIdx)
        : !isFinalBare(endLineIdx));
    const lineIsInline = startHasCode || endHasCode;
    if (!lineIsInline && !hasScope) {
      for (let li = startLineIdx; li <= endLineIdx; li++) standaloneLineIndices.add(li);
    }
    const rawRule = m[1];
    const rawReason = (m[2] ?? "").replace(/\s+/g, " ").trim();
    const ruleId = normalizeRuleId(rawRule);
    const scopeEndLineIdx = hasScope ? offsetToLine(s, Math.max(tok.scopeStart, tok.scopeEnd - 1)) - 1 : -1;
    directives.push({
      ruleId,
      reason: rawReason,
      line: startLineIdx + 1,
      endLine: endLineIdx + 1,
      // the comment's 1-based columns: its first character on `line`, and the one after its last character on `endLine`
      startCol: tok.start - lineRanges[startLineIdx].start + 1,
      endCol: (typeof tok.end === "number" ? tok.end : tok.start + tok.text.length) - lineRanges[endLineIdx].start + 1,
      isInline: lineIsInline,
      multiContainer: tokenToMultiContainer.get(tok) || null,
      scopeStart: tok.scopeStart,
      scopeEnd: tok.scopeEnd,
      scopeEndLineIdx,
      targetLine: lineIsInline ? (!startHasCode && endHasCode ? endLineIdx + 1 : startLineIdx + 1) : endLineIdx + 2,
      used: false,
      rejected: false,
    });
  }
  const scopeCommentCache = new Map();
  const hasCommentInScopeOnLine = (scopeStart, scopeEnd, lineIdx) => {
    if (lineIdx < 0 || lineIdx >= lineRanges.length) return false;
    const k = `${scopeStart}:${scopeEnd}:${lineIdx}`;
    if (!scopeLineHasToken.has(k)) return false;
    const cached = scopeCommentCache.get(k);
    if (cached !== undefined) return cached;
    const la = Math.max(lineRanges[lineIdx].start, scopeStart);
    const lb = Math.min(lineRanges[lineIdx].end, scopeEnd);
    if (la > lb) {
      scopeCommentCache.set(k, false);
      return false;
    }
    const lineToks = scopeTokensByLine.get(lineIdx);
    if (!lineToks) {
      scopeCommentCache.set(k, false);
      return false;
    }
    const hit = lineToks.some((tok) => {
      const tEnd = typeof tok.end === "number" ? tok.end : tok.start + tok.text.length;
      if (tok.start < scopeStart || tEnd > scopeEnd) return false;
      return la < lb ? tok.start < lb && tEnd > la : tok.start < la && tEnd > la;
    });
    scopeCommentCache.set(k, hit);
    return hit;
  };
  const nFinalLines = finalCleanLines.length;
  const nextTargetLineIdx = new Int32Array(nFinalLines + 1);
  nextTargetLineIdx[nFinalLines] = nFinalLines;
  for (let li = nFinalLines - 1; li >= 0; li--) {
    nextTargetLineIdx[li] = standaloneLineIndices.has(li) || commentOnlyLines.has(li) ? nextTargetLineIdx[li + 1] : li;
  }
  const scopeNextCache = new Map();
  for (const d of directives) {
    if (d.isInline) continue;
    if (d.scopeStart !== undefined) {
      const sKey = `${d.scopeStart}:${d.scopeEnd}`;
      let memo = scopeNextCache.get(sKey);
      if (!memo) {
        memo = new Map();
        scopeNextCache.set(sKey, memo);
      }
      let nextIdx = d.endLine;
      const walk = [];
      while (nextIdx <= d.scopeEndLineIdx) {
        const cached = memo.get(nextIdx);
        if (cached !== undefined) {
          nextIdx = cached;
          break;
        }
        if (
          hasCommentInScopeOnLine(d.scopeStart, d.scopeEnd, nextIdx) &&
          isScopeBlank(d.scopeStart, d.scopeEnd, nextIdx)
        ) {
          walk.push(nextIdx);
          nextIdx++;
        } else {
          break;
        }
      }
      for (let w = 0; w < walk.length; w++) memo.set(walk[w], nextIdx);
      d.targetLine =
        nextIdx <= d.scopeEndLineIdx && !isScopeBlank(d.scopeStart, d.scopeEnd, nextIdx)
          ? nextIdx + 1
          : d.line;
    } else if (d.multiContainer?.validJsx && d.multiContainer.targetIdx >= 0) {
      d.targetLine = d.multiContainer.targetIdx + 1;
    } else {
      const nextIdx = d.endLine < nFinalLines ? nextTargetLineIdx[d.endLine] : d.endLine;
      d.targetLine = nextIdx + 1;
    }
  }
  return directives;
}

// eslint-disable comments for the DSAF a11y rules that have an exact ESLint equivalent: a disable names the plugin rule
// whose check is the same one DSAF makes (eslint-plugin-jsx-a11y, eslint-plugin-vuejs-accessibility). Only these pairs
// count; a bare `eslint-disable...` with no rule list, or a disable of any other rule, waives nothing. applyIgnores
// treats such a comment as a dsaf-ignore: it never waives a Floor finding, and it needs a concrete `-- <reason>`.
export const ESLINT_A11Y_EQUIVALENTS = Object.freeze({
  "dsaf/a11y-click-events-have-key-events": ["jsx-a11y/click-events-have-key-events", "vuejs-accessibility/click-events-have-key-events"],
  "dsaf/a11y-mouse-events-have-key-events": ["jsx-a11y/mouse-events-have-key-events", "vuejs-accessibility/mouse-events-have-key-events"],
  "dsaf/a11y-interactive-supports-focus": ["jsx-a11y/interactive-supports-focus", "vuejs-accessibility/interactive-supports-focus"],
  "dsaf/a11y-no-autofocus": ["jsx-a11y/no-autofocus", "vuejs-accessibility/no-autofocus"],
  "dsaf/a11y-no-distracting-elements": ["jsx-a11y/no-distracting-elements", "vuejs-accessibility/no-distracting-elements"],
  "dsaf/a11y-heading-has-content": ["jsx-a11y/heading-has-content", "vuejs-accessibility/heading-has-content"],
  "dsaf/a11y-media-has-caption": ["jsx-a11y/media-has-caption", "vuejs-accessibility/media-has-caption"],
  "dsaf/a11y-aria-props": ["jsx-a11y/aria-props", "vuejs-accessibility/aria-props"],
  "dsaf/a11y-aria-roles": ["jsx-a11y/aria-role", "vuejs-accessibility/aria-role"],
  "dsaf/a11y-aria-required-attr": ["jsx-a11y/role-has-required-aria-props", "vuejs-accessibility/role-has-required-aria-props"],
  "dsaf/a11y-positive-tabindex": ["jsx-a11y/tabindex-no-positive", "vuejs-accessibility/tabindex-no-positive"],
  "dsaf/a11y-frame-title": ["jsx-a11y/iframe-has-title", "vuejs-accessibility/iframe-has-title"],
  "dsaf/a11y-image-alt": ["jsx-a11y/alt-text", "vuejs-accessibility/alt-text"],
  "dsaf/a11y-area-alt": ["jsx-a11y/alt-text", "vuejs-accessibility/alt-text"],
  "dsaf/a11y-object-alt": ["jsx-a11y/alt-text", "vuejs-accessibility/alt-text"],
  "dsaf/a11y-link-name": ["jsx-a11y/anchor-has-content", "vuejs-accessibility/anchor-has-content"],
  "dsaf/a11y-anchor-is-valid": ["jsx-a11y/anchor-is-valid"],
  "dsaf/a11y-aria-valid-attr-value": ["jsx-a11y/aria-proptypes"],
  "dsaf/a11y-aria-allowed-attr": ["jsx-a11y/role-supports-aria-props"],
  "dsaf/a11y-autocomplete-valid": ["jsx-a11y/autocomplete-valid"],
  "dsaf/a11y-html-has-lang": ["jsx-a11y/html-has-lang"],
  "dsaf/a11y-html-lang-valid": ["jsx-a11y/lang"],
});
const ESLINT_TO_DSAF_A11Y = new Map();
for (const [dsafId, eslintIds] of Object.entries(ESLINT_A11Y_EQUIVALENTS)) {
  for (const id of eslintIds) {
    if (!ESLINT_TO_DSAF_A11Y.has(id)) ESLINT_TO_DSAF_A11Y.set(id, new Set());
    ESLINT_TO_DSAF_A11Y.get(id).add(dsafId);
  }
}

/**
 * The eslint-disable directives in the real comments of `raw` (scanCommentsPreservingLines: `//`, `/* *\/`, JSX
 * `{/* *\/}`, and `<!-- -->` in HTML and SFC templates; text in strings and template literals is not a comment) that
 * name an equivalent of a DSAF a11y rule: [{ ruleId (DSAF), from, to, line, endLine, text, reason }], where the directive
 * covers lines from..to (inclusive). `eslint-disable-next-line r` covers the line after the comment; `eslint-disable-line
 * r` the comment's own line; a block or HTML comment `eslint-disable r` covers the lines from it to the next
 * `eslint-enable` that names r or names no rule (or to the end of the file). `reason` is the text after ` -- `.
 */
export function eslintA11yDisables(raw, filePath = "") {
  const src = typeof raw === "string" ? raw : "";
  const out = [];
  if (!src.includes("eslint-")) return out;
  const fp = String(filePath || "");
  const lowerFp = fp.toLowerCase();
  const scanOpts = /\.(?:html?|htm)$/.test(lowerFp)
    ? { isMarkupSfc: true, braceExprs: false, filePath: fp }
    : /\.vue$/.test(lowerFp)
    ? { isMarkupSfc: true, braceExprs: false, mustacheExprs: true, filePath: fp }
    : /\.(?:svelte|astro)$/.test(lowerFp)
    ? { isMarkupSfc: true, braceExprs: true, filePath: fp }
    : /\.(?:css|scss|sass|less)$/.test(lowerFp)
    ? { allowJsx: false, filePath: fp }
    : { filePath: fp };
  const { tokens } = scanCommentsPreservingLines(src, true, false, scanOpts);
  if (!tokens || tokens.length === 0) return out;
  const lineStarts = [0];
  for (let i = src.indexOf("\n"); i !== -1; i = src.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const lineOf = (offset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const open = new Map(); // DSAF rule id -> the open block `eslint-disable` directive
  for (const t of [...tokens].sort((x, y) => x.start - y.start)) {
    const text0 = String(t.text || "");
    const isLine = t.kind === "line";
    const inner = isLine ? text0.replace(/^\/\//, "") : t.kind === "html" ? text0.replace(/^<!--/, "").replace(/--!?>$/, "") : text0.replace(/^\/\*/, "").replace(/\*\/$/, "");
    const body = inner.replace(/^[\s*]+/, "");
    const d = /^eslint-(disable-next-line|disable-line|disable|enable)(?=\s|$)([\s\S]*)$/.exec(body);
    if (!d) continue;
    const kind = d[1];
    // A block `eslint-disable` / `eslint-enable` must be a block or HTML comment, as in ESLint.
    if (isLine && (kind === "disable" || kind === "enable")) continue;
    const parts = d[2].split(/\s--(?:\s|$)/);
    const eslintIds = parts[0].split(",").map((x) => x.trim()).filter(Boolean);
    const reason = parts.length > 1 ? parts.slice(1).join(" -- ").replace(/\s+/g, " ").trim() : "";
    const startLine = lineOf(t.start);
    const endLine = lineOf(Math.max(t.start, t.end - 1));
    const text = `eslint-${kind}${eslintIds.length > 0 ? ` ${eslintIds.join(", ")}` : ""}`;
    if (kind === "enable") {
      const closing = eslintIds.length === 0 ? [...open.keys()] : eslintIds.flatMap((id) => [...(ESLINT_TO_DSAF_A11Y.get(id) || [])]);
      for (const ruleId of closing) {
        const o = open.get(ruleId);
        if (!o) continue;
        out.push({ ...o, to: Math.max(o.from, startLine - 1) });
        open.delete(ruleId);
      }
      continue;
    }
    for (const id of eslintIds) {
      for (const ruleId of ESLINT_TO_DSAF_A11Y.get(id) || []) {
        const base = { ruleId, line: startLine, endLine, text, reason, source: "eslint-disable" };
        if (kind === "disable-next-line") out.push({ ...base, from: endLine + 1, to: endLine + 1 });
        else if (kind === "disable-line") out.push({ ...base, from: startLine, to: endLine });
        else if (!open.has(ruleId)) open.set(ruleId, { ...base, from: startLine });
      }
    }
  }
  for (const o of open.values()) out.push({ ...o, to: lineStarts.length });
  return out;
}

function normalizeRuleId(rawRuleId) {
  const clean = String(rawRuleId || "").trim().toLowerCase();
  if (!clean) return "dsaf/unknown";
  return clean.includes("/") ? clean : `dsaf/${clean}`;
}

const LONG_WAIVER_LINE_CHARS = 80;
export function applyIgnores(findings, rawContent, filePath, options = {}) {
  const directives = parseInlineIgnores(rawContent, { filePath });
  const evaluatedRules = options.evaluatedRules
    ? new Set([...options.evaluatedRules].map((r) => normalizeRuleId(r)))
    : null;
  const effectiveConfig = options.config || null;
  const effectiveProfile = options.profile || effectiveConfig?.profile || "strict";
  const effectiveRuleSet =
    options.ruleSet !== undefined && options.ruleSet !== null ? options.ruleSet : effectiveConfig?.ruleSet || null;
  const cfgRules = effectiveConfig?.rules && typeof effectiveConfig.rules === "object" ? effectiveConfig.rules : null;
  const cfgRuleLevel = (id) => (cfgRules && Object.prototype.hasOwnProperty.call(cfgRules, id) ? cfgRules[id] : undefined);
  const lockedList = Array.isArray(effectiveConfig?.locked) ? effectiveConfig.locked : [];
  const floorRejectedLocked = lockedList.includes("allowFloorWaivers") || lockedList.includes("dsaf/floor-waiver-rejected");
  const floorRejectedOff = cfgRuleLevel("dsaf/floor-waiver-rejected") === "off" && !floorRejectedLocked;
  const reasonWeakOff = cfgRuleLevel("dsaf/waiver-reason-weak") === "off";
  const malformedOff = cfgRuleLevel("dsaf/waiver-malformed") === "off";

  // Story and example files (applyFileKindDemotion): a Reflex finding there is judged at Finish. A Floor finding is judged
  // at Floor whatever the file kind: a file's name or place never makes a Floor finding waivable inline.
  const fileKind = fileKindOf(options.fileKindPath ?? filePath);
  const resolveEffectivePolicy = (finding) => {
    const pol = resolveBasePolicy(finding);
    if (!fileKind || pol.tier !== "reflex" || (Object.prototype.hasOwnProperty.call(RULE_CATALOG, finding.ruleId) && RULE_CATALOG[finding.ruleId].basis === "meta")) return pol;
    if (fileKindHeldByLock({ ...finding, tier: pol.tier }, effectiveConfig)) return pol;
    return { ...pol, ...lowerFindingLevel(pol.tier, pol.severity), fileKind, fileKindFrom: pol.tier, ...(pol.demotedBy ? {} : { demotedBy: `file-kind:${fileKind}` }) };
  };
  const resolveBasePolicy = (finding) => {
    if (finding.ruleId === "dsaf/floor-waiver-rejected" && floorRejectedLocked) {
      return { tier: "floor", severity: "error" };
    }
    const lvl = cfgRuleLevel(finding.ruleId);
    if (lvl === "off") return { tier: "finish", severity: "note" };
    const profiled = applyGateProfile([finding], effectiveProfile, { ruleSet: effectiveRuleSet })[0];
    if (lvl === "warn") {
      return {
        tier: "reflex",
        severity: "warning",
        demotedBy: profiled.tier !== "reflex" ? `profile:config ${effectiveConfig?.hash || "inline"}` : profiled.demotedBy,
      };
    }
    if (lvl === "error") {
      return {
        tier: "floor",
        severity: "error",
        ...(profiled.tier !== "floor" ? { raisedBy: `config ${effectiveConfig?.hash || "inline"}` } : {}),
      };
    }
    return {
      tier: profiled.tier,
      severity: profiled.tier === "floor" ? "error" : profiled.tier === "reflex" ? "warning" : "note",
      ...(profiled.demotedBy ? { demotedBy: profiled.demotedBy } : {}),
    };
  };
  const active = [];
  const waived = [];
  const extraFindings = [];
  const rejectedDirs = new Set();

  const dirOrder = new Map();
  const dirByRuleLine = new Map();
  const longDirsByRule = new Map();
  const pushDirSlot = (map, key, dir) => {
    let lst = map.get(key);
    if (!lst) {
      lst = [];
      map.set(key, lst);
    }
    lst.push(dir);
  };
  for (let di = 0; di < directives.length; di++) {
    const d = directives[di];
    dirOrder.set(d, di);
    if (d.isInline) {
      const spanLines = Math.max(0, (d.endLine || d.line) - d.line);
      if (spanLines <= 64) {
        for (let ln = d.line; ln <= d.endLine; ln++) pushDirSlot(dirByRuleLine, `${d.ruleId}:${ln}`, d);
      } else {
        pushDirSlot(longDirsByRule, d.ruleId, d);
      }
    } else {
      pushDirSlot(dirByRuleLine, `${d.ruleId}:${d.targetLine}`, d);
    }
  }
  // eslint-disable comments naming the ESLint rule that makes the same check as a DSAF a11y rule (ESLINT_A11Y_EQUIVALENTS)
  // are waivers under the dsaf-ignore policy below: never for a Floor finding, and only with a concrete `-- <reason>`.
  const eslintDirs =
    typeof rawContent === "string" &&
    rawContent.includes("eslint-") &&
    findings.some((f) => f && Object.prototype.hasOwnProperty.call(ESLINT_A11Y_EQUIVALENTS, normalizeRuleId(typeof f.ruleId === "string" ? f.ruleId : "")))
      ? eslintA11yDisables(rawContent, filePath)
      : [];
  const findEslintDirective = (ruleId, line) =>
    eslintDirs.length > 0 && Number.isInteger(line) ? eslintDirs.find((d) => d.ruleId === ruleId && line >= d.from && line <= d.to) || null : null;
  // A directive waives by line, which on a minified line reached every selector and tag of the file. On a line with more
  // than LONG_WAIVER_LINE_CHARS characters of code (directive comments not counted) it reaches one declaration, style object
  // or class list instead: the findings of one rule form groups, two neighbours being in one group when the source between
  // their columns has none of `;` `{` `}` `<`. A directive on the line waives the first group after the comment (the last
  // one, for a trailing comment); a directive above the line waives the first group. Shorter lines, a line with one group,
  // and a finding without a column keep the whole-line rule. docs/configuration.md states the number.
  const findingLine = (f) => {
    const parsedLine = typeof f.line === "string" && /^\s*\d+\s*$/.test(f.line) ? Number(f.line.trim()) : f.line;
    return Number.isInteger(parsedLine) && parsedLine >= 1 ? parsedLine : f.line;
  };
  const hasColumn = (f) => Number.isInteger(f.column) && f.column >= 1;
  const colsByRuleLine = new Map();
  if (directives.length > 0) {
    for (const f of findings) {
      if (hasColumn(f)) pushDirSlot(colsByRuleLine, `${normalizeRuleId(typeof f.ruleId === "string" ? f.ruleId : "")}:${findingLine(f)}`, f.column);
    }
  }
  let rawLines = null;
  let commentsByLine = null;
  // The text of a line with the directive comments on it blanked, so that a reason holding `;` or `<` splits no group.
  const codeOfLine = (line) => {
    if (!rawLines) {
      rawLines = String(rawContent || "").split(/\r?\n/);
      commentsByLine = new Map();
      for (const d of directives) {
        pushDirSlot(commentsByLine, d.line, d);
        if (d.endLine !== d.line) pushDirSlot(commentsByLine, d.endLine, d);
      }
    }
    const text = rawLines[line - 1] || "";
    const parts = [];
    let at = 0;
    for (const d of [...(commentsByLine.get(line) || [])].sort((x, y) => x.startCol - y.startCol)) {
      const a = Math.max(at, line === d.line ? d.startCol - 1 : 0);
      const b = Math.min(text.length, line === d.endLine ? d.endCol - 1 : text.length);
      if (b <= a) continue;
      parts.push(text.slice(at, a), " ".repeat(b - a));
      at = b;
    }
    return parts.length > 0 ? parts.join("") + text.slice(at) : text;
  };
  const groupsCache = new Map();
  const waivedGroup = new Map(); // directive, rule and line -> the group it waives
  const findingGroups = (ruleId, line) => {
    const key = `${ruleId}:${line}`;
    let groups = groupsCache.get(key);
    if (groups) return groups;
    groups = [];
    const cols = [...new Set(colsByRuleLine.get(key) || [])].sort((a, b) => a - b);
    if (cols.length > 1) {
      const text = codeOfLine(line);
      if (text.replace(/\s+/g, " ").length > LONG_WAIVER_LINE_CHARS) for (const col of cols) {
        const last = groups[groups.length - 1];
        if (last && !/[;{}<]/.test(text.slice(last[1] - 1, col - 1))) last[1] = col;
        else groups.push([col, col]);
      }
    }
    groupsCache.set(key, groups);
    return groups;
  };
  const directiveCovers = (d, ruleId, line, f) => {
    if (!hasColumn(f)) return true;
    const groups = findingGroups(ruleId, line);
    if (groups.length < 2) return true;
    const key = `${dirOrder.get(d)}:${ruleId}:${line}`;
    let group = waivedGroup.get(key);
    if (!group) {
      const commentEnd = line === d.endLine ? d.endCol : Infinity;
      group = (d.isInline ? groups.find((g) => g[1] >= commentEnd) || groups.at(-1) : null) || groups[0];
      waivedGroup.set(key, group);
    }
    return f.column >= group[0] && f.column <= group[1];
  };
  const findMatchingDirective = (ruleId, line, f) => {
    const exact = dirByRuleLine.get(`${ruleId}:${line}`);
    let best = (exact && exact.find((d) => directiveCovers(d, ruleId, line, f))) || null;
    const longCands = longDirsByRule.get(ruleId);
    if (longCands) {
      for (const d of longCands) {
        if (((line >= d.line && line <= d.endLine) || d.targetLine === line) && directiveCovers(d, ruleId, line, f)) {
          if (!best || dirOrder.get(d) < dirOrder.get(best)) best = d;
          break;
        }
      }
    }
    return best;
  };

  for (const f of findings) {
    const ruleId = normalizeRuleId(typeof f.ruleId === "string" ? f.ruleId : "");
    if (cfgRuleLevel(ruleId) === "off" && !(ruleId === "dsaf/floor-waiver-rejected" && floorRejectedLocked)) {
      options.onOff?.({ ...f, ruleId, file: f.file || filePath });
      continue;
    }
    const meta = Object.prototype.hasOwnProperty.call(RULE_CATALOG, ruleId) ? RULE_CATALOG[ruleId] : null;
    const tier = resolveFindingTier(f, meta);
    const rawSev = typeof f.severity === "string" ? f.severity.trim().toLowerCase() : "";
    const severity = tier === "floor" ? "error" : rawSev || meta?.defaultLevel || "warning";
    const norm = { ...f, ruleId, file: f.file || filePath, line: findingLine(f), tier, severity };
    const effPol = resolveEffectivePolicy(norm);
    const effectiveTier = effPol.tier;

    const matchingDir = findMatchingDirective(norm.ruleId, norm.line, norm) || findEslintDirective(norm.ruleId, norm.line);
    const via = matchingDir?.source === "eslint-disable" ? matchingDir.text : "dsaf-ignore";

    if (!matchingDir) {
      active.push(norm);
      continue;
    }

    if (effectiveTier === "floor" || meta?.basis === "meta") {
      active.push(norm);
      if (!rejectedDirs.has(matchingDir)) {
        rejectedDirs.add(matchingDir);
        matchingDir.rejected = true;
        if (effectiveTier === "floor" && !floorRejectedOff) {
          extraFindings.push({
            file: filePath,
            line: matchingDir.line,
            ruleId: "dsaf/floor-waiver-rejected",
            tier: "floor",
            severity: "error",
            targetRuleId: norm.ruleId,
            message: `Cannot waive Floor rule '${norm.ruleId}' via ${via}; fix the underlying Floor defect.`,
            ...(matchingDir.source ? { waiverSource: matchingDir.source } : {}),
          });
        }
      }
      continue;
    }

    if (isBoilerplateReason(matchingDir.reason)) {
      active.push(norm);
      if (!rejectedDirs.has(matchingDir)) {
        rejectedDirs.add(matchingDir);
        matchingDir.rejected = true;
        if (!reasonWeakOff) {
          extraFindings.push({
            file: filePath,
            line: matchingDir.line,
            ruleId: "dsaf/waiver-reason-weak",
            tier: "reflex",
            severity: "warning",
            targetRuleId: norm.ruleId,
            message: `Reflex waiver for '${norm.ruleId}' ${matchingDir.source ? `(${via}) ` : ""}requires concrete justification (-- <reason >= 12 chars>).`,
            ...(matchingDir.source ? { waiverSource: matchingDir.source } : {}),
          });
        }
      }
      continue;
    }

    matchingDir.used = true;
    const { demotedBy: _dropDem, raisedBy: _dropRaise, ...normBase } = norm;
    waived.push({
      ...normBase,
      tier: effPol.tier,
      severity: effPol.severity,
      ...(effPol.demotedBy ? { demotedBy: effPol.demotedBy } : {}),
      ...(effPol.raisedBy ? { raisedBy: effPol.raisedBy } : {}),
      ...(effPol.fileKind ? { fileKind: effPol.fileKind, fileKindFrom: effPol.fileKindFrom } : {}),
      waiverReason: matchingDir.reason,
      waiverLine: matchingDir.line,
      ...(matchingDir.source ? { waiverSource: matchingDir.source } : {}),
    });
  }

  // D5: malformed directives and unknown rule ids are always reported (warning), with or without --report-unused-ignores,
  // unless dsaf/waiver-malformed is explicitly disabled in config.rules.
  if (!malformedOff) {
    for (const bad of directives.malformed || []) {
      extraFindings.push({
        file: filePath,
        line: bad.line,
        ruleId: "dsaf/waiver-malformed",
        tier: "reflex",
        severity: "warning",
        message: "Malformed dsaf-ignore comment waives nothing; write `dsaf-ignore dsaf/<rule-id> -- <reason>` with exactly one rule id.",
      });
    }
  }
  const unusedIgnores = [];
  for (const d of directives) {
    if (!d.used && !d.rejected) {
      if (
        cfgRuleLevel(d.ruleId) === "off" ||
        (evaluatedRules && Object.prototype.hasOwnProperty.call(RULE_CATALOG, d.ruleId) && !evaluatedRules.has(d.ruleId))
      ) {
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(RULE_CATALOG, d.ruleId)) {
        if (malformedOff) continue;
        const unknown = {
          file: filePath,
          line: d.line,
          ruleId: "dsaf/waiver-malformed",
          tier: "reflex",
          severity: "warning",
          targetRuleId: d.ruleId,
          message: `dsaf-ignore names unknown rule '${d.ruleId}' and waives nothing; check the id against \`dsaf rules --for <paths>\` or \`docs/rules-reference.md\`.`,
        };
        unusedIgnores.push(unknown);
        extraFindings.push(unknown);
        continue;
      }
      if (effectiveConfig?.rules?.["dsaf/unused-ignore"] === "off") continue;
      const rangeStr =
        d.isInline && d.line === d.endLine
          ? String(d.line)
          : `${d.line}..${d.isInline ? d.endLine : d.targetLine}`;
      const stale = {
        file: filePath,
        line: d.line,
        ruleId: "dsaf/unused-ignore",
        tier: "finish",
        severity: "warning",
        targetRuleId: d.ruleId,
        message: `Unused dsaf-ignore directive for '${d.ruleId}' (no matching finding on line ${rangeStr}).`,
      };
      unusedIgnores.push(stale);
      if (options.reportUnusedIgnores) {
        extraFindings.push(stale);
      }
    }
  }

  const allActive = [...active, ...extraFindings];
  return {
    active: allActive,
    waived,
    unusedIgnores,
    counts: {
      floor: allActive.filter((x) => x.tier === "floor").length,
      reflex: allActive.filter((x) => x.tier === "reflex").length,
      finish: allActive.filter((x) => x.tier === "finish").length,
      waived: waived.length,
      unusedIgnores: unusedIgnores.length,
    },
  };
}

// ── D5: central waiver file (.dsaf/waivers.json) ─────────────────────────────────────────────────────────────────────
export const WAIVERS_FILE = ".dsaf/waivers.json";
const WAIVER_KEYS = ["rule", "files", "file", "snippetHash", "reason", "owner", "expires", "ticket", "approvedBy"];

/** Longest a Floor waiver may run: its `expires` is at most this many days after today. */
export const MAX_FLOOR_WAIVER_DAYS = 365;

let waiverClockNoted = false;
/**
 * Today as YYYY-MM-DD (UTC), from the system clock. SOURCE_DATE_EPOCH is not read: a variable set for reproducible
 * timestamps must not bring an expired waiver back. DSAF_TEST_TODAY=YYYY-MM-DD pins the day for DSAF's own tests; the
 * run says so on stderr once, and any other value is an error (exit 2).
 */
export function waiverToday(env = process.env) {
  const pinned = env?.DSAF_TEST_TODAY;
  if (pinned === undefined || pinned === "") return new Date().toISOString().slice(0, 10);
  if (!isIsoDay(pinned)) throw new Error(`Invalid DSAF_TEST_TODAY '${escCtl(String(pinned))}'. Expected YYYY-MM-DD; unset it outside DSAF's own tests.`);
  if (!waiverClockNoted && env === process.env) {
    waiverClockNoted = true;
    process.stderr.write(`dsaf: waiver expiry is judged as of ${pinned} (DSAF_TEST_TODAY is set; unset it outside DSAF's own tests)\n`);
  }
  return pinned;
}

/**
 * Token rules that reported every finding in a JSON token file on line 1 in earlier releases and now report the line of the
 * token. A `file` + `snippetHash` waiver or a dsaf-finding-baseline/2 entry written then hashes line 1 of the file, so
 * for these rules in a .json file a finding that matches nothing at its own line is also tried against line 1.
 */
export const TOKEN_LINE_ONE_LEGACY_RULES = new Set([
  "dsaf/dtcg-unresolved-ref",
  "dsaf/dtcg-circular-ref",
  "dsaf/dtcg-missing-type",
  "dsaf/dtcg-invalid-color",
  "dsaf/dtcg-invalid-dimension",
  "dsaf/dtcg-type-mismatch",
  "dsaf/dtcg-legacy-key",
  "dsaf/dtcg-contrast-fail",
  "dsaf/token-skeleton-contrast",
  "dsaf/token-syntax-contrast",
  "dsaf/token-cvd-indistinct",
  "dsaf/token-grade-contrast",
]);

/** True when `finding` may still be keyed on line 1 by a waiver or baseline written before its rule got real lines. */
export function hasLegacyLineOneKey(finding) {
  return (
    TOKEN_LINE_ONE_LEGACY_RULES.has(String(finding?.ruleId ?? "").trim().toLowerCase()) &&
    Number.isInteger(finding?.line) &&
    finding.line > 1 &&
    /\.json$/i.test(String(finding?.file ?? ""))
  );
}

/** Hash for a `file` + `snippetHash` waiver: SHA-256 of the finding's source line, trimmed. */
export function waiverSnippetHash(lineText) {
  return createHash("sha256").update(String(lineText).trim()).digest("hex");
}

const isIsoDay = (v) => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
};

/** Validate the `waivers` array of .dsaf/waivers.json. Throws an Error naming the entry on any problem (CLI: exit 2). */
export function parseWaivers(json, label = WAIVERS_FILE, opts = {}) {
  const list = Array.isArray(json) ? json : json && typeof json === "object" ? (json.waivers === undefined ? [] : json.waivers) : null;
  if (!Array.isArray(list)) throw new Error(`${label}: must be { "waivers": [ ... ] }`);
  const customList = Array.isArray(opts?.customRules)
    ? opts.customRules
    : Array.isArray(opts?.config?.customRules)
    ? opts.config.customRules
    : [];
  const customIds = new Set(
    customList
      .map((c) => (typeof c === "string" ? c : typeof c?.id === "string" ? c.id : ""))
      .filter(Boolean)
      .map((id) => normalizeRuleId(id))
  );
  const entries = [];
  list.forEach((e, index) => {
    const name = `${label}: waivers[${index}]${e && typeof e.rule === "string" ? ` (${e.rule})` : ""}`;
    const fail = (msg) => {
      throw new Error(escCtl(`${name}: ${msg}`)); // rule ids and keys come from the waiver file
    };
    if (!e || typeof e !== "object" || Array.isArray(e)) fail("must be an object");
    // ponytail: scorecard waivers ({ id, tier, reason, guard, evidence }) share this file and are not gate waivers; they are
    // left to compute-scorecard/doctor. Give them their own file if the two shapes ever need to diverge further.
    if (e.id !== undefined && e.rule === undefined) return;
    for (const k of Object.keys(e)) if (!WAIVER_KEYS.includes(k)) fail(`unknown key "${k}" (allowed: ${WAIVER_KEYS.join(", ")})`);
    const str = (k) => typeof e[k] === "string" && e[k].trim() !== "";
    if (!str("rule")) fail(`"rule" is required (a rule id such as "dsaf/hardcoded-color")`);
    const rule = normalizeRuleId(e.rule);
    const cat = Object.prototype.hasOwnProperty.call(RULE_CATALOG, rule) ? RULE_CATALOG[rule] : null;
    const isDeclaredCustom = !cat && customIds.has(rule);
    if (!cat && !isDeclaredCustom && !rule.startsWith("axe/")) fail(`unknown rule id "${e.rule}"`);
    if (cat?.basis === "meta") fail(`rule "${rule}" reports on the tool or on waivers themselves and cannot be waived`);
    const files = typeof e.files === "string" ? [e.files] : e.files;
    if (e.files !== undefined && !(Array.isArray(files) && files.length > 0 && files.every((g) => typeof g === "string" && g.trim() !== ""))) {
      fail(`"files" must be a glob or a non-empty array of globs`);
    }
    const hash = typeof e.snippetHash === "string" ? e.snippetHash.replace(/^sha256:/, "").toLowerCase() : "";
    if (e.files !== undefined ? e.file !== undefined || e.snippetHash !== undefined : !(str("file") && /^[0-9a-f]{64}$/.test(hash))) {
      fail(`needs either "files" (glob) or "file" plus "snippetHash" (SHA-256 of the trimmed source line)`);
    }
    if (!str("reason")) fail(`"reason" is required`);
    if (isBoilerplateReason(e.reason)) fail(`"reason" must be a concrete justification (at least 12 characters, not boilerplate)`);
    if (!str("owner")) fail(`"owner" is required`);
    if (e.expires !== undefined && !isIsoDay(e.expires)) fail(`"expires" must be a real date written YYYY-MM-DD`);
    for (const k of ["ticket", "approvedBy"]) if (e[k] !== undefined && !str(k)) fail(`"${k}" must be a non-empty string`);
    entries.push({
      index,
      rule,
      ...(e.files !== undefined ? { files } : { file: e.file.replace(/\\/g, "/").replace(/^(?:\.\/)+/, ""), snippetHash: hash }),
      reason: e.reason.trim(),
      owner: e.owner.trim(),
      ...(e.expires !== undefined ? { expires: e.expires } : {}),
      ...(e.ticket !== undefined ? { ticket: e.ticket.trim() } : {}),
      ...(e.approvedBy !== undefined ? { approvedBy: e.approvedBy.trim() } : {}),
    });
  });
  return entries;
}

/** Nearest .dsaf/waivers.json from the target up to the repository root (same walk as dsaf.config.json), or null. */
export function loadWaivers(startDir, opts = {}) {
  let dir = resolve(startDir);
  if (existsSync(dir) && statSync(dir).isFile()) dir = dirname(dir);
  const chain = [];
  for (let cur = dir; ; cur = dirname(cur)) {
    chain.push(cur);
    if (existsSync(join(cur, ".git"))) break;
    if (dirname(cur) === cur) {
      // Not inside a repository: only the target directory itself counts.
      chain.length = 1;
      break;
    }
  }
  for (const cur of chain) {
    const file = join(cur, ".dsaf", "waivers.json");
    let hasWaiverEntry = false;
    try {
      lstatSync(file);
      hasWaiverEntry = true;
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        if (err && typeof err === "object") err.waiverFile = file;
        throw err;
      }
    }
    if (hasWaiverEntry) {
      const failWaiver = (msg) => {
        const e = new Error(msg);
        e.waiverFile = file;
        return e;
      };
      // The waiver file is policy: a link that leaves the tree is refused instead of followed.
      let real;
      try {
        real = realpathSync(file);
        if (real !== join(realpathSync(cur), ".dsaf", "waivers.json")) throw failWaiver(`${file}: must be a regular file inside the project, not a link`);
      } catch (err) {
        if (err && typeof err === "object") err.waiverFile = file;
        throw err;
      }
      const st = statSync(real);
      if (!st.isFile() || st.size > 5_000_000) throw failWaiver(`${file}: must be a regular JSON file <= 5 MB`);
      let rawText;
      try {
        rawText = decodeSourceBytes(readFileSync(real));
      } catch (err) {
        throw failWaiver(`${file}: cannot be read (${escCtl(err.message)})`);
      }
      if (rawText === null) {
        throw failWaiver(`${file}: cannot be read as JSON (binary or undecodable bytes)`);
      }
      let json;
      try {
        json = JSON.parse(rawText.replace(/^\uFEFF/, ""));
      } catch (err) {
        throw failWaiver(`${file}: cannot be read as JSON (${escCtl(err.message)})`);
      }
      try {
        return { path: file, dir: cur, entries: parseWaivers(json, file, opts) };
      } catch (err) {
        if (err && typeof err === "object") err.waiverFile = file;
        throw err;
      }
    }
  }
  return null;
}

/**
 * Apply central waivers to already profiled findings. An expired entry waives nothing and is reported as
 * dsaf/waiver-expired; a Floor finding is waived only with policy `allowFloorWaivers` plus `approvedBy` and `expires`.
 * `absPath(finding)` resolves a finding's file; paths are matched relative to the directory that holds `.dsaf/`.
 */
function canonPathLossless(p) {
  let cur = resolve(p);
  const tail = [];
  while (!existsSync(cur)) {
    const par = dirname(cur);
    if (par === cur) return resolve(p);
    tail.unshift(cur.slice(par.length + (par.endsWith(sep) ? 0 : 1)));
    cur = par;
  }
  try {
    const real = (realpathSync.native || realpathSync)(cur);
    return tail.length ? join(real, ...tail) : real;
  } catch {
    return resolve(p);
  }
}

/**
 * Collect project `customRules` across the active config and ancestor `dsaf.config.json` files up to git/repo root,
 * deduped by normalized rule id, so `.dsaf/waivers.json` validates inherited custom rules without broadening `syncCustomRules`.
 */
export function collectWaiverCustomRules(startDirs, initialCustomRules = []) {
  const out = [];
  const seen = new Set();
  const addRules = (rules) => {
    if (!Array.isArray(rules)) return;
    for (const r of rules) {
      const norm = typeof r?.id === "string" ? normalizeRuleId(r.id) : "";
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        out.push(r);
      }
    }
  };
  addRules(initialCustomRules);
  const seenDirs = new Set();
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  for (const rawStart of Array.isArray(startDirs) ? startDirs : [startDirs]) {
    if (typeof rawStart !== "string" || !rawStart.trim()) continue;
    let dir = resolve(rawStart);
    try {
      if (existsSync(dir) && statSync(dir).isFile()) dir = dirname(dir);
    } catch {
      continue;
    }
    const chain = [];
    for (let cur = dir; ; cur = dirname(cur)) {
      chain.push(cur);
      if (existsSync(join(cur, ".git"))) break;
      if (dirname(cur) === cur) {
        chain.length = 1;
        break;
      }
    }
    for (const cur of chain) {
      const canonDir = canonPathLossless(cur);
      const key = ciFs ? canonDir.toLowerCase() : canonDir;
      if (seenDirs.has(key)) continue;
      seenDirs.add(key);
      const cfgFile = join(cur, "dsaf.config.json");
      let hasEntry = false;
      try {
        lstatSync(cfgFile);
        hasEntry = true;
      } catch {}
      if (!hasEntry) continue;
      try {
        const ancCfg = loadConfig(cur);
        addRules(ancCfg?.customRules);
      } catch {}
    }
  }
  return out;
}

export function applyCentralWaivers(findings, waivers, opts = {}) {
  const summary = { waived: 0, expired: 0, expiringSoon: 0 };
  if (!waivers || !Array.isArray(waivers.entries) || waivers.entries.length === 0) return { active: findings, waived: [], summary };
  const today = opts.today || waiverToday();
  const dayAfter = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  const soon = dayAfter(30);
  const floorLatest = dayAfter(MAX_FLOOR_WAIVER_DAYS);
  const sameParty = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
  const absPath = opts.absPath || ((f) => resolve(waivers.dir, String(f.file || "")));
  const who = (e) => `owner ${e.owner}${e.ticket ? `, ticket ${e.ticket}` : ""}`;
  const trail = (e) => ({
    owner: e.owner,
    ...(e.expires ? { expires: e.expires } : {}),
    ...(e.ticket ? { ticket: e.ticket } : {}),
    ...(e.approvedBy ? { approvedBy: e.approvedBy } : {}),
  });
  const scope = (e) => (e.files ? e.files.join(", ") : e.file);
  const waiversDirReal = canonPathLossless(waivers.dir);
  const waiverFile =
    opts.waiverFile ||
    (opts.reportRoot && waivers.dir
      ? relative(canonPathLossless(opts.reportRoot), resolve(waiversDirReal, WAIVERS_FILE)).replace(/\\/g, "/") || WAIVERS_FILE
      : WAIVERS_FILE);
  const extra = [];
  const report = (e, ruleId, message, tier = "floor") =>
    extra.push({ file: waiverFile, line: 1, ruleId, tier, severity: tier === "floor" ? "error" : "warning", targetRuleId: e.rule, message, ...trail(e) });
  const live = [];
  const expired = [];
  for (const e of waivers.entries) {
    if (e.expires && e.expires < today) {
      summary.expired++;
      expired.push({ e, match: e.files ? ignoreMatcher({ ignores: e.files }) : null });
    } else {
      if (e.expires && e.expires <= soon) summary.expiringSoon++;
      live.push({ e, match: e.files ? ignoreMatcher({ ignores: e.files }) : null });
    }
  }
  const linesByFile = new Map();
  const lineHash = (abs, line) => {
    if (!linesByFile.has(abs)) {
      let lines = [];
      try {
        const provided = typeof opts.readText === "function" ? opts.readText(abs) : undefined;
        let raw = typeof provided === "string" ? provided : null;
        if (raw === null || raw.includes("\u0000") || raw.charCodeAt(0) === 0xfffd) {
          const st = statSync(abs);
          if (!st.isFile() || st.size > 10_000_000) throw new Error(`Waiver snippet target unreadable or >10MB: ${abs}`);
          const decoded = decodeSourceBytes(readFileSync(abs));
          if (decoded !== null) raw = decoded;
          else if (raw !== null) raw = null;
        }
        if (raw !== null) lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/);
      } catch {
        // unreadable file: nothing to hash, so the waiver does not match
      }
      linesByFile.set(abs, lines);
    }
    const text = linesByFile.get(abs)[Number(line) - 1];
    return text === undefined ? "" : waiverSnippetHash(text);
  };
  // A snippet waiver written while the token rules reported line 1 (TOKEN_LINE_ONE_LEGACY_RULES) hashes line 1 of the file.
  const snippetCovers = (e, f, abs) => lineHash(abs, f.line) === e.snippetHash || (hasLegacyLineOneKey(f) && lineHash(abs, 1) === e.snippetHash);
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  const baseDirCmp = ciFs ? waiversDirReal.toLowerCase() : waiversDirReal;
  const covers = ({ e, match }, f, abs, rel, normRule, insideWaiverDir) =>
    insideWaiverDir && e.rule === normRule && (match ? match(rel) : rel === e.file && snippetCovers(e, f, abs));
  const located = findings.map((f) => {
    const abs = absPath(f);
    const absReal = canonPathLossless(abs);
    const rel = relative(waiversDirReal, absReal).replace(/\\/g, "/");
    const relCmp = ciFs ? relative(baseDirCmp, absReal.toLowerCase()).replace(/\\/g, "/") : rel;
    const insideWaiverDir = relCmp === "" || (relCmp !== ".." && !relCmp.startsWith("../") && !isAbsolute(relCmp));
    const normRule = normalizeRuleId(typeof f?.ruleId === "string" ? f.ruleId : "");
    const cat = Object.prototype.hasOwnProperty.call(RULE_CATALOG, normRule) ? RULE_CATALOG[normRule] : null;
    const normTier = resolveFindingTier(f, cat);
    return { f, abs, rel, insideWaiverDir, normRule, normTier };
  });
  const locatedByRule = new Map();
  for (const item of located) {
    let lst = locatedByRule.get(item.normRule);
    if (!lst) {
      lst = [];
      locatedByRule.set(item.normRule, lst);
    }
    lst.push(item);
  }
  const liveByRule = new Map();
  for (const item of live) {
    let lst = liveByRule.get(item.e.rule);
    if (!lst) {
      lst = [];
      liveByRule.set(item.e.rule, lst);
    }
    lst.push(item);
  }
  // An expired entry is a warning, never a gate failure of its own: the findings it used to waive are active again at
  // their own tier, and an entry that matches nothing is only stale configuration.
  for (const x of expired) {
    const sameRuleLocs = locatedByRule.get(x.e.rule) || [];
    const back = sameRuleLocs.filter(({ f, abs, rel, normRule, insideWaiverDir }) => covers(x, f, abs, rel, normRule, insideWaiverDir)).length;
    report(
      x.e,
      "dsaf/waiver-expired",
      `Waiver for '${x.e.rule}' on ${scope(x.e)} expired on ${x.e.expires} (${who(x.e)}); ${back > 0 ? `${back} finding(s) it covered are active again. Fix them or renew the entry.` : "it matches no finding. Delete the entry."}`,
      "reflex"
    );
  }
  const active = [];
  const waived = [];
  const rejected = new Set();
  for (const { f, abs, rel, normRule, normTier, insideWaiverDir } of located) {
    const sameRuleLive = liveByRule.get(normRule);
    const hit = sameRuleLive ? sameRuleLive.find((x) => covers(x, f, abs, rel, normRule, insideWaiverDir)) : null;
    if (!hit) {
      active.push(f);
      continue;
    }
    const e = hit.e;
    if (normTier === "floor") {
      const why = !opts.allowFloorWaivers
        ? `the policy file does not set "allowFloorWaivers": true (dsaf.config.json)`
        : !e.approvedBy
        ? `the entry has no "approvedBy"`
        : sameParty(e.approvedBy, e.owner)
        ? `its "approvedBy" is the same as its "owner" (a Floor exception needs a second person or team)`
        : !e.expires
        ? `the entry has no "expires"`
        : e.expires > floorLatest
        ? `its "expires" (${e.expires}) is more than ${MAX_FLOOR_WAIVER_DAYS} days away (latest allowed today: ${floorLatest})`
        : "";
      if (why) {
        active.push(f);
        if (!rejected.has(e)) {
          rejected.add(e);
          report(e, "dsaf/floor-waiver-rejected", `Cannot waive Floor rule '${e.rule}' on ${scope(e)} (${who(e)}): ${why}.`);
        }
        continue;
      }
    }
    waived.push({ ...f, waiverReason: e.reason, waiverSource: WAIVERS_FILE, ...trail(e) });
  }
  let gatedExtra = extra;
  if (gatedExtra.length > 0) {
    const lockedList = Array.isArray(opts.config?.locked) ? opts.config.locked : [];
    const floorRejectedLocked = lockedList.includes("allowFloorWaivers") || lockedList.includes("dsaf/floor-waiver-rejected");
    const effProfile = opts.profile || opts.config?.profile || "strict";
    const effRuleSet = opts.ruleSet !== undefined && opts.ruleSet !== null ? opts.ruleSet : opts.config?.ruleSet || null;
    if (effProfile !== "strict" || effRuleSet) {
      const keepLocked = (f) => floorRejectedLocked && f?.ruleId === "dsaf/floor-waiver-rejected";
      const profiled = applyGateProfile(gatedExtra, effProfile, { ruleSet: effRuleSet });
      gatedExtra = gatedExtra.map((orig, idx) => (keepLocked(orig) ? orig : profiled[idx]));
    }
    if (opts.config) {
      gatedExtra = applyConfigRules(gatedExtra, opts.config);
    }
  }
  summary.waived = waived.length;
  return { active: [...active, ...gatedExtra], waived, summary };
}

function normalizeSarifLevel(level) {
  const v = String(level || "warning").toLowerCase();
  if (v === "error") return "error";
  if (v === "note" || v === "info") return "note";
  if (v === "none") return "none";
  return "warning";
}

function relativeToRepoRoot(filePath, repoRoot) {
  if (!repoRoot) return String(filePath);
  const rawStr = String(filePath);
  if (process.platform !== "win32" && (/^[a-zA-Z]:[\\/]/.test(rawStr) || /^\\\\[^\\]/.test(rawStr))) return rawStr;
  const rawRoot = resolve(repoRoot);
  const rawTarget = resolve(rawRoot, rawStr);
  const isOutside = (rel) => rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel);
  const relRaw = relative(rawRoot, rawTarget);
  if (!isOutside(relRaw)) return relRaw;
  let realRoot = canonPathSimple(rawRoot);
  let realTarget = canonPathSimple(rawTarget);
  try {
    realRoot = resolvePathFollowingSymlinks(null, rawRoot, "repoRoot");
    realTarget = resolvePathFollowingSymlinks(null, rawTarget, "filePath");
  } catch {}
  const relReal = relative(realRoot, realTarget);
  if (!isOutside(relReal)) return relReal;
  return relRaw;
}

function toPosixPath(filePath, repoRoot) {
  if (!filePath) return "unknown";
  let raw = String(filePath);
  if (/^(?:https?:\/\/|data:|cdp:\/\/)/i.test(raw)) return raw;
  if (/^file:/i.test(raw)) {
    try {
      const u = new URL(raw);
      if (process.platform !== "win32" && u.hostname && u.hostname.toLowerCase() !== "localhost") {
        raw = `//${u.hostname}${decodeURIComponent(u.pathname)}`;
      } else {
        raw = fileURLToPath(u);
        if (process.platform !== "win32" && /^\/[a-zA-Z]:\//.test(raw)) raw = raw.slice(1);
      }
    } catch {}
  }
  const skipRel = process.platform !== "win32" && raw.startsWith("//") && !raw.startsWith("///");
  const absOrRel = skipRel ? raw : repoRoot ? relativeToRepoRoot(raw, repoRoot) : raw;
  const posix = String(absOrRel).replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  return posix || ".";
}

function toPosixUri(filePath, repoRoot) {
  if (!filePath) return "unknown";
  let raw = String(filePath);
  if (/^https?:\/\//i.test(raw)) {
    try { return new URL(raw).href; } catch { return raw; }
  }
  if (/^data:/i.test(raw)) {
    return raw.replace(/%[0-9A-Fa-f]{2}|[^A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=]/gu, (m) => {
      if (m.length === 3 && m[0] === "%") return m;
      try {
        return encodeURIComponent(m);
      } catch {
        return [...Buffer.from(m, "utf8")].map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join("");
      }
    });
  }
  if (/^cdp:\/\//i.test(raw)) return raw;
  if (/^file:/i.test(raw)) {
    try {
      const u = new URL(raw);
      if (process.platform !== "win32" && u.hostname && u.hostname.toLowerCase() !== "localhost") {
        raw = `//${u.hostname}${decodeURIComponent(u.pathname)}`;
      } else {
        raw = fileURLToPath(u);
        if (process.platform !== "win32" && /^\/[a-zA-Z]:\//.test(raw)) raw = raw.slice(1);
      }
    } catch {
      return raw;
    }
  }
  const skipRel = process.platform !== "win32" && raw.startsWith("//") && !raw.startsWith("///");
  const absOrRel = skipRel ? raw : repoRoot ? relativeToRepoRoot(raw, repoRoot) : raw;
  const posix = String(absOrRel).replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!posix) return ".";
  if (/^[a-zA-Z]:\//.test(posix)) {
    const drive = posix.slice(0, 2);
    const rest = posix
      .slice(3)
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    return "file:" + "///" + `${drive}/${rest}`;
  }
  if (posix.startsWith("//")) {
    const uncParts = posix
      .slice(2)
      .split("/")
      .filter((seg, idx) => idx === 0 || seg !== "")
      .map((seg) => encodeURIComponent(seg));
    return "file:" + "//" + uncParts.join("/");
  }
  if (posix.startsWith("/")) {
    try {
      return pathToFileURL(absOrRel).href;
    } catch {
      return posix;
    }
  }
  return posix
    .split("/")
    .map((seg) => (seg === ".." || seg === "." ? seg : encodeURIComponent(seg)))
    .join("/");
}

function resolveCatalogRule(rawRuleId) {
  const trimmed = String(rawRuleId || "").trim() || "dsaf/unknown";
  const lower = trimmed.toLowerCase();
  const norm = normalizeRuleId(trimmed);
  const cat = Object.prototype.hasOwnProperty.call(RULE_CATALOG, trimmed)
    ? RULE_CATALOG[trimmed]
    : Object.prototype.hasOwnProperty.call(RULE_CATALOG, lower)
    ? RULE_CATALOG[lower]
    : Object.prototype.hasOwnProperty.call(RULE_CATALOG, norm)
    ? RULE_CATALOG[norm]
    : null;
  return { ruleId: cat ? cat.id : norm, cat };
}

function resolveFindingTier(f, cat = null) {
  const rawTier = typeof f?.tier === "string" ? f.tier.trim().toLowerCase() : "";
  const validCallerTier = rawTier === "floor" || rawTier === "reflex" || rawTier === "finish" ? rawTier : "";
  // A catalog Floor rule is Floor whatever the caller says, unless a gate profile demoted it (applyGateProfile), it
  // sits in a vendored file (applyVendoredDemotion) or in a story or example file (applyFileKindDemotion).
  const demotedByProfile =
    (typeof f?.demotedBy === "string" && /^(?:profile|rule-set|vendored|file-kind):/.test(f.demotedBy)) || typeof f?.fileKindFrom === "string";
  return cat?.tier === "floor" && !demotedByProfile ? "floor" : validCallerTier || cat?.tier || "reflex";
}

function sarifFingerprint(seen, ruleId, uri, identity) {
  const key = `${ruleId}\u0000${uri}\u0000${identity}`;
  const n = (seen.get(key) || 0) + 1;
  seen.set(key, n);
  return createHash("sha256").update(`${key}\u0000${n}`).digest("hex").slice(0, 32);
}

/** Nearest ancestor (or the path itself) holding a `.git` entry; null outside a git checkout. */
export function findGitRoot(startDir) {
  for (let dir = resolve(String(startDir || ".")); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

/**
 * Directories that coding agents and editors read instructions, rules, commands, skills, hooks or settings from, plus
 * `.git`. A report written inside one carries text from the audited repository and could later be loaded as
 * instructions, so the MCP server refuses an output directory there and the CLI warns. One list for both.
 */
export const AGENT_CONFIG_DIRS = Object.freeze([
  ".agent",
  ".agents",
  ".aider",
  ".amazonq",
  ".augment",
  ".claude",
  ".clinerules",
  ".codex",
  ".continue",
  ".cursor",
  ".gemini",
  ".git",
  ".github",
  ".goose",
  ".idea",
  ".junie",
  ".kilocode",
  ".kiro",
  ".opencode",
  ".qwen",
  ".roo",
  ".trae",
  ".vscode",
  ".windsurf",
  ".zed",
]);
const AGENT_CONFIG_DIR_SET = new Set(AGENT_CONFIG_DIRS);
// Windows ignores case, trailing dots and spaces, and an alternate data stream suffix in a path segment.
const agentSegKey = (seg) => (process.platform === "win32" ? String(seg).replace(/:.*$/s, "").replace(/[. ]+$/, "") : String(seg)).toLowerCase();

/**
 * The first segment of `p` (made absolute; callers check the symlink-resolved path too) that names an
 * AGENT_CONFIG_DIRS entry, compared case-insensitively, or null. Two places are checkouts rather than configuration and
 * are skipped: a git worktree an agent keeps for itself (`.claude/worktrees/<name>` holding `.git`; scanning resumes
 * inside it), and a `.github` directory that is itself the top of a repository with none above it (the organisation
 * `.github` repository). The agent files under `.github` have fixed names DSAF never writes, and a `.claude` holding
 * `.git` is still a configuration directory (a dotfiles checkout of `~/.claude`), so no other exemption is made.
 */
export function agentConfigDirIn(p) {
  const parts = resolve(String(p ?? "")).split(/[\\/]+/);
  const at = (n) => parts.slice(0, n).join(sep) || sep;
  for (let i = 0; i < parts.length; i++) {
    const key = agentSegKey(parts[i]);
    if (!AGENT_CONFIG_DIR_SET.has(key)) continue;
    // An agent's worktree is a checkout of the project, not agent configuration: `.claude/worktrees/<name>`,
    // `.cursor/worktrees/<repo>/<id>`, `.codex/worktrees/<id>/<repo>`. The scan goes on below the checkout's root.
    if (i + 2 < parts.length && agentSegKey(parts[i + 1]) === "worktrees") {
      let depth = 0;
      for (let d = 1; d <= 3 && i + 1 + d < parts.length; d++) {
        if (parts[i + 1 + d] && existsSync(join(at(i + 2 + d), ".git"))) {
          depth = d;
          break;
        }
      }
      if (depth) {
        i += 1 + depth;
        continue;
      }
    }
    if (key === ".github" && existsSync(join(at(i + 1), ".git")) && findGitRoot(at(i)) === null) continue;
    return parts[i];
  }
  return null;
}

/** A6: a path for machine-readable output — from the git root, or "." for a target outside any checkout; never absolute. */
export function portableTargetPath(targetPath) {
  const abs = resolve(String(targetPath || "."));
  const root = findGitRoot(abs);
  return root ? relative(root, abs).split(sep).join("/") || "." : ".";
}

/**
 * The config file of a run for machine-readable output: relative to the git root of `target` (to `target` outside a
 * checkout), or the bare file name of a file outside it. "inline" for a config object that came from no file.
 */
export function portableConfigPath(configPath, target) {
  if (!configPath) return "inline";
  const base = canonPathLossless(resolve(String(target || ".")));
  const abs = canonPathLossless(resolve(String(configPath)));
  const rel = relative(findGitRoot(base) || base, abs);
  return rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? basename(abs) : rel.split(sep).join("/");
}

export const SARIF_MAX_RESULTS_DEFAULT = 5000;
export function parseSarifMaxResults(value) {
  if (value === undefined || value === null) return undefined;
  if (!/^\d+$/.test(String(value).trim())) throw new Error(`Invalid --sarif-max-results '${value}'. Expected a whole number (0 disables the cap).`);
  return Number(value);
}

export function formatSarif(findings, opts = {}) {
  const { toolVersion = CI_REPORT_VERSION, repoRoot = null, maxResults = SARIF_MAX_RESULTS_DEFAULT, notices = [], exitCode } = opts ?? {};
  const findingList = Array.isArray(findings) ? findings.filter((f) => f && typeof f === "object") : [];
  // A7: finding paths are relative to the audit target; code scanning wants them from the repository root.
  const gitRoot = repoRoot ? findGitRoot(repoRoot) : null;
  const gitRootReal = gitRoot ? canonPathLossless(gitRoot) : null;
  const repoRootCanon = repoRoot ? canonPathLossless(repoRoot) : null;
  const rootPrefix = gitRoot ? relative(gitRoot, resolve(repoRoot)).split(sep).map((seg) => encodeURIComponent(seg)).join("/") : "";
  const isCentralWaiverRaw = (p) => {
    const n = String(p || "").replace(/\\/g, "/");
    return n === ".dsaf/waivers.json" || n.endsWith("/.dsaf/waivers.json");
  };
  const isForeignOrUri = (p) =>
    p === "unknown" ||
    /^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(p) ||
    (process.platform !== "win32" && (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\"))) ||
    p.startsWith("//");
  const isInside = (r, c) => {
    const rel = relative(r, c);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  const sarifLocation = (file) => {
    const raw = String(file || "");
    if (gitRoot && repoRoot && raw && !isForeignOrUri(raw)) {
      if (!isAbsolute(raw) && repoRootCanon && gitRootReal && (raw === ".." || raw.startsWith("../") || raw.startsWith("..\\") || isCentralWaiverRaw(raw))) {
        const absFromCanon = resolve(repoRootCanon, raw);
        if (isInside(gitRootReal, absFromCanon)) {
          return { uri: toPosixUri(absFromCanon, gitRootReal), uriBaseId: "%SRCROOT%" };
        }
      }
      const absFile = isAbsolute(raw) ? resolve(raw) : resolve(repoRoot, raw);
      if (isInside(gitRoot, absFile)) {
        return { uri: toPosixUri(absFile, gitRoot), uriBaseId: "%SRCROOT%" };
      }
      const absFileReal = canonPathLossless(absFile);
      if (gitRootReal && isInside(gitRootReal, absFileReal)) {
        return { uri: toPosixUri(absFileReal, gitRootReal), uriBaseId: "%SRCROOT%" };
      }
      return { uri: toPosixUri(absFile, null) };
    }
    const uri = toPosixUri(file, repoRoot);
    const isRelative = uri !== "unknown" && !/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(uri) && !uri.startsWith("/") && uri !== ".." && !uri.startsWith("../");
    if (!isRelative) return { uri };
    const fromRoot = !rootPrefix ? uri : uri === "." ? rootPrefix : `${rootPrefix}/${uri}`;
    return { uri: fromRoot, uriBaseId: "%SRCROOT%" };
  };
  const seenRules = new Map();
  for (const f of findingList) {
    const { ruleId, cat } = resolveCatalogRule(f.ruleId);
    if (!seenRules.has(ruleId)) {
      const msgHelp = String(f.message ?? "").trim() || "Resolve DSAF finding.";
      const fallbackTier = resolveFindingTier(f, null);
      const rawSev = typeof f.severity === "string" ? f.severity.trim() : "";
      const fallbackLevel = fallbackTier === "floor" ? "error" : rawSev || "warning";
      seenRules.set(
        ruleId,
        cat || {
          id: ruleId,
          tier: fallbackTier,
          defaultLevel: normalizeSarifLevel(fallbackLevel),
          shortDescription: ruleId,
          help: msgHelp,
        }
      );
    }
  }

  const rules = [...seenRules.values()].map((r) => ({
    id: r.id,
    shortDescription: { text: r.shortDescription },
    help: { text: r.help },
    defaultConfiguration: { level: normalizeSarifLevel(r.defaultLevel) },
    ...(r.helpUri ? { helpUri: r.helpUri } : {}),
    properties: {
      tier: r.tier,
      ...(r.basis ? { basis: r.basis, tags: [r.basis, ...(r.standards || []).map((st) => `${st.spec} ${st.sc} (${st.level})`)] } : {}),
    },
  }));

  // A7: a stable identity per result so code scanning can track an alert across commits. It deliberately
  // leaves the line out (inserting a line above must not create a "new" alert) and numbers repeats instead.
  // ponytail: identity includes the message text; D6 (baseline v2) replaces it with a normalised snippet hash.
  const seenIdentity = new Map();
  const results = findingList.map((f) => {
    const rawLine = Number(f.line);
    const line = Number.isFinite(rawLine) && rawLine >= 1 ? Math.floor(rawLine) : 1;
    const { ruleId, cat } = resolveCatalogRule(f.ruleId);
    const effTier = resolveFindingTier(f, cat);
    const rawSev = typeof f.severity === "string" ? f.severity.trim() : "";
    const effSev = effTier === "floor" ? "error" : rawSev || cat?.defaultLevel || "warning";
    const msgText = String(f.message ?? "").trim() || cat?.shortDescription || ruleId;
    const artifactLocation = sarifLocation(f.file);
    const rawCol = Number(f.column ?? f.col);
    return {
      ruleId,
      level: normalizeSarifLevel(effSev),
      message: { text: msgText },
      locations: [
        {
          physicalLocation: {
            artifactLocation,
            region: { startLine: line, ...(Number.isInteger(rawCol) && rawCol >= 1 ? { startColumn: rawCol } : {}) },
          },
        },
      ],
      partialFingerprints: { "dsafFinding/v1": sarifFingerprint(seenIdentity, ruleId, artifactLocation.uri, f.selector || msgText) },
      // --changed-lines: SARIF's own comparison field; "unchanged" results do not gate the run.
      ...(f.scope === "pre-existing" ? { baselineState: "unchanged" } : f.scope === "changed" || f.scope === "project" ? { baselineState: "new" } : {}),
      properties: {
        tier: effTier,
        ...(f.selector ? { selector: f.selector } : {}),
        ...(Array.isArray(f.states) && f.states.length ? { states: f.states } : {}),
        ...(f.demotedBy ? { demotedBy: f.demotedBy } : {}),
        ...(typeof f.scope === "string" ? { scope: f.scope } : {}),
      },
    };
  });

  // A7 result cap: code-scanning importers reject or truncate very large runs; keep the most severe and say what was cut.
  const cap = Number.isInteger(maxResults) && maxResults > 0 ? maxResults : Infinity;
  const dropped = Math.max(0, results.length - cap);
  const levelRank = { error: 0, warning: 1, note: 2, none: 3 };
  const keptResults = dropped ? results.map((r, i) => [r, i]).sort((a, b) => levelRank[a[0].level] - levelRank[b[0].level] || a[1] - b[1]).slice(0, cap).map(([r]) => r) : results;

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        originalUriBaseIds: { "%SRCROOT%": { description: { text: "Repository root (git top-level); the audit target when it is not inside a git checkout." } } },
        ...(dropped || notices.length > 0
          ? {
              invocations: [
                {
                  executionSuccessful: notices.length === 0,
                  ...(notices.length > 0 && Number.isInteger(exitCode) ? { exitCode } : {}),
                  toolExecutionNotifications: [
                    // gateNotices: why the run failed or stopped although its results may be empty
                    ...notices.map((n) => ({ descriptor: { id: `dsaf/${n.id}` }, level: "error", message: { text: n.message } })),
                    ...(dropped
                      ? [
                          {
                            descriptor: { id: "dsaf/sarif-results-truncated" },
                            level: "warning",
                            message: { text: `${dropped} of ${results.length} results were dropped by the SARIF result cap (${cap}); the most severe were kept. Raise it with --sarif-max-results <n> (0 = no cap).` },
                          },
                        ]
                      : []),
                  ],
                },
              ],
            }
          : {}),
        tool: {
          driver: {
            name: "DSAF",
            version: toolVersion,
            informationUri: "https://dsaf.cyberskill.world/",
            rules,
          },
        },
        automationDetails: { id: "dsaf/" },
        results: keptResults,
      },
    ],
  };
}

function escapeGithubData(str) {
  return escLogLine(
    String(str || "")
      .replaceAll("%", "%25")
      .replaceAll("\r", "%0D")
      .replaceAll("\n", "%0A")
  );
}

function escapeGithubProp(str) {
  return escapeGithubData(str).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

export function formatGithubAnnotations(findings, { repoRoot = null } = {}) {
  const gitRoot = repoRoot ? findGitRoot(repoRoot) : null;
  const ghRootPrefix = gitRoot ? relative(gitRoot, resolve(repoRoot)).split(sep).join("/") : "";
  const isTargetRelativeGhPath = (p) =>
    p !== "unknown" &&
    !/^(?:https?:\/\/|data:|cdp:\/\/)/i.test(p) &&
    !p.startsWith("/") &&
    !/^[A-Za-z]:[\\/]/.test(p) &&
    p !== ".." &&
    !p.startsWith("../");
  const gitRootReal = gitRoot ? canonPathLossless(gitRoot) : null;
  const repoRootCanon = repoRoot ? canonPathLossless(repoRoot) : null;
  const isCentralWaiverRaw = (p) => {
    const n = String(p || "").replace(/\\/g, "/");
    return n === ".dsaf/waivers.json" || n.endsWith("/.dsaf/waivers.json");
  };
  const isForeignOrUri = (p) =>
    p === "unknown" ||
    /^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(p) ||
    (process.platform !== "win32" && (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\"))) ||
    p.startsWith("//");
  const isInside = (r, c) => {
    const rel = relative(r, c);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  return findings
    .map((f) => {
      const rawFile = String(f.file || "");
      let ghPath;
      if (gitRoot && repoRoot && rawFile && !isForeignOrUri(rawFile)) {
        if (!isAbsolute(rawFile) && repoRootCanon && gitRootReal && (rawFile === ".." || rawFile.startsWith("../") || rawFile.startsWith("..\\") || isCentralWaiverRaw(rawFile))) {
          const absFromCanon = resolve(repoRootCanon, rawFile);
          if (isInside(gitRootReal, absFromCanon)) {
            ghPath = toPosixPath(absFromCanon, gitRootReal);
          }
        }
        if (ghPath === undefined) {
          const absFile = isAbsolute(rawFile) ? resolve(rawFile) : resolve(repoRoot, rawFile);
          if (isInside(gitRoot, absFile)) {
            ghPath = toPosixPath(absFile, gitRoot);
          } else {
            const absFileReal = canonPathLossless(absFile);
            ghPath = gitRootReal && isInside(gitRootReal, absFileReal) ? toPosixPath(absFileReal, gitRootReal) : toPosixPath(f.file, repoRoot);
          }
        }
      } else {
        ghPath = toPosixPath(f.file, repoRoot);
        // As in formatSarif: a target-relative path that the URI-scheme test sent here (a root file named `ab:c.css`)
        // still has to be given from the git root, or the annotation does not attach to the file.
        if (ghRootPrefix && isTargetRelativeGhPath(ghPath)) ghPath = ghPath === "." ? ghRootPrefix : `${ghRootPrefix}/${ghPath}`;
      }
      const file = escapeGithubProp(ghPath);
      const rawLine = Number(f.line);
      const line = Number.isFinite(rawLine) && rawLine >= 1 ? Math.floor(rawLine) : 1;
      const { ruleId, cat } = resolveCatalogRule(f.ruleId);
      const title = escapeGithubProp(ruleId);
      const effTier = resolveFindingTier(f, cat);
      const rawSev = typeof f.severity === "string" ? f.severity.trim() : "";
      const effSev = effTier === "floor" ? "error" : rawSev || cat?.defaultLevel || "warning";
      const sev = effSev.toLowerCase();
      // --changed-lines: a pre-existing finding does not gate, so it is a notice whatever its tier.
      const preExisting = f.scope === "pre-existing";
      const cmd = preExisting ? "notice" : sev === "error" ? "error" : sev === "note" || sev === "info" ? "notice" : "warning";
      const tierStr = (effSev ? effTier.toUpperCase() : "REFLEX") + (preExisting ? ", pre-existing" : "");
      const msgText = String(f.message ?? "").trim() || cat?.shortDescription || ruleId;
      const msg = escapeGithubData(`[${tierStr}] ${msgText}`);
      const rawCol = Number(f.column ?? f.col);
      const col = Number.isInteger(rawCol) && rawCol >= 1 ? `,col=${rawCol}` : "";
      return `::${cmd} file=${file},line=${line}${col},title=${title}::${msg}`;
    })
    .join("\n");
}

export function scanStaticImportsLinear(code, { allowSideEffect = false } = {}) {
  const s = String(code || "");
  const out = [];
  const impRe = /\bimport\b/g;
  let scanUntil = 0;
  for (const m of s.matchAll(impRe)) {
    if (m.index < scanUntil) continue;
    let bi = m.index - 1;
    while (bi >= 0 && (s[bi] === " " || s[bi] === "\t")) bi--;
    if (bi >= 0 && s[bi] !== ";" && s[bi] !== "\n" && s[bi] !== "\r" && s[bi] !== "}") continue;
    let p = m.index + 6;
    if (p < s.length && !/\s/.test(s[p])) continue;
    while (p < s.length && /\s/.test(s[p])) p++;
    if (p >= s.length) break;
    if (allowSideEffect && (s[p] === '"' || s[p] === "'")) {
      const q = s[p];
      let endQ = p + 1;
      while (endQ < s.length && s[endQ] !== q && s[endQ] !== "\n" && s[endQ] !== "\r") {
        if (s[endQ] === "\\" && endQ + 1 < s.length) endQ += 2;
        else endQ++;
      }
      if (endQ < s.length && s[endQ] === q && endQ > p + 1) {
        out.push({ index: m.index, clause: "", source: s.slice(p + 1, endQ).trim() });
        scanUntil = endQ + 1;
      } else {
        scanUntil = endQ;
      }
      continue;
    }
    if (/^type(?:\s*\{|\s+[A-Za-z_$])/.test(s.slice(p, p + 40))) {
      scanUntil = p + 4;
      continue;
    }
    const clauseStart = p;
    let braceDepth = 0;
    let q = null;
    while (p < s.length) {
      const ch = s[p];
      if (q) {
        if (ch === "\\" && p + 1 < s.length) {
          p += 2;
          continue;
        }
        if (ch === q || ch === "\n" || ch === "\r") q = null;
        p++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        q = ch;
        p++;
        continue;
      }
      if (ch === "{") {
        braceDepth++;
        p++;
        continue;
      }
      if (ch === "}") {
        if (braceDepth > 0) braceDepth--;
        else {
          scanUntil = p;
          break;
        }
        p++;
        continue;
      }
      if (ch === ";") {
        scanUntil = p + 1;
        break;
      }
      if (braceDepth === 0 && s.startsWith("from", p) && (p === 0 || /\s|\}/.test(s[p - 1]))) {
        let qPos = p + 4;
        if (qPos < s.length && /\s/.test(s[qPos])) {
          while (qPos < s.length && /\s/.test(s[qPos])) qPos++;
          if (s[qPos] === '"' || s[qPos] === "'") {
            const qt = s[qPos];
            const endQ = s.indexOf(qt, qPos + 1);
            const nlIdx = s.indexOf("\n", qPos + 1);
            if (endQ !== -1 && (nlIdx === -1 || endQ < nlIdx)) {
              const source = s.slice(qPos + 1, endQ).trim();
              if (source) out.push({ index: m.index, clause: s.slice(clauseStart, p).trim(), source });
              scanUntil = endQ + 1;
              break;
            }
          }
        }
      }
      if (braceDepth === 0 && ch === "\n") {
        let np = p + 1;
        while (np < s.length && (s[np] === " " || s[np] === "\t")) np++;
        if (/^(?:import|export|const|let|var|function|class|type|interface)\b/.test(s.slice(np, np + 16))) {
          scanUntil = p;
          break;
        }
      }
      p++;
    }
    if (p >= s.length) scanUntil = s.length;
  }
  return out;
}

function denseOneLine(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "object") {
    let raw;
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = String(value);
    }
    return escLogLine(raw);
  }
  return escLogLine(
    String(value)
      .replace(/[\r\n]+/g, " ")
      .replace(/[ \t]{2,}/g, " ")
      .trim()
  );
}

/** A path in a `|`-separated dense line: `|` is legal in a file name and would forge extra fields. */
const densePath = (path) => String(path).replace(/\|/g, "\\x7c");

function formatDenseFindingLine(f, repoRoot, opts = {}) {
  const { ruleId, cat } = resolveCatalogRule(f?.ruleId);
  const tier = resolveFindingTier(f, cat);
  const locFile = f?.file ? toPosixPath(f.file, repoRoot) : f?.storyId || f?.route || f?.url || "global";
  const rawLine = Number(f?.line);
  const line = Number.isFinite(rawLine) && rawLine >= 1 ? Math.floor(rawLine) : 1;
  const loc = densePath(f?.file ? `${locFile}:${line}` : locFile);

  const measured =
    f?.measured !== undefined
      ? f.measured
      : f?.actual !== undefined
      ? f.actual
      : f?.wcagRatio !== undefined
      ? `wcag=${f.wcagRatio}:1`
      : f?.expr !== undefined
      ? f.expr
      : f?.value !== undefined
      ? f.value
      : f?.prop !== undefined
      ? f.prop
      : undefined;

  const expected =
    f?.expected !== undefined
      ? f.expected
      : f?.requiredWcag !== undefined
      ? `wcag>=${f.requiredWcag}:1`
      : f?.nearestToken !== undefined
      ? f.nearestToken
      : f?.replacement !== undefined
      ? f.replacement
      : undefined;

  const parts = [tier, ruleId, loc];
  if (f?.file && f?.storyId) parts.push(`story=${denseOneLine(f.storyId)}`);
  if (f?.file && f?.route) parts.push(`route=${denseOneLine(f.route)}`);
  if (f?.scope === "pre-existing") parts.push("scope=pre-existing");
  if (Array.isArray(f?.personaIds) && f.personaIds.length > 0) {
    parts.push(`p=${f.personaIds.join(",")}`);
  }
  if (measured !== undefined) parts.push(`m=${denseOneLine(measured)}`);
  if (expected !== undefined) parts.push(`e=${denseOneLine(expected)}`);
  const msgStr = denseOneLine(f?.message);
  if (msgStr) parts.push(msgStr);
  const fixStr = denseOneLine(f?.fix);
  if (fixStr) parts.push(`fix=${fixStr}`);
  const explicitHelp = denseOneLine(f?.help || f?.suggestion);
  const helpStr = explicitHelp || ((!fixStr && (!msgStr || opts.includeCatalogHelp) && cat?.help) ? denseOneLine(cat.help) : "");
  if (helpStr) parts.push(`help=${helpStr}`);
  return parts.join("|");
}

function resolveDenseFindingsLists(payload) {
  if (Array.isArray(payload)) {
    return { active: payload, waived: [], unused: [] };
  }
  const active = Array.isArray(payload.ciFindings)
    ? payload.ciFindings
    : Array.isArray(payload.ciFindings?.active)
    ? payload.ciFindings.active
    : Array.isArray(payload.active)
    ? payload.active
    : Array.isArray(payload.findings)
    ? payload.findings
    : [];
  const waived = Array.isArray(payload.ciFindings?.waived)
    ? payload.ciFindings.waived
    : Array.isArray(payload.waived)
    ? payload.waived
    : Array.isArray(payload.waivedFindings)
    ? payload.waivedFindings
    : Array.isArray(payload.waivers?.findings)
    ? payload.waivers.findings
    : [];
  const unused = Array.isArray(payload.ciFindings?.unusedIgnores)
    ? payload.ciFindings.unusedIgnores
    : Array.isArray(payload.unusedIgnores)
    ? payload.unusedIgnores
    : [];
  return { active, waived, unused };
}

function appendDensePayloadSections(lines, payload) {
  const r = payload.recon || (payload.recommendedMode && payload.topologyLabel ? payload : null);
  if (r) {
    const fws = (r.frameworks || r.stack?.frameworks || []).join(",") || "-";
    const dsPkgs = (r.designSystemPackages || r.stack?.designSystemPackages || []).join(",") || "-";
    lines.push(
      `RECON|mode=${r.recommendedMode || "P"}|surface=${r.surfaceMode || "persuade"}|maturity=${denseOneLine(r.estimatedMaturity || "-")}|fw=${fws}|ds=${dsPkgs}`
    );
  }
  const tok = payload.tokens || (payload.drift && payload.filesScanned ? payload : null);
  if (tok && tok.drift) {
    const d = tok.drift;
    const comp = d.tokenCompliancePct == null ? "N/A" : `${d.tokenCompliancePct}%`;
    lines.push(
      `TOKENS|ui=${tok.filesScanned?.uiAndStyle ?? 0}|dtcg=${tok.dtcgTokenCount ?? tok.dtcg?.tokenCount ?? 0}|compliance=${comp}|refs=${d.colorTokenRefs ?? 0}|hardcoded=${d.hardcodedColorHits ?? 0}|imp=${d.importantOverrides ?? 0}|offGrid=${d.offGridSpacingHits ?? 0}|orphans=${d.orphanCssVariableCount ?? 0}`
    );
    if (d.scaleClassification) {
      const sc = d.scaleClassification;
      const scCount = (v) => (typeof v === "number" ? v : Array.isArray(v) ? v.length : 0);
      lines.push(
        `SCALE|exact=${scCount(sc.exact)}|near=${scCount(sc.near)}|novel=${scCount(sc.novel)}|unresolved=${scCount(sc.unresolved)}`
      );
    }
    if (d.cssCensus) {
      const cc = d.cssCensus;
      lines.push(
        `CENSUS|z=${cc.uniqueZIndexes?.count ?? 0}|shadow=${cc.uniqueBoxShadows?.count ?? 0}|rad=${cc.uniqueBorderRadii?.count ?? 0}|fs=${cc.uniqueFontSizes?.count ?? 0}|spec=${cc.specificitySpikes?.count ?? 0}|oppPct=${cc.opportunityWeightedCompliancePct ?? "N/A"}`
      );
    }
  }
  const dm = payload.designMd && payload.schema !== "dsaf-ds-manifest/1" ? payload.designMd : payload.schema === "dsaf-design-md/1" ? payload : null;
  if (dm) {
    const passVal = dm.passed ?? dm.summary?.passed;
    const cf = dm.contrastFailures ?? dm.summary?.contrastFailures ?? 0;
    const pe = dm.pairsEvaluated ?? dm.contrast?.pairsEvaluated ?? 0;
    const gaps = dm.completenessGaps ?? dm.summary?.completenessGaps ?? 0;
    lines.push(
      `DESIGN_MD|file=${denseOneLine(dm.file || "DESIGN.md")}|fmt=${dm.format || dm.designMdFormat || "-"}|pass=${Boolean(passVal)}|contrastFail=${cf}/${pe}|gaps=${gaps}`
    );
  }
  const ad = payload.adoption || (payload.schema === "dsaf-adoption/1" ? payload : null);
  if (ad) {
    const adoptPct = ad.componentAdoptionPct == null ? "N/A" : `${ad.componentAdoptionPct}%`;
    const storyPct = ad.storyCoveragePct == null ? "N/A" : `${ad.storyCoveragePct}%`;
    lines.push(
      `ADOPTION|mode=${ad.mode || "?"}|pct=${adoptPct}|ds=${ad.dsInstances ?? 0}|raw=${ad.rawHtmlInstances ?? 0}|opp=${ad.totalOpportunities ?? 0}|spread=${ad.propsSpreadCount ?? 0}|inline=${ad.inlineStyleOverrides ?? 0}|cls=${ad.classNameColorSpacingOverrides ?? 0}|depr=${ad.deprecatedPropHits ?? 0}|stories=${storyPct}`
    );
  }
  const dc = payload.diffClassification || (payload.schema === "dsaf-diff-classifier/1" ? payload : null);
  if (dc) {
    const chFiles = Array.isArray(dc.changedFiles) ? dc.changedFiles : [];
    const shownFiles = chFiles.slice(0, 12).join(",") + (chFiles.length > 12 ? `,+${chFiles.length - 12}` : "");
    lines.push(
      `DIFF|bucket=${dc.bucket}|score=${dc.score}|appearanceOnly=${Boolean(dc.appearanceOnly)}|checks=${(dc.recommendedChecks || []).join(",")}|files=${shownFiles || "-"}`
    );
    if (Array.isArray(dc.interactionAffectingReasons) && dc.interactionAffectingReasons.length > 0) {
      lines.push(`DIFF_REASONS|${dc.interactionAffectingReasons.map((x) => denseOneLine(x)).join("; ")}`);
    }
  }
  const bd = payload.findingBaselineDiff || (payload.schema === "dsaf-baseline-diff/1" ? payload : null);
  if (bd) {
    lines.push(
      `BASELINE|pass=${Boolean(bd.passed)}|new=${bd.newCount ?? 0}|baselined=${bd.baselinedCount ?? 0}|resolved=${bd.resolvedCount ?? 0}|total=${bd.totalCurrent ?? 0}`
    );
  }
  const cl = payload.changedLines;
  if (cl && typeof cl === "object") {
    lines.push(
      `CHANGED_LINES|base=${denseOneLine(cl.baseRef)}|files=${cl.changedFiles ?? 0}|changed=${cl.changedCount ?? 0}|project=${cl.projectCount ?? 0}|preExisting=${cl.preExistingCount ?? 0}|preExistingFloor=${cl.preExistingByTier?.floor ?? 0}`
    );
  }
  if (payload.personas?.items) {
    const impacted = payload.personas.items.filter((p) => (p.impactedCount || 0) > 0);
    lines.push(
      `PERSONAS|count=${payload.personas.count}|src=${payload.personas.source || "signal"}|impacted=${impacted.map((p) => `${p.id}:${p.impactedCount}`).join(",") || "none"}`
    );
  } else if (payload.schema === "dsaf-personas/1" && Array.isArray(payload.personas)) {
    lines.push(`PERSONAS|count=${payload.personaCount ?? payload.personas.length}|uncapped=${Boolean(payload.uncapped)}`);
    for (const p of payload.personas) {
      lines.push(`P|${p.id}|${denseOneLine(p.axis)}|${denseOneLine(p.viewport)}|${denseOneLine(p.name)}`);
    }
  }
  if (payload.schema === "dsaf-doctor/1" && Array.isArray(payload.checks)) {
    lines.push(`DOCTOR|v=${payload.version || CI_REPORT_VERSION}|checks=${payload.checks.length}`);
    for (const c of payload.checks) {
      lines.push(`CHK|${c.id}|${c.status}|${denseOneLine(c.detail)}`);
    }
  }
  const fd = payload.figmaDiff || (payload.triangulationStatus ? payload : null);
  if (fd) {
    const s = fd.summary || {};
    lines.push(
      `FIGMA|status=${denseOneLine(fd.triangulationStatus)}|matched=${s.matchedCount ?? 0}/${s.figmaVariables ?? 0}|drift=${s.valueDriftCount ?? 0}|designOnly=${s.designOnlyCount ?? 0}|codeOnly=${s.codeOnlyCount ?? 0}`
    );
    if (fd.designMdDrift) {
      lines.push(
        `FIGMA_DESIGN_MD|checked=${fd.designMdDrift.checkedCount ?? 0}|mismatches=${fd.designMdDrift.valueMismatches?.length ?? 0}|missDm=${fd.designMdDrift.missingInDesignMd?.length ?? 0}|missCode=${fd.designMdDrift.missingInCode?.length ?? 0}`
      );
    }
  }
  if (payload.schema === "dsaf-ds-manifest/1") {
    const top = payload.topology || {};
    const toks = payload.tokens || {};
    const dmd = payload.designMd || {};
    const comps = payload.components || {};
    const grd = payload.guardrails || {};
    lines.push(
      `TOPOLOGY|mode=${top.mode || "P"}|surface=${top.surfaceMode || "persuade"}|maturity=${denseOneLine(top.maturity || "-")}|fw=${(top.frameworks || []).join(",") || "-"}|ds=${(top.designSystemPackages || []).join(",") || "-"}`
    );
    lines.push(
      `TOKENS_META|files=${toks.count ?? toks.files?.length ?? 0}|cssVars=${toks.cssVarCount ?? 0}|prefixes=${(toks.cssPrefixes || []).join(",") || "-"}|sample=${(toks.sampleVars || []).slice(0, 10).join(",") || "-"}`
    );
    lines.push(
      `DESIGN_MD_META|present=${Boolean(dmd.present)}|name=${denseOneLine(dmd.name || "-")}|dark=${Boolean(dmd.colors?.hasDarkParity)}|colors=${dmd.colors?.count ?? 0}`
    );
    lines.push(
      `COMPONENTS|count=${comps.count ?? 0}|zones=${(comps.zones || []).slice(0, 8).join(",") || "-"}|names=${(comps.names || []).slice(0, 15).join(",") || "-"}`
    );
    lines.push(`GUARDRAILS|present=${Boolean(grd.present)}|hook=${Boolean(grd.hookConfigured)}|ci=${Boolean(grd.ciGateConfigured)}`);
    if (payload.activeRulesSummary?.byTier) {
      const bt = payload.activeRulesSummary.byTier;
      lines.push(`CATALOG_RULES|floor=${bt.floor ?? 0}|reflex=${bt.reflex ?? 0}|finish=${bt.finish ?? 0}`);
    }
  }
  if (payload.schema === "dsaf-rules-for/1") {
    lines.push(`DOMAINS|${(payload.domains || []).join(",") || "-"}`);
    lines.push(`PATHS|${(payload.paths || []).join(",") || "-"}`);
    if (payload.summary?.byTier) {
      const bt = payload.summary.byTier;
      lines.push(`CATALOG_RULES|floor=${bt.floor ?? 0}|reflex=${bt.reflex ?? 0}|finish=${bt.finish ?? 0}`);
    }
    if (payload.tokenGuidance) {
      lines.push(
        `TOKEN_GUIDANCE|sem=${Boolean(payload.tokenGuidance.hasSemanticTokens)}|prefixes=${(payload.tokenGuidance.cssPrefixes || []).join(",") || "-"}|vars=${(payload.tokenGuidance.sampleVariables || []).slice(0, 10).join(",") || "-"}`
      );
    }
    if (payload.designMdConstraints?.present) {
      const dmc = payload.designMdConstraints;
      lines.push(
        `DESIGN_MD|file=${denseOneLine(dmc.file || "DESIGN.md")}|dark=${Boolean(dmc.hasDarkParity)}|colors=${(dmc.colors || []).length}`
      );
    }
    for (const rItem of payload.applicableRules || []) {
      const id = rItem.id || rItem.ruleId || "dsaf/unknown";
      const tier = rItem.tier || RULE_CATALOG[id]?.tier || "reflex";
      const help = denseOneLine(rItem.help || rItem.shortDescription || RULE_CATALOG[id]?.help || "");
      lines.push(`R|${id}|${tier}|${(rItem.domains || []).join(",") || "-"}|${help}`);
    }
  }
  if (payload.dryRun !== undefined && Array.isArray(payload.files)) {
    lines.push(
      `FIX|dryRun=${Boolean(payload.dryRun)}|beforeFloor=${payload.beforeFloor ?? 0}|afterFloor=${payload.afterFloor ?? 0}|files=${payload.files.length}`
    );
    for (const f of payload.files) {
      lines.push(`FP|${f.rel || f.file}|patches=${f.patchCount ?? 0}|skipped=${Boolean(f.skipped)}`);
    }
  }
  if (payload.ciVerdict && payload.ciVerdict.schema === "dsaf-ci-verdict/1") {
    const cv = payload.ciVerdict;
    lines.push(
      `VERDICT|status=${cv.status}|skipped=${cv.skippedCount ?? 0}|protected=${Boolean(cv.isProtectedBranch || cv.failOnSoftSkip)}|softSkipBlocked=${Boolean(cv.softSkipOnProtected)}`
    );
  }
  if (payload.schema === "dsaf-design-md-export/1") {
    const content = String(payload.content || "");
    lines.push(`DESIGN_MD_EXPORT|format=${denseOneLine(payload.exportFormat || "-")}|bytes=${Buffer.byteLength(content, "utf8")}`);
    for (const rawLine of content.split(/\r?\n/)) {
      if (rawLine) lines.push(`EXPORT|${denseOneLine(rawLine)}`);
    }
    for (const sk of payload.skipped || []) lines.push(`NOT_EXPORTED|${denseOneLine(sk.path)}|${denseOneLine(sk.reason)}`);
  }
  if (payload.schema === "dsaf-design-md-diff/1") {
    const t = payload.tokens || {};
    const fd = payload.findingsDelta || {};
    lines.push(
      `DESIGN_MD_DIFF|base=${denseOneLine(payload.baseFile || "-")}|head=${denseOneLine(payload.headFile || "-")}|added=${t.addedCount ?? 0}|removed=${t.removedCount ?? 0}|modified=${t.modifiedCount ?? 0}|floorDelta=${fd.floorDelta ?? 0}|contrastDelta=${fd.contrastFailureDelta ?? 0}|regression=${Boolean(payload.regression)}`
    );
    for (const a of (t.added || []).slice(0, 30)) lines.push(`TOK_ADD|${denseOneLine(a.token)}|${denseOneLine(a.value)}`);
    for (const r of (t.removed || []).slice(0, 30)) lines.push(`TOK_REM|${denseOneLine(r.token)}|${denseOneLine(r.value)}`);
    for (const m of (t.modified || []).slice(0, 30)) lines.push(`TOK_MOD|${denseOneLine(m.token)}|${denseOneLine(m.before)}->${denseOneLine(m.after)}`);
  }
  if (payload.schema === "dsaf-inspect/1") {
    lines.push(`INSPECT|selector=${denseOneLine(payload.selector || "-")}|found=${Boolean(payload.found)}|url=${denseOneLine(payload.url || "-")}`);
    if (payload.element && typeof payload.element === "object") {
      const el = payload.element;
      const bb = el.bbox || {};
      const ty = el.typography || {};
      const co = el.colors || {};
      lines.push(
        `EL|tag=${denseOneLine(el.tag || "-")}|role=${denseOneLine(el.role || "-")}|name=${denseOneLine(el.accessibleName || "")}|focusable=${Boolean(el.focusable)}|bbox=${bb.width ?? 0}x${bb.height ?? 0}`
      );
      lines.push(
        `STYLE|font=${denseOneLine(ty.fontFamily || "-")}|size=${ty.fontSizePx ?? "-"}|wcag=${co.wcagContrast ?? "-"}|fg=${denseOneLine(co.color || "-")}|bg=${denseOneLine(co.backgroundColor || "-")}`
      );
      const varEntries = Object.entries(el.cssCustomProperties || {}).slice(0, 20);
      if (varEntries.length > 0) {
        lines.push(`CSS_VARS|${varEntries.map(([k, v]) => `${denseOneLine(k)}=${denseOneLine(v)}`).join(";")}`);
      }
    }
    for (const h of (payload.hints || []).slice(0, 10)) lines.push(`HINT|${denseOneLine(h)}`);
  }
}

export function formatDenseOutput(payload, opts = {}) {
  const repoRoot = opts.repoRoot || null;
  if (payload === null || payload === undefined || typeof payload !== "object") {
    return `DSAF v${CI_REPORT_VERSION} val=${denseOneLine(payload)}\n`;
  }

  const { active, waived, unused } = resolveDenseFindingsLists(payload);
  const isCatalogOnly =
    !Array.isArray(payload) && (payload.schema === "dsaf-ds-manifest/1" || payload.schema === "dsaf-rules-for/1");
  const rawCounts =
    Array.isArray(payload) || isCatalogOnly
      ? null
      : payload.ciGate || payload.ciFindings?.counts || payload.counts || payload.summary?.byTier || payload.summary || null;
  const floorCount =
    rawCounts?.floor ?? rawCounts?.floorFindings ?? active.filter((f) => resolveFindingTier(f, resolveCatalogRule(f?.ruleId).cat) === "floor").length;
  const reflexCount =
    rawCounts?.reflex ?? rawCounts?.reflexFindings ?? active.filter((f) => resolveFindingTier(f, resolveCatalogRule(f?.ruleId).cat) === "reflex").length;
  const finishCount =
    rawCounts?.finish ?? rawCounts?.finishFindings ?? active.filter((f) => resolveFindingTier(f, resolveCatalogRule(f?.ruleId).cat) === "finish").length;
  const waivedCount = rawCounts?.waived ?? rawCounts?.waivedFindings ?? waived.length;
  const unusedCount = rawCounts?.unusedIgnores ?? unused.length;

  const passedVal = Array.isArray(payload) ? floorCount === 0 : payload.passed ?? payload.allPassed ?? payload.summary?.passed;
  const verdict = passedVal === true ? "PASS" : passedVal === false ? "FAIL" : "INFO";
  const schema = Array.isArray(payload) ? "dsaf-findings/1" : payload.schema || "dsaf-report/1";
  const formatDenseTarget = (rawTarget) => {
    const s = String(rawTarget);
    if (!repoRoot || !isAbsolute(s)) return s;
    const absRoot = resolve(String(repoRoot));
    const absTarget = resolve(s);
    if (absTarget === absRoot) return basename(absRoot) || ".";
    const rel = toPosixPath(absTarget, absRoot);
    if (rel && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)) return rel;
    return basename(absTarget) || ".";
  };
  const targetStr = !Array.isArray(payload) && payload.target ? `|target=${densePath(denseOneLine(formatDenseTarget(payload.target)))}` : "";

  const lines = [
    `DSAF v${CI_REPORT_VERSION}|${schema}|${verdict}|floor=${floorCount}|reflex=${reflexCount}|finish=${finishCount}|waived=${waivedCount}|unused=${unusedCount}${targetStr}`,
  ];

  if (!Array.isArray(payload)) {
    appendDensePayloadSections(lines, payload);
  }

  const activeSet = new Set(active);
  for (const f of active) {
    lines.push(formatDenseFindingLine(f, repoRoot, opts));
  }
  for (const w of waived) {
    const { ruleId } = resolveCatalogRule(w?.ruleId);
    const loc = w?.file ? `${densePath(toPosixPath(w.file, repoRoot))}:${Math.max(1, Math.floor(Number(w.line) || 1))}` : "global";
    lines.push(`W|${ruleId}|${loc}|${denseOneLine(w?.waiverReason || w?.reason || w?.message || "waived")}`);
  }
  for (const u of unused) {
    if (activeSet.has(u)) continue;
    const { ruleId } = resolveCatalogRule(u?.ruleId);
    const loc = u?.file ? `${densePath(toPosixPath(u.file, repoRoot))}:${Math.max(1, Math.floor(Number(u.line) || 1))}` : "global";
    if (
      active.some(
        (f) =>
          f &&
          (f.ruleId === "dsaf/unused-ignore" || f.ruleId === "dsaf/waiver-malformed") &&
          f.ruleId === ruleId &&
          f.file === u?.file &&
          Number(f.line || 1) === Number(u?.line || 1) &&
          f.message === u?.message
      )
    ) {
      continue;
    }
    lines.push(`U|${ruleId}|${loc}|${denseOneLine(u?.message || "unused-ignore")}`);
  }

  return lines.map(escLogLine).join("\n") + "\n";
}

// The self-test suite lives in ci-report-selftest.mjs and is loaded only for --self-test, so normal imports of ci-report.mjs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./ci-report-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("ci-report-selftest.mjs")) throw err;
    console.error("ERROR: node skill/scripts/ci-report.mjs --self-test needs ci-report-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    CI_REPORT_MODULE_URL: import.meta.url,
    applyCentralWaivers,
    applyGateProfile,
    applyVendoredDemotion,
    applyFileKindDemotion,
    fileKindOf,
    dropOgTemplateStyleFindings,
    detectVendoredFiles,
    detectVendoredMarker,
    formatVendoredSummary,
    markVendoredInDiff,
    vendoredHeldByLock,
    vendoredFilesSection,
    applyIgnores,
    assertCatalogFloor,
    assertFailOn,
    assertGateProfile,
    assertPathWithinRoot,
    assertWritableOutputDir,
    assertWritableOutputFile,
    blankCssCustomPropDeclsPreservingLines,
    blankStyledTemplateCustomPropsPreservingLines,
    canStartJsTemplateLiteral,
    CI_REPORT_VERSION,
    classifyOpenMarkupEnd,
    cleanStyleBlockTextPreservingLines,
    cliErrorEnvelope,
    computeCiVerdict,
    computeJsOuterStringSpans,
    computeMarkupJsOuterStringSpans,
    denseOneLine,
    endsWithGenericTaggedTemplate,
    escMdInline,
    escMdProseCell,
    exitAfterStdoutFlush,
    extractDangerouslySetInnerHtmlExprSpans,
    extractImportantStyleSurfacePreservingLines,
    extractRealStyleBlocks,
    extractStyledAttrsStyleValueSpans,
    extractTwArbitraryBracket,
    findAstroFrontmatterEnd,
    findBalancedDelimEndSimple,
    findCssInJsTemplateRanges,
    findHardcodedColorFunctions,
    findLineCommentStartOnLine,
    findScriptCloseRaw,
    findStyleCloseRaw,
    findStyleJsxSingleLineStringSpans,
    findSvelteStyleDirectives,
    findSvgBlockRanges,
    formatDenseOutput,
    formatGithubAnnotations,
    formatGithubStepSummary,
    formatSarif,
    isBoilerplateReason,
    isCtrlParenAt,
    isDirectCliEntry,
    isNonCallHelperDecl,
    isTokenDefinitionHeader,
    isTokenizedColorFn,
    isTokenizedTwArbitraryColor,
    isValidJsObjKeyPos,
    isWsChar,
    loadWaivers,
    maskCssQuotedStringsInTemplatePreservingLines,
    maskCssQuotedStringsPreservingLines,
    maskCssUrlsPreservingLines,
    maskedCharsStr,
    maskMarkupProsePreservingLines,
    maskProseAndDocStringsPreservingLines,
    maskRangePreservingLines,
    MAX_MARKUP_NEST_DEPTH,
    normalizeJsCssQuoteEscapesPreservingOffsets,
    normalizeJsCssQuoteEscapesWithMap,
    offsetToLineAndColumn,
    parseInlineIgnores,
    parseRuleSet,
    parseWaivers,
    portableTargetPath,
    RULE_CATALOG,
    ruleGatesInProfile,
    scanCommentsPreservingLines,
    scanMarkupContexts,
    skipJsRegexInExpr,
    skipJsxElementIfAllowed,
    stripCommentsPreservingLines,
    stripCssCommentsInTemplatePreservingLines,
    stripRawCssCommentsPreservingLines,
    stripTokenBlocksPreservingLines,
    stripTrailingTsCastEnd,
    transformStyleJsxCssSpansPreservingJs,
    unwrapStaticJsPropKey,
    waiverSnippetHash,
    waiverToday,
    writeValidatedOutputFile,
  });
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      strict: true,
      allowPositionals: false,
      options: {
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (values.help) {
    console.log("Usage: node skill/scripts/ci-report.mjs [--self-test] [--help]");
    process.exit(0);
  }
  if (values["self-test"]) process.exit(await runSelfTest());
  console.log("ci-report.mjs provides SARIF 2.1.0, GitHub annotations, and 3-tier waiver helpers for DSAF scripts. Pass --self-test to verify.");
}

// main() is async only so --self-test can load its suite on demand; a top-level await would make this module
// asynchronous, and `require()` of an ES module fails for asynchronous modules.
if (isDirectCliEntry(import.meta.url)) main().catch((err) => process.nextTick(() => { throw err; }));
