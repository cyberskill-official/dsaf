/**
 * DSAF guardrail generator self-test suite (`dsaf guardrails --self-test`, `node generate-guardrails.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in generate-guardrails.mjs, so normal guardrails runs never parse this file.
 * `GUARDRAILS_MODULE_URL` is generate-guardrails.mjs's own `import.meta.url`, so every re-spawn below runs that file.
 *
 * What the generated checker counts is the file scan's business: the scan is bundled into it, and its rules are tested
 * by dsaf-hook, ci-report and audit-tokens. This suite checks what is the checker's own:
 *   - testBundler: a bundle is complete or the generation fails.
 *   - testScannerAgreement: bundle, unbundled program and `dsaf hook check` report the same on every fixture and on
 *     tests/guardrails/cases.json, and the counts recorded there hold.
 *   - testChecker: file selection, limits, exit codes, output lines, skipped files, time on hostile input.
 *   - testGenerator: the other generated files, `--plugin`, `--llms-txt`, `--design-md`, and unsafe output paths.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditDesignMd } from "./audit-design-md.mjs";
import { bundleModule } from "./lib/bundle-module.mjs";
import { budgetMs } from "./timing-budget-selftest.mjs";

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPTS, "../..");

function trySymlink(target, linkPath, type = "file", allowBroken = false) {
  const linkType = process.platform === "win32" && type === "dir" ? "junction" : type;
  const resolvedTarget = linkType === "junction" && !isAbsolute(target) ? resolve(dirname(linkPath), target) : target;
  try {
    symlinkSync(resolvedTarget, linkPath, linkType);
    return true;
  } catch (err) {
    if (
      err?.code === "EPERM" ||
      err?.code === "EACCES" ||
      (process.platform === "win32" && allowBroken && err?.code === "ENOENT")
    ) {
      return false;
    }
    throw err;
  }
}

/** Write a directory tree: relative path -> content. Returns the root. */
function tree(root, files) {
  mkdirSync(root, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

/** Run a program with node. Not through `execFileSync`: a passing run's stderr counts too. */
function run(script, args, { cwd, env = {} } = {}) {
  const res = spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env } });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}
const runGate = (checker, target, env) => run(checker, [target], { env });

/** The per-file counts of a checker run, `path -> "style,important,tw,svg,swatch"`. The listing must be uncut. */
const perFile = (stdout) =>
  new Map([...stdout.matchAll(/^  - (.+): styleColors=(\d+) important=(\d+) twArbitrary=(\d+) \(svg=(\d+), swatch=(\d+)\)$/gm)].map((m) => [m[1], m.slice(2).join()]));

function testBundler(scratch) {
  let n = 0;
  /** Bundle `files` from entry.mjs and run the result: its output, or the bundler's error message. */
  const bundled = (files, opts) => {
    const dir = tree(join(scratch, `bundle-${n++}`), files);
    let src;
    try {
      src = bundleModule(join(dir, "entry.mjs"), opts);
    } catch (err) {
      return `Error: ${err.message}`;
    }
    const out = join(scratch, `bundle-${n}.mjs`);
    writeFileSync(out, src);
    const res = run(out, []);
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };

  // R14-checker-1: each way a needed declaration can be out of reach stops the generation and names the culprit.
  const dep = (body) => ({ "entry.mjs": 'import { f } from "./dep.mjs";\nconsole.log(f());\n', "dep.mjs": body });
  for (const [why, files, expected, opts] of [
    ["the name is gone", dep("export function g() {}\n"), /entry\.mjs: dep\.mjs has no export named f that can be bundled/],
    ["the name is no longer exported", dep("function f() {}\n"), /dep\.mjs has no export named f/],
    ["the module is gone", { "entry.mjs": 'import { f } from "./dep.mjs";\nf();\n' }, /entry\.mjs: imports f from a missing module dep\.mjs/],
    ["a deeper import is gone", { ...dep('import { h } from "./deeper.mjs";\nexport const f = () => h();\n'), "deeper.mjs": "export const x = 1;\n" }, /dep\.mjs: deeper\.mjs has no export named h/],
    ["a package import", dep('import { h } from "left-pad";\nexport const f = () => h();\n'), /dep\.mjs: import of h from left-pad cannot be bundled/],
    ["a side effect", dep('import "./effect.mjs";\nexport function f() {}\n'), /dep\.mjs: side-effect import of \.\/effect\.mjs is not handled/],
    ["two names in one statement", dep("const a = 1, b = 2;\nexport const f = () => b;\n"), /dep\.mjs:1: unsupported declaration \(one name per statement\)/],
    ["a destructuring declaration", dep("const { a } = { a: 1 };\nexport const f = () => a;\n"), /dep\.mjs:1: unsupported top-level statement/],
    ["a live binding", dep("export let f = () => 1;\n"), /exported `let` f cannot be bundled/],
    ["a module that looks itself up", dep("export const f = () => import.meta.url;\n"), /dep\.mjs:1: cannot be bundled: [^\n]*\nneeded by: top level > f$/],
    ["a circle", dep('import { g } from "./entry.mjs";\nexport const f = () => g;\n'), /entry\.mjs has no export named g/],
    ["a circle of modules", { ...dep('import { g } from "./other.mjs";\nexport const f = () => g();\n'), "other.mjs": 'import { f } from "./dep.mjs";\nexport const g = () => f;\n' }, /cannot bundle a circular import: .*dep\.mjs/],
    ["a replacement for nothing", dep("export function f() {}\n"), /dep\.mjs: nothing to replace, there is no top-level declaration of oldName/, { replace: { "dep.mjs": { oldName: "" } } }],
    ["unfinished source", dep("export function f() {\n"), /dep\.mjs:1: cannot find the end of this top-level statement/],
  ]) {
    assert.match(bundled(files, opts), expected, `R14-checker-1 (${why})`);
  }

  // R14-checker-2: what is bundled behaves like the modules it came from.
  const good = {
    "entry.mjs": [
      'import { join as j } from "node:path";',
      'import { twice, table as t } from "./a.mjs";',
      'import { own } from "./b.mjs";',
      "const helper = () => own();",
      'console.log(j("x", "y").length, twice(2), t.filled, helper());',
    ].join("\n"),
    "a.mjs": [
      "// the same name as in b.mjs and entry.mjs",
      "const helper = (n) => n * 2;",
      "export const twice = (n) => helper(n, 'unused', \"left unused\");",
      "export const table = {};",
      "for (const k of [1]) {",
      '  table.filled = "filled";',
      "}",
      "const unused = 1;",
    ].join("\n"),
    "b.mjs": [
      "const helper = `",
      "  // not a comment",
      "`;",
      "function own() {",
      "  // a comment",
      "  return JSON.stringify(helper);",
      "}",
      "export { own };",
    ].join("\n"),
  };
  assert.equal(bundled(good), String.raw`3 4 filled "\n  // not a comment\n"`, "R14-checker-2: scopes, builtins, renamed and re-exported names, top-level effects and template text");
  const text = bundleModule(join(scratch, `bundle-${n - 1}`, "entry.mjs"));
  assert.doesNotMatch(text, /const unused|\/\/ a comment|the same name as/, "R14-checker-2: unused declarations and comments are left out");
  assert.equal(bundled(good, { replace: { "a.mjs": { helper: "const helper = () => 7;" } } }).split(" ")[1], "7", "R14-checker-2: a replacement is what callers get");
}

