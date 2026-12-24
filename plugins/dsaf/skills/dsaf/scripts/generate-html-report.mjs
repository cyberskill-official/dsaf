#!/usr/bin/env node
/**
 * DSAF — Standalone Editorial HTML Audit Report Generator.
 * Produces a zero-dependency, offline-safe interactive HTML report containing
 * Scorecard Summary, Persona Impact Matrix, and Tokens/Drift inspection tabs.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { assertWritableOutputFile, baselineRestText, errorExitCode, findGitRoot, isDirectCliEntry, verdictLabel, writeValidatedOutputFile } from "./ci-report.mjs";
import { dsafGeneratorMetaTag } from "./config.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { decodeSourceBytes } from "./lib/fs-safe.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const HTML_REPORT_VERSION = DSAF_VERSION;

function esc(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatMessage(val) {
  return esc(val).replace(/`([^`\n]+)`/g, "<code>$1</code>");
}

function sanitizePreviewHref(raw) {
  const rawStr = String(raw || "");
  if (/[\u0000-\u001f\u007f]/.test(rawStr)) return null;
  const s = rawStr.trim();
  if (!s || /^[/\\]{2}|\\/.test(s)) return null;
  const colonIdx = s.indexOf(":");
  const slashIdx = s.search(/[/?#]/);
  const hasScheme = colonIdx !== -1 && (slashIdx === -1 || colonIdx < slashIdx);
  if (hasScheme) {
    return /^https?:\/\//i.test(s) ? s : null;
  }
  return s;
}

function tryInlineScreenshotDataUri(shotPath, opts = {}) {
  const raw = String(shotPath || "").trim();
  const baseDirs = [];
  for (const cand of [...(Array.isArray(opts.baseDirs) ? opts.baseDirs : []), opts.baseDir]) {
    if (typeof cand === "string" && cand.trim()) baseDirs.push(cand);
  }
  if (!raw || baseDirs.length === 0) return null;
  const maxBytes = typeof opts.maxBytes === "number" && opts.maxBytes > 0 ? opts.maxBytes : 512 * 1024;
  const ext = extname(raw).toLowerCase();
  const mimeMap = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
  const mime = mimeMap[ext];
  if (!mime) return null;
  const ci = process.platform === "darwin" || process.platform === "win32";
  for (const baseDir of baseDirs) {
    try {
      const abs = isAbsolute(raw) ? raw : resolve(baseDir, raw);
      if (!existsSync(abs)) continue;
      const real = (realpathSync.native || realpathSync)(abs);
      const rootReal = (realpathSync.native || realpathSync)(resolve(baseDir));
      const rel = relative(ci ? rootReal.toLowerCase() : rootReal, ci ? real.toLowerCase() : real);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
      const st = statSync(real);
      if (!st.isFile() || st.size === 0 || st.size > maxBytes) continue;
      return `data:${mime};base64,${readFileSync(real).toString("base64")}`;
    } catch {
      continue;
    }
  }
  return null;
}

function shortRepoName(targetPath) {
  const clean = String(targetPath || ".").replace(/[/\\]+$/, "");
  const parts = clean.split(/[/\\]+/).filter(Boolean);
  return parts[parts.length - 1] || clean || "workspace";
}

export function renderHtmlReport(summary, opts = {}) {
  const s = summary && typeof summary === "object" && !Array.isArray(summary) ? summary : {};
  const o = opts && typeof opts === "object" && !Array.isArray(opts) ? opts : {};
  const repoLabel = String(o.title ?? "").trim() || shortRepoName(s.target);
  const safeNum = (v, fb = 0) =>
    typeof v === "number" && Number.isFinite(v)
      ? v
      : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))
      ? Number(v)
      : fb;
  const r = s.recon && typeof s.recon === "object" ? s.recon : {};
  const t = s.tokens && typeof s.tokens === "object" ? s.tokens : {};
  const d = t.drift && typeof t.drift === "object" ? t.drift : {};
  const dm = s.designMd && typeof s.designMd === "object" && !Array.isArray(s.designMd) ? s.designMd : null;
  const rt = s.runtime && typeof s.runtime === "object" && !Array.isArray(s.runtime) ? s.runtime : null;
  const ad = s.adoption && typeof s.adoption === "object" && !Array.isArray(s.adoption) ? s.adoption : null;
  const dc = s.diffClassification && typeof s.diffClassification === "object" && !Array.isArray(s.diffClassification) ? s.diffClassification : null;
  const fb = s.findingBaselineDiff && typeof s.findingBaselineDiff === "object" && !Array.isArray(s.findingBaselineDiff) ? s.findingBaselineDiff : null;
  const cg = s.ciGate && typeof s.ciGate === "object" ? s.ciGate : { floor: 0, reflex: 0, finish: 0, waived: 0, unusedIgnores: 0 };
  const findings = (Array.isArray(s.ciFindings) ? s.ciFindings : []).filter((f) => f && typeof f === "object" && !Array.isArray(f));
  const personas = (Array.isArray(s.personas?.items) ? s.personas.items : []).filter((p) => p && typeof p === "object" && !Array.isArray(p));
  const rawComp = d.tokenCompliancePct;
  const compliance = typeof rawComp === "number" && Number.isFinite(rawComp) ? rawComp : "N/A";
  const statusLabel = verdictLabel(s.ciVerdict, Boolean(s.passed));
  const statusClass = !s.passed ? "pill--fail" : statusLabel === "PASS" ? "pill--pass" : "pill--warn";
  const regDiff = s.regressionDiff && typeof s.regressionDiff === "object" && !Array.isArray(s.regressionDiff) ? s.regressionDiff : null;
  const regBanner = regDiff
    ? (() => {
        const regPass = Boolean(regDiff.passed);
        const regLines = String(regDiff.output || "")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const firstLine =
          String(regDiff.summary || "").trim() ||
          regLines.find((l) => l.startsWith("[audit-diff]")) ||
          regLines.find((l) => !/^#+\s/.test(l)) ||
          regLines[0] ||
          "";
        return `<section class="panel-box" aria-label="Regression Diff" style="margin:0 0 20px;padding:12px 16px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
      <div><strong>Regression Diff</strong>${firstLine ? `<span class="sub-line" style="margin-left:10px;">${esc(firstLine)}</span>` : ""}</div>
      <span class="pill ${regPass ? "pill--pass" : "pill--fail"}">${regPass ? "PASS" : "FAIL"}</span>
    </section>`;
      })()
    : "";
  const safePreviewHref = sanitizePreviewHref(o.previewHref);
  const previewLink = safePreviewHref ? `<a class="btn" href="${esc(safePreviewHref)}">Open Preview Shell</a>` : "";
  const designMdBadge = dm
    ? `<span class="pill ${dm.passed ? "pill--pass" : "pill--fail"}">DESIGN.md: ${dm.passed ? "PASS" : "FAIL"} (${esc(safeNum(dm.completenessScorePct, 0))}%)</span>`
    : "";
  const designMdCells = dm
    ? `\n            <div class="metric-cell"><p class="metric-k">DESIGN.md Contract</p><p class="metric-v"><span class="pill ${dm.passed ? "pill--pass" : "pill--fail"}">${dm.passed ? "PASS" : "FAIL"}</span> · ${esc(dm.format || "unknown")}</p></div>\n            <div class="metric-cell"><p class="metric-k">DESIGN.md Contrast &amp; Completeness</p><p class="metric-v">${esc(safeNum(dm.contrastFailures))} fail(s) · ${esc(safeNum(dm.completenessScorePct, 0))}% (${esc(safeNum(dm.completenessGaps))} gaps)</p></div>`
    : "";
  const hasRuntimeWave2 = Boolean(
    rt && (rt.craftQuality || rt.slopScore || rt.brandDrift || rt.disabledAudit || rt.forcedColors || rt.multiPageConsistency)
  );
  const runtimeBadge =
    rt && (rt.slopScore || rt.brandDrift)
      ? `${rt.slopScore ? `<span class="pill">AI-Slop: ${esc(safeNum(rt.slopScore.slopScore, 0))}/100 (${esc(rt.slopScore.grade || "A")})</span>` : ""}${
          rt.brandDrift ? `<span class="pill ${rt.brandDrift.passed ? "pill--pass" : "pill--fail"}">Brand: ${rt.brandDrift.passed ? "PASS" : "FAIL"} (${esc(safeNum(rt.brandDrift.brandScore, 0))}%)</span>` : ""
        }`
      : "";
  const runtimeWave2Cells = hasRuntimeWave2
    ? (() => {
        const craftOk = rt.craftQuality?.floorPassed !== false;
        const slopScoreVal = safeNum(rt.slopScore?.slopScore, 0);
        const slopGrade = rt.slopScore?.grade || "A";
        const brandPart = rt.brandDrift
          ? `<span class="pill ${rt.brandDrift.passed ? "pill--pass" : "pill--fail"}">${rt.brandDrift.passed ? "PASS" : "FAIL"}</span> (${esc(safeNum(rt.brandDrift.brandScore, 0))}%${rt.brandDrift.drifts?.length ? `, ${esc(rt.brandDrift.drifts.length)} drift(s)` : ""})`
          : rt.multiPageConsistency && safeNum(rt.multiPageConsistency.routesCompared, 0) >= 2
          ? `Routes ${esc(safeNum(rt.multiPageConsistency.consistencyScore, 100))}% (${esc(rt.multiPageConsistency.grade || "A")})`
          : `ForcedColors=${rt.forcedColors?.passed === false ? "FAIL" : "PASS"} · Disabled=${rt.disabledAudit?.floorPassed === false ? "FAIL" : "PASS"}`;
        const forensicPart = rt.forensicResilience
          ? `\n            <div class="metric-cell"><p class="metric-k">Forensic Browser 2.0</p><p class="metric-v">Focus=${rt.forensicResilience.focusPixelPassed === false ? "FAIL" : "PASS"} · Spacing=${rt.forensicResilience.textSpacingPassed === false ? "FAIL" : "PASS"} · Zoom200=${rt.forensicResilience.zoom200Passed === false ? "FAIL" : "PASS"} · iOSInput=${rt.forensicResilience.iosInputZoomPassed === false ? "FAIL" : "PASS"} · LightPatches=${esc(safeNum(rt.forensicResilience.darkLightPatches))}</p></div>`
          : "";
        return `\n            <div class="metric-cell"><p class="metric-k">Runtime Craft &amp; AI-Slop</p><p class="metric-v"><span class="pill ${craftOk ? "pill--pass" : "pill--fail"}">${craftOk ? "PASS" : "FAIL"}</span> · Slop ${esc(slopScoreVal)}/100 (${esc(slopGrade)})</p></div>\n            <div class="metric-cell"><p class="metric-k">Live Brand &amp; Browser Probes</p><p class="metric-v">${brandPart}</p></div>${forensicPart}`;
      })()
    : "";
  const adoptionBadge = ad
    ? `${
        ad.componentAdoptionPct != null
          ? `<span class="pill">Adoption: ${esc(safeNum(ad.componentAdoptionPct, 0))}%</span>`
          : ad.storyCoveragePct != null
          ? `<span class="pill">Story Coverage: ${esc(safeNum(ad.storyCoveragePct, 0))}%</span>`
          : ""
      }`
    : "";
  const adoptionCells = ad
    ? (() => {
        const adoptPct = ad.componentAdoptionPct == null ? "N/A" : `${safeNum(ad.componentAdoptionPct, 0)}%`;
        const storyStr = ad.storyCoveragePct == null ? "N/A" : `${safeNum(ad.storyCoveragePct, 0)}% (${safeNum(ad.coveredComponentsCount)}/${safeNum(ad.exportedComponentsCount)})`;
        return `\n            <div class="metric-cell"><p class="metric-k">DS Component Adoption</p><p class="metric-v">${esc(adoptPct)} (${esc(safeNum(ad.dsInstances))}/${esc(safeNum(ad.totalOpportunities))} · ${esc(safeNum(ad.deprecatedPropHits))} deprecated)</p></div>\n            <div class="metric-cell"><p class="metric-k">Adoption Overrides &amp; Stories</p><p class="metric-v">spread=${esc(safeNum(ad.propsSpreadCount))} · style=${esc(safeNum(ad.inlineStyleOverrides))} · class=${esc(safeNum(ad.classNameColorSpacingOverrides))} · story=${esc(storyStr)}</p></div>`;
      })()
    : "";
  const diffClassBadge = dc && dc.bucket
    ? `<span class="pill">Diff: ${esc(dc.bucket)} (${esc(safeNum(dc.score))})</span>`
    : "";
  const diffClassCells = dc && dc.bucket
    ? `\n            <div class="metric-cell"><p class="metric-k">Visual-Impact PR Diff</p><p class="metric-v">${esc(dc.bucket)} (score ${esc(safeNum(dc.score))}) · ${esc((Array.isArray(dc.recommendedChecks) ? dc.recommendedChecks : []).join(", ") || "none")}</p></div>`
    : "";
  const baselineDiffBadge = fb
    ? `<span class="pill ${safeNum(fb.newCount) === 0 ? "pill--pass" : "pill--warn"}">Baseline: ${esc(safeNum(fb.newCount))} new / ${esc(safeNum(fb.baselinedCount))} baselined${esc(baselineRestText(fb, " / "))}</span>`
    : "";
  const baselineDiffCells = fb
    ? `\n            <div class="metric-cell"><p class="metric-k">Finding Baseline Diff</p><p class="metric-v">${esc(safeNum(fb.newCount))} new · ${esc(safeNum(fb.baselinedCount))} baselined · ${esc(safeNum(fb.resolvedCount))} resolved${esc(baselineRestText(fb, " · "))}</p></div>`
    : "";
  const wave3Badge = `${adoptionBadge}${diffClassBadge}${baselineDiffBadge}`;
  const wave3Cells = `${adoptionCells}${diffClassCells}${baselineDiffCells}`;
  const annotatedShots = Array.isArray(rt?.annotatedScreenshots) ? rt.annotatedScreenshots.filter((s) => s && (s.path || s.file)) : [];
  const inlineShots = Boolean(o.inlineScreenshots);
  const annotatedSection =
    annotatedShots.length > 0
      ? `\n      <section class="gallery-section" aria-label="Annotated failure screenshots">\n        <h2>Annotated Failure Evidence</h2>\n        <div class="gallery-grid">${annotatedShots
          .slice(0, 12)
          .map((shot) => {
            const dataUri = inlineShots && shot.path ? tryInlineScreenshotDataUri(shot.path, { baseDir: o.baseDir || undefined, baseDirs: o.baseDirs }) : null;
            const imgTag = dataUri
              ? `<img class="gallery-img" src="${dataUri}" alt="Annotated failure screenshot for ${esc(shot.file || "runtime")}" loading="lazy" />`
              : "";
            return `<div class="gallery-card"><div class="gallery-title">${esc(shot.file || "runtime")} · <span class="pill pill--warn">${esc(safeNum(shot.count))} boxes</span></div><code>${esc(shot.path || "")}</code>${imgTag}</div>`;
          })
          .join("")}</div>\n      </section>`
      : "";

  const visibleFindings = findings.slice(0, 60);
  const truncationNote =
    findings.length > 60
      ? `\n<tr role="row"><td role="cell" colspan="4" class="muted-cell">Showing 60 of ${esc(findings.length)} active findings. See JSON output for complete list.</td></tr>`
      : "";

  const findingsRows =
    findings.length === 0
      ? `<tr role="row"><td role="cell" colspan="4" class="muted-cell">No active Floor or Reflex defects detected.</td></tr>`
      : visibleFindings
          .map((f) => {
            const pList = Array.isArray(f.personaIds) ? (f.personaIds.length > 0 ? f.personaIds.join(", ") : "None") : "All";
            const tierLow = String(f.tier || "").trim().toLowerCase();
            const tierBadge =
              tierLow === "floor"
                ? `<span class="pill pill--fail">Floor</span>`
                : tierLow === "finish"
                ? `<span class="pill">Finish</span>`
                : `<span class="pill pill--warn">Reflex</span>`;
            const loc = `${esc(f.file || "")}${f.line ? `:${esc(f.line)}` : ""}`;
            return `<tr role="row">
              <th role="rowheader" scope="row" data-label="Rule"><code>${esc(f.ruleId || "dsaf/rule")}</code><div class="sub-line">${formatMessage(f.message || "")}</div></th>
              <td role="cell" data-label="Tier">${tierBadge}</td>
              <td role="cell" data-label="Location"><code>${loc}</code></td>
              <td role="cell" data-label="Personas"><span class="mono-text">${esc(pList)}</span></td>
            </tr>`;
          })
          .join("\n") + truncationNote;

  const personaRows =
    personas.length === 0
      ? `<tr role="row"><td role="cell" colspan="4" class="muted-cell">No persona matrix attached to this audit run.</td></tr>`
      : personas
          .map((p) => {
            const rawRules = Array.isArray(p.findingRules) ? p.findingRules : [];
            const rawImp =
              typeof p.impactedCount === "number" || (typeof p.impactedCount === "string" && p.impactedCount.trim() !== "")
                ? Number(p.impactedCount)
                : NaN;
            const impactCount = Number.isFinite(rawImp) && rawImp >= 0 ? (rawImp === 0 && rawRules.length > 0 ? rawRules.length : rawImp) : rawRules.length;
            const rulesList = rawRules.slice(0, 3).map((x) => `<code>${esc(x)}</code>`).join(", ");
            const impactCell =
              impactCount > 0
                ? `<span class="pill pill--warn">${esc(impactCount)} ${impactCount === 1 ? "issue" : "issues"}</span>${rulesList ? `<div class="sub-line">${rulesList}</div>` : ""}`
                : `<span class="pill pill--pass">Clean</span>`;
            return `<tr role="row">
              <th role="rowheader" scope="row" data-label="Persona"><strong>${esc(p.id)}</strong> · ${esc(p.name)}<div class="sub-line">${esc(p.axis)}</div></th>
              <td role="cell" data-label="Viewport">${esc(p.viewport || "Responsive")}</td>
              <td role="cell" data-label="Signal"><code>${esc(p.source || "signal")}</code></td>
              <td role="cell" data-label="Impact">${impactCell}</td>
            </tr>`;
          })
          .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  ${dsafGeneratorMetaTag(HTML_REPORT_VERSION)}
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light dark" />
  <script>
    try {
      var saved = localStorage.getItem("dsaf-report-theme");
      if (saved === "light" || saved === "dark") {
        document.querySelector('meta[name="color-scheme"]').content = saved;
      }
    } catch (e) {}
  </script>
  <title>DSAF Audit Report — ${esc(repoLabel)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #F6F7F9;
      --surface: #FFFFFF;
      --surface-alt: #EEF1F5;
      --border: #D8DFE8;
      --border-strong: #5E6F88;
      --fg: #101926;
      --muted: #455264;
      --accent: #132540;
      --pass-bg: #E7F3EC;
      --pass-border: #A9D4BC;
      --pass-fg: #0D5935;
      --warn-bg: #FCF3DC;
      --warn-border: #D9B75A;
      --warn-fg: #664900;
      --fail-bg: #FDECEC;
      --fail-border: #E5A5A5;
      --fail-fg: #8E1B1B;
      --ring: #132540;
      --font-sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
      --font-mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;

      &:has(> head > meta[name="color-scheme"][content="dark"]) {
        color-scheme: dark;
        --bg: #0B111B;
        --surface: #121B29;
        --surface-alt: #182334;
        --border: #283549;
        --border-strong: #6A7A91;
        --fg: #EBF0F7;
        --muted: #B6C2D4;
        --accent: #F4BA17;
        --pass-bg: #123326;
        --pass-border: #2A6E53;
        --pass-fg: #7DE0B1;
        --warn-bg: #362C12;
        --warn-border: #8A6E1C;
        --warn-fg: #F7D469;
        --fail-bg: #3D191B;
        --fail-border: #8F373B;
        --fail-fg: #F7A3A7;
        --ring: #F4BA17;
      }

      &:has(> head > meta[name="color-scheme"][content="light"]) {
        color-scheme: light;
      }
    }

    @media (prefers-color-scheme: dark) {
      :root:not(:has(> head > meta[name="color-scheme"][content="light"])) {
        --bg: #0B111B;
        --surface: #121B29;
        --surface-alt: #182334;
        --border: #283549;
        --border-strong: #6A7A91;
        --fg: #EBF0F7;
        --muted: #B6C2D4;
        --accent: #F4BA17;
        --pass-bg: #123326;
        --pass-border: #2A6E53;
        --pass-fg: #7DE0B1;
        --warn-bg: #362C12;
        --warn-border: #8A6E1C;
        --warn-fg: #F7D469;
        --fail-bg: #3D191B;
        --fail-border: #8F373B;
        --fail-fg: #F7A3A7;
        --ring: #F4BA17;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition-duration: 0.01ms; animation-duration: 0.01ms; }
    }

    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      background: var(--bg);
      color: var(--fg);
      font-family: var(--font-sans);
      font-size: 15px;
      line-height: 1.55;
    }

    a:focus-visible, button:focus-visible, [tabindex]:focus-visible {
      outline: 2px solid var(--ring);
      outline-offset: 2px;
    }

    .skip-link {
      position: fixed;
      left: 16px;
      top: 12px;
      width: 1px;
      height: 1px;
      padding: 0;
      border: 0;
      overflow: hidden;
      clip-path: inset(50%);
      z-index: 100;
      background: var(--surface);
      color: var(--fg);
      border-radius: 8px;
      font-weight: 600;
      text-decoration: none;
    }
    .skip-link:focus,
    .skip-link:focus-visible {
      width: auto;
      height: auto;
      min-height: 44px;
      display: inline-flex;
      align-items: center;
      padding: 8px 16px;
      clip-path: none;
      border: 2px solid var(--ring);
      outline: 2px solid var(--ring);
      outline-offset: 2px;
    }

    .topbar {
      background: var(--surface);
      border-bottom: 1px solid var(--border);
    }
    .wrap {
      max-width: 1120px;
      margin: 0 auto;
      padding: 0 20px;
    }
    .topbar-inner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-block: 12px;
      flex-wrap: wrap;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 700;
      font-size: 16px;
    }
    .top-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 44px;
      padding: 8px 14px;
      border-radius: 8px;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--fg);
      font-family: var(--font-sans);
      font-size: 14px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
      white-space: nowrap;
    }
    .btn:hover { background: var(--surface-alt); }

    .report-head {
      padding: 28px 0 20px;
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
      gap: 16px;
      flex-wrap: wrap;
    }
    .report-head > div {
      min-width: 0;
      max-width: 100%;
    }
    h1 {
      margin: 0 0 6px;
      font-size: clamp(1.375rem, 1rem + 1.5vw, 2rem);
      line-height: 1.2;
      letter-spacing: -0.02em;
      overflow-wrap: anywhere;
    }
    .meta-line {
      margin: 0;
      color: var(--muted);
      font-size: 14px;
      overflow-wrap: anywhere;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 10px;
    }

    .summary-strip {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 12px;
      margin-bottom: 24px;
    }
    .stat {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
    }
    .stat-label {
      margin: 0 0 4px;
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .stat-val {
      margin: 0;
      font-size: 24px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      line-height: 1.15;
    }

    .pill {
      display: inline-flex;
      align-items: center;
      height: 24px;
      padding: 0 10px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface-alt);
      color: var(--fg);
      font-family: var(--font-mono);
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
      line-height: 1;
    }
    .pill--pass { background: var(--pass-bg); border-color: var(--pass-border); color: var(--pass-fg); }
    .pill--warn { background: var(--warn-bg); border-color: var(--warn-border); color: var(--warn-fg); }
    .pill--fail { background: var(--fail-bg); border-color: var(--fail-border); color: var(--fail-fg); }

    .tablist {
      display: flex;
      overflow-x: auto;
      gap: 4px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 16px;
      scrollbar-width: thin;
      scroll-padding-inline: 12px;
    }
    [role="tab"] {
      position: relative;
      flex: none;
      appearance: none;
      border: 1px solid transparent; /* stays visible in forced-colors mode */
      background: transparent;
      color: var(--muted);
      font-family: var(--font-sans);
      font-size: 14px;
      font-weight: 600;
      min-height: 44px;
      padding: 8px 12px;
      cursor: pointer;
      white-space: nowrap;
    }
    [role="tab"]:hover { color: var(--fg); }
    [role="tab"]:focus-visible,
    .table-wrap:focus-visible {
      outline-offset: -2px;
    }
    [role="tab"][aria-selected="true"] {
      color: var(--fg);
    }
    [role="tab"][aria-selected="true"]::after {
      content: "";
      position: absolute;
      inset: auto 8px 0;
      border-block-end: 3px solid var(--accent);
    }

    [role="tabpanel"] {
      margin: 0;
      padding: 0;
      border: 0;
    }
    .panel-box {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
    }

    .table-wrap {
      overflow: auto;
      max-inline-size: 100%;
      container-type: inline-size;
      border-radius: inherit;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 14px;
    }
    th, td {
      padding: 12px 16px;
      text-align: left;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
      overflow-wrap: anywhere;
    }
    thead th {
      background: var(--surface-alt);
      font-weight: 700;
      font-size: 13px;
    }
    tbody tr:last-child th,
    tbody tr:last-child td { border-bottom: 0; }
    code, .mono-text {
      font-family: var(--font-mono);
      font-size: 12.5px;
      overflow-wrap: anywhere;
    }
    .sub-line {
      margin-top: 3px;
      font-weight: 400;
      color: var(--muted);
      font-size: 13px;
    }
    .muted-cell {
      color: var(--muted);
      padding: 20px 16px;
    }

    @container (width < 600px) {
      table, thead, tbody, tr, th, td { display: block; }
      thead { display: none; }
      tbody tr {
        padding: 12px 16px;
        border-bottom: 1px solid var(--border);
      }
      tbody tr:last-child { border-bottom: 0; }
      tbody th, tbody td {
        padding: 4px 0;
        border-bottom: 0;
      }
      tbody td[data-label]::before {
        content: attr(data-label) ": ";
        font-weight: 600;
        color: var(--muted);
        margin-right: 6px;
      }
    }

    .metrics-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 1px;
      background: var(--border);
    }
    .metric-cell {
      background: var(--surface);
      padding: 14px 16px;
    }
    .metric-k { font-size: 12.5px; color: var(--muted); margin: 0 0 2px; }
    .metric-v { font-family: var(--font-mono); font-size: 15px; font-weight: 600; margin: 0; }
    .gallery-section { margin-top: 20px; }
    .gallery-section h2 { font-size: 14px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin: 0 0 10px; }
    .gallery-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    .gallery-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; overflow-wrap: anywhere; }
    .gallery-title { font-size: 13px; font-weight: 600; margin-bottom: 6px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; }
    .gallery-img { width: 100%; height: auto; border-radius: 6px; border: 1px solid var(--border); margin-top: 8px; display: block; }

    .report-foot {
      padding: 24px 0 36px;
      color: var(--muted);
      font-size: 13px;
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
    }

    @media (max-width: 720px) {
      .summary-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .metrics-grid { grid-template-columns: minmax(0, 1fr); }
      .gallery-grid { grid-template-columns: minmax(0, 1fr); }
    }
  </style>
