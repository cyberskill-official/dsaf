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
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep, win32 as win32Path } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";
import { parseArgs } from "node:util";
import { RULE_METADATA, ruleHelpUri } from "./rule-metadata.mjs";
import { attachCustomCatalog, buildCatalog, catalogEntryOf, customCatalogEntryOf } from "./rule-registry.mjs";
import { applyConfigRules, configFilesNaming, ignoreMatcher, isAncestorBase, loadConfig, LOCK_KEYS, lockSourcesOf } from "./config.mjs";
import { canonPathSimple as sharedCanonPathSimple, decodeSourceBytes, writeFileAtomicSafe, slashPath } from "./lib/fs-safe.mjs";
import { advanceTemplateEscapeInsideQuote, advanceTemplateEscapeOutsideQuote, computeJsOuterStringSpans, extractStyledAttrsStyleValueSpans, findBalancedDelimEndSimple, findCssInJsTemplateRanges, findRawNonJsxStyleSpans, findStyleJsxCssStringSpans, findStyleJsxTemplateRanges, findTemplateBlockCommentEnd, findTemplateLineCommentEnd, hasJsxScriptTag, hasSortedSpanAt, htmlCommentCloseAt, isCtrlParenAt, isNonCallHelperDecl, isNonJsxTypeScriptPath, isTemplateCssLineCommentStart, isValidJsObjKeyPos, markupFileOptions, maskRangePreservingLines, mergeSortedSpans, normalizeJsCssQuoteEscapesWithMap, offsetToLine, quotedEscLen, scanCommentsPreservingLines, scanMarkupContexts, skipJsRegexInExpr, skipJsxElementIfAllowed, skipTemplateCssUnquotedUrl, skipTsGenericArgsInSrc, stripCommentsPreservingLines, TEMPLATE_TAG_RE, templateCommentSpans } from "./lib/source-lexer.mjs";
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
  // Settings that change what `git diff` prints, at git's own defaults: the verdict must not depend on .git/config.
  // (core.precomposeUnicode, core.ignoreCase and core.symlinks describe the file system and stay as they are.)
  "diff.context=3",
  "diff.interHunkContext=0",
  "diff.algorithm=myers",
  "diff.indentHeuristic=true",
  "diff.renames=true",
  "diff.renameLimit=5000", // about 15 seconds at the limit; without one, 20,000 moved files take minutes
  "diff.noprefix=false",
  "diff.mnemonicPrefix=false",
  "diff.srcPrefix=a/",
  "diff.dstPrefix=b/",
  "diff.relative=false",
  `diff.orderFile=${GIT_NULL_DEV}`,
  "diff.suppressBlankEmpty=false",
  "diff.wsErrorHighlight=none",
  "diff.colorMoved=no",
  "diff.colorMovedWS=no",
  "color.ui=false",
  "color.diff=false",
  "color.status=false",
  `core.attributesFile=${GIT_NULL_DEV}`,
  "core.ignoreStat=false", // true hides edits in the work tree
  "core.checkStat=default",
  "core.trustctime=true",
  "core.untrackedCache=false",
  "core.bigFileThreshold=512m",
  "core.useReplaceRefs=false", // refs/replace shows another commit or file under the same id
  "protocol.ext.allow=never",
  "protocol.file.allow=user",
];
// Subcommands that read work-tree files (or may invoke filters/textconv), which runs `filter=<driver>` or `diff.<driver>`.
const GIT_WORKTREE_READERS = new Set(["diff", "diff-files", "diff-index", "status", "show"]);
const GIT_DIFF_READERS = new Set(["diff", "diff-files", "diff-index", "diff-tree", "show", "log", "whatchanged"]);

/**
 * The program a bare command name starts on win32, as an absolute path from PATH, or null. Windows looks in the current
 * directory first, so `git` run inside an audited repository would start a git.exe committed there. Empty and relative
 * PATH entries are skipped for the same reason. On other platforms the name is returned: only PATH is searched there.
 */
export function programPath(name, { platform = process.platform, env = process.env, exists = existsSync } = {}) {
  if (platform !== "win32") return name;
  const path = Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1] || "";
  for (const raw of path.split(";")) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1");
    if (!/^(?:[a-z]:[\\/]|\\\\)/i.test(dir)) continue;
    const file = win32Path.join(dir, `${name}.exe`);
    if (exists(file)) return file;
  }
  return null;
}
/** spawnSync for git, without the Windows lookup in the current directory. */
function spawnGit(args, options) {
  const git = programPath("git");
  if (git) return spawnSync(git, args, options);
  return { status: null, signal: null, stdout: "", stderr: "", error: Object.assign(new Error("spawnSync git ENOENT"), { code: "ENOENT" }) };
}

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
    const res = spawnGit(["config", scope, "--includes", "-z", "--get-all", "safe.directory"], { encoding: "utf8", env: probeEnv, cwd: tmpdir() });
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
  // In a partial clone `cat-file` starts a fetch for each object that is missing (changed-lines.mjs gets them in one).
  if (subCmd === "cat-file") childEnv.GIT_NO_LAZY_FETCH = "1";
  const base = ["-C", absDir, "--no-pager"];
  for (const kv of GIT_SAFE_CONFIG) base.push("-c", kv);
  for (const sd of inheritedSafeDirectories(callerEnv)) base.push("-c", `safe.directory=${sd}`);
  const spawnOpts = { encoding: "utf8", maxBuffer: opts.maxBuffer ?? 50 * 1024 * 1024, env: childEnv };
  if (subCmd === "diff") {
    // Outside a work tree (including a bare-shaped directory git refused to use) `git diff a b` silently turns into
    // `git diff --no-index`, comparing two paths on disk: never that.
    const wt = spawnGit([...base, "rev-parse", "--is-inside-work-tree"], spawnOpts);
    if (wt.error) return wt;
    if (wt.status !== 0 || String(wt.stdout).trim() !== "true") {
      return { status: 128, signal: null, stdout: "", stderr: String(wt.stderr || "").trim() || "fatal: not inside a git work tree", error: undefined };
    }
  }
  if (GIT_WORKTREE_READERS.has(subCmd)) {
    // The driver names come from the repository, so they cannot be listed in advance: read them (reading config runs
    // nothing) and empty each one. A name git cannot take as `-c` (it contains "=") stops the command instead.
    const cfg = spawnGit([...base, "config", "-z", "--get-regexp", "^filter\\."], spawnOpts);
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
    const dcfg = spawnGit([...base, "config", "-z", "--get-regexp", "^diff\\."], spawnOpts);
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
  const finalSpawnOpts = { ...spawnOpts, ...(opts.encoding !== undefined ? { encoding: opts.encoding } : {}), ...(opts.input !== undefined ? { input: opts.input } : {}) };
  return spawnGit([...base, ...args], finalSpawnOpts);
}

