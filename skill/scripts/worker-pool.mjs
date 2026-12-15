#!/usr/bin/env node
/**
 * DSAF worker pool (C5) — runs one exported function of a module in N `node:worker_threads` and hands the results
 * back to a caller that stays synchronous (`collect()` blocks on Atomics.wait and drains the ports with
 * receiveMessageOnPort). The scanners are synchronous end to end, so no caller has to become async for `--jobs`.
 *
 * Zero dependencies. The task function must be a named export taking `(payload, workerIndex)`; payload and result
 * travel by structured clone (SharedArrayBuffers in the payload are shared, which is how workers split the work).
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { MessageChannel, Worker, isMainThread, receiveMessageOnPort, threadId, workerData } from "node:worker_threads";
import { isDirectCliEntry } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const WORKER_POOL_VERSION = DSAF_VERSION;

// `--jobs auto` sizing. Each worker is a V8 isolate that loads the scanner modules and keeps its own heap: about
// 80-100 MB of resident memory per worker on a 700-file scan, while the run's serial phases (discovery, the whole-repo
// token, adoption and report phases) cap the speed-up: on that scan 3 workers were as fast as 11, at half the memory.
// So `auto` starts one worker per AUTO_FILES_PER_JOB files to scan, at most AUTO_JOBS_MAX and at most cores - 1.
export const AUTO_FILES_PER_JOB = 200;
export const AUTO_JOBS_MAX = 4;

// Exec flags that only apply to the main entry or are disallowed by `new Worker({ execArgv })`
// (ERR_INPUT_TYPE_NOT_ALLOWED / ERR_WORKER_INVALID_EXEC_ARGV). Each value flag consumes its next argument when
// written without `=`. Note V8 accepts both `-` and `_` spellings (`--max-old-space-size` / `--max_old_space_size`).
const ENTRY_ONLY_EXEC_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-pe", "--input-type", "-c", "--check", "-i", "--interactive", "-h", "--help", "-v", "--version", "--v8-options", "--run", "--completion-bash"]);
const BUNDLED_SHORT_ENTRY_FLAG_RE = /^-[a-z]*[epchiv][a-z]*$/;
const WORKER_DISALLOWED_BOOL_FLAGS = new Set([
  "--abort-on-uncaught-exception",
  "--bench",
  "--build-sea",
  "--cpu-prof",
  "--disallow-code-generation-from-strings",
  "--enable-etw-stack-walking",
  "--enable-fips",
  "--enable-fips-indicator-events",
  "--experimental-permission",
  "--experimental-shadow-realm",
  "--expose-gc",
  "--force-fips",
  "--heap-prof",
  "--inspect-brk",
  "--inspect-wait",
  "--interpreted-frames-native-stack",
  "--jitless",
  "--node-memory-debug",
  "--node-snapshot",
  "--openssl-legacy-provider",
  "--openssl-shared-config",
  "--perf-basic-prof",
  "--perf-basic-prof-only-functions",
  "--perf-prof",
  "--perf-prof-unwinding-info",
  "--predictable",
  "--prof",
  "--report-compact",
  "--report-on-fatalerror",
  "--report-on-process-timeout",
  "--trace-events-enabled",
  "--trace-gc",
  "--trace-opt",
  "--trace-deopt",
  "--trace-require-module",
  "--trace-sigint",
  "--use-bundled-ca",
  "--use-openssl-ca",
  "--zero-fill-buffers",
]);
const WORKER_DISALLOWED_VALUE_FLAGS = new Set([
  "--bench-isolation",
  "--bench-name-pattern",
  "--bench-reporter",
  "--bench-reporter-destination",
  "--bench-samples",
  "--bench-warmup",
  "--cpu-prof-dir",
  "--cpu-prof-interval",
  "--cpu-prof-name",
  "--debug-port",
  "--disable-proto",
  "--disable-wasm-trap-handler",
  "--experimental-config-file",
  "--experimental-default-type",
  "--experimental-loader",
  "--experimental-sea-config",
  "--experimental-test-isolation",
  "--heap-prof-dir",
  "--heap-prof-interval",
  "--heap-prof-name",
  "--heapsnapshot-near-heap-limit",
  "--icu-data-dir",
  "--inspect-port",
  "--inspect-publish-uid",
  "--loader",
  "--max-heap-size",
  "--max-new-space-size",
  "--max-old-space-size",
  "--max-old-space-size-percentage",
  "--max-semi-space-size",
  "--openssl-config",
  "--process-timeout",
  "--report-dir",
  "--report-directory",
  "--report-filename",
  "--secure-heap",
  "--secure-heap-min",
  "--snapshot-blob",
  "--stack-trace-limit",
  "--test-isolation",
  "--title",
  "--tls-cipher-list",
  "--tls-max-v1.2",
  "--tls-max-v1.3",
  "--tls-min-v1.0",
  "--tls-min-v1.1",
  "--tls-min-v1.2",
  "--tls-min-v1.3",
  "--trace-event-categories",
  "--trace-event-file-pattern",
  "--unhandled-rejections",
  "--use-largepages",
  "--v8-pool-size",
]);

function normalizeExecFlagName(flag) {
  if (!flag.startsWith("--")) return flag;
  const body = flag.slice(2).replace(/_/g, "-");
  return `--${body}`;
}

/** The parent's exec flags without entry-only or Worker-disallowed V8/process flags. */
export function workerExecArgv(argv = process.execArgv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg === "--") break;
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const rawFlag = eq === -1 ? arg : arg.slice(0, eq);
    const flag = normalizeExecFlagName(rawFlag);
    const baseBool = flag.startsWith("--no-") ? `--${flag.slice(5)}` : flag;
    if (ENTRY_ONLY_EXEC_FLAGS.has(rawFlag) || ENTRY_ONLY_EXEC_FLAGS.has(flag) || (eq === -1 && BUNDLED_SHORT_ENTRY_FLAG_RE.test(rawFlag))) {
      if (
        eq === -1 &&
        (rawFlag === "--eval" ||
          rawFlag === "--print" ||
          rawFlag === "--input-type" ||
          rawFlag === "--run" ||
          /^-[a-z]*[ep][a-z]*$/.test(rawFlag))
      ) {
        i++;
      }
      continue;
    }
    if (WORKER_DISALLOWED_VALUE_FLAGS.has(flag) || WORKER_DISALLOWED_VALUE_FLAGS.has(baseBool)) {
      if (eq === -1) i++;
      continue;
    }
    if (WORKER_DISALLOWED_BOOL_FLAGS.has(flag) || WORKER_DISALLOWED_BOOL_FLAGS.has(baseBool)) {
      continue;
    }
    out.push(arg);
  }
  return out;
}

