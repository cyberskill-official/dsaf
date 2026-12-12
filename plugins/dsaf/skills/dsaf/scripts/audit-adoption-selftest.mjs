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
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadWaivers, waiverSnippetHash } from "./ci-report.mjs";
import { analyzeDirectory } from "./recon.mjs";
import { loadConfig } from "./config.mjs";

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

export function runSelfTest({
  ADOPTION_MODULE_URL,
  ADOPTION_VERSION,
  auditModeSEngineeringDiscipline,
  collectWorkspaceFiles,
  parseScriptImports,
  renderAdoptionMarkdown,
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
    symlinkSync(outsideDir, join(dsProj, "apps/web/src/escaped"));
    const scopedWeb = scanAdoption(dsProj, { scope: "apps/web" });
    assert.equal(scopedWeb.rawHtmlInstances, 0, "Symlink escaping root must be skipped");
    assert.equal(scopedWeb.dsInstances, 1);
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
      assert.ok(Date.now() - t0 < 5000, "adoption globs must execute in linear time without ReDoS");

      // R7-SEC-M3: escaping symlinked registry.json must NEVER be read or parsed
      const regOutside = join(scratch, "r7-reg-outside.json");
      writeFileSync(regOutside, JSON.stringify({ name: "leaked-external-name", items: [] }));
      const regRepo = join(scratch, "r7-reg-repo");
      mkdirSync(regRepo, { recursive: true });
      let regSymOk = true;
      try {
        symlinkSync(regOutside, join(regRepo, "registry.json"));
      } catch {
        regSymOk = false;
      }
      if (regSymOk) {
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
      assert.ok(Date.now() - tBig0 < 5000, "R12-SEC: 180k comment-line file must scan linearly in <5000ms");
      assert.equal(unlimRep.rawHtmlInstances, 1, "R10-ENG-L1: maxFileBytes: 0 must scan files larger than 1MB");

      const tImp0 = performance.now();
      parseScriptImports("import x\n".repeat(20_000), ".tsx", { proseSpans: [], jsStringSpans: [] });
      assert.ok(performance.now() - tImp0 < 2500, "R10-SEC-M8: 20k incomplete imports must scan in <2500ms");
      const r10ModeSLib = join(scratch, "r10-mode-s-imp");
      mkdirSync(join(r10ModeSLib, "src"), { recursive: true });
      writeFileSync(join(r10ModeSLib, "package.json"), JSON.stringify({ name: "@acme/ui", exports: "./src/index.ts" }));
      writeFileSync(join(r10ModeSLib, "src/index.ts"), `${"import x\n".repeat(20_000)}export const ok = 1;\n`);
      const tExp0 = performance.now();
      scanAdoption(r10ModeSLib, { mode: "S" });
      assert.ok(performance.now() - tExp0 < 5000, "R10-SEC-M8: extractRuntimeSpecifiers on 20k unclosed imports must finish in <5000ms");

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
            expires: "2099-01-01",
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
      let regSymMade = false;
      try {
        symlinkSync(bigTarget, join(r17RegDir, "registry.json"));
        regSymMade = true;
      } catch {}
      if (regSymMade) {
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

    console.log(
      `ADOPTION_SELF_TEST_PASSED (v${ADOPTION_VERSION} React/TSX + Vue/Svelte + overrides/deprecatedProps + Mode S storyCoverage + wrapper-aware indirect adoption)`
    );
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
