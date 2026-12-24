#!/usr/bin/env node
/**
 * DSAF — Non-Blocking Update Check & Passive CLI Freshness Cache.
 * Checks npm registry `latest` tag once per 24h in `~/.dsaf/update-check.json`,
 * fails open offline/on timeout, and emits at most one concise stderr notice
 * when a newer version is published (never polluting stdout/JSON/SARIF/MCP).
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CLI_COMMANDS, emitErrorJsonAndExit, shouldSuppressUpdateCheck } from "./command-manifest.mjs";
import { decodeSourceBytes } from "./lib/fs-safe.mjs";
import { escCtl } from "./term-safe.mjs";
import { DSAF_VERSION } from "./version.mjs";

export { shouldSuppressUpdateCheck };

export const UPDATE_CHECK_VERSION = DSAF_VERSION;
export const DEFAULT_REGISTRY_URL = "https://registry.npmjs.org/%40cyberskill%2Fdsaf/latest";
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
// After a failed lookup the registry is left alone this long, so an unreachable one does not slow every command down.
const FAILURE_TTL_MS = 10 * 60 * 1000;

export function parseSemver(raw) {
  const clean = String(raw || "").trim().replace(/^v/i, "");
  const m = clean.match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
  );
  if (!m) return null;
  return {
    major: Number.parseInt(m[1], 10),
    minor: Number.parseInt(m[2], 10),
    patch: Number.parseInt(m[3], 10),
    pre: m[4] ? m[4].split(".") : [],
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (const k of ["major", "minor", "patch"]) {
    if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const maxLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < maxLen; i++) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na < nb ? -1 : 1;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1;
    }
  }
  return 0;
}

/** Safely resolve the current user's home directory, returning `""` when unset or unavailable (e.g. empty USERPROFILE on Windows). */
export function safeHomedir() {
  try {
    return String(homedir() || "").trim();
  } catch {
    return "";
  }
}

export function getDefaultCachePath() {
  const explicitFile = String(process.env.DSAF_UPDATE_CACHE || "").trim();
  if (explicitFile) return resolve(explicitFile);
  const explicitDir = String(process.env.DSAF_UPDATE_CACHE_DIR || "").trim();
  if (explicitDir) return join(resolve(explicitDir), "update-check.json");
  const homeDir = safeHomedir();
  if (!homeDir) return null;
  return join(resolve(homeDir), ".dsaf", "update-check.json");
}

/** Honour a private registry mirror (`npm_config_registry` / `NPM_CONFIG_REGISTRY`) instead of always calling npmjs.org. */
export function registryUrlFromEnv(env = process.env) {
  const base = String(env.npm_config_registry || env.NPM_CONFIG_REGISTRY || "").trim();
  if (!/^https?:\/\//i.test(base)) return DEFAULT_REGISTRY_URL;
  return `${base.replace(/\/+$/, "")}/%40cyberskill%2Fdsaf/latest`;
}

/**
 * F5: never bypass a configured proxy. Node's built-in fetch only uses HTTP(S)_PROXY / NO_PROXY when Node itself was started
 * with NODE_USE_ENV_PROXY=1 or --use-env-proxy (Node >= 22.21 / 24). Returns true when a proxy applies to `url` but Node
 * would connect directly, so the caller skips the request instead of going around the proxy.
 */
export function proxyWouldBeBypassed(url, env = process.env, execArgv = process.execArgv) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const pick = (...names) => names.map((n) => String(env[n] || "").trim()).find(Boolean) || "";
  const envProxy =
    u.protocol === "https:"
      ? pick("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy")
      : pick("HTTP_PROXY", "http_proxy");
  const allProxy = pick("ALL_PROXY", "all_proxy");
  if (!envProxy && !allProxy) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const reqPort = u.port || (u.protocol === "https:" ? "443" : "80");
  const parseNoProxyEntry = (raw) => {
    let s = raw.trim().toLowerCase();
    if (!s) return null;
    let port = "";
    let subdomainOnly = false;
    const br = s.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (br) {
      s = br[1];
      port = br[2] ? String(Number(br[2])) : "";
    } else if (s.includes(":")) {
      const colonCount = (s.match(/:/g) || []).length;
      if (colonCount === 1) {
        const pm = s.match(/^([^:]+):(\d+)$/);
        if (!pm) return null;
        s = pm[1];
        port = String(Number(pm[2]));
      }
    }
    if (s.includes(":")) {
      try {
        s = new URL("http://[" + s + "]").hostname.toLowerCase().replace(/^\[|\]$/g, "");
      } catch {
        return null;
      }
    } else if (s.startsWith("*.")) {
      subdomainOnly = true;
      s = s.slice(2).replace(/\.+$/, "");
    } else {
      s = s.replace(/^\./, "").replace(/\.+$/, "");
    }
    return s ? { host: s, port, subdomainOnly } : null;
  };
  const exempt = pick("NO_PROXY", "no_proxy")
    .split(",")
    .map(parseNoProxyEntry)
    .some((e) => {
      if (!e) return false;
      if (e.port && e.port !== reqPort) return false;
      if (e.host === "*") return true;
      if (!e.subdomainOnly && host === e.host) return true;
      return !e.host.includes(":") && !host.includes(":") && host.endsWith(`.${e.host}`);
    });
  if (exempt) return false;
  if (!envProxy) return true;
  const [maj, min] = process.versions.node.split(".").map(Number);
  const nodeSupportsEnvProxy = maj > 24 || maj === 24 || (maj === 22 && min >= 21);
  const enabled = env.NODE_USE_ENV_PROXY === "1" || execArgv.includes("--use-env-proxy") || /(^|\s)--use-env-proxy(\s|$)/.test(String(env.NODE_OPTIONS || ""));
  return !(nodeSupportsEnvProxy && enabled);
}