function workerResourceLimits(argv = process.execArgv) {
  let maxOldGenerationSizeMb = WORKER_HEAP_MB;
  let maxYoungGenerationSizeMb = 16;
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = normalizeExecFlagName(eq === -1 ? arg : arg.slice(0, eq));
    if (flag === "--max-old-space-size" || flag === "--max-semi-space-size") {
      const rawVal = eq !== -1 ? arg.slice(eq + 1) : argv[i + 1];
      if (eq === -1) i++;
      const num = Number(rawVal);
      if (Number.isFinite(num) && num > 0) {
        if (flag === "--max-old-space-size") maxOldGenerationSizeMb = Math.min(WORKER_HEAP_MB, Math.floor(num));
        else maxYoungGenerationSizeMb = Math.min(64, Math.max(1, Math.floor(num)));
      }
    }
  }
  return { maxOldGenerationSizeMb, maxYoungGenerationSizeMb };
}

/** Worker count `--jobs auto` uses for `files` files on `cores` cores (default: this machine); 1 means sequential. */
export function autoJobs(files, cores = availableParallelism()) {
  const byCores = Math.max(1, Math.floor(cores) - 1);
  const byFiles = Number.isFinite(files) ? Math.max(1, Math.floor(files / AUTO_FILES_PER_JOB)) : AUTO_JOBS_MAX;
  return Math.min(byCores, byFiles, AUTO_JOBS_MAX);
}

