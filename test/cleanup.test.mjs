// The guard that keeps the suite clean: test/support/cleanup.mjs (per file) and test/run.mjs (per run), and the temp-directory helper of
// the product scripts (controller/lib.mjs scratchDir). Each case runs a small script in a child process with a TMPDIR of its own,
// the way a test file runs, and looks at what is left of it.
import "./support/safe-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tempDir } from "./support/cleanup.mjs";
import { scaled, waitUntil } from "./support/wait.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HELPER = pathToFileURL(path.join(ROOT, "test/support/cleanup.mjs")).href;
const LIB = pathToFileURL(path.join(ROOT, "controller/lib.mjs")).href;
// The environment of a child that is its own test run or its own file: not the one of the test runner this file runs in.
const childEnv = (extra) => { const e = { ...process.env, AF_TEST_SCRATCH: "", ...extra }; delete e.NODE_TEST_CONTEXT; for (const k of ["AF_TEST_RUN_PID", "AF_TEST_OUTER_TMP", "AF_TEST_DETACHED", "AF_TEST_MAX_MINUTES"]) if (!extra[k]) delete e[k]; return e; };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async (pid) => { for (let i = 0; i < 60 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50)); return !alive(pid); };

// Runs `body` as a module in a child that has its own TMPDIR; the child prints "pid <n>" lines for processes it started.
function fixture(body, { signal, env = {}, args = [], viaTest = false } = {}) {
  const home = tempDir("af-guard-");
  const outer = path.join(home, "tmp"); fs.mkdirSync(outer);
  const file = path.join(home, "fixture.mjs");
  fs.writeFileSync(file, `import fs from "node:fs"; import os from "node:os"; import path from "node:path";\n${body}`);
  const child = spawn(process.execPath, [...(viaTest ? ["--test"] : []), file, ...args], { env: childEnv({ TMPDIR: outer, ...env }), stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (b) => { out += b; if (signal && out.includes("ready")) child.kill(signal); });
  child.stderr.on("data", (b) => { err += b; });
  return new Promise((resolve) => child.on("close", (code, sig) => resolve({
    code, sig, out, err, outer, home, left: fs.readdirSync(outer),
    pids: [...out.matchAll(/^pid (\d+)$/gm)].map((m) => +m[1]),
  })));
}
const started = `import { tempDir, spawnBackground } from ${JSON.stringify(HELPER)};
const dir = tempDir("af-x-"); fs.writeFileSync(path.join(dir, "f"), "x");
const logger = spawnBackground("sleep", ["300"]); console.log("pid " + logger.pid);
`;

test("a file that ends normally leaves no directory and no process", async () => {
  const r = await fixture(`${started}console.log("ready");`);
  assert.equal(r.code, 0, r.err); assert.deepEqual(r.left, []);
  assert.ok(await gone(r.pids[0]), "the process it started is stopped");
});

test("process.exit and a signal leave nothing either", async () => {
  for (const [name, tail, opts] of [
    ["process.exit", `process.exit(3);`, {}],
    ["SIGTERM", `console.log("ready"); setInterval(() => {}, 1000);`, { signal: "SIGTERM" }],
    ["SIGINT", `console.log("ready"); setInterval(() => {}, 1000);`, { signal: "SIGINT" }],
  ]) {
    const r = await fixture(`${started}${tail}`, opts);
    assert.notEqual(r.code, 0, `${name}: the exit status says it did not end well`);
    // after a signal the file ends at once and its watchdog does the cleaning, a moment later
    await waitUntil(() => !fs.readdirSync(r.outer).length, { what: `${name}: an empty temp folder` });
    assert.ok(await gone(r.pids[0]), `${name}: the process it started is stopped`);
  }
});

test("a failing test and an error thrown in one leave nothing either (under node --test, as in npm test)", async () => {
  for (const [name, fail] of [["a failed assertion", `assert.equal(1, 2)`], ["a thrown error", `throw new Error("boom")`]]) {
    const pids = path.join(tempDir("af-pids-"), "pids");
    const r = await fixture(`import { test } from "node:test"; import assert from "node:assert/strict";
import { tempDir, spawnBackground } from ${JSON.stringify(HELPER)};
test("fails", () => { const dir = tempDir("af-x-"); fs.writeFileSync(path.join(dir, "f"), "x"); const p = spawnBackground("sleep", ["300"]); fs.writeFileSync(process.env.PIDS, String(p.pid)); ${fail}; });`, { viaTest: true, env: { PIDS: pids } });
    assert.notEqual(r.code, 0, `${name}: the run fails`);
    assert.deepEqual(r.left, [], `${name}: temp folder is empty`);
    assert.ok(await gone(Number(fs.readFileSync(pids, "utf8"))), `${name}: the process it started is stopped`);
  }
});

test("a directory made without the helper, and a process nobody expected, fail the file and are cleaned up", async () => {
  const r = await fixture(`import "${HELPER}"; import { spawn } from "node:child_process"; fs.mkdtempSync(path.join(os.tmpdir(), "docs-only-"));
const q = spawn("sh", ["-c", "sleep 301; : " + os.tmpdir() + "/"], { stdio: "ignore", detached: true }); console.log("pid " + q.pid); q.unref(); await new Promise((r) => setTimeout(r, 300)); process.exit(0);`);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /without tempDir\(\): docs-only-/);
  assert.match(r.err, /left running from the scratch directory/);
  assert.deepEqual(r.left, []);
  assert.ok(await gone(r.pids[0]), "a detached process that names the scratch directory is stopped");
});