export function readCachedUpdate(
  currentVersion = UPDATE_CHECK_VERSION,
  cachePath = getDefaultCachePath(),
  ttlMs = DEFAULT_TTL_MS,
  nowMs = Date.now()
) {
  if (!cachePath || !existsSync(cachePath)) {
    return {
      ok: false,
      currentVersion,
      latestVersion: null,
      outdated: false,
      fromCache: false,
      stale: false,
      checkedAt: null,
      reason: "cache_missing",
    };
  }
  try {
    const cacheSt = statSync(cachePath);
    if (!cacheSt.isFile() || cacheSt.size > 1_000_000) {
      return {
        ok: false,
        currentVersion,
        latestVersion: null,
        outdated: false,
        fromCache: false,
        stale: false,
        checkedAt: null,
        reason: !cacheSt.isFile() ? "cache_invalid" : "cache_too_large",
      };
    }
    const decoded = decodeSourceBytes(readFileSync(cachePath));
    if (decoded === null) {
      return {
        ok: false,
        currentVersion,
        latestVersion: null,
        outdated: false,
        fromCache: false,
        stale: false,
        checkedAt: null,
        reason: "cache_invalid",
      };
    }
    const raw = JSON.parse(decoded.replace(/^\uFEFF/, ""));
    const rawLatest = typeof raw?.latestVersion === "string" ? raw.latestVersion : null;
    const latestVersion =
      rawLatest && rawLatest === rawLatest.trim() && !/[\r\n\t\u0000-\u001f\u007f-\u009f]/.test(rawLatest) && parseSemver(rawLatest)
        ? rawLatest
        : null;
    const checkedAt = typeof raw?.checkedAt === "string" ? raw.checkedAt : null;
    const checkedMs = checkedAt ? Date.parse(checkedAt) : 0;
    if (!latestVersion || !checkedAt || !Number.isFinite(checkedMs) || checkedMs <= 0) {
      return {
        ok: false,
        currentVersion,
        latestVersion: null,
        outdated: false,
        fromCache: false,
        stale: false,
        checkedAt: null,
        reason: "cache_invalid",
      };
    }
    const stale = nowMs - checkedMs > ttlMs || checkedMs > nowMs + 60_000;
    const cmp = compareSemver(currentVersion, latestVersion);
    const outdated = cmp !== null && cmp < 0;
    return {
      ok: true,
      currentVersion,
      latestVersion,
      outdated,
      fromCache: true,
      stale,
      checkedAt,
    };
  } catch (err) {
    return {
      ok: false,
      currentVersion,
      latestVersion: null,
      outdated: false,
      fromCache: false,
      stale: false,
      checkedAt: null,
      reason: err?.message || "cache_read_error",
    };
  }
}

/** A registry URL can carry a user name and password: neither may reach the cache file or a printed reason. */
const withoutUrlCredentials = (text) => String(text).replace(/(https?:\/\/)[^\s/]*@/gi, "$1");

