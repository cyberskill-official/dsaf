import assert from "node:assert/strict";

/**
 * Wall-clock budgets for the self-test suites (development asset, not in the published package).
 *
 * The budgets catch a scan that turned quadratic, not a slow machine: a loaded CI runner may take several times the
 * budget without any regression. DSAF_TIMING_STRICT=1 enforces the written number (one Linux CI job sets it);
 * everywhere else a budget is four times the written number and at least two seconds.
 */
export function budgetMs(ms, env = process.env) {
  return env.DSAF_TIMING_STRICT === "1" ? ms : Math.max(ms * 4, 2000);
}

// Windows counts processor time in steps of 15.6 ms, too coarse for these runs; the lowest wall time of five serves there.
// Linux knows only the sum of user and system time exactly and splits it by clock ticks: `user` alone can read 0.
const cpuMs = process.platform === "win32" ? () => performance.now() : () => { const { user, system } = process.cpuUsage(); return (user + system) / 1000; };

/**
 * Asserts how the work grows from input size `small` to `large`. `prepare(n, attempt)` builds an input and returns the
 * function to time; let the inputs differ by `attempt` where the code under test keeps a cache. It compares processor
 * time, the lowest of five runs per size, so a busy machine, a garbage collection or a cold start matters little.
 * The default limit is twice the growth of the input: for inputs 8 times as large, linear code measures 6 to 11, the
 * limit is 16 and quadratic code measures 20 to 64. Pick sizes whose small run takes 10 ms or more.
 */
export function assertGrowth(label, prepare, small, large, limit = (large / small) * 2) {
  const best = { [small]: Infinity, [large]: Infinity };
  for (let attempt = 0; attempt < 5; attempt++) {
    for (const n of [small, large]) {
      const work = prepare(n, attempt);
      const t0 = cpuMs();
      work();
      best[n] = Math.min(best[n], cpuMs() - t0);
    }
  }
  const growth = best[large] / Math.max(best[small], 0.5);
  assert.ok(growth < limit, `${label}: ${large / small} times the input took ${growth.toFixed(1)} times as long (limit ${limit}; ${best[small].toFixed(1)} ms and ${best[large].toFixed(1)} ms)`);
  return growth;
}