test("what the code under test starts and the test said to expect is stopped without a complaint", async () => {
  const r = await fixture(`import { tempDir, expectBackground, stopBackground } from ${JSON.stringify(HELPER)}; import { spawn } from "node:child_process";
const dir = tempDir("af-y-"); expectBackground(dir); fs.writeFileSync(path.join(dir, "logger.sh"), "sleep 300\\n");
const p = spawn("bash", [path.join(dir, "logger.sh")], { detached: true, stdio: "ignore" }); p.unref(); console.log("pid " + p.pid);
await new Promise((r) => setTimeout(r, 300)); console.log("ready");`);
  assert.equal(r.code, 0, r.err); assert.deepEqual(r.left, []);
  assert.ok(await gone(r.pids[0]));
});

test("stopBackground stops exactly the processes under its directory, not another one with a similar name", async () => {
  const r = await fixture(`import { tempDir, stopBackground, spawnBackground } from ${JSON.stringify(HELPER)};
const a = tempDir("af-a-"), b = tempDir("af-a-b-");
for (const d of [a, b]) fs.writeFileSync(path.join(d, "loadlog.sh"), "sleep 300\\n");
const pa = spawnBackground("bash", [path.join(a, "loadlog.sh")]), pb = spawnBackground("bash", [path.join(b, "loadlog.sh")]);
await new Promise((r) => setTimeout(r, 300));
stopBackground(a); await new Promise((r) => setTimeout(r, 300));
const alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
console.log("a alive: " + alive(pa.pid) + ", b alive: " + alive(pb.pid));`);
  assert.equal(r.code, 0, r.err); assert.match(r.out, /a alive: false, b alive: true/);
});

test("the runner fails a run whose file was killed outright, cleans up after it, and leaves a live run and its directory alone", async () => {
  const home = tempDir("af-runner-"), outer = path.join(home, "tmp"); fs.mkdirSync(outer);
  const file = path.join(home, "killed.test.mjs");
  fs.writeFileSync(file, `import ${JSON.stringify(pathToFileURL(path.join(ROOT, "test/support/safe-env.mjs")).href)}; import { tempDir, spawnBackground } from ${JSON.stringify(HELPER)}; import fs from "node:fs";
import { test } from "node:test";
test("dies", () => { const dir = tempDir("af-k-"); fs.writeFileSync(dir + "/f", "x"); const p = spawnBackground("sleep", ["300"]); fs.writeFileSync(process.env.PIDFILE, String(p.pid)); process.kill(process.pid, "SIGKILL"); });`);
  const pidfile = path.join(home, "pid");
  const live = path.join(outer, `af-run-${process.pid}-live`); fs.mkdirSync(live);   // another run that is alive (this process)
  const dead = spawnSync(process.execPath, ["-e", "0"]); const stale = path.join(outer, `af-run-${dead.pid}-old`); fs.mkdirSync(stale);   // a run that died
  const r = spawnSync(process.execPath, [path.join(ROOT, "test/run.mjs"), file], { encoding: "utf8", env: childEnv({ TMPDIR: outer, PIDFILE: pidfile }) });
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /The test run left things behind/); assert.match(r.stderr, /removed .*af-run-\d+-old/);
  assert.deepEqual(fs.readdirSync(outer), [path.basename(live)], "only the live run's directory is left");
  assert.ok(await gone(Number(fs.readFileSync(pidfile, "utf8"))), "the process of the killed file is stopped");
});

