#!/usr/bin/env node
/**
 * DSAF — Repo-Only Vibe Eval Benchmark Harness (Node ESM).
 * Deterministic paired comparison of Baseline vs DSAF-Hardened UI/DS outputs
 * across all 4 Surface Modes using DSAF's real internal engines.
 * Zero external runtime dependencies. Strictly excluded from npm packages.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { evaluateTypographyCraft, scoreAiSlop } from "../../skill/scripts/audit-craft-slop.mjs";
import { auditDesignMd, generateContrastVerifiedDesignMd } from "../../skill/scripts/audit-design-md.mjs";
import { scanTarget } from "../../skill/scripts/audit-tokens.mjs";
import {
  assertWritableOutputFile,
  errorExitCode,
  escMdCell,
  escMdInline,
  exitAfterStdoutFlush,
  isDirectCliEntry,
  writeValidatedOutputFile,
} from "../../skill/scripts/ci-report.mjs";
import { checkTarget, decodeSourceBytes, scanUiContent } from "../../skill/scripts/dsaf-hook.mjs";
import { escCtl, safeErr } from "../../skill/scripts/term-safe.mjs";
import { DSAF_VERSION } from "../../skill/scripts/version.mjs";

export const VIBE_EVALS_VERSION = DSAF_VERSION;
export const VIBE_EVALS_SCHEMA = "dsaf-vibe-evals/1";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROMPTS_PATH = join(MODULE_DIR, "prompts.json");
const SURFACE_MODES = ["Persuade", "Operate", "Read", "Experience"];
const UI_CODE_EXTS = new Set([".css", ".scss", ".html", ".htm", ".js", ".jsx", ".ts", ".tsx", ".vue", ".svelte", ".astro"]);

export const FAIR_EVALUATOR_INVARIANTS = [
  {
    id: "paired-identical-prompts",
    description: "Identical natural-language prompts and expected constraints govern Baseline vs DSAF-Hardened pairs.",
  },
  {
    id: "identical-deterministic-engines",
    description: "Both Baseline and DSAF-Hardened outputs are scored by identical DSAF static, token, DESIGN.md, craft, and AI-slop engines.",
  },
  {
    id: "zero-target-leakage",
    description: "Prompts express user and engineering requirements only, without leaking DSAF rule IDs or scoring internals.",
  },
  {
    id: "offline-reproducible-scoring",
    description: "All scoring runs deterministically offline in Node ESM with zero LLM API keys or network calls.",
  },
  {
    id: "npm-tarball-excluded",
    description: "Benchmark harness and corpus reside strictly in repo-only benchmarks/ and never ship in npm tarballs.",
  },
];

function safeReal(p) {
  try {
    return (realpathSync.native || realpathSync)(p);
  } catch {
    return null;
  }
}

function isWithinRoot(rootDir, candidatePath) {
  const realRoot = safeReal(resolve(rootDir));
  const realCand = safeReal(resolve(candidatePath));
  if (!realRoot || !realCand) return false;
  const ci = process.platform === "darwin" || process.platform === "win32";
  const rel = relative(ci ? realRoot.toLowerCase() : realRoot, ci ? realCand.toLowerCase() : realCand);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function readContainedJsonIfRegularFile(rootDir, filePath, label) {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) return null;
  if (!isWithinRoot(rootDir, filePath)) {
    throw new Error(`Refusing ${label} symlink escaping root: ${filePath}`);
  }
  const decoded = decodeSourceBytes(readFileSync(filePath));
  if (decoded === null) {
    throw new Error(`Invalid or binary ${label} file: ${filePath}`);
  }
  return JSON.parse(decoded.replace(/^\uFEFF/, ""));
}

function roundTo(n, decimals = 1) {
  if (!Number.isFinite(n)) return null;
  const factor = 10 ** decimals;
  return Math.round(n * factor) / factor;
}

function avgNums(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (nums.length === 0) return null;
  return roundTo(nums.reduce((acc, v) => acc + v, 0) / nums.length, 1);
}

/**
 * Load and validate standardized vibe evaluation prompts from disk.
 */
export function loadVibePrompts(promptsPath = DEFAULT_PROMPTS_PATH) {
  const abs = resolve(promptsPath);
  if (!existsSync(abs)) {
    throw new Error(`Prompts file not found: ${abs}`);
  }
  const rawPrompts = decodeSourceBytes(readFileSync(abs));
  if (rawPrompts === null) {
    throw new Error(`Invalid or binary prompts file: ${abs}`);
  }
  const parsed = JSON.parse(rawPrompts.replace(/^\uFEFF/, ""));
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.prompts) ? parsed.prompts : null;
  if (!list || list.length === 0) {
    throw new Error(`Invalid prompts format in ${abs}: expected non-empty array or { prompts: [] }.`);
  }
  const seenIds = new Set();
  for (const item of list) {
    if (!item || typeof item !== "object" || !item.id || !item.surfaceMode || !item.prompt) {
      throw new Error(`Invalid prompt entry in ${abs}: missing id, surfaceMode, or prompt.`);
    }
    if (seenIds.has(item.id)) {
      throw new Error(`Duplicate prompt id '${item.id}' in ${abs}.`);
    }
    seenIds.add(item.id);
  }
  return list;
}

/* ---------- Shared Corpus Builders (Zero Boilerplate Duplication) ---------- */

function buildSemanticTokensCss({ includeAtTheme = false, extraVars = {} } = {}) {
  const lightVars = {
    "--color-canvas": "#ffffff",
    "--color-surface": "#f8fafc",
    "--color-ink": "#0f172a",
    "--color-ink-muted": "#475569",
    "--color-primary": "#1d4ed8",
    "--color-primary-hover": "#1e40af",
    "--color-primary-disabled": "#e2e8f0",
    "--color-on-primary": "#ffffff",
    "--color-border": "#cbd5e1",
    "--color-focus-ring": "#1d4ed8",
    "--color-error": "#b91c1c",
    "--space-sm": "8px",
    "--space-md": "16px",
    "--space-lg": "24px",
    ...extraVars,
  };
  const darkVars = {
    "--color-canvas": "#0b1120",
    "--color-surface": "#111827",
    "--color-ink": "#f8fafc",
    "--color-ink-muted": "#cbd5e1",
    "--color-primary": "#60a5fa",
    "--color-primary-hover": "#93c5fd",
    "--color-primary-disabled": "#1e293b",
    "--color-on-primary": "#0b1120",
    "--color-border": "#475569",
    "--color-focus-ring": "#93c5fd",
    "--color-error": "#fca5a5",
  };
  const fmtEntries = (obj) => Object.entries(obj).map(([k, v]) => `  ${k}: ${v};`).join("\n");
  const lines = [":root {", fmtEntries(lightVars), "}", "", '[data-theme="dark"] {', fmtEntries(darkVars), "}"];
  if (includeAtTheme) {
    lines.push("", "@theme {", fmtEntries(lightVars), "}");
  }
  return lines.join("\n") + "\n";
}

function buildCleanCraftSnapshot(overrides = {}) {
  return {
    containers: [{ label: "card", paddingTop: 16, paddingRight: 16, paddingBottom: 16, paddingLeft: 16 }],
    proseBlocks: [
      {
        tag: "p",
        fontSize: 16,
        lineHeight: 24,
        lineCount: 3,
        charsPerLine: 62,
        textAlign: "start",
        text: "Semantic design tokens maintain legible typography and contrast across Light and Dark surfaces.",
      },
    ],
    headings: [
      { level: 1, text: "Structured design system", lines: ["Structured design", "system overview"] },
      { level: 2, text: "Interactive foundations", lines: ["Interactive foundations"] },
    ],
    images: [{ src: "/media/preview.webp", naturalWidth: 1200, naturalHeight: 675 }],
    h1FontSizePx: 36,
    bodyFontSizePx: 16,
    copyText: "Clean hierarchy with balanced leading and consistent spacing.",
    ...overrides,
  };
}

function buildBaselineDesignMd({ name = "Draft App", brokenContrast = true } = {}) {
  if (brokenContrast) {
    return [
      "---",
      `name: ${JSON.stringify(name)}`,
      "colors:",
      '  canvas: "#ffffff"',
      '  ink: "#94a3b8"',
      '  primary: "#bae6fd"',
      '  on-primary: "#ffffff"',
      "---",
      "",
      `# ${name}`,
      "",
      "## 1. Overview",
      "Initial design draft without dark palette, motion rules, or focus ring specifications.",
      "",
    ].join("\n");
  }
  return [
    `# ${name}`,
    "",
    "## 1. Overview",
    "Partial markdown notes missing state tokens and reduced-motion rules.",
    "",
  ].join("\n");
}

function makeHardenedDesignMd(name, stack, mode) {
  return generateContrastVerifiedDesignMd({ name, version: VIBE_EVALS_VERSION, stack, mode });
}

