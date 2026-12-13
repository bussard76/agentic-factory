// What test/support/watchdog.mjs may and may not stop: processes that are not of the run survive it, and it does nothing when it
// cannot know. Every process started here ends by itself within a minute at the latest, and is stopped when its test ends.
import "./support/safe-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { limitMs, tempDir } from "./support/cleanup.mjs";
import { sleep, waitUntil } from "./support/wait.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SAFE_ENV = pathToFileURL(path.join(ROOT, "test/support/safe-env.mjs")).href;
// The environment of a run of its own: not the one of the run this file is in.
const runEnv = (extra) => { const e = { ...process.env, AF_TEST_SCRATCH: "", ...extra }; for (const k of ["NODE_TEST_CONTEXT", "AF_TEST_RUN_PID", "AF_TEST_RUN_ROOT", "AF_TEST_OUTER_TMP", "AF_TEST_DETACHED", "AF_TEST_MAX_MINUTES", "AF_TEST_WATCHDOG_SIGN"]) if (!extra[k]) delete e[k]; return e; };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const inGroup = (pgid) => spawnSync("ps", ["-ax", "-o", "pgid="], { encoding: "utf8" }).stdout.split("\n").filter((l) => Number(l) === pgid).length;
const end = (...pids) => { for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } };
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "");

// A directory with a test file in it: `body` runs as its one test, with `ready(value)` to say how far it is.
function inner(body) {
  const home = tempDir("af-wd-"), outer = path.join(home, "tmp"), file = path.join(home, "inner.test.mjs"), readyFile = path.join(home, "ready");
  fs.mkdirSync(outer);
  fs.writeFileSync(file, `import ${JSON.stringify(SAFE_ENV)};
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const ready = (value) => { fs.writeFileSync(${JSON.stringify(readyFile + ".tmp")}, JSON.stringify(value)); fs.renameSync(${JSON.stringify(readyFile + ".tmp")}, ${JSON.stringify(readyFile)}); };
test("inner", () => { ${body} });`);
  // `sign`: written by the file's watchdog after each look; ready() waits for both, the test and a watchdog that is up
  const sign = path.join(home, "watching");
  return { home, outer, file, sign, ready: async () => { const value = JSON.parse(await waitUntil(() => read(readyFile), { what: "the inner test" })); await waitUntil(() => fs.existsSync(sign), { what: "its watchdog" }); return value; } };
}

// Somebody else's process that leads its own group, as a shell job does; it stands for a pid that was reused.
const stranger = () => spawn("sh", ["-c", "sleep 61 & sleep 62"], { cwd: "/", detached: true, stdio: "ignore" });
// A line as an older ledger had it, and one with a start time that is not the stranger's.
const staleEntry = `const p = Number(process.env.STRANGER); fs.appendFileSync(process.env.AF_TEST_SCRATCH + ".pids", p + "\\n" + p + "\\tThu Jan 1 00:00:00 1970\\n");`;

test("a ledger entry that is not of the process now at that pid is left alone by the watchdog", async () => {
  const other = stranger();
  const t = inner(`${staleEntry} ready(process.env.AF_TEST_SCRATCH); spawnSync("sleep", ["60"]);`);
  const run = spawn(process.execPath, ["--test", t.file], { env: runEnv({ TMPDIR: t.outer, AF_TEST_WATCHDOG_SIGN: t.sign, STRANGER: String(other.pid) }), stdio: "ignore" });
  try {
    const scratch = await t.ready();
    run.kill("SIGKILL");
    await waitUntil(() => !fs.existsSync(scratch), { what: "the watchdog to clean up" });
    assert.equal(inGroup(other.pid), 3, "the stranger and its two children live");
  } finally { run.kill("SIGKILL"); end(-other.pid); }
});

test("a ledger entry that is not of the process now at that pid is left alone by test/run.mjs", async () => {
  const other = stranger();
  const t = inner(`${staleEntry} process.kill(process.pid, "SIGKILL");`);
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, "test/run.mjs"), t.file], { encoding: "utf8", timeout: 60_000, env: runEnv({ TMPDIR: t.outer, AF_TEST_WATCHDOG_SIGN: t.sign, STRANGER: String(other.pid) }) });
    assert.notEqual(r.status, 0, r.stdout);
    assert.doesNotMatch(r.stderr, new RegExp(`pid ${other.pid}\\b`));
    assert.equal(inGroup(other.pid), 3, "the stranger and its two children live");
  } finally { end(-other.pid); }
});

