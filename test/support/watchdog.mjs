// Ends what a test file leaves behind when the file cannot do it itself. test/support/cleanup.mjs starts one per test file, as a
// process of its own (own process group, detached): a test body is mostly synchronous (spawnSync chains), so no timer and no signal
// handler in the test process runs while it is busy, and nothing at all runs in it after SIGKILL.
//
// It looks at the process table once a second and remembers every descendant of the test file. It stops the test run (the
// `node --test` that is the file's parent, the file and everything it started) when
//   - a process between the file and whoever started the run is gone or has a new parent: `node --test`, test/run.mjs, npm or their
//     starter was killed, or the terminal was closed,
//   - the file's temp directory was removed under it,
//   - the file has run longer than AF_TEST_MAX_MINUTES (default 20; 0: no limit).
// Once the file's process is gone, whatever it left running is stopped and its temp directory removed. Then this process ends.
//
// What it stops, and nothing else: descendants it saw (same pid and same start time), what spawnBackground noted in the ledger (same pid
// and start time, and still leading its own group), and orphans without a controlling terminal whose command line names a path under
// the file's temp directory or that work in it (they were started with a relative path). Its input is the
// environment, not the command line, so that it is not itself taken for a process of the test.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ledgerEntries, orphaned, rows, rowsRetried } from "./procs.mjs";

const { file, testFile, scratch, maxMs, runner, underTest, detached, log, sign } = JSON.parse(process.env.AF_WATCH);
// Times are read from the monotonic clock: a wall clock that jumps (a forward correction, a laptop's sleep) ends no file.
const clock = () => performance.now();
const start = clock();
const TICK = 1000;
const SCRATCH_GONE_MS = 10_000;   // the file itself removes its directory just before it ends
const REPORT_GRACE_MS = 10_000;   // test/run.mjs is alive: it looks first, so that it can name what a killed file left
// `node [options] --test`: --test before the first argument that is not an option. `node wrapper.mjs --test` is not the runner.
const isRunner = (command) => {
  const program = command.startsWith(`${process.execPath} `) ? process.execPath : command.split(" ")[0];
  return /(^|\/)node(js)?$/.test(program) && /^(\s+-\S+)*\s+--test(\s|=|$)/.test(command.slice(program.length));
};
const PART_OF_RUN = /(^|\s)--test(\s|=|$)|test[/\\]run\.mjs|(^|[\s/])npm(-cli\.js)?(\s+run)?\s+test\b/;

// pid -> row, or null when there is no listing: then nothing is stopped and nothing is removed.
const byPid = (list) => list && new Map(list.map((r) => [r.pid, r]));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const names = (command, dir) => command.includes(`${dir}${path.sep}`) || command.endsWith(dir) || command.includes(`${dir} `);
const inside = (p) => p === scratch || p.startsWith(`${scratch}${path.sep}`);

// Processes whose working directory is in the scratch directory (also a removed one): /proc on Linux, lsof elsewhere.
function working() {
  const found = [];
  if (fs.existsSync("/proc/self/cwd")) {
    for (const n of fs.readdirSync("/proc")) if (/^\d+$/.test(n)) try { if (inside(fs.readlinkSync(`/proc/${n}/cwd`).replace(/ \(deleted\)$/, ""))) found.push(+n); } catch { /* gone, or not ours */ }
  } else {
    let pid;
    const out = spawnSync("lsof", ["-w", "-a", "-d", "cwd", "-Fpn", "-u", String(process.getuid())], { encoding: "utf8", maxBuffer: 1 << 26, timeout: 60_000 }).stdout ?? "";
    for (const l of out.split("\n")) { if (l[0] === "p") pid = +l.slice(1); else if (l[0] === "n" && inside(l.slice(1))) found.push(pid); }
  }
  return found;
}

const seen = new Map();   // pid -> start time, of every descendant of the test file seen so far
function remember(rows) {
  // The file's pid is the file's only while that process is there: afterwards it may be anybody's.
  const fileThere = fileSince !== undefined && rows.get(file)?.since === fileSince;
  const mine = new Set([...(fileThere ? [file] : []), ...[...seen].filter(([pid, since]) => rows.get(pid)?.since === since).map(([pid]) => pid)]);
  for (let grew = true; grew;) {
    grew = false;
    // an unknown start time is never noted: it would match every other unknown one, and a pid that is gone
    for (const r of rows.values()) if (r.pid !== process.pid && mine.has(r.ppid) && !mine.has(r.pid)) { mine.add(r.pid); if (r.since !== undefined) seen.set(r.pid, r.since); grew = true; }
  }
}

// For the tests of the watchdog (AF_TEST_WATCHDOG_SIGN): after each look, what it has seen, so that they need not guess how long
// its start takes on a busy machine.
const looked = () => { if (sign) try { fs.writeFileSync(sign, JSON.stringify([...seen.keys()])); } catch { /* only a test waits for it */ } };

// The file, its parent and, while they belong to the test run, the processes above: [{ pid, ppid, since, command }], file first.
function chainOf(rows) {
  const chain = [];
  for (let r = rows.get(file); r && chain.length < 8; r = rows.get(r.ppid)) {
    chain.push({ pid: r.pid, ppid: r.ppid, since: r.since, command: r.command });
    if (chain.length > 1 && !PART_OF_RUN.test(r.command)) { chain.pop(); break; }
    if (r.ppid <= 1) break;
  }
  return chain;
}