test("a product script's scratchDir is removed on every way out", async () => {
  const cfg = path.join(tempDir("af-cfg-"), "factory.config.json"); fs.writeFileSync(cfg, JSON.stringify({ project: { name: "p" } }));
  for (const [name, tail, opts] of [
    ["the normal end", `console.log("ready");`, {}],
    ["process.exit", `process.exit(4);`, {}],
    ["an error", `throw new Error("boom");`, {}],
    ["SIGTERM", `console.log("ready"); setInterval(() => {}, 1000);`, { signal: "SIGTERM" }],
  ]) {
    const r = await fixture(`import { scratchDir } from ${JSON.stringify(LIB)}; const d = scratchDir("docs-only-"); fs.writeFileSync(path.join(d, "x"), "x"); ${tail}`, { ...opts, env: { FACTORY_CONFIG: cfg } });
    assert.deepEqual(r.left, [], `${name}: the scratch directory is gone`);
  }
});

// --- stopped from outside ----------------------------------------------------------------------
// A test file that is busy the way the real ones are: synchronous, so no timer and no signal handler of its own runs. It leaves
// one process of each kind behind: in the ledger, not in the ledger, detached with a relative command line (only its working
// directory says whose it is), and the synchronous child it is waiting for. Everything ends by itself after two minutes anyway.
const busyFile = (ready) => `import ${JSON.stringify(pathToFileURL(path.join(ROOT, "test/support/safe-env.mjs")).href)};
import { tempDir, spawnBackground } from ${JSON.stringify(HELPER)};
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
test("busy", () => {
  const dir = tempDir("af-busy-"); fs.writeFileSync(path.join(dir, "loop.mjs"), "setTimeout(() => {}, 120000);");
  const ledger = spawnBackground("sleep", ["120"]);
  const plain = spawn("sleep", ["121"], { stdio: "ignore" });
  const relative = spawn(process.execPath, ["loop.mjs"], { cwd: dir, detached: true, stdio: "ignore" }); relative.unref();
  fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify([process.pid, ledger.pid, plain.pid, relative.pid]));
  spawnSync("sleep", ["122"]);
});`;

