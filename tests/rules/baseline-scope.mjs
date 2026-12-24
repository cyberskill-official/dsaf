/**
 * R14-gate-79: a finding baseline over projects of two packages, each with fixtures of a rule. Imported by run.mjs.
 *   - What only a run with --scope finds is of the rules that docs/concepts.md names, and each of these is seen here.
 *   - Once that is accepted, a harmless change (a rename, or `write` and `prune` of the project or of each package) gives no
 *     new finding, for the project and for each package.
 *   - When a package is removed, `prune` of the project leaves no entry of its scope.
 * R14-gate-81: the same for an entry of every rule, whatever the run looked for.
 */
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const { runAuditPipeline } = await import("../../skill/scripts/audit-pipeline.mjs");
const { diffFindingsAgainstBaseline, identityOfRule, isScopeOnlyRule, needsWholeRun, withoutOverruled, writeFindingBaseline } = await import("../../skill/scripts/audit-diff.mjs");
const { checkTarget } = await import("../../skill/scripts/dsaf-hook.mjs");
const { scanTarget } = await import("../../skill/scripts/audit-tokens.mjs");
const { loadConfig } = await import("../../skill/scripts/config.mjs");
const { RULE_CATALOG } = await import("../../skill/scripts/ci-report.mjs");

const PACKAGES = ["packages/a", "packages/b"];
const namesIn = (dir) => (existsSync(dir) ? readdirSync(dir).filter((name) => !/^[._]/.test(name)).sort() : []);
// Where the first fixtures of a rule do not show what a scope finds alone.
const PAIRS = {
  "rsc-barrel-use-client": ["after-leading-comment", "directive-in-leaf"],
  "optional-peer-leak": ["direct-import-in-entry", "adapter-outside-entry-graph"],
  "token-cvd-indistinct": ["delta-e-7.97.tokens.json", "identical.tokens.json", "invalid"],
  "token-syntax-contrast": ["pale-on-white.tokens.json", "ratio-4.49.tokens.json", "invalid"],
};
const put = (dir, files) => {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
};
/** One package: the shared context of the rule, and a fixture where the scanner of the rule looks for it. */
function putFixture(rule, kind, name, dir) {
  const [context, scanner, from] = ["_context", "_scanner", `${kind}/${name}`].map((rel) => join(HERE, rule, rel));
  mkdirSync(join(dir, "src"), { recursive: true });
  if (existsSync(context)) cpSync(context, dir, { recursive: true });
  const isDesignMd = existsSync(scanner) && readFileSync(scanner, "utf8").trim() === "design-md";
  cpSync(from, statSync(from).isDirectory() ? dir : isDesignMd ? join(dir, "DESIGN.md") : join(dir, "src", name), { recursive: true });
  if (!existsSync(join(dir, "package.json"))) put(dir, { "package.json": JSON.stringify({ name: basename(dir) }) });
}
// Two rules that no pair of fixtures shows: a scale in the other package, and a bundle over the default size.
const story = (name) => ({
  [`src/components/${name}.tsx`]: `import React from "react";\nexport function ${name}() {\n  return <section className="${name}">x</section>;\n}\n`,
  [`src/components/${name}.stories.tsx`]: `import { ${name} } from "./${name}";\nexport default { component: ${name} };\nexport const A = {};\n`,
});
const EXTRA = {
  "css-proliferation": (dir) => {
    put(join(dir, PACKAGES[0]), { "z.css": ":root { --z-modal: 100; --z-toast: 200; }\n.m { z-index: var(--z-modal); }\n" });
    put(join(dir, PACKAGES[1]), { "spike.css": ".x { z-index: 99999; }\n" });
  },
  "bundle-gzip-budget": (dir) =>
    put(join(dir, PACKAGES[0]), {
      "package.json": JSON.stringify({ name: "@acme/ui", version: "1.0.0", main: "src/index.ts", peerDependencies: { react: "*" } }),
      ".storybook/main.ts": "export default {};\n",
      "tokens/base.tokens.json": JSON.stringify({ ink: { $type: "color", a: { $value: "#112233" } } }),
      ...story("Button"),
      ...story("Card"),
      "src/index.ts": 'export * from "./components/Button";\nexport * from "./components/Card";\n',
      "dist/index.js": `export const x = "${Array.from({ length: 90_000 }, (_, i) => ((i * 7919 + ((i * i) % 104_729) * 31) % 9973).toString(36)).join("")}";\n`,
    }),
};