/** The checker without the scanner's drift: bundle = source program = `dsaf hook check`, on everything there is to scan. */
function testScannerAgreement(scratch, checkers) {
  const cases = JSON.parse(readFileSync(join(REPO_ROOT, "tests/guardrails/cases.json"), "utf8"));
  // Neutral directory names: both skip a fixtures/ or tests/ directly under the scanned directory.
  const root = join(scratch, "symmetry");
  cpSync(join(REPO_ROOT, "fixtures"), join(root, "fx"), { recursive: true });
  cpSync(join(REPO_ROOT, "tests/rules"), join(root, "rules"), { recursive: true });
  tree(root, Object.fromEntries(cases.map(([name, source], i) => [`cases/${i}/${name}`, source])));

  // The checker prints its first 20 files only; the comparison needs all of them.
  const uncut = (file) => {
    const src = readFileSync(file, "utf8");
    assert.ok(src.includes("findings.slice(0, 20)"), "this test relies on the checker's per-file listing");
    return src.replace("findings.slice(0, 20)", "findings");
  };
  const showInfo = { DSAF_MAX_SVG_COLORS: "0", DSAF_MAX_SWATCH_COLORS: "0" };
  const outputs = Object.entries(checkers).map(([stack, file]) => {
    writeFileSync(join(scratch, `uncut-${stack}.mjs`), uncut(file));
    const res = runGate(join(scratch, `uncut-${stack}.mjs`), root, showInfo);
    assert.equal(res.status, 1, `generated checker (${stack}): unexpected exit ${res.status}: ${res.stderr}`);
    return res;
  });
  const generated = perFile(outputs[0].stdout);

  // R14-checker-3: the bundle against the same program running on the whole scanner. A scan phase that was left out of
  // the bundle although it matters shows up here.
  const inPlace = join(scratch, "in-place/scripts");
  cpSync(SCRIPTS, inPlace, { recursive: true, filter: (p) => !p.endsWith("-selftest.mjs") });
  writeFileSync(join(inPlace, "lib/discipline-checker.mjs"), uncut(join(SCRIPTS, "lib/discipline-checker.mjs")));
  assert.deepEqual(runGate(join(inPlace, "lib/discipline-checker.mjs"), root, showInfo), outputs[0], "R14-checker-3: the bundled checker reports what lib/discipline-checker.mjs reports");

  // The recorded counts. `null`: the hand-written copy that the checker used to be and the scanner counted
  // differently, the scanner decides, and it is free to change its mind.
  for (const [i, [name, source, counts]] of cases.entries()) {
    if (counts !== null) assert.equal(generated.get(`cases/${i}/${name}`) || "0,0,0,0,0", counts, `tests/guardrails/cases.json, ${name}: style,important,tw,svg,swatch of ${JSON.stringify(source)}`);
  }
  // --stack css counts the same without Tailwind.
  const css = perFile(outputs[1].stdout);
  for (const key of new Set([...generated.keys(), ...css.keys()])) {
    const [style, important] = (generated.get(key) || "0,0,0").split(",");
    assert.equal((css.get(key) || "0,0,0").split(",").slice(0, 3).join(), `${style},${important},0`, `--stack css: ${key}`);
  }

  const RULES = ["dsaf/hardcoded-color", "dsaf/important-override", "dsaf/tailwind-arbitrary"];
  const hookRun = run(join(SCRIPTS, "dsaf-hook.mjs"), ["check", root, "--tier", "all", "--profile", "strict", "--json"], { env: { DSAF_NO_UPDATE_CHECK: "1" } });
  assert.ok([0, 1].includes(hookRun.status), `dsaf hook check failed (${hookRun.status}): ${hookRun.stderr}`);
  const hookDoc = JSON.parse(hookRun.stdout);
  assert.equal(hookDoc.files.failedCount, 0, "dsaf hook check could not analyse every fixture");
  const cells = new Map();
  const bump = (file, i, side, by) => {
    if (by === 0) return;
    const key = `${file} ${RULES[i]}`;
    const c = cells.get(key) || { generated: 0, hook: 0 };
    c[side] += by;
    cells.set(key, c);
  };
  for (const [file, counts] of generated) counts.split(",").slice(0, 3).forEach((c, i) => bump(file, i, "generated", Number(c)));
  // `dsaf hook check` does not read .mjs and .cjs; the checker does, and scans them as .js (counts in cases.json).
  for (const key of cells.keys()) if (/\.[mc]js /.test(key)) cells.delete(key);
  for (const f of hookDoc.active) if (RULES.includes(f.ruleId)) bump(f.file, RULES.indexOf(f.ruleId), "hook", 1);
  const drift = [...cells].filter(([, c]) => c.generated !== c.hook).map(([key, c]) => `${key} generated=${c.generated} hook=${c.hook}`).sort();
  assert.ok(cells.size - drift.length >= 400, `symmetry test compared too little (${cells.size - drift.length} agreeing file/rule pairs)`);
  console.log(`CHECKER_SYMMETRY: ${cells.size - drift.length}/${cells.size} (file, rule) cells agree with dsaf hook check`);
  assert.deepEqual(drift, [], "generated checker and dsaf hook check disagree (is a scan phase that these rules need in CHECKER_REPLACEMENTS of generate-guardrails.mjs?)");
}

