#!/usr/bin/env node
/**
 * Terminal- and CI-log-safe text. Strings that come from the audited repository (file names, JSON keys and values,
 * JSON.parse error snippets) must not be able to start a new log line or drive the terminal: a line that begins with
 * `::` is a GitHub Actions workflow command, and ESC / C1 bytes are terminal control sequences.
 *
 * `escCtl(value)` makes one value safe to print inside a line. `safeErr(err)` does the same for an error message.
 * JSON output does not need it: JSON.stringify already escapes these characters.
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { DSAF_VERSION } from "./version.mjs";

export const TERM_SAFE_VERSION = DSAF_VERSION;

// C0 (incl. CR, LF, TAB, ESC), DEL, C1, and the two Unicode line separators.
const CTL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** Replace every control character in `value` with a visible `\xNN` / `\uNNNN` escape. Non-strings are stringified first. */
export function escCtl(value) {
  return String(value ?? "").replace(CTL, (ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

/**
 * The message of a thrown value, safe to print on one line, or on the `lines` that DSAF gave the error, for text to copy. The line
 * breaks of parseArgs() in Node become spaces.
 */
export function safeErr(err) {
  if (Array.isArray(err?.lines)) return err.lines.map(escCtl).join("\n");
  const message = err?.message ?? err;
  return escCtl(/^ERR_PARSE_ARGS_/.test(err?.code) ? message.replaceAll("\n", " ") : message);
}

/** Like escCtl but keeps `\n` (and `\t`): for multi-line text the tool wrote itself, where only the embedded values are untrusted and were already escaped one by one. Prefer escCtl per value. */
export function escCtlKeepNewlines(text) {
  return String(text ?? "")
    .split("\n")
    .map((line) => line.split("\t").map(escCtl).join("\t"))
    .join("\n");
}

function selfTest() {
  assert.equal(escCtl("a\n::error::x"), "a\\x0a::error::x");
  assert.equal(escCtl("\u001b]0;t\u0007"), "\\x1b]0;t\\x07");
  assert.equal(escCtl("\u009b31m\u2028\u2029\u007f"), "\\x9b31m\\u2028\\u2029\\x7f");
  assert.equal(escCtl("plain ünïcode — ok"), "plain ünïcode — ok");
  assert.equal(escCtl(null), "");
  assert.equal(escCtl(42), "42");
  assert.equal(safeErr(new Error("bad\r\n::add-mask::x")), "bad\\x0d\\x0a::add-mask::x");
  assert.equal(safeErr(Object.assign(new Error("m"), { lines: ["a\n:", "[b]\u001b[0m"] })), "a\\x0a:\n[b]\\x1b[0m");
  assert.equal(safeErr(Object.assign(new Error("a.\nb\u001b"), { code: "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" })), "a. b\\x1b");
  assert.equal(escCtlKeepNewlines("a\tb\nc\u001b[0m"), "a\tb\nc\\x1b[0m");
  console.log("TERM_SAFE_SELF_TEST_PASSED");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--self-test")) selfTest();
  else console.log("Usage: node skill/scripts/term-safe.mjs --self-test\nLibrary: escCtl, safeErr, escCtlKeepNewlines.");
}