const root = mkdtempSync(join(tmpdir(), "dsaf-baseline-scope-"));
const [dir, base] = [join(root, "project"), join(root, "baseline.json")];
const run = (scope, more = {}) => runAuditPipeline({ target: dir, config: loadConfig(dir), profile: "strict", maxFindingsInSummary: 0, failOn: "none", failOnUnanalysed: false, ...(scope ? { scope } : {}), ...more });
const gate = (scope) => run(scope, { findingBaselinePath: base }).findingBaselineDiff;
/** `dsaf baseline write` and `prune`, as the command line does them. */
const rewrite = (command, scope) => {
  let report = run(scope);
  let whole;
  const doc = existsSync(base) ? JSON.parse(readFileSync(base, "utf8")) : { schema: "dsaf-finding-baseline/2", entries: [] };
  const compare = () => diffFindingsAgainstBaseline(report, doc, { repoRoot: dir, warnMismatch: false, baselinePath: base, whole });
  let diff = compare();
  if (scope && (needsWholeRun(diff) || (command === "write" && diff.newCount > 0))) {
    whole = run();
    report = withoutOverruled(report, whole, dir);
    diff = compare();
  }
  const kept = { entries: [...(diff.notJudgedEntries ?? []), ...diff.rewrite.grown, ...(diff.waivedEntries ?? [])], ...diff.rewrite };
  writeFindingBaseline(command === "write" ? report : diff.baselinedFindings, base, { repoRoot: dir, rootDir: root, whole, allowIncrease: true, ...(command === "write" ? {} : { run: report, keep: kept }) });
};
const filesIn = (from, rel = "") =>
  readdirSync(join(from, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesIn(from, `${rel}${e.name}/`) : [`${rel}${e.name}`]));
const renameUi = (to) => {
  for (const file of PACKAGES.flatMap((pkg) => (existsSync(join(dir, pkg)) ? filesIn(join(dir, pkg)).map((rel) => join(dir, pkg, rel)) : []))) {
    if (!/\.(?:css|scss|less|html|vue|svelte|[jt]sx)$/.test(file)) continue;
    renameSync(file, `${file}.tmp`); // a disk that ignores case may keep the old name otherwise
    renameSync(`${file}.tmp`, join(dirname(file), to(basename(file))));
  }
};
const CHANGES = {
  "no change": () => {},
  "a file renamed": () => renameUi((name) => `r-${name}`),
  "a file renamed in case only": () => renameUi((name) => (name[0] === name[0].toUpperCase() ? name[0].toLowerCase() : name[0].toUpperCase()) + name.slice(1)),
  "a directory renamed": () => {
    for (const pkg of PACKAGES) if (existsSync(join(dir, pkg, "src"))) renameSync(join(dir, pkg, "src"), join(dir, pkg, "code"));
  },
  "baseline write .": () => rewrite("write"),
  "baseline prune .": () => rewrite("prune"),
  "baseline write . --scope": () => PACKAGES.forEach((pkg) => existsSync(join(dir, pkg)) && rewrite("write", pkg)),
  "baseline prune . --scope": () => PACKAGES.forEach((pkg) => existsSync(join(dir, pkg)) && rewrite("prune", pkg)),
};

