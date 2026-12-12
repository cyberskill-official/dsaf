// Normalizers from each competitor's JSON report to the benchmark's finding shape:
//   { file: corpus-relative path, line: number, rule: string, severity: "error" | "warning" | "note" }
// Ported from the 2026-12-12 measurement harness. Each function takes the parsed report and the absolute path of the
// corpus copy the tool ran on (used only to turn character offsets into line numbers).
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Corpus-relative path: everything after the last `/corpus/`, or the path itself without a leading `./`. */
export const rel = (p) => {
  const s = String(p || "").replace(/\\/g, "/");
  const i = s.lastIndexOf("/corpus/");
  return i >= 0 ? s.slice(i + 8) : s.replace(/^\.\//, "").replace(/^corpus\//, "");
};

const f = (file, line, rule, severity) => ({ file: rel(file), line: Number(line) || 0, rule: String(rule), severity });
// Free-text severities used by the design-system tools.
const sev = (s) => (/crit|error|serious|high|fail/i.test(s) ? "error" : /warn|moderate|medium/i.test(s) ? "warning" : "note");

function lineFromOffset(corpusDir, file, span) {
  if (!span) return 0;
  try {
    const src = readFileSync(join(corpusDir, rel(file)), "utf8");
    const off = Array.isArray(span) ? span[0] : (span.start ?? 0);
    return src.slice(0, off).split("\n").length;
  } catch {
    return 0;
  }
}

export const normalizers = {
  stylelint: (results) =>
    results.flatMap((r) => [
      ...r.warnings.map((w) => f(r.source, w.line, w.rule, w.severity === "error" ? "error" : "warning")),
      ...(r.parseErrors || []).map((e) => f(r.source, e.line, "parse-error", "note")),
    ]),
  eslint: (results) =>
    results.flatMap((r) => r.messages.map((m) => f(r.filePath, m.line, m.ruleId || (m.fatal ? "parse-error" : "unknown"), m.fatal ? "note" : m.severity === 2 ? "error" : "warning"))),
  biome: (report, corpusDir) =>
    (report.diagnostics || []).map((d) => {
      const p = d.location?.path;
      const file = typeof p === "string" ? p : p?.file || "";
      const line = d.location?.start?.line ?? d.location?.span?.start?.line ?? lineFromOffset(corpusDir, file, d.location?.span);
      return f(file, line, d.category, d.severity === "error" ? "error" : d.severity === "warning" ? "warning" : "note");
    }),
  oxlint: (report) => (report.diagnostics || []).map((d) => f(d.filename, d.labels?.[0]?.span?.line, d.code, d.severity === "error" ? "error" : "warning")),
  htmlvalidate: (results) => results.flatMap((r) => r.messages.map((m) => f(r.filePath, m.line, m.ruleId, m.severity === 2 ? "error" : "warning"))),
  // Direct design-system competitors (report shapes as of the pinned versions).
  dsdrift: (report) => (report.findings || []).map((x) => f(x.file, x.line, x.ruleId, "warning")),
  buoy: (report) =>
    (report.drifts || []).flatMap((d) => {
      const [file, line] = String(d.source?.location || "").split(/:(?=\d+$)/);
      const vals = d.details?.values?.length ? d.details.values : [{ line, property: "" }];
      return vals.map((v) => f(file, v.line || line, `${d.type}:${v.property || ""}`, sev(d.severity)));
    }),
  axara: (report) => [
    ...(report.drift?.issues || []).map((i) => f(i.file, i.line, `drift-${i.category}:${i.match}`, sev(i.severity))),
    ...(report.rgaa?.findings || []).filter((x) => x.status === "failed").map((x) => f(x.file, 0, `rgaa-a11y:${x.axeRuleId}`, sev(x.impact))),
  ],
  designwarden: (report) =>
    (report.findings || report.violations || []).map((x) => f(x.file || x.path || x.location?.file, x.line || x.location?.line, x.check || x.rule || x.ruleId, sev(x.severity || "warning"))),
};

/** Parse a tool's report from text that may carry a banner before the JSON. */
export function parseReport(text) {
  const t = String(text || "");
  const i = t.search(/[[{]/);
  if (i < 0) return null;
  try {
    return JSON.parse(t.slice(i));
  } catch {
    return null;
  }
}
