#!/usr/bin/env node
/**
 * Published JSON Schemas vs real output (roadmap A8). Run: node --test tests/schemas/run.mjs
 *
 * Every case in `cases.mjs` runs its command on a temp copy of `fixture/` with SOURCE_DATE_EPOCH set and the output is
 * validated against `schemas/<name>.schema.json`. The same cases run a second time with another repo laid over the
 * fixture, so a schema is checked against more than one shape of output. Cases marked `golden` are also compared with
 * `golden/<case>.json` (paths, temp dir and package version masked).
 *
 *   UPDATE_GOLDEN=1      rewrite the golden files instead of comparing
 *   DSAF_SCHEMA_SLOW=1   also run the slow cases (`dsaf integrity --json` re-runs every self-test, about 2 minutes)
 *   NODE_PATH=...        if `playwright` resolves, the browser cases run; if `ajv` resolves, every output is cross-checked with it
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CASES, REPO_ROOT, makeWorkspace, normalise, runCase } from "./cases.mjs";
import { validate } from "./validate.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA_DIR = join(REPO_ROOT, "schemas");
const require = createRequire(join(REPO_ROOT, "package.json"));
const optional = (id) => {
  try {
    return require(id);
  } catch {
    return null;
  }
};
const hasPlaywright = Boolean(optional("playwright") || optional("@playwright/test"));
const Ajv = optional("ajv/dist/2020");
const ajv = Ajv ? new (Ajv.default || Ajv)({ strict: false, allErrors: true }) : null;

const schemaFiles = readdirSync(SCHEMA_DIR).filter((f) => f.endsWith(".schema.json")).sort();
const schemas = Object.fromEntries(schemaFiles.map((f) => [f.replace(/\.schema\.json$/, ""), JSON.parse(readFileSync(join(SCHEMA_DIR, f), "utf8"))]));

function check(name, json) {
  const schema = schemas[name];
  assert.ok(schema, `schemas/${name}.schema.json is missing`);
  assert.deepEqual(validate(json, schema).slice(0, 20), [], `output does not match schemas/${name}.schema.json`);
  if (ajv) {
    const fn = ajv.getSchema(schema.$id) || ajv.compile(schema);
    assert.ok(fn(json), `ajv disagrees with tests/schemas/validate.mjs: ${JSON.stringify((fn.errors || []).slice(0, 5))}`);
  }
}

const workspaces = [
  { label: "fixture", ws: makeWorkspace(), golden: true },
  { label: "fixture + mode-s-ds", ws: makeWorkspace(join(REPO_ROOT, "fixtures/synthetic/mode-s-ds")), golden: false },
];
after(() => workspaces.forEach((w) => w.ws.cleanup()));

for (const { label, ws, golden } of workspaces) {
  for (const c of CASES) {
    const skip = c.slow && !process.env.DSAF_SCHEMA_SLOW ? "slow: set DSAF_SCHEMA_SLOW=1" : c.browser && !hasPlaywright ? "Playwright is not resolvable (set NODE_PATH)" : c.browser && !golden ? "browser cases run once" : c.slow && !golden ? "slow cases run once" : false;
    test(`${c.name} matches ${c.schema} (${label})`, { skip }, () => {
      const { json, text } = runCase(c, ws);
      check(c.schema, json);
      // ponytail: goldens hold POSIX paths, so they are compared on POSIX only; normalise separators if Windows goldens are ever wanted.
      if (!c.golden || !golden || process.platform === "win32") return;
      const file = join(HERE, "golden", `${c.name}.json`);
      const actual = normalise(text, ws.tmp);
      if (process.env.UPDATE_GOLDEN) return writeFileSync(file, actual);
      assert.ok(existsSync(file), `missing golden ${c.name}.json (run with UPDATE_GOLDEN=1)`);
      assert.equal(actual, readFileSync(file, "utf8"), `output differs from tests/schemas/golden/${c.name}.json (intended? run with UPDATE_GOLDEN=1)`);
    });
  }
}

test("every schema is well-formed, inside the validator's subset, and exercised by a case", () => {
  for (const [name, schema] of Object.entries(schemas)) {
    assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema", name);
    assert.equal(schema.$id, `https://cyberskill-official.github.io/dsaf/schemas/${name}.schema.json`, name);
    assert.equal(schema.additionalProperties, true, `${name}: top level must stay open (fields are added within a version)`);
    assert.equal(schema.properties.schema.const, name.replace(/-(\d+)$/, "/$1"), name);
    assert.ok(CASES.some((c) => c.schema === name), `${name}: no case in tests/schemas/cases.mjs`);
    // An object that satisfies nothing: the only complaints may be about the instance, never about an unsupported keyword.
    assert.deepEqual(validate({}, schema).filter((e) => e.includes("outside the supported subset")), [], name);
  }
  const listed = readFileSync(join(REPO_ROOT, "docs/schemas.md"), "utf8");
  for (const f of schemaFiles) assert.ok(listed.includes(f), `docs/schemas.md does not list ${f}`);
});

test("validator rejects what the schemas forbid", () => {
  const s = schemas["dsaf-error-1"];
  const ok = { schema: "dsaf-error/1", error: { code: "internal_error", message: "x", exitCode: 3 }, extra: 1 };
  assert.deepEqual(validate(ok, s), []);
  assert.equal(validate({ ...ok, schema: "dsaf-error/2" }, s).length, 1);
  assert.equal(validate({ ...ok, error: { ...ok.error, code: "oops" } }, s).length, 1);
  assert.equal(validate({ ...ok, error: { code: "internal_error", exitCode: 3 } }, s).length, 1);
  assert.equal(validate({ ...ok, error: "text" }, s).length, 1);
  const sub = { type: "object", properties: { n: { type: "integer", minimum: 0 }, v: { anyOf: [{ type: "string", pattern: "^a" }, { type: "null" }] }, r: { $ref: "#/$defs/t" } }, additionalProperties: false, $defs: { t: { oneOf: [{ const: 1 }, { type: "array", items: { type: "boolean" } }] } } };
  assert.deepEqual(validate({ n: 1, v: "ab", r: [true] }, sub), []);
  assert.equal(validate({ n: -1, v: "b", r: [1], z: 0 }, sub).length, 4);
  assert.equal(validate({}, { format: "date" }).length, 1, "unknown keywords are reported, not ignored");
});
