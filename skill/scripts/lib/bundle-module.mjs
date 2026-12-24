/**
 * Bundles one ES module of this directory tree and everything it needs into a single standalone source text (zero
 * external dependencies). `dsaf guardrails` uses it to print the discipline checker from the scanner's own source.
 *
 * It is not a general JavaScript bundler. It relies on how these modules are written: every top-level statement starts in
 * column 0 and declares one name (`function`, `class`, `const`, `let`), imports are named, default or `* as`. Whatever
 * it cannot read or resolve is an error, never a guess, so a bundle is either complete or not produced.
 *
 * A declaration is taken when code already taken mentions its name. Mentions are found by name, not by scope, so a
 * local variable that shares a name with a top-level declaration can pull that declaration in: larger, never wrong.
 */
import { readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import vm from "node:vm";

const parses = (src) => {
  try {
    new vm.Script(src);
    return true;
  } catch {
    return false;
  }
};
const unexported = (src) => src.replace(/^export\s+(?=(?:const|let|function|class|async)\b)/, "");
// `"main"` and `"main nav"` are left out: a name cannot stand directly before a quote in code, so that is always text.
const namesIn = (src) => new Set(src.replace(/(["'])[\w$ ]*\1/g, "").match(/(?:(?<=\.\.\.)|(?<![\w$.]))[A-Za-z_$][\w$]*/g));

/** Split a module into its top-level statements. */
function readStatements(file) {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const statements = [];
  const startsStatement = (line) => /^[^\s/#}\])]/.test(line);
  for (let i = 0; i < lines.length; ) {
    if (!startsStatement(lines[i])) {
      i++;
      continue;
    }
    // The statement ends before the next column-0 start (or comment) at which the text so far is complete.
    let end = i + 1;
    let text = "";
    for (; ; end++) {
      while (end < lines.length && !startsStatement(lines[end]) && !/^\/[/*]/.test(lines[end])) end++;
      text = lines.slice(i, end).join("\n").trimEnd();
      if (/^(?:import\b(?!\()|export\s*[{*])[^;]*;$/.test(text)) break;
      if (parses(unexported(text).replace(/^export default\b/, "0,").replace(/\bimport\.meta\b/g, "import_meta"))) break;
      if (end >= lines.length) throw new Error(`${basename(file)}:${i + 1}: cannot find the end of this top-level statement`);
    }
    statements.push({ line: i + 1, text });
    i = end;
  }
  return statements;
}

const bindingList = (list) =>
  list
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => p.split(/\s+as\s+/))
    .map(([name, local = name]) => ({ name, local }));

function readModule(file, id) {
  const mod = { file, id, statements: readStatements(file), declared: new Map(), imports: new Map(), reexports: new Map(), sideEffectImports: [] };
  for (const st of mod.statements) {
    const fail = (why) => {
      throw new Error(`${id}:${st.line}: ${why}: ${st.text.slice(0, 80)}`);
    };
    let m;
    if ((m = /^import\s+(?:(\{[^}]*\}|\*\s+as\s+[\w$]+|[\w$]+)\s+from\s+)?"([^"]+)";$/.exec(st.text))) {
      st.kind = "import";
      const [, what, from] = m;
      if (!what) mod.sideEffectImports.push(from);
      else if (what[0] === "{") for (const b of bindingList(what.slice(1, -1))) mod.imports.set(b.local, { from, name: b.name });
      else if (what[0] === "*") mod.imports.set(what.split(/\s+/).pop(), { from, name: "*" });
      else mod.imports.set(what, { from, name: "default" });
    } else if ((m = /^export\s*\{([^}]*)\}(?:\s*from\s*"([^"]+)")?;$/.exec(st.text))) {
      st.kind = "export";
      for (const b of bindingList(m[1])) mod.reexports.set(b.local, { from: m[2] || null, name: b.name });
    } else if ((m = /^(?:export\s+)?(?:(?:async\s+)?function\s*\*?|class)\s+([\w$]+)/.exec(st.text)) || (m = /^(?:export\s+)?(?:const|let)\s+([\w$]+)\s*(?=[=;])/.exec(st.text))) {
      // `0 ? a = 1, b = 2 : 0` does not parse: a second declarator would be a name this module does not know about.
      const init = /^(?:export\s+)?(?:const|let)\s+[\w$]+\s*=([\s\S]*);\s*(?:\/\/.*)?$/.exec(st.text);
      if (init && !parses(`0 ? ${init[1].replace(/\bimport\.meta\b/g, "import_meta")}\n: 0`)) fail("unsupported declaration (one name per statement)");
      st.kind = "declaration";
      st.name = m[1];
      if (mod.declared.has(st.name)) fail("declared twice");
      mod.declared.set(st.name, st);
    } else if (/^if\s*\(/.test(st.text) && /\b(?:isDirectCliEntry|process\.argv)\b/.test(st.text)) {
      st.kind = "cli"; // starts the module's own command line; never part of what another module uses
    } else if (/^(?:for|if)\s*\(|^\{|^[\w$]+(?:\.[\w$]+)*\(/.test(st.text)) {
      st.kind = "effect"; // fills or registers something declared above it
    } else if (/^export (?:default\b|\*)/.test(st.text)) {
      st.kind = "unsupported";
    } else fail("unsupported top-level statement");
  }
  return mod;
}

/**
 * Drop whole comment lines, blank lines and indentation, where that cannot change a string: with a line holding
 * `//` and an invalid escape put before every line, the text still parses only if no line starts inside a template
 * literal (or a continued string), because there the escape is an error. Otherwise the text stays as written, and so
 * does text with a multi-line String.raw template, where the escape is allowed (no other tag is used in these modules).
 */
function compact(src) {
  const lines = src.split("\n");
  if (/\.raw`[^`]*\n/.test(src) || (/[`\\]/.test(src) && !parses(lines.join("\n//\\u\n").replace(/\bimport\.meta\b/g, "import_meta")))) return src;
  return lines.map((l) => l.trim()).filter((l) => l && !l.startsWith("//")).join("\n");
}

/**
 * @param {string} entryFile the program: taken whole, command line included
 * @param {object} [opts]
 * @param {Record<string, Record<string, string>>} [opts.replace] module (path relative to `rootDir`) -> declared name ->
 *   source text used in place of that declaration. The replaced code and what only it needs are left out.
 * @param {string[]} [opts.ignoreImports] side-effect imports (`import "./x.mjs"`) that the program does not need
 * @param {string} [opts.rootDir]
 */
export function bundleModule(entryFile, { replace = {}, ignoreImports = [], rootDir = dirname(entryFile) } = {}) {
  const modules = new Map();
  const load = (file) => {
    if (!modules.has(file)) {
      const id = relative(rootDir, file).replace(/\\/g, "/");
      const mod = { ...readModule(file, id), taken: new Set(), needs: new Set(), used: new Map(), exported: new Set() };
      for (const [name, text] of Object.entries(replace[id] || {})) {
        const st = mod.declared.get(name);
        if (!st) throw new Error(`${id}: nothing to replace, there is no top-level declaration of ${name}`);
        st.replacement = text;
      }
      for (const from of mod.sideEffectImports) if (!ignoreImports.includes(from)) throw new Error(`${id}: side-effect import of ${from} is not handled`);
      modules.set(file, mod);
    }
    return modules.get(file);
  };

  const entry = load(resolve(entryFile));
  const queue = [];
  const take = (mod, st, by) => {
    if (mod.taken.has(st)) return;
    mod.taken.add(st);
    st.takenBy = by;
    queue.push([mod, st]);
  };
  /** How the program came to need a statement, for error messages: `checkOne > scanUiContent > ...`. */
  const chain = (st) => (st.takenBy ? `${chain(st.takenBy)} > ` : "") + (st.name || "top level");
  // Find the statement that declares an export, through re-exports. Marks the export on the module that declares it.
  const resolveExport = (file, name, seenFrom) => {
    let mod;
    try {
      mod = load(file);
    } catch (err) {
      if (err?.code === "ENOENT") throw new Error(`${seenFrom}: imports ${name} from a missing module ${relative(rootDir, file)}`);
      throw err;
    }
    const re = mod.reexports.get(name);
    if (re?.from) return resolveExport(join(dirname(file), re.from), re.name, mod.id);
    const local = re ? re.name : name;
    const imp = mod.imports.get(local);
    if (re && imp) return resolveExport(join(dirname(file), imp.from), imp.name, mod.id);
    const st = mod.declared.get(local);
    if (!st || (!re && !/^export\b/.test(st.text))) throw new Error(`${seenFrom}: ${mod.id} has no export named ${name} that can be bundled`);
    if (/^export let\b/.test(st.text)) throw new Error(`${mod.id}: exported \`let\` ${name} cannot be bundled`);
    return { mod, st, local };
  };

  const externals = new Map();
  const visit = (mod, st) => {
    const text = compact(st.replacement ?? st.text);
    for (const name of namesIn(text)) {
      const own = mod.declared.get(name);
      if (own) take(mod, own, st);
      const imp = !own && mod.imports.get(name);
      if (!imp || mod.used.has(name)) continue;
      if (imp.from.startsWith("node:")) {
        if (!externals.has(imp.from)) externals.set(imp.from, `$${imp.from.slice(5).replace(/\W/g, "_")}`);
        mod.used.set(name, { scope: externals.get(imp.from), name: imp.name });
        continue;
      }
      if (!imp.from.startsWith(".") || imp.name === "*") throw new Error(`${mod.id}: import of ${name} from ${imp.from} cannot be bundled`);
      const target = resolveExport(join(dirname(mod.file), imp.from), imp.name, mod.id);
      target.mod.exported.add(target.local);
      mod.needs.add(target.mod);
      mod.used.set(name, { mod: target.mod, name: target.local });
      take(target.mod, target.st, st);
    }
  };
  for (const st of entry.statements) if (st.kind !== "import") take(entry, st);
  for (let pending = true; pending; ) {
    while (queue.length > 0) visit(...queue.shift());
    pending = false;
    // A module's top-level statements that touch what was taken from it run too. A replaced declaration is final.
    for (const mod of [...modules.values()]) {
      for (const st of mod.statements) {
        if (st.kind !== "effect" || mod.taken.has(st)) continue;
        const touched = [...namesIn(st.text)].map((n) => mod.declared.get(n)).filter((d) => d && mod.taken.has(d));
        if (!touched.some((d) => d.replacement === undefined) || touched.some((d) => d.replacement !== undefined)) continue;
        take(mod, st);
        pending = true;
      }
    }
  }

  // Modules in dependency order, each in its own scope, so equal names in two modules cannot meet.
  const order = [];
  const state = new Map();
  const place = (mod, path) => {
    if (state.get(mod) === "done") return;
    if (state.get(mod) === "open") throw new Error(`cannot bundle a circular import: ${[...path, mod.id].join(" -> ")}`);
    state.set(mod, "open");
    for (const dep of mod.needs) place(dep, [...path, mod.id]);
    state.set(mod, "done");
    order.push(mod);
  };
  place(entry, []);
  order.forEach((mod, i) => (mod.scope = `$m${i}`));

  const out = [...externals].sort(([a], [b]) => (a < b ? -1 : 1)).map(([from, scope]) => `import * as ${scope} from ${JSON.stringify(from)};`);
  for (const mod of order) {
    const body = [];
    const byScope = new Map();
    for (const [local, use] of mod.used) {
      const scope = use.scope || use.mod.scope;
      if (use.name === "*") body.push(`const ${local} = ${scope};`);
      else byScope.set(scope, [...(byScope.get(scope) || []), use.name === local ? local : `${use.name}: ${local}`]);
    }
    for (const [scope, names] of byScope) body.push(`const { ${names.sort().join(", ")} } = ${scope};`);
    for (const st of mod.statements) {
      if (!mod.taken.has(st)) continue;
      if (st.kind === "unsupported" || (mod !== entry && /\bimport\.meta\b/.test(st.replacement ?? st.text))) throw new Error(`${mod.id}:${st.line}: cannot be bundled: ${st.text.slice(0, 80)}\nneeded by: ${chain(st)}`);
      body.push(compact(st.replacement ?? unexported(st.text)));
    }
    if (mod === entry) out.push(`// ${mod.id}`, ...body);
    else out.push(`// ${mod.id}`, `const ${mod.scope} = (() => {`, ...body, `return { ${[...mod.exported].sort().join(", ")} };`, "})();");
  }
  return `${out.join("\n")}\n`;
}
