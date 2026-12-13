// The process table for the test support (cleanup.mjs, watchdog.mjs, test/run.mjs), read in one place, so that all three tell a
// process from a later one with the same pid in the same way: by pid and start time.
import fs from "node:fs";
import { spawnSync } from "node:child_process";

// Start time: on Linux in clock ticks since boot (/proc, which a clock change does not move), elsewhere ps's lstart, in one time zone.
const ticks = (pid) => { try { const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); return s.slice(s.lastIndexOf(")") + 2).split(" ")[19]; } catch { return undefined; } };
const ps = (args) => spawnSync("ps", args, { encoding: "utf8", maxBuffer: 1 << 26, env: { ...process.env, LC_ALL: "C", TZ: "UTC0" } });
const squeeze = (s) => s.trim().replace(/\s+/g, " ");
export const startOf = (pid) => ticks(pid) ?? (squeeze(ps(["-o", "lstart=", "-p", String(pid)]).stdout ?? "") || undefined);

// Every process: [{ pid, ppid, pgid, tty, since, command }]. tty is "" for a process without a controlling terminal.
export const rows = () => (ps(["-axww", "-o", "pid=,ppid=,pgid=,tty=,lstart=,command="]).stdout ?? "").split("\n")
  .map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(l)).filter(Boolean)
  .map((m) => ({ pid: +m[1], ppid: +m[2], pgid: +m[3], tty: /^[?-]+$/.test(m[4]) ? "" : m[4], since: ticks(+m[1]) ?? squeeze(m[5]), command: m[6] }));

// The ledger of spawnBackground: one "<pid>\t<start time>" line each. A line without a start time names nobody.
export const ledgerLine = (pid, since) => `${pid}\t${since}\n`;
export const ledgerEntries = (text) => text.split("\n").map((l) => l.split("\t")).filter(([pid, since]) => Number(pid) > 1 && since).map(([pid, since]) => ({ pid: Number(pid), since }));
