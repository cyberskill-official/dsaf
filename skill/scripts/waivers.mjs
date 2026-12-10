#!/usr/bin/env node
/**
 * dsaf waivers list [target] [--expiring] [--days <n>] [--json]
 *
 * Lists the gate waivers of the nearest `.dsaf/waivers.json` with their state: `expired` (waives nothing; reported
 * as a warning), `expiring` (within --days, default 30) or `active`. `--expiring` keeps only expired and expiring entries.
 * Read-only. Exit 0; 2 when the file is malformed. JSON: `dsaf-waivers-list/1`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isDirectCliEntry, loadWaivers, waiverToday } from "./ci-report.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";

/** One text line of `waivers list`. Every value comes from the repository's waiver file, so control characters are made visible. */
export const waiverLine = (e) =>
  `${e.state.padEnd(8)} ${escCtl(e.rule)}  ${escCtl(e.files ? e.files.join(", ") : e.file)}  owner=${escCtl(e.owner)}  expires=${e.expires || "never"}${e.ticket ? `  ticket=${escCtl(e.ticket)}` : ""}`;

export function listWaivers(target = ".", { days = 30, today = waiverToday(), expiringOnly = false } = {}) {
  const loaded = loadWaivers(target);
  const soon = new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const waivers = (loaded?.entries || [])
    .map(({ index, ...e }) => ({ ...e, state: !e.expires ? "active" : e.expires < today ? "expired" : e.expires <= soon ? "expiring" : "active" }))
    .filter((e) => !expiringOnly || e.state !== "active");
  const count = (s) => waivers.filter((e) => e.state === s).length;
  return {
    schema: "dsaf-waivers-list/1",
    file: loaded ? ".dsaf/waivers.json" : null,
    today,
    days,
    counts: { total: waivers.length, active: count("active"), expiring: count("expiring"), expired: count("expired") },
    waivers,
  };
}

function runSelfTest() {
  const root = mkdtempSync(join(tmpdir(), "dsaf-waivers-"));
  try {
    assert.equal(listWaivers(root).file, null);
    mkdirSync(join(root, ".dsaf"));
    const w = (expires) => ({ rule: "dsaf/hardcoded-color", files: "legacy/**", reason: "legacy screens are replaced in the redesign", owner: "design-systems", ...(expires ? { expires } : {}) });
    writeFileSync(join(root, ".dsaf", "waivers.json"), JSON.stringify({ waivers: [w(), w("2026-06-01"), w("2026-07-01"), w("2027-01-01")] }));
    const all = listWaivers(root, { today: "2026-06-15" });
    assert.deepEqual(all.waivers.map((e) => e.state), ["active", "expired", "expiring", "active"]);
    assert.deepEqual(listWaivers(root, { today: "2026-06-15", expiringOnly: true }).counts, { total: 2, active: 0, expiring: 1, expired: 1 });
    assert.equal(listWaivers(root, { today: "2026-06-15", days: 365 }).counts.expiring, 2);
    assert.equal(waiverLine(all.waivers[1]), "expired  dsaf/hardcoded-color  legacy/**  owner=design-systems  expires=2026-06-01", "clean values print unchanged");
    const nl = String.fromCharCode(10);
    const evil = waiverLine({ state: "active", rule: "axe/x" + nl + "::notice::R", files: ["a" + nl + "b"], owner: "o" + String.fromCharCode(27) + "[2J", ticket: "T" + nl + "::error::T" });
    assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(evil) && evil.includes("axe/x\\x0a::notice::R"), "waiver strings cannot start a log line or carry a terminal sequence");
    const selfPath = fileURLToPath(import.meta.url);
    for (const badDays of ["", "   "]) {
      const badRes = spawnSync(process.execPath, [selfPath, "list", root, "--days", badDays], { encoding: "utf8" });
      assert.equal(badRes.status, 2, `R18-ENG-L2: --days ${JSON.stringify(badDays)} must exit 2`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log("DSAF_WAIVERS_SELF_TEST_PASSED (states + --expiring + --days)");
  return 0;
}

if (isDirectCliEntry(import.meta.url)) {
  if (process.argv.includes("--self-test")) process.exit(runSelfTest());
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { expiring: { type: "boolean", default: false }, days: { type: "string" }, json: { type: "boolean", default: false }, help: { type: "boolean", short: "h", default: false } },
    });
    if (values.help) {
      console.log("Usage: dsaf waivers list [target] [--expiring] [--days <n>] [--json]\nExit codes: 0 listed, 2 usage error or malformed .dsaf/waivers.json");
      process.exit(0);
    }
    if (positionals[0] !== "list" || positionals.length > 2) {
      console.error("Error: Usage: dsaf waivers list [target] [--expiring] [--days <n>] [--json]");
      process.exit(2);
    }
    const days = values.days === undefined ? 30 : String(values.days).trim() === "" ? Number.NaN : Number(values.days);
    if (!Number.isInteger(days) || days < 0) throw new Error(`Invalid --days '${values.days}'. Expected a whole number of days.`);
    const res = listWaivers(positionals[1] || ".", { days, expiringOnly: values.expiring });
    if (values.json) console.log(JSON.stringify(res, null, 2));
    else if (!res.file) console.log("No .dsaf/waivers.json found.");
    else {
      for (const e of res.waivers) console.log(waiverLine(e));
      console.log(`DSAF_WAIVERS: total=${res.counts.total} active=${res.counts.active} expiringWithin${res.days}Days=${res.counts.expiring} expired=${res.counts.expired}`);
    }
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }
}
