// What test/support/watchdog.mjs may and may not stop: processes that are not of the run survive it, and it does nothing when it
// cannot know. Every process started here ends by itself within a minute at the latest, and is stopped when its test ends.
import "./support/safe-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tempDir } from "./support/cleanup.mjs";
import { sleep, waitUntil } from "./support/wait.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SAFE_ENV = pathToFileURL(path.join(ROOT, "test/support/safe-env.mjs")).href;
// The environment of a run of its own: not the one of the run this file is in.
const runEnv = (extra) => { const e = { ...process.env, AF_TEST_SCRATCH: "", ...extra }; for (const k of ["NODE_TEST_CONTEXT", "AF_TEST_RUN_PID", "AF_TEST_RUN_ROOT"]) if (!extra[k]) delete e[k]; return e; };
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
  return { home, outer, file, ready: async () => JSON.parse(await waitUntil(() => read(readyFile), { what: "the inner test" })) };
}

// Somebody else's process that leads its own group, as a shell job does; it stands for a pid that was reused.
const stranger = () => spawn("sh", ["-c", "sleep 61 & sleep 62"], { cwd: "/", detached: true, stdio: "ignore" });
// A line as an older ledger had it, and one with a start time that is not the stranger's.
const staleEntry = `const p = Number(process.env.STRANGER); fs.appendFileSync(process.env.AF_TEST_SCRATCH + ".pids", p + "\\n" + p + "\\tThu Jan 1 00:00:00 1970\\n");`;

test("a ledger entry that is not of the process now at that pid is left alone by the watchdog", async () => {
  const other = stranger();
  const t = inner(`${staleEntry} ready(process.env.AF_TEST_SCRATCH); spawnSync("sleep", ["60"]);`);
  const run = spawn(process.execPath, ["--test", t.file], { env: runEnv({ TMPDIR: t.outer, STRANGER: String(other.pid) }), stdio: "ignore" });
  try {
    const scratch = await t.ready();
    await sleep(1500);
    run.kill("SIGKILL");
    await waitUntil(() => !fs.existsSync(scratch), { what: "the watchdog to clean up" });
    assert.equal(inGroup(other.pid), 3, "the stranger and its two children live");
  } finally { run.kill("SIGKILL"); end(-other.pid); }
});

test("a ledger entry that is not of the process now at that pid is left alone by test/run.mjs", async () => {
  const other = stranger();
  const t = inner(`${staleEntry} process.kill(process.pid, "SIGKILL");`);
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, "test/run.mjs"), t.file], { encoding: "utf8", timeout: 60_000, env: runEnv({ TMPDIR: t.outer, STRANGER: String(other.pid) }) });
    assert.notEqual(r.status, 0, r.stdout);
    assert.doesNotMatch(r.stderr, new RegExp(`pid ${other.pid}\\b`));
    assert.equal(inGroup(other.pid), 3, "the stranger and its two children live");
  } finally { end(-other.pid); }
});
