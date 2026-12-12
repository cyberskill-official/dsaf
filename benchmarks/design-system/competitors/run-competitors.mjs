#!/usr/bin/env node
// Score competitor tools on the design-system drift corpus, using tools you installed yourself. Never installs anything
// and is not part of CI. See ../README.md, "Competitor runs", for the pinned versions and install commands.
//   node benchmarks/design-system/competitors/run-competitors.mjs --tools-dir <dir> [--raw-dir <dir>] [--json] [--help]
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HERE as BENCH, CORPUS, loadLabels, score } from "../lib.mjs";
import { normalizers, parseReport } from "./normalize.mjs";

const USAGE = `Usage: node benchmarks/design-system/competitors/run-competitors.mjs --tools-dir <dir> [--raw-dir <dir>] [--json] [--help]

  --tools-dir <dir>  Directory holding one npm prefix per tool (<dir>/stylelint, <dir>/eslint, <dir>/biome, <dir>/oxlint,
                     <dir>/htmlvalidate), each created with "npm install --prefix <dir>/<tool> <pinned packages>".
                     Tools that are missing are reported as skipped.
  --raw-dir <dir>    Optional. JSON reports you saved from the direct competitors (axara.json, dsdrift.json,
                     designwarden.json, buoy.json), each produced on a copy of corpus/ with the configs in configs/.
  --json             Print the scores as JSON.
  --help, -h         Show this help.

Scores T1 to T3 (strict and loose) with the same labels and family map as run.mjs. Never installs anything.`;

const args = process.argv.slice(2);
const opts = { toolsDir: null, rawDir: null, json: false };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--help" || a === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else if (a === "--json") opts.json = true;
  else if (a === "--tools-dir" || a === "--raw-dir") {
    const next = args[++i];
    if (!next || next.startsWith("-")) {
      console.error(`${a} needs a directory path`);
      process.exit(2);
    }
    opts[a === "--tools-dir" ? "toolsDir" : "rawDir"] = resolve(next);
  } else {
    console.error(`Unknown argument: ${a}`);
    process.exit(2);
  }
}
if (!opts.toolsDir && !opts.rawDir) {
  console.error("Pass --tools-dir <dir> (and optionally --raw-dir <dir>). See --help.");
  process.exit(2);
}

const CONFIGS = join(BENCH, "competitors", "configs");
const STYLE_GLOB = "**/*.{css,scss,less,vue,svelte,html,tsx,ts}";

// Pinned versions measured on 2026-12-12. `check` is the package whose installed version is compared.
const TOOLS = [
  {
    key: "stylelint",
    bin: "stylelint",
    pinned: ["stylelint@18.2.0", "stylelint-declaration-strict-value@1.13.0", "postcss-html@2.0.1", "postcss-scss@4.0.9", "postcss-less@8.1.0", "postcss-styled-syntax@0.7.4"],
    configs: ["stylelint.goodfaith.mjs"],
    args: ["corpus/t1-css/" + STYLE_GLOB, "corpus/t1-css-ext/" + STYLE_GLOB, "--config", "stylelint.goodfaith.mjs", "--formatter", "json", "--allow-empty-input"],
  },
  {
    key: "eslint",
    bin: "eslint",
    pinned: [
      "eslint@9.39.5",
      "eslint-plugin-jsx-a11y@6.10.2",
      "typescript-eslint@8.75.0",
      "typescript@5.9.3",
      "eslint-plugin-tailwindcss@4.4.0",
      "tailwindcss@4.3.5",
      "eslint-plugin-vuejs-accessibility@2.6.3",
      "vue-eslint-parser@10.5.1",
      "@html-eslint/eslint-plugin@0.69.0",
      "@html-eslint/parser@0.69.0",
      "eslint-plugin-svelte@3.24.1",
      "svelte@5.60.2",
      "@shadcn/lint@0.2.5",
      "eslint-plugin-design-tokens@1.6.0",
    ],
    configs: ["eslint.goodfaith.mjs", "eslint.common.mjs"],
    args: ["-c", "eslint.goodfaith.mjs", "-f", "json", "corpus"],
  },
  { key: "biome", bin: "biome", pinned: ["@biomejs/biome@2.6.10"], configs: [["biome.goodfaith.json", "biome.json"]], args: ["lint", "--reporter=json", "--max-diagnostics=10000", "corpus"] },
  { key: "oxlint", bin: "oxlint", pinned: ["oxlint@1.97.0"], configs: [], args: ["--jsx-a11y-plugin", "-f", "json", "corpus"] },
  {
    key: "htmlvalidate",
    bin: "html-validate",
    pinned: ["html-validate@11.28.0", "html-validate-vue@9.3.1"],
    configs: ["htmlvalidate.goodfaith.json"],
    args: ["--config", "htmlvalidate.goodfaith.json", "--ext", "html,vue", "-f", "json", "corpus/t3-a11y", "corpus/t3-a11y-ext"],
  },
];
const RAW_TOOLS = ["axara", "dsdrift", "designwarden", "buoy"];
const GROUPS = { "Lint stack (Stylelint + ESLint)": ["stylelint", "eslint"], Biome: ["biome"], oxlint: ["oxlint"], "html-validate": ["htmlvalidate"], Axara: ["axara"], "ds-drift": ["dsdrift"], "design-warden": ["designwarden"], Buoy: ["buoy"] };

