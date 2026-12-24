/**
 * The paths a scan leaves out by default. One rule for the static scan (dsaf-hook.mjs), the token scan (audit-tokens.mjs),
 * the adoption scan (audit-adoption.mjs), the pipeline that feeds them, recon, ds-manifest, doctor, the figma-diff token
 * directory, and the checker that `dsaf guardrails` writes (discipline-checker.mjs, which reads no config). The list is
 * documented in docs/exit-codes.md
 * ("Default exclusions"); config "defaultIgnores": false turns it off except for ALWAYS_SKIPPED and dot-directories.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { runSafeGit } from "../ci-report.mjs";
import { slashPath } from "./fs-safe.mjs";

const ALWAYS_SKIPPED = new Set(["node_modules"]); // and every directory whose name starts with "."
/** Directory names that only tools write or that only hold tests: excluded wherever they are. */
const ANYWHERE = new Map([
  ...["storybook-static", "_audit", "_vendor", "_site", "src-tauri", "playwright-report", "test-results", "audit-output", "dsaf-audit-output", "__pycache__"].map((n) => [n, "output"]),
  ...["__tests__", "__fixtures__"].map((n) => [n, "test"]),
]);
const ANYWHERE_PATH_RE = /(?:^|\/)(?:docs\/status|public\/assets|static\/chunks|ios\/App\/App\/public|android\/app\/src\/main\/assets\/public)$/i;
/**
 * Ordinary words that are build output, tests or samples at the top of a package, and product code elsewhere
 * (`app/coverage/page.tsx`, `src/draft/Editor.vue`): excluded only as a direct child of the scanned directory or of a
 * directory with a package.json, or when git ignores the path.
 */
const GENERIC = [
  [/^(?:build|dist|coverage|draft)$/, "output"],
  [/^(?:tests?|fixtures)$/i, "test"],
  [/^vendor$/i, "vendor"],
  [/^(?:demos?|demo\d+|examples?|samples?)$/i, "demo"],
];
const TEST_NAME_RE = /\.test\.|\.spec\.|__tests__\//i;
const BUNDLE_NAME_RE = /\.min\.(?:css|js)$|\.bundle\.(?:css|js|mjs)$/i;

/** Paths under `rootAbs` that git ignores and does not track, from one git call; empty outside a repository. */
function gitIgnoredPaths(rootAbs) {
  const res = runSafeGit(rootAbs, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z", "--", "."]);
  return new Set(res.status === 0 ? String(res.stdout || "").split("\0").filter(Boolean).map((p) => p.replace(/\/$/, "")) : []);
}

/**
 * Returns `classify(relPath, isDir = false)` for paths relative to `root` ("/"-separated): "" when the path is in scope,
 * else why it is left out: "output" (build and tool output, dependencies, dot-directories), "vendor", "test" or "demo".
 * A path with two classes gets "output" before "vendor" and "test", and "demo" last, so a caller that keeps tests or
 * demos still leaves out the dependencies inside them.
 * `keepDirs`: dot-directory names to keep in scope. git runs at most once, and only when a generic name sits below the top.
 */
export function defaultExclusions(root, { config = null, keepDirs = [] } = {}) {
  const rootAbs = resolve(root);
  const enabled = config?.defaultIgnores !== false;
  const keep = new Set(keepDirs);
  let ignored = null;
  const isGitIgnored = (rel) => {
    ignored ??= gitIgnoredPaths(rootAbs);
    if (ignored.size === 0) return false;
    for (let at = rel.length; at > 0; at = rel.lastIndexOf("/", at - 1)) if (ignored.has(rel.slice(0, at))) return true;
    return false;
  };
  const packageRoots = new Map();
  const isPackageRoot = (rel) => {
    if (rel === "") return true;
    let yes = packageRoots.get(rel);
    if (yes === undefined) packageRoots.set(rel, (yes = existsSync(join(rootAbs, rel, "package.json"))));
    return yes;
  };
  const dirs = new Map([["", { cls: "", pending: "" }]]);
  // cls: the class of a directory. pending: the class of a generic name on its path that only an ignored file still takes.
  const classifyDir = (rel) => {
    const known = dirs.get(rel);
    if (known) return known;
    const slash = rel.lastIndexOf("/");
    const parentRel = slash === -1 ? "" : rel.slice(0, slash);
    const name = rel.slice(slash + 1);
    const parent = classifyDir(parentRel);
    let { cls, pending } = parent;
    if (cls !== "output") {
      let own = ALWAYS_SKIPPED.has(name) || (name.startsWith(".") && !keep.has(name)) ? "output" : "";
      if (!own && enabled) {
        own = ANYWHERE.get(name.toLowerCase()) || (ANYWHERE_PATH_RE.test(rel) ? "output" : TEST_NAME_RE.test(`${rel}/`) ? "test" : "");
        const generic = own ? "" : GENERIC.find(([re]) => re.test(name))?.[1] || "";
        if (generic && isPackageRoot(parentRel)) own = generic;
        else if (generic && (!pending || pending === "demo")) pending = generic;
        if (!own && pending && isGitIgnored(rel)) own = pending;
      }
      if (own && (cls === "" || own === "output" || (cls === "demo" && own !== "demo"))) cls = own;
    }
    const out = { cls, pending };
    dirs.set(rel, out);
    return out;
  };
  return (relPath, isDir = false) => {
    const rel = slashPath(String(relPath || "")).replace(/\/+$/, "");
    if (!rel || rel === ".") return "";
    if (isDir) return classifyDir(rel).cls;
    const slash = rel.lastIndexOf("/");
    const { cls, pending } = classifyDir(slash === -1 ? "" : rel.slice(0, slash));
    if (!enabled || (cls && cls !== "demo")) return cls;
    if (TEST_NAME_RE.test(rel)) return "test";
    if (BUNDLE_NAME_RE.test(rel)) return "output";
    return cls || (pending && isGitIgnored(rel) ? pending : "");
  };
}

/**
 * The same rule for a scan that takes stock of a repository (recon, ds-manifest): returns `(relPath, isDir) => boolean`,
 * true for output, dependencies and vendored code. Tests, demos and stories stay in: there they are evidence, not noise.
 */
export function inventoryExclusions(root, { config = null, keepDirs = [] } = {}) {
  const classify = defaultExclusions(root, { config, keepDirs: [".storybook", ...keepDirs] });
  return (relPath, isDir = false) => ["output", "vendor"].includes(classify(relPath, isDir));
}