/** The ref rule of every option that takes one: non-empty, no leading '-', no whitespace or NUL. Returns the trimmed ref or throws. */
export function assertSafeGitRef(ref, label = "--changed-lines") {
  const clean = typeof ref === "string" ? ref.trim() : "";
  if (!clean || clean.startsWith("-") || clean.includes("\0") || /\s/.test(clean)) {
    throw new Error(`Invalid ${label} ref: ${JSON.stringify(String(ref ?? ""))}`);
  }
  return clean;
}

/**
 * The commit id a ref names, or null when it names none. Every caller passes the id on, so that one run never resolves a
 * name twice. git reads `origin/main` as refs/tags/origin/main before the branch, with a warning at most: a tag with the
 * name of the base branch would then choose what a gate compares with. So a name that stands for different commits throws.
 */
export function resolveGitRef(dir, ref, label = "--changed-lines") {
  const clean = assertSafeGitRef(ref, label);
  const git = (args) => {
    const res = runSafeGit(dir, args);
    if (res.error) throw new Error(`${label} ${escCtl(clean)}: failed to run git (${escCtl(res.error.message)})`);
    return res.status === 0 ? String(res.stdout || "").trim() : "";
  };
  const commit = git(["rev-parse", "--verify", "--quiet", `${clean}^{commit}`]);
  // The name before ~1, ^2 or @{u}. A full object id is never read as a name, and HEAD, FETCH_HEAD and the like come from .git itself.
  const name = /^(?:[^~^:@]|@(?!\{))+/.exec(clean)?.[0] || "";
  if (!commit || !name || name === "@" || name.startsWith("refs/") || /^(?:[A-Z_]*HEAD|[0-9a-f]{40}|[0-9a-f]{64})$/.test(name)) return commit || null;
  const found = new Map();
  for (const full of [`refs/${name}`, `refs/tags/${name}`, `refs/heads/${name}`, `refs/remotes/${name}`, `refs/remotes/${name}/HEAD`]) {
    const id = git(["rev-parse", "--verify", "--quiet", `${full}^{commit}`]);
    if (id) found.set(full, id);
  }
  // A tag can also have the name of an abbreviated commit id.
  if (found.size > 0 && /^[0-9a-f]{4,63}$/.test(name)) {
    for (const id of git(["rev-parse", `--disambiguate=${name}`]).split("\n")) if (id && git(["cat-file", "-t", id]) === "commit") found.set(id, id);
  }
  if (new Set(found.values()).size > 1) {
    throw new Error(`${label} ${escCtl(clean)}: '${escCtl(name)}' is ambiguous, it names ${[...found].map(([full, id]) => `${escCtl(full)} (${id.slice(0, 12)})`).join(" and ")}. Pass the full name (for example ${escCtl([...found.keys()].at(-1))}) or a commit id.`);
  }
  return commit;
}

export const CI_REPORT_VERSION = DSAF_VERSION;

/** Every built-in rule by id, built by rule-registry.mjs from legacy-rules.mjs and the `meta` of the module rules. */
export const RULE_CATALOG = buildCatalog(catalogEntryOf);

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
 * unless the policy accepts them; `unsupported-extension`, `unsupported-template-language`, `dsaf-output`, `symlink-outside-target` and
 * `symlink-to-excluded` do not.
 */
export const isUnjudgedSkip = (reason) => /^(?:too-large|binary-content)\b/.test(String(reason || ""));

/** Order of `files.skipped`: the files that fail the gate first, so that a shortened list still names them; then by path. */
export const cmpSkipped = (a, b) => isUnjudgedSkip(b.reason) - isUnjudgedSkip(a.reason) || String(a.path).localeCompare(String(b.path), "en");

/** How a caller names the option it was given in a lock conflict: the CLI flag, the API option or the MCP parameter. */
const LOCK_CONFLICT_LABEL = {
  cli: (key, value) =>
    key === "gateVendored" ? "--gate-vendored" : key === "failOnUnanalysed" ? (value ? "--fail-on-unanalysed" : "--no-fail-on-unanalysed") : `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} ${value}`,
  api: (key, value) => `${key} '${value}'`,
  mcp: (key, value) => `'${key}' ${value}`,
};

/**
 * The one check that a flag, API option or MCP parameter does not change a setting the config locks: profile, ruleSet,
 * maxFileSize (or its alias maxFileBytes), failOnUnanalysed, gateVendored. `requested` holds what the caller was given;
 * undefined, null and an empty string mean "not given" (pass the raw request, not a value resolved from the config).
 * Throws on the first conflict.
 */
export function assertFlagsRespectLocks(config, requested, via = "api") {
  if (!config?.locked?.length) return;
  const bool = (v) => (v === undefined || v === null ? undefined : Boolean(v));
  const ruleSet = (v) => parseRuleSet(v)?.join(".");
  for (const [key, asked, set] of [
    ["profile", requested.profile, config.profile],
    ["ruleSet", ruleSet(requested.ruleSet), ruleSet(config.ruleSet)],
    ["maxFileSize", requested.maxFileBytes ?? requested.maxFileSize, config.maxFileSize],
    ["failOnUnanalysed", bool(requested.failOnUnanalysed), config.failOnUnanalysed], // unset is a third policy: asking for either value changes it
    ["gateVendored", bool(requested.gateVendored), Boolean(config.gateVendored)],
  ]) {
    if (asked === undefined || asked === null || asked === "" || asked === set || !config.locked.includes(key)) continue;
    const shown = key === "profile" || key === "ruleSet" ? `"${set ?? "unset"}"` : config[key] ?? "unset";
    throw new Error(`${LOCK_CONFLICT_LABEL[via](key, asked)} conflicts with "${key}": ${shown}, locked by ${config.path || config.lockedBy || "config"}`);
  }
}

/**
 * The "failOnUnanalysed" policy of a run: true (zero files analysed or any skipped file fails the gate), false (no
 * unanalysed file does), undefined (the default: files skipped for size or content fail). `requested` is the flag or
 * API option, `config` the loaded dsaf.config.json; assertFlagsRespectLocks has checked the one against the other.
 */
export function resolveUnanalysedMode(requested, config = null) {
  if (requested !== undefined && requested !== null) return Boolean(requested);
  return typeof config?.failOnUnanalysed === "boolean" ? config.failOnUnanalysed : undefined;
}

/** Whether the files a run left unanalysed fail its gate under `mode` (resolveUnanalysedMode). `cov` is the `files` block. */
export function unanalysedGateFails(cov, mode) {
  if (!cov || mode === false) return false;
  if (mode === true) return cov.analysed === 0 || cov.skippedCount > 0;
  return (cov.unjudgedCount || 0) > 0;
}

/** Lines for a text report that name the way out for each kind of unanalysed file that fails or stops the run. They name
 * no exit code: a blocking finding turns the 3 of an incomplete run into 1, and a failed file the 1 of a skipped one into 3. */
export function unanalysedWayOut(cov, mode) {
  const out = [];
  if (!cov) return out;
  if ((cov.failed || []).some((x) => /^timeout\b/.test(String(x?.reason || "")))) {
    out.push('A file ran past the per-file time limit, so the run is incomplete: raise DSAF_FILE_TIMEOUT_MS (milliseconds) or leave the file out with "ignores" in dsaf.config.json.');
  }
  if (mode !== false && (cov.unjudgedCount || 0) > 0) {
    out.push(
      `${cov.unjudgedCount} supported file${cov.unjudgedCount === 1 ? " was" : "s were"} skipped for size or content, which fails the gate: ${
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
 * The one gate decision (`dsaf-ci-verdict/1`): status and exit code from the findings that gate (after profile, config,
 * waivers, baseline and --changed-lines), the files coverage, the skipped checks and the policy flags. `check`, `audit`,
 * `hook check`, `tokens` and the MCP tools all take theirs from here; the priority order is in docs/exit-codes.md.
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
  runtimeIncomplete = false, // a page of the browser audit was not analysed: exit 3 ahead of the gate's 1, as in `dsaf runtime`
} = {}) {
  const blockingFindings = failOnBlockingCount(failOn, { floor: floorCount, reflex: reflexCount, finish: finishCount });
  // Coverage (A4): "0 findings" is only a pass for files that were actually analysed.
  const cov = files && typeof files === "object" ? files : null;
  const otherFails = Array.isArray(gateFailures) ? gateFailures.filter(Boolean) : [];
  const unanalysedFails = unanalysedGateFails(cov, failOnUnanalysed);
  const gateFails = unanalysedFails ? [...otherFails, "unanalysed-files"] : otherFails;
  let coverageStatus = !cov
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
  if (runtimeIncomplete) {
    status = "incomplete";
    exitCode = 3;
    if (cov) coverageStatus = "incomplete";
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

/** Whether `config` defines the rule in `customRules`: the name "customRules" in `locked` then stands for its id. Any namespace can. */
export const isCustomRuleOf = (normId, config) => Array.isArray(config?.customRules) && config.customRules.some((r) => r?.id === normId);

/**
 * Whether `locked` names the rule (by its id, or as one of the locked `customRules`), so that no profile and no rule-set pin may lower it: neither those of a config that
 * extends the locked one, nor a flag, nor DSAF_PROFILE. A level that the config itself gives the rule ("warn", "off")
 * is applied as always (config.mjs applyConfigRules); a config below the lock cannot set one (config.mjs assertLocks).
 */
export function ruleHeldByLock(ruleId, config) {
  if (!Array.isArray(config?.locked) || config.locked.length === 0 || typeof ruleId !== "string") return false;
  const normId = normalizeRuleId(ruleId);
  if (!config.locked.includes(ruleId) && !config.locked.includes(normId) && !(config.locked.includes("customRules") && isCustomRuleOf(normId, config))) return false;
  const level = config.rules && Object.prototype.hasOwnProperty.call(config.rules, normId) ? config.rules[normId] : undefined;
  return level !== "warn" && level !== "off";
}

/**
 * Re-tier findings for a gate profile and an optional pinned rule set. Demoted findings keep their rule id and
 * gain `demotedBy`. With `ruleSet`, findings of rules newer than that version are reported at Finish (never gate),
 * so upgrading dsaf cannot turn a green build red until the team moves the pin. A rule that `config` locks
 * (ruleHeldByLock) is judged as under "strict" without a pin.
 */
export function applyGateProfile(findings, profile = "strict", { ruleSet = null, config = null } = {}) {
  if (!Array.isArray(findings)) return findings;
  const parsedRuleSet = parseRuleSet(ruleSet);
  const tierLow = (f) => String(f?.tier || "").trim().toLowerCase();
  // A finding lowered for its file kind (applyFileKindDemotion) already went through the profile: leave it as it is.
  if (parsedRuleSet) {
    findings = findings.map((f) =>
      f && !f.fileKind && tierLow(f) !== "finish" && ruleIsNewerThan(f.ruleId, parsedRuleSet, profile) && !ruleHeldByLock(f.ruleId, config)
        ? { ...f, tier: "finish", severity: "note", demotedBy: `rule-set:${parsedRuleSet.join(".")}` }
        : f
    );
  }
  return findings.map((f) => {
    if (!f || f.fileKind) return f;
    if (profile === "strict" || ruleHeldByLock(f.ruleId, config)) {
      // strict: axe best-practice rules block the gate too.
      return f.engine === "axe" && tierLow(f) === "reflex" && (f.tags || []).includes("best-practice") ? { ...f, tier: "floor", severity: "error" } : f;
    }
    return tierLow(f) === "floor" && !ruleGatesInProfile(f.ruleId, profile, f) ? { ...f, tier: "reflex", severity: "warning", demotedBy: `profile:${profile}` } : f;
  });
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
    const rel = slashPath(String(f?.rel ?? ""));
    if (!rel || out.has(rel)) continue;
    if (byGlob.length > 0 && f.full) {
      const relCfg = canonCfgDir ? slashPath(relative(canonCfgDir, canonicalizePathWithAncestor(f.full))) : rel;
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
 * (`changedLines.entryFor`, paths like the keys of `vendored`) and was not already vendored before it. A new, copied or
 * untracked file is always marked, and so is one of a moved submodule. Output that git ignores is not part of the diff. A modified or renamed file keeps its marker only when the file as it was at the merge base
 * (`readBaseHead(path)`, default `changedLines.readBaseHead` from gitChangedLines) already carried a marker in a
 * comment of its head. Reading the base, and not which lines the diff touched, is what closes the indirect routes:
 * lines deleted above an old "DO NOT EDIT" so that it enters the head window, or a comment opened around it, leave
 * the marker line itself untouched. Without a base reader a changed file is marked: the check fails closed. Config
 * entries are never marked: the config file is reviewed (and can be `locked`). Returns `vendored`.
 */
export function markVendoredInDiff(vendored, changedLines, { readBaseHead = changedLines?.readBaseHead } = {}) {
  for (const [key, entry] of vendored || []) {
    if (entry.marker === "config") continue;
    const ch = typeof changedLines?.entryFor === "function" ? changedLines.entryFor(key) : changedLines?.files?.get?.(key);
    if (!ch || ch.status === "ignored") continue; // not in the diff: the file, marker included, is as it was at the merge base
    let vendoredAtBase = false;
    if (ch.lines !== "all" && typeof readBaseHead === "function") {
      const basePath = changedLines.baseOf?.(key).path || (typeof ch.from === "string" && ch.from ? ch.from : key);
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
function lockCoveringNames(finding, config) {
  const rawIds = Array.isArray(finding?.lockedRuleIds) ? finding.lockedRuleIds : [finding?.ruleId];
  const candidateRuleIds = [];
  let hasCustom = false;
  for (const id of rawIds) {
    if (typeof id !== "string" || !id.trim()) continue;
    const norm = normalizeRuleId(id);
    candidateRuleIds.push(id, norm);
    if (isCustomRuleOf(norm, config)) hasCustom = true;
  }
  return [...new Set(["profile", "allowFloorWaivers", ...candidateRuleIds, ...(hasCustom ? ["customRules"] : [])])].filter(
    (n) => typeof n === "string" && config.locked.includes(n)
  );
}

export function vendoredHeldByLock(finding, entry, config) {
  const locked = Array.isArray(config?.locked) ? config.locked : [];
  if (locked.length === 0) return false;
  const covering = lockCoveringNames(finding, config);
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
const STORY_FILE_KIND_RE = /\.(?:stories|story)\.[^/]+$|(?:^|\/)(?:stories|__stories__)\//i;
const EXAMPLE_FILE_KIND_RE = /\.examples?\.[^/]+$|(?:^|\/)(?:examples|demos?)\//i;

/** "story", "example" or null for a file path (see STORY_FILE_KIND_RE and EXAMPLE_FILE_KIND_RE). */
export function fileKindOf(filePath) {
  const p = typeof filePath === "string" ? slashPath(filePath) : "";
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
  const covering = lockCoveringNames(finding, config);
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
export const OG_TEMPLATE_FILE_RE = /(?:^|\/)(?:(?:opengraph|twitter|open-graph|og)-image(?:\.[\w-]+)*\.[cm]?[jt]sx?|[^/]+\.(?:satori|takumi)\.(?:vue|[cm]?[jt]sx?))$|(?:^|\/)OgImage\/[^/]+\.vue$/i;

export function isOgTemplateFile(filePath) {
  return OG_TEMPLATE_FILE_RE.test(typeof filePath === "string" ? slashPath(filePath) : "");
}

export function hasOgRasterizerEvidence(raw, filePath = "") {
  const s = typeof raw === "string" ? raw : "";
  if (!s.trim()) return /\.(?:satori|takumi)\.|(?:^|\/)OgImage\//i.test(slashPath(filePath || ""));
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
// Only when a dsaf script is the program being run: not when this module is imported as a library, and not in a worker
// thread (same argv), where process.exit would end the thread without the reason.
if (isMainThread && process.argv[1] && !process.argv.includes("--self-test") && canonPathSimple(dirname(process.argv[1])) === canonPathSimple(dirname(fileURLToPath(import.meta.url)))) {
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

// The delimiters of the comments that templateCommentSpans finds.
const TEMPLATE_COMMENT_OPEN_RE = /^(?:\{\{~?!(?:--)?|\{\{--|\{\{(?:- )?\/\*|\{#[-+~]?|\{\*|<%--|<%-?#|<#--|@\*|\{%[-+~]?\s*(?:#|comment\b[^%]*%\})|\/\*|\/\/|#)/;
const TEMPLATE_COMMENT_CLOSE_RE = /(?:--~?\}\}|\*\/\s*-?\}\}|\}\}|[-+~]?#\}|\*\}|--%>|-?%>|-->|\*@|\{%[-+~]?\s*endcomment\s*[-+~]?%\}|[-+~]?%\}|\*\/)$/;

/** How the comments of a file are read, by its extension. */
function commentScanOptions(filePathStr, options) {
  const lowerFp = filePathStr.toLowerCase();
  const isCssOnlyFile = /\.(?:css|scss|sass|less|pcss|postcss)$/i.test(lowerFp);
  const markupOpts = markupFileOptions(filePathStr);
  const sfcScanOpts = markupOpts.isMarkupSfc
    ? markupOpts
    : isCssOnlyFile
    ? { allowJsx: false, filePath: filePathStr }
    : {
        ...(options?.isMarkupSfc !== undefined ? { isMarkupSfc: Boolean(options.isMarkupSfc) } : {}),
        ...(options?.braceExprs !== undefined ? { braceExprs: Boolean(options.braceExprs) } : {}),
        ...(options?.mustacheExprs !== undefined ? { mustacheExprs: Boolean(options.mustacheExprs) } : {}),
        ...(options?.allowJsx !== undefined ? { allowJsx: Boolean(options.allowJsx) } : {}),
        filePath: filePathStr,
      };
  return { lowerFp, isCssOnlyFile, sfcScanOpts };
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
  const { lowerFp, isCssOnlyFile, sfcScanOpts } = commentScanOptions(filePathStr, options);
  const { cleaned, tokens } = scanCommentsPreservingLines(s, true, false, sfcScanOpts);
  let allTokens = [...(tokens || [])];
  const cleanChars = cleaned.split("");
  if (/\.html?$/i.test(filePathStr) && s.includes("dsaf-ignore")) {
    // A comment of a template engine holds a waiver as an HTML comment does.
    const known = tokens.map((t) => [t.start, t.end]);
    allTokens = [];
    let next = 0;
    for (const [start, end] of templateCommentSpans(s)) {
      while (next < tokens.length && tokens[next].start < start) allTokens.push(tokens[next++]);
      if (tokens[next]?.start !== start && hasSortedSpanAt(known, start)) continue;
      // What was read as a comment of CSS in it: `{{/* … */}}`, or `<?php // … ?>` up to the end of the line.
      for (; next < tokens.length && tokens[next].start < end; next++) for (let k = end; k < tokens[next].end; k++) cleanChars[k] = s[k];
      const body = s.slice(start, end).replace(TEMPLATE_COMMENT_OPEN_RE, "").replace(TEMPLATE_COMMENT_CLOSE_RE, "").trim();
      allTokens.push({ kind: "html", text: `<!-- ${body} -->`, start, end });
      maskRangePreservingLines(cleanChars, start, end);
    }
    for (; next < tokens.length; next++) allTokens.push(tokens[next]);
    // `<?php /* … */ ?>` with nothing else in it is a comment too, up to its end, which can be on the next line.
    let last = -1;
    for (const m of cleanChars.join("").matchAll(/<\?(?:php\b|=)?\s*\?>|<%[-_=]?\s*[-_]?%>/gi)) {
      const end = m.index + m[0].length;
      maskRangePreservingLines(cleanChars, m.index, end);
      while (allTokens[last + 1]?.start < end) last++;
      if (allTokens[last]?.start > m.index) allTokens[last] = { ...allTokens[last], end };
    }
  }
  const seenStarts = new Set(allTokens.map((t) => t.start));
  const parsedMarkupCtx = isCssOnlyFile ? null : (options?.markupCtx || scanMarkupContexts(cleaned, sfcScanOpts));
  // A `<style>` of an MDX file is JSX: its text is `{`…`}`. (The file scan reads `a.mdx` as `a.mdx.astro`.)
  const styleScanOpts = /\.mdx(?:\.astro)?$/i.test(filePathStr) ? { ...sfcScanOpts, isMarkupSfc: false } : sfcScanOpts;
  const tplRanges = isCssOnlyFile
    ? []
    : [...findCssInJsTemplateRanges(cleaned, parsedMarkupCtx, sfcScanOpts), ...findStyleJsxTemplateRanges(cleaned, parsedMarkupCtx, styleScanOpts)];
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
    for (const sr of findStyleJsxCssStringSpans(cleaned, parsedMarkupCtx, styleScanOpts)) {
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
      /\.svelte$/i.test(lowerFp) || (Boolean(sfcScanOpts.isMarkupSfc) && Boolean(sfcScanOpts.braceExprs) && !sfcScanOpts.isAstro);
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
  const scanOpts = commentScanOptions(fp).sfcScanOpts;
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
const CLASS_OR_STYLE_NAME_RE = /(?:^|[:.[])(?:ng)?(?:[cC]lass(?:Name|:list)?|([sS]tyle))\]?$|[a-z](?:Class(?:Name)?|(Style))\]?$/;
const CLASS_HELPER_BEFORE_RE = /(?<![\w$.])(?:cn|clsx|cx|twMerge|twJoin|classNames|classnames)$/;
const KEYWORD_BEFORE_RE = /(?:^|[^\w$.])(?:return|case|default|else|typeof|in|of|new|await|yield|void|delete|throw|from|import)$/;
const TEMPLATE_TAG_AT_RE = new RegExp(TEMPLATE_TAG_RE.source, "iy");
/**
 * Where a declaration, a style object or a class list ends in a source with its comments blanked: at the `;` `{` `}` `<` of
 * the text. What is nested has a scope of its own: a string, a `url(…)`, an interpolation, a template tag, and the value of a
 * class or style attribute or of a class helper call (a "list"), in which braces end nothing. An end counts between two
 * places only when its scope holds one of them. Returns `endsBetween(a, b)`, the ends that count from a up to b. Two kinds
 * are marked, for the caller to skip: `edge`, where a list begins or ends, and `entry`, the `,` before the next key of an
 * object (a map of class lists). A quote within `prose`, the text of the elements, is a character of that text (`27" monitor`).
 */
function scanUnitEnds(code, prose = []) {
  const ends = []; // { at, scope, kind }, in source order
  const stack = [{ kind: "root", start: -1, end: Infinity, list: "" }];
  let top = stack[0];
  const mark = (at, kind = "", scope = top) => ends.push({ at, scope, kind });
  const open = (kind, start, props) => {
    const isList = !top.list && props?.list;
    stack.push((top = { kind, start, end: Infinity, list: top.list, ...props }));
    if (isList) mark(start, "edge");
  };
  // Closes the scope at this depth and what is open in it.
  const close = (depth, at) => {
    while (stack.length > depth) {
      const scope = stack.pop();
      scope.end = at;
      if (scope.list && !stack[stack.length - 1].list) mark(at, "edge", scope);
    }
    top = stack[depth - 1];
  };
  const tokenRe =
    /\\[\s\S]|(?<=[=(,:!&|?;{}]\s*)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[<])+\/|&(?:amp|quot|apos|lt|gt|nbsp|#\w+);|[$#@]\{|\{[%{]|<[%?]|\burl\(\s*["']?|["'`{}();<=,\n]/g;
  const nextEntryRe = /,\s*(?:[\w$]+|"[\w-]+"|'[\w-]+')\s*:/y;
  // An expression in a class or style value in quotes; it can hold the same quotes (Svelte, Handlebars).
  const quotedExprRe = /\{[^{}<\n]*(?:\{[^{}<\n]*\}[^{}<\n]*)*\}/y;
  const before = (at, n) => code.slice(Math.max(0, at - n), at);
  for (let m = tokenRe.exec(code); m; m = tokenRe.exec(code)) {
    const at = m.index;
    if (m[0][0] === "\\") continue;
    if (top.kind === "url") {
      if (m[0].startsWith(top.close) || m[0] === "\n") {
        // The `)` after the quote of `url("…")` belongs to it.
        const rest = top.close !== ")" ? /^\s*\)/.exec(code.slice(at + 1, at + 20)) : null;
        tokenRe.lastIndex = at + top.close.length + (rest ? rest[0].length : 0);
        close(stack.length - 1, at);
      } else tokenRe.lastIndex = at + 1;
      continue;
    }
    const inText = top.kind === "text";
    if (m[0][0] === "&") continue;
    if (m[0][0] === "/") {
      if (inText) tokenRe.lastIndex = at + 1;
      continue;
    }
    if (m[0].startsWith("url(")) {
      open("url", at, { close: /["']$/.exec(m[0])?.[0] || ")" });
      continue;
    }
    if (/^[$#@]\{/.test(m[0])) {
      open("{", at, { interpolation: true });
      continue;
    }
    // `style={{ … }}` and `=> {{` are code; any other `{{` is a template tag.
    TEMPLATE_TAG_AT_RE.lastIndex = at;
    if (m[0].length > 1 && !(m[0] === "{{" && !inText && /[=>){};]\s*$/.test(before(at, 8))) && TEMPLATE_TAG_AT_RE.test(code)) {
      tokenRe.lastIndex = TEMPLATE_TAG_AT_RE.lastIndex;
      open("tag", at);
      close(stack.length - 1, TEMPLATE_TAG_AT_RE.lastIndex - 2);
      continue;
    }
    const ch = m[0][0];
    tokenRe.lastIndex = at + 1;
    if (inText && ch === top.close) close(stack.length - 1, at);
    else if (ch === "\n") {
      if (inText && top.close !== "`" && !top.isValue) close(stack.length - 1, at);
    } else if (ch === "=") {
      const value = /^=\s*([^\s=>])/.exec(code.slice(at, at + 40));
      const name = value && /[\w$[\]:.@-]+\s*$/.exec(before(at, 80));
      if (!name || !/["'`{]/.test(value[1]) || (inText && value[1] === top.close)) continue;
      const known = CLASS_OR_STYLE_NAME_RE.exec(name[0].trim());
      const from = at + value[0].length - 1;
      if (value[1] === "{" && !known && !top.list) mark(from);
      open(value[1] === "{" ? "{" : "text", from, { close: value[1], isValue: true, ...(known && !top.list ? { list: known[1] || known[2] ? "style" : "class" } : {}) });
      tokenRe.lastIndex = from + 1;
    } else if (ch === ",") {
      nextEntryRe.lastIndex = at;
      if (top.kind === "{" && !top.list && nextEntryRe.test(code)) mark(at, "entry");
    } else if (ch === ";" || ch === "<") {
      if (!top.list || (ch === ";" && top.list === "style")) mark(at);
    } else if (inText) {
      if ((ch === "{" || ch === "}") && !top.list) mark(at);
      quotedExprRe.lastIndex = at;
      if (ch === "{" && top.list && quotedExprRe.test(code)) tokenRe.lastIndex = quotedExprRe.lastIndex;
    } else if (ch === "{") {
      if (!top.list) mark(at);
      open("{", at);
    } else if (ch === "}") {
      let d = stack.length - 1;
      while (stack[d].kind === "(") d--;
      const { interpolation, list } = stack[d];
      if (d > 0) close(d, at);
      if (!interpolation && !list) mark(at);
    } else if (ch === "(") {
      const isHelper = !top.list && CLASS_HELPER_BEFORE_RE.test(before(at, 12));
      open("(", at, isHelper ? { list: "class" } : {});
    } else if (ch === ")") {
      if (top.kind === "(") close(stack.length - 1, at);
    } else if (hasSortedSpanAt(prose, at)) {
      continue;
    } else if (ch !== "'" || !/\w$/.test(before(at, 1)) || !/\w/.test(code[at + 1] || "") || KEYWORD_BEFORE_RE.test(before(at, 10))) {
      // (An apostrophe within a word is text.)
      open("text", at, { close: ch });
    }
  }
  return (a, b) => {
    let lo = 0;
    let hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ends[mid].at < a) lo = mid + 1;
      else hi = mid;
    }
    const out = [];
    for (; lo < ends.length && ends[lo].at < b; lo++) {
      const { scope } = ends[lo];
      if (scope.start <= a || scope.end >= b) out.push(ends[lo]);
    }
    return out;
  };
}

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
    const profiled = applyGateProfile([finding], effectiveProfile, { ruleSet: effectiveRuleSet, config: effectiveConfig })[0];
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
  // or class list instead: the findings of one rule form groups, two neighbours being in one group when scanUnitEnds has no
  // end between their columns. A directive on the line waives the first group after the comment (the last one, for a trailing
  // comment); a directive above the line waives the first group. Shorter lines, a line with one group, and a finding without a
  // column keep the whole-line rule. docs/configuration.md states the number.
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
  // The source with the directive comments in it blanked, so that a reason holding `;` or `<` ends nothing. `code` has the
  // other comments blanked too.
  let source = null;
  const readSource = () => {
    const raw = String(rawContent || "");
    const starts = [0];
    for (let p = raw.indexOf("\n"); p !== -1; p = raw.indexOf("\n", p + 1)) starts.push(p + 1);
    const spans = mergeSortedSpans(directives.map((d) => [starts[d.line - 1] + d.startCol - 1, starts[d.endLine - 1] + d.endCol - 1]).sort((x, y) => x[0] - y[0]));
    const blankDirectives = (text) => {
      const parts = [];
      let at = 0;
      for (const [a, b] of spans) {
        parts.push(text.slice(at, a), text.slice(a, b).replace(/[^\n]/g, " "));
        at = b;
      }
      return parts.join("") + text.slice(at);
    };
    const text = blankDirectives(raw);
    const { isCssOnlyFile, sfcScanOpts } = commentScanOptions(String(filePath || ""), {});
    const code = blankDirectives(scanCommentsPreservingLines(raw, true, false, sfcScanOpts).cleaned);
    const prose = () => (isCssOnlyFile ? [] : mergeSortedSpans(scanMarkupContexts(code, sfcScanOpts).proseSpans));
    return { text, starts, code, prose, endsBetween: null };
  };
  const groupsCache = new Map();
  const findingGroups = (ruleId, line) => {
    const key = `${ruleId}:${line}`;
    let groups = groupsCache.get(key);
    if (groups) return groups;
    groups = [];
    const cols = [...new Set(colsByRuleLine.get(key) || [])].sort((a, b) => a - b);
    if (cols.length > 1) {
      source ??= readSource();
      const lineStart = source.starts[line - 1] ?? source.text.length;
      const text = source.text.slice(lineStart, (source.starts[line] ?? source.text.length + 1) - 1);
      if (text.trim().replace(/\s+/g, " ").length > LONG_WAIVER_LINE_CHARS) {
        const isClassRule = ruleId.includes("tailwind");
        source.endsBetween ??= scanUnitEnds(source.code, source.prose());
        for (const col of cols) {
          const last = groups[groups.length - 1];
          const ends = last && source.endsBetween(lineStart + last[1] - 1, lineStart + col - 1);
          if (ends && !ends.some((e) => e.kind !== "entry" || isClassRule)) last[1] = col;
          else groups.push([col, col]);
        }
      }
    }
    groupsCache.set(key, groups);
    return groups;
  };
  // The group that a directive waives on a line with more than one.
  const groupOf = (d, line, groups) => {
    const commentEnd = line === d.endLine ? d.endCol : Infinity;
    // Directly after a declaration (`color: #fff; /* … */`) or a style object (`style={{ color: "#fff" }} /* … */`), with
    // nothing but its end in between, the comment is about that one; anywhere else, also after the end of the tag
    // (`<b className="p-[3px]" /> {/* … */} <b`), it is about the next.
    const before = d.isInline && line === d.line ? groups.findLast((g) => g[1] < d.startCol) : null;
    let isAfter = false;
    if (before) {
      const from = source.starts[line - 1] + before[1] - 1;
      const to = source.starts[line - 1] + d.startCol - 1;
      const found = source.endsBetween(from, to);
      const ends = new Set(found.filter((e) => !e.kind).map((e) => e.at - from));
      const between = source.text.slice(from, to).replace(/[;{}<]/g, (c, at) => (ends.has(at) ? c : " "));
      // Behind the end of the class list or style value, or else behind the quote that ends the value.
      const valueEnd = found.find((e) => e.kind === "edge" && e.scope.start <= from)?.at - from || between.search(/["'`]/);
      const isTagClosed = valueEnd >= 0 && /^(?:[^"'`]|"[^"]*"|'[^']*'|`[^`]*`)*?(?<!=)>/.test(between.slice(valueEnd + 1));
      isAfter = !isTagClosed && /^[^;{}<]*(?:;|["'`]\s*,?\s*\}\})?\s*\{?$/.test(between);
    }
    return (d.isInline ? (isAfter && before) || groups.find((g) => g[1] >= commentEnd) || groups.at(-1) : null) || groups[0];
  };
  const waivedGroups = new Map(); // groups of a line -> each directive asked about -> its group
  const findMatchingDirective = (ruleId, line, f) => {
    const exact = dirByRuleLine.get(`${ruleId}:${line}`);
    const longCands = longDirsByRule.get(ruleId);
    if (!exact && !longCands) return null;
    const groups = hasColumn(f) ? findingGroups(ruleId, line) : [];
    let byDirective = waivedGroups.get(groups);
    if (!byDirective) waivedGroups.set(groups, (byDirective = new Map()));
    const covers = (d) => {
      if (groups.length < 2) return true;
      let group = byDirective.get(d);
      if (!group) byDirective.set(d, (group = groupOf(d, line, groups)));
      return f.column >= group[0] && f.column <= group[1];
    };
    let best = (exact && exact.find(covers)) || null;
    if (longCands) {
      for (const d of longCands) {
        if (((line >= d.line && line <= d.endLine) || d.targetLine === line) && covers(d)) {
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

const CONFIG_NOTICE = "dsaf: config notice: ";

/** Edit distance of two short names (insert, delete, replace). */
function editDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length];
}

/**
 * One line per name in `locked` or `rules` of a loaded config that matches no rule, no custom rule and (for `locked`) no
 * key that can be locked, so that it has no effect. `axe/` ids are left alone: the rules belong to the installed axe-core. No rule id
 * was ever removed or renamed; an id that is one day needs its successor here.
 */
export function unknownConfigIdNotices(config) {
  const out = [];
  if (!config) return out;
  const isRule = (id) => Object.prototype.hasOwnProperty.call(RULE_CATALOG, id) || isCustomRuleOf(id, config) || id.startsWith("axe/");
  for (const [key, names] of [["locked", config.locked || []], ["rules", Object.keys(config.rules || {})]]) {
    for (const name of names) {
      if (isRule(name) || (key === "locked" && LOCK_KEYS.includes(name))) continue;
      const norm = normalizeRuleId(name);
      const candidates = [
        ...[...Object.keys(RULE_CATALOG), ...(config.customRules || []).map((r) => r.id)].map((id) => [id, editDistance(norm, id)]),
        ...(key === "locked" ? LOCK_KEYS.map((k) => [k, editDistance(name.toLowerCase(), k.toLowerCase())]) : []),
      ];
      const [near, distance] = isRule(norm) ? [norm, 0] : candidates.reduce((best, c) => (c[1] < best[1] ? c : best));
      out.push(
        `${CONFIG_NOTICE}${configFilesNaming(config, key, name).join(", ")}: "${key}" names "${name}", which is no known rule${key === "locked" ? " or key that can be locked" : ""} and has no effect` +
          (distance <= 3 ? `; did you mean "${near}"?` : "")
      );
    }
  }
  return out.map((line) => escCtl(line));
}

const configNoticesSaid = new Set();
/** Print unknownConfigIdNotices on stderr: once per run, by the process the user started (not by its workers or child scripts). */
export function noticeUnknownConfigIds(config) {
  if (!isMainThread || process.execArgv.some((a) => a.includes("parent-watch.mjs"))) return;
  for (const line of unknownConfigIdNotices(config)) {
    if (configNoticesSaid.has(line)) continue;
    configNoticesSaid.add(line);
    process.stderr.write(`${line}\n`);
  }
}

/** The stderr of a child DSAF command as [its config notices, the rest]: a parent that captures stderr passes the first on. */
export function splitConfigNotices(stderr) {
  const lines = String(stderr || "").split("\n");
  return [lines.filter((l) => l.startsWith(CONFIG_NOTICE)), lines.filter((l) => !l.startsWith(CONFIG_NOTICE)).join("\n").trim()];
}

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

/** Why the gate does not accept entry `e` for a Floor finding, or "" when it does. `today` is YYYY-MM-DD. */
export function floorWaiverRejection(e, { allowFloorWaivers = false, today = waiverToday() } = {}) {
  const sameParty = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
  const latest = new Date(Date.parse(`${today}T00:00:00Z`) + MAX_FLOOR_WAIVER_DAYS * 86_400_000).toISOString().slice(0, 10);
  if (!allowFloorWaivers) return `the policy file does not set "allowFloorWaivers": true (dsaf.config.json)`;
  if (!e.approvedBy) return `the entry has no "approvedBy"`;
  if (sameParty(e.approvedBy, e.owner)) return `its "approvedBy" is the same as its "owner" (a Floor exception needs a second person or team)`;
  if (!e.expires) return `the entry has no "expires"`;
  if (e.expires > latest) return `its "expires" (${e.expires}) is more than ${MAX_FLOOR_WAIVER_DAYS} days away (latest allowed today: ${latest})`;
  return "";
}

/** The same for an entry without a finding: its rule gets the tier that the profile, the rule set and the config give it. */
export function waiverEntryRejection(e, { profile, ruleSet = null, config = null, allowFloorWaivers = false, today } = {}) {
  const finding = { ruleId: e.rule, tier: RULE_CATALOG[e.rule]?.tier || "floor" };
  const [f] = applyConfigRules(applyGateProfile([finding], profile, { ruleSet, config }), config);
  return f?.tier === "floor" ? floorWaiverRejection(e, { allowFloorWaivers, today }) : "";
}

export function applyCentralWaivers(findings, waivers, opts = {}) {
  const summary = { waived: 0, expired: 0, expiringSoon: 0 };
  if (!waivers || !Array.isArray(waivers.entries) || waivers.entries.length === 0) return { active: findings, waived: [], summary };
  const today = opts.today || waiverToday();
  const dayAfter = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  const soon = dayAfter(30);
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
      ? slashPath(relative(canonPathLossless(opts.reportRoot), resolve(waiversDirReal, WAIVERS_FILE))) || WAIVERS_FILE
      : WAIVERS_FILE);
  const extra = [];
  const report = (e, ruleId, message, tier = "floor", defectCount = 0) =>
    extra.push({ file: waiverFile, line: 1, ...(defectCount > 0 ? { defectCount } : {}), ruleId, tier, severity: tier === "floor" ? "error" : "warning", targetRuleId: e.rule, message, ...trail(e) });
  const effProfile = opts.profile || opts.config?.profile || "strict";
  const effRuleSet = opts.ruleSet !== undefined && opts.ruleSet !== null ? opts.ruleSet : opts.config?.ruleSet || null;
  const entryRejection = (e) =>
    waiverEntryRejection(e, { profile: effProfile, ruleSet: effRuleSet, config: opts.config ?? null, allowFloorWaivers: opts.allowFloorWaivers, today });
  const live = [];
  const expired = [];
  for (const e of waivers.entries) {
    if (e.expires && e.expires < today) {
      summary.expired++;
      expired.push({ e, match: e.files ? ignoreMatcher({ ignores: e.files }) : null });
    } else {
      if (e.expires && e.expires <= soon && !entryRejection(e)) summary.expiringSoon++;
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
    const rel = slashPath(relative(waiversDirReal, absReal));
    const relCmp = ciFs ? slashPath(relative(baseDirCmp, absReal.toLowerCase())) : rel;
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
      "reflex",
      back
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
      const why = floorWaiverRejection(e, { allowFloorWaivers: opts.allowFloorWaivers, today });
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
    if (effProfile !== "strict" || effRuleSet) {
      const keepLocked = (f) => floorRejectedLocked && f?.ruleId === "dsaf/floor-waiver-rejected";
      const profiled = applyGateProfile(gatedExtra, effProfile, { ruleSet: effRuleSet, config: opts.config });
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

/** slashPath, and on other platforms also for an absolute Windows path in a report made there. */
const anySlashPath = (p) => (/^(?:[a-zA-Z]:[\\/]|\\\\)/.test(String(p)) ? String(p).replace(/\\/g, "/") : slashPath(p));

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
  const posix = anySlashPath(absOrRel).replace(/^(?:\.\/)+/, "");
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
  const posix = anySlashPath(absOrRel).replace(/^(?:\.\/)+/, "");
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

/** What a comparison with a baseline leaves open, for its text outputs: entries not judged, and entries whose finding is waived. */
export const baselineRestText = (diff, separator) =>
  [[diff.notJudgedCount, "not judged"], [diff.waivedCount, "waived"]].map(([n, what]) => (Number(n) > 0 ? `${separator}${Number(n)} ${what}` : "")).join("");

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

/** --target-timeout / DSAF_TARGET_TIMEOUT: whole seconds one page may take in a browser run, 0 = no limit; null when not set. */
export function parseTargetTimeout(value) {
  if (value === undefined || value === null) return null;
  const raw = String(value).trim();
  if (!/^\d{1,6}$/.test(raw)) throw new Error(`Invalid --target-timeout '${raw}'. Expected whole seconds >= 0 (0 turns the limit off).`);
  return Number(raw);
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
    const n = slashPath(String(p || ""));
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

/**
 * GitHub error annotations for what stopped or failed a run besides its findings (gateNotices), one per notice, with the
 * way out. Without them a run that fails on files it did not analyse shows a red job and no reason. "" when there is none.
 */
export function formatGithubNotices(verdict, { files = null, unanalysedTargets = [], mode = undefined } = {}) {
  const wayOut = unanalysedWayOut(files, mode);
  return gateNotices(verdict, { files, unanalysedTargets })
    .map((n) => {
      const hints = n.id === "analysis-incomplete" || n.id === "unanalysed-files" ? wayOut.splice(0) : [];
      return `::error title=${escapeGithubProp(`DSAF gate: ${n.id}`)}::${escapeGithubData([n.message, ...hints].join(" "))}`;
    })
    .join("\n");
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
    const n = slashPath(String(p || ""));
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
      `BASELINE|pass=${Boolean(bd.passed)}|new=${bd.newCount ?? 0}|baselined=${bd.baselinedCount ?? 0}|resolved=${bd.resolvedCount ?? 0}|total=${bd.totalCurrent ?? 0}` +
        (bd.notJudgedCount > 0 ? `|notJudged=${bd.notJudgedCount}` : "") +
        (bd.waivedCount > 0 ? `|waived=${bd.waivedCount}` : "")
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
      `FIX|dryRun=${Boolean(payload.dryRun)}|beforeFloor=${payload.beforeFloor ?? 0}${payload.afterFloor === undefined ? "" : `|afterFloor=${payload.afterFloor}`}|files=${payload.files.length}`
    );
    for (const f of payload.files) {
      const rel = denseOneLine(f.rel || f.file);
      lines.push(`FP|${rel}|patches=${f.patchCount ?? 0}|skipped=${f.skipped?.length ?? 0}`);
      for (const p of f.patches || []) lines.push(`PATCH|${rel}|${p.line ?? "-"}|${p.ruleId}|${denseOneLine(p.summary || "")}`);
    }
    for (const k of payload.manualSkipped || []) lines.push(`MANUAL|${denseOneLine(k.file)}|${k.line ?? "-"}|${k.ruleId || "-"}|${denseOneLine(k.reason || "")}`);
    for (const k of payload.protectedSkipped || []) lines.push(`PROTECTED|${denseOneLine(k.file)}|findings=${k.findingsCount ?? 0}|${denseOneLine(k.reason || "")}`);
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

  // Why the gate failed besides the findings, and every file it did not judge: without them such a FAIL has no reason.
  for (const n of opts.notices || []) lines.push(`GATE|${n.id}|${denseOneLine(n.message)}`);
  const cov = Array.isArray(payload.files?.skipped) ? payload.files : null;
  const notAnalysed = cov ? [...(cov.failed || []), ...cov.skipped] : [];
  for (const x of notAnalysed.slice(0, 50)) lines.push(`NOT_ANALYSED|${densePath(denseOneLine(x.path))}|${denseOneLine(x.reason)}`);
  const unlisted = cov ? (cov.failedCount || 0) + (cov.skippedCount || 0) - Math.min(notAnalysed.length, 50) : 0;
  if (unlisted > 0) lines.push(`NOT_ANALYSED|+${unlisted} more|see files in --json`);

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
    CI_REPORT_VERSION,
    cliErrorEnvelope,
    computeCiVerdict,
    denseOneLine,
    escMdInline,
    escMdProseCell,
    exitAfterStdoutFlush,
    formatDenseOutput,
    formatGithubAnnotations,
    formatGithubStepSummary,
    formatSarif,
    isBoilerplateReason,
    isDirectCliEntry,
    loadWaivers,
    parseInlineIgnores,
    parseRuleSet,
    parseWaivers,
    portableTargetPath,
    RULE_CATALOG,
    ruleGatesInProfile,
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
        ...(process.argv.includes("--self-test") ? { filter: { type: "string" } } : {}), // read by sections-selftest.mjs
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