/** Validate a `--jobs` value and keep `auto` as the string "auto" (it is sized later, once the file count is known). */
export function parseJobs(value) {
  if (value === undefined || value === null) return 1;
  const raw = String(value).trim().toLowerCase();
  if (raw === "auto") return "auto";
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new Error(`Invalid --jobs '${value}'. Expected a whole number >= 1 or 'auto'.`);
  return Number(raw);
}

/**
 * `--jobs` value as a worker count: undefined = 1 (sequential), a whole number >= 1 as given, `auto` = autoJobs()
 * for `files` files (without `files`: the most `auto` would ever start on this machine).
 */
export function resolveJobs(value, { files, cores } = {}) {
  const jobs = parseJobs(value);
  return jobs === "auto" ? autoJobs(files, cores) : jobs;
}

/** True when `jobs` (a parseJobs result or a caller's raw option) may start workers: `auto` or a number above 1. */
export function wantsWorkers(jobs) {
  return String(jobs ?? "").trim().toLowerCase() === "auto" || Number(jobs) > 1;
}

/**
 * Worker count for a scan of `fileCount` files, from a caller's raw `jobs` option: `auto` is sized by autoJobs(), any
 * other value as before (`Number(jobs) || 1`), and never more workers than files. A result of 0 or 1 means sequential.
 * `auto` also uses the threads an open batch already runs (the hook phase of `check` while its token scan starts):
 * they are loaded and idle once their own share is done, so using them costs no new heap.
 */
export function workerCount(jobs, fileCount, cores) {
  const auto = String(jobs ?? "").trim().toLowerCase() === "auto";
  const n = auto ? Math.max(autoJobs(fileCount, cores), Math.min(liveWorkers.length, autoJobs(undefined, cores))) : Number(jobs) || 1;
  return Math.min(n, fileCount);
}

/**
 * Start `jobs` workers that each call `(await import(moduleUrl))[exportName](payload, index)`.
 * Returns `{ collect() }`; `collect()` blocks until every worker has answered and returns the results by worker index.
 * A task that throws makes `collect()` throw the same message; so does a thread that ends without answering.
 */