/** Replaces the cache file atomically. Best effort: an unwritable or unsafe path is skipped. */
function writeUpdateCache(cachePath, entry) {
  if (!cachePath) return;
  let tmpCachePath = null;
  let tmpFd = null;
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    const realParent = (realpathSync.native || realpathSync)(dirname(cachePath));
    const dest = join(realParent, basename(cachePath));
    let existingLst = null;
    try {
      existingLst = lstatSync(dest);
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }
    if (existingLst && (existingLst.isSymbolicLink() || !existingLst.isFile() || existingLst.nlink > 1)) {
      throw new Error(`Refusing unsafe update cache target: ${dest}`);
    }
    tmpCachePath = join(realParent, `.${basename(cachePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0);
    tmpFd = openSync(tmpCachePath, flags, 0o600);
    const buf = Buffer.from(JSON.stringify({ schema: "dsaf-update-cache/1", ...entry }, null, 2) + "\n", "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(tmpFd, buf, off, buf.length - off);
    try {
      fsyncSync(tmpFd);
    } catch {}
    closeSync(tmpFd);
    tmpFd = null;
    renameSync(tmpCachePath, dest);
  } catch {
    if (tmpFd !== null) {
      try {
        closeSync(tmpFd);
      } catch {}
    }
    if (tmpCachePath) {
      try {
        unlinkSync(tmpCachePath);
      } catch {}
    }
  }
}

function failedRecently(cachePath, registryUrl, nowMs = Date.now()) {
  try {
    const st = statSync(cachePath);
    if (!st.isFile() || st.size > 1_000_000) return false;
    const raw = JSON.parse(readFileSync(cachePath, "utf8"));
    const age = nowMs - Date.parse(raw.failedAt);
    return raw.registryUrl === withoutUrlCredentials(registryUrl) && age >= 0 && age < FAILURE_TTL_MS;
  } catch {
    return false;
  }
}

export async function checkLatestVersion(opts = {}) {
  const currentVersion = opts.currentVersion || UPDATE_CHECK_VERSION;
  const cachePath = opts.cachePath !== undefined ? opts.cachePath : getDefaultCachePath();
  const ttlMs = typeof opts.ttlMs === "number" && opts.ttlMs >= 0 ? opts.ttlMs : DEFAULT_TTL_MS;
  const timeoutMs = typeof opts.timeoutMs === "number" && opts.timeoutMs > 0 ? opts.timeoutMs : 1500;
  const env = opts.env || process.env;
  // F5: DSAF_OFFLINE is honoured here, at the single place that fetches, so `dsaf update` and `update-check --json` obey it too.
  const cacheOnly = Boolean(opts.cacheOnly) || env.DSAF_OFFLINE === "1" || env.DSAF_OFFLINE === "true";
  const forceRefresh = !cacheOnly && Boolean(opts.forceRefresh);
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const registryUrl = opts.registryUrl || registryUrlFromEnv(env);

  const cached = readCachedUpdate(currentVersion, cachePath, ttlMs);
  if (cached.ok && !cached.stale && !forceRefresh) {
    return {
      ok: true,
      currentVersion,
      latestVersion: cached.latestVersion,
      outdated: cached.outdated,
      fromCache: true,
      checkedAt: cached.checkedAt,
    };
  }

  if (cacheOnly) {
    if (cached.ok) {
      return {
        ok: true,
        currentVersion,
        latestVersion: cached.latestVersion,
        outdated: cached.outdated,
        fromCache: true,
        checkedAt: cached.checkedAt,
        reason: cached.stale ? "offline_stale_cache" : undefined,
      };
    }
    return {
      ok: false,
      currentVersion,
      latestVersion: null,
      outdated: false,
      fromCache: false,
      checkedAt: null,
      reason: "offline_cache_miss",
    };
  }

  if (!opts.fetchImpl && proxyWouldBeBypassed(registryUrl, env)) {
    return {
      ok: false,
      currentVersion,
      latestVersion: cached.latestVersion,
      outdated: cached.outdated,
      fromCache: Boolean(cached.ok),
      checkedAt: cached.checkedAt,
      reason: "proxy_set_but_node_env_proxy_off (start Node with NODE_USE_ENV_PROXY=1)",
    };
  }

  if (typeof fetchImpl !== "function") {
    return {
      ok: false,
      currentVersion,
      latestVersion: cached.latestVersion,
      outdated: cached.outdated,
      fromCache: Boolean(cached.ok),
      checkedAt: cached.checkedAt,
      reason: "fetch_unavailable",
    };
  }

  if (!forceRefresh && !opts.retryFailed && failedRecently(cachePath, registryUrl)) {
    return {
      ok: false,
      currentVersion,
      latestVersion: cached.latestVersion,
      outdated: cached.outdated,
      fromCache: Boolean(cached.ok),
      checkedAt: cached.checkedAt,
      reason: "recent_lookup_failed",
    };
  }

  const MAX_REGISTRY_BYTES = 262_144;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(registryUrl, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: controller.signal,
    });
    if (!res || !res.ok) {
      await res?.body?.cancel?.().catch(() => {});
      throw new Error(`HTTP ${res?.status ?? "error"}`);
    }
    const clHeader = typeof res.headers?.get === "function" ? res.headers.get("content-length") : null;
    if (clHeader !== null && Number.isFinite(Number(clHeader)) && Number(clHeader) > MAX_REGISTRY_BYTES) {
      await res?.body?.cancel?.().catch(() => {});
      throw new Error(`Registry response exceeded ${MAX_REGISTRY_BYTES} bytes`);
    }
    let payload;
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_REGISTRY_BYTES) {
            try {
              await reader.cancel();
            } catch {}
            throw new Error(`Registry response exceeded ${MAX_REGISTRY_BYTES} bytes`);
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {}
      }
      payload = JSON.parse(Buffer.concat(chunks, total).toString("utf8").replace(/^\uFEFF/, ""));
    } else if (typeof res.text === "function") {
      const rawText = await res.text();
      if (Buffer.byteLength(rawText, "utf8") > MAX_REGISTRY_BYTES) {
        throw new Error(`Registry response exceeded ${MAX_REGISTRY_BYTES} bytes`);
      }
      payload = JSON.parse(rawText.replace(/^\uFEFF/, ""));
    } else {
      payload = await res.json();
    }
    const latestVersion = typeof payload?.version === "string" ? payload.version.trim() : "";
    if (!parseSemver(latestVersion)) {
      throw new Error("Invalid version in npm registry response");
    }
    const checkedAt = new Date().toISOString();
    writeUpdateCache(cachePath, { latestVersion, checkedAt, registryUrl: withoutUrlCredentials(registryUrl) });
    const cmp = compareSemver(currentVersion, latestVersion);
    return {
      ok: true,
      currentVersion,
      latestVersion,
      outdated: cmp !== null && cmp < 0,
      fromCache: false,
      checkedAt,
    };
  } catch (err) {
    writeUpdateCache(cachePath, { latestVersion: cached.latestVersion, checkedAt: cached.checkedAt, registryUrl: withoutUrlCredentials(registryUrl), failedAt: new Date().toISOString() });
    return {
      ok: false,
      currentVersion,
      latestVersion: cached.latestVersion,
      outdated: cached.outdated,
      fromCache: Boolean(cached.ok),
      checkedAt: cached.checkedAt,
      reason: err?.name === "AbortError" ? "timeout" : withoutUrlCredentials(err?.message || "network_error"),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function maybeNotifyUpdate(opts = {}) {
  if (shouldSuppressUpdateCheck(opts)) return null;
  try {
    const res = await checkLatestVersion({
      ...opts,
      timeoutMs: opts.timeoutMs ?? 1200,
    });
    if (res.outdated && res.latestVersion) {
      const stderr = opts.stderr || process.stderr;
      stderr.write(
        `[dsaf] Update available: v${escCtl(res.currentVersion)} -> v${escCtl(res.latestVersion)} — run \`npx @cyberskill/dsaf@latest update\` (silence: DSAF_NO_UPDATE_CHECK=1)\n`
      );
    }
    return res;
  } catch {
    return null;
  }
}