test("a wrapper that has --test in its arguments survives the end of the node --test it started", async () => {
  const t = inner(`ready(process.pid); spawnSync("sleep", ["60"]);`);
  const wrapper = path.join(t.home, "wrapper.mjs"), runner = path.join(t.home, "runner");
  // it kills its own `node --test`, as a timeout would, and means to go on
  fs.writeFileSync(wrapper, `import { spawn } from "node:child_process"; import fs from "node:fs";
const c = spawn(process.execPath, ["--test", ${JSON.stringify(t.file)}], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(runner)}, String(c.pid));
setTimeout(() => {}, 50_000);`);
  const child = spawn(process.execPath, [wrapper, "exec", "run node --test on the file", "--test"], { env: runEnv({ TMPDIR: t.outer, AF_TEST_WATCHDOG_SIGN: t.sign }), stdio: "ignore" });
  let file = 0;
  try {
    file = await t.ready();
    process.kill(Number(read(runner)), "SIGKILL");
    await waitUntil(() => !alive(file), { what: "the orphaned test file to be stopped" });
    await sleep(1000);
    assert.equal(child.exitCode, null, "the wrapper was not killed"); assert.equal(child.signalCode, null, "the wrapper was not killed");
  } finally { child.kill("SIGKILL"); end(file); }
});

// --- the watchdog by itself, with a process listing that does not work -----------------------------
const WATCHDOG = path.join(ROOT, "test/support/watchdog.mjs");
// A stand-in test file, its temp directory and a process working in it, and the watchdog with `ps` from `bin` first in its PATH.
function watched(script, { path: rest = "/usr/sbin:/usr/bin:/bin", maxMs = 1_200_000, env = {}, log } = {}) {
  const home = tempDir("af-wd-"), bin = path.join(home, "bin"), scratch = fs.realpathSync(fs.mkdtempSync(path.join(home, "scratch-")));
  fs.mkdirSync(bin);
  if (script) fs.writeFileSync(path.join(bin, "ps"), script, { mode: 0o755 });
  const file = spawn("sleep", ["40"], { stdio: "ignore" }), worker = spawn("sleep", ["41"], { cwd: scratch, detached: true, stdio: "ignore" });
  const watch = { file: file.pid, scratch, maxMs, runner: 0, underTest: false, log: log ?? path.join(home, "af-test-watchdog.log") };
  const dog = spawn(process.execPath, [WATCHDOG], { cwd: "/", stdio: "ignore", env: { PATH: rest ? `${bin}:${rest}` : bin, LC_ALL: "C", AF_WATCH: JSON.stringify(watch), ...env } });
  return { file, worker, dog, scratch, home, end: () => end(file.pid, worker.pid, dog.pid) };
}
const running = (child) => child.exitCode === null && child.signalCode === null;

for (const [name, script, opts] of [["ps fails", "#!/bin/sh\nexit 1\n", {}], ["ps says nothing", "#!/bin/sh\nexit 0\n", {}], ["ps cannot be started", "", { path: "" }]]) {
  test(`when ${name}, nothing is stopped and nothing is removed`, async () => {
    const w = watched(script, opts);
    try {
      await sleep(4000);
      assert.ok(running(w.file), "the test file lives"); assert.ok(running(w.worker), "what it started lives"); assert.ok(fs.existsSync(w.scratch), "its temp directory is there");
      assert.ok(running(w.dog), "the watchdog tries again");
      w.file.kill("SIGKILL");
      await waitUntil(() => !running(w.dog), { what: "the watchdog to give up" });
      assert.ok(running(w.worker), "nothing is known, so nothing is stopped"); assert.ok(fs.existsSync(w.scratch), "and nothing removed");
    } finally { w.end(); }
  });
}

test("a ps that fails once is asked again", async () => {
  const flag = path.join(tempDir("af-flag-"), "failed");
  const w = watched(`#!/bin/sh\nif [ ! -e ${flag} ]; then : > ${flag}; exit 1; fi\nexec /bin/ps "$@"\n`);
  try {
    await sleep(3000);
    assert.ok(running(w.file) && running(w.worker) && fs.existsSync(w.scratch), "the live file is left alone");
    w.file.kill("SIGKILL");
    await waitUntil(() => !running(w.worker) && !fs.existsSync(w.scratch), { what: "the cleanup after the file" });
  } finally { w.end(); }
});

