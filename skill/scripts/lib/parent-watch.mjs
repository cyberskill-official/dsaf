/**
 * Ends a child process whose parent is gone. audit-pipeline.mjs waits for its child scripts in spawnSync, so it cannot
 * forward a signal: ended by one, it would leave a browser audit running. Loaded into the child with `node --import`.
 * SIGTERM first (audit-runtime.mjs then closes its browser), SIGKILL if the child is still here a few seconds later.
 */
const parent = process.ppid;
let missed = 0;
setInterval(() => {
  let alive = process.ppid === parent; // POSIX: an orphan gets a new parent
  if (alive && process.platform === "win32") {
    try {
      process.kill(parent, 0);
    } catch (err) {
      alive = err?.code === "EPERM";
    }
  }
  if (!alive) process.kill(process.pid, ++missed < 5 ? "SIGTERM" : "SIGKILL");
}, 1000).unref();
