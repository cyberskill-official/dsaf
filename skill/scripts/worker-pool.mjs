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
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { MessageChannel, Worker, isMainThread, receiveMessageOnPort, threadId, workerData } from "node:worker_threads";
import { isDirectCliEntry } from "./command-manifest.mjs";

export const WORKER_POOL_VERSION = "2026.12.4";

/** `--jobs` value: undefined/1 = sequential, `auto` = cores - 1 (at least 1), otherwise a whole number >= 1. */
export function resolveJobs(value) {
  if (value === undefined || value === null) return 1;
  const raw = String(value).trim().toLowerCase();
  if (raw === "auto") return Math.max(1, availableParallelism() - 1);
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new Error(`Invalid --jobs '${value}'. Expected a whole number >= 1 or 'auto'.`);
  return Number(raw);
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
  // C3: batches that overlap in time (the hook phase and the token scan of one `check`) share the same threads, one
  // task after the other per thread, instead of doubling the thread count and the loaded script copies.
  while (liveWorkers.length < jobs) {
    if (!supervisor) {
      const { port1, port2 } = new MessageChannel();
      const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { dsafSupervisor: { control: port2 } }, transferList: [port2], stdout: false, stderr: false });
      worker.on("exit", () => {
        for (const w of liveWorkers) Atomics.store(w.gone, 0, 1);
        for (const sig of activeSignals) {
          Atomics.add(sig, 0, 1);
          Atomics.notify(sig, 0);
        }
      });
      worker.unref();
      supervisor = { worker, control: port1 };
    }
    const { port1, port2 } = new MessageChannel();
    const gone = new Int32Array(new SharedArrayBuffer(4));
    supervisor.control.postMessage({ tasks: port2, gone }, [port2]);
    liveWorkers.push({ tasks: port1, gone });
  }
  openBatches++;
  const mine = liveWorkers.slice(0, jobs);
  for (let index = 0; index < jobs; index++) {
    const { port1, port2 } = new MessageChannel();
    mine[index].tasks.postMessage({ moduleUrl, exportName, payload, index, port: port2, signal }, [port2]);
    ports.push(port1);
  }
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
            if (!msg && Atomics.load(mine[i].gone, 0)) {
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
        for (const p of ports) p.close();
        // ponytail: a batch that is started and never collected keeps the threads until the process exits; a thread
        // that ended stays in the pool (and fails its tasks) until the last open batch is collected.
        if (--openBatches === 0) {
          liveWorkers.length = 0;
          supervisor?.worker.terminate(); // ends the task threads with it
          supervisor = null;
        }
        const bad = out.find((m) => !m.ok);
        // The code lets a CLI report a lost thread as "tool could not finish" (exit 3) instead of bad input.
        if (bad) throw Object.assign(new Error(`worker failed: ${bad.error}`), bad.ended ? { code: "DSAF_WORKER_LOST" } : {});
        return out.map((m) => m.result);
      } finally {
        activeSignals.delete(signal);
      }
    },
  };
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
  assert.ok(resolveJobs("auto") >= 1);
  for (const bad of ["0", "-1", "1.5", "many", ""]) assert.throws(() => resolveJobs(bad), /Invalid --jobs/);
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
  const [idsB, idsA] = [b.collect(), a.collect()];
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
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB, maxYoungGenerationSizeMb: 16 },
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
