// Used by run.mjs: fetch the pinned repositories, run the static checker on a neutral-named copy of the scanned paths,
// match every Floor finding to its hand-made label and score precision.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isOffline } from "../accuracy/lib.mjs";

export { stableJson } from "../design-system/lib.mjs";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = join(HERE, "..", "..");
const CACHE = join(HERE, ".cache");
const VERDICTS = ["tp", "fp", "unsure"];

const readJson = (name) => JSON.parse(readFileSync(join(HERE, name), "utf8"));
const slug = (repo) => repo.replace("/", "__");
/** Trimmed source line with runs of white space collapsed: what a label's `match` is compared with. */
export const normalize = (text) => String(text ?? "").trim().replace(/\s+/g, " ");

export function loadCorpus() {
  const corpus = readJson("corpus.json").repositories;
  for (const c of corpus) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(c.repo)) throw new Error(`corpus.json: bad repo ${c.repo}`);
    if (!/^[0-9a-f]{40}$/.test(c.commit)) throw new Error(`corpus.json: ${c.repo} needs a full 40-character commit SHA`);
    if (!Array.isArray(c.paths) || !c.paths.length || c.paths.some((p) => !/^[\w.-]+(\/[\w.-]+)*$/.test(p) || p.split("/").includes("..")))
      throw new Error(`corpus.json: ${c.repo} needs relative paths inside the repository`);
  }
  return corpus;
}

export function loadLabels() {
  const labels = readJson("labels.json").labels;
  const seen = new Set();
  for (const l of labels) {
    const id = labelId(l);
    if (!l.repo || !l.file || !l.ruleId || !l.match || !l.reason || !VERDICTS.includes(l.verdict)) throw new Error(`labels.json: incomplete or invalid label ${id}`);
    if (l.match !== normalize(l.match)) throw new Error(`labels.json: match is not trimmed, single-spaced text: ${id}`);
    if (l.occurrences !== undefined && !(Number.isInteger(l.occurrences) && l.occurrences > 1)) throw new Error(`labels.json: occurrences must be an integer above 1: ${id}`);
    if (seen.has(id)) throw new Error(`labels.json: duplicate label ${id}`);
    seen.add(id);
  }
  return labels;
}

/** Identity of a label, and of the finding it judges, in the scorecard and the ratchet. No line number in it. */
export const labelId = (l) => `${l.repo} ${l.file} ${l.ruleId} | ${l.match}`;

const head = (dir) => {
  try {
    return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};

/**
 * Directory holding the scanned paths of one corpus repository at its pinned commit.
 * Default: shallow, blob-less, sparse fetch into .cache/<owner>__<name>/ (only the scanned paths are checked out).
 * @param {{offline?: boolean, corpusDir?: string|null}} opts offline: never fetch (DSAF_OFFLINE=1 does the same). corpusDir: read <corpusDir>/<owner>__<name>/ instead of the cache.
 * @returns {{dir: string, verified: boolean}} verified is false for a --corpus-dir copy that is not a git checkout.
 */
export function fetchRepo(c, { offline = false, corpusDir = null } = {}) {
  const dir = join(corpusDir || CACHE, slug(c.repo));
  const present = c.paths.every((p) => existsSync(join(dir, p)));
  if (corpusDir) {
    if (!present) throw new Error(`${dir} does not hold ${c.paths.join(", ")}`);
    if (!existsSync(join(dir, ".git"))) return { dir, verified: false };
    if (head(dir) !== c.commit) throw new Error(`${dir} is not at the pinned commit ${c.commit}`);
    return { dir, verified: true };
  }
  if (present && existsSync(join(dir, ".git")) && head(dir) === c.commit) return { dir, verified: true };
  if (offline || isOffline()) throw new Error(`Offline: ${c.repo}@${c.commit.slice(0, 7)} is not in benchmarks/field/.cache/. Run once without --offline and DSAF_OFFLINE to fetch it from GitHub.`);
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { stdio: ["ignore", "ignore", "inherit"] });
  rmSync(dir, { recursive: true, force: true });
  console.error(`Fetching ${c.repo}@${c.commit.slice(0, 7)} from GitHub into benchmarks/field/.cache/ ...`);
  mkdirSync(dir, { recursive: true });
  git("init", "-q");
  git("fetch", "-q", "--depth", "1", "--filter=blob:none", `https://github.com/${c.repo}.git`, c.commit);
  git("sparse-checkout", "set", "--no-cone", ...c.paths.map((p) => `/${p}`));
  git("checkout", "-q", "FETCH_HEAD");
  if (head(dir) !== c.commit) throw new Error(`${c.repo}: fetched commit is not ${c.commit}`);
  return { dir, verified: true };
}

