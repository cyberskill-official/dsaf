/**
 * Named sections for the self-test suites (development asset, not in the published package).
 *
 * A suite that is one long function stops at its first failed assertion and can only be run whole. Wrapped in
 * sections, it runs every section, prints the id and the time of each failed one, and can run a part, for which it
 * prints the passed sections too:
 *
 *   const { section, finish } = createSections();
 *   const shared = buildFixture();                      // what several sections read stays outside them
 *   section("escaping", () => { assert.equal(...); });
 *   await section("workers", async () => { ... });      // an async section returns a promise: await it
 *   if (finish() !== 0) return 1;                       // the number of failed sections
 *
 *   node skill/scripts/<script>.mjs --self-test --filter escaping,workers
 *   DSAF_SELFTEST_FILTER=escaping node skill/scripts/<script>.mjs --self-test
 *
 * The filter is a comma-separated list; a section runs when its id contains one of the entries (case ignored).
 * A script that parses its arguments strictly must declare `filter` as a string option for the flag to reach here.
 * A section must not depend on an earlier section having run: build shared state outside the sections.
 * check-integrity.mjs removes DSAF_SELFTEST_FILTER from the suites it runs, so `npm test` always runs every section.
 */
export function createSections({ argv = process.argv, env = process.env, out = console.log, err = console.error } = {}) {
  const flagAt = argv.indexOf("--filter");
  const raw = (flagAt >= 0 ? argv[flagAt + 1] : argv.find((a) => a.startsWith("--filter="))?.slice("--filter=".length)) ?? env.DSAF_SELFTEST_FILTER ?? "";
  const wanted = String(raw).toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  const seen = new Set();
  const failed = [];
  const pending = new Set(); // async sections that have not settled
  let ran = 0;
  let finished = false;
  // A suite that forgets finish() must not exit 0 with a failed or unfinished section.
  process.on("exit", () => {
    if (!finished && failed.length + pending.size > 0) process.exitCode = 1;
  });

  function section(id, fn) {
    if (seen.has(id)) throw new Error(`self-test section '${id}' is defined twice`);
    seen.add(id);
    if (wanted.length > 0 && !wanted.some((w) => id.toLowerCase().includes(w))) return undefined;
    const started = performance.now();
    const done = (error) => {
      pending.delete(id);
      const ms = Math.round(performance.now() - started);
      ran++;
      if (error === undefined) return wanted.length > 0 ? out(`  ok   ${id} (${ms} ms)`) : undefined;
      failed.push(id);
      err(`  FAIL ${id} (${ms} ms)\n${error?.stack || error}`);
    };
    try {
      const result = fn();
      if (result && typeof result.then === "function") pending.add(id);
      if (pending.has(id)) return result.then(() => done(), (error) => done(error ?? new Error("rejected")));
      done();
    } catch (error) {
      done(error ?? new Error("threw"));
    }
    return undefined;
  }

  /** Prints the totals and returns the number of failed sections; a filter that matches no section counts as a failure. */
  function finish() {
    finished = true;
    // Its result would arrive after the verdict, so a section nobody awaited fails here.
    for (const id of pending) {
      failed.push(id);
      err(`  FAIL ${id}: async section not awaited (write: await section(...))`);
    }
    if (wanted.length > 0) {
      out(`  filter '${wanted.join(",")}': ran ${ran} of ${seen.size} sections; the others did not run`);
      if (ran === 0) {
        err(`ERROR: no self-test section matches '${wanted.join(",")}'. Sections: ${[...seen].join(", ")}`);
        return 1;
      }
    }
    if (failed.length > 0) err(`ERROR: ${failed.length} of ${ran + pending.size} self-test sections failed: ${failed.join(", ")}`);
    return failed.length;
  }

  return { section, finish };
}
