/**
 * DSAF DESIGN.md self-test suite (`dsaf design-md --self-test`, `node audit-design-md.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in audit-design-md.mjs, so normal DESIGN.md runs never parse this file.
 * Module internals arrive through one explicit object built in audit-design-md.mjs; `DESIGN_MD_MODULE_URL` is
 * audit-design-md.mjs's own `import.meta.url`, so every re-spawn below still runs audit-design-md.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { contrastRatio, parseCssColorToRgba, validateDtcgTokens } from "./audit-tokens.mjs";
import { trySymlink } from "./lib/fs-safe.mjs";
import { budgetMs } from "./timing-budget-selftest.mjs";

export function runSelfTest({
  DESIGN_MD_MODULE_URL,
  auditDesignMd,
  checkSectionOrder,
  classifyTokenNode,
  DESIGN_MD_VERSION,
  diffDesignMd,
  dtcgColorObjectToCssString,
  exportDesignMd,
  exportDesignMdDetailed,
  fixSectionOrder,
  fixSectionOrderDetailed,
  generateContrastVerifiedDesignMd,
  isDtcgLeaf,
  parseDesignMd,
  readDesignMdBounded,
  renderDesignMdMarkdown,
}) {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-design-md-test-"));
  try {
    // 1. Schema A parsing + nested {colors.*}, {typography.*}, {rounded.*}, {spacing.*} alias resolution
    const schemaAPath = join(scratch, "SCHEMA_A_DESIGN.md");
    writeFileSync(
      schemaAPath,
      `---
version: "1.0.0"
name: "Acme UI"
description: "Editorial workspace system"
colors:
  palette:
    blue-600: "#1d4ed8"
    blue-700: "#1e40af"
  canvas: "#ffffff"
  surface: "#f8fafc"
  ink: "#0f172a"
  ink-muted: "#475569"
  ink-subtle: "#52525b"
  primary: "{colors.palette.blue-600}"
  primary-hover: "{colors.palette.blue-700}"
  primary-focus: "#1e3a8a"
  primary-pressed: "#172554"
  primary-disabled: "#e2e8f0"
  on-primary: "#ffffff"
  focus-ring: "{colors.primary}"
  error: "#b91c1c"
  success: "#0f766e"
  dark:
    palette:
      blue-400: "#60a5fa"
    canvas: "#0b1120"
    surface: "#111827"
    ink: "#f8fafc"
    ink-muted: "#cbd5e1"
    ink-subtle: "#a1a1aa"
    primary: "{colors.dark.palette.blue-400}"
    primary-hover: "#93c5fd"
    primary-focus: "#3b82f6"
    primary-pressed: "#bfdbfe"
    primary-disabled: "#1e293b"
    on-primary: "#0b1120"
    focus-ring: "#93c5fd"
    error: "#f87171"
    success: "#2dd4bf"
typography:
  font-sans: "Inter, system-ui, sans-serif"
  scale-body: "1rem"
rounded:
  md: "8px"
spacing:
  sm: "8px"
  md: "16px"
components:
  button-primary:
    background: "{colors.primary}"
    color: "{colors.on-primary}"
    border-radius: "{rounded.md}"
    padding: "{spacing.sm} {spacing.md}"
    font-family: "{typography.font-sans}"
---
# Acme UI

## Note on Font Substitutes
Fallback metric matching.
## Photography Geometry
16:9 hero frames.
## Whitespace Philosophy
8px grid.
## Collapsing Strategy
Stack below 768px.
## Signature Components
button-primary, text-input, card.
## Known Gaps
None yet.
## Iteration Guide
Verify prefers-reduced-motion, dir="rtl" RTL logical properties, and :focus-visible focus ring.
`
    );
    const parsedA = parseDesignMd(readFileSync(schemaAPath, "utf8"));
    assert.equal(parsedA.format, "schema-a");
    assert.equal(parsedA.colors.primary, "#1d4ed8");
    assert.equal(parsedA.components["button-primary"].background, "#1d4ed8");
    assert.equal(parsedA.components["button-primary"]["border-radius"], "8px");
    assert.equal(parsedA.components["button-primary"].padding, "8px 16px");
    assert.equal(parsedA.components["button-primary"]["font-family"], "Inter, system-ui, sans-serif");
    assert.equal(parsedA.unresolvedAliases.length, 0);

    const auditA = auditDesignMd(schemaAPath);
    assert.equal(auditA.passed, true, `Passing Schema A must pass: ${JSON.stringify(auditA.findings)}`);
    assert.equal(auditA.contrast.wcagFailures, 0);
    assert.equal(auditA.completeness.missingCount, 0);
    assert.ok(auditA.contrast.pairsEvaluated >= 14, "Must evaluate both light & dark semantic pairs");

    // 2. Contrast fail detection (Floor tier) + Completeness gap detection (Finish tier)
    const failPath = join(scratch, "FAIL_DESIGN.md");
    writeFileSync(
      failPath,
      `---
version: "1.0.0"
name: "Low Contrast System"
colors:
  canvas: "#ffffff"
  ink: "#cbd5e1"
  primary: "#38bdf8"
  on-primary: "#ffffff"
  error: "#fca5a5"
---
# Low Contrast System

Minimal body without required sections.
`
    );
    const auditFail = auditDesignMd(failPath);
    assert.equal(auditFail.passed, false);
    assert.ok(auditFail.contrast.wcagFailures >= 3, `Expected >= 3 WCAG failures, got ${auditFail.contrast.wcagFailures}`);
    const contrastFindings = auditFail.findings.filter((f) => f.ruleId === "dsaf/design-md-contrast-fail");
    assert.ok(contrastFindings.length >= 3);
    assert.ok(contrastFindings.every((f) => f.tier === "floor" && f.severity === "error"));
    const incompleteFindings = auditFail.findings.filter((f) => f.ruleId === "dsaf/design-md-incomplete");
    assert.ok(incompleteFindings.length >= 10, `Expected missing completeness gaps, got ${incompleteFindings.length}`);
    assert.ok(incompleteFindings.every((f) => f.tier === "finish"));

    // dsaf/token-cvd-indistinct: a red/green status pair, past the first lines of a CRLF file, is reported on the line of
    // its first colour, in plain words: both colours, the deficiency that gives the minimum, measured vs required, the fix.
    const cvdPath = join(scratch, "CVD_DESIGN.md");
    const cvdSrc = ["---", 'name: "Status palette"', "colors:", '  primary: "#1d4ed8"', '  surface: "#ffffff"', '  on-surface: "#111827"', '  neutral-100: "#f3f4f6"', '  neutral-200: "#e5e7eb"', '  primary-hover: "#1e40af"', '  danger: "#b3362b"', '  success: "#2e7d4f"', "---", "# Status palette", ""];
    writeFileSync(cvdPath, cvdSrc.join("\r\n"));
    const cvdFindings = auditDesignMd(cvdPath).findings.filter((f) => f.ruleId === "dsaf/token-cvd-indistinct");
    assert.equal(cvdFindings.length, 1, `only the danger/success pair is compared (neutrals and the hover shade are not): ${JSON.stringify(cvdFindings)}`);
    assert.equal(cvdFindings[0].line, cvdSrc.findIndex((l) => l.includes("danger")) + 1, "the CVD finding sits on the line of its first colour");
    assert.equal(
      cvdFindings[0].message,
      "Colour-blind users may not tell 'danger' (#b3362b) and 'success' (#2e7d4f) apart: in a Machado 2009 simulation of deuteranopia (red-green colour blindness, no green cones), their colour difference is ΔE=5.24, below the 8 that status colours need (ΔE=24.13 with typical colour vision). Change the lightness or hue of one of them, or make sure these two states never rely on colour alone (an icon or a text label)."
    );

    const mdReport = renderDesignMdMarkdown(auditFail);
    assert.match(mdReport, /DSAF DESIGN\.md Audit Report/);
    assert.match(mdReport, /dsaf\/design-md-contrast-fail/);
    assert.match(mdReport, /Semantic Contrast Audit \(WCAG 2\.2\)/);
    assert.equal(auditFail.contrast.apcaWarnings, 0, "apcaWarnings is deprecated and always 0");

    // 3. Schema B parsing (numbered Markdown sections + Agent Prompt Guide hex colors)
    const schemaBPath = join(scratch, "SCHEMA_B_DESIGN.md");
    writeFileSync(
      schemaBPath,
      `# Meridian Editorial UI

## 1. Visual Theme & Atmosphere
Crisp newspaper typography with high-contrast ink.

## 2. Color Palette & Roles
- **Canvas**: #FFFFFF
- **Ink**: #111827
- **Ink Muted**: #4B5563
- **Primary**: #1D4ED8
- **On Primary**: #FFFFFF
- **Error**: #B91C1C
- **Success**: #0F766E

## 3. Typography & Font Substitutes
Note on Font Substitutes: fallback to system-ui.

## 4. Agent Prompt Guide
- Primary button uses #1d4ed8 with #ffffff text (on-primary)
- Body ink #111827 on #ffffff canvas
- spacing-md: 16px
- rounded-md: 8px
`
    );
    const parsedB = parseDesignMd(readFileSync(schemaBPath, "utf8"));
    assert.equal(parsedB.format, "schema-b");
    assert.equal(parsedB.hasFrontmatter, false);
    assert.equal(parsedB.hasNumberedSections, true);
    assert.ok(parsedB.numberedSections.length >= 4);
    assert.ok(parsedB.agentPromptGuideColors.length >= 4);
    assert.equal(parsedB.spacing.md, "16px");
    assert.equal(parsedB.rounded.md, "8px");

    const auditB = auditDesignMd(schemaBPath);
    assert.equal(auditB.passed, true, `Passing Schema B colors must pass Floor: ${JSON.stringify(auditB.findings)}`);
    assert.ok(auditB.contrast.pairsEvaluated >= 6);
    assert.ok(auditB.completeness.missingCount > 0, "Minimal Schema B missing dark/states/sections should emit Finish completeness gaps");

    // Schema B low-contrast Agent Prompt Guide detection
    const schemaBFailPath = join(scratch, "SCHEMA_B_FAIL.md");
    writeFileSync(
      schemaBFailPath,
      `# Faint UI

## 1. Overview
Faint palette.

## 2. Agent Prompt Guide
- **Canvas**: #ffffff
- **Ink**: #d1d5db
- **Primary**: #bae6fd
- **On Primary**: #ffffff
`
    );
    const auditBFail = auditDesignMd(schemaBFailPath);
    assert.equal(auditBFail.passed, false);
    assert.ok(auditBFail.findings.some((f) => f.ruleId === "dsaf/design-md-contrast-fail" && f.tier === "floor"));

    // 4. generateContrastVerifiedDesignMd passes 100% of Floor, Reflex (CVD), and Finish checks
    const genDir = join(scratch, "generated");
    mkdirSync(genDir, { recursive: true });
    const genFile = join(genDir, "DESIGN.md");
    writeFileSync(genFile, generateContrastVerifiedDesignMd({ name: "Verified Spec", stack: "react", mode: "S" }), "utf8");
    const genAudit = auditDesignMd(genDir);
    assert.equal(genAudit.passed, true);
    assert.equal(genAudit.summary.floorFindings, 0, `Generated DESIGN.md floor findings: ${JSON.stringify(genAudit.findings)}`);
    assert.equal(genAudit.summary.reflexFindings, 0, `Generated DESIGN.md reflex findings: ${JSON.stringify(genAudit.findings)}`);
    assert.equal(genAudit.summary.finishFindings, 0, `Generated DESIGN.md finish gaps: ${JSON.stringify(genAudit.completeness.missing)}`);
    assert.equal(genAudit.aliases.unresolvedCount, 0);
    assert.ok(genAudit.tokens.components["button-primary"]);
    assert.ok(genAudit.tokens.components["text-input"]);
    assert.ok(genAudit.tokens.components.card);

    // 5. Wave 5 features: interleaved YAML blocks, omitted, Levenshtein hints, MD3 orphans, token-like-ignored, external refs, section order + fixer, export & diff
    const w5Dir = join(scratch, "wave5");
    mkdirSync(w5Dir, { recursive: true });
    writeFileSync(join(w5Dir, "tokens-guide.md"), "# Tokens Guide\n\n## Semantic Roles\n\nSee [Broken](missing.md#no)\n", "utf8");
    const w5Design = join(w5Dir, "DESIGN.md");
    writeFileSync(
      w5Design,
      `---
name: "Interleaved UI"
omitted:
  - photography-geometry
  - known-gaps
customShade: "#123456"
---
# Interleaved UI

## Known Gaps
None.

## Colors
\`\`\`yaml
canvas: "#ffffff"
ink: "#0f172a"
primary: "#1d4ed8"
primary-container: "#dbeafe"
on-primary: "#ffffff"
orphan-magenta: "#d946ef"
brokenAlias: "{colors.primry}"
\`\`\`

## Signature Components
\`\`\`yaml
components:
  btn:
    bg: "{colors.primary}"
\`\`\`
See [Tokens](tokens-guide.md#semantic-roles) and [Missing](tokens-guide.md#nope).
`,
      "utf8"
    );
    const w5Audit = auditDesignMd(w5Design, { rootDir: w5Dir });
    assert.equal(w5Audit.hasInterleavedYaml, true);
    assert.equal(w5Audit.tokens.colors.primary, "#1d4ed8");
    assert.ok(w5Audit.completeness.omittedCount >= 1, "Must honor omitted declarations");
    assert.ok(w5Audit.completeness.omitted.some((o) => o.id === "photography-geometry"));
    assert.equal(
      w5Audit.completeness.missing.some((m) => m.id === "photography-geometry"),
      false,
      "Omitted photography-geometry must not appear in completeness.missing"
    );
    const unres = w5Audit.aliases.unresolved.find((u) => u.ref === "colors.primry");
    assert.equal(unres?.suggestion, "colors.primary", "Levenshtein hint must suggest colors.primary");
    assert.ok(w5Audit.findings.some((f) => f.ruleId === "dsaf/design-md-broken-ref" && f.tier === "floor"));
    assert.ok(w5Audit.findings.some((f) => f.ruleId === "dsaf/design-md-token-like-ignored" && f.tier === "reflex"));
    assert.ok(w5Audit.findings.some((f) => f.ruleId === "dsaf/design-md-orphan-token"), "orphan-magenta must trigger orphan warning");
    assert.ok(
      !w5Audit.orphanTokens.some((o) => o.key === "primary-container"),
      "MD3 family collapsing must treat primary-container as covered by primary"
    );
    assert.ok(w5Audit.findings.some((f) => f.ruleId === "dsaf/design-md-section-order"), "Colors after Known Gaps must trigger section-order");

    const reorderedText = fixSectionOrder(readFileSync(w5Design, "utf8"));
    const reorderedParsed = parseDesignMd(reorderedText);
    assert.equal(checkSectionOrder(reorderedParsed).length, 0, "fixSectionOrder must resolve all section-order violations");

    // Exporters
    const expDtcg = JSON.parse(exportDesignMd(genFile, "dtcg"));
    assert.equal(expDtcg.color.primary.$type, "color");
    assert.equal(expDtcg.color.primary.$value, "#1d4ed8");
    assert.equal(expDtcg.color.primary.$extensions.mode.dark, "#60a5fa");
    const expCss = exportDesignMd(genFile, "css");
    assert.match(expCss, /:root \{[\s\S]*--color-primary: #1d4ed8;/);
    const expTw4 = exportDesignMd(genFile, "tailwind-v4");
    assert.match(expTw4, /@theme \{[\s\S]*--color-primary: #1d4ed8;/);

    // Diff
    const diffRes = diffDesignMd(genFile, failPath);
    assert.equal(diffRes.schema, "dsaf-design-md-diff/1");
    assert.equal(diffRes.regression, true);
    assert.ok(diffRes.tokens.removedCount > 0 || diffRes.tokens.modifiedCount > 0);

    // 6. CLI tests: unknown flag -> exit 2, --json, --out, export, diff, --fix-order, passing vs failing exit codes
    const selfScript = fileURLToPath(DESIGN_MD_MODULE_URL);
    assert.equal(spawnSync(process.execPath, [selfScript, "--bogus-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [selfScript, "--help"], { encoding: "utf8" }).status, 0);

    const outJsonFile = join(scratch, "report.json");
    const passCli = spawnSync(process.execPath, [selfScript, genDir, "--json", "--out", outJsonFile], { encoding: "utf8" });
    assert.equal(passCli.status, 0, `CLI pass failed: ${passCli.stderr}`);
    assert.equal(JSON.parse(passCli.stdout).passed, true);
    assert.equal(JSON.parse(readFileSync(outJsonFile, "utf8")).passed, true);

    const failCli = spawnSync(process.execPath, [selfScript, failPath, "--json"], { encoding: "utf8" });
    assert.equal(failCli.status, 1, "CLI contrast fail must exit 1");
    assert.equal(JSON.parse(failCli.stdout).passed, false);

    const cliExp = spawnSync(process.execPath, [selfScript, "export", genFile, "--format", "tailwind-v4"], { encoding: "utf8" });
    assert.equal(cliExp.status, 0, `export CLI failed: ${cliExp.stderr}`);
    assert.match(cliExp.stdout, /@theme \{/);

    // Security: decoded control characters in DESIGN.md values never reach the export raw; --out does not echo to stdout.
    const ctlDir = join(scratch, "ctl");
    mkdirSync(ctlDir);
    writeFileSync(
      join(ctlDir, "DESIGN.md"),
      '---\nname: X\ncolors:\n  primary: "#ffffff\\n::error::x \\u001b[31mRED"\nspacing:\n  sm: "4px\\n::warning::y"\n---\n',
      "utf8"
    );
    for (const fmt of ["css", "tailwind-v4"]) {
      const ctlExp = spawnSync(process.execPath, [selfScript, "export", ctlDir, "--format", fmt], { encoding: "utf8" });
      // The color is not a color, so it is left out and named (R14-tokens-11); the spacing value carries the check.
      assert.equal(ctlExp.status, 1, `ctl export names the unusable color: ${ctlExp.stderr}`);
      assert.match(ctlExp.stderr, /^Error: not exported: colors\.primary = [^\n\u001b]*::error::x/m);
      assert.match(ctlExp.stdout, /::warning::/, "fixture must reach the export");
      assert.doesNotMatch(ctlExp.stdout, /^::|[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/m, `${fmt} export must not emit raw control characters`);
    }
    const ctlOut = spawnSync(process.execPath, [selfScript, "export", ctlDir, "--format", "css", "--out", join(ctlDir, "o.css")], { encoding: "utf8" });
    assert.equal(ctlOut.status, 1, `export --out names the unusable color: ${ctlOut.stderr}`);
    assert.equal(ctlOut.stdout, "", "export --out must not echo the export to stdout");
    assert.match(readFileSync(join(ctlDir, "o.css"), "utf8"), /--spacing-sm: 4px\\a ::warning::y;/);

    // Security: --fix-order and the standalone audit refuse a DESIGN.md symlink that resolves outside the workspace.
    const linkRepo = join(scratch, "link-repo");
    const linkOutside = join(scratch, "link-outside.md");
    mkdirSync(linkRepo);
    const outsideText = "# Notes\r\n## Zeta\r\nz\r\n## Colors\r\nc\r\n";
    writeFileSync(linkOutside, outsideText, "utf8");
    const linkMade = trySymlink(linkOutside, join(linkRepo, "DESIGN.md"), "file");
    if (linkMade) {
      const linkFix = spawnSync(process.execPath, [selfScript, linkRepo, "--fix-order"], { encoding: "utf8" });
      assert.equal(linkFix.status, 2, `--fix-order through an escaping symlink must exit 2: ${linkFix.stderr}`);
      assert.equal(readFileSync(linkOutside, "utf8"), outsideText, "--fix-order must not rewrite a file outside the workspace");
      assert.equal(spawnSync(process.execPath, [selfScript, linkRepo], { encoding: "utf8" }).status, 2, "audit of an escaping DESIGN.md symlink must exit 2");
    }
    const okRepo = join(scratch, "order-repo");
    mkdirSync(okRepo);
    writeFileSync(join(okRepo, "DESIGN.md"), "# Notes\n## Typography\nt\n## Colors\nc\n", "utf8");
    spawnSync(process.execPath, [selfScript, okRepo, "--fix-order"], { encoding: "utf8" });
    const okText = readFileSync(join(okRepo, "DESIGN.md"), "utf8");
    assert.ok(okText.indexOf("## Colors") < okText.indexOf("## Typography"), "--fix-order must still reorder a regular DESIGN.md");
    {
      // Audit r13-8: a BOM + CRLF DESIGN.md without frontmatter keeps its BOM (and CRLF) on disk after --fix-order.
      const bomRepo = join(scratch, "order-bom-repo");
      mkdirSync(bomRepo);
      writeFileSync(join(bomRepo, "DESIGN.md"), Buffer.from("\uFEFF# Notes\r\n## Typography\r\nt\r\n## Colors\r\nc\r\n", "utf8"));
      const bomRes = spawnSync(process.execPath, [selfScript, bomRepo, "--fix-order"], { encoding: "utf8" });
      assert.ok(bomRes.status === 0 || bomRes.status === 1, `--fix-order on a BOM file must not error: ${bomRes.stderr}`);
      const bomBytes = readFileSync(join(bomRepo, "DESIGN.md"));
      assert.deepEqual([...bomBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], "--fix-order must keep the leading UTF-8 BOM on disk");
      const bomText = bomBytes.toString("utf8");
      assert.ok(bomText.indexOf("## Colors") < bomText.indexOf("## Typography"), "--fix-order must reorder a BOM + CRLF DESIGN.md");
      assert.ok(!/[^\r]\n/.test(bomText), "--fix-order must keep CRLF line endings");
    }
    {
      // Audit r13-9: --fix-order rewrites valid UTF-8 only. Latin-1 (an invalid UTF-8 byte) and UTF-16LE (with BOM) are
      // refused with exit 2 and a reason on stderr, and the file stays byte-identical (no U+FFFD, no re-encoding).
      const encText = "# Notes\n## Typography\nt \u00e9\n## Colors\nc\n";
      for (const [name, bytes, reason] of [
        ["order-latin1-repo", Buffer.from(encText, "latin1"), /not valid UTF-8/],
        ["order-utf16le-repo", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(encText, "utf16le")]), /UTF-16 encoded/],
      ]) {
        const encRepo = join(scratch, name);
        mkdirSync(encRepo);
        writeFileSync(join(encRepo, "DESIGN.md"), bytes);
        const encRes = spawnSync(process.execPath, [selfScript, encRepo, "--fix-order"], { encoding: "utf8" });
        assert.equal(encRes.status, 2, `${name}: --fix-order on a non-UTF-8 file must exit 2: ${encRes.stderr}`);
        assert.match(encRes.stderr, /Section reorder refused: /, `${name}: stderr names the refusal`);
        assert.match(encRes.stderr, reason, `${name}: stderr names the encoding`);
        assert.ok(readFileSync(join(encRepo, "DESIGN.md")).equals(bytes), `${name}: refused --fix-order must leave the bytes identical`);
      }
      // A BOM-only file is valid UTF-8 and has nothing to move: no error, bytes unchanged.
      const bomOnlyRepo = join(scratch, "order-bom-only-repo");
      mkdirSync(bomOnlyRepo);
      writeFileSync(join(bomOnlyRepo, "DESIGN.md"), Buffer.from([0xef, 0xbb, 0xbf]));
      const bomOnlyRes = spawnSync(process.execPath, [selfScript, bomOnlyRepo, "--fix-order"], { encoding: "utf8" });
      assert.ok(bomOnlyRes.status === 0 || bomOnlyRes.status === 1, `--fix-order on a BOM-only file must not error: ${bomOnlyRes.stderr}`);
      assert.deepEqual([...readFileSync(join(bomOnlyRepo, "DESIGN.md"))], [0xef, 0xbb, 0xbf], "BOM-only DESIGN.md stays byte-identical");
    }
    // A refused reorder (unterminated comment, sections out of order) says so on stderr, exits 2 and leaves the file untouched.
    const refuseRepo = join(scratch, "order-refuse-repo");
    mkdirSync(refuseRepo);
    const refuseText = "# Notes\n## Typography\nt\n## Colors\nc\n<!-- open\n";
    writeFileSync(join(refuseRepo, "DESIGN.md"), refuseText, "utf8");
    const refuseRes = spawnSync(process.execPath, [selfScript, refuseRepo, "--fix-order"], { encoding: "utf8" });
    assert.equal(refuseRes.status, 2, `refused --fix-order must exit 2: ${refuseRes.stderr}`);
    assert.match(refuseRes.stderr, /Section reorder refused: unterminated HTML comment/);
    assert.equal(readFileSync(join(refuseRepo, "DESIGN.md"), "utf8"), refuseText, "refused --fix-order must not rewrite DESIGN.md");
    // Sections already in order: an open fence (or a section hidden in an open comment) is no reason to refuse.
    for (const [name, text] of [
      ["order-inorder-fence", "# Notes\n## Colors\nc\n## Typography\nt\n```css\n.a{}\n"],
      ["order-inorder-comment", "# Notes\n## Typography\nt\n<!-- open\n## Colors\nc\n"],
      // In order with no final newline (and with frontmatter): nothing moves, so no newline is added and no rewrite.
      ["order-inorder-no-eol", "# N\n## Colors\nc\n## Typography\nt"],
      ["order-inorder-fm-no-eol", "---\nname: x\n---\n# N\n## Colors\nc\n## Typography\nt"],
      ["order-inorder-crlf-no-eol", "# N\r\n## Colors\r\nc\r\n## Typography\r\nt"],
    ]) {
      const repo = join(scratch, name);
      mkdirSync(repo);
      writeFileSync(join(repo, "DESIGN.md"), text, "utf8");
      const before = statSync(join(repo, "DESIGN.md")).mtimeMs;
      const res = spawnSync(process.execPath, [selfScript, repo, "--fix-order"], { encoding: "utf8" });
      assert.notEqual(res.status, 2, `${name}: an in-order --fix-order must not be refused: ${res.stderr}`);
      assert.doesNotMatch(res.stderr, /refused/);
      assert.equal(readFileSync(join(repo, "DESIGN.md"), "utf8"), text, `${name}: DESIGN.md must stay as it is`);
      assert.equal(statSync(join(repo, "DESIGN.md")).mtimeMs, before, `${name}: nothing to move, so DESIGN.md is not rewritten`);
      assert.equal(fixSectionOrderDetailed(text).refused, false);
    }

    const cliDiff = spawnSync(process.execPath, [selfScript, "diff", genFile, failPath, "--json", "--fail-on-regression"], {
      encoding: "utf8",
    });
    assert.equal(cliDiff.status, 1, "diff --fail-on-regression must exit 1 when regression=true");
    assert.equal(JSON.parse(cliDiff.stdout).regression, true);

    // Round 3 security: exportDesignMd rejects CSS delimiters (;{}/*\) and directory export refuses parent-escape symlinks
    const cssInjMd = "---\ncolors:\n  primary: \"#1d4ed8; } @import url('https://evil.example/x.css');\"\n---\n# Inj\n";
    assert.throws(() => exportDesignMd(cssInjMd, "css", { markdown: true }), /unsafe CSS delimiters/i);
    assert.throws(() => exportDesignMd("---\ncolors:\n  primary: \"red /*\"\n---\n", "tailwind-v4", { markdown: true }), /unsafe CSS delimiters/i);
    const dirSymRepo = join(scratch, "dir-export-repo");
    const dirSymOutside = join(scratch, "dir-export-outside");
    mkdirSync(dirSymRepo, { recursive: true });
    mkdirSync(dirSymOutside, { recursive: true });
    writeFileSync(join(dirSymRepo, "DESIGN.md"), "---\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#0f172a\"\n  primary: \"#1d4ed8\"\n---\n# Ok\n");
    if (trySymlink(resolve(dirSymOutside), join(dirSymRepo, "sym"), "dir")) {
      const escExport = spawnSync(process.execPath, [selfScript, "export", dirSymRepo, "--format", "css", "--out", join(dirSymRepo, "sym/theme.css")], { encoding: "utf8" });
      assert.equal(escExport.status, 2, `export directory symlink escape must exit 2: ${escExport.stderr}`);
      assert.equal(existsSync(join(dirSymOutside, "theme.css")), false);
    }

    if (linkMade) {
      // Round 5: --fix-order on internal symlinked DESIGN.md exits 2 with dsaf-error/1 (not exit 3), and `diff` refuses escaping file symlinks
      const r5FixDir = join(scratch, "r5-fix-order-sym");
      mkdirSync(r5FixDir, { recursive: true });
      writeFileSync(join(r5FixDir, "ACTUAL.md"), "---\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#0f172a\"\n---\n# Actual\n");
      if (trySymlink(join(r5FixDir, "ACTUAL.md"), join(r5FixDir, "DESIGN.md"), "file")) {
        const r5FixSym = spawnSync(process.execPath, [selfScript, r5FixDir, "--fix-order", "--json"], { encoding: "utf8" });
        assert.equal(r5FixSym.status, 2, `--fix-order on symlinked DESIGN.md must exit 2: ${r5FixSym.stderr}`);
        assert.equal(JSON.parse(r5FixSym.stdout).error?.code, "usage_or_input_error");
      }

      const r5DiffBase = join(scratch, "r5-diff-base");
      const r5DiffHead = join(scratch, "r5-diff-head");
      const r5DiffOut = join(scratch, "r5-diff-outside.md");
      mkdirSync(r5DiffBase, { recursive: true });
      mkdirSync(r5DiffHead, { recursive: true });
      writeFileSync(join(r5DiffBase, "DESIGN.md"), "---\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#0f172a\"\n---\n# Base\n");
      writeFileSync(r5DiffOut, "---\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#0f172a\"\n---\n# Outside\n");
      if (trySymlink(r5DiffOut, join(r5DiffHead, "DESIGN.md"), "file")) {
        const r5DiffEsc = spawnSync(
          process.execPath,
          [selfScript, "diff", join(r5DiffBase, "DESIGN.md"), join(r5DiffHead, "DESIGN.md"), "--json"],
          { encoding: "utf8" }
        );
        assert.equal(r5DiffEsc.status, 2, "diff CLI must refuse escaping symlinked explicit file target");
      }
    }

    // Security R7-SEC-H2 & R7-SEC-M1: Billion Laughs frontmatter alias bomb & quadratic Markdown ReDoS run in bounded time
    {
      const bombYaml = ["---", "colors:", '  c0: "#1d4ed8"'];
      for (let i = 1; i <= 10; i++) {
        bombYaml.push(`  c${i}: "${Array.from({ length: 12 }, () => `{colors.c${i - 1}}`).join(" ")}"`);
      }
      bombYaml.push("---", "# Alias Bomb", "", " ".repeat(50000) + "#ffffff", "\n".repeat(10000));
      const bombMdPath = join(scratch, "r7-bomb.md");
      writeFileSync(bombMdPath, bombYaml.join("\n"));
      const tBomb = performance.now();
      const bombAudit = auditDesignMd(bombMdPath);
      assert.equal(bombAudit.schema, "dsaf-design-md/1");
      assert.ok(performance.now() - tBomb < budgetMs(2500), "R7-SEC-H2/M1: DESIGN.md alias bomb and ReDoS lines must complete in <2500ms");

      const hopCyclePath = join(scratch, "object-hop-cycle.md");
      writeFileSync(
        hopCyclePath,
        [
          "---",
          "name: Hop Cycle",
          "colors:",
          '  a: "{colors.nested.b}"',
          "  nested:",
          '    b: "{colors.a}"',
          "---",
          "# Hop Cycle",
        ].join("\n")
      );
      const hopAudit = auditDesignMd(hopCyclePath);
      assert.ok(hopAudit.aliases.circularCount >= 1, "circular alias across nested object hops must be detected without stack overflow");

      const xssMd = renderDesignMdMarkdown({
        file: "DESIGN`evil.md",
        designMdFormat: "schema-a",
        passed: true,
        metadata: { name: "Sys <img onerror=1> @team [lnk](u)" },
        summary: { floorFindings: 0, finishFindings: 0 },
        aliases: { resolvedCount: 0, unresolvedCount: 0, circularCount: 0 },
        completeness: { presentCount: 0, totalChecks: 0, scorePct: 100, present: [{ label: "@admin [x](y)" }], missing: [] },
        contrast: { checks: [] },
        findings: [],
      });
      assert.doesNotMatch(xssMd, /<img|@team|@admin/, "R7-SEC-M4: renderDesignMdMarkdown must escape HTML/links/@mentions");

      // R8-SEC-H3: Quadratic/cubic ReDoS patterns in bullet/css-var/link extractors must complete linearly
      const redosMdPath = join(scratch, "r8-redos.md");
      writeFileSync(
        redosMdPath,
        [
          "---",
          "name: ReDoS Test",
          "colors:",
          '  canvas: "#ffffff"',
          '  ink: "#0f172a"',
          "---",
          "# ReDoS",
          `- ${"_".repeat(3000)}!`,
          `${"-".repeat(100_000)} #ffffff`,
          `${"[".repeat(100_000)}`,
          `${"](".repeat(50_000)}`,
        ].join("\n")
      );
      const tRedos0 = performance.now();
      const redosAudit = auditDesignMd(redosMdPath);
      assert.equal(redosAudit.schema, "dsaf-design-md/1");
      assert.ok(performance.now() - tRedos0 < budgetMs(2500), "R8-SEC-H3: adversarial Markdown lines must parse in <2500ms");

      // R9-SEC-H2: Repeated unclosed Markdown links `[a](` must stay O(N) during default validation
      const unclosedLinksPath = join(scratch, "r9-links.md");
      writeFileSync(
        unclosedLinksPath,
        `---\nname: Links\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n---\n# Links\n${"[a](".repeat(40_000)}\n${"[a](".repeat(20_000)} )\n`
      );
      const tLnk0 = performance.now();
      const lnkAudit = auditDesignMd(unclosedLinksPath);
      assert.equal(lnkAudit.schema, "dsaf-design-md/1");
      assert.ok(performance.now() - tLnk0 < budgetMs(2500), "R9-SEC-H2: repeated unclosed `[a](` links must scan linearly in <2500ms");

      // R9-SEC-H5: Deep YAML flow arrays & deep indented block mappings must not overflow the call stack
      const deepFlowParsed = parseDesignMd(`---\ntokens: ${"[".repeat(5000)}1${"]".repeat(5000)}\n---\n# Flow\n`);
      assert.ok(deepFlowParsed && typeof deepFlowParsed === "object");
      const deepIndentLines = ["---", "name: Deep"];
      for (let idx = 0; idx < 4000; idx++) deepIndentLines.push(`${" ".repeat(Math.min(idx * 2, 8000))}- a:`);
      deepIndentLines.push("---", "# Indented");
      const deepBlockParsed = parseDesignMd(deepIndentLines.join("\n"));
      assert.ok(deepBlockParsed && typeof deepBlockParsed === "object");

      // R12-SEC-M6: Quadratic ReDoS on repeated `foo (#fff` lines must complete linearly (<250ms)
      const hexParensMd = join(scratch, "r12-hex-parens.md");
      writeFileSync(hexParensMd, `---\nname: ReDoS2\n---\n# Colors\n${"foo ( ".repeat(15_000)}#ffffff\n`);
      const tHex0 = performance.now();
      auditDesignMd(hexParensMd);
      assert.ok(performance.now() - tHex0 < budgetMs(2500), "R12-SEC-M6: repeated `foo (` + #hex must scan in <2500ms");

      // R12-SEC-M7: Unbounded Levenshtein CPU DoS on many long unresolved alias refs must stay bounded (<250ms)
      const levLines = ["---", "colors:"];
      for (let idx = 0; idx < 400; idx++) levLines.push(`  k${idx}: "${"a".repeat(60)}${idx}"`);
      levLines.push("aliases:");
      for (let idx = 0; idx < 400; idx++) levLines.push(`  m${idx}: "{missing_${"x".repeat(55)}_${idx}}"`);
      levLines.push("---", "# Lev\n");
      const levMd = join(scratch, "r12-lev-dos.md");
      writeFileSync(levMd, levLines.join("\n"));
      const tLev0 = performance.now();
      auditDesignMd(levMd);
      assert.ok(performance.now() - tLev0 < budgetMs(2500), "R12-SEC-M7: many unresolved alias refs must finish within bounded Levenshtein budget (<2500ms)");

      // R12-SEC-M9: exportDesignMd & diffDesignMd must refuse > 5 MB files
      const bigDm = join(scratch, "r12-big-DESIGN.md");
      writeFileSync(bigDm, `# Big\n${" ".repeat(5_050_000)}\n`);
      assert.throws(() => exportDesignMd(bigDm, "dtcg"), /5 MB limit/i, "R12-SEC-M9: exportDesignMd must reject > 5 MB DESIGN.md");
      assert.throws(() => diffDesignMd(bigDm, bigDm), /5 MB limit/i, "R12-SEC-M9: diffDesignMd must reject > 5 MB DESIGN.md");

      // R14-SEC-H3: Quadratic ReDoS on pathological ATX heading lines must complete linearly (<200ms)
      const redosHead = `# a${" ".repeat(40_000)}#${" ".repeat(40_000)}x`;
      const redosHeadMd = join(scratch, "r14-redos-heading-DESIGN.md");
      writeFileSync(redosHeadMd, `${redosHead}\n## ${redosHead.slice(2)}\n`);
      const tHead0 = performance.now();
      parseDesignMd(readDesignMdBounded(redosHeadMd));
      fixSectionOrder(readDesignMdBounded(redosHeadMd));
      auditDesignMd(redosHeadMd);
      assert.ok(performance.now() - tHead0 < budgetMs(2500), "R14-SEC-H3: pathological ATX heading line must parse/fix in <2500ms");

      // R13: the YAML sequence-indicator check before a quote must be linear; the nested-quantifier form took
      // ~16 s at 26 repetitions of "-  " before "x - 'y'".
      const redosYamlText = `---\ncolors:\n  ${"-  ".repeat(40)}x - 'y'\n---\n\n## Colors\n`;
      const tYaml0 = performance.now();
      parseDesignMd(redosYamlText);
      assert.ok(performance.now() - tYaml0 < budgetMs(500), "R13: repeated '-  ' YAML list prefix before a quote must parse in well under a second");
    }

    // Reference-linter parity: component textColor/backgroundColor contrast, missing primary, and --spec-only.
    {
      const compMd = join(scratch, "component-contrast-DESIGN.md");
      writeFileSync(
        compMd,
        [
          "---",
          "colors:",
          '  primary: "#1D4ED8"',
          '  surface: "#FFFFFF"',
          '  muted: "#E2E8F0"',
          "components:",
          "  button-muted:",
          '    textColor: "{colors.muted}"',
          '    backgroundColor: "{colors.surface}"',
          "  button-primary:",
          '    textColor: "{colors.surface}"',
          '    backgroundColor: "{colors.primary}"',
          "---",
          "# Comp",
          "",
        ].join("\n")
      );
      const compAudit = auditDesignMd(compMd);
      const compFails = compAudit.findings.filter((f) => f.ruleId === "dsaf/design-md-contrast-fail");
      assert.equal(compFails.length, 1, `component contrast: only button-muted fails: ${JSON.stringify(compFails)}`);
      assert.equal(compFails[0].component, "button-muted");
      assert.equal(compFails[0].line, 8, "component contrast finding must point at the textColor line");
      assert.match(compFails[0].message, /'button-muted' textColor \{colors\.muted\} \(#e2e8f0\) on backgroundColor \{colors\.surface\} \(#ffffff\) = 1\.23:1/);
      assert.equal(compAudit.passed, false);
      assert.equal(compAudit.findings.some((f) => f.ruleId === "dsaf/design-md-missing-primary"), false, "primary present");
      assert.ok(compAudit.findings.some((f) => f.ruleId === "dsaf/design-md-incomplete" && /DSAF extension beyond the DESIGN\.md spec/.test(f.message)));
      const compSpecOnly = auditDesignMd(compMd, { specOnly: true });
      assert.equal(compSpecOnly.specOnly, true);
      assert.equal(compSpecOnly.findings.some((f) => f.ruleId === "dsaf/design-md-incomplete"), false, "--spec-only must drop DSAF extension notes");
      assert.equal(compSpecOnly.findings.filter((f) => f.ruleId === "dsaf/design-md-contrast-fail").length, 1, "--spec-only keeps spec checks");

      const noPrimaryMd = join(scratch, "no-primary-DESIGN.md");
      writeFileSync(noPrimaryMd, '---\ncolors:\n  brand: "#1D4ED8"\n  surface: "#FFFFFF"\n---\n# NoPrimary\n');
      const noPrimary = auditDesignMd(noPrimaryMd).findings.filter((f) => f.ruleId === "dsaf/design-md-missing-primary");
      assert.equal(noPrimary.length, 1);
      assert.equal(noPrimary[0].tier, "reflex");
      const nestedPrimaryMd = join(scratch, "nested-primary-DESIGN.md");
      writeFileSync(nestedPrimaryMd, '---\ncolors:\n  light:\n    primary: "#1D4ED8"\n  dark:\n    primary: "#60A5FA"\n---\n# Nested\n');
      assert.equal(auditDesignMd(nestedPrimaryMd).findings.some((f) => f.ruleId === "dsaf/design-md-missing-primary"), false, "light/dark primary counts");

      // dsaf/design-md-invalid-color (experimental Floor) and dsaf/design-md-duplicate-key (experimental Reflex).
      const badMd = join(scratch, "bad-DESIGN.md");
      writeFileSync(
        badMd,
        [
          "---",
          "colors:",
          '  primary: "#1d4ed8"',
          '  on-primary: "#ffffff"',
          '  surface: "#f7f9fag"',
          '  text: "#1b2a33"',
          '  text: "#0b1115"',
          "  unq: #0f172a",
          "  unqbad: #f7f9fag",
          '  danger: "rgb(300, 0, 0)"',
          '  canvas: "#ffffff"',
          "components:",
          "  card:",
          '    backgroundColor: "{colors.surface}"',
          '    textColor: "{colors.text}"',
          "  alert:",
          '    backgroundColor: "{colors.canvas}"',
          '    textColor: "{colors.danger}"',
          "typography:",
          "  text: { fontFamily: Inter, fontFamily: Roboto }",
          "---",
          "# Bad",
          "",
        ].join("\n")
      );
      const badAudit = auditDesignMd(badMd, { specOnly: true });
      const invalid = badAudit.findings.filter((f) => f.ruleId === "dsaf/design-md-invalid-color");
      assert.deepEqual(invalid.map((f) => [f.path, f.line]), [["colors.surface", 5], ["colors.unqbad", 9], ["colors.danger", 10]], `invalid colors: ${JSON.stringify(invalid)}`);
      assert.ok(invalid.every((f) => f.tier === "floor" && f.severity === "error"));
      assert.match(invalid[0].message, /"#f7f9fag" \(hex color with non-hex characters\)/);
      assert.match(invalid[1].message, /YAML reads it as a comment/);
      assert.equal(badAudit.passed, true, "an experimental rule reports but does not fail the audit");
      assert.equal(badAudit.findings.some((f) => f.ruleId === "dsaf/design-md-contrast-fail"), false, "no contrast from an invalid color");
      assert.equal(badAudit.contrast.checks.some((c) => c.component === "card" || c.component === "alert"), false, "component pairs with an invalid color are skipped");
      assert.equal(badAudit.contrast.checks.some((c) => c.bgKey === "surface" || c.fgKey === "danger"), false, "semantic pairs with an invalid color are skipped");
      const dups = badAudit.findings.filter((f) => f.ruleId === "dsaf/design-md-duplicate-key");
      assert.deepEqual(dups.map((f) => [f.path, f.line]), [["colors.text", 7], ["typography.text.fontFamily", 20]], `duplicate keys: ${JSON.stringify(dups)}`);
      assert.match(dups[0].message, /Duplicate key 'text' in 'colors' \(first defined at line 6\)/);
      assert.ok(dups.every((f) => f.tier === "reflex" && f.severity === "warning"));

      const cleanMd = join(scratch, "clean-dup-DESIGN.md");
      writeFileSync(
        cleanMd,
        '---\ncolors:\n  primary: "#1d4ed8"\n  a3: \'#fff\'\n  a4: "#ffff"\n  a8: #1d4ed8cc # unquoted\n  light:\n    text: "#0f172a"\n  dark:\n    text: "#e2e8f0"\ntypography:\n  primary:\n    fontFamily: Inter\nbreakpoints:\n  - name: sm\n    width: 375px\n  - name: md\n    width: 768px\n---\n# Clean\n'
      );
      const cleanAudit = auditDesignMd(cleanMd);
      assert.equal(cleanAudit.findings.some((f) => f.ruleId === "dsaf/design-md-invalid-color" || f.ruleId === "dsaf/design-md-duplicate-key"), false, `clean: ${JSON.stringify(cleanAudit.findings.filter((f) => /invalid-color|duplicate-key/.test(f.ruleId)))}`);

      // dsaf/design-md-unquoted-hex (experimental Reflex): where a color is expected, an unquoted hex that strict YAML
      // reads as a comment is read as the color, and each occurrence asks for quotes. Real comments keep working.
      const unqMd = join(scratch, "unquoted-hex-DESIGN.md");
      writeFileSync(
        unqMd,
        [
          "---",
          "# primary: #000000 is a comment line",
          "name: Unq",
          "description: #abc",
          "colors:",
          "  primary: #1b2a33",
          "  surface: #fff # page",
          '  quoted: "#abc"',
          "  single: '#abc'",
          "  spaced:   #abcd",
          "  tone: value # a note",
          "  bad: #12g",
          "  word: #abc def",
          "components:",
          "  button:",
          "    backgroundColor: #ffffff",
          '    textColor: "{colors.primary}"',
          "    padding: #fff",
          "---",
          "# Unq",
          "",
        ].join("\n")
      );
      const unqParsed = parseDesignMd(readFileSync(unqMd, "utf8"));
      assert.deepEqual(
        { ...unqParsed.rawFrontmatter.colors },
        { primary: "#1b2a33", surface: "#fff", quoted: "#abc", single: "#abc", spaced: "#abcd", tone: "value", bad: {}, word: "" },
        `unquoted hex read as the color: ${JSON.stringify(unqParsed.rawFrontmatter.colors)}`
      );
      assert.equal(unqParsed.frontmatter.components.button.backgroundColor, "#ffffff", "a color-typed component property is read too");
      assert.equal(unqParsed.frontmatter.components.button.padding, "", "not where no color is expected");
      assert.equal(unqParsed.rawFrontmatter.description, "", "not outside colors and component colors");
      const unqAudit = auditDesignMd(unqMd);
      const unq = unqAudit.findings.filter((f) => f.ruleId === "dsaf/design-md-unquoted-hex");
      assert.deepEqual(unq.map((f) => [f.path, f.line]), [["colors.primary", 6], ["colors.surface", 7], ["colors.spaced", 10], ["components.button.backgroundColor", 16]], `unquoted hex: ${JSON.stringify(unq)}`);
      assert.ok(unq.every((f) => f.tier === "reflex" && f.severity === "warning"));
      assert.match(unq[0].message, /Unquoted hex color at 'colors\.primary': #1b2a33\. .*Write it quoted: "#1b2a33"\./);
      assert.deepEqual(
        unqAudit.findings.filter((f) => f.ruleId === "dsaf/design-md-invalid-color").map((f) => f.path),
        ["colors.tone", "colors.bad", "colors.word"],
        "a valid unquoted hex is not an invalid color; #12g still is, and so is a hex followed by a word (empty in YAML)"
      );
      assert.ok(unqAudit.contrast.checks.some((c) => c.component === "button" && c.bgHex === "#ffffff" && c.fgHex === "#1b2a33"), "the unquoted colors reach the contrast checks");
      assert.equal(auditDesignMd(unqMd, { specOnly: true }).findings.filter((f) => f.ruleId === "dsaf/design-md-unquoted-hex").length, 4, "--spec-only keeps it: it is about other DESIGN.md tools");

      const tableMd = join(scratch, "table-dup-DESIGN.md");
      writeFileSync(tableMd, "# T\n\n## Color Palette\n\n| Role | Value |\n|---|---|\n| Primary | #1d4ed8 |\n| Ink | #0f172a |\n| Primary | #2563eb |\n\n| Role | Value |\n|---|---|\n| Primary | #93c5fd |\n");
      const tableDups = auditDesignMd(tableMd).findings.filter((f) => f.ruleId === "dsaf/design-md-duplicate-key");
      assert.equal(tableDups.length, 1, `Schema B: one conflicting row in one table: ${JSON.stringify(tableDups)}`);
      assert.equal(tableDups[0].line, 9);
      assert.match(tableDups[0].message, /'Primary' is defined twice in the same table: #2563eb here and #1d4ed8 at line 7/);

      // Export dark-mode CSS vars + YAML parser hardening (flow map, invalid #gggggg, multiline flow, block scalars, fence length, CRLF fixSectionOrder)
      const dmDarkCss = exportDesignMd("---\ncolors:\n  canvas: \"#ffffff\"\n  dark:\n    canvas: \"#0b1120\"\n---\n# D\n", "css", { markdown: true });
      assert.match(dmDarkCss, /:root\s*\{[\s\S]*--color-canvas:\s*#ffffff;/);
      assert.match(dmDarkCss, /\[data-theme="dark"\],\s*\.dark\s*\{[\s\S]*--color-canvas:\s*#0b1120;/, "dark mode must emit --color-canvas, not --color-dark-canvas");

      const parserMd = [
        "---",
        "name: \"Quoted\\\"Name\"",
        "colors:",
        "  palette: { primary: #1d4ed8, ink: #111827 }",
        "  jsonMap: {\"a\":\"#fff\"}",
        "  badHex: #gggggg",
        "  badCommentHex: #12345 # typo",
        "  \"dotted.key\": #2563eb",
        "omitted: [",
        "  \"motion\",",
        "]",
        "description: >",
        "  First paragraph.",
        "",
        "  Second paragraph.",
        "---",
        "# T",
        "````yaml",
        "notClosed: [",
        "```",
        "stillInside: true",
        "````",
        "## Components",
        "## Colors",
      ].join("\n");
      const pRes = parseDesignMd(parserMd);
      assert.equal(pRes.rawFrontmatter.colors.palette.primary, "#1d4ed8");
      assert.equal(pRes.rawFrontmatter.colors.jsonMap.a, "#fff");
      assert.equal(pRes.rawFrontmatter.colors["dotted.key"], "#2563eb");
      assert.deepEqual(pRes.rawFrontmatter.omitted, ["motion"]);
      assert.match(pRes.rawFrontmatter.description, /First paragraph\.\n\nSecond paragraph\./);
      const pMd = join(scratch, "parser-DESIGN.md");
      writeFileSync(pMd, parserMd);
      const pAudit = auditDesignMd(pMd);
      assert.ok(pAudit.findings.some((f) => f.ruleId === "dsaf/design-md-invalid-color" && /badHex/.test(f.path)));
      assert.ok(pAudit.findings.some((f) => f.ruleId === "dsaf/design-md-invalid-color" && /badCommentHex/.test(f.path)));
      const crFixed = fixSectionOrder("# D\r\n\r\n## Components\r\n\r\nA\r\n\r\n## Colors\r\n\r\nB\r\n");
      assert.ok(crFixed.includes("\r\n") && !/[^\r]\n/.test(crFixed), "fixSectionOrder preserves CRLF");
    }

    // Round 1 audit fixes (S-17, S-18, S-70, S-71, S-72, S-73, S-74, S-75, S-76): failing + clean control coverage
    {
      // S-17: { toString: "x" } in version, omitted, color arrays, invalid DTCG objects, exports, generator & diff must not crash
      const s17BadPath = join(scratch, "s17-bad-DESIGN.md");
      writeFileSync(
        s17BadPath,
        [
          "---",
          "version:",
          '  toString: "1.0"',
          "omitted:",
          '  - toString: "x"',
          "  - photography-geometry",
          "colors:",
          '  canvas: "#ffffff"',
          '  ink: "#0f172a"',
          '  primary: "#1d4ed8"',
          "  arr:",
          '    - toString: "x"',
          "  badObj:",
          '    colorSpace: "bogus-space"',
          '    toString: "x"',
          "spacing:",
          "  s:",
          '    - toString: "x"',
          "---",
          "# S17",
          "",
        ].join("\n")
      );
      const s17Parsed = parseDesignMd(readFileSync(s17BadPath, "utf8"));
      assert.equal(s17Parsed.version, null, "S-17: non-scalar version must yield null");
      assert.deepEqual(s17Parsed.omitted, ["photography-geometry"], "S-17: non-scalar omitted items must be skipped");
      const s17Audit = auditDesignMd(s17BadPath);
      assert.ok(s17Audit.completeness.omitted.some((o) => o.id === "photography-geometry"));
      assert.ok(s17Audit.findings.some((f) => f.ruleId === "dsaf/design-md-invalid-color" && f.path === "colors.badObj"));
      assert.doesNotThrow(() => exportDesignMd(s17BadPath, "dtcg"));
      assert.doesNotThrow(() => exportDesignMd(s17BadPath, "css"));
      assert.doesNotThrow(() => exportDesignMd(s17BadPath, "tailwind-v4"));
      const s17HeadPath = join(scratch, "s17-head-DESIGN.md");
      writeFileSync(
        s17HeadPath,
        '---\nversion: "2.0.0"\nomitted:\n  - known-gaps\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n  primary: "#1d4ed8"\n  arr:\n    - toString: "y"\n---\n# S17 Head\n'
      );
      const s17Diff = diffDesignMd(s17BadPath, s17HeadPath);
      assert.ok(s17Diff.tokens.modified.some((m) => m.token === "colors.arr"), "S-17: diffDesignMd must compare {toString:'x'} arrays safely");
      assert.equal(auditDesignMd(s17HeadPath).metadata.version, "2.0.0", "S-17 clean control: scalar version preserved");
      assert.doesNotThrow(() => generateContrastVerifiedDesignMd({ name: { toString: "x" }, colors: { canvas: "#ffffff" } }));

      // S-18: validateExternalRefs canonicalizes visitedFiles, computes curRel against rootReal, and follows .markdown
      const s18Real = join(scratch, "s18-real");
      const s18Sym = join(scratch, "s18-sym");
      mkdirSync(s18Real, { recursive: true });
      writeFileSync(join(s18Real, "DESIGN.md"), "---\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#0f172a\"\n  primary: \"#1d4ed8\"\n---\n# Root\n\nSee [Guide](guide.md), [Extra](extra.markdown), and [SelfMiss](self-missing.md).\n");
      writeFileSync(join(s18Real, "guide.md"), "# Guide\n\nBack to [Design](DESIGN.md#root) and [GuideMiss](guide-missing.md).\n");
      writeFileSync(join(s18Real, "extra.markdown"), "# Extra\n\nAlso [ExtraMiss](extra-missing.md).\n");
      const s18SymOk = trySymlink(resolve(s18Real), s18Sym, "dir");
      const s18TargetDir = s18SymOk ? s18Sym : s18Real;
      const s18Audit = auditDesignMd(s18TargetDir, { rootDir: s18TargetDir });
      const s18Broken = s18Audit.findings.filter((f) => f.ruleId === "dsaf/design-md-broken-ref");
      assert.equal(
        s18Broken.filter((f) => f.href === "self-missing.md").length,
        1,
        `S-18: DESIGN.md must not be double-scanned via backlink: ${JSON.stringify(s18Broken)}`
      );
      assert.ok(s18Broken.some((f) => f.file === "guide.md" && f.href === "guide-missing.md"), `S-18: guide.md curRel must stay root-relative: ${JSON.stringify(s18Broken)}`);
      assert.ok(s18Broken.some((f) => f.file === "extra.markdown" && f.href === "extra-missing.md"), `S-18: .markdown files must be traversed: ${JSON.stringify(s18Broken)}`);
      assert.equal(s18Broken.some((f) => f.file.includes("..")), false, "S-18: must never leak host realpath traversal in file field");

      const s18CleanDir = join(scratch, "s18-clean");
      mkdirSync(s18CleanDir, { recursive: true });
      writeFileSync(join(s18CleanDir, "DESIGN.md"), "---\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#0f172a\"\n  primary: \"#1d4ed8\"\n---\n# Clean\n\nSee [Extra](extra.markdown#details).\n");
      writeFileSync(join(s18CleanDir, "extra.markdown"), "# Extra\n\n## Details\n\nBack to [Design](DESIGN.md#clean).\n");
      assert.equal(auditDesignMd(s18CleanDir, { rootDir: s18CleanDir }).externalRefs.brokenCount, 0, "S-18 clean control: cyclic valid .markdown links pass");

      // S-70: interleaved YAML unquoted hex colors keep targetCat in pathParts
      const s70BadPath = join(scratch, "s70-bad-DESIGN.md");
      writeFileSync(
        s70BadPath,
        "# Interleaved Unquoted\n\n## Colors\n```yaml\ncanvas: #ffffff\nink: #e2e8f0\nprimary: #1d4ed8\n```\n"
      );
      const s70Audit = auditDesignMd(s70BadPath);
      assert.equal(s70Audit.tokens.colors.ink, "#e2e8f0", "S-70: interleaved unquoted hex must populate colors.ink");
      assert.ok(s70Audit.findings.some((f) => f.ruleId === "dsaf/design-md-contrast-fail"), "S-70: low-contrast interleaved unquoted hex must fail contrast");
      assert.equal(s70Audit.findings.filter((f) => f.ruleId === "dsaf/design-md-unquoted-hex").length, 3);
      assert.match(exportDesignMd(s70BadPath, "css"), /--color-canvas:\s*#ffffff;/);

      const s70CleanPath = join(scratch, "s70-clean-DESIGN.md");
      writeFileSync(
        s70CleanPath,
        '# Interleaved Quoted\n\n## Colors\n```yaml\ncanvas: "#ffffff"\nink: "#0f172a"\nprimary: "#1d4ed8"\n```\n'
      );
      const s70CleanAudit = auditDesignMd(s70CleanPath);
      assert.equal(s70CleanAudit.findings.some((f) => f.ruleId === "dsaf/design-md-unquoted-hex" || f.ruleId === "dsaf/design-md-contrast-fail"), false, "S-70 clean control");

      // S-71: resolveValue separates YAML nesting depth from alias hop refStack
      const s71NestedPath = join(scratch, "s71-nested-DESIGN.md");
      writeFileSync(
        s71NestedPath,
        [
          "---",
          "colors:",
          '  primary: "#1d4ed8"',
          '  ref: "{colors.primary}"',
          "  a: { b: { c: { d: { e: { f: { g: { h: { i: { j: { k: \"{colors.ref}\" } } } } } } } } } }",
          "---",
          "# Deep Nesting",
          "",
        ].join("\n")
      );
      const s71NestedAudit = auditDesignMd(s71NestedPath);
      assert.equal(s71NestedAudit.aliases.circularCount, 0, "S-71 clean control: deep YAML nesting must not trigger false circular-ref");
      assert.equal(s71NestedAudit.tokens.colors.a.b.c.d.e.f.g.h.i.j.k, "#1d4ed8");

      const s71Chain9Lines = ["---", "colors:"];
      for (let hi = 9; hi >= 1; hi--) s71Chain9Lines.push(`  c${hi}: "{colors.c${hi - 1}}"`);
      s71Chain9Lines.push('  c0: "#1d4ed8"', "---", "# Nine Hops", "");
      const s71Chain9Path = join(scratch, "s71-chain9-DESIGN.md");
      writeFileSync(s71Chain9Path, s71Chain9Lines.join("\n"));
      const s71Chain9Audit = auditDesignMd(s71Chain9Path);
      assert.equal(s71Chain9Audit.aliases.circularCount, 0, "S-71 clean control: 9-hop descending chain must resolve cleanly");
      assert.equal(s71Chain9Audit.tokens.colors.c9, "#1d4ed8");

      const s71ChainLines = ["---", "colors:"];
      for (let hi = 11; hi >= 1; hi--) s71ChainLines.push(`  h${hi}: "{colors.h${hi - 1}}"`);
      s71ChainLines.push('  h0: "#1d4ed8"', "---", "# Too Many Hops", "");
      const s71ChainPath = join(scratch, "s71-chain-DESIGN.md");
      writeFileSync(s71ChainPath, s71ChainLines.join("\n"));
      const s71ChainAudit = auditDesignMd(s71ChainPath);
      assert.ok(s71ChainAudit.aliases.circularCount >= 1, "S-71 failing control: > MAX_REFERENCE_DEPTH alias hops must still trigger dsaf/dtcg-circular-ref");

      const s71CyclePath = join(scratch, "s71-cycle-DESIGN.md");
      writeFileSync(s71CyclePath, '---\ncolors:\n  x: "{colors.y}"\n  y: "{colors.x}"\n---\n# Cycle\n');
      assert.ok(auditDesignMd(s71CyclePath).aliases.circularCount >= 1, "S-71 failing control: direct cycle must trigger dsaf/dtcg-circular-ref");

      // S-72: walkColors stops on DTCG { colorSpace, components } objects
      const s72Path = join(scratch, "s72-dtcg-DESIGN.md");
      writeFileSync(
        s72Path,
        [
          "---",
          "colors:",
          '  canvas: "#ffffff"',
          '  ink: "#0f172a"',
          "  primary:",
          '    $type: "color"',
          "    $value:",
          '      colorSpace: "oklch"',
          "      components: [0.55, 0.2, 260]",
          "  badDtcg:",
          '    $type: "color"',
          "    $value:",
          '      colorSpace: "not-a-space"',
          "      components: [0.55, 0.2, 260]",
          "---",
          "# DTCG Color Object",
          "",
        ].join("\n")
      );
      const s72Invalid = auditDesignMd(s72Path).findings.filter((f) => f.ruleId === "dsaf/design-md-invalid-color");
      assert.deepEqual(s72Invalid.map((f) => f.path), ["colors.badDtcg.$value"], `S-72: valid oklch object passes, invalid colorSpace fails on $value not .colorSpace: ${JSON.stringify(s72Invalid)}`);

      // S-72b: a palette role named `components` (a color string) keeps its group a group of roles; only a
      // components array marks a DTCG color, so a malformed DTCG object without colorSpace is still flagged.
      const s72bPath = join(scratch, "s72b-components-role-DESIGN.md");
      writeFileSync(
        s72bPath,
        [
          "---",
          "colors:",
          '  primary: "#14243D"',
          '  background: "#F7F8FA"',
          '  foreground: "#0F1B2D"',
          "  dark:",
          '    primary: "#E6ECF5"',
          '    background: "#0A111D"',
          '    foreground: "#E9EEF6"',
          '    components: "#123456"',
          "  noSpace:",
          '    $type: "color"',
          "    $value:",
          "      components: [0.55, 0.2, 260]",
          "  hexComp:",
          '    $type: "color"',
          "    $value:",
          '      components: "#123456"',
          "  strComp:",
          '    $type: "color"',
          "    $value:",
          '      components: "0.55 0.2 260"',
          "  uComp:",
          "    value:",
          '      components: "#123456"',
          "  value:",
          '    background: "#000000"',
          '    foreground: "#EEEEEE"',
          '    components: "#DDDDDD"',
          "---",
          "# Components Role",
          "",
        ].join("\n")
      );
      const s72bAudit = auditDesignMd(s72bPath);
      const s72bInvalid = s72bAudit.findings.filter((f) => f.ruleId === "dsaf/design-md-invalid-color").map((f) => f.path);
      assert.ok(!s72bInvalid.includes("colors.dark"), `S-72b: a components role must not turn colors.dark into one DTCG color: ${JSON.stringify(s72bInvalid)}`);
      assert.ok(s72bInvalid.includes("colors.noSpace.$value"), `S-72b control: a components array without colorSpace is still an invalid DTCG color: ${JSON.stringify(s72bInvalid)}`);
      // Under $value a map is always a color value, so a non-array components is a malformed color, not a role.
      for (const at of ["hexComp.$value", "strComp.$value", "uComp.value"]) {
        assert.ok(s72bInvalid.includes(`colors.${at}`), `S-72b: ${at} is reported as one invalid color: ${JSON.stringify(s72bInvalid)}`);
        assert.ok(!s72bInvalid.some((p) => p.startsWith(`colors.${at}.`)), `S-72b: ${at} is not walked as a group: ${JSON.stringify(s72bInvalid)}`);
      }
      // A group of roles that happens to be keyed `value` is still a group, in the audit and the export alike.
      assert.ok(!s72bInvalid.some((p) => p === "colors.value" || p.startsWith("colors.value.")), `S-72b: colors.value is a group of roles: ${JSON.stringify(s72bInvalid)}`);
      assert.match(exportDesignMd(s72bPath, "css"), /--color-value-background:\s*#000000;/i, "S-72b: the colors.value group is exported as roles");
      // A colors map holding only `value` (plus metadata) is not unwrapped, so colors.value is a group there too.
      const s72cPath = join(scratch, "s72c-root-value-DESIGN.md");
      writeFileSync(
        s72cPath,
        [
          "---",
          "colors:",
          '  description: "palette"',
          "  value:",
          '    primary: "#14243D"',
          '    background: "#F7F8FA"',
          '    foreground: "#0F1B2D"',
          '    components: "#123456"',
          "  $value:",
          '    components: "#111111"',
          "  arrNoSpace:",
          "    components: [0.1, 0.2, 0.3]",
          "---",
          "# Root Value Group",
          "",
        ].join("\n")
      );
      const s72cInvalid = auditDesignMd(s72cPath).findings.filter((f) => f.ruleId === "dsaf/design-md-invalid-color").map((f) => f.path);
      // Under the root, value and $value are groups in the audit as in the export; a components array without
      // colorSpace in group position is still one invalid DTCG color.
      assert.deepEqual(s72cInvalid, ["colors.arrNoSpace"], `S-72c: root value/$value are groups, arrNoSpace is invalid: ${JSON.stringify(s72cInvalid)}`);
      const s72cCss = exportDesignMd(s72cPath, "css");
      assert.match(s72cCss, /--color-value-components:\s*#123456;/i, "S-72c: the root colors.value group is exported as roles");
      assert.match(s72cCss, /components:\s*#111111;/i, "S-72c: the root colors.$value group is exported as roles");
      // isDtcgLeaf: a light palette with a `components` role is a palette, so light/dark parity still runs.
      const s72dPath = join(scratch, "s72d-parity-DESIGN.md");
      writeFileSync(
        s72dPath,
        [
          "---",
          "colors:",
          "  light:",
          '    primary: "#14243D"',
          '    background: "#F7F8FA"',
          '    foreground: "#0F1B2D"',
          '    components: "#123456"',
          "  dark:",
          '    primary: "#E6ECF5"',
          '    background: "#0A111D"',
          "---",
          "# Parity",
          "",
        ].join("\n")
      );
      const s72dMsgs = auditDesignMd(s72dPath).findings.map((f) => f.message).join("\n");
      assert.match(s72dMsgs, /Dark palette missing keys:[^\n]*components/, `S-72d: parity names components as missing from the dark palette:\n${s72dMsgs}`);
      assert.doesNotMatch(exportDesignMd(s72bPath, "css"), /--color-(?:hexcomp|strcomp)-components/, "S-72b: a malformed $value is not exported as a components role");
      assert.ok(
        s72bAudit.contrast.checks.some((c) => c.mode === "dark"),
        `S-72b: the dark roles stay in the contrast palette: ${JSON.stringify(s72bAudit.contrast.checks.map((c) => [c.pair, c.mode]))}`
      );

      // S-72e: pin each group/value decision with one input apiece (an invalid-color list per case: present / absent).
      const s72eBase = ['  primary: "#14243D"', '  background: "#F7F8FA"', '  foreground: "#0F1B2D"'];
      const s72eCases = [
        // value is value position only under an unprefixed DTCG leaf; here brand.value has a sibling, so it is a group.
        { name: "brand-value-group", lines: [...s72eBase, "  brand:", "    value:", '      components: "#111111"', '      x: "#222222"', '    other: "#333333"'], absent: ["colors.brand.value"] },
        // value directly under a colors root of only value is never unwrapped, so it is a group.
        { name: "root-value-only", lines: ["  value:", '    primary: "#14243D"', '    background: "#F7F8FA"', '    components: "#111111"'], absent: ["colors.value"] },
        // a components map or number is not an array: the dark palette stays a group of roles.
        { name: "dark-components-map", lines: [...s72eBase, "  dark:", "    components:", '      primary: "#E6ECF5"', '    background: "#0A111D"'], absent: ["colors.dark", "colors.dark.components"], exported: "#E6ECF5" },
        { name: "dark-components-number", lines: [...s72eBase, "  dark:", "    components: 4", '    background: "#0A111D"'], absent: ["colors.dark"], present: ["colors.dark.components"] },
      ];
      for (const c of s72eCases) {
        const cPath = join(scratch, `s72e-${c.name}-DESIGN.md`);
        writeFileSync(cPath, ["---", "colors:", ...c.lines, "---", `# ${c.name}`, ""].join("\n"));
        const inv = auditDesignMd(cPath).findings.filter((f) => f.ruleId === "dsaf/design-md-invalid-color").map((f) => f.path);
        for (const p of c.absent) assert.ok(!inv.includes(p), `S-72e ${c.name}: no invalid color at ${p}: ${JSON.stringify(inv)}`);
        for (const p of c.present || []) assert.ok(inv.includes(p), `S-72e ${c.name}: invalid color at ${p}: ${JSON.stringify(inv)}`);
        if (c.exported) assert.match(exportDesignMd(cPath, "css"), new RegExp(c.exported, "i"), `S-72e ${c.name}: the nested role ${c.exported} is exported`);
      }
      // isDtcgLeaf: a dark DTCG color object (colorSpace + components array) is one color, not a palette missing keys.
      const s72ePar = join(scratch, "s72e-parity-object-DESIGN.md");
      writeFileSync(s72ePar, ["---", "colors:", "  light:", '    primary: "#14243D"', '    background: "#F7F8FA"', "  dark:", '    colorSpace: "srgb"', "    components: [0.1, 0.1, 0.1]", "---", "# Parity Object", ""].join("\n"));
      const s72eParMsgs = auditDesignMd(s72ePar).findings.map((f) => f.message).join("\n");
      assert.doesNotMatch(s72eParMsgs, /Dark palette missing keys/, `S-72e: a dark DTCG color object is not a palette for parity:\n${s72eParMsgs}`);

      // R14-tokens-10: one decision on what a node is. In a group a metadata name that holds a design value is a role; it is
      // metadata when it holds prose, in a token, or with a `$`. Nothing but metadata stands next to $value.
      const r14Dm = (name, yaml, body = "# T\n") => {
        const p = join(scratch, `r14-${name}-DESIGN.md`);
        writeFileSync(p, ["---", ...yaml, "---", body].join("\n"));
        const invalid = auditDesignMd(p).findings.filter((f) => f.ruleId === "dsaf/design-md-invalid-color");
        return { p, invalid: invalid.map((f) => f.path), findings: invalid, css: exportDesignMdDetailed(p, "css"), dtcg: exportDesignMdDetailed(p, "dtcg") };
      };
      const r14Meta = r14Dm("meta-roles", [
        "colors:",
        '  description: "Our palette"',
        '  canvas: "#FFFFFF"',
        '  title: "#EEEEEE"',
        '  label: "#zzzzzz"',
        "  role: #112233",
        "  type:",
        '    primary: "#222222"',
        "  extensions:",
        '    vendor: "#010101"',
        "  ink:",
        '    value: "#0F172A"',
        '    label: "#ABCDEF"',
      ]);
      assert.deepEqual(r14Meta.invalid, ["colors.label"], "R14-tokens-10: a bad color under a metadata name in a group is reported");
      assert.match(r14Meta.css.content, /--color-title: #EEEEEE;\n {2}--color-role: #112233;\n {2}--color-type-primary: #222222;\n {2}--color-ink: #0F172A;/);
      assert.doesNotMatch(r14Meta.css.content, /description|vendor|label|ABCDEF/i, "R14-tokens-10 control: prose and a token's metadata are not roles");
      assert.deepEqual(r14Meta.css.skipped.map((s) => s.path), ["colors.label"]);
      const r14TitleContrast = r14Dm("title-contrast", ["typography:", "  title:", "    fontSize: 20px", "colors:", '  canvas: "#FFFFFF"', '  on-surface: "{colors.title}"', '  title: "#EEEEEE"']);
      assert.match(r14TitleContrast.css.content, /--color-title: #EEEEEE;[^]*--typography-title-fontsize: 20px;/, "R14-tokens-10: a typography role named title is exported");
      assert.ok(auditDesignMd(r14TitleContrast.p).contrast.checks.some((c) => c.fgHex === "#eeeeee" && !c.passed), "R14-tokens-10: an alias to it is contrast-checked");

      const r14Stray = r14Dm("stray", ["colors:", '  canvas: "#FFFFFF"', "  on-surface:", '    $value: "#0F172A"', '    title: "Ink"', '    muted: "#EEEEEE"', '  copy: "{colors.on-surface}"']);
      assert.deepEqual(r14Stray.invalid, ["colors.on-surface.muted"], "R14-tokens-10: a role next to $value is reported where it stands, and only there");
      assert.match(r14Stray.findings[0].message, /next to \$value/);
      assert.match(r14Stray.css.content, /--color-on-surface: #0F172A;\n {2}--color-copy: #0F172A;/);
      assert.deepEqual(r14Stray.css.skipped.map((s) => s.path), ["colors.on-surface.muted"]);
      assert.deepEqual(r14Dm("prose-ref", ["colors:", '  description: "Our palette"', '  primary: "{colors.description}"']).invalid, ["colors.primary"], "R14-tokens-10: a reference to prose is not a color");

      // Depth counts groups, for validation and export alike, and a level too deep is reported instead of dropped.
      const nest = (n, leaf) => ["colors:", ...Array.from({ length: n }, (_, i) => `${"  ".repeat(i + 1)}g:`), ...leaf.map((l) => "  ".repeat(n + 1) + l)];
      const deepOk = r14Dm("depth-ok", nest(12, ["$value:", "  $value:", '    $value: "#zzzzzz"']));
      assert.equal(deepOk.invalid.length, 1, "R14-tokens-10: $value levels do not use up the depth");
      const deepBad = r14Dm("depth-over", nest(24, ['ink: "#0F172A"']));
      assert.equal(deepBad.invalid.length, 1);
      assert.equal(deepBad.css.skipped.length, 1);
      assert.match(deepBad.css.skipped[0].reason, /nested deeper than 20 levels/);
      assert.equal(classifyTokenNode(Array.from({ length: 60 }).reduce((v) => ({ value: v }), { a: "#fff" })).kind, "group", "R14-tokens-10: a long value chain is read in linear time");

      // R14-tokens-11: a value the audit rejects is never written; the export says what it left out and exits 1.
      const r14Bad = r14Dm("export-bad", ["colors:", '  canvas: "#FFFFFF"', '  on-surface: "#zzzzzz"', "  dark:", '    canvas: "#12"']);
      assert.doesNotMatch(r14Bad.dtcg.content + r14Bad.css.content, /zzzzzz|#12\b/);
      assert.deepEqual(r14Bad.dtcg.skipped.map((s) => s.path), ["colors.on-surface", "colors.dark.canvas"]);
      const r14Lost = exportDesignMdDetailed('---\ncolors:\n  lost: "{colors.nope}"\n---\n', "dtcg", { markdown: true });
      assert.deepEqual([r14Lost.content.trim(), r14Lost.skipped.map((s) => s.reason)], ["{}", ["a reference that does not resolve"]]);
      // R14-tokens-25: a reference that does not resolve is left out and named in each format and each category; an unsafe value still stops
      const r14Ref = '---\nname: A\ncolors:\n  primary: "#3b82f6"\n  bad: "{colors.missing}"\nspacing: { sm: 8px, x: "{spacing.nope}" }\nrounded: { m: "calc({rounded.nope} * 2)" }\ntypography:\n  body: { fontSize: "{sizes.none}" }\n---\n# A\n';
      for (const format of ["dtcg", "css", "tailwind-v4"]) {
        const { content, skipped } = exportDesignMdDetailed(r14Ref, format, { markdown: true });
        assert.deepEqual(skipped.map((s) => s.path), ["colors.bad", "spacing.x", "rounded.m", "typography.body.fontSize"], `R14-tokens-25: ${format}`);
        assert.ok(content.includes("#3b82f6") && content.includes("8px") && !/nope|none|missing/.test(content), `R14-tokens-25: ${format}: ${content}`);
      }
      assert.throws(() => exportDesignMdDetailed(r14Ref.replace("{spacing.nope}", "{spacing.nope}; } body { color: red"), "css", { markdown: true }), /unsafe CSS delimiters/);
      // R14-runtime-16: the DTCG export gives each value its own type, by the name of the key and by the value, and DSAF accepts it.
      const r14Types = [
        ["typography.h1.fontFamily", "Exo 2", "fontFamily"],
        ["typography.h1.fontSize", "48px", "dimension"],
        ["typography.h1.font-size", "clamp(1rem, 2vw, 3rem)", "dimension"],
        ["typography.h1.fontWeight", "semi-bold", "fontWeight"],
        ["typography.h1.lineHeight", 1.1, "number"],
        ["typography.h1.line-height", "24px", "dimension"],
        ["typography.h1.letterSpacing", "-0.02em", "dimension"],
        ["typography.h1.letter-spacing", "normal", "string"],
        ["typography.h1.fontStyle", "italic", "string"],
        ["typography.h1.textTransform", "uppercase", "string"],
        ["typography.h1.fontFeature", "tnum", "string"],
        ["typography.fontSize.lg", "18px", "dimension"],
        ["typography.family.mono", "JetBrains Mono", "fontFamily"],
        ["typography.fonts.body", "Inter", "fontFamily"],
        ["typography.font-sans", "Inter, system-ui", "fontFamily"],
        ["typography.weights.strong", "Semi Bold", "fontWeight", 600],
        ["typography.weights.plain", "400", "fontWeight", 400],
        ["typography.weight-bold", 700, "fontWeight"],
        ["typography.scale-body", "1rem", "dimension"],
        ["typography.leading-tight", "1.2", "number", 1.2],
        ["typography.tracking-none", 0, "dimension", "0"],
        ["spacing.sm", "8px", "dimension"],
        ["spacing.columns", 12, "number"],
        ["spacing.auto", "auto", "string"],
        ["rounded.none", 0, "dimension", "0"],
        ["rounded.full", "9999px", "dimension"],
      ];
      const r14TypesTree = {};
      for (const [path, value] of r14Types) {
        const segs = path.split(".");
        const leaf = segs.pop();
        segs.reduce((node, seg) => (node[seg] ??= {}), r14TypesTree)[leaf] = value;
      }
      const r14TypesMd = `---\nname: T\ntypography: ${JSON.stringify(r14TypesTree.typography)}\nspacing: ${JSON.stringify(r14TypesTree.spacing)}\nrounded: ${JSON.stringify(r14TypesTree.rounded)}\n---\n# T\n`;
      const r14TypesOut = JSON.parse(exportDesignMd(r14TypesMd, "dtcg", { markdown: true }));
      for (const [path, value, $type, $value = value] of r14Types) {
        const got = path.replace("rounded", "radius").split(".").reduce((node, seg) => node?.[seg], r14TypesOut);
        assert.deepEqual(got, { $type, $value }, `R14-runtime-16: ${path}`);
      }
      const r14TypesCheck = validateDtcgTokens(r14TypesOut);
      assert.deepEqual([r14TypesCheck.blockingIssues, r14TypesCheck.valueIssues, r14TypesCheck.missingTypeIssues], [[], [], []], "R14-runtime-16: the export is valid");
      for (const format of ["css", "tailwind-v4"]) {
        const r14TypesCss = exportDesignMd(r14TypesMd, format, { markdown: true });
        for (const decl of ['h1-fontfamily: "Exo 2"', "h1-fontweight: 600", "weights-strong: 600", "weights-plain: 400", "family-mono: JetBrains Mono", "font-sans: Inter, system-ui"]) {
          assert.ok(r14TypesCss.includes(`${decl};`), `R14-runtime-16: ${decl} in ${format}:\n${r14TypesCss}`);
        }
      }
      const r14BadCli = spawnSync(process.execPath, [selfScript, "export", r14Bad.p, "--format", "dtcg"], { encoding: "utf8" });
      assert.equal(r14BadCli.status, 1);
      assert.match(r14BadCli.stderr, /not exported: colors\.on-surface = #zzzzzz/);
      assert.equal(JSON.parse(r14BadCli.stdout).color.canvas.$value, "#FFFFFF");

      // R14-tokens-16: what the export leaves out, the audit reports: a list or a null is not a color.
      const r14List = r14Dm("list", ["colors:", '  primary: ["#1d4ed8", "#111111"]', "  accent: null", '  ink: "#111111"', "components:", "  button:", '    backgroundColor: ["#1d4ed8"]', '    fonts: ["Inter"]']);
      assert.deepEqual(r14List.css.skipped.map((s) => s.path), ["colors.primary", "colors.accent"]);
      assert.deepEqual(r14List.invalid, ["colors.primary", "colors.accent", "components.button.backgroundColor"], "R14-tokens-16");
      const r14ListMsgs = auditDesignMd(r14List.p).findings.filter((f) => f.ruleId === "dsaf/design-md-invalid-color").map((f) => f.message);
      assert.match(r14ListMsgs[0], /'colors\.primary': \["#1d4ed8", "#111111"\] \(a list is not a color;/);
      assert.match(r14ListMsgs[1], /'colors\.accent': null \(it has no value\)/);

      // R14-tokens-12: only a title that opens with a canonical subject is a canonical section, and the frontmatter keeps
      // its own terminator.
      const r14Order = ["---", "name: X", "...", "# X", "", "## Overview", "o", "", "## Spacing", "s", "", "## Discolored print proofs", "d", "", "## 🎨 Typography", "t", "", "## Webcomponents release notes", "w", ""].join("\n");
      assert.equal(
        fixSectionOrder(r14Order),
        ["---", "name: X", "...", "# X", "", "## Overview", "o", "", "## 🎨 Typography", "t", "", "## Webcomponents release notes", "w", "", "## Spacing", "s", "", "## Discolored print proofs", "d", ""].join("\n"),
        "R14-tokens-12: custom sections travel with the section before them"
      );

      // R14-tokens-2: DESIGN.md contrast measures a wide-gamut color by its luminance, not by its clipped hex.
      const r14Wide = r14Dm("wide", ["colors:", '  canvas: "#ffffff"', '  ink: "color(display-p3 0 0.533 0)"']);
      assert.equal(auditDesignMd(r14Wide.p).contrast.checks.find((c) => c.pair === "body-ink-on-canvas").wcagRatio, contrastRatio(parseCssColorToRgba("color(display-p3 0 0.533 0)"), [255, 255, 255]));

      // S-73: diffDesignMd regression parity with auditDesignMd.passed (blocking floor vs experimental floor)
      const s73ExpPath = join(scratch, "s73-exp-DESIGN.md");
      const s73BlkPath = join(scratch, "s73-blk-DESIGN.md");
      const s73CleanPath = join(scratch, "s73-clean-DESIGN.md");
      writeFileSync(s73CleanPath, '---\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n  primary: "#1d4ed8"\n---\n# Clean\n');
      writeFileSync(s73ExpPath, '---\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n  primary: "#1d4ed8"\n  bad: "notacolor"\n---\n# Exp\n');
      writeFileSync(s73BlkPath, '---\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n  primary: "#1d4ed8"\n---\n# Blk\n\n[Broken](nope.md)\n');
      const s73RegDiff = diffDesignMd(s73ExpPath, s73BlkPath);
      assert.equal(s73RegDiff.findingsDelta.floorDelta, 0);
      assert.equal(s73RegDiff.regression, true, "S-73: replacing experimental floor with blocking floor must set regression=true");
      assert.equal(s73RegDiff.passed, false);
      const s73NonRegDiff = diffDesignMd(s73CleanPath, s73ExpPath);
      assert.equal(s73NonRegDiff.regression, false, "S-73 clean control: adding experimental invalid-color must not set regression=true");
      assert.equal(s73NonRegDiff.passed, true);

      // S-74: Schema B Primary Container & dark_canvas snake_case handling
      const s74CleanPath = join(scratch, "s74-clean-DESIGN.md");
      writeFileSync(
        s74CleanPath,
        [
          "# Schema B Roles",
          "",
          "## 1. Color Palette",
          "| Role | Hex |",
          "|---|---|",
          "| Primary Container | #DBEAFE |",
          "| Primary Border | #93C5FD |",
          "| Primary Bg | #EFF6FF |",
          "| Primary Surface | #EFF6FF |",
          "| Primary | #1D4ED8 |",
          "| On Primary | #FFFFFF |",
          "| Canvas | #FFFFFF |",
          "| Surface | #F8FAFC |",
          "| Ink | #0F172A |",
          "| dark_primary_container | #1E3A8A |",
          "| dark_canvas | #0B1120 |",
          "| dark_ink | #F8FAFC |",
          "| dark_primary | #60A5FA |",
          "| dark_on_primary | #0B1120 |",
          "",
        ].join("\n")
      );
      const s74Parsed = parseDesignMd(readFileSync(s74CleanPath, "utf8"));
      assert.equal(s74Parsed.colors.primary, "#1D4ED8", "S-74: Primary Container must not steal primary");
      assert.equal(s74Parsed.colors.canvas, "#FFFFFF", "S-74: Primary Bg must not steal canvas");
      assert.equal(s74Parsed.colors.surface, "#F8FAFC", "S-74: Primary Surface must not steal surface");
      assert.equal(s74Parsed.colors.dark.canvas, "#0B1120", "S-74: dark_canvas must map to colors.dark.canvas");
      assert.equal(s74Parsed.colors.dark["on-primary"], "#0B1120", "S-74: dark_on_primary must map to colors.dark.on-primary");
      const s74Audit = auditDesignMd(s74CleanPath);
      assert.equal(s74Audit.passed, true, `S-74 clean control: ${JSON.stringify(s74Audit.findings)}`);
      assert.ok(s74Audit.contrast.checks.some((c) => c.mode === "dark" && c.fgKey === "dark.ink" && c.bgKey === "dark.canvas"));

      const s74FailPath = join(scratch, "s74-fail-DESIGN.md");
      writeFileSync(
        s74FailPath,
        "# Schema B Fail\n\n## 1. Color Palette\n| Role | Hex |\n|---|---|\n| dark_canvas | #0B1120 |\n| dark_ink | #334155 |\n| Primary | #DBEAFE |\n| On Primary | #FFFFFF |\n"
      );
      const s74FailAudit = auditDesignMd(s74FailPath);
      assert.equal(s74FailAudit.passed, false, "S-74 failing control: low-contrast dark_ink & Primary must still fail");
      assert.ok(s74FailAudit.contrast.failingPairs.some((p) => p.mode === "dark"));

      // S-75: YAML 0-indent sequences, sequence sibling keys, and block scalars inside sequence items
      const s75Yaml = [
        "---",
        "name: S75",
        "omitted:",
        "- motion",
        "- rtl",
        "colors:",
        '  canvas: "#ffffff"',
        '  ink: "#0f172a"',
        '  primary: "#1d4ed8"',
        "description: |",
        "    line1",
        "  notChild",
        "components:",
        "  items:",
        "    - a:",
        "      b: 2",
        "    - a:",
        "        nested: 1",
        "      b: 3",
        "    - desc: |",
        "        hello",
        "      other: world",
        "    - tags:",
        "      - x",
        "      - y",
        "      other: done",
        "---",
        "# S75",
        "",
      ].join("\n");
      const s75Parsed = parseDesignMd(s75Yaml);
      assert.deepEqual(s75Parsed.rawFrontmatter.omitted, ["motion", "rtl"], "S-75: 0-indent sequence must parse");
      assert.equal(s75Parsed.rawFrontmatter.description, "line1", "S-75: block scalar must stop when lIndent < blockIndent");
      assert.deepEqual(
        s75Parsed.rawFrontmatter.components.items,
        [
          { a: {}, b: 2 },
          { a: { nested: 1 }, b: 3 },
          { desc: "hello", other: "world" },
          { tags: ["x", "y"], other: "done" },
        ],
        "S-75: sequence sibling keys and block scalars must parse accurately"
      );

      // S-76: multi-backtick code spans, balanced parens, dark-only DTCG export, light-dark/Array dark parity, exact omitted matching
      const s76Dir = join(scratch, "s76-dir");
      mkdirSync(s76Dir, { recursive: true });
      writeFileSync(join(s76Dir, "doc_(v1).md"), "# Doc v1\n");
      writeFileSync(
        join(s76Dir, "DESIGN.md"),
        [
          "---",
          "omitted:",
          '  - "a"',
          "colors:",
          '  canvas: "#ffffff"',
          '  ink: "#0f172a"',
          '  primary: "#1d4ed8"',
          '  ld: "light-dark(#ffffff, #0b1120)"',
          "  dark:",
          '    canvas: "#0b1120"',
          '    ink: "#f8fafc"',
          '    primary: "#60a5fa"',
          "---",
          "# S76",
          "",
          "Ignore ``[fake](nope.md)`` and ```[fake2 `x`](nope2.md)```, check [Valid](doc_(v1).md) and [Titled](doc_(v1).md \"Doc (v1)\").",
          "",
        ].join("\n")
      );
      const s76Audit = auditDesignMd(s76Dir, { rootDir: s76Dir });
      assert.equal(s76Audit.externalRefs.brokenCount, 0, `S-76(1): multi-backtick & balanced parens must not fail: ${JSON.stringify(s76Audit.externalRefs.errors)}`);
      assert.equal(s76Audit.completeness.checks.lightDarkParity.passed, true, `S-76(3): light-dark() token must not fail dark parity: ${s76Audit.completeness.checks.lightDarkParity.detail}`);
      assert.equal(s76Audit.completeness.omittedCount, 0, 'S-76(4): omitted: ["a"] must not match unrelated checks by substring');

      const s76BrokenDir = join(scratch, "s76-broken");
      mkdirSync(s76BrokenDir, { recursive: true });
      writeFileSync(
        join(s76BrokenDir, "DESIGN.md"),
        '---\nomitted:\n  - motion\n  - photography-geometry\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n  primary: "#1d4ed8"\n  dark:\n    - "#0b1120"\n---\n# Broken\n\nReal [Missing](missing_(v1).md) and `unclosed [AlsoMissing](nope2.md)\n'
      );
      const s76BrokenAudit = auditDesignMd(s76BrokenDir, { rootDir: s76BrokenDir });
      assert.equal(s76BrokenAudit.externalRefs.brokenCount, 2, "S-76(1) failing control: real broken paren link & unclosed backtick link must still be flagged");
      assert.equal(s76BrokenAudit.completeness.omittedCount, 2, "S-76(4) clean control: motion & photography-geometry match exact ids/aliases");
      assert.equal(s76BrokenAudit.completeness.checks.lightDarkParity.passed, true, "S-76(3): array colors.dark must be guarded");

      const s76ParityFail = parseDesignMd('---\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n  dark:\n    canvas: "#0b1120"\n---\n# Parity Fail\n');
      const s76ParityAudit = auditDesignMd(
        (() => {
          const p = join(scratch, "s76-parity-fail.md");
          writeFileSync(p, '---\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n  dark:\n    canvas: "#0b1120"\n---\n# Parity Fail\n');
          return p;
        })()
      );
      assert.ok(s76ParityFail && s76ParityAudit.completeness.checks.lightDarkParity.passed === false, "S-76(3) failing control: missing dark.ink must fail lightDarkParity");
      assert.match(s76ParityAudit.completeness.checks.lightDarkParity.detail, /\bink\b/);

      const s76DarkOnlyDtcg = JSON.parse(
        exportDesignMd('---\ncolors:\n  dark:\n    canvas: "#0b1120"\n    primary: "#60a5fa"\n---\n# Dark Only\n', "dtcg", { markdown: true })
      );
      assert.equal(s76DarkOnlyDtcg.color.canvas.$value, "#0b1120", "S-76(2): dark-only DTCG export must not return {}");
      assert.equal(s76DarkOnlyDtcg.color.canvas.$extensions.mode.dark, "#0b1120");
      const s76MixedDtcg = JSON.parse(
        exportDesignMd('---\ncolors:\n  canvas: "#ffffff"\n  dark:\n    canvas: "#0b1120"\n    scrim: "#000000cc"\n---\n# Mixed\n', "dtcg", { markdown: true })
      );
      assert.equal(s76MixedDtcg.color.canvas.$value, "#ffffff");
      assert.equal(s76MixedDtcg.color.canvas.$extensions.mode.dark, "#0b1120");
      assert.equal(s76MixedDtcg.color.scrim.$value, "#000000cc", "S-76(2): dark-only extra token must be exported in DTCG");
      assert.equal(s76MixedDtcg.color.scrim.$extensions.mode.dark, "#000000cc");
    }

    // Round 2 Audit Fixes: S2-20 (.mdown external ref validation) & S2-25 (CLI stderr escaping)
    {
      const dmCliPath = fileURLToPath(DESIGN_MD_MODULE_URL);
      const s220Dir = join(scratch, "s220-mdown");
      mkdirSync(s220Dir, { recursive: true });
      writeFileSync(join(s220Dir, "guide.mdown"), "# Guide Section\n\nSee [Broken](nope.md).\n");
      writeFileSync(
        join(s220Dir, "DESIGN.md"),
        '---\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n---\n# S2-20\n\nRead [Guide](guide.mdown#missing-anchor).\n'
      );
      const s220Fail = auditDesignMd(s220Dir, { rootDir: s220Dir });
      assert.equal(s220Fail.externalRefs.brokenCount, 2, `S2-20: must catch missing .mdown anchor and transitive broken link inside .mdown: ${JSON.stringify(s220Fail.externalRefs.errors)}`);

      const s220CleanDir = join(scratch, "s220-mdown-clean");
      mkdirSync(s220CleanDir, { recursive: true });
      writeFileSync(join(s220CleanDir, "ok.md"), "# OK\n");
      writeFileSync(join(s220CleanDir, "guide.mdown"), "# Guide Section\n\nSee [Ok](ok.md).\n");
      writeFileSync(
        join(s220CleanDir, "DESIGN.md"),
        '---\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n---\n# S2-20 Clean\n\nRead [Guide](guide.mdown#guide-section).\n'
      );
      const s220Clean = auditDesignMd(s220CleanDir, { rootDir: s220CleanDir });
      assert.equal(s220Clean.externalRefs.brokenCount, 0, `S2-20 control: valid .mdown anchor and transitive link must pass: ${JSON.stringify(s220Clean.externalRefs.errors)}`);

      const inj = "bad\x1b[31mRED\n::error::pwn";
      const validDm = join(s220CleanDir, "DESIGN.md");
      for (const args of [
        [validDm, "extra-" + inj],
        [validDm, "--out=--" + inj],
        [join(scratch, "missing-" + inj + ".md")],
      ]) {
        const r = spawnSync(process.execPath, [dmCliPath, ...args], { encoding: "utf8" });
        assert.equal(r.status, 2, `S2-25: expected exit 2 for ${JSON.stringify(args)}, got ${r.status}`);
        assert.equal(r.stderr.includes("\x1b"), false, `S2-25: raw ESC in stderr: ${r.stderr}`);
        assert.equal(r.stderr.includes("\n::error::"), false, `S2-25: raw newline injection in stderr: ${r.stderr}`);
        assert.match(r.stderr, /\\x1b\[31m/);
      }
      const s225Ok = spawnSync(process.execPath, [dmCliPath, validDm, "--spec-only", "--json"], { encoding: "utf8" });
      assert.equal(s225Ok.status, 0, `S2-25 control: valid CLI invocation must succeed: ${s225Ok.stderr}`);
    }

    // Round 3 Audit Fixes: S3-15 (UTF-16 LE/BE BOM decoding in readDesignMdBounded and validateExternalRefs)
    {
      const dmCliPath = fileURLToPath(DESIGN_MD_MODULE_URL);
      const s315Dir = join(scratch, "s315-utf16");
      mkdirSync(s315Dir, { recursive: true });
      const toUtf16BeBom = (str) => {
        const le = Buffer.from(str, "utf16le");
        le.swap16();
        return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
      };
      const dmBody = [
        "---",
        "colors:",
        '  canvas: "#888888"',
        '  ink: "#777777"',
        "---",
        "# S3-15",
        "",
        "Read [Guide](guide.md#missing-anchor).",
        "",
      ].join("\n");
      writeFileSync(join(s315Dir, "DESIGN.md"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(dmBody, "utf16le")]));
      writeFileSync(join(s315Dir, "guide.md"), toUtf16BeBom("# Real Section\n\nAll good.\n"));

      const s315Audit = auditDesignMd(s315Dir, { rootDir: s315Dir });
      assert.equal(s315Audit.hasFrontmatter, true, "S3-15: UTF-16 LE BOM DESIGN.md must parse YAML frontmatter");
      assert.equal(s315Audit.passed, false, "S3-15: failing contrast in UTF-16 LE BOM DESIGN.md must fail");
      assert.equal(s315Audit.findings.some((f) => f.ruleId === "dsaf/design-md-contrast-fail"), true);
      assert.equal(s315Audit.externalRefs.brokenCount, 1, "S3-15: missing anchor in UTF-16 BE BOM guide.md must be flagged");

      const s315ExpCli = spawnSync(process.execPath, [dmCliPath, "export", join(s315Dir, "DESIGN.md"), "--format", "dtcg"], { encoding: "utf8" });
      assert.equal(s315ExpCli.status, 0, `S3-15: export on UTF-16 LE BOM DESIGN.md must succeed: ${s315ExpCli.stderr}`);
      assert.equal(JSON.parse(s315ExpCli.stdout).color?.ink?.$value, "#777777");

      // Clean control: valid anchor in UTF-16 BE BOM guide.md passes externalRefs
      const dmCleanBody = dmBody.replace("guide.md#missing-anchor", "guide.md#real-section").replace("#888888", "#ffffff").replace("#777777", "#0f172a");
      writeFileSync(join(s315Dir, "DESIGN.md"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(dmCleanBody, "utf16le")]));
      const s315Clean = auditDesignMd(s315Dir, { rootDir: s315Dir });
      assert.equal(s315Clean.externalRefs.brokenCount, 0, "S3-15 control: valid anchor in UTF-16 BE BOM guide.md must pass");
      assert.equal(s315Clean.passed, true);
    }

    // Round 4 Audit Fix: S4-17 (displayFile canonicalizes opts.rootDir & fileAbs across symlinks)
    {
      const s417Real = join(scratch, "s417-real");
      const s417Sym = join(scratch, "s417-sym");
      const s417Out = join(scratch, "s417-outside");
      mkdirSync(join(s417Real, "docs"), { recursive: true });
      mkdirSync(s417Out, { recursive: true });
      const dmRoot = join(s417Real, "DESIGN.md");
      const dmNested = join(s417Real, "docs/DESIGN.md");
      const dmBody = '---\ncolors:\n  canvas: "#888888"\n  ink: "#777777"\n---\n# S4-17\n';
      writeFileSync(dmRoot, dmBody);
      writeFileSync(dmNested, dmBody);
      writeFileSync(join(s417Out, "DESIGN.md"), dmBody);

      if (trySymlink(resolve(s417Real), s417Sym, "dir")) {
        const resRoot = auditDesignMd(dmRoot, { rootDir: s417Sym });
        assert.equal(resRoot.file, "DESIGN.md", "S4-17: symlinked rootDir must emit canonical relative 'DESIGN.md'");
        assert.equal(resRoot.findings[0]?.file, "DESIGN.md");
        const resNested = auditDesignMd(dmNested, { rootDir: s417Sym });
        assert.equal(resNested.file, "docs/DESIGN.md", "S4-17 control: nested DESIGN.md under symlinked rootDir emits 'docs/DESIGN.md'");
        assert.throws(
          () => auditDesignMd(join(s417Out, "DESIGN.md"), { rootDir: s417Sym }),
          /Refusing DESIGN\.md outside workspace root/,
          "S4-17 control: escaping DESIGN.md outside symlinked rootDir still refused"
        );
      }
    }

    // Round 8 Audit Fixes: S8-13 (O(N) collectMultilineFlow), S8-14 (outer fence guard), S8-15 (DTCG/object color leaves)
    {
      // S8-13: O(N) multiline YAML flow list scaling (N=8000 < 5000ms)
      const flowItems = Array.from({ length: 8000 }, (_, i) => `  "v${i}"`).join(",\n");
      const flowMd = `---\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n  primary: "#1d4ed8"\ntokens: [\n${flowItems}\n]\n---\n# Flow Perf\n`;
      const tFlow0 = performance.now();
      const flowParsed = parseDesignMd(flowMd);
      const flowMs = performance.now() - tFlow0;
      assert.equal(flowParsed.frontmatter.tokens.length, 8000, "S8-13: multiline flow list must parse all 8000 items");
      assert.equal(flowParsed.frontmatter.tokens[7999], "v7999");
      assert.ok(flowMs < budgetMs(5000), `S8-13: N=8000 multiline YAML flow list must parse in <5000ms (got ${flowMs.toFixed(1)}ms)`);

      // S8-14: nested ```yaml inside outer ````markdown / ~~~markdown fences must be ignored
      const nestedFencePath = join(scratch, "s814-nested-fence-DESIGN.md");
      writeFileSync(
        nestedFencePath,
        [
          "---",
          'colors:',
          '  canvas: "#ffffff"',
          '  ink: "#0f172a"',
          '  primary: "#1d4ed8"',
          "---",
          "# Outer Fence Guard",
          "",
          "````markdown",
          "```yaml",
          "colors:",
          '  ink: "#eeeeee"',
          "```",
          "````",
          "",
          "~~~text",
          "```yaml",
          "colors:",
          '  ink: "#dddddd"',
          "```",
          "~~~",
          "",
        ].join("\n")
      );
      const s814Parsed = parseDesignMd(readFileSync(nestedFencePath, "utf8"));
      assert.equal(s814Parsed.interleavedYamlCount, 0, "S8-14: nested ```yaml inside outer code fences must be ignored");
      assert.equal(s814Parsed.colors.ink, "#0f172a");
      const s814Audit = auditDesignMd(nestedFencePath, { specOnly: true });
      assert.equal(s814Audit.contrast.wcagFailures, 0, "S8-14: ignored nested fence must not trigger contrast failure");
      // Positive control: top-level interleaved ```yaml after outer fence still parses
      const s814Top = parseDesignMd(readFileSync(nestedFencePath, "utf8") + "\n## Colors\n```yaml\nsecondary: \"#334155\"\n```\n");
      assert.equal(s814Top.interleavedYamlCount, 1, "S8-14 control: top-level ```yaml after outer fence still parses");
      assert.equal(s814Top.colors.secondary, "#334155");

      // S8-15: DTCG { $type, $value } & { value } color leaves unwrap cleanly and skip COLOR_META_KEY_RE metadata
      const dtcgLeavesPath = join(scratch, "s815-dtcg-leaves-DESIGN.md");
      writeFileSync(
        dtcgLeavesPath,
        [
          "---",
          "colors:",
          '  $type: "color"',
          "  canvas:",
          '    $type: "color"',
          '    $value: "#ffffff"',
          '    $description: "Page background"',
          "  surface:",
          '    type: "color"',
          '    value: "#f8fafc"',
          '    description: "Surface card"',
          "  ink:",
          '    $type: "color"',
          '    $value: "#0f172a"',
          "  primary:",
          '    $type: "color"',
          '    $value: "#1d4ed8"',
          "    $extensions:",
          "      com.example:",
          "        role: brand",
          "  dark:",
          "    canvas:",
          '      $type: "color"',
          '      $value: "#0b1120"',
          "    surface:",
          '      type: "color"',
          '      value: "#111827"',
          "    ink:",
          '      $type: "color"',
          '      $value: "#f8fafc"',
          "    primary:",
          '      $type: "color"',
          '      $value: "#60a5fa"',
          "spacing:",
          "  md:",
          '    $type: "dimension"',
          '    $value: "16px"',
          '    $description: "Medium spacing"',
          "---",
          "# DTCG Leaf Tokens",
          "",
        ].join("\n")
      );
      const s815Audit = auditDesignMd(dtcgLeavesPath, { specOnly: true });
      assert.ok(s815Audit.contrast.pairsEvaluated >= 2, `S8-15: DTCG color leaves must evaluate contrast pairs: ${JSON.stringify(s815Audit.contrast)}`);
      assert.equal(s815Audit.contrast.wcagFailures, 0);
      assert.equal(s815Audit.findings.some((f) => f.ruleId === "dsaf/design-md-missing-primary"), false, "S8-15: primary DTCG object must satisfy missing-primary");
      assert.equal(s815Audit.orphanTokens.length, 0, `S8-15: DTCG metadata/values must not produce false orphans: ${JSON.stringify(s815Audit.orphanTokens)}`);
      const s815Css = exportDesignMd(dtcgLeavesPath, "css");
      assert.match(s815Css, /--color-canvas:\s*#ffffff;/);
      assert.match(s815Css, /--color-primary:\s*#1d4ed8;/);
      assert.match(s815Css, /--spacing-md:\s*16px;/);
      assert.equal(/--type:|--value:|--description:|--extensions-/.test(s815Css), false, `S8-15: metadata keys must not leak into CSS export:\n${s815Css}`);
      const s815Dtcg = JSON.parse(exportDesignMd(dtcgLeavesPath, "dtcg"));
      assert.equal(s815Dtcg.color?.canvas?.$value, "#ffffff");
      assert.equal(s815Dtcg.color?.canvas?.$extensions?.mode?.dark, "#0b1120");
      assert.equal(s815Dtcg.spacing?.md?.$value, "16px");
      assert.equal(s815Dtcg.color?.canvas?.$type, "color");
      assert.equal(Object.hasOwn(s815Dtcg.color || {}, "$type"), false);

      // S8-15 failing controls: failing contrast and unused DTCG leaf still reported on unwrapped token
      const s815FailPath = join(scratch, "s815-dtcg-fail-DESIGN.md");
      writeFileSync(
        s815FailPath,
        [
          "---",
          "colors:",
          "  canvas:",
          '    $type: "color"',
          '    $value: "#ffffff"',
          "  ink:",
          '    $type: "color"',
          '    $value: "#eeeeee"',
          "  unused-accent:",
          '    $type: "color"',
          '    $value: "#14b8a6"',
          "---",
          "# DTCG Fail Control",
          "",
        ].join("\n")
      );
      const s815Fail = auditDesignMd(s815FailPath, { specOnly: true });
      assert.ok(s815Fail.contrast.wcagFailures >= 1, "S8-15 control: failing DTCG contrast pair must fail");
      assert.ok(s815Fail.findings.some((f) => f.ruleId === "dsaf/design-md-missing-primary"), "S8-15 control: missing primary still flagged");
      assert.deepEqual(s815Fail.orphanTokens.map((o) => o.key), ["unused-accent"], "S8-15 control: single orphan on unused DTCG leaf (not .$type/.$value)");
    }

    // Round 9 Audit Fixes: S9-01, S9-10, S9-11, S9-12, S9-18, S9-19, S9-20
    {
      // S9-01: dtcgColorObjectToCssString preserves alpha < 1 even when hex fallback is present
      const s901FailPath = join(scratch, "s901-alpha-hex-DESIGN.md");
      writeFileSync(
        s901FailPath,
        [
          "---",
          "colors:",
          "  canvas:",
          '    $type: "color"',
          '    $value: "#ffffff"',
          "  ink:",
          '    $type: "color"',
          "    $value:",
          '      colorSpace: "srgb"',
          "      components: [0, 0, 0]",
          "      alpha: 0.2",
          '      hex: "#000000"',
          "  primary:",
          '    $type: "color"',
          '    $value: "#1d4ed8"',
          "---",
          "# S9-01 Alpha Hex",
          "",
        ].join("\n")
      );
      const s901FailAudit = auditDesignMd(s901FailPath, { specOnly: true });
      assert.ok(
        s901FailAudit.findings.some((f) => f.ruleId === "dsaf/design-md-contrast-fail" && f.pair === "body-ink-on-canvas"),
        `S9-01: alpha 0.2 with hex #000000 must fail WCAG contrast on #ffffff: ${JSON.stringify(s901FailAudit.contrast.checks)}`
      );
      const s901Css = exportDesignMd(s901FailPath, "css");
      assert.match(s901Css, /--color-ink:\s*color\(srgb 0 0 0 \/ 0\.2\);/, `S9-01: CSS export must preserve alpha 0.2:\n${s901Css}`);
      const s901Dtcg = JSON.parse(exportDesignMd(s901FailPath, "dtcg"));
      assert.equal(s901Dtcg.color?.ink?.$value, "color(srgb 0 0 0 / 0.2)", "S9-01: DTCG export must preserve alpha 0.2");

      const s901PassPath = join(scratch, "s901-opaque-hex-DESIGN.md");
      writeFileSync(
        s901PassPath,
        [
          "---",
          "colors:",
          '  canvas: "#ffffff"',
          "  ink:",
          '    $type: "color"',
          "    $value:",
          '      colorSpace: "srgb"',
          "      components: [0, 0, 0]",
          "      alpha: 1",
          '      hex: "#000000"',
          "  primary:",
          '    $type: "color"',
          "    $value:",
          '      colorSpace: "srgb"',
          "      components: [0.11, 0.3, 0.85]",
          '      hex: "#1d4ed8"',
          "---",
          "# S9-01 Opaque Control",
          "",
        ].join("\n")
      );
      const s901PassAudit = auditDesignMd(s901PassPath, { specOnly: true });
      assert.equal(s901PassAudit.contrast.wcagFailures, 0, "S9-01 control: alpha=1 / omitted alpha uses opaque hex and passes contrast");
      assert.match(exportDesignMd(s901PassPath, "css"), /--color-ink:\s*#000000;/);
      assert.equal(JSON.parse(exportDesignMd(s901PassPath, "dtcg")).color?.primary?.$value, "#1d4ed8");

      // S9-10: detectInvalidColors unwraps DTCG wrappers in walkComponent and non-colors.* alias targets
      const s910Path = join(scratch, "s910-dtcg-invalid-color-DESIGN.md");
      writeFileSync(
        s910Path,
        [
          "---",
          "brand:",
          "  bad:",
          '    $type: "color"',
          '    $value: "not-a-color"',
          "  good:",
          '    $type: "color"',
          '    $value: "#1d4ed8"',
          "colors:",
          '  canvas: "#ffffff"',
          '  ink: "#0f172a"',
          '  primary: "#1d4ed8"',
          '  bad-alias: "{brand.bad}"',
          '  good-alias: "{brand.good}"',
          "components:",
          "  btn:",
          "    background:",
          '      $type: "color"',
          '      $value: "not-a-color"',
          "    color:",
          '      $type: "color"',
          '      $value: "#ffffff"',
          "  good-btn:",
          "    background:",
          '      $type: "color"',
          '      $value: "{colors.primary}"',
          "    color:",
          '      $type: "color"',
          '      $value: "#ffffff"',
          "---",
          "# S9-10 DTCG Invalid Color",
          "",
        ].join("\n")
      );
      const s910Invalid = auditDesignMd(s910Path, { specOnly: true })
        .findings.filter((f) => f.ruleId === "dsaf/design-md-invalid-color")
        .map((f) => f.path)
        .sort();
      assert.deepEqual(
        s910Invalid,
        ["colors.bad-alias", "components.btn.background"],
        `S9-10: must detect DTCG-wrapped invalid component colors and non-colors alias targets (clean controls excluded): ${JSON.stringify(s910Invalid)}`
      );

      // S9-11: unwrapDtcgLeaf preserves W3C DTCG 2025.10 dimension { value, unit } objects across CSS & DTCG exports
      const s911Path = join(scratch, "s911-dim-unit-DESIGN.md");
      writeFileSync(
        s911Path,
        [
          "---",
          "colors:",
          '  canvas: "#ffffff"',
          '  ink: "#0f172a"',
          '  primary: "#1d4ed8"',
          "spacing:",
          "  sm:",
          '    $type: "dimension"',
          '    $value: "8px"',
          "  md:",
          '    $type: "dimension"',
          "    $value:",
          "      value: 16",
          '      unit: "px"',
          "rounded:",
          "  md:",
          '    $type: "dimension"',
          "    $value:",
          "      value: 0.5",
          '      unit: "rem"',
          "typography:",
          "  scale-body:",
          '    $type: "dimension"',
          "    $value:",
          "      value: 1",
          '      unit: "rem"',
          "---",
          "# S9-11 Dimension Unit",
          "",
        ].join("\n")
      );
      const s911Css = exportDesignMd(s911Path, "css");
      assert.match(s911Css, /--spacing-md:\s*16px;/, `S9-11: CSS export must keep dimension unit 'px':\n${s911Css}`);
      assert.match(s911Css, /--radius-md:\s*0\.5rem;/, `S9-11: CSS export must keep dimension unit 'rem':\n${s911Css}`);
      assert.match(s911Css, /--typography-scale-body:\s*1rem;/, `S9-11: typography CSS export must keep dimension unit:\n${s911Css}`);
      assert.match(s911Css, /--spacing-sm:\s*8px;/, "S9-11 control: string dimension still exports cleanly");
      const s911Dtcg = JSON.parse(exportDesignMd(s911Path, "dtcg"));
      assert.deepEqual(s911Dtcg.spacing?.md?.$value, { value: 16, unit: "px" }, "S9-11: DTCG export must preserve { value, unit }");
      assert.deepEqual(s911Dtcg.radius?.md?.$value, { value: 0.5, unit: "rem" }, "S9-11: DTCG radius export must preserve { value, unit }");
      assert.equal(s911Dtcg.spacing?.sm?.$value, "8px", "S9-11 control: string dimension stays string in DTCG export");

      // S9-12: YAML quote boundaries (don't) + multiline quoted flow strings with '#' before comment stripping
      const s912Md = [
        "---",
        'description: it\'s valid # trailing comment',
        "colors:",
        '  canvas: "#ffffff"',
        '  ink: "#0f172a"',
        '  primary: "#1d4ed8"',
        "notes: [",
        "  don't break,",
        '  "line 1',
        '  # kept inside quote", # stripped comment',
        "  # comment between items",
        '  "it\'s fine",',
        '  "after"',
        "]",
        "flowMap: {",
        '  msg: "top',
        '  # inner hash", # trailing',
        "  label: don't fail",
        "}",
        "---",
        "# S9-12 YAML Flow & Quotes",
        "",
      ].join("\n");
      const s912Parsed = parseDesignMd(s912Md);
      assert.equal(s912Parsed.description, "it's valid", "S9-12(a): mid-word apostrophe must not swallow trailing # comment");
      assert.deepEqual(
        s912Parsed.frontmatter.notes,
        ["don't break", "line 1 # kept inside quote", "it's fine", "after"],
        `S9-12: multiline quoted flow '#' and apostrophes must parse cleanly: ${JSON.stringify(s912Parsed.frontmatter.notes)}`
      );
      assert.equal(s912Parsed.frontmatter.flowMap?.msg, "top # inner hash", "S9-12(b): flow map multiline quoted '#' preserved");
      assert.equal(s912Parsed.frontmatter.flowMap?.label, "don't fail", "S9-12(a): flow map mid-word apostrophe preserved");

      // S9-18: evaluateCompleteness does not mistake colors.dark leaf for a dark sub-palette
      const s918LeafPath = join(scratch, "s918-dark-leaf-DESIGN.md");
      writeFileSync(
        s918LeafPath,
        [
          "---",
          "colors:",
          '  canvas: "#ffffff"',
          '  ink: "#0f172a"',
          '  primary: "#1d4ed8"',
          "  dark:",
          '    $type: "color"',
          '    $value: "#0b1120"',
          "---",
          "# S9-18 Dark Leaf",
          "",
        ].join("\n")
      );
      const s918LeafAudit = auditDesignMd(s918LeafPath);
      assert.equal(
        s918LeafAudit.completeness.checks.lightDarkParity.passed,
        true,
        `S9-18: single DTCG leaf colors.dark must not trigger missing dark parity: ${JSON.stringify(s918LeafAudit.completeness.checks.lightDarkParity)}`
      );

      const s918SubPath = join(scratch, "s918-dark-subpalette-DESIGN.md");
      writeFileSync(
        s918SubPath,
        [
          "---",
          "colors:",
          '  canvas: "#ffffff"',
          '  ink: "#0f172a"',
          '  primary: "#1d4ed8"',
          "  dark:",
          "    canvas:",
          '      $type: "color"',
          '      $value: "#0b1120"',
          "---",
          "# S9-18 Dark Subpalette Control",
          "",
        ].join("\n")
      );
      const s918SubAudit = auditDesignMd(s918SubPath);
      assert.equal(
        s918SubAudit.completeness.checks.lightDarkParity.passed,
        false,
        "S9-18 control: incomplete dark sub-palette still fails light/dark parity"
      );

      // S9-19: CommonMark backtick fence rule & strict YAML fence info string
      const s919Md = [
        "# S9-19 Fence Guard",
        "",
        "```inline` code",
        "",
        "```yaml` fake",
        "ink: \"#eeeeee\"",
        "```",
        "",
        "```yaml-example",
        "ink: \"#dddddd\"",
        "```",
        "",
        "## Colors",
        "```yaml",
        'canvas: "#ffffff"',
        'ink: "#0f172a"',
        'primary: "#1d4ed8"',
        "```",
        "",
        "~~~other",
        "```yaml",
        'ink: "#cccccc"',
        "```",
        "~~~",
        "",
      ].join("\n");
      const s919Parsed = parseDesignMd(s919Md);
      assert.equal(s919Parsed.interleavedYamlCount, 1, `S9-19: only the real top-level yaml block must parse: ${s919Parsed.interleavedYamlCount}`);
      assert.equal(s919Parsed.colors.ink, "#0f172a", "S9-19: inline backtick fence must not drop trailing yaml block");
      assert.equal(s919Parsed.colors.primary, "#1d4ed8");

      // S9-20: exportDesignMd & CLI export reject empty --format "" instead of defaulting to dtcg
      assert.throws(
        () => exportDesignMd(schemaAPath, ""),
        /Unsupported DESIGN\.md export format/i,
        'S9-20: exportDesignMd(file, "") must throw unsupported format error'
      );
      const s920EmptyCli = spawnSync(process.execPath, [fileURLToPath(DESIGN_MD_MODULE_URL), "export", schemaAPath, "--format", ""], {
        encoding: "utf8",
      });
      assert.equal(s920EmptyCli.status, 2, `S9-20: CLI export --format "" must exit 2: ${s920EmptyCli.stderr}`);
      assert.match(s920EmptyCli.stderr, /Unsupported DESIGN\.md export format/i);

      assert.doesNotThrow(() => exportDesignMd(schemaAPath, undefined), "S9-20 control: undefined format defaults to dtcg");
      assert.doesNotThrow(() => exportDesignMd(schemaAPath, null), "S9-20 control: null format defaults to dtcg");
      const s920DefaultCli = spawnSync(process.execPath, [fileURLToPath(DESIGN_MD_MODULE_URL), "export", schemaAPath], {
        encoding: "utf8",
      });
      assert.equal(s920DefaultCli.status, 0, `S9-20 control: omitted --format defaults to dtcg: ${s920DefaultCli.stderr}`);
      assert.ok(JSON.parse(s920DefaultCli.stdout).color);

      // Round 10 Audit Fixes: S10-03 (hsl/hwb none%), S10-05 (unprefixed value metadata allowlist), S10-06 (fixSectionOrder inline backtick guard), S10-07 (YAML scalar-start quote boundaries)
      // S10-03: dtcgColorObjectToCssString formats 'none' in hsl/hwb without '%'
      const hslNoneCss = dtcgColorObjectToCssString({ colorSpace: "hsl", components: [220, "none", 45] });
      assert.equal(hslNoneCss, "hsl(220 none 45%)", `S10-03: hsl with none must not emit none%: ${hslNoneCss}`);
      assert.ok(parseCssColorToRgba(hslNoneCss), "S10-03: hsl(220 none 45%) must parse via parseCssColorToRgba");
      const hwbNoneCss = dtcgColorObjectToCssString({ colorSpace: "hwb", components: [120, 10, "none"] });
      assert.equal(hwbNoneCss, "hwb(120 10% none)", `S10-03: hwb with none must not emit none%: ${hwbNoneCss}`);
      assert.ok(parseCssColorToRgba(hwbNoneCss), "S10-03: hwb(120 10% none) must parse via parseCssColorToRgba");
      assert.equal(dtcgColorObjectToCssString({ colorSpace: "hsl", components: [220, 80, 45] }), "hsl(220 80% 45%)", "S10-03 control: numeric hsl still emits %");
      const s1003Path = join(scratch, "s1003-hsl-hwb-none-DESIGN.md");
      writeFileSync(
        s1003Path,
        [
          "---",
          "colors:",
          '  canvas: "#ffffff"',
          '  ink: "#0f172a"',
          "  primary:",
          '    $type: "color"',
          "    $value:",
          '      colorSpace: "hsl"',
          '      components: [220, "none", 45]',
          "  accent:",
          '    $type: "color"',
          "    $value:",
          '      colorSpace: "hwb"',
          '      components: [120, 10, "none"]',
          "---",
          "# S10-03 Color 4 None",
          "",
        ].join("\n")
      );
      const s1003Export = exportDesignMd(s1003Path, "css");
      assert.match(s1003Export, /--color-primary:\s*hsl\(220 none 45%\);/, `S10-03 CSS export:\n${s1003Export}`);
      assert.match(s1003Export, /--color-accent:\s*hwb\(120 10% none\);/, `S10-03 CSS export:\n${s1003Export}`);
      const s1003Audit = auditDesignMd(s1003Path);
      assert.equal(s1003Audit.findings.some((f) => f.ruleId === "dsaf/design-md-invalid-color"), false);

      // S10-05: unprefixed `value` object is only a DTCG leaf when dimension or metadata-only allowlist
      assert.equal(isDtcgLeaf({ value: "#0b1120", canvas: "#0b1120", ink: "#000000" }), false, "S10-05: object with non-meta keys is a group, not a leaf");
      assert.equal(isDtcgLeaf({ value: "#0b1120", description: "Dark surface" }), true, "S10-05 control: unprefixed value + metadata is a leaf");
      const s1005GroupPath = join(scratch, "s1005-dark-group-DESIGN.md");
      writeFileSync(
        s1005GroupPath,
        [
          "---",
          "colors:",
          '  canvas: "#ffffff"',
          '  ink: "#0f172a"',
          '  primary: "#1d4ed8"',
          "  dark:",
          '    value: "#0b1120"',
          '    canvas: "#0b1120"',
          '    ink: "#000000"',
          "---",
          "# S10-05 Unprefixed Value Group",
          "",
        ].join("\n")
      );
      const s1005Audit = auditDesignMd(s1005GroupPath);
      assert.equal(s1005Audit.completeness.checks.lightDarkParity.passed, false, "S10-05: dark group missing primary must fail light-dark parity");
      assert.ok(
        s1005Audit.contrast.failingPairs.some((p) => p.mode === "dark" && p.pair === "body-ink-on-canvas"),
        `S10-05: dark.ink on dark.canvas must fail WCAG contrast: ${JSON.stringify(s1005Audit.contrast)}`
      );
      const s1005Css = exportDesignMd(s1005GroupPath, "css");
      assert.match(s1005Css, /--color-canvas:\s*#0b1120;/, `S10-05: CSS export must preserve dark.canvas:\n${s1005Css}`);
      assert.match(s1005Css, /--color-ink:\s*#000000;/, `S10-05: CSS export must preserve dark.ink:\n${s1005Css}`);

      const s1005LeafPath = join(scratch, "s1005-dark-leaf-DESIGN.md");
      writeFileSync(
        s1005LeafPath,
        [
          "---",
          "colors:",
          '  canvas: "#ffffff"',
          '  ink: "#0f172a"',
          '  primary: "#1d4ed8"',
          "  dark:",
          '    value: "#0b1120"',
          '    description: "Dark backdrop color"',
          "---",
          "# S10-05 Valid Leaf Control",
          "",
        ].join("\n")
      );
      const s1005LeafAudit = auditDesignMd(s1005LeafPath);
      assert.equal(s1005LeafAudit.completeness.checks.lightDarkParity.passed, true, "S10-05 control: valid { value, description } leaf passes parity");

      // S10-06: fixSectionOrder CommonMark inline backtick guard
      const s1006Md = [
        "# S10-06 Inline Fence",
        "",
        "```inline` code",
        "",
        "## Known Gaps",
        "- Documented gap",
        "",
        "## Colors",
        "- primary: #1d4ed8",
        "",
      ].join("\n");
      const s1006Fixed = fixSectionOrder(s1006Md);
      assert.ok(
        s1006Fixed.indexOf("## Colors") < s1006Fixed.indexOf("## Known Gaps"),
        `S10-06: fixSectionOrder must reorder Colors before Known Gaps past inline backtick span:\n${s1006Fixed}`
      );
      assert.equal(checkSectionOrder(parseDesignMd(s1006Fixed)).length, 0);

      // R13: headings inside an HTML comment or an indented code block are not section boundaries, a custom section
      // travels with the canonical section before it, and an unterminated comment or fence refuses the reorder.
      const r13Md = [
        "# DS",
        "",
        "## Typography",
        "Fonts here.",
        "",
        "## Brand Voice",
        "Custom section that belongs after typography.",
        "",
        "<!--",
        "## Colors",
        "old palette, commented out",
        "-->",
        "",
        "## Colors",
        "Primary red.",
        "",
        "    ## Spacing (indented code example)",
        "",
        "## Changelog",
        "v1",
        "",
      ].join("\n");
      const r13Order = checkSectionOrder(parseDesignMd(r13Md));
      assert.deepEqual(r13Order.map((o) => o.line), [14], "R13: only the real '## Colors' (line 14) is out of order, not the commented one");
      const r13Fixed = fixSectionOrder(r13Md);
      assert.equal(
        r13Fixed,
        [
          "# DS",
          "",
          "## Colors",
          "Primary red.",
          "",
          "    ## Spacing (indented code example)",
          "",
          "## Changelog",
          "v1",
          "",
          "## Typography",
          "Fonts here.",
          "",
          "## Brand Voice",
          "Custom section that belongs after typography.",
          "",
          "<!--",
          "## Colors",
          "old palette, commented out",
          "-->",
          "",
        ].join("\n"),
        `R13: comment and indented code stay inside their sections; custom sections move with their canonical predecessor:\n${r13Fixed}`
      );
      assert.equal(checkSectionOrder(parseDesignMd(r13Fixed)).length, 0, "R13: reordered output has no section-order findings");
      assert.equal(fixSectionOrder(r13Fixed), r13Fixed, "R13: reorder is idempotent");
      assert.equal(parseDesignMd("   ## Colors\nx\n").headings.length, 1, "R13: up to 3 leading spaces is still a heading");
      assert.equal(parseDesignMd("    ## Colors\nx\n").headings.length, 0, "R13: 4 leading spaces is indented code, not a heading");
      const r13Open = "## Typography\nt\n## Colors\nc\n<!-- open\n";
      const r13OpenRes = fixSectionOrderDetailed(r13Open);
      assert.equal(r13OpenRes.refused, true, "R13: unterminated HTML comment refuses the reorder");
      assert.equal(r13OpenRes.text, r13Open, "R13: refused reorder returns the text unchanged");
      const r13Fence = "## Typography\nt\n## Colors\nc\n```\nx\n";
      assert.equal(fixSectionOrderDetailed(r13Fence).refused, true, "R13: unterminated code fence refuses the reorder");
      {
        const bomOut = fixSectionOrderDetailed("\uFEFF---\nname: x\n---\n# T\n## Typography\nt\n## Colors\nc\n").text;
        assert.equal(bomOut, "\uFEFF---\nname: x\n---\n# T\n## Colors\nc\n\n## Typography\nt\n", "R13: a reorder keeps the leading BOM and the frontmatter");
      }
      // Nothing would move (the only out-of-order heading sits inside the open block): not refused, text unchanged.
      for (const inOrder of ["## Typography\nt\n<!-- open\n## Colors\nc\n", "## Typography\nt\n```\n## Colors\nc\n"]) {
        const r = fixSectionOrderDetailed(inOrder);
        assert.equal(r.refused, false, "R13: an in-order DESIGN.md with an open block is not refused");
        assert.equal(r.text, inOrder, "R13: an in-order DESIGN.md with an open block keeps its text");
      }
      for (const emptyComment of ["<!-->", "<!--->"]) {
        const r13Empty = `## Colors\nc\n${emptyComment}\n## Typography\nt\n`;
        const r13EmptyRes = fixSectionOrderDetailed(r13Empty);
        assert.equal(r13EmptyRes.refused, false, `R13: ${emptyComment} is a complete comment, not an unterminated one`);
        assert.equal(parseDesignMd(r13Empty).headings.length, 2, `R13: headings after ${emptyComment} are still parsed`);
      }

      const s1006RealFenceMd = [
        "# S10-06 Real Fence Control",
        "",
        "## Known Gaps",
        "```markdown",
        "## Colors",
        "```",
        "",
      ].join("\n");
      assert.equal(
        fixSectionOrder(s1006RealFenceMd),
        s1006RealFenceMd,
        "S10-06 control: real fenced markdown block must not be split or reordered"
      );

      // S10-07: YAML quotes only open at true scalar start boundaries
      const s1007Md = [
        "---",
        "description: rock 'n roll # trailing",
        "colonNote: see: 'unclosed # trailing",
        "dashNote: rock - 'n roll # trailing",
        'quoted: "rock \'n roll # kept" # trailing',
        "colors:",
        '  canvas: "#ffffff"',
        '  ink: "#0f172a"',
        '  primary: "#1d4ed8"',
        "notes: [",
        "  rock 'n roll,",
        '  "ok"',
        "]",
        "wrappedNotes: [",
        "  rock",
        "  'n roll,",
        '  "ok"',
        "]",
        "after: 123",
        "---",
        "# S10-07 YAML Quote Start",
        "",
      ].join("\n");
      const s1007Parsed = parseDesignMd(s1007Md);
      assert.equal(s1007Parsed.description, "rock 'n roll", "S10-07: rock 'n roll must not swallow # trailing");
      assert.equal(s1007Parsed.frontmatter.colonNote, "see: 'unclosed", "S10-07: mid-scalar colon must not open quote");
      assert.equal(s1007Parsed.frontmatter.dashNote, "rock - 'n roll", "S10-07: mid-scalar dash must not open quote");
      assert.equal(s1007Parsed.frontmatter.quoted, "rock 'n roll # kept", "S10-07 control: true scalar-start quote preserves inner #");
      assert.deepEqual(s1007Parsed.frontmatter.notes, ["rock 'n roll", "ok"], "S10-07: flow array rock 'n roll must not break subsequent \"ok\"");
      assert.deepEqual(s1007Parsed.frontmatter.wrappedNotes, ["rock 'n roll", "ok"], "S10-07: wrapped plain scalar in flow must not open quote");
      assert.equal(s1007Parsed.frontmatter.after, 123, "S10-07: key after flow array must parse intact");

      // Round 11 Audit Fix: S11-09 (isUnprefixedDtcgLeafCandidate uses COLOR_META_KEY_RE SSOT)
      assert.equal(isDtcgLeaf({ value: "#1d4ed8", title: "Brand Primary" }), true, "S11-09: { value, title } must be recognized as DTCG leaf");
      assert.equal(
        isDtcgLeaf({
          value: "#1d4ed8",
          title: "Brand Primary",
          note: "Primary action",
          alias: "brand.blue",
          $title: "T",
          $note: "N",
          $notes: "Ns",
          $alias: "A",
          $desc: "D",
          $comment: "C",
          $usage: "U",
          $label: "L",
          $name: "Nm",
          $role: "R",
          Title: "CaseInsensitive",
        }),
        true,
        "S11-09: all COLOR_META_KEY_RE metadata keys (prefixed/unprefixed, case-insensitive) allowed on { value } leaf"
      );
      assert.equal(
        isDtcgLeaf({ value: "#1d4ed8", canvas: "#ffffff" }),
        false,
        "S11-09 control: non-metadata sibling color key still marks object as a group, not a leaf"
      );
      const s1109Path = join(scratch, "s1109-unprefixed-meta-DESIGN.md");
      writeFileSync(
        s1109Path,
        [
          "---",
          "colors:",
          '  canvas: "#ffffff"',
          '  ink: "#0f172a"',
          "  primary:",
          '    value: "#1d4ed8"',
          '    title: "Brand Primary"',
          '    note: "Main CTA fill"',
          '    alias: "blue-700"',
          "---",
          "# S11-09 Unprefixed Meta Keys",
          "",
        ].join("\n")
      );
      const s1109Audit = auditDesignMd(s1109Path, { specOnly: true });
      assert.equal(s1109Audit.findings.some((f) => f.ruleId === "dsaf/design-md-missing-primary"), false, "S11-09: primary { value, title } satisfies missing-primary");
      assert.equal(s1109Audit.findings.some((f) => f.ruleId === "dsaf/design-md-invalid-color"), false, "S11-09: metadata keys must not trigger invalid-color");
      assert.equal(s1109Audit.orphanTokens.length, 0, `S11-09: metadata keys must not produce orphan tokens: ${JSON.stringify(s1109Audit.orphanTokens)}`);
      assert.ok(s1109Audit.contrast.pairsEvaluated >= 2);
      assert.equal(s1109Audit.contrast.wcagFailures, 0);
      const s1109Css = exportDesignMd(s1109Path, "css");
      assert.match(s1109Css, /--color-primary:\s*#1d4ed8;/);
      assert.equal(/--color-primary-(?:title|note|alias):/.test(s1109Css), false, `S11-09 control: metadata keys must not export as CSS vars:\n${s1109Css}`);

      // Round 12 Audit Fix: S12-20 (detectInvalidColors lineOf walks parent dot-prefixes for flow map entries)
      const s1220Path = join(scratch, "s1220-flow-map-line-DESIGN.md");
      writeFileSync(
        s1220Path,
        [
          "---",
          "colors:",
          '  canvas: "#ffffff"',
          '  ink: "#0f172a"',
          '  primary: "#1d4ed8"',
          '  good: { value: "#334155", title: "Good" }',
          '  bad: { value: "#12345", title: "Bad" }',
          "  multiline:",
          '    value: "#abcde"',
          '    title: "Multi"',
          "components:",
          '  btn: { background: { $type: "color", $value: "not-a-color" }, color: "#ffffff" }',
          "---",
          "# S12-20 Flow Map Line Numbers",
          "",
        ].join("\n")
      );
      const s1220Audit = auditDesignMd(s1220Path, { specOnly: true });
      const s1220Invalid = s1220Audit.findings.filter((f) => f.ruleId === "dsaf/design-md-invalid-color");
      const badFlowHit = s1220Invalid.find((f) => f.path === "colors.bad.value");
      const multiHit = s1220Invalid.find((f) => f.path === "colors.multiline.value");
      const compFlowHit = s1220Invalid.find((f) => f.path === "components.btn.background");
      assert.equal(badFlowHit?.line, 7, `S12-20: flow map entry colors.bad.value must resolve to line 7 (got ${JSON.stringify(badFlowHit)})`);
      assert.equal(compFlowHit?.line, 12, `S12-20: component flow map entry must resolve to line 12 (got ${JSON.stringify(compFlowHit)})`);
      assert.equal(multiHit?.line, 9, `S12-20 control: multiline YAML entry keeps exact line 9 (got ${JSON.stringify(multiHit)})`);
      assert.equal(s1220Invalid.some((f) => f.path === "colors.good.value"), false, "S12-20 control: valid flow map color must pass");
    }

    {
      // R14-tokens-79: what the dark palette does not set stays as it is in light, in the role pairs and in the components.
      const contrastOf = (markdown, name) => {
        const file = join(scratch, `r14-79-${name}-DESIGN.md`);
        writeFileSync(file, markdown);
        const audit = auditDesignMd(file, { specOnly: true });
        return { file, fails: audit.findings.filter((f) => f.ruleId === "dsaf/design-md-contrast-fail").map((f) => /contrast fail \(\w+\): .*?= [\d.]+:1/.exec(f.message)[0].slice(14)) };
      };
      const light = '---\ncolors:\n  primary: "#0055cc"\n  on-primary: "#ffffff"\n  ink: "#111827"\n  canvas: "#ffffff"\n';
      const dark = '  dark:\n    ink: "#f9fafb"\n    canvas: "#111827"\n    primary: "#88bbff"\n';
      const inherited = contrastOf(`${light}${dark}---\n# A\n`, "dark");
      assert.deepEqual(inherited.fails, ["(dark): 'on-primary' (#ffffff) on 'dark.primary' (#88bbff) = 1.98:1"], "R14-tokens-79: an inherited text");
      assert.deepEqual(contrastOf(`${light}${dark}    on-primary: "#111827"\n---\n# A\n`, "own").fails, [], "R14-tokens-79: its own dark text");
      const component = 'components:\n  cta:\n    textColor: "{colors.label}"\n    backgroundColor: "{colors.brand}"\n';
      const brand = (more) => `---\ncolors:\n  brand: "#0055cc"\n  label: "#ffffff"\n  dark:\n    brand: "#88bbff"\n${more}${component}---\n# A\n`;
      assert.equal(contrastOf(brand(""), "component").fails.length, 1, "R14-tokens-79: a component in dark mode");
      assert.match(contrastOf(brand(""), "component").fails[0], /^\(dark\): component 'cta'.* = 1\.98:1$/, "R14-tokens-79");
      assert.deepEqual(contrastOf(brand('    label: "#111827"\n'), "component-own").fails, [], "R14-tokens-79");
      const base = contrastOf(`${light}---\n# A\n`, "base");
      assert.equal(diffDesignMd(base.file, inherited.file).regression, true, "R14-tokens-79: the diff sees it");

      // R14-tokens-80: a "Dark" column of a Markdown table is the dark mode.
      const table = (head, rows) => `# A\n\n## Color palette\n\n${[head, head.replace(/[^|]+/g, "---"), ...rows].join("\n")}\n`;
      const rows = ["| Ink | #111827 | #333333 |", "| Canvas | `#ffffff` | `#111827` |"];
      const read = contrastOf(table("| Role | Light | Dark |", rows), "table");
      assert.deepEqual(read.fails, ["(dark): 'dark.ink' (#333333) on 'dark.canvas' (#111827) = 1.4:1"], "R14-tokens-80");
      assert.match(exportDesignMd(read.file, "css"), /:root \{\n {2}--color-ink: #111827;\n {2}--color-canvas: #ffffff;\n\}\n\n[^{]*dark[^{]*\{\n {2}--color-ink: #333333;\n {2}--color-canvas: #111827;\n\}/, "R14-tokens-80: both exported");
      const parityOf = (file) => auditDesignMd(file, {}).findings.some((f) => /Missing Light\/Dark/.test(f.message));
      assert.equal(parityOf(read.file), false, "R14-tokens-80: the file has a dark mode");
      const swapped = contrastOf(table("| Token | **Dark mode** | Light mode | Use |", ["| Ink | #f9fafb | #111827 | on #000000 |", "| Canvas | #111827 | #ffffff | |"]), "swapped");
      assert.deepEqual(parseDesignMd(readDesignMdBounded(swapped.file)).colors, { dark: { ink: "#f9fafb", canvas: "#111827" }, ink: "#111827", canvas: "#ffffff" }, "R14-tokens-80: any order");
      const plain = contrastOf(table("| Role | Hex | Use |", ["| Ink | #111827 | Dark |", "| Canvas | #ffffff | #333333 |"]), "plain");
      assert.deepEqual(parseDesignMd(readDesignMdBounded(plain.file)).colors, { ink: "#111827", canvas: "#ffffff" }, "R14-tokens-80: no such column");

      // R14-tokens-84: an escaped pipe is text of its cell and moves no column.
      const piped = contrastOf(table("| Role | Light | Dark |", ["| Canvas \\| page | #ffffff | #111111 |", "| Ink | #111111 | #eeeeee |", "| Primary | #1d4ed8 | #93c5fd |"]), "piped");
      assert.deepEqual(piped.fails, [], "R14-tokens-84");
      assert.match(exportDesignMd(piped.file, "css"), /:root \{\n {2}--color-canvas[\w-]*: #ffffff;[^}]*\}\n\n[^{]*dark[^{]*\{\n {2}--color-canvas[\w-]*: #111111;/, "R14-tokens-84: light and dark exported");
    }

    console.log(`DESIGN_MD_SELF_TEST_PASSED (v${DESIGN_MD_VERSION} Schema A+B + interleaved YAML + MD3 + external-refs + export + diff)`);
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