/**
 * Run `dsaf hook check . --tier all --json` on a copy of the scanned paths and keep the Floor findings.
 * @returns {{files: {analysed: number, excluded: number, skipped: number, failed: number}, findings: {repo: string, file: string, line: number, ruleId: string, excerpt: string}[]}}
 */
export function scan(c, dir) {
  // The copy gets a neutral directory name: the checker skips paths that look like tests/fixtures/examples, and
  // several corpus repositories have "example" in their name. Paths inside the repository keep their names, so
  // the repository's own test files are excluded as they would be for its maintainers.
  const tmp = mkdtempSync(join(tmpdir(), "dsaf-field-"));
  try {
    const work = join(tmp, "app");
    for (const p of c.paths) cpSync(join(dir, p), join(work, p), { recursive: true });
    const r = spawnSync(process.execPath, [join(REPO, "bin", "dsaf.mjs"), "hook", "check", ".", "--tier", "all", "--json"], {
      cwd: work,
      encoding: "utf8",
      env: { ...process.env, DSAF_PROFILE: "" },
      maxBuffer: 1 << 28,
    });
    if (r.status !== 0 && r.status !== 1) throw new Error(`dsaf hook check on ${c.repo} exited ${r.status ?? "null"}: ${(r.stderr || r.error?.message || "").slice(0, 2000)}`);
    const report = JSON.parse(r.stdout);
    const lines = new Map();
    const lineOf = (file, n) => {
      if (!lines.has(file)) lines.set(file, existsSync(join(work, file)) ? readFileSync(join(work, file), "utf8").split(/\r?\n/) : []);
      return normalize(lines.get(file)[n - 1]);
    };
    const findings = (report.findings || [])
      .filter((f) => f.tier === "floor")
      .map((f) => {
        const file = String(f.file).replace(/\\/g, "/");
        const line = Number(f.line) || 0;
        return { repo: c.repo, file, line, ruleId: f.ruleId, excerpt: lineOf(file, line) };
      });
    const n = (x) => (Array.isArray(x) ? x.length : 0);
    const files = report.files || {};
    return { files: { analysed: Number(files.analysed) || 0, excluded: n(files.excluded), skipped: n(files.skipped), failed: n(files.failed) }, findings };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Attach a verdict to every finding. A label judges a finding when repo, file and rule are equal and the label's
 * `match` occurs in the normalized text of the reported line; the longest such `match` wins. The line number plays
 * no part, so a label survives lines moving but not the checker reporting a different line or rule.
 * A label judges one finding, or `occurrences` findings when identical lines of one file are each flagged; a
 * further finding with the same text stays unlabelled, so a new finding never inherits a verdict silently.
 * @returns {{judged: object[], stale: object[]}} stale: labels that judge no finding of this run.
 */
export function judge(findings, labels) {
  const used = new Map();
  const key = (f) => `${f.repo} ${f.file}`;
  const judged = [...findings]
    .sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : a.line - b.line))
    .map((f) => {
      const label = labels
        .filter((l) => l.repo === f.repo && l.file === f.file && l.ruleId === f.ruleId && f.excerpt.includes(l.match))
        .sort((a, b) => b.match.length - a.match.length)[0];
      const n = used.get(label) || 0;
      if (!label || n >= (label.occurrences || 1)) return { ...f, verdict: "unlabelled" };
      used.set(label, n + 1);
      return { ...f, verdict: label.verdict, match: label.match, reason: label.reason };
    });
  return { judged, stale: labels.filter((l) => !used.has(l)) };
}

const tally = (list) => {
  const t = { findings: list.length, tp: 0, fp: 0, unsure: 0, unlabelled: 0 };
  for (const f of list) t[f.verdict]++;
  // Precision over judged findings only: unsure and unlabelled are in neither the numerator nor the denominator.
  return { ...t, precision: t.tp + t.fp ? Number((t.tp / (t.tp + t.fp)).toFixed(3)) : null };
};

/** Totals and per-rule counts, rules sorted by id. */
export function score(judged) {
  const rules = {};
  for (const id of [...new Set(judged.map((f) => f.ruleId))].sort()) rules[id] = tally(judged.filter((f) => f.ruleId === id));
  return { totals: tally(judged), rules };
}
