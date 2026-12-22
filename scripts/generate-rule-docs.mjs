#!/usr/bin/env node
/**
 * Repository-only Spec-from-Config generator (`scripts/generate-rule-docs.mjs`).
 * Generates `docs/rules-reference.md` directly from `RULE_CATALOG` and `RULE_DOMAIN_META`
 * so documentation never drifts from code rules (`--check` exits 1 on drift). It also writes the rule counts quoted in
 * README.md, docs/ and skill/SKILL.md (COUNT_TARGETS, with the current version from skill/scripts/version.mjs where a
 * sentence quotes it), and refuses to drop a rule id that the committed reference lists
 * unless `--allow-rule-removal` is given, so a rule lost by accident fails instead of silently shrinking the catalog.
 *
 * Each rule also gets a detail section (the SARIF `helpUri` target): rationale, basis, success criteria, maturity,
 * since, gate profiles, how to configure or waive it, and one invalid + one valid example when
 * `tests/rules/<id>/{invalid,valid}/` holds fixtures (first file by name; works with zero fixtures).
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { GATE_PROFILES, RULE_CATALOG, ruleGatesInProfile } from "../skill/scripts/ci-report.mjs";
import { RULE_DOMAIN_META } from "../skill/scripts/ds-manifest.mjs";
import { DSAF_VERSION } from "../skill/scripts/version.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const DEFAULT_OUT = resolve(REPO_ROOT, "docs/rules-reference.md");

const TIER_META = [
  { key: "floor", title: "Floor rules — blocking gate failures", badge: "Error / Exit 1" },
  { key: "reflex", title: "Reflex rules — warnings requiring review or waiver", badge: "Warning" },
  { key: "finish", title: "Finish rules — advisory craft and hygiene notes", badge: "Note (except dsaf/unused-ignore: warning)" },
];

const FIXTURES_DIR = resolve(REPO_ROOT, "tests/rules");
const EXAMPLE_MAX_LINES = 25;

/** First fixture (by name) of tests/rules/<slug>/<kind>/ as a fenced block, or null when there is none. */
function fixtureExample(fixturesDir, slug, kind) {
  const dir = join(fixturesDir, slug, kind);
  if (!existsSync(dir)) return null;
  const name = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && !/^[._]/.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))[0];
  if (!name) return null;
  const all = readFileSync(join(dir, name), "utf8").replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  const shown = all.slice(0, EXAMPLE_MAX_LINES);
  if (all.length > shown.length) shown.push(`... (${all.length - shown.length} more lines in tests/rules/${slug}/${kind}/${name})`);
  let fence = "```";
  if (shown.some((l) => l.includes("```"))) {
    let maxTildes = 3;
    for (const l of shown) {
      for (const tm of l.matchAll(/~{3,}/g)) {
        if (tm[0].length > maxTildes) maxTildes = tm[0].length;
      }
    }
    fence = "~".repeat(maxTildes + 1);
  }
  return [`${kind === "invalid" ? "Invalid" : "Valid"} (\`tests/rules/${slug}/${kind}/${name}\`):`, "", `${fence}${extname(name).slice(1)}`, ...shown, fence, ""];
}

/**
 * Prose outside code spans: keep `<img>` in a description from being rendered as an HTML element (GitHub drops or
 * swallows the tag; the VitePress site compiles the page as a Vue template and fails on an unclosed one).
 * Text inside a `code span` is left as written, where Markdown already shows it literally.
 */
const escProse = (val) =>
  String(val ?? "")
    .trim()
    .split(/(`[^`]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\{\{/g, "&#123;&#123;")))
    .join("");