test("a ps that fails once just as the file is to be stopped is asked again", async () => {
  // fails on the first call after the reason went into the log: the look right before the kill
  const dir = tempDir("af-flag-"), flag = path.join(dir, "failed"), log = path.join(dir, "log");
  const w = watched(`#!/bin/sh\nif [ -e ${log} ] && [ ! -e ${flag} ]; then : > ${flag}; exit 1; fi\nexec /bin/ps "$@"\n`, { maxMs: 2000, log });
  try {
    await waitUntil(() => !running(w.file), { timeout: 15_000, what: "the file over its time limit to be stopped" });
    assert.ok(fs.existsSync(flag), "the listing did fail");
  } finally { w.end(); }
});

test("a start time that reads differently once does not make a live file count as gone", async () => {
  // on Linux the start time comes from /proc, so there this listing changes nothing the watchdog reads
  const dir = tempDir("af-flag-"), armed = path.join(dir, "armed"), done = path.join(dir, "done");
  const w = watched(`#!/bin/sh\nif [ -e ${armed} ] && [ ! -e ${done} ]; then : > ${done}; /bin/ps "$@" | awk -v p="$(cat ${armed})" '$1 == p { sub(/ 20[0-9][0-9] /, " 1999 ") } { print }'; exit 0; fi\nexec /bin/ps "$@"\n`);
  try {
    await sleep(2500);
    fs.writeFileSync(armed, String(w.file.pid));
    await waitUntil(() => fs.existsSync(done), { what: "the listing with the other start time" });
    await sleep(3000);
    assert.ok(running(w.worker), "what the file started lives"); assert.ok(fs.existsSync(w.scratch), "its temp directory is there");
    assert.ok(running(w.dog), "and the file is still watched");
  } finally { w.end(); }
});

// --- a run that is meant to outlive its starter, and the reason when the watchdog ends one ---------
// The starter returns once the inner test is under way, as a launcher that backgrounds the run does.
const launch = async (t, env) => {
  const starter = path.join(t.home, "starter.mjs");
  fs.writeFileSync(starter, `import { spawn } from "node:child_process"; spawn(process.execPath, ["--test", ${JSON.stringify(t.file)}], { stdio: "ignore", detached: true }).unref(); setTimeout(() => {}, 30_000);`);
  const child = spawn(process.execPath, [starter], { env: runEnv({ TMPDIR: t.outer, AF_TEST_WATCHDOG_SIGN: t.sign, ...env }), stdio: "ignore" });
  const file = await t.ready();
  child.kill("SIGKILL");
  return file;
};

test("with AF_TEST_DETACHED=1 a run goes on to its end after its starter is gone", async () => {
  const finished = path.join(tempDir("af-done-"), "finished");
  const t = inner(`ready(process.pid); spawnSync("sleep", ["6"]); fs.writeFileSync(${JSON.stringify(finished)}, "yes");`);
  let file = 0;
  try {
    file = await launch(t, { AF_TEST_DETACHED: "1" });
    await waitUntil(() => !alive(file), { what: "the test file to end" });
    assert.equal(read(finished), "yes", "it ran to its end");
  } finally { end(file); }
});

test("when the watchdog ends a run it writes why into af-test-watchdog.log in the temp folder", async () => {
  const t = inner(`ready(process.pid); spawnSync("sleep", ["60"]);`);
  let file = 0;
  try {
    file = await launch(t, {});
    const log = path.join(t.outer, "af-test-watchdog.log");
    await waitUntil(() => read(log).includes("\n"), { what: "the reason in the log" });
    assert.match(read(log), /the process that started the test run is gone/);
    // the test file and the reason, not the file's whole command line with node's flags
    assert.match(read(log), /^\S+ stopped test file \S*inner\.test\.mjs \(process \d+\): the process that/);
    assert.match(read(log), /AF_TEST_DETACHED=1/);
  } finally { end(file); }
});

