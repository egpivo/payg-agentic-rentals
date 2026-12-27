// Task 015 CF-6a: loaded with `node --import` into every child of the persistent runtime
// (payg:serve). If the parent process disappears (killed with SIGKILL, crashed), the child is
// re-parented; it notices within a second and stops itself with SIGTERM (its normal, graceful
// path; providers:up then stops its own children the same way). So no orphan keeps holding one of
// the fixed loopback ports or writing to the SQLite files after the supervisor is gone.
// No dependency, no network, no file access. Polling is unref'd and never keeps a process alive.
const parent = process.ppid;
const timer = setInterval(() => {
  if (process.ppid === parent) return;
  clearInterval(timer);
  process.stderr.write(
    `${JSON.stringify({ t: new Date().toISOString(), event: "payg.parent_gone", pid: process.pid, parent, now: process.ppid })}\n`,
  );
  setTimeout(() => process.exit(1), 5_000).unref();
  process.kill(process.pid, "SIGTERM");
}, 1_000);
timer.unref();