export function startWorkers({ moduleUrl, exportName, jobs, payload }) {
  if (!Number.isInteger(jobs) || jobs < 1) {
    throw new Error(`Invalid worker pool jobs count '${jobs}'. Expected integer >= 1.`);
  }
  const signal = new Int32Array(new SharedArrayBuffer(4));
  activeSignals.add(signal);
  const ports = [];
  let createdBatch = false;
  let spawnedSupervisor = null;
  try {
    // C3: batches that overlap in time (the hook phase and the token scan of one `check`) share the same threads, one
    // task after the other per thread, instead of doubling the thread count and the loaded script copies.
    while (liveWorkers.length < jobs) {
      if (!supervisor) {
        const { port1, port2 } = new MessageChannel();
        const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { dsafSupervisor: { control: port2 } }, transferList: [port2], stdout: false, stderr: false, execArgv: workerExecArgv() });
        const sup = { worker, control: port1 };
        const wakeDead = () => {
          if (supervisor === sup) supervisor = null;
          for (const w of liveWorkers) Atomics.store(w.gone, 0, 1);
          for (const sig of activeSignals) {
            Atomics.add(sig, 0, 1);
            Atomics.notify(sig, 0);
          }
        };
        worker.on("exit", wakeDead);
        worker.on("error", wakeDead);
        worker.unref();
        supervisor = sup;
        spawnedSupervisor = sup;
      }
      const { port1, port2 } = new MessageChannel();
      const gone = new Int32Array(new SharedArrayBuffer(4));
      supervisor.control.postMessage({ tasks: port2, gone }, [port2]);
      liveWorkers.push({ tasks: port1, gone });
    }
    const mine = liveWorkers.slice(0, jobs);
    for (let index = 0; index < jobs; index++) {
      const { port1, port2 } = new MessageChannel();
      ports.push(port1);
      mine[index].tasks.postMessage({ moduleUrl, exportName, payload, index, port: port2, signal }, [port2]);
    }
    openBatches++;
    createdBatch = true;
    return {
      collect() {
        try {
          const out = new Array(jobs);
          let got = 0;
          while (got < jobs) {
            const seen = Atomics.load(signal, 0);
            for (let i = 0; i < jobs; i++) {
              if (out[i]) continue;
              let msg = receiveMessageOnPort(ports[i]);
              // A thread that ended (heap limit, process.exit in a task) is seen here within the 1 s wait below. The port
              // is read once more first: an answer posted just before the thread ended still counts.
              if (!msg && (Atomics.load(mine[i].gone, 0) || !supervisor)) {
                msg = receiveMessageOnPort(ports[i]) || {
                  message: { ok: false, ended: true, error: `thread ended without an answer (each worker heap is limited to ${WORKER_HEAP_MB} MB; --jobs 1 runs without that limit)` },
                };
              }
              if (msg) {
                out[i] = msg.message;
                got++;
              }
            }
            if (got < jobs) Atomics.wait(signal, 0, seen, 1000);
          }
          const bad = out.find((m) => !m.ok);
          // The code lets a CLI report a lost thread as "tool could not finish" (exit 3) instead of bad input.
          if (bad) throw Object.assign(new Error(`worker failed: ${bad.error}`), bad.ended ? { code: "DSAF_WORKER_LOST" } : {});
          return out.map((m) => m.result);
        } finally {
          for (const p of ports) {
            try {
              p.close();
            } catch {}
          }
          // ponytail: a batch that is started and never collected keeps the threads until the process exits; a thread
          // that ended stays in the pool (and fails its tasks) until the last open batch is collected.
          if (--openBatches <= 0) {
            openBatches = 0;
            liveWorkers.length = 0;
            try {
              supervisor?.worker.terminate();
            } catch {}
            supervisor = null;
          }
          activeSignals.delete(signal);
        }
      },
    };
  } catch (err) {
    for (const p of ports) {
      try {
        p.close();
      } catch {}
    }
    if (!createdBatch && openBatches === 0) {
      liveWorkers.length = 0;
      const toStop = supervisor || spawnedSupervisor;
      if (toStop) {
        try {
          toStop.worker.terminate();
        } catch {}
        if (supervisor === toStop) supervisor = null;
      }
    }
    activeSignals.delete(signal);
    throw err;
  }
}

const liveWorkers = [];
const activeSignals = new Set();
let openBatches = 0;
// C3: V8 lets a thread's heap float to several hundred MB of garbage when its ceiling is the 4 GB default; with this
// ceiling a thread stays at 200-300 MB on a 20k-file scan (65 MB live). A thread that hits it ends alone, and the
// supervisor thread (the task threads' parent, free to see their exit while the main thread blocks) flags it.
const WORKER_HEAP_MB = 1536;
let supervisor = null;

async function runTask({ moduleUrl, exportName, payload, index, port, signal }) {
  let msg;
  try {
    // A worker inherits the parent's argv; point argv[1] here so the imported script does not take itself for the CLI entry.
    process.argv = [process.argv[0], fileURLToPath(import.meta.url)];
    const mod = await import(moduleUrl);
    msg = { ok: true, result: mod[exportName](payload, index) };
  } catch (err) {
    msg = { ok: false, error: String(err?.stack || err) };
  }
  try {
    port.postMessage(msg);
  } catch (err) {
    // a result that cannot be cloned must still answer, or collect() would wait forever
    port.postMessage({ ok: false, error: String(err?.stack || err) });
  }
  port.close();
  Atomics.add(signal, 0, 1);
  Atomics.notify(signal, 0);
}

