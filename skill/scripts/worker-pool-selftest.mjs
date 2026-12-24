/**
 * DSAF worker-pool self-test suite (`node worker-pool.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in worker-pool.mjs, so normal worker-pool runs never parse this file.
 * Module internals arrive through one explicit object built in worker-pool.mjs; `WORKER_POOL_MODULE_URL` is
 * worker-pool.mjs's own `import.meta.url`, so every re-spawn below still runs worker-pool.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createSections } from "./sections-selftest.mjs";

export function runSelfTest({
  WORKER_POOL_MODULE_URL,
  AUTO_JOBS_MAX,
  autoJobs,
  getLiveWorkerCount,
  getOpenBatches,
  parseJobs,
  resolveJobs,
  startWorkers,
  wantsWorkers,
  workerCount,
  workerExecArgv,
}) {
  // Sections: every one runs even after a failure, and `--filter <id>` runs a part (sections-selftest.mjs).
  const { section, finish } = createSections();
  section("jobs", () => {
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
  });
  section("worker-exec-argv", () => {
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
  });
  section("pool-end-to-end", () => {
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
        `const { startWorkers } = await import(${JSON.stringify(WORKER_POOL_MODULE_URL)});
const out = startWorkers({ moduleUrl: ${JSON.stringify(WORKER_POOL_MODULE_URL)}, exportName: "selfTestTask", jobs: 2, payload: {} }).collect();
console.log("INLINE_WORKERS_OK " + out.length);`,
      ],
      { encoding: "utf8", timeout: 60_000 }
    );
    assert.equal(inline.status, 0, `workers start under an inline module script: ${inline.error ? inline.error.message : inline.stderr}`);
    assert.match(inline.stdout, /INLINE_WORKERS_OK 2/);
    for (const badPool of [0, -1, 1.5, "2", NaN]) {
      assert.throws(() => startWorkers({ moduleUrl: WORKER_POOL_MODULE_URL, exportName: "selfTestTask", jobs: badPool, payload: {} }), /Invalid worker pool jobs count/);
    }
    assert.equal(getOpenBatches(), 0, "Invalid jobs must not leak openBatches");

    const run = (failAt) =>
      startWorkers({ moduleUrl: WORKER_POOL_MODULE_URL, exportName: "selfTestTask", jobs: 3, payload: { next: new SharedArrayBuffer(4), count: 500, failAt } }).collect();
    const res = run(-1);
    assert.deepEqual(res.map((r) => r.index), [0, 1, 2], "results come back by worker index");
    const all = res.flatMap((r) => r.mine).sort((a, b) => a - b);
    assert.deepEqual(all, Array.from({ length: 500 }, (_, i) => i * i), "every index is processed exactly once");
    assert.throws(() => run(250), /worker failed: Error: boom at 250/);
  });
  section("overlapping-and-dying-threads", () => {
    // C3: overlapping batches run on the same threads; once every batch is collected the threads are gone.
    const ids = (jobs) => startWorkers({ moduleUrl: WORKER_POOL_MODULE_URL, exportName: "selfTestTask", jobs, payload: {} });
    const [a, b] = [ids(3), ids(2)];
    assert.equal(workerCount("auto", 50, 12), 3, "auto uses the threads an open batch already runs");
    assert.equal(workerCount("auto", 2, 12), 2, "... never more than files");
    assert.equal(workerCount("auto", 50, 2), 1, "... nor more than auto would start on this machine");
    assert.equal(workerCount(1, 50, 12), 1, "an explicit 1 stays sequential");
    const [idsB, idsA] = [b.collect(), a.collect()];
    assert.equal(workerCount("auto", 50, 12), 1, "with no open batch, auto is sized by the file count");
    assert.deepEqual(idsB, idsA.slice(0, 2), "a batch started while another is open reuses its threads");
    assert.equal(getLiveWorkerCount(), 0, "threads end with the last open batch");
    // a thread that ends without answering fails its batch (and any batch sharing it) instead of blocking collect()
    const dying = startWorkers({ moduleUrl: WORKER_POOL_MODULE_URL, exportName: "selfTestTask", jobs: 2, payload: { failAt: "exit" } });
    const shared = ids(2);
    assert.throws(() => dying.collect(), (err) => err.code === "DSAF_WORKER_LOST" && /worker failed: thread ended without an answer/.test(err.message));
    assert.throws(() => shared.collect(), /worker failed: thread ended without an answer/);
    if (process.argv.includes("--heap")) {
      assert.throws(() => startWorkers({ moduleUrl: WORKER_POOL_MODULE_URL, exportName: "selfTestTask", jobs: 1, payload: { failAt: "heap" } }).collect(), /thread ended without an answer/);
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
const { workerExecArgv } = await import(${JSON.stringify(WORKER_POOL_MODULE_URL)});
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
  });
  section("permission-flags", () => {
    // C9-19: strip --debug-arraybuffer-allocations and companion --allow-* flags when permission flag is stripped
    assert.deepEqual(
      workerExecArgv([
        "--debug-arraybuffer-allocations",
        "--no-debug-arraybuffer-allocations",
        "--debug_arraybuffer_allocations",
        "--enable-source-maps",
      ]),
      ["--enable-source-maps"],
      "C9-19: workerExecArgv must strip --debug-arraybuffer-allocations across bool, --no-, and underscore spellings"
    );
    assert.deepEqual(
      workerExecArgv([
        "--allow-fs-read",
        "/pre",
        "--experimental-permission",
        "--allow-fs-read=/tmp",
        "--allow-fs-write=*",
        "--allow-fs-write",
        "/out",
        "--allow-child-process",
        "--allow-worker",
        "--allow-addons",
        "--allow-wasi",
        "--allow-net",
        "--allow-net=127.0.0.1",
        "--enable-source-maps",
      ]),
      ["--enable-source-maps"],
      "C9-19: stripping --experimental-permission must also strip all companion --allow-* flags (both =val and two-arg forms)"
    );
    assert.deepEqual(
      workerExecArgv(["--allow-fs-read", "--experimental-permission", "--enable-source-maps"]),
      ["--enable-source-maps"],
      "C9-19: --allow-fs-read without value before --experimental-permission still detects permission flag and preserves trailing flags"
    );
    assert.deepEqual(
      workerExecArgv(["--permission", "--allow-fs-read=*", "--allow-worker", "--enable-source-maps"]),
      ["--permission", "--allow-fs-read=*", "--allow-worker", "--enable-source-maps"],
      "C9-19 clean control: --permission with --allow-* stays intact when --permission is allowed by Workers"
    );
    const dbaSpawn = spawnSync(
      process.execPath,
      [
        "--debug-arraybuffer-allocations",
        "--input-type=module",
        "-e",
        `const { startWorkers } = await import(${JSON.stringify(WORKER_POOL_MODULE_URL)});
const out = startWorkers({ moduleUrl: ${JSON.stringify(WORKER_POOL_MODULE_URL)}, exportName: "selfTestTask", jobs: 2, payload: {} }).collect();
console.log("DBA_WORKERS_OK " + out.length);`,
      ],
      { encoding: "utf8", timeout: 60_000 }
    );
    assert.equal(dbaSpawn.status, 0, `C9-19: live node --debug-arraybuffer-allocations spawn must start workers cleanly: ${dbaSpawn.stderr}`);
    assert.match(dbaSpawn.stdout, /DBA_WORKERS_OK 2/);
    const permFilteredRun = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { Worker } from "node:worker_threads";
const { workerExecArgv } = await import(${JSON.stringify(WORKER_POOL_MODULE_URL)});
const filtered = workerExecArgv([
  "--debug-arraybuffer-allocations",
  "--experimental-permission",
  "--allow-fs-read=*",
  "--allow-fs-write",
  "/tmp",
  "--allow-child-process",
  "--allow-worker",
  "--allow-addons",
  "--allow-wasi",
  "--allow-net",
  "--enable-source-maps",
]);
const w = new Worker(";", { eval: true, execArgv: filtered });
w.on("exit", (code) => process.exit(code));`,
      ],
      { encoding: "utf8", timeout: 15_000 }
    );
    assert.equal(permFilteredRun.status, 0, `C9-19: Worker must accept filtered permission + arraybuffer flags: ${permFilteredRun.stderr}`);

  });
  section("stale-supervisor-exit", () => {
    // The exit event of a torn-down supervisor arrives at the next event-loop turn. A batch started in the same tick as the
    // teardown and collected after an await must not see its own threads marked as gone by that stale event.
    const staleExitRun = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { startWorkers } = await import(${JSON.stringify(WORKER_POOL_MODULE_URL)});
const moduleUrl = "data:text/javascript," + encodeURIComponent("export function slow(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); return 'done'; }");
startWorkers({ moduleUrl, exportName: "slow", jobs: 2, payload: 10 }).collect();
const b = startWorkers({ moduleUrl, exportName: "slow", jobs: 2, payload: 1500 });
await new Promise((r) => setTimeout(r, 100));
try { console.log("STALE_EXIT_OK " + b.collect().join(",")); } catch (e) { console.log("STALE_EXIT_FAILED " + e.code); }`,
      ],
      { encoding: "utf8", timeout: 30_000 }
    );
    assert.match(staleExitRun.stdout, /STALE_EXIT_OK done,done/, `a stale supervisor exit must not fail a new batch: ${staleExitRun.stdout}${staleExitRun.stderr}`);
  });
  if (finish() !== 0) return 1;
  console.log("WORKER_POOL_SELF_TEST_PASSED");
  return 0;
}