// --- what only the working directory says ----------------------------------------------------------
test("a detached grandchild with a relative command line, whose parent has exited, is ended", async () => {
  const t = inner(`const dir = process.env.AF_TEST_SCRATCH;
  fs.writeFileSync(path.join(dir, "loop.mjs"), "setTimeout(() => {}, 45000);");
  fs.writeFileSync(path.join(dir, "mid.mjs"), 'import { spawn } from "node:child_process"; const c = spawn(process.execPath, ["loop.mjs"], { detached: true, stdio: "ignore" }); c.unref(); process.stdout.write(String(c.pid));');
  const r = spawnSync(process.execPath, ["mid.mjs"], { cwd: dir, encoding: "utf8" });
  ready(Number(r.stdout)); spawnSync("sleep", ["60"]);`);
  const run = spawn(process.execPath, ["--test", t.file], { env: runEnv({ TMPDIR: t.outer, AF_TEST_WATCHDOG_SIGN: t.sign }), stdio: "ignore" });
  let pid = 0;
  try {
    pid = await t.ready();
    assert.ok(alive(pid), "it runs");
    run.kill("SIGKILL");
    await waitUntil(() => !alive(pid), { what: "the grandchild to be ended" });
  } finally { run.kill("SIGKILL"); if (pid) end(pid); }
});

// --- the time limit ---------------------------------------------------------------------------------
test("a jump of the wall clock, as after a laptop's sleep, does not count towards the time limit", async () => {
  const jump = path.join(tempDir("af-clock-"), "jump.mjs");
  fs.writeFileSync(jump, "const real = Date.now; setTimeout(() => { Date.now = () => real() + 86_400_000; }, 1500).unref();");
  const w = watched(null, { env: { NODE_OPTIONS: `--import ${pathToFileURL(jump).href}` } });
  try {
    await sleep(4500);
    assert.ok(running(w.file), "the test file lives"); assert.ok(running(w.worker), "what it started lives");
  } finally { w.end(); }
});

test("AF_TEST_MAX_MINUTES=0 switches the time limit off", async () => {
  assert.equal(limitMs(undefined), 20 * 60_000); assert.equal(limitMs("nonsense"), 20 * 60_000); assert.equal(limitMs("0.5"), 30_000);
  assert.equal(limitMs("0"), 0);
  const w = watched(null, { maxMs: 0 });
  try {
    await sleep(3000);
    assert.ok(running(w.file), "the test file lives");
  } finally { w.end(); }
});

// --- somebody's terminal in the temp directory -------------------------------------------------------
// what somebody does to look around, in a terminal outside the run: changes into the run's directory, or reads a file in it
// The process in question is one whose parent has ended (`( ... & )`), so that only its terminal speaks for it.
for (const [what, inTerminal] of [
  ["only works in the temp directory", 'cd "$LOOK_AT" && (sleep 30 & echo $! > "$PID_FILE"); exec sleep 31'],
  ["only names a file in the temp directory", '(tail -f "$LOOK_AT/notes" & echo $! > "$PID_FILE"); exec sleep 31'],
]) test(`a process with a terminal of its own that ${what} is left alone`, async (t) => {
  const run = inner(`fs.writeFileSync(path.join(process.env.AF_TEST_SCRATCH, "notes"), ""); ready(process.env.AF_TEST_SCRATCH); spawnSync("sleep", ["60"]);`);
  const child = spawn(process.execPath, ["--test", run.file], { env: runEnv({ TMPDIR: run.outer, AF_TEST_WATCHDOG_SIGN: run.sign }), stdio: "ignore" });
  let terminal, pid = 0;
  try {
    const scratch = await run.ready(), pidFile = path.join(run.home, "shell.pid");
    // `script` gives it a terminal; the path goes in the environment, so that the command line of `script` itself does not name it.
    const args = process.platform === "linux" ? ["-qec", inTerminal, "/dev/null"] : ["-q", "/dev/null", "/bin/sh", "-c", inTerminal];
    terminal = spawn("script", args, { cwd: "/", stdio: "ignore", env: { ...process.env, SHELL: "/bin/sh", LOOK_AT: scratch, PID_FILE: pidFile } });
    terminal.on("error", () => {});
    // In CI a terminal that does not come up is a failure: a skip there would go unnoticed.
    try { pid = Number(await waitUntil(() => read(pidFile).trim(), { timeout: 15_000, what: "a terminal (`script`)" })); } catch (e) { if (process.env.CI) throw e; return t.skip("no `script` to open a terminal with"); }
    child.kill("SIGKILL");
    await waitUntil(() => !fs.existsSync(scratch), { what: "the watchdog to clean up" });
    assert.ok(alive(pid), "the process in the terminal lives");
  } finally { child.kill("SIGKILL"); terminal?.kill("SIGKILL"); if (pid) end(pid); }
});