function escCell(val) {
  return escProse(val)
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

/** Rule counts of the catalog: { total, floor, reflex, finish }. */
export function ruleCounts(catalog = RULE_CATALOG) {
  const counts = { total: 0, floor: 0, reflex: 0, finish: 0 };
  for (const r of Object.values(catalog)) {
    const t = String(r.tier || "reflex").toLowerCase();
    counts.total += 1;
    counts[t in counts ? t : "reflex"] += 1;
  }
  return counts;
}

/**
 * Rule counts quoted in prose, as { file, text } where `{total}`, `{floor}`, `{reflex}` and `{finish}` stand for the
 * numbers and `{version}` for DSAF_VERSION. Each text must occur exactly once in its file (with any numbers); the generator rewrites the numbers.
 * Rewording one of these sentences means updating its entry here.
 */
export const COUNT_TARGETS = [
  { file: "README.md", text: "Version `v{version}` ships **{total} audit rules**" },
  { file: "README.md", text: "[Rule Reference ({total} Rules)]" },
  { file: "docs/index.md", text: "| **v{version}** | **{total} audit rules** (`{floor}` Floor, `{reflex}` Reflex, `{finish}` Finish)" },
  { file: "docs/getting-started.md", text: "Version `{version}` includes **{total} audit rules**" },
  { file: "docs/concepts.md", text: "Every one of DSAF's {total} rules" },
  { file: "skill/SKILL.md", text: "across {total} Floor/Reflex/Finish rules" },
];

const VERSION_PATTERN = "\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?";
const escRe = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Files whose quoted counts differ from `counts`, as [{ file, path, content }] with the rewritten content.
 * Throws when a target text is missing or occurs more than once.
 */
export function staleCountedDocs(counts = { ...ruleCounts(), version: DSAF_VERSION }, { root = REPO_ROOT, targets = COUNT_TARGETS } = {}) {
  const values = { version: DSAF_VERSION, ...counts };
  const byFile = new Map();
  for (const t of targets) {
    const path = resolve(root, t.file);
    if (!byFile.has(t.file)) byFile.set(t.file, { path, before: readFileSync(path, "utf8") });
    const entry = byFile.get(t.file);
    entry.after ??= entry.before;
    const re = new RegExp(t.text.split(/\{(total|floor|reflex|finish|version)\}/).map((part, i) => (i % 2 ? (part === "version" ? VERSION_PATTERN : "\\d+") : escRe(part))).join(""), "g");
    const hits = entry.after.match(re) || [];
    if (hits.length !== 1) throw new Error(`${t.file}: expected exactly one "${t.text}" (found ${hits.length}); update COUNT_TARGETS in scripts/generate-rule-docs.mjs if the sentence was reworded`);
    entry.after = entry.after.replace(re, () => t.text.replace(/\{(total|floor|reflex|finish|version)\}/g, (_, k) => String(values[k])));
  }
  return [...byFile].filter(([, e]) => e.after !== e.before).map(([file, e]) => ({ file, path: e.path, content: e.after }));
}

/** Rule ids listed by a rendered reference (its `### \`<id>\`` detail headings). */
export function documentedRuleIds(markdown) {
  return [...String(markdown).matchAll(/^### `([^`]+)`$/gm)].map((m) => m[1]);
}

export function renderRuleDocsMarkdown({ fixturesDir = FIXTURES_DIR } = {}) {
  const entries = Object.values(RULE_CATALOG);
  const byTier = { floor: [], reflex: [], finish: [] };
  for (const r of entries) {
    const t = String(r.tier || "reflex").toLowerCase();
    (byTier[t] || byTier.reflex).push(r);
  }
  for (const k of Object.keys(byTier)) {
    byTier[k].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  const lines = [
    "---",
    "title: Rule Reference",
    "editLink: false",
    "---",
    "",
    "<!-- AUTO-GENERATED by scripts/generate-rule-docs.mjs — DO NOT EDIT BY HAND. Run `node scripts/generate-rule-docs.mjs` to update. -->",
    "",
    "# Rule Reference — Design System Audit Framework",
    "",
    `This page is generated directly from the rule catalog in code. It lists ${entries.length} rules across three enforcement tiers: ${byTier.floor.length} Floor (blocking), ${byTier.reflex.length} Reflex (warning), and ${byTier.finish.length} Finish (advisory). The overview tables summarize each rule, and [rule details](#rule-details) documents its rationale, Web Content Accessibility Guidelines (WCAG) basis, configuration options, waiver rules, and examples.`,
    "",
  ];

  for (const tm of TIER_META) {
    const list = byTier[tm.key];
    lines.push(`## ${tm.title} (${list.length})`);
    lines.push("");
    lines.push(`Default Static Analysis Results Interchange Format (SARIF 2.1.0) severity: **${tm.badge}**`);
    lines.push("");
    lines.push("| Rule ID | Level | Domains | Context | Description and fix |");
    lines.push("|---|---|---|---|---|");
    for (const r of list) {
      const meta = RULE_DOMAIN_META[r.id] || {};
      const domains = Array.isArray(meta.domains) && meta.domains.length > 0 ? meta.domains.map((d) => `\`${d}\``).join(", ") : "_any_";
      const ctxKeys = meta.requiresContext ? Object.keys(meta.requiresContext).join(", ") : "always";
      const desc = `${escCell(r.shortDescription)} **Fix:** ${escCell(r.help)}`;
      // Per-rule anchor: the fragment of RULE_CATALOG[id].helpUri (SARIF helpUri target).
      lines.push(`| [\`${r.id}\`](#${r.helpUri.split("#")[1]}) | \`${r.defaultLevel}\` | ${domains} | \`${ctxKeys}\` | ${desc} |`);
    }
    lines.push("");
  }

  // Per-rule detail sections. The explicit anchor is the fragment of RULE_CATALOG[id].helpUri (SARIF helpUri target).
  lines.push("## Rule details");
  lines.push("");
  lines.push("How to change or waive a rule (see [configuration.md](configuration.md)):");
  lines.push("");
  lines.push('- **Configure:** in `dsaf.config.json`, `"rules": { "<rule id>": "off" | "warn" | "error" }`. `off` drops the finding, `warn` reports it at Reflex, `error` makes it block as Floor. A config that `extends` another cannot lower a rule the parent lists in `locked`.');
  lines.push("- **Inline waiver:** a comment `dsaf-ignore <rule id> -- <concrete reason, at least 12 characters>` next to the code. Accepted for Reflex and Finish findings. On a Floor finding it is rejected and reported as `dsaf/floor-waiver-rejected`.");
  lines.push('- **Central waiver:** an entry in `.dsaf/waivers.json` with `rule`, either `files` (globs) or `file` + `snippetHash` (mutually exclusive), `reason`, and `owner`. A Floor finding is waived only when `dsaf.config.json` sets `"allowFloorWaivers": true` and the entry also has `approvedBy` and a non-expired `expires` (`YYYY-MM-DD >= today`). Rules with basis `meta` cannot be waived.');
  lines.push("- **Gate profiles:** a Floor rule blocks the build only in the profiles listed for it; in the other profiles it is reported at Reflex. `--profile strict` gates every Floor rule.");
  lines.push("");
  const tierName = { floor: "Floor", reflex: "Reflex", finish: "Finish" };
  for (const r of [...entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const slug = r.helpUri.split("#")[1];
    const tier = String(r.tier || "reflex").toLowerCase();
    const sc = (r.standards || []).map((s) => [s.spec, s.sc, s.level ? `(Level ${s.level})` : "", s.technique ? `technique ${s.technique}` : ""].filter(Boolean).join(" "));
    lines.push(`<a id="${slug}"></a>`, "", `### \`${r.id}\``);
    lines.push("");
    lines.push(escProse(r.shortDescription));
    lines.push("");
    lines.push(`- **Tier:** ${tierName[tier] || tier} (default level \`${r.defaultLevel}\`)`);
    if (tier === "floor") lines.push(`- **Blocks the gate in profiles:** ${GATE_PROFILES.filter((p) => ruleGatesInProfile(r.id, p)).map((p) => `\`${p}\``).join(", ")}`);
    lines.push(`- **Basis:** \`${r.basis ?? "unknown"}\``);
    lines.push(`- **Success criteria:** ${sc.length > 0 ? sc.join("; ") : "none (not a WCAG success-criterion failure)"}`);
    lines.push(`- **Maturity:** ${r.maturity ?? "unknown"} · **Since:** ${r.since ?? "unknown"}${r.stableSince ? ` · **Stable since:** ${r.stableSince}` : ""} · **Auto-fix (\`dsaf fix\`):** ${r.fixable ? "yes" : "no"}`);
    lines.push(`- **Why:** ${escProse(r.rationale) || "_not recorded_"}`);
    lines.push(`- **Fix:** ${escProse(r.help)}`);
    // A changed policy must not hide its own change: config levels do not apply to this rule (changed-lines.mjs policyChangeFindings).
    if (r.id !== "dsaf/policy-changed") lines.push(`- **Configure:** \`"rules": { "${r.id}": "off" }\` (or \`"warn"\` / \`"error"\`)`);
    lines.push(
      `- **Waive:** ${
        r.basis === "meta"
          ? "cannot be waived (it reports on the tool or on waivers)."
          : tier === "floor"
          ? "central waiver only, with `allowFloorWaivers`, `owner`, `approvedBy` and `expires`; an inline `dsaf-ignore` is rejected."
          : `inline \`dsaf-ignore ${r.id} -- <reason>\` or a central waiver.`
      }`
    );
    lines.push("");
    const examples = ["invalid", "valid"].map((kind) => fixtureExample(fixturesDir, slug, kind)).filter(Boolean);
    for (const ex of examples) lines.push(...ex);
  }

  return lines.join("\n");
}

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      strict: true,
      allowPositionals: false,
      options: {
        out: { type: "string" },
        check: { type: "boolean", default: false },
        "allow-rule-removal": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }

  if (values.help) {
    console.log("Usage: node scripts/generate-rule-docs.mjs [--out docs/rules-reference.md] [--check] [--allow-rule-removal] [--help]");
    process.exit(0);
  }

  const outPath = values.out ? resolve(values.out) : DEFAULT_OUT;
  const generated = renderRuleDocsMarkdown();
  const counts = { ...ruleCounts(), version: DSAF_VERSION };
  // Quoted counts belong to the repository docs, so only the default output updates them.
  let staleCounts;
  try {
    staleCounts = values.out ? [] : staleCountedDocs(counts);
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const existing = existsSync(outPath) ? readFileSync(outPath, "utf8") : null;
  const generatedIds = new Set(documentedRuleIds(generated));
  const removed = existing === null ? [] : documentedRuleIds(existing).filter((id) => !generatedIds.has(id));

  if (values.check) {
    if (existing === null) {
      console.error(`ERROR: Missing ${outPath}. Run: node scripts/generate-rule-docs.mjs`);
      process.exit(1);
    }
    if (existing !== generated) {
      const lost = removed.length > 0 ? ` The catalog no longer has ${removed.join(", ")}; if that is intended, run it with --allow-rule-removal.` : "";
      console.error(`ERROR: ${outPath} is out of date with RULE_CATALOG. Run: node scripts/generate-rule-docs.mjs${lost}`);
      process.exit(1);
    }
    if (staleCounts.length > 0) {
      console.error(`ERROR: the rule counts quoted in ${staleCounts.map((d) => d.file).join(", ")} differ from RULE_CATALOG or version.mjs (v${counts.version}, ${counts.total} rules: ${counts.floor} Floor, ${counts.reflex} Reflex, ${counts.finish} Finish). Run: node scripts/generate-rule-docs.mjs`);
      process.exit(1);
    }
    console.log(`DOCS_RULES_REFERENCE_UP_TO_DATE (${counts.total} rules)`);
    process.exit(0);
  }

  if (removed.length > 0 && !values["allow-rule-removal"]) {
    console.error(`ERROR: RULE_CATALOG no longer has ${removed.join(", ")}, which ${relative(REPO_ROOT, outPath)} lists. If removing them is intended, run: node scripts/generate-rule-docs.mjs --allow-rule-removal`);
    process.exit(1);
  }

  const assertNoSymlink = (targetPath) => {
    const absTarget = resolve(targetPath);
    const repoReal = realpathSync(REPO_ROOT);
    let cur = absTarget;
    while (true) {
      try {
        if (lstatSync(cur).isSymbolicLink()) {
          throw new Error(`Refusing to write through symlink: ${cur}`);
        }
      } catch (err) {
        if (err && err.code !== "ENOENT") throw err;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      const rel = relative(REPO_ROOT, parent);
      const relReal = relative(repoReal, parent);
      const inRepo = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
      const inRepoReal = relReal === "" || (relReal !== ".." && !relReal.startsWith(`..${sep}`) && !isAbsolute(relReal));
      if (!inRepo && !inRepoReal) break;
      cur = parent;
    }
  };
  assertNoSymlink(outPath);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, generated, "utf8");
  for (const doc of staleCounts) {
    assertNoSymlink(doc.path);
    writeFileSync(doc.path, doc.content, "utf8");
    console.log(`UPDATED_RULE_COUNTS: ${doc.file}`);
  }
  console.log(`GENERATED_RULE_DOCS: ${outPath} (${counts.total} rules)`);
}

function canonScriptPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

if (process.argv[1] && canonScriptPath(process.argv[1]) === canonScriptPath(fileURLToPath(import.meta.url))) {
  main();
}
