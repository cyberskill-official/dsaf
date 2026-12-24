/**
 * DSAF adoption self-test suite (`dsaf adoption --self-test`, `node audit-adoption.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in audit-adoption.mjs, so normal adoption runs never parse this file.
 * Module internals arrive through one explicit object built in audit-adoption.mjs; `ADOPTION_MODULE_URL` is
 * audit-adoption.mjs's own `import.meta.url`, so every re-spawn below still runs audit-adoption.mjs, not this file.
 * `runWrapperSelfTest()` is called by `runSelfTest()` and gets the two internals it uses passed on.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadWaivers, waiverSnippetHash } from "./ci-report.mjs";
import { trySymlink } from "./lib/fs-safe.mjs";
import { analyzeDirectory } from "./recon.mjs";
import { loadConfig } from "./config.mjs";
import { budgetMs } from "./timing-budget-selftest.mjs";

/** Wrapper-aware (indirect) adoption: detection, use counting, limits, and proof that the direct numbers are unchanged. */
function runWrapperSelfTest(scratch, {
  renderAdoptionMarkdown,
  scanAdoption,
}) {
  const write = (root, rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  const pkg = JSON.stringify({ name: "wrap-app", private: true, dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } });

  // W1. The T5 benchmark project, inline: direct counts stay 9 / 7 / 56.3% and every pre-existing field is still emitted.
  const t5 = join(scratch, "wrap-t5");
  write(t5, "package.json", JSON.stringify({ name: "acme-portal", private: true, dependencies: { react: "^19.0.0", "@acme/ui": "^3.0.0" } }));
  write(t5, "src/components/LegacyTextarea.tsx", `export function LegacyTextarea(props: any) {\n  return <textarea rows={4} {...props} />;\n}\n`);
  write(t5, "src/components/PrimaryButton.tsx", `import { Button } from "@acme/ui";\n\nexport function PrimaryButton(props: any) {\n  return <Button variant="primary" {...props} />;\n}\n`);
  write(
    t5,
    "src/pages/Billing.tsx",
    `import { Button, Input, Modal } from "@acme/ui";\n\nexport function Billing(props: any) {\n  return (\n    <main>\n      <h1>Billing</h1>\n      <Input name="card" label="Card number" />\n      <Input name="cvc" label="CVC" />\n      <Button onClick={props.onPay}>Pay</Button>\n      <button type="button" className="link" onClick={props.onCancel}>Cancel</button>\n      <Modal open={props.open} title="Confirm">\n        <Button variant="danger" onClick={props.onConfirm}>Confirm</Button>\n      </Modal>\n    </main>\n  );\n}\n`
  );
  write(
    t5,
    "src/pages/Profile.tsx",
    `import { Button as Btn } from "@acme/ui";\nimport * as UI from "@acme/ui";\n\nexport function Profile(props: any) {\n  return (\n    <form>\n      <UI.Input name="name" label="Name" />\n      <input type="text" name="nickname" aria-label="Nickname" />\n      <select name="tz" aria-label="Time zone">\n        <option>UTC</option>\n      </select>\n      <Btn type="submit">Save</Btn>\n      <button type="reset">Reset</button>\n    </form>\n  );\n}\n`
  );
  write(
    t5,
    "src/pages/Reports.tsx",
    `import { Table } from "@acme/ui";\nimport { PrimaryButton } from "../components/PrimaryButton";\n\nexport function Reports(props: any) {\n  return (\n    <section>\n      <Table rows={props.rows} />\n      <table>\n        <tbody>\n          <tr><td>Legacy</td></tr>\n        </tbody>\n      </table>\n      <PrimaryButton onClick={props.onExport}>Export</PrimaryButton>\n      <dialog open={props.help}>Help</dialog>\n    </section>\n  );\n}\n`
  );
  const t5r = scanAdoption(t5);
  assert.equal(t5r.dsInstances, 9, "W1: direct design-system instances unchanged (T5 truth 9)");
  assert.equal(t5r.rawHtmlInstances, 7, "W1: raw elements unchanged (T5 truth 7)");
  assert.equal(t5r.componentAdoptionPct, 56.3, "W1: headline adoption unchanged (T5 truth 56.3%)");
  assert.equal(t5r.summary.componentAdoptionPct, 56.3, "W1: summary adoption unchanged");
  const preExistingKeys = [
    "schema", "version", "target", "scope", "mode", "passed", "filesScanned", "componentAdoptionPct", "dsInstances",
    "rawHtmlInstances", "totalOpportunities", "components", "rawHtmlBreakdown", "propCensus", "propsSpreadCount",
    "inlineStyleOverrides", "classNameColorSpacingOverrides", "deprecatedPropHits", "storyCoverage", "storyCoveragePct",
    "exportedComponentsCount", "coveredComponentsCount", "missingStories", "protectedFilesSkipped", "engineeringDiscipline",
    "rulesConfig", "summary", "findings", "waivedFindings",
  ];
  assert.deepEqual(
    Object.keys(t5r).sort(),
    [...preExistingKeys, "adoptionIncludingWrappers", "indirect"].sort(),
    "W1: every pre-existing top-level field is kept; only adoptionIncludingWrappers and indirect are added"
  );
  assert.deepEqual(
    t5r.indirect.wrappers.map((w) => [w.name, w.component, w.instances]),
    [["PrimaryButton", "Button", 1]],
    "W1: T5's PrimaryButton is a Button wrapper used once"
  );
  assert.deepEqual(t5r.indirect.rawWrappers.map((w) => [w.name, w.element, w.instances]), [["LegacyTextarea", "textarea", 0]]);
  assert.equal(t5r.adoptionIncludingWrappers, 58.8, "W1: (9 + 1) / (16 + 1) = 58.8%");

  // W2. Wrapper detection and use counting across files.
  const app = join(scratch, "wrap-app");
  write(app, "package.json", pkg);
  // Alias import of the design-system package inside the wrapper; used 3 times from 2 files.
  write(app, "src/components/PrimaryButton.tsx", `import { Button as DsButton } from "@acme/ui";\nexport function PrimaryButton(props: any) {\n  return <DsButton variant="primary" {...props} />;\n}\n`);
  // Namespace import + forwardRef with generics.
  write(
    app,
    "src/components/Field.tsx",
    `import * as React from "react";\nimport * as UI from "@acme/ui";\nexport const Field = React.forwardRef<HTMLInputElement, { label: string }>((props, ref) => (\n  <UI.Input ref={ref} {...props} />\n));\n`
  );
  // memo(function) + default export + fragment + a null branch.
  write(
    app,
    "src/components/Card.tsx",
    `import { memo } from "react";\nimport { Card as C } from "@acme/ui";\nconst FancyCard = memo(function FancyCard(props: any) {\n  if (!props.show) return null;\n  const label = props.items.map((i: any) => { return i.name; });\n  return (\n    <>\n      <C {...props}>{label}</C>\n    </>\n  );\n});\nexport default FancyCard;\n`
  );
  // Raw wrapper: a local button built on <button>.
  write(app, "src/components/RawButton.tsx", `export function RawButton(props: any) {\n  return <button className="btn" {...props} />;\n}\n`);
  // Not a wrapper: the design-system component sits inside a larger layout.
  write(
    app,
    "src/components/SettingsPanel.tsx",
    `import { Button } from "@acme/ui";\nexport function SettingsPanel() {\n  return (\n    <div className="panel">\n      <h2>Settings</h2>\n      <Button>Save</Button>\n    </div>\n  );\n}\n`
  );
  // Transparent tooltip around a single design-system child.
  write(
    app,
    "src/components/TipButton.tsx",
    `import { Button, Tooltip } from "@acme/ui";\nexport const TipButton = (props: any) => (\n  <Tooltip content="Don't (worry)">\n    <Button {...props} />\n  </Tooltip>\n);\n`
  );
  // Ternary where both branches agree, and one where they do not.
  write(
    app,
    "src/components/Toggle.tsx",
    `import { Switch, Button } from "@acme/ui";\nexport function Toggle({ on }: any) {\n  return on ? <Switch checked /> : <Switch />;\n}\nexport function Mixed({ a }: any) {\n  return a ? <Button /> : <div />;\n}\n`
  );
  // Wrapper of a wrapper: reported as unresolved, never attributed.
  write(app, "src/components/BigFancy.tsx", `import Fancy from "./Card";\nexport function BigFancy(props: any) {\n  return <Fancy size="lg" {...props} />;\n}\n`);
  // Barrel re-exports.
  write(app, "src/components/index.ts", `export { RawButton } from "./RawButton";\nexport * from "./TipButton";\n`);
  write(
    app,
    "src/pages/Home.tsx",
    [
      `import { PrimaryButton } from "../components/PrimaryButton";`,
      `import Fancy from "@/components/Card";`,
      `import { RawButton, TipButton } from "../components";`,
      `import { Field } from "../components/Field";`,
      `import { SettingsPanel } from "../components/SettingsPanel";`,
      `import { BigFancy } from "../components/BigFancy";`,
      `export function Home() {`,
      `  return (`,
      `    <main>`,
      `      <PrimaryButton>A</PrimaryButton>`,
      `      <PrimaryButton>B</PrimaryButton>`,
      `      <Fancy show items={[]} />`,
      `      <RawButton />`,
      `      <TipButton />`,
      `      <Field label="Name" />`,
      `      <SettingsPanel />`,
      `      <BigFancy />`,
      `    </main>`,
      `  );`,
      `}`,
    ].join("\n") + "\n"
  );
  write(
    app,
    "src/pages/About.tsx",
    `import { PrimaryButton } from "../components/PrimaryButton";\nimport { Toggle } from "../components/Toggle";\nexport const About = () => (\n  <section>\n    <PrimaryButton>C</PrimaryButton>\n    <Toggle on />\n  </section>\n);\n`
  );
  const wr = scanAdoption(app);
  const byName = new Map(wr.indirect.wrappers.map((w) => [w.name, w]));
  assert.deepEqual(
    [...byName.keys()].sort(),
    ["FancyCard", "Field", "PrimaryButton", "TipButton", "Toggle"],
    `W2: design-system wrappers detected (got ${[...byName.keys()].join(", ")})`
  );
  const pb = byName.get("PrimaryButton");
  assert.equal(pb.component, "Button", "W2: alias import resolves to the canonical design-system name");
  assert.equal(pb.source, "@acme/ui");
  assert.equal(pb.instances, 3, "W2: PrimaryButton used three times");
  assert.deepEqual(pb.files, ["src/pages/About.tsx", "src/pages/Home.tsx"], "W2: from two files");
  assert.equal(byName.get("Field").component, "Input", "W2: namespace import + forwardRef");
  assert.equal(byName.get("Field").instances, 1);
  assert.equal(byName.get("FancyCard").component, "Card", "W2: memo + fragment + null branch");
  assert.equal(byName.get("FancyCard").instances, 2, "W2: default export imported as Fancy (Home) plus the use inside BigFancy");
  assert.equal(byName.get("TipButton").component, "Button", "W2: tooltip with one element child is transparent");
  assert.equal(byName.get("TipButton").instances, 1, "W2: TipButton resolved through `export *` in a barrel");
  assert.equal(byName.get("Toggle").component, "Switch", "W2: agreeing ternary branches");
  assert.deepEqual(
    wr.indirect.rawWrappers.map((w) => [w.name, w.element, w.instances, w.files]),
    [["RawButton", "button", 1, ["src/pages/Home.tsx"]]],
    "W2: raw wrapper used once through a named barrel re-export"
  );
  const unresolved = new Map(wr.indirect.unresolved.map((u) => [u.name, u]));
  assert.deepEqual([...unresolved.keys()].sort(), ["BigFancy", "Mixed"], "W2: wrapper-of-wrapper and mixed branches are unresolved");
  assert.match(unresolved.get("BigFancy").reason, /one level/);
  assert.equal(unresolved.get("BigFancy").instances, 1, "W2: unresolved wrappers still report their use count");
  assert.equal(wr.indirect.wrappers.some((w) => w.name === "SettingsPanel") || unresolved.has("SettingsPanel"), false, "W2: a layout that merely contains a DS component is not a wrapper");
  assert.equal(wr.indirect.dsInstances, 8, "W2: 3 PrimaryButton + 2 FancyCard + 1 Field + 1 TipButton + 1 Toggle");
  assert.equal(wr.indirect.rawHtmlInstances, 1);
  assert.deepEqual(wr.indirect.byComponent, [
    { name: "Button", count: 4 },
    { name: "Card", count: 2 },
    { name: "Input", count: 1 },
    { name: "Switch", count: 1 },
  ]);
  assert.equal(wr.dsInstances, 9, "W2: direct counts are computed exactly as before");
  assert.equal(wr.rawHtmlInstances, 1);
  assert.equal(wr.componentAdoptionPct, 90);
  assert.equal(wr.adoptionIncludingWrappers, 89.5, "W2: (9 + 8) / (10 + 8 + 1)");
  const md = renderAdoptionMarkdown(wr);
  assert.match(md, /Indirect adoption through local wrappers/, "W2: text output has the wrapper section");
  assert.match(md, /RawButton/, "W2: text output lists raw wrappers");

  // W3. Gating keeps the direct percentage: 40% direct fires dsaf/adoption-low even though wrappers lift it to 70%.
  const gate = join(scratch, "wrap-gate");
  write(gate, "package.json", pkg);
  write(gate, "src/components/Primary.tsx", `import { Button } from "@acme/ui";\nexport const Primary = (p: any) => <Button {...p} />;\n`);
  write(
    gate,
    "src/pages/Page.tsx",
    `import { Button } from "@acme/ui";\nimport { Primary } from "../components/Primary";\nexport function Page() {\n  return (\n    <main>\n      <Button /><Button /><Button />\n      <button /><button /><button /><button /><button /><button />\n      ${"<Primary />".repeat(10)}\n    </main>\n  );\n}\n`
  );
  const gr = scanAdoption(gate);
  assert.equal(gr.componentAdoptionPct, 40, "W3: direct adoption 4/10");
  assert.equal(gr.adoptionIncludingWrappers, 70, "W3: wrapper-inclusive 14/20");
  assert.equal(gr.findings.some((f) => f.ruleId === "dsaf/adoption-low" && f.componentAdoptionPct === 40), true, "W3: dsaf/adoption-low still uses the direct percentage");
}

/** Audit r13: `@/` and tsconfig `paths` aliases resolve against the importing file's own project in a monorepo. */
function runMonorepoAliasSelfTest(scratch, { scanAdoption }) {
  const mono = join(scratch, "r13-alias-mono");
  const web = join(mono, "apps/web");
  mkdirSync(join(web, "src/design-system"), { recursive: true });
  mkdirSync(join(web, "src/app"), { recursive: true });
  writeFileSync(join(mono, "package.json"), JSON.stringify({ name: "root", private: true, workspaces: ["apps/*"] }));
  writeFileSync(join(web, "package.json"), JSON.stringify({ name: "web", private: true, dependencies: { next: "15", react: "19" } }));
  // JSONC: comments, trailing commas and a relative `extends` that carries baseUrl + paths.
  writeFileSync(join(web, "tsconfig.json"), '{\n  // app config\n  "extends": "./tsconfig.base",\n}\n');
  writeFileSync(
    join(web, "tsconfig.base.json"),
    '{ "compilerOptions": { /* aliases */ "baseUrl": ".", "paths": { "@/*": ["./src/*"], "@ds/*": ["./src/design-system/*",], }, }, }\n'
  );
  writeFileSync(join(web, "src/design-system/Button.tsx"), "export function Button(props) { return <button {...props} />; }\n");
  writeFileSync(
    join(web, "src/app/page.tsx"),
    'import { Button } from "@/design-system/Button";\nimport { Button as B2 } from "@ds/Button";\n' +
      "export default function Page() { return <div><Button>a</Button><Button>b</Button><B2>c</B2><button>d</button></div>; }\n"
  );
  for (const [label, res] of [
    ["repo root", scanAdoption(mono)],
    ["--scope apps/web", scanAdoption(mono, { scope: "apps/web" })],
    ["app root", scanAdoption(web)],
  ]) {
    assert.equal(res.dsInstances, 3, `r13 alias (${label}): @/ and @ds/ imports must resolve to the app's design-system`);
    assert.equal(res.componentAdoptionPct, 75, `r13 alias (${label}): adoption must be 75%`);
  }
  // Control: an alias that matches nothing in the app stays unresolved.
  writeFileSync(join(web, "src/app/other.tsx"), 'import { Card } from "@/missing/Card";\nexport const O = () => <Card />;\n');
  assert.equal(scanAdoption(mono).dsInstances, 3, "r13 alias control: unresolved alias must not count");
}

