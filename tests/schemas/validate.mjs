/**
 * Minimal JSON Schema validator for `schemas/*.schema.json` (zero dependencies).
 * Supported keywords — keep the schemas inside this subset: type, required, properties, additionalProperties,
 * items, minItems, enum, const, pattern, minimum, maximum, anyOf, oneOf, $ref to a local `#/$defs/<name>`.
 * Annotations ($schema, $id, $defs, title, description, deprecated) are ignored; any other keyword is an error, so a schema
 * cannot silently rely on something this validator does not check.
 */
const KNOWN = new Set(["$schema", "$id", "$defs", "$ref", "title", "description", "deprecated", "type", "required", "properties", "additionalProperties", "items", "minItems", "enum", "const", "pattern", "minimum", "maximum", "anyOf", "oneOf"]);

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
const isType = (v, t) => (t === "integer" ? Number.isInteger(v) : typeOf(v) === t);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Returns a list of "<path>: <problem>" strings for static schema structure (keywords + local $defs refs) across nested subschemas. */
export function validateSchemaSubset(schema, root = schema, path = "$") {
  const errors = [];
  if (schema === true || schema === false || !schema || typeof schema !== "object") return errors;
  for (const k of Object.keys(schema)) {
    if (!KNOWN.has(k)) errors.push(`${path}: schema keyword '${k}' is outside the supported subset`);
  }
  if (schema.$ref !== undefined) {
    const m = /^#\/\$defs\/([^/]+)$/.exec(schema.$ref);
    const target = m && root.$defs && Object.hasOwn(root.$defs, m[1]) ? root.$defs[m[1]] : undefined;
    if (target === undefined) errors.push(`${path}: unresolved $ref '${schema.$ref}'`);
  }
  if (schema.properties && typeof schema.properties === "object") {
    for (const [k, v] of Object.entries(schema.properties)) {
      errors.push(...validateSchemaSubset(v, root, `${path}.properties.${k}`));
    }
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    errors.push(...validateSchemaSubset(schema.additionalProperties, root, `${path}.additionalProperties`));
  }
  if (schema.items && typeof schema.items === "object") {
    errors.push(...validateSchemaSubset(schema.items, root, `${path}.items`));
  }
  for (const key of ["anyOf", "oneOf"]) {
    if (Array.isArray(schema[key])) {
      schema[key].forEach((sub, idx) => errors.push(...validateSchemaSubset(sub, root, `${path}.${key}[${idx}]`)));
    }
  }
  if (schema.$defs && typeof schema.$defs === "object") {
    for (const [k, v] of Object.entries(schema.$defs)) {
      errors.push(...validateSchemaSubset(v, root, `${path}.$defs.${k}`));
    }
  }
  return errors;
}

/** Returns a list of "<path>: <problem>" strings; empty means valid. */
export function validate(value, schema, root = schema, path = "$") {
  const errors = [];
  if (schema === true) return errors;
  if (schema === false) return [`${path}: not allowed`];
  for (const k of Object.keys(schema)) if (!KNOWN.has(k)) errors.push(`${path}: schema keyword '${k}' is outside the supported subset`);
  if (schema.$ref !== undefined) {
    const m = /^#\/\$defs\/([^/]+)$/.exec(schema.$ref);
    const target = m && root.$defs && Object.hasOwn(root.$defs, m[1]) ? root.$defs[m[1]] : undefined;
    if (target === undefined) errors.push(`${path}: unresolved $ref '${schema.$ref}'`);
    else errors.push(...validate(value, target, root, path));
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => isType(value, t))) errors.push(`${path}: expected ${types.join("|")}, got ${typeOf(value)}`);
  }
  if (schema.const !== undefined && !same(value, schema.const)) errors.push(`${path}: expected ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  if (schema.enum !== undefined && !schema.enum.some((e) => same(e, value))) errors.push(`${path}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  if (schema.pattern !== undefined && typeof value === "string" && !new RegExp(schema.pattern, "u").test(value)) errors.push(`${path}: ${JSON.stringify(value)} does not match /${schema.pattern}/`);
  if (schema.minimum !== undefined && typeof value === "number" && value < schema.minimum) errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
  if (schema.maximum !== undefined && typeof value === "number" && value > schema.maximum) errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
  for (const key of ["anyOf", "oneOf"]) {
    if (schema[key] === undefined) continue;
    const ok = schema[key].filter((s) => validate(value, s, root, path).length === 0).length;
    if (key === "anyOf" ? ok === 0 : ok !== 1) errors.push(`${path}: matches ${ok} of ${schema[key].length} ${key} branches`);
  }
  if (typeOf(value) === "object") {
    for (const req of schema.required || []) if (!Object.hasOwn(value, req)) errors.push(`${path}: missing required '${req}'`);
    for (const [k, v] of Object.entries(value)) {
      const sub = schema.properties && Object.hasOwn(schema.properties, k) ? schema.properties[k] : schema.additionalProperties;
      if (sub !== undefined) errors.push(...validate(v, sub, root, `${path}.${k}`));
    }
  }
  if (typeOf(value) === "array") {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: length ${value.length} < minItems ${schema.minItems}`);
    if (schema.items !== undefined) value.forEach((v, i) => errors.push(...validate(v, schema.items, root, `${path}[${i}]`)));
  }
  return errors;
}
