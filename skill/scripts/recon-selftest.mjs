/**
 * DSAF recon self-test suite (`dsaf recon --self-test`, `node recon.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in recon.mjs, so normal recon runs never parse this file.
 * Module internals arrive through one explicit object built in recon.mjs; `RECON_MODULE_URL` is
 * recon.mjs's own `import.meta.url`, so every re-spawn below still runs recon.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { trySymlink } from "./lib/fs-safe.mjs";
import { budgetMs } from "./timing-budget-selftest.mjs";

export function runSelfTest({
  RECON_MODULE_URL,
  analyzeDirectory,
  analyzeUrlTarget,
  classifyDesignSystemMode,
  detectSurfaceMode,
  hasDesignTokenEvidence,
  isDesignSystemPackageName,
  parsePnpmWorkspaceGlobs,
  safeReadText,
}) {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-recon-test-"));
  const dirSymType = process.platform === "win32" ? "junction" : "dir";
  const isWinSymPerm = (err) => process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES");
  const trySym = (target, link, type) => {
    try {
      symlinkSync(target, link, type);
      return true;
    } catch (err) {
      if (isWinSymPerm(err)) return false;
      throw err;
    }
  };
  try {
    // 1. Mode S — Design System Core fixture
    const dirS = join(scratch, "ds-core");
    mkdirSync(join(dirS, "src/components"), { recursive: true });
    mkdirSync(join(dirS, ".storybook"), { recursive: true });
    writeFileSync(join(dirS, "package.json"), JSON.stringify({ name: "ui-kit", exports: { ".": "./dist/index.js" } }));
    writeFileSync(join(dirS, "tokens.tokens.json"), JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } }));
    writeFileSync(join(dirS, "src/components/Button.tsx"), "export const Button = () => null;");
    writeFileSync(join(dirS, "src/components/Input.tsx"), "export const Input = () => null;");
    writeFileSync(join(dirS, "src/components/Card.tsx"), "export const Card = () => null;");
    writeFileSync(join(dirS, "src/components/Button.stories.tsx"), "export default { title: 'Button' };");
    writeFileSync(join(dirS, "src/components/Input.stories.tsx"), "export default { title: 'Input' };");
    writeFileSync(join(dirS, "CHANGELOG.md"), "# Changelog");
    writeFileSync(join(dirS, "CONTRIBUTING.md"), "# Contributing");
    const resS = analyzeDirectory(dirS);
    assert.equal(resS.recommendedMode, "S", `Expected Mode S, got ${resS.recommendedMode}`);

    // 2. Mode C — Product consuming a DS (even without src/pages dir) + cloud env detection
    const dirC = join(scratch, "app-conformance");
    mkdirSync(join(dirC, "src"), { recursive: true });
    writeFileSync(join(dirC, "package.json"), JSON.stringify({ name: "web-app", dependencies: { react: "^19.0.0", "@radix-ui/react-dialog": "^1.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(dirC, "src/App.tsx"), "export const App = () => null;");
    writeFileSync(join(dirC, ".env.local"), "VITE_SUPABASE_URL=https://example.supabase.co\n");
    const resC = analyzeDirectory(dirC);
    assert.equal(resC.recommendedMode, "C", `Expected Mode C, got ${resC.recommendedMode}`);
    assert.equal(resC.t2MockRequired, true, "Expected t2MockRequired on SUPABASE env key");
    assert.ok(!JSON.stringify(resC).includes("https://example.supabase.co"), "Must never expose env secret/URL values!");

    // 3. Mode P — Product without formal DS (even with local CSS :root variables >= 12)
    const dirP = join(scratch, "product-raw");
    mkdirSync(join(dirP, "src/pages"), { recursive: true });
    writeFileSync(join(dirP, "package.json"), JSON.stringify({ name: "mvp-app", dependencies: { react: "^19.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(dirP, "src/pages/Index.tsx"), "export const Index = () => null;");
    const localVars = Array.from({ length: 16 }, (_, idx) => `--local-v-${idx}: ${idx}px;`).join(" ");
    writeFileSync(join(dirP, "src/app.css"), `:root { ${localVars} } body { color: #222; }`);
    const resP = analyzeDirectory(dirP);
    assert.equal(resP.recommendedMode, "P", `Expected Mode P despite local CSS vars, got ${resP.recommendedMode}`);

    // 4. Dedicated token stylesheet triggers Mode C
    const dirCTok = join(scratch, "app-tokens-css");
    mkdirSync(join(dirCTok, "src/pages"), { recursive: true });
    writeFileSync(join(dirCTok, "package.json"), JSON.stringify({ name: "tok-app", dependencies: { react: "^19.0.0", vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(dirCTok, "src/pages/App.tsx"), "export const App = () => null;");
    const tokVars = Array.from({ length: 14 }, (_, idx) => `--ds-tok-${idx}: #111;`).join(" ");
    writeFileSync(join(dirCTok, "src/tokens.css"), `:root { ${tokVars} }`);
    const resCTok = analyzeDirectory(dirCTok);
    assert.equal(resCTok.recommendedMode, "C", `Expected Mode C on dedicated tokens.css, got ${resCTok.recommendedMode}`);

    // 5. Auth/test/route tokens & hidden/mobile bundles must NOT falsely trigger Mode C
    const dirPAuth = join(scratch, "nextjs-auth-tokens");
    mkdirSync(join(dirPAuth, "lib"), { recursive: true });
    mkdirSync(join(dirPAuth, "app/lich/[token]"), { recursive: true });
    mkdirSync(join(dirPAuth, ".worktrees/old"), { recursive: true });
    mkdirSync(join(dirPAuth, "ios/App/App/public/assets"), { recursive: true });
    writeFileSync(join(dirPAuth, "package.json"), JSON.stringify({ name: "next-app", dependencies: { next: "^15.0.0", react: "^19.0.0" }, scripts: { dev: "next dev" } }));
    writeFileSync(join(dirPAuth, "lib/snooze_token.ts"), "export const sign = () => '';");
    writeFileSync(join(dirPAuth, "lib/theme_toggle.test.ts"), "export const t = 1;");
    writeFileSync(join(dirPAuth, "app/lich/[token]/route.ts"), "export async function GET() {}");
    writeFileSync(join(dirPAuth, "app/globals.css"), ":root { --bg: #fff; }");
    writeFileSync(join(dirPAuth, ".worktrees/old/tokens.css"), ":root { --ds: #000; }");
    writeFileSync(join(dirPAuth, "ios/App/App/public/assets/vendor-design.css"), ".x{color:#000}");
    const resPAuth = analyzeDirectory(dirPAuth);
    assert.equal(resPAuth.recommendedMode, "P", `Expected Mode P despite auth/route/hidden token paths, got ${resPAuth.recommendedMode}`);
    assert.equal(resPAuth.counts.cssTokenFiles, 0, "Auth/route/test token paths must not count as cssTokenFiles");

    // 6. Tailwind v4 @theme inline triggers Mode C
    const dirTw = join(scratch, "app-tw4");
    mkdirSync(join(dirTw, "src"), { recursive: true });
    writeFileSync(join(dirTw, "package.json"), JSON.stringify({ name: "tw4-app", dependencies: { react: "^19.0.0", vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(dirTw, "src/App.tsx"), "export const App = () => null;");
    writeFileSync(join(dirTw, "src/index.css"), "@theme inline { --color-brand: #1d4ed8; }");
    const resTw = analyzeDirectory(dirTw);
    assert.equal(resTw.stack.hasTailwindTheme, true, "Must detect @theme inline");
    assert.equal(resTw.recommendedMode, "C", "Expected Mode C on Tailwind @theme inline");

    // 7. URL & Surface Mode classification + cloud SDK fallback
    assert.equal(analyzeUrlTarget("https://prod.example.com").recommendedDataTier, "T0");
    assert.match(analyzeUrlTarget("http://localhost:3000").recommendedDataTier, /^T2/);
    assert.equal(detectSurfaceMode({ deps: new Set(["vitepress"]) }).surfaceMode, "read");
    assert.equal(detectSurfaceMode({ isDesignSystem: true }).surfaceMode, "read");
    assert.equal(detectSurfaceMode({ deps: new Set(["@tauri-apps/api"]) }).surfaceMode, "operate");
    assert.equal(detectSurfaceMode({ appRoutes: ["src/pages/dashboard/index.tsx"] }).surfaceMode, "operate");
    assert.equal(detectSurfaceMode({ deps: new Set(["three"]), relFiles: ["src/gallery/Scene.tsx"] }).surfaceMode, "experience");
    assert.equal(detectSurfaceMode({ relFiles: ["index.html", "styles.css"] }).surfaceMode, "persuade");

    const dirSdk = join(scratch, "sdk-only-app");
    mkdirSync(join(dirSdk, "app"), { recursive: true });
    writeFileSync(join(dirSdk, "package.json"), JSON.stringify({ name: "sdk-app", dependencies: { next: "^16.0.0", react: "^19.0.0", "@supabase/supabase-js": "^2.0.0" } }));
    writeFileSync(join(dirSdk, "app/page.tsx"), "export default function Page() { return null; }");
    assert.equal(analyzeDirectory(dirSdk).t2MockRequired, true, "Must detect cloud BaaS SDK even without .env");

    // 8. Monorepo DS with packages/design/tokens/*.json + apps/site consuming workspace package must resolve Mode S
    const monoDs = join(scratch, "mono-ds");
    mkdirSync(join(monoDs, "packages/design/tokens"), { recursive: true });
    mkdirSync(join(monoDs, "packages/design/src/components"), { recursive: true });
    mkdirSync(join(monoDs, "apps/site/app"), { recursive: true });
    writeFileSync(join(monoDs, "package.json"), JSON.stringify({ name: "mono-root", private: true, workspaces: ["packages/*", "apps/*"] }));
    writeFileSync(join(monoDs, "packages/design/package.json"), JSON.stringify({ name: "@acme/design", exports: { ".": "./dist/index.js" }, dependencies: { "@base-ui/react": "^1.0.0" } }));
    writeFileSync(join(monoDs, "packages/design/tokens/color.json"), JSON.stringify({ light: { bg: { $type: "color", $value: "#F7F8FA" } } }));
    writeFileSync(join(monoDs, "packages/design/tokens/foundations.json"), JSON.stringify({ space: { s4: { $type: "dimension", $value: "16px" } } }));
    writeFileSync(join(monoDs, "packages/design/src/components/Button.stories.tsx"), "export default {};");
    writeFileSync(join(monoDs, "packages/design/src/components/Badge.stories.tsx"), "export default {};");
    writeFileSync(join(monoDs, "apps/site/package.json"), JSON.stringify({ name: "@acme/site", dependencies: { "@acme/design": "0.0.0", next: "^16.0.0" } }));
    writeFileSync(join(monoDs, "apps/site/app/page.tsx"), "export default function Home() { return null; }");
    const monoRes = analyzeDirectory(monoDs);
    assert.equal(monoRes.stack.hasDtcgTokens, true, "Must detect DTCG JSON under packages/*/tokens/");
    assert.equal(monoRes.recommendedMode, "S", "Monorepo DS with self-referencing site workspace must still classify as Mode S");

    // 9. Round 1 regressions: Vite devDependencies -> Mode C, radix-ui/ariakit -> Mode S, nested tokens, IPv6 local, surface priority
    const viteTw = join(scratch, "vite-tw");
    mkdirSync(join(viteTw, "src"), { recursive: true });
    writeFileSync(join(viteTw, "package.json"), JSON.stringify({ name: "vite-tw", dependencies: { react: "^19.0.0" }, devDependencies: { vite: "^6.0.0", tailwindcss: "^4.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(viteTw, "src/App.tsx"), "export const App = () => null;");
    writeFileSync(join(viteTw, "src/index.css"), "@theme inline { --color-brand: #1d4ed8; }");
    assert.equal(analyzeDirectory(viteTw).recommendedMode, "C", "Vite in devDependencies + @theme inline must classify as Mode C");

    const radixDs = join(scratch, "radix-ds");
    mkdirSync(join(radixDs, "tokens/semantic"), { recursive: true });
    mkdirSync(join(radixDs, "src/components"), { recursive: true });
    writeFileSync(join(radixDs, "package.json"), JSON.stringify({ name: "radix-kit", exports: { ".": "./dist/index.js" }, dependencies: { "radix-ui": "^1.0.0" } }));
    writeFileSync(join(radixDs, "tokens/semantic/color.json"), JSON.stringify({ bg: { $type: "color", $value: "#ffffff" } }));
    writeFileSync(join(radixDs, "src/components/A.tsx"), "export const A=()=>null;");
    writeFileSync(join(radixDs, "src/components/B.tsx"), "export const B=()=>null;");
    writeFileSync(join(radixDs, "src/components/C.tsx"), "export const C=()=>null;");
    assert.equal(analyzeDirectory(radixDs).recommendedMode, "S", "Headless radix-ui DS must remain Mode S and discover nested tokens/semantic/color.json");

    assert.match(analyzeUrlTarget("http://[::1]:3000").recommendedDataTier, /^T2/);
    assert.equal(detectSurfaceMode({ deps: new Set(["VitePress"]), relFiles: ["docs/showcase.md"] }).surfaceMode, "read");

    // Round 2 regressions: multiline gallery detection, Storybook Mode S with dev script + unscoped react-aria, BEM --pseudo non-var
    assert.equal(
      detectSurfaceMode({ relFiles: ["index.html", "gallery/photo.jpg", "styles.css"] }).surfaceMode,
      "experience",
      "Root gallery/ dir on subsequent line must trigger experience mode"
    );
    const sbDs = join(scratch, "sb-only-ds");
    mkdirSync(join(sbDs, "src/components"), { recursive: true });
    writeFileSync(join(sbDs, "package.json"), JSON.stringify({ name: "sb-ds", dependencies: { "react-aria": "^3.0.0", vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(sbDs, "src/components/A.stories.tsx"), "export default {};");
    writeFileSync(join(sbDs, "src/components/B.stories.tsx"), "export default {};");
    writeFileSync(join(sbDs, "src/components/C.stories.tsx"), "export default {};");
    writeFileSync(join(sbDs, "src/components/Chip.figma.tsx"), "export default {};");
    writeFileSync(join(sbDs, "CHANGELOG.md"), "# Changes");
    writeFileSync(join(sbDs, "CONTRIBUTING.md"), "# Contribute");
    assert.equal(analyzeDirectory(sbDs).recommendedMode, "S", "Storybook DS with react-aria + vite dev must classify Mode S");
    const bemP = join(scratch, "bem-app");
    mkdirSync(join(bemP, "src/pages"), { recursive: true });
    writeFileSync(join(bemP, "package.json"), JSON.stringify({ name: "bem-app", dependencies: { react: "^19.0.0", vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(bemP, "src/pages/Home.tsx"), "export const Home = () => null;");
    const bemRules = Array.from({ length: 14 }, (_, idx) => `.btn--mod-${idx}:hover { opacity: 0.9; }`).join("\n");
    writeFileSync(join(bemP, "src/tokens.css"), `/* --c1: #000; --c2: #111; --c3: #222; */\n${bemRules}`);
    assert.equal(analyzeDirectory(bemP).recommendedMode, "P", "BEM modifiers and commented vars must not trigger cssCustomPropCount >= 12");

    // Round 3 regressions: SCSS &--primary modifier non-var, test/fixture token JSON exclusion, dsaf-audit-output skip
    const r3P = join(scratch, "r3-app");
    mkdirSync(join(r3P, "src/__tests__"), { recursive: true });
    mkdirSync(join(r3P, "dsaf-audit-output"), { recursive: true });
    writeFileSync(join(r3P, "package.json"), JSON.stringify({ name: "r3-app", dependencies: { react: "^19.0.0", vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(r3P, "src/App.tsx"), "export const App = () => null;");
    writeFileSync(join(r3P, "src/__tests__/tokens.mock.json"), JSON.stringify({ access: "abc" }));
    writeFileSync(join(r3P, "dsaf-audit-output/tokens.json"), JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } }));
    const scssNest = Array.from({ length: 14 }, (_, idx) => `.btn { &--mod-${idx}:hover { opacity: 0.9; } }`).join("\n");
    writeFileSync(join(r3P, "src/styles.scss"), scssNest);
    const r3Recon = analyzeDirectory(r3P);
    assert.equal(r3Recon.recommendedMode, "P", "Test token mocks, dsaf-audit-output, and &--mod SCSS modifiers must not push Mode P to Mode C");
    assert.equal(r3Recon.counts.tokenJsonFiles, 0);

    // Round 4 regressions: root tests/ and fixtures/ tokens/tests exclusion, apple.com domain boundary
    const r4Dir = join(scratch, "r4-root-tests");
    mkdirSync(join(r4Dir, "src/pages"), { recursive: true });
    mkdirSync(join(r4Dir, "tests"), { recursive: true });
    mkdirSync(join(r4Dir, "fixtures"), { recursive: true });
    writeFileSync(join(r4Dir, "package.json"), JSON.stringify({ name: "r4-app", dependencies: { react: "^19.0.0", vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(r4Dir, "src/pages/Home.tsx"), "export const Home = () => null;");
    writeFileSync(join(r4Dir, "tests/tokens.css"), ":root { --t: #000; }\n");
    writeFileSync(join(r4Dir, "tests/smoke.mjs"), "export const ok = true;\n");
    writeFileSync(join(r4Dir, "fixtures/tokens.css"), ":root { --f: #111; }\n");
    const r4Recon = analyzeDirectory(r4Dir);
    assert.equal(r4Recon.recommendedMode, "P", "Root tests/ and fixtures/ tokens must not push Mode P to Mode C");
    assert.equal(r4Recon.counts.cssTokenFiles, 0);
    assert.equal(r4Recon.counts.testFiles, 2, "Root tests/ files must be counted in testFiles");
    assert.equal(analyzeUrlTarget("https://apple.com").surfaceMode, "persuade", "apple.com must not match app surface rule");

    // Round 6 regressions: .app gTLD must not trigger operate surfaceMode; /dashboard & app.* still trigger operate
    assert.equal(analyzeUrlTarget("https://acme.vercel.app/").surfaceMode, "persuade");
    assert.equal(analyzeUrlTarget("https://linear.app").surfaceMode, "persuade");
    assert.equal(analyzeUrlTarget("https://app.acme.com/").surfaceMode, "operate");
    assert.equal(analyzeUrlTarget("https://acme.vercel.app/dashboard").surfaceMode, "operate");

    // Round 7 regressions: auth-token.css excluded from styleFiles, stories excluded from components/appRoutes,
    // operate surfaceMode prioritized over weak markdown count, URL query string excluded from storybook/docs detection
    const r7App = join(scratch, "r7-recon");
    mkdirSync(join(r7App, "docs"), { recursive: true });
    mkdirSync(join(r7App, "src/components"), { recursive: true });
    mkdirSync(join(r7App, "src/app/dashboard"), { recursive: true });
    writeFileSync(join(r7App, "package.json"), JSON.stringify({ name: "r7-app", dependencies: { react: "^19.0.0", vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    for (let i = 1; i <= 6; i++) writeFileSync(join(r7App, `docs/note-${i}.md`), `# Note ${i}`);
    writeFileSync(join(r7App, "src/app/dashboard/page.tsx"), "export default function Dash() { return null; }");
    writeFileSync(join(r7App, "src/components/Btn.tsx"), "export const Btn = () => null;");
    writeFileSync(join(r7App, "src/components/Btn.stories.tsx"), "export default {};");
    writeFileSync(join(r7App, "src/auth-token.css"), ":root { --tok: #fff; }\n");
    const r7Res = analyzeDirectory(r7App);
    assert.equal(r7Res.counts.styleFiles, 0, "auth-token.css must be excluded from styleFiles");
    assert.equal(r7Res.counts.components, 1, "Btn.stories.tsx must be excluded from componentFiles");
    assert.equal(r7Res.surfaceMode, "operate", "Operate dashboard route must beat weak docs markdown count");
    const r7Url = analyzeUrlTarget("https://app.example.com/?tab=docs&ref=storybook");
    assert.equal(r7Url.recommendedMode, "P");
    assert.equal(r7Url.surfaceMode, "operate");

    // Round 8 regression: dynamic [locale] routes, colocated components & stylesheets must NOT be dropped by AUTH_OR_TEST_TOKEN_RE
    const r8Dyn = join(scratch, "r8-dyn-routes");
    mkdirSync(join(r8Dyn, "app/[locale]/components"), { recursive: true });
    mkdirSync(join(r8Dyn, "app/api/auth/[token]"), { recursive: true });
    writeFileSync(join(r8Dyn, "package.json"), JSON.stringify({ name: "r8-dyn", dependencies: { next: "^16.0.0", react: "^19.0.0" }, scripts: { dev: "next dev" } }));
    writeFileSync(join(r8Dyn, "app/[locale]/page.tsx"), "export default function Page() { return null; }");
    writeFileSync(join(r8Dyn, "app/[locale]/components/Hero.tsx"), "export const Hero = () => null;");
    writeFileSync(join(r8Dyn, "app/[locale]/layout.css"), ".wrap { color: var(--fg); }\n");
    writeFileSync(join(r8Dyn, "app/api/auth/[token]/route.ts"), "export async function GET() { return null; }");
    writeFileSync(join(r8Dyn, "app/api/auth/[token]/tokens.json"), JSON.stringify({ secret: "abc" }));
    const r8Recon = analyzeDirectory(r8Dyn);
    assert.equal(r8Recon.counts.appRoutes, 2, "Dynamic [locale] route and colocated TSX under app/[locale]/ must be counted in appRoutes");
    assert.equal(r8Recon.counts.components, 1, "Component under app/[locale]/components must be counted in components");
    assert.equal(r8Recon.counts.styleFiles, 1, "Stylesheet under app/[locale] must be counted in styleFiles");
    assert.equal(r8Recon.counts.tokenJsonFiles, 0, "Dynamic API route token JSON must still be excluded");

    // Round 9 regressions (R9-A2-12, R9-A2-13): app/documents & app/doctors operate surface, @base-ui-components/react Mode S,
    // @tauri-apps/api framework detection, auth/tokens.json exclusion
    const r9App = join(scratch, "r9-operate");
    mkdirSync(join(r9App, "app/dashboard"), { recursive: true });
    mkdirSync(join(r9App, "app/documents"), { recursive: true });
    mkdirSync(join(r9App, "app/doctors"), { recursive: true });
    mkdirSync(join(r9App, "components"), { recursive: true });
    mkdirSync(join(r9App, "auth"), { recursive: true });
    writeFileSync(join(r9App, "package.json"), JSON.stringify({ name: "r9-op", dependencies: { react: "^19.0.0", zustand: "^5.0.0", "@tauri-apps/api": "^2.0.0" } }));
    writeFileSync(join(r9App, "app/dashboard/page.tsx"), "export default () => null;");
    writeFileSync(join(r9App, "app/documents/page.tsx"), "export default () => null;");
    writeFileSync(join(r9App, "app/doctors/page.tsx"), "export default () => null;");
    writeFileSync(join(r9App, "components/Table.tsx"), "export default () => null;");
    writeFileSync(join(r9App, "components/Editor.tsx"), "export default () => null;");
    writeFileSync(join(r9App, "components/Modal.tsx"), "export default () => null;");
    writeFileSync(join(r9App, "auth/tokens.json"), JSON.stringify({ access: "secret" }));
    const r9AppRes = analyzeDirectory(r9App);
    assert.equal(r9AppRes.surfaceMode, "operate", "documents/doctors routes must not be misclassified as docs/read");
    assert.ok(r9AppRes.stack.frameworks.includes("@tauri-apps/api"), "@tauri-apps/api must appear in stack.frameworks");
    assert.equal(r9AppRes.counts.tokenJsonFiles, 0, "auth/tokens.json must be excluded");

    const r9BaseUi = join(scratch, "r9-base-ui");
    mkdirSync(join(r9BaseUi, "src/components"), { recursive: true });
    writeFileSync(join(r9BaseUi, "package.json"), JSON.stringify({ name: "r9-ds", exports: "./dist/index.js", dependencies: { "@base-ui-components/react": "^0.1.0" } }));
    writeFileSync(join(r9BaseUi, "src/components/A.tsx"), "export const A = () => null;");
    writeFileSync(join(r9BaseUi, "src/components/B.tsx"), "export const B = () => null;");
    writeFileSync(join(r9BaseUi, "src/components/C.tsx"), "export const C = () => null;");
    writeFileSync(join(r9BaseUi, "src/components/A.stories.tsx"), "export default {};");
    writeFileSync(join(r9BaseUi, "src/components/B.stories.tsx"), "export default {};");
    assert.equal(analyzeDirectory(r9BaseUi).recommendedMode, "S", "@base-ui-components/react must qualify as headless DS dep in Mode S");

    // Round 10 regressions (R10-A2-15, R10-A2-16, R10-A2-17): Astro Mode C + operate detection, bounded operate regexes, nested auth/google/tokens.json exclusion & design-tokens.json discovery
    const r10Astro = join(scratch, "r10-astro");
    mkdirSync(join(r10Astro, "src/pages"), { recursive: true });
    mkdirSync(join(r10Astro, "src/components"), { recursive: true });
    mkdirSync(join(r10Astro, "src/styles"), { recursive: true });
    mkdirSync(join(r10Astro, "auth/google"), { recursive: true });
    writeFileSync(join(r10Astro, "package.json"), JSON.stringify({ name: "r10-astro", dependencies: { astro: "^5.0.0" }, scripts: { dev: "astro dev" } }));
    writeFileSync(join(r10Astro, "src/pages/dashboard.astro"), "---\n---\n<div>Dash</div>\n");
    writeFileSync(join(r10Astro, "src/components/Modal.astro"), "---\n---\n<div>Modal</div>\n");
    writeFileSync(join(r10Astro, "src/styles/global.css"), "@theme inline { --color-brand: #1d4ed8; }\n");
    writeFileSync(join(r10Astro, "src/design-tokens.json"), JSON.stringify({ brand: { $type: "color", $value: "#1d4ed8" } }));
    writeFileSync(join(r10Astro, "auth/google/tokens.json"), JSON.stringify({ access: "secret" }));
    const r10AstroRes = analyzeDirectory(r10Astro);
    assert.equal(r10AstroRes.recommendedMode, "C", "Astro app with @theme inline must recommend Mode C");
    assert.equal(r10AstroRes.surfaceMode, "operate");
    assert.equal(r10AstroRes.counts.appRoutes, 1);
    assert.equal(r10AstroRes.counts.components, 1);
    assert.equal(r10AstroRes.counts.tokenJsonFiles, 1, "src/design-tokens.json discovered and auth/google/tokens.json excluded");

    assert.equal(
      detectSurfaceMode({
        appRoutes: ["src/pages/portable/page.tsx"],
        componentFiles: ["src/components/PlatformHero.tsx", "src/components/PerformanceStats.tsx", "src/components/InformationSection.tsx"],
      }).surfaceMode,
      "persuade",
      "Substring matches like portable/Platform/Information must stay persuade"
    );
    assert.equal(
      detectSurfaceMode({
        appRoutes: ["src/pages/home/page.tsx"],
        componentFiles: ["src/components/UserSettings.tsx", "src/components/LoginForm.tsx", "src/components/FilterToolbar.tsx"],
      }).surfaceMode,
      "operate",
      "CamelCase operate components like UserSettings/LoginForm/FilterToolbar must classify operate"
    );

    // Round 11 regressions (R11-A2-17, R11-A2-18, R11-A2-23):
    const r11Nuxt = join(scratch, "r11-nuxt");
    mkdirSync(join(r11Nuxt, "assets/css"), { recursive: true });
    writeFileSync(join(r11Nuxt, "package.json"), JSON.stringify({ devDependencies: { nuxt: "^3.15.0", vue: "^3.5.0" }, scripts: { dev: "nuxt dev" } }));
    writeFileSync(join(r11Nuxt, "app.vue"), "<template><div/></template>\n");
    writeFileSync(join(r11Nuxt, "assets/css/main.css"), "@theme inline { --color-brand: #1d4ed8; }\n");
    assert.equal(analyzeDirectory(r11Nuxt).recommendedMode, "C", "Nuxt in devDependencies with @theme must recommend Mode C");

    const r11Headless = join(scratch, "r11-headlessui");
    mkdirSync(join(r11Headless, "src"), { recursive: true });
    writeFileSync(join(r11Headless, "package.json"), JSON.stringify({ dependencies: { react: "^19.0.0", "@headlessui/react": "^2.0.0" }, devDependencies: { vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(r11Headless, "src/App.tsx"), "export function App(){return <div/>}\n");
    assert.equal(analyzeDirectory(r11Headless).recommendedMode, "C", "@headlessui/react dependency must classify as DS dependency (Mode C)");

    assert.equal(
      detectSurfaceMode({ appRoutes: ["src/pages/BlogPost.tsx", "src/pages/DocsPage.tsx"], deps: [], componentFiles: [], docsHits: 0, isDesignSystem: false, allText: "" }).surfaceMode,
      "read",
      "CamelCase DocsPage/BlogPost routes must classify surfaceMode read via normSeg()"
    );
    assert.equal(analyzeUrlTarget("https://paradocs.io").surfaceMode, "persuade", "Bounded docs host segment must not match 'paradocs.io'");

    // Round 12 regressions (R12-A2-21): libs/* workspace packages, radix-vue Mode S, and .figma.batch.* detection
    const r12Nx = join(scratch, "r12-nx");
    mkdirSync(join(r12Nx, "libs/ui/src"), { recursive: true });
    mkdirSync(join(r12Nx, "apps/web/src/figma"), { recursive: true });
    writeFileSync(join(r12Nx, "package.json"), JSON.stringify({ name: "nx-mono", private: true, workspaces: ["libs/*", "apps/*"] }));
    writeFileSync(join(r12Nx, "libs/ui/package.json"), JSON.stringify({ name: "@nx/ui", dependencies: { "@supabase/supabase-js": "^2.0.0", "@radix-ui/react-dialog": "^1.0.0" } }));
    writeFileSync(join(r12Nx, "apps/web/package.json"), JSON.stringify({ name: "@nx/web", scripts: { dev: "vite" }, devDependencies: { vite: "^6.0.0" } }));
    writeFileSync(join(r12Nx, "apps/web/src/figma/Icons.figma.batch.ts"), "export default [];\n");
    const r12NxRes = analyzeDirectory(r12Nx);
    assert.equal(r12NxRes.t2MockRequired, true, "libs/ui @supabase/supabase-js must set t2MockRequired");
    assert.equal(r12NxRes.counts.packages, 3, "Nx monorepo must include root, libs/ui, and apps/web packages");
    assert.equal(r12NxRes.counts.figmaCodeConnect, 1, ".figma.batch.ts must be counted in figmaCodeConnect");
    assert.equal(r12NxRes.stack.designSystemPackages.includes("@radix-ui/react-dialog"), true);

    const r12VueDs = join(scratch, "r12-vue-ds");
    mkdirSync(join(r12VueDs, "src/components"), { recursive: true });
    writeFileSync(join(r12VueDs, "package.json"), JSON.stringify({ name: "vue-ds", exports: "./dist/index.js", dependencies: { vue: "^3.5.0", "radix-vue": "^1.9.0" } }));
    writeFileSync(join(r12VueDs, "tokens.tokens.json"), JSON.stringify({ color: { primary: { $type: "color", $value: "#1d4ed8" } } }));
    for (const c of ["Btn", "Card", "Badge"]) writeFileSync(join(r12VueDs, `src/components/${c}.vue`), "<template><div/></template>\n");
    assert.equal(analyzeDirectory(r12VueDs).recommendedMode, "S", "Vue DS using radix-vue headless primitives must classify as Mode S");

    // Round 13 regressions (R13-A2-18, R13-A2-20): reka-ui/bits-ui detection & quoted @theme immunity
    const r13Reka = join(scratch, "r13-reka");
    mkdirSync(join(r13Reka, "src"), { recursive: true });
    writeFileSync(join(r13Reka, "package.json"), JSON.stringify({ name: "vue-app", dependencies: { vue: "^3.5.0", "reka-ui": "^2.0.0" }, devDependencies: { vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(r13Reka, "src/App.vue"), "<template><div/></template>\n");
    const r13RekaRes = analyzeDirectory(r13Reka);
    assert.deepEqual(r13RekaRes.stack.designSystemPackages, ["reka-ui"]);
    assert.equal(r13RekaRes.recommendedMode, "C");

    const r13Bits = join(scratch, "r13-bits");
    mkdirSync(join(r13Bits, "src"), { recursive: true });
    writeFileSync(join(r13Bits, "package.json"), JSON.stringify({ name: "svelte-app", dependencies: { svelte: "^5.0.0", "bits-ui": "^1.0.0" }, devDependencies: { vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(r13Bits, "src/App.svelte"), "<div/>\n");
    const r13BitsRes = analyzeDirectory(r13Bits);
    assert.deepEqual(r13BitsRes.stack.designSystemPackages, ["bits-ui"]);
    assert.equal(r13BitsRes.recommendedMode, "C");

    const r13QuoteTheme = join(scratch, "r13-qtheme");
    mkdirSync(join(r13QuoteTheme, "src"), { recursive: true });
    writeFileSync(join(r13QuoteTheme, "package.json"), JSON.stringify({ name: "plain-app", devDependencies: { vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(r13QuoteTheme, "src/styles.css"), ['.footer::after { content: "', 'help', '@', 'theme.example"; }\n'].join(""));
    const r13QtRes = analyzeDirectory(r13QuoteTheme);
    assert.equal(r13QtRes.stack.hasTailwindTheme, false);
    assert.equal(r13QtRes.recommendedMode, "P");

    // Round 14 regressions (R14-A2-15, R14-A2-19): quoted --var: exclusion & symlinked monorepo traversal with cycle/broken-link safety
    const r14QVar = join(scratch, "r14-qvar");
    mkdirSync(join(r14QVar, "src"), { recursive: true });
    writeFileSync(join(r14QVar, "package.json"), JSON.stringify({ name: "qvar-app" }));
    writeFileSync(join(r14QVar, "src/tip.css"), '.tip::after { content: "--fake: 1"; }\n');
    assert.equal(analyzeDirectory(r14QVar).counts.cssCustomPropDefsSampled, 0, "Quoted CSS content '--fake: 1' must not inflate cssCustomPropDefsSampled");

    const r14SymApp = join(scratch, "r14-sym-app");
    const r14Shared = join(r14SymApp, ".pnpm-store", "shared-ds");
    mkdirSync(join(r14SymApp, "packages"), { recursive: true });
    mkdirSync(join(r14Shared, "components"), { recursive: true });
    writeFileSync(join(r14SymApp, "package.json"), JSON.stringify({ name: "mono-ds", private: true, exports: "./dist/index.js" }));
    writeFileSync(join(r14Shared, "tokens.tokens.json"), JSON.stringify({ color: { primary: { $type: "color", $value: "#1d4ed8" } } }));
    for (const c of ["Button", "Card", "Badge"]) writeFileSync(join(r14Shared, `components/${c}.tsx`), "export const X = () => null;\n");
    let r14SymOk = trySym(r14Shared, join(r14SymApp, "packages/design"), dirSymType);
    r14SymOk = trySym(r14SymApp, join(r14Shared, "loop-back"), dirSymType) && r14SymOk;
    trySym(join(r14SymApp, "missing.css"), join(r14SymApp, "broken.css"), "file");
    if (r14SymOk) {
      const r14SymRes = analyzeDirectory(r14SymApp);
      assert.equal(r14SymRes.counts.tokenJsonFiles, 1, "Symlinked packages/design tokens must be discovered");
      assert.equal(r14SymRes.counts.components, 3, "Symlinked packages/design components must be discovered");
      assert.equal(r14SymRes.recommendedMode, "S");
    }

    // Round 16 regressions (R16-A2-18): fixtures/components.json and *-components.json must not flip Mode P to Mode C; acronym components must detect operate
    const r16ModeP = join(scratch, "r16-modep");
    mkdirSync(join(r16ModeP, "fixtures"), { recursive: true });
    mkdirSync(join(r16ModeP, "src/components"), { recursive: true });
    writeFileSync(join(r16ModeP, "package.json"), JSON.stringify({ name: "plain-app", devDependencies: { vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(r16ModeP, "fixtures/components.json"), "{}");
    writeFileSync(join(r16ModeP, "src/data-components.json"), "{}");
    writeFileSync(join(r16ModeP, "src/components/HTMLTable.tsx"), "export const HTMLTable = () => null;\n");
    writeFileSync(join(r16ModeP, "src/components/JSONEditor.tsx"), "export const JSONEditor = () => null;\n");
    writeFileSync(join(r16ModeP, "src/components/UIModal.tsx"), "export const UIModal = () => null;\n");
    const r16Res = analyzeDirectory(r16ModeP);
    assert.equal(r16Res.recommendedMode, "P");
    assert.equal(r16Res.stack.hasShadcnMarkers, false);
    assert.equal(r16Res.surfaceMode, "operate");

    // Round 17 regression (R17-A2-R1): non-design *token*.json config files must not inflate tokenJsonFiles or flip Mode P to Mode C
    const r17TokCfg = join(scratch, "r17-token-config");
    mkdirSync(join(r17TokCfg, "src"), { recursive: true });
    writeFileSync(join(r17TokCfg, "package.json"), JSON.stringify({ name: "r17-mode-p", dependencies: { next: "^16.0.0", react: "^19.0.0" }, scripts: { dev: "next dev" } }));
    writeFileSync(join(r17TokCfg, "src/App.tsx"), "export const App = () => null;\n");
    writeFileSync(join(r17TokCfg, "src/token-config.json"), JSON.stringify({ expirySeconds: 3600, issuer: "auth" }));
    writeFileSync(join(r17TokCfg, "src/pagination-token.json"), JSON.stringify({ ttl: 600, prefix: "pg" }));
    const r17Res = analyzeDirectory(r17TokCfg);
    assert.equal(r17Res.counts.tokenJsonFiles, 0, "Non-design token-config.json must not count toward tokenJsonFiles");
    assert.equal(r17Res.recommendedMode, "P", "Non-design *token*.json files must not flip Mode P app to Mode C");

    // Round 18 regressions (R18-A2-17, R18-A2-20): generic { value: "cursor_123" }, showcase image asset, and non-HTTP URL rejection
    writeFileSync(join(r17TokCfg, "src/custom-token.json"), JSON.stringify({ pagination: { value: "cursor_123" } }));
    mkdirSync(join(r17TokCfg, "public/images"), { recursive: true });
    writeFileSync(join(r17TokCfg, "public/images/showcase-hero.png"), "png\n");
    const r18Res = analyzeDirectory(r17TokCfg);
    assert.equal(r18Res.counts.tokenJsonFiles, 0);
    assert.equal(r18Res.recommendedMode, "P");
    assert.equal(r18Res.surfaceMode, "persuade");
    assert.throws(() => analyzeUrlTarget("file" + ":///etc/passwd"), /Invalid URL/);

    // Round 19 regression (R19-A2-17): session config durations must not trigger tokenJsonFiles; hyphenated -app hostnames stay persuade
    writeFileSync(join(r17TokCfg, "src/session-token.json"), JSON.stringify({ session: { duration: "300s" } }));
    const r19Res = analyzeDirectory(r17TokCfg);
    assert.equal(r19Res.counts.tokenJsonFiles, 0, "session.duration='300s' in *token*.json must not flag design tokens");
    assert.equal(r19Res.recommendedMode, "P");
    assert.equal(analyzeUrlTarget("https://my-app.com/").surfaceMode, "persuade");
    assert.equal(analyzeUrlTarget("https://app.example.com/").surfaceMode, "operate");
    assert.equal(analyzeUrlTarget("https://example.com/app").surfaceMode, "operate");

    // Round 20 regression (R20-A2-L16): camelCase non-design keys in *tokens*.json must stay Mode P
    writeFileSync(join(r17TokCfg, "src/config-tokens.json"), JSON.stringify({ sessionTimeout: { duration: "5s" }, authConfig: { value: "500ms" } }));
    const r20Res = analyzeDirectory(r17TokCfg);
    assert.equal(r20Res.counts.tokenJsonFiles, 0, "CamelCase sessionTimeout/authConfig in *tokens*.json must not flag design tokens");
    assert.equal(r20Res.recommendedMode, "P");

    // Round 21 regression (R21-A2-M7): acronym-prefixed non-design keys (HTTPTimeout, JWTSecret) stay Mode P
    writeFileSync(join(r17TokCfg, "src/config-tokens.json"), JSON.stringify({ HTTPTimeout: { duration: "5s" }, JWTSecret: { value: "500ms" }, APIConfig: { value: "100ms" } }));
    const r21AcrRes = analyzeDirectory(r17TokCfg);
    assert.equal(r21AcrRes.counts.tokenJsonFiles, 0, "Acronym-prefixed HTTPTimeout/JWTSecret/APIConfig must not flag design tokens");
    assert.equal(r21AcrRes.recommendedMode, "P");

    // Round 22 regression (R22-A2-L3): csrf/access/refresh/bearer camelCase keys in *tokens*.json stay Mode P
    writeFileSync(
      join(r17TokCfg, "src/auth-vars.tokens.json"),
      JSON.stringify({ CSRFToken: { value: "5s" }, accessToken: { duration: "10s" }, bearerToken: { value: "500ms" } })
    );
    writeFileSync(
      join(r17TokCfg, "src/config-tokens.json"),
      JSON.stringify({ CSRFToken: { value: "5s" }, accessToken: { duration: "10s" }, refreshTTL: { value: "500ms" }, bearerToken: { value: "100ms" } })
    );
    const r22AuthRes = analyzeDirectory(r17TokCfg);
    assert.equal(r22AuthRes.counts.tokenJsonFiles, 0, "R22 L3: CSRFToken/accessToken/bearerToken in *tokens*.json must stay Mode P");
    assert.equal(r22AuthRes.recommendedMode, "P");

    const reconSelfPath = fileURLToPath(RECON_MODULE_URL);
    assert.equal(spawnSync(process.execPath, [reconSelfPath, "--unknown-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [reconSelfPath, scratch, "--out", "   "], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [reconSelfPath, scratch, scratch], { encoding: "utf8" }).status, 2);

    // Round 24 regressions (A2-M2 generic type/non-dotted alias rejection, A4-M7 invalid URL & file target exit 2)
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ limit: { type: "number", value: 10 }, msg: { value: "{foo}" } })).valid, false);
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ scale: { type: "other", value: "{unknown.ref}" } })).valid, false);
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ spacing: { sm: { type: "number", value: 4 } } })).valid, true);
    const nonDirFile = join(scratch, "single.json");
    writeFileSync(nonDirFile, "{}");
    assert.equal(spawnSync(process.execPath, [reconSelfPath, nonDirFile], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [reconSelfPath, "https://[::invalid"], { encoding: "utf8" }).status, 2);

    // Round 25 regressions (A2-M6 JSON/manifest/non-design parents/inDomain, A4-H1 live leaf symlink, A4-L1 isDirectCliEntry)
    assert.equal(hasDesignTokenEvidence('{ "$value": broken').valid, false);
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ desc: '"$value": 1' })).valid, false);
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ name: "MyApp", short_name: "App", icons: [], theme_color: "#ffffff" })).valid, false);
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ retries: { delay: { value: "500ms" } }, worker: { value: "16px" }, keepalive: { value: "2s" } })).valid, false);
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ spacing: { gap: { value: "16px" } } })).valid, true);
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ cardSpacing: { sm: "8px" } })).valid, true);
    const reconSymOut = join(scratch, "recon-sym.json");
    const reconSecret = join(scratch, "secret.json");
    writeFileSync(reconSecret, "{}");
    if (trySym(reconSecret, reconSymOut, "file")) {
      assert.equal(spawnSync(process.execPath, [reconSelfPath, r17TokCfg, "--out", reconSymOut], { encoding: "utf8" }).status, 2);
    }
    const reconCliSym = join(scratch, "recon-cli-sym.mjs");
    if (trySym(reconSelfPath, reconCliSym, "file")) {
      assert.equal(spawnSync(process.execPath, [reconCliSym, "--help"], { encoding: "utf8" }).status, 0);
    }

    // Round 28 (A2-M2): --out must reject symlink dir escape out of local target directory
    const r28ReconProj = join(scratch, "r28-recon-proj");
    const r28ReconOut = join(scratch, "r28-recon-outside");
    mkdirSync(join(r28ReconProj, "out"), { recursive: true });
    mkdirSync(r28ReconOut, { recursive: true });
    if (trySym(r28ReconOut, join(r28ReconProj, "out/sym"), dirSymType)) {
      assert.equal(
        spawnSync(process.execPath, [reconSelfPath, r28ReconProj, "--out", join(r28ReconProj, "out/sym/evil.json")], { encoding: "utf8" }).status,
        2,
        "R28 A2-M2: recon --out must reject symlink escape out of target directory"
      );
      assert.equal(existsSync(join(r28ReconOut, "evil.json")), false);
    }

    // Round 29 (A2-L11): !negated workspace globs must exclude matching packages even under packages/*
    const r29WsProj = join(scratch, "r29-ws-proj");
    mkdirSync(join(r29WsProj, "packages/ui"), { recursive: true });
    mkdirSync(join(r29WsProj, "packages/ignored"), { recursive: true });
    writeFileSync(join(r29WsProj, "package.json"), JSON.stringify({ name: "ws-root", private: true, workspaces: { packages: ["packages/*", "!packages/ignored"] } }));
    writeFileSync(join(r29WsProj, "packages/ui/package.json"), JSON.stringify({ name: "@app/ui", dependencies: { react: "^18.0.0" } }));
    writeFileSync(join(r29WsProj, "packages/ignored/package.json"), JSON.stringify({ name: "@app/ignored", dependencies: { vue: "^3.0.0" } }));
    const r29WsRes = analyzeDirectory(r29WsProj);
    assert.equal(r29WsRes.counts.packages, 2, "R29 A2-L11: !packages/ignored must be excluded from package count");
    assert.deepEqual(r29WsRes.stack.frameworks, ["react"], "R29 A2-L11: excluded workspace deps must not pollute frameworks");

    // Round 31 (A2-L11): Tailwind v4 plugin packages (@tailwindcss/vite, @tailwindcss/postcss, @tailwindcss/cli) must appear in stack.frameworks
    for (const twPkg of ["@tailwindcss/vite", "@tailwindcss/postcss", "@tailwindcss/cli"]) {
      const r31TwProj = join(scratch, `r31-${twPkg.replace(/[^a-z0-9]/gi, "-")}`);
      mkdirSync(r31TwProj, { recursive: true });
      writeFileSync(join(r31TwProj, "package.json"), JSON.stringify({ name: "r31-tw4", devDependencies: { [twPkg]: "^4.0.0" } }));
      const r31TwRes = analyzeDirectory(r31TwProj);
      assert.ok(r31TwRes.stack.frameworks.includes(twPkg), `R31 A2-L11: ${twPkg} must appear in stack.frameworks`);
    }

    // Round 32 (A2-L6): leading !negated workspace glob before positive glob must still exclude matching package
    const r32WsProj = join(scratch, "r32-ws-neg-first");
    mkdirSync(join(r32WsProj, "packages/ui"), { recursive: true });
    mkdirSync(join(r32WsProj, "packages/ignored"), { recursive: true });
    writeFileSync(join(r32WsProj, "package.json"), JSON.stringify({ name: "ws-neg", private: true, workspaces: ["!packages/ignored", "packages/*"] }));
    writeFileSync(join(r32WsProj, "packages/ui/package.json"), JSON.stringify({ name: "@app/ui", dependencies: { react: "^18.0.0" } }));
    writeFileSync(
      join(r32WsProj, "packages/ignored/package.json"),
      JSON.stringify({ name: "@app/ignored", dependencies: { vue: "^3.0.0", "@mui/material": "^5.0.0", firebase: "^10.0.0" } })
    );
    const r32WsRes = analyzeDirectory(r32WsProj);
    assert.equal(r32WsRes.counts.packages, 2, "R32 A2-L6: leading !packages/ignored must still exclude ignored package");
    assert.deepEqual(r32WsRes.stack.frameworks, ["react"]);
    assert.deepEqual(r32WsRes.stack.designSystemPackages, []);
    assert.equal(r32WsRes.t2MockRequired, false);

    // Round 43 (R42-A1-M1): symlinks escaping rootDir must be ignored by collectFiles / analyzeDirectory
    const r43Ext = join(scratch, "r43-ext");
    const r43Repo = join(scratch, "r43-repo");
    mkdirSync(r43Ext, { recursive: true });
    mkdirSync(r43Repo, { recursive: true });
    writeFileSync(join(r43Ext, ".env.local"), "SUPABASE_URL=https://x.supabase.co\n");
    writeFileSync(join(r43Ext, "package.json"), JSON.stringify({ dependencies: { "@mui/material": "^5.0.0" } }));
    writeFileSync(join(r43Repo, "index.html"), "<main><h1>Clean</h1></main>\n");
    trySym(join(r43Ext, ".env.local"), join(r43Repo, ".env.local"), "file");
    trySym(r43Ext, join(r43Repo, "ext-dir"), dirSymType);
    const r43Res = analyzeDirectory(r43Repo);
    assert.deepEqual(r43Res.cloudEnvKeysDetected, [], "R43 A1-M1: external symlinked .env.local must not leak keys");
    assert.equal(r43Res.counts.packages, 0, "R43 A1-M1: external symlinked dir must not traverse external package.json");

    // Round 54 (R54 #3): pure $extends, typed $ref, and alias-only $extensions.mode DTCG files
    assert.deepEqual(
      hasDesignTokenEvidence(JSON.stringify({ btn: { $extends: "{base.btn}" } })),
      { dtcg: true, valid: true },
      "R54 #3: pure $extends DTCG file must return { dtcg: true, valid: true }"
    );
    assert.deepEqual(
      hasDesignTokenEvidence(JSON.stringify({ brand: { $type: "color", $ref: "#/palette/blue" } })),
      { dtcg: true, valid: true },
      "R54 #3: typed $ref DTCG file must return { dtcg: true, valid: true }"
    );
    assert.deepEqual(
      hasDesignTokenEvidence(JSON.stringify({ bg: { $type: "color", $extensions: { mode: { light: "{p.a}", dark: "{p.b}" } } } })),
      { dtcg: true, valid: true },
      "R54 #3: alias-only $extensions.mode DTCG file must return { dtcg: true, valid: true }"
    );
    assert.deepEqual(
      hasDesignTokenEvidence(
        JSON.stringify({
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: { theme: { $type: "string", $ref: "#/$defs/theme" } },
          $defs: { theme: { type: "string" } },
        })
      ),
      { dtcg: false, valid: false },
      "R54 #3: JSON Schema with $ref must still be rejected"
    );

    // R57 (A4-L4 & A4-M6): detectSurfaceMode null/undefined safety + URL credential/query stripping & IPv4-mapped IPv6 loopback
    assert.doesNotThrow(() => detectSurfaceMode(null), "R57 A4-L4: detectSurfaceMode(null) must not throw");
    assert.doesNotThrow(() => detectSurfaceMode(undefined), "R57 A4-L4: detectSurfaceMode(undefined) must not throw");
    assert.equal(detectSurfaceMode(null).surfaceMode, "persuade", "R57 A4-L4: detectSurfaceMode(null) must return default surfaceMode");
    const r57SanitizedUrl = analyzeUrlTarget("https://user:secret-pass@example.com/app?token=abc#frag");
    assert.equal(r57SanitizedUrl.target, "https://example.com/app", "R57 A4-M6: analyzeUrlTarget must strip credentials, query, and fragment");
    assert.doesNotMatch(r57SanitizedUrl.target, /secret-pass|token=abc|frag/);
    const r57MappedV6 = analyzeUrlTarget("http://[::ffff:127.0.0.1]:3000/");
    assert.equal(r57MappedV6.t2MockRequired, true, "R57 A4-M6: ::ffff:127.0.0.1 must be detected as loopback");
    assert.equal(analyzeUrlTarget("http://[::ffff:7f00:1]:3000/").t2MockRequired, true, "R57 A4-M6: ::ffff:7f00:1 must be detected as loopback");

    // R58 (A4-L: detectSurfaceMode null fields, A4-M: globToPkgRe **, A4-L: localhost. / [::]):
    assert.doesNotThrow(
      () => detectSurfaceMode({ deps: null, relFiles: null, appRoutes: null, componentFiles: null }),
      "R58 A4-L: detectSurfaceMode must tolerate explicit null fields"
    );
    assert.equal(detectSurfaceMode({ deps: null, relFiles: null }).surfaceMode, "persuade");

    const r58NegWs = join(scratch, "r58-neg-ws");
    mkdirSync(join(r58NegWs, "packages/ignored"), { recursive: true });
    mkdirSync(join(r58NegWs, "packages/ignored-other"), { recursive: true });
    mkdirSync(join(r58NegWs, "apps/web"), { recursive: true });
    writeFileSync(join(r58NegWs, "package.json"), JSON.stringify({ private: true, workspaces: ["packages/**", "!packages/ignored/**"] }));
    writeFileSync(
      join(r58NegWs, "packages/ignored/package.json"),
      JSON.stringify({ name: "ignored", dependencies: { "@mui/material": "^5.0.0" } })
    );
    writeFileSync(
      join(r58NegWs, "packages/ignored-other/package.json"),
      JSON.stringify({ name: "kept-sibling", dependencies: { react: "^19.0.0" } })
    );
    writeFileSync(join(r58NegWs, "apps/web/package.json"), JSON.stringify({ name: "web", dependencies: { react: "^19.0.0" } }));
    const r58NegRes = analyzeDirectory(r58NegWs);
    assert.equal(r58NegRes.counts.packages, 2, "R58 A4-M: !packages/ignored/** must exclude ignored/package.json without excluding ignored-other");
    assert.deepEqual(r58NegRes.stack.designSystemPackages, [], "R58 A4-M: excluded package deps must not leak");

    for (const [label, ws] of [
      ["packages/**/*", ["packages/**/*"]],
      ["**/packages/*", ["**/packages/*"]],
    ]) {
      const wsDir = join(scratch, `r58-${label.replace(/[/*]/g, "_")}`);
      mkdirSync(join(wsDir, "packages/ui"), { recursive: true });
      writeFileSync(join(wsDir, "package.json"), JSON.stringify({ private: true, workspaces: ws }));
      writeFileSync(join(wsDir, "packages/ui/package.json"), JSON.stringify({ name: "ui", dependencies: { react: "^19.0.0" } }));
      const wsRes = analyzeDirectory(wsDir);
      assert.equal(wsRes.counts.packages, 2, `R58 A4-M: ${label} must include 2-level packages/ui/package.json`);
      assert.ok(wsRes.stack.frameworks.includes("react"), `R58 A4-M: ${label} must detect react in packages/ui`);
    }

    assert.equal(analyzeUrlTarget("http://localhost.:3000/").t2MockRequired, true, "R58 A4-L: trailing-dot localhost. must be local T2");
    assert.equal(analyzeUrlTarget("http://sub.localhost.:3000/").t2MockRequired, true, "R58 A4-L: trailing-dot *.localhost. must be local T2");
    assert.equal(analyzeUrlTarget("http://[::]:3000/").t2MockRequired, true, "R58 A4-L: IPv6 unspecified [::] must be local T2");

    // R59 #10: brace-expanded workspace globs ({apps,packages}/*, negative !packages/{legacy,old}/**, nested)
    {
      const r59BraceWs = join(scratch, "r59-brace-ws");
      mkdirSync(join(r59BraceWs, "apps/web/src"), { recursive: true });
      mkdirSync(join(r59BraceWs, "packages/ui/src"), { recursive: true });
      mkdirSync(join(r59BraceWs, "packages/legacy/src"), { recursive: true });
      writeFileSync(
        join(r59BraceWs, "package.json"),
        JSON.stringify({ name: "root", private: true, workspaces: ["{apps,packages}/*", "!packages/{legacy,old}/**"] })
      );
      writeFileSync(join(r59BraceWs, "packages/ui/package.json"), JSON.stringify({ name: "@acme/ui", dependencies: { "@mui/material": "^5.0.0" } }));
      writeFileSync(
        join(r59BraceWs, "apps/web/package.json"),
        JSON.stringify({ name: "@acme/web", dependencies: { next: "^15.0.0", react: "^19.0.0" }, scripts: { dev: "next dev" } })
      );
      writeFileSync(
        join(r59BraceWs, "packages/legacy/package.json"),
        JSON.stringify({ name: "@acme/legacy", dependencies: { antd: "^5.0.0" } })
      );
      writeFileSync(join(r59BraceWs, "apps/web/src/App.tsx"), "export default function App() { return null; }\n");
      const r59Res = analyzeDirectory(r59BraceWs);
      assert.equal(r59Res.counts.packages, 3, "R59 #10: brace-expanded workspace globs must match apps/web + packages/ui while excluding packages/legacy");
      assert.equal(r59Res.recommendedMode, "C");
      assert.ok(r59Res.stack.frameworks.includes("react") && r59Res.stack.frameworks.includes("next"));
      assert.deepEqual(r59Res.stack.designSystemPackages, ["@mui/material"], "R59 #10: negated !packages/{legacy,old}/** must exclude legacy antd");

      const r59NestedWs = join(scratch, "r59-nested-brace-ws");
      mkdirSync(join(r59NestedWs, "apps/admin"), { recursive: true });
      mkdirSync(join(r59NestedWs, "packages/web"), { recursive: true });
      writeFileSync(join(r59NestedWs, "package.json"), JSON.stringify({ name: "root", private: true, workspaces: ["{apps/admin,packages/{ui,web}}"] }));
      writeFileSync(join(r59NestedWs, "apps/admin/package.json"), JSON.stringify({ name: "admin", dependencies: { react: "^19.0.0" } }));
      writeFileSync(join(r59NestedWs, "packages/web/package.json"), JSON.stringify({ name: "web", dependencies: { vue: "^3.5.0" } }));
      const r59NestedRes = analyzeDirectory(r59NestedWs);
      assert.equal(r59NestedRes.counts.packages, 3, "R59 #10: nested workspace brace glob must expand all matching branches");
      assert.ok(r59NestedRes.stack.frameworks.includes("react") && r59NestedRes.stack.frameworks.includes("vue"));
    }

    // R60 #9: stylesheet files with <svg> in custom property value keep allowJsx disabled
    {
      const r60CssSvgDir = join(scratch, "r60-css-svg-hint");
      mkdirSync(join(r60CssSvgDir, "src"), { recursive: true });
      writeFileSync(join(r60CssSvgDir, "package.json"), JSON.stringify({ name: "app", dependencies: { react: "^19.0.0" }, scripts: { dev: "vite" } }));
      writeFileSync(join(r60CssSvgDir, "src/App.tsx"), "export const App = () => null;\n");
      writeFileSync(join(r60CssSvgDir, "src/app.css"), ":root { --icon-hint: <svg>; }\n/* @theme { --color-brand: #1d4ed8; } */\n");
      const r60Res = analyzeDirectory(r60CssSvgDir);
      assert.equal(r60Res.stack.hasTailwindTheme, false, "R60 #9: commented @theme after --icon-hint: <svg> must not trigger hasTailwindTheme");
      assert.equal(r60Res.counts.cssCustomPropDefsSampled, 1, "R60 #9: --icon-hint alone counts as 1 sampled CSS var");
    }

    // R62 #9: W3C DTCG 2025.10 $root group tokens must be recognized by hasDesignTokenEvidence
    {
      const dtcgRootCheck = hasDesignTokenEvidence(
        JSON.stringify({ button: { primary: { $root: { $type: "color", $value: "#0055aa" } } } })
      );
      assert.deepEqual(dtcgRootCheck, { dtcg: true, valid: true }, "R62 #9: $root DTCG group token must be discovered");
      const schemaCheck = hasDesignTokenEvidence(
        JSON.stringify({
          $schema: "https://json-schema.org/draft/2020-12/schema",
          $defs: { Button: { properties: { $value: { type: "string" } } } },
          properties: { name: { type: "string" } },
        })
      );
      assert.deepEqual(schemaCheck, { dtcg: false, valid: false }, "R62 #9: JSON Schema with $schema/$defs must still be rejected");
    }

    // R63 #8 (DTCG mode keys & spaced $extends) & #9 (direct tokens/ root dir discovery):
    {
      for (const [label, obj] of [
        ["com.figma.mode", { button: { $extensions: { "com.figma.mode": { light: "#ffffff", dark: "#111111" } } } }],
        ["org.designtokens.mode", { button: { $extensions: { "org.designtokens.mode": { light: "#ffffff", dark: "#111111" } } } }],
        ["spaced $extends", { button: { $extends: "{Button Base}" } }],
      ]) {
        assert.deepEqual(
          hasDesignTokenEvidence(JSON.stringify(obj)),
          { dtcg: true, valid: true },
          `R63 #8: hasDesignTokenEvidence must recognize ${label}`
        );
      }

      const r63TokensRoot = join(scratch, "tokens");
      mkdirSync(r63TokensRoot, { recursive: true });
      writeFileSync(
        join(r63TokensRoot, "colors.json"),
        JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } })
      );
      writeFileSync(
        join(r63TokensRoot, "palette.css"),
        ":root {\n" + Array.from({ length: 12 }, (_, idx) => `  --tok-${idx}: ${idx * 4}px;`).join("\n") + "\n}\n"
      );
      const r63RootRecon = analyzeDirectory(r63TokensRoot);
      assert.equal(r63RootRecon.counts.tokenJsonFiles, 1, "R63 #9: direct tokens/ target must discover colors.json");
      assert.equal(r63RootRecon.stack.hasDtcgTokens, true, "R63 #9: direct tokens/ target must report hasDtcgTokens=true");
      assert.ok(r63RootRecon.counts.cssTokenFiles >= 1, "R63 #9: direct tokens/ target must discover palette.css");
    }

    // R91 A2-M1: JSON Schema files without "schema" in filename must still be rejected while real DTCG files with local $schema + "properties" group remain valid
    {
      for (const [label, obj] of [
        [
          "json-schema.org $value",
          {
            $schema: "https://json-schema.org/draft/2020-12/schema",
            properties: { $value: { type: "string" } },
          },
        ],
        [
          "local $schema + object properties",
          {
            $schema: "./meta.json",
            type: "object",
            properties: {
              color: {
                properties: {
                  value: { type: "string", default: "#fff" },
                },
              },
            },
          },
        ],
        [
          "$defs + $extensions.mode",
          {
            $defs: { Mode: { type: "object" } },
            properties: {
              color: { $extensions: { mode: { light: "#ffffff" } } },
            },
          },
        ],
      ]) {
        assert.deepEqual(
          hasDesignTokenEvidence(JSON.stringify(obj)),
          { dtcg: false, valid: false },
          `R91 A2-M1 (${label}): JSON Schema must be rejected`
        );
      }

      const r91DtcgSchemaDir = join(scratch, "r91-dtcg-schema");
      mkdirSync(join(r91DtcgSchemaDir, "tokens"), { recursive: true });
      writeFileSync(
        join(r91DtcgSchemaDir, "tokens/dtcg-spec.json"),
        JSON.stringify({
          $schema: "https://json-schema.org/draft/2020-12/schema",
          properties: {
            $value: { type: "string" },
            color: { value: "#ffffff" },
          },
        })
      );
      const r91SchemaRecon = analyzeDirectory(r91DtcgSchemaDir);
      assert.equal(r91SchemaRecon.counts.tokenJsonFiles, 0, "R91 A2-M1: schema under tokens/ without 'schema' in name must not count as token file");
      assert.equal(r91SchemaRecon.stack.hasDtcgTokens, false);

      assert.deepEqual(
        hasDesignTokenEvidence(
          JSON.stringify({
            $schema: "./tokens.schema.json",
            properties: { gap: { $value: "8px", $type: "dimension" } },
          })
        ),
        { dtcg: true, valid: true },
        "R91 A2-M1: real DTCG token file with local $schema and 'properties' token group must still be detected"
      );
    }

    // R96 A3-L1: symlinks resolving into SKIP_DIRS, hidden dot-dirs (except .storybook), or mobile public dirs must be excluded
    {
      const r96SymDir = join(scratch, "r96-symlinks");
      mkdirSync(join(r96SymDir, "node_modules/fake-pkg"), { recursive: true });
      mkdirSync(join(r96SymDir, ".git"), { recursive: true });
      mkdirSync(join(r96SymDir, ".secret-dir"), { recursive: true });
      mkdirSync(join(r96SymDir, "ios/App/App/public"), { recursive: true });
      mkdirSync(join(r96SymDir, ".storybook"), { recursive: true });
      mkdirSync(join(r96SymDir, "src"), { recursive: true });
      writeFileSync(join(r96SymDir, "node_modules/fake-pkg/tokens.json"), JSON.stringify({ color: { bg: { $value: "#fff" } } }));
      writeFileSync(join(r96SymDir, ".git/tokens.json"), JSON.stringify({ color: { git: { $value: "#000" } } }));
      writeFileSync(join(r96SymDir, ".secret-dir/hidden.css"), ":root { --secret: #123; }\n");
      writeFileSync(join(r96SymDir, "ios/App/App/public/bundle.css"), ".a { color: red; }\n");
      writeFileSync(join(r96SymDir, ".storybook/main.ts"), "export default {};\n");
      writeFileSync(join(r96SymDir, ".env.local"), "STRIPE_KEY=test\n");
      writeFileSync(join(r96SymDir, "src/App.tsx"), "export function App() { return <main />; }\n");
      const r96DirsOk =
        trySym(join(r96SymDir, "node_modules"), join(r96SymDir, "vendor-nm"), dirSymType) &&
        trySym(join(r96SymDir, ".git"), join(r96SymDir, "git-alias"), dirSymType) &&
        trySym(join(r96SymDir, ".secret-dir"), join(r96SymDir, "hidden-alias"), dirSymType) &&
        trySym(join(r96SymDir, "ios/App/App/public"), join(r96SymDir, "mob-alias"), dirSymType) &&
        trySym(join(r96SymDir, ".storybook"), join(r96SymDir, "sb-alias"), dirSymType);
      trySym(join(r96SymDir, "node_modules/fake-pkg/tokens.json"), join(r96SymDir, "src/leak.json"), "file");
      trySym(join(r96SymDir, ".secret-dir/hidden.css"), join(r96SymDir, "src/hidden-file.css"), "file");

      if (r96DirsOk) {
        const r96Res = analyzeDirectory(r96SymDir);
        assert.equal(r96Res.counts.tokenJsonFiles, 0, `R96 A3-L1: symlinked node_modules/.git tokens must be excluded: ${JSON.stringify(r96Res)}`);
        assert.equal(r96Res.counts.styleFiles, 0, `R96 A3-L1: symlinked hidden/mobile css must be excluded: ${JSON.stringify(r96Res)}`);
        assert.ok(r96Res.counts.stories >= 1 && r96Res.samples.stories.some((f) => f.includes(".storybook/main.ts")), `R96 A3-L1: .storybook must remain included: ${JSON.stringify(r96Res)}`);
        assert.ok(r96Res.samples.envFiles.includes(".env.local"), `R96 A3-L1: root .env.local must remain discovered: ${JSON.stringify(r96Res.samples.envFiles)}`);
        assert.ok(!r96Res.samples.tokenFiles.some((f) => f.includes("leak") || f.includes("hidden")), `R96 A3-L1 sample leaks: ${JSON.stringify(r96Res.samples.tokenFiles)}`);
      }
    }

    // R97 A3-M1: canonical directories and files must win over alphabetically earlier symlink aliases
    {
      const r97AliasDir = join(scratch, "r97-sym-priority");
      mkdirSync(join(r97AliasDir, "packages/ds/src/components"), { recursive: true });
      writeFileSync(
        join(r97AliasDir, "package.json"),
        JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] })
      );
      writeFileSync(
        join(r97AliasDir, "packages/ds/package.json"),
        JSON.stringify({ name: "@acme/ds", exports: { ".": "./src/index.ts" } })
      );
      for (const name of ["Button", "Input", "Card"]) {
        writeFileSync(join(r97AliasDir, `packages/ds/src/components/${name}.tsx`), `export const ${name} = () => null;\n`);
      }
      writeFileSync(
        join(r97AliasDir, "packages/ds/tokens.json"),
        JSON.stringify({ color: { primary: { $value: "#112233", $type: "color" } } })
      );
      const r97DirsOk =
        trySym(join(r97AliasDir, "packages/ds"), join(r97AliasDir, "a-alias"), dirSymType) &&
        trySym(join(r97AliasDir, "packages/ds/src/components"), join(r97AliasDir, "a-comp-alias"), dirSymType);
      trySym(join(r97AliasDir, "packages/ds/tokens.json"), join(r97AliasDir, "a-tokens.json"), "file");

      if (r97DirsOk) {
        const r97Res = analyzeDirectory(r97AliasDir);
        assert.equal(r97Res.counts.packages, 2, `R97 A3-M1 expected 2 packages: ${JSON.stringify(r97Res)}`);
        assert.equal(r97Res.counts.components, 3, `R97 A3-M1 expected 3 components: ${JSON.stringify(r97Res)}`);
        assert.equal(r97Res.counts.tokenJsonFiles, 1, `R97 A3-M1 expected 1 canonical token file: ${JSON.stringify(r97Res)}`);
        assert.equal(r97Res.recommendedMode, "S", `R97 A3-M1 expected Mode S: ${JSON.stringify(r97Res)}`);
        assert.ok(r97Res.samples.tokenFiles.includes("packages/ds/tokens.json"), `R97 A3-M1 expected canonical token path: ${JSON.stringify(r97Res.samples.tokenFiles)}`);
        assert.ok(!r97Res.samples.tokenFiles.some((f) => f.startsWith("a-")), `R97 A3-M1 alias path leaked: ${JSON.stringify(r97Res.samples.tokenFiles)}`);
      }
    }

    // R100 A3-M1: malformed URLs with userinfo, ?query, or #hash must be sanitized in error messages
    {
      const reconSelfPath = fileURLToPath(RECON_MODULE_URL);
      for (const badUrl of [
        "https://user:s3cr3t@bad host/app?token=abc#frag",
        "https://user:s3cr3t@[::1/app?token=abc#frag",
        "https://user:s3cr3t@127.0.0.1:99999/app?token=abc#frag",
        "https://user:p@ss@bad host/app?token=abc#frag",
      ]) {
        assert.throws(
          () => analyzeUrlTarget(badUrl),
          (err) => {
            const msg = String(err?.message || "");
            return msg.includes("Invalid URL:") && !msg.includes("s3cr3t") && !msg.includes("p@ss") && !msg.includes("token=abc") && !msg.includes("#frag");
          },
          `R100 A3-M1 analyzeUrlTarget must redact credentials/query/hash for ${badUrl}`
        );
        const cliRes = spawnSync(process.execPath, [reconSelfPath, badUrl], { encoding: "utf8" });
        assert.equal(cliRes.status, 2, `R100 A3-M1 CLI malformed URL must exit 2: ${cliRes.stderr}`);
        assert.ok(
          !cliRes.stderr.includes("s3cr3t") && !cliRes.stderr.includes("p@ss") && !cliRes.stderr.includes("token=abc") && !cliRes.stderr.includes("#frag"),
          `R100 A3-M1 CLI stderr leaked secret for ${badUrl}: ${cliRes.stderr}`
        );
      }

      // R102 A3-M4: leading/trailing whitespace before valid or malformed URLs must still sanitize credentials
      assert.throws(
        () => analyzeUrlTarget(" https://user:secret@bad host"),
        (err) => {
          const msg = String(err?.message || "");
          return msg === "Invalid URL: https://bad host" && !msg.includes("secret") && !msg.includes("user:");
        },
        "R102 A3-M4 analyzeUrlTarget must redact credentials when URL has leading whitespace"
      );
      const r102WsCli = spawnSync(process.execPath, [reconSelfPath, " https://user:secret@bad host"], { encoding: "utf8" });
      assert.equal(r102WsCli.status, 2, `R102 A3-M4 CLI leading-whitespace malformed URL must exit 2: ${r102WsCli.stderr}`);
      assert.ok(
        !r102WsCli.stderr.includes("secret") && !r102WsCli.stderr.includes("user:") && r102WsCli.stderr.includes("Invalid URL target: https://bad host"),
        `R102 A3-M4 CLI stderr must redact leading-whitespace URL credentials: ${r102WsCli.stderr}`
      );
      const r102WsValid = analyzeUrlTarget(" https://user:secret@example.com/app?tok=1#h");
      assert.equal(r102WsValid.target, "https://example.com/app", "R102 A3-M4 analyzeUrlTarget must accept leading-whitespace valid URL and strip creds/query/hash");

      // R104 A3-L1: workspace glob prefix* must match zero-length suffix as well as longer suffixes
      const wsDir = join(scratch, "r104-ws-glob");
      mkdirSync(join(wsDir, "packages/ui"), { recursive: true });
      mkdirSync(join(wsDir, "packages/ui-icons"), { recursive: true });
      mkdirSync(join(wsDir, "packages/other"), { recursive: true });
      writeFileSync(join(wsDir, "package.json"), JSON.stringify({ name: "ws-root", private: true, workspaces: ["packages/ui*"] }));
      writeFileSync(join(wsDir, "packages/ui/package.json"), JSON.stringify({ name: "@acme/ui", exports: { ".": "./index.js" } }));
      writeFileSync(join(wsDir, "packages/ui-icons/package.json"), JSON.stringify({ name: "@acme/ui-icons", dependencies: { vite: "^6.0.0" } }));
      writeFileSync(join(wsDir, "packages/other/package.json"), JSON.stringify({ name: "@acme/other", dependencies: { tailwindcss: "^4.0.0" } }));
      const wsRes = analyzeDirectory(wsDir);
      assert.equal(wsRes.counts.packages, 3, "R104 A3-L1: packages/ui* must match both packages/ui and packages/ui-icons (plus root)");
      assert.equal(wsRes.stack.frameworks.includes("vite"), true, "R104 A3-L1: deps from packages/ui-icons must be collected");
      assert.equal(wsRes.stack.frameworks.includes("tailwindcss"), false, "R104 A3-L1: packages/other must not match packages/ui*");

      // R106 A3-7: pnpm-workspace.yaml parsing (block, !negations, **, sibling keys, and flow sequences)
      const pnpmDir = join(scratch, "r106-pnpm-ws");
      mkdirSync(join(pnpmDir, "apps/web"), { recursive: true });
      mkdirSync(join(pnpmDir, "apps/legacy"), { recursive: true });
      mkdirSync(join(pnpmDir, "services/billing/ui"), { recursive: true });
      writeFileSync(join(pnpmDir, "package.json"), JSON.stringify({ name: "mono", private: true }));
      writeFileSync(
        join(pnpmDir, "pnpm-workspace.yaml"),
        [
          "catalog:",
          "  packages: ^1.0.0",
          "packages:",
          "  - 'apps/*'",
          "  - '!apps/legacy'",
          "  - 'services/**' # nested services",
          "onlyBuiltDependencies:",
          "  - esbuild",
        ].join("\n") + "\n"
      );
      writeFileSync(join(pnpmDir, "apps/web/package.json"), JSON.stringify({ dependencies: { react: "19.0.0" } }));
      writeFileSync(join(pnpmDir, "apps/legacy/package.json"), JSON.stringify({ dependencies: { vue: "3.0.0", "@mui/material": "6.0.0" } }));
      writeFileSync(join(pnpmDir, "services/billing/ui/package.json"), JSON.stringify({ dependencies: { svelte: "5.0.0" } }));
      const pnpmRes = analyzeDirectory(pnpmDir);
      assert.equal(pnpmRes.recommendedMode, "P", "R106 A3-7: excluded !apps/legacy DS dep must not flip mode to C");
      assert.deepEqual(pnpmRes.stack.designSystemPackages, [], "R106 A3-7: @mui/material in !apps/legacy must be excluded");
      assert.equal(pnpmRes.stack.frameworks.includes("react"), true, "R106 A3-7: apps/web framework must be included");
      assert.equal(pnpmRes.stack.frameworks.includes("svelte"), true, "R106 A3-7: services/** nested package must be included");
      assert.equal(pnpmRes.stack.frameworks.includes("vue"), false, "R106 A3-7: !apps/legacy vue must be excluded");

      assert.deepEqual(
        parsePnpmWorkspaceGlobs("packages:\n- 'apps/*'\n- \"!apps/legacy\"\n"),
        ["apps/*", "!apps/legacy"],
        "R106 A3-7: zero-indent block sequence must parse"
      );
      assert.deepEqual(
        parsePnpmWorkspaceGlobs("packages: ['apps/*', \"!apps/legacy\"] # inline\n"),
        ["apps/*", "!apps/legacy"],
        "R106 A3-7: inline flow sequence must parse"
      );

      // R107 A3-5: indented flow sequences, quotes on key, and YAML markers in parsePnpmWorkspaceGlobs
      assert.deepEqual(
        parsePnpmWorkspaceGlobs('packages:\n  ["apps/*", "packages/*"]\n'),
        ["apps/*", "packages/*"],
        "R107 A3-5: indented flow sequence under packages: must parse"
      );
      assert.deepEqual(
        parsePnpmWorkspaceGlobs('---\n"packages":\n  [\n    "apps/*",\n    "!apps/legacy"\n  ]\ncatalog:\n  react: 19\n'),
        ["apps/*", "!apps/legacy"],
        "R107 A3-5: multiline indented flow sequence with --- and quoted key must parse"
      );

      // R108 A3-4: comment-only YAML list items (- # ...) must not produce globs or suppress fallback workspaces
      assert.deepEqual(
        parsePnpmWorkspaceGlobs("packages:\n  - # comment\n  - apps/*\n"),
        ["apps/*"],
        "R108 A3-4: comment-only YAML list entry must be ignored"
      );
      assert.deepEqual(
        parsePnpmWorkspaceGlobs("packages:\n  - # only comment\n"),
        [],
        "R108 A3-4: comment-only packages list must yield empty globs"
      );
      assert.deepEqual(
        parsePnpmWorkspaceGlobs("packages:\n  - '#quoted-hash'\n"),
        ["#quoted-hash"],
        "R108 A3-4: single-quoted # item must be preserved"
      );
      const r108WsRoot = join(scratch, "r108-pnpm-comment-only");
      mkdirSync(join(r108WsRoot, "packages/ui"), { recursive: true });
      writeFileSync(
        join(r108WsRoot, "package.json"),
        JSON.stringify({ name: "r108-root", private: true, workspaces: ["packages/*"] })
      );
      writeFileSync(join(r108WsRoot, "pnpm-workspace.yaml"), "packages:\n  - # todo\n");
      writeFileSync(
        join(r108WsRoot, "packages/ui/package.json"),
        JSON.stringify({ name: "ui", dependencies: { react: "^19.0.0" } })
      );
      const r108Res = analyzeDirectory(r108WsRoot);
      assert.equal(
        r108Res.stack.frameworks.includes("react"),
        true,
        "R108 A3-4: comment-only pnpm-workspace.yaml entry must not override package.json workspaces"
      );
    }

    // Round 146: stories inside fixtures/ and tests/ must be excluded by TEST_OR_AUTH_UI_RE while real stories/.storybook/ remain counted
    {
      const r146Dir = join(scratch, "r146-stories");
      mkdirSync(join(r146Dir, "fixtures/synthetic"), { recursive: true });
      mkdirSync(join(r146Dir, "tests"), { recursive: true });
      mkdirSync(join(r146Dir, "src/components"), { recursive: true });
      mkdirSync(join(r146Dir, ".storybook"), { recursive: true });
      writeFileSync(join(r146Dir, "package.json"), JSON.stringify({ name: "r146-app", dependencies: { react: "^19.0.0" } }));
      writeFileSync(join(r146Dir, "fixtures/synthetic/Button.stories.tsx"), "export default {};\n");
      writeFileSync(join(r146Dir, "tests/Card.stories.tsx"), "export default {};\n");
      const fixOnly = analyzeDirectory(r146Dir);
      assert.equal(fixOnly.counts.stories, 0, `R146 fixture/test stories must not be counted: ${JSON.stringify(fixOnly.samples)}`);

      writeFileSync(join(r146Dir, "src/components/Real.stories.tsx"), "export default {};\n");
      writeFileSync(join(r146Dir, ".storybook/main.ts"), "export default {};\n");
      const withReal = analyzeDirectory(r146Dir);
      assert.equal(withReal.counts.stories, 2, `R146 real story + .storybook must be counted: ${JSON.stringify(withReal.samples)}`);
    }

    // Round 155: prioritize *.tokens.json & tokens/** ahead of generic *token*.json and expand candidate budget beyond 30
    {
      const caseA = join(scratch, "r155-case-a");
      mkdirSync(join(caseA, "a"), { recursive: true });
      mkdirSync(join(caseA, "tokens"), { recursive: true });
      mkdirSync(join(caseA, "src"), { recursive: true });
      writeFileSync(
        join(caseA, "package.json"),
        JSON.stringify({ name: "app", scripts: { dev: "vite" }, dependencies: { react: "19.0.0" }, devDependencies: { vite: "6.0.0" } })
      );
      writeFileSync(join(caseA, "src/App.tsx"), "export const App = () => null;\n");
      for (let i = 0; i < 35; i++) {
        writeFileSync(join(caseA, `a/token-${String(i).padStart(2, "0")}.json`), JSON.stringify({ locale: "en" }));
      }
      writeFileSync(
        join(caseA, "tokens/design.tokens.json"),
        JSON.stringify({ color: { brand: { $type: "color", $value: "#0055ff" } } })
      );
      const resA = analyzeDirectory(caseA);
      assert.equal(resA.stack.hasDtcgTokens, true, `R155 Case A must detect DTCG tokens: ${JSON.stringify(resA)}`);
      assert.equal(resA.counts.tokenJsonFiles, 1);
      assert.deepEqual(resA.samples.tokenFiles, ["tokens/design.tokens.json"]);
      assert.equal(resA.recommendedMode, "C");

      const caseB = join(scratch, "r155-case-b");
      mkdirSync(join(caseB, "tokens"), { recursive: true });
      writeFileSync(join(caseB, "package.json"), JSON.stringify({ name: "app", dependencies: { react: "19.0.0" } }));
      for (let i = 0; i < 35; i++) {
        writeFileSync(
          join(caseB, `tokens/${String(i).padStart(2, "0")}-comp.json`),
          JSON.stringify({ btn: { bg: { value: "#ffffff", type: "color" } } })
        );
      }
      writeFileSync(
        join(caseB, "tokens/z-semantic.tokens.json"),
        JSON.stringify({ color: { primary: { $type: "color", $value: "#0055ff" } } })
      );
      const resB = analyzeDirectory(caseB);
      assert.equal(resB.stack.hasDtcgTokens, true, `R155 Case B must detect z-semantic.tokens.json ahead of 35 Style Dictionary JSONs: ${JSON.stringify(resB)}`);
      assert.equal(resB.counts.tokenJsonFiles, 36);
      assert.equal(resB.samples.tokenFiles[0], "tokens/z-semantic.tokens.json");
    }

    // Round 159: internal workspace DS package consumed by monorepo app must resolve Mode C (while full Mode S core stays Mode S and utils stays Mode P)
    {
      const monoProdDs = join(scratch, "r159-mono-prod-ds");
      mkdirSync(join(monoProdDs, "packages/design-system/src"), { recursive: true });
      mkdirSync(join(monoProdDs, "apps/web/src/pages"), { recursive: true });
      writeFileSync(join(monoProdDs, "package.json"), JSON.stringify({ name: "mono-prod", private: true, workspaces: ["packages/*", "apps/*"] }));
      writeFileSync(
        join(monoProdDs, "packages/design-system/package.json"),
        JSON.stringify({ name: "@acme/design-system", exports: { ".": "./dist/index.js" } })
      );
      writeFileSync(
        join(monoProdDs, "apps/web/package.json"),
        JSON.stringify({ name: "@acme/web", dependencies: { "@acme/design-system": "workspace:*", react: "^19.0.0" } })
      );
      writeFileSync(join(monoProdDs, "apps/web/src/pages/Home.tsx"), "export default function Home() { return null; }\n");
      const monoProdRes = analyzeDirectory(monoProdDs);
      assert.equal(monoProdRes.recommendedMode, "C", `R159 monorepo app consuming internal DS must classify Mode C: ${JSON.stringify(monoProdRes)}`);
      assert.equal(monoProdRes.stack.designSystemPackages.includes("@acme/design-system"), true);

      const monoUtils = join(scratch, "r159-mono-utils");
      mkdirSync(join(monoUtils, "packages/utils/src"), { recursive: true });
      mkdirSync(join(monoUtils, "apps/web/src/pages"), { recursive: true });
      writeFileSync(join(monoUtils, "package.json"), JSON.stringify({ name: "mono-utils", private: true, workspaces: ["packages/*", "apps/*"] }));
      writeFileSync(join(monoUtils, "packages/utils/package.json"), JSON.stringify({ name: "@acme/utils", exports: { ".": "./dist/index.js" } }));
      writeFileSync(
        join(monoUtils, "apps/web/package.json"),
        JSON.stringify({ name: "@acme/web", dependencies: { "@acme/utils": "workspace:*", react: "^19.0.0" } })
      );
      writeFileSync(join(monoUtils, "apps/web/src/pages/Home.tsx"), "export default function Home() { return null; }\n");
      const monoUtilsRes = analyzeDirectory(monoUtils);
      assert.equal(monoUtilsRes.recommendedMode, "P", `R159 non-DS workspace package must remain Mode P: ${JSON.stringify(monoUtilsRes)}`);
      assert.deepEqual(monoUtilsRes.stack.designSystemPackages, []);
    }

    // R4.1 & R3.2: ds-broken-like Mode S classification (DTCG + DESIGN.md + registry.json + exports + 2 components) + precollectedFiles/readText cache hook
    {
      const dsBrokenLike = join(scratch, "ds-broken-like");
      mkdirSync(join(dsBrokenLike, "tokens"), { recursive: true });
      mkdirSync(join(dsBrokenLike, "src/components"), { recursive: true });
      mkdirSync(join(dsBrokenLike, "src/styles"), { recursive: true });
      writeFileSync(
        join(dsBrokenLike, "package.json"),
        JSON.stringify({ name: "@acme/broken-ds", exports: { ".": "./src/index.ts" }, dependencies: { "framer-motion": "^11.0.0" } })
      );
      writeFileSync(join(dsBrokenLike, "DESIGN.md"), "# Acme Broken DS\n");
      writeFileSync(join(dsBrokenLike, "registry.json"), JSON.stringify({ name: "acme-registry", items: [] }));
      writeFileSync(
        join(dsBrokenLike, "tokens/tokens.tokens.json"),
        JSON.stringify({ color: { primary: { $type: "color", $value: "#1d4ed8" } } })
      );
      writeFileSync(join(dsBrokenLike, "src/components/Button.tsx"), "export const Button = () => null;\n");
      writeFileSync(join(dsBrokenLike, "src/components/ChartCard.tsx"), "export const ChartCard = () => null;\n");
      writeFileSync(join(dsBrokenLike, "src/styles/system.css"), ".btn { color: #1d4ed8; }\n");

      const dsBrokenRes = analyzeDirectory(dsBrokenLike);
      assert.equal(dsBrokenRes.recommendedMode, "S", `R4.1 ds-broken-like repo must classify as Mode S: ${JSON.stringify(dsBrokenRes)}`);
      assert.equal(dsBrokenRes.surfaceMode, "read");

      // Single-component DS package with exports + DTCG tokens (!isAppLike) must also classify as Mode S
      const dsSingleComp = join(scratch, "ds-single-comp");
      mkdirSync(join(dsSingleComp, "tokens"), { recursive: true });
      mkdirSync(join(dsSingleComp, "src/components"), { recursive: true });
      writeFileSync(join(dsSingleComp, "package.json"), JSON.stringify({ name: "@acme/mini-ds", exports: { ".": "./dist/index.js" } }));
      writeFileSync(join(dsSingleComp, "tokens/tokens.tokens.json"), JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } }));
      writeFileSync(join(dsSingleComp, "src/components/Button.tsx"), "export const Button = () => null;\n");
      assert.equal(analyzeDirectory(dsSingleComp).recommendedMode, "S", "R4.1 single-component DS with exports + DTCG tokens must classify Mode S");

      // Mode P app with DESIGN.md + fixture registry.json without exports or DTCG tokens must remain Mode P
      const appWithDesignMd = join(scratch, "app-with-designmd");
      mkdirSync(join(appWithDesignMd, "src/pages"), { recursive: true });
      mkdirSync(join(appWithDesignMd, "fixtures"), { recursive: true });
      writeFileSync(join(appWithDesignMd, "package.json"), JSON.stringify({ name: "plain-site", dependencies: { react: "^19.0.0" }, devDependencies: { vite: "^6.0.0" }, scripts: { dev: "vite" } }));
      writeFileSync(join(appWithDesignMd, "DESIGN.md"), "# Site\n");
      writeFileSync(join(appWithDesignMd, "fixtures/registry.json"), "{}");
      writeFileSync(join(appWithDesignMd, "src/pages/Home.tsx"), "export default () => null;\n");
      assert.equal(analyzeDirectory(appWithDesignMd).recommendedMode, "P", "Mode P app with DESIGN.md + fixture registry.json must remain Mode P");

      // Gate 2 Challenger boundary regression: Next.js product app with main: "server.js" + DESIGN.md + tests/registry.json + DTCG tokens must NOT be Mode S
      const nextAppWithMainAndTokens = join(scratch, "next-app-main-tokens");
      mkdirSync(join(nextAppWithMainAndTokens, "tests"), { recursive: true });
      mkdirSync(join(nextAppWithMainAndTokens, "tokens"), { recursive: true });
      mkdirSync(join(nextAppWithMainAndTokens, "src/app"), { recursive: true });
      mkdirSync(join(nextAppWithMainAndTokens, "src/components"), { recursive: true });
      writeFileSync(
        join(nextAppWithMainAndTokens, "package.json"),
        JSON.stringify({
          name: "next-product-app",
          main: "server.js",
          dependencies: { next: "15.0.0", react: "19.0.0" },
          scripts: { dev: "next dev" },
        })
      );
      writeFileSync(join(nextAppWithMainAndTokens, "DESIGN.md"), "# Product Design Notes\n");
      writeFileSync(join(nextAppWithMainAndTokens, "tests/registry.json"), JSON.stringify({ fixtures: [] }));
      writeFileSync(
        join(nextAppWithMainAndTokens, "tokens/tokens.tokens.json"),
        JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } })
      );
      writeFileSync(join(nextAppWithMainAndTokens, "src/app/page.tsx"), "export default function Page() { return null; }\n");
      writeFileSync(join(nextAppWithMainAndTokens, "src/components/Nav.tsx"), "export const Nav = () => null;\n");
      const nextMainTokRes = analyzeDirectory(nextAppWithMainAndTokens);
      assert.notEqual(nextMainTokRes.recommendedMode, "S", `Next.js app with main + DESIGN.md + DTCG tokens must not classify as Mode S: ${JSON.stringify(nextMainTokRes)}`);
      assert.equal(nextMainTokRes.recommendedMode, "C", `Next.js app with DTCG tokens must classify as Mode C: ${JSON.stringify(nextMainTokRes)}`);

      // Same Next.js app without DTCG tokens (only main + DESIGN.md + tests/registry.json) must remain Mode P
      const nextAppMainPlain = join(scratch, "next-app-main-plain");
      mkdirSync(join(nextAppMainPlain, "tests"), { recursive: true });
      mkdirSync(join(nextAppMainPlain, "src/app"), { recursive: true });
      mkdirSync(join(nextAppMainPlain, "src/components"), { recursive: true });
      writeFileSync(
        join(nextAppMainPlain, "package.json"),
        JSON.stringify({
          name: "next-plain-app",
          main: "server.js",
          dependencies: { next: "15.0.0", react: "19.0.0" },
          scripts: { dev: "next dev" },
        })
      );
      writeFileSync(join(nextAppMainPlain, "DESIGN.md"), "# Product Design Notes\n");
      writeFileSync(join(nextAppMainPlain, "tests/registry.json"), JSON.stringify({ fixtures: [] }));
      writeFileSync(join(nextAppMainPlain, "src/app/page.tsx"), "export default function Page() { return null; }\n");
      writeFileSync(join(nextAppMainPlain, "src/components/Nav.tsx"), "export const Nav = () => null;\n");
      assert.equal(analyzeDirectory(nextAppMainPlain).recommendedMode, "P", "Next.js app with main + DESIGN.md + tests/registry.json (no tokens) must remain Mode P");

      // Even if an isAppLike Next.js app also defines root exports + DESIGN.md + root registry.json, it must remain Mode C (not Mode S)
      const nextAppExports = join(scratch, "next-app-exports");
      mkdirSync(join(nextAppExports, "tokens"), { recursive: true });
      mkdirSync(join(nextAppExports, "src/app"), { recursive: true });
      mkdirSync(join(nextAppExports, "src/components"), { recursive: true });
      writeFileSync(
        join(nextAppExports, "package.json"),
        JSON.stringify({
          name: "next-exports-app",
          exports: { ".": "./dist/index.js" },
          dependencies: { next: "15.0.0", react: "19.0.0" },
          scripts: { dev: "next dev" },
        })
      );
      writeFileSync(join(nextAppExports, "DESIGN.md"), "# Product App\n");
      writeFileSync(join(nextAppExports, "registry.json"), JSON.stringify({ items: [] }));
      writeFileSync(
        join(nextAppExports, "tokens/tokens.tokens.json"),
        JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } })
      );
      writeFileSync(join(nextAppExports, "src/app/page.tsx"), "export default function Page() { return null; }\n");
      writeFileSync(join(nextAppExports, "src/components/Nav.tsx"), "export const Nav = () => null;\n");
      assert.equal(analyzeDirectory(nextAppExports).recommendedMode, "C", "isAppLike Next.js app with root exports + DESIGN.md + registry.json must classify as Mode C, not Mode S");

      // PrecollectedFiles & readText cache hook parity
      const precollected = [
        "package.json",
        "DESIGN.md",
        "registry.json",
        "tokens/tokens.tokens.json",
        "src/components/Button.tsx",
        "src/components/ChartCard.tsx",
        "src/styles/system.css",
        "node_modules/ignored/tokens.tokens.json",
        "fixtures/registry.json",
      ].map((rel) => ({
        full: join(dsBrokenLike, rel),
        abs: join(dsBrokenLike, rel),
        rel,
        isSym: false,
      }));
      const readCalls = new Map();
      const cachedReadText = (absPath, maxBytes = 250_000) => {
        readCalls.set(absPath, (readCalls.get(absPath) || 0) + 1);
        return safeReadText(absPath, maxBytes);
      };
      const cachedRes = analyzeDirectory(dsBrokenLike, { precollectedFiles: precollected, readText: cachedReadText });
      assert.equal(cachedRes.recommendedMode, dsBrokenRes.recommendedMode);
      assert.deepEqual(cachedRes.counts, dsBrokenRes.counts);
      assert.deepEqual(cachedRes.stack, dsBrokenRes.stack);
      assert.ok(readCalls.size >= 3, "readText cache hook must be invoked for package.json, tokens, and styles");
    }

    // B7(d): one criterion for "is / consumes a design system", shared with audit-adoption.mjs
    {
      const mk = (name, files) => {
        const dir = join(scratch, name);
        for (const [rel, body] of Object.entries(files)) {
          mkdirSync(dirname(join(dir, rel)), { recursive: true });
          writeFileSync(join(dir, rel), body);
        }
        return analyzeDirectory(dir);
      };
      const used = mk("b7-used", {
        "package.json": JSON.stringify({ name: "example-c", dependencies: { "@test/ui": "1.0.0" } }),
        "src/App.tsx": 'import { Button } from "@test/ui";\nexport const App = () => <Button>Save</Button>;\n',
      });
      assert.equal(used.recommendedMode, "C", "B7(d): rendering an import from @scope/ui is Mode C");
      assert.deepEqual(used.stack.designSystemPackages, [], "B7(d): import evidence does not add to the declared-dependency list");
      const unused = mk("b7-unused", {
        "package.json": JSON.stringify({ name: "example-p", dependencies: { "@test/ui": "1.0.0" } }),
        "src/App.tsx": 'import { Button } from "@test/ui";\n// <Button>\nexport const App = () => <button type="button">Save</button>;\n',
      });
      assert.equal(unused.recommendedMode, "P", "B7(d): an import that is never rendered is not consumption");
      const namedLib = mk("b7-lib", {
        "package.json": JSON.stringify({ name: "@acme/ui", exports: "./src/index.ts" }),
        "tokens.tokens.json": JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } }),
      });
      assert.equal(namedLib.recommendedMode, "S", "B7(d): a token-bearing library package named @scope/ui is Mode S");
      assert.equal(classifyDesignSystemMode().mode, "P");
      assert.equal(classifyDesignSystemMode({ dsDepCount: 1 }).mode, "C");
      assert.equal(classifyDesignSystemMode({ dsDepCount: 1, hasLibraryEntry: true, hasTokens: true, componentCount: 1 }).mode, "S");
      assert.equal(isDesignSystemPackageName("@acme/design-system/button"), true);
      assert.equal(isDesignSystemPackageName("react"), false);

      // Round 4 ReDoS regression: pathological workspace globs complete linearly
      const redosWs = join(scratch, "r4-redos-ws");
      mkdirSync(join(redosWs, "a".repeat(30)), { recursive: true });
      writeFileSync(join(redosWs, "package.json"), JSON.stringify({ name: "ws-root", workspaces: [`a${"**".repeat(12)}b`] }));
      writeFileSync(join(redosWs, "a".repeat(30), "index.js"), "export const x = 1;\n");
      const t0 = Date.now();
      analyzeDirectory(redosWs);
      assert.ok(Date.now() - t0 < budgetMs(5000), "recon workspace globs must complete in linear time without ReDoS");
      const unbWs = join(scratch, "r10-unb-braces");
      mkdirSync(unbWs, { recursive: true });
      writeFileSync(join(unbWs, "package.json"), JSON.stringify({ name: "ws-unb", workspaces: ["{".repeat(40_000)] }));
      const tBr0 = performance.now();
      analyzeDirectory(unbWs);
      assert.ok(performance.now() - tBr0 < budgetMs(2500), "R10-SEC-M8: 40k unclosed workspace braces must expand in <2500ms");

      // R12-SEC-M8: pathological repeated `import` without ReDoS completes linearly (<250ms)
      const redosImp = join(scratch, "r12-redos-imp");
      mkdirSync(join(redosImp, "src"), { recursive: true });
      writeFileSync(join(redosImp, "package.json"), JSON.stringify({ name: "imp-redos", dependencies: { react: "^19.0.0" } }));
      writeFileSync(join(redosImp, "src/App.tsx"), `${"import a b ".repeat(8000)}from "x"\nexport const App = () => null;\n`);
      const tImp0 = performance.now();
      analyzeDirectory(redosImp);
      assert.ok(performance.now() - tImp0 < budgetMs(2500), "R12-SEC-M8: adversarial import clause must finish in <2500ms");

      // Round 1 regressions (C-22, C-34, C-35)
      // C-22 / #23-7: type-only specifiers and TS generic type-arg syntax must not trigger Mode C
      const typeOnlyGeneric = mk("r1-type-generic", {
        "package.json": JSON.stringify({ name: "type-gen", dependencies: { "@test/ui": "1.0.0", react: "^19.0.0" } }),
        "src/App.tsx": 'import { type ButtonProps } from "@test/ui";\nexport const App = () => { const [x] = useState<ButtonProps | null>(null); return <div>{String(x)}</div>; };\n',
      });
      assert.equal(typeOnlyGeneric.recommendedMode, "P", "C-22: import { type ButtonProps } + useState<ButtonProps> must stay Mode P");
      const valGeneric = mk("r1-val-generic", {
        "package.json": JSON.stringify({ name: "val-gen", dependencies: { "@test/ui": "1.0.0", react: "^19.0.0" } }),
        "src/App.tsx": 'import { Button } from "@test/ui";\nexport const App = () => { const [x] = useState<Button | null>(null); return <div>{String(x)}</div>; };\n',
      });
      assert.equal(valGeneric.recommendedMode, "P", "C-22: generic type-arg syntax useState<Button> must not trigger Mode C");

      // C-34 / #23-11: WELL_KNOWN_DS_PACKAGE_RE in externalDsDeps while SCOPED_DS_PACKAGE_RE stays excluded
      const herouiRes = mk("r1-heroui", {
        "package.json": JSON.stringify({ name: "heroui-app", dependencies: { react: "^19.0.0", "@heroui/react": "^2.7.0" } }),
      });
      assert.equal(herouiRes.recommendedMode, "C", "C-34: @heroui/react dependency must trigger Mode C");
      assert.ok(herouiRes.stack.designSystemPackages.includes("@heroui/react"), "C-34: @heroui/react must appear in designSystemPackages");
      const vitestUiRes = mk("r1-vitest-ui", {
        "package.json": JSON.stringify({ name: "vitest-app", devDependencies: { "@vitest/ui": "^1.0.0" } }),
      });
      assert.equal(vitestUiRes.recommendedMode, "P", "C-34: @vitest/ui must remain excluded from externalDsDeps");

      // C-35 / #23-12: recon CLI escapes control characters in error output
      const reconCli = fileURLToPath(RECON_MODULE_URL);
      const reconEscRun = spawnSync(process.execPath, [reconCli, join(scratch, `missing\x1b[31mdir`)], { encoding: "utf8" });
      assert.equal(reconEscRun.status, 2);
      assert.equal(reconEscRun.stderr.includes("\x1b"), false, "C-35: recon CLI error must escape control characters");

      // C2-18: @radix-ui/themes product app classifies as Mode C (not Mode S), while @radix-ui/react-dialog stays headless
      const radixThemesApp = mk("r2-radix-themes", {
        "package.json": JSON.stringify({ name: "themes-app", exports: "./src/index.ts", dependencies: { "@radix-ui/themes": "^3.0.0", react: "^19.0.0" } }),
        "tokens/colors.tokens.json": JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" } } }),
        "src/components/Btn.tsx": "export const Btn = () => <button>Ok</button>;\n",
      });
      assert.equal(radixThemesApp.recommendedMode, "C", "C2-18: @radix-ui/themes must classify product app with exports/tokens as Mode C");
      const radixHeadlessLib = mk("r2-radix-headless", {
        "package.json": JSON.stringify({ name: "ds-lib", exports: "./src/index.ts", dependencies: { "@radix-ui/react-dialog": "^1.0.0", react: "^19.0.0" } }),
        "tokens/colors.tokens.json": JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" } } }),
        "src/components/Btn.tsx": "export const Btn = () => <button>Ok</button>;\n",
      });
      assert.equal(radixHeadlessLib.recommendedMode, "S", "C2-18 clean control: @radix-ui/react-dialog remains headless so DS library stays Mode S");

      // C2-26: recon parseArgs catch escapes ANSI/control sequences
      const reconBadFlag = spawnSync(process.execPath, [reconCli, `--bad\x1b[31mflag`], { encoding: "utf8" });
      assert.equal(reconBadFlag.status, 2);
      assert.equal(reconBadFlag.stderr.includes("\x1b"), false, "C2-26: recon parseArgs error must escape ANSI");

      // C4-05: UTF-8 BOM-prefixed JSON files (package.json, workspace package.json, DTCG tokens) parse cleanly
      assert.equal(
        hasDesignTokenEvidence(`\uFEFF${JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } })}`).valid,
        true,
        "C4-05: hasDesignTokenEvidence must accept UTF-8 BOM DTCG JSON"
      );
      assert.equal(
        hasDesignTokenEvidence("\uFEFF{bad").valid,
        false,
        "C4-05 control: malformed BOM JSON must remain invalid"
      );
      const bomReconRes = mk("r4-c405-bom", {
        "package.json": `\uFEFF${JSON.stringify({
          name: "@acme/ui",
          exports: "./index.js",
          workspaces: ["packages/*"],
          dependencies: { "@supabase/supabase-js": "^2.0.0" },
        })}`,
        "packages/btn/package.json": `\uFEFF${JSON.stringify({ name: "@acme/btn", exports: "./index.js" })}`,
        "tokens/c.tokens.json": `\uFEFF${JSON.stringify({ c: { $type: "color", $value: "#1d4ed8" } })}`,
      });
      assert.equal(bomReconRes.recommendedMode, "S", "C4-05: BOM package.json + tokens must classify Mode S");
      assert.equal(bomReconRes.counts.tokenJsonFiles, 1, "C4-05: BOM token JSON must be counted");
      assert.equal(bomReconRes.counts.packages, 2, "C4-05: BOM workspaces package.json must resolve workspace packages");
      assert.equal(bomReconRes.t2MockRequired, true, "C4-05: BOM package.json cloud SDK deps must enable t2MockRequired");
      const bomBadRes = mk("r4-c405-bom-bad", {
        "package.json": "\uFEFF{not-json",
        "tokens/bad.tokens.json": "\uFEFF{not-json",
      });
      assert.equal(bomBadRes.recommendedMode, "P", "C4-05 control: malformed BOM JSON falls back safely to Mode P");
      assert.equal(bomBadRes.counts.tokenJsonFiles, 0, "C4-05 control: malformed BOM token JSON is not counted");

      // C5-06: filterPrecollectedFiles handles canonical paths when rootDir is a symlink
      {
        const c506Real = join(scratch, "c506-real");
        const c506Sym = join(scratch, "c506-sym");
        const c506Out = join(scratch, "c506-outside");
        mkdirSync(join(c506Real, "tokens"), { recursive: true });
        mkdirSync(join(c506Real, "src"), { recursive: true });
        mkdirSync(join(c506Real, "node_modules/pkg"), { recursive: true });
        mkdirSync(join(c506Real, ".hidden"), { recursive: true });
        mkdirSync(c506Out, { recursive: true });
        writeFileSync(join(c506Real, "package.json"), JSON.stringify({ name: "@acme/ui", exports: "./src/index.ts" }));
        writeFileSync(join(c506Real, "tokens/c.tokens.json"), JSON.stringify({ c: { $type: "color", $value: "#1d4ed8" } }));
        writeFileSync(join(c506Real, "src/Btn.tsx"), "export const Btn = () => <button />;\n");
        writeFileSync(join(c506Real, "node_modules/pkg/package.json"), JSON.stringify({ name: "dep" }));
        writeFileSync(join(c506Real, ".hidden/package.json"), JSON.stringify({ name: "hidden" }));
        writeFileSync(join(c506Out, "package.json"), JSON.stringify({ name: "outside" }));

        const c506SymOk = trySym(c506Real, c506Sym, dirSymType);
        if (c506SymOk) {
          const c506RealCanon = (realpathSync.native || realpathSync)(c506Real);
          const pre = [
            join(c506RealCanon, "package.json"),
            join(c506RealCanon, "tokens/c.tokens.json"),
            join(c506RealCanon, "src/Btn.tsx"),
            join(c506RealCanon, "node_modules/pkg/package.json"),
            join(c506RealCanon, ".hidden/package.json"),
            join(c506Out, "package.json"),
          ];
          const symRecon = analyzeDirectory(c506Sym, { precollectedFiles: pre });
          assert.equal(symRecon.filesScanned, 3, "C5-06: canonical precollectedFiles under symlinked rootDir must keep in-root files and drop excluded/outside files");
          assert.equal(symRecon.counts.packages, 1, "C5-06: canonical package.json must be detected under symlinked rootDir");
          assert.equal(symRecon.counts.tokenJsonFiles, 1, "C5-06: canonical token JSON must be counted under symlinked rootDir");
          assert.equal(symRecon.recommendedMode, "S");

          const outOnly = analyzeDirectory(c506Sym, { precollectedFiles: [join(c506Out, "package.json")] });
          assert.equal(outOnly.filesScanned, 0, "C5-06 control: escaping precollectedFiles path remains rejected");
          assert.equal(outOnly.counts.packages, 0);
        }
      }

      // C6-16: filterPrecollectedFiles skips DSAF-generated files and non-regular files (directories) matching collectFiles
      {
        const c616Dir = join(scratch, "c616-precollect-gen");
        mkdirSync(join(c616Dir, "src"), { recursive: true });
        mkdirSync(join(c616Dir, "reports"), { recursive: true });
        mkdirSync(join(c616Dir, "tokens"), { recursive: true });
        writeFileSync(join(c616Dir, "src/App.tsx"), "export const App = () => <main />;\n");
        writeFileSync(join(c616Dir, "tokens/design.tokens.json"), JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } }));
        const baseRecon = analyzeDirectory(c616Dir);
        writeFileSync(join(c616Dir, "reports/recon.json"), JSON.stringify(baseRecon));
        writeFileSync(
          join(c616Dir, "reports/tokens.json"),
          JSON.stringify({
            schema: "dsaf-tokens/2",
            generated: "2026-01-01T00:00:00.000Z",
            target: ".",
            filesScanned: 1,
            invalidTokenFiles: 0,
            coverageStatus: "full",
            dtcg: { value: { color: { brand: { $value: "#1d4ed8" } } } },
            dtcgModes: [],
            dtcgFiles: 1,
            drift: {},
            ciFindings: [],
          })
        );
        const collectedRes = analyzeDirectory(c616Dir);
        const preRes = analyzeDirectory(c616Dir, {
          precollectedFiles: [
            join(c616Dir, "src"),
            join(c616Dir, "src/App.tsx"),
            join(c616Dir, "tokens/design.tokens.json"),
            join(c616Dir, "reports/recon.json"),
            join(c616Dir, "reports/tokens.json"),
          ],
        });
        assert.equal(collectedRes.filesScanned, 2, "C6-16: collectFiles skips DSAF artifacts and counts only src/App.tsx + tokens/design.tokens.json");
        assert.equal(preRes.filesScanned, collectedRes.filesScanned, "C6-16: filterPrecollectedFiles must skip DSAF artifacts and directory entries like collectFiles");
        assert.equal(preRes.counts.tokenJsonFiles, 1, "C6-16 clean control: project tokens/design.tokens.json remains scanned");

        // C7-14: collectFiles must skip symlinks whose realpath target is a DSAF-generated artifact (matching filterPrecollectedFiles)
        const symGenAlias = join(c616Dir, "src/design-tokens.json");
        if (trySym(join(c616Dir, "reports/tokens.json"), symGenAlias, "file")) {
          const symColRes = analyzeDirectory(c616Dir);
          const symPreRes = analyzeDirectory(c616Dir, {
            precollectedFiles: [
              join(c616Dir, "src/App.tsx"),
              join(c616Dir, "tokens/design.tokens.json"),
              symGenAlias,
            ],
          });
          assert.equal(symColRes.filesScanned, 2, "C7-14: collectFiles must skip symlink to reports/tokens.json even via non-generated symlink name");
          assert.equal(symColRes.counts.tokenJsonFiles, 1, "C7-14: symlinked generated tokens.json must not inflate tokenJsonFiles");
          assert.equal(symPreRes.filesScanned, symColRes.filesScanned, "C7-14: collectFiles and filterPrecollectedFiles must agree on symlinked DSAF artifact");
        }
      }

      // C8-07: UTF-16LE/BE BOM package.json, tokens/*.json, @theme CSS, and .env decode cleanly; binary returns null
      {
        const toLe = (s) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);
        const toBe = (s) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(s, "utf16le").swap16()]);
        const c807Dir = join(scratch, "c807-utf16-recon");
        mkdirSync(join(c807Dir, "tokens"), { recursive: true });
        mkdirSync(join(c807Dir, "src"), { recursive: true });
        writeFileSync(
          join(c807Dir, "package.json"),
          toLe(JSON.stringify({ name: "@acme/ui", exports: "./index.js", dependencies: { "@supabase/supabase-js": "^2.0.0" } }))
        );
        writeFileSync(
          join(c807Dir, "tokens/colors.tokens.json"),
          toBe(JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } }))
        );
        writeFileSync(join(c807Dir, "src/theme.css"), toLe("@theme {\n  --color-brand: #1d4ed8;\n}\n"));
        writeFileSync(join(c807Dir, ".env"), toBe("SUPABASE_URL=https://example.supabase.co\n"));
        const binTok = join(c807Dir, "tokens/bin.tokens.json");
        writeFileSync(binTok, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
        assert.equal(safeReadText(binTok), null, "C8-07 control: binary file must return null from safeReadText");
        const c807Res = analyzeDirectory(c807Dir);
        assert.equal(c807Res.recommendedMode, "S", "C8-07: UTF-16LE package.json + UTF-16BE tokens must classify Mode S");
        assert.equal(c807Res.counts.tokenJsonFiles, 1, "C8-07: UTF-16BE token file counted while binary token file is ignored");
        assert.equal(c807Res.stack.hasDtcgTokens, true);
        assert.equal(c807Res.stack.hasTailwindTheme, true, "C8-07: UTF-16LE @theme CSS must set hasTailwindTheme");
        assert.equal(c807Res.t2MockRequired, true, "C8-07: UTF-16LE package.json & UTF-16BE .env must trigger t2MockRequired");
        assert.ok(c807Res.cloudEnvKeysDetected.includes("SUPABASE_URL"), "C8-07: UTF-16BE .env key must be detected");
        assert.ok(c807Res.samples.envFiles.includes(".env"));
      }

      // C9-18: filterPrecollectedFiles detects symlinked ancestor dirs (alias-dir -> src/components) with O(1) memoization
      {
        const c918Dir = join(scratch, "c9-18-sym-ancestor");
        mkdirSync(join(c918Dir, "src/components"), { recursive: true });
        mkdirSync(join(c918Dir, ".pnpm-store/shared/components"), { recursive: true });
        mkdirSync(join(c918Dir, "z-store"), { recursive: true });
        writeFileSync(join(c918Dir, "package.json"), JSON.stringify({ name: "@acme/ui", exports: "./src/index.ts" }));
        writeFileSync(join(c918Dir, "src/components/Button.tsx"), "export const Button = () => null;\n");
        writeFileSync(join(c918Dir, "src/components/Input.tsx"), "export const Input = () => null;\n");
        writeFileSync(join(c918Dir, ".pnpm-store/shared/components/Badge.tsx"), "export const Badge = () => null;\n");
        const symAliasOk = trySymlink(join(c918Dir, "src/components"), join(c918Dir, "alias-dir"), "dir");
        const symStoreOk = trySymlink(join(c918Dir, ".pnpm-store/shared/components"), join(c918Dir, "z-store/components"), "dir");
        if (symAliasOk && symStoreOk) {
          const normalRes = analyzeDirectory(c918Dir);
          assert.equal(normalRes.counts.components, 3, "C9-18 baseline: normal traversal counts 2 canonical + 1 store-symlink component");
          const preRaw = [
            join(c918Dir, "package.json"),
            join(c918Dir, "alias-dir/Button.tsx"),
            join(c918Dir, "alias-dir/Input.tsx"),
            join(c918Dir, "src/components/Button.tsx"),
            join(c918Dir, "src/components/Input.tsx"),
            join(c918Dir, "z-store/components/Badge.tsx"),
          ];
          const preObj = preRaw.map((p) => ({ full: p, isSym: false }));
          for (const [label, preList] of [["strings", preRaw], ["objects-isSym-false", preObj]]) {
            const preRes = analyzeDirectory(c918Dir, { precollectedFiles: preList });
            assert.equal(
              preRes.counts.components,
              normalRes.counts.components,
              `C9-18 (${label}): precollectedFiles must match collectFiles counts.components (got ${preRes.counts.components} vs ${normalRes.counts.components})`
            );
            assert.equal(preRes.filesScanned, normalRes.filesScanned, `C9-18 (${label}): filesScanned parity`);
            assert.equal(preRes.recommendedMode, normalRes.recommendedMode, `C9-18 (${label}): recommendedMode parity`);
          }
          const storeOnlyRes = analyzeDirectory(c918Dir, {
            precollectedFiles: [join(c918Dir, "package.json"), join(c918Dir, "z-store/components/Badge.tsx")],
          });
          assert.equal(storeOnlyRes.counts.components, 1, "C9-18 clean control: symlinked .pnpm-store dir without canonical sibling still counts via symFiles");
        }
      }

      // C10-12: filterPrecollectedFiles resolves case-mismatched / symlinked rootDir prefix BEFORE falling back to rootReal
      {
        const c1012Real = join(scratch, "C10-12-CaseRoot");
        const c1012Sym = join(scratch, "c10-12-sym-root");
        const c1012Outside = join(scratch, "c10-12-outside");
        mkdirSync(join(c1012Real, ".pnpm-store/shared/components"), { recursive: true });
        mkdirSync(join(c1012Real, "z-store"), { recursive: true });
        mkdirSync(join(c1012Real, "node_modules/pkg"), { recursive: true });
        mkdirSync(join(c1012Outside, "components"), { recursive: true });
        writeFileSync(join(c1012Real, "package.json"), JSON.stringify({ name: "@acme/ui", exports: "./src/index.ts" }));
        writeFileSync(join(c1012Real, ".pnpm-store/shared/components/Badge.tsx"), "export const Badge = () => null;\n");
        writeFileSync(join(c1012Outside, "components/Evil.tsx"), "export const Evil = () => null;\n");
        const storeSymOk = trySymlink("../.pnpm-store/shared/components", join(c1012Real, "z-store/components"), "dir");
        const nmSymOk = trySymlink("../../.pnpm-store/shared/components", join(c1012Real, "node_modules/pkg/components"), "dir");
        const rootSymOk = trySymlink(c1012Real, c1012Sym, "dir");
        if (storeSymOk) {
          const baseRes = analyzeDirectory(c1012Real);
          assert.equal(baseRes.counts.components, 1, "C10-12 baseline: analyzeDirectory counts z-store/components/Badge.tsx");
          if (rootSymOk) {
            const preRealOnSym = analyzeDirectory(c1012Sym, {
              precollectedFiles: [join(c1012Real, "package.json"), join(c1012Real, "z-store/components/Badge.tsx")],
            });
            assert.equal(preRealOnSym.counts.components, 1, "C10-12: symlinked rootDir with canonical prefix must keep z-store/components");
            assert.equal(preRealOnSym.filesScanned, baseRes.filesScanned);
            const preSymOnReal = analyzeDirectory(c1012Real, {
              precollectedFiles: [join(c1012Sym, "package.json"), join(c1012Sym, "z-store/components/Badge.tsx")],
            });
            assert.equal(preSymOnReal.counts.components, 1, "C10-12: canonical rootDir with symlinked prefix must keep z-store/components");
            assert.equal(preSymOnReal.filesScanned, baseRes.filesScanned);
            if (nmSymOk) {
              const excludedRes = analyzeDirectory(c1012Real, {
                precollectedFiles: [join(c1012Sym, "node_modules/pkg/components/Badge.tsx"), join(c1012Outside, "components/Evil.tsx")],
              });
              assert.equal(excludedRes.counts.components, 0, "C10-12 clean control: excluded node_modules symlink and outside path remain rejected");
              assert.equal(excludedRes.filesScanned, 0);
            }
          }
          if (process.platform === "darwin" || process.platform === "win32") {
            const caseLowerDir = c1012Real.toLowerCase();
            const preCaseFiles = [join(caseLowerDir, "package.json"), join(caseLowerDir, "z-store/components/Badge.tsx")];
            const caseRes = analyzeDirectory(c1012Real, { precollectedFiles: preCaseFiles });
            assert.equal(caseRes.counts.components, 1, "C10-12: case-mismatched rootDir prefix must keep z-store/components");
            assert.equal(caseRes.filesScanned, baseRes.filesScanned);
            const canonRealRoot = (realpathSync.native || realpathSync)(c1012Real);
            const canonCaseRes = analyzeDirectory(canonRealRoot, { precollectedFiles: preCaseFiles });
            assert.equal(canonCaseRes.counts.components, 1, "C10-12: case-mismatched + symlinked ancestor prefix against realpath rootDir must keep z-store/components");
            assert.equal(canonCaseRes.filesScanned, baseRes.filesScanned);
          }
        }
      }

      // C10-13: collectFiles has no dead dirSymCache / isDirSym / hasSymAncestor declarations
      {
        const reconSrc = readFileSync(fileURLToPath(RECON_MODULE_URL), "utf8");
        const filterStart = reconSrc.indexOf("function filterPrecollectedFiles(");
        const collectStart = reconSrc.indexOf("function collectFiles(");
        const collectEnd = reconSrc.indexOf("function inspectEnvKeysOnly(");
        assert.ok(filterStart > 0 && collectStart > filterStart && collectEnd > collectStart);
        const collectSrc = reconSrc.slice(collectStart, collectEnd);
        const filterSrc = reconSrc.slice(filterStart, collectStart);
        assert.equal(
          /\b(?:dirSymCache|isDirSym|hasSymAncestor)\b/.test(collectSrc),
          false,
          "C10-13: collectFiles must not contain dead dirSymCache/isDirSym/hasSymAncestor declarations"
        );
        assert.equal(
          /\bhasSymAncestor\b/.test(filterSrc),
          true,
          "C10-13 clean control: filterPrecollectedFiles retains active hasSymAncestor helper"
        );
      }

      // C11-06: filterPrecollectedFiles must NOT lowercase non-symlink realRel into SKIP_DIRS on darwin/win32
      {
        const c1106Dir = join(scratch, "c11-06-build-case");
        mkdirSync(join(c1106Dir, "Build/components"), { recursive: true });
        mkdirSync(join(c1106Dir, "node_modules/pkg"), { recursive: true });
        mkdirSync(join(c1106Dir, "src"), { recursive: true });
        writeFileSync(join(c1106Dir, "Build/components/Btn.tsx"), "export const Btn = () => null;\n");
        writeFileSync(join(c1106Dir, "node_modules/pkg/Hidden.tsx"), "export const Hidden = () => null;\n");
        const symLeakFile = join(c1106Dir, "src/leak-link.tsx");
        const symLeakDir = join(c1106Dir, "sym-nm");
        const symFileOk = trySymlink(join(c1106Dir, "node_modules/pkg/Hidden.tsx"), symLeakFile, "file");
        const symDirOk = trySymlink(join(c1106Dir, "node_modules/pkg"), symLeakDir, dirSymType);

        const walkRes = analyzeDirectory(c1106Dir);
        assert.equal(walkRes.counts.components, 1, "C11-06 baseline: collectFiles must include Build/components/Btn.tsx");
        assert.equal(walkRes.filesScanned, 1);

        const preList = [
          join(c1106Dir, "Build/components/Btn.tsx"),
          ...(symFileOk ? [symLeakFile] : []),
          ...(symDirOk ? [join(symLeakDir, "Hidden.tsx")] : []),
        ];
        const preRes = analyzeDirectory(c1106Dir, { precollectedFiles: preList });
        assert.equal(
          preRes.counts.components,
          walkRes.counts.components,
          `C11-06: non-symlink Build/components/Btn.tsx must stay included in precollectedFiles (walk=${walkRes.counts.components}, pre=${preRes.counts.components})`
        );
        assert.equal(preRes.filesScanned, 1, "C11-06 control: symlinks into node_modules must remain excluded");

        const preObjRes = analyzeDirectory(c1106Dir, {
          precollectedFiles: preList.map((p) => ({ full: p, isSym: false })),
        });
        assert.equal(preObjRes.counts.components, 1, "C11-06: explicit isSym:false Build/components/Btn.tsx must stay included");
        assert.equal(preObjRes.filesScanned, 1, "C11-06 control: symlink target into node_modules remains excluded even with isSym:false");
      }

      // C12-13: collectFiles & filterPrecollectedFiles preserve realRel casing (Build/ vs build/) and always check realRel
      {
        const c1213Dir = join(scratch, "C12-13-CaseRoot");
        mkdirSync(join(c1213Dir, "Build/components"), { recursive: true });
        mkdirSync(join(c1213Dir, "sub/build/components"), { recursive: true });
        mkdirSync(join(c1213Dir, ".pnpm-store/Build/components"), { recursive: true });
        mkdirSync(join(c1213Dir, ".pnpm-store/sub/build/components"), { recursive: true });
        mkdirSync(join(c1213Dir, "src/components"), { recursive: true });
        writeFileSync(join(c1213Dir, "sub/package.json"), "{}"); // build/ is output at the top of a package only (default-exclusions.mjs)
        writeFileSync(join(c1213Dir, ".pnpm-store/sub/package.json"), "{}");
        writeFileSync(join(c1213Dir, "Build/components/Btn.tsx"), "export const Btn = () => null;\n");
        writeFileSync(join(c1213Dir, "sub/build/components/LowerSkip.tsx"), "export const LowerSkip = () => null;\n");
        writeFileSync(join(c1213Dir, ".pnpm-store/Build/components/SymBtn.tsx"), "export const SymBtn = () => null;\n");
        writeFileSync(join(c1213Dir, ".pnpm-store/sub/build/components/SymSkip.tsx"), "export const SymSkip = () => null;\n");

        const symPnpmBuildFile = join(c1213Dir, "src/components/sym-build.tsx");
        const symPnpmLowerFile = join(c1213Dir, "src/components/sym-lower-build.tsx");
        const symDirectBuildFile = join(c1213Dir, "src/components/sym-direct-build.tsx");
        const okPnpmBuild = trySymlink(join(c1213Dir, ".pnpm-store/Build/components/SymBtn.tsx"), symPnpmBuildFile, "file");
        const okPnpmLower = trySymlink(join(c1213Dir, ".pnpm-store/sub/build/components/SymSkip.tsx"), symPnpmLowerFile, "file");
        const okDirectBuild = trySymlink(join(c1213Dir, "Build/components/Btn.tsx"), symDirectBuildFile, "file");

        const walkRes = analyzeDirectory(c1213Dir);
        const expectedWalkComponents = okPnpmBuild ? 2 : 1;
        assert.equal(
          walkRes.counts.components,
          expectedWalkComponents,
          `C12-13: collectFiles must keep Build/ and symlink to .pnpm-store/Build/ while excluding build/ (got ${walkRes.counts.components})`
        );
        assert.equal(walkRes.filesScanned, expectedWalkComponents + 1, "the components and sub/package.json");

        const preAll = [
          join(c1213Dir, "Build/components/Btn.tsx"),
          join(c1213Dir, "sub/build/components/LowerSkip.tsx"),
          ...(okPnpmBuild ? [symPnpmBuildFile] : []),
          ...(okPnpmLower ? [symPnpmLowerFile] : []),
        ];
        const preAllRes = analyzeDirectory(c1213Dir, { precollectedFiles: preAll });
        assert.equal(
          preAllRes.counts.components,
          expectedWalkComponents,
          "C12-13: filterPrecollectedFiles must match collectFiles on Build/ and symlinked .pnpm-store/Build/"
        );
        assert.equal(preAllRes.filesScanned, expectedWalkComponents);

        if (okDirectBuild) {
          const preSymOnly = analyzeDirectory(c1213Dir, { precollectedFiles: [symDirectBuildFile] });
          assert.equal(
            preSymOnly.counts.components,
            1,
            "C12-13: symlink targeting Build/components/Btn.tsx must NOT be lowercased to build/ and excluded"
          );
          assert.equal(preSymOnly.filesScanned, 1);
        }

        if (process.platform === "darwin" || process.platform === "win32") {
          const c1213LowerDisk = join(scratch, "c12-13-lower-disk");
          mkdirSync(join(c1213LowerDisk, "sub/build/components"), { recursive: true });
          writeFileSync(join(c1213LowerDisk, "sub/build/components/DiskLower.tsx"), "export const DiskLower = () => null;\n");
          writeFileSync(join(c1213LowerDisk, "sub/package.json"), "{}");
          const bypassProbe = analyzeDirectory(c1213LowerDisk, {
            precollectedFiles: [join(c1213LowerDisk, "sub/Build/components/DiskLower.tsx")],
          });
          assert.equal(
            bypassProbe.filesScanned,
            0,
            "C12-13: case-mismatched rel Build/ pointing to lowercase disk build/ must NOT bypass realRel SKIP_DIRS check"
          );
          assert.equal(bypassProbe.counts.components, 0);

          const c1213LowerRoot = c1213Dir.toLowerCase();
          const walkCaseRoot = analyzeDirectory(c1213LowerRoot);
          assert.equal(
            walkCaseRoot.counts.components,
            expectedWalkComponents,
            "C12-13: case-mismatched rootDir in collectFiles must still preserve Build/ realRel casing"
          );
          const preCaseRoot = analyzeDirectory(c1213LowerRoot, { precollectedFiles: preAll });
          assert.equal(
            preCaseRoot.counts.components,
            expectedWalkComponents,
            "C12-13: case-mismatched rootDir in filterPrecollectedFiles must still preserve Build/ realRel casing"
          );
        }
      }
    }

    console.log("RECON_SELF_TEST_PASSED (Mode S/C/P + Surface Modes + @theme + auth/hidden-dir exclusion + URL safety)");
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