export function runSelfTest({
  ADOPTION_MODULE_URL,
  ADOPTION_VERSION,
  auditModeSEngineeringDiscipline,
  collectWorkspaceFiles,
  extractStringLiteralsFromExpr,
  parseScriptImports,
  renderAdoptionMarkdown,
  rendersAsComponent,
  safeReadText,
  safeReal,
  scanAdoption,
  validateRegistryJson,
}) {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-adoption-test-"));
  try {
    // 1. React/TSX Consumer Adoption + Prop Usage + Overrides + Deprecated Props + protectedFiles
    const reactProj = join(scratch, "react-app");
    mkdirSync(join(reactProj, ".dsaf"), { recursive: true });
    mkdirSync(join(reactProj, "src/components/ui"), { recursive: true });
    mkdirSync(join(reactProj, "src/pages"), { recursive: true });
    mkdirSync(join(reactProj, "src/legacy"), { recursive: true });
    mkdirSync(join(reactProj, "node_modules/fake-pkg"), { recursive: true });
    mkdirSync(join(reactProj, "dist"), { recursive: true });

    writeFileSync(
      join(reactProj, "package.json"),
      JSON.stringify({ name: "web-app", private: true, dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } }, null, 2)
    );
    writeFileSync(
      join(reactProj, ".dsaf/rules.json"),
      JSON.stringify(
        {
          componentSources: ["@custom/ds/*"],
          deprecatedProps: { Button: ["isPrimary", "kind"], Modal: ["isOpen"] },
          protectedFiles: ["src/legacy/**"],
        },
        null,
        2
      )
    );
    // DS primitive implementation: its internal <button> must NOT inflate rawHtmlInstances
    writeFileSync(
      join(reactProj, "src/components/ui/button.tsx"),
      `export function Button(props: any) { return <button className="btn" {...props} />; }\n`
    );
    // Protected file: must be skipped cleanly
    writeFileSync(
      join(reactProj, "src/legacy/LegacyPage.tsx"),
      `export const LegacyPage = () => <div><button>Old</button><input /><select /><textarea /><dialog /><table /></div>;\n`
    );
    // Excluded node_modules, dist, *.stories.*, *.test.* files
    writeFileSync(join(reactProj, "node_modules/fake-pkg/Bad.tsx"), `export const X = () => <button>NM</button>;\n`);
    writeFileSync(join(reactProj, "dist/bundle.tsx"), `export const B = () => <button>Dist</button>;\n`);
    writeFileSync(join(reactProj, "src/pages/Dashboard.test.tsx"), `export const T = () => <button>Test</button>;\n`);
    writeFileSync(join(reactProj, "src/pages/Dashboard.stories.tsx"), `export const S = () => <button>Story</button>;\n`);

    writeFileSync(
      join(reactProj, "src/pages/Dashboard.tsx"),
      [
        `import { Button } from "@/components/ui/button";`,
        `import { Badge, Input as DsInput } from "@acme/ui";`,
        `import { Modal } from "@custom/ds/modal";`,
        `// Commented <button>ignored</button>`,
        `const rawStr = "<input type='text' />";`,
        `export function Dashboard(props: any) {`,
        `  return (`,
        `    <main>`,
        `      <Button variant="primary" size="lg" isPrimary kind="cta" {...props} style={{ color: "red" }} className="bg-red-500 p-4">Save</Button>`,
        `      <Badge className="text-sm text-blue-600 mt-2">New</Badge>`,
        `      <DsInput placeholder="Name" />`,
        `      <Modal isOpen />`,
        `      <button type="button">Raw Button</button>`,
        `      <input type="email" />`,
        `      <select><option>A</option></select>`,
        `      <textarea />`,
        `      <dialog />`,
        `      <table />`,
        `    </main>`,
        `  );`,
        `}`,
      ].join("\n") + "\n"
    );

    const reactReport = scanAdoption(reactProj);
    assert.equal(reactReport.schema, "dsaf-adoption/1");
    assert.equal(reactReport.version, ADOPTION_VERSION);
    assert.equal(reactReport.dsInstances, 4, `Expected 4 DS usages, got ${reactReport.dsInstances}`);
    assert.equal(reactReport.rawHtmlInstances, 6, `Expected 6 raw HTML elements, got ${reactReport.rawHtmlInstances}`);
    assert.equal(reactReport.totalOpportunities, 10);
    assert.equal(reactReport.componentAdoptionPct, 40);
    assert.equal(reactReport.propsSpreadCount, 1);
    assert.equal(reactReport.inlineStyleOverrides, 1);
    assert.equal(reactReport.classNameColorSpacingOverrides, 2);
    assert.equal(reactReport.deprecatedPropHits, 3);
    assert.deepEqual(reactReport.protectedFilesSkipped, ["src/legacy/LegacyPage.tsx"]);

    const btnEntry = reactReport.components.find((c) => c.name === "Button");
    assert.ok(btnEntry, "Button breakdown must exist");
    assert.equal(btnEntry.count, 1);
    assert.deepEqual(btnEntry.files, ["src/pages/Dashboard.tsx"]);
    assert.equal(btnEntry.props.variant, 1);
    assert.equal(btnEntry.props.size, 1);
    assert.equal(btnEntry.propsSpreadCount, 1);
    assert.equal(btnEntry.inlineStyleOverrides, 1);
    assert.equal(btnEntry.classNameColorSpacingOverrides, 1);
    assert.equal(btnEntry.deprecatedPropHits, 2);

    const inputEntry = reactReport.components.find((c) => c.name === "Input");
    assert.ok(inputEntry && inputEntry.count === 1, "Aliased import Input as DsInput must map to canonical Input");

    const depFindings = reactReport.findings.filter((f) => f.ruleId === "dsaf/deprecated-prop-used");
    assert.equal(depFindings.length, 3);
    assert.ok(depFindings.every((f) => f.tier === "reflex" && f.severity === "warning"));

    const lowAdoptionFinding = reactReport.findings.find((f) => f.ruleId === "dsaf/adoption-low");
    assert.ok(lowAdoptionFinding, "40% adoption on 10 opportunities must emit dsaf/adoption-low");
    assert.equal(lowAdoptionFinding.tier, "finish");
    assert.equal(lowAdoptionFinding.severity, "note");
    assert.equal(reactReport.findings.some((f) => f.ruleId === "dsaf/story-coverage-gap"), false, "Mode C app must not emit story-coverage-gap");

    // 1b. Inline dsaf-ignore waiver + dynamic className helper + namespace/compound components + empty style={{}}
    const advProj = join(scratch, "adv-react");
    mkdirSync(join(advProj, "src"), { recursive: true });
    mkdirSync(join(advProj, ".dsaf"), { recursive: true });
    writeFileSync(join(advProj, ".dsaf/rules.json"), JSON.stringify({ deprecatedProps: { Button: ["kind"] } }));
    writeFileSync(
      join(advProj, "src/Adv.tsx"),
      [
        `import * as UI from "@scope/ui";`,
        `import { Dialog } from "@acme/ui";`,
        `import { cn } from "./cn";`,
        `export function Adv({ active }: { active: boolean }) {`,
        `  return (`,
        `    <Dialog.Root>`,
        `      <Dialog.Trigger className={cn("font-bold", active && "bg-blue-600 p-4")} style={{}}>`,
        `        {/* dsaf-ignore dsaf/deprecated-prop-used -- legacy migration tracked in sprint 12 */}`,
        `        <UI.Button kind="ghost" style={undefined}>Ok</UI.Button>`,
        `      </Dialog.Trigger>`,
        `      <button>Small Miss</button>`,
        `    </Dialog.Root>`,
        `  );`,
        `}`,
      ].join("\n") + "\n"
    );
    const advReport = scanAdoption(advProj);
    assert.equal(advReport.mode, "C", "Consumer using @scope/ui without Mode S package must classify as Mode C");
    assert.equal(advReport.dsInstances, 3, "Must count Dialog.Root, Dialog.Trigger, and UI.Button");
    assert.equal(advReport.rawHtmlInstances, 1);
    assert.equal(advReport.inlineStyleOverrides, 0, "Empty style={{}} and style={undefined} must not count as overrides");
    assert.equal(advReport.classNameColorSpacingOverrides, 1, "Dynamic className={cn(...)} with bg-blue-600 p-4 must be detected");
    assert.equal(advReport.waivedFindings.length, 1, "Inline dsaf-ignore must waive dsaf/deprecated-prop-used cleanly");
    assert.equal(advReport.findings.some((f) => f.ruleId === "dsaf/adoption-low"), false, "totalOpportunities < 10 must NOT emit dsaf/adoption-low");

    // 2. Vue & Svelte Templates (PascalCase + kebab-case + directives + spreads + overrides + deprecatedProps)
    const sfcProj = join(scratch, "sfc-app");
    mkdirSync(join(sfcProj, ".dsaf"), { recursive: true });
    mkdirSync(join(sfcProj, "src/views"), { recursive: true });
    writeFileSync(
      join(sfcProj, ".dsaf/rules.json"),
      JSON.stringify({ deprecatedProps: { DsButton: ["isPrimary"], Select: ["kind"] } })
    );
    writeFileSync(
      join(sfcProj, "src/views/Profile.vue"),
      [
        `<script setup lang="ts">`,
        `import { ref } from "vue";`,
        `import { DsButton, DsInput } from "@acme/ui";`,
        `const list = ref<Array<string>>([]);`,
        `const extra = { size: "sm" };`,
        `</script>`,
        `<template>`,
        `  <section>`,
        `    <DsButton variant="solid" :disabled="false" v-bind="extra" :style="{ color: 'blue' }" class="bg-amber-500 px-4">Save</DsButton>`,
        `    <ds-button is-primary>Legacy</ds-button>`,
        `    <ds-input v-model="name" />`,
        `    <button type="button">Raw Vue</button>`,
        `  </section>`,
        `</template>`,
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(sfcProj, "src/views/Settings.svelte"),
      [
        `<script lang="ts">`,
        `  import { Button } from "$lib/components/ui/button";`,
        `  import { Select } from "@scope/ui";`,
        `  export let disabled = false;`,
        `</script>`,
        `<Button {disabled} {...$$restProps} style:color="red" class:bg-red-500={true}>Apply</Button>`,
        `<Select kind="legacy" class="m-2" />`,
        `<textarea />`,
        `<dialog />`,
      ].join("\n") + "\n"
    );
    const sfcReport = scanAdoption(sfcProj);
    assert.equal(sfcReport.dsInstances, 5, `Expected 5 SFC DS usages (3 Vue + 2 Svelte), got ${sfcReport.dsInstances}`);
    assert.equal(sfcReport.rawHtmlInstances, 3, `Expected 3 SFC raw HTML tags, got ${sfcReport.rawHtmlInstances}`);
    assert.equal(sfcReport.propsSpreadCount, 2, "Must detect Vue v-bind and Svelte {...$$restProps}");
    assert.equal(sfcReport.inlineStyleOverrides, 2, "Must detect Vue :style and Svelte style:color");
    assert.equal(sfcReport.classNameColorSpacingOverrides, 3, "Must detect Vue class, Svelte class:, and Svelte class overrides");
    assert.equal(sfcReport.deprecatedPropHits, 2, "Must detect Vue kebab-case is-primary and Svelte kind");

    // 3. Mode S Story Coverage (packages/*/src/** + barrel exports + *.stories.(ts|tsx|mdx))
    const dsProj = join(scratch, "ds-monorepo");
    mkdirSync(join(dsProj, "packages/ui/src"), { recursive: true });
    mkdirSync(join(dsProj, "apps/web/src"), { recursive: true });
    writeFileSync(
      join(dsProj, "packages/ui/package.json"),
      JSON.stringify({ name: "@acme/ui", exports: "./src/index.ts", keywords: ["design-system"] })
    );
    writeFileSync(
      join(dsProj, "packages/ui/src/index.ts"),
      `export { Button } from "./Button";\nexport { Input } from "./Input";\nexport { Modal } from "./Modal";\n`
    );
    writeFileSync(join(dsProj, "packages/ui/src/Button.tsx"), `export function Button() { return <button>Btn</button>; }\n`);
    writeFileSync(join(dsProj, "packages/ui/src/Button.stories.tsx"), `import { Button } from "./Button";\nexport default { component: Button };\n`);
    writeFileSync(join(dsProj, "packages/ui/src/Input.tsx"), `export const Input = () => <input />;\n`);
    writeFileSync(join(dsProj, "packages/ui/src/Input.stories.mdx"), `import { Input } from "./index";\n<Meta title="Input" component={Input} />\n`);
    writeFileSync(join(dsProj, "packages/ui/src/Card.vue"), `<template><div>Card</div></template>\n`);
    writeFileSync(join(dsProj, "packages/ui/src/Card.stories.ts"), `import Card from "./Card.vue";\nexport default { component: Card };\n`);
    writeFileSync(join(dsProj, "packages/ui/src/Modal.tsx"), `export function Modal() { return <dialog />; }\n`);
    writeFileSync(join(dsProj, "packages/ui/src/Table.svelte"), `<table />\n`);
    writeFileSync(
      join(dsProj, "apps/web/src/App.tsx"),
      `import { Button } from "../../../packages/ui/src/Button";\nexport const App = () => <Button />;\n`
    );

    const dsReport = scanAdoption(dsProj);
    assert.equal(dsReport.storyCoverage.applicable, true);
    assert.equal(dsReport.exportedComponentsCount, 5, `Expected 5 exported components, got ${dsReport.exportedComponentsCount}`);
    assert.equal(dsReport.coveredComponentsCount, 3, `Expected 3 covered components, got ${dsReport.coveredComponentsCount}`);
    assert.equal(dsReport.storyCoveragePct, 60);
    assert.deepEqual(dsReport.missingStories, ["Modal", "Table"]);
    assert.equal(dsReport.dsInstances, 1, "Consumer apps/web must count packages/ui/src/Button import");
    assert.equal(dsReport.rawHtmlInstances, 0, "Mode S DS primitive internals must not count as consumer raw HTML");
    const storyGap = dsReport.findings.find((f) => f.ruleId === "dsaf/story-coverage-gap");
    assert.ok(storyGap && storyGap.tier === "finish" && storyGap.severity === "note");

    // Adding Modal.stories.tsx raises coverage to 4/5 = 80% -> no story-coverage-gap
    writeFileSync(join(dsProj, "packages/ui/src/Modal.stories.tsx"), `import { Modal } from "@acme/ui";\nexport default { component: Modal };\n`);
    const dsPass = scanAdoption(dsProj);
    assert.equal(dsPass.storyCoveragePct, 80);
    assert.deepEqual(dsPass.missingStories, ["Table"]);
    assert.equal(dsPass.findings.some((f) => f.ruleId === "dsaf/story-coverage-gap"), false);

    // 4. Symlink escape protection & --scope containment
    const outsideDir = join(scratch, "outside-secret");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "Outside.tsx"), `export const O = () => <button>Leak</button>;\n`);
    const escapedSymOk = trySymlink(resolve(outsideDir), join(dsProj, "apps/web/src/escaped"), "dir");
    const scopedWeb = scanAdoption(dsProj, { scope: "apps/web" });
    if (escapedSymOk) {
      assert.equal(scopedWeb.rawHtmlInstances, 0, "Symlink escaping root must be skipped");
      assert.equal(scopedWeb.dsInstances, 1);
    }
    assert.throws(() => scanAdoption(dsProj, { scope: "../outside-secret" }), /escapes target root/i);

    // 5. Markdown rendering & CLI checks
    const md = renderAdoptionMarkdown(reactReport);
    assert.match(md, /DSAF Component Adoption & Story Coverage Report/);
    assert.match(md, /40%/);
    assert.match(md, /dsaf\/deprecated-prop-used/);

    const selfScript = fileURLToPath(ADOPTION_MODULE_URL);
    assert.equal(spawnSync(process.execPath, [selfScript, "--bogus-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [selfScript, "--help"], { encoding: "utf8" }).status, 0);
    assert.equal(spawnSync(process.execPath, [selfScript, dsProj, "--scope", "../outside-secret"], { encoding: "utf8" }).status, 2);

    const outJson = join(scratch, "adoption-out.json");
    const cliRun = spawnSync(process.execPath, [selfScript, reactProj, "--json", "--out", outJson], { encoding: "utf8" });
    assert.equal(cliRun.status, 0, `CLI run failed: ${cliRun.stderr}`);
    assert.equal(JSON.parse(cliRun.stdout).componentAdoptionPct, 40);
    assert.equal(JSON.parse(readFileSync(outJson, "utf8")).deprecatedPropHits, 3);

    const scopeCli = spawnSync(process.execPath, [selfScript, dsProj, "--scope", "apps/web", "--json"], { encoding: "utf8" });
    assert.equal(scopeCli.status, 0, `CLI --scope failed: ${scopeCli.stderr}`);
    assert.equal(JSON.parse(scopeCli.stdout).scope, "apps/web");

    // 6. Wave 7: Mode S Engineering Discipline & registry.json schema checks
    {
      const entDir = join(scratch, "mode-s-enterprise");
      mkdirSync(join(entDir, "packages/ui/src"), { recursive: true });
      mkdirSync(join(entDir, "dist"), { recursive: true });
      writeFileSync(
        join(entDir, "package.json"),
        JSON.stringify({
          name: "@acme/ui",
          dependencies: { "framer-motion": "^11.0.0", gsap: "^3.12.0" },
          peerDependencies: { "lucide-react": "^0.400.0" },
          peerDependenciesMeta: { "lucide-react": { optional: true } },
        })
      );
      writeFileSync(
        join(entDir, "packages/ui/src/index.ts"),
        '"use client";\nimport { Check } from "lucide-react";\nexport { Button } from "./Button";\nexport { Card } from "./Card";\nexport const Icon = Check;\n'
      );
      writeFileSync(
        join(entDir, "registry.json"),
        JSON.stringify({
          name: "acme",
          items: [{ name: "button", type: "registry:ui", files: [{ path: "../escape/Button.tsx", type: "registry:ui" }] }],
        })
      );
      // Generate > 30 KB incompressible random-like CSS so gzip stays > 30 KB
      const bloatCss = Array.from({ length: 4000 }, (_, i) => `.c${i}_${(i * 2654435761) >>> 0}{color:#${(i % 900) + 100}}`).join("\n");
      writeFileSync(join(entDir, "dist/theme.css"), bloatCss);

      const entRes = auditModeSEngineeringDiscipline(entDir, { mode: "S" });
      assert.equal(entRes.passed, false);
      const entRules = new Set(entRes.findings.map((f) => f.ruleId));
      assert.ok(entRules.has("dsaf/rsc-barrel-use-client"), "Expected rsc-barrel-use-client");
      assert.ok(entRules.has("dsaf/optional-peer-leak"), "Expected optional-peer-leak");
      // The test/fixture filter looks at the path inside the repo: a repo that itself lives under tests/ is still scanned.
      const nestRoot = mkdtempSync(join(tmpdir(), "dsaf-nested-"));
      const nestedEnt = join(nestRoot, "tests", "ent");
      cpSync(entDir, nestedEnt, { recursive: true });
      try {
        assert.ok(auditModeSEngineeringDiscipline(nestedEnt, { mode: "S" }).findings.some((x) => x.ruleId === "dsaf/rsc-barrel-use-client"), "repo under a tests/ directory must still be scanned");
      } finally {
        rmSync(nestRoot, { recursive: true, force: true });
      }
      assert.ok(entRules.has("dsaf/duplicate-animation-lib"), "Expected duplicate-animation-lib");
      assert.ok(entRules.has("dsaf/bundle-gzip-budget"), "Expected bundle-gzip-budget");
      assert.ok(entRules.has("dsaf/registry-schema-invalid"), "Expected registry-schema-invalid");

      // Clean Mode S package with valid registry.json & small CSS
      const cleanEnt = join(scratch, "mode-s-clean");
      mkdirSync(join(cleanEnt, "packages/ui/src"), { recursive: true });
      writeFileSync(join(cleanEnt, "package.json"), JSON.stringify({ name: "@acme/clean", dependencies: { motion: "^11.0.0" } }));
      writeFileSync(join(cleanEnt, "packages/ui/src/index.ts"), 'export { Button } from "./Button";\nexport { Card } from "./Card";\n');
      writeFileSync(
        join(cleanEnt, "registry.json"),
        JSON.stringify({
          name: "acme",
          items: [{ name: "button", type: "registry:ui", files: [{ path: "packages/ui/src/Button.tsx", type: "registry:ui" }] }],
        })
      );
      const cleanRes = auditModeSEngineeringDiscipline(cleanEnt, { mode: "S" });
      assert.equal(cleanRes.passed, true);
      assert.equal(cleanRes.findings.length, 0);

      // Wave 8: Transitive 2-hop optional-peer leak via barrel + import type negative check
      const transDir = join(scratch, "mode-s-transitive-peer");
      mkdirSync(join(transDir, "src"), { recursive: true });
      writeFileSync(
        join(transDir, "package.json"),
        JSON.stringify({
          name: "@acme/charts",
          main: "src/entry.ts",
          peerDependencies: { recharts: "^2.12.0" },
          peerDependenciesMeta: { recharts: { optional: true } },
        })
      );
      writeFileSync(join(transDir, "src/entry.ts"), 'export { Chart } from "./chart.js";\n');
      writeFileSync(join(transDir, "src/chart.ts"), 'import { LineChart } from "recharts";\nexport const Chart = LineChart;\n');
      const transRes = auditModeSEngineeringDiscipline(transDir, { mode: "S" });
      const transLeak = transRes.findings.find((f) => f.ruleId === "dsaf/optional-peer-leak");
      assert.ok(transLeak, "Expected transitive dsaf/optional-peer-leak from src/entry.ts -> src/chart.ts -> recharts");
      assert.match(transLeak.message, /src\/chart\.ts/);

      const typeOnlyDir = join(scratch, "mode-s-typeonly-peer");
      mkdirSync(join(typeOnlyDir, "src"), { recursive: true });
      writeFileSync(
        join(typeOnlyDir, "package.json"),
        JSON.stringify({
          name: "@acme/types-only",
          main: "src/index.ts",
          peerDependencies: { recharts: "^2.12.0" },
          peerDependenciesMeta: { recharts: { optional: true } },
        })
      );
      writeFileSync(join(typeOnlyDir, "src/index.ts"), 'import type { LineProps } from "recharts";\nexport type ChartProps = LineProps;\n');
      const typeOnlyRes = auditModeSEngineeringDiscipline(typeOnlyDir, { mode: "S" });
      assert.equal(typeOnlyRes.optionalPeerLeaks.length, 0, "import type of optional peer must not trigger dsaf/optional-peer-leak");
    }

    // 7. R3.2 Cache Hooks (`recon`, `precollectedFiles`, `readText`) parity in `scanAdoption`
    {
      const precollected = collectWorkspaceFiles(dsProj, false).map((f) => ({
        abs: f.abs,
        full: f.abs,
        rel: f.rel,
        ext: extname(f.rel).toLowerCase(),
        real: safeReal(f.abs),
      }));
      let cacheHits = 0;
      const textMap = new Map();
      const cachedReadText = (absPath, maxBytes = 1_000_000) => {
        cacheHits++;
        if (!textMap.has(absPath)) textMap.set(absPath, safeReadText(absPath, maxBytes));
        return textMap.get(absPath);
      };
      const cachedDsPass = scanAdoption(dsProj, {
        recon: { recommendedMode: "S" },
        precollectedFiles: precollected,
        readText: cachedReadText,
      });
      assert.deepEqual(cachedDsPass, dsPass, "scanAdoption with recon/precollectedFiles/readText must match baseline");
      assert.ok(cacheHits >= 4, "scanAdoption should route file reads through opts.readText");

      const cachedScoped = scanAdoption(dsProj, {
        scope: "apps/web",
        recon: { recommendedMode: "S" },
        precollectedFiles: precollected,
        readText: cachedReadText,
      });
      assert.deepEqual(cachedScoped, scopedWeb, "Scoped scanAdoption with precollectedFiles/readText must match baseline");
    }

    // B7(d): adoption reports recon's verdict; a single file falls back to the same classifier.
    {
      const b7Dir = join(scratch, "b7-shared");
      mkdirSync(join(b7Dir, "src"), { recursive: true });
      writeFileSync(join(b7Dir, "package.json"), JSON.stringify({ name: "example-c", dependencies: { "@test/ui": "1.0.0" } }));
      writeFileSync(join(b7Dir, "src/App.tsx"), 'import { Button } from "@test/ui";\nexport const App = () => <Button>Save</Button>;\n');
      assert.equal(scanAdoption(b7Dir).mode, analyzeDirectory(b7Dir).recommendedMode, "B7(d): adoption and recon agree on the mode");
      assert.equal(scanAdoption(b7Dir).mode, "C");
      assert.equal(scanAdoption(join(b7Dir, "src/App.tsx")).mode, "C", "B7(d): single file with a rendered DS import");
      writeFileSync(join(b7Dir, "src/App.tsx"), 'export const App = () => <button type="button">Save</button>;\n');
      assert.equal(scanAdoption(b7Dir).mode, analyzeDirectory(b7Dir).recommendedMode);
      assert.equal(scanAdoption(b7Dir).mode, "P");
    }

    {
      // A malformed .dsaf/rules.json cannot put a line of its own or a terminal sequence into the error text.
      const escDir = join(scratch, "rules-esc");
      mkdirSync(join(escDir, ".dsaf"), { recursive: true });
      writeFileSync(join(escDir, ".dsaf", "rules.json"), "x" + String.fromCharCode(10) + "::error::R" + String.fromCharCode(27) + "[2J");
      assert.throws(() => scanAdoption(escDir), (err) => /Invalid JSON in .*rules\.json/.test(err.message) && !/[\u0000-\u001f\u007f-\u009f]/.test(err.message));

      // Round 4 ReDoS regression: pathological protectedFiles & componentSources globs complete linearly
      const redosDir = join(scratch, "r4-redos-adopt");
      mkdirSync(join(redosDir, ".dsaf"), { recursive: true });
      mkdirSync(join(redosDir, "src"), { recursive: true });
      writeFileSync(
        join(redosDir, ".dsaf/rules.json"),
        JSON.stringify({ componentSources: ["************x"], protectedFiles: ["****a****b****c****d"] })
      );
      writeFileSync(
        join(redosDir, "src/App.tsx"),
        `import { Button } from "${"a".repeat(28)}";\nexport function App() { return <Button />; }\n`
      );
      const t0 = Date.now();
      scanAdoption(redosDir);
      assert.ok(Date.now() - t0 < budgetMs(5000), "adoption globs must execute in linear time without ReDoS");

      // R7-SEC-M3: escaping symlinked registry.json must NEVER be read or parsed
      const regOutside = join(scratch, "r7-reg-outside.json");
      writeFileSync(regOutside, JSON.stringify({ name: "leaked-external-name", items: [] }));
      const regRepo = join(scratch, "r7-reg-repo");
      mkdirSync(regRepo, { recursive: true });
      if (trySymlink(regOutside, join(regRepo, "registry.json"), "file")) {
        const regRes = validateRegistryJson(regRepo);
        assert.equal(regRes.valid, false);
        assert.deepEqual(regRes.errors, ["registry.json symlink escapes repository root"]);
      }

      // R9-ENG-M1 & R9-ENG-M7: scoped Mode S engineering discipline + dist/ ignores + maxFileSize + ..bad filename safety
      const sRoot = join(scratch, "r9-scoped-mode-s");
      mkdirSync(join(sRoot, "dist"), { recursive: true });
      mkdirSync(join(sRoot, "packages/ds/src"), { recursive: true });
      mkdirSync(join(sRoot, "packages/ds/dist"), { recursive: true });
      writeFileSync(join(sRoot, "dist/root-oversize.js"), Array.from({ length: 8000 }, (_, i) => `export const v${i} = ${i};`).join("\n"));
      writeFileSync(join(sRoot, "packages/ds/registry.json"), JSON.stringify({ items: [] }));
      writeFileSync(join(sRoot, "packages/ds/dist/bundle.js"), Array.from({ length: 8000 }, (_, i) => `export const x${i} = "${i}_${(i * 7919).toString(36)}";`).join("\n"));
      writeFileSync(join(sRoot, "packages/ds/src/Button.tsx"), "export function Button() { return <button>ok</button>; }\n");
      const scopedRep = scanAdoption(sRoot, { scope: "packages/ds", mode: "S" });
      assert.ok(scopedRep.findings.some((f) => f.ruleId === "dsaf/registry-schema-invalid" && f.file === "registry.json"));
      assert.ok(!scopedRep.findings.some((f) => String(f.file).includes("root-oversize")));
      const ignoredRep = scanAdoption(sRoot, {
        scope: "packages/ds",
        mode: "S",
        config: { ignores: ["packages/ds/dist/**", "packages/ds/registry.json"] },
      });
      assert.ok(!ignoredRep.findings.some((f) => f.ruleId === "dsaf/bundle-gzip-budget"));
      assert.ok(!ignoredRep.findings.some((f) => f.ruleId === "dsaf/registry-schema-invalid"));
      // maxFileSize & ..bad filename must still be processed normally when not ignored
      const sizeRepo = join(scratch, "r9-size-dotdot");
      mkdirSync(join(sizeRepo, "src"), { recursive: true });
      writeFileSync(join(sizeRepo, "src/..bad.tsx"), "export function App() { return <button>raw</button>; }\n");
      const badNameRep = scanAdoption(sizeRepo, { config: { ignores: ["ignored/**"], maxFileSize: 2048 } });
      assert.equal(badNameRep.rawHtmlInstances, 1, "..bad.tsx inside target must not be skipped as parent traversal");
      const smallLimitRep = scanAdoption(sizeRepo, { config: { maxFileSize: 16 } });
      assert.equal(smallLimitRep.rawHtmlInstances, 0, "files exceeding config.maxFileSize must be skipped");

      // R10-ENG-H3/L1 & R10-SEC-M8/M9: --scope ..sub, maxFileBytes: 0, linear import scanner, >20MB dist skip, CLI policy/waivers
      const r10Adopt = join(scratch, "r10-adopt");
      mkdirSync(join(r10Adopt, "..sub"), { recursive: true });
      mkdirSync(join(r10Adopt, "src"), { recursive: true });
      mkdirSync(join(r10Adopt, ".dsaf"), { recursive: true });
      writeFileSync(join(r10Adopt, "..sub/Comp.tsx"), "export function Comp() { return <button>raw</button>; }\n");
      const dotScopeRep = scanAdoption(r10Adopt, { scope: "..sub" });
      assert.equal(dotScopeRep.scope, "..sub", "R10-ENG-H6: --scope ..sub must not be stripped as traversal");
      assert.equal(dotScopeRep.rawHtmlInstances, 1);

      writeFileSync(join(r10Adopt, "src/big.tsx"), `${"// pad\n".repeat(180_000)}export function Big() { return <button>big</button>; }\n`);
      const tBig0 = Date.now();
      const unlimRep = scanAdoption(r10Adopt, { scope: "src", maxFileBytes: 0 });
      assert.ok(Date.now() - tBig0 < budgetMs(5000), "R12-SEC: 180k comment-line file must scan linearly in <5000ms");
      assert.equal(unlimRep.rawHtmlInstances, 1, "R10-ENG-L1: maxFileBytes: 0 must scan files larger than 1MB");

      const tImp0 = performance.now();
      parseScriptImports("import x\n".repeat(20_000), ".tsx", { proseSpans: [], jsStringSpans: [] });
      assert.ok(performance.now() - tImp0 < budgetMs(2500), "R10-SEC-M8: 20k incomplete imports must scan in <2500ms");
      const r10ModeSLib = join(scratch, "r10-mode-s-imp");
      mkdirSync(join(r10ModeSLib, "src"), { recursive: true });
      writeFileSync(join(r10ModeSLib, "package.json"), JSON.stringify({ name: "@acme/ui", exports: "./src/index.ts" }));
      writeFileSync(join(r10ModeSLib, "src/index.ts"), `${"import x\n".repeat(20_000)}export const ok = 1;\n`);
      const tExp0 = performance.now();
      scanAdoption(r10ModeSLib, { mode: "S" });
      assert.ok(performance.now() - tExp0 < budgetMs(5000), "R10-SEC-M8: extractRuntimeSpecifiers on 20k unclosed imports must finish in <5000ms");

      const r10CliReg = join(scratch, "r10-adopt-cli");
      mkdirSync(join(r10CliReg, "src"), { recursive: true });
      writeFileSync(join(r10CliReg, "package.json"), JSON.stringify({ name: "@acme/ui", exports: "./src/index.ts" }));
      writeFileSync(join(r10CliReg, "registry.json"), JSON.stringify({ items: [] }));
      writeFileSync(join(r10CliReg, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/registry-schema-invalid": "off" } }));
      const cliOffReg = spawnSync(process.execPath, [fileURLToPath(ADOPTION_MODULE_URL), r10CliReg, "--json"], { encoding: "utf8" });
      assert.equal(cliOffReg.status, 0, `R10-ENG-H3: adoption CLI must honor config.rules=off: ${cliOffReg.stderr}`);
      assert.equal(JSON.parse(cliOffReg.stdout).passed, true);
    }

    // R11-ENG-H2, R11-ENG-H1, R11-ENG-L9: scoped Mode S waivers, explicit --config lock rejection, single-file ignores
    {
      const r11Ad = join(scratch, "r11-ad");
      mkdirSync(join(r11Ad, ".git"), { recursive: true });
      mkdirSync(join(r11Ad, "packages/web/.dsaf"), { recursive: true });
      mkdirSync(join(r11Ad, "packages/web/src"), { recursive: true });
      writeFileSync(join(r11Ad, "package.json"), JSON.stringify({ name: "root", workspaces: ["packages/*"] }));
      writeFileSync(join(r11Ad, "packages/web/package.json"), JSON.stringify({ name: "@acme/web", exports: "./src/index.ts" }));
      writeFileSync(join(r11Ad, "packages/web/registry.json"), JSON.stringify({ items: [] }));
      writeFileSync(join(r11Ad, "packages/web/src/Page.tsx"), "export function Page(){ return <button>Hi</button>; }\n");
      writeFileSync(
        join(r11Ad, "packages/web/dsaf.config.json"),
        JSON.stringify({ profile: "strict", allowFloorWaivers: true, locked: ["profile"] })
      );
      writeFileSync(
        join(r11Ad, "packages/web/.dsaf/waivers.json"),
        JSON.stringify({
          waivers: [{
            rule: "dsaf/registry-schema-invalid",
            files: ["registry.json"],
            owner: "team-ui",
            approvedBy: "lead",
            expires: new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10), // a Floor waiver ends within 365 days
            reason: "Approved legacy Mode S registry exception",
          }],
        })
      );
      const scopedAdRes = spawnSync(process.execPath, [fileURLToPath(ADOPTION_MODULE_URL), r11Ad, "--scope", "packages/web", "--json"], { encoding: "utf8" });
      assert.equal(scopedAdRes.status, 0, `R11-ENG-H2: scoped Mode S waiver should pass: ${scopedAdRes.stdout}\n${scopedAdRes.stderr}`);
      assert.equal(JSON.parse(scopedAdRes.stdout).waivedFindings.length >= 1, true, "R11-ENG-H2: scoped registry waiver must be applied");

      writeFileSync(join(r11Ad, "lax.json"), JSON.stringify({ profile: "wcag22-aa" }));
      const lockAdRes = spawnSync(process.execPath, [fileURLToPath(ADOPTION_MODULE_URL), r11Ad, "--scope", "packages/web", "--config", join(r11Ad, "lax.json"), "--json"], { encoding: "utf8" });
      assert.equal(lockAdRes.status, 2, "R11-ENG-H1: explicit --config must not bypass locked package config");

      writeFileSync(join(r11Ad, "dsaf.config.json"), JSON.stringify({ ignores: ["packages/web/src/**"] }));
      const ignSingleAd = scanAdoption(join(r11Ad, "packages/web/src/Page.tsx"), { config: loadConfig(r11Ad) });
      assert.equal(ignSingleAd.filesScanned.consumerFiles, 0, "R11-ENG-L9: single-file scanAdoption must honor config.ignores");
      assert.equal(ignSingleAd.filesScanned.total, 0, "R11-ENG-L9: ignored single file must not be counted in filesScanned.total");

      // R14-ENG-M1: single-file scanAdoption must match central file+snippetHash and glob waivers cleanly
      const r14SingleDir = join(scratch, "r14-ad-single");
      mkdirSync(join(r14SingleDir, ".git"), { recursive: true });
      mkdirSync(join(r14SingleDir, "src"), { recursive: true });
      mkdirSync(join(r14SingleDir, ".dsaf"), { recursive: true });
      writeFileSync(join(r14SingleDir, "package.json"), JSON.stringify({ name: "app", dependencies: { "@acme/ui": "1.0.0" } }));
      writeFileSync(join(r14SingleDir, ".dsaf/rules.json"), JSON.stringify({ deprecatedProps: { Button: [{ prop: "legacy", replacement: "variant" }] } }));
      const r14SingleFile = join(r14SingleDir, "src/Single.tsx");
      const r14BadLine = "export const Single = () => <Button legacy />;";
      writeFileSync(r14SingleFile, `import { Button } from "@acme/ui";\n${r14BadLine}\n`);
      const r14PreScan = scanAdoption(r14SingleFile);
      assert.equal(r14PreScan.findings.some((f) => f.ruleId === "dsaf/deprecated-prop-used"), true, "R14-ENG-M1: fixture must emit deprecated-prop-used");
      const r14Hash = waiverSnippetHash(r14BadLine);
      writeFileSync(
        join(r14SingleDir, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            { rule: "dsaf/deprecated-prop-used", file: "src/Single.tsx", snippetHash: r14Hash, owner: "ui", reason: "Waive deprecated prop via snippetHash on single file target" },
          ],
        })
      );
      const r14WaivedHash = scanAdoption(r14SingleFile, { applyGatePolicy: true, waivers: loadWaivers(r14SingleDir) });
      assert.equal(r14WaivedHash.findings.some((f) => f.ruleId === "dsaf/deprecated-prop-used"), false, "R14-ENG-M1: single-file scanAdoption must apply central file+snippetHash waiver");
      assert.equal(r14WaivedHash.waivedFindings.length, 1, "R14-ENG-M1: file+snippetHash waiver must appear in waivedFindings");
      writeFileSync(
        join(r14SingleDir, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            { rule: "dsaf/deprecated-prop-used", files: ["src/*.tsx"], owner: "ui", reason: "Waive deprecated prop via src/*.tsx glob on single file target" },
          ],
        })
      );
      const r14WaivedGlob = scanAdoption(r14SingleFile, { applyGatePolicy: true, waivers: loadWaivers(r14SingleDir) });
      assert.equal(r14WaivedGlob.findings.some((f) => f.ruleId === "dsaf/deprecated-prop-used"), false, "R14-ENG-M1: single-file scanAdoption must apply central src/*.tsx glob waiver");

      // R16-ENG-L1: defaultProfile applies when profile & config.profile omitted, and is overridden by config.profile & profile
      const r16ProfDir = join(scratch, "r16-default-profile");
      mkdirSync(join(r16ProfDir, "src/components"), { recursive: true });
      writeFileSync(join(r16ProfDir, "package.json"), JSON.stringify({ name: "app", dependencies: { "@acme/ui": "1.0.0" } }));
      writeFileSync(join(r16ProfDir, "src/components/index.ts"), '"use client";\nexport * from "./A";\nexport * from "./B";\n');
      const r16DefWcag = scanAdoption(r16ProfDir, { mode: "S", applyGatePolicy: true, defaultProfile: "wcag22-aa" });
      const r16RscDef = r16DefWcag.findings.find((f) => f.ruleId === "dsaf/rsc-barrel-use-client");
      assert.equal(r16RscDef?.tier, "reflex", "R16-ENG-L1: defaultProfile='wcag22-aa' must demote design-system rule");
      const r16CfgDs = scanAdoption(r16ProfDir, { mode: "S", applyGatePolicy: true, defaultProfile: "wcag22-aa", config: { profile: "design-system" } });
      const r16RscCfg = r16CfgDs.findings.find((f) => f.ruleId === "dsaf/rsc-barrel-use-client");
      assert.equal(r16RscCfg?.tier, "floor", "R16-ENG-L1: config.profile must override defaultProfile");
      const r16ExplicitStrict = scanAdoption(r16ProfDir, { mode: "S", applyGatePolicy: true, defaultProfile: "wcag22-aa", config: { profile: "wcag21-aa" }, profile: "design-system" });
      const r16RscExp = r16ExplicitStrict.findings.find((f) => f.ruleId === "dsaf/rsc-barrel-use-client");
      assert.equal(r16RscExp?.tier, "floor", "R16-ENG-L1: explicit profile must override config.profile and defaultProfile");

      // R17-SEC-L1: validateRegistryJson checks symlink target size via statSync, not lstatSync link length
      const r17RegDir = join(scratch, "r17-reg-sym");
      mkdirSync(join(r17RegDir, "data"), { recursive: true });
      const bigTarget = join(r17RegDir, "data/huge-reg.json");
      writeFileSync(bigTarget, `{"items":[${'"a",'.repeat(600_000)}"z"]}`);
      if (trySymlink(bigTarget, join(r17RegDir, "registry.json"), "file")) {
        const regRes = validateRegistryJson(r17RegDir);
        assert.equal(regRes.valid, false, "R17-SEC-L1: oversized symlinked registry.json inside repo must fail validation");
        assert.ok(
          (regRes.errors || []).some((e) => /2 MB/i.test(e)),
          `R17-SEC-L1: expected 2 MB size error, got ${JSON.stringify(regRes.errors)}`
        );
      }

      // R20-ENG-M2: stale dsaf-ignore dsaf/deprecated-prop-used reported when reportUnusedIgnores=true and suppressed by rule "off"
      const r20StaleDir = join(scratch, "r20-stale-deprecated-ignore");
      mkdirSync(join(r20StaleDir, "src"), { recursive: true });
      writeFileSync(join(r20StaleDir, "package.json"), JSON.stringify({ name: "app", dependencies: { "@acme/ui": "^1.0.0" } }));
      writeFileSync(join(r20StaleDir, "src/Clean.tsx"), "// dsaf-ignore dsaf/deprecated-prop-used -- legacy prop\nexport const Clean = () => <div />;\n");
      const r20Stale = scanAdoption(r20StaleDir, { reportUnusedIgnores: true });
      assert.equal(
        r20Stale.findings.some((f) => f.ruleId === "dsaf/unused-ignore" && f.targetRuleId === "dsaf/deprecated-prop-used"),
        true,
        "R20-ENG-M2: stale deprecated-prop-used ignore must emit dsaf/unused-ignore"
      );
      assert.equal((r20Stale.unusedIgnores || []).length, 1, "R20-ENG-M2: unusedIgnores list populated when reportUnusedIgnores=true");
      const r20StaleOff = scanAdoption(r20StaleDir, { reportUnusedIgnores: true, config: { rules: { "dsaf/unused-ignore": "off" } } });
      assert.equal(r20StaleOff.findings.some((f) => f.ruleId === "dsaf/unused-ignore"), false, "R20-ENG-M2: config.rules 'off' must suppress unused-ignore");
      assert.equal((r20StaleOff.unusedIgnores || []).length, 0, "R20-ENG-M2: config.rules 'off' clears unusedIgnores");

      // R21-ENG-M1 & R21-ENG-L3: central waiver meta-findings obey policy gating, and malformed ignore emits even without deprecated findings
      const r21AdpDir = join(scratch, "r21-central-waiver-policy");
      mkdirSync(join(r21AdpDir, ".dsaf"), { recursive: true });
      mkdirSync(join(r21AdpDir, "src"), { recursive: true });
      writeFileSync(join(r21AdpDir, "package.json"), JSON.stringify({ name: "app", dependencies: { "@acme/ui": "^1.0.0" } }));
      writeFileSync(join(r21AdpDir, ".dsaf/rules.json"), JSON.stringify({ deprecatedProps: { Button: ["legacyKind"] } }));
      writeFileSync(
        join(r21AdpDir, "src/Btn.tsx"),
        'import { Button } from "@acme/ui";\nexport const Btn = () => <Button legacyKind="primary">Hi</Button>;\n'
      );
      writeFileSync(
        join(r21AdpDir, "src/CleanMal.tsx"),
        "// dsaf-ignore dsaf/no-such-rule -- typo\nexport const CleanMal = () => <div />;\n"
      );
      writeFileSync(
        join(r21AdpDir, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            { rule: "dsaf/deprecated-prop-used", files: ["src/Btn.tsx"], owner: "eng", reason: "Attempt floor waiver" },
            { rule: "dsaf/deprecated-prop-used", files: ["src/CleanMal.tsx"], owner: "eng", reason: "Expired waiver", expires: "2020-01-01" },
          ],
        })
      );
      const r21LoadedWaivers = loadWaivers(r21AdpDir);
      const r21Base = scanAdoption(r21AdpDir, {
        applyGatePolicy: true,
        waivers: r21LoadedWaivers,
        config: { rules: { "dsaf/deprecated-prop-used": "error" } },
      });
      assert.equal(
        r21Base.findings.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"),
        true,
        "R21-ENG-M1: baseline central floor waiver in adoption must emit dsaf/floor-waiver-rejected"
      );
      assert.equal(
        r21Base.findings.some((f) => f.ruleId === "dsaf/waiver-expired"),
        true,
        "R21-ENG-M1: baseline expired central waiver in adoption must emit dsaf/waiver-expired"
      );
      assert.equal(
        r21Base.findings.some((f) => f.ruleId === "dsaf/waiver-malformed"),
        true,
        "R21-ENG-L3: malformed dsaf-ignore must emit dsaf/waiver-malformed even without reportUnusedIgnores or deprecated findings in that file"
      );
      const r21GatedOff = scanAdoption(r21AdpDir, {
        applyGatePolicy: true,
        waivers: r21LoadedWaivers,
        config: { rules: { "dsaf/deprecated-prop-used": "error", "dsaf/floor-waiver-rejected": "off", "dsaf/waiver-expired": "off" } },
      });
      assert.equal(
        r21GatedOff.findings.some((f) => f.ruleId === "dsaf/floor-waiver-rejected" || f.ruleId === "dsaf/waiver-expired"),
        false,
        "R21-ENG-M1: config rules 'off' must suppress central waiver meta-findings in adoption"
      );

      // R19-SEC-L1: oversized > 2 MB .dsaf/rules.json must throw cleanly without unbounded read
      const r19RulesDir = join(scratch, "r19-huge-rules");
      mkdirSync(join(r19RulesDir, ".dsaf"), { recursive: true });
      writeFileSync(join(r19RulesDir, ".dsaf/rules.json"), `{"componentSources":[${'"x",'.repeat(600_000)}"z"]}`);
      assert.throws(
        () => scanAdoption(r19RulesDir),
        /2 MB/i,
        "R19-SEC-L1: > 2 MB .dsaf/rules.json must throw 2 MB safety limit error"
      );
    }

    runWrapperSelfTest(scratch, { renderAdoptionMarkdown, scanAdoption });
    runMonorepoAliasSelfTest(scratch, { scanAdoption });
    runHardeningR1SelfTest(scratch, {
      ADOPTION_MODULE_URL,
      auditModeSEngineeringDiscipline,
      collectWorkspaceFiles,
      extractStringLiteralsFromExpr,
      renderAdoptionMarkdown,
      rendersAsComponent,
      safeReal,
      scanAdoption,
    });

    console.log(
      `ADOPTION_SELF_TEST_PASSED (v${ADOPTION_VERSION} React/TSX + Vue/Svelte + overrides/deprecatedProps + Mode S storyCoverage + wrapper-aware indirect adoption)`
    );
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Round 1 hardening regression + clean control tests for S-13..S-16, S-64..S-69, S-95, and C-04. */
function runHardeningR1SelfTest(scratch, {
  ADOPTION_MODULE_URL,
  auditModeSEngineeringDiscipline,
  collectWorkspaceFiles,
  extractStringLiteralsFromExpr,
  renderAdoptionMarkdown,
  rendersAsComponent,
  safeReal,
  scanAdoption,
}) {
  const write = (root, rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  const selfScript = fileURLToPath(ADOPTION_MODULE_URL);

  // S-13: O(N^2) ReDoS in wrapperFindDefinitions (`export {`) and extractRuntimeSpecifiers (`import {` / `export {`)
  {
    const redosDir = join(scratch, "r1-s13-redos");
    write(redosDir, "package.json", JSON.stringify({ name: "redos-app", private: true, dependencies: { react: "^19.0.0", "@acme/ds": "^1.0.0" } }));
    write(redosDir, "src/pages/App.tsx", `import { Button } from "@acme/ds";\n${"export {\n".repeat(30_000)}export const App = () => <Button />;\n`);
    write(redosDir, "src/components/Wrap.tsx", `import { Button } from "@acme/ds";\nconst MyWrap = (p: any) => <Button {...p} />;\nexport { MyWrap };\n`);
    write(redosDir, "src/pages/UseWrap.tsx", `import { MyWrap } from "../components/Wrap";\nexport const UseWrap = () => <MyWrap />;\n`);
    write(redosDir, "src/index.ts", `${"import { ".repeat(30_000)}\n${"export { ".repeat(30_000)}\nexport const ok = 1;\n`);
    const t0 = performance.now();
    const res = scanAdoption(redosDir);
    assert.ok(performance.now() - t0 < budgetMs(2500), "S-13: 30k unclosed `export {` must scan linearly in <2500ms");
    assert.equal(res.dsInstances, 2, "S-13: valid component usage after unclosed exports still detected");
    assert.equal(res.indirect.wrappers.some((w) => w.name === "MyWrap" && w.instances === 1), true, "S-13 control: valid `export { MyWrap }` still resolves");
    const t1 = performance.now();
    auditModeSEngineeringDiscipline(redosDir, { mode: "S" });
    assert.ok(performance.now() - t1 < budgetMs(2500), "S-13: 30k unclosed `import {` / `export {` must scan linearly in <2500ms");
  }

  // S-14: dsaf/rsc-barrel-use-client gate bypass via blank lines / indented comments
  {
    const rscDir = join(scratch, "r1-s14-rsc");
    write(rscDir, "package.json", JSON.stringify({ name: "@acme/rsc", exports: "./src/index.ts" }));
    write(
      rscDir,
      "src/index.ts",
      '// Header\n\n  // Exports\n  "use client";\nexport { Button } from "./Button";\nexport { Card } from "./Card";\n'
    );
    const badRsc = auditModeSEngineeringDiscipline(rscDir, { mode: "S" });
    assert.equal(badRsc.rscBarrelViolations.length, 1, "S-14: blank line + indented comment before 'use client' must trigger dsaf/rsc-barrel-use-client");
    assert.equal(badRsc.passed, false);

    // Clean control: commented-out directive must NOT trigger
    write(
      rscDir,
      "src/index.ts",
      '// Header\n\n  // "use client";\nexport { Button } from "./Button";\nexport { Card } from "./Card";\n'
    );
    const cleanRsc = auditModeSEngineeringDiscipline(rscDir, { mode: "S" });
    assert.equal(cleanRsc.rscBarrelViolations.length, 0, "S-14 control: commented 'use client' must not trigger");
    assert.equal(cleanRsc.passed, true);
  }

  // S-15: Unhandled TypeError on package.json keywords containing `{ toString: "x" }`
  {
    const kwDir = join(scratch, "r1-s15-keywords");
    write(kwDir, "package.json", JSON.stringify({ name: "kw-app", exports: "./src/index.ts", keywords: [{ toString: "x" }] }));
    write(kwDir, "src/App.tsx", 'export const App = () => <button type="button">Hi</button>;\n');
    const kwRes = scanAdoption(kwDir);
    assert.equal(kwRes.rawHtmlInstances, 1, "S-15: non-string keywords must not crash scanAdoption");
    assert.equal(kwRes.storyCoverage.applicable, false, "S-15: crafted object keyword must not classify package as DS library");

    // Clean control: mixed bad + valid DS keyword still detects DS library package
    write(kwDir, "package.json", JSON.stringify({ name: "kw-ds", exports: "./src/index.ts", keywords: [{ toString: "x" }, "design-system"] }));
    const kwDsRes = scanAdoption(kwDir);
    assert.equal(kwDsRes.storyCoverage.applicable, true, "S-15 control: string DS keyword alongside bad item still flags storyCoverage.applicable");
  }

  // S-16: Single-file non-git scanAdoption honors .dsaf/rules.json and inline config.ignores
  {
    const sgDir = join(scratch, "r1-s16-single-nongit");
    write(sgDir, ".dsaf/rules.json", JSON.stringify({ deprecatedProps: { Button: ["legacyProp"] } }));
    const singleFile = join(sgDir, "App.tsx");
    write(
      sgDir,
      "App.tsx",
      'import { Button } from "@acme/ui";\nexport const App = () => <Button legacyProp>Go</Button>;\n'
    );
    const sgRep = scanAdoption(singleFile, { mode: "C" });
    assert.equal(sgRep.deprecatedPropHits, 1, "S-16: non-git single-file scanAdoption must load .dsaf/rules.json");
    assert.deepEqual(sgRep.rulesConfig.filesLoaded, [".dsaf/rules.json"]);
    const sgIgn = scanAdoption(singleFile, { mode: "C", config: { ignores: ["App.tsx"] } });
    assert.equal(sgIgn.filesScanned.consumerFiles, 0, "S-16: non-git single-file scanAdoption must honor inline config.ignores");
    // Clean control: non-matching ignore still scans file
    const sgCtrl = scanAdoption(singleFile, { mode: "C", config: { ignores: ["Other.tsx"] } });
    assert.equal(sgCtrl.filesScanned.consumerFiles, 1, "S-16 control: non-matching ignore scans single file");
    assert.equal(sgCtrl.deprecatedPropHits, 1);
  }

  // S-64: Symlinked workspace root + extensionless & .js/.jsx -> .ts/.tsx resolution in resolveImportToRelPath
  {
    const realRoot = join(scratch, "r1-s64-real");
    const linkRoot = join(scratch, "r1-s64-link");
    const outsideDir = join(scratch, "r1-s64-outside");
    write(outsideDir, "Steal.tsx", 'export const Steal = () => <div />;\n');
    write(realRoot, "package.json", JSON.stringify({ name: "monorepo-root", private: true }));
    write(realRoot, "src/design-system/Btn.tsx", 'export function Btn() { return <button />; }\n');
    write(realRoot, "src/design-system/Input.tsx", 'export function Input() { return <input />; }\n');
    write(
      realRoot,
      "src/pages/Home.tsx",
      'import { Btn } from "../design-system/Btn";\nimport { Input } from "../design-system/Input.js";\nexport const Home = () => <><Btn /><Input /></>;\n'
    );
    write(realRoot, "packages/ui/package.json", JSON.stringify({ name: "@acme/ui-pkg", exports: "./src/index.ts", keywords: ["design-system"] }));
    write(realRoot, "packages/ui/src/WidgetImpl.tsx", 'export function MyWidget() { return <button />; }\n');
    write(realRoot, "packages/ui/src/TagImpl.tsx", 'export function MiniTag() { return <span />; }\n');
    write(realRoot, "packages/ui/src/index.ts", 'export { MyWidget } from "./WidgetImpl";\nexport { MiniTag } from "./TagImpl.jsx";\n');
    write(
      realRoot,
      "packages/ui/src/AllWidgets.stories.tsx",
      'import { MyWidget, MiniTag } from "./index.js";\nexport default { title: "All" };\n'
    );
    const symCreated = trySymlink(resolve(realRoot), linkRoot, "dir");
    const targetRoot = symCreated ? linkRoot : realRoot;
    const symRep = scanAdoption(targetRoot);
    assert.equal(symRep.dsInstances, 2, "S-64: extensionless + .js ESM relative DS imports resolve under symlinked root");
    assert.equal(symRep.storyCoveragePct, 100, "S-64: Mode S barrel & story .js imports resolve under symlinked root");
    assert.deepEqual(symRep.missingStories, []);
    // Clean control: escaping symlink import is rejected
    if (symCreated) {
      write(realRoot, "src/pages/Escape.tsx", 'import { Steal } from "../../r1-s64-outside/Steal";\nexport const Escape = () => <Steal />;\n');
      const escRep = scanAdoption(linkRoot);
      assert.equal(escRep.dsInstances, 2, "S-64 control: outside relative path must remain uncounted");
    }
  }

  // S-65: Leading UTF-8 BOM (\uFEFF) must not drop line-1 imports/exports and preserves 1:1 lines
  {
    const bomDir = join(scratch, "r1-s65-bom");
    write(bomDir, "package.json", `\uFEFF${JSON.stringify({ name: "@acme/bom", exports: "./src/index.ts", dependencies: { "@acme/ui": "^1.0.0" } })}`);
    write(bomDir, ".dsaf/rules.json", `\uFEFF${JSON.stringify({ deprecatedProps: { Button: ["legacy"] } })}`);
    write(bomDir, "src/Wrap.tsx", '\uFEFFimport { Button } from "@acme/ui";\nexport const BomWrap = (p: any) => <Button {...p} />;\n');
    write(
      bomDir,
      "src/App.tsx",
      '\uFEFFimport { Button } from "@acme/ui";\nimport { BomWrap } from "./Wrap";\nexport const App = () => <><Button legacy /><BomWrap /></>;\n'
    );
    write(bomDir, "src/index.ts", '\uFEFF"use client";\nexport { A } from "./A";\nexport { B } from "./B";\n');
    const bomRep = scanAdoption(bomDir, { mode: "S" });
    assert.equal(bomRep.dsInstances, 2, "S-65: BOM before line-1 import must still count DS usage");
    assert.equal(bomRep.propCensus.deprecatedPropDetails[0]?.line, 3, "S-65: BOM stripping preserves 1:1 line numbers");
    assert.equal(bomRep.indirect.wrappers.some((w) => w.name === "BomWrap" && w.instances === 1), true, "S-65: BOM on wrapper file still resolves");
    assert.equal(bomRep.engineeringDiscipline.rscBarrelViolations.length, 1, "S-65: BOM before 'use client' barrel still fires Floor violation");

    // Clean control: without BOM produces matching adoption/wrapper counts
    write(bomDir, "src/App.tsx", 'import { Button } from "@acme/ui";\nimport { BomWrap } from "./Wrap";\nexport const App = () => <><Button legacy /><BomWrap /></>;\n');
    const noBomRep = scanAdoption(bomDir, { mode: "S" });
    assert.equal(noBomRep.dsInstances, 2);
    assert.equal(noBomRep.propCensus.deprecatedPropDetails[0]?.line, 3);
  }

  // S-66: export { type X } from "optional-peer" must not emit false dsaf/optional-peer-leak
  {
    const peerDir = join(scratch, "r1-s66-export-type");
    write(
      peerDir,
      "package.json",
      JSON.stringify({
        name: "@acme/charts",
        main: "src/index.ts",
        peerDependencies: { recharts: "^2.12.0" },
        peerDependenciesMeta: { recharts: { optional: true } },
      })
    );
    write(
      peerDir,
      "src/index.ts",
      'export { type LineProps } from "recharts";\nexport {\n  type TooltipProps,\n  type LegendProps,\n} from "recharts";\n'
    );
    const typeOnlyOut = auditModeSEngineeringDiscipline(peerDir, { mode: "S" });
    assert.equal(typeOnlyOut.optionalPeerLeaks.length, 0, "S-66: export { type X } from optional peer must not leak");

    // Triggering control: mixed type + value specifier DOES leak
    write(peerDir, "src/index.ts", 'export { type LineProps, LineChart } from "recharts";\n');
    const mixedOut = auditModeSEngineeringDiscipline(peerDir, { mode: "S" });
    assert.equal(mixedOut.optionalPeerLeaks.length, 1, "S-66 control: export { type X, Value } must still flag optional-peer-leak");
  }

  // S-67: export { Button as default } from "./Impl" + barrel default/namespace imports
  {
    const defBarrelDir = join(scratch, "r1-s67-default-barrel");
    write(defBarrelDir, "package.json", JSON.stringify({ name: "def-root", private: true, dependencies: { "@acme/ui": "^1.0.0" } }));
    write(defBarrelDir, "packages/ui/package.json", JSON.stringify({ name: "@acme/def-ui", exports: "./src/index.ts", keywords: ["design-system"], devDependencies: { storybook: "^8.0.0" } }));
    write(defBarrelDir, "packages/ui/src/Impl.tsx", 'export function MyWidget() { return <button />; }\n');
    write(defBarrelDir, "packages/ui/src/index.ts", 'export { MyWidget as default } from "./Impl";\n');
    // Uncovered control -> 0%
    const missingDef = scanAdoption(defBarrelDir);
    assert.equal(missingDef.storyCoveragePct, 0, "S-67 control: uncovered default barrel re-export starts at 0%");
    assert.deepEqual(missingDef.missingStories, ["MyWidget"]);
    // Default import in story (different local name and non-matching story filename)
    write(defBarrelDir, "packages/ui/src/AllWidgets.stories.tsx", 'import CustomWidget from "./index";\nexport default { title: "All" };\n');
    const coveredDef = scanAdoption(defBarrelDir);
    assert.equal(coveredDef.storyCoveragePct, 100, "S-67: default import from barrel resolves export { MyWidget as default }");
    assert.deepEqual(coveredDef.missingStories, []);
    // Namespace import in story
    write(defBarrelDir, "packages/ui/src/AllWidgets.stories.tsx", 'import * as Widgets from "./index";\nexport default { title: "All" };\n');
    const coveredNs = scanAdoption(defBarrelDir);
    assert.equal(coveredNs.storyCoveragePct, 100, "S-67: namespace import from barrel resolves barrelExportTargets");
    // Wrapper default re-export resolution
    write(defBarrelDir, "src/wrappers/WrapImpl.tsx", 'import { Button } from "@acme/ui";\nexport function MyWrap(p: any) { return <Button {...p} />; }\n');
    write(defBarrelDir, "src/wrappers/index.ts", 'export { MyWrap as default } from "./WrapImpl";\n');
    write(defBarrelDir, "src/pages/Home.tsx", 'import W from "../wrappers";\nexport const Home = () => <W />;\n');
    const wrapDef = scanAdoption(defBarrelDir);
    assert.deepEqual(
      wrapDef.indirect.wrappers.map((w) => [w.name, w.component, w.instances]),
      [["MyWrap", "Button", 1]],
      "S-67: wrapper collector resolves export { MyWrap as default } from barrel"
    );
  }

  // S-68: vendored, trustVendoredMarkers, gateVendored, --gate-vendored + locked gateVendored parity
  {
    const vendDir = join(scratch, "r1-s68-vendored");
    write(vendDir, "package.json", JSON.stringify({ name: "vend-ws", private: true, workspaces: ["packages/*", "apps/*"] }));
    write(vendDir, "packages/ui/package.json", JSON.stringify({ name: "@acme/ui", exports: "./src/gen/index.ts", keywords: ["design-system"] }));
    write(vendDir, "tokens.json", JSON.stringify({ color: { brand: { $value: "#1d4ed8", $type: "color" } } }));
    write(vendDir, ".dsaf/rules.json", JSON.stringify({ deprecatedProps: { Button: ["legacyProp"] } }));
    write(vendDir, "packages/ui/src/Button.tsx", 'export function Button() { return <button />; }\n');
    write(vendDir, "packages/ui/src/Button.stories.tsx", 'import { Button } from "./Button";\nexport default { component: Button };\n');
    write(vendDir, "packages/ui/src/Input.tsx", 'export function Input() { return <input />; }\n');
    write(vendDir, "packages/ui/src/Input.stories.tsx", 'import { Input } from "./Input";\nexport default { component: Input };\n');
    write(
      vendDir,
      "apps/web/src/gen/Marked.tsx",
      '// @generated\nimport { Button } from "../../../../packages/ui/src/Button";\nexport const Marked = () => <Button legacyProp />;\n'
    );
    write(
      vendDir,
      "packages/ui/src/gen/index.ts",
      '// Code generated by tool. DO NOT EDIT.\n"use client";\nexport { Button } from "../Button";\nexport { Input } from "../Input";\n'
    );
    write(
      vendDir,
      "apps/web/src/Authored.tsx",
      'import { Button } from "../../../packages/ui/src/Button";\nexport const Authored = () => <Button legacyProp />;\n'
    );

    const defPol = scanAdoption(vendDir, { applyGatePolicy: true });
    assert.equal(defPol.mode, "S");
    assert.equal(defPol.filesScanned.vendoredCount, 2, "S-68: detects both @generated and code-generated files");
    assert.equal(defPol.filesScanned.vendoredFindingsCount, 1, "S-68: marker lowers Reflex finding only by default");
    assert.equal(defPol.passed, false, "S-68: Floor finding in marked file stays at Floor without trustVendoredMarkers");
    assert.equal(
      defPol.findings.find((f) => f.file === "apps/web/src/gen/Marked.tsx")?.demotedBy,
      "vendored:@generated",
      "S-68: Reflex finding demotes with vendored:@generated"
    );
    assert.equal(
      defPol.findings.find((f) => f.file === "apps/web/src/Authored.tsx")?.tier,
      "reflex",
      "S-68 control: non-vendored file keeps Reflex tier"
    );
    assert.match(renderAdoptionMarkdown(defPol), /\*\*Vendored files:\*\* 2 file\(s\)/);

    const trusted = scanAdoption(vendDir, { applyGatePolicy: true, config: { trustVendoredMarkers: true } });
    assert.equal(trusted.passed, true, "S-68: trustVendoredMarkers moves Floor finding in marked file to Finish");
    assert.equal(trusted.filesScanned.vendoredFindingsCount, 2);

    const globbed = scanAdoption(vendDir, { applyGatePolicy: true, config: { vendored: ["packages/ui/src/gen/**", "apps/web/src/gen/**"] } });
    assert.equal(globbed.passed, true, "S-68: config.vendored glob moves Floor + Reflex in vendored globs to Finish");
    assert.equal(globbed.findings.find((f) => f.file === "packages/ui/src/gen/index.ts")?.demotedBy, "vendored:config");

    const gatedApi = scanAdoption(vendDir, { applyGatePolicy: true, gateVendored: true, config: { trustVendoredMarkers: true } });
    assert.equal(gatedApi.filesScanned.vendoredCount, undefined, "S-68: gateVendored skips vendored demotion");
    assert.equal(gatedApi.passed, false);

    assert.throws(
      () => scanAdoption(vendDir, { applyGatePolicy: true, gateVendored: true, config: { gateVendored: false, locked: ["gateVendored"] } }),
      /gateVendored/,
      "S-68: locked gateVendored rejects conflicting API option"
    );

    const lockedProf = scanAdoption(vendDir, {
      applyGatePolicy: true,
      config: { trustVendoredMarkers: true, profile: "design-system", locked: ["profile"] },
    });
    assert.equal(lockedProf.passed, false, "S-68: locked profile holds Floor finding unless trustVendoredMarkers is also locked");
    assert.equal(lockedProf.filesScanned.vendored.find((v) => v.path === "packages/ui/src/gen/index.ts")?.heldByLock, 1);

    const lockedBoth = scanAdoption(vendDir, {
      applyGatePolicy: true,
      config: { trustVendoredMarkers: true, profile: "design-system", locked: ["profile", "trustVendoredMarkers"] },
    });
    assert.equal(lockedBoth.passed, true, "S-68: locking both profile and trustVendoredMarkers allows marker to demote Floor finding");

    // CLI --gate-vendored and lock rejection
    write(vendDir, "dsaf.config.json", JSON.stringify({ trustVendoredMarkers: true, profile: "design-system" }));
    const cliDefault = spawnSync(process.execPath, [selfScript, vendDir, "--json"], { encoding: "utf8" });
    assert.equal(cliDefault.status, 0, `S-68 CLI default should pass with trustVendoredMarkers: ${cliDefault.stderr}`);
    assert.equal(JSON.parse(cliDefault.stdout).filesScanned.vendoredCount, 2);

    const cliGated = spawnSync(process.execPath, [selfScript, vendDir, "--gate-vendored", "--json"], { encoding: "utf8" });
    assert.equal(cliGated.status, 1, `S-68 CLI --gate-vendored must gate Floor finding and exit 1: ${cliGated.stdout}`);
    assert.equal(JSON.parse(cliGated.stdout).filesScanned.vendoredCount, undefined);

    write(vendDir, "dsaf.config.json", JSON.stringify({ gateVendored: false, locked: ["gateVendored"] }));
    const cliLocked = spawnSync(process.execPath, [selfScript, vendDir, "--gate-vendored", "--json"], { encoding: "utf8" });
    assert.equal(cliLocked.status, 2, "S-68 CLI --gate-vendored must exit 2 when locked to false");
    assert.match(cliLocked.stderr, /--gate-vendored conflicts/);
  }

  // S-69: bg-[rgb(255, 0, 0)] detection, border-[2px] length exclusion, and Vue :style="{}" exclusion
  {
    const twVueDir = join(scratch, "r1-s69-tw-vue");
    write(twVueDir, "package.json", JSON.stringify({ name: "tw-vue-app", dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } }));
    write(
      twVueDir,
      "src/ReactCases.tsx",
      [
        'import { Button } from "@acme/ui";',
        'export function ReactCases() {',
        '  return (',
        '    <div>',
        '      <Button className="bg-[rgb(255, 0, 0)]">RgbBg</Button>',
        '      <Button className="border-[rgb(0, 128, 255)]">RgbBorder</Button>',
        '      <Button className="border-[2px] border-t-[0.5rem] border-[length:var(--bw)]">BorderWidthOnly</Button>',
        '    </div>',
        '  );',
        '}',
      ].join("\n") + "\n"
    );
    write(
      twVueDir,
      "src/VueCases.vue",
      [
        '<script setup lang="ts">',
        'import { DsButton } from "@acme/ui";',
        '</script>',
        '<template>',
        '  <DsButton :style="{}">EmptyBind</DsButton>',
        '  <DsButton v-bind:style="{   }">EmptyVBind</DsButton>',
        '  <DsButton :style="{ color: \'red\' }">RealOverride</DsButton>',
        '</template>',
      ].join("\n") + "\n"
    );
    const s69Rep = scanAdoption(twVueDir);
    assert.equal(s69Rep.classNameColorSpacingOverrides, 2, "S-69: bg-[rgb(...)] and border-[rgb(...)] flagged; border-[2px] / border-t-[0.5rem] / border-[length:...] ignored");
    assert.equal(s69Rep.inlineStyleOverrides, 1, "S-69: Vue :style='{}' and v-bind:style='{   }' ignored; non-empty :style counted");
  }

  // S-95: CLI stderr escapes control/ANSI bytes on positional, flag value, and missing target errors
  {
    const esc = String.fromCharCode(27);
    const lf = String.fromCharCode(10);
    const evilVal = `bad${lf}::error::INJ${esc}[31m`;
    const rPos = spawnSync(process.execPath, [selfScript, scratch, evilVal], { encoding: "utf8" });
    assert.equal(rPos.status, 2);
    assert.ok(!rPos.stderr.includes(esc) && !rPos.stderr.includes("::error::INJ\n"), `S-95: extra positional stderr must escape ctl: ${rPos.stderr}`);
    assert.ok(rPos.stderr.includes("\\x1b[31m") && rPos.stderr.includes("\\x0a::error::INJ"), "S-95: escaped bytes visible");

    const rFlag = spawnSync(process.execPath, [selfScript, scratch, "--scope", `--${evilVal}`], { encoding: "utf8" });
    assert.equal(rFlag.status, 2);
    assert.ok(!rFlag.stderr.includes(esc), "S-95: invalid flag value stderr must escape ctl");

    const rMiss = spawnSync(process.execPath, [selfScript, join(scratch, `missing${esc}[31m`)], { encoding: "utf8" });
    assert.equal(rMiss.status, 2);
    assert.ok(!rMiss.stderr.includes(esc), "S-95: missing target stderr must escape ctl");
  }

  // C-04: syncCustomRules runs before loadWaivers so central waivers for custom/* rules work in CLI
  {
    const c04Dir = join(scratch, "r1-c04-custom-waiver");
    write(
      c04Dir,
      "dsaf.config.json",
      JSON.stringify({
        customRules: [
          {
            id: "custom/no-ml",
            level: "warn",
            message: "Do not use margin-left",
            declaration: { property: "margin-left" },
          },
        ],
      })
    );
    write(
      c04Dir,
      ".dsaf/waivers.json",
      JSON.stringify({
        waivers: [
          {
            rule: "custom/no-ml",
            files: ["src/**"],
            owner: "ui-team",
            reason: "Legacy inline style migration scheduled in Q2",
          },
        ],
      })
    );
    write(c04Dir, "package.json", JSON.stringify({ name: "c04-app", dependencies: { "@acme/ui": "^1.0.0" } }));
    write(c04Dir, "src/App.tsx", 'import { Button } from "@acme/ui";\nexport const App = () => <Button>Hi</Button>;\n');
    const c04Cli = spawnSync(process.execPath, [selfScript, c04Dir, "--json"], { encoding: "utf8" });
    assert.equal(c04Cli.status, 0, `C-04: CLI with custom/* central waiver must succeed: ${c04Cli.stderr}`);
    assert.equal(JSON.parse(c04Cli.stdout).passed, true);

    // Clean negative control: unknown custom/* rule NOT in config still fails with exit 2
    write(
      c04Dir,
      ".dsaf/waivers.json",
      JSON.stringify({
        waivers: [
          {
            rule: "custom/undeclared-rule",
            files: ["src/**"],
            owner: "ui-team",
            reason: "Should fail because custom rule is not configured",
          },
        ],
      })
    );
    const c04Bad = spawnSync(process.execPath, [selfScript, c04Dir, "--json"], { encoding: "utf8" });
    assert.equal(c04Bad.status, 2, "C-04 control: undeclared custom/* rule in waivers.json must still exit 2");
    assert.match(c04Bad.stderr, /unknown rule id/);
  }

  // Round 3 Audit Fixes: S3-04, S3-11, S3-14
  {
    const toUtf16BeBom = (str) => {
      const le = Buffer.from(str, "utf16le");
      le.swap16();
      return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
    };

    // S3-04: --scope under symlinked root preserves config.vendored and ignores (git + scoped non-git)
    const s304GitReal = join(scratch, "r3-s304-git-real");
    const s304GitLink = join(scratch, "r3-s304-git-link");
    mkdirSync(join(s304GitReal, ".git"), { recursive: true });
    write(
      s304GitReal,
      "dsaf.config.json",
      JSON.stringify({ vendored: ["apps/web/src/VendorByConfig.tsx"], ignores: ["apps/web/src/Ignored.tsx"] })
    );
    write(s304GitReal, ".dsaf/rules.json", JSON.stringify({ deprecatedProps: { Button: ["oldProp"] } }));
    write(s304GitReal, "package.json", JSON.stringify({ name: "s304-monorepo", private: true, workspaces: ["apps/*"] }));
    write(s304GitReal, "apps/web/package.json", JSON.stringify({ name: "@acme/web", dependencies: { "@acme/ui": "^1.0.0" } }));
    write(
      s304GitReal,
      "apps/web/src/VendorByConfig.tsx",
      'import { Button } from "@acme/ui";\nexport const Vendor = () => <Button oldProp="x" />;\n'
    );
    write(
      s304GitReal,
      "apps/web/src/Active.tsx",
      'import { Button } from "@acme/ui";\nexport const Active = () => <Button oldProp="x" />;\n'
    );
    write(
      s304GitReal,
      "apps/web/src/Ignored.tsx",
      'import { Button } from "@acme/ui";\nexport const Ignored = () => <Button oldProp="x" />;\n'
    );
    if (trySymlink(resolve(s304GitReal), s304GitLink, "dir")) {
      const s304Cli = spawnSync(process.execPath, [selfScript, s304GitLink, "--scope", "apps/web", "--json"], { encoding: "utf8" });
      assert.equal(s304Cli.status, 0, `S3-04: CLI --scope under symlinked git root must succeed: ${s304Cli.stderr}`);
      const s304Json = JSON.parse(s304Cli.stdout);
      assert.equal(s304Json.filesScanned.consumerFiles, 2, "S3-04: ignores must skip Ignored.tsx under symlinked root + --scope");
      assert.equal(s304Json.filesScanned.vendored?.length, 1, "S3-04: vendored entry must be reported under symlinked root + --scope");
      assert.equal(s304Json.filesScanned.vendored?.[0]?.marker, "config");
      const vendF = s304Json.findings.find((f) => f.file === "src/VendorByConfig.tsx");
      const activeF = s304Json.findings.find((f) => f.file === "src/Active.tsx");
      assert.equal(vendF?.tier, "finish");
      assert.equal(vendF?.demotedBy, "vendored:config");
      assert.equal(activeF?.tier, "reflex", "S3-04 control: non-vendored Active.tsx remains reflex");
    }

    // S3-11: UTF-16 LE/BE BOM source, .dsaf/rules.json, and registry.json decoding
    const s311Dir = join(scratch, "r3-s311-utf16");
    write(s311Dir, "package.json", JSON.stringify({ name: "@acme/ds", exports: "./src/index.ts", keywords: ["design-system"], workspaces: ["apps/*"] }));
    write(
      s311Dir,
      ".dsaf/rules.json",
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(JSON.stringify({ deprecatedProps: { Button: ["oldProp"] } }), "utf16le")])
    );
    write(
      s311Dir,
      "registry.json",
      Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from(JSON.stringify({ name: "acme-ui", items: [{ name: "button", type: "registry:ui", files: ["src/Button.tsx"] }] }), "utf16le"),
      ])
    );
    write(s311Dir, "src/Button.tsx", "export const Button = (p: any) => <button {...p} />;\n");
    write(s311Dir, "src/Input.tsx", "export const Input = (p: any) => <input {...p} />;\n");
    write(
      s311Dir,
      "src/index.ts",
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('"use client";\nexport * from "./Button";\nexport * from "./Input";\n', "utf16le")])
    );
    write(s311Dir, "apps/web/package.json", JSON.stringify({ name: "@acme/web", dependencies: { "@acme/ds": "*" } }));
    write(
      s311Dir,
      "apps/web/src/App16.tsx",
      toUtf16BeBom('import { Button } from "@acme/ds";\nexport const App16 = () => <><Button oldProp="z" /><button>raw</button></>;\n')
    );
    const s311Rep = scanAdoption(s311Dir, { mode: "S" });
    assert.equal(s311Rep.dsInstances, 1, "S3-11: UTF-16 BE BOM TSX component usage must be counted");
    assert.equal(s311Rep.rawHtmlInstances, 1, "S3-11: UTF-16 BE BOM raw HTML must be counted");
    assert.equal(s311Rep.deprecatedPropHits, 1, "S3-11: UTF-16 LE BOM .dsaf/rules.json deprecatedProp must match");
    assert.equal(s311Rep.engineeringDiscipline.registry.present, true);
    assert.equal(s311Rep.engineeringDiscipline.registry.valid, true, "S3-11: UTF-16 LE BOM registry.json must validate");
    assert.equal(s311Rep.engineeringDiscipline.rscBarrelViolations.length, 1, "S3-11: UTF-16 LE BOM RSC barrel must be flagged");

    write(s311Dir, "registry.json", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"name":""}', "utf16le")]));
    const s311BadReg = scanAdoption(s311Dir, { mode: "S" });
    assert.equal(s311BadReg.engineeringDiscipline.registry.valid, false, "S3-11 control: invalid UTF-16 registry.json must still fail validation");

    // S3-14: gatedWaived must receive applyVendoredDemotion without corrupting filesScanned.vendored[].findings
    const s314Dir = join(scratch, "r3-s314-waived-vendored");
    write(s314Dir, ".dsaf/rules.json", JSON.stringify({ deprecatedProps: { Button: ["oldProp"] } }));
    write(s314Dir, "package.json", JSON.stringify({ name: "s314-app", dependencies: { "@acme/ui": "^1.0.0" } }));
    write(
      s314Dir,
      "src/Gen.tsx",
      [
        "/* @generated */",
        'import { Button } from "@acme/ui";',
        "export const Gen = () => (",
        "  <>",
        "    {/* dsaf-ignore dsaf/deprecated-prop-used -- legacy generated */}",
        '    <Button oldProp="y" />',
        "  </>",
        ");",
        "",
      ].join("\n")
    );
    const s314Rep = scanAdoption(s314Dir, { applyGatePolicy: true });
    assert.equal(s314Rep.waivedFindings.length, 1);
    assert.equal(s314Rep.waivedFindings[0].tier, "finish", "S3-14: waived finding in @generated file must demote to finish");
    assert.equal(s314Rep.waivedFindings[0].demotedBy, "vendored:@generated");
    assert.equal(s314Rep.filesScanned.vendored?.[0]?.findings, 0, "S3-14 control: filesScanned.vendored[].findings counts only active demotions");
  }

  // Round 4 Audit Fixes: S4-10, S4-18
  {
    const r4Dir = join(scratch, "r4-adp-fixes");

    // S4-10: CLI loadWaivers merges customRules across root dsaf.config.json, scoped local config, and --config
    const s410Dir = join(r4Dir, "s410-custom-waiver");
    mkdirSync(join(s410Dir, ".git"), { recursive: true });
    write(
      s410Dir,
      "dsaf.config.json",
      JSON.stringify({
        customRules: [
          {
            id: "custom/no-ml",
            message: "Use logical margin-inline-start.",
            level: "warn",
            declaration: { property: "margin-left" },
          },
        ],
      })
    );
    write(
      s410Dir,
      ".dsaf/waivers.json",
      JSON.stringify({
        waivers: [
          {
            rule: "custom/no-ml",
            files: ["apps/web/**"],
            owner: "ui-team",
            reason: "Migrating directional margins in Q3",
          },
        ],
      })
    );
    write(s410Dir, "package.json", JSON.stringify({ name: "s410-mono", private: true, workspaces: ["apps/*"] }));
    write(s410Dir, "apps/web/package.json", JSON.stringify({ name: "@acme/web", dependencies: { "@acme/ui": "^1.0.0" } }));
    write(s410Dir, "apps/web/dsaf.config.json", JSON.stringify({ ignores: ["dist/**"] }));
    write(s410Dir, "apps/web/src/App.tsx", 'import { Button } from "@acme/ui";\nexport const App = () => <Button>Ok</Button>;\n');
    const altCfg = join(r4Dir, "s410-alt.json");
    writeFileSync(altCfg, JSON.stringify({ ignores: ["dist/**"] }));

    const s410ScopeCli = spawnSync(process.execPath, [selfScript, s410Dir, "--scope", "apps/web", "--json"], { encoding: "utf8" });
    assert.equal(s410ScopeCli.status, 0, `S4-10: --scope hitting local config without customRules must not reject root custom/* waiver: ${s410ScopeCli.stderr}`);
    assert.equal(JSON.parse(s410ScopeCli.stdout).passed, true);

    const s410AltCli = spawnSync(process.execPath, [selfScript, s410Dir, "--config", altCfg, "--json"], { encoding: "utf8" });
    assert.equal(s410AltCli.status, 0, `S4-10: --config omitting customRules must not reject root custom/* waiver: ${s410AltCli.stderr}`);
    assert.equal(JSON.parse(s410AltCli.stdout).passed, true);

    // Clean negative control: truly undeclared custom/* rule still fails with exit 2
    write(
      s410Dir,
      ".dsaf/waivers.json",
      JSON.stringify({
        waivers: [
          {
            rule: "custom/not-defined-anywhere",
            files: ["apps/web/**"],
            owner: "ui-team",
            reason: "Must fail validation",
          },
        ],
      })
    );
    const s410BadCli = spawnSync(process.execPath, [selfScript, s410Dir, "--scope", "apps/web", "--json"], { encoding: "utf8" });
    assert.equal(s410BadCli.status, 2, "S4-10 control: undeclared custom/* waiver must still exit 2");
    assert.match(s410BadCli.stderr, /unknown rule id/);

    // S4-18: central waivers on vendored findings decrement filesScanned.vendored[].findings & vendoredFindingsCount
    const s418Dir = join(r4Dir, "s418-central-vendored");
    write(s418Dir, ".dsaf/rules.json", JSON.stringify({ deprecatedProps: { Button: ["oldProp"] } }));
    write(s418Dir, "package.json", JSON.stringify({ name: "s418-app", dependencies: { "@acme/ui": "^1.0.0" } }));
    write(
      s418Dir,
      "src/thirdparty/Legacy.tsx",
      '// @generated\nimport { Button } from "@acme/ui";\nexport const Legacy = () => <Button oldProp="x" />;\n'
    );
    write(
      s418Dir,
      ".dsaf/waivers.json",
      JSON.stringify({
        waivers: [
          {
            rule: "dsaf/deprecated-prop-used",
            files: ["src/thirdparty/**"],
            owner: "ui-team",
            reason: "Generated legacy wrapper awaiting upgrade",
          },
        ],
      })
    );
    const s418Cli = spawnSync(process.execPath, [selfScript, s418Dir, "--json"], { encoding: "utf8" });
    assert.equal(s418Cli.status, 0, `S4-18 CLI failed: ${s418Cli.stderr}`);
    const s418Json = JSON.parse(s418Cli.stdout);
    assert.equal(s418Json.findings.length, 0);
    assert.equal(s418Json.waivedFindings.length, 1);
    assert.equal(s418Json.waivedFindings[0].demotedBy, "vendored:@generated");
    assert.equal(s418Json.filesScanned.vendoredCount, 1);
    assert.equal(s418Json.filesScanned.vendoredFindingsCount, 0, "S4-18: centrally waived vendored finding must not count in vendoredFindingsCount");
    assert.equal(s418Json.filesScanned.vendored[0].findings, 0, "S4-18: centrally waived vendored finding must not count in vendored[].findings");

    const s418Unwaived = scanAdoption(s418Dir, { applyGatePolicy: true });
    assert.equal(s418Unwaived.filesScanned.vendoredFindingsCount, 1, "S4-18 control: unwaived vendored finding still counts in vendoredFindingsCount");
    assert.equal(s418Unwaived.filesScanned.vendored[0].findings, 1);
  }

  // Round 5 Audit Fixes: S5-03, S5-10
  {
    const r5Dir = join(scratch, "r5-adp-fixes");
    const toUtf16LeBom = (str) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(str, "utf16le")]);

    // S5-03: direct sub-package or single-file target with local dsaf.config.json inherits ancestor customRules for root waivers
    const s503Mono = join(r5Dir, "s503-mono");
    mkdirSync(join(s503Mono, ".git"), { recursive: true });
    write(
      s503Mono,
      "dsaf.config.json",
      JSON.stringify({
        customRules: [
          {
            id: "custom/no-ml",
            message: "Use logical margin-inline-start.",
            level: "warn",
            declaration: { property: "margin-left" },
          },
        ],
      })
    );
    write(
      s503Mono,
      ".dsaf/waivers.json",
      JSON.stringify({
        waivers: [
          {
            rule: "custom/no-ml",
            files: ["apps/web/**"],
            owner: "ui-team",
            reason: "Migrating directional margins in Q3",
          },
        ],
      })
    );
    write(s503Mono, "package.json", JSON.stringify({ name: "s503-mono", private: true, workspaces: ["apps/*"] }));
    write(s503Mono, "apps/web/package.json", JSON.stringify({ name: "@acme/web", dependencies: { "@acme/ui": "^1.0.0" } }));
    write(s503Mono, "apps/web/dsaf.config.json", JSON.stringify({ ignores: ["dist/**"] }));
    write(s503Mono, "apps/web/src/App.tsx", 'import { Button } from "@acme/ui";\nexport const App = () => <Button>Ok</Button>;\n');

    const s503PkgCli = spawnSync(process.execPath, [selfScript, join(s503Mono, "apps/web"), "--json"], { encoding: "utf8" });
    assert.equal(s503PkgCli.status, 0, `S5-03: direct sub-package target must merge ancestor customRules for waivers: ${s503PkgCli.stderr}`);
    assert.equal(JSON.parse(s503PkgCli.stdout).passed, true);

    const s503FileCli = spawnSync(process.execPath, [selfScript, join(s503Mono, "apps/web/src/App.tsx"), "--json"], { encoding: "utf8" });
    assert.equal(s503FileCli.status, 0, `S5-03: direct sub-package file target must merge ancestor customRules for waivers: ${s503FileCli.stderr}`);
    assert.equal(JSON.parse(s503FileCli.stdout).passed, true);

    // Clean negative control: undeclared custom/* waiver still fails exit 2 when targeting sub-package directly
    write(
      s503Mono,
      ".dsaf/waivers.json",
      JSON.stringify({
        waivers: [
          {
            rule: "custom/not-defined-anywhere",
            files: ["apps/web/**"],
            owner: "ui-team",
            reason: "Must fail validation",
          },
        ],
      })
    );
    const s503BadCli = spawnSync(process.execPath, [selfScript, join(s503Mono, "apps/web"), "--json"], { encoding: "utf8" });
    assert.equal(s503BadCli.status, 2, "S5-03 control: undeclared custom/* waiver must still exit 2");
    assert.match(s503BadCli.stderr, /unknown rule id/);

    // S5-10: applyCentralWaivers matches snippetHash on UTF-16 source files
    const s510Dir = join(r5Dir, "s510-utf16-waiver");
    write(s510Dir, ".dsaf/rules.json", JSON.stringify({ deprecatedProps: { Button: ["oldProp"] } }));
    write(s510Dir, "package.json", JSON.stringify({ name: "s510-app", dependencies: { "@acme/ui": "^1.0.0" } }));
    const propLine = 'export const App = () => <Button oldProp="x" />;';
    write(s510Dir, "src/App.tsx", toUtf16LeBom(`import { Button } from "@acme/ui";\n${propLine}\n`));
    write(
      s510Dir,
      ".dsaf/waivers.json",
      JSON.stringify({
        waivers: [
          {
            rule: "dsaf/deprecated-prop-used",
            file: "src/App.tsx",
            snippetHash: waiverSnippetHash(propLine),
            owner: "ui-team",
            reason: "Legacy UTF-16 component pending prop migration",
          },
        ],
      })
    );
    const s510Waivers = loadWaivers(s510Dir);
    const s510Direct = scanAdoption(s510Dir, { applyGatePolicy: true, waivers: s510Waivers });
    assert.equal(s510Direct.findings.length, 0, "S5-10: UTF-16 TSX finding must waive cleanly via snippetHash");
    assert.equal(s510Direct.waivedFindings.length, 1);
    const s510Cached = scanAdoption(s510Dir, { applyGatePolicy: true, waivers: s510Waivers, readText: (p) => readFileSync(p, "utf8") });
    assert.equal(s510Cached.findings.length, 0, "S5-10: UTF-16 TSX must waive even when pipeline readText reads UTF-8");
    assert.equal(s510Cached.waivedFindings.length, 1);

    write(
      s510Dir,
      ".dsaf/waivers.json",
      JSON.stringify({
        waivers: [
          {
            rule: "dsaf/deprecated-prop-used",
            file: "src/App.tsx",
            snippetHash: waiverSnippetHash('export const App = () => <Button oldProp="other" />;'),
            owner: "ui-team",
            reason: "Mismatched line hash must not waive UTF-16 finding",
          },
        ],
      })
    );
    const s510Bad = scanAdoption(s510Dir, { applyGatePolicy: true, waivers: loadWaivers(s510Dir) });
    assert.equal(s510Bad.findings.length, 1, "S5-10 control: mismatched snippetHash leaves UTF-16 finding active");
    assert.equal(s510Bad.waivedFindings.length, 0);

    // S6-03: audit-adoption.mjs imports collectWaiverCustomRules from ./ci-report.mjs and normalizes rule IDs
    const adpSrc = readFileSync(selfScript, "utf8");
    assert.match(adpSrc, /\bcollectWaiverCustomRules\b/, "S6-03: audit-adoption.mjs must use shared collectWaiverCustomRules");
    assert.equal(/\baddCustomRulesFrom\b/.test(adpSrc), false, "S6-03: duplicate local addCustomRulesFrom removed");
    write(
      s503Mono,
      "dsaf.config.json",
      JSON.stringify({ customRules: [{ id: "custom/no-ml", message: "Logical margin.", level: "warn", declaration: { property: "margin-left" } }] })
    );
    write(
      s503Mono,
      ".dsaf/waivers.json",
      JSON.stringify({ waivers: [{ rule: "CUSTOM/NO-ML", files: ["apps/web/**"], owner: "ui-team", reason: "Case-insensitive custom rule id" }] })
    );
    const s603Cli = spawnSync(process.execPath, [selfScript, join(s503Mono, "apps/web"), "--json"], { encoding: "utf8" });
    assert.equal(s603Cli.status, 0, `S6-03: shared collectWaiverCustomRules must allow ancestor customRules waiver: ${s603Cli.stderr}`);
  }

  // Round 8 Audit Fixes: S8-16 (Vue :class / v-bind:class expr extraction), S8-17 (binary search blocked spans), S8-27 (TS arrow type annotations)
  {
    // S8-16: Vue :class / v-bind:class string literal overrides + clean control
    const s816Dir = join(scratch, "r8-s816-vue-class");
    write(s816Dir, "package.json", JSON.stringify({ name: "vue-class-app", dependencies: { vue: "^3.4.0", "@acme/ui": "^1.0.0" } }));
    write(
      s816Dir,
      "src/Panel.vue",
      `<script setup lang="ts">\nimport { DsButton } from "@acme/ui";\nconst active = true;\n</script>\n<template>\n  <DsButton :class="['p-4', 'bg-red-500']" v-bind:class="['mt-2', active && 'text-blue-600']">Go</DsButton>\n</template>\n`
    );
    const s816Hit = scanAdoption(s816Dir);
    assert.equal(s816Hit.dsInstances, 1);
    assert.equal(
      s816Hit.classNameColorSpacingOverrides,
      1,
      `S8-16: Vue :class & v-bind:class must count tag override: ${JSON.stringify(s816Hit.propCensus)}`
    );
    assert.deepEqual(
      s816Hit.propCensus.overrideDetails[0]?.tokens,
      ["p-4", "bg-red-500", "mt-2", "text-blue-600"],
      `S8-16: Vue :class & v-bind:class must extract all 4 color/spacing tokens: ${JSON.stringify(s816Hit.propCensus)}`
    );

    const s816CleanDir = join(scratch, "r8-s816-vue-clean");
    write(s816CleanDir, "package.json", JSON.stringify({ name: "vue-class-clean", dependencies: { vue: "^3.4.0", "@acme/ui": "^1.0.0" } }));
    write(
      s816CleanDir,
      "src/Panel.vue",
      `<script setup lang="ts">\nimport { DsButton } from "@acme/ui";\nconst active = true;\n</script>\n<template>\n  <DsButton :class="['font-semibold', active && 'uppercase']">Go</DsButton>\n</template>\n`
    );
    const s816Clean = scanAdoption(s816CleanDir);
    assert.equal(s816Clean.classNameColorSpacingOverrides, 0, "S8-16 control: non-color/spacing Vue :class utilities remain clean");

    // S8-17: O(N log N) binary-search blocked spans at N=16000 multiline template literals (<5000ms)
    const s817Dir = join(scratch, "r8-s817-perf");
    write(s817Dir, "package.json", JSON.stringify({ name: "s817-perf", keywords: ["design-system"], dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } }));
    const tplBlocks = Array.from({ length: 16000 }, (_, i) => `const s${i} = \`\nexport const C = () => null;\n\`;`).join("\n");
    write(
      s817Dir,
      "src/components/PerfComp.tsx",
      `import { DsButton } from "@acme/ui";\n${tplBlocks}\nexport const PerfComp = () => <DsButton />;\n`
    );
    const t817 = performance.now();
    const s817Rep = scanAdoption(s817Dir, { maxFileBytes: 5_000_000 });
    const ms817 = performance.now() - t817;
    assert.deepEqual(s817Rep.missingStories, ["PerfComp"], "S8-17: template-literal fake exports must stay blocked while real PerfComp exports");
    assert.ok(ms817 < budgetMs(5000), `S8-17: N=16000 multiline template literals must finish in <5000ms (got ${ms817.toFixed(1)}ms)`);

    // S8-27: TS arrow & generic type annotations in export const / wrapper definitions
    const s827WrapDir = join(scratch, "r8-s827-ts-wrap");
    write(s827WrapDir, "package.json", JSON.stringify({ name: "s827-app", dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } }));
    write(
      s827WrapDir,
      "src/wrappers/Wrap.tsx",
      [
        'import { DsButton, DsCard } from "@acme/ui";',
        "export const WrapBtn: (p: any) => JSX.Element = (p) => <DsButton {...p} />;",
        "export const WrapCard: React.FC<{ label?: string; onTap?: () => void }> = (p) => <DsCard {...p} />;",
        "",
      ].join("\n")
    );
    write(
      s827WrapDir,
      "src/pages/App.tsx",
      'import { WrapBtn, WrapCard } from "../wrappers/Wrap";\nexport const App = () => <><WrapBtn /><WrapCard /></>;\n'
    );
    const s827WrapRep = scanAdoption(s827WrapDir);
    assert.ok(
      s827WrapRep.indirect.wrappers.some((w) => w.name === "WrapBtn" && w.component === "DsButton" && w.instances === 1),
      `S8-27: WrapBtn with TS arrow type annotation must be detected as DS wrapper: ${JSON.stringify(s827WrapRep.indirect)}`
    );
    assert.ok(
      s827WrapRep.indirect.wrappers.some((w) => w.name === "WrapCard" && w.component === "DsCard" && w.instances === 1),
      `S8-27: WrapCard with generic FC type annotation must be detected as DS wrapper: ${JSON.stringify(s827WrapRep.indirect)}`
    );

    const s827LibDir = join(scratch, "r8-s827-ts-lib");
    write(s827LibDir, "package.json", JSON.stringify({ name: "@acme/s827-ui", keywords: ["design-system"], dependencies: { react: "^19.0.0" } }));
    write(
      s827LibDir,
      "src/components/Wrap.tsx",
      [
        "export const WrapBtn: (p: any) => JSX.Element = (p) => <button {...p} />;",
        "export const WrapCard: React.FC<{ label?: string; onTap?: () => void }> = (p) => <section {...p} />;",
        "export const WrapToken = cva('base');",
        "",
      ].join("\n")
    );
    const s827LibRep = scanAdoption(s827LibDir, { mode: "S" });
    const s827Exported = s827LibRep.storyCoverage.components.map((c) => c.name);
    assert.ok(s827Exported.includes("WrapBtn"), `S8-27: Mode S exports must include WrapBtn: ${JSON.stringify(s827Exported)}`);
    assert.ok(s827Exported.includes("WrapCard"), `S8-27: Mode S exports must include WrapCard: ${JSON.stringify(s827Exported)}`);
    assert.equal(s827Exported.includes("WrapToken"), false, "S8-27 control: cva() initializer still excluded");
  }

  // Round 10 Audit Fixes: S10-01 (iterative extractStringLiteralsFromExpr), S10-02 (O(N) wrapperMatchDelim / wrapperTopLevelReturns), S10-15 (Mode S class index)
  {
    // S10-01: depth-6000 nested `${`...`}` in extractStringLiteralsFromExpr + Vue :class (<= 5000ms) + normal controls
    const depth6000 = 6000;
    const expr6000 = "`a ${".repeat(depth6000) + "'p-4 bg-red-500'" + "}`".repeat(depth6000);
    const t01a = performance.now();
    const lits6000 = extractStringLiteralsFromExpr(expr6000);
    const ms01a = performance.now() - t01a;
    assert.ok(ms01a <= budgetMs(5000), `S10-01: direct depth-6000 extractStringLiteralsFromExpr must finish in <= 5000ms (got ${ms01a.toFixed(1)}ms)`);
    assert.ok(lits6000.includes("p-4 bg-red-500"), "S10-01: direct depth-6000 must extract inner literal");

    const vueDeepDir = join(scratch, "r10-s1001-vue");
    write(vueDeepDir, "package.json", JSON.stringify({ name: "s1001-vue", dependencies: { vue: "^3.4.0", "@acme/ui": "^1.0.0" } }));
    write(
      vueDeepDir,
      "src/Panel.vue",
      `<script setup lang="ts">\nimport { DsButton } from "@acme/ui";\n</script>\n<template>\n  <DsButton :class="${"`${".repeat(depth6000) + "'p-4'" + "}`".repeat(depth6000)}">Go</DsButton>\n</template>\n`
    );
    const t01b = performance.now();
    const s01Vue = scanAdoption(vueDeepDir, { maxFileBytes: 5_000_000 });
    const ms01b = performance.now() - t01b;
    assert.ok(ms01b <= budgetMs(5000), `S10-01: Vue :class depth-6000 must finish in <= 5000ms (got ${ms01b.toFixed(1)}ms)`);
    assert.equal(s01Vue.dsInstances, 1);
    assert.equal(s01Vue.classNameColorSpacingOverrides, 1, "S10-01: Vue :class depth-6000 must detect 'p-4' override");
    assert.deepEqual(s01Vue.propCensus.overrideDetails[0]?.tokens, ["p-4"]);

    const s01CtrlLits = extractStringLiteralsFromExpr("ok ? /skip'quote/.test(s) && 'mt-2' : `lead ${v ? \"bg-blue-600\" : 'text-xs'}` // 'ignored'");
    assert.deepEqual(s01CtrlLits, ["mt-2", "lead ", "bg-blue-600", "text-xs", ""]);
    const tsxCtrlDir = join(scratch, "r10-s1001-tsx-ctrl");
    write(tsxCtrlDir, "package.json", JSON.stringify({ name: "s1001-tsx", dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } }));
    write(
      tsxCtrlDir,
      "src/App.tsx",
      `import { DsButton } from "@acme/ui";\nexport const App = ({ ok }: { ok: boolean }) => (\n  <>\n    <DsButton className={\`base \${ok ? 'bg-red-500' : 'p-2'}\`}>A</DsButton>\n    <DsButton className={\`base \${ok ? 'font-bold' : 'uppercase'}\`}>B</DsButton>\n  </>\n);\n`
    );
    const s01TsxCtrl = scanAdoption(tsxCtrlDir);
    assert.equal(s01TsxCtrl.dsInstances, 2);
    assert.equal(s01TsxCtrl.classNameColorSpacingOverrides, 1, "S10-01 control: TSX dynamic className override detected cleanly");

    // S10-02: n=8000 unclosed `export const A = () => {\n` and `export const A = (\n` perf regressions + balanced nested wrapper control
    const unclosedBraceDir = join(scratch, "r10-s1002-brace");
    write(unclosedBraceDir, "package.json", JSON.stringify({ name: "s1002-brace", dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } }));
    write(
      unclosedBraceDir,
      "src/pages/UnclosedBrace.tsx",
      Array.from({ length: 8000 }, (_, i) => `export const A${i} = () => {\n`).join("")
    );
    const t02a = performance.now();
    const r02Brace = scanAdoption(unclosedBraceDir, { maxFileBytes: 5_000_000 });
    const ms02a = performance.now() - t02a;
    assert.ok(ms02a <= budgetMs(5000), `S10-02: n=8000 unclosed '=> {' must finish in <= 5000ms (got ${ms02a.toFixed(1)}ms)`);
    assert.equal(r02Brace.indirect.wrappers.length, 0);

    const unclosedParenDir = join(scratch, "r10-s1002-paren");
    write(unclosedParenDir, "package.json", JSON.stringify({ name: "s1002-paren", dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } }));
    write(
      unclosedParenDir,
      "src/pages/UnclosedParen.tsx",
      Array.from({ length: 8000 }, (_, i) => `export const A${i} = (\n`).join("")
    );
    const t02b = performance.now();
    const r02Paren = scanAdoption(unclosedParenDir, { maxFileBytes: 5_000_000 });
    const ms02b = performance.now() - t02b;
    assert.ok(ms02b <= budgetMs(5000), `S10-02: n=8000 unclosed '(' must finish in <= 5000ms (got ${ms02b.toFixed(1)}ms)`);
    assert.equal(r02Paren.indirect.wrappers.length, 0);

    const nestedBalancedDir = join(scratch, "r10-s1002-nested-ctrl");
    write(nestedBalancedDir, "package.json", JSON.stringify({ name: "s1002-nested", dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } }));
    const nestedHelperDefs = Array.from({ length: 4000 }, (_, i) => `const H${i} = () => { return <span />; };`).join("\n");
    write(
      nestedBalancedDir,
      "src/wrappers/Nested.tsx",
      [
        'import { DsButton, DsCard } from "@acme/ui";',
        "export const DeepWrap = (p: any) => {",
        nestedHelperDefs,
        "  const obj = { render: () => { return <button />; }, re: /}/ };",
        "  if (p.ok) {",
        "    for (const x of [1]) {",
        "      return <DsButton {...p} />;",
        "    }",
        "  }",
        "  return null;",
        "};",
        "export const CardWrap = (p: any) => <DsCard {...p} />;",
        "",
      ].join("\n")
    );
    write(
      nestedBalancedDir,
      "src/pages/App.tsx",
      'import { DeepWrap, CardWrap } from "../wrappers/Nested";\nexport const App = () => <><DeepWrap ok /><CardWrap /></>;\n'
    );
    const t02c = performance.now();
    const r02Nested = scanAdoption(nestedBalancedDir, { maxFileBytes: 5_000_000 });
    const ms02c = performance.now() - t02c;
    assert.ok(ms02c <= budgetMs(5000), `S10-02 control: 4000 nested balanced wrappers must finish in <= 5000ms (got ${ms02c.toFixed(1)}ms)`);
    assert.ok(
      r02Nested.indirect.wrappers.some((w) => w.name === "DeepWrap" && w.component === "DsButton" && w.instances === 1),
      `S10-02 control: DeepWrap must classify as DsButton wrapper ignoring inner returns/regex: ${JSON.stringify(r02Nested.indirect.wrappers)}`
    );
    assert.ok(
      r02Nested.indirect.wrappers.some((w) => w.name === "CardWrap" && w.component === "DsCard" && w.instances === 1),
      `S10-02 control: CardWrap must classify as DsCard wrapper: ${JSON.stringify(r02Nested.indirect.wrappers)}`
    );

    // S10-15: Mode S file with 16k components runs in O(N) (<= 5000ms) + class-component control
    const s1015Dir = join(scratch, "r10-s1015-16k");
    write(s1015Dir, "package.json", JSON.stringify({ name: "@acme/s1015-ui", keywords: ["design-system"], dependencies: { react: "^19.0.0" } }));
    const sixteenK = Array.from({ length: 16000 }, (_, i) => `export const Comp${i} = () => <button />;`).join("\n");
    write(
      s1015Dir,
      "src/components/Many.tsx",
      [
        'import React from "react";',
        "export class ClassComp extends React.Component { render() { return <div />; } }",
        "export class ApiHelper { fetch() { return null; } }",
        "export const AuthContext = React.createContext(null);",
        sixteenK,
        "",
      ].join("\n")
    );
    const t15 = performance.now();
    const r15 = scanAdoption(s1015Dir, { mode: "S", maxFileBytes: 5_000_000 });
    const ms15 = performance.now() - t15;
    assert.ok(ms15 <= budgetMs(5000), `S10-15: Mode S 16k components must finish in <= 5000ms (got ${ms15.toFixed(1)}ms)`);
    const expNames15 = new Set(r15.storyCoverage.components.map((c) => c.name));
    assert.equal(expNames15.has("Comp0"), true);
    assert.equal(expNames15.has("Comp15999"), true);
    assert.equal(expNames15.has("ClassComp"), true, "S10-15 control: React.Component subclass counts as component");
    assert.equal(expNames15.has("ApiHelper"), false, "S10-15 control: plain class excluded from components");
    assert.equal(expNames15.has("AuthContext"), false, "S10-15 control: Context excluded from components");
  }

  // Round 11 Audit Fixes: S11-16 (openTags in class index + balanced generic <>), S11-17 (switch case/default + fn return type brace), S11-18 (symlinked ancestor dir in precollectedFiles)
  {
    // S11-16: openTags attribute containing `class Card` & generic class header `GenComp<T extends { a: number }>`
    const s1116Dir = join(scratch, "r11-s1116-class-generic");
    write(s1116Dir, "package.json", JSON.stringify({ name: "@acme/s1116-ui", keywords: ["design-system"], dependencies: { react: "^19.0.0" } }));
    write(
      s1116Dir,
      "src/components/Widgets.tsx",
      [
        'import React from "react";',
        'export const Card = () => <div data-note="class Card">Hello</div>;',
        "export class GenComp<T extends { a: number }> extends React.Component<T> { render() { return <div />; } }",
        "export class GenArrow<T extends (a: string) => { b: number }> extends React.Component<T> { render() { return <div />; } }",
        "export class PlainGen<T extends { a: number }> { helper() { return 1; } }",
        "",
      ].join("\n")
    );
    const r1116 = scanAdoption(s1116Dir, { mode: "S" });
    const names16 = new Set(r1116.storyCoverage.components.map((c) => c.name));
    assert.equal(names16.has("Card"), true, "S11-16: JSX attribute 'class Card' inside openTags must not suppress Card component");
    assert.equal(names16.has("GenComp"), true, "S11-16: generic class extending React.Component<T> with object bound counts as component");
    assert.equal(names16.has("GenArrow"), true, "S11-16: generic class with arrow type bound counts as component");
    assert.equal(names16.has("PlainGen"), false, "S11-16 control: generic class NOT extending component base stays excluded");
    assert.equal(
      rendersAsComponent("GenComp", "export class GenComp<T extends { a: number }> extends React.Component<T> { render() { return null; } }", null),
      true,
      "S11-16: rendersAsComponent fallback skips balanced generic <...>"
    );
    assert.equal(
      rendersAsComponent("PlainGen", "export class PlainGen<T extends { a: number }> { foo() { return 1; } }", null),
      false,
      "S11-16 control: rendersAsComponent fallback excludes non-component generic class"
    );
    const s1116PerfDir = join(scratch, "r11-s1116-perf");
    write(s1116PerfDir, "package.json", JSON.stringify({ name: "@acme/s1116-perf", keywords: ["design-system"], dependencies: { react: "^19.0.0" } }));
    write(
      s1116PerfDir,
      "src/components/Broken.tsx",
      `${Array.from({ length: 8000 }, (_, i) => `class Broken${i}< `).join("\n")}\nexport class RealComp extends React.Component { render() { return <div />; } }\n`
    );
    const t16 = performance.now();
    const r16Perf = scanAdoption(s1116PerfDir, { mode: "S", maxFileBytes: 5_000_000 });
    assert.ok(performance.now() - t16 < budgetMs(5000), "S11-16 perf: 8k unclosed class generics must finish <= 5000ms");
    assert.equal(r16Perf.storyCoverage.components.some((c) => c.name === "RealComp"), true);

    // S11-17: wrapperTopLevelReturns switch case/default block + nested function `: { ... }` return type annotation
    const s1117Dir = join(scratch, "r11-s1117-wrappers");
    write(s1117Dir, "package.json", JSON.stringify({ name: "s1117-app", dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } }));
    write(
      s1117Dir,
      "src/wrappers/Wrap.tsx",
      [
        'import { DsButton } from "@acme/ui";',
        "export function WrapSwitch(p: { k: string }) {",
        "  switch (p.k) {",
        '    case "a": { return <DsButton variant="primary" />; }',
        "    default: { return <DsButton variant=\"secondary\" />; }",
        "  }",
        "}",
        "export function WrapSwitchTernary(p: { k: string; ok: boolean }) {",
        "  switch (p.k) {",
        '    case "a":',
        "      const obj = p.ok ? { x: 1 } : { render: () => <button /> };",
        "      return <DsButton />;",
        "  }",
        "}",
        "export function WrapFnType() {",
        "  function helper(): { a: number } { return <button />; }",
        "  return <DsButton />;",
        "}",
        "export function RawSwitch(p: { k: string }) {",
        "  switch (p.k) {",
        '    case "a": { return <button />; }',
        "    default: { return <button />; }",
        "  }",
        "}",
        "export function RawFnType() {",
        "  function helper(): { a: number } { return <DsButton />; }",
        "  return <button />;",
        "}",
        "",
      ].join("\n")
    );
    write(
      s1117Dir,
      "src/pages/App.tsx",
      'import { WrapSwitch, WrapSwitchTernary, WrapFnType, RawSwitch, RawFnType } from "../wrappers/Wrap";\nexport const App = () => <><WrapSwitch k="a" /><WrapSwitchTernary k="a" ok /><WrapFnType /><RawSwitch k="a" /><RawFnType /></>;\n'
    );
    const r1117 = scanAdoption(s1117Dir);
    assert.ok(
      r1117.indirect.wrappers.some((w) => w.name === "WrapSwitch" && w.component === "DsButton" && w.instances === 1),
      `S11-17: WrapSwitch switch case/default blocks must classify as DsButton wrapper: ${JSON.stringify(r1117.indirect)}`
    );
    assert.ok(
      r1117.indirect.wrappers.some((w) => w.name === "WrapSwitchTernary" && w.component === "DsButton" && w.instances === 1),
      `S11-17 control: ternary colon inside switch case must still skip obj literal: ${JSON.stringify(r1117.indirect)}`
    );
    assert.ok(
      r1117.indirect.wrappers.some((w) => w.name === "WrapFnType" && w.component === "DsButton" && w.instances === 1),
      `S11-17: nested helper(): { a: number } { ... } must classify body as fn and keep DsButton wrapper: ${JSON.stringify(r1117.indirect)}`
    );
    assert.ok(
      r1117.indirect.rawWrappers.some((w) => w.name === "RawSwitch" && w.element === "button" && w.instances === 1),
      `S11-17 control: RawSwitch must classify as raw wrapper: ${JSON.stringify(r1117.indirect)}`
    );
    assert.ok(
      r1117.indirect.rawWrappers.some((w) => w.name === "RawFnType" && w.element === "button" && w.instances === 1),
      `S11-17 control: RawFnType with nested helper(): { a: number } must classify as raw wrapper: ${JSON.stringify(r1117.indirect)}`
    );

    // S11-18: precollectedFiles with isSymlink: false inside a symlinked ancestor directory still routes to symFiles
    const s1118Dir = join(scratch, "r11-s1118-sym-ancestor");
    const s1118Out = join(scratch, "r11-s1118-outside");
    write(s1118Dir, "src/z-real/Btn.tsx", "export const Btn = () => <button />;\n");
    write(s1118Out, "Leak.tsx", "export const Leak = () => <button />;\n");
    if (trySymlink("z-real", join(s1118Dir, "src/a-link"), "dir")) {
      const scanDir = safeReal(s1118Dir) || s1118Dir;
      const preSym = collectWorkspaceFiles(scanDir, false, {
        precollectedFiles: [
          { abs: join(scanDir, "src/a-link/Btn.tsx"), isSymlink: false },
          { abs: join(scanDir, "src/z-real/Btn.tsx"), isSymlink: false },
        ],
      });
      const walkSym = collectWorkspaceFiles(scanDir, false);
      assert.deepEqual(
        preSym.map((f) => f.rel),
        ["src/z-real/Btn.tsx"],
        `S11-18: symlinked ancestor dir with isSymlink: false must defer to canonical real path: ${JSON.stringify(preSym)}`
      );
      assert.deepEqual(
        preSym.map((f) => f.rel),
        walkSym.map((f) => f.rel),
        "S11-18 control: precollectedFiles matches collectWorkspaceFiles directory walk"
      );
      if (trySymlink(resolve(s1118Out), join(s1118Dir, "src/ext-link"), "dir")) {
        const preEsc = collectWorkspaceFiles(scanDir, false, {
          precollectedFiles: [
            { abs: join(scanDir, "src/ext-link/Leak.tsx"), isSymlink: false },
            { abs: join(scanDir, "src/z-real/Btn.tsx"), isSymlink: false },
          ],
        });
        assert.deepEqual(
          preEsc.map((f) => f.rel),
          ["src/z-real/Btn.tsx"],
          "S11-18 control: escaping symlinked ancestor dir still rejected"
        );
      }
    }
  }

  // Round 12 Audit Fixes: S12-13 (wrapperParseFunctionExpr balanced return-type annotation), S12-14 (buildClassComponentIndex leading generic skip), S12-19 (wrapperTopLevelReturns nested generic/arrow return types), S12-21 (auditModeSEngineeringDiscipline precollectedFiles symlink & realRel skip parity)
  {
    // S12-13: wrapperParseFunctionExpr advances across balanced (), [], {}, <> return annotations
    const s1213Dir = join(scratch, "r12-s1213-ret-types");
    write(s1213Dir, "package.json", JSON.stringify({ name: "s1213-app", dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } }));
    write(
      s1213Dir,
      "src/wrappers/RetTypes.tsx",
      [
        'import { DsButton } from "@acme/ui";',
        "export function FnObjRet(p: any): { a: number } { return <DsButton {...p} />; }",
        "export function FnArrowObjRet(p: any): (x: string) => { a: number } { return <DsButton {...p} />; }",
        "export function FnOverload(p: any): { a: number };",
        "export function FnOverload(p: any): { a: number } { return <DsButton {...p} />; }",
        "export const ArrowFnRet = (p: any): ((x: string) => number) => <DsButton {...p} />;",
        "export const ArrowObjRet = (p: any): { cb: () => void } => <DsButton {...p} />;",
        "export const ArrowGenRet = (p: any): Promise<() => { a: number }> => <DsButton {...p} />;",
        "export function FnCleanRet(p: any): JSX.Element { return <DsButton {...p} />; }",
        "export const ArrowCleanRet = (p: any): JSX.Element => <DsButton {...p} />;",
        "",
      ].join("\n")
    );
    write(
      s1213Dir,
      "src/pages/App.tsx",
      [
        'import { FnObjRet, FnArrowObjRet, FnOverload, ArrowFnRet, ArrowObjRet, ArrowGenRet, FnCleanRet, ArrowCleanRet } from "../wrappers/RetTypes";',
        "export const App = () => (",
        "  <>",
        "    <FnObjRet />",
        "    <FnArrowObjRet />",
        "    <FnOverload />",
        "    <ArrowFnRet />",
        "    <ArrowObjRet />",
        "    <ArrowGenRet />",
        "    <FnCleanRet />",
        "    <ArrowCleanRet />",
        "  </>",
        ");",
        "",
      ].join("\n")
    );
    const r1213 = scanAdoption(s1213Dir);
    for (const wName of ["FnObjRet", "FnArrowObjRet", "FnOverload", "ArrowFnRet", "ArrowObjRet", "ArrowGenRet", "FnCleanRet", "ArrowCleanRet"]) {
      assert.ok(
        r1213.indirect.wrappers.some((w) => w.name === wName && w.component === "DsButton" && w.instances === 1),
        `S12-13: wrapper '${wName}' with complex TS return annotation must be classified as DsButton wrapper: ${JSON.stringify(r1213.indirect)}`
      );
    }

    // S12-14: class <T extends HTMLElement> generic parameter list must NOT be matched as class extends HTMLElement
    const s1214Dir = join(scratch, "r12-s1214-class-generic");
    write(s1214Dir, "package.json", JSON.stringify({ name: "@acme/s1214-ui", keywords: ["design-system"], dependencies: { react: "^19.0.0" } }));
    write(s1214Dir, "src/utils/FocusManager.ts", "export class FocusManager<T extends HTMLElement = HTMLElement> { focus(el: T) { el.focus(); } }\n");
    write(s1214Dir, "src/utils/CompParam.ts", "export class CompParam <T extends React.Component> { take(c: T) { return c; } }\n");
    write(s1214Dir, "src/utils/PlainHelper.ts", "export class PlainHelper<T extends { id: string }> { getId(x: T) { return x.id; } }\n");
    write(
      s1214Dir,
      "src/components/RealGenericWidget.tsx",
      'import React from "react";\nexport class RealGenericWidget<T extends HTMLElement> extends React.Component<T> { render() { return <div />; } }\n'
    );
    const r1214 = scanAdoption(s1214Dir, { mode: "S" });
    assert.deepEqual(
      r1214.storyCoverage.missingStories,
      ["RealGenericWidget"],
      `S12-14: generic non-component classes must not be flagged in storyCoverage: ${JSON.stringify(r1214.storyCoverage)}`
    );
    assert.equal(rendersAsComponent("FocusManager", "export class FocusManager<T extends HTMLElement = HTMLElement> { focus(el: T) {} }", null), false);
    assert.equal(rendersAsComponent("RealGenericWidget", "export class RealGenericWidget<T extends HTMLElement> extends React.Component<T> { render() { return null; } }", null), true);

    // S12-19: wrapperTopLevelReturns skips <...> generics after function [name] and preserves inReturnType across =>
    const s1219Dir = join(scratch, "r12-s1219-nested-fn");
    write(s1219Dir, "package.json", JSON.stringify({ name: "s1219-app", dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } }));
    write(
      s1219Dir,
      "src/wrappers/Helpers.tsx",
      [
        'import { DsButton } from "@acme/ui";',
        "export function WrapGenericHelper() {",
        "  function h<T extends () => void>(x: T): { a: number } { return <button />; }",
        "  return <DsButton />;",
        "}",
        "export function WrapArrowObjHelper() {",
        "  function helper(): () => { a: number } { return <button />; }",
        "  return <DsButton />;",
        "}",
        "export function WrapArrowFnBlockHelper() {",
        "  function helper(): (x: string) => number { return <button />; }",
        "  { return <DsButton />; }",
        "}",
        "export function WrapRecordHelper() {",
        "  function helper(): Record<string, () => { a: number }> { return <button />; }",
        "  return <DsButton />;",
        "}",
        "export function RawArrowObjHelper() {",
        "  function helper(): () => { a: number } { return <DsButton />; }",
        "  return <button />;",
        "}",
        "",
      ].join("\n")
    );
    write(
      s1219Dir,
      "src/pages/App.tsx",
      'import { WrapGenericHelper, WrapArrowObjHelper, WrapArrowFnBlockHelper, WrapRecordHelper, RawArrowObjHelper } from "../wrappers/Helpers";\nexport const App = () => <><WrapGenericHelper /><WrapArrowObjHelper /><WrapArrowFnBlockHelper /><WrapRecordHelper /><RawArrowObjHelper /></>;\n'
    );
    const r1219 = scanAdoption(s1219Dir);
    for (const wName of ["WrapGenericHelper", "WrapArrowObjHelper", "WrapArrowFnBlockHelper", "WrapRecordHelper"]) {
      assert.ok(
        r1219.indirect.wrappers.some((w) => w.name === wName && w.component === "DsButton" && w.instances === 1),
        `S12-19: '${wName}' must ignore inner helper return and classify as DsButton wrapper: ${JSON.stringify(r1219.indirect)}`
      );
    }
    assert.ok(
      r1219.indirect.rawWrappers.some((w) => w.name === "RawArrowObjHelper" && w.element === "button" && w.instances === 1),
      `S12-19 control: 'RawArrowObjHelper' must classify as raw wrapper: ${JSON.stringify(r1219.indirect)}`
    );

    // S12-21: auditModeSEngineeringDiscipline precollectedFiles skips symlinks and checks MODE_S_SKIP_DIRS on realRel
    const s1221Dir = join(scratch, "r12-s1221-modes-sym");
    write(
      s1221Dir,
      "package.json",
      JSON.stringify({
        name: "@acme/s1221-ui",
        keywords: ["design-system"],
        dependencies: { "framer-motion": "^11.0.0", gsap: "^3.12.0" },
        peerDependencies: { zod: "^3.0.0" },
        peerDependenciesMeta: { zod: { optional: true } },
      })
    );
    write(s1221Dir, "dist/Built.ts", 'import { z } from "zod";\nexport const v = z.string();\n');
    write(s1221Dir, "src/ok.ts", "export const ok = 1;\n");
    const s1221Canon = safeReal(s1221Dir) || s1221Dir;
    if (trySymlink("../dist/Built.ts", join(s1221Dir, "src/index.ts"), "file")) {
      const preList = [
        join(s1221Canon, "package.json"),
        join(s1221Canon, "dist/Built.ts"),
        join(s1221Canon, "src/ok.ts"),
        { abs: join(s1221Canon, "src/index.ts"), isSymlink: false },
      ];
      const walkRes = auditModeSEngineeringDiscipline(s1221Dir, { mode: "S" });
      const preRes = auditModeSEngineeringDiscipline(s1221Dir, { mode: "S", precollectedFiles: preList });
      assert.deepEqual(
        preRes.findings.map((f) => f.ruleId),
        walkRes.findings.map((f) => f.ruleId),
        `S12-21: precollectedFiles symlink src/index.ts -> dist/Built.ts must match walk (no optional-peer-leak): ${JSON.stringify(preRes.findings)}`
      );
      assert.equal(preRes.optionalPeerLeaks.length, 0);
    }
    const s1221CtrlDir = join(scratch, "r12-s1221-modes-ctrl");
    write(
      s1221CtrlDir,
      "package.json",
      JSON.stringify({
        name: "@acme/s1221-ctrl",
        peerDependencies: { zod: "^3.0.0" },
        peerDependenciesMeta: { zod: { optional: true } },
      })
    );
    write(s1221CtrlDir, "Build/index.ts", 'import { z } from "zod";\nexport const v = z.string();\n');
    const s1221CtrlCanon = safeReal(s1221CtrlDir) || s1221CtrlDir;
    const walkCtrl = auditModeSEngineeringDiscipline(s1221CtrlDir, { mode: "S" });
    const preCtrl = auditModeSEngineeringDiscipline(s1221CtrlDir, {
      mode: "S",
      precollectedFiles: [join(s1221CtrlCanon, "package.json"), join(s1221CtrlCanon, "Build/index.ts")],
    });
    assert.deepEqual(
      preCtrl.optionalPeerLeaks,
      walkCtrl.optionalPeerLeaks,
      `S12-21 control: non-symlink Build/index.ts must match walk cleanly: ${JSON.stringify({ walkCtrl, preCtrl })}`
    );
    assert.equal(preCtrl.optionalPeerLeaks.length, 1);
  }
}