const notes = [];
const findingsByTool = {};

function installedVersion(prefix, spec) {
  const name = spec.slice(0, spec.lastIndexOf("@"));
  const p = join(prefix, "node_modules", name, "package.json");
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")).version : null;
}

if (opts.toolsDir) {
  // Workspace layout the configs expect: <ws>/corpus/... with the shared token files at corpus/_tokens/,
  // configs at <ws>/, and <ws>/node_modules pointing at the tool's own install.
  const ws = mkdtempSync(join(tmpdir(), "dsaf-ds-competitors-"));
  try {
    const corpusDir = join(ws, "corpus");
    cpSync(CORPUS, corpusDir, { recursive: true });
    cpSync(join(BENCH, "competitors", "tokens"), join(corpusDir, "_tokens"), { recursive: true });
    for (const tool of TOOLS) {
      const prefix = join(opts.toolsDir, tool.key);
      const bin = join(prefix, "node_modules", ".bin", process.platform === "win32" ? `${tool.bin}.cmd` : tool.bin);
      if (!existsSync(bin)) {
        notes.push(`skipped ${tool.key}: ${bin} not found. Install it with: npm install --prefix <tools-dir>/${tool.key} ${tool.pinned.join(" ")}`);
        continue;
      }
      for (const spec of tool.pinned) {
        const got = installedVersion(prefix, spec);
        const want = spec.slice(spec.lastIndexOf("@") + 1);
        if (got !== want) notes.push(`${tool.key}: ${spec.slice(0, spec.lastIndexOf("@"))} is ${got ?? "missing"}, the 2026-12-12 run used ${want}`);
      }
      rmSync(join(ws, "node_modules"), { recursive: true, force: true });
      symlinkSync(join(prefix, "node_modules"), join(ws, "node_modules"), "junction");
      for (const c of tool.configs) {
        const [from, to] = Array.isArray(c) ? c : [c, c];
        cpSync(join(CONFIGS, from), join(ws, to));
      }
      const r = spawnSync(bin, tool.args, { cwd: ws, encoding: "utf8", maxBuffer: 1 << 28, shell: process.platform === "win32" });
      const report = parseReport(r.stdout) ?? parseReport(r.stderr);
      if (!report) {
        notes.push(`${tool.key}: no JSON report (exit ${r.status}): ${(r.stderr || r.error?.message || "").trim().slice(0, 300)}`);
        continue;
      }
      findingsByTool[tool.key] = normalizers[tool.key](report, corpusDir);
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

if (opts.rawDir) {
  for (const key of RAW_TOOLS) {
    const p = join(opts.rawDir, `${key}.json`);
    if (!existsSync(p)) {
      notes.push(`skipped ${key}: ${key}.json not in --raw-dir`);
      continue;
    }
    const report = parseReport(readFileSync(p, "utf8"));
    if (!report) {
      notes.push(`${key}: ${key}.json is not JSON`);
      continue;
    }
    findingsByTool[key] = normalizers[key](report);
  }
}

const labels = loadLabels();
const results = {};
for (const [name, keys] of Object.entries(GROUPS)) {
  if (!keys.every((k) => findingsByTool[k])) continue;
  const f = keys.flatMap((k) => findingsByTool[k]);
  const pick = (s) => Object.fromEntries(["T1", "T2", "T3"].map((t) => [t, { detected: s[t].detected, defects: s[t].defects, falsePositives: s[t].falsePositives, clean: s[t].clean, missed: s[t].missed }]));
  results[name] = { strict: pick(score(f, labels.cases)), loose: pick(score(f, labels.cases, { loose: true })) };
}

if (opts.json) console.log(JSON.stringify({ results, notes }, null, 2));
else {
  for (const n of notes) console.log(`note: ${n}`);
  if (!Object.keys(results).length) console.log("No tool produced a report. Nothing to score.");
  for (const [name, r] of Object.entries(results)) {
    const cell = (s) => `${s.detected}/${s.defects} fp ${s.falsePositives}/${s.clean}`;
    console.log(`${name.padEnd(32)} strict: T1 ${cell(r.strict.T1)}  T2 ${cell(r.strict.T2)}  T3 ${cell(r.strict.T3)}   loose T1 ${r.loose.T1.detected} T2 ${r.loose.T2.detected} T3 ${r.loose.T3.detected}`);
  }
  console.log("\nCompare with the published numbers in competitors/results-2026-12-12.json.");
}
