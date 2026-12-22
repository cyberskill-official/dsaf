#!/usr/bin/env node
/**
 * dsaf waivers list [target] [--expiring] [--days <n>] [--json]
 *
 * Lists the gate waivers of the nearest `.dsaf/waivers.json` with their state: `expired` (waives nothing; reported
 * as a warning), `rejected` (a Floor waiver the gate does not accept, with the reason), `expiring` (within --days,
 * default 30) or `active`. `--expiring` keeps only expired and expiring entries.
 * Read-only. Exit 0; 2 when the file is malformed. JSON: `dsaf-waivers-list/1`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { applyGateProfile, collectWaiverCustomRules, DEFAULT_GATE_PROFILE, floorWaiverRejection, isDirectCliEntry, loadWaivers, RULE_CATALOG, waiverToday } from "./ci-report.mjs";
import { applyConfigRules, loadEffectiveConfig } from "./config.mjs";
import { syncCustomRules } from "./custom-rules.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";

export const MAX_WAIVER_LIST_DAYS = 365_000;

/** One text line of `waivers list`. Every value comes from the repository's waiver file, so control characters are made visible. */
export const waiverLine = (e) =>
  `${e.state.padEnd(8)} ${escCtl(e.rule)}  ${escCtl(e.files ? e.files.join(", ") : e.file)}  owner=${escCtl(e.owner)}  expires=${e.expires || "never"}${e.ticket ? `  ticket=${escCtl(e.ticket)}` : ""}${e.rejectedReason ? `  rejected: ${escCtl(e.rejectedReason)}` : ""}`;