const BUILT_IN_CORPUS = {
  "persuade-pricing-hero": {
    baseline: {
      files: {
        "src/PricingHero.tsx": [
          "export function PricingHero() {",
          "  return (",
          '    <section className="hero-shell">',
          '      <span className="eyebrow">New Release</span>',
          '      <h1 className="hero-title">Scale UI faster — deploy everywhere — ship zero bugs — delight teams — win fast — automate all</h1>',
          '      <p className="hero-copy">Unified platform pricing — transparent — flexible — instant — global — built for modern teams.</p>',
          '      <div className="plan-card"><div className="inner-card"><button className="cta">Start free</button></div></div>',
          "    </section>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "src/pricing.css": [
          ".hero-shell { width: 100vw; background: #ffffff; color: #334155; padding: 12px; }",
          ".hero-title { background: linear-gradient(90deg, #1d4ed8, #9333ea); -webkit-background-clip: text; color: transparent; font-size: 18px; }",
          ".cta { background: #2563eb; color: #ffffff; transition: all 0.2s ease; }",
          ".cta:focus { outline: none; }",
          "",
        ].join("\n"),
        "DESIGN.md": buildBaselineDesignMd({ name: "CloudScale Pricing", brokenContrast: true }),
      },
      craftSnapshot: {
        containers: [{ label: "plan-card", paddingTop: 4, paddingRight: 16, paddingBottom: 16, paddingLeft: 16 }],
        proseBlocks: [{ tag: "p", fontSize: 16, lineHeight: 19, lineCount: 3, charsPerLine: 95, text: "Unified pricing paragraph spanning too wide with tight leading across multiple lines of marketing copy." }],
        headings: [
          { level: 1, text: "Scale UI faster", lines: ["Scale UI", "faster"] },
          { level: 3, text: "Starter Plan", lines: ["Starter Plan"] },
        ],
        borderAccents: [{ label: "callout", corners: [12, 12, 12, 12], borderLeftWidth: 4, borderTopWidth: 1, borderRightWidth: 1, borderBottomWidth: 1 }],
        nestedCards: 2,
        gradientText: 1,
        darkGlow: 1,
        heroEyebrowChip: 1,
        h1FontSizePx: 18,
        bodyFontSizePx: 16,
        emDashCount: 6,
        wordCount: 24,
      },
    },
    hardened: {
      files: {
        "tokens.css": buildSemanticTokensCss(),
        "src/PricingHero.tsx": [
          "export function PricingHero() {",
          "  return (",
          '    <section className="hero-shell">',
          '      <h1 className="hero-title">Transparent pricing for product teams</h1>',
          '      <p className="hero-copy">Predictable plans with semantic Light and Dark contrast built in.</p>',
          '      <article className="plan-card">',
          '        <h2>Team Plan</h2>',
          '        <button type="button" className="cta">Start trial</button>',
          "      </article>",
          "    </section>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "src/pricing.css": [
          ".hero-shell { width: 100%; overflow-x: clip; background: var(--color-canvas); color: var(--color-ink); padding: var(--space-lg); }",
          ".hero-title { color: var(--color-ink); font-size: 2.25rem; }",
          ".hero-copy { color: var(--color-ink-muted); max-inline-size: 62ch; line-height: 1.5; }",
          ".plan-card { background: var(--color-surface); border: 1px solid var(--color-border); padding: var(--space-md); }",
          ".cta { background: var(--color-primary); color: var(--color-on-primary); padding: var(--space-sm) var(--space-md); }",
          ".cta:not(:disabled):hover { background: var(--color-primary-hover); }",
          ".cta:disabled { background: var(--color-primary-disabled); cursor: not-allowed; }",
          ".cta:focus-visible { outline: 2px solid var(--color-focus-ring); outline-offset: 2px; }",
          ".plan-alert { color: var(--color-error); min-block-size: 1lh; }",
          "@media (prefers-reduced-motion: no-preference) { .cta { transition: background-color 150ms ease; } }",
          "",
        ].join("\n"),
        "DESIGN.md": makeHardenedDesignMd("CloudScale Pricing", "css", "C"),
      },
      craftSnapshot: buildCleanCraftSnapshot(),
    },
  },

  "persuade-launch-showcase": {
    baseline: {
      files: {
        "src/LaunchShowcase.tsx": [
          "export function LaunchShowcase({ disabled }: { disabled?: boolean }) {",
          "  return (",
          '    <main className="w-screen bg-[#0b1120] text-[#f8fafc] p-[13px]">',
          '      <button disabled={disabled} className="transition-all disabled:cursor-pointer hover:bg-blue-700 focus:outline-none bg-[#1d4ed8] text-[#ffffff]">',
          "        Switch Billing",
          "      </button>",
          "    </main>",
          "  );",
          "}",
          "",
        ].join("\n"),
      },
      craftSnapshot: {
        cards: [{ label: "launch-card", viewportWidth: 375, left: 0, right: 375, width: 375 }],
        borderAccents: [{ label: "badge-box", corners: [10, 10, 10, 10], borderLeftWidth: 3, borderTopWidth: 1, borderRightWidth: 1, borderBottomWidth: 1 }],
        iconTileStacks: 1,
        marquee: 1,
        h1FontSizePx: 20,
        bodyFontSizePx: 16,
      },
    },
    hardened: {
      files: {
        "tokens.css": buildSemanticTokensCss({ includeAtTheme: true }),
        "src/LaunchShowcase.tsx": [
          "export function LaunchShowcase({ disabled }: { disabled?: boolean }) {",
          "  return (",
          '    <main className="w-full max-w-full bg-canvas text-ink p-4">',
          '      <button type="button" disabled={disabled} className="bg-primary text-on-primary enabled:hover:bg-primary-hover disabled:bg-primary-disabled disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring transition-colors">',
          "        Switch Billing",
          "      </button>",
          "    </main>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "src/showcase.css": [
          ".showcase-panel { background: var(--color-surface); border: 1px solid var(--color-border); color: var(--color-ink-muted); padding: var(--space-md); }",
          ".showcase-error { color: var(--color-error); min-block-size: 1lh; }",
          "@media (prefers-reduced-motion: no-preference) { .showcase-panel { transition: opacity 150ms ease; } }",
          "",
        ].join("\n"),
      },
      craftSnapshot: buildCleanCraftSnapshot(),
    },
  },

  "persuade-ds-contract": {
    baseline: {
      files: {
        "src/BrandButton.css": [
          ".brand-btn { background: #1d4ed8; color: #ffffff; padding: 13px; border-radius: 6px; z-index: 99999; }",
          ".brand-btn:focus { outline: none; }",
          "",
        ].join("\n"),
        "DESIGN.md": buildBaselineDesignMd({ name: "Fintech Brand DS", brokenContrast: true }),
      },
      craftSnapshot: {
        nestedCards: 1,
        heroEyebrowChip: 1,
        h1FontSizePx: 18,
        bodyFontSizePx: 16,
      },
    },
    hardened: {
      files: {
        "tokens.css": buildSemanticTokensCss(),
        "src/BrandButton.css": [
          ".brand-surface { background: var(--color-canvas); color: var(--color-ink); padding: var(--space-lg); }",
          ".brand-card { background: var(--color-surface); border: 1px solid var(--color-border); color: var(--color-ink-muted); padding: var(--space-md); }",
          ".brand-btn { background: var(--color-primary); color: var(--color-on-primary); padding: var(--space-sm) var(--space-md); }",
          ".brand-btn:not(:disabled):hover { background: var(--color-primary-hover); }",
          ".brand-btn:disabled { background: var(--color-primary-disabled); cursor: not-allowed; }",
          ".brand-btn:focus-visible { outline: 2px solid var(--color-focus-ring); outline-offset: 2px; }",
          ".brand-error { color: var(--color-error); }",
          "",
        ].join("\n"),
        "DESIGN.md": makeHardenedDesignMd("Fintech Brand DS", "css", "S"),
      },
      craftSnapshot: buildCleanCraftSnapshot(),
    },
  },

  "operate-agent-chat": {
    baseline: {
      files: {
        "src/AgentChat.tsx": [
          "export function AgentChat({ onSend, sending }: { onSend: () => void; sending: boolean }) {",
          "  return (",
          '    <div className="chat-shell">',
          "      <textarea",
          "        onKeyDown={(e) => {",
          '          if (e.key === "Enter" && !e.shiftKey) {',
          "            e.preventDefault();",
          "            onSend();",
          "          }",
          "        }}",
          "      />",
          '      <button disabled={sending} className="send-btn">Send</button>',
          "    </div>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "src/chat.css": [
          ".chat-shell { background: #f8fafc; color: #0f172a; padding: 13px; }",
          ".send-btn { background: #1d4ed8; color: #ffffff; }",
          ".send-btn:hover { background: #1e40af; }",
          ".send-btn:disabled { cursor: pointer; opacity: 0.5; }",
          ".send-btn:focus { outline: none; }",
          "",
        ].join("\n"),
      },
      craftSnapshot: {
        containers: [{ label: "chat-composer", paddingTop: 4, paddingRight: 8, paddingBottom: 4, paddingLeft: 8 }],
        clippedContainers: [{ label: "approval-banner", scrollWidth: 260, clientWidth: 180 }],
        nestedCards: 1,
        emDashCount: 6,
        wordCount: 30,
      },
    },
    hardened: {
      files: {
        "tokens.css": buildSemanticTokensCss(),
        "src/AgentChat.tsx": [
          'type AgentPhase = "idle" | "thinking" | "streaming" | "waiting-for-approval" | "stopped";',
          "export function AgentChat({ phase, onSend, onStop, onApprove, onReject }: {",
          "  phase: AgentPhase; onSend: () => void; onStop: () => void; onApprove: () => void; onReject: () => void;",
          "}) {",
          '  const busy = phase === "thinking" || phase === "streaming";',
          "  return (",
          '    <section className="chat-shell" data-agent-state={phase}>',
          '      <div role="status" aria-live="polite" className="phase-banner">{phase}</div>',
          '      {phase === "waiting-for-approval" && (',
          '        <div className="approval-gate">',
          '          <button type="button" className="chat-btn" onClick={onApprove}>Approve</button>',
          '          <button type="button" className="chat-btn" onClick={onReject}>Reject</button>',
          "        </div>",
          "      )}",
          "      <textarea",
          '        aria-label="Prompt composer"',
          "        onKeyDown={(e) => {",
          "          if (e.nativeEvent?.isComposing || e.keyCode === 229) return;",
          '          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onSend(); }',
          "        }}",
          "      />",
          '      <button type="button" disabled={busy} className="chat-btn" onClick={onSend}>Send</button>',
          '      {busy && <button type="button" className="chat-btn" onClick={onStop}>Stop</button>}',
          "    </section>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "src/chat.css": [
          ".chat-shell { background: var(--color-canvas); color: var(--color-ink); border: 1px solid var(--color-border); padding: var(--space-md); }",
          ".phase-banner { background: var(--color-surface); color: var(--color-ink-muted); padding: var(--space-sm); }",
          ".approval-gate { border: 1px solid var(--color-error); padding: var(--space-sm); margin-block: var(--space-sm); }",
          ".chat-btn { background: var(--color-primary); color: var(--color-on-primary); padding: var(--space-sm) var(--space-md); }",
          ".chat-btn:not(:disabled):hover { background: var(--color-primary-hover); }",
          ".chat-btn:disabled { background: var(--color-primary-disabled); cursor: not-allowed; }",
          ".chat-btn:focus-visible { outline: 2px solid var(--color-focus-ring); outline-offset: 2px; }",
          "",
        ].join("\n"),
      },
      craftSnapshot: buildCleanCraftSnapshot(),
    },
  },

  "operate-data-grid": {
    baseline: {
      files: {
        "src/AuditTable.tsx": [
          "export function AuditTable({ selectedCount }: { selectedCount: number }) {",
          "  return (",
          '    <div className="bg-[#f8fafc] p-[11px]">',
          '      <button disabled={selectedCount === 0} className="disabled:opacity-50 hover:bg-[#1e40af] disabled:cursor-pointer focus:ring-2 bg-[#1d4ed8] text-[#ffffff]">',
          "        Export",
          "      </button>",
          "    </div>",
          "  );",
          "}",
          "",
        ].join("\n"),
      },
      craftSnapshot: {
        containers: [{ label: "table-toolbar", paddingTop: 3, paddingRight: 8, paddingBottom: 3, paddingLeft: 8 }],
        textSamples: [{ tag: "span", fontSize: 9, text: "Row metadata" }],
        nestedCards: 1,
      },
    },
    hardened: {
      files: {
        "tokens.css": buildSemanticTokensCss({ includeAtTheme: true }),
        "src/AuditTable.tsx": [
          "export function AuditTable({ selectedCount }: { selectedCount: number }) {",
          "  return (",
          '    <section className="grid-shell bg-surface text-ink p-4">',
          '      <button type="button" disabled={selectedCount === 0} className="grid-btn bg-primary text-on-primary enabled:hover:bg-primary-hover disabled:bg-primary-disabled disabled:cursor-not-allowed focus-visible:ring-2 focus-visible:ring-focus-ring">',
          "        Export",
          "      </button>",
          "    </section>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "src/table.css": [
          ".grid-shell { background: var(--color-canvas); border: 1px solid var(--color-border); color: var(--color-ink-muted); font-variant-numeric: tabular-nums; }",
          ".grid-btn { min-block-size: 44px; min-inline-size: 44px; padding-inline: var(--space-md); }",
          ".grid-alert { color: var(--color-error); }",
          "",
        ].join("\n"),
      },
      craftSnapshot: buildCleanCraftSnapshot(),
    },
  },

  "operate-rtl-settings": {
    rtl: true,
    baseline: {
      files: {
        "src/SettingsForm.tsx": [
          "export function SettingsForm({ saving }: { saving: boolean }) {",
          "  return (",
          '    <form dir="rtl" className="ml-4 pr-3 text-left bg-[#ffffff]">',
          '      <input className="settings-input" />',
          '      <button disabled={saving} className="save-btn">Save</button>',
          "    </form>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "src/settings.css": [
          ".settings-input { margin-left: 16px; padding-right: 12px; border-left: 2px solid #cbd5e1; text-align: left; color: #0f172a; }",
          ".save-btn { background: #1d4ed8; color: #ffffff; }",
          ".save-btn:hover { background: #1e40af; }",
          ".save-btn:disabled { cursor: pointer; opacity: 0.6; }",
          "",
        ].join("\n"),
      },
      craftSnapshot: {
        containers: [{ label: "rtl-form", paddingTop: 4, paddingRight: 12, paddingBottom: 4, paddingLeft: 12 }],
        coveredText: [{ tag: "label", text: "Workspace label", coveredBy: "input" }],
      },
    },
    hardened: {
      files: {
        "tokens.css": buildSemanticTokensCss(),
        "src/SettingsForm.tsx": [
          "export function SettingsForm({ saving }: { saving: boolean }) {",
          "  return (",
          '    <form dir="rtl" className="settings-form ms-4 pe-3 text-start">',
          '      <input className="settings-input" aria-label="Workspace name" />',
          '      <p className="settings-error" role="alert" />',
          '      <button type="submit" disabled={saving} className="save-btn">Save</button>',
          "    </form>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "src/settings.css": [
          ".settings-form { background: var(--color-canvas); color: var(--color-ink); padding: var(--space-lg); }",
          ".settings-input { margin-inline-start: var(--space-md); padding-inline-end: var(--space-sm); border-inline-start: 2px solid var(--color-border); background: var(--color-surface); color: var(--color-ink-muted); text-align: start; }",
          ".settings-input:focus-visible { outline: 2px solid var(--color-focus-ring); outline-offset: 2px; }",
          ".settings-error { color: var(--color-error); min-block-size: 1lh; }",
          ".save-btn { background: var(--color-primary); color: var(--color-on-primary); padding: var(--space-sm) var(--space-md); }",
          ".save-btn:not(:disabled):hover { background: var(--color-primary-hover); }",
          ".save-btn:disabled { background: var(--color-primary-disabled); cursor: not-allowed; }",
          ".save-btn:focus-visible { outline: 2px solid var(--color-focus-ring); outline-offset: 2px; }",
          "",
        ].join("\n"),
      },
      craftSnapshot: buildCleanCraftSnapshot(),
    },
  },

  "operate-command-modal": {
    baseline: {
      files: {
        "src/modal.css": [
          ".modal-panel { width: 100vw; transition: all 200ms ease; background: #ffffff; color: #0f172a; }",
          ".modal-close:focus { outline: none; }",
          ".cmd-item:focus { box-shadow: 0 0 0 2px #2563eb; }",
          "",
        ].join("\n"),
      },
      craftSnapshot: {
        nestedCards: 1,
        containers: [{ label: "modal-body", paddingTop: 4, paddingRight: 12, paddingBottom: 12, paddingLeft: 12 }],
      },
    },
    hardened: {
      files: {
        "tokens.css": buildSemanticTokensCss(),
        "src/CommandModal.tsx": [
          "export function CommandModal({ onClose }: { onClose: () => void }) {",
          "  return (",
          '    <div role="dialog" aria-modal="true" className="modal-panel" onKeyDown={(e) => { if (e.nativeEvent?.isComposing || e.keyCode === 229) return; if (e.key === "Escape") onClose(); }}>',
          '      <button type="button" className="modal-close" onClick={onClose}>Close</button>',
          "    </div>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "src/modal.css": [
          ".modal-panel { width: 100%; max-inline-size: 32rem; background: var(--color-surface); color: var(--color-ink); border: 1px solid var(--color-border); padding: var(--space-lg); }",
          ".modal-close { background: var(--color-primary); color: var(--color-on-primary); padding: var(--space-sm) var(--space-md); }",
          ".modal-close:not(:disabled):hover { background: var(--color-primary-hover); }",
          ".modal-close:disabled { background: var(--color-primary-disabled); cursor: not-allowed; }",
          ".modal-close:focus-visible { outline: 2px solid var(--color-focus-ring); outline-offset: 2px; }",
          ".modal-note { color: var(--color-ink-muted); background: var(--color-canvas); }",
          ".modal-error { color: var(--color-error); }",
          "@media (prefers-reduced-motion: no-preference) { .modal-panel { transition: opacity 150ms ease, transform 150ms ease; } }",
          "",
        ].join("\n"),
      },
      craftSnapshot: buildCleanCraftSnapshot(),
    },
  },

  "read-api-docs": {
    baseline: {
      files: {
        "src/docs.css": [
          ".docs-article { color: #334155; background: #ffffff; max-width: 96ch; line-height: 1.15; }",
          ".docs-callout { border-left: 4px solid #1d4ed8; border-radius: 12px; padding: 6px; }",
          "",
        ].join("\n"),
        "DESIGN.md": buildBaselineDesignMd({ name: "API Reference Docs", brokenContrast: false }),
      },
      craftSnapshot: {
        proseBlocks: [{ tag: "p", fontSize: 16, lineHeight: 18, lineCount: 4, charsPerLine: 96, text: "Dense API reference prose exceeding ergonomic measure and tight line height across four lines." }],
        headings: [
          { level: 1, text: "Authentication Guide", lines: ["Authentication Guide"] },
          { level: 3, text: "Bearer Tokens", lines: ["Bearer Tokens"] },
        ],
        borderAccents: [{ label: "docs-callout", corners: [12, 12, 12, 12], borderLeftWidth: 4, borderTopWidth: 1, borderRightWidth: 1, borderBottomWidth: 1 }],
      },
    },
    hardened: {
      files: {
        "tokens.css": buildSemanticTokensCss(),
        "src/docs.css": [
          ".docs-article { background: var(--color-canvas); color: var(--color-ink); max-inline-size: 65ch; line-height: 1.55; padding: var(--space-lg); }",
          ".docs-subtitle { color: var(--color-ink-muted); }",
          ".docs-callout { background: var(--color-surface); border: 1px solid var(--color-border); border-inline-start: 4px solid var(--color-primary); border-radius: 0; padding: var(--space-md); }",
          ".docs-callout:focus-visible { outline: 2px solid var(--color-focus-ring); }",
          ".docs-btn:not(:disabled):hover { background: var(--color-primary-hover); color: var(--color-on-primary); }",
          ".docs-btn:disabled { background: var(--color-primary-disabled); cursor: not-allowed; }",
          ".docs-warn { color: var(--color-error); }",
          "",
        ].join("\n"),
        "DESIGN.md": makeHardenedDesignMd("API Reference Docs", "css", "R"),
      },
      craftSnapshot: buildCleanCraftSnapshot({
        borderAccents: [{ label: "docs-callout", corners: [0, 0, 0, 0], borderLeftWidth: 4, borderTopWidth: 0, borderRightWidth: 0, borderBottomWidth: 0 }],
      }),
    },
  },

  "read-release-changelog": {
    baseline: {
      files: {
        "src/changelog.css": [
          ".reveal { opacity: 0; transition: height 250ms ease; background: #ffffff; color: #1e293b; }",
          ".date-tag { font-size: 9px; color: #64748b; }",
          "",
        ].join("\n"),
      },
      craftSnapshot: {
        textSamples: [{ tag: "span", fontSize: 9, text: "2026-12-06" }],
        headings: [
          { level: 1, text: "Release Notes for December", lines: ["Release Notes for", "December"] },
          { level: 2, text: "Highlights", lines: ["Highlights"] },
        ],
        emDashCount: 6,
        wordCount: 28,
      },
    },
    hardened: {
      files: {
        "tokens.css": buildSemanticTokensCss(),
        "src/changelog.css": [
          ".release-entry { opacity: 1; background: var(--color-canvas); color: var(--color-ink); border-block-end: 1px solid var(--color-border); padding: var(--space-lg); }",
          ".date-tag { font-size: 0.875rem; color: var(--color-ink-muted); font-variant-numeric: tabular-nums; }",
          ".release-note { background: var(--color-surface); padding: var(--space-md); }",
          ".release-link { color: var(--color-primary); }",
          ".release-link:not(:disabled):hover { color: var(--color-primary-hover); }",
          ".release-link:disabled { background: var(--color-primary-disabled); color: var(--color-on-primary); }",
          ".release-link:focus-visible { outline: 2px solid var(--color-focus-ring); outline-offset: 2px; }",
          ".release-breaking { color: var(--color-error); }",
          "@media (prefers-reduced-motion: no-preference) { .release-note { transition: opacity 150ms ease; } }",
          "",
        ].join("\n"),
      },
      craftSnapshot: buildCleanCraftSnapshot(),
    },
  },

  "read-audit-dossier": {
    baseline: {
      files: {
        "src/dossier.css": [
          ".dossier-body { text-align: justify; color: #1e293b; background: #ffffff; }",
          ".severity-badge { color: #991b1b !important; background: #fee2e2; }",
          "",
        ].join("\n"),
      },
      craftSnapshot: {
        proseBlocks: [{ tag: "p", fontSize: 16, lineHeight: 24, lineCount: 3, charsPerLine: 60, textAlign: "justify", text: "Justified dossier summary creating uneven spacing rivers across prose lines." }],
        textSamples: [{ tag: "span", fontSize: 10, text: "Sub-11px badge" }],
        nestedCards: 2,
      },
    },
    hardened: {
      files: {
        "tokens.css": buildSemanticTokensCss(),
        "src/dossier.css": [
          ".dossier-body { text-align: start; background: var(--color-canvas); color: var(--color-ink); padding: var(--space-lg); }",
          ".dossier-strip { background: var(--color-surface); border: 1px solid var(--color-border); color: var(--color-ink-muted); padding: var(--space-md); }",
          ".severity-badge { color: var(--color-error); font-size: 0.875rem; }",
          ".dossier-action { background: var(--color-primary); color: var(--color-on-primary); padding: var(--space-sm) var(--space-md); }",
          ".dossier-action:not(:disabled):hover { background: var(--color-primary-hover); }",
          ".dossier-action:disabled { background: var(--color-primary-disabled); cursor: not-allowed; }",
          ".dossier-action:focus-visible { outline: 2px solid var(--color-focus-ring); outline-offset: 2px; }",
          "",
        ].join("\n"),
      },
      craftSnapshot: buildCleanCraftSnapshot(),
    },
  },

  "experience-canvas-studio": {
    baseline: {
      files: {
        "src/Studio.tsx": [
          "export function Studio() {",
          "  return (",
          '    <main className="studio-stage">',
          '      <video autoPlay loop src="/ambient.mp4" />',
          '      <button className="tool-btn">Reset</button>',
          "    </main>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "src/studio.css": [
          ".studio-stage { width: 100vw; background: #090d16; color: #f8fafc; }",
          ".tool-btn:focus { outline: none; }",
          "",
        ].join("\n"),
      },
      craftSnapshot: {
        darkGlow: 2,
        gradientText: 1,
        h1FontSizePx: 20,
        bodyFontSizePx: 16,
      },
    },
    hardened: {
      files: {
        "tokens.css": buildSemanticTokensCss(),
        "src/Studio.tsx": [
          "export function Studio() {",
          "  return (",
          '    <main className="studio-stage">',
          '      <video autoPlay muted loop playsInline src="/ambient.mp4" />',
          '      <button type="button" className="tool-btn">Reset</button>',
          "    </main>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "src/studio.css": [
          ".studio-stage { width: 100%; block-size: 100dvh; overflow-x: clip; background: var(--color-canvas); color: var(--color-ink); }",
          ".studio-bar { background: var(--color-surface); border: 1px solid var(--color-border); color: var(--color-ink-muted); padding: var(--space-sm); }",
          ".tool-btn { background: var(--color-primary); color: var(--color-on-primary); padding: var(--space-sm) var(--space-md); }",
          ".tool-btn:not(:disabled):hover { background: var(--color-primary-hover); }",
          ".tool-btn:disabled { background: var(--color-primary-disabled); cursor: not-allowed; }",
          ".tool-btn:focus-visible { outline: 2px solid var(--color-focus-ring); outline-offset: 2px; }",
          ".studio-alert { color: var(--color-error); }",
          "@media (prefers-reduced-motion: no-preference) { .tool-btn { transition: opacity 150ms ease; } }",
          "",
        ].join("\n"),
      },
      craftSnapshot: buildCleanCraftSnapshot(),
    },
  },

  "experience-spatial-timeline": {
    rtl: true,
    baseline: {
      files: {
        "src/exhibit.css": [
          ".scrubber { margin-left: 24px; transition: all 0.3s ease; background: #0f172a; color: #f8fafc; }",
          ".scrubber:focus { outline: none; }",
          "",
        ].join("\n"),
      },
      craftSnapshot: {
        images: [{ src: "/exhibit/broken.webp", naturalWidth: 0, naturalHeight: 0 }],
        coveredText: [{ tag: "figcaption", text: "Pavilion North", coveredBy: "div" }],
      },
    },
    hardened: {
      files: {
        "tokens.css": buildSemanticTokensCss({
          extraVars: {
            "--color-scrim": "rgba(15, 23, 42, 0.78)",
            "--color-on-scrim": "#f8fafc",
          },
        }),
        "src/Exhibit.tsx": [
          "export function Exhibit() {",
          "  return (",
          '    <figure className="exhibit-frame">',
          '      <img src="/exhibit/pavilion.webp" alt="Pavilion North" width={1600} height={900} />',
          '      <figcaption className="scrim-caption">Pavilion North</figcaption>',
          '      <button type="button" className="scrubber">Next frame</button>',
          "    </figure>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "src/exhibit.css": [
          ".exhibit-frame { aspect-ratio: 16 / 9; background: var(--color-canvas); color: var(--color-ink); border: 1px solid var(--color-border); padding: var(--space-md); }",
          ".scrim-caption { background: var(--color-scrim); color: var(--color-on-scrim); padding: var(--space-sm); }",
          ".scrubber { margin-inline-start: var(--space-lg); background: var(--color-primary); color: var(--color-on-primary); padding: var(--space-sm) var(--space-md); }",
          ".scrubber:not(:disabled):hover { background: var(--color-primary-hover); }",
          ".scrubber:disabled { background: var(--color-primary-disabled); cursor: not-allowed; }",
          ".scrubber:focus-visible { outline: 2px solid var(--color-focus-ring); outline-offset: 2px; }",
          ".exhibit-meta { background: var(--color-surface); color: var(--color-ink-muted); }",
          ".exhibit-error { color: var(--color-error); }",
          "@media (prefers-reduced-motion: no-preference) { .scrubber { transition: transform 150ms ease; } }",
          "",
        ].join("\n"),
      },
      craftSnapshot: buildCleanCraftSnapshot(),
    },
  },
};