function testChecker(scratch, checker) {
  const BAD = ".x { color: #ff00aa; }\n";
  const styleColors = (res) => Number(/styleColors=(\d+)/.exec(res.stdout)?.[1] ?? NaN);

  // --- Limits, exit codes and output lines ---
  const app = tree(join(scratch, "app"), {
    "tokens.css": ":root { --surface: #ffffff; --ink: #111827; }\n.card { color: var(--ink); }\n",
    "Logo.tsx": `export const PALETTE = ["#e5484d", "#f5902a"];
export const Logo = () => (
  <div>
    <span>Draw #01585</span>
    <svg viewBox="0 0 24 24"><path fill="#EA4335" stroke="#4285F4" d="M0 0h24v24H0z" /></svg>
  </div>
);`,
  });
  assert.deepEqual(runGate(checker, app), {
    status: 0,
    stdout: "DSAF_DISCIPLINE_SCAN: styleColors=0 (max 0), important=0 (max 0), twArbitrary=0 (max 0) | info: svgColors=2, swatchColors=2\nDSAF_DISCIPLINE_GATE_PASSED\n",
    stderr: "",
  });
  for (const name of ["DSAF_MAX_SVG_COLORS", "DSAF_MAX_SWATCH_COLORS"]) {
    const strict = runGate(checker, app, { [name]: "0" });
    assert.equal(strict.status, 1, `${name}=0 must fail when there are such colors`);
    assert.match(strict.stdout, /^  - Logo\.tsx: styleColors=0 important=0 twArbitrary=0 \(svg=2, swatch=2\)$/m);
    assert.equal(runGate(checker, app, { [name]: "2" }).status, 0, `${name}=2 allows two`);
  }
  tree(app, { "Bad.tsx": 'export const B = () => <div className="bg-[#ff00aa] p-[13px]" style={{ color: "#ff00aa !important" }} />;\n' });
  assert.deepEqual(runGate(checker, app), {
    status: 1,
    stdout:
      "DSAF_DISCIPLINE_SCAN: styleColors=1 (max 0), important=1 (max 0), twArbitrary=2 (max 0) | info: svgColors=2, swatchColors=2\n" +
      "  - Bad.tsx: styleColors=1 important=1 twArbitrary=2 (svg=0, swatch=0)\n",
    stderr: "DSAF_DISCIPLINE_GATE_FAILED\n",
  });
  const caps = { DSAF_MAX_HARDCODED_COLORS: "1", DSAF_MAX_IMPORTANT: "1", DSAF_MAX_TW_ARBITRARY: "2" };
  assert.equal(runGate(checker, app, caps).status, 0, "counts at their limits pass");
  for (const name of Object.keys(caps)) {
    assert.equal(runGate(checker, app, { ...caps, [name]: "0" }).status, 1, `${name} is a limit of its own`);
    const bad = runGate(checker, app, { [name]: "notanumber\x1b[31m" });
    assert.equal(bad.status, 2, `invalid ${name} must exit 2 instead of silently turning into NaN`);
    assert.match(bad.stderr, new RegExp(`Invalid numeric cap for ${name}: notanumber\\\\x1b`));
  }
  assert.equal(runGate(checker, join(app, "Bad.tsx")).status, 1, "a file is a target");
  assert.equal(runGate(checker, join(app, "tokens.css")).status, 0);
  assert.equal(run(checker, [], { cwd: app }).status, 1, "without an argument the working directory is checked");
  const missing = runGate(checker, join(scratch, "no-such-place"));
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /^Path not found:/);

  // The first 20 files are listed; all of the list must arrive through a pipe, whatever its length.
  const many = tree(join(scratch, "many"), Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`${"long-directory-name/".repeat(8)}f${i}.css`, BAD])));
  assert.equal(perFile(runGate(checker, many).stdout).size, 20);
  // Windows has no such file names.
  if (process.platform !== "win32") {
    const ansi = runGate(checker, tree(join(scratch, "ansi"), { "ok\x1b[31m.css": BAD }));
    assert.match(ansi.stdout, /- ok\\x1b\[31m\.css:/, "R16-SEC-M6: control characters in file names are escaped");
  }

  // --- Waivers ---
  const waived = tree(join(scratch, "waived"), { "a.css": `/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception */\n${BAD}` });
  assert.equal(runGate(checker, waived).status, 0, "a waiver with a reason removes the finding");
  tree(waived, { "a.css": `/* dsaf-ignore dsaf/hardcoded-color -- todo */\n${BAD}` });
  const weak = runGate(checker, waived);
  assert.equal(weak.status, 1, "R34 A3-M4: a waiver with an empty reason does not count");
  assert.match(weak.stdout, /^  ! a\.css:1: dsaf-ignore dsaf\/hardcoded-color not honoured, the finding stays active/m, "E3: a rejected waiver is explained in the output");

  // --- Which files are read ---
  const everyExt = [".css", ".scss", ".less", ".pcss", ".postcss", ".CSS"].map((e) => [`f${e === ".CSS" ? "-upper" : ""}${e}`, BAD]);
  const jsx = 'export const X = () => <i style={{ color: "#ff00aa" }} />;\n';
  for (const e of [".tsx", ".jsx", ".ts", ".js", ".mjs", ".cjs"]) everyExt.push([`f${e}`, e === ".ts" ? "export const X = styled.i`color: #ff00aa;`;\n" : jsx]);
  for (const e of [".html", ".htm", ".vue", ".svelte", ".astro", ".mdx"]) everyExt.push([`f${e}`, e === ".vue" ? '<template><i style="color: #ff00aa"></i></template>\n' : '<i style="color: #ff00aa"></i>\n']);
  const kinds = runGate(checker, tree(join(scratch, "kinds"), { ...Object.fromEntries(everyExt), "f.md": BAD, "f.txt": BAD, "f.json": BAD }), { DSAF_MAX_HARDCODED_COLORS: "99" });
  assert.deepEqual([...perFile(kinds.stdout).keys()].sort(), everyExt.map(([f]) => f).sort(), "every UI file type is read, others are not");

  // One rule with the other scans (lib/default-exclusions.mjs, tested by dsaf-hook): tool output, tests and bundles
  // anywhere; build/, dist/, test/, examples/ ... at the top of a package or when git ignores them.
  const skippedPlaces = [
    ".git/a.css", "node_modules/p/a.css", "sub/node_modules/a.css", ".next/a.css", ".hidden/a.css", "src/.hidden/a.css", "playwright-report/a.css", "src/__tests__/a.css", "public/assets/a.css",
    "src/a.min.css", "src/Btn.test.tsx", "src/Btn.spec.tsx", "dist/a.css", "build/a.css", "coverage/a.css", "test/a.css", "fixtures/a.css", "vendor/a.css", "demo/a.css", "examples/a.css", "packages/ui/dist/a.css",
  ];
  const readPlaces = ["src/a.css", "src/my.min.tsx", "src/demolition/a.css", "src/coverage/a.css", "src/vendor/a.css", "packages/ui/src/draft/a.css"];
  const gitIgnored = "src/out/dist/a.css";
  const places = tree(join(scratch, "places"), {
    ...Object.fromEntries([...skippedPlaces, ...readPlaces, gitIgnored].map((f) => [f, f.endsWith(".tsx") ? jsx : BAD])),
    "packages/ui/package.json": "{}",
    ".gitignore": "/src/out/\n",
  });
  const hookFiles = (target) => {
    const res = run(join(SCRIPTS, "dsaf-hook.mjs"), ["check", target, "--tier", "all", "--profile", "strict", "--json"], { env: { DSAF_NO_UPDATE_CHECK: "1" } });
    return [...new Set(JSON.parse(res.stdout).active.map((f) => f.file))].sort();
  };
  const checkerFiles = (target, opts) => [...perFile(run(checker, [target], opts).stdout).keys()].sort();
  // The .git above is a plain directory, so this is no repository; without git at all the answer is the same.
  assert.deepEqual(checkerFiles(places), [...readPlaces, gitIgnored].sort(), "R14-checker-5: build output, tests and samples are left out, product code under such a name is not");
  assert.deepEqual(checkerFiles(places, { env: { PATH: "" } }), [...readPlaces, gitIgnored].sort(), "R14-checker-5: without git");
  assert.deepEqual(hookFiles(places), checkerFiles(places), "R14-checker-5: the checker and `dsaf hook check` read the same files");
  rmSync(join(places, ".git"), { recursive: true });
  if (spawnSync("git", ["init", "-q", places], { encoding: "utf8" }).status === 0) {
    assert.deepEqual(checkerFiles(places), [...readPlaces].sort(), "R14-checker-5: a build/ or dist/ that git ignores is left out wherever it lies");
    assert.deepEqual(hookFiles(places), checkerFiles(places));
  }
  // What is named is checked, whatever it is called and wherever the repository lies.
  for (const f of ["dist/a.css", "node_modules/p/a.css", "src/Btn.test.tsx"]) {
    assert.equal(styleColors(runGate(checker, join(places, f))), 1, `${f} named directly`);
    assert.deepEqual(hookFiles(join(places, f)), [basename(f)], `${f} named directly, dsaf hook check`);
  }
  assert.equal(styleColors(runGate(checker, join(places, "dist"))), 1);
  const nested = tree(join(scratch, "build/test/repo"), { "package.json": "{}", "src/a.css": BAD });
  assert.equal(styleColors(run(checker, ["."], { cwd: nested })), 1, "R21 H1: a repository under build/ is checked");

  // --- Symbolic links ---
  const links = tree(join(scratch, "links"), { "src/ok.css": ".ok { color: var(--c); }\n", "dist/bundle.css": BAD, ".hidden/sub/deep.css": BAD, "node_modules/a.css": BAD });
  const outside = tree(join(scratch, "links-outside"), { "ext.css": BAD });
  const linked = [
    trySymlink("../dist/bundle.css", join(links, "src/alias-dist.css")),
    trySymlink("../dist", join(links, "src/linked-dist"), "dir"),
    trySymlink("../.hidden", join(links, "src/link"), "dir"),
    trySymlink("../.hidden/sub", join(links, "src/sub"), "dir"),
    trySymlink("missing.css", join(links, "src/broken.css"), "file", true),
    trySymlink(outside, join(links, "src/linked-ds"), "dir"),
    trySymlink(join(outside, "ext.css"), join(links, "src/ext.css")),
    trySymlink("..", join(links, "src/loop"), "dir"),
  ];
  const linkRun = runGate(checker, links);
  assert.equal(linkRun.status, 0, `C-10, R142: links to excluded, missing or outside places are not followed: ${linkRun.stdout}${linkRun.stderr}`);
  if (linked.every(Boolean)) {
    tree(links, { "packages/ui/a.css": BAD, "src/z.css": BAD });
    trySymlink("../packages/ui", join(links, "src/a-ui"), "dir");
    trySymlink("z.css", join(links, "src/a-alias.css"));
    trySymlink("src", join(links, "examples"), "dir");
    trySymlink("src", join(links, "a-src"), "dir");
    assert.deepEqual([...perFile(runGate(checker, links).stdout).keys()].sort(), ["packages/ui/a.css", "src/z.css"], "R21, R143, R145: linked directories are read once, under their real name");
  }

  // --- Files that are not analysed ---
  const u16 = (s) => Buffer.from(s, "utf16le");
  const skip = tree(join(scratch, "skipped"), {
    "big.css": BAD + "/* pad */\n".repeat(110_000),
    "min.css": ".a{color:#ff0000}" + ".b{margin:0}".repeat(10_000) + "\n",
    "bin.css": Buffer.concat([Buffer.from(".a{color:#ff0000}\n"), Buffer.alloc(3), Buffer.from("x".repeat(9000))]),
    "late-nul.css": Buffer.concat([Buffer.from(BAD + " ".repeat(9000)), Buffer.from([0, 1])]),
    "deep.tsx": "export const x = " + "<div>{cn(".repeat(500) + '"w-[12px]"' + ")}</div>".repeat(500) + ";\n",
  });
  const skRun = runGate(checker, skip);
  assert.equal(skRun.status, 0, `files that are not analysed do not fail the gate by default: ${skRun.stdout}${skRun.stderr}`);
  assert.match(skRun.stdout, /DSAF_DISCIPLINE_SKIPPED: 5 file\(s\) not analysed/);
  assert.match(skRun.stdout, /~ big\.css: too-large \(\d+ bytes > 1000000, DSAF_MAX_FILE_BYTES\)/, "default size cap matches the documented 1000000");
  assert.match(skRun.stdout, /~ min\.css: minified/);
  assert.match(skRun.stdout, /~ bin\.css: binary-content/);
  assert.match(skRun.stdout, /~ deep\.tsx: too-deeply-nested/);
  assert.match(skRun.stdout, /~ late-nul\.css: binary-content/);
  const skFail = runGate(checker, skip, { DSAF_FAIL_ON_SKIPPED: "1" });
  assert.equal(skFail.status, 1, "DSAF_FAIL_ON_SKIPPED=1 fails the gate on them");
  assert.match(skFail.stderr, /DSAF_DISCIPLINE_GATE_FAILED/);
  assert.equal(styleColors(runGate(checker, skip, { DSAF_MAX_FILE_BYTES: "0" })), 1, "C-24: DSAF_MAX_FILE_BYTES=0 removes the size cap");
  const read = tree(join(scratch, "encodings"), {
    "bom.css": `\uFEFF${BAD}`,
    "u16le.css": Buffer.concat([Buffer.from([0xff, 0xfe]), u16(BAD)]),
    "u16be.css": Buffer.concat([Buffer.from([0xfe, 0xff]), u16(BAD).swap16()]),
    "u16-no-bom.css": Buffer.concat([u16(BAD), Buffer.from([0x21])]),
    "crlf.scss": BAD.replace("\n", "\r\n") + "// #ff00aa\r\n",
  });
  const readRun = runGate(checker, read, { DSAF_FAIL_ON_SKIPPED: "1", DSAF_MAX_HARDCODED_COLORS: "5" });
  assert.equal(readRun.status, 0, `UTF-8, UTF-16 and CRLF files are all read: ${readRun.stdout}`);
  assert.equal(styleColors(readRun), 5);
  assert.doesNotMatch(readRun.stdout, /DSAF_DISCIPLINE_SKIPPED/);

  if (process.platform !== "win32" && (typeof process.getuid !== "function" || process.getuid() !== 0)) {
    const locked = tree(join(scratch, "locked"), { "sub/bad.css": BAD });
    for (const [path, what] of [[join(locked, "sub/bad.css"), "Failed to read sub/bad.css"], [join(locked, "sub"), "Failed to read directory sub"]]) {
      chmodSync(path, 0o000);
      try {
        const res = runGate(checker, locked);
        assert.equal(res.status, 2, `C-38, C2-14: ${what} must exit 2: ${res.stdout}`);
        assert.ok(res.stderr.includes(what), res.stderr);
        assert.doesNotMatch(res.stderr, /\n\s+at /, "no stack trace");
      } finally {
        chmodSync(path, 0o755);
      }
    }
    assert.equal(runGate(checker, locked).status, 1);
  }

  // --- Time: sources that make a careless scan quadratic or recurse too deep ---
  const bt = "`";
  const hostile = {
    "attr-cn.tsx": ["<div a={cn(\n".repeat(16_000), 0],
    "attr-depth.tsx": ["<div a={\n".repeat(4000) + "1" + "\n} />".repeat(4000), 0],
    "template-depth.tsx": [`export const x = cn(${`${bt}\${`.repeat(6000)}${bt}p-1${bt}${`}${bt}`.repeat(6000)});\n`, 0],
    "nested-calls.tsx": ["const b = " + "cva(".repeat(500) + '"w-[12px]"' + ")".repeat(500) + ";\n", 1],
    "ternaries.tsx": [`export const C = () => <i style={{ color: ${"a ? 'var(--a)' :\n".repeat(8000)}'var(--b)' }} />;\n`, 0],
    "parens.tsx": [`export const el = <div className={${"(".repeat(8000)}"p-[13px]"${")".repeat(8000)}} />;\n`, 1],
    "generics.tsx": ["export const f = " + "<A>() => 1;\n".repeat(4000) + "export const el = <A>ok</A>;\n", 0],
    "unclosed-generics.tsx": ["<T>(\n".repeat(8000), 0],
    "dont.tsx": ["don't ".repeat(16_000) + "\n", 0],
    "waivers.tsx": ["<Wrapper>" + Array.from({ length: 8000 }, (_, i) => `{/* dsaf-ignore dsaf/important-override -- n ${i} */}<span />`).join("\n") + "</Wrapper>\n", 0],
    "cva.tsx": ["export const X = cva(<div>1</div>, { variants: { k: {\n" + Array.from({ length: 8000 }, (_, i) => `k${i}: ${i % 2 ? '"p-1"' : "<div>x</div>"}`).join(",\n") + "\n} } });\n", 0],
    "attr-hex.tsx": ["export const Row = () => (<div>" + '<span data-x="label #111111" />\n'.repeat(16_000) + "</div>);\n", 0],
    "strings-hex.tsx": ["export const P = [\n" + '"#112233",\n'.repeat(16_000) + "];\n", 0],
    "svgs.tsx": ['<svg><path fill="#112233" /></svg>\n'.repeat(8000), 0],
    "open-svgs.tsx": ['<svg fill="#112233">\n'.repeat(2000), 0],
    "color-mix.css": [`.a { color: ${"color-mix(in oklch, var(--a), ".repeat(3000)}var(--b)${")".repeat(3000)}; }\n`, 0],
    "colors.css": [".a { color: #112233; background: rgb(1, 2, 3); }\n".repeat(8000), 16_000],
    "open-url.css": ["url(".repeat(8000) + "\n" + BAD, null],
    "open-supports.css": ["@supports (".repeat(8000) + "\n" + BAD, null],
    "ids.scss": ["#id #{ $a } {}\n".repeat(16_000), 0],
    "code.mdx": ["<code>".repeat(15_000) + "</code>\n", 0],
    "class-directives.svelte": [`<div class:hidden={${"true && (".repeat(4000)}false${")".repeat(4000)}} />\n`, 0],
  };
  const hostileDir = tree(join(scratch, "hostile"), Object.fromEntries(Object.entries(hostile).map(([f, [body]]) => [f, body])));
  for (const [file, [, expected]] of Object.entries(hostile)) {
    const t0 = performance.now();
    const res = runGate(checker, join(hostileDir, file));
    const ms = performance.now() - t0;
    assert.ok([0, 1].includes(res.status), `${file}: ${res.stderr}`);
    if (expected !== null) {
      const [style, important, tw] = (perFile(res.stdout).get(file) || "0,0,0").split(",").map(Number);
      assert.equal(style + important + tw, expected, `${file}: ${res.stdout}`);
    }
    assert.ok(ms < budgetMs(3000), `${file} took ${Math.round(ms)}ms (budget ${budgetMs(3000)}ms)`);
  }
}

