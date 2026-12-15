#!/usr/bin/env node
/**
 * DSAF CLI — Single entry point for the Design System Audit Framework.
 * Dispatches cleanly to `skill/scripts/*` and repo verification tools.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CHECK_VALUE_FLAGS,
  CLI_COMMANDS,
  emitErrorJsonAndExit,
  isDirectCliEntry,
  renderCliHelp,
  shouldSuppressUpdateCheck,
  wantsJsonError,
} from "../skill/scripts/command-manifest.mjs";

const BIN_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(BIN_DIR, "..");

function getPkg() {
  return JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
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
    if (cmd && rest.length > 0 && !rest.every((a) => a === "--help" || a === "-h")) {
      emitErrorJsonAndExit(2, `unexpected argument '${rest[0]}' for '${cmd}'. Run 'dsaf help' for usage.`, rest);
    }
    console.log(renderCliHelp(getPkg().version));
    process.exit(0);
  }
  if (cmd === "version" || cmd === "-v" || cmd === "--version") {
    const badArg = rest.find((a) => a !== "--help" && a !== "-h" && a !== "--json");
    if (badArg !== undefined) {
      emitErrorJsonAndExit(2, `unexpected argument '${badArg}' for '${cmd}'. Run 'dsaf help' for usage.`, rest);
    }
    if (rest.includes("--json") && !rest.includes("--help") && !rest.includes("-h")) {
      console.log(JSON.stringify({ version: getPkg().version }));
    } else {
      console.log(`dsaf v${getPkg().version}`);
    }
    process.exit(0);
  }

  let effectiveCmd = cmd;
  let entry = Object.hasOwn(CLI_COMMANDS, cmd) ? CLI_COMMANDS[cmd] : null;
  let passArgs = [...rest];

  if (!entry) {
    const rawArgv = [cmd, ...rest];
    if (!cmd || cmd.trim().length === 0) {
      if (!wantsJsonError(rawArgv)) console.log(renderCliHelp(getPkg().version));
      emitErrorJsonAndExit(2, `Unknown DSAF command: '${cmd}'`, rawArgv);
    }
    const candidate = resolve(cmd);
    if (!cmd.startsWith("-") && existsSync(candidate)) {
      if (!statSync(candidate).isDirectory()) {
        emitErrorJsonAndExit(2, `Target shorthand '${cmd}' is a file, not a directory. Pass a project directory (or use 'dsaf tokens ${cmd}' / 'dsaf runtime ${cmd}').`, rawArgv);
      }
      effectiveCmd = "check";
      entry = CLI_COMMANDS.check;
      passArgs = [cmd, ...rest];
    } else {
      if (!wantsJsonError(rawArgv)) console.log(renderCliHelp(getPkg().version));
      emitErrorJsonAndExit(2, `Unknown DSAF command: '${cmd}'`, rawArgv);
    }
  }

  const scriptPath = join(REPO_ROOT, entry.script);
  if (!existsSync(scriptPath)) {
    emitErrorJsonAndExit(2, `Command '${effectiveCmd}' (${entry.script}) is only available in the full DSAF source repository (repository verification scripts are excluded from npm installs).`, passArgs);
  }

  if (entry === CLI_COMMANDS.check) {
    const info = inspectCheckArgs(passArgs);
    if (!info.asksHelp) {
      if (!info.hasFormat) passArgs.unshift(...entry.defaultArgs);
      if (!info.hasPositional) passArgs.unshift(entry.defaultTarget);
    }
  } else if (Array.isArray(entry.defaultArgs) && entry.defaultArgs.length > 0) {
    const dd = passArgs.indexOf("--");
    const flagSlice = dd === -1 ? passArgs : passArgs.slice(0, dd);
    const asksHelpOrSelfTest = flagSlice.some((a) => a === "-h" || a === "--help" || a === "--self-test");
    const hasExplicitMode = entry.defaultArgs.includes("--mode") && flagSlice.some((a) => a === "--mode" || a.startsWith("--mode="));
    if (!asksHelpOrSelfTest && !hasExplicitMode) {
      passArgs.unshift(...entry.defaultArgs);
    }
  }

  if (runsInProcess(effectiveCmd, passArgs) && shouldSuppressUpdateCheck({ command: effectiveCmd, argv: passArgs })) {
    // The script sees itself as the CLI entry (isDirectCliEntry compares argv[1]) and sets its own exit code;
    // signals keep Node's default disposition, so Ctrl-C / SIGTERM still end the run as 130 / 143.
    process.env.DSAF_CLI_COMMAND = effectiveCmd;
    process.argv = [process.argv[0], scriptPath, ...passArgs];
    await import(pathToFileURL(scriptPath).href);
    return;
  }

  // Async spawn so SIGINT/SIGTERM/SIGHUP are forwarded to the worker instead of orphaning it.
  const res = await new Promise((done) => {
    const child = spawn(process.execPath, [scriptPath, ...passArgs], {
      stdio: "inherit",
      env: { ...process.env, DSAF_CLI_COMMAND: effectiveCmd },
    });
    const sigs = ["SIGINT", "SIGTERM", "SIGHUP"];
    const forward = (sig) => child.kill(sig);
    const cleanup = () => {
      for (const sig of sigs) process.off(sig, forward);
    };
    for (const sig of sigs) process.on(sig, forward);
    child.on("error", (error) => {
      cleanup();
      done({ error });
    });
    child.on("close", (status, signal) => {
      cleanup();
      done({ status, signal });
    });
  });
  if (res.error) {
    emitErrorJsonAndExit(3, res.error.message, passArgs);
  }
  if (res.signal) {
    // Forwarded cancel keeps the shell convention; a worker that died on its own (OOM abort, kill) is "tool broke" = 3.
    const code = res.signal === "SIGINT" ? 130 : res.signal === "SIGTERM" ? 143 : res.signal === "SIGHUP" ? 129 : 3;
    if (code === 3 && wantsJsonError(passArgs)) {
      console.log(JSON.stringify({ schema: "dsaf-error/1", error: { code: "internal_error", message: `worker terminated by ${res.signal}`, exitCode: 3 } }, null, 2));
    }
    process.exit(code);
  }
  if (res.status !== 2 && !shouldSuppressUpdateCheck({ command: effectiveCmd, argv: passArgs })) {
    const { maybeNotifyUpdate } = await import("../skill/scripts/update-check.mjs");
    await maybeNotifyUpdate({ currentVersion: getPkg().version, command: effectiveCmd, argv: passArgs });
  }
  process.exit(res.status ?? 1);
}

if (isDirectCliEntry(import.meta.url)) {
  main().catch((err) => {
    emitErrorJsonAndExit(3, err instanceof Error ? err.message : String(err), process.argv.slice(2));
  });
}