function stopAll() {
  // Again until nothing is found: a process can start another one between the look and the kill.
  // false when there was no listing: what is left is then unknown, and the temp directory is not removed.
  for (let round = 0; round < 5; round++) {
    const rows = byPid(rowsRetried(10));
    if (!rows) return false;
    remember(rows);
    const doomed = new Set([...seen].filter(([pid, since]) => rows.get(pid)?.since === since).map(([pid]) => pid));
    // A command line that names the directory, or work in it, does not alone make a process one of the run: somebody looking
    // around does both (a person's shell or pager, an agent's tool shell). What the file started and was seen is in the list
    // already; of the rest only an orphan without a terminal counts. Children of such an orphan follow in the next round.
    // The reaper is where this process went when the file ended (a Linux subreaper, else 1).
    const me = rows.get(process.pid), reaper = me && me.ppid !== file ? me.ppid : 1;
    for (const r of rows.values()) if (orphaned(r, reaper) && names(r.command, scratch)) doomed.add(r.pid);
    for (const pid of working()) if (rows.get(pid) && orphaned(rows.get(pid), reaper)) doomed.add(pid);
    let ledger = "";
    try { ledger = fs.readFileSync(`${scratch}.pids`, "utf8"); } catch { /* none */ }
    for (const e of ledgerEntries(ledger)) { const r = rows.get(e.pid); if (r && r.since === e.since && r.pgid === e.pid) doomed.add(e.pid); }   // as test/run.mjs does
    doomed.delete(process.pid); doomed.delete(file);
    if (!doomed.size) return true;
    // A group only when its leader is one of them: every process in it was started by that leader.
    for (const pid of doomed) { if (rows.get(pid)?.pgid === pid) try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }
    for (const pid of doomed) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  return true;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The first look: retried for as long as the file lives. A file that is gone while there is still no listing is given up.
let first = null;
for (;;) {
  first = byPid(rows());
  if (first && (first.get(file)?.since !== undefined || !alive(file))) break;
  if (!first && !alive(file)) process.exit(0);
  await sleep(TICK);
}
const fileSince = first.get(file)?.since;
const chain = chainOf(first);
remember(first);
looked();
// Already orphaned when this started: under node --test the parent is the runner, not the system's first process.
const bornOrphan = chain[0]?.ppid === 1 && !PART_OF_RUN.test(first.get(1)?.command ?? "") && underTest;

let scratchGoneSince = 0, reason = "", differs = 0;
while (fileSince !== undefined) {
  const now = byPid(rows());
  if (!now || (!now.has(file) && alive(file))) { if (!alive(file)) break; await sleep(TICK); continue; }   // no listing to go by
  const since = now.get(file)?.since;
  if (since !== fileSince) {
    // While a process has the pid this is no proof yet that the file is gone: a start time that could not be read says nothing,
    // and a different one is asked for again.
    if (alive(file) && (since === undefined || ++differs < 3)) { await sleep(TICK); continue; }
    break;
  }
  differs = 0;
  remember(now);
  looked();
  scratchGoneSince = fs.existsSync(scratch) ? 0 : scratchGoneSince || clock();
  // AF_TEST_DETACHED=1: the run is meant to outlive whoever started it (a launcher that backgrounds it and returns). The other reasons stay.
  if (!detached && (bornOrphan || (runner && !alive(runner)) || chain.some((c) => now.get(c.pid)?.ppid !== c.ppid))) reason = "the process that started the test run is gone";
  else if (scratchGoneSince && clock() - scratchGoneSince > SCRATCH_GONE_MS) reason = "its temp directory was removed";
  else if (maxMs && clock() - start > maxMs) reason = `it ran longer than ${Math.round(maxMs / 60000 * 100) / 100} minutes (AF_TEST_MAX_MINUTES)`;
  if (reason) break;
  await sleep(TICK);
}

if (reason) {
  // The run's own output may just stop, so the reason goes where it can be found: af-test-watchdog.log in the temp folder.
  const hint = reason.startsWith("the process") ? " (a run that is meant to outlive its starter: AF_TEST_DETACHED=1)" : "";
  try { fs.appendFileSync(log, `${new Date().toISOString()} stopped test file ${testFile ?? "?"} (process ${file}): ${reason}${hint}\n`); } catch { /* only the reason is lost */ }
  // A run without its starter ends as a whole: the runner first, so that it starts no further file. The runner is the file's own
  // parent under `node --test` and no other process: nothing higher up is ever killed. For the other two reasons only
  // this file is stopped, and the runner reports it (with the reason, in a file test/run.mjs lists with what the run left).
  if (reason.startsWith("the process")) {
    const c = chain[1];
    if (underTest && c?.since !== undefined && isRunner(c.command) &&byPid(rowsRetried())?.get(c.pid)?.since === c.since) try { process.kill(c.pid, "SIGKILL"); } catch { /* gone */ }
  }
  else if (runner) try { fs.writeFileSync(path.join(path.dirname(scratch), `stopped-by-the-watchdog-${file}.txt`), `test file process ${file} was stopped: ${reason}\n`); } catch { /* only the reason is lost */ }
  const last = byPid(rowsRetried());
  if (last) remember(last);
  if (last?.get(file)?.since === fileSince) try { process.kill(file, "SIGKILL"); } catch { /* gone */ }
} else if (runner && alive(runner)) await sleep(REPORT_GRACE_MS);

if (stopAll()) try {
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.rmSync(`${scratch}.pids`, { force: true });
  // Product scripts that write to a fixed /tmp path ignore TMPDIR (see cleanup.mjs); the file's pid is in the name.
  const mark = new RegExp(`^(af-test-${file}-\\d+-|rev${file}[a-z0-9]{6}-)`);
  for (const e of fs.readdirSync("/tmp")) if (mark.test(e)) fs.rmSync(path.join("/tmp", e), { recursive: true, force: true });
} catch { /* nothing more to do */ }
