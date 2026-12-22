/**
 * The design discipline checker: the program `dsaf guardrails` writes into a repository as `check-design-discipline.mjs`.
 *
 *   node check-design-discipline.mjs [file or directory]
 *
 * It counts three rules of the file scan (dsaf/hardcoded-color, dsaf/important-override, dsaf/tailwind-arbitrary) with the
 * scanner itself and compares the counts with the DSAF_MAX_* limits. generate-guardrails.mjs bundles this module with
 * the scanner source it reaches (bundle-module.mjs), so the written file needs no DSAF install and there is no second
 * scanner to keep in step. Run in place, it uses the whole scanner and must report the same.
 *
 * Which files are read, which are lowered and which cannot be judged is the scanner's answer too. Not read: the
 * repository's dsaf.config.json and .dsaf/waivers.json (docs/cli-reference.md lists what differs from `dsaf hook check`).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { detectVendoredFiles, fileKindOf } from "../ci-report.mjs";
import { extractImportantStyleSurfacePreservingLines, findSvgBlockRanges, hasSortedSpanAt, maskRangePreservingLines, mergeSortedSpans, scanMarkupContexts, stripCommentsPreservingLines } from "./source-lexer.mjs";
import { collectUiFiles, decodeSourceBytes, projectMdxAsAstro, scanUiContent } from "../dsaf-hook.mjs";
import { escCtl } from "../term-safe.mjs";

// false with `--stack css`: Tailwind arbitrary values are then not counted.
const CHECK_TAILWIND = true;

const HEX = "#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])";
// Not a color: an escaped or entity hash, `url(#id)`, and an id selector (`#beef { ... }`).
const HEX_RE = new RegExp(`(?<![&\\\\#.]|\\burl\\(\\s*["']?)${HEX}(?![^;{}"'\`<>]*\\{)`, "gi");
const SVG_PAINT_HEX_RE = new RegExp(`(?<![-\\w])(?:fill|stroke|stopColor|stop-color|floodColor|flood-color|lightingColor|lighting-color)\\s*[=:]\\s*(?:\\{\\s*)?["']${HEX}["']`, "gi");
// A quoted key (`"#id": { ... }`) is a selector.
const QUOTED_HEX_RE = new RegExp(`["']${HEX}["'](?!:)`, "g");
// `href="#add"`, `href={"#add"}`, `href: "#add"`: a fragment link, not a color.
const LINK_HEX_RE = new RegExp(`(?<![-\\w])(?:xlink:)?(?:href|xlinkHref|action|formaction|src)\\s*[=:]\\s*(?:\\{\\s*)?["']\\s*["']?${HEX}["']`, "gi");
// `bg-[#abc]`, `[&>#abc]:p-0`, `content-['#abc']`: counted as Tailwind arbitrary values or no color at all.
const TW_BRACKET_HEX_RE = new RegExp(`\\[[^\\[\\]\\s"'\`]*${HEX}[^\\[\\]\\s"'\`]*\\]|(?<=-)\\[[^\\[\\]\\s]*${HEX}[^\\[\\]\\s]*\\]`, "g");
const blankMatches = (text, re) => text.replace(re, (m) => m.replace(/[^\n]/g, " "));

/**
 * Hex literals the rules leave alone because they are not in a style: in `<svg>` blocks and SVG paint properties
 * (`svg`), and as whole string literals, such as palette and swatch constants (`swatch`). Information only, unless
 * DSAF_MAX_SVG_COLORS or DSAF_MAX_SWATCH_COLORS sets a limit.
 */