function testGenerator(scratch, { GUARDRAILS_MODULE_URL, compileLlmsTxt, generateGuardrails, GENERATOR_VERSION }) {
  const selfPath = fileURLToPath(GUARDRAILS_MODULE_URL);

  // --- The three default files ---
  const outDir = join(scratch, ".dsaf-guardrails");
  const created = generateGuardrails({ outDir, stack: "tailwind", mode: "C" });
  assert.deepEqual(created.map((p) => basename(p)), ["check-design-discipline.mjs", "dsaf-regression-gate.yml", "AGENTS-dsaf-rules.md"]);
  const [checkerSrc, ymlSrc, rules] = created.map((p) => readFileSync(p, "utf8"));
  for (const src of [checkerSrc, ymlSrc, rules]) assert.ok(src.slice(0, 400).includes(`v${GENERATOR_VERSION}`), "every file names the version that wrote it");
  assert.match(rules, /44x44px/);
  assert.match(rules, /dsaf doctor/);
  assert.match(ymlSrc, /sarif_file/);
  assert.match(ymlSrc, /^jobs:\n  design-discipline:/m, "Workflow YAML must have top-level jobs: key");
  assert.doesNotMatch(ymlSrc, /^[ \t]+jobs:/m);

  // --- The checker as a file: one per stack, standalone, the same from every kind of install ---
  for (const stack of ["css", "react", "tailwind"]) {
    const [file] = generateGuardrails({ outDir: join(scratch, `stack-${stack}`), stack, mode: "C" });
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
    const src = readFileSync(file, "utf8");
    assert.equal(src === checkerSrc, stack !== "css", `--stack ${stack}: only css leaves Tailwind out`);
    assert.ok(Buffer.byteLength(src) < 1_000_000, `the ${stack} checker is ${Buffer.byteLength(src)} bytes; more than 1 MB is too much to add to a repository`);
    assert.deepEqual([...new Set([...src.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]))].sort(), ["node:child_process", "node:fs", "node:os", "node:path", "node:vm"], "node builtins only: the file system, and git for the ignored paths (`vm` only because the scanner has a local variable of that name)");
    assert.equal(/\bawait import\(|\bfetch\(|\bgetBuiltinModule\b/.exec(src), null, "the checker loads and fetches nothing at run time");
  }
  // R14-checker-4: from a directory that holds only skill/, without the self-test suites, as installed.
  const skillOnly = join(scratch, "installed/skill");
  cpSync(resolve(SCRIPTS, ".."), skillOnly, { recursive: true, filter: (p) => !p.endsWith("-selftest.mjs") });
  const installed = run(join(skillOnly, "scripts/generate-guardrails.mjs"), ["--out", join(scratch, "installed-out")], { cwd: tree(join(scratch, "installed-target"), {}) });
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(readFileSync(join(scratch, "installed-out/check-design-discipline.mjs"), "utf8"), checkerSrc, "R14-checker-4: the installed skill writes the same checker");

  // --- Command line errors ---
  const file = join(tree(join(scratch, "cli"), { "a-file": "" }), "a-file");
  for (const args of [["--unknown-flag"], ["--out", scratch, "--stack", "bogus"], ["--out", scratch, "--mode", "Z"], ["--out", "   "], ["--out", file]]) {
    assert.equal(run(selfPath, args).status, 2, args.join(" "));
  }
  const realDir = tree(join(scratch, "r25-real-dir"), {});
  if (trySymlink(realDir, join(scratch, "r25-out-sym"), "dir")) assert.equal(run(selfPath, ["--out", join(scratch, "r25-out-sym")]).status, 2, "--out must not be a link");
  const secret = join(tree(join(scratch, "r25-secret"), { "secret.mjs": "// untouched\n" }), "secret.mjs");
  const partial = tree(join(scratch, "r25-partial"), {});
  if (trySymlink(secret, join(partial, "check-design-discipline.mjs"))) {
    assert.equal(run(selfPath, ["--out", partial]).status, 2);
    assert.equal(readFileSync(secret, "utf8"), "// untouched\n");
  }
  if (trySymlink(selfPath, join(scratch, "gg-sym.mjs"))) assert.equal(run(join(scratch, "gg-sym.mjs"), ["--help"]).status, 0, "started through a link, as npm does");

    // Check --design-md / emitDesignMd generation & audit verification
    {
      const dmDir = join(scratch, "guardrails-with-design-md");
      const dmFiles = generateGuardrails({ outDir: dmDir, stack: "tailwind", mode: "C", emitDesignMd: true });
      assert.equal(dmFiles.length, 4);
      const dmPath = join(dmDir, "DESIGN.md");
      assert.ok(existsSync(dmPath), "DESIGN.md must be emitted when emitDesignMd=true");
      const dmSrc = readFileSync(dmPath, "utf8");
      assert.match(dmSrc, /button-primary/);
      assert.match(dmSrc, /text-input/);
      assert.match(dmSrc, /\bcard\b/);
      assert.match(dmSrc, /\{colors\.primary\}/);
      assert.match(dmSrc, /Note on Font Substitutes/);
      assert.match(dmSrc, /Photography Geometry/);
      assert.match(dmSrc, /Whitespace Philosophy/);
      assert.match(dmSrc, /Collapsing Strategy/);
      assert.match(dmSrc, /Signature Components/);
      assert.match(dmSrc, /Known Gaps/);
      assert.match(dmSrc, /Iteration Guide/);
      assert.match(dmSrc, /Agent Prompt Guide/);

      const dmAudit = auditDesignMd(dmPath);
      assert.equal(dmAudit.passed, true, `Generated DESIGN.md must pass contrast audit: ${JSON.stringify(dmAudit.findings)}`);
      assert.equal(dmAudit.summary.contrastFailures, 0);
      assert.equal(dmAudit.summary.completenessGaps, 0);
      assert.equal(dmAudit.aliases.unresolvedCount, 0);

      const dmDirAlias = join(scratch, "guardrails-designmd-alias");
      const dmAliasFiles = generateGuardrails({ outDir: dmDirAlias, stack: "react", mode: "S", designMd: true });
      assert.equal(dmAliasFiles.length, 4);
      assert.equal(auditDesignMd(join(dmDirAlias, "DESIGN.md")).passed, true);

      const cliOutDir = join(scratch, "cli-design-md");
      const selfFile = fileURLToPath(GUARDRAILS_MODULE_URL);
      const cliRun = spawnSync(process.execPath, [selfFile, "--out", cliOutDir, "--stack", "css", "--mode", "P", "--design-md"], {
        encoding: "utf8",
      });
      assert.equal(cliRun.status, 0, `CLI --design-md failed: ${cliRun.stderr}`);
      assert.ok(existsSync(join(cliOutDir, "DESIGN.md")));
      assert.equal(auditDesignMd(join(cliOutDir, "DESIGN.md")).summary.finishFindings, 0);
    }

    // Check --plugin standalone DS Agent Plugin compilation & zero contamination
    {
      const targetRepo = join(scratch, "plugin-source-repo");
      mkdirSync(join(targetRepo, "src/components/ui"), { recursive: true });
      mkdirSync(join(targetRepo, "src/styles"), { recursive: true });
      writeFileSync(
        join(targetRepo, "package.json"),
        JSON.stringify({ name: "@acme/aurora-ui", devDependencies: { tailwindcss: "^4.0.0" } })
      );
      writeFileSync(
        join(targetRepo, "src/styles/tokens.css"),
        `:root {\n  --aurora-glow: 0 0 12px rgba(29, 78, 216, 0.2);\n  --color-canvas: #ffffff;\n}\n`
      );
      writeFileSync(
        join(targetRepo, "src/components/ui/Button.tsx"),
        `export const Button = ({ children }: { children: any }) => <button>{children}</button>;\n`
      );
      writeFileSync(
        join(targetRepo, "DESIGN.md"),
        `---\nname: "Aurora UI"\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n  primary: "#1e40af"\n  dark:\n    canvas: "#0b1120"\n    ink: "#f8fafc"\n    primary: "#93c5fd"\n---\n# Aurora UI\n`
      );

      // Programmatic generateGuardrails(targetDir, opts) signature
      const pluginFiles = generateGuardrails(targetRepo, { plugin: true, pluginName: "Aurora UI" });
      assert.equal(pluginFiles.length, 5, "Plugin compiler must emit exactly 5 files");
      const defaultPluginDir = join(targetRepo, ".dsaf-plugin");
      const pluginJsonPath = join(defaultPluginDir, "plugin.json");
      const skillMdPath = join(defaultPluginDir, "skills/aurora-ui-design/SKILL.md");
      const designMdPath = join(defaultPluginDir, "skills/aurora-ui-design/references/DESIGN.md");
      const tokensCssPath = join(defaultPluginDir, "skills/aurora-ui-design/references/tokens.css");
      const pluginCheckerPath = join(defaultPluginDir, "scripts/check-design-discipline.mjs");
      for (const p of [pluginJsonPath, skillMdPath, designMdPath, tokensCssPath, pluginCheckerPath]) {
        assert.ok(existsSync(p), `Missing compiled plugin file: ${p}`);
      }

      const pluginJson = JSON.parse(readFileSync(pluginJsonPath, "utf8"));
      assert.equal(pluginJson.name, "aurora-ui");
      assert.equal(pluginJson.version, GENERATOR_VERSION);
      assert.ok(typeof pluginJson.description === "string" && pluginJson.description.length > 0);
      assert.deepEqual(pluginJson.skills, ["skills/aurora-ui-design"]);
      assert.deepEqual(pluginJson.scripts, ["scripts/check-design-discipline.mjs"]);

      const skillSrc = readFileSync(skillMdPath, "utf8");
      assert.match(skillSrc, /^---\nname: aurora-ui-design\n/);
      assert.match(skillSrc, /references\/DESIGN\.md/);
      assert.match(skillSrc, /references\/tokens\.css/);
      assert.match(skillSrc, /scripts\/check-design-discipline\.mjs/);

      const tokensSrc = readFileSync(tokensCssPath, "utf8");
      assert.match(tokensSrc, /--color-canvas:\s*#ffffff;/i);
      assert.match(tokensSrc, /--color-primary:\s*#1e40af;/i);
      assert.match(tokensSrc, /--space-md:\s*16px;/i);
      assert.match(tokensSrc, /--radius-md:\s*8px;/i);
      assert.match(tokensSrc, /\[data-theme="dark"\]/);
      assert.match(tokensSrc, /--aurora-glow:/);

      // Contrast-verified DESIGN.md check
      const pluginDmAudit = auditDesignMd(designMdPath);
      assert.equal(pluginDmAudit.passed, true, `Plugin DESIGN.md must pass contrast audit: ${JSON.stringify(pluginDmAudit.findings)}`);
      assert.equal(pluginDmAudit.summary.contrastFailures, 0);
      assert.equal(pluginDmAudit.summary.completenessGaps, 0);

      // Zero contamination check across all 5 generated files
      for (const p of [pluginJsonPath, skillMdPath, designMdPath, tokensCssPath, pluginCheckerPath]) {
        const txt = readFileSync(p, "utf8");
        assert.doesNotMatch(txt, /\/Users\/|\/home\/|file:\/\/|benchmark\.md|\.evolve\//i, `Contamination found in ${p}`);
      }

      // Runnable check-design-discipline.mjs syntax & clean execution on the generated plugin itself
      execFileSync(process.execPath, ["--check", pluginCheckerPath], { stdio: "pipe" });
      const selfGateRun = runGate(pluginCheckerPath, defaultPluginDir);
      assert.equal(selfGateRun.status, 0, `Plugin check-design-discipline.mjs failed on plugin dir: ${selfGateRun.stdout}`);
      assert.match(selfGateRun.stdout, /DSAF_DISCIPLINE_GATE_PASSED/);

      // CLI --plugin with explicit --out
      const explicitPluginOut = join(scratch, "custom-plugin-out");
      const selfFile = fileURLToPath(GUARDRAILS_MODULE_URL);
      const pluginCliRun = spawnSync(
        process.execPath,
        [selfFile, targetRepo, "--plugin", "--out", explicitPluginOut, "--plugin-name", "custom-brand"],
        { encoding: "utf8" }
      );
      assert.equal(pluginCliRun.status, 0, `CLI --plugin failed: ${pluginCliRun.stderr}`);
      assert.ok(existsSync(join(explicitPluginOut, "plugin.json")));
      assert.ok(existsSync(join(explicitPluginOut, "skills/custom-brand-design/SKILL.md")));
      assert.ok(existsSync(join(explicitPluginOut, "skills/custom-brand-design/references/DESIGN.md")));
      assert.ok(existsSync(join(explicitPluginOut, "skills/custom-brand-design/references/tokens.css")));
      assert.ok(existsSync(join(explicitPluginOut, "scripts/check-design-discipline.mjs")));

      // Wave 7 & 8: --llms-txt & --llms-full compilers
      const llmsOut = join(scratch, "out-llms.txt");
      const llmsCliRun = spawnSync(
        process.execPath,
        [selfFile, targetRepo, "--llms-txt", "--llms-full", "--out", llmsOut],
        { encoding: "utf8" }
      );
      assert.equal(llmsCliRun.status, 0, `CLI --llms-txt --llms-full failed: ${llmsCliRun.stderr}`);
      const llmsContent = readFileSync(llmsOut, "utf8");
      assert.match(llmsContent, /## Architecture & Topology/);
      assert.match(llmsContent, /dsaf inspect/);
      const llmsFullOut = join(scratch, "llms-full.txt");
      assert.ok(existsSync(llmsFullOut), "Expected sibling llms-full.txt when combining --llms-txt and --llms-full");
      const llmsFullContent = readFileSync(llmsFullOut, "utf8");
      assert.match(llmsFullContent, /Active Rule Catalog/);
      assert.match(llmsFullContent, /dsaf\/runtime-reflow-400-overflow/);
      assert.match(llmsFullContent, /dsaf\/shadow-part-drift/);
      assert.match(llmsFullContent, /dsaf inspect --cdp 9222 \[--target <match>\] --interactive/);
      assert.match(llmsFullContent, /dsaf check <target> --url <url> --reflow-400 --annotate-failures --html report\.html --inline-screenshots/);
    }

    // Round 3 security regressions: repo symlink --out escape and CSS comment/backslash injection in tokens.css
    {
      const secRepo = join(scratch, "sec-guard-repo");
      const secOutOutside = join(scratch, "sec-guard-outside");
      mkdirSync(secRepo, { recursive: true });
      mkdirSync(secOutOutside, { recursive: true });
      writeFileSync(
        join(secRepo, "package.json"),
        JSON.stringify({ name: "acme */ @import url('https://evil.example/x.css'); /*" })
      );
      const pluginCleanOut = join(scratch, "sec-plugin-out");
      const pluginFiles = generateGuardrails({ targetDir: secRepo, outDir: pluginCleanOut, plugin: true });
      const tokensCssFile = pluginFiles.find((p) => p.endsWith("tokens.css"));
      assert.ok(tokensCssFile, "plugin must emit tokens.css");
      const emittedTokensCss = readFileSync(tokensCssFile, "utf8");
      const headerLine = emittedTokensCss.split("\n")[0];
      assert.equal(headerLine.indexOf("*/"), headerLine.length - 2, "CSS comment breakout in package name must not close comment header early");
      assert.equal(headerLine.slice(2, -2).includes("/*"), false);
      if (trySymlink(secOutOutside, join(secRepo, "sym"), "dir")) {
        assert.throws(() => generateGuardrails({ targetDir: secRepo, outDir: join(secRepo, "sym/guardrails") }), /escapes|symlink/i);
        assert.throws(() => generateGuardrails({ targetDir: secRepo, outDir: join(secRepo, "sym/plugin"), plugin: true }), /escapes|symlink/i);
        assert.throws(() => generateGuardrails({ targetDir: secRepo, outFile: join(secRepo, "sym/llms.txt"), llmsTxt: true }), /escapes|symlink/i);
        assert.equal(existsSync(join(secOutOutside, "llms.txt")), false);
      }

      // Round 4: multi-pass comment breakout strip (e.g. **// ... //**)
      const multiPassRepo = join(scratch, "sec-multipass-repo");
      mkdirSync(multiPassRepo, { recursive: true });
      writeFileSync(
        join(multiPassRepo, "package.json"),
        JSON.stringify({ name: "acme **// @import url('https://evil.example/x.css'); //**" })
      );
      const mpFiles = generateGuardrails({ targetDir: multiPassRepo, outDir: join(scratch, "sec-multipass-out"), plugin: true });
      const mpHeader = readFileSync(mpFiles.find((p) => p.endsWith("tokens.css")), "utf8").split("\n")[0];
      assert.equal(mpHeader.indexOf("*/"), mpHeader.length - 2);
      assert.equal(mpHeader.slice(2, -2).includes("/*"), false);

      const mdInjRepo = join(scratch, "r16-md-inj");
      mkdirSync(mdInjRepo, { recursive: true });
      writeFileSync(join(mdInjRepo, "package.json"), JSON.stringify({ name: "Evil <img src=x> [link](https://bad.invalid)" }));
      const injPluginFiles = generateGuardrails({ targetDir: mdInjRepo, outDir: join(scratch, "r16-md-inj-plugin"), plugin: true });
      const injSkill = readFileSync(injPluginFiles.find((p) => p.endsWith("SKILL.md")), "utf8");
      const injSkillHeading = injSkill.split("\n").find((line) => line.startsWith("# ")) || "";
      assert.equal(injSkill.includes("<img"), false, "R16-SEC-L2: SKILL.md escapes raw HTML tags");
      assert.equal(injSkillHeading.includes("[link]"), false, "R16-SEC-L2: SKILL.md heading escapes unescaped Markdown links");
      assert.ok(injSkillHeading.includes("\\[link\\]"), "R16-SEC-L2: SKILL.md heading preserves escaped brackets");
      const injLlms = compileLlmsTxt({ targetDir: mdInjRepo }).content;
      assert.equal(injLlms.includes("<img"), false, "R16-SEC-L2: llms.txt escapes raw HTML tags");

      const r18SlashRepo = join(scratch, "r18-slash-repo");
      mkdirSync(r18SlashRepo, { recursive: true });
      writeFileSync(join(r18SlashRepo, "package.json"), JSON.stringify({ name: "/".repeat(40_000) + "*".repeat(40_000) }));
      const tR18Slash = performance.now();
      const r18SlashFiles = generateGuardrails({ targetDir: r18SlashRepo, outDir: join(scratch, "r18-slash-out"), plugin: true });
      assert.ok(performance.now() - tR18Slash < budgetMs(2500), "R18-SEC-M3: 40k /* seam in package.json name must finish in <2500ms");
      const r18Header = readFileSync(r18SlashFiles.find((p) => p.endsWith("tokens.css")), "utf8").split("\n")[0];
      assert.equal(r18Header.slice(2, -2).includes("/*"), false);
      assert.equal(r18Header.slice(2, -2).includes("*/"), false);
    }

    {
      const r1SelfFile = fileURLToPath(GUARDRAILS_MODULE_URL);
      // C-11 / #19-2: --plugin partial dark palette and conflicting mid-gray canvas both produce 0 contrastFailures
      for (const [label, colorsBody] of [
        ["dark-partial", "- `--color-canvas`: `#0f172a`\n- `--color-ink`: `#f8fafc`\n- `--color-primary`: `#60a5fa`\n"],
        ["midgray-canvas", "- `--color-canvas`: `#64748b`\n"],
      ]) {
        const pRepo = join(scratch, `r1-dm-${label}`);
        const pOut = join(scratch, `r1-dm-out-${label}`);
        mkdirSync(pRepo, { recursive: true });
        writeFileSync(join(pRepo, "package.json"), JSON.stringify({ name: `p-${label}`, dependencies: { react: "^19.0.0" } }));
        writeFileSync(join(pRepo, "DESIGN.md"), `# ${label}\n\n## Colors\n${colorsBody}`);
        const files = generateGuardrails({ targetDir: pRepo, outDir: pOut, plugin: true, pluginName: `p-${label}` });
        const dmFile = files.find((f) => f.endsWith("DESIGN.md"));
        const dmAudit = auditDesignMd(dmFile);
        assert.equal(dmAudit.summary.contrastFailures, 0, `C-11 (${label}): plugin DESIGN.md must have 0 contrastFailures: ${JSON.stringify(dmAudit.findings)}`);
      }

      // #19-8: @tailwindcss/vite infers tailwind stack in --plugin
      const r1TwV4 = join(scratch, "r1-tw-v4");
      const r1TwV4Out = join(scratch, "r1-tw-v4-out");
      mkdirSync(r1TwV4, { recursive: true });
      writeFileSync(join(r1TwV4, "package.json"), JSON.stringify({ name: "tw-v4", devDependencies: { "@tailwindcss/vite": "^4.0.0" } }));
      writeFileSync(join(r1TwV4, "Card.tsx"), 'export const Card = () => <div className="bg-[#ff00aa]" />;\n');
      const twV4Files = generateGuardrails({ targetDir: r1TwV4, outDir: r1TwV4Out, plugin: true });
      const twV4Checker = twV4Files.find((f) => f.endsWith("check-design-discipline.mjs"));
      assert.equal(runGate(twV4Checker, r1TwV4).status, 1, "#19-8: @tailwindcss/vite plugin checker must gate Tailwind arbitrary classes");

      // C-25 / #19-3: --out . and --plugin --out <targetDir> succeed
      const r1DotTarget = join(scratch, "r1-dot-target");
      const r1DotOut = join(scratch, "r1-dot-out");
      mkdirSync(r1DotTarget, { recursive: true });
      mkdirSync(r1DotOut, { recursive: true });
      const r1DotCli = spawnSync(process.execPath, [r1SelfFile, r1DotTarget, "--out", "."], { cwd: r1DotOut, encoding: "utf8" });
      assert.equal(r1DotCli.status, 0, `C-25: --out . must succeed: ${r1DotCli.stderr}`);
      const r1SameTarget = join(scratch, "r1-same-plugin");
      mkdirSync(r1SameTarget, { recursive: true });
      writeFileSync(join(r1SameTarget, "package.json"), JSON.stringify({ name: "same-plugin" }));
      const r1SameCli = spawnSync(process.execPath, [r1SelfFile, r1SameTarget, "--plugin", "--out", r1SameTarget], { encoding: "utf8" });
      assert.equal(r1SameCli.status, 0, `C-25: --plugin --out <targetDir> must succeed: ${r1SameCli.stderr}`);

      // #19-9: atomic pre-validation on guardrails & --llms-txt --llms-full
      const r1SymOut = join(scratch, "r1-sym-atomic");
      mkdirSync(r1SymOut, { recursive: true });
      const r1SecYml = join(scratch, "r1-secret.yml");
      writeFileSync(r1SecYml, "keep: true\n");
      if (trySymlink(r1SecYml, join(r1SymOut, "dsaf-regression-gate.yml"), "file")) {
        assert.throws(() => generateGuardrails({ targetDir: r1DotTarget, outDir: r1SymOut }), /symlink/i);
        assert.equal(existsSync(join(r1SymOut, "check-design-discipline.mjs")), false, "#19-9: check-design-discipline.mjs must not be written when sibling is symlink");
      }

      const r1LlmsOut = join(scratch, "r1-llms-atomic");
      mkdirSync(r1LlmsOut, { recursive: true });
      const r1SecFull = join(scratch, "r1-secret-full.txt");
      writeFileSync(r1SecFull, "keep\n");
      if (trySymlink(r1SecFull, join(r1LlmsOut, "llms-full.txt"), "file")) {
        assert.throws(() => generateGuardrails({ targetDir: r1DotTarget, outDir: r1LlmsOut, llmsTxt: true, llmsFull: true }), /symlink/i);
        assert.equal(existsSync(join(r1LlmsOut, "llms.txt")), false, "#19-9: llms.txt must not be written when llms-full.txt is symlink");
      }

      // #19-11 & C-38: CLI arg sanitization, regular-file target rejection, --plugin+--llms-txt rejection, @apply under css stack, EACCES exit 2
      const escFlagRun = spawnSync(process.execPath, [r1SelfFile, `--bad\x1b[31mflag`], { encoding: "utf8" });
      assert.equal(escFlagRun.status, 2);
      assert.equal(escFlagRun.stderr.includes("\x1b"), false, "#19-11a: CLI parse error must escape ANSI");
      const r1FileTarget = join(scratch, "r1-file-target.txt");
      writeFileSync(r1FileTarget, "not a dir\n");
      assert.equal(spawnSync(process.execPath, [r1SelfFile, r1FileTarget, "--out", r1DotOut], { encoding: "utf8" }).status, 2, "#19-11b: regular file target must exit 2");
      assert.equal(spawnSync(process.execPath, [r1SelfFile, r1DotTarget, "--plugin", "--llms-txt"], { encoding: "utf8" }).status, 2, "#19-11c: --plugin + --llms-txt must exit 2");
      // Flags the selected output would ignore are refused with exit 2, not dropped.
      for (const extra of [
        ["--llms-txt", "--stack", "css"],
        ["--llms-full", "--mode", "P"],
        ["--llms-txt", "--design-md"],
        ["--llms-txt", "--plugin-name", "x"],
        ["--plugin", "--design-md", "--out", join(scratch, "ign-plugin-out")],
        ["--out", join(scratch, "ign-pn-out"), "--plugin-name", "x"],
      ]) {
        const ignRun = spawnSync(process.execPath, [r1SelfFile, r1DotTarget, ...extra], { encoding: "utf8" });
        assert.equal(ignRun.status, 2, `ignored flag combination must exit 2: ${extra.join(" ")}`);
        assert.match(ignRun.stderr, /cannot be combined|requires --plugin/);
      }

      // The generated workflow and rules call the checker in the actual --out directory (relative to the target,
      // POSIX separators); an --out outside the target keeps the default .dsaf-guardrails.
      {
        const wfTarget = join(scratch, "wf-out-target");
        mkdirSync(wfTarget, { recursive: true });
        for (const [outRel, expectRun, expectDoc] of [
          [".dsaf-guardrails", "run: node .dsaf-guardrails/check-design-discipline.mjs .", "`node .dsaf-guardrails/check-design-discipline.mjs`"],
          [join("tools", "guard"), "run: node tools/guard/check-design-discipline.mjs .", "`node tools/guard/check-design-discipline.mjs`"],
          ["my guard", "run: |\n          node 'my guard/check-design-discipline.mjs' .", "`node 'my guard/check-design-discipline.mjs'`"],
        ]) {
          generateGuardrails({ targetDir: wfTarget, outDir: join(wfTarget, outRel) });
          const wfYml = readFileSync(join(wfTarget, outRel, "dsaf-regression-gate.yml"), "utf8");
          assert.ok(wfYml.includes(expectRun), `workflow uses the --out path (${outRel}): ${wfYml}`);
          assert.ok(readFileSync(join(wfTarget, outRel, "AGENTS-dsaf-rules.md"), "utf8").includes(expectDoc), `rules use the --out path (${outRel})`);
        }
        const wfOutside = join(scratch, "wf-out-outside");
        generateGuardrails({ targetDir: wfTarget, outDir: wfOutside });
        assert.ok(readFileSync(join(wfOutside, "dsaf-regression-gate.yml"), "utf8").includes("run: node .dsaf-guardrails/check-design-discipline.mjs ."), "an --out outside the target keeps the default path");
      }

      // C2-02: --plugin normalizes case-variant & mode-prefixed DESIGN.md palette keys before contrast check
      {
        for (const [tag, yamlColors] of [
          ["case", '  Canvas: "#000000"\n  Ink: "#000000"'],
          ["light-prefix", '  light-ink: "#ffffff"\n  light-canvas: "#ffffff"'],
          ["dark-case", '  dark:\n    Canvas: "#ffffff"\n    Ink: "#ffffff"'],
        ]) {
          const r2PlugRepo = join(scratch, `r2-plug-${tag}`);
          const r2PlugOut = join(scratch, `r2-plug-out-${tag}`);
          mkdirSync(r2PlugRepo, { recursive: true });
          writeFileSync(join(r2PlugRepo, "DESIGN.md"), `---\nname: Demo\ncolors:\n${yamlColors}\n---\n\n# Demo\n`);
          const plugFiles = generateGuardrails({ targetDir: r2PlugRepo, outDir: r2PlugOut, plugin: true });
          const dmOut = plugFiles.find((p) => p.endsWith("DESIGN.md"));
          assert.ok(dmOut, `C2-02 (${tag}): plugin must emit DESIGN.md`);
          const dmRes = auditDesignMd(dmOut, { skipExternalRefs: true });
          assert.equal(dmRes.summary.contrastFailures, 0, `C2-02 (${tag}): emitted DESIGN.md must have 0 contrastFailures, got ${dmRes.summary.contrastFailures}: ${JSON.stringify(dmRes.findings)}`);
        }
        const r2PlugGood = join(scratch, "r2-plug-good");
        const r2PlugGoodOut = join(scratch, "r2-plug-good-out");
        mkdirSync(r2PlugGood, { recursive: true });
        writeFileSync(join(r2PlugGood, "DESIGN.md"), '---\nname: Good\ncolors:\n  Canvas: "#ffffff"\n  Ink: "#0f172a"\n  light-primary: "#1e40af"\n---\n\n# Good\n');
        const goodFiles = generateGuardrails({ targetDir: r2PlugGood, outDir: r2PlugGoodOut, plugin: true });
        const goodDm = goodFiles.find((p) => p.endsWith("DESIGN.md"));
        const goodDmRes = auditDesignMd(goodDm, { skipExternalRefs: true });
        assert.equal(goodDmRes.summary.contrastFailures, 0, "C2-02 clean control: valid case/light-prefixed palette emits 0 contrastFailures");
        assert.match(readFileSync(goodDm, "utf8"), /primary:\s*"#1e40af"/i, "C2-02 clean control: valid light-primary is preserved");
      }

      // C2-23 & C2-24: CRLF DESIGN.md in llms-full.txt has no \x0d, and case-colliding --llms-txt --llms-full --out rejects on darwin/win32
      {
        const r2LlmsDir = join(scratch, "r2-llms-crlf");
        mkdirSync(r2LlmsDir, { recursive: true });
        writeFileSync(join(r2LlmsDir, "DESIGN.md"), "---\r\nname: Demo\r\n---\r\n\r\n# Demo\r\n\r\nBody line\r\n");
        const crlfFullOut = join(scratch, "r2-llms-full-crlf.txt");
        const crlfRes = spawnSync(process.execPath, [r1SelfFile, r2LlmsDir, "--llms-full", "--out", crlfFullOut], { encoding: "utf8" });
        assert.equal(crlfRes.status, 0, `C2-23: --llms-full failed: ${crlfRes.stderr}`);
        const crlfText = readFileSync(crlfFullOut, "utf8");
        assert.equal(crlfText.includes("\\x0d"), false, "C2-23: CRLF DESIGN.md must not emit literal \\x0d in llms-full.txt");
        assert.match(crlfText, /name: Demo\n/);

        const colOutDir = join(scratch, "r2-llms-col");
        mkdirSync(colOutDir, { recursive: true });
        if (process.platform === "darwin" || process.platform === "win32") {
          const colRun = spawnSync(process.execPath, [r1SelfFile, r2LlmsDir, "--llms-txt", "--llms-full", "--out", join(colOutDir, "LLMS-FULL.TXT")], { encoding: "utf8" });
          assert.equal(colRun.status, 2, `C2-24: case-colliding --llms-txt --llms-full --out must exit 2: ${colRun.stdout}\n${colRun.stderr}`);
          assert.match(colRun.stderr, /collide/i);
        }
        const okLlmsRun = spawnSync(process.execPath, [r1SelfFile, r2LlmsDir, "--llms-txt", "--llms-full", "--out", join(colOutDir, "custom-llms.txt")], { encoding: "utf8" });
        assert.equal(okLlmsRun.status, 0, `C2-24 clean control: distinct --out must exit 0: ${okLlmsRun.stderr}`);
      }

      // C3-12: --plugin strips UTF-8 BOM from package.json before JSON.parse
      {
        const bomPlugRepo = join(scratch, "r3-bom-plug");
        const bomPlugOut = join(scratch, "r3-bom-plug-out");
        mkdirSync(bomPlugRepo, { recursive: true });
        writeFileSync(join(bomPlugRepo, "package.json"), `\uFEFF${JSON.stringify({ name: "@acme/ui-tokens" })}`);
        const plugFiles = generateGuardrails({ targetDir: bomPlugRepo, outDir: bomPlugOut, plugin: true });
        const plugManifest = plugFiles.find((f) => f.endsWith("plugin.json"));
        assert.ok(plugManifest, "C3-12: plugin manifest must be generated");
        assert.equal(JSON.parse(readFileSync(plugManifest, "utf8")).name, "acme-ui-tokens-ds-plugin", "C3-12: BOM-prefixed package.json#name must drive plugin name");

        const plainPlugRepo = join(scratch, "r3-plain-plug");
        const plainPlugOut = join(scratch, "r3-plain-plug-out");
        mkdirSync(plainPlugRepo, { recursive: true });
        writeFileSync(join(plainPlugRepo, "package.json"), JSON.stringify({ name: "@acme/ui-tokens" }));
        const plainFiles = generateGuardrails({ targetDir: plainPlugRepo, outDir: plainPlugOut, plugin: true });
        const plainManifest = plainFiles.find((f) => f.endsWith("plugin.json"));
        assert.equal(JSON.parse(readFileSync(plainManifest, "utf8")).name, "acme-ui-tokens-ds-plugin", "C3-12 clean control: non-BOM package.json#name matches");
      }

      // C6-13: UTF-16LE/BE package.json, DESIGN.md & CSS decoding in compileDsPlugin & compileLlmsFullTxt + embedded decodeSourceBytes S6-04 parity
      const toU16Le = (s) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);
      const toU16Be = (s) => {
        const b = Buffer.from(s, "utf16le");
        b.swap16();
        return Buffer.concat([Buffer.from([0xfe, 0xff]), b]);
      };
      const u16Repo = join(scratch, "r6-c613-u16-repo");
      const u16PlugOut = join(scratch, "r6-c613-u16-plugin");
      const u16LlmsOut = join(scratch, "r6-c613-llms-full.txt");
      mkdirSync(join(u16Repo, "src"), { recursive: true });
      writeFileSync(join(u16Repo, "package.json"), toU16Le(JSON.stringify({ name: "@u16/brand-ui", dependencies: { react: "^19.0.0" } })));
      writeFileSync(
        join(u16Repo, "DESIGN.md"),
        toU16Be('---\nname: "U16 Brand"\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n  primary: "#7c2d12"\n---\n# U16 Brand\n')
      );
      writeFileSync(join(u16Repo, "src/tokens.css"), toU16Le(":root {\n  --brand-accent: #7c2d12;\n}\n"));
      const u16Files = generateGuardrails({ targetDir: u16Repo, outDir: u16PlugOut, plugin: true });
      const u16PluginJson = JSON.parse(readFileSync(u16Files.find((f) => f.endsWith("plugin.json")), "utf8"));
      assert.equal(u16PluginJson.name, "u16-brand-ds-plugin", "C6-13: UTF-16BE DESIGN.md / UTF-16LE package.json must drive plugin.json name");
      const u16TokensCss = readFileSync(u16Files.find((f) => f.endsWith("tokens.css")), "utf8");
      assert.ok(u16TokensCss.includes("--brand-accent: #7c2d12"), "C6-13: UTF-16LE CSS vars must be extracted into tokens.css");
      const u16DmRes = auditDesignMd(u16Files.find((f) => f.endsWith("DESIGN.md")), { skipExternalRefs: true });
      assert.equal(u16DmRes.summary.contrastFailures, 0, "C6-13: UTF-16 plugin DESIGN.md must have 0 contrastFailures");

      generateGuardrails({ targetDir: u16Repo, outFile: u16LlmsOut, llmsFull: true });
      const u16LlmsText = readFileSync(u16LlmsOut, "utf8");
      assert.ok(u16LlmsText.includes("#7c2d12"), "C6-13: llms-full.txt must decode UTF-16BE DESIGN.md");
      assert.equal(u16LlmsText.includes("\uFFFD"), false, "C6-13: llms-full.txt must not emit replacement char from UTF-16");
      assert.equal(u16LlmsText.includes("\u0000"), false, "C6-13: llms-full.txt must not emit NUL bytes from UTF-16");
      assert.equal(u16LlmsText.includes("\\x00"), false, "C6-13: llms-full.txt must not emit escaped NUL bytes");

      // Binary package.json / DESIGN.md / CSS skipped cleanly without corrupting outputs
      const binRepo = join(scratch, "r6-c613-bin-repo");
      const binPlugOut = join(scratch, "r6-c613-bin-plugin");
      const binLlmsOut = join(scratch, "r6-c613-bin-llms-full.txt");
      mkdirSync(join(binRepo, "src"), { recursive: true });
      writeFileSync(join(binRepo, "package.json"), Buffer.from([0x7b, 0x00, 0x00, 0x01, 0x02, 0x7d]));
      writeFileSync(join(binRepo, "DESIGN.md"), Buffer.from([0x23, 0x20, 0x00, 0x00, 0x01, 0x02, 0x62, 0x69, 0x6e]));
      writeFileSync(join(binRepo, "src/bad.css"), Buffer.from([0x2e, 0x61, 0x00, 0x00, 0x01, 0x02, 0x7b, 0x7d]));
      const binFiles = generateGuardrails({ targetDir: binRepo, outDir: binPlugOut, plugin: true });
      assert.equal(binFiles.length, 5, "C6-13: binary repo files must be skipped cleanly in compileDsPlugin");
      generateGuardrails({ targetDir: binRepo, outFile: binLlmsOut, llmsFull: true });
      const binLlmsText = readFileSync(binLlmsOut, "utf8");
      assert.equal(binLlmsText.includes("\uFFFD"), false);
      assert.equal(binLlmsText.includes("\u0000"), false);

        // #323 item 7: compileLlmsFullTxt applies darwin/win32 case-insensitive containment on relative(realRoot, realDm)
        const r8MixProj = join(scratch, "r8-MixCase-Proj");
        mkdirSync(r8MixProj, { recursive: true });
        writeFileSync(join(r8MixProj, "package.json"), JSON.stringify({ name: "r8-mixcase" }));
        writeFileSync(join(r8MixProj, "DESIGN.md"), "# Design Tokens\n--brand: #abcdef;\n");
        const llmsTarget =
          process.platform === "darwin" || process.platform === "win32"
            ? join(scratch, "r8-mixcase-proj")
            : r8MixProj;
        const llmsFullOut = join(scratch, "r8-llms-full.txt");
        const tLlms0 = performance.now();
        generateGuardrails({ targetDir: llmsTarget, outFile: llmsFullOut, llmsFull: true });
        const llmsDt = performance.now() - tLlms0;
        assert.ok(llmsDt <= budgetMs(5000), `R8 #323-7: llms-full generation took ${llmsDt.toFixed(1)}ms (> 5000ms)`);
        const llmsBody = readFileSync(llmsFullOut, "utf8");
        assert.match(llmsBody, /--brand: #abcdef/, "R8 #323-7: llms-full.txt must embed DESIGN.md");
        assert.ok(llmsBody.includes(`v${GENERATOR_VERSION}`), "R8 #323-7: expected GENERATOR_VERSION parity in llms-full.txt");
    }
}

export async function runSelfTest(ctx) {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-guardrails-test-"));
  try {
    const [checker, cssChecker] = ["react", "css"].map((stack) => ctx.generateGuardrails({ outDir: join(scratch, `gate-${stack}`), stack })[0]);
    testBundler(scratch);
    testScannerAgreement(scratch, { react: checker, css: cssChecker });
    testChecker(scratch, checker);
    testGenerator(scratch, ctx);
    console.log(`GENERATE_GUARDRAILS_SELF_TEST_PASSED (v${ctx.GENERATOR_VERSION} bundled checker = scanner + file selection + limits + 3-tier + SARIF + DESIGN.md + plugin + llms.txt)`);
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
