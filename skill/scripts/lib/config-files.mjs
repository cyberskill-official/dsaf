/**
 * What DSAF writes to the config files of other programs: the path of this install, and JSON in the layout of the file it
 * replaces. Kept out of command-manifest.mjs, which every command loads at startup.
 */
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { canonPathSimple } from "../command-manifest.mjs";

// The settings of Claude Code and Codex that move their user files. Claude Code then keeps ~/.claude.json in the same directory.
const CLIENT_DIR_ENV = { ".claude": "CLAUDE_CONFIG_DIR", ".codex": "CODEX_HOME" };

/**
 * The user-scope file of a client: `parts` below `home`, or below the directory that CLAUDE_CONFIG_DIR or CODEX_HOME names.
 * These say where the files of the user who runs DSAF are, so for any other `home` they do not count.
 */
export function userScopePath(home, parts, env = process.env) {
  const [first, ...rest] = parts;
  let dir = env[CLIENT_DIR_ENV[first === ".claude.json" ? ".claude" : first]]?.trim();
  try {
    if (dir && canonPathSimple(home) !== canonPathSimple(homedir())) dir = "";
  } catch {
    dir = ""; // no home directory
  }
  if (!dir) return join(resolve(home), ...parts);
  return join(resolve(dir), ...(first === ".claude.json" ? parts : rest));
}

/** The hook file that `dsaf hook install` writes for each client, below its target directory. */
export const HOOK_FILES = { claude: ".claude/settings.json", cursor: ".cursor/hooks.json", codex: ".codex/hooks.json" };

/**
 * Where the config file `rel` of a client is for a target directory: the user's file when that is the home directory (`--dir ~`),
 * else the one of the project. `root` is the directory that the file must not lead out of, and `label` how to call the file.
 */
export function clientFile(dir, rel) {
  const path = userScopePath(dir, rel.split("/"));
  if (path === join(resolve(dir), rel)) return { path, root: resolve(dir), label: rel };
  const [first, ...rest] = rel.split("/");
  const root = rest.reduce((at) => dirname(at), path);
  return { path, root, label: `$${CLIENT_DIR_ENV[first]}/${rest.join("/")}` };
}

// pnpm runs DSAF from a directory that holds its version: `.pnpm/@cyberskill+dsaf@<version>/node_modules/@cyberskill/dsaf`
// (projects, and global installs up to pnpm 10), or `store/v11/links/@cyberskill/dsaf/<version>/<hash>/node_modules/…`
// (global installs since pnpm 11).
const PNPM_VIRTUAL_RE = /^(.*)[\\/]\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/]@cyberskill[\\/]dsaf[\\/](.*)$/;
const PNPM_STORE_RE = /^(.*)[\\/]store[\\/]v\d+[\\/]links[\\/]@cyberskill[\\/]dsaf[\\/].*[\\/]node_modules[\\/]@cyberskill[\\/]dsaf[\\/](.*)$/;

/** True for a path in pnpm's store, which no upgrade keeps. */
export const isPnpmStorePath = (path) => PNPM_STORE_RE.test(path);

/**
 * The path to write to a config for a file of this install. Under pnpm that is the link to the package: the directory it
 * points at is gone, or old, after the next upgrade. A link counts only when it leads to the same file. A workspace package
 * has its own link, so it is also looked for in `dirs` and the directories above them.
 */
export function stableInstallPath(path, { env = process.env, dirs = [process.cwd()] } = {}) {
  const links = [];
  const virtual = PNPM_VIRTUAL_RE.exec(path);
  const stored = virtual ? null : PNPM_STORE_RE.exec(path);
  if (virtual) links.push(/[\\/]node_modules$/.test(virtual[1]) ? virtual[1] : join(virtual[1], "node_modules"));
  if (stored) {
    // `global/v11/<hash>` is a link to the directory of the current install and keeps its name.
    for (const home of new Set([stored[1], env.PNPM_HOME].filter(Boolean))) {
      for (const layout of dirEntries(join(home, "global"))) {
        for (const entry of dirEntries(join(home, "global", layout.name))) {
          if (entry.isSymbolicLink()) links.push(join(home, "global", layout.name, entry.name, "node_modules"));
        }
      }
    }
  }
  for (const start of virtual || stored ? dirs : []) {
    for (let dir = resolve(start), below = null; dir !== below; below = dir, dir = dirname(dir)) links.push(join(dir, "node_modules"));
  }
  const found = links.map((dir) => join(dir, "@cyberskill", "dsaf", (virtual || stored)[2])).find((link) => canonPathSimple(link) === canonPathSimple(path));
  return found ?? path;
}

function dirEntries(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** The UTF-8 byte order mark of a file, or "": the decoders drop it. */
export const utf8Bom = (bytes) => (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? "\uFEFF" : "");

/**
 * Throws for a file that DSAF is about to change and cannot decode: its text would be written back with U+FFFD in it. For UTF-16
 * (a byte order mark, or NUL bytes) decodeSourceBytes decides.
 */
export function assertUtf8ForRewrite(bytes, label) {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff) || bytes.includes(0)) return;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`Refusing to rewrite ${label}: it is not valid UTF-8. Save it as UTF-8, then run again.`);
  }
}

/** The decimal value of a JSON number, written one way only: `1.0`, `1` and `10e-1` give the same text. */
function decimalOf(number) {
  const [, sign, int, frac = "", exp = "0"] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(number);
  const digits = (int + frac).replace(/^0+/, "");
  const short = digits.replace(/0+$/, "");
  return short === "" ? "0" : `${sign}${short}e${Number(exp) - frac.length + digits.length - short.length}`;
}

/**
 * The text of a JSON config with its new content, in the layout of the file it replaces: indentation, line ends, final line
 * break and byte order mark. Throws when a number of the file would change: JavaScript cannot hold it, and it belongs to
 * another program. `before` is the current text (null: no file); a file without indented lines gets two spaces.
 */
export function jsonTextLike(before, value, label) {
  const old = (before ?? "").replace(/^\uFEFF/, "");
  for (const [token] of old.matchAll(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (token[0] === '"') continue;
    const read = Number(token);
    if (!Number.isFinite(read) || decimalOf(String(read)) !== decimalOf(token)) {
      throw new Error(`Refusing to rewrite ${label}: it holds the number ${token}, which DSAF would change to ${read}. Edit the file by hand, or write that number as a string.`);
    }
  }
  const eol = /\r\n/.test(old) ? "\r\n" : "\n";
  const indent = /^\s*\{[ \t]*\r?\n([ \t]+)"/.exec(old)?.[1] ?? "  ";
  const text = JSON.stringify(value, null, indent).replaceAll("\n", eol);
  return (before?.startsWith("\uFEFF") ? "\uFEFF" : "") + text + (old.trim() === "" || /\n\s*$/.test(old) ? eol : "");
}