test("R14-gate-79: a baseline of two packages, by project and by scope", () => {
  const today = process.env.DSAF_TEST_TODAY;
  process.env.DSAF_TEST_TODAY = "2026-06-15";
  const onlyInScope = new Map();
  const removed = new Set();
  const wrong = [];
  try {
    const rules = [...new Set([...namesIn(HERE).filter((rule) => existsSync(join(HERE, rule, "invalid"))), ...Object.keys(EXTRA)])];
    rules.forEach((rule, i) => {
      const [invalid, valid] = [namesIn(join(HERE, rule, "invalid")), namesIn(join(HERE, rule, "valid"))];
      const builds = [
        () => {
          putFixture(rule, "invalid", PAIRS[rule]?.[0] ?? invalid[0], join(dir, PACKAGES[0]));
          if (PAIRS[rule]) putFixture(rule, PAIRS[rule][2] ?? "valid", PAIRS[rule][1], join(dir, PACKAGES[1]));
          else if (i % 3 || rule.startsWith("token-")) putFixture(rule, "invalid", invalid[1], join(dir, PACKAGES[1]));
          else putFixture(rule, "valid", valid[0], join(dir, PACKAGES[1]));
        },
        ...(EXTRA[rule] ? [() => EXTRA[rule](dir)] : []),
      ];
      for (const build of builds) {
        rmSync(dir, { recursive: true, force: true });
        rmSync(base, { force: true });
        put(dir, { "package.json": JSON.stringify({ name: "m", private: true, workspaces: ["packages/*"], dependencies: { "@mui/material": "5" } }) });
        build();
        const scopes = PACKAGES.filter((pkg) => existsSync(join(dir, pkg)));
        rewrite("write");
        for (const scope of scopes) {
          const { newFindings, notice } = gate(scope);
          for (const f of newFindings) onlyInScope.set(f.ruleId, `${rule}: ${scope}/${f.file}`);
          if (newFindings.length > 0 && !notice) wrong.push(`${rule}: no notice for ${newFindings[0].ruleId}`);
          rewrite("write", scope);
        }
        const names = Object.keys(CHANGES);
        const name = names[i % names.length];
        CHANGES[name]();
        for (const scope of ["", ...scopes]) {
          for (const f of gate(scope).newFindings) {
            if (canMove(f.ruleId) || !name.includes("renamed")) wrong.push(`${rule}, ${name}, ${scope || "the project"}: ${f.ruleId} ${f.file}`);
          }
        }
        const ofScopes = () => JSON.parse(readFileSync(base, "utf8")).entries.filter((e) => e.scope);
        for (const e of ofScopes()) if (e.scope === PACKAGES[0]) removed.add(e.ruleId);
        rmSync(join(dir, PACKAGES[0]), { recursive: true, force: true });
        rewrite("prune");
        for (const e of ofScopes()) if (e.scope === PACKAGES[0]) wrong.push(`${rule}, ${e.scope} removed: prune keeps ${e.ruleId} ${e.file}`);
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
    if (today === undefined) delete process.env.DSAF_TEST_TODAY;
    else process.env.DSAF_TEST_TODAY = today;
  }
  assert.deepEqual(wrong, []);
  for (const id of ["component-parity-gap", "story-coverage-gap", "adoption-low", "design-md-broken-ref", "waiver-receipt-drift", "bilingual-parity-gap"]) assert.ok(removed.has(`dsaf/${id}`), `control: an entry of ${id} lost its directory`);

  const docs = readFileSync(join(HERE, "../../docs/concepts.md"), "utf8");
  const table = /\| Only a scan of the scope can find \| Rules \|\n.*\n((?: *\|.*\n)+)/.exec(docs)?.[1];
  assert.ok(table, "docs/concepts.md has the table of the rules");
  const named = [...table.matchAll(/^ *\|.*?\|(.*)\|$/gm)].flatMap(([, rules]) => [...rules.matchAll(/`([^`]+)`/g)].map((m) => m[1]));
  const isNamed = (id) => named.filter((name) => (name.endsWith("*") ? id.startsWith(`dsaf/${name.slice(0, -1)}`) : id === `dsaf/${name}`));
  assert.deepEqual([...onlyInScope].filter(([id]) => isNamed(id).length === 0), [], "found with --scope only, and not named in docs/concepts.md");
  assert.deepEqual(named.filter((name) => ![...onlyInScope.keys()].some((id) => isNamed(id).includes(name))), [], "named in docs/concepts.md, and never found with --scope only");
  assert.deepEqual(Object.keys(RULE_CATALOG).filter((id) => isScopeOnlyRule(id) !== isNamed(id).length > 0), [], "the notice is for the rules of docs/concepts.md");
});

const canMove = (id) => ["place", "token"].includes(identityOfRule(id)?.kind);
test("R14-gate-81: an entry whose scope is gone is resolved, whatever its rule", () => {
  const root = mkdtempSync(join(tmpdir(), "dsaf-baseline-lost-"));
  const [dir, base] = [join(root, "project"), join(root, "baseline.json")];
  const [SCOPE, OTHER] = ["packages/ds", "packages/app"];
  // Every rule with a finding outside of the browser audit, a custom rule that the run does not have, and a rule of no release.
  const rules = [...Object.keys(RULE_CATALOG).filter((id) => identityOfRule(id)?.kind !== "browser"), "acme/no-longer-there", "dsaf/no-longer-there"];
  const entry = (ruleId, i, scope) => ({ ruleId, tier: "reflex", file: `${scope}/${/design-md/.test(ruleId) ? "DESIGN.md" : /waiver-(?:expired|receipt)/.test(ruleId) ? ".dsaf/waivers.json" : /dtcg|token/.test(ruleId) ? "x.tokens.json" : "src/x.css"}`, snippetHash: `s:${String(i).padStart(16, "0")}`, occurrence: 0, scope });
  const files = { "package.json": '{"name":"m","private":true,"workspaces":["packages/*"]}', [`${OTHER}/src/a.css`]: ".a { margin: 0; }\n", [`${SCOPE}/src/a.css`]: ".a { margin: 0; }\n", "legacy/old.tokens.json": "{}", "legacy/old.css": ".l { margin: 0; }\n" };
  const audit = (options = {}) => runAuditPipeline({ target: dir, maxFindingsInSummary: 0, failOn: "none", failOnUnanalysed: false, config: { ignores: ["legacy/**"], ...options.config }, ...(options.scope ? { scope: options.scope } : {}) });
  const doc = { schema: "dsaf-finding-baseline/2", version: 2, entries: [SCOPE, OTHER].flatMap((scope) => rules.map((id, i) => entry(id, i, scope))) };
  const judge = (report) => {
    const diff = diffFindingsAgainstBaseline(report, doc, { repoRoot: dir, warnMismatch: false, baselinePath: base });
    const [kept, gone] = [diff.notJudgedEntries ?? [], diff.resolvedBaselineEntries].map((list) => (scope) => list.filter((e) => e.scope === scope).map((e) => e.ruleId).sort());
    return { kept, gone };
  };
  const all = [...rules].sort();
  const off = { rules: Object.fromEntries(Object.keys(RULE_CATALOG).filter((id) => /css-proliferation|component-parity-gap|named-color/.test(id)).map((id) => [id, "off"])) };
  // One run of each kind. `isWhole`: it is of the whole project and makes every scan.
  const runs = () => [
    ["audit", audit(), true],
    ["audit, rules off", audit({ config: off }), true],
    ["audit --scope of another package", audit({ scope: OTHER }), false],
    ["hook check", checkTarget(dir, {}), false],
    ["tokens", scanTarget(dir, {}), false],
  ];
  try {
    put(dir, files);
    for (const [name, report] of runs()) assert.deepEqual(judge(report).gone(SCOPE), [], `${name}: the directory is there, and nobody looked at it alone`);
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const parent = join(dir, "packages");
      const reports = runs();
      chmodSync(parent, 0);
      try {
        for (const [name, report] of reports) assert.deepEqual(judge(report).gone(SCOPE), [], `${name}: a directory that cannot be read is not gone`);
      } finally {
        chmodSync(parent, 0o755);
      }
    }
    for (const how of ["removed", "renamed"]) {
      rmSync(dir, { recursive: true, force: true });
      put(dir, files);
      if (how === "removed") rmSync(join(dir, SCOPE), { recursive: true });
      else renameSync(join(dir, SCOPE), join(dir, "packages/ui"));
      for (const [name, report, isWhole] of runs()) {
        const { kept, gone } = judge(report);
        // Code and tokens can be in a file that such a run did not look at.
        assert.deepEqual(kept(SCOPE), isWhole ? [] : all.filter(canMove), `${name}, ${how}: kept`);
        assert.deepEqual(gone(SCOPE), isWhole ? all : all.filter((id) => !canMove(id)), `${name}, ${how}: resolved`);
        if (!name.includes("--scope")) assert.deepEqual(gone(OTHER), [], `${name}, ${how}: the other package is there`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // A renamed package is another one: what is about the package is new there, and the entries of the old name go.
  const site = mkdtempSync(join(tmpdir(), "dsaf-baseline-renamed-"));
  try {
    const file = join(site, "baseline.json");
    const at = join(site, "project");
    put(join(at, SCOPE), {
      "package.json": JSON.stringify({ name: "@acme/ui", version: "1.0.0", main: "src/index.ts", peerDependencies: { react: "*" } }),
      ".storybook/main.ts": "export default {};\n",
      "tokens/base.tokens.json": JSON.stringify({ ink: { $type: "color", a: { $value: "#112233" } } }),
      ...story("Button"),
      ...story("Card"),
      "src/index.ts": 'export * from "./components/Button";\nexport * from "./components/Card";\n',
    });
    put(at, { "package.json": '{"name":"m","private":true,"workspaces":["packages/*"],"dependencies":{"@mui/material":"5"}}', [`${OTHER}/a.css`]: ".a { margin: 0; }\n" });
    const scan = (scope, more = {}) => runAuditPipeline({ target: at, scope, maxFindingsInSummary: 0, failOn: "none", failOnUnanalysed: false, ...more });
    const parity = (list) => list.filter((f) => f.ruleId === "dsaf/component-parity-gap").length;
    writeFindingBaseline(scan(SCOPE), file, { repoRoot: at, rootDir: site, allowIncrease: true, whole: scan() });
    assert.equal(parity(JSON.parse(readFileSync(file, "utf8")).entries.filter((e) => e.scope === SCOPE)), 2, "control: an entry of the scope");
    renameSync(join(at, SCOPE), join(at, "packages/ui"));
    const diff = scan("packages/ui", { findingBaselinePath: file }).findingBaselineDiff;
    assert.deepEqual([parity(diff.newFindings), parity(diff.resolvedBaselineEntries)], [2, 2], "renamed: new, and the old one is resolved");

    // Accepted without --scope: the package makes the project a design system, and without the package it is none.
    renameSync(join(at, "packages/ui"), join(at, SCOPE));
    put(at, { "package.json": files["package.json"] });
    rmSync(file);
    writeFindingBaseline(scan(), file, { repoRoot: at, rootDir: site, allowIncrease: true });
    const accepted = JSON.parse(readFileSync(file, "utf8")).entries.filter((e) => !canMove(e.ruleId));
    assert.deepEqual([parity(accepted), accepted.some((e) => e.scope)], [2, false], "control: entries without a scope");
    const without = () => scan(undefined, { findingBaselinePath: file }).findingBaselineDiff;
    put(at, { "package.json": '{"name":"m","private":true,"workspaces":["packages/*"],"dependencies":{"@mui/material":"5"}}' });
    assert.equal(parity(without().resolvedBaselineEntries), 0, "no design system now, and the package is there: only a run of the package can tell");
    rmSync(join(at, SCOPE), { recursive: true });
    const { notJudgedEntries = [], resolvedBaselineEntries } = without();
    assert.deepEqual([parity(resolvedBaselineEntries), notJudgedEntries.filter((e) => e.file.startsWith(`${SCOPE}/`))], [2, []], "the package is removed");
  } finally {
    rmSync(site, { recursive: true, force: true });
  }
});