async function runSelfTest() {
  delete process.env.DSAF_OFFLINE; // the suite sets it per case; an inherited value would fail the online-path cases
  assert.equal(compareSemver("0.9.2", "0.9.3"), -1);
  assert.equal(compareSemver("v0.9.3", "0.9.3"), 0);
  assert.equal(compareSemver("0.18.0", "0.9.9"), 1);
  assert.equal(compareSemver("0.9.3-rc.1", "0.9.3"), -1);
  assert.equal(compareSemver("0.18.0-custom_tag", "0.9.3"), null, "Invalid semver suffix must not sort lexicographically < 0");

  assert.equal(shouldSuppressUpdateCheck({ command: "mcp", env: {} }), true);
  assert.equal(shouldSuppressUpdateCheck({ command: "hook", env: {} }), true);
  assert.equal(shouldSuppressUpdateCheck({ command: "update", env: {} }), true);
  assert.equal(shouldSuppressUpdateCheck({ command: "upgrade", env: {} }), true);
  assert.equal(shouldSuppressUpdateCheck({ command: "doctor", env: {} }), true);
  assert.equal(shouldSuppressUpdateCheck({ command: "doctor", argv: ["--offline"], env: {} }), true);
  assert.equal(shouldSuppressUpdateCheck({ command: "audit", argv: ["--sarif=out.sarif"], env: {} }), true);
  assert.equal(shouldSuppressUpdateCheck({ command: "audit", argv: ["--format=JSON"], env: {} }), true);
  assert.equal(shouldSuppressUpdateCheck({ command: "check", argv: ["--json"], env: {} }), true);
  assert.equal(shouldSuppressUpdateCheck({ command: "audit", argv: ["--format", "sarif"], env: {} }), true);
  assert.equal(shouldSuppressUpdateCheck({ command: "check", argv: ["."], env: { CI: "true" } }), true);
  assert.equal(shouldSuppressUpdateCheck({ command: "check", argv: ["."], env: { DSAF_NO_UPDATE_CHECK: "1" } }), true);
  assert.equal(shouldSuppressUpdateCheck({ command: "check", argv: ["."], env: { DSAF_OFFLINE: "1" } }), true);
  assert.equal(registryUrlFromEnv({}), DEFAULT_REGISTRY_URL);
  assert.equal(registryUrlFromEnv({ npm_config_registry: "https://npm.corp.example/repo/" }), "https://npm.corp.example/repo/%40cyberskill%2Fdsaf/latest");
  assert.equal(registryUrlFromEnv({ npm_config_registry: "ftp://x" }), DEFAULT_REGISTRY_URL);
  assert.equal(shouldSuppressUpdateCheck({ command: "check", argv: ["."], env: {} }), false);
  // R14-agent-16: the documented lists of commands that trigger and skip the lookup are the ones the code uses (repository only).
  const privacyDoc = fileURLToPath(new URL("../../docs/network-and-privacy.md", import.meta.url));
  if (existsSync(privacyDoc)) {
    const [, runs, skips] = /^\| Post-command update notice .*? Runs after (.*?), with every subcommand.*? Skipped for (.*?);/m.exec(readFileSync(privacyDoc, "utf8"));
    const names = (list) => [...list.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    const suppressed = (command) => shouldSuppressUpdateCheck({ command, argv: [], env: {} });
    assert.deepEqual(names(runs), Object.keys(CLI_COMMANDS).filter((c) => !suppressed(c)));
    assert.deepEqual(names(skips).filter((c) => !suppressed(c)), []);
    assert.deepEqual(Object.keys(CLI_COMMANDS).filter((c) => suppressed(c) && c !== "figma-diff" && !names(skips).includes(c)), []);
  }

  const scratch = mkdtempSync(join(tmpdir(), "dsaf-update-check-"));
  try {
    const cachePath = join(scratch, "update-check.json");
    let fetchCount = 0;
    const mockFetch = async () => {
      fetchCount++;
      return {
        ok: true,
        status: 200,
        json: async () => ({ version: "9999.9.9" }),
      };
    };

    const fresh = await checkLatestVersion({
      currentVersion: UPDATE_CHECK_VERSION,
      cachePath,
      fetchImpl: mockFetch,
    });
    assert.equal(fresh.ok, true);
    assert.equal(fresh.latestVersion, "9999.9.9");
    assert.equal(fresh.outdated, true);
    assert.equal(fresh.fromCache, false);
    assert.equal(fetchCount, 1);

    const cachedHit = await checkLatestVersion({
      currentVersion: UPDATE_CHECK_VERSION,
      cachePath,
      fetchImpl: mockFetch,
    });
    assert.equal(cachedHit.ok, true);
    assert.equal(cachedHit.fromCache, true);
    assert.equal(cachedHit.outdated, true);
    assert.equal(fetchCount, 1, "Second call within TTL must use local cache");

    let stderrBuf = "";
    const notified = await maybeNotifyUpdate({
      currentVersion: UPDATE_CHECK_VERSION,
      cachePath,
      command: "check",
      argv: ["."],
      env: {},
      fetchImpl: mockFetch,
      stderr: { write: (s) => { stderrBuf += s; } },
    });
    assert.equal(notified?.outdated, true);
    assert.match(stderrBuf, new RegExp(`Update available: v${UPDATE_CHECK_VERSION.replace(/\./g, "\\.")} -> v9999\\.9\\.9`));

    // Fail-open offline/network error never throws
    const missPath = join(scratch, "missing.json");
    const offlineMiss = await checkLatestVersion({
      currentVersion: UPDATE_CHECK_VERSION,
      cachePath: missPath,
      cacheOnly: true,
    });
    assert.equal(offlineMiss.ok, false);
    assert.equal(offlineMiss.outdated, false);

    const networkErr = await checkLatestVersion({
      currentVersion: UPDATE_CHECK_VERSION,
      cachePath: missPath,
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    assert.equal(networkErr.ok, false);
    assert.equal(networkErr.outdated, false);

    // R14-agent-3: a failed lookup is remembered for 10 minutes, per registry; the last known version is kept.
    const failCache = join(scratch, "failure-cache.json");
    let failCalls = 0;
    const failFetch = async () => {
      failCalls++;
      throw new Error("ECONNREFUSED");
    };
    const failOpts = { currentVersion: "0.9.3", cachePath: failCache, fetchImpl: failFetch, env: {} };
    const staleAt = new Date(Date.now() - 2 * DEFAULT_TTL_MS).toISOString();
    writeFileSync(failCache, JSON.stringify({ schema: "dsaf-update-cache/1", latestVersion: "0.9.9", checkedAt: staleAt }));
    assert.equal((await checkLatestVersion(failOpts)).reason, "ECONNREFUSED");
    const remembered = await checkLatestVersion(failOpts);
    assert.deepEqual([remembered.reason, remembered.latestVersion, remembered.outdated, remembered.checkedAt, failCalls], ["recent_lookup_failed", "0.9.9", true, staleAt, 1]);
    await checkLatestVersion({ ...failOpts, env: { npm_config_registry: "https://npm.corp.example" } });
    assert.equal(failCalls, 2, "R14-agent-3: another registry is asked");
    await checkLatestVersion({ ...failOpts, env: { npm_config_registry: "https://npm.corp.example" }, retryFailed: true });
    assert.equal(failCalls, 3, "R14-agent-3: an explicit `dsaf update` asks again");
    writeFileSync(failCache, JSON.stringify({ ...JSON.parse(readFileSync(failCache, "utf8")), registryUrl: DEFAULT_REGISTRY_URL, failedAt: new Date(Date.now() - FAILURE_TTL_MS - 1000).toISOString() }));
    assert.equal((await checkLatestVersion({ ...failOpts, fetchImpl: mockFetch })).latestVersion, "9999.9.9", "R14-agent-3: asked again after 10 minutes");
    assert.equal("failedAt" in JSON.parse(readFileSync(failCache, "utf8")), false, "R14-agent-3: a good answer clears the failure");

    // The real fetch refuses a URL with credentials and quotes it in the error: no request is made here.
    const credRes = await checkLatestVersion({ currentVersion: "0.9.3", cachePath: failCache, forceRefresh: true, env: { npm_config_registry: "https://user:s3cret@example.com" } });
    assert.equal(credRes.ok, false);
    assert.equal(`${credRes.reason}${readFileSync(failCache, "utf8")}`.includes("s3cret"), false, "R14-agent-3: registry credentials are neither stored nor printed");

    // Future-skewed cache timestamp must be treated as stale
    const futureCache = join(scratch, "future-cache.json");
    writeFileSync(futureCache, JSON.stringify({ latestVersion: "9999.9.9", checkedAt: new Date(Date.now() + 86_400_000).toISOString() }));
    assert.equal(readCachedUpdate("0.9.3", futureCache).stale, true, "Future clock skew must invalidate cache TTL");

    const concCache = join(scratch, "concurrent-cache.json");
    const [cr1, cr2] = await Promise.all([
      checkLatestVersion({ currentVersion: "0.9.3", forceRefresh: true, cachePath: concCache, fetchImpl: mockFetch }),
      checkLatestVersion({ currentVersion: "0.9.3", forceRefresh: true, cachePath: concCache, fetchImpl: mockFetch }),
    ]);
    assert.equal(cr1.ok, true);
    assert.equal(cr2.ok, true);
    assert.equal(JSON.parse(readFileSync(concCache, "utf8")).latestVersion, "9999.9.9");

    // Round 9 regressions (R9-A1-05): strict dot-separated SemVer pre-release & build identifier validation
    assert.equal(parseSemver("0.9.3-."), null);
    assert.equal(parseSemver("0.9.3-rc..1"), null);
    assert.equal(parseSemver("0.9.3+."), null);
    assert.equal(parseSemver("0.9.3-rc.1."), null);
    assert.deepEqual(parseSemver("v0.9.3-rc.1+build.2"), { major: 0, minor: 9, patch: 3, pre: ["rc", "1"] });
    assert.equal(shouldSuppressUpdateCheck({ command: "help", argv: [], env: {} }), true, "R33 A5-M1: help command suppresses update check");
    assert.equal(shouldSuppressUpdateCheck({ command: "check", argv: ["--help"], env: {} }), true, "R34 A1-L1: --help flag suppresses update check");
    assert.equal(shouldSuppressUpdateCheck({ command: "check", argv: ["-h"], env: {} }), true, "R34 A1-L1: -h flag suppresses update check");
    assert.equal(shouldSuppressUpdateCheck({ command: "recon", argv: ["."], env: {} }), true, "R46 A1-L1: recon suppresses update check");
    assert.equal(shouldSuppressUpdateCheck({ command: "figma-diff", argv: ["--tokens", "t"], env: {} }), true, "R46 A1-L1: figma-diff default json suppresses update check");
    assert.equal(shouldSuppressUpdateCheck({ command: "figma-diff", argv: ["--format=json"], env: {} }), true, "R46 A1-L1: figma-diff --format=json suppresses update check");
    assert.equal(shouldSuppressUpdateCheck({ command: "figma-diff", argv: ["--format", "markdown"], env: {} }), false, "R46 A1-L1: figma-diff markdown mode allows update check");

    // Round 57 (A1-M4 empty HOME must not fall back to .dsaf/ in cwd):
    const r57Cwd = join(scratch, "r57-empty-home-cwd");
    mkdirSync(r57Cwd, { recursive: true });
    const r57Cli = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--offline", "--json"], {
      cwd: r57Cwd,
      env: { ...process.env, HOME: "", USERPROFILE: "", DSAF_UPDATE_CACHE: "", DSAF_UPDATE_CACHE_DIR: "" },
      encoding: "utf8",
    });
    assert.equal(r57Cli.status, 0, r57Cli.stderr);
    assert.equal(existsSync(join(r57Cwd, ".dsaf")), false, "R57 A1-M4: empty HOME must not create .dsaf/ inside cwd");
    const r57NoCacheFetch = await checkLatestVersion({
      currentVersion: UPDATE_CHECK_VERSION,
      cachePath: null,
      fetchImpl: mockFetch,
    });
    assert.equal(r57NoCacheFetch.ok, true);
    assert.equal(r57NoCacheFetch.latestVersion, "9999.9.9");

    // F5: DSAF_OFFLINE stops the request inside checkLatestVersion (covers `dsaf update`), and a configured proxy is never bypassed
    let offlineFetches = 0;
    const offlineRes = await checkLatestVersion({
      currentVersion: UPDATE_CHECK_VERSION,
      cachePath: join(scratch, "f5-offline.json"),
      forceRefresh: true,
      env: { DSAF_OFFLINE: "1" },
      fetchImpl: async () => {
        offlineFetches++;
        return mockFetch();
      },
    });
    assert.equal(offlineFetches, 0, "DSAF_OFFLINE=1 must make no request");
    assert.equal(offlineRes.reason, "offline_cache_miss");
    const proxyUrl = "https://registry.npmjs.org/x";
    assert.equal(proxyWouldBeBypassed(proxyUrl, {}, []), false);
    assert.equal(proxyWouldBeBypassed(proxyUrl, { HTTPS_PROXY: "http://proxy.corp.example:8080" }, []), true);
    assert.equal(proxyWouldBeBypassed(proxyUrl, { HTTP_PROXY: "http://proxy.corp.example:8080" }, []), true, "R9-11: HTTP_PROXY falls back for https URLs when HTTPS_PROXY is unset");
    assert.equal(proxyWouldBeBypassed(proxyUrl, { http_proxy: "http://proxy.corp.example:8080" }, []), true, "R9-11: lowercase http_proxy falls back for https URLs");
    assert.equal(proxyWouldBeBypassed(proxyUrl, { HTTP_PROXY: "http://proxy.corp.example:8080", NODE_USE_ENV_PROXY: "1" }, []), !/^(22\.(2[1-9]|[3-9]\d)|2[4-9]|[3-9]\d)\./.test(process.versions.node), "R9-11 control: HTTP_PROXY on https with NODE_USE_ENV_PROXY=1 is honored on supported Node");
    assert.equal(proxyWouldBeBypassed(proxyUrl, { https_proxy: "http://p:1", NO_PROXY: "localhost,.npmjs.org" }, []), false);
    assert.equal(proxyWouldBeBypassed("https://npmjs.org/x", { HTTPS_PROXY: "http://p:1", NO_PROXY: "*.npmjs.org" }, []), true, "R9-11: NO_PROXY=*.domain must not exempt bare apex");
    assert.equal(proxyWouldBeBypassed("https://registry.npmjs.org/x", { HTTPS_PROXY: "http://p:1", NO_PROXY: "*.npmjs.org" }, []), false, "R9-11 control: NO_PROXY=*.domain exempts subdomains");
    assert.equal(proxyWouldBeBypassed("https://npmjs.org/x", { HTTPS_PROXY: "http://p:1", NO_PROXY: ".npmjs.org" }, []), false, "R9-11 control: NO_PROXY=.domain still exempts bare apex");
    assert.equal(proxyWouldBeBypassed("https://npmjs.org:8443/x", { HTTP_PROXY: "http://p:1", NO_PROXY: "*.npmjs.org:8443" }, []), true, "R9-11: NO_PROXY=*.domain:port must not exempt bare apex");
    assert.equal(proxyWouldBeBypassed("https://sub.npmjs.org:8443/x", { HTTP_PROXY: "http://p:1", NO_PROXY: "*.npmjs.org:8443" }, []), false, "R9-11 control: NO_PROXY=*.domain:port exempts matching subdomain port");
    // R7-14: IPv6 NO_PROXY entries & bracketed hosts must not strip address colons as :port
    assert.equal(proxyWouldBeBypassed("https://[::1]/x", { HTTPS_PROXY: "http://p:1", NO_PROXY: "::1" }, []), false);
    assert.equal(proxyWouldBeBypassed("https://[2001:db8::8080]/x", { HTTPS_PROXY: "http://p:1", NO_PROXY: "2001:db8::8080" }, []), false);
    assert.equal(proxyWouldBeBypassed("https://[::1]/x", { HTTPS_PROXY: "http://p:1", NO_PROXY: "[::1]:8443" }, []), true, "R8-12: mismatched NO_PROXY port must not exempt default 443");
    assert.equal(proxyWouldBeBypassed("https://[::1]:8443/x", { HTTPS_PROXY: "http://p:1", NO_PROXY: "[::1]:8443" }, []), false, "R8-12: matching explicit NO_PROXY port must exempt");
    assert.equal(proxyWouldBeBypassed("https://[::1]/x", { HTTPS_PROXY: "http://p:1", NO_PROXY: "[::1]:443" }, []), false, "R8-12: explicit :443 in NO_PROXY matches default https port");
    assert.equal(proxyWouldBeBypassed("http://example.com/x", { HTTP_PROXY: "http://p:1", NO_PROXY: "example.com:80" }, []), false, "R8-12: explicit :80 in NO_PROXY matches default http port");
    assert.equal(proxyWouldBeBypassed("http://example.com:8080/x", { HTTP_PROXY: "http://p:1", NO_PROXY: "example.com:80" }, []), true, "R8-12: NO_PROXY :80 must not exempt :8080");
    assert.equal(proxyWouldBeBypassed("https://[2001:db8::8080]/x", { HTTPS_PROXY: "http://p:1", NO_PROXY: "[2001:db8::8080]:443" }, []), false);
    assert.equal(proxyWouldBeBypassed("https://[2001:db8::8080]/x", { HTTPS_PROXY: "http://p:1", NO_PROXY: "[2001:0db8:0:0:0:0:0:8080]:443" }, []), false, "R8-12: expanded IPv6 in NO_PROXY canonicalizes cleanly");
    assert.equal(proxyWouldBeBypassed("https://[::1]/x", { HTTPS_PROXY: "http://p:1", NO_PROXY: "0:0:0:0:0:0:0:1" }, []), false, "R8-12: unbracketed expanded IPv6 in NO_PROXY canonicalizes cleanly");
    assert.equal(proxyWouldBeBypassed("https://registry.npmjs.org./x", { HTTPS_PROXY: "http://p:1", NO_PROXY: "registry.npmjs.org." }, []), false, "R8-12: trailing dots on host and NO_PROXY are stripped");
    assert.equal(proxyWouldBeBypassed("https://sub.npmjs.org./x", { HTTPS_PROXY: "http://p:1", NO_PROXY: ".npmjs.org." }, []), false, "R8-12: trailing dots on suffix NO_PROXY are stripped");
    assert.equal(proxyWouldBeBypassed("https://registry.npmjs.org/x", { ALL_PROXY: "http://p:1", NODE_USE_ENV_PROXY: "1" }, []), true, "R8-12: ALL_PROXY alone is not honored by EnvHttpProxyAgent even with NODE_USE_ENV_PROXY=1");
    assert.equal(proxyWouldBeBypassed("https://registry.npmjs.org/x", { all_proxy: "http://p:1", NODE_USE_ENV_PROXY: "1" }, []), true, "R8-12: lowercase all_proxy alone is not honored with NODE_USE_ENV_PROXY=1");
    assert.equal(proxyWouldBeBypassed("https://registry.npmjs.org/x", { ALL_PROXY: "http://p:1", NO_PROXY: "registry.npmjs.org" }, []), false, "R8-12 control: NO_PROXY exemption still applies when ALL_PROXY is set");
    assert.equal(proxyWouldBeBypassed("https://registry.npmjs.org/x", { HTTPS_PROXY: "http://p:1", NO_PROXY: "registry.npmjs.org:443" }, []), false);
    assert.equal(proxyWouldBeBypassed("https://[2001:db8::]/x", { HTTPS_PROXY: "http://p:1", NO_PROXY: "2001:db8::8080" }, []), true, "R7-14 control: non-matching IPv6 must not be exempted");
    assert.equal(proxyWouldBeBypassed("https://[::2]/x", { HTTPS_PROXY: "http://p:1", NO_PROXY: "::1" }, []), true, "R7-14 control: ::1 must not exempt ::2");
    assert.equal(proxyWouldBeBypassed(proxyUrl, { HTTPS_PROXY: "http://p:1", NODE_USE_ENV_PROXY: "1" }, []), !/^(22\.(2[1-9]|[3-9]\d)|2[4-9]|[3-9]\d)\./.test(process.versions.node));
    const proxyRes = await checkLatestVersion({ currentVersion: UPDATE_CHECK_VERSION, cachePath: null, env: { HTTPS_PROXY: "http://127.0.0.1:9" } });
    assert.match(proxyRes.reason, /^proxy_set_but_node_env_proxy_off/);
    const bogusCli = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--bogus-flag", "--json"], { encoding: "utf8" });
    assert.equal(bogusCli.status, 2, "update-check --bogus-flag must exit 2");
    assert.equal(JSON.parse(bogusCli.stdout).error?.code, "usage_or_input_error");

    const hugeCache = join(scratch, "huge-update-cache.json");
    writeFileSync(hugeCache, `{"latestVersion":"9.9.9","checkedAt":${Date.now()},"pad":"${"x".repeat(1_100_000)}"}`);
    const hugeCacheRes = await checkLatestVersion({
      currentVersion: UPDATE_CHECK_VERSION,
      cachePath: hugeCache,
      env: { DSAF_OFFLINE: "1" },
    });
    assert.equal(hugeCacheRes.reason, "offline_cache_miss", "R21-SEC-L1: >1 MB update cache file must fail open without reading");

    // R-38: reject untrimmed latestVersion and non-string checkedAt; cancel res.body on !res.ok / oversized content-length
    const badTrimCache = join(scratch, "bad-trim-cache.json");
    writeFileSync(badTrimCache, JSON.stringify({ latestVersion: "\n9999.9.9\r\n", checkedAt: new Date().toISOString() }));
    assert.equal(readCachedUpdate(UPDATE_CHECK_VERSION, badTrimCache).reason, "cache_invalid", "R-38: untrimmed latestVersion must be rejected");
    const badArrCache = join(scratch, "bad-arr-cache.json");
    writeFileSync(badArrCache, JSON.stringify({ latestVersion: "9999.9.9", checkedAt: [new Date().toISOString()] }));
    assert.equal(readCachedUpdate(UPDATE_CHECK_VERSION, badArrCache).reason, "cache_invalid", "R-38: array checkedAt must be rejected");

    let cancelled429 = false;
    const res429 = await checkLatestVersion({
      currentVersion: UPDATE_CHECK_VERSION,
      cachePath: null,
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        body: { cancel: async () => { cancelled429 = true; } },
      }),
    });
    assert.equal(res429.ok, false);
    assert.equal(res429.reason, "HTTP 429");
    assert.equal(cancelled429, true, "R-38: !res.ok must cancel res.body");

    // R-39: streaming body reader, MAX_REGISTRY_BYTES truncation, oversized content-length, and AbortController timeout
    const streamRes = await checkLatestVersion({
      currentVersion: UPDATE_CHECK_VERSION,
      cachePath: null,
      fetchImpl: async () => {
        const parts = [Buffer.from('{"version":'), Buffer.from('"9999.9.9"}')];
        let idx = 0;
        return {
          ok: true,
          status: 200,
          body: {
            getReader: () => ({
              read: async () => (idx < parts.length ? { done: false, value: parts[idx++] } : { done: true, value: undefined }),
              cancel: async () => {},
              releaseLock: () => {},
            }),
          },
        };
      },
    });
    assert.equal(streamRes.ok, true, "R-39: streaming body reader must parse multi-chunk JSON");
    assert.equal(streamRes.latestVersion, "9999.9.9");

    let streamReaderCancelled = false;
    const hugeStreamRes = await checkLatestVersion({
      currentVersion: UPDATE_CHECK_VERSION,
      cachePath: null,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: async () => ({ done: false, value: Buffer.alloc(300_000, 120) }),
            cancel: async () => { streamReaderCancelled = true; },
            releaseLock: () => {},
          }),
        },
      }),
    });
    assert.equal(hugeStreamRes.ok, false);
    assert.match(hugeStreamRes.reason, /exceeded/i);
    assert.equal(streamReaderCancelled, true, "R-39: oversized stream must cancel reader");

    let clCancelled = false;
    const clHugeRes = await checkLatestVersion({
      currentVersion: UPDATE_CHECK_VERSION,
      cachePath: null,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Map([["content-length", "300000"]]),
        body: { cancel: async () => { clCancelled = true; } },
      }),
    });
    assert.equal(clHugeRes.ok, false);
    assert.match(clHugeRes.reason, /exceeded/i);
    assert.equal(clCancelled, true, "R-38: oversized content-length must cancel res.body");

    const timeoutRes = await checkLatestVersion({
      currentVersion: UPDATE_CHECK_VERSION,
      cachePath: null,
      timeoutMs: 15,
      fetchImpl: (_url, init) =>
        new Promise((_, reject) => {
          init.signal.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.reason, "timeout", "R-39: AbortController timeout must yield reason='timeout'");

    // R5-18: UTF-8 BOM in update-check cache & registry JSON
    const bomCache = join(scratch, "r518-bom-cache.json");
    writeFileSync(bomCache, `\uFEFF${JSON.stringify({ latestVersion: "9999.9.9", checkedAt: new Date().toISOString() })}`);
    const bomCacheRes = readCachedUpdate(UPDATE_CHECK_VERSION, bomCache);
    assert.equal(bomCacheRes.ok, true, "R5-18: readCachedUpdate must accept UTF-8 BOM cache JSON");
    assert.equal(bomCacheRes.latestVersion, "9999.9.9");
    assert.equal(bomCacheRes.outdated, true);

    const bomBadCache = join(scratch, "r518-bom-bad-cache.json");
    writeFileSync(bomBadCache, "\uFEFF{bad");
    const bomBadRes = readCachedUpdate(UPDATE_CHECK_VERSION, bomBadCache);
    assert.equal(bomBadRes.ok, false, "R5-18 control: malformed BOM cache JSON returns ok=false");
    assert.match(bomBadRes.reason, /JSON/i, "R5-18 control: malformed BOM cache JSON surfaces JSON parse error");

    const bomFetchRes = await checkLatestVersion({
      currentVersion: UPDATE_CHECK_VERSION,
      cachePath: null,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => '\uFEFF{"version":"9999.9.9"}',
      }),
    });
    assert.equal(bomFetchRes.ok, true, "R5-18 control: registry response with UTF-8 BOM parses cleanly");
    assert.equal(bomFetchRes.latestVersion, "9999.9.9");

    // R9-12: UTF-16LE/BE BOM cache JSON and binary NUL-byte rejection in readCachedUpdate
    const toUtf16LeBom = (s) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);
    const toUtf16BeBom = (s) => {
      const le = Buffer.from(s, "utf16le");
      le.swap16();
      return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
    };
    const cachePayload = JSON.stringify({ latestVersion: "9999.9.9", checkedAt: new Date().toISOString() });
    const u16LeCache = join(scratch, "r912-u16le-cache.json");
    writeFileSync(u16LeCache, toUtf16LeBom(cachePayload));
    const u16LeRes = readCachedUpdate(UPDATE_CHECK_VERSION, u16LeCache);
    assert.equal(u16LeRes.ok, true, "R9-12: UTF-16LE BOM cache file must decode cleanly");
    assert.equal(u16LeRes.latestVersion, "9999.9.9");
    assert.equal(u16LeRes.outdated, true);

    const u16BeCache = join(scratch, "r912-u16be-cache.json");
    writeFileSync(u16BeCache, toUtf16BeBom(cachePayload));
    const u16BeRes = readCachedUpdate(UPDATE_CHECK_VERSION, u16BeCache);
    assert.equal(u16BeRes.ok, true, "R9-12: UTF-16BE BOM cache file must decode cleanly");
    assert.equal(u16BeRes.latestVersion, "9999.9.9");
    assert.equal(u16BeRes.outdated, true);

    const binCache = join(scratch, "r912-bin-cache.json");
    writeFileSync(binCache, Buffer.from([0x00, 0x01, 0x02, 0x00, 0x7b, 0x00, 0x03]));
    const binCacheRes = readCachedUpdate(UPDATE_CHECK_VERSION, binCache);
    assert.equal(binCacheRes.ok, false, "R9-12 control: binary cache file with NUL bytes must fail cleanly");
    assert.equal(binCacheRes.reason, "cache_invalid");

    console.log("UPDATE_CHECK_SELF_TEST_PASSED (semver + suppression + 24h cache + offline fail-open + stderr notice)");
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function canonPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const isEntry = Boolean(process.argv[1]) && canonPath(process.argv[1]) === canonPath(fileURLToPath(import.meta.url));
if (isEntry) {
  try {
    const { values } = parseArgs({
      options: {
        offline: { type: "boolean", default: false },
        refresh: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help) {
      console.log("Usage: node skill/scripts/update-check.mjs [--offline] [--refresh] [--json] [--self-test] [--help]");
      process.exit(0);
    }
    if (values["self-test"]) {
      process.exit(await runSelfTest());
    }
    const res = await checkLatestVersion({
      cacheOnly: Boolean(values.offline),
      forceRefresh: Boolean(values.refresh),
    });
    if (values.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else if (res.outdated) {
      console.log(`Update available: v${escCtl(res.currentVersion)} -> v${escCtl(res.latestVersion)} (cached=${res.fromCache})`);
    } else if (res.ok) {
      console.log(`Up to date: v${escCtl(res.currentVersion)} (latest=v${escCtl(res.latestVersion)}, cached=${res.fromCache})`);
    } else {
      console.log(`Update check skipped/unavailable: ${escCtl(res.reason || "offline")} (installed=v${escCtl(res.currentVersion)})`);
    }
  } catch (err) {
    const code =
      typeof err?.code === "string" && err.code.startsWith("ERR_PARSE_ARGS_")
        ? 2
        : err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError
        ? 3
        : 2;
    emitErrorJsonAndExit(code, err instanceof Error ? err.message : String(err), process.argv.slice(2));
  }
}