function countLiteralColors(raw, rel) {
  const counts = { svg: 0, swatch: 0 };
  const ext = extname(rel).toLowerCase();
  if (/^\.(?:css|scss|less|pcss|postcss)$/.test(ext) || !raw.includes("#")) return counts;
  const filePath = ext === ".mdx" ? `${rel}.astro` : rel;
  const opts = {
    filePath,
    isMarkupSfc: /\.(?:html?|vue|svelte|astro)$/i.test(filePath),
    braceExprs: !/\.(?:html?|vue)$/i.test(filePath),
    mustacheExprs: ext === ".vue",
    isAstro: /\.astro$/i.test(filePath),
  };
  let text = blankMatches(stripCommentsPreservingLines(ext === ".mdx" ? projectMdxAsAstro(raw) : raw, opts), LINK_HEX_RE);
  if (CHECK_TAILWIND) text = blankMatches(text, TW_BRACKET_HEX_RE);
  if (!text.includes("#")) return counts;
  const ctx = scanMarkupContexts(text, opts);
  const rest = text.split("");
  for (const r of findSvgBlockRanges(text, { ...opts, markupCtx: ctx })) {
    counts.svg += (text.slice(r.start, r.end).match(HEX_RE) || []).length;
    maskRangePreservingLines(rest, r.start, r.end);
  }
  const styles = extractImportantStyleSurfacePreservingLines(text, false, { ...opts, markupCtx: ctx });
  const strings = mergeSortedSpans(ctx.jsStringSpans);
  const attrs = mergeSortedSpans(ctx.openTags.flatMap((t) => t.attrValueSpans || []));
  const prose = mergeSortedSpans(ctx.proseSpans);
  const inside = (spans, at) => hasSortedSpanAt(spans, at) && at > 0 && hasSortedSpanAt(spans, at - 1);
  // `quote` is the position of the literal's opening quote.
  const isElsewhere = (quote) => /\S/.test(styles.slice(quote, quote + 2)) || hasSortedSpanAt(prose, quote) || inside(strings, quote) || inside(attrs, quote);
  for (const m of rest.join("").matchAll(SVG_PAINT_HEX_RE)) {
    if (hasSortedSpanAt(strings, m.index) || hasSortedSpanAt(attrs, m.index) || isElsewhere(m.index + m[0].search(/["']/))) continue;
    counts.svg++;
    maskRangePreservingLines(rest, m.index, m.index + m[0].length);
  }
  for (const m of rest.join("").matchAll(QUOTED_HEX_RE)) if (!isElsewhere(m.index)) counts.swatch++;
  return counts;
}

const RULE_COUNTS = { "dsaf/hardcoded-color": "styleColors", "dsaf/important-override": "important", "dsaf/tailwind-arbitrary": "twArbitrary" };

function parseNumCap(name, fallback = null) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    console.error("Invalid numeric cap for " + name + ": " + escCtl(raw));
    process.exit(2);
  }
  return n;
}

/** One file: its counts and weak waivers, or the reason it was not analysed. */
function checkOne({ rel, full, kindPath }, maxFileBytes) {
  let raw;
  try {
    const { size } = statSync(full);
    if (size > maxFileBytes) return { skipped: `too-large (${size} bytes > ${maxFileBytes}, DSAF_MAX_FILE_BYTES)` };
    raw = decodeSourceBytes(readFileSync(full));
  } catch (err) {
    console.error("ERROR: Failed to read " + escCtl(rel) + ": " + escCtl(err?.message ?? err));
    process.exit(2);
  }
  if (raw === null) return { skipped: "binary-content" };
  const counts = { styleColors: 0, important: 0, twArbitrary: 0 };
  const weak = [];
  try {
    // Every rule at its own tier: no profile, config or repository context lowers what this gate counts. The two token
    // facts only steer rules that are not counted here; giving them saves reading the repository for them.
    const scan = scanUiContent(raw, rel, { tier: "reflex", profile: "strict", hasSemanticTokens: true, hasMotionTokens: true, ...(kindPath ? { fileKindPath: kindPath } : {}) });
    for (const f of scan.active) {
      const key = RULE_COUNTS[f.ruleId];
      if (key && (CHECK_TAILWIND || key !== "twArbitrary")) counts[key]++;
      else if (f.ruleId === "dsaf/waiver-reason-weak" && RULE_COUNTS[f.targetRuleId]) weak.push({ line: f.line, ruleId: f.targetRuleId });
    }
    const literals = countLiteralColors(raw.replace(/\r\n?/g, "\n"), rel);
    return { counts: { ...counts, svgColors: literals.svg, swatchColors: literals.swatch }, weak };
  } catch (err) {
    if (err?.code === "DSAF_TOO_DEEP") return { skipped: String(err.message) };
    throw err;
  }
}

function main() {
  const root = resolve(process.argv[2] || ".");
  if (!existsSync(root)) {
    console.error("Path not found:", escCtl(root));
    process.exit(2);
  }
  const max = {
    styleColors: parseNumCap("DSAF_MAX_HARDCODED_COLORS", 0),
    important: parseNumCap("DSAF_MAX_IMPORTANT", 0),
    twArbitrary: parseNumCap("DSAF_MAX_TW_ARBITRARY", 0),
    svgColors: parseNumCap("DSAF_MAX_SVG_COLORS", null),
    swatchColors: parseNumCap("DSAF_MAX_SWATCH_COLORS", null),
  };
  const unread = [];
  const targets = collectUiFiles(root, { skipped: [], failed: unread });
  // A directory that cannot be read leaves an unknown number of files unchecked.
  const noDir = unread.find((x) => x.reason.startsWith("unreadable-directory"));
  if (noDir) {
    console.error("ERROR: Failed to read directory " + escCtl(noDir.path) + ": " + escCtl(noDir.reason));
    process.exit(2);
  }
  const maxFileBytes = parseNumCap("DSAF_MAX_FILE_BYTES", 1_000_000) || Infinity;

  const total = { styleColors: 0, important: 0, twArbitrary: 0, svgColors: 0, swatchColors: 0 };
  const findings = [];
  const weakWaivers = [];
  // Files in scope that were not analysed. They fail the gate, as in `dsaf hook check`, unless DSAF_FAIL_ON_SKIPPED=0.
  const skippedFiles = unread.map((x) => ({ file: x.path, reason: x.reason }));
  // The scanner lowers these findings to Finish, which gates nothing: story and example files, files with a vendored marker.
  const lowered = [];
  const vendored = detectVendoredFiles(targets);
  for (const target of targets) {
    const { rel } = target;
    const res = checkOne(target, maxFileBytes);
    if (res.skipped) {
      skippedFiles.push({ file: rel, reason: res.skipped });
      continue;
    }
    const c = res.counts;
    const why = vendored.has(rel) ? "vendored or generated" : fileKindOf(target.kindPath || rel);
    if (why) {
      const n = c.styleColors + c.important + c.twArbitrary;
      if (n > 0) lowered.push({ file: rel, why, n });
      continue;
    }
    for (const k of Object.keys(total)) total[k] += c[k];
    for (const w of res.weak) weakWaivers.push({ file: rel, ...w });
    if (c.styleColors || c.important || c.twArbitrary || (max.svgColors !== null && c.svgColors) || (max.swatchColors !== null && c.swatchColors)) {
      findings.push({ file: rel, ...c });
    }
  }

  console.log(
    `DSAF_DISCIPLINE_SCAN: styleColors=${total.styleColors} (max ${max.styleColors}), important=${total.important} (max ${max.important}), twArbitrary=${total.twArbitrary} (max ${max.twArbitrary}) | info: svgColors=${total.svgColors}, swatchColors=${total.swatchColors}`
  );
  for (const f of findings.slice(0, 20)) {
    console.log(`  - ${escCtl(f.file)}: styleColors=${f.styleColors} important=${f.important} twArbitrary=${f.twArbitrary} (svg=${f.svgColors}, swatch=${f.swatchColors})`);
  }
  for (const w of weakWaivers.slice(0, 20)) {
    console.log(
      `  ! ${escCtl(w.file)}:${w.line}: dsaf-ignore ${escCtl(w.ruleId)} not honoured, the finding stays active: the reason must be a concrete justification (at least 12 characters, not boilerplate)`
    );
  }
  if (lowered.length > 0) {
    console.log("DSAF_DISCIPLINE_NOT_COUNTED: " + lowered.reduce((n, f) => n + f.n, 0) + " finding(s) in " + lowered.length + " file(s) that DSAF does not gate");
    for (const f of lowered.slice(0, 20)) console.log(`  = ${escCtl(f.file)}: ${f.n} (${f.why} file)`);
  }
  if (skippedFiles.length > 0) {
    console.log("DSAF_DISCIPLINE_SKIPPED: " + skippedFiles.length + " file(s) not analysed");
    for (const sk of skippedFiles) console.log("  ~ " + escCtl(sk.file) + ": " + escCtl(sk.reason));
  }
  const failOnSkipped = String(process.env.DSAF_FAIL_ON_SKIPPED ?? "").trim() !== "0";
  const failed = (failOnSkipped && skippedFiles.length > 0) || Object.keys(total).some((k) => max[k] !== null && total[k] > max[k]);

  // Set the exit code and let the process end by itself: process.exit() right after a long listing loses what a pipe
  // has not taken yet (on macOS the listing was cut at 8192 bytes), so a CI log would show part of the files only.
  if (failed) {
    console.error("DSAF_DISCIPLINE_GATE_FAILED");
    process.exitCode = 1;
  } else {
    console.log("DSAF_DISCIPLINE_GATE_PASSED");
  }
}

main();
