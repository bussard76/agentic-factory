// Temp directories and background processes of a test file, removed and stopped when the file ends. Imported (through safe-env.mjs)
// by every test file, and by the runner (test/run.mjs) for the sweep that backs it up.
//
//   tempDir(prefix)          a new directory for this test file (a replacement for fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
//   spawnBackground(...)     child_process.spawn in its own process group; stopped at the end (or with stop(child))
//   expectBackground(dir)    the code under test (agentic-factory start, ...) starts a detached process whose command line names
//                            something under `dir`; it is stopped at the end, and meanwhile found by pid with processesUnder(dir)
//   stopBackground(dir)      stop those processes now (exactly the ones whose command line names a path under `dir`)
//   own(path)                a path made beside a tempDir() one, directly in the temp folder (`${dir}-ctl`): removed too
//   onCleanup(fn)            anything else to undo (a file in a fixed place, ...), run first, newest first
//
// How it works: the file's process makes one scratch directory (inside os.tmpdir(), which under `npm test` is the run's own
// directory) and sets TMPDIR to it, so everything a test or the code it runs puts in the temp folder ends up inside it, whether
// or not the test asked for it. At the end of the file (node:test `after` hook, and again on process exit) it stops the processes
// it knows or finds, removes the scratch directory, and fails the file when it had to clean up something nobody registered: a
// directory not made through tempDir(), a process not expected. That is the guard against product code that leaves temp files
// (controller/docsonly.mjs did) and against a test that leaves a logger running.
// What no JavaScript in this process can do: run on SIGKILL, on a crash of node itself, or while the file is in a synchronous
// call, which test bodies mostly are. So no signal handler is installed (it would only take away that SIGINT, SIGTERM and SIGHUP
// end the process at once: the handler cannot run until the synchronous code is done), and each file starts a watchdog process
// (watchdog.mjs) that stops what the file leaves behind, also when the process that started the run is killed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { after } from "node:test";
import { ledgerLine, orphaned, rows, rowsRetried, startOf } from "./procs.mjs";

let scratch = process.env.AF_TEST_SCRATCH;
const owner = !(scratch && fs.existsSync(scratch));   // a child that imports this too (a probe script) shares its parent's scratch
if (owner) {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "af-t-")));   // the real path: it is what ps shows
  process.env.AF_TEST_SCRATCH = scratch;
  process.env.TMPDIR = scratch;
}
export const scratchDir = scratch;

const made = new Set();          // top-level names made through tempDir()
const undo = [];                 // onCleanup callbacks
const tracked = new Map();       // pid -> start time, of what spawnBackground started
const ledger = `${scratch}.pids`;   // the same, in a file beside the scratch directory: what the runner stops if this process is killed outright
const expected = new Set();      // directories under which background processes are expected

export function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(scratch, prefix));
  made.add(path.basename(dir));
  return dir;
}
// A path directly in the temp folder that a test makes beside a directory of tempDir() (`${dir}-ctl`, `${dir}-rel.git`): owned, removed at the end.
export function own(p) { if (path.dirname(path.resolve(p)) === scratch) made.add(path.basename(p)); return p; }
// What the product itself keeps in $TMPDIR on purpose: not a leak. The gate's queue (<project>-gate-<pool>, gate.mjs: shared between
// processes, that is its job), the logs of a wave when WAVE_LOG_DIR is not set (wave-<pid>, integ-wave.sh: they are what a human reads
// after a failed wave) and node's own compile cache. Removed with the scratch directory like the rest.
const BY_DESIGN = [/^[\w.-]+-gate-[\w-]+$/, /^wave-\d+$/, /^node-compile-cache$/];
export function onCleanup(fn) { undo.unshift(fn); }
export function expectBackground(dir) { expected.add(path.resolve(dir)); }

export function spawnBackground(cmd, args = [], opts = {}) {
  const child = spawn(cmd, args, { stdio: "ignore", ...opts, detached: true });
  const since = child.pid && startOf(child.pid);
  if (since) { tracked.set(child.pid, since); try { fs.appendFileSync(ledger, ledgerLine(child.pid, since)); } catch { /* the runner then cannot find it after a SIGKILL */ } }
  child.unref();
  return child;
}

const psRows = () => rows() ?? [];   // without a listing nothing is found, so nothing is stopped
const names = (command, dir) => command.includes(`${dir}${path.sep}`) || command.endsWith(dir) || command.includes(`${dir} `);

// Processes whose command line names a path under `dir` (default: this file's whole scratch directory), except this one.
export function processesUnder(dir = scratch) {
  const d = path.resolve(dir);
  return psRows().filter((r) => r.pid !== process.pid && names(r.command, d));
}