for (const [name, start, target, signal] of [
  ["SIGTERM to node --test", "runner", "started", "SIGTERM"],
  ["SIGINT to node --test", "runner", "started", "SIGINT"],
  ["SIGKILL to node --test", "runner", "started", "SIGKILL"],
  ["SIGHUP to node --test, as from a closed terminal", "runner", "started", "SIGHUP"],
  ["SIGKILL to test/run.mjs, the starter of npm test", "run.mjs", "started", "SIGKILL"],
  ["SIGKILL to a program that started node --test", "starter", "started", "SIGKILL"],
  ["SIGTERM to the busy test file itself", "runner", "file", "SIGTERM"],
]) {
  test(`a run stopped from outside leaves no process: ${name}`, async () => {
    const home = tempDir("af-stop-"), outer = path.join(home, "tmp"), file = path.join(home, "busy.test.mjs"), ready = path.join(home, "ready");
    fs.mkdirSync(outer);
    fs.writeFileSync(file, busyFile(ready));
    const starter = path.join(home, "starter.mjs");
    fs.writeFileSync(starter, `import { spawn } from "node:child_process"; spawn(process.execPath, ["--test", ${JSON.stringify(file)}], { stdio: "ignore" });`);
    const args = { runner: ["--test", file], "run.mjs": [path.join(ROOT, "test/run.mjs"), file], starter: [starter] }[start];
    const sign = path.join(home, "watching");
    const child = spawn(process.execPath, args, { env: childEnv({ TMPDIR: outer, AF_TEST_WATCHDOG_SIGN: sign }), stdio: "ignore" });
    let pids = [];
    const ours = () => spawnSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" }).stdout.split("\n").filter((l) => l.includes(home)).map((l) => parseInt(l, 10));
    try {
      await waitUntil(() => fs.existsSync(ready) && fs.readFileSync(ready, "utf8").endsWith("]"), { what: "the test file to be busy" });
      pids = JSON.parse(fs.readFileSync(ready, "utf8"));
      // the watchdog is up and has seen the synchronous-style child, the one nothing but the process tree points at
      await waitUntil(() => fs.existsSync(sign) && fs.readFileSync(sign, "utf8").match(new RegExp(`[[,]${pids[2]}[\\],]`)), { what: "the watchdog to have seen the run" });
      process.kill(target === "file" ? pids[0] : child.pid, signal);
      await waitUntil(() => !pids.some(alive) && !ours().length, { interval: 250, what: `no process of the run (alive: ${pids.filter(alive)} ${ours()})` });
    } finally {
      child.kill("SIGKILL");
      for (const pid of [...pids, ...ours()]) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
  });
}

test("a test file that loops without end is stopped after AF_TEST_MAX_MINUTES, with what it started", async () => {
  const pidfile = path.join(tempDir("af-loop-"), "pids");
  const t0 = Date.now();
  // the loop itself gives up after 90 s, so that this test cannot run away when the watchdog does not work
  const r = await fixture(`import { test } from "node:test"; import { spawnSync } from "node:child_process";
import { spawnBackground } from ${JSON.stringify(HELPER)};
test("loops", () => { const p = spawnBackground("sleep", ["100"]); fs.writeFileSync(process.env.PIDS, process.pid + " " + p.pid);
  for (const end = Date.now() + 90_000; Date.now() < end;) spawnSync("sleep", ["0.2"]); });`, { viaTest: true, env: { PIDS: pidfile, AF_TEST_MAX_MINUTES: "0.05" } });
  assert.notEqual(r.code, 0, "the run fails");
  assert.ok(Date.now() - t0 < 80_000, "it did not wait for the loop to give up");
  for (const pid of fs.readFileSync(pidfile, "utf8").split(" ").map(Number)) assert.ok(await gone(pid), `${pid} is stopped`);
});

test("a stallwatch and a load logger whose Controller directory is removed end by themselves", async () => {
  const home = tempDir("af-removed-"), ctl = path.join(home, "ctl"); fs.mkdirSync(ctl);
  for (const f of ["stallwatch.mjs", "cli.mjs", "lib.mjs", "ticket.mjs", "loadlog.sh"]) fs.copyFileSync(path.join(ROOT, "controller", f), path.join(ctl, f));
  fs.writeFileSync(path.join(ctl, "factory.config.json"), JSON.stringify({ project: { name: "p" }, agents: { runner: "terminal" }, commands: {}, hosts: { controller: { host: "local" }, workers: [{ name: "local", kind: "local" }] } }));
  const env = { ...process.env, HOME: home, FACTORY_CONFIG: path.join(ctl, "factory.config.json") };
  const children = [spawn(process.execPath, [path.join(ctl, "stallwatch.mjs")], { cwd: home, env }), spawn("bash", [path.join(ctl, "loadlog.sh"), "p"], { cwd: home, env })];
  const said = children.map((c) => { let out = ""; c.stdout.on("data", (b) => { out += b; }); c.stderr.resume(); return () => out; });
  const ended = children.map((c) => new Promise((r) => c.on("close", r)));
  try {
    await waitUntil(() => fs.existsSync(path.join(home, "load.log")), { what: "the logger's first line" });
    assert.ok(children.every((c) => c.exitCode === null), "both run");
    fs.rmSync(ctl, { recursive: true, force: true });
    const late = new Promise((_, no) => setTimeout(() => no(new Error("still running after the directory was removed")), scaled(75_000)).unref());
    await Promise.race([Promise.all(ended), late]);
    assert.match(said[0](), /^stallwatch: ending, .*stallwatch\.mjs is gone/m);
    assert.match(said[1](), /loadlog: ending, .*loadlog\.sh is gone.* project=p$/m);
    assert.match(fs.readFileSync(path.join(home, "load.log"), "utf8"), /loadlog: ending, .* project=p\n$/, "and in the log, since start discards the output");
  } finally {
    for (const c of children) c.kill("SIGKILL");
  }
});