test("a leftover that shares the terminal of the run itself is still stopped and reported at a normal end", async (t) => {
  const pidFile = path.join(tempDir("af-tty-"), "pid");
  const run = inner(`spawnSync("sh", ["-c", '("$0" -e "setTimeout(() => {}, 30000)" "$1" >/dev/null 2>&1 & echo $! > "$2")',
    process.execPath, path.join(process.env.AF_TEST_SCRATCH, "x"), ${JSON.stringify(pidFile)}]);`);
  const command = [process.execPath, "--test", run.file];
  const args = process.platform === "linux" ? ["-qec", command.map((a) => `'${a}'`).join(" "), "/dev/null"] : ["-q", "/dev/null", ...command];
  const terminal = spawn("script", args, { cwd: "/", stdio: ["ignore", "pipe", "ignore"], env: runEnv({ TMPDIR: run.outer, SHELL: "/bin/sh" }) });
  let out = "", closed = false, pid = 0;
  terminal.stdout.on("data", (b) => { out += b; }); terminal.on("close", () => { closed = true; }); terminal.on("error", () => { closed = true; });
  try {
    await waitUntil(() => closed, { what: "the run in the terminal" });
    pid = Number(read(pidFile));
    if (!pid && !process.env.CI) return t.skip("no `script` to open a terminal with");
    assert.ok(pid, `the run in the terminal started: ${out}`);
    assert.match(out, new RegExp(`a process was left running from the scratch directory \\(pid ${pid}\\)`));
  } finally { terminal.kill("SIGKILL"); if (pid) end(pid); }
});

// --- somebody else's shell without a terminal, as an agent's tool shell is one ------------------------
test("a shell without a terminal whose parent lives is left alone, though it works in or names the temp directory", async () => {
  const go = path.join(tempDir("af-go-"), "go");
  // the file also leaves an orphan that only the watchdog can find (its command line names nothing): a real leftover
  const t = inner(`const dir = process.env.AF_TEST_SCRATCH;
  const r = spawnSync("sh", ["-c", '"$0" -e "setTimeout(() => {}, 30000)" >/dev/null 2>&1 & echo $!', process.execPath], { cwd: dir, encoding: "utf8" });
  ready({ scratch: dir, orphan: Number(r.stdout) });
  for (let i = 0; i < 600 && !fs.existsSync(${JSON.stringify(go)}); i++) spawnSync("sleep", ["0.1"]);`);
  const run = spawn(process.execPath, ["--test", t.file], { env: runEnv({ TMPDIR: t.outer, AF_TEST_WATCHDOG_SIGN: t.sign }), stdio: "ignore" });
  const done = new Promise((r) => run.on("close", r));
  let shells = [], orphan = 0;
  try {
    const ready = await t.ready();
    orphan = ready.orphan;
    shells = [
      spawn("sh", ["-c", "sleep 30; true"], { cwd: ready.scratch, detached: true, stdio: "ignore" }),
      spawn("sh", ["-c", "sleep 30; true", "sh", path.join(ready.scratch, "notes")], { cwd: "/", detached: true, stdio: "ignore" }),
    ];
    fs.writeFileSync(go, "");
    assert.equal(await done, 0, "the file passes: none of this counts as left running by it");
    await waitUntil(() => !alive(orphan), { what: "the watchdog to stop what the file did leave" });
    await sleep(1000);
    assert.deepEqual(shells.map(running), [true, true], "[works there, names it]: both live");
  } finally { run.kill("SIGKILL"); for (const s of shells) end(-s.pid); if (orphan) end(orphan); }
});

// --- the runner's own group -------------------------------------------------------------------------
test("test/run.mjs stops the whole group of its node --test when a process in it names the run", () => {
  const pidFile = path.join(tempDir("af-group-"), "pid");
  // Two children of a file that is killed outright, both in the runner's group: one names the run's directory, one does not.
  const t = inner(`const named = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", process.env.AF_TEST_RUN_ROOT + "/x"], { stdio: "ignore" });
  const unnamed = spawn("sleep", ["30"], { stdio: "ignore", cwd: "/" });
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(unnamed.pid)); process.kill(process.pid, "SIGKILL");`);
  let pid = 0;
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, "test/run.mjs"), t.file], { encoding: "utf8", timeout: 60_000, env: runEnv({ TMPDIR: t.outer }) });
    pid = Number(read(pidFile));
    assert.notEqual(r.status, 0, r.stdout);
    assert.ok(!alive(pid) || spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.startsWith("Z"), "stopped by the time the runner returns");
  } finally { if (pid) end(pid); }
});
