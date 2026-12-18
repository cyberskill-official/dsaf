#!/usr/bin/env node
/**
 * DSAF worker pool (C5) — runs one exported function of a module in N `node:worker_threads` and hands the results
 * back to a caller that stays synchronous (`collect()` blocks on Atomics.wait and drains the ports with
 * receiveMessageOnPort). The scanners are synchronous end to end, so no caller has to become async for `--jobs`.
 *
 * Zero dependencies. The task function must be a named export taking `(payload, workerIndex)`; payload and result
 * travel by structured clone (SharedArrayBuffers in the payload are shared, which is how workers split the work).
 */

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
  "--debug-arraybuffer-allocations",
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

const WORKER_PERMISSION_VALUE_FLAGS = new Set(["--allow-fs-read", "--allow-fs-write"]);
const WORKER_PERMISSION_BOOL_FLAGS = new Set([
  "--allow-addons",
  "--allow-child-process",
  "--allow-ffi",
  "--allow-fs-vfs",
  "--allow-inspector",
  "--allow-net",
  "--allow-openssl-store",
  "--allow-wasi",
  "--allow-worker",
]);

function normalizeExecFlagName(flag) {
  if (!flag.startsWith("--")) return flag;
  const body = flag.slice(2).replace(/_/g, "-");
  return `--${body}`;
}

/** The parent's exec flags without entry-only or Worker-disallowed V8/process flags. */
export function workerExecArgv(argv = process.execArgv) {
  const out = [];
  let strippedPermission = false;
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
      if (baseBool === "--experimental-permission" || baseBool === "--permission") strippedPermission = true;
      continue;
    }
    const isPermVal = WORKER_PERMISSION_VALUE_FLAGS.has(flag) || WORKER_PERMISSION_VALUE_FLAGS.has(baseBool);
    const isPermBool = !isPermVal && (WORKER_PERMISSION_BOOL_FLAGS.has(flag) || WORKER_PERMISSION_BOOL_FLAGS.has(baseBool));
    out.push({ raw: arg, perm: isPermVal || isPermBool });
    if (eq === -1 && isPermVal && i + 1 < argv.length) {
      const nextBase = normalizeExecFlagName(String(argv[i + 1]).split("=")[0]);
      if (nextBase !== "--experimental-permission" && nextBase !== "--permission") {
        out.push({ raw: String(argv[++i]), perm: true });
      }
    }
  }
  return (strippedPermission ? out.filter((entry) => !entry.perm) : out).map((entry) => entry.raw);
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
        // `workers`: the task threads this supervisor started. Its exit (an error, or the terminate() of a pool that was
        // torn down) marks only those as gone: an exit event that arrives after a new supervisor took over must not fail
        // the new batch's threads.
        const sup = { worker, control: port1, workers: [] };
        const wakeDead = () => {
          if (supervisor !== sup) {
            for (const w of sup.workers) Atomics.store(w.gone, 0, 1);
            return;
          }
          supervisor = null;
          for (const w of sup.workers) Atomics.store(w.gone, 0, 1);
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
      const entry = { tasks: port1, gone };
      supervisor.workers.push(entry);
      liveWorkers.push(entry);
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

// The self-test suite lives in worker-pool-selftest.mjs and is loaded only for --self-test, so normal worker-pool runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./worker-pool-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("worker-pool-selftest.mjs")) throw err;
    console.error("ERROR: dsaf worker-pool --self-test needs worker-pool-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    WORKER_POOL_MODULE_URL: import.meta.url,
    AUTO_JOBS_MAX,
    autoJobs,
    getLiveWorkerCount: () => liveWorkers.length,
    getOpenBatches: () => openBatches,
    parseJobs,
    resolveJobs,
    startWorkers,
    wantsWorkers,
    workerCount,
    workerExecArgv,
  });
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
  if (process.argv.includes("--self-test")) {
    runSelfTest().then((code) => process.exit(code), (err) => process.nextTick(() => { throw err; }));
  } else {
    console.error("worker-pool.mjs is an internal module (use --self-test).");
    process.exit(2);
  }
}
