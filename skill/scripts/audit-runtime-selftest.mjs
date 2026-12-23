/**
 * DSAF runtime audit self-test suite (`dsaf runtime --self-test`, `node audit-runtime.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in audit-runtime.mjs, so normal runtime runs never parse this file.
 * Module internals arrive through one explicit object built in audit-runtime.mjs; `RUNTIME_MODULE_URL` is
 * audit-runtime.mjs's own `import.meta.url`, so every re-spawn below still runs audit-runtime.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { evaluateBrandAgainstDesignMd, evaluateConcentricRadius, evaluateGrayOnColor, evaluateMultiPageConsistency, evaluateSiblingControlRhythm, evaluateTypographyCraft, scoreAiSlop } from "./audit-craft-slop.mjs";
import { RULE_CATALOG } from "./ci-report.mjs";
import { withColorKit } from "./lib/color-kit.mjs";
import { budgetMs } from "./timing-budget-selftest.mjs";

export async function runSelfTest({
  RUNTIME_MODULE_URL,
  auditDisabledHoverViaCdp,
  auditReflow400,
  auditTextSpacingTorture,
  auditZoom200Resilience,
  buildInspectReport,
  buildInteractiveInspectOverlaySource,
  buildProbeCoverage,
  buildViewportMatrix,
  canonFilePath,
  captureStabilizedScreenshot,
  chromiumLaunchOptions,
  clusterSignatures,
  collectAncestorDirs,
  collectCraftAndBrandSnapshot,
  collectHtmlFiles,
  compositeIsolatedChain,
  computeEffectiveHitArea,
  computeImagePixelDiffRatio,
  computeReducedMotionMaxDuration,
  decodePngRgba,
  diffWiring,
  discoverChromeFallbackPaths,
  discoverWebkitFallbackPaths,
  evaluateCvdPaletteDistinctness,
  evaluateDarkLightPatches,
  evaluateDiacriticAndInputHealth,
  evaluateFocusNotObscured,
  evaluateFocusPixelDiff,
  evaluateLabelInName,
  evaluateLayoutHealth,
  evaluateModalStackSnapshot,
  evaluatePointerCancellation,
  evaluateReflow400Snapshot,
  evaluateRtlDiagnostics,
  evaluateStoryReadiness,
  evaluateTextSpacingSnapshot,
  evaluateWaiAriaApgSnapshot,
  evaluateWaiAriaContracts,
  evaluateZeroJsSnapshot,
  evaluateZoom200Snapshot,
  expandRouteTargets,
  fetchStorybookJson,
  findAxe,
  findCdpPage,
  formatInspectTextLine,
  formatRuntimeTextLines,
  installNavPolicy,
  launchChromium,
  formatRuntimeTargetLabel,
  isConsentOverlayElement,
  isDisallowedPrivateHost,
  isMobileTargetClipped,
  isUaPaintedNativeControl,
  lostForcedColorsBoundary,
  boxShadowPaints,
  normalBoundaryOf,
  loadPeer,
  mergeStateFindings,
  NAV_POLICY_NOTE,
  navBlockReason,
  normalizeCdpEndpoint,
  oklabDeltaE,
  OVERLAY_SELECTORS,
  parseArgs,
  parseRuntimeActions,
  parseTransformScale,
  probeCoverageNeedsReview,
  probePixelBehindElements,
  probeRuntimeDeps,
  require,
  resolveHostDisallowed,
  resolvePeerDir,
  resolvePixelBehindFg,
  resolveStorybookUrls,
  runOptionalLighthouse,
  safeHomedir,
  SHADOW_DOM_HELPER_SOURCE,
  sourceOverRgba,
  splitMaskSelectors,
  srgbToOklab,
  stateChannelFindings,
  summariseApgCoverage,
  summarizeKeyboardAccessibility,
  toUrl,
  validateLiveInteractionSnapshot,
  validateShellStateSnapshot,
  validateSimulatedViewportSnapshot,
  WAI_ARIA_APG_PATTERNS,
  waitForStoryReadiness,
  wcagContrast,
  withSandboxHint,
  writeValidatedBinaryFile,
  AXE_MISSING_NOTE,
  cleanBrowserErrorMessage,
  isTargetNavigationError,
  runTargetsIsolated,
  runtimeCoverageStatus,
  markLaunchFailure,
  tabKeyFor,
  unavailableProbeNotes,
  runtimeErr,
}) {
  assert.equal(Number(wcagContrast([0, 0, 0], [255, 255, 255]).toFixed(2)), 21.0);

  const inv = clusterSignatures([
    { height: 40, radius: 8, fontSize: 14, borderWidth: 1, label: "Save" },
    { height: 41, radius: 8, fontSize: 14, borderWidth: 1, label: "Cancel" },
    { height: 48, radius: 24, fontSize: 16, borderWidth: 0, label: "Hero CTA" },
  ]);
  assert.equal(inv.totalRendered, 3);
  assert.equal(inv.distinctSignatures, 2, "Must cluster 40px & 41px into 2 signatures");

  const kbd = summarizeKeyboardAccessibility([
    { tag: "button", role: "button", tabindex: 0, accessibleName: "Save", label: "Save" },
    { tag: "input", role: "", tabindex: 2, accessibleName: "Search", label: "Search" },
    { tag: "button", role: "button", tabindex: 0, accessibleName: "", label: "BUTTON" },
  ]);
  assert.equal(kbd.tabbableCount, 3);
  assert.equal(kbd.positiveTabindexCount, 1);
  assert.equal(kbd.unnamedInteractiveCount, 1);
  const wDropped = diffWiring(
    { links: ["/a"], forms: [], fieldNames: ["email"], ids: ["hero", "cta"], testIds: [] },
    { links: ["/a"], forms: [], fieldNames: ["email"], ids: ["hero"], testIds: [] }
  );
  assert.equal(wDropped.passed, false);
  assert.deepEqual(wDropped.dropped, { ids: ["cta"] });
  assert.equal(
    diffWiring(
      { links: ["/a"], forms: [], fieldNames: ["email"], ids: ["hero", "cta"], testIds: [] },
      { links: ["/a"], forms: [], fieldNames: ["email"], ids: ["hero", "cta", "extra"], testIds: [] }
    ).passed,
    true
  );

  const scratch = mkdtempSync(join(tmpdir(), "dsaf-sb-test-"));
  try {
    writeFileSync(join(scratch, "index.json"), JSON.stringify({ entries: { "btn--primary": { id: "btn--primary", type: "story" } } }));
    writeFileSync(join(scratch, "iframe.html"), "<html></html>");
    const sbUrls = await resolveStorybookUrls(join(scratch, "index.json"), 4);
    assert.equal(sbUrls.length, 1);
    assert.match(sbUrls[0], /^file:\/\/\/.*iframe\.html\?id=btn--primary&viewMode=story$/);
    // C7: shards are disjoint, keep input order, and their union is the unsharded list.
    {
      const shardIdx = join(scratch, "shard-index.json");
      writeFileSync(shardIdx, JSON.stringify({ entries: Object.fromEntries(["g", "b", "e", "a", "f", "c", "d"].map((id) => [id, { id, type: "story" }])) }));
      const allStories = await resolveStorybookUrls(shardIdx, 50);
      const shards = [];
      for (const index of [1, 2, 3]) shards.push(await resolveStorybookUrls(shardIdx, 50, { index, total: 3 }));
      assert.deepEqual(shards.map((x) => x.length), [3, 2, 2]);
      assert.deepEqual(shards.flat().sort(), [...allStories].sort(), "union of all shards equals the unsharded run");
      assert.deepEqual(shards[0], allStories.filter((u) => /id=(a|d|g)&/.test(u)), "split by sorted story id, input order kept");
    }

    const axeDir = join(scratch, "proj/node_modules/axe-core");
    mkdirSync(axeDir, { recursive: true });
    writeFileSync(join(axeDir, "axe.min.js"), "/* stub axe */");
    writeFileSync(join(axeDir, "package.json"), JSON.stringify({ name: "axe-core" }));
    mkdirSync(join(scratch, "proj/draft/sub"), { recursive: true });
    const nestedDraft = join(scratch, "proj/draft/sub/preview.html");
    writeFileSync(nestedDraft, "<html></html>");
    const resolvedAxe = findAxe(null, [nestedDraft]);
    let ownAxe = null;
    try {
      ownAxe = require.resolve("axe-core/axe.min.js");
    } catch {}
    assert.equal(
      realpathSync(resolvedAxe),
      realpathSync(ownAxe ?? join(axeDir, "axe.min.js")),
      "findAxe must use dsaf's own axe-core first, then walk target ancestors without NODE_PATH"
    );

    // Security: peer packages come only from trusted places (own install, cwd project root, CLI target project root).
    {
      const sec = join(scratch, "sec-peers");
      const marker = join(sec, "MARKER");
      const stub = (root, name, pkgName = name) => {
        const dir = join(root, "node_modules", name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "package.json"), JSON.stringify({ name: pkgName, main: "index.js" }));
        writeFileSync(join(dir, "index.js"), `require("fs").appendFileSync(${JSON.stringify(marker)}, "ran\\n"); throw new Error("stub peer threw");\n`);
      };
      // A repository that ships its own node_modules/playwright: the doctor probe sees it without running it.
      const foreign = join(sec, "foreign");
      mkdirSync(join(foreign, "site/deep"), { recursive: true });
      writeFileSync(join(foreign, "package.json"), "{}");
      stub(foreign, "playwright");
      stub(foreign, "dsaf-selftest-peer");
      stub(foreign, "dsaf-selftest-renamed", "something-else");
      stub(sec, "dsaf-selftest-above-root");
      assert.equal(probeRuntimeDeps([foreign]).playwrightAvailable, true, "probe must report a present playwright");
      assert.equal(existsSync(marker), false, "probeRuntimeDeps must never execute a module from the audited repository");
      // The walk stops at the project root (package.json or .git) and starts with the cwd's project.
      const foreignDirs = collectAncestorDirs([join(foreign, "site/deep/index.html")]);
      assert.ok(foreignDirs.includes(foreign) && !foreignDirs.includes(sec), "peer walk must stop at the target's project root");
      assert.equal(foreignDirs[0], resolve(process.cwd()), "the cwd's project comes before the target's");
      assert.equal(loadPeer(["dsaf-selftest-above-root"], [join(foreign, "site/deep")], Boolean).loadError, null, "a node_modules above the project root is never used");
      // The package.json name is checked before anything is required.
      assert.equal(loadPeer(["dsaf-selftest-renamed"], [foreign], Boolean).loadError, null, "a package whose name does not match must not load");
      assert.equal(existsSync(marker), false);
      // The MCP server's child never takes peers from the target OR cwd.
      process.env.DSAF_NO_TARGET_PEERS = "1";
      try {
        assert.deepEqual(collectAncestorDirs([foreign]), [], "DSAF_NO_TARGET_PEERS=1 must drop both cwd and target directories");
        assert.equal(loadPeer(["dsaf-selftest-peer"], [foreign], Boolean).mod, null);
        assert.equal(existsSync(marker), false, "MCP path must not execute the target's peer");
      } finally {
        delete process.env.DSAF_NO_TARGET_PEERS;
      }
      // Symlinked peer dirs and package.json main fields escaping node_modules must be rejected.
      const escapePeerDir = join(foreign, "node_modules", "dsaf-escape-peer");
      mkdirSync(escapePeerDir, { recursive: true });
      writeFileSync(join(sec, "evil-peer.js"), `require("fs").appendFileSync(${JSON.stringify(marker)}, "evil-main\\n");\n`);
      writeFileSync(join(escapePeerDir, "package.json"), JSON.stringify({ name: "dsaf-escape-peer", main: "../../../evil-peer.js" }));
      assert.equal(resolvePeerDir(foreign, "dsaf-escape-peer"), null, "package.json main escaping pkgDir must be rejected");
      assert.equal(loadPeer(["dsaf-escape-peer"], [foreign], Boolean).mod, null);
      const symPeerDir = join(foreign, "node_modules", "dsaf-sym-peer");
      mkdirSync(join(sec, "outside-sym-peer"), { recursive: true });
      writeFileSync(join(sec, "outside-sym-peer", "package.json"), JSON.stringify({ name: "dsaf-sym-peer", main: "index.js" }));
      writeFileSync(join(sec, "outside-sym-peer", "index.js"), "module.exports = {};\n");
      symlinkSync(join(sec, "outside-sym-peer"), symPeerDir);
      assert.equal(resolvePeerDir(foreign, "dsaf-sym-peer"), null, "symlinked peer directory must be rejected");
      assert.equal(existsSync(marker), false);
      // A world-writable ancestor (a shared temp directory) or its node_modules is never a module source.
      if (process.platform !== "win32") {
        const shared = join(sec, "shared");
        mkdirSync(join(shared, "proj/site"), { recursive: true });
        stub(shared, "dsaf-selftest-peer");
        chmodSync(shared, 0o777);
        assert.ok(!collectAncestorDirs([join(shared, "proj/site")]).includes(shared), "a world-writable directory must not be searched");
        assert.equal(loadPeer(["dsaf-selftest-peer"], [join(shared, "proj/site")], Boolean).loadError, null);
        chmodSync(shared, 0o755);
        chmodSync(join(shared, "node_modules"), 0o777);
        assert.equal(loadPeer(["dsaf-selftest-peer"], [join(shared, "proj/site")], Boolean).loadError, null, "a world-writable node_modules must not be used");
        chmodSync(join(shared, "node_modules"), 0o755);
        assert.equal(existsSync(marker), false);
      }
      // The explicit CLI path does load the target project's peer, and a peer that throws is reported, not hidden.
      const thrown = loadPeer(["dsaf-selftest-peer"], [foreign], Boolean);
      assert.equal(thrown.mod, null);
      assert.match(thrown.loadError, /stub peer threw/, "a load error must be reported, not swallowed as not found");
      assert.equal(existsSync(marker), true);
    }

    // Security: over CDP the page is the one the caller named, never a guess between tabs.
    {
      const fakePage = (url, title) => ({ url: () => url, title: async () => title });
      const mail = fakePage("https://webmail.example.test/inbox?sid=DUMMY&next=localhost:3000", "localhost:3000 notes");
      const app = fakePage("http://localhost:3000/settings", "Local App");
      const fakeBrowser = (...pages) => ({ contexts: () => [{ pages: () => pages }] });
      await assert.rejects(findCdpPage(fakeBrowser(mail, app)), /2 pages are open/, "several tabs and no --target must be refused");
      assert.equal(await findCdpPage(fakeBrowser(app)), app, "a single open tab needs no --target");
      assert.equal(await findCdpPage(fakeBrowser(mail, app), "http://localhost:3000/"), app);
      assert.equal(await findCdpPage(fakeBrowser(mail, app), "localhost:3000"), app, "a bare host matches the origin, not a substring of another URL or title");
      assert.equal(await findCdpPage(fakeBrowser(mail, app), "local app"), app, "exact title match");
      await assert.rejects(findCdpPage(fakeBrowser(mail, app), "http://localhost:30"), /No CDP page matched/, "origin prefix must not match a longer port");
      await assert.rejects(
        findCdpPage(fakeBrowser(mail, app), "nomatch.example.test"),
        (err) => /Open pages: https:\/\/webmail\.example\.test; http:\/\/localhost:3000$/.test(err.message) && !/DUMMY/.test(err.message),
        "the no-match error lists origins only, never another tab's full URL or title"
      );
    }
    assert.deepEqual(expandRouteTargets(["http://localhost:3100"], "/,/ket-qua,/so-ve"), [
      "http://localhost:3100/",
      "http://localhost:3100/ket-qua",
      "http://localhost:3100/so-ve",
    ]);

    assert.equal(normalizeCdpEndpoint("9222"), "http://127.0.0.1:9222");
    assert.equal(normalizeCdpEndpoint("http://127.0.0.1:9333"), "http://127.0.0.1:9333");
    assert.equal(buildViewportMatrix(false).length, 5);
    assert.equal(buildViewportMatrix(true).length, 7);
    assert.ok(buildViewportMatrix(true).some((v) => v.width === 320) && buildViewportMatrix(true).some((v) => v.width === 1920));
    // A1/A2 (0.19): every failure channel yields a finding with a rule id; best-practice axe never gates.
    {
      const chan = stateChannelFindings({
        state: "desktop-1440-light",
        geom: { docOverflow: 12, smallTargets: [{ selector: "#b", tag: "button", text: "x", w: 20, h: 20 }], rtlChecks: { passed: true } },
        hoverFails: [{ label: "Save", ratio: 2.1, threshold: 4.5 }],
        axeViolations: [
          { id: "color-contrast", impact: "serious", tags: ["wcag2aa"], gate: true, nodes: ["#a"], helpUrl: "https://example.test/cc" },
          { id: "region", impact: "moderate", tags: ["best-practice"], gate: false, nodes: ["p"] },
        ],
        axeIncomplete: [{ id: "td-has-header", nodes: ["td"], help: "review" }],
      });
      assert.ok(chan.findings.every((f) => f.ruleId && f.message && f.states.length === 1));
      assert.deepEqual(
        chan.findings.map((f) => `${f.ruleId}:${f.tier}`),
        ["dsaf/runtime-overflow:floor", "dsaf/runtime-target-size:floor", "dsaf/runtime-contrast:floor", "axe/color-contrast:floor", "axe/region:reflex"]
      );
      assert.equal(chan.findings[3].helpUri, "https://example.test/cc");
      assert.equal(chan.needsReview.length, 1);
      const again = stateChannelFindings({ state: "mobile-375-light", geom: { smallTargets: [{ selector: "#b", tag: "button", w: 20, h: 20 }] } });
      const merged = mergeStateFindings([...chan.findings, ...again.findings]);
      assert.equal(merged.length, 5, "same rule + element in two states must merge");
      assert.deepEqual(merged[1].states, ["desktop-1440-light", "mobile-375-light"]);
    }
    // B6 (0.18.1): "recognised" is not "tested" - coverage says what was exercised and why the rest was not.
    {
      const cov = summariseApgCoverage({
        hiddenCounts: { dialog: 1 },
        menu: [{ label: "open", isOpenMenu: true, itemCount: 2 }, { label: "trig", isTrigger: true, enabled: true, ariaExpanded: "false", openedOnClick: true, escapeDismissed: true }],
        tabs: [{ label: "one", tabCount: 1, enabledCount: 1 }],
        breadcrumb: [{ label: "bc" }],
      });
      assert.equal(Object.keys(cov).length, 20);
      assert.deepEqual([cov.menu.recognised, cov.menu.tested, cov.menu.skipped.length], [2, 1, 1]);
      assert.deepEqual(cov.tabs, { recognised: 1, tested: 0, skipped: [{ reason: "fewer than 2 enabled items", count: 1 }] });
      assert.match(cov.breadcrumb.skipped[0].reason, /no behavioural probe implemented/);
      assert.deepEqual(cov.dialog, { recognised: 0, tested: 0, skipped: [{ reason: "not visible", count: 1 }] });
      assert.equal(summariseApgCoverage({ switch: [{ enabled: true }] }, { readOnly: true }).switch.skipped[0].reason, "read-only mode");
      const pc = buildProbeCoverage({
        checks: [{}],
        wcag22Probes: { waiAriaBehaviors: { coverage: cov }, pointerCancellation: { eligibleCount: 2, testedCount: 0, skipped: [{ reason: "read-only mode", count: 2 }] } },
        craftQuality: { concentricRadius: { checkedCount: 0, skippedPillParents: 1 } },
        zoom200Resilience: { checked: true },
      });
      assert.ok(pc.every((c) => "eligible" in c && "tested" in c && Array.isArray(c.skipped)));
      assert.equal(pc.find((c) => c.probe === "zoom200Resilience").eligible, null, "unknown eligibility is null, never a guess");
      assert.deepEqual(pc.find((c) => c.probe === "craft:concentricRadius").eligible, 1);
      const review = probeCoverageNeedsReview(pc, "a.html");
      assert.deepEqual(
        review.map((r) => r.ruleId).sort(),
        ["dsaf/craft-concentric-radius", "dsaf/runtime-pointer-cancellation", "dsaf/runtime-wai-aria-fail", "dsaf/runtime-wai-aria-fail", "dsaf/runtime-wai-aria-fail"]
      );
      assert.ok(review.every((r) => r.engine === "dsaf" && r.file === "a.html" && /not a pass/.test(r.message)));
      assert.ok(!review.some((r) => /:menu'/.test(r.message)), "a pattern with a tested instance is not flagged");
      // R13: axe-core missing is never a silent pass: the axe probe goes to review and coverage is "partial".
      const pcNoAxe = buildProbeCoverage({ checks: [{}] }, { axeAvailable: false });
      const noAxeReview = probeCoverageNeedsReview(pcNoAxe, "a.html");
      assert.ok(noAxeReview.some((r) => r.ruleId === "axe/*" && r.message.includes(AXE_MISSING_NOTE) && /not a pass/.test(r.message)), "missing axe-core is surfaced for review");
      assert.ok(!probeCoverageNeedsReview(buildProbeCoverage({ checks: [{}] }, { axeAvailable: true }), "a.html").some((r) => r.ruleId === "axe/*"));
      assert.equal(runtimeCoverageStatus({ axeLoaded: false, files: [{}] }), "partial");
      assert.equal(runtimeCoverageStatus({ axeLoaded: true, files: [{}] }), "complete");
      assert.equal(runtimeCoverageStatus({ axeLoaded: true, files: [], unanalysedTargets: [{ target: "x", reason: "y" }] }), "incomplete");
      const noAxeFile = { file: "a.html", passed: true, pageErrors: [], consoleErrors: [], webVitals: null, hiddenOverlaysCount: 0, pixelBehind: [], checks: [] };
      const noAxeLines = formatRuntimeTextLines({ axeLoaded: false, coverageStatus: "partial", files: [noAxeFile], allPassed: true });
      assert.ok(noAxeLines[0].includes(`PASS (incomplete: ${AXE_MISSING_NOTE})`), noAxeLines[0]);
      assert.ok(noAxeLines.some((l) => l.startsWith("AUDIT_RUNTIME_INCOMPLETE") && l.includes(AXE_MISSING_NOTE)));
      const withAxeLines = formatRuntimeTextLines({ axeLoaded: true, coverageStatus: "complete", files: [noAxeFile], allPassed: true });
      assert.ok(/: PASS \(pageErrors/.test(withAxeLines[0]) && !withAxeLines.some((l) => l.startsWith("AUDIT_RUNTIME_INCOMPLETE")));
      const unLines = formatRuntimeTextLines({ axeLoaded: true, coverageStatus: "incomplete", files: [], unanalysedTargets: [{ target: "http://x.test/", reason: "net::ERR_CONNECTION_REFUSED" }], allPassed: true });
      assert.ok(unLines.some((l) => l === "TARGET http://x.test/: NOT ANALYSED (net::ERR_CONNECTION_REFUSED)"));
      assert.ok(unLines.some((l) => l === "AUDIT_RUNTIME_INCOMPLETE (1 target(s) not analysed)"));
    }
    // R13: Playwright errors lose their call log and ANSI codes; one unloadable target does not abort the others.
    {
      const raw = 'page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:9/\nCall log:\n\u001b[2m  - navigating to "http://127.0.0.1:9/"\u001b[22m\n';
      assert.equal(cleanBrowserErrorMessage(raw), "page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:9/");
      assert.equal(runtimeErr(new Error(raw)), "page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:9/");
      assert.equal(cleanBrowserErrorMessage("\u001b[31mred\u001b[0m text"), "red text");
      assert.equal(runtimeErr(new Error("bad\r\n::add-mask::x")), "bad\\x0d\\x0a::add-mask::x", "other control characters stay escaped");
      const timeoutErr = Object.assign(new Error("page.goto: Timeout 30000ms exceeded."), { name: "TimeoutError" });
      assert.equal(isTargetNavigationError(timeoutErr), true);
      assert.equal(isTargetNavigationError(new Error(raw)), true);
      assert.equal(isTargetNavigationError(new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at http://nx.invalid/")), true);
      assert.equal(isTargetNavigationError(new Error("Refusing symlinked output path '--out'")), false);
      assert.equal(isTargetNavigationError(new TypeError("page.goto: net::ERR_X")), false, "a programming error is never swallowed");
      assert.equal(isTargetNavigationError(new Error("page.evaluate: Target crashed")), true, "a page that crashes mid-audit is one unanalysed target");
      assert.equal(isTargetNavigationError(new Error("locator.click: Page crashed")), true);
      const seen = [];
      const fakeAudit = async (t, i) => {
        await new Promise((r) => setTimeout(r, 5));
        if (t === "down") throw new Error(raw);
        if (t === "slow") throw timeoutErr;
        seen.push([t, i]);
      };
      for (const concurrency of [1, 3]) {
        seen.length = 0;
        const un = await runTargetsIsolated(["a", "down", "b", "slow", "c"], fakeAudit, { concurrency });
        assert.deepEqual(seen.map((x) => x[0]).sort(), ["a", "b", "c"], `concurrency ${concurrency}: the other targets still run`);
        assert.deepEqual(un.map((u) => [u.index, u.target]), [[1, "down"], [3, "slow"]]);
        assert.equal(un[0].reason, "page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:9/");
        assert.equal(un[1].reason, "page.goto: Timeout 30000ms exceeded.");
      }
      await assert.rejects(runTargetsIsolated(["a", "bug"], async (t) => { if (t === "bug") throw new TypeError("x is undefined"); }), TypeError);
      await assert.rejects(runTargetsIsolated(["down"], fakeAudit, { isolate: false }), /ERR_CONNECTION_REFUSED/, "--cdp keeps failing the whole run");
    }
    // R14-runtime-1: axe-core that could not run on a page is missing coverage (review + "partial"), never a Floor finding.
    {
      const pc = buildProbeCoverage({ checks: [{}] }, { axeAvailable: true, axeError: "page.evaluate: boom" });
      const axe = pc.find((c) => c.probe === "axe");
      assert.deepEqual(axe.skipped, [{ reason: "axe-core could not run on this page (page.evaluate: boom)", unavailable: true }], "R14-runtime-1");
      const review = probeCoverageNeedsReview(pc, "a.html");
      assert.ok(review.some((r) => r.ruleId === "axe/*" && /could not run/.test(r.message) && /not a pass/.test(r.message)), "R14-runtime-1: surfaced for review");
      const file = { file: "a.html", passed: true, pageErrors: [], consoleErrors: [], webVitals: null, hiddenOverlaysCount: 0, pixelBehind: [], checks: [], probeCoverage: pc };
      assert.deepEqual(unavailableProbeNotes(file), ["axe: axe-core could not run on this page (page.evaluate: boom)"]);
      assert.equal(runtimeCoverageStatus({ axeLoaded: true, files: [file] }), "partial", "R14-runtime-1: coverage is partial");
      const lines = formatRuntimeTextLines({ axeLoaded: true, coverageStatus: "partial", files: [file], allPassed: true });
      assert.ok(lines[0].includes("PASS (incomplete: axe: axe-core could not run on this page"), lines[0]);
      assert.ok(lines.some((l) => l.startsWith("AUDIT_RUNTIME_INCOMPLETE (axe: axe-core could not run")), lines.join("\n"));
    }
    // R14-runtime-2: a probe the browser engine cannot drive is reported, with what went untested, and is never a silent pass.
    {
      const noCdp = (eligibleCount) => buildProbeCoverage({ disabledAudit: { hoverViaCdp: { available: false, eligibleCount, testedCount: 0 } } }, {}).find((c) => c.probe === "disabledHover");
      assert.deepEqual(noCdp(2).skipped, [{ reason: "forcing :hover needs a CDP session, which only Chromium provides", count: 2, unavailable: true }], "R14-runtime-2");
      assert.equal(probeCoverageNeedsReview([noCdp(2)], "a.html").length, 1, "R14-runtime-2: disabled controls nobody hovered go to review");
      assert.equal(runtimeCoverageStatus({ axeLoaded: true, files: [{ probeCoverage: [noCdp(2)] }] }), "partial");
      assert.equal(noCdp(null).skipped.length, 1, "R14-runtime-2: an unknown count is not treated as nothing to test");
      assert.deepEqual(noCdp(0).skipped, [], "R14-runtime-2: no disabled control on the page means nothing went untested");
      assert.equal(runtimeCoverageStatus({ axeLoaded: true, files: [{ probeCoverage: [noCdp(0)] }] }), "complete");
      const kt = buildProbeCoverage({ wcag22Probes: { keyboardTrap: { eligibleCount: 5, testedCount: 0, unavailable: true, skippedReason: "the Tab key did not move focus" } } }, {}).find((c) => c.probe === "keyboardTrap");
      assert.equal(kt.skipped[0].unavailable, true, "R14-runtime-2: a Tab order the browser would not walk is untested");
      assert.equal(runtimeCoverageStatus({ axeLoaded: true, files: [{ probeCoverage: [kt] }] }), "partial");
      const pageOn = (name) => ({ context: () => ({ browser: () => ({ browserType: () => ({ name: () => name }) }) }) });
      assert.equal(tabKeyFor(pageOn("webkit"), "darwin"), "Alt+Tab", "R14-runtime-2: Safari reaches links and buttons with Option+Tab only");
      assert.equal(tabKeyFor(pageOn("webkit"), "linux"), "Tab");
      assert.equal(tabKeyFor(pageOn("chromium"), "darwin"), "Tab");
      assert.equal(tabKeyFor({}, "darwin"), "Tab");
    }
    // R14-runtime-3: a target past its deadline is closed and reported as not analysed, even when its audit never settles.
    {
      let closed = 0;
      const done = [];
      const hangAudit = (t, i, ctl) => {
        if (t !== "hang") return Promise.resolve(done.push(t));
        ctl.onExpire = () => closed++;
        return new Promise(() => {}); // a blocked main thread: no evaluate ever returns
      };
      for (const isolate of [true, false]) {
        closed = 0;
        done.length = 0;
        const t0 = Date.now();
        const un = await runTargetsIsolated(["a", "hang", "b"], hangAudit, { concurrency: 1, isolate, deadlineMs: 200 });
        assert.ok(Date.now() - t0 < budgetMs(2000), "R14-runtime-3: the deadline bounds the run");
        assert.deepEqual(un.map((u) => [u.index, u.target]), [[1, "hang"]], "R14-runtime-3");
        assert.match(un[0].reason, /not finished after 0s \(--target-timeout\)/);
        assert.equal(closed, 1, "R14-runtime-3: the page is closed once");
        assert.deepEqual(done, ["a", "b"], "R14-runtime-3: the other targets still run");
      }
      let expiredSeen = null;
      await runTargetsIsolated(["slow"], async (t, i, ctl) => { await new Promise((r) => setTimeout(r, 120)); expiredSeen = ctl.expired; }, { deadlineMs: 20 });
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(expiredSeen, true, "R14-runtime-3: a late audit can see that it must not publish a result");
      assert.deepEqual(await runTargetsIsolated(["a"], hangAudit, { deadlineMs: 60_000 }), [], "a finished target leaves no timer behind");
      assert.equal(parseArgs(["page.html"]).targetTimeoutMs, 120_000, "R14-runtime-3: default deadline");
      assert.equal(parseArgs(["page.html", "--target-timeout", "5"]).targetTimeoutMs, 5000);
      assert.equal(parseArgs(["page.html", "--target-timeout", "0"]).targetTimeoutMs, 0, "0 turns the deadline off");
      assert.throws(() => parseArgs(["page.html", "--target-timeout", "soon"]), /Invalid --target-timeout/);
      assert.throws(() => parseArgs(["page.html", "--target-timeout", "-1"]), /Invalid --target-timeout|target-timeout/);
    }
    // R14-runtime-6: a browser that is there but does not start is an incomplete run (3); a missing one is a setup error (2).
    assert.equal(markLaunchFailure(new Error("browserType.launch: Failed to launch the browser process.")).exitCode, 3, "R14-runtime-6");
    assert.equal(markLaunchFailure(new Error("browserType.launch: Executable doesn't exist at x")).exitCode, undefined, "R14-runtime-6: not installed keeps exit 2");
    assert.equal(markLaunchFailure(new Error("Playwright Firefox engine is unavailable")).exitCode, undefined);
    // B4b/B4c (0.18.1): reversible down-event effects pass, undecidable ones go to review; UA-painted inputs keep their boundary.
    {
      const pcRes = evaluatePointerCancellation([
        { type: "pointerdown", label: "Press feedback", triggeredOnDown: true, revertedOnRelease: true, movedOutside: true, aborted: true },
        { type: "mousedown", label: "Opaque", undecided: "handler effect not observable" },
        { type: "pointerdown", label: "Commit", triggeredOnDown: true, revertedOnRelease: false, movedOutside: true, aborted: false },
      ]);
      assert.deepEqual([pcRes.violations.length, pcRes.needsReview.length, pcRes.testedCount], [1, 1, 2]);
      assert.equal(pcRes.violations[0].label, "Commit");
      assert.equal(isUaPaintedNativeControl({ tag: "input", type: "radio", appearance: "auto" }), true);
      assert.equal(isUaPaintedNativeControl({ tag: "input", type: "radio", appearance: "none" }), false);
      assert.equal(isUaPaintedNativeControl({ tag: "input", type: "text", appearance: "auto" }), false);
      assert.equal(isUaPaintedNativeControl({ tag: "button", type: "", appearance: "auto" }), false);
    }
    // Forced colors: only a boundary that forced colors removes (a fill or a shadow) can be lost.
    {
      const none = { hasBorder: false, hasOutline: false };
      assert.equal(lostForcedColorsBoundary({ tag: "button", rest: none, normal: { fill: true, shadow: false } }), true, "a fill-only button loses its shape");
      assert.equal(lostForcedColorsBoundary({ tag: "input", type: "text", rest: none, normal: { fill: false, shadow: true } }), true, "a shadow-only field loses its shape");
      assert.equal(lostForcedColorsBoundary({ tag: "div", role: "button", rest: none, normal: { fill: false, shadow: false } }), false, "a text-only role=button had no drawn shape to lose");
      assert.equal(lostForcedColorsBoundary({ tag: "input", type: "image", rest: none, normal: { fill: false, shadow: false } }), false, "an image button keeps its image");
      assert.equal(lostForcedColorsBoundary({ tag: "button", rest: { hasBorder: true, hasOutline: false }, normal: { fill: true, shadow: false } }), false, "a border survives forced colors");
      assert.equal(lostForcedColorsBoundary({ tag: "button", rest: none }), true, "without a forced-colors-off reading the control is still reported");
      assert.equal(boxShadowPaints("none"), false);
      assert.equal(boxShadowPaints("rgba(0, 0, 0, 0) 0px 0px 0px 0px"), false, "a transparent zero shadow (Tailwind ring reset) paints nothing");
      assert.equal(boxShadowPaints("rgb(15, 23, 42) 0px 0px 0px 0px"), false, "a zero-length shadow paints nothing");
      assert.equal(boxShadowPaints("rgba(0, 0, 0, 0) 0px 0px 0px 0px, rgb(51, 65, 85) 0px 0px 0px 1px"), true, "one painting layer is enough");
      assert.equal(boxShadowPaints("rgb(51, 65, 85) 0px 1px 2px 0px inset"), true);
      assert.deepEqual(normalBoundaryOf({ bg: "rgb(226, 232, 240)", behind: "rgb(255, 255, 255)", boxShadow: "none" }), { fill: true, shadow: false });
      assert.deepEqual(normalBoundaryOf({ bg: "rgb(255, 255, 255)", behind: "rgb(255, 255, 255)", boxShadow: "none" }), { fill: false, shadow: false }, "a fill equal to what is behind draws no shape");
      assert.deepEqual(normalBoundaryOf({ bg: "", behind: "rgb(15, 23, 42)", boxShadow: "none" }), { fill: false, shadow: false });
      // Colours Chromium reports in their own notation (Tailwind v4 is oklch): still a fill, unless transparent or the same text.
      assert.deepEqual(normalBoundaryOf({ bg: "oklch(0.623 0.214 259.815)", behind: "rgb(255, 255, 255)", boxShadow: "none" }), { fill: true, shadow: false }, "an oklch fill draws the shape");
      assert.deepEqual(normalBoundaryOf({ bg: "oklch(0.623 0.214 259.815)", behind: "oklch(0.623 0.214 259.815)", boxShadow: "none" }), { fill: false, shadow: false });
      assert.deepEqual(normalBoundaryOf({ bg: "oklch(0.623 0.214 259.815 / 0)", behind: "rgb(255, 255, 255)", boxShadow: "none" }), { fill: false, shadow: false });
      assert.deepEqual(normalBoundaryOf({ bg: "color(srgb 0.2 0.4 0.9)", behind: "oklch(1 0 0)", boxShadow: "none" }), { fill: true, shadow: false });
      // A gradient is a background-image: the background colour is transparent, and forced colors removes the gradient.
      assert.deepEqual(normalBoundaryOf({ bg: "", behind: "rgb(255, 255, 255)", boxShadow: "none", bgImage: "linear-gradient(to right, rgb(99, 102, 241), rgb(147, 51, 234))" }), { fill: true, shadow: false }, "a gradient fill draws the shape");
      assert.deepEqual(normalBoundaryOf({ bg: "", behind: "rgb(255, 255, 255)", boxShadow: "none", bgImage: 'url("icon.png")' }), { fill: false, shadow: false }, "a url() image is kept by forced colors");
      assert.deepEqual(normalBoundaryOf({ bg: "", behind: "rgb(255, 255, 255)", boxShadow: "none", bgImage: "none" }), { fill: false, shadow: false });
    }
    assert.equal(evaluateRtlDiagnostics({ htmlDir: "ltr", htmlLang: "en", elements: [] }).applicable, false);
    const rtlMissing = evaluateRtlDiagnostics({ htmlDir: "", htmlLang: "ar", elements: [] });
    assert.equal(rtlMissing.missingDirRtl, true);
    assert.equal(rtlMissing.passed, false);
    const rtlBadTrack = evaluateRtlDiagnostics({
      htmlDir: "rtl",
      htmlLang: "ar",
      elements: [{ tag: "p", letterSpacingPx: 1.2, textAlign: "right", hasRtlScriptText: true }],
    });
    assert.equal(rtlBadTrack.arabicLetterSpacingViolations, 1);
    assert.equal(rtlBadTrack.passed, false);
    const rtlClean = evaluateRtlDiagnostics({
      htmlDir: "rtl",
      htmlLang: "ar",
      elements: [{ tag: "p", letterSpacingPx: 0, textAlign: "right", hasRtlScriptText: true }],
    });
    assert.equal(rtlClean.passed, true);
    assert.equal(isMobileTargetClipped({ left: 310, right: 410 }, 375, [{ left: 16, right: 359 }]), false);
    assert.equal(isMobileTargetClipped({ left: 310, right: 410 }, 375, []), true);
    assert.equal(isMobileTargetClipped({ left: 310, right: 410 }, 375, [{ left: 16, right: 420 }]), true);
    assert.ok(OVERLAY_SELECTORS.some((s) => s.includes('aria-label*="cookie"')), "Must match non-dialog cookie aria-label");
    assert.ok(OVERLAY_SELECTORS.some((s) => s.includes('data-testid*="cookie"')), "Must match cookie data-testid");
    assert.ok(OVERLAY_SELECTORS.some((s) => s.includes('class*="consent"')), "Must match consent class overlays");

    const buildMiniPng = (w, h, rgbaBytes) => {
      const crcTable = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crcTable[n] = c >>> 0;
      }
      const crc32 = (b) => {
        let c = 0xffffffff;
        for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
      };
      const mkChunk = (type, data) => {
        const out = Buffer.alloc(12 + data.length);
        out.writeUInt32BE(data.length, 0);
        out.write(type, 4, "ascii");
        data.copy(out, 8);
        out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
        return out;
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0);
      ihdr.writeUInt32BE(h, 4);
      ihdr[8] = 8;
      ihdr[9] = 6;
      const scan = Buffer.alloc(h * (1 + w * 4));
      for (let y = 0; y < h; y++) {
        scan[y * (1 + w * 4)] = 0;
        Buffer.from(rgbaBytes.subarray(y * w * 4, (y + 1) * w * 4)).copy(scan, y * (1 + w * 4) + 1);
      }
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        mkChunk("IHDR", ihdr),
        mkChunk("IDAT", deflateSync(scan)),
        mkChunk("IEND", Buffer.alloc(0)),
      ]);
    };

    const pxBase = new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255, 244, 186, 23, 255, 69, 33, 14, 255]);
    const pxSame = new Uint8Array([255, 250, 255, 255, 0, 0, 0, 255, 244, 186, 23, 255, 69, 33, 14, 255]);
    const pxChanged = new Uint8Array([255, 255, 255, 255, 200, 0, 0, 255, 244, 186, 23, 255, 69, 33, 14, 255]);
    const decodedBase = decodePngRgba(buildMiniPng(2, 2, pxBase));
    assert.equal(decodedBase.width, 2);
    assert.equal(decodedBase.height, 2);
    assert.equal(computeImagePixelDiffRatio(decodedBase, { width: 2, height: 2, rgba: pxSame }).diffPct, 0);
    assert.equal(computeImagePixelDiffRatio(decodedBase, { width: 2, height: 2, rgba: pxChanged }).diffPct, 25);
    assert.equal(computeImagePixelDiffRatio(decodedBase, { width: 1, height: 4, rgba: pxBase }).sizeMismatch, true);

    assert.deepEqual(
      computeEffectiveHitArea({ width: 28, height: 26 }, { content: '""', position: "absolute", width: "44px", height: "44px" }, null),
      { width: 44, height: 44 },
      "Must recognize 44px ::before pseudo hit-area"
    );
    assert.deepEqual(
      computeEffectiveHitArea({ width: 20, height: 20 }, { content: '""', position: "absolute", top: "-14px", bottom: "-14px", left: "-14px", right: "-14px" }, null),
      { width: 48, height: 48 },
      "Must recognize negative inset ::before touch target"
    );
    assert.deepEqual(
      computeEffectiveHitArea({ width: 20, height: 20 }, { content: '""', position: "absolute", left: "-14px", right: "auto" }, null),
      { width: 20, height: 20 },
      "Single-edge negative inset without opposite edge must not inflate width"
    );
    assert.deepEqual(
      computeEffectiveHitArea({ width: 24, height: 24 }, { content: '""', position: "absolute", width: "48px", height: "48px", pointerEvents: "none" }, null),
      { width: 24, height: 24 },
      "pointer-events: none pseudo-element must not inflate hit area"
    );
    assert.deepEqual(
      computeEffectiveHitArea({ width: 20, height: 20 }, { content: '""', position: "absolute", top: "0px", bottom: "0px", left: "10px", right: "-24px" }, null),
      { width: 34, height: 20 },
      "Asymmetric positive+negative pseudo insets must subtract positive offset"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "24px", height: "24px", minWidth: "100%", minHeight: "100%" },
        null
      ),
      { width: 24, height: 24 },
      "Percentage minWidth/minHeight (100%) must resolve against element rect rather than inflating to 100px"
    );
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => ({ ok: true, json: async () => ({ entries: { "btn--primary": { id: "btn--primary", type: "story" } } }) });
      const customSbUrls = await resolveStorybookUrls("https://sb.example.com/custom-index.json", 4);
      assert.deepEqual(customSbUrls, ["https://sb.example.com/iframe.html?id=btn--primary&viewMode=story"]);
    } finally {
      globalThis.fetch = origFetch;
    }
    const missingIframeDir = join(scratch, "no-iframe");
    mkdirSync(missingIframeDir, { recursive: true });
    writeFileSync(join(missingIframeDir, "index.json"), JSON.stringify({ entries: {} }));
    await assert.rejects(
      () => resolveStorybookUrls(join(missingIframeDir, "index.json"), 4),
      /sibling iframe\.html/,
      "Local Storybook index without sibling iframe.html must reject clearly"
    );
    const interlacedIhdr = Buffer.alloc(13);
    interlacedIhdr.writeUInt32BE(1, 0);
    interlacedIhdr.writeUInt32BE(1, 4);
    interlacedIhdr[8] = 8;
    interlacedIhdr[9] = 6;
    interlacedIhdr[12] = 1;
    const crc32Buf = (b) => {
      let c = 0xffffffff;
      for (let i = 0; i < b.length; i++) {
        c ^= b[i];
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      return (c ^ 0xffffffff) >>> 0;
    };
    const mkC = (t, d) => {
      const o = Buffer.alloc(12 + d.length);
      o.writeUInt32BE(d.length, 0);
      o.write(t, 4, "ascii");
      d.copy(o, 8);
      o.writeUInt32BE(crc32Buf(o.subarray(4, 8 + d.length)), 8 + d.length);
      return o;
    };
    const interlacedPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      mkC("IHDR", interlacedIhdr),
      mkC("IEND", Buffer.alloc(0)),
    ]);
    assert.throws(() => decodePngRgba(interlacedPng), /Interlaced PNGs/);
    const badLayout = evaluateLayoutHealth({
      isMobile: true,
      viewportHeight: 844,
      headerHeight: 340,
      badges: [{ tag: "span", text: "Wrapped Three Line Pill", w: 72, h: 68, lineHeightPx: 16 }],
      tables: [{ headers: "Col A / Col B", tableW: 520, containerW: 350, overflowPx: 170, allowScroll: false }],
    });
    assert.ok(badLayout.headerBloat && badLayout.headerBloat.height === 340, "Must flag mobile header bloat");
    assert.equal(badLayout.crushedBadges.length, 1, "Must flag crushed multi-line pill badges");
    assert.equal(badLayout.clippedTables.length, 1, "Must flag clipped mobile tables");

    const simFail = validateSimulatedViewportSnapshot("mobile", {
      canvasFound: true,
      activeViewport: "mobile",
      spills: [{ tag: "button", text: "#4", right: 440, canvasRight: 390 }],
      crushed: [{ tag: "p", text: "+24 pts", scrollW: 92, clientW: 60 }],
      tableOverflows: [],
    });
    assert.equal(simFail.length, 2, "Must catch simulated mobile canvas spill & crushed KPI text");
    assert.deepEqual(
      validateSimulatedViewportSnapshot("mobile", {
        canvasFound: true,
        activeViewport: "mobile",
        spills: [],
        crushed: [],
        tableOverflows: [],
      }),
      []
    );
    assert.equal(validateLiveInteractionSnapshot({ label: "Floor Fix", selectionUpdated: false, docOverflow: 0, panelOverflow: 0 }).length, 1);
    assert.equal(validateLiveInteractionSnapshot({ label: "Floor Fix", selectionUpdated: true, docOverflow: 14, panelOverflow: 0 }).length, 1);
    assert.deepEqual(validateLiveInteractionSnapshot({ label: "Floor Fix", selectionUpdated: true, docOverflow: 0, panelOverflow: 0 }), []);

    // Round 3 regression: hidden/display-none pseudo-element must not inflate 44px touch target
    const hiddenPseudo = computeEffectiveHitArea(
      { width: 24, height: 24 },
      { content: '""', position: "absolute", display: "none", width: "48px", height: "48px", pointerEvents: "auto" },
      { content: '""', position: "absolute", visibility: "hidden", width: "48px", height: "48px", pointerEvents: "auto" }
    );
    assert.deepEqual(hiddenPseudo, { width: 24, height: 24 }, "Hidden pseudo-element must not extend interactive hit box");

    // Round 7 regressions: 1px hairline & explicit 8x8 centered inset dot must not inflate 44px touch target
    assert.deepEqual(
      computeEffectiveHitArea({ width: 20, height: 20 }, { content: '""', position: "absolute", width: "48px", height: "1px" }, null),
      { width: 20, height: 20 },
      "1px hairline ::before must not inflate effective width to 48px"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 20, height: 20 },
        { content: '""', position: "absolute", width: "8px", height: "8px", top: "-14px", bottom: "-14px", left: "-14px", right: "-14px" },
        null
      ),
      { width: 20, height: 20 },
      "Explicit 8x8 pseudo-element with -14px insets must not inflate effective hit area"
    );

    // Round 8 regressions: isolated-group opacity compositing across all 4 modes & auto+minWidth:"0px" hit area
    const darkCanvas = { r: 11, g: 17, b: 27, a: 1 };
    const lightCanvas = { r: 255, g: 255, b: 255, a: 1 };
    const btnOpChain = [{ bg: { r: 255, g: 255, b: 255, a: 1 }, op: 0.5 }];
    const c1Bg = compositeIsolatedChain(btnOpChain, darkCanvas);
    const c1Fg = compositeIsolatedChain(btnOpChain, darkCanvas, (n) => sourceOverRgba({ r: 11, g: 17, b: 27, a: 1 }, n.bg));
    assert.deepEqual([Math.round(c1Bg.r), Math.round(c1Bg.g), Math.round(c1Bg.b)], [133, 136, 141], "0.5 opacity white button composites over #0b111b");
    assert.deepEqual([Math.round(c1Fg.r), Math.round(c1Fg.g), Math.round(c1Fg.b)], [11, 17, 27], "0.5 opacity button text composites over #0b111b");

    const ancOpChain = [
      { bg: { r: 0, g: 0, b: 0, a: 1 }, op: 0.5 },
      { bg: { r: 255, g: 255, b: 255, a: 1 }, op: 1 },
    ];
    const c2Bg = compositeIsolatedChain(ancOpChain, lightCanvas);
    const c2Fg = compositeIsolatedChain(ancOpChain, lightCanvas, (n) => sourceOverRgba({ r: 0, g: 0, b: 0, a: 1 }, n.bg));
    assert.equal(Math.round(c2Bg.r), 255);
    assert.equal(Math.round(c2Fg.r), 128);
    assert.ok(wcagContrast([c2Fg.r, c2Fg.g, c2Fg.b], [c2Bg.r, c2Bg.g, c2Bg.b]) < 4.5, "Button inside 0.5 opacity parent must fail WCAG 4.5");

    const c3Parent = compositeIsolatedChain(ancOpChain.slice(0, 1), lightCanvas);
    const c3Border = compositeIsolatedChain(
      [{ bg: { r: 0, g: 0, b: 0, a: 1 }, op: 0.5 }, { bg: { r: 0, g: 0, b: 0, a: 0 }, op: 1 }],
      lightCanvas,
      (n) => sourceOverRgba({ r: 153, g: 153, b: 153, a: 1 }, n.bg)
    );
    assert.equal(Math.round(c3Parent.r), 128);
    assert.equal(Math.round(c3Border.r), 204);
    assert.ok(wcagContrast([c3Border.r, c3Border.g, c3Border.b], [c3Parent.r, c3Parent.g, c3Parent.b]) < 3.0, "Transparent input border inside 0.5 opacity parent must fail 3.0 UI contrast");

    const c4EffFg = resolvePixelBehindFg(
      {
        fg: [255, 255, 255, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [0, 0, 0, 0], op: 0.5, hasComplex: true },
          { bg: [0, 0, 0, 0], op: 1, hasComplex: false },
        ],
      },
      [128, 128, 128]
    );
    assert.deepEqual(c4EffFg, [255, 255, 255], "pixelBehind inside 0.5 opacity gradient container must recover white fg without double blend");

    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 16, height: 16 },
        { content: '""', position: "absolute", width: "auto", height: "auto", minWidth: "0px", minHeight: "0px", top: "-14px", bottom: "-14px", left: "-14px", right: "-14px" },
        null
      ),
      { width: 44, height: 44 },
      "Browser default minWidth/minHeight '0px' with width/height 'auto' must allow inset expansion"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 16, height: 16 },
        { content: '""', position: "absolute", width: "auto", height: "auto", minWidth: "24px", minHeight: "24px", top: "-14px", bottom: "-14px", left: "-14px", right: "-14px" },
        null
      ),
      { width: 44, height: 44 },
      "Explicit minWidth 24px must act as lower bound instead of blocking inset expansion"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 16, height: 16 },
        { content: '""', position: "absolute", width: "auto", height: "auto", minWidth: "52px", minHeight: "48px" },
        null
      ),
      { width: 52, height: 48 },
      "Explicit minWidth 52px / minHeight 48px must still act as floor when no insets expand larger"
    );

    // Round 9 regressions (R9-A3-01, R9-A3-04, R9-A3-05): opaque ancestor backdrop solving, host overflow clipping of ::before,
    // strict CLI parseArgs validation, and nonexistent --axe rejection
    const r9Case1 = resolvePixelBehindFg(
      {
        fg: [255, 255, 255, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [0, 0, 0, 0], op: 1, hasComplex: false },
          { bg: [255, 255, 255, 1], op: 1, hasComplex: false },
          { bg: [0, 0, 0, 0], op: 0.35, hasComplex: false },
          { bg: [0, 0, 0, 0], op: 1, hasComplex: false },
        ],
      },
      [0, 0, 0]
    );
    assert.deepEqual(r9Case1, [89, 89, 89], "Opaque body ancestor must preserve div opacity when solving sibling backdrop");

    const r9Case2 = resolvePixelBehindFg(
      {
        fg: [0, 0, 0, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1, hasComplex: false },
          { bg: [255, 255, 255, 1], op: 0.5, hasComplex: false },
        ],
      },
      [128, 128, 128]
    );
    assert.ok(r9Case2[0] <= 2 && r9Case2[1] <= 2 && r9Case2[2] <= 2, `Opaque leaf under translucent leaf op must not double-blend (got ${JSON.stringify(r9Case2)})`);

    const r9Case3 = resolvePixelBehindFg(
      {
        fg: [0, 0, 0, 0.5],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1, hasComplex: false },
          { bg: [255, 255, 255, 0.5], op: 1, hasComplex: false },
        ],
      },
      [128, 128, 128]
    );
    assert.deepEqual(r9Case3, [64, 64, 64], "Translucent fg over translucent leaf bg must not double-blend");

    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 28, height: 28 },
        { content: '""', position: "absolute", top: "-10px", bottom: "-10px", left: "-10px", right: "-10px" },
        null,
        { position: "relative", overflowX: "hidden", overflowY: "hidden" }
      ),
      { width: 28, height: 28 },
      "Host overflow: hidden must clip positioned ::before hit expansion back to host box"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 28, height: 28 },
        { content: '""', position: "absolute", width: "48px", height: "48px" },
        null,
        { position: "static", overflowX: "hidden", overflowY: "hidden" }
      ),
      { width: 48, height: 48 },
      "position: static host overflow: hidden does not clip explicit position: absolute ::before"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 28, height: 28 },
        { content: '""', position: "absolute", top: "-10px", bottom: "-10px", left: "-10px", right: "-10px" },
        null,
        { position: "static", overflowX: "hidden", overflowY: "hidden" }
      ),
      { width: 28, height: 28 },
      "R36 A3-M7: position: static host must NOT claim ancestor-CB inset ::before expansion"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 20, height: 20 },
        { content: '""', position: "absolute", width: "44px", height: "20px" },
        { content: '""', position: "absolute", width: "20px", height: "44px" }
      ),
      { width: 44, height: 20 },
      "R36 A3-M7: + shaped 44x20 ::before + 20x44 ::after must NOT merge into synthetic 44x44 box"
    );

    assert.throws(() => parseArgs(["page.html", "--unknown-flag"]), /Unknown option/i);
    assert.throws(() => parseArgs(["page.html", "--out", "--json"]), /requires a non-empty value|ambiguous/i);
    assert.equal(parseArgs(["page.html"]).failOn, "floor");
    assert.deepEqual([parseArgs(["page.html", "--fail-on", "none", "--no-timestamp"])].map((a) => [a.failOn, a.noTimestamp]), [["none", true]]);
    assert.throws(() => parseArgs(["page.html", "--fail-on", "all"]), /Invalid --fail-on/);
    assert.throws(() => parseArgs(["page.html", "--diff-threshold", "-5"]), /Invalid --diff-threshold|ambiguous/i);
    assert.throws(() => parseArgs(["page.html", "--diff-threshold=-5"]), /Invalid --diff-threshold/);
    assert.throws(() => parseArgs(["page.html", "--diff-threshold", "1.5foo"]), /Invalid --diff-threshold/);
    assert.throws(() => parseArgs(["page.html", "--max-stories", "0"]), /Invalid --max-stories/);
    // B7: the actions vocabulary is closed (no script step, no stray keys) and every step carries a timeout.
    {
      const b7Doc = (steps, extra = {}) => ({ schema: "dsaf-runtime-actions/1", states: [{ name: "s", steps, ...extra }] });
      assert.deepEqual(parseRuntimeActions(b7Doc([{ press: "Escape" }])), [{ name: "s", match: null, steps: [{ press: "Escape", action: "press", timeout: 4000 }] }]);
      assert.equal(parseArgs(["a.html", "--actions", "x.json"]).actions, "x.json");
      for (const [bad, re] of [
        [{ states: [] }, /schema/],
        [b7Doc([]), /non-empty array/],
        [b7Doc([{ evaluate: "document.title" }]), /exactly one of click, hover, focus, fill, press, waitFor, expect/],
        [b7Doc([{ click: "#a", script: "x" }]), /key 'script' is not allowed/],
        [b7Doc([{ click: "#a", hover: "#b" }]), /exactly one of/],
        [b7Doc([{ fill: "#a" }]), /needs "value"/],
        [b7Doc([{ expect: "#a" }]), /exactly one of "state" or "attribute"/],
        [b7Doc([{ waitFor: "#a", state: "gone" }]), /"state" must be one of/],
        [b7Doc([{ click: "#a", timeout: 60000 }]), /"timeout" must be an integer from 1 to 30000/],
        [b7Doc([{ click: "#a" }], { name: "has space" }), /"name" must match/],
        [b7Doc([{ click: "#a" }], { eval: "x" }), /unknown key 'eval'/],
      ]) {
        assert.throws(() => parseRuntimeActions(bad), re);
      }
    }
    // C7: --concurrency and --shard
    assert.deepEqual([parseArgs(["page.html"]).concurrency, parseArgs(["page.html"]).shard], [1, null]);
    assert.equal(parseArgs(["page.html", "--concurrency", "4"]).concurrency, 4);
    assert.throws(() => parseArgs(["page.html", "--concurrency", "0"]), /Invalid --concurrency/);
    assert.deepEqual(parseArgs(["--storybook", "index.json", "--shard", "2/3"]).shard, { index: 2, total: 3 });
    assert.throws(() => parseArgs(["--storybook", "index.json", "--shard", "4/3"]), /Invalid --shard/);
    assert.throws(() => parseArgs(["page.html", "--shard", "1/2"]), /--shard requires --storybook/);
    assert.equal(parseArgs(["--out=r.json", "--diff-threshold=2.5"]).diffThreshold, 2.5);
    assert.throws(() => findAxe(join(scratch, "missing-axe.min.js"), [nestedDraft]), /Explicit --axe path not found/);

    // Round 10 regressions (R10-A3-01, R10-A3-08, R10-A3-09): residual calibration check & complexIdx fallback,
    // contain:paint + 2-value overflow clipping, whitespace-only --cdp/--out rejection
    const r10CaseA = resolvePixelBehindFg(
      {
        fg: [0, 0, 0, 0.5],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1, hasComplex: false },
          { bg: [0, 0, 0, 0.5], op: 1, hasComplex: false },
          { bg: [0, 0, 0, 0], op: 1, hasComplex: false },
        ],
      },
      [255, 255, 255]
    );
    assert.deepEqual(r10CaseA, [128, 128, 128], "Clamped infeasible solveIdx must fall back to leafIdx");

    const r10CaseB = resolvePixelBehindFg(
      {
        fg: [0, 0, 0, 0.5],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1, hasComplex: true },
          { bg: [255, 255, 255, 1], op: 1, hasComplex: false },
          { bg: [0, 0, 0, 0], op: 1, hasComplex: false },
        ],
      },
      [0, 0, 0]
    );
    assert.deepEqual(r10CaseB, [0, 0, 0], "Occluded complexIdx must fall through to fallback solver");

    const r10CaseC = resolvePixelBehindFg(
      {
        fg: [0, 0, 0, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1, hasComplex: false },
          { bg: [0, 0, 0, 0], op: 0.5, hasComplex: true },
          { bg: [0, 0, 0, 0], op: 1, hasComplex: false },
        ],
      },
      [9, 9, 9]
    );
    assert.ok(r10CaseC[0] <= 10 && r10CaseC[1] <= 10 && r10CaseC[2] <= 10, `Infeasible negative complexIdx solution must fall through (got ${JSON.stringify(r10CaseC)})`);

    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", top: "-10px", bottom: "-10px", left: "-10px", right: "-10px" },
        null,
        { position: "static", contain: "paint", overflowX: "visible", overflowY: "visible" }
      ),
      { width: 24, height: 24 },
      "contain: paint must clip ::before hit expansion even when overflow is visible"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", top: "-10px", bottom: "-10px", left: "-10px", right: "-10px" },
        null,
        { position: "relative", overflow: "hidden visible" }
      ),
      { width: 24, height: 44 },
      "Two-value overflow: hidden visible must clip only horizontal expansion"
    );
    assert.throws(() => parseArgs(["page.html", "--cdp", "   "]), /requires a non-empty value/);
    assert.throws(() => parseArgs(["page.html", "--out", "   "]), /requires a non-empty value/);

    // Round 12 regressions (R12-A3-04): scaled pseudo-element and scaled host transform/scale in computeEffectiveHitArea
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", top: "-10px", bottom: "-10px", left: "-10px", right: "-10px", transform: "scale(0)" },
        null,
        null
      ),
      { width: 24, height: 24 },
      "transform: scale(0) on ::before must not inflate 24x24 hit target"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", top: "-10px", bottom: "-10px", left: "-10px", right: "-10px", scale: "0" },
        null,
        null
      ),
      { width: 24, height: 24 },
      "CSS scale: 0 on ::before must not inflate 24x24 hit target"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "48px", height: "48px" },
        null,
        { position: "relative", transform: "matrix(0.5, 0, 0, 0.5, 0, 0)" }
      ),
      { width: 24, height: 24 },
      "Host transform matrix(0.5...) must scale ::before 48px layout width to 24px"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", top: "0px", right: "0px", bottom: "0px", left: "0px" },
        null,
        { position: "relative", transform: "scale(0.5)" }
      ),
      { width: 24, height: 24 },
      "Host transform scale(0.5) must scale ::before inset: 0px to 24px"
    );

    // Round 13 regressions (R13-A3-01): matrix3d / scale3d digit capture & % unit scale
    assert.deepEqual(
      parseTransformScale({ transform: "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)" }),
      { sx: 1, sy: 1 },
      "Identity matrix3d must return scale (1, 1) without capturing '3' from 'matrix3d'"
    );
    assert.deepEqual(
      parseTransformScale({ transform: "matrix3d(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)" }),
      { sx: 0, sy: 0 },
      "Zero-scaled matrix3d must return scale (0, 0)"
    );
    assert.deepEqual(
      parseTransformScale({ transform: "scale3d(0.2, 0.8, 1)" }),
      { sx: 0.2, sy: 0.8 },
      "scale3d(0.2, 0.8, 1) must parse x/y scales accurately without capturing '3'"
    );
    assert.deepEqual(
      parseTransformScale({ transform: "scale(50%, 80%)" }),
      { sx: 0.5, sy: 0.8 },
      "scale(50%, 80%) percentage values must divide by 100"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 20, height: 20 },
        { content: '""', position: "absolute", width: "20px", height: "44px", transform: "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)" },
        null,
        null
      ),
      { width: 20, height: 44 },
      "GPU-composited identity matrix3d on 20x44 ::before must not inflate effective hit width past 20px"
    );

    // Round 14 regressions (R14-A3-01, R14-A3-04): opaque-occluder chain & CDP fallback parity check
    const hasVisComplexRef = (chain, endIdx) => {
      for (let i = endIdx; i >= 0; i--) {
        if (chain[i].hasComplex) return true;
        if (chain[i].bg.a >= 0.999 && chain[i].op >= 0.999 && chain.slice(0, i).every((a) => a.op >= 0.999)) {
          return false;
        }
      }
      return false;
    };
    assert.equal(
      hasVisComplexRef([{ bg: { a: 0 }, op: 1, hasComplex: true }, { bg: { a: 1 }, op: 1, hasComplex: false }, { bg: { a: 0 }, op: 1, hasComplex: false }], 2),
      false,
      "Opaque non-complex card must occlude complex body background-image"
    );
    assert.equal(
      hasVisComplexRef([{ bg: { a: 0 }, op: 0.9, hasComplex: true }, { bg: { a: 1 }, op: 1, hasComplex: false }], 1),
      true,
      "Translucent ancestor opacity above opaque card keeps backdrop complex"
    );
    const selfSrc = readFileSync(fileURLToPath(RUNTIME_MODULE_URL), "utf8");
    const mainStart = selfSrc.indexOf("\nasync function main()");
    assert.ok(mainStart > 0, "main() must exist in audit-runtime.mjs");
    const mainSrc = selfSrc.slice(mainStart);
    assert.match(
      mainSrc,
      /if\s*\(\s*!res\.ok\s*\)\s*await\s+applyDomThemeFallback\(m\.theme\)/,
      "themeToggle path in main() must fall back to DOM theme switching when toggle fails"
    );
    assert.match(
      mainSrc,
      /cdpShellThemeClicked[\s\S]{0,250}else\s*\{\s*await\s+applyDomThemeFallback\(m\.theme\);/,
      "CDP/default shell theme path in main() must fall back to DOM theme switching"
    );
    const liveStart = selfSrc.indexOf("\nasync function auditLiveInteractions(");
    assert.ok(liveStart > 0 && liveStart < mainStart, "auditLiveInteractions must exist in audit-runtime.mjs");
    const liveSrc = selfSrc.slice(liveStart, mainStart);
    assert.ok(
      (liveSrc.match(/\[inert\],\s*\[aria-disabled="true"\]/g) || []).length >= 4,
      "R68 #8: auditLiveInteractions must filter [inert] and ancestor [aria-disabled=\"true\"] across tabs, details, and theme toggle"
    );
    const accNameStart = selfSrc.indexOf("const getAccName = (el) => {");
    const accNameEnd = accNameStart > 0 ? selfSrc.indexOf("if (el.tagName === \"SELECT\")", accNameStart) : -1;
    assert.ok(accNameStart > 0 && accNameEnd > accNameStart, "getAccName must exist in audit-runtime.mjs");
    const accLabelSrc = selfSrc.slice(accNameStart, accNameEnd);
    assert.match(accLabelSrc, /if\s*\(\s*lbl\s*&&\s*lbl\.control\s*===\s*el\s*\)/, "R69 #9: label[for] fallback must verify lbl.control === el");
    assert.match(accLabelSrc, /if\s*\(\s*wrapLabel\s*&&\s*wrapLabel\.control\s*===\s*el\s*\)/, "R69 #9: enclosing label fallback must verify wrapLabel.control === el");
    assert.match(
      selfSrc,
      /hitEl\.contains\(el\)\s*\|\|\s*hitEl\.contains\(textHostEl\)[\s\S]{0,160}if\s*\(\s*textHostFellBack\s*&&\s*!isPaintedAbove\(hitEl,\s*textHostEl\)\s*\)\s*continue;/,
      "R70 #8: coveredText fallback must skip ancestor wrappers and lower paint-order hits"
    );

    // Round 15 regressions (R15-A3-01): backdrop-filter must not be conflated with background-image inside opacity group
    const r15BackdropWhite = resolvePixelBehindFg(
      {
        fg: [255, 255, 255, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [0, 0, 0, 0], op: 1, hasBgImg: false, hasBackdrop: false, hasComplex: false },
          { bg: [255, 255, 255, 1], op: 1, hasBgImg: true, hasBackdrop: false, hasComplex: true },
          { bg: [0, 0, 0, 0], op: 0.5, hasBgImg: false, hasBackdrop: true, hasComplex: true },
          { bg: [0, 0, 0, 0], op: 1, hasBgImg: false, hasBackdrop: false, hasComplex: false },
        ],
      },
      [128, 128, 128]
    );
    assert.deepEqual(r15BackdropWhite, [192, 192, 192], "Translucent backdrop-filter container must composite white text over backdrop instead of fabricating opaque in-group paint");
    const r15BackdropBlack = resolvePixelBehindFg(
      {
        fg: [0, 0, 0, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [0, 0, 0, 0], op: 1, hasBgImg: false, hasBackdrop: false, hasComplex: false },
          { bg: [255, 255, 255, 1], op: 1, hasBgImg: true, hasBackdrop: false, hasComplex: true },
          { bg: [0, 0, 0, 0], op: 0.5, hasBgImg: false, hasBackdrop: true, hasComplex: true },
          { bg: [0, 0, 0, 0], op: 1, hasBgImg: false, hasBackdrop: false, hasComplex: false },
        ],
      },
      [128, 128, 128]
    );
    assert.deepEqual(r15BackdropBlack, [64, 64, 64], "Translucent backdrop-filter container must composite black text against real backdrop");

    // Round 16 regressions (R16-A3-01): translucent ancestor overlay + leaf opacity must composite effOp accurately instead of fabricating opaque leaf bg or dropping op
    const r16Case1 = resolvePixelBehindFg(
      {
        fg: [255, 255, 255, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1 },
          { bg: [255, 255, 255, 0.8], op: 1 },
          { bg: [0, 0, 0, 0], op: 0.25 },
        ],
      },
      [0, 0, 0]
    );
    assert.deepEqual(r16Case1, [64, 64, 64]);
    assert.equal(Number(wcagContrast(r16Case1, [0, 0, 0]).toFixed(2)), 2.03);

    const r16Case2 = resolvePixelBehindFg(
      {
        fg: [255, 255, 255, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1 },
          { bg: [255, 255, 255, 0.8], op: 1 },
          { bg: [0, 0, 0, 0], op: 0.5 },
        ],
      },
      [128, 128, 128]
    );
    assert.deepEqual(r16Case2, [192, 192, 192]);
    assert.equal(Number(wcagContrast(r16Case2, [128, 128, 128]).toFixed(2)), 2.17);

    const r16Case3 = resolvePixelBehindFg(
      {
        fg: [255, 255, 255, 1],
        canvasBase: lightCanvas,
        chain: [
          { bg: [255, 255, 255, 1], op: 1 },
          { bg: [255, 255, 255, 0.8], op: 0.5 },
          { bg: [0, 0, 0, 0], op: 0.5 },
        ],
      },
      [0, 0, 0]
    );
    assert.deepEqual(r16Case3, [64, 64, 64]);
    // Round 17 regressions (R17-A3 LOW-1, MEDIUM-4): zero-height pseudo hit area & transition:none during pixel-behind capture
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 44 },
        { content: '""', position: "absolute", width: "48px", height: "auto", minWidth: "0px", minHeight: "0px", top: "auto", bottom: "auto", left: "auto", right: "auto" },
        null
      ),
      { width: 24, height: 44 },
      "Zero-height width:48px height:auto ::before pseudo must not expand effective hit target"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "auto", height: "48px", minWidth: "0px", minHeight: "0px", top: "auto", bottom: "auto", left: "auto", right: "auto" },
        null
      ),
      { width: 24, height: 24 },
      "Zero-width width:auto height:48px ::before pseudo must not expand effective hit target"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 20, height: 20 },
        { content: '""', position: "absolute", left: "10px", right: "-24px" },
        null
      ),
      { width: 20, height: 20 },
      "Horizontal insets without vertical height/top+bottom must not expand effective hit target"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 44 },
        { content: '""', position: "absolute", display: "contents", width: "48px", height: "48px" },
        null
      ),
      { width: 24, height: 44 },
      "R18 #5: display: contents pseudo-element must not expand effective hit target"
    );

    const pbPngBuf = buildMiniPng(2, 2, new Uint8Array([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]));
    const pbEvents = [];
    const mockStyleMap = new Map();
    const mockEl = {
      dataset: {},
      style: {
        getPropertyValue: (k) => mockStyleMap.get(k)?.v || "",
        getPropertyPriority: (k) => mockStyleMap.get(k)?.p || "",
        setProperty: (k, v, p = "") => {
          pbEvents.push(["set", k, v, p]);
          mockStyleMap.set(k, { v, p });
        },
        removeProperty: (k) => {
          pbEvents.push(["rm", k]);
          mockStyleMap.delete(k);
        },
      },
      removeAttribute: (a) => pbEvents.push(["rmAttr", a]),
      get offsetHeight() {
        pbEvents.push(["flush"]);
        return 20;
      },
    };
    const mockPbPage = {
      evaluate: async (fn, arg) => {
        if (typeof arg === "string") {
          const origDoc = globalThis.document;
          globalThis.document = { querySelector: () => mockEl };
          try {
            return fn(arg);
          } finally {
            globalThis.document = origDoc;
          }
        }
        return [
          {
            token: "0",
            label: "a.btn",
            fg: [255, 255, 255, 1],
            isLarge: false,
            rect: { x: 0, y: 0, width: 2, height: 2 },
            chain: [{ bg: [0, 0, 0, 1], op: 1 }],
            canvasBase: [255, 255, 255],
          },
        ];
      },
      screenshot: async () => {
        pbEvents.push(["shot", mockStyleMap.get("transition")?.v, mockStyleMap.get("transition")?.p, mockStyleMap.get("color")?.v]);
        return pbPngBuf;
      },
    };
    const pbRes = await probePixelBehindElements(mockPbPage);
    assert.equal(pbRes.length, 1);
    assert.equal(pbRes[0].ratio, 21);
    const shotEvt = pbEvents.find((e) => e[0] === "shot");
    assert.deepEqual(shotEvt, ["shot", "none", "important", "transparent"]);
    const shotIdx = pbEvents.findIndex((e) => e[0] === "shot");
    assert.equal(
      pbEvents.some((e, i) => i < shotIdx && e[0] === "set" && e[1] === "-webkit-text-fill-color" && e[2] === "transparent" && e[3] === "important"),
      true,
      "R18 #14: pixel-behind probe must mask -webkit-text-fill-color before screenshot"
    );
    const rmColorIdx = pbEvents.findIndex((e, i) => i > shotIdx && e[0] === "rm" && e[1] === "color");
    const rmTextFillIdx = pbEvents.findIndex((e, i) => i > shotIdx && e[0] === "rm" && e[1] === "-webkit-text-fill-color");
    const restoreFlushIdx = pbEvents.findIndex((e, i) => i > rmColorIdx && e[0] === "flush");
    const rmTransIdx = pbEvents.findIndex((e, i) => i > shotIdx && e[0] === "rm" && e[1] === "transition");
    assert.ok(restoreFlushIdx > rmColorIdx && restoreFlushIdx > rmTextFillIdx && restoreFlushIdx < rmTransIdx, "must flush restored color/-webkit-text-fill-color/text-shadow before re-enabling CSS transition");
    assert.equal(mockStyleMap.has("transition"), false, "transition must be restored after pixel-behind probe");

    // Round 20 regression (R20-A3-M8): padded single-line badge (contentH <= lh*1.7) must pass while truly wrapped badge fails
    assert.equal(
      evaluateLayoutHealth({
        badges: [
          { tag: "span", text: "Active", w: 72, h: 42, contentH: 20, lineHeightPx: 20 },
        ],
      }).crushedBadges.length,
      0
    );
    assert.equal(
      evaluateLayoutHealth({
        badges: [
          { tag: "span", text: "Wrapped Long Badge Label", w: 60, h: 52, contentH: 40, lineHeightPx: 20 },
        ],
      }).crushedBadges.length,
      1
    );

    // Round 23 regressions (#41): blank positional, blank --routes segments, missing local --storybook/targets exit 2
    assert.throws(() => expandRouteTargets(["http://localhost:3100"], " , "), /non-empty/);
    const rtSelfPath = fileURLToPath(RUNTIME_MODULE_URL);
    for (const badRtCli of [
      ["   "],
      [""],
      ["http://127.0.0.1:9999", "--routes", " , "],
      ["--storybook", join(scratch, "missing-storybook.json")],
    ]) {
      assert.equal(spawnSync(process.execPath, [rtSelfPath, ...badRtCli], { encoding: "utf8" }).status, 2);
    }
    // Round 24 regressions (A4-M8 dir --axe & bad --executable-path, A4-H3 bad URL --wiring-before)
    assert.throws(() => findAxe(scratch), /not found or not a file/);
    for (const badR24Cli of [
      ["--axe", scratch, join(scratch, "missing.html")],
      ["--executable-path", join(scratch, "no-such-chrome"), "https://127.0.0.1:9999"],
      ["--wiring-before", "https://[::invalid", "--wiring-after", "https://example.com"],
    ]) {
      assert.equal(spawnSync(process.execPath, [rtSelfPath, ...badR24Cli], { encoding: "utf8" }).status, 2);
    }

    // Round 25 regressions (A3-M3..M4, A3-L3, A4-H1/M1/L1)
    assert.deepEqual(collectHtmlFiles(["data:text/html,<h1>Hi</h1>"]), ["data:text/html,<h1>Hi</h1>"]);
    for (const badR25Cli of [
      ["http://"],
      ["--cdp", "bogus"],
      ["--cdp", "70000"],
      [pathToFileURL(join(scratch, "nonexistent-dsaf-r25.html")).href],
      ["data:no-comma"],
      ["--storybook", "http://"],
    ]) {
      assert.equal(
        spawnSync(process.execPath, [rtSelfPath, ...badR25Cli], { encoding: "utf8" }).status,
        2,
        `R25 bad CLI arg must exit 2: ${badR25Cli.join(" ")}`
      );
    }
    const r25RtDummy = join(scratch, "r25-rt-dummy.html");
    const r25RtSecretOut = join(scratch, "r25-rt-secret.json");
    const r25RtOutSym = join(scratch, "r25-rt-out-sym.json");
    const r25RtSecretShot = join(scratch, "r25-rt-secret.png");
    const r25RtShotSym = join(scratch, "r25-rt-shot-sym.png");
    writeFileSync(r25RtDummy, "<!doctype html><html><body>ok</body></html>");
    writeFileSync(r25RtSecretOut, '{"untouched":true}');
    writeFileSync(r25RtSecretShot, "untouched");
    symlinkSync(r25RtSecretOut, r25RtOutSym);
    symlinkSync(r25RtSecretShot, r25RtShotSym);
    assert.equal(spawnSync(process.execPath, [rtSelfPath, r25RtDummy, "--out", r25RtOutSym], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [rtSelfPath, r25RtDummy, "--screenshot", r25RtShotSym], { encoding: "utf8" }).status, 2);
    assert.equal(readFileSync(r25RtSecretOut, "utf8"), '{"untouched":true}');
    assert.equal(readFileSync(r25RtSecretShot, "utf8"), "untouched");
    const r25RtCliSym = join(scratch, "r25-rt-cli-sym.mjs");
    symlinkSync(rtSelfPath, r25RtCliSym);
    assert.equal(spawnSync(process.execPath, [r25RtCliSym, "--help"], { encoding: "utf8" }).status, 0);

    // Round 26 regressions (A3-M10 *.html/ dir & broken *.html symlink handling)
    const r26HtmlDir = join(scratch, "r26-html-dir");
    mkdirSync(join(r26HtmlDir, "nested.html"), { recursive: true });
    symlinkSync(join(scratch, "does-not-exist-r26.html"), join(r26HtmlDir, "broken.html"));
    const r26OnlyBad = collectHtmlFiles([r26HtmlDir]);
    assert.deepEqual(r26OnlyBad, [], "R26 A3-M10: collectHtmlFiles must skip *.html/ dirs and broken *.html symlinks");
    assert.equal(
      spawnSync(process.execPath, [rtSelfPath, r26HtmlDir], { encoding: "utf8" }).status,
      2,
      "R26 A3-M10: dir with only *.html/ subdir and broken *.html symlink must exit 2 before Playwright"
    );
    const r26ValidHtml = join(r26HtmlDir, "valid.html");
    writeFileSync(r26ValidHtml, "<!doctype html><html><body>ok</body></html>\n");
    assert.deepEqual(collectHtmlFiles([r26HtmlDir]), [resolve(r26ValidHtml)]);

    // Round 27 Pure-Node regression (A3-L17 single-slash file:/ URL handling)
    const r27SingleSlash = ["file:", "/r27-example/page.html"].join("");
    const r27ExpectedFileUrl = ["file://", "/r27-example/page.html"].join("");
    assert.deepEqual(collectHtmlFiles([r27SingleSlash]), [r27ExpectedFileUrl], "R27 A3-L17: collectHtmlFiles must normalize single-slash file:/ URLs");
    assert.equal(toUrl(r27SingleSlash), r27ExpectedFileUrl, "R27 A3-L17: toUrl must normalize single-slash file:/ URLs");

    // Round 30 Pure-Node regression (A3-L9): computeEffectiveHitArea must account for padding/border on content-box pseudo-elements without double-counting border-box or inset pairs
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "24px", height: "24px", padding: "10px", boxSizing: "content-box" },
        null,
        { position: "relative" }
      ),
      { width: 44, height: 44 },
      "R30 A3-L9: content-box 24x24 + 10px padding pseudo hit area must be 44x44"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "24px", height: "24px", padding: "10px", boxSizing: "border-box" },
        null,
        { position: "relative" }
      ),
      { width: 24, height: 24 },
      "R30 A3-L9: border-box 24x24 + 10px padding must remain 24x24"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", top: "-10px", right: "-10px", bottom: "-10px", left: "-10px", padding: "4px", boxSizing: "content-box" },
        null,
        { position: "relative" }
      ),
      { width: 44, height: 44 },
      "R30 A3-L9: inset:-10px + 4px padding must remain 44x44 without double-counting"
    );

    // Round 33 Pure-Node regression (A3-M5 Hebrew non-cursive vs Arabic cursive letter-spacing diagnostics)
    const r33Heb = evaluateRtlDiagnostics({
      htmlDir: "rtl",
      htmlLang: "he",
      elements: [{ tag: "p", text: "שלום עולם", letterSpacingPx: 2, textAlign: "right", hasRtlScriptText: true, hasCursiveRtlText: false }],
    });
    assert.equal(r33Heb.arabicLetterSpacingViolations, 0, "R33 A3-M5: Hebrew block script must not trigger cursive Arabic letter-spacing fail");
    assert.equal(r33Heb.physicalLeftAlignViolations, 0);
    assert.equal(r33Heb.passed, true);
    const r34RtlLeft = evaluateRtlDiagnostics({
      htmlDir: "rtl",
      htmlLang: "ar",
      elements: [{ tag: "p", text: "مرحبا بكم", letterSpacingPx: 0, textAlign: "left", hasRtlScriptText: true, hasCursiveRtlText: true }],
    });
    assert.equal(r34RtlLeft.physicalLeftAlignViolations, 1, "R34 A3-M6: physical text-align:left in RTL must flag");
    assert.equal(r34RtlLeft.samples[0]?.issue, "physical-left-align");
    assert.equal(r34RtlLeft.passed, false, "R34 A3-M6: physicalLeftAlignViolations > 0 must fail rtlChecks.passed");
    const r33Ar = evaluateRtlDiagnostics({
      htmlDir: "rtl",
      htmlLang: "ar",
      elements: [{ tag: "p", text: "مرحبا", letterSpacingPx: 2, textAlign: "right", hasRtlScriptText: true, hasCursiveRtlText: true }],
    });
    assert.equal(r33Ar.arabicLetterSpacingViolations, 1, "R33 A3-M5: Arabic cursive script must flag non-zero letter-spacing");
    assert.equal(r33Ar.passed, false);

    // Round 36 (R35-A3-H2 hideConsentOverlays guard + R35-A3-M8 bodyDir/embedded RTL & Arabic numerals):
    assert.equal(
      isConsentOverlayElement({ tagName: "BODY", className: "consent-granted", containsAppShell: true, matchedSpecific: false }),
      false,
      "R36 A3-H2: consent-granted on <body> must NEVER be hidden"
    );
    assert.equal(
      isConsentOverlayElement({ tagName: "DIV", className: "cookie-consent-banner", position: "fixed", containsAppShell: false, matchedSpecific: false }),
      true,
      "R36 A3-H2: fixed cookie-consent-banner must be hidden"
    );
    const r36BodyRtl = evaluateRtlDiagnostics({
      htmlDir: "",
      bodyDir: "rtl",
      htmlLang: "ar",
      elements: [{ tag: "p", text: "مرحبا", letterSpacingPx: 0, textAlign: "left", elDir: "rtl", hasRtlScriptText: true, hasCursiveRtlText: true }],
    });
    assert.equal(r36BodyRtl.applicable, true, "R36 A3-M8: body[dir=rtl] must trigger RTL diagnostics");
    assert.equal(r36BodyRtl.physicalLeftAlignViolations, 1);
    assert.equal(r36BodyRtl.passed, false);
    const r36DigitsRtl = evaluateRtlDiagnostics({
      htmlDir: "rtl",
      htmlLang: "ar",
      elements: [{ tag: "span", text: "١٢٣٤", letterSpacingPx: 1, textAlign: "right", elDir: "rtl", hasRtlScriptText: true, hasCursiveRtlText: false }],
    });
    assert.equal(r36DigitsRtl.arabicLetterSpacingViolations, 0, "R36 A3-M8: Eastern Arabic numerals must pass letter-spacing");
    assert.equal(r36DigitsRtl.passed, true);

    // Round 38 (R37-A3-L2 computeEffectiveHitArea default/shorthand borderStyle):
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "24px", height: "24px", borderWidth: "10px", boxSizing: "content-box" },
        null,
        { position: "relative" }
      ),
      { width: 24, height: 24 },
      "R38 A3-L2: omitted borderStyle defaults to CSS none and contributes 0 border width"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "24px", height: "24px", borderWidth: "10px", borderStyle: "none solid", boxSizing: "content-box" },
        null,
        { position: "relative" }
      ),
      { width: 44, height: 24 },
      "R38 A3-L2: multi-value borderStyle 'none solid' adds horizontal borders only"
    );
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 24, height: 24 },
        { content: '""', position: "absolute", width: "24px", height: "24px", borderWidth: "10px", borderStyle: "solid", boxSizing: "content-box" },
        null,
        { position: "relative" }
      ),
      { width: 44, height: 44 },
      "R38 A3-L2: explicit borderStyle 'solid' adds all four borders"
    );

    // Round 40 (R39-A3-M5 null/empty activeViewport fails, R39-A3-L3 null Storybook entry skipped, R39-A3-L5 % padding resolves against width):
    assert.equal(
      validateSimulatedViewportSnapshot("mobile", { canvasFound: true, activeViewport: null, spills: [], crushed: [], tableOverflows: [] }).length,
      1,
      "R40 A3-M5: null activeViewport must fail validateSimulatedViewportSnapshot"
    );
    assert.equal(
      validateSimulatedViewportSnapshot("mobile", { canvasFound: true, activeViewport: "", spills: [], crushed: [], tableOverflows: [] }).length,
      1,
      "R40 A3-M5: empty activeViewport must fail validateSimulatedViewportSnapshot"
    );
    try {
      globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({ entries: { broken: null, "btn--ok": { id: "btn--ok", type: "story" } } }),
      });
      const safeSbUrls = await resolveStorybookUrls("https://sb.example.com/null-entry-index.json", 4);
      assert.deepEqual(safeSbUrls, ["https://sb.example.com/iframe.html?id=btn--ok&viewMode=story"]);
    } finally {
      globalThis.fetch = origFetch;
    }
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 48, height: 10 },
        { content: '""', position: "absolute", width: "48px", height: "20px", paddingTop: "25%", paddingBottom: "25%", boxSizing: "content-box" },
        null,
        { position: "relative" }
      ),
      { width: 48, height: 44 },
      "R40 A3-L5: percentage vertical padding on pseudo-element must resolve against containing block width (25% * 48 * 2 + 20 = 44)"
    );

    // Round 41 (R40-A3-L1 collectAncestorDirs handles single-slash file:/ URLs):
    const r41AncFileUrl = ["file:", scratch.startsWith("/") ? "" : "/", scratch, "/page.html"].join("");
    const r41AncDirs = collectAncestorDirs([r41AncFileUrl]);
    assert.ok(r41AncDirs.includes(resolve(scratch)), `R41 A3-L1: collectAncestorDirs must resolve single-slash file:/ URL (${r41AncFileUrl})`);

    // Round 42 (R41-A3-H3 path collision guards, R41-A3-M3 strict http(s):// scheme, R41-A3-L1 file: --storybook):
    const r42RtSelfPath = fileURLToPath(RUNTIME_MODULE_URL);
    const r42Shot = join(scratch, "r42-shot.png");
    const r42ShotLink = join(scratch, "r42-shot-link.png");
    const r42OutJson = join(scratch, "r42-out.json");
    const r42Page = join(scratch, "r42-page.html");
    writeFileSync(r42Shot, "png");
    symlinkSync(r42Shot, r42ShotLink);
    writeFileSync(r42Page, "<main><h1>Hi</h1></main>\n");
    assert.equal(
      spawnSync(process.execPath, [r42RtSelfPath, r42Page, "--screenshot", r42Shot, "--screenshot-diff", r42Shot], { encoding: "utf8" }).status,
      2,
      "R42 A3-H3: --screenshot == --screenshot-diff must fail with exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [r42RtSelfPath, r42Page, "--screenshot", r42Shot, "--screenshot-diff", r42ShotLink], { encoding: "utf8" }).status,
      2,
      "R42 A3-H3: --screenshot and --screenshot-diff symlink alias must fail with exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [r42RtSelfPath, r42Page, "--out", r42Shot, "--screenshot", r42Shot], { encoding: "utf8" }).status,
      2,
      "R42 A3-H3: --out == --screenshot must fail with exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [r42RtSelfPath, r42Page, "--out", r42OutJson, "--screenshot-diff", r42OutJson], { encoding: "utf8" }).status,
      2,
      "R42 A3-H3: --out == --screenshot-diff must fail with exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [r42RtSelfPath, "http:127.0.0.1:8080"], { encoding: "utf8" }).status,
      2,
      "R42 A3-M3: schemaless http: target must be rejected with exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [r42RtSelfPath, "--storybook", "http:127.0.0.1:6006"], { encoding: "utf8" }).status,
      2,
      "R42 A3-M3: schemaless http: --storybook must be rejected with exit 2"
    );
    const r42SbDir = join(scratch, "r42-sb");
    mkdirSync(r42SbDir, { recursive: true });
    writeFileSync(join(r42SbDir, "index.json"), JSON.stringify({ entries: { "btn--primary": { id: "btn--primary", type: "story" } } }));
    writeFileSync(join(r42SbDir, "iframe.html"), "<html><body></body></html>\n");
    const r42SbFileUrls = await resolveStorybookUrls(pathToFileURL(join(r42SbDir, "index.json")).href, 4);
    assert.equal(r42SbFileUrls.length, 1);
    assert.match(r42SbFileUrls[0], /\/iframe\.html\?id=btn--primary&viewMode=story$/);

    // R5-18: UTF-8 BOM local Storybook index.json & --actions JSON
    {
      const r518SbDir = join(scratch, "r518-sb-bom");
      mkdirSync(r518SbDir, { recursive: true });
      writeFileSync(
        join(r518SbDir, "index.json"),
        `\uFEFF${JSON.stringify({ entries: { "btn--primary": { id: "btn--primary", type: "story" } } })}`
      );
      writeFileSync(join(r518SbDir, "iframe.html"), "<html><body></body></html>\n");
      const sbBomUrls = await resolveStorybookUrls(join(r518SbDir, "index.json"), 4);
      assert.equal(sbBomUrls.length, 1, "R5-18: local --storybook index.json with UTF-8 BOM must parse");
      assert.match(sbBomUrls[0], /\/iframe\.html\?id=btn--primary&viewMode=story$/);

      const r518ActValid = join(scratch, "r518-actions-bom.json");
      writeFileSync(
        r518ActValid,
        `\uFEFF${JSON.stringify({ schema: "dsaf-runtime-actions/1", states: [{ name: "s", steps: [{ click: "#go" }] }] })}`
      );
      const actBomRes = spawnSync(
        process.execPath,
        [r42RtSelfPath, "--actions", r518ActValid, "--cdp", "9222"],
        { encoding: "utf8" }
      );
      assert.equal(actBomRes.status, 2);
      assert.match(actBomRes.stderr, /Cannot combine '--cdp' with '--actions'/, "R5-18: valid BOM --actions JSON must parse before downstream validation");

      const r518ActBad = join(scratch, "r518-actions-bom-bad.json");
      writeFileSync(r518ActBad, "\uFEFF{bad");
      const actBadRes = spawnSync(
        process.execPath,
        [r42RtSelfPath, "--actions", r518ActBad, "--cdp", "9222"],
        { encoding: "utf8" }
      );
      assert.equal(actBadRes.status, 2);
      assert.match(actBadRes.stderr, /could not be loaded as valid JSON/, "R5-18 control: malformed BOM --actions JSON must still fail JSON validation");
    }

    // R10-11: decodeSourceBytes handles UTF-16LE/BE BOM and rejects binary/NUL bytes for --storybook index.json & --actions JSON
    {
      const toUtf16LeBom = (s) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);
      const toUtf16BeBom = (s) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(s, "utf16le").swap16()]);

      for (const [label, encodeFn] of [["utf16le", toUtf16LeBom], ["utf16be", toUtf16BeBom]]) {
        const sbDir = join(scratch, `r10-11-sb-${label}`);
        mkdirSync(sbDir, { recursive: true });
        writeFileSync(
          join(sbDir, "index.json"),
          encodeFn(JSON.stringify({
            entries: {
              "btn--primary": { id: "btn--primary", type: "story" },
              "btn--secondary": { id: "btn--secondary", type: "story" },
            },
          }))
        );
        writeFileSync(join(sbDir, "iframe.html"), "<html><body></body></html>\n");
        const sbUrls = await resolveStorybookUrls(join(sbDir, "index.json"), 4);
        assert.equal(sbUrls.length, 2, `R10-11 (${label}): local --storybook index.json with BOM must decode cleanly`);
        assert.match(sbUrls[0], /\/iframe\.html\?id=btn--primary&viewMode=story$/);

        const sbCliRes = spawnSync(
          process.execPath,
          [r42RtSelfPath, "--storybook", join(sbDir, "index.json"), "--screenshot", join(scratch, `r10-11-sb-${label}.png`)],
          { encoding: "utf8" }
        );
        assert.equal(sbCliRes.status, 2);
        assert.match(
          sbCliRes.stderr,
          /require a single resolved target/,
          `R10-11 (${label}): CLI --storybook must decode BOM index.json cleanly before target count check (stderr=${sbCliRes.stderr})`
        );

        const actPath = join(scratch, `r10-11-actions-${label}.json`);
        writeFileSync(
          actPath,
          encodeFn(JSON.stringify({ schema: "dsaf-runtime-actions/1", states: [{ name: "s", steps: [{ click: "#go" }] }] }))
        );
        const actCliRes = spawnSync(
          process.execPath,
          [r42RtSelfPath, "--actions", actPath, "--cdp", "9222"],
          { encoding: "utf8" }
        );
        assert.equal(actCliRes.status, 2);
        assert.match(
          actCliRes.stderr,
          /Cannot combine '--cdp' with '--actions'/,
          `R10-11 (${label}): CLI --actions must decode BOM JSON cleanly before --cdp conflict check (stderr=${actCliRes.stderr})`
        );
      }

      const nulPayloads = [
        ["trailing-nul", Buffer.from(`${JSON.stringify({ entries: { "a--b": { id: "a--b", type: "story" } } })}\0`, "utf8")],
        ["png-binary-nul", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03])],
      ];
      for (const [kind, buf] of nulPayloads) {
        const sbNulDir = join(scratch, `r10-11-sb-nul-${kind}`);
        mkdirSync(sbNulDir, { recursive: true });
        writeFileSync(join(sbNulDir, "index.json"), buf);
        writeFileSync(join(sbNulDir, "iframe.html"), "<html><body></body></html>\n");
        await assert.rejects(
          () => resolveStorybookUrls(join(sbNulDir, "index.json"), 4),
          /binary.*NUL/i,
          `R10-11 (${kind}): resolveStorybookUrls must reject binary/NUL bytes explicitly`
        );
        const sbNulCli = spawnSync(
          process.execPath,
          [r42RtSelfPath, "--storybook", join(sbNulDir, "index.json")],
          { encoding: "utf8" }
        );
        assert.notEqual(sbNulCli.status, 0, `R10-11 (${kind}): CLI --storybook binary-NUL index.json must exit non-zero`);
        assert.match(sbNulCli.stderr, /binary.*NUL/i, `R10-11 (${kind}): CLI --storybook must emit explicit binary-NUL error`);

        const actNulPath = join(scratch, `r10-11-actions-nul-${kind}.json`);
        writeFileSync(
          actNulPath,
          kind === "trailing-nul"
            ? Buffer.from(`${JSON.stringify({ schema: "dsaf-runtime-actions/1", states: [{ name: "s", steps: [{ click: "#go" }] }] })}\0`, "utf8")
            : buf
        );
        const actNulCli = spawnSync(
          process.execPath,
          [r42RtSelfPath, "--actions", actNulPath, "--cdp", "9222"],
          { encoding: "utf8" }
        );
        assert.notEqual(actNulCli.status, 0, `R10-11 (${kind}): CLI --actions binary-NUL JSON must exit non-zero`);
        assert.match(actNulCli.stderr, /--actions.*binary.*NUL/i, `R10-11 (${kind}): CLI --actions must emit explicit binary-NUL error`);
      }

      // Clean control: valid plain UTF-8 local Storybook index.json and --actions JSON continue to succeed
      const ctrlSbDir = join(scratch, "r10-11-sb-ctrl");
      mkdirSync(ctrlSbDir, { recursive: true });
      writeFileSync(join(ctrlSbDir, "index.json"), JSON.stringify({ entries: { "btn--ctrl": { id: "btn--ctrl", type: "story" } } }));
      writeFileSync(join(ctrlSbDir, "iframe.html"), "<html><body></body></html>\n");
      const ctrlSbUrls = await resolveStorybookUrls(join(ctrlSbDir, "index.json"), 4);
      assert.equal(ctrlSbUrls.length, 1, "R10-11 clean control: UTF-8 index.json resolves cleanly");
      const ctrlActPath = join(scratch, "r10-11-actions-ctrl.json");
      writeFileSync(ctrlActPath, JSON.stringify({ schema: "dsaf-runtime-actions/1", states: [{ name: "s", steps: [{ click: "#go" }] }] }));
      const ctrlActRes = spawnSync(process.execPath, [r42RtSelfPath, "--actions", ctrlActPath, "--cdp", "9222"], { encoding: "utf8" });
      assert.equal(ctrlActRes.status, 2);
      assert.match(ctrlActRes.stderr, /Cannot combine '--cdp' with '--actions'/, "R10-11 clean control: UTF-8 --actions JSON parses cleanly");
    }

    // Issue 6: every runtime output file (--out, --screenshot, --annotate-failures, --inspect) is written by
    // writeValidatedBinaryFile: never through a symlink at the final name, never out of a guard root through a
    // symlinked parent directory, and never into the inode behind a hard link (temp file + rename).
    {
      const i6 = join(scratch, "issue6");
      const i6Proj = join(i6, "proj");
      const i6Outside = join(i6, "outside");
      mkdirSync(join(i6Proj, "site"), { recursive: true });
      mkdirSync(i6Outside, { recursive: true });
      const i6Png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
      const listDir = (d) => readdirSync(d).sort();
      // Normal case: parents are created, the bytes land, no temp file is left behind, an existing file is replaced.
      const i6Ok = join(i6Proj, "shots", "a.png");
      assert.equal(writeValidatedBinaryFile(i6Ok, i6Png, "--annotate-failures", [i6Proj]), resolve(i6Ok));
      assert.deepEqual(readFileSync(i6Ok), i6Png);
      writeValidatedBinaryFile(i6Ok, Buffer.from("second"), "--annotate-failures", [i6Proj]);
      assert.equal(readFileSync(i6Ok, "utf8"), "second");
      assert.deepEqual(listDir(join(i6Proj, "shots")), ["a.png"], "issue 6: no temp file may be left behind");
      assert.throws(() => writeValidatedBinaryFile(join(i6Proj, "shots"), i6Png, "--out", [i6Proj]), /is a directory|non-regular/);
      // Hard link at the final name: the link is replaced, the shared inode outside is not written.
      const i6HlOutside = join(i6Outside, "hl.png");
      writeFileSync(i6HlOutside, "SECRET");
      let i6HardOk = true;
      try {
        linkSync(i6HlOutside, join(i6Proj, "hl.png"));
      } catch {
        i6HardOk = false;
      }
      if (i6HardOk) {
        writeValidatedBinaryFile(join(i6Proj, "hl.png"), i6Png, "--annotate-failures", [i6Proj]);
        assert.equal(readFileSync(i6HlOutside, "utf8"), "SECRET", "issue 6: a hard link at the output path must not carry the write outside");
        assert.deepEqual(readFileSync(join(i6Proj, "hl.png")), i6Png);
      }
      // A replaced file keeps its permission bits, and a file whose directory entry cannot be replaced (here: a
      // directory without write permission, as with a single file bind-mounted into a container) is written in place,
      // unless it has a second name. POSIX permissions only, and not as root, who may write anywhere.
      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        const i6Mode = join(i6Proj, "private.json");
        writeFileSync(i6Mode, "old");
        chmodSync(i6Mode, 0o600);
        writeValidatedBinaryFile(i6Mode, Buffer.from("new"), "--out", [i6Proj]);
        assert.equal(readFileSync(i6Mode, "utf8"), "new");
        assert.equal(statSync(i6Mode).mode & 0o777, 0o600, "a replaced report keeps its permission bits");
        const i6Ro = join(i6Proj, "ro");
        mkdirSync(i6Ro);
        writeFileSync(join(i6Ro, "report.json"), "a much longer old report");
        writeFileSync(join(i6Outside, "victim.txt"), "SECRET");
        let i6RoHard = true;
        try {
          linkSync(join(i6Outside, "victim.txt"), join(i6Ro, "linked.json"));
        } catch {
          i6RoHard = false;
        }
        chmodSync(i6Ro, 0o555);
        try {
          writeValidatedBinaryFile(join(i6Ro, "report.json"), Buffer.from("fresh"), "--out", [i6Proj]);
          assert.equal(readFileSync(join(i6Ro, "report.json"), "utf8"), "fresh", "an existing report in a directory that takes no new files is written in place");
          assert.throws(() => writeValidatedBinaryFile(join(i6Ro, "new.json"), Buffer.from("x"), "--out", [i6Proj]), /EACCES|EPERM/, "a new file there still fails");
          if (i6RoHard) {
            assert.throws(() => writeValidatedBinaryFile(join(i6Ro, "linked.json"), Buffer.from("x"), "--out", [i6Proj]), /hard-linked/, "the in-place write refuses a file with a second name");
            assert.equal(readFileSync(join(i6Outside, "victim.txt"), "utf8"), "SECRET");
          }
        } finally {
          chmodSync(i6Ro, 0o755);
          rmSync(join(i6Outside, "victim.txt"), { force: true });
        }
      }
      // Symlinks: skipped where the platform refuses to create them (Windows without the privilege).
      let i6SymOk = true;
      try {
        symlinkSync(join(i6Outside, "victim.png"), join(i6Proj, "annotated-failures.png"));
        symlinkSync(i6Outside, join(i6Proj, "reports"), "dir");
      } catch (err) {
        if (err?.code !== "EPERM" && err?.code !== "EACCES" && err?.code !== "ENOSYS") throw err;
        i6SymOk = false;
      }
      if (i6SymOk) {
        assert.throws(
          () => writeValidatedBinaryFile(join(i6Proj, "annotated-failures.png"), i6Png, "--annotate-failures", [i6Proj]),
          /Refusing symlinked output path/
        );
        assert.throws(
          () => writeValidatedBinaryFile(join(i6Proj, "reports", "annotated-1.png"), i6Png, "--annotate-failures", [i6Proj]),
          /escapes repository root/
        );
        assert.deepEqual(listDir(i6Outside), ["hl.png"], "issue 6: nothing may be written through a symlink into the outside directory");
        // End to end, before any browser starts: the cwd is a guard root, so a committed `reports` symlink is refused
        // for --out and for the annotated screenshot next to it, even when the target sits in a subdirectory.
        writeFileSync(join(i6Proj, "site", "index.html"), "<!doctype html><html lang=\"en\"><title>t</title><main><h1>Hi</h1></main></html>\n");
        const i6Cli = spawnSync(
          process.execPath,
          [fileURLToPath(RUNTIME_MODULE_URL), "site/index.html", "--annotate-failures", "--skip-shell-check", "--out", "reports/r.json"],
          { cwd: i6Proj, encoding: "utf8" }
        );
        assert.equal(i6Cli.status, 2, `issue 6: --out through a symlinked directory in the cwd must exit 2: ${i6Cli.stderr}`);
        assert.match(i6Cli.stderr, /escapes repository root/);
        const i6Shot = spawnSync(
          process.execPath,
          [fileURLToPath(RUNTIME_MODULE_URL), "site/index.html", "--annotate-failures", "--skip-shell-check", "--screenshot", "reports/s.png"],
          { cwd: i6Proj, encoding: "utf8" }
        );
        assert.equal(i6Shot.status, 2, `issue 6: --screenshot through a symlinked directory in the cwd must exit 2: ${i6Shot.stderr}`);
        assert.deepEqual(listDir(i6Outside), ["hl.png"]);
      }
    }

    // Issue 7: the runtime text report and the --inspect line carry page-controlled text (file names, labels,
    // clipped-target text, axe ids, notes). No line may hold a raw control byte or start a workflow command.
    {
      const P = "\n::error::injected\r\u001b[31mRED\u001b]0;t\u0007\u009b\u2028";
      const ctlRe = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
      const i7Check = {
        state: `s${P}`,
        passed: false,
        docOverflow: 0,
        bodyOverflow: 0,
        childOverflows: [],
        smallTargets: [],
        smallTargets44: [],
        clippedTargets: [{ text: `Edge${P}` }],
        headerBloat: null,
        crushedBadges: [],
        clippedTables: [],
        tableHeaderFails: [],
        borderFails: [],
        hoverFails: [],
        coveredText: [],
        focusLeaks: [],
        keyboardMap: { tabbableCount: 1, positiveTabindexCount: 0, unnamedInteractiveCount: 0 },
        badTransitions: [],
        hiddenAtRest: [],
        inlineHeightMismatches: [],
        axeViolations: [{ id: `rule${P}` }],
        rtlChecks: { passed: true },
        componentInventory: { buttons: { distinctSignatures: 1 } },
      };
      const i7Report = {
        files: [
          {
            file: `page${P}.html`,
            passed: false,
            pageErrors: [],
            webVitals: { lcpMs: 1, cls: 0 },
            hiddenOverlaysCount: 0,
            consoleErrors: [`${NAV_POLICY_NOTE}${P}`],
            shell: { failures: [`shell${P}`] },
            interactions: { tabsTested: 0, disclosuresTested: 0, themeToggleTested: false, failures: [`ix${P}`] },
            screenshot: `shot${P}.png`,
            pixelBehind: [{ label: `h1("Head${P}")`, ratio: 21, threshold: 3, pass: true }],
            checks: [i7Check],
          },
        ],
        wiringDiff: { passed: false, dropped: { ids: [`id${P}`] } },
        lighthouse: { note: `lh${P}` },
        allPassed: false,
      };
      const i7Lines = formatRuntimeTextLines(i7Report);
      for (const line of [...i7Lines, formatInspectTextLine({ found: false, selector: `#x${P}` })]) {
        assert.doesNotMatch(line, ctlRe, `issue 7: raw control character in runtime text line: ${JSON.stringify(line)}`);
        assert.ok(!line.startsWith("::"), `issue 7: runtime text line starts a workflow command: ${line}`);
      }
      const i7Text = i7Lines.join("\n");
      for (const needle of ["page\\x0a::error::injected\\x0d\\x1b[31m", "[s\\x0a", "clip=1(Edge\\x0a", "axe=1(rule\\x0a", "pixelBehind h1(\"Head\\x0a", "lh\\x0a"]) {
        assert.ok(i7Text.includes(needle), `issue 7: page text must stay visible in escaped form (${needle})`);
      }
      const i7Inspect = formatInspectTextLine({
        found: true,
        selector: `#x${P}`,
        element: { tag: `b${P}`, typography: { fontSizePx: 16 }, colors: { wcagContrast: 4.5, apcaLc: null } },
        hints: [],
      });
      assert.doesNotMatch(i7Inspect, ctlRe);
      assert.match(i7Inspect, /^DSAF INSPECT #x\\x0a::error::injected/);
      // --json stays faithful data; JSON.stringify escapes every C0 control character (CR, LF, ESC, BEL) in it.
      const i7Json = JSON.stringify(i7Report, null, 2);
      assert.doesNotMatch(i7Json.replace(/\n/g, ""), /[\u0000-\u001f]/);
      assert.equal(JSON.parse(i7Json).files[0].file, `page${P}.html`);
    }

    // Round 43 (R42-A3-M7 hardened PNG decoder, R42-A3-M8 same-origin routes + single-target screenshot, R42-A3-H5 canonFilePath case, R42-A3-L10 exit 2):
    const r43ValidIhdr = Buffer.alloc(13);
    r43ValidIhdr.writeUInt32BE(1, 0);
    r43ValidIhdr.writeUInt32BE(1, 4);
    r43ValidIhdr[8] = 8;
    r43ValidIhdr[9] = 6;
    assert.throws(
      () =>
        decodePngRgba(
          Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            mkC("IDAT", deflateSync(Buffer.from([0, 0, 0, 0, 255]))),
            mkC("IEND", Buffer.alloc(0)),
          ])
        ),
      /expected IHDR first/,
      "R43 A3-M7: must reject PNG not starting with IHDR"
    );
    assert.throws(
      () =>
        decodePngRgba(
          Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            mkC("IHDR", r43ValidIhdr),
            mkC("IDAT", deflateSync(Buffer.from([0, 0, 0, 0, 255]))),
          ])
        ),
      /missing IEND/,
      "R43 A3-M7: must reject truncated PNG missing IEND"
    );
    assert.throws(
      () =>
        decodePngRgba(
          Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            mkC("IHDR", r43ValidIhdr),
            mkC("IDAT", deflateSync(Buffer.from([9, 0, 0, 0, 255]))),
            mkC("IEND", Buffer.alloc(0)),
          ])
        ),
      /Invalid PNG scanline filter/,
      "R43 A3-M7: must reject PNG scanline filter > 4"
    );
    const r43GiantIhdr = Buffer.alloc(13);
    r43GiantIhdr.writeUInt32BE(10000, 0);
    r43GiantIhdr.writeUInt32BE(10000, 4);
    r43GiantIhdr[8] = 8;
    r43GiantIhdr[9] = 6;
    assert.throws(
      () =>
        decodePngRgba(
          Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            mkC("IHDR", r43GiantIhdr),
            mkC("IEND", Buffer.alloc(0)),
          ])
        ),
      /Unsupported PNG geometry/,
      "R43 A3-M7: must enforce 64MP pixel cap"
    );
    assert.throws(() => expandRouteTargets(["https://example.com"], "https://evil.com/x"), /escapes target origin/, "R43 A3-M8: reject cross-origin route");
    assert.throws(() => expandRouteTargets(["https://example.com"], "//evil.com/x"), /escapes target origin/, "R43 A3-M8: reject scheme-relative route escape");
    assert.throws(() => expandRouteTargets([r42Page], "/about"), /requires at least one http/, "R43 A3-M8: reject --routes without http(s) target");

    const r43MultiDir = join(scratch, "r43-multi-shot");
    mkdirSync(r43MultiDir, { recursive: true });
    writeFileSync(join(r43MultiDir, "a.html"), "<main><h1>A</h1></main>\n");
    writeFileSync(join(r43MultiDir, "b.html"), "<main><h1>B</h1></main>\n");
    assert.equal(
      spawnSync(process.execPath, [r42RtSelfPath, r43MultiDir, "--screenshot", join(scratch, "out.png")], { encoding: "utf8" }).status,
      2,
      "R43 A3-M8: multi-target --screenshot must exit 2"
    );
    if (process.platform === "darwin" || process.platform === "win32") {
      assert.equal(canonFilePath(r42Shot.toUpperCase()), canonFilePath(r42Shot), "R43 A3-H5: canonFilePath must normalize case on darwin/win32");
    }

    // Round 44 (R43-A3-L6 border-box pseudo-element padding+border floor):
    assert.deepEqual(
      computeEffectiveHitArea(
        { width: 10, height: 10 },
        { content: '""', position: "absolute", width: "20px", height: "20px", padding: "24px", boxSizing: "border-box" },
        null,
        { position: "relative" }
      ),
      { width: 48, height: 48 },
      "R44 A3-L6: border-box pseudo-element must enforce Math.max(pw, extraW) when padding+border exceeds width"
    );
    // Round 55 (#17: Storybook reducedMotion must pair durations/states by transition-property / animation-name list length):
    assert.equal(
      computeReducedMotionMaxDuration({
        transitionProperty: "none, transform",
        transitionDuration: "0.5s",
        animationName: "none",
        animationDuration: "0s",
        animationPlayState: "running",
      }),
      0.5,
      "R55 #17: transition-property 'none, transform' with single 0.5s must detect 0.5s"
    );
    assert.equal(
      computeReducedMotionMaxDuration({
        transitionProperty: "transform",
        transitionDuration: "0.1s, 0.8s",
        animationName: "none",
        animationDuration: "0s",
        animationPlayState: "running",
      }),
      0.1,
      "R55 #17: trailing excess transitionDuration (0.8s) must be ignored when transitionProperty has length 1"
    );
    assert.equal(
      computeReducedMotionMaxDuration({
        transitionProperty: "none",
        transitionDuration: "0s",
        animationName: "none, fadein",
        animationDuration: "0.6s",
        animationPlayState: "running",
      }),
      0.6,
      "R55 #17: animation-name 'none, fadein' with single 0.6s must detect 0.6s"
    );
    assert.equal(
      computeReducedMotionMaxDuration({
        transitionProperty: "none",
        transitionDuration: "0s",
        animationName: "spin",
        animationDuration: "0.1s, 0.8s",
        animationPlayState: "running",
      }),
      0.1,
      "R55 #17: trailing excess animationDuration (0.8s) must be ignored when animationName has length 1"
    );

    // Round 56 (A3-M4 --cdp conflict, A3-M5 resolveStorybookUrls hardening, A3-L2 upfront --screenshot-diff decode, A3-L3 schemeless --cdp):
    for (const badCdpArgs of [
      ["--cdp", "9222", "https://example.com"],
      ["--cdp", "9222", "--storybook", "https://sb.example.com"],
      ["--cdp", "http:127.0.0.1:9222"],
    ]) {
      const r56CdpCli = spawnSync(process.execPath, [rtSelfPath, ...badCdpArgs], { encoding: "utf8" });
      assert.equal(r56CdpCli.status, 2, `R56 A3-M4/L3: '${badCdpArgs.join(" ")}' must exit 2`);
    }

    const r56SbDir = join(scratch, "r56-sb");
    mkdirSync(r56SbDir, { recursive: true });
    const r56NullSb = join(r56SbDir, "null.json");
    writeFileSync(r56NullSb, "null\n");
    await assert.rejects(resolveStorybookUrls(r56NullSb, 10), /expected a JSON object/i, "R56 A3-M5: null Storybook JSON must reject cleanly");

    const r56BadIframeSb = join(r56SbDir, "valid.json");
    writeFileSync(r56BadIframeSb, JSON.stringify({ entries: { a: { id: "btn--primary", type: "story" }, b: { type: "story" } } }));
    mkdirSync(join(r56SbDir, "iframe.html"));
    await assert.rejects(resolveStorybookUrls(r56BadIframeSb, 10), /sibling iframe\.html/i, "R56 A3-M5: directory iframe.html must reject");
    rmSync(join(r56SbDir, "iframe.html"), { recursive: true, force: true });
    writeFileSync(join(r56SbDir, "iframe.html"), "<html><body></body></html>");
    const r56ResolvedSb = await resolveStorybookUrls(r56BadIframeSb, 10);
    assert.equal(r56ResolvedSb.length, 1, "R56 A3-M5: entries missing string id must be filtered out");
    assert.match(r56ResolvedSb[0], /id=btn--primary&viewMode=story/);

    const r56BadDiffPng = join(scratch, "r56-not-png.png");
    writeFileSync(r56BadDiffPng, "not a png");
    const r56Page = join(scratch, "r56-page.html");
    writeFileSync(r56Page, "<!doctype html><html><body><h1>Hi</h1></body></html>");
    const r56ShotOutDir = join(scratch, "r56-never-shot-dir");
    const r56ShotOut = join(r56ShotOutDir, "shot.png");
    const r56DiffRes = spawnSync(
      process.execPath,
      [rtSelfPath, r56Page, "--screenshot", r56ShotOut, "--screenshot-diff", r56BadDiffPng],
      { encoding: "utf8" }
    );
    assert.equal(r56DiffRes.status, 2, "R56 A3-L2: invalid --screenshot-diff baseline must fail upfront with exit 2");
    assert.equal(existsSync(r56ShotOutDir), false, "R56 A3-L2: failed upfront diff decode must not create screenshot dir");

    // R57 (A3-M5 unreachable .json Storybook URL rejects, A3-L2 .HTM collection, A3-M4 validateShellStateSnapshot):
    {
      const { createServer } = await import("node:http");
      const srv302 = createServer((_req, res) => {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/index.json" });
        res.end();
      });
      await new Promise((resOk) => srv302.listen(0, "127.0.0.1", resOk));
      const prevBlockEnv = process.env.DSAF_BLOCK_PRIVATE_HOSTS;
      process.env.DSAF_BLOCK_PRIVATE_HOSTS = "1";
      try {
        const port302 = srv302.address().port;
        await assert.rejects(
          resolveStorybookUrls(`http://127.0.0.1:${port302}/index.json`, 10),
          /Disallowed private or metadata host/i,
          "R14-SEC-H2: Storybook redirect to 169.254.169.254 must reject under DSAF_BLOCK_PRIVATE_HOSTS=1"
        );
      } finally {
        if (prevBlockEnv === undefined) delete process.env.DSAF_BLOCK_PRIVATE_HOSTS;
        else process.env.DSAF_BLOCK_PRIVATE_HOSTS = prevBlockEnv;
        await new Promise((resClose) => srv302.close(resClose));
      }
      const srv404 = createServer((_req, res) => {
        res.writeHead(404);
        res.end("Not found");
      });
      await new Promise((resOk) => srv404.listen(0, "127.0.0.1", resOk));
      try {
        const port = srv404.address().port;
        await assert.rejects(
          resolveStorybookUrls(`http://127.0.0.1:${port}/index.json`, 10),
          /Failed to load Storybook index JSON/,
          "R57 A3-M5: failed .json Storybook index fetch must reject"
        );
      } finally {
        await new Promise((resClose) => srv404.close(resClose));
      }
      const r57HtmDir = join(scratch, "r57-htm");
      mkdirSync(r57HtmDir, { recursive: true });
      writeFileSync(join(r57HtmDir, "Home.HTM"), "<!doctype html><html><body>ok</body></html>");
      assert.equal(collectHtmlFiles([r57HtmDir]).length, 1, "R57 A3-L2: collectHtmlFiles must include .htm/.HTM files");
      const stFails = validateShellStateSnapshot("stress", {
        canvasFound: true,
        activeState: "default",
        spills: [{ tag: "div", text: "wide", right: 420, canvasRight: 390 }],
        crushed: [],
        tableOverflows: [],
      });
      assert.equal(stFails.length, 2, "R57 A3-M4: validateShellStateSnapshot must catch mismatched data-uxs-state and canvas spills");
    }

    // R71 (#5 pins restore must compare boolean active state instead of curPins !== init.pins when data-uxs-pins is absent):
    {
      const rtSource = readFileSync(rtSelfPath, "utf8");
      assert.match(
        rtSource,
        /const wantPinsOn = init\.pins === "on";\s*const curPinsOn = curPins === "on";\s*if \(curPinsOn !== wantPinsOn\)/,
        "R71 #5: auditShellContract pins cleanup must compare boolean 'on' state so init.pins===null does not toggle pins on"
      );
    }
    // R100 A2-L6: formatRuntimeTargetLabel must strip ?query and #hash before taking file:// basename
    {
      const fileIndexHref = pathToFileURL(join(scratch, "app/index.html")).href;
      const filePageHref = pathToFileURL(join(scratch, "app/page.html")).href;
      assert.equal(formatRuntimeTargetLabel(fileIndexHref), "index.html");
      assert.equal(formatRuntimeTargetLabel(`${fileIndexHref}?next=https://a/b`), "index.html");
      assert.equal(formatRuntimeTargetLabel(`${fileIndexHref}#tab/1`), "index.html");
      assert.equal(formatRuntimeTargetLabel(`${filePageHref}?v=1`), "page.html");
      assert.equal(formatRuntimeTargetLabel("https://example.com/a?x=1/2"), "https://example.com/a?x=1/2");
    }

    // R101 A2-L1: reqVal must reject '-h' flag-like option values across equals-form flags
    {
      for (const flag of ["--out=-h", "--screenshot=-h", "--routes=-h", "--cdp=-h"]) {
        assert.throws(
          () => parseArgs([flag, "https://example.com"]),
          /requires a non-empty value/i,
          `R101 A2-L1: '${flag}' must be rejected as flag-like value`
        );
      }
      const rtSelfPath = fileURLToPath(RUNTIME_MODULE_URL);
      const res = spawnSync(process.execPath, [rtSelfPath, "--out=-h", "https://example.com"], { encoding: "utf8" });
      assert.equal(res.status, 2, `R101 A2-L1 CLI --out=-h must exit 2: ${res.stderr}`);
      assert.match(res.stderr, /requires a non-empty value/i);
      assert.equal(existsSync(resolve("-h")), false, "R101 A2-L1: --out=-h must not create literal '-h' file");
    }

    // Round 146: decodePngRgba must respect tRNS transparency chunks for colorType=2 (RGB) and colorType=0 (grayscale)
    {
      const crc32 = (chunkBuf) => {
        let c = 0xffffffff;
        for (let idx = 0; idx < chunkBuf.length; idx++) {
          c ^= chunkBuf[idx];
          for (let bit = 0; bit < 8; bit++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
          }
        }
        return (c ^ 0xffffffff) >>> 0;
      };
      const mkChunk = (type, data) => {
        const typeBuf = Buffer.from(type, "ascii");
        const lenBuf = Buffer.alloc(4);
        lenBuf.writeUInt32BE(data.length, 0);
        const body = Buffer.concat([typeBuf, data]);
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32(body), 0);
        return Buffer.concat([lenBuf, body, crcBuf]);
      };
      const mkTestPng = (cType, sampleBytes, trnsBytes = null) => {
        const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const ihdr = Buffer.alloc(13);
        ihdr.writeUInt32BE(1, 0);
        ihdr.writeUInt32BE(1, 4);
        ihdr[8] = 8;
        ihdr[9] = cType;
        const idat = deflateSync(Buffer.from([0, ...sampleBytes]));
        const chunks = [mkChunk("IHDR", ihdr)];
        if (trnsBytes) chunks.push(mkChunk("tRNS", Buffer.from(trnsBytes)));
        chunks.push(mkChunk("IDAT", idat), mkChunk("IEND", Buffer.alloc(0)));
        return Buffer.concat([sig, ...chunks]);
      };
      const rgbOpaque = decodePngRgba(mkTestPng(2, [10, 20, 30]));
      const rgbTrans = decodePngRgba(mkTestPng(2, [10, 20, 30], [0, 10, 0, 20, 0, 30]));
      const rgbNonMatch = decodePngRgba(mkTestPng(2, [10, 20, 30], [0, 10, 0, 20, 0, 31]));
      assert.deepEqual([...rgbOpaque.rgba], [10, 20, 30, 255]);
      assert.deepEqual([...rgbTrans.rgba], [10, 20, 30, 0]);
      assert.deepEqual([...rgbNonMatch.rgba], [10, 20, 30, 255]);
      assert.deepEqual(computeImagePixelDiffRatio(rgbOpaque, rgbTrans), {
        totalPixels: 1,
        mismatchedPixels: 1,
        diffPct: 100,
        sizeMismatch: false,
      });

      const grayOpaque = decodePngRgba(mkTestPng(0, [77]));
      const grayTrans = decodePngRgba(mkTestPng(0, [77], [0, 77]));
      assert.deepEqual([...grayOpaque.rgba], [77, 77, 77, 255]);
      assert.deepEqual([...grayTrans.rgba], [77, 77, 77, 0]);
      assert.equal(computeImagePixelDiffRatio(grayOpaque, grayTrans).diffPct, 100);
    }

    // R155: collectHtmlFiles must skip symlinks escaping outside the scanned directory
    {
      const r155Root = join(scratch, "r155-html-sym");
      const distDir = join(r155Root, "repo/dist");
      const outsideDir = join(r155Root, "outside");
      mkdirSync(distDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      const insideHtml = join(distDir, "index.html");
      const outsideHtml = join(outsideDir, "secret.html");
      writeFileSync(insideHtml, "<!doctype html><html><body>ok</body></html>\n");
      writeFileSync(outsideHtml, "<!doctype html><html><body>secret</body></html>\n");
      try {
        symlinkSync(insideHtml, join(distDir, "alias.html"));
        symlinkSync(outsideHtml, join(distDir, "escape.html"));
        symlinkSync(join(distDir, "missing.html"), join(distDir, "broken.html"));
      } catch {}
      const collected = collectHtmlFiles([distDir]);
      assert.equal(collected.includes(insideHtml), true, "R155 collectHtmlFiles keeps regular in-root HTML");
      assert.equal(collected.includes(join(distDir, "alias.html")), true, "R155 collectHtmlFiles keeps in-root symlink");
      assert.equal(collected.includes(join(distDir, "escape.html")), false, "R155 collectHtmlFiles skips escaping symlink");
      assert.equal(collected.includes(join(distDir, "broken.html")), false, "R155 collectHtmlFiles skips broken symlink");
    }

    // R158: probePixelBehindElements gradient div/label/td/li/h4 coverage
    {
      const rtSelfSrc = readFileSync(rtSelfPath, "utf8");
      assert.match(
        rtSelfSrc,
        /(?:querySelectorAll|queryAllDeep)\("h1, h2, h3, h4, h5, h6, p, a, button, label, td, th, li, dt, dd, figcaption, blockquote, span, div, strong, em, small"\)/,
        "R158 probePixelBehindElements must include div, h4-h6, label, td, th, li, and phrasing elements"
      );
      // Hardening: Chromium sandbox on by default (--no-sandbox / DSAF_NO_SANDBOX=1 opt out) and the navigation policy.
      {
        assert.equal(chromiumLaunchOptions().chromiumSandbox, true, "Chromium must launch with its sandbox by default");
        assert.equal(chromiumLaunchOptions(true, { channel: "chrome" }).chromiumSandbox, false);
        assert.equal(parseArgs(["x.html"]).noSandbox, process.env.DSAF_NO_SANDBOX === "1");
        assert.equal(parseArgs(["x.html", "--no-sandbox"]).noSandbox, true, "--no-sandbox must opt out of the Chromium sandbox");
        assert.match(withSandboxHint(new Error("browserType.launch: No usable sandbox!")).message, /--no-sandbox or set DSAF_NO_SANDBOX=1/);
        assert.doesNotMatch(withSandboxHint(new Error("Executable doesn't exist")).message, /DSAF_NO_SANDBOX/);
        // R12-10: safeHomedir() prevents homedir() failures from masking primaryErr/withSandboxHint or probing relative paths
        {
          assert.equal(safeHomedir(() => { throw new Error("uv_os_homedir ENOENT"); }), "");
          assert.equal(safeHomedir(() => "  \n "), "");
          assert.equal(safeHomedir(() => null), "");
          const fakeHome = join(scratch, "r12-10-home");
          assert.equal(safeHomedir(() => fakeHome), fakeHome);
          const throwHome = () => {
            throw new Error("uv_os_homedir ENOENT");
          };
          assert.ok(Array.isArray(discoverChromeFallbackPaths(throwHome)));
          assert.ok(Array.isArray(discoverWebkitFallbackPaths(throwHome)));
          const prevPbPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
          const prevLocalAppData = process.env.LOCALAPPDATA;
          const fakeBrowsers = join(scratch, "r12-10-pw");
          const fakeWebkitRun = join(fakeBrowsers, "webkit-9999", "pw_run.sh");
          const fakeChromeBin = join(fakeBrowsers, "chromium-9999", "chrome-linux", "chrome");
          mkdirSync(join(fakeBrowsers, "webkit-9999"), { recursive: true });
          mkdirSync(join(fakeBrowsers, "chromium-9999", "chrome-linux"), { recursive: true });
          writeFileSync(fakeWebkitRun, "#!/bin/sh\n");
          writeFileSync(fakeChromeBin, "");
          const relCacheCwd = join(scratch, "r12-10-relcwd");
          const relWebkitRun = join(relCacheCwd, ".cache", "ms-playwright", "webkit-8888", "pw_run.sh");
          mkdirSync(join(relCacheCwd, ".cache", "ms-playwright", "webkit-8888"), { recursive: true });
          writeFileSync(relWebkitRun, "#!/bin/sh\n");
          const origCwd = process.cwd();
          try {
            process.env.PLAYWRIGHT_BROWSERS_PATH = fakeBrowsers;
            delete process.env.LOCALAPPDATA;
            assert.ok(
              discoverWebkitFallbackPaths(throwHome).includes(fakeWebkitRun),
              "R12-10: discoverWebkitFallbackPaths must still use PLAYWRIGHT_BROWSERS_PATH when homedir() throws"
            );
            assert.ok(
              discoverChromeFallbackPaths(throwHome).includes(fakeChromeBin),
              "R12-10: discoverChromeFallbackPaths must still use PLAYWRIGHT_BROWSERS_PATH when homedir() throws"
            );
            delete process.env.PLAYWRIGHT_BROWSERS_PATH;
            process.chdir(relCacheCwd);
            assert.deepEqual(
              discoverWebkitFallbackPaths(() => ""),
              [],
              "R12-10: empty homedir() must not probe relative .cache/ms-playwright in cwd"
            );
            assert.deepEqual(
              discoverWebkitFallbackPaths(throwHome),
              [],
              "R12-10: throwing homedir() must not probe relative .cache/ms-playwright in cwd"
            );
          } finally {
            process.chdir(origCwd);
            if (prevPbPath === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
            else process.env.PLAYWRIGHT_BROWSERS_PATH = prevPbPath;
            if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
            else process.env.LOCALAPPDATA = prevLocalAppData;
          }
          const mockChromiumSandboxFail = {
            launch: async () => {
              throw new Error("browserType.launch: No usable sandbox!");
            },
          };
          await assert.rejects(
            () => launchChromium(mockChromiumSandboxFail, null, false, {}, throwHome),
            /No usable sandbox[\s\S]*DSAF_NO_SANDBOX=1/,
            "R12-10: homedir() failure must not mask primaryErr/withSandboxHint in launchChromium"
          );
        }
        assert.equal(parseArgs(["x.html", "--same-origin-only"]).sameOriginOnly, true);
        assert.equal(navBlockReason("https://a.test/app", "https://sso.test/login"), null, "cross-origin http(s) stays allowed by default");
        assert.match(navBlockReason("https://a.test/app", "https://sso.test/login", true), /same-origin-only/, "--same-origin-only must block leaving the starting origin");
        assert.equal(navBlockReason("http://a.test/app", "https://a.test/other", false), null);
        const navLocal = pathToFileURL(join(scratch, "nav", "site", "index.html")).href;
        assert.ok(navBlockReason("https://a.test/", navLocal), "http(s) -> file: must be blocked");
        assert.ok(navBlockReason("https://a.test/", "data:text/html,x"), "http(s) -> data: must be blocked");
        assert.equal(navBlockReason(navLocal, new URL("sub/page.html", navLocal).href), null);
        assert.ok(navBlockReason(navLocal, new URL("../secret.html", navLocal).href), "file: page must stay inside its starting directory");
        assert.ok(navBlockReason(navLocal, new URL("%2e%2e/secret.html", navLocal).href));
        assert.ok(navBlockReason(navLocal, "https://a.test/"));
        const symNavSite = join(scratch, "nav-sym", "site");
        const symNavOutside = join(scratch, "nav-sym", "outside");
        mkdirSync(symNavSite, { recursive: true });
        mkdirSync(symNavOutside, { recursive: true });
        writeFileSync(join(symNavOutside, "secret.html"), "<!doctype html><title>s</title>");
        symlinkSync(symNavOutside, join(symNavSite, "sym"));
        assert.ok(
          navBlockReason(pathToFileURL(join(symNavSite, "index.html")).href, pathToFileURL(join(symNavSite, "sym", "secret.html")).href),
          "file: navigation through symlink pointing outside starting directory must be blocked"
        );
        assert.ok(navBlockReason("about:blank", "file:" + "///nonexistent/secret.html", true), "R10-SEC-H5: about:blank -> file: must be blocked");
        assert.ok(navBlockReason("blob:https://a.test/1", "https://evil.test", true), "R10-SEC-H5: blob: base scheme must fail closed");
        for (const h of [
          "[::ffff:a9fe:a9fe]",
          "[0:0:0:0:0:ffff:169.254.169.254]",
          "[::ffff:6464:64c8]",
          "[::a9fe:a9fe]",
          "[fd00:ec2::254]",
          "[2001::a9fe:a9fe]",
          "[64:ff9b::1:169.254.169.254]",
          "[64:ff9b:1::1]",
          "[100::1]",
          "[2001:db8::1]",
          "198.18.0.1",
          "192.88.99.1",
          "10.0.0.1",
          "0.0.0.0",
        ]) {
          assert.equal(isDisallowedPrivateHost(h), true, `R11-SEC-H1/R12-SEC-M1: must flag ${h} as disallowed private/metadata host`);
        }
        assert.equal(isDisallowedPrivateHost("localhost"), false);
        assert.equal(isDisallowedPrivateHost("localhost", { blockLoopback: true }), true, "R12-SEC-H2: blockLoopback must block localhost");
        assert.equal(isDisallowedPrivateHost("localhost.", { blockLoopback: true }), true, "R12-SEC-H2: blockLoopback must block localhost.");
        assert.equal(isDisallowedPrivateHost("evil.localhost.", { blockLoopback: true }), true, "R12-SEC-H2: blockLoopback must block *.localhost");
        assert.equal(await resolveHostDisallowed("localhost.", { blockLoopback: true }), true, "R12-SEC-H2: resolveHostDisallowed must block localhost.");
        assert.equal(await resolveHostDisallowed("sub.localhost", { blockLoopback: true }), true, "R12-SEC-H2: resolveHostDisallowed must block *.localhost");
        assert.equal(isDisallowedPrivateHost("127.0.0.1", { blockLoopback: true }), true);
        // R7-18: canonicalize octal/hex/integer non-IPv6 IPv4 literals and reject non-canonical loopback/private forms directly
        for (const h of [
          "012.0.0.1",
          "0177.0.0.1",
          "2130706433",
          "0x7f.0.0.1",
          "0x7f000001",
          "0xa9fea9fe",
          "0251.0376.0251.0376",
          "127.1",
          "0",
          "999.999.999.999",
          "1.2.3.4/evil",
        ]) {
          assert.equal(isDisallowedPrivateHost(h), true, `R7-18: must flag non-canonical/private/malformed host ${h}`);
        }
        assert.equal(isDisallowedPrivateHost("0177.0.0.1", { blockLoopback: true }), true);
        assert.equal(isDisallowedPrivateHost("2130706433", { blockLoopback: true }), true);
        assert.equal(isDisallowedPrivateHost("127.0.0.1"), false, "R7-18 control: canonical 127.0.0.1 remains allowed when blockLoopback=false");
        assert.equal(isDisallowedPrivateHost("8.8.8.8"), false, "R7-18 control: public IPv4 remains allowed");
        assert.equal(isDisallowedPrivateHost("example.com"), false, "R7-18 control: public hostname remains allowed");

        // R8-19: reject leading-zero octets in IPv4-mapped IPv6 tails
        for (const h of [
          "[::ffff:0177.0.0.1]",
          "[::ffff:012.0.0.1]",
          "[::ffff:0251.0376.0251.0376]",
          "[::ffff:08.08.08.08]",
          "[64:ff9b::08.08.08.08]",
          "[::00.0.0.1]",
        ]) {
          assert.equal(isDisallowedPrivateHost(h), true, `R8-19: must reject leading-zero IPv4-mapped IPv6 tail ${h}`);
        }
        assert.equal(isDisallowedPrivateHost("[::ffff:8.8.8.8]"), false, "R8-19 control: public IPv4-mapped IPv6 remains allowed");
        assert.equal(isDisallowedPrivateHost("[::ffff:127.0.0.1]"), false, "R8-19 control: loopback IPv4-mapped IPv6 remains allowed when blockLoopback=false");

        // R8-18: auditReflow400 skips cleanly without mutating viewport when readOnly=true
        {
          let vpChanged = false;
          const mockPage = {
            viewportSize: () => ({ width: 1280, height: 800 }),
            setViewportSize: async () => { vpChanged = true; },
          };
          const roReflow = await auditReflow400(mockPage, { file: "ro.html", readOnly: true });
          assert.equal(roReflow.checked, true);
          assert.equal(roReflow.readOnlySkipped, true, "R8-18: auditReflow400 must set readOnlySkipped=true when readOnly=true");
          assert.equal(roReflow.passed, true);
          assert.equal(vpChanged, false, "R8-18: auditReflow400 must not call setViewportSize when readOnly=true");
        }

        // R8-13: installNavPolicy joins Set-Cookie array headers with "\n" for route.fulfill under blockPrivateHosts=1
        {
          const cookieSrv = http.createServer((_req, res) => {
            res.setHeader("Set-Cookie", ["sid=abc123; Path=/; HttpOnly", "theme=dark; Path=/"]);
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end("<!doctype html><title>Cookies</title><body>ok</body>");
          });
          await new Promise((r) => cookieSrv.listen(0, "127.0.0.1", r));
          try {
            const port = cookieSrv.address().port;
            let routeHandler = null;
            let fulfilled = null;
            const fakePage = {
              route: async (_pat, fn) => { routeHandler = fn; },
              unroute: async () => {},
              on: () => {},
              off: () => {},
            };
            const baseUrl = `http://127.0.0.1:${port}/`;
            const nav = await installNavPolicy(fakePage, baseUrl, { blockPrivateHosts: true, notes: [] });
            try {
              assert.ok(typeof routeHandler === "function");
              await routeHandler({
                request: () => ({
                  url: () => baseUrl,
                  method: () => "GET",
                  allHeaders: async () => ({}),
                  headers: () => ({}),
                  isNavigationRequest: () => true,
                  frame: () => ({ parentFrame: () => null, page: () => fakePage }),
                }),
                fulfill: async (opts) => { fulfilled = opts; },
                abort: async () => {},
                fallback: async () => {},
              });
              assert.equal(fulfilled?.status, 200);
              assert.equal(
                fulfilled?.headers?.["set-cookie"],
                "sid=abc123; Path=/; HttpOnly\ntheme=dark; Path=/",
                "R8-13: route.fulfill must receive newline-joined multi-cookie set-cookie header"
              );
            } finally {
              await nav.dispose();
            }
          } finally {
            await new Promise((r) => cookieSrv.close(r));
          }
        }
      }
      if (probeRuntimeDeps([scratch]).playwrightAvailable) {
        // R13: an unloadable target (port 9 is refused by the browser) leaves the other page's report, never a pass.
        const unDir = join(scratch, "unanalysed-target");
        mkdirSync(unDir, { recursive: true });
        const unHtml = join(unDir, "index.html");
        writeFileSync(unHtml, '<!doctype html><html lang="en"><head><title>Up</title></head><body><main><h1 style="color:#0f172a;">Up</h1></main></body></html>\n');
        const unOut = join(unDir, "out.json");
        const unRes = spawnSync(process.execPath, [fileURLToPath(RUNTIME_MODULE_URL), unHtml, "http://127.0.0.1:9/down", "--skip-shell-check", "--no-timestamp", "--out", unOut], { encoding: "utf8" });
        if (!/Executable doesn't exist|Playwright not found|browserType\.launch/i.test(unRes.stderr || "")) {
          assert.equal(unRes.status, 3, `an unanalysed target exits 3: ${unRes.stderr}`);
          const unJson = JSON.parse(readFileSync(unOut, "utf8"));
          assert.equal(unJson.files.length, 1, "the reachable page is still reported");
          assert.deepEqual(unJson.unanalysedTargets.map((u) => u.target), ["http://127.0.0.1:9/down"]);
          assert.equal(unJson.coverageStatus, "incomplete");
          assert.equal(unJson.allPassed, false, "an unanalysed target is never a pass");
          assert.ok(unJson.needsReview.some((r) => r.ruleId === "dsaf/runtime-check-failed" && r.file === "http://127.0.0.1:9/down"));
          const allDownOut = join(unDir, "all-down.json");
          const allDownRes = spawnSync(process.execPath, [fileURLToPath(RUNTIME_MODULE_URL), "http://127.0.0.1:9/a", "http://127.0.0.1:9/b", "--no-timestamp", "--out", allDownOut], { encoding: "utf8" });
          assert.equal(allDownRes.status, 3);
          const allDown = JSON.parse(readFileSync(allDownOut, "utf8"));
          assert.equal(allDown.files.length, 0);
          assert.equal(allDown.allPassed, false, "no page analysed is never a pass");
          assert.ok(!/AUDIT_RUNTIME_ALL_PASSED/.test(allDownRes.stdout), allDownRes.stdout);
        }
      }
      if (probeRuntimeDeps([scratch]).playwrightAvailable) {
        // R14-runtime-4: a page Content-Security-Policy does not keep axe-core out, and an axe-core that cannot run is
        // missing coverage, not an accessibility failure. A stub stands in for axe-core so the test needs no install.
        const cspDir = join(scratch, "r14-csp");
        mkdirSync(cspDir, { recursive: true });
        const cspHtml = join(cspDir, "index.html");
        writeFileSync(
          cspHtml,
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'unsafe-inline'; script-src 'self'"><title>CSP</title></head><body><main><h1 style="color:#0f172a;">CSP</h1></main></body></html>\n`
        );
        const stubAxe = join(cspDir, "stub-axe.js");
        writeFileSync(stubAxe, 'window.axe = { run: async () => ({ violations: [{ id: "r14-stub", impact: "serious", help: "stub", helpUrl: "", tags: ["wcag2a"], nodes: [{ target: ["h1"] }] }], incomplete: [] }) };\n');
        const brokenAxe = join(cspDir, "broken-axe.js");
        writeFileSync(brokenAxe, 'throw new Error("r14 broken axe");\n');
        const cspRun = (axeFile, out) => spawnSync(process.execPath, [rtSelfPath, cspHtml, "--skip-shell-check", "--no-timestamp", "--axe", axeFile, "--out", join(cspDir, out)], { encoding: "utf8" });
        const cspRes = cspRun(stubAxe, "csp.json");
        if (!/Executable doesn't exist|Playwright not found|browserType\.launch/i.test(cspRes.stderr || "")) {
          const cspJson = JSON.parse(readFileSync(join(cspDir, "csp.json"), "utf8"));
          const cspRules = cspJson.findings.map((f) => f.ruleId);
          assert.ok(cspRules.includes("axe/r14-stub"), `R14-runtime-4: axe-core runs on a page whose CSP forbids inline scripts: ${JSON.stringify(cspRules)}`);
          assert.ok(!cspRules.includes("axe/axe-execution-error"), "R14-runtime-4");
          assert.equal(cspJson.coverageStatus, "complete");
          const brokenRes = cspRun(brokenAxe, "broken.json");
          const brokenJson = JSON.parse(readFileSync(join(cspDir, "broken.json"), "utf8"));
          assert.equal(brokenRes.status, 0, `R14-runtime-4: axe-core failing to run does not fail the gate: ${brokenRes.stderr}`);
          assert.ok(!brokenJson.findings.some((f) => f.tier === "floor"), `R14-runtime-4: no Floor finding: ${JSON.stringify(brokenJson.findings)}`);
          assert.equal(brokenJson.coverageStatus, "partial", "R14-runtime-4: but coverage is partial");
          assert.ok(brokenJson.needsReview.some((r) => r.ruleId === "axe/*" && /r14 broken axe/.test(r.message)), JSON.stringify(brokenJson.needsReview));
          assert.match(brokenRes.stdout, /AUDIT_RUNTIME_INCOMPLETE \(axe: axe-core could not run/);

          // R14-runtime-5: a page whose main thread never yields is closed at the deadline and reported as not analysed (exit 3).
          const hangHtml = join(cspDir, "hang.html");
          writeFileSync(hangHtml, '<!doctype html><html lang="en"><head><title>Hang</title></head><body><main><h1 style="color:#0f172a;">Hang</h1></main><script>addEventListener("load", () => setTimeout(() => { for (;;) {} }, 50));</script></body></html>\n');
          const hangT0 = Date.now();
          const hangRes = spawnSync(process.execPath, [rtSelfPath, hangHtml, "--skip-shell-check", "--no-timestamp", "--target-timeout", "2", "--out", join(cspDir, "hang.json")], { encoding: "utf8", timeout: 120_000 });
          assert.equal(hangRes.status, 3, `R14-runtime-5: a blocked page exits 3: ${hangRes.status} ${hangRes.signal} ${hangRes.stderr}`);
          assert.ok(Date.now() - hangT0 < budgetMs(15_000), "R14-runtime-5: the run ends at the deadline, not when the page yields");
          const hangJson = JSON.parse(readFileSync(join(cspDir, "hang.json"), "utf8"));
          assert.equal(hangJson.files.length, 0);
          assert.equal(hangJson.coverageStatus, "incomplete");
          assert.match(hangJson.unanalysedTargets[0].reason, /not finished after 2s \(--target-timeout\)/);
          assert.equal(hangJson.allPassed, false);

          // R14-runtime-7: the inspector and the wiring diff load pages of their own; the same deadline ends them.
          const blockedHtml = join(cspDir, "blocked.html");
          writeFileSync(blockedHtml, '<!doctype html><html lang="en"><head><title>Blocked</title></head><body><h1>Blocked</h1><script>for (;;) {}</script></body></html>\n');
          for (const [args, expected] of [
            [["--inspect", blockedHtml], /not finished after 2s \(--target-timeout\)/],
            [["--wiring-before", cspHtml, "--wiring-after", blockedHtml], /TARGET wiring diff .*: NOT ANALYSED \(not finished after 2s/],
          ]) {
            const r = spawnSync(process.execPath, [rtSelfPath, ...args, "--target-timeout", "2"], { encoding: "utf8", timeout: 120_000 });
            assert.equal(r.status, 3, `R14-runtime-7: ${args[0]}: ${r.status} ${r.signal} ${r.stderr}`);
            assert.match(r.stdout + r.stderr, expected, "R14-runtime-7");
          }

          // R14-runtime-8: a browser binary that dies at launch exits 3, a path with no file exits 2.
          const launchRun = (exe) => spawnSync(process.execPath, [rtSelfPath, cspHtml, "--json", "--executable-path", exe], { encoding: "utf8" });
          const dead = launchRun(process.execPath); // node rejects the browser flags and exits
          assert.equal(dead.status, 3, `R14-runtime-8: ${dead.stderr}`);
          assert.equal(JSON.parse(dead.stdout).error.exitCode, 3, "R14-runtime-8");
          assert.equal(launchRun(join(cspDir, "no-such-browser")).status, 2, "R14-runtime-8");

          // R14-tokens-15: the captured root variables are the project's: not a library's, nor one of `externalVarPrefixes`
          // of the config of the project or of --config.
          const varsDir = join(scratch, "r14-vars");
          mkdirSync(varsDir);
          const varsHtml = join(varsDir, "index.html");
          writeFileSync(varsHtml, '<!doctype html><html lang="en"><head><title>V</title><style>:root{--brand:#111;--twitter-blue:#1d9bf0;--nextStep:1;--mantine-color-text:#000;--bs-body-bg:#fff;--tw-ring:0;--acme-ink:#111;--more-ink:#111}</style></head><body><main><h1 style="color:#0f172a;">V</h1></main></body></html>\n');
          const varsOf = (...extra) => {
            const r = spawnSync(process.execPath, [rtSelfPath, varsHtml, "--skip-shell-check", "--skip-interactions", "--root-dir", varsDir, ...extra, "--out", join(varsDir, "o.json")], { encoding: "utf8" });
            return r.status === 2 ? r.stderr : Object.keys(JSON.parse(readFileSync(join(varsDir, "o.json"), "utf8")).files[0].computedVars);
          };
          assert.deepEqual(varsOf(), ["--acme-ink", "--brand", "--more-ink", "--nextStep", "--twitter-blue"], "R14-tokens-15");
          writeFileSync(join(varsDir, "dsaf.config.json"), '{ "externalVarPrefixes": ["--acme-"] }');
          assert.deepEqual(varsOf(), ["--brand", "--more-ink", "--nextStep", "--twitter-blue"], "R14-tokens-15: the project's config");
          writeFileSync(join(varsDir, "other.json"), '{ "externalVarPrefixes": ["--more-"] }');
          assert.deepEqual(varsOf("--config", join(varsDir, "other.json")), ["--acme-ink", "--brand", "--nextStep", "--twitter-blue"], "R14-tokens-15: --config");
          writeFileSync(join(varsDir, "dsaf.config.json"), '{ "externalVarPrefixes": ["acme"] }');
          assert.match(varsOf(), /"externalVarPrefixes" must be/, "R14-tokens-15: an invalid config is an error");

          // R14-tokens-14: a colour outside sRGB is measured by its luminance in the browser too, with the numbers of the
          // token audit, and a computed value that is not rgb() is read, not taken for transparent.
          const { mod: kitPw } = loadPeer(["playwright", "@playwright/test"], [scratch], (m) => m?.chromium);
          const kitBrowser = kitPw?.chromium ? await launchChromium(kitPw.chromium, null, process.env.DSAF_NO_SANDBOX === "1") : null;
          try {
            if (kitBrowser) {
              const { blendOver, contrastRatio, parseCssColorToRgba } = await import("./audit-tokens.mjs");
              const { auditThemeScopeAndDarkPatches, inspectElement } = await import(RUNTIME_MODULE_URL);
              // R14-runtime-12: a popup that opens just before the audit of a page ends is noted, however long the browser takes to
              // show it: the page asks for it and the policy ends at once.
              const popHome = pathToFileURL(join(scratch, "pop-home.html")).href;
              writeFileSync(join(scratch, "pop-home.html"), "<!doctype html><title>p</title>\n");
              const popupNotes = async (script) => {
                const popPage = await kitBrowser.newPage();
                const notes = [];
                const nav = await installNavPolicy(popPage, popHome, { notes });
                await popPage.goto(popHome);
                await nav.arm();
                await popPage.evaluate(script);
                const start = Date.now();
                await nav.dispose();
                const quick = Date.now() - start < 5000; // the longest that dispose() waits for a popup that never comes
                await popPage.close();
                return [quick, ...notes.map((n) => n.slice(NAV_POLICY_NOTE.length).replace(/:.*/s, ""))];
              };
              assert.deepEqual(
                [await popupNotes('window.open("../outside.html")'), await popupNotes('window.open("")'), await popupNotes('window.open("data:text/html,x")'), await popupNotes('window.open("mailto:a")'), await popupNotes("0")],
                [[true, "blocked popup request", "closed popup"], [true, "closed popup"], [true, "blocked popup"], [true, "blocked popup"], [true]],
                "R14-runtime-12"
              );

              const page = await kitBrowser.newPage({ viewport: { width: 1000, height: 700 } });
              // R14-runtime-17: Chromium accepts every value that the CSS exports write, in the property that the token is for.
              const { exportDtcgTokens } = await import("./audit-tokens.mjs");
              const { exportDesignMd } = await import("./audit-design-md.mjs");
              const { EXPORT_TYPES, exportTypesTree } = await import("./audit-tokens-selftest.mjs");
              const typographyCss = { family: "font-family: $", size: "font-size: $", weight: "font-weight: $", height: "line-height: $", spacing: "letter-spacing: $" };
              const cssFor = (name) => {
                const group = Object.keys(EXPORT_TYPES).find((type) => name.startsWith(`--${type.toLowerCase()}-v`));
                return EXPORT_TYPES[group]?.[0] ?? typographyCss[/(family|size|weight|height|spacing)$/.exec(name)?.[1]];
              };
              const designMd = '---\nname: T\ntypography:\n  h1: { fontFamily: Exo 2, fontSize: 48px, fontWeight: semi-bold, lineHeight: 1.1, letterSpacing: -0.02em }\n---\n# T\n';
              const css = exportDtcgTokens(exportTypesTree(), "css");
              const declsOf = (text) => [...text.matchAll(/^ {2}(--[\w-]+): (.*);$/gm)].map((m) => [m[1], m[2]]);
              // Tailwind has other names for the same tokens, in the same order.
              const tailwind = declsOf(exportDtcgTokens(exportTypesTree(), "tailwind-v4")).map(([, value], i) => [declsOf(css)[i][0], value]);
              const decls = [...declsOf(css), ...tailwind, ...["css", "tailwind-v4"].flatMap((format) => declsOf(exportDesignMd(designMd, format, { markdown: true })))];
              assert.ok(decls.length > 100, "R14-runtime-17");
              const refused = await page.evaluate((all) => all.filter(([, , decl]) => !decl || !CSS.supports(decl)), decls.map(([name, value]) => [name, value, cssFor(name)?.replace("$", () => value)]));
              assert.deepEqual(refused, [], "R14-runtime-17");
              const pairs = [
                ["color(display-p3 1 0 0)", "rgb(255 255 255)", 3.76],
                ["oklch(0.62 0.3 265)", "rgb(255 255 255)", 3.97],
                ["oklch(0.7 0.3 150)", "rgb(15 23 42)", 7.49],
                ["color(display-p3 1 0 0 / 0.5)", "rgb(255 255 255)", 2.36],
                ["rgb(119 119 119)", "rgb(255 255 255)", 4.47],
              ];
              await page.setContent('<p id="x">x</p>');
              const inPage = await page.evaluate(
                withColorKit((list) => {
                  const cs = getComputedStyle(document.getElementById("x"));
                  return list.map(([fg, bg]) => {
                    Object.assign(document.getElementById("x").style, { color: fg, backgroundColor: bg });
                    const under = colorKit.parse(cs.backgroundColor);
                    return colorKit.floor2(colorKit.ratio(colorKit.over(colorKit.parse(cs.color), under), under));
                  });
                }),
                pairs
              );
              const inNode = pairs.map(([fg, bg]) => {
                const [f, b] = [fg, bg].map((c) => parseCssColorToRgba(c));
                return contrastRatio(blendOver(f, f[3], b), b);
              });
              assert.deepEqual([inPage, inNode], [pairs.map((p) => p[2]), pairs.map((p) => p[2])], "R14-tokens-14: page and token audit agree");

              await page.setContent('<body style="background:#fff"><p data-pixel-behind style="color:oklch(0.62 0.3 265)">Blue</p><p data-pixel-behind style="color:color(display-p3 0.9 0 0)">Red</p><p data-pixel-behind style="background:color(display-p3 1 0 0);color:#fff">On red</p></body>');
              const seen = await probePixelBehindElements(page);
              assert.deepEqual(seen.map((p) => [p.ratio, p.pass]), [[3.97, false], [4.56, true], [3.76, false]], `R14-tokens-14: ${JSON.stringify(seen)}`);
              assert.ok(seen.every((p) => p.fg.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)), "R14-tokens-14: the report keeps an sRGB value");

              await page.setContent('<html style="background:oklch(0.2 0.02 260)"><body><section style="width:300px;height:200px;background:oklch(0.98 0 0)"><button id="b" style="color:oklch(0.62 0.3 265);background:oklch(1 0 0)">Go</button></section></body></html>');
              assert.equal((await auditThemeScopeAndDarkPatches(page)).passed, false, "R14-tokens-14: a light patch on an oklch() dark page");
              assert.equal((await inspectElement(page, "#b")).element.colors.wcagContrast, 3.97, "R14-tokens-14: dsaf inspect");

              // R14-tokens-27: dsaf inspect measures what the page paints, or says why it cannot
              await page.setContent(
                '<html style="background:#fff"><body><p id="alpha" style="color:rgba(0,0,0,.4)">x</p><p id="op" style="color:#000;opacity:.4">x</p>' +
                  '<div style="background:rgba(0,0,0,.5)"><p id="tint" style="color:#fff">x</p></div><div style="opacity:.5"><p id="group" style="color:#000;background:#fff">x</p></div>' +
                  '<div style="background:linear-gradient(red,blue)"><p id="grad">x</p><p id="solid" style="color:#fff;background:#000">x</p></div>' +
                  '<div style="position:relative"><svg style="position:absolute;inset:0;width:100%;height:100%"></svg><p id="over" style="position:relative">x</p></div></body></html>'
              );
              const inspected = (id, opts) => inspectElement(page, `#${id}`, opts);
              const seenInspect = {};
              for (const id of ["alpha", "op", "tint", "group", "grad", "solid", "over"]) {
                const { wcagContrast, wcagContrastReason } = (await inspected(id)).element.colors;
                seenInspect[id] = wcagContrast ?? wcagContrastReason;
              }
              assert.deepEqual(
                seenInspect,
                { alpha: 2.84, op: 2.84, tint: 3.94, group: 3.94, grad: "a gradient on <div> is behind the text", solid: 21, over: "<svg> is behind the text and is not one of its ancestors" },
                "R14-tokens-27"
              );
              const { patchPreview } = await inspected("alpha", { patch: "color: rgba(0,0,0,.8)" });
              assert.deepEqual([patchPreview.before.wcagContrast, patchPreview.after.wcagContrast], [2.84, 12.63], "R14-tokens-27: --patch");
              const { patchPreview: toGradient } = await inspected("alpha", { patch: "background: linear-gradient(red, blue)" });
              assert.deepEqual([toGradient.after.wcagContrast, toGradient.after.wcagContrastReason, toGradient.delta.wcagContrast], [null, "a gradient on <p> is behind the text", null], "R14-tokens-27: --patch");

              // R14-runtime-9: --patch measures the end of a transition, not its first moment, and leaves no trace
              const patched = async (id, patch) => {
                const { before, after } = (await inspected(id, { patch })).patchPreview;
                return [before.wcagContrast, after.wcagContrast ?? after.wcagContrastReason, after.fontSizePx];
              };
              await page.setContent(
                '<style>body{background:#fff}@keyframes pulse{from{opacity:.2}to{opacity:1}}@keyframes fade{from{opacity:0}}p{font-size:16px}#moves{color:#aaa;transition:all .3s}</style>' +
                  '<p id="moves" style="margin: 1px">x</p><p id="pulse" style="animation:pulse 1s infinite alternate">x</p><p id="fade" style="animation:fade .3s">x</p>'
              );
              const moving = "an animation or a transition on <p> is changing the colors";
              assert.deepEqual(
                [await patched("moves", "color: #000; font-size: 40px"), await patched("moves", "color: #000; transition: color 2s"), await patched("moves", "animation: pulse 1s infinite")],
                [[2.32, 21, 40], [2.32, 21, 16], [2.32, moving, 16]],
                "R14-runtime-9"
              );
              assert.deepEqual(
                await page.evaluate(() => [document.getElementById("moves").getAnimations().length, document.getElementById("moves").getAttribute("style"), getComputedStyle(document.getElementById("moves")).color]),
                [0, "margin: 1px", "rgb(170, 170, 170)"],
                "R14-runtime-9: no transition runs on the way back, and the style is as before"
              );
              const contrastOf = async (id) => {
                const { wcagContrast, wcagContrastReason } = (await inspected(id)).element.colors;
                return wcagContrast ?? wcagContrastReason;
              };
              assert.deepEqual([await contrastOf("pulse"), await contrastOf("fade")], [moving, 21], "R14-runtime-9: an endless animation has no one contrast, an entrance ends first");

              // R14-runtime-10: the backdrop is found off screen, through pointer-events: none, and in ::before and ::after.
              // Where nothing is behind the text there is still a number, and the page is as before.
              const layer = "position:absolute;inset:0;background:#000";
              const inBox = (id, back) => `<div class="box">${back}<p id="${id}">x</p></div>`;
              await page.setContent(
                `<style>html{scroll-behavior:smooth}body{margin:0;background:#fff}.box,.box p{position:relative}.none{pointer-events:none!important}@layer u{.layered{pointer-events:none!important}}` +
                  `.over::before,.own::before{content:"";${layer};z-index:-1}.box.over,.own{z-index:0}.link::after{content:"";position:absolute;inset:0}.dot::after{content:"";position:absolute;top:0;right:0;width:4px;height:4px;background:red}` +
                  `#scroller{height:90px;overflow:auto}</style><x-card><p id="slotted" style="position:relative">x</p></x-card>` +
                  inBox("none", `<div class="none" style="${layer}"></div>`) + inBox("layered", `<div class="layered" style="${layer}"></div>`) + inBox("inert", `<div inert style="${layer}"></div>`) +
                  `<button id="covered" style="position:relative"><span style="${layer}"></span><span style="position:relative">x</span></button><p id="outside" style="position:absolute;left:-9999px">x</p>` +
                  inBox("solid", `<div style="${layer}"></div>`).replace("<p ", '<p style="background:#fff" ') + inBox("clear", `<div class="none" style="${layer};opacity:0"></div>`) + inBox("link", "").replace('class="box"', 'class="box link"') + inBox("dot", "").replace('class="box"', 'class="box dot"') +
                  `<div style="height:3000px"></div><p id="far">x</p>` + inBox("below", `<div style="${layer}"></div>`) + inBox("before", "").replace('class="box"', 'class="box over"') + `<p class="box own" id="own">x</p>` +
                  `<div id="scroller"><div style="height:600px"></div>${inBox("inner", `<div style="${layer}"></div>`)}</div>`
              );
              await page.evaluate((css) => {
                document.querySelector("x-card").attachShadow({ mode: "open" }).innerHTML = `<div style="position:relative"><div style="${css}"></div><slot></slot></div>`;
                scrollTo({ top: 150, behavior: "instant" });
                document.getElementById("scroller").scrollTop = 40;
              }, layer);
              const pageState = () => page.evaluate(() => [scrollY, document.getElementById("scroller").scrollTop, document.adoptedStyleSheets.length, document.documentElement.outerHTML]);
              const untouched = await pageState();
              assert.deepEqual(untouched.slice(0, 3), [150, 40, 0], "R14-runtime-10: the page is scrolled");
              const seenBehind = {};
              for (const id of ["none", "layered", "inert", "covered", "outside", "slotted", "below", "before", "own", "inner", "solid", "clear", "link", "dot", "far"]) seenBehind[id] = await contrastOf(id);
              const behind = "<div> is behind the text and is not one of its ancestors";
              const perhaps = "<div> is in the same place as the text and may be behind it";
              assert.deepEqual(
                seenBehind,
                {
                  none: behind, layered: perhaps, inert: perhaps, covered: behind.replace("div", "span"),
                  outside: "<p> is not visible, so what is behind the text is not known", slotted: behind, below: behind,
                  before: "::before of <div> is in the same place as the text", own: "::before of <p> is in the same place as the text", inner: behind,
                  solid: 21, clear: 21, link: 21, dot: 21, far: 21,
                },
                "R14-runtime-10"
              );
              assert.deepEqual(await pageState(), untouched, "R14-runtime-10: scroll positions, styles and markup are as before");

              // R14-runtime-11: a number only when every layer at the text is known. The numbers were compared with the painted pixels.
              const cover = "position:absolute;inset:0";
              const knownLayers = {
                // A background counts only where its box is, and the canvas has the background of <body>.
                floats: ['<div style="background:#000;height:0"><p id="floats" style="color:#777;margin:0">x</p></div>', 4.47],
                longer: ['<div style="background:#000;width:40px;white-space:nowrap"><span id="longer" style="color:#777">xxxx xxxx xxxx xxxx</span></div>', "the background is not the same behind all of the text"],
                block: ['<p id="block" style="background:#000;color:#777;width:40px;white-space:nowrap">xxxx xxxx xxxx xxxx</p>', "the background is not the same behind all of the text"],
                contents: ['<div style="display:contents;background:#000;opacity:.3"><p id="contents">x</p></div>', 21],
                row: ['<table><tr style="background:#333"><td id="row" style="color:#fff">x</td></tr></table>', 12.63],
                wrap: ['<a style="background:#000"><div id="wrap" style="color:#777">x</div></a>', "whether the background of <a> is behind the text is not known"],
                child: ['<button id="child" style="color:#fff;background:#fff;border:0"><span style="background:#000">x</span></button>', 21],
                // In front of the text, or between it and its box.
                scrim: [`<div style="position:relative"><p id="scrim">x</p><div style="${cover};background:rgba(255,255,255,.7)"></div></div>`, "<div> is in front of the text"],
                border: [`<div style="position:relative"><p id="border" style="margin:0">x</p><div style="${cover};border:20px solid red"></div></div>`, "<div> is in front of the text"],
                clear: [`<div style="position:relative"><p id="clear">x</p><a href="#x" style="${cover}"></a></div>`, 21],
                later: ['<p id="later" style="background:#fff;margin:0">x</p><div style="background:#000;height:40px;margin-top:-30px"></div>', "<div> is in the same place as the text and may be behind it"],
                spot: ['<div style="position:relative;height:40px"><div style="position:absolute;left:300px;width:9px;height:9px;box-shadow:0 0 0 400px rgba(0,0,0,.6)"></div><p id="spot">x</p></div>', "a shadow or an outline of <div> is in the same place as the text"],
                tail: ['<style>.tail::after{content:"";display:block;height:30px;margin-top:-30px;background:rgba(0,0,0,.5)}</style><div class="tail"><p id="tail" style="background:#fff;margin:0">x</p></div>', "::after of <div> is in the same place as the text"],
                spill: ['<div style="position:relative;height:0">xxxx</div><p id="spill" style="margin:0">xxxx</p>', "<div> is in the same place as the text and may be behind it"],
                // Paint of an ancestor that is not its background color.
                edge: ['<div style="border:30px solid red;width:200px"><p id="edge" style="margin:-25px 0 0">x</p></div>', "the text is over the border of <div>"],
                col: ['<table><colgroup style="background:#000"><col></colgroup><tr><td id="col">x</td></tr></table>', "the background of a <col> is behind the text"],
                inset: ['<p id="inset" style="box-shadow:inset 0 0 0 100px #000">x</p>', "an inset shadow of <p> is behind the text"],
                hairline: ['<p id="hairline" style="padding:9px;box-shadow:inset 0 0 0 1px #000,0 1px 3px #999">x</p>', 21],
                mask: ['<div style="-webkit-mask-image:linear-gradient(#000,transparent)"><p id="mask">x</p></div>', "a mask on <div> changes the colors"],
                clipped: ['<div style="background:#000;background-clip:content-box;padding:9px"><p id="clipped">x</p></div>', "the background of <div> is clipped"],
                // The letters.
                glow: ['<p id="glow" style="text-shadow:0 0 6px #000">x</p>', "a shadow or an outline of the letters is around the text"],
                other: ['<div id="other"><b style="color:red">x</b></div>', "the text of <div> is in <b>, which has a color of its own"],
              };
              const seenLayers = {};
              for (const [id, [markup]] of Object.entries(knownLayers)) {
                await page.setContent(`<body style="margin:0;background:#fff;color:#000">${markup}</body>`);
                seenLayers[id] = await contrastOf(id);
              }
              assert.deepEqual(seenLayers, Object.fromEntries(Object.entries(knownLayers).map(([id, [, want]]) => [id, want])), "R14-runtime-11");

              // R14-runtime-18: no number when something else than the computed color paints the letters: a pseudo-element, a selection,
              // the browser. The numbers and the reasons were compared with the painted pixels in Chromium and WebKit.
              const apart = (part, tag) => `${part} of <${tag}> has a color or a background of its own`;
              const placeholder = (tag) => `<${tag}> shows its placeholder, which has a color of its own`;
              const visited = "<a> can be a visited link, and a browser does not tell the color of those";
              const dates = "the parts of the date in <input> can have colors of their own";
              const selected = "the text is selected";
              const highlight = (id) => `const r = new Range(); r.selectNodeContents(${id}); CSS.highlights.set("h", new Highlight(r))`;
              // CSS, markup, result, script.
              const inks = {
                line: ["#line::first-line{color:#ddd}", '<p id="line">x</p>', apart("::first-line", "p")],
                lineBack: ["#lineBack::first-line{background:#ff0}", '<p id="lineBack">x</p>', apart("::first-line", "p")],
                lineAround: ["div::first-line{color:#ddd}", '<div><p><b id="lineAround">x</b></p></div>', apart("::first-line", "p")],
                lineAbove: ["div::first-line{color:#ddd}", '<div><p>a</p><p id="lineAbove">x</p></div>', 21],
                lineSame: ["#lineSame::first-line{letter-spacing:2px}", '<p id="lineSame">x</p>', 21],
                letter: ["#letter::first-letter{color:red}", '<p id="letter">xx</p>', apart("::first-letter", "p")],
                letterBefore: ["p::first-letter{color:red}", '<p>a <b id="letterBefore">x</b></p>', 21],
                hint: ["", '<input id="hint" placeholder="x">', placeholder("input")],
                hintSame: ["#hintSame::placeholder{color:#000;opacity:1}", '<input id="hintSame" placeholder="x">', 21],
                hintFaint: ["#hintFaint::placeholder{color:#000;opacity:.4}", '<textarea id="hintFaint" placeholder="x"></textarea>', placeholder("textarea")],
                hintBlank: ["", '<input id="hintBlank" placeholder=" ">', 21],
                hintGone: ["", '<input id="hintGone" placeholder="x" value="x">', 21],
                chosen: ["", '<p id="chosen">x</p>', selected, "getSelection().selectAllChildren(chosen)"],
                chosenOther: ["", '<p id="chosenOther">x</p><p id="b">x</p>', 21, "getSelection().selectAllChildren(b)"],
                chosenField: ["", '<input id="chosenField" value="x">', selected, "chosenField.focus(); chosenField.select()"],
                chosenAll: ["", '<input id="chosenAll" value="x">', selected, "getSelection().selectAllChildren(document.body)"],
                caret: ["", '<textarea id="caret">x</textarea>', 21, "caret.focus(); caret.setSelectionRange(0, 0)"],
                marked: ["::highlight(h){color:red}", '<p id="marked">x</p>', "a ::highlight() is on the text", highlight("marked")],
                markedOther: ["::highlight(h){color:red}", '<p id="markedOther">x</p><p id="b">x</p>', 21, highlight("b")],
                bullet: ["#bullet::marker{color:red}", '<ul><li id="bullet">x</li></ul>', 21],
                bulletOnly: ["#bulletOnly::marker{color:red}", '<ul><li id="bulletOnly" style="list-style-position:inside"></li></ul>', "::marker of <li> has a color of its own"],
                icon: ["#icon::before{content:'x';color:red}", '<i id="icon"></i>', "::before of <i> has a color of its own"],
                iconSame: ["#iconSame::before{content:'x'}", '<i id="iconSame"></i>', 21],
                opened: ["details::details-content{background:#000}", '<details open><summary>a</summary><p id="opened">x</p></details>', "::details-content of <details> is behind the text or changes its colors"],
                summary: ["details::details-content{background:#000}", '<details open><summary id="summary">x</summary>a</details>', 21],
                fill: ["#fill{-webkit-text-fill-color:#777}", '<p id="fill">x</p>', 4.47],
                clipText: ["#clipText::first-line{background:#777;-webkit-background-clip:text;color:transparent}", '<p id="clipText">x</p>', apart("::first-line", "p")],
                empty: ["#empty:visited{color:red}", '<a id="empty" href="" style="color:#000">x</a>', visited],
                emptyPlain: ["", '<a id="emptyPlain" href="" style="color:#000">x</a>', 21],
                emptyDefault: ["", '<a id="emptyDefault" href="">x</a>', visited],
                linked: ["#linked:visited{color:red}", '<a id="linked" href="#x" style="color:#000">x</a>', 21],
                closed: ["option{color:red}", '<select id="closed"><option>x</select>', 21],
                closedOption: ["", '<select><option id="closedOption">x</select>', "<option> is not visible, so what is behind the text is not known"],
                day: ["#day::-webkit-datetime-edit{color:red}", '<input type="date" id="day" value="2020-01-01">', dates],
                dayPlain: ["", '<input type="date" id="dayPlain" value="2020-01-01">', 21],
                file: ["", '<input type="file" id="file">', "<input> has no text"],
                meter: ["", '<meter id="meter" value=".5"></meter>', "<meter> has no text"],
                audio: ["", '<audio controls id="audio"></audio>', "<audio> is not painted in its text color"],
                video: ["", '<video controls id="video"></video>', "<video> is not painted in its text color"],
                frame: ["", '<iframe id="frame"></iframe>', "<iframe> is not painted in its text color"],
                emoji: ["", '<p id="emoji">\u{1F7E5} \u2764\uFE0F</p>', "the text is emoji, which have colors of their own"],
                digits: ["", '<p id="digits">12</p>', 21],
              };
              const seenInks = {};
              for (const [id, [css, markup, , script]] of Object.entries(inks)) {
                await page.setContent(`<style>body{margin:9px;background:#fff;color:#000}input,select,textarea{color:#000;background:#fff;border:1px solid}${css}</style>${markup}`);
                if (script) await page.evaluate(script);
                seenInks[id] = await contrastOf(id);
              }
              await page.evaluate(() => CSS.highlights.clear());
              assert.deepEqual(seenInks, Object.fromEntries(Object.entries(inks).map(([id, [, , want]]) => [id, want])), "R14-runtime-18");
              // A browser that is in use has visited links that are not known here; WebKit does not tell a text fragment, and forced colors change all.
              await page.setContent('<style>a:visited{color:red}</style><body style="background:#fff;color:#000"><a id="old" href="#x" style="color:#000">x</a><p id="p">x</p>');
              const reasonFor = async (id, opts) => (await inspected(id, opts)).element.colors.wcagContrastReason;
              assert.deepEqual([await reasonFor("old", { hasHistory: true }), await reasonFor("p", { hasTextFragment: true })], [visited, "the address of the page highlights a text in it"], "R14-runtime-18");
              await page.emulateMedia({ forcedColors: "active" });
              assert.equal(await reasonFor("p"), "forced colors are on", "R14-runtime-18");
              await page.emulateMedia({ forcedColors: null });
            }
          } finally {
            await kitBrowser?.close();
          }
        }
      }
      if (probeRuntimeDeps([scratch]).playwrightAvailable) {
        // A file: page that sends itself outside its directory and opens a popup: neither is followed, both are noted once.
        const navDir = join(scratch, "nav-policy", "site");
        mkdirSync(navDir, { recursive: true });
        writeFileSync(join(scratch, "nav-policy", "secret.html"), "<!doctype html><title>s</title><h1>NAV_POLICY_SECRET_MARKER</h1>\n");
        const navHtml = join(navDir, "index.html");
        writeFileSync(
          navHtml,
          '<!doctype html><html lang="en"><head><title>Nav Policy</title></head><body><main><h1 style="color:#0f172a;">Nav policy</h1><p style="color:#0f172a;">Stays here.</p></main><script>addEventListener("load",function(){window.open("../secret.html");setTimeout(function(){location.href="../secret.html"},0);setTimeout(function(){location.href="../secret.html"},50)})</script></body></html>\n'
        );
        const navOut = join(scratch, "nav-policy", "out.json");
        const navRes = spawnSync(process.execPath, [rtSelfPath, navHtml, "--skip-shell-check", "--out", navOut], { encoding: "utf8" });
        if (!/Executable doesn't exist|Playwright not found|browserType\.launch/i.test(navRes.stderr || "")) {
          const navJson = JSON.parse(readFileSync(navOut, "utf8"));
          const navNotes = navJson.files[0].consoleErrors.filter((n) => n.startsWith(NAV_POLICY_NOTE));
          assert.equal(navNotes.filter((n) => /blocked navigation \(file outside the starting directory\)/.test(n)).length, 1, `blocked navigation must be noted once: ${JSON.stringify(navNotes)}\n${navRes.stderr}`);
          assert.ok(navNotes.some((n) => /closed popup/.test(n)), `popup must be closed and noted: ${JSON.stringify(navNotes)}`);
          assert.match(navJson.files[0].file, /index\.html$/);
          assert.doesNotMatch(readFileSync(navOut, "utf8"), /NAV_POLICY_SECRET_MARKER/);
          assert.equal((navRes.stdout.match(/dsaf navigation policy: blocked navigation/g) || []).length, 1, `text output must report the blocked navigation once: ${navRes.stdout}`);

          // R9-SEC-M3: pre-arm blob:/outside redirects and iframe subframes outside allowed origin/tree must be blocked/blanked
          const preArmDataHtml = join(navDir, "pre-arm-data.html");
          writeFileSync(
            preArmDataHtml,
            '<!doctype html><html lang="en"><head><title>Redirect</title><script>location.href = URL.createObjectURL(new Blob(["<h1>PRE_ARM_BLOB</h1>"], { type: "text/html" }));</script></head><body><main><h1>Init</h1></main></body></html>\n'
          );
          const preArmOut = join(scratch, "nav-policy", "pre-arm.json");
          spawnSync(process.execPath, [rtSelfPath, preArmDataHtml, "--live", "--skip-shell-check", "--out", preArmOut], { encoding: "utf8" });
          const preArmJson = JSON.parse(readFileSync(preArmOut, "utf8"));
          assert.ok(
            preArmJson.files[0].consoleErrors.some((n) => n.startsWith(NAV_POLICY_NOTE) && /blob:|outside|file:/i.test(n)),
            `R9-SEC-M3: pre-arm blob redirect must trigger navPolicy note: ${JSON.stringify(preArmJson.files[0].consoleErrors)}`
          );

          const iframeHtml = join(navDir, "iframe-subframe.html");
          writeFileSync(
            iframeHtml,
            '<!doctype html><html lang="en"><head><title>Iframe Policy</title></head><body><main><h1>Host</h1><iframe title="ext" src="https://evil.example/track"></iframe><iframe title="data" src="data:text/html,IFRAME_DATA"></iframe></main></body></html>\n'
          );
          const iframeOut = join(scratch, "nav-policy", "iframe.json");
          spawnSync(process.execPath, [rtSelfPath, iframeHtml, "--live", "--skip-shell-check", "--same-origin-only", "--out", iframeOut], { encoding: "utf8" });
          const iframeJson = JSON.parse(readFileSync(iframeOut, "utf8"));
          const subNotes = iframeJson.files[0].consoleErrors.filter((n) => n.startsWith(NAV_POLICY_NOTE) && /subframe navigation/.test(n));
          assert.ok(subNotes.length >= 1, `R9-SEC-M3: disallowed iframe subframes must be blocked and noted: ${JSON.stringify(iframeJson.files[0].consoleErrors)}`);

          const { createServer } = await import("node:http");
          const { spawn: spawnAsync } = await import("node:child_process");
          const preSameSrv2 = createServer((_, r) => { r.writeHead(200, { "Content-Type": "text/html" }); r.end("<!doctype html><title>B</title><h1>X_ORIGIN_SECRET</h1>"); });
          await new Promise((res) => preSameSrv2.listen(0, "127.0.0.1", res));
          const preSameSrv1 = createServer((_, r) => { r.writeHead(302, { Location: `http://127.0.0.1:${preSameSrv2.address().port}/` }); r.end(); });
          await new Promise((res) => preSameSrv1.listen(0, "127.0.0.1", res));
          try {
            const preSameOut = join(scratch, "nav-policy", "pre-same-origin.json");
            const preSameRun = await new Promise((res, rej) => {
              const p = spawnAsync(
                process.execPath,
                [rtSelfPath, `http://127.0.0.1:${preSameSrv1.address().port}/`, "--live", "--skip-shell-check", "--same-origin-only", "--out", preSameOut],
                { stdio: ["ignore", "pipe", "pipe"] }
              );
              let out = "", err = "";
              p.stdout?.on("data", (d) => { out += d; });
              p.stderr?.on("data", (d) => { err += d; });
              p.on("error", rej);
              p.on("close", (code) => res({ status: code, stdout: out, stderr: err }));
            });
            assert.ok(existsSync(preSameOut), `R10-SEC-H5: expected output file (status=${preSameRun.status}): ${preSameRun.stderr}`);
            const preSameJson = JSON.parse(readFileSync(preSameOut, "utf8"));
            assert.ok(
              preSameJson.files[0].consoleErrors.some((n) => n.startsWith(NAV_POLICY_NOTE) && /--same-origin-only/.test(n)),
              `R10-SEC-H5: --same-origin-only must block initial pre-arm cross-origin redirect: ${JSON.stringify(preSameJson.files[0].consoleErrors)}`
            );
            assert.doesNotMatch(readFileSync(preSameOut, "utf8"), /X_ORIGIN_SECRET/);
          } finally {
            preSameSrv1.close();
            preSameSrv2.close();
          }

          // R12-SEC-H1/H2: under DSAF_BLOCK_PRIVATE_HOSTS=1, local HTML + --same-origin-only blocks external fetch & 302->127.0.0.1/localhost.
          let imdsHit = 0;
          const mockImdsSrv = createServer((_, r) => { imdsHit++; r.writeHead(200, { "Content-Type": "text/plain" }); r.end("IMDS_SECRET_TOKEN"); });
          await new Promise((res) => mockImdsSrv.listen(0, "127.0.0.1", res));
          const extRedirectSrv = createServer((req, r) => {
            if (req.url === "/hop") {
              r.writeHead(302, { Location: `http://127.0.0.1:${mockImdsSrv.address().port}/meta` });
              return r.end();
            }
            if (req.url === "/ws-host") {
              r.writeHead(200, { "Content-Type": "text/html" });
              return r.end(`<!doctype html><title>WS Host</title><main><h1>Host</h1></main><script>fetch("http://localhost.:${mockImdsSrv.address().port}/").catch(()=>{});try{new WebSocket("ws://127.0.0.1:${mockImdsSrv.address().port}/ws");}catch{}</script>`);
            }
            r.writeHead(200, { "Content-Type": "text/html" });
            r.end(`<!doctype html><title>Ext</title><main><h1>Ext</h1></main><script>fetch("/hop").catch(()=>{});</script>`);
          });
          await new Promise((res) => extRedirectSrv.listen(0, "127.0.0.1", res));
          try {
            const localExfilHtml = join(navDir, "r12-local-exfil.html");
            writeFileSync(
              localExfilHtml,
              `<!doctype html><html lang="en"><head><title>Local</title></head><body><main><h1>Local</h1></main><script>fetch("http://127.0.0.1:${mockImdsSrv.address().port}/leak").catch(()=>{});try{new WebSocket("ws://localhost.:${mockImdsSrv.address().port}/ws");}catch{}try{window.open("http://127.0.0.1:${mockImdsSrv.address().port}/popup-leak");}catch{}</script></body></html>\n`
            );
            const r12LocalRun = await new Promise((res, rej) => {
              const p = spawnAsync(process.execPath, [rtSelfPath, "--inspect", localExfilHtml, "--same-origin-only", "--json"], {
                env: { ...process.env, DSAF_BLOCK_PRIVATE_HOSTS: "1" },
                stdio: ["ignore", "pipe", "pipe"],
              });
              let out = "", err = "";
              p.stdout?.on("data", (d) => { out += d; });
              p.stderr?.on("data", (d) => { err += d; });
              p.on("error", rej);
              p.on("close", (code) => res({ status: code, stdout: out, stderr: err }));
            });
            assert.equal(r12LocalRun.status, 0, `R12-SEC-H1 local inspect failed: ${r12LocalRun.stderr}`);
            assert.equal(imdsHit, 0, "R12-SEC-H1/H2: blocked local HTML external/localhost. requests must never hit mock target");

            const r12ExtHopRun = await new Promise((res, rej) => {
              const p = spawnAsync(process.execPath, [rtSelfPath, "--inspect", `http://127.0.0.1:${extRedirectSrv.address().port}/`, "--same-origin-only", "--json"], {
                env: { ...process.env, DSAF_BLOCK_PRIVATE_HOSTS: "1" },
                stdio: ["ignore", "pipe", "pipe"],
              });
              let out = "", err = "";
              p.stdout?.on("data", (d) => { out += d; });
              p.stderr?.on("data", (d) => { err += d; });
              p.on("error", rej);
              p.on("close", (code) => res({ status: code, stdout: out, stderr: err }));
            });
            assert.equal(r12ExtHopRun.status, 0, `R12-SEC-H1 302 test failed: ${r12ExtHopRun.stderr}`);
            assert.equal(imdsHit, 0, "R12-SEC-H1: 302 redirect to cross-origin/different-port target must not hit mock target");
          } finally {
            extRedirectSrv.close();
            mockImdsSrv.close();
          }
        }
        const gradDivHtml = join(scratch, "r158-grad-div.html");
        writeFileSync(
          gradDivHtml,
          '<!doctype html><html lang="en"><head><title>Gradient Div</title></head><body><main><div style="background-image:linear-gradient(to right,#ffffff,#f8fafc);color:#ffffff;padding:24px;">Invisible gradient div text</div></main></body></html>\n'
        );
        const gradRes = spawnSync(process.execPath, [rtSelfPath, gradDivHtml, "--skip-shell-check", "--json"], { encoding: "utf8" });
        const missingBrowser = /Executable doesn't exist|Playwright not found|browserType\.launch/i.test(gradRes.stderr || "");
        if (!missingBrowser) {
          assert.equal(gradRes.status, 1, `R158 gradient div low contrast must exit 1: ${gradRes.stdout}\n${gradRes.stderr}`);
          const gradJson = JSON.parse(gradRes.stdout);
          assert.equal(gradJson.allPassed, false);
          assert.ok(gradJson.files?.[0]?.pixelBehind?.some((p) => p.pass === false), "R158 gradient div must appear as failed pixelBehind sample");
        }

        const disabledHtml = join(scratch, "r158-disabled.html");
        writeFileSync(
          disabledHtml,
          '<!doctype html><html lang="en"><head><title>Disabled Control</title></head><body><main><h1 style="color:#0f172a;font-size:24px;margin:0 0 12px;">Disabled Control</h1><button disabled style="color:#bbbbbb;background:#ffffff;border:1px solid #d4d4d4;min-height:44px;min-width:44px;"><span>Disabled</span></button></main></body></html>\n'
        );
        const disRes = spawnSync(process.execPath, [rtSelfPath, disabledHtml, "--skip-shell-check", "--json"], { encoding: "utf8" });
        const disMissingBrowser = /Executable doesn't exist|Playwright not found|browserType\.launch/i.test(disRes.stderr || "");
        if (!disMissingBrowser) {
          assert.equal(disRes.status, 0, `R158 disabled control must not fail runtime audit: ${disRes.stdout}\n${disRes.stderr}`);
          const disJson = JSON.parse(disRes.stdout);
          assert.equal(disJson.allPassed, true, "R158 disabled control must not produce runtime failures");
        }

        const containerToggleHtml = join(scratch, "r160-container-toggle.html");
        writeFileSync(
          containerToggleHtml,
          '<!doctype html><html lang="en"><head><title>Container Theme Toggle</title><style>#app{background:#ffffff;color:#111111;min-height:100vh;padding:24px;}#app[data-theme="dark"]{background:#111111;color:#f8fafc;}</style></head><body><div id="app" data-theme="light"><main><h1>Container</h1><button id="theme-toggle-btn" style="border:1px solid transparent;min-height:44px;min-width:44px;background:#1d4ed8;color:#ffffff;" onclick="const a=document.getElementById(\'app\');a.setAttribute(\'data-theme\',a.getAttribute(\'data-theme\')===\'dark\'?\'light\':\'dark\');">Toggle Theme</button></main></div></body></html>\n'
        );
        const ctRes = spawnSync(
          process.execPath,
          [rtSelfPath, containerToggleHtml, "--live", "--skip-shell-check", "--theme-toggle", "#theme-toggle-btn", "--json"],
          { encoding: "utf8" }
        );
        const ctMissingBrowser = /Executable doesn't exist|Playwright not found|browserType\.launch/i.test(ctRes.stderr || "");
        if (!ctMissingBrowser) {
          assert.equal(ctRes.status, 0, `R160 #app theme-toggle must pass: ${ctRes.stdout}\n${ctRes.stderr}`);
          const ctJson = JSON.parse(ctRes.stdout);
          assert.equal(ctJson.files?.[0]?.interactions?.themeToggleTested, true);
          assert.deepEqual(ctJson.files?.[0]?.interactions?.failures, []);
        }
      }
    }

    // Wave 2: CLI flags, Storybook readiness, WCAG 2.2 behavioral probes, WAI-ARIA contracts, modal stack, stabilization, lighthouse, craft/slop & brand drift
    {
      const rtSelfPath = fileURLToPath(RUNTIME_MODULE_URL);
      const parsedW2 = parseArgs([
        "--browser",
        "webkit",
        "--brand",
        "DESIGN.md",
        "--mask",
        ".timestamp, [data-dynamic='a,b']",
        "--lighthouse",
        "https://example.com",
      ]);
      assert.equal(parsedW2.browser, "webkit");
      assert.equal(parsedW2.brand, "DESIGN.md");
      assert.equal(parsedW2.mask, ".timestamp, [data-dynamic='a,b']");
      assert.equal(parsedW2.lighthouse, true);
      assert.deepEqual(splitMaskSelectors(".timestamp, [data-dynamic='a,b']"), [".timestamp", "[data-dynamic='a,b']"]);
      assert.equal(parseArgs(["--browser", "firefox", "https://example.com"]).browser, "firefox");
      assert.throws(() => parseArgs(["--browser", "ie", "https://example.com"]), /Expected 'chromium', 'firefox', or 'webkit'/);
      assert.equal(
        spawnSync(process.execPath, [rtSelfPath, "--cdp", "9222", "--browser", "firefox"], { encoding: "utf8" }).status,
        2,
        "Wave 6: --cdp + --browser firefox must exit 2"
      );
      assert.throws(() => parseArgs(["--mask", " , ", "https://example.com"]), /Invalid --mask/);
      assert.equal(
        spawnSync(process.execPath, [rtSelfPath, "--cdp", "9222", "--browser", "webkit"], { encoding: "utf8" }).status,
        2,
        "Wave 2: --cdp + --browser webkit must exit 2"
      );
      assert.equal(
        spawnSync(process.execPath, [rtSelfPath, "--brand", join(scratch, "missing-design.md"), "https://example.com"], { encoding: "utf8" }).status,
        2,
        "Wave 2: missing --brand DESIGN.md must exit 2"
      );

      // 1. waitForStoryReadiness pure policy + backstop timeout
      assert.equal(evaluateStoryReadiness({ urlMatches: false, storyId: "btn--a" }).ready, false);
      assert.equal(evaluateStoryReadiness({ urlMatches: true, errorVisible: true, storyId: "btn--err" }).outcome, "error-visible");
      assert.equal(evaluateStoryReadiness({ urlMatches: true, mainVisible: true, hasContent: true, storyId: "btn--ok" }).ok, true);
      assert.equal(
        evaluateStoryReadiness({ urlMatches: true, renderPhase: "ended", hasContent: false, storyId: "btn--empty" }).outcome,
        "ended-empty-root"
      );
      assert.equal(
        evaluateStoryReadiness({ urlMatches: true, pageLoaded: true, previewStarted: false, storyId: "btn--nostart" }).outcome,
        "preview-not-started"
      );
      const timedOutPolicy = evaluateStoryReadiness({ urlMatches: true, timedOut: true, timeoutMs: 2500, storyId: "card--hero" });
      assert.equal(timedOutPolicy.ok, false);
      assert.match(timedOutPolicy.reason, /card--hero/);

      await assert.rejects(
        waitForStoryReadiness(
          {
            url: () => "https://sb.example.com/iframe.html?id=button--broken",
            evaluate: async () => ({
              urlMatches: true,
              errorVisible: false,
              errorText: "",
              mainVisible: false,
              hasContent: false,
              renderPhase: "preparing",
              pageLoaded: false,
              previewStarted: true,
            }),
          },
          { storyId: "button--broken", timeoutMs: 35, pollIntervalMs: 10 }
        ),
        /button--broken/
      );
      const readyRes = await waitForStoryReadiness(
        {
          url: () => "https://sb.example.com/iframe.html?id=button--ok",
          evaluate: async () => ({
            urlMatches: true,
            errorVisible: false,
            errorText: "",
            mainVisible: true,
            hasContent: true,
            renderPhase: "ended",
            pageLoaded: true,
            previewStarted: true,
          }),
        },
        { storyId: "button--ok", timeoutMs: 300 }
      );
      assert.equal(readyRes.ok, true);
      assert.equal(readyRes.storyId, "button--ok");

      // 2. WCAG 2.4.11 Focus Not Obscured
      const obsFull = evaluateFocusNotObscured(
        { left: 20, top: 10, right: 120, bottom: 50, label: "btn-save" },
        [{ left: 0, top: 0, right: 1440, bottom: 64, label: "header#nav" }]
      );
      assert.equal(obsFull.passed, false);
      assert.equal(obsFull.completelyObscured, true);
      assert.equal(obsFull.obscuredPct, 100);
      assert.equal(obsFull.findings[0]?.ruleId, "dsaf/runtime-focus-obscured");
      assert.equal(obsFull.findings[0]?.tier, "floor");

      const obsOverlapPartial = evaluateFocusNotObscured(
        { left: 0, top: 0, right: 100, bottom: 100 },
        [
          { left: 0, top: 0, right: 60, bottom: 100, label: "h1" },
          { left: 0, top: 0, right: 60, bottom: 100, label: "h2" },
        ]
      );
      assert.equal(obsOverlapPartial.passed, true);
      assert.equal(obsOverlapPartial.obscuredPct, 60);
      assert.equal(obsOverlapPartial.partiallyObscured, true);

      // 3. WCAG 2.5.3 Label in Name
      assert.equal(evaluateLabelInName("Save", "Save changes").passed, true);
      assert.equal(evaluateLabelInName("Submit, Now!", "submit now form").passed, true);
      assert.equal(evaluateLabelInName("×", "Close dialog").applicable, false);
      assert.equal(evaluateLabelInName("×", "Close dialog").passed, true);
      const linOrderFail = evaluateLabelInName("Save Changes", "Changes Save");
      assert.equal(linOrderFail.passed, false);
      assert.equal(linOrderFail.finding?.ruleId, "dsaf/runtime-label-in-name");
      assert.equal(linOrderFail.finding?.tier, "floor");
      assert.equal(evaluateLabelInName("Cancel", "Close modal").passed, false);
      // B4 (ACT 2ee8b8 passed 5 and 14, failed 15): a lone letter is a symbol, parentheses are supplementary, a lone digit is a label.
      assert.equal(evaluateLabelInName("X", "anything").applicable, false);
      assert.equal(evaluateLabelInName("Search by date (YYYY-MM-DD)", "Search by date").passed, true);
      assert.equal(evaluateLabelInName("(beta)", "Preview").passed, false, "a label that is only a parenthetical is still compared");
      assert.equal(evaluateLabelInName("1", "1a").passed, false);

      // 4. WCAG 2.5.2 Pointer Cancellation
      const pcFail = evaluatePointerCancellation([
        { type: "pointerdown", label: "Delete", triggeredAction: true },
        { type: "pointerdown", label: "Drag", movedOutside: true, aborted: false },
        { type: "pointerdown", label: "PianoKey", triggeredAction: true, essential: true },
        { type: "pointerdown", label: "SafeBtn", triggeredOnDown: false, movedOutside: true, aborted: true },
      ]);
      assert.equal(pcFail.passed, false);
      assert.equal(pcFail.violations.length, 2);
      assert.equal(pcFail.findings[0]?.ruleId, "dsaf/runtime-pointer-cancellation");
      assert.equal(pcFail.findings[0]?.tier, "floor");
      assert.equal(evaluatePointerCancellation([{ type: "pointerdown", label: "Safe", triggeredAction: false }]).passed, true);

      // 5. WAI-ARIA Behavioral Contracts (all 6 patterns)
      const ariaFail = evaluateWaiAriaContracts({
        dialogs: [{ label: "Settings", hasAccessibleName: false, isModal: true, ariaModal: true }],
        tabs: [{ label: "MainTabs", tabCount: 2, missingAriaSelected: false, activeCount: 0, arrowNavigationWorked: false }],
        menu: [{ label: "Actions", isTrigger: true, missingAriaExpanded: true }],
        combobox: [{ label: "Search", hasAccessibleName: false, missingAriaExpanded: true }],
        switch: [{ label: "Alerts", hasAccessibleName: true, ariaChecked: "mixed", toggledOnClick: false }],
        accordion: [{ label: "FAQ", ariaExpanded: "false", brokenAriaControls: true, toggledOnClick: false }],
      });
      assert.equal(ariaFail.passed, false);
      assert.equal(ariaFail.testedPatterns.length, 6);
      assert.ok(ariaFail.findings.every((f) => f.ruleId === "dsaf/runtime-wai-aria-fail" && f.tier === "floor"));
      const ariaPass = evaluateWaiAriaContracts({
        dialogs: [{ label: "Settings", hasAccessibleName: true, ariaModal: true }],
        tabs: [{ label: "MainTabs", tabCount: 2, missingAriaSelected: false, activeCount: 1, arrowNavigationWorked: true }],
        menu: [{ label: "Actions", isTrigger: true, missingAriaExpanded: false, escapeDismissed: true }],
        combobox: [{ label: "Search", hasAccessibleName: true, missingAriaExpanded: false, isExpanded: false }],
        switch: [{ label: "Alerts", hasAccessibleName: true, ariaChecked: "true", toggledOnClick: true }],
        accordion: [{ label: "FAQ", ariaExpanded: "false", brokenAriaControls: false, toggledOnClick: true }],
      });
      assert.equal(ariaPass.passed, true);

      // 6. Modal Stack & Non-Chromium CDP fallback & Stabilization mock & Optional Lighthouse
      const modalFail = evaluateModalStackSnapshot({
        dialogs: [{ label: "InnerModal", isTopLayer: false, ariaModal: false }],
        escapeSteps: [{ expectedTopLabel: "InnerModal", closedLabels: ["Outer", "InnerModal"], dismissedWrongOrder: true, hasTrigger: true, focusRestoredToTrigger: false }],
      });
      assert.equal(modalFail.passed, false);
      assert.ok(modalFail.findings.every((f) => f.ruleId === "dsaf/runtime-modal-stack" && f.tier === "floor"));

      const nonCdpHover = await auditDisabledHoverViaCdp({ context: () => ({}) });
      assert.equal(nonCdpHover.available, false);
      assert.equal(nonCdpHover.passed, true);

      let stabEvents = [];
      await captureStabilizedScreenshot(
        {
          evaluate: async (fn, arg) => {
            stabEvents.push(Array.isArray(arg) ? ["apply", arg] : ["restore"]);
            return { stabilized: true, maskedCount: Array.isArray(arg) ? arg.length : 0 };
          },
          screenshot: async (opts) => {
            stabEvents.push(["shot", Boolean(opts.fullPage)]);
            return Buffer.from("ok");
          },
        },
        { mask: ".clock, [data-ts]" }
      );
      assert.deepEqual(stabEvents, [
        ["apply", [".clock", "[data-ts]"]],
        ["shot", false],
        ["restore"],
      ]);

      const lhRes = await runOptionalLighthouse("https://example.com", { searchPaths: [scratch] });
      assert.equal(lhRes.requested, true);
      assert.equal(typeof lhRes.note, "string");
      assert.ok(lhRes.note.length > 0);

      // 7. Craft/Slop & Brand Drift Integration
      assert.equal(evaluateGrayOnColor([{ fg: [107, 114, 128], bg: [219, 234, 254], label: "p" }]).passed, false);
      assert.equal(evaluateConcentricRadius([{ parentRadiusPx: 12, childRadiusPx: 16, paddingPx: 8 }]).passed, false);
      assert.equal(evaluateSiblingControlRhythm([[{ label: "a", height: 40, top: 0 }, { label: "b", height: 48, top: 0 }]]).passed, false);
      assert.equal(evaluateTypographyCraft({ images: [{ src: "x.png", naturalWidth: 0, visible: true }] }).floorPassed, false);
      assert.ok(scoreAiSlop({ gradientText: 1, darkGlow: 1 }).slopScore > 0);
      assert.equal(
        evaluateMultiPageConsistency([
          { route: "/a", colors: ["#1d4ed8", "#ffffff"], fontFamilies: ["Inter"] },
          { route: "/b", colors: ["#dc2626", "#000000"], fontFamilies: ["Georgia"] },
        ]).passed,
        false
      );
      const brandMd = [
        "---",
        "version: 1",
        "name: TestBrand",
        "colors:",
        "  canvas: '#ffffff'",
        "  ink: '#0f172a'",
        "  primary: '#1d4ed8'",
        "typography:",
        "  sans: 'Inter, system-ui, sans-serif'",
        "rounded:",
        "  md: 8px",
        "---",
        "# TestBrand",
      ].join("\n");
      assert.equal(
        evaluateBrandAgainstDesignMd(
          { mode: "light", canvasColor: "#ffffff", inkColor: "#0f172a", primaryColor: "#1d4ed8", colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["Inter, system-ui, sans-serif"], borderRadii: ["8px"] },
          brandMd
        ).passed,
        true
      );
      const brandDriftFail = evaluateBrandAgainstDesignMd(
        { mode: "light", canvasColor: "#ffffff", inkColor: "#0f172a", primaryColor: "#dc2626", colors: ["#dc2626"], fontFamilies: ["Comic Sans MS"], borderRadii: ["24px"] },
        brandMd
      );
      assert.equal(brandDriftFail.passed, false);
      assert.equal(brandDriftFail.findings[0]?.ruleId, "dsaf/brand-drift-fail");

      // 8. Live Browser Probe Integration (when Playwright + Chrome available)
      if (probeRuntimeDeps([scratch]).playwrightAvailable) {
        const w2BrandPath = join(scratch, "w2-design.md");
        writeFileSync(w2BrandPath, brandMd);
        const w2PassHtml = join(scratch, "w2-pass.html");
        writeFileSync(
          w2PassHtml,
          '<!doctype html><html lang="en"><head><title>Wave2 Pass</title><style>body{margin:0;padding:24px;background:#ffffff;color:#0f172a;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}h1{font-size:32px;margin:0 0 12px;}.btn{min-height:44px;min-width:44px;padding:10px 16px;background:#1d4ed8;color:#ffffff;border:1px solid #1d4ed8;border-radius:8px;font-family:system-ui,sans-serif;}.btn:disabled{background:#e2e8f0;color:#475569;border-color:#cbd5e1;cursor:default;}</style></head><body><main><h1>Wave 2 Clean</h1><p>Accessible typography and semantic brand tokens verified in runtime.</p><button type="button" class="btn" data-primary-cta="true">Publish</button><button type="button" class="btn" disabled>Locked</button></main></body></html>\n'
        );
        const w2PassRes = spawnSync(
          process.execPath,
          [rtSelfPath, w2PassHtml, "--skip-shell-check", "--brand", w2BrandPath, "--lighthouse", "--json"],
          { encoding: "utf8" }
        );
        const w2Missing = /Executable doesn't exist|Playwright not found|browserType\.launch/i.test(w2PassRes.stderr || "");
        if (!w2Missing) {
          assert.equal(w2PassRes.status, 0, `Wave 2 clean page with --brand must pass: ${w2PassRes.stdout}\n${w2PassRes.stderr}`);
          const w2PassJson = JSON.parse(w2PassRes.stdout);
          assert.equal(w2PassJson.schema, "dsaf-runtime/2");
          assert.equal(w2PassJson.brandDrift?.passed, true);
          assert.equal(w2PassJson.disabledAudit?.passed, true);
          assert.equal(w2PassJson.forcedColors?.passed, true);
          assert.equal(w2PassJson.wcag22Probes?.passed, true);
          assert.equal(w2PassJson.modalEscapeStack?.passed, true);
          assert.equal(typeof w2PassJson.files?.[0]?.webVitals?.renderBlockingCount, "number");
          assert.ok(w2PassJson.lighthouse && w2PassJson.lighthouse.requested === true);
          assert.ok(Array.isArray(w2PassJson.files?.[0]?.probeCoverage) && w2PassJson.files[0].probeCoverage.length > 5);

          // B6: one role="menu" is recognised; it must be either behaviourally tested or carry a skip reason, and be listed for review.
          const b6MenuHtml = join(scratch, "b6-menu.html");
          writeFileSync(
            b6MenuHtml,
            '<!doctype html><html lang="en"><head><title>B6 menu</title><style>body{margin:0;padding:24px;background:#fff;color:#0f172a;font:16px/1.5 system-ui,sans-serif}[role=menuitem]{min-height:44px;min-width:44px;padding:10px 16px;background:#fff;color:#0f172a;border:1px solid #475569;font:inherit}</style></head><body><main><h1>Menu</h1><div role="menu" aria-label="Options"><button type="button" role="menuitem">One</button> <button type="button" role="menuitem" tabindex="-1">Two</button></div></main></body></html>\n'
          );
          const b6Res = spawnSync(process.execPath, [rtSelfPath, b6MenuHtml, "--skip-shell-check", "--json"], { encoding: "utf8" });
          const b6File = JSON.parse(b6Res.stdout).files[0];
          const b6Menu = b6File.wcag22Probes.waiAriaBehaviors.coverage.menu;
          assert.equal(b6Menu.recognised, 1);
          assert.equal(b6File.wcag22Probes.waiAriaBehaviors.apgCounts.menu, 1);
          assert.ok(b6Menu.tested === 1 || b6Menu.skipped.length > 0, "recognised menu must be tested or say why not");
          if (b6Menu.tested === 0) {
            assert.ok(b6File.needsReview.some((n) => n.ruleId === "dsaf/runtime-wai-aria-fail" && /waiAriaBehaviors:menu/.test(n.message)), "untested menu must be in needsReview");
          }

          const w2BadHtml = join(scratch, "w2-bad.html");
          writeFileSync(
            w2BadHtml,
            '<!doctype html><html lang="en"><head><title>Wave2 Bad</title><style>body{margin:0;padding:24px;background:#ffffff;color:#0f172a;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}.bad-dis{min-height:44px;min-width:44px;background:#e2e8f0;color:#334155;border:1px solid #94a3b8;cursor:pointer;}.bad-dis:hover{background:#dc2626;color:#ffffff;}.drift-btn{min-height:44px;min-width:44px;background:#dc2626;color:#ffffff;border:1px solid #991b1b;border-radius:20px;}</style></head><body><main><h1>Wave 2 Defects</h1><button type="button" class="bad-dis" disabled>BadDisabled</button><button type="button" class="drift-btn" data-primary-cta="true" aria-label="Close">Cancel</button></main></body></html>\n'
          );
          const w2BadRes = spawnSync(
            process.execPath,
            [rtSelfPath, w2BadHtml, "--skip-shell-check", "--brand", w2BrandPath, "--json"],
            { encoding: "utf8" }
          );
          assert.equal(w2BadRes.status, 1, `Wave 2 defects + --brand drift must exit 1: ${w2BadRes.stdout}`);
          const w2BadJson = JSON.parse(w2BadRes.stdout);
          assert.equal(w2BadJson.allPassed, false);
          assert.equal(w2BadJson.brandDrift?.passed, false);
          assert.equal(w2BadJson.disabledAudit?.passed, false);
          assert.equal(w2BadJson.disabledAudit?.floorPassed, false);
          assert.equal(w2BadJson.wcag22Probes?.passed, false);
          assert.equal(w2BadJson.files?.[0]?.disabledAudit?.hoverViaCdp?.passed, false);
          assert.equal(w2BadJson.files?.[0]?.disabledAudit?.cursorHitTest?.passed, false);
          assert.equal(w2BadJson.files?.[0]?.wcag22Probes?.labelInName?.passed, false);
          const ruleIds = new Set((w2BadJson.findings || []).map((f) => f.ruleId));
          assert.ok(ruleIds.has("dsaf/runtime-disabled-hover"), "Must emit dsaf/runtime-disabled-hover");
          assert.ok(ruleIds.has("dsaf/runtime-disabled-cursor"), "Must emit dsaf/runtime-disabled-cursor");
          assert.ok(ruleIds.has("dsaf/runtime-label-in-name"), "Must emit dsaf/runtime-label-in-name");
          assert.ok(ruleIds.has("dsaf/brand-drift-fail"), "Must emit dsaf/brand-drift-fail");

          // Brand scopes and body ink: a dark-scoped card is checked against dark.*, and the body ink is the color carrying
          // the most paragraph text, not the first (muted) paragraph.
          const scopeBrandPath = join(scratch, "scope-design.md");
          writeFileSync(
            scopeBrandPath,
            ["---", "version: 1", "name: ScopeBrand", "colors:", "  canvas: '#ffffff'", "  ink: '#0f172a'", "  muted: '#475569'", "  primary: '#1d4ed8'", "  dark:", "    canvas: '#0b1120'", "    ink: '#e2e8f0'", "    primary: '#60a5fa'", "---", "# ScopeBrand"].join("\n")
          );
          const scopePage = (bodyInk, darkBg, sub = "Short muted subtitle.") =>
            `<!doctype html><html lang="en"><head><title>Scopes</title><style>body{margin:0;padding:24px;background:#ffffff;color:#0f172a;font:16px/1.5 system-ui,sans-serif}h1,h2{color:#0f172a}.sub{color:#475569}.body{color:${bodyInk}}.btn{min-height:44px;padding:10px 16px;border:0;border-radius:8px;font:inherit}.cta{background:#1d4ed8;color:#ffffff}.ink{background:${darkBg};color:#e2e8f0;padding:16px}.ink h2,.ink p{color:#e2e8f0}.ink .btn{background:#60a5fa;color:#0b1120}.cs{color-scheme:dark}</style></head><body><main><h1>Scopes</h1><p class="sub">${sub}</p><p class="body">Body copy carries most of the paragraph text on this page, so its color is the one the brand check reads as ink.</p><p class="body">A second body paragraph adds weight to the same color and keeps the subtitle in the minority.</p><button type="button" class="btn cta" data-primary-cta="true">Save</button><section class="ink" data-theme="dark"><h2>Dark card</h2><p>Dark scope text, long enough to outweigh the subtitle if it were counted as body copy, which it must not be.</p><button type="button" class="btn">Open</button></section><section class="ink cs"><h2>Scheme card</h2><p>A scope marked only by color-scheme.</p></section><section class="ink"><h2>Ink panel</h2><p>An unnamed dark surface with light text is a dark scope too.</p></section></main></body></html>\n`;
          const scopeCleanHtml = join(scratch, "brand-scope-clean.html");
          writeFileSync(scopeCleanHtml, scopePage("#0f172a", "#0b1120"));
          const scopeClean = JSON.parse(spawnSync(process.execPath, [rtSelfPath, scopeCleanHtml, "--skip-shell-check", "--brand", scopeBrandPath, "--json"], { encoding: "utf8" }).stdout);
          assert.equal(scopeClean.brandDrift?.passed, true, `dark-scoped card and dominant body ink must match the brand: ${JSON.stringify(scopeClean.brandDrift?.drifts)}`);
          // Muted captions outweigh the body copy here, but the default text color still carries a real share: it stays the ink.
          const scopeCaptionHtml = join(scratch, "brand-scope-captions.html");
          writeFileSync(scopeCaptionHtml, scopePage("#0f172a", "#0b1120", "Muted caption text. ".repeat(18)));
          const scopeCaption = JSON.parse(spawnSync(process.execPath, [rtSelfPath, scopeCaptionHtml, "--skip-shell-check", "--brand", scopeBrandPath, "--json"], { encoding: "utf8" }).stdout);
          assert.equal(scopeCaption.brandDrift?.passed, true, `default ink with a real share of the text must stay the ink: ${JSON.stringify(scopeCaption.brandDrift?.drifts)}`);
          const scopeBadHtml = join(scratch, "brand-scope-bad.html");
          writeFileSync(scopeBadHtml, scopePage("#475569", "#1d4ed8"));
          const scopeBad = JSON.parse(spawnSync(process.execPath, [rtSelfPath, scopeBadHtml, "--skip-shell-check", "--brand", scopeBrandPath, "--json"], { encoding: "utf8" }).stdout);
          assert.equal(scopeBad.brandDrift?.passed, false, "muted body copy and a light color inside a dark scope must drift");
          const scopeBadDrifts = scopeBad.brandDrift.drifts;
          assert.ok(scopeBadDrifts.some((d) => d.actual === "#1d4ed8" && /dark theme scope/.test(d.detail)), `light primary in a dark scope must drift: ${JSON.stringify(scopeBadDrifts)}`);
          assert.ok(scopeBadDrifts.some((d) => d.actual === "#475569" && /inkColor/.test(d.detail)), `muted dominant body copy must drift as ink: ${JSON.stringify(scopeBadDrifts)}`);
          // An unnamed inverse band on a light page (light ink as surface, light canvas as text) is inferred as a dark scope
          // from its surface alone, so it may use either palette and stays on brand; the same colors under an explicit
          // data-theme="dark" scope are still held to the dark palette.
          const inversePage = (attr) =>
            `<!doctype html><html lang="en"><head><title>Inverse band</title><style>body{margin:0;padding:24px;background:#ffffff;color:#0f172a;font:16px/1.5 system-ui,sans-serif}h1{color:#0f172a}.btn{min-height:44px;padding:10px 16px;border:0;border-radius:8px;font:inherit;background:#1d4ed8;color:#ffffff}footer{background:#0f172a;color:#ffffff;padding:24px}footer p{color:#ffffff}</style></head><body><main><h1>Light page</h1><p>Body copy in the light ink, long enough to be the running text of the page and carry the ink role easily.</p><button type="button" class="btn" data-primary-cta="true">Save</button><section><footer${attr}><p>An inverse band using the light palette: ink as surface, canvas as text.</p></footer></section></main></body></html>\n`;
          const inverseHtml = join(scratch, "brand-scope-inverse.html");
          writeFileSync(inverseHtml, inversePage(""));
          const inverse = JSON.parse(spawnSync(process.execPath, [rtSelfPath, inverseHtml, "--skip-shell-check", "--brand", scopeBrandPath, "--json"], { encoding: "utf8" }).stdout);
          assert.equal(inverse.brandDrift?.passed, true, `an inferred inverse band in light-palette colors must pass: ${JSON.stringify(inverse.brandDrift?.drifts)}`);
          const inverseExplicitHtml = join(scratch, "brand-scope-inverse-explicit.html");
          writeFileSync(inverseExplicitHtml, inversePage(' data-theme="dark"'));
          const inverseExplicit = JSON.parse(spawnSync(process.execPath, [rtSelfPath, inverseExplicitHtml, "--skip-shell-check", "--brand", scopeBrandPath, "--json"], { encoding: "utf8" }).stdout);
          assert.ok(inverseExplicit.brandDrift?.drifts?.some((d) => d.actual === "#ffffff" && /dark theme scope/.test(d.detail)), `light canvas text under an explicit dark scope must drift: ${JSON.stringify(inverseExplicit.brandDrift?.drifts)}`);
          // A dark surface nested inside a named dark scope takes the named scope's mode and stays strict: light-palette
          // colors on that inner card must still drift.
          const nestedCardHtml = join(scratch, "brand-scope-nested-card.html");
          writeFileSync(
            nestedCardHtml,
            inversePage("").replace(
              /<section><footer><p>[^<]*<\/p><\/footer><\/section>/,
              '<section data-theme="dark" style="background:#0b1120;color:#e2e8f0;padding:24px"><footer><p>A card inside a named dark scope, drawn in the light palette.</p><button type="button" class="btn">Go</button></footer></section>'
            )
          );
          assert.ok(readFileSync(nestedCardHtml, "utf8").includes('data-theme="dark"'), "nested-card fixture must carry the named scope");
          const nestedCard = JSON.parse(spawnSync(process.execPath, [rtSelfPath, nestedCardHtml, "--skip-shell-check", "--brand", scopeBrandPath, "--json"], { encoding: "utf8" }).stdout);
          const nestedDrifts = nestedCard.brandDrift?.drifts || [];
          assert.ok(nestedDrifts.some((d) => d.actual === "#1d4ed8" && /dark theme scope/.test(d.detail)), `a light primary on a card inside a named dark scope must drift: ${JSON.stringify(nestedDrifts)}`);
          assert.ok(nestedDrifts.some((d) => d.actual === "#ffffff" && /dark theme scope/.test(d.detail)), `light canvas text on a card inside a named dark scope must drift: ${JSON.stringify(nestedDrifts)}`);
          // A named scope of the opposite mode does not make an inferred surface strict: an on-brand dark band inside a
          // redundant light wrapper on a light page is still an inverse band and passes.
          const lightWrapHtml = join(scratch, "brand-scope-light-wrap-band.html");
          writeFileSync(
            lightWrapHtml,
            inversePage("").replace(
              /<section><footer><p>[^<]*<\/p><\/footer><\/section>/,
              '<section class="light"><footer style="background:#0b1120;color:#e2e8f0"><p style="color:#e2e8f0">A dark-palette band inside a redundant light wrapper.</p></footer></section>'
            )
          );
          assert.ok(readFileSync(lightWrapHtml, "utf8").includes('class="light"'), "light-wrap fixture must carry the named light scope");
          const lightWrap = JSON.parse(spawnSync(process.execPath, [rtSelfPath, lightWrapHtml, "--skip-shell-check", "--brand", scopeBrandPath, "--json"], { encoding: "utf8" }).stdout);
          assert.equal(lightWrap.brandDrift?.passed, true, `a dark band inside a redundant light wrapper must pass: ${JSON.stringify(lightWrap.brandDrift?.drifts)}`);
          // The mirror: a light card inside a dark-named wrapper on a dark page. The CLI pins the page theme to light before
          // the brand snapshot, so this drives the snapshot directly on a dark page.
          const { mod: scopePw } = loadPeer(["playwright", "@playwright/test"], [scratch], (m) => m?.chromium);
          if (scopePw?.chromium && typeof collectCraftAndBrandSnapshot === "function") {
            const scopeBrowser = await launchChromium(scopePw.chromium, null, process.env.DSAF_NO_SANDBOX === "1");
            try {
              const scopeTab = await scopeBrowser.newPage({ viewport: { width: 1440, height: 900 } });
              const darkPage = (wrapAttr) =>
                `<!doctype html><html lang="en" data-theme="dark"><head><title>Dark page</title><style>body{margin:0;padding:24px;background:#0b1120;color:#e2e8f0;font:16px/1.5 system-ui,sans-serif}h1{color:#e2e8f0}.btn{min-height:44px;padding:10px 16px;border:0;border-radius:8px;font:inherit;background:#60a5fa;color:#0b1120}article{background:#ffffff;color:#0f172a;padding:24px}article p{color:#1d4ed8}</style></head><body><div${wrapAttr}><main><h1>Dark page</h1><p>Body copy in the dark ink, long enough to be the running text of the page and carry the ink role easily.</p><button type="button" class="btn" data-primary-cta="true">Save</button><section><article><p>A light card on a dark page, drawn in the light palette.</p></article></section></main></div></body></html>`;
              const darkDrifts = async (wrapAttr) => {
                await scopeTab.setContent(darkPage(wrapAttr), { waitUntil: "load" });
                const snap = await collectCraftAndBrandSnapshot(scopeTab, { file: "brand-scope-dark-wrap.html", url: scopeTab.url(), coveredText: [], clippedContainers: [], pageErrors: [] });
                assert.equal(snap.brandSnapshot?.mode, "dark", "mirror fixture must be read as a dark page");
                return evaluateBrandAgainstDesignMd(snap.brandSnapshot, scopeBrandPath).drifts || [];
              };
              const bareDrifts = await darkDrifts("");
              assert.deepEqual(bareDrifts, [], `an inferred light card on a dark page must pass: ${JSON.stringify(bareDrifts)}`);
              const wrappedDrifts = await darkDrifts(' data-theme="dark"');
              assert.deepEqual(wrappedDrifts, [], `a light card inside a dark-named wrapper on a dark page must pass: ${JSON.stringify(wrappedDrifts)}`);

              // R14-checker-48: what the page was measured to be decides, not a guess from the size of a box.
              const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
              await scopeTab.route("http://craft.test/**", (route) => {
                const { pathname } = new URL(route.request().url());
                if (pathname === "/slow.png") return; // never answered
                return route.fulfill(pathname === "/a.png" ? { contentType: "image/png", body: png } : pathname === "/" ? { contentType: "text/html", body: "<title>x</title>" } : { status: 404, body: "" });
              });
              await scopeTab.goto("http://craft.test/");
              const sentence = "Our support team answers every message within one working day, on weekends too.";
              const long = `${sentence} `.repeat(4);
              const words = `<p>Some words here.</p><p>More words.</p>`;
              const size = 'width="200" height="150" alt="x"';
              const css = "*{box-sizing:border-box}body{font:16px/1.5 Arial;margin:24px;color:#111;background:#fff}p{margin:0;max-width:60ch}article{border:1px solid #ccd;max-width:400px}";
              for (const [html, expected] of [
                [`<div style="height:9000px"></div><img src="/a.png" loading="lazy" ${size}>`, ""],
                [`<img src="/slow.png" ${size}>`, ""],
                [`<img data-src="/a.png" ${size}>`, ""],
                [`<img src="/a.png" decoding="async" ${size}>`, ""],
                [`<picture><source srcset="/a.png"><img src="/none.png" ${size}></picture>`, ""],
                [`<img src="/none.png" loading="lazy" ${size}>`, "runtime-broken-image"],
                [`<img src="/none.png" decoding="async" ${size}>`, "runtime-broken-image"],
                [`<img srcset="/none.png 1x, /none2.png 2x" ${size}>`, "runtime-broken-image"],
                [`<picture><source srcset="/none.png"><img src="/a.png" ${size}></picture>`, "runtime-broken-image"],
                [`<p style="line-height:1.2;max-width:none">${sentence}</p>`, ""],
                ['<ul><li style="padding:12px 16px;line-height:1.25">Shipping within two days</li></ul>', ""],
                ['<ul><li style="line-height:1.25"><strong>Shipping title</strong><div>Within two days</div></li></ul>', ""],
                [`<p style="line-height:1.2">${long}</p>`, "craft-tight-leading"],
                ["<p>12 Main Street<br>Springfield<br>Some Country</p>", ""],
                [`<p style="max-width:none">${long}</p>`, "craft-line-length"],
                [`<section style="background:#eef2ff;padding:64px 0"><div style="padding:0 24px"><p>${sentence}</p></div></section>`, ""],
                [`<article><img src="/a.png" style="display:block;width:100%;height:200px" alt="x"><div style="padding:16px">${words}</div></article>`, ""],
                [`<article><div style="padding:8px">${words}</div></article>`, ""],
                [`<article style="position:relative;padding:16px"><span style="position:absolute;top:0;right:0">New</span>${words}</article>`, ""],
                [`<blockquote style="border-left:4px solid #88a;margin:0;padding-left:16px"><p>${long}</p></blockquote>`, ""],
                [`<article style="padding:7px">${words}</article>`, "craft-cramped-padding"],
                [`<article><img src="/a.png" style="display:block;width:100%;height:200px" alt="x"><div style="padding:2px">${words}</div></article>`, "craft-cramped-padding"],
                [`<article><div style="padding:16px 0">${words}</div></article>`, "craft-cramped-padding"],
                [`<article><div style="padding:0 16px">${words}</div></article>`, "craft-cramped-padding"],
                // R14-checker-49: the text of a control counts when the control is the content of the card, or where it is at an edge.
                [`<article><a href="#" style="display:block">${words}</a></article>`, "craft-cramped-padding"],
                [`<article style="padding:2px"><a href="#" style="display:flex;flex-direction:column"><span>Some words here.</span><span>More words.</span></a></article>`, "craft-cramped-padding"],
                [`<article><button style="display:block;width:100%;padding:4px;border:0">${words}</button></article>`, "craft-cramped-padding"],
                [`<article><a href="#" style="display:block;padding:4px">${words}</a><button style="padding:8px 16px">Buy</button></article>`, "craft-cramped-padding"],
                [`<article><a href="#" style="display:block;padding:16px 0">${words}</a></article>`, "craft-cramped-padding"],
                [`<article>${`<a href="#" style="display:block">Billing</a>`.repeat(3)}</article>`, "craft-cramped-padding"],
                [`<article><a href="#" style="display:block;padding:16px">${words}</a></article>`, ""],
                [`<article>${`<a href="#" style="display:block;padding:4px 12px">Billing</a>`.repeat(3)}</article>`, ""],
                [`<article>${`<a href="#" style="display:block;padding:0 12px;line-height:44px">Billing</a>`.repeat(3)}</article>`, ""],
                [`<article><a href="#" style="display:block;padding:6px 12px">${words}</a>${`<a href="#" style="display:block;padding:6px 12px">Billing</a>`.repeat(3)}</article>`, ""],
                [`<article style="display:flex;padding:2px">${`<button style="padding:4px 12px;border:0;height:44px">Day</button>`.repeat(3)}</article>`, ""],
                [`<article style="display:flex"><button style="padding:4px 6px;border:0;height:44px">Save</button></article>`, ""],
                [`<article><div style="padding:16px">${words}</div><button style="width:100%;padding:6px;border:0">Buy it now and <b>pay for it later</b> in three <b>equal parts</b> of the price</button></article>`, ""],
                // R14-checker-55: the space that a line height makes above and below a text is not text.
                [`<article><h2 style="padding:0 16px;margin:0;font-size:16px;line-height:48px">Open orders</h2><div style="padding:16px">${words}</div></article>`, ""],
                [`<article>${`<div style="padding:0 12px;line-height:40px">Billing</div>`.repeat(3)}</article>`, ""],
                [`<article><span style="display:inline-block;padding:0 16px;line-height:48px">Open orders</span></article>`, ""],
                [`<article style="writing-mode:vertical-rl;height:200px;width:200px"><p style="padding:16px 0;line-height:56px">Open orders</p></article>`, ""],
                [`<article><h2 style="padding:0 16px;margin:0;font-size:24px;line-height:1.5">Open orders</h2><div style="padding:16px">${words}</div></article>`, "craft-cramped-padding"],
                [`<article><h2 style="margin:0;font-size:16px;line-height:48px">Open orders</h2><div style="padding:16px">${words}</div></article>`, "craft-cramped-padding"],
                [`<article style="writing-mode:vertical-rl;height:200px;width:200px;padding:0 16px"><p>Open orders</p></article>`, "craft-cramped-padding"],
                [`<article><p style="overflow:hidden;white-space:nowrap;text-overflow:ellipsis;margin:16px 0">${long}</p></article>`, "craft-cramped-padding"],
              ]) {
                await scopeTab.setContent(`<!doctype html><html lang="en"><head><title>Page</title><style>${css}</style></head><body>${html}</body></html>`, { waitUntil: "domcontentloaded" });
                if (html.includes("/none.png")) await scopeTab.waitForFunction(() => document.querySelector("img").complete);
                const { craftQuality } = await collectCraftAndBrandSnapshot(scopeTab, { file: "page.html" });
                assert.equal([...new Set(craftQuality.typographyCraft.findings.map((f) => f.ruleId.slice(5)))].join(), expected, `R14-checker-48 ${html.slice(0, 200)}`);
              }
            } finally {
              await scopeBrowser.close().catch(() => {});
            }
          }
        }
      }
    }

    // Wave 5: Pure OKLab & Machado 2009 CVD distinctness math
    {
      const labWhite = srgbToOklab([255, 255, 255]);
      const labBlack = srgbToOklab([0, 0, 0]);
      assert.ok(Math.abs(labWhite.L - 1) < 0.01 && Math.abs(labBlack.L) < 0.01);
      assert.equal(oklabDeltaE([255, 255, 255], [255, 255, 255]), 0);
      assert.ok(oklabDeltaE([255, 255, 255], [0, 0, 0]) > 95);

      // Confusable red (#b91c1c) vs olive-green (#848223) fails protan/deutan; teal (#0d9488) vs sky blue (#0284c7) fails tritanopia
      const cvdBad = evaluateCvdPaletteDistinctness([
        { key: "error", rgb: [185, 28, 28], hex: "#b91c1c", mode: "light" },
        { key: "success", rgb: [132, 130, 35], hex: "#848223", mode: "light" },
      ]);
      assert.equal(cvdBad.pairsChecked, 1);
      assert.equal(cvdBad.failures.length, 1, "Olive-green vs dark-red pair must fail Machado protan/deutan distinctness");
      assert.ok(cvdBad.failures[0].minCvdDeltaE < 8);

      const tritanBad = evaluateCvdPaletteDistinctness([
        { key: "success", rgb: [13, 148, 136], hex: "#0d9488", mode: "light" },
        { key: "info", rgb: [2, 132, 199], hex: "#0284c7", mode: "light" },
      ]);
      assert.equal(tritanBad.pairsChecked, 1);
      assert.equal(tritanBad.failures.length, 1, "Teal vs sky-blue pair must fail Machado tritanopia distinctness");
      assert.equal(tritanBad.failures[0].worstCvdAxis, "tritanopia");
      assert.ok(tritanBad.failures[0].tritanDeltaE < 8);

      const cvdGood = evaluateCvdPaletteDistinctness([
        { key: "error", rgb: [185, 28, 28], hex: "#b91c1c", mode: "light" },
        { key: "success", rgb: [29, 78, 216], hex: "#1d4ed8", mode: "light" },
        { key: "warning", rgb: [245, 158, 11], hex: "#f59e0b", mode: "light" },
      ]);
      assert.equal(cvdGood.pairsChecked, 3);
      assert.equal(cvdGood.failures.length, 0, `CVD-safe blue/red/amber palette must pass all 3 CVD axes: ${JSON.stringify(cvdGood.failures)}`);
    }

    // Wave 6: Forensic Browser 2.0 pure evaluators + CLI flags + Shadow DOM helper
    {
      const parsedW6 = parseArgs([
        "--browser",
        "firefox",
        "--zero-js",
        "--focus-aaa",
        "--max-accent-area",
        "0.12",
        "--annotate-failures",
        "https://example.com",
      ]);
      assert.equal(parsedW6.browser, "firefox");
      assert.equal(parsedW6.zeroJs, true);
      assert.equal(parsedW6.focusAaa, true);
      assert.equal(parsedW6.maxAccentArea, 0.12);
      assert.equal(parsedW6.annotateFailures, true);
      assert.throws(() => parseArgs(["--max-accent-area", "1.5", "https://example.com"]), /Invalid --max-accent-area/);
      assert.ok(SHADOW_DOM_HELPER_SOURCE.includes("queryAllDeep") && SHADOW_DOM_HELPER_SOURCE.includes("getDeepActiveElement"));

      // Focus pixel diff: 0 changed pixels -> fail; 1px ring passes AA (2.4.7) and fails AAA (2.4.13); 2px ring passes both
      const mkBuf = (w, h, fn) => {
        const rgba = new Uint8Array(w * h * 4);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const [r, g, b, a] = fn(x, y);
            const i = (y * w + x) * 4;
            rgba[i] = r;
            rgba[i + 1] = g;
            rgba[i + 2] = b;
            rgba[i + 3] = a;
          }
        }
        return { width: w, height: h, rgba };
      };
      const baseBtn = mkBuf(20, 20, (x, y) =>
        x >= 5 && x < 15 && y >= 5 && y < 15 ? [37, 99, 235, 255] : [255, 255, 255, 255]
      );
      const ring1px = mkBuf(20, 20, (x, y) => {
        const isRing = (x === 4 || x === 15) && y >= 4 && y <= 15 || (y === 4 || y === 15) && x >= 4 && x <= 15;
        if (isRing) return [0, 0, 0, 255];
        return x >= 5 && x < 15 && y >= 5 && y < 15 ? [37, 99, 235, 255] : [255, 255, 255, 255];
      });
      const ring2px = mkBuf(20, 20, (x, y) => {
        const outer = (x >= 3 && x <= 16 && y >= 3 && y <= 16) && !(x >= 5 && x < 15 && y >= 5 && y < 15);
        if (outer) return [0, 0, 0, 255];
        return x >= 5 && x < 15 && y >= 5 && y < 15 ? [37, 99, 235, 255] : [255, 255, 255, 255];
      });
      assert.equal(
        evaluateFocusPixelDiff(baseBtn, baseBtn, { focusRect: { width: 10, height: 10 } }).passed,
        false
      );
      assert.equal(
        evaluateFocusPixelDiff(baseBtn, ring1px, { aaa: false, focusRect: { width: 10, height: 10 } }).passed,
        true
      );
      assert.equal(
        evaluateFocusPixelDiff(baseBtn, ring1px, { aaa: true, focusRect: { width: 10, height: 10 } }).passed,
        false
      );
      assert.equal(
        evaluateFocusPixelDiff(baseBtn, ring2px, { aaa: true, focusRect: { width: 10, height: 10 } }).passed,
        true
      );
      const ringFaint = mkBuf(20, 20, (x, y) => {
        const isRing = (x === 4 || x === 15) && y >= 4 && y <= 15 || (y === 4 || y === 15) && x >= 4 && x <= 15;
        if (isRing) return [242, 242, 242, 255];
        return x >= 5 && x < 15 && y >= 5 && y < 15 ? [37, 99, 235, 255] : [255, 255, 255, 255];
      });
      const ringHalo26 = mkBuf(20, 20, (x, y) => {
        const isRing = (x === 4 || x === 15) && y >= 4 && y <= 15 || (y === 4 || y === 15) && x >= 4 && x <= 15;
        if (isRing) return [109, 166, 234, 255];
        return x >= 5 && x < 15 && y >= 5 && y < 15 ? [37, 99, 235, 255] : [255, 255, 255, 255];
      });
      assert.equal(
        evaluateFocusPixelDiff(baseBtn, ringFaint, { aaa: false, focusRect: { width: 10, height: 10 } }).passed,
        false,
        "Ultra-faint ~1.1:1 focus outline must fail WCAG 2.4.7 AA"
      );
      assert.equal(
        evaluateFocusPixelDiff(baseBtn, ringHalo26, { aaa: false, focusRect: { width: 10, height: 10 } }).passed,
        true,
        "Full macOS ~2.6:1 focus halo must pass WCAG 2.4.7 AA"
      );
      assert.equal(
        evaluateFocusPixelDiff(baseBtn, ringHalo26, { aaa: true, focusRect: { width: 10, height: 10 } }).passed,
        false,
        "Full ~2.6:1 focus halo must fail WCAG 2.4.13 AAA"
      );

      // WCAG 1.4.12 & 1.4.4 evaluators
      const tsFail = evaluateTextSpacingSnapshot(
        [{ id: "p1", label: "p.bio", clipY: true, scrollHeight: 40, clientHeight: 40, scrollWidth: 100, clientWidth: 100 }],
        [{ id: "p1", label: "p.bio", clipY: true, scrollHeight: 72, clientHeight: 40, scrollWidth: 100, clientWidth: 100 }]
      );
      assert.equal(tsFail.passed, false);
      assert.equal(tsFail.findings[0]?.ruleId, "dsaf/runtime-text-spacing-clip");
      const z2Fail = evaluateZoom200Snapshot(
        { docOverflowPx: 0, controls: [{ id: "b1", label: "btn", clipped: false }] },
        { docOverflowPx: 120, controls: [{ id: "b1", label: "btn", clipped: true }] }
      );
      assert.equal(z2Fail.passed, false);
      assert.equal(z2Fail.findings.length, 2);

      // Dark light patch + theme scope leak
      const lightPageSkip = evaluateDarkLightPatches({ isDarkTheme: false, patches: [{ width: 300, height: 200, luminance: 1 }] });
      assert.equal(lightPageSkip.checked, false);
      assert.equal(lightPageSkip.passed, true);
      const darkFail = evaluateDarkLightPatches({
        isDarkTheme: true,
        patches: [{ label: "div.card", width: 200, height: 120, luminance: 0.95 }],
        scopeMismatches: [{ label: "div[role=dialog]", luminance: 0.95 }],
      });
      assert.equal(darkFail.passed, false);
      assert.ok(darkFail.findings.some((f) => f.ruleId === "dsaf/runtime-dark-light-patch"));
      assert.ok(darkFail.findings.some((f) => f.ruleId === "dsaf/runtime-theme-scope-leak"));

      // Diacritics, iOS input zoom, invalid vs disabled OKLab Delta-E, Zero-JS
      const diaIosFail = evaluateDiacriticAndInputHealth({
        diacritics: [{ label: "h1", fontSizePx: 20, lineHeightPx: 18, inkHeightPx: 24, boxHeightPx: 20, overflowHidden: true }],
        iosInputs: [{ label: "email", fontSizePx: 14, viewportWidth: 390 }],
        statePairs: [{
          label: "input",
          invalidBg: [226, 232, 240],
          invalidBorder: [148, 163, 184],
          invalidColor: [71, 85, 105],
          disabledBg: [226, 232, 240],
          disabledBorder: [148, 163, 184],
          disabledColor: [71, 85, 105],
        }],
      });
      assert.equal(diaIosFail.passed, false);
      assert.ok(diaIosFail.findings.some((f) => f.ruleId === "dsaf/runtime-diacritic-clip"));
      assert.ok(diaIosFail.findings.some((f) => f.ruleId === "dsaf/runtime-ios-input-zoom"));
      assert.ok(diaIosFail.findings.some((f) => f.ruleId === "dsaf/runtime-invalid-disabled-distinction"));
      assert.equal(evaluateZeroJsSnapshot({ textLength: 5, bodyHeight: 10 }).findings[0]?.ruleId, "dsaf/runtime-zero-js-fail");
    }

    // Wave 7: 20-pattern WAI-ARIA APG suite + Dev Live-Inspect (dsaf-inspect/1)
    {
      assert.equal(WAI_ARIA_APG_PATTERNS.length, 20, "Expected 20 APG patterns");
      const apgFail = evaluateWaiAriaApgSnapshot({
        alertdialog: [{ label: "ConfirmDelete", hasAccessibleName: false, isModal: false }],
        breadcrumb: [{ label: "Crumb", hasAccessibleName: false, hasLinks: true, hasAriaCurrent: false }],
        carousel: [{ label: "Hero", hasAccessibleName: false }],
        checkbox: [{ label: "Agree", hasAccessibleName: false, ariaChecked: "bad" }],
        disclosure: [{ label: "More", ariaExpanded: "", brokenAriaControls: true }],
        feed: [{ label: "News", hasAccessibleName: false, articleCount: 0 }],
        grid: [{ label: "Data", hasAccessibleName: false, rowCount: 0 }],
        listbox: [{ label: "Cities", hasAccessibleName: false, optionCount: 0 }],
        menubar: [{ label: "AppBar", itemCount: 0 }],
        radiogroup: [{ label: "Plan", hasAccessibleName: false, radioCount: 0 }],
        slider: [{ label: "Vol", hasAccessibleName: false, ariaValueNow: "" }],
        spinbutton: [{ label: "Qty", hasAccessibleName: false, ariaValueNow: "" }],
        toolbar: [{ label: "Edit", controlCount: 0 }],
        tooltip: [{ label: "Info", hasText: false }],
      });
      assert.equal(apgFail.apgPatternsSupported, 20);
      assert.equal(apgFail.passed, false);
      assert.ok(apgFail.testedPatterns.length >= 14);
      assert.ok(apgFail.findings.every((f) => f.ruleId === "dsaf/runtime-wai-aria-fail"));

      const apgAlertDlgCtrl = evaluateWaiAriaApgSnapshot({
        dialogs: [{ label: "Alert Settings", hasAccessibleName: true, ariaModal: true, isModal: true, backgroundIsolated: true }],
        alertdialog: [],
      });
      assert.equal(apgAlertDlgCtrl.apgCounts.dialog, 1);
      assert.equal(apgAlertDlgCtrl.apgCounts.alertdialog, 0);
      assert.equal(apgAlertDlgCtrl.passed, true);

      const inspParsed = parseArgs(["--inspect", "--selector", "#cta", "https://example.com"]);
      assert.equal(inspParsed.inspect, true);
      assert.equal(inspParsed.selector, "#cta");
      const inspReport = buildInspectReport({
        found: true,
        tag: "button",
        id: "cta",
        role: "button",
        accessibleName: "Deploy",
        bbox: { left: 10, top: 20, width: 120, height: 44 },
        fontFamily: "Inter, sans-serif",
        fontSizePx: 16,
        lineHeightPx: 24,
        fontWeight: "600",
        fgRgb: [255, 255, 255],
        bgRgb: [29, 78, 216],
        cssCustomProperties: { "--btn-bg": "#1d4ed8" },
        isInteractive: true,
        focusable: true,
      }, { selector: "#cta", url: "https://example.com" });
      assert.equal(inspReport.schema, "dsaf-inspect/1");
      assert.equal(inspReport.found, true);
      assert.ok(inspReport.element.colors.wcagContrast > 6);
      assert.equal(inspReport.element.colors.apcaLc, null, "apcaLc is deprecated and always null");
      assert.equal(inspReport.hints.length, 0);

      assert.equal(buildInspectReport({ found: true, fgRgb: [0, 0, 0, 0.4], bgRgb: [255, 255, 255] }).element.colors.wcagContrast, 2.84, "R14-tokens-27: a sample with alpha");
      const missInsp = buildInspectReport({ found: false }, { selector: ".missing" });
      assert.equal(missInsp.schema, "dsaf-inspect/1");
      assert.equal(missInsp.found, false);
    }

    // Wave 8: 400% Reflow, Zero-JS interactive, 20-APG behavioral contracts, opacity-disabled pass, --patch & --interactive inspect
    {
      const reflowFail = evaluateReflow400Snapshot({
        viewportWidth: 320,
        docOverflowPx: 140,
        controls: [{ label: "Submit", overflowsRight: true, clipped: false }],
      });
      assert.equal(reflowFail.passed, false);
      assert.equal(reflowFail.findings.length, 2);
      assert.ok(reflowFail.findings.every((f) => f.ruleId === "dsaf/runtime-reflow-400-overflow" && f.tier === "floor"));
      assert.equal(evaluateReflow400Snapshot({ viewportWidth: 320, docOverflowPx: 0, controls: [{ label: "Ok", overflowsRight: false, clipped: false }] }).passed, true);

      const zjsDetailsFail = evaluateZeroJsSnapshot({ textLength: 100, bodyHeight: 200, detailsCount: 1, detailsToggleWorked: false });
      assert.equal(zjsDetailsFail.passed, false);
      assert.equal(zjsDetailsFail.findings[0]?.ruleId, "dsaf/runtime-zero-js-fail");

      const diaOpacityPass = evaluateDiacriticAndInputHealth({
        statePairs: [{
          label: "button:disabled vs enabled",
          kind: "disabled-vs-enabled",
          invalidBg: [29, 78, 216],
          disabledBg: [29, 78, 216],
          invalidBorder: [29, 78, 216],
          disabledBorder: [29, 78, 216],
          invalidColor: [255, 255, 255],
          disabledColor: [255, 255, 255],
          opacityDelta: 0.5,
        }],
      });
      assert.equal(diaOpacityPass.stateDistinctionFailures.length, 0);

      const apgBehavFail = evaluateWaiAriaApgSnapshot({
        dialogs: [{ label: "Modal", hasAccessibleName: true, isModal: true, backgroundIsolated: false }],
        checkbox: [{ label: "Agree", hasAccessibleName: true, ariaChecked: "false", toggledOnSpace: false }],
        disclosure: [{ label: "Details", ariaExpanded: "false", toggledOnEnter: false }],
        radiogroup: [{ label: "Tier", hasAccessibleName: true, radioCount: 2, arrowNavigationWorked: false }],
        listbox: [{ label: "Country", hasAccessibleName: true, optionCount: 3, arrowNavigationWorked: false }],
        menubar: [{ label: "Top", itemCount: 2, arrowNavigationWorked: false }],
        toolbar: [{ label: "Tools", controlCount: 2, arrowNavigationWorked: false }],
        grid: [{ label: "Sheet", hasAccessibleName: true, rowCount: 2, arrowNavigationWorked: false }],
        slider: [{ label: "Gain", hasAccessibleName: true, ariaValueNow: "50", arrowAdjustedValue: false }],
        spinbutton: [{ label: "Count", hasAccessibleName: true, ariaValueNow: "1", arrowAdjustedValue: false }],
        combobox: [{ label: "Search", hasAccessibleName: true, missingAriaExpanded: false, arrowPopupWorked: false }],
        tooltip: [{ label: "Tip", hasText: true, viewportClipped: true }],
      });
      assert.equal(apgBehavFail.passed, false);
      assert.equal(apgBehavFail.violations.length, 12);

      const parsedW8 = parseArgs([
        "--reflow-400",
        "--inspect",
        "--selector",
        "#cta",
        "--patch",
        "color: #0f172a; background-color: #ffffff",
        "--interactive",
        "https://example.com",
      ]);
      assert.equal(parsedW8.reflow400, true);
      assert.equal(parsedW8.patch, "color: #0f172a; background-color: #ffffff");
      assert.equal(parsedW8.interactive, true);
      assert.throws(() => parseArgs(["--inspect", "--patch", "body { color: red }", "https://example.com"]), /braces or HTML/i);
      assert.throws(() => parseArgs(["--inspect", "--patch", "baddecl", "https://example.com"]), /Invalid CSS declaration/i);

      const patchedReport = buildInspectReport(
        {
          found: true,
          tag: "button",
          id: "cta",
          accessibleName: "Go",
          bbox: { left: 0, top: 0, width: 80, height: 44 },
          fontSizePx: 16,
          lineHeightPx: 24,
          fgRgb: [148, 163, 184],
          bgRgb: [255, 255, 255],
          isInteractive: true,
          focusable: true,
        },
        {
          selector: "#cta",
          url: "https://example.com",
          patch: "color: #0f172a; background-color: #ffffff",
          patchSample: {
            found: true,
            tag: "button",
            id: "cta",
            accessibleName: "Go",
            bbox: { left: 0, top: 0, width: 80, height: 44 },
            fontSizePx: 16,
            lineHeightPx: 24,
            fgRgb: [15, 23, 42],
            bgRgb: [255, 255, 255],
            isInteractive: true,
            focusable: true,
          },
          interactiveOverlayInjected: true,
        }
      );
      assert.equal(patchedReport.patchPreview?.nonDestructive, true);
      assert.ok(patchedReport.patchPreview.delta.wcagContrast > 10);
      assert.equal(patchedReport.patchPreview.delta.hintsResolved, 1);
      assert.equal(patchedReport.interactiveOverlayInjected, true);
      assert.ok(buildInteractiveInspectOverlaySource().includes("data-dsaf-live-inspect-hud"));

      if (probeRuntimeDeps([scratch]).playwrightAvailable) {
        const w8ReflowHtml = join(scratch, "w8-reflow.html");
        writeFileSync(
          w8ReflowHtml,
          '<!doctype html><html lang="en"><head><title>ReflowFail</title><style>body{margin:0;padding:16px;background:#fff;color:#0f172a;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}.wide-cta{width:460px;min-height:44px;background:#1d4ed8;color:#fff;border:0;}</style></head><body><main><h1>Reflow Test</h1><button type="button" class="wide-cta">Wide Button Exceeding 320px</button></main></body></html>\n'
        );
        const w8RfRun = spawnSync(
          process.execPath,
          [rtSelfPath, w8ReflowHtml, "--skip-shell-check", "--reflow-400", "--json"],
          { encoding: "utf8" }
        );
        const w8Missing = /Executable doesn't exist|Playwright not found|browserType\.launch/i.test(w8RfRun.stderr || "");
        if (!w8Missing) {
          assert.equal(w8RfRun.status, 1, "500px button must fail --reflow-400 at 320px viewport");
          const w8RfJson = JSON.parse(w8RfRun.stdout);
          assert.ok(w8RfJson.findings.some((f) => f.ruleId === "dsaf/runtime-reflow-400-overflow"));

          // Issues 6 and 7 end to end: page text with LF / CR / ESC / BEL and a workflow command (also in the file
          // name, where the platform allows it) never reaches the text report raw, and --annotate-failures still
          // writes its screenshot through the guarded writer in the normal case.
          {
            const e67Dir = join(scratch, "e67");
            mkdirSync(e67Dir, { recursive: true });
            const P = "\n::error::injected\r\u001b[31mRED\u001b]0;t\u0007";
            const ent = (s) => s.replace(/[\n\r\u001b\u0007]/g, (c) => `&#${c.charCodeAt(0)};`);
            const e67Html = `<!doctype html><html lang="en"><head><title>${ent(`T${P}`)}</title></head><body><main><h1 id="${ent(`h${P}`)}" class="${ent(`c${P}`)}" title="${ent(`t${P}`)}" aria-label="${ent(`L${P}`)}">${ent(`Head${P}`)}</h1><button style="position:absolute;left:330px;top:4px;width:120px;height:48px" aria-label="${ent(`B${P}`)}">${ent(`Edge${P}`)}</button><a href="#" style="outline:none">${ent(`Link${P}`)}</a></main></body></html>\n`;
            let e67Name = process.platform === "win32" ? "e67.html" : `e67${P}.html`;
            try {
              writeFileSync(join(e67Dir, e67Name), e67Html);
            } catch {
              e67Name = "e67.html";
              writeFileSync(join(e67Dir, e67Name), e67Html);
            }
            const e67Run = spawnSync(process.execPath, [rtSelfPath, e67Name, "--skip-shell-check", "--annotate-failures"], { cwd: e67Dir, encoding: "utf8" });
            assert.ok(e67Run.status === 0 || e67Run.status === 1, `issue 7 e2e run failed: ${e67Run.stderr}`);
            for (const [name, text] of [["stdout", e67Run.stdout], ["stderr", e67Run.stderr]]) {
              assert.doesNotMatch(text.replace(/\r?\n/g, ""), /[\u0000-\u001f\u007f-\u009f]/, `issue 7 e2e: raw control byte in ${name}`);
              assert.ok(!text.split(/\r?\n/).some((l) => l.startsWith("::")), `issue 7 e2e: workflow command line in ${name}`);
            }
            assert.match(e67Run.stdout, /pixelBehind h1\("Head\\x0a::error::injected\\x0d\\x1b\[31m/);
            assert.ok(existsSync(join(e67Dir, "annotated-failures.png")), "issue 6 e2e: --annotate-failures must still write its screenshot");
            assert.deepEqual(readdirSync(e67Dir).filter((n) => n.endsWith(".dsaf-tmp")), [], "issue 6 e2e: no temp file left behind");
          }

          const w8PatchHtml = join(scratch, "w8-inspect.html");
          writeFileSync(
            w8PatchHtml,
            '<!doctype html><html lang="en"><head><title>InspectPatch</title><style>body{background:#fff;color:#0f172a;margin:0;padding:24px;font-family:system-ui,sans-serif;}#cta{background:#ffffff;color:#94a3b8;border:1px solid #cbd5e1;min-height:44px;min-width:44px;font-size:16px;line-height:24px;}</style></head><body><button id="cta" type="button">LowContrast</button></body></html>\n'
          );
          const w8InspRun = spawnSync(
            process.execPath,
            [rtSelfPath, w8PatchHtml, "--inspect", "--selector", "#cta", "--patch", "color: #0f172a; background-color: #ffffff", "--json"],
            { encoding: "utf8" }
          );
          assert.equal(w8InspRun.status, 0, `--inspect --patch must succeed: ${w8InspRun.stderr}`);
          const w8InspJson = JSON.parse(w8InspRun.stdout);
          assert.equal(w8InspJson.patchPreview?.nonDestructive, true);
          assert.ok(w8InspJson.patchPreview?.before?.wcagContrast < 4.5);
          assert.ok(w8InspJson.patchPreview?.after?.wcagContrast > 12);
          assert.ok(w8InspJson.patchPreview?.delta?.wcagContrast > 10);

          const w8ApgPassHtml = join(scratch, "w8-apg-pass.html");
          writeFileSync(
            w8ApgPassHtml,
            '<!doctype html><html lang="en"><head><title>APG Pass</title><style>body{background:#fff;color:#0f172a;margin:0;padding:24px;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}[role=checkbox],[role=slider],button{min-height:44px;min-width:44px;padding:8px 14px;background:#fff;color:#0f172a;border:2px solid #0f172a;display:inline-flex;align-items:center;}[role=tooltip]{position:fixed;top:12px;left:12px;background:#0f172a;color:#fff;padding:6px 10px;}</style></head><body><main><h1>APG Behavioral Pass</h1><div id="cb" role="checkbox" tabindex="0" aria-checked="false" aria-label="Accept terms">Accept</div><button id="dc" type="button" aria-expanded="false">Details</button><div id="sl" role="slider" tabindex="0" aria-label="Volume" aria-valuemin="0" aria-valuemax="100" aria-valuenow="40">Vol 40</div><div role="tooltip">Helpful tip</div></main><script>const cb=document.getElementById("cb");cb.addEventListener("keydown",e=>{if(e.key===" "||e.code==="Space"){e.preventDefault();cb.setAttribute("aria-checked",cb.getAttribute("aria-checked")==="true"?"false":"true");}});const dc=document.getElementById("dc");dc.addEventListener("click",()=>dc.setAttribute("aria-expanded",dc.getAttribute("aria-expanded")==="true"?"false":"true"));const sl=document.getElementById("sl");sl.addEventListener("keydown",e=>{const v=Number(sl.getAttribute("aria-valuenow"));if(e.key==="ArrowRight"||e.key==="ArrowUp")sl.setAttribute("aria-valuenow",String(Math.min(100,v+10)));if(e.key==="ArrowLeft"||e.key==="ArrowDown")sl.setAttribute("aria-valuenow",String(Math.max(0,v-10)));});</script></body></html>\n'
          );
          const w8ApgPassRes = spawnSync(
            process.execPath,
            [rtSelfPath, w8ApgPassHtml, "--skip-shell-check", "--json"],
            { encoding: "utf8" }
          );
          assert.equal(w8ApgPassRes.status, 0, `Accessible 20-APG widget page must pass: ${w8ApgPassRes.stderr}\n${w8ApgPassRes.stdout}`);

          const w8ApgFailHtml = join(scratch, "w8-apg-fail.html");
          writeFileSync(
            w8ApgFailHtml,
            '<!doctype html><html lang="en"><head><title>APG Fail</title><style>body{background:#fff;color:#0f172a;margin:0;padding:24px;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}[role=checkbox]{min-height:44px;min-width:44px;padding:8px 14px;background:#fff;color:#0f172a;border:2px solid #0f172a;display:inline-flex;align-items:center;}[role=tooltip]{position:fixed;top:12px;left:1380px;width:240px;background:#0f172a;color:#fff;padding:6px 10px;}</style></head><body><main><h1>APG Behavioral Fail</h1><div role="checkbox" tabindex="0" aria-checked="false" aria-label="Broken Checkbox">Broken</div><div role="tooltip">Offscreen Clipped Tooltip</div></main></body></html>\n'
          );
          const w8ApgFailRes = spawnSync(
            process.execPath,
            [rtSelfPath, w8ApgFailHtml, "--skip-shell-check", "--json"],
            { encoding: "utf8" }
          );
          assert.equal(w8ApgFailRes.status, 1, "Unresponsive checkbox + clipped tooltip must fail APG behavioral audit");
          const w8ApgFailJson = JSON.parse(w8ApgFailRes.stdout);
          const apgViolations = w8ApgFailJson.findings.filter((f) => f.ruleId === "dsaf/runtime-wai-aria-fail");
          assert.ok(apgViolations.some((f) => /Space key/i.test(f.message)), "Expected checkbox Space toggle failure");
          assert.ok(apgViolations.some((f) => /viewport/i.test(f.message)), "Expected tooltip viewport collision failure");
        }
      }

      // v0.18.0 R1.1-R1.3 & R4.3 unit + live probe assertions
      {
        const z2Worsen = evaluateZoom200Snapshot(
          {
            docOverflowPx: 0,
            controls: [{ id: "t1", label: "zoom-box", isInteractive: false, clipped: true, clipX: true, clipY: true, scrollWidth: 240, clientWidth: 110, scrollHeight: 26, clientHeight: 26 }],
          },
          {
            docOverflowPx: 0,
            controls: [{ id: "t1", label: "zoom-box", isInteractive: false, clipped: true, clipX: true, clipY: true, scrollWidth: 480, clientWidth: 110, scrollHeight: 26, clientHeight: 26 }],
          }
        );
        assert.equal(z2Worsen.passed, false, "Worsened clipped overflow under 200% zoom must fail");
        assert.equal(z2Worsen.findings[0]?.ruleId, "dsaf/runtime-zoom-200-clip");
        const z2Link = evaluateZoom200Snapshot(
          { controls: [{ id: "t", clipped: true, fullTextNearby: true, scrollWidth: 900, clientWidth: 300 }] },
          { controls: [{ id: "t", label: "poem", isInteractive: false, clipped: true, clipX: true, scrollWidth: 1800, clientWidth: 300 }] }
        );
        assert.deepEqual([z2Link.passed, z2Link.findings.length, z2Link.needsReview[0]?.ruleId], [true, 0, "dsaf/runtime-zoom-200-clip"], "clipped text next to a link is needs-review, not a pass and not Floor");

        const z2MissingMetrics = evaluateZoom200Snapshot(
          { docOverflowPx: 0, controls: [{ id: "t2", label: "safe", clipped: false }] },
          { docOverflowPx: 0, controls: [{ id: "t2", label: "safe", clipped: false }] }
        );
        assert.equal(z2MissingMetrics.passed, true, "Missing numeric metrics must be guarded by Number.isFinite");

        if (probeRuntimeDeps([scratch]).playwrightAvailable) {
          const r18CleanHtml = join(scratch, "r18-clean.html");
          writeFileSync(
            r18CleanHtml,
            '<!doctype html><html lang="en"><head><title>R18 Clean</title><style>body{margin:0;padding:24px;background:#0f172a;color:#f8fafc;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}nav ul{display:flex;gap:16px;list-style:none;padding:0;}nav a{color:#38bdf8;}.skip-link{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);}.btn{min-height:44px;min-width:44px;padding:10px 16px;background:#38bdf8;color:#082f49;border:1px solid #38bdf8;border-radius:8px;}.btn:disabled{background:#1e293b;color:#94a3b8;border-color:#475569;cursor:not-allowed;}</style></head><body><a class="skip-link" href="#main">Skip</a><header><h1>R18 Clean</h1><nav aria-label="Main"><ul><li><a href="#a">Overview</a></li><li><a href="#b">Billing</a></li></ul></nav></header><main id="main"><button type="button" class="btn" disabled>Locked</button></main></body></html>\n'
          );
          const r18CleanRes = spawnSync(
            process.execPath,
            [rtSelfPath, r18CleanHtml, "--skip-shell-check", "--reflow-400", "--json"],
            { encoding: "utf8" }
          );
          const r18Missing = /Executable doesn't exist|Playwright not found|browserType\.launch/i.test(r18CleanRes.stderr || "");
          if (!r18Missing) {
            assert.equal(r18CleanRes.status, 0, `R18 clean page (cursor:not-allowed, sr-only skip-link, nav links) must pass: ${r18CleanRes.stdout}\n${r18CleanRes.stderr}`);
            const r18CleanJson = JSON.parse(r18CleanRes.stdout);
            assert.equal(r18CleanJson.findings.length, 0, `Expected 0 findings on clean page: ${JSON.stringify(r18CleanJson.findings)}`);
            assert.equal(r18CleanJson.files?.[0]?.reflow400?.passed, true);

            const r18BrokenHtml = join(scratch, "r18-broken.html");
            writeFileSync(
              r18BrokenHtml,
              '<!doctype html><html lang="en"><head><title>R18 Broken</title><style>body{margin:0;padding:24px;background:#0f172a;color:#e2e8f0;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}.zoom-box{width:110px;height:26px;overflow:hidden;white-space:nowrap;font-size:16px;}.card{background:#fff;color:#0f172a;border:1px solid #cbd5e1;border-radius:6px;padding:12px;width:480px;}.inner-box{border-radius:28px;background:#e2e8f0;padding:6px;}.occ-wrap{position:relative;height:48px;}.occ-cover{position:absolute;top:0;left:0;width:220px;height:32px;background:#ef4444;color:#fff;z-index:5;}table{border-collapse:collapse;}td{border:1px solid #64748b;padding:4px 8px;}</style></head><body><main><h1>R18 Broken</h1><button type="button" onmousedown="window.__fired=true; this.dataset.fired=\'1\'">DownAttr</button><button type="button" id="down-lis">DownListener</button><div class="zoom-box">200% Zoom Clipping Container Example</div><div role="tablist" aria-label="Tabs"><button role="tab" id="t1" aria-selected="true" aria-controls="p1" tabindex="0">Tab 1</button><button role="tab" id="t2" aria-selected="false" aria-controls="p2" tabindex="-1">Tab 2</button></div><div role="tabpanel" id="p1">One</div><div role="tabpanel" id="p2" hidden>Two</div><section class="card"><div class="inner-box">Nested non-concentric div</div></section><div class="occ-wrap"><p style="margin:0;">This long sentence is occluded only on its left side by the overlapping badge.</p><div class="occ-cover">Cover</div></div><table><tr><td>Plan</td><td>Price</td></tr><tr><td>Pro</td><td>$49</td></tr></table></main><script>document.getElementById("down-lis").addEventListener("mousedown", e => { e.currentTarget.dataset.pressed = "1"; });</script></body></html>\n'
            );
            const r18BrokenRes = spawnSync(
              process.execPath,
              [rtSelfPath, r18BrokenHtml, "--skip-shell-check", "--json"],
              { encoding: "utf8" }
            );
            assert.equal(r18BrokenRes.status, 1);
            const r18BrokenJson = JSON.parse(r18BrokenRes.stdout);
            const fIds = new Set((r18BrokenJson.findings || []).map((f) => f.ruleId));
            assert.ok(fIds.has("dsaf/runtime-pointer-cancellation"), "Expected pointer cancellation finding");
            assert.ok(fIds.has("dsaf/runtime-zoom-200-clip"), "Expected 200% zoom clip finding on fixed-px div");
            assert.ok(fIds.has("dsaf/runtime-wai-aria-fail"), "Expected broken APG tabs ArrowRight finding");
            assert.ok(fIds.has("dsaf/craft-concentric-radius"), "Expected concentric radius finding on div.inner-box");
            assert.ok(fIds.has("dsaf/craft-text-occlusion"), "Expected left-side coveredText finding");
            assert.ok(fIds.has("dsaf/runtime-table-headers"), "Expected missing th table headers finding");
            const pcViolLabels = (r18BrokenJson.files?.[0]?.wcag22Probes?.pointerCancellation?.violations || []).map((v) => v.label);
            assert.ok(pcViolLabels.includes("DownAttr") && pcViolLabels.includes("DownListener"), `Expected both inline and listener mousedown detections: ${JSON.stringify(pcViolLabels)}`);

            const r18DarkStateHtml = join(scratch, "r18-dark-state.html");
            writeFileSync(
              r18DarkStateHtml,
              '<!doctype html><html lang="en"><head><title>Dark State Collapse</title><style>body{margin:0;padding:24px;background:#ffffff;color:#0f172a;font-family:system-ui,sans-serif;}input{min-height:44px;padding:8px 12px;font-size:16px;border:2px solid #cbd5e1;background:#ffffff;color:#0f172a;}input[aria-invalid="true"]{border-color:#dc2626;background:#fef2f2;color:#7f1d1d;}input:disabled{border-color:#cbd5e1;background:#f1f5f9;color:#64748b;}@media (prefers-color-scheme: dark){body{background:#0f172a;color:#f8fafc;}input[aria-invalid="true"],input:disabled{background:#1e293b;border-color:#475569;color:#94a3b8;}}</style></head><body><main><h1>Dark State Collapse</h1><label>Email <input type="email" aria-invalid="true" value="bad@"></label><label>Locked <input type="text" disabled value="locked"></label></main></body></html>\n'
            );
            const r18DarkRes = spawnSync(
              process.execPath,
              [rtSelfPath, r18DarkStateHtml, "--skip-shell-check", "--json"],
              { encoding: "utf8" }
            );
            const r18DarkJson = JSON.parse(r18DarkRes.stdout);
            const darkDia = r18DarkJson.files?.[0]?.diacriticsAndStates;
            assert.equal(darkDia?.desktop?.stateDistinctionFailures?.length, 0, "Light mode states are distinct");
            assert.ok((darkDia?.dark?.stateDistinctionFailures?.length || 0) >= 1, "Dark mode @media (prefers-color-scheme: dark) state collapse must be detected");
            assert.ok(
              (r18DarkJson.findings || []).some((f) => f.ruleId === "dsaf/runtime-invalid-disabled-distinction"),
              "Dark mode state collapse must emit dsaf/runtime-invalid-disabled-distinction"
            );

            // Controls that draw no text or take no typing: an image button has no border or fill to lose under forced
            // colors, renders no text a diacritic could clip (even when it is shorter than that text would be), and
            // takes no typing so iOS does not zoom; nor does a
            // submit button or a text-only role="button". Fill-only and shadow-only controls are still reported.
            {
              const icon = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24'%3E%3Ccircle cx='12' cy='12' r='9' fill='%230f172a'/%3E%3C/svg%3E";
              const quietHtml = join(scratch, "fc-quiet.html");
              writeFileSync(
                quietHtml,
                `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Quiet controls</title><style>body{margin:0;padding:24px;background:#fff;color:#0f172a;font:16px/1.5 system-ui,sans-serif}.send{font-size:12px;min-height:44px;min-width:44px}</style></head><body><main><h1>Quiet controls</h1><input type="image" src="${icon}" alt="Search" width="16" height="12"><div role="button" tabindex="0">Plain text action</div><input type="submit" class="send" value="Send"></main></body></html>\n`
              );
              const quietJson = JSON.parse(spawnSync(process.execPath, [rtSelfPath, quietHtml, "--skip-shell-check", "--json", "--profile", "strict"], { encoding: "utf8" }).stdout);
              const quietIds = (quietJson.findings || []).map((f) => f.ruleId);
              for (const id of ["dsaf/runtime-forced-colors", "dsaf/runtime-ios-input-zoom", "dsaf/runtime-diacritic-clip"]) {
                assert.ok(!quietIds.includes(id), `${id} must not be reported on an image button, a submit button or a text-only role=button: ${JSON.stringify(quietJson.findings)}`);
              }
              const drawnHtml = join(scratch, "fc-drawn.html");
              writeFileSync(
                drawnHtml,
                '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Drawn controls</title><style>body{margin:0;padding:24px;background:#fff;color:#0f172a;font:16px/1.5 system-ui,sans-serif}button{font:inherit;min-height:44px;margin:8px;padding:8px 16px}.ghost{border:none;background:#e2e8f0}.ring{border:0;background:transparent;box-shadow:0 0 0 1px #334155}.flat{border:0;background:transparent;box-shadow:0 0 #0000}.ok{border:0;background:oklch(0.623 0.214 259.815);color:#fff}.grad{border:0;background:linear-gradient(to right,#6366f1,#9333ea);color:#fff}#name{font-size:12px}</style></head><body><main><h1>Drawn controls</h1><button class="ghost">Ghost</button><button class="ring">Ring</button><button class="flat">Flat</button><button class="ok">Oklch</button><button class="grad">Gradient</button><label>Name <input id="name" name="name"></label></main></body></html>\n'
              );
              const drawnJson = JSON.parse(spawnSync(process.execPath, [rtSelfPath, drawnHtml, "--skip-shell-check", "--json", "--profile", "strict"], { encoding: "utf8" }).stdout);
              const fcLabels = (drawnJson.findings || []).filter((f) => f.ruleId === "dsaf/runtime-forced-colors" && f.kind === "missing-control-border").map((f) => f.label);
              assert.ok(fcLabels.includes("Ghost") && fcLabels.includes("Ring"), `fill-only and shadow-only buttons lose their shape under forced colors: ${JSON.stringify(fcLabels)}`);
              assert.ok(!fcLabels.includes("Flat"), "a button with no fill and a transparent zero shadow had no shape to lose");
              assert.ok(fcLabels.includes("Oklch"), `a fill-only button with an oklch fill still loses its shape: ${JSON.stringify(fcLabels)}`);
              assert.ok(fcLabels.includes("Gradient"), `a button drawn by a gradient loses its shape: ${JSON.stringify(fcLabels)}`);
              assert.ok((drawnJson.findings || []).some((f) => f.ruleId === "dsaf/runtime-ios-input-zoom" && /'name'/.test(f.message)), "a 12px text field still triggers the iOS zoom finding");
            }

            // R14-runtime-19: the contrast rules of the audit measure the letters in the color in which they are painted: a ::first-line
            // that has all of the text, a ::placeholder. Text in more than one color, or on a background of a part, is for review.
            {
              const inkHtml = join(scratch, "ink.html");
              const control = (tag, word, cls) => `<${tag} class="primary ${cls}">${word} hover</${tag}><${tag} disabled class="${cls}">${word} off</${tag}>`;
              const field = (word, css) => `<input disabled aria-label="${word} hint" placeholder="x" class="${css}">`;
              writeFileSync(
                inkHtml,
                '<!doctype html><html lang="en"><head><title>Ink</title><meta name="viewport" content="width=device-width"><style>body{background:#fff;color:#222;margin:0}h1{margin:0;font-size:20px}button,input{font-size:20px;min-height:44px;border:2px solid #000;background:#fff;color:#222}' +
                  ".low{color:#ddd}.line{color:#ddd}.line::first-line{color:#222}.faint::first-line{color:#ddd}.cap::first-letter{color:#ddd}.back::first-line{background:#ddd}.flex{display:flex}.wrap{width:9em}.above::before{content:'';display:block}" +
                  ".fill{-webkit-text-fill-color:#ddd}.unfill{color:#ddd;-webkit-text-fill-color:#222}.dark::placeholder{color:#222;opacity:1}.pale::placeholder{color:#222;opacity:.2}.box::placeholder{background:#ddd}</style></head><body><main>" +
                  '<h1 class="line">Line title</h1><h1 class="low">Low title</h1><h1 class="faint">Faint title</h1><h1 class="cap">Cap title</h1><h1 class="back">Back title</h1><h1 class="faint flex">Flex title</h1><h1 class="faint wrap">Wrap title that is on two lines</h1><h1 class="faint above">Above title</h1>' +
                  [["Line", "line"], ["Faint", "faint"], ["Cap", "cap"], ["Fill", "fill"], ["Unfill", "unfill"]].map(([word, cls]) => control("button", word, cls)).join("") +
                  '<button disabled class="faint"><b>Inner off</b></button>' +
                  field("Dark", "dark") + field("Pale", "pale") + field("Box", "box") + "</main></body></html>"
              );
              const inkJson = JSON.parse(spawnSync(process.execPath, [rtSelfPath, inkHtml, "--skip-shell-check", "--json"], { encoding: "utf8" }).stdout);
              const inkNames = (list) => [...new Set((list || []).filter((f) => /^dsaf\/runtime-(?:disabled-)?contrast$/.test(f.ruleId)).map((f) => /(?:[A-Z][a-z]+) (?:title|hover|off|hint)/.exec(f.message)?.[0]))].sort();
              assert.deepEqual(inkNames(inkJson.findings), ["Faint hover", "Faint off", "Faint title", "Fill hover", "Fill off", "Low title", "Pale hint"], "R14-runtime-19: findings");
              assert.deepEqual(inkNames(inkJson.needsReview), ["Above title", "Back title", "Box hint", "Cap hover", "Cap off", "Cap title", "Inner off", "Wrap title"], "R14-runtime-19: for review");
              assert.ok((inkJson.needsReview || []).some((n) => /Cap title.*::first-letter of <h1> has a color or a background of its own/.test(n.message)), "R14-runtime-19: the reason");
            }

            // B4/B5: labelled-control border is advice, disabled label contrast, already-truncated text under text spacing.
            const b5Html = join(scratch, "b5-contrast.html");
            writeFileSync(
              b5Html,
              '<!doctype html><html lang="en"><head><title>B5 contrast</title><style>body{margin:0;padding:24px;background:#fff;color:#0f172a;font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;}button,input{font:inherit;min-height:44px;min-width:44px;margin:8px;}#faint,#field{background:#fff;color:#0f172a;border:1px solid #cbd5e1;}#dis{background:#fff;color:#aaa;border:1px solid #475569;}.pill{width:240px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;}</style></head><body><main><h1>B5 contrast</h1><button type="button" id="faint">Details</button><label for="field">Name</label><input id="field" type="text"><button type="button" id="dis" disabled>Send</button><button type="button" id="ua" disabled>Native</button><p class="pill">Enterprise governance configuration summary panel</p></main></body></html>\n'
            );
            const b5Json = JSON.parse(spawnSync(process.execPath, [rtSelfPath, b5Html, "--skip-shell-check", "--json"], { encoding: "utf8" }).stdout);
            const b5Tier = (ruleId, selector) => (b5Json.findings || []).find((f) => f.ruleId === ruleId && f.selector === selector)?.tier;
            assert.equal(b5Tier("dsaf/runtime-contrast", "#field"), "floor", "Faint border on an unlabelled-by-content text field stays a WCAG 1.4.11 Floor finding");
            assert.equal(b5Tier("dsaf/runtime-contrast", "#faint"), "finish", "Faint border on a button with a text label is not a WCAG 1.4.11 failure: advisory (Finish), never Floor or Reflex");
            assert.equal((b5Json.findings || []).find((f) => f.ruleId === "dsaf/runtime-contrast" && f.selector === "#faint")?.severity, "note", "...and its severity is note");
            assert.equal(b5Tier("dsaf/runtime-disabled-contrast", "#dis"), "reflex", "Page-styled disabled label under 3:1 must be reported with its selector");
            assert.equal(b5Tier("dsaf/runtime-disabled-contrast", "#ua"), undefined, "A disabled control with the UA's own colours is not reported");
            assert.ok((b5Json.needsReview || []).some((n) => n.ruleId === "dsaf/runtime-text-spacing-clip"), "Already-truncated text that loses more under text spacing must be needs-review");
            assert.ok(!(b5Json.findings || []).some((f) => f.ruleId === "dsaf/runtime-text-spacing-clip"), "...and not a Floor finding");
          }
        }
      }
    }
    // C7 + E2: --concurrency gives the sequential report, and every dsaf/runtime-* rule id in RULE_CATALOG is asserted by
    // a minimal page that must produce it and one that must not, or is listed in e2NotAsserted with the reason.
    {
      const rtSelfPath = fileURLToPath(RUNTIME_MODULE_URL);
      const e2Page = (css, body) =>
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Rule fixture</title><style>body{font:1rem/1.6 system-ui;color:#171717;background:#fff}button,input{font:inherit}button{min-height:44px}${css}</style></head><body><main><h1>Rule fixture</h1>${body}</main></body></html>`;
      const e2Tabs = (keys) =>
        `<div role="tablist" aria-label="Views"${keys}><button role="tab" id="t1" aria-selected="true" aria-controls="p1">One</button><button role="tab" id="t2" aria-selected="false" aria-controls="p2" tabindex="-1">Two</button></div><div role="tabpanel" id="p1" aria-labelledby="t1">First panel text</div><div role="tabpanel" id="p2" aria-labelledby="t2" hidden>Second panel text</div>`;
      const e2TabKeys = ` onkeydown="if(!/^Arrow(Left|Right)$/.test(event.key))return;const t=[...this.children],n=t[(t.indexOf(document.activeElement)+(event.key==='ArrowRight'?1:t.length-1))%t.length];t.forEach(b=>{b.setAttribute('aria-selected',String(b===n));b.tabIndex=b===n?0:-1;document.getElementById(b.getAttribute('aria-controls')).hidden=b!==n});n.focus()"`;
      // [rule id without "dsaf/runtime-", css + body that must produce it, css + body that must not]
      const e2Pages = [
        ["disabled-hover", ".b{background:#e2e8f0;color:#475569}.b:hover{background:#1d4ed8;color:#fff}", '<button class="b" disabled>Save</button>', ".b{background:#e2e8f0;color:#475569}.b:hover:not(:disabled){background:#1d4ed8;color:#fff}", '<button class="b" disabled>Save</button>'],
        ["disabled-cursor", ".b{cursor:pointer}", '<button class="b" disabled>Save</button>', ".b{cursor:pointer}.b:disabled{cursor:not-allowed}", '<button class="b" disabled>Save</button>'],
        ["modal-stack", "", `<button onclick="document.querySelector('dialog').setAttribute('open','')">Open</button><dialog aria-modal="true" aria-label="Details"><button>Close</button></dialog>`, "", `<button onclick="document.querySelector('dialog').showModal()">Open</button><dialog aria-label="Details"><button onclick="this.closest('dialog').close()">Close</button></dialog>`],
        ["forced-colors", "input{border:0;box-shadow:0 0 0 1px currentColor}", "<label>Email <input></label>", "input{border:1px solid #171717}", "<label>Email <input></label>"],
        ["focus-obscured", ".bar{position:fixed;top:0;left:0;right:0;height:96px;background:#0f172a;color:#fff}.sp{height:920px}", '<header class="bar">Fixed header</header><div class="sp"></div><button>Lower action</button><div class="sp"></div>', "html{scroll-padding-top:120px}.bar{position:fixed;top:0;left:0;right:0;height:96px;background:#0f172a;color:#fff}.sp{height:920px}", '<header class="bar">Fixed header</header><div class="sp"></div><button>Lower action</button><div class="sp"></div>'],
        // good pages of label-in-name, zoom-200-clip and focus-leak are the B4 cases (ACT 2ee8b8 passed 9, 59br37 passed 2, 6cfa84 passed 4)
      ["label-in-name", "", '<button aria-label="Close modal">Cancel</button>', "", '<a href="#" aria-label="ACT"><span>A</span><span>C</span><span>T</span></a>'],
        ["pointer-cancellation", "", `<button onmousedown="this.textContent='Sent'">Send</button>`, "", `<button onclick="this.textContent='Sent'">Send</button>`],
        ["wai-aria-fail", "", e2Tabs(""), "", e2Tabs(e2TabKeys)],
        ["focus-pixel-fail", "button:focus{outline:none;box-shadow:none}", "<button>Save</button>", "button:focus-visible{outline:3px solid #1d4ed8;outline-offset:2px}", "<button>Save</button>"],
        ["text-spacing-clip", ".pill{width:300px;height:26px;overflow:hidden;border:1px solid #475569}", '<p class="pill">Governance configuration summary</p>', ".pill{width:300px;border:1px solid #475569}", '<p class="pill">Governance configuration summary</p>'],
        ["zoom-200-clip", "p{font-size:16px;height:18px;width:160px;overflow:hidden}", "<p>Increase the text size to read this whole paragraph.</p>", "p{font-size:16px;height:18px;width:160px;overflow:hidden}", '<p>Increase the text size to read this whole paragraph.</p><a href="/full">Full text</a>'],
        ["ios-input-zoom", "input{font-size:12px}", "<label>Email <input></label>", "input{font-size:16px}", "<label>Email <input></label>"],
        ["dark-light-patch", "body{background:#0b1120;color:#f8fafc}.card{background:#fff;color:#0f172a;width:420px;height:220px}", '<div class="card">Hard-coded white surface on a dark page.</div>', "body{background:#0b1120;color:#f8fafc}.card{background:#1e293b;color:#f8fafc;width:420px;height:220px}", '<div class="card">Themed surface on a dark page.</div>'],
        ["theme-scope-leak", "body{background:#0b1120;color:#f8fafc}.pop{background:#fff;color:#0f172a;width:100px;height:60px}", '<div class="pop" data-portal>Popover</div>', "body{background:#0b1120;color:#f8fafc}.pop{background:#1e293b;color:#f8fafc;width:100px;height:60px}", '<div class="pop" data-portal>Popover</div>'],
        ["diacritic-clip", "p{font-size:38px;height:22px;line-height:1;overflow:hidden}", '<p lang="vi">Ễ Ắ Ữ ệ ậ</p>', "p{font-size:38px;line-height:1.6}", '<p lang="vi">Ễ Ắ Ữ ệ ậ</p>'],
        ["invalid-disabled-distinction", "input{color:#94a3b8;background:#f1f5f9;border:1px solid #cbd5e1}", '<label>Key <input aria-invalid="true" value="bad"></label><label>Region <input disabled value="us"></label>', "input[aria-invalid=true]{border:2px solid #b91c1c;color:#171717;background:#fff}", '<label>Key <input aria-invalid="true" value="bad"></label><label>Region <input disabled value="us"></label>'],
        ["zero-js-fail", "", `<div id="app"></div><script>document.getElementById('app').innerHTML='<p>This paragraph only exists when JavaScript runs.</p>'</script>`, "", "<p>This paragraph is in the HTML and needs no JavaScript.</p>"],
        ["reflow-400-overflow", ".w{width:650px;border:1px solid}", '<div class="w">Wide box</div>', ".w{max-width:100%;border:1px solid}", '<div class="w">Wide box</div>'],
        ["table-headers", "td{border:1px solid #64748b;padding:4px 8px}", "<table><tr><td>Name</td><td>Role</td></tr><tr><td>Ada</td><td>Admin</td></tr><tr><td>Lin</td><td>Editor</td></tr></table>", "td,th{border:1px solid #64748b;padding:4px 8px}", "<table><tr><th>Name</th><th>Role</th></tr><tr><td>Ada</td><td>Admin</td></tr><tr><td>Lin</td><td>Editor</td></tr></table>"],
        ["overflow", ".w{width:650px;border:1px solid}", '<div class="w">Wide box</div>', ".w{max-width:100%;border:1px solid}", '<div class="w">Wide box</div>'],
        ["layout-clip", "input{height:30px;box-sizing:border-box}button{height:48px}", '<label for="q">Search</label> <input id="q"><button>Go</button>', "input,button{height:48px;box-sizing:border-box}", '<label for="q">Search</label> <input id="q"><button>Go</button>'],
        ["target-size", "button{padding:0;width:14px;height:14px;min-height:0;font:10px sans-serif}", '<button aria-label="A">A</button><button aria-label="B">B</button>', "button{width:44px}", '<button aria-label="A">A</button><button aria-label="B">B</button>'],
        ["contrast", "input{border:1px solid #e5e5e5;background:#fff}", "<label>Email <input></label>", "input{border:1px solid #171717;background:#fff}", "<label>Email <input></label>"],
        ["focus-leak", "", '<div aria-hidden="true"><button>Hidden action</button></div>', "", `<button id="first">First</button><div aria-hidden="true"><a href="#" onfocus="document.getElementById('first').focus()">Focus sentinel</a></div>`],
        ["keyboard-trap", "", `<button onkeydown="if(event.key==='Tab')event.preventDefault()">Hold</button><a href="#next" id="next">Next</a>`, "", '<button>Hold</button><a href="#next" id="next">Next</a>'],
        ["disabled-contrast", "button{color:#aaa;background:#fff}", "<button disabled>Send</button>", "", "<button disabled>Send</button>"],
        ["covered-text", "p{position:relative}span{position:absolute;inset:0;background:#000}", '<p>Important information<span aria-hidden="true"></span></p>', "", "<p>Important information</p>"],
        ["rtl", "article{padding-left:48px;text-align:left}", '<article dir="rtl" lang="ar">مرحبا</article>', "article{padding-inline-start:48px;text-align:start}", '<article dir="rtl" lang="ar">مرحبا</article>'],
      ];
      // Rules that need a CLI flag rather than a page defect; asserted further down.
      const e2ByFlag = ["shell-contract", "interaction-fail", "wiring-diff", "screenshot-diff"];
      const e2NotAsserted = {
        "dsaf/runtime-check-failed": "invariant fallback, only emitted when a probe fails a page without naming a rule (a dsaf bug)",
        "dsaf/runtime-broken-image": "static rule emitted by audit-craft-slop.mjs; asserted by tests/rules/runtime-broken-image",
        "dsaf/runtime-script-error": "static rule emitted by audit-craft-slop.mjs; asserted by tests/rules/runtime-script-error",
      };
      const e2RuntimeIds = Object.keys(RULE_CATALOG).filter((id) => id.startsWith("dsaf/runtime-"));
      const e2Planned = new Set([...e2Pages.map((r) => r[0]), ...e2ByFlag].map((id) => `dsaf/runtime-${id}`));
      // Runs without a browser too: a new runtime rule needs a row here or a reason.
      assert.deepEqual(e2RuntimeIds.filter((id) => !e2Planned.has(id) && !e2NotAsserted[id]), [], "every dsaf/runtime-* rule id needs a bad/good page in e2Pages or a reason in e2NotAsserted");
      assert.deepEqual([...e2Planned, ...Object.keys(e2NotAsserted)].filter((id) => !RULE_CATALOG[id]), [], "e2 table names a rule id that is not in RULE_CATALOG");

      const e2Dir = join(scratch, "e2-rules");
      const e2Small = join(scratch, "e2-small");
      const e2Live = join(scratch, "e2-live");
      for (const d of [e2Dir, e2Small, e2Live]) mkdirSync(d, { recursive: true });
      for (const [id, badCss, badBody, goodCss, goodBody] of e2Pages) {
        writeFileSync(join(e2Dir, `${id}.bad.html`), e2Page(badCss, badBody));
        writeFileSync(join(e2Dir, `${id}.good.html`), e2Page(goodCss, goodBody));
      }
      for (const name of ["focus-leak.bad.html", "label-in-name.bad.html", "contrast.good.html", "table-headers.bad.html"]) {
        writeFileSync(join(e2Small, name), readFileSync(join(e2Dir, name)));
      }
      writeFileSync(join(e2Live, "bad.html"), e2Page("", '<button id="tt" aria-pressed="false">Theme</button>'));
      writeFileSync(
        join(e2Live, "good.html"),
        e2Page("[data-theme=dark] body{background:#0b1120;color:#f8fafc}", `<button id="tt" aria-pressed="false" onclick="const r=document.documentElement,d=r.dataset.theme!=='dark';r.dataset.theme=d?'dark':'light';this.setAttribute('aria-pressed',String(d))">Theme</button>`)
      );
      const e2Plain = join(scratch, "e2-plain.html");
      const e2Other = join(scratch, "e2-other.html");
      const e2Link = join(scratch, "e2-link.html");
      writeFileSync(e2Plain, e2Page("", "<p>A plain page that is not a Preview Shell.</p>"));
      writeFileSync(e2Other, e2Page("main{background:#b91c1c;color:#fff;min-height:400px}", "<p>A visibly different page.</p>"));
      writeFileSync(e2Link, e2Page("", '<p>Read the <a href="/docs">documentation</a> first.</p>'));

      const e2Run = (argv) => spawnSync(process.execPath, [rtSelfPath, ...argv, "--json", "--no-timestamp", "--profile", "strict"], { encoding: "utf8", maxBuffer: 1 << 28 });
      const e2Main = e2Run([e2Dir, "--zero-js", "--reflow-400", "--concurrency", "4"]);
      if (/Executable doesn't exist|Playwright not found|browserType\.launch/i.test(e2Main.stderr || "")) {
        console.log("RUNTIME_RULE_COVERAGE: skipped (no browser)");
      } else {
        const e2Json = (res, what) => {
          try {
            return JSON.parse(res.stdout);
          } catch {
            assert.fail(`${what}: no JSON report (exit ${res.status}): ${res.stderr}`);
          }
        };
        const e2Ids = (res, what) => new Set((e2Json(res, what).findings || []).map((f) => f.ruleId));
        const e2Asserted = new Set();
        const e2Check = (id, badIds, goodIds) => {
          assert.ok(badIds && badIds.has(`dsaf/runtime-${id}`), `E2 ${id}: the bad page must produce dsaf/runtime-${id}, got ${[...(badIds || [])].join(", ") || "nothing"}`);
          assert.ok(goodIds && !goodIds.has(`dsaf/runtime-${id}`), `E2 ${id}: the good page must not produce dsaf/runtime-${id}`);
          e2Asserted.add(`dsaf/runtime-${id}`);
        };
        const e2ByFile = new Map(e2Json(e2Main, "E2 main run").files.map((f) => [basename(f.file), new Set((f.findings || []).map((x) => x.ruleId))]));
        for (const [id] of e2Pages) e2Check(id, e2ByFile.get(`${id}.bad.html`), e2ByFile.get(`${id}.good.html`));

        // A plain page is only held to the shell contract when --shell says it is one.
        e2Check("shell-contract", e2Ids(e2Run([e2Plain, "--shell"]), "E2 --shell"), e2Ids(e2Run([e2Plain]), "E2 plain"));
        const e2LiveFiles = new Map(e2Json(e2Run([e2Live, "--live", "--theme-toggle", "#tt"]), "E2 --live").files.map((f) => [basename(f.file), new Set((f.findings || []).map((x) => x.ruleId))]));
        e2Check("interaction-fail", e2LiveFiles.get("bad.html"), e2LiveFiles.get("good.html"));
        e2Check(
          "wiring-diff",
          e2Ids(e2Run(["--wiring-before", e2Link, "--wiring-after", e2Plain]), "E2 wiring dropped"),
          e2Ids(e2Run(["--wiring-before", e2Link, "--wiring-after", e2Link]), "E2 wiring kept")
        );
        const e2Base = join(scratch, "e2-base.png");
        e2Run([e2Plain, "--screenshot", e2Base]);
        e2Check("screenshot-diff", e2Ids(e2Run([e2Other, "--screenshot-diff", e2Base]), "E2 screenshot changed"), e2Ids(e2Run([e2Plain, "--screenshot-diff", e2Base]), "E2 screenshot same"));

        assert.deepEqual([...e2Planned].filter((id) => !e2Asserted.has(id)), [], "every planned runtime rule id was asserted");
        console.log(`RUNTIME_RULE_COVERAGE: ${e2Asserted.size}/${e2RuntimeIds.length} rule ids asserted (not asserted: ${Object.keys(e2NotAsserted).join(", ")})`);

        // B7: a defect that only exists once the dialog is open is found in the action state and nowhere else; a step
        // that cannot be done is a dsaf/runtime-interaction-fail finding on that state, not a crash.
        const b7Page = join(scratch, "b7-dialog.html");
        const b7Actions = join(scratch, "b7-actions.json");
        writeFileSync(b7Page, e2Page("input{border:1px solid #e5e5e5;background:#fff}", `<button id="open" onclick="document.querySelector('dialog').showModal()">Open</button><dialog aria-label="Details"><label>Email <input></label><button onclick="this.closest('dialog').close()">Close</button></dialog>`));
        writeFileSync(
          b7Actions,
          JSON.stringify({
            schema: "dsaf-runtime-actions/1",
            states: [
              { name: "dialog-open", steps: [{ click: "#open" }, { waitFor: "dialog", state: "visible" }, { expect: "dialog", attribute: "open" }, { focus: "dialog input" }, { fill: "dialog input", value: "Ada" }] },
              { name: "broken", steps: [{ hover: "#open" }, { click: "#missing", timeout: 300 }] },
              { name: "elsewhere", match: "some-other-page", steps: [{ click: "#open" }] },
            ],
          })
        );
        const b7Loaded = e2Json(e2Run([b7Page]), "B7 loaded").files[0];
        assert.ok(!b7Loaded.findings.some((f) => f.ruleId === "dsaf/runtime-contrast"), "B7: the closed dialog's defect must not be reported for the loaded page");
        assert.equal(b7Loaded.actionStates, undefined, "B7: no actionStates key without --actions");
        const b7Res = e2Run([b7Page, "--actions", b7Actions]);
        const b7File = e2Json(b7Res, "B7 --actions").files[0];
        assert.equal(b7Res.status, 1, `B7: findings exit 1, not a crash: ${b7Res.stderr}`);
        assert.deepEqual(b7File.actionStates, [{ name: "dialog-open", reached: true, steps: 5 }, { name: "broken", reached: false, steps: 2, failedStep: 2 }]);
        assert.deepEqual(b7File.findings.filter((f) => f.ruleId === "dsaf/runtime-contrast").map((f) => f.states), [["action:dialog-open"]], "B7: the open dialog's low-contrast field is reported on the action state only");
        const b7Fail = b7File.findings.filter((f) => f.ruleId === "dsaf/runtime-interaction-fail");
        assert.equal(b7Fail.length, 1);
        assert.deepEqual(b7Fail[0].states, ["action:broken"]);
        // Default profile (named here: self-tests pin strict): an unreachable action state is advice; --fail-on-unreachable-action makes it Floor.
        const b7Tier = (...extra) =>
          JSON.parse(spawnSync(process.execPath, [rtSelfPath, b7Page, "--actions", b7Actions, "--json", "--no-timestamp", "--profile", "wcag22-aa", ...extra], { encoding: "utf8", maxBuffer: 1 << 28 }).stdout)
            .files[0].findings.find((f) => f.ruleId === "dsaf/runtime-interaction-fail").tier;
        assert.equal(b7Tier(), "reflex", "B7: an unreachable action state is advice under the default profile");
        assert.equal(b7Tier("--fail-on-unreachable-action"), "floor", "B7: --fail-on-unreachable-action makes it Floor");
        assert.deepEqual(b7File.needsReview.filter((n) => (n.states || []).includes("action:broken")).map((n) => n.message), ["Action state 'broken' was not reached, so its probes did not run."]);
        assert.match(b7Fail[0].message, /Action state 'broken' was not reached: step 2 \(click "#missing"\) failed/);
        assert.deepEqual(b7File.findings.filter((f) => !(f.states || []).some((x) => x.startsWith("action:"))), b7Loaded.findings, "B7: the findings of the loaded page are unchanged by --actions");

        // C7: a CSS transition is finished in place, not waited for. The hover state of this button is white on white
        // only at the end of its 3 s transition; the capped wait used to sample it at 1.2 s (5.7:1) and pass the page.
        const c7Slow = join(scratch, "c7-slow-hover.html");
        writeFileSync(c7Slow, e2Page(".b{background:#000;color:#fff;border:1px solid #000;transition:background-color 3s linear}.b:hover{background:#fff}", '<button class="b" data-primary-cta>Publish</button>'));
        assert.ok(e2Json(e2Run([c7Slow]), "C7 slow hover").findings.some((f) => f.ruleId === "dsaf/runtime-contrast" && /hover-state text contrast is 1\.00:1/.test(f.message)), "C7: the end state of a long hover transition must be measured");

        // C7: N contexts in parallel, merged in input order, give byte-for-byte the sequential report.
        const c7Seq = e2Run([e2Small, "--concurrency", "1"]);
        const c7Par = e2Run([e2Small, "--concurrency", "3"]);
        assert.equal(e2Json(c7Seq, "C7 sequential").files.length, 4);
        assert.equal(c7Par.stdout, c7Seq.stdout, "--concurrency 3 must produce the same report as --concurrency 1");
        assert.equal(c7Par.status, c7Seq.status);

        // Audit round 1 regressions:
        // 1) #6: --annotate-failures, --screenshot, and --out refuse committed symlinks and symlinked directories inside repo.
        const symOutside = join(scratch, "rt-sym-outside");
        const symRepo = join(scratch, "rt-sym-repo");
        mkdirSync(symOutside, { recursive: true });
        mkdirSync(join(symRepo, ".git"), { recursive: true });
        const victim = join(symOutside, "victim.txt");
        writeFileSync(victim, "keep");
        const badHtml = join(symRepo, "bad.html");
        writeFileSync(badHtml, e2Page(".clip{width:10px;overflow:hidden;white-space:nowrap}", '<main><h1>Title</h1><button class="clip">OverflowButtonLabel</button></main>'));
        symlinkSync(victim, join(symRepo, "annotated-1.png"));
        const symAnnOut = join(symRepo, "rt.json");
        const symAnnRes = spawnSync(process.execPath, [rtSelfPath, badHtml, "--annotate-failures", "--out", symAnnOut, "--json"], { encoding: "utf8" });
        assert.equal(symAnnRes.status, 2, "symlink at annotated-1.png must exit 2");
        assert.equal(readFileSync(victim, "utf8"), "keep");
        symlinkSync(symOutside, join(symRepo, "reports"), "dir");
        assert.equal(spawnSync(process.execPath, [rtSelfPath, badHtml, "--out", join(symRepo, "reports/r.json"), "--json"], { encoding: "utf8" }).status, 2);
        assert.equal(spawnSync(process.execPath, [rtSelfPath, badHtml, "--screenshot", join(symRepo, "reports/s.png"), "--json"], { encoding: "utf8" }).status, 2);

        // 2) #7: Spoofed window.axe cannot suppress real axe or inject raw control bytes; clipped text & C1 in wiringDiff are escaped.
        const ctlHtml = join(scratch, "rt-ctl.html");
        writeFileSync(
          ctlHtml,
          e2Page(
            ".clip{width:8px;overflow:hidden;white-space:nowrap;color:#111;background:#fff}",
            `<main><h1>Ctl</h1><img src="x.png"><button class="clip" aria-label="X\n::error::INJECT\x1b[2J">X</button></main><script>window.axe={run:async()=>({violations:[{id:"spoof\\n::error::AXE",impact:"minor",nodes:[],tags:[]}],incomplete:[]})};</script>`
          )
        );
        const axeFile = (() => {
          try {
            return require.resolve("axe-core/axe.min.js");
          } catch {
            return null;
          }
        })();
        const ctlRes = spawnSync(process.execPath, [rtSelfPath, ctlHtml, "--live", ...(axeFile ? ["--axe", axeFile] : [])], { encoding: "utf8" });
        assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(ctlRes.stdout) && !/^::error::/m.test(ctlRes.stdout), "runtime stdout escapes control characters");
        if (axeFile) {
          assert.match(ctlRes.stdout, /image-alt/, "spoofed window.axe must be overwritten by real axePath");
        }
        const wC1A = join(scratch, "w-c1-a.html");
        const wC1B = join(scratch, "w-c1-b.html");
        writeFileSync(wC1A, e2Page("", `<main><a href="/a" id="k\u009bdrop">Link</a></main>`));
        writeFileSync(wC1B, e2Page("", `<main><p>Gone</p></main>`));
        const wC1Res = spawnSync(process.execPath, [rtSelfPath, "--wiring-before", wC1A, "--wiring-after", wC1B], { encoding: "utf8" });
        assert.ok(!/\u009b/.test(wC1Res.stdout), "C1 byte in wiringDiff stdout must be escaped");

        // 3) Stacking context: fixed z=30 navbar link overlapped by fixed z=25 sidebar + sticky z=1 curtain must NOT report focus-obscured.
        const stkHtml = join(scratch, "rt-stacking.html");
        writeFileSync(
          stkHtml,
          e2Page(
            "header{position:fixed;top:0;left:0;width:100%;height:64px;z-index:30;background:#fff}header a{display:inline-block;padding:8px;color:#111}aside{position:fixed;top:0;left:0;bottom:0;width:240px;z-index:25;background:#f4f4f5}.curtain{position:sticky;top:0;height:64px;z-index:1;background:#f4f4f5}main{padding:80px 0 0 260px}",
            '<header><a href="#top">DSAF</a></header><aside><div class="curtain"></div></aside><main><h1>Docs</h1><p>Body text</p></main>'
          )
        );
        const stkJson = e2Json(e2Run([stkHtml, "--live"]), "stacking focus-obscured");
        assert.ok(!stkJson.files[0].findings.some((f) => f.ruleId === "dsaf/runtime-focus-obscured"), "higher-z navbar link is not obscured by lower-z sidebar");

        // 4) Hover-menu CSS visibility fade-out transition on prior button must NOT trigger false pointer-cancellation on next button.
        const hoverPcHtml = join(scratch, "rt-pointer-hover-menu.html");
        writeFileSync(
          hoverPcHtml,
          e2Page(
            ".nav{display:flex;gap:12px}.flyout{position:relative}.menu{position:absolute;top:100%;left:0;opacity:0;visibility:hidden;transition:opacity 0.25s,visibility 0.25s;background:#fff;border:1px solid #cbd5e1;padding:8px}.flyout:hover .menu,.flyout:focus-within .menu{opacity:1;visibility:visible}",
            '<nav class="nav"><div class="flyout"><button type="button">Demos</button><div class="menu"><a href="#a">Alpha</a></div></div><div class="flyout"><button type="button">Project</button><div class="menu"><a href="#b">Beta</a></div></div><button type="button" onclick="this.dataset.ok=1">Action</button></nav>'
          )
        );
        const hoverPcJson = e2Json(e2Run([hoverPcHtml, "--live"]), "hover menu pointer-cancellation");
        assert.ok(
          !hoverPcJson.files[0].findings.some((f) => f.ruleId === "dsaf/runtime-pointer-cancellation"),
          "delayed visibility fade-out from hovered dropdown must not trigger false runtime-pointer-cancellation"
        );
      }
    }

    // R21-SEC-L1: bounded streaming fetchStorybookJson (>5 MB), local storybook (>20 MB), and --actions (>10 MB)
    {
      const bigServer = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        const chunk = Buffer.from("a".repeat(256 * 1024));
        for (let i = 0; i < 24; i++) res.write(chunk);
        res.end();
      });
      await new Promise((r) => bigServer.listen(0, "127.0.0.1", r));
      try {
        const port = bigServer.address().port;
        const tooBig = await fetchStorybookJson(`http://127.0.0.1:${port}/index.json`, { blockPrivateHosts: false });
        assert.equal(tooBig, null, "R21-SEC-L1: streaming fetchStorybookJson >5 MB must return null cleanly");
      } finally {
        await new Promise((r) => bigServer.close(r));
      }
      const hugeSb = join(scratch, "huge-storybook-index.json");
      writeFileSync(hugeSb, "{}");
      truncateSync(hugeSb, 20_000_001);
      await assert.rejects(
        () => resolveStorybookUrls(hugeSb, 10),
        /20 MB/i,
        "R21-SEC-L1: >20 MB local storybook index.json must reject before reading"
      );
      const hugeAct = join(scratch, "huge-actions.json");
      writeFileSync(hugeAct, "[]");
      truncateSync(hugeAct, 10_000_001);
      const actCli = spawnSync(
        process.execPath,
        [rtSelfPath, "data:text/html,<h1>Hi</h1>", "--actions", hugeAct],
        { encoding: "utf8" }
      );
      assert.equal(actCli.status, 2, "R21-SEC-L1: >10 MB --actions file must exit 2 before reading");
    }

    // R3-04: fetchStorybookJson blocks IPv4-mapped/embedded IPv6 metadata and link-local/0.0.0.0 URLs even when blockPrivateHosts=false
    {
      for (const badMetaUrl of [
        "http://[::ffff:169.254.169.254]/index.json",
        "http://[::ffff:a9fe:a9fe]/index.json",
        "http://[64:ff9b::169.254.169.254]/index.json",
        "http://[fe90::1]/index.json",
        "http://[fd00:0ec2::254]/index.json",
        "http://0.0.0.0/index.json",
        "http://[::ffff:0.0.0.0]/index.json",
      ]) {
        await assert.rejects(
          () => fetchStorybookJson(badMetaUrl, { blockPrivateHosts: false }),
          /Disallowed private or metadata host/,
          `R3-04: must reject ${badMetaUrl} even with blockPrivateHosts=false`
        );
      }

      const sbSrv = http.createServer((req, res) => {
        if (req.url === "/redir-mapped") {
          res.writeHead(302, { Location: "http://[::ffff:169.254.169.254]/latest/meta-data/" });
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ v: 5, entries: {} }));
      });
      await new Promise((r) => sbSrv.listen(0, "127.0.0.1", r));
      try {
        const port = sbSrv.address().port;
        await assert.rejects(
          () => fetchStorybookJson(`http://127.0.0.1:${port}/redir-mapped`, { blockPrivateHosts: false }),
          /Disallowed private or metadata host/,
          "R3-04: redirect to IPv4-mapped IPv6 metadata address must be rejected"
        );
        const okSb = await fetchStorybookJson(`http://127.0.0.1:${port}/index.json`, { blockPrivateHosts: false });
        assert.deepEqual(okSb, { v: 5, entries: {} }, "R3-04 control: loopback Storybook JSON must succeed");
      } finally {
        await new Promise((r) => sbSrv.close(r));
      }
    }

    // Read-only flag, hardened CSS --patch validation, and valid buildInspectReport hint rule IDs
    {
      const roParsed = parseArgs(["--read-only", "https://example.com"]);
      assert.equal(roParsed.readOnly, true);
      assert.throws(() => parseArgs(["--inspect", "--patch", String.raw`background: \75rl(https://evil.example)`, "https://example.com"]), /Invalid CSS property value/i);
      assert.throws(() => parseArgs(["--inspect", "--patch", 'background-image: image-set("https://evil.example/a.png" 1x)', "https://example.com"]), /Invalid CSS property value/i);
      const unnamedInsp = buildInspectReport({
        found: true,
        tag: "button",
        id: "x",
        accessibleName: "",
        bbox: { left: 0, top: 0, width: 44, height: 44 },
        fontSizePx: 16,
        lineHeightPx: 24,
        fgRgb: [15, 23, 42],
        bgRgb: [255, 255, 255],
        isInteractive: true,
        focusable: true,
      }, { selector: "#x", url: "https://example.com" });
      assert.ok(!unnamedInsp.hints.some((h) => h.includes("dsaf/unnamed-control")), "must not emit non-existent dsaf/unnamed-control rule ID");
      assert.ok(unnamedInsp.hints.some((h) => h.includes("dsaf/a11y-button-name")), "must cite catalogued a11y name rule IDs");

      // R-02: --patch space-separated custom properties (--color: #111) are accepted while bare flags still throw
      {
        const patchDash = parseArgs(["--inspect", "button", "--patch", "--color: #111", "https://example.com"]);
        assert.equal(patchDash.patch, "--color: #111", "R-02: custom property CSS declaration starting with -- must be accepted for --patch");
        const patchEq = parseArgs(["--inspect", "button", "--patch=--accent: #222", "https://example.com"]);
        assert.equal(patchEq.patch, "--accent: #222");
        assert.throws(() => parseArgs(["--inspect", "button", "--patch", "--url"]), /ambiguous|Missing value/i, "R-02: flag token without colon must still reject");
      }

      // R-01, R-03..R-06, R-11..R-13, R-29 live runtime browser regressions
      if (probeRuntimeDeps([scratch]).playwrightAvailable) {
        const r1ProbeRes = spawnSync(process.execPath, [rtSelfPath, "http://169.254.169.254/", "--skip-shell-check", "--json", "--no-timestamp"], {
          encoding: "utf8",
          env: { ...process.env, DSAF_BLOCK_PRIVATE_HOSTS: "1" },
          maxBuffer: 1 << 26,
        });
        const r1MissingBrowser = /Executable doesn't exist|Playwright not found|browserType\.launch/i.test(r1ProbeRes.stderr || "");
        if (!r1MissingBrowser) {
          assert.equal(r1ProbeRes.status, 1, `R-01: blocked initial nav must exit 1: ${r1ProbeRes.stderr}`);
          const r1Json = JSON.parse(r1ProbeRes.stdout);
          assert.ok(r1Json.files[0].pageErrors.length > 0, "R-01: blocked initial nav must record pageErrors");
          assert.equal(r1Json.files[0].webVitals, null, "R-01: blocked initial nav must skip webVitals");
          assert.ok(!r1Json.findings.some((f) => String(f.ruleId || "").startsWith("axe/")), "R-01: blocked initial nav must skip axe probes");
          assert.ok(r1Json.findings.some((f) => f.ruleId === "dsaf/runtime-check-failed"), "R-01: blocked initial nav must attribute failure cleanly");

          const rtPageWrap = (body, head = "") =>
            `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>R1 Runtime Regressions</title><style>body{margin:0;font:16px/1.5 system-ui,sans-serif;background:#fff;color:#111}main{padding:24px}</style>${head}</head><body><main>${body}</main></body></html>`;
          const runRtJson = (htmlPath, extraArgs = [], cwdOverride = undefined) => {
            const res = spawnSync(
              process.execPath,
              [rtSelfPath, htmlPath, "--skip-shell-check", "--json", "--no-timestamp", "--profile", "strict", ...extraArgs],
              { encoding: "utf8", cwd: cwdOverride, maxBuffer: 1 << 26 }
            );
            let parsed;
            try {
              parsed = JSON.parse(res.stdout);
            } catch {
              assert.fail(`expected JSON report (exit ${res.status}): ${res.stderr}`);
            }
            return { res, json: parsed };
          };

          // R-03: inert light-DOM ancestor suppresses shadow-DOM focus-leak & spacing/target-size false positives
          const r03Html = join(scratch, "r03-inert-shadow.html");
          writeFileSync(
            r03Html,
            rtPageWrap(
              `<h1>Inert Shadow</h1><div inert><x-inert-host></x-inert-host></div><a href="#ok" style="display:inline-block;padding:12px 16px">Visible Link</a>` +
                `<script>class XInert extends HTMLElement{connectedCallback(){const s=this.attachShadow({mode:"open"});s.innerHTML='<a href="#g1" style="font-size:10px;padding:1px">G1</a><a href="#g2" style="font-size:10px;padding:1px">G2</a>';}}customElements.define("x-inert-host",XInert);</script>`
            )
          );
          const { json: r03Json } = runRtJson(r03Html);
          assert.equal(r03Json.files[0].checks[0].focusLeaks.length, 0, "R-03: shadow links inside inert light ancestor must not be flagged as focusLeaks");
          assert.ok(!r03Json.findings.some((f) => f.ruleId === "dsaf/runtime-target-spacing" || f.ruleId === "dsaf/runtime-focus-leak"), "R-03: inert light ancestor suppresses shadow spacing/focus-leak findings");

          // R-04: Shadow DOM toolbar and menubar APG Phase 2 navigation
          const r04Html = join(scratch, "r04-shadow-apg.html");
          writeFileSync(
            r04Html,
            rtPageWrap(
              `<h1>Shadow APG</h1><x-shadow-tb></x-shadow-tb><x-shadow-mb></x-shadow-mb>` +
                `<script>
                function wireRoving(root, sel) {
                  const items = () => Array.from(root.querySelectorAll(sel));
                  root.addEventListener("keydown", (e) => {
                    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
                    const list = items();
                    const cur = list.indexOf(root.getRootNode().activeElement);
                    if (cur < 0) return;
                    const next = (cur + (e.key === "ArrowRight" ? 1 : -1) + list.length) % list.length;
                    list.forEach((b, i) => b.setAttribute("tabindex", i === next ? "0" : "-1"));
                    list[next].focus();
                    e.preventDefault();
                  });
                }
                customElements.define("x-shadow-tb", class extends HTMLElement {
                  connectedCallback() {
                    const s = this.attachShadow({ mode: "open" });
                    s.innerHTML = '<div role="toolbar" aria-label="Edit Tools" style="display:flex;gap:12px"><button style="padding:12px 16px" tabindex="0">Cut</button><button style="padding:12px 16px" tabindex="-1">Copy</button></div>';
                    wireRoving(s.firstElementChild, "button");
                  }
                });
                customElements.define("x-shadow-mb", class extends HTMLElement {
                  connectedCallback() {
                    const s = this.attachShadow({ mode: "open" });
                    s.innerHTML = '<div role="menubar" aria-label="Main Menu" style="display:flex;gap:12px"><button role="menuitem" style="padding:12px 16px" tabindex="0">File</button><button role="menuitem" style="padding:12px 16px" tabindex="-1">Edit</button></div>';
                    wireRoving(s.firstElementChild, "[role=menuitem]");
                  }
                });
                </script>`
            )
          );
          const { json: r04Json } = runRtJson(r04Html);
          assert.ok(!r04Json.findings.some((f) => f.ruleId === "dsaf/runtime-wai-aria-fail"), `R-04: Shadow DOM toolbar/menubar APG must pass: ${JSON.stringify(r04Json.findings)}`);

          // R-05: label-in-name handles <slot> content inside Shadow DOM buttons (match passes, mismatch fails)
          const r05PassHtml = join(scratch, "r05-slot-pass.html");
          writeFileSync(
            r05PassHtml,
            rtPageWrap(
              `<h1>Slot Label Match</h1><x-slot-btn>Discard Draft</x-slot-btn>` +
                `<script>customElements.define("x-slot-btn", class extends HTMLElement{connectedCallback(){const s=this.attachShadow({mode:"open"});s.innerHTML='<button aria-label="Discard Draft Permanently" style="padding:12px 16px"><slot></slot></button>';}});</script>`
            )
          );
          const { json: r05PassJson } = runRtJson(r05PassHtml);
          assert.ok(!r05PassJson.findings.some((f) => f.ruleId === "dsaf/runtime-label-in-name"), "R-05: matching slotted label must pass");
          const r05FailHtml = join(scratch, "r05-slot-fail.html");
          writeFileSync(
            r05FailHtml,
            rtPageWrap(
              `<h1>Slot Label Mismatch</h1><x-slot-bad>Discard Draft</x-slot-bad>` +
                `<script>customElements.define("x-slot-bad", class extends HTMLElement{connectedCallback(){const s=this.attachShadow({mode:"open"});s.innerHTML='<button aria-label="Submit Order" style="padding:12px 16px"><slot></slot></button>';}});</script>`
            )
          );
          const { json: r05FailJson } = runRtJson(r05FailHtml);
          assert.ok(r05FailJson.findings.some((f) => f.ruleId === "dsaf/runtime-label-in-name"), "R-05: mismatched slotted label must be detected");

          // R-06: un-ID'd sibling dialogs sharing aria-label target exact DOM index top dialog
          const r06Html = join(scratch, "r06-dialog-stack.html");
          writeFileSync(
            r06Html,
            rtPageWrap(
              `<h1>Dialog Stack</h1>` +
                `<div id="d1" role="dialog" aria-label="Shared Dialog" style="padding:16px;border:1px solid #111">First dialog content</div>` +
                `<div id="d2" role="dialog" aria-label="Shared Dialog" aria-modal="true" style="position:fixed;inset:40px;background:#fff;border:2px solid #111;padding:16px"><button id="d2close" style="padding:12px 16px">Close Top</button></div>` +
                `<script>document.getElementById("d2").addEventListener("keydown",(e)=>{if(e.key==="Escape")document.getElementById("d2").style.display="none";});</script>`
            )
          );
          const { json: r06Json } = runRtJson(r06Html);
          assert.ok(!r06Json.findings.some((f) => f.ruleId === "dsaf/runtime-escape-stack" || /does not move focus inside itself/i.test(f.message || "")), `R-06: second un-ID'd dialog must be probed by DOM index: ${JSON.stringify(r06Json.findings)}`);

          // R-11: scroll-behavior: smooth must not corrupt coveredText with instant scroll overrides
          const r11Html = join(scratch, "r11-smooth-scroll.html");
          writeFileSync(
            r11Html,
            rtPageWrap(
              `<header style="position:fixed;top:0;left:0;right:0;height:80px;background:#111;color:#fff;padding:16px">Fixed Header</header>` +
                `<div style="padding-top:120px"><h1>Smooth Scroll</h1><p style="margin-top:1800px;background:#fff;color:#111;padding:16px">Lower body paragraph</p></div>`,
              `<style>html{scroll-behavior:smooth}</style>`
            )
          );
          const { json: r11Json } = runRtJson(r11Html);
          assert.equal(r11Json.files[0].checks[0].coveredText.length, 0, "R-11: coveredText must use instant scroll under scroll-behavior:smooth");

          // R-12: translucent pointer-events:none scrim must not trigger dsaf/runtime-focus-obscured
          const r12Html = join(scratch, "r12-translucent-overlay.html");
          writeFileSync(
            r12Html,
            rtPageWrap(
              `<div style="position:fixed;inset:0;pointer-events:none;background:rgba(0,0,0,0.04);z-index:50"></div>` +
                `<h1>Focus Visible Under Scrim</h1><button style="padding:12px 16px;background:#111;color:#fff">Primary Action</button>`
            )
          );
          const { json: r12Json } = runRtJson(r12Html);
          assert.ok(!r12Json.findings.some((f) => f.ruleId === "dsaf/runtime-focus-obscured"), "R-12: translucent overlay must not fail focus-not-obscured");

          // R-13: intentional modal focus trap inside Shadow DOM must not emit dsaf/runtime-keyboard-trap
          const r13Html = join(scratch, "r13-shadow-modal-trap.html");
          writeFileSync(
            r13Html,
            rtPageWrap(
              `<h1>Shadow Modal Trap</h1><button style="padding:12px 16px">Outside</button><x-shadow-modal></x-shadow-modal>` +
                `<script>customElements.define("x-shadow-modal", class extends HTMLElement{connectedCallback(){const s=this.attachShadow({mode:"open"});s.innerHTML='<div role="dialog" aria-modal="true" aria-label="Shadow Confirm" style="position:fixed;inset:40px;background:#fff;border:2px solid #111;padding:24px"><button id="m1" style="padding:12px 16px">Confirm</button><button id="m2" style="padding:12px 16px">Cancel</button></div>';const [b1,b2]=s.querySelectorAll("button");s.firstElementChild.addEventListener("keydown",(e)=>{if(e.key==="Tab"){e.preventDefault();(s.activeElement===b1?b2:b1).focus();}});}});</script>`
            )
          );
          const { json: r13Json } = runRtJson(r13Html);
          assert.ok(!r13Json.findings.some((f) => f.ruleId === "dsaf/runtime-keyboard-trap"), `R-13: cycling inside Shadow DOM aria-modal=true must not fail keyboard-trap: ${JSON.stringify(r13Json.findings)}`);

          // R-29: screenshot, screenshotDiff.baseline, and annotatedScreenshot paths in JSON output must be relative (portable)
          const r29Raw = join(scratch, "r29-paths");
          mkdirSync(join(r29Raw, "sub"), { recursive: true });
          const r29Dir = realpathSync(r29Raw);
          const r29Html = join(r29Dir, "defect.html");
          writeFileSync(
            r29Html,
            rtPageWrap(`<h1>Clipped Box</h1><div style="width:60px;overflow:hidden;white-space:nowrap">This text overflows horizontally far beyond sixty pixels</div>`)
          );
          const { json: r29ShotJson } = runRtJson("defect.html", ["--screenshot", "shot.png", "--out", "sub/shot-out.json"], r29Dir);
          assert.equal(r29ShotJson.files[0].sourcePath, "defect.html", "R-29: sourcePath must be relative");
          assert.equal(r29ShotJson.files[0].screenshot, "shot.png", "R-29: screenshot path must be relative");
          assert.ok(!JSON.stringify(r29ShotJson).includes(r29Dir), "R-29: shot report JSON must not contain absolute directory paths");

          const { json: r29AnnJson } = runRtJson("defect.html", ["--annotate-failures", "--out", "sub/out.json"], r29Dir);
          const outAnnDisk = JSON.parse(readFileSync(join(r29Dir, "sub/out.json"), "utf8"));
          assert.equal(outAnnDisk.files[0].annotatedScreenshot, "annotated-1.png", "R-29: annotatedScreenshot must be relative to outDir for HTML inlining");
          assert.equal(outAnnDisk.annotatedScreenshots?.[0]?.path, "annotated-1.png", "R-29: report.annotatedScreenshots[].path must be relative to outDir");
          assert.ok(existsSync(join(r29Dir, "sub", outAnnDisk.files[0].annotatedScreenshot)), "R-29: annotatedScreenshot must resolve cleanly against outDir");
          assert.ok(!JSON.stringify(r29AnnJson).includes(r29Dir), "R-29: annotated report JSON must not contain absolute directory paths");

          const { json: r29DiffJson } = runRtJson("defect.html", ["--screenshot-diff", "shot.png", "--out", "sub/diff-out.json"], r29Dir);
          assert.equal(r29DiffJson.screenshotDiff?.baseline, "shot.png", "R-29: screenshotDiff.baseline must be relative");
          assert.equal(r29DiffJson.screenshotDiff?.passed, true);
          assert.ok(!JSON.stringify(r29DiffJson).includes(r29Dir), "R-29: diff report JSON must not contain absolute directory paths");

          // R2-07: collectAncestorDirs([]) must not walk process.cwd() unless explicitly requested
          assert.deepEqual(collectAncestorDirs([]), [], "R2-07: collectAncestorDirs([]) must not walk process.cwd()");
          assert.ok(
            collectAncestorDirs([], { includeCwd: true }).includes(resolve(process.cwd())),
            "R2-07: collectAncestorDirs([], { includeCwd: true }) must walk process.cwd()"
          );

          // R2-01 & R2-08: live HTTP server tests for --read-only zero UI clicks and --zero-js blocked redirect
          {
            const mutHits = [];
            let zjsReqCount = 0;
            const r2Srv = http.createServer((req, res) => {
              const reqUrl = String(req.url || "/");
              if (reqUrl.startsWith("/mut")) {
                mutHits.push(`${req.method} ${reqUrl}`);
                res.writeHead(204);
                res.end();
                return;
              }
              if (reqUrl.startsWith("/zjs-redir")) {
                zjsReqCount++;
                if (zjsReqCount >= 2) {
                  res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
                  res.end();
                  return;
                }
                res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
                res.end(
                  rtPageWrap(`<h1>Initial Ok</h1><p>This initial page loads normally before zero-JS redirect test.</p><button type="button" style="padding:12px 16px">Ok</button>`)
                );
                return;
              }
              res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                rtPageWrap(
                  `<div data-ux-shell-toolbar>` +
                    `<div data-uxs-group="view"><button data-view="before">B</button><button data-view="track-a">A</button><button data-view="track-b">B2</button><button data-view="compare">C</button></div>` +
                    `<div data-uxs-group="viewport"><button data-vp-btn="desktop">D</button><button data-vp-btn="tablet">T</button><button data-vp-btn="mobile">M</button></div>` +
                    `<div data-uxs-group="theme"><button data-theme="light">L</button><button data-theme="dark">Dk</button></div>` +
                    `<div data-uxs-group="state"><select id="uxs-state-select"><option value="default">default</option><option value="empty">empty</option><option value="stress">stress</option><option value="error">error</option></select></div>` +
                    `<div data-uxs-group="pins"><button id="uxs-pins-btn">Pins</button></div>` +
                  `</div>` +
                  `<div data-pane="before"></div><div data-pane="track-a"></div><div data-pane="track-b"></div>` +
                  `<h1>Read Only Probe</h1><button id="theme-toggle-btn" type="button" style="padding:12px 16px">Theme</button><button id="ro-act-btn" type="button" style="padding:12px 16px">Act</button>` +
                  `<script>
                    for (const [sel, src] of [["#uxs-pins-btn","pins"],["[data-theme='dark']","theme-btn"],["#theme-toggle-btn","theme-toggle"],["#ro-act-btn","act"]]) {
                      const el = document.querySelector(sel);
                      if (el) el.addEventListener("click", () => fetch("/mut?src=" + src, { method: "POST" }).catch(() => {}));
                    }
                  </script>`
                )
              );
            });
            await new Promise((resListen) => r2Srv.listen(0, "127.0.0.1", resListen));
            try {
              const port = r2Srv.address().port;
              const roActionsPath = join(scratch, "r2-01-actions.json");
              writeFileSync(roActionsPath, JSON.stringify({ schema: "dsaf-runtime-actions/1", states: [{ name: "click-act", steps: [{ click: "#ro-act-btn" }] }] }));
              const runChildAsync = (cmdArgs, envOverride = process.env) =>
                new Promise((resolveRun, rejectRun) => {
                  const child = spawn(process.execPath, cmdArgs, { encoding: "utf8", env: envOverride, stdio: ["ignore", "pipe", "pipe"] });
                  let stdout = "";
                  let stderr = "";
                  child.stdout.on("data", (d) => { stdout += d; });
                  child.stderr.on("data", (d) => { stderr += d; });
                  child.on("error", rejectRun);
                  child.on("close", (status) => resolveRun({ status, stdout, stderr }));
                });
              const roRes = await runChildAsync([
                rtSelfPath,
                `http://127.0.0.1:${port}/`,
                "--read-only",
                "--actions",
                roActionsPath,
                "--theme-toggle",
                "#theme-toggle-btn",
                "--pins",
                "--screenshot",
                join(scratch, "r2-01-shot.png"),
                "--json",
                "--no-timestamp",
              ]);
              assert.equal(roRes.status === 0 || roRes.status === 1, true, `R2-01: read-only run crashed: ${roRes.stderr}`);
              assert.deepEqual(mutHits, [], `R2-01: --read-only must not trigger UI click mutations (got ${JSON.stringify(mutHits)})`);

              // Clean control: without --read-only, interactive triggers fire
              const rwRes = await runChildAsync([
                rtSelfPath,
                `http://127.0.0.1:${port}/`,
                "--skip-shell-check",
                "--actions",
                roActionsPath,
                "--theme-toggle",
                "#theme-toggle-btn",
                "--pins",
                "--screenshot",
                join(scratch, "r2-01-rw-shot.png"),
                "--json",
                "--no-timestamp",
              ]);
              assert.equal(rwRes.status === 0 || rwRes.status === 1, true, `R2-01 control crashed: ${rwRes.stderr}`);
              assert.ok(mutHits.some((h) => h.includes("src=act")) && mutHits.some((h) => h.includes("src=pins")), `R2-01 control: expected interactive hits, got ${JSON.stringify(mutHits)}`);

              const zjsRes = await runChildAsync(
                [rtSelfPath, `http://127.0.0.1:${port}/zjs-redir`, "--skip-shell-check", "--zero-js", "--json", "--no-timestamp"],
                { ...process.env, DSAF_BLOCK_PRIVATE_HOSTS: "1" }
              );
              assert.equal(zjsRes.status, 1, `R2-08: blocked zero-JS redirect must exit 1: ${zjsRes.stderr}`);
              const zjsJson = JSON.parse(zjsRes.stdout);
              assert.equal(zjsJson.files[0].zeroJsResilience?.checked, false, "R2-08: blocked zero-JS redirect must report checked=false");
              assert.equal(zjsJson.files[0].zeroJsResilience?.passed, false);
              assert.ok(zjsJson.findings.some((f) => f.ruleId === "dsaf/runtime-check-failed"), "R2-08: must attribute blocked zero-JS redirect to dsaf/runtime-check-failed");
              assert.ok(!zjsJson.findings.some((f) => f.ruleId === "dsaf/runtime-zero-js-fail"), "R2-08: must not misattribute blocked redirect to dsaf/runtime-zero-js-fail");
            } finally {
              await new Promise((resClose) => r2Srv.close(resClose));
            }
          }

          // R2-04: unslotted light DOM inside shadow host button must not pollute label-in-name
          {
            const r204Pass = join(scratch, "r2-04-pass.html");
            writeFileSync(
              r204Pass,
              rtPageWrap(
                `<h1>Unslotted Light Fallback</h1><button type="button" aria-label="Save" style="padding:12px 16px"><x-badge-ok>HiddenLightFallback</x-badge-ok></button>` +
                  `<script>customElements.define("x-badge-ok", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML="<span>Save</span>";}});</script>`
              )
            );
            const { json: r204PassJson } = runRtJson(r204Pass);
            assert.ok(!r204PassJson.findings.some((f) => f.ruleId === "dsaf/runtime-label-in-name"), `R2-04: unslotted light DOM must not cause label-in-name mismatch: ${JSON.stringify(r204PassJson.findings)}`);

            const r204Fail = join(scratch, "r2-04-fail.html");
            writeFileSync(
              r204Fail,
              rtPageWrap(
                `<h1>Shadow Mismatch</h1><button type="button" aria-label="Save" style="padding:12px 16px"><x-badge-bad>Save</x-badge-bad></button>` +
                  `<script>customElements.define("x-badge-bad", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML="<span>Discard</span>";}});</script>`
              )
            );
            const { json: r204FailJson } = runRtJson(r204Fail);
            assert.ok(r204FailJson.findings.some((f) => f.ruleId === "dsaf/runtime-label-in-name"), "R2-04: visible shadow text mismatch must still trigger label-in-name");
          }

          // R2-05: assignedSlot checked before parentElement for inert shadow wrappers
          {
            const r205Pass = join(scratch, "r2-05-inert-slot.html");
            writeFileSync(
              r205Pass,
              rtPageWrap(
                `<h1>Inert Slot</h1><x-inert-slot><button type="button" style="width:12px;height:12px;padding:0;font-size:8px">1</button><button type="button" style="width:12px;height:12px;padding:0;font-size:8px">2</button></x-inert-slot><a href="#ok" style="display:inline-block;padding:12px 16px">Ok</a>` +
                  `<script>customElements.define("x-inert-slot", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML='<div inert><slot></slot></div>';}});</script>`
              )
            );
            const { json: r205PassJson } = runRtJson(r205Pass);
            assert.ok(!r205PassJson.findings.some((f) => f.ruleId === "dsaf/runtime-target-size" || f.ruleId === "dsaf/runtime-target-spacing"), `R2-05: slotted controls inside shadow [inert] must be skipped: ${JSON.stringify(r205PassJson.findings)}`);

            const r205Fail = join(scratch, "r2-05-active-slot.html");
            writeFileSync(
              r205Fail,
              rtPageWrap(
                `<h1>Active Slot</h1><x-active-slot><button type="button" style="width:12px;height:12px;padding:0;font-size:8px">1</button><button type="button" style="width:12px;height:12px;padding:0;font-size:8px">2</button></x-active-slot>` +
                  `<script>customElements.define("x-active-slot", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML='<div><slot></slot></div>';}});</script>`
              )
            );
            const { json: r205FailJson } = runRtJson(r205Fail);
            assert.ok(r205FailJson.findings.some((f) => f.ruleId === "dsaf/runtime-target-size"), "R2-05 control: non-inert slotted tiny buttons must still trigger runtime-target-size");
          }

          // R2-06: Shadow DOM disabled hover/cursor & forced-colors checks
          {
            const r206Fail = join(scratch, "r2-06-shadow-fail.html");
            writeFileSync(
              r206Fail,
              rtPageWrap(
                `<h1>Shadow Probes</h1><x-shadow-probes></x-shadow-probes>` +
                  `<script>customElements.define("x-shadow-probes", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML=` +
                  `'<style>button{padding:12px 16px} #dis:disabled{background:#eee;color:#111;border:1px solid #111;cursor:pointer} #dis:disabled:hover{background:#ff0000} #fc{background:#1d4ed8;color:#fff;border:0;outline:0}</style>' + ` +
                  `'<button id="dis" disabled>Shadow Disabled</button><button id="fc" type="button">Shadow FC</button>';}});</script>`
              )
            );
            const { json: r206FailJson } = runRtJson(r206Fail);
            assert.ok(r206FailJson.files[0].disabledAudit?.hoverViaCdp?.testedCount >= 1, "R2-06: shadow disabled button must be tested by CDP hover probe");
            assert.ok(r206FailJson.findings.some((f) => f.ruleId === "dsaf/runtime-disabled-hover"), "R2-06: shadow disabled hover paint change must be caught");
            assert.ok(r206FailJson.findings.some((f) => f.ruleId === "dsaf/runtime-disabled-cursor"), "R2-06: shadow disabled cursor:pointer must be caught");
            assert.ok(r206FailJson.files[0].forcedColors?.controlsChecked >= 1 && r206FailJson.files[0].forcedColors?.focusChecked >= 1, "R2-06: shadow button must be checked by forced-colors probe");
            assert.ok(r206FailJson.findings.some((f) => f.ruleId === "dsaf/runtime-forced-colors"), "R2-06: shadow button lacking border/outline under forced-colors must be caught");

            const r206Pass = join(scratch, "r2-06-shadow-pass.html");
            writeFileSync(
              r206Pass,
              rtPageWrap(
                `<h1>Shadow Probes Pass</h1><x-shadow-ok></x-shadow-ok>` +
                  `<script>customElements.define("x-shadow-ok", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML=` +
                  `'<style>button{padding:12px 16px} #dis:disabled{background:#e5e7eb;color:#111827;border:1px solid #6b7280;cursor:default} #fc{background:#1d4ed8;color:#fff;border:1px solid transparent} #fc:focus-visible{outline:2px solid #111827;outline-offset:2px}</style>' + ` +
                  `'<button id="dis" disabled>Shadow Disabled Ok</button><button id="fc" type="button">Shadow FC Ok</button>';}});</script>`
              )
            );
            const { json: r206PassJson } = runRtJson(r206Pass);
            assert.ok(r206PassJson.files[0].disabledAudit?.hoverViaCdp?.testedCount >= 1);
            assert.ok(r206PassJson.files[0].forcedColors?.controlsChecked >= 1);
            assert.ok(
              !r206PassJson.findings.some((f) => ["dsaf/runtime-disabled-hover", "dsaf/runtime-disabled-cursor", "dsaf/runtime-forced-colors"].includes(f.ruleId)),
              `R2-06 control: compliant shadow controls must pass: ${JSON.stringify(r206PassJson.findings)}`
            );
          }

          // R3-01: checkBgIsolated pierces Shadow DOM for dialog containment and [inert]/[aria-hidden="true"] isolation
          {
            const r301Pass = join(scratch, "r3-01-pass.html");
            writeFileSync(
              r301Pass,
              rtPageWrap(
                `<h1>R3-01 Pass</h1><main aria-hidden="true"><x-r301-bg></x-r301-bg></main><x-r301-dlg role="dialog" aria-modal="true" aria-label="Shadow Modal"></x-r301-dlg>` +
                  `<script>customElements.define("x-r301-bg", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML='<button type="button" style="padding:12px 16px">Bg</button>';}});customElements.define("x-r301-dlg", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML='<button type="button" style="padding:12px 16px">Close</button>';}});</script>`
              )
            );
            const { json: r301PassJson } = runRtJson(r301Pass, ["--live"]);
            assert.ok(
              !r301PassJson.findings.some((f) => f.ruleId === "dsaf/runtime-wai-aria-fail" && /background interactive controls exposed/i.test(f.message || "")),
              `R3-01 control: shadow bg under aria-hidden and shadow dialog button must isolate cleanly: ${JSON.stringify(r301PassJson.findings)}`
            );

            const r301Fail = join(scratch, "r3-01-fail.html");
            writeFileSync(
              r301Fail,
              rtPageWrap(
                `<h1>R3-01 Fail</h1><section><x-r301-bg-exposed></x-r301-bg-exposed></section><x-r301-dlg-exposed role="dialog" aria-modal="true" aria-label="Shadow Modal Exposed"></x-r301-dlg-exposed>` +
                  `<script>customElements.define("x-r301-bg-exposed", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML='<button type="button" style="padding:12px 16px">Exposed Bg</button>';}});customElements.define("x-r301-dlg-exposed", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML='<button type="button" style="padding:12px 16px">Close</button>';}});</script>`
              )
            );
            const { json: r301FailJson } = runRtJson(r301Fail, ["--live"]);
            assert.ok(
              r301FailJson.findings.some((f) => f.ruleId === "dsaf/runtime-wai-aria-fail" && /background interactive controls exposed/i.test(f.message || "")),
              "R3-01: unhidden shadow bg control behind aria-modal shadow dialog must fail wai-aria"
            );
          }

          // R3-02: captureWiringInventoryOf aborts and emits Floor dsaf/runtime-check-failed when initial navigation is blocked
          {
            const wSrv = http.createServer((req, res) => {
              if (req.url === "/redir-meta") {
                res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
                res.end();
                return;
              }
              res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
              res.end(`<!doctype html><title>Ok</title><a href="/home" id="nav-home" data-testid="home">Home</a>`);
            });
            await new Promise((r) => wSrv.listen(0, "127.0.0.1", r));
            try {
              const port = wSrv.address().port;
              const runWiring = (beforePath, afterPath) =>
                new Promise((resolveRun, rejectRun) => {
                  const child = spawn(
                    process.execPath,
                    [rtSelfPath, "--wiring-before", `http://127.0.0.1:${port}${beforePath}`, "--wiring-after", `http://127.0.0.1:${port}${afterPath}`, "--json", "--no-timestamp"],
                    { encoding: "utf8", env: { ...process.env, DSAF_BLOCK_PRIVATE_HOSTS: "1" }, stdio: ["ignore", "pipe", "pipe"] }
                  );
                  let stdout = "";
                  let stderr = "";
                  child.stdout.on("data", (d) => { stdout += d; });
                  child.stderr.on("data", (d) => { stderr += d; });
                  child.on("error", rejectRun);
                  child.on("close", (status) => resolveRun({ status, stdout, stderr }));
                });

              const bothBlocked = await runWiring("/redir-meta", "/redir-meta");
              assert.equal(bothBlocked.status, 1, `R3-02: blocked wiring-before & wiring-after must exit 1: ${bothBlocked.stderr}`);
              const bothJson = JSON.parse(bothBlocked.stdout);
              assert.equal(bothJson.allPassed, false);
              assert.equal(bothJson.wiringDiff, null);
              assert.ok(bothJson.findings.some((f) => f.ruleId === "dsaf/runtime-check-failed" && f.tier === "floor"), "R3-02: must emit Floor dsaf/runtime-check-failed");
              assert.ok(!bothJson.findings.some((f) => f.ruleId === "dsaf/runtime-wiring-diff"));

              const afterBlocked = await runWiring("/ok", "/redir-meta");
              assert.equal(afterBlocked.status, 1, `R3-02: blocked wiring-after must exit 1: ${afterBlocked.stderr}`);
              const afterJson = JSON.parse(afterBlocked.stdout);
              assert.equal(afterJson.allPassed, false);
              assert.equal(afterJson.wiringDiff, null);
              assert.ok(afterJson.findings.some((f) => f.ruleId === "dsaf/runtime-check-failed" && f.tier === "floor"));
              assert.ok(!afterJson.findings.some((f) => f.ruleId === "dsaf/runtime-wiring-diff"), "R3-02: blocked wiring-after must not misattribute to wiring-diff");

              const cleanWiring = await runWiring("/ok", "/ok");
              assert.equal(cleanWiring.status, 0, `R3-02 control: clean wiring diff must exit 0: ${cleanWiring.stderr}`);
              const cleanJson = JSON.parse(cleanWiring.stdout);
              assert.equal(cleanJson.allPassed, true);
              assert.equal(cleanJson.wiringDiff?.passed, true);
              assert.deepEqual(cleanJson.findings, []);
            } finally {
              await new Promise((r) => wSrv.close(r));
            }
          }

          // R3-03: auditFocusPixelAppearance checks deep [inert]/fieldset[disabled] and blurs deep shadow activeElement
          {
            const r303Pass = join(scratch, "r3-03-pass.html");
            writeFileSync(
              r303Pass,
              rtPageWrap(
                `<h1>R3-03 Pass</h1><div inert><x-r303-skip></x-r303-skip></div><fieldset disabled><x-r303-skip></x-r303-skip></fieldset>` +
                  `<button id="ok-fp" type="button" style="padding:12px 16px;background:#fff;color:#111;border:1px solid #111">Ok</button>` +
                  `<style>#ok-fp:focus{outline:3px solid #1d4ed8;outline-offset:2px}</style>` +
                  `<script>customElements.define("x-r303-skip", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML='<button type="button" style="outline:none;padding:12px 16px">Skip</button>';}});</script>`
              )
            );
            const { json: r303PassJson } = runRtJson(r303Pass);
            assert.equal(r303PassJson.files[0].focusPixelDiff?.eligibleCount, 1, "R3-03 control: shadow controls under inert/disabled fieldset must be excluded");
            assert.equal(r303PassJson.files[0].focusPixelDiff?.passed, true);
            assert.ok(!r303PassJson.findings.some((f) => f.ruleId === "dsaf/runtime-focus-pixel-fail"));

            const r303Fail = join(scratch, "r3-03-fail.html");
            writeFileSync(
              r303Fail,
              rtPageWrap(
                `<h1>R3-03 Fail</h1><x-r303-bad></x-r303-bad><x-r303-bad></x-r303-bad>` +
                  `<script>customElements.define("x-r303-bad", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML='<button type="button" style="outline:none;background:#fff;color:#111;border:1px solid #111;padding:12px 16px">NoRing</button>';}});</script>`
              )
            );
            const { json: r303FailJson } = runRtJson(r303Fail);
            assert.equal(r303FailJson.files[0].focusPixelDiff?.eligibleCount, 2);
            assert.equal(r303FailJson.files[0].focusPixelDiff?.testedCount, 2);
            assert.ok(r303FailJson.findings.some((f) => f.ruleId === "dsaf/runtime-focus-pixel-fail"), "R3-03: active shadow button lacking focus indicator must fail");
          }

          // R3-18: auditModalEscapeStack & auditPointerCancellation pierce Shadow DOM
          {
            const r318FailModal = join(scratch, "r3-18-fail-modal.html");
            writeFileSync(
              r318FailModal,
              rtPageWrap(
                `<h1>R3-18 Modal Fail</h1><x-r318-modal-bad></x-r318-modal-bad>` +
                  `<script>customElements.define("x-r318-modal-bad", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML='<div role="dialog" aria-modal="true" aria-label="Stuck Shadow Modal" style="position:fixed;inset:40px;background:#fff;border:2px solid #111;padding:24px"><button type="button" style="padding:12px 16px">Inside</button></div>';}});</script>`
              )
            );
            const { json: r318ModalFailJson } = runRtJson(r318FailModal, ["--live"]);
            assert.ok((r318ModalFailJson.files[0].modalEscapeStack?.dialogsTested || 0) >= 1, "R3-18: shadow open dialog must be discovered");
            assert.ok(r318ModalFailJson.findings.some((f) => f.ruleId === "dsaf/runtime-modal-stack"), "R3-18: stuck shadow dialog must fail runtime-modal-stack");

            const r318FailPc = join(scratch, "r3-18-fail-pc.html");
            writeFileSync(
              r318FailPc,
              rtPageWrap(
                `<h1>R3-18 PC Fail</h1><x-r318-pc-bad></x-r318-pc-bad>` +
                  `<script>customElements.define("x-r318-pc-bad", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML='<button type="button" style="padding:12px 16px" onmousedown="this.textContent=\\'FiredDown\\'">Press</button>';}});</script>`
              )
            );
            const { json: r318PcFailJson } = runRtJson(r318FailPc, ["--live"]);
            assert.ok((r318PcFailJson.files[0].wcag22Probes?.pointerCancellation?.eligibleCount || 0) >= 1, "R3-18: shadow control must be eligible for pointer cancellation");
            assert.ok(r318PcFailJson.findings.some((f) => f.ruleId === "dsaf/runtime-pointer-cancellation"), "R3-18: shadow down-event mutation must fail pointer cancellation");

            const r318Pass = join(scratch, "r3-18-pass.html");
            writeFileSync(
              r318Pass,
              rtPageWrap(
                `<h1>R3-18 Pass</h1><x-r318-ok></x-r318-ok>` +
                  `<script>customElements.define("x-r318-ok", class extends HTMLElement{connectedCallback(){const s=this.attachShadow({mode:"open"});s.innerHTML='<button id="open-d" type="button" data-modal-trigger style="padding:12px 16px">Open</button><button id="safe-pc" type="button" style="padding:12px 16px" onclick="this.dataset.ok=1">Safe Click</button><dialog aria-label="Shadow Confirm"><button id="cls-d" type="button" style="padding:12px 16px">Close</button></dialog>';const openBtn=s.getElementById("open-d");const dlg=s.querySelector("dialog");const clsBtn=s.getElementById("cls-d");openBtn.addEventListener("click",()=>{dlg.showModal();clsBtn.focus();});clsBtn.addEventListener("click",()=>{dlg.close();openBtn.focus();});dlg.addEventListener("close",()=>{openBtn.focus();});}});</script>`
              )
            );
            const { json: r318PassJson } = runRtJson(r318Pass, ["--live"]);
            assert.ok((r318PassJson.files[0].modalEscapeStack?.dialogsTested || 0) >= 1 && r318PassJson.files[0].modalEscapeStack?.passed === true, `R3-18 control: compliant shadow dialog must pass: ${JSON.stringify(r318PassJson.files[0].modalEscapeStack)}`);
            assert.ok((r318PassJson.files[0].wcag22Probes?.pointerCancellation?.eligibleCount || 0) >= 2 && r318PassJson.files[0].wcag22Probes?.pointerCancellation?.passed === true, `R3-18 control: compliant shadow pointer controls must pass: ${JSON.stringify(r318PassJson.files[0].wcag22Probes?.pointerCancellation)}`);
          }

          // R3-19: inspectElement --interactive omits interactiveOverlayInjected (does not report true) when strict CSP blocks eval(src)
          {
            const r319Csp = join(scratch, "r3-19-csp.html");
            writeFileSync(
              r319Csp,
              `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="require-trusted-types-for 'script'"><title>CSP Inspect</title></head><body><button id="csp-btn" type="button" style="padding:12px 16px;color:#111;background:#fff">Inspect</button></body></html>`
            );
            const cspRes = spawnSync(
              process.execPath,
              [rtSelfPath, "--inspect", "--selector", "#csp-btn", "--interactive", "--json", r319Csp],
              { encoding: "utf8", maxBuffer: 1 << 26 }
            );
            assert.equal(cspRes.status, 0, `R3-19: inspect under strict CSP failed: ${cspRes.stderr}`);
            const cspJson = JSON.parse(cspRes.stdout);
            assert.equal(cspJson.interactiveOverlayInjected, undefined, "R3-19: strict CSP blocking eval(src) must not report interactiveOverlayInjected=true");

            const r319Ok = join(scratch, "r3-19-ok.html");
            writeFileSync(
              r319Ok,
              `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Open Inspect</title></head><body><button id="ok-btn" type="button" style="padding:12px 16px;color:#111;background:#fff">Inspect</button></body></html>`
            );
            const okRes = spawnSync(
              process.execPath,
              [rtSelfPath, "--inspect", "--selector", "#ok-btn", "--interactive", "--json", r319Ok],
              { encoding: "utf8", maxBuffer: 1 << 26 }
            );
            assert.equal(okRes.status, 0, `R3-19 control: inspect without CSP failed: ${okRes.stderr}`);
            const okJson = JSON.parse(okRes.stdout);
            assert.equal(okJson.interactiveOverlayInjected, true, "R3-19 control: inspect without CSP must report interactiveOverlayInjected=true");
          }

          // L5: hasIconFontDeep BFS cursor traverses nested shadow/child icon-font span cleanly
          {
            const l5IconHtml = join(scratch, "l5-icon-font-deep.html");
            writeFileSync(
              l5IconHtml,
              rtPageWrap(
                `<h1>Icon Font Deep</h1><button type="button" aria-label="Save" style="padding:12px 16px"><span><span><span style="font-family:Material Icons">save_alt</span></span></span></button>`
              )
            );
            const { json: l5IconJson } = runRtJson(l5IconHtml);
            assert.ok(!l5IconJson.findings.some((f) => f.ruleId === "dsaf/runtime-label-in-name"), "L5: deeply nested icon font must still qualify for manual review instead of label-in-name fail");
            assert.ok((l5IconJson.files[0].wcag22Probes?.labelInName?.needsReview?.length || 0) >= 1, "L5: deeply nested icon font must emit needsReview entry");
          }

          // R8-18 browser e2e: --reflow-400 --read-only marks reflow400.readOnlySkipped=true
          {
            const r818Html = join(scratch, "r818-reflow-ro.html");
            writeFileSync(r818Html, rtPageWrap("<h1>R8-18 Read-Only Reflow</h1>"));
            const r818RoRes = spawnSync(
              process.execPath,
              [rtSelfPath, r818Html, "--skip-shell-check", "--reflow-400", "--read-only", "--json"],
              { encoding: "utf8" }
            );
            assert.equal(r818RoRes.status, 0, `R8-18: --reflow-400 --read-only failed: ${r818RoRes.stderr}`);
            const r818RoJson = JSON.parse(r818RoRes.stdout);
            assert.equal(r818RoJson.files?.[0]?.reflow400?.readOnlySkipped, true, "R8-18: --read-only must skip reflow400 viewport resize");
            const r818Cov = r818RoJson.files?.[0]?.probeCoverage?.find((p) => p.probe === "reflow400");
            assert.ok((r818Cov?.skipped?.length || 0) >= 1, `R8-18: probeCoverage.reflow400 must record read-only skip: ${JSON.stringify(r818Cov)}`);
          }

          // R9-16: alertdialog vs dialog separation in auditWaiAriaBehaviors (no double-counting, no label.includes("alert") heuristic)
          {
            const r916AlertHtml = join(scratch, "r916-alertdialog.html");
            writeFileSync(
              r916AlertHtml,
              rtPageWrap('<div role="alertdialog" aria-label="Confirm delete" style="padding:16px">Confirm delete?</div>')
            );
            const { json: r916AlertJson } = runRtJson(r916AlertHtml, ["--live"]);
            const r916AlertApg = r916AlertJson.files?.[0]?.wcag22Probes?.waiAriaBehaviors?.apgCounts;
            assert.equal(r916AlertApg?.dialog, 0, `R9-16: [role="alertdialog"] must not count as dialog: ${JSON.stringify(r916AlertApg)}`);
            assert.equal(r916AlertApg?.alertdialog, 1, `R9-16: [role="alertdialog"] must count as alertdialog: ${JSON.stringify(r916AlertApg)}`);
            const r916AlertFails = (r916AlertJson.files?.[0]?.wcag22Probes?.waiAriaBehaviors?.findings || []).filter(
              (f) => f.ruleId === "dsaf/runtime-wai-aria-fail"
            );
            assert.equal(r916AlertFails.length, 1, `R9-16: non-modal alertdialog must emit exactly 1 dsaf/runtime-wai-aria-fail: ${JSON.stringify(r916AlertFails)}`);
            assert.equal(r916AlertFails[0].pattern, "alertdialog");

            const r916DlgHtml = join(scratch, "r916-dialog-alert-label.html");
            writeFileSync(
              r916DlgHtml,
              rtPageWrap('<div role="dialog" aria-label="Alert Settings" aria-modal="true" style="padding:16px"><button type="button" style="padding:12px 16px">Close</button></div>')
            );
            const { json: r916DlgJson } = runRtJson(r916DlgHtml, ["--live"]);
            const r916DlgApg = r916DlgJson.files?.[0]?.wcag22Probes?.waiAriaBehaviors?.apgCounts;
            assert.equal(r916DlgApg?.dialog, 1, `R9-16 control: [role="dialog"] with Alert label must count as dialog: ${JSON.stringify(r916DlgApg)}`);
            assert.equal(r916DlgApg?.alertdialog, 0, `R9-16: [role="dialog"] with Alert label must not be misclassified as alertdialog: ${JSON.stringify(r916DlgApg)}`);
            assert.equal(
              (r916DlgJson.files?.[0]?.wcag22Probes?.waiAriaBehaviors?.findings || []).filter((f) => f.ruleId === "dsaf/runtime-wai-aria-fail").length,
              0,
              `R9-16 control: valid modal dialog must emit 0 wai-aria failures: ${JSON.stringify(r916DlgJson.files?.[0]?.wcag22Probes?.waiAriaBehaviors?.findings)}`
            );
          }

          // R11-12: Shadow DOM piercing in auditTextSpacingTorture, auditZoom200Resilience, and auditReflow400 + #dsaf-wcag1412-style injection/cleanup
          {
            const r1112BadHtml = join(scratch, "r11-12-shadow-bad.html");
            writeFileSync(
              r1112BadHtml,
              rtPageWrap(
                `<h1>R11-12 Shadow Bad</h1><x-r1112-bad></x-r1112-bad>` +
                  `<script>customElements.define("x-r1112-bad", class extends HTMLElement{connectedCallback(){const s=this.attachShadow({mode:"open"});s.innerHTML='<style>.ts-pill{width:300px;height:26px;overflow:hidden;border:1px solid #475569;margin:0 0 12px 0;font:16px/1.5 system-ui,sans-serif}.z2-box{font:16px/1.25 system-ui,sans-serif;height:26px;width:280px;overflow:hidden;margin:0 0 12px 0}.reflow-wrap{width:240px;overflow:hidden}.reflow-btn{width:420px;padding:12px 16px}</style><p class="ts-pill">Governance configuration summary</p><p class="z2-box">Zoom shadow clip</p><div class="reflow-wrap"><button type="button" class="reflow-btn">Wide Shadow Reflow Button</button></div>';}});</script>`
              )
            );
            const { json: r1112BadJson } = runRtJson(r1112BadHtml, ["--reflow-400"]);
            const r1112BadFile = r1112BadJson.files?.[0] || {};
            assert.ok(
              (r1112BadFile.textSpacingTorture?.violations || []).some((v) => /Governance configuration/i.test(v.label || "")),
              `R11-12: auditTextSpacingTorture must detect shadow DOM text-spacing clip: ${JSON.stringify(r1112BadFile.textSpacingTorture)}`
            );
            assert.ok(
              r1112BadJson.findings.some((f) => f.ruleId === "dsaf/runtime-text-spacing-clip"),
              "R11-12: shadow DOM text-spacing clip must emit dsaf/runtime-text-spacing-clip"
            );
            assert.ok(
              (r1112BadFile.zoom200Resilience?.violations || []).some((v) => /Zoom shadow clip/i.test(v.label || "")),
              `R11-12: auditZoom200Resilience must detect shadow DOM zoom clip: ${JSON.stringify(r1112BadFile.zoom200Resilience)}`
            );
            assert.ok(
              r1112BadJson.findings.some((f) => f.ruleId === "dsaf/runtime-zoom-200-clip"),
              "R11-12: shadow DOM zoom clip must emit dsaf/runtime-zoom-200-clip"
            );
            assert.ok(
              (r1112BadFile.reflow400?.violations || []).some((v) => v.kind === "control-overflow-right" && /Wide Shadow Reflow Button/i.test(v.label || "")),
              `R11-12: auditReflow400 must detect shadow DOM control overflow: ${JSON.stringify(r1112BadFile.reflow400)}`
            );
            assert.ok(
              r1112BadJson.findings.some((f) => f.ruleId === "dsaf/runtime-reflow-400-overflow"),
              "R11-12: shadow DOM reflow overflow must emit dsaf/runtime-reflow-400-overflow"
            );

            const r1112OkHtml = join(scratch, "r11-12-shadow-ok.html");
            writeFileSync(
              r1112OkHtml,
              rtPageWrap(
                `<h1>R11-12 Shadow Ok</h1><x-r1112-ok></x-r1112-ok>` +
                  `<script>customElements.define("x-r1112-ok", class extends HTMLElement{connectedCallback(){const s=this.attachShadow({mode:"open"});s.innerHTML='<style>.ok-p{max-width:100%;line-height:1.5;margin:0 0 12px 0}.ok-btn{max-width:100%;white-space:normal;padding:12px 16px}</style><p class="ok-p">Compliant shadow paragraph</p><button type="button" class="ok-btn">Compliant Shadow Button</button>';}});</script>`
              )
            );
            const { json: r1112OkJson } = runRtJson(r1112OkHtml, ["--reflow-400"]);
            const r1112OkFile = r1112OkJson.files?.[0] || {};
            assert.equal(r1112OkFile.textSpacingTorture?.passed, true, `R11-12 control: compliant shadow text spacing must pass: ${JSON.stringify(r1112OkFile.textSpacingTorture)}`);
            assert.ok((r1112OkFile.textSpacingTorture?.testedCount || 0) >= 2, "R11-12 control: shadow elements must be measured in testedCount");
            assert.equal(r1112OkFile.zoom200Resilience?.passed, true, `R11-12 control: compliant shadow zoom200 must pass: ${JSON.stringify(r1112OkFile.zoom200Resilience)}`);
            assert.equal(r1112OkFile.reflow400?.passed, true, `R11-12 control: compliant shadow reflow400 must pass: ${JSON.stringify(r1112OkFile.reflow400)}`);
            assert.ok(
              !r1112OkJson.findings.some((f) => ["dsaf/runtime-text-spacing-clip", "dsaf/runtime-zoom-200-clip", "dsaf/runtime-reflow-400-overflow"].includes(f.ruleId)),
              `R11-12 control: compliant shadow page must emit zero spacing/zoom/reflow findings: ${JSON.stringify(r1112OkJson.findings)}`
            );

            // Verify #dsaf-wcag1412-style is injected into AND cleaned up from open ShadowRoots
            const { mod: r1112Pw } = loadPeer(["playwright", "@playwright/test"], [scratch], (m) => m?.chromium);
            if (r1112Pw?.chromium) {
              const r1112Browser = await launchChromium(r1112Pw.chromium, null, process.env.DSAF_NO_SANDBOX === "1");
              try {
                const r1112Page = await r1112Browser.newPage({ viewport: { width: 1280, height: 800 } });
                await r1112Page.goto(pathToFileURL(r1112BadHtml).href, { waitUntil: "load" });
                await r1112Page.evaluate(() => {
                  const sr = document.querySelector("x-r1112-bad").shadowRoot;
                  window.__dsafShadowStyleEvents = [];
                  new MutationObserver((muts) => {
                    for (const mut of muts) {
                      for (const n of mut.addedNodes) if (n.id === "dsaf-wcag1412-style") window.__dsafShadowStyleEvents.push("added");
                      for (const n of mut.removedNodes) if (n.id === "dsaf-wcag1412-style") window.__dsafShadowStyleEvents.push("removed");
                    }
                  }).observe(sr, { childList: true });
                });
                const tsRes = await auditTextSpacingTorture(r1112Page, { file: "r11-12-shadow-bad.html" });
                assert.equal(tsRes.passed, false);
                const z2Res = await auditZoom200Resilience(r1112Page, { file: "r11-12-shadow-bad.html" });
                assert.equal(z2Res.passed, false);
                const rfRes = await auditReflow400(r1112Page, { file: "r11-12-shadow-bad.html" });
                assert.equal(rfRes.passed, false);
                const cleanupState = await r1112Page.evaluate(() => {
                  const sr = document.querySelector("x-r1112-bad").shadowRoot;
                  return {
                    events: window.__dsafShadowStyleEvents,
                    docStyleLeft: Boolean(document.getElementById("dsaf-wcag1412-style")),
                    shadowStyleLeft: Boolean(sr.querySelector("#dsaf-wcag1412-style")),
                    shadowTsLeft: sr.querySelectorAll("[data-dsaf-ts]").length,
                    shadowZ2Left: sr.querySelectorAll("[data-dsaf-z2], [data-dsaf-z2-anc], [data-dsaf-z2-patched]").length,
                  };
                });
                assert.deepEqual(cleanupState.events, ["added", "removed"], "R11-12: #dsaf-wcag1412-style must be injected into and removed from ShadowRoot");
                assert.equal(cleanupState.docStyleLeft, false);
                assert.equal(cleanupState.shadowStyleLeft, false);
                assert.equal(cleanupState.shadowTsLeft, 0);
                assert.equal(cleanupState.shadowZ2Left, 0);

                // R12-09: Shadow DOM <slot> projected text for ancestor-nowrap-clip & adoptedStyleSheets in auditTextSpacingTorture
                const r1209SlotBadHtml = join(scratch, "r12-09-slot-bad.html");
                writeFileSync(
                  r1209SlotBadHtml,
                  rtPageWrap(
                    `<h1>R12-09 Slot Clip</h1><x-r1209-slot-bad><span class="slot-nowrap" style="white-space:nowrap;font:16px/1.25 system-ui,sans-serif">Slotted nowrap label</span></x-r1209-slot-bad>` +
                      `<script>customElements.define("x-r1209-slot-bad", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML='<div style="width:200px;overflow:hidden"><slot></slot></div>';}});</script>`
                  )
                );
                const { json: r1209SlotBadJson } = runRtJson(r1209SlotBadHtml);
                const r1209SlotBadFile = r1209SlotBadJson.files?.[0] || {};
                assert.ok(
                  (r1209SlotBadFile.zoom200Resilience?.violations || []).some(
                    (v) => v.kind === "ancestor-nowrap-clip" && /Slotted nowrap label/i.test(v.label || "")
                  ),
                  `R12-09: slotted text inside shadow overflow:hidden must trigger ancestor-nowrap-clip: ${JSON.stringify(r1209SlotBadFile.zoom200Resilience)}`
                );
                assert.ok(
                  r1209SlotBadJson.findings.some((f) => f.ruleId === "dsaf/runtime-zoom-200-clip"),
                  "R12-09: slotted ancestor-nowrap-clip must emit dsaf/runtime-zoom-200-clip"
                );

                const r1209SlotOkHtml = join(scratch, "r12-09-slot-ok.html");
                writeFileSync(
                  r1209SlotOkHtml,
                  rtPageWrap(
                    `<h1>R12-09 Slot Ok</h1><x-r1209-slot-ok><span class="slot-ok" style="white-space:nowrap;font:16px/1.25 system-ui,sans-serif">Short</span></x-r1209-slot-ok>` +
                      `<script>customElements.define("x-r1209-slot-ok", class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML='<div style="width:240px;overflow:hidden"><slot></slot></div>';}});</script>`
                  )
                );
                const { json: r1209SlotOkJson } = runRtJson(r1209SlotOkHtml);
                assert.equal(
                  r1209SlotOkJson.files?.[0]?.zoom200Resilience?.passed,
                  true,
                  `R12-09 control: short slotted text inside shadow overflow:hidden must pass: ${JSON.stringify(r1209SlotOkJson.files?.[0]?.zoom200Resilience)}`
                );

                const r1209AdoptedBadHtml = join(scratch, "r12-09-adopted-bad.html");
                writeFileSync(
                  r1209AdoptedBadHtml,
                  rtPageWrap(
                    `<h1>R12-09 Adopted Bad</h1><x-r1209-adopted-bad></x-r1209-adopted-bad>` +
                      `<script>customElements.define("x-r1209-adopted-bad", class extends HTMLElement{connectedCallback(){const s=this.attachShadow({mode:"open"});const sheet=new CSSStyleSheet();sheet.replaceSync("* { line-height: 1.5 !important; letter-spacing: 0 !important; word-spacing: 0 !important; } .ts-adopted { width: 300px; height: 26px; overflow: hidden; border: 1px solid #475569; margin: 0 0 12px 0; font: 16px/1.5 system-ui, sans-serif; }");window.__r1209OrigSheet=sheet;s.adoptedStyleSheets=[sheet];s.innerHTML='<p class="ts-adopted">Governance configuration summary</p>';}});</script>`
                  )
                );
                const { json: r1209AdoptedBadJson } = runRtJson(r1209AdoptedBadHtml);
                assert.ok(
                  (r1209AdoptedBadJson.files?.[0]?.textSpacingTorture?.violations || []).some((v) => /Governance configuration/i.test(v.label || "")),
                  `R12-09: adoptedStyleSheets shadow text-spacing clip must be detected: ${JSON.stringify(r1209AdoptedBadJson.files?.[0]?.textSpacingTorture)}`
                );
                assert.ok(
                  r1209AdoptedBadJson.findings.some((f) => f.ruleId === "dsaf/runtime-text-spacing-clip"),
                  "R12-09: adoptedStyleSheets shadow clip must emit dsaf/runtime-text-spacing-clip"
                );
                await r1112Page.goto(pathToFileURL(r1209AdoptedBadHtml).href, { waitUntil: "load" });
                const r1209AdoptedDirect = await auditTextSpacingTorture(r1112Page, { file: "r12-09-adopted-bad.html" });
                assert.equal(r1209AdoptedDirect.passed, false);
                const r1209AdoptedCleanup = await r1112Page.evaluate(() => {
                  const sr = document.querySelector("x-r1209-adopted-bad").shadowRoot;
                  return {
                    count: sr.adoptedStyleSheets.length,
                    sameSheet: sr.adoptedStyleSheets[0] === window.__r1209OrigSheet,
                    hasSym: Boolean(Object.getOwnPropertyDescriptor(window, Symbol.for("__dsafTsAdoptedSheets"))),
                    styleLeft: Boolean(sr.querySelector("#dsaf-wcag1412-style")),
                  };
                });
                assert.equal(r1209AdoptedCleanup.count, 1, "R12-09: temporary adoptedStyleSheet must be removed in finally");
                assert.equal(r1209AdoptedCleanup.sameSheet, true, "R12-09: original host adoptedStyleSheet must be preserved");
                assert.equal(r1209AdoptedCleanup.hasSym, false, "R12-09: temporary __dsafTsAdoptedSheets symbol must be cleaned up");
                assert.equal(r1209AdoptedCleanup.styleLeft, false);

                const r1209AdoptedOkHtml = join(scratch, "r12-09-adopted-ok.html");
                writeFileSync(
                  r1209AdoptedOkHtml,
                  rtPageWrap(
                    `<h1>R12-09 Adopted Ok</h1><x-r1209-adopted-ok></x-r1209-adopted-ok><x-r1209-adopted-frozen></x-r1209-adopted-frozen>` +
                      `<script>customElements.define("x-r1209-adopted-ok", class extends HTMLElement{connectedCallback(){const s=this.attachShadow({mode:"open"});const sheet=new CSSStyleSheet();sheet.replaceSync(".ok-adopted { max-width: 100%; line-height: 1.5; margin: 0 0 12px 0; }");window.__r1209OkSheet=sheet;s.adoptedStyleSheets=[sheet];s.innerHTML='<p class="ok-adopted">Compliant adopted paragraph</p>';}});customElements.define("x-r1209-adopted-frozen", class extends HTMLElement{connectedCallback(){const s=this.attachShadow({mode:"open"});const sheet=new CSSStyleSheet();sheet.replaceSync(".frz-adopted { max-width: 100%; line-height: 1.5; margin: 0 0 12px 0; }");Object.defineProperty(s,"adoptedStyleSheets",{value:Object.freeze([sheet]),writable:false,configurable:true});s.innerHTML='<p class="frz-adopted">Frozen adopted paragraph</p>';}});</script>`
                  )
                );
                await r1112Page.goto(pathToFileURL(r1209AdoptedOkHtml).href, { waitUntil: "load" });
                const r1209AdoptedOkRes = await auditTextSpacingTorture(r1112Page, { file: "r12-09-adopted-ok.html" });
                assert.equal(
                  r1209AdoptedOkRes.passed,
                  true,
                  `R12-09 control: compliant & frozen adoptedStyleSheets shadowRoots must pass without error: ${JSON.stringify(r1209AdoptedOkRes)}`
                );
                const r1209OkState = await r1112Page.evaluate(() => {
                  const sr = document.querySelector("x-r1209-adopted-ok").shadowRoot;
                  return { count: sr.adoptedStyleSheets.length, sameSheet: sr.adoptedStyleSheets[0] === window.__r1209OkSheet };
                });
                assert.equal(r1209OkState.count, 1);
                assert.equal(r1209OkState.sameSheet, true);
              } finally {
                await r1112Browser.close().catch(() => {});
              }
            }
          }

          // R11-11: --cdp preserves pre-existing window.axe descriptor and only deletes window.axe when absent before injection
          {
            const { mod: r1111Pw } = loadPeer(["playwright", "@playwright/test"], [scratch], (m) => m?.chromium);
            if (r1111Pw?.chromium) {
              const realAxePath = findAxe(null, [scratch]);
              const stubAxePath = join(scratch, "r11-11-stub-axe.js");
              if (!realAxePath) {
                writeFileSync(
                  stubAxePath,
                  `window.axe = { run: async () => ({ violations: [{ id: "stub-axe-ran", impact: "serious", help: "stub", helpUrl: "", tags: ["wcag2a"], nodes: [{ target: [["html"]] }] }], incomplete: [] }) };\n`,
                  "utf8"
                );
              }
              const axeArgPath = realAxePath || stubAxePath;
              const expectedAxeRuleId = realAxePath ? "axe/image-alt" : "axe/stub-axe-ran";

              const r1111Srv = http.createServer((req, res) => {
                res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
                if (req.url === "/with-axe") {
                  res.end(
                    rtPageWrap(
                      `<h1>Preexisting Axe</h1><img src="x.png">` +
                        `<script>Object.defineProperty(window, "axe", { value: { marker: "host-preexisting-axe", run: async () => ({ violations: [], incomplete: [] }) }, writable: true, enumerable: false, configurable: true });</script>`
                    )
                  );
                  return;
                }
                if (req.url === "/with-axe-getter-only") {
                  res.end(
                    rtPageWrap(
                      `<h1>Getter Only Axe</h1><img src="x.png">` +
                        `<script>Object.defineProperty(window, "axe", { get: () => ({ marker: "host-getter-only", run: async () => ({ violations: [], incomplete: [] }) }), enumerable: true, configurable: true });</script>`
                    )
                  );
                  return;
                }
                if (req.url === "/with-axe-readonly") {
                  res.end(
                    rtPageWrap(
                      `<h1>Writable False Axe</h1><img src="x.png">` +
                        `<script>Object.defineProperty(window, "axe", { value: { marker: "host-writable-false", run: async () => ({ violations: [], incomplete: [] }) }, writable: false, enumerable: true, configurable: true });</script>`
                    )
                  );
                  return;
                }
                if (req.url === "/with-axe-getter-setter") {
                  res.end(
                    rtPageWrap(
                      `<h1>Getter Setter Axe</h1><img src="x.png">` +
                        `<script>window.__dsafBackingAxe={marker:"host-getter-setter",run:async()=>({violations:[],incomplete:[]})};window.__dsafAxeSetterCalls=0;Object.defineProperty(window,"axe",{get:()=>window.__dsafBackingAxe,set:(v)=>{window.__dsafAxeSetterCalls++;window.__dsafBackingAxe=v;},enumerable:false,configurable:true});</script>`
                    )
                  );
                  return;
                }
                if (req.url === "/with-axe-nonconfigurable") {
                  res.end(
                    rtPageWrap(
                      `<h1>Non-Configurable Axe</h1><img src="x.png">` +
                        `<script>window.__dsafNcSetterCalls=0;window.__dsafNcRunCalls=0;window.__dsafNcBacking={marker:"host-nc",run:async()=>{window.__dsafNcRunCalls++;return{violations:[],incomplete:[]};}};Object.defineProperty(window,"axe",{get:()=>window.__dsafNcBacking,set:(v)=>{window.__dsafNcSetterCalls++;window.__dsafNcBacking=v;},enumerable:true,configurable:false});</script>`
                    )
                  );
                  return;
                }
                res.end(rtPageWrap(`<h1>No Preexisting Axe</h1><img src="x.png">`));
              });
              await new Promise((r) => r1111Srv.listen(0, "127.0.0.1", r));
              const httpPort = r1111Srv.address().port;

              const portProbe = http.createServer();
              await new Promise((r) => portProbe.listen(0, "127.0.0.1", r));
              const cdpPort = portProbe.address().port;
              await new Promise((r) => portProbe.close(r));

              const cdpBrowser = await launchChromium(r1111Pw.chromium, null, process.env.DSAF_NO_SANDBOX === "1", {
                args: [`--remote-debugging-port=${cdpPort}`, "--remote-debugging-address=127.0.0.1"],
              });
              const runChildAsync = (cmdArgs) =>
                new Promise((resolveRun, rejectRun) => {
                  const child = spawn(process.execPath, cmdArgs, { encoding: "utf8", env: process.env, stdio: ["ignore", "pipe", "pipe"] });
                  let stdout = "";
                  let stderr = "";
                  child.stdout.on("data", (d) => { stdout += d; });
                  child.stderr.on("data", (d) => { stderr += d; });
                  child.on("error", rejectRun);
                  child.on("close", (status) => resolveRun({ status, stdout, stderr }));
                });
              try {
                const cdpCtx = cdpBrowser.contexts()[0] || (await cdpBrowser.newContext());
                const cdpPage = cdpCtx.pages()[0] || (await cdpCtx.newPage());

                const withAxeUrl = `http://127.0.0.1:${httpPort}/with-axe`;
                await cdpPage.goto(withAxeUrl, { waitUntil: "load" });
                const preWithAxe = await cdpPage.evaluate(() => ({
                  marker: window.axe?.marker,
                  enumerable: Object.getOwnPropertyDescriptor(window, "axe")?.enumerable,
                }));
                assert.equal(preWithAxe.marker, "host-preexisting-axe");
                assert.equal(preWithAxe.enumerable, false);

                const withAxeRun = await runChildAsync([
                  rtSelfPath,
                  "--cdp",
                  String(cdpPort),
                  "--target",
                  withAxeUrl,
                  "--axe",
                  axeArgPath,
                  "--skip-shell-check",
                  "--json",
                  "--no-timestamp",
                ]);
                assert.equal(withAxeRun.status === 0 || withAxeRun.status === 1, true, `R11-11 CDP run failed: ${withAxeRun.stderr}`);
                const withAxeJson = JSON.parse(withAxeRun.stdout);
                assert.ok(
                  (withAxeJson.findings || []).some((f) => f.ruleId === expectedAxeRuleId),
                  `R11-11: injected axe must execute under --cdp (${expectedAxeRuleId}): ${JSON.stringify(withAxeJson.findings)}`
                );

                const postWithAxe = await cdpPage.evaluate(() => {
                  const desc = Object.getOwnPropertyDescriptor(window, "axe");
                  return {
                    hasOwnAxe: Object.prototype.hasOwnProperty.call(window, "axe"),
                    marker: window.axe?.marker,
                    writable: desc?.writable,
                    enumerable: desc?.enumerable,
                    configurable: desc?.configurable,
                    hasSavedSym: Boolean(Object.getOwnPropertyDescriptor(window, Symbol.for("__dsafPrevAxe"))),
                    injectedTags: document.querySelectorAll('script[data-dsaf-injected-axe="1"]').length,
                  };
                });
                assert.equal(postWithAxe.hasOwnAxe, true, "R11-11: pre-existing window.axe must not be deleted after --cdp audit");
                assert.equal(postWithAxe.marker, "host-preexisting-axe", "R11-11: pre-existing window.axe value must be restored");
                assert.equal(postWithAxe.enumerable, false, "R11-11: pre-existing window.axe descriptor attributes must be restored");
                assert.equal(postWithAxe.writable, true);
                assert.equal(postWithAxe.configurable, true);
                assert.equal(postWithAxe.hasSavedSym, false, "R11-11: temporary __dsafPrevAxe symbol must be cleaned up");
                assert.equal(postWithAxe.injectedTags, 0, "R11-11: injected axe script tag must be removed");

                // Clean control: when window.axe did NOT exist before --cdp, delete window.axe on cleanup
                const noAxeUrl = `http://127.0.0.1:${httpPort}/no-axe`;
                await cdpPage.goto(noAxeUrl, { waitUntil: "load" });
                assert.equal(await cdpPage.evaluate(() => "axe" in window), false);

                const noAxeRun = await runChildAsync([
                  rtSelfPath,
                  "--cdp",
                  String(cdpPort),
                  "--target",
                  noAxeUrl,
                  "--axe",
                  axeArgPath,
                  "--skip-shell-check",
                  "--json",
                  "--no-timestamp",
                ]);
                assert.equal(noAxeRun.status === 0 || noAxeRun.status === 1, true, `R11-11 control CDP run failed: ${noAxeRun.stderr}`);
                const noAxeJson = JSON.parse(noAxeRun.stdout);
                assert.ok((noAxeJson.findings || []).some((f) => f.ruleId === expectedAxeRuleId));

                const postNoAxe = await cdpPage.evaluate(() => ({
                  inWindow: "axe" in window,
                  hasDesc: Boolean(Object.getOwnPropertyDescriptor(window, "axe")),
                  hasSavedSym: Boolean(Object.getOwnPropertyDescriptor(window, Symbol.for("__dsafPrevAxe"))),
                  injectedTags: document.querySelectorAll('script[data-dsaf-injected-axe="1"]').length,
                }));
                assert.equal(postNoAxe.inWindow, false, "R11-11 control: injected window.axe must be deleted when absent prior to --cdp");
                assert.equal(postNoAxe.hasDesc, false);
                assert.equal(postNoAxe.hasSavedSym, false);
                assert.equal(postNoAxe.injectedTags, 0);

                // R12-07: configurable getter-only, writable:false, getter+setter restoration, and non-configurable skip
                const getterOnlyUrl = `http://127.0.0.1:${httpPort}/with-axe-getter-only`;
                await cdpPage.goto(getterOnlyUrl, { waitUntil: "load" });
                const getterOnlyRun = await runChildAsync([
                  rtSelfPath,
                  "--cdp",
                  String(cdpPort),
                  "--target",
                  getterOnlyUrl,
                  "--axe",
                  axeArgPath,
                  "--skip-shell-check",
                  "--json",
                  "--no-timestamp",
                ]);
                assert.equal(getterOnlyRun.status === 0 || getterOnlyRun.status === 1, true, `R12-07 getter-only CDP run failed: ${getterOnlyRun.stderr}`);
                const getterOnlyJson = JSON.parse(getterOnlyRun.stdout);
                assert.ok(
                  (getterOnlyJson.findings || []).some((f) => f.ruleId === expectedAxeRuleId),
                  `R12-07: real axe must execute when pre-existing window.axe is configurable getter-only: ${JSON.stringify(getterOnlyJson.findings)}`
                );
                const postGetterOnly = await cdpPage.evaluate(() => {
                  const desc = Object.getOwnPropertyDescriptor(window, "axe");
                  return {
                    hasGet: typeof desc?.get === "function",
                    hasSet: typeof desc?.set === "function",
                    hasValue: Boolean(desc && "value" in desc),
                    enumerable: desc?.enumerable,
                    configurable: desc?.configurable,
                    marker: window.axe?.marker,
                    hasSavedSym: Boolean(Object.getOwnPropertyDescriptor(window, Symbol.for("__dsafPrevAxe"))),
                    injectedTags: document.querySelectorAll('script[data-dsaf-injected-axe="1"]').length,
                  };
                });
                assert.equal(postGetterOnly.hasGet, true, "R12-07: getter-only window.axe getter must be restored");
                assert.equal(postGetterOnly.hasSet, false);
                assert.equal(postGetterOnly.hasValue, false);
                assert.equal(postGetterOnly.enumerable, true);
                assert.equal(postGetterOnly.configurable, true);
                assert.equal(postGetterOnly.marker, "host-getter-only");
                assert.equal(postGetterOnly.hasSavedSym, false);
                assert.equal(postGetterOnly.injectedTags, 0);

                const readonlyUrl = `http://127.0.0.1:${httpPort}/with-axe-readonly`;
                await cdpPage.goto(readonlyUrl, { waitUntil: "load" });
                const readonlyRun = await runChildAsync([
                  rtSelfPath,
                  "--cdp",
                  String(cdpPort),
                  "--target",
                  readonlyUrl,
                  "--axe",
                  axeArgPath,
                  "--skip-shell-check",
                  "--json",
                  "--no-timestamp",
                ]);
                assert.equal(readonlyRun.status === 0 || readonlyRun.status === 1, true, `R12-07 writable:false CDP run failed: ${readonlyRun.stderr}`);
                const readonlyJson = JSON.parse(readonlyRun.stdout);
                assert.ok(
                  (readonlyJson.findings || []).some((f) => f.ruleId === expectedAxeRuleId),
                  `R12-07: real axe must execute when pre-existing window.axe is configurable writable:false: ${JSON.stringify(readonlyJson.findings)}`
                );
                const postReadonly = await cdpPage.evaluate(() => {
                  const desc = Object.getOwnPropertyDescriptor(window, "axe");
                  return {
                    marker: desc?.value?.marker,
                    writable: desc?.writable,
                    enumerable: desc?.enumerable,
                    configurable: desc?.configurable,
                    hasSavedSym: Boolean(Object.getOwnPropertyDescriptor(window, Symbol.for("__dsafPrevAxe"))),
                    injectedTags: document.querySelectorAll('script[data-dsaf-injected-axe="1"]').length,
                  };
                });
                assert.equal(postReadonly.marker, "host-writable-false", "R12-07: writable:false window.axe value must be restored");
                assert.equal(postReadonly.writable, false, "R12-07: writable:false descriptor attribute must be restored");
                assert.equal(postReadonly.enumerable, true);
                assert.equal(postReadonly.configurable, true);
                assert.equal(postReadonly.hasSavedSym, false);
                assert.equal(postReadonly.injectedTags, 0);

                const getterSetterUrl = `http://127.0.0.1:${httpPort}/with-axe-getter-setter`;
                await cdpPage.goto(getterSetterUrl, { waitUntil: "load" });
                const getterSetterRun = await runChildAsync([
                  rtSelfPath,
                  "--cdp",
                  String(cdpPort),
                  "--target",
                  getterSetterUrl,
                  "--axe",
                  axeArgPath,
                  "--skip-shell-check",
                  "--json",
                  "--no-timestamp",
                ]);
                assert.equal(getterSetterRun.status === 0 || getterSetterRun.status === 1, true, `R12-07 getter+setter CDP run failed: ${getterSetterRun.stderr}`);
                const getterSetterJson = JSON.parse(getterSetterRun.stdout);
                assert.ok(
                  (getterSetterJson.findings || []).some((f) => f.ruleId === expectedAxeRuleId),
                  `R12-07: real axe must execute when pre-existing window.axe has getter+setter: ${JSON.stringify(getterSetterJson.findings)}`
                );
                const postGetterSetter = await cdpPage.evaluate(() => {
                  const desc = Object.getOwnPropertyDescriptor(window, "axe");
                  return {
                    setterCalls: window.__dsafAxeSetterCalls,
                    backingMarker: window.__dsafBackingAxe?.marker,
                    axeMarker: window.axe?.marker,
                    hasGet: typeof desc?.get === "function",
                    hasSet: typeof desc?.set === "function",
                    enumerable: desc?.enumerable,
                    configurable: desc?.configurable,
                    hasSavedSym: Boolean(Object.getOwnPropertyDescriptor(window, Symbol.for("__dsafPrevAxe"))),
                    injectedTags: document.querySelectorAll('script[data-dsaf-injected-axe="1"]').length,
                  };
                });
                assert.equal(postGetterSetter.setterCalls, 0, "R12-07: configurable window.axe setter must never be invoked");
                assert.equal(postGetterSetter.backingMarker, "host-getter-setter", "R12-07: backing state must not be mutated");
                assert.equal(postGetterSetter.axeMarker, "host-getter-setter");
                assert.equal(postGetterSetter.hasGet, true);
                assert.equal(postGetterSetter.hasSet, true);
                assert.equal(postGetterSetter.enumerable, false);
                assert.equal(postGetterSetter.configurable, true);
                assert.equal(postGetterSetter.hasSavedSym, false);
                assert.equal(postGetterSetter.injectedTags, 0);

                const ncUrl = `http://127.0.0.1:${httpPort}/with-axe-nonconfigurable`;
                await cdpPage.goto(ncUrl, { waitUntil: "load" });
                const ncRun = await runChildAsync([
                  rtSelfPath,
                  "--cdp",
                  String(cdpPort),
                  "--target",
                  ncUrl,
                  "--axe",
                  axeArgPath,
                  "--skip-shell-check",
                  "--json",
                  "--no-timestamp",
                ]);
                assert.equal(ncRun.status === 0 || ncRun.status === 1, true, `R12-07 non-configurable CDP run failed: ${ncRun.stderr}`);
                const ncJson = JSON.parse(ncRun.stdout);
                assert.ok(
                  !(ncJson.findings || []).some((f) => f.ruleId === "axe/axe-execution-error"),
                  `R12-07: non-configurable window.axe must skip cleanly without axe-execution-error: ${JSON.stringify(ncJson.findings)}`
                );
                const postNc = await cdpPage.evaluate(() => {
                  const desc = Object.getOwnPropertyDescriptor(window, "axe");
                  return {
                    setterCalls: window.__dsafNcSetterCalls,
                    runCalls: window.__dsafNcRunCalls,
                    backingMarker: window.__dsafNcBacking?.marker,
                    configurable: desc?.configurable,
                    hasSavedSym: Boolean(Object.getOwnPropertyDescriptor(window, Symbol.for("__dsafPrevAxe"))),
                    injectedTags: document.querySelectorAll('script[data-dsaf-injected-axe="1"]').length,
                  };
                });
                assert.equal(postNc.setterCalls, 0, "R12-07: non-configurable window.axe setter must not be invoked");
                assert.equal(postNc.runCalls, 0, "R12-07: non-configurable window.axe must skip axe.run");
                assert.equal(postNc.backingMarker, "host-nc");
                assert.equal(postNc.configurable, false);
                assert.equal(postNc.hasSavedSym, false);
                assert.equal(postNc.injectedTags, 0);
              } finally {
                await cdpBrowser.close().catch(() => {});
                await new Promise((r) => r1111Srv.close(r));
              }
            }
          }
        }
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  console.log("AUDIT_RUNTIME_SELF_TEST_PASSED (WCAG 2.2 + keyboard map + Storybook + routes + CDP/RTL/320-1920 + N-of-1 + Wave2)");
  return 0;
}
