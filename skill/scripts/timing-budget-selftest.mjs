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
export const cpuMs = process.platform === "win32" ? () => performance.now() : () => { const { user, system } = process.cpuUsage(); return (user + system) / 1000; };

/**
 * Asserts how the work grows from input size `small` to `large`. `prepare(n, attempt)` builds an input and returns the
 * function to time; let the inputs differ by `attempt` where the code under test keeps a cache. It compares processor
 * time, the lowest of five runs per size and of up to twenty before it fails, so a busy machine, a garbage collection or
 * a cold start matters little.
 * The default limit is twice the growth of the input: for inputs 8 times as large, linear code measures 6 to 11, the
 * limit is 16 and quadratic code measures 20 to 64. While the small run takes less than 10 ms, which a loaded machine can
 * distort, both sizes are doubled, up to 16 times. The large one gets there in steps of a quarter: work that takes five times
 * as long after one of them grows faster than any power of the input, and would never end at the double size.
 */
export function assertGrowth(label, prepare, small, large, limit = (large / small) * 2) {
  const timed = (n, attempt) => {
    const work = prepare(n, attempt);
    const t0 = cpuMs();
    work();
    return cpuMs() - t0;
  };
  let first = 5; // the attempts before the five that count
  timed(small, first++);
  for (let k = 0; k < 4 && Math.min(timed(small, first++), timed(small, first++)) < 10; k++) {
    let before = timed(large, first++);
    if (before > 10 * limit) break; // clear enough
    for (const part of [1.25, 1.5, 1.75, 2]) {
      const n = Math.round(large * part);
      const most = Math.max(before * 5, 50);
      before = timed(n, first++);
      if (before > most) before = Math.min(before, timed(n, first++));
      assert.ok(before <= most, `${label}: a quarter more input takes over five times as long (n = ${n}: ${before.toFixed(1)} ms)`);
    }
    [small, large] = [small * 2, large * 2];
  }
  const best = { [small]: Infinity, [large]: Infinity };
  // Other work on the machine only adds time, so more runs settle what looks too slow; quadratic work stays over the limit.
  // On a busy machine a long run can sit on slower cores than a short one: the median of runs side by side does not see that.
  let growth = Infinity;
  const pairs = [];
  for (let round = 0; round < 4 && growth >= limit; round++) {
    for (let run = 0; run < 5; run++) {
      const [a, b] = [small, large].map((n) => {
        const ms = timed(n, round === 0 ? run : first++);
        best[n] = Math.min(best[n], ms);
        return ms;
      });
      pairs.push(b / Math.max(a, 0.5));
    }
    const median = pairs.sort((x, y) => x - y)[pairs.length >> 1];
    growth = Math.min(best[large] / Math.max(best[small], 0.5), median);
  }
  assert.ok(growth < limit, `${label}: ${large / small} times the input took ${growth.toFixed(1)} times as long (limit ${limit}; ${best[small].toFixed(1)} ms and ${best[large].toFixed(1)} ms)`);
  return growth;
}