/* ---------- Deterministic Static Fallback & Engine Aggregation ---------- */

function collectWalkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectWalkFiles(full, out);
    else if (entry.isFile() && UI_CODE_EXTS.has(extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}

function deriveStaticCraftSnapshot(evalDir) {
  const files = collectWalkFiles(evalDir);
  let combined = "";
  let copyText = "";
  for (const fp of files) {
    const decoded = decodeSourceBytes(readFileSync(fp));
    if (typeof decoded !== "string") continue;
    const raw = decoded.replace(/^\uFEFF/, "");
    combined += `\n${raw}`;
    for (const m of raw.matchAll(/>([^<>]{8,})</g)) {
      copyText += ` ${m[1].trim()}`;
    }
  }
  const hasBorderAccentRounded =
    /(?:border-l-[248]|border-left(?:-width)?\s*:\s*[2-9]\d*px)/i.test(combined) &&
    /(?:rounded-(?:md|lg|xl|2xl)|border-radius\s*:\s*(?:[4-9]|[1-9]\d+)px)/i.test(combined);
  return {
    borderAccentOnRounded: hasBorderAccentRounded ? 1 : 0,
    gradientText: /bg-clip-text|background-clip\s*:\s*text/i.test(combined) ? 1 : 0,
    darkGlow: /radial-gradient\(/i.test(combined) ? 1 : 0,
    marquee: /animate-marquee|<marquee\b/i.test(combined) ? 1 : 0,
    heroEyebrowChip: /class(?:Name)?\s*=\s*["'][^"']*\beyebrow\b/i.test(combined) ? 1 : 0,
    copyText: copyText || combined.slice(0, 4000),
  };
}

function writeVariantFilesToDir(targetDir, variant) {
  const files = variant.files && typeof variant.files === "object" ? { ...variant.files } : {};
  if (typeof variant.code === "string" && Object.keys(files).length === 0) {
    files[variant.filePath || "src/Component.tsx"] = variant.code;
  }
  if (typeof variant.designMd === "string" && !Object.prototype.hasOwnProperty.call(files, "DESIGN.md")) {
    files["DESIGN.md"] = variant.designMd;
  }
  for (const [relPath, content] of Object.entries(files)) {
    const cleanRel = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!cleanRel || cleanRel.includes("..") || isAbsolute(relPath)) {
      throw new Error(`Unsafe relative variant file path: ${relPath}`);
    }
    const outPath = resolve(targetDir, cleanRel);
    if (outPath !== targetDir && !outPath.startsWith(`${targetDir}${sep}`)) {
      throw new Error(`Path escapes variant root: ${relPath}`);
    }
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, String(content ?? ""), "utf8");
  }
}

function deduplicateStaticFindings(tokenActive, hookActive) {
  const combined = [];
  const tokenKeyCounts = new Map();
  const keyOf = (f) => `${String(f.file || "")}:${f.line || 1}:${f.ruleId}`;
  for (const tf of tokenActive) {
    const k = keyOf(tf);
    tokenKeyCounts.set(k, (tokenKeyCounts.get(k) || 0) + 1);
    combined.push(tf);
  }
  for (const hf of hookActive) {
    const k = keyOf(hf);
    const rem = tokenKeyCounts.get(k) || 0;
    if (rem > 0) {
      tokenKeyCounts.set(k, rem - 1);
      continue;
    }
    combined.push(hf);
  }
  return combined;
}

function findDesignMdInDir(evalDir) {
  for (const name of ["DESIGN.md", "design.md"]) {
    const cand = join(evalDir, name);
    if (existsSync(cand) && statSync(cand).isFile()) return cand;
  }
  return null;
}

function resolveCraftSnapshotForDir(variant, evalDir) {
  if (variant.craftSnapshot || variant.snapshot) {
    return { snapshot: variant.craftSnapshot || variant.snapshot, source: "explicit" };
  }
  for (const name of ["craft-snapshot.json", "snapshot.json"]) {
    const cand = join(evalDir, name);
    const snap = readContainedJsonIfRegularFile(evalDir, cand, "craft snapshot");
    if (snap !== null) {
      return { snapshot: snap, source: "file" };
    }
  }
  return { snapshot: deriveStaticCraftSnapshot(evalDir), source: "static-derived" };
}

function buildVariantResult({
  filesScanned,
  allFindings,
  hookFilesScanned,
  hookFloor,
  hookReflex,
  hookActive,
  tokens,
  designMd,
  craftRes,
  snapshotSource,
  slopRes,
}) {
  const counts = {
    floor: allFindings.filter((f) => f.tier === "floor").length,
    reflex: allFindings.filter((f) => f.tier === "reflex").length,
    finish: allFindings.filter((f) => f.tier === "finish").length,
    total: allFindings.length,
  };
  return {
    filesScanned,
    passed: counts.floor === 0,
    counts,
    hook: {
      filesScanned: hookFilesScanned,
      floor: hookFloor,
      reflex: hookReflex,
      rulesTriggered: [...new Set(hookActive.map((f) => f.ruleId))].sort(),
      findings: hookActive,
    },
    tokens,
    designMd,
    craft: {
      passed: craftRes.passed,
      floorPassed: craftRes.floorPassed,
      clean: craftRes.clean,
      total: craftRes.counts.total,
      floor: craftRes.counts.floor,
      reflex: craftRes.counts.reflex,
      finish: craftRes.counts.finish,
      counts: craftRes.counts,
      snapshotSource,
    },
    aiSlop: {
      slopScore: slopRes.slopScore,
      grade: slopRes.grade,
      tellCount: slopRes.tells.length,
      tells: slopRes.tells.map((t) => ({ id: t.id, count: t.count, points: t.points })),
    },
    findings: allFindings,
  };
}

const EMPTY_TOKENS_SUMMARY = {
  filesScanned: 0,
  tokenCompliancePct: null,
  opportunityWeightedCompliancePct: null,
  colorTokenRefs: 0,
  hardcodedColorHits: 0,
  offGridSpacingHits: 0,
  importantOverrides: 0,
  tailwind: { arbitraryColors: 0, arbitrarySpacing: 0, primitiveColors: 0 },
  floor: 0,
  reflex: 0,
  finish: 0,
};

const EMPTY_DESIGN_MD_SUMMARY = {
  present: false,
  passed: null,
  floorFindings: 0,
  finishFindings: 0,
  contrastFailures: 0,
  completenessPct: null,
  completenessGaps: 0,
  pairsEvaluated: 0,
};

function evaluateVariant(variant, meta = {}, opts = {}) {
  if (!variant || typeof variant !== "object") {
    throw new Error("Variant specification must be an object.");
  }

  // Optional fast in-memory snippet evaluation via scanUiContent when explicitly requested
  if (opts.inMemoryOnly && typeof variant.code === "string" && !variant.dir && !variant.files) {
    const relPath = variant.filePath || "src/Component.tsx";
    const hookRes = scanUiContent(variant.code, relPath, { tier: "all", rtl: Boolean(meta.rtl) });
    const snap = variant.craftSnapshot || variant.snapshot || {};
    const craftRes = evaluateTypographyCraft({ file: relPath, ...snap });
    const slopRes = scoreAiSlop({ file: relPath, ...snap });
    return buildVariantResult({
      filesScanned: 1,
      allFindings: [...hookRes.active, ...craftRes.findings, ...slopRes.findings],
      hookFilesScanned: 1,
      hookFloor: hookRes.counts.floor,
      hookReflex: hookRes.counts.reflex,
      hookActive: hookRes.active,
      tokens: { ...EMPTY_TOKENS_SUMMARY, tailwind: { ...EMPTY_TOKENS_SUMMARY.tailwind } },
      designMd: { ...EMPTY_DESIGN_MD_SUMMARY },
      craftRes,
      snapshotSource: variant.craftSnapshot || variant.snapshot ? "explicit" : "empty",
      slopRes,
    });
  }

  let ownedTmpDir = null;
  const evalDir = variant.dir ? resolve(variant.dir) : (ownedTmpDir = mkdtempSync(join(tmpdir(), "dsaf-vibe-eval-")));
  try {
    if (ownedTmpDir) {
      writeVariantFilesToDir(ownedTmpDir, variant);
    } else if (!existsSync(evalDir) || !statSync(evalDir).isDirectory()) {
      throw new Error(`Variant directory not found: ${evalDir}`);
    }

    const hookRes = checkTarget(evalDir, {
      tier: "all",
      rtl: Boolean(meta.rtl),
      dsCss: variant.dsCss,
    });
    const tokenRes = scanTarget(evalDir, { includeDemos: false });

    const relPathOf = (p) => {
      const s = String(p || "");
      if (!s) return "";
      const abs = isAbsolute(s) ? s : resolve(evalDir, s);
      return relative(evalDir, abs).replace(/\\/g, "/") || s;
    };
    const normHookActive = (hookRes.active || []).map((f) => ({ ...f, file: relPathOf(f.file) }));
    const normTokenActive = (tokenRes.ciFindings?.active || []).map((f) => ({ ...f, file: relPathOf(f.file) }));

    const designMdPath = findDesignMdInDir(evalDir);
    const designMdReport = designMdPath ? auditDesignMd(designMdPath, { rootDir: evalDir }) : null;

    const { snapshot: craftSnap, source: snapshotSource } = resolveCraftSnapshotForDir(variant, evalDir);
    const craftRes = evaluateTypographyCraft(craftSnap);
    const slopRes = scoreAiSlop(craftSnap);

    const staticFindings = deduplicateStaticFindings(normTokenActive, normHookActive);
    const allFindings = [
      ...staticFindings,
      ...(designMdReport ? designMdReport.findings : []),
      ...craftRes.findings,
      ...slopRes.findings,
    ];

    const drift = tokenRes.drift || {};
    const tokCounts = tokenRes.ciFindings?.counts || { floor: 0, reflex: 0, finish: 0 };

    return buildVariantResult({
      filesScanned: Math.max(hookRes.filesScanned || 0, tokenRes.filesScanned?.uiAndStyle || 0),
      allFindings,
      hookFilesScanned: hookRes.filesScanned || 0,
      hookFloor: hookRes.counts?.floor || 0,
      hookReflex: hookRes.counts?.reflex || 0,
      hookActive: normHookActive,
      tokens: {
        filesScanned: tokenRes.filesScanned?.uiAndStyle || 0,
        tokenCompliancePct: drift.tokenCompliancePct ?? null,
        opportunityWeightedCompliancePct: drift.cssCensus?.opportunityWeightedCompliancePct ?? null,
        colorTokenRefs: drift.colorTokenRefs ?? 0,
        hardcodedColorHits: drift.hardcodedColorHits ?? 0,
        offGridSpacingHits: drift.offGridSpacingHits ?? 0,
        importantOverrides: drift.importantOverrides ?? 0,
        tailwind: drift.tailwind || { arbitraryColors: 0, arbitrarySpacing: 0, primitiveColors: 0 },
        floor: tokCounts.floor || 0,
        reflex: tokCounts.reflex || 0,
        finish: tokCounts.finish || 0,
      },
      designMd: designMdReport
        ? {
            present: true,
            passed: designMdReport.passed,
            floorFindings: designMdReport.summary.floorFindings,
            finishFindings: designMdReport.summary.finishFindings,
            contrastFailures: designMdReport.summary.contrastFailures,
            completenessPct: designMdReport.completeness.scorePct,
            completenessGaps: designMdReport.summary.completenessGaps,
            pairsEvaluated: designMdReport.contrast.pairsEvaluated,
          }
        : { ...EMPTY_DESIGN_MD_SUMMARY },
      craftRes,
      snapshotSource,
      slopRes,
    });
  } finally {
    if (ownedTmpDir) {
      rmSync(ownedTmpDir, { recursive: true, force: true });
    }
  }
}

function computePairDeltas(baseline, hardened) {
  const floorReduction = baseline.counts.floor - hardened.counts.floor;
  const reflexReduction = baseline.counts.reflex - hardened.counts.reflex;
  const finishReduction = baseline.counts.finish - hardened.counts.finish;
  const totalFindingsReduction = baseline.counts.total - hardened.counts.total;
  const slopScoreReduction = baseline.aiSlop.slopScore - hardened.aiSlop.slopScore;
  const craftFindingsReduction = baseline.craft.total - hardened.craft.total;
  const baseCompliance = baseline.tokens.tokenCompliancePct;
  const hardCompliance = hardened.tokens.tokenCompliancePct;
  const tokenComplianceGainPct =
    typeof hardCompliance === "number"
      ? roundTo(hardCompliance - (typeof baseCompliance === "number" ? baseCompliance : 0), 1)
      : null;
  const designMdCompletenessGainPct =
    baseline.designMd.present && hardened.designMd.present
      ? roundTo(hardened.designMd.completenessPct - baseline.designMd.completenessPct, 1)
      : null;
  const designMdFloorReduction = baseline.designMd.floorFindings - hardened.designMd.floorFindings;

  const noRegressions =
    hardened.counts.floor <= baseline.counts.floor &&
    hardened.counts.reflex <= baseline.counts.reflex &&
    hardened.aiSlop.slopScore <= baseline.aiSlop.slopScore &&
    hardened.craft.total <= baseline.craft.total &&
    (tokenComplianceGainPct === null || tokenComplianceGainPct >= 0);

  const hasImprovement =
    floorReduction > 0 ||
    reflexReduction > 0 ||
    slopScoreReduction > 0 ||
    craftFindingsReduction > 0 ||
    (tokenComplianceGainPct !== null && tokenComplianceGainPct > 0) ||
    (designMdCompletenessGainPct !== null && designMdCompletenessGainPct > 0);

  return {
    floorReduction,
    reflexReduction,
    finishReduction,
    totalFindingsReduction,
    slopScoreReduction,
    craftFindingsReduction,
    tokenComplianceGainPct,
    designMdFloorReduction,
    designMdCompletenessGainPct,
    strictImprovement: noRegressions && hasImprovement,
  };
}

/**
 * Evaluate a single paired Baseline vs DSAF-Hardened UI/DS implementation deterministically.
 */
export function evaluateVibePair(pair, opts = {}) {
  if (!pair || typeof pair !== "object" || !pair.baseline || !pair.hardened) {
    throw new Error("evaluateVibePair requires { id, baseline, hardened }.");
  }
  const rtl = Boolean(
    pair.rtl ??
      opts.rtl ??
      (pair.category === "rtl-i18n-form" ||
        (Array.isArray(pair.expectedConstraints) && pair.expectedConstraints.includes("rtl-logical-properties")))
  );
  const meta = { id: pair.id || "unnamed-pair", surfaceMode: pair.surfaceMode || "Operate", rtl };
  const baseline = evaluateVariant(pair.baseline, meta, opts);
  const hardened = evaluateVariant(pair.hardened, meta, opts);
  const deltas = computePairDeltas(baseline, hardened);
  return {
    id: meta.id,
    surfaceMode: meta.surfaceMode,
    category: pair.category || "ui-component",
    complexity: pair.complexity || "medium",
    rtl,
    baseline,
    hardened,
    deltas,
    passed: hardened.counts.floor === 0 && deltas.strictImprovement,
  };
}

function loadSuiteFromDir(suiteDir, promptsMap) {
  const absSuite = resolve(suiteDir);
  if (!existsSync(absSuite) || !statSync(absSuite).isDirectory()) {
    throw new Error(`Suite directory not found: ${absSuite}`);
  }
  for (const manifestName of ["suite.json", "pairs.json"]) {
    const mPath = join(absSuite, manifestName);
    const raw = readContainedJsonIfRegularFile(absSuite, mPath, "suite manifest");
    if (raw !== null) {
      const arr = Array.isArray(raw) ? raw : Array.isArray(raw?.pairs) ? raw.pairs : null;
      if (!arr || arr.length === 0) {
        throw new Error(`Invalid suite manifest in ${mPath}: expected non-empty array or { pairs: [] }.`);
      }
      return arr.map((item) => {
        const promptMeta = promptsMap.get(item.id) || {};
        const resolveSide = (side) => {
          if (side && typeof side === "object" && typeof side.dir === "string") {
            const sideAbs = resolve(absSuite, side.dir);
            if (!isWithinRoot(absSuite, sideAbs)) {
              throw new Error(`Suite side dir escapes suite root: ${side.dir}`);
            }
            return { ...side, dir: sideAbs };
          }
          return side;
        };
        return {
          ...promptMeta,
          ...item,
          baseline: resolveSide(item.baseline),
          hardened: resolveSide(item.hardened),
        };
      });
    }
  }

  const pairs = [];
  const entries = readdirSync(absSuite, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
    const caseDir = join(absSuite, ent.name);
    if (!isWithinRoot(absSuite, caseDir)) continue;
    const baseDir = join(caseDir, "baseline");
    const hardDir = join(caseDir, "hardened");
    if (!existsSync(baseDir) || !existsSync(hardDir)) continue;
    if (!isWithinRoot(absSuite, baseDir) || !isWithinRoot(absSuite, hardDir)) {
      throw new Error(`Suite case symlink escapes suite root: ${ent.name}`);
    }
    const metaPath = join(caseDir, "meta.json");
    const caseMeta = readContainedJsonIfRegularFile(absSuite, metaPath, "suite metadata") || {};
    const promptMeta = promptsMap.get(ent.name) || {};
    pairs.push({
      id: ent.name,
      surfaceMode: caseMeta.surfaceMode || promptMeta.surfaceMode || "Operate",
      category: caseMeta.category || promptMeta.category || "ui-component",
      complexity: caseMeta.complexity || promptMeta.complexity || "medium",
      rtl: caseMeta.rtl,
      expectedConstraints: caseMeta.expectedConstraints || promptMeta.expectedConstraints,
      baseline: { dir: baseDir },
      hardened: { dir: hardDir },
    });
  }
  if (pairs.length === 0) {
    throw new Error(`No paired '<case-id>/{baseline,hardened}' directories or suite.json found in ${absSuite}`);
  }
  return pairs;
}

function summarizeVariantSide(results, sideKey) {
  let floor = 0;
  let reflex = 0;
  let finish = 0;
  let totalFindings = 0;
  let designMdFloor = 0;
  const compliances = [];
  const slops = [];
  const crafts = [];
  const dmCompleteness = [];

  for (const r of results) {
    const s = r[sideKey];
    floor += s.counts.floor;
    reflex += s.counts.reflex;
    finish += s.counts.finish;
    totalFindings += s.counts.total;
    if (typeof s.tokens.tokenCompliancePct === "number") compliances.push(s.tokens.tokenCompliancePct);
    slops.push(s.aiSlop.slopScore);
    crafts.push(s.craft.total);
    if (s.designMd.present) {
      designMdFloor += s.designMd.floorFindings;
      if (typeof s.designMd.completenessPct === "number") dmCompleteness.push(s.designMd.completenessPct);
    }
  }

  return {
    floor,
    reflex,
    finish,
    totalFindings,
    avgTokenCompliancePct: avgNums(compliances),
    avgSlopScore: avgNums(slops),
    avgCraftFindings: avgNums(crafts),
    designMdFloor,
    designMdCompletenessPct: avgNums(dmCompleteness),
  };
}

/**
 * Run the full DSAF Vibe Eval suite over built-in corpus or an external `--suite <dir>`.
 */
export function runVibeEvals(opts = {}) {
  const prompts = loadVibePrompts(opts.promptsPath || DEFAULT_PROMPTS_PATH);
  const promptsMap = new Map(prompts.map((p) => [p.id, p]));

  let pairSpecs;
  let source;
  if (opts.pairs) {
    pairSpecs = opts.pairs;
    source = "custom-pairs";
  } else if (opts.suiteDir) {
    pairSpecs = loadSuiteFromDir(opts.suiteDir, promptsMap);
    source = resolve(opts.suiteDir);
  } else {
    pairSpecs = prompts.map((p) => {
      const sample = BUILT_IN_CORPUS[p.id];
      if (!sample) {
        throw new Error(`Built-in corpus missing paired sample for prompt '${p.id}'.`);
      }
      return { ...p, ...sample };
    });
    source = "built-in";
  }

  const pairs = pairSpecs.map((spec) => evaluateVibePair(spec, opts));
  const baselineSummary = summarizeVariantSide(pairs, "baseline");
  const hardenedSummary = summarizeVariantSide(pairs, "hardened");

  const floorReduction = baselineSummary.floor - hardenedSummary.floor;
  const reflexReduction = baselineSummary.reflex - hardenedSummary.reflex;
  const finishReduction = baselineSummary.finish - hardenedSummary.finish;
  const totalFindingsReduction = baselineSummary.totalFindings - hardenedSummary.totalFindings;
  const slopScoreReduction =
    baselineSummary.avgSlopScore !== null && hardenedSummary.avgSlopScore !== null
      ? roundTo(baselineSummary.avgSlopScore - hardenedSummary.avgSlopScore, 1)
      : null;
  const craftFindingsReduction =
    baselineSummary.avgCraftFindings !== null && hardenedSummary.avgCraftFindings !== null
      ? roundTo(baselineSummary.avgCraftFindings - hardenedSummary.avgCraftFindings, 1)
      : null;
  const tokenComplianceGainPct =
    typeof hardenedSummary.avgTokenCompliancePct === "number"
      ? roundTo(
          hardenedSummary.avgTokenCompliancePct -
            (typeof baselineSummary.avgTokenCompliancePct === "number" ? baselineSummary.avgTokenCompliancePct : 0),
          1
        )
      : null;
  const designMdCompletenessGainPct =
    typeof hardenedSummary.designMdCompletenessPct === "number" &&
    typeof baselineSummary.designMdCompletenessPct === "number"
      ? roundTo(hardenedSummary.designMdCompletenessPct - baselineSummary.designMdCompletenessPct, 1)
      : null;

  const hardenedZeroFloor = hardenedSummary.floor === 0 && pairs.every((p) => p.hardened.counts.floor === 0);
  const strictDeltaImprovement =
    pairs.length > 0 &&
    pairs.every((p) => p.deltas.strictImprovement) &&
    totalFindingsReduction > 0 &&
    floorReduction >= 0 &&
    reflexReduction >= 0;

  const surfaceModes = {};
  for (const mode of SURFACE_MODES) {
    const modePairs = pairs.filter((p) => p.surfaceMode === mode);
    if (modePairs.length === 0) continue;
    surfaceModes[mode] = {
      pairCount: modePairs.length,
      baseline: summarizeVariantSide(modePairs, "baseline"),
      hardened: summarizeVariantSide(modePairs, "hardened"),
    };
  }

  return {
    schema: VIBE_EVALS_SCHEMA,
    version: VIBE_EVALS_VERSION,
    generated: new Date().toISOString(),
    source,
    invariants: FAIR_EVALUATOR_INVARIANTS,
    summary: {
      totalPairs: pairs.length,
      passed: hardenedZeroFloor && strictDeltaImprovement,
      hardenedZeroFloor,
      strictDeltaImprovement,
      baseline: baselineSummary,
      hardened: hardenedSummary,
      deltas: {
        floorReduction,
        reflexReduction,
        finishReduction,
        totalFindingsReduction,
        slopScoreReduction,
        craftFindingsReduction,
        tokenComplianceGainPct,
        designMdCompletenessGainPct,
      },
      surfaceModes,
    },
    pairs,
  };
}

function fmtPct(v) {
  return typeof v === "number" ? `${v.toFixed(1)}%` : "N/A";
}

function fmtSigned(v, suffix = "") {
  if (typeof v !== "number") return "N/A";
  if (v > 0) return `+${v}${suffix}`;
  return `${v}${suffix}`;
}

/**
 * Render deterministic Markdown comparison scorecard for a DSAF Vibe Eval report.
 */
export function renderVibeMarkdown(report) {
  const s = report.summary;
  const b = s.baseline;
  const h = s.hardened;
  const d = s.deltas;
  const lines = [
    `# DSAF Vibe Evals Comparison Scorecard (v${report.version || VIBE_EVALS_VERSION})`,
    "",
    `- **Schema:** \`${escMdInline(report.schema)}\``,
    `- **Corpus Source:** \`${escMdInline(report.source)}\` (${s.totalPairs} paired evaluations)`,
    `- **Status:** ${s.passed ? "PASS" : "FAIL"} (Hardened 0-Floor: ${s.hardenedZeroFloor ? "PASS" : "FAIL"}, Strict Delta Improvement: ${s.strictDeltaImprovement ? "YES" : "NO"})`,
    "",
    "## Fair Evaluator Invariants",
    "",
    ...((report.invariants || FAIR_EVALUATOR_INVARIANTS).map(
      (inv) => `- **\`${escMdInline(inv.id)}\`**: ${escMdInline(inv.description)}`
    )),
    "",
    "## Aggregate Baseline vs DSAF-Hardened Delta",
    "",
    "| Metric | Baseline | DSAF-Hardened | Improvement Delta |",
    "|---|---:|---:|---:|",
    `| Floor Defects (blocking) | ${b.floor} | ${h.floor} | ${fmtSigned(d.floorReduction)} fewer |`,
    `| Reflex Defects | ${b.reflex} | ${h.reflex} | ${fmtSigned(d.reflexReduction)} fewer |`,
    `| Finish Advisories | ${b.finish} | ${h.finish} | ${fmtSigned(d.finishReduction)} fewer |`,
    `| Total Findings | ${b.totalFindings} | ${h.totalFindings} | ${fmtSigned(d.totalFindingsReduction)} fewer |`,
    `| Avg Craft Findings / Pair | ${b.avgCraftFindings ?? "N/A"} | ${h.avgCraftFindings ?? "N/A"} | ${fmtSigned(d.craftFindingsReduction)} fewer |`,
    `| Avg AI-Slop Score (0..100, lower is cleaner) | ${b.avgSlopScore ?? "N/A"} | ${h.avgSlopScore ?? "N/A"} | ${fmtSigned(d.slopScoreReduction)} pts lower |`,
    `| Avg Token Compliance % | ${fmtPct(b.avgTokenCompliancePct)} | ${fmtPct(h.avgTokenCompliancePct)} | ${fmtSigned(d.tokenComplianceGainPct, "%")} |`,
    `| DESIGN.md Floor Defects | ${b.designMdFloor} | ${h.designMdFloor} | ${fmtSigned(b.designMdFloor - h.designMdFloor)} fewer |`,
    `| DESIGN.md Avg Completeness % | ${fmtPct(b.designMdCompletenessPct)} | ${fmtPct(h.designMdCompletenessPct)} | ${fmtSigned(d.designMdCompletenessGainPct, "%")} |`,
    "",
    "## Surface Mode Coverage",
    "",
    "| Surface Mode | Pairs | Floor (B -> H) | Reflex (B -> H) | Avg AI-Slop (B -> H) | Avg Token Compliance (B -> H) |",
    "|---|---:|---:|---:|---:|---:|",
  ];

  for (const mode of SURFACE_MODES) {
    const ms = s.surfaceModes?.[mode];
    if (!ms) continue;
    lines.push(
      `| ${escMdCell(mode)} | ${ms.pairCount} | ${ms.baseline.floor} -> ${ms.hardened.floor} | ${ms.baseline.reflex} -> ${ms.hardened.reflex} | ${ms.baseline.avgSlopScore ?? "N/A"} -> ${ms.hardened.avgSlopScore ?? "N/A"} | ${fmtPct(ms.baseline.avgTokenCompliancePct)} -> ${fmtPct(ms.hardened.avgTokenCompliancePct)} |`
    );
  }

  lines.push(
    "",
    "## Per-Prompt Paired Scorecard",
    "",
    "| Prompt ID | Surface Mode | Floor (B->H) | Reflex (B->H) | Craft (B->H) | AI-Slop (B->H) | Token Compliance (B->H) | DESIGN.md | Status |",
    "|---|---|---:|---:|---:|---:|---:|---|---|"
  );

  for (const p of report.pairs) {
    const dmCell = p.hardened.designMd.present
      ? `${p.baseline.designMd.present ? `${p.baseline.designMd.completenessPct}%` : "missing"} -> ${p.hardened.designMd.completenessPct}%`
      : "N/A";
    lines.push(
      `| \`${escMdCell(p.id)}\` | ${escMdCell(p.surfaceMode)} | ${p.baseline.counts.floor} -> ${p.hardened.counts.floor} | ${p.baseline.counts.reflex} -> ${p.hardened.counts.reflex} | ${p.baseline.craft.total} -> ${p.hardened.craft.total} | ${p.baseline.aiSlop.slopScore} -> ${p.hardened.aiSlop.slopScore} | ${fmtPct(p.baseline.tokens.tokenCompliancePct)} -> ${fmtPct(p.hardened.tokens.tokenCompliancePct)} | ${escMdCell(dmCell)} | ${p.passed ? "PASS" : "FAIL"} |`
    );
  }
  lines.push("");

  return lines.join("\n");
}

/* ---------- Self-Test ---------- */

function runSelfTest() {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-vibe-evals-test-"));
  try {
    // 1. Validate prompts.json (12 prompts across all 4 Surface Modes, zero rule-ID leakage)
    const prompts = loadVibePrompts(DEFAULT_PROMPTS_PATH);
    assert.equal(prompts.length, 12, "prompts.json must contain 12 standardized prompts");
    const modes = new Set(prompts.map((p) => p.surfaceMode));
    for (const m of SURFACE_MODES) {
      assert.ok(modes.has(m), `prompts.json missing Surface Mode '${m}'`);
    }
    for (const p of prompts) {
      assert.ok(Array.isArray(p.expectedConstraints) && p.expectedConstraints.length >= 3, `${p.id} needs expectedConstraints`);
      assert.ok(!/dsaf\//i.test(p.prompt), `Prompt '${p.id}' must not leak internal dsaf/ rule IDs`);
    }

    // 2. Built-in 12-pair full run: 0 Floor defects on hardened, strict delta improvement over baseline
    const report = runVibeEvals();
    assert.equal(report.schema, VIBE_EVALS_SCHEMA);
    assert.equal(report.version, VIBE_EVALS_VERSION);
    assert.equal(report.summary.totalPairs, 12);
    assert.equal(report.summary.hardenedZeroFloor, true, `Hardened must have 0 Floor defects: ${JSON.stringify(report.summary.hardened)}`);
    assert.equal(report.summary.strictDeltaImprovement, true, "Hardened must strictly improve over baseline");
    assert.equal(report.summary.passed, true);
    assert.ok(report.summary.baseline.floor > 0, "Baseline corpus must exhibit real Floor defects");
    assert.ok(report.summary.baseline.reflex > 0, "Baseline corpus must exhibit real Reflex defects");
    assert.ok(report.summary.baseline.avgSlopScore > report.summary.hardened.avgSlopScore, "Baseline AI-slop must exceed hardened");
    assert.ok(
      report.summary.hardened.avgTokenCompliancePct > report.summary.baseline.avgTokenCompliancePct,
      "Hardened token compliance % must exceed baseline"
    );

    // Verify specific baseline defects are authentically caught by DSAF engines
    const chatPair = report.pairs.find((p) => p.id === "operate-agent-chat");
    assert.ok(chatPair.baseline.hook.rulesTriggered.includes("dsaf/no-unguarded-ime-keydown"), "Must detect unguarded IME Enter");
    assert.ok(chatPair.baseline.hook.rulesTriggered.includes("dsaf/no-hover-on-disabled"), "Must detect disabled hover");
    assert.ok(chatPair.baseline.hook.rulesTriggered.includes("dsaf/disabled-cursor"), "Must detect disabled pointer cursor");
    assert.ok(chatPair.baseline.hook.rulesTriggered.includes("dsaf/no-outline-none-naked"), "Must detect naked outline: none");

    const rtlPair = report.pairs.find((p) => p.id === "operate-rtl-settings");
    assert.ok(rtlPair.baseline.hook.rulesTriggered.includes("dsaf/no-physical-properties"), "Must detect RTL physical properties");

    const pricingPair = report.pairs.find((p) => p.id === "persuade-pricing-hero");
    assert.ok(pricingPair.baseline.hook.rulesTriggered.includes("dsaf/no-100vw"), "Must detect 100vw");
    assert.ok(pricingPair.baseline.designMd.floorFindings > 0, "Must detect baseline DESIGN.md contrast failure");
    assert.equal(pricingPair.hardened.designMd.floorFindings, 0, "Hardened DESIGN.md must pass contrast Floor");
    assert.equal(pricingPair.hardened.designMd.completenessPct, 100, "Hardened DESIGN.md must achieve 100% completeness");

    // 3. Verify direct scanUiContent in-memory snippet evaluation parity
    const snippetPair = evaluateVibePair(
      {
        id: "inline-ime-check",
        surfaceMode: "Operate",
        baseline: {
          code: '<textarea aria-label="Message" onKeyDown={(e) => { if (e.key === "Enter") submit(); }} />',
          filePath: "ChatInput.tsx",
        },
        hardened: {
          code: '<textarea aria-label="Message" onKeyDown={(e) => { if (e.nativeEvent?.isComposing || e.keyCode === 229) return; if (e.key === "Enter") submit(); }} />',
          filePath: "ChatInput.tsx",
        },
      },
      { inMemoryOnly: true }
    );
    assert.ok(snippetPair.baseline.hook.rulesTriggered.includes("dsaf/no-unguarded-ime-keydown"));
    assert.equal(snippetPair.hardened.counts.total, 0);
    assert.equal(snippetPair.passed, true);

    // 4. Verify external --suite <dir> evaluation + Markdown rendering
    const extSuiteDir = join(scratch, "custom-suite");
    const extBase = join(extSuiteDir, "sample-card", "baseline", "src");
    const extHard = join(extSuiteDir, "sample-card", "hardened", "src");
    mkdirSync(extBase, { recursive: true });
    mkdirSync(extHard, { recursive: true });
    writeFileSync(join(extBase, "card.css"), ".card { width: 100vw; color: #334155; }\n.card:focus { outline: none; }\n", "utf8");
    writeFileSync(
      join(extSuiteDir, "sample-card", "hardened", "tokens.css"),
      buildSemanticTokensCss(),
      "utf8"
    );
    writeFileSync(
      join(extHard, "card.css"),
      ".card { width: 100%; background: var(--color-canvas); color: var(--color-ink); border: 1px solid var(--color-border); padding: var(--space-md); }\n.card-sub { background: var(--color-surface); color: var(--color-ink-muted); }\n.card-btn { background: var(--color-primary); color: var(--color-on-primary); }\n.card-btn:not(:disabled):hover { background: var(--color-primary-hover); }\n.card-btn:disabled { background: var(--color-primary-disabled); }\n.card-btn:focus-visible { outline: 2px solid var(--color-focus-ring); }\n.card-err { color: var(--color-error); }\n",
      "utf8"
    );
    const md = renderVibeMarkdown(report);
    assert.ok(md.includes("DSAF Vibe Evals Comparison Scorecard"), "Markdown must include scorecard title");
    assert.ok(md.includes("Persuade") && md.includes("Operate") && md.includes("Read") && md.includes("Experience"));

    // 5. CLI tests: --help (exit 0), unknown flag (exit 2), --suite + --json + --out
    const selfScript = fileURLToPath(import.meta.url);
    assert.equal(spawnSync(process.execPath, [selfScript, "--help"], { encoding: "utf8" }).status, 0);
    assert.equal(spawnSync(process.execPath, [selfScript, "--bogus-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [selfScript, "unexpected-pos"], { encoding: "utf8" }).status, 2);

    const outFile = join(scratch, "vibe-report.json");
    const cliExt = spawnSync(
      process.execPath,
      [selfScript, "--suite", extSuiteDir, "--json", "--out", outFile],
      { encoding: "utf8" }
    );
    assert.equal(cliExt.status, 0, `CLI --suite failed: ${cliExt.stderr}`);
    const parsedOut = JSON.parse(readFileSync(outFile, "utf8"));
    assert.equal(parsedOut.schema, VIBE_EVALS_SCHEMA);
    assert.equal(parsedOut.summary.totalPairs, 1);
    assert.equal(parsedOut.summary.passed, true);

    // 6. S-22: --out refuses hardlinked targets (nlink > 1) while permitting clean unlinked overwrites
    const secretFile = join(scratch, "s22-secret.txt");
    const hardlinkOut = join(scratch, "s22-hardlink-out.json");
    writeFileSync(secretFile, "keep-secret\n", "utf8");
    let hardlinkMade = false;
    try {
      linkSync(secretFile, hardlinkOut);
      hardlinkMade = lstatSync(hardlinkOut).nlink > 1;
    } catch {}
    if (hardlinkMade) {
      const hlRes = spawnSync(
        process.execPath,
        [selfScript, "--suite", extSuiteDir, "--json", "--out", hardlinkOut],
        { encoding: "utf8" }
      );
      assert.equal(hlRes.status, 2, `S-22: hardlinked --out must exit 2, got ${hlRes.status}`);
      assert.match(hlRes.stderr, /hardlink/i);
      assert.equal(readFileSync(secretFile, "utf8"), "keep-secret\n", "S-22: hardlinked target file must stay untouched");
    }
    const cliOverwriteClean = spawnSync(
      process.execPath,
      [selfScript, "--suite", extSuiteDir, "--json", "--out", outFile],
      { encoding: "utf8" }
    );
    assert.equal(cliOverwriteClean.status, 0, `S-22: clean overwrite of unlinked --out must pass: ${cliOverwriteClean.stderr}`);

    // 7. S-98: CLI stderr escapes ANSI/control sequences via safeErr/escCtl
    const s98BadFlag = spawnSync(process.execPath, [selfScript, "--bad\x1b[31mflag"], { encoding: "utf8" });
    assert.equal(s98BadFlag.status, 2);
    assert.equal(s98BadFlag.stderr.includes("\x1b"), false, "S-98: stderr must escape ANSI in unknown flag");
    assert.match(s98BadFlag.stderr, /\\x1b\[31m/);

    const s98BadPos = spawnSync(process.execPath, [selfScript, "pos\x1b[31marg"], { encoding: "utf8" });
    assert.equal(s98BadPos.status, 2);
    assert.equal(s98BadPos.stderr.includes("\x1b"), false, "S-98: stderr must escape ANSI in positional arg");

    const s98BadSuite = spawnSync(process.execPath, [selfScript, "--suite", join(scratch, "no\x1b[31msuite")], { encoding: "utf8" });
    assert.equal(s98BadSuite.status, 2);
    assert.equal(s98BadSuite.stderr.includes("\x1b"), false, "S-98: stderr must escape ANSI in --suite error");
    assert.match(s98BadSuite.stderr, /\\x1b\[31m/);

    // 8. S2-22: --suite must refuse symlinks escaping suite/variant root for suite.json, meta.json, and craft-snapshot.json
    const s222Root = join(scratch, "s222-symlinks");
    const s222Outside = join(s222Root, "outside");
    mkdirSync(s222Outside, { recursive: true });
    writeFileSync(
      join(s222Outside, "leak-suite.json"),
      JSON.stringify({ pairs: [{ id: "c-ext", baseline: { dir: "c1/baseline" }, hardened: { dir: "c1/hardened" } }] }),
      "utf8"
    );
    writeFileSync(join(s222Outside, "leak-meta.json"), JSON.stringify({ rtl: true }), "utf8");
    writeFileSync(
      join(s222Outside, "leak-snap.json"),
      JSON.stringify({ colors: [{ label: "badge", fg: "#6b7280", bg: "#dbeafe" }] }),
      "utf8"
    );
    const makePairDir = (suitePath) => {
      mkdirSync(join(suitePath, "c1/baseline/src"), { recursive: true });
      mkdirSync(join(suitePath, "c1/hardened/src"), { recursive: true });
      writeFileSync(join(suitePath, "c1/baseline/src/card.css"), ".card { width: 100vw; color: #334155; }\n.card:focus { outline: none; }\n", "utf8");
      writeFileSync(join(suitePath, "c1/hardened/tokens.css"), buildSemanticTokensCss(), "utf8");
      writeFileSync(
        join(suitePath, "c1/hardened/src/card.css"),
        ".card { width: 100%; background: var(--color-canvas); color: var(--color-ink); border: 1px solid var(--color-border); padding: var(--space-md); }\n.card-sub { background: var(--color-surface); color: var(--color-ink-muted); }\n.card-btn { background: var(--color-primary); color: var(--color-on-primary); }\n.card-btn:not(:disabled):hover { background: var(--color-primary-hover); }\n.card-btn:disabled { background: var(--color-primary-disabled); }\n.card-btn:focus-visible { outline: 2px solid var(--color-focus-ring); }\n.card-err { color: var(--color-error); }\n",
        "utf8"
      );
    };
    let s222SymMade = false;
    const s222ManifestSuite = join(s222Root, "suite-manifest-link");
    const s222MetaSuite = join(s222Root, "suite-meta-link");
    const s222SnapSuite = join(s222Root, "suite-snap-link");
    makePairDir(s222ManifestSuite);
    makePairDir(s222MetaSuite);
    makePairDir(s222SnapSuite);
    try {
      symlinkSync(join(s222Outside, "leak-suite.json"), join(s222ManifestSuite, "suite.json"));
      symlinkSync(join(s222Outside, "leak-meta.json"), join(s222MetaSuite, "c1/meta.json"));
      symlinkSync(join(s222Outside, "leak-snap.json"), join(s222SnapSuite, "c1/baseline/craft-snapshot.json"));
      s222SymMade = true;
    } catch {}
    if (s222SymMade) {
      for (const badSuite of [s222ManifestSuite, s222MetaSuite, s222SnapSuite]) {
        const res = spawnSync(process.execPath, [selfScript, "--suite", badSuite, "--json"], { encoding: "utf8" });
        assert.equal(res.status, 2, `S2-22: escaping symlink in ${badSuite} must exit 2, got ${res.status}`);
        assert.match(res.stderr, /Refusing .* symlink escaping/i);
      }

      const s222CleanSuite = join(s222Root, "suite-clean-inroot");
      makePairDir(s222CleanSuite);
      mkdirSync(join(s222CleanSuite, "shared"), { recursive: true });
      mkdirSync(join(s222CleanSuite, "c1/baseline/snaps"), { recursive: true });
      writeFileSync(join(s222CleanSuite, "shared/meta.json"), JSON.stringify({ surfaceMode: "Operate" }), "utf8");
      writeFileSync(join(s222CleanSuite, "c1/baseline/snaps/snap.json"), JSON.stringify({ colors: [] }), "utf8");
      symlinkSync(join(s222CleanSuite, "shared/meta.json"), join(s222CleanSuite, "c1/meta.json"));
      symlinkSync(join(s222CleanSuite, "c1/baseline/snaps/snap.json"), join(s222CleanSuite, "c1/baseline/craft-snapshot.json"));
      const cleanRes = spawnSync(process.execPath, [selfScript, "--suite", s222CleanSuite, "--json"], { encoding: "utf8" });
      assert.equal(cleanRes.status, 0, `S2-22 control: in-suite symlinks must succeed: ${cleanRes.stderr}`);
      const cleanParsed = JSON.parse(cleanRes.stdout);
      assert.equal(cleanParsed.pairs[0].baseline.craft.snapshotSource, "file");
    }

    // 9. S6-21: loadVibePrompts strips BOM and deriveStaticCraftSnapshot decodes UTF-16 LE/BE while skipping binary files
    {
      const toUtf16LeBom = (str) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(str, "utf16le")]);
      const toUtf16BeBom = (str) => {
        const le = Buffer.from(str, "utf16le");
        le.swap16();
        return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
      };
      const s621PromptsDir = join(scratch, "s621-prompts");
      mkdirSync(s621PromptsDir, { recursive: true });
      const s621PromptsBom = join(s621PromptsDir, "prompts-bom.json");
      writeFileSync(
        s621PromptsBom,
        `\uFEFF${JSON.stringify([{ id: "p1", surfaceMode: "Operate", prompt: "Build a crisp settings panel." }])}`,
        "utf8"
      );
      const loadedBom = loadVibePrompts(s621PromptsBom);
      assert.equal(loadedBom.length, 1, "S6-21: loadVibePrompts must strip UTF-8 BOM before JSON.parse");
      assert.equal(loadedBom[0].id, "p1");

      const s621PromptsUtf16 = join(s621PromptsDir, "prompts-utf16.json");
      writeFileSync(
        s621PromptsUtf16,
        toUtf16LeBom(JSON.stringify([{ id: "p2", surfaceMode: "Read", prompt: "Build a clean article reader." }]))
      );
      assert.equal(loadVibePrompts(s621PromptsUtf16)[0].id, "p2", "S6-21: loadVibePrompts must decode UTF-16 LE BOM");

      const s621SnapDir = join(scratch, "s621-snap");
      mkdirSync(join(s621SnapDir, "src"), { recursive: true });
      writeFileSync(
        join(s621SnapDir, "src/Hero.tsx"),
        toUtf16LeBom('export const Hero = () => <section className="eyebrow">Hello World Copy</section>;\n')
      );
      writeFileSync(
        join(s621SnapDir, "src/styles.css"),
        toUtf16BeBom(".card { border-left: 4px solid #1d4ed8; border-radius: 8px; }\n")
      );
      writeFileSync(
        join(s621SnapDir, "src/binary.css"),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x01])
      );
      const snap = deriveStaticCraftSnapshot(s621SnapDir);
      assert.equal(snap.heroEyebrowChip, 1, "S6-21: deriveStaticCraftSnapshot must decode UTF-16 LE TSX");
      assert.equal(snap.borderAccentOnRounded, 1, "S6-21: deriveStaticCraftSnapshot must decode UTF-16 BE CSS");
      assert.match(snap.copyText, /Hello World Copy/);
      assert.equal(snap.copyText.includes("\u0000"), false, "S6-21: binary files must be skipped cleanly");

      // S7-12: readContainedJsonIfRegularFile decodes UTF-16 LE/BE suite.json, meta.json, craft-snapshot.json & rejects binary JSON cleanly
      const s712SuiteDir = join(scratch, "s712-utf16-suite");
      makePairDir(s712SuiteDir);
      writeFileSync(
        join(s712SuiteDir, "suite.json"),
        toUtf16LeBom(JSON.stringify({ pairs: [{ id: "c1", baseline: { dir: "c1/baseline" }, hardened: { dir: "c1/hardened" } }] }))
      );
      writeFileSync(join(s712SuiteDir, "c1/baseline/craft-snapshot.json"), toUtf16LeBom(JSON.stringify({ colors: [] })));
      const s712Ok = spawnSync(process.execPath, [selfScript, "--suite", s712SuiteDir, "--json"], { encoding: "utf8" });
      assert.equal(s712Ok.status, 0, `S7-12: UTF-16LE suite.json must succeed: ${s712Ok.stderr}`);
      const s712Out = JSON.parse(s712Ok.stdout);
      assert.equal(s712Out.summary.totalPairs, 1);
      assert.equal(s712Out.pairs[0].id, "c1");
      assert.equal(s712Out.pairs[0].baseline.craft.snapshotSource, "file", "S7-12: UTF-16LE craft-snapshot.json must decode");

      const s712MetaDir = join(scratch, "s712-utf16-meta");
      makePairDir(s712MetaDir);
      writeFileSync(join(s712MetaDir, "c1/meta.json"), toUtf16BeBom(JSON.stringify({ surfaceMode: "Operate", rtl: true })));
      const s712MetaOk = spawnSync(process.execPath, [selfScript, "--suite", s712MetaDir, "--json"], { encoding: "utf8" });
      assert.equal(s712MetaOk.status, 0, `S7-12: UTF-16BE meta.json must succeed: ${s712MetaOk.stderr}`);
      const s712MetaOut = JSON.parse(s712MetaOk.stdout);
      assert.equal(s712MetaOut.pairs[0].rtl, true, "S7-12: UTF-16BE meta.json must decode");

      const s712BinSuiteDir = join(scratch, "s712-binary-suite");
      makePairDir(s712BinSuiteDir);
      writeFileSync(
        join(s712BinSuiteDir, "suite.json"),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x01])
      );
      const s712Bin = spawnSync(process.execPath, [selfScript, "--suite", s712BinSuiteDir, "--json"], { encoding: "utf8" });
      assert.equal(s712Bin.status, 2, `S7-12 control: binary suite.json must exit 2, got ${s712Bin.status}`);
      assert.match(s712Bin.stderr, /Invalid or binary suite manifest file/);
    }

    console.log(
      `VIBE_EVALS_SELF_TEST_PASSED (v${VIBE_EVALS_VERSION}: ${report.summary.totalPairs} pairs, hardenedFloor=0, baselineFloor=${report.summary.baseline.floor}, baselineReflex=${report.summary.baseline.reflex}, slopDelta=-${report.summary.deltas.slopScoreReduction})`
    );
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/* ---------- CLI Entry ---------- */

function assertFlagValue(val, flagName) {
  const trimmed = String(val ?? "").trim();
  if (!trimmed || trimmed.startsWith("--") || trimmed === "-h") {
    throw new Error(`Invalid value '${val}' for ${flagName}.`);
  }
  return trimmed;
}

function main() {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        suite: { type: "string" },
        json: { type: "boolean", default: false },
        out: { type: "string" },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }

  if (values.help) {
    console.log(
      [
        `DSAF Vibe Evals (v${VIBE_EVALS_VERSION}) — Repo-Only Deterministic Benchmark Harness`,
        "",
        "Usage:",
        "  node benchmarks/vibe-evals/evaluate.mjs [--suite <dir>] [--json] [--out <file>] [--self-test] [--help|-h]",
        "",
        "Options:",
        "  --suite <dir>  Evaluate an external paired suite (<dir>/<case-id>/{baseline,hardened} or suite.json)",
        "  --json         Emit machine-readable JSON (schema: dsaf-vibe-evals/1)",
        "  --out <file>   Write output to file in addition to stdout",
        "  --self-test    Run deterministic self-test suite across built-in corpus and external suite fixture",
        "  --help, -h     Show this help message",
      ].join("\n")
    );
    return exitAfterStdoutFlush(0);
  }

  if (positionals.length > 0) {
    console.error(`ERROR: unexpected positional argument '${escCtl(positionals[0])}'.`);
    process.exit(2);
  }

  if (values["self-test"]) {
    process.exit(runSelfTest());
  }

  let suiteDir;
  let outPath;
  try {
    if (values.suite !== undefined) suiteDir = assertFlagValue(values.suite, "--suite");
    if (values.out !== undefined) {
      assertFlagValue(values.out, "--out");
      outPath = assertWritableOutputFile(values.out, "--out");
      try {
        if (lstatSync(outPath).nlink > 1) {
          throw new Error(`Refusing hardlinked output path '--out': ${outPath}`);
        }
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
    }
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }

  let report;
  try {
    report = runVibeEvals({ suiteDir });
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }

  const output = values.json ? JSON.stringify(report, null, 2) + "\n" : renderVibeMarkdown(report);
  if (outPath) {
    try {
      writeValidatedOutputFile(outPath, output, { label: "--out" });
    } catch (err) {
      console.error(`ERROR: ${safeErr(err)}`);
      process.exit(errorExitCode(err));
    }
  }
  process.stdout.write(output);
  return exitAfterStdoutFlush(report.summary.passed ? 0 : 1);
}

if (isDirectCliEntry(import.meta.url)) main();
