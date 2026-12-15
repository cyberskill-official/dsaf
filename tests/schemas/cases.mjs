/**
 * One entry per versioned JSON output (roadmap A8). `run.mjs` runs each case on a temp copy of `fixture/`,
 * validates the output against `schemas/<schema>.schema.json` and, for `golden: true`, compares it with `golden/<name>.json`.
 *
 *   args    CLI arguments after `dsaf`; `@` is replaced by the temp copy of `fixture/`
 *   exit    accepted exit codes
 *   read    read the JSON from this file (written by the command) instead of stdout
 *   pre     cases (by name) that must have run first in the same temp dir
 *   slow    only with DSAF_SCHEMA_SLOW=1 (the command re-runs every self-test)
 *   env     extra environment for this case (integrity: the update-check self-test does not pass under DSAF_OFFLINE=1)
 *   browser only when Playwright is resolvable
 *   expect  optional predicate on the parsed output: the fields the case exists for are present
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, "../..");
const PKG_VERSION = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version;

export const CASES = [
  { name: "error", schema: "dsaf-error-1", args: ["audit", "@/does-not-exist", "--json"], exit: [2], golden: true },
  { name: "hook-check", schema: "dsaf-hook-1", args: ["hook", "check", "@/repo/styles.css", "--tier", "all", "--json"], exit: [1], golden: true },
  { name: "audit", schema: "dsaf-audit-1", args: ["audit", "@/repo", "--json", "--metrics", "@/out/metrics.json", "--wcag-summary", "@/out/wcag.json", "--sarif", "@/out/dsaf.sarif"], exit: [0, 1] },
  { name: "check", schema: "dsaf-audit-1", args: ["check", "@/repo", "--json"], exit: [0, 1] },
  // A file with a "DO NOT EDIT" comment, one Reflex and one Floor finding: files.vendored with floorKept (the Floor
  // finding stays, a marker alone does not lower it) and demotedBy "vendored:<marker>" on the Reflex one (additive fields).
  { name: "check-vendored", schema: "dsaf-audit-1", args: ["check", "@/vendored", "--json"], exit: [0, 1], expect: (doc) => doc.files.vendoredCount === 1 && doc.files.vendored[0].floorKept === 1 && doc.ciFindings.some((f) => f.demotedBy === "vendored:code-generated") },
  { name: "hook-check-vendored", schema: "dsaf-hook-1", args: ["hook", "check", "@/vendored", "--tier", "all", "--json"], exit: [0, 1], expect: (doc) => doc.files.vendored?.[0]?.marker === "code-generated" && doc.files.vendored[0].floorKept === 1 && doc.counts.finish >= 1 },
  { name: "check-story-waiver", schema: "dsaf-audit-1", args: ["check", "@/story-waiver", "--json"], exit: [0, 1], expect: (doc) => doc.files.fileKindLoweredCount >= 1 && doc.files.fileKindFloorKept >= 1 && doc.ciGate.waived >= 1 && doc.ciFindings.some((f) => f.fileKind === "story" && f.fileKindFrom === "reflex") && doc.ciFindings.some((f) => f.waiverSource === "eslint-disable") },
  { name: "setup-codex-ci-hook", schema: "dsaf-setup-1", args: ["setup", "@/repo", "--agent", "codex", "--scope", "project", "--with-ci", "--with-hook", "--dry-run", "--json"], exit: [0], expect: (doc) => doc.mcp[0]?.format === "toml" && doc.ci && Array.isArray(doc.ci.created) && doc.ci.workflowFile === ".github/workflows/dsaf-gate.yml" },
  { name: "ci-verdict", schema: "dsaf-ci-verdict-1", pre: ["audit"], pick: "ciVerdict", args: ["audit", "@/repo", "--json"], exit: [0, 1] },
  { name: "metrics", schema: "dsaf-metrics-1", pre: ["audit"], read: "@/out/metrics.json", golden: true },
  { name: "wcag-summary", schema: "dsaf-wcag-summary-1", pre: ["audit"], read: "@/out/wcag.json" },
  { name: "tokens", schema: "dsaf-tokens-2", args: ["tokens", "@/repo", "--json"], exit: [0, 1] },
  { name: "design-md", schema: "dsaf-design-md-1", args: ["design-md", "@/repo", "--json"], exit: [0, 1], golden: true },
  { name: "design-md-diff", schema: "dsaf-design-md-diff-1", args: ["design-md", "diff", "@/repo/DESIGN.md", "@/inputs/DESIGN.head.md", "--json"], exit: [0, 1], golden: true },
  { name: "craft-slop", schema: "dsaf-craft-slop-1", args: ["craft-slop", "@/inputs/snapshot.json", "--json"], exit: [0, 1], golden: true },
  { name: "adoption", schema: "dsaf-adoption-1", args: ["adoption", "@/repo", "--json"], exit: [0, 1] },
  { name: "recon", schema: "dsaf-recon-1", args: ["recon", "@/repo", "--json"], exit: [0] },
  { name: "recon-url", schema: "dsaf-recon-1", args: ["recon", "https://example.com/dashboard", "--json"], exit: [0], expect: (doc) => doc.kind === "url" && doc.hostname === "example.com" && typeof doc.note === "string" },
  { name: "scorecard", schema: "dsaf-scores-2", args: ["scorecard", "--input", "@/inputs/scorecard-input.json", "--json"], exit: [0], golden: true },
  { name: "command-manifest", schema: "dsaf-command-manifest-1", args: ["manifest", "--json"], exit: [0] },
  { name: "ds-manifest", schema: "dsaf-ds-manifest-1", args: ["ds-manifest", "@/repo", "--json"], exit: [0] },
  { name: "rules-for", schema: "dsaf-rules-for-1", args: ["rules", "--for", "@/repo/styles.css", "--json"], exit: [0] },
  { name: "doctor", schema: "dsaf-doctor-1", args: ["doctor", "@/repo", "--offline", "--json"], exit: [0, 1] },
  { name: "classify-diff", schema: "dsaf-diff-classifier-1", args: ["classify-diff", "--diff", "@/inputs/change.diff", "--target", "@/repo", "--json"], exit: [0] },
  { name: "personas", schema: "dsaf-personas-1", args: ["personas", "@/repo", "--json"], exit: [0] },
  { name: "baseline-write", schema: "dsaf-finding-baseline-2", args: ["baseline", "write", "@/repo", "--out", "@/out/baseline.json", "--json"], exit: [0], read: "@/out/baseline.json" },
  { name: "baseline-diff", schema: "dsaf-baseline-diff-1", pre: ["baseline-write", "hook-findings"], args: ["baseline", "--finding-baseline", "@/out/baseline.json", "--findings", "@/out/findings.json", "--repo-root", "@/repo", "--json"], exit: [0, 1] },
  { name: "baseline-prune", schema: "dsaf-baseline-prune-1", pre: ["baseline-write"], args: ["baseline", "prune", "@/repo", "--finding-baseline", "@/out/baseline.json", "--out", "@/out/pruned.json", "--json"], exit: [0] },
  { name: "figma-diff", schema: "dsaf-figma-diff-1", args: ["figma-diff", "--tokens", "@/repo", "--figma", "@/inputs/figma-vars.json", "--design-md", "@/repo/DESIGN.md", "--json"], exit: [0, 1] },
  { name: "install-skill", schema: "dsaf-install-skill-1", args: ["install-skill", "--agent", "claude", "--scope", "project", "--cwd", "@/repo", "--dry-run", "--json"], exit: [0] },
  { name: "guardrails", schema: "dsaf-guardrails-1", args: ["guardrails", "@/repo", "--out", "@/out/guardrails", "--json"], exit: [0] },
  { name: "waivers-list", schema: "dsaf-waivers-list-1", args: ["waivers", "list", "@/repo", "--json"], exit: [0] },
  { name: "setup", schema: "dsaf-setup-1", args: ["setup", "@/repo", "--agent", "claude", "--scope", "project", "--dry-run", "--json"], exit: [0] },
  { name: "update", schema: "dsaf-update-1", args: ["update", "@/repo", "--check", "--offline", "--json"], exit: [0, 1] },
  { name: "mcp-install", schema: "dsaf-mcp-install-1", args: ["mcp", "install", "--agent", "claude", "--scope", "project", "--cwd", "@/repo", "--dry-run", "--json"], exit: [0] },
  { name: "integrity", schema: "dsaf-integrity-1", args: ["integrity", "--json"], exit: [0], slow: true, env: { DSAF_OFFLINE: "" } },
  { name: "runtime", schema: "dsaf-runtime-2", args: ["runtime", "@/repo/index.html", "--actions", "@/inputs/runtime-actions.json", "--no-timestamp", "--json"], exit: [0, 1], browser: true },
  // An input file, not an output: the schema is checked against the fixture the runtime case above really runs.
  { name: "runtime-actions", schema: "dsaf-runtime-actions-1", read: "@/inputs/runtime-actions.json" },
  { name: "inspect", schema: "dsaf-inspect-1", args: ["inspect", "@/repo/index.html", "--selector", "h1", "--json"], exit: [0, 1], browser: true },
];

/** Fresh temp copy of the fixture; HOME points inside it so no command touches the real one. */
export function makeWorkspace(extraRepoDir = null) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "dsaf-schemas-")));
  cpSync(join(HERE, "fixture"), tmp, { recursive: true });
  // A second shape of input for the same schemas: another repo's files laid over the fixture repo.
  if (extraRepoDir) cpSync(extraRepoDir, join(tmp, "repo"), { recursive: true });
  for (const d of ["out", "home"]) mkdirSync(join(tmp, d));
  return { tmp, done: new Map(), cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

/** Paths, the package version and the temp dir are not part of the contract: mask them before comparing with a golden. */
export function normalise(text, tmp) {
  const esc = (s) => JSON.stringify(s).slice(1, -1);
  let out = text;
  for (const [from, to] of [[tmp, "<tmp>"], [realpathSync(REPO_ROOT), "<repo>"], [PKG_VERSION, "<version>"]]) out = out.split(esc(from)).join(to);
  return out;
}

/** Runs a case (and its `pre` cases once per workspace). Returns { status, text, json }. */
export function runCase(c, ws) {
  if (ws.done.has(c.name)) return ws.done.get(c.name);
  for (const p of c.pre || []) {
    const dep = CASES.find((x) => x.name === p) || HELPERS[p];
    runCase(dep, ws);
  }
  const at = (s) => s.replace(/^@/, ws.tmp);
  const home = join(ws.tmp, "home");
  let status = 0;
  let text = "";
  if (c.args) {
    const res = spawnSync(process.execPath, [join(REPO_ROOT, "bin/dsaf.mjs"), ...c.args.map(at)], {
      cwd: ws.tmp,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      // DSAF_PROFILE is blanked so the default gate profile applies even when the caller runs self-tests under `strict`.
      env: { ...process.env, SOURCE_DATE_EPOCH: "1700000000", DSAF_NO_UPDATE_CHECK: "1", DSAF_OFFLINE: "1", DSAF_PROFILE: "", DSAF_UPDATE_CACHE: "", DSAF_UPDATE_CACHE_DIR: "", HOME: home, USERPROFILE: home, NO_COLOR: "1", ...c.env },
    });
    status = res.status;
    text = res.stdout || "";
    if (!(c.exit || [0]).includes(status)) throw new Error(`${c.name}: exit ${status}, expected ${c.exit}\n${(res.stderr || "").slice(0, 2000)}`);
  }
  if (c.save) writeFileSync(at(c.save), text);
  if (c.read) text = readFileSync(at(c.read), "utf8");
  let json = JSON.parse(text);
  if (c.pick) {
    json = json[c.pick];
    text = JSON.stringify(json, null, 2) + "\n";
  }
  const result = { status, text, json };
  ws.done.set(c.name, result);
  return result;
}

// Not outputs with a schema of their own: steps other cases need.
const HELPERS = {
  "hook-findings": { name: "hook-findings", args: ["hook", "check", "@/repo/index.html", "--tier", "all", "--json"], exit: [0, 1], save: "@/out/findings.json" },
};

/** Minimal non-happy-path workspace: no DTCG tokens, no DESIGN.md (plus a Schema-B repo), adoption-low trigger, all-NA scorecard. */
export function makeMinimalWorkspace() {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "dsaf-schemas-min-")));
  for (const d of ["repo/src", "repo-dtcg-invalid", "repo-schema-b", "repo-schema-a-nested", "inputs", "out", "home/.dsaf"]) mkdirSync(join(tmp, d), { recursive: true });
  writeFileSync(
    join(tmp, "repo-dtcg-invalid/tokens.tokens.json"),
    JSON.stringify({
      font: {
        weight: {
          $type: "fontWeight",
          heavy: { $value: 1200 },
        },
      },
      shadow: {
        card: {
          $type: "shadow",
          $value: { color: "#00000033", offsetX: "0px", offsetY: "1px", blur: "2px" },
        },
      },
    })
  );
  writeFileSync(join(tmp, "repo/package.json"), JSON.stringify({ name: "plain-consumer-app", private: true, dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } }));
  writeFileSync(join(tmp, "repo/src/styles.css"), ".card { display: flex; }\n");
  const rawButtons = Array.from({ length: 10 }, (_, i) => `<button type="button">Raw ${i}</button>`).join("");
  writeFileSync(join(tmp, "repo/src/App.jsx"), `import { Button } from "@acme/ui";\nexport function App() { return <div><Button>Ok</Button>${rawButtons}</div>; }\n`);
  writeFileSync(join(tmp, "repo/index.html"), '<!doctype html><html lang="en"><head><title>Plain</title></head><body><main><h1>Plain</h1><button type="button">Go</button></main></body></html>\n');
  writeFileSync(join(tmp, "repo-schema-b/DESIGN.md"), "# Plain System\n\n## 1. Visual Theme\nCanvas #ffffff and ink #0f172a.\n");
  writeFileSync(join(tmp, "repo-schema-b/index.html"), '<!doctype html><html lang="en"><head><title>Schema B</title></head><body><main><h1>Schema B</h1></main></body></html>\n');
  writeFileSync(
    join(tmp, "repo-schema-a-nested/DESIGN.md"),
    [
      "---",
      "name: Nested System",
      "colors:",
      '  primary: "#1d4ed8"',
      '  on-primary: "#ffffff"',
      '  background: "#ffffff"',
      '  surface: "#f8fafc"',
      '  text: "#0f172a"',
      "  dark:",
      '    primary: "#60a5fa"',
      '    on-primary: "#0f172a"',
      '    background: "#0b1120"',
      '    surface: "#111827"',
      '    text: "#f8fafc"',
      "typography:",
      "  weight-regular: 400",
      "  weight-semibold: 600",
      "  body:",
      "    font: Inter",
      "    size: 16px",
      "components:",
      '  button: "Primary CTA"',
      "  tags:",
      '    - "primary"',
      '    - "secondary"',
      "  button-primary:",
      '    font-weight: "{typography.weight-semibold}"',
      "---",
      "# Nested System",
    ].join("\n") + "\n"
  );
  writeFileSync(join(tmp, "repo-schema-a-nested/index.html"), '<!doctype html><html lang="en"><head><title>Nested</title></head><body><main><h1>Nested</h1></main></body></html>\n');
  mkdirSync(join(tmp, "repo-schema-a-seq"), { recursive: true });
  writeFileSync(
    join(tmp, "repo-schema-a-seq/DESIGN.md"),
    [
      "---",
      'name: "Seq Category System"',
      "colors:",
      '  - "#1d4ed8"',
      "typography:",
      "  - Inter",
      "components:",
      "  - Button",
      "---",
      "# Seq Category System",
    ].join("\n") + "\n"
  );
  writeFileSync(join(tmp, "inputs/empty-figma.json"), JSON.stringify({}));
  writeFileSync(
    join(tmp, "inputs/craft-slop-nolabel.json"),
    JSON.stringify({
      tinyText: [{ selector: ".note", text: "Footnote", fontSize: 10 }],
      controlRows: [[{ tag: "button", height: 32 }, { tag: "button", height: 40 }]],
    })
  );
  writeFileSync(
    join(tmp, "inputs/arr-findings.json"),
    JSON.stringify([{ ruleId: "dsaf/custom-check", tier: "reflex", file: "src/styles.css", line: 1, message: "Minimal array finding" }])
  );
  writeFileSync(
    join(tmp, "inputs/min-runtime.json"),
    JSON.stringify({
      schema: "dsaf-runtime/2",
      files: [{ file: "index.html", computedVars: { "--brand-x": "#1d4ed8", "--shipped-only": "#0f766e" } }],
    })
  );
  writeFileSync(
    join(tmp, "home/.dsaf/update-check.json"),
    JSON.stringify({ ok: true, checkedAt: new Date().toISOString(), currentVersion: PKG_VERSION, latestVersion: PKG_VERSION, outdated: false })
  );
  writeFileSync(
    join(tmp, "inputs/all-na-scorecard.json"),
    JSON.stringify({
      type: "visual",
      before: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`V${String(i + 1).padStart(2, "0")}`, { score: "N/A", findings: [] }])),
      na_justifications: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`V${String(i + 1).padStart(2, "0")}`, { reason: "All criteria intentionally marked N/A for non-happy-path schema check.", owner: "dsaf-test", verifiedBy: "human" }])),
    })
  );
  return { tmp, done: new Map(), cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}