/** Self-test task: workers pull indexes from a shared counter, exactly like the per-file scan does. */
export function selfTestTask({ next, count, failAt }, index) {
  if (failAt === "exit") process.exit(1);
  if (failAt === "heap") for (const hog = []; ; ) hog.push(new Array(1e6).fill(hog.length));
  if (count === undefined) return threadId;
  const cursor = new Int32Array(next);
  const mine = [];
  for (let i = Atomics.add(cursor, 0, 1); i < count; i = Atomics.add(cursor, 0, 1)) {
    if (i === failAt) throw new Error(`boom at ${i}`);
    mine.push(i * i);
  }
  return { index, mine };
}

function runSelfTest() {
  assert.equal(resolveJobs(undefined), 1);
  assert.equal(resolveJobs("4"), 4);
  assert.ok(resolveJobs("auto") >= 1 && resolveJobs("auto") <= AUTO_JOBS_MAX);
  for (const bad of ["0", "-1", "1.5", "many", ""]) {
    assert.throws(() => resolveJobs(bad), /Invalid --jobs/);
    assert.throws(() => parseJobs(bad), /Invalid --jobs/);
  }
  // `auto`: one worker per 200 files, at most 4 and at most cores - 1 (small projects stay sequential).
  const autoCases = [
    // [files, cores, expected]
    [0, 12, 1], [10, 12, 1], [199, 12, 1], [399, 12, 1], [400, 12, 2], [714, 12, 3], [800, 12, 4], [20_000, 12, 4],
    [714, 1, 1], [714, 2, 1], [714, 3, 2], [714, 4, 3], [20_000, 4, 3], [20_000, 64, 4], [100, 64, 1],
  ];
  for (const [files, cores, want] of autoCases) {
    assert.equal(autoJobs(files, cores), want, `autoJobs(${files} files, ${cores} cores)`);
    assert.equal(resolveJobs("auto", { files, cores }), want);
    assert.equal(resolveJobs(" AUTO ", { files, cores }), want);
    assert.equal(workerCount("auto", files, cores), Math.min(want, files), `workerCount(auto, ${files}, ${cores})`);
  }
  assert.equal(autoJobs(undefined, 12), AUTO_JOBS_MAX, "auto without a file count: the most it would start");
  assert.equal(autoJobs(undefined, 2), 1);
  // explicit numbers are honoured as given (only capped by the file count at the call site, as before)
  for (const cores of [1, 2, 12, 64]) {
    for (const n of [1, 2, 7, 16]) {
      assert.equal(resolveJobs(String(n), { files: 10, cores }), n);
      assert.equal(parseJobs(n), n);
      assert.equal(workerCount(n, 714, cores), n);
      assert.equal(workerCount(String(n), 3, cores), Math.min(n, 3));
    }
  }
  assert.equal(parseJobs(undefined), 1);
  assert.equal(parseJobs("Auto"), "auto");
  assert.equal(workerCount(undefined, 50), 1);
  assert.equal(workerCount(0, 50), 1, "a library caller's 0 stays sequential, as before");
  assert.equal(workerCount(4, 0), 0, "no files: no workers");
  assert.ok(wantsWorkers("auto") && wantsWorkers(2) && wantsWorkers("3"));
  assert.ok(!wantsWorkers(undefined) && !wantsWorkers(1) && !wantsWorkers("1") && !wantsWorkers(0));
  // Inline-script and Worker-disallowed V8/process flags never reach a worker; safe Node flags stay in order.
  assert.deepEqual(workerExecArgv(["--input-type=module", "-e", "code", "--max-old-space-size=512"]), []);
  assert.deepEqual(workerExecArgv(["--input-type", "module", "--eval", "code", "--no-warnings", "-p", "1"]), ["--no-warnings"]);
  assert.deepEqual(workerExecArgv(["-ep", "1+1", "--max-old-space-size", "512", "--expose-gc", "--prof", "--title=dsaf", "--stack-trace-limit=20", "--max-semi-space-size=16", "--enable-source-maps"]), ["--enable-source-maps"]);
  assert.deepEqual(workerExecArgv(["--max_old_space_size=512", "--expose_gc", "--no-warnings"]), ["--no-warnings"]);
  assert.deepEqual(workerExecArgv(["--eval=code", "--enable-source-maps"]), ["--enable-source-maps"]);
  assert.deepEqual(
    workerExecArgv([
      "--cpu-prof",
      "--cpu-prof-dir=/tmp/prof",
      "--heap-prof",
      "--heap-prof-dir=/tmp/prof",
      "--perf-basic-prof",
      "--perf-basic-prof-only-functions",
      "--perf-prof",
      "--perf-prof-unwinding-info",
      "--experimental-default-type=module",
      "--experimental-default-type",
      "commonjs",
      "--enable-source-maps",
    ]),
    ["--enable-source-maps"],
    "C2-05: workerExecArgv strips cpu/heap/perf profiling and --experimental-default-type flags"
  );
  assert.deepEqual(
    workerExecArgv([
      "--trace-events-enabled",
      "--trace_events_enabled=1",
      "--no-node-snapshot",
      "--node-snapshot",
      "--experimental-shadow-realm",
      "--experimental-permission",
      "--inspect-brk",
      "--inspect-brk=127.0.0.1:0",
      "--inspect-wait",
      "--inspect_wait=0",
      "--enable-source-maps",
    ]),
    ["--enable-source-maps"],
    "C3-03: workerExecArgv strips Worker-disallowed and debugger-blocking flags across bool, =..., and prefix forms"
  );
  assert.deepEqual(workerExecArgv([]), []);
  // End to end: a caller with inline-script + Worker-forbidden V8/process flags gets its results instead of failing.
  const inline = spawnSync(
    process.execPath,
    [
      "--max-old-space-size=512",
      "--expose-gc",
      "--stack-trace-limit=20",
      "--title=dsaf-worker-test",
      "--input-type=module",
      "-e",
      `const { startWorkers } = await import(${JSON.stringify(import.meta.url)});
const out = startWorkers({ moduleUrl: ${JSON.stringify(import.meta.url)}, exportName: "selfTestTask", jobs: 2, payload: {} }).collect();
console.log("INLINE_WORKERS_OK " + out.length);`,
    ],
    { encoding: "utf8", timeout: 60_000 }
  );
  assert.equal(inline.status, 0, `workers start under an inline module script: ${inline.error ? inline.error.message : inline.stderr}`);
  assert.match(inline.stdout, /INLINE_WORKERS_OK 2/);
  for (const badPool of [0, -1, 1.5, "2", NaN]) {
    assert.throws(() => startWorkers({ moduleUrl: import.meta.url, exportName: "selfTestTask", jobs: badPool, payload: {} }), /Invalid worker pool jobs count/);
  }
  assert.equal(openBatches, 0, "Invalid jobs must not leak openBatches");

  const run = (failAt) =>
    startWorkers({ moduleUrl: import.meta.url, exportName: "selfTestTask", jobs: 3, payload: { next: new SharedArrayBuffer(4), count: 500, failAt } }).collect();
  const res = run(-1);
  assert.deepEqual(res.map((r) => r.index), [0, 1, 2], "results come back by worker index");
  const all = res.flatMap((r) => r.mine).sort((a, b) => a - b);
  assert.deepEqual(all, Array.from({ length: 500 }, (_, i) => i * i), "every index is processed exactly once");
  assert.throws(() => run(250), /worker failed: Error: boom at 250/);
  // C3: overlapping batches run on the same threads; once every batch is collected the threads are gone.
  const ids = (jobs) => startWorkers({ moduleUrl: import.meta.url, exportName: "selfTestTask", jobs, payload: {} });
  const [a, b] = [ids(3), ids(2)];
  assert.equal(workerCount("auto", 50, 12), 3, "auto uses the threads an open batch already runs");
  assert.equal(workerCount("auto", 2, 12), 2, "... never more than files");
  assert.equal(workerCount("auto", 50, 2), 1, "... nor more than auto would start on this machine");
  assert.equal(workerCount(1, 50, 12), 1, "an explicit 1 stays sequential");
  const [idsB, idsA] = [b.collect(), a.collect()];
  assert.equal(workerCount("auto", 50, 12), 1, "with no open batch, auto is sized by the file count");
  assert.deepEqual(idsB, idsA.slice(0, 2), "a batch started while another is open reuses its threads");
  assert.equal(liveWorkers.length, 0, "threads end with the last open batch");
  // a thread that ends without answering fails its batch (and any batch sharing it) instead of blocking collect()
  const dying = startWorkers({ moduleUrl: import.meta.url, exportName: "selfTestTask", jobs: 2, payload: { failAt: "exit" } });
  const shared = ids(2);
  assert.throws(() => dying.collect(), (err) => err.code === "DSAF_WORKER_LOST" && /worker failed: thread ended without an answer/.test(err.message));
  assert.throws(() => shared.collect(), /worker failed: thread ended without an answer/);
  if (process.argv.includes("--heap")) {
    assert.throws(() => startWorkers({ moduleUrl: import.meta.url, exportName: "selfTestTask", jobs: 1, payload: { failAt: "heap" } }).collect(), /thread ended without an answer/);
    console.log("heap limit ends the thread, not the process");
  }
  assert.deepEqual(
    workerExecArgv(["-c", "--expose-gc", "--run", "build", "--allow-env=FOO"]),
    ["--allow-env=FOO"],
    "workerExecArgv keeps args after -c while dropping --run's value"
  );
  const workerFilteredRun = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { Worker } from "node:worker_threads";
const { workerExecArgv } = await import(${JSON.stringify(import.meta.url)});
const filtered = workerExecArgv([
  "--cpu-prof",
  "--heap-prof",
  "--perf-basic-prof",
  "--experimental-default-type=module",
  "--trace-events-enabled",
  "--no-node-snapshot",
  "--experimental-shadow-realm",
  "--experimental-permission",
  "--inspect-brk",
  "--inspect-brk=0",
  "--inspect-wait",
  "--inspect-wait=0",
  "--enable-source-maps",
]);
const w = new Worker(";", { eval: true, execArgv: filtered });
w.on("exit", (code) => process.exit(code));`,
    ],
    { encoding: "utf8", timeout: 15_000 }
  );
  assert.equal(workerFilteredRun.status, 0, `C2-05/C3-03: Worker must accept filtered execArgv without hanging: ${workerFilteredRun.stderr}`);
  assert.ok(!ids(3).collect().some((id) => idsA.includes(id)), "a later batch gets fresh threads");
  console.log("WORKER_POOL_SELF_TEST_PASSED");
  return 0;
}

if (!isMainThread && workerData?.dsafSupervisor) {
  workerData.dsafSupervisor.control.on("message", ({ tasks, gone }) => {
    const worker = new Worker(fileURLToPath(import.meta.url), {
      workerData: { dsafPool: { tasks } },
      transferList: [tasks],
      stdout: false,
      stderr: false,
      execArgv: workerExecArgv(),
      resourceLimits: workerResourceLimits(),
    });
    worker.on("error", () => {}); // reported through `gone`
    worker.on("exit", () => Atomics.store(gone, 0, 1));
  });
} else if (!isMainThread && workerData?.dsafPool) {
  // one task at a time, in arrival order
  let queue = Promise.resolve();
  workerData.dsafPool.tasks.on("message", (task) => (queue = queue.then(() => runTask(task))));
} else if (isDirectCliEntry(import.meta.url)) {
  if (process.argv.includes("--self-test")) process.exit(runSelfTest());
  console.error("worker-pool.mjs is an internal module (use --self-test).");
  process.exit(2);
}
