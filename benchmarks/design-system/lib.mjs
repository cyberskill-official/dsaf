// Shared by run.mjs and competitors/run-competitors.mjs: labels, the rule-name-to-family map, and the per-case scorer.
// The family map was written from rule names before any tool was scored (see README.md, "Scoring rubric") and is
// tool-agnostic: it keys on words in the rule id, never on which cases a rule happened to hit.
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = join(HERE, "..", "..");
export const CORPUS = join(HERE, "corpus");

export const loadLabels = () => JSON.parse(readFileSync(join(CORPUS, "labels.json"), "utf8"));

/** Copy the corpus (or one task directory of it) to a fresh temp dir; returns { dir, cleanup }. */
export function tempCorpus(sub = "") {
  const dir = mkdtempSync(join(tmpdir(), "dsaf-ds-bench-"));
  cpSync(join(CORPUS, sub), join(dir, sub), { recursive: true });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// ---------------------------------------------------------------- rule families
const A11Y = /a11y|rgaa|accessib|alt\b|alt-|-alt|alttext|aria|label|\brole|tabindex|lang|title|caption|interactive|key-?events|keyboard|anchor|heading|autocomplete|distracting|duplicate-id|no-dup-id|scalable|refresh|headers|li-container|listitem|wcag|svg-?img|element-required-content|element-permitted|unique-landmark|input-missing|text-content|no-autoplay|area-alt|meta-refresh|valid-id|hidden-focus|empty-/i;
const NOT_A11Y = /noUnused|no-unused|explicit-any|noExplicitAny|func-style|indent|newline|require-meta-viewport|require-form-method|classnames-order|canonical|custom-classname|title-case|element-name|close-order|sort-imports|one-var|id-length|init-declarations|no-ternary|magic-numbers|unicode-regexp|no-script-url|noScriptUrl|prefer-tag-over-role|useSemanticElements|long-title|no-inline-style|svelte\/valid-compile-other/i;
const COLOR = /colou?r|shadow|hex|named|function-disallowed|raw-colors|palette/i;
const DIM = /spacing|font.size|strict-value|off-grid|typograph|z-?index|radius|scale|font-size|dimension|magic|off-scale|border/i;
const IMPORTANT = /important/i;
const TW = /arbitrar|tailwind-arb|no-restricted-classes/i;
// T7 (DESIGN.md lint): one family per labelled defect kind. Summary and completeness notes match none of them.
const T7 = {
  "broken-ref": /broken-ref|unresolved-ref/i,
  contrast: /contrast/i,
  "missing-primary": /missing-primary/i,
  "section-order": /section-order|duplicate-section/i,
  "unknown-key": /unknown-key|token-like-ignored/i,
};

/** Family of a finding, from its rule id and the corpus-relative file it was reported on. */
export function family(rule, file) {
  if (/^t2-/.test(file)) return TW.test(rule) || (COLOR.test(rule) && !/dark-variant/.test(rule)) ? "tw" : "other";
  if (/^t1-/.test(file)) {
    if (IMPORTANT.test(rule)) return "important";
    if (TW.test(rule)) return "other";
    if (COLOR.test(rule)) return "color";
    if (DIM.test(rule)) return "dim";
    return "other";
  }
  if (/^t3-/.test(file)) return A11Y.test(rule) && !NOT_A11Y.test(rule) ? "a11y" : "other";
  if (/^t4-/.test(file)) return "dtcg";
  if (/^t7-/.test(file)) return Object.keys(T7).find((k) => T7[k].test(rule)) || "other";
  return "other";
}

/** Families that count as a hit on a defect case. */
export function wantedFamilies(c) {
  if (c.task === "T1") return c.category === "color" ? ["color"] : c.category === "important" ? ["important"] : ["dim"];
  if (c.task === "T2") return ["tw"];
  if (c.task === "T3") return ["a11y"];
  if (c.task === "T4") return ["dtcg"];
  if (c.task === "T7") return [c.category];
  return [];
}

/** Families that make a clean control a false positive. */
export const TASK_FAMILIES = { T1: ["color", "dim", "important"], T2: ["tw"], T3: ["a11y"], T4: ["dtcg"], T7: Object.keys(T7) };

export const SCORED_TASKS = ["T1", "T2", "T3", "T4", "T7"];

/**
 * Score normalized findings against the labels.
 * @param {{file: string, line: number, rule: string, severity: "error"|"warning"|"note"}[]} findings
 *   file is corpus-relative (for example `t1-css/d01-hex-color.css`).
 * @param {{loose?: boolean}} opts strict counts error and warning; loose also counts note.
 */
export function score(findings, cases, { loose = false } = {}) {
  const counted = findings.filter((f) => loose || f.severity === "error" || f.severity === "warning");
  const byFile = new Map();
  for (const f of counted) {
    if (!byFile.has(f.file)) byFile.set(f.file, []);
    byFile.get(f.file).push(f);
  }
  const tasks = {};
  for (const c of [...cases].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (!SCORED_TASKS.includes(c.task)) continue;
    const t = (tasks[c.task] ??= { defects: 0, detected: 0, locatable: 0, located: 0, clean: 0, falsePositives: 0, noise: 0, detectedCases: [], missed: [], falsePositiveCases: [], contested: [], sets: {} });
    const fs = byFile.get(c.file) || [];
    if (c.contested) {
      const fams = c.kind === "defect" ? wantedFamilies(c) : TASK_FAMILIES[c.task];
      t.contested.push(`${c.id}:${c.kind}:${fs.some((f) => fams.includes(family(f.rule, f.file))) ? "flagged" : "not-flagged"}`);
      continue;
    }
    const s = (t.sets[c.set] ??= { defects: 0, detected: 0, clean: 0, falsePositives: 0 });
    if (c.kind === "defect") {
      t.defects++;
      s.defects++;
      if (c.line != null) t.locatable++;
      const hits = fs.filter((f) => wantedFamilies(c).includes(family(f.rule, f.file)));
      if (hits.length) {
        t.detected++;
        s.detected++;
        t.detectedCases.push(c.id);
        if (c.line != null && hits.some((f) => Math.abs(f.line - c.line) <= 2)) t.located++;
      } else {
        t.missed.push(c.id);
      }
    } else {
      t.clean++;
      s.clean++;
      t.noise += fs.length;
      if (fs.some((f) => TASK_FAMILIES[c.task].includes(family(f.rule, f.file)))) {
        t.falsePositives++;
        s.falsePositives++;
        t.falsePositiveCases.push(c.id);
      }
    }
  }
  return tasks;
}

/**
 * T5 count accuracy: 1 minus the mean relative error over the per-component design-system instance counts and the
 * per-tag raw HTML counts in the truth. A count the tool does not report is a relative error of 1; errors are capped at 1.
 */
export function scoreAdoption(truth, measured) {
  const pairs = [
    ...Object.entries(truth.dsInstances).map(([k, v]) => [`ds:${k}`, v, measured?.dsInstances?.[k]]),
    ...Object.entries(truth.rawHtml).map(([k, v]) => [`raw:${k}`, v, measured?.rawHtml?.[k]]),
  ];
  const errs = pairs.map(([, want, got]) => (Number.isFinite(got) ? Math.min(1, Math.abs(got - want) / want) : 1));
  const wrong = pairs.filter(([, want, got]) => got !== want).map(([k, want, got]) => `${k} expected ${want}, got ${got ?? "none"}`);
  return { countAccuracy: Number((1 - errs.reduce((a, b) => a + b, 0) / errs.length).toFixed(3)), countsChecked: pairs.length, wrongCounts: wrong };
}

/** JSON with arrays of primitives kept on one line, so a refresh that moves one case changes one line. */
export function stableJson(value, indent = "") {
  const next = indent + "  ";
  if (Array.isArray(value)) {
    if (value.every((v) => v === null || typeof v !== "object")) return JSON.stringify(value);
    return value.length ? `[\n${value.map((v) => next + stableJson(v, next)).join(",\n")}\n${indent}]` : "[]";
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    return keys.length ? `{\n${keys.map((k) => `${next}${JSON.stringify(k)}: ${stableJson(value[k], next)}`).join(",\n")}\n${indent}}` : "{}";
  }
  return JSON.stringify(value);
}
