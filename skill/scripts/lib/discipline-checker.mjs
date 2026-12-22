/**
 * The design discipline checker: the program `dsaf guardrails` writes into a repository as `check-design-discipline.mjs`.
 *
 *   node check-design-discipline.mjs [file or directory]
 *
 * It counts three rules of the file scan (dsaf/hardcoded-color, dsaf/important-override, dsaf/tailwind-arbitrary) with the
 * scanner itself and compares the counts with the DSAF_MAX_* limits. generate-guardrails.mjs bundles this module with
 * the scanner source it reaches (bundle-module.mjs), so the written file needs no DSAF install and there is no second
 * scanner to keep in step. Run in place, it uses the whole scanner and must report the same.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { extractImportantStyleSurfacePreservingLines, findSvgBlockRanges, hasSortedSpanAt, maskRangePreservingLines, mergeSortedSpans, scanMarkupContexts, stripCommentsPreservingLines } from "../ci-report.mjs";
import { decodeSourceBytes, projectMdxAsAstro, scanUiContent } from "../dsaf-hook.mjs";
import { escCtl } from "../term-safe.mjs";

// false with `--stack css`: Tailwind arbitrary values are then not counted.
const CHECK_TAILWIND = true;

const SKIP = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "storybook-static",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".vite",
  "coverage",
  "draft",
  "audit-output",
  "dsaf-audit-output",
  "playwright-report",
  "test-results",
  "_site",
  "src-tauri",
  ".vercel-static",
  ".storybook-public",
  "__pycache__",
  ".venv",
]);
const EXTS = new Set([".css", ".scss", ".less", ".pcss", ".postcss", ".tsx", ".jsx", ".ts", ".js", ".mjs", ".cjs", ".mdx", ".vue", ".svelte", ".html", ".htm", ".astro"]);
const EXCLUDED_REL_RE =
  /(\.test\.|\.spec\.|__tests__\/|(^|\/)(?:\.git|node_modules|dist|build|\.next|\.nuxt|\.svelte-kit|\.turbo|\.vite|coverage|draft|demos?|demo\d+|examples?|samples?|docs\/status|audit-output|dsaf-audit-output|playwright-report|test-results|_site|src-tauri|\.vercel-static|\.storybook-public|__pycache__|\.venv|tests?|fixtures|__fixtures__|_audit|_vendor|storybook-static)\/|\.min\.(?:css|js)$|\.bundle\.(?:css|js|mjs)$|(^|\/)(?:public\/assets|static\/chunks|vendor|ios\/App\/App\/public|android\/app\/src\/main\/assets\/public)\/)/i;

const hasSkippedDirSegment = (p) =>
  String(p || "")
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((seg) => SKIP.has(seg) || (seg !== "." && seg !== ".." && seg.startsWith(".")));

function safeReal(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function findNearestRepoRoot(startDir) {
  let cur = resolve(startDir);
  while (true) {
    if (existsSync(join(cur, ".git")) || existsSync(join(cur, "package.json"))) return safeReal(cur);
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function isRelWithin(relPath) {
  return relPath === "" || (relPath !== ".." && !relPath.startsWith("../") && !isAbsolute(relPath));
}

function walk(dir, root, out = [], seenDirs = new Set(), realRootDir = safeReal(root), seenFiles = new Set()) {
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  const normKey = (p) => (ciFs ? p.toLowerCase() : p);
  const queue = [dir];
  const symQueue = [];
  const symFiles = [];
  while (queue.length > 0 || symQueue.length > 0) {
    const curDir = queue.length > 0 ? queue.shift() : symQueue.shift();
    const realDir = safeReal(curDir);
    const dirKey = normKey(realDir);
    if (seenDirs.has(dirKey)) continue;
    seenDirs.add(dirKey);
    let entries;
    try {
      entries = readdirSync(curDir, { withFileTypes: true }).sort(
        (a, b) => Number(a.isSymbolicLink()) - Number(b.isSymbolicLink()) || a.name.localeCompare(b.name, "en")
      );
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) continue;
      const relDir = relative(root, curDir).replace(/\\/g, "/") || ".";
      console.error("ERROR: Failed to read directory " + escCtl(relDir) + ": " + escCtl(err && err.message ? err.message : String(err)));
      process.exit(2);
    }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      const full = join(curDir, e.name);
      const isSym = e.isSymbolicLink();
      let st;
      let realT;
      if (isSym) {
        try {
          st = statSync(full);
          realT = realpathSync(full);
        } catch {
          continue;
        }
      } else {
        st = e.isDirectory() ? { isDirectory: () => true, isFile: () => false } : e.isFile() ? { isDirectory: () => false, isFile: () => true } : null;
        if (!st) {
          try {
            st = statSync(full);
          } catch {
            continue;
          }
        }
        realT = safeReal(full);
      }
      const isDir = st.isDirectory();
      if (isDir && e.name.startsWith(".")) continue;
      const entryRel = relative(root, full).replace(/\\/g, "/");
      if (isDir) {
        if (entryRel && (hasSkippedDirSegment(entryRel) || EXCLUDED_REL_RE.test(entryRel + "/"))) continue;
      } else if (entryRel && EXCLUDED_REL_RE.test(entryRel)) {
        continue;
      }
      if (SKIP.has(basename(realT)) || (isDir && basename(realT).startsWith("."))) continue;
      const realRel = relative(realRootDir, realT).replace(/\\/g, "/");
      if (!isRelWithin(realRel)) continue;
      if (isDir) {
        if (realRel && (hasSkippedDirSegment(realRel) || EXCLUDED_REL_RE.test(realRel + "/"))) continue;
      } else {
        const dirPart = dirname(realRel);
        if (EXCLUDED_REL_RE.test(realRel) || (dirPart !== "." && hasSkippedDirSegment(dirPart))) continue;
      }
      if (isDir) {
        if (seenDirs.has(normKey(realT))) continue;
        if (isSym) symQueue.push(full);
        else queue.push(full);
      } else if (st.isFile() && EXTS.has(extname(e.name).toLowerCase())) {
        const rel = entryRel;
        if (!EXCLUDED_REL_RE.test(rel)) {
          const fileKey = normKey(realT);
          if (isSym) {
            symFiles.push({ rel, full, fileKey });
          } else if (!seenFiles.has(fileKey)) {
            seenFiles.add(fileKey);
            out.push({ rel, full });
          }
        }
      }
    }
  }
  for (const sf of symFiles.sort((a, b) => a.rel.localeCompare(b.rel, "en"))) {
    if (seenFiles.has(sf.fileKey)) continue;
    seenFiles.add(sf.fileKey);
    out.push({ rel: sf.rel, full: sf.full });
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel, "en"));
}

/** The scanned files, relative to `root`. A target that is itself in an excluded place of its repository gives none. */
function collectTargets(root) {
  const realRoot = safeReal(root);
  const realCwd = safeReal(process.cwd());
  const rawArgRel = relative(realCwd, realRoot).replace(/\\/g, "/");
  const insideCwd = isRelWithin(rawArgRel);
  const rootSt = statSync(root);
  if (rootSt.isFile()) {
    const bName = basename(root);
    let skipFile = !EXTS.has(extname(bName).toLowerCase());
    if (!skipFile) {
      if (insideCwd && rawArgRel) {
        const dPart = dirname(rawArgRel);
        skipFile = EXCLUDED_REL_RE.test(rawArgRel) || (dPart !== "." && hasSkippedDirSegment(dPart));
      } else {
        const repoR = findNearestRepoRoot(dirname(realRoot));
        const relR = repoR ? relative(repoR, realRoot).replace(/\\/g, "/") : "";
        if (repoR && relR && isRelWithin(relR)) {
          const dPart = dirname(relR);
          skipFile = EXCLUDED_REL_RE.test(relR) || (dPart !== "." && hasSkippedDirSegment(dPart));
        } else {
          const parentB = basename(dirname(realRoot));
          skipFile = EXCLUDED_REL_RE.test(bName) || SKIP.has(parentB) || EXCLUDED_REL_RE.test(parentB + "/");
        }
      }
    }
    return skipFile ? [] : [{ rel: bName, full: root }];
  }
  if (rootSt.isDirectory()) {
    let skipDir;
    if (insideCwd) {
      skipDir = Boolean(rawArgRel) && (hasSkippedDirSegment(rawArgRel) || EXCLUDED_REL_RE.test(rawArgRel + "/"));
    } else {
      const repoR = findNearestRepoRoot(realRoot);
      const relR = repoR ? relative(repoR, realRoot).replace(/\\/g, "/") : "";
      if (repoR && relR && isRelWithin(relR)) {
        skipDir = hasSkippedDirSegment(relR) || EXCLUDED_REL_RE.test(relR + "/");
      } else {
        const bReal = basename(realRoot);
        skipDir = SKIP.has(bReal) || (!repoR && EXCLUDED_REL_RE.test(bReal + "/"));
      }
    }
    return skipDir ? [] : walk(root, root);
  }
  return [];
}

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
function checkOne(rel, full, maxFileBytes) {
  let size;
  try {
    const st = statSync(full);
    if (!st.isFile()) return { skipped: "not a regular file" };
    size = st.size;
  } catch (err) {
    return { skipped: `unreadable (${err?.code || "error"})` };
  }
  if (size > maxFileBytes) return { skipped: `too-large (${size} bytes > ${maxFileBytes}, DSAF_MAX_FILE_BYTES)` };
  let raw;
  try {
    raw = decodeSourceBytes(readFileSync(full));
  } catch (err) {
    console.error("ERROR: Failed to read " + escCtl(rel) + ": " + escCtl(err?.message ?? err));
    process.exit(2);
  }
  if (raw === null) return { skipped: "binary-content" };
  raw = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (raw.length > 100_000 && raw.split("\n").length < 5) return { skipped: "minified (over 100000 characters on fewer than 5 lines)" };
  // The file scan reads .js; .mjs and .cjs are the same language under another name.
  const path = /\.[mc]js$/i.test(rel) ? `${rel}.js` : rel;
  const counts = { styleColors: 0, important: 0, twArbitrary: 0 };
  const weak = [];
  try {
    // Every rule at its own tier: no profile, config or repository context lowers what this gate counts. The two token
    // facts only steer rules that are not counted here; giving them saves reading the repository for them.
    const scan = scanUiContent(raw, path, { tier: "reflex", profile: "strict", hasSemanticTokens: true, hasMotionTokens: true });
    for (const f of scan.active) {
      const key = RULE_COUNTS[f.ruleId];
      if (key && (CHECK_TAILWIND || key !== "twArbitrary")) counts[key]++;
      else if (f.ruleId === "dsaf/waiver-reason-weak" && RULE_COUNTS[f.targetRuleId]) weak.push({ line: f.line, ruleId: f.targetRuleId });
    }
    const literals = countLiteralColors(raw, path);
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
  const targets = collectTargets(root);
  const maxFileBytes = parseNumCap("DSAF_MAX_FILE_BYTES", 1_000_000) || Infinity;

  const total = { styleColors: 0, important: 0, twArbitrary: 0, svgColors: 0, swatchColors: 0 };
  const findings = [];
  const weakWaivers = [];
  // Files in scope that were not analysed: always listed, and a gate failure with DSAF_FAIL_ON_SKIPPED=1.
  const skippedFiles = [];
  for (const { rel, full } of targets) {
    const res = checkOne(rel, full, maxFileBytes);
    if (res.skipped) {
      skippedFiles.push({ file: rel, reason: res.skipped });
      continue;
    }
    for (const k of Object.keys(total)) total[k] += res.counts[k];
    for (const w of res.weak) weakWaivers.push({ file: rel, ...w });
    const c = res.counts;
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
  if (skippedFiles.length > 0) {
    console.log("DSAF_DISCIPLINE_SKIPPED: " + skippedFiles.length + " file(s) not analysed");
    for (const sk of skippedFiles) console.log("  ~ " + escCtl(sk.file) + ": " + escCtl(sk.reason));
  }
  const failOnSkipped = String(process.env.DSAF_FAIL_ON_SKIPPED ?? "").trim() === "1";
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