export function listWaivers(target = ".", { days = 30, today = waiverToday(), expiringOnly = false, config = undefined } = {}) {
  if (!Number.isInteger(days) || days < 0 || days > MAX_WAIVER_LIST_DAYS) {
    throw new Error(`Invalid --days '${escCtl(days)}'. Expected a whole number between 0 and ${MAX_WAIVER_LIST_DAYS}.`);
  }
  const cfg = config !== undefined ? config : loadEffectiveConfig(target);
  syncCustomRules(cfg ?? null);
  const waiverCustomRules = collectWaiverCustomRules([target], cfg?.customRules);
  const loaded = loadWaivers(target, waiverCustomRules.length > 0 ? { customRules: waiverCustomRules } : {});
  const baseMs = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isFinite(baseMs)) throw new Error(`Invalid today date '${escCtl(today)}'. Expected YYYY-MM-DD.`);
  const soonDate = new Date(baseMs + days * 86_400_000);
  const soon = Number.isNaN(soonDate.getTime()) || soonDate.getUTCFullYear() > 9999 ? "9999-12-31" : soonDate.toISOString().slice(0, 10);
  // The gate accepts a waiver of a rule at Floor only on conditions; the tier is the one the config's profile and rules give it.
  const rejection = (e) => {
    const finding = { ruleId: e.rule, tier: RULE_CATALOG[e.rule]?.tier || "floor" };
    const [f] = applyConfigRules(applyGateProfile([finding], cfg?.profile || DEFAULT_GATE_PROFILE, { ruleSet: cfg?.ruleSet || null }), cfg ?? null);
    return f?.tier === "floor" ? floorWaiverRejection(e, { allowFloorWaivers: Boolean(cfg?.allowFloorWaivers), today }) : "";
  };
  const waivers = (loaded?.entries || [])
    .map(({ index, ...e }) => {
      if (e.expires && e.expires < today) return { ...e, state: "expired" };
      const rejectedReason = rejection(e);
      if (rejectedReason) return { ...e, state: "rejected", rejectedReason };
      return { ...e, state: e.expires && e.expires <= soon ? "expiring" : "active" };
    })
    .filter((e) => !expiringOnly || e.state === "expired" || e.state === "expiring");
  const count = (s) => waivers.filter((e) => e.state === s).length;
  return {
    schema: "dsaf-waivers-list/1",
    file: loaded ? ".dsaf/waivers.json" : null,
    today,
    days,
    counts: { total: waivers.length, active: count("active"), expiring: count("expiring"), expired: count("expired"), rejected: count("rejected") },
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
    assert.deepEqual(listWaivers(root, { today: "2026-06-15", expiringOnly: true }).counts, { total: 2, active: 0, expiring: 1, expired: 1, rejected: 0 });
    assert.equal(listWaivers(root, { today: "2026-06-15", days: 365 }).counts.expiring, 2);
    assert.equal(waiverLine(all.waivers[1]), "expired  dsaf/hardcoded-color  legacy/**  owner=design-systems  expires=2026-06-01", "clean values print unchanged");
    // R14-gate-28: a Floor waiver the gate rejects is not "active"; the reason is the gate's (floorWaiverRejection).
    const alt = (more) => ({ rule: "dsaf/a11y-image-alt", files: "legacy/**", reason: "legacy screens are replaced in the redesign", owner: "web", ...more });
    writeFileSync(join(root, ".dsaf", "waivers.json"), JSON.stringify({ waivers: [alt({}), alt({ approvedBy: "WEB", expires: "2026-12-01" }), alt({ approvedBy: "design" }), alt({ approvedBy: "design", expires: "2028-01-01" }), alt({ approvedBy: "design", expires: "2026-12-01" }), alt({ expires: "2026-06-01" })] }));
    assert.deepEqual(listWaivers(root, { today: "2026-06-15" }).counts, { total: 6, active: 0, expiring: 0, expired: 1, rejected: 5 }, "R14-gate-28: no allowFloorWaivers");
    writeFileSync(join(root, "dsaf.config.json"), JSON.stringify({ allowFloorWaivers: true }));
    const floor = listWaivers(root, { today: "2026-06-15" });
    assert.deepEqual(floor.waivers.map((e) => e.state), ["rejected", "rejected", "rejected", "rejected", "active", "expired"], "R14-gate-28");
    assert.match(waiverLine(floor.waivers[1]), /rejected: its "approvedBy" is the same as its "owner"/, "R14-gate-28");
    writeFileSync(join(root, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/a11y-image-alt": "warn" } }));
    assert.equal(listWaivers(root, { today: "2026-06-15" }).counts.rejected, 0, "R14-gate-28: the config lowered the rule, so the gate takes the waiver");
    rmSync(join(root, "dsaf.config.json"));
    const nl = String.fromCharCode(10);
    const evil = waiverLine({ state: "active", rule: "axe/x" + nl + "::notice::R", files: ["a" + nl + "b"], owner: "o" + String.fromCharCode(27) + "[2J", ticket: "T" + nl + "::error::T" });
    assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(evil) && evil.includes("axe/x\\x0a::notice::R"), "waiver strings cannot start a log line or carry a terminal sequence");
    const selfPath = fileURLToPath(import.meta.url);
    for (const badDays of ["", "   ", "999999999", "-1"]) {
      const badRes = spawnSync(process.execPath, [selfPath, "list", root, "--days", badDays], { encoding: "utf8" });
      assert.equal(badRes.status, 2, `R18-ENG-L2/C-28: --days ${JSON.stringify(badDays)} must exit 2`);
    }
    assert.throws(() => listWaivers(root, { days: 999999999 }), /Invalid --days/, "C-28: huge days must throw usage error instead of RangeError");
    // C-04: custom/* rule waivers work when dsaf.config.json defines customRules.
    writeFileSync(join(root, "dsaf.config.json"), JSON.stringify({ customRules: [{ id: "custom/no-ml", message: "m", level: "warn", declaration: { property: "margin-left" } }] }));
    writeFileSync(join(root, ".dsaf", "waivers.json"), JSON.stringify({ waivers: [{ rule: "custom/no-ml", files: "**", reason: "migrating spacing utilities next quarter", owner: "ui-team" }] }));
    const customList = listWaivers(root, { today: "2026-06-15" });
    assert.equal(customList.counts.total, 1, "C-04: waivers list must support custom/* rules from dsaf.config.json");
    assert.equal(customList.waivers[0].rule, "custom/no-ml");

    // C6-03: inherited customRules in monorepo ancestor config validate subpackage waivers
    const mono = join(root, "c603-mono");
    const sub = join(mono, "apps/web");
    mkdirSync(join(mono, ".git"), { recursive: true });
    mkdirSync(join(mono, ".dsaf"), { recursive: true });
    mkdirSync(sub, { recursive: true });
    writeFileSync(
      join(mono, "dsaf.config.json"),
      JSON.stringify({ customRules: [{ id: "custom/no-ml", message: "m", level: "warn", declaration: { property: "margin-left" } }] })
    );
    writeFileSync(join(sub, "dsaf.config.json"), JSON.stringify({ ignores: ["dist/**"] }));
    writeFileSync(
      join(mono, ".dsaf/waivers.json"),
      JSON.stringify({ waivers: [{ rule: "custom/no-ml", files: ["apps/web/**"], reason: "migrating spacing utilities across monorepo", owner: "ui-team" }] })
    );
    const monoList = listWaivers(sub, { today: "2026-06-15" });
    assert.equal(monoList.counts.total, 1, "C6-03: waivers list must resolve inherited customRules up to .git");
    assert.equal(monoList.waivers[0].rule, "custom/no-ml");
    writeFileSync(
      join(mono, ".dsaf/waivers.json"),
      JSON.stringify({ waivers: [{ rule: "custom/unknown-rule", files: ["apps/web/**"], reason: "unknown rule control", owner: "ui-team" }] })
    );
    assert.throws(() => listWaivers(sub, { today: "2026-06-15" }), /custom\/unknown-rule/, "C6-03 control: unknown custom rule must still reject");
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
    if (!Number.isInteger(days) || days < 0 || days > MAX_WAIVER_LIST_DAYS) {
      throw new Error(`Invalid --days '${escCtl(values.days)}'. Expected a whole number between 0 and ${MAX_WAIVER_LIST_DAYS}.`);
    }
    const res = listWaivers(positionals[1] || ".", { days, expiringOnly: values.expiring });
    if (values.json) console.log(JSON.stringify(res, null, 2));
    else if (!res.file) console.log("No .dsaf/waivers.json found.");
    else {
      for (const e of res.waivers) console.log(waiverLine(e));
      console.log(`DSAF_WAIVERS: total=${res.counts.total} active=${res.counts.active} expiringWithin${res.days}Days=${res.counts.expiring} expired=${res.counts.expired} rejected=${res.counts.rejected}`);
    }
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }
}
