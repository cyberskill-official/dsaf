#!/usr/bin/env node
/**
 * DSAF CLI — Single entry point for Design System & Product UX/UI audits.
 * Dispatches cleanly to `skill/scripts/*` and repo verification tools.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CHECK_VALUE_FLAGS,
  CLI_COMMANDS,
  isDirectCliEntry,
  renderCliHelp,
} from "../skill/scripts/command-manifest.mjs";

const BIN_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(BIN_DIR, "..");

function getPkg() {
  return JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
}

function shouldSkipLazyUpdate(command = "", argv = []) {
  if (process.env.DSAF_NO_UPDATE_CHECK === "1" || process.env.DSAF_NO_UPDATE_CHECK === "true") return true;
  if (process.env.CI === "true" || process.env.CI === "1") return true;
  const cmdLow = String(command || "").toLowerCase();
  if (
    [
      "mcp",
      "hook",
      "integrity",
      "verify",
      "version",
      "update",
      "upgrade",
      "doctor",
      "help",
      "recon",
      "manifest",
      "ds-manifest",
      "rules",
    ].includes(cmdLow)
  ) {
    return true;
  }
  const args = Array.isArray(argv) ? argv : [];
  let explicitFormat = null;
  for (let i = 0; i < args.length; i++) {
    const low = String(args[i]).toLowerCase();
    if (
      low === "--help" ||
      low === "-h" ||
      low === "--json" ||
      low === "--sarif" ||
      low.startsWith("--sarif=") ||
      low === "--github" ||
      low === "--self-test" ||
      low === "--offline" ||
      low === "--format=json" ||
      low === "--format=sarif" ||
      low === "--format=dense"
    ) {
      return true;
    }
    if (low === "--format" && ["json", "sarif", "dense"].includes(String(args[i + 1] || "").toLowerCase())) {
      return true;
    }
    if (low.startsWith("--format=")) explicitFormat = low.slice(9);
    else if (low === "--format" && i + 1 < args.length) explicitFormat = String(args[i + 1] || "").toLowerCase();
  }
  if (cmdLow === "figma-diff" && (!explicitFormat || ["json", "sarif", "dense"].includes(explicitFormat))) {
    return true;
  }
  return false;
}

function inspectCheckArgs(args) {
  let hasPositional = false;
  let hasFormat = false;
  let asksHelp = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      if (i + 1 < args.length) hasPositional = true;
      break;
    }
    if (a === "-h" || a === "--help" || a === "--self-test") {
      asksHelp = true;
      continue;
    }
    if (a === "--compact" || a === "--json" || a === "--github" || a === "--format" || a.startsWith("--format=")) {
      hasFormat = true;
    }
    if (a.startsWith("-") && a.length > 1) {
      if (!a.includes("=") && CHECK_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    hasPositional = true;
  }
  return { hasPositional, hasFormat, asksHelp };
}

// C8: `dsaf hook …` on files runs in this process (no second Node start: the editor/agent hook path is latency-bound).
// Everything else keeps the worker process: `check`/`audit`/`tokens`/`runtime` and directory-wide `hook check` can
// exhaust the heap, and only a separate worker lets the wrapper turn that crash into exit 3 + dsaf-error/1; the
// other commands print the lazy update notice after the worker has exited. `--self-test` re-spawns itself.
function runsInProcess(command, args) {
  if (command !== "hook" || args.includes("--self-test")) return false;
  return !args.some((a) => {
    try {
      return !a.startsWith("-") && statSync(a).isDirectory();
    } catch {
      return false;
    }
  });
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  if (process.argv.length < 3 || cmd === "help" || cmd === "-h" || cmd === "--help") {
    if (cmd && rest.length > 0) {
      console.error(`Error: unexpected argument '${rest[0]}' for '${cmd}'. Run 'dsaf help' for usage.`);
      process.exit(2);
    }
    console.log(renderCliHelp(getPkg().version));
    process.exit(0);
  }
  if (cmd === "version" || cmd === "-v" || cmd === "--version") {
    if (rest.length > 0 && !rest.every((a) => a === "--help" || a === "-h")) {
      console.error(`Error: unexpected argument '${rest[0]}' for '${cmd}'. Run 'dsaf help' for usage.`);
      process.exit(2);
    }
    console.log(`dsaf v${getPkg().version}`);
    process.exit(0);
  }

  let effectiveCmd = cmd;
  let entry = Object.hasOwn(CLI_COMMANDS, cmd) ? CLI_COMMANDS[cmd] : null;
  let passArgs = [...rest];

  if (!entry) {
    if (!cmd || cmd.trim().length === 0) {
      console.error(`Unknown DSAF command: '${cmd}'\n`);
      console.log(renderCliHelp(getPkg().version));
      process.exit(2);
    }
    const candidate = resolve(cmd);
    if (!cmd.startsWith("-") && existsSync(candidate)) {
      if (!statSync(candidate).isDirectory()) {
        console.error(`Target shorthand '${cmd}' is a file, not a directory. Pass a project directory (or use 'dsaf tokens ${cmd}' / 'dsaf runtime ${cmd}').`);
        process.exit(2);
      }
      effectiveCmd = "check";
      entry = CLI_COMMANDS.check;
      passArgs = [cmd, ...rest];
    } else {
      console.error(`Unknown DSAF command: '${cmd}'\n`);
      console.log(renderCliHelp(getPkg().version));
      process.exit(2);
    }
  }

  const scriptPath = join(REPO_ROOT, entry.script);
  if (!existsSync(scriptPath)) {
    console.error(`Command '${effectiveCmd}' (${entry.script}) is only available in the full DSAF source repository (repository verification scripts are excluded from npm installs).`);
    process.exit(2);
  }

  if (entry === CLI_COMMANDS.check) {
    const info = inspectCheckArgs(passArgs);
    if (!info.asksHelp) {
      if (!info.hasFormat) passArgs.unshift(...entry.defaultArgs);
      if (!info.hasPositional) passArgs.unshift(entry.defaultTarget);
    }
  } else if (Array.isArray(entry.defaultArgs) && entry.defaultArgs.length > 0) {
    const asksHelpOrSelfTest = passArgs.some((a) => a === "-h" || a === "--help" || a === "--self-test");
    const hasExplicitMode = passArgs.some((a) => a === "--mode" || a.startsWith("--mode="));
    const missingDefaultArgs = entry.defaultArgs.filter((d) => !passArgs.includes(d));
    if (!asksHelpOrSelfTest && !hasExplicitMode && missingDefaultArgs.length > 0) {
      passArgs.unshift(...missingDefaultArgs);
    }
  }

  if (runsInProcess(effectiveCmd, passArgs) && shouldSkipLazyUpdate(effectiveCmd, passArgs)) {
    // The script sees itself as the CLI entry (isDirectCliEntry compares argv[1]) and sets its own exit code;
    // signals keep Node's default disposition, so Ctrl-C / SIGTERM still end the run as 130 / 143.
    process.argv = [process.argv[0], scriptPath, ...passArgs];
    await import(pathToFileURL(scriptPath).href);
    return;
  }

  // Async spawn so SIGINT/SIGTERM/SIGHUP are forwarded to the worker instead of orphaning it.
  const res = await new Promise((done) => {
    const child = spawn(process.execPath, [scriptPath, ...passArgs], { stdio: "inherit" });
    const forward = (sig) => child.kill(sig);
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, forward);
    child.on("error", (error) => done({ error }));
    child.on("close", (status, signal) => done({ status, signal }));
  });
  if (res.error) {
    console.error("ERROR:", res.error.message);
    process.exit(1);
  }
  if (res.signal) {
    // Forwarded cancel keeps the shell convention; a worker that died on its own (OOM abort, kill) is "tool broke" = 3.
    const code = res.signal === "SIGINT" ? 130 : res.signal === "SIGTERM" ? 143 : 3;
    if (code === 3 && passArgs.includes("--json")) {
      console.log(JSON.stringify({ schema: "dsaf-error/1", error: { code: "internal_error", message: `worker terminated by ${res.signal}`, exitCode: 3 } }, null, 2));
    }
    process.exit(code);
  }
  if (res.status !== 2 && !shouldSkipLazyUpdate(effectiveCmd, passArgs)) {
    const { maybeNotifyUpdate } = await import("../skill/scripts/update-check.mjs");
    await maybeNotifyUpdate({ currentVersion: getPkg().version, command: effectiveCmd, argv: passArgs });
  }
  process.exit(res.status ?? 1);
}

if (isDirectCliEntry(import.meta.url)) {
  main().catch((err) => {
    console.error("ERROR:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