function kill(rows, all) {
  const own = all.find((r) => r.pid === process.pid)?.pgid;
  const doomed = new Set(), groups = new Set();
  const add = (r) => { if (doomed.has(r.pid) || r.pid === process.pid) return; doomed.add(r.pid); for (const c of all) if (c.ppid === r.pid) add(c); };
  for (const r of rows) { add(r); if (r.pgid !== own) groups.add(r.pgid); }   // never the group this process is in: that is the whole run
  for (const g of groups) try { process.kill(-g, "SIGKILL"); } catch { /* gone */ }
  for (const pid of doomed) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  return doomed.size;
}
// Still the process spawnBackground started under this pid, and not a later one.
const isTracked = (pid) => tracked.has(pid) && startOf(pid) === tracked.get(pid);
export function stop(child) { if (isTracked(child.pid)) kill(psRows().filter((r) => r.pid === child.pid), psRows()); tracked.delete(child.pid); }
export function stopBackground(dir) { const all = psRows(); return kill(all.filter((r) => r.pid !== process.pid && names(r.command, path.resolve(dir))), all); }

let finished = false;
function cleanup() {
  const problems = [];
  if (finished) return problems;
  finished = true;
  for (const fn of undo) try { fn(); } catch (e) { problems.push(`cleanup callback failed: ${e?.message ?? e}`); }
  const listed = rowsRetried(), all = listed ?? [];
  // What names the directory is this file's when it descends from it, or is an orphan: not another's shell or tool that merely looks
  // there (procs.mjs; watchdog.mjs applies the same after the file). The run's own terminal counts here, since what a test leaves
  // behind in it has it too. An orphan that a Linux subreaper adopted is not known as one here: the watchdog stops it afterwards.
  const at = new Map(all.map((r) => [r.pid, r])), tty = at.get(process.pid)?.tty;
  const descends = (r) => { for (let i = 0; r && i < 64; i++, r = at.get(r.ppid)) if (r.ppid === process.pid) return true; return false; };
  const mine = all.filter((r) => r.pid !== process.pid && (isTracked(r.pid) || (names(r.command, scratch) && (descends(r) || orphaned(r, 1, tty)))));
  const stray = mine.filter((r) => !tracked.has(r.pid) && ![...expected].some((d) => names(r.command, d)));
  for (const r of stray) problems.push(`a process was left running from the scratch directory (pid ${r.pid}): ${r.command.slice(0, 200)}`);
  kill(mine, all);
  let entries = [];
  try { entries = fs.readdirSync(scratch); } catch { /* already gone */ }
  for (const e of entries) if (e !== path.basename(ledger) && !made.has(e) && !BY_DESIGN.some((re) => re.test(e))) problems.push(`a directory or file was left in the temp folder without tempDir(): ${e}`);
  // Without a listing it is not known what still runs from the directory: it and the ledger stay, for the watchdog.
  if (listed) { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); fs.rmSync(ledger, { force: true }); }
  // Product scripts that write to a fixed /tmp path ignore TMPDIR: preview-update.sh (/tmp/<project>-preview.*, the tests name the project
  // af-test-<pid>-<n>) and the wave scripts (/tmp/<name>-integ-wave.sh, -wave.out, -wave, the tests name it rev<pid><6 characters>). The
  // tests remove them (onCleanup); what is still there, with this file's pid in its name, is reported and removed. The pid makes it this file's.
  const mark = new RegExp(`^(af-test-${process.pid}-\\d+-|rev${process.pid}[a-z0-9]{6}-)`);
  try { for (const e of fs.readdirSync("/tmp")) if (mark.test(e)) { problems.push(`a file in /tmp was left: ${e}`); fs.rmSync(path.join("/tmp", e), { recursive: true, force: true }); } } catch { /* no /tmp to look at */ }
  return problems;
}

// The watchdog's time limit for a test file, from AF_TEST_MAX_MINUTES: default 20 minutes; 0 switches it off (for a debugger session).
export function limitMs(value) { const minutes = value?.trim() ? Number(value) : NaN; return (minutes >= 0 ? minutes : 20) * 60_000; }

// The watchdog of this file: its own process group, so that a signal to the run's group does not reach it, nothing of this file's
// output held open, and its input in the environment, so that its command line does not name the scratch directory.
function startWatchdog() {
  const watch = {
    file: process.pid, testFile: process.argv[1], scratch,maxMs: limitMs(process.env.AF_TEST_MAX_MINUTES), runner: Number(process.env.AF_TEST_RUN_PID) || 0,
    underTest: !!process.env.NODE_TEST_CONTEXT, detached: process.env.AF_TEST_DETACHED === "1",
    // under test/run.mjs the temp folder is the run's own, which goes with the run: the log goes into the one outside it
    log: path.join(process.env.AF_TEST_OUTER_TMP || path.dirname(scratch), "af-test-watchdog.log"),
    sign: process.env.AF_TEST_WATCHDOG_SIGN || "",
  };
  spawn(process.execPath, [fileURLToPath(new URL("./watchdog.mjs", import.meta.url))], {
    cwd: "/", detached: true, stdio: "ignore",
    env: { PATH: `${process.env.PATH ?? ""}:/usr/sbin:/usr/bin:/bin`, LC_ALL: "C", AF_WATCH: JSON.stringify(watch) },
  }).unref();
}

if (owner) {
  startWatchdog();
  after(() => {
    const problems = cleanup();
    if (problems.length) throw new Error(`the test file left things behind:\n  ${problems.join("\n  ")}`);
  });
  process.on("exit", () => {
    const problems = cleanup();
    if (problems.length) { process.stderr.write(`the test file left things behind:\n  ${problems.join("\n  ")}\n`); process.exitCode = 1; }
  });
}