</head>
<body>
  <a class="skip-link" href="#main-content">Skip to main content</a>
  <header class="topbar">
    <div class="wrap topbar-inner">
      <div class="brand">
        <span>DSAF Audit Report</span>
        <span class="pill ${statusClass}">${esc(statusLabel)}</span>
      </div>
      <div class="top-actions">
        ${previewLink}
        <button type="button" class="btn" id="theme-toggle-btn">Switch theme</button>
      </div>
    </div>
  </header>

  <main class="wrap" id="main-content">
    <section class="report-head">
      <div>
        <h1>${esc(repoLabel)}</h1>
        <p class="meta-line"><span class="meta-text">Topology: <strong>Mode ${esc(r.recommendedMode || "P")}</strong> — ${esc(String(r.topologyLabel || "Product").replace(/^Mode\s+[SCP]\s+[—-]\s+/i, ""))} · Surface: <strong>${esc(r.surfaceMode || "persuade")}</strong> · DSAF v${esc(s.engine_version || HTML_REPORT_VERSION)}</span>${designMdBadge}${runtimeBadge}${wave3Badge}</p>
      </div>
      ${(() => {
        const genDate = String(s.generated || "").slice(0, 10).trim();
        return genDate ? `<span class="pill">${esc(genDate)}</span>` : "";
      })()}
    </section>

    <section class="summary-strip" aria-label="Audit key counts">
      <div class="stat">
        <p class="stat-label">Floor Defects</p>
        <p class="stat-val">${esc(safeNum(cg.floor))}</p>
      </div>
      <div class="stat">
        <p class="stat-label">Reflex Warnings</p>
        <p class="stat-val">${esc(safeNum(cg.reflex))}</p>
      </div>
      <div class="stat">
        <p class="stat-label">Token Compliance</p>
        <p class="stat-val">${esc(compliance)}${compliance === "N/A" ? "" : "%"}</p>
      </div>
      <div class="stat">
        <p class="stat-label">Personas Checked</p>
        <p class="stat-val">${esc(personas.length)}</p>
      </div>
    </section>
    ${regBanner}

    <div class="tabs">
      <div role="tablist" class="tablist" focusgroup="tablist nomemory" aria-label="Audit report sections">
        <button type="button" role="tab" id="tab-findings" aria-selected="true" focusgroupstart>Findings (${esc(findings.length)})</button>
        <button type="button" role="tab" id="tab-personas" aria-selected="false">Persona Matrix (${esc(personas.length)})</button>
        <button type="button" role="tab" id="tab-tokens" aria-selected="false">Tokens &amp; Telemetry</button>
      </div>

      <div role="tabpanel" aria-labelledby="tab-findings">
        <div class="panel-box">
          <div class="table-wrap" tabindex="0" role="region" aria-label="Active findings mapped to personas">
            <table role="table">
              <thead role="rowgroup">
                <tr role="row">
                  <th role="columnheader" scope="col">Rule &amp; Detail</th>
                  <th role="columnheader" scope="col">Tier</th>
                  <th role="columnheader" scope="col">Location</th>
                  <th role="columnheader" scope="col">Personas Impacted</th>
                </tr>
              </thead>
              <tbody role="rowgroup">
                ${findingsRows}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div role="tabpanel" aria-labelledby="tab-personas" hidden="until-found">
        <div class="panel-box">
          <div class="table-wrap" tabindex="0" role="region" aria-label="Persona impact matrix">
            <table role="table">
              <thead role="rowgroup">
                <tr role="row">
                  <th role="columnheader" scope="col">Persona &amp; Axis</th>
                  <th role="columnheader" scope="col">Viewport</th>
                  <th role="columnheader" scope="col">Signal</th>
                  <th role="columnheader" scope="col">Impact</th>
                </tr>
              </thead>
              <tbody role="rowgroup">
                ${personaRows}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div role="tabpanel" aria-labelledby="tab-tokens" hidden="until-found">
        <div class="panel-box">
          <div class="metrics-grid">
            <div class="metric-cell"><p class="metric-k">UI &amp; Style Files Scanned</p><p class="metric-v">${esc(safeNum(t.filesScanned?.uiAndStyle))}</p></div>
            <div class="metric-cell"><p class="metric-k">DTCG Tokens</p><p class="metric-v">${esc(safeNum(t.dtcgTokenCount))}</p></div>
            <div class="metric-cell"><p class="metric-k">Hardcoded Colors / var() Refs</p><p class="metric-v">${esc(safeNum(d.hardcodedColorHits))} / ${esc(safeNum(d.colorTokenRefs))}</p></div>
            <div class="metric-cell"><p class="metric-k">CSS Orphans (Semantic / Scale)</p><p class="metric-v">${esc(safeNum(d.semanticOrphanCount))} / ${esc(safeNum(d.paletteScaleUnusedCount))}</p></div>
            <div class="metric-cell"><p class="metric-k">!important / Off-Grid Spacing</p><p class="metric-v">${esc(safeNum(d.importantOverrides))} / ${esc(safeNum(d.offGridSpacingHits))}</p></div>
            <div class="metric-cell"><p class="metric-k">Waived / Unused Ignores</p><p class="metric-v">${esc(safeNum(cg.waived))} / ${esc(safeNum(cg.unusedIgnores))}</p></div>${designMdCells}${runtimeWave2Cells}${wave3Cells}
          </div>
        </div>${annotatedSection}
      </div>
    </div>
  </main>

  <footer class="wrap report-foot">
    <span>Generated offline by @cyberskill/dsaf v${esc(HTML_REPORT_VERSION)}</span>
    <span>Read-Only Tier 0 Evidence Report</span>
  </footer>

  <script>
    (function() {
      var meta = document.querySelector('meta[name="color-scheme"]');
      var themeBtn = document.getElementById("theme-toggle-btn");
      var mq = window.matchMedia("(prefers-color-scheme: dark)");
      var manualTheme = meta && (meta.content === "light" || meta.content === "dark") ? meta.content : null;
      function currentScheme() {
        if (meta && (meta.content === "light" || meta.content === "dark")) return meta.content;
        return mq.matches ? "dark" : "light";
      }
      function syncThemeBtn() {
        if (!themeBtn) return;
        var next = currentScheme() === "dark" ? "light" : "dark";
        themeBtn.textContent = next === "dark" ? "Dark theme" : "Light theme";
        themeBtn.setAttribute("aria-label", "Switch to " + next + " theme");
      }
      if (themeBtn && meta) {
        syncThemeBtn();
        themeBtn.addEventListener("click", function() {
          var target = currentScheme() === "dark" ? "light" : "dark";
          var sys = mq.matches ? "dark" : "light";
          manualTheme = target === sys ? null : target;
          meta.content = manualTheme || "light dark";
          try {
            if (target === sys) {
              localStorage.removeItem("dsaf-report-theme");
            } else {
              localStorage.setItem("dsaf-report-theme", target);
            }
          } catch (e) {}
          syncThemeBtn();
        });
        window.addEventListener("storage", function(e) {
          if (e.key !== null && e.key !== "dsaf-report-theme") return;
          var nextVal = e.key === null ? null : e.newValue;
          manualTheme = nextVal === "light" || nextVal === "dark" ? nextVal : null;
          meta.content = manualTheme || "light dark";
          syncThemeBtn();
        });
        if (typeof mq.addEventListener === "function") {
          mq.addEventListener("change", function() {
            var stored = null;
            var storageOk = false;
            try { stored = localStorage.getItem("dsaf-report-theme"); storageOk = true; } catch (e) {}
            if (storageOk) {
              manualTheme = stored === "light" || stored === "dark" ? stored : null;
            }
            meta.content = manualTheme === "light" || manualTheme === "dark" ? manualTheme : "light dark";
            syncThemeBtn();
          });
        }
      }

      var tablist = document.querySelector('[focusgroup^="tablist"]');
      if (tablist) {
        var tabs = Array.prototype.slice.call(tablist.querySelectorAll("button"));
        var panels = Array.prototype.slice.call(document.querySelectorAll('[role="tabpanel"]'));
        function selectTab(nextTab, shouldFocus) {
          for (var i = 0; i < tabs.length; i++) {
            var isSel = tabs[i] === nextTab;
            tabs[i].setAttribute("aria-selected", String(isSel));
            tabs[i].setAttribute("role", "tab");
            tabs[i].tabIndex = isSel ? 0 : -1;
            if (isSel) tabs[i].setAttribute("focusgroupstart", "");
            else tabs[i].removeAttribute("focusgroupstart");
          }
          for (var j = 0; j < panels.length; j++) {
            if (panels[j].getAttribute("aria-labelledby") === nextTab.id) {
              panels[j].removeAttribute("hidden");
            } else {
              panels[j].setAttribute("hidden", "until-found");
            }
          }
          if (shouldFocus) {
            nextTab.focus();
            var tablistEl = nextTab.parentElement;
            if (tablistEl && tablistEl.scrollWidth > tablistEl.clientWidth) {
              var tr = nextTab.getBoundingClientRect();
              var lr = tablistEl.getBoundingClientRect();
              var tPad = 8;
              if (tr.right > lr.right - tPad) tablistEl.scrollLeft += tr.right - (lr.right - tPad);
              else if (tr.left < lr.left + tPad) tablistEl.scrollLeft -= (lr.left + tPad) - tr.left;
            }
          }
        }
        tablist.addEventListener("focusin", function(ev) {
          var t = ev.target;
          if (!t || !t.closest) return;
          var tab = t.closest('[role="tab"]');
          if (!tab || tablist.scrollWidth <= tablist.clientWidth) return;
          var tr = tab.getBoundingClientRect();
          var lr = tablist.getBoundingClientRect();
          var tPad = 8;
          if (tr.right > lr.right - tPad) tablist.scrollLeft += tr.right - (lr.right - tPad);
          else if (tr.left < lr.left + tPad) tablist.scrollLeft -= (lr.left + tPad) - tr.left;
        });
        selectTab(tabs[0], false);
        for (var i = 0; i < tabs.length; i++) {
          (function(tab, idx) {
            tab.addEventListener("click", function() { selectTab(tab, false); });
            tab.addEventListener("keydown", function(e) {
              var next = -1;
              if (e.key === "ArrowRight") next = (idx + 1) % tabs.length;
              else if (e.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
              else if (e.key === "Home") next = 0;
              else if (e.key === "End") next = tabs.length - 1;
              if (next !== -1) {
                e.preventDefault();
                selectTab(tabs[next], true);
              }
            });
          })(tabs[i], i);
        }
        for (var k = 0; k < panels.length; k++) {
          panels[k].addEventListener("beforematch", function(ev) {
            var id = ev.currentTarget.getAttribute("aria-labelledby");
            var owner = tabs.find(function(t) { return t.id === id; });
            if (owner) selectTab(owner, false);
          });
        }
      }
    })();
  </script>
</body>
</html>
`;
}

// The self-test suite lives in generate-html-report-selftest.mjs and is loaded only for --self-test, so normal report rendering never parses it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./generate-html-report-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("generate-html-report-selftest.mjs")) throw err;
    console.error("ERROR: node generate-html-report.mjs --self-test needs generate-html-report-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    HTML_REPORT_MODULE_URL: import.meta.url,
    HTML_REPORT_VERSION,
    renderHtmlReport,
  });
}

// The CLI body is a function, not a module-level block, so the --self-test branch can return while the suite loads
// asynchronously; a top-level await here would make this module asynchronous, and `require()` of it would fail.
function runCli() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        input: { type: "string" },
        out: { type: "string" },
        "preview-href": { type: "string" },
        title: { type: "string" },
        "inline-screenshots": { type: "boolean", default: false },
        "self-test": { type: "boolean", default: false },
        filter: { type: "string" }, // with --self-test: the sections to run (sections-selftest.mjs reads it)
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }
  try {
    if (values.help) {
      console.log("Usage: node skill/scripts/generate-html-report.mjs [--input summary.json --out report.html] [--preview-href ./preview-shell.html] [--title name] [--inline-screenshots] [--self-test] [--help]");
      process.exit(0);
    }
    if (values["self-test"]) {
      runSelfTest().then(
        (code) => process.exit(code),
        (err) => {
          console.error(`ERROR: ${safeErr(err)}`);
          process.exit(errorExitCode(err));
        }
      );
      return;
    }
    if (!values.input || !values.input.trim() || !values.out || !values.out.trim()) {
      console.error("Error: non-empty --input <summary.json> and --out <report.html> are required unless --self-test is passed.");
      process.exit(2);
    }
    if (values["preview-href"] !== undefined && !values["preview-href"].trim()) {
      console.error("Error: --preview-href must be a non-empty URL or relative path.");
      process.exit(2);
    }
    if (values.title !== undefined && !values.title.trim()) {
      console.error("Error: --title must be a non-empty string.");
      process.exit(2);
    }
    const inPath = resolve(values.input);
    let inLst = null;
    try {
      inLst = lstatSync(inPath);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        console.error(`Error: Input file not found: ${escCtl(inPath)}`);
        process.exit(2);
      }
      throw err;
    }
    if (inLst.isSymbolicLink() && !existsSync(inPath)) {
      console.error(`Error: Input file is a broken symlink: ${escCtl(inPath)}`);
      process.exit(2);
    }
    const inSt = statSync(inPath);
    if (!inSt.isFile()) {
      console.error(`Error: Input path is not a regular file: ${escCtl(inPath)}`);
      process.exit(2);
    }
    if (inSt.size > 50_000_000) {
      console.error(`Error: Input file exceeds 50 MB limit (${inSt.size} bytes): ${escCtl(inPath)}`);
      process.exit(2);
    }
    const outGitRoot = findGitRoot(dirname(resolve(values.out)));
    const outRoots = [findGitRoot(dirname(inPath)) || dirname(inPath), ...(outGitRoot ? [outGitRoot] : [])];
    let outHtml;
    try {
      outHtml = assertWritableOutputFile(values.out, "--out", { rootDirs: outRoots });
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(2);
    }
    const rawInput = decodeSourceBytes(readFileSync(inPath));
    if (rawInput === null) {
      console.error(`Error: Input file contains binary or undecodable bytes: ${escCtl(inPath)}`);
      process.exit(2);
    }
    const summaryData = JSON.parse(rawInput.replace(/^\uFEFF/, ""));
    const writtenHtml = writeValidatedOutputFile(
      values.out,
      renderHtmlReport(summaryData, {
        previewHref: values["preview-href"],
        title: values.title,
        inlineScreenshots: Boolean(values["inline-screenshots"]),
        baseDir: dirname(inPath),
      }),
      { label: "--out", rootDirs: outRoots }
    );
    console.log(`DSAF_HTML_REPORT_WRITTEN: ${escCtl(writtenHtml)}`);
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(errorExitCode(err));
  }
}

if (isDirectCliEntry(import.meta.url)) runCli();
