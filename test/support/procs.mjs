// The process table for the test support (cleanup.mjs, watchdog.mjs, test/run.mjs), read in one place, so that all three tell a
// process from a later one with the same pid in the same way: by pid and start time.
import fs from "node:fs";
import { spawnSync } from "node:child_process";

// Start time: on Linux in clock ticks since boot (/proc, which a clock change does not move), elsewhere ps's lstart, in one time zone.
const ticks = (pid) => { try { const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); return s.slice(s.lastIndexOf(")") + 2).split(" ")[19]; } catch { return undefined; } };
const ps = (args) => spawnSync("ps", args, { encoding: "utf8", maxBuffer: 1 << 26, timeout: 60_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC0" } });
const squeeze = (s) => s.trim().replace(/\s+/g, " ");
// One source per system: a start time that cannot be read there is undefined (unknown), never taken from the other source, where the
// same process would look like a different one.
const PROC = fs.existsSync("/proc/self/stat");
export const startOf = (pid) => (PROC ? ticks(pid) : squeeze(ps(["-o", "lstart=", "-p", String(pid)]).stdout ?? "") || undefined);

// Every process: [{ pid, ppid, pgid, tty, since, command }]. tty is "" for a process without a controlling terminal.
// null when the listing cannot be had (ps cannot be started, fails, or says nothing that includes this process): then nothing is
// known about any process, and a caller must neither stop nor remove anything on the strength of it.
export function rows() {
  const r = ps(["-axww", "-o", "pid=,ppid=,pgid=,tty=,lstart=,command="]);
  if (r.status !== 0 || !r.stdout) return null;
  const found = r.stdout.split("\n")
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(l)).filter(Boolean)
    .map((m) => ({ pid: +m[1], ppid: +m[2], pgid: +m[3], tty: /^[?-]+$/.test(m[4]) ? "" : m[4], since: PROC ? ticks(+m[1]) : squeeze(m[5]), command: m[6] }));
  return found.some((p) => p.pid === process.pid) ? found : null;
}
// The listing, asked for up to `tries` times, half a second apart. null when it still cannot be had.
export function rowsRetried(tries = 5) {
  for (let i = 1; ; i++) {
    const found = rows();
    if (found || i >= tries) return found;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
}

// A process that only names the temp directory or works in it, and was not seen as the file's child, counts as the run's only when
// its parent has ended (its parent is then the system's first process, or the `reaper`): a shell or tool somebody else runs there
// has a live parent. And not with a terminal other than `ownTty`, the run's own: that is what somebody looking around has.
export const orphaned = (r, reaper = 1, ownTty = "") => (!r.tty || r.tty === ownTty) && (r.ppid === 1 || r.ppid === reaper);

// The ledger of spawnBackground: one "<pid>\t<start time>" line each. A line without a start time names nobody.
export const ledgerLine = (pid, since) => `${pid}\t${since}\n`;
export const ledgerEntries = (text) => text.split("\n").map((l) => l.split("\t")).filter(([pid, since]) => Number(pid) > 1 && since).map(([pid, since]) => ({ pid: Number(pid), since }));
