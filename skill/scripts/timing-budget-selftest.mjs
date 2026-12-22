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
